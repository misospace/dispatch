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
--   3. the migration record landed.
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

  IF NOT EXISTS (
    SELECT 1 FROM "_prisma_migrations" WHERE migration_name = '20261213000000_reconcile_lane_guard_defaults'
  ) THEN
    RAISE EXCEPTION 'the migration record is missing after the deploy';
  END IF;
END
$$;
