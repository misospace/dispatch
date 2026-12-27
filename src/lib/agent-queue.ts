import {
  STATUS_LABELS,
  PRIORITY_LABELS,
  AGENT_PREFIX,
  getStatusFromLabels,
  getAgentFromLabels,
  getPriorityFromLabels,
} from "@/types";
import { isIssueExcludedByLabels, isRenovateIssue } from "@/lib/issue-filters";
import { isBacklogLane, resolveLaneId, laneMatchesConfigured } from "@/lib/lane-config";
import {
  parseIssueDependencies,
  parseNativeBlockedBy,
  mergeDependencyRefs,
  resolveOpenBlockers,
  formatDependencyBlockReason,
} from "@/lib/issue-dependencies";
import type { QueueAdmission } from "@/lib/queue-admission";
import type { NoPrConclusionMark } from "@/lib/no-pr-conclusion";
import type { BlockedExternalParkMark } from "@/lib/blocked-external-park";
import type { EscalationHandoff } from "@/lib/agent-task";
import type { LaneRoutingDecision } from "@/lib/lane-routing";

export { isRenovateIssue } from "@/lib/issue-filters";

const DONE_STATUS: string = "status/done";
const IN_PROGRESS_STATUS: string = "status/in-progress";
const IN_REVIEW_STATUS: string = "status/in-review";
const BACKLOG_STATUS: string = "status/backlog";
const READY_STATUS: string = "status/ready";
const BLOCKED_STATUS: string = "status/blocked";

/**
 * Compact linked-PR-health summary carried on queue items, sourced from the
 * persisted Issue columns (populated by reconcile / the refresh endpoint).
 */
export interface QueueLinkedPrHealth {
  number: number | null;
  url: string | null;
  needsFollowup: boolean;
  followupReasons: string[];
  reviewDecision: string | null;
  mergeState: string | null;
  checkedAt: string | null;
}

export interface RankedIssue {
  type?: "issue";
  number: number;
  title: string;
  url: string;
  labels: string[];
  priority: string | null;
  status: string | null;
  agentMatch: boolean;
  rankingReason: string;
  lane?: string;
  /** Stored/configured lane before any availability-policy routing (#1955). */
  configuredLane?: string;
  /** Availability-policy routing decision (#1955). */
  laneRouting?: LaneRoutingDecision | null;
  decomposed?: boolean;
  issueId?: string;
  repoFullName?: string;
  claimable?: boolean;
  blockedBy?: number[];
  dependencyBlockReason?: string;
  linkedPrHealth?: QueueLinkedPrHealth | null;
  /**
   * Grooming freshness admission decision (#1065). Present only when
   * DISPATCH_QUEUE_ADMISSION_MODE is audit or enforce; absent when off.
   */
  admission?: QueueAdmission;
  /**
   * Live terminal no-PR conclusion park (#1506). Present only when
   * DISPATCH_NO_PR_CONCLUSION_MODE is audit or enforce; in enforce the item
   * is withheld from the ranked queue and carried in the withheld queue
   * instead.
   */
  noPrConclusion?: NoPrConclusionMark | null;
  /**
   * Live repeated-blocked-settlement park (#1562). Present only when
   * DISPATCH_BLOCKED_EXTERNAL_PARK_MODE is audit or enforce; in enforce the
   * item is withheld from the ranked queue and carried in the withheld queue
   * instead.
   */
  blockedExternalPark?: BlockedExternalParkMark | null;
  /**
   * Live escalation hand-off (#1917). Present only when the issue carries an
   * escalation that no later claim consumed; the brief travels with the
   * implement task so the escalation identity receives the question.
   */
  escalation?: EscalationHandoff;
}

// ─── Anti-starvation aging ──────────────────────────────────────────────────

/**
 * Queue order is strictly priority-first, so low-priority work starves whenever
 * higher-priority work arrives faster than the fleet drains it — which is the
 * steady state when a weekly audit files p0/p1 findings into a queue served at
 * MAX_IN_PROGRESS concurrency. Observed: misospace/dispatch#620 (p2) sat
 * unclaimed for 20 days at rank 20 of 26, overtaken indefinitely.
 *
 * Aging promotes an issue one effective priority tier per
 * DISPATCH_QUEUE_AGING_DAYS_PER_TIER days of waiting, capped at
 * DISPATCH_QUEUE_AGING_MAX_TIERS. Set the cap to 0 to disable aging entirely
 * and restore strict priority ordering.
 */
const DEFAULT_AGING_DAYS_PER_TIER = 7;
const DEFAULT_AGING_MAX_TIERS = 2;

