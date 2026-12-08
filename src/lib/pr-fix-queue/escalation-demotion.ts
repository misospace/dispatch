import {
  assertValidLaneForWrite,
  getDefaultClaimableLane,
  laneMatchesConfigured,
} from "../lane-config";
import {
  claimantIsHumanOwned,
  prFixOwnershipEvidence,
  resolvePrFixClaimantFacts,
} from "../pr-fix-ownership";
import { getExplicitEscalationLane } from "./escalation-lane";
import { prFixWorkerAgentIdentitySet } from "./handout-ownership";
import { rebaseExecutorClaimantExclusion } from "./lane-admission";
import { normalizeQueueRepo } from "./shared";
import type { PrFixQueueClient } from "./client";

/**
 * #1713: demote a design-classed (escalation-lane) issue to the default lane
 * once its design phase is settled — proven by the first PR-followup event that
 * observes the linked PR open, non-draft, with a published head.
 *
 * Why this is safe under #1569 ("Dispatch never maps claimants to lanes"): the
 * transfer re-RESOLVES the recorded claimant from the authoritative issue
 * records (live lease → `agent/*` → `owner/*`, the #1695 recovery primitive),
 * with the #1615 rebase-executor exclusion every sibling resolver passes, and
 * with the same #1615 human-ownership check this module applies to the
 * recorded claimant: a label-sourced resolution naming an identity outside the
 * declared PR-fix worker space never overwrites it (only ingestion, the
 * issuance backfill, and operator writes establish human ownership). It
 * never invents a "default lane" identity. When the escalation run has released
 * the issue, re-resolution yields the default-lane owner; when the same identity
 * still owns it, it stays. When re-resolution comes back UNRESOLVED
 * ("missing"/"ambiguous") the recorded claimant is kept, not nulled: the
 * hand-out gate refuses an unresolved claimant in every mode and no automated
 * writer clears a recorded claimant (the contract backfills only NULL ones), so
 * nulling here would strand the demoted follow-up instead of moving it. The
 * durable routing change is the ISSUE lane (every enqueue re-reads it
 * through `linkedIssueEscalationClassified`), so `escalation` consumers stop
 * seeing follow-up work and the #1569 bidirectional isolation hands it to the
 * default lane.
 *
 * Race-safety ("demotion never clobbers a live attempt's ownership"): the whole
 * demotion is ONE transaction and every write is a compare-and-set:
 * - the transaction's FIRST lock is the Issue row, `FOR UPDATE`
 *   (`issue.lockForUpdate`) — the same Issue-before-queue order as the #1503
 *   issuance fence, so a concurrent hand-out can never deadlock against the
 *   demotion's queue-row CAS;
 * - the live lease and the row's live attempt (a hand-out at the current
 *   generation, or a dispatch stamp at it) are re-read under the transaction and
 *   refuse the demotion outright;
 * - the issue update pins the observed `currentLane`; the row update pins
 *   (lane ESCALATED, generation, empty `agentHandouts`, no dispatch stamp at
 *   that generation, and the observed claimant+source pair). Status is
 *   deliberately NOT pinned — every non-QUEUED `PrFixStatus` is non-active and
 *   live attempts are covered by the generation/handout/dispatch-stamp pins,
 *   so a status pin would only roll the demotion back on a parked/blocked row
 *   and strand the issue escalation-classified (#1713 review);
 * - a pinned update that matches zero rows THROWS to roll the transaction back,
 *   so a concurrent lane/handout/claimant change aborts the whole demotion and
 *   the next follow-up retries it — there is no half-applied lane split.
 *
 * The demotion runs BEFORE the event's enqueue, so on the first settled
 * follow-up there is no queue row to audit yet; `escalationDemotionAuditNote`
 * builds the note the caller hands to its own enqueue, which writes it in the
 * SAME transaction as the item row (see `EnqueuePrFixInput.demotionAuditNote`).
 *
 * Fail-closed skips (write nothing): no explicit escalation lane (single-lane
 * deployments stay inert, matching #1503/#1695); the PR is not proven
 * open/non-draft/published (an unknown draft flag is NOT settled); the issue is
 * not escalation-classified; a live lease or live hand-out is in flight; the
 * recorded claimant is operator- or human-owned (permanent unless the operator
 * acts, per #1695); the claimant read is unavailable; or the write surface is
 * absent.
 */

