-- #1859: reconcile schema/migration drift between the migration history and
-- prisma/schema.prisma. Measured on PostgreSQL 18 against a database built by
-- `prisma migrate deploy` of the full history: before this migration
-- `prisma migrate diff --from-config-datasource --to-schema
-- prisma/schema.prisma --script --exit-code` exited 2; after it, it must exit
-- 0 (the issue's acceptance criterion).
--
-- Part 1 — five indexes declared in the schema never received a migration.
-- The four AgentRun indexes were declared in the schema's early history (the
-- model's first index additions landed with #66) and the Lease(agentName,
-- expiredAt) covering index arrived with #258, but each change landed
-- schema-only, so a freshly deployed database never carried them.
--
-- Part 2 — database-side defaults the schema does not declare. The
-- hand-written IssueLane migration gave id/lane/confidence database defaults
-- (gen_random_uuid()/'normal'/'medium'), and the IssueMutationGuard migration
-- gave updatedAt DEFAULT CURRENT_TIMESTAMP. The schema declares
-- @default(cuid()) for IssueLane.id (application-side; Prisma expects no
-- column default), no default for lane/confidence, and @updatedAt for
-- IssueMutationGuard.updatedAt (application-managed). Every write path goes
-- through the Prisma client, which supplies these values itself, so dropping
-- the defaults changes nothing for existing rows or future writes.
--
-- Part 3 — timestamp type drift: IssueSyncRun.startedAt/.completedAt and
-- sync_lock.acquiredAt were created TIMESTAMPTZ(6); the schema's DateTime
-- maps to TIMESTAMP(3). The casts go through AT TIME ZONE 'UTC' so each
-- stored instant is preserved deterministically, independent of the migration
-- connection's TimeZone — a bare SET DATA TYPE would convert in the session
-- TimeZone and shift values on a non-UTC server.
--
-- Locking: CREATE INDEX takes SHARE (blocks writes, not reads) on AgentRun
-- and Lease; each ALTER TABLE takes ACCESS EXCLUSIVE briefly on IssueLane,
-- IssueMutationGuard, IssueSyncRun, and sync_lock, and the timestamp casts
-- rewrite those tables. Prisma Migrate runs each migration as one transaction
-- and CONCURRENTLY is forbidden inside a transaction block. Where the window
-- lands depends on the deploy path: docker-entrypoint.sh runs
-- `prisma migrate deploy` before the server starts, so an instance being
-- started there has no traffic to block; a Helm upgrade runs the same build
-- in the pre-install/pre-upgrade migrate Job while old replicas still serve
-- traffic, so expect writes to those tables to block for the duration.
CREATE INDEX "AgentRun_agentName_idx" ON "AgentRun"("agentName");
CREATE INDEX "AgentRun_runType_idx" ON "AgentRun"("runType");
CREATE INDEX "AgentRun_status_idx" ON "AgentRun"("status");
CREATE INDEX "AgentRun_createdAt_idx" ON "AgentRun"("createdAt");
CREATE INDEX "Lease_agentName_expiredAt_idx" ON "Lease"("agentName", "expiredAt");

ALTER TABLE "IssueLane" ALTER COLUMN "id" DROP DEFAULT;
ALTER TABLE "IssueLane" ALTER COLUMN "lane" DROP DEFAULT;
ALTER TABLE "IssueLane" ALTER COLUMN "confidence" DROP DEFAULT;

ALTER TABLE "IssueMutationGuard" ALTER COLUMN "updatedAt" DROP DEFAULT;

ALTER TABLE "IssueSyncRun"
  ALTER COLUMN "startedAt" TYPE TIMESTAMP(3) USING "startedAt" AT TIME ZONE 'UTC',
  ALTER COLUMN "completedAt" TYPE TIMESTAMP(3) USING "completedAt" AT TIME ZONE 'UTC';

ALTER TABLE "sync_lock"
  ALTER COLUMN "acquiredAt" TYPE TIMESTAMP(3) USING "acquiredAt" AT TIME ZONE 'UTC';