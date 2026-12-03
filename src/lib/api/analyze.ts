import { z } from "zod";

import { ENGINE_VERSION } from "@/lib/analyzer/thresholds";
import { toPublicError, type GitHubClient, type RepositoryPreflight } from "@/lib/github";
import type { PipelineJob } from "@/lib/pipeline/run-analysis";
import type { AnalysisStore } from "@/lib/pipeline/store";
import {
  PARSE_REPO_ERROR_MESSAGES,
  parseRepoUrl,
  type RepoRef,
} from "@/lib/security/parse-repo-url";
import { HOUR_MS, type RateLimiter } from "@/lib/security/rate-limit";
import { readTextCapped } from "@/lib/streams";

import { errorResponse, json } from "./http";

/**
 * POST /api/analyze. Validates input, applies abuse limits, pins the repository HEAD with one
 * GitHub call, reuses an existing report when possible, otherwise queues a new analysis and
 * schedules it after the response.
 */

export const MAX_BODY_BYTES = 2048;
/** New analyses per IP per hour. */
export const IP_LIMIT_PER_HOUR = 5;
/** All requests per IP per hour, including report reuse and invalid repositories. */
export const IP_REQUESTS_PER_HOUR = 30;
export const MAX_ACTIVE_ANALYSES = 5;
export const CORE_BUDGET_FLOOR = 200;
/** In-flight analyses not updated for this long are presumed dead. */
export const STALE_RUN_MS = 3 * 60 * 1000;

const bodySchema = z.object({ url: z.string().max(500) });
const INVALID_BODY = 'Send JSON like {"url": "owner/repo"}.';

export interface AnalyzeDeps {
  store: AnalysisStore;
  rateLimiter: RateLimiter;
  now: () => number;
  /** Null when GITHUB_TOKEN is not configured. */
  createGitHub: () => GitHubClient | null;
  preflight: (client: GitHubClient, ref: RepoRef) => Promise<RepositoryPreflight>;
  /** Remaining REST calls for the token, or null if unknown. */
  coreRemaining: (client: GitHubClient) => Promise<number | null>;
  /** Runs work after the response is sent (Next's `after`). */
  schedule: (task: () => Promise<void>) => void;
  run: (client: GitHubClient, job: PipelineJob) => Promise<void>;
  /** Keyed hash (HMAC) so stored rate-limit keys cannot be reversed to addresses. */
  hashIp: (ip: string) => Promise<string>;
}

/**
 * Client address for rate limiting. Platform headers first (Vercel sets x-real-ip and
 * x-vercel-forwarded-for and overwrites x-forwarded-for). Otherwise the right-most
 * x-forwarded-for entry: the one appended by the nearest proxy, which a client cannot forge.
 * Requests with no address share one bucket.
 */
export function clientIp(request: Request): string {
  const h = request.headers;
  const vercel = h.get("x-vercel-forwarded-for")?.split(",")[0]?.trim();
  if (vercel) return vercel;
  const real = h.get("x-real-ip")?.trim();
  if (real) return real;
  const forwarded = h
    .get("x-forwarded-for")
    ?.split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return forwarded?.at(-1) ?? "unknown";
}

export async function hmacHex(secret: string, text: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(text));
  return Array.from(new Uint8Array(sig), (b) => b.toString(16).padStart(2, "0")).join("");
}

function rateLimited(retryAfterSec: number): Response {
  return errorResponse(
    429,
    "rate_limited",
    "You've started several investigations recently. Try again later.",
    {
      "retry-after": String(retryAfterSec),
    },
  );
}

export async function handleAnalyze(request: Request, deps: AnalyzeDeps): Promise<Response> {
  const startedAtMs = deps.now();
  const declared = Number(request.headers.get("content-length"));
  const text =
    Number.isFinite(declared) && declared > MAX_BODY_BYTES
      ? null
      : await readTextCapped(request.body, MAX_BODY_BYTES);
  if (text === null) return errorResponse(413, "payload_too_large", "Request body is too large.");
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return errorResponse(400, "invalid_request", INVALID_BODY);
  }
  const input = bodySchema.safeParse(raw);
  if (!input.success) return errorResponse(400, "invalid_request", INVALID_BODY);
  const parsed = parseRepoUrl(input.data.url);
  if (!parsed.ok) return errorResponse(400, "invalid_url", PARSE_REPO_ERROR_MESSAGES[parsed.error]);
  const ref = parsed.value;

  const github = deps.createGitHub();
  if (!github)
    return errorResponse(503, "not_configured", "The investigation service is not configured yet.");

  const ipKey = await deps.hashIp(clientIp(request));
  const requests = await deps.rateLimiter.hit(
    `req:${ipKey}`,
    IP_REQUESTS_PER_HOUR,
    HOUR_MS,
    startedAtMs,
  );
  if (!requests.allowed) return rateLimited(requests.retryAfterSec);

  let preflight: RepositoryPreflight;
  try {
    preflight = await deps.preflight(github, ref);
  } catch (error) {
    const e = toPublicError(error);
    return errorResponse(e.status, e.code, e.message);
  }
  const { meta } = preflight;
  const activeSince = startedAtMs - STALE_RUN_MS;

  // Cheap reuse check first, so cached reports cost no budget lookup or analysis quota.
  const cached = await deps.store.findReusable(
    meta.fullName,
    meta.headSha,
    ENGINE_VERSION,
    activeSince,
  );
  if (cached)
    return json(
      { id: cached.id, status: cached.status },
      cached.status === "completed" ? 200 : 202,
    );

  const remaining = await deps.coreRemaining(github).catch(() => null);
  if (remaining !== null && remaining < CORE_BUDGET_FLOOR) {
    return errorResponse(
      503,
      "rate_limited",
      "We've hit GitHub's rate limit. Please try again in a few minutes.",
      {
        "retry-after": "300",
      },
    );
  }

  const analyses = await deps.rateLimiter.hit(
    `ip:${ipKey}`,
    IP_LIMIT_PER_HOUR,
    HOUR_MS,
    startedAtMs,
  );
  if (!analyses.allowed) return rateLimited(analyses.retryAfterSec);

  const reserved = await deps.store.reserve(meta, ENGINE_VERSION, activeSince, MAX_ACTIVE_ANALYSES);
  if (reserved.kind === "busy") {
    return errorResponse(
      503,
      "busy",
      "Too many investigations are running. Try again in a minute.",
      {
        "retry-after": "60",
      },
    );
  }
  if (reserved.kind === "existing") {
    return json(
      { id: reserved.id, status: reserved.status },
      reserved.status === "completed" ? 200 : 202,
    );
  }
  const { id } = reserved;
  deps.schedule(() => deps.run(github, { id, ref, preflight, startedAtMs }));
  return json({ id, status: "queued" }, 202);
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}