function agingConfig(): { daysPerTier: number; maxTiers: number } {
  const days = Number(process.env.DISPATCH_QUEUE_AGING_DAYS_PER_TIER);
  const tiers = Number(process.env.DISPATCH_QUEUE_AGING_MAX_TIERS);
  return {
    daysPerTier: Number.isFinite(days) && days > 0 ? days : DEFAULT_AGING_DAYS_PER_TIER,
    maxTiers: Number.isFinite(tiers) && tiers >= 0 ? tiers : DEFAULT_AGING_MAX_TIERS,
  };
}

/** Whole days between `createdAt` and now; 0 when the date is absent or invalid. */
export function issueAgeDays(createdAt: Date | string | null | undefined, now = new Date()): number {
  if (!createdAt) return 0;
  const created = createdAt instanceof Date ? createdAt : new Date(createdAt);
  const ms = created.getTime();
  if (!Number.isFinite(ms)) return 0;
  const days = Math.floor((now.getTime() - ms) / 86_400_000);
  return days > 0 ? days : 0;
}

/**
 * Effective priority tier after aging. A genuine p0 always sorts first and an
 * aged issue can climb no higher than p1, so aging reorders the tail without
 * ever letting a stale chore preempt a critical bug.
 */
function agedPriorityScore(priorityScore: number, ageDays: number): { score: number; tiers: number } {
  const { daysPerTier, maxTiers } = agingConfig();
  if (maxTiers === 0 || priorityScore <= 1) return { score: priorityScore, tiers: 0 };
  const earned = Math.min(Math.floor(ageDays / daysPerTier), maxTiers);
  const aged = Math.max(1, priorityScore - earned);
  return { score: aged, tiers: priorityScore - aged };
}

/**
 * Score an issue for a given agent. Lower score = higher priority.
 */
function rankIssue(
  issueLabels: string[],
  agentName: string,
  ageDays = 0,
): { score: number; reason: string } {
  const status = getStatusFromLabels(issueLabels);
  const agentLabel = getAgentFromLabels(issueLabels);
  const priority = getPriorityFromLabels(issueLabels);

  // Check if this issue is directly assigned to the agent
  const agentMatch = Boolean(agentLabel && agentLabel === `agent/${agentName}`);

  // Build ranking reason
  const parts: string[] = [];

  // Priority component (primary sort key): p0=0, p1=1, p2=2, p3=3
  let priorityScore = 4; // default: no priority label
  if (priority) {
    const idx = PRIORITY_LABELS.indexOf(priority);
    if (idx !== -1) {
      priorityScore = idx;
      parts.push(`priority/${priority.replace("priority/", "")}`);
    }
  }

  // Agent match component: agent-specific issues come first within same priority
  const agentScore = agentMatch ? 0 : 1;
  if (agentMatch) {
    parts.push(`${AGENT_PREFIX}${agentName}`);
  }

  // Status component: in-progress before in-review before ready before backlog before no-status
  let statusScore = 3;
  if (status === IN_PROGRESS_STATUS) {
    statusScore = 0;
    parts.push("in-progress");
  } else if (status === IN_REVIEW_STATUS) {
    statusScore = 1;
    parts.push("in-review");
  } else if (status === READY_STATUS) {
    statusScore = 2;
    parts.push("ready");
  } else if (status === BACKLOG_STATUS) {
    statusScore = 3;
    parts.push("backlog");
  } else if (status === null) {
    statusScore = 4;
    parts.push("no-status");
  }

  // Aging promotes long-waiting issues so the tail cannot starve (see above).
  const { score: effectivePriority, tiers } = agedPriorityScore(priorityScore, ageDays);
  if (tiers > 0) {
    parts.push(`aged ${ageDays}d (+${tiers} tier${tiers === 1 ? "" : "s"})`);
  }

  const score = effectivePriority * 100 + agentScore * 10 + statusScore;
  return { score, reason: parts.join(", ") };
}

/**
 * Determine if an issue is actionable for the agent queue.
 * - Must be open (not closed)
 * - Must not have status/done
 * - Must not have status/blocked (parks the issue until a human moves it back)
 */
function isActionable(issueLabels: string[]): boolean {
  const status = getStatusFromLabels(issueLabels);

  // Exclude done
  if (status === DONE_STATUS) return false;
  // Exclude blocked: a human flagged this as needing intervention, so it
  // stays out of agent circulation until a human moves it back to a
  // claimable status (the way status/done does).
  if (status === BLOCKED_STATUS) return false;

  // Include all non-done, non-blocked statuses including no-status
  return true;
}

/**
 * Check if an issue's status is claimable for the default worker queue.
 * Only status/ready and status/in-progress are worker-actionable.
 * Excludes: no-status, status/in-review, status/backlog (filtered earlier),
 * status/blocked (also filtered earlier via isActionable).
 */
