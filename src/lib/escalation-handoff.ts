import { createHash } from "node:crypto";
import { canonicalJson } from "@/lib/json";
import {
  MAX_ESCALATION_ALTERNATIVES,
  MAX_ESCALATION_ALTERNATIVE_LENGTH,
  MAX_ESCALATION_DECISION_LENGTH,
  MAX_ESCALATION_EVIDENCE_LENGTH,
  MAX_ESCALATION_TARGET_LENGTH,
  MAX_ESCALATION_WORK_COMPLETED_LENGTH,
  type EscalationBrief,
} from "@/lib/escalation-outcome";
import type { EscalationHandoff } from "@/lib/agent-task";

/**
 * #1917: the durable escalation hand-off.
 *
 * One row per issue. It is three things at once:
 *
 * 1. **The recoverable state of a transfer.** The row is written BEFORE the
 *    forge writes, and the removals and the incoming label are recorded as
 *    they land. A transfer that dies half-way therefore leaves a record a
 *    retry can finish — the previous shape could not: the outgoing label was
 *    already gone, the report was already recorded, and the idempotency key
 *    made the retry skip the transfer entirely.
 * 2. **The consumption mark.** `consumedAt` says the destination identity
 *    acquired the claim. A claim does not have to move a label or a status
 *    to consume the hand-off — the transfer already installed the
 *    destination's label — so the mark is written by the claim itself.
 * 3. **The delivery scope.** `identity` names the escalation identity, and
 *    only that identity's polls carry the brief. The shared queue serves
 *    other agents' items too (`includeClaimed=true`), so the brief must be
 *    scoped by identity, not by queue visibility.
 */

/** The transfer is in flight (or half-applied) and a retry can finish it. */
export const ESCALATION_HANDOFF_PENDING = "pending";

/** The transfer completed: the item is on the escalation identity's lane. */
export const ESCALATION_HANDOFF_APPLIED = "applied";

/** The assignment was revoked after the destination's label landed: the brief is no longer owed (#1918). */
export const ESCALATION_HANDOFF_REVOKED = "revoked";

/**
 * The write surface the hand-off store needs. The argument types are
 * deliberately loose (`any`), the same way the other hand-rolled client
 * interfaces in this codebase accept Prisma's generic method signatures.
 */
export interface EscalationHandoffClient {
  escalationHandoff: {
    findUnique: (args: any) => Promise<any>;
    findMany: (args: any) => Promise<any>;
    upsert: (args: any) => Promise<any>;
    update: (args: any) => Promise<any>;
    updateMany: (args: any) => Promise<any>;
  };
  /**
   * The report's dedupe row (#1918 review): where a revocation records its
   * terminal answer for the report that owns the hand-off. The hand-off row
   * is replaceable — a newer escalation replaces it — so the revocation of
   * the replaced row's report only survives on the dedupe record.
   */
  agentReportDedupe?: {
    updateMany: (args: any) => Promise<any>;
  };
}

/** The row shape the store reads and writes. */
export interface EscalationHandoffRow {
  id: string;
  issueId: string;
  sourceAgentName: string;
  target: string;
  identity: string;
  lane: string;
  briefDigest: string;
  reportKey?: string | null;
  /** Digests of the reports whose transfers this row has completed (#1918). */
  completedReportReceipts?: string[];
  state: string;
  pendingRemovals: string[];
  /** The labels whose removal the transfer ATTEMPTED before the forge call (#1918). */
  removalsAttempted?: string[];
  /**
   * Whether the transfer ATTEMPTED to add the destination's `agent/*` label,
   * recorded BEFORE the add (#1918 review). Distinct from `incomingApplied`
   * (the add is CONFIRMED landed): the confirmation write runs after the forge
   * call, so a crash between the two leaves the label on the forge while the
   * row still says it never landed — the add is re-run from the LIVE labels,
   * which is safe because the destination's label lands BEFORE the source's is
   * removed, so an unfinished add never leaves the item unowned. It is durable
   * evidence of what this generation attempted; no fence arm reads it.
   */
  incomingAddAttempted: boolean;
  /**
   * Whether the destination's `agent/*` label landed on the forge. The brief
   * is DELIVERABLE from that moment on — not only once the transfer's final
   * local transaction committed (#1918 review).
   */
  incomingApplied: boolean;
  /**
   * The cleanup fence (#1918 review): the source claim this transfer is
   * authorized to release, recorded when the row was written. The cleanup
   * fences to these identities — never to whatever claim the agent holds when
   * a retry runs — so a same-identity retry after the original release can
   * never delete a claim the destination acquired in between.
   */
  cleanupLeaseId?: string | null;
  cleanupClaimToken?: string | null;
  cleanupAgentWorkIds?: string[];
  appliedAt: Date | null;
  consumedAt: Date | null;
  decisionNeeded?: string;
  alternativesConsidered?: string[];
  evidence?: string | null;
  workCompleted?: string | null;
}

