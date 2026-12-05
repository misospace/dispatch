-- Reconstruct the PRE-migration production schema on the copy (#1736).
--
-- The undo-snapshot migration is additive: it creates the new table and
-- touches nothing else. This script reproduces the state a production
-- instance is in right before `prisma migrate deploy` runs it — same schema,
-- same rows — so the migration is exercised against a production-shaped
-- database instead of an empty one.
--
-- How the copy reaches that state: the CI job marks the migration as applied
-- (`prisma migrate resolve --applied`, which writes the record without
-- executing the SQL), deploys everything else, and seeds production-shaped
-- issues. The table therefore never existed, so there is nothing to drop
-- here — the ONLY thing standing between this copy and a real run of the
-- migration is the migration record. This script removes it, and the next
-- deploy runs the migration for real: its first execution, against the
-- seeded rows.
--
-- The rewind is closed over the migration's object set: the guards below run
-- BEFORE the destructive statement, and a migration that grew an object the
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

  -- The migration record must be present and marked applied: the CI job
  -- marked it so the deploy that seeded this copy skipped it.
  IF NOT EXISTS (
    SELECT 1 FROM "_prisma_migrations" WHERE migration_name = '20261204000000_add_grooming_undo_snapshot'
  ) THEN
    RAISE EXCEPTION 'the migration record is missing, so the copy was not prepared for this exercise';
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

-- Remove the migration record so the next deploy runs the migration for real.
DELETE FROM "_prisma_migrations" WHERE migration_name = '20261204000000_add_grooming_undo_snapshot';

-- The rewind must actually rewind: without these assertions the exercise
-- would silently degrade into "deploy against an empty database" if the
-- record removal stopped matching the migration.
DO $$
DECLARE
  seeded integer;
BEGIN
  IF EXISTS (
    SELECT 1 FROM "_prisma_migrations" WHERE migration_name = '20261204000000_add_grooming_undo_snapshot'
  ) THEN
    RAISE EXCEPTION 'the rewind left the migration record in place';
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
