/**
 * Per-stage inference usage attribution for hosted-groomer runs (#1790).
 *
 * A grooming run is not one model call: the exploration tool loop makes one
 * call per round, the plan stage makes the grooming call plus at most one
 * repair turn, and each logical call can span several transport attempts
 * (transient retries and the json_schema → json_object fallback in llm.ts).
 * The ledger records what each stage actually asked for and what it spent,
 * so usage can be attributed to a stage and a model instead of a run total:
 *
 *  - the requested model alias per stage (the effective binding) and the
 *    identity the provider reported on the response — metadata, not a
 *    verified deployment: a gateway such as LiteLLM can echo the requested
 *    alias or name a different one, so the two are recorded separately and
 *    never conflated,
 *  - logical calls vs transport attempts,
 *  - provider-reported token counts when the response carries them, and
 *    never a fabricated number when it does not (`usage: null` is "missing",
 *    distinct from a reported zero),
 *  - elapsed milliseconds and the call's outcome.
 *
 * The record persists on the GroomingRun row (`inferenceUsage`), so failed,
 * partial and deterministically skipped runs keep their receipt: a run that
 * made no inference call records its bindings and budgets with an empty call
 * list rather than inventing usage. Telemetry stays bounded — a fixed stage
 * and outcome vocabulary, sanitized model strings, and a hard cap on recorded
 * calls — and never carries prompts, credentials or repository content.
 */

import { sanitizeForStorage } from "./sanitize";

export const GROOMER_INFERENCE_STAGES = ["exploration", "planning", "repair"] as const;
export type GroomerInferenceStage = (typeof GROOMER_INFERENCE_STAGES)[number];

/**
 * What became of one logical call. `ok` is a usable completion (a later
 * validation or parse failure of its content is a run-level fact, not a call
 * failure); `failed` is an API or transport error; `timeout` the call's own
 * deadline; `refused` a 2xx with no usable content; `parse_failed` a usable
 * answer that was not JSON (the repair turn's trigger).
 */
export const GROOMER_INFERENCE_OUTCOMES = ["ok", "failed", "timeout", "refused", "parse_failed"] as const;
export type GroomerInferenceOutcome = (typeof GROOMER_INFERENCE_OUTCOMES)[number];

/**
 * Provider-reported token counts. Every field is nullable: `null` means the
 * provider did not report that number, which is not the same as zero.
 */
export interface GroomerInferenceTokens {
  inputTokens: number | null;
  outputTokens: number | null;
  cachedInputTokens: number | null;
  reasoningTokens: number | null;
}

/** One logical model call, as recorded on the run. */
export interface GroomerInferenceCall {
  stage: GroomerInferenceStage;
  /** The model alias the stage asked for (its effective binding). */
  requestedModel: string;
  /**
   * The model identity the provider reported on the response — response
   * metadata, not a verified deployment: a gateway can echo the requested alias.
   */
  reportedModel: string | null;
  /** HTTP requests behind this logical call: retries and the schema fallback included. */
  transportAttempts: number;
  /** True when a `json_schema` rejection downgraded the call to `json_object`. */
  schemaDowngraded: boolean;
  /** Null when the provider reported no usage at all. */
  usage: GroomerInferenceTokens | null;
  /** Wall time of the model request for this call; excludes repository-tool execution. */
  elapsedMs: number;
  outcome: GroomerInferenceOutcome;
}

export interface ExplorationInferenceBudget {
  maxTotalBytes: number;
  maxFileBytes: number;
  timeoutMs: number;
  maxRounds: number;
  /** Which sizing path produced the exploration budget. */
  source: string;
}

export interface PlanningInferenceBudget {
  timeoutMs: number;
  maxContextBytes: number;
}

export interface RepairInferenceBudget {
  /** The configured per-call cap (`llm.timeoutMs`) the repair turn could get. */
  timeoutMs: number;
  /**
   * The cap the repair turn actually ran under — `min(llm.timeoutMs,
   * remaining run time)` — recorded once the stage is reached. A cap below the
   * repair turn's floor is recorded too: that is exactly when the configured
   * cap would overstate what the turn got. Null until the run reaches the
   * repair stage (the first answer validated, or the run failed earlier).
   */
  effectiveTimeoutMs: number | null;
}

/** The limits each stage runs under; null where the stage does not apply. */
export interface GroomerInferenceBudgets {
  exploration: ExplorationInferenceBudget | null;
  planning: PlanningInferenceBudget | null;
  repair: RepairInferenceBudget | null;
}

/** The persisted `GroomingRun.inferenceUsage` shape. */
export interface GroomerInferenceUsageRecord {
  schemaVersion: 1;
  /** The effective model binding each stage asked under for this run. */
  bindings: Record<GroomerInferenceStage, string | null>;
  budgets: GroomerInferenceBudgets;
  calls: GroomerInferenceCall[];
  /** True when the call cap stopped recording; totals then under-count. */
  callsTruncated: boolean;
}

/** Hard cap on recorded calls: bounds the column regardless of env budgets. */
export const MAX_RECORDED_INFERENCE_CALLS = 64;

/** Model names are short identifiers; bound them like every other string. */
const MAX_MODEL_CHARS = 120;

