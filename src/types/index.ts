export interface LaneRoutingAnnotation {
  configuredLane: string | null;
  effectiveLane: string | null;
  state: "available" | "disabled" | "unserved" | "temporarily_busy" | "unknown";
  policy: "wait" | "fallback" | "backlog";
  reason: string;
  held: boolean;
  fallbackAuthorized: boolean;
  escalationOnlyFallbackAuthorized: boolean;
  affectedCount: number;
  lastEvidence: {
    source: "config" | "consumer-signal";
    state?: string;
    agentName?: string;
    observedAt?: string;
    retryAfter?: string | null;
    detail?: string;
    stale?: boolean;
  } | null;
}

export interface GitHubIssue {
  number: number;
  title: string;
  body: string | null;
  state: "open" | "closed";
  html_url: string;
  labels: { name: string; color: string }[];
  assignees: { login: string }[];
  comments: number;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
  /** GitHub's issue state reason: null when open and never closed, "reopened" when it was reopened, or the close reason when closed (#1113). */
  state_reason?: string | null;
  pull_request?: { url: string };
  user?: { login?: string } | null;
  author_association?: string | null;
  /** Native GitHub blocked_by links as canonical `owner/repo#N` keys (repo lowercased). Populated by sync ingestion (#1086). */
  nativeBlockedBy?: string[];
  /** GitHub's per-issue dependency counts from the list payload; `blocked_by > 0` means native blockers exist and must be fetched per-issue (#1086). */
  issue_dependencies_summary?: { blocked_by: number; blocking: number } | null;
}

export interface Repository {
  id: string;
  name: string;
  owner: string;
  fullName: string;
  enabled: boolean;
}

export interface Issue {
  id: string;
  number: number;
  title: string;
  body: string | null;
  state: string;
  url: string;
  labels: string[];
  assignees: string[];
  commentsCount: number;
  createdAt: Date;
  updatedAt: Date;
  closedAt: Date | null;
  currentLane?: string | null;
  /**
   * Display-only annotation (#1590): the raw `currentLane` id when it is
   * neither a configured lane nor alias-resolvable — the issue is un-routable.
   * Computed at query time by `withUnroutableLaneAnnotations`; never persisted
   * and does not change the issue's actual lane or status labels.
   */
  unroutableLane?: { rawId: string } | null;
  /**
   * Display/routing annotation (#1955): the effective lane decision for this
   * issue — configured lane, effective destination, availability state,
   * policy, reason, affected count and last evidence. Computed at read time
   * by `withLaneRoutingAnnotations`; never persisted and never rewrites
   * `currentLane`.
   */
  laneRouting?: LaneRoutingAnnotation | null;
  repository: {
    fullName: string;
  };

  // Escalated lane outcome tracking
  decomposed?: boolean;
  decomposedAt?: Date | null;
  decomposedBy?: string | null;
  decomposedNote?: string | null;
  followUpUrls?: string[];

  // Backlog grooming state
  groomedAt?: Date | null;
  groomedBy?: string | null;
  groomingSummary?: string | null;
  notReadyReason?: string | null;
  blockedReason?: string | null;
  /**
   * Open `depends on #N` blockers gating this issue, resolved server-side
   * against every open issue in enabled repos (not the filtered board subset).
   */
  dependencyBlockReason?: string | null;
  /**
   * Why grooming admission (#1065) withholds (enforce) or would withhold
   * (audit) this ready issue from workers. Absent when admission is off.
   */
  admissionWithheldReason?: string | null;
  needsInfoReason?: string | null;
  nextGroomingAction?: string | null;

  // Linked PR health (persisted by reconcile / refresh endpoint)
  linkedPrNumber?: number | null;
  linkedPrUrl?: string | null;
  linkedPrNeedsFollowup?: boolean;
  linkedPrFollowupReasons?: string[];
  linkedPrReviewDecision?: string | null;
  linkedPrMergeState?: string | null;
  linkedPrHealthCheckedAt?: Date | null;
}

