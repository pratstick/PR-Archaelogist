import { describe, expect, it } from "vitest";

import {
  analyzeCommits,
  classifyLargeCommits,
  isConventional,
  isFinalFamily,
  isLowSignalSubject,
  isRevert,
  normalizeSubject,
} from "@/lib/analyzer/commits";
import { buildContext, FindingSink } from "@/lib/analyzer/context";
import { THRESHOLDS } from "@/lib/analyzer/thresholds";
import { SnapshotBuilder } from "@/tests/helpers/dataset";

function run(b: SnapshotBuilder) {
  const ctx = buildContext(b.build());
  const sink = new FindingSink(THRESHOLDS);
  return { metrics: analyzeCommits(ctx, sink), findings: sink.findings, ctx };
}

describe("message classifiers", () => {
  it.each([
    ["fix", true],
    ["Fix.", true],
    ["fixes", true],
    ["WIP", true],
    ["update", true],
    ["updated", true],
    ["asdfff", true],
    ["...", true],
    ["x", true],
    ["  ", true],
    ["fix typo in README", false],
    ["Add retry to fetch", false],
    ["updates the parser", false],
  ])("isLowSignalSubject(%j) = %s", (subject, expected) => {
    expect(isLowSignalSubject(subject)).toBe(expected);
  });

  it.each([
    ["final", true],
    ["final2", true],
    ["Final fix", true],
    ["final_v3", true],
    ["actually final", true],
    ["really_final", true],
    ["actualfinal", true],
    ["finally works", false],
    ["finalize API", false],
  ])("isFinalFamily(%j) = %s", (subject, expected) => {
    expect(isFinalFamily(subject)).toBe(expected);
  });

  it.each([
    ["feat: add x", true],
    ["fix(parser): handle y", true],
    ["feat!: drop node 18", true],
    ["chore(deps)!: bump", true],
    ["feat:missing space", false],
    ["feature: add x", false],
    ["Add x", false],
  ])("isConventional(%j) = %s", (subject, expected) => {
    expect(isConventional(subject)).toBe(expected);
  });

  it("detects reverts and normalizes subjects", () => {
    expect(isRevert('Revert "Add x"')).toBe(true);
    expect(isRevert("revert: x")).toBe(true);
    expect(isRevert("Reverting is fine")).toBe(false);
    expect(normalizeSubject("  Fix   THE  bug!!  ")).toBe("fix the bug");
  });

  it("handles pathological input in linear time", () => {
    const evil = `${"final ".repeat(5000)}${"a".repeat(20000)}`;
    const started = performance.now();
    isFinalFamily(evil);
    isLowSignalSubject(evil);
    isConventional(`feat(${"(".repeat(20000)}`);
    expect(performance.now() - started).toBeLessThan(200);
  });
});

