import { normalizePrFixOutcome, normalizePrFixStatus, normalizePrFixType, PrFixDecisionContext, PrFixStatus } from "@/types";
import { surfacePrFixParked } from "../pr-fix-surfacing";
import { prisma } from "@/lib/prisma";
import { fetchPullRequestMergeState } from "../github-prs";
import { capacityCooldownMs } from "../capacity-handoff";
import { sanitizeForStorage } from "../groomer/sanitize";
import { type PrFixQueueClient } from "./client";
import { normalizeQueueRepo } from "./shared";
import { preserveEscalationLane } from "./escalation-lane";
import { buildPrFixBlockedContext } from "./evidence";
import { attemptHeadAdvanced, maxPrFixStagnation } from "./external-wait";
import { markPrFixItem } from "./settlement";
import { agentHandoutToken, findHandoutReceipt, freshAttemptGeneration, handoutReceipt, releaseAgentHandout } from "./handout";
import { isTransferEligibleRefusal, parseRebaseRefusal, transferRebaseEpisodeToFix } from "./rebase-transfer";

/**
 * Outcome shape used by `tasks/report`. Mirrors the `tasks/report` route's
 * permitted outcomes so the resolution logic does not have to inspect a raw
 * union from a foreign file.
 */
export type AgentReportOutcome =
  | "pr_opened"
  | "pr_updated"
  | "issue_updated"
  | "issue_closed"
  | "no_changes_needed"
  | "blocked"
  | "failed"
  | "already_addressed"
  | "waiting-external"
  // #1143: an issue close, not a PR-fix settlement; never touches the queue.
  | "already_done"
  | "handed-off"
  | "capacity-exhausted"
  // #1917: a lane transfer, not a PR-fix settlement; never touches the queue.
  | "escalated";

/**
 * The (id, generation) attempt token `next-task` issues on a followup-pr
 * task and the worker echoes back in `tasks/report` as `prFixItem` (#1074).
 */
export interface PrFixReportAttempt {
  itemId: string;
  generation: number;
  /**
   * #1256: the per-hand-out receipt token next-task issued with this
   * hand-out. REQUIRED by `capacity-exhausted` settlement (exact source-
   * attempt fencing); ignored by every other outcome, so legacy reports and
   * token-less hand-outs settle exactly as before.
   */
  handoutToken?: string | null;
}

export interface ResolvePrFixFromAgentReportInput {
  publishedHeadSha?: string;
  repoFullName?: string | null;
  pullRequestNumber?: number | null;
  pullRequestUrl?: string | null;
  outcome: AgentReportOutcome;
  summary?: string | null;
  error?: string | null;
  // #1121 evidence string (commit SHAs/paths) carried by an `already_addressed` report.
  evidence?: string | null;
  // #1218: for a `blocked` report, the structured reason. `human_decision`
  // marks BLOCKED with the decision payload; anything else (or a bare
  // give-up) marks PARKED — a bare give-up is NOT a human decision.
  blockReason?: string | null;
  decision?: PrFixDecisionContext | null;
  // #1250: structured external-wait contract carried by a `waiting-external`
  // report. Without a valid contract the attempt fails closed to
  // PARKED/`invalid_wait` instead of a cooldown wait.
  externalWait?: unknown;
  // #1675: the structured nonmechanical-conflict refusal carried by a
  // `blocked` report from the mechanical rebase executor. Parsed and bounded
  // by rebase-transfer.ts; only an explicit `nonmechanical_conflict` kind on a
  // verifiable, exclusively-owned, unchanged-head REBASE attempt authorizes
  // the one-way REBASE→fix episode transfer — every other shape (and every
  // other failure kind) keeps the ordinary blocked treatment below.
  rebaseRefusal?: unknown;
  // #1256: opaque worker-declared capacity identifier, required (with an
  // attempt token) by the `capacity-exhausted` outcome.
  capacity?: string | null;
  // #1256: reporting agent — recorded on the capacity-handoff history row and,
  // for `capacity-exhausted`, part of the exact-owner CAS (the presented
  // handoutToken must belong to THIS agent's live receipt).
  agentName?: string | null;
  client?: PrFixQueueClient;
  // #1074: required for queue settlement. When present, the report settles
  // exactly the item + generation the token identifies; when absent (legacy
  // report), the queue is never touched.
  attempt?: PrFixReportAttempt | null;
}

export interface ResolvePrFixFromAgentReportResult {
  matched: boolean;
  action: "none" | "blocked" | "parked" | "fixed" | "deferred" | "requeued" | "skipped";
  itemId?: number | null;
  reason: string;
  // Echoes the attempt generation the report carried (null when the report
  // was legacy / token-less), for audit and idempotency-replay visibility.
  attemptGeneration?: number | null;
}

/**
 * Resolve a queued pr-fix item when an agent reports back through
 * `tasks/report`. Without this, non-bridge agents (anything driven through
 * MCP tools or the generic harness loop in AGENTS.md, e.g. pi/opencode) get
 * the pr-fix item served first, do the work, report — and the PrFixQueueItem
 * stays QUEUED, so the next poll serves it again ahead of issue work.
 *
 * Attempt-token settlement (#1074): a report carries the `prFixItem`
 * (id, generation) token that `next-task` issued. Settlement is only
 * authorized by that token:
 * - Token present → settle exactly that item + generation. A missing item,
 *   a repo/PR that doesn't match the token's item, a stale generation
 *   (the attempt was re-issued: new evidence, requeue), or an already
 *   settled status all skip without mutation. Every status write below is
 *   generation-conditional, so a concurrent re-issue between the check and
 *   the write still lands as a no-op (commit-time revalidation).
 * - Token absent (legacy report) → the queue is NEVER mutated: the report
 *   matches the item (so the response is informative) but takes no action
 *   and makes no GitHub calls. A pre-token worker can no longer settle an
 *   item it was never issued.
 *
 * Within an authorized settlement, behaviour matches the bridge's own
 * marking:
 * - No matching item or no PR coordinates → no-op (issue-work reports pass
 *   through untouched).
 * - Outcome `handed-off` → no settlement, queue mutation, or PR state lookup.
 *   The report records a terminal worker handoff; independent sync owns follow-up.
 * - Outcome `blocked` → mark BLOCKED immediately. Doesn't need PR state; the
 *   agent hit a wall.
 * - Outcome `failed` → settle the consumed generation (#1133): reopen a
 *   fresh attempt (fixAttempts stays attempt-chain telemetry; the stop is the
 *   consecutive-stagnation budget, #1543), or BLOCKED +
 *   NEEDS_HUMAN past the cap. The bridge reconcile pass that used to own
 *   this decision is retired; leaving the item QUEUED at a generation the
 *   worker already consumed starves the lane behind the deduping worker.
 * - Anything else (pr_opened/pr_updated/issue_closed/issue_updated/
 *   no_changes_needed) is "done"-like. Verify PR merge state before marking
 *   FIXED so a red PR isn't marked fixed off unverified success — that is
 *   exactly the failure mode the bridge deliberately avoids. If the PR is
 *   not mergeable/merged/closed (e.g. CONFLICTING or unknown), do NOT mark
 *   FIXED; leave the item for the bridge's reconcile pass to settle.
 * - Idempotent: a repeat report for an already-resolved item is a no-op.
 */
