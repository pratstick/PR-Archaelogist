import { manifestEcosystem } from "@/lib/github/manifests";
import { INTERPRETATIONS } from "@/lib/report/templates";
import type { DependencyMetrics } from "@/types/analysis";
import type { ManifestVersion } from "@/types/github";

import { type AnalysisContext, clip, type FindingSink, pct, plural, ratio } from "./context";

export interface DependencyChange {
  path: string;
  dep: string;
  kind: "added" | "removed" | "bumped";
  sha: string;
}

export interface FlipFlop {
  path: string;
  dep: string;
  shas: string[];
}

/**
 * Diffs consecutive readable versions of each manifest. The first version is the baseline,
 * so dependencies present before the window are not counted as added. Versions that failed
 * to parse are skipped rather than read as "all dependencies removed".
 */
export function diffManifests(manifests: readonly ManifestVersion[]): {
  changes: DependencyChange[];
  flipFlops: FlipFlop[];
} {
  const groups = new Map<string, ManifestVersion[]>();
  for (const m of manifests) {
    if (m.parseError !== undefined && !m.deleted) continue;
    const group = groups.get(m.path);
    if (group) group.push(m);
    else groups.set(m.path, [m]);
  }

  const changes: DependencyChange[] = [];
  const flipFlops: FlipFlop[] = [];
  for (const path of [...groups.keys()].sort()) {
    const versions = groups.get(path) ?? [];
    // dep → presence history: [present?, sha][]
    const presence = new Map<string, { present: boolean; sha: string }[]>();
    let prev: Record<string, string> | null = null;
    for (const v of versions) {
      const deps = v.deleted ? {} : v.deps;
      if (prev) {
        const names = [...new Set([...Object.keys(prev), ...Object.keys(deps)])].sort();
        for (const dep of names) {
          const before = Object.hasOwn(prev, dep) ? prev[dep] : undefined;
          const after = Object.hasOwn(deps, dep) ? deps[dep] : undefined;
          if (before === undefined && after !== undefined) {
            changes.push({ path, dep, kind: "added", sha: v.sha });
          } else if (before !== undefined && after === undefined) {
            changes.push({ path, dep, kind: "removed", sha: v.sha });
          } else if (before !== after) {
            changes.push({ path, dep, kind: "bumped", sha: v.sha });
            continue;
          } else {
            continue;
          }
          const history = presence.get(dep) ?? [];
          history.push({ present: after !== undefined, sha: v.sha });
          presence.set(dep, history);
        }
      } else {
        for (const dep of Object.keys(deps)) presence.set(dep, [{ present: true, sha: v.sha }]);
      }
      prev = deps;
    }
    for (const dep of [...presence.keys()].sort()) {
      const history = presence.get(dep) ?? [];
      // present → removed → present again.
      let sawPresent = false;
      let sawRemovedAfterPresent = false;
      for (const step of history) {
        if (step.present && sawRemovedAfterPresent) {
          flipFlops.push({ path, dep, shas: history.map((s) => s.sha) });
          break;
        }
        if (step.present) sawPresent = true;
        else if (sawPresent) sawRemovedAfterPresent = true;
      }
    }
  }
  return { changes, flipFlops };
}

export function analyzeDependencies(ctx: AnalysisContext, sink: FindingSink): DependencyMetrics {
  const { t, work } = ctx;
  const touching = work.filter((c) =>
    c.commit.files.some((f) => manifestEcosystem(f.path) !== null),
  );
  const { changes, flipFlops } = diffManifests(ctx.snap.manifests);
  const count = (kind: DependencyChange["kind"]) => changes.filter((c) => c.kind === kind).length;
  const manifestPaths = [...new Set(ctx.snap.manifests.map((m) => m.path))].sort();

  const metrics: DependencyMetrics = {
    manifestCount: manifestPaths.length,
    manifestTouchCount: touching.length,
    manifestTouchRatio: ratio(touching.length, work.length),
    depsAdded: count("added"),
    depsRemoved: count("removed"),
    depsBumped: count("bumped"),
    flipFlops: flipFlops.length,
  };

  if (
    touching.length >= t.manifestTouchFindingMin &&
    metrics.manifestTouchRatio >= t.manifestTouchFindingRatio
  ) {
    sink.add("deps", {
      category: "dependencies",
      severity: "info",
      title: `${pct(metrics.manifestTouchRatio)} of commits edit package manifests`,
      description: `${touching.length} of ${work.length} non-merge commits modified a package manifest (such as package.json or go.mod). Edits include dependency, version and script changes.`,
      interpretation: INTERPRETATIONS.manifestTouches,
      confidence: "high",
      isHeuristic: false,
      commitShas: touching.map((c) => c.sha).reverse(),
      filePaths: manifestPaths,
      metrics: {
        manifestTouchCount: touching.length,
        nonMergeCommits: work.length,
        manifestTouchRatio: metrics.manifestTouchRatio,
      },
    });
  }

  const churn = metrics.depsAdded + metrics.depsRemoved;
  if (churn >= t.depChurnFindingMin) {
    const addRemove = changes.filter((c) => c.kind !== "bumped");
    sink.add("deps", {
      category: "dependencies",
      severity: "low",
      title: `${metrics.depsAdded} dependencies added, ${metrics.depsRemoved} removed`,
      description: `Across ${plural(ctx.snap.manifests.length, "manifest version")} read in the window, ${metrics.depsAdded} dependencies were added, ${metrics.depsRemoved} removed and ${metrics.depsBumped} changed version.`,
      interpretation: INTERPRETATIONS.depChurn,
      // Only the most recent manifest versions are read, so counts are lower bounds.
      confidence: "medium",
      isHeuristic: false,
      commitShas: addRemove.map((c) => c.sha).reverse(),
      filePaths: [...new Set(addRemove.map((c) => c.path))],
      metrics: {
        depsAdded: metrics.depsAdded,
        depsRemoved: metrics.depsRemoved,
        depsBumped: metrics.depsBumped,
        manifestVersions: ctx.snap.manifests.length,
      },
    });
  }

  if (flipFlops.length > 0) {
    const names = flipFlops
      .slice(0, 5)
      .map((f) => clip(f.dep, 60))
      .join(", ");
    sink.add("deps", {
      category: "dependencies",
      severity: "low",
      title: `${plural(flipFlops.length, "dependency", "dependencies")} removed and re-added`,
      description: `${plural(flipFlops.length, "dependency", "dependencies")} ${flipFlops.length === 1 ? "was" : "were"} removed and later added back: ${names}.`,
      interpretation: INTERPRETATIONS.flipFlops,
      confidence: "high",
      isHeuristic: false,
      commitShas: flipFlops.flatMap((f) => f.shas),
      filePaths: [...new Set(flipFlops.map((f) => f.path))],
      metrics: { flipFlops: flipFlops.length },
    });
  }

  return metrics;
}