function isClaimableStatus(labels: string[]): boolean {
  const status = getStatusFromLabels(labels);
  if (status === null) return false;
  if (status === IN_REVIEW_STATUS) return false;
  if (status === BLOCKED_STATUS) return false;
  // status/backlog already filtered above; remaining statuses (ready, in-progress) are actionable
  return true;
}

/**
 * All dependency refs for one issue: GitHub-native `blocked_by` links merged
 * with body-parsed refs, deduped by dependencyKey (native first).
 */
function issueDependencyRefs(issue: {
  body?: string | null;
  nativeBlockedBy?: string[] | null;
  repoFullName?: string;
}) {
  return mergeDependencyRefs(
    parseNativeBlockedBy(issue.nativeBlockedBy, issue.repoFullName),
    parseIssueDependencies(issue.body),
  );
}

/**
 * Build the agent queue: filter, rank, and return issues for a given agent.
 * Optionally filters by execution lane. By default excludes backlog lane items.
 * Optionally excludes decomposed audit parents.
 * Excludes claimed issues by default; pass includeClaimed to include agent/* labels.
 * Note: includeClaimed and claimableOnly are independent options — not a rename.
 *   includeClaimed: whether to show issues claimed by other agents
 *   claimableOnly: whether to filter to only status/ready and status/in-progress
 * Excludes Renovate issues by default; pass includeRenovate=true to include them.
 * This is the single decision point for Renovate exclusion in the agent queue
 * path (queue/next-task routes) — callers must not pre-filter Renovate issues
 * upstream (e.g. at the DB level), or includeRenovate=true would be a no-op.
 * The criteria live in issue-filters.ts (`isRenovateIssue`).
 * By default, only claimable work is returned (excludes status/backlog).
 * Pass claimableOnly=false to include all actionable issues including backlog.
 * Excludes issues with labels matching DISPATCH_EXCLUDED_LABELS by default.
 * Dependency gating: pass openIssueKeys (a Set of dependencyKey strings for
 * currently-open issues) to exclude claimable issues that declare an open
 * blocker in its body or via a native GitHub `blocked_by` link (e.g.
 * "depends on #5"). Only applied when claimableOnly is
 * true; when omitted the queue behaves as before. Every result item carries
 * blockedBy (open blocker numbers) and dependencyBlockReason ("" when none).
 */
