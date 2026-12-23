import { parseEscalationBrief, type EscalationBrief } from "@/lib/escalation-outcome";
import type { EscalationHandoff } from "@/lib/agent-task";

export const ESCALATION_HANDOFF_PENDING = "pending";
export const ESCALATION_HANDOFF_APPLIED = "applied";
export const ESCALATION_HANDOFF_REVOKED = "revoked";

export interface EscalationHandoffClient {
  escalationHandoff: {
    findUnique: (args: any) => Promise<any>;
    findMany: (args: any) => Promise<any>;
    upsert: (args: any) => Promise<any>;
    update: (args: any) => Promise<any>;
    updateMany: (args: any) => Promise<any>;
  };
  agentReportDedupe?: {
    updateMany: (args: any) => Promise<any>;
  };
}

export interface EscalationHandoffRow {
  id: string;
  issueId: string;
  repoFullName: string;
  issueNumber: number;
  sourceAgentName: string;
  target: string;
  identity: string;
  lane: string;
  decisionNeeded: string;
  alternativesConsidered: string[];
  evidence?: string | null;
  workCompleted?: string | null;
  reportKey?: string | null;
  state: string;
  cleanupLeaseId?: string | null;
  cleanupClaimToken?: string | null;
  cleanupAgentWorkIds?: string[];
  appliedAt: Date | null;
  consumedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface EscalationHandoffBrief {
  target: string;
  identity: string;
  lane: string;
  decisionNeeded?: string;
  alternativesConsidered?: string[];
  evidence?: string | null;
  workCompleted?: string | null;
}

export function briefFromEscalationHandoff(
  row: Pick<
    EscalationHandoffRow,
    "target" | "decisionNeeded" | "alternativesConsidered" | "evidence" | "workCompleted"
  >,
): EscalationBrief {
  return {
    target: row.target,
    decisionNeeded: row.decisionNeeded,
    alternativesConsidered: row.alternativesConsidered ?? [],
    ...(row.evidence != null ? { evidence: row.evidence } : {}),
    ...(row.workCompleted != null ? { workCompleted: row.workCompleted } : {}),
  };
}

export function sameEscalationBrief(
  row: Pick<
    EscalationHandoffRow,
    "target" | "decisionNeeded" | "alternativesConsidered" | "evidence" | "workCompleted"
  >,
  brief: EscalationBrief,
): boolean {
  const stored = briefFromEscalationHandoff(row);
  return (
    stored.target === brief.target &&
    stored.decisionNeeded === brief.decisionNeeded &&
    JSON.stringify(stored.alternativesConsidered) === JSON.stringify(brief.alternativesConsidered) &&
    stored.evidence === brief.evidence &&
    stored.workCompleted === brief.workCompleted
  );
}

export async function readEscalationHandoff(
  client: EscalationHandoffClient,
  issueId: string,
): Promise<EscalationHandoffRow | null> {
  const row = await client.escalationHandoff.findUnique({ where: { issueId } });
  return (row as EscalationHandoffRow | null) ?? null;
}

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
    reportKey: string | null;
    cleanupLeaseId: string | null;
    cleanupClaimToken: string | null;
    cleanupAgentWorkIds: string[];
  },
): Promise<EscalationHandoffRow> {
  const data = {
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
    reportKey: input.reportKey,
    state: ESCALATION_HANDOFF_PENDING,
    cleanupLeaseId: input.cleanupLeaseId,
    cleanupClaimToken: input.cleanupClaimToken,
    cleanupAgentWorkIds: input.cleanupAgentWorkIds,
    appliedAt: null,
    consumedAt: null,
  };
  const row = await client.escalationHandoff.upsert({
    where: { issueId: input.issueId },
    create: { issueId: input.issueId, ...data },
    update: data,
  });
  return row as EscalationHandoffRow;
}

export function hasValidEscalationHandoffVersion(
  row: Pick<EscalationHandoffRow, "updatedAt">,
): boolean {
  return row.updatedAt instanceof Date && !Number.isNaN(row.updatedAt.getTime());
}

export function isEscalationHandoffClaimAcknowledged(
  row: EscalationHandoffRow,
  agentName: string,
  brief: EscalationBrief | null,
): boolean {
  return (
    row.identity === agentName &&
    row.state === ESCALATION_HANDOFF_APPLIED &&
    row.consumedAt == null &&
    hasValidEscalationHandoffVersion(row) &&
    brief !== null &&
    sameEscalationBrief(row, brief)
  );
}

