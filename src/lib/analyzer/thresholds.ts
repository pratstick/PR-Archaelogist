import type { ArchetypeFeature, ArchetypeId } from "@/types/analysis";

/** Bump on any change to analyzer logic, thresholds or weights. Cached reports are keyed on it. */
export const ENGINE_VERSION = "1.0.0";

export const THRESHOLDS = {
  /** Evidence lists are capped; full counts live in evidence.metrics. */
  maxEvidenceShas: 20,
  maxEvidencePaths: 20,

  /** Commits */
  largeCommitMinChurn: 1000,
  largeCommitP90Multiplier: 3,
  largeCommitMinFiles: 50,
  /** Below this many candidate commits the P90 scaling is not applied. */
  largeCommitMinSamples: 20,
  largeCommitMediumCount: 5,
  largeCommitMediumRatio: 0.1,
  mixedConcernMinFiles: 15,
  mixedConcernMinTopDirs: 4,
  duplicateSubjectMin: 3,
  lowSignalFindingRatio: 0.15,
  lowSignalFindingMin: 3,
  lowSignalHighRatio: 0.4,
  finalFamilyFindingMin: 2,
  revertFindingMin: 3,

  /** Activity */
  burstWindowHours: 24,
  burstMinCommits: 10,
  dormancyFindingDays: 30,
  weekendFindingRatio: 0.35,
  nightFindingRatio: 0.3,
  /** Night = local hour ≥ nightStartHour or < nightEndHour. */
  nightStartHour: 22,
  nightEndHour: 6,
  /** Histogram size cap; buckets widen week → month → quarter → year to fit. */
  maxBuckets: 156,
  activityFindingMinCommits: 10,
  burstinessFindingMinCommits: 20,
  burstinessFindingMin: 0.5,

  /** Hotspots */
  topHotspots: 10,
  hotspotFindings: 3,
  hotspotMinTouches: 5,
  concentrationFindingRatio: 0.5,
  /** Concentration measures the churn share of this top fraction of source files. */
  concentrationTopShare: 0.1,
  hotspotMediumTouches: 20,
  hotspotMediumShare: 0.2,
  concentrationMinFiles: 20,
  dirStreakFindingMin: 10,
  todoFindingMin: 10,

  /** Contributors */
  topShareFindingRatio: 0.8,
  contributorFindingMinCommits: 10,

  /** Dependencies */
  manifestTouchFindingRatio: 0.2,
  manifestTouchFindingMin: 5,
  depChurnFindingMin: 10,

  /** Testing */
  noTestsMinSourceFiles: 10,
  lowTestRatio: 0.1,
  testTouchFindingRatio: 0.2,
  testTouchMinSourceCommits: 10,

  /** Survival */
  shortLivedMaxDays: 60,
  abandonedMinFiles: 3,
  abandonedMinLines: 200,
  /** A line-heavy group still needs this many files to count. */
  abandonedMinFilesWithLines: 2,
  staleBranchDays: 90,

  /** Architecture */
  structuralEventMinFiles: 10,
  structuralEventRatio: 0.25,
  majorRewriteRatio: 0.3,
  topDirRemovalMinFiles: 5,
  fileGrowthMinStartFiles: 10,
  fileGrowthFindingRatio: 1,
  /** A removed top-level directory must also hold this share of live files. */
  topDirRemovalMinShare: 0.1,

  /** Timeline */
  dormancySplitMinDays: 60,
  dormancySplitMedianMultiplier: 5,
  minEraCommits: 5,
  rapidExpansionGrowth: 0.3,
  refactorEraRatio: 0.3,
  refactorEraMinMoves: 5,
  refactorEraMovesPerCommit: 0.25,
  maintenanceChurnPerCommit: 40,

  /** Documentation */
  shortReadmeChars: 500,
  docTouchFindingRatio: 0.02,
  docTouchMinCommits: 20,

  /** Archetype */
  minCommitsForArchetype: 5,
  /** Below this winning score, or with fewer strong drivers, no archetype is assigned. */
  minArchetypeScore: 0.35,
  minArchetypeDrivers: 2,
  minDriverContribution: 0.05,
  archetypeLowConfidenceMargin: 0.05,
} as const;

export type Thresholds = typeof THRESHOLDS;

/**
 * Raw metric → [0, 1] via clamp((raw − lo) / (hi − lo)).
 * `lo`/`hi` mark "no signal" and "saturated".
 */
export const FEATURE_RANGES: Record<
  Exclude<ArchetypeFeature, "smallCommits" | "cleanMessages" | "docNeglect" | "readmeWeak">,
  [number, number]
> = {
  weekendRatio: [0.1, 0.5],
  nightRatio: [0.05, 0.4],
  largeCommitRatio: [0, 0.15],
  burstiness: [0, 0.6],
  refactorRatio: [0, 0.3],
  rewriteCount: [0, 3],
  changeConcentration: [0.3, 0.9],
  lowSignalRatio: [0, 0.4],
  commitVolume: [0, 20],
  docTouchRatio: [0, 0.1],
  testRatio: [0, 0.4],
  conventionalRatio: [0, 0.8],
  featureRatio: [0, 0.4],
  fileGrowth: [0, 1],
};

export const ARCHETYPE_ORDER: readonly ArchetypeId[] = [
  "weekend_architect",
  "refactoring_addict",
  "commit_goblin",
  "silent_perfectionist",
  "feature_sprinter",
  "documentation_ghost",
];

/** score = Σ weight × feature. Negative weights penalize. Ties break by ARCHETYPE_ORDER. */
export const ARCHETYPE_WEIGHTS: Record<ArchetypeId, Partial<Record<ArchetypeFeature, number>>> = {
  weekend_architect: {
    weekendRatio: 0.3,
    nightRatio: 0.15,
    largeCommitRatio: 0.3,
    burstiness: 0.25,
  },
  refactoring_addict: { refactorRatio: 0.45, rewriteCount: 0.25, changeConcentration: 0.3 },
  commit_goblin: { lowSignalRatio: 0.45, commitVolume: 0.3, docTouchRatio: -0.25 },
  silent_perfectionist: {
    // Inverted features (clean messages, small commits) are near 1 for most repositories,
    // so they carry little weight; tests and conventions must drive this archetype.
    testRatio: 0.45,
    conventionalRatio: 0.4,
    cleanMessages: 0.1,
    smallCommits: 0.05,
  },
  feature_sprinter: { featureRatio: 0.35, burstiness: 0.3, fileGrowth: 0.25, testRatio: -0.1 },
  documentation_ghost: { docNeglect: 0.35, readmeWeak: 0.5 },
};

export const ARCHETYPE_LABELS: Record<ArchetypeId, string> = {
  weekend_architect: "The Weekend Architect",
  refactoring_addict: "The Refactoring Addict",
  commit_goblin: "The Commit Goblin",
  silent_perfectionist: "The Silent Perfectionist",
  feature_sprinter: "The Feature Sprinter",
  documentation_ghost: "The Documentation Ghost",
};
