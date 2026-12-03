import { describe, expect, it } from "vitest";

import { createGitHubFetch, RateBudget, type FetchLike } from "@/lib/github/client";
import { GitHubError } from "@/lib/github/errors";

function respond(status: number, headers: Record<string, string> = {}) {
  return new Response("{}", {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

describe("createGitHubFetch", () => {
  it("times out hung requests with a typed error", async () => {
    const hang: FetchLike = (_input, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      });
    const fetch = createGitHubFetch(hang, new RateBudget(), { timeoutMs: 20, retries: 0 });
    const error = await fetch("https://api.github.com/repos/a/b").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(GitHubError);
    expect((error as GitHubError).code).toBe("timeout");
  });

  it("retries GETs on 503 and returns the eventual response", async () => {
    const statuses = [503, 200];
    let calls = 0;
    const base: FetchLike = async () => respond(statuses[calls++]);
    const fetch = createGitHubFetch(base, new RateBudget(), { retries: 1, retryDelayMs: 0 });
    const response = await fetch("https://api.github.com/x");
    expect(response.status).toBe(200);
    expect(calls).toBe(2);
  });

  it("returns the last 5xx response once retries are exhausted", async () => {
    let calls = 0;
    const base: FetchLike = async () => {
      calls++;
      return respond(502);
    };
    const fetch = createGitHubFetch(base, new RateBudget(), { retries: 2, retryDelayMs: 0 });
    expect((await fetch("https://api.github.com/x")).status).toBe(502);
    expect(calls).toBe(3);
  });

  it("does not retry non-idempotent requests", async () => {
    let calls = 0;
    const base: FetchLike = async () => {
      calls++;
      return respond(503);
    };
    const fetch = createGitHubFetch(base, new RateBudget(), { retries: 2, retryDelayMs: 0 });
    await fetch("https://api.github.com/repos/a/b/issues", { method: "POST", body: "{}" });
    expect(calls).toBe(1);
  });

  it("retries GraphQL queries but not mutations", async () => {
    let calls = 0;
    const base: FetchLike = async () => {
      calls++;
      return respond(503);
    };
    const fetch = createGitHubFetch(base, new RateBudget(), { retries: 1, retryDelayMs: 0 });
    await fetch("https://api.github.com/graphql", {
      method: "POST",
      body: '{"query":"query X { a }"}',
    });
    expect(calls).toBe(2);
    calls = 0;
    await fetch("https://api.github.com/graphql", {
      method: "POST",
      body: '{"query":"mutation X { a }"}',
    });
    expect(calls).toBe(1);
  });

  it("wraps persistent network errors", async () => {
    let calls = 0;
    const base: FetchLike = async () => {
      calls++;
      throw new TypeError("fetch failed");
    };
    const fetch = createGitHubFetch(base, new RateBudget(), { retries: 1, retryDelayMs: 0 });
    const error = await fetch("https://api.github.com/x").catch((e: unknown) => e);
    expect((error as GitHubError).code).toBe("github_unavailable");
    expect(calls).toBe(2);
  });

  it("records rate limit headers per resource", async () => {
    const budget = new RateBudget();
    const base: FetchLike = async (input) =>
      respond(200, {
        "x-ratelimit-limit": "5000",
        "x-ratelimit-remaining": String(input).includes("graphql") ? "4000" : "4990",
        "x-ratelimit-reset": "1893456000",
        "x-ratelimit-resource": String(input).includes("graphql") ? "graphql" : "core",
      });
    const fetch = createGitHubFetch(base, budget);
    await fetch("https://api.github.com/repos/a/b");
    await fetch("https://api.github.com/graphql", {
      method: "POST",
      body: '{"query":"query Q { a }"}',
    });
    expect(budget.get("core")).toEqual({
      remaining: 4990,
      limit: 5000,
      resetAt: "2030-01-01T00:00:00.000Z",
    });
    expect(budget.get("graphql")?.remaining).toBe(4000);
  });

  it("ignores responses without rate limit headers", async () => {
    const budget = new RateBudget();
    const fetch = createGitHubFetch(async () => respond(200), budget);
    await fetch("https://api.github.com/x");
    expect(budget.get("core")).toBeUndefined();
  });
});
