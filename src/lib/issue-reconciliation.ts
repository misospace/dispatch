import { ACTIVE_STATUS_LABELS, GitHubIssue } from "@/types";
import { GithubPR, closeIssue as githubCloseIssue, addIssueLabel as githubAddIssueLabel, removeIssueLabel as githubRemoveIssueLabel, fetchIssue as githubFetchIssue, fetchReopenAfter as githubFetchReopenAfter, ReopenTimelineTerminalError, ReopenTimelineUnreadableError } from "@/lib/github";
import { getDefaultClaimableLane, isBacklogLane, resolveLaneId } from "@/lib/lane-config";
import { classifyLaneByHeuristics } from "@/lib/issue-lane";
import { LinkedPrHealth } from "@/lib/linked-pr-health";
import { transitionIssueStatus } from "@/lib/issue-status";

// ─── Lane Classification Helpers ──────────────────────────────────────────────

// The heuristic lane classifier lives in @/lib/issue-lane (single source of
// truth shared with the lane route). Re-exported here for existing callers.
export { evaluateLaneSignals, classifyLaneByHeuristics } from "@/lib/issue-lane";

/**
 * Determine whether a stale backlog lane should be reclassified.
 *
 * An issue with currentLane=backlog that currently carries an active status
 * label (ready / in-progress / in-review) is stuck and must be reclassified.
 * Returns the new lane to use, or null when no reclassification is needed.
 *
 * Delegates to classifyLaneByHeuristics so escalation signals from title/body
 * are respected. Falls back to the default claimable lane if the classifier
 * still returns a backlog lane (e.g. stale text mentions) — an active-status
 * issue must never stay in the backlog lane.
 */
export function shouldReclassifyStaleBacklog(
  existingLane: string | null,
  title: string,
  body: string | null,
  currentLabels: string[],
): string | null {
  const resolved = resolveLaneId(existingLane);
  if (!resolved || !isBacklogLane(resolved)) {
    return null;
  }

  const labelSet = new Set(currentLabels.map((l) => l.toLowerCase()));

  // Don't reclassify when the issue still has status/backlog
  if (labelSet.has("status/backlog")) {
    return null;
  }

  // Only reclassify for active statuses
  const hasActiveStatus = ACTIVE_STATUS_LABELS.some((s) => labelSet.has(s));
  if (!hasActiveStatus) {
    return null;
  }

  // Reuse the same heuristic classifier as first-time classification.
  const classification = classifyLaneByHeuristics(title, body, currentLabels);

  // If classifier still says backlog (stale text mentions), fall back to default
  // claimable lane. An issue with an active status label must never remain in
  // the backlog lane.
  if (isBacklogLane(classification.lane)) {
    return getDefaultClaimableLane()?.id ?? "default";
  }

  return classification.lane;
}

// ─── Merged PR Detection ─────────────────────────────────────────────────────

/**
 * Pattern used by wishlist workers when referencing issues in PR bodies.
 */
const FIXING_PATTERNS = [
  /fix(?:es)?\s+#(\d+)/gi,
  /close[sd]?\s+#(\d+)/gi,
  /resolve[sd]?\s+#(\d+)/gi,
];

/**
 * Extract issue numbers referenced in a PR body as fixing/closing references.
 */
export function extractFixingIssueNumbers(body: string | null): number[] {
  if (!body) return [];
  const numbers = new Set<number>();
  for (const pattern of FIXING_PATTERNS) {
    const matches = body.matchAll(pattern);
    for (const match of matches) {
      const num = parseInt(match[1], 10);
      if (!isNaN(num)) numbers.add(num);
    }
  }
  return Array.from(numbers);
}

/**
 * Check if a PR branch name suggests it fixes a specific issue.
 * Pattern: fix/issue-{number}-slug or similar variants.
 */
export function prBranchMatchesIssue(branch: string, issueNumber: number): boolean {
  const pattern = new RegExp(`(?:^|[-_/])issue[-_/]?${issueNumber}(?:[-_/]|$)|^(?:fix\\/)?${issueNumber}`, "i");
  return pattern.test(branch);
}

