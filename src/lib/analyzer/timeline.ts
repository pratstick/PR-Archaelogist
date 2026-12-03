import type { Era } from "@/types/analysis";

import { isRefactorCommit } from "./commits";
import { type AnalysisContext, DAY_MS, isoDate, median, topDir } from "./context";
import type { StructureReplay, StructureStep } from "./structure";

interface Segment {
  steps: StructureStep[];
  startReason: Era["startReason"];
}

/**
 * Splits the window into eras at structural events and long dormancy gaps, merges short eras
 * into their predecessor, then labels each era from its own numbers.
 */
export function buildTimeline(ctx: AnalysisContext, replay: StructureReplay): Era[] {
  const { t } = ctx;
  const steps = replay.steps;
  if (steps.length === 0) return [];

  const gaps: number[] = [];
  for (let i = 1; i < steps.length; i++) {
    const prev = steps[i - 1];
    const cur = steps[i];
    if (!prev || !cur) continue;
    // Gaps touching an implausible date count as zero so forged dates cannot split eras.
    const valid = prev.commit.timeValid && cur.commit.timeValid;
    gaps.push(valid ? Math.max(0, cur.commit.committedMs - prev.commit.committedMs) : 0);
  }
  const dormancyMs = Math.max(
    t.dormancySplitMinDays * DAY_MS,
    t.dormancySplitMedianMultiplier * median(gaps),
  );

  const segments: Segment[] = [];
  let current: Segment = { steps: [], startReason: "window_start" };
  steps.forEach((step, i) => {
    const gap = gaps[i - 1] ?? 0;
    const reason: Era["startReason"] | null =
      i === 0
        ? null
        : step.isStructuralEvent
          ? "structural_event"
          : gap >= dormancyMs
            ? "dormancy"
            : null;
    if (reason && current.steps.length > 0) {
      segments.push(current);
      current = { steps: [], startReason: reason };
    }
    current.steps.push(step);
  });
  segments.push(current);

  // Merge short segments into the previous one (the first one merges forward).
  const merged: Segment[] = [];
  for (const segment of segments) {
    const prev = merged[merged.length - 1];
    if (prev && (segment.steps.length < t.minEraCommits || prev.steps.length < t.minEraCommits)) {
      prev.steps.push(...segment.steps);
    } else {
      merged.push({ steps: [...segment.steps], startReason: segment.startReason });
    }
  }

  // Adjacent eras with the same label are one era.
  const coversRoot = !ctx.snap.window.hasOlderHistory && steps[0]?.commit.isRoot === true;
  const eras: Era[] = [];
  const kept: Segment[] = [];
  for (const segment of merged) {
    const era = describeEra(ctx, segment, eras.length, eras.length === 0 && coversRoot);
    kept.push({ steps: [...segment.steps], startReason: segment.startReason });
    eras.push(era);
    // Re-describing a merged era can change its label, so keep collapsing backwards.
    for (;;) {
      const last = eras[eras.length - 1];
      const prev = eras[eras.length - 2];
      const lastSegment = kept[kept.length - 1];
      const prevSegment = kept[kept.length - 2];
      if (!last || !prev || !lastSegment || !prevSegment || last.label !== prev.label) break;
      prevSegment.steps.push(...lastSegment.steps);
      kept.pop();
      eras.pop();
      eras[eras.length - 1] = describeEra(
        ctx,
        prevSegment,
        prev.index,
        prev.index === 0 && coversRoot,
      );
    }
  }
  return eras;
}

function describeEra(
  ctx: AnalysisContext,
  segment: Segment,
  index: number,
  isInitial: boolean,
): Era {
  const { t } = ctx;
  const first = segment.steps[0];
  const last = segment.steps[segment.steps.length - 1];
  if (!first || !last) throw new Error("empty era");

  let churn = 0;
  let added = 0;
  let deleted = 0;
  let renamed = 0;
  let refactorCommits = 0;
  const dirChurn = new Map<string, number>();
  for (const step of segment.steps) {
    churn += step.commit.churn;
    added += step.added;
    deleted += step.deleted;
    renamed += step.renamed;
    if (isRefactorCommit(step.commit)) refactorCommits++;
    for (const f of step.commit.files) {
      const dir = topDir(f.path);
      dirChurn.set(dir, (dirChurn.get(dir) ?? 0) + f.additions + f.deletions);
    }
  }
  const dominantDirs = [...dirChurn.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .slice(0, 3)
    .map(([dir]) => dir);

  const commits = segment.steps.length;
  // Clock skew can reorder commit dates; report the era's actual date range.
  const times = segment.steps.filter((s) => s.commit.timeValid).map((s) => s.commit.committedMs);
  const liveFilesStart = first.liveBefore;
  const liveFilesEnd = last.liveAfter;
  const growth = liveFilesStart > 0 ? (liveFilesEnd - liveFilesStart) / liveFilesStart : 0;
  const fileOps = added + deleted + renamed;
  const moved = deleted + renamed;
  const restructuring =
    moved >= Math.max(t.refactorEraMinMoves, t.refactorEraRatio * liveFilesStart) &&
    moved / Math.max(1, fileOps) >= t.refactorEraRatio &&
    moved / commits >= t.refactorEraMovesPerCommit;

  let label: string;
  if (isInitial) label = "Initial development";
  else if (growth >= t.rapidExpansionGrowth) label = "Rapid expansion";
  else if (restructuring || refactorCommits / commits >= t.refactorEraRatio)
    label = "Refactoring phase";
  else if (churn / commits <= t.maintenanceChurnPerCommit) label = "Maintenance";
  else if (dominantDirs[0])
    label = dominantDirs[0] === "(root)" ? "Top-level files focus" : `${dominantDirs[0]} focus`;
  else label = "General development";

  return {
    index,
    label,
    startSha: first.commit.sha,
    endSha: last.commit.sha,
    startDate: isoDate(times.length > 0 ? Math.min(...times) : first.commit.committedMs),
    endDate: isoDate(times.length > 0 ? Math.max(...times) : last.commit.committedMs),
    commits,
    churn,
    filesAdded: added,
    filesDeleted: deleted,
    filesRenamed: renamed,
    liveFilesStart,
    liveFilesEnd,
    dominantDirs,
    eventShas: segment.steps.filter((s) => s.isStructuralEvent).map((s) => s.commit.sha),
    startReason: segment.startReason,
  };
}
