import type {
  AnalysisMetrics,
  ArchetypeDriver,
  ArchetypeFeature,
  ArchetypeId,
  ArchetypeResult,
} from "@/types/analysis";

import { round } from "./context";
import {
  ARCHETYPE_LABELS,
  ARCHETYPE_ORDER,
  ARCHETYPE_WEIGHTS,
  FEATURE_RANGES,
  type Thresholds,
} from "./thresholds";

export function normalize(raw: number, [lo, hi]: readonly [number, number]): number {
  if (!Number.isFinite(raw) || hi <= lo) return 0;
  return round(Math.min(1, Math.max(0, (raw - lo) / (hi - lo))));
}

/** Maps metrics to normalized [0, 1] features. */
export function archetypeFeatures(
  m: AnalysisMetrics,
  t: Thresholds,
): Record<ArchetypeFeature, number> {
  const r = FEATURE_RANGES;
  const largeCommitRatio = normalize(m.commits.largeCommitRatio, r.largeCommitRatio);
  const lowSignalRatio = normalize(m.commits.lowSignalRatio, r.lowSignalRatio);
  const docTouchRatio = normalize(m.documentation.docTouchRatio, r.docTouchRatio);
  // Average of "tests exist" and "changes come with tests".
  const testRatio = round(
    (normalize(m.testing.testRatio, r.testRatio) +
      normalize(m.testing.testTouchRatio, r.testRatio)) /
      2,
  );
  const readmeWeak = !m.documentation.hasReadme
    ? 1
    : m.documentation.readmeLength < t.shortReadmeChars
      ? 0.5
      : 0;
  return {
    weekendRatio: normalize(m.activity.weekendRatio, r.weekendRatio),
    nightRatio: normalize(m.activity.nightRatio, r.nightRatio),
    largeCommitRatio,
    smallCommits: round(1 - largeCommitRatio),
    burstiness: normalize(m.activity.burstiness ?? 0, r.burstiness),
    refactorRatio: normalize(m.commits.refactorMessageRatio, r.refactorRatio),
    rewriteCount: normalize(m.architecture.majorRewrites, r.rewriteCount),
    // With few files the top-N share is trivially 100%, so only count it on larger sets.
    changeConcentration:
      m.hotspots.trackedFiles >= t.concentrationMinFiles
        ? normalize(m.hotspots.changeConcentration, r.changeConcentration)
        : 0,
    lowSignalRatio,
    cleanMessages: round(1 - lowSignalRatio),
    commitVolume: normalize(m.commits.commitsPerWeek, r.commitVolume),
    docTouchRatio,
    docNeglect: round(1 - docTouchRatio),
    readmeWeak,
    testRatio,
    conventionalRatio: normalize(m.commits.conventionalRatio, r.conventionalRatio),
    featureRatio: normalize(m.commits.featureMessageRatio, r.featureRatio),
    fileGrowth: normalize(m.architecture.fileGrowth, r.fileGrowth),
  };
}

/** Every feature, in a fixed order, so scoring never depends on object key order. */
const FEATURES: readonly ArchetypeFeature[] = [
  "weekendRatio",
  "nightRatio",
  "largeCommitRatio",
  "smallCommits",
  "burstiness",
  "refactorRatio",
  "rewriteCount",
  "changeConcentration",
  "lowSignalRatio",
  "cleanMessages",
  "commitVolume",
  "docTouchRatio",
  "docNeglect",
  "readmeWeak",
  "testRatio",
  "conventionalRatio",
  "featureRatio",
  "fileGrowth",
];

export function classifyArchetype(metrics: AnalysisMetrics, t: Thresholds): ArchetypeResult | null {
  if (metrics.commits.nonMergeCommits < t.minCommitsForArchetype) return null;
  const features = archetypeFeatures(metrics, t);

  const contributions = new Map<ArchetypeId, ArchetypeDriver[]>();
  const scoreOf = (id: ArchetypeId): number => {
    const drivers: ArchetypeDriver[] = [];
    let score = 0;
    for (const feature of FEATURES) {
      const weight = ARCHETYPE_WEIGHTS[id][feature];
      if (weight === undefined) continue;
      const value = features[feature];
      score += weight * value;
      drivers.push({ feature, value, weight, contribution: round(weight * value) });
    }
    contributions.set(id, drivers);
    return round(Math.max(0, score));
  };
  const scores: Record<ArchetypeId, number> = {
    weekend_architect: scoreOf("weekend_architect"),
    refactoring_addict: scoreOf("refactoring_addict"),
    commit_goblin: scoreOf("commit_goblin"),
    silent_perfectionist: scoreOf("silent_perfectionist"),
    feature_sprinter: scoreOf("feature_sprinter"),
    documentation_ghost: scoreOf("documentation_ghost"),
  };

  // Argmax; ties resolved by ARCHETYPE_ORDER (strict > keeps the earlier one).
  let winner: ArchetypeId = ARCHETYPE_ORDER[0] ?? "weekend_architect";
  for (const id of ARCHETYPE_ORDER) if (scores[id] > scores[winner]) winner = id;
  const runnerUp = Math.max(
    ...ARCHETYPE_ORDER.filter((id) => id !== winner).map((id) => scores[id]),
  );
  const margin = scores[winner] - runnerUp;

  const drivers = (contributions.get(winner) ?? [])
    .filter((d) => d.contribution > 0)
    .sort((a, b) => b.contribution - a.contribution || (a.feature < b.feature ? -1 : 1))
    .slice(0, 3);
  const strong = drivers.filter((d) => d.contribution >= t.minDriverContribution);
  // No archetype beats a weak one: require a real score backed by several signals.
  if (scores[winner] < t.minArchetypeScore || strong.length < t.minArchetypeDrivers) return null;

  return {
    id: winner,
    label: ARCHETYPE_LABELS[winner],
    score: scores[winner],
    scores,
    drivers,
    features,
    confidence: margin < t.archetypeLowConfidenceMargin ? "low" : "medium",
  };
}