// ─── Open PR Health Check ─────────────────────────────────────────────────────

/**
 * Health status of an open PR from the perspective of issue reconciliation.
 */
export type PrHealthStatus = "healthy" | "needs_work";

export interface PrHealthCheck {
  prNumber: number;
  url: string;
  headRefName: string;
  reviewDecision: string | null;
  mergeStateStatus: string | null;
  status: PrHealthStatus;
  reason: string;
}

/**
 * Human-readable reason for a single canonical follow-up reason code, used to
 * build the audit-log-facing `PrHealthCheck.reason` string.
 */
function describeFollowupReason(reason: string, health: LinkedPrHealth): string {
  switch (reason) {
    case "changes_requested":
      return "Review changes requested";
    case "failing_checks": {
      const names = health.failingChecks.map((c) => c.name).filter(Boolean).join(", ");
      return names ? `Failing checks: ${names}` : "PR has failing checks";
    }
    case "merge_conflict":
      return `Merge state is ${health.mergeStateStatus}`;
    default:
      return `Merge state is ${health.mergeStateStatus}`;
  }
}

/**
 * Check the health of an open PR. Thin adapter over the canonical
 * `computeLinkedPrHealth` actionability signal (@/lib/linked-pr-health) —
 * BEHIND/BLOCKED/UNKNOWN merge states are not actionable on their own;
 * failing checks, CHANGES_REQUESTED reviews, and merge conflicts are.
 *
 * `health` is the precomputed LinkedPrHealth for this PR (or null when the
 * health fetch failed or produced no signal). Missing health is treated
 * conservatively as healthy so a transient fetch failure never falsely
 * flags a PR as needing work.
 */
export function checkPrHealth(pr: GithubPR, health: LinkedPrHealth | null): PrHealthCheck {
  const reviewDecision = pr.reviewDecision ?? null;
  const mergeStateStatus = pr.mergeStateStatus ?? null;

  let status: PrHealthStatus;
  let reason: string;
  if (health && health.needsFollowup) {
    status = "needs_work";
    reason = health.followupReasons.map((r) => describeFollowupReason(r, health)).join("; ");
  } else {
    status = "healthy";
    reason = "PR is open and healthy/pending";
  }

  return {
    prNumber: pr.number,
    url: pr.url,
    headRefName: pr.head?.ref ?? "",
    reviewDecision,
    mergeStateStatus,
    status,
    reason,
  };
}

// ─── Reconciliation Actions ──────────────────────────────────────────────────

/**
 * A single reconciliation action to apply to an issue.
 */
export interface ReconciliationAction {
  type: "close_issue" | "add_label" | "remove_label" | "set_status";
  issueNumber: number;
  repoFullName: string;
  label?: string;
  reason: string;
}

/**
 * Result of executing a single reconciliation action against GitHub.
 */
export interface ExecutedAction {
  action: ReconciliationAction;
  success: boolean;
  error?: string;
  /**
   * Why a close never reached GitHub because the pre-write verification held
   * it (#1730 review). A held close is not a failed write: the caller records
   * a skip annotation, not an error, and the next pass re-decides.
   */
  closeHeldReason?: string;
  beforeLabels: string[];
  afterLabels: string[];
}

/**
 * Result of reconciling a single issue against PR state.
 */
export interface IssueReconciliationResult {
  issueNumber: number;
  repoFullName: string;
  actions: ReconciliationAction[];
  hasOpenPr: boolean;
  openPrNeedsWork: boolean;
  isClosedByMergedPr: boolean;
  /**
   * Why a close was withheld (#1727): the merge stayed correlated to the
   * issue, but a recorded reopen/close observation postdates it, so closing
   * would override a maintainer. The caller logs the skip and never closes;
   * the issue's other status handling still applies.
   */
  closeSkippedReason?: string | null;
}

// ─── Reopen Evidence (#1727) ─────────────────────────────────────────────────

