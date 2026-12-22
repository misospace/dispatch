-- #1917: one durable escalation transfer epoch per issue.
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
  "reportKey" TEXT,
  "state" TEXT NOT NULL DEFAULT 'pending',
  "cleanupLeaseId" TEXT,
  "cleanupClaimToken" TEXT,
  "cleanupAgentWorkIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
  "appliedAt" TIMESTAMP(3),
  "consumedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "EscalationHandoff_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "EscalationHandoff_issueId_key" ON "EscalationHandoff"("issueId");
CREATE INDEX "EscalationHandoff_identity_state_idx" ON "EscalationHandoff"("identity", "state");
ALTER TABLE "EscalationHandoff" ADD CONSTRAINT "EscalationHandoff_issueId_fkey" FOREIGN KEY ("issueId") REFERENCES "Issue"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Persist the terminal transfer result for keyed report retries.
ALTER TABLE "AgentReportDedupe" ADD COLUMN "escalationTransfer" JSONB;
