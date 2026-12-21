import { prisma, asPrFixQueueClient } from "@/lib/prisma";
import { buildAgentQueue } from "@/lib/agent-queue";
import { listQueuedPrFixItems, toAgentQueuePrFixItem } from "@/lib/pr-fix-queue";
import { findLeasedIssueIds } from "@/lib/lease";
import { parseExcludedLabels } from "@/lib/config";
import { resolveRequestLane, getLaneIds, prFixLaneForRequest } from "@/lib/lane-config";
import { dependencyKey } from "@/lib/issue-dependencies";
import { normalizePrFixType } from "@/types";
import {
  ADMISSION_ISSUE_SELECT,
  evaluateQueueAdmission,
  getQueueAdmissionMode,
  loadAdmissionRuns,
  type AdmissionIssueState,
  type QueueAdmissionMode,
} from "@/lib/queue-admission";
import {
  getNoPrConclusionMode,
  loadLiveNoPrConclusions,
  toNoPrConclusionMark,
  type NoPrConclusionRow,
} from "@/lib/no-pr-conclusion";
import {
  blockedExternalParkThreshold,
  getBlockedExternalParkMode,
  loadLiveBlockedExternalParks,
  toBlockedExternalParkMark,
  type BlockedExternalParkRow,
} from "@/lib/blocked-external-park";
import type { RankedIssue } from "@/lib/agent-queue";
import type { EscalationHandoff } from "@/lib/agent-task";
import {
  MAX_ESCALATION_ALTERNATIVES,
  MAX_ESCALATION_ALTERNATIVE_LENGTH,
  MAX_ESCALATION_DECISION_LENGTH,
  MAX_ESCALATION_EVIDENCE_LENGTH,
  MAX_ESCALATION_TARGET_LENGTH,
  MAX_ESCALATION_WORK_COMPLETED_LENGTH,
} from "@/lib/escalation-outcome";

/**
 * Parameters for fetching the agent queue.
 */
export interface AgentQueueFetchParams {
  /** Agent name (used for lease exclusion and ranking) */
  agentName: string;
  /** Raw lane filter from query string (may be null/undefined) */
  lane: string | null;
  /** Whether to exclude decomposed audit parents */
  excludeDecomposed: boolean;
  /** Whether to include issues claimed by other agents */
  includeClaimed: boolean;
  /** Whether to include Renovate issues */
  includeRenovate: boolean;
  /**
   * #1532: rebase-only intake. When set, the fetch serves ONLY the queued
   * mechanical-rebase items: no issue queue is read at all, so implementation
   * work can never be served in this mode.
   */
  rebaseOnly?: boolean;
}

/**
 * Result of fetching the agent queue data.
 */
export interface AgentQueueFetchResult {
  /** Resolved lane id (after alias resolution), or null if no lane was provided */
  resolvedLane: string | null;
  /** Whether the lane is valid (false if an invalid lane was provided) */
  laneValid: boolean;
  /**
   * Ranked and filtered issue queue: what implementation pickup may take.
   * In enforce mode, issues withheld by grooming admission (#1065) are not here.
   */
  rankedQueue: RankedIssue[];
  /**
   * The ranked queue before admission and no-PR-conclusion filtering, in the
   * same order. Equal to rankedQueue unless admission or the #1506 park is
   * enforced; linked-PR follow-up routing scans this so it is unaffected by
   * issue admission and by conclusion parks.
   */
  fullQueue: RankedIssue[];
  /**
   * Issues withheld from pickup (enforce modes only): admission-withheld
   * entries carrying `admission`, issues parked by a terminal no-PR
   * conclusion carrying `noPrConclusion`, and issues parked by repeated
   * blocked-external settlements carrying `blockedExternalPark` (#1562).
   */
  withheldQueue: RankedIssue[];
  /** The grooming admission mode this fetch ran under. */
  admissionMode: QueueAdmissionMode;
  /** PR fix queue items */
  prFixItems: ReturnType<typeof toAgentQueuePrFixItem>[];
  /** Available lane ids for error messages */
  availableLanes: string[];
}

/**
 * Build the escalation hand-off from an `escalated` lifecycle event's
 * metadata.
 *
 * The metadata is untrusted JSON: a row written by an older or by hand can
 * carry anything, so a missing or non-string field — or a field past the
 * bound the writer enforced — means NO hand-off at all rather than a
 * half-built one.
 */
