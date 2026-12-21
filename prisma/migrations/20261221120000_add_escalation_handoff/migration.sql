-- #1917: the durable escalation hand-off.
--
-- One row per issue. It is BOTH the recoverable state of an escalation
-- transfer and the consumption mark of the hand-off:
--
--   - the row is written BEFORE the forge writes, so a transfer that dies
--     half-way leaves a record a retry can finish: `pendingRemovals` lists
--     the agent/* labels the transfer still has to take off, and
--     `incomingApplied` records whether the destination's label already
--     landed;
--   - `state` is "pending" while the transfer is in flight or half-applied
--     and "applied" once it completed;
--   - `consumedAt` marks the hand-off spent: the destination identity
--     acquired the claim, so a later poll must not attach the brief again.
--
-- The brief travels with the row (bounded columns, not a JSON blob) so the
-- queue read never has to parse an untrusted event payload to deliver it.
--
-- Additive only: new table, no existing column drop or type change.
-- CreateTable
CREATE TABLE "EscalationHandoff" (
"id" TEXT NOT NULL,
"issueId" TEXT NOT NULL,
"repoFullName" TEXT NOT NULL,
"issueNumber" INTEGER NOT NULL,
"sourceAgentName" TEXT NOT NULL,
"target" TEXT NOT NULL,
"identity" TEXT NOT NULL,
"lane" TEXT NOT NULL,
"decisionNeeded" TEXT NOT NULL,
"alternativesConsidered" TEXT[] DEFAULT ARRAY[]::TEXT[],
"evidence" TEXT,
"workCompleted" TEXT,
"briefDigest" TEXT NOT NULL,
"reportKey" TEXT,
"state" TEXT NOT NULL DEFAULT 'pending',
"pendingRemovals" TEXT[] DEFAULT ARRAY[]::TEXT[],
"incomingApplied" BOOLEAN NOT NULL DEFAULT false,
"appliedAt" TIMESTAMP(3),
"consumedAt" TIMESTAMP(3),
"createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
"updatedAt" TIMESTAMP(3) NOT NULL,
CONSTRAINT "EscalationHandoff_pkey" PRIMARY KEY ("id")
);
-- CreateIndex
CREATE UNIQUE INDEX "EscalationHandoff_issueId_key" ON "EscalationHandoff"("issueId");
-- CreateIndex
CREATE INDEX "EscalationHandoff_identity_state_idx" ON "EscalationHandoff"("identity", "state");
-- AddForeignKey
ALTER TABLE "EscalationHandoff" ADD CONSTRAINT "EscalationHandoff_issueId_fkey" FOREIGN KEY ("issueId") REFERENCES "Issue"("id") ON DELETE CASCADE ON UPDATE CASCADE;
