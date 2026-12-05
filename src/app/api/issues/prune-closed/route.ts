import { NextResponse } from "next/server";
import { errorResponse, handleApiError } from "@/lib/api-errors";
import { prisma } from "@/lib/prisma";
import { authorizeRequest, authErrorResponse } from "@/lib/auth";
import { enforceRateLimit } from "@/lib/rate-limit";

const RATE_LIMIT = { limit: 10, windowMs: 60_000 };

export async function POST(request: Request) {
  const auth = await authorizeRequest(request);
  if (!auth.authorized) {
    return authErrorResponse(auth);
  }

  const limited = enforceRateLimit(`prune-closed:${auth.throttleKey}`, RATE_LIMIT);
  if (limited) return limited;
  const retentionDays = parseInt(process.env.DISPATCH_CLOSED_ISSUE_RETENTION_DAYS ?? "30", 10);
  const cutoffDate = new Date();
  cutoffDate.setDate(cutoffDate.getDate() - retentionDays);

  try {
    const due = {
      state: "closed" as const,
      closedAt: {
        lt: cutoffDate,
      },
    };
    // GroomingUndoSnapshot rows are live undo state, not derived history: the
    // guarded sync prune (#1587) refuses to delete an Issue that has them, and
    // this bulk path must not cascade them away either (#1736). Such issues
    // stay until the snapshots are cleared; the count keeps the skip visible.
    const heldCount = await prisma.issue.count({
      where: { ...due, groomingUndoSnapshots: { some: {} } },
    });
    const result = await prisma.issue.deleteMany({
      where: { ...due, groomingUndoSnapshots: { none: {} } },
    });

    return NextResponse.json({
      success: true,
      prunedCount: result.count,
      skippedWithUndoSnapshots: heldCount,
      retentionDays,
      cutoffDate: cutoffDate.toISOString(),
    });
  } catch (error) {
    return handleApiError("prune closed issues", error);
  }
}