function escalationHandoffFrom(metadata: unknown): EscalationHandoff | null {
  if (metadata === null || typeof metadata !== "object" || Array.isArray(metadata)) return null;
  const record = metadata as Record<string, unknown>;
  const { target, decisionNeeded, lane, identity } = record;
  if (
    typeof target !== "string" ||
    typeof decisionNeeded !== "string" ||
    typeof lane !== "string" ||
    typeof identity !== "string"
  ) {
    return null;
  }
  if (
    target.length > MAX_ESCALATION_TARGET_LENGTH ||
    decisionNeeded.length > MAX_ESCALATION_DECISION_LENGTH ||
    lane.length > MAX_ESCALATION_TARGET_LENGTH ||
    identity.length > MAX_ESCALATION_TARGET_LENGTH
  ) {
    return null;
  }
  const alternativesConsidered = Array.isArray(record.alternativesConsidered)
    ? record.alternativesConsidered
        .filter((entry): entry is string => typeof entry === "string")
        .slice(0, MAX_ESCALATION_ALTERNATIVES)
        .filter((entry) => entry.length <= MAX_ESCALATION_ALTERNATIVE_LENGTH)
    : [];
  const handoff: EscalationHandoff = {
    target,
    decisionNeeded,
    alternativesConsidered,
    lane,
    identity,
  };
  if (typeof record.evidence === "string" && record.evidence.length <= MAX_ESCALATION_EVIDENCE_LENGTH) {
    handoff.evidence = record.evidence;
  }
  if (
    typeof record.workCompleted === "string" &&
    record.workCompleted.length <= MAX_ESCALATION_WORK_COMPLETED_LENGTH
  ) {
    handoff.workCompleted = record.workCompleted;
  }
  return handoff;
}

/**
 * Attach the live escalation hand-off to the ranked items (#1917).
 *
 * The hand-out is consumed by the claim that follows the escalation, so an
 * issue whose latest claim is NEWER than its latest escalation carries no
 * brief.
 *
 * The read is bounded by the number of ESCALATIONS, not by the length of the
 * queue's claim history: escalations are rare, and a claim table read over
 * every fetched issue would pull a row per past claim on every worker poll.
 *
 * A failed read must not break the poll: the queue degrades to today's
 * behavior (no brief) and the worker receives the item without one.
 */
