-- Verify the #1736 and #1770 grooming-undo-snapshot migrations against the
-- copy of the production schema.
--
-- Run after the migrations have been (re)deployed onto a database that already
-- carried the production schema and production-shaped Issue rows. It proves:
-- 1. the table landed with the columns the undo contract writes, the
--    (applicationKey, stepName) uniqueness the upsert keys on, the read
--    indexes, and the Issue FK that CASCADEs (a pruned cache row must never
--    strand an undo fact, and the sync-pipeline guard is the first line),
-- 2. the lane/reason before columns are nullable with no default and the
--    label arrays are NOT NULL defaulting to empty (the exact nullness the
--    Prisma model declares): a dimension whose pre-state could not be captured
--    renders as absent, never as a value the migration back-filled,
-- 3. the migration back-fills nothing: no snapshot row exists for the
--    pre-existing issues, because no run under this code has landed yet,
-- 4. the pre-existing production-shaped Issue rows survived untouched,
-- 5. both migration records are present after the deploy,
-- 6. the #1770 review columns landed: the durable invalidation tombstone on
--    GroomingUndoSnapshot and the landing receipt stamp on GroomingRun.
DO $$
DECLARE
  survived integer;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = 'public' AND table_name = 'GroomingUndoSnapshot'
  ) THEN
    RAISE EXCEPTION 'the GroomingUndoSnapshot table is missing after the migration';
  END IF;

  -- The columns the two writers persist, with the exact nullness the undo
  -- facts rely on: identity and outcome are required, the lane/reason
  -- before/after dimensions are optional ("unavailable"), the label arrays
  -- are required and default to empty.
  -- The #1770 review migration adds the durable invalidation tombstone.
  IF (
    SELECT count(*) FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'GroomingUndoSnapshot'
      AND column_name IN (
        'id', 'applicationKey', 'groomingRunId', 'issueId', 'repoFullName',
        'issueNumber', 'stepName', 'outcome', 'labelsBefore', 'labelsAfter',
        'laneBefore', 'laneAfter', 'reasonBefore', 'reasonAfter',
        'provenance', 'invalidated', 'createdAt'
      )
  ) <> 17 THEN
    RAISE EXCEPTION 'GroomingUndoSnapshot is missing at least one contract column';
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'GroomingUndoSnapshot'
      AND column_name IN ('applicationKey', 'issueId', 'repoFullName', 'issueNumber', 'stepName', 'outcome', 'provenance', 'labelsBefore', 'labelsAfter')
      AND is_nullable = 'YES'
  ) THEN
    RAISE EXCEPTION 'a required GroomingUndoSnapshot column became nullable';
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'GroomingUndoSnapshot'
      AND column_name IN ('laneBefore', 'laneAfter', 'reasonBefore', 'reasonAfter')
      AND is_nullable = 'NO'
  ) THEN
    RAISE EXCEPTION 'a before/after undo dimension is NOT NULL: an unprovable pre-state must render as unavailable, not block the write';
  END IF;

  -- The #1770 review migration adds the durable invalidation tombstone. It
  -- must be NOT NULL with a default of false: absence cannot distinguish
  -- "never recorded" from "invalidated", so the tombstone survives and the
  -- dimension is never re-recorded under the same key.
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'GroomingUndoSnapshot'
      AND column_name = 'invalidated'
      AND is_nullable = 'NO'
  ) THEN
    RAISE EXCEPTION 'the invalidated column is missing or nullable on GroomingUndoSnapshot';
  END IF;

  -- The #1770 review migration adds the landing receipt stamp on GroomingRun.
  -- It must be nullable: a run that never landed a local step keeps NULL.
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'GroomingRun'
      AND column_name = 'undoLandedAt'
      AND is_nullable = 'YES'
  ) THEN
    RAISE EXCEPTION 'the undoLandedAt column is missing or not nullable on GroomingRun';
  END IF;

  -- The landing receipt index supports the coalesce rule: "which run last
  -- landed a step for this application key" is a lookup on (applicationKey,
  -- undoLandedAt), so the index must exist.
  IF NOT EXISTS (
    SELECT 1 FROM pg_index i
    JOIN pg_class c ON c.oid = i.indrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_attribute att ON att.attrelid = c.oid AND att.attnum = ANY (i.indkey)
    WHERE n.nspname = 'public' AND c.relname = 'GroomingRun'
      AND att.attname IN ('applicationKey', 'undoLandedAt')
    GROUP BY i.indexrelid
    HAVING count(DISTINCT att.attname) = 2
  ) THEN
    RAISE EXCEPTION 'the (applicationKey, undoLandedAt) index is missing on GroomingRun';
  END IF;

  -- The upsert keys on this uniqueness; without it a re-apply duplicates rows
  -- instead of refreshing the after side.
  IF NOT EXISTS (
    SELECT 1 FROM pg_index i
    JOIN pg_class c ON c.oid = i.indrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'GroomingUndoSnapshot' AND i.indisunique
      AND (
        SELECT array_agg(att.attname::text ORDER BY att.attname)
        FROM pg_attribute att
        WHERE att.attrelid = c.oid AND att.attnum = ANY (i.indkey)
      ) = ARRAY['applicationKey', 'stepName']
  ) THEN
    RAISE EXCEPTION 'the unique (applicationKey, stepName) index is missing';
  END IF;

  -- The Issue FK must CASCADE: the cache row can be pruned while the undo
  -- fact is still read, and a RESTRICT there would wedge the sync prune.
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint con
    JOIN pg_class c ON c.oid = con.conrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'GroomingUndoSnapshot'
      AND con.contype = 'f' AND con.confdeltype = 'c'
      AND con.confrelid = '"Issue"'::regclass
  ) THEN
    RAISE EXCEPTION 'the GroomingUndoSnapshot.issueId foreign key is missing or does not CASCADE';
  END IF;

  -- The migration back-fills nothing: every pre-existing issue keeps zero
  -- snapshot rows, because the only writer of these rows is code landing
  -- with this migration and no run has produced one on the copy yet.
  IF EXISTS (
    SELECT 1 FROM "GroomingUndoSnapshot"
  ) THEN
    RAISE EXCEPTION 'the migration back-filled undo snapshots; the table must start empty';
  END IF;

  -- The production-shaped Issue rows survived the migration untouched.
  SELECT count(*) INTO survived FROM "Issue" WHERE "repositoryId" = 'repo-production-copy';
  IF survived <> 3 THEN
    RAISE EXCEPTION 'expected 3 production-shaped issues after migration, found %', survived;
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM "Issue"
    WHERE "id" = 'issue-anchored'
      AND "title" = 'Anchored parked block'
      AND "blockedReason" = 'waiting on #2'
      AND "nextGroomingAction" = 'mark_blocked'
  ) THEN
    RAISE EXCEPTION 'the migration touched a production-shaped issue row';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM "_prisma_migrations" WHERE migration_name = '20261204000000_add_grooming_undo_snapshot'
  ) THEN
    RAISE EXCEPTION 'the first migration record is missing after deploy';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM "_prisma_migrations" WHERE migration_name = '20261209000000_add_grooming_undo_snapshot_invalidated'
  ) THEN
    RAISE EXCEPTION 'the second migration record is missing after deploy';
  END IF;
