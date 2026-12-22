import { AGENT_PREFIX } from "@/types";
import { getLiveIssueLabels } from "@/lib/claim-gate";
import { addIssueLabel, removeIssueLabel } from "@/lib/github";
import { releaseAgentWorkByRecordedIds, releaseLeaseByRecordedClaim } from "@/lib/lease";
import { recordLifecycleEvent } from "@/lib/issue-lifecycle";
import { assertValidLaneForWrite } from "@/lib/lane-config";
import { fencedWriteTimeoutForCalls, withIssueMutationGuard } from "@/lib/issue-mutation-guard";
import {
  ESCALATION_HANDOFF_APPLIED,
  ESCALATION_HANDOFF_PENDING,
  ESCALATION_HANDOFF_REVOKED,
  appendEscalationReportReceipt,
  escalationBriefDigest,
  escalationReportReceipt,
  markEscalationHandoffApplied,
  markEscalationHandoffRevoked,
  readEscalationHandoff,
  recordEscalationHandoffProgress,
  recordEscalationIncomingAddAttempt,
  recordEscalationRemovalAttempt,
  writeEscalationHandoff,
  type EscalationHandoffClient,
} from "@/lib/escalation-handoff";
import type { EscalationBrief } from "@/lib/escalation-outcome";
import type { EscalationTargetConfig } from "@/lib/escalation-target";

/**
 * #1917: the escalation lane transfer.
 *
 * An `escalated` report moves the ISSUE to the escalation identity: the
 * outgoing claimant's label comes off, the incoming one goes on, the item
 * lands on the configured lane, and the durable `escalated` lifecycle event
 * records the question. It is a TRANSFER, not a failed attempt: no PR-fix
 * generation advances, no `fixAttempts` is spent, and the issue is not parked
 * for a human.
 *
 * Every step fails closed. An unreadable live label set, a failed GitHub
 * label write, or an unknown lane leaves the local mirror untouched — a
 * half-applied transfer would hand the item to nobody.
 */

/**
 * The write surface the transfer needs. The argument types are deliberately
 * loose (`any`), the same way the other hand-rolled client interfaces in this
 * codebase accept Prisma's generic method signatures.
 */
export interface EscalationTransferClient {
  issue: {
    findUnique: (args: any) => Promise<any>;
    update: (args: any) => Promise<unknown>;
  };
  issueLane: {
    create: (args: any) => Promise<unknown>;
  };
  issueLifecycleEvent: {
    create: (args: any) => Promise<unknown>;
    upsert: (args: any) => Promise<unknown>;
  };
  escalationHandoff: EscalationHandoffClient["escalationHandoff"];
  lease: {
    findMany: (args: any) => Promise<any[]>;
  };
  agentWork: {
    findMany: (args: any) => Promise<any[]>;
  };
  /**
   * #1918 review: the report's dedupe row. OPTIONAL — a client that does not
   * carry the model keeps working, and the report route persists the
   * completion on its own afterwards.
   */
  agentReportDedupe?: {
    findUnique: (args: any) => Promise<any>;
    updateMany: (args: any) => Promise<any>;
  };
  $transaction: <T>(fn: (tx: any) => Promise<T>) => Promise<T>;
}

export interface EscalationTransferInput {
  prisma: EscalationTransferClient;
  issueId: string;
  repoFullName: string;
  issueNumber: number;
  /** The reporting agent (the outgoing claimant). */
  sourceAgentName: string;
  /**
   * The CURRENT operator mapping for the reported target. OPTIONAL (#1918
   * review): an exact retry may arrive after the operator removed the target
   * or made its lane non-claimable, and the recovery it exists to finish is
   * authorized by the hand-off row, not by today's configuration. A resume
   * never reads it; a path that would START a new transfer without it refuses
   * with the non-terminal `target-unavailable`, so a restored configuration
   * lets a later retry through.
   */
  target?: EscalationTargetConfig;
  brief: EscalationBrief;
  /**
   * #1917 review: finish an INCOMPLETE transfer instead of starting a new
   * one. A retried report (the same idempotency key) carries this flag: the
   * original report owns the side effect, but a transfer that died half-way
   * must be completable — otherwise the idempotency key strands the item
   * with the outgoing label already gone.
   */
  resumeOnly?: boolean;
  /**
   * #1918 review: the REPORT epoch — the idempotency key of the report this
   * transfer belongs to. An already-applied hand-off replays only to the
   * report that produced it; a FRESH escalation of the same brief (another
   * key) is a new transfer, not a replay.
   */
  reportKey?: string | null;
}

