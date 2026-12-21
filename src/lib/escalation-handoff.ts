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
  state: string;
  pendingRemovals: string[];
  incomingApplied: boolean;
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
    /** The agent/* labels the transfer still has to remove from the forge. */
    pendingRemovals: string[];
    /** Whether the destination's agent/* label already landed on the forge. */
    incomingApplied: boolean;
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
      state: ESCALATION_HANDOFF_PENDING,
      pendingRemovals: input.pendingRemovals,
      incomingApplied: input.incomingApplied,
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
      state: ESCALATION_HANDOFF_PENDING,
      pendingRemovals: input.pendingRemovals,
      incomingApplied: input.incomingApplied,
      appliedAt: null,
      consumedAt: null,
    },
  });
  return row as EscalationHandoffRow;
}

/**
 * Record what landed on the forge, so a retry knows exactly what is left.
 *
 * The progress is written IMMEDIATELY after each forge call: it is a fact
 * about the forge, not about a database transaction, so it must survive a
 * crash between two label writes.
 */
export async function recordEscalationHandoffProgress(
  client: EscalationHandoffClient,
  id: string,
  progress: { pendingRemovals: string[]; incomingApplied: boolean },
): Promise<void> {
  await client.escalationHandoff.update({
    where: { id },
    data: {
      pendingRemovals: progress.pendingRemovals,
      incomingApplied: progress.incomingApplied,
    },
  });
}

/** Mark the transfer completed. */
export async function markEscalationHandoffApplied(
  client: EscalationHandoffClient,
  id: string,
  appliedAt: Date,
): Promise<void> {
  await client.escalationHandoff.update({
    where: { id },
    data: { state: ESCALATION_HANDOFF_APPLIED, appliedAt, pendingRemovals: [] },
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
      where: { issueId: input.issueId, identity: input.agentName, consumedAt: null },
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
