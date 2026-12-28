import { getConfiguredLanes, getClaimableLanes, getBacklogLane } from "@/lib/lane-config";
import { trimJsonFences } from "@/lib/json";
import { STATUS_LABELS, PRIORITY_LABELS } from "@/types";
import { buildGroomerSystemPrompt } from "./prompts/system-prompt";
import { buildGroomingPlanResponseSchema } from "./plan-schema";
import { renderEvidenceCatalog, type EvidenceCatalog } from "./plan-evidence";
import { sanitizeForStorage, sanitizeModelText } from "./sanitize";
import { litellmSessionHeaders } from "./session-affinity";
import { MAX_FINDINGS_BYTES, stageWindowOverflowError, type StageWindow } from "./stage-window";
import {
  extractInferenceUsage,
  extractReportedModel,
  reportInferenceCall,
  type GroomerInferenceCall,
  type GroomerInferenceOutcome,
  type GroomerInferenceStage,
  type GroomerInferenceTokens,
} from "./inference-ledger";

export { MAX_FINDINGS_BYTES };

export interface CallLlmOptions {
  baseUrl: string;
  apiKey: string;
  model: string;
  prompt: string;
  timeoutMs: number;
  /**
   * Send `response_format` (json_schema, falling back to json_object). Set
   * false for backends that implement neither; the system prompt still
   * demands JSON and `validateGroomingPlan` still checks it. Defaults to true.
   */
  responseFormat?: boolean;
  /**
   * Findings from the repository exploration loop, appended to the prompt.
   * Optional so the grooming call still works with no exploration at all.
   */
  explorationFindings?: string;
  /** Cap on the appended findings block. Defaults to MAX_FINDINGS_BYTES. */
  maxFindingsBytes?: number;
  /**
   * The run's citable evidence. Rendered into the user turn and used to
   * enum-constrain every evidence id in the response schema.
   */
  evidenceCatalog?: EvidenceCatalog;
  /**
   * The repair turn (dispatch#1126): the model's previous answer and the
   * exact errors it failed with. Sent as an assistant turn plus a user turn
   * after the original prompt, so the model corrects its own plan with the
   * full context it was produced from.
   */
  repair?: { previousResponse: string; errors: string[] };
  /**
   * LiteLLM session affinity (dispatch#1677): the id this run sends in
   * `x-litellm-session-id` on every request of the call, so the schema
   * fallback, a transient retry and the repair turn stay on the deployment the
   * first request landed on. Absent for a stateless call. See
   * `session-affinity.ts`.
   */
  sessionId?: string;
  /**
   * The reasoning effort this call asks for (#1972), sent as `reasoning_effort`
   * on every request of the call — the schema fallback and the retries
   * included. Absent omits the parameter and keeps the request byte-identical
   * to a no-effort call. The value is sent verbatim: an effort the backend
   * does not support surfaces as the backend's own error, never as a silent
   * retry without the parameter.
   */
  reasoningEffort?: string;
  /**
   * The stage's declared context window (#1789). When the stage declared one,
   * the COMPLETE request — messages, response schema and the model's own
   * output reserve — has to fit inside it, or the call is refused before any
   * network call. Absent or undeclared means the legacy path: no measurement.
   */
  stageWindow?: StageWindow | null;
  /**
   * The stage this logical call belongs to in the run's inference ledger
   * (#1790). Defaults to "planning" when a report is attached without one —
   * the plan stage is the only non-exploration caller of this function.
   */
  stage?: GroomerInferenceStage;
  /**
   * Receives exactly one record per logical call (#1790): attempts, schema
   * downgrade, provider-reported usage, elapsed ms and outcome. Reporting is
   * best-effort and never affects the call's result.
   */
  report?: (call: GroomerInferenceCall) => void;
}

/**
 * The model answered, but not with JSON (dispatch#1126). Carries the full
 * answer so the repair turn can show the model exactly what it sent; the
 * message keeps the short prefix the run history has always recorded.
 */
