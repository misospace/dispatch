import { prisma, asPrFixQueueClient } from "@/lib/prisma";
import { buildAgentQueue } from "@/lib/agent-queue";
import { listQueuedPrFixItems, toAgentQueuePrFixItem } from "@/lib/pr-fix-queue";
import { findLeasedIssueIds } from "@/lib/lease";
import { parseExcludedLabels } from "@/lib/config";
import { resolveRequestLane, getLaneIds, laneMatchesConfigured, prFixLaneForRequest } from "@/lib/lane-config";
import { dependencyKey } from "@/lib/issue-dependencies";
import { normalizePrFixType, AGENT_PREFIX } from "@/types";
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
  ESCALATION_HANDOFF_APPLIED,
  ESCALATION_HANDOFF_PENDING,
  invalidateEscalationHandoffOnAssignmentChange,
  toEscalationHandoffTransport,
  type EscalationHandoffClient,
} from "@/lib/escalation-handoff";
import { getLiveIssueLabels } from "@/lib/claim-gate";
import { getLaneRoutingContext } from "@/lib/lane-routing";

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
   * The ranked queue before admission, no-PR-conclusion, lane-availability
   * hold, and implementation-fallback filtering, in the same order. Equal to
   * rankedQueue unless admission, a #1506 park, a lane hold (#1955), or a
   * fallback route (#1955) is in effect; linked-PR follow-up routing scans
   * this, so it is unaffected by issue admission, conclusion parks,
   * implementation-availability holds, and fallback routing.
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
  /**
   * Deliverable hand-offs addressed to the requesting identity. Pending
   * hand-offs defer their issue for every poller. Applied briefs stay scoped
   * to their destination, independently of queue filtering.
   */
  escalations: PendingEscalation[];
  /**
   * Issues whose briefs could not be loaded or whose transfer is still
   * pending. Defer them instead of allowing a claim that would consume the
   * hand-off without delivering its brief.
   */
  escalationDeferral: EscalationDeferral | null;
}

export interface EscalationDeferral {
  scope: "issues" | "all";
  issues: { issueId: string; repoFullName: string; issueNumber: number }[];
}

function filterDeferredPrFixItems(
  items: ReturnType<typeof toAgentQueuePrFixItem>[],
  deferral: EscalationDeferral | null,
): ReturnType<typeof toAgentQueuePrFixItem>[] {
  if (deferral === null) return items;
  if (deferral.scope === "all") return [];
  const deferred = new Set(
    deferral.issues.map((entry) => `${entry.repoFullName.trim().toLowerCase()}#${entry.issueNumber}`),
  );
  return items.filter((item) => {
    if (item.issue == null || typeof item.repo !== "string") return true;
    return !deferred.has(`${item.repo.trim().toLowerCase()}#${item.issue}`);
  });
}

export interface PendingEscalation {
  issueId: string;
  repoFullName: string;
  issueNumber: number;
  escalation: EscalationHandoff;
}

