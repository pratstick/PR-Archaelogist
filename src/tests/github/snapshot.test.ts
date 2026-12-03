import { describe, expect, it } from "vitest";

import { createGitHubClient } from "@/lib/github/client";
import { InMemoryCommitCache } from "@/lib/github/commit-cache";
import { GitHubError, RateLimitedError } from "@/lib/github/errors";
import { fetchRepositoryPreflight } from "@/lib/github/repositories";
import { buildRepoSnapshot } from "@/lib/github/snapshot";
import type { RepoRef } from "@/lib/security/parse-repo-url";

import { FakeGitHub, fakeSha, json, type FakeCommit } from "../helpers/fake-github";

const REF: RepoRef = { owner: "acme", repo: "widgets", fullName: "acme/widgets" };

/** REST commit-detail calls (Octokit appends ?per_page=300). */
const isCommitDetail = (path: string) => /\/commits\/[0-9a-f]{40}(\?|$)/.test(path);

function client(fake: FakeGitHub) {
  return createGitHubClient({ token: "test", fetch: fake.fetch, retryDelayMs: 0, timeoutMs: 1000 });
}

const SHA = { a: fakeSha(0xa1), b: fakeSha(0xb2), c: fakeSha(0xc3), d: fakeSha(0xd4) };

function sampleRepo(): FakeGitHub {
  const commits: FakeCommit[] = [
    {
      sha: SHA.a,
      message: "Initial commit",
      authoredAt: "2024-01-06T23:30:00-08:00",
      files: [
        { filename: "package.json", status: "added", additions: 10 },
        { filename: "src/index.ts", status: "added", additions: 50 },
        { filename: "README.md", status: "added", additions: 5 },
      ],
    },
    {
      sha: SHA.b,
      message: "fix",
      authoredAt: "2024-01-07T10:00:00+05:30",
      login: null,
      authorName: "Anonymous Dev",
      files: [
        { filename: "src/index.ts", additions: 3, deletions: 1 },
        { filename: "package.json", additions: 1, deletions: 1 },
      ],
    },
    {
      sha: SHA.c,
      message: "Move core into lib",
      authoredAt: "2024-01-08T09:00:00Z",
      files: [
        {
          filename: "src/lib/core.ts",
          status: "renamed",
          previous_filename: "src/index.ts",
          additions: 2,
        },
        { filename: "old.txt", status: "removed", deletions: 4 },
      ],
    },
    {
      sha: SHA.d,
      message: "final2",
      authoredAt: "2024-01-09T12:00:00Z",
      files: [{ filename: "src/lib/core.ts", additions: 5, deletions: 2 }],
    },
  ];
  return new FakeGitHub({
    commits,
    tree: ["README.md", "package.json", "src/lib/core.ts", "dist/bundle.js"],
    readme: "# Widgets\nProduction-ready widgets.",
    contents: {
      [`${SHA.a}:package.json`]: JSON.stringify({ dependencies: { react: "^18.0.0" } }),
      [`${SHA.b}:package.json`]: JSON.stringify({
        dependencies: { react: "^18.2.0" },
        devDependencies: { vitest: "^1.0.0" },
      }),
      [`${SHA.d}:src/lib/core.ts`]: "// TODO: tidy\n// FIXME later\nconst x = 1; // HACK\n",
    },
    branches: [{ name: "experiment", committedDate: "2023-06-01T00:00:00Z" }],
  });
}

