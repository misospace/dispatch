/**
 * Linked PR Health Module
 *
 * Computes normalized linked PR health metadata for issues that have associated PRs.
 * This enables issue queues, board views, and worker preflight to consume the same
 * normalized signal instead of shelling out to `gh pr view` for every candidate.
 *
 * Detection rules:
 * - Use GitHub linked PR references where possible (via pull_requests field), not only title/body regex.
 * - Use current aggregate reviewDecision for requested changes.
 * - Use statusCheckRollup or check-runs/status contexts for CI failures.
 * - Treat merge conflicts as actionable when PR state clearly indicates conflict (DIRTY, CONFLICTING).
 * - Do NOT treat BLOCKED alone as actionable unless paired with failing checks or requested changes.
 * - Do NOT treat BEHIND alone as actionable unless paired with failing checks.
 * - Ignore draft, closed, and merged PRs for active follow-up.
 */

import { isReviewerCheckName } from "@/lib/reviewer-observation";

// ─── Types ──────────────────────────────────────────────────────────────────

/**
 * Individual check failure information.
 */
export interface CheckFailure {
  name: string;
  conclusion: string; // "failure", "cancelled", "timed_out", "action_required"
}

/**
 * A single linked PR's health snapshot.
 */
export interface LinkedPrHealth {
  /** The PR URL (e.g. https://github.com/org/repo/pull/123) */
  linkedPrUrl: string;
  /** The PR number */
  linkedPrNumber: number;
  /** Current review decision from GitHub's aggregate (APPROVED, CHANGES_REQUESTED, REVIEW_REQUIRED, etc.) or null */
  reviewDecision: string | null;
  /** Merge state status from GitHub API (CLEAN, DIRTY, BEHIND, UNSTABLE, HAS_HOOKS, BLOCKED, CONFLICTING) or null */
  mergeStateStatus: string | null;
  /** List of failing CI/check-run checks */
  failingChecks: CheckFailure[];
  /** Whether the PR has a clear merge conflict */
  hasMergeConflict: boolean;
  /** Whether the issue needs follow-up based on all health signals combined */
  needsFollowup: boolean;
  /** Human-readable reasons why follow-up is needed (empty when needsFollowup is false) */
  followupReasons: string[];
  /**
   * #1833: review-domain signals that were deliberately NOT counted as
   * follow-up (reviewer-job check failures without PR-owned evidence, a
   * current-head reviewer envelope with zero findings). Audit surface only —
   * they never feed `needsFollowup` and are never persisted as reasons.
   */
  deferredSignals: string[];
}

/**
 * Input representing a single GitHub PR as seen by Dispatch.
 * Populated from the GitHub API via fetchPullRequests or webhook events.
 */
export interface PrHealthInput {
  url: string;
  number: number;
  state: "open" | "closed" | "merged";
  draft: boolean;
  mergedAt: string | null;
  mergeStateStatus: string | null; // GitHub API field
  reviewDecision: string | null;   // GitHub API aggregate review decision
  checkFailures: CheckFailure[];    // Failing check runs or status contexts
  /**
   * #1833: the current-head machine envelope of a configured reviewer,
   * observed while this health input was built. `actionable: false` means the
   * authoritative envelope carries no PR-owned finding — an aggregate
   * CHANGES_REQUESTED driven by that abstention is a review-owned hold, not
   * implementation work. Null/absent means no authoritative observation (not
   * configured, not current, refused envelope): behavior is unchanged.
   */
  reviewerObservation?: { actionable: boolean } | null;
}

// ─── Constants ──────────────────────────────────────────────────────────────

/**
 * PR states that are excluded from active follow-up.
 * Draft, closed, and merged PRs are not actionable for issue health signals.
 */
const EXCLUDED_STATES = new Set(["closed", "merged"]);

/**
 * States indicating a clear merge conflict (actionable regardless of other signals).
 */
export const CONFLICTING_STATUSES = new Set(["dirty", "conflicting"]);

/**
 * States that are NOT actionable on their own — they only matter when paired
 * with failing checks or requested changes.
 */
const NON_ACTIONABLE_MERGE_STATES = new Set(["behind", "blocked", "unstable", "has_hooks", "unknown"]);

/**
 * Check conclusions that indicate a failure requiring follow-up.
 */
export const FAILURE_CONCLUSIONS = new Set(["failure", "cancelled", "timed_out", "action_required"]);

/**
 * Review decisions that indicate work is needed on the PR.
 */
const ACTIONABLE_REVIEW_DECISIONS = new Set(["CHANGES_REQUESTED"]);

// ─── Core Logic ─────────────────────────────────────────────────────────────