/**
 * Issue with full repository relation included.
 * Used by the projects page where issues are fetched with `include: { repository: true }`.
 */
export interface IssueWithRepo extends Omit<Issue, "repository"> {
  repository: Repository;
}

export interface AgentRun {
  id: string;
  agentName: string;
  runType: string;
  status: string;
  startedAt: Date;
  finishedAt: Date | null;
  summary: string | null;
  errorMessage: string | null;
  touchedIssueUrls: string[];
  outcome?: EscalatedOutcome | null;
}

export interface AuditLog {
  id: string;
  actor: string;
  action: string;
  repoFullName: string;
  issueNumber: number | null;
  beforeLabels: string[];
  afterLabels: string[];
  success: boolean;
  errorMessage: string | null;
  createdAt: Date;
}

export type StatusLabel =
  | "status/backlog"
  | "status/ready"
  | "status/in-progress"
  | "status/in-review"
  | "status/blocked"
  | "status/done";
export type AgentLabel = `agent/${string}`;
export type OwnerLabel = `owner/${string}`;
export type PriorityLabel = "priority/p0" | "priority/p1" | "priority/p2" | "priority/p3";
export type TypeLabel = "type/bug" | "type/feature" | "type/chore" | "type/research" | "type/security";
export type ProjectLabel = `project/${string}`;

export interface BoardColumn {
  id: StatusLabel;
  title: string;
}

export const BOARD_COLUMNS: BoardColumn[] = [
  { id: "status/backlog", title: "Backlog" },
  { id: "status/ready", title: "Ready" },
  { id: "status/in-progress", title: "In Progress" },
  { id: "status/in-review", title: "In Review" },
  { id: "status/blocked", title: "Blocked" },
  { id: "status/done", title: "Done" },
];

export const STATUS_LABELS: StatusLabel[] = BOARD_COLUMNS.map((col) => col.id);

/**
 * Statuses that mean an issue is actively in flight (queued or claimed).
 * Used by sync/reconcile to decide which cached issues may be stale.
 */
export const ACTIVE_STATUS_LABELS: StatusLabel[] = ["status/ready", "status/in-progress", "status/in-review"];

export const PRIORITY_LABELS: PriorityLabel[] = ["priority/p0", "priority/p1", "priority/p2", "priority/p3"];

/** Type guard: is `label` one of the allowed `status/*` labels? */
export function isStatusLabel(label: string): label is StatusLabel {
  return (STATUS_LABELS as readonly string[]).includes(label);
}
export const AGENT_PREFIX = "agent/";
export const OWNER_PREFIX = "owner/";

// Lane classification types and constants
// NOTE: These represent the default configuration. For runtime validation,
// use isValidLane() from "@/lib/lane-config" which respects custom lane config.
export type ConfidenceValue = "high" | "medium" | "low";

export const VALID_CONFIDENCE: ConfidenceValue[] = ["high", "medium", "low"];

export function isAgentLabel(label: string): label is AgentLabel {
  return label.startsWith(AGENT_PREFIX);
}

export function isOwnerLabel(label: string): label is OwnerLabel {
  return label.startsWith(OWNER_PREFIX);
}

export function getStatusFromLabels(labels: string[]): StatusLabel | null {
  return STATUS_LABELS.find((l) => labels.includes(l)) ?? null;
}

/**
 * Effective board status for an issue: closed issues are always Done,
 * otherwise the explicit status label, defaulting to Backlog.
 */
export function getEffectiveStatus(labels: string[], state: string): StatusLabel {
  const status = getStatusFromLabels(labels);

  if (state === "closed") return "status/done";
  if (status) return status;

  return "status/backlog";
}

export function getAgentFromLabels(labels: string[]): AgentLabel | null {
  return labels.find(isAgentLabel) as AgentLabel | null;
}

export function getOwnerFromLabels(labels: string[]): OwnerLabel | null {
  return labels.find(isOwnerLabel) as OwnerLabel | null;
}

export function getPriorityFromLabels(labels: string[]): PriorityLabel | null {
  return PRIORITY_LABELS.find((l) => labels.includes(l)) ?? null;
}