export function buildAgentQueue(
  issues: Array<{
    labels: string[];
    number: number;
    title: string;
    url: string;
    lane?: string;
    configuredLane?: string;
    laneRouting?: LaneRoutingDecision | null;
    decomposed?: boolean;
    issueId?: string;
    repoFullName?: string;
    body?: string | null;
    nativeBlockedBy?: string[] | null;
    linkedPrHealth?: QueueLinkedPrHealth | null;
    createdAt?: Date | string | null;
  }>,
  agentName: string,
  options?: {
    lane?: string;
    excludeDecomposed?: boolean;
    includeClaimed?: boolean;
    includeRenovate?: boolean;
    claimableOnly?: boolean;
    excludedLabels?: string[];
    openIssueKeys?: Set<string>;
  },
): RankedIssue[] {
  // Normalize lane to lowercase for consistent comparison
  const normalizedLane = options?.lane?.toLowerCase();

  // Default claimableOnly to true per the worker contract (backlog is triage-only)
  const claimableOnly = options?.claimableOnly ?? true;

  // Open-issue key set for dependency gating; undefined disables the gate.
  const openIssueKeys = options?.openIssueKeys;

  // Filter actionable issues (open, not done)
  let actionable = issues.filter((issue) => isActionable(issue.labels));

  // Exclude non-claimable work by default (status/backlog is triage-only)
  if (claimableOnly) {
    actionable = actionable.filter((issue) => getStatusFromLabels(issue.labels) !== BACKLOG_STATUS);
  }

  // Default claimed filter: keep work assigned to the requesting agent, exclude other agents' claims
  if (!options?.includeClaimed) {
    actionable = actionable.filter((issue) => {
      const agentLabel = getAgentFromLabels(issue.labels);
      return !agentLabel || agentLabel === `${AGENT_PREFIX}${agentName}`;
    });

    // Exclude unclaimed no-status and in-review issues from default worker queue.
    // Worker queues should only return status/ready or status/in-progress work.
    // When claimableOnly=false (triage/grooming views), include them for review.
    if (claimableOnly) {
      actionable = actionable.filter((issue) => isClaimableStatus(issue.labels));
    }
  }

  // Exclude Renovate issues by default (unless explicitly included)
  if (!options?.includeRenovate) {
    actionable = actionable.filter((issue) => !isRenovateIssue(issue));
  }

  // Exclude decomposed audit parents if requested
  if (options?.excludeDecomposed) {
    actionable = actionable.filter((issue) => !issue.decomposed);
  }

  // Exclude issues with labels matching the excluded labels config
  const excludedLabels = options?.excludedLabels;
  if (excludedLabels && excludedLabels.length > 0) {
    actionable = actionable.filter((issue) => !isIssueExcludedByLabels(issue.labels, excludedLabels));
  }

  // Dependency gating: a claimable issue that declares an open blocker in its
  // body or via a native `blocked_by` link (e.g. "depends on #5") is withheld
  // until the blocker closes. Only active when openIssueKeys is provided and
  // the claimable filter is on.
  if (openIssueKeys !== undefined && claimableOnly) {
    actionable = actionable.filter((issue) => {
      const blockers = resolveOpenBlockers(
        issueDependencyRefs(issue),
        openIssueKeys,
        issue.repoFullName,
        { repo: issue.repoFullName, number: issue.number },
      );
      return blockers.length === 0;
    });
  }

  // Lane filter: exclude backlog lane items from normal agent queue
  // When claimableOnly=false, include all lanes (including backlog/non-claimable)
  const filtered = normalizedLane
    ? actionable.filter((issue) => {
        // Include issues whose effective lane matches the filter or aliases to
        // it. A held item (wait/backlog policy) keeps its configured source
        // lane visible to source-lane polls so the hold reason is not lost.
        if (laneMatchesConfigured(issue.lane?.toLowerCase(), normalizedLane)) return true;
        if (issue.laneRouting && issue.configuredLane) {
          // A routed-away item (fallback policy, not held) stays visible to a
          // source-lane poll too: linked-PR discovery is PR work and must not
          // be hidden by the implementation fallback filter. The fetch layer
          // keeps it out of implementation dispatch on that lane (#1955).
          if (issue.laneRouting.held || issue.laneRouting.fallbackAuthorized) {
            return laneMatchesConfigured(issue.configuredLane.toLowerCase(), normalizedLane);
          }
        }
        return false;
      })
    : claimableOnly
      ? actionable.filter((issue) => {
          // Lane-held work is split into withheldQueue by the fetch layer, so
          // keep it visible here even when its effective lane is backlog.
          if (issue.laneRouting?.held) return true;
          const resolved = resolveLaneId(issue.lane?.toLowerCase() ?? null);
          if (!resolved) return true; // no lane set — include
          // Don't exclude unknown lanes (preserve visibility)
          if (!isBacklogLane(resolved)) return true;
          return false;
        })
      : actionable;

  // Rank the remaining issues (done issues were already excluded by isActionable)
  const now = new Date();
  const ranked = filtered.map((issue) => {
    const ageDays = issueAgeDays(issue.createdAt, now);
    const { score, reason } = rankIssue(issue.labels, agentName, ageDays);
    return { ...issue, score, reason, ageDays };
  });

  // Sort by score ascending (lower = higher priority), then oldest first so
  // that within one tier the queue drains front-to-back instead of leaving the
  // same items perpetually behind newer arrivals.
  ranked.sort((a, b) => a.score - b.score || b.ageDays - a.ageDays);

  // Build result
  return ranked.map((item) => {
    const agentLabel = getAgentFromLabels(item.labels);
    const agentMatch = Boolean(agentLabel && agentLabel === `agent/${agentName}`);
    const priority = getPriorityFromLabels(item.labels);
    const status = getStatusFromLabels(item.labels);
    const openBlockers = openIssueKeys
      ? resolveOpenBlockers(
          issueDependencyRefs(item),
          openIssueKeys,
          item.repoFullName,
          { repo: item.repoFullName, number: item.number },
        )
      : [];

    return {
      type: "issue" as const,
      number: item.number,
      title: item.title,
      url: item.url,
      labels: item.labels,
      priority,
      status,
      agentMatch,
      rankingReason: item.reason,
      lane: item.lane,
      configuredLane: item.configuredLane ?? item.lane,
      laneRouting: item.laneRouting ?? null,
      decomposed: item.decomposed ?? false,
      issueId: item.issueId,
      repoFullName: item.repoFullName,
      claimable: status !== BACKLOG_STATUS && openBlockers.length === 0,
      blockedBy: openBlockers.map((b) => b.number),
      dependencyBlockReason: formatDependencyBlockReason(openBlockers, item.repoFullName),
      linkedPrHealth: item.linkedPrHealth ?? null,
    };
  });
}
