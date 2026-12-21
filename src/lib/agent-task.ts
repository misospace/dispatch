import type { PrFixType } from "@/types";
import type { IntakeAck } from "@/lib/rebase-intake";
import type { PrFixOwnershipEvidence } from "@/lib/pr-fix-ownership";
import type { RebaseModelAssist } from "@/lib/pr-fix-rebase";

export interface IssueRef {
  id?: string;
  repoFullName: string;
  number: number;
  title: string;
  url: string;
}

export interface OptionalIssueRef {
  repoFullName: string;
  number: number;
  title?: string;
  url?: string;
}

export interface PullRequestRef {
  repoFullName: string;
  number: number;
  url?: string;
}

/**
 * Dispatch-owned identity of the PR-fix queue item backing a followup-pr
 * task (#1044). `id` is stable for the persistent PrFixQueueItem; `generation`
 * starts at 1 and changes only when Dispatch creates a fresh dispatchable
 * attempt. Consumers treat the pair as opaque work identity and must not
 * derive queue policy from the number.
 */
export interface PrFixItemIdentity {
  id: string;
  generation: number;
  /**
   * #1256: per-hand-out receipt token minted for THIS hand-out (rotates on
   * every issuance). Workers echo it back on reports; a `capacity-exhausted`
   * settlement is only authorized with it, releasing exactly the hand-out it
   * was issued with. Other outcomes ignore it, so pre-token workers are
   * unaffected.
   */
  handoutToken?: string;
  /**
   * The queue item's PrFixType (#1327). A REBASE item names the mechanical
   * rebase lane: rebase onto the base, reconcile conflicts mechanically,
   * push --force-with-lease, and bail to a human on any semantic conflict.
   * The task's `reasons` carry the full contract; this field lets callers
   * branch without parsing prose.
   */
  fixType?: PrFixType;
  /**
   * #1582: the ORIGINAL CLAIMANT inlined on every hand-out, mirroring the
   * `originalClaimant` of the capability-negotiated `ownership` evidence
   * block (#1569). A consumer that enforces the ownership gate but predates
   * (or cannot perform) the #1532 capability negotiation reads only this
   * field, so the same evidence heals a deployed fleet without a client
   * release. Present whenever the gate authorized the hand-out — which
   * refuses an unresolved claimant in every mode — so a shipped hand-out
   * always names one. Additive: consumers that ignore it are unaffected.
   */
  originalClaimant?: string;
  /**
   * How the inline claimant was established (see `PrFixOwnershipEvidence.provenance`).
   * Omitted on a legacy row (no recorded source): an inline-only consumer
   * cannot distinguish legacy provenance from a resolved one and must treat
   * the claimant identically. The claimant, not the source, is the authority.
   */
  claimantSource?: string;
}

/**
 * #1689: the merge-conflict marker carried on a REVIEW_FEEDBACK hand-out.
 * A CONFLICTING observation of a PR with live review feedback merges into
 * the review row (review feedback supersedes the mechanical rebase lane);
 * the flag says the base is dirty at the recorded head, and the hand-out's
 * `reasons` carry the short rebase-before-review-fixes instruction. Absent
 * whenever the row holds no marker, so every other hand-out stays
 * byte-identical.
 */
export interface PrFixMergeConflictFlag {
  /** PR head SHA at the CONFLICTING observation; null when it carried none. */
  observedHeadSha: string | null;
  /** ISO-8601 stamp of the observation that recorded the marker. */
  flaggedAt: string;
}

export interface IdleTask {
  type: "idle";
  shouldRun: false;
  reason: string;
  /**
   * #1532: the versioned intake acknowledgment. Present only when the
   * polling client declared an intake contract (a scope or a capability) —
   * an ordinary consumer's task stays byte-identical to the pre-#1532 shape.
   */
  intake?: IntakeAck;
  /**
   * #1917 review: the escalation brief for an item this identity owns but the
   * poll could not hand out (PR-fix queue ownership, a grooming-admission
   * hold, or a park). The decision must not be lost behind settlement.
   */
  escalation?: EscalationHandoff;
  /**
   * #1918 review: EVERY unconsumed hand-off addressed to this identity,
   * oldest-applied first — the idle response cannot hand out the issues, so
   * it must at least name them: `escalation` alone carries only the oldest
   * brief, and several filtered issues sharing a destination would otherwise
   * hide behind it. Each entry carries its OWN full brief (#1918 review
   * round 5): the destination may not be able to claim the oldest issue, and
   * a later escalation whose question is only listed — never delivered —
   * stays unreadable while the oldest holds. The full brief for a claimed
   * or handed-out issue still rides on its own task. #1918 review (round 6):
   * the same list rides on EVERY next-task response, idle or not, so a
   * destination that keeps receiving unrelated tasks is never served the
   * other work's card without this identity's pending decisions.
   */
  pendingEscalations?: PendingEscalationRef[];
}

/**
 * #1918 review: one entry of `IdleTask.pendingEscalations` — a full hand-off
 * brief addressed to this identity, with the issue coordinates required (the
 * idle response names no issue otherwise).
 */
