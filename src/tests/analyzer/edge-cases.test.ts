/**
 * Adversarial and edge-case tests for the forensic engine.
 *
 * Tests prefixed "BUG:" expose real defects and are intentionally left failing until the
 * analyzer is fixed. Everything else is a guard against regressions on hostile input.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { analyzeSnapshot } from "@/lib/analyzer";
import { weekStart } from "@/lib/analyzer/activity";
import { isLowSignalSubject, normalizeSubject } from "@/lib/analyzer/commits";
import { buildContext, FindingSink, localDayHour } from "@/lib/analyzer/context";
import { diffManifests } from "@/lib/analyzer/dependencies";
import { buildFileHistory } from "@/lib/analyzer/file-history";
import { THRESHOLDS } from "@/lib/analyzer/thresholds";
import { isGeneratedPath } from "@/lib/paths";
import { INTERPRETATIONS } from "@/lib/report/templates";
import type { AnalysisResult } from "@/types/analysis";
import type { FileSpec } from "@/tests/helpers/dataset";
import type { CommitRecord, ManifestVersion, RepoSnapshot } from "@/types/github";
import { SnapshotBuilder } from "@/tests/helpers/dataset";

// ---------------------------------------------------------------------------------------
// Helpers

const AUTHOR = "Zebulon Quartermaine";
const LOGIN = "zq-dev";

function fixture(name: string): RepoSnapshot {
  const path = fileURLToPath(new URL(`../fixtures/${name}.json`, import.meta.url));
  return JSON.parse(readFileSync(path, "utf8")) as RepoSnapshot;
}

/** Applies `fn` to a deep copy of the snapshot. */
function mutate(snap: RepoSnapshot, fn: (s: RepoSnapshot) => void): RepoSnapshot {
  const copy = structuredClone(snap);
  fn(copy);
  return copy;
}

function setCommit(snap: RepoSnapshot, index: number, patch: Partial<CommitRecord>): void {
  const c = snap.commits[index];
  if (!c) throw new Error(`no commit ${index}`);
  Object.assign(c, patch);
}

function knownPaths(snap: RepoSnapshot): Set<string> {
  const paths = new Set<string>(snap.tree);
  for (const c of snap.commits) {
    for (const f of c.files) {
      paths.add(f.path);
      if (f.previousPath) paths.add(f.previousPath);
    }
  }
  for (const m of snap.manifests) paths.add(m.path);
  for (const t of snap.todoScan) paths.add(t.path);
  return paths;
}

const HEDGE_RE = /\b(may|might|can|could|often|suggests?|tends?|likely|possibly)\b/i;

/** Walks every number in a JSON value, reporting its dotted path. */
function walkNumbers(value: unknown, path: string, out: [string, number][]): void {
  if (typeof value === "number") out.push([path, value]);
  else if (Array.isArray(value)) value.forEach((v, i) => walkNumbers(v, `${path}[${i}]`, out));
  else if (value && typeof value === "object")
    for (const [k, v] of Object.entries(value)) walkNumbers(v, `${path}.${k}`, out);
}

