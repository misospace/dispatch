/**
 * The Prisma-backed store and the GitHub adapter behind the undo ports
 * (dispatch#1738). The undo logic itself stays free of Prisma and of the
 * GitHub client, so it can be exercised without either.
 */

import { fetchIssueLabels, addIssueLabel, removeIssueLabel } from "@/lib/github";
import { findActiveLeasesForIssue } from "@/lib/lease";
import { prisma } from "@/lib/prisma";
import { makePrismaApplicationStore, resolveLatestLandingRunId } from "./mutation-applier";
import type { UndoGitHub, UndoStore } from "./undo";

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
    async writeIssue(issueId, data) {
      await client.issue.update({ where: { id: issueId }, data });
    },
    async createAuditLog(entry) {
      const row = await client.auditLog.create({ data: { ...entry } });
      return row.id;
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

/** The wiring the undo route uses: the store, the GitHub adapter, the lock. */
export const undoStore = makeUndoStore(prisma);
export const undoGitHub = makeUndoGitHub();
export const undoApplicationStore = makePrismaApplicationStore(prisma);