/**
 * Client shape for reading reopen observations. Structurally satisfied by
 * Prisma, the same way `LifecycleEventClient` is.
 */
type ReopenEvidenceClient = {
  issueLifecycleEvent: {
    findMany(args: {
      where: { issueId: { in: string[] }; kind: string };
      select: { issueId: true; occurredAt: true };
    }): Promise<Array<{ issueId: string; occurredAt: Date }>>;
  };
};

/**
 * How a reopen-or-recorded-close observation was made. Both withhold the close;
 * the distinction keeps the skip note honest about what was actually seen.
 * `reopened` is an observed reopen (the lifecycle stream or the forge
 * timeline). `recorded-close` is a still-open cache row whose `closedAt`
 * postdates the merge: GitHub nulls `closed_at` on reopen, so the row proves a
 * close→reopen cycle, not a reopen timestamp of its own.
 */
export type ReopenEvidenceSource = "reopened" | "recorded-close";

export interface ReopenEvidence {
  at: Date;
  source: ReopenEvidenceSource;
}

/**
 * Latest authoritative reopen observation per issue, from the sync-recorded
 * `issue_reopened` lifecycle stream (#1727). Sync writes one when it sees the
 * state move closed → open, so the event outlives the cache row's `closedAt`
 * (the sync upsert nulls it on reopen) and is the durable evidence that a
 * maintainer reopened an issue the reconciler closed on a merge.
 */
export async function loadReopenEvidence(
  client: ReopenEvidenceClient,
  issueIdsByNumber: Map<number, string>,
): Promise<Map<number, ReopenEvidence>> {
  const latest = new Map<number, ReopenEvidence>();
  if (issueIdsByNumber.size === 0) return latest;

  const numberByIssueId = new Map<string, number>();
  for (const [number, issueId] of issueIdsByNumber) numberByIssueId.set(issueId, number);

  const events = await client.issueLifecycleEvent.findMany({
    where: { issueId: { in: [...issueIdsByNumber.values()] }, kind: "issue_reopened" },
    select: { issueId: true, occurredAt: true },
  });
  for (const event of events) {
    const number = numberByIssueId.get(event.issueId);
    if (number === undefined) continue;
    const prev = latest.get(number);
    if (!prev || event.occurredAt > prev.at) {
      latest.set(number, { at: event.occurredAt, source: "reopened" });
    }
  }
  return latest;
}

/**
 * A close held by the pre-write verification (#1730 review). `retryable`
 * separates a verification that could not run — a failed read, where the
 * next attempt may re-verify — from one that answered (closed upstream, or
 * reopened after the merge), where another attempt would only write over
 * the answer.
 */
export class CloseHeldError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = "CloseHeldError";
  }
}

/** Stable skip note for the terminal over-bound park (#1730 review). */
export const REOPEN_TIMELINE_PARK_NOTE =
  "reopen timeline exceeded the bounded confirmation window; close parked for operator action";

/** Stable skip note for a timeline entry that can never be placed (#1730 review). */
export const REOPEN_TIMELINE_UNREADABLE_NOTE =
  "reopen timeline carries an entry with no usable timestamp; close parked for operator action";

/**
 * Stable skip note for a close authority that cannot be ordered (#1730 review):
 * several merged pull requests name the issue and one carries no parseable
 * `merged_at`, so "newest" is not knowable and no merge earns the close.
 */
export const CLOSE_AUTHORITY_AMBIGUOUS_MERGE_NOTE =
  "several merged pull requests name this issue and one carries no usable merge time; cannot tell which merge is newest, so the close waits for the operator";

/**
 * Stable audit note for the mirror repair (#1730 review): a cached `closedAt`
 * newer than the merge, on a row GitHub reports open and whose bounded timeline
 * read found no post-merge reopen. `Issue.closedAt` can be a locally stamped
 * value (sync's fallback for a close GitHub sent without `closed_at`, the
 * groomer, an agent close report), so the forge read refutes it and the field
 * is cleared rather than withholding every pass forever.
 */
