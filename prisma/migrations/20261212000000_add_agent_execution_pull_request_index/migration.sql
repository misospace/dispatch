-- #1838/#1844: index the PR correlation column on AgentExecution.
-- The PR-fix claimant fallback reads execution observations by PR number on
-- every resolution that lacks live evidence. Without an index that read was
-- a seq scan (an OR mixing two unindexed `contains` predicates), so the
-- fallback's cost grew with the observation table. The observation writer now
-- also fills `pullRequestNumber` from a GitHub PR URL when the wire omits it,
-- so new rows are reachable through this index; the remaining URL-only rows
-- are the legacy rows written before the derivation shipped.
--
-- Additive only: a new index, no column change, so `prisma migrate deploy`
-- is safe against a database already at 20261210000000_add_groomer_inference_usage.

-- CreateIndex
CREATE INDEX "AgentExecution_pullRequestNumber_idx" ON "AgentExecution"("pullRequestNumber");
