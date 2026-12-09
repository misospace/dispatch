-- Reconstruct the PRE-migration production schema on the copy (#1736, #1770).
--
-- The undo-snapshot migrations are additive: the first creates the new table,
-- the second adds the durable invalidation column and landing receipt stamp.
-- This script reproduces the state a production instance is in right before
-- `prisma migrate deploy` runs them — same schema, same rows — so the
-- migrations are exercised against a production-shaped database instead of an
-- empty one.
--
-- How the copy reaches that state: the CI job marks BOTH migrations as applied
-- (`prisma migrate resolve --applied`, which writes the record without
-- executing the SQL), deploys everything else, and seeds production-shaped
-- issues. The table therefore never existed, so there is nothing to drop
-- here — the ONLY thing standing between this copy and a real run of the
-- migrations is the migration records. This script removes them, and the next
-- deploy runs the migrations for real: their first execution, against the
-- seeded rows.
--
-- The rewind is closed over the migrations' object set: the guards below run
-- BEFORE the destructive statements, and a migration that grew an object the
-- rewind does not know about turns the gate red here instead of letting the
-- following deploy no-op over it.
DO $$
DECLARE
  seeded integer;
BEGIN
  -- The new table must be ABSENT here: this script runs on the copy BEFORE
  -- the migration ever ran, so its presence would mean the migration has
  -- already run and this exercise would not test it.
  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'GroomingUndoSnapshot'
  ) THEN
    RAISE EXCEPTION 'the copy already carries the GroomingUndoSnapshot table, so the migration has already run and this exercise would not test it';
  END IF;

  -- The migration records must be present and marked applied: the CI job
  -- marked them so the deploy that seeded this copy skipped them.
  IF NOT EXISTS (
    SELECT 1 FROM "_prisma_migrations" WHERE migration_name = '20261204000000_add_grooming_undo_snapshot'
  ) THEN
    RAISE EXCEPTION 'the first migration record is missing, so the copy was not prepared for this exercise';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM "_prisma_migrations" WHERE migration_name = '20261209000000_add_grooming_undo_snapshot_invalidated'
  ) THEN
    RAISE EXCEPTION 'the second migration record is missing, so the copy was not prepared for this exercise';
  END IF;

  -- The production-shaped rows must be present BEFORE the record is removed:
  -- this is the guard that keeps the destructive statement below away from a
  -- database this exercise did not set up.
  SELECT count(*) INTO seeded FROM "Issue" WHERE "repositoryId" = 'repo-production-copy';
  IF seeded <> 3 THEN
    RAISE EXCEPTION 'the rewind found % production-shaped issues, expected 3', seeded;
  END IF;
END
$$;

-- Remove the migration records so the next deploy runs the migrations for real.
DELETE FROM "_prisma_migrations" WHERE migration_name IN (
  '20261204000000_add_grooming_undo_snapshot',
  '20261209000000_add_grooming_undo_snapshot_invalidated'
);

-- The rewind must actually rewind: without these assertions the exercise
-- would silently degrade into "deploy against an empty database" if the
-- record removal stopped matching the migrations.
DO $$
DECLARE
  seeded integer;
BEGIN
  IF EXISTS (
    SELECT 1 FROM "_prisma_migrations" WHERE migration_name = '20261204000000_add_grooming_undo_snapshot'
  ) THEN
    RAISE EXCEPTION 'the rewind left the first migration record in place';
  END IF;

  IF EXISTS (
    SELECT 1 FROM "_prisma_migrations" WHERE migration_name = '20261209000000_add_grooming_undo_snapshot_invalidated'
  ) THEN
    RAISE EXCEPTION 'the rewind left the second migration record in place';
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'GroomingUndoSnapshot'
  ) THEN
    RAISE EXCEPTION 'the copy carries the GroomingUndoSnapshot table although the rewind never creates it; the rewind no longer matches the migration object set';
  END IF;

  SELECT count(*) INTO seeded FROM "Issue" WHERE "repositoryId" = 'repo-production-copy';
  IF seeded <> 3 THEN
    RAISE EXCEPTION 'the rewind lost the production-shaped rows (found %)', seeded;
  END IF;
END
$$;