async function loadPendingEscalations(
  items: RankedIssue[],
  requestingAgentName: string,
): Promise<{ escalations: PendingEscalation[]; deferral: EscalationDeferral | null }> {
  let handoffs;
  try {
    handoffs = await prisma.escalationHandoff.findMany({
      where: {
        consumedAt: null,
        state: { in: [ESCALATION_HANDOFF_PENDING, ESCALATION_HANDOFF_APPLIED] },
        issue: { state: "open", repository: { enabled: true } },
      },
      orderBy: { createdAt: "asc" },
      select: {
        id: true,
        issueId: true,
        repoFullName: true,
        issueNumber: true,
        identity: true,
        lane: true,
        target: true,
        decisionNeeded: true,
        alternativesConsidered: true,
        evidence: true,
        workCompleted: true,
        state: true,
        consumedAt: true,
        appliedAt: true,
        updatedAt: true,
      },
    });
  } catch (error) {
    if (isPrismaSchemaError(error)) {
      console.warn(
        `[escalation-outcome] the escalation hand-off table does not exist; this poll carries no brief: ${errorMessage(error)}`,
      );
      return { escalations: [], deferral: null };
    }
    console.warn(
      `[escalation-outcome] escalation hand-off read failed; this poll dispatches no issue work: ${errorMessage(error)}`,
    );
    return { escalations: [], deferral: { scope: "all", issues: [] } };
  }

  const pending: PendingEscalation[] = [];
  const deferred: typeof handoffs = [];
  for (const row of handoffs) {
    if (row.consumedAt != null) continue;
    if (row.identity !== requestingAgentName) {
      // A pending epoch can still own the source assignment. Defer it for
      // every poller, but never deliver its brief to another identity.
      if (row.state === ESCALATION_HANDOFF_PENDING) deferred.push(row);
      continue;
    }

    let labels: string[];
    try {
      labels = await getLiveIssueLabels(row.repoFullName, row.issueNumber);
    } catch (error) {
      console.warn(
        `[escalation-outcome] could not read the live labels of ${row.repoFullName}#${row.issueNumber}; its escalation is deferred: ${errorMessage(error)}`,
      );
      deferred.push(row);
      continue;
    }

    const destinationLabel = `${AGENT_PREFIX}${row.identity}`;
    const hasDestination = labels.includes(destinationLabel);
    const claimable = labels.includes("status/ready") || labels.includes("status/in-progress");
    const humanHold = labels.includes("status/done") || labels.includes("status/blocked");
    if (humanHold || (row.state === ESCALATION_HANDOFF_APPLIED && !hasDestination)) {
      const invalidated = await invalidateEscalationHandoffOnAssignmentChange(
        prisma as unknown as EscalationHandoffClient,
        {
          issueId: row.issueId,
          removedAgentNames: [row.identity],
          expectedRowId: row.id,
          expectedUpdatedAt: row.updatedAt,
        },
      );
      if (invalidated !== "revoked") deferred.push(row);
      continue;
    }
    if (row.state === ESCALATION_HANDOFF_PENDING || !claimable || !hasDestination) {
      deferred.push(row);
      continue;
    }

    const brief = toEscalationHandoffTransport(row);
    if (!brief) {
      deferred.push(row);
      continue;
    }
    const located: EscalationHandoff = {
      ...brief,
      repo: row.repoFullName,
      issueNumber: row.issueNumber,
    };
    pending.push({
      issueId: row.issueId,
      repoFullName: row.repoFullName,
      issueNumber: row.issueNumber,
      escalation: located,
    });
  }

  const byIssueId = new Map(pending.map((entry) => [entry.issueId, entry.escalation]));
  for (const item of items) {
    if (!item.issueId) continue;
    const brief = byIssueId.get(item.issueId);
    if (brief) item.escalation = brief;
  }
  return {
    escalations: pending,
    deferral:
      deferred.length === 0
        ? null
        : {
            scope: "issues",
            issues: deferred.map((row) => ({
              issueId: row.issueId,
              repoFullName: row.repoFullName,
              issueNumber: row.issueNumber,
            })),
          },
  };
}

/**
 * Whether the failure is a MISSING TABLE (Prisma P2021): the hand-off table
 * does not exist, so no hand-off row — and therefore no brief — can exist.
 * Detected defensively: the error may be any shape.
 */
function isPrismaSchemaError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return code === "P2021";
}