/** Contract checks that must hold for every snapshot, however hostile. */
function expectInvariants(snap: RepoSnapshot, result: AnalysisResult): void {
  // JSON-safe: no NaN/Infinity/undefined sneaking through.
  expect(JSON.parse(JSON.stringify(result))).toEqual(result);

  const numbers: [string, number][] = [];
  walkNumbers(
    { metrics: result.metrics, timeline: result.timeline, archetype: result.archetype },
    "",
    numbers,
  );
  for (const [path, n] of numbers) {
    expect(Number.isFinite(n), `${path} is not finite: ${n}`).toBe(true);
    if (path.endsWith(".burstiness")) {
      expect(n, path).toBeGreaterThanOrEqual(-1);
      expect(n, path).toBeLessThanOrEqual(1);
    } else if (!path.includes(".weight") && !path.includes(".contribution")) {
      expect(n, `${path} is negative`).toBeGreaterThanOrEqual(0);
    }
    if (/(Ratio|Share|changeConcentration)$/.test(path) && !path.endsWith(".testRatio")) {
      expect(n, path).toBeLessThanOrEqual(1);
    }
  }

  // Counting identities.
  const work = snap.commits.filter((c) => c.parents.length <= 1).length;
  expect(result.metrics.commits.nonMergeCommits).toBe(work);
  // Commits with implausible dates are left out of timing metrics (and noted).
  expect(result.metrics.activity.datedCommits).toBeLessThanOrEqual(work);
  expect(result.metrics.activity.buckets.reduce((s, b) => s + b.commits, 0)).toBe(
    result.metrics.activity.datedCommits,
  );
  if (result.metrics.activity.datedCommits < work) {
    expect(result.window.notes.some((n) => /implausible date/.test(n))).toBe(true);
  }
  expect(result.timeline.reduce((s, e) => s + e.commits, 0)).toBe(work);
  for (const h of result.metrics.hotspots.hotspots) {
    expect(h.touches, `${h.path} touches`).toBeLessThanOrEqual(work);
  }
  const hotspotPaths = result.metrics.hotspots.hotspots.map((h) => h.path);
  expect(new Set(hotspotPaths).size).toBe(hotspotPaths.length);

  // Findings: evidence exists, caps hold, no names, hedged, heuristics never "high".
  const shas = new Set([...snap.commits.map((c) => c.sha), ...snap.manifests.map((m) => m.sha)]);
  const paths = knownPaths(snap);
  const pathList = [...paths];
  const branches = new Set(snap.branches.map((b) => b.name));
  const interpretations = new Set<string>(Object.values(INTERPRETATIONS));
  const ids = result.findings.map((f) => f.id);
  expect(new Set(ids).size).toBe(ids.length);
  for (const f of result.findings) {
    if (f.isHeuristic) expect(f.confidence, f.id).not.toBe("high");
    expect(f.evidence.commitShas.length).toBeLessThanOrEqual(THRESHOLDS.maxEvidenceShas);
    expect(f.evidence.filePaths.length).toBeLessThanOrEqual(THRESHOLDS.maxEvidencePaths);
    for (const s of f.evidence.commitShas) expect(shas.has(s), `${f.id} cites ${s}`).toBe(true);
    for (const p of f.evidence.filePaths) {
      const ok = paths.has(p) || (p.endsWith("/") && pathList.some((k) => k.startsWith(p)));
      expect(ok, `${f.id} cites unknown path ${p}`).toBe(true);
    }
    for (const b of f.evidence.branches ?? []) expect(branches.has(b)).toBe(true);
    for (const [k, v] of Object.entries(f.evidence.metrics)) {
      if (typeof v === "number") expect(Number.isFinite(v), `${f.id}.${k}`).toBe(true);
    }
    expect(interpretations.has(f.interpretation), `${f.id} interpretation`).toBe(true);
    const text = `${f.title} ${f.description} ${f.interpretation}`.toLowerCase();
    expect(text).not.toContain(AUTHOR.toLowerCase());
    expect(text).not.toContain(LOGIN);
  }

  // Ranking order: severity, category, id.
  expect(result.findings.map((f) => f.id)).toEqual(
    [...result.findings]
      .sort(
        (a, b) =>
          ["high", "medium", "low", "info"].indexOf(a.severity) -
            ["high", "medium", "low", "info"].indexOf(b.severity) ||
          [
            "commit_quality",
            "code_hotspot",
            "architecture",
            "testing",
            "dependencies",
            "documentation",
            "activity",
            "contributors",
          ].indexOf(a.category) -
            [
              "commit_quality",
              "code_hotspot",
              "architecture",
              "testing",
              "dependencies",
              "documentation",
              "activity",
              "contributors",
            ].indexOf(b.category) ||
          (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
      )
      .map((f) => f.id),
  );
}

/** Analyzes twice (once on a deep copy) and checks byte-identical output and no input mutation. */
function analyzeChecked(snap: RepoSnapshot): AnalysisResult {
  const before = JSON.stringify(snap);
  const a = analyzeSnapshot(snap);
  const b = analyzeSnapshot(structuredClone(snap));
  expect(JSON.stringify(snap)).toBe(before);
  expect(JSON.stringify(b)).toBe(JSON.stringify(a));
  expectInvariants(snap, a);
  return a;
}

// ---------------------------------------------------------------------------------------
// Gallery of hostile snapshots: no crash, invariants hold, deterministic.

function gallery(): [string, () => RepoSnapshot][] {
  return [
    ["empty window", () => new SnapshotBuilder().tree([]).readme(null).build()],
    [
      "single commit",
      () => {
        const b = new SnapshotBuilder();
        b.commit({ author: AUTHOR, login: LOGIN, files: [["src/a.ts", "added", 10, 0]] });
        return b.build();
      },
    ],
    [
      "all merges",
      () => {
        const b = new SnapshotBuilder({ hasOlderHistory: true });
        b.many(12, () => ({ merge: true, author: AUTHOR, login: LOGIN }));
        return b.build();
      },
    ],
    [
      "same timestamp for every commit",
      () => {
        const b = new SnapshotBuilder();
        b.many(40, (i) => ({
          at: "2024-06-01T12:00:00Z",
          author: AUTHOR,
          login: LOGIN,
          message: "fix",
          files: [[`src/f${i % 3}.ts`, i < 3 ? "added" : "modified", 10, 2]],
        }));
        return b.build();
      },
    ],
    [
      "rename chain a -> b -> c and cycle x -> y -> x",
      () => {
        const b = new SnapshotBuilder();
        b.commit({
          files: [
            ["src/a.ts", "added", 50, 0],
            ["src/x.ts", "added", 50, 0],
          ],
        });
        b.many(6, () => ({ files: [["src/a.ts", "modified", 5, 5], ["src/x.ts"]] }));
        b.commit({
          files: [
            ["src/b.ts", "renamed", 0, 0, "src/a.ts"],
            ["src/y.ts", "renamed", 0, 0, "src/x.ts"],
          ],
        });
        b.commit({
          files: [
            ["src/c.ts", "renamed", 1, 1, "src/b.ts"],
            ["src/x.ts", "renamed", 1, 1, "src/y.ts"],
          ],
        });
        return b.build();
      },
    ],
    [
      "copies",
      () => {
        const b = new SnapshotBuilder();
        b.commit({ files: [["src/a.ts", "added", 50, 0]] });
        b.commit({ files: [["src/a2.ts", "copied", 50, 0, "src/a.ts"]] });
        b.many(6, () => ({ files: [["src/a.ts"], ["src/a2.ts"]] }));
        return b.build();
      },
    ],
    [
      "timezone offsets incl. +14:00 and -12:00",
      () => {
        const b = new SnapshotBuilder();
        b.commit({ at: "2024-05-04T23:10:00-07:00" });
        b.commit({ at: "2024-05-05T20:00:00+14:00" });
        b.commit({ at: "2024-05-05T01:00:00-12:00" });
        b.commit({ at: "2024-05-06T09:30:00+05:30" });
        b.many(8, () => ({}));
        return b.build();
      },
    ],
    [
      "commit dated in the future relative to HEAD",
      () => {
        const b = new SnapshotBuilder();
        b.many(5, () => ({}));
        b.commit({ at: "2031-01-01T00:00:00Z" });
        b.many(5, (i) => ({ at: `2024-02-0${i + 1}T10:00:00Z` }));
        return b.build();
      },
    ],
    [
      "filesTruncated commits and truncated tree",
      () => {
        const b = new SnapshotBuilder();
        b.commit({ files: [["src/a.ts", "added", 1, 0]] });
        b.commit({
          filesTruncated: true,
          changedFiles: 3000,
          files: Array.from({ length: 300 }, (_, i): FileSpec => [`src/g${i}.ts`, "added", 1, 0]),
        });
        b.many(5, () => ({}));
        b.tree(["src/a.ts"], true);
        return b.build();
      },
    ],
    [
      "parseError manifests, deleted manifests and __proto__ deps",
      () => {
        const b = new SnapshotBuilder();
        const s1 = b.commit({ files: [["package.json", "added"]] });
        const s2 = b.commit({ files: [["package.json"]] });
        const s3 = b.commit({ files: [["package.json"]] });
        const s4 = b.commit({ files: [["package.json", "removed"]] });
        const deps = (json: string) => JSON.parse(json) as Record<string, string>;
        b.manifest({
          path: "package.json",
          sha: s1,
          deleted: false,
          deps: deps('{"__proto__":"1","constructor":"2","a":"1"}'),
        });
        b.manifest({
          path: "package.json",
          sha: s2,
          deleted: false,
          deps: {},
          parseError: "bad json",
        });
        b.manifest({
          path: "package.json",
          sha: s3,
          deleted: false,
          deps: deps('{"constructor":"3","a":"1"}'),
        });
        b.manifest({ path: "package.json", sha: s4, deleted: true, deps: {} });
        return b.build();
      },
    ],
    [
      "branches with null and odd dates, missing README",
      () => {
        const b = new SnapshotBuilder();
        b.many(6, () => ({}));
        b.branch("feature/null", null);
        b.branch("feature/old", "2020-01-01T00:00:00Z");
        b.branch("feature/future", "2099-01-01T00:00:00Z");
        b.readme(null);
        return b.build();
      },
    ],
    [
      "unicode paths, subjects and authors",
      () => {
        const b = new SnapshotBuilder();
        b.many(25, (i) => ({
          author: i % 2 ? "Zoë Ñúñez" : AUTHOR,
          login: i % 2 ? null : LOGIN,
          message: ["修复", "🐛", "✨ feat: 新功能", "Ünïcödé fix", "\u202eevil"][i % 5],
          files: [[`src/日本語/ファイル${i % 4}.ts`, i < 4 ? "added" : "modified", 7, 3]],
        }));
        return b.build();
      },
    ],
    [
      "generated-only commits and lockfile churn",
      () => {
        const b = new SnapshotBuilder();
        b.many(12, () => ({
          files: [
            ["package-lock.json", "modified", 5000, 5000],
            ["dist/bundle.js", "modified", 900, 900],
          ],
        }));
        return b.build();
      },
    ],
    ...(["vercel_ms", "chalk_chalk", "expressjs_cors"] as const).map(
      (name): [string, () => RepoSnapshot] => [`fixture ${name}`, () => fixture(name)],
    ),
  ];
}

describe("edge cases: invariants and determinism", () => {
  for (const [name, make] of gallery()) {
    it(`${name}: no crash, invariants hold, deterministic`, () => {
      analyzeChecked(make());
    });
  }
});

// ---------------------------------------------------------------------------------------
// Targeted behaviours

describe("edge cases: windows", () => {
  it("all-merge window yields empty work metrics, no timeline and no archetype", () => {
    const b = new SnapshotBuilder({ hasOlderHistory: true });
    b.many(12, () => ({ merge: true }));
    const r = analyzeChecked(b.build());
    expect(r.metrics.commits).toMatchObject({
      totalCommits: 12,
      nonMergeCommits: 0,
      mergeCommits: 12,
    });
    expect(r.timeline).toEqual([]);
    expect(r.archetype).toBeNull();
    expect(r.metrics.activity.burstiness).toBeNull();
  });

  it("same-timestamp commits: zero gaps give null burstiness and one burst, in snapshot order", () => {
    const b = new SnapshotBuilder();
    const shas = b.many(12, () => ({ at: "2024-06-01T12:00:00Z" }));
    const r = analyzeChecked(b.build());
    expect(r.metrics.activity.burstiness).toBeNull();
    expect(r.metrics.activity.medianGapHours).toBe(0);
    expect(r.metrics.activity.burstCount).toBe(1);
    const burst = r.findings.find((f) => f.title.includes("commit burst"));
    expect(burst?.evidence.commitShas).toEqual(shas);
  });

  it("timezone offsets: local weekday/hour come from the written offset", () => {
    expect(localDayHour("2024-05-04T23:10:00-07:00")).toEqual({ day: 6, hour: 23 });
    expect(localDayHour("2024-05-06T05:00:00+14:00")).toEqual({ day: 1, hour: 5 });
    expect(localDayHour("2024-05-05T01:00:00-12:00")).toEqual({ day: 0, hour: 1 });
  });
});

describe("edge cases: renames and copies", () => {
  it("follows a rename chain a -> b -> c as one file", () => {
    const b = new SnapshotBuilder();
    b.commit({ files: [["src/a.ts", "added", 10, 0]] });
    b.many(5, () => ({ files: [["src/a.ts", "modified", 3, 1]] }));
    b.commit({ files: [["src/b.ts", "renamed", 0, 0, "src/a.ts"]] });
    b.commit({ files: [["src/c.ts", "renamed", 2, 2, "src/b.ts"]] });
    const r = analyzeChecked(b.build());
    const hot = r.metrics.hotspots.hotspots.filter((h) => h.path.startsWith("src/"));
    expect(hot.map((h) => h.path)).toEqual(["src/c.ts"]);
    expect(hot[0]?.previousPaths).toEqual(["src/a.ts", "src/b.ts"]);
    expect(hot[0]?.touches).toBe(8);
  });

  it("a rename cycle x -> y -> x keeps a single identity", () => {
    const b = new SnapshotBuilder();
    b.commit({ files: [["src/x.ts", "added", 10, 0]] });
    b.commit({ files: [["src/y.ts", "renamed", 0, 0, "src/x.ts"]] });
    b.commit({ files: [["src/x.ts", "renamed", 0, 0, "src/y.ts"]] });
    const history = buildFileHistory(buildContext(b.build()));
    expect(history).toHaveLength(1);
    expect(history[0]?.path).toBe("src/x.ts");
    expect(history[0]?.touches).toBe(3);
    expect(history[0]?.removed).toBeNull();
  });

  it("a copy starts a new history and leaves the source live", () => {
    const b = new SnapshotBuilder();
    b.commit({ files: [["src/a.ts", "added", 10, 0]] });
    b.commit({ files: [["src/b.ts", "copied", 10, 0, "src/a.ts"]] });
    const history = buildFileHistory(buildContext(b.build()));
    expect(history.map((h) => [h.path, h.touches, h.removed === null])).toEqual([
      ["src/a.ts", 1, true],
      ["src/b.ts", 1, true],
    ]);
  });

  it("regression: a swap (a -> b and b -> a in one commit) does not double-count either file", () => {
    const b = new SnapshotBuilder();
    b.commit({
      files: [
        ["src/a.ts", "added", 10, 0],
        ["src/b.ts", "added", 10, 0],
      ],
    });
    b.commit({
      files: [
        ["src/b.ts", "renamed", 1, 1, "src/a.ts"],
        ["src/a.ts", "renamed", 1, 1, "src/b.ts"],
      ],
    });
    const history = buildFileHistory(buildContext(b.build()));
    for (const h of history) expect(h.touches, h.path).toBeLessThanOrEqual(2);
    expect(new Set(history.map((h) => h.path)).size).toBe(history.length);
  });

  it("regression: a file renamed into a generated path is not reported as a live hotspot", () => {
    // src/build-me.ts is touched 6 times, then moved to dist/ (a generated path). The rename
    // is filtered out with other generated paths, so the history never sees the file leave.
    const b = new SnapshotBuilder();
    b.commit({
      files: [
        ["src/keep.ts", "added", 5, 0],
        ["src/build-me.ts", "added", 50, 0],
      ],
    });
    b.many(6, () => ({ files: [["src/build-me.ts", "modified", 20, 10]] }));
    b.commit({ files: [["dist/build-me.js", "renamed", 0, 0, "src/build-me.ts"]] });
    const snap = b.build();
    expect(snap.tree).not.toContain("src/build-me.ts");
    const r = analyzeSnapshot(snap);
    const tree = new Set(snap.tree);
    for (const h of r.metrics.hotspots.hotspots) expect(tree.has(h.path), h.path).toBe(true);
    // The replay should also end at the HEAD tree (minus generated paths).
    expect(r.metrics.architecture.liveFilesEnd).toBe(
      snap.tree.filter((p) => !isGeneratedPath(p)).length,
    );
  });
});

describe("edge cases: dependencies", () => {
  it("handles deps named __proto__ / constructor / hasOwnProperty without prototype pollution", () => {
    const parse = (json: string) => JSON.parse(json) as Record<string, string>;
    const v = (sha: string, deps: Record<string, string>): ManifestVersion => ({
      path: "package.json",
      ecosystem: "npm",
      sha,
      date: "2024-01-01T00:00:00Z",
      deleted: false,
      deps,
    });
    const { changes, flipFlops } = diffManifests([
      v("s1", parse('{"__proto__":"1.0.0","constructor":"1.0.0"}')),
      v("s2", parse('{"hasOwnProperty":"1.0.0","toString":"2.0.0"}')),
      v("s3", parse('{"__proto__":"2.0.0","constructor":"1.0.0","hasOwnProperty":"1.0.0"}')),
    ]);
    expect(changes).toEqual([
      { path: "package.json", dep: "__proto__", kind: "removed", sha: "s2" },
      { path: "package.json", dep: "constructor", kind: "removed", sha: "s2" },
      { path: "package.json", dep: "hasOwnProperty", kind: "added", sha: "s2" },
      { path: "package.json", dep: "toString", kind: "added", sha: "s2" },
      { path: "package.json", dep: "__proto__", kind: "added", sha: "s3" },
      { path: "package.json", dep: "constructor", kind: "added", sha: "s3" },
      { path: "package.json", dep: "toString", kind: "removed", sha: "s3" },
    ]);
    expect(flipFlops.map((f) => f.dep)).toEqual(["__proto__", "constructor"]);
    expect(Object.prototype).not.toHaveProperty("1.0.0");
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it("dependency key order in a manifest does not change the result", () => {
    const v = (sha: string, deps: Record<string, string>): ManifestVersion => ({
      path: "package.json",
      ecosystem: "npm",
      sha,
      date: "2024-01-01T00:00:00Z",
      deleted: false,
      deps,
    });
    const a = diffManifests([v("s1", { a: "1", b: "1" }), v("s2", { c: "1", a: "2" })]);
    const b = diffManifests([v("s1", { b: "1", a: "1" }), v("s2", { a: "2", c: "1" })]);
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
  });

  it("an unparseable version between two readable ones is skipped, not read as removals", () => {
    const v = (
      sha: string,
      deps: Record<string, string>,
      parseError?: string,
    ): ManifestVersion => ({
      path: "package.json",
      ecosystem: "npm",
      sha,
      date: "2024-01-01T00:00:00Z",
      deleted: false,
      deps,
      ...(parseError ? { parseError } : {}),
    });
    const { changes, flipFlops } = diffManifests([
      v("s1", { a: "1" }),
      v("s2", {}, "Unexpected token"),
      v("s3", { a: "1" }),
    ]);
    expect(changes).toEqual([]);
    expect(flipFlops).toEqual([]);
  });
});

describe("edge cases: findings contract", () => {
  it("caps evidence at the configured limits on a 60-commit low-signal history", () => {
    const b = new SnapshotBuilder();
    b.many(60, () => ({ message: "wip" }));
    const r = analyzeChecked(b.build());
    const low = r.findings.find((f) => f.title.includes("low-information"));
    expect(low?.evidence.commitShas).toHaveLength(THRESHOLDS.maxEvidenceShas);
    expect(low?.evidence.metrics.lowSignalCount).toBe(60);
  });

  it("FindingSink downgrades high confidence on heuristic findings", () => {
    const sink = new FindingSink(THRESHOLDS);
    const f = sink.add("x", {
      category: "testing",
      severity: "low",
      title: "t",
      description: "d",
      interpretation: INTERPRETATIONS.noTests,
      confidence: "high",
      isHeuristic: true,
      metrics: {},
    });
    expect(f.confidence).toBe("medium");
  });

  it("never names contributors even when one author does everything", () => {
    const b = new SnapshotBuilder();
    b.many(30, () => ({ author: AUTHOR, login: LOGIN, message: "fix" }));
    const r = analyzeChecked(b.build());
    expect(r.findings.some((f) => f.category === "contributors")).toBe(true);
  });

  it("regression: every interpretation template is hedged", () => {
    const unhedged = Object.entries(INTERPRETATIONS)
      .filter(([, text]) => !HEDGE_RE.test(text))
      .map(([key]) => key);
    expect(unhedged).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------
// Dates: out-of-order, invalid, far future, pre-epoch

describe("edge cases: dates", () => {
  it("regression: spanDays uses the earliest and latest author dates, not array endpoints", () => {
    // HEAD is a cherry-pick that kept its original (older) author date.
    const b = new SnapshotBuilder({ start: "2024-01-01T10:00:00Z" });
    b.many(10, () => ({}));
    b.commit({ at: "2023-12-01T10:00:00Z" });
    const r = analyzeSnapshot(b.build());
    // Earliest author date 2023-12-01, latest 2024-01-10 → 40 days.
    expect(r.metrics.commits.spanDays).toBe(40);
    expect(r.metrics.commits.commitsPerWeek).toBeLessThan(11);
  });

  it("regression: an unparseable author date is not counted as a Sunday-midnight commit", () => {
    // Wednesday noon commits; the author date is garbage but the commit date is fine.
    const b = new SnapshotBuilder({ start: "2024-01-03T12:00:00Z", stepHours: 24 * 7 });
    b.many(12, () => ({}));
    const snap = mutate(b.build(), (s) => {
      for (const c of s.commits) c.authoredAt = "not-a-date";
    });
    const r = analyzeSnapshot(snap);
    expect(r.metrics.activity.weekendRatio).toBe(0);
    expect(r.metrics.activity.nightRatio).toBe(0);
  });

  it("regression: one unparseable author date does not create a 50-year dormancy or 1970 buckets", () => {
    const b = new SnapshotBuilder({ start: "2024-01-01T10:00:00Z" });
    b.many(12, () => ({}));
    const snap = mutate(b.build(), (s) => setCommit(s, 5, { authoredAt: "garbage" }));
    const r = analyzeSnapshot(snap);
    expect(r.metrics.activity.longestDormancyDays).toBeLessThan(365);
    expect(r.metrics.activity.buckets[0]?.start.startsWith("1970")).toBe(false);
    expect(r.findings.some((f) => f.title.includes("-day silence"))).toBe(false);
  });

  it("regression: an unparseable HEAD commit date does not make the reference time 1970", () => {
    const b = new SnapshotBuilder({ start: "2024-01-01T10:00:00Z" });
    b.many(6, () => ({}));
    const snap = mutate(b.build(), (s) => setCommit(s, 5, { committedAt: "garbage" }));
    const r = analyzeSnapshot(snap);
    expect(r.referenceTime.startsWith("1970")).toBe(false);
  });

  it("regression: a branch with an unparseable date is treated as unknown, not stale", () => {
    const b = new SnapshotBuilder();
    b.many(6, () => ({}));
    b.branch("feature/odd", "yesterday-ish");
    const r = analyzeSnapshot(b.build());
    expect(r.metrics.survival.staleBranches).toBe(0);
  });

  it("branches with null dates are never stale", () => {
    const b = new SnapshotBuilder();
    b.many(6, () => ({}));
    b.branch("feature/null", null);
    const r = analyzeChecked(b.build());
    expect(r.metrics.survival.staleBranches).toBe(0);
    expect(r.metrics.survival.branchesTotal).toBe(2);
  });

  it("regression: a far-future sentinel date (9999-12-31) keeps the activity histogram bounded", () => {
    const b = new SnapshotBuilder({ start: "2024-01-01T10:00:00Z" });
    b.many(5, () => ({}));
    b.commit({ at: "9999-12-31T00:00:00Z" });
    b.many(5, (i) => ({ at: `2024-02-0${i + 1}T10:00:00Z` }));
    const started = performance.now();
    const r = analyzeSnapshot(b.build());
    const elapsed = performance.now() - started;
    // A century of monthly buckets is already generous.
    expect(r.metrics.activity.buckets.length).toBeLessThanOrEqual(1200);
    expect(elapsed).toBeLessThan(1000);
  });

  it("regression: pre-1970 days map to the Monday that starts their week", () => {
    // 1969-11-05 is a Wednesday; its week starts Monday 1969-11-03.
    expect(new Date(weekStart(Date.UTC(1969, 10, 5, 10))).toISOString().slice(0, 10)).toBe(
      "1969-11-03",
    );
    expect(new Date(weekStart(Date.UTC(2024, 0, 3))).toISOString().slice(0, 10)).toBe("2024-01-01");
  });

  it("commits before 1991 are left out of timing metrics with a note", () => {
    const b = new SnapshotBuilder({ start: "1969-11-05T10:00:00Z", stepHours: 72 });
    b.many(3, () => ({}));
    b.many(3, (i) => ({ at: `2024-01-0${i + 1}T10:00:00Z` }));
    const r = analyzeSnapshot(b.build());
    expect(r.metrics.activity.datedCommits).toBe(3);
    expect(r.metrics.activity.buckets[0]?.start).toBe("2024-01-01");
    expect(r.window.notes).toEqual([
      "3 commits with a missing or implausible date were left out of timing metrics.",
    ]);
  });

  it("regression: era date ranges are never inverted when committer clocks are skewed", () => {
    const b = new SnapshotBuilder({ start: "2024-01-01T10:00:00Z" });
    b.many(8, () => ({}));
    const snap = mutate(b.build(), (s) => setCommit(s, 7, { committedAt: "2023-06-01T00:00:00Z" }));
    const r = analyzeSnapshot(snap);
    for (const era of r.timeline) {
      expect(era.startDate <= era.endDate, `${era.startDate}..${era.endDate}`).toBe(true);
    }
  });

  it("commits dated after HEAD produce no negative ages or lifetimes", () => {
    const b = new SnapshotBuilder({ start: "2024-01-01T10:00:00Z" });
    b.commit({ files: [["src/x.ts", "added", 300, 0]], at: "2030-01-01T00:00:00Z" });
    b.commit({ files: [["src/x.ts", "removed", 0, 300]], at: "2024-01-02T00:00:00Z" });
    b.many(5, () => ({}));
    analyzeChecked(b.build());
  });
});

// ---------------------------------------------------------------------------------------
// ReDoS and scale

describe("edge cases: performance", () => {
  it("regression: normalizeSubject is linear on a 50k-char subject of trailing punctuation", () => {
    const subject = `a${". ".repeat(25_000)}x`;
    const started = performance.now();
    normalizeSubject(subject);
    isLowSignalSubject(subject);
    expect(performance.now() - started).toBeLessThan(100);
  });

  it("regression: 200 commits with 4 KB adversarial subjects analyze in under 2 s", () => {
    // Messages are capped at 4 KB at ingestion; a hostile repo can still fill every subject.
    const b = new SnapshotBuilder();
    b.many(200, (i) => ({ message: `a${".".repeat(4000)}${i}` }));
    const snap = b.build();
    const started = performance.now();
    analyzeSnapshot(snap);
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it("other subject/path regexes stay fast on 50k-char inputs", () => {
    const b = new SnapshotBuilder();
    const long = (s: string) => s.repeat(Math.ceil(50_000 / s.length));
    b.commit({
      message: `${long("final-v1 actually_final ")}\n${long("x")}`,
      files: [
        [long("README") + "/a.ts", "added"],
        [long(".test.a") + "/", "added"],
        [long("a/") + "x.generated.ts", "added"],
        [long("docs/") + "x", "added"],
      ],
    });
    b.commit({ message: `feat(${long("(")}` });
    b.commit({ message: long("restructur") });
    const started = performance.now();
    analyzeChecked(b.build());
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it("200 commits x 300 files is deterministic, bounded and fast", () => {
    const b = new SnapshotBuilder({ stepHours: 3 });
    b.commit({
      files: Array.from({ length: 300 }, (_, i): FileSpec => [
        `d${i % 12}/sub${i % 5}/f${i}.ts`,
        "added",
        40,
        0,
      ]),
    });
    b.many(199, (n) => ({
      message: ["fix", "feat: x", "refactor y", "wip", "final"][n % 5],
      author: n % 7 === 0 ? AUTHOR : `dev${n % 4}`,
      login: n % 7 === 0 ? LOGIN : `dev${n % 4}`,
      files: Array.from({ length: 300 }, (_, i): FileSpec => {
        const k = (i + n * 37) % 600;
        return k < 300
          ? [`d${k % 12}/sub${k % 5}/f${k}.ts`, "modified", (k * 7) % 50, (k * 3) % 20]
          : [`n${n}/g${k}.ts`, "added", 3, 0];
      }),
    }));
    const snap = b.build();
    const started = performance.now();
    const r = analyzeChecked(snap);
    const elapsed = performance.now() - started;
    expect(elapsed).toBeLessThan(5000); // three analyses + invariants
    expect(r.metrics.hotspots.hotspots.length).toBeLessThanOrEqual(THRESHOLDS.topHotspots);
    expect(JSON.stringify(r).length).toBeLessThan(500_000);
  });
});
