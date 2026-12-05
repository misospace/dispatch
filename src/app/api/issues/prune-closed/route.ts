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
    // GroomingUndoSnapshot rows are undo state, not derived history: this bulk
    // path must not cascade them away while they are live (#1736). They stop
    // being live once they age past the same retention cutoff as their closed
    // issue — undoing a grooming mutation that old is out of scope — so they
    // are expired first, explicitly and counted (#1770 review). Without the
    // expiry a groomed closed issue would be held forever and the retention
    // job would stop reclaiming it; with it, a held issue is reclaimed once
    // its newest snapshot ages out, and the guarded sync prune (#1587) then
    // stops refusing it too.
    const expiredSnapshots = await prisma.groomingUndoSnapshot.deleteMany({
      where: {
        createdAt: { lt: cutoffDate },
        issue: { state: "closed", closedAt: { lt: cutoffDate } },
      },
    });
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
      expiredUndoSnapshots: expiredSnapshots.count,
      retentionDays,
      cutoffDate: cutoffDate.toISOString(),
    });
  } catch (error) {
    return handleApiError("prune closed issues", error);
  }
}
