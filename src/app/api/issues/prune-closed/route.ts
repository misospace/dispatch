import { NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { errorResponse, handleApiError } from "@/lib/api-errors";
import { prisma } from "@/lib/prisma";
import { authorizeRequest, authErrorResponse } from "@/lib/auth";
import { enforceRateLimit } from "@/lib/rate-limit";

const RATE_LIMIT = { limit: 10, windowMs: 60_000 };

// #1828: the retention setting must be a whole day count — parseInt("abc") is
// NaN and an out-of-range value overflows Date, both surfacing as an invalid
// cutoff instead of an actionable configuration error, so resolve it fail-closed.
const DEFAULT_RETENTION_DAYS = 30;
const MAX_RETENTION_DAYS = 36_500; // 100 years

type RetentionResolution =
  | { ok: true; days: number }
  | { ok: false; message: string };

function resolveRetentionDays(): RetentionResolution {
  const raw = process.env.DISPATCH_CLOSED_ISSUE_RETENTION_DAYS;
  // Blank falls back like unset, matching the repo's blank-means-unset convention.
  if (raw === undefined || raw.trim() === "") {
    return { ok: true, days: DEFAULT_RETENTION_DAYS };
  }
  const trimmed = raw.trim();
  const invalid = (reason: string) => ({
    ok: false as const,
    message: `Invalid DISPATCH_CLOSED_ISSUE_RETENTION_DAYS "${trimmed}": ${reason}. Expected a whole number of days from 1 to ${MAX_RETENTION_DAYS}; unset defaults to ${DEFAULT_RETENTION_DAYS}.`,
  });
  if (!/^[0-9]+$/.test(trimmed)) {
    return invalid("it is not a whole number");
  }
  const days = Number(trimmed);
  if (!Number.isSafeInteger(days) || days < 1 || days > MAX_RETENTION_DAYS) {
    return invalid(`it is outside the accepted range 1-${MAX_RETENTION_DAYS}`);
  }
  return { ok: true, days };
}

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
// flight or already recorded, undo state, coordination state, and policy
// parks. Keep in sync with the deleteIssue classification in
// src/lib/issue-sync.ts. Derived history (IssueLifecycleEvent, IssueLane)
// goes with the row and nullable links (AuditLog, CapacityHandoff) survive
// the delete, so neither excludes a candidate.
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
  (tx, ids) => tx.groomingUndoSnapshot.findMany({ where: { issueId: { in: ids } }, distinct: ["issueId"], select: { issueId: true } })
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

  // #1828: a bad retention setting must fail before the transaction opens.
  const retention = resolveRetentionDays();
  if (!retention.ok) {
    console.error(retention.message);
    return errorResponse(retention.message, 500);
  }
  const retentionDays = retention.days;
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

        // GroomingUndoSnapshot rows are undo state, not derived history:
        // this bulk path must not cascade them away while they are live
        // (#1736). They stop being live once they age past the same
        // retention cutoff as their closed issue, so they are expired
        // first, explicitly and counted (#1770 review): without it a
        // groomed closed issue would be held forever, and with it a held
        // issue is reclaimed once its newest snapshot ages out and the
        // guarded sync prune (#1587) stops refusing it too. Inside the
        // transaction so a timeout rolls the expiry back with the pass;
        // every eligible snapshot hangs off a locked candidate, so the
        // count cannot miss an in-flight write.
        const expiredSnapshots = await tx.groomingUndoSnapshot.deleteMany({
          where: {
            createdAt: { lt: cutoffDate },
            issue: { state: "closed", closedAt: { lt: cutoffDate } },
          },
        });
        if (candidateIds.length === 0) {
          return { prunedCount: 0, excludedCount: 0, expiredUndoSnapshots: expiredSnapshots.count };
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
        return { prunedCount, excludedCount: excluded.size, expiredUndoSnapshots: expiredSnapshots.count };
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
      expiredUndoSnapshots: result.expiredUndoSnapshots,
      retentionDays,
      cutoffDate: cutoffDate.toISOString(),
    });
  } catch (error) {
    return handleApiError("prune closed issues", error);
  }
}
