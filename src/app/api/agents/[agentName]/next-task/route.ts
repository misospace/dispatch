import { NextResponse } from "next/server";
import { errorResponse, handleApiError } from "@/lib/api-errors";
import { authorizeRequest, authErrorResponse } from "@/lib/auth";
import { enforceWorkerAgentScope } from "@/lib/worker-identity";
import { prisma, asPrFixQueueClient } from "@/lib/prisma";
import {
  createIdleTask,
  createImplementTask,
  createFollowupPrTask,
  type EscalationHandoff,
  type PendingEscalationRef,
  type PrFixMergeConflictFlag,
} from "@/lib/agent-task";
import { isBacklogLane, prFixLaneForRequest } from "@/lib/lane-config";
import { fetchAgentQueueData, type EscalationDeferral } from "@/lib/agent-queue-fetch";
import { agentAlreadyHanded, agentHandoutToken, approvedAdvisoryMode, approvedAdvisoryRowHold, backfillPrFixClaimant, createLinkedPrFixItem, enforcePrFixHandoutLaneExclusivity, evaluatePrFixHandoutOwnership, handoutReceipt, hasInFlightRebaseHandout, isHeadRepoOfBaseRepo, isRebaseLaneAgent, isRebaseModelLaneAgent, linkedIssueEscalationClassified, linkedIssueEscalationClassifiedForModelPhase, linkedIssueEscalationClassifiedLocked, linkedIssueRowAbsent, markPrFixItem, newHandoutToken, normalizeQueueRepo, prFixOwnershipMode, readMergeConflictFlag, rebaseModelWorkerReachable, reconcileSuccessorEvidence, stampPrFixDispatch, storedEscalatedParentClass, withHandoutLaneExclusivityFence, withRebaseLaneAdmission, type LinkedIssueEscalationClassification, type MarkPrFixResult, type PrFixQueueClient, type SuccessorReconciliationDecision } from "@/lib/pr-fix-queue";
import { prFixOwnershipEvidence } from "@/lib/pr-fix-ownership";
import { fetchPullRequestLabels, fetchPullRequestHeadSha, fetchPullRequestHeadRepo } from "@/lib/github";
import { fetchPullRequestHeadSha as fetchForgeHeadSha } from "@/lib/github-prs";
import { NEEDS_HUMAN_LABEL } from "@/lib/pr-fix-surfacing";
import { CONFLICTING_STATUSES } from "@/lib/linked-pr-health";
import { rebaseModelAssistFeedback, rebaseModelHandoutBlock, rebaseModelOfferEligible, rebaseWorkItem, reviewFeedbackRebaseInstruction, scopedRebaseSemanticConflict, type RebaseSemanticConflictContext } from "@/lib/pr-fix-rebase";
import {
  buildIntakeAck,
  parseIntakeRequest,
  REBASE_EXECUTOR_CAPABILITY,
  REBASE_EXECUTOR_CAPABILITY_VERSION,
  REBASE_MODEL_EXECUTOR_CAPABILITY,
  REBASE_MODEL_EXECUTOR_CAPABILITY_VERSION,
  REBASE_ONLY_SCOPE,
} from "@/lib/rebase-intake";
import { buildCapacitySkip, loadActiveCapacityHandoffs, normalizeCapacity } from "@/lib/capacity-handoff";
import { recordAttemptIssuanceBestEffort } from "@/lib/issue-requeue";
import type { PrFixType } from "@/types";
import { normalizePrFixType } from "@/types";

/** A queued PR-fix item as the route consumes it (see toAgentQueuePrFixItem). */
type PrFixCandidate = {
  id: string;
  repo: string;
  pr: number;
  lane?: string | null;
  agentHandouts?: string[];
  // #495: CI park-and-resume deferral state; "active" suppresses the hand-out
  // for every polling agent until the lifecycle settles or the generation
  // moves.
  ciParkState?: string | null;
  url?: string | null;
  issue?: number | null;
  generation: number;
  reason: string;
  feedback: string[];
  /**
   * #1922: the PR's recorded head and this attempt's immutable baseline
   * (#1074). The successor reconciliation compares the baseline with the LIVE
   * head before the attempt is issued, so a stale baseline can be re-anchored
   * to the verified head.
   */
  headSha?: string | null;
  attemptHeadSha?: string | null;
  /**
   * #1901: publisher provenance for `feedback`, index-aligned (empty entry =
   * unrecorded = never suppression authority). The approved-advisory hold gate
   * reads it so a look-alike machine surface from a non-reviewer publisher
   * cannot weight the row (#1833).
   */
  feedbackPublishers?: (string | null)[];
  /**
   * #1922 review: evidence-key bindings for `feedback`, index-aligned (empty
   * entry = unbound). The successor reconciliation proves per-body coverage:
   * a stored finding may only be disposed of when its bound key names a
   * durable review/review_comment ledger row.
   */
  feedbackEvidenceKeys?: (string | null)[];
  /** The queued item's PrFixType (e.g. REBASE, #1327); absent on legacy lines. */
  fixType?: PrFixType;
  /**
   * The persisted DISPATCHED lane (#1327 review): `attemptType` stamped at
   * the first hand-out of the generation, immutable until the attempt
   * resets. The rebase gate keys on this when present, because the mutable
   * `fixType` can be rewritten mid-attempt by a re-observation.
   */
  attemptType?: PrFixType | null;
  /** The PR author login (#1569: fallback claimant when no issue owns it). */
  author?: string | null;
  /**
   * #1569: the recorded ORIGINAL CLAIMANT and its provenance (null/absent =
   * unresolved: missing, ambiguous, or a legacy row). The ownership gate
   * backfills a resolvable value before deciding; an unresolved row is never
   * auto-handed to a declared-lane consumer.
   */
  claimant?: string | null;
  claimantSource?: string | null;
  /**
   * #1674: the item's bounded semantic-conflict context (null on rows
   * without one). Presence marks the REBASE row MODEL-REQUIRED: only a poll
   * granted `rebase-model-executor:1` whose agent is in the operator
   * model-worker pool (`DISPATCH_REBASE_MODEL_AGENTS`) may receive it, and
   * the granted hand-out transports the context to the model worker.
   */
  semanticConflict?: RebaseSemanticConflictContext | null;
  /**
   * #1689: live merge-conflict marker on a non-terminal REVIEW_FEEDBACK row
   * (a CONFLICTING observation collapsed into the review row). The hand-out
   * re-reads it from the confirming snapshot; this is the listing mirror.
   */
  mergeConflict?: { observedHeadSha: string | null; flaggedAt: string } | null;
  /** The durable-ledger sequence (#1249); carried into the successor
   * reconciliation's settlement predicate so new evidence in the gap no-ops. */
  evidenceSequence?: number | null;
};

/**
 * The AUTHORITATIVE parent classification the model-capable REBASE path must
 * clear (#1674 review blocker on the model-assist capability): the tri-state
 * linked-issue escalation read (#1503), with the row's own stored lane folded
 * in — a row already carrying ESCALATED is frontier-classified by itself
 * (verified rows are never demoted, #1503), even when its linked issue row was
 * pruned (the plain read treats a missing row as definitive NOT_ESCALATED).
 *
 * This gate exists because the MECHANICAL rebase lane is the declared
 * exception to `enforcePrFixHandoutLaneExclusivity` (#1327/#1503: its
 * exclusivity is the DISPATCH_REBASE_AGENTS local-only pool, not the lane
 * column). That exception authorizes DETERMINISTIC work only. The
 * model-capable path (`rebase-model-executor:1` + DISPATCH_REBASE_MODEL_AGENTS)
 * must NOT inherit it — model execution preserves the authoritative parent
 * classification and must not use the mechanical REBASE exception as a
 * frontier bypass, so ESCALATED and UNKNOWN (fail closed) never authorize the
 * local model wall/transport. Only NOT_ESCALATED clears the model-capable
 * path; a frontier parent may still receive the deterministic mechanical wall.
 */
async function rebaseModelParentClass(
  client: Pick<PrFixQueueClient, "issue">,
  candidate: Pick<PrFixCandidate, "repo" | "pr" | "issue" | "lane">,
): Promise<LinkedIssueEscalationClassification> {
  return storedEscalatedParentClass(candidate.lane) ?? linkedIssueEscalationClassified(client, candidate.repo, candidate.issue);
}

/**
 * The LOCKED form of the same decision (#1674 review TOCTOU fix): run inside
 * the REBASE admission transaction so the parent classification is
 * serialized against a concurrent reclassification until the hand-out
 * commits. A missing lock surface or a failed read is UNKNOWN (fail closed),
 * which never authorizes the model path.
 */
async function rebaseModelParentClassLocked(
  client: Pick<PrFixQueueClient, "issue">,
  candidate: Pick<PrFixCandidate, "repo" | "pr" | "issue" | "lane">,
): Promise<LinkedIssueEscalationClassification> {
  return storedEscalatedParentClass(candidate.lane) ?? linkedIssueEscalationClassifiedLocked(client, candidate.repo, candidate.issue);
}

/**
 * Whether the parent authority voids a model-required episode for EVERY poll
 * (#1676 review): a frontier-classified parent (or a row already storing the
 * escalation lane) fails the gate no matter which worker asks, and a pruned
 * parent row can never be verified by the locked issuance read either (`SELECT
 * ... FOR SHARE` locks nothing on a missing row). A FAILED read is not void —
 * it may heal next poll, so an unverifiable probe must never fabricate an
 * operator hold. An unauthorized poll runs this before deferring so the stalled
 * signal does not depend on a model-capable poller ever arriving.
 */
async function rebaseModelPhaseVoidedByParent(
  client: Pick<PrFixQueueClient, "issue">,
  candidate: Pick<PrFixCandidate, "repo" | "issue" | "lane">,
): Promise<boolean> {
  if (storedEscalatedParentClass(candidate.lane) === "ESCALATED") return true;
  const parentClass = await linkedIssueEscalationClassifiedForModelPhase(client, candidate.repo, candidate.issue);
  if (parentClass === "ESCALATED") return true;
  return parentClass === "UNKNOWN" && (await linkedIssueRowAbsent(client, candidate.repo, candidate.issue));
}

/**
 * The parent identity a model-phase disposition is WORDED from at the
 * pre-admission fail-fast (#1676 review): the row's LIVE linked issue + lane,
 * not the queue-read snapshot. `enqueuePrFixItem`'s metadata patch can relink a
 * still-QUEUED REBASE row to another issue at the SAME generation, so a probe
 * run on the listing snapshot could name the OPERATOR hold (or an ordinary
 * deferral) on the WRONG parent's classification. The grant path is already
 * safe — it re-derives the lane on the confirming row and refuses on a linked-
 * issue drift; this only corrects the pre-admission wording. The probe is
 * read-only and never authorizes a grant, so a failed/absent re-read falls back
 * to the snapshot as the safe default (an unverifiable probe must not fabricate
 * a hold — the same fail-closed rule `rebaseModelPhaseVoidedByParent` applies).
 */
async function rebaseModelPhaseProbeIdentity(
  client: PrFixQueueClient,
  candidate: Pick<PrFixCandidate, "id" | "repo" | "pr" | "issue" | "lane">,
): Promise<{ repo: string; pr: number; issue: number | null | undefined; lane: string | null | undefined }> {
  const snapshot = { repo: candidate.repo, pr: candidate.pr, issue: candidate.issue, lane: candidate.lane };
  try {
    const live = await client.prFixQueueItem.findUnique({
      where: { id: candidate.id },
      select: { issue: true, lane: true },
    });
    if (!live) return snapshot;
    return { repo: candidate.repo, pr: candidate.pr, issue: live.issue ?? null, lane: live.lane ?? null };
  } catch {
    return snapshot;
  }
}

