import type { FetchLike } from "@/lib/github/client";

/**
 * In-memory GitHub API for tests. It serves the GraphQL queries and REST endpoints that
 * lib/github uses, so tests run real Octokit request/error handling without the network.
 */

export interface FakeFile {
  filename: string;
  status?: "added" | "modified" | "removed" | "renamed";
  previous_filename?: string;
  additions?: number;
  deletions?: number;
}

export interface FakeCommit {
  sha: string;
  message: string;
  authorName?: string;
  login?: string | null;
  /** Author date with original offset. */
  authoredAt: string;
  committedAt?: string;
  parents?: string[];
  files: FakeFile[];
}

export interface FakeRepoOptions {
  owner?: string;
  name?: string;
  isPrivate?: boolean;
  isEmpty?: boolean;
  missing?: boolean;
  /** Chronological: oldest first. */
  commits?: FakeCommit[];
  tree?: string[];
  treeTruncated?: boolean;
  readme?: string | null;
  /** Keyed by `${sha}:${path}`. */
  contents?: Record<string, string>;
  branches?: { name: string; committedDate: string }[];
}

export interface RecordedCall {
  method: string;
  path: string;
  query?: string;
}

type Override = (call: RecordedCall) => Response | undefined | Promise<Response | undefined>;

const RATE_HEADERS = {
  "x-ratelimit-limit": "5000",
  "x-ratelimit-remaining": "4999",
  "x-ratelimit-reset": "1893456000",
};

export function json(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...RATE_HEADERS, ...headers },
  });
}

function text(status: number, body: string): Response {
  return new Response(body, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8", ...RATE_HEADERS },
  });
}

export class FakeGitHub {
  readonly calls: RecordedCall[] = [];
  private readonly overrides: Override[] = [];
  readonly owner: string;
  readonly name: string;

  constructor(private readonly repo: FakeRepoOptions = {}) {
    this.owner = repo.owner ?? "acme";
    this.name = repo.name ?? "widgets";
  }

  /** Intercept requests; return a Response to short-circuit, undefined to fall through. */
  override(fn: Override): this {
    this.overrides.push(fn);
    return this;
  }

  count(predicate: (call: RecordedCall) => boolean): number {
    return this.calls.filter(predicate).length;
  }

  get commitsChronological(): FakeCommit[] {
    return this.repo.commits ?? [];
  }

  readonly fetch: FetchLike = async (input, init) => {
    const url = new URL(
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
    );
    const method = (init?.method ?? "GET").toUpperCase();
    let query: string | undefined;
    let variables: Record<string, unknown> = {};
    if (url.pathname === "/graphql" && typeof init?.body === "string") {
      const body = JSON.parse(init.body) as { query: string; variables?: Record<string, unknown> };
      query = /query\s+(\w+)/.exec(body.query)?.[1];
      variables = { ...body.variables };
    }
    const call: RecordedCall = { method, path: url.pathname + url.search, query };
    this.calls.push(call);

    for (const override of this.overrides) {
      const response = await override(call);
      if (response) return response;
    }

    if (url.pathname === "/graphql") return this.graphql(query, variables);
    return this.rest(url);
  };

