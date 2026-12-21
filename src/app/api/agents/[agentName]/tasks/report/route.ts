import { NextResponse } from "next/server";
import { createHash } from "node:crypto";
import { Prisma } from "@prisma/client";
import { errorResponse, handleApiError, readJsonObjectBody } from "@/lib/api-errors";
import { canonicalJson } from "@/lib/json";
import { prisma } from "@/lib/prisma";
import { authorizeRequest, authErrorResponse, getBoundWorkerAgent } from "@/lib/auth";
import { enforceWorkerAgentScope } from "@/lib/worker-identity";
import {
  resolvePrFixFromAgentReport,
  parseRebaseRefusal,
  normalizeQueueRepo,
  MAX_EVIDENCE_LENGTH,
  type ResolvePrFixFromAgentReportResult,
} from "@/lib/pr-fix-queue";
import { isValidPrFixOutcome, VALID_PR_FIX_OUTCOMES, type PrFixDecisionContext } from "@/types";
import {
  resolveAlreadyDoneFromAgentReport,
  type ReportCloseCriterion,
  type ResolveAlreadyDoneResult,
} from "@/lib/report-close";
import { asRepoFilePath } from "@/lib/groomer/close-grounding";
import { parseExecutionMetadata } from "@/lib/execution-metadata";
import { PLAN_LIMITS } from "@/lib/groomer/plan";
import { getLiveIssueLabels } from "@/lib/claim-gate";
import { recordLifecycleEventQuietly } from "@/lib/issue-lifecycle";
import { isNoPrConclusionOutcome, recordNoPrConclusion } from "@/lib/no-pr-conclusion";
import {
  clearBlockedExternalPark,
  deriveBlockedExternalDescriptor,
  isBlockedExternalOutcome,
  isFreshWorkOutcome,
  recordBlockedExternalSettlement,
  type BlockedExternalOutcome,
} from "@/lib/blocked-external-park";
import { AGENT_PREFIX, getAgentFromLabels } from "@/types";
import { enforceRateLimit } from "@/lib/rate-limit";
import {
  parseEscalationBrief,
  type EscalationBrief,
} from "@/lib/escalation-outcome";
import { resolveEscalationTarget, type EscalationTargetConfig } from "@/lib/escalation-target";
import {
  applyEscalationTransfer,
  isTerminalEscalationTransferResult,
  type EscalationTransferClient,
  type EscalationTransferResult,
} from "@/lib/escalation-transfer";

// The worker contract records exactly one report per task cycle and cycles are
// model-driven (minutes apart); a burst is a broken client, and report
// resolution can trigger GitHub round-trips.
const RATE_LIMIT = { limit: 30, windowMs: 60_000 } as const;

const VALID_TASK_TYPES = ["implement", "followup-pr"] as const;
type ValidTaskType = (typeof VALID_TASK_TYPES)[number];

const VALID_OUTCOMES = [
  "pr_opened",
  "pr_updated",
  "issue_updated",
  "issue_closed",
  "blocked",
  "failed",
  "no_changes_needed",
  "already_addressed",
  "already_done",
  "handed-off",
  "waiting-external",
  "capacity-exhausted",
  // #1917: the worker hit an unresolved design question and hands the item to
  // the configured escalation identity. It is a transfer, not a failure.
  "escalated",
] as const;
type ValidOutcome = (typeof VALID_OUTCOMES)[number];

/** Internal signal for a malformed already_done close proposal; mapped to 400. */
class CloseValidationError extends Error {}

export interface TaskReportBody {
  taskType: ValidTaskType;
  outcome: ValidOutcome;
  repoFullName?: string;
  issueNumber?: number;
  pullRequestNumber?: number;
  pullRequestUrl?: string;
  summary?: string;
  error?: string;
  // #1121: evidence string (commit SHAs / paths) carried by an already_addressed report; recorded in settlement history.
  evidence?: string;
  // #1218: for a `blocked` report, the structured reason. `human_decision`
  // marks BLOCKED with the decision payload; anything else (or a bare give-up)
  // marks PARKED. Validated against PrFixOutcome.
  blockReason?: string;
  // #1218: the human-decision payload attached to a `human_decision` block.
  decision?: PrFixDecisionContext;
  // #1143: the already_done close proposal. The worker supplies per-criterion
  // pinned excerpts; Dispatch re-derives the catalog and applies the shared
  // close policy. Not close authorization on its own.
  close?: { criteria: ReportCloseCriterion[] };
  // #1120: worker-reported task start time (ISO 8601). Accepted only when
  // parseable, not in the future, and within 24h of the report; otherwise
  // omitted and the report time is used. It participates in the idempotency
  // payload hash like the other fields.
  startedAt?: string;
  // The (id, generation) attempt token next-task issued on this followup-pr
  // task, echoed back by the worker (#1074). Required for PR-fix queue
  // settlement; part of the report's payload identity (idempotency hash).
  prFixItem?: { id: string; generation: number; handoutToken?: string } | null;
  capacity?: string;
  // #1250: structured external-wait contract for a `waiting-external`
  // report. Validated (bounded) at the mark writer; a missing or malformed
  // contract fails closed to PARKED/`invalid_wait` rather than a cooldown
  // wait. Part of the report's payload identity (idempotency hash).
  externalWait?: Record<string, unknown>;
  // #1675: structured nonmechanical-conflict refusal from the mechanical
  // rebase executor, attached to a `blocked` report. Shape-validated (bounded)
  // here so a malformed value is a 400; only an explicit
  // `nonmechanical_conflict` kind authorizes the one-way REBASE→fix episode
  // transfer — every other value settles ordinarily. Part of the report's
  // payload identity (idempotency hash).
  rebaseRefusal?: Record<string, unknown>;
  // #1183: optional worker-supplied execution metadata (worker product,
  // model, effective reasoning effort, runtime/config revision, cohort
  // label). Validated fail-closed by parseExecutionMetadata; the parsed bag
  // participates in the idempotency payload hash like the other fields.
  executionMetadata?: Record<string, string>;
  // #1917: the bounded brief of an `escalated` report: the design question
  // the worker could not answer, and the operator-configured target that has
  // to answer it. Ignored (never parsed, never hashed) for every other
  // outcome, like `evidence`.
  escalation?: EscalationBrief;
}

function deriveStatus(outcome: ValidOutcome): string {
  if (outcome === "handed-off") return "handed-off";
  if (outcome === "failed") return "failed";
  if (outcome === "blocked") return "blocked";
  if (outcome === "waiting-external") return "waiting-external";
  // #1256: neutral terminal status — the worker's capacity gave the attempt
  // back; nothing succeeded or failed.
  if (outcome === "capacity-exhausted") return "capacity-exhausted";
  // #1917: the attempt ended in a hand-off to the escalation identity, which
  // is neither a completion nor a failure.
  if (outcome === "escalated") return "escalated";
  return "completed";
}

// #1120: optional worker-reported start time. Accepted only when it is a
// string that parses to a real date, is not in the future, and is no more
// than MAX_STARTED_AT_AGE_MS before the report; anything else silently falls
// back to the report time so a clock-skewed or bogus value can never produce
// a negative or absurd duration.
const MAX_STARTED_AT_AGE_MS = 24 * 60 * 60 * 1000;

// Require an extended ISO 8601 timestamp with timezone (Z or ±HH:MM), e.g.
// 2026-10-03T04:20:58Z or 2026-10-03T04:20:58.123456+00:00 (Python isoformat).
// Date-only, bare-year, and locale-ambiguous strings are malformed → fallback.
const ISO_8601_TIMESTAMP_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

function resolveReportedStartedAt(rawStartedAt: unknown, now: Date): string | undefined {
  if (typeof rawStartedAt !== "string") return undefined;
  if (!ISO_8601_TIMESTAMP_PATTERN.test(rawStartedAt)) return undefined;
  const parsed = new Date(rawStartedAt);
  const time = parsed.getTime();
  if (Number.isNaN(time)) return undefined;
  if (time > now.getTime()) return undefined;
  if (now.getTime() - time > MAX_STARTED_AT_AGE_MS) return undefined;
  return parsed.toISOString();
}