/**
 * Stamp the hand-out on the FIRST hand-out of this generation only:
 * the OR clause matches rows not yet stamped at the stamped
 * generation. Re-hand-outs of a still-QUEUED generation (polling
 * workers re-fetch every ~30s) must not re-stamp or clear
 * postDispatchEvidenceKeys, so evidence enqueued mid-run survives for
 * settlement to flag (#1119). The row is always re-read after the
 * stamp so evidence enqueued in the gap ships in this payload or is
 * flagged for a reopen rather than being swallowed.
 *
 * The LANE is deliberately not stamped here: `attemptType` is written by
 * the hand-out append in `issueHandout`, atomically with the issued
 * hand-out record, so a persisted lane always has a hand-out behind it.
 * A stamp that outlived its append would let the next poll trust a stale
 * same-generation lane past the REBASE worker-pool and serialized
 * admission gates (#1327).
 *
 * Bounded retry: if the re-read shows the row's generation moved
 * between the queue read and the stamp (another path took over the
 * item), the stamp+re-read runs once more against the NEW generation.
 *
 * Confirmed-token invariant: the task only ships a generation that a
 * stamp + re-read confirmed against the live row. Once a generation
 * move has been observed, an unconfirmed token would classify
 * mid-run evidence as pre-dispatch and let settlement absorb it —
 * the exact loss #1119 fixes — and its settle report may mismatch
 * anyway. When the bounded retry cannot confirm (the generation
 * moved on both passes, a failure after an observed move, or the row
 * vanished), the caller gets null and moves on to the next candidate.
 *
 * Best-effort: a failure here only loses freshness tracking, never
 * the task.
 */
 async function confirmPrFixHandOut(
   candidate: PrFixCandidate,
   agentName: string,
   excluded: (repo: string, pr: number, generation: number) => boolean,
   client: PrFixQueueClient = asPrFixQueueClient(prisma),
    ): Promise<{ generation: number; evidenceSequence: number | null; reason: string; feedback: string[]; lane: string | null; attemptType: PrFixType | undefined; type: PrFixType | null; mergeConflict: PrFixMergeConflictFlag | null; semanticConflict: RebaseSemanticConflictContext | null; claimant: string | null; claimantSource: string | null; author: string | null; newlyDispatched: boolean; issue: number | null; authority: { rebaseEpisodeId: string | null; headSha: string | null; attemptHeadSha: string | null } | null } | null> {
   let dispatchReason = candidate.reason;
   let dispatchFeedback = candidate.feedback;
   let dispatchLane = candidate.lane ?? null;
   // #1569: ORIGINAL CLAIMANT pair + PR author, tracked from the confirming
   // snapshot so the ownership re-check and shipped evidence match the row
   // this hand-out is issued against.
   let dispatchClaimant: string | null = candidate.claimant ?? null;
   let dispatchClaimantSource: string | null = candidate.claimantSource ?? null;
   let dispatchAuthor: string | null = candidate.author ?? null;
   // #1689: the row's type and live merge-conflict marker, tracked from the
   // SAME confirming snapshot so a hand-out flags only the row it ships.
   // The catch fallback keeps the listing mirror taken when the poll began.
    let dispatchType: PrFixType | null = candidate.fixType ?? null;
    let dispatchMergeConflict: PrFixMergeConflictFlag | null = candidate.mergeConflict ?? null;
    // #1676 re-review: the row's persisted model phase (#1676 marker), scoped
    // to the HEAD the confirming snapshot actually holds. The queue-read
    // candidate may predate a mechanical settlement that opened the model phase
    // (generation G+1), so the model gate requires the authority pin below:
    // without a confirming snapshot this mirror carries no authorization.
    let dispatchSemanticConflict: RebaseSemanticConflictContext | null =
      candidate.semanticConflict ?? null;
    // #1676 re-review (parent-relink authority): the linked issue and the
    // head/episode identity the model-phase marker is scoped to, read from the
    // SAME confirming snapshot. The queue-read candidate's `issue` is what the
    // admission transaction's parent lock covers; `enqueuePrFixItem`'s metadata
    // patch can move a still-QUEUED row to another issue at the same generation,
    // so the model wall must be compared against — and pinned to — the row's
    // live authority read-set, never the listing projection. No confirming
    // snapshot means no authority pin (the candidate mirror only authorizes the
    // non-model paths, exactly as before).
    let dispatchIssue: number | null = candidate.issue ?? null;
    let dispatchAuthority: { rebaseEpisodeId: string | null; headSha: string | null; attemptHeadSha: string | null } | null = null;
   // #1327 review: the DISPATCHED lane as persisted — `attemptType` (stamped
   // on the first hand-out of the generation and immutable after), falling
   // back to the row's `type` only for rows stamped before the column
   // existed. The payload must ship this, never the mutable candidate type:
   // settlement keys bounded resolution on `attemptType ?? type`, and a
   // mid-attempt re-observation flip must not tell the worker it runs a
   // different lane than the server will settle it as.
   let dispatchAttemptType: PrFixType | undefined;
  // The generation the task token ships, or null when no pass
  // confirmed the live row (defer the hand-out to the next poll).
  let confirmedGeneration: number | null = null;
  // The generation the next pass stamps. Moves forward as re-reads
  // observe concurrent re-issues; differing from candidate.generation
  // marks that a move was observed.
  let nextGeneration = candidate.generation;
  // #1249: the generation whose dispatch stamp THIS pass flipped from
  // undispatched (updateMany count === 1). Only that first hand-out of a
  // generation stamps the evidence watermark.
  let newlyDispatchedGeneration: number | null = null;
  // The ledger counter read in the same snapshot as the payload this hand-out
  // ships (#1249). Null when no confirming snapshot was taken (the catch
  // fallback below), which leaves the watermark unstamped rather than
  // guessing past undelivered evidence.
  let dispatchEvidenceSequence: number | null = null;
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const stampGeneration = nextGeneration;
      if (excluded(candidate.repo, candidate.pr, stampGeneration)) return null;
       const stamped = await stampPrFixDispatch(client, { id: candidate.id, generation: stampGeneration });
       if (stamped) newlyDispatchedGeneration = stampGeneration;
       const fresh = await client.prFixQueueItem.findUnique({
         where: { id: candidate.id },
         select: {
           reason: true,
           feedback: true,
           generation: true,
           status: true,
            lane: true,
            // #1676 re-review: the linked issue, so the model-phase gate can
            // compare the confirming row's parent against the issue this
            // transaction locked — an enqueue-side relink at the same
            // generation must not inherit the old parent's authorization.
            issue: true,
            // #1569: the ORIGINAL CLAIMANT pair rides the SAME confirming
            // snapshot as the payload, so the hand-out ships evidence that
            // matches the exact row state it was issued against.
            claimant: true,
            claimantSource: true,
            author: true,
            agentHandouts: true,
           // #1327 review: read back the persisted dispatched lane so the
           // task ships the lane settlement will bound, not the candidate's
           // mutable type.
           attemptType: true,
           type: true,
            // #1689: the live merge-conflict marker, read in the same
            // snapshot as the payload it annotates.
            conflictState: true,
            conflictHeadSha: true,
            conflictFlaggedAt: true,
            // #1676 re-review: the model-phase marker and the head identity it
            // was scoped to, read in the SAME confirming snapshot the hand-out
            // is issued against — the model gate must decide on the confirmed
            // generation's context, never the queue-read projection it may
            // already supersede.
            semanticConflict: true,
            rebaseEpisodeId: true,
            repo: true,
            pr: true,
            branch: true,
            headSha: true,
            attemptHeadSha: true,
          // #1249: read the durable ledger counter in the SAME snapshot as the
          // payload it bounds. Reading it separately would let a transition
          // recorded in between raise the watermark past evidence this hand-out
          // never delivered — settlement would then absorb exactly the loss
          // class #1119 exists to prevent.
          evidenceSequence: true,
        },
      });
      if (
        !fresh ||
        (fresh.status !== undefined && fresh.status !== "QUEUED") ||
        (fresh.lane !== undefined && candidate.lane !== undefined && fresh.lane !== candidate.lane)
      ) break;
      if (agentAlreadyHanded({ agentHandouts: fresh.agentHandouts, generation: fresh.generation }, agentName)) break;
       dispatchReason = fresh.reason;
       dispatchFeedback = fresh.feedback ?? [];
       dispatchLane = fresh.lane ?? null;
       if ("issue" in fresh) {
         dispatchIssue = typeof fresh.issue === "number" ? fresh.issue : null;
       }
       dispatchAuthority = {
         rebaseEpisodeId: typeof fresh.rebaseEpisodeId === "string" ? fresh.rebaseEpisodeId : null,
         headSha: typeof fresh.headSha === "string" ? fresh.headSha : null,
         attemptHeadSha: typeof fresh.attemptHeadSha === "string" ? fresh.attemptHeadSha : null,
       };
       // #1569: ownership pair + PR author from the SAME confirming snapshot.
        dispatchClaimant = fresh.claimant ?? null;
        dispatchClaimantSource = fresh.claimantSource ?? null;
        dispatchAuthor = fresh.author ?? null;
        // #1689: re-derive the type + conflict flag from the confirming
        // snapshot; a row without a live marker never ships the flag, even
        // if the listing snapshot still held a stale one.
        dispatchType = fresh.type != null ? normalizePrFixType(String(fresh.type)) : null;
        dispatchMergeConflict = readMergeConflictFlag(fresh);
        // #1676 re-review: re-scope the model phase against the CONFIRMED
        // row — a context left from a superseded head/episode reads as none,
        // and a marker the queue read never saw becomes visible here.
        dispatchSemanticConflict = scopedRebaseSemanticConflict(fresh);
       dispatchAttemptType =
         fresh.attemptType != null || fresh.type != null
           ? normalizePrFixType(String(fresh.attemptType ?? fresh.type))
           : undefined;
      // A re-read generation that is a number and not the one we just
      // stamped means the row moved under us: log the race (#1119) and
      // retry the stamp+re-read against the new generation. The token
      // may only ship once a pass confirms.
      if (typeof fresh.generation === "number" && fresh.generation !== stampGeneration) {
        console.warn(`next-task pr-fix hand-out re-read for ${candidate.repo}#${candidate.pr}: generation moved ${stampGeneration} -> ${fresh.generation}`);
        nextGeneration = fresh.generation;
        continue;
      }
      // The re-read confirms the row is still at the stamped
      // generation: the token may ship.
      confirmedGeneration = typeof fresh.generation === "number" ? fresh.generation : stampGeneration;
      dispatchEvidenceSequence =
        typeof fresh.evidenceSequence === "number" ? fresh.evidenceSequence : null;
      break;
    }
  } catch (error) {
    console.error(`next-task pr-fix dispatch tracking update failed for ${candidate.repo}#${candidate.pr}:`, error);
    // Best-effort: without an observed move, the pre-stamp snapshot is
    // as good as any (same behavior as before the retry existed). After
    // a move the live generation is unknown — a stale token's settle
    // report would be rejected as a mismatch — so leave the hand-out
    // unconfirmed and defer.
    dispatchReason = candidate.reason;
    dispatchFeedback = candidate.feedback;
    if (nextGeneration === candidate.generation) {
      confirmedGeneration = candidate.generation;
    }
  }
  if (confirmedGeneration === null) {
    console.warn(`next-task pr-fix hand-out for ${candidate.repo}#${candidate.pr}: no confirmed generation; deferring the item to the next poll`);
    return null;
  }
  // #1249: stamp the evidence-snapshot boundary ONLY when this pass actually
  // transitioned the dispatch stamp (count === 1 — the first hand-out of this
  // generation). A repeat hand-out of an already-dispatched generation to a
  // second agent must NOT raise the watermark: transitions recorded since the
  // first stamp stay durably fresh, so settlement against any agent's report
  // reopens rather than absorbs evidence the first worker never received.
  // (The per-agent feedback re-read above still gives every worker the full
  // current picture; the watermark guards settlement, not delivery.)
   // Whether THIS pass flipped the dispatch stamp of the confirmed generation
   // (and stamped its evidence watermark). A refusal that follows must undo
   // exactly its own flip — never one belonging to another reader — so the
   // fact travels with the confirmed snapshot (#1676 review).
   const newlyDispatched = newlyDispatchedGeneration === confirmedGeneration;
   if (newlyDispatched) {
     await stampAttemptEvidenceWatermark(candidate.id, confirmedGeneration, dispatchEvidenceSequence, client);
   }
    return { generation: confirmedGeneration, evidenceSequence: dispatchEvidenceSequence, reason: dispatchReason, feedback: dispatchFeedback, lane: dispatchLane, attemptType: dispatchAttemptType, type: dispatchType, mergeConflict: dispatchMergeConflict, semanticConflict: dispatchSemanticConflict, claimant: dispatchClaimant, claimantSource: dispatchClaimantSource, author: dispatchAuthor, newlyDispatched, issue: dispatchIssue, authority: dispatchAuthority };
}

/**
 * Stamp the durable evidence-snapshot boundary of this hand-out (#1249): the
 * ledger sequence at dispatch is the durable record of what the worker was
 * actually given — settlement reopens only on transitions recorded AFTER it.
 *
 * `evidenceSequence` is the value from the same row snapshot that assembled the
 * payload this hand-out ships, so the boundary covers exactly the delivered
 * evidence and can never sit above evidence the worker never received.
 *
 * Pinned as a LOWER BOUND (`gte`) on the counter, not an equality: a
 * transition that lands after the payload snapshot moves the counter past it,
 * and such evidence is exactly what this worker never received — so the stamp
 * still applies, at the delivered position, and settlement reopens on that
 * transition. An equality pin (or the reverse `lte` this replaced) instead
 * rejects the stamp once the counter advanced and silently degrades the
 * attempt to the bounded #1119 cache — losing durable post-dispatch freshness
 * after cache eviction, the exact loss class #1249 exists to close. `gte`
 * keeps the stamp at the DELIVERED position (the row's counter is monotonic and
 * never reset, so it can only have moved on, never below), which is what
 * prevents the watermark from ever sitting above evidence this worker never
 * received.
 *
 * `attemptEvidenceWatermark: null` makes the stamp idempotent and
 * first-hand-out-only: the watermark is cleared with every fresh attempt
 * (`freshAttemptGeneration`, the sole generation bump), so a NULL watermark is
 * exactly the pre-dispatch state of this generation. A retry — or anything
 * that already stamped — can never overwrite a boundary another reader
 * established, and the count stays an honest signal that this hand-out set it.
 *
 * Best-effort like the dispatch stamp around it: a failure here loses durable
 * freshness tracking, never the task.
 */
 async function stampAttemptEvidenceWatermark(
   itemId: string,
   generation: number,
   evidenceSequence: number | null,
   client: PrFixQueueClient = asPrFixQueueClient(prisma),
 ): Promise<void> {
   if (evidenceSequence === null) return;
   try {
     const { count } = await client.prFixQueueItem.updateMany({
      where: {
        id: itemId,
        generation,
        evidenceSequence: { gte: evidenceSequence },
        attemptEvidenceWatermark: null,
      },
      data: { attemptEvidenceWatermark: evidenceSequence },
    });
    if (count !== 1) {
      console.warn(
        `next-task pr-fix evidence watermark stamp did not apply for item ${itemId} (generation ${generation}); durable post-dispatch freshness is unavailable for this attempt and settlement falls back to the bounded cache`,
      );
    }
  } catch (error) {
    console.warn(
      `next-task pr-fix evidence watermark stamp failed for item ${itemId}:`,
      error instanceof Error ? error.message : error,
    );
  }
}

/**
 * Roll back the dispatch stamp of a hand-out the gates refused after it
 * (#1676 review): the model-phase revalidation runs on the CONFIRMED row, so
 * the refusal lands after `confirmPrFixHandOut` already flipped
 * `dispatchedGeneration`/`dispatchedAt` and stamped the evidence watermark.
 * Left in place, that watermark bounds a payload no worker ever received, and
 * the next REAL hand-out of this generation cannot re-stamp past the
 * first-hand-out pin (#1249) — settlement would reopen on evidence the worker
 * actually got, generation after generation. Clearing returns the generation
 * to its undispatched state so the next poll stamps its own delivery boundary.
 *
 * CAS on the facts the clear may only undo: this pass flipped the stamp
 * (`newlyDispatched`), the row is still the QUEUED generation it stamped, and
 * `agentHandouts` is empty — a hand-out append is that list's only writer
 * within a generation (the bump paths clear it with the generation), so empty
 * means nothing was issued at this generation, and the evidence list is
 * pinned to the empty list this stamp wrote so evidence appended concurrently
 * with the refusal keeps its generation. If a real hand-out for this
 * generation exists or lands first, the pin fails and this write is a no-op:
 * the stamp belongs to the issuance and stays. Runs on the issuance client,
 * so for the REBASE admission transaction the clear commits atomically with
 * the refusal. Best-effort like the stamp itself: a failure leaves the
 * tolerated pre-#1676 state, never turning a refusal into an error.
 */
