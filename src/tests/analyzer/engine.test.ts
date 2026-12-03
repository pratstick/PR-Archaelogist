import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it, vi } from "vitest";

import { analyzeSnapshot, ENGINE_VERSION, rankFindings } from "@/lib/analyzer";
import { archetypeFeatures, classifyArchetype, normalize } from "@/lib/analyzer/archetype";
import {
  ARCHETYPE_ORDER,
  ARCHETYPE_WEIGHTS,
  FEATURE_RANGES,
  THRESHOLDS,
} from "@/lib/analyzer/thresholds";
import type { AnalysisMetrics, AnalysisResult, Finding } from "@/types/analysis";
import type { RepoSnapshot } from "@/types/github";
import { SnapshotBuilder } from "@/tests/helpers/dataset";

function fixture(name: string): RepoSnapshot {
  const path = fileURLToPath(new URL(`../fixtures/${name}.json`, import.meta.url));
  return JSON.parse(readFileSync(path, "utf8")) as RepoSnapshot;
}

const FIXTURES = ["vercel_ms", "chalk_chalk", "expressjs_cors"] as const;

/** A busy, messy synthetic repo that exercises most detectors. */
function messyRepo(): RepoSnapshot {
  const b = new SnapshotBuilder({ start: "2024-03-02T21:00:00-05:00", stepHours: 2 });
  b.commit({
    files: Array.from({ length: 20 }, (_, i): [string, "added"] => [`src/m${i}.ts`, "added"]),
  });
  b.many(30, (i) => ({
    message: ["fix", "wip", "final", "final2", "stuff", "feat: add thing"][i % 6],
    files: [
      ["src/m1.ts", "modified", 40, 10],
      ...(i % 3 === 0 ? ([["package.json"]] as [string][]) : []),
    ],
  }));
  b.wait(24 * 60);
  b.commit({
    files: Array.from({ length: 12 }, (_, i): [string, "removed"] => [
      `src/m${i + 8}.ts`,
      "removed",
    ]),
  });
  b.many(10, () => ({ message: "Refactor parser", files: [["src/m2.ts", "modified", 300, 280]] }));
  b.readme("tiny");
  return b.build();
}