// The expected row is the version checked before the claim. The CAS prevents
// an acknowledgment for one epoch from consuming a replacement epoch.
export async function markEscalationHandoffConsumed(
  client: EscalationHandoffClient | null | undefined,
  input: {
    issueId: string;
    agentName: string;
    brief: EscalationBrief | null;
    expectedRow: EscalationHandoffRow | null;
  },
): Promise<boolean> {
  if (!client?.escalationHandoff || !input.brief || !input.expectedRow) return false;
  const row = input.expectedRow;
  if (
    row.issueId !== input.issueId ||
    !isEscalationHandoffClaimAcknowledged(row, input.agentName, input.brief)
  ) {
    return false;
  }
  try {
    const result = await client.escalationHandoff.updateMany({
      where: {
        id: row.id,
        issueId: input.issueId,
        identity: input.agentName,
        consumedAt: null,
        state: ESCALATION_HANDOFF_APPLIED,
        updatedAt: row.updatedAt,
      },
      data: { consumedAt: new Date() },
    });
    return typeof result?.count === "number" && result.count > 0;
  } catch (error) {
    console.warn(
      `[escalation-outcome] could not mark the escalation hand-off consumed for ${input.issueId}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return false;
  }
}

/**
 * The outcome of an assignment-change invalidation:
 * - `revoked`: the hand-off (and, for a pending epoch, its report's dedupe
 *   stamp) now records the revocation.
 * - `not-applicable`: nothing needed revoking — no row, consumed, wrong
 *   state or version, or the change does not take the hand-off's identity.
 * - `failed`: a needed revocation could not be recorded. Write-path callers
 *   must not treat the assignment as recorded; read-path callers must defer.
 */
export type EscalationHandoffInvalidationOutcome = "revoked" | "not-applicable" | "failed";

/**
 * The read-and-decide half of an invalidation, split from the write so a
 * route that owns a fenced region can plan BEFORE the region and apply the
 * revocation INSIDE it, on the region's transaction client — making the
 * revocation and the ownership write one atomic unit. Callers without a
 * fenced region use the one-shot helper below instead.
 */
export type EscalationHandoffInvalidationPlan =
  | { kind: "not-applicable" }
  | { kind: "failed" }
  | { kind: "revoke"; row: EscalationHandoffRow; fenceVersion: boolean };

/**
 * Thrown inside a fenced region when a planned revocation could not be
 * recorded: the throw aborts the region, so the ownership write never runs
 * and the revocation rolls back with it.
 */
export class EscalationHandoffInvalidationWriteError extends Error {
  constructor() {
    super("The escalation hand-off invalidation could not be recorded");
    this.name = "EscalationHandoffInvalidationWriteError";
  }
}

// P2021: the hand-off table does not exist, so no row can need revoking.
// Fail open on schema drift — the same reading the claim route takes.
function isMissingHandoffTable(error: unknown): boolean {
  return (error as { code?: unknown } | null | undefined)?.code === "P2021";
}

interface InvalidationInput {
  issueId: string;
  grantedAgentName?: string | null;
  removedAgentNames?: string[] | null;
  expectedRow?: EscalationHandoffRow | null;
  expectedRowId?: string;
  expectedUpdatedAt?: Date;
}

export async function planEscalationHandoffInvalidation(
  client: EscalationHandoffClient | null | undefined,
  input: InvalidationInput,
): Promise<EscalationHandoffInvalidationPlan> {
  if (!client?.escalationHandoff) return { kind: "not-applicable" };
  const {
    issueId,
    grantedAgentName,
    removedAgentNames,
    expectedRow,
    expectedRowId,
    expectedUpdatedAt,
  } = input;
  if (grantedAgentName == null && (!removedAgentNames || removedAgentNames.length === 0)) {
    return { kind: "not-applicable" };
  }
  const hasVersionExpectation =
    expectedRow !== undefined || expectedRowId !== undefined || expectedUpdatedAt !== undefined;
  if (
    hasVersionExpectation &&
    expectedRow === undefined &&
    (expectedRowId === undefined || expectedUpdatedAt === undefined)
  ) {
    return { kind: "not-applicable" };
  }
  if (
    expectedRow !== undefined &&
    (!expectedRow ||
      expectedRow.issueId !== issueId ||
      !hasValidEscalationHandoffVersion(expectedRow))
  ) {
    return { kind: "not-applicable" };
  }
  let row: EscalationHandoffRow | null;
  try {
    row =
      expectedRow ??
      ((await client.escalationHandoff.findUnique({ where: { issueId } })) as EscalationHandoffRow | null);
  } catch (error) {
    if (isMissingHandoffTable(error)) {
      console.warn(
        `[escalation-outcome] the escalation hand-off table does not exist; assignment change for ${issueId} has no hand-off to revoke`,
      );
      return { kind: "not-applicable" };
    }
    console.warn(
      `[escalation-outcome] could not read the escalation hand-off for ${issueId}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return { kind: "failed" };
  }
  if (
    !row ||
    row.consumedAt != null ||
    (row.state !== ESCALATION_HANDOFF_PENDING && row.state !== ESCALATION_HANDOFF_APPLIED) ||
    (hasVersionExpectation && !hasValidEscalationHandoffVersion(row))
  ) {
    return { kind: "not-applicable" };
  }
  if (expectedRowId !== undefined && row.id !== expectedRowId) return { kind: "not-applicable" };
  if (
    expectedUpdatedAt !== undefined &&
    (!hasValidEscalationHandoffVersion({ updatedAt: expectedUpdatedAt }) ||
      row.updatedAt.getTime() !== expectedUpdatedAt.getTime())
  ) {
    return { kind: "not-applicable" };
  }
  const tookAway =
    (grantedAgentName != null && row.identity !== grantedAgentName) ||
    (removedAgentNames?.includes(row.identity) ?? false);
  if (!tookAway) return { kind: "not-applicable" };
  return { kind: "revoke", row, fenceVersion: hasVersionExpectation };
}

/**
 * Applies a planned revocation. A caller inside a fenced region passes the
 * region's transaction client, so the revocation commits with — or rolls back
 * with — the ownership write. `"failed"` means the caller must abort the
 * region instead of continuing to the ownership write.
 */
export async function applyEscalationHandoffInvalidationPlan(
  client: EscalationHandoffClient | null | undefined,
  plan: Extract<EscalationHandoffInvalidationPlan, { kind: "revoke" }>,
): Promise<"revoked" | "failed"> {
  if (!client?.escalationHandoff) return "failed";
  try {
    await client.escalationHandoff.update({
      where: plan.fenceVersion
        ? { id: plan.row.id, updatedAt: plan.row.updatedAt }
        : { id: plan.row.id },
      data: { state: ESCALATION_HANDOFF_REVOKED },
    });
    return "revoked";
  } catch (error) {
    console.warn(
      `[escalation-outcome] could not invalidate escalation hand-off for ${plan.row.issueId}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return "failed";
  }
}

/**
 * Best-effort fast-path stamp retiring a revoked pending epoch's report
 * retry. The revoked row is authoritative either way, so a failed stamp only
 * costs the retry its shortcut.
 */
export async function stampEscalationHandoffReportRevocation(
  client: EscalationHandoffClient | null | undefined,
  row: EscalationHandoffRow,
): Promise<void> {
  if (row.state !== ESCALATION_HANDOFF_PENDING || !row.reportKey) return;
  if (!client?.agentReportDedupe?.updateMany) return;
  try {
    await client.agentReportDedupe.updateMany({
      where: { agentName: row.sourceAgentName, idempotencyKey: row.reportKey },
      data: { escalationTransfer: { applied: false, reason: "assignment-revoked" } },
    });
  } catch (error) {
    // The revocation itself landed; the stamp is a fast-path cache and the
    // row's state is authoritative for the report retry either way.
    console.warn(
      `[escalation-outcome] revoked escalation hand-off for ${row.issueId} but could not stamp its report retry: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * Reconciles a failed fenced ownership write whose remote effect may have
 * landed: GitHub is not part of the region's transaction, so a failed PUT or
 * a failed COMMIT can leave the intended assignment live on GitHub while the
 * planned revocation rolled back. When the intended owner's label is live,
 * record the revocation durably so a keyed report replay sees the revoked row
 * and refuses instead of reinstalling the old destination. Best-effort by
 * contract: every failure path leaves the operator retry to converge.
 */
export async function reconcileEscalationHandoffInvalidation(
  client: EscalationHandoffClient | null | undefined,
  plan: EscalationHandoffInvalidationPlan,
  readLiveLabels: () => Promise<string[]>,
  intendedOwnerLabel: string,
): Promise<void> {
  if (plan.kind !== "revoke") return;
  let liveLabels: string[];
  try {
    liveLabels = await readLiveLabels();
  } catch (error) {
    console.warn(
      `[escalation-outcome] could not reconcile the hand-off revocation for ${plan.row.issueId} after a failed ownership write: ${error instanceof Error ? error.message : String(error)}`,
    );
    return;
  }
  if (!liveLabels.includes(intendedOwnerLabel)) return;
  const applied = await applyEscalationHandoffInvalidationPlan(client, plan);
  if (applied === "revoked") {
    console.warn(
      `[escalation-outcome] recorded the hand-off revocation for ${plan.row.issueId} after a failed ownership write left the intended assignment live`,
    );
    await stampEscalationHandoffReportRevocation(client, plan.row);
  }
}

export async function invalidateEscalationHandoffOnAssignmentChange(
  client: EscalationHandoffClient | null | undefined,
  input: InvalidationInput,
): Promise<EscalationHandoffInvalidationOutcome> {
  const plan = await planEscalationHandoffInvalidation(client, input);
  if (plan.kind !== "revoke") return plan.kind;
  const applied = await applyEscalationHandoffInvalidationPlan(client, plan);
  if (applied !== "revoked") return "failed";
  await stampEscalationHandoffReportRevocation(client, plan.row);
  return "revoked";
}

export function toEscalationHandoffTransport(row: EscalationHandoffBrief): EscalationHandoff | null {
  if (typeof row.identity !== "string" || row.identity.length === 0) return null;
  if (typeof row.lane !== "string" || row.lane.length === 0) return null;
  const parsed = parseEscalationBrief({
    target: row.target,
    decisionNeeded: row.decisionNeeded,
    alternativesConsidered: row.alternativesConsidered,
    evidence: row.evidence ?? undefined,
    workCompleted: row.workCompleted ?? undefined,
  });
  if (!parsed.ok) return null;
  return { ...parsed.brief, lane: row.lane, identity: row.identity };
}