export interface EscalationTransferResult {
  applied: boolean;
  /** Present when `applied` is false. */
  reason?: string;
  lane?: string;
  identity?: string;
  /** The outgoing claimant, or null when the issue carried no `agent/*` label. */
  outgoingAgent?: string | null;
  /** True when this call continued an existing hand-off instead of starting one. */
  resumed?: boolean;
}

/**
 * A result that must never re-execute for the same report key: an applied
 * transfer, the TERMINAL revocation an operator's assignment change produced,
 * or the TERMINAL supersession a newer report's replacement produced. Every
 * other non-applied reason is retryable — the next attempt re-derives it — so
 * only these are stored with the dedupe claim as the report's durable answer
 * (#1918 review).
 */
export function isTerminalEscalationTransferResult(
  result: EscalationTransferResult | undefined,
): result is EscalationTransferResult {
  return (
    result !== undefined &&
    (result.applied === true ||
      result.reason === "assignment-revoked" ||
      result.reason === "superseded")
  );
}

/** The AgentWork states that count as a live claim. */
const LIVE_AGENT_WORK_STATES = ["CLAIMED", "IN_PROGRESS", "BLOCKED"];

/**
 * The report's OWN durable answer, read from its dedupe row (#1918 review).
 *
 * The report route reads that row BEFORE it calls the transfer, and a newer
 * same-identity escalation can supersede this report in between: the newer
 * report retires this report's key with the terminal `superseded`, and the
 * older duplicate — whose route read a null result — would then find the
 * newer APPLIED row (a different report epoch, so no replay) and start a
 * FRESH transfer with its stale brief. The transfer therefore re-reads the
 * row UNDER the issue guard, where the superseding transfer has already
 * committed.
 *
 * A read failure is not fatal: the hand-off row's own state still fences the
 * transfer, and a database that cannot answer this read cannot commit the
 * transfer either.
 */
