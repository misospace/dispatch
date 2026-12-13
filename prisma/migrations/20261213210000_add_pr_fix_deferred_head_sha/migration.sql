-- #1866: the deferred settlement's no-progress budget needs a baseline that
-- MOVES with the deferral. The attempt baseline (`attemptHeadSha`) cannot
-- serve: the deferred attempt is the one that produced the head, so the
-- comparison against it is permanently "advanced" and the budget never
-- accumulates. `deferredHeadSha` records the head observed at the last
-- deferred settlement, so consecutive deferrals measure the movement between
-- them. Null = no deferral on record.
ALTER TABLE "PrFixQueueItem" ADD COLUMN IF NOT EXISTS "deferredHeadSha" TEXT;
