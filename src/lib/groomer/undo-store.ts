/**
 * The Prisma-backed store and the GitHub adapter behind the undo ports
 * (dispatch#1738). The undo logic itself stays free of Prisma and of the
 * GitHub client, so it can be exercised without either.
 */

import { fetchIssueLabels, addIssueLabel, removeIssueLabel } from "@/lib/github";
import { fencedWriteTimeoutForCalls, withIssueMutationGuard } from "@/lib/issue-mutation-guard";
import { findActiveLeasesForIssue } from "@/lib/lease";
import { prisma } from "@/lib/prisma";
import { makePrismaApplicationStore, resolveLatestLandingRunId } from "./mutation-applier";
import type { UndoGitHub, UndoIssueRestoreResult, UndoMutationGuard, UndoStore } from "./undo";

/**
 * Hard bound on rows one receipt lookup reads (#1738 review). The query filter
 * already matches only settled-receipt rows, so the page bound is a ceiling
 * against pathological data, not the thing that can hide a receipt. The
 * matching index is tracked separately (dispatch#1857).
 */
export const UNDO_RECEIPT_SCAN_LIMIT = 100;

/**
 * The exact substring a settled undo receipt's notes JSON starts with. Both
 * writers of `groomer_undo` rows — the executor and the reconciliation —
 * serialize `applicationKey` first and `outcome` second, so this matches only
 * this key's settled rows. Failed and partial attempts (whose free-text note
 * cannot match: quotes inside a JSON string value are escaped) never crowd a
 * receipt out of the page, and a repeat undo can still find it (#1738 review).
 * If a future writer ever reorders these keys, the match goes silent in the
 * safe direction: a missed receipt only re-records a reconciliation row, never
 * a second mutation.
 */
function settledReceiptNeedle(applicationKey: string, outcome: "complete" | "already_undone"): string {
  return `"applicationKey":"${applicationKey}","outcome":"${outcome}"`;
}

