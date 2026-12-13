-- Verify the #1797 demotion-deferral migration against the copy of the
-- production schema.
--
-- Run after the migration has been (re)deployed onto a database that already
-- carried the production schema and production-shaped PrFixQueueItem rows.
-- It proves:
-- 1. the three additive columns exist, are nullable, carry the right types,
--    and carry no default (a default would stamp every existing row at
--    deploy time. The stamp records an OBSERVED demotion deferral, and a
--    back-filled value would claim a deferral that was never observed),
-- 2. the pre-existing production-shaped rows survived the migration with
--    their values intact,
-- 3. the migration back-fills nothing, so every pre-existing row keeps a NULL
--    demotionDeferredReason, demotionDeferredAt, and demotionDeferredIssue,
-- 4. the migration record is present after the deploy.
--
-- The script only looks at the columns the migration adds and the rows it
-- must not touch. The companion verification
-- (scripts/verify-pr-fix-queue-item-structure-demotion-deferral.sql) compares
-- the whole table against the structure snapshot taken before the migration
-- ran, so a migration that damaged another column, index, or constraint
-- still fails the exercise.
DO $$
DECLARE
  seeded integer;
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'PrFixQueueItem'
      AND column_name = 'demotionDeferredReason'
      AND is_nullable = 'YES'
      AND data_type = 'text'
      AND column_default IS NULL
  ) THEN
    RAISE EXCEPTION 'PrFixQueueItem.demotionDeferredReason is missing, not nullable, not text, or carries a default';
  END IF;
  IF NOT EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'PrFixQueueItem'
      AND column_name = 'demotionDeferredAt'
      AND is_nullable = 'YES'
      AND data_type = 'timestamp without time zone'
      AND datetime_precision = 3
      AND column_default IS NULL
  ) THEN
    RAISE EXCEPTION 'PrFixQueueItem.demotionDeferredAt is missing, not nullable, not a timestamp(3), or carries a default';
  END IF;
  IF NOT EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'PrFixQueueItem'
      AND column_name = 'demotionDeferredIssue'
      AND is_nullable = 'YES'
      AND data_type = 'integer'
      AND column_default IS NULL
  ) THEN
    RAISE EXCEPTION 'PrFixQueueItem.demotionDeferredIssue is missing, not nullable, not an integer, or carries a default';
  END IF;

  SELECT count(*) INTO seeded FROM "PrFixQueueItem" WHERE "repo" = 'it-migrations/production-copy';
  IF seeded <> 3 THEN
    RAISE EXCEPTION 'expected 3 production-shaped rows after migration, found %', seeded;
  END IF;

  -- the migration back-fills nothing: no pre-existing row gained a stamp. The
  -- stamp records an OBSERVED deferral, so a back-filled value would hand
  -- every legacy PR-fix row a deferral instruction that was never seen.
  IF EXISTS (
    SELECT 1 FROM "PrFixQueueItem"
    WHERE "repo" = 'it-migrations/production-copy'
      AND ("demotionDeferredReason" IS NOT NULL OR "demotionDeferredAt" IS NOT NULL OR "demotionDeferredIssue" IS NOT NULL)
  ) THEN
    RAISE EXCEPTION 'the migration back-filled the demotion-deferral stamp onto pre-existing rows';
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
      AND "demotionDeferredReason" IS NULL
      AND "demotionDeferredAt" IS NULL
      AND "demotionDeferredIssue" IS NULL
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
      AND "demotionDeferredReason" IS NULL
      AND "demotionDeferredAt" IS NULL
      AND "demotionDeferredIssue" IS NULL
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
      AND "demotionDeferredReason" IS NULL
      AND "demotionDeferredAt" IS NULL
      AND "demotionDeferredIssue" IS NULL
  ) THEN
    RAISE EXCEPTION 'the legacy handed-out row lost shape';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM "_prisma_migrations" WHERE migration_name = '20261212000000_add_pr_fix_demotion_deferral'
  ) THEN
    RAISE EXCEPTION 'the migration record missing after deploy';
  END IF;
END
$$;