describe("analyzeCommits", () => {
  it("returns zeroed metrics and no findings for an empty window", () => {
    const { metrics, findings } = run(new SnapshotBuilder());
    expect(metrics.totalCommits).toBe(0);
    expect(metrics.commitsPerWeek).toBe(0);
    expect(metrics.lowSignalRatio).toBe(0);
    expect(metrics.initialImportSha).toBeNull();
    expect(findings).toEqual([]);
  });

  it("flags low-signal, final-family, duplicate and revert commits with their SHAs", () => {
    const b = new SnapshotBuilder();
    const root = b.commit({ message: "Initial commit" });
    const lows = b.many(4, (i) => ({ message: ["fix", "wip", "update", "fix"][i] }));
    const finals = [b.commit({ message: "final" }), b.commit({ message: "final2" })];
    const dups = b.many(3, () => ({ message: "Bump deps" }));
    const reverts = b.many(3, (i) => ({ message: `Revert "thing ${i}"` }));
    b.many(4, (i) => ({ message: `Implement feature ${i}` }));

    const { metrics, findings } = run(b);
    expect(metrics.totalCommits).toBe(17);
    expect(metrics.lowSignalCount).toBe(4);
    expect(metrics.finalFamilyCount).toBe(2);
    expect(metrics.duplicateSubjectGroups).toBe(1);
    expect(metrics.revertCount).toBe(3);
    expect(metrics.initialImportSha).toBe(root);
    expect(metrics.featureMessageRatio).toBeCloseTo(4 / 17, 2);

    const byTitle = (re: RegExp) => findings.find((f) => re.test(f.title));
    expect(byTitle(/low-information/)?.evidence.commitShas).toEqual(lows);
    expect(byTitle(/low-information/)?.isHeuristic).toBe(true);
    expect(byTitle(/final/)?.evidence.commitShas).toEqual(finals);
    expect(byTitle(/used 3 times/)?.evidence.commitShas).toEqual(dups);
    expect(byTitle(/revert/)?.evidence.commitShas).toEqual(reverts);
    expect(findings.map((f) => f.id)).toEqual([
      "commit-001",
      "commit-002",
      "commit-003",
      "commit-004",
    ]);
  });

  it("excludes merge commits from all message metrics", () => {
    const b = new SnapshotBuilder();
    b.commit({ message: "Initial" });
    b.many(5, () => ({ message: "Merge branch 'x'", merge: true }));
    b.many(5, (i) => ({ message: `Real work ${i}` }));
    const { metrics } = run(b);
    expect(metrics.mergeCommits).toBe(5);
    expect(metrics.nonMergeCommits).toBe(6);
    expect(metrics.duplicateSubjectGroups).toBe(0);
  });

  it("finds monster commits but never the root import", () => {
    const b = new SnapshotBuilder();
    b.commit({ files: [["src/huge.ts", "added", 50_000, 0]] });
    b.many(20, () => ({ files: [["src/a.ts", "modified", 10, 2]] }));
    const big = b.commit({ files: [["src/b.ts", "modified", 3000, 100]] });
    const wide = b.commit({
      files: Array.from({ length: 60 }, (_, i): [string, "modified", number, number] => [
        `src/m${i}.ts`,
        "modified",
        1,
        0,
      ]),
    });
    const { metrics, findings } = run(b);
    expect(metrics.largeCommitCount).toBe(2);
    const finding = findings.find((f) => /monster/.test(f.title));
    expect(finding?.evidence.commitShas).toEqual([big, wide]);
    expect(finding?.evidence.metrics.largestChurn).toBe(3100);
  });

  it("ignores generated files when sizing commits", () => {
    const b = new SnapshotBuilder();
    b.commit({ message: "init" });
    b.many(10, () => ({ files: [["src/a.ts", "modified", 3, 1]] }));
    b.commit({
      files: [
        ["package-lock.json", "modified", 20_000, 19_000],
        ["src/a.ts", "modified", 1, 0],
      ],
    });
    const { metrics } = run(b);
    expect(metrics.largeCommitCount).toBe(0);
  });

  it("uses commit totals when the file list is truncated", () => {
    const b = new SnapshotBuilder();
    b.commit({ message: "init" });
    b.many(5);
    b.commit({ files: [["src/a.ts", "modified", 1, 0]], filesTruncated: true, changedFiles: 400 });
    const { ctx, metrics } = run(b);
    expect(ctx.work[ctx.work.length - 1]?.fileCount).toBe(400);
    expect(metrics.largeCommitCount).toBe(1);
  });

  it("detects mixed-concern commits across top-level directories", () => {
    const b = new SnapshotBuilder();
    b.commit({ message: "init" });
    const dirs = ["src", "docs", "test", "scripts"];
    const mixed = b.commit({
      files: Array.from({ length: 16 }, (_, i): [string] => [`${dirs[i % 4]}/f${i}.ts`]),
    });
    b.commit({ files: Array.from({ length: 16 }, (_, i): [string] => [`src/f${i}.ts`]) });
    const { metrics, findings } = run(b);
    expect(metrics.mixedConcernCount).toBe(1);
    expect(findings.find((f) => f.category === "architecture")?.evidence.commitShas).toEqual([
      mixed,
    ]);
  });

  it("classifyLargeCommits scales the threshold with P90 churn", () => {
    const b = new SnapshotBuilder();
    b.commit({ message: "init" });
    b.many(20, () => ({ files: [["src/a.ts", "modified", 600, 0]] }));
    b.commit({ files: [["src/a.ts", "modified", 1500, 0]] });
    const info = classifyLargeCommits(buildContext(b.build()));
    expect(info.p90).toBe(600);
    expect(info.thresholdChurn).toBe(1800);
    expect(info.large).toHaveLength(0);
  });
});
