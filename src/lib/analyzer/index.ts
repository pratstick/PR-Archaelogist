import type {
  AnalysisMetrics,
  AnalysisResult,
  Finding,
  FindingCategory,
  Severity,
} from "@/types/analysis";
import type { RepoSnapshot } from "@/types/github";

import { analyzeActivity } from "./activity";
import { classifyArchetype } from "./archetype";
import { analyzeCommits } from "./commits";
import { buildContext, FindingSink } from "./context";
import { analyzeContributors } from "./contributors";
import { analyzeDependencies } from "./dependencies";
import { analyzeDocumentation } from "./documentation";
import { buildFileHistory } from "./file-history";
import { analyzeHotspots } from "./hotspots";
import { analyzeStructure, replayStructure } from "./structure";
import { analyzeSurvival } from "./survival";
import { analyzeTesting } from "./testing";
import { ENGINE_VERSION, THRESHOLDS, type Thresholds } from "./thresholds";
import { buildTimeline } from "./timeline";

export { ENGINE_VERSION, THRESHOLDS } from "./thresholds";

const SEVERITY_RANK: Record<Severity, number> = { high: 0, medium: 1, low: 2, info: 3 };
const CATEGORY_RANK: Record<FindingCategory, number> = {
  commit_quality: 0,
  code_hotspot: 1,
  architecture: 2,
  testing: 3,
  dependencies: 4,
  documentation: 5,
  activity: 6,
  contributors: 7,
};

export function rankFindings(findings: readonly Finding[]): Finding[] {
  return [...findings].sort(
    (a, b) =>
      SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
      CATEGORY_RANK[a.category] - CATEGORY_RANK[b.category] ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
}

/**
 * The forensic engine. Pure and deterministic: the same snapshot always yields a deep-equal
 * result. No I/O, no wall clock; the reference time is the HEAD commit date.
 */
export function analyzeSnapshot(snap: RepoSnapshot, t: Thresholds = THRESHOLDS): AnalysisResult {
  const ctx = buildContext(snap, t);
  const sink = new FindingSink(t);
  const history = buildFileHistory(ctx);
  const replay = replayStructure(ctx);

  const commits = analyzeCommits(ctx, sink);
  const hotspots = analyzeHotspots(ctx, history, sink);
  const architecture = analyzeStructure(ctx, replay, sink);
  const survival = analyzeSurvival(ctx, history, sink);
  const testing = analyzeTesting(ctx, hotspots.hotspots, sink);
  const dependencies = analyzeDependencies(ctx, sink);
  const documentation = analyzeDocumentation(ctx, sink);
  const activity = analyzeActivity(ctx, sink);
  const contributors = analyzeContributors(ctx, sink);

  const metrics: AnalysisMetrics = {
    commits,
    activity,
    hotspots,
    contributors,
    dependencies,
    testing,
    survival,
    architecture,
    documentation,
  };

  const first = ctx.all[0];
  const last = ctx.all[ctx.all.length - 1];
  return {
    engineVersion: ENGINE_VERSION,
    repo: {
      fullName: snap.repo.fullName,
      headSha: snap.repo.headSha,
      defaultBranch: snap.repo.defaultBranch,
    },
    referenceTime:
      ctx.referenceMs > 0 ? new Date(ctx.referenceMs).toISOString() : snap.repo.createdAt,
    window: {
      commits: ctx.all.length,
      hasOlderHistory: snap.window.hasOlderHistory,
      truncated: snap.window.truncated,
      firstSha: first?.sha ?? null,
      lastSha: last?.sha ?? null,
      notes: [...snap.window.notes, ...ctx.notes],
    },
    metrics,
    timeline: buildTimeline(ctx, replay),
    findings: rankFindings(sink.findings),
    archetype: classifyArchetype(metrics, t),
  };
}
