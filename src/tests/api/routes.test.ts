import { describe, expect, it } from "vitest";

import {
  CORE_BUDGET_FLOOR,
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
import { handleReport, type ReportDto } from "@/lib/api/report";
import { ENGINE_VERSION } from "@/lib/analyzer/thresholds";
import { GitHubError } from "@/lib/github/errors";
import { fetchRepositoryPreflight } from "@/lib/github/repositories";
import { runAnalysis, type PipelineJob } from "@/lib/pipeline/run-analysis";
import { InMemoryAnalysisStore } from "@/lib/pipeline/store";
import { InMemoryRateLimiter } from "@/lib/security/rate-limit";
import type { RepoMeta } from "@/types/github";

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

interface Harness {
  deps: AnalyzeDeps;
  store: InMemoryAnalysisStore;
  scheduled: (() => Promise<void>)[];
  jobs: PipelineJob[];
  clock: { now: number };
}

function harness(overrides: Partial<AnalyzeDeps> = {}): Harness {
  const clock = { now: Date.UTC(2025, 0, 1, 12) };
  const store = new InMemoryAnalysisStore(() => clock.now);
  const scheduled: (() => Promise<void>)[] = [];
  const jobs: PipelineJob[] = [];
  const github = githubFor(fakeRepo());
  const deps: AnalyzeDeps = {
    store,
    rateLimiter: new InMemoryRateLimiter(),
    now: () => clock.now,
    createGitHub: () => github,
    preflight: () => Promise.resolve({ meta: META, branches: [], branchesTotal: 1 }),
    coreRemaining: () => Promise.resolve(4000),
    schedule: (task) => scheduled.push(task),
    run: (_client, job) => {
      jobs.push(job);
      return Promise.resolve();
    },
    hashIp: (ip) => sha256Hex(ip),
    ...overrides,
  };
  return { deps, store, scheduled, jobs, clock };
}

function post(body: unknown, ip = "203.0.113.7", raw?: string): Request {
  return new Request("http://localhost/api/analyze", {
    method: "POST",
    headers: { "content-type": "application/json", "x-real-ip": ip },
    body: raw ?? JSON.stringify(body),
  });
}

async function body(response: Response): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>;
}

describe("POST /api/analyze input validation", () => {
  it.each([
    ["invalid JSON", "{nope"],
    ["missing url", JSON.stringify({ repo: "a/b" })],
    ["non-string url", JSON.stringify({ url: 42 })],
  ])("rejects %s with 400", async (_label, raw) => {
    const h = harness();
    const res = await handleAnalyze(post(null, undefined, raw), h.deps);
    expect(res.status).toBe(400);
    expect(h.scheduled).toHaveLength(0);
  });

  it("rejects non-GitHub and malformed URLs without calling GitHub", async () => {
    let preflights = 0;
    const h = harness({
      preflight: () => {
        preflights++;
        return Promise.resolve({ meta: META, branches: [], branchesTotal: 1 });
      },
    });
    for (const url of ["https://evil.com/a/b", "../x", "acme", "http://169.254.169.254/latest"]) {
      const res = await handleAnalyze(post({ url }), h.deps);
      expect(res.status).toBe(400);
      expect((await body(res)).error).toMatchObject({ code: "invalid_url" });
    }
    expect(preflights).toBe(0);
  });

  it("rejects oversized bodies with 413, declared or streamed", async () => {
    const h = harness();
    const big = JSON.stringify({ url: "a/b", pad: "x".repeat(MAX_BODY_BYTES) });
    expect((await handleAnalyze(post(null, undefined, big), h.deps)).status).toBe(413);
    const streamed = new Request("http://localhost/api/analyze", {
      method: "POST",
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(big));
          controller.close();
        },
      }),
      // @ts-expect-error Node's fetch requires duplex for stream bodies.
      duplex: "half",
    });
    expect((await handleAnalyze(streamed, h.deps)).status).toBe(413);
  });

  it("returns 503 when GitHub is not configured", async () => {
    const h = harness({ createGitHub: () => null });
    const res = await handleAnalyze(post({ url: "acme/widgets" }), h.deps);
    expect(res.status).toBe(503);
    expect((await body(res)).error).toMatchObject({ code: "not_configured" });
  });
});

