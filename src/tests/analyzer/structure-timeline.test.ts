import { describe, expect, it } from "vitest";

import { buildContext, FindingSink } from "@/lib/analyzer/context";
import { buildFileHistory } from "@/lib/analyzer/file-history";
import { analyzeStructure, replayStructure } from "@/lib/analyzer/structure";
import { abandonedGroups, analyzeSurvival, shortLivedFiles } from "@/lib/analyzer/survival";
import { THRESHOLDS } from "@/lib/analyzer/thresholds";
import { buildTimeline } from "@/lib/analyzer/timeline";
import { type FileSpec, SnapshotBuilder } from "@/tests/helpers/dataset";

const files = (prefix: string, n: number, status: FileSpec[1] = "added"): FileSpec[] =>
  Array.from({ length: n }, (_, i): FileSpec =>
    status === "removed"
      ? [`${prefix}${i}.ts`, status, 0, 10]
      : [`${prefix}${i}.ts`, status, 10, 0],
  );

describe("replayStructure", () => {
  it("reconstructs the window-start file set from the HEAD tree", () => {
    const b = new SnapshotBuilder({ hasOlderHistory: true });
    b.commit({ files: [["src/new.ts", "added"]] });
    b.commit({ files: [["src/old.ts", "removed"]] });
    b.commit({ files: [["src/moved.ts", "renamed", 0, 0, "src/orig.ts"]] });
    b.tree(["src/keep.ts", "src/new.ts", "src/moved.ts", "package-lock.json"]);
    const replay = replayStructure(buildContext(b.build()));
    // Start: keep, old, orig (lockfile excluded). End: keep, new, moved.
    expect(replay.liveStart).toBe(3);
    expect(replay.liveEnd).toBe(3);
    expect(replay.steps.map((s) => [s.liveBefore, s.liveAfter])).toEqual([
      [3, 4],
      [4, 3],
      [3, 3],
    ]);
  });

  it("is empty for an empty window", () => {
    const replay = replayStructure(buildContext(new SnapshotBuilder().tree([]).build()));
    expect(replay).toEqual({ steps: [], liveStart: 0, liveEnd: 0 });
  });

  it("flags structural events and major rewrites, never the root commit", () => {
    const b = new SnapshotBuilder();
    b.commit({ files: files("app/a", 40) });
    b.many(3, () => ({ files: [["app/a0.ts"]] }));
    const growth = b.commit({ files: files("lib/b", 15) });
    const rewrite = b.commit({ files: files("app/a", 40, "removed") });
    const ctx = buildContext(b.build());
    const replay = replayStructure(ctx);
    const flagged = replay.steps.filter((s) => s.isStructuralEvent).map((s) => s.commit.sha);
    expect(flagged).toEqual([growth, rewrite]);
    const last = replay.steps.at(-1);
    expect(last?.isMajorRewrite).toBe(true);
    expect(last?.removedTopDirs).toEqual(["app/"]);

    const sink = new FindingSink(THRESHOLDS);
    const metrics = analyzeStructure(ctx, replay, sink);
    expect(metrics).toMatchObject({ structuralEvents: 2, majorRewrites: 1, approximate: false });
    expect(sink.findings.map((f) => f.id)).toEqual(["arch-001", "arch-002"]);
    expect(sink.findings[0]?.evidence.commitShas).toEqual([rewrite]);
    expect(sink.findings[0]?.confidence).toBe("medium");
  });

  it("marks results approximate when the tree is truncated", () => {
    const b = new SnapshotBuilder();
    b.commit();
    b.tree(["src/a.ts"], true);
    const ctx = buildContext(b.build());
    expect(
      analyzeStructure(ctx, replayStructure(ctx), new FindingSink(THRESHOLDS)).approximate,
    ).toBe(true);
  });

  it("reports strong file growth", () => {
    const b = new SnapshotBuilder({ hasOlderHistory: true });
    b.many(10, (i) => ({ files: files(`src/m${i}_`, 3) }));
    b.tree([
      ...Array.from({ length: 10 }, (_, i) => `old/f${i}.ts`),
      ...Array.from({ length: 30 }, (_, i) => `src/m${Math.floor(i / 3)}_${i % 3}.ts`),
    ]);
    const ctx = buildContext(b.build());
    const sink = new FindingSink(THRESHOLDS);
    const metrics = analyzeStructure(ctx, replayStructure(ctx), sink);
    expect(metrics).toMatchObject({ liveFilesStart: 10, liveFilesEnd: 40, fileGrowth: 3 });
    expect(sink.findings.some((f) => /grew 300%/.test(f.title))).toBe(true);
  });
});