export async function resolvePrFixFromAgentReport(
  input: ResolvePrFixFromAgentReportInput,
): Promise<ResolvePrFixFromAgentReportResult> {
  // #1143: `already_done` resolves a GitHub issue through the close policy; it
  // is never a PR-fix settlement and must not mutate the PR-fix queue.
  if (input.outcome === "already_done") {
    return {
      matched: false,
      action: "none",
      reason: "already_done is an issue close, not a pr-fix settlement",
    };
  }

  // #1917: an `escalated` report transfers the ISSUE to the escalation
  // identity. It is not an implementation of this fix round, so the row is
  // never looked up and never touched: no generation bump, no `fixAttempts`
  // increment, no status change.
  if (input.outcome === "escalated") {
    return {
      matched: false,
      action: "none",
      itemId: null,
      reason: "escalated outcome: the lane transfer does not settle the queue item",
    };
  }

  const repo = input.repoFullName ? normalizeQueueRepo(input.repoFullName) : undefined;
  const pr =
    typeof input.pullRequestNumber === "number" && Number.isInteger(input.pullRequestNumber)
      ? input.pullRequestNumber
      : null;

  if (!repo || pr === null || pr === undefined) {
    return { matched: false, action: "none", reason: "no pr coordinates in report" };
  }

  const client = input.client ?? prisma;
  const attempt = input.attempt ?? null;

  // Hand-off ends this worker's task but leaves PR ingestion and queue state to
  // the independent pr-followup sync owner.
  if (input.outcome === "handed-off") {
    return {
      matched: false,
      action: "none",
      reason: "task handed off; pr-followup sync retains ownership",
      attemptGeneration: attempt?.generation ?? null,
    };
  }

  let existing: any;
  if (attempt) {
    // The token is the settlement authority: load the item the token names
    // and cross-check the report's repo/PR against it (not the other way
    // around).
    existing = await client.prFixQueueItem.findUnique({
      where: { id: attempt.itemId },
    });
    if (!existing) {
      return {
        matched: false,
        action: "none",
        reason: "attempt item not found",
        attemptGeneration: attempt.generation,
      };
    }
    if (existing.repo !== repo || existing.pr !== pr) {
      return {
        matched: true,
        action: "skipped",
        itemId: existing.id ?? null,
        reason: `attempt item does not match reported repo/PR (item is ${existing.repo}#${existing.pr})`,
        attemptGeneration: attempt.generation,
      };
    }
    if (existing.generation !== attempt.generation) {
      // The attempt was re-issued (new evidence, requeue, refused-FIXED
      // rollback) after this worker was dispatched. Its report is stale:
      // settling it would clobber the newer attempt's state.
      return {
        matched: true,
        action: "skipped",
        itemId: existing.id ?? null,
        reason: `stale attempt generation: report issued for generation ${attempt.generation}, item is at generation ${existing.generation}`,
        attemptGeneration: attempt.generation,
      };
    }
  } else {
    existing = await client.prFixQueueItem.findUnique({
      where: { repo_pr: { repo, pr } },
    });
    if (!existing) {
      return { matched: false, action: "none", reason: "no matching pr-fix queue item" };
    }
    // #1074: legacy report (no attempt token). Match, but never settle —
    // no mutation, no GitHub round-trips.
    return {
      matched: true,
      action: "skipped",
      itemId: existing.id ?? null,
      reason: "legacy report without prFixItem attempt token; queue settlement requires an attempt token (#1074)",
    };
  }

  const currentStatus = normalizePrFixStatus(existing.status) as PrFixStatus | null;
  if (
    input.outcome === "waiting-external" &&
    currentStatus === "WAITING_EXTERNAL" &&
    attempt?.generation === existing.generation
  ) {
    return { matched: true, action: "deferred", itemId: existing.id ?? null, reason: "external wait already recorded for this generation", attemptGeneration: attempt.generation };
  }
  if (!currentStatus || currentStatus !== "QUEUED") {
    // Already settled (FIXED / BLOCKED / STALE). Idempotent — nothing to do.
    // #1340: the row is terminal, so the reporting agent's hand-out records
    // must not linger on it either — release them even though the
    // settlement itself is a no-op (the CAS no-ops if the generation moved).
    if (input.outcome === "blocked" && attempt) {
      await releaseAgentHandout(
        client as PrFixQueueClient,
        existing.id,
        input.agentName?.trim(),
        attempt.generation,
        attempt.handoutToken,
      );
    }
    return {
      matched: true,
      action: "skipped",
      itemId: existing.id ?? null,
      reason: `pr-fix item already ${existing.status}`,
      attemptGeneration: attempt?.generation ?? null,
    };
  }

  const expectedGeneration = attempt?.generation ?? undefined;

  // #1256: explicit capacity exhaustion on a handed PR-fix attempt.
  //
  // Semantics (deliberately NOT a WAITING_EXTERNAL park): the item STAYS
  // QUEUED at the same generation with the same fixAttempts count, branch, and
  // PR identity — the attempt token is consumed (hand-out stamps cleared so
  // any compatible worker can take it) but no repair budget is spent, and no
  // global wait hides the item from workers whose capacity is unrelated. The
  // suppression is scoped to the exhausted capacity via a CapacityHandoff
  // cooldown row that next-task applies when the requester declares a
  // capacity (workers declaring none skip conservatively until expiry).
  //
  // Fencing (#1256 review): the release is authorized by the EXACT source
  // attempt — the reporting agent plus the per-hand-out receipt token
  // next-task issued with the hand-out (`prFixItem.handoutToken`). An
  // unrelated agent that merely knows (id, generation), and the same agent
  // presenting a token from a PREVIOUS hand-out of the same generation
  // (release keeps the generation), are both refused with zero mutation. The
  // write pins the full hand-out state (receipts/hand-outs/acks) and removes
  // ONLY the reporting agent's receipt, hand-out entry, and own ack; other
  // agents' live hand-outs and acknowledgements at the same generation are
  // preserved, and the dispatch stamps survive while any other hand-out is
  // still live. A generation race (fresh attempt re-issued meanwhile) or a
  // human hold (BLOCKED/PARKED/NEEDS_HUMAN — the non-QUEUED gate above)
  // lands as count=0 → skipped with zero mutation.
  if (input.outcome === "capacity-exhausted") {
    const capacity = input.capacity?.trim();
    const handoutToken = attempt?.handoutToken?.trim();
    const reportingAgent = input.agentName?.trim();
    if (expectedGeneration === undefined || !capacity) {
      return { matched: true, action: "skipped", itemId: existing.id ?? null, reason: "capacity-exhausted requires a capacity identifier and prFixItem attempt token" };
    }
    if (!handoutToken || !reportingAgent) {
      return { matched: true, action: "skipped", itemId: existing.id ?? null, reason: "capacity-exhausted requires the issued prFixItem handoutToken receipt (exact source-attempt fencing)" };
    }
    const cooldownUntil = new Date(Date.now() + capacityCooldownMs());
    const queueClient = client as PrFixQueueClient;
    const result = await queueClient.$transaction(async (tx) => {
      // Read the live hand-out set and pin it below. The CAS still pins the
      // ISSUED hand-out stamp (dispatchedGeneration = the generation
      // next-task stamped): exactly one concurrent report can consume the
      // stamps, so two racing duplicates cannot both mint a cooldown.
      const live = await tx.prFixQueueItem.findUnique({ where: { id: existing.id } });
      if (!live) return "stale" as const;
      if (
        live.status !== "QUEUED" ||
        live.generation !== expectedGeneration ||
        live.dispatchedGeneration !== expectedGeneration
      ) {
        const prior = await tx.capacityHandoff?.findMany?.({
          where: { kind: "pr_fix", repoFullName: repo, prNumber: pr, generation: expectedGeneration, agentName: reportingAgent, note: { contains: `receipt=${handoutReceipt(handoutToken, reportingAgent, expectedGeneration)};` } },
        }) ?? [];
        return prior.length ? "replayed" as const : "stale" as const;
      }
      const receipts: string[] = Array.isArray(live.handoutReceipts) ? live.handoutReceipts : [];
      const handouts: string[] = Array.isArray(live.agentHandouts) ? live.agentHandouts : [];
      const acks: string[] = Array.isArray(live.handoutAcks) ? live.handoutAcks : [];
      const ackTimes: string[] = Array.isArray(live.handoutAckTimes) ? live.handoutAckTimes : [];
      // Exact source-owner authorization: agent + generation + issued token
      // must all match a live receipt. An unknown or rotated token (the
      // hand-out was already released, reclaimed, or re-issued to this same
      // agent at this same generation) has no authority over the current one.
      const owned = findHandoutReceipt(receipts, {
        agentName: reportingAgent,
        generation: expectedGeneration,
        token: handoutToken,
      });
      if (!owned) {
        const prior = await tx.capacityHandoff?.findMany?.({
          where: { kind: "pr_fix", repoFullName: repo, prNumber: pr, generation: expectedGeneration, agentName: reportingAgent, note: { contains: `receipt=${handoutReceipt(handoutToken, reportingAgent, expectedGeneration)};` } },
        }) ?? [];
        return prior.length ? "replayed" as const : "unauthorized" as const;
      }
      const remainingReceipts = receipts.filter((r) => r !== owned);
      const ownEntry = agentHandoutToken(reportingAgent, expectedGeneration);
      const remainingHandouts = handouts.filter((h) => h !== ownEntry);
      const remainingAcks = acks.filter((a) => a !== ownEntry);
      // Keep the parallel ack-timestamp array index-aligned with the filtered
      // ack list (#1419): the released agent's ack timestamp dies with its
      // ack token, so the surviving agents' timestamps keep mapping to their
      // own acks and the reclaimer never reads a stale age for a live ack.
      const remainingAckTimes = ackTimes.filter((_, index) => acks[index] !== ownEntry);
      // The dispatch stamps survive while ANY other agent's hand-out at this
      // generation is still live (#1119: clearing them would reclassify
      // mid-run evidence as pre-dispatch for the surviving workers). Only the
      // report that consumes the last live hand-out resets the stamps and the
      // post-dispatch evidence list, making the generation freshly
      // dispatchable.
      // Legacy hand-outs may predate receipt tokens; handouts remain the
      // authoritative liveness set until all agents at this generation settle.
      const lastHandout = remainingHandouts.length === 0;
      const { count } = await tx.prFixQueueItem.updateMany({
        where: {
          id: live.id,
          status: "QUEUED",
          generation: expectedGeneration,
          dispatchedGeneration: expectedGeneration,
          // Receipt/hand-out/ack pins: a concurrent hand-out, ack, or reclaim
          // landing in the read→write gap makes this a no-op.
          handoutReceipts: { equals: receipts },
          agentHandouts: { equals: handouts },
          handoutAcks: { equals: acks },
        },
        data: {
          handoutReceipts: remainingReceipts,
          agentHandouts: remainingHandouts,
          handoutAcks: remainingAcks,
          handoutAckTimes: remainingAckTimes,
          ...(lastHandout
            ? {
                postDispatchEvidenceKeys: [],
                dispatchedGeneration: null,
                dispatchedAt: null,
                dispatchedClaimant: null,
                dispatchedClaimantSource: null,
                // #1249: with the last live hand-out gone, the released
                // generation has no issued snapshot left to bound — drop the
                // watermark so the next hand-out stamps a fresh one and no
                // transition between release and re-dispatch is hidden behind
                // a stale boundary.
                attemptEvidenceWatermark: null,
              }
            : {}),
        },
      });
      if (count !== 1) return "stale" as const;
      await tx.prFixHistory.create({ data: { itemId: existing.id, action: "capacity_handoff", status: "QUEUED", lane: existing.lane, reason: capacity, note: `Capacity exhausted: ${capacity}; attempt generation ${expectedGeneration} released by ${reportingAgent} without consuming retry budget; item stays QUEUED and discoverable to compatible capacities.${remainingReceipts.length > 0 ? ` ${remainingReceipts.length} other live hand-out(s) at this generation preserved (dispatch stamps retained).` : ""}` } });
      if (tx.capacityHandoff) {
        await tx.capacityHandoff.create({ data: { kind: "pr_fix", capacity, repoFullName: repo, prNumber: pr, issueNumber: existing.issue ?? null, agentName: reportingAgent, generation: expectedGeneration, cooldownUntil, note: `PR-fix attempt generation ${expectedGeneration} handed off by capacity report; receipt=${handoutReceipt(handoutToken, reportingAgent, expectedGeneration)};` } });
      }
      return true;
    });
    return {
      matched: true,
      action: result === true || result === "replayed" ? "deferred" : "skipped",
      itemId: existing.id ?? null,
      reason:
        result === true
          ? `capacity ${capacity} exhausted; attempt released with a capacity-scoped cooldown until ${cooldownUntil.toISOString()}`
          : result === "unauthorized"
            ? `capacity handoff refused: no live hand-out receipt for ${reportingAgent} at generation ${expectedGeneration} matches the presented handoutToken (already released, reclaimed, or rotated by a newer hand-out); the queue was not modified`
            : "capacity handoff lost a status/generation race",
      attemptGeneration: expectedGeneration,
    };
  }

  if (input.outcome === "waiting-external") {
    if (expectedGeneration === undefined) {
      return { matched: true, action: "skipped", itemId: existing.id ?? null, reason: "waiting-external requires a prFixItem attempt token" };
    }
    const marked = await markPrFixItem(client as PrFixQueueClient, {
      repo, pr, status: "WAITING_EXTERNAL", note: sanitizeForStorage(input.summary?.trim() || input.error || "", 500) || null, expectedGeneration, externalWait: input.externalWait,
    });
    if (marked.mutated) {
      // #1250 review: report the truthful outcome. A wait without a
      // verifiable dependency was downgraded fail-closed to PARKED by
      // markPrFixItem — the report did NOT record a wait.
      const parked = (marked.item as { status?: string; outcome?: string } | null)?.status === "PARKED";
      return {
        matched: true,
        action: parked ? "parked" : "deferred",
        itemId: existing.id ?? null,
        reason: parked
          ? `fail-closed park: external wait without a verifiable dependency parked the item as PARKED/invalid_wait; operator requeue required (#1250)`
          : "worker is waiting for an external prerequisite",
        attemptGeneration: attempt?.generation ?? null,
      };
    }
    return {
      matched: true,
      action: "skipped",
      itemId: existing.id ?? null,
      reason: `wait transition skipped: ${marked.reason}`,
      attemptGeneration: attempt?.generation ?? null,
    };
  }

  if (input.outcome === "blocked") {
    // #1218: a `blocked` report is a genuine human decision only when it
    // carries a `human_decision` blockReason. A bare give-up (or any other
    // outcome) is bounded no-progress exhaustion → PARKED, never labeled
    // needs-human.
    const resolved = normalizePrFixOutcome(input.blockReason) ?? "no_progress";
    const isHumanDecision = resolved === "human_decision";

    // #1675: the structured nonmechanical-conflict refusal from the mechanical
    // rebase executor is the ONLY thing that may transfer the conflict
    // episode onto one authorized ordinary fix attempt. Everything else — a
    // legacy report without the refusal (old client), a refusal of any other
    // kind (auth/deletion/infra/ambiguous workspace), a refusal that fails
    // its bounds, or a refusal the transfer module refuses for lost
    // preconditions (changed remote head, stale receipt, non-REBASE
    // dispatched lane, exhausted stagnation budget is handled INSIDE the
    // transfer as its own park) — falls through to the ordinary blocked
    // treatment below, unchanged.
    const refusal = parseRebaseRefusal(input.rebaseRefusal);
    let declinedTransferReason: string | null = null;
    // The pre-transfer status snapshot: the transfer writes may mutate the
    // row the resolver's read points at, and the surfacing guard below must
    // decide on the status the row had BEFORE this report acted (mirrors the
    // failed-report cap park's first-transition guard).
    const preTransferStatus = existing.status;
    if (
      isHumanDecision &&
      attempt &&
      refusal.ok &&
      isTransferEligibleRefusal(refusal.refusal)
    ) {
      const transfer = await transferRebaseEpisodeToFix(client as PrFixQueueClient, {
        itemId: existing.id,
        generation: attempt.generation,
        agentName: input.agentName,
        handoutToken: attempt.handoutToken,
        refusal: refusal.refusal,
      });
      if (transfer.action === "skipped") {
        return {
          matched: true,
          action: "skipped",
          itemId: existing.id ?? null,
          reason: transfer.reason,
          attemptGeneration: attempt.generation,
        };
      }
      if (transfer.action === "parked") {
        // Bounded attempt exhaustion on the transfer (#1675/#1543): the
        // surface mirrors the other cap parks so operators see why the row
        // stopped.
        if (preTransferStatus !== "BLOCKED" && preTransferStatus !== "PARKED") {
          const context = await buildPrFixBlockedContext(client, transfer.item as any);
          await surfacePrFixParked({
            repo,
            pr,
            reason: (transfer.item as any).reason,
            outcome: "no_progress",
            latestNote: input.summary ?? null,
            context,
          });
        }
        return {
          matched: true,
          action: "parked",
          itemId: existing.id ?? null,
          reason: transfer.reason,
          attemptGeneration: attempt.generation,
        };
      }
      if (transfer.action === "model_repair") {
        return {
          matched: true,
          // Not "blocked": the mechanical attempt is settled and the episode is
          // re-queued as MODEL-REQUIRED work for a model-authorized poll. The
          // report vocabulary stays what old clients already handle.
          action: "requeued",
          itemId: existing.id ?? null,
          reason: transfer.reason,
          attemptGeneration: attempt.generation,
        };
      }
      if (transfer.action === "transferred") {
        return {
          matched: true,
          // Not "blocked": the episode left the mechanical lane for one
          // authorized ordinary fix attempt — the report re-queued the work
          // rather than holding it for a human.
          action: "requeued",
          itemId: existing.id ?? null,
          reason: transfer.reason,
          attemptGeneration: attempt.generation,
        };
      }
      if (transfer.action === "refusal_settled") {
        return {
          matched: true,
          // #1865: not "blocked" — the review-lane refusal settled as a bounded
          // no-progress attempt, and the settlement itself routed the row onto
          // the mechanical REBASE lane (the #1817 prerequisite state, review
          // evidence preserved), so the report re-queued the work rather than
          // holding it for a human.
          action: "requeued",
          itemId: existing.id ?? null,
          reason: transfer.reason,
          attemptGeneration: attempt.generation,
        };
      }
      // transfer.action === "declined": fail closed to the ordinary blocked
      // treatment below — the pre-#1675 safe hold with a clear explanation.
      // The decline reason rides on the settlement note so the audit trail
      // says why the transfer did not happen.
      declinedTransferReason = transfer.reason;
    }

    const markResult = await markPrFixItem(client as PrFixQueueClient, {
      repo,
      pr,
      status: isHumanDecision ? "BLOCKED" : "PARKED",
      note: declinedTransferReason
        ? [input.summary ?? null, `[#1675] ${declinedTransferReason}`].filter(Boolean).join(" ")
        : input.summary ?? null,
      expectedGeneration,
      ...(isHumanDecision
        ? { outcome: "human_decision", ...(input.decision ? { decision: input.decision } : {}) }
        : { outcome: resolved }),
    });
    if (!markResult.mutated) {
      // #1340: the mark did not land (row re-issued, already settled, or
      // gone), but if it is terminal the reporting agent's hand-out records
      // must not linger on it either. The release CAS no-ops when the row's
      // generation has moved, so a re-issued attempt is never touched.
      await releaseAgentHandout(
        client as PrFixQueueClient,
        existing.id,
        (input.agentName ?? undefined)?.trim(),
        attempt?.generation ?? existing.generation,
        attempt?.handoutToken,
      );
      return {
        matched: true,
        action: "skipped",
        itemId: existing.id ?? null,
        reason: `settlement skipped: ${markResult.reason}`,
        attemptGeneration: attempt?.generation ?? null,
      };
    }
    // #1340: the attempt is over — release the reporting agent's hand-out
    // records at the settled generation so a stale receipt does not keep
    // pinning the settled item. Best-effort: the settlement already committed,
    // so a failure here only logs and never fails the report.
    await releaseAgentHandout(
      client as PrFixQueueClient,
      existing.id,
      (input.agentName ?? undefined)?.trim(),
      attempt?.generation ?? existing.generation,
      attempt?.handoutToken,
    );
    return {
      matched: true,
      action: isHumanDecision ? "blocked" : "parked",
      itemId: existing.id ?? null,
      reason: isHumanDecision ? "agent reported blocked (human decision)" : `agent reported blocked; parked (${resolved})`,
      attemptGeneration: attempt?.generation ?? null,
    };
  }

  if (input.outcome === "failed") {
    // A failed report must not leave the item QUEUED at the generation this
    // worker already consumed (#1133): the bridge reconcile pass that used
    // to own that cleanup is retired, so a consumed generation would sit
    // QUEUED forever and starve the lane behind the deduping worker.
    // Settle the failure into a fresh dispatchable attempt — fixAttempts
    // stays attempt-chain telemetry and the stop is the consecutive-stagnation
    // budget (#1543), so an exhausted budget parks. No PR-state check: a
    // fresh attempt absorbs late evidence by
    // construction (the bump makes it new work).
    //
    // The fresh attempt's per-attempt baseline must be derived from a row
    // read at settlement time, NOT from the caller's pre-read snapshot: a
    // same-generation enqueue (new evidence) updates the mutable headSha
    // without moving status or generation, so the snapshot's head can be
    // stale even though the generation/status pins all still match — and
    // baselining from it would let the #940 guard mistake pre-attempt head
    // movement for worker progress (#1074/#1104). Each pass therefore
    // re-reads the row, derives the baseline from it, and pins the write to
    // the head snapshot that decision was made on; a miss (the head moved
    // again between the re-read and the write) retries on a newer snapshot.
    // Every fresh-attempt pass keeps that pin — settling with a stale
    // baseline defeats the #940 guard no matter how rare the race — so if
    // every pass loses, the report returns the bounded skip below. That
    // skip does not starve the lane (#1133): the per-agent hand-out records
    // make next-task skip the consumed generation for THIS agent while the
    // item stays available to other agents and to any generation-moving
    // transition. The status+generation pins still reject concurrent
    // settles at the same generation (neither BLOCKED nor FIXED bumps).
    const maxFailedRedecisions = 3;
    let settled: { row: any; capped: boolean; rebaseTerminal: boolean } | null = null;
    for (let pass = 0; pass < maxFailedRedecisions && !settled; pass++) {
      const fresh = await client.prFixQueueItem.findUnique({ where: { id: existing.id } });
      if (!fresh) break;
      if (fresh.status !== "QUEUED") break;
      if (expectedGeneration !== undefined && fresh.generation !== expectedGeneration) break;
      // #1327: the mechanical rebase lane is ONE attempt per DIRTY episode.
      // A failed REBASE never reopens a fresh attempt (the generic
      // stagnation ladder is for code-fix generations; retrying a
      // rebase on the same head is exactly the cheap-retry churn this lane
      // exists to remove). The bound keys on `attemptType` — the lane the
      // attempt was DISPATCHED as — because enqueue overwrites the row's
      // `type` on every re-observation, mid-attempt included: a lane flip
      // during a live attempt must neither smuggle a rebase report back onto
      // the ladder nor terminal-park an ordinary fix attempt. A new DIRTY
      // episode is fresh evidence at a new head, which reactivates the park
      // through the #1253 recovery path (cooldown-gated), not the #940
      // FIXED-tombstone net.
      const rebaseTerminal = normalizePrFixType(fresh.attemptType ?? fresh.type) === "REBASE";
      // #1543: a failed report proves progress only when the observed head
      // advanced past the consumed attempt's baseline; otherwise it consumes
      // one unit of the consecutive-stagnation budget, and an exhausted
      // budget parks instead of re-queueing.
      const failedStagnation = attemptHeadAdvanced(fresh.headSha, fresh.attemptHeadSha ?? fresh.headSha)
        ? 0
        : (fresh.stagnationCount ?? 0) + 1;
      const capped = rebaseTerminal || failedStagnation >= maxPrFixStagnation();
      const data: Record<string, unknown> = capped
        ? {
            status: "PARKED",
            // #1503: a terminal park never demotes the exclusive lane.
            lane: preserveEscalationLane(fresh.lane),
            outcome: "no_progress",
            // #1543: record the exhausted stagnation count.
            stagnationCount: failedStagnation,
            decisionDetail: null,
            // #1253: disposition audit stamp (failed-report cap park).
            disposedAt: new Date(),
            disposedEvidence: null,
            postDispatchEvidenceKeys: [],
            agentHandouts: [],
            externalWaitBy: null, // #1430: the wait this generation recorded died with these hand-out records
            handoutAcks: [],
            handoutAckTimes: [],
            handoutReceipts: [],
          }
        : {
            status: "QUEUED",
            // #1503: the failed-report fresh attempt keeps the exclusive lane.
            lane: preserveEscalationLane(fresh.lane),
            ...freshAttemptGeneration(),
            fixAttempts: { increment: 1 },
            // #1543: reset after proven head advancement, accumulate otherwise.
            stagnationCount: failedStagnation,
            attemptHeadSha: fresh.headSha ?? fresh.attemptHeadSha ?? null,
            // The fresh attempt's dispatched lane is stamped at its own
            // hand-out (#1327); the consumed attempt's stamp must not leak.
            attemptType: null,
            outcome: null,
            decisionDetail: null,
            postDispatchEvidenceKeys: [],
            // Fresh attempt: the consumed generation's hand-out records must
            // not suppress the item's re-dispatch (#1133), and its
            // acknowledgements are dead (#1211).
            agentHandouts: [],
            externalWaitBy: null, // #1430: the wait this generation recorded died with these hand-out records
            handoutAcks: [],
            handoutAckTimes: [],
            handoutReceipts: [],
          };
      // The head-snapshot pin guards the fresh-attempt branch's baseline on
      // EVERY pass; the capped BLOCKED branch carries no baseline, so it
      // pins on id + status + generation only.
      const row = await (client as PrFixQueueClient).$transaction(async (tx) => {
        const { count } = await tx.prFixQueueItem.updateMany({
          where: {
            id: existing.id,
            status: "QUEUED",
            ...(expectedGeneration !== undefined ? { generation: expectedGeneration } : {}),
            ...(!capped ? { headSha: fresh.headSha ?? null } : {}),
          },
          data,
        });
        if (count !== 1) return null;
        const freshRow = await tx.prFixQueueItem.findUnique({ where: { id: existing.id } });
        await tx.prFixHistory.create({
          data: {
            itemId: existing.id,
            action: "mark",
            status: data.status,
            lane: data.lane,
            outcome: capped ? "no_progress" : null,
            note: [
              input.summary ?? null,
              capped
                ? rebaseTerminal
                  ? "Agent reported failed; the mechanical rebase lane gets one attempt per DIRTY episode (#1327) — parked instead of re-queuing."
                  : `Agent reported failed; the stagnation budget is exhausted at ${failedStagnation} consecutive attempts with no head advancement (PR_FIX_MAX_STAGNATION=${maxPrFixStagnation()}), parked instead of re-queuing (#1133, #1543).`
                : `Agent reported failed; reopened as a fresh attempt so the consumed generation cannot strand the queue (#1133).`,
            ]
              .filter(Boolean)
              .join(" "),
          },
        });
        return freshRow;
      });
      if (row) settled = { row, capped, rebaseTerminal };
    }
    if (!settled) {
      // The row is gone, its generation moved (the attempt was re-issued),
      // it was already settled at the same generation, or every pass's
      // head-snapshot pin lost the race: nothing to do. The per-agent
      // hand-out records keep the skipped consumed generation from
      // starving this agent's lane (#1133).
      return {
        matched: true,
        action: "skipped",
        itemId: existing.id ?? null,
        reason: "failed settlement skipped: item no longer QUEUED at the reported generation",
        attemptGeneration: attempt?.generation ?? null,
      };
    }
    if (settled.capped && existing.status !== "BLOCKED" && existing.status !== "PARKED") {
      const context = await buildPrFixBlockedContext(client, settled.row);
      await surfacePrFixParked({
        repo,
        pr,
        reason: settled.row.reason,
        outcome: "no_progress",
        latestNote: input.summary ?? null,
        context,
      });
    }
    return {
      matched: true,
      action: settled.capped ? "parked" : "requeued",
      itemId: existing.id ?? null,
      reason: settled.capped
        ? settled.rebaseTerminal
          ? "agent reported failed; the rebase lane is one attempt per DIRTY episode, parked"
          : "agent reported failed; past the fix-attempt cap, parked"
        : "agent reported failed; reopened as a fresh attempt at the next generation",
      attemptGeneration: attempt?.generation ?? null,
    };
  }

  // "Done"-like outcomes. Gate on PR merge state so we don't mark FIXED
  // off an unverified success — the same check the bridge applies.
  try {
    const mergeState = await fetchPullRequestMergeState(repo, pr);
    if (mergeState.mergeable !== true) {
      // Either CONFLICTING, BLOCKED, unknown (null), or explicitly false.
      // Leave queued so the bridge reconcile pass can re-verify on a later
      // tick rather than us putting a tombstone on a red PR.
      // #1864: the deferral settles nothing but the attempt is over — release
      // the reporting hand-out so the finished report cannot pin the row.
      // PR #1866 review: the released row is dispatchable again, so the deferral
      // consumes the row's no-progress budget — a PR whose merge state never
      // verifies must not be re-dispatched at the same generation forever.
      const deferred = await releaseDeferredReportHandout(
        client as PrFixQueueClient,
        existing,
        input,
        attempt,
        repo,
        pr,
        mergeState.headSha ?? null,
      );
      return {
        matched: true,
        action: deferred.parked ? "parked" : "deferred",
        itemId: existing.id ?? null,
        reason: deferred.parked
          ? `pr not mergeable (mergeable_state=${mergeState.mergeableState ?? "unknown"}); ${deferred.parkReason}`
          : `pr not mergeable (mergeable_state=${mergeState.mergeableState ?? "unknown"})`,
        attemptGeneration: attempt?.generation ?? null,
      };
    }
  } catch (error) {
    // If we can't reach GitHub, defer rather than guess — the bridge will
    // re-verify on the next reconcile pass.
    console.error(`pr-fix-queue resolve: pr merge state check failed for ${repo}#${pr}:`, error);
    // #1864: same release as the unverified-mergeable deferral above.
    // PR #1866 review: same bounded re-dispatch — the budget is consumed and the
    // row parks when it is exhausted.
    const deferred = await releaseDeferredReportHandout(
      client as PrFixQueueClient,
      existing,
      input,
      attempt,
      repo,
      pr,
      null,
    );
    return {
      matched: true,
      action: deferred.parked ? "parked" : "deferred",
      itemId: existing.id ?? null,
reason: deferred.parked
          ? `pr merge state check failed; ${deferred.parkReason}`
          : "pr merge state check failed; leaving for bridge reconcile",
        attemptGeneration: attempt?.generation ?? null,
    };
  }

  const alreadyAddressed = input.outcome === "already_addressed";
  // The FIXED baseline is the item's immutable per-attempt `attemptHeadSha`
  // (fallback: mutable `headSha`), re-read inside markPrFixItem BEFORE any
  // write, so a refused FIXED never transiently exists (#1074).
  const markResult = await markPrFixItem(client as PrFixQueueClient, {
    repo,
    pr,
    status: "FIXED",
    ...(input.outcome === "pr_updated" && input.publishedHeadSha && input.agentName && attempt?.handoutToken
      ? { publication: { headSha: input.publishedHeadSha, agentName: input.agentName, token: attempt.handoutToken } }
      : {}),
    note: input.summary ?? null,
    expectedGeneration,
    ...(alreadyAddressed ? { alreadyAddressed: true } : {}),
    ...(input.evidence ? { evidence: input.evidence } : {}),
  });
  if (!markResult.mutated) {
    return {
      matched: true,
      action: "skipped",
      itemId: existing.id ?? null,
      reason: `settlement skipped: ${markResult.reason}`,
      attemptGeneration: attempt?.generation ?? null,
    };
  }
  return {
    matched: true,
    action: "fixed",
    itemId: existing.id ?? null,
    reason: alreadyAddressed
      ? `already_addressed: settled without the head-moved guard${input.evidence ? " (evidence recorded)" : ""}`
      : "pr merge state verified",
    attemptGeneration: attempt?.generation ?? null,
  };
}