async function resolveIssueId(
  repoFullName: string | undefined,
  issueNumber: number | undefined,
): Promise<string | null> {
  if (!repoFullName || issueNumber === undefined) return null;

  const repo = await prisma.repository.findUnique({
    where: { fullName: repoFullName },
    select: { id: true },
  });

  if (!repo) return null;

  const issue = await prisma.issue.findUnique({
    where: { repositoryId_number: { repositoryId: repo.id, number: issueNumber } },
    select: { id: true },
  });

  return issue?.id ?? null;
}

/**
 * Durable run→fix-round association (#1183 review): verify the echoed
 * (id, generation) attempt token against real queue state before stamping it
 * on the AgentRun. Authority for the STAMP is identity agreement — the item
 * exists, its queue-normalized repo/PR matches the report's coordinates, and
 * the generation is one the item actually reached (1..item.generation: a
 * superseded generation still names a round that really ran; a future one is
 * fail-closed rejected as a forged identity). Settlement authority stays
 * separate: the resolver still requires the hand-out token to mutate the
 * queue. The stamp records which fix round the execution claims to have
 * implemented, never a timestamp guess.
 */
async function verifyPrFixAttemptIdentity(
  prFixItem: { id: string; generation: number } | null | undefined,
  repoFullName: string | undefined,
  pullRequestNumber: number | undefined,
): Promise<{ itemId: string; generation: number } | null> {
  if (!prFixItem) return null;
  if (!repoFullName) return null;
  if (typeof pullRequestNumber !== "number" || !Number.isInteger(pullRequestNumber)) {
    return null;
  }
  const item = await prisma.prFixQueueItem.findUnique({
    where: { id: prFixItem.id },
    select: { id: true, repo: true, pr: true, generation: true },
  });
  if (!item) return null;
  // Queue writes fold repo through normalizeQueueRepo (#1145); compare folded.
  if (item.repo !== normalizeQueueRepo(repoFullName) || item.pr !== pullRequestNumber) {
    return null;
  }
  if (prFixItem.generation > item.generation) return null;
  return { itemId: item.id, generation: prFixItem.generation };
}

/**
 * Worker-tier scope check for an `already_done` close (dispatch#1143 review of
 * #1219): the close can ONLY target one concrete issue that is both
 *
 *   (a) tracked in Dispatch's cache (so the close's Prisma mirror update is
 *       not a no-op on a ghost issue), AND
 *   (b) live-assigned to the token-derived worker (`agent/<bound name>` is
 *       present in GitHub's live label set for the issue).
 *
 * The check hits GitHub for the live label set — the Prisma cache can lag a
 * claim made directly on GitHub (#1037), so a stale `agent/<bound>` in cache
 * would let a worker close an issue Dispatch thinks is theirs but another
 * agent actually owns on the forge. Maintainer-tier callers (basic / OIDC /
 * maintainer bearer / auth-disabled) bypass the gate; the close proceeds even
 * for an untracked issue. Errors thrown by the live fetch surface as 503 with
 * a fail-closed refusal — the close never lands on an unreadable assignment.
 *
 * Returns a `NextResponse` to return when the gate denies, or `null` when the
 * gate allows.
 */
async function enforceAlreadyDoneWorkerScope(
  auth: Awaited<ReturnType<typeof authorizeRequest>>,
  repoFullName: string,
  issueNumber: number,
): Promise<NextResponse<{ error: string }> | null> {
  // Maintainer / OIDC / basic / auth-disabled callers are unconstrained —
  // the route's agent-name URL gate already passed.
  if (!auth.authorized) return null;
  if (auth.type !== "bearer" || auth.tier !== "worker") return null;

  const bound = getBoundWorkerAgent(auth);
  // An unbound legacy worker token has no agent identity to scope against —
  // it cannot close a tracked issue on someone else's behalf; deny.
  if (!bound) {
    return errorResponse(
      "Worker token is not bound to an agent; an already_done close requires a bound worker credential or a maintainer token",
      403,
    );
  }

  const issueId = await resolveIssueId(repoFullName, issueNumber);
  if (!issueId) {
    return errorResponse(
      `Worker token is bound to agent "${bound}" and may only close issues Dispatch tracks; ${repoFullName}#${issueNumber} is not tracked`,
      403,
    );
  }

  // The labels GitHub currently has are authoritative for the assignment
  // decision (matches the issue-status and claim gates — #1037).
  let liveLabels: string[];
  try {
    liveLabels = await getLiveIssueLabels(repoFullName, issueNumber);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Unknown error";
    return errorResponse(
      `Could not verify live GitHub labels for ${repoFullName}#${issueNumber}: ${message}`,
      503,
    );
  }

  if (getAgentFromLabels(liveLabels) !== `${AGENT_PREFIX}${bound}`) {
    return errorResponse(
      `Worker token is bound to agent "${bound}" and may only close issues live-assigned to it; ${repoFullName}#${issueNumber} is not assigned to that agent`,
      403,
    );
  }

  return null;
}

/**
 * #1510 review round 2: the park withholds queue pickup for the named issue,
 * so a worker-tier report may only park an issue the credential's agent
 * actually owns. This mirrors `enforceAlreadyDoneWorkerScope` (#1143) and the
 * #1129 status gate: live GitHub labels are authoritative for the assignment
 * decision, because the Prisma cache can lag a claim made directly on GitHub
 * (#1037). Maintainer-tier callers (basic / OIDC / maintainer bearer /
 * auth-disabled) bypass the gate — operators may conclude any issue.
 *
 * Unlike the already_done close, this gate is a SKIP, not a refusal: the park
 * is a best-effort side effect and the report must never fail over it (a 5xx
 * retry would land in the duplicate branch and never re-park). An unreadable
 * live assignment therefore withholds the park and lets the report land.
 *
 * Returns the skip reason to echo in `conclusionPark.reason`, or null when
 * the park may proceed.
 */