export interface EscalationDemotionInput {
  /** Base (tracked) repository full name. */
  repoFullName: string;
  prNumber: number;
  linkedIssue: number;
  /** PR lifecycle state at observation ("open" required). */
  prState?: string | null;
  /** PR merge timestamp (non-null means merged — never settled-and-open). */
  prMergedAt?: string | null;
  /** PR draft flag; MUST be exactly `false` to count as settled. Unknown defers. */
  prIsDraft?: boolean | null;
  /** PR head SHA; a published head proves the design run shipped its work. */
  headSha?: string | null;
}

export interface EscalationDemotionResult {
  demoted: boolean;
  /** Machine-readable outcome: "demoted" or a skip/defer reason. */
  reason: string;
  /**
   * True when a queue row existed at demotion time: this demotion audited THAT
   * row in its own transaction — transferred it to the default lane, or
   * recorded the outcome on a row it deliberately does not move (already on
   * the default lane, or a REBASE row whose lane is its mechanical-lane
   * contract). False on `demoted` means there was NO row yet — the first
   * settled follow-up — so the caller owes the queue-item audit trail to its
   * own enqueue (`escalationDemotionAuditNote` +
   * `EnqueuePrFixInput.demotionAuditNote`).
   */
  rowPresent: boolean;
}

function skip(reason: string): EscalationDemotionResult {
  return { demoted: false, reason, rowPresent: false };
}

/**
 * True when the row has a live attempt at its current generation: a dispatch
 * stamp at that generation, or a `<agent>@<generation>` hand-out entry. Mirrors
 * the "never touch a live attempt" pins used by the #1503 correction.
 */
function hasLiveAttempt(row: {
  generation: number;
  dispatchedGeneration?: number | null;
  agentHandouts?: readonly string[] | null;
}): boolean {
  if (row.dispatchedGeneration === row.generation) return true;
  const suffix = `@${row.generation}`;
  return (row.agentHandouts ?? []).some((entry) => entry.endsWith(suffix));
}

