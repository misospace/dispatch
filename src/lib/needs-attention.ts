/**
 * Derived "Needs Attention" projection (#1541).
 *
 * Human attention is a presentation stage over EXISTING Dispatch records,
 * never a new workflow status: an item is listed only when the current
 * structured state means a person can actually unblock it. The derivation is
 * pure — the collector (see `@/lib/needs-attention-snapshot`) loads rows from
 * Dispatch's Postgres cache with read-only queries and hands them here.
 *
 * Deliberately excluded: healthy autonomous work, ordinary queued work, and
 * transient retry states (WAITING_EXTERNAL, PARKED infra_failure or
 * no_progress — on any type, including conflict/rebase, #1546) — those
 * already have bounded automated recovery and must not consume operator
 * attention. Fail-closed parks that only an operator can clear stay visible:
 * the PARKED `invalid_wait` disposition (#1250) surfaces on every type
 * (#1548) — the disposition, not the type, decides visibility.
 * Resolution is automatic by construction: when the underlying
 * record moves (e.g. fresh evidence requeues a BLOCKED human-decision item,
 * which also clears `decisionDetail`), the item simply stops being derived.
 *
 * `unowned_escalation` (#1797) is derived from another subsystem's row: a #1713
 * escalation demotion that deferred because the linked PR-fix row has no
 * claimant. The hand-out gate refuses an unowned claimant in every mode, so that
 * stall has no automated recovery even though the row itself stays `QUEUED`.
 */

import { claimantIsHumanOwned, prFixOwnershipEvidence } from "@/lib/pr-fix-ownership";

export type NeedsAttentionCategory =
  | "human_decision"
  | "semantic_conflict"
  | "security_failure"
  | "invalid_wait"
  | "review_ready"
  | "ownership_parked"
  | "no_pr_conclusion"
  | "unowned_escalation";

export interface NeedsAttentionDecision {
  question: string | null;
  options: string[];
  evidence: string | null;
}

/**
 * #1797: the PR-fix row whose missing claimant holds the #1713 demotion, plus
 * the read-only steps that repair the row's ownership and end the hold on the
 * issue's lane. Guidance only: the view writes nothing.
 */
export interface NeedsAttentionUnownedEscalation {
  /** The PR-fix row whose missing claimant holds the demotion. */
  repo: string;
  pr: number;
  /** Read-only steps that repair the row's ownership. */
  ownershipRepair: string[];
  /** Read-only statement of what ends the hold on the issue's lane. */
  laneDemotion: string[];
}

export interface NeedsAttentionItem {
  /** Stable identity: `<category>:<source row id>`. */
  id: string;
  category: NeedsAttentionCategory;
  title: string;
  repo: string | null;
  issueNumber: number | null;
  prNumber: number | null;
  /** Direct operator action link where one exists. */
  url: string | null;
  /** Bounded reason derived from structured state — never free-form LLM prose. */
  reason: string;
  /** Structured decision payload, human_decision items only. */
  decision: NeedsAttentionDecision | null;
  /** ISO timestamp the attention state began; drives age sorting. */
  ageStartedAt: string;
  /** 1 = most urgent. */
  urgency: number;
  /** Read-only repair guidance, unowned_escalation items only (#1797). */
  unownedEscalation?: NeedsAttentionUnownedEscalation;
}

export interface NeedsAttentionSnapshot {
  now: string;
  items: NeedsAttentionItem[];
}

export interface PrFixAttentionRow {
  id: string;
  repo: string;
  pr: number;
  issue: number | null;
  url: string | null;
  title: string | null;
  status: string;
  lane: string;
  type: string;
  outcome: string | null;
  decisionDetail: unknown;
  queuedAt: Date | string;
}

export interface AgentExecutionAttentionRow {
  id: string;
  agentName: string;
  executionState: string;
  endedAt: Date | string | null;
  startedAt: Date | string | null;
  lastObservedAt: Date | string;
  workRefUrl: string | null;
  pullRequestNumber: number | null;
  summary: string | null;
}

