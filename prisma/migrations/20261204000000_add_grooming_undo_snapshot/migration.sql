-- #1736: a typed before/after snapshot of one landed groomer mutation. The
-- hosted groomer already lets a plan run again (auto mode), but a run stores
-- only the labels it tried to write and the final outcome — not the exact
-- pre-state an operator would need to roll a change back. This table records
-- that pre-state.
--
-- One row per landed step of an application whose outcome is "applied" or
-- "partial": the label set, the lane (Issue.currentLane), and the persisted
-- reason the groomer changed. It is keyed by the application key plus the step
-- name, so the same application never records a step twice and a later undo
-- can read the exact before values instead of re-deriving them. The before and
-- after columns are nullable so an application that captured no pre-state
-- renders as "unavailable" rather than as a wrong value.
--
-- Additive only: a new table, no existing column dropped or re-typed, so a
-- database already at 20261129000000_add_pr_fix_review_conflict_flag applies
-- this cleanly and keeps every historical row.

-- CreateTable
CREATE TABLE "GroomingUndoSnapshot" (
    "id" TEXT NOT NULL,
    "applicationKey" TEXT NOT NULL,
    "groomingRunId" TEXT,
    "issueId" TEXT NOT NULL,
    "repoFullName" TEXT NOT NULL,
    "issueNumber" INTEGER NOT NULL,
    "stepName" TEXT NOT NULL,
    "outcome" TEXT NOT NULL,
    "labelsBefore" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "labelsAfter" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "laneBefore" TEXT,
    "laneAfter" TEXT,
    "reasonBefore" TEXT,
    "reasonAfter" TEXT,
    "provenance" TEXT NOT NULL DEFAULT 'hosted-groomer',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "GroomingUndoSnapshot_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "GroomingUndoSnapshot_applicationKey_stepName_key" ON "GroomingUndoSnapshot"("applicationKey", "stepName");

-- CreateIndex
CREATE INDEX "GroomingUndoSnapshot_issueId_createdAt_idx" ON "GroomingUndoSnapshot"("issueId", "createdAt");

-- CreateIndex
CREATE INDEX "GroomingUndoSnapshot_repoFullName_issueNumber_idx" ON "GroomingUndoSnapshot"("repoFullName", "issueNumber");

-- AddForeignKey
ALTER TABLE "GroomingUndoSnapshot" ADD CONSTRAINT "GroomingUndoSnapshot_issueId_fkey" FOREIGN KEY ("issueId") REFERENCES "Issue"("id") ON DELETE CASCADE ON UPDATE CASCADE;