/**
 * The identity of ONE escalation: a digest over the canonical brief and the
 * reporting agent.
 *
 * A retry of the same escalation carries the same digest, so it resumes the
 * same hand-off. A different escalation (another question, another worker)
 * carries a different digest, so it supersedes the earlier row instead of
 * resuming it.
 */
export function escalationBriefDigest(brief: EscalationBrief, sourceAgentName: string): string {
  return createHash("sha256")
    .update(canonicalJson({ brief, sourceAgentName }))
    .digest("hex");
}

/** How many completion receipts a row keeps: a row only replays recent reports. */
export const MAX_COMPLETED_ESCALATION_REPORT_RECEIPTS = 64;

/**
 * The per-report completion receipt (#1918 review): a digest binding the
 * REPORTING AGENT to the idempotency key of one completed transfer.
 *
 * The agent is part of the receipt because idempotency keys are unique only
 * per agent: another worker reusing the same key string must not inherit the
 * earlier agent's completion.
 */
export function escalationReportReceipt(agentName: string, reportKey: string): string {
  return createHash("sha256")
    .update(canonicalJson({ agentName, reportKey }))
    .digest("hex");
}

/**
 * The receipt set for a row in which `receipt` has completed.
 *
 * The row outlives its own escalations — a newer escalation replaces it — so
 * the completed reports' receipts must be carried across the replacement:
 * otherwise a completed report's retry becomes indistinguishable from a
 * report that never started, and it re-runs the transfer with its stale
 * brief once the issue returns to the original worker. Trimming the oldest
 * receipts bounds the row; a report can only re-run its transfer after 64
 * further completions on the same issue, and the proof chain still gates it.
 */
export function appendEscalationReportReceipt(receipts: unknown, receipt: string | null): string[] {
  const known = Array.isArray(receipts)
    ? receipts.filter((entry): entry is string => typeof entry === "string")
    : [];
  const next =
    receipt === null || known.includes(receipt) ? known : [...known, receipt];
  return next.slice(-MAX_COMPLETED_ESCALATION_REPORT_RECEIPTS);
}

/**
 * Mark a deliverable hand-off REVOKED: the operator took the assignment away
 * from the destination after its `agent/*` label had already landed.
 *
 * Clearing `incomingApplied` makes the row non-deliverable (the queue selects
 * on it) and non-consumable (the consumption `updateMany` requires it), so the
 * former destination stops receiving an actionable brief for an issue it no
 * longer owns. The `state` is recorded for the operator's inspection.
 */
export async function markEscalationHandoffRevoked(
  client: EscalationHandoffClient,
  id: string,
): Promise<void> {
  await client.escalationHandoff.update({
    where: { id },
    data: { state: ESCALATION_HANDOFF_REVOKED, incomingApplied: false, pendingRemovals: [] },
  });
}

