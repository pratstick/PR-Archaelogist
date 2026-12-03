import { z } from "zod";

import type { StoredNarrative } from "@/lib/report/narrative";
import type { AnalysisResult, Finding } from "@/types/analysis";
import type { RepoMeta } from "@/types/github";

/**
 * Persistence contract for analyses. The Prisma implementation is lib/db/analysis-store.ts;
 * InMemoryAnalysisStore serves tests and keeps route logic independent of the database.
 */

export type AnalysisStatus = "queued" | "running" | "completed" | "failed";
export type AnalysisStage = "fetching_metadata" | "fetching_commits" | "analyzing" | "interpreting";

export const storedErrorSchema = z.object({
  code: z.string().max(40),
  message: z.string().max(300),
});
export type StoredError = z.infer<typeof storedErrorSchema>;

export interface StoredRepository {
  owner: string;
  name: string;
  fullName: string;
  htmlUrl: string;
  defaultBranch: string;
}

export interface AnalysisRecord {
  id: string;
  status: AnalysisStatus;
  stage: AnalysisStage | null;
  error: StoredError | null;
  repository: StoredRepository;
  headSha: string;
  engineVersion: string;
  caseNumber: number;
  createdAt: Date;
  updatedAt: Date;
  /** Present once completed. */
  result: AnalysisResult | null;
  narrative: StoredNarrative | null;
}

export interface ReusableAnalysis {
  id: string;
  status: AnalysisStatus;
}

export type ReserveResult =
  | { kind: "created"; id: string }
  | { kind: "existing"; id: string; status: AnalysisStatus }
  | { kind: "busy" };

const isInFlight = (status: AnalysisStatus) => status === "queued" || status === "running";

export interface AnalysisStore {
  /**
   * The newest completed analysis for this exact HEAD and engine, or an in-flight one updated
   * after `activeSinceMs` (older in-flight rows are presumed dead).
   */
  findReusable(
    fullName: string,
    headSha: string,
    engineVersion: string,
    activeSinceMs: number,
  ): Promise<ReusableAnalysis | null>;
  /**
   * Atomically: return a reusable analysis if one exists (same rules as findReusable), refuse
   * when `maxActive` analyses are in flight, otherwise create a queued analysis.
   */
  reserve(
    repo: RepoMeta,
    engineVersion: string,
    activeSinceMs: number,
    maxActive: number,
  ): Promise<ReserveResult>;
  /** Marks an in-flight analysis as running at `stage`; no-op once it has finished or failed. */
  setStage(id: string, stage: AnalysisStage): Promise<void>;
  /** Stores the report; a completed analysis is never overwritten. */
  complete(id: string, result: AnalysisResult, narrative: StoredNarrative): Promise<void>;
  /** Marks an in-flight analysis failed; no-op once it has finished. */
  fail(id: string, error: StoredError): Promise<void>;
  get(id: string): Promise<AnalysisRecord | null>;
}

const findingSchema = z.object({
  id: z.string(),
  category: z.enum([
    "code_hotspot",
    "commit_quality",
    "architecture",
    "testing",
    "dependencies",
    "activity",
    "contributors",
    "documentation",
  ]),
  severity: z.enum(["info", "low", "medium", "high"]),
  title: z.string(),
  description: z.string(),
  evidence: z.object({
    commitShas: z.array(z.string()),
    filePaths: z.array(z.string()),
    metrics: z.record(z.string(), z.union([z.number(), z.string()])),
    branches: z.array(z.string()).optional(),
    directories: z.array(z.string()).optional(),
  }),
  interpretation: z.string(),
  confidence: z.enum(["low", "medium", "high"]),
  isHeuristic: z.boolean(),
}) satisfies z.ZodType<Finding>;

/** Validates findings read back from storage. */
export const storedFindingsSchema = z.array(findingSchema);

/** Process-local store for tests and database-free development. */
export class InMemoryAnalysisStore implements AnalysisStore {
  readonly records = new Map<string, AnalysisRecord>();
  private seq = 0;

  constructor(private readonly now: () => number = () => Date.now()) {}

  private touch(id: string, patch: Partial<AnalysisRecord>): Promise<void> {
    const record = this.records.get(id);
    if (record) this.records.set(id, { ...record, ...patch, updatedAt: new Date(this.now()) });
    return Promise.resolve();
  }

  findReusable(fullName: string, headSha: string, engineVersion: string, activeSinceMs: number) {
    const match = [...this.records.values()]
      .filter(
        (r) =>
          r.repository.fullName === fullName &&
          r.headSha === headSha &&
          r.engineVersion === engineVersion &&
          (r.status === "completed" ||
            ((r.status === "queued" || r.status === "running") &&
              r.updatedAt.getTime() > activeSinceMs)),
      )
      .sort(
        (a, b) =>
          Number(b.status === "completed") - Number(a.status === "completed") ||
          b.caseNumber - a.caseNumber,
      )[0];
    return Promise.resolve(match ? { id: match.id, status: match.status } : null);
  }

  countActive(activeSinceMs: number) {
    return Promise.resolve(
      [...this.records.values()].filter(
        (r) =>
          (r.status === "queued" || r.status === "running") &&
          r.updatedAt.getTime() > activeSinceMs,
      ).length,
    );
  }

  async reserve(
    repo: RepoMeta,
    engineVersion: string,
    activeSinceMs: number,
    maxActive: number,
  ): Promise<ReserveResult> {
    const existing = await this.findReusable(
      repo.fullName,
      repo.headSha,
      engineVersion,
      activeSinceMs,
    );
    if (existing) return { kind: "existing", ...existing };
    if ((await this.countActive(activeSinceMs)) >= maxActive) return { kind: "busy" };
    return { kind: "created", ...(await this.createQueued(repo, engineVersion)) };
  }

  /** Test helper: creates a queued analysis without the reuse and capacity checks. */
  createQueued(repo: RepoMeta, engineVersion: string) {
    this.seq++;
    const id = `c${String(this.seq).padStart(24, "0")}`;
    const at = new Date(this.now());
    this.records.set(id, {
      id,
      status: "queued",
      stage: null,
      error: null,
      repository: {
        owner: repo.owner,
        name: repo.name,
        fullName: repo.fullName,
        htmlUrl: repo.htmlUrl,
        defaultBranch: repo.defaultBranch,
      },
      headSha: repo.headSha,
      engineVersion,
      caseNumber: this.seq,
      createdAt: at,
      updatedAt: at,
      result: null,
      narrative: null,
    });
    return Promise.resolve({ id });
  }

  setStage(id: string, stage: AnalysisStage) {
    const record = this.records.get(id);
    return record && isInFlight(record.status)
      ? this.touch(id, { status: "running", stage })
      : Promise.resolve();
  }

  complete(id: string, result: AnalysisResult, narrative: StoredNarrative) {
    const record = this.records.get(id);
    return record && record.status !== "completed"
      ? this.touch(id, { status: "completed", stage: null, error: null, result, narrative })
      : Promise.resolve();
  }

  fail(id: string, error: StoredError) {
    const record = this.records.get(id);
    return record && isInFlight(record.status)
      ? this.touch(id, { status: "failed", stage: null, error })
      : Promise.resolve();
  }

  get(id: string) {
    return Promise.resolve(this.records.get(id) ?? null);
  }
}
