import { INTERPRETATIONS } from "@/lib/report/templates";
import type { CommitMetrics } from "@/types/analysis";

import {
  type AnalysisContext,
  type CommitFacts,
  DAY_MS,
  type FindingSink,
  mean,
  median,
  percentile,
  plural,
  pct,
  ratio,
  round,
  topDir,
} from "./context";

/** Subjects that carry almost no information. Anchored, no nested quantifiers. */
const LOW_SIGNAL_RE =
  /^(fix(es|ed)?|bug ?fix(es)?|updates?d?|wip|changes?|stuff|minor|tmp|temp|test(ing)?|asdf+|oops|misc|cleanup|more|again|done|commit|save|work|\.+)$/;
const FINAL_RE = /\bfinal(?:[-_ ]?v?\d+)?\b/i;
const ACTUAL_FINAL_RE = /\b(?:actual(?:ly)?|really)[-_ ]?final\b/i;
const CONVENTIONAL_RE =
  /^(feat|fix|docs|style|refactor|perf|test|tests|build|ci|chore|revert)(\([^()\n]{0,60}\))?!?: \S/i;
const REVERT_RE = /^(revert\b|revert:|revert\()/i;
const REFACTOR_RE =
  /\b(refactor(s|ed|ing)?|clean ?up|cleanup|rename[sd]?|restructur\w*|reorganiz\w*|move[sd]?)\b/i;
const FEATURE_RE =
  /^(feat\b|feat\(|feature\b|add(s|ed)?\b|implement(s|ed)?\b|introduce[sd]?\b|new\b|support\b)/i;

/** Lowercases, collapses whitespace and strips trailing "." / "!" (linear time; no regex backtracking). */
export function normalizeSubject(subject: string): string {
  const collapsed = subject.toLowerCase().replace(/\s+/g, " ");
  let end = collapsed.length;
  while (end > 0) {
    const ch = collapsed[end - 1];
    if (ch === "." || ch === "!" || ch === " ") end--;
    else break;
  }
  return collapsed.slice(0, end).trim();
}

export function isLowSignalSubject(subject: string): boolean {
  const normalized = normalizeSubject(subject);
  if (normalized.length < 3) return true;
  return LOW_SIGNAL_RE.test(normalized);
}

export function isFinalFamily(subject: string): boolean {
  return FINAL_RE.test(subject) || ACTUAL_FINAL_RE.test(subject);
}

export function isConventional(subject: string): boolean {
  return CONVENTIONAL_RE.test(subject);
}

export function isRevert(subject: string): boolean {
  return REVERT_RE.test(subject);
}

export function isRefactorCommit(c: CommitFacts): boolean {
  return REFACTOR_RE.test(c.subject);
}

export function isFeatureCommit(c: CommitFacts): boolean {
  return FEATURE_RE.test(c.subject);
}

export interface LargeCommitInfo {
  large: CommitFacts[];
  mixed: CommitFacts[];
  thresholdChurn: number;
  p90: number;
}

/** Large and mixed-concern commits among non-merge, non-root commits. */
export function classifyLargeCommits(ctx: AnalysisContext): LargeCommitInfo {
  const { t } = ctx;
  const candidates = ctx.work.filter((c) => !c.isRoot);
  const p90 = percentile(
    candidates.map((c) => c.churn),
    0.9,
  );
  // With few samples P90 is ~the maximum, so scaling would hide every large commit.
  const thresholdChurn =
    candidates.length >= t.largeCommitMinSamples
      ? Math.max(t.largeCommitMinChurn, t.largeCommitP90Multiplier * p90)
      : t.largeCommitMinChurn;
  const large = candidates.filter(
    (c) => c.churn >= thresholdChurn || c.fileCount >= t.largeCommitMinFiles,
  );
  const mixed = candidates.filter((c) => {
    if (c.files.length < t.mixedConcernMinFiles) return false;
    return new Set(c.files.map((f) => topDir(f.path))).size >= t.mixedConcernMinTopDirs;
  });
  return { large, mixed, thresholdChurn, p90 };
}

export function analyzeCommits(ctx: AnalysisContext, sink: FindingSink): CommitMetrics {
  const { work, all, t } = ctx;
  const n = work.length;
  const churns = work.map((c) => c.churn);
  const first = ctx.timed[0];
  const last = ctx.timed[ctx.timed.length - 1];
  const spanDays = first && last ? (last.committedMs - first.committedMs) / DAY_MS : 0;

  const lowSignal = work.filter((c) => isLowSignalSubject(c.subject));
  const finals = work.filter((c) => isFinalFamily(c.subject));
  const conventional = work.filter((c) => isConventional(c.subject));
  const reverts = work.filter((c) => isRevert(c.subject));
  const refactors = work.filter((c) => isRefactorCommit(c));
  const features = work.filter((c) => isFeatureCommit(c));

  // Duplicate subjects: identical normalized subject used ≥ N times (ignoring empty ones).
  const bySubject = new Map<string, CommitFacts[]>();
  for (const c of work) {
    const key = normalizeSubject(c.subject);
    if (key.length === 0) continue;
    const group = bySubject.get(key);
    if (group) group.push(c);
    else bySubject.set(key, [c]);
  }
  const duplicates = [...bySubject.entries()]
    .filter(([, group]) => group.length >= t.duplicateSubjectMin)
    .sort((a, b) => b[1].length - a[1].length || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

  const { large, mixed, thresholdChurn, p90 } = classifyLargeCommits(ctx);
  const root = work.find((c) => c.isRoot && !ctx.snap.window.hasOlderHistory);

  const metrics: CommitMetrics = {
    totalCommits: all.length,
    nonMergeCommits: n,
    mergeCommits: all.length - n,
    spanDays: round(spanDays, 1),
    commitsPerWeek: round(n / Math.max(1, spanDays / 7), 2),
    meanChurn: round(mean(churns), 1),
    medianChurn: round(median(churns), 1),
    p90Churn: p90,
    lowSignalCount: lowSignal.length,
    lowSignalRatio: ratio(lowSignal.length, n),
    finalFamilyCount: finals.length,
    duplicateSubjectGroups: duplicates.length,
    conventionalRatio: ratio(conventional.length, n),
    revertCount: reverts.length,
    largeCommitCount: large.length,
    largeCommitRatio: ratio(large.length, n),
    mixedConcernCount: mixed.length,
    refactorMessageRatio: ratio(refactors.length, n),
    featureMessageRatio: ratio(features.length, n),
    initialImportSha: root ? root.sha : null,
  };

  if (
    lowSignal.length >= t.lowSignalFindingMin &&
    metrics.lowSignalRatio >= t.lowSignalFindingRatio
  ) {
    const examples = [
      ...new Set(lowSignal.map((c) => `"${normalizeSubject(c.subject) || c.subject}"`)),
    ]
      .slice(0, 4)
      .join(", ");
    sink.add("commit", {
      category: "commit_quality",
      severity: metrics.lowSignalRatio >= t.lowSignalHighRatio ? "medium" : "low",
      title: `${plural(lowSignal.length, "commit")} with low-information messages`,
      description: `${lowSignal.length} of ${n} non-merge commits (${pct(metrics.lowSignalRatio)}) have generic subjects such as ${examples}.`,
      interpretation: INTERPRETATIONS.lowSignalMessages,
      confidence: "medium",
      isHeuristic: true,
      commitShas: lowSignal.map((c) => c.sha),
      metrics: {
        lowSignalCount: lowSignal.length,
        nonMergeCommits: n,
        lowSignalRatio: metrics.lowSignalRatio,
      },
    });
  }

  if (finals.length >= t.finalFamilyFindingMin) {
    sink.add("commit", {
      category: "commit_quality",
      severity: "low",
      title: `${plural(finals.length, "commit")} claiming to be "final"`,
      description: `${finals.length} commit subjects contain "final" variants (final, final2, actually final, ...).`,
      interpretation: INTERPRETATIONS.finalFamily,
      confidence: "high",
      isHeuristic: false,
      commitShas: finals.map((c) => c.sha),
      metrics: { finalFamilyCount: finals.length },
    });
  }

  const topDuplicate = duplicates[0];
  if (topDuplicate) {
    const repeated = duplicates.flatMap(([, group]) => group);
    sink.add("commit", {
      category: "commit_quality",
      severity: "low",
      title: `Commit subject "${topDuplicate[0].slice(0, 60)}" used ${topDuplicate[1].length} times`,
      description: `${plural(duplicates.length, "subject")} ${duplicates.length === 1 ? "was" : "were"} reused at least ${t.duplicateSubjectMin} times, covering ${repeated.length} commits.`,
      interpretation: INTERPRETATIONS.duplicateSubjects,
      confidence: "high",
      isHeuristic: false,
      commitShas: repeated.map((c) => c.sha),
      metrics: {
        duplicateSubjectGroups: duplicates.length,
        duplicateCommits: repeated.length,
        topDuplicateCount: topDuplicate[1].length,
        duplicateSubjectMin: t.duplicateSubjectMin,
      },
    });
  }

  if (reverts.length >= t.revertFindingMin) {
    sink.add("commit", {
      category: "commit_quality",
      severity: "low",
      title: `${plural(reverts.length, "revert")} in the window`,
      description: `${reverts.length} commits are reverts of earlier changes.`,
      interpretation: INTERPRETATIONS.reverts,
      confidence: "high",
      isHeuristic: false,
      commitShas: reverts.map((c) => c.sha),
      metrics: { revertCount: reverts.length },
    });
  }

  if (large.length > 0) {
    const sorted = [...large].sort((a, b) => b.churn - a.churn || a.index - b.index);
    const biggest = sorted[0];
    if (biggest) {
      sink.add("commit", {
        category: "commit_quality",
        severity:
          large.length >= t.largeCommitMediumCount ||
          metrics.largeCommitRatio >= t.largeCommitMediumRatio
            ? "medium"
            : "low",
        title: `${plural(large.length, "monster commit")} (largest: ${biggest.churn} lines)`,
        description: `${plural(large.length, "commit")} changed at least ${thresholdChurn} lines or ${t.largeCommitMinFiles} files. The largest changed ${biggest.churn} lines across ${biggest.fileCount} files. Generated files are excluded, except in commits too large for GitHub to list every file.`,
        interpretation: INTERPRETATIONS.largeCommits,
        confidence: "high",
        isHeuristic: false,
        commitShas: sorted.map((c) => c.sha),
        metrics: {
          largeCommitCount: large.length,
          largeCommitThreshold: thresholdChurn,
          largestChurn: biggest.churn,
          largestFiles: biggest.fileCount,
          largeCommitMinFiles: t.largeCommitMinFiles,
          largeCommitRatio: metrics.largeCommitRatio,
        },
      });
    }
  }

  if (mixed.length > 0) {
    sink.add("commit", {
      category: "architecture",
      severity: "low",
      title: `${plural(mixed.length, "commit")} touching many areas at once`,
      description: `${plural(mixed.length, "commit")} changed at least ${t.mixedConcernMinFiles} files across ${t.mixedConcernMinTopDirs} or more top-level directories.`,
      interpretation: INTERPRETATIONS.mixedConcern,
      confidence: "medium",
      isHeuristic: true,
      commitShas: mixed.map((c) => c.sha),
      metrics: {
        mixedConcernCount: mixed.length,
        mixedConcernMinFiles: t.mixedConcernMinFiles,
        mixedConcernMinTopDirs: t.mixedConcernMinTopDirs,
      },
    });
  }

  return metrics;
}
