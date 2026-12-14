/**
 * Read-side operator view of a GroomingRun row (#1067).
 *
 * Composes the persisted evidence snapshot summary, the validated plan,
 * the mutation plan and apply-time records into one JSON-safe structure
 * that answers, without reading Postgres JSON by hand: which repo revision
 * was analyzed, what evidence the run is bound to, what the preconditions
 * and staleness said, whether the application was fresh or a replay, and
 * which high-impact decisions (close / ready promotion / decomposition)
 * the plan authorized and on what evidence.
 *
 * Redaction guarantee: this view never carries comment bodies, proposed
 * bodies, raw model output or file contents — those stay on the detail API
 * for debugging. Dependency-free so client components can import it.
 */

import { isObj, str, type Obj } from "@/lib/json-guards";
import { summarizeGroomingOutput } from "./plan-summary";
import { stepsLandedStructuralWork } from "./structural-steps";

/**
 * Bounded identity of one persisted evidence source. Repository sources
 * carry the path that was read (never its contents); related-work sources
 * carry the forge key/state/url observed. Nothing here carries bodies,
 * raw model output or file contents.
 */
export interface GroomingRunRepositorySourceView {
  kind: "repository";
  path: string | null;
  /** "read" = fetched at the pinned ref; "surfaced" = code-search/model hit, never pinned. */
  via: string | null;
  /** Pinned head SHA the read happened at, or null when surfaced/unpinned. */
  ref: string | null;
}

export interface GroomingRunRelatedWorkSourceView {
  kind: "github_issue" | "github_pull_request" | "github_commit";
  /** Stable identity, e.g. "github:pr:org/repo#12". */
  key: string | null;
  state: string | null;
  url: string | null;
  /** "read" = direct read; "search" = search-index hit (may lag). */
  via: string | null;
  observedAt: string | null;
  closes: string[];
}

export type GroomingRunEvidenceSourceView =
  | GroomingRunRepositorySourceView
  | GroomingRunRelatedWorkSourceView;

export interface GroomingRunEvidenceView {
  available: boolean;
  capturedAt: string | null;
  headSha: string | null;
  pinnedRef: string | null;
  defaultBranch: string | null;
  evidenceDigest: string | null;
  issueFingerprint: string | null;
  /** False when the run had no resolvable default-branch head SHA to pin reads to. */
  pinned: boolean;
  repositoryReadCount: number;
  repositorySurfacedCount: number;
  relatedWorkCount: number;
  humanCommentCount: number;
  automationCommentCount: number;
  sources: GroomingRunEvidenceSourceView[];
  warnings: string[];
}

export interface GroomingRunPlanView {
  schemaVersion: number | null;
  format: "grooming-plan" | "legacy" | "unknown";
  actionability: string | null;
  ready: boolean | null;
  /** What a not-ready verdict waits on (dispatch#1452): "human_question" | "investigation_incomplete"; null otherwise. */
  gapClass: string | null;
  admission: string | null;
  summary: string | null;
  citationCount: number;
  materialUncertaintyCount: number;
}

export interface GroomingRunPreconditionView {
  recorded: boolean;
  ok: boolean | null;
  failures: string[];
  checks: Array<{ name: string; status: string; detail: string | null }>;
  stale: boolean;
  unverifiable: boolean;
}

export interface GroomingRunApplicationView {
  applicationKey: string | null;
  applyOutcome: string | null;
  replayed: boolean;
  freshApplication: boolean;
  applicationCount: number | null;
  lastApplicationAt: string | null;
  /**
   * The newest application row's status, or null when the run carries no
   * application row. This is the application's *current* state, unlike
   * `applyOutcome`, which records what the run's own attempt did: a settled
   * undo leaves `undone` while `applyOutcome` still reads `applied` (#1739).
   */
  applicationStatus: string | null;
  /**
   * True when the application landed a decomposition or a closure (#1738).
   * Those effects are outside what an undo can invert, so a read-side consumer
   * must not offer one; the undo service applies the same rule and refuses.
   */
  structuralLanding: boolean;
}

/**
 * What the providers reported across one stage's calls. `unknown` when no call
 * named an identity, `single` when every naming call named the same one,
 * `mixed` when they disagreed. A stage's totals are therefore never read as
 * one model's spend.
 */
