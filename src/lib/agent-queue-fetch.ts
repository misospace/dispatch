import { prisma, asPrFixQueueClient } from "@/lib/prisma";
import { buildAgentQueue } from "@/lib/agent-queue";
import { listQueuedPrFixItems, toAgentQueuePrFixItem } from "@/lib/pr-fix-queue";
import { findLeasedIssueIds } from "@/lib/lease";
import { parseExcludedLabels } from "@/lib/config";
import { resolveRequestLane, getLaneIds, prFixLaneForRequest } from "@/lib/lane-config";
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
  invalidateEscalationHandoffOnAssignmentChange,
  toEscalationHandoffTransport,
  type EscalationHandoffClient,
} from "@/lib/escalation-handoff";
import { getLiveIssueLabels } from "@/lib/claim-gate";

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
  /**
   * Hand-offs addressed to the requesting identity that still owe their
   * brief (#1917, #1918 review). Loaded by destination identity, NOT from
   * the queue's surviving items: a transfer preserves the issue's status
   * labels, so the escalated issue can be absent from every queue list and
   * the decision must still reach the destination (follow-up PR hand-out or
   * idle response). Loaded in the rebase-only intake too — the brief rides
   * the destination's poll whatever task types that poll may receive.
   */
  escalations: PendingEscalation[];
  /**
   * The escalation briefs this poll could NOT load (#1918 review). The
   * affected issues are deferred: they are dispatched neither as implement
   * pickup nor as linked-PR follow-up, because the destination would claim
   * an issue whose decision it never received and the claim would consume
   * the hand-off for good. Null when every brief loaded.
   */
  escalationDeferral: EscalationDeferral | null;
}

/**
 * #1918 review: the escalation briefs a poll could not load.
 *
 * `scope: "issues"` names the affected issues — exactly the loaded hand-offs
 * whose consumption evidence could not be read. `scope: "all"` means the
 * affected set is UNKNOWN (the hand-off read itself failed), so the poll
 * dispatched no issue work at all. In the rebase-only intake nothing is
 * withheld (that mode dispatches no issue work anyway), so the deferral is
 * reported for the operator alone.
 */
export interface EscalationDeferral {
  scope: "issues" | "all";
  /** The affected issues with their coordinates; empty when the set is unknown. */
  issues: { issueId: string; repoFullName: string; issueNumber: number }[];
}

/**
 * One hand-off addressed to the requesting identity, still owed its brief.
 *
 * It carries the issue coordinates so a consumer (the next-task route) can
 * deliver the brief for an issue the queue itself never served — see
 * `loadPendingEscalations`.
 */
export interface PendingEscalation {
  issueId: string;
  repoFullName: string;
  issueNumber: number;
  escalation: EscalationHandoff;
}

