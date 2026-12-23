import { AGENT_PREFIX, STATUS_LABELS } from "@/types";
import { getLiveIssueLabels } from "@/lib/claim-gate";
import { updateIssueLabels } from "@/lib/github";
import { releaseAgentWorkByRecordedIds, releaseLeaseByRecordedClaim } from "@/lib/lease";
import { recordLifecycleEvent } from "@/lib/issue-lifecycle";
import { assertValidLaneForWrite } from "@/lib/lane-config";
import { fencedWriteTimeoutForCalls, withIssueMutationGuard } from "@/lib/issue-mutation-guard";
import {
  ESCALATION_HANDOFF_APPLIED,
  ESCALATION_HANDOFF_PENDING,
  ESCALATION_HANDOFF_REVOKED,
  briefFromEscalationHandoff,
  readEscalationHandoff,
  sameEscalationBrief,
  writeEscalationHandoff,
  type EscalationHandoffClient,
  type EscalationHandoffRow,
} from "@/lib/escalation-handoff";
import type { EscalationBrief } from "@/lib/escalation-outcome";
import type { EscalationTargetConfig } from "@/lib/escalation-target";

export interface EscalationTransferClient {
  issue: {
    findUnique: (args: any) => Promise<any>;
    update: (args: any) => Promise<unknown>;
  };
  issueLane: { create: (args: any) => Promise<unknown> };
  issueLifecycleEvent: {
    create: (args: any) => Promise<unknown>;
    upsert: (args: any) => Promise<unknown>;
  };
  escalationHandoff: EscalationHandoffClient["escalationHandoff"];
  lease: { findMany: (args: any) => Promise<any[]> };
  agentWork: { findMany: (args: any) => Promise<any[]> };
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
  sourceAgentName: string;
  target?: EscalationTargetConfig;
  brief: EscalationBrief;
  reportKey?: string | null;
}

export interface EscalationTransferResult {
  applied: boolean;
  reason?: string;
  lane?: string;
  identity?: string;
  outgoingAgent?: string | null;
  resumed?: boolean;
}

export function isTerminalEscalationTransferResult(
  result: EscalationTransferResult | undefined,
): result is EscalationTransferResult {
  return (
    result !== undefined &&
    (result.applied === true || result.reason === "assignment-revoked" || result.reason === "superseded")
  );
}

