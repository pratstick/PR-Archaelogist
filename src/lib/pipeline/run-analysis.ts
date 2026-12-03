import { runAnalyst, type AnalystEvent } from "@/lib/ai/analyst";
import type { AIClient } from "@/lib/ai/client";
import { analyzeSnapshot } from "@/lib/analyzer";
import {
  buildRepoSnapshot,
  toPublicError,
  type CommitCacheStore,
  type GitHubClient,
  type RepositoryPreflight,
  type SnapshotStage,
} from "@/lib/github";
import type { RepoRef } from "@/lib/security/parse-repo-url";

import type { AnalysisStage, AnalysisStore } from "./store";

/**
 * One bounded analysis job: ingest → analyze → narrate → store. Runs after the HTTP response
 * (in `after()`), so it never throws: every failure is recorded on the analysis row.
 */

export interface PipelineDeps {
  store: AnalysisStore;
  github: GitHubClient;
  commitCache?: CommitCacheStore;
  ai: AIClient | null;
  /** Reserves one model call against the daily cap. */
  reserveAiCall?: () => Promise<boolean>;
  maxCommits: number;
  /** Upper bound for ingestion. */
  ingestBudgetMs?: number;
  /**
   * Wall-clock budget measured from the request start (`job.startedAtMs`). It must stay below the
   * route's maxDuration minus `persistMarginMs`, because after() work counts against it.
   */
  totalBudgetMs?: number;
  /** Time kept back after the AI analyst for storing the report. */
  persistMarginMs?: number;
  now?: () => number;
  aiTimeoutMs?: number;
  log?: (event: PipelineEvent) => void;
}

export type PipelineEvent =
  | { type: "stage"; id: string; stage: AnalysisStage }
  | { type: "completed"; id: string; aiStatus: string; ms: number }
  | { type: "failed"; id: string; code: string }
  | { type: "analyst"; id: string; event: AnalystEvent }
  | { type: "store_error"; id: string };

export interface PipelineJob {
  id: string;
  ref: RepoRef;
  preflight: RepositoryPreflight;
  /** When the HTTP request started; budgets are measured from here. */
  startedAtMs: number;
}

const STAGE_FOR: Record<SnapshotStage, AnalysisStage> = {
  metadata: "fetching_metadata",
  history: "fetching_commits",
  commit_details: "fetching_commits",
  tree: "fetching_commits",
  manifests: "fetching_commits",
  todos: "fetching_commits",
};

export async function runAnalysis(deps: PipelineDeps, job: PipelineJob): Promise<void> {
  const { store, log = () => {} } = deps;
  const now = deps.now ?? (() => Date.now());
  const started = job.startedAtMs;
  const deadline = started + (deps.totalBudgetMs ?? 100_000) - (deps.persistMarginMs ?? 10_000);
  let current: AnalysisStage | null = null;
  let pending: Promise<void> = Promise.resolve();

  const enter = (stage: AnalysisStage): Promise<void> => {
    if (stage === current) return pending;
    current = stage;
    log({ type: "stage", id: job.id, stage });
    // Serialize stage writes so a slow write can't land after a later one.
    pending = pending
      .then(() => store.setStage(job.id, stage))
      .catch(() => log({ type: "store_error", id: job.id }));
    return pending;
  };

  try {
    await enter("fetching_metadata");
    const snapshot = await buildRepoSnapshot(deps.github, job.ref, {
      maxCommits: deps.maxCommits,
      preflight: job.preflight,
      cache: deps.commitCache,
      // Leave at least 20 s of the budget for analysis and the AI analyst.
      budgetMs: Math.max(5_000, Math.min(deps.ingestBudgetMs ?? 70_000, deadline - now() - 20_000)),
      onProgress: (p) => void enter(STAGE_FOR[p.stage]),
    });

    await enter("analyzing");
    const result = analyzeSnapshot(snapshot);

    await enter("interpreting");
    const authorNames = [
      ...new Set(
        snapshot.commits.flatMap((c) =>
          c.authorLogin ? [c.authorName, c.authorLogin] : [c.authorName],
        ),
      ),
    ];
    const narrative = await runAnalyst(result, {
      client: deps.ai,
      authorNames,
      reserveCall: deps.reserveAiCall,
      timeoutMs: deps.aiTimeoutMs,
      budgetMs: Math.max(0, deadline - now()),
      onEvent: (event) => log({ type: "analyst", id: job.id, event }),
    });

    await pending;
    await store.complete(job.id, result, narrative);
    log({ type: "completed", id: job.id, aiStatus: narrative.aiStatus, ms: now() - started });
  } catch (error) {
    const publicError = toPublicError(error);
    log({ type: "failed", id: job.id, code: publicError.code });
    await pending;
    await store
      .fail(job.id, { code: publicError.code, message: publicError.message })
      .catch(() => log({ type: "store_error", id: job.id }));
  }
}
