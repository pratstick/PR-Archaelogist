import { describe, expect, it } from "vitest";

import { buildContext, FindingSink } from "@/lib/analyzer/context";
import { buildFileHistory } from "@/lib/analyzer/file-history";
import {
  analyzeHotspots,
  hotspotScore,
  longestDirStreak,
  rankHotspots,
} from "@/lib/analyzer/hotspots";
import { THRESHOLDS } from "@/lib/analyzer/thresholds";
import { SnapshotBuilder } from "@/tests/helpers/dataset";

function run(b: SnapshotBuilder) {
  const ctx = buildContext(b.build());
  const sink = new FindingSink(THRESHOLDS);
  const history = buildFileHistory(ctx);
  return { metrics: analyzeHotspots(ctx, history, sink), findings: sink.findings, history, ctx };
}

describe("buildFileHistory", () => {
  it("follows rename chains and keeps earlier names", () => {
    const b = new SnapshotBuilder();
    b.commit({ files: [["src/a.ts", "added", 10, 0]] });
    b.commit({ files: [["src/b.ts", "renamed", 1, 1, "src/a.ts"]] });
    b.commit({ files: [["lib/c.ts", "renamed", 2, 0, "src/b.ts"]] });
    b.commit({ files: [["lib/c.ts", "modified", 3, 3]] });
    const { history } = run(b);
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({
      path: "lib/c.ts",
      previousPaths: ["src/a.ts", "src/b.ts"],
      touches: 4,
      churn: 20,
    });
  });

  it("treats a rename of a pre-window file as a new identity with its old name", () => {
    const b = new SnapshotBuilder({ hasOlderHistory: true });
    b.commit({ files: [["new.ts", "renamed", 0, 0, "old.ts"]] });
    const { history } = run(b);
    expect(history[0]).toMatchObject({ path: "new.ts", previousPaths: ["old.ts"] });
  });

  it("skips merge commits and generated files", () => {
    const b = new SnapshotBuilder();
    b.commit({
      files: [
        ["src/a.ts", "added"],
        ["dist/a.js", "added"],
        ["yarn.lock", "modified"],
      ],
    });
    b.commit({ files: [["src/a.ts"]], merge: true });
    const { history } = run(b);
    expect(history.map((h) => [h.path, h.touches])).toEqual([["src/a.ts", 1]]);
  });

  it("re-adding a removed file revives the same identity", () => {
    const b = new SnapshotBuilder();
    b.commit({ files: [["a.ts", "added"]] });
    b.commit({ files: [["a.ts", "removed"]] });
    b.commit({ files: [["a.ts", "added"]] });
    const { history } = run(b);
    expect(history).toHaveLength(1);
    expect(history[0]?.removed).toBeNull();
    expect(history[0]?.touches).toBe(3);
  });
});

describe("rankHotspots", () => {
  it("scores touches × ln(1 + churn), excludes removed files, docs and manifests", () => {
    const b = new SnapshotBuilder();
    b.many(6, () => ({
      files: [["src/hot.ts", "modified", 50, 10], ["README.md"], ["package.json"]],
    }));
    b.many(2, () => ({ files: [["src/cold.ts", "modified", 500, 0]] }));
    b.commit({ files: [["src/gone.ts", "added", 900, 0]] });
    b.commit({ files: [["src/gone.ts", "removed", 0, 900]] });
    const ranked = rankHotspots(run(b).history);
    expect(ranked.map((h) => h.path)).toEqual(["src/hot.ts", "src/cold.ts"]);
    expect(ranked[0]?.score).toBe(hotspotScore(6, 360));
  });

  it("breaks score ties by path", () => {
    const b = new SnapshotBuilder();
    b.commit({ files: [["b.ts"], ["a.ts"]] });
    expect(rankHotspots(run(b).history).map((h) => h.path)).toEqual(["a.ts", "b.ts"]);
  });
});

describe("longestDirStreak", () => {
  it("finds the longest consecutive run per directory", () => {
    const dirs = [
      ["src/a/x.ts"],
      ["src/a/y.ts", "docs/r.md"],
      ["src/a/z.ts"],
      ["docs/q.md"],
      ["src/a/x.ts"],
    ];
    expect(longestDirStreak(dirs, 2)).toEqual({
      dir: "src/a/",
      length: 3,
      startIndex: 0,
      endIndex: 2,
    });
    expect(longestDirStreak(dirs, 1)).toEqual({
      dir: "src/",
      length: 3,
      startIndex: 0,
      endIndex: 2,
    });
    expect(longestDirStreak([], 1)).toBeNull();
    expect(longestDirStreak([["root.ts"]], 1)).toBeNull();
  });
});

describe("analyzeHotspots", () => {
  it("produces no findings for an empty window", () => {
    const { metrics, findings } = run(new SnapshotBuilder());
    expect(metrics.hotspots).toEqual([]);
    expect(metrics.changeConcentration).toBe(0);
    expect(metrics.longestDirStreak).toBeNull();
    expect(findings).toEqual([]);
  });

  it("emits hotspot findings with touching SHAs (newest first) and paths", () => {
    const b = new SnapshotBuilder();
    const shas = b.many(12, () => ({ files: [["src/core/engine.ts", "modified", 20, 5]] }));
    b.many(3, (i) => ({ files: [[`src/util${i}.ts`]] }));
    const { findings, metrics } = run(b);
    const top = findings.find((f) => f.id === "hotspot-001");
    expect(top?.title).toBe("src/core/engine.ts changed in 12 commits");
    expect(top?.evidence.filePaths).toEqual(["src/core/engine.ts"]);
    expect(top?.evidence.commitShas).toEqual([...shas].reverse());
    expect(metrics.longestDirStreak).toMatchObject({ dir: "src/core/", length: 12 });
    expect(findings.some((f) => /consecutive/.test(f.title))).toBe(true);
  });

  it("reports change concentration across many files", () => {
    const b = new SnapshotBuilder();
    b.many(30, (i) => ({ files: [[`src/f${i}.ts`, "modified", 1, 0]] }));
    b.many(10, () => ({ files: [["src/big.ts", "modified", 500, 0]] }));
    const { metrics, findings } = run(b);
    expect(metrics.changeConcentration).toBeGreaterThan(0.9);
    expect(findings.some((f) => /of source churn in 4 files/.test(f.title))).toBe(true);
  });

  it("reports TODO markers from the scan", () => {
    const b = new SnapshotBuilder();
    b.commit();
    b.todo("src/a.ts", 7).todo("src/b.ts", 5).todo("src/c.ts", 0);
    const { findings, metrics } = run(b);
    expect(metrics.todoMarkers).toBe(12);
    const todo = findings.find((f) => /TODO/.test(f.title));
    expect(todo?.evidence.filePaths).toEqual(["src/a.ts", "src/b.ts"]);
  });
});
