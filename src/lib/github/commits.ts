import { z } from "zod";

import { truncateText } from "@/lib/async";
import type { RepoRef } from "@/lib/security/parse-repo-url";
import type { CommitFile, FileStatus } from "@/types/github";

import type { GitHubClient } from "./client";
import { GitHubError, isGraphqlTimeout, translateGitHubError, withResetFallback } from "./errors";

/** Max commit message length in UTF-16 units (≈4 KB for ASCII). */
export const MAX_MESSAGE_LENGTH = 4096;
const MAX_AUTHOR_NAME_LENGTH = 200;
/** GitHub's REST commit endpoint returns at most 300 files per page; we read one page. */
export const MAX_FILES_PER_COMMIT = 300;
/** Smaller pages avoid GitHub's GraphQL timeouts on additions/deletions for large repos. */
const HISTORY_PAGE_SIZE = 50;
const HISTORY_RETRY_PAGE_SIZE = 20;

const HISTORY_QUERY = /* GraphQL */ `
  query History($owner: String!, $name: String!, $oid: GitObjectID!, $first: Int!, $after: String) {
    repository(owner: $owner, name: $name) {
      object(oid: $oid) {
        ... on Commit {
          history(first: $first, after: $after) {
            pageInfo {
              hasNextPage
              endCursor
            }
            nodes {
              oid
              message
              committedDate
              additions
              deletions
              changedFilesIfAvailable
              author {
                name
                date
                user {
                  login
                }
              }
              parents(first: 10) {
                nodes {
                  oid
                }
              }
            }
          }
        }
      }
    }
  }
`;

const isoDate = z.iso.datetime({ offset: true });

const historyNodeSchema = z.object({
  oid: z.string(),
  message: z.string(),
  committedDate: isoDate,
  additions: z.number(),
  deletions: z.number(),
  changedFilesIfAvailable: z.number().nullable(),
  author: z
    .object({
      name: z.string().nullable(),
      // GitTimestamp keeps the author's original offset; tolerate junk by falling back.
      date: z.string().nullable(),
      user: z.object({ login: z.string() }).nullable(),
    })
    .nullable(),
  parents: z.object({ nodes: z.array(z.object({ oid: z.string() })) }),
});

const historyResponseSchema = z.object({
  repository: z
    .object({
      object: z
        .object({
          history: z
            .object({
              pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
              nodes: z.array(historyNodeSchema),
            })
            .optional(),
        })
        .nullable(),
    })
    .nullable(),
});

/** Commit metadata from GraphQL; files come separately from REST. */
export interface HistoryEntry {
  sha: string;
  parents: string[];
  message: string;
  authorName: string;
  authorLogin: string | null;
  authoredAt: string;
  committedAt: string;
  additions: number;
  deletions: number;
  changedFiles: number | null;
}

export interface HistoryResult {
  /** Newest first, starting at `headSha`; unique by SHA. */
  entries: HistoryEntry[];
  hasOlderHistory: boolean;
}

type HistoryPage = NonNullable<
  NonNullable<NonNullable<z.infer<typeof historyResponseSchema>["repository"]>["object"]>["history"]
>;

async function fetchHistoryPage(
  client: GitHubClient,
  ref: RepoRef,
  headSha: string,
  first: number,
  after: string | null,
): Promise<HistoryPage> {
  const request = (size: number) =>
    client.octokit.graphql(HISTORY_QUERY, {
      owner: ref.owner,
      name: ref.repo,
      oid: headSha,
      first: size,
      after,
    });

  let raw: unknown;
  try {
    raw = await request(first);
  } catch (error) {
    if (!isGraphqlTimeout(error)) throw translateHistoryError(client, error);
    try {
      // GitHub timed out computing diff stats; one retry with a smaller page.
      raw = await request(Math.min(first, HISTORY_RETRY_PAGE_SIZE));
    } catch (retryError) {
      throw translateHistoryError(client, retryError);
    }
  }

  const parsed = historyResponseSchema.safeParse(raw);
  const history = parsed.success ? parsed.data.repository?.object?.history : undefined;
  if (!history) {
    throw new GitHubError("github_unavailable", "Unexpected commit history response shape", {
      cause: parsed.success ? undefined : parsed.error,
    });
  }
  return history;
}

