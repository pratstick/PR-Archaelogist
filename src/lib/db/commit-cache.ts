import "server-only";

import type { CommitFilesResult } from "@/lib/github/commits";
import { cachedCommitFilesSchema, type CommitCacheStore } from "@/lib/github/commit-cache";

import { getDb } from "./client";

/** Postgres-backed commit cache (CommitCache table). */
export class PrismaCommitCache implements CommitCacheStore {
  async getMany(repoFullName: string, shas: string[]) {
    const result = new Map<string, CommitFilesResult>();
    if (shas.length === 0) return result;
    const rows = await getDb().commitCache.findMany({
      where: { repoFullName, sha: { in: shas } },
      select: { sha: true, payload: true },
    });
    for (const row of rows) {
      const parsed = cachedCommitFilesSchema.safeParse(row.payload);
      if (parsed.success) result.set(row.sha, parsed.data);
    }
    return result;
  }

  async putMany(repoFullName: string, entries: { sha: string; value: CommitFilesResult }[]) {
    if (entries.length === 0) return;
    await getDb().commitCache.createMany({
      data: entries.map(({ sha, value }) => ({
        repoFullName,
        sha,
        payload: JSON.parse(JSON.stringify(value)),
      })),
      skipDuplicates: true,
    });
  }
}