/**
 * Load the live escalation hand-offs addressed to the requesting identity
 * (#1917), and attach each brief to the matching ranked item.
 *
 * The hand-off is SCOPED to the destination identity: only the escalation
 * identity's poll carries the brief. The shared queue serves other agents'
 * items too — `includeClaimed=true` returns a claimed item directly — so
 * the brief must never ride along with an item the requesting agent cannot
 * act on. It carries the decision, the evidence, and what the reporting
 * worker already completed: not another worker's business.
 *
 * #1918 review: the read is keyed by DESTINATION IDENTITY, not by the queue
 * items that survived implement filtering. A transfer preserves the issue's
 * status labels, so a transferred item can keep `status/in-review` (or any
 * other status the default worker queue filters out) and never appear in the
 * destination's ranked queue — the brief must still reach that identity (on
 * a matching follow-up PR hand-out or the idle response), or the escalation
 * silently strands. The full list is therefore returned to the caller for
 * delivery independent of queue eligibility; the item-level attach stays as
 * a convenience for the implement hand-out path.
 *
 * The hand-off is CONSUMED when the destination acquires the claim. The
 * transfer already installed the destination's `agent/*` label, so the
 * destination's claim changes neither the label nor (usually) the status and
 * the claim recorder emits no event: the durable `consumedAt` mark the claim
 * writes is the consumption point. A claim recorded after the hand-off was
 * applied consumes it as well — only ever a claim by the destination
 * identity; another agent's claim never suppresses this identity's brief.
 *
 * #1918 review: a hand-off is DELIVERABLE once the destination's `agent/*`
 * label is on the forge, which the row records as `incomingApplied` — not
 * only once the transfer's final local transaction committed. A transfer
 * whose forge writes landed and whose local completion failed therefore still
 * owes its brief, and the read loads hand-offs by deliverability rather than
 * by the applied state. The consumption mark spends only a deliverable
 * hand-off.
 *
 * The read is bounded by the number of ESCALATIONS addressed to THIS agent,
 * not by the length of the queue's claim history: escalations are rare, and
 * a claim table read over every fetched issue would pull a row per past
 * claim on every worker poll. Hand-offs whose issue is no longer open (or
 * whose repository was disabled) are excluded: the issue closed, so the
 * question is answered or moot, and delivery must not outlive it.
 *
 * #1918 review: the two reads are handled differently, because they fail
 * differently. A brief that is not delivered is lost FOR GOOD the moment the
 * destination claims the issue without it — the claim consumes the hand-off.
 * So a failed read must not leave the affected issue dispatchable:
 *
 * - The consumption read fails: the affected set is known (the loaded
 *   hand-offs), so exactly those issues are deferred for this poll — no
 *   brief is delivered for them, and the next healthy poll delivers it.
 * - The hand-off read fails: the affected set is UNKNOWN, so the poll fails
 *   CLOSED for this identity and dispatches no issue work at all. The
 *   exception is a MISSING TABLE (Prisma P2021): no hand-off row can exist
 *   then, so no brief can be lost and the poll degrades to today's behavior.
 *   A missing COLUMN (P2022) is NOT such an exception — the table and its
 *   rows exist, so their briefs do too, and the poll still fails closed.
 *
 * #1918 review: DELIVERABILITY is proven against the LIVE label set, not
 * against the row's `incomingApplied` flag alone. The flag says the
 * destination's label landed; it does not say the label is still there. A
 * removal that never went through Dispatch's assignment paths — a label
 * cleared on the forge, or a removal route that did not invalidate the row —
 * would otherwise leave every later poll offering the old brief as
 * actionable. A hand-off whose destination no longer holds the issue is
 * invalidated (recorded like every other assignment change) and is not
 * delivered; a live read that FAILS defers exactly that issue, because a
 * brief withheld for a proven lost assignment is lost for good.
 */
