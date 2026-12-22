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

export async function invalidateEscalationHandoffOnAssignmentChange(
  client: EscalationHandoffClient | null | undefined,
  input: {
    issueId: string;
    grantedAgentName?: string | null;
    removedAgentNames?: string[] | null;
    expectedRow?: EscalationHandoffRow | null;
    expectedRowId?: string;
    expectedUpdatedAt?: Date;
  },
): Promise<boolean> {
  if (!client?.escalationHandoff) return false;
  const {
    issueId,
    grantedAgentName,
    removedAgentNames,
    expectedRow,
    expectedRowId,
    expectedUpdatedAt,
  } = input;
  if (grantedAgentName == null && (!removedAgentNames || removedAgentNames.length === 0)) return false;
  const hasVersionExpectation =
    expectedRow !== undefined || expectedRowId !== undefined || expectedUpdatedAt !== undefined;
  if (
    hasVersionExpectation &&
    expectedRow === undefined &&
    (expectedRowId === undefined || expectedUpdatedAt === undefined)
  ) {
    return false;
  }
  if (
    expectedRow !== undefined &&
    (!expectedRow ||
      expectedRow.issueId !== issueId ||
      !hasValidEscalationHandoffVersion(expectedRow))
  ) {
    return false;
  }
  try {
    const row =
      expectedRow ??
      ((await client.escalationHandoff.findUnique({ where: { issueId } })) as EscalationHandoffRow | null);
    if (
      !row ||
      row.consumedAt != null ||
      (row.state !== ESCALATION_HANDOFF_PENDING && row.state !== ESCALATION_HANDOFF_APPLIED) ||
      (hasVersionExpectation && !hasValidEscalationHandoffVersion(row))
    ) {
      return false;
    }
    if (expectedRowId !== undefined && row.id !== expectedRowId) return false;
    if (
      expectedUpdatedAt !== undefined &&
      (!hasValidEscalationHandoffVersion({ updatedAt: expectedUpdatedAt }) ||
        row.updatedAt.getTime() !== expectedUpdatedAt.getTime())
    ) {
      return false;
    }
    const tookAway =
      (grantedAgentName != null && row.identity !== grantedAgentName) ||
      (removedAgentNames?.includes(row.identity) ?? false);
    if (!tookAway) return false;

    await client.escalationHandoff.update({
      where: hasVersionExpectation ? { id: row.id, updatedAt: row.updatedAt } : { id: row.id },
      data: { state: ESCALATION_HANDOFF_REVOKED },
    });
    if (row.state === ESCALATION_HANDOFF_PENDING && row.reportKey && client.agentReportDedupe?.updateMany) {
      await client.agentReportDedupe.updateMany({
        where: { agentName: row.sourceAgentName, idempotencyKey: row.reportKey },
        data: { escalationTransfer: { applied: false, reason: "assignment-revoked" } },
      });
    }
    return true;
  } catch (error) {
    console.warn(
      `[escalation-outcome] could not invalidate escalation hand-off for ${issueId}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return false;
  }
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
