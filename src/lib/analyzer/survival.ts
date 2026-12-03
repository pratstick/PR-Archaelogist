import { INTERPRETATIONS } from "@/lib/report/templates";
import type { SurvivalMetrics } from "@/types/analysis";

import {
  type AnalysisContext,
  DAY_MS,
  type FindingSink,
  MIN_PLAUSIBLE_MS,
  clip,
  parseMs,
  plural,
  round,
} from "./context";
import type { FileHistory } from "./file-history";

export interface ShortLivedFile {
  history: FileHistory;
  lifetimeDays: number;
}

export interface AbandonedGroup {
  dir: string;
  files: ShortLivedFile[];
  lines: number;
  maxLifetimeDays: number;
}

function parentDir(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash === -1 ? "(root)" : path.slice(0, slash + 1);
}

/** Files both added and removed inside the window, with lifetime under the threshold. */
export function shortLivedFiles(
  history: readonly FileHistory[],
  maxDays: number,
): ShortLivedFile[] {
  const result: ShortLivedFile[] = [];
  for (const h of history) {
    if (!h.added || !h.removed || h.removed.index < h.added.index) continue;
    if (!h.added.timeValid || !h.removed.timeValid) continue;
    const lifetimeDays = Math.max(0, (h.removed.committedMs - h.added.committedMs) / DAY_MS);
    if (lifetimeDays < maxDays) result.push({ history: h, lifetimeDays: round(lifetimeDays, 1) });
  }
  return result;
}

/** Groups short-lived files by parent directory; keeps groups that look like a feature. */
export function abandonedGroups(
  files: readonly ShortLivedFile[],
  minFiles: number,
  minLines: number,
  minFilesWithLines = 2,
): AbandonedGroup[] {
  const byDir = new Map<string, ShortLivedFile[]>();
  for (const f of files) {
    const dir = parentDir(f.history.path);
    const group = byDir.get(dir);
    if (group) group.push(f);
    else byDir.set(dir, [f]);
  }
  return [...byDir.entries()]
    .map(([dir, group]) => ({
      dir,
      files: group,
      lines: group.reduce((sum, f) => sum + f.history.additions, 0),
      maxLifetimeDays: Math.max(...group.map((f) => f.lifetimeDays)),
    }))
    .filter(
      (g) =>
        g.files.length >= minFiles || (g.files.length >= minFilesWithLines && g.lines >= minLines),
    )
    .sort(
      (a, b) => b.lines - a.lines || b.files.length - a.files.length || (a.dir < b.dir ? -1 : 1),
    );
}

export function analyzeSurvival(
  ctx: AnalysisContext,
  history: readonly FileHistory[],
  sink: FindingSink,
): SurvivalMetrics {
  const { t } = ctx;
  const shortLived = shortLivedFiles(history, t.shortLivedMaxDays);
  const groups = abandonedGroups(
    shortLived,
    t.abandonedMinFiles,
    t.abandonedMinLines,
    t.abandonedMinFilesWithLines,
  );

  const staleCutoff = ctx.referenceMs - t.staleBranchDays * DAY_MS;
  const nonDefault = ctx.snap.branches.filter((b) => !b.isDefault);
  const stale = nonDefault
    .filter((b) => {
      const ms = b.lastCommitAt === null ? 0 : parseMs(b.lastCommitAt);
      return ms >= MIN_PLAUSIBLE_MS && ms <= staleCutoff;
    })
    .sort((a, b) => (a.name < b.name ? -1 : 1));

  for (const group of groups.slice(0, 3)) {
    const shas = group.files
      .flatMap((f) => [f.history.added?.sha ?? "", f.history.removed?.sha ?? ""])
      .filter(Boolean);
    const withinDays = Math.max(1, Math.ceil(group.maxLifetimeDays));
    sink.add("survival", {
      category: "architecture",
      severity: "low",
      title: `Short-lived code in ${clip(group.dir)}: ${plural(group.files.length, "file")} deleted within ${plural(withinDays, "day")}`,
      description: `${plural(group.files.length, "file")} in ${clip(group.dir)} (${group.lines} lines added) were created and then deleted inside the window, each within ${t.shortLivedMaxDays} days.`,
      interpretation: INTERPRETATIONS.abandoned,
      confidence: "medium",
      isHeuristic: true,
      commitShas: shas,
      filePaths: group.files.map((f) => f.history.path),
      directories: group.dir === "(root)" ? [] : [group.dir],
      metrics: {
        files: group.files.length,
        linesAdded: group.lines,
        maxLifetimeDays: group.maxLifetimeDays,
        withinDays,
        shortLivedMaxDays: t.shortLivedMaxDays,
      },
    });
  }

  if (stale.length > 0) {
    sink.add("survival", {
      category: "architecture",
      severity: "info",
      title: `${plural(stale.length, "branch", "branches")} untouched for ${t.staleBranchDays}+ days`,
      description: `${stale.length} of ${nonDefault.length} non-default branches have had no commits in the ${t.staleBranchDays} days before the latest commit on the default branch.`,
      interpretation: INTERPRETATIONS.staleBranches,
      confidence: "high",
      isHeuristic: false,
      branches: stale.map((b) => b.name),
      metrics: {
        staleBranches: stale.length,
        nonDefaultBranches: nonDefault.length,
        staleBranchDays: t.staleBranchDays,
      },
    });
  }

  return {
    shortLivedFiles: shortLived.length,
    abandonedGroups: groups.length,
    staleBranches: stale.length,
    branchesTotal: ctx.snap.branches.length,
  };
}
