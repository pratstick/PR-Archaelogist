import { Deadline, mapWithConcurrency, withTimeout } from "@/lib/async";
import { isSourcePath } from "@/lib/paths";
import type { RepoRef } from "@/lib/security/parse-repo-url";
import {
  SNAPSHOT_VERSION,
  type CommitRecord,
  type ManifestVersion,
  type RepoSnapshot,
  type TodoScanEntry,
} from "@/types/github";

import type { GitHubClient } from "./client";
import type { CommitCacheStore } from "./commit-cache";
import {
  fetchCommitFiles,
  fetchCommitHistory,
  type CommitFilesResult,
  type HistoryEntry,
} from "./commits";
import { GitHubError, translateGitHubError, type GitHubErrorCode } from "./errors";
import { countTodos, fetchReadme, fetchTextFile, fetchTree } from "./files";
import { manifestEcosystem, parseManifest } from "./manifests";
import { fetchRepositoryPreflight, type RepositoryPreflight } from "./repositories";

export const MAX_MANIFEST_BYTES = 256 * 1024;
export const MAX_TODO_FILE_BYTES = 100 * 1024;
export const MAX_COMMITS_LIMIT = 200;
const CACHE_TIMEOUT_MS = 5_000;

export type SnapshotStage =
  "metadata" | "history" | "commit_details" | "tree" | "manifests" | "todos";

export interface SnapshotProgress {
  stage: SnapshotStage;
  done?: number;
  total?: number;
}

export interface SnapshotOptions {
  /** Clamped to 1..MAX_COMMITS_LIMIT. */
  maxCommits: number;
  /** Reuse a preflight already performed by the API route (saves one GraphQL call). */
  preflight?: RepositoryPreflight;
  cache?: CommitCacheStore;
  /** Wall-clock budget for the whole ingestion. */
  budgetMs?: number;
  concurrency?: number;
  maxManifestFetches?: number;
  maxTodoFiles?: number;
  now?: () => number;
  onProgress?: (progress: SnapshotProgress) => void;
}

const STOP_REASONS: Partial<Record<GitHubErrorCode, string>> = {
  rate_limited: "GitHub rate limit reached",
  timeout: "GitHub stopped responding in time",
  github_unavailable: "GitHub returned an error",
  repo_unavailable: "GitHub refused access",
};

function stopReason(error: GitHubError): string {
  return STOP_REASONS[error.code] ?? "GitHub request failed";
}

/** Errors that make every further request pointless. */
function isFatal(error: GitHubError): boolean {
  return error.code === "auth_failed" || error.code === "repo_not_found";
}

export function clampMaxCommits(value: number): number {
  const n = Math.trunc(value);
  return Number.isFinite(n) && n > 0 ? Math.min(MAX_COMMITS_LIMIT, n) : 150;
}

/**
 * Fetches everything the analyzer needs for one repository, bounded in calls and time.
 *
 * Failure policy: metadata and history are required (errors propagate). Everything after
 * that degrades gracefully: commit details keep the newest contiguous run fetched before
 * the first failure; tree, README, manifests and TODO scans are optional. Every gap is
 * recorded in `window.notes` and flips `window.truncated`.
 */
