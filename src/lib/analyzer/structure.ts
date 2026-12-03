import { isGeneratedPath } from "@/lib/paths";
import { INTERPRETATIONS } from "@/lib/report/templates";
import type { ArchitectureMetrics } from "@/types/analysis";

import {
  type AnalysisContext,
  type CommitFacts,
  type FindingSink,
  pct,
  plural,
  round,
  topDir,
} from "./context";

/** Live-file accounting for one commit during the forward replay. */
export interface StructureStep {
  commit: CommitFacts;
  liveBefore: number;
  liveAfter: number;
  added: number;
  deleted: number;
  renamed: number;
  isStructuralEvent: boolean;
  isMajorRewrite: boolean;
  /** Top-level directories that disappeared in this commit. */
  removedTopDirs: string[];
}

export interface StructureReplay {
  steps: StructureStep[];
  liveStart: number;
  liveEnd: number;
}

function topDirCounts(live: ReadonlySet<string>): Map<string, number> {
  const counts = new Map<string, number>();
  for (const p of live) {
    const dir = topDir(p);
    if (dir !== "(root)") counts.set(dir, (counts.get(dir) ?? 0) + 1);
  }
  return counts;
}

/**
 * Reconstructs the live file set at the window start by undoing each non-merge commit
 * backwards from the HEAD tree, then replays forward to measure structural change.
 * Approximate when the tree is truncated or commit file lists are partial.
 */
export function replayStructure(ctx: AnalysisContext): StructureReplay {
  const { t, work } = ctx;
  const live = new Set(ctx.liveTree);
  for (let i = work.length - 1; i >= 0; i--) {
    const c = work[i];
    if (!c) continue;
    for (let j = c.files.length - 1; j >= 0; j--) {
      const f = c.files[j];
      if (!f) continue;
      if (f.status === "added" || f.status === "copied") live.delete(f.path);
      else if (f.status === "removed") live.add(f.path);
      else if (f.status === "renamed") {
        live.delete(f.path);
        if (f.previousPath && !isGeneratedPath(f.previousPath)) live.add(f.previousPath);
      }
    }
  }
  const liveStart = live.size;

  const steps: StructureStep[] = [];
  for (const c of work) {
    const liveBefore = live.size;
    const dirsBefore = topDirCounts(live);
    let added = 0;
    let deleted = 0;
    let renamed = 0;
    for (const f of c.files) {
      if (f.status === "added" || f.status === "copied") {
        added++;
        live.add(f.path);
      } else if (f.status === "removed") {
        deleted++;
        live.delete(f.path);
      } else if (f.status === "renamed") {
        renamed++;
        if (f.previousPath) live.delete(f.previousPath);
        live.add(f.path);
      }
    }
    const dirsAfter = topDirCounts(live);
    const removedTopDirs = [...dirsBefore.entries()]
      .filter(
        ([dir, n]) =>
          n >= t.topDirRemovalMinFiles &&
          n >= t.topDirRemovalMinShare * liveBefore &&
          !dirsAfter.has(dir),
      )
      .map(([dir]) => dir)
      .sort();
    const base = Math.max(1, liveBefore);
    const isStructuralEvent =
      !c.isRoot &&
      added + deleted + renamed >=
        Math.max(t.structuralEventMinFiles, t.structuralEventRatio * base);
    const isMajorRewrite =
      !c.isRoot &&
      ((deleted + renamed >= t.structuralEventMinFiles &&
        (deleted + renamed) / base >= t.majorRewriteRatio) ||
        removedTopDirs.length > 0);
    steps.push({
      commit: c,
      liveBefore,
      liveAfter: live.size,
      added,
      deleted,
      renamed,
      isStructuralEvent: isStructuralEvent || isMajorRewrite,
      isMajorRewrite,
      removedTopDirs,
    });
  }
  return { steps, liveStart, liveEnd: live.size };
}

export function analyzeStructure(
  ctx: AnalysisContext,
  replay: StructureReplay,
  sink: FindingSink,
): ArchitectureMetrics {
  const events = replay.steps.filter((s) => s.isStructuralEvent);
  const rewrites = replay.steps.filter((s) => s.isMajorRewrite);
  const growth = replay.liveStart > 0 ? (replay.liveEnd - replay.liveStart) / replay.liveStart : 0;
  const approximate = ctx.snap.treeTruncated || ctx.work.some((c) => c.commit.filesTruncated);
  const confidence = approximate ? "low" : "medium";

  const metrics: ArchitectureMetrics = {
    liveFilesStart: replay.liveStart,
    liveFilesEnd: replay.liveEnd,
    fileGrowth: round(growth),
    structuralEvents: events.length,
    majorRewrites: rewrites.length,
    approximate,
  };

  for (const step of rewrites.slice(0, 3)) {
    const parts = [
      step.deleted > 0 ? `deleted ${step.deleted}` : "",
      step.renamed > 0 ? `moved ${step.renamed}` : "",
      step.added > 0 ? `added ${step.added}` : "",
    ].filter(Boolean);
    const dirNote =
      step.removedTopDirs.length > 0
        ? ` and removed the top-level ${step.removedTopDirs.join(", ")} directory`
        : "";
    sink.add("arch", {
      category: "architecture",
      severity: "medium",
      title: `Major rewrite: ${parts.join(", ")} files in one commit`,
      description: `This commit ${parts.join(", ")} files out of ${step.liveBefore} live files${dirNote}.`,
      interpretation: INTERPRETATIONS.majorRewrite,
      confidence,
      isHeuristic: true,
      commitShas: [step.commit.sha],
      directories: step.removedTopDirs,
      metrics: {
        deleted: step.deleted,
        renamed: step.renamed,
        added: step.added,
        liveBefore: step.liveBefore,
        liveAfter: step.liveAfter,
      },
    });
  }

  const plainEvents = events.filter((s) => !s.isMajorRewrite);
  if (plainEvents.length > 0) {
    sink.add("arch", {
      category: "architecture",
      severity: "info",
      title: `${plural(plainEvents.length, "structural shift")} in the file layout`,
      description: `${plural(plainEvents.length, "commit")} added, removed or moved at least ${Math.round(ctx.t.structuralEventRatio * 100)}% of live files (minimum ${ctx.t.structuralEventMinFiles}).`,
      interpretation: INTERPRETATIONS.structuralEvent,
      confidence,
      isHeuristic: true,
      commitShas: plainEvents.map((s) => s.commit.sha),
      metrics: {
        structuralEvents: plainEvents.length,
        structuralEventRatio: ctx.t.structuralEventRatio,
        structuralEventMinFiles: ctx.t.structuralEventMinFiles,
      },
    });
  }

  if (replay.liveStart >= ctx.t.fileGrowthMinStartFiles && growth >= ctx.t.fileGrowthFindingRatio) {
    sink.add("arch", {
      category: "architecture",
      severity: "info",
      title: `File count grew ${pct(growth)} in the window`,
      description: `Live files (excluding generated paths) went from ${replay.liveStart} to ${replay.liveEnd}.`,
      interpretation: INTERPRETATIONS.fileGrowth,
      confidence,
      isHeuristic: false,
      metrics: {
        liveFilesStart: replay.liveStart,
        liveFilesEnd: replay.liveEnd,
        fileGrowth: metrics.fileGrowth,
      },
    });
  }

  return metrics;
}