export type GroomingRunReportedModelStatus = "unknown" | "single" | "mixed";

/**
 * Per-stage inference usage rollup (#1790), projected from the run's
 * `inferenceUsage` record. Token sums cover the calls that reported the
 * number; `null` means no call reported it, which is not the same as zero —
 * `callsWithoutUsage` counts the calls whose response carried no usage at
 * all. A stage appears only when it recorded at least one call, so a run that
 * skipped inference (or predates the contract's writer) carries no stage
 * entry rather than a fabricated zero.
 */
export interface GroomingRunInferenceStageView {
  /**
   * Requested aliases the stage's calls carried, in first-seen order. One
   * entry for a stage that kept its binding; several means it changed
   * mid-stage.
   */
  requestedModels: string[];
  /**
   * Distinct identities the providers reported on the stage's responses, in
   * first-seen order. This is response metadata, not a verified deployment: a
   * gateway can echo the requested alias. Stage totals are reported beside
   * `reportedModelStatus` and are never attributed to one identity; the
   * per-call pairing stays on the raw `inferenceUsage.calls` record.
   */
  reportedModels: string[];
  reportedModelStatus: GroomingRunReportedModelStatus;
  logicalCalls: number;
  transportAttempts: number;
  elapsedMs: number;
  inputTokens: number | null;
  outputTokens: number | null;
  cachedInputTokens: number | null;
  reasoningTokens: number | null;
  outcomes: { ok: number; failed: number; timeout: number; refused: number; parseFailed: number };
  schemaDowngradedCalls: number;
  callsWithUsage: number;
  callsWithoutUsage: number;
}

export interface GroomingRunInferenceView {
  /** The effective model binding each stage asked under for this run. */
  bindings: Record<string, string | null>;
  budgets: Record<string, Record<string, unknown> | null>;
  stages: Record<string, GroomingRunInferenceStageView>;
  /** True when the ledger's call cap stopped recording; totals then under-count. */
  callsTruncated: boolean;
}

export interface GroomingRunDecisionView {
  close: {
    reason: string;
    rationale: string;
    confidence: string | null;
    evidenceRefs: string[];
  } | null;
  readyPromotion: {
    ready: boolean;
    admission: string | null;
    confidence: string | null;
    evidenceRefs: string[];
    reasons: string[];
  } | null;
  decomposition: {
    required: boolean;
    reason: string | null;
    confidence: string | null;
    evidenceRefs: string[];
    childrenCreated: Array<{ number: number; url: string | null }>;
    childrenReused: Array<{ number: number; url: string | null }>;
  } | null;
}

export interface GroomingRunView {
  stage: string | null;
  status: string | null;
  evidence: GroomingRunEvidenceView;
  plan: GroomingRunPlanView;
  precondition: GroomingRunPreconditionView;
  application: GroomingRunApplicationView;
  decision: GroomingRunDecisionView;
  /** Per-stage inference usage attribution (#1790); null when the run carries no record. */
  inference: GroomingRunInferenceView | null;
}

const MAX_CHECKS = 20;
const MAX_EVIDENCE_REFS = 20;
const MAX_WARNINGS = 20;
const MAX_TEXT = 400;
const MAX_REF = 120;
const CONFIDENCE_VALUES: ReadonlySet<string> = new Set(["high", "medium", "low"]);

/**
 * Accept a Prisma `Date` or an ISO string and normalize to a JSON-safe ISO
 * string. Detail queries return real `Date` objects, not strings.
 */
function dateStr(value: unknown): string | null {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
  }
  return null;
}

/** Verdict confidence when it is one of the plan-contract values; null (unknown) otherwise. */
function verdictConfidence(validatedOutput: unknown): string | null {
  if (!isObj(validatedOutput) || !isObj(validatedOutput.verdict)) return null;
  const confidence = str(validatedOutput.verdict.confidence);
  return confidence !== null && CONFIDENCE_VALUES.has(confidence) ? confidence : null;
}

function clip(value: unknown, max: number): string | null {
  const s = typeof value === "string" ? value : null;
  if (s === null) return null;
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}

function strArray(value: unknown, max: number): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((entry): entry is string => typeof entry === "string")
    .slice(0, max);
}

function refArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)
    .slice(0, MAX_EVIDENCE_REFS)
    .map((entry) => clip(entry, MAX_REF) ?? entry);
}

