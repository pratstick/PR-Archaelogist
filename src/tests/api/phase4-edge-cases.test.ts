import { describe, expect, it } from "vitest";

import {
  IP_LIMIT_PER_HOUR,
  IP_REQUESTS_PER_HOUR,
  MAX_ACTIVE_ANALYSES,
  MAX_BODY_BYTES,
  STALE_RUN_MS,
  clientIp,
  handleAnalyze,
  sha256Hex,
  type AnalyzeDeps,
} from "@/lib/api/analyze";
import { handleReport, resolveStale, STALE_RUN_ERROR, toReportDto } from "@/lib/api/report";
import { ENGINE_VERSION } from "@/lib/analyzer/thresholds";
import { InMemoryAnalysisStore, type AnalysisRecord } from "@/lib/pipeline/store";
import { buildFallbackNarrative } from "@/lib/report/fallback";
import { HOUR_MS, InMemoryRateLimiter, retryAfter, windowStart } from "@/lib/security/rate-limit";
import type { RepoMeta } from "@/types/github";

import { fixtureResult } from "../helpers/analysis";
import { fakeRepo, githubFor } from "../helpers/pipeline";

const META: RepoMeta = {
  owner: "acme",
  name: "widgets",
  fullName: "acme/widgets",
  htmlUrl: "https://github.com/acme/widgets",
  description: null,
  defaultBranch: "main",
  headSha: "a".repeat(40),
  stars: 1,
  forks: 0,
  sizeKb: 10,
  primaryLanguage: null,
  license: null,
  isFork: false,
  isArchived: false,
  createdAt: "2024-01-01T00:00:00Z",
  pushedAt: "2024-02-01T00:00:00Z",
};

const T0 = Date.UTC(2025, 0, 1, 12);

function harness(overrides: Partial<AnalyzeDeps> = {}, freshHeads = false) {
  const clock = { now: T0 };
  const store = new InMemoryAnalysisStore(() => clock.now);
  const scheduled: (() => Promise<void>)[] = [];
  let preflights = 0;
  const github = githubFor(fakeRepo());
  const deps: AnalyzeDeps = {
    store,
    rateLimiter: new InMemoryRateLimiter(),
    now: () => clock.now,
    createGitHub: () => github,
    preflight: () => {
      preflights++;
      const meta = freshHeads
        ? { ...META, headSha: preflights.toString(16).padStart(40, "0") }
        : META;
      return Promise.resolve({ meta, branches: [], branchesTotal: 1 });
    },
    coreRemaining: () => Promise.resolve(4000),
    schedule: (task) => scheduled.push(task),
    run: () => Promise.resolve(),
    hashIp: (ip) => sha256Hex(ip),
    ...overrides,
  };
  return { deps, store, scheduled, clock, preflights: () => preflights };
}

function post(raw: string, headers: Record<string, string> = {}): Request {
  return new Request("http://localhost/api/analyze", {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.7", ...headers },
    body: raw,
  });
}

const valid = (url = "acme/widgets") => JSON.stringify({ url });

async function errorCode(res: Response): Promise<string | undefined> {
  const b = (await res.json()) as { error?: { code: string } };
  return b.error?.code;
}