describe("survival", () => {
  it("finds files added and deleted within the window, grouped by directory", () => {
    const b = new SnapshotBuilder();
    b.commit({ files: [["README.md", "added"]] });
    const add = b.commit({ files: files("src/experiment/x", 4) });
    b.many(5);
    const del = b.commit({ files: files("src/experiment/x", 4, "removed") });
    b.commit({ files: [["src/keep.ts", "added"]] });
    const ctx = buildContext(b.build());
    const history = buildFileHistory(ctx);
    const short = shortLivedFiles(history, 60);
    expect(short).toHaveLength(4);
    expect(short[0]?.lifetimeDays).toBe(6);
    const groups = abandonedGroups(short, 3, 200);
    expect(groups.map((g) => [g.dir, g.files.length, g.lines])).toEqual([
      ["src/experiment/", 4, 40],
    ]);

    const sink = new FindingSink(THRESHOLDS);
    const metrics = analyzeSurvival(ctx, history, sink);
    expect(metrics).toMatchObject({ shortLivedFiles: 4, abandonedGroups: 1, staleBranches: 0 });
    expect(sink.findings[0]?.evidence.commitShas).toEqual([add, del]);
  });

  it("ignores long-lived and pre-window files", () => {
    const b = new SnapshotBuilder({ hasOlderHistory: true });
    b.commit({ files: [["old.ts", "removed"]] });
    b.commit({ files: files("src/x", 3) });
    b.wait(24 * 100);
    b.commit({ files: files("src/x", 3, "removed") });
    const ctx = buildContext(b.build());
    expect(shortLivedFiles(buildFileHistory(ctx), 60)).toEqual([]);
  });

  it("reports stale branches relative to HEAD, not the wall clock", () => {
    const b = new SnapshotBuilder({ start: "2020-06-01T00:00:00Z" });
    b.commit();
    b.branch("old-feature", "2020-01-01T00:00:00Z");
    b.branch("recent", "2020-05-20T00:00:00Z");
    b.branch("unknown", null);
    const ctx = buildContext(b.build());
    const sink = new FindingSink(THRESHOLDS);
    const metrics = analyzeSurvival(ctx, buildFileHistory(ctx), sink);
    expect(metrics.staleBranches).toBe(1);
    expect(sink.findings[0]?.evidence.branches).toEqual(["old-feature"]);
  });
});

describe("buildTimeline", () => {
  it("returns no eras for an empty window", () => {
    const ctx = buildContext(new SnapshotBuilder().tree([]).build());
    expect(buildTimeline(ctx, replayStructure(ctx))).toEqual([]);
  });

  it("labels the first era as initial development when the window reaches the root", () => {
    const b = new SnapshotBuilder();
    b.commit({ files: files("src/a", 5) });
    b.many(6, (i) => ({ files: [[`src/a${i % 5}.ts`, "modified", 100, 20]] }));
    const ctx = buildContext(b.build());
    const eras = buildTimeline(ctx, replayStructure(ctx));
    expect(eras).toHaveLength(1);
    expect(eras[0]).toMatchObject({
      label: "Initial development",
      commits: 7,
      startReason: "window_start",
    });
  });

  it("splits at dormancy and structural events, merging short eras", () => {
    const b = new SnapshotBuilder({ hasOlderHistory: true });
    b.many(8, () => ({ files: [["src/a.ts", "modified", 5, 1]] }));
    b.wait(24 * 120);
    b.many(8, () => ({ files: [["lib/b.ts", "modified", 200, 50]] }));
    const event = b.commit({ files: files("pkg/n", 30) });
    b.many(6, () => ({ files: [["pkg/n0.ts", "modified", 5, 0]] }));
    b.commit({ files: [["src/a.ts"]] }); // lone trailing commit stays in the previous era
    b.tree(["src/a.ts", "lib/b.ts", ...Array.from({ length: 30 }, (_, i) => `pkg/n${i}.ts`)]);
    const ctx = buildContext(b.build());
    const eras = buildTimeline(ctx, replayStructure(ctx));
    expect(eras.map((e) => [e.label, e.commits, e.startReason])).toEqual([
      ["Maintenance", 8, "window_start"],
      ["lib/ focus", 8, "dormancy"],
      ["Rapid expansion", 8, "structural_event"],
    ]);
    expect(eras[2]?.eventShas).toEqual([event]);
    expect(eras[2]).toMatchObject({ liveFilesStart: 2, liveFilesEnd: 32 });
    expect(eras.map((e) => e.index)).toEqual([0, 1, 2]);
  });

  it("labels rename-heavy eras as refactoring and collapses equal neighbours", () => {
    const b = new SnapshotBuilder({ hasOlderHistory: true });
    b.many(6, () => ({ files: [["src/a.ts", "modified", 1, 0]] }));
    b.wait(24 * 120);
    b.many(6, (i) => ({
      files: [
        [`lib/r${i}.ts`, "renamed", 0, 0, `src/r${i}.ts`],
        [`lib/q${i}.ts`, "renamed", 0, 0, `src/q${i}.ts`],
      ],
    }));
    b.tree([
      "src/a.ts",
      ...Array.from({ length: 6 }, (_, i) => [`lib/r${i}.ts`, `lib/q${i}.ts`]).flat(),
    ]);
    const ctx = buildContext(b.build());
    const eras = buildTimeline(ctx, replayStructure(ctx));
    expect(eras.map((e) => e.label)).toEqual(["Maintenance", "Refactoring phase"]);
    expect(eras[1]?.filesRenamed).toBe(12);
  });
});
