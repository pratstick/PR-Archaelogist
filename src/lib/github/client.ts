import { Octokit } from "@octokit/rest";

import { GitHubError } from "./errors";

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface RateLimitInfo {
  remaining: number;
  limit: number;
  /** ISO time the window resets. */
  resetAt: string;
}

/** Last-seen rate limit per GitHub resource ("core" for REST, "graphql"). */
export class RateBudget {
  private readonly byResource = new Map<string, RateLimitInfo>();

  record(headers: Headers): void {
    const rawRemaining = headers.get("x-ratelimit-remaining");
    const remaining = Number(rawRemaining);
    const limit = Number(headers.get("x-ratelimit-limit"));
    const reset = Number(headers.get("x-ratelimit-reset"));
    if (rawRemaining === null || !Number.isFinite(remaining) || !Number.isFinite(limit)) return;
    const resource = headers.get("x-ratelimit-resource") ?? "core";
    this.byResource.set(resource, {
      remaining,
      limit,
      resetAt: new Date((Number.isFinite(reset) ? reset : 0) * 1000).toISOString(),
    });
  }

  get(resource: "core" | "graphql"): RateLimitInfo | undefined {
    return this.byResource.get(resource);
  }
}

export interface GitHubClientOptions {
  /** Required: GitHub's GraphQL API does not allow anonymous access. */
  token: string;
  /** Per-request timeout. */
  timeoutMs?: number;
  /** Retries for 502/503/504 and network failures (reads only). */
  retries?: number;
  /** Responses declaring a larger Content-Length are refused without downloading. */
  maxResponseBytes?: number;
  fetch?: FetchLike;
  /** Overridable for tests. */
  retryDelayMs?: number;
}

export interface GitHubClient {
  octokit: Octokit;
  budget: RateBudget;
}

const RETRYABLE_STATUS = new Set([502, 503, 504]);
export const DEFAULT_MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Wraps fetch with a per-request timeout, bounded retries, a response size cap and
 * rate-limit tracking. Requests only ever target api.github.com; URLs are built by
 * Octokit from validated owner/repo.
 */
export function createGitHubFetch(
  baseFetch: FetchLike,
  budget: RateBudget,
  {
    timeoutMs = 10_000,
    retries = 1,
    retryDelayMs = 500,
    maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES,
  } = {},
): FetchLike {
  return async (input, init) => {
    const method = (init?.method ?? "GET").toUpperCase();
    const canRetry = method === "GET" || method === "HEAD" || isGraphqlQuery(input, init);

    for (let attempt = 0; ; attempt++) {
      const timeoutSignal = AbortSignal.timeout(timeoutMs);
      const signal = init?.signal ? AbortSignal.any([init.signal, timeoutSignal]) : timeoutSignal;
      try {
        const response = await baseFetch(input, { ...init, signal });
        budget.record(response.headers);
        if (RETRYABLE_STATUS.has(response.status) && canRetry && attempt < retries) {
          await response.body?.cancel().catch(() => {});
          await sleep(retryDelayMs * (attempt + 1));
          continue;
        }
        const declared = Number(response.headers.get("content-length"));
        if (Number.isFinite(declared) && declared > maxResponseBytes) {
          await response.body?.cancel().catch(() => {});
          // Surface as 413 so callers can treat it like any other "too large" response.
          return new Response(JSON.stringify({ message: "Response too large" }), {
            status: 413,
            headers: { "content-type": "application/json" },
          });
        }
        return response;
      } catch (error) {
        if (timeoutSignal.aborted) {
          throw new GitHubError("timeout", `GitHub request timed out after ${timeoutMs}ms`, {
            cause: error,
          });
        }
        if (init?.signal?.aborted) throw error;
        if (canRetry && attempt < retries) {
          await sleep(retryDelayMs * (attempt + 1));
          continue;
        }
        throw new GitHubError("github_unavailable", "Network error contacting GitHub", {
          cause: error,
        });
      }
    }
  };
}

/** GraphQL queries are POSTs but side-effect free, so they are safe to retry; mutations are not. */
function isGraphqlQuery(input: string | URL | Request, init?: RequestInit): boolean {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (!url.endsWith("/graphql") || typeof init?.body !== "string") return false;
  try {
    const { query } = JSON.parse(init.body) as { query?: unknown };
    return typeof query === "string" && !/^\s*mutation\b/.test(query);
  } catch {
    return false;
  }
}

export function createGitHubClient(options: GitHubClientOptions): GitHubClient {
  if (!options.token) {
    throw new GitHubError("auth_failed", "GITHUB_TOKEN is required for repository analysis");
  }
  const budget = new RateBudget();
  const fetchImpl = createGitHubFetch(options.fetch ?? globalThis.fetch.bind(globalThis), budget, {
    timeoutMs: options.timeoutMs,
    retries: options.retries,
    retryDelayMs: options.retryDelayMs,
    maxResponseBytes: options.maxResponseBytes,
  });
  const octokit = new Octokit({
    auth: options.token,
    userAgent: "pr-archaeologist",
    request: { fetch: fetchImpl },
    // Silence Octokit's default console logging of failed requests; we translate errors ourselves.
    log: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
  });
  return { octokit, budget };
}
