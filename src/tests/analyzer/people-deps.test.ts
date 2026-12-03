import { describe, expect, it } from "vitest";

import { buildContext, FindingSink } from "@/lib/analyzer/context";
import { analyzeContributors, busFactor, contributorKey } from "@/lib/analyzer/contributors";
import { analyzeDependencies, diffManifests } from "@/lib/analyzer/dependencies";
import { THRESHOLDS } from "@/lib/analyzer/thresholds";
import { SnapshotBuilder } from "@/tests/helpers/dataset";

function ctxOf(b: SnapshotBuilder) {
  return { ctx: buildContext(b.build()), sink: new FindingSink(THRESHOLDS) };
}

describe("contributors", () => {
  it("handles an empty window", () => {
    const { ctx, sink } = ctxOf(new SnapshotBuilder());
    expect(analyzeContributors(ctx, sink)).toEqual({
      contributorCount: 0,
      botCommits: 0,
      topShare: 0,
      busFactor: 0,
    });
    expect(sink.findings).toEqual([]);
  });

  it("keys by login, falling back to the normalized author name", () => {
    const b = new SnapshotBuilder();
    b.commit({ author: "Ada", login: "Ada-L" });
    b.commit({ author: "  Bob ", login: null });
    const { ctx } = ctxOf(b);
    expect(ctx.work.map(contributorKey)).toEqual(["@ada-l", "name:bob"]);
  });

  it("excludes bots and reports a single contributor without naming them", () => {
    const b = new SnapshotBuilder();
    b.many(12, () => ({ author: "Grace", login: "grace" }));
    b.many(3, () => ({ author: "dependabot[bot]", login: "dependabot[bot]" }));
    b.commit({ author: "renovate-bot", login: "renovate[bot]" });
    const { ctx, sink } = ctxOf(b);
    const metrics = analyzeContributors(ctx, sink);
    expect(metrics).toEqual({ contributorCount: 1, botCommits: 4, topShare: 1, busFactor: 1 });
    expect(sink.findings).toHaveLength(1);
    expect(JSON.stringify(sink.findings)).not.toMatch(/grace/i);
  });

  it("reports concentration when one person dominates", () => {
    const b = new SnapshotBuilder();
    b.many(18, () => ({ login: "a" }));
    b.many(2, () => ({ login: "b" }));
    const { ctx, sink } = ctxOf(b);
    const metrics = analyzeContributors(ctx, sink);
    expect(metrics.topShare).toBe(0.9);
    expect(sink.findings[0]?.isHeuristic).toBe(true);
    expect(sink.findings[0]?.confidence).toBe("medium");
  });

  it("computes the bus factor", () => {
    expect(busFactor([])).toBe(0);
    expect(
      busFactor([
        ["a", 5],
        ["b", 5],
      ]),
    ).toBe(1);
    expect(
      busFactor([
        ["a", 4],
        ["b", 3],
        ["c", 3],
      ]),
    ).toBe(2);
  });
});

describe("diffManifests", () => {
  const v = (
    sha: string,
    deps: Record<string, string>,
    extra: Partial<{ deleted: boolean; parseError: string; path: string }> = {},
  ) => ({
    path: extra.path ?? "package.json",
    ecosystem: "npm" as const,
    sha,
    date: "2024-01-01T00:00:00Z",
    deleted: extra.deleted ?? false,
    deps,
    ...(extra.parseError ? { parseError: extra.parseError } : {}),
  });

  it("treats the first version as a baseline and diffs the rest", () => {
    const { changes, flipFlops } = diffManifests([
      v("1", { a: "1", b: "1" }),
      v("2", { a: "2", c: "1" }),
    ]);
    expect(changes).toEqual([
      { path: "package.json", dep: "a", kind: "bumped", sha: "2" },
      { path: "package.json", dep: "b", kind: "removed", sha: "2" },
      { path: "package.json", dep: "c", kind: "added", sha: "2" },
    ]);
    expect(flipFlops).toEqual([]);
  });

  it("detects remove-then-re-add flip-flops, including via manifest deletion", () => {
    const { flipFlops } = diffManifests([
      v("1", { left: "1" }),
      v("2", {}, { deleted: true }),
      v("3", { left: "2" }),
    ]);
    expect(flipFlops).toEqual([{ path: "package.json", dep: "left", shas: ["1", "2", "3"] }]);
  });

  it("does not treat an add-remove as a flip-flop", () => {
    const { flipFlops } = diffManifests([v("1", {}), v("2", { x: "1" }), v("3", {})]);
    expect(flipFlops).toEqual([]);
  });

  it("skips unparseable versions instead of reading them as empty", () => {
    const { changes } = diffManifests([
      v("1", { a: "1" }),
      v("2", {}, { parseError: "bad" }),
      v("3", { a: "1" }),
    ]);
    expect(changes).toEqual([]);
  });

  it("diffs each manifest path separately and ignores prototype-like names safely", () => {
    const { changes } = diffManifests([
      v("1", {}, { path: "a/package.json" }),
      v("2", { constructor: "1", __proto__x: "1" }, { path: "a/package.json" }),
      v("3", { z: "1" }, { path: "b/package.json" }),
    ]);
    expect(changes.map((c) => c.dep)).toEqual(["__proto__x", "constructor"]);
  });
});

describe("analyzeDependencies", () => {
  it("handles no manifests", () => {
    const b = new SnapshotBuilder();
    b.commit();
    const { ctx, sink } = ctxOf(b);
    expect(analyzeDependencies(ctx, sink)).toMatchObject({
      manifestCount: 0,
      depsAdded: 0,
      flipFlops: 0,
    });
    expect(sink.findings).toEqual([]);
  });

  it("reports frequent manifest changes and dependency churn", () => {
    const b = new SnapshotBuilder();
    const touching = b.many(6, () => ({ files: [["package.json"], ["src/a.ts"]] }));
    b.many(4);
    const deps = (n: number) =>
      Object.fromEntries(Array.from({ length: n }, (_, i) => [`d${i}`, "1"]));
    b.manifest({ path: "package.json", sha: touching[0] ?? "", deleted: false, deps: {} });
    b.manifest({ path: "package.json", sha: touching[1] ?? "", deleted: false, deps: deps(12) });
    const { ctx, sink } = ctxOf(b);
    const metrics = analyzeDependencies(ctx, sink);
    expect(metrics.manifestTouchCount).toBe(6);
    expect(metrics.manifestTouchRatio).toBe(0.6);
    expect(metrics.depsAdded).toBe(12);
    expect(sink.findings.map((f) => f.id)).toEqual(["deps-001", "deps-002"]);
    expect(sink.findings[0]?.evidence.commitShas).toEqual([...touching].reverse());
  });
});