describe("buildRepoSnapshot", () => {
  it("builds a chronological, normalized snapshot", async () => {
    const fake = sampleRepo();
    const snapshot = await buildRepoSnapshot(client(fake), REF, { maxCommits: 150 });

    expect(snapshot.repo).toMatchObject({
      owner: "acme",
      name: "widgets",
      fullName: "acme/widgets",
      defaultBranch: "main",
      headSha: SHA.d,
      stars: 42,
      license: "MIT",
      primaryLanguage: "TypeScript",
    });
    expect(snapshot.commits.map((c) => c.sha)).toEqual([SHA.a, SHA.b, SHA.c, SHA.d]);

    const [first, second, third] = snapshot.commits;
    expect(first.authoredAt).toBe("2024-01-06T23:30:00-08:00"); // original offset preserved
    expect(first.parents).toEqual([]);
    expect(second.parents).toEqual([SHA.a]);
    expect(second.authorLogin).toBeNull();
    expect(second.authorName).toBe("Anonymous Dev");
    expect(third.files).toContainEqual({
      path: "src/lib/core.ts",
      previousPath: "src/index.ts",
      status: "renamed",
      additions: 2,
      deletions: 0,
    });
    expect(third.changedFiles).toBe(2);
    expect(third.filesTruncated).toBe(false);

    expect(snapshot.tree).toEqual([
      "README.md",
      "dist/bundle.js",
      "package.json",
      "src/lib/core.ts",
    ]);
    expect(snapshot.readme).toContain("Production-ready");
    expect(snapshot.branches).toEqual([
      { name: "experiment", lastCommitAt: "2023-06-01T00:00:00Z", isDefault: false },
      { name: "main", lastCommitAt: expect.any(String), isDefault: true },
    ]);

    expect(snapshot.manifests).toEqual([
      expect.objectContaining({
        path: "package.json",
        sha: SHA.a,
        ecosystem: "npm",
        deleted: false,
        deps: { react: "^18.0.0" },
      }),
      expect.objectContaining({ sha: SHA.b, deps: { react: "^18.2.0", vitest: "^1.0.0" } }),
    ]);
    expect(snapshot.todoScan).toEqual([{ path: "src/lib/core.ts", count: 3 }]);
    expect(snapshot.window).toEqual({
      requested: 150,
      fetched: 4,
      hasOlderHistory: false,
      truncated: false,
      notes: [],
    });
  });

  it("is JSON round-trippable (usable as a fixture)", async () => {
    const snapshot = await buildRepoSnapshot(client(sampleRepo()), REF, { maxCommits: 10 });
    expect(JSON.parse(JSON.stringify(snapshot))).toEqual(snapshot);
  });

  it("paginates history and bounds the window", async () => {
    const commits: FakeCommit[] = Array.from({ length: 250 }, (_, i) => ({
      sha: fakeSha(1000 + i),
      message: `commit ${i}`,
      authoredAt: new Date(Date.UTC(2024, 0, 1) + i * 3_600_000).toISOString(),
      files: [{ filename: `src/f${i % 7}.ts`, additions: 1 }],
    }));
    const fake = new FakeGitHub({ commits, tree: [] });
    const snapshot = await buildRepoSnapshot(client(fake), REF, { maxCommits: 150 });

    expect(snapshot.commits).toHaveLength(150);
    expect(snapshot.commits[149].sha).toBe(commits[249].sha);
    expect(snapshot.commits[0].sha).toBe(commits[100].sha);
    expect(snapshot.window.hasOlderHistory).toBe(true);
    expect(fake.count((c) => c.query === "History")).toBe(3); // 50-commit pages
    expect(fake.count((c) => isCommitDetail(c.path))).toBe(150);
  });

  it("uses the commit cache to skip REST calls on re-analysis", async () => {
    const cache = new InMemoryCommitCache();
    const firstRun = sampleRepo();
    await buildRepoSnapshot(client(firstRun), REF, { maxCommits: 10, cache });
    expect(firstRun.count((c) => isCommitDetail(c.path))).toBe(4);

    const secondRun = sampleRepo();
    const snapshot = await buildRepoSnapshot(client(secondRun), REF, { maxCommits: 10, cache });
    expect(secondRun.count((c) => isCommitDetail(c.path))).toBe(0);
    expect(snapshot.commits).toHaveLength(4);
  });

  it("survives a failing cache", async () => {
    const cache = {
      getMany: async () => {
        throw new Error("db down");
      },
      putMany: async () => {
        throw new Error("db down");
      },
    };
    const snapshot = await buildRepoSnapshot(client(sampleRepo()), REF, { maxCommits: 10, cache });
    expect(snapshot.commits).toHaveLength(4);
    expect(snapshot.window.notes[0]).toMatch(/cache unavailable/i);
  });

  it("reuses a preflight result instead of re-fetching metadata", async () => {
    const fake = sampleRepo();
    const c = client(fake);
    const preflight = await fetchRepositoryPreflight(c, REF);
    await buildRepoSnapshot(c, REF, { maxCommits: 10, preflight });
    expect(fake.count((call) => call.query === "RepoMeta")).toBe(1);
  });

  it("keeps the newest contiguous commits when the time budget runs out", async () => {
    const commits: FakeCommit[] = Array.from({ length: 20 }, (_, i) => ({
      sha: fakeSha(5000 + i),
      message: `c${i}`,
      authoredAt: new Date(Date.UTC(2024, 0, 1) + i * 60_000).toISOString(),
      files: [{ filename: "a.ts", additions: 1 }],
    }));
    const fake = new FakeGitHub({ commits, tree: ["a.ts"] });
    let clock = 0;
    let detailCalls = 0;
    fake.override((call) => {
      if (isCommitDetail(call.path) && ++detailCalls >= 5) clock = 1_000;
      return undefined;
    });

    const snapshot = await buildRepoSnapshot(client(fake), REF, {
      maxCommits: 20,
      budgetMs: 500,
      concurrency: 1,
      now: () => clock,
    });

    expect(snapshot.commits).toHaveLength(5);
    expect(snapshot.commits.map((c) => c.sha)).toEqual(commits.slice(15).map((c) => c.sha));
    expect(snapshot.window.truncated).toBe(true);
    expect(snapshot.window.hasOlderHistory).toBe(true);
    expect(snapshot.tree).toEqual([]);
    expect(snapshot.window.notes.join(" ")).toMatch(/latest 5 of 20/);
  });

  it("flags commits whose file list GitHub truncated", async () => {
    const files = Array.from({ length: 300 }, (_, i) => ({
      filename: `gen/f${i}.ts`,
      additions: 1,
    }));
    const fake = new FakeGitHub({
      commits: [{ sha: fakeSha(9), message: "huge", authoredAt: "2024-01-01T00:00:00Z", files }],
      tree: [],
    });
    const snapshot = await buildRepoSnapshot(client(fake), REF, { maxCommits: 5 });
    expect(snapshot.commits[0].files).toHaveLength(300);
    expect(snapshot.commits[0].filesTruncated).toBe(true);
  });

  it("records deleted manifests without fetching them and caps manifest fetches", async () => {
    const commits: FakeCommit[] = Array.from({ length: 6 }, (_, i) => ({
      sha: fakeSha(700 + i),
      message: `deps ${i}`,
      authoredAt: new Date(Date.UTC(2024, 0, 1 + i)).toISOString(),
      files: [
        {
          filename: "requirements.txt",
          status: i === 5 ? ("removed" as const) : ("modified" as const),
        },
      ],
    }));
    const contents = Object.fromEntries(
      commits.map((c, i) => [`${c.sha}:requirements.txt`, `requests==2.${i}.0\n`]),
    );
    const fake = new FakeGitHub({ commits, tree: [], contents });
    const snapshot = await buildRepoSnapshot(client(fake), REF, {
      maxCommits: 10,
      maxManifestFetches: 2,
    });

    expect(snapshot.manifests.map((m) => [m.sha, m.deleted, m.deps])).toEqual([
      [commits[3].sha, false, { requests: "==2.3.0" }],
      [commits[4].sha, false, { requests: "==2.4.0" }],
      [commits[5].sha, true, {}],
    ]);
    expect(fake.count((c) => c.path.includes("/contents/requirements.txt"))).toBe(2);
  });

  it("handles a missing README and a truncated tree", async () => {
    const fake = new FakeGitHub({
      commits: [{ sha: fakeSha(1), message: "x", authoredAt: "2024-01-01T00:00:00Z", files: [] }],
      tree: ["a"],
      treeTruncated: true,
      readme: null,
    });
    const snapshot = await buildRepoSnapshot(client(fake), REF, { maxCommits: 5 });
    expect(snapshot.readme).toBeNull();
    expect(snapshot.treeTruncated).toBe(true);
    expect(snapshot.window.notes.join(" ")).toMatch(/truncated the file tree/);
  });
});