/**
 * #1918 review: an authoritative assignment change through Dispatch ends the
 * hand-off it was not authorized for. A claim or assign by an agent other
 * than the destination identity takes the item away from the escalation, and
 * the removal of the destination's own `agent/*` label takes the issue away
 * from the identity the brief is owed to. The label snapshot the resume fence
 * reads cannot tell either change from the transfer's own writes — a
   * force-claim during an unconfirmed add looks exactly like the add's own
   * unfinished state — so the change is recorded HERE instead: a PENDING row is
   * marked REVOKED, which fences the report retry's resume into a terminal
   * `assignment-revoked` replay, and the same terminal result is persisted on
   * the owning report's dedupe row so the revocation survives a newer
   * escalation replacing the row. An APPLIED row keeps its completed record
   * but loses deliverability, so the queue and the consumption mark both stop
   * at it.
 *
 * The source agent's own label is not a revocation: the item still sits with
 * the destination, the brief is still owed, and the resume finishes the
 * removal the row already owes. A consumed row is already spent, and a
 * revoked one already ended. Best-effort like the consumption mark: a failing
 * invalidation never fails the assignment change, and the resume's live-label
 * fence still refuses every change the label state can prove.
 */
export async function invalidateEscalationHandoffOnAssignmentChange(
  client: EscalationHandoffClient | null | undefined,
  input: {
    issueId: string;
    /** The agent that ACQUIRED the assignment, when the change granted one. */
    grantedAgentName?: string | null;
    /** The agents whose assignment the change REMOVED, when it removed any. */
    removedAgentNames?: string[] | null;
    /**
     * #1918 review: fence the invalidation to the row the caller actually
     * observed. A read-only poll reads the live labels, then calls this
     * helper; between those two steps a NEW escalation can replace the
     * row. Without the fence the helper reloads by issueId and invalidates
     * the replacement — hiding the new brief or revoking a pending transfer
     * whose destination label is live. When expectedRowId is set, a reload
     * that returns a different row is a no-op.
     */
    expectedRowId?: string;
  },
): Promise<boolean> {
  if (!client || !client.escalationHandoff) return false;
  const { issueId, grantedAgentName, removedAgentNames, expectedRowId } = input;
  if (grantedAgentName == null && (removedAgentNames == null || removedAgentNames.length === 0)) {
    return false;
  }
  try {
    const row = await client.escalationHandoff.findUnique({ where: { issueId } });
    if (row == null || row.consumedAt != null) return false;
    if (expectedRowId !== undefined && row.id !== expectedRowId) return false;
    if (row.state === ESCALATION_HANDOFF_REVOKED) return false;
    const tookAway =
      (grantedAgentName != null && row.identity !== grantedAgentName) ||
      (removedAgentNames?.includes(row.identity) ?? false);
    if (!tookAway) return false;
    if (row.state === ESCALATION_HANDOFF_PENDING) {
      await markEscalationHandoffRevoked(client, row.id);
      // #1918 review: the revocation is TERMINAL for the report epoch that owns
      // this row, and the row itself is replaceable — a newer escalation
      // supersedes it. If the original report's own dedupe row does not carry
      // the answer, the revocation disappears with the replaced row: the old
      // key's later retry then passes a fresh ownership proof once the item
      // returns to the original reporter and transfers it again on the stale
      // brief. The report route replays this stored terminal result before it
      // ever consults the hand-off row, so the revocation outlives the row.
      const reportKey =
        typeof row.reportKey === "string" && row.reportKey.length > 0
          ? row.reportKey
          : null;
      if (reportKey !== null && client.agentReportDedupe?.updateMany) {
        await client.agentReportDedupe.updateMany({
          where: { agentName: row.sourceAgentName, idempotencyKey: reportKey },
          data: { escalationTransfer: { applied: false, reason: "assignment-revoked" } },
        });
      }
    } else {
      // An APPLIED row keeps its completed record — the report retry must
      // still replay `applied` — and only loses deliverability.
      await client.escalationHandoff.update({
        where: { id: row.id },
        data: { incomingApplied: false },
      });
    }
    return true;
  } catch (error) {
    console.warn(
      `[escalation-outcome] could not invalidate the escalation hand-off for ${issueId} after the assignment change: ${error instanceof Error ? error.message : String(error)}`,
    );
    return false;
  }
}

/** Read the hand-off row of an issue, or null when it carries none. */
export async function readEscalationHandoff(
  client: EscalationHandoffClient,
  issueId: string,
): Promise<EscalationHandoffRow | null> {
  const row = await client.escalationHandoff.findUnique({ where: { issueId } });
  return (row as EscalationHandoffRow | null) ?? null;
}

