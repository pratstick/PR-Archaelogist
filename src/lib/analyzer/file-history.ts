import type { AnalysisContext, CommitFacts } from "./context";

/** One file's history inside the window, following renames. Generated paths are excluded. */
export interface FileHistory {
  /** Latest path. */
  path: string;
  /** Earlier paths, oldest first. */
  previousPaths: string[];
  touches: number;
  churn: number;
  additions: number;
  /** Touching commits in chronological order. */
  commits: CommitFacts[];
  /** Commit that added the file inside the window, if any. */
  added: CommitFacts | null;
  /** Commit that last removed the file, if it is currently removed. */
  removed: CommitFacts | null;
}

/**
 * Replays non-merge commits chronologically. Merge commits are skipped because their diff
 * repeats changes already present in the merged branch's own commits.
 */
export function buildFileHistory(ctx: AnalysisContext): FileHistory[] {
  const byPath = new Map<string, FileHistory>();
  const order: FileHistory[] = [];

  for (const c of ctx.work) {
    // Resolve every rename source against the state before this commit, so swaps
    // (a → b and b → a in one commit) move both identities instead of chaining them.
    const renameSources = new Map<number, FileHistory>();
    c.files.forEach((f, i) => {
      if (f.status !== "renamed" || !f.previousPath) return;
      const source = byPath.get(f.previousPath);
      if (source) renameSources.set(i, source);
    });
    for (const f of c.files) {
      if (f.status === "renamed" && f.previousPath && byPath.get(f.previousPath)) {
        byPath.delete(f.previousPath);
      }
    }
    for (const [i, f] of c.files.entries()) {
      let entry: FileHistory | undefined = renameSources.get(i);
      if (entry) {
        entry.previousPaths.push(entry.path);
        entry.path = f.path;
      }
      if (!entry) entry = byPath.get(f.path);
      if (!entry) {
        entry = {
          path: f.path,
          previousPaths: f.status === "renamed" && f.previousPath ? [f.previousPath] : [],
          touches: 0,
          churn: 0,
          additions: 0,
          commits: [],
          added: null,
          removed: null,
        };
        order.push(entry);
      }
      byPath.set(f.path, entry);

      entry.touches += 1;
      entry.churn += f.additions + f.deletions;
      entry.additions += f.additions;
      entry.commits.push(c);
      if (f.status === "added" || f.status === "copied") {
        entry.added = c;
        entry.removed = null;
      } else if (f.status === "removed") {
        entry.removed = c;
      } else {
        entry.removed = null;
      }
    }
  }
  return order;
}
