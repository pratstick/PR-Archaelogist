import { extensionOf, isSourcePath } from "@/lib/paths";
import { INTERPRETATIONS } from "@/lib/report/templates";
import type { HotspotEntry, TestingMetrics } from "@/types/analysis";

import { type AnalysisContext, clip, type FindingSink, pct, plural, ratio } from "./context";

const TEST_DIR_RE = /(^|\/)(__tests__|tests?|spec|specs|e2e|__mocks__|testing)\//i;
const TEST_FILE_RE =
  /(\.(test|spec|e2e)\.[a-z0-9]+$)|(_test\.(go|py|rb|exs?)$)|((^|\/)test_[^/]+\.py$)|((Tests?|Spec|IT)\.(java|kt|kts|scala|cs|swift|php)$)|(_spec\.rb$)/;

export function isTestPath(path: string): boolean {
  return TEST_FILE_RE.test(path) || TEST_DIR_RE.test(path);
}

/** "src/foo.test.ts" → "foo"; "test_foo.py" → "foo"; "FooTest.java" → "foo". */
export function testStem(path: string): string {
  const base = path.slice(path.lastIndexOf("/") + 1);
  const ext = extensionOf(base);
  let stem = ext ? base.slice(0, -(ext.length + 1)) : base;
  stem = stem
    .replace(/\.(test|spec|e2e)$/i, "")
    .replace(/_(test|spec)$/i, "")
    .replace(/^test_/i, "")
    .replace(/(Tests?|Spec|IT)$/, "");
  return stem.toLowerCase();
}

export function sourceStem(path: string): string {
  const base = path.slice(path.lastIndexOf("/") + 1);
  const ext = extensionOf(base);
  return (ext ? base.slice(0, -(ext.length + 1)) : base).toLowerCase();
}

const GENERIC_STEMS = new Set(["index", "main", "mod", "lib", "__init__", "init"]);

/** Declarations, examples, benchmarks and scripts are not expected to have their own tests. */
const NOT_UNIT_TESTED_RE =
  /\.d\.[cm]?ts$|(^|\/)(examples?|samples?|demos?|bench(marks?)?|scripts|tools)\/|(^|\/)bench(mark)?s?\.[a-z]+$/i;

