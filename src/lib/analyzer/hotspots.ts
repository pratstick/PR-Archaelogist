import { dirPrefix, isSourcePath } from "@/lib/paths";
import { INTERPRETATIONS } from "@/lib/report/templates";
import type { HotspotEntry, HotspotMetrics } from "@/types/analysis";

import { type AnalysisContext, clip, type FindingSink, pct, plural, ratio, round } from "./context";
import type { FileHistory } from "./file-history";
import { isTestPath } from "./testing";

export function hotspotScore(touches: number, churn: number): number {
  return round(touches * Math.log1p(churn), 2);
}

function byPath(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Hotspots are hand-written program source. Docs, manifests, CI config and tests change
 * often by nature, and "add tests or refactor" advice does not apply to them.
 */
export function isHotspotCandidate(path: string): boolean {
  return isSourcePath(path) && !isTestPath(path);
}

/** Candidate files still present (not removed in their last touch), ranked by score then path. */
export function rankHotspots(history: readonly FileHistory[]): HotspotEntry[] {
  return history
    .filter((h) => h.removed === null && isHotspotCandidate(h.path))
    .map((h) => ({
      path: h.path,
      touches: h.touches,
      churn: h.churn,
      score: hotspotScore(h.touches, h.churn),
      previousPaths: [...h.previousPaths],
    }))
    .sort((a, b) => b.score - a.score || b.touches - a.touches || byPath(a.path, b.path));
}

export interface DirStreak {
  dir: string;
  length: number;
  startIndex: number;
  endIndex: number;
}

/**
 * Longest run of consecutive non-merge commits that all touch the same directory at `depth`.
 * Ties: longer first, then earlier start, then directory name.
 */
export function longestDirStreak(
  commitDirs: readonly (readonly string[])[],
  depth: number,
): DirStreak | null {
  let best: DirStreak | null = null;
  let running = new Map<string, number>();
  commitDirs.forEach((paths, index) => {
    const dirs = new Set<string>();
    for (const p of paths) {
      const dir = dirPrefix(p, depth);
      if (dir) dirs.add(dir);
    }
    const next = new Map<string, number>();
    for (const dir of [...dirs].sort(byPath)) {
      const length = (running.get(dir) ?? 0) + 1;
      next.set(dir, length);
      const startIndex = index - length + 1;
      if (
        !best ||
        length > best.length ||
        (length === best.length &&
          (startIndex < best.startIndex || (startIndex === best.startIndex && dir < best.dir)))
      ) {
        best = { dir, length, startIndex, endIndex: index };
      }
    }
    running = next;
  });
  return best;
}

export function analyzeHotspots(
  ctx: AnalysisContext,
  history: readonly FileHistory[],
  sink: FindingSink,
): HotspotMetrics {
  const { t, work } = ctx;
  const ranked = rankHotspots(history);
  const top = ranked.slice(0, t.topHotspots);
  // Concentration: the churn share of the top 10% of source files (by churn), measured over
  // the same population on both sides (every source file touched in the window).
  const candidates = history.filter((h) => isHotspotCandidate(h.path));
  const totalChurn = candidates.reduce((sum, h) => sum + h.churn, 0);
  const byChurn = [...candidates].sort((a, b) => b.churn - a.churn || byPath(a.path, b.path));
  const topFiles = byChurn.slice(
    0,
    Math.max(1, Math.ceil(candidates.length * t.concentrationTopShare)),
  );
  const topChurn = topFiles.reduce((sum, h) => sum + h.churn, 0);

  const commitDirs = work.map((c) => c.files.map((f) => f.path));
  // Prefer depth 2 ("src/lib/"): depth 1 ("src/") is often touched by nearly every commit.
  const deep = longestDirStreak(commitDirs, 2);
  const shallow = longestDirStreak(commitDirs, 1);
  const streak = deep && deep.length >= t.dirStreakFindingMin ? deep : shallow;
  const streakStart = streak ? work[streak.startIndex] : undefined;
  const streakEnd = streak ? work[streak.endIndex] : undefined;

  const todoMarkers = ctx.snap.todoScan.reduce((sum, e) => sum + e.count, 0);

  const metrics: HotspotMetrics = {
    hotspots: top,
    changeConcentration: ratio(topChurn, totalChurn),
    trackedFiles: candidates.length,
    longestDirStreak:
      streak && streakStart && streakEnd
        ? {
            dir: streak.dir,
            length: streak.length,
            startSha: streakStart.sha,
            endSha: streakEnd.sha,
          }
        : null,
    todoMarkers,
    todoFilesScanned: ctx.snap.todoScan.length,
  };

  const historyByPath = new Map(history.map((h) => [h.path, h]));
  for (const hotspot of top.slice(0, t.hotspotFindings)) {
    if (hotspot.touches < t.hotspotMinTouches) break;
    const h = historyByPath.get(hotspot.path);
    sink.add("hotspot", {
      category: "code_hotspot",
      severity:
        hotspot.touches >= Math.max(t.hotspotMediumTouches, work.length * t.hotspotMediumShare)
          ? "medium"
          : "low",
      title: `${clip(hotspot.path)} changed in ${hotspot.touches} commits`,
      description: `${clip(hotspot.path)} was modified in ${hotspot.touches} of ${work.length} non-merge commits, with ${hotspot.churn} lines changed${
        hotspot.previousPaths.length > 0
          ? ` (previously ${hotspot.previousPaths
              .slice(-3)
              .map((p) => clip(p))
              .join(", ")})`
          : ""
      }.`,
      interpretation: INTERPRETATIONS.hotspot,
      confidence: "high",
      isHeuristic: false,
      commitShas: (h?.commits ?? []).map((c) => c.sha).reverse(),
      filePaths: [hotspot.path, ...hotspot.previousPaths],
      metrics: {
        touches: hotspot.touches,
        churn: hotspot.churn,
        score: hotspot.score,
        nonMergeCommits: work.length,
      },
    });
  }

  if (
    candidates.length >= t.concentrationMinFiles &&
    metrics.changeConcentration >= t.concentrationFindingRatio
  ) {
    sink.add("hotspot", {
      category: "code_hotspot",
      severity: "info",
      title: `${pct(metrics.changeConcentration)} of source churn in ${plural(topFiles.length, "file")}`,
      description: `The ${plural(topFiles.length, "most-changed source file")} (the top ${pct(t.concentrationTopShare)}) account for ${topChurn} of ${totalChurn} changed lines across ${candidates.length} source files touched in the window.`,
      interpretation: INTERPRETATIONS.concentration,
      confidence: "high",
      isHeuristic: false,
      filePaths: topFiles.map((h) => h.path),
      metrics: {
        changeConcentration: metrics.changeConcentration,
        topFiles: topFiles.length,
        concentrationTopShare: t.concentrationTopShare,
        topChurn,
        totalChurn,
        trackedFiles: candidates.length,
      },
    });
  }

  if (streak && streakStart && streakEnd && streak.length >= t.dirStreakFindingMin) {
    sink.add("hotspot", {
      category: "code_hotspot",
      severity: "info",
      title: `${clip(streak.dir)} changed in ${streak.length} consecutive commits`,
      description: `Every one of ${streak.length} consecutive non-merge commits touched ${clip(streak.dir)}.`,
      interpretation: INTERPRETATIONS.dirStreak,
      confidence: "high",
      isHeuristic: false,
      commitShas: work.slice(streak.startIndex, streak.endIndex + 1).map((c) => c.sha),
      directories: [streak.dir],
      metrics: { streakLength: streak.length },
    });
  }

  if (todoMarkers >= t.todoFindingMin) {
    const files = [...ctx.snap.todoScan]
      .filter((e) => e.count > 0)
      .sort((a, b) => b.count - a.count || byPath(a.path, b.path));
    sink.add("hotspot", {
      category: "code_hotspot",
      severity: "low",
      title: `${todoMarkers} TODO/FIXME markers in frequently changed files`,
      description: `${plural(files.length, "file")} among the ${ctx.snap.todoScan.length} most-changed source files scanned contain ${todoMarkers} TODO, FIXME, HACK or XXX markers.`,
      interpretation: INTERPRETATIONS.todos,
      confidence: "high",
      isHeuristic: false,
      filePaths: files.map((e) => e.path),
      metrics: { todoMarkers, todoFiles: files.length, todoFilesScanned: ctx.snap.todoScan.length },
    });
  }

  return metrics;
}