/**
 * The outcome of a deferred settlement (#1866): whether the row was parked,
 * the stagnation count it carries, and the operator-facing reason for the
 * park — the rebase lane's one-attempt-per-episode rule and the exhausted
 * no-progress budget park for different reasons and say so.
 */
interface DeferredSettlementOutcome {
  parked: boolean;
  stagnationCount: number | null;
  parkReason: string | null;
}

// #1866: the two reasons a deferred settlement parks its row.
const PARK_REASON_REBASE_LANE =
  "the mechanical rebase lane gets one attempt per DIRTY episode (#1327), so the deferred rebase attempt is parked instead of re-running the rebase on the same episode";

// #1866 review: the deferred REBASE park's marker when the deferral observed
// no head at all. The conflict-clearing sweep recognizes a deferred park by
// this marker (`isDeferredPrFixPark`), so NULL would leave the fail-closed
// park unreleasable but for an operator requeue. "unknown" is the domain's
// existing unprovable-head placeholder (`attemptHeadAdvanced` refuses it),
// and every fresh attempt clears the column, so it cannot outlive the park.
const UNOBSERVED_DEFERRED_HEAD = "unknown";
const parkReasonBudgetExhausted = (stagnationCount: number): string =>
  `the no-progress budget is exhausted after ${stagnationCount} unverified settlements, so the row is parked instead of re-dispatched`;