/**
 * Status/priority badge colors (#1820) resolve to the vendored Misospace UI
 * theme tokens (vendor/misospace-ui/design/tokens.css), which tune every value
 * per theme for WCAG AA on the tinted badge background. This map only names
 * the token; color VALUES must never be hardcoded here again. Pair the color
 * with the text label — the badge renders via the `.label-tint` class.
 */
export const LABEL_COLOR_TOKENS: Record<string, string> = {
  "status/backlog": "var(--ms-status-backlog)",
  "status/ready": "var(--ms-status-ready)",
  "status/in-progress": "var(--ms-status-in-progress)",
  "status/in-review": "var(--ms-status-in-review)",
  "status/blocked": "var(--ms-status-blocked)",
  "status/done": "var(--ms-status-done)",
  "priority/p0": "var(--ms-priority-p0)",
  "priority/p1": "var(--ms-priority-p1)",
  "priority/p2": "var(--ms-priority-p2)",
  "priority/p3": "var(--ms-priority-p3)",
};

/** Neutral fallback for an unrecognized status/priority label. */
export const LABEL_COLOR_FALLBACK_TOKEN = "var(--ms-status-backlog)";

// ─── Escalated-Lane Outcome Constants ────────────────────────────────────────

export type EscalatedOutcome =
  | "PR_OPENED"
  | "PR_UPDATED"
  | "FOLLOW_UP_CREATED"
  | "DESIGN_COMMENT_POSTED"
  | "DECOMPOSED_SKIPPED"
  | "STUCK";

export const VALID_ESCALATED_OUTCOMES: EscalatedOutcome[] = [
  "PR_OPENED",
  "PR_UPDATED",
  "FOLLOW_UP_CREATED",
  "DESIGN_COMMENT_POSTED",
  "DECOMPOSED_SKIPPED",
  "STUCK",
];

/**
 * Returns true if the given outcome is a valid escalated-lane outcome.
 * No hardcoded agent or repo names — this applies to all agents and repos uniformly.
 */
export function isValidEscalatedOutcome(outcome: string): outcome is EscalatedOutcome {
  return VALID_ESCALATED_OUTCOMES.includes(outcome as EscalatedOutcome);
}

// ─── PR Review-Fix Queue Constants and Helpers ───────────────────────────────

export type PrFixLane = "NORMAL" | "ESCALATED" | "NEEDS_HUMAN";
export type PrFixStatus = "QUEUED" | "FIXED" | "BLOCKED" | "PARKED" | "STALE" | "IGNORED" | "WAITING_EXTERNAL";

export const VALID_PR_FIX_LANES: PrFixLane[] = ["NORMAL", "ESCALATED", "NEEDS_HUMAN"];
export const VALID_PR_FIX_STATUSES: PrFixStatus[] = ["QUEUED", "FIXED", "BLOCKED", "PARKED", "STALE", "IGNORED", "WAITING_EXTERNAL"];

// ─── PR Fix Outcome Constants ────────────────────────────────────────────────
//
// A structured classification of WHY a PR-fix item left the active lane (#1218).
// `BLOCKED` is reserved for a genuine human decision (`human_decision`); every
// bounded retry/no-progress exhaustion and every infrastructure/auth/security
// failure is `PARKED` instead. Keeping these separate stops operational failure
// from masquerading as a design decision in the queue. #1900: the report chain
// can still create a BLOCKED hold mechanically (a no-change run's `blocked`
// report); `PrFixQueueItem.blockedOrigin` records whether the hold is an
// explicit human/operator decision ("human") or a machine settlement
// ("machine"), and only the machine origin — with no human-owned claimant and
// no live hand-out — is reactivatable by fresh actionable change-request
// evidence (recovery row 16a). Unrecorded origin fails closed to the hold.
export type PrFixOutcome =
  | "human_decision"
  | "no_progress"
  | "infra_failure"
  | "security_failure"
  // #1250: fail-closed park for a WAITING_EXTERNAL attempt that named no
  // verifiable external dependency. Operator requeue required; never
  // reactivated by evidence.
  | "invalid_wait";