/**
 * Write (or replace) the hand-off row of an issue.
 *
 * The row is written BEFORE the forge writes, so a transfer that dies
 * half-way is recoverable. Replacing the row resets the progress and the
 * consumption mark: a NEW escalation supersedes the earlier hand-off, and
 * the brief of the earlier one must not ride along with it.
 */
export async function writeEscalationHandoff(
  client: EscalationHandoffClient,
  input: {
    issueId: string;
    repoFullName: string;
    issueNumber: number;
    sourceAgentName: string;
    target: string;
    identity: string;
    lane: string;
    brief: EscalationBrief;
    briefDigest: string;
    /** The idempotency key of the report that owns this transfer (#1918). */
    reportKey: string | null;
    /** The completed reports' receipts carried from the row being replaced (#1918). */
    completedReportReceipts: string[];
    /** The agent/* labels the transfer still has to remove from the forge. */
    pendingRemovals: string[];
    /** Whether the destination's agent/* label already landed on the forge. */
    incomingApplied: boolean;
    /**
     * Whether this write RESUMES the row's own incomplete hand-off rather
     * than starting a new escalation (#1918 review). A resume PRESERVES the
     * `consumedAt` mark — the destination already acquired the claim, so the
     * brief must not become deliverable again on a retry. A new escalation
     * (or a replacement) resets it: a fresh brief is owed, and the earlier
     * hand-off's consumption must not ride along.
     */
    preserveConsumedAt?: boolean;
    /**
     * The cleanup fence (#1918 review): the source claim this transfer may
     * release. A NEW transfer records the live claim it read at write time; a
     * resume passes the ROW's recorded fence, so the cleanup can never fence
     * to a claim acquired after the transfer started.
     */
    cleanupLeaseId?: string | null;
    cleanupClaimToken?: string | null;
    cleanupAgentWorkIds?: string[];
  },
): Promise<EscalationHandoffRow> {
  const row = await client.escalationHandoff.upsert({
    where: { issueId: input.issueId },
    create: {
      issueId: input.issueId,
      repoFullName: input.repoFullName,
      issueNumber: input.issueNumber,
      sourceAgentName: input.sourceAgentName,
      target: input.target,
      identity: input.identity,
      lane: input.lane,
      decisionNeeded: input.brief.decisionNeeded,
      alternativesConsidered: input.brief.alternativesConsidered,
      evidence: input.brief.evidence ?? null,
      workCompleted: input.brief.workCompleted ?? null,
      briefDigest: input.briefDigest,
      reportKey: input.reportKey,
      completedReportReceipts: input.completedReportReceipts,
      state: ESCALATION_HANDOFF_PENDING,
      pendingRemovals: input.pendingRemovals,
      // A (re)written row has attempted nothing yet: the attempt marker is
      // written inside the write region, before each forge call.
      removalsAttempted: [],
      incomingAddAttempted: false,
      incomingApplied: input.incomingApplied,
      cleanupLeaseId: input.cleanupLeaseId ?? null,
      cleanupClaimToken: input.cleanupClaimToken ?? null,
      cleanupAgentWorkIds: input.cleanupAgentWorkIds ?? [],
      appliedAt: null,
      consumedAt: null,
    },
    update: {
      sourceAgentName: input.sourceAgentName,
      target: input.target,
      identity: input.identity,
      lane: input.lane,
      decisionNeeded: input.brief.decisionNeeded,
      alternativesConsidered: input.brief.alternativesConsidered,
      evidence: input.brief.evidence ?? null,
      workCompleted: input.brief.workCompleted ?? null,
      briefDigest: input.briefDigest,
      reportKey: input.reportKey,
      // The replacement supersedes this escalation, not the earlier reports'
      // completions: their receipts must survive so their retries replay.
      completedReportReceipts: input.completedReportReceipts,
      state: ESCALATION_HANDOFF_PENDING,
      pendingRemovals: input.pendingRemovals,
      // A replacement has attempted nothing: the marker describes the
      // CURRENT transfer generation's attempts only.
      removalsAttempted: [],
      incomingAddAttempted: false,
      incomingApplied: input.incomingApplied,
      // The cleanup fence is written whole: a resume passes the row's own
      // recorded fence (no change), a replacement the new transfer's fence.
      cleanupLeaseId: input.cleanupLeaseId ?? null,
      cleanupClaimToken: input.cleanupClaimToken ?? null,
      cleanupAgentWorkIds: input.cleanupAgentWorkIds ?? [],
      appliedAt: null,
      // A resume keeps the destination's consumption mark (the brief was
      // already spent); a new escalation owes a fresh brief, so it resets.
      consumedAt: input.preserveConsumedAt ? undefined : null,
    },
  });
  return row as EscalationHandoffRow;
}

