import { z } from "zod";

import type { CommitFilesResult } from "./commits";

/**
 * Commit file lists are immutable for a given SHA, so they can be cached forever.
 * Each hit saves one REST call against the shared GitHub rate limit.
 */
export interface CommitCacheStore {
  getMany(repoFullName: string, shas: string[]): Promise<Map<string, CommitFilesResult>>;
  putMany(
    repoFullName: string,
    entries: { sha: string; value: CommitFilesResult }[],
  ): Promise<void>;
}

/** Validates cached payloads; anything malformed is treated as a miss. */
export const cachedCommitFilesSchema = z.object({
  files: z.array(
    z.object({
      path: z.string(),
      previousPath: z.string().optional(),
      status: z.enum(["added", "modified", "removed", "renamed", "copied", "changed", "unchanged"]),
      additions: z.number(),
      deletions: z.number(),
    }),
  ),
  filesTruncated: z.boolean(),
});

export class InMemoryCommitCache implements CommitCacheStore {
  private readonly store = new Map<string, CommitFilesResult>();
  public reads = 0;
  public writes = 0;

  async getMany(repoFullName: string, shas: string[]) {
    this.reads++;
    const result = new Map<string, CommitFilesResult>();
    for (const sha of shas) {
      const hit = this.store.get(`${repoFullName}@${sha}`);
      if (hit) result.set(sha, structuredClone(hit));
    }
    return result;
  }

  async putMany(repoFullName: string, entries: { sha: string; value: CommitFilesResult }[]) {
    this.writes++;
    for (const { sha, value } of entries) {
      this.store.set(`${repoFullName}@${sha}`, structuredClone(value));
    }
  }
}