export const REOPEN_CLOSE_CACHE_CLEARED_NOTE =
  "cached close refuted by the forge timeline on an open issue; mirror cleared so the close follows its normal evidence";

/**
 * Re-confirm a merge-driven close against the forge before EVERY write attempt
 * (#1730 review). The pass-start confirmation is minutes stale by close time;
 * a single pre-close glance that never repeats leaves the retry chain writing
 * blind: an ambiguous PATCH (a timed-out attempt may already have applied)
 * followed by a maintainer close→reopen, or a hold/reopen landing between
 * attempts, would be closed over unobserved. So each attempt re-runs the
 * bounded reopen timeline check since the merge, then — last, immediately
 * before the single-attempt PATCH — re-reads the live snapshot, so a hold or
 * edit landing while the timeline paginates cannot slip past an already-known
 * check. A failed read holds retryably (fail closed — the next attempt
 * re-verifies, and an ambiguous earlier PATCH is settled by this read either
 * way); an answered verification holds non-retryably. The residual window is
 * the single request between this final read and the PATCH — GitHub offers no
 * conditional close; docs/issue-lifecycle-events.md documents it.
 *
 * `plannedUpdatedAt` is the pass-start snapshot's `updated_at`. The close is
 * authorized only when the live snapshot still matches it (#1727 review): a
 * stamp that moved means the issue was edited after the pass decided (a label,
 * an assignee, a body edit, a claim, or a close→reopen pair the timeline read
 * missed) and the plan is no longer the plan. A stamp that cannot be compared
 * (either side missing or unparseable) is unverifiable current state, so it
 * fails closed too — a clean reopen timeline establishes only reopen history,
 * not that labels/claim/hold or the closing plan still match.
 */
export async function verifyReconcileClose(
  repoFullName: string,
  issueNumber: number,
  authority: { number: number; merged_at?: string | null } | null | undefined,
  plannedUpdatedAt?: string | null,
): Promise<void> {
  // Merge authority must be orderable before anything is asked of the forge:
  // without a `since` bound there is nothing to ask, and a retry would not
  // change that, so this short-circuits with no timeline read.
  const mergedAtMs = authority?.merged_at ? Date.parse(authority.merged_at) : NaN;
  if (Number.isNaN(mergedAtMs)) {
    throw new CloseHeldError(
      `merged PR #${authority?.number ?? "?"} carries no usable merge time; cannot re-confirm the close does not override a reopen`,
      false,
    );
  }

  // Bounded reopen-timeline confirmation runs before the final snapshot read,
  // so a hold or edit landing during timeline pagination is caught by the last
  // live read below rather than slipping past an already-known check.
  try {
    const reopenedAt = await githubFetchReopenAfter(repoFullName, issueNumber, new Date(mergedAtMs));
    if (reopenedAt) {
      throw new CloseHeldError(
        `reopened after merged PR #${authority!.number} (reopen observed ${reopenedAt.toISOString()}); close held`,
        false,
      );
    }
  } catch (error) {
    if (error instanceof CloseHeldError) throw error;
    // A terminal park, not a transient failure: paging further is unbounded cost
    // and an unplaceable entry stays unplaceable, so an operator close on
    // GitHub is what discharges either one.
    if (error instanceof ReopenTimelineTerminalError) {
      throw new CloseHeldError(
        error instanceof ReopenTimelineUnreadableError
          ? REOPEN_TIMELINE_UNREADABLE_NOTE
          : REOPEN_TIMELINE_PARK_NOTE,
        false,
      );
    }
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`${repoFullName}: reopen re-confirmation before close failed (${message}); close is held`);
    throw new CloseHeldError("reopen re-confirmation failed; holding close for a later pass", true);
  }

  // Final live snapshot read, the last thing before the single-attempt PATCH.
  let live: { state: string; updated_at?: string | null };
  try {
    live = await githubFetchIssue(repoFullName, issueNumber);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`${repoFullName}: live issue recheck before close failed (${message}); close is held`);
    throw new CloseHeldError("live issue recheck failed; holding close for a later pass", true);
  }
  if (live.state !== "open") {
    throw new CloseHeldError("issue already closed upstream; no close needed", false);
  }

  const plannedAtMs = plannedUpdatedAt ? Date.parse(plannedUpdatedAt) : NaN;
  const liveAtMs = live.updated_at ? Date.parse(live.updated_at) : NaN;
  // Fail closed on unverifiable state (#1727 review): a stamp that cannot be
  // compared is not a clean snapshot. The note carries no stamp (#1730 review):
  // an embedded value would defeat the #1363 identical-note suppression. The
  // stamps stay in the log.
  if (Number.isNaN(plannedAtMs) || Number.isNaN(liveAtMs)) {
    console.warn(
      `${repoFullName}: issue #${issueNumber} snapshot cannot be compared (planned ${plannedUpdatedAt ?? "missing"} vs live ${live.updated_at ?? "missing"}); close held fail-closed`,
    );
    throw new CloseHeldError("issue snapshot cannot be verified; holding close for a later pass", false);
  }
  if (liveAtMs !== plannedAtMs) {
    // Non-retryable: another attempt re-reads the same edited issue. The next
    // pass re-plans from the current snapshot and re-decides.
    console.warn(
      `${repoFullName}: issue #${issueNumber} updated_at moved from ${plannedUpdatedAt} to ${live.updated_at}; close re-deciding on a later pass`,
    );
    throw new CloseHeldError("issue changed since this pass planned the close; re-deciding on a later pass", false);
  }
}

