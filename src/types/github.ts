/**
 * Normalized repository data produced by lib/github and consumed by lib/analyzer.
 * Everything here is JSON-serializable so snapshots can be recorded as test fixtures.
 */

export const SNAPSHOT_VERSION = 1;

export interface RepoMeta {
  owner: string;
  name: string;
  /** Lowercased "owner/name". */
  fullName: string;
  htmlUrl: string;
  description: string | null;
  defaultBranch: string;
  /** HEAD commit of the default branch at analysis time; the whole snapshot is pinned to it. */
  headSha: string;
  stars: number;
  forks: number;
  sizeKb: number;
  primaryLanguage: string | null;
  license: string | null;
  isFork: boolean;
  isArchived: boolean;
  createdAt: string;
  pushedAt: string | null;
}

export type FileStatus =
  "added" | "modified" | "removed" | "renamed" | "copied" | "changed" | "unchanged";

export interface CommitFile {
  path: string;
  /** Set for renames (and copies): the path before this commit. */
  previousPath?: string;
  status: FileStatus;
  additions: number;
  deletions: number;
}

export interface CommitRecord {
  sha: string;
  parents: string[];
  /** Full message, capped at 4 KB. */
  message: string;
  authorName: string;
  /** GitHub login when the author email maps to an account; otherwise null. */
  authorLogin: string | null;
  /** Author date as ISO-8601 with the author's original UTC offset (e.g. 2024-05-04T23:10:00-07:00). */
  authoredAt: string;
  /** Commit date in UTC. */
  committedAt: string;
  additions: number;
  deletions: number;
  /** Total changed files as reported by GitHub (may exceed files.length). */
  changedFiles: number;
  files: CommitFile[];
  /** True when GitHub returned a partial file list (very large commits). */
  filesTruncated: boolean;
}

export type ManifestEcosystem = "npm" | "pypi" | "go" | "cargo";

export interface ManifestVersion {
  path: string;
  ecosystem: ManifestEcosystem;
  /** Commit at which this version of the manifest was read. */
  sha: string;
  /** Commit author date (ISO, original offset). */
  date: string;
  /** True when the commit deleted the manifest. */
  deleted: boolean;
  /** Dependency name → version spec. Empty when deleted or unparseable. */
  deps: Record<string, string>;
  parseError?: string;
}

export interface BranchInfo {
  name: string;
  /** Committer date of the branch head (UTC ISO), or null if unavailable. */
  lastCommitAt: string | null;
  isDefault: boolean;
}

export interface TodoScanEntry {
  path: string;
  count: number;
}

export interface SnapshotWindow {
  /** Commits requested (MAX_COMMITS). */
  requested: number;
  /** Commits included in the snapshot. */
  fetched: number;
  /** True when the history is longer than the window (older commits not analyzed). */
  hasOlderHistory: boolean;
  /** True when the time budget cut ingestion short; some data may be missing. */
  truncated: boolean;
  /** Human-readable notes about partial data (truncated tree, skipped files, ...). */
  notes: string[];
}

export interface RepoSnapshot {
  version: typeof SNAPSHOT_VERSION;
  repo: RepoMeta;
  /** Chronological: oldest first, newest (HEAD) last. */
  commits: CommitRecord[];
  /** Blob paths at HEAD, sorted. */
  tree: string[];
  treeTruncated: boolean;
  /** Chronological per path. */
  manifests: ManifestVersion[];
  /** README text (capped at 64 KB), or null if absent. */
  readme: string | null;
  branches: BranchInfo[];
  todoScan: TodoScanEntry[];
  window: SnapshotWindow;
}