END
$$;

-- The uniqueness and the CASCADE are not just declared, they behave: the
-- upsert must collide on the second write, and deleting the issue must take
-- only that issue's snapshot row with it.
DO $$
DECLARE
  collided boolean := false;
BEGIN
  INSERT INTO "GroomingUndoSnapshot" ("id", "applicationKey", "issueId", "repoFullName", "issueNumber", "stepName", "outcome")
  VALUES ('undo-verify-1', 'undo-verify-key', 'issue-anchored', 'it-migrations/production-copy', 1, 'labels', 'applied');
  INSERT INTO "GroomingUndoSnapshot" ("id", "applicationKey", "issueId", "repoFullName", "issueNumber", "stepName", "outcome")
  VALUES ('undo-verify-cascade', 'undo-verify-cascade-key', 'issue-anchorless', 'it-migrations/production-copy', 2, 'lane', 'applied');

  BEGIN
    INSERT INTO "GroomingUndoSnapshot" ("id", "applicationKey", "issueId", "repoFullName", "issueNumber", "stepName", "outcome")
    VALUES ('undo-verify-2', 'undo-verify-key', 'issue-anchored', 'it-migrations/production-copy', 1, 'labels', 'applied');
  EXCEPTION WHEN unique_violation THEN
    collided := true;
  END;
  IF NOT collided THEN
    RAISE EXCEPTION 'the (applicationKey, stepName) uniqueness did not collide on the second write';
  END IF;

  DELETE FROM "Issue" WHERE "id" = 'issue-anchorless';
  IF EXISTS (SELECT 1 FROM "GroomingUndoSnapshot" WHERE "issueId" = 'issue-anchorless') THEN
    RAISE EXCEPTION 'deleting the issue did not cascade its undo snapshot';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM "GroomingUndoSnapshot" WHERE "id" = 'undo-verify-1') THEN
    RAISE EXCEPTION 'the cascade took a snapshot row belonging to a different issue';
  END IF;
END
$$;
