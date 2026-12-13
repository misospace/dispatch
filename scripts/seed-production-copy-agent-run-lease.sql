-- Production-shaped rows for the #1859 index-reconciliation exercise.
--
-- The exercise applies the five-index migration to a database that already
-- carries the production schema AND production-shaped data, so the
-- migration is exercised against real rows in the indexed tables instead
-- of an empty database. The rows cover the shapes the schema's read paths
-- query:
--   - AgentRun rows spanning the four indexed dimensions (agentName,
--     runType, status, createdAt), so each single-column index has data
--     to build over,
--   - Lease rows for the (agentName, expiredAt) covering index, one live
--     and one expired,
--   - the Issue/Repository rows the Lease foreign key cascades from.
--
-- Re-runnable: the seeded rows are replaced, so the exercise can be
-- repeated on the same database.
DELETE FROM "AgentRun" WHERE "agentName" IN ('production-copy-worker', 'production-copy-groomer');

DELETE FROM "Lease" WHERE "issueId" IN (SELECT id FROM "Issue" WHERE "repositoryId" = 'repo-production-copy');

DELETE FROM "Issue" WHERE "repositoryId" = 'repo-production-copy';

DELETE FROM "Repository" WHERE "id" = 'repo-production-copy';

INSERT INTO "Repository" ("id", "name", "owner", "fullName", "enabled", "createdAt", "updatedAt")
VALUES (
  'repo-production-copy',
  'production-copy',
  'it-migrations',
  'it-migrations/production-copy',
  true,
  now(),
  now()
);

INSERT INTO "Issue" (
  "id", "number", "repositoryId", "title", "body", "state", "url", "labels", "assignees",
  "createdAt", "updatedAt"
) VALUES
  (
    'issue-indexes-1', 1, 'repo-production-copy', 'Lease-backed issue',
    'Carries a live lease row.', 'open',
    'https://github.com/it-migrations/production-copy/issues/1',
    ARRAY['status/in-progress'], ARRAY[]::TEXT[],
    now() - interval '3 hours', now() - interval '1 hour'
  ),
  (
    'issue-indexes-2', 2, 'repo-production-copy', 'Expired-lease issue',
    'Carries an expired lease row.', 'open',
    'https://github.com/it-migrations/production-copy/issues/2',
    ARRAY['status/ready'], ARRAY[]::TEXT[],
    now() - interval '2 hours', now() - interval '30 minutes'
  );

INSERT INTO "Lease" ("id", "agentName", "issueId", "checkpoint", "expiredAt") VALUES
  (
    'lease-indexes-1', 'production-copy-worker', 'issue-indexes-1',
    'issue_claimed', now() + interval '30 minutes'
  ),
  (
    'lease-indexes-2', 'production-copy-groomer', 'issue-indexes-2',
    'issue_claimed', now() - interval '5 minutes'
  );

INSERT INTO "AgentRun" (
  "id", "agentName", "runType", "status", "startedAt", "finishedAt", "touchedIssueUrls", "issueId"
) VALUES
  (
    'run-indexes-1', 'production-copy-worker', 'implement', 'completed',
    now() - interval '2 hours', now() - interval '90 minutes',
    ARRAY['https://github.com/it-migrations/production-copy/issues/1'], 'issue-indexes-1'
  ),
  (
    'run-indexes-2', 'production-copy-worker', 'implement', 'failed',
    now() - interval '1 hour', NULL,
    ARRAY[]::TEXT[], NULL
  ),
  (
    'run-indexes-3', 'production-copy-groomer', 'groom', 'running',
    now() - interval '10 minutes', NULL,
    ARRAY[]::TEXT[], NULL
  );
