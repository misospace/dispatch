/**
 * Read-only "Needs Attention" collector (#1541).
 *
 * Loads the authoritative rows behind the projection in
 * `@/lib/needs-attention` from Dispatch's Postgres cache — only findMany
 * selects, never a write, never a forge call. Deriving the view must not
 * mutate queue state: attention is a presentation stage, and the underlying
 * records (PR-fix marks, execution states, ownership intents, no-PR parks)
 * stay the sole source of truth.
 */
import { prisma } from "@/lib/prisma";
import { laneMatchesConfigured } from "@/lib/lane-config";
import { getExplicitEscalationLane } from "@/lib/pr-fix-queue/escalation-lane";
import { prFixWorkerAgentIdentitySet } from "@/lib/pr-fix-queue/handout-ownership";
import {
  computeNeedsAttention,
  type NeedsAttentionSnapshot,
  type UnownedEscalationAttentionRow,
} from "@/lib/needs-attention";

/**
 * The one #1713 deferral that needs an operator: every other reason retries on
 * the next settled follow-up (a run in flight, a concurrent lane change).
 */
const DEFERRAL_REASON_CLAIMANT_UNRESOLVED = "claimant-unresolved";

/** Case-insensitive (repo, issue number) key, matching the #1145 repo-casing rule. */
function issueKey(repo: string, issueNumber: number): string {
  return `${repo.toLowerCase()}#${issueNumber}`;
}

