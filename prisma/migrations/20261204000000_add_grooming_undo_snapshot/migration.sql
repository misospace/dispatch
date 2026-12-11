-- #1736: a typed before/after snapshot of one landed groomer mutation. The
-- hosted groomer already lets a plan run again (auto mode), but a run stores
-- only the labels it tried to write and the final outcome — not the exact
-- pre-state an operator would need to roll a change back. This table records
-- that pre-state.
--
-- One row per landed dimension: the label set, the lane (Issue.currentLane),
-- and each persisted reason column ("reason:<column>") the groomer actually
-- moved. The labels row is recorded at the applier's confirmed GitHub write;
-- the lane and reason rows are recorded atomically with the local Issue update
-- that lands them, so a row never describes an intended write that did not
-- land. Keyed by the application key plus the step name: a re-apply refreshes
-- the after side only, so a later undo reads the original before values and a
-- retry that lands more never leaves a stale after behind. The lane and reason
-- before/after columns are nullable so a dimension with an unreadable pre-state
-- is simply absent rather than recorded as a wrong value; the label arrays are
-- NOT NULL and default to empty, matching the Prisma model: both writers always
-- land a concrete label set, so an empty array means "no labels", never
-- "unknown".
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
    "labelsBefore" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "labelsAfter" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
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