const LIVE_AGENT_WORK_STATES = ["CLAIMED", "IN_PROGRESS", "BLOCKED"];
const DONE_STATUS = "status/done";
const BLOCKED_STATUS = "status/blocked";
const READY_STATUS = "status/ready";
const STATUS_LABEL_SET = new Set<string>(STATUS_LABELS);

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
    return stored && typeof stored === "object" ? stored : null;
  } catch (error) {
    console.warn(
      `[escalation-transfer] could not re-read the stored transfer result for ${agentName}/${reportKey}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return null;
  }
}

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
  return work.length > 0 ? (work[0].agentName as string) : null;
}

function desiredLabels(liveLabels: string[], identity: string): string[] {
  return [
    ...liveLabels.filter((label) => !label.startsWith(AGENT_PREFIX) && !STATUS_LABEL_SET.has(label)),
    `${AGENT_PREFIX}${identity}`,
    READY_STATUS,
  ];
}

function destinationOwnsIssue(liveLabels: string[], identity: string): boolean {
  const agentLabels = liveLabels.filter((label) => label.startsWith(AGENT_PREFIX));
  return agentLabels.length === 1 && agentLabels[0] === `${AGENT_PREFIX}${identity}`;
}

function transferLabelsLanded(liveLabels: string[], identity: string): boolean {
  return (
    destinationOwnsIssue(liveLabels, identity) &&
    liveLabels.includes(READY_STATUS) &&
    !liveLabels.some((label) => STATUS_LABEL_SET.has(label) && label !== READY_STATUS)
  );
}

function appliedResult(row: EscalationHandoffRow, resumed: boolean): EscalationTransferResult {
  return {
    applied: true,
    lane: row.lane,
    identity: row.identity,
    outgoingAgent: row.sourceAgentName,
    resumed,
  };
}

async function finalizeTransferTx(
  tx: any,
  row: EscalationHandoffRow,
  labels: string[],
  resumed: boolean,
): Promise<EscalationTransferResult> {
  const now = new Date();
  const result = appliedResult(row, resumed);
  const marked = await tx.escalationHandoff.updateMany({
    where: { id: row.id, state: ESCALATION_HANDOFF_PENDING, updatedAt: row.updatedAt },
    data: { state: ESCALATION_HANDOFF_APPLIED, appliedAt: now },
  });
  if (marked.count !== 1) throw new Error("escalation hand-off changed during transfer");

  await tx.issue.update({
    where: { id: row.issueId },
    data: { labels, currentLane: row.lane, lastSyncedAt: now },
  });
  await tx.issueLane.create({
    data: {
      issueId: row.issueId,
      lane: row.lane,
      confidence: "high",
      reason: `escalation transfer to ${row.identity}`,
      model: "escalation-transfer",
    },
  });
  const brief = briefFromEscalationHandoff(row);
  await recordLifecycleEvent(tx, {
    issueId: row.issueId,
    repoFullName: row.repoFullName,
    issueNumber: row.issueNumber,
    kind: "escalated",
    source: "agent-report",
    actor: row.sourceAgentName,
    agentName: row.sourceAgentName,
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
      lane: row.lane,
      identity: row.identity,
      outgoingAgent: row.sourceAgentName,
    },
  });
  if (row.reportKey && tx.agentReportDedupe?.updateMany) {
    await tx.agentReportDedupe.updateMany({
      where: { agentName: row.sourceAgentName, idempotencyKey: row.reportKey },
      data: { escalationTransfer: result },
    });
  }
  return result;
}

export async function applyEscalationTransfer(
  input: EscalationTransferInput,
): Promise<EscalationTransferResult> {
  const { prisma, issueId, sourceAgentName, target, brief } = input;
  const issue = await prisma.issue.findUnique({ where: { id: issueId } });
  if (!issue) return { applied: false, reason: "issue-not-tracked" };
  if (issue.state !== "open") return { applied: false, reason: "issue-not-open" };

  const reportKey = typeof input.reportKey === "string" && input.reportKey.length > 0 ? input.reportKey : null;
  const guarded = await withIssueMutationGuard(
    { issueId, operation: "escalation-transfer", agentName: sourceAgentName },
    async (_tx, context) => {
      if (reportKey) {
        const stored = await readStoredEscalationTransferResult(prisma, sourceAgentName, reportKey);
        if (stored && isTerminalEscalationTransferResult(stored)) {
          return { complete: true, value: { ...stored, resumed: true } };
        }
      }

      const existing = await readEscalationHandoff(prisma, issueId);
      let row: EscalationHandoffRow | null = null;
      let resuming = false;
      let unkeyedAppliedReplay = false;
      let supersededEpoch: { agentName: string; reportKey: string } | null = null;

      if (
        existing?.state === ESCALATION_HANDOFF_APPLIED &&
        reportKey &&
        existing.reportKey === reportKey &&
        existing.sourceAgentName === sourceAgentName
      ) {
        return { complete: true, value: appliedResult(existing, true) };
      }
      if (
        existing?.state === ESCALATION_HANDOFF_REVOKED &&
        reportKey &&
        existing.reportKey === reportKey &&
        existing.sourceAgentName === sourceAgentName
      ) {
        return { complete: true, value: { applied: false, reason: "assignment-revoked", resumed: true } };
      }
      if (existing?.state === ESCALATION_HANDOFF_REVOKED && reportKey === null) {
        return { complete: true, value: { applied: false, reason: "issue-busy" } };
      }

      if (existing?.state === ESCALATION_HANDOFF_PENDING) {
        const sameEpoch =
          existing.sourceAgentName === sourceAgentName &&
          sameEscalationBrief(existing, brief) &&
          (reportKey !== null
            ? existing.reportKey === reportKey
            : existing.reportKey === null);
        if (sameEpoch) {
          row = existing;
          resuming = true;
        } else {
          const canSupersede =
            reportKey !== null &&
            existing.reportKey !== null &&
            existing.sourceAgentName === sourceAgentName &&
            existing.reportKey !== reportKey;
          if (!canSupersede) return { complete: true, value: { applied: false, reason: "issue-busy" } };
          supersededEpoch = { agentName: existing.sourceAgentName, reportKey: existing.reportKey! };
        }
      } else if (existing?.state === ESCALATION_HANDOFF_APPLIED && existing.consumedAt == null) {
        unkeyedAppliedReplay =
          reportKey === null &&
          existing.reportKey == null &&
          existing.sourceAgentName === sourceAgentName &&
          sameEscalationBrief(existing, brief);
        if (!unkeyedAppliedReplay) return { complete: true, value: { applied: false, reason: "issue-busy" } };
      } else if (existing && existing.state !== ESCALATION_HANDOFF_REVOKED && existing.consumedAt == null) {
        return { complete: true, value: { applied: false, reason: "issue-busy" } };
      }

      let liveLabels: string[];
      try {
        liveLabels = await getLiveIssueLabels(input.repoFullName, input.issueNumber);
      } catch {
        return { complete: true, value: { applied: false, reason: "live-labels-unavailable" } };
      }
      if (liveLabels.includes(DONE_STATUS) || liveLabels.includes(BLOCKED_STATUS)) {
        return { complete: true, value: { applied: false, reason: "issue-not-claimable" } };
      }

      if (unkeyedAppliedReplay && existing) {
        if (transferLabelsLanded(liveLabels, existing.identity)) {
          return { complete: true, value: appliedResult(existing, true) };
        }
        return { complete: true, value: { applied: false, reason: "issue-busy" } };
      }

      if (supersededEpoch && existing && liveLabels.includes(`${AGENT_PREFIX}${existing.identity}`)) {
        return { complete: true, value: { applied: false, reason: "issue-busy" } };
      }

      let lane: string;
      let identity: string;
      let escalationTarget: string;
      if (resuming && row) {
        lane = row.lane;
        identity = row.identity;
        escalationTarget = row.target;
      } else {
        if (!target) return { complete: true, value: { applied: false, reason: "target-unavailable" } };
        try {
          const resolved = assertValidLaneForWrite(target.lane);
          if (typeof resolved !== "string") throw new Error("lane did not resolve");
          lane = resolved;
        } catch {
          return { complete: true, value: { applied: false, reason: "lane-not-configured" } };
        }
        identity = target.identity;
        escalationTarget = target.target;
      }

      const labels = desiredLabels(liveLabels, identity);
      const destinationRecovery = resuming && row && destinationOwnsIssue(liveLabels, row.identity);
      if (row && destinationRecovery && transferLabelsLanded(liveLabels, identity)) {
        const finalized = await context.runFencedRemoteWrite(
          async (tx) => finalizeTransferTx(tx, row!, labels, true),
          { timeoutMs: fencedWriteTimeoutForCalls(1) },
        );
        if (finalized.status === "guard-lost") {
          return { complete: true, value: { applied: false, reason: "guard-lost" } };
        }
        return { complete: true, value: finalized.value };
      }

      if (!destinationRecovery) {
        const sourceLabel = `${AGENT_PREFIX}${sourceAgentName}`;
        const incomingLabel = `${AGENT_PREFIX}${identity}`;
        const agentLabels = liveLabels.filter((label) => label.startsWith(AGENT_PREFIX));
        if (!liveLabels.includes(sourceLabel)) {
          return { complete: true, value: { applied: false, reason: "not-assigned" } };
        }
        if (agentLabels.some((label) => label !== sourceLabel && label !== incomingLabel)) {
          return { complete: true, value: { applied: false, reason: "ownership-conflict" } };
        }
      }

      const foreignClaim = await findForeignLiveClaim(
        prisma,
        issueId,
        sourceAgentName,
        destinationRecovery ? identity : null,
      );
      if (foreignClaim) return { complete: true, value: { applied: false, reason: "foreign-claim" } };

      let cleanupLeaseId: string | null = null;
      let cleanupClaimToken: string | null = null;
      let cleanupAgentWorkIds: string[] = [];
      if (resuming && row) {
        cleanupLeaseId = row.cleanupLeaseId ?? null;
        cleanupClaimToken = row.cleanupClaimToken ?? null;
        cleanupAgentWorkIds = row.cleanupAgentWorkIds ?? [];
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
        cleanupAgentWorkIds = work.map((entry: any) => entry.id as string);
      }

      if (!resuming) {
        row = await prisma.$transaction(async (tx) => {
          const written = await writeEscalationHandoff(tx, {
            issueId,
            repoFullName: input.repoFullName,
            issueNumber: input.issueNumber,
            sourceAgentName,
            target: escalationTarget,
            identity,
            lane,
            brief,
            reportKey,
            cleanupLeaseId,
            cleanupClaimToken,
            cleanupAgentWorkIds,
          });
          if (supersededEpoch && tx.agentReportDedupe?.updateMany) {
            await tx.agentReportDedupe.updateMany({
              where: { agentName: supersededEpoch.agentName, idempotencyKey: supersededEpoch.reportKey },
              data: { escalationTransfer: { applied: false, reason: "superseded" } },
            });
          }
          return written;
        });
      }
      if (!row) return { complete: true, value: { applied: false, reason: "transfer-failed" } };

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

      let writeFailed = false;
      const written = await context.runFencedRemoteWrite(
        async (tx) => {
          try {
            await updateIssueLabels(input.repoFullName, input.issueNumber, labels);
          } catch {
            writeFailed = true;
            return null;
          }
          return finalizeTransferTx(tx, row!, labels, resuming);
        },
        { timeoutMs: fencedWriteTimeoutForCalls(1) },
      );
      if (written.status === "guard-lost") {
        return { complete: true, value: { applied: false, reason: "guard-lost" } };
      }
      if (writeFailed || !written.value) {
        return { complete: true, value: { applied: false, reason: "github-label-write-failed" } };
      }
      return { complete: true, value: written.value };
    },
  );

  if (guarded.status === "busy") return { applied: false, reason: "issue-busy" };
  return guarded.value;
}
