-- #1797: durable record of a #1713 escalation-demotion deferral on a PR-fix row.
--
-- The #1713 demotion defers the WHOLE demotion when a linked escalation row would
-- land on the default lane with no claimant (`claimant-unresolved`), and the
-- issue stays escalation-classified as the eligibility marker. Nothing surfaced
-- that stall, so an operator could not see which row to fix.
--
-- "demotionDeferredReason" the machine-readable deferral reason, written only
--                      for "claimant-unresolved".
-- "demotionDeferredAt"     wall-clock stamp of that deferral; the Needs Attention
--                      item's age.
-- "demotionDeferredIssue"  the issue the deferral was holding. A held row can
--                      carry a NULL stored `issue` (the demotion input knows the
--                      issue), so the stamp names it for the Needs Attention
--                      join.
--
-- Observation only: none of the three columns gates the demotion, and a
-- successful row transfer clears all three. Additive only — new nullable
-- columns, no drop or type change — so `prisma migrate deploy` is safe against
-- an existing database.

ALTER TABLE "PrFixQueueItem" ADD COLUMN "demotionDeferredReason" TEXT;
ALTER TABLE "PrFixQueueItem" ADD COLUMN "demotionDeferredAt" TIMESTAMP(3);
ALTER TABLE "PrFixQueueItem" ADD COLUMN "demotionDeferredIssue" INTEGER;