async function parkAssignmentSkipReason(
  auth: Awaited<ReturnType<typeof authorizeRequest>>,
  repoFullName: string,
  issueNumber: number,
): Promise<string | null> {
  if (!auth.authorized) return null;
  if (auth.type !== "bearer" || auth.tier !== "worker") return null;
  const bound = getBoundWorkerAgent(auth);
  // Unreachable in practice — the route's worker-scope gate refuses an
  // unbound worker token before any side effect — but a worker-tier
  // credential with no determinable identity must not park anything.
  if (!bound) return "not-assigned";
  let liveLabels: string[];
  try {
    liveLabels = await getLiveIssueLabels(repoFullName, issueNumber);
  } catch (err) {
    console.warn(
      `[no-pr-conclusion] could not verify live assignment of ${repoFullName}#${issueNumber} for ${bound}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return "assignment-unverified";
  }
  if (getAgentFromLabels(liveLabels) !== `${AGENT_PREFIX}${bound}`) {
    return "not-assigned";
  }
  return null;
}

function buildTouchedUrls(
  report: TaskReportBody,
): string[] {
  const urls: string[] = [];

  if (report.repoFullName && report.issueNumber !== undefined) {
    urls.push(`https://github.com/${report.repoFullName}/issues/${report.issueNumber}`);
  }

  if (report.pullRequestUrl) {
    urls.push(report.pullRequestUrl);
  } else if (report.repoFullName && report.pullRequestNumber !== undefined) {
    urls.push(`https://github.com/${report.repoFullName}/pull/${report.pullRequestNumber}`);
  }

  return urls;
}

function reportPayloadHash(
  payload: Omit<TaskReportBody, "startedAt"> & { startedAt?: unknown },
): string {
  return createHash("sha256").update(canonicalJson(payload)).digest("hex");
}

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ agentName: string }> },
) {
  const { agentName } = await params;

  // Authenticate
  const auth = await authorizeRequest(request);
  if (!auth.authorized) {
    return authErrorResponse(auth);
  }

  const limited = enforceRateLimit(`tasks-report:${auth.throttleKey}`, RATE_LIMIT);
  if (limited) return limited;

  // A bound worker credential may only report for its own agent; an unbound
  // legacy worker token is refused on this identity-scoped route (#1129).
  const scopeError = await enforceWorkerAgentScope(auth, agentName);
  if (scopeError) return scopeError;

  const parsed = await readJsonObjectBody(request, { rejectArrays: true });
  if ("error" in parsed) return parsed.error;
  const raw = parsed.body;

  const taskType = raw.taskType;
  if (typeof taskType !== "string" || !VALID_TASK_TYPES.includes(taskType as ValidTaskType)) {
    return errorResponse(`Invalid taskType. Must be one of: ${VALID_TASK_TYPES.join(", ")}`, 400);
  }

  const outcome = raw.outcome;
  if (typeof outcome !== "string" || !VALID_OUTCOMES.includes(outcome as ValidOutcome)) {
    return errorResponse(`Invalid outcome. Must be one of: ${VALID_OUTCOMES.join(", ")}`, 400);
  }

  if (outcome === "capacity-exhausted") {
    if (typeof raw.capacity !== "string" || raw.capacity.trim().length === 0 || raw.capacity.trim().length > 200) {
      return errorResponse("capacity must be a non-empty recognized capacity identifier of at most 200 characters", 400);
    }
    if (!raw.prFixItem || typeof raw.prFixItem !== "object" || Array.isArray(raw.prFixItem)) {
      return errorResponse("capacity-exhausted requires the issued prFixItem { id, generation } token", 400);
    }
    // #1256 review: the release is fenced to the EXACT issued hand-out, so
    // the per-hand-out receipt token is a hard gate for this outcome (other
    // outcomes never required it and are unchanged).
    const rawCapacityAttempt = raw.prFixItem as { handoutToken?: unknown };
    if (typeof rawCapacityAttempt.handoutToken !== "string" || rawCapacityAttempt.handoutToken.trim().length === 0) {
      return errorResponse("capacity-exhausted requires the issued prFixItem.handoutToken receipt token", 400);
    }
    // The outcome's entire effect is the queue settlement; a report without
    // the PR coordinates would record an AgentRun and silently settle nothing.
    // Claimed-issue exhaustion uses POST /api/issues/capacity-handoff instead.
    if (typeof raw.repoFullName !== "string" || raw.repoFullName.trim() === "" || typeof raw.pullRequestNumber !== "number") {
      return errorResponse("capacity-exhausted requires repoFullName and pullRequestNumber (issue work uses POST /api/issues/capacity-handoff)", 400);
    }
  }

  if (raw.issueNumber !== undefined && (typeof raw.issueNumber !== "number" || !Number.isInteger(raw.issueNumber))) {
    return errorResponse("issueNumber must be an integer", 400);
  }

  if (raw.pullRequestNumber !== undefined && (typeof raw.pullRequestNumber !== "number" || !Number.isInteger(raw.pullRequestNumber))) {
    return errorResponse("pullRequestNumber must be an integer", 400);
  }

  const stringFields: readonly string[] = ["repoFullName", "pullRequestUrl", "summary", "error", "evidence", "capacity"];
  for (const field of stringFields) {
    if (raw[field] !== undefined && typeof raw[field] !== "string") {
      return errorResponse(`${field} must be a string`, 400);
    }
  }

  // #1218: a `blocked` report may carry a structured reason and a
  // human-decision payload. Validate both here so a malformed value is a 400
  // rather than a silently-ignored field. They are only meaningful for a
  // `blocked` outcome; the resolver ignores them otherwise.
  let blockReason: string | undefined;
  if (raw.blockReason !== undefined) {
    if (typeof raw.blockReason !== "string" || !isValidPrFixOutcome(raw.blockReason.trim())) {
      return errorResponse(
        `blockReason must be one of: ${VALID_PR_FIX_OUTCOMES.join(", ")}`,
        400,
      );
    }
    blockReason = raw.blockReason.trim();
  }

  let decision: PrFixDecisionContext | undefined;
  if (raw.decision !== undefined && raw.decision !== null) {
    if (typeof raw.decision !== "object" || Array.isArray(raw.decision)) {
      return errorResponse("decision must be an object", 400);
    }
    const rawDecision = raw.decision as Record<string, unknown>;
    const parsedDecision: PrFixDecisionContext = {};
    if (rawDecision.question !== undefined && rawDecision.question !== null) {
      if (typeof rawDecision.question !== "string") {
        return errorResponse("decision.question must be a string", 400);
      }
      if (rawDecision.question.trim()) parsedDecision.question = rawDecision.question.trim();
    }
    if (rawDecision.options !== undefined && rawDecision.options !== null) {
      if (!Array.isArray(rawDecision.options) || rawDecision.options.some((o) => typeof o !== "string")) {
        return errorResponse("decision.options must be an array of strings", 400);
      }
      const options = (rawDecision.options as string[]).map((o) => o.trim()).filter(Boolean);
      if (options.length > 0) parsedDecision.options = options;
    }
    if (rawDecision.evidence !== undefined && rawDecision.evidence !== null) {
      if (typeof rawDecision.evidence !== "string") {
        return errorResponse("decision.evidence must be a string", 400);
      }
      if (rawDecision.evidence.trim()) parsedDecision.evidence = rawDecision.evidence.trim();
    }
    decision = parsedDecision;
  }

  // #1250: a `waiting-external` report may carry the structured
  // external-wait contract. Shape-check here only (400 on non-object);
  // bounded field validation and the fail-closed downgrade live in the
  // mark writer so every WAITING_EXTERNAL path shares one contract.
  let externalWait: Record<string, unknown> | undefined;
  if (raw.externalWait !== undefined) {
    if (typeof raw.externalWait !== "object" || raw.externalWait === null || Array.isArray(raw.externalWait)) {
      return errorResponse("externalWait must be an object", 400);
    }
    externalWait = raw.externalWait as Record<string, unknown>;
  }

  // #1675: a `blocked` report from the mechanical rebase executor may carry
  // the structured nonmechanical-conflict refusal. Bounded shape validation
  // here (400 on malformed — an oversized or wrong-typed evidence bag is a
  // malformed report, not a negotiation); the KIND gate that decides transfer
  // eligibility and every precondition check live in rebase-transfer.ts, so
  // all transfer authority stays in one module.
  let rebaseRefusal: Record<string, unknown> | undefined;
  if (raw.rebaseRefusal !== undefined && raw.rebaseRefusal !== null) {
    if (typeof raw.rebaseRefusal !== "object" || Array.isArray(raw.rebaseRefusal)) {
      return errorResponse("rebaseRefusal must be an object", 400);
    }
    const parsed = parseRebaseRefusal(raw.rebaseRefusal);
    if (!parsed.ok) {
      return errorResponse(parsed.reason, 400);
    }
    rebaseRefusal = raw.rebaseRefusal as Record<string, unknown>;
  }

  // #1183: optional worker-supplied execution metadata. Validated fail-closed
  // here, but the validation is STRUCTURAL ONLY (recognized keys only, values
  // trimmed non-empty single-line printable ASCII of at most 128 chars) — it
  // is NOT a content filter: a credential short enough to fit the shape would
  // pass. Workers must not send secrets and Dispatch does not scan content.
  // What the shape does guarantee: no multiline prompts or stack traces in
  // the AgentRun column, and a bounded size. An absent or null bag is valid
  // and empty; an empty object is not (the worker supplied the field, so it
  // must carry something). The parsed bag participates in the idempotency
  // payload hash like the other report fields.
  const parsedExecutionMetadata = parseExecutionMetadata(raw.executionMetadata);
  if (!parsedExecutionMetadata.ok) {
    return errorResponse(parsedExecutionMetadata.error, 400);
  }
  const executionMetadata =
    Object.keys(parsedExecutionMetadata.value).length > 0 ? parsedExecutionMetadata.value : undefined;

  // #1121/#1143: evidence is meaningful for an already_addressed settlement and
  // for an already_done close — it is trimmed, bounded, and recorded in the
  // settlement/close history. On any other outcome it is ignored (never hashed,
  // never persisted). A non-string evidence is rejected above by the
  // stringFields validation.
  const isAlreadyAddressed = (outcome as ValidOutcome) === "already_addressed";
  const isAlreadyDone = (outcome as ValidOutcome) === "already_done";
  if (isAlreadyDone && (taskType !== "implement" || (raw.prFixItem !== undefined && raw.prFixItem !== null))) {
    return errorResponse("already_done is only valid for implement reports without prFixItem", 400);
  }
  const evidence =
    (isAlreadyAddressed || isAlreadyDone) && typeof raw.evidence === "string"
      ? raw.evidence.trim()
      : undefined;
  if (evidence && evidence.length > MAX_EVIDENCE_LENGTH) {
    return errorResponse(`evidence must be at most ${MAX_EVIDENCE_LENGTH} characters`, 400);
  }

  // #1917: the `escalated` outcome carries the design question the worker
  // could not answer. The brief is bounded and validated here. The target is
  // resolved against the operator configuration only AFTER the idempotency
  // key is parsed (#1918 review), so an exact retry of an already-accepted
  // report can still reach the transfer's recovery; a report whose key was
  // never accepted is refused with no run, no item and no claimant change
  // (fail closed). On every other outcome an `escalation` block is ignored,
  // exactly like `evidence`.
  const isEscalated = (outcome as ValidOutcome) === "escalated";
  let escalation: EscalationBrief | undefined;
  let escalationTarget: EscalationTargetConfig | undefined;
  if (isEscalated) {
    if (raw.escalation === undefined || raw.escalation === null) {
      return errorResponse("an escalated report requires an escalation block", 400);
    }
    const parsedEscalation = parseEscalationBrief(raw.escalation);
    if (!parsedEscalation.ok) {
      return errorResponse(parsedEscalation.reason, 400);
    }
    escalation = parsedEscalation.brief;
    if (
      typeof raw.repoFullName !== "string" ||
      raw.repoFullName.trim().length === 0 ||
      typeof raw.issueNumber !== "number" ||
      !Number.isInteger(raw.issueNumber)
    ) {
      return errorResponse("an escalated report requires repoFullName and issueNumber", 400);
    }
  }

  // #1143: the already_done close proposal. The worker supplies per-criterion
  // pinned excerpts; the server re-derives the catalog and applies the shared
  // close policy. Only parsed for already_done; ignored otherwise (like
  // evidence). Paths are normalized through the same conservative
  // `asRepoFilePath` the groomer uses.
  let closeCriteria: ReportCloseCriterion[] | undefined;
  if (isAlreadyDone) {
    if (raw.close === undefined || raw.close === null || typeof raw.close !== "object" || Array.isArray(raw.close)) {
      return errorResponse("close must be an object for an already_done report", 400);
    }
    const rawClose = raw.close as Record<string, unknown>;
    const rawCriteria = rawClose.criteria;
    if (!Array.isArray(rawCriteria)) {
      return errorResponse("close.criteria must be an array", 400);
    }
    if (rawCriteria.length === 0 || rawCriteria.length > PLAN_LIMITS.closeCriteria) {
      return errorResponse(
        `close.criteria must have between 1 and ${PLAN_LIMITS.closeCriteria} items`,
        400,
      );
    }
    try {
      closeCriteria = rawCriteria.map((item, i) => {
        if (item === null || typeof item !== "object" || Array.isArray(item)) {
          throw new CloseValidationError(`close.criteria[${i}] must be an object`);
        }
        const entry = item as Record<string, unknown>;
        if (
          typeof entry.criterion !== "string" ||
          entry.criterion.trim().length === 0 ||
          entry.criterion.trim().length > PLAN_LIMITS.shortText
        ) {
          throw new CloseValidationError(
            `close.criteria[${i}].criterion must be a non-empty string of at most ${PLAN_LIMITS.shortText} characters`,
          );
        }
        const path = typeof entry.path === "string" ? asRepoFilePath(entry.path) : null;
        if (!path) {
          throw new CloseValidationError(`close.criteria[${i}].path must be a repository file path`);
        }
        if (
          typeof entry.excerpt !== "string" ||
          entry.excerpt.trim().length === 0 ||
          entry.excerpt.length > PLAN_LIMITS.excerpt
        ) {
          throw new CloseValidationError(
            `close.criteria[${i}].excerpt must be a non-empty string of at most ${PLAN_LIMITS.excerpt} characters`,
          );
        }
        return { criterion: entry.criterion.trim(), path, excerpt: entry.excerpt };
      });
    } catch (err) {
      if (err instanceof CloseValidationError) return errorResponse(err.message, 400);
      throw err;
    }
  }

  // Optional attempt token for PR-fix queue settlement (#1074). The worker
  // echoes the prFixItem { id, generation } that next-task issued.
  if (raw.prFixItem !== undefined && raw.prFixItem !== null) {
    if (typeof raw.prFixItem !== "object" || Array.isArray(raw.prFixItem)) {
      return errorResponse("prFixItem must be an object", 400);
    }
    const prFixItem = raw.prFixItem as Record<string, unknown>;
    if (typeof prFixItem.id !== "string" || prFixItem.id.trim().length === 0) {
      return errorResponse("prFixItem.id must be a non-empty string", 400);
    }
    if (typeof prFixItem.generation !== "number" || !Number.isInteger(prFixItem.generation) || prFixItem.generation < 1) {
      return errorResponse("prFixItem.generation must be an integer >= 1", 400);
    }
    // #1256: optional per-hand-out receipt token. Optional here so legacy
    // (pre-receipt) reports keep settling every other outcome; the resolver
    // enforces its presence for `capacity-exhausted`.
    if (prFixItem.handoutToken !== undefined && prFixItem.handoutToken !== null) {
      if (typeof prFixItem.handoutToken !== "string" || prFixItem.handoutToken.trim().length === 0 || prFixItem.handoutToken.trim().length > 100) {
        return errorResponse("prFixItem.handoutToken must be a non-empty string of at most 100 characters", 400);
      }
    }
  }

  // Optional worker-chosen opaque key. Present → the report becomes
  // idempotently retryable; absent → current at-least-once behavior (#1044).
  // Trimmed and capped so the unique index cannot be abused with unbounded
  // key material; otherwise fully opaque to Dispatch.
  const MAX_IDEMPOTENCY_KEY_LENGTH = 200;
  const rawIdempotencyKey = raw.idempotencyKey;
  if (rawIdempotencyKey !== undefined && typeof rawIdempotencyKey !== "string") {
    return errorResponse("idempotencyKey must be a non-empty string", 400);
  }
  const idempotencyKey =
    typeof rawIdempotencyKey === "string" ? rawIdempotencyKey.trim() : undefined;
  if (idempotencyKey !== undefined && idempotencyKey.length === 0) {
    return errorResponse("idempotencyKey must be a non-empty string", 400);
  }
  if (idempotencyKey !== undefined && idempotencyKey.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
    return errorResponse(`idempotencyKey must be at most ${MAX_IDEMPOTENCY_KEY_LENGTH} characters`, 400);
  }

  // #1917 / #1918 review: resolve the reported target against the CURRENT
  // operator configuration — but only refuse a report whose key was never
  // accepted. An exact retry (same agent + key, dedupe row already present)
  // must still reach the hand-off's persisted destination so a transfer
  // already authorized and half-applied can finish even after the operator
  // removed the target or made its lane non-claimable. The transfer resumes
  // against the ROW's destination (never the current mapping), so an
  // unavailable current target cannot re-home the item; only a new report is
  // fail-closed refused here.
  if (isEscalated) {
    const resolvedTarget = resolveEscalationTarget(escalation!.target);
    if (resolvedTarget) {
      escalationTarget = resolvedTarget;
    } else {
      let retryOfAccepted = false;
      if (typeof idempotencyKey === "string") {
        try {
          const priorClaim = await prisma.agentReportDedupe.findUnique({
            where: { agentName_idempotencyKey: { agentName, idempotencyKey } },
            select: { id: true },
          });
          retryOfAccepted = Boolean(priorClaim);
        } catch {
          // A read failure is not proof the key was never accepted: answering
          // 400 here could permanently strand a recoverable retry, while a
          // 5xx keeps the worker retrying until the lookup works again.
          return errorResponse("could not verify whether this report was already accepted", 500);
        }
      }
      if (!retryOfAccepted) {
        return errorResponse(
          `escalation target "${escalation!.target}" is not a configured escalation target`,
          400,
        );
      }
    }
  }

  // #1143: an already_done close targets one concrete issue and must carry a
  // report-scoped idempotency key (the compare-and-swap token that keeps a
  // retried report from executing the close twice).
  if (isAlreadyDone) {
    const reportRepo = raw.repoFullName;
    const reportIssue = raw.issueNumber;
    if (typeof reportRepo !== "string" || reportRepo.trim().length === 0 || reportIssue === undefined) {
      return errorResponse("repoFullName and issueNumber are required for an already_done report", 400);
    }
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(reportRepo.trim())) {
      return errorResponse("repoFullName must be an owner/repo slug for an already_done report", 400);
    }
    if (typeof idempotencyKey !== "string") {
      return errorResponse(
        "an already_done report requires an idempotencyKey so the close is not applied twice",
        400,
      );
    }
  }

  const prFixItem =
    raw.prFixItem && typeof raw.prFixItem === "object" && !Array.isArray(raw.prFixItem)
      ? {
          id: (raw.prFixItem as { id: string }).id.trim(),
          generation: (raw.prFixItem as { generation: number }).generation,
          handoutToken:
            typeof (raw.prFixItem as { handoutToken?: unknown }).handoutToken === "string"
              ? (raw.prFixItem as { handoutToken: string }).handoutToken.trim()
              : undefined,
        }
      : undefined;

  // #1120: computed once before the report so the same instant is used for
  // startedAt validation and finishedAt.
  const now = new Date();

  const report: TaskReportBody = {
    taskType: taskType as ValidTaskType,
    outcome: outcome as ValidOutcome,
    repoFullName: typeof raw.repoFullName === "string" ? raw.repoFullName.trim() : undefined,
    issueNumber: raw.issueNumber as number | undefined,
    pullRequestNumber: raw.pullRequestNumber as number | undefined,
    pullRequestUrl: raw.pullRequestUrl as string | undefined,
    summary: raw.summary as string | undefined,
    error: raw.error as string | undefined,
    evidence,
    // #1218: structured block classification; participates in the idempotency
    // payload hash like the other report fields.
    blockReason,
    decision,
    // #1250: structured external-wait contract; participates in the
    // idempotency payload hash like the other report fields.
    externalWait,
    // #1675: structured nonmechanical-conflict refusal; participates in the
    // idempotency payload hash like the other report fields.
    rebaseRefusal,
    close: closeCriteria ? { criteria: closeCriteria } : undefined,
    // #1120: normalized worker start time; undefined → report time (now).
    startedAt: resolveReportedStartedAt(raw.startedAt, now),
    prFixItem,
    capacity: typeof raw.capacity === "string" ? raw.capacity.trim() : undefined,
    // #1183: validated execution metadata; undefined (absent/empty) leaves
    // the AgentRun column untouched, so existing workers change nothing.
    executionMetadata,
    // #1917: the validated brief; present only for an `escalated` report, so
    // it participates in the idempotency payload hash exactly when it means
    // something.
    ...(escalation ? { escalation } : {}),
  };

  try {
    // Resolve issueId from repoFullName + issueNumber
    const issueId = await resolveIssueId(report.repoFullName, report.issueNumber);

    // Build touched URLs
    const touchedIssueUrls = buildTouchedUrls(report);

    // #1183: durable run→fix-round association. Stamped at creation when a
    // followup-pr report carries an attempt token whose (id, generation)
    // matches real queue state; every other report leaves it null.
    // Hand-offs and capacity exhaustion are NOT an implementation of the
    // round: the first returns the task to independent sync, the second
    // releases the same generation for a fresh worker with no progress. An
    // `implement` report never stamps even when it echoes a token. An
    // `escalated` report is not an implementation either (#1917): it hands the
    // item to the escalation identity, so the round stays where it is.
    const prFixAttemptIdentity =
      report.taskType === "followup-pr" &&
      report.outcome !== "handed-off" &&
      report.outcome !== "capacity-exhausted" &&
      report.outcome !== "escalated"
        ? await verifyPrFixAttemptIdentity(prFixItem, report.repoFullName, report.pullRequestNumber)
        : null;

    // Persist AgentRun
    const runData = {
      agentName,
      runType: report.taskType,
      status: deriveStatus(report.outcome),
      // #1120: worker-reported start time when valid, else the report time.
      startedAt: report.startedAt ? new Date(report.startedAt) : now,
      finishedAt: now,
      summary: report.summary,
      errorMessage: report.error,
      touchedIssueUrls,
      issueId,
      // #1183: persisted only when the worker supplied a non-empty validated
      // bag; absent stays null (additive, backward compatible).
      ...(executionMetadata ? { executionMetadata } : {}),
      // #1183: fix-round association persisted only when the attempt token
      // matched real queue state; absent/null identity stays null.
      ...(prFixAttemptIdentity
        ? {
            prFixQueueItemId: prFixAttemptIdentity.itemId,
            prFixGeneration: prFixAttemptIdentity.generation,
          }
        : {}),
    };

    let run: { id: string };
    let duplicate = false;
    let storedResolution: ResolvePrFixFromAgentReportResult | undefined;
    let storedCloseResolution: ResolveAlreadyDoneResult | undefined;
    let storedEscalationTransfer: EscalationTransferResult | undefined;

    if (typeof idempotencyKey === "string") {
      // Idempotent reporting (#1044): claim the key and create the AgentRun in
      // ONE transaction, so a committed claim always carries its result. A
      // concurrent or retried report with the same (agentName, idempotencyKey)
      // loses the unique-index race (P2002) and replays the stored result
      // instead of re-running the report or its side effects.
      // #1120/#1044: hash the RAW body value, not the time-validated one, so an
      // identical-body retry keeps the same payload identity even when
      // startedAt's acceptance flips across the 24h boundary between attempts.
      const payloadHash = reportPayloadHash({ ...report, startedAt: raw.startedAt });
      try {
        run = await prisma.$transaction(async (tx) => {
          const claim = await tx.agentReportDedupe.create({
            data: { agentName, idempotencyKey, payloadHash },
          });
          const created = await tx.agentRun.create({ data: runData });
          await tx.agentReportDedupe.update({
            where: { id: claim.id },
            data: { agentRunId: created.id },
          });
          return created;
        });
      } catch (error) {
        if (!isUniqueViolation(error)) throw error;
        const existing = await prisma.agentReportDedupe.findUnique({
          where: { agentName_idempotencyKey: { agentName, idempotencyKey } },
        });
        if (!existing) throw error;
        if (existing.payloadHash !== payloadHash) {
          return errorResponse(
            `idempotencyKey was already used with a different report payload for agent ${agentName}`,
            409,
          );
        }
        if (!existing.agentRunId) {
          // Unreachable while the claim and the AgentRun commit together; guard
          // against a half-written claim from any future refactor.
          return errorResponse("idempotencyKey is claimed but has no recorded result", 409);
        }
        duplicate = true;
        run = { id: existing.agentRunId };
        storedResolution =
          (existing.prFixResolution as ResolvePrFixFromAgentReportResult | null) ?? undefined;
        storedCloseResolution =
          (existing.closeResolution as ResolveAlreadyDoneResult | null) ?? undefined;
        // #1918 review: the transfer completion stored WITH the dedupe claim.
        // The hand-off row's per-report receipts are capped, so this is the
        // durable record of "this report's transfer completed" for exactly as
        // long as the key is recognized as a duplicate.
        storedEscalationTransfer =
          (existing.escalationTransfer as EscalationTransferResult | null) ?? undefined;
      }
    } else {
      run = await prisma.agentRun.create({ data: runData });
    }

    let prFixResolution: ResolvePrFixFromAgentReportResult;
    if (duplicate) {
      // Never re-run side effects for an already-processed key. Replay the
      // stored resolution when available; otherwise report an explicit skip.
      prFixResolution = storedResolution ?? {
        matched: true,
        action: "skipped",
        itemId: null,
        reason: "duplicate report (idempotency key already processed); PR-fix resolution not re-run",
      };
    } else {
      // If the report corresponds to a queued pr-fix item, resolve it. Without
      // this, non-bridge agents (anything driven through MCP tools or the generic
      // harness loop) leave the item QUEUED and it is re-served ahead of issue
      // work on every poll. See issue #868.
      prFixResolution = await resolvePrFixFromAgentReport({
        repoFullName: report.repoFullName,
        pullRequestNumber: report.pullRequestNumber,
        pullRequestUrl: report.pullRequestUrl,
        outcome: report.outcome,
        summary: report.summary,
        error: report.error,
        evidence: report.evidence,
        // #1218: a `blocked` report's structured reason / decision payload;
        // the resolver ignores both for any other outcome.
        blockReason: report.blockReason,
        decision: report.decision,
        externalWait: report.externalWait,
        // #1675: the structured nonmechanical-conflict refusal; the resolver
        // ignores it for any outcome other than an eligible `blocked` report.
        rebaseRefusal: report.rebaseRefusal,
        capacity: report.capacity,
        agentName,
        // #1074: settlement is authorized by the attempt token the worker was
        // issued; a report without one never mutates the queue.
        attempt: prFixItem
          ? { itemId: prFixItem.id, generation: prFixItem.generation, handoutToken: prFixItem.handoutToken }
          : null,
      });
      if (typeof idempotencyKey === "string") {
        // Persist the resolution before responding so a retry replays the real
        // result rather than the skip marker. This runs after the claim/run
        // transaction and is awaited: a failure surfaces as a 5xx on THIS
        // response, and the worker's retry then takes the duplicate branch
        // (same agentRunId, skip marker) — side effects are never re-run either
        // way. It cannot move inside the claim transaction because the
        // resolver makes GitHub round-trips and itself opens transactions.
        await prisma.agentReportDedupe.update({
          where: { agentName_idempotencyKey: { agentName, idempotencyKey } },
          data: { prFixResolution: prFixResolution as unknown as Prisma.InputJsonValue },
        });
      }
    }

    // #1143: an already_done report closes the issue through the shared close
    // policy, evaluated against a server-built, revision-pinned catalog. The
    // resolution is persisted like the PR-fix one, so a retried report with the
    // same idempotency key replays the close outcome instead of re-executing it.
    let closeResolution: ResolveAlreadyDoneResult | undefined;
    if (isAlreadyDone) {
      if (duplicate) {
        // Idempotent replay: the original attempt already passed the
        // worker-tier scope gate, the close policy, and the freshness re-check
        // (or recorded a refusal). A retry re-runs none of those, and the
        // stored resolution carries the audit-worthy outcome.
        closeResolution = storedCloseResolution ?? {
          matched: true,
          action: "skipped",
          reason:
            "duplicate report (idempotency key already processed); the already_done close was not re-run — the outcome was not recorded, so verify the issue state and audit log before retrying",
          reasons: [],
          repoFullName: report.repoFullName!,
          issueNumber: report.issueNumber!,
          headSha: null,
          evidenceDigest: null,
          criteria: [],
        };
      } else {
        // #1143 review (Blocker 1): a bound worker may only close issues that
        // are tracked AND live-assigned to the token-derived agent. Enforce
        // before any GitHub close or status-label write so an unauthorized
        // close cannot reach the apply path. Maintainer / OIDC / basic /
        // auth-disabled callers are unconstrained — the gate is a no-op for
        // them.
        const scopeDenial = await enforceAlreadyDoneWorkerScope(
          auth,
          report.repoFullName!,
          report.issueNumber!,
        );
        if (scopeDenial) return scopeDenial;

        closeResolution = await resolveAlreadyDoneFromAgentReport({
          repoFullName: report.repoFullName!,
          issueNumber: report.issueNumber!,
          criteria: report.close!.criteria,
          evidence: report.evidence,
          actor: agentName,
          issueId,
          client: prisma,
          // #1143 review of #1219 P1: the bound agent closes the snapshot-vs-
          // final-read window — the apply-time freshness re-check also requires
          // the FINAL live issue labels to still assign the issue to
          // `agent/<boundAgent>`. Maintainer / OIDC / basic / auth-disabled
          // callers leave this undefined so no extra constraint applies.
          boundAgent: getBoundWorkerAgent(auth),
        });
        if (typeof idempotencyKey === "string") {
          await prisma.agentReportDedupe.update({
            where: { agentName_idempotencyKey: { agentName, idempotencyKey } },
            data: { closeResolution: closeResolution as unknown as Prisma.InputJsonValue },
          });
        }
      }
    }

    // #1917: the escalation lane transfer. The item moves to the configured
    // escalation identity on the configured lane, carrying the brief; no PR-fix
    // generation advances and no attempt is spent, because a transfer is not a
    // failed attempt. The transfer never fails the report: a refused transfer
    // is a warning, so the run stays recorded and the worker is not retried
    // into a loop.
    //
    // #1917 review: a duplicate (idempotent replay) does not re-transfer —
    // the original report owns the side effect — but it DOES finish an
    // INCOMPLETE one. The durable hand-off row records what landed on the
    // forge, so a retry completes the hand-off instead of stranding the item
    // with the outgoing label already gone and no escalation event.
    //
    // #1918 review: the hand-off row carries the report's idempotency key,
    // so the retry's replay/resume is scoped to ITS OWN report. A duplicate
    // whose row never existed (the first attempt died before the durable
    // write, e.g. issue-busy) runs the full transfer; an APPLIED row replays
    // only to its own key, so a fresh escalation of the same brief under a
    // new key transfers again instead of being swallowed as a replay.
    let escalationTransfer: EscalationTransferResult | undefined;
    if (isEscalated) {
      if (!issueId) {
        escalationTransfer = { applied: false, reason: "issue-not-tracked" };
      } else if (duplicate && isTerminalEscalationTransferResult(storedEscalationTransfer)) {
        // #1918 review: the TERMINAL result stored on the dedupe row replays
        // with the key — an applied completion, or the revocation an operator's
        // assignment change produced — so no capped receipt, superseded
        // hand-off row, or second retry of the same key can make this report
        // look un-started and re-run the transfer.
        escalationTransfer = { ...storedEscalationTransfer, resumed: true };
      } else {
        try {
          escalationTransfer = await applyEscalationTransfer({
            prisma: prisma as unknown as EscalationTransferClient,
            issueId,
            repoFullName: report.repoFullName!,
            issueNumber: report.issueNumber!,
            sourceAgentName: agentName,
            target: escalationTarget,
            brief: escalation!,
            resumeOnly: duplicate,
            reportKey: typeof idempotencyKey === "string" ? idempotencyKey : null,
          });
        } catch (error) {
          console.warn(
            `[escalation-transfer] the transfer for ${report.repoFullName}#${report.issueNumber} did not complete: ${error instanceof Error ? error.message : String(error)}`,
          );
          escalationTransfer = { applied: false, reason: "transfer-failed" };
        }
      }
      if (!escalationTransfer.applied) {
        console.warn(
          `[escalation-transfer] ${agentName} reported escalated for ${report.repoFullName}#${report.issueNumber}; the transfer did not apply (${escalationTransfer.reason})`,
        );
      }
      if (isTerminalEscalationTransferResult(escalationTransfer) && typeof idempotencyKey === "string") {
        // #1918 review: persist the TERMINAL result WITH the dedupe claim, the
        // same pattern as the PR-fix and close resolutions: awaited, so a
        // failure surfaces as a 5xx on THIS response and the retry — duplicate
        // with no stored marker yet — re-derives the result from the hand-off
        // row's report-key replay or per-report receipt and persists again.
        // The revocation is terminal too: a second retry of the same key
        // replays it from here instead of treating the revoked row as neither
        // pending nor applied and transferring the issue again.
        await prisma.agentReportDedupe.update({
          where: { agentName_idempotencyKey: { agentName, idempotencyKey } },
          data: { escalationTransfer: escalationTransfer as unknown as Prisma.InputJsonValue },
        });
      }
    }

    // #1506: a terminal no-PR conclusion on an implement task parks the issue so
    // buildAgentQueue/next-task stop re-offering it — otherwise the reconciler's
    // restore-to-ready (no open or merged fixing PR found) loops it forever
    // (misospace/courier#665). The park is a Dispatch-side ledger row; GitHub is
    // untouched. It is recorded in every DISPATCH_NO_PR_CONCLUSION_MODE (the
    // mode only decides whether the queue enforces the withhold). It is
    // best-effort: a report must never fail over it, and a 5xx retry would hit
    // the duplicate branch and never re-park, so a park-write failure is
    // logged, not thrown. A successful already_done close supersedes the park
    // (the close is the harder stop; a park surviving a reopen would withhold
    // work a human explicitly brought back). A duplicate (idempotent replay)
    // never re-parks — the original report owns the side effect. A report that
    // carries a PR-fix attempt token never parks either: it is PR-fix work,
    // and the PR-fix lane owns the PR (#1510 review).
    let conclusionPark: { applied: boolean; outcome?: string; reason: string } | undefined;
    const conclusionOutcome = report.outcome;
    if (report.taskType === "implement" && isNoPrConclusionOutcome(conclusionOutcome)) {
      // #1510 review (hard blocker): the terminal no-PR conclusion is ISSUE
      // work, and the park is a stop on issue work only. A report that carries
      // a PR-fix attempt token is PR-fix work, so it must not park the issue:
      // one report must not both settle PR-fix work and record an issue
      // conclusion, because the park would then withhold the issue while the
      // PR-fix lane still owns its PR.
      //
      // The exclusion keys on the token's PRESENCE, not on the settlement's
      // verdict, because the worker contract defines the park by the report
      // shape: an implement report WITHOUT a prFixItem is the terminal issue
      // conclusion, and only that one parks (docs/worker-execution-contract.md).
      // A mixed implement report is off that contract — next-task issues a
      // token only with a followup-pr task — so Dispatch reads it as PR-fix
      // work, whatever the token settles. The #1506 stop still holds for every
      // contract-conforming report, because a report without a token parks.
      //
      // The response reports one reason for every case the token excludes. The
      // settlement outcome is not repeated here: the response already carries
      // it in `prFixResolution`.
      const carriesPrFixAttempt = report.prFixItem != null;
      if (duplicate) {
        conclusionPark = { applied: false, reason: "duplicate report; the conclusion park was not re-run" };
      } else if (carriesPrFixAttempt) {
        // The suppression is otherwise invisible, so log it. A report that
        // carries a token is off the issue-work contract, and a worker that
        // repeats it can keep an issue in the re-offer loop without any park
        // to show for it.
        console.warn(
          `[no-pr-conclusion] ${agentName} reported ${conclusionOutcome} with a PR-fix attempt token (${report.prFixItem!.id}); the issue is not parked`,
        );
        conclusionPark = { applied: false, reason: "pr-fix-attempt" };
      } else if (!issueId || !report.repoFullName || report.issueNumber === undefined) {
        conclusionPark = { applied: false, reason: "issue-not-tracked" };
      } else if (closeResolution && closeResolution.action === "closed") {
        conclusionPark = { applied: false, reason: "issue-closed" };
      } else {
        try {
          const parkedIssue = await prisma.issue.findUnique({
            where: { id: issueId },
            select: { title: true, body: true, state: true },
          });
          if (!parkedIssue) {
            conclusionPark = { applied: false, reason: "issue-not-tracked" };
          } else if (parkedIssue.state !== "open") {
            conclusionPark = { applied: false, reason: "issue-not-open" };
          } else {
            // #1510 review round 2: a worker-tier credential may only park an
            // issue its agent actually owns — live GitHub labels are
            // authoritative, matching the already_done close gate and the
            // #1129 status gate. The gate skips the park (never refuses the
            // report): the park is best-effort, and a 5xx retry would land in
            // the duplicate branch and never re-park. The gate swallows its
            // own GitHub errors as "assignment-unverified"; an unexpected
            // throw from it is the same verdict — unreadable ownership — not
            // a park-write failure, so it is caught separately.
            let parkSkipReason: string | null;
            try {
              parkSkipReason = await parkAssignmentSkipReason(
                auth,
                report.repoFullName,
                report.issueNumber,
              );
            } catch (error) {
              console.warn(
                `[no-pr-conclusion] could not verify live assignment of ${report.repoFullName}#${report.issueNumber} for ${agentName}: ${error instanceof Error ? error.message : String(error)}`,
              );
              parkSkipReason = "assignment-unverified";
            }
            if (parkSkipReason) {
              // The suppression is otherwise invisible, so log it. A
              // worker that keeps reporting conclusions for issues it does
              // not own leaves a trace instead of silently withholding
              // queue pickup it was never granted.
              console.warn(
                `[no-pr-conclusion] ${agentName} reported ${conclusionOutcome} for ${report.repoFullName}#${report.issueNumber} without a live assignment (${parkSkipReason}); the issue is not parked`,
              );
              conclusionPark = { applied: false, reason: parkSkipReason };
            } else {
              await recordNoPrConclusion({
                issueId,
                repoFullName: report.repoFullName,
                issueNumber: report.issueNumber,
                agentName,
                outcome: conclusionOutcome,
                summary: report.summary,
                evidence: report.evidence,
                issue: { title: parkedIssue.title, body: parkedIssue.body },
              });
              conclusionPark = { applied: true, outcome: conclusionOutcome, reason: "parked" };
            }
          }
        } catch (error) {
          console.warn(
            `[no-pr-conclusion] failed to park ${report.repoFullName}#${report.issueNumber} (${conclusionOutcome}): ${error instanceof Error ? error.message : String(error)}`,
          );
          conclusionPark = { applied: false, reason: "park-write-failed" };
        }
      }
    }

    // #1562: a repeated blocked settlement on ISSUE work parks the issue out
    // of the queue after a bounded threshold of consecutive same-descriptor
    // settlements. One blocked settlement stays recoverable and re-offerable
    // (the first attempt is unchanged); only the repetition parks. Like the
    // conclusion park above it is issue-work-shaped (an implement report
    // WITHOUT a prFixItem token — a token makes it PR-fix work, and the
    // PR-fix lane owns its own settlement state), best-effort, and skipped on
    // an idempotent replay. The count is recorded in every
    // DISPATCH_BLOCKED_EXTERNAL_PARK_MODE (the mode only decides whether the
    // queue enforces the withhold, like the conclusion park), so a later
    // switch to enforce reflects the history the operator already saw. A
    // fresh-work implement outcome (real progress or a terminal conclusion —
    // NOT a failed/handed-off/capacity release, which says nothing about the
    // prerequisite) ends any stored count/park, under the same ownership rule.
    let blockedExternalPark:
      | { recorded?: boolean; cleared?: boolean; count?: number; threshold?: number; live?: boolean; reason: string }
      | undefined;
    if (report.taskType === "implement" && !duplicate && issueId && report.repoFullName && report.issueNumber !== undefined) {
      // Narrowed once: the union stays stable through the nested awaits below
      // where aliased type-guard narrowing would be lost.
      const blockedOutcome: BlockedExternalOutcome | null = isBlockedExternalOutcome(report.outcome)
        ? report.outcome
        : null;
      const freshWork = !blockedOutcome && isFreshWorkOutcome(report.outcome);
      // A token-bearing report is off the issue-work contract entirely: it
      // must not count a park and must not clear one (PR-fix work owns its
      // own lane state).
      if (report.prFixItem == null && (blockedOutcome || freshWork)) {
        const trackedIssue = await prisma.issue.findUnique({
          where: { id: issueId },
          select: { title: true, body: true, state: true },
        }).catch(() => null);
        if (blockedOutcome) {
          if (!trackedIssue) {
            blockedExternalPark = { reason: "issue-not-tracked" };
          } else if (trackedIssue.state !== "open") {
            blockedExternalPark = { reason: "issue-not-open" };
          } else {
            // Same ownership rule as the conclusion park (#1510 review): a
            // worker-tier settlement may only count toward a park on an issue
            // its agent actually owns — live GitHub labels are authoritative.
            // The gate is a skip, never a refusal: the report must land. It
            // runs after the tracked/open checks, matching the conclusion
            // park's ordering (a closed issue never costs a live-label call).
            let parkSkipReason: string | null;
            try {
              parkSkipReason = await parkAssignmentSkipReason(auth, report.repoFullName, report.issueNumber);
            } catch (error) {
              console.warn(
                `[blocked-external] could not verify live assignment of ${report.repoFullName}#${report.issueNumber} for ${agentName}: ${error instanceof Error ? error.message : String(error)}`,
              );
              parkSkipReason = "assignment-unverified";
            }
            if (parkSkipReason) {
              console.warn(
                `[blocked-external] ${agentName} reported ${report.outcome} for ${report.repoFullName}#${report.issueNumber} without a live assignment (${parkSkipReason}); the settlement does not count toward an issue park`,
              );
              blockedExternalPark = { reason: parkSkipReason };
            } else {
              try {
                const descriptor = deriveBlockedExternalDescriptor({
                  outcome: blockedOutcome,
                  error: report.error,
                  summary: report.summary,
                  externalWait: report.externalWait,
                });
                const settlement = await recordBlockedExternalSettlement({
                  issueId,
                  repoFullName: report.repoFullName,
                  issueNumber: report.issueNumber,
                  agentName,
                  outcome: blockedOutcome,
                  descriptor,
                  summary: report.summary ?? null,
                  issue: { title: trackedIssue.title, body: trackedIssue.body },
                });
                // The raw descriptor can carry report-derived text, so it is
                // recorded internally but never echoed to the caller.
                blockedExternalPark = {
                  recorded: true,
                  count: settlement.nextCount,
                  threshold: settlement.threshold,
                  live: settlement.nextCount >= settlement.threshold,
                  reason: settlement.crossed ? "parked" : "counted",
                };
              } catch (error) {
                console.warn(
                  `[blocked-external] failed to record ${report.outcome} settlement for ${report.repoFullName}#${report.issueNumber}: ${error instanceof Error ? error.message : String(error)}`,
                );
                blockedExternalPark = { reason: "record-write-failed" };
              }
            }
          }
        } else {
          // Fresh work ends any stored count/park — on a closed issue too:
          // a successful already_done close lands before this block, so
          // skipping the clear there would leave a park row that revives on
          // a reopen without a content edit (#1562 review). The row
          // withholds nothing while the issue is closed (the queue reads
          // open issues only), so the clear is fail-open housekeeping. What
          // the open-check protects is the live-label gate call, so the GATE
          // is what an open issue buys: a worker-tier clear on an open issue
          // requires its agent to own it (same rule as the count path).
          // An already_done report skips the gate: its close path (#1143)
          // just verified the same live assignment (or the caller is
          // maintainer), so the gate would only double the live-label
          // round-trip.
          try {
            if (trackedIssue) {
              const gateNeeded =
                trackedIssue.state === "open" &&
                !(isAlreadyDone && auth.type === "bearer" && auth.tier === "worker");
              let clearSkipReason: string | null = null;
              if (gateNeeded) {
                try {
                  clearSkipReason = await parkAssignmentSkipReason(auth, report.repoFullName, report.issueNumber);
                } catch (error) {
                  console.warn(
                    `[blocked-external] could not verify live assignment of ${report.repoFullName}#${report.issueNumber} for ${agentName}: ${error instanceof Error ? error.message : String(error)}`,
                  );
                  clearSkipReason = "assignment-unverified";
                }
              }
              if (clearSkipReason) {
                console.warn(
                  `[blocked-external] ${agentName} reported ${report.outcome} for ${report.repoFullName}#${report.issueNumber} without a live assignment (${clearSkipReason}); the park is not cleared`,
                );
              } else {
                const cleared = await clearBlockedExternalPark({
                  issueId,
                  repoFullName: report.repoFullName,
                  issueNumber: report.issueNumber,
                  actor: agentName,
                  source: "agent-report",
                  reason: `fresh ${report.outcome} implement report`,
                });
                if (cleared) {
                  blockedExternalPark = { cleared: true, reason: "fresh-outcome" };
                }
              }
            }
          } catch (error) {
            console.warn(
              `[blocked-external] failed to clear park for ${report.repoFullName}#${report.issueNumber} after ${report.outcome}: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }
      } else if (report.prFixItem != null && blockedOutcome) {
        // Invisible otherwise: a token-bearing blocked report is off the
        // issue-work contract and must not count toward an issue-side park.
        console.warn(
          `[blocked-external] ${agentName} reported ${report.outcome} with a PR-fix attempt token (${report.prFixItem.id}); the settlement does not count toward an issue park`,
        );
        blockedExternalPark = { reason: "pr-fix-attempt" };
      }
    }

    // A failed or blocked attempt is a lifecycle event of its own (#1202): it
    // is the evidence that distinguishes "released because the work finished"
    // from "released because the worker gave up", which a status label alone
    // can never show. `blocked` is recorded here too — an attempt that stopped
    // for input never reached done — and `metadata.outcome` keeps the two
    // apart. Recorded once per report: a duplicate replays the original run
    // and adds nothing. Quiet, because a worker retry must not fail over an
    // evidence row.
    if (issueId && !duplicate && (report.outcome === "failed" || report.outcome === "blocked")) {
      await recordLifecycleEventQuietly(
        prisma,
        {
          issueId,
          repoFullName: report.repoFullName!,
          issueNumber: report.issueNumber!,
          kind: "attempt_failed",
          source: "agent-report",
          actor: agentName,
          agentName,
          fromStatus: null,
          toStatus: null,
          sourceEventId: `agent-run:${run.id}`,
          occurredAt: now,
          metadata: {
            outcome: report.outcome,
            ...(typeof report.error === "string" ? { error: report.error } : {}),
            ...(typeof report.blockReason === "string" ? { blockReason: report.blockReason } : {}),
          },
        },
        "agent task report",
      );
    }

    return NextResponse.json({
      ok: true,
      agentName,
      report,
      agentRunId: run.id,
      prFixResolution,
      ...(closeResolution ? { closeResolution } : {}),
      ...(conclusionPark ? { conclusionPark } : {}),
      ...(blockedExternalPark ? { blockedExternalPark } : {}),
      ...(escalationTransfer ? { escalationTransfer } : {}),
      ...(duplicate ? { duplicate: true } : {}),
    });
  } catch (error) {
    // An unexpected failure after validation (DB write, idempotency claim,
    // resolution persistence) must surface as a structured 5xx, not an
    // unhandled rejection — a worker retrying after a 5xx relies on the
    // idempotency key to land in the duplicate branch.
    return handleApiError("report task", error);
  }
}
