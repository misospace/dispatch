-- #1860: reconcile the schema/migration drift left after #1859.
-- Drops four database defaults the Prisma schema never declared; the schema
-- side of the same drift (TIMESTAMPTZ columns) is fixed by @db.Timestamptz(6)
-- annotations instead of a lossy SET DATA TYPE on populated tables.
-- IssueLane.id is client-side @default(cuid()) and every create goes through
-- Prisma, so the gen_random_uuid() default can never fire.
ALTER TABLE "IssueLane" ALTER COLUMN "id" DROP DEFAULT;
-- IssueLane.lane/confidence: every create call supplies both explicitly.
ALTER TABLE "IssueLane" ALTER COLUMN "lane" DROP DEFAULT;
ALTER TABLE "IssueLane" ALTER COLUMN "confidence" DROP DEFAULT;
-- IssueMutationGuard.updatedAt is @updatedAt: Prisma Client stamps it on
-- create and update, so CURRENT_TIMESTAMP only fed hypothetical raw inserts.
ALTER TABLE "IssueMutationGuard" ALTER COLUMN "updatedAt" DROP DEFAULT;