describe("POST /api/analyze limits and reuse", () => {
  it("limits new analyses per IP per hour and returns Retry-After", async () => {
    let n = 0;
    const h = harness({
      preflight: () => {
        n++;
        return Promise.resolve({
          meta: { ...META, fullName: `acme/r${n}`, headSha: String(n % 10).repeat(40) },
          branches: [],
          branchesTotal: 1,
        });
      },
    });
    for (let i = 0; i < IP_LIMIT_PER_HOUR; i++) {
      expect((await handleAnalyze(post({ url: "acme/widgets" }), h.deps)).status).toBe(202);
    }
    const limited = await handleAnalyze(post({ url: "acme/widgets" }), h.deps);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(h.scheduled).toHaveLength(IP_LIMIT_PER_HOUR);
  });

  it("does not charge the analysis limit for reused reports or invalid repositories", async () => {
    const missing = harness({
      preflight: () => Promise.reject(new GitHubError("repo_not_found", "x")),
    });
    for (let i = 0; i < IP_LIMIT_PER_HOUR + 3; i++) {
      expect((await handleAnalyze(post({ url: "acme/widgets" }), missing.deps)).status).toBe(404);
    }
    const reuse = harness();
    const { id } = await reuse.store.createQueued(META, ENGINE_VERSION);
    const record = reuse.store.records.get(id);
    if (record) reuse.store.records.set(id, { ...record, status: "completed" });
    for (let i = 0; i < IP_LIMIT_PER_HOUR + 3; i++) {
      expect((await handleAnalyze(post({ url: "acme/widgets" }), reuse.deps)).status).toBe(200);
    }
  });

  it("caps all requests per IP, per address, and resets each hour", async () => {
    const h = harness({ preflight: () => Promise.reject(new GitHubError("repo_not_found", "x")) });
    for (let i = 0; i < IP_REQUESTS_PER_HOUR; i++) {
      expect((await handleAnalyze(post({ url: "acme/widgets" }), h.deps)).status).toBe(404);
    }
    expect((await handleAnalyze(post({ url: "acme/widgets" }), h.deps)).status).toBe(429);
    expect(
      (await handleAnalyze(post({ url: "acme/widgets" }, "198.51.100.9"), h.deps)).status,
    ).toBe(404);
    h.clock.now += 60 * 60 * 1000;
    expect((await handleAnalyze(post({ url: "acme/widgets" }), h.deps)).status).toBe(404);
  });

  it("maps GitHub errors to safe public responses", async () => {
    const cases: [GitHubError, number][] = [
      [new GitHubError("repo_private", "secret detail"), 404],
      [new GitHubError("repo_empty", "x"), 409],
      [new GitHubError("timeout", "x"), 504],
    ];
    for (const [error, status] of cases) {
      const h = harness({ preflight: () => Promise.reject(error) });
      const res = await handleAnalyze(post({ url: "acme/widgets" }), h.deps);
      expect(res.status).toBe(status);
      expect(JSON.stringify(await body(res))).not.toContain("secret detail");
    }
    const h = harness({ preflight: () => Promise.reject(new Error("token ghp_123 leaked")) });
    const res = await handleAnalyze(post({ url: "acme/widgets" }), h.deps);
    expect(res.status).toBe(500);
    expect(JSON.stringify(await body(res))).not.toContain("ghp_123");
  });

  it("queues a new analysis and schedules it after the response", async () => {
    const h = harness();
    const res = await handleAnalyze(post({ url: "https://github.com/Acme/Widgets" }), h.deps);
    expect(res.status).toBe(202);
    const { id, status } = await body(res);
    expect(status).toBe("queued");
    expect(h.jobs).toHaveLength(0);
    expect(h.scheduled).toHaveLength(1);
    await h.scheduled[0]?.();
    expect(h.jobs[0]).toMatchObject({ id, ref: { fullName: "acme/widgets" } });
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("reuses a completed report for the same HEAD and engine version", async () => {
    const h = harness();
    const { id } = await h.store.createQueued(META, ENGINE_VERSION);
    const record = h.store.records.get(id);
    if (record) h.store.records.set(id, { ...record, status: "completed" });
    const res = await handleAnalyze(post({ url: "acme/widgets" }), h.deps);
    expect(res.status).toBe(200);
    expect(await body(res)).toEqual({ id, status: "completed" });
    expect(h.scheduled).toHaveLength(0);
  });

  it("does not reuse reports for another HEAD or engine version", async () => {
    const h = harness();
    const old = await h.store.createQueued({ ...META, headSha: "b".repeat(40) }, ENGINE_VERSION);
    const other = await h.store.createQueued(META, "0.0.1");
    for (const { id } of [old, other]) {
      const r = h.store.records.get(id);
      if (r) h.store.records.set(id, { ...r, status: "completed" });
    }
    const res = await handleAnalyze(post({ url: "acme/widgets" }), h.deps);
    expect(res.status).toBe(202);
    expect((await body(res)).id).not.toBe(old.id);
  });

  it("joins a fresh in-flight run but replaces a stale one", async () => {
    const h = harness();
    const { id } = await h.store.createQueued(META, ENGINE_VERSION);
    const joined = await handleAnalyze(post({ url: "acme/widgets" }), h.deps);
    expect(joined.status).toBe(202);
    expect(await body(joined)).toEqual({ id, status: "queued" });

    h.clock.now += STALE_RUN_MS + 1;
    const fresh = await handleAnalyze(post({ url: "acme/widgets" }), h.deps);
    expect(fresh.status).toBe(202);
    expect((await body(fresh)).id).not.toBe(id);
  });

  it("refuses new work when too many analyses are running or the GitHub budget is low", async () => {
    const busy = harness();
    for (let i = 0; i < MAX_ACTIVE_ANALYSES; i++) {
      await busy.store.createQueued(
        { ...META, fullName: `acme/r${i}`, headSha: String(i).repeat(40) },
        ENGINE_VERSION,
      );
    }
    const res = await handleAnalyze(post({ url: "acme/widgets" }), busy.deps);
    expect(res.status).toBe(503);
    expect((await body(res)).error).toMatchObject({ code: "busy" });

    const low = harness({ coreRemaining: () => Promise.resolve(CORE_BUDGET_FLOOR - 1) });
    const lowRes = await handleAnalyze(post({ url: "acme/widgets" }), low.deps);
    expect(lowRes.status).toBe(503);
    expect((await body(lowRes)).error).toMatchObject({ code: "rate_limited" });

    const unknown = harness({ coreRemaining: () => Promise.reject(new Error("x")) });
    expect((await handleAnalyze(post({ url: "acme/widgets" }), unknown.deps)).status).toBe(202);
  });
});

describe("clientIp", () => {
  it("prefers platform headers, then the right-most forwarded hop", () => {
    const h = (headers: Record<string, string>) => new Request("http://x", { headers });
    // The left-most entry is client-controlled behind appending proxies; the right-most is not.
    expect(clientIp(h({ "x-forwarded-for": " 1.2.3.4 , 5.6.7.8" }))).toBe("5.6.7.8");
    expect(clientIp(h({ "x-real-ip": "9.9.9.9", "x-forwarded-for": "1.1.1.1" }))).toBe("9.9.9.9");
    expect(clientIp(h({ "x-vercel-forwarded-for": "8.8.8.8", "x-real-ip": "9.9.9.9" }))).toBe(
      "8.8.8.8",
    );
    expect(clientIp(h({}))).toBe("unknown");
  });
});

describe("GET /api/report/[id]", () => {
  it("returns 404 for malformed and unknown ids", async () => {
    const store = new InMemoryAnalysisStore();
    for (const id of ["../etc", "A".repeat(25), "short", "c".repeat(25)]) {
      expect((await handleReport(id, { store, now: () => 0 })).status).toBe(404);
    }
  });

  it("reports progress without caching, then marks dead runs failed", async () => {
    let now = Date.UTC(2025, 0, 1);
    const store = new InMemoryAnalysisStore(() => now);
    const { id } = await store.createQueued(META, ENGINE_VERSION);
    await store.setStage(id, "fetching_commits");
    const running = await handleReport(id, { store, now: () => now });
    expect(running.headers.get("cache-control")).toBe("no-store");
    expect(await running.json()).toMatchObject({
      status: "running",
      stage: "fetching_commits",
      report: null,
    });

    now += STALE_RUN_MS + 1;
    const stale = (await (await handleReport(id, { store, now: () => now })).json()) as ReportDto;
    expect(stale).toMatchObject({ status: "failed", stage: null, error: { code: "stale_run" } });
    expect((await store.get(id))?.status).toBe("failed");
  });
});

describe("end to end: POST → after() → GET", () => {
  it("serves a complete report from a real pipeline run against fake GitHub", async () => {
    const fake = fakeRepo();
    const github = githubFor(fake);
    const h = harness({
      createGitHub: () => github,
      preflight: fetchRepositoryPreflight,
    });
    h.deps.run = (client, job) =>
      runAnalysis({ store: h.store, github: client, ai: null, maxCommits: 50 }, job);

    const res = await handleAnalyze(post({ url: "github.com/acme/widgets" }), h.deps);
    expect(res.status).toBe(202);
    const { id } = await body(res);
    expect(typeof id).toBe("string");
    await Promise.all(h.scheduled.map((task) => task()));

    const report = await handleReport(String(id), { store: h.store, now: h.deps.now });
    expect(report.status).toBe(200);
    expect(report.headers.get("cache-control")).toMatch(/s-maxage/);
    expect(report.headers.get("x-robots-tag")).toBe("noindex");
    const dto = (await report.json()) as ReportDto;
    expect(dto.status).toBe("completed");
    expect(dto.repository.fullName).toBe("acme/widgets");
    expect(dto.report?.result.window.commits).toBe(16);
    expect(dto.report?.narrative.aiStatus).toBe("disabled");

    const again = await handleAnalyze(post({ url: "acme/widgets" }, "198.51.100.1"), h.deps);
    expect(again.status).toBe(200);
    expect(await body(again)).toEqual({ id, status: "completed" });
  });
});