async function clearRefusedDispatchStamp(
  client: PrFixQueueClient,
  itemId: string,
  generation: number,
  newlyDispatched: boolean,
): Promise<void> {
  if (!newlyDispatched) return;
  try {
    const { count } = await client.prFixQueueItem.updateMany({
      where: {
        id: itemId,
        generation,
        status: "QUEUED",
        dispatchedGeneration: generation,
        agentHandouts: { isEmpty: true },
        // The list pin keeps evidence appended concurrently with the refusal (#1676 review).
        postDispatchEvidenceKeys: { equals: [] },
      },
      data: {
        dispatchedGeneration: null,
        dispatchedAt: null,
        dispatchedClaimant: null,
        dispatchedClaimantSource: null,
        postDispatchEvidenceKeys: [],
        attemptEvidenceWatermark: null,
      },
    });
    if (count !== 1) {
      console.warn(
        `next-task pr-fix refused-hand-out stamp rollback did not apply for item ${itemId} (generation ${generation}); a live issuance owns the stamp, evidence landed, or the row already moved`,
      );
    }
  } catch (error) {
    console.warn(
      `next-task pr-fix refused-hand-out stamp rollback failed for item ${itemId}:`,
      error instanceof Error ? error.message : error,
    );
  }
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ agentName: string }> },
) {
  const { agentName } = await params;

  const auth = await authorizeRequest(request);
  if (!auth.authorized) {
    return authErrorResponse(auth);
  }

  const { searchParams } = new URL(request.url);
  const lane = searchParams.get("lane");
  // #1256: optional worker-declared execution capacity. When set, active
  // capacity handoffs only suppress re-hand of the matching capacity's work;
  // when absent, a worker conservatively skips ANY cooled item (Dispatch
  // cannot prove it is not the exhausted capacity).
  const capacityParam = searchParams.get("capacity");
  const requestedCapacity = capacityParam === null || capacityParam.trim() === ""
    ? undefined
    : normalizeCapacity(capacityParam) ?? undefined;
  if (capacityParam !== null && capacityParam.trim() !== "" && requestedCapacity === undefined) {
    return errorResponse("capacity must be a non-empty string of at most 200 characters", 400);
  }
  const excludeDecomposed = searchParams.get("exclude_decomposed");
  const includeClaimed = searchParams.get("includeClaimed") === "true";
  const includeRenovate = searchParams.get("includeRenovate") === "true";
  const mode = searchParams.get("mode");
  // Versioned, bounded contract: repeated `exclude_pr_fix` values are
  // `<owner/repo>#<PR>@<generation>`. Canonicalization is case-insensitive.
  const exclusionsRaw = searchParams.getAll("exclude_pr_fix");
  const versions = searchParams.getAll("exclude_pr_fix_version");
  if (versions.length > 1) return errorResponse("Repeated exclude_pr_fix_version", 400);
  const exclusionVersion = versions[0] ?? null;
  if ((exclusionsRaw.length > 0 || exclusionVersion !== null) && exclusionVersion !== "1") {
    return errorResponse("Unsupported or missing exclude_pr_fix_version (expected 1)", 400);
  }
  if (exclusionsRaw.length > 32 || exclusionsRaw.some((value) => value.length > 300) || new Set(exclusionsRaw).size !== exclusionsRaw.length) {
    return errorResponse("PR-fix exclusions exceed count or size limit", 400);
  }
  const excludedPrFixGenerations = new Set<string>();
  for (const value of exclusionsRaw) {
    const match = /^([A-Za-z0-9][A-Za-z0-9_.-]{0,99}\/[A-Za-z0-9][A-Za-z0-9_.-]{0,99})#([1-9][0-9]*)@([1-9][0-9]*)$/.exec(value);
    if (!match || !Number.isSafeInteger(Number(match[2])) || !Number.isSafeInteger(Number(match[3]))) {
      return errorResponse("Malformed exclude_pr_fix entry", 400);
    }
    excludedPrFixGenerations.add(`${normalizeQueueRepo(match[1])}#${Number(match[2])}@${Number(match[3])}`);
  }
  // #1532: the rebase-only intake contract. Parsed with the other query
  // parameters and BEFORE any queue read: a malformed or unsupported
  // declaration is refused (400), never read as "no contract declared" —
  // that reading would silently widen the queue for a client that asked for
  // a narrower one.
  const intake = parseIntakeRequest(searchParams);
  if (!intake.ok) return errorResponse(intake.error, 400);
  const negotiation = intake.negotiation;
  const rebaseOnly = negotiation.scope === REBASE_ONLY_SCOPE;
  // The acknowledgment rides only on responses of a client that declared an
  // intake contract; an ordinary consumer's response stays byte-identical,
  // apart from the additive PR-fix inline claimant fields on followup-pr
  // hand-outs (#1582, docs/pr-fix-ownership-contract.md).
  const intakeAck = negotiation.optedIn ? buildIntakeAck(negotiation) : undefined;
  const skipped = new Map<string, {
    repoFullName: string; pullRequestNumber: number; generation: number;
    phase: string; reason: "client-excluded";
  }>();
  const excluded = (repo: string, pr: number, generation: number, phase = "QUEUED") => {
    const key = `${normalizeQueueRepo(repo)}#${pr}@${generation}`;
    if (!excludedPrFixGenerations.has(key)) return false;
    if (!skipped.has(key)) {
      const diagnostic = {
        repoFullName: normalizeQueueRepo(repo), pullRequestNumber: pr, generation,
        phase, reason: "client-excluded" as const,
      };
      skipped.set(key, diagnostic);
      console.info("[next-task-pr-fix]", diagnostic);
    }
    return true;
  };
  let pendingEscalationRefs: PendingEscalationRef[] = [];
  let escalationDeferral: EscalationDeferral | null = null;
  let escalationDeferralNote: string | null = null;
  const respond = (task: ReturnType<typeof createIdleTask> | ReturnType<typeof createImplementTask> | ReturnType<typeof createFollowupPrTask>) => {
    const withDeferral = escalationDeferral
      ? { ...task, escalationDeferral: { ...escalationDeferral, note: escalationDeferralNote } }
      : task;
    return NextResponse.json(exclusionVersion === "1"
      ? { ...withDeferral, prFixExclusions: { version: 1, skipped: [...skipped.values()] } }
      : withDeferral);
  };

  // External grooming is retired. Reject before any candidate or queue reads.
  if (mode === "groom") {
    return errorResponse("External grooming task dispatch is retired; use POST /api/groomer/run", 410);
  }

  // A bound worker credential may only act for its own agent; an unbound
  // legacy worker token is refused on this identity-scoped route (#1129).
  const scopeError = await enforceWorkerAgentScope(auth, agentName);
  if (scopeError) return scopeError;

  try {
    // Active capacity-scoped cooldowns (#1256). Best-effort: a read failure
    // must not 500 the poll (dispatching cooled work to the exhausted capacity
    // is a bounded nuisance; blocking the whole lane is not), so fail open
    // with no skips and log.
    let skipIssueForCapacity = (_repo: string | null | undefined, _issueNumber: number) => false;
    let skipPrForCapacity = (_repo: string, _prNumber: number) => false;
    try {
      const handoffs = await loadActiveCapacityHandoffs(prisma as any);
      const skip = buildCapacitySkip(handoffs, requestedCapacity);
      skipIssueForCapacity = skip.skipIssue;
      skipPrForCapacity = skip.skipPr;
    } catch (error) {
      console.error("next-task capacity-handoff read failed; dispatching without capacity suppression:", error);
    }
    const { laneValid, resolvedLane, rankedQueue, fullQueue, withheldQueue, admissionMode, prFixItems, availableLanes, escalations, escalationDeferral: deferral } =
      await fetchAgentQueueData({
        agentName,
        lane,
        excludeDecomposed: excludeDecomposed === "true",
        includeClaimed,
        includeRenovate,
        rebaseOnly,
      });

    if (!laneValid) {
      return errorResponse(`Invalid lane: "${lane}". Must be one of: ${availableLanes.join(", ")}`, 400);
    }

    // Issue identity for the deferred-work set: `<repo>#<issueNumber>`, repo
    // case-folded so a cache row written with different casing than the
    // issue's `repository.fullName` still matches (#1145).
    const issueKey = (repo: string | null | undefined, number: number) =>
      `${(repo ?? "").toLowerCase()}#${number}`;
    // Issues the queue owns for this poll (#1145). They must not be handed out
    // as ordinary implement work: a worker would push to the very PR the queue
    // is holding back — bypassing a BLOCKED / needs-human verdict and
    // re-creating the loop this fix removes.
    const deferredIssues = new Set<string>();

    const pendingEscalations = new Map<string, EscalationHandoff>();
    for (const entry of escalations) {
      pendingEscalations.set(issueKey(entry.repoFullName, entry.issueNumber), entry.escalation);
    }
    const escalationForIssue = (repo: string | null | undefined, number: number | null | undefined) =>
      number == null ? undefined : pendingEscalations.get(issueKey(repo, number));
    pendingEscalationRefs = escalations.map((entry) => ({
      ...entry.escalation,
      repo: entry.repoFullName,
      issueNumber: entry.issueNumber,
    }));
    const undeliveredEscalation = (): EscalationHandoff | undefined =>
      pendingEscalations.values().next().value;
    const escalationIdleOptions = () => ({
      escalation: undeliveredEscalation(),
      pendingEscalations: pendingEscalationRefs,
    });
    const idleOptions = { intake: intakeAck, ...escalationIdleOptions() };
    const deferredEscalationIssueKeys = new Set(
      deferral?.scope === "issues"
        ? deferral.issues.map((entry) => issueKey(entry.repoFullName, entry.issueNumber))
        : [],
    );
    const isEscalationDeferred = (repo: string | null | undefined, issue: number | null | undefined): boolean => {
      if (deferral === null) return false;
      if (deferral.scope === "all") return true;
      return issue != null && deferredEscalationIssueKeys.has(issueKey(repo, issue));
    };
    const escalationNote = pendingEscalationRefs.length === 0
      ? null
      : pendingEscalationRefs.length === 1
        ? `escalation "${pendingEscalationRefs[0].target}" awaits this agent on ${pendingEscalationRefs[0].repo}#${pendingEscalationRefs[0].issueNumber}`
        : `${pendingEscalationRefs.length} escalations await this agent on ${pendingEscalationRefs.map((entry) => `${entry.repo}#${entry.issueNumber}`).join(", ")}`;
    escalationDeferral = deferral;
    escalationDeferralNote = deferral === null
      ? null
      : deferral.scope === "all"
        ? "escalation brief could not be loaded for an unknown number of issues: no issue or PR-fix work was dispatched"
        : `${deferral.issues.length} escalation brief${deferral.issues.length === 1 ? "" : "s"} could not be loaded or are still recovering`;

    // #1532: how many REBASE candidates this poll could not hand out, and how
    // many of them were withheld because this client never declared the
    // `rebase-executor:1` capability. The counts reach the operator through
    // the idle reason: a rebase-only poll that finds the lane busy must not
    // report "no work", and a deployment whose client never learned the
    // contract must not see the lane stop dispatching without a trace.
    let rebaseDeferredCount = 0;
    let rebaseCapabilityDeferredCount = 0;
    // #1674: how many REBASE candidates were withheld because they are
    // MODEL-REQUIRED (they carry a bounded semantic-conflict context) and
    // this poll is not authorized for model-assisted rebase — the capability
    // was not declared/granted at v1, or the agent is outside the
    // operator-declared model-worker pool. The count reaches the operator
    // through the idle reason: a deterministic-only consumer must see the
    // lane hold model-required work rather than silently receive it.
    let rebaseModelDeferredCount = 0;
    // #1676 review: of those deferrals, how many have NO reachable model phase
    // on this deployment at all — the model pool is undeclared, or the parent
    // classification blocks the model path for every poll (including a parent
    // that flipped to frontier AFTER the episode was accepted for model repair).
    // Those rows are not merely waiting for a different poller: no report will
    // ever route them to the ordinary fix-pr fallback, so the idle reason names
    // the operator decision instead of implying an automatic one.
    let modelPhaseStalledCount = 0;
    // One builder for the operator-visible hold text: the rebase-only intake
    // path and the ordinary queue tail report the same disposition, and the
    // stalled clause is what separates a wait for a different poller from a
    // model phase that no poll can be granted.
    const modelHoldReason = (): string | null => {
      if (rebaseModelDeferredCount === 0) return null;
      const deferred = `${rebaseModelDeferredCount} model-required rebase candidate${rebaseModelDeferredCount === 1 ? "" : "s"} deferred: not authorized for model-assisted rebase on this poll (${REBASE_MODEL_EXECUTOR_CAPABILITY}:${REBASE_MODEL_EXECUTOR_CAPABILITY_VERSION} + DISPATCH_REBASE_MODEL_AGENTS, or the parent classification gates the model-capable path, #1674)`;
      if (modelPhaseStalledCount === 0) return deferred;
      return `${deferred}; ${modelPhaseStalledCount} of them hold a model phase NO poll can be granted (the parent verifies frontier-classified or its linked Issue row is absent, or DISPATCH_REBASE_MODEL_AGENTS names no agent that is also in a REBASE lane-eligibility pool (DISPATCH_REBASE_AGENTS or DISPATCH_REBASE_DUAL_ROLE_AGENTS)): an OPERATOR hold, because the ordinary fix-pr fallback is reached only by a model-authorized refusal and never runs by itself here. Name a worker in both pools or take the decision with POST /api/pr-fix-queue/mark — Dispatch records no model failure and moves no ownership for it (#1676)`;
    };

    // The caller's lane decides whether it may consume PR-fix work at all
    // (#1046): `null` means a configured lane with no PR-fix equivalent (e.g.
    // "cloud"), `undefined` an unfiltered request that serves every lane.
    // Computed once up front: the PR-fix hand-out gate below (#1503) and the
    // linked-PR materialization path further down must decide from the SAME
    // derivation, never re-derive independently.
    const requestPrFixLane = prFixLaneForRequest(resolvedLane);

      const dispatchPrFixCandidate = async (candidate: PrFixCandidate) => {
        if (isEscalationDeferred(candidate.repo, candidate.issue)) return null;
        // #495: an active CI park deferral suppresses the hand-out PER-ITEM and
        // GLOBALLY — any polling agent is held back while Courier's repair
        // opportunity stays open; the notice's agentName is transport identity
        // only. Checked before the per-agent gates because no agent can take
        // this work while the deferral is live.
        if (candidate.ciParkState === "active") {
          console.info("[next-task-pr-fix]", {
            repoFullName: candidate.repo,
            pullRequestNumber: candidate.pr,
            generation: candidate.generation,
            phase: "QUEUED",
            reason: "ci-park-active",
          });
          return null;
        }
        if (excluded(candidate.repo, candidate.pr, candidate.generation)) {
          return null;
        }
        // #1256: the exhausted capacity must not be re-handed the attempt it
        // gave up (and an undeclared capacity is conservatively treated the
        // same); unrelated capacities dispatch it normally.
        if (skipPrForCapacity(candidate.repo, candidate.pr)) return null;
        if (agentAlreadyHanded(candidate, agentName)) return null;

        // The lane THIS hand-out issues as: the persisted dispatched lane when
        // this generation was already handed out, else the queue-read type.
        // Also the gate key below — one derivation, so the gate, the pin, and
        // the stamped lane can never disagree.
        const dispatchedLane = candidate.attemptType ?? candidate.fixType;

        // #1532: defense in depth for rebase-only intake — the ONLY work a
        // rebase-only consumer may take is the mechanical rebase lane. A
        // candidate whose DISPATCHED lane is anything else is refused without
        // a mutation, so a lane flip between the queue read and this write
        // can never widen the rebase-only queue.
        if (rebaseOnly && dispatchedLane !== "REBASE") {
          console.info("[next-task-pr-fix]", {
            repoFullName: candidate.repo,
            pullRequestNumber: candidate.pr,
            generation: candidate.generation,
            phase: "QUEUED",
            reason: "rebase-only-lane-mismatch",
          });
          return null;
        }

        // #1901: under hold mode, a REVIEW_FEEDBACK row whose stored findings
        // the machine surface proves advisory-only on a PR whose current head
        // carries an authoritative approval (no standing change request) is
        // not handed out: the row stays QUEUED and the next poll re-decides —
        // a head move, a withdrawn approval, or a standing change request
        // releases it. This covers a row admitted before the mode flip (or
        // before an approval existed) on its FIRST hand-out, not only after a
        // stale hand-out; the stale-hand-out recovery gate holds the
        // re-dispatch the same way. Every unproven arm fails open to the
        // normal hand-out, and the gate runs before any row write.
        if (approvedAdvisoryMode() === "hold" && candidate.fixType === "REVIEW_FEEDBACK") {
          if (
            await approvedAdvisoryRowHold({
              repo: candidate.repo,
              pr: candidate.pr,
              feedback: candidate.feedback,
              feedbackPublishers: candidate.feedbackPublishers,
            })
          ) {
            console.info("[next-task-pr-fix]", {
              repoFullName: candidate.repo,
              pullRequestNumber: candidate.pr,
              generation: candidate.generation,
              phase: "QUEUED",
              reason: "approved-advisory-hold",
            });
            return null;
          }
        }

        // #1569: cheap early OWNERSHIP refusal from the queue-read snapshot,
        // BEFORE the dispatch stamp — a row that is already known-unresolved
        // must not be stamped, and gets one lazy re-resolution attempt from
        // the authoritative records (live Lease → single agent label → single
        // owner label → PR author; conditional backfill pinned on
        // `claimant IS NULL`) so legacy rows self-heal on first contact. The
        // authoritative re-decision against the CONFIRMED row still runs in
        // `issueHandout`; this arm exists so a deterministic refusal never
        // disturbs the row at all.
        //
        // The refusal itself runs in EVERY mode: unresolved ownership never
        // authorizes an automatic hand-out (#1569's rule is absolute), so a
        // refusal must land before the dispatch stamp in every mode too. Only
        // the lazy re-resolution — a WRITE — is mode-gated: "off" performs no
        // issuance-side write, so an unresolved row waits for operator
        // recovery (re-ingestion, operator requeue, or the stamp endpoint)
        // instead of self-healing.
        const snapshotOwnership = {
          id: candidate.id,
          repo: candidate.repo,
          pr: candidate.pr,
          generation: candidate.generation,
          lane: candidate.lane ?? null,
          issue: candidate.issue ?? null,
          author: candidate.author ?? null,
          claimant: candidate.claimant ?? null,
          claimantSource: candidate.claimantSource ?? null,
          // #1615: the dispatched lane gates the rebase-executor claimant
          // arms (resolution skip + refusal) — they never apply to REBASE.
          fixType: dispatchedLane ?? null,
        };
        if (snapshotOwnership.claimant === null && prFixOwnershipMode() !== "off") {
          const backfilled = await backfillPrFixClaimant(asPrFixQueueClient(prisma), {
            id: candidate.id,
            repo: candidate.repo,
            pr: candidate.pr,
            issue: snapshotOwnership.issue,
            author: snapshotOwnership.author,
            claimant: null,
            fixType: dispatchedLane ?? null,
          });
          if (backfilled.claimant !== null) {
            snapshotOwnership.claimant = backfilled.claimant;
            snapshotOwnership.claimantSource = backfilled.claimantSource;
          }
        }
        if (evaluatePrFixHandoutOwnership(snapshotOwnership).decision === "refuse") return null;

        // #1503: escalation-lane exclusivity at hand-out — defense in depth
        // behind the read filter. Work whose linked issue is authoritatively
        // escalation-classified, or whose stored lane is already ESCALATED,
        // never goes to a declared-normal consumer: not stale/misclassified
        // rows, and not a parent reclassified between the queue read and this
        // write. The gate refuses the hand-out and applies the safe queued-row
        // correction (CAS; a live attempt is left exactly as issued — no
        // stolen claim, no competing writer). REBASE candidates are the
        // declared mechanical exception (#1327): their exclusivity is the
        // DISPATCH_REBASE_AGENTS local-only pool, not the lane column, and
        // raising a conflicted branch's lane would strand it with no worker
        // able to take it.
        //
        // This pre-transaction call is a CHEAP EARLY REFUSAL + opportunistic
        // correction (it avoids opening an issuance transaction for a
        // candidate this poll could never hand out anyway). It is NOT the
        // authority: the non-REBASE tail re-runs the same gate INSIDE the
        // issuance transaction (`withHandoutLaneExclusivityFence`, #1503
        // review), where a locked read (`SELECT ... FOR SHARE` on the Issue
        // row) makes the final classification decision atomic with the
        // hand-out write — a parent NORMAL→frontier flip after this read but
        // before the append either commits before the fence's locked read
        // (refused + corrected there) or blocks on the share lock until after
        // the fence commits (issuance was valid at its commit; the next poll
        // refuses + corrects).
        if (dispatchedLane !== "REBASE") {
          const exclusivity = await enforcePrFixHandoutLaneExclusivity(
            asPrFixQueueClient(prisma),
            candidate,
            requestPrFixLane,
          );
          if (exclusivity.decision === "refuse") return null;
        }


      // Stamp-confirm the live row, then push the hand-out/receipt pair.
      // `client` decides where those writes run: on the module client for
      // ordinary fix work, or on the REBASE admission transaction so the
      // writes commit atomically with the concurrency gate read (#1327).
        // #1491: the durable issuance row is DEFERRED to after the commit
        // (flushed via the module client below). A ledger INSERT inside the
        // REBASE admission transaction could poison the whole transaction on
        // failure even though the helper swallows the error — Postgres aborts
        // the transaction on any failed statement, and a best-effort row must
        // never fail the hand-out it documents.
        let issuanceToRecord: { token: string; generation: number } | null = null;
        const flushIssuance = async () => {
          if (!issuanceToRecord) return;
          await recordAttemptIssuanceBestEffort(prisma, {
            surface: "pr-fix",
            attemptId: candidate.id,
            agentName,
            token: issuanceToRecord.token,
            generation: issuanceToRecord.generation,
          });
          issuanceToRecord = null;
        };
        // #1922: the successor evidence reconciliation, decided ONCE per
        // candidate before its hand-out is issued. It is null for the REBASE
        // lane, whose work item is re-derived live by its executor and whose
        // model-phase marker is head-scoped.
        let successorReconciliation: SuccessorReconciliationDecision | null = null;
        const issueHandout = async (
          client: PrFixQueueClient,
          lockedParentClass: LinkedIssueEscalationClassification | null = null,
        ) => {
         issuanceToRecord = null;
         const confirmed = await confirmPrFixHandOut(candidate, agentName, excluded, client);
         if (!confirmed) return null;
         if (isEscalationDeferred(candidate.repo, confirmed.issue)) {
           await clearRefusedDispatchStamp(client, candidate.id, confirmed.generation, confirmed.newlyDispatched);
           return null;
         }

         if (excluded(candidate.repo, candidate.pr, confirmed.generation)) {
           // #1867: confirmation already stamped this generation and pinned its
           // evidence watermark, so this refusal undoes its own flip like the
           // model-phase refusals below.
           await clearRefusedDispatchStamp(client, candidate.id, confirmed.generation, confirmed.newlyDispatched);
           return null;
         }
         // #1922 review: the successor reconciliation was decided for the
         // CANDIDATE's generation. A confirmation that advances to a newer
         // generation (an operator requeue, a re-issue on new evidence) would
         // hand out an attempt whose reconciled snapshot — the verified head,
         // the baseline rewrite, the reviewed findings — belongs to a
         // DIFFERENT attempt. An operator requeue bumps the generation without
         // changing either head SHA, so the head pins alone cannot catch it:
         // the newer generation would inherit the stale baseline and could
         // credit an earlier push as its own progress. Refuse the issuance —
         // the next poll re-reconciles against the live generation.
         if (
           successorReconciliation?.outcome === "issue" &&
           confirmed.generation !== candidate.generation
         ) {
           await clearRefusedDispatchStamp(client, candidate.id, confirmed.generation, confirmed.newlyDispatched);
           return null;
         }
         // #1569: the OWNERSHIP arm of the hand-out gate, decided against the
         // CONFIRMED live row (not the queue-read snapshot) inside the same
         // issuance boundary the fence/admission transaction provides — a
         // concurrent ownership change is reflected honestly, and the
         // shipped evidence can never name a claimant the live row lacks.
         // A row whose ORIGINAL CLAIMANT is unresolved (legacy, missing, or
         // ambiguous) first gets one lazy re-resolution attempt from the
         // authoritative records (live Lease → single agent label → single
         // owner label → PR author, backfilled conditionally); if ownership
         // still cannot be established the hand-out is REFUSED — missing or
         // ambiguous ownership never authorizes an automatic hand-out. The
         // early arm above this candidate (before the pool/capability/
         // concurrency gates) may already have read the claimant facts and
         // performed one pinned, idempotent `claimant IS NULL` backfill, so a
         // refused-by-gate poll can leave a resolved claimant recorded; it
         // never leaves a dispatch stamp, a watermark change, or a hand-out.
          let ownershipClaimant: string | null = confirmed.claimant;
          let ownershipClaimantSource: string | null = confirmed.claimantSource;
          if (ownershipClaimant === null && prFixOwnershipMode() !== "off") {
            const backfilled = await backfillPrFixClaimant(client, {
              id: candidate.id,
              repo: candidate.repo,
              pr: candidate.pr,
              issue: confirmed.issue,
              author: confirmed.author,
              claimant: null,
              fixType: confirmed.attemptType ?? dispatchedLane ?? null,
            });
            if (backfilled.claimant !== null) {
              ownershipClaimant = backfilled.claimant;
              ownershipClaimantSource = backfilled.claimantSource;
            }
          }
          const liveOwnership = evaluatePrFixHandoutOwnership({
            id: candidate.id,
            repo: candidate.repo,
            pr: candidate.pr,
            generation: confirmed.generation,
            lane: confirmed.lane,
            issue: confirmed.issue,
            author: confirmed.author,
            claimant: ownershipClaimant,
            claimantSource: ownershipClaimantSource,
            fixType: confirmed.attemptType ?? dispatchedLane ?? null,
          });
         if (liveOwnership.decision === "refuse") {
           // #1867: this arm runs AFTER the stamp, so it must keep the rule the
           // early arm states above — a refusal leaves no dispatch stamp. The
           // claimant backfill it performed may stay; the stamp may not.
           await clearRefusedDispatchStamp(client, candidate.id, confirmed.generation, confirmed.newlyDispatched);
           return null;
         }
         // #1676 re-review (stale-candidate bypass): the model phase is
         // revalidated on the CONFIRMED row before this function's hand-out
         // write. A poll whose queue read predated the mechanical settlement
         // that OPENED the model phase (generation moved under it) must not
         // issue a mechanical-only wall onto a model-required generation —
          // that attempt's refusal would consume the episode's model stage
          // without ever shipping the model wall. Fail closed: refuse before
          // the hand-out/receipt append, roll back this pass's own dispatch
          // stamp so a watermark bounding an undelivered payload cannot bind
          // the next REAL hand-out of this generation (#1249 first-hand-out
          // pin), count it as deferred, and let a fresh poll re-derive the
          // lane under the #1674 gates.
          // #1676 re-review (parent-relink authority): the model wall's parent
          // authorization comes from the issue THIS transaction locked
          // (`lockedParentClass`, read from the queue-read candidate). A
          // still-QUEUED row can be relinked to another issue at the same
          // generation by `enqueuePrFixItem`'s metadata patch — locking the old
          // parent cannot authorize the new one. Compare the confirming row's
          // live `issue` first and refuse on drift; then pin the authority
          // read-set (issue + head/episode) on the append, so a relink or head
          // move landing after this snapshot misses the conditional write and
          // the hand-out defers instead of shipping on stale authority.
          let modelPhasePin: {
            issue: number | null;
            rebaseEpisodeId?: string | null;
            headSha?: string | null;
            attemptHeadSha?: string | null;
          } | null = null;
          if (dispatchedLane === "REBASE" && confirmed.semanticConflict != null) {
            // #1676 review (route.ts:184): with no confirming snapshot the marker
            // above is the queue-read mirror the best-effort catch fallback keeps, so
            // neither its scoping to the live head/episode nor its linked issue is
            // evidenced — and the drift compare below can only match that projection
            // against itself. The mirror authorizes the non-model paths only: refuse,
            // roll back this pass's own stamp, and let a fresh poll re-read the row.
            if (!confirmed.authority) {
              rebaseModelDeferredCount += 1;
              console.info(
                `[next-task-pr-fix] refusing REBASE model-phase hand-out for ${candidate.repo}#${candidate.pr}: the confirming read did not run, so the model phase rests on the queue-read projection alone (#1676 review); the candidate defers to a fresh poll`,
              );
              await clearRefusedDispatchStamp(client, candidate.id, confirmed.generation, confirmed.newlyDispatched);
              return null;
            }
            if (confirmed.issue !== (candidate.issue ?? null)) {
              rebaseModelDeferredCount += 1;
              console.info(
                `[next-task-pr-fix] refusing REBASE model-phase hand-out for ${candidate.repo}#${candidate.pr}: the confirming row is linked to issue ${confirmed.issue ?? "none"} but this poll authorized against issue ${candidate.issue ?? "none"} (enqueue-side relink, #1676 re-review); the candidate defers to a fresh poll`,
              );
              await clearRefusedDispatchStamp(client, candidate.id, confirmed.generation, confirmed.newlyDispatched);
              return null;
            }
            const confirmedModelAuthorized = rebaseModelOfferEligible(confirmed, {
              capabilityGranted: negotiation.rebaseModelExecutorGranted,
              inModelPool: isRebaseModelLaneAgent(agentName),
            });
            if (!confirmedModelAuthorized || lockedParentClass !== "NOT_ESCALATED") {
              rebaseModelDeferredCount += 1;
              // #1676 review: a frontier-locked parent or an unreachable model
              // pool is not a wait for a different poller — no poll can grant
              // this phase — so it counts as the OPERATOR hold, matching the
              // pre-admission stall accounting above; UNKNOWN stays ordinary.
              // A poll that was never model authorized carries no locked read at
              // all, so it asks the same question of the confirming row: which
              // poller happens to refuse cannot decide whether this is a hold.
              const voidForEveryPoll =
                lockedParentClass === "ESCALATED" ||
                (!confirmedModelAuthorized &&
                  (await rebaseModelPhaseVoidedByParent(client, {
                    repo: candidate.repo,
                    issue: confirmed.issue,
                    lane: confirmed.lane,
                  })));
              if (voidForEveryPoll || !rebaseModelWorkerReachable()) {
                modelPhaseStalledCount += 1;
              }
              console.info(
                `[next-task-pr-fix] refusing REBASE hand-out for ${candidate.repo}#${candidate.pr}: the confirming snapshot shows the model phase (#1676) this poll's queue read predates (${confirmedModelAuthorized ? "the locked parent classification is " + lockedParentClass : "this poll is not authorized for model-assisted rebase"}); the candidate defers to a fresh poll (stale-candidate bypass refused, #1676 re-review)${!confirmedModelAuthorized && voidForEveryPoll ? "; the linked parent voids this episode's model phase for every poll, so this is an OPERATOR hold and not a wait for another poller (#1676 review)" : ""}`,
              );
              await clearRefusedDispatchStamp(client, candidate.id, confirmed.generation, confirmed.newlyDispatched);
              return null;
            }
            // The gate passed on the confirmed identity: pin what it read.
            modelPhasePin = {
              issue: confirmed.issue,
              rebaseEpisodeId: confirmed.authority.rebaseEpisodeId,
              headSha: confirmed.authority.headSha,
              attemptHeadSha: confirmed.authority.attemptHeadSha,
            };
          }
         // Mint the per-hand-out receipt token (#1256 review): every issuance
         // rotates in a fresh opaque token, pushed atomically with the hand-out
         // record (one conditional write — the hand-out/receipt bijection never
         // drifts). The task ships it in `prFixItem.handoutToken`; only a
         // capacity-exhausted report must present it back, and settlement then
         // releases exactly THIS hand-out — not a newer one for the same agent
         // at the same generation, and never another agent's.
         const handoutToken = newHandoutToken();
          // #1922: re-anchor this attempt's BASELINE to the VERIFIED head, so
          // the FIXED publication guard (`assertPrHeadMovedForFix`) can only be
          // satisfied by a push that lands AFTER this attempt started — a
          // worker that pushes nothing must not inherit the previous worker's
          // push as its own. The re-anchor rides the SAME atomic write as the
          // hand-out append and only applies to a row with NO live hand-out at
          // its current generation: an ACTIVE attempt's baseline never changes.
          // The append's `where` pins the empty hand-out list AND the head
          // values the reconciliation read, so a concurrent hand-out or a head
          // change between the reconciliation and this write invalidates the
          // re-anchor (the count-miss path defers the hand-out).
          const reanchor =
            successorReconciliation?.staleBaseline === true &&
            successorReconciliation.verifiedHeadSha &&
            (candidate.agentHandouts ?? []).length === 0
              ? {
                  attemptHeadSha: successorReconciliation.verifiedHeadSha,
                  headSha: successorReconciliation.verifiedHeadSha,
                }
              : null;
          // #1922 review: pin the reconciled snapshot on EVERY ordinary issuance
          // where the successor reconciliation ran, not just when a baseline
          // rewrite is needed. The reconciliation read the candidate's head
          // values; a concurrent queue update between the reconciliation and the
          // append could change the head or generation, and the confirmation
          // path could adopt a newer generation without rerunning reconciliation.
          // Pin the candidate's head values so a drift no-ops the write and the
          // next poll re-reconciles against the new head.
          const successorPin =
            successorReconciliation && successorReconciliation.outcome === "issue"
              ? {
                  headSha: candidate.headSha ?? null,
                  attemptHeadSha: candidate.attemptHeadSha ?? null,
                  // #1922 review: the dedup that produced additionalFindings
                  // ran against the candidate's feedback snapshot. Pin that
                  // exact array so a concurrent enqueue that evicts a body
                  // from the capped feedback between the reconciliation and
                  // this write misses the append instead of issuing an
                  // attempt whose payload lost a finding the scan marked
                  // covered; the next poll re-reconciles.
                  feedback: { equals: candidate.feedback ?? [] },
                }
              : {};
         try {
           // Conditional append fences concurrent polls for the same agent/generation,
           // and PINS the lane at issuance: the hand-out may only land while the row
           // still anchors `dispatchedLane` — its mutable type is still the queue-read
           // lane, or the attempt stamp already names it (a re-hand-out of a lane a
           // real hand-out dispatched; the accepted mid-attempt flip). A concurrent
           // same-generation flip to another lane matches NEITHER arm: zero rows
           // apply and the candidate defers — the next poll re-derives the lane from
           // the flipped row (a flip to REBASE then walks the worker-pool and
           // serialized-admission gates) instead of issuing under the stale one.
           const receipt = handoutReceipt(handoutToken, agentName, confirmed.generation);
           const coverage = confirmed.newlyDispatched && dispatchedLane === "REVIEW_FEEDBACK" &&
             confirmed.evidenceSequence !== null && negotiation.capabilities.some(
               (capability) => capability.name === "pr-fix-publication" && capability.granted,
             ) && client.prFixEvidence
             ? await client.prFixEvidence.findMany({
                 where: { itemId: candidate.id, actionable: true, kind: { in: ["review", "review_comment", "comment"] } },
                 select: { deliveredFeedback: true },
               })
             : null;
           // The ledger includes older findings that can fall out of the bounded payload.
           const publicationCovered = coverage !== null && coverage.length > 0 && coverage.every(
             (row) => typeof row.deliveredFeedback === "string" && !!row.deliveredFeedback &&
               confirmed.feedback.includes(row.deliveredFeedback),
           );
           const claimed = await client.prFixQueueItem.updateMany({
             where: {
               id: candidate.id,
               generation: confirmed.generation,
               status: "QUEUED",
                claimant: ownershipClaimant ?? null,
                claimantSource: ownershipClaimantSource ?? null,
                NOT: { agentHandouts: { has: agentHandoutToken(agentName, confirmed.generation) } },
                 ...(dispatchedLane ? { OR: [{ type: dispatchedLane }, { attemptType: dispatchedLane }] } : {}),
                 // #1922: the baseline re-anchor is conditional on the row
                 // still carrying NO hand-out at this generation AND on the
                 // head values the reconciliation read: a concurrent issuance
                 // or a head change between the reconciliation and this write
                 // invalidates it, so the hand-out defers to a fresh poll.
                 // #1922 review: the head pin applies on EVERY ordinary
                 // issuance where the reconciliation ran, not just when a
                 // rewrite is needed — a head change in the gap invalidates
                 // the reconciled decision regardless.
                 ...(reanchor ? { agentHandouts: { equals: [] } } : {}),
                 ...successorPin,
                AND: [
                  // #495: the same explicit-null-aware CI park guard as the
                  // dispatch stamp — the deferral can activate between the
                  // queue read and this write, and a hand-out must never
                  // materialize on a row whose deferral is active.
                  // Prisma `{ not: "active" }` does not match NULL rows, so
                  // the guard is composed explicitly: null, released, and
                  // settled rows pass; active rows fail (count 0 → no
                  // hand-out).
                  { OR: [{ ciParkState: null }, { ciParkState: { not: "active" } }] },
                  // #1933: first-hand-out-only at the append — within a
                  // generation this list's only writer is the hand-out push
                  // (release/reclaim/settlement all clear it), so a non-empty
                  // list means a sibling hand-out is already live: refuse
                  // (count 0 → defer) instead of creating a second writer,
                  // whose extra receipt strands the conflict transfer
                  // (rebase-transfer skips generations with receipts > 1).
                  { agentHandouts: { isEmpty: true } },
                ],
                // #1676 re-review: a model-phase append additionally pins the
                // authority read-set the gate decided on (linked issue + the
                // head/episode identity the marker is scoped to) — on the
                // already-stamped path this transaction holds no row lock, so
                // the CAS pin, not the lock, closes the snapshot→append window.
                ...(modelPhasePin ?? {}),
                ...(publicationCovered ? { evidenceSequence: confirmed.evidenceSequence, attemptEvidenceWatermark: confirmed.evidenceSequence } : {}),
              },
             data: {
               agentHandouts: { push: [agentHandoutToken(agentName, confirmed.generation)] },
               handoutReceipts: { push: [receipt] },
                dispatchedClaimant: ownershipClaimant,
                dispatchedClaimantSource: ownershipClaimantSource,
               ...(publicationCovered ? { publicationReceipt: receipt } : {}),
               // The lane stamp IS the issuance: written atomically with the
               // hand-out record, never before it, so a failed append can never
               // leave a stale same-generation lane stamp for the next poll's
               // gate to trust. `freshAttemptGeneration` clears it on every
               // generation bump; the release/reclaim paths keep it (the
               // attempt they reset was genuinely issued as that lane).
               ...(dispatchedLane ? { attemptType: dispatchedLane } : {}),
               // #1922: the verified head anchors this attempt's baseline in
               // the same write as the hand-out record.
               ...(reanchor ?? {}),
             },
           });
            if (claimed.count !== 1) {
              // #1676 re-review: an authority-pin miss is this pass's own
              // refused issuance — undo its stamp like the gate-refusal path,
              // so a watermark bounding a payload no worker received cannot
              // bind the next hand-out of this generation.
              // #1922: the baseline re-anchor and the successor head pin pin
              // the head values the reconciliation read, so a head change
              // between the reconciliation and this write misses the pin too.
              // That miss is this pass's own refused issuance as well: the
              // stamp goes back, and the next poll re-reconciles.
              if (modelPhasePin || publicationCovered || reanchor || Object.keys(successorPin).length > 0) {
                await clearRefusedDispatchStamp(client, candidate.id, confirmed.generation, confirmed.newlyDispatched);
              }
              return null;
            }
          // #1491: defer the durable issuance row to after the commit —
          // `flushIssuance` at the call sites. A terminal report releases
          // the live receipt; the fenced attempt-requeue proves THIS token
          // was issued for THIS (item, agent, generation) only from this
          // ledger row. Best-effort: losing it closes the later retry fence
          // (operator reset stays available), never the dispatch.
          issuanceToRecord = { token: handoutToken, generation: confirmed.generation };
        } catch (error) {
           console.error(`next-task pr-fix hand-out record failed for ${candidate.repo}#${candidate.pr}:`, error);
           return null;
         }

          // #1922: the reconciled findings join the row's own reason and
          // feedback, so a worker receives the review findings the recorded
          // evidence never carried (the live review that arrived after the row
          // was enqueued).
          const reasons = [...new Set([confirmed.reason, ...confirmed.feedback, ...(successorReconciliation?.additionalFindings ?? [])].filter(Boolean))];
          // #1674: a MODEL-REQUIRED REBASE hand-out to a poll granted the
          // `rebase-model-executor:1` capability (whose agent is in the
          // operator model-worker pool) ships the MODEL-ASSIST instruction wall
          // in place of the mechanical refusal wall: the mechanical rules stay
          // the fast path, and a conflict outside them runs one bounded
          // model-assisted resolution attempt on the lane's configured
          // coordinator. The persisted row (and every deterministic-only
          // consumer's task) keeps the mechanical wall unchanged. The versioned
          // transport block carries the granted capability identity and the
          // item's bounded semantic-conflict context, so a real model call is
          // possible for a semantic case.
          // #1676 review (the one-model-attempt budget): the marker is what
          // makes this offer model-authorized, and it is written only by the
          // model-phase settlement. A fresh, marker-free REBASE episode is
          // therefore mechanical-only EVEN for a pool member, so its refusal
          // still has its model phase ahead of it; granting the wall on that
          // first offer would let it consume the episode's single model
          // authorization while the settlement router, reading no persisted
          // context, minted a second authorized model attempt.
          // #1674 review (TOCTOU, second pass): the model-capable decision is
          // the parent classification read with `SELECT ... FOR SHARE` INSIDE
          // the REBASE admission transaction (`lockedParentClass`), not the
          // pre-admission lookup. The mechanical REBASE exemption from #1503
          // lane exclusivity authorizes DETERMINISTIC work only — it is not a
          // frontier bypass for the local model. Marker + capability + pool + a
          // NOT_ESCALATED locked read are all required; ESCALATED, UNKNOWN and
          // a missing locked decision all ship the persisted mechanical wall
          // with no `rebaseModel` block, so a parent flip cannot cross into
          // model authorization. `null` means this hand-out never qualified for
          // the model path (non-REBASE lane, a mechanical-only offer, or a
          // model-incapable poll), so no read is issued at all. The decision
          // decision reads the CONFIRMED row (#1676 re-review): the transport
          // context is the confirmed generation's scoped context, so a push
          // landing after the queue read cannot ship a superseded file list,
          // and the refusal a model attempt reports describes exactly the
          // head this hand-out was issued against. A mechanical-only offer
          // ships no block, so its refusal keeps the episode's model phase
          // ahead of it.
          const modelAssist =
            dispatchedLane === "REBASE"
              ? rebaseModelHandoutBlock(confirmed, {
                  capabilityGranted: negotiation.rebaseModelExecutorGranted,
                  inModelPool: isRebaseModelLaneAgent(agentName),
                  parentClass: lockedParentClass,
                })
              : null;
          // #1689: a REVIEW_FEEDBACK hand-out whose row carries the live
          // merge-conflict marker ships both signals: the structured flag
          // and the rebase-before-review-fixes instruction appended to the
          // reasons. A REBASE-lane hand-out (the rebase IS the work) never
          // carries it, even when a stale marker survives a lane flip.
          // #1689 review: keyed on the DISPATCHED lane (the attempt stamp, the
          // same derivation settlement and the ownership gate above use), not
          // the mutable `type` — a row dispatched as REBASE whose type later
          // flipped to REVIEW_FEEDBACK mid-attempt must still ship the plain
          // rebase hand-out, and the mirror flip keeps its review instruction.
          const reviewConflict =
            !modelAssist &&
            (confirmed.attemptType ?? dispatchedLane) === "REVIEW_FEEDBACK"
              ? confirmed.mergeConflict
              : null;
          // #1817: the canonical mechanical wall is the REBASE lane's worker
          // contract, composed at the HAND-OUT boundary. A prerequisite-flipped
          // row preserves the review work's reason/feedback (the restore needs
          // them), so its hand-out carries no persisted wall: ship the canonical
          // rebase work item instead of the review text, so the rebase executor
          // receives the #1327 contract — including the structured-refusal
          // instruction the model phase depends on — instead of review findings
          // it must not act on. The review evidence stays durable on the row and
          // the ledger and returns with the restore. Pure rebase rows carry the
          // persisted wall and ship untouched; the model-assist path keeps its
          // own composition.
          const rebaseHandout = !modelAssist && (confirmed.attemptType ?? dispatchedLane) === "REBASE";
          // Every persisted REBASE row's reason IS the mechanical work item
          // (all creators compose it from `rebaseWorkItem`); a prerequisite-
          // flipped row keeps the review work's reason instead. The reason is
          // the lane's identity signal, so it — not a feedback substring —
          // decides whether a persisted wall ships untouched.
          const persistedMechanicalWall =
            rebaseHandout &&
            typeof confirmed.reason === "string" &&
            confirmed.reason.startsWith("Mechanical rebase");
          const canonicalRebaseWorkItem = rebaseWorkItem("CONFLICTING");
          const taskReasons = modelAssist
            ? [confirmed.reason, ...rebaseModelAssistFeedback()]
            : rebaseHandout && !persistedMechanicalWall
              ? [canonicalRebaseWorkItem.reason, canonicalRebaseWorkItem.feedback]
              : reviewConflict
                ? [...reasons, reviewFeedbackRebaseInstruction(reviewConflict.observedHeadSha)]
                : reasons;
          return createFollowupPrTask({
            agentName,
            lane: confirmed.lane ?? undefined,
            // #1569: the versioned OWNING-side evidence (owning lane +
            // original claimant, provenance-tagged), re-decided against the
            // confirmed row above. Shipped only when this poll was granted
            // the `pr-ownership-evidence:1` intake capability (#1532
            // negotiation), so the versioned block itself stays invisible to
            // an un-negotiated consumer; the claimant alone is mirrored
            // inline on `prFixItem` below for every hand-out (#1582).
            ownership: negotiation.prOwnershipEvidenceGranted ? liveOwnership.evidence : undefined,
            // #1674: the versioned model-assist transport block — granted
            // MODEL-REQUIRED hand-outs only. Every other hand-out stays
            // byte-identical to the pre-#1674 shape.
            ...(modelAssist ? { rebaseModel: modelAssist } : {}),
            // #1689: structured conflict flag on the review hand-out.
            ...(reviewConflict ? { mergeConflict: reviewConflict } : {}),
            pullRequest: {
             repoFullName: candidate.repo,
             number: candidate.pr,
             url: candidate.url ?? undefined,
           },
           issue: confirmed.issue
             ? { repoFullName: candidate.repo, number: confirmed.issue }
             : undefined,
            // #1327 review: ship the PERSISTED dispatched lane (the same
            // derivation settlement keys on), not the candidate's mutable
            // type — a mid-attempt re-observation flip must not change the
            // lane identity the worker and the server agree on.
            // #1582: mirror the ORIGINAL CLAIMANT inline for every hand-out,
            // from the same gate inputs (the claimant the hand-out was
            // authorized with; the gate refuses an unresolved one in every
            // mode, so a shipped hand-out always names one). A consumer that
            // enforces the ownership gate but predates the #1532 capability
            // negotiation reads only this field; a negotiated consumer keeps
            // the versioned `ownership` block above as authoritative.
            // Additive for every other consumer.
            prFixItem: { id: candidate.id, generation: confirmed.generation, handoutToken, fixType: confirmed.attemptType ?? candidate.fixType, originalClaimant: ownershipClaimant ?? undefined, claimantSource: ownershipClaimantSource ?? undefined },
           reasons: taskReasons,
            intake: intakeAck,
            escalation: escalationForIssue(candidate.repo, confirmed.issue),
          });
       };

       // #1327: the mechanical rebase lane is concurrency 1, no fan-out. The
       // gate read AND the hand-out write are serialized at the database
       // boundary: inside `withRebaseLaneAdmission` an advisory transaction
       // lock spans `hasInFlightRebaseHandout` plus the confirm/push, so a
       // competing poll's gate sees the winner's COMMITTED hand-out and
       // defers instead of racing past a preflight read. The condition keys
       // on the DISPATCHED lane (`attemptType`) when stamped, falling back
       // to the candidate's queue type: a row whose mutable type flipped
       // mid-attempt still belongs to whichever lane is live on it — a
       // REBASE-dispatched row must not slip a second worker past the gate
       // (two `--force-with-lease` pushes on one branch), and an
       // ordinary-dispatched row that merely looks dirty now is settled as
       // its stamped lane, so the rebase gate is not its bound. Deferral is
       // transient: the next poll retries it. The admission FAILS CLOSED — a
       // lane that cannot take the lock defers the hand-out rather than
       // issuing it unlocked — so concurrency 1 holds on every path.
       // Non-rebase fix work is unaffected. `attemptType` is authoritative
       // because the hand-out append is its ONLY writer — atomically with the
       // issued hand-out record, pinned to the row's type — so non-null here
       // means a hand-out was actually issued at this generation as that lane.
       // `freshAttemptGeneration` clears it on every generation bump, and a
       // failed append leaves it null: the next poll falls back to the row's
       // live type instead of trusting a stamp no hand-out ever backed.
        if (dispatchedLane === "REBASE") {
          // #1532: a REBASE hand-out additionally requires the polling client
          // to DECLARE the `rebase-executor:1` capability. The worker pool
          // names agents; it does not prove the client can execute a
          // mechanical rebase — a new Dispatch paired with an old Courier
          // would otherwise hand a rebase to a client that never learned the
          // contract. DEFERRED, not refused: the candidate stays QUEUED for a
          // capable poll, and ordinary fix work is untouched.
          if (!negotiation.rebaseExecutorGranted) {
            rebaseCapabilityDeferredCount += 1;
            console.info(`[next-task-pr-fix] deferring REBASE ${candidate.repo}#${candidate.pr}: client did not declare the ${REBASE_EXECUTOR_CAPABILITY}:${REBASE_EXECUTOR_CAPABILITY_VERSION} capability (#1532)`);
            return null;
          }
          // #1327 review: the rebase worker pool is local-only by contract —
          // git is its tool surface and it must not consume paid cloud
          // capacity. Dispatch has no model/runner knowledge of agents, so
          // the pool is operator-declared via `DISPATCH_REBASE_AGENTS` plus
          // the #1701 dual-role pool `DISPATCH_REBASE_DUAL_ROLE_AGENTS`; an
          // agent outside both defers the candidate (transient — the
          // next eligible poll hands it out) instead of entering the lane
          // admission at all. The check is config-only and precedes the
          // advisory lock, so ineligible polls never contend on the lane
          // lock. FAIL CLOSED: unset or empty admits nobody — the lane stays
          // QUEUED until the operator names workers — and a bare `*` value
          // is the explicit unrestricted opt-in.
          if (!isRebaseLaneAgent(agentName)) {
            console.info(`[next-task-pr-fix] deferring REBASE ${candidate.repo}#${candidate.pr}: agent ${agentName} is not in the rebase worker pool (DISPATCH_REBASE_AGENTS or the dual-role pool DISPATCH_REBASE_DUAL_ROLE_AGENTS, #1327/#1701)`);
            return null;
          }
          // #1674: a model-REQUIRED item (it carries a bounded
          // semantic-conflict context) is never offered to a consumer that is
          // not authorized for model-assisted rebase — the poll must have
          // declared AND been granted `rebase-model-executor:1`, and the
          // agent must be in the operator-declared model-worker pool
          // (`DISPATCH_REBASE_MODEL_AGENTS`: the lane configured for the one
          // coordinator model, concurrency one, no delegation). Missing or
          // ambiguous support fails CLOSED with a clear disposition: the
          // candidate defers (stays QUEUED for an authorized poll), the
          // count reaches the idle reason, and nothing pretends a configured
          // model ran. A deterministic-only consumer keeps receiving ordinary
          // mechanical REBASE items unchanged.
          if (candidate.semanticConflict != null) {
            // #1674 review blocker: capability + pool authorization is
            // necessary but NOT sufficient for a model-REQUIRED item. The
            // parent-classification gate (stored ESCALATED lane, or the
            // linked issue escalation-classified; UNKNOWN fails closed) voids
            // the authorization too — a frontier-owned parent must not reach
            // the local model worker through the mechanical REBASE
            // exemption's skip of lane exclusivity, and the item is deferred
            // rather than downgraded to the mechanical wall it cannot be
            // executed under. This read is a FAIL-FAST only; the authoritative
            // decision is re-made with a locking read inside the admission
            // transaction below, so a flip after this lookup cannot authorize
            // the model path. The authoritative read stays a model-authorized
            // poll's: an unauthorized poll defers exactly as before, and only
            // reads the parent to decide whether that deferral is the stalled
            // disposition named below (#1676 review).
            const modelAuthorized = rebaseModelOfferEligible(candidate, {
              capabilityGranted: negotiation.rebaseModelExecutorGranted,
              inModelPool: isRebaseModelLaneAgent(agentName),
            });
            const modelParentClass = modelAuthorized
              ? await rebaseModelParentClass(asPrFixQueueClient(prisma), candidate)
              : null;
            if (!modelAuthorized || modelParentClass !== "NOT_ESCALATED") {
              rebaseModelDeferredCount += 1;
              // A poll that merely lacks the grant or the pool slot leaves the
              // row reachable for another poller, and an UNKNOWN classification
              // may be a read failure that self-heals on the next poll. Only a
              // parent that voids the phase for EVERY poll — a verified frontier
              // classification, or a pruned row no locked read can verify — or
              // two pools with no worker in common leaves the row reachable for
              // NO poller, and no future report will route it onward. That is
              // the stalled disposition the idle reason names, and it must not
              // wait for a model-authorized poller to be the one observing it:
              // with a frontier parent a reachable pool and no model-capable
              // poller running would otherwise read as a plain deferral forever
              // (#1676 review).
              const voidForEveryPoll =
                modelParentClass === "ESCALATED" ||
                (!modelAuthorized &&
                  (await rebaseModelPhaseVoidedByParent(
                    asPrFixQueueClient(prisma),
                    await rebaseModelPhaseProbeIdentity(asPrFixQueueClient(prisma), candidate),
                  )));
              if (voidForEveryPoll || !rebaseModelWorkerReachable()) {
                modelPhaseStalledCount += 1;
              }
              console.info(
                !modelAuthorized
                  ? `[next-task-pr-fix] deferring model-required REBASE ${candidate.repo}#${candidate.pr}: this poll is not authorized for model-assisted rebase (${REBASE_MODEL_EXECUTOR_CAPABILITY}:${REBASE_MODEL_EXECUTOR_CAPABILITY_VERSION} not granted, or agent ${agentName} is not in the model worker pool DISPATCH_REBASE_MODEL_AGENTS, #1674)${voidForEveryPoll ? "; the linked parent voids this episode's model phase for every poll, so this is an OPERATOR hold and not a wait for another poller (#1676 review)" : ""}`
                  : `[next-task-pr-fix] deferring model-required REBASE ${candidate.repo}#${candidate.pr}: the model-capable path is gated on the authoritative parent classification — the linked parent is ${modelParentClass === "ESCALATED" ? "frontier-owned (ESCALATED)" : "of unverifiable classification (UNKNOWN, fail closed)"}; model-assisted rebase must not use the mechanical REBASE exception as a frontier bypass (#1674)`,
              );
              return null;
            }
          }
          try {
           const issued = await withRebaseLaneAdmission(asPrFixQueueClient(prisma), async (tx) => {
             if (await hasInFlightRebaseHandout(tx)) {
               console.info(`[next-task-pr-fix] deferring REBASE ${candidate.repo}#${candidate.pr}: another rebase hand-out is live (concurrency 1, #1327)`);
               return null;
             }
             // #1674 review (TOCTOU): the AUTHORITATIVE parent decision for
             // the model-capable path runs HERE, as a `SELECT ... FOR SHARE`
             // read whose lock is held until this issuance transaction
             // commits. The pre-admission read above is only a fail-fast: a
             // parent NORMAL→frontier flip that committed after it is visible
             // in this locked read, and a flip still in flight BLOCKS on the
             // share lock until the hand-out commits — the same two-ordering
             // guarantee the #1503 fence relies on. A model-required row that
             // no longer reads NOT_ESCALATED here is DEFERRED, never
             // downgraded to the mechanical wall it cannot be executed under.
             // The read is issued only for an offer that could actually ship the
             // model wall (#1676 review): a mechanical-only offer needs no
             // frontier decision, and a mechanical attempt never spends the
             // episode's single model authorization.
             const lockedParentClass = rebaseModelOfferEligible(candidate, {
               capabilityGranted: negotiation.rebaseModelExecutorGranted,
               inModelPool: isRebaseModelLaneAgent(agentName),
             })
               ? await rebaseModelParentClassLocked(tx, candidate)
               : null;
              if (candidate.semanticConflict != null && lockedParentClass !== "NOT_ESCALATED") {
                rebaseModelDeferredCount += 1;
                // The row already carries the model-required marker, so a verified
                // frontier parent here is the post-phase flip: the episode was
                // accepted for model repair while its parent verified
                // NOT_ESCALATED, and nothing else dispatches it or reports onward to
                // the ordinary fallback. A transient UNKNOWN (a failed locked read)
                // stays an ordinary deferral; a DEFINITIVELY ABSENT parent row
                // re-derives the same UNKNOWN every poll — FOR SHARE locks nothing
                // on a missing row — and only a sync recreating it or an operator
                // decision ends it, which is the same no-poll-can-clear-it state
                // the ESCALATED flip names, so it is the OPERATOR hold too (#1676).
                const parentRowAbsent =
                  lockedParentClass !== "ESCALATED" &&
                  (await linkedIssueRowAbsent(tx, candidate.repo, candidate.issue));
                if (lockedParentClass === "ESCALATED" || parentRowAbsent) {
                  modelPhaseStalledCount += 1;
                }
               console.info(
                 `[next-task-pr-fix] deferring model-required REBASE ${candidate.repo}#${candidate.pr}: the locked parent classification at issuance is ${
                   lockedParentClass === "ESCALATED"
                     ? "frontier-owned (ESCALATED)"
                     : parentRowAbsent
                       ? "unverifiable because the linked Issue row is absent (UNKNOWN, fail closed) — no poll can re-verify a pruned parent; a sync recreating the row or an operator decision ends the hold"
                       : "of unverifiable classification (UNKNOWN, fail closed)"
                 }; model-assisted rebase must not use the mechanical REBASE exception as a frontier bypass (#1674)`,
               );
               return null;
              }
             return await issueHandout(tx, lockedParentClass);
           });
           // #1491: the admission transaction has COMMITTED — record the
           // issuance outside it (best-effort, never fails the hand-out).
           if (issued) await flushIssuance();
           return issued;
         } catch (error) {
           // Fail CLOSED (#1327 review): the lane is concurrency 1, so a
           // hand-out issued without the advisory lock is a fan-out — two
           // `--force-with-lease` pushes on one branch. The admission can
           // fail (lock_timeout, aborted transaction, a client without a raw
           // surface), and there is deliberately no unlocked fallback: the
           // old preflight read left a check-then-write window where two
           // concurrent polls both saw an idle lane and both dispatched.
           // Defer the candidate instead — the next poll retries it, and
           // ordinary fix work (which never takes the lock) is unaffected.
           // The reason travels in the message so an operator can tell lock
           // contention ("lock timeout") from a database outage.
           const reason = error instanceof Error ? error.message : String(error);
           console.error(`next-task pr-fix rebase admission failed for ${candidate.repo}#${candidate.pr} (${reason}); deferring the REBASE hand-out (fail closed, concurrency 1)`);
           return null;
         }
        }
        // #1922: the SUCCESSOR evidence reconciliation, before a successor
        // attempt is granted. The row's recorded evidence is reconciled
        // against the LIVE forge state, and the attempt is issued on the
        // verified head: a stale baseline (the previous attempt's head) and a
        // missing finding (a review that arrived after the row was enqueued)
        // must not reach the next worker — the worker would repeat the
        // previous worker's work, and the FIXED publication guard would accept
        // a push that never happened.
        //
        // The gate runs OUTSIDE any issuance transaction (the repo forbids
        // network calls inside one — #1124) and AFTER the ownership (#1569)
        // and lane-exclusivity (#1503) refusals, which stay authoritative. It
        // does not apply to the REBASE lane: that work item is re-derived live
        // by its executor and its model-phase marker is head-scoped, so the
        // REBASE path above returns before this point.
        const reconciliation = await reconcileSuccessorEvidence(asPrFixQueueClient(prisma), {
          id: candidate.id,
          repo: candidate.repo,
          pr: candidate.pr,
          headSha: candidate.headSha ?? null,
          attemptHeadSha: candidate.attemptHeadSha ?? null,
          feedback: candidate.feedback,
          feedbackEvidenceKeys: candidate.feedbackEvidenceKeys,
          fixType: candidate.fixType ?? null,
          attemptType: candidate.attemptType ?? null,
          evidenceSequence: candidate.evidenceSequence ?? null,
        });
        successorReconciliation = reconciliation;
        if (reconciliation.outcome === "defer") {
          // Transient deferral: the row stays QUEUED, no dispatch stamp, no
          // hand-out, no attempt consumed and no generation bump. The next
          // poll retries, exactly like the CI-park, rebase-only-lane and
          // approved-advisory holds.
          console.info("[next-task-pr-fix]", {
            repoFullName: candidate.repo,
            pullRequestNumber: candidate.pr,
            generation: candidate.generation,
            phase: "QUEUED",
            reason: "successor-evidence-defer",
            detail: reconciliation.reason,
          });
          return null;
        }
        if (reconciliation.outcome === "dispose" && (candidate.agentHandouts ?? []).length === 0) {
          // Nothing remains to fix at the verified head: the row's work was
          // review feedback, the durable ledger proves review evidence
          // exists, every recorded finding is resolved and no review is
          // outstanding. The row is settled through the canonical settlement
          // writer as an ALREADY-ADDRESSED fix (#1121) — which bypasses the
          // #940 head-moved guard, because no push is expected here — and it
          // is never handed out. The actor tier stays the fail-closed worker
          // tier: this is a queue decision, not an operator override.
          //
          // A row with a LIVE hand-out is owned by that attempt: its own
          // settlement decides the outcome, so an issuance-time disposition
          // never settles an active attempt's row out from under it.
          const note = `Settled as already addressed: the successor evidence reconciliation found nothing outstanding at the verified head ${reconciliation.verifiedHeadSha ?? "unknown"} — every recorded review finding is resolved and no review is outstanding (#1922).`;
          let settlement: MarkPrFixResult;
          try {
            settlement = await markPrFixItem(asPrFixQueueClient(prisma), {
              repo: candidate.repo,
              pr: candidate.pr,
              status: "FIXED",
              alreadyAddressed: true,
              requireNoHandouts: true,
              expectedGeneration: candidate.generation,
              // #1922 review: pin the RECORDED head the reconciliation read from
              // the row — NOT the verified forge head. They are different facts:
              // the forge head is what the "nothing remains" decision was made
              // on, the recorded head is the row state that decision was made
              // against. Pinning the forge head made the write miss every time
              // the forge was ahead of the queue (sync had not caught up), and
              // the route logged FIXED anyway. The verified head stays in the
              // note; the ledger-sequence pin keeps the read→write gap closed,
              // so new evidence or a head move no-ops the settlement instead of
              // marking the row FIXED on a stale "nothing remains" decision.
              expectedHeadSha: candidate.headSha ?? null,
              expectedEvidenceSequence: reconciliation.evidenceSequence,
              // #1922 review: pin the queued feedback snapshot too. The ledger
              // sequence does not advance when ingestion appends feedback
              // without a ledger row (unreadable-thread inline comments), so
              // the sequence pin alone misses that change. Pinning the exact
              // feedback array the reconciliation read makes ANY feedback
              // change in the gap no-op the settlement — the next poll
              // re-reconciles against the new snapshot.
              expectedFeedback: candidate.feedback ?? [],
              note,
            });
          } catch (error) {
            // The row stays QUEUED and the next poll retries: an unsettled row
            // is recoverable, a wrongly settled one is not.
            console.error(
              `next-task pr-fix successor reconciliation settlement failed for ${candidate.repo}#${candidate.pr}:`,
              error,
            );
            return null;
          }
          // The settlement is a CONDITIONAL write: it can miss (a concurrent
          // hand-out, a head move, new evidence). A miss leaves the row QUEUED
          // — or requeues it as a fresh attempt — and never settles it. Report
          // the miss instead of logging a FIXED disposition that did not
          // happen: the next poll retries, and the operator sees the truth.
          if (!settlement.mutated || settlement.item?.status !== "FIXED") {
            console.info("[next-task-pr-fix]", {
              repoFullName: candidate.repo,
              pullRequestNumber: candidate.pr,
              generation: candidate.generation,
              phase: "QUEUED",
              reason: "successor-evidence-disposition-missed",
              detail: settlement.mutated
                ? `the settlement wrote ${settlement.item?.status ?? "an unknown status"} instead of FIXED`
                : `the settlement did not apply (${settlement.reason})`,
            });
            return null;
          }
          console.info("[next-task-pr-fix]", {
            repoFullName: candidate.repo,
            pullRequestNumber: candidate.pr,
            generation: candidate.generation,
            phase: "FIXED",
            reason: "successor-evidence-disposed",
            detail: reconciliation.reason,
          });
          return null;
        }
        // #1503 review: the non-REBASE hand-out runs inside the lane-exclusivity
        // fence — ONE transaction re-runs the gate and holds a locked read
        // (SELECT ... FOR SHARE) on the linked Issue row until the dispatch
        // stamp + hand-out append commit, so a parent NORMAL→frontier flip can
        // no longer slip a NORMAL issuance through the pre-transaction read
        // above: a flip commits either before the locked read (refused +
        // corrected there) or after the fence's commit (issuance was valid at
        // its commit). Any fence failure defers the candidate (fail closed,
        // next poll retries).
        // #1922 review: re-verify the forge head once more, immediately
        // before the issuance transaction. The reconciliation's final check
        // runs before its ledger read and before this call, so a push in
        // either gap still leaves the DB head pins matching (sync has not
        // moved the row) — rechecking here defers instead of issuing on a
        // pre-push baseline.
        if (
          successorReconciliation?.outcome === "issue" &&
          successorReconciliation.verifiedHeadSha &&
          (candidate.headSha || candidate.attemptHeadSha || (candidate.feedback?.length ?? 0) > 0)
        ) {
          let recheckedHeadSha: string | null = null;
          try {
            recheckedHeadSha = await fetchForgeHeadSha(candidate.repo, candidate.pr);
          } catch {
            recheckedHeadSha = null;
          }
          if (recheckedHeadSha !== successorReconciliation.verifiedHeadSha) return null;
        }
        // #1491: `flushIssuance` stays OUTSIDE the transaction — the durable
        // ledger row must not be inserted inside a possibly-aborted
        // transaction; it flushes via the module client after the commit.
        const issued = await withHandoutLaneExclusivityFence(
          asPrFixQueueClient(prisma),
          candidate,
          requestPrFixLane,
          (tx) => issueHandout(tx),
        );
        if (issued) await flushIssuance(); // #1491: best-effort, post-write.
        return issued;
      };

    // PR-fix items come first, but an item this agent already received at
    // its current generation is not dispatchable to it again (#1133): the
    // polling worker drops the re-hand (it already has a run for that work
    // identity), so re-handing only starves the lane behind it. Scan for
    // the first item that is both new to this agent and confirmable; a
    // skipped or contested candidate falls through to the next one, and
    // only a fully undispatchable PR-fix queue falls through to issue work.
    for (const candidate of prFixItems) {
      if (isEscalationDeferred(candidate.repo, candidate.issue)) continue;
      const task = await dispatchPrFixCandidate(candidate);
      if (task) return respond(task);
      // #1532: a candidate this poll could not hand out. In the rebase-only
      // scope every candidate is a rebase item, so the count says how many
      // eligible items the lane held without giving one out.
      if (rebaseOnly) rebaseDeferredCount += 1;
      // The item stays queue-owned: this agent already holds its work
      // identity, or the row was contested. Its issue must not be re-served
      // as implement work on the same PR (#1145).
      if (candidate.issue != null) deferredIssues.add(issueKey(candidate.repo, candidate.issue));
    }

    // #1532: rebase-only intake serves ONLY the mechanical rebase lane. It
    // never materializes linked-PR work (a rebase-only consumer consumes
    // already-queued REBASE items; it never creates work) and it never serves
    // implementation work — so the poll ends here, before the linked-PR
    // follow-up loop and before the ordinary issue pickup.
    if (rebaseOnly) {
      if (!isRebaseLaneAgent(agentName)) {
        return respond(createIdleTask(
          `Rebase-only intake refused: agent ${agentName} is not in the rebase worker pool (DISPATCH_REBASE_AGENTS or DISPATCH_REBASE_DUAL_ROLE_AGENTS)`,
          idleOptions,
        ));
      }
      // A deferred candidate is not "no work": the lane held an eligible item
      // and did not hand it out (the concurrency-1 gate, a CI park, a capacity
      // cooldown, a hand-out this agent already holds, or a model-required
      // item this poll is not authorized for). The count keeps that
      // distinction visible to the client and to the operator.
      const deferredNote = rebaseDeferredCount > 0
        ? `${rebaseDeferredCount} rebase candidate${rebaseDeferredCount === 1 ? "" : "s"} deferred`
        : null;
      const modelNote = modelHoldReason();
      const notes = [deferredNote, modelNote].filter(Boolean).join("; ");
      return respond(createIdleTask(
        `No rebase work available (rebase-only intake${notes ? `; ${notes}` : ""})`,
        idleOptions,
      ));
    }

    // Linked-PR follow-up is PR work, not implementation pickup, so it scans
    // fullQueue: the queue before grooming admission (#1065), lane holds, and
    // implementation-fallback routing (#1955) — those narrow what a poll may
    // hand out, never what discovery may see. The caller's PR-fix lane
    // (`requestPrFixLane`, derived above for the #1503 gate) decides here too
    // whether this poll may consume/materialize PR-fix work at all (#1046).
    const dispatchedLinkedPrs = new Set<string>();

    for (const followupItem of fullQueue) {
      const health = followupItem.linkedPrHealth;
      const repo = followupItem.repoFullName;
      const pr = health?.number;
      if (!pr || !repo) continue;
      if (isEscalationDeferred(repo, followupItem.number)) {
        deferredIssues.add(issueKey(repo, followupItem.number));
        continue;
      }

      // Queue rows own the PR identity in every state — including BLOCKED,
      // which `listQueuedPrFixItems` does not surface, so it never appears in
      // prFixItems above. This check deliberately does NOT depend on the cached
      // `needsFollowup` flag: that column is refreshed on a reconcile cadence
      // and can lag the row's creation, and a false value must not let the
      // issue through to implement pickup on a PR the queue is holding back.
      const existing = await prisma.prFixQueueItem.findUnique({
        where: { repo_pr: { repo: normalizeQueueRepo(repo), pr } },
      });
      if (existing) {
        deferredIssues.add(issueKey(repo, followupItem.number));
        excluded(repo, pr, existing.generation, existing.status);
        continue;
      }

      // No row: only follow-up health asks us to create one. A linked PR that
      // needs no follow-up leaves the issue as ordinary implement work. A
      // linked-only source starts at generation 1; honor that exclusion before
      // fetching GitHub state or materializing/stamping anything.
      if (!health?.needsFollowup) continue;
      if (excluded(repo, pr, 1, "linked")) {
        deferredIssues.add(issueKey(repo, followupItem.number));
        continue;
      }
      // From here the issue is queue-owned for the poll whatever happens next.
      deferredIssues.add(issueKey(repo, followupItem.number));
      const key = `${repo.toLowerCase()}#${pr}`;
      if (dispatchedLinkedPrs.has(key)) continue;
      dispatchedLinkedPrs.add(key);

      const labels = await fetchPullRequestLabels(repo, pr);
      if (labels === null || labels.some((label) => label.toLowerCase() === NEEDS_HUMAN_LABEL)) continue;

      // Lane for the materialized item (#1569, was the NORMAL-fallback gap):
      // the LINKED ISSUE's authoritative tri-state classification decides.
      // ESCALATED -> the exclusive escalation lane; NOT_ESCALATED -> NORMAL;
      // UNKNOWN (the classification read failed) -> DEFER materialization for
      // this poll rather than launder possibly-frontier work into the shared
      // NORMAL queue with a silent fallback. A claimable lane with no role
      // (e.g. a "cloud" lane) still has no PR-fix equivalent for the POLLER,
      // but that never drops the discovered work: the row materializes into
      // the lane its parent authorizes and the capable lane's poll picks it
      // up (#1046 consumption check below stays the gate for the consumer).
      const materializeClass = await linkedIssueEscalationClassified(
        asPrFixQueueClient(prisma),
        repo,
        followupItem.number,
      );
      if (materializeClass === "UNKNOWN") {
        console.info("[next-task-pr-fix] deferring linked-PR materialization with an UNVERIFIABLE parent classification (#1569)", {
          repoFullName: repo,
          issueNumber: followupItem.number,
          pullRequestNumber: pr,
        });
        continue;
      }
      // Preserve PR-fix lane exclusivity: derive the PR-fix lane from the
      // stored/configured issue lane, never an availability fallback (#1955).
      const configuredIssueLane = followupItem.configuredLane ?? followupItem.lane;
      const queueLane =
        materializeClass === "ESCALATED"
          ? "ESCALATED"
          : prFixLaneForRequest(configuredIssueLane) ?? "NORMAL";
      const reasons = [...new Set(
        (health.followupReasons.length > 0 ? health.followupReasons : ["Linked PR needs follow-up"])
          .filter((reason): reason is string => Boolean(reason)),
      )];
      // #1327: a conflicted linked PR enters the mechanical rebase lane
      // instead of the ordinary code-fix lane — a code attempt cannot rebase
      // a merge conflict away. The contract is the item's feedback, stored
      // exactly as the PR-followup ingestion path stores it (one string in the
      // feedback array).
      const mergeState = (health.mergeState ?? "").trim();
      const isConflicted =
        CONFLICTING_STATUSES.has(mergeState.toLowerCase()) ||
        health.followupReasons.some((reason) => reason === "merge_conflict");
      const rebase = isConflicted ? rebaseWorkItem(mergeState || "dirty") : null;
      // Materialization is best-effort per candidate: a transient DB failure
      // must not 500 the poll (and with it the whole lane), so log and move on
      // to the next candidate.
      let materialized: Awaited<ReturnType<typeof createLinkedPrFixItem>>;
      try {
        // #1638: this path MINTS a fresh QUEUED row and can hand it to the
        // polling agent in the same request, so the sync-time fork drain
        // cannot be its gate — materialization must refuse at creation. A
        // fork PR's head branch is unreachable by the fix worker (which
        // operates on the base repo), and an unverifiable head repo is
        // refused too (fail closed): the candidate is simply not
        // materialized this poll; nothing is enqueued and nothing handed out.
        const headRepo = await fetchPullRequestHeadRepo(repo, pr);
        if (!isHeadRepoOfBaseRepo(headRepo, repo)) {
          console.info(
            `[next-task] refusing linked-PR materialization for ${repo}#${pr}: head repository unverifiable or not the base repo (#1638)`,
          );
          continue;
        }
        // Capture the head the follow-up attempt starts from (#1074), so the
        // #940 no-progress guard can refuse a FIXED tombstone for a worker that
        // pushed nothing — the same protection queue-enqueued rows get.
        const headSha = await fetchPullRequestHeadSha(repo, pr);
        materialized = await createLinkedPrFixItem(asPrFixQueueClient(prisma), {
          repo,
          pr,
          issue: followupItem.number,
          lane: queueLane,
          type: rebase ? "REBASE" : null,
          reason: rebase ? rebase.reason : reasons[0],
          feedback: rebase ? [rebase.feedback] : reasons,
          evidenceKey: `linked-health:${followupItem.number}:${health.checkedAt ?? "unknown"}`,
          url: health.url,
          title: `Follow up linked PR for ${repo}#${followupItem.number}`,
          headSha,
        });
      } catch (error) {
        console.error(`next-task linked-PR materialization failed for ${repo}#${pr}:`, error);
        continue;
      }

      // A concurrent enqueue wins ownership without mutation. It appears in
      // the queue snapshot next poll; do not manufacture a second token here.
      if (!materialized.created || materialized.item?.status !== "QUEUED") continue;

      // A lane without a PR-fix equivalent must not consume PR-fix work
      // (#1046). The row is materialized above so a capable lane picks it up
      // next poll; this caller keeps to its own issue work.
      if (requestPrFixLane === null) continue;
      const linkedContext = {
        // #1327: a REBASE item's reasons ARE the contract wall — the health
        // reasons are appended to it, never substituted for it.
        reasons: rebase ? [...new Set([rebase.reason, rebase.feedback, ...reasons])] : reasons,
        issueTitle: followupItem.title,
        issueUrl: followupItem.url,
      };
      const candidate = {
        id: materialized.item.id,
        repo,
        pr,
        lane: materialized.item.lane,
        url: materialized.item.url,
        issue: materialized.item.issue,
        generation: materialized.item.generation,
        reason: materialized.item.reason,
        feedback: materialized.item.feedback ?? [],
        agentHandouts: materialized.item.agentHandouts ?? [],
        // #495: the CI park deferral state of the materialized row — an active
        // deferral suppresses the hand-out for every polling agent.
        ciParkState: materialized.item.ciParkState ?? null,
        // The materialized row's own type (#1327): a conflicted linked PR
        // enters the mechanical rebase lane (REBASE); every other linked-PR
        // materialization stays the ordinary fix lane (OTHER).
        fixType: materialized.item.type ?? "OTHER",
        // #1922 review: the materialized row's OWN head fields. The
        // materialization persisted the head it read from the forge into both
        // `headSha` and `attemptHeadSha`; a candidate that omits them makes the
        // issuance pin demand NULL heads and misses the freshly created row,
        // dropping this same-poll hand-out. The pin must describe the row the
        // write targets.
        headSha: materialized.item.headSha ?? null,
        attemptHeadSha: materialized.item.attemptHeadSha ?? null,
        // #1569: the ownership pair createLinkedPrFixItem resolved at
        // creation rides the candidate so the ownership gate (and a granted
        // poll's evidence) sees the row's own recorded values.
        claimant: materialized.item.claimant ?? null,
        claimantSource: materialized.item.claimantSource ?? null,
        author: materialized.item.author ?? null,
      };
      if (isEscalationDeferred(candidate.repo, candidate.issue)) continue;
      const task = await dispatchPrFixCandidate(candidate);
      if (task) {
        if (task.issue) {
          task.issue.title = linkedContext.issueTitle ?? followupItem.title;
          task.issue.url = linkedContext.issueUrl ?? followupItem.url;
        }
        // #1922 review: merge, don't replace — the task reasons from
        // dispatchPrFixCandidate already carry the row's stored reasons plus
        // any findings the successor reconciliation added from live reviews.
        // Replacing them with the cached linked-health reasons would drop
        // those reconciliation additions.
        if (linkedContext.reasons?.length) {
          task.reasons = [...new Set([...(task.reasons ?? []), ...linkedContext.reasons])];
        }
        return respond(task);
      }
    }

    // Ordinary issue pickup skips every issue whose linked PR the queue owns
    // for this poll (#1145), so the lane drains to the next independent issue
    // instead of re-serving the deferred one.
    const isDeferred = (item: { repoFullName?: string | null; number: number }) =>
      deferredIssues.has(issueKey(item.repoFullName, item.number));
    const first = rankedQueue.find((item) => !isDeferred(item) && !skipIssueForCapacity(item.repoFullName, item.number));
    if (first) {
      if (admissionMode === "audit" && first.admission && !first.admission.admitted) {
        console.warn(
          `[queue-admission] audit: ${agentName} handed ${first.repoFullName ?? ""}#${first.number}, which enforce mode would withhold: ${first.admission.summary}`,
        );
      }
      const laneRouting = first.laneRouting ?? undefined;
      const laneChanged = Boolean(
        laneRouting &&
          (laneRouting.effectiveLane !== laneRouting.configuredLane ||
            laneRouting.state !== "available" ||
            laneRouting.held),
      );
      const task = createImplementTask({
        agentName,
        lane: first.lane ?? undefined,
        ...(laneChanged
          ? {
              configuredLane:
                first.configuredLane ?? laneRouting?.configuredLane ?? first.lane ?? undefined,
              laneRouting,
            }
          : {}),
        issue: {
          repoFullName: first.repoFullName ?? "",
          number: first.number,
          title: first.title,
          url: first.url,
        },
        intake: intakeAck,
        escalation: first.escalation,
      });
      return respond(task);
    }

    // No dispatchable issue left: report why, so an operator can tell a
    // queue-owned deferral apart from a grooming-admission hold.
    const deferredCount = rankedQueue.filter(isDeferred).length;
    const deferredNote =
      deferredCount > 0
        ? `${deferredCount} ready issue${deferredCount === 1 ? "" : "s"} deferred: linked PR follow-up is owned by the PR-fix queue`
        : null;

    const excludedNote = skipped.size > 0
      ? `${skipped.size} PR-fix generations skipped by client exclusion` : null;

    // #1256: surface capacity suppression separately from queue ownership,
    // so an operator can tell "everything left is cooled for this capacity"
    // from an empty lane.
    const capacityDeferredCount =
      prFixItems.filter((candidate) => skipPrForCapacity(candidate.repo, candidate.pr)).length +
      rankedQueue.filter((item) => !isDeferred(item) && skipIssueForCapacity(item.repoFullName, item.number)).length;
    const capacityNote = capacityDeferredCount > 0
      ? `${capacityDeferredCount} item${capacityDeferredCount === 1 ? "" : "s"} cooled for ${requestedCapacity ?? "any capacity (undeclared request)"} by a capacity handoff`
      : null;

    // #1532: a REBASE candidate this client could not take because it never
    // declared the `rebase-executor:1` capability. The note keeps the "the
    // rebase lane stopped dispatching" case visible to the operator: the pool
    // names the agent, but the client must also prove that it can execute the
    // work, and a client that never learned the contract leaves the lane idle
    // without any other trace.
    const rebaseNote = rebaseCapabilityDeferredCount > 0
      ? `${rebaseCapabilityDeferredCount} rebase candidate${rebaseCapabilityDeferredCount === 1 ? "" : "s"} deferred: this client did not declare the ${REBASE_EXECUTOR_CAPABILITY}:${REBASE_EXECUTOR_CAPABILITY_VERSION} capability`
      : null;
    // #1674: model-required REBASE items (rows carrying a bounded
    // semantic-conflict context) held back from a poll that is not authorized
    // for model-assisted rebase. The item stays QUEUED for an authorized
    // poll; the note keeps the hold visible instead of pretending the
    // candidate did not exist.
    const rebaseModelNote = modelHoldReason();

    if (withheldQueue.length > 0) {
      // #1506/#1562: tell a grooming-admission hold apart from a park — an
      // operator un-parks a concluded or blocked-parked issue differently
      // than they re-groom a stale one. Attribution order matters: an item
      // withheld by admission carries park marks too, and it is listed on the
      // admission side (a parked item is never double-listed). Between the
      // park kinds, a no-PR conclusion mark wins the attribution; an item
      // carrying neither mark on the park side is a repeated blocked-settlement
      // park (#1562).
      const plural = (n: number) => (n === 1 ? "" : "s");
      const admissionCount = withheldQueue.filter((item) => item.admission?.admitted === false).length;
      const laneHeldItems = withheldQueue.filter((item) => item.laneRouting?.held === true);
      const nonAdmission = withheldQueue.filter(
        (item) => item.admission?.admitted !== false && item.laneRouting?.held !== true,
      );
      const conclusionCount = nonAdmission.filter((item) => item.noPrConclusion).length;
      const blockedCount = nonAdmission.length - conclusionCount;
      const laneHoldReasons = [...new Set(
        laneHeldItems
          .map((item) => item.laneRouting?.reason)
          .filter((reason): reason is string => Boolean(reason)),
      )];
      const laneHeldNote = laneHeldItems.length > 0
        ? `${laneHeldItems.length} issue${plural(laneHeldItems.length)} held by lane availability${
            laneHoldReasons.length > 0 ? `: ${laneHoldReasons.slice(0, 3).join("; ")}` : ""
          }${laneHoldReasons.length > 3 ? `; and ${laneHoldReasons.length - 3} more` : ""}`
        : null;
      const withheldNote = [
        admissionCount > 0 ? `${admissionCount} ready issue${plural(admissionCount)} withheld by grooming admission` : null,
        conclusionCount > 0 ? `${conclusionCount} issue${plural(conclusionCount)} parked by a terminal no-PR conclusion` : null,
        blockedCount > 0 ? `${blockedCount} issue${plural(blockedCount)} parked by repeated blocked settlements` : null,
        laneHeldNote,
      ]
        .filter(Boolean)
        .join(" and ");
      return respond(
        createIdleTask(`No work available (${[withheldNote, deferredNote, excludedNote, capacityNote, rebaseNote, rebaseModelNote, escalationNote, escalationDeferralNote].filter(Boolean).join("; ")})`, idleOptions),
      );
    }

    if (deferredNote || excludedNote || capacityNote || rebaseNote || rebaseModelNote || escalationNote || escalationDeferralNote) {
      return respond(createIdleTask(`No work available (${[deferredNote, excludedNote, capacityNote, rebaseNote, rebaseModelNote, escalationNote, escalationDeferralNote].filter(Boolean).join("; ")})`, idleOptions));
    }

    if (deferredNote || excludedNote || capacityNote) {
      return respond(createIdleTask(`No work available (${[deferredNote, excludedNote, capacityNote, escalationNote, escalationDeferralNote].filter(Boolean).join("; ")})`, idleOptions));
    }

    return respond(createIdleTask("No work available", idleOptions));
  } catch (error) {
    return handleApiError("fetch next task", error);
  }
}
