import { INTERPRETATIONS } from "@/lib/report/templates";
import type { ActivityMetrics, BucketSize, WeeklyBucket } from "@/types/analysis";

import {
  type AnalysisContext,
  type CommitFacts,
  DAY_MS,
  type FindingSink,
  HOUR_MS,
  isoDate,
  mean,
  median,
  pct,
  plural,
  ratio,
  round,
  stdDev,
} from "./context";

/** Goh–Barabási burstiness of inter-event gaps: −1 periodic, 0 random, +1 bursty. */
export function burstinessOf(gaps: readonly number[]): number | null {
  if (gaps.length < 3) return null;
  const mu = mean(gaps);
  const sigma = stdDev(gaps);
  if (sigma + mu === 0) return null;
  return round((sigma - mu) / (sigma + mu));
}

/** Monday 00:00 UTC of the week containing `ms`. */
export function weekStart(ms: number): number {
  const day = Math.floor(ms / DAY_MS);
  // 1970-01-01 was a Thursday; shift so Monday = 0.
  const weekday = (((day + 3) % 7) + 7) % 7;
  return (day - weekday) * DAY_MS;
}

function monthsStart(months: number) {
  return (ms: number): number => {
    const d = new Date(ms);
    const m = d.getUTCMonth();
    return Date.UTC(d.getUTCFullYear(), m - (m % months), 1);
  };
}

function addMonths(months: number) {
  return (ms: number): number => {
    const d = new Date(ms);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + months, 1);
  };
}

const BUCKET_SIZES: {
  size: BucketSize;
  startOf: (ms: number) => number;
  next: (ms: number) => number;
}[] = [
  { size: "week", startOf: weekStart, next: (ms) => ms + 7 * DAY_MS },
  { size: "month", startOf: monthsStart(1), next: addMonths(1) },
  { size: "quarter", startOf: monthsStart(3), next: addMonths(3) },
  { size: "year", startOf: monthsStart(12), next: addMonths(12) },
];

/**
 * Commit and churn histogram including empty buckets. Uses the finest bucket size that
 * keeps the count at or under `maxBuckets` (years always fit: timed commits are bounded).
 */
export function buildBuckets(
  sorted: readonly CommitFacts[],
  maxBuckets: number,
): { buckets: WeeklyBucket[]; bucketSize: BucketSize } {
  const first = sorted[0];
  const last = sorted[sorted.length - 1];
  if (!first || !last) return { buckets: [], bucketSize: "week" };
  for (const { size, startOf, next } of BUCKET_SIZES) {
    const end = startOf(last.committedMs);
    const starts: number[] = [];
    for (let ms = startOf(first.committedMs); ms <= end; ms = next(ms)) {
      starts.push(ms);
      if (starts.length > maxBuckets && size !== "year") break;
    }
    if (starts.length > maxBuckets && size !== "year") continue;
    const counts = new Map<number, { commits: number; churn: number }>();
    for (const c of sorted) {
      const key = startOf(c.committedMs);
      const entry = counts.get(key) ?? { commits: 0, churn: 0 };
      entry.commits += 1;
      entry.churn += c.churn;
      counts.set(key, entry);
    }
    const buckets = starts.map((ms) => ({
      start: isoDate(ms),
      commits: counts.get(ms)?.commits ?? 0,
      churn: counts.get(ms)?.churn ?? 0,
    }));
    return { buckets, bucketSize: size };
  }
  return { buckets: [], bucketSize: "year" };
}

export interface Burst {
  commits: CommitFacts[];
}

/** Greedy, non-overlapping clusters of ≥ minCommits within windowMs. */
export function findBursts(
  sorted: readonly CommitFacts[],
  windowMs: number,
  minCommits: number,
): Burst[] {
  const bursts: Burst[] = [];
  let i = 0;
  while (i < sorted.length) {
    const start = sorted[i];
    if (!start) break;
    let j = i;
    while (
      j + 1 < sorted.length &&
      (sorted[j + 1]?.committedMs ?? Infinity) - start.committedMs < windowMs
    )
      j++;
    if (j - i + 1 >= minCommits) {
      bursts.push({ commits: sorted.slice(i, j + 1) });
      i = j + 1;
    } else {
      i++;
    }
  }
  return bursts;
}

