import { NextResponse } from "next/server";
import { errorResponse, handleApiError } from "@/lib/api-errors";
import { authorizeRequest, authErrorResponse } from "@/lib/auth";
import { enforceWorkerAgentScope } from "@/lib/worker-identity";
import { fetchAgentQueueData } from "@/lib/agent-queue-fetch";

export async function GET(request: Request, { params }: { params: Promise<{ agentName: string }> }) {
  const { agentName } = await params;

  const auth = await authorizeRequest(request);
  if (!auth.authorized) {
    return authErrorResponse(auth);
  }

  // A bound worker credential may only poll its own agent's queue; an unbound
  // legacy worker token is refused here (#1129).
  const scopeError = await enforceWorkerAgentScope(auth, agentName);
  if (scopeError) return scopeError;

  const { searchParams } = new URL(request.url);
  const lane = searchParams.get("lane");
  const excludeDecomposed = searchParams.get("exclude_decomposed");
  const includeClaimed = searchParams.get("includeClaimed") === "true";
  const includeRenovate = searchParams.get("includeRenovate") === "true";
  // Diagnostics: append issues withheld by grooming admission (enforce mode),
  // each with claimable: false and its admission reasons. Off by default so
  // queue consumers never see work they may not pick up.
  // Lane-held items (#1955) are always exposed: they are the visibility this
  // feature exists to provide, carrying their laneRouting hold reason.
  const includeWithheld = searchParams.get("includeWithheld") === "true";

  try {
    const { laneValid, rankedQueue, withheldQueue, prFixItems, availableLanes } = await fetchAgentQueueData({
      agentName,
      lane,
      excludeDecomposed: excludeDecomposed === "true",
      includeClaimed,
      includeRenovate,
    });

    if (!laneValid) {
      return errorResponse(`Invalid lane: "${lane}". Must be one of: ${availableLanes.join(", ")}`, 400);
    }

    const laneHeld = withheldQueue.filter((item) => item.laneRouting?.held === true);
    const otherWithheld = withheldQueue.filter((item) => item.laneRouting?.held !== true);
    return NextResponse.json([
      ...prFixItems,
      ...rankedQueue,
      ...laneHeld,
      ...(includeWithheld ? otherWithheld : []),
    ]);
  } catch (error) {
    return handleApiError("fetch agent queue", error);
  }
}
