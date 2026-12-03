import { errorResponse } from "@/lib/api/http";
import { handleReport } from "@/lib/api/report";
import { reportDeps } from "@/lib/pipeline/server";

export async function GET(
  _request: Request,
  ctx: RouteContext<"/api/report/[id]">,
): Promise<Response> {
  const { id } = await ctx.params;
  try {
    return await handleReport(id, reportDeps());
  } catch {
    return errorResponse(500, "internal_error", "Something went wrong. Please try again.");
  }
}