function childLinks(value: unknown): Array<{ number: number; url: string | null }> {
  if (!Array.isArray(value)) return [];
  return value
    .filter(isObj)
    .map((entry) => ({
      number: typeof entry.number === "number" ? entry.number : NaN,
      url: str(entry.url),
    }))
    .filter((entry) => Number.isFinite(entry.number))
    .slice(0, MAX_EVIDENCE_REFS);
}

const EMPTY_EVIDENCE: GroomingRunEvidenceView = {
  available: false,
  capturedAt: null,
  headSha: null,
  pinnedRef: null,
  defaultBranch: null,
  evidenceDigest: null,
  issueFingerprint: null,
  pinned: false,
  repositoryReadCount: 0,
  repositorySurfacedCount: 0,
  relatedWorkCount: 0,
  humanCommentCount: 0,
  automationCommentCount: 0,
  sources: [],
  warnings: [],
};

const RELATED_WORK_KINDS: ReadonlySet<string> = new Set([
  "github_issue",
  "github_pull_request",
  "github_commit",
]);

function evidenceSourceView(source: Obj): GroomingRunEvidenceSourceView | null {
  if (source.provenance === "repository") {
    return {
      kind: "repository",
      path: clip(source.path, MAX_REF),
      via: str(source.via),
      ref: str(source.ref),
    };
  }
  const kind = str(source.provenance);
  if (kind === null || !RELATED_WORK_KINDS.has(kind)) return null;
  return {
    kind: kind as GroomingRunRelatedWorkSourceView["kind"],
    key: clip(source.key, MAX_REF),
    state: str(source.state),
    url: clip(source.url, MAX_REF),
    via: str(source.via),
    observedAt: dateStr(source.observedAt),
    closes: strArray(source.closes, MAX_EVIDENCE_REFS).map((entry) => clip(entry, MAX_REF) ?? entry),
  };
}

function evidenceView(contextSummary: unknown): GroomingRunEvidenceView {
  const evidence = isObj(contextSummary) ? contextSummary.evidence : null;
  if (!isObj(evidence)) return { ...EMPTY_EVIDENCE };
  const sources = Array.isArray(evidence.sources) ? evidence.sources.filter(isObj) : [];
  let repositoryReadCount = 0;
  let repositorySurfacedCount = 0;
  let relatedWorkCount = 0;
  for (const source of sources) {
    if (source.provenance === "repository") {
      if (source.via === "read") repositoryReadCount += 1;
      else repositorySurfacedCount += 1;
    } else if (typeof source.provenance === "string" && RELATED_WORK_KINDS.has(source.provenance)) {
      relatedWorkCount += 1;
    }
  }
  const sourceViews: GroomingRunEvidenceSourceView[] = [];
  for (const source of sources) {
    if (sourceViews.length >= MAX_EVIDENCE_REFS) break;
    const view = evidenceSourceView(source);
    if (view !== null) sourceViews.push(view);
  }
  return {
    available: true,
    capturedAt: dateStr(evidence.capturedAt),
    headSha: str(evidence.headSha),
    pinnedRef: str(evidence.pinnedRef),
    defaultBranch: str(evidence.defaultBranch),
    evidenceDigest: str(evidence.evidenceDigest),
    issueFingerprint: str(evidence.issueFingerprint),
    pinned: str(evidence.headSha) !== null,
    repositoryReadCount,
    repositorySurfacedCount,
    relatedWorkCount,
    humanCommentCount: typeof evidence.humanCommentCount === "number" ? evidence.humanCommentCount : 0,
    automationCommentCount: typeof evidence.automationCommentCount === "number" ? evidence.automationCommentCount : 0,
    sources: sourceViews,
    warnings: strArray(evidence.warnings, MAX_WARNINGS),
  };
}

function preconditionView(
  preconditions: unknown,
  preconditionFailures: unknown,
  applyOutcome: unknown,
): GroomingRunPreconditionView {
  const record = isObj(preconditions) ? preconditions : null;
  const checksRaw = record !== null && Array.isArray(record.checks) ? record.checks : [];
  const checks = checksRaw
    .filter(isObj)
    .map((check) => ({
      name: str(check.name) ?? "unknown",
      status: str(check.status) ?? "unknown",
      detail: clip(check.detail, MAX_TEXT),
    }))
    .slice(0, MAX_CHECKS);
  const failures = strArray(preconditionFailures, MAX_CHECKS);
  const ok = record !== null && typeof record.ok === "boolean" ? record.ok : null;
  return {
    recorded: record !== null || failures.length > 0,
    ok,
    failures,
    checks,
    stale: applyOutcome === "stale",
    unverifiable: applyOutcome === "unverifiable",
  };
}

