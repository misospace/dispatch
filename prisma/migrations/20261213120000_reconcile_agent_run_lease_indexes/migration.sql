-- #1859: reconcile schema/migration drift — five indexes declared in
-- prisma/schema.prisma never received a migration. The four AgentRun
-- indexes were declared in the schema's early history (the model's first
-- index additions landed with #66) and the Lease(agentName, expiredAt)
-- covering index arrived with #258, but each change landed schema-only,
-- so a database built by `prisma migrate deploy` never carried them and
-- `prisma migrate diff` of a freshly deployed database against the schema
-- reported drift.
--
-- Additive only: five ordinary CREATE INDEX IF NOT EXISTS statements, no
-- column drop or type change, so `prisma migrate deploy` is safe against a
-- database at any earlier revision. IF NOT EXISTS follows the repo's
-- repair-migration precedent (20260824000000_repair_current_lane_indexes)
-- and keeps the deploy safe on environments provisioned by `prisma db
-- push`, which already carry the schema-declared indexes.
--
-- Scope: only the five indexes are reconciled here (#1859's acceptance
-- criterion: additive only, no drops or type changes). The remaining
-- drift items — the IssueLane and IssueMutationGuard column defaults and
-- the IssueSyncRun/sync_lock timestamp types — are tracked in #1860,
-- whose timestamp items want a directional decision before
-- implementation (#1862 implements the schema-annotation direction).
-- Reconciling them here would drop defaults and change column types, and
-- would collide with whichever direction #1860 settles on, so a
-- fresh-deployment `prisma migrate diff` still reports those four items
-- until #1860 lands.
--
-- Built with ordinary CREATE INDEX, not CREATE INDEX CONCURRENTLY: Prisma
-- Migrate runs each migration as one transaction, and CONCURRENTLY is
-- forbidden inside a transaction block. The build therefore takes a lock
-- that blocks writes on "AgentRun" and "Lease" for its duration (reads are
-- unaffected). Where that window lands depends on the deploy path:
-- docker-entrypoint.sh runs `prisma migrate deploy` before the server
-- starts, so an instance being started there has no application traffic to
-- block; a Helm upgrade runs the same build in the pre-install/pre-upgrade
-- migrate Job while old replicas still serve traffic, so expect writes to
-- those tables to block for the duration of the build.
CREATE INDEX IF NOT EXISTS "AgentRun_agentName_idx" ON "AgentRun"("agentName");
CREATE INDEX IF NOT EXISTS "AgentRun_runType_idx" ON "AgentRun"("runType");
CREATE INDEX IF NOT EXISTS "AgentRun_status_idx" ON "AgentRun"("status");
CREATE INDEX IF NOT EXISTS "AgentRun_createdAt_idx" ON "AgentRun"("createdAt");
CREATE INDEX IF NOT EXISTS "Lease_agentName_expiredAt_idx" ON "Lease"("agentName", "expiredAt");