/** The message of a failure, whatever shape it carries. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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
      escalations: [],
      escalationDeferral: null,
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
    // Load destination briefs for idle delivery. Pending hand-offs also defer
    // linked rebase items so this scope cannot bypass the brief contract.
    const escalationLoad = await loadPendingEscalations([], agentName);
    return {
      resolvedLane,
      laneValid: true,
      rankedQueue: [],
      fullQueue: [],
      withheldQueue: [],
      admissionMode,
      prFixItems: filterDeferredPrFixItems(
        rebaseItems.map(toAgentQueuePrFixItem),
        escalationLoad.deferral,
      ),
      availableLanes,
      escalations: escalationLoad.escalations,
      escalationDeferral: escalationLoad.deferral,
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

  // Lane availability routing (#1955). Effective lanes shape the queue filter
  // and the actual hand-out; the stored/configured lane stays on the item.
  // Labels ride along so an `agent/*` claim is preserved, never held or
  // rerouted (#1955 review).
  const routing = await getLaneRoutingContext(
    issues.map((issue) => ({
      id: issue.id,
      currentLane: issue.currentLane,
      labels: issue.labels,
      state: "open",
    })),
    { client: prisma },
  );
  const routingForIssue = (issueId: string) => routing.decisions.get(issueId) ?? null;

  // Build ranked issue queue
  const rankedQueue = buildAgentQueue(
    filteredIssues.map((issue) => {
      const laneRouting = routingForIssue(issue.id);
      return {
        ...issue,
        lane: laneRouting?.effectiveLane ?? issue.currentLane ?? undefined,
        configuredLane: issue.currentLane ?? undefined,
        laneRouting,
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
      };
    }),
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

  // Attach deliverable briefs before admission copies the queue items.
  // Pending rows defer every poller; applied briefs stay destination-scoped.
  const escalationLoad = await loadPendingEscalations(rankedQueue, agentName);
  const escalations = escalationLoad.escalations;
  const escalationDeferral = escalationLoad.deferral;

  // Lane-availability holds (wait/backlog) are withheld in every admission
  // mode and never handed out for implementation pickup; fallback items
  // remain dispatchable on their effective destination lane.
  const laneHeldQueue = rankedQueue
    .filter((item) => item.laneRouting?.held === true)
    .map((item) => ({ ...item, claimable: false }));
  const laneDispatchable =
    laneHeldQueue.length > 0
      ? rankedQueue.filter((item) => item.laneRouting?.held !== true)
      : rankedQueue;
  // A routed-away item (fallback policy authorized, not held) is implementation
  // work for its effective destination lane: a poll scoped to any other lane
  // (its configured source lane) keeps it visible for linked-PR discovery
  // (fullQueue) but never hands it out (#1955 review). An unfiltered poll
  // serves every lane and keeps it dispatchable.
  const isRoutedAwayFromThisPoll = (item: RankedIssue): boolean => {
    const routing = item.laneRouting;
    if (
      routing == null ||
      routing.held !== false ||
      routing.fallbackAuthorized !== true ||
      routing.effectiveLane === routing.configuredLane
    ) {
      return false;
    }
    if (resolvedLane === null) return false;
    return !laneMatchesConfigured(routing.effectiveLane?.toLowerCase() ?? null, resolvedLane);
  };
  const implementationQueue = laneDispatchable.filter((item) => !isRoutedAwayFromThisPoll(item));

  // Defer an issue whose brief could not be loaded. A claim would consume
  // the hand-off without delivering its decision. The deferral covers both
  // implement pickup and linked-PR follow-up. An unknown affected set
  // dispatches no issue work.
  const deferredIssueIds = new Set(escalationDeferral?.issues.map((entry) => entry.issueId) ?? []);
  const isDeferredIssue = (item: RankedIssue): boolean =>
    escalationDeferral !== null &&
    (escalationDeferral.scope === "all" || (item.issueId != null && deferredIssueIds.has(item.issueId)));
  const dispatchQueue: RankedIssue[] = implementationQueue.filter((item) => !isDeferredIssue(item));
  // Linked-PR follow-up discovery scans fullQueue, and that is PR work, not
  // implementation pickup: lane-held items stay visible to it (the #1506
  // precedent), so an unavailable lane never hides a linked PR that needs
  // follow-up (#1955 review).
  const followupQueue: RankedIssue[] = rankedQueue.filter((item) => !isDeferredIssue(item));

  // Attach park marks before admission annotation so they survive onto the
  // withheld entries (#1506, #1562). The marks are carried in every mode
  // except off.
  if (noPrMode !== "off") {
    for (const item of dispatchQueue) {
      const park = item.issueId ? liveParks.get(item.issueId) : undefined;
      if (park) item.noPrConclusion = toNoPrConclusionMark(park);
    }
  }
  if (blockedMode !== "off") {
    for (const item of dispatchQueue) {
      const park = item.issueId ? liveBlockedParks.get(item.issueId) : undefined;
      if (park) item.blockedExternalPark = toBlockedExternalParkMark(park, blockedThreshold);
    }
  }

  // Either park kind withholds in its own enforce mode; the two holds are
  // independent knobs.
  const isWithheldByAnyPark = (item: { issueId?: string }): boolean =>
    isParkWithheld(item) || isBlockedWithheld(item);

  const prFixItems = filterDeferredPrFixItems(
    prFixItemsRaw.map(toAgentQueuePrFixItem),
    escalationDeferral,
  );

  if (admissionMode === "off") {
    const conclusionWithheld = dispatchQueue
      .filter(isWithheldByAnyPark)
      .map((item) => ({ ...item, claimable: false }));
    return {
      resolvedLane,
      laneValid: true,
      rankedQueue: conclusionWithheld.length
        ? dispatchQueue.filter((item) => !isWithheldByAnyPark(item))
        : dispatchQueue,
      // fullQueue feeds linked-PR follow-up routing, which is PR work and
      // was never gated by issue-side holds — parked and lane-held issues
      // stay visible to it (#1506, mirroring the PR-fix precedent from
      // admission; lane holds added by #1955).
      fullQueue: followupQueue,
      withheldQueue: [...conclusionWithheld, ...laneHeldQueue],
      admissionMode,
      prFixItems,
      availableLanes,
      escalations,
      escalationDeferral,
    };
  }

  // Grooming freshness admission (#1065): evaluated after every existing
  // filter (including #1038 dependency gating), from persisted state only.
  // PR-fix items are never subject to it.
  const issueById = new Map<string, AdmissionIssueState>(
    filteredIssues.map((issue) => [issue.id, issue as unknown as AdmissionIssueState]),
  );
  const rankedStates = followupQueue
    .map((item) => (item.issueId ? issueById.get(item.issueId) : undefined))
    .filter((state): state is AdmissionIssueState => state !== undefined);
  const runs = await loadAdmissionRuns(rankedStates);

  const fullQueue: RankedIssue[] = followupQueue.map((item) => {
    const state = item.issueId ? issueById.get(item.issueId) : undefined;
    const admission = evaluateQueueAdmission(
      { ...(state ?? { labels: item.labels, title: item.title, body: null }), laneRouting: item.laneRouting ?? null },
      {
        mode: admissionMode,
        run: state?.groomedRunId ? runs.get(state.groomedRunId) : null,
        dependencyBlockReason: item.dependencyBlockReason,
      },
    );
    return { ...item, admission };
  });
  // Admission withholding and the park split apply to dispatchable work only:
  // a lane-held item is already withheld with its lane-hold reason, and a
  // routed-away item is destination-lane work, so counting either here would
  // double-list or mis-dispatch it.
  const dispatchableFull = fullQueue.filter(
    (item) => item.laneRouting?.held !== true && !isRoutedAwayFromThisPoll(item),
  );

  if (admissionMode === "audit") {
    // The holds are independent knobs: admission-audit annotates without
    // filtering, but an enforce park of either kind still withholds here
    // (#1506, #1562).
    const admissionAuditWithheld = dispatchableFull
      .filter(isWithheldByAnyPark)
      .map((item) => ({ ...item, claimable: false }));
    return {
      resolvedLane,
      laneValid: true,
      rankedQueue: admissionAuditWithheld.length
        ? dispatchableFull.filter((item) => !isWithheldByAnyPark(item))
        : dispatchableFull,
      fullQueue,
      withheldQueue: [...admissionAuditWithheld, ...laneHeldQueue],
      admissionMode,
      prFixItems,
      availableLanes,
      escalations,
      escalationDeferral,
    };
  }

  const admissionWithheld = dispatchableFull
    .filter((item) => item.admission?.admitted === false)
    .map((item) => ({ ...item, claimable: false }));
  const admitted = dispatchableFull.filter((item) => item.admission?.admitted !== false);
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
      ...laneHeldQueue,
    ],
    admissionMode,
    prFixItems,
    availableLanes,
    escalations,
    escalationDeferral,
  };
}
