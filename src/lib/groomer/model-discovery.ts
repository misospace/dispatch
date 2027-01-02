import { deriveFromContextTokens, type ExplorationBudget } from "./exploration-budget";
import {
  EXPLORE_CONTEXT_SHARE,
  MAX_FINDINGS_BYTES,
  PLAN_CONTEXT_SHARE,
  PLAN_FINDINGS_SHARE,
  resolveStageWindow,
  type StageWindow,
} from "./stage-window";
import type { HostedGroomerConfig } from "./config";

export interface DiscoveredModelLimits {
  inputTokens: number | null;
  totalTokens: number | null;
  effectiveTokens: number;
}

const INPUT_FIELDS = ["max_input_tokens", "max_prompt_tokens", "input_token_limit"] as const;
const TOTAL_FIELDS = ["max_model_len", "context_window", "max_context_length", "context_length"] as const;

function validLimit(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 ? value : null;
}

function minValid(row: Record<string, unknown>, fields: readonly string[]): number | null {
  let result: number | null = null;
  for (const field of fields) {
    const parsed = validLimit(row[field]);
    if (parsed !== null) result = result === null ? parsed : Math.min(result, parsed);
  }
  return result;
}

export function parseModelLimitsPayload(payload: unknown): Map<string, DiscoveredModelLimits> {
  const rows: unknown[] =
    Array.isArray(payload)
      ? payload
      : payload && typeof payload === "object" && Array.isArray((payload as { data?: unknown }).data)
        ? ((payload as { data: unknown[] }).data)
        : [];
  const merged = new Map<string, { inputTokens: number | null; totalTokens: number | null }>();
  for (const row of rows) {
    if (!row || typeof row !== "object" || Array.isArray(row)) continue;
    const record = row as Record<string, unknown>;
    if (typeof record.id !== "string") continue;
    const inputTokens = minValid(record, INPUT_FIELDS);
    const totalTokens = minValid(record, TOTAL_FIELDS);
    if (inputTokens === null && totalTokens === null) continue;
    const existing = merged.get(record.id);
    merged.set(record.id, {
      inputTokens:
        existing?.inputTokens === null || existing?.inputTokens === undefined
          ? inputTokens
          : inputTokens === null
            ? existing.inputTokens
            : Math.min(existing.inputTokens, inputTokens),
      totalTokens:
        existing?.totalTokens === null || existing?.totalTokens === undefined
          ? totalTokens
          : totalTokens === null
            ? existing.totalTokens
            : Math.min(existing.totalTokens, totalTokens),
    });
  }
  const result = new Map<string, DiscoveredModelLimits>();
  for (const [id, limits] of merged) {
    const present = [limits.inputTokens, limits.totalTokens].filter((v): v is number => v !== null);
    if (present.length === 0) continue;
    result.set(id, { ...limits, effectiveTokens: Math.min(...present) });
  }
  return result;
}

function modelsUrlLabel(baseUrl: string): string {
  try {
    const url = new URL(`${baseUrl.replace(/\/+$/, "")}/models`);
    return `${url.host}${url.pathname}`;
  } catch {
    return "/models";
  }
}