export interface PendingEscalationRef extends EscalationHandoff {
  repo: string;
  issueNumber: number;
}

/**
 * #1917: the escalation hand-off carried on a task.
 *
 * The escalated item IS the transferred issue, so the question the reporting
 * worker could not answer has to travel with the hand-out — otherwise the
 * escalation identity receives a card with no brief. Delivery is NOT tied to
 * the task type: the destination also receives it on a `followup-pr` hand-out
 * for the same issue, and on an `idle` response when the issue could not be
 * handed out at all (its linked PR belongs to the PR-fix queue, or a hold
 * withholds it), so PR-fix settlement can never swallow the decision.
 *
 * The block is present only for an issue that carries an unconsumed escalation
 * addressed to the polling identity; every other task stays byte-identical.
 */
export interface EscalationHandoff {
  target: string;
  decisionNeeded: string;
  alternativesConsidered: string[];
  evidence?: string;
  workCompleted?: string;
  lane: string;
  identity: string;
  /**
   * #1918 review: the coordinates of the escalated issue. A hand-out already
   * names its issue, but an `idle` response carries none — without them the
   * destination cannot tell which issue the decision belongs to.
   */
  repo?: string;
  issueNumber?: number;
}

export interface ImplementTask {
  type: "implement";
  shouldRun: true;
  agentName: string;
  lane?: string;
  issue: IssueRef;
  instructions: string;
  stopAfter: string;
  forbiddenActions: string[];
  /** #1532: the versioned intake acknowledgment (see `IdleTask.intake`). */
  intake?: IntakeAck;
  /** #1917: the escalation brief (see `EscalationHandoff`). */
  escalation?: EscalationHandoff;
  /**
   * #1918 review (round 6): every unconsumed hand-off addressed to this
   * identity, attached to EVERY next-task response (see `IdleTask
   * .pendingEscalations`) — a destination kept busy with unrelated work must
   * still receive the escalation of an issue this poll could not hand out.
   */
  pendingEscalations?: PendingEscalationRef[];
}

export interface FollowupPrTask {
  type: "followup-pr";
  shouldRun: true;
  agentName: string;
  lane?: string;
  /**
   * #1569: the versioned OWNING-side evidence — the row's authoritative
   * owning lane and its ORIGINAL CLAIMANT, separate from `agentName` (the
   * receiving consumer of THIS hand-out) and from `author` (the PR pusher).
   * A new hand-out recipient never becomes the claimant.
   *
   * Provenance: captured at ingestion/materialization from a live Lease,
   * a single `agent/*` label, a single `owner/*` label, or (no linked
   * issue) the PR author. An operator stamp sets provenance "operator"
   * on an unresolved row and never overrides a recorded claimant.
 * `provenance` names which. Missing-value behavior: a row with no
 * resolvable claimant carries provenance "missing" | "ambiguous" |
 * "legacy". The ownership gate refuses such a row in every mode. The
 * block rides on a granted hand-out only, so a shipped task always names
 * a claimant. The queue listing shows the null claimant of a row that
 * still needs recovery.
   *
   * Present only when the polling client was granted the
   * `pr-ownership-evidence:1` intake capability (#1532 negotiation);
   * the versioned block itself stays invisible to an un-negotiated
   * consumer. #1582 additionally mirrors the claimant inline on
   * `prFixItem.originalClaimant` for every hand-out, so a gate-enforcing
   * consumer that never negotiated still receives the evidence.
   */
  ownership?: PrFixOwnershipEvidence;
  issue?: OptionalIssueRef;
  pullRequest: PullRequestRef;
  prFixItem?: PrFixItemIdentity;
  /**
   * #1674: the versioned model-assist transport block, shipped only on a
   * REBASE hand-out to a poll granted the `rebase-model-executor:1`
   * capability whose agent is in the operator model-worker pool. Carries the
   * granted capability identity and the item's bounded semantic-conflict
   * context. Every other hand-out stays byte-identical without it.
   */
  rebaseModel?: RebaseModelAssist;
  /**
   * #1689: present only when the row's merge-conflict marker is live — the
   * PR is CONFLICTING against its base while this review feedback is
   * dispatched. The task's `reasons` carry the rebase-before-review-fixes
   * instruction; this field lets consumers branch without parsing prose.
   */
  mergeConflict?: PrFixMergeConflictFlag;
  reasons: string[];
  instructions: string;
  stopAfter: string;
  forbiddenActions: string[];
  /** #1532: the versioned intake acknowledgment (see `IdleTask.intake`). */
  intake?: IntakeAck;
  /**
   * #1917 review: the escalation brief of the row's linked issue, when that
   * issue carries an unconsumed escalation addressed to this identity. The
   * transfer can land while the PR-fix queue still owns the item, so the
   * follow-up hand-out must not deliver the card without the decision.
   */
  escalation?: EscalationHandoff;
  /**
   * #1918 review (round 6): every unconsumed hand-off addressed to this
   * identity, attached to EVERY next-task response (see `IdleTask
   * .pendingEscalations`) — a destination kept busy with unrelated work must
   * still receive the escalation of an issue this poll could not hand out.
   */
  pendingEscalations?: PendingEscalationRef[];
}