export class GroomerOutputParseError extends Error {
  readonly content: string;

  constructor(content: string) {
    // The message is persisted as the run's error (Postgres rejects NUL);
    // `content` stays verbatim for the repair turn to echo back.
    super(`Failed to parse LLM response as JSON: ${sanitizeForStorage(content.slice(0, 200))}`);
    this.name = "GroomerOutputParseError";
    this.content = content;
  }
}

const VALID_TYPE_LABELS = ["type/bug", "type/feature", "type/chore", "type/research", "type/security"];

function buildSystemPrompt(): string {
  const laneIds = getConfiguredLanes().map((lane) => lane.id).join("|");
  const claimableIds = getClaimableLanes().map((lane) => lane.id).join("|");
  const backlogLane = getBacklogLane();
  const claimableLanes = getClaimableLanes();
  const defaultLane = claimableLanes.find((l) => l.role === "default") ?? claimableLanes[0];
  const escalationLane = claimableLanes.find((l) => l.role === "escalation");
  const laneGuide = claimableLanes
    .map((l) => `  - "${l.id}"${l.role ? ` (${l.role})` : ""}: ${l.description ?? l.title ?? l.id}`)
    .join("\n");
  const statusLabels = STATUS_LABELS.join(", ");
  const priorityLabels = PRIORITY_LABELS.join(", ");
  const typeLabels = VALID_TYPE_LABELS.join(", ");

  return buildGroomerSystemPrompt({
    laneIds,
    claimableIds,
    backlogLaneId: backlogLane?.id ?? "",
    laneGuide,
    defaultLaneId: defaultLane.id,
    escalationLaneId: escalationLane?.id ?? "",
    statusLabels,
    priorityLabels,
    typeLabels,
  });
}

/**
 * JSON Schema for the groomer's output: the GroomingPlan draft
 * (dispatch#1062), sent as an OpenAI-style `json_schema` response_format. On a
 * self-hosted llama.cpp backend (via litellm) this grammar-constrains decoding
 * to the exact shape — the key to reliable output from a small model. Lanes,
 * labels and evidence ids are enums built from the configured lanes, the
 * label allowlist and this run's evidence catalog. `validateGroomingPlan`
 * still runs afterward for the cross-field readiness invariants.
 */
export function buildGroomerResponseSchema(catalog?: EvidenceCatalog): Record<string, unknown> {
  return buildGroomingPlanResponseSchema(catalog);
}

/**
 * The exploration findings ride in the same user turn as the issue context.
 * The final grooming call stays a single schema-constrained completion — the
 * grammar constraint is what makes a small model's output reliable, and mixing
 * it with tool calling is exactly what the separate exploration pass avoids.
 */
function withFindings(options: CallLlmOptions): string {
  const findings = options.explorationFindings?.trim();
  if (!findings) return options.prompt;
  const limit = options.maxFindingsBytes ?? MAX_FINDINGS_BYTES;
  const buf = Buffer.from(findings, "utf8");
  if (buf.byteLength <= limit) return `${options.prompt}\n\n${findings}`;
  const decoder = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true });
  const clipped = decoder.decode(buf.subarray(0, limit)).replace(/\uFFFD$/, "");
  return `${options.prompt}\n\n${clipped}\n… (findings truncated)`;
}

function buildUserContent(options: CallLlmOptions): string {
  const content = withFindings(options);
  if (!options.evidenceCatalog) return content;
  return `${content}\n\n${renderEvidenceCatalog(options.evidenceCatalog)}`;
}

/**
 * Cap on the previous answer echoed back in the repair turn. A valid plan
 * is well under it; the cap only bites on a runaway non-JSON answer.
 */
export const MAX_REPAIR_ECHO_BYTES = 32_768;

function clipUtf8(text: string, limit: number): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= limit) return text;
  const decoder = new TextDecoder("utf-8", { fatal: false, ignoreBOM: true });
  return `${decoder.decode(buf.subarray(0, limit)).replace(/\uFFFD$/, "")}\n… (truncated)`;
}