describe("POST /api/analyze body handling", () => {
  it("accepts a body of exactly MAX_BODY_BYTES and rejects one byte more", async () => {
    const h = harness();
    const base = valid();
    const pad = (n: number) => `${base.slice(0, -1)},"p":"${"x".repeat(n)}"}`;
    const exact = pad(MAX_BODY_BYTES - pad(0).length);
    expect(new TextEncoder().encode(exact).byteLength).toBe(MAX_BODY_BYTES);
    expect((await handleAnalyze(post(exact), h.deps)).status).toBe(202);
    const over = pad(MAX_BODY_BYTES - pad(0).length + 1);
    expect((await handleAnalyze(post(over), harness().deps)).status).toBe(413);
  });

  it("counts bytes, not characters, for multi-byte bodies", async () => {
    const h = harness();
    // 700 x "é" is 1400 bytes (fits); 1100 x "é" is 2200 bytes (too big).
    const fits = JSON.stringify({ url: "acme/widgets", p: "é".repeat(700) });
    expect((await handleAnalyze(post(fits), h.deps)).status).toBe(202);
    const big = JSON.stringify({ url: "acme/widgets", p: "é".repeat(1100) });
    expect(big.length).toBeLessThan(MAX_BODY_BYTES);
    expect((await handleAnalyze(post(big), harness().deps)).status).toBe(413);
  });

  it("does not trust a lying content-length", async () => {
    const big = JSON.stringify({ url: "acme/widgets", p: "x".repeat(4000) });
    const req = new Request("http://localhost/api/analyze", {
      method: "POST",
      headers: { "content-length": "10" },
      body: new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode(big));
          c.close();
        },
      }),
      // @ts-expect-error Node's fetch requires duplex for stream bodies.
      duplex: "half",
    });
    expect((await handleAnalyze(req, harness().deps)).status).toBe(413);
  });

  it("accepts a UTF-8 BOM before the JSON", async () => {
    const res = await handleAnalyze(post(`\ufeff${valid()}`), harness().deps);
    expect(res.status).toBe(202);
  });

  it.each([
    ["empty body", ""],
    ["JSON null", "null"],
    ["JSON array", '["acme/widgets"]'],
    ["url too long", JSON.stringify({ url: `acme/${"w".repeat(496)}` })],
    ["deeply nested JSON", `${"[".repeat(5000)}${"]".repeat(5000)}`.slice(0, MAX_BODY_BYTES)],
  ])("rejects %s with 400 and does not count against the IP limit", async (_l, raw) => {
    const h = harness();
    const res = await handleAnalyze(post(raw), h.deps);
    expect(res.status).toBe(400);
    expect(h.preflights()).toBe(0);
    // The limiter was not touched: five valid requests still go through.
    for (let i = 0; i < IP_LIMIT_PER_HOUR; i++) {
      expect((await handleAnalyze(post(valid()), h.deps)).status).not.toBe(429);
    }
  });

  it("ignores prototype-polluting keys", async () => {
    const res = await handleAnalyze(
      post('{"url":"acme/widgets","__proto__":{"polluted":true}}'),
      harness().deps,
    );
    expect(res.status).toBe(202);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});

describe("POST /api/analyze rate limiting", () => {
  it("allows exactly IP_LIMIT_PER_HOUR new analyses per window and reports retry-after", async () => {
    const h = harness({}, true);
    for (let i = 0; i < IP_LIMIT_PER_HOUR; i++) {
      expect((await handleAnalyze(post(valid()), h.deps)).status).toBe(202);
    }
    const last = await handleAnalyze(post(valid()), h.deps);
    expect(last.status).toBe(429);
    const retry = Number(last.headers.get("retry-after"));
    expect(retry).toBeGreaterThanOrEqual(1);
    expect(retry).toBeLessThanOrEqual(3600);
  });

  it("reusing an in-flight or completed report does not spend the new-analysis quota", async () => {
    const h = harness();
    for (let i = 0; i < IP_LIMIT_PER_HOUR * 2; i++) {
      expect((await handleAnalyze(post(valid()), h.deps)).status).toBe(202);
    }
    expect(h.scheduled).toHaveLength(1);
  });

  it("caps all requests per IP at IP_REQUESTS_PER_HOUR before calling GitHub", async () => {
    const h = harness();
    for (let i = 0; i < IP_REQUESTS_PER_HOUR; i++) await handleAnalyze(post(valid()), h.deps);
    const calls = h.preflights();
    const res = await handleAnalyze(post(valid()), h.deps);
    expect(res.status).toBe(429);
    expect(h.preflights()).toBe(calls);
  });

  it("resets exactly at the window boundary, not one ms before", async () => {
    const h = harness({}, true);
    const boundary = windowStart(T0, HOUR_MS) + HOUR_MS;
    for (let i = 0; i < IP_LIMIT_PER_HOUR; i++) await handleAnalyze(post(valid()), h.deps);
    h.clock.now = boundary - 1;
    const before = await handleAnalyze(post(valid()), h.deps);
    expect(before.status).toBe(429);
    expect(before.headers.get("retry-after")).toBe("1");
    h.clock.now = boundary;
    expect((await handleAnalyze(post(valid()), h.deps)).status).toBe(202);
  });

  it("a client cannot pick its own bucket by prepending x-forwarded-for entries", async () => {
    const h = harness({}, true);
    for (let i = 0; i < IP_LIMIT_PER_HOUR; i++) {
      await handleAnalyze(post(valid(), { "x-forwarded-for": `10.0.0.${i}, 203.0.113.7` }), h.deps);
    }
    const res = await handleAnalyze(
      post(valid(), { "x-forwarded-for": "10.9.9.9, 203.0.113.7" }),
      h.deps,
    );
    expect(res.status).toBe(429);
  });

  it("buckets requests without any address header together under 'unknown'", () => {
    expect(clientIp(new Request("http://x/", { method: "POST" }))).toBe("unknown");
    expect(
      clientIp(new Request("http://x/", { method: "POST", headers: { "x-forwarded-for": " , " } })),
    ).toBe("unknown");
  });
});

