-- Verify the #1871 review-wait-head-sha migration against the copy of the
-- production schema.
--
-- Run after the migration has been (re)deployed onto a database that already
-- carried the production schema and production-shaped PrFixQueueItem rows.
-- It proves:
-- 1. the additive column exists, is nullable, carries the right type, and
--    carries no default (a default would stamp every existing row at deploy
--    time. The column records an OBSERVED review-owned wait candidate head,
--    and a back-filled value would hand every legacy PR-fix row a trusted
--    tombstone that was never proven),
-- 2. the pre-existing production-shaped rows survived the migration with
--    their values intact,
-- 3. the migration back-fills nothing, so every pre-existing row keeps a
--    NULL reviewWaitHeadSha,
-- 4. the migration record is present after the deploy.
--
-- The script only looks at the column the migration adds and the rows it
-- must not touch. The companion verification
-- (scripts/verify-pr-fix-queue-item-structure-review-wait-head-sha.sql)
-- compares the whole table against the structure snapshot taken before the
-- migration ran, so a migration that damaged another column, index, or
-- constraint still fails the exercise.
DO $$
DECLARE
  seeded integer;
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'PrFixQueueItem'
      AND column_name = 'reviewWaitHeadSha'
      AND is_nullable = 'YES'
      AND data_type = 'text'
      AND column_default IS NULL
  ) THEN
    RAISE EXCEPTION 'PrFixQueueItem.reviewWaitHeadSha is missing, not nullable, not text, or carries a default';
  END IF;

  SELECT count(*) INTO seeded FROM "PrFixQueueItem" WHERE "repo" = 'it-migrations/production-copy';
  IF seeded <> 3 THEN
    RAISE EXCEPTION 'expected 3 production-shaped rows after migration, found %', seeded;
  END IF;

  -- the migration back-fills nothing: no pre-existing row gained a wait
  -- candidate head. The column records an OBSERVED wait proof, so a
  -- back-filled value would hand every legacy PR-fix row a trusted tombstone
  -- that was never proven (#1871: a head move alone never makes a tombstone
  -- trusted).
  IF EXISTS (
    SELECT 1 FROM "PrFixQueueItem"
    WHERE "repo" = 'it-migrations/production-copy'
      AND "reviewWaitHeadSha" IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'the migration back-filled the review-wait candidate head onto pre-existing rows';
  END IF;

  -- the legacy queued row survived values intact.
  IF NOT EXISTS (
    SELECT 1
    FROM "PrFixQueueItem"
    WHERE "id" = 'prfix-legacy-queued'
      AND "repo" = 'it-migrations/production-copy'
      AND "pr" = 11
      AND "issue" = 101
      AND "lane" = 'NORMAL'
      AND "type" = 'OTHER'
      AND "status" = 'QUEUED'
      AND "generation" = 1
      AND "fixAttempts" = 1
      AND "author" = 'legacy-pr-author-n'
      AND "agentHandouts" = ARRAY[]::TEXT[]
      AND "dispatchedGeneration" IS NULL
      AND "reviewWaitHeadSha" IS NULL
  ) THEN
    RAISE EXCEPTION 'the legacy queued row lost its shape';
  END IF;

  -- the legacy escalated row survived its re-enqueued generation intact.
  IF NOT EXISTS (
    SELECT 1
    FROM "PrFixQueueItem"
    WHERE "id" = 'prfix-legacy-escalated'
      AND "repo" = 'it-migrations/production-copy'
      AND "pr" = 12
      AND "issue" = 102
      AND "lane" = 'ESCALATED'
      AND "type" = 'REVIEW_FEEDBACK'
      AND "generation" = 3
      AND "fixAttempts" = 3
      AND "author" = 'legacy-pr-author-e'
      AND "agentHandouts" = ARRAY[]::TEXT[]
      AND "reviewWaitHeadSha" IS NULL
  ) THEN
    RAISE EXCEPTION 'the legacy escalated row lost its shape';
  END IF;

  -- the legacy handed-out row survived its whole hand-out shape intact.
  IF NOT EXISTS (
    SELECT 1
    FROM "PrFixQueueItem"
    WHERE "id" = 'prfix-legacy-handed-out'
      AND "repo" = 'it-migrations/production-copy'
      AND "pr" = 13
      AND "issue" = 103
      AND "generation" = 2
      AND "fixAttempts" = 2
      AND "agentHandouts" = ARRAY['legacy-worker@2']::TEXT[]
      AND "handoutAcks" = ARRAY['legacy-worker@2']::TEXT[]
      AND array_length("handoutAckTimes", 1) = 1
      AND "handoutReceipts" = ARRAY['hnd_deadbeefdeadbeefdeadbeef@legacy-worker@2']::TEXT[]
      AND "dispatchedGeneration" = 2
      AND "dispatchedAt" IS NOT NULL
      AND "reviewWaitHeadSha" IS NULL
  ) THEN
    RAISE EXCEPTION 'the legacy handed-out row lost shape';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM "_prisma_migrations" WHERE migration_name = '20261216000000_add_pr_fix_review_wait_head_sha'
  ) THEN
    RAISE EXCEPTION 'the migration record missing after deploy';
  END IF;
END
$$;