export async function demoteEscalatedIssueForOpenPr(
  client: PrFixQueueClient,
  input: EscalationDemotionInput,
): Promise<EscalationDemotionResult> {
  const escalationLane = getExplicitEscalationLane();
  if (!escalationLane) return skip("no-escalation-lane");
  const defaultLane = getDefaultClaimableLane();
  if (!defaultLane) return skip("no-default-lane");
  // A deployment whose default lane IS the escalation lane has nothing to
  // demote to; #1503/#1695 keep single-lane deployments inert.
  if (defaultLane.id === escalationLane.id) return skip("default-is-escalation");

  // Persisting the demotion needs the conditional issue update and the lane
  // audit row; an absent surface (legacy/test client) makes this a no-op.
  if (typeof client.issue?.updateMany !== "function" || typeof client.issueLane?.create !== "function") {
    return skip("surface-unavailable");
  }

  // Settled-design precondition, decided from the event's own PR facts so a
  // still-draft, merged, closed, or unpublished PR opens no transaction. An
  // unknown draft flag fails CLOSED: the run that settled the design published
  // it, so a PR we cannot prove is non-draft is not yet proven settled.
  if ((input.prState ?? "").toLowerCase() !== "open") return skip("pr-not-open");
  if (input.prMergedAt) return skip("pr-merged");
  if (input.prIsDraft !== false) return skip("pr-draft-or-unknown");
  if (!input.headSha || input.headSha.trim() === "") return skip("no-published-head");

  const repo = normalizeQueueRepo(input.repoFullName);
  const now = new Date();

  // Cheap pre-transaction escalation check: the steady state is a default-lane
  // issue, so the overwhelming majority of follow-ups skip without a write.
  const preIssue = await client.issue?.findFirst({
    where: { repository: { fullName: { equals: repo, mode: "insensitive" } }, number: input.linkedIssue },
    select: { currentLane: true },
  });
  if (!preIssue || !laneMatchesConfigured(preIssue.currentLane, escalationLane.id)) {
    return skip("issue-not-escalation");
  }

  const defaultLaneId = assertValidLaneForWrite(defaultLane.id) as string;
  const workerAgents = prFixWorkerAgentIdentitySet();

  return client.$transaction(async (tx) => {
    // The pre-transaction check was on `client`; the transaction wrapper is a
    // distinct object, so re-confirm the write surface here (a miss throws →
    // rolls back → `skip`, never a partial write).
    if (typeof tx.issue.updateMany !== "function" || !tx.issueLane) {
      throw new Error("#1713 demotion: conditional-write surface absent in transaction");
    }
    // Lock hierarchy (#1713 review): the #1503 issuance fence locks the linked
    // Issue row before touching any queue row, so the demotion takes its Issue
    // lock FIRST. Locking the queue row (its CAS) and only then the Issue row
    // is the inverse order — a concurrent issuance holding the Issue share
    // lock and waiting on the queue row would deadlock against us.
    if (typeof tx.issue.lockForUpdate !== "function") {
      throw new Error("#1713 demotion: issue-lock surface absent in transaction");
    }
    const issueRow = await tx.issue.lockForUpdate(repo, input.linkedIssue);
    // Re-decide under the lock: a concurrent operator re-classification since
    // the pre-read is honored here (and again by the pinned update).
    if (!issueRow || !laneMatchesConfigured(issueRow.currentLane, escalationLane.id)) {
      return skip("issue-not-escalation");
    }

    // "Never under a live hand-out": a live lease names a run still in flight
    // on the issue. Refuse; the next follow-up retries once it settles.
    const lease = tx.lease
      ? await tx.lease.findFirst({
          where: { issueId: issueRow.id, expiredAt: { gt: now } },
          select: { agentName: true },
        })
      : null;
    if (lease) return skip("run-in-flight");

    const row = await tx.prFixQueueItem.findUnique({
      where: { repo_pr: { repo, pr: input.prNumber } },
      select: {
        id: true,
        lane: true,
        status: true,
        type: true,
        generation: true,
        dispatchedGeneration: true,
        agentHandouts: true,
        claimant: true,
        claimantSource: true,
      },
    });

    if (row) {
      if (hasLiveAttempt(row)) return skip("live-handout-in-flight");
      // Operator- and human-owned claimants are permanent unless the operator
      // acts (#1695). An un-owned (unresolved) row is not exempt: it has no
      // operator/human decision to preserve.
      if (row.claimantSource === "operator") return skip("operator-claimant");
      if (row.claimant && claimantIsHumanOwned(prFixOwnershipEvidence(row), workerAgents)) {
        return skip("human-claimant");
      }
    }

    // Re-resolve the claimant from the authoritative records (#1695), with the
    // #1615 rebase-executor exclusion every sibling resolver passes — this row
    // is non-REBASE by the condition below, so a DISPATCH_REBASE_AGENTS name
    // is never ownership evidence here. A failed read (null) defers the whole
    // demotion rather than half-applying it.
    let claimantPatch: { claimant: string | null; claimantSource: string | null } | null = null;
    let transferQueueRow = false;
    let resolvedNoteTail = "";
    if (row && row.lane === "ESCALATED" && row.type !== "REBASE") {
      transferQueueRow = true;
      const resolution = await resolvePrFixClaimantFacts(
        tx,
        repo,
        input.linkedIssue,
        now,
        rebaseExecutorClaimantExclusion(row.type),
      );
      if (!resolution) return skip("claimant-read-unavailable");
      const from = `${row.claimant ?? "(unset)"} (provenance "${row.claimantSource ?? "none"}")`;
      if (resolution.state === "resolved" && claimantIsHumanOwned(
        prFixOwnershipEvidence({ lane: row.lane, claimant: resolution.claimant, claimantSource: resolution.source }),
        workerAgents,
      )) {
        // #1615: a RESOLVED identity is not automatically a WRITABLE one. A
        // label-sourced name outside the declared PR-fix worker space is
        // human-owned, and the hand-out gate refuses a human-owned row in
        // every mode with no automated path back. Overwriting a workable
        // recorded claimant with one would strand the demoted follow-up, so
        // keep the recorded claimant (as for an unresolved re-resolution):
        // only ingestion, the issuance backfill, and operator writes
        // establish human ownership (#1695).
        resolvedNoteTail =
          `; claimant re-resolution named ${resolution.claimant} (provenance "${resolution.source}") ` +
          `outside the declared PR-fix worker space — human-owned, kept recorded claimant ${from}`;
      } else if (resolution.state === "resolved") {
        claimantPatch = { claimant: resolution.claimant, claimantSource: resolution.source };
        resolvedNoteTail = `; claimant ${from} -> ${resolution.claimant} (provenance "${resolution.source}")`;
      } else {
        // Unresolved ("missing"/"ambiguous"): KEEP the recorded claimant.
        // Nulling it is a clearing no other automated writer performs (the
        // #1569 contract backfills only NULL claimants, enqueue/requeue/
        // handout-ownership), and the hand-out gate refuses an unresolved
        // row in every mode — nulling here would strand the very follow-up
        // work this demotion moves to the default lane.
        resolvedNoteTail = `; claimant re-resolution ${resolution.state} — kept recorded claimant ${from}`;
      }
    }

    // Row next (the Issue lock is already held): flip the escalation row to
    // the default lane and transfer its claimant, pinned so a live attempt or
    // a concurrent claimant/lane/generation change misses and aborts. Status is
    // NOT pinned: every non-QUEUED status is a non-active state (live attempts
    // are pinned by generation/handouts/dispatch-stamp), so pinning QUEUED
    // would needlessly roll the whole demotion back on a parked/blocked/
    // waiting row and strand the issue escalation-classified (#1713 review).
    // A miss THROWS to roll back (nothing committed) and retry.
    if (transferQueueRow && row) {
      const { count } = await tx.prFixQueueItem.updateMany({
        where: {
          id: row.id,
          lane: "ESCALATED",
          generation: row.generation,
          agentHandouts: { equals: [] },
          OR: [{ dispatchedGeneration: null }, { dispatchedGeneration: { not: row.generation } }],
          claimant: row.claimant,
          claimantSource: row.claimantSource,
        },
        data: { lane: "NORMAL", ...(claimantPatch ?? {}) },
      });
      if (count !== 1) throw new Error(`#1713 demotion: row ${row.id} pin lost, rolling back`);
    }

    // Issue lane: the durable routing change. Pinned on the observed lane so a
    // concurrent operator lane change aborts the whole demotion.
    const { count: issueCount } = await tx.issue.updateMany({
      where: { id: issueRow.id, currentLane: issueRow.currentLane },
      data: { currentLane: defaultLaneId },
    });
    if (issueCount !== 1) throw new Error(`#1713 demotion: issue lane pin lost, rolling back`);

    const laneReason =
      `#1713 demotion: design settled — linked PR ${repo}#${input.prNumber} is open, non-draft ` +
      `with a published head. Follow-up work runs on the default lane.`;
    await tx.issueLane.create({
      data: {
        issueId: issueRow.id,
        lane: defaultLaneId,
        confidence: "high",
        reason: laneReason,
        model: "pr-followup-ingestion",
      },
    });

    // #1713 review (round 6): EVERY settled demotion that finds an existing
    // queue row audits THAT row, not only the one it transfers — an `IssueLane`
    // row alone left an already-default row and a deliberately-untouched REBASE
    // row without the audit the transferred row gets. The history write is
    // append-only (no CAS pin on a row this demotion never writes) and rides
    // this transaction; only the no-row case defers its audit to the enqueue.
    if (row) {
      const settled =
        `#1713 demotion: ${repo}#${input.prNumber} design settled on an open, non-draft, published PR.`;
      const issueTail =
        `Linked issue #${input.linkedIssue} re-classified ${escalationLane.id} -> ${defaultLaneId}.`;
      const note = transferQueueRow
        ? `${settled} Escalation lane -> default${resolvedNoteTail}. ${issueTail}`
        : row.type === "REBASE"
          ? `${settled} ${issueTail} This REBASE row deliberately keeps its lane (mechanical ` +
            `rebase work has its own admission path, #1327); no row transfer was applied. This row ` +
            `is the queue-item audit trail.`
          : row.lane === "NORMAL"
            ? `${settled} ${issueTail} This row was already on the default lane, so no row ` +
              `transfer was needed. This row is the queue-item audit trail.`
            : `${settled} ${issueTail} This row's stored lane "${row.lane}" is not the ` +
              `escalation lane, so no row transfer was applied. This row is the queue-item audit trail.`;
      await tx.prFixHistory.create({
        data: {
          itemId: row.id,
          action: "mark",
          status: row.status,
          lane: transferQueueRow ? "NORMAL" : row.lane,
          note,
        },
      });
    }

    return { demoted: true, reason: "demoted", rowPresent: !!row } as EscalationDemotionResult;
  }).catch((error: unknown) => {
    // A caught throw means the transaction rolled back (a lost CAS pin or a
    // write error): nothing changed, and the next follow-up retries. Never let
    // a demotion failure break ingestion.
    console.warn("[pr-fix-queue] escalation demotion deferred (rolled back) (#1713)", {
      repo: input.repoFullName,
      pr: input.prNumber,
      issue: input.linkedIssue,
      errorType: error instanceof Error ? error.name : typeof error,
    });
    return skip("rolled-back");
  });
}