describe("InMemoryRateLimiter / window helpers", () => {
  it("limit 0 never allows and does not record a count", async () => {
    const l = new InMemoryRateLimiter();
    expect(await l.hit("k", 0, 1000, 5)).toEqual({ allowed: false, count: 0, retryAfterSec: 1 });
  });

  it("retryAfter is the full window at its start and 1 s just before the end", () => {
    expect(retryAfter(0, HOUR_MS)).toBe(3600);
    expect(retryAfter(HOUR_MS - 1, HOUR_MS)).toBe(1);
    expect(retryAfter(HOUR_MS - 1500, HOUR_MS)).toBe(2);
  });

  it("windowStart handles times before the epoch", () => {
    expect(windowStart(-1, 1000)).toBe(-1000);
  });

  it("keys are isolated and do not collide via the '@' separator", async () => {
    const l = new InMemoryRateLimiter();
    // "a@1" in window 0 vs "a" in window... both encoded as `${key}@${start}`.
    await l.hit("ip:a@0", 1, 1000, 0);
    const other = await l.hit("ip:a", 1, 1000, 0);
    expect(other.allowed).toBe(true);
  });
});

describe("reuse and stale runs", () => {
  it("returns 200 for a completed analysis of the same HEAD and does not count it as active", async () => {
    const h = harness();
    const { id } = await h.store.createQueued(META, ENGINE_VERSION);
    const r = fixtureResult("vercel_ms");
    await h.store.complete(id, r, {
      narrative: buildFallbackNarrative(r),
      aiStatus: "disabled",
      droppedClaims: 0,
      attempts: 0,
      model: null,
    });
    const res = await handleAnalyze(post(valid()), h.deps);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id, status: "completed" });
    expect(h.scheduled).toHaveLength(0);
  });

  it("does not reuse an analysis from another engine version", async () => {
    const h = harness();
    await h.store.createQueued(META, "0.0.0-old");
    const res = await handleAnalyze(post(valid()), h.deps);
    expect(res.status).toBe(202);
    expect(h.scheduled).toHaveLength(1);
  });

  it("regression: analyze and report agree on whether a run is dead at exactly STALE_RUN_MS", async () => {
    const h = harness();
    const { id: old } = await h.store.createQueued(META, ENGINE_VERSION);
    h.clock.now = T0 + STALE_RUN_MS;
    const res = await handleAnalyze(post(valid()), h.deps);
    const started = (await res.json()) as { id: string };
    const replacedOld = started.id !== old;
    const report = (await (
      await handleReport(old, { store: h.store, now: () => h.clock.now })
    ).json()) as {
      status: string;
    };
    // If /api/analyze considered the old run dead and started a new one, /api/report must not
    // still show the old one as in flight (and vice versa).
    expect(replacedOld).toBe(report.status === "failed");
  });

  it("counts active runs at the MAX_ACTIVE_ANALYSES boundary", async () => {
    const h = harness();
    for (let i = 0; i < MAX_ACTIVE_ANALYSES; i++) {
      await h.store.createQueued(
        { ...META, fullName: `acme/r${i}`, headSha: `${i}`.repeat(40) },
        ENGINE_VERSION,
      );
    }
    const res = await handleAnalyze(post(valid()), h.deps);
    expect(res.status).toBe(503);
    expect(await errorCode(res)).toBe("busy");
    h.clock.now = T0 + STALE_RUN_MS + 1;
    expect((await handleAnalyze(post(valid("acme/widgets")), h.deps)).status).toBe(202);
  });

  it("does not leak internal error details from preflight", async () => {
    const h = harness({
      preflight: () => Promise.reject(new Error("connect postgres://user:hunter2@db:5432 failed")),
    });
    const res = await handleAnalyze(post(valid()), h.deps);
    const text = await res.text();
    expect(res.status).toBe(500);
    expect(text).not.toContain("hunter2");
    expect(text).not.toContain("postgres");
  });

  it("treats an unknown core budget (coreRemaining throws) as not blocking", async () => {
    const h = harness({ coreRemaining: () => Promise.reject(new Error("x")) });
    expect((await handleAnalyze(post(valid()), h.deps)).status).toBe(202);
  });
});

