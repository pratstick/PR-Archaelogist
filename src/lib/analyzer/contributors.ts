import { INTERPRETATIONS } from "@/lib/report/templates";
import type { ContributorMetrics } from "@/types/analysis";

import { type AnalysisContext, type CommitFacts, type FindingSink, pct, ratio } from "./context";

const BOT_RE = /\[bot\]$|^dependabot|^renovate|^github-actions|^greenkeeper|^snyk-bot/i;

export function isBot(c: CommitFacts): boolean {
  return BOT_RE.test(c.commit.authorLogin ?? "") || BOT_RE.test(c.commit.authorName);
}

/** Login when GitHub resolved one, otherwise the lowercased author name. */
export function contributorKey(c: CommitFacts): string {
  const login = c.commit.authorLogin;
  return login ? `@${login.toLowerCase()}` : `name:${c.commit.authorName.trim().toLowerCase()}`;
}

/** Commit counts per contributor, largest first, ties by key. */
export function contributorCounts(work: readonly CommitFacts[]): [string, number][] {
  const counts = new Map<string, number>();
  for (const c of work) counts.set(contributorKey(c), (counts.get(contributorKey(c)) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
}

export function busFactor(counts: readonly [string, number][]): number {
  const total = counts.reduce((sum, [, n]) => sum + n, 0);
  if (total === 0) return 0;
  let covered = 0;
  let k = 0;
  for (const [, n] of counts) {
    covered += n;
    k++;
    if (covered * 2 >= total) break;
  }
  return k;
}

/**
 * Contributor concentration. Findings deliberately name no one: they describe how history
 * is distributed, not who wrote it.
 */
export function analyzeContributors(ctx: AnalysisContext, sink: FindingSink): ContributorMetrics {
  const humans = ctx.work.filter((c) => !isBot(c));
  const counts = contributorCounts(humans);
  const top = counts[0];
  const metrics: ContributorMetrics = {
    contributorCount: counts.length,
    botCommits: ctx.work.length - humans.length,
    topShare: top ? ratio(top[1], humans.length) : 0,
    busFactor: busFactor(counts),
  };

  if (humans.length >= ctx.t.contributorFindingMinCommits && counts.length === 1) {
    sink.add("contrib", {
      category: "contributors",
      severity: "info",
      title: "Single contributor in the analyzed window",
      description: `All ${humans.length} non-merge, non-bot commits in the window come from one contributor.`,
      interpretation: INTERPRETATIONS.singleContributor,
      confidence: "high",
      isHeuristic: false,
      metrics: { contributorCount: 1, humanCommits: humans.length },
    });
  } else if (
    humans.length >= ctx.t.contributorFindingMinCommits &&
    metrics.topShare >= ctx.t.topShareFindingRatio
  ) {
    sink.add("contrib", {
      category: "contributors",
      severity: "info",
      title: `One contributor authored ${pct(metrics.topShare)} of commits`,
      description: `Of ${counts.length} contributors, the most active authored ${top?.[1] ?? 0} of ${humans.length} non-merge, non-bot commits. ${metrics.busFactor} contributor(s) cover at least half of them.`,
      interpretation: INTERPRETATIONS.concentratedContributors,
      confidence: "medium",
      isHeuristic: true,
      metrics: {
        contributorCount: counts.length,
        topShare: metrics.topShare,
        topCommits: top?.[1] ?? 0,
        humanCommits: humans.length,
        busFactor: metrics.busFactor,
      },
    });
  }
  return metrics;
}