export interface OwnershipIntentAttentionRow {
  id: string;
  agentName: string;
  agentLabel: string;
  phase: string;
  parkedAt: Date | string | null;
  issue: { number: number; repoFullName: string; title: string; url: string } | null;
}

export interface NoPrConclusionAttentionRow {
  id: string;
  agentName: string;
  outcome: string;
  summary: string | null;
  createdAt: Date | string;
  issue: { number: number; repoFullName: string; title: string; url: string } | null;
}

/**
 * #1797: an escalation PR-fix row the #1713 demotion could not move because it
 * has no claimant, plus the escalation-classified issue that stall holds. The
 * collector re-reads both sides live: the row's lane, its recorded claimant pair,
 * and the issue's lane. The persisted deferral stamp only dates the stall.
 */
export interface UnownedEscalationAttentionRow {
  /** The `PrFixQueueItem` whose missing claimant holds the demotion. */
  id: string;
  repo: string;
  pr: number;
  claimant: string | null;
  claimantSource: string | null;
  deferredAt: Date | string;
  issue: { number: number; repoFullName: string; title: string; url: string };
}

export interface NeedsAttentionInput {
  now: Date | string;
  prFixItems: PrFixAttentionRow[];
  agentExecutions: AgentExecutionAttentionRow[];
  ownershipIntents: OwnershipIntentAttentionRow[];
  noPrConclusions: NoPrConclusionAttentionRow[];
  /**
   * #1797: escalation PR-fix rows whose #1713 demotion deferred for a missing
   * claimant, joined to the escalation-classified issue they hold.
   */
  unownedEscalations: UnownedEscalationAttentionRow[];
  /**
   * The declared PR-fix worker space (#1615), lowercase — what tells "names a
   * dispatchable worker" from "names nobody". Unset declares no space, so nothing
   * is human-owned: the same fail-open reading the hand-out gate gives an unset
   * `DISPATCH_PR_FIX_AGENTS`.
   */
  workerAgents?: ReadonlySet<string>;
}