async function attachEscalationHandoffs(items: RankedIssue[]): Promise<void> {
  const issueIds = items
    .map((item) => item.issueId)
    .filter((issueId): issueId is string => typeof issueId === "string" && issueId.length > 0);
  if (issueIds.length === 0) return;

  try {
    const escalations = await prisma.issueLifecycleEvent.findMany({
      where: { issueId: { in: issueIds }, kind: "escalated" },
      orderBy: [{ occurredAt: "desc" }, { createdAt: "desc" }],
      select: { issueId: true, occurredAt: true, metadata: true },
    });
    if (escalations.length === 0) return;

    // The list is newest-first, so the FIRST row of an issue is its latest
    // escalation.
    const latest = new Map<string, { occurredAt: Date; metadata: unknown }>();
    for (const event of escalations) {
      if (!latest.has(event.issueId)) {
        latest.set(event.issueId, { occurredAt: event.occurredAt, metadata: event.metadata });
      }
    }

    const consumed = await prisma.issueLifecycleEvent.findMany({
      where: {
        OR: [...latest].map(([issueId, entry]) => ({
          issueId,
          kind: "claim",
          occurredAt: { gt: entry.occurredAt },
        })),
      },
      select: { issueId: true },
    });
    const consumedIssueIds = new Set(consumed.map((row) => row.issueId));

    for (const item of items) {
      if (!item.issueId) continue;
      const entry = latest.get(item.issueId);
      if (!entry || consumedIssueIds.has(item.issueId)) continue;
      const handoff = escalationHandoffFrom(entry.metadata);
      if (handoff) item.escalation = handoff;
    }
  } catch (error) {
    console.warn(
      `[escalation-outcome] escalation hand-off read failed; this poll carries no brief: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * Fetch and build the agent queue data shared by `/queue` and `/next-task` routes.
 *
 * This function:
 * 1. Fetches all open issues from enabled repos
 * 2. Filters out issues leased by other agents
 * 3. Builds a ranked issue queue via `buildAgentQueue`, which owns the
 *    Renovate exclusion (honoring `includeRenovate`) and excluded-label
 *    filtering — no issue-level filtering happens at the DB layer
 * 4. Lists queued PR fix items
 *
 * Lane resolution uses `resolveRequestLane` which handles alias mapping.
 */
export async function fetchAgentQueueData(
  params: AgentQueueFetchParams,
): Promise<AgentQueueFetchResult> {
  const { agentName, lane, excludeDecomposed, includeClaimed, includeRenovate, rebaseOnly = false } = params;
  const admissionMode = getQueueAdmissionMode();
  // Renovate exclusion is intentionally NOT applied at the DB level here.
  // `buildAgentQueue` owns that decision (via the `includeRenovate` option and
  // the shared `isRenovateIssue` criteria in issue-filters.ts), so filtering
  // here would silently override includeRenovate=true.
  const issueWhere: Record<string, unknown> = {
    state: "open",
    repository: { enabled: true },
  };

  // Resolve and validate the request lane through the configured-lane helpers
  // BEFORE filtering PR-fix work. The PR-fix queue uses its own internal enum,
  // so we derive the PR-fix lane from the already-resolved configured lane's
  // role rather than feeding the raw request lane to `normalizePrFixLane`
  // (which would coerce unknown/custom lane ids to `NEEDS_HUMAN` and silently
  // hide queued PR-fix work — #1046).
  const resolvedLane = resolveRequestLane(lane?.toLowerCase());
  const availableLanes = getLaneIds();
  // An invalid request must not run the unfiltered PR-fix lookup (or any queue fetch).
  if (lane && resolvedLane === null) {
    return {
      resolvedLane,
      laneValid: false,
      rankedQueue: [],
      fullQueue: [],
      withheldQueue: [],
      admissionMode,
      prFixItems: [],
      availableLanes,
    };
  }
  const prFixLane = prFixLaneForRequest(resolvedLane);

  // #1532: rebase-only intake reads the PR-fix queue WITHOUT a lane filter
  // and keeps only the mechanical rebase lane. The mechanical rebase lane is
  // not issue-classified work (it is the declared #1503 mechanical
  // exception), so a rebase-only consumer sees REBASE items whatever lane
  // its own configuration has — the lane filter would otherwise hide the
  // only work it is allowed to take.
  //
  // It also reads NO issue queue at all: the open-issue query, the lease
  // query, the grooming admission, and the no-PR-conclusion park read are
  // skipped, so `rankedQueue` / `fullQueue` / `withheldQueue` are empty and
  // implementation work can never be served in this mode.
  if (rebaseOnly) {
    const rebaseItemsRaw = await listQueuedPrFixItems(asPrFixQueueClient(prisma), { lane: undefined });
    const rebaseItems = rebaseItemsRaw.filter(
      (item) => normalizePrFixType(item.attemptType ?? item.type) === "REBASE",
    );
    return {
      resolvedLane,
      laneValid: true,
      rankedQueue: [],
      fullQueue: [],
      withheldQueue: [],
      admissionMode,
      prFixItems: rebaseItems.map(toAgentQueuePrFixItem),
      availableLanes,
    };
  }

  // The open-issue list, active leases, and queued PR fix items are
  // independent — fetch them in parallel.
  const [issues, leasedIssueIds, prFixItemsRaw] = await Promise.all([
    // Fetch all open issues from enabled repos (GitHub Issues as source of truth)
    prisma.issue.findMany({
      where: issueWhere,
      select: {
        id: true,
        number: true,
        createdAt: true,
        title: true,
        body: true,
        nativeBlockedBy: true,
        url: true,
        labels: true,
        currentLane: true,
        decomposed: true,
        repository: { select: { fullName: true } },
        linkedPrNumber: true,
        linkedPrUrl: true,
        linkedPrNeedsFollowup: true,
        linkedPrFollowupReasons: true,
        linkedPrReviewDecision: true,
        linkedPrMergeState: true,
        linkedPrHealthCheckedAt: true,
        // Freshness/override columns, read only when admission is on so the
        // off-mode query is unchanged.
        ...(admissionMode === "off" ? {} : ADMISSION_ISSUE_SELECT),
      },
    }),
    // Find issues that have active leases from OTHER agents — exclude them
    findLeasedIssueIds(agentName),
    // null is a configured lane with no PR-fix equivalent; undefined is unfiltered.
    prFixLane === null
      ? Promise.resolve([])
      : listQueuedPrFixItems(asPrFixQueueClient(prisma), { lane: prFixLane }),
  ]);

  // Filter out leased issue IDs before building the queue
  const leasedIssueIdSet = new Set(leasedIssueIds);
  const filteredIssues = issues.filter((issue) => !leasedIssueIdSet.has(issue.id));

  // Terminal no-PR conclusion parks (#1506): one small ledger read, only when
  // the mode is on. The park decision is pure content-fingerprint evaluation
  // (see lib/no-pr-conclusion); no GitHub call happens here.
  const noPrMode = getNoPrConclusionMode();
  let liveParks: Map<string, NoPrConclusionRow> = new Map();
  if (noPrMode !== "off") {
    try {
      liveParks = await loadLiveNoPrConclusions(
        filteredIssues.map((issue) => ({ id: issue.id, title: issue.title, body: issue.body })),
      );
    } catch (error) {
      // A ledger read failure (a canary or rollback window against a database
      // without the table) must not halt pickup fleet-wide: this poll degrades
      // to pre-feature behavior and the claim gate stays fail-closed. A
      // concluded issue re-offered once is churn; a dead queue is an outage.
      console.warn(
        `[no-pr-conclusion] park ledger read failed; this poll withholds nothing: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  // Parked-and-withheld only in enforce; in audit the mark is attached and
  // the item stays where it was.
  const isParkWithheld = (item: { issueId?: string }): boolean =>
    noPrMode === "enforce" && item.issueId !== undefined && liveParks.has(item.issueId);

  // Repeated blocked-external settlement parks (#1562): one small ledger
  // read, only when the mode is on. Like the conclusion park the decision is
  // pure content-fingerprint + count evaluation; no GitHub call happens here.
  const blockedMode = getBlockedExternalParkMode();
  const blockedThreshold = blockedExternalParkThreshold();
  let liveBlockedParks: Map<string, BlockedExternalParkRow> = new Map();
  if (blockedMode !== "off") {
    try {
      liveBlockedParks = await loadLiveBlockedExternalParks(
        filteredIssues.map((issue) => ({ id: issue.id, title: issue.title, body: issue.body })),
        blockedThreshold,
      );
    } catch (error) {
      // Same degrade-to-nothing contract as the conclusion park read: this
      // poll withholds nothing and the claim gate stays fail-closed.
      console.warn(
        `[blocked-external] park ledger read failed; this poll withholds nothing: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  const isBlockedWithheld = (item: { issueId?: string }): boolean =>
    blockedMode === "enforce" && item.issueId !== undefined && liveBlockedParks.has(item.issueId);

  // Open-issue key set for dependency gating (issues are already filtered to state: "open")
  const openIssueKeys = new Set(issues.map((i) => dependencyKey(i.repository.fullName, i.number)));

  // Build ranked issue queue
  const rankedQueue = buildAgentQueue(
    filteredIssues.map((issue) => ({
      ...issue,
      lane: issue.currentLane ?? undefined,
      issueId: issue.id,
      repoFullName: issue.repository.fullName,
      linkedPrHealth: {
        number: issue.linkedPrNumber,
        url: issue.linkedPrUrl,
        needsFollowup: issue.linkedPrNeedsFollowup,
        followupReasons: issue.linkedPrFollowupReasons,
        reviewDecision: issue.linkedPrReviewDecision,
        mergeState: issue.linkedPrMergeState,
        checkedAt: issue.linkedPrHealthCheckedAt?.toISOString() ?? null,
      },
    })),
    agentName,
    {
      lane: resolvedLane ?? undefined,
      excludeDecomposed,
      includeClaimed,
      includeRenovate,
      excludedLabels: parseExcludedLabels(process.env.DISPATCH_EXCLUDED_LABELS),
      openIssueKeys,
    },
  );

  // #1917: the escalation brief rides the implement task, so it is attached
  // before the admission annotation copies the items.
  await attachEscalationHandoffs(rankedQueue);

  // Attach park marks before admission annotation so they survive onto the
  // withheld entries (#1506, #1562). The marks are carried in every mode
  // except off.
  if (noPrMode !== "off") {
    for (const item of rankedQueue) {
      const park = item.issueId ? liveParks.get(item.issueId) : undefined;
      if (park) item.noPrConclusion = toNoPrConclusionMark(park);
    }
  }
  if (blockedMode !== "off") {
    for (const item of rankedQueue) {
      const park = item.issueId ? liveBlockedParks.get(item.issueId) : undefined;
      if (park) item.blockedExternalPark = toBlockedExternalParkMark(park, blockedThreshold);
    }
  }

  // Either park kind withholds in its own enforce mode; the two holds are
  // independent knobs.
  const isWithheldByAnyPark = (item: { issueId?: string }): boolean =>
    isParkWithheld(item) || isBlockedWithheld(item);

  const prFixItems = prFixItemsRaw.map(toAgentQueuePrFixItem);

  if (admissionMode === "off") {
    const conclusionWithheld = rankedQueue
      .filter(isWithheldByAnyPark)
      .map((item) => ({ ...item, claimable: false }));
    return {
      resolvedLane,
      laneValid: true,
      rankedQueue: conclusionWithheld.length
        ? rankedQueue.filter((item) => !isWithheldByAnyPark(item))
        : rankedQueue,
      // fullQueue feeds linked-PR follow-up routing, which is PR work and
      // was never gated by issue-side holds — parked issues stay visible to
      // it (#1506, mirroring the PR-fix precedent from admission).
      fullQueue: rankedQueue,
      withheldQueue: conclusionWithheld,
      admissionMode,
      prFixItems,
      availableLanes,
    };
  }

  // Grooming freshness admission (#1065): evaluated after every existing
  // filter (including #1038 dependency gating), from persisted state only.
  // PR-fix items are never subject to it.
  const issueById = new Map<string, AdmissionIssueState>(
    filteredIssues.map((issue) => [issue.id, issue as unknown as AdmissionIssueState]),
  );
  const rankedStates = rankedQueue
    .map((item) => (item.issueId ? issueById.get(item.issueId) : undefined))
    .filter((state): state is AdmissionIssueState => state !== undefined);
  const runs = await loadAdmissionRuns(rankedStates);

  const fullQueue: RankedIssue[] = rankedQueue.map((item) => {
    const state = item.issueId ? issueById.get(item.issueId) : undefined;
    const admission = evaluateQueueAdmission(state ?? { labels: item.labels, title: item.title, body: null }, {
      mode: admissionMode,
      run: state?.groomedRunId ? runs.get(state.groomedRunId) : null,
      dependencyBlockReason: item.dependencyBlockReason,
    });
    return { ...item, admission };
  });

  if (admissionMode === "audit") {
    // The holds are independent knobs: admission-audit annotates without
    // filtering, but an enforce park of either kind still withholds here
    // (#1506, #1562).
    const admissionAuditWithheld = fullQueue
      .filter(isWithheldByAnyPark)
      .map((item) => ({ ...item, claimable: false }));
    return {
      resolvedLane,
      laneValid: true,
      rankedQueue: admissionAuditWithheld.length
        ? fullQueue.filter((item) => !isWithheldByAnyPark(item))
        : fullQueue,
      fullQueue,
      withheldQueue: admissionAuditWithheld,
      admissionMode,
      prFixItems,
      availableLanes,
    };
  }

  const admissionWithheld = fullQueue
    .filter((item) => item.admission?.admitted === false)
    .map((item) => ({ ...item, claimable: false }));
  const admitted = fullQueue.filter((item) => item.admission?.admitted !== false);
  // A parked issue that admission also withheld is counted once, on the
  // admission side; a park never double-lists it, and an item withheld by
  // both park kinds appears once (single filter pass) (#1506, #1562).
  return {
    resolvedLane,
    laneValid: true,
    rankedQueue: admitted.filter((item) => !isWithheldByAnyPark(item)),
    fullQueue,
    withheldQueue: [
      ...admissionWithheld,
      ...admitted.filter(isWithheldByAnyPark).map((item) => ({ ...item, claimable: false })),
    ],
    admissionMode,
    prFixItems,
    availableLanes,
  };
}