function applicationView(
  run: Obj,
  applicationKey: unknown,
  applyOutcome: unknown,
  appliedMutations: Obj | null,
): GroomingRunApplicationView {
  const countFromCount =
    isObj(run._count) && typeof run._count.applications === "number" ? run._count.applications : null;
  const applications = Array.isArray(run.applications) ? run.applications.filter(isObj) : [];
  const countFromRows = applications.length > 0 ? applications.length : null;
  // Newest row by its own createdAt, so a serialized copy that lost the query's
  // ordering still projects the current state. The same row carries the status.
  let newest: { application: Obj; createdAt: string | null } | null = null;
  for (const application of applications) {
    const createdAt = dateStr(application.createdAt);
    if (newest === null || (createdAt ?? "") > (newest.createdAt ?? "")) newest = { application, createdAt };
  }
  return {
    applicationKey: str(applicationKey),
    applyOutcome: str(applyOutcome),
    replayed: applyOutcome === "replayed",
    freshApplication: applyOutcome === "applied",
    applicationCount: countFromCount ?? countFromRows,
    lastApplicationAt: newest?.createdAt ?? null,
    applicationStatus: newest !== null ? str(newest.application.status) : null,
    // The applier's own recorded steps, which is what the undo service reads
    // when it refuses a landed decomposition or closure.
    structuralLanding: stepsLandedStructuralWork(appliedMutations?.steps),
  };
}

const INFERENCE_STAGE_KEYS = ["exploration", "planning", "repair"] as const;

const INFERENCE_OUTCOME_KEYS: Record<string, keyof GroomingRunInferenceStageView["outcomes"]> = {
  ok: "ok",
  failed: "failed",
  timeout: "timeout",
  refused: "refused",
  parse_failed: "parseFailed",
};

/**
 * Sum of one reported token field across the stage's calls. `null` when no
 * call reported the number — a reported zero sums to zero and stays distinct
 * from missing.
 */
function sumInferenceToken(calls: Obj[], field: string): number | null {
  let sum: number | null = null;
  for (const call of calls) {
    const usage = isObj(call.usage) ? call.usage : null;
    if (usage === null) continue;
    const value = usage[field];
    if (typeof value === "number" && Number.isFinite(value)) sum = (sum ?? 0) + value;
  }
  return sum;
}

/** Bound the distinct-identity lists; the raw per-call record keeps every value. */
const MAX_STAGE_MODELS = 8;

function distinctStageModels(calls: Obj[], field: string): string[] {
  const seen: string[] = [];
  for (const call of calls) {
    const model = str(call[field]);
    if (model === null || seen.includes(model)) continue;
    if (seen.length >= MAX_STAGE_MODELS) break;
    seen.push(model);
  }
  return seen;
}

function reportedModelStatus(reportedModels: string[]): GroomingRunReportedModelStatus {
  if (reportedModels.length === 0) return "unknown";
  return reportedModels.length === 1 ? "single" : "mixed";
}