export type AgentTask = IdleTask | ImplementTask | FollowupPrTask;

const IMPLEMENT_INSTRUCTIONS =
  "Claim or work the assigned issue. Open or update exactly one PR, then stop. Do not merge, groom unrelated issues, or claim another issue.";

const IMPLEMENT_STOP_AFTER =
  "One PR is open or updated for the issue. Push remaining work to a follow-up issue.";

const FOLLOWUP_PR_INSTRUCTIONS =
  "Fix the existing pull request. Update it with the requested changes, then stop. Do not merge, open new PRs, or claim another issue.";

const FOLLOWUP_PR_STOP_AFTER =
  "The queued PR has been updated with the requested fixes. Push remaining work to a follow-up.";

const IMPLEMENT_FORBIDDEN = [
  "Merging any pull request",
  "Grooming unrelated issues",
  "Claiming another issue while this one is open",
];

const FOLLOWUP_PR_FORBIDDEN = [
  "Merging any pull request",
  "Opening a new pull request",
  "Claiming another issue while this PR is queued",
];

export function createIdleTask(
  reason: string,
  options: {
    intake?: IntakeAck;
    escalation?: EscalationHandoff;
    pendingEscalations?: PendingEscalationRef[];
  } = {},
): IdleTask {
  return {
    type: "idle",
    shouldRun: false,
    reason,
    ...(options.intake ? { intake: options.intake } : {}),
    ...(options.escalation ? { escalation: options.escalation } : {}),
    ...(options.pendingEscalations && options.pendingEscalations.length > 0
      ? { pendingEscalations: options.pendingEscalations }
      : {}),
  };
}

export interface ImplementTaskInput {
  agentName: string;
  lane?: string;
  issue: IssueRef;
  instructions?: string;
  stopAfter?: string;
  forbiddenActions?: string[];
  /** #1532: the versioned intake acknowledgment (see `IdleTask.intake`). */
  intake?: IntakeAck;
  /** #1917: the escalation brief (see `EscalationHandoff`). */
  escalation?: EscalationHandoff;
}

export function createImplementTask(input: ImplementTaskInput): ImplementTask {
  return {
    type: "implement",
    shouldRun: true,
    agentName: input.agentName,
    lane: input.lane,
    issue: input.issue,
    instructions: input.instructions ?? IMPLEMENT_INSTRUCTIONS,
    stopAfter: input.stopAfter ?? IMPLEMENT_STOP_AFTER,
    forbiddenActions: input.forbiddenActions ? [...input.forbiddenActions] : [...IMPLEMENT_FORBIDDEN],
    ...(input.intake ? { intake: input.intake } : {}),
    ...(input.escalation ? { escalation: input.escalation } : {}),
  };
}

export interface FollowupPrTaskInput {
  agentName: string;
  lane?: string;
  /** #1569: versioned owning-side evidence (see `FollowupPrTask.ownership`). */
  ownership?: PrFixOwnershipEvidence;
  issue?: OptionalIssueRef;
  pullRequest: PullRequestRef;
  prFixItem?: PrFixItemIdentity;
  /** #1674: versioned model-assist transport block (see `FollowupPrTask.rebaseModel`). */
  rebaseModel?: RebaseModelAssist;
  /** #1689: merge-conflict marker (see `FollowupPrTask.mergeConflict`). */
  mergeConflict?: PrFixMergeConflictFlag;
  reasons: string[];
  instructions?: string;
  stopAfter?: string;
  forbiddenActions?: string[];
  /** #1532: the versioned intake acknowledgment (see `IdleTask.intake`). */
  intake?: IntakeAck;
  /** #1917: the escalation brief (see `FollowupPrTask.escalation`). */
  escalation?: EscalationHandoff;
}

export function createFollowupPrTask(input: FollowupPrTaskInput): FollowupPrTask {
  return {
    type: "followup-pr",
    shouldRun: true,
    agentName: input.agentName,
    lane: input.lane,
    issue: input.issue,
    pullRequest: input.pullRequest,
    prFixItem: input.prFixItem,
    reasons: input.reasons,
    instructions: input.instructions ?? FOLLOWUP_PR_INSTRUCTIONS,
    stopAfter: input.stopAfter ?? FOLLOWUP_PR_STOP_AFTER,
    forbiddenActions: input.forbiddenActions ? [...input.forbiddenActions] : [...FOLLOWUP_PR_FORBIDDEN],
    ...(input.ownership ? { ownership: input.ownership } : {}),
    ...(input.rebaseModel ? { rebaseModel: input.rebaseModel } : {}),
    ...(input.mergeConflict ? { mergeConflict: input.mergeConflict } : {}),
    ...(input.intake ? { intake: input.intake } : {}),
    ...(input.escalation ? { escalation: input.escalation } : {}),
  };
}

