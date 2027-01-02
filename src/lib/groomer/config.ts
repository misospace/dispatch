import {
  parseContextTokens,
  parseExploreContextTokens,
  resolveExplorationBudget,
  type ExplorationBudget,
} from "./exploration-budget";
import { resolveGroomerMode, type GroomerMode } from "./observe";
import {
  EXPLORE_CONTEXT_SHARE,
  MAX_FINDINGS_BYTES,
  PLAN_CONTEXT_SHARE,
  PLAN_FINDINGS_SHARE,
  resolveStageWindow,
  type StageWindow,
} from "./stage-window";
import { parseBoundedTimeoutMs } from "../config-parsers";

export interface HostedGroomerConfig {
  enabled: boolean;
  /**
   * Legacy convenience view of the rollout mode (#1542): true whenever the
   * mode is not `auto`. Kept so existing dry-run consumers keep working;
   * `mode` is the source of truth.
   */
  dryRun: boolean;
  /** Off/observe/auto rollout mode (#1542); optional for legacy harness configs; getHostedGroomerConfig always populates it. */
  mode?: GroomerMode;
  llmBaseUrl: string | null;
  apiKey: string | null;
  model: string;
  /**
   * The model bound to the repository exploration stage (#1789). Resolved at
   * config load: `DISPATCH_GROOMER_EXPLORE_MODEL` when set, otherwise
   * `model`. The plan and repair stage always use `model`; this binding only
   * steers the exploration tool loop, and both stages share one OpenAI-compatible
   * base URL and key.
   */
  exploreModel: string;
  /**
   * The default reasoning effort for the model stages (#1972), sent as
   * `reasoning_effort` on the plan, repair and exploration requests. Null
   * (the default) omits the parameter, keeping today's request bytes.
   * Optional for legacy harness configs; getHostedGroomerConfig always
   * populates it.
   */
  reasoningEffort?: string | null;
  /**
   * The exploration stage's effort binding (#1972). Resolved at config load:
   * `DISPATCH_GROOMER_EXPLORE_REASONING_EFFORT` when set, otherwise
   * `reasoningEffort`. The plan and repair stages always use
   * `reasoningEffort`; this binding only steers the exploration loop.
   */
  exploreReasoningEffort?: string | null;
  responseFormat: boolean;
  timeoutMs: number;
  maxContextBytes: number;
  repoContextEnabled: boolean;
  maxContextFiles: number;
  maxSearches: number;
  maxFileBytes: number;
  commentCooldownHours: number;
  groomerToken: string | null;
  toolLoopEnabled: boolean;
  maxRounds: number;
  maxSearchResults: number;
  maxDirEntries: number;
  exploration: ExplorationBudget;
  /**
   * The plan stage's declared context window (#1789). Undeclared means the
   * legacy budgets apply and no request is measured against a window.
   */
  planWindow: StageWindow;
  /**
   * The exploration stage's declared context window (#1789). Undeclared means
   * the legacy budgets apply and no request is measured against a window.
   */
  exploreWindow: StageWindow;
  /** Optional for legacy harness configs; getHostedGroomerConfig always populates it. */
  trustedLogins?: string[];
  /** Optional for legacy harness configs; getHostedGroomerConfig always populates it. */
  externalReplyPolicy?: "pending" | "off";
  /**
   * Opt-in gateway model-limit discovery (#1987). Default off; when enabled,
   * a run may tighten stage budgets from `GET /models` metadata, never
   * loosening an operator-declared budget. Fail-soft: unavailable metadata
   * leaves the configured budgets untouched. Optional for legacy harness
   * configs; getHostedGroomerConfig always populates it.
   */
  modelLimitDiscovery?: { enabled: boolean; timeoutMs: number };
}

const parseBool = (value: string | undefined, defaultValue = false): boolean => {
  if (value === undefined) return defaultValue;
  if (!value) return false;
  return value.toLowerCase() === "true" || value === "1";
};

const parseIntEnv = (value: string | undefined, defaultValue: number, min = 1): number => {
  if (!value) return defaultValue;
  const parsed = parseInt(value, 10);
  return Number.isFinite(parsed) && parsed >= min ? parsed : defaultValue;
};

/**
 * Reasoning effort is an operator-declared value (#1972) with no canonical
 * vocabulary: backends differ on which levels they accept. An unset or
 * whitespace-only value means "omit the parameter" (null); anything else is
 * kept verbatim so an explicit value is never silently dropped or downgraded
 * — a level the backend does not support surfaces as the backend's own error.
 */