export async function buildRepoSnapshot(
  client: GitHubClient,
  ref: RepoRef,
  options: SnapshotOptions,
): Promise<RepoSnapshot> {
  const {
    cache,
    budgetMs = 90_000,
    concurrency = 6,
    maxManifestFetches = 10,
    maxTodoFiles = 10,
    onProgress = () => {},
  } = options;
  const maxCommits = clampMaxCommits(options.maxCommits);
  const deadline = new Deadline(budgetMs, options.now);
  const notes: string[] = [];
  let truncated = false;
  /** Set when GitHub stopped cooperating (rate limit, outage): skip remaining optional work. */
  let stopped: GitHubError | null = null;

  const markPartial = (note: string) => {
    truncated = true;
    if (!notes.includes(note)) notes.push(note);
  };

  /** Runs an optional step; on failure records a note and returns undefined. */
  async function optional<T>(label: string, step: () => Promise<T>): Promise<T | undefined> {
    if (stopped) {
      markPartial(`Skipped ${label}: ${stopReason(stopped)}.`);
      return undefined;
    }
    if (deadline.expired) {
      markPartial(`Time budget reached before reading ${label}.`);
      return undefined;
    }
    try {
      return await step();
    } catch (error) {
      const gitHubError = translateGitHubError(error, "content");
      if (isFatal(gitHubError)) throw gitHubError;
      if (gitHubError.code === "rate_limited") stopped = gitHubError;
      markPartial(`Could not read ${label}: ${stopReason(gitHubError)}.`);
      return undefined;
    }
  }

  onProgress({ stage: "metadata" });
  const preflight = options.preflight ?? (await fetchRepositoryPreflight(client, ref));
  const { meta, branches } = preflight;
  if (preflight.branchesTotal > branches.length) {
    notes.push(
      `Only the ${branches.length} most recently updated of ${preflight.branchesTotal} branches were checked.`,
    );
  }
  // Always use the canonical owner/name GitHub returned (handles renamed repos and casing).
  const repoRef: RepoRef = { owner: meta.owner, repo: meta.name, fullName: meta.fullName };

  onProgress({ stage: "history" });
  const history = await fetchCommitHistory(client, repoRef, meta.headSha, maxCommits);
  if (history.entries.length === 0) throw new GitHubError("repo_empty", "No commits found");

  // --- Commit file lists: cache first, then REST with bounded concurrency under the deadline.
  const shas = history.entries.map((entry) => entry.sha);
  let cached = new Map<string, CommitFilesResult>();
  if (cache) {
    try {
      cached = await withTimeout(
        cache.getMany(meta.fullName, shas),
        CACHE_TIMEOUT_MS,
        () => new Error("cache timeout"),
      );
    } catch {
      notes.push("Commit cache unavailable; all commit details were fetched from GitHub.");
    }
  }

  const missing = history.entries.filter((entry) => !cached.has(entry.sha));
  let done = history.entries.length - missing.length;
  onProgress({ stage: "commit_details", done, total: history.entries.length });

  let detailError: GitHubError | null = null;
  const fetched = await mapWithConcurrency(
    missing,
    concurrency,
    async (entry) => {
      try {
        const result = await fetchCommitFiles(client, repoRef, entry.sha);
        done++;
        onProgress({ stage: "commit_details", done, total: history.entries.length });
        return result;
      } catch (error) {
        // Stop starting new requests; the contiguous-prefix rule below trims the window.
        detailError ??= translateGitHubError(error, "commits");
        return undefined;
      }
    },
    () => !deadline.expired && detailError === null,
  );

  const fresh: { sha: string; value: CommitFilesResult }[] = [];
  missing.forEach((entry, index) => {
    const value = fetched[index];
    if (value) fresh.push({ sha: entry.sha, value });
  });
  const details = new Map(cached);
  for (const { sha, value } of fresh) details.set(sha, value);

  if (cache && fresh.length > 0) {
    try {
      await withTimeout(
        cache.putMany(meta.fullName, fresh),
        CACHE_TIMEOUT_MS,
        () => new Error("cache timeout"),
      );
    } catch {
      // Caching is an optimization; never fail an analysis because of it.
    }
  }

  // Keep the newest contiguous run of commits with details so the window has no gaps.
  const newestFirst: CommitRecord[] = [];
  for (const entry of history.entries) {
    const files = details.get(entry.sha);
    if (!files) break;
    newestFirst.push(toCommitRecord(entry, files));
  }
  const failure = detailError as GitHubError | null;
  if (newestFirst.length === 0) {
    throw failure ?? new GitHubError("timeout", "Ran out of time before fetching commit details");
  }
  if (failure && isFatal(failure)) throw failure;
  if (newestFirst.length < history.entries.length) {
    markPartial(
      `${failure ? stopReason(failure) : "Time budget reached"}: analyzed the latest ` +
        `${newestFirst.length} of ${history.entries.length} commits.`,
    );
  }
  if (failure?.code === "rate_limited") stopped = failure;
  const commits = newestFirst.reverse();

  // --- Tree and README (independent, both optional).
  onProgress({ stage: "tree" });
  const [treeResult, readmeResult] = await Promise.all([
    optional("the file tree", () => fetchTree(client, repoRef, meta.headSha)),
    optional("the README", () => fetchReadme(client, repoRef, meta.headSha)),
  ]);
  const tree = treeResult?.paths ?? [];
  const treeTruncated = treeResult?.truncated ?? false;
  if (treeTruncated) {
    notes.push("GitHub truncated the file tree; test and file counts are partial.");
  }

  // --- Dependency manifests at the commits that changed them.
  onProgress({ stage: "manifests" });
  const manifestEvents = selectManifestEvents(commits, maxManifestFetches);
  const manifestResults = await mapWithConcurrency(
    manifestEvents,
    Math.min(concurrency, 4),
    (event) =>
      optional("dependency manifests", async (): Promise<ManifestVersion> => {
        if (event.deleted) return { ...event, deps: {} };
        const file = await fetchTextFile(
          client,
          repoRef,
          event.path,
          event.sha,
          MAX_MANIFEST_BYTES,
        );
        if (file.text === null) {
          return { ...event, deps: {}, parseError: file.skipped ?? "unreadable" };
        }
        const parsed = parseManifest(event.path, file.text);
        return {
          ...event,
          deps: parsed.deps,
          ...(parsed.error ? { parseError: parsed.error } : {}),
        };
      }),
    () => !deadline.expired,
  );
  const manifests = manifestResults.filter((m): m is ManifestVersion => m !== undefined);
  if (manifests.length < manifestEvents.length) {
    markPartial("Some dependency manifest versions could not be read.");
  }

  // --- TODO markers in the most frequently changed source files.
  onProgress({ stage: "todos" });
  const todoPaths = selectTodoScanPaths(commits, tree, maxTodoFiles, treeResult?.sizes);
  const todoResults = await mapWithConcurrency(
    todoPaths,
    Math.min(concurrency, 4),
    (path) =>
      optional("TODO markers", async (): Promise<TodoScanEntry | null> => {
        const file = await fetchTextFile(client, repoRef, path, meta.headSha, MAX_TODO_FILE_BYTES);
        return file.text === null ? null : { path, count: countTodos(file.text) };
      }),
    () => !deadline.expired,
  );
  const todoScan = todoResults.filter((t): t is TodoScanEntry => t !== null && t !== undefined);
  if (todoResults.some((t) => t === undefined)) {
    markPartial("Some files could not be scanned for TODO markers.");
  }

  return {
    version: SNAPSHOT_VERSION,
    repo: meta,
    commits,
    tree,
    treeTruncated,
    manifests,
    readme: readmeResult ?? null,
    branches,
    todoScan,
    window: {
      requested: maxCommits,
      fetched: commits.length,
      hasOlderHistory: history.hasOlderHistory || commits.length < history.entries.length,
      truncated,
      notes,
    },
  };
}

