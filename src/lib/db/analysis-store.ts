import "server-only";

import { z } from "zod";

import { Prisma } from "@/generated/prisma/client";
import { storedNarrativeSchema, type StoredNarrative } from "@/lib/report/narrative";
import {
  storedErrorSchema,
  storedFindingsSchema,
  type AnalysisRecord,
  type AnalysisStage,
  type AnalysisStore,
  type ReserveResult,
  type StoredError,
} from "@/lib/pipeline/store";
import type { AnalysisMetrics, AnalysisResult, ArchetypeResult, Era } from "@/types/analysis";
import type { RepoMeta } from "@/types/github";

import { getDb } from "./client";

/**
 * Prisma implementation of AnalysisStore. Findings are rows (ranked); the rest of the
 * AnalysisResult is stored as JSON columns. Everything read back is validated with zod.
 */

const STAGES = ["fetching_metadata", "fetching_commits", "analyzing", "interpreting"] as const;

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Analysis.metrics column: the AnalysisResult minus findings, timeline and archetype. */
const storedCoreSchema = z.object({
  engineVersion: z.string(),
  repo: z.object({ fullName: z.string(), headSha: z.string(), defaultBranch: z.string() }),
  referenceTime: z.string(),
  window: z.object({
    commits: z.number(),
    hasOlderHistory: z.boolean(),
    truncated: z.boolean(),
    firstSha: z.string().nullable(),
    lastSha: z.string().nullable(),
    notes: z.array(z.string()),
  }),
  metrics: z.custom<AnalysisMetrics>(isObject),
});
const storedTimelineSchema = z.array(z.custom<Era>(isObject));
const storedArchetypeSchema = z.custom<ArchetypeResult>(isObject).nullable();

/** JSON round-trip for Json columns. Null must be written as Prisma.DbNull, never through here. */
function toJson(value: NonNullable<unknown>): Prisma.InputJsonValue {
  return JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
}

/** Serializes analysis creation so the reuse check and the active cap hold under concurrency. */
const CREATE_LOCK_KEY = 7_406_117;
const IN_FLIGHT = ["queued", "running"] as const;

const CORRUPT: StoredError = {
  code: "internal_error",
  message: "This report could not be loaded.",
};

export class PrismaAnalysisStore implements AnalysisStore {
  async findReusable(
    fullName: string,
    headSha: string,
    engineVersion: string,
    activeSinceMs: number,
  ) {
    const rows = await getDb().analysis.findMany({
      where: {
        repository: { fullName },
        headSha,
        engineVersion,
        OR: [
          { status: "completed" },
          { status: { in: ["queued", "running"] }, updatedAt: { gt: new Date(activeSinceMs) } },
        ],
      },
      orderBy: { createdAt: "desc" },
      take: 5,
      select: { id: true, status: true },
    });
    // Prefer a finished report over an in-flight one; newest first otherwise.
    const row = rows.find((r) => r.status === "completed") ?? rows[0];
    return row ? { id: row.id, status: row.status } : null;
  }