/**
 * Release the REPORTING agent's hand-out when a done-like report defers on the
 * merge-state gate (#1864): the deferral declines to settle the row, it does
 * not keep the reporting attempt alive. Authorization stays the existing
 * exact-receipt one (#1256/#1340) — the reporting agent plus the token it
 * echoes — so a token-less or rotated report releases nothing and another
 * live hand-out keeps the stamps (#1842). See docs/pr-review-fix-queue.md.
 *
 * PR #1866 review: the released row is dispatchable again, so the deferral also
 * consumes the row's no-progress budget (see `accountDeferredAttemptBudget`).
 * Both halves are best-effort: the report has already decided its outcome, so
 * a failure here only logs and never fails the report.
 */
async function releaseDeferredReportHandout(
  client: PrFixQueueClient,
  existing: { id: string; generation: number },
  input: ResolvePrFixFromAgentReportInput,
  attempt: PrFixReportAttempt | null,
  repo: string,
  pr: number,
  observedHeadSha: string | null,
): Promise<DeferredSettlementOutcome> {
  let released = false;
  try {
    released = await releaseAgentHandout(
      client,
      existing.id,
      input.agentName?.trim(),
      attempt?.generation ?? existing.generation,
      attempt?.handoutToken,
    );
  } catch (error) {
    console.error(`pr-fix-queue deferred report: hand-out release failed for ${existing.id}:`, error);
  }
  // Only a report that ended a LIVE attempt may consume the budget: a replay
  // (the receipt already retired), a token-less or rotated report, and a lost
  // release race all retire nothing and must not spend the row's budget twice.
  if (!released) return { parked: false, stagnationCount: null, parkReason: null };
  try {
    return await accountDeferredAttemptBudget(client, existing, input, attempt, repo, pr, observedHeadSha);
  } catch (error) {
    console.error(`pr-fix-queue deferred report: budget accounting failed for ${existing.id}:`, error);
    return { parked: false, stagnationCount: null, parkReason: null };
  }
}