export function analyzeActivity(ctx: AnalysisContext, sink: FindingSink): ActivityMetrics {
  const { t } = ctx;
  // Timing uses validated commit times; weekday/hour use the author's own clock.
  const sorted = ctx.timed;
  const n = sorted.length;
  const gaps: number[] = [];
  let dormancy = { ms: 0, before: "", after: "" };
  for (let i = 1; i < n; i++) {
    const prev = sorted[i - 1];
    const cur = sorted[i];
    if (!prev || !cur) continue;
    const gap = cur.committedMs - prev.committedMs;
    gaps.push(gap);
    if (gap > dormancy.ms) dormancy = { ms: gap, before: prev.sha, after: cur.sha };
  }

  const burstiness = burstinessOf(gaps);
  const bursts = findBursts(sorted, t.burstWindowHours * HOUR_MS, t.burstMinCommits);
  const largest = [...bursts].sort(
    (a, b) =>
      b.commits.length - a.commits.length ||
      (a.commits[0]?.index ?? 0) - (b.commits[0]?.index ?? 0),
  )[0];
  const local = ctx.work.filter((c) => c.localDay !== null && c.localHour !== null);
  const weekend = local.filter((c) => c.localDay === 0 || c.localDay === 6);
  const night = local.filter(
    (c) => (c.localHour ?? 0) >= t.nightStartHour || (c.localHour ?? 0) < t.nightEndHour,
  );
  const { buckets, bucketSize } = buildBuckets(sorted, t.maxBuckets);

  const metrics: ActivityMetrics = {
    buckets,
    bucketSize,
    burstiness,
    datedCommits: n,
    burstCount: bursts.length,
    largestBurstSize: largest?.commits.length ?? 0,
    longestDormancyDays: round(dormancy.ms / DAY_MS, 1),
    medianGapHours: round(median(gaps) / HOUR_MS, 1),
    weekendRatio: ratio(weekend.length, local.length),
    nightRatio: ratio(night.length, local.length),
  };

  if (largest) {
    const burstStart = isoDate(largest.commits[0]?.committedMs ?? 0);
    sink.add("activity", {
      category: "activity",
      severity: "info",
      title: `${plural(bursts.length, "commit burst")} (up to ${largest.commits.length} commits in ${t.burstWindowHours}h)`,
      description: `${plural(bursts.length, "time")}, at least ${t.burstMinCommits} commits landed within ${t.burstWindowHours} hours. The largest burst, starting ${burstStart}, had ${largest.commits.length} commits.`,
      interpretation: INTERPRETATIONS.bursts,
      confidence: "high",
      isHeuristic: false,
      commitShas: largest.commits.map((c) => c.sha),
      metrics: {
        burstCount: bursts.length,
        largestBurstSize: largest.commits.length,
        burstWindowHours: t.burstWindowHours,
        burstMinCommits: t.burstMinCommits,
        burstStart,
      },
    });
  }

  if (metrics.longestDormancyDays >= t.dormancyFindingDays && dormancy.before) {
    sink.add("activity", {
      category: "activity",
      severity: "info",
      title: `${Math.round(metrics.longestDormancyDays)}-day silence`,
      description: `The longest gap between consecutive commits was ${metrics.longestDormancyDays} days.`,
      interpretation: INTERPRETATIONS.dormancy,
      confidence: "high",
      isHeuristic: false,
      commitShas: [dormancy.before, dormancy.after],
      metrics: { longestDormancyDays: metrics.longestDormancyDays },
    });
  }

  if (
    local.length >= t.activityFindingMinCommits &&
    metrics.weekendRatio >= t.weekendFindingRatio
  ) {
    sink.add("activity", {
      category: "activity",
      severity: "info",
      title: `${pct(metrics.weekendRatio)} of commits on weekends`,
      description: `${weekend.length} of ${local.length} commits were authored on a Saturday or Sunday in the author's timezone.`,
      interpretation: INTERPRETATIONS.weekend,
      confidence: "medium",
      isHeuristic: false,
      commitShas: weekend.map((c) => c.sha),
      metrics: {
        weekendCommits: weekend.length,
        datedCommits: local.length,
        weekendRatio: metrics.weekendRatio,
      },
    });
  }

  if (local.length >= t.activityFindingMinCommits && metrics.nightRatio >= t.nightFindingRatio) {
    sink.add("activity", {
      category: "activity",
      severity: "info",
      title: `${pct(metrics.nightRatio)} of commits late at night`,
      description: `${night.length} of ${local.length} commits were authored between ${t.nightStartHour}:00 and ${String(t.nightEndHour).padStart(2, "0")}:00 in the author's timezone.`,
      interpretation: INTERPRETATIONS.night,
      confidence: "medium",
      isHeuristic: false,
      commitShas: night.map((c) => c.sha),
      metrics: {
        nightCommits: night.length,
        datedCommits: local.length,
        nightRatio: metrics.nightRatio,
        nightStartHour: t.nightStartHour,
        nightEndHour: t.nightEndHour,
      },
    });
  }

  if (
    burstiness !== null &&
    burstiness >= t.burstinessFindingMin &&
    n >= t.burstinessFindingMinCommits
  ) {
    sink.add("activity", {
      category: "activity",
      severity: "info",
      title: "Highly irregular commit rhythm",
      description: `The burstiness coefficient of gaps between commits is ${burstiness} on a scale from -1 (regular) to 1 (bursty).`,
      interpretation: INTERPRETATIONS.burstiness,
      confidence: "medium",
      isHeuristic: true,
      metrics: { burstiness, medianGapHours: metrics.medianGapHours, scaleMin: -1, scaleMax: 1 },
    });
  }

  return metrics;
}