/**
 * #1713 review: the queue-item audit note for a demotion that ran BEFORE this
 * PR had a queue row. The demotion is deliberately ordered before the enqueue
 * (so this event's own item lands on the default lane and the enqueue's #1503
 * re-read sees the demoted issue), which means on the FIRST settled follow-up
 * there is no row to carry the `PrFixHistory` note.
 *
 * This is a NOTE BUILDER, not a writer. A best-effort write after the enqueue
 * could fail while the demotion and the item both stayed committed, leaving
 * exactly the audit gap #1713 must not have; so the caller passes the note to
 * `enqueuePrFixItem`, which records it in the SAME transaction as the item row.
 * Either both land or neither does.
 *
 * Returns null when no demotion could have happened (no explicit escalation
 * lane, or the default lane IS the escalation lane) — an inert deployment
 * writes no note.
 */
export function escalationDemotionAuditNote(input: EscalationDemotionInput): string | null {
  const escalationLane = getExplicitEscalationLane();
  const defaultLane = getDefaultClaimableLane();
  if (!escalationLane || !defaultLane || defaultLane.id === escalationLane.id) return null;

  const repo = normalizeQueueRepo(input.repoFullName);
  return (
    `#1713 demotion: ${repo}#${input.prNumber} design settled on an open, non-draft, ` +
    `published PR. The demotion was applied before this item existed (the first settled ` +
    `follow-up), so this row is its queue-item audit trail: linked issue #${input.linkedIssue} ` +
    `re-classified ${escalationLane.id} -> ${defaultLane.id} and the item was enqueued on the default lane.`
  );
}