function isObj(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function tokenCount(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : null;
}

/**
 * The token counts an OpenAI-compatible chat-completion response reports, or
 * null when it reports none. A response that carries a `usage` object with
 * missing fields yields the fields it has (null per missing field), which is
 * distinct from a response with no `usage` at all.
 */
export function extractInferenceUsage(data: unknown): GroomerInferenceTokens | null {
  if (!isObj(data) || !isObj(data.usage)) return null;
  const usage = data.usage;
  const promptDetails = isObj(usage.prompt_tokens_details) ? usage.prompt_tokens_details : null;
  const completionDetails = isObj(usage.completion_tokens_details) ? usage.completion_tokens_details : null;
  return {
    inputTokens: tokenCount(usage.prompt_tokens),
    outputTokens: tokenCount(usage.completion_tokens),
    cachedInputTokens: tokenCount(promptDetails?.cached_tokens),
    reasoningTokens: tokenCount(completionDetails?.reasoning_tokens),
  };
}

/**
 * The model identity a provider reports on a chat completion — response
 * metadata, not a verified deployment: a gateway can echo the requested alias.
 */
export function extractReportedModel(data: unknown): string | null {
  if (!isObj(data)) return null;
  const model = data.model;
  return typeof model === "string" && model.trim() ? model.trim() : null;
}

function modelString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const sanitized = sanitizeForStorage(value.trim(), MAX_MODEL_CHARS).trim();
  return sanitized || null;
}

function boundedCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

function normalizeUsage(usage: unknown): GroomerInferenceTokens | null {
  if (!isObj(usage)) return null;
  return {
    inputTokens: tokenCount(usage.inputTokens),
    outputTokens: tokenCount(usage.outputTokens),
    cachedInputTokens: tokenCount(usage.cachedInputTokens),
    reasoningTokens: tokenCount(usage.reasoningTokens),
  };
}

/**
 * Second line of defense at the persistence boundary: callers build records
 * from closed vocabularies, and anything that does not match one is dropped
 * rather than persisted unattributable. A dropped call loses its counts; it
 * never lands with a made-up stage, outcome or model.
 */
function normalizeCall(call: GroomerInferenceCall): GroomerInferenceCall | null {
  if (!GROOMER_INFERENCE_STAGES.includes(call.stage)) return null;
  if (!GROOMER_INFERENCE_OUTCOMES.includes(call.outcome)) return null;
  const requestedModel = modelString(call.requestedModel);
  if (requestedModel === null) return null;
  return {
    stage: call.stage,
    requestedModel,
    reportedModel: modelString(call.reportedModel),
    transportAttempts: boundedCount(call.transportAttempts),
    schemaDowngraded: call.schemaDowngraded === true,
    usage: normalizeUsage(call.usage),
    elapsedMs: boundedCount(call.elapsedMs),
    outcome: call.outcome,
  };
}

function normalizeBudgetNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

export interface InferenceLedger {
  /** Record one logical call. Never throws; malformed records are dropped. */
  record(call: GroomerInferenceCall): void;
  /**
   * Narrow the repair stage's budget to the cap its turn actually ran under
   * (or was skipped under). A no-op when no repair budget was recorded.
   */
  observeRepairBudget(effectiveTimeoutMs: number): void;
  /** The persistence-safe snapshot, safe to call at any point of the run. */
  snapshot(): GroomerInferenceUsageRecord;
}

export function createInferenceLedger(input: {
  bindings: Record<GroomerInferenceStage, string | null>;
  budgets: GroomerInferenceBudgets;
}): InferenceLedger {
  const calls: GroomerInferenceCall[] = [];
  let truncated = false;
  const bindings: Record<GroomerInferenceStage, string | null> = {
    exploration: modelString(input.bindings.exploration),
    planning: modelString(input.bindings.planning),
    repair: modelString(input.bindings.repair),
  };
  const budgets: GroomerInferenceBudgets = {
    exploration:
      input.budgets.exploration === null
        ? null
        : {
            maxTotalBytes: boundedCount(input.budgets.exploration.maxTotalBytes),
            maxFileBytes: boundedCount(input.budgets.exploration.maxFileBytes),
            timeoutMs: boundedCount(input.budgets.exploration.timeoutMs),
            maxRounds: boundedCount(input.budgets.exploration.maxRounds),
            source: modelString(input.budgets.exploration.source) ?? "unknown",
          },
    planning:
      input.budgets.planning === null
        ? null
        : {
            timeoutMs: boundedCount(input.budgets.planning.timeoutMs),
            maxContextBytes: boundedCount(input.budgets.planning.maxContextBytes),
          },
    repair:
      input.budgets.repair === null
        ? null
        : {
            timeoutMs: boundedCount(input.budgets.repair.timeoutMs),
            effectiveTimeoutMs: normalizeBudgetNumber(input.budgets.repair.effectiveTimeoutMs),
          },
  };
  return {
    record(call) {
      if (calls.length >= MAX_RECORDED_INFERENCE_CALLS) {
        truncated = true;
        return;
      }
      const normalized = normalizeCall(call);
      if (normalized !== null) calls.push(normalized);
    },
    observeRepairBudget(effectiveTimeoutMs) {
      if (budgets.repair !== null) budgets.repair.effectiveTimeoutMs = boundedCount(effectiveTimeoutMs);
    },
    snapshot() {
      return {
        schemaVersion: 1,
        bindings: { ...bindings },
        budgets: {
          exploration: budgets.exploration,
          planning: budgets.planning,
          // Cloned so a later observation cannot rewrite an earlier snapshot.
          repair: budgets.repair === null ? null : { ...budgets.repair },
        },
        calls: calls.map((call) => ({ ...call, usage: call.usage === null ? null : { ...call.usage } })),
        callsTruncated: truncated,
      };
    },
  };
}

/**
 * Deliver one report to the run's ledger without ever letting a reporting
 * fault fail the model call it describes.
 */
export function reportInferenceCall(
  report: ((call: GroomerInferenceCall) => void) | undefined,
  call: GroomerInferenceCall,
): void {
  if (!report) return;
  try {
    report(call);
  } catch {
    /* attribution is best-effort; the call's own result stands */
  }
}