/**
 * The user turn that asks for a corrected plan (dispatch#1126). It informs
 * rather than constrains: the exact errors, what an evidence-reference error
 * means, and that this turn has no tools, which is what a final answer made
 * of <tool_call> text got wrong.
 */
export function buildRepairPrompt(errors: string[]): string {
  return [
    "Your previous answer could not be used as a grooming plan. Dispatch rejected it with these errors:",
    "",
    ...errors.map((error) => `- ${error}`),
    "",
    "Return the complete corrected grooming plan as a single JSON object. Fix what the errors name and keep the rest of your analysis unless a fix requires changing it.",
    'An evidence-reference error means the id is not in "Evidence you can cite", or is the wrong kind of id for that field. relatedWork[].ref and implementationBrief.dependencies[].evidenceRef take only related-work ids ("github:..."); when none fits, drop the relatedWork entry or set evidenceRef to null rather than citing another kind of id.',
    "No tools are available in this turn. Do not emit tool calls, <tool_call> tags or prose: answer with the JSON object only.",
  ].join("\n");
}

function buildMessages(options: CallLlmOptions): Array<{ role: string; content: string }> {
  const messages = [
    { role: "system", content: buildSystemPrompt() },
    { role: "user", content: buildUserContent(options) },
  ];
  if (options.repair) {
    messages.push(
      { role: "assistant", content: clipUtf8(options.repair.previousResponse, MAX_REPAIR_ECHO_BYTES) },
      { role: "user", content: buildRepairPrompt(options.repair.errors) },
    );
  }
  return messages;
}

interface BuiltRequest {
  messages: Array<{ role: string; content: string }>;
  /** The response format to send, or undefined when the caller opted out. */
  responseFormat: unknown;
}

/**
 * The request this call sends, assembled once: the same messages and the same
 * response schema are reused by the json_object fallback and the retries, so
 * the measurement covers the largest form of the request this call can send.
 */
function buildRequest(options: CallLlmOptions): BuiltRequest {
  const messages = buildMessages(options);
  const responseFormat =
    options.responseFormat === false
      ? undefined
      : {
          type: "json_schema",
          json_schema: { name: "grooming_plan", schema: buildGroomerResponseSchema(options.evidenceCatalog) },
        };
  return { messages, responseFormat };
}

/**
 * Bytes the complete request occupies on the wire: every message, the
 * response schema and the request envelope (model, temperature, and the
 * effort when one is set) — the largest form this call can send.
 */
function requestBytesOf(options: CallLlmOptions, request: BuiltRequest): number {
  const body = JSON.stringify({
    model: options.model,
    messages: request.messages,
    response_format: request.responseFormat,
    temperature: 0.1,
    ...(options.reasoningEffort ? { reasoning_effort: options.reasoningEffort } : {}),
  });
  return Buffer.byteLength(body, "utf8");
}

/**
 * Fail closed on a request that does not fit its stage's declared window
 * (#1789). Nothing is trimmed to make it fit: the evidence catalog is the
 * run's authority, so an oversized request is refused, not shrunk.
 */
function assertRequestFitsWindow(
  window: StageWindow | null | undefined,
  options: CallLlmOptions,
  request: BuiltRequest,
): void {
  if (!window || window.tokens === null) return;
  const requestBytes = requestBytesOf(options, request);
  if (requestBytes + window.outputReserveBytes > window.windowBytes) {
    throw stageWindowOverflowError(window, requestBytes);
  }
}

