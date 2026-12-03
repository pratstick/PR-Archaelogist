/**
 * Fixed-window counters, used for the per-IP analysis limit and the daily AI call cap.
 * The Prisma implementation lives in lib/db/rate-limit.ts; this module stays I/O-free.
 */

export interface RateLimitDecision {
  allowed: boolean;
  /** Count in the current window, including this hit when allowed. */
  count: number;
  /** Seconds until the window resets. */
  retryAfterSec: number;
}

export interface RateLimiter {
  /** Counts one hit for `key` in the window containing `nowMs` unless the limit is reached. */
  hit(key: string, limit: number, windowMs: number, nowMs: number): Promise<RateLimitDecision>;
}

export function windowStart(nowMs: number, windowMs: number): number {
  return Math.floor(nowMs / windowMs) * windowMs;
}

export function retryAfter(nowMs: number, windowMs: number): number {
  return Math.max(1, Math.ceil((windowStart(nowMs, windowMs) + windowMs - nowMs) / 1000));
}

export const HOUR_MS = 60 * 60 * 1000;
export const DAY_MS = 24 * HOUR_MS;

/** In-process limiter for tests and local development without a database. */
export class InMemoryRateLimiter implements RateLimiter {
  private readonly counts = new Map<string, number>();

  hit(key: string, limit: number, windowMs: number, nowMs: number): Promise<RateLimitDecision> {
    const slot = `${key}@${windowStart(nowMs, windowMs)}`;
    const current = this.counts.get(slot) ?? 0;
    const allowed = current < limit;
    const count = allowed ? current + 1 : current;
    if (allowed) this.counts.set(slot, count);
    return Promise.resolve({ allowed, count, retryAfterSec: retryAfter(nowMs, windowMs) });
  }
}
