import { handleAnalyze } from "@/lib/api/analyze";
import { errorResponse } from "@/lib/api/http";
import { analyzeDeps } from "@/lib/pipeline/server";

/**
 * after() work counts against this limit. The pipeline budget is 100 s from the request start
 * (ingestion ≤ 70 s, AI until 90 s, 10 s kept for storing the report).
 */
export const maxDuration = 120;

export async function POST(request: Request): Promise<Response> {
  try {
    return await handleAnalyze(request, analyzeDeps());
  } catch {
    // Never echo internal errors (they may include connection details).
    return errorResponse(500, "internal_error", "Something went wrong. Please try again.");
  }
}