export const VALID_PR_FIX_OUTCOMES: PrFixOutcome[] = ["human_decision", "no_progress", "infra_failure", "security_failure", "invalid_wait"];

export function isValidPrFixOutcome(value: string): value is PrFixOutcome {
  return VALID_PR_FIX_OUTCOMES.includes(value as PrFixOutcome);
}

export function normalizePrFixOutcome(value?: string | null): PrFixOutcome | null {
  if (!value) return null;
  const normalized = value.trim().toLowerCase();
  return isValidPrFixOutcome(normalized) ? normalized : null;
}

/**
 * The human-decision payload attached to a BLOCKED item (#1218): the question
 * an operator must answer, the concrete options, and any supporting evidence.
 * Every field is optional so a minimally-reported decision still surfaces.
 */
export interface PrFixDecisionContext {
  question?: string;
  options?: string[];
  evidence?: string;
}
// ─── PR Fix Type Constants ───────────────────────────────────────────────────

export type PrFixType = "MERGE_CONFLICT" | "CI_FAILURE" | "REVIEW_FEEDBACK" | "OTHER" | "REBASE";

export const VALID_PR_FIX_TYPES: PrFixType[] = ["MERGE_CONFLICT", "CI_FAILURE", "REVIEW_FEEDBACK", "OTHER", "REBASE"];

export function isValidPrFixType(type: string): type is PrFixType {
  return VALID_PR_FIX_TYPES.includes(type as PrFixType);
}

export function normalizePrFixType(type?: string | null): PrFixType {
  if (!type) return "OTHER";
  const normalized = type.trim().toUpperCase().replace(/-/g, "_");
  if (normalized === "MERGE_CONFLICT" || normalized === "MERGECONFLICT") return "MERGE_CONFLICT";
  if (normalized === "CI_FAILURE" || normalized === "CIFAILURE") return "CI_FAILURE";
  if (normalized === "REVIEW_FEEDBACK" || normalized === "REVIEWFEEDBACK") return "REVIEW_FEEDBACK";
  if (normalized === "REBASE") return "REBASE";
  return isValidPrFixType(normalized) ? normalized : "OTHER";
}

/**
 * Priority ordering for PR fix queue items.
 * Lower number = higher priority.
 * REBASE shares the top slot with MERGE_CONFLICT: it is the mechanical,
 * bounded recovery for a determinable conflict (#1327) and unblocks review
 * convergence for the other lanes, so it outranks code work.
 */
export const PR_FIX_TYPE_PRIORITY: Record<PrFixType, number> = {
  MERGE_CONFLICT: 0,
  REBASE: 0,
  CI_FAILURE: 1,
  REVIEW_FEEDBACK: 2,
  OTHER: 3,
};


export function isValidPrFixLane(lane: string): lane is PrFixLane {
  return VALID_PR_FIX_LANES.includes(lane as PrFixLane);
}

export function isValidPrFixStatus(status: string): status is PrFixStatus {
  return VALID_PR_FIX_STATUSES.includes(status as PrFixStatus);
}

export function normalizePrFixLane(lane?: string | null): PrFixLane {
  if (!lane) return "NORMAL";
  const normalized = lane.trim().toUpperCase().replace(/-/g, "_");
  if (normalized === "NEEDS_HUMAN") return "NEEDS_HUMAN";
  return isValidPrFixLane(normalized) ? normalized : "NEEDS_HUMAN";
}

export function normalizePrFixStatus(status: string): PrFixStatus | null {
  const normalized = status.trim().toUpperCase();
  return isValidPrFixStatus(normalized) ? normalized : null;
}

// ─── Agent Work Lease / Checkpoint Constants and Helpers ─────────────────────

export type AgentWorkState = "CLAIMED" | "IN_PROGRESS" | "BLOCKED" | "DONE" | "RELEASED" | "STALE";
export type AgentWorkCheckpoint = "CLAIMED" | "REPO_PREPARED" | "BRANCH_CREATED" | "CHANGES_MADE" | "TESTS_RUNNING" | "PR_OPENED" | "DONE" | "BLOCKED";