describe("repository failure modes", () => {
  const oneCommit: FakeCommit[] = [
    { sha: fakeSha(1), message: "x", authoredAt: "2024-01-01T00:00:00Z", files: [] },
  ];

  async function expectCode(fake: FakeGitHub, code: string) {
    const error = await buildRepoSnapshot(client(fake), REF, { maxCommits: 5 }).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(GitHubError);
    expect((error as GitHubError).code).toBe(code);
    return error as GitHubError;
  }

  it("rejects missing repositories", () =>
    expectCode(new FakeGitHub({ missing: true }), "repo_not_found"));

  it("rejects private repositories", () =>
    expectCode(new FakeGitHub({ isPrivate: true, commits: oneCommit }), "repo_private"));

  it("rejects empty repositories", () => expectCode(new FakeGitHub({ commits: [] }), "repo_empty"));

  it("maps primary rate limits on REST to RateLimitedError with reset time", async () => {
    const fake = new FakeGitHub({ commits: oneCommit }).override((call) =>
      call.path.includes("/commits/")
        ? json(
            403,
            { message: "API rate limit exceeded" },
            {
              "x-ratelimit-remaining": "0",
              "x-ratelimit-reset": "1893456000",
            },
          )
        : undefined,
    );
    const error = await expectCode(fake, "rate_limited");
    expect(error).toBeInstanceOf(RateLimitedError);
    expect((error as RateLimitedError).resetAt).toBe("2030-01-01T00:00:00.000Z");
  });

  it("maps GraphQL rate limiting", async () => {
    const fake = new FakeGitHub({ commits: oneCommit }).override((call) =>
      call.query === "RepoMeta"
        ? json(200, { data: null, errors: [{ type: "RATE_LIMITED", message: "rate limited" }] })
        : undefined,
    );
    await expectCode(fake, "rate_limited");
  });

  it("maps blocked repositories (451)", async () => {
    const fake = new FakeGitHub({ commits: oneCommit }).override((call) =>
      isCommitDetail(call.path) ? json(451, { message: "Repository access blocked" }) : undefined,
    );
    await expectCode(fake, "repo_unavailable");
  });

  it("maps a rejected token", async () => {
    const fake = new FakeGitHub({ commits: oneCommit }).override(() =>
      json(401, { message: "Bad credentials" }),
    );
    await expectCode(fake, "auth_failed");
  });

  it("rejects malformed GraphQL payloads", async () => {
    const fake = new FakeGitHub({ commits: oneCommit }).override((call) =>
      call.query === "RepoMeta" ? json(200, { data: { repository: { name: 5 } } }) : undefined,
    );
    await expectCode(fake, "github_unavailable");
  });

  it("retries a transient 502 once and succeeds", async () => {
    let failures = 0;
    const fake = new FakeGitHub({ commits: oneCommit, tree: [] }).override((call) =>
      call.path.includes("/git/trees/") && failures++ === 0
        ? json(502, { message: "Bad Gateway" })
        : undefined,
    );
    const snapshot = await buildRepoSnapshot(client(fake), REF, { maxCommits: 5 });
    expect(snapshot.commits).toHaveLength(1);
    expect(fake.count((c) => c.path.includes("/git/trees/"))).toBe(2);
  });

  it("gives up after persistent 5xx errors on required data", async () => {
    const fake = new FakeGitHub({ commits: oneCommit }).override((call) =>
      call.query === "History" ? json(503, { message: "Unavailable" }) : undefined,
    );
    await expectCode(fake, "github_unavailable");
  });

  it("retries a GraphQL history timeout once with a smaller page", async () => {
    let timedOut = false;
    const firsts: number[] = [];
    const fake = new FakeGitHub({ commits: oneCommit, tree: [] }).override((call) => {
      if (call.query !== "History") return undefined;
      if (!timedOut) {
        timedOut = true;
        return json(200, {
          data: null,
          errors: [
            {
              message:
                "Something went wrong while executing your query. This may be the result of a timeout",
            },
          ],
        });
      }
      return undefined;
    });
    const original = fake.fetch;
    const snapshot = await buildRepoSnapshot(
      client(
        Object.assign(fake, {
          fetch: (async (input, init) => {
            if (typeof init?.body === "string" && init.body.includes("History")) {
              firsts.push(
                (JSON.parse(init.body) as { variables: { first: number } }).variables.first,
              );
            }
            return original(input, init);
          }) as typeof fake.fetch,
        }),
      ),
      REF,
      { maxCommits: 150 },
    );
    expect(snapshot.commits).toHaveLength(1);
    expect(firsts).toEqual([50, 20]);
  });
});

