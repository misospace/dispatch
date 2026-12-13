-- #1859: reconcile schema/migration drift — five indexes declared in
-- prisma/schema.prisma never received a migration. The four AgentRun
-- indexes were declared in the schema's early history (the model's first
-- index additions landed with #66) and the Lease(agentName, expiredAt)
-- covering index arrived with #258, but each change landed schema-only,
-- so a database built by `prisma migrate deploy` never carried them and
-- `prisma migrate diff` of a freshly deployed database against the schema
-- reported drift.
--
-- Additive only: five ordinary CREATE INDEX statements, no column drop or
-- type change, so `prisma migrate deploy` is safe against a database at
-- any earlier revision.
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
CREATE INDEX "AgentRun_agentName_idx" ON "AgentRun"("agentName");
CREATE INDEX "AgentRun_runType_idx" ON "AgentRun"("runType");
CREATE INDEX "AgentRun_status_idx" ON "AgentRun"("status");
CREATE INDEX "AgentRun_createdAt_idx" ON "AgentRun"("createdAt");
CREATE INDEX "Lease_agentName_expiredAt_idx" ON "Lease"("agentName", "expiredAt");