/**
 * Compute linked PR health for a single PR input.
 *
 * Returns null if the PR should be ignored (draft, closed, merged).
 * Otherwise returns a normalized health snapshot.
 */
export function computeLinkedPrHealth(input: PrHealthInput): LinkedPrHealth | null {
  // Ignore draft, closed, and merged PRs for active follow-up
  if (input.draft || EXCLUDED_STATES.has(input.state)) {
    return null;
  }

  // #1833: a failed check under a configured reviewer-job name never counts
  // as implementation follow-up here. This surface has no job log to prove a
  // PR-caused config failure, and deferring loses nothing: the follow-up
  // ingestion path (which reads the log) is the producer for that class.
  const deferredSignals: string[] = [];
  const failingChecks: CheckFailure[] = [];
  for (const failure of input.checkFailures) {
    if (!FAILURE_CONCLUSIONS.has(failure.conclusion.toLowerCase())) continue;
    if (isReviewerCheckName(failure.name)) {
      deferredSignals.push(`reviewer_check_failure:${failure.name}`);
    } else {
      failingChecks.push(failure);
    }
  }

  const hasMergeConflict = CONFLICTING_STATUSES.has(input.mergeStateStatus?.toLowerCase() ?? "");

  // #1833: an aggregate CHANGES_REQUESTED that a current-head reviewer
  // envelope proves to carry no PR-owned finding is withheld — missing
  // reviewer approval is not evidence the PR needs code. Unknown provenance
  // (no observation) keeps the aggregate signal actionable; real human
  // requested changes are never suppressed by a reviewer envelope.
  let hasActionableReview = ACTIONABLE_REVIEW_DECISIONS.has(input.reviewDecision ?? "");
  if (hasActionableReview && input.reviewerObservation && !input.reviewerObservation.actionable) {
    hasActionableReview = false;
    deferredSignals.push("reviewer_hold_no_pr_owned_findings");
  }

  // Determine follow-up reasons
  const followupReasons: string[] = [];

  if (hasActionableReview) {
    followupReasons.push("changes_requested");
  }

  if (failingChecks.length > 0) {
    followupReasons.push("failing_checks");
  }

  if (hasMergeConflict) {
    followupReasons.push("merge_conflict");
  }

  // Check for non-actionable merge states that are paired with other signals
  const isNonActionableMerge = NON_ACTIONABLE_MERGE_STATES.has(input.mergeStateStatus?.toLowerCase() ?? "");
  if (isNonActionableMerge && (failingChecks.length > 0 || hasActionableReview)) {
    // Include the merge state as a reason when paired with other actionable signals
    followupReasons.push(`merge_state_${input.mergeStateStatus?.toLowerCase() ?? "unknown"}`);
  }

  const needsFollowup = followupReasons.length > 0;

  return {
    linkedPrUrl: input.url,
    linkedPrNumber: input.number,
    reviewDecision: input.reviewDecision,
    mergeStateStatus: input.mergeStateStatus,
    failingChecks,
    hasMergeConflict,
    needsFollowup,
    followupReasons,
    deferredSignals,
  };
}

// ─── Persistence Mapping ──────────────────────────────────────────────────────

/**
 * The linked-PR-health columns persisted on the Issue row. Shared by the
 * reconcile job and the on-demand refresh endpoint so both write the same shape.
 */
export interface PersistedLinkedPrHealth {
  linkedPrNumber: number | null;
  linkedPrUrl: string | null;
  linkedPrNeedsFollowup: boolean;
  linkedPrFollowupReasons: string[];
  linkedPrReviewDecision: string | null;
  linkedPrMergeState: string | null;
  linkedPrHealthCheckedAt: Date;
}

/**
 * Map a computed health snapshot to the persisted Issue columns. A null health
 * (no linked PR, or a draft/closed/merged PR that isn't actionable) clears the
 * fields while still stamping the checked-at time.
 */
export function toPersistedLinkedPrHealth(
  health: LinkedPrHealth | null,
  checkedAt: Date = new Date(),
): PersistedLinkedPrHealth {
  if (!health) {
    return {
      linkedPrNumber: null,
      linkedPrUrl: null,
      linkedPrNeedsFollowup: false,
      linkedPrFollowupReasons: [],
      linkedPrReviewDecision: null,
      linkedPrMergeState: null,
      linkedPrHealthCheckedAt: checkedAt,
    };
  }
  return {
    linkedPrNumber: health.linkedPrNumber,
    linkedPrUrl: health.linkedPrUrl,
    linkedPrNeedsFollowup: health.needsFollowup,
    linkedPrFollowupReasons: health.followupReasons,
    linkedPrReviewDecision: health.reviewDecision,
    linkedPrMergeState: health.mergeStateStatus,
    linkedPrHealthCheckedAt: checkedAt,
  };
}