/**
 * Full reconciliation result across all repos.
 */
export interface ReconciliationResult {
  reposProcessed: number;
  issuesReconciled: number;
  mergedPrsFound: number;
  openPrsChecked: number;
  issuesClosed: number;
  labelsChanged: number;
  errors: string[];
}

// ─── Reconciliation Engine ────────────────────────────────────────────────────

/**
 * Reconcile a single issue against PR state.
 *
 * Checks:
 * 1. Has a merged PR that closes this issue? → close it, unless a recorded
 *    reopen/close observation postdates the merge (#1727): a merged PR is
 *    completion evidence for the close it caused, never a standing license to
 *    re-close an issue a maintainer reopened.
 * 2. Does an open PR exist for this issue? → check health, update lane
 *
 * `mergedPrs` carries only close-authority PRs (body Fixes/Closes/Resolves
 * keywords — correlation by branch name alone never reaches this function as
 * close evidence). `reopenEvidenceByIssue` is the latest authoritative
 * reopen-or-recorded-close observation per issue number; the caller
 * confirms every close candidate against the forge timeline before passing
 * it in, and a candidate whose confirmation came back unreadable stays in
 * the caller's unreadable set — its emitted close is never executed. When
 * the evidence postdates the authority PR's merge — or the merge carries no
 * usable time to order against — the close is withheld and reported in
 * `closeSkippedReason`. Withholding the close never skips the open-PR
 * health/status paths: a reopen asserts the work is unfinished, and an
 * unorderable merge leaves an open PR's own health as live evidence either way
 * (#1730 review). What only an observed decision may trigger is the
 * in-review-with-no-PR release to ready — an unorderable merge releases
 * nothing, because silence about a reopen is not evidence one happened.
 * `ambiguousAuthorities` names issues that several merged PRs claim with close
 * keywords while at least one of those merges has no parseable time: the
 * newest merge is unknowable, so it withholds like an unreadable merge time
 * and keeps the same fall-through.
 */
