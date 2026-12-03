import "server-only";

import {
  retryAfter,
  windowStart,
  type RateLimitDecision,
  type RateLimiter,
} from "@/lib/security/rate-limit";

import { getDb } from "./client";

/** Fixed-window limiter on the RateLimit table. One atomic upsert per hit. */
export class PrismaRateLimiter implements RateLimiter {
  async hit(
    key: string,
    limit: number,
    windowMs: number,
    nowMs: number,
  ): Promise<RateLimitDecision> {
    const start = new Date(windowStart(nowMs, windowMs));
    const retryAfterSec = retryAfter(nowMs, windowMs);
    if (limit <= 0) return { allowed: false, count: 0, retryAfterSec };
    // Increments only while under the limit; no row returned means the limit was reached.
    const rows = await getDb().$queryRaw<{ count: number }[]>`
      INSERT INTO "RateLimit" ("key", "windowStart", "count")
      VALUES (${key}, ${start}, 1)
      ON CONFLICT ("key", "windowStart")
      DO UPDATE SET "count" = "RateLimit"."count" + 1
      WHERE "RateLimit"."count" < ${limit}
      RETURNING "count"`;
    const count = rows[0]?.count;
    // The first hit of a window is a cheap moment to drop windows older than two days.
    if (count !== undefined && Number(count) === 1) {
      await getDb()
        .$executeRaw`DELETE FROM "RateLimit" WHERE "windowStart" < ${new Date(nowMs - 2 * 24 * 60 * 60 * 1000)}`.catch(
        () => {},
      );
    }
    return count === undefined
      ? { allowed: false, count: limit, retryAfterSec }
      : { allowed: true, count: Number(count), retryAfterSec };
  }
}