export function makeUndoStore(client: typeof prisma): UndoStore {
  return {
    async findApplication(applicationKey) {
      return client.groomingApplication.findUnique({
        where: { applicationKey },
        select: {
          applicationKey: true,
          issueId: true,
          repoFullName: true,
          issueNumber: true,
          status: true,
          steps: true,
          attempts: true,
          updatedAt: true,
        },
      });
    },
    async listSnapshots(applicationKey) {
      return client.groomingUndoSnapshot.findMany({
        where: { applicationKey },
        select: {
          stepName: true,
          outcome: true,
          labelsBefore: true,
          labelsAfter: true,
          laneBefore: true,
          laneAfter: true,
          reasonBefore: true,
          reasonAfter: true,
          invalidated: true,
          groomingRunId: true,
        },
      });
    },
    async latestLandingRunId(applicationKey) {
      // The key's landing receipts, newest first. A tied stamp is
      // unrecoverable, so the shared resolver fails closed on it.
      const landed = await client.groomingRun.findMany({
        where: { applicationKey, undoLandedAt: { not: null } },
        orderBy: [{ undoLandedAt: "desc" }, { id: "asc" }],
        take: 2,
        select: { id: true, undoLandedAt: true },
      });
      return resolveLatestLandingRunId(landed);
    },
    async readIssue(issueId) {
      return client.issue.findUnique({
        where: { id: issueId },
        select: {
          currentLane: true,
          needsInfoReason: true,
          blockedReason: true,
          notReadyReason: true,
        },
      });
    },
    async restoreIssue(restore) {
      // The locked write (#1738 review), the same pattern as the groomer's
      // own landing write (run.ts `updateIssueWithUndoSnapshots`): the row
      // lock makes the revalidation and the update see one row version, so a
      // concurrent writer serializes behind this transaction instead of
      // having its decision silently overwritten. No network call happens
      // inside — the GitHub writes already landed by the time this runs.
      return client.$transaction(async (tx): Promise<UndoIssueRestoreResult> => {
        await tx.$queryRaw`SELECT id FROM "Issue" WHERE id = ${restore.issueId} FOR UPDATE`;
        const issue = await tx.issue.findUnique({
          where: { id: restore.issueId },
          select: { currentLane: true, needsInfoReason: true, blockedReason: true, notReadyReason: true },
        });
        if (!issue) return { status: "refused", reason: "issue_missing" };
        // Every touched column must still hold the value the plan read: a
        // column that moved was written by somebody else in the meantime.
        for (const column of restore.columns) {
          const live = (issue as Record<string, string | null>)[column.column] ?? null;
          if (live !== column.expectedSource) return { status: "refused", reason: "drift" };
        }
        // The landing receipt revalidation: a newer landing for this key (or
        // an unrecoverable tie) means the snapshots describe a pre-state an
        // intervening write already replaced.
        const landed = await tx.groomingRun.findMany({
          where: { applicationKey: restore.applicationKey, undoLandedAt: { not: null } },
          orderBy: [{ undoLandedAt: "desc" }, { id: "asc" }],
          take: 2,
          select: { id: true, undoLandedAt: true },
        });
        const latestLandingRunId = resolveLatestLandingRunId(landed);
        if (restore.landingRunId === null || latestLandingRunId !== restore.landingRunId) {
          return { status: "refused", reason: "stale_receipt" };
        }
        const data: Record<string, unknown> = {};
        for (const column of restore.columns) data[column.column] = column.restore;
        await tx.issue.update({ where: { id: restore.issueId }, data });
        return { status: "written" };
      });
    },
    async createAuditLog(entry) {
      const row = await client.auditLog.create({ data: { ...entry } });
      return row.id;
    },
    async listUndoAuditNotes(issueId, applicationKey) {
      // Settled receipts only (#1738 review): the filter matches the exact
      // receipt prefix of this key's complete/already_undone rows, so a pile
      // of newer failed attempts cannot push a real receipt past the page and
      // a repeat undo converges to already_undone without writing anything.
      // The keyed page stays newest-first, and the reader still parses and
      // verifies each row, failing closed on anything unreadable.
      const rows = await client.auditLog.findMany({
        where: {
          action: "groomer_undo",
          issueId,
          OR: [
            { notes: { contains: settledReceiptNeedle(applicationKey, "complete") } },
            { notes: { contains: settledReceiptNeedle(applicationKey, "already_undone") } },
          ],
        },
        orderBy: { createdAt: "desc" },
        take: UNDO_RECEIPT_SCAN_LIMIT,
        select: { notes: true },
      });
      return rows.map((row) => row.notes);
    },
    async findActiveLeases(issueId) {
      const leases = (await findActiveLeasesForIssue(issueId)) as Array<{ agentName?: string | null }>;
      return leases.map((lease) => ({ agentName: lease.agentName ?? null }));
    },
  };
}

export function makeUndoGitHub(): UndoGitHub {
  return {
    fetchLabels: fetchIssueLabels,
    addLabel: addIssueLabel,
    removeLabel: removeIssueLabel,
  };
}

/**
 * The issue mutation guard port (#1738 review): the undo takes the same
 * per-issue coordination point claims, lease writes, assignments and
 * releases take, so it neither races a live mutation nor lets one start
 * underneath it. Its GitHub label writes additionally run inside the
 * guard's fenced remote-write region, so the guard row's lock is held
 * across them and a taken-over anchor is detected. A leaked throw
 * propagates — the guard's fail-closed posture deletes the anchor for an
 * operation without a resume branch.
 */
export const undoMutationGuard: UndoMutationGuard = {
  withGuard: async (issueId, operation, fn) => {
    const guarded = await withIssueMutationGuard({ issueId, operation }, async (_tx, context) => ({
      complete: true,
      value: await fn({
        run: (write, callCount) =>
          // The region's budget must dominate every mutating forge call it
          // carries: the undo's label writes are one call per label.
          context.runFencedRemoteWrite(write, { timeoutMs: fencedWriteTimeoutForCalls(callCount) }),
      }),
    }));
    if (guarded.status === "busy") return { status: "busy" };
    return { status: "completed", value: guarded.value };
  },
};

/** The wiring the undo route uses: the store, the GitHub adapter, the lock. */
export const undoStore = makeUndoStore(prisma);
export const undoGitHub = makeUndoGitHub();
export const undoApplicationStore = makePrismaApplicationStore(prisma);