describe("GET /api/report/[id]", () => {
  const deps = (store: InMemoryAnalysisStore, now = T0) => ({ store, now: () => now });

  it.each([
    "c".repeat(19),
    "c".repeat(33),
    "C".repeat(25),
    "../../etc/passwd",
    "c00000000000000000000001%00",
    "",
  ])("404s malformed id %j without touching the store", async (id) => {
    const store = new InMemoryAnalysisStore();
    const spy = { calls: 0 };
    const original = store.get.bind(store);
    store.get = (x: string) => {
      spy.calls++;
      return original(x);
    };
    const res = await handleReport(id, deps(store));
    expect(res.status).toBe(404);
    expect(spy.calls).toBe(0);
  });

  it("marks an in-flight run failed at STALE_RUN_MS and persists it", async () => {
    const store = new InMemoryAnalysisStore(() => T0);
    const { id } = await store.createQueued(META, ENGINE_VERSION);
    const fresh = await handleReport(id, deps(store, T0 + STALE_RUN_MS - 1));
    expect(((await fresh.json()) as { status: string }).status).toBe("queued");
    const stale = await handleReport(id, deps(store, T0 + STALE_RUN_MS));
    const dto = (await stale.json()) as { status: string; error: unknown };
    expect(dto.status).toBe("failed");
    expect(dto.error).toEqual(STALE_RUN_ERROR);
    expect((await store.get(id))?.status).toBe("failed");
    expect(stale.headers.get("cache-control")).toBe("no-store");
  });

  it("still answers when persisting the stale failure throws", async () => {
    const store = new InMemoryAnalysisStore(() => T0);
    const { id } = await store.createQueued(META, ENGINE_VERSION);
    store.fail = () => Promise.reject(new Error("db down"));
    const record = (await store.get(id)) as AnalysisRecord;
    const out = await resolveStale(record, deps(store, T0 + STALE_RUN_MS + 1));
    expect(out.status).toBe("failed");
  });

  it("never marks completed or failed records stale", async () => {
    const store = new InMemoryAnalysisStore(() => T0);
    const { id } = await store.createQueued(META, ENGINE_VERSION);
    await store.fail(id, { code: "x", message: "y" });
    const record = (await store.get(id)) as AnalysisRecord;
    expect(await resolveStale(record, deps(store, T0 + 10 * STALE_RUN_MS))).toBe(record);
  });

  it("the DTO exposes only whitelisted fields", () => {
    const now = new Date(T0);
    const record: AnalysisRecord = {
      id: "c000000000000000000000001",
      status: "running",
      stage: "analyzing",
      error: { code: "leftover", message: "internal detail" },
      repository: { ...META, defaultBranch: "secret-branch" },
      headSha: META.headSha,
      engineVersion: "9.9.9-internal",
      caseNumber: 7,
      createdAt: now,
      updatedAt: now,
      result: null,
      narrative: null,
    };
    const dto = toReportDto(record);
    const text = JSON.stringify(dto);
    expect(Object.keys(dto).sort()).toEqual(
      ["caseNumber", "createdAt", "error", "id", "report", "repository", "stage", "status"].sort(),
    );
    expect(text).not.toContain("9.9.9-internal");
    expect(text).not.toContain("secret-branch");
    expect(text).not.toContain("internal detail");
    expect(text).not.toContain("updatedAt");
  });

  it("a completed record without a narrative is not cached publicly", async () => {
    const store = new InMemoryAnalysisStore(() => T0);
    const { id } = await store.createQueued(META, ENGINE_VERSION);
    const rec = store.records.get(id) as AnalysisRecord;
    store.records.set(id, { ...rec, status: "completed", result: fixtureResult("vercel_ms") });
    const res = await handleReport(id, deps(store));
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(((await res.json()) as { report: unknown }).report).toBeNull();
  });

  it("sets noindex and JSON content type on every response", async () => {
    const store = new InMemoryAnalysisStore(() => T0);
    const { id } = await store.createQueued(META, ENGINE_VERSION);
    const res = await handleReport(id, deps(store));
    expect(res.headers.get("x-robots-tag")).toBe("noindex");
    expect(res.headers.get("content-type")).toMatch(/application\/json/);
  });
});