/**
 * PR #1866 review: the bound on the deferred re-dispatch.
 *
 * The #1864 release ends the reporting attempt and leaves the row QUEUED at
 * the SAME generation with no dispatch evidence — dispatchable again. A PR
 * whose merge state never verifies (a conflict the fix lane cannot clear, a
 * mergeability GitHub never computes) would then be re-dispatched at that
 * generation round after round, burning one worker attempt each time, with
 * nothing to stop it: the deferral settles nothing, so no fresh attempt opens
 * and no budget resets.
 *
 * The queue's one bounded loop stop is the consecutive-stagnation budget
 * (#1543), and a deferred attempt is exactly what it counts: the attempt ended
 * WITHOUT a verified settlement. The deferral therefore consumes one unit of
 * that budget, and at the cap the row parks (PARKED/`no_progress`,
 * operator-visible) instead of being re-dispatched again — the same shape every
 * other exhausted-budget park uses.
 *
 * #1866 review: the budget follows the SAME progress rule every sibling
 * consumer applies (the failed report at report-resolution.ts:648, the enqueue
 * at enqueue.ts:610): progress is proven only from durable source state — the
 * observed PR head advancing past the attempt's baseline — and a settlement
 * that observed that movement RESETS the count instead of consuming it. A
 * deferred settlement whose head did NOT move consumes one unit; one that
 * observed real progress spends nothing, so a row whose worker actually
 * advanced the head is never parked as non-reactivatable no-progress.
 *
 * #1866 review: the attempt's own baseline CANNOT be that baseline. The
 * deferred attempt is the one that produced the head (`attemptHeadSha` is
 * still the pre-work head), so the comparison against it reads "advanced" on
 * EVERY deferral: the count is pinned at 0 and the row is re-dispatched at the
 * same generation without bound — exactly the unbounded loop this budget
 * exists to stop. The attempt's baseline also cannot be re-based to end the
 * problem: it is the #1074 head-moved guard's baseline for the FIXED
 * settlement, and moving it would make the next settlement refuse the fix the
 * worker already published.
 *
 * So the deferred budget measures against a baseline that MOVES with the
 * deferral: `deferredHeadSha`, the head observed at the LAST deferred
 * settlement. The first deferral of an attempt compares against the attempt's
 * own baseline (the sibling rule, unchanged); every later deferral compares
 * against the previous deferral's observation, so consecutive deferrals
 * measure the movement BETWEEN them and the budget accumulates. The observed
 * head is the live forge head at the deferral (the merge-state read carries
 * it), falling back to the row's last observed head.
 *
 * #1327: the mechanical rebase lane gets ONE attempt per DIRTY episode, and a
 * deferred REBASE attempt has spent it — the lane's success path (the rebase
 * published) is exactly what the merge-state gate could not verify, and
 * re-dispatching the same episode would re-run the mechanical rebase on it.
 * The deferred REBASE attempt therefore parks the row fail-closed
 * (`infra_failure`: PR evidence never reopens it) instead of re-dispatching
 * it; the conflict-clearing sweep re-routes the parked row onto the review
 * lane once the merge state verifies (see pr-followup-ingestion.ts).
 *
 * The budget is consumed only when the deferral actually re-armed the row:
 * while another live hand-out keeps the stamps (#1842), the row stays pinned,
 * no re-dispatch can happen, and the other writer's own report settles it.
 */
