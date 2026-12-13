/**
 * Read-only persistence for the groomer undo preview (dispatch#1737).
 *
 * Every query here is a plain read: the preview never claims a key, never
 * writes an audit row and never updates the issue. The live labels come from
 * GitHub, because a label set that only the Dispatch cache knows is not
 * evidence of what an undo would change.
 */

import { fetchIssueLabels } from "@/lib/github";
import { prisma } from "@/lib/prisma";
import type { UndoPreviewIssueState, UndoPreviewRun, UndoPreviewSnapshotRow } from "./undo-preview";

export interface UndoPreviewStore {
  findApplication(applicationKey: string): Promise<{
    applicationKey: string;
    issueId: string;
    repoFullName: string;
    issueNumber: number;
    status: string;
    /** The applier's recorded steps: the landed-structural gate reads them. */
    steps: unknown;
    groomingRunId: string | null;
  } | null>;
  listLandingRuns(applicationKey: string): Promise<UndoPreviewRun[]>;
  listSnapshots(applicationKey: string): Promise<UndoPreviewSnapshotRow[]>;
  readIssue(issueId: string): Promise<UndoPreviewIssueState | null>;
}

export function makeUndoPreviewStore(client: typeof prisma): UndoPreviewStore {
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
          groomingRunId: true,
        },
      });
    },
    async listLandingRuns(applicationKey) {
      // The two newest landing receipts are enough: the newest names the run
      // whose snapshots are consumable, and the second one is what a tie
      // between the two newest stamps is detected from.
      return client.groomingRun.findMany({
        where: { applicationKey, undoLandedAt: { not: null } },
        orderBy: [{ undoLandedAt: "desc" }, { id: "asc" }],
        take: 2,
        select: { id: true, mode: true, dryRun: true, applyOutcome: true, undoLandedAt: true },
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
  };
}

export interface UndoPreviewGitHub {
  /** The issue's live labels; null when GitHub could not be read. */
  fetchLabels(repoFullName: string, issueNumber: number): Promise<string[] | null>;
}

export function makeUndoPreviewGitHub(): UndoPreviewGitHub {
  return { fetchLabels: fetchIssueLabels };
}

export const undoPreviewStore: UndoPreviewStore = makeUndoPreviewStore(prisma);

export const undoPreviewGitHub: UndoPreviewGitHub = makeUndoPreviewGitHub();