export async function discoverModelLimits(input: {
  baseUrl: string;
  apiKey: string;
  timeoutMs: number;
  models: string[];
}): Promise<Map<string, DiscoveredModelLimits>> {
  const timeoutMs = Number.isFinite(input.timeoutMs) && input.timeoutMs > 0 ? Math.floor(input.timeoutMs) : 5000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const label = modelsUrlLabel(input.baseUrl);
  try {
    const response = await fetch(`${input.baseUrl.replace(/\/+$/, "")}/models`, {
      method: "GET",
      headers: { Authorization: `Bearer ${input.apiKey}` },
      signal: controller.signal,
      redirect: "manual",
    });
    if (response.ok === false || (typeof response.status === "number" && (response.status < 200 || response.status >= 300))) {
      console.warn(`[groomer] model limit discovery failed for ${label}: status ${response.status}`);
      return new Map();
    }
    let payload: unknown;
    try {
      payload = await response.json();
    } catch (error) {
      console.warn(
        `[groomer] model limit discovery failed for ${label}: ${error instanceof Error ? error.name : "Error"}`,
      );
      return new Map();
    }
    const parsed = parseModelLimitsPayload(payload);
    const wanted = new Set(input.models);
    if (wanted.size === 0) return new Map();
    for (const id of [...parsed.keys()]) {
      if (!wanted.has(id)) parsed.delete(id);
    }
    return parsed;
  } catch (error) {
    console.warn(
      `[groomer] model limit discovery failed for ${label}: ${error instanceof Error ? error.name : "Error"}`,
    );
    return new Map();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * #1998: a split stage with discovery on and no declared or discovered window
 * would run the exploration loop on the plan model's derived budget with
 * unmeasured rounds, so the run defers instead of inheriting that budget.
 */
export function explorationWindowUnresolved(config: HostedGroomerConfig): boolean {
  return (
    config.modelLimitDiscovery?.enabled === true &&
    config.exploreModel !== config.model &&
    config.exploreWindow.tokens === null
  );
}

/** Symmetric to explorationWindowUnresolved: a split planning stage with no declared or discovered window. */
export function planningWindowUnresolved(config: HostedGroomerConfig): boolean {
  return (
    config.modelLimitDiscovery?.enabled === true &&
    config.exploreModel !== config.model &&
    config.planWindow.tokens === null
  );
}

function tightenedWindow(
  current: StageWindow,
  discovered: number,
  rebuild: (tokens: number, declaredBy: string | null) => StageWindow,
): StageWindow {
  if (current.tokens !== null && discovered >= current.tokens) return current;
  const tokens = current.tokens === null ? discovered : Math.min(current.tokens, discovered);
  if (tokens === current.tokens) return current;
  return rebuild(tokens, current.tokens === null ? "DISPATCH_GROOMER_MODEL_LIMIT_DISCOVERY" : current.declaredBy);
}

export function applyDiscoveredModelLimits(
  config: HostedGroomerConfig,
  discovered: Map<string, DiscoveredModelLimits> | ReadonlyMap<string, DiscoveredModelLimits>,
): HostedGroomerConfig {
  if (!config.modelLimitDiscovery?.enabled) return config;
  const plan = discovered.get(config.model);
  const explore = discovered.get(config.exploreModel);
  if (!plan && !explore) return config;

  const planWindow = plan
    ? tightenedWindow(config.planWindow, plan.effectiveTokens, (tokens, declaredBy) =>
        resolveStageWindow({
          tokens,
          declaredBy,
          legacyContextBytes: config.maxContextBytes,
          legacyFindingsBytes: MAX_FINDINGS_BYTES,
          contextShare: PLAN_CONTEXT_SHARE,
          findingsShare: PLAN_FINDINGS_SHARE,
        }),
      )
    : config.planWindow;
  const exploreWindow = explore
    ? tightenedWindow(config.exploreWindow, explore.effectiveTokens, (tokens, declaredBy) =>
        resolveStageWindow({
          tokens,
          declaredBy,
          legacyContextBytes: config.maxContextBytes,
          contextShare: EXPLORE_CONTEXT_SHARE,
        }),
      )
    : config.exploreWindow;

  let exploration = config.exploration;
  const declaredExploreWindows = [config.exploreWindow.tokens, config.exploration.windowTokens].filter(
    (tokens): tokens is number => tokens !== null,
  );
  const currentExploreWindowTokens = declaredExploreWindows.length > 0 ? Math.min(...declaredExploreWindows) : null;
  if (explore && (currentExploreWindowTokens === null || explore.effectiveTokens < currentExploreWindowTokens)) {
    const derived = deriveFromContextTokens(explore.effectiveTokens);
    const maxTotalBytes = Math.min(config.exploration.maxTotalBytes, derived.maxTotalBytes);
    const maxFileBytes = Math.min(config.exploration.maxFileBytes, derived.maxFileBytes, maxTotalBytes);
    const timeoutMs = Math.min(config.exploration.timeoutMs, derived.timeoutMs);
    // An undeclared (preset) budget that already sits below the discovered
    // limit keeps its provenance: only a limit that tightens something
    // rewrites windowTokens/source.
    if (
      currentExploreWindowTokens !== null ||
      maxTotalBytes !== config.exploration.maxTotalBytes ||
      maxFileBytes !== config.exploration.maxFileBytes ||
      timeoutMs !== config.exploration.timeoutMs
    ) {
      exploration = {
        ...config.exploration,
        maxTotalBytes,
        maxFileBytes,
        timeoutMs,
        windowTokens: explore.effectiveTokens,
        source: "discovered",
      } satisfies ExplorationBudget;
    }
  }

  return { ...config, planWindow, exploreWindow, exploration };
}