async function accountDeferredAttemptBudget(
  client: PrFixQueueClient,
  existing: { id: string; generation: number },
  input: ResolvePrFixFromAgentReportInput,
  attempt: PrFixReportAttempt | null,
  repo: string,
  pr: number,
  observedHeadSha: string | null,
): Promise<DeferredSettlementOutcome> {
  const generation = attempt?.generation ?? existing.generation;
  const fresh = await client.prFixQueueItem.findUnique({ where: { id: existing.id } });
  // A row that moved on (settled, re-issued, gone) owns its own budget.
  if (!fresh || fresh.status !== "QUEUED" || fresh.generation !== generation) {
    return { parked: false, stagnationCount: null, parkReason: null };
  }
  // Not re-armed: another live hand-out still holds this generation, so the
  // stamps survive and no re-dispatch can happen.
  if (fresh.dispatchedGeneration != null && fresh.dispatchedGeneration === fresh.generation) {
    return { parked: false, stagnationCount: null, parkReason: null };
  }
  // #1866 review (concurrency): every write below is a CAS against the FULL
  // read set — the undispatched stamp, the hand-out/ack/receipt/evidence
  // arrays, and the budget baseline. A next-task poll that stamps and appends
  // a new live hand-out at the same generation between this read and the write
  // breaks the pin, so the deferral can never park the successor's live
  // attempt or erase its hand-out records (#1842 exact-issuance fence). A lost
  // pin is a no-op: the row moved on and owns its own accounting.
  const deferredWritePin = {
    id: fresh.id,
    status: "QUEUED" as const,
    generation: fresh.generation,
    dispatchedGeneration: fresh.dispatchedGeneration,
    agentHandouts: { equals: fresh.agentHandouts },
    handoutReceipts: { equals: fresh.handoutReceipts },
    handoutAcks: { equals: fresh.handoutAcks },
    handoutAckTimes: { equals: fresh.handoutAckTimes },
    postDispatchEvidenceKeys: { equals: fresh.postDispatchEvidenceKeys },
    stagnationCount: fresh.stagnationCount,
    deferredHeadSha: fresh.deferredHeadSha,
    attemptHeadSha: fresh.attemptHeadSha,
    headSha: fresh.headSha,
  };
  // The head observed AT THIS DEFERRAL: the live forge head (the merge-state
  // read carries it), falling back to the row's last observed head.
  const observedHead = observedHeadSha ?? fresh.headSha ?? null;
  // The baseline the movement is measured against: the head observed at the
  // LAST deferral, else the attempt's own baseline (the first deferral of an
  // attempt compares exactly like every sibling consumer does).
  const baseline = fresh.deferredHeadSha ?? fresh.attemptHeadSha ?? fresh.headSha ?? null;
  // #1866 review: the same progress rule the failed report (report-resolution.ts:648)
  // and the enqueue (enqueue.ts:610) apply — a settlement that observed the
  // head advancing past the baseline proves progress and RESETS the budget;
  // one that observed no movement consumes a unit.
  const headAdvanced = attemptHeadAdvanced(observedHead, baseline);
  // Intentional coupling: the #1817 flip reads this #1543 counter as its
  // "already burned an attempt" guard, and a deferred settlement ended an
  // attempt without verified progress, so it legitimately counts.
  const nextStagnation = headAdvanced ? 0 : (fresh.stagnationCount ?? 0) + 1;
  // #1327: the DISPATCHED lane the ended attempt ran as (`attemptType`), not
  // the row's mutable type — enqueue overwrites the type on every
  // re-observation, mid-attempt included.
  const rebaseTerminal = normalizePrFixType(fresh.attemptType ?? fresh.type) === "REBASE";
  if (rebaseTerminal) {
    // The mechanical rebase lane's one attempt for this DIRTY episode is
    // spent. The row parks fail-closed instead of being re-dispatched as a
    // rebase: the merge state could not be verified, so the episode's
    // outcome is unknown, and PR evidence must never reopen a fail-closed
    // park. The conflict-clearing sweep releases it (the re-routed row
    // returns to the review lane) once the merge state verifies.
    const parkNote =
      "The mechanical rebase attempt ended without a verified merge state; the rebase lane gets one attempt per DIRTY episode (#1327), so the item is parked instead of re-running the rebase on the same episode. The conflict-clearing sweep returns it to the review lane once the PR's merge state verifies (PR #1866).";
    const parkedRow = await client.$transaction(async (tx) => {
      const { count } = await tx.prFixQueueItem.updateMany({
        where: deferredWritePin,
        data: {
          status: "PARKED",
          // #1503: an operational park never demotes the exclusive lane.
          lane: preserveEscalationLane(fresh.lane),
          // #1253: fail-closed — PR evidence never reopens this park; the
          // conflict-clearing sweep does.
          outcome: "infra_failure",
          decisionDetail: null,
          // #1253: disposition audit stamp (deferred rebase park).
          disposedAt: new Date(),
          disposedEvidence: null,
          // #1866: the head observed at this deferral — the deferred baseline
          // the row's budget measures against, and the marker the
          // conflict-clearing sweep reads to recognize a deferred park. An
          // unobserved head still records the placeholder so the marker
          // survives (the sweep's only automatic release).
          deferredHeadSha: observedHead ?? UNOBSERVED_DEFERRED_HEAD,
          // #1119: the attempt ended without a verified settlement, so its
          // post-dispatch evidence list dies with it (the durable ledger keeps
          // the evidence itself).
          postDispatchEvidenceKeys: [],
          // #1249: the attempt ended without a verified settlement.
          attemptEvidenceWatermark: null,
          // The ended attempt's hand-out records die with it.
          agentHandouts: [],
          handoutAcks: [],
          handoutAckTimes: [],
          handoutReceipts: [],
          externalWaitBy: null, // #1430: the wait this generation recorded died with these hand-out records
        },
      });
      if (count !== 1) return null;
      await tx.prFixHistory.create({
        data: {
          itemId: fresh.id,
          action: "mark",
          status: "PARKED",
          lane: preserveEscalationLane(fresh.lane),
          outcome: "infra_failure",
          note: parkNote,
        },
      });
      return tx.prFixQueueItem.findUnique({ where: { id: fresh.id } });
    });
    if (!parkedRow) return { parked: false, stagnationCount: null, parkReason: null };
    // #1866: the deferred rebase park is NOT surfaced on the PR. It is a
    // transient hold the conflict-clearing sweep releases as soon as the merge
    // state verifies, and a "parked" comment would outlive the hold — the PR
    // would read as parked while its work is being dispatched. The row itself
    // is operator-visible (the queue listing and the needs-attention view).
    return { parked: true, stagnationCount: fresh.stagnationCount ?? null, parkReason: PARK_REASON_REBASE_LANE };
  }
  if (nextStagnation < maxPrFixStagnation()) {
    const { count } = await client.prFixQueueItem.updateMany({
      where: deferredWritePin,
      data: {
        stagnationCount: nextStagnation,
        // #1866: the baseline moves with the deferral, so the NEXT deferral
        // measures the movement between the two deferrals.
        deferredHeadSha: observedHead,
      },
    });
    return { parked: false, stagnationCount: count === 1 ? nextStagnation : null, parkReason: null };
  }
  const parkNote = `The PR's merge state could not be verified in ${nextStagnation} consecutive deferred settlements without head advancement (PR_FIX_MAX_STAGNATION=${maxPrFixStagnation()}); the item's no-progress budget is exhausted, so it is parked instead of re-dispatched (PR #1866).`;
  const parkedRow = await client.$transaction(async (tx) => {
    const { count } = await tx.prFixQueueItem.updateMany({
      where: deferredWritePin,
      data: {
        status: "PARKED",
        // #1503: an operational park never demotes the exclusive lane.
        lane: preserveEscalationLane(fresh.lane),
        outcome: "no_progress",
        // #1543: record the exhausted count.
        stagnationCount: nextStagnation,
        decisionDetail: null,
        // #1253: disposition audit stamp (budget-exhausted deferral park).
        disposedAt: new Date(),
        disposedEvidence: null,
        // #1866: the head observed at this deferral (the deferred baseline).
        deferredHeadSha: observedHead,
        // #1119: the attempt ended without a verified settlement, so its
        // post-dispatch evidence list dies with it (the durable ledger keeps
        // the evidence itself).
        postDispatchEvidenceKeys: [],
        // #1249: the attempt ended without a verified settlement.
        attemptEvidenceWatermark: null,
      },
    });
    if (count !== 1) return null;
    await tx.prFixHistory.create({
      data: {
        itemId: fresh.id,
        action: "mark",
        status: "PARKED",
        lane: preserveEscalationLane(fresh.lane),
        outcome: "no_progress",
        note: parkNote,
      },
    });
    return tx.prFixQueueItem.findUnique({ where: { id: fresh.id } });
  });
  if (!parkedRow) return { parked: false, stagnationCount: null, parkReason: null };
  // Operator-visible: the same surfacing every other exhausted-budget park
  // uses — a parked notice on the PR, never the needs-human label (a bounded
  // exhaustion is not a human decision). Best-effort: the park already landed,
  // so a surfacing failure only means the operator sees it in the queue.
  try {
    const context = await buildPrFixBlockedContext(client, parkedRow);
    await surfacePrFixParked({
      repo,
      pr,
      reason: parkNote,
      outcome: "no_progress",
      latestNote: input.summary ?? null,
      context,
    });
  } catch (error) {
    console.error(`pr-fix-queue deferred report: parked surfacing failed for ${existing.id}:`, error);
  }
  return { parked: true, stagnationCount: nextStagnation, parkReason: parkReasonBudgetExhausted(nextStagnation) };
}