export async function collectNeedsAttentionSnapshot(
  now = new Date(),
): Promise<NeedsAttentionSnapshot> {
  // A deployment with no explicit escalation lane runs no #1713 demotion, so no
  // row can carry the stamp and nothing joins (the same explicitness rule the
  // demotion itself applies).
  const escalationLane = getExplicitEscalationLane();
  const [prFixRows, executionRows, intentRows, noPrRows, holdRows] = await Promise.all([
    prisma.prFixQueueItem.findMany({
      // Only the two statuses a human can unblock are candidates; QUEUED/
      // WAITING_EXTERNAL etc. are bounded automated states and are filtered
      // again (defensively) by the pure derivation.
      where: { status: { in: ["BLOCKED", "PARKED"] } },
      select: {
        id: true,
        repo: true,
        pr: true,
        issue: true,
        url: true,
        title: true,
        status: true,
        lane: true,
        type: true,
        outcome: true,
        decisionDetail: true,
        queuedAt: true,
      },
    }),
    prisma.agentExecution.findMany({
      where: { executionState: "AWAITING_REVIEW", endedAt: null },
      select: {
        id: true,
        agentName: true,
        executionState: true,
        endedAt: true,
        startedAt: true,
        lastObservedAt: true,
        workRefUrl: true,
        pullRequestNumber: true,
        summary: true,
      },
    }),
    // §8.7 fail-closed parks (#1254): pending intents whose bounded forge
    // retries are exhausted (`parkedAt` set) wait for the operator.
    prisma.ownershipReleaseIntent.findMany({
      where: { phase: "pending", parkedAt: { not: null } },
      select: {
        id: true,
        agentName: true,
        agentLabel: true,
        phase: true,
        parkedAt: true,
        issue: {
          select: {
            number: true,
            title: true,
            url: true,
            repository: { select: { fullName: true } },
          },
        },
      },
    }),
    // Live no-PR-conclusion parks (#1506): one per issue, cleared only by an
    // operator or an issue content edit.
    prisma.noPrConclusion.findMany({
      select: {
        id: true,
        agentName: true,
        outcome: true,
        summary: true,
        createdAt: true,
        issue: {
          select: {
            number: true,
            title: true,
            url: true,
            repository: { select: { fullName: true } },
          },
        },
      },
    }),
    // #1797: escalation rows whose #1713 demotion deferred for a missing
    // claimant. "ESCALATED" is the same literal the demotion's own CAS pins, and
    // REBASE rows are outside its transfer set (#1327), so neither is inferred
    // here — this mirrors the demotion's transfer set exactly.
    prisma.prFixQueueItem.findMany({
      where: {
        lane: "ESCALATED",
        type: { not: "REBASE" },
        demotionDeferredReason: DEFERRAL_REASON_CLAIMANT_UNRESOLVED,
        demotionDeferredAt: { not: null },
      },
      select: {
        id: true,
        repo: true,
        pr: true,
        issue: true,
        claimant: true,
        claimantSource: true,
        demotionDeferredAt: true,
        demotionDeferredIssue: true,
      },
    }),
  ]);

  // The deferral only holds an issue that is STILL escalation-classified, so the
  // row is joined to its issue and the issue's live lane decides: an operator
  // re-classification, or a later demotion that did land, drops the item on the
  // next read. The stamp names the held issue when the row's stored `issue` is
  // null (the demotion input knows the issue, the row may not), so the stamp
  // wins: it is the issue the demotion actually held. A row with neither stays
  // dropped — there is no known issue to show.
  const targets = holdRows.flatMap((row) => {
    const issueNumber = row.demotionDeferredIssue ?? row.issue;
    return row.demotionDeferredAt != null && issueNumber != null
      ? [
          {
            id: row.id,
            repo: row.repo,
            pr: row.pr,
            claimant: row.claimant,
            claimantSource: row.claimantSource,
            deferredAt: row.demotionDeferredAt,
            issueNumber,
          },
        ]
      : [];
  });
  const unownedEscalations: UnownedEscalationAttentionRow[] = [];
  if (escalationLane && targets.length > 0) {
    const issues = await prisma.issue.findMany({
      where: {
        repository: { fullName: { in: [...new Set(targets.map((t) => t.repo))], mode: "insensitive" } },
        number: { in: [...new Set(targets.map((t) => t.issueNumber))] },
      },
      select: {
        number: true,
        title: true,
        url: true,
        currentLane: true,
        repository: { select: { fullName: true } },
      },
    });
    const heldBy = new Map(
      issues
        .filter((issue) => laneMatchesConfigured(issue.currentLane, escalationLane.id))
        .map((issue) => [
          issueKey(issue.repository.fullName, issue.number),
          {
            number: issue.number,
            repoFullName: issue.repository.fullName,
            title: issue.title,
            url: issue.url,
          },
        ]),
    );
    for (const target of targets) {
      const issue = heldBy.get(issueKey(target.repo, target.issueNumber));
      if (issue) unownedEscalations.push({ ...target, issue });
    }
  }

  return computeNeedsAttention({
    now,
    unownedEscalations,
    workerAgents: prFixWorkerAgentIdentitySet(),
    prFixItems: prFixRows.map((row) => ({
      id: row.id,
      repo: row.repo,
      pr: row.pr,
      issue: row.issue,
      url: row.url,
      title: row.title,
      status: row.status,
      lane: row.lane,
      type: row.type,
      outcome: row.outcome,
      decisionDetail: row.decisionDetail,
      queuedAt: row.queuedAt,
    })),
    agentExecutions: executionRows.map((row) => ({
      id: row.id,
      agentName: row.agentName,
      executionState: row.executionState,
      endedAt: row.endedAt,
      startedAt: row.startedAt,
      lastObservedAt: row.lastObservedAt,
      workRefUrl: row.workRefUrl,
      pullRequestNumber: row.pullRequestNumber,
      summary: row.summary,
    })),
    ownershipIntents: intentRows.map((row) => ({
      id: row.id,
      agentName: row.agentName,
      agentLabel: row.agentLabel,
      phase: row.phase,
      parkedAt: row.parkedAt,
      issue: row.issue
        ? {
            number: row.issue.number,
            repoFullName: row.issue.repository.fullName,
            title: row.issue.title,
            url: row.issue.url,
          }
        : null,
    })),
    noPrConclusions: noPrRows.map((row) => ({
      id: row.id,
      agentName: row.agentName,
      outcome: row.outcome,
      summary: row.summary,
      createdAt: row.createdAt,
      issue: row.issue
        ? {
            number: row.issue.number,
            repoFullName: row.issue.repository.fullName,
            title: row.issue.title,
            url: row.issue.url,
          }
        : null,
    })),
  });
}