/** `https://github.com/<owner>/<repo>/...` prefix → `<owner>/<repo>`. */
function repoFromUrl(url: string | null): string | null {
  if (!url) return null;
  const match = /^https:\/\/github\.com\/([^/]+)\/([^/#?]+)(?:\/|$|#|\?)/.exec(url);
  return match ? `${match[1]}/${match[2]}` : null;
}

/**
 * Parse the persisted `decisionDetail` Json defensively (#1218 shape:
 * `{ question?, options?, evidence? }`). Anything malformed degrades to
 * nulls/empty rather than throwing — a malformed payload must never take the
 * projection down.
 */
function parseDecision(detail: unknown): NeedsAttentionDecision {
  if (typeof detail !== "object" || detail === null || Array.isArray(detail)) {
    return { question: null, options: [], evidence: null };
  }
  const record = detail as Record<string, unknown>;
  const question = typeof record.question === "string" && record.question.trim() ? record.question : null;
  const options = Array.isArray(record.options)
    ? record.options.filter((o): o is string => typeof o === "string")
    : [];
  const evidence = typeof record.evidence === "string" && record.evidence.trim() ? record.evidence : null;
  return { question, options, evidence };
}

/** An undeclared worker space: nothing is human-owned (#1615 fail-open). */
const EMPTY_WORKER_AGENTS: ReadonlySet<string> = new Set<string>();

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function prFixUrl(item: PrFixAttentionRow): string | null {
  if (item.url) return item.url;
  return `https://github.com/${item.repo}/pull/${item.pr}`;
}

/**
 * Outcomes that name a bounded automated state (#1546). #1544 excludes these
 * from the view — they have bounded automated recovery — so a conflict/rebase
 * `type` alone must not promote such a row into it. A PARKED row without an
 * outcome carries the implicit `no_progress` park (`resolvePrFixOutcome`,
 * #1218: PARKED is the explicit outcome or `no_progress`), so it counts as
 * automated as well. Fail-closed parks that require an operator action
 * (`invalid_wait`, #1250) are NOT automated states and stay visible.
 */
function isAutomatedDisposition(item: PrFixAttentionRow): boolean {
  if (item.outcome === "no_progress" || item.outcome === "infra_failure") return true;
  return item.status === "PARKED" && item.outcome === null;
}

function derivePrFixItem(item: PrFixAttentionRow): NeedsAttentionItem | null {
  const blockedOrParked = item.status === "BLOCKED" || item.status === "PARKED";
  if (!blockedOrParked) return null;
  const conflictType = item.type === "MERGE_CONFLICT" || item.type === "REBASE";
  if (item.outcome === "human_decision") {
    // A BLOCKED item carrying the #1218 decision payload: the operator owns
    // the call, so this outranks every other classification of the same row.
    return {
      id: `human_decision:${item.id}`,
      category: "human_decision",
      title: item.title ?? `${item.repo}#${item.pr}`,
      repo: item.repo,
      issueNumber: item.issue,
      prNumber: item.pr,
      url: prFixUrl(item),
      reason: "worker escalated a decision an operator must make",
      decision: parseDecision(item.decisionDetail),
      ageStartedAt: toIso(item.queuedAt),
      urgency: 1,
    };
  }
  if (item.status === "PARKED" && item.outcome === "security_failure") {
    // Durable security failure (#1218): parked without the needs-human label
    // because requeueing is never automatic — only a human can act. The
    // outcome names this disposition explicitly, so it outranks the type-based
    // conflict classification below (#1546).
    return {
      id: `security_failure:${item.id}`,
      category: "security_failure",
      title: item.title ?? `${item.repo}#${item.pr}`,
      repo: item.repo,
      issueNumber: item.issue,
      prNumber: item.pr,
      url: prFixUrl(item),
      reason: "durable security failure parked for operator intervention",
      decision: null,
      ageStartedAt: toIso(item.queuedAt),
      urgency: 2,
    };
  }
  if (item.status === "PARKED" && item.outcome === "invalid_wait") {
    // Fail-closed invalid external wait (#1250): an external wait without a
    // verifiable dependency parked the row and an operator requeue is
    // required (it sits in FAIL_CLOSED_PARK_OUTCOMES next to
    // security_failure, src/lib/pr-fix-recovery.ts). The disposition, not
    // the type, decides visibility (#1548), so this surfaces on every type —
    // it outranks the type-gated conflict classification below.
    return {
      id: `invalid_wait:${item.id}`,
      category: "invalid_wait",
      title: item.title ?? `${item.repo}#${item.pr}`,
      repo: item.repo,
      issueNumber: item.issue,
      prNumber: item.pr,
      url: prFixUrl(item),
      reason: "fail-closed park: external wait without a verifiable dependency; operator requeue required",
      decision: null,
      ageStartedAt: toIso(item.queuedAt),
      urgency: 2,
    };
  }
  if (conflictType && !isAutomatedDisposition(item)) {
    // Semantic rebase/conflict the worker correctly refused (#1327 lane
    // shape): mechanical automation must not churn on it, so it waits here
    // for a human call. The conflict/rebase `type` is only a subject, not a
    // disposition (#1546): a row whose outcome names an automated state
    // (no_progress / infra_failure, including PARKED's implicit no_progress)
    // has bounded recovery and stays out of the view. A BLOCKED row carries
    // the human-owned hold itself (#1218 reserves BLOCKED for a human
    // decision), so legacy conflict rows without an outcome still surface.
    return {
      id: `semantic_conflict:${item.id}`,
      category: "semantic_conflict",
      title: item.title ?? `${item.repo}#${item.pr}`,
      repo: item.repo,
      issueNumber: item.issue,
      prNumber: item.pr,
      url: prFixUrl(item),
      reason: "automation correctly refused a semantic rebase/conflict; operator decision required",
      decision: null,
      ageStartedAt: toIso(item.queuedAt),
      urgency: 2,
    };
  }
  // PARKED no_progress / infra_failure and non-human BLOCKED outcomes on
  // non-conflict types are bounded automated states or retryable/transient —
  // not attention-worthy.
  return null;
}

function deriveAgentExecution(row: AgentExecutionAttentionRow): NeedsAttentionItem | null {
  // AWAITING_REVIEW (#1495) is the structured "agent finished, operator
  // review is the unblocking action" state; a terminal `endedAt` makes it
  // resolved either way.
  if (row.executionState !== "AWAITING_REVIEW" || row.endedAt != null) return null;
  const title = row.summary?.trim() || `${row.agentName} finished work awaiting review`;
  return {
    id: `review_ready:${row.id}`,
    category: "review_ready",
    title,
    repo: repoFromUrl(row.workRefUrl),
    issueNumber: null,
    prNumber: row.pullRequestNumber,
    url: row.workRefUrl,
    reason: "agent work is complete and awaiting operator review",
    decision: null,
    ageStartedAt: toIso(row.startedAt ?? row.lastObservedAt),
    urgency: 3,
  };
}

function deriveOwnershipIntent(row: OwnershipIntentAttentionRow): NeedsAttentionItem | null {
  // §8.7 fail-closed park (#1254): bounded Phase-B forge retries exhausted,
  // intent parked for the operator instead of retrying forever.
  if (row.phase !== "pending" || row.parkedAt == null) return null;
  const issue = row.issue;
  return {
    id: `ownership_parked:${row.id}`,
    category: "ownership_parked",
    title: issue?.title ?? `${issue?.repoFullName ?? "unknown"}#${issue?.number ?? "?"}`,
    repo: issue?.repoFullName ?? null,
    issueNumber: issue?.number ?? null,
    prNumber: null,
    url: issue?.url ?? (issue ? `https://github.com/${issue.repoFullName}/issues/${issue.number}` : null),
    reason: `ownership release parked after bounded forge retries for ${row.agentLabel}; operator intervention required`,
    decision: null,
    ageStartedAt: toIso(row.parkedAt),
    urgency: 2,
  };
}

function deriveNoPrConclusion(row: NoPrConclusionAttentionRow): NeedsAttentionItem | null {
  const issue = row.issue;
  // A live no-PR-conclusion park (#1506) only ends on a content edit or an
  // operator clear, so resolving it is genuinely a human action.
  return {
    id: `no_pr_conclusion:${row.id}`,
    category: "no_pr_conclusion",
    title: issue?.title ?? `${issue?.repoFullName ?? "unknown"}#${issue?.number ?? "?"}`,
    repo: issue?.repoFullName ?? null,
    issueNumber: issue?.number ?? null,
    prNumber: null,
    url: issue?.url ?? (issue ? `https://github.com/${issue.repoFullName}/issues/${issue.number}` : null),
    reason: `agent ${row.agentName} reported ${row.outcome}; clear the park or edit the issue to resume`,
    decision: null,
    ageStartedAt: toIso(row.createdAt),
    urgency: 3,
  };
}

/**
 * #1797: the read-only repair steps for an unowned escalation row. Ownership
 * repair and lane demotion are two different things: a dispatchable claimant
 * makes the row hand-out-able, but only the demotion itself moves the issue
 * off the escalation lane.
 */
const OWNERSHIP_REPAIR_STEPS: string[] = [
  "Give the linked issue a dispatchable owner: label it with exactly one agent/<worker> label that names a declared PR-fix worker, or let a live lease on the issue name its holder.",
  "Re-ingest the PR-fix row or requeue it, so it resolves the claimant again from the issue's live lease or labels.",
  "If the row's recorded claimant names someone outside the declared PR-fix worker space, clear it with POST /api/pr-fix-queue/claimant and action \"clear\".",
  "Stamping or transferring a claimant makes the row dispatchable, but it does not demote the issue: #1713 refuses to move a row with an operator-owned claimant.",
];

const LANE_DEMOTION_STEPS: string[] = [
  "The issue stays escalation-classified until the demotion lands.",
  "The demotion lands on the next settled PR follow-up, once the row's claimant resolves to a dispatchable worker. The item then disappears.",
];

/**
 * #1797: an issue held escalation-classified by a PR-fix row nobody can be handed
 * work under. The #1713 demotion refuses to move such a row off the escalation
 * lane (the #1569 gate refuses it in every mode, so a transfer would strand it
 * with no automated route back) and refuses to demote the issue with it, and no
 * automated writer can give the row a claimant.
 *
 * "Unowned" is the demotion's own human-ownership rule, so an operator's
 * deliberate call is never relabeled as a missing claimant: no recorded claimant
 * (`missing`/`ambiguous`/legacy) is unowned, as is a claimant from an
 * unauthenticated source (issue label or PR author) naming an identity outside
 * the declared worker space; an operator stamp or a declared worker is owned.
 */
function deriveUnownedEscalation(
  row: UnownedEscalationAttentionRow,
  workerAgents: ReadonlySet<string>,
): NeedsAttentionItem | null {
  const recorded = row.claimant?.trim() ?? "";
  const namedNonWorker =
    recorded !== "" &&
    claimantIsHumanOwned(
      prFixOwnershipEvidence({ claimant: row.claimant, claimantSource: row.claimantSource }),
      workerAgents,
    );
  // A recorded claimant that is neither absent nor human-owned names someone
  // dispatchable: the row is owned, so it holds nothing an operator must unblock.
  if (recorded !== "" && !namedNonWorker) return null;
  return {
    id: `unowned_escalation:${row.id}`,
    category: "unowned_escalation",
    title: row.issue.title,
    repo: row.issue.repoFullName,
    issueNumber: row.issue.number,
    prNumber: null,
    url: row.issue.url,
    reason: namedNonWorker
      ? `escalation demotion deferred: the PR-fix row for ${row.repo}#${row.pr} names ${recorded}, outside the declared PR-fix worker space`
      : `escalation demotion deferred: the PR-fix row for ${row.repo}#${row.pr} has no claimant`,
    decision: null,
    ageStartedAt: toIso(row.deferredAt),
    urgency: 2,
    unownedEscalation: {
      repo: row.repo,
      pr: row.pr,
      ownershipRepair: [...OWNERSHIP_REPAIR_STEPS],
      laneDemotion: [...LANE_DEMOTION_STEPS],
    },
  };
}

/**
 * Derive the full Needs Attention view from the collected rows. The input is
 * authoritative current state, so re-deriving after any underlying change
 * (new comment evidence requeuing a blocked item, an execution ending, an
 * operator clearing a park) reclassifies or removes items automatically —
 * the projection holds no state of its own.
 */
export function computeNeedsAttention(input: NeedsAttentionInput): NeedsAttentionSnapshot {
  const workerAgents = input.workerAgents ?? EMPTY_WORKER_AGENTS;
  const items = [
    ...input.prFixItems.map(derivePrFixItem),
    ...input.agentExecutions.map(deriveAgentExecution),
    ...input.ownershipIntents.map(deriveOwnershipIntent),
    ...input.noPrConclusions.map(deriveNoPrConclusion),
    ...input.unownedEscalations.map((row) => deriveUnownedEscalation(row, workerAgents)),
  ].filter((item): item is NeedsAttentionItem => item !== null);
  items.sort((a, b) => {
    if (a.urgency !== b.urgency) return a.urgency - b.urgency;
    const byAge = a.ageStartedAt.localeCompare(b.ageStartedAt);
    if (byAge !== 0) return byAge;
    return a.id.localeCompare(b.id);
  });
  return { now: toIso(input.now), items };
}

/** Human-facing group labels, urgency-ordered for the UI. */
export const NEEDS_ATTENTION_CATEGORIES: Array<{
  category: NeedsAttentionCategory;
  label: string;
  urgency: number;
}> = [
  { category: "human_decision", label: "Human decision", urgency: 1 },
  { category: "semantic_conflict", label: "Semantic conflict", urgency: 2 },
  { category: "security_failure", label: "Security failure", urgency: 2 },
  { category: "invalid_wait", label: "Invalid external wait", urgency: 2 },
  { category: "ownership_parked", label: "Ownership parked", urgency: 2 },
  { category: "unowned_escalation", label: "Unowned escalation", urgency: 2 },
  { category: "review_ready", label: "Review ready", urgency: 3 },
  { category: "no_pr_conclusion", label: "No-PR conclusion", urgency: 3 },
];
