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
 * - under that lock the demotion accounts for EVERY escalation row the routing
 *   change makes stale — the observed PR's row PLUS every SIBLING linked PR's
 *   stored ESCALATED row (an issue may have several). A partial demotion (issue
 *   flipped to default while a sibling stays escalation) is exactly the stranded
 *   state #1713 must not create, so it is all-or-nothing: a live attempt, a
 *   protected (operator/human-owned) claimant, or a row the transfer would leave
 *   WITHOUT any claimant on ANY affected row defers the whole demotion — issue
 *   included — and the issue stays escalation-classified as the durable
 *   eligibility marker for the next settled follow-up to retry;
 *   otherwise every eligible non-REBASE sibling is transferred alongside the
 *   observed row. REBASE rows keep their mechanical lane (#1327) and are never
 *   in the transfer set;
 * - the live lease and each row's live attempt (a hand-out at the current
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
 *
 * The one exception to "write nothing" is the `claimant-unresolved` deferral
 * (an affected row would land on the default lane with NO claimant at all): it
 * writes the #1797 observation stamp on that row — the deferral reason, the
 * stamp time, and the linked issue — and nothing else. No lane change, no
 * ownership write, no audit trail: the issue keeps its escalation
 * classification and the row keeps its recorded claimant.
 *
 * The stamp names the issue it is holding, and it FOLLOWS that issue: a row's
 * linked issue can be re-pointed (the enqueue refreshes `issue` from the PR's
 * currently extracted linked issue), so a deferral for a different issue
 * re-stamps the row rather than leaving it to surface the earlier issue while
 * a newer one is held.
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
   * True when the OBSERVED PR's own queue row existed at demotion time: the
   * demotion audited THAT row in its own transaction — transferred it to the
   * default lane, or recorded the outcome on a row it deliberately does not move
   * (already on the default lane, or a REBASE row whose lane is its mechanical-lane
   * contract). It is deliberately scoped to the observed PR's row, not "any linked
   * row": a sibling's transfer does not cover this event's item. False on `demoted`
   * means the observed PR had NO row yet — the first settled follow-up — so the
   * caller owes the queue-item audit trail to its own enqueue
   * (`escalationDemotionAuditNote` + `EnqueuePrFixInput.demotionAuditNote`).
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

// The queue-row fields the demotion reads for every affected row: its own CAS
// pins (lane/generation/handouts/dispatch-stamp/claimant pair), its audit
// payload, and the lane/type/claimant the transfer and human-ownership gates
// decide on. Shared so the observed row and its siblings are read identically.
const DEMOTION_ROW_SELECT = {
  id: true,
  lane: true,
  status: true,
  type: true,
  generation: true,
  dispatchedGeneration: true,
  agentHandouts: true,
  claimant: true,
  claimantSource: true,
  demotionDeferredAt: true,
  demotionDeferredIssue: true,
} as const;

type DemotionRow = {
  id: string;
  lane: string;
  status: string;
  type: string;
  generation: number;
  dispatchedGeneration: number | null;
  agentHandouts: readonly string[] | null;
  claimant: string | null;
  claimantSource: string | null;
  demotionDeferredAt: Date | null;
  demotionDeferredIssue: number | null;
};

/** The only deferral reason this module persists (#1797). */
const DEFERRAL_REASON_CLAIMANT_UNRESOLVED = "claimant-unresolved";

/**
 * #1797: stamp the row whose missing claimant holds the demotion, so the read-only
 * Needs Attention projection can surface the stall instead of leaving it silent
 * behind a log line. Pinned on the escalation lane so a concurrent lane change
 * simply misses; an absent write surface (legacy/test client) is a no-op.
 *
 * The stamp names the linked issue as well as the row: the demotion may hold a
 * row whose stored `issue` is NULL (the issue comes from the demotion input),
 * so without it the projection has no issue to join the stall to.
 */
async function markDemotionDeferred(
  client: PrFixQueueClient,
  rowId: string,
  at: Date,
  linkedIssue: number,
): Promise<void> {
  if (typeof client.prFixQueueItem?.updateMany !== "function") return;
  await client.prFixQueueItem.updateMany({
    where: { id: rowId, lane: "ESCALATED" },
    data: {
      demotionDeferredReason: DEFERRAL_REASON_CLAIMANT_UNRESOLVED,
      demotionDeferredAt: at,
      demotionDeferredIssue: linkedIssue,
    },
  });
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

    // #1713 review (sibling PRs): the routing change must account for EVERY
    // escalation row it makes stale, not only the observed PR's. An issue can
    // carry several linked PRs, each with its own escalation row while the issue
    // was escalation-classified. Flipping only the observed row leaves a sibling
    // stored ESCALATED forever: once the issue is on the default lane, later
    // follow-ups skip at "issue-not-escalation", and `enqueue` keeps a stored
    // ESCALATED row raised — so the sibling never follows the demoted issue back
    // to the default lane. Gather every escalation row (the observed one plus each
    // sibling), defer the WHOLE demotion if any is unsafe to move, and otherwise
    // transfer them all in this one transaction. While any row defers the issue
    // stays escalation-classified — that durable state is the eligibility marker,
    // so the next settled follow-up retries — and there is never a half-applied
    // lane split.
    const observed = await tx.prFixQueueItem.findUnique({
      where: { repo_pr: { repo, pr: input.prNumber } },
      select: DEMOTION_ROW_SELECT,
    });
    // Rows this routing change is responsible for: every non-REBASE ESCALATED row
    // linked to the issue, the observed PR's row included even if its stored
    // `issue` is null. REBASE keeps its mechanical lane (#1327); rows already off
    // the escalation lane (NORMAL / NEEDS_HUMAN) are not the escalation work being
    // demoted. Keyed by id so the observed row is never processed twice.
    const siblings = await tx.prFixQueueItem.findMany({
      where: { repo, issue: input.linkedIssue },
      select: DEMOTION_ROW_SELECT,
    });
    const affected = new Map<string, DemotionRow>();
    for (const candidate of [observed, ...siblings] as (DemotionRow | null)[]) {
      if (candidate && candidate.lane === "ESCALATED" && candidate.type !== "REBASE") {
        affected.set(candidate.id, candidate);
      }
    }

    // Defer (write nothing) if moving the set would disturb a live attempt or a
    // protected ownership decision on ANY affected row — observed or sibling.
    // Operator- and human-owned claimants are permanent unless the operator acts
    // (#1695/#1615); a live hand-out is a run still in flight. An un-owned
    // (unresolved) row is not exempt: it has no operator/human decision to preserve.
    for (const row of affected.values()) {
      if (hasLiveAttempt(row)) return skip("live-handout-in-flight");
      if (row.claimantSource === "operator") return skip("operator-claimant");
      if (row.claimant && claimantIsHumanOwned(prFixOwnershipEvidence(row), workerAgents)) {
        return skip("human-claimant");
      }
    }

    // One authoritative claimant read for the whole set (#1695): every affected row
    // is non-REBASE, so the #1615 rebase-executor exclusion is identical across
    // them and the resolution keys only on the issue's live lease + labels. A
    // failed read defers the whole demotion rather than half-applying it.
    //
    // DECIDE FIRST, WRITE SECOND (#1713 review): the decision pass below performs
    // NO routing write, so a deferral found on ANY row — including a row whose
    // effective claimant would end up empty — cannot leave the rows already
    // transferred in the same loop. Only after every row has a writable outcome
    // does the apply pass CAS them, so the demotion stays all-or-nothing.
    //
    // The one write the decision pass DOES perform is the #1797 observation
    // stamp on the claimant-less row (reason, time, linked issue). It is
    // surfacing evidence, not a demotion: no lane change, no ownership write,
    // no audit trail, and the issue keeps its escalation classification.
    type TransferDecision = { row: DemotionRow; claimantPatch: { claimant: string | null; claimantSource: string | null } | null; noteTail: string };
    const decisions: TransferDecision[] = [];
    let claimantResolution: Awaited<ReturnType<typeof resolvePrFixClaimantFacts>> = null;
    let claimantRead = false;
    for (const row of affected.values()) {
      if (!claimantRead) {
        claimantResolution = await resolvePrFixClaimantFacts(
          tx,
          repo,
          input.linkedIssue,
          now,
          rebaseExecutorClaimantExclusion(row.type),
        );
        claimantRead = true;
      }
      if (!claimantResolution) return skip("claimant-read-unavailable");
      const resolution = claimantResolution;

      // #1615: a RESOLVED identity is not automatically a WRITABLE one. A
      // label-sourced name outside the declared PR-fix worker space is human-owned,
      // and the hand-out gate refuses a human-owned row in every mode with no
      // automated path back. Overwriting a workable recorded claimant with one
      // would strand the demoted follow-up, so keep the recorded claimant (as for
      // an unresolved re-resolution): only ingestion, the issuance backfill, and
      // operator writes establish human ownership (#1695). This is the same gate
      // the transfer applies to the observed row, now applied to each sibling.
      const from = `${row.claimant ?? "(unset)"} (provenance "${row.claimantSource ?? "none"}")`;
      let claimantPatch: { claimant: string | null; claimantSource: string | null } | null = null;
      let noteTail: string;
      if (
        resolution.state === "resolved" &&
        claimantIsHumanOwned(
          prFixOwnershipEvidence({
            lane: row.lane,
            claimant: resolution.claimant,
            claimantSource: resolution.source,
          }),
          workerAgents,
        )
      ) {
        noteTail =
          `; claimant re-resolution named ${resolution.claimant} (provenance "${resolution.source}") ` +
          `outside the declared PR-fix worker space — human-owned, kept recorded claimant ${from}`;
      } else if (resolution.state === "resolved") {
        claimantPatch = { claimant: resolution.claimant, claimantSource: resolution.source };
        noteTail = `; claimant ${from} -> ${resolution.claimant} (provenance "${resolution.source}")`;
      } else {
        // Unresolved ("missing"/"ambiguous"): KEEP the recorded claimant. Nulling
        // it is a clearing no other automated writer performs (the #1569 contract
        // backfills only NULL claimants).
        noteTail = `; claimant re-resolution ${resolution.state} — kept recorded claimant ${from}`;
      }

      // #1569/#1713 review: a transferred row must arrive on the default lane with
      // a claimant. Neither the recorded pair nor the re-resolution produced one,
      // so transferring it would hand the default lane a row the ownership gate
      // refuses in EVERY mode ("unresolved"), with no automated path back — and,
      // because the issue is now default, no later demotion would revisit it. Defer
      // the whole demotion instead: the issue stays escalation-classified, which IS
      // the durable eligibility marker, and a later settled follow-up retries once
      // the records resolve (a lease, a single `agent/*`/`owner/*` label, or an
      // operator stamp — never an identity Dispatch would have to invent).
      const effectiveClaimant = (claimantPatch?.claimant ?? row.claimant)?.trim() ?? "";
      if (effectiveClaimant === "") {
        // The one deferral that can persist across follow-ups, so name it: the row
        // needs a claimant (re-ingestion, an operator requeue, or a stamp) before
        // the routing change can land.
        console.info("[pr-fix-queue] escalation demotion deferred: linked row has no claimant (#1713)", {
          repo: input.repoFullName,
          pr: input.prNumber,
          issue: input.linkedIssue,
          rowId: row.id,
        });
        // #1797: the stall is durable (the issue stays escalation-classified), so
        // record WHICH row causes it and let the Needs Attention projection name it
        // to an operator. The stamp names the linked issue too, because the held
        // row's stored `issue` can be null.
        //
        // The stamp follows the held issue (#1797 review): a row's linked issue
        // CAN be re-pointed — the enqueue refreshes `issue` from the PR's
        // currently extracted linked issue, which the PR title/body (or a commit
        // message) can change — so a stamp left naming the earlier issue would
        // keep surfacing that earlier issue and hide the newly held one. A
        // deferral for a DIFFERENT issue therefore re-stamps (new issue, fresh
        // time — a new stall starts now), while a deferral for the SAME issue
        // keeps the first time, so the age dates the stall and not the latest
        // follow-up that re-read it. This is surfacing evidence, never a demotion
        // gate: no lane change, no ownership write, no audit trail.
        if (row.demotionDeferredIssue !== input.linkedIssue) {
          await markDemotionDeferred(tx, row.id, now, input.linkedIssue);
        }
        return skip("claimant-unresolved");
      }

      decisions.push({ row, claimantPatch, noteTail });
    }

    for (const { row, claimantPatch, noteTail } of decisions) {
      // Row transfer, pinned so a live attempt or a concurrent claimant/lane/
      // generation change on THIS row misses and aborts the WHOLE demotion. Status
      // is NOT pinned: every non-QUEUED status is non-active (live attempts are
      // pinned by generation/handouts/dispatch-stamp), so pinning QUEUED would roll
      // the whole demotion back on a parked/blocked/waiting sibling and strand the
      // issue escalation-classified (#1713 review). A miss THROWS (nothing commits)
      // and the next follow-up retries.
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
        data: {
          lane: "NORMAL",
          // #1797: the row is off the escalation lane now, so the deferral this
          // stamp recorded is settled — clear it rather than leave stale evidence.
          demotionDeferredReason: null,
          demotionDeferredAt: null,
          demotionDeferredIssue: null,
          ...(claimantPatch ?? {}),
        },
      });
      if (count !== 1) throw new Error(`#1713 demotion: row ${row.id} pin lost, rolling back`);

      // #1713 review (round 6 + sibling review): EVERY transferred escalation row —
      // observed or sibling — audits ITSELF with the queue-item audit trail in this
      // same transaction. Append-only, so no CAS pin is needed on the history write.
      const settled =
        `#1713 demotion: ${repo}#${input.prNumber} design settled on an open, non-draft, published PR.`;
      const issueTail =
        `Linked issue #${input.linkedIssue} re-classified ${escalationLane.id} -> ${defaultLaneId}.`;
      await tx.prFixHistory.create({
        data: {
          itemId: row.id,
          action: "mark",
          status: row.status,
          lane: "NORMAL",
          note: `${settled} Escalation lane -> default${noteTail}. ${issueTail}`,
        },
      });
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

    // The observed row, when it exists but is NOT part of the escalation transfer
    // set (already on the default lane, a REBASE row, or a human hold): the
    // demotion does not move it, but this event's settled-design routing change
    // must still be audited on it (#1713 review round 6). Siblings outside the
    // escalation set are deliberately untouched and unaudited — only the observed
    // PR's event owes THIS audit trail; a NORMAL sibling is already on the default
    // lane and a REBASE/NEEDS_HUMAN sibling keeps its lane by design.
    if (observed && !affected.has(observed.id)) {
      const settled =
        `#1713 demotion: ${repo}#${input.prNumber} design settled on an open, non-draft, published PR.`;
      const issueTail =
        `Linked issue #${input.linkedIssue} re-classified ${escalationLane.id} -> ${defaultLaneId}.`;
      const note =
        observed.type === "REBASE"
          ? `${settled} ${issueTail} This REBASE row deliberately keeps its lane (mechanical ` +
            `rebase work has its own admission path, #1327); no row transfer was applied. This row ` +
            `is the queue-item audit trail.`
          : observed.lane === "NORMAL"
            ? `${settled} ${issueTail} This row was already on the default lane, so no row ` +
              `transfer was needed. This row is the queue-item audit trail.`
            : `${settled} ${issueTail} This row's stored lane "${observed.lane}" is not the ` +
              `escalation lane, so no row transfer was applied. This row is the queue-item audit trail.`;
      await tx.prFixHistory.create({
        data: {
          itemId: observed.id,
          action: "mark",
          status: observed.status,
          lane: observed.lane,
          note,
        },
      });
    }

    return { demoted: true, reason: "demoted", rowPresent: !!observed } as EscalationDemotionResult;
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

