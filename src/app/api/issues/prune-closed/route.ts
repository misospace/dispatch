import { NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { handleApiError } from "@/lib/api-errors";
import { prisma } from "@/lib/prisma";
import { authorizeRequest, authErrorResponse } from "@/lib/auth";
import { enforceRateLimit } from "@/lib/rate-limit";

const RATE_LIMIT = { limit: 10, windowMs: 60_000 };

// #1775: the bulk retention delete must not cascade live state. The guarded
// sync prune (src/lib/issue-sync.ts deleteIssue) refuses to delete an issue
// carrying any live-state dependent; this pass excludes the same set instead
// of cascading it. Derived history (IssueLifecycleEvent, IssueLane) goes with
// the row and nullable links (AuditLog, CapacityHandoff) survive the delete,
// so neither excludes a candidate.
//
// Lock-then-count shape: the FOR UPDATE read locks every candidate row, and a
// dependent insert takes a FOR KEY SHARE lock on the parent that conflicts
// with FOR UPDATE — so no dependent insert can commit while this transaction
// runs, and the dependent counts cannot miss an in-flight insert. READ
// COMMITTED is pinned (as in the sync prune) so each statement reads a fresh
// snapshot, independent of the server default isolation level.
const CANDIDATE_BATCH = 500;

function chunk<T>(items: T[], size: number): T[][] {
  const batches: T[][] = [];
  for (let i = 0; i < items.length; i += size) batches.push(items.slice(i, i + size));
  return batches;
}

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
    const result = await prisma.$transaction(
      async (tx) => {
        const candidates = await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM "Issue"
          WHERE state = 'closed' AND "closedAt" < ${cutoffDate}
          FOR UPDATE
        `;
        const candidateIds = candidates.map((candidate) => candidate.id);
        if (candidateIds.length === 0) {
          return { prunedCount: 0, excludedCount: 0 };
        }

        // The live-state dependent set the sync prune refuses on (#1775):
        // work in flight or already recorded, coordination state, and policy
        // parks. Keep in sync with the deleteIssue classification in
        // src/lib/issue-sync.ts.
        const dependentIdBatches = await Promise.all(
          chunk(candidateIds, CANDIDATE_BATCH).flatMap((batch) => [
            tx.agentRun.findMany({ where: { issueId: { in: batch } }, distinct: ["issueId"], select: { issueId: true } })
              .then((rows) => rows.map((row) => row.issueId).filter((id): id is string => id !== null)),
            tx.agentWork.findMany({ where: { issueId: { in: batch } }, distinct: ["issueId"], select: { issueId: true } })
              .then((rows) => rows.map((row) => row.issueId).filter((id): id is string => id !== null)),
            tx.lease.findMany({ where: { issueId: { in: batch } }, distinct: ["issueId"], select: { issueId: true } })
              .then((rows) => rows.map((row) => row.issueId)),
            tx.groomingRun.findMany({ where: { issueId: { in: batch } }, distinct: ["issueId"], select: { issueId: true } })
              .then((rows) => rows.map((row) => row.issueId)),
            tx.groomingApplication.findMany({ where: { issueId: { in: batch } }, distinct: ["issueId"], select: { issueId: true } })
              .then((rows) => rows.map((row) => row.issueId)),
            tx.issueMutationGuard.findMany({ where: { issueId: { in: batch } }, distinct: ["issueId"], select: { issueId: true } })
              .then((rows) => rows.map((row) => row.issueId)),
            tx.groomerPendingReply.findMany({ where: { issueId: { in: batch } }, distinct: ["issueId"], select: { issueId: true } })
              .then((rows) => rows.map((row) => row.issueId)),
            tx.issueHandoffSettlement.findMany({ where: { issueId: { in: batch } }, distinct: ["issueId"], select: { issueId: true } })
              .then((rows) => rows.map((row) => row.issueId)),
            tx.ownershipReleaseIntent.findMany({ where: { issueId: { in: batch } }, distinct: ["issueId"], select: { issueId: true } })
              .then((rows) => rows.map((row) => row.issueId)),
            tx.ownershipReconcileCandidate.findMany({ where: { issueId: { in: batch } }, distinct: ["issueId"], select: { issueId: true } })
              .then((rows) => rows.map((row) => row.issueId)),
            tx.groomingChildClaim.findMany({ where: { parentIssueId: { in: batch } }, distinct: ["parentIssueId"], select: { parentIssueId: true } })
              .then((rows) => rows.map((row) => row.parentIssueId)),
            tx.noPrConclusion.findMany({ where: { issueId: { in: batch } }, distinct: ["issueId"], select: { issueId: true } })
              .then((rows) => rows.map((row) => row.issueId)),
            tx.blockedExternalPark.findMany({ where: { issueId: { in: batch } }, distinct: ["issueId"], select: { issueId: true } })
              .then((rows) => rows.map((row) => row.issueId)),
          ]),
        );
        const excluded = new Set<string>();
        for (const ids of dependentIdBatches) {
          for (const id of ids) excluded.add(id);
        }

        // Batched so every IN list stays under Postgres' parameter limit.
        const prunedIds = candidateIds.filter((id) => !excluded.has(id));
        const deletions = await Promise.all(
          chunk(prunedIds, CANDIDATE_BATCH).map((batch) => tx.issue.deleteMany({ where: { id: { in: batch } } })),
        );
        return {
          prunedCount: deletions.reduce((sum, deletion) => sum + deletion.count, 0),
          excludedCount: excluded.size,
        };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
    );

    return NextResponse.json({
      success: true,
      prunedCount: result.prunedCount,
      excludedCount: result.excludedCount,
      retentionDays,
      cutoffDate: cutoffDate.toISOString(),
    });
  } catch (error) {
    return handleApiError("prune closed issues", error);
  }
}