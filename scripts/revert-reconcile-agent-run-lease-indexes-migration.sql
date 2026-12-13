-- Reconstruct the PRE-migration production schema on the copy (#1859).
--
-- The index-reconciliation migration is additive: five CREATE INDEX
-- statements, no column changes. This script reproduces the state a
-- production instance is in right before `prisma migrate deploy` runs it —
-- same schema, same rows — so the migration is exercised against a
-- production-shaped database instead of an empty one.
--
-- How the copy reaches that state: the CI job marks the migration as
-- applied (`prisma migrate resolve --applied`, which writes the record
-- without executing the SQL), deploys everything else, and seeds
-- production-shaped rows. The five indexes therefore never existed, so
-- there is nothing to drop here — the ONLY thing standing between this
-- copy and a real run of the migration is the migration record. This
-- script removes it, and the next deploy runs the migration for real: its
-- first execution, against the seeded rows.
--
-- The rewind is closed over the migration's object set: the guards below
-- run BEFORE the destructive statement, and a migration that grew an object
-- the rewind does not know about turns the gate red here instead of letting
-- the following deploy no-op over it.
DO $$
DECLARE
  seeded_issues integer;
  seeded_leases integer;
  seeded_runs integer;
BEGIN
  -- The five indexes must be ABSENT here: this script runs on the copy
  -- BEFORE the migration ever ran, so their presence would mean the
  -- migration has already run and this exercise would not test it.
  IF EXISTS (
    SELECT 1 FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind = 'i'
      AND c.relname IN (
        'AgentRun_agentName_idx',
        'AgentRun_runType_idx',
        'AgentRun_status_idx',
        'AgentRun_createdAt_idx',
        'Lease_agentName_expiredAt_idx'
      )
  ) THEN
    RAISE EXCEPTION 'the copy already carries one of the five indexes, so the migration has already run and this exercise would not test it';
  END IF;

  -- The migration record must be present and marked applied: the CI job
  -- marked it so the deploy that seeded this copy skipped it.
  IF NOT EXISTS (
    SELECT 1 FROM "_prisma_migrations"
    WHERE migration_name = '20261213120000_reconcile_agent_run_lease_indexes'
  ) THEN
    RAISE EXCEPTION 'the migration record is missing, so the copy was not prepared for this exercise';
  END IF;

  -- The production-shaped rows must be present BEFORE the record is
  -- removed: this is the guard that keeps the destructive statement below
  -- away from a database this exercise did not set up.
  SELECT count(*) INTO seeded_issues FROM "Issue" WHERE "repositoryId" = 'repo-production-copy';
  IF seeded_issues <> 2 THEN
    RAISE EXCEPTION 'the rewind found % production-shaped issues, expected 2', seeded_issues;
  END IF;

  SELECT count(*) INTO seeded_leases FROM "Lease" WHERE "issueId" IN (SELECT id FROM "Issue" WHERE "repositoryId" = 'repo-production-copy');
  IF seeded_leases <> 2 THEN
    RAISE EXCEPTION 'the rewind found % production-shaped leases, expected 2', seeded_leases;
  END IF;

  SELECT count(*) INTO seeded_runs FROM "AgentRun" WHERE "agentName" IN ('production-copy-worker', 'production-copy-groomer');
  IF seeded_runs <> 3 THEN
    RAISE EXCEPTION 'the rewind found % production-shaped agent runs, expected 3', seeded_runs;
  END IF;
END
$$;

-- Remove the migration record so the next deploy runs the migration for real.
DELETE FROM "_prisma_migrations"
WHERE migration_name = '20261213120000_reconcile_agent_run_lease_indexes';

-- The rewind must actually rewind: without these assertions the exercise
-- would silently degrade into "deploy against an empty database" if the
-- record removal stopped matching the migration.
DO $$
DECLARE
  seeded_issues integer;
BEGIN
  IF EXISTS (
    SELECT 1 FROM "_prisma_migrations"
    WHERE migration_name = '20261213120000_reconcile_agent_run_lease_indexes'
  ) THEN
    RAISE EXCEPTION 'the rewind left the migration record in place';
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind = 'i'
      AND c.relname IN (
        'AgentRun_agentName_idx',
        'AgentRun_runType_idx',
        'AgentRun_status_idx',
        'AgentRun_createdAt_idx',
        'Lease_agentName_expiredAt_idx'
      )
  ) THEN
    RAISE EXCEPTION 'the copy carries one of the five indexes although the rewind never creates them; the rewind no longer matches the migration object set';
  END IF;

  SELECT count(*) INTO seeded_issues FROM "Issue" WHERE "repositoryId" = 'repo-production-copy';
  IF seeded_issues <> 2 THEN
    RAISE EXCEPTION 'the rewind lost the production-shaped rows (found %)', seeded_issues;
  END IF;
END
$$;
