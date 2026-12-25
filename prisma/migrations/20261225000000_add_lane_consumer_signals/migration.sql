-- #1955: persisted lane consumer availability signals.
--
-- One row per (lane, agent): the consumer's latest availability report for
-- that lane. The router reads ONLY these rows as availability evidence, so a
-- missing or aged-out row yields "unknown" telemetry rather than a
-- reassignment.
CREATE TABLE "LaneConsumerSignal" (
"id" TEXT NOT NULL,
"lane" TEXT NOT NULL,
"agentName" TEXT NOT NULL,
"availability" TEXT NOT NULL,
"reason" TEXT,
"retryAfter" TIMESTAMP(3),
"observedAt" TIMESTAMP(3) NOT NULL,
"createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
"updatedAt" TIMESTAMP(3) NOT NULL,
CONSTRAINT "LaneConsumerSignal_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "LaneConsumerSignal_lane_agentName_key" ON "LaneConsumerSignal"("lane", "agentName");
CREATE INDEX "LaneConsumerSignal_lane_observedAt_idx" ON "LaneConsumerSignal"("lane", "observedAt");
