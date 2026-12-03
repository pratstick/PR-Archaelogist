import "server-only";

import { after } from "next/server";

import type { AIClient } from "@/lib/ai/client";
import { OpenAIClient } from "@/lib/ai/openai";
import { hmacHex, type AnalyzeDeps } from "@/lib/api/analyze";
import type { ReportDeps } from "@/lib/api/report";
import { PrismaAnalysisStore } from "@/lib/db/analysis-store";
import { PrismaCommitCache } from "@/lib/db/commit-cache";
import { PrismaRateLimiter } from "@/lib/db/rate-limit";
import { getServerEnv, isAiConfigured, type ServerEnv } from "@/lib/env";
import { createGitHubClient, fetchRepositoryPreflight } from "@/lib/github";
import { DAY_MS } from "@/lib/security/rate-limit";

import { runAnalysis, type PipelineEvent } from "./run-analysis";

/** Production wiring for the route handlers: Prisma, Octokit, OpenAI and `after()`. */

function createAiClient(env: ServerEnv): AIClient | null {
  if (!isAiConfigured(env) || !env.OPENAI_API_KEY || !env.OPENAI_MODEL) return null;
  return new OpenAIClient({ apiKey: env.OPENAI_API_KEY, model: env.OPENAI_MODEL });
}

/** Structured, secret-free log lines (ids, stages, codes and timings only). */
function logEvent(event: PipelineEvent): void {
  console.info(JSON.stringify({ scope: "pipeline", ...event }));
}

export function analyzeDeps(): AnalyzeDeps {
  const env = getServerEnv();
  const store = new PrismaAnalysisStore();
  const rateLimiter = new PrismaRateLimiter();
  const ai = createAiClient(env);
  return {
    store,
    rateLimiter,
    now: () => Date.now(),
    createGitHub: () => (env.GITHUB_TOKEN ? createGitHubClient({ token: env.GITHUB_TOKEN }) : null),
    preflight: fetchRepositoryPreflight,
    coreRemaining: async (client) => {
      const known = client.budget.get("core");
      if (known) return known.remaining;
      // /rate_limit does not count against the limit.
      const { data } = await client.octokit.rest.rateLimit.get();
      return data.resources.core.remaining;
    },
    schedule: (task) => after(task),
    hashIp: (ip) => hmacHex(env.IP_HASH_SECRET ?? `ip-hash:${env.DATABASE_URL}`, ip),
    run: (github, job) =>
      runAnalysis(
        {
          store,
          github,
          commitCache: new PrismaCommitCache(),
          ai,
          reserveAiCall: async () =>
            (await rateLimiter.hit("ai:global", env.AI_DAILY_LIMIT, DAY_MS, Date.now())).allowed,
          maxCommits: env.MAX_COMMITS,
          log: logEvent,
        },
        job,
      ),
  };
}

export function reportDeps(): ReportDeps {
  return { store: new PrismaAnalysisStore(), now: () => Date.now() };
}