function parseReasoningEffort(value: string | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed || null;
}

function computeDefaultTimeoutMs(maxContextBytes: number): number {
  // Base 60s + 5s per KB of context budget, clamped to [60000, 300000].
  // Accommodates repo-context prompts that push local models past flat 60s.
  return Math.max(
    60_000,
    Math.min(300_000, 60_000 + Math.ceil(maxContextBytes / 1024) * 5_000),
  );
}

// The groomer timeout is the abort delay for every plan/repair and exploration
// request (AbortController + setTimeout). Node clamps a delay above 2^31 - 1 to
// 1ms, so an oversized value aborts every request at once; normalize into the
// integer range the #1902 helpers guard and fall back to the computed default
// when malformed (#1914).
function parseGroomerTimeoutMs(raw: string | undefined): number | null {
  if (!raw) return null;
  return parseBoundedTimeoutMs(Number(raw));
}

/**
 * #1741 security invariant: `fetch` rejects a URL with userinfo via a `TypeError`
 * that echoes the FULL URL, and the groomer persists thrown messages verbatim
 * into `GroomingRun`/`AgentRun`/`AuditLog` error columns — so a base URL
 * configured with `user:pass@` or `?token=` writes its own credentials into
 * durable storage on every failed run. Reject at config load, naming the var but
 * never the value. A query also cannot survive the request compose
 * (`${baseUrl}/chat/completions`), so rejecting one breaks nothing that works.
 * Scheme/host posture mirrors `getCourierAdmissionConfig` (#1690).
 */
function assertCredentialFreeBaseUrl(value: string): void {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error("DISPATCH_LLM_BASE_URL must be a valid http(s) URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("DISPATCH_LLM_BASE_URL must be an http(s) URL");
  }
  if (!parsed.hostname) {
    throw new Error("DISPATCH_LLM_BASE_URL must include a host");
  }
  if (parsed.username || parsed.password) {
    throw new Error("DISPATCH_LLM_BASE_URL must not contain userinfo credentials");
  }
  if (parsed.search) {
    throw new Error("DISPATCH_LLM_BASE_URL must not contain a query string");
  }
}

function parseTrustedLogins(value: string | undefined): string[] {
  return (value ?? "")
    .split(/[\s,]+/)
    .map((login) => login.trim().toLowerCase())
    .filter(Boolean);
}

let warnedExternalReplyPolicy: string | null = null;
let warnedGroomerMode: string | null = null;

function parseExternalReplyPolicy(value: string | undefined): "pending" | "off" {
  const normalized = value?.trim().toLowerCase();
  if (!normalized || normalized === "pending") return "pending";
  if (normalized === "off") return "off";
  if (warnedExternalReplyPolicy !== normalized) {
    warnedExternalReplyPolicy = normalized;
    console.warn(
      `[hosted-groomer] unrecognised DISPATCH_GROOMER_EXTERNAL_REPLIES="${normalized}"; expected pending or off. Using pending.`,
    );
  }
  return "pending";
}

