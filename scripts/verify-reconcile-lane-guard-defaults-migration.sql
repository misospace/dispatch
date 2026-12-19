-- Verify the #1860 lane/guard defaults reconciliation migration.
--
-- Run after the full migration history has been deployed. It proves:
--   1. the four reconciled columns exist, so the absence check below cannot
--      pass vacuously on a typo;
--   2. the four drifted database defaults are actually absent — the earlier
--      migrations still CREATE them (IssueLane id/lane/confidence in the
--      20260516010000 rebuild, IssueMutationGuard.updatedAt in the
--      20261021000000 ADD COLUMN), so this only holds if the DROP DEFAULT
--      statements ran;
--   3. the three TIMESTAMPTZ(6) columns still carry the live shape that the
--      @db.Timestamptz(6) annotations now record. The annotations are only as
--      good as the type they describe: #1860 chose the annotations over a SET
--      DATA TYPE, so a later conversion would leave them describing a shape
--      the database no longer has. Requiring an exact count of three also
--      covers existence, so a typo cannot pass vacuously;
--   4. the migration record landed.
DO $$
BEGIN
  IF (
    SELECT count(*)
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND (
        (table_name = 'IssueLane' AND column_name IN ('id', 'lane', 'confidence'))
        OR (table_name = 'IssueMutationGuard' AND column_name = 'updatedAt')
      )
  ) <> 4 THEN
    RAISE EXCEPTION 'one of the four reconciled columns is missing';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM pg_attribute att
    JOIN pg_class tbl ON tbl.oid = att.attrelid
    JOIN pg_namespace ns ON ns.oid = tbl.relnamespace
    WHERE ns.nspname = 'public'
      AND (
        (tbl.relname = 'IssueLane' AND att.attname IN ('id', 'lane', 'confidence'))
        OR (tbl.relname = 'IssueMutationGuard' AND att.attname = 'updatedAt')
      )
      AND att.atthasdef
  ) THEN
    RAISE EXCEPTION 'a dropped schema/migration-drift default is still present (IssueLane.id/lane/confidence or IssueMutationGuard.updatedAt)';
  END IF;

  IF (
    SELECT count(*)
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND (
        (table_name = 'IssueSyncRun' AND column_name IN ('startedAt', 'completedAt'))
        OR (table_name = 'sync_lock' AND column_name = 'acquiredAt')
      )
      -- udt_name is the catalog type name; data_type is a display string.
      AND udt_name = 'timestamptz'
      AND datetime_precision = 6
  ) <> 3 THEN
    RAISE EXCEPTION 'a TIMESTAMPTZ(6) column is missing or no longer timestamptz(6) (IssueSyncRun.startedAt/completedAt or sync_lock.acquiredAt)';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM "_prisma_migrations" WHERE migration_name = '20261213000000_reconcile_lane_guard_defaults'
  ) THEN
    RAISE EXCEPTION 'the migration record is missing after the deploy';
  END IF;
END
$$;
