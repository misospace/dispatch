import { AGENT_PREFIX } from "@/types";
import { getLiveIssueLabels } from "@/lib/claim-gate";
import { addIssueLabel, removeIssueLabel } from "@/lib/github";
import { releaseAgentWorkByAgentAndIssue, releaseLeaseByAgentAndIssue } from "@/lib/lease";
import { recordLifecycleEvent } from "@/lib/issue-lifecycle";
import { assertValidLaneForWrite } from "@/lib/lane-config";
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
  $transaction: <T>(fn: (tx: any) => Promise<T>) => Promise<T>;
}

export interface EscalationTransferInput {
  prisma: EscalationTransferClient;
  issueId: string;
  repoFullName: string;
  issueNumber: number;
  /** The reporting agent (the outgoing claimant). */
  sourceAgentName: string;
  target: EscalationTargetConfig;
  brief: EscalationBrief;
}

export interface EscalationTransferResult {
  applied: boolean;
  /** Present when `applied` is false. */
  reason?: string;
  lane?: string;
  identity?: string;
  /** The outgoing claimant, or null when the issue carried no `agent/*` label. */
  outgoingAgent?: string | null;
}

/**
 * Apply one escalation transfer.
 *
 * The order matters: the live labels are read BEFORE any write (the cache can
 * lag GitHub), the GitHub writes come before the local mirror (the mirror must
 * never claim a label the forge does not carry), and the local mirror and its
 * evidence row commit together.
 */
export async function applyEscalationTransfer(
  input: EscalationTransferInput,
): Promise<EscalationTransferResult> {
  const { prisma, issueId, repoFullName, issueNumber, sourceAgentName, target, brief } = input;

  const issue = await prisma.issue.findUnique({ where: { id: issueId } });
  if (!issue) {
    return { applied: false, reason: "issue-not-tracked" };
  }
  if (issue.state !== "open") {
    return { applied: false, reason: "issue-not-open" };
  }

  let liveLabels: string[];
  try {
    liveLabels = await getLiveIssueLabels(repoFullName, issueNumber);
  } catch {
    return { applied: false, reason: "live-labels-unavailable" };
  }

  const incomingLabel = `${AGENT_PREFIX}${target.identity}`;
  const outgoingAgentLabels = liveLabels.filter((label) => label.startsWith(AGENT_PREFIX));
  // The labels this transfer takes off the issue. The incoming label stays
  // when the escalation identity already holds the claim (a retry, or a
  // half-applied transfer).
  const removedAgentLabels = outgoingAgentLabels.filter((label) => label !== incomingLabel);
  const removedAgentNames = removedAgentLabels.map((label) => label.slice(AGENT_PREFIX.length));
  const outgoingAgent = removedAgentNames.length > 0 ? removedAgentNames[0] : null;

  let lane: string;
  try {
    const resolved = assertValidLaneForWrite(target.lane);
    if (typeof resolved !== "string") throw new Error(`lane "${target.lane}" did not resolve`);
    lane = resolved;
  } catch {
    return { applied: false, reason: "lane-not-configured" };
  }

  // Additive GitHub writes only: a whole-label-set write would revert every
  // label change made on GitHub since the last sync.
  try {
    for (const label of removedAgentLabels) {
      await removeIssueLabel(repoFullName, issueNumber, label);
    }
    if (!liveLabels.includes(incomingLabel)) {
      await addIssueLabel(repoFullName, issueNumber, incomingLabel);
    }
  } catch {
    return { applied: false, reason: "github-label-write-failed" };
  }

  // The outgoing claimants' local claim records are released so the new owner
  // can take the issue: a live lease keeps the item out of the queue for every
  // other agent. The reporting agent is released too — it holds the lease even
  // when another agent's label was the one on the issue.
  const releasedAgents = new Set([sourceAgentName, ...removedAgentNames]);
  for (const released of releasedAgents) {
    await releaseLeaseByAgentAndIssue(released, issueId);
    await releaseAgentWorkByAgentAndIssue(released, issueId);
  }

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
        reason: `escalation transfer to ${target.identity}`,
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
        identity: target.identity,
        outgoingAgent,
      },
    });
  });

  return {
    applied: true,
    lane,
    identity: target.identity,
    outgoingAgent,
  };
}