function inferenceStageView(calls: Obj[]): GroomingRunInferenceStageView {
  const outcomes: GroomingRunInferenceStageView["outcomes"] = { ok: 0, failed: 0, timeout: 0, refused: 0, parseFailed: 0 };
  let transportAttempts = 0;
  let elapsedMs = 0;
  let schemaDowngradedCalls = 0;
  let callsWithUsage = 0;
  let callsWithoutUsage = 0;
  for (const call of calls) {
    const outcomeKey = typeof call.outcome === "string" ? INFERENCE_OUTCOME_KEYS[call.outcome] : undefined;
    if (outcomeKey !== undefined) outcomes[outcomeKey] += 1;
    if (typeof call.transportAttempts === "number" && Number.isFinite(call.transportAttempts)) {
      transportAttempts += call.transportAttempts;
    }
    if (typeof call.elapsedMs === "number" && Number.isFinite(call.elapsedMs)) elapsedMs += call.elapsedMs;
    if (call.schemaDowngraded === true) schemaDowngradedCalls += 1;
    if (isObj(call.usage)) callsWithUsage += 1;
    else callsWithoutUsage += 1;
  }
  const reportedModels = distinctStageModels(calls, "reportedModel");
  return {
    requestedModels: distinctStageModels(calls, "requestedModel"),
    reportedModels,
    reportedModelStatus: reportedModelStatus(reportedModels),
    logicalCalls: calls.length,
    transportAttempts,
    elapsedMs,
    inputTokens: sumInferenceToken(calls, "inputTokens"),
    outputTokens: sumInferenceToken(calls, "outputTokens"),
    cachedInputTokens: sumInferenceToken(calls, "cachedInputTokens"),
    reasoningTokens: sumInferenceToken(calls, "reasoningTokens"),
    outcomes,
    schemaDowngradedCalls,
    callsWithUsage,
    callsWithoutUsage,
  };
}

/**
 * The `inferenceUsage` column as an operator projection. Null when the run
 * carries no record (a row predating #1790, or one that never wrote the
 * column): legacy rows stay readable, and a recorded run with no inference
 * call still projects — with bindings and budgets and no stage entries, so
 * the skip itself is visible without a fabricated zero. Malformed fields
 * degrade like every other field of this view.
 */
function inferenceView(inferenceUsage: unknown): GroomingRunInferenceView | null {
  if (!isObj(inferenceUsage)) return null;
  const calls = Array.isArray(inferenceUsage.calls) ? inferenceUsage.calls.filter(isObj) : [];
  const bindingsRaw = isObj(inferenceUsage.bindings) ? inferenceUsage.bindings : {};
  const bindings: Record<string, string | null> = {};
  for (const stage of INFERENCE_STAGE_KEYS) bindings[stage] = str(bindingsRaw[stage]);
  const budgetsRaw = isObj(inferenceUsage.budgets) ? inferenceUsage.budgets : {};
  const budgets: Record<string, Record<string, unknown> | null> = {};
  for (const stage of INFERENCE_STAGE_KEYS) {
    budgets[stage] = isObj(budgetsRaw[stage]) ? budgetsRaw[stage] : null;
  }
  const stages: Record<string, GroomingRunInferenceStageView> = {};
  for (const stage of INFERENCE_STAGE_KEYS) {
    const stageCalls = calls.filter((call) => call.stage === stage);
    if (stageCalls.length > 0) stages[stage] = inferenceStageView(stageCalls);
  }
  return { bindings, budgets, stages, callsTruncated: inferenceUsage.callsTruncated === true };
}

function closeDecision(mutationPlan: Obj | null, validatedOutput: unknown): GroomingRunDecisionView["close"] {
  const planClose =
    mutationPlan !== null && isObj(mutationPlan.closeRecommendation) ? mutationPlan.closeRecommendation : null;
  const outputClose =
    isObj(validatedOutput) && isObj(validatedOutput.mutations) && isObj(validatedOutput.mutations.close)
      ? validatedOutput.mutations.close
      : null;
  const source = planClose ?? outputClose;
  if (!isObj(source)) return null;
  const reason = str(source.reason);
  if (reason === null) return null;
  return {
    reason,
    rationale: clip(source.rationale, MAX_TEXT) ?? "",
    confidence: verdictConfidence(validatedOutput),
    evidenceRefs: refArray(source.evidenceRefs),
  };
}

function readyPromotionDecision(validatedOutput: unknown): GroomingRunDecisionView["readyPromotion"] {
  if (!isObj(validatedOutput) || !isObj(validatedOutput.readiness)) return null;
  const readiness = validatedOutput.readiness;
  if (readiness.ready !== true) return null;
  const verdict = isObj(validatedOutput.verdict) ? validatedOutput.verdict : {};
  return {
    ready: true,
    admission: str(readiness.admission),
    confidence: verdictConfidence(validatedOutput),
    evidenceRefs: refArray(verdict.evidenceRefs),
    reasons: strArray(readiness.reasons, MAX_EVIDENCE_REFS),
  };
}