function translateHistoryError(client: GitHubClient, error: unknown): GitHubError {
  return withResetFallback(
    translateGitHubError(error, "commits"),
    client.budget.get("graphql")?.resetAt,
  );
}

function authoredDate(date: string | null, fallback: string): string {
  return date !== null && isoDate.safeParse(date).success ? date : fallback;
}

/**
 * Walks GitHub's default history ordering from `headSha`, at most `max` commits.
 * GraphQL preserves each author's original UTC offset.
 */
export async function fetchCommitHistory(
  client: GitHubClient,
  ref: RepoRef,
  headSha: string,
  max: number,
): Promise<HistoryResult> {
  const entries: HistoryEntry[] = [];
  const seen = new Set<string>();
  let after: string | null = null;
  let hasNextPage = true;

  while (entries.length < max && hasNextPage) {
    const history = await fetchHistoryPage(
      client,
      ref,
      headSha,
      Math.min(HISTORY_PAGE_SIZE, max - entries.length),
      after,
    );

    for (const node of history.nodes) {
      if (seen.has(node.oid) || entries.length >= max) continue;
      seen.add(node.oid);
      entries.push({
        sha: node.oid,
        parents: node.parents.nodes.map((p) => p.oid),
        message: truncateText(node.message, MAX_MESSAGE_LENGTH),
        authorName:
          truncateText(node.author?.name?.trim() ?? "", MAX_AUTHOR_NAME_LENGTH) || "unknown",
        authorLogin: node.author?.user?.login ?? null,
        authoredAt: authoredDate(node.author?.date ?? null, node.committedDate),
        committedAt: node.committedDate,
        additions: node.additions,
        deletions: node.deletions,
        changedFiles: node.changedFilesIfAvailable,
      });
    }

    hasNextPage = history.pageInfo.hasNextPage;
    const nextCursor = history.pageInfo.endCursor;
    // Guard against servers that report more pages without advancing the cursor.
    if (history.nodes.length === 0 || nextCursor === null || nextCursor === after) break;
    after = nextCursor;
  }

  return { entries, hasOlderHistory: hasNextPage };
}

const KNOWN_STATUSES = new Set<FileStatus>([
  "added",
  "modified",
  "removed",
  "renamed",
  "copied",
  "changed",
  "unchanged",
]);

const restFileSchema = z.object({
  filename: z.string(),
  previous_filename: z.string().optional(),
  status: z.string(),
  additions: z.number(),
  deletions: z.number(),
});

const restCommitSchema = z.object({
  files: z.array(restFileSchema).optional(),
});

export interface CommitFilesResult {
  files: CommitFile[];
  filesTruncated: boolean;
}

/** One REST call per commit: the changed-file list with per-file line counts. */
export async function fetchCommitFiles(
  client: GitHubClient,
  ref: RepoRef,
  sha: string,
): Promise<CommitFilesResult> {
  let data: unknown;
  try {
    const response = await client.octokit.rest.repos.getCommit({
      owner: ref.owner,
      repo: ref.repo,
      ref: sha,
      per_page: MAX_FILES_PER_COMMIT,
    });
    data = response.data;
  } catch (error) {
    throw withResetFallback(
      translateGitHubError(error, "commits"),
      client.budget.get("core")?.resetAt,
    );
  }

  const parsed = restCommitSchema.safeParse(data);
  if (!parsed.success) {
    throw new GitHubError("github_unavailable", "Unexpected commit response shape", {
      cause: parsed.error,
    });
  }
  const rawFiles = parsed.data.files ?? [];
  const files: CommitFile[] = rawFiles.slice(0, MAX_FILES_PER_COMMIT).map((file) => ({
    path: file.filename,
    ...(file.previous_filename ? { previousPath: file.previous_filename } : {}),
    // Unknown future statuses degrade to "modified" rather than failing the analysis.
    status: KNOWN_STATUSES.has(file.status as FileStatus)
      ? (file.status as FileStatus)
      : "modified",
    additions: file.additions,
    deletions: file.deletions,
  }));
  // A full page may mean more files exist; the snapshot also compares with changedFiles.
  return { files, filesTruncated: rawFiles.length >= MAX_FILES_PER_COMMIT };
}
