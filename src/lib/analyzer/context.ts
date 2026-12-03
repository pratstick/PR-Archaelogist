import { isGeneratedPath } from "@/lib/paths";
import type { Confidence, Finding, FindingCategory, Severity } from "@/types/analysis";
import type { CommitFile, CommitRecord, RepoSnapshot } from "@/types/github";

import { THRESHOLDS, type Thresholds } from "./thresholds";

/**
 * Per-commit facts computed once and shared by every module. Pure: derived only from the
 * snapshot. "Time" is always parsed from snapshot strings, never the wall clock.
 */
export interface CommitFacts {
  /** Position in snapshot.commits (chronological). */
  index: number;
  commit: CommitRecord;
  sha: string;
  subject: string;
  isMerge: boolean;
  isRoot: boolean;
  /** Author time, epoch ms (0 when unparseable). Only used for author-local weekday/hour. */
  authoredMs: number;
  /** Commit time, epoch ms (0 when unparseable). */
  committedMs: number;
  /**
   * Time used for every timing metric: the commit time. False when it is unparseable or
   * implausible (before MIN_PLAUSIBLE_MS or after the reference time), since commit dates
   * are author-controlled and can be forged; such commits are left out of timing metrics.
   */
  timeValid: boolean;
  /** Weekday (0 = Sunday) and hour in the author's own timezone; null when unparseable. */
  localDay: number | null;
  localHour: number | null;
  /** Files minus generated paths (lockfiles, build output, vendored code). */
  files: CommitFile[];
  /** additions + deletions over `files`; falls back to commit totals when the list is truncated. */
  churn: number;
  fileCount: number;
}

export interface AnalysisContext {
  snap: RepoSnapshot;
  t: Thresholds;
  all: CommitFacts[];
  /** Non-merge commits, chronological. Most metrics use these. */
  work: CommitFacts[];
  /** HEAD commit time (epoch ms), capped at GitHub's pushedAt; the reference "now". */
  referenceMs: number;
  /** Work commits with a valid time, ordered by time (ties keep snapshot order). */
  timed: CommitFacts[];
  /** Notes about data the engine had to set aside (e.g. implausible dates). */
  notes: string[];
  /** HEAD tree minus generated paths. */
  liveTree: string[];
}

const ISO_LOCAL_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/;

/** Weekday and hour as written in the ISO string, i.e. in the author's own timezone. */
export function localDayHour(iso: string): { day: number; hour: number } | null {
  const match = ISO_LOCAL_RE.exec(iso);
  if (!match) return null;
  const [, y, m, d, h] = match;
  const hour = Number(h);
  const date = new Date(Date.UTC(Number(y), Number(m) - 1, Number(d)));
  if (!Number.isFinite(date.getTime()) || hour > 23) return null;
  return { day: date.getUTCDay(), hour };
}

/** Earliest commit time treated as real; earlier dates are almost always clock errors. */
export const MIN_PLAUSIBLE_MS = Date.UTC(1991, 0, 1);

