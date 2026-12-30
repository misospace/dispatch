// Barrel re-exports for the split pr-fix-queue modules (issue #1592).
// Public surface is identical to the pre-split single-file module.

export type { PrFixQueueClient } from "./pr-fix-queue/client";
export { MAX_EVIDENCE_LENGTH, nonEmpty, resolvePrFixOutcome, normalizeQueueRepo, prFixHandedOutAtCurrentGeneration, DEFAULT_PR_FIX_HANDOUT_TIMEOUT_MS, DEFAULT_PR_FIX_MAX_RECLAIMS, prFixHandoutTimeoutMs, maxPrFixReclaims, DEFAULT_PR_FIX_ACK_LIVENESS_MS, prFixAckLivenessMs, normalizeFeedbackPublishers, appendFeedbackWithPublisher } from "./pr-fix-queue/shared";
export { isHeadRepoOfBaseRepo } from "./pr-fix-queue/head-repo";
export { REBASE_LANE_ADVISORY_LOCK_KEY, parseRebaseAgentPool, isRebaseLaneAgent, parseRebaseDualRoleAgentPool, parseRebaseModelAgentPool, isRebaseModelLaneAgent, rebaseModelWorkerPoolDeclared, rebaseModelWorkerReachable, rebaseExecutorAgentNames, rebaseExecutorClaimantExclusion, withRebaseLaneAdmission, withHandoutLaneExclusivityFence } from "./pr-fix-queue/lane-admission";
export { prFixOwnershipMode, prFixWorkerAgentIdentitySet, evaluatePrFixHandoutOwnership, backfillPrFixClaimant, setPrFixClaimant, clearPrFixClaimant, transferPrFixClaimant } from "./pr-fix-queue/handout-ownership";
export { invalidateStaleAgentLabelClaimants } from "./pr-fix-queue/claimant-invalidation";
export type { PrFixOwnershipMode, PrFixOwnershipRow, PrFixOwnershipRefusal } from "./pr-fix-queue/handout-ownership";
export { parseEnqueuePrFixInput, parseMarkPrFixInput, parseAckPrFixHandoutInput, parseRequeuePrFixInput } from "./pr-fix-queue/inputs";
export type { EnqueuePrFixInput, CreateLinkedPrFixInput, MarkPrFixInput, RequeuePrFixInput, AckPrFixHandoutInput, AckPrFixHandoutResult } from "./pr-fix-queue/inputs";
export { getExplicitEscalationLane, linkedIssueEscalationClassified, linkedIssueEscalationClassifiedForModelPhase, linkedIssueEscalationClassifiedLocked, linkedIssueRowAbsent, storedEscalatedParentClass, enforcePrFixHandoutLaneExclusivity } from "./pr-fix-queue/escalation-lane";
export type { LinkedIssueEscalationClassification } from "./pr-fix-queue/escalation-lane";
export { demoteEscalatedIssueForOpenPr, escalationDemotionAuditNote } from "./pr-fix-queue/escalation-demotion";
export type { EscalationDemotionInput, EscalationDemotionResult } from "./pr-fix-queue/escalation-demotion";
export { buildPrFixBlockedContext, readReviewEvidenceRows } from "./pr-fix-queue/evidence";
export type { EvidenceObservation } from "./pr-fix-queue/evidence";
export { maxPrFixStagnation, attemptHeadAdvanced, externalWaitCooldownMs, reconcileExternalWaitTriggers, wakeCooldownWaitAfterClaimantChange } from "./pr-fix-queue/external-wait";
export { ackPrFixHandout, reclaimStalePrFixHandouts, approvedAdvisoryRowHold } from "./pr-fix-queue/claim-handout";
export type { ReclaimStalePrFixHandoutsOptions, ReclaimStalePrFixHandoutsReport } from "./pr-fix-queue/claim-handout";
export {
  approvedAdvisoryMode,
  deriveAdvisoryApproval,
  handoffAdvisoryProof,
  aiFindingsAdvisoryProof,
  approvedAdvisoryProofFromBodies,
  approvedAdvisoryProofFromPublishedBodies,
  approvedAdvisoryProofFromBody,
  decideApprovedAdvisoryHold,
} from "./pr-fix-queue/approved-advisory";
export type {
  ApprovedAdvisoryMode,
  ApprovedAdvisoryDecision,
  AdvisoryApprovalFacts,
  AdvisoryEvidenceProof,
} from "./pr-fix-queue/approved-advisory";
export { classifyPrFixAttemptWriter, prFixSettlementGraceMs, SETTLEMENT_GRACE_FORGE_CALLS } from "./pr-fix-queue/attempt-writer";
export type { PrFixAttemptWriterEvidence, PrFixAttemptWriterState } from "./pr-fix-queue/attempt-writer";
export { enqueuePrFixItem, recordPrFixEvidenceBaseline, createLinkedPrFixItem } from "./pr-fix-queue/enqueue";
export { listQueuedPrFixItems, hasInFlightRebaseHandout, assertPrHeadMovedForFix } from "./pr-fix-queue/queue-read";
export { markPrFixItem } from "./pr-fix-queue/settlement";
export type { MarkPrFixResult } from "./pr-fix-queue/settlement";
export { reconcileStalePrFixItems, reconcileForkPrFixItems, isPrFixRepoArchived, reconcileArchivedRepoPrFixItems, reconcileDeletedPrFixItems, probePrFixPrPresence, createPrFixPrPresenceProbe } from "./pr-fix-queue/reconcile";
export type { PrFixPrPresence, PrFixListingLookup } from "./pr-fix-queue/reconcile";
export { freshAttemptGeneration, agentHandoutToken, parseAgentHandoutToken, newHandoutToken, handoutReceipt, parseHandoutReceipt, findHandoutReceipt, agentAlreadyHanded, releaseAgentHandout, stampPrFixDispatch, toAgentQueuePrFixItem, readMergeConflictFlag } from "./pr-fix-queue/handout";
export { requeuePrFixItem, prFixHandoutSnapshotToken, PrFixRequeueConfirmationRequiredError } from "./pr-fix-queue/requeue";
export { resolvePrFixFromAgentReport } from "./pr-fix-queue/report-resolution";
export type { AgentReportOutcome, PrFixReportAttempt, ResolvePrFixFromAgentReportInput, ResolvePrFixFromAgentReportResult } from "./pr-fix-queue/report-resolution";
export { parseRebaseRefusal, isTransferEligibleRefusal, rebaseEpisodeIdentity, transferRebaseEpisodeToFix, NONMECHANICAL_CONFLICT_KIND } from "./pr-fix-queue/rebase-transfer";
export type { RebaseRefusalContext, RebaseTransferResult, TransferRebaseEpisodeInput } from "./pr-fix-queue/rebase-transfer";
export { decideSuccessorReconciliation, reconcileSuccessorEvidence } from "./pr-fix-queue/successor-reconciliation";
export type {
  SuccessorInlineThreadState,
  SuccessorLiveInlineComment,
  SuccessorLiveReview,
  SuccessorReconciliationDecision,
  SuccessorReconciliationInput,
  SuccessorReconciliationItem,
  SuccessorReconciliationOutcome,
} from "./pr-fix-queue/successor-reconciliation";