function decompositionDecision(
  mutationPlan: Obj | null,
  validatedOutput: unknown,
  appliedMutations: unknown,
): GroomingRunDecisionView["decomposition"] {
  const outputDecomposition =
    isObj(validatedOutput) && isObj(validatedOutput.decomposition) ? validatedOutput.decomposition : null;
  const required =
    (outputDecomposition !== null && outputDecomposition.required === true) ||
    (mutationPlan !== null && mutationPlan.willCreateChildren === true);
  const childrenCreated = isObj(appliedMutations) ? childLinks(appliedMutations.childrenCreated) : [];
  const childrenReused = isObj(appliedMutations) ? childLinks(appliedMutations.childrenReused) : [];
  if (!required && childrenCreated.length === 0 && childrenReused.length === 0) return null;
  const verdict = isObj(validatedOutput) && isObj(validatedOutput.verdict) ? validatedOutput.verdict : {};
  return {
    required,
    reason: outputDecomposition !== null ? clip(outputDecomposition.reason, MAX_TEXT) : null,
    confidence: verdictConfidence(validatedOutput),
    evidenceRefs: refArray(verdict.evidenceRefs),
    childrenCreated,
    childrenReused,
  };
}

/**
 * Build the operator view from a loose GroomingRun row (Prisma shape or a
 * serialized copy, optionally carrying `_count.applications` or an included
 * `applications` list). Never throws; malformed fields degrade.
 */
export function buildGroomingRunView(run: unknown): GroomingRunView {
  const row = isObj(run) ? run : {};
  const mutationPlan = isObj(row.mutationPlan) ? row.mutationPlan : null;
  const validatedOutput = row.validatedOutput;
  const appliedMutations = isObj(row.appliedMutations) ? row.appliedMutations : null;
  const summary = summarizeGroomingOutput(validatedOutput);
  const schemaVersion =
    summary.format === "grooming-plan" && summary.schemaVersion !== null
      ? summary.schemaVersion
      : mutationPlan !== null && typeof mutationPlan.planSchemaVersion === "number"
        ? mutationPlan.planSchemaVersion
        : null;
  return {
    stage: str(row.stage),
    status: str(row.status),
    evidence: evidenceView(row.contextSummary),
    plan: {
      schemaVersion,
      format: summary.format,
      actionability: summary.actionability,
      ready: summary.ready,
      gapClass: summary.gapClass,
      admission: summary.admission,
      summary: summary.summary,
      citationCount: summary.citationCount,
      materialUncertaintyCount: summary.materialUncertaintyCount,
    },
    precondition: preconditionView(
      row.preconditions,
      row.preconditionFailures,
      row.applyOutcome ?? (mutationPlan !== null ? mutationPlan.applyOutcome : undefined),
    ),
    application: applicationView(row, row.applicationKey ?? (mutationPlan !== null ? mutationPlan.applicationKey : undefined), row.applyOutcome ?? (mutationPlan !== null ? mutationPlan.applyOutcome : undefined), appliedMutations),
    decision: {
      close: closeDecision(mutationPlan, validatedOutput),
      readyPromotion: readyPromotionDecision(validatedOutput),
      decomposition: decompositionDecision(mutationPlan, validatedOutput, appliedMutations),
    },
    inference: inferenceView(row.inferenceUsage),
  };
}

/**
 * Strip the heavy/debug-only fields a list response should not carry and
 * attach the operator view. Raw model output, the raw context summary, the
 * comment preview, the full validated plan (proposed bodies, comment drafts,
 * briefs), the mutation plan and the applied mutations stay available on the
 * detail API only; the included latest-application row is folded into the
 * view's `lastApplicationAt` and then dropped.
 */
export function serializeGroomingRunSummary(row: unknown): Obj {
  const base = isObj(row) ? row : {};
  const {
    rawOutput: _raw,
    contextSummary: _context,
    commentBodyPreview: _preview,
    validatedOutput: _validated,
    mutationPlan: _plan,
    appliedMutations: _applied,
    applications: _applications,
    inferenceUsage: _inference,
    ...rest
  } = base as Obj & {
    rawOutput?: unknown;
    contextSummary?: unknown;
    commentBodyPreview?: unknown;
    validatedOutput?: unknown;
    mutationPlan?: unknown;
    appliedMutations?: unknown;
    applications?: unknown;
    inferenceUsage?: unknown;
  };
  return { ...rest, view: buildGroomingRunView(row) };
}
