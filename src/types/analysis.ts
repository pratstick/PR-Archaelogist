/**
 * Core contracts between the forensic engine, the AI analyst and the UI.
 * The analyzer produces these; nothing downstream may invent their contents.
 */

export type FindingCategory =
  | "code_hotspot"
  | "commit_quality"
  | "architecture"
  | "testing"
  | "dependencies"
  | "activity"
  | "contributors";

export type Severity = "info" | "low" | "medium" | "high";

export type Confidence = "low" | "medium" | "high";

export interface FindingEvidence {
  commitShas: string[];
  filePaths: string[];
  metrics: Record<string, number | string>;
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