/**
 * Record that the transfer ATTEMPTED a removal, BEFORE the forge call.
 *
 * The attempt is the durable evidence the resume's revoke fence needs. The
 * progress "the removals landed" is written only AFTER the removal calls, so
 * a process that died between a removal landing and that progress write left
 * the row still owing the removal while the label was already gone — and the
 * fence would read the missing label as an operator's revoke, refusing to
 * finish the transfer and stranding the issue between owners.
 *
 * With the marker, a resume can tell the two apart: an ATTEMPTED label that
 * is gone is this transfer's own removal whose progress write a crash lost,
 * and the resume completes it; only an UNATTEMPTED label that is gone reads
 * as an operator revoke.
 *
 * The write is on the caller's client, like the progress write: it must
 * survive a later failure inside the fenced region.
 */
export async function recordEscalationRemovalAttempt(
  client: EscalationHandoffClient,
  id: string,
  labels: string[],
): Promise<void> {
  await client.escalationHandoff.update({
    where: { id },
    data: { removalsAttempted: labels },
  });
}

/**
 * Record that the transfer ATTEMPTED the destination label's add, BEFORE the
 * forge call (#1918 review).
 *
 * The mirror image of the removal-attempt marker: the row describes what the
 * transfer tried, and `incomingApplied` (written after the call) is the
 * confirmation the queue and the revoke fence read. Because the add runs
 * BEFORE any removal, an attempted-but-unconfirmed add still has the source's
 * label on the forge, so the retry re-adds it from the live labels instead of
 * stranding the item; the marker itself is never revoke authority.
 */
export async function recordEscalationIncomingAddAttempt(
  client: EscalationHandoffClient,
  id: string,
): Promise<void> {
  await client.escalationHandoff.update({
    where: { id },
    data: { incomingAddAttempted: true },
  });
}

/**
 * Record what landed on the forge, so a retry knows exactly what is left.
 *
 * The progress is written IMMEDIATELY after each forge call: it is a fact
 * about the forge, not about a database transaction, so it must survive a
 * crash between two label writes. `incomingAddAttempted` is reconciled here
 * only when the caller passes it: the failure path re-derives it from the
 * live labels, so a row never claims an add the forge does not carry.
 */
export async function recordEscalationHandoffProgress(
  client: EscalationHandoffClient,
  id: string,
  progress: {
    pendingRemovals: string[];
    incomingApplied: boolean;
    incomingAddAttempted?: boolean;
  },
): Promise<void> {
  await client.escalationHandoff.update({
    where: { id },
    data: {
      pendingRemovals: progress.pendingRemovals,
      incomingApplied: progress.incomingApplied,
      ...(progress.incomingAddAttempted === undefined
        ? {}
        : { incomingAddAttempted: progress.incomingAddAttempted }),
    },
  });
}

/**
 * Mark the transfer completed, recording the report key that completed it.
 *
 * `completedReportReceipts` is the FINAL receipt set (carried receipts plus
 * this transfer's receipt): the caller holds the guarded row, so the set is
 * written whole rather than re-read.
 */
export async function markEscalationHandoffApplied(
  client: EscalationHandoffClient,
  id: string,
  appliedAt: Date,
  completedReportReceipts: string[],
): Promise<void> {
  await client.escalationHandoff.update({
    where: { id },
    data: {
      state: ESCALATION_HANDOFF_APPLIED,
      appliedAt,
      pendingRemovals: [],
      completedReportReceipts,
    },
  });
}