describe("analyzeSnapshot", () => {
  it("handles an empty snapshot without throwing", () => {
    const result = analyzeSnapshot(new SnapshotBuilder().tree([]).readme(null).build());
    expect(result.window).toMatchObject({ commits: 0, firstSha: null, lastSha: null });
    expect(result.timeline).toEqual([]);
    expect(result.archetype).toBeNull();
    expect(result.findings.map((f) => f.title)).toEqual(["No README"]);
  });

  it("handles a single commit", () => {
    const b = new SnapshotBuilder();
    const only = b.commit();
    const result = analyzeSnapshot(b.build());
    expect(result.window).toMatchObject({ commits: 1, firstSha: only, lastSha: only });
    expect(result.timeline).toHaveLength(1);
    expect(result.archetype).toBeNull();
    expect(result.referenceTime).toBe("2024-01-01T10:00:00.000Z");
  });

  it("handles a window of only merge commits", () => {
    const b = new SnapshotBuilder({ hasOlderHistory: true });
    b.many(10, () => ({ merge: true, message: "Merge pull request" }));
    const result = analyzeSnapshot(b.build());
    expect(result.metrics.commits).toMatchObject({
      totalCommits: 10,
      nonMergeCommits: 0,
      mergeCommits: 10,
    });
    expect(result.timeline).toEqual([]);
    expect(result.archetype).toBeNull();
  });

  it("is deterministic and independent of the wall clock", () => {
    const snapshot = messyRepo();
    const first = analyzeSnapshot(snapshot);
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2099-01-01T00:00:00Z"));
    try {
      const second = analyzeSnapshot(structuredClone(snapshot));
      expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not mutate its input", () => {
    const snapshot = messyRepo();
    const copy = structuredClone(snapshot);
    analyzeSnapshot(snapshot);
    expect(snapshot).toEqual(copy);
  });

  it("gives every finding unique ids, evidence and hedged text", () => {
    const result = analyzeSnapshot(messyRepo());
    expect(result.findings.length).toBeGreaterThan(5);
    const ids = result.findings.map((f) => f.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const f of result.findings) {
      expect(f.id).toMatch(/^[a-z]+-\d{3}$/);
      expect(f.evidence.commitShas.length).toBeLessThanOrEqual(THRESHOLDS.maxEvidenceShas);
      expect(f.evidence.filePaths.length).toBeLessThanOrEqual(THRESHOLDS.maxEvidencePaths);
      const hasEvidence =
        f.evidence.commitShas.length +
          f.evidence.filePaths.length +
          (f.evidence.branches?.length ?? 0) >
          0 || Object.keys(f.evidence.metrics).length > 0;
      expect(hasEvidence).toBe(true);
      expect(f.interpretation).toMatch(/\b(may|can|often|might|suggests?)\b/i);
      if (f.isHeuristic) expect(f.confidence).not.toBe("high");
    }
    // Every cited SHA exists in the snapshot.
    const shas = new Set(messyRepo().commits.map((c) => c.sha));
    for (const f of result.findings)
      for (const s of f.evidence.commitShas) expect(shas.has(s)).toBe(true);
  });

  it("produces an archetype with drivers from a messy history", () => {
    const result = analyzeSnapshot(messyRepo());
    expect(result.archetype).not.toBeNull();
    expect(result.archetype?.drivers.length).toBeGreaterThan(0);
    expect(result.engineVersion).toBe(ENGINE_VERSION);
  });
});

describe("rankFindings", () => {
  const f = (
    id: string,
    severity: Finding["severity"],
    category: Finding["category"],
  ): Finding => ({
    id,
    severity,
    category,
    title: id,
    description: "",
    interpretation: "",
    confidence: "low",
    isHeuristic: false,
    evidence: { commitShas: [], filePaths: [], metrics: {} },
  });

  it("orders by severity, category, then id", () => {
    const ranked = rankFindings([
      f("b-001", "low", "activity"),
      f("a-002", "medium", "testing"),
      f("a-001", "medium", "testing"),
      f("c-001", "medium", "commit_quality"),
      f("d-001", "info", "commit_quality"),
    ]);
    expect(ranked.map((x) => x.id)).toEqual(["c-001", "a-001", "a-002", "b-001", "d-001"]);
  });
});

describe("archetype", () => {
  it("normalizes with clamping", () => {
    expect(normalize(0.5, [0, 1])).toBe(0.5);
    expect(normalize(-1, [0, 1])).toBe(0);
    expect(normalize(5, [0, 1])).toBe(1);
    expect(normalize(Number.NaN, [0, 1])).toBe(0);
    expect(normalize(1, [1, 1])).toBe(0);
  });

  it("only references known features and has ranges for every raw feature", () => {
    const base = analyzeSnapshot(messyRepo()).metrics;
    const features = archetypeFeatures(base, THRESHOLDS);
    for (const id of ARCHETYPE_ORDER) {
      for (const feature of Object.keys(ARCHETYPE_WEIGHTS[id]))
        expect(features).toHaveProperty(feature);
    }
    for (const value of Object.values(features)) {
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThanOrEqual(1);
    }
    expect(Object.keys(FEATURE_RANGES).length).toBeGreaterThan(10);
  });

  it("returns null below the minimum commit count", () => {
    const metrics = analyzeSnapshot(messyRepo()).metrics;
    const few: AnalysisMetrics = {
      ...metrics,
      commits: { ...metrics.commits, nonMergeCommits: 4 },
    };
    expect(classifyArchetype(few, THRESHOLDS)).toBeNull();
  });

  it("picks the documentation ghost for an undocumented repo with no doc changes", () => {
    const b = new SnapshotBuilder().readme(null);
    b.many(20, (i) => ({
      message: `Update module ${i} handling`,
      files: [[`src/m${i % 3}.ts`, "modified", 10, 2]],
    }));
    const result = analyzeSnapshot(b.build());
    expect(result.archetype?.id).toBe("documentation_ghost");
    expect(result.archetype?.drivers.map((d) => d.feature)).toEqual(["readmeWeak", "docNeglect"]);
  });

  it("picks the commit goblin for terse, frequent commits", () => {
    const b = new SnapshotBuilder({ stepHours: 1, start: "2024-01-03T10:00:00Z" });
    b.many(60, (i) => ({
      message: ["fix", "wip", "stuff", "tmp"][i % 4],
      files: [["src/a.ts", "modified", 2, 1]],
    }));
    const result = analyzeSnapshot(b.build());
    expect(result.archetype?.id).toBe("commit_goblin");
    expect(result.archetype?.drivers[0]?.feature).toBe("lowSignalRatio");
  });

  it("needs several agreeing signals before naming the weekend architect", () => {
    const metrics = analyzeSnapshot(messyRepo()).metrics;
    const flat: AnalysisMetrics = structuredClone(metrics);
    // Only large commits (and the low-signal ratio, offset by doc churn) carry signal.
    Object.assign(flat.commits, {
      largeCommitRatio: 1,
      lowSignalRatio: 1,
      conventionalRatio: 0,
      refactorMessageRatio: 0,
      featureMessageRatio: 0,
      commitsPerWeek: 0,
    });
    Object.assign(flat.activity, { weekendRatio: 0, nightRatio: 0, burstiness: null });
    Object.assign(flat.architecture, { majorRewrites: 0, fileGrowth: 0 });
    Object.assign(flat.hotspots, { changeConcentration: 0 });
    Object.assign(flat.testing, { testRatio: 0, testTouchRatio: 0 });
    Object.assign(flat.documentation, { hasReadme: true, readmeLength: 10_000, docTouchRatio: 1 });
    // One signal alone is not an archetype.
    expect(classifyArchetype(flat, THRESHOLDS)).toBeNull();

    // Add weekend work and burstiness: now several signals agree.
    Object.assign(flat.activity, { weekendRatio: 0.5, nightRatio: 0.4, burstiness: 0.6 });
    const result = classifyArchetype(flat, THRESHOLDS);
    expect(result?.id).toBe("weekend_architect");
    expect(result?.score).toBe(1);
    expect(result?.drivers.map((d) => d.feature)).toEqual([
      "largeCommitRatio",
      "weekendRatio",
      "burstiness",
    ]);
  });

  it("assigns no archetype to a repository without distinctive signals", () => {
    const b = new SnapshotBuilder({ start: "2024-01-03T10:00:00Z", stepHours: 30 });
    b.many(12, (i) => ({
      message: `Adjust handling of case ${i}`,
      files: [
        [`src/m${i}.ts`, "modified", 10, 2],
        ...(i % 3 === 0 ? ([["README.md"]] as [string][]) : []),
      ],
    }));
    expect(analyzeSnapshot(b.build()).archetype).toBeNull();
  });
});

describe("golden fixtures (recorded public repositories)", () => {
  function summarize(result: AnalysisResult) {
    return {
      archetype: result.archetype && {
        id: result.archetype.id,
        score: result.archetype.score,
        drivers: result.archetype.drivers.map((d) => d.feature),
      },
      eras: result.timeline.map((e) => `${e.label} ${e.startDate}..${e.endDate} (${e.commits})`),
      findings: result.findings.map((f) => `${f.id} [${f.severity}] ${f.title}`),
      metrics: {
        commits: result.metrics.commits,
        hotspots: result.metrics.hotspots.hotspots.slice(0, 5).map((h) => `${h.path}:${h.touches}`),
        architecture: result.metrics.architecture,
        testing: result.metrics.testing,
      },
    };
  }

  it.each(FIXTURES)("%s matches its golden summary", (name) => {
    expect(summarize(analyzeSnapshot(fixture(name)))).toMatchSnapshot();
  });

  it.each(FIXTURES)("%s cites only SHAs and paths that exist in the snapshot", (name) => {
    const snapshot = fixture(name);
    const result = analyzeSnapshot(snapshot);
    const shas = new Set(snapshot.commits.map((c) => c.sha));
    const paths = new Set([
      ...snapshot.tree,
      ...snapshot.commits.flatMap((c) => c.files.flatMap((f) => [f.path, f.previousPath ?? ""])),
    ]);
    for (const f of result.findings) {
      for (const s of f.evidence.commitShas) expect(shas.has(s)).toBe(true);
      for (const p of f.evidence.filePaths) {
        const isDir = p.endsWith("/");
        expect(isDir ? [...paths].some((x) => x.startsWith(p)) : paths.has(p)).toBe(true);
      }
    }
  });

  it.each(FIXTURES)("%s analyzes in well under a second", (name) => {
    const snapshot = fixture(name);
    const started = performance.now();
    analyzeSnapshot(snapshot);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});