  private graphql(query: string | undefined, variables: Record<string, unknown>): Response {
    if (this.repo.missing) {
      return json(200, {
        data: { repository: null },
        errors: [{ type: "NOT_FOUND", message: "Could not resolve to a Repository" }],
      });
    }
    const commits = this.commitsChronological;
    const head = commits[commits.length - 1];

    if (query === "RepoMeta") {
      return json(200, {
        data: {
          repository: {
            name: this.name,
            owner: { login: this.owner },
            url: `https://github.com/${this.owner}/${this.name}`,
            description: "Fake repository",
            isPrivate: this.repo.isPrivate ?? false,
            isFork: false,
            isArchived: false,
            isEmpty: this.repo.isEmpty ?? commits.length === 0,
            diskUsage: 1234,
            stargazerCount: 42,
            forkCount: 7,
            createdAt: "2023-01-01T00:00:00Z",
            pushedAt: "2024-06-01T00:00:00Z",
            primaryLanguage: { name: "TypeScript" },
            licenseInfo: { spdxId: "MIT" },
            defaultBranchRef: head ? { name: "main", target: { oid: head.sha } } : null,
            refs: {
              totalCount: 1 + (this.repo.branches?.length ?? 0),
              nodes: [
                { name: "main", target: { committedDate: head?.committedAt ?? head?.authoredAt } },
                ...(this.repo.branches ?? []).map((b) => ({
                  name: b.name,
                  target: { committedDate: b.committedDate },
                })),
              ],
            },
          },
        },
      });
    }

    if (query === "History") {
      const newestFirst = [...commits].reverse();
      const start = variables.oid ? newestFirst.findIndex((c) => c.sha === variables.oid) : 0;
      const offset = (start < 0 ? 0 : start) + (variables.after ? Number(variables.after) : 0);
      const first = Number(variables.first);
      const page = newestFirst.slice(offset, offset + first);
      const end = offset + page.length;
      return json(200, {
        data: {
          repository: {
            object: {
              history: {
                pageInfo: {
                  hasNextPage: end < newestFirst.length,
                  endCursor: String(end - (start < 0 ? 0 : start)),
                },
                nodes: page.map((c, i) => {
                  const files = c.files;
                  const index = newestFirst.indexOf(c);
                  const parent = newestFirst[index + 1];
                  return {
                    oid: c.sha,
                    message: c.message,
                    committedDate: c.committedAt ?? new Date(c.authoredAt).toISOString(),
                    additions: files.reduce((s, f) => s + (f.additions ?? 0), 0),
                    deletions: files.reduce((s, f) => s + (f.deletions ?? 0), 0),
                    changedFilesIfAvailable: files.length,
                    author: {
                      name: c.authorName ?? "Ada",
                      date: c.authoredAt,
                      user: c.login === null ? null : { login: c.login ?? "ada" },
                    },
                    parents: {
                      nodes: (c.parents ?? (parent ? [parent.sha] : [])).map((oid) => ({ oid })),
                    },
                    _i: i,
                  };
                }),
              },
            },
          },
        },
      });
    }
    return json(200, { errors: [{ message: `unknown query ${query}` }] });
  }

  private rest(url: URL): Response {
    const prefix = `/repos/${this.owner}/${this.name}/`;
    if (!url.pathname.startsWith(prefix)) return json(404, { message: "Not Found" });
    const rest = url.pathname.slice(prefix.length);

    const commitMatch = /^commits\/([0-9a-f]+)$/.exec(rest);
    if (commitMatch) {
      const commit = this.commitsChronological.find((c) => c.sha === commitMatch[1]);
      if (!commit) return json(422, { message: "No commit found" });
      return json(200, {
        sha: commit.sha,
        files: commit.files.map((f) => ({
          filename: f.filename,
          status: f.status ?? "modified",
          additions: f.additions ?? 0,
          deletions: f.deletions ?? 0,
          changes: (f.additions ?? 0) + (f.deletions ?? 0),
          ...(f.previous_filename ? { previous_filename: f.previous_filename } : {}),
        })),
      });
    }

    if (/^git\/trees\/[0-9a-f]+$/.test(rest)) {
      return json(200, {
        sha: "tree",
        truncated: this.repo.treeTruncated ?? false,
        tree: [
          ...(this.repo.tree ?? []).map((path) => ({ path, type: "blob" })),
          { path: "src", type: "tree" },
        ],
      });
    }

    if (rest === "readme") {
      return this.repo.readme == null
        ? json(404, { message: "Not Found" })
        : text(200, this.repo.readme);
    }

    if (rest.startsWith("contents/")) {
      const path = decodeURIComponent(rest.slice("contents/".length));
      const key = `${url.searchParams.get("ref")}:${path}`;
      const content = this.repo.contents?.[key];
      return content === undefined ? json(404, { message: "Not Found" }) : text(200, content);
    }

    return json(404, { message: "Not Found" });
  }
}

let shaCounter = 0;
/** Deterministic 40-char hex SHA for fixtures. */
export function fakeSha(seed?: number): string {
  const n = seed ?? ++shaCounter;
  return n.toString(16).padStart(40, "0");
}
