import { describe, expect, it } from "vitest";

import { buildContext, FindingSink } from "@/lib/analyzer/context";
import { analyzeDocumentation, isDocPath } from "@/lib/analyzer/documentation";
import { buildFileHistory } from "@/lib/analyzer/file-history";
import { rankHotspots } from "@/lib/analyzer/hotspots";
import { analyzeTesting, isTestPath, testStem } from "@/lib/analyzer/testing";
import { THRESHOLDS } from "@/lib/analyzer/thresholds";
import { SnapshotBuilder } from "@/tests/helpers/dataset";

function runTesting(b: SnapshotBuilder) {
  const ctx = buildContext(b.build());
  const sink = new FindingSink(THRESHOLDS);
  const hotspots = rankHotspots(buildFileHistory(ctx));
  return { metrics: analyzeTesting(ctx, hotspots, sink), findings: sink.findings };
}

describe("test path detection", () => {
  it.each([
    ["src/a.test.ts", true],
    ["src/a.spec.tsx", true],
    ["src/__tests__/a.ts", true],
    ["tests/test_api.py", true],
    ["pkg/server_test.go", true],
    ["src/test/java/FooTest.java", true],
    ["spec/models/user_spec.rb", true],
    ["test/chalk.js", true],
    ["src/contest.ts", false],
    ["src/latest.ts", false],
    ["src/attestation.py", false],
  ])("isTestPath(%s) = %s", (path, expected) => {
    expect(isTestPath(path)).toBe(expected);
  });

  it.each([
    ["src/foo.test.ts", "foo"],
    ["tests/test_bar.py", "bar"],
    ["pkg/baz_test.go", "baz"],
    ["x/QuxTest.java", "qux"],
    ["x/QuxTests.cs", "qux"],
    ["spec/a_spec.rb", "a"],
    ["Makefile", "makefile"],
  ])("testStem(%s) = %s", (path, expected) => {
    expect(testStem(path)).toBe(expected);
  });
});

describe("analyzeTesting", () => {
  it("handles an empty snapshot", () => {
    const { metrics, findings } = runTesting(new SnapshotBuilder().tree([]));
    expect(metrics).toMatchObject({ testFiles: 0, sourceFiles: 0, testRatio: 0, sourceCommits: 0 });
    expect(findings).toEqual([]);
  });

  it("flags a codebase without tests and a README that claims them", () => {
    const b = new SnapshotBuilder();
    b.commit({
      files: Array.from({ length: 12 }, (_, i): [string, "added"] => [`src/m${i}.ts`, "added"]),
    });
    b.readme("# Lib\nRun the test suite with `npm test`. 100% coverage!");
    const { findings } = runTesting(b);
    expect(findings.map((f) => [f.id, f.category, f.isHeuristic])).toEqual([
      ["testing-001", "testing", true],
      ["docs-001", "documentation", true],
    ]);
  });

  it("measures how often source changes come with tests", () => {
    const b = new SnapshotBuilder();
    b.commit({
      files: [
        ["src/a.ts", "added"],
        ["src/a.test.ts", "added"],
      ],
    });
    b.many(10, () => ({ files: [["src/a.ts"]] }));
    b.commit({ files: [["src/a.ts"], ["src/a.test.ts"]] });
    const { metrics, findings } = runTesting(b);
    expect(metrics.sourceCommits).toBe(12);
    expect(metrics.sourceCommitsWithTests).toBe(2);
    expect(metrics.testTouchRatio).toBeCloseTo(0.167, 3);
    expect(
      findings.find((f) => /touched no tests/.test(f.title))?.evidence.commitShas,
    ).toHaveLength(10);
    // src/a.ts has a matching test, so it is not an untested hotspot.
    expect(metrics.untestedHotspots).toBe(0);
  });

  it("matches index files by directory and lists untested hotspots", () => {
    const b = new SnapshotBuilder();
    b.commit({
      files: [
        ["src/parser/index.ts", "added"],
        ["test/parser.test.ts", "added"],
        ["src/lexer.ts", "added"],
      ],
    });
    b.many(6, () => ({ files: [["src/parser/index.ts"], ["src/lexer.ts"]] }));
    const { findings } = runTesting(b);
    const untested = findings.find((f) => /without a matching test/.test(f.title));
    expect(untested?.evidence.filePaths).toEqual(["src/lexer.ts"]);
    expect(untested?.confidence).toBe("low");
  });

  it("lowers confidence when the tree is truncated", () => {
    const b = new SnapshotBuilder();
    b.commit();
    b.tree(
      Array.from({ length: 20 }, (_, i) => `src/m${i}.ts`),
      true,
    );
    const { findings } = runTesting(b);
    expect(findings[0]?.confidence).toBe("low");
  });
});

describe("documentation", () => {
  it.each([
    ["README.md", true],
    ["docs/guide.html", true],
    ["CHANGELOG", true],
    ["notes.txt", true],
    ["requirements.txt", false],
    ["LICENSE.txt", false],
    ["src/index.ts", false],
  ])("isDocPath(%s) = %s", (path, expected) => {
    expect(isDocPath(path)).toBe(expected);
  });

  it("reports a missing README and rare doc changes", () => {
    const b = new SnapshotBuilder().readme(null);
    b.many(25);
    const ctx = buildContext(b.build());
    const sink = new FindingSink(THRESHOLDS);
    const metrics = analyzeDocumentation(ctx, sink);
    expect(metrics).toEqual({ hasReadme: false, readmeLength: 0, docTouchRatio: 0 });
    expect(sink.findings.map((f) => [f.title, f.severity, f.isHeuristic])).toEqual([
      ["No README", "medium", false],
      ["Only 0% of commits touch documentation", "low", true],
    ]);
  });

  it("reports a short README but not regular doc work", () => {
    const b = new SnapshotBuilder().readme("# x");
    b.many(25, (i) => ({ files: i % 2 ? [["docs/a.md"]] : [["src/a.ts"]] }));
    const sink = new FindingSink(THRESHOLDS);
    analyzeDocumentation(buildContext(b.build()), sink);
    expect(sink.findings.map((f) => f.title)).toEqual(["README is only 3 characters"]);
  });
});

describe("untested hotspot exclusions", () => {
  it("skips declarations, examples and benchmarks, and matches index files by repo name", () => {
    const b = new SnapshotBuilder({ fullName: "acme/widgets" });
    const paths = [
      "source/index.ts",
      "source/index.d.ts",
      "examples/demo.ts",
      "benchmark.js",
      "source/util.ts",
    ];
    b.commit({
      files: [
        ...paths.map((p): [string, "added"] => [p, "added"]),
        ["test/widgets.test.ts", "added"],
      ],
    });
    b.many(6, () => ({ files: paths.map((p): [string] => [p]) }));
    const { findings } = runTesting(b);
    expect(
      findings.find((f) => /without a matching test/.test(f.title))?.evidence.filePaths,
    ).toEqual(["source/util.ts"]);
  });
});
