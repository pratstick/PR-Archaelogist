/**
 * Core contracts between the forensic engine, the AI analyst and the UI.
 * The analyzer produces these; nothing downstream may invent their contents.
 * Everything here is JSON-serializable.
 */

export type FindingCategory =
  | "code_hotspot"
  | "commit_quality"
  | "architecture"
  | "testing"
  | "dependencies"
  | "activity"
  | "contributors"
  | "documentation";

export type Severity = "info" | "low" | "medium" | "high";

export type Confidence = "low" | "medium" | "high";

export interface FindingEvidence {
  commitShas: string[];
  filePaths: string[];
  metrics: Record<string, number | string>;
  /** Branch names, for findings about refs. */
  branches?: string[];
  /** Directory prefixes such as "src/lib/", for findings about directories. */
  directories?: string[];
}

export interface Finding {
  /** Stable within an analysis, e.g. "hotspot-001". */
  id: string;
  category: FindingCategory;
  severity: Severity;
  title: string;
  /** Factual statement, derived only from evidence. */
  description: string;
  evidence: FindingEvidence;
  /** Deterministic, hedged interpretation ("may indicate..."). */
  interpretation: string;
  confidence: Confidence;
  /** True when the detector relies on heuristics (naming conventions, thresholds). */
  isHeuristic: boolean;
}

export type ArchetypeId =
  | "weekend_architect"
  | "refactoring_addict"
  | "commit_goblin"
  | "silent_perfectionist"
  | "feature_sprinter"
  | "documentation_ghost";

export type ArchetypeFeature =
  | "weekendRatio"
  | "nightRatio"
  | "largeCommitRatio"
  | "smallCommits"
  | "burstiness"
  | "refactorRatio"
  | "rewriteCount"
  | "changeConcentration"
  | "lowSignalRatio"
  | "cleanMessages"
  | "commitVolume"
  | "docTouchRatio"
  | "docNeglect"
  | "readmeWeak"
  | "testRatio"
  | "conventionalRatio"
  | "featureRatio"
  | "fileGrowth";

export interface ArchetypeDriver {
  feature: ArchetypeFeature;
  /** Normalized feature value in [0, 1]. */
  value: number;
  weight: number;
  /** weight × value. */
  contribution: number;
}

export interface ArchetypeResult {
  id: ArchetypeId;
  label: string;
  score: number;
  /** All archetype scores, for transparency. */
  scores: Record<ArchetypeId, number>;
  /** The three largest positive contributions to the winning score. */
  drivers: ArchetypeDriver[];
  features: Record<ArchetypeFeature, number>;
  /** Low when the runner-up is close. Archetypes are always heuristic. */
  confidence: Confidence;
}

export type BucketSize = "week" | "month" | "quarter" | "year";

export interface WeeklyBucket {
  /** Bucket start date (YYYY-MM-DD, UTC). */
  start: string;
  commits: number;
  churn: number;
}

export interface HotspotEntry {
  path: string;
  touches: number;
  churn: number;
  score: number;
  /** Earlier names of the file inside the window, oldest first. */
  previousPaths: string[];
}

export interface Era {
  index: number;
  label: string;
  startSha: string;
  endSha: string;
  startDate: string;
  endDate: string;
  commits: number;
  churn: number;
  filesAdded: number;
  filesDeleted: number;
  filesRenamed: number;
  /** Live (non-generated) file count before the first and after the last commit. */
  liveFilesStart: number;
  liveFilesEnd: number;
  /** Top directories by churn, e.g. ["src/", "docs/"]. "(root)" for top-level files. */
  dominantDirs: string[];
  /** Structural events (large add/delete/rename commits) inside this era. */
  eventShas: string[];
  /** Why the era starts here. */
  startReason: "window_start" | "structural_event" | "dormancy";
}

export interface CommitMetrics {
  totalCommits: number;
  nonMergeCommits: number;
  mergeCommits: number;
  spanDays: number;
  commitsPerWeek: number;
  meanChurn: number;
  medianChurn: number;
  p90Churn: number;
  lowSignalCount: number;
  lowSignalRatio: number;
  finalFamilyCount: number;
  duplicateSubjectGroups: number;
  conventionalRatio: number;
  revertCount: number;
  largeCommitCount: number;
  largeCommitRatio: number;
  mixedConcernCount: number;
  refactorMessageRatio: number;
  featureMessageRatio: number;
  initialImportSha: string | null;
}

export interface ActivityMetrics {
  buckets: WeeklyBucket[];
  bucketSize: BucketSize;
  /** Work commits with a plausible date; timing metrics cover only these. */
  datedCommits: number;
  /** (σ−μ)/(σ+μ) of inter-commit gaps; null with fewer than 3 gaps. */
  burstiness: number | null;
  burstCount: number;
  largestBurstSize: number;
  longestDormancyDays: number;
  medianGapHours: number;
  weekendRatio: number;
  nightRatio: number;
}

export interface HotspotMetrics {
  hotspots: HotspotEntry[];
  /** Share of total churn in the top hotspots. */
  changeConcentration: number;
  trackedFiles: number;
  longestDirStreak: { dir: string; length: number; startSha: string; endSha: string } | null;
  todoMarkers: number;
  todoFilesScanned: number;
}

export interface ContributorMetrics {
  contributorCount: number;
  botCommits: number;
  topShare: number;
  /** Fewest contributors covering ≥ 50% of non-bot, non-merge commits. */
  busFactor: number;
}

export interface DependencyMetrics {
  manifestCount: number;
  manifestTouchCount: number;
  manifestTouchRatio: number;
  depsAdded: number;
  depsRemoved: number;
  depsBumped: number;
  flipFlops: number;
}

export interface TestingMetrics {
  testFiles: number;
  sourceFiles: number;
  testRatio: number;
  sourceCommits: number;
  sourceCommitsWithTests: number;
  testTouchRatio: number;
  untestedHotspots: number;
}

export interface SurvivalMetrics {
  shortLivedFiles: number;
  abandonedGroups: number;
  staleBranches: number;
  branchesTotal: number;
}

export interface ArchitectureMetrics {
  liveFilesStart: number;
  liveFilesEnd: number;
  fileGrowth: number;
  structuralEvents: number;
  majorRewrites: number;
  /** True when the HEAD tree was truncated, so file counts are lower bounds. */
  approximate: boolean;
}

export interface DocumentationMetrics {
  hasReadme: boolean;
  readmeLength: number;
  docTouchRatio: number;
}

export interface AnalysisMetrics {
  commits: CommitMetrics;
  activity: ActivityMetrics;
  hotspots: HotspotMetrics;
  contributors: ContributorMetrics;
  dependencies: DependencyMetrics;
  testing: TestingMetrics;
  survival: SurvivalMetrics;
  architecture: ArchitectureMetrics;
  documentation: DocumentationMetrics;
}

export interface AnalysisResult {
  engineVersion: string;
  repo: { fullName: string; headSha: string; defaultBranch: string };
  /** HEAD commit date (UTC ISO); the reference "now" for every age-based metric. */
  referenceTime: string;
  window: {
    commits: number;
    hasOlderHistory: boolean;
    truncated: boolean;
    firstSha: string | null;
    lastSha: string | null;
    notes: string[];
  };
  metrics: AnalysisMetrics;
  timeline: Era[];
  /** Ranked: severity, then category, then id. */
  findings: Finding[];
  /** Null when the window has too few commits to classify. */
  archetype: ArchetypeResult | null;
}