describe("partial results", () => {
  const commits: FakeCommit[] = Array.from({ length: 12 }, (_, i) => ({
    sha: fakeSha(0x9000 + i),
    message: `c${i}`,
    authoredAt: new Date(Date.UTC(2024, 0, 1) + i * 60_000).toISOString(),
    files: [{ filename: "src/a.ts", additions: 1 }],
  }));

  it("keeps the newest commits fetched before a mid-run rate limit and skips optional data", async () => {
    let detailCalls = 0;
    const fake = new FakeGitHub({ commits, tree: ["src/a.ts"], readme: "# hi" }).override((call) =>
      isCommitDetail(call.path) && ++detailCalls === 5
        ? json(403, { message: "API rate limit exceeded" }, { "x-ratelimit-remaining": "0" })
        : undefined,
    );
    const snapshot = await buildRepoSnapshot(client(fake), REF, { maxCommits: 12, concurrency: 1 });

    expect(snapshot.commits.map((c) => c.sha)).toEqual(commits.slice(8).map((c) => c.sha));
    expect(snapshot.window.truncated).toBe(true);
    expect(snapshot.window.notes.join(" ")).toMatch(
      /rate limit reached: analyzed the latest 4 of 12/,
    );
    // No further REST calls after the limit: tree, README and TODO scans are skipped.
    expect(detailCalls).toBe(5);
    expect(fake.count((c) => c.path.includes("/git/trees/") || c.path.endsWith("/readme"))).toBe(0);
    expect(snapshot.tree).toEqual([]);
    expect(snapshot.readme).toBeNull();
  });

  it("treats tree, README and content failures as optional", async () => {
    const fake = new FakeGitHub({ commits, tree: ["src/a.ts"], readme: "# hi" }).override((call) =>
      call.path.includes("/git/trees/") ? json(503, { message: "Unavailable" }) : undefined,
    );
    const snapshot = await buildRepoSnapshot(client(fake), REF, { maxCommits: 12 });
    expect(snapshot.commits).toHaveLength(12);
    expect(snapshot.tree).toEqual([]);
    expect(snapshot.readme).toBe("# hi");
    expect(snapshot.window.notes.join(" ")).toMatch(/Could not read the file tree/);
  });

  it("still fails fast when the token is rejected mid-run", async () => {
    let detailCalls = 0;
    const fake = new FakeGitHub({ commits, tree: [] }).override((call) =>
      isCommitDetail(call.path) && ++detailCalls === 3
        ? json(401, { message: "Bad credentials" })
        : undefined,
    );
    const error = await buildRepoSnapshot(client(fake), REF, {
      maxCommits: 12,
      concurrency: 1,
    }).catch((e: unknown) => e);
    expect((error as GitHubError).code).toBe("auth_failed");
  });

  it("skips oversized files in the TODO scan using tree sizes", async () => {
    const fake = new FakeGitHub({ commits, tree: ["src/a.ts"] });
    fake.override((call) =>
      call.path.includes("/git/trees/")
        ? json(200, {
            truncated: false,
            tree: [{ path: "src/a.ts", type: "blob", size: 5_000_000 }],
          })
        : undefined,
    );
    const snapshot = await buildRepoSnapshot(client(fake), REF, { maxCommits: 12 });
    expect(snapshot.todoScan).toEqual([]);
    expect(fake.count((c) => c.path.includes("/contents/"))).toBe(0);
  });

  it("clamps maxCommits to the 200 limit and sane defaults", async () => {
    const { clampMaxCommits } = await import("@/lib/github/snapshot");
    expect(clampMaxCommits(10_000)).toBe(200);
    expect(clampMaxCommits(0)).toBe(150);
    expect(clampMaxCommits(Number.NaN)).toBe(150);
    expect(clampMaxCommits(12.9)).toBe(12);
  });
});