function postChatCompletion(
  url: string,
  options: CallLlmOptions,
  request: BuiltRequest,
  responseFormat: unknown,
  signal: AbortSignal,
): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${options.apiKey}`,
      "Content-Type": "application/json",
      ...litellmSessionHeaders(options.sessionId),
    },
    body: JSON.stringify({
      model: options.model,
      messages: request.messages,
      response_format: responseFormat,
      temperature: 0.1,
      ...(options.reasoningEffort ? { reasoning_effort: options.reasoningEffort } : {}),
    }),
    signal,
  });
}

/**
 * HTTP statuses that indicate a transient upstream failure worth retrying.
 * A rolling litellm restart surfaces as a 502/503/504 from the Service while
 * a pod is terminating; a 500 is a generic backend hiccup. 4xx (including the
 * `400 response_format` class) is a real client error and must NOT be retried.
 */
const RETRYABLE_STATUS = new Set([500, 502, 503, 504]);

/** Bounded retry cap: 3 total attempts (1 initial + 2 retries). */
const MAX_ATTEMPTS = 3;

/** Base delay for exponential backoff: 500ms, 1000ms between attempts. */
const BASE_BACKOFF_MS = 500;

/**
 * True when a rejected fetch is a transient transport failure worth retrying.
 *
 * undici surfaces a dropped socket as `TypeError: fetch failed` with a
 * `cause` carrying the underlying code (`UND_ERR_SOCKET`, `ECONNRESET`,
 * `ECONNREFUSED`, `EPIPE`). A rolling litellm restart that terminates the pod
 * mid-stream is exactly this shape. Timeouts (`AbortError`) and other errors
 * are NOT transient — retrying them would just burn time.
 */
function isTransientFetchError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (err.name === "AbortError") return false;

  const cause = (err as { cause?: unknown }).cause;
  const causeCode =
    cause instanceof Error ? ((cause as { code?: string }).code ?? "") : "";
  const causeName = cause instanceof Error ? cause.name : "";
  const causeMessage = cause instanceof Error ? cause.message : "";

  const codes = [causeCode, causeName, err.message, causeMessage].join(" ");
  return (
    /UND_ERR_SOCKET|ECONNRESET|ECONNREFUSED|EPIPE/i.test(codes) ||
    (err.name === "TypeError" && /fetch failed/i.test(err.message))
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * The transport facts one logical call accumulates for the inference ledger
 * (#1790): every HTTP request it issued (retries and the schema fallback
 * included) and whether the json_schema → json_object downgrade fired.
 */
export interface AttemptTally {
  transportAttempts: number;
  schemaDowngraded: boolean;
}

/**
 * One logical attempt: prefer schema-constrained decoding, and if the backend
 * rejects `json_schema` (400) fall back to plain JSON mode. The fallback is a
 * deliberate downgrade, not a retry — a 400 from the fallback is a real error.
 */
async function attemptChatCompletion(
  url: string,
  options: CallLlmOptions,
  request: BuiltRequest,
  signal: AbortSignal,
  tally: AttemptTally,
): Promise<Response> {
  if (options.responseFormat === false) {
    tally.transportAttempts += 1;
    return postChatCompletion(url, options, request, undefined, signal);
  }
  tally.transportAttempts += 1;
  let response = await postChatCompletion(url, options, request, request.responseFormat, signal);
  if (response.status === 400) {
    tally.transportAttempts += 1;
    tally.schemaDowngraded = true;
    response = await postChatCompletion(url, options, request, { type: "json_object" }, signal);
  }
  return response;
}

/**
 * Issue the chat-completion attempt with a bounded retry on transient
 * failures only.
 *
 * Retries when the fetch rejects with a transient transport error (socket
 * drop / connection reset) or resolves with a retryable 5xx, up to
 * `MAX_ATTEMPTS` with short exponential backoff. Since litellm is a
 * 3-replica Service, a retried request re-resolves to a healthy pod. A
 * non-retryable 4xx (e.g. `400 response_format`) is returned immediately so
 * the caller's existing error handling runs.
 */
async function callWithRetry(
  url: string,
  options: CallLlmOptions,
  request: BuiltRequest,
  signal: AbortSignal,
  tally: AttemptTally,
): Promise<Response> {
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    let response: Response;
    try {
      response = await attemptChatCompletion(url, options, request, signal, tally);
    } catch (err) {
      // Transport-level failure (socket drop, connection reset, ...).
      if (!isTransientFetchError(err) || attempt === MAX_ATTEMPTS) throw err;
      await sleep(BASE_BACKOFF_MS * 2 ** (attempt - 1));
      continue;
    }
    if (response.ok || !RETRYABLE_STATUS.has(response.status) || attempt === MAX_ATTEMPTS) {
      return response;
    }
    // Retryable 5xx — release the body so the socket can be reused, then back off.
    await response.body?.cancel().catch(() => {});
    await sleep(BASE_BACKOFF_MS * 2 ** (attempt - 1));
  }
  // Unreachable: the loop always returns or throws.
  throw new Error("callWithRetry: unreachable");
}

/**
 * Returns the model's parsed JSON, unvalidated. The caller validates it as a
 * GroomingPlan against the same evidence catalog.
 */
export async function callGroomerLLM(options: CallLlmOptions): Promise<unknown> {
  const url = `${options.baseUrl}/chat/completions`;
  // The request is assembled and measured once, before any network call: a
  // request that does not fit its stage's declared window is refused here,
  // not sent and clipped.
  const request = buildRequest(options);
  assertRequestFitsWindow(options.stageWindow, options, request);

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), options.timeoutMs);

  // Inference-ledger attribution (#1790): one record per logical call,
  // reported from the finally so a failure, timeout or parse error still
  // carries its attempts, usage and outcome. Pessimistic default: the call
  // counts as failed until a usable completion proves otherwise.
  const startedAt = Date.now();
  const tally: AttemptTally = { transportAttempts: 0, schemaDowngraded: false };
  let outcome: GroomerInferenceOutcome = "failed";
  let reportedModel: string | null = null;
  let usage: GroomerInferenceTokens | null = null;

  try {
    // Prefer schema-constrained decoding. Fall back to plain JSON mode if the
    // backend rejects json_schema (400), so grooming never breaks on a serving
    // stack that doesn't support it; validateGroomingPlan checks content either way.
    // The call is wrapped in a bounded retry so a transient transport failure
    // (socket drop / connection reset) or a retryable 5xx from a rolling
    // litellm restart re-issues to a healthy replica instead of losing the run.
    const response = await callWithRetry(url, options, request, controller.signal, tally);

    if (!response.ok) {
      const text = await response.text();
      // This provider error body is foreign text into the run's errorMessage
      // columns; sanitize it here at the source (the strip tier per #1157; the
      // columns are unbounded text, so no length cap). Postgres rejects NUL
      // and repo policy strips the other C0 controls (keeping \n/\t).
      throw new Error(`LLM API error ${response.status}: ${sanitizeModelText(text)}`);
    }

    const data = await response.json();
    reportedModel = extractReportedModel(data);
    usage = extractInferenceUsage(data);
    const content = data.choices?.[0]?.message?.content;
    if (!content || typeof content !== "string") {
      // A 2xx with nothing usable behind it: the model returned no answer
      // (empty or filtered content).
      outcome = "refused";
      throw new Error("Unexpected LLM response format: no message content");
    }

    const trimmed = trimJsonFences(content);
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      outcome = "parse_failed";
      throw new GroomerOutputParseError(trimmed);
    }
    outcome = "ok";

    return parsed;
  } catch (err) {
    // Attribute timeouts to the model so aborts can be correlated with pool
    // members. The raw AbortError message is "This operation was aborted" and
    // carries no model info; without this wrapper, every timeout looks the
    // same in the GroomingRun.errorMessage column.
    if (err instanceof Error && err.name === "AbortError") {
      outcome = "timeout";
      throw new Error(
        `Groomer LLM call to model '${options.model}' aborted after ${options.timeoutMs}ms timeout`,
      );
    }
    throw err;
  } finally {
    clearTimeout(timeoutId);
    reportInferenceCall(options.report, {
      stage: options.stage ?? "planning",
      requestedModel: options.model,
      reportedModel,
      transportAttempts: tally.transportAttempts,
      schemaDowngraded: tally.schemaDowngraded,
      usage,
      elapsedMs: Date.now() - startedAt,
      outcome,
    });
  }
}

