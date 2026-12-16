-- #1871: the review-owned wait needs a durable settlement identity the enqueue
-- #940 tombstone net can read. A head move alone must never make a FIXED
-- tombstone trusted: only a positively established wait (authoritative
-- configured-reviewer approval at the candidate head + proven green CI) does.
-- `reviewWaitHeadSha` records the candidate head the wait was established at;
-- null = no wait on record. Cleared by every fresh attempt and terminal
-- disposition, so a reopened row re-earns the wait on fresh proof.
ALTER TABLE "PrFixQueueItem" ADD COLUMN IF NOT EXISTS "reviewWaitHeadSha" TEXT;
