import type {
  BranchInfo,
  CommitFile,
  CommitRecord,
  FileStatus,
  ManifestVersion,
  RepoSnapshot,
} from "@/types/github";

/**
 * Builder for synthetic RepoSnapshots. Commits are appended chronologically; each one gets a
 * deterministic SHA and, unless given `at`, a time `stepHours` after the previous commit.
 */

/** [path, status?, additions?, deletions?, previousPath?] */
export type FileSpec = [string, FileStatus?, number?, number?, string?];

export interface CommitSpec {
  message?: string;
  files?: FileSpec[];
  /** ISO with offset; defaults to previous + stepHours (UTC). */
  at?: string;
  author?: string;
  login?: string | null;
  /** Extra parents make it a merge commit. */
  merge?: boolean;
  root?: boolean;
  filesTruncated?: boolean;
  changedFiles?: number;
}

export interface BuilderOptions {
  start?: string;
  stepHours?: number;
  hasOlderHistory?: boolean;
  fullName?: string;
}

export function sha(n: number): string {
  return n.toString(16).padStart(40, "a");
}

export class SnapshotBuilder {
  private readonly commits: CommitRecord[] = [];
  private treePaths: string[] | null = null;
  private treeTruncated = false;
  private readmeText: string | null = "# Project\n\n" + "Lorem ipsum dolor sit amet. ".repeat(30);
  private readonly branchList: BranchInfo[] = [];
  private readonly manifestList: ManifestVersion[] = [];
  private readonly todos: { path: string; count: number }[] = [];
  private cursorMs: number;
  private readonly stepMs: number;
  private counter = 0;

  constructor(private readonly options: BuilderOptions = {}) {
    this.cursorMs = Date.parse(options.start ?? "2024-01-01T10:00:00Z");
    this.stepMs = (options.stepHours ?? 24) * 3_600_000;
  }

  commit(spec: CommitSpec = {}): string {
    this.counter++;
    const id = sha(this.counter);
    let authoredAt: string;
    if (spec.at) {
      authoredAt = spec.at;
      this.cursorMs = Date.parse(spec.at);
    } else {
      if (this.commits.length > 0) this.cursorMs += this.stepMs;
      authoredAt = new Date(this.cursorMs).toISOString();
    }
    const prev = this.commits[this.commits.length - 1];
    const parents =
      spec.root || (!prev && spec.root !== false && !this.options.hasOlderHistory)
        ? []
        : [prev?.sha ?? sha(999_999)];
    if (spec.merge) parents.push(sha(900_000 + this.counter));
    const files: CommitFile[] = (
      spec.files ?? [[`src/file${this.counter}.ts`, "modified", 5, 1]]
    ).map(([path, status = "modified", additions = 5, deletions = 1, previousPath]) => ({
      path,
      status,
      additions,
      deletions,
      ...(previousPath ? { previousPath } : {}),
    }));
    this.commits.push({
      sha: id,
      parents,
      message: spec.message ?? `Change ${this.counter}`,
      authorName: spec.author ?? "Ada",
      authorLogin: spec.login === undefined ? (spec.author ?? "ada").toLowerCase() : spec.login,
      authoredAt,
      committedAt: new Date(Date.parse(authoredAt)).toISOString(),
      additions: files.reduce((s, f) => s + f.additions, 0),
      deletions: files.reduce((s, f) => s + f.deletions, 0),
      changedFiles: spec.changedFiles ?? files.length,
      files,
      filesTruncated: spec.filesTruncated ?? false,
    });
    return id;
  }

  /** Appends `n` commits produced by `spec(i)`. Returns their SHAs. */
  many(n: number, spec: (i: number) => CommitSpec = () => ({})): string[] {
    return Array.from({ length: n }, (_, i) => this.commit(spec(i)));
  }

  /** Moves the clock forward without committing. */
  wait(hours: number): this {
    this.cursorMs += hours * 3_600_000;
    return this;
  }

  tree(paths: string[], truncated = false): this {
    this.treePaths = paths;
    this.treeTruncated = truncated;
    return this;
  }

  readme(text: string | null): this {
    this.readmeText = text;
    return this;
  }

  branch(name: string, lastCommitAt: string | null, isDefault = false): this {
    this.branchList.push({ name, lastCommitAt, isDefault });
    return this;
  }

  manifest(version: Omit<ManifestVersion, "ecosystem" | "date"> & Partial<ManifestVersion>): this {
    this.manifestList.push({ ecosystem: "npm", date: "2024-01-01T00:00:00Z", ...version });
    return this;
  }

  todo(path: string, count: number): this {
    this.todos.push({ path, count });
    return this;
  }

  /** Tree defaults to every path that is live after replaying the commits. */
  private liveTree(): string[] {
    const live = new Set<string>();
    for (const c of this.commits) {
      if (c.parents.length > 1) continue;
      for (const f of c.files) {
        if (f.status === "removed") live.delete(f.path);
        else if (f.status === "renamed") {
          if (f.previousPath) live.delete(f.previousPath);
          live.add(f.path);
        } else live.add(f.path);
      }
    }
    return [...live].sort();
  }

  build(): RepoSnapshot {
    const head = this.commits[this.commits.length - 1];
    const fullName = this.options.fullName ?? "acme/widgets";
    const [owner = "acme", name = "widgets"] = fullName.split("/");
    return {
      version: 1,
      repo: {
        owner,
        name,
        fullName,
        htmlUrl: `https://github.com/${fullName}`,
        description: null,
        defaultBranch: "main",
        headSha: head?.sha ?? "",
        stars: 0,
        forks: 0,
        sizeKb: 1,
        primaryLanguage: "TypeScript",
        license: null,
        isFork: false,
        isArchived: false,
        createdAt: "2023-01-01T00:00:00Z",
        pushedAt: null,
      },
      commits: [...this.commits],
      tree: this.treePaths ?? this.liveTree(),
      treeTruncated: this.treeTruncated,
      manifests: [...this.manifestList],
      readme: this.readmeText,
      branches: [
        { name: "main", lastCommitAt: head?.committedAt ?? null, isDefault: true },
        ...this.branchList,
      ],
      todoScan: [...this.todos],
      window: {
        requested: 150,
        fetched: this.commits.length,
        hasOlderHistory: this.options.hasOlderHistory ?? false,
        truncated: false,
        notes: [],
      },
    };
  }
}
