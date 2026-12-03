import type { StoredNarrative } from "@/lib/report/narrative";
import type {
  AnalysisRecord,
  AnalysisStage,
  AnalysisStatus,
  AnalysisStore,
  StoredError,
} from "@/lib/pipeline/store";
import type { AnalysisResult } from "@/types/analysis";

import { STALE_RUN_MS } from "./analyze";
import { errorResponse, json } from "./http";

/** GET /api/report/[id]: progress while running, the full report once completed. */

export const REPORT_ID_RE = /^[a-z0-9]{20,32}$/;

export const STALE_RUN_ERROR: StoredError = {
  code: "stale_run",
  message: "This investigation stopped before finishing. Start it again to retry.",
};

export interface ReportDto {
  id: string;
  status: AnalysisStatus;
  stage: AnalysisStage | null;
  error: StoredError | null;
  caseNumber: number;
  createdAt: string;
  repository: { owner: string; name: string; fullName: string; htmlUrl: string; headSha: string };
  report: { result: AnalysisResult; narrative: StoredNarrative } | null;
}

export interface ReportDeps {
  store: AnalysisStore;
  now: () => number;
}

export function toReportDto(record: AnalysisRecord): ReportDto {
  const { repository: r } = record;
  return {
    id: record.id,
    status: record.status,
    stage: record.status === "running" || record.status === "queued" ? record.stage : null,
    error: record.status === "failed" ? record.error : null,
    caseNumber: record.caseNumber,
    createdAt: record.createdAt.toISOString(),
    repository: {
      owner: r.owner,
      name: r.name,
      fullName: r.fullName,
      htmlUrl: r.htmlUrl,
      headSha: record.headSha,
    },
    report:
      record.status === "completed" && record.result && record.narrative
        ? { result: record.result, narrative: record.narrative }
        : null,
  };
}

/** Marks a dead in-flight run as failed. Returns the record as the client should see it. */
export async function resolveStale(
  record: AnalysisRecord,
  deps: ReportDeps,
): Promise<AnalysisRecord> {
  const inFlight = record.status === "queued" || record.status === "running";
  if (!inFlight || deps.now() - record.updatedAt.getTime() < STALE_RUN_MS) return record;
  await deps.store.fail(record.id, STALE_RUN_ERROR).catch(() => {});
  return { ...record, status: "failed", error: STALE_RUN_ERROR };
}

export async function handleReport(id: string, deps: ReportDeps): Promise<Response> {
  if (!REPORT_ID_RE.test(id)) return errorResponse(404, "not_found", "No report with that id.");
  const found = await deps.store.get(id);
  if (!found) return errorResponse(404, "not_found", "No report with that id.");
  const record = await resolveStale(found, deps);
  const dto = toReportDto(record);
  // A completed report never changes (it is pinned to a HEAD SHA and engine version).
  const cache =
    dto.status === "completed" && dto.report ? "public, max-age=300, s-maxage=86400" : "no-store";
  return json(dto, 200, { "cache-control": cache, "x-robots-tag": "noindex" });
}