export function parseMs(iso: string): number {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

export function subjectOf(message: string): string {
  const newline = message.indexOf("\n");
  return (newline === -1 ? message : message.slice(0, newline)).trim();
}

export function buildContext(snap: RepoSnapshot, t: Thresholds = THRESHOLDS): AnalysisContext {
  const all = snap.commits.map((commit, index): CommitFacts => {
    const files = commit.files.flatMap((f): CommitFile[] => {
      const prevGenerated = f.previousPath !== undefined && isGeneratedPath(f.previousPath);
      if (isGeneratedPath(f.path)) {
        // Renamed into generated output: the hand-written file is gone.
        if (f.status === "renamed" && f.previousPath && !prevGenerated) {
          return [
            { path: f.previousPath, status: "removed", additions: 0, deletions: f.deletions },
          ];
        }
        return [];
      }
      if (f.status === "renamed" && prevGenerated) {
        return [{ path: f.path, status: "added", additions: f.additions, deletions: f.deletions }];
      }
      return [f];
    });
    const fileChurn = files.reduce((sum, f) => sum + f.additions + f.deletions, 0);
    const local = localDayHour(commit.authoredAt);
    return {
      index,
      commit,
      sha: commit.sha,
      subject: subjectOf(commit.message),
      isMerge: commit.parents.length > 1,
      isRoot: commit.parents.length === 0,
      authoredMs: parseMs(commit.authoredAt),
      committedMs: parseMs(commit.committedAt),
      timeValid: false,
      localDay: local?.day ?? null,
      localHour: local?.hour ?? null,
      files,
      churn: commit.filesTruncated
        ? Math.max(fileChurn, commit.additions + commit.deletions)
        : fileChurn,
      fileCount: commit.filesTruncated ? Math.max(files.length, commit.changedFiles) : files.length,
    };
  });
  // Upper bound for plausible commit times. pushedAt comes from GitHub's servers, so it
  // bounds forged dates; without it, allow a year past HEAD (or past the latest sane date).
  const pushedMs = snap.repo.pushedAt ? parseMs(snap.repo.pushedAt) : 0;
  const head = all.find((c) => c.sha === snap.repo.headSha) ?? all[all.length - 1];
  const saneTimes = all.map((c) => c.committedMs).filter((ms) => ms >= MIN_PLAUSIBLE_MS);
  const headMs =
    head && head.committedMs >= MIN_PLAUSIBLE_MS ? head.committedMs : Math.max(0, ...saneTimes);
  const upperMs = pushedMs >= MIN_PLAUSIBLE_MS ? pushedMs + DAY_MS : headMs + 365 * DAY_MS;

  const work = all.filter((c) => !c.isMerge);
  for (const c of all) {
    c.timeValid = c.committedMs >= MIN_PLAUSIBLE_MS && c.committedMs <= upperMs;
  }
  // The reference "now" is the latest plausible commit time, never past pushedAt.
  const validTimes = all.filter((c) => c.timeValid).map((c) => c.committedMs);
  let referenceMs = validTimes.length > 0 ? Math.max(...validTimes) : 0;
  if (pushedMs >= MIN_PLAUSIBLE_MS && referenceMs > pushedMs) referenceMs = pushedMs;
  const timed = work
    .filter((c) => c.timeValid)
    .sort((a, b) => a.committedMs - b.committedMs || a.index - b.index);
  const notes: string[] = [];
  const invalid = work.length - timed.length;
  if (invalid > 0) {
    notes.push(
      `${plural(invalid, "commit")} with a missing or implausible date ${invalid === 1 ? "was" : "were"} left out of timing metrics.`,
    );
  }
  return {
    snap,
    t,
    all,
    work,
    referenceMs,
    timed,
    notes,
    liveTree: snap.tree.filter((p) => !isGeneratedPath(p)),
  };
}

// ---------------------------------------------------------------------------------------
// Small numeric helpers. Outputs are rounded so JSON is stable and readable.

export function round(value: number, digits = 3): number {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

export function ratio(part: number, whole: number): number {
  return whole > 0 ? round(part / whole) : 0;
}

export function mean(values: readonly number[]): number {
  return values.length === 0 ? 0 : values.reduce((a, b) => a + b, 0) / values.length;
}

/** Nearest-rank percentile over a copy of `values`. */
export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[rank] ?? 0;
}

export function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const hi = sorted[mid] ?? 0;
  return sorted.length % 2 === 1 ? hi : ((sorted[mid - 1] ?? 0) + hi) / 2;
}

export function stdDev(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const mu = mean(values);
  return Math.sqrt(mean(values.map((v) => (v - mu) ** 2)));
}

export const DAY_MS = 86_400_000;
export const HOUR_MS = 3_600_000;

export function isoDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export function topDir(path: string): string {
  const slash = path.indexOf("/");
  return slash === -1 ? "(root)" : path.slice(0, slash + 1);
}

/** Unique values, first-seen order. */
export function unique<T>(values: Iterable<T>): T[] {
  return [...new Set(values)];
}

// ---------------------------------------------------------------------------------------
// Findings

export interface FindingInput {
  category: FindingCategory;
  severity: Severity;
  title: string;
  description: string;
  interpretation: string;
  confidence: Confidence;
  isHeuristic: boolean;
  commitShas?: readonly string[];
  filePaths?: readonly string[];
  branches?: readonly string[];
  directories?: readonly string[];
  metrics: Record<string, number | string>;
}

/** Issues sequential ids per prefix ("hotspot-001") and caps evidence lists. */
export class FindingSink {
  readonly findings: Finding[] = [];
  private readonly counters = new Map<string, number>();

  constructor(private readonly t: Thresholds) {}

  add(prefix: string, input: FindingInput): Finding {
    const n = (this.counters.get(prefix) ?? 0) + 1;
    this.counters.set(prefix, n);
    const finding: Finding = {
      id: `${prefix}-${String(n).padStart(3, "0")}`,
      category: input.category,
      severity: input.severity,
      title: input.title,
      description: input.description,
      evidence: {
        commitShas: unique(input.commitShas ?? []).slice(0, this.t.maxEvidenceShas),
        filePaths: unique(input.filePaths ?? []).slice(0, this.t.maxEvidencePaths),
        metrics: input.metrics,
        ...(input.branches ? { branches: input.branches.slice(0, this.t.maxEvidencePaths) } : {}),
        ...(input.directories
          ? { directories: unique(input.directories).slice(0, this.t.maxEvidencePaths) }
          : {}),
      },
      interpretation: input.interpretation,
      // Heuristic findings never claim high confidence.
      confidence: input.isHeuristic && input.confidence === "high" ? "medium" : input.confidence,
      isHeuristic: input.isHeuristic,
    };
    this.findings.push(finding);
    return finding;
  }
}

/** Shortens repository-originated text (paths, subjects) for titles and descriptions. */
export function clip(text: string, max = 80): string {
  const chars = Array.from(text);
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join("")}…`;
}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

export function pct(value: number): string {
  return `${Math.round(value * 100)}%`;
}