  async reserve(repo: RepoMeta, engineVersion: string, activeSinceMs: number, maxActive: number) {
    return getDb().$transaction(async (tx): Promise<ReserveResult> => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${CREATE_LOCK_KEY})`;
      const active = { status: { in: [...IN_FLIGHT] }, updatedAt: { gt: new Date(activeSinceMs) } };
      const rows = await tx.analysis.findMany({
        where: {
          repository: { fullName: repo.fullName },
          headSha: repo.headSha,
          engineVersion,
          OR: [{ status: "completed" }, active],
        },
        orderBy: { createdAt: "desc" },
        take: 5,
        select: { id: true, status: true },
      });
      const existing = rows.find((r) => r.status === "completed") ?? rows[0];
      if (existing) return { kind: "existing", id: existing.id, status: existing.status };
      if ((await tx.analysis.count({ where: active })) >= maxActive) return { kind: "busy" };
      const repository = await tx.repository.upsert({
        where: { fullName: repo.fullName },
        create: {
          owner: repo.owner,
          name: repo.name,
          fullName: repo.fullName,
          githubUrl: repo.htmlUrl,
          defaultBranch: repo.defaultBranch,
        },
        update: {
          owner: repo.owner,
          name: repo.name,
          githubUrl: repo.htmlUrl,
          defaultBranch: repo.defaultBranch,
        },
        select: { id: true },
      });
      const created = await tx.analysis.create({
        data: {
          repositoryId: repository.id,
          headSha: repo.headSha,
          engineVersion,
          status: "queued",
        },
        select: { id: true },
      });
      return { kind: "created", id: created.id };
    });
  }

  async setStage(id: string, stage: AnalysisStage) {
    // Guarded: a late stage write must never revive a finished or failed analysis.
    await getDb().analysis.updateMany({
      where: { id, status: { in: [...IN_FLIGHT] } },
      data: { status: "running", stage },
    });
  }

  async complete(id: string, result: AnalysisResult, narrative: StoredNarrative) {
    const { findings, timeline, archetype, ...core } = result;
    await getDb().$transaction(async (tx) => {
      await tx.finding.deleteMany({ where: { analysisId: id } });
      await tx.finding.createMany({
        data: findings.map((f, rank) => ({
          analysisId: id,
          key: f.id,
          category: f.category,
          severity: f.severity,
          title: f.title,
          description: f.description,
          evidence: toJson(f.evidence),
          interpretation: f.interpretation,
          confidence: f.confidence,
          isHeuristic: f.isHeuristic,
          rank,
        })),
      });
      const analysis = await tx.analysis.update({
        // A run marked stale may still finish; only an already completed row is left alone.
        where: { id, status: { not: "completed" } },
        data: {
          status: "completed",
          stage: null,
          error: null,
          commitCount: result.window.commits,
          metrics: toJson(core),
          timeline: toJson(timeline),
          archetype: archetype === null ? Prisma.DbNull : toJson(archetype),
          aiSummary: toJson(narrative),
          aiStatus: narrative.aiStatus,
        },
        select: { repositoryId: true },
      });
      await tx.repository.update({
        where: { id: analysis.repositoryId },
        data: { analyzedAt: new Date() },
      });
    });
  }

  async fail(id: string, error: StoredError) {
    await getDb().analysis.updateMany({
      where: { id, status: { in: [...IN_FLIGHT] } },
      data: {
        status: "failed",
        stage: null,
        error: JSON.stringify(storedErrorSchema.parse(error)),
      },
    });
  }

  async get(id: string): Promise<AnalysisRecord | null> {
    const row = await getDb().analysis.findUnique({
      where: { id },
      include: { repository: true, findings: { orderBy: { rank: "asc" } } },
    });
    if (!row) return null;

    const base: AnalysisRecord = {
      id: row.id,
      status: row.status,
      stage: STAGES.find((s) => s === row.stage) ?? null,
      error: parseError(row.error),
      repository: {
        owner: row.repository.owner,
        name: row.repository.name,
        fullName: row.repository.fullName,
        htmlUrl: row.repository.githubUrl,
        defaultBranch: row.repository.defaultBranch,
      },
      headSha: row.headSha,
      engineVersion: row.engineVersion,
      caseNumber: row.caseNumber,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      result: null,
      narrative: null,
    };
    if (row.status !== "completed") return base;

    const core = storedCoreSchema.safeParse(row.metrics);
    const timeline = storedTimelineSchema.safeParse(row.timeline);
    const archetype = storedArchetypeSchema.safeParse(row.archetype ?? null);
    const narrative = storedNarrativeSchema.safeParse(row.aiSummary);
    const findings = storedFindingsSchema.safeParse(
      row.findings.map((f) => ({
        id: f.key,
        category: f.category,
        severity: f.severity,
        title: f.title,
        description: f.description,
        evidence: f.evidence,
        interpretation: f.interpretation,
        confidence: f.confidence,
        isHeuristic: f.isHeuristic,
      })),
    );
    if (
      !core.success ||
      !timeline.success ||
      !archetype.success ||
      !narrative.success ||
      !findings.success
    ) {
      return { ...base, status: "failed", error: CORRUPT };
    }
    return {
      ...base,
      result: {
        ...core.data,
        timeline: timeline.data,
        archetype: archetype.data,
        findings: findings.data,
      },
      narrative: narrative.data,
    };
  }
}

function parseError(raw: string | null): StoredError | null {
  if (!raw) return null;
  try {
    const parsed = storedErrorSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : CORRUPT;
  } catch {
    return CORRUPT;
  }
}
