-- #1689: merge-conflict marker on a live REVIEW_FEEDBACK row. A CONFLICTING
-- observation of a PR whose row already holds non-terminal review feedback
-- collapses into that row (review feedback supersedes the mechanical rebase
-- lane) and records this structured flag instead of rewriting the row's
-- type/reason/feedback:
--
-- "conflictState"      the observed conflict state, literal "CONFLICTING"
--                      while the marker is live.
-- "conflictHeadSha"    the PR head SHA at the observation (null when the
--                      observation carried no head).
-- "conflictFlaggedAt"  wall-clock stamp of the latest CONFLICTING observation
--                      that recorded the marker.
--
-- Additive only: new nullable columns, no existing column drop or type
-- change, so `prisma migrate deploy` is safe against a database already at
-- 20261120000000_add_pr_fix_rebase_episode.

ALTER TABLE "PrFixQueueItem" ADD COLUMN "conflictState" TEXT;
ALTER TABLE "PrFixQueueItem" ADD COLUMN "conflictHeadSha" TEXT;
ALTER TABLE "PrFixQueueItem" ADD COLUMN "conflictFlaggedAt" TIMESTAMP(3);