export function reconcileIssue(
  issue: { number: number; title: string; body: string | null; labels: string[]; state: string },
  mergedPrs: Map<number, GithubPR>,
  openPrs: Map<number, GithubPR>,
  openPrHealth: Map<number, LinkedPrHealth | null> = new Map(),
  reopenEvidenceByIssue: Map<number, ReopenEvidence> = new Map(),
  ambiguousAuthorities: ReadonlySet<number> = new Set(),
): IssueReconciliationResult {
  const actions: ReconciliationAction[] = [];
  let hasOpenPr = false;
  let openPrNeedsWork = false;
  let isClosedByMergedPr = false;

  let closeSkippedReason: string | null = null;
  // What the withhold rests on. `unorderable-merge` is not a maintainer
  // decision: no reopen was observed, only a merge whose time cannot be
  // placed, and the in-review release below must not claim otherwise.
  let withholdBasis: ReopenEvidenceSource | "unorderable-merge" | null = null;

  // Check for merged closing PRs
  if (issue.state === "open" && mergedPrs.has(issue.number)) {
    const mergedPr = mergedPrs.get(issue.number)!;
    const evidence = reopenEvidenceByIssue.get(issue.number) ?? null;
    // Fail closed without a merge time: with no comparable timestamp, a
    // reopen observation cannot be proven to predate the merge — and with
    // no reopen evidence at all, silence cannot either, because the
    // confirmation that would place a reopen needs the merge as its bound
    // (#1727: missing or ambiguous reopen history withholds the close).
    const mergedAtMs = mergedPr.merged_at ? Date.parse(mergedPr.merged_at) : NaN;
    if (evidence && (Number.isNaN(mergedAtMs) || evidence.at.getTime() > mergedAtMs)) {
      // Name the observation the withhold rests on: a recorded close is not a
      // reopen timestamp, and an operator reading the skip should not have to
      // know which the cached row could and could not prove.
      const merge = Number.isNaN(mergedAtMs) ? "unknown" : new Date(mergedAtMs).toISOString();
      withholdBasis = evidence.source;
      closeSkippedReason =
        evidence.source === "recorded-close"
          ? `close recorded after merged PR #${mergedPr.number} ` +
            `(close recorded ${evidence.at.toISOString()}, merge ${merge}); ` +
            "the row is still open, so a reopen followed the recorded close"
          : `reopened after merged PR #${mergedPr.number} ` +
            `(reopen recorded ${evidence.at.toISOString()}, merge ${merge})`;
      // No close, and no early return: the reopened issue still needs its
      // status handled below, or it strands in whatever column it was in.
    } else if (Number.isNaN(mergedAtMs) || ambiguousAuthorities.has(issue.number)) {
      // Two ways the merge cannot be ordered: its own time is unreadable, or
      // several merged PRs name this issue and one of them is (#1730 review).
      // Either way no confirmation bound exists and no merge is provably the
      // newest, so the close waits.
      closeSkippedReason = Number.isNaN(mergedAtMs)
        ? `merged PR #${mergedPr.number} carries no usable merge time; ` +
          "cannot confirm the close does not override a reopen"
        : CLOSE_AUTHORITY_AMBIGUOUS_MERGE_NOTE;
      withholdBasis = "unorderable-merge";
      // No close, and no early return (#1730 review): an issue that also has an
      // open PR must not lose that pass's open-PR health/status handling. Only
      // the in-review release stays suppressed below — nothing here proves a
      // reopen happened.
    } else {
      actions.push({
        type: "close_issue",
        issueNumber: issue.number,
        repoFullName: "", // caller provides this
        reason: `Fixed by merged PR #${mergedPr.number} (${mergedPr.title})`,
      });
      isClosedByMergedPr = true;
      return {
        issueNumber: issue.number,
        repoFullName: "",
        actions,
        hasOpenPr: false,
        openPrNeedsWork: false,
        isClosedByMergedPr: true,
      };
    }
  }

  // Check for open PRs referencing this issue
  if (issue.state === "open") {
    const matchingOpenPr = openPrs.get(issue.number);
    if (matchingOpenPr) {
      hasOpenPr = true;
      const linkedHealth = openPrHealth.get(issue.number) ?? null;
      const health = checkPrHealth(matchingOpenPr, linkedHealth);
      openPrNeedsWork = health.status === "needs_work";

      const hasInProgress = issue.labels.includes("status/in-progress");
      const hasDone = issue.labels.includes("status/done");
      const hasInReview = issue.labels.includes("status/in-review");

      // If PR needs work, ensure issue is in a lane where workers can pick it up.
      // in-review counts as already-placed: adding in-progress on top of it left
      // issues carrying two status labels, and an in-progress issue with no live
      // Workload is what the bridge's stranded reconciler resets to ready — which
      // re-dispatches and force-pushes over the open PR's branch.
      if (openPrNeedsWork) {
        if (!hasInProgress && !hasDone && !hasInReview) {
          actions.push({
            type: "set_status",
            issueNumber: issue.number,
            repoFullName: "",
            label: "status/in-progress",
            reason: `Open PR #${matchingOpenPr.number} needs work: ${health.reason}`,
          });
        }
      }

      // If PR is healthy and not already in review/done, mark as in-review
      if (!openPrNeedsWork) {
        if (!hasInProgress && !hasDone && !hasInReview) {
          actions.push({
            type: "set_status",
            issueNumber: issue.number,
            repoFullName: "",
            label: "status/in-review",
            reason: `Open PR #${matchingOpenPr.number} is healthy/pending`,
          });
        }
      }
    } else if (issue.labels.includes("status/in-review")) {
      // in-review means a PR existed. No open PR and no merged fixing PR means it
      // is gone (closed unmerged, or emptied and autoclosed by a force-push over
      // the branch) and nothing will ever advance this issue: it is claimed, so
      // the queue skips it, and no Workload backs it. Release it to ready.
      //
      // The same release serves the #1727 withhold: there a merged PR exists but
      // the maintainer's reopen voided it as completion, so an in-review issue
      // with no open PR is unfinished work no worker can see.
      //
      // Deliberately scoped to in-review only. in-progress is NOT reaped here:
      // a running Workload that has not opened its PR yet looks identical from
      // GitHub, and resetting it would double-dispatch. Only the bridge can see
      // Workloads, so in-progress staleness stays its job.
      //
      // An unorderable merge releases nothing: no reopen was observed, and
      // re-dispatching on ambiguity is not the fail-closed answer — the skip
      // note is what the operator acts on.
      if (withholdBasis !== "unorderable-merge") {
        actions.push({
          type: "set_status",
          issueNumber: issue.number,
          repoFullName: "",
          label: "status/ready",
          reason: closeSkippedReason
            ? withholdBasis === "recorded-close"
              ? "fixing PR merged and a close was recorded after it, and the row is still open — releasing to ready"
              : "reopened after its fixing PR merged, with no open PR — releasing to ready"
            : "in-review but no open or merged PR — releasing to ready",
        });
      }
    }
  }

  return {
    issueNumber: issue.number,
    repoFullName: "",
    actions,
    hasOpenPr,
    openPrNeedsWork,
    isClosedByMergedPr,
    closeSkippedReason,
  };
}