export function getHostedGroomerConfig(): HostedGroomerConfig {
  const enabled = parseBool(process.env.DISPATCH_HOSTED_GROOMER_ENABLED);
  const trustedLogins = parseTrustedLogins(process.env.DISPATCH_GROOMER_TRUSTED_LOGINS);
  const externalReplyPolicy = parseExternalReplyPolicy(process.env.DISPATCH_GROOMER_EXTERNAL_REPLIES);

  if (!enabled) {
    return {
      enabled: false,
      mode: "off",
      dryRun: true,
      llmBaseUrl: null,
      apiKey: null,
      responseFormat: true,
      model: "gpt-4o-mini",
      exploreModel: "gpt-4o-mini",
      reasoningEffort: null,
      exploreReasoningEffort: null,
      timeoutMs: 60000,
      maxContextBytes: 8192,
      repoContextEnabled: false,
      toolLoopEnabled: false,
      maxRounds: 0,
      maxSearchResults: 0,
      maxDirEntries: 0,
      exploration: { maxTotalBytes: 0, maxFileBytes: 0, timeoutMs: 0, source: "small", overrides: [], windowTokens: null },
      planWindow: resolveStageWindow({
        tokens: null,
        declaredBy: null,
        legacyContextBytes: 8192,
        legacyFindingsBytes: MAX_FINDINGS_BYTES,
        contextShare: PLAN_CONTEXT_SHARE,
        findingsShare: PLAN_FINDINGS_SHARE,
      }),
      exploreWindow: resolveStageWindow({
        tokens: null,
        declaredBy: null,
        legacyContextBytes: 8192,
        contextShare: EXPLORE_CONTEXT_SHARE,
      }),
      maxContextFiles: 5,
      maxSearches: 3,
      maxFileBytes: 4096,
      commentCooldownHours: 24,
      groomerToken: null,
      trustedLogins: [],
      externalReplyPolicy: "pending",
      modelLimitDiscovery: { enabled: false, timeoutMs: 5000 },
    };
  }

  const baseUrl = process.env.DISPATCH_LLM_BASE_URL?.trim() || null;
  const apiKey = process.env.DISPATCH_LLM_API_KEY?.trim() || null;
  const model = process.env.DISPATCH_GROOMER_MODEL?.trim() || "";
  // #1789: optional exploration-stage model binding. Unset or empty means
  // "no override" and the exploration stage uses `model`; the plan/repair
  // stage always uses `model`.
  const exploreModel = process.env.DISPATCH_GROOMER_EXPLORE_MODEL?.trim() || "";
  // #1972: optional per-stage reasoning effort. The default serves the plan,
  // repair and exploration requests; the exploration override only steers the
  // exploration loop and falls back to the default when unset.
  const reasoningEffort = parseReasoningEffort(process.env.DISPATCH_GROOMER_REASONING_EFFORT);
  const exploreReasoningEffort =
    parseReasoningEffort(process.env.DISPATCH_GROOMER_EXPLORE_REASONING_EFFORT) ?? reasoningEffort;

  if (!baseUrl) {
    throw new Error("DISPATCH_HOSTED_GROOMER_ENABLED requires DISPATCH_LLM_BASE_URL");
  }
  assertCredentialFreeBaseUrl(baseUrl);
  if (!apiKey) {
    throw new Error("DISPATCH_HOSTED_GROOMER_ENABLED requires DISPATCH_LLM_API_KEY");
  }
  if (!model) {
    throw new Error("DISPATCH_HOSTED_GROOMER_ENABLED requires DISPATCH_GROOMER_MODEL");
  }

  // Rollout mode (#1542): an explicit DISPATCH_GROOMER_MODE wins; an unset
  // value maps from the legacy dry-run boolean. An unrecognized value falls
  // back to the same mapping with a one-time warning, so a typo can never
  // silently flip the groomer into write mode.
  const modeRaw = process.env.DISPATCH_GROOMER_MODE;
  const dryRunRaw = parseBool(process.env.DISPATCH_GROOMER_DRY_RUN, true);
  const mode = resolveGroomerMode(modeRaw, dryRunRaw);
  if (modeRaw && modeRaw.trim().toLowerCase() !== mode) {
    if (warnedGroomerMode !== modeRaw) {
      warnedGroomerMode = modeRaw;
      console.warn(
        `[hosted-groomer] unrecognised DISPATCH_GROOMER_MODE="${modeRaw}"; expected off, observe or auto. Using ${mode}.`,
      );
    }
  }

  const modelLimitDiscovery = {
    enabled: parseBool(process.env.DISPATCH_GROOMER_MODEL_LIMIT_DISCOVERY, false),
    timeoutMs: Math.min(
      parseBoundedTimeoutMs(Number(process.env.DISPATCH_GROOMER_MODEL_LIMIT_DISCOVERY_TIMEOUT_MS)) ?? 5000,
      30_000,
    ),
  };

  const config = {
    enabled: true,
    mode,
    dryRun: mode !== "auto",
    llmBaseUrl: baseUrl,
    apiKey,
    model,
    exploreModel: exploreModel || model,
    reasoningEffort,
    exploreReasoningEffort,
    responseFormat: parseBool(process.env.DISPATCH_LLM_RESPONSE_FORMAT, true),
    timeoutMs: 0, // computed below after maxContextBytes is resolved
    maxContextBytes: parseIntEnv(process.env.DISPATCH_GROOMER_MAX_CONTEXT_BYTES, 8192),
    repoContextEnabled: parseBool(process.env.DISPATCH_GROOMER_REPO_CONTEXT_ENABLED, false),
    maxContextFiles: parseIntEnv(process.env.DISPATCH_GROOMER_MAX_CONTEXT_FILES, 5),
    maxSearches: parseIntEnv(process.env.DISPATCH_GROOMER_MAX_SEARCHES, 3),
    maxFileBytes: parseIntEnv(process.env.DISPATCH_GROOMER_MAX_FILE_BYTES, 4096),
    commentCooldownHours: parseIntEnv(process.env.DISPATCH_GROOMER_COMMENT_COOLDOWN_HOURS, 24),
    groomerToken: process.env.DISPATCH_GROOMER_TOKEN?.trim() || null,
    toolLoopEnabled: parseBool(process.env.DISPATCH_GROOMER_TOOL_LOOP_ENABLED, true),
    maxRounds: parseIntEnv(
      process.env.DISPATCH_GROOMER_MAX_ROUNDS ?? process.env.DISPATCH_GROOMER_MAX_TOOL_CALLS,
      12,
    ),
    maxSearchResults: parseIntEnv(process.env.DISPATCH_GROOMER_MAX_SEARCH_RESULTS, 10),
    maxDirEntries: parseIntEnv(process.env.DISPATCH_GROOMER_MAX_DIR_ENTRIES, 60),
    exploration: resolveExplorationBudget(),
    trustedLogins,
    externalReplyPolicy,
  };

  // timeoutMs: normalized env override wins; malformed values fall back to the
  // scaled default instead of an oversized delay aborting every request (#1914).
  // maxContextBytes uses the same guarded parsing, so the derived default is never NaN.
  config.timeoutMs =
    parseGroomerTimeoutMs(process.env.DISPATCH_GROOMER_TIMEOUT_MS) ??
    computeDefaultTimeoutMs(config.maxContextBytes);

  // #1789: each stage's own declared window. The plan stage's declaration is
  // parsed leniently (legacy semantics: an unusable value leaves the window
  // undeclared), the exploration stage's strictly (a malformed value fails
  // the config load). An undeclared window keeps the legacy budgets.
  //
  // #1789 review: DISPATCH_GROOMER_MODEL_CONTEXT_TOKENS alone is the legacy
  // single-model knob — it derives the exploration budget and nothing else.
  // Declaring the plan window from it would resize the plan stage's context
  // and add a request preflight for operators who never opted into the stage
  // split. The plan window is declared only once the operator has explicitly
  // bound the exploration stage — its model or its own window.
  const stageBindingDeclared =
    Boolean(process.env.DISPATCH_GROOMER_EXPLORE_MODEL?.trim()) ||
    Boolean(process.env.DISPATCH_GROOMER_EXPLORE_MODEL_CONTEXT_TOKENS?.trim());
  const planWindow = resolveStageWindow({
    tokens: stageBindingDeclared
      ? parseContextTokens(process.env.DISPATCH_GROOMER_MODEL_CONTEXT_TOKENS)
      : null,
    declaredBy: "DISPATCH_GROOMER_MODEL_CONTEXT_TOKENS",
    legacyContextBytes: config.maxContextBytes,
    legacyFindingsBytes: MAX_FINDINGS_BYTES,
    contextShare: PLAN_CONTEXT_SHARE,
    findingsShare: PLAN_FINDINGS_SHARE,
  });
  const exploreWindow = resolveStageWindow({
    tokens: parseExploreContextTokens(process.env.DISPATCH_GROOMER_EXPLORE_MODEL_CONTEXT_TOKENS),
    declaredBy: "DISPATCH_GROOMER_EXPLORE_MODEL_CONTEXT_TOKENS",
    legacyContextBytes: config.maxContextBytes,
    contextShare: EXPLORE_CONTEXT_SHARE,
  });

  // #1789 review: binding a different exploration model without declaring
  // its window would leave the exploration stage on the plan model's
  // derived budget with unmeasured rounds — the oversized-cap inheritance
  // for a smaller override that #1789 exists to avoid. Fail closed and
  // name the variables.
  // #1998: discovery can supply the exploration window at run time, so the
  // throw is deferred to the run guard when discovery is enabled.
  if (!modelLimitDiscovery.enabled && config.exploreModel !== config.model && exploreWindow.tokens === null) {
    throw new Error(
      "DISPATCH_GROOMER_EXPLORE_MODEL binds a different model than DISPATCH_GROOMER_MODEL: " +
        "set DISPATCH_GROOMER_EXPLORE_MODEL_CONTEXT_TOKENS to the exploration model's real " +
        "context window so the exploration stage is sized for its own model, or bind the same model.",
    );
  }

  return { ...config, planWindow, exploreWindow, modelLimitDiscovery };
}