function toCommitRecord(entry: HistoryEntry, details: CommitFilesResult): CommitRecord {
  const changedFiles = entry.changedFiles ?? details.files.length;
  return {
    sha: entry.sha,
    parents: entry.parents,
    message: entry.message,
    authorName: entry.authorName,
    authorLogin: entry.authorLogin,
    authoredAt: entry.authoredAt,
    committedAt: entry.committedAt,
    additions: entry.additions,
    deletions: entry.deletions,
    changedFiles,
    files: details.files,
    filesTruncated: details.filesTruncated || changedFiles > details.files.length,
  };
}

export type ManifestEvent = Omit<ManifestVersion, "deps" | "parseError">;

/**
 * Manifest versions worth fetching: every commit (in the window) that touched a manifest,
 * limited to the most recent `maxFetches` non-deleting events. A manifest renamed away
 * from a manifest path counts as a deletion of the old path. Chronological output.
 */
export function selectManifestEvents(commits: CommitRecord[], maxFetches: number): ManifestEvent[] {
  if (maxFetches <= 0) return [];
  const events: ManifestEvent[] = [];
  for (const commit of commits) {
    for (const file of commit.files) {
      if (file.status === "renamed" && file.previousPath) {
        const oldEcosystem = manifestEcosystem(file.previousPath);
        if (oldEcosystem) {
          events.push({
            path: file.previousPath,
            ecosystem: oldEcosystem,
            sha: commit.sha,
            date: commit.authoredAt,
            deleted: true,
          });
        }
      }
      const ecosystem = manifestEcosystem(file.path);
      if (!ecosystem) continue;
      events.push({
        path: file.path,
        ecosystem,
        sha: commit.sha,
        date: commit.authoredAt,
        deleted: file.status === "removed",
      });
    }
  }
  const fetchIndexes = events
    .map((event, index) => (event.deleted ? -1 : index))
    .filter((index) => index >= 0);
  const firstKept =
    fetchIndexes.length > maxFetches ? fetchIndexes[fetchIndexes.length - maxFetches] : 0;
  return events.slice(firstKept);
}

/**
 * The `max` most frequently changed source files that still exist at HEAD and are small
 * enough to scan (ties broken by path).
 */
export function selectTodoScanPaths(
  commits: CommitRecord[],
  tree: string[],
  max: number,
  sizes?: Map<string, number>,
): string[] {
  const existing = new Set(tree);
  const touches = new Map<string, number>();
  for (const commit of commits) {
    for (const file of commit.files) {
      if (!existing.has(file.path) || !isSourcePath(file.path)) continue;
      if ((sizes?.get(file.path) ?? 0) > MAX_TODO_FILE_BYTES) continue;
      touches.set(file.path, (touches.get(file.path) ?? 0) + 1);
    }
  }
  return [...touches.entries()]
    .sort(([pathA, a], [pathB, b]) => b - a || (pathA < pathB ? -1 : pathA > pathB ? 1 : 0))
    .slice(0, max)
    .map(([path]) => path);
}
