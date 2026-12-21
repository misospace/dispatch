-- #1918 review: cleanup fence for the escalation transfer's claim release.
--
-- The transfer releases the outgoing claimant's lease and AgentWork records
-- after the forge writes land. A same-identity transfer (a target mapped onto
-- the reporting identity) whose first attempt released the claim and then died
-- before its final local transaction could be retried after the destination --
-- the same agent -- acquired a FRESH claim. The retry released by agent+issue
-- again, deleting that fresh claim.
--
-- These columns record the source claim the transfer is authorized to release
-- at the moment the hand-off row is written: the live lease row (id + claim
-- token) and the active AgentWork ids. The cleanup fences to that recorded
-- claim -- the lease delete is CAS'd on id + token, so a re-claimed or
-- reactivated row (fresh token) or a re-created row (fresh id) never matches,
-- and only the recorded AgentWork ids are released. A resume keeps the row's
-- recorded fence; a replacement row records the new transfer's own fence.
--
-- Additive only: new columns, existing rows default to no recorded claim.
ALTER TABLE "EscalationHandoff" ADD COLUMN "cleanupLeaseId" TEXT;
ALTER TABLE "EscalationHandoff" ADD COLUMN "cleanupClaimToken" TEXT;
ALTER TABLE "EscalationHandoff" ADD COLUMN "cleanupAgentWorkIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];