export const VALID_AGENT_WORK_CHECKPOINTS: AgentWorkCheckpoint[] = ["CLAIMED", "REPO_PREPARED", "BRANCH_CREATED", "CHANGES_MADE", "TESTS_RUNNING", "PR_OPENED", "DONE", "BLOCKED"];

export function isValidAgentWorkCheckpoint(checkpoint: string): checkpoint is AgentWorkCheckpoint {
  return VALID_AGENT_WORK_CHECKPOINTS.includes(checkpoint as AgentWorkCheckpoint);
}

export function normalizeAgentWorkState(state: string): AgentWorkState | null {
  const normalized = state.trim().toUpperCase().replace(/-/g, "_");
  if (normalized === "INPROGRESS" || normalized === "IN_PROGRESS") return "IN_PROGRESS";
  if (normalized === "DONE" || normalized === "COMPLETED" || normalized === "COMPLETE") return "DONE";
  if (normalized === "BLOCKED" || normalized === "STUCK") return "BLOCKED";
  if (normalized === "RELEASED" || normalized === "RELEASE") return "RELEASED";
  if (normalized === "STALE" || normalized === "EXPIRED") return "STALE";
  if (normalized === "CLAIMED" || normalized === "CLAIM") return "CLAIMED";
  return null;
}

export function normalizeAgentWorkCheckpoint(checkpoint: string): AgentWorkCheckpoint | null {
  const normalized = checkpoint.trim().toUpperCase().replace(/-/g, "_");
  if (normalized === "INPROGRESS" || normalized === "IN_PROGRESS") return "CLAIMED"; // map to first active checkpoint
  if (normalized === "DONE" || normalized === "COMPLETED" || normalized === "COMPLETE") return "DONE";
  if (normalized === "BLOCKED" || normalized === "STUCK") return "BLOCKED";
  return isValidAgentWorkCheckpoint(normalized) ? normalized : null;
}

// ─── Backlog Grooming Constants and Helpers ──────────────────────────────────

export type GroomAction = "promote_to_ready" | "escalate" | "mark_not_ready" | "mark_needs_info" | "mark_blocked";

export const VALID_GROOM_ACTIONS: GroomAction[] = ["promote_to_ready", "escalate", "mark_not_ready", "mark_needs_info", "mark_blocked"];

export function isValidGroomAction(action: string): action is GroomAction {
  return VALID_GROOM_ACTIONS.includes(action as GroomAction);
}

export const GROOM_ACTION_LABELS: Record<GroomAction, string> = {
  promote_to_ready: "Promote to Ready",
  escalate: "Escalate",
  mark_not_ready: "Keep in Backlog (not ready)",
  mark_needs_info: "Mark Needs Info",
  mark_blocked: "Mark Blocked",
};

/**
 * Which grooming verdict owns each persisted reason field (#1453).
 */
export const REASON_FIELD_OWNER_ACTION = {
  needsInfoReason: "mark_needs_info",
  blockedReason: "mark_blocked",
  notReadyReason: "mark_not_ready",
} as const satisfies Record<string, GroomAction>;

/**
 * True when a stored reason field is superseded legacy text rather than the
 * issue's current explanation (#1453). A hosted-groomer action (GroomAction
 * vocabulary) is the issue's current verdict, so a reason owned by a
 * different verdict is stale — e.g. a promoted issue still carrying a
 * needs-info question. An absent action or one outside the groomer
 * vocabulary (the manual groom route's operator-authored strings, which
 * null superseded fields at write time) supersedes nothing: the stored
 * reason stays visible.
 */
export function isSupersededGroomReason(
  nextGroomingAction: string | null | undefined,
  field: keyof typeof REASON_FIELD_OWNER_ACTION,
): boolean {
  const action = nextGroomingAction?.trim();
  if (!action || !isValidGroomAction(action)) return false;
  return action !== REASON_FIELD_OWNER_ACTION[field];
}
