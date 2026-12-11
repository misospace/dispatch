-- #1770 review: durable invalidation and durable landing receipts for undo
-- snapshots.
--
-- `invalidated`: a discontinuous same-key landing tombstones the obsolete row
-- instead of deleting it. A failed delete would leave a stale row live while
-- the live value could match its after side again (an inverse would skip the
-- intervening decision), and a successful delete would let a later landing
-- re-create the key+dimension as though continuity had never broken.
--
-- `undoLandedAt`: written by the transaction that commits a run's local
-- groomer Issue update, so "which run last landed a step for this
-- application key" is settled atomically with the landing itself — a run that
-- commits its write but dies before completing still advances the receipt,
-- and a retained stale row becomes provably non-consumable.
--
-- Additive only; existing rows default to not-invalidated / never-stamped,
-- which is correct: pre-migration rows are covered by the receipt rule, not
-- by a stamp they never wrote.

-- AlterTable
ALTER TABLE "GroomingUndoSnapshot" ADD COLUMN "invalidated" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "GroomingRun" ADD COLUMN "undoLandedAt" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "GroomingRun_applicationKey_undoLandedAt_idx" ON "GroomingRun"("applicationKey", "undoLandedAt");