// ─── Action Execution ────────────────────────────────────────────────────────

/**
 * Sleep for a given number of milliseconds.
 */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Retry an async operation with exponential backoff.
 * Retries on transient errors (rate limits, network failures).
 * Stops retrying on non-transient errors (404, auth failures, etc.).
 */
async function retryWithBackoff<T>(
  fn: () => Promise<T>,
  maxRetries: number = 3,
  baseDelayMs: number = 1000,
  maxDelayMs: number = 30000,
): Promise<T> {
  let lastError: Error | undefined;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));
      const message = lastError.message.toLowerCase();

      // A verification that answered (not one that failed to run) ends the
      // chain: retrying a decided close would write over the answer.
      if (error instanceof CloseHeldError && !error.retryable) throw lastError;

      // Don't retry on non-transient errors
      if (
        message.includes("404") ||
        message.includes("not found") ||
        message.includes("authentication") ||
        message.includes("forbidden") ||
        message.includes("unauthorized")
      ) {
        throw lastError;
      }

      if (attempt === maxRetries) {
        throw lastError;
      }

      // Exponential backoff with jitter
      const delay = Math.min(baseDelayMs * 2 ** attempt + Math.random() * 500, maxDelayMs);
      console.warn(`GitHub API call failed (attempt ${attempt + 1}/${maxRetries + 1}):`, lastError.message);
      await sleep(delay);
    }
  }

  throw lastError!;
}