async function loadPendingEscalations(
  items: RankedIssue[],
  requestingAgentName: string,
): Promise<{ escalations: PendingEscalation[]; deferral: EscalationDeferral | null }> {
  let handoffs;
  try {
    handoffs = await prisma.escalationHandoff.findMany({
      where: {
        identity: requestingAgentName,
        consumedAt: null,
        incomingApplied: true,
        issue: { state: "open", repository: { enabled: true } },
      },
      orderBy: { appliedAt: "asc" },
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
        incomingApplied: true,
        appliedAt: true,
        updatedAt: true,
      },
    });
  } catch (error) {
    // #1918 review: the affected set is UNKNOWN — a brief may be owed for an
    // issue this poll would dispatch — so the poll fails closed.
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

  // Only the escalation identity's own DELIVERABLE hand-offs are delivered.
  // A hand-off is deliverable once the destination's label is on the forge
  // (the row's `incomingApplied`), not only once the transfer's final local
  // transaction committed: a transfer whose forge writes landed and whose
  // local completion failed still owes its brief.
  const addressed = handoffs.filter(
    (row) => row.identity === requestingAgentName && row.incomingApplied === true,
  );
  if (addressed.length === 0) return { escalations: [], deferral: null };

  // #1918 review: the brief is owed to the destination identity only while it
  // still HOLDS the issue. `incomingApplied` says the destination's label
  // LANDED; it does not say the label is still there. A removal that never
  // went through Dispatch's assignment paths — a label cleared on the forge,
  // or a removal route that did not invalidate the row — would otherwise
  // leave every later poll offering the old brief as actionable, and the
  // destination would act on an issue that is not its own. The LIVE label
  // set is the truth about the assignment, so the delivery is gated on it.
  const liveChecks = await Promise.all(
    addressed.map(async (row) => {
      try {
        const labels = await getLiveIssueLabels(row.repoFullName, row.issueNumber);
        return { row, labels };
      } catch (error) {
        console.warn(
          `[escalation-outcome] could not read the live labels of ${row.repoFullName}#${row.issueNumber}; its escalation is deferred: ${errorMessage(error)}`,
        );
        return { row, labels: null };
      }
    }),
  );
  const held: typeof addressed = [];
  const unreadable: typeof addressed = [];
  for (const check of liveChecks) {
    if (check.labels === null) {
      // The assignment could not be proven: the brief is withheld and the
      // issue is deferred, exactly like an unreadable brief — a claim on a
      // brief-less issue consumes the hand-off for good.
      unreadable.push(check.row);
      continue;
    }
    if (!check.labels.includes(`${AGENT_PREFIX}${check.row.identity}`)) {
      // The destination lost the assignment: the brief is no longer owed, and
      // the transfer must not reinstall the label over that decision. The
      // change is recorded like every other assignment change — but fenced to
      // the exact row this poll read: between the label read and this call a
      // new escalation can replace the row, and the replacement must not be
      // invalidated by a stale observation.
      await invalidateEscalationHandoffOnAssignmentChange(
        prisma as unknown as EscalationHandoffClient,
        {
          issueId: check.row.issueId,
          removedAgentNames: [check.row.identity],
          expectedRowId: check.row.id,
        },
      );
      continue;
    }
    held.push(check.row);
  }
  const deferredIssueCoordinates = (rows: typeof addressed) =>
    rows.map((row) => ({
      issueId: row.issueId,
      repoFullName: row.repoFullName,
      issueNumber: row.issueNumber,
    }));
  if (held.length === 0) {
    // Nothing is deliverable: every hand-off lost its assignment, or its
    // assignment could not be proven. The consumption read has no row to
    // window, so it is skipped.
    return {
      escalations: [],
      deferral:
        unreadable.length === 0
          ? null
          : { scope: "issues", issues: deferredIssueCoordinates(unreadable) },
    };
  }

  // #1918 review: only the DESTINATION's claim consumes — a later claim by
  // another agent (an operator force-claim for someone else) must not
  // suppress this identity's brief, the same agentName match the
  // consumption mark's updateMany applies.
  let consumed: { issueId: string }[];
  try {
    consumed = await prisma.issueLifecycleEvent.findMany({
      where: {
        OR: held.map((row) => ({
          issueId: row.issueId,
          kind: "claim",
          agentName: requestingAgentName,
          // A still-pending but deliverable row has no applied timestamp: its
          // window is the progress write that recorded the landing.
          occurredAt: { gt: row.appliedAt ?? row.updatedAt },
        })),
      },
      select: { issueId: true },
    });
  } catch (error) {
    // #1918 review: the consumption evidence could not be read, so a
    // hand-off may already be consumed — and a claim on a brief-less issue
    // consumes it for good. Defer exactly the loaded hand-offs' issues and
    // deliver no brief this poll; the next healthy poll delivers it.
    console.warn(
      `[escalation-outcome] escalation consumption read failed; ${held.length} escalation(s) deferred: ${errorMessage(error)}`,
    );
    return {
      escalations: [],
      deferral: {
        scope: "issues",
        issues: [
          ...deferredIssueCoordinates(unreadable),
          ...deferredIssueCoordinates(held),
        ],
      },
    };
  }
  const consumedIssueIds = new Set(consumed.map((row) => row.issueId));

  const pending: PendingEscalation[] = [];
  for (const row of held) {
    if (consumedIssueIds.has(row.issueId)) continue;
    const handoff = toEscalationHandoffTransport(row);
    if (!handoff) continue;
    // #1918 review: the brief travels WITH its issue coordinates. A queued
    // item already names the issue, but the idle response has no item —
    // without them the destination could not tell which issue to open.
    const located: EscalationHandoff = {
      ...handoff,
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

  // The implement hand-out reads the brief off the queue item itself.
  const byIssueId = new Map(pending.map((entry) => [entry.issueId, entry.escalation]));
  for (const item of items) {
    if (!item.issueId) continue;
    const brief = byIssueId.get(item.issueId);
    if (brief) item.escalation = brief;
  }
  return {
    escalations: pending,
    deferral:
      unreadable.length === 0
        ? null
        : { scope: "issues", issues: deferredIssueCoordinates(unreadable) },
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
    // #1918 review: the brief is loaded by DESTINATION IDENTITY, independently
    // of which task types this poll may receive. A destination that polls ONLY
    // in this supported mode would otherwise never see its decision — not even
    // on an idle poll — and the escalation would strand. The item list is
    // empty (rebase-only serves no issue work), so nothing is attached to a
    // queue item: the list is returned for delivery on the response.
    const escalationLoad = await loadPendingEscalations([], agentName);
    return {
      resolvedLane,
      laneValid: true,
      rankedQueue: [],
      fullQueue: [],
      withheldQueue: [],
      admissionMode,
      prFixItems: rebaseItems.map(toAgentQueuePrFixItem),
      availableLanes,
      escalations: escalationLoad.escalations,
      // The deferral rides the response for observability. It gates nothing
      // here: rebase-only intake dispatches no issue work, so no issue can be
      // claimed without its brief.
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
  // before the admission annotation copies the items. #1918 review: the read
  // is by destination identity, so the returned list also covers escalated
  // issues the queue filters out — their brief is delivered by the caller.
  const escalationLoad = await loadPendingEscalations(rankedQueue, agentName);
  const escalations = escalationLoad.escalations;
  const escalationDeferral = escalationLoad.deferral;
  // #1918 review: an issue whose brief could not be loaded must not be
  // dispatched — the destination would claim it without the decision, and
  // that claim consumes the hand-off for good. The deferral covers the
  // ranked queue (implement pickup) AND the full queue (the linked-PR
  // follow-up hand-out, one of the paths the brief rides on). An unknown
  // affected set dispatches no issue work at all.
  const deferredIssueIds = new Set(escalationDeferral?.issues.map((entry) => entry.issueId) ?? []);
  const dispatchQueue: RankedIssue[] =
    escalationDeferral === null
      ? rankedQueue
      : escalationDeferral.scope === "all"
        ? []
        : rankedQueue.filter((item) => !item.issueId || !deferredIssueIds.has(item.issueId));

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

  const prFixItems = prFixItemsRaw.map(toAgentQueuePrFixItem);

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
      // was never gated by issue-side holds — parked issues stay visible to
      // it (#1506, mirroring the PR-fix precedent from admission).
      fullQueue: dispatchQueue,
      withheldQueue: conclusionWithheld,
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
  const rankedStates = dispatchQueue
    .map((item) => (item.issueId ? issueById.get(item.issueId) : undefined))
    .filter((state): state is AdmissionIssueState => state !== undefined);
  const runs = await loadAdmissionRuns(rankedStates);

  const fullQueue: RankedIssue[] = dispatchQueue.map((item) => {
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
      escalations,
      escalationDeferral,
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
    escalations,
    escalationDeferral,
  };
}
