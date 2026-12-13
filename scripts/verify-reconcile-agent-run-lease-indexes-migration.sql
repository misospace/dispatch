-- Verify the #1859 index-reconciliation migration against the copy of the
-- production schema.
--
-- Run after the migration has been (re)deployed onto a database that already
-- carried the production schema and production-shaped AgentRun/Lease rows.
-- It proves:
-- 1. the five indexes the schema declares landed, each on its table, valid,
--    non-unique, and holding exactly the declared columns IN THE DECLARED
--    ORDER, so the read paths the schema indexes can actually use them.
--    Columns are read positionally from pg_index.indkey: comparing column
--    names in any other order (e.g. alphabetically) would still pass for a
--    multi-column index built in the wrong order, and an INVALID index left
--    by a failed build is invisible to the planner, so both are asserted.
-- 2. the pre-existing production-shaped rows survived with their values
--    intact — the migration builds indexes and rewrites no rows,
-- 3. the migration record is present after the deploy.
DO $$
DECLARE
  r record;
  actual text[];
  is_valid boolean;
  survived_issues integer;
  survived_leases integer;
  survived_runs integer;
BEGIN
  FOR r IN
    SELECT * FROM (VALUES
      ('AgentRun_agentName_idx', 'AgentRun', ARRAY['agentName']),
      ('AgentRun_runType_idx', 'AgentRun', ARRAY['runType']),
      ('AgentRun_status_idx', 'AgentRun', ARRAY['status']),
      ('AgentRun_createdAt_idx', 'AgentRun', ARRAY['createdAt']),
      ('Lease_agentName_expiredAt_idx', 'Lease', ARRAY['agentName', 'expiredAt'])
    ) AS t(index_name, table_name, columns)
  LOOP
    actual := NULL;
    is_valid := NULL;

    SELECT
      i.indisvalid,
      (
        SELECT array_agg(att.attname::text ORDER BY key.ordinality)
        FROM unnest(i.indkey) WITH ORDINALITY AS key(attnum, ordinality)
        JOIN pg_attribute att
          ON att.attrelid = i.indrelid AND att.attnum = key.attnum
      )
    INTO is_valid, actual
    FROM pg_index i
    JOIN pg_class ic ON ic.oid = i.indexrelid
    JOIN pg_class c ON c.oid = i.indrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND ic.relname = r.index_name AND c.relname = r.table_name
      AND i.indisunique = false;

    IF is_valid IS NULL THEN
      RAISE EXCEPTION 'index % is missing on % (or is unique, which the schema does not declare)', r.index_name, r.table_name;
    END IF;
    IF NOT is_valid THEN
      RAISE EXCEPTION 'index % on % exists but is invalid, so the planner cannot use it (a failed index build left it behind)', r.index_name, r.table_name;
    END IF;
    IF actual IS NULL THEN
      RAISE EXCEPTION 'index % on % has no readable columns', r.index_name, r.table_name;
    END IF;
    IF actual <> r.columns THEN
      RAISE EXCEPTION 'index % has columns % in that order, expected %', r.index_name, actual, r.columns;
    END IF;
  END LOOP;

  -- The production-shaped rows survived the migration untouched.
  SELECT count(*) INTO survived_issues FROM "Issue" WHERE "repositoryId" = 'repo-production-copy';
  IF survived_issues <> 2 THEN
    RAISE EXCEPTION 'expected 2 production-shaped issues after migration, found %', survived_issues;
  END IF;

  SELECT count(*) INTO survived_leases FROM "Lease" WHERE "issueId" IN (SELECT id FROM "Issue" WHERE "repositoryId" = 'repo-production-copy');
  IF survived_leases <> 2 THEN
    RAISE EXCEPTION 'expected 2 production-shaped leases after migration, found %', survived_leases;
  END IF;

  SELECT count(*) INTO survived_runs FROM "AgentRun" WHERE "agentName" IN ('production-copy-worker', 'production-copy-groomer');
  IF survived_runs <> 3 THEN
    RAISE EXCEPTION 'expected 3 production-shaped agent runs after migration, found %', survived_runs;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM "Lease"
    WHERE "id" = 'lease-indexes-1'
      AND "agentName" = 'production-copy-worker'
      AND "checkpoint" = 'issue_claimed'
      AND "expiredAt" > now()
  ) THEN
    RAISE EXCEPTION 'the live lease row did not survive the migration with its values intact';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM "Lease"
    WHERE "id" = 'lease-indexes-2'
      AND "agentName" = 'production-copy-groomer'
      AND "expiredAt" < now()
  ) THEN
    RAISE EXCEPTION 'the expired lease row did not survive the migration with its values intact';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM "AgentRun"
    WHERE "id" = 'run-indexes-1'
      AND "agentName" = 'production-copy-worker'
      AND "runType" = 'implement'
      AND "status" = 'completed'
      AND "touchedIssueUrls" = ARRAY['https://github.com/it-migrations/production-copy/issues/1']
  ) THEN
    RAISE EXCEPTION 'a production-shaped agent run did not survive the migration with its values intact';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM "_prisma_migrations"
    WHERE migration_name = '20261213120000_reconcile_agent_run_lease_indexes'
  ) THEN
    RAISE EXCEPTION 'the migration record is missing after deploy';
  END IF;
END
$$;