/**
 * Execute a single reconciliation action against GitHub.
 * Returns before/after label state for audit logging.
 */
export async function executeAction(
  action: ReconciliationAction,
  currentLabels: string[],
  options?: { maxRetries?: number; verifyClose?: () => Promise<void> },
): Promise<ExecutedAction> {
  const result: ExecutedAction = {
    action,
    success: false,
    beforeLabels: [...currentLabels],
    afterLabels: [...currentLabels],
  };

  const maxRetries = options?.maxRetries ?? 3;

  try {
    switch (action.type) {
      case "close_issue": {
        const verify = options?.verifyClose;
        // Verification runs INSIDE the retry chain (#1730 review): every
        // attempt — including a retry after an ambiguous PATCH — re-reads
        // the live state and re-confirms the reopen timeline before the
        // write. A decided hold stops the chain; a failed verification
        // stays retryable so a later attempt (or pass) re-decides.
        // `singleAttempt` keeps exactly one HTTP request per verified attempt:
        // an internal 429/5xx retry inside closeIssue would re-apply an
        // ambiguous PATCH during the retry window without re-running verify
        // (#1730 review). All retrying stays here, behind the verification.
        await retryWithBackoff(async () => {
          if (verify) await verify();
          await githubCloseIssue(action.repoFullName, action.issueNumber, { singleAttempt: true });
        }, maxRetries);
        result.afterLabels = [];
        result.success = true;
        break;
      }

      case "add_label": {
        const label = action.label;
        if (label && !currentLabels.includes(label)) {
          await retryWithBackoff(() => githubAddIssueLabel(action.repoFullName, action.issueNumber, label), maxRetries);
          result.afterLabels = [...currentLabels, label];
          result.success = true;
        } else {
          result.success = true;
        }
        break;
      }

      case "remove_label": {
        const label = action.label;
        if (label && currentLabels.includes(label)) {
          await retryWithBackoff(() => githubRemoveIssueLabel(action.repoFullName, action.issueNumber, label), maxRetries);
          result.afterLabels = currentLabels.filter((l) => l !== label);
          result.success = true;
        } else {
          result.success = true;
        }
        break;
      }

      case "set_status": {
        // Swap, never add: transitionIssueStatus strips every existing status/*
        // label before applying the target, so an issue can only ever carry one.
        // This is the same helper claim/groom/move/unclaim and /api/issues/status
        // use, so reconcile can no longer diverge from them.
        const label = action.label;
        if (label && !(currentLabels.includes(label) && currentLabels.filter((l) => l.startsWith("status/")).length === 1)) {
          result.afterLabels = await retryWithBackoff(
            () => transitionIssueStatus(action.repoFullName, action.issueNumber, currentLabels, label),
            maxRetries,
          );
          result.success = true;
        } else {
          result.success = true;
        }
        break;
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    if (error instanceof CloseHeldError) {
      // The verification (or its failure) held the close: no write reached
      // GitHub, so this is a skip for the caller to annotate, not a failure.
      result.closeHeldReason = message;
      return result;
    }
    result.error = message;
    console.error(`Failed to execute ${action.type} on ${action.repoFullName}#${action.issueNumber}:`, message);
  }

  return result;
}

/**
 * Execute all reconciliation actions for an issue, tracking execution results.
 */
export async function executeActions(
  actions: ReconciliationAction[],
  currentLabels: string[],
  options?: { maxRetries?: number; verifyClose?: () => Promise<void> },
): Promise<ExecutedAction[]> {
  const results: ExecutedAction[] = [];
  let labels = [...currentLabels];

  for (const action of actions) {
    const result = await executeAction({ ...action, repoFullName: action.repoFullName || "" }, labels, options);
    if (result.success && !result.error) {
      labels = result.afterLabels;
    }
    results.push(result);

    // Small delay between actions to spread out GitHub API requests
    if (results.length < actions.length) {
      await sleep(250);
    }
  }

  return results;
}