/**
 * Mark the hand-off spent: the destination identity acquired the claim.
 *
 * This is the consumption point the label transition cannot express — the
 * transfer already installed the destination's `agent/*` label, so the
 * destination's claim changes neither the label nor (usually) the status and
 * the claim recorder emits no event. The mark is therefore written by the
 * claim itself.
 *
 * Only the DESTINATION's claim consumes the hand-off. A claim by another
 * agent does not: the brief is scoped to the destination, and a foreign
 * claim leaves the destination's own queue alone.
 *
 * Only a DELIVERABLE hand-off can be spent: the destination's label must have
 * landed on the forge (`incomingApplied`), so a claim never consumes a
 * hand-off whose brief was never owed.
 *
 * The write is a conditional `updateMany` (`consumedAt IS NULL`), so it is
 * idempotent and never aborts a transaction on a missing row.
 */
export async function markEscalationHandoffConsumed(
  client: EscalationHandoffClient | null | undefined,
  input: { issueId: string; agentName: string },
): Promise<boolean> {
  // A narrow client (a route's transaction handle that does not carry the
  // model) must not break the caller: the mark is a hint, not a gate.
  if (!client || !client.escalationHandoff) return false;
  try {
    const result = await client.escalationHandoff.updateMany({
      where: {
        issueId: input.issueId,
        identity: input.agentName,
        consumedAt: null,
        incomingApplied: true,
      },
      data: { consumedAt: new Date() },
    });
    return typeof result?.count === "number" ? result.count > 0 : false;
  } catch (error) {
    console.warn(
      `[escalation-outcome] could not mark the escalation hand-off consumed for ${input.issueId}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return false;
  }
}

/**
 * The columns the transport shape is built from.
 *
 * A reader (the queue fetch) selects only these, so the shape does not
 * depend on the row's internal state fields.
 */
export interface EscalationHandoffBrief {
  target: string;
  identity: string;
  lane: string;
  decisionNeeded?: string;
  alternativesConsidered?: string[];
  evidence?: string | null;
  workCompleted?: string | null;
}

/**
 * The transport shape of a hand-off row: the brief the escalation identity
 * receives on its implement task.
 *
 * The row's columns were written from a validated brief, but they are still
 * re-bounded here: the row is read back from the database, and a row written
 * by an older version (or by hand) must not be able to smuggle an oversized
 * brief into a hand-out.
 */
export function toEscalationHandoffTransport(row: EscalationHandoffBrief): EscalationHandoff | null {
  const target = row.target;
  const decisionNeeded = row.decisionNeeded;
  if (
    typeof target !== "string" ||
    target.length === 0 ||
    target.length > MAX_ESCALATION_TARGET_LENGTH
  ) {
    return null;
  }
  if (
    typeof decisionNeeded !== "string" ||
    decisionNeeded.length === 0 ||
    decisionNeeded.length > MAX_ESCALATION_DECISION_LENGTH
  ) {
    return null;
  }
  if (typeof row.identity !== "string" || row.identity.length === 0) return null;
  if (typeof row.lane !== "string" || row.lane.length === 0) return null;

  const alternativesConsidered = Array.isArray(row.alternativesConsidered)
    ? row.alternativesConsidered
        .filter((entry): entry is string => typeof entry === "string")
        .slice(0, MAX_ESCALATION_ALTERNATIVES)
        .filter((entry) => entry.length <= MAX_ESCALATION_ALTERNATIVE_LENGTH)
    : [];

  const handoff: EscalationHandoff = {
    target,
    decisionNeeded,
    alternativesConsidered,
    lane: row.lane,
    identity: row.identity,
  };
  if (typeof row.evidence === "string" && row.evidence.length <= MAX_ESCALATION_EVIDENCE_LENGTH) {
    handoff.evidence = row.evidence;
  }
  if (
    typeof row.workCompleted === "string" &&
    row.workCompleted.length <= MAX_ESCALATION_WORK_COMPLETED_LENGTH
  ) {
    handoff.workCompleted = row.workCompleted;
  }
  return handoff;
}