export function analyzeTesting(
  ctx: AnalysisContext,
  hotspots: readonly HotspotEntry[],
  sink: FindingSink,
): TestingMetrics {
  const { t, work } = ctx;
  const tree = ctx.liveTree;
  // Count test *code* only: fixtures and snapshots under test/ are not tests.
  const testFiles = tree.filter((p) => isTestPath(p) && isSourcePath(p));
  const sourceFiles = tree.filter((p) => isSourcePath(p) && !isTestPath(p));
  // Bare stems ("foo") and directory-qualified stems ("src/index") of every test file.
  const testStems = new Set(testFiles.map(testStem));
  const repoName = ctx.snap.repo.name.toLowerCase();
  const testDirStems = new Set(
    testFiles.map((p) => `${p.slice(0, p.lastIndexOf("/") + 1)}${testStem(p)}`),
  );

  const sourceCommits = work.filter((c) =>
    c.files.some((f) => isSourcePath(f.path) && !isTestPath(f.path)),
  );
  const withTests = sourceCommits.filter((c) => c.files.some((f) => isTestPath(f.path)));
  const without = sourceCommits.filter((c) => !c.files.some((f) => isTestPath(f.path)));

  const untested = hotspots.filter((h) => {
    if (!isSourcePath(h.path) || isTestPath(h.path) || NOT_UNIT_TESTED_RE.test(h.path))
      return false;
    const stem = sourceStem(h.path);
    if (testDirStems.has(`${h.path.slice(0, h.path.lastIndexOf("/") + 1)}${stem}`)) return false;
    if (GENERIC_STEMS.has(stem)) {
      // index.ts → match on the parent directory or the repository name instead.
      const parts = h.path.split("/");
      const parent = (parts[parts.length - 2] ?? "").toLowerCase();
      if (testStems.has(repoName)) return false;
      return parent === "" || !testStems.has(parent);
    }
    return !testStems.has(stem);
  });

  const metrics: TestingMetrics = {
    testFiles: testFiles.length,
    sourceFiles: sourceFiles.length,
    testRatio: ratio(testFiles.length, sourceFiles.length),
    sourceCommits: sourceCommits.length,
    sourceCommitsWithTests: withTests.length,
    testTouchRatio: ratio(withTests.length, sourceCommits.length),
    untestedHotspots: untested.length,
  };
  const treeConfidence = ctx.snap.treeTruncated ? "low" : "medium";

  if (testFiles.length === 0 && sourceFiles.length >= t.noTestsMinSourceFiles) {
    sink.add("testing", {
      category: "testing",
      severity: "medium",
      title: "No test files found",
      description: `None of the ${sourceFiles.length} source files at HEAD match common test naming conventions.`,
      interpretation: INTERPRETATIONS.noTests,
      confidence: treeConfidence,
      isHeuristic: true,
      metrics: { testFiles: 0, sourceFiles: sourceFiles.length },
    });
  } else if (
    testFiles.length > 0 &&
    sourceFiles.length >= t.noTestsMinSourceFiles &&
    metrics.testRatio < t.lowTestRatio
  ) {
    sink.add("testing", {
      category: "testing",
      severity: "low",
      title: `${plural(testFiles.length, "test file")} for ${sourceFiles.length} source files`,
      description: `At HEAD there are ${testFiles.length} test files and ${sourceFiles.length} source files (ratio ${metrics.testRatio}).`,
      interpretation: INTERPRETATIONS.lowTestRatio,
      confidence: treeConfidence,
      isHeuristic: true,
      filePaths: testFiles,
      metrics: {
        testFiles: testFiles.length,
        sourceFiles: sourceFiles.length,
        testRatio: metrics.testRatio,
      },
    });
  }

  if (
    sourceCommits.length >= t.testTouchMinSourceCommits &&
    testFiles.length > 0 &&
    metrics.testTouchRatio < t.testTouchFindingRatio
  ) {
    sink.add("testing", {
      category: "testing",
      severity: "low",
      title: `${pct(ratio(without.length, sourceCommits.length))} of source changes touched no tests`,
      description: `${without.length} of ${sourceCommits.length} commits that changed source files did not change any test file.`,
      interpretation: INTERPRETATIONS.testTouch,
      confidence: "medium",
      isHeuristic: true,
      commitShas: without.map((c) => c.sha).reverse(),
      metrics: {
        sourceCommits: sourceCommits.length,
        sourceCommitsWithoutTests: without.length,
        testTouchRatio: metrics.testTouchRatio,
        withoutTestsRatio: ratio(without.length, sourceCommits.length),
      },
    });
  }

  const significant = untested.filter((h) => h.touches >= t.hotspotMinTouches);
  if (significant.length > 0 && testFiles.length > 0) {
    sink.add("testing", {
      category: "testing",
      severity: "low",
      title: `${plural(significant.length, "hotspot file")} without a matching test`,
      description: `${significant.length} of the most frequently changed source files have no test file with a matching name: ${significant
        .slice(0, 3)
        .map((h) => clip(h.path))
        .join(", ")}.`,
      interpretation: INTERPRETATIONS.untestedHotspots,
      confidence: "low",
      isHeuristic: true,
      filePaths: significant.map((h) => h.path),
      metrics: { untestedHotspots: significant.length },
    });
  }

  const readme = ctx.snap.readme ?? "";
  if (
    testFiles.length === 0 &&
    sourceFiles.length > 0 &&
    /\b(coverage|tested|unit tests?|test suite|npm test|pytest|go test|cargo test)\b/i.test(readme)
  ) {
    sink.add("docs", {
      category: "documentation",
      severity: "low",
      title: "README mentions tests, but none were found",
      description: `The README refers to testing or coverage, but none of the ${sourceFiles.length} source files at HEAD are accompanied by conventionally named test files.`,
      interpretation: INTERPRETATIONS.readmeClaimsTests,
      confidence: "low",
      isHeuristic: true,
      metrics: { testFiles: 0, sourceFiles: sourceFiles.length },
    });
  }

  return metrics;
}