async function readStoredEscalationTransferResult(
  prisma: EscalationTransferClient,
  agentName: string,
  reportKey: string,
): Promise<EscalationTransferResult | null> {
  if (!prisma.agentReportDedupe?.findUnique) return null;
  try {
    const row = await prisma.agentReportDedupe.findUnique({
      where: { agentName_idempotencyKey: { agentName, idempotencyKey: reportKey } },
      select: { escalationTransfer: true },
    });
    const stored = (row?.escalationTransfer ?? null) as EscalationTransferResult | null;
    if (!stored || typeof stored !== "object") return null;
    return stored;
  } catch (error) {
    console.warn(
      `[escalation-transfer] could not re-read the stored transfer result for ${agentName}/${reportKey}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return null;
  }
}

/**
 * The agent that holds a LIVE claim on the issue besides the reporting one.
 *
 * A transfer releases the outgoing claimant's claim so the new owner can take
 * the item. It must never release ANOTHER agent's claim: that agent's
 * assignment is not the reporting worker's to give up, and a live lease keeps
 * the item out of every other agent's queue, so releasing it would strand the
 * item for everybody.
 *
 * The DESTINATION's own claim is not a foreign claim when the retry is
 * finalizing THIS transfer: the destination is the agent the item is handed
 * TO, so it may already hold the claim when the forge writes landed and the
 * transfer's final local transaction did not.
 */
async function findForeignLiveClaim(
  prisma: EscalationTransferClient,
  issueId: string,
  sourceAgentName: string,
  alsoIgnoreAgentName?: string | null,
): Promise<string | null> {
  const ignored = alsoIgnoreAgentName
    ? [sourceAgentName, alsoIgnoreAgentName]
    : [sourceAgentName];
  const leases = await prisma.lease.findMany({
    where: { issueId, agentName: { notIn: ignored }, expiredAt: { gt: new Date() } },
    select: { agentName: true },
  });
  if (leases.length > 0) return leases[0].agentName as string;
  const work = await prisma.agentWork.findMany({
    where: {
      issueId,
      agentName: { notIn: ignored },
      state: { in: LIVE_AGENT_WORK_STATES },
    },
    select: { agentName: true },
  });
  if (work.length > 0) return work[0].agentName as string;
  return null;
}

/**
 * Apply one escalation transfer.
 *
 * The order matters: the live labels are read BEFORE any write (the cache can
 * lag GitHub), the durable hand-off row is written BEFORE the forge writes (a
 * transfer that dies half-way must leave a record a retry can finish), the
 * destination's label is ADDED BEFORE the source's is removed (so no crash
 * window leaves the item with no `agent/*` label, and the source label is the
 * one epoch the resume's revoke fence reads), the GitHub writes come before
 * the local mirror (the mirror must never claim a label the forge does not
 * carry), and the local mirror and its evidence row commit together.
 *
 * The whole thing — including the replay/resume classification of the
 * hand-off row — runs under the per-issue mutation guard, so a claim cannot
 * interleave with the hand-off and no request acts on a hand-off snapshot
 * another request has already superseded: the claim route's guard is the same
 * anchor, and the two writers exclude each other while either is in flight.
 */
export async function applyEscalationTransfer(
  input: EscalationTransferInput,
): Promise<EscalationTransferResult> {
  const { prisma, issueId, repoFullName, issueNumber, sourceAgentName, target, brief } = input;
  const resumeOnly = input.resumeOnly === true;

  const issue = await prisma.issue.findUnique({ where: { id: issueId } });
  if (!issue) {
    return { applied: false, reason: "issue-not-tracked" };
  }
  if (issue.state !== "open") {
    return { applied: false, reason: "issue-not-open" };
  }

  const reportKey =
    typeof input.reportKey === "string" && input.reportKey.length > 0 ? input.reportKey : null;
  const digest = escalationBriefDigest(brief, sourceAgentName);
  const reportReceipt =
    reportKey === null ? null : escalationReportReceipt(sourceAgentName, reportKey);

  const guarded = await withIssueMutationGuard(
    { issueId, operation: "escalation-transfer", agentName: sourceAgentName },
    async (_tx, context) => {
      // #1918 review: the report's OWN terminal result is re-read UNDER the
      // guard, before anything else. The report route read it before it
      // called the transfer, and a NEWER same-identity escalation can
      // supersede this report in between: the newer report retires this
      // report's key with the terminal `superseded`, and this duplicate —
      // whose route read a null result — would otherwise find the newer
      // APPLIED row (a different report epoch, so no replay), still see its
      // own live agent label, and replace the newer hand-off with the stale
      // brief. The recheck closes that window: the superseding transfer
      // committed under this same guard.
      if (reportKey !== null) {
        const stored = await readStoredEscalationTransferResult(
          prisma,
          sourceAgentName,
          reportKey,
        );
        if (stored !== null && isTerminalEscalationTransferResult(stored)) {
          return {
            complete: true,
            value: { ...stored, resumed: true } as EscalationTransferResult,
          };
        }
      }

      // #1918 review: the hand-off is read and CLASSIFIED under the guard. A
      // pre-guard snapshot goes stale the moment another request completes
      // this hand-off, and acting on it would re-emit the escalation event
      // and re-open a consumption mark the destination has already spent.
      const existing = await readEscalationHandoff(prisma, issueId);
      const sameEscalation =
        existing !== null &&
        existing.briefDigest === digest &&
        existing.sourceAgentName === sourceAgentName;

      // #1918 review: completion is recorded PER REPORT, not only on the
      // current row. A report whose transfer went APPLIED left its receipt on
      // the row, and the receipt survives a newer escalation's replacement.
      // Without it, a completed report's retry would be indistinguishable
      // from a report whose durable write never landed — and once the issue
      // returned to the original worker, the retry would re-run the transfer
      // with its stale brief and spend the newer claim on the old escalation.
      const carriedReceipts = appendEscalationReportReceipt(
        existing?.completedReportReceipts,
        null,
      );
      if (reportReceipt !== null && carriedReceipts.includes(reportReceipt)) {
        return {
          complete: true,
          value: {
            applied: true,
            // The row may since have been replaced: the replay names the
            // CURRENT escalation state, and the caller only needs the applied
            // verdict — this report's work is already durably done.
            lane: existing!.lane,
            identity: existing!.identity,
            outgoingAgent: sourceAgentName,
            resumed: true,
          } as EscalationTransferResult,
        };
      }

      // #1918 review: replay is scoped to the REPORT epoch, not to the brief
      // text. The same brief re-escalated under a fresh key (the operator
      // gave the item back to the original worker and the worker escalated
      // the same unresolved question again) is a NEW transfer, not a replay.
      if (
        existing !== null &&
        existing.state === ESCALATION_HANDOFF_APPLIED &&
        reportKey !== null &&
        existing.reportKey === reportKey &&
        sameEscalation
      ) {
        // This exact report already transferred the item. Nothing to write —
        // and nothing to write AGAIN, which is what an idempotent replay
        // must not do.
        return {
          complete: true,
          value: {
            applied: true,
            lane: existing.lane,
            identity: existing.identity,
            outgoingAgent: existing.sourceAgentName,
            resumed: true,
          } as EscalationTransferResult,
        };
      }

      // #1918 review: a REVOKED row is a TERMINAL result for its report
      // epoch. The revocation was already decided and recorded; a retry of
      // the same key replays it instead of falling through to a fresh
      // ownership proof — which the row being "neither pending nor applied"
      // would otherwise allow — and transferring the issue again once the
      // operator handed it back to the source. A FRESH report carries a
      // different key, so it still starts a new transfer over the row.
      if (
        existing !== null &&
        existing.state === ESCALATION_HANDOFF_REVOKED &&
        reportKey !== null &&
        existing.reportKey === reportKey &&
        // #1918 review: a report epoch is (agent, key) — keys are unique only
        // PER AGENT. Another agent that later owns the issue and escalates
        // with the same key text must run its own ownership proof, not replay
        // this agent's revocation.
        existing.sourceAgentName === sourceAgentName
      ) {
        return {
          complete: true,
          value: {
            applied: false,
            reason: "assignment-revoked",
            resumed: true,
          } as EscalationTransferResult,
        };
      }

      // Only an INCOMPLETE row resumes, and only for its OWN report epoch:
      // the proof skip below is justified by the ownership proof the report
      // that WROTE this row already passed. An older report's duplicate must
      // not resume — and must not overwrite the key of — a newer report's
      // pending hand-off, and an APPLIED row never resumes.
      const resumingIncomplete =
        existing !== null &&
        existing.state === ESCALATION_HANDOFF_PENDING &&
        sameEscalation &&
        (existing.reportKey ?? null) === reportKey;

      if (
        resumeOnly &&
        existing !== null &&
        existing.state === ESCALATION_HANDOFF_PENDING &&
        !resumingIncomplete
      ) {
        // A retried report never resumes — or overwrites the epoch of —
        // another report's IN-FLIGHT hand-off.
        return {
          complete: true,
          value: { applied: false, reason: "no-pending-transfer" } as EscalationTransferResult,
        };
      }
      // #1918 review: a retry that never reached its OWN durable write (the
      // issue was busy, possibly behind an earlier report's applied row) runs
      // the full transfer instead of being refused forever; the live-ownership
      // proof — which no resume skips — gates the spent row's replacement.

      // #1918 review: the lane and the destination a RESUME writes come from
      // the ROW, never from the CURRENT mapping: the row's lane was validated
      // when it was written, and the operator may have remapped or even
      // removed the target between the write and the retry. The row is the
      // durable record of the authorization the forge already carries —
      // resuming against a remapped identity would read the new identity's
      // missing label as a revoke and re-home the item to an identity the
      // escalation never named. A path that would START a new transfer needs
      // the current configuration: without it the escalation was never
      // authorized here, so it refuses with the non-terminal
      // `target-unavailable` before any durable or forge write.
      let lane: string;
      let effectiveTarget: { target: string; identity: string };
      if (resumingIncomplete && existing !== null) {
        lane = existing.lane;
        effectiveTarget = { target: existing.target, identity: existing.identity };
      } else if (target) {
        try {
          const resolved = assertValidLaneForWrite(target.lane);
          if (typeof resolved !== "string") {
            throw new Error(`lane "${target.lane}" did not resolve`);
          }
          lane = resolved;
        } catch {
          return {
            complete: true,
            value: { applied: false, reason: "lane-not-configured" } as EscalationTransferResult,
          };
        }
        effectiveTarget = { target: target.target, identity: target.identity };
      } else {
        return {
          complete: true,
          value: { applied: false, reason: "target-unavailable" } as EscalationTransferResult,
        };
      }

      let liveLabels: string[];
      try {
        liveLabels = await getLiveIssueLabels(repoFullName, issueNumber);
      } catch {
        return {
          complete: true,
          value: { applied: false, reason: "live-labels-unavailable" } as EscalationTransferResult,
        };
      }

      const incomingLabel = `${AGENT_PREFIX}${effectiveTarget.identity}`;
      const sourceLabel = `${AGENT_PREFIX}${sourceAgentName}`;
      const agentLabels = liveLabels.filter((label) => label.startsWith(AGENT_PREFIX));

      // The reporting worker must OWN the issue: the live `agent/<name>`
      // label is the forge's own record of the claim, and the local cache can
      // lag it. Without this proof a worker could replace ANOTHER worker's
      // assignment and release that worker's claim records. Only resuming an
      // INCOMPLETE transfer skips the proof — its row already shows the
      // transfer owned the label, which a retry may have already removed,
      // and the epoch fence below keeps that skip from surviving a revoke.
      if (!resumingIncomplete && !liveLabels.includes(sourceLabel)) {
        return {
          complete: true,
          value: { applied: false, reason: "not-assigned" } as EscalationTransferResult,
        };
      }

      // #1918 review: the resume is fenced to the assignment epoch that
      // authorized it. The row records what landed on the forge, so the
      // resume can tell "my write is still missing" from "the assignment
      // changed after my write landed": the destination label the transfer
      // installed must still be live, and the source label may only be live
      // while the row still owes its removal. An operator unassign or
      // re-assignment ends the hand-off — reinstalling the destination label
      // over the operator's decision would overwrite it.
      if (resumingIncomplete) {
        const pendingRemovals = existing?.pendingRemovals ?? [];
        const attemptedRemovals = existing?.removalsAttempted ?? [];
        const sourceLive = liveLabels.includes(sourceLabel);
        const incomingLive = liveLabels.includes(incomingLabel);
        // #1918 review: an operator may map a target onto the REPORTING
        // identity — the item moves lanes but keeps its owner. Then the
        // source label IS the destination label, its removal was never owed,
        // and its liveness is the expected state, not a re-grant: the second
        // arm below would terminally revoke an unchanged assignment instead
        // of letting the retry finish the lane move. The first arm still
        // catches an operator removing the shared label, and a third agent's
        // label still reads as an ownership conflict.
        const sharedLabel = incomingLabel === sourceLabel;
        const revoked =
          // The destination label the transfer installed is gone: somebody
          // revoked the assignment after our write landed.
          (existing?.incomingApplied === true && !incomingLive) ||
          // The source label is live again while the row does not owe its
          // removal: somebody re-granted it after our removal landed.
          (!sharedLabel && sourceLive && !pendingRemovals.includes(sourceLabel)) ||
          // The source label is gone while the row STILL owes its removal and
          // NO removal was ever attempted: somebody ELSE removed it — an
          // operator revoked the assignment, and re-homing the item would
          // overwrite it. An ATTEMPTED removal is the transfer's OWN work: a
          // crash can lose the progress write after the removal landed, and
          // the resume completes it instead of stranding the item.
          // #1918 review: this arm is also what catches a revoke of an
          // unfinished DESTINATION add. The add lands before any removal, so a
          // row whose add is attempted-but-unconfirmed still owes the source
          // label's removal: while the source label is live, that add is this
          // transfer's own unfinished work and the retry re-runs it; the item
          // is never left with no owner. Once the source label is gone without
          // our attempt, the operator removed it. (If the destination's label
          // IS live, the item already sits with the escalation identity, so
          // the resume stays allowed — its plan derives no forge write.)
          (!sourceLive &&
            pendingRemovals.includes(sourceLabel) &&
            !incomingLive &&
            !attemptedRemovals.includes(sourceLabel));
        if (revoked) {
          // #1918 review: stop delivering a brief the operator has taken away.
          // The row landed the destination's label, so it reads DELIVERABLE;
          // leaving it so would keep handing the former destination an
          // actionable brief for an issue the operator reassigned. Marking it
          // revoked clears the deliverability flag the queue and the
          // consumption mark both require.
          await markEscalationHandoffRevoked(prisma, existing!.id);
          return {
            complete: true,
            value: { applied: false, reason: "assignment-revoked" } as EscalationTransferResult,
          };
        }
      }

      // The transfer may only ever touch the reporting worker's own label
      // and the destination's. A third agent's label means the item changed
      // hands after this escalation was authorized: taking it would steal a
      // live assignment.
      const foreignLabels = agentLabels.filter(
        (label) => label !== sourceLabel && label !== incomingLabel,
      );
      if (foreignLabels.length > 0) {
        return {
          complete: true,
          value: { applied: false, reason: "ownership-conflict" } as EscalationTransferResult,
        };
      }

      // No other agent may hold a live claim on the item: the transfer
      // releases the outgoing claimant's claim so the destination can take
      // the item, and it must never release somebody else's.
      // #1918 review: the DESTINATION's own claim does not block the retry
      // that finalizes this transfer. The destination is the agent the item
      // is handed TO, so it may already hold the claim when the forge writes
      // landed and the transfer's final local transaction did not. Only THIS
      // report's own incomplete hand-off may ignore that claim, and the LIVE
      // label — not the row's confirmation flag — decides: the add landing
      // BEFORE its progress write is exactly the crash window this resume
      // exists to finish, and gating on the stale flag would strand the
      // hand-off behind the destination's own lease. A third agent's claim
      // still refuses the transfer.
      const destinationClaimIsOwn =
        resumingIncomplete &&
        (existing?.incomingApplied === true || liveLabels.includes(incomingLabel));
      const foreignClaim = await findForeignLiveClaim(
        prisma,
        issueId,
        sourceAgentName,
        destinationClaimIsOwn ? effectiveTarget.identity : null,
      );
      if (foreignClaim) {
        return {
          complete: true,
          value: { applied: false, reason: "foreign-claim" } as EscalationTransferResult,
        };
      }

      // The plan, derived from the LIVE labels: they are the truth about what
      // the forge carries, so a resumed transfer finishes exactly the writes
      // that are still missing.
      const removals = agentLabels.filter((label) => label !== incomingLabel);
      const incomingApplied = liveLabels.includes(incomingLabel);

      // #1918 review: the cleanup fence. A NEW transfer records the source
      // claim it is authorized to release — the live lease row (id + claim
      // token) and the active AgentWork ids — on the hand-off row, and the
      // cleanup at the end fences to THAT claim. A RESUME keeps the row's own
      // recorded fence: it must never fence to whatever claim the agent holds
      // now, or a same-identity retry whose first attempt already released the
      // claim would delete the destination's fresh claim by agent+issue.
      let cleanupLeaseId: string | null = null;
      let cleanupClaimToken: string | null = null;
      let cleanupAgentWorkIds: string[] = [];
      if (resumingIncomplete && existing !== null) {
        cleanupLeaseId = existing.cleanupLeaseId ?? null;
        cleanupClaimToken = existing.cleanupClaimToken ?? null;
        cleanupAgentWorkIds = existing.cleanupAgentWorkIds ?? [];
      } else {
        const now = new Date();
        const [leases, work] = await Promise.all([
          prisma.lease.findMany({
            where: { agentName: sourceAgentName, issueId, expiredAt: { gt: now } },
            select: { id: true, claimToken: true },
          }),
          prisma.agentWork.findMany({
            where: { agentName: sourceAgentName, issueId, state: { in: LIVE_AGENT_WORK_STATES } },
            select: { id: true },
          }),
        ]);
        cleanupLeaseId = leases[0]?.id ?? null;
        cleanupClaimToken = leases[0]?.claimToken ?? null;
        cleanupAgentWorkIds = work.map((w: any) => w.id as string);
      }

      // #1918 review: a NEW transfer that replaces ANOTHER report's PENDING
      // hand-off retires that report's key ATOMICALLY with the replacement.
      // Without the retirement, the replaced report's retry finds a consumed
      // row of a newer epoch — neither pending (resume refused) nor its own
      // applied row (replay missed) — and once the issue returns to its
      // reporter it re-transfers on the stale brief. The terminal answer lives
      // on the replaced report's dedupe row, so the report route replays it
      // before it ever consults the hand-off row. A resume rewrites its OWN
      // epoch (nothing retired), and an APPLIED row's owner already carries
      // its terminal completion, so neither retires.
      const supersededEpoch =
        existing !== null &&
        existing.state === ESCALATION_HANDOFF_PENDING &&
        typeof existing.reportKey === "string" &&
        existing.reportKey.length > 0 &&
        existing.reportKey !== reportKey
          ? { agentName: existing.sourceAgentName, reportKey: existing.reportKey }
          : null;

      // The durable hand-off row is written BEFORE the forge writes: a
      // transfer that dies half-way leaves a record a retry can finish.
      const row = await prisma.$transaction(async (tx) => {
        const writtenRow = await writeEscalationHandoff(tx, {
          issueId,
          repoFullName,
          issueNumber,
          sourceAgentName,
          target: effectiveTarget.target,
          identity: effectiveTarget.identity,
          lane,
          brief,
          briefDigest: digest,
          reportKey,
          completedReportReceipts: carriedReceipts,
          pendingRemovals: removals,
          incomingApplied,
          // #1918 review: a resume of THIS report's own incomplete hand-off must
          // not spend the destination's already-recorded consumption mark again.
          preserveConsumedAt: resumingIncomplete,
          // #1918 review: the cleanup fence the row records (see above).
          cleanupLeaseId,
          cleanupClaimToken,
          cleanupAgentWorkIds,
        });
        if (supersededEpoch !== null && tx.agentReportDedupe?.updateMany) {
          await tx.agentReportDedupe.updateMany({
            where: {
              agentName: supersededEpoch.agentName,
              idempotencyKey: supersededEpoch.reportKey,
            },
            data: { escalationTransfer: { applied: false, reason: "superseded" } },
          });
        }
        return writtenRow;
      });

      // The label writes run inside ONE fenced region: the guard check and
      // the forge calls are atomic, so an operator override cannot take the
      // anchor between the ownership proof and the write, and it cannot
      // land between the removals and the add either. The region's budget
      // dominates the calls it holds.
      const writes = removals.length + (incomingApplied ? 0 : 1);
      let writeFailure: string | null = null;
      const written = await context.runFencedRemoteWrite(
        async () => {
          try {
            // #1918 review: the destination's label lands BEFORE the source's
            // is removed. The order is what keeps every crash window
            // readable: while the add is in flight the source label is still
            // live, so the row's unfinished add is the transfer's own work,
            // and a missing source label always means somebody else removed
            // it. Removing first left a window in which the issue carried NO
            // agent label at all, where the retry could not tell its own
            // missing add from an operator's revoke — and an item stranded
            // between owners is the failure this row exists to prevent.
            if (!incomingApplied) {
              // The attempt is durable BEFORE the forge call: a crash between
              // the add landing and the confirmation below would otherwise
              // leave the row claiming the label never landed.
              await recordEscalationIncomingAddAttempt(prisma, row.id);
              await addIssueLabel(repoFullName, issueNumber, incomingLabel);
              // The destination's label landed, so the row is DELIVERABLE from
              // here on: the brief must reach the destination even when the
              // transfer's final local transaction fails, and the removals are
              // still owed. The write is on the caller's client, NOT the
              // region's transaction handle, so it survives that failure.
              await recordEscalationHandoffProgress(prisma, row.id, {
                pendingRemovals: removals,
                incomingApplied: true,
              });
            }
            if (removals.length > 0) {
              // The attempt is durable BEFORE the forge call, for the same
              // reason: a crash between a removal landing and the progress
              // write below must not make the missing label read as an
              // operator's revoke.
              await recordEscalationRemovalAttempt(prisma, row.id, removals);
              for (const label of removals) {
                await removeIssueLabel(repoFullName, issueNumber, label);
              }
              await recordEscalationHandoffProgress(prisma, row.id, {
                pendingRemovals: [],
                incomingApplied: true,
              });
            }
            return true;
          } catch (error) {
            writeFailure = error instanceof Error ? error.message : String(error);
            return false;
          }
        },
        { timeoutMs: fencedWriteTimeoutForCalls(writes) },
      );
      if (written.status === "guard-lost") {
        // The anchor moved on: the forge function was never called, so no
        // label was written. The hand-off stays pending and a retry redoes
        // the whole proof.
        return {
          complete: true,
          value: { applied: false, reason: "guard-lost" } as EscalationTransferResult,
        };
      }
      if (writeFailure !== null) {
        // A half-applied hand-off: the outgoing label may already be gone
        // while the destination's never landed. The hand-off row records what
        // is left, so the retry finishes the transfer instead of stranding
        // the item.
        await recordRemainingProgress(
          prisma,
          row.id,
          repoFullName,
          issueNumber,
          incomingLabel,
        );
        return {
          complete: true,
          value: { applied: false, reason: "github-label-write-failed" } as EscalationTransferResult,
        };
      }

      // #1918 review: record that BOTH forge sides landed before anything
      // else, so the row is never left claiming the transfer still owes a
      // removal it already performed — the epoch fence above reads this
      // progress, and a crash before the local completion transaction must
      // not let a later resume mistake an operator revoke for missing work.
      await recordEscalationHandoffProgress(prisma, row.id, {
        pendingRemovals: [],
        incomingApplied: true,
      });

      // The outgoing claimant's local claim records are released so the new
      // owner can take the issue: a live lease keeps the item out of the
      // queue for every other agent. #1918 review: the cleanup is fenced to
      // the claim the ROW recorded when the transfer started — never to
      // whatever claim the agent holds now. A same-identity retry whose first
      // attempt already released the claim would otherwise delete the
      // destination's fresh claim by agent+issue.
      await releaseLeaseByRecordedClaim(
        sourceAgentName,
        issueId,
        row.cleanupLeaseId ?? null,
        row.cleanupClaimToken ?? null,
      );
      await releaseAgentWorkByRecordedIds(
        sourceAgentName,
        issueId,
        row.cleanupAgentWorkIds ?? [],
      );

      const newLabels = [
        ...liveLabels.filter((label) => !label.startsWith(AGENT_PREFIX)),
        incomingLabel,
      ];
      const now = new Date();

      await prisma.$transaction(async (tx) => {
        await tx.issue.update({
          where: { id: issueId },
          data: { labels: newLabels, currentLane: lane, lastSyncedAt: now },
        });
        await tx.issueLane.create({
          data: {
            issueId,
            lane,
            confidence: "high",
            reason: `escalation transfer to ${effectiveTarget.identity}`,
            model: "escalation-transfer",
          },
        });
        await recordLifecycleEvent(tx, {
          issueId,
          repoFullName,
          issueNumber,
          kind: "escalated",
          source: "agent-report",
          actor: sourceAgentName,
          agentName: sourceAgentName,
          fromStatus: null,
          toStatus: null,
          sourceEventId: null,
          dedupeKey: null,
          occurredAt: now,
          observedAt: now,
          metadata: {
            target: brief.target,
            decisionNeeded: brief.decisionNeeded,
            alternativesConsidered: brief.alternativesConsidered,
            ...(brief.evidence !== undefined ? { evidence: brief.evidence } : {}),
            ...(brief.workCompleted !== undefined ? { workCompleted: brief.workCompleted } : {}),
            lane,
            identity: effectiveTarget.identity,
            outgoingAgent: sourceAgentName,
          },
        });
        // The hand-off is spent only once the item is on the destination's
        // lane: the mark commits with the mirror and the evidence row, so a
        // committed hand-off always has its brief. The report's receipt is
        // recorded in the same transaction, so a completed transfer is
        // replayable forever after, even once the row is superseded.
        await markEscalationHandoffApplied(
          tx,
          row.id,
          now,
          appendEscalationReportReceipt(carriedReceipts, reportReceipt),
        );
        // #1918 review: the completion commits ATOMICALLY with the applied
        // mark, on the report's own dedupe row: the hand-off row's receipts
        // are capped and can be evicted, while the dedupe row lives as long
        // as the duplicate detection that trusts it.
        if (reportKey !== null && prisma.agentReportDedupe?.updateMany) {
          await tx.agentReportDedupe.updateMany({
            where: { agentName: sourceAgentName, idempotencyKey: reportKey },
            data: {
              escalationTransfer: {
                applied: true,
                lane,
                identity: effectiveTarget.identity,
                outgoingAgent: sourceAgentName,
                resumed: resumingIncomplete,
              },
            },
          });
        }
      });

      return {
        complete: true,
        value: {
          applied: true,
          lane,
          identity: effectiveTarget.identity,
          outgoingAgent: sourceAgentName,
          resumed: resumingIncomplete,
        } as EscalationTransferResult,
      };
    },
  );

  if (guarded.status === "busy") {
    return { applied: false, reason: "issue-busy" };
  }
  return guarded.value;
}

/**
 * Record what a half-applied hand-off still owes.
 *
 * The live labels are the truth about the forge, so the remaining work is
 * read back from them rather than guessed from the failed call. The read is
 * best-effort: a failure here costs an audit detail, not the recovery — the
 * retry re-derives the same plan from the live labels anyway.
 */
async function recordRemainingProgress(
  prisma: EscalationTransferClient,
  id: string,
  repoFullName: string,
  issueNumber: number,
  incomingLabel: string,
): Promise<void> {
  try {
    const liveLabels = await getLiveIssueLabels(repoFullName, issueNumber);
    const pendingRemovals = liveLabels.filter(
      (label) => label.startsWith(AGENT_PREFIX) && label !== incomingLabel,
    );
    await recordEscalationHandoffProgress(prisma, id, {
      pendingRemovals,
      incomingApplied: liveLabels.includes(incomingLabel),
      // #1918 review: the add either landed or it did not. When it did not,
      // the attempt marker is cleared so the row describes the forge rather
      // than the call it attempted; the epoch fence reads the source label,
      // not this marker.
      incomingAddAttempted: liveLabels.includes(incomingLabel),
    });
  } catch (error) {
    console.warn(
      `[escalation-transfer] could not record the remaining hand-off work for ${id}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
