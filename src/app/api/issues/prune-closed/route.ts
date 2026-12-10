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
// of cascading it (see DEPENDENT_LOOKUPS).
//
// Lock-then-count shape: the FOR UPDATE read locks every candidate row, and a
// dependent insert takes a FOR KEY SHARE lock on the parent that conflicts
// with FOR UPDATE — so no dependent insert can commit while this transaction
// runs, and the dependent counts cannot miss an in-flight insert. READ
// COMMITTED is pinned (as in the sync prune) so each statement reads a fresh
// snapshot, independent of the server default isolation level.
const CANDIDATE_BATCH = 500;

// Prisma interactive transactions default to a 5s timeout, which a large
// first pass (a retention backlog × per-batch lookups) could exceed and then
// fail the whole pass until the next scheduled run. Raised explicitly; the
// sequential statement order below keeps each pass well inside it at normal
// volumes, and a genuine timeout rolls the pass back whole (no partial
// delete) rather than corrupting state.
const PRUNE_TRANSACTION_TIMEOUT_MS = 120_000;

// The live-state dependent set the sync prune refuses on (#1775): work in
// flight or already recorded, coordination state, and policy parks. Keep in
// sync with the deleteIssue classification in src/lib/issue-sync.ts.
// Derived history (IssueLifecycleEvent, IssueLane) goes with the row and
// nullable links (AuditLog, CapacityHandoff) survive the delete, so neither
// excludes a candidate.
type DependentLookup = (
  tx: Prisma.TransactionClient,
  ids: string[],
) => Promise<Array<string | null>>;

const DEPENDENT_LOOKUPS: DependentLookup[] = [
  (tx, ids) => tx.agentRun.findMany({ where: { issueId: { in: ids } }, distinct: ["issueId"], select: { issueId: true } })
    .then((rows) => rows.map((row) => row.issueId)),
  (tx, ids) => tx.agentWork.findMany({ where: { issueId: { in: ids } }, distinct: ["issueId"], select: { issueId: true } })
    .then((rows) => rows.map((row) => row.issueId)),
  (tx, ids) => tx.lease.findMany({ where: { issueId: { in: ids } }, distinct: ["issueId"], select: { issueId: true } })
    .then((rows) => rows.map((row) => row.issueId)),
  (tx, ids) => tx.groomingRun.findMany({ where: { issueId: { in: ids } }, distinct: ["issueId"], select: { issueId: true } })
    .then((rows) => rows.map((row) => row.issueId)),
  (tx, ids) => tx.groomingApplication.findMany({ where: { issueId: { in: ids } }, distinct: ["issueId"], select: { issueId: true } })
    .then((rows) => rows.map((row) => row.issueId)),
  (tx, ids) => tx.issueMutationGuard.findMany({ where: { issueId: { in: ids } }, distinct: ["issueId"], select: { issueId: true } })
    .then((rows) => rows.map((row) => row.issueId)),
  (tx, ids) => tx.groomerPendingReply.findMany({ where: { issueId: { in: ids } }, distinct: ["issueId"], select: { issueId: true } })
    .then((rows) => rows.map((row) => row.issueId)),
  (tx, ids) => tx.issueHandoffSettlement.findMany({ where: { issueId: { in: ids } }, distinct: ["issueId"], select: { issueId: true } })
    .then((rows) => rows.map((row) => row.issueId)),
  (tx, ids) => tx.ownershipReleaseIntent.findMany({ where: { issueId: { in: ids } }, distinct: ["issueId"], select: { issueId: true } })
    .then((rows) => rows.map((row) => row.issueId)),
  (tx, ids) => tx.ownershipReconcileCandidate.findMany({ where: { issueId: { in: ids } }, distinct: ["issueId"], select: { issueId: true } })
    .then((rows) => rows.map((row) => row.issueId)),
  (tx, ids) => tx.groomingChildClaim.findMany({ where: { parentIssueId: { in: ids } }, distinct: ["parentIssueId"], select: { parentIssueId: true } })
    .then((rows) => rows.map((row) => row.parentIssueId)),
  (tx, ids) => tx.noPrConclusion.findMany({ where: { issueId: { in: ids } }, distinct: ["issueId"], select: { issueId: true } })
    .then((rows) => rows.map((row) => row.issueId)),
  (tx, ids) => tx.blockedExternalPark.findMany({ where: { issueId: { in: ids } }, distinct: ["issueId"], select: { issueId: true } })
    .then((rows) => rows.map((row) => row.issueId)),
];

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

        // Sequential, never fanned out: an interactive transaction is pinned
        // to one connection, so Promise.all buys no parallelism while piling
        // unbounded queued statements onto the lock-holding transaction.
        const excluded = new Set<string>();
        for (const batch of chunk(candidateIds, CANDIDATE_BATCH)) {
          for (const lookup of DEPENDENT_LOOKUPS) {
            for (const id of await lookup(tx, batch)) {
              if (id !== null) excluded.add(id);
            }
          }
        }

        // Batched so every IN list stays under Postgres' parameter limit.
        const prunedIds = candidateIds.filter((id) => !excluded.has(id));
        let prunedCount = 0;
        for (const batch of chunk(prunedIds, CANDIDATE_BATCH)) {
          const deletion = await tx.issue.deleteMany({ where: { id: { in: batch } } });
          prunedCount += deletion.count;
        }
        return { prunedCount, excludedCount: excluded.size };
      },
      {
        isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
        timeout: PRUNE_TRANSACTION_TIMEOUT_MS,
      },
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
