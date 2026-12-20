/**
 * Budget for the groomer's repository exploration loop.
 *
 * Exploration used to borrow `maxContextBytes` and `timeoutMs` from the single
 * grooming call. Those were sized for one pre-computed context and one request,
 * not for a multi-turn tool loop, so the loop routinely exhausted its budget
 * partway through an investigation and stopped early.
 *
 * Ways to size it, most specific first:
 *   1. the individual env overrides,
 *   2. `DISPATCH_GROOMER_EXPLORE_MODEL_CONTEXT_TOKENS` — the exploration
 *      stage's own model window (#1789), which wins over the plan model's so
 *      a smaller exploration model never inherits an oversized budget,
 *   3. `DISPATCH_GROOMER_MODEL_CONTEXT_TOKENS` — derive from the model's real
 *      context window, which is the honest answer for a self-hosted model whose
 *      window does not match what a named mode assumes,
 *   4. `DISPATCH_GROOMER_CONTEXT_MODE` — small | medium | large.
 *
 * With a declared exploration window the derived budget is the ceiling of the
 * tool output, so an explicit `DISPATCH_GROOMER_EXPLORE_MAX_BYTES` above it is
 * a contradiction and is refused rather than silently winning.
 *
 * The recorded provenance answers two separate questions about a run: where
 * the total byte budget came from (`source`) and which knobs the operator set
 * (`overrides`). A per-file or timeout override does not move the total
 * budget, so it never rewrites `source` — a run whose budget came from the
 * model's window says so even when the operator also pinned the per-file cap
 * (#1847).
 *
 * Each recorded override carries the value the operator set and the value the
 * loop ran under. A per-file cap above the total byte budget is clamped down,
 * and the record shows that clamp instead of a pin the loop never had.
 */

import { BYTES_PER_TOKEN } from "./stage-window";

export type ContextMode = "small" | "medium" | "large";

/** Which sizing path produced the total byte budget. */
export type ExplorationBudgetSource = "env" | "explore-derived" | "derived" | ContextMode;

/** The operator-set variables that override parts of the exploration budget. */
export type ExplorationBudgetOverrideName =
  | "DISPATCH_GROOMER_EXPLORE_MAX_BYTES"
  | "DISPATCH_GROOMER_EXPLORE_MAX_FILE_BYTES"
  | "DISPATCH_GROOMER_EXPLORE_TIMEOUT_MS";

/** One operator-set variable, with the value the loop ran under. */
export interface ExplorationBudgetOverride {
  /** The variable the operator set. */
  name: ExplorationBudgetOverrideName;
  /** The value the operator set, in the unit the variable's name implies. */
  requested: number;
  /** The value the loop ran under; below `requested` when it was clamped. */
  effective: number;
}

/** The limits the exploration loop runs under, however they were sized. */
export interface ExplorationBudgetLimits {
  /** Bytes of tool output the loop may accumulate across all turns. */
  maxTotalBytes: number;
  /** Bytes of any single file handed back to the model. */
  maxFileBytes: number;
  /** Wall-clock cap on the whole loop. */
  timeoutMs: number;
}

export interface ExplorationBudget extends ExplorationBudgetLimits {
  /** Which sizing path produced the total byte budget. */
  source: ExplorationBudgetSource;
  /** The operator-set variables that were applied, with the values the loop
   *  ran under; empty when none. */
  overrides: ExplorationBudgetOverride[];
  /** The exploration stage's declared window in tokens; null when it declared none. */
  windowTokens: number | null;
}

/** Share of the window exploration may occupy. The rest is the system prompt,
 *  the issue context, the findings block and the model's own output. */
const WINDOW_SHARE = 0.35;

const LARGE_PRESET_BYTES = 98_304;

// Exploration timeout cap: it is a setTimeout abort delay (explore.ts), and Node
// clamps a delay above 2^31 - 1 down to 1ms (#1902 range, #1914).
const EXPLORE_TIMEOUT_MAX_MS = 2_147_483_647;

const MODES: Record<ContextMode, ExplorationBudgetLimits> = {
  small: { maxTotalBytes: 8_192, maxFileBytes: 4_096, timeoutMs: 90_000 },
  medium: { maxTotalBytes: 24_576, maxFileBytes: 8_192, timeoutMs: 150_000 },
  large: {
    maxTotalBytes: LARGE_PRESET_BYTES,
    maxFileBytes: 24_576,
    timeoutMs: 300_000,
  },
};

export const DEFAULT_CONTEXT_MODE: ContextMode = "medium";

function parseMode(raw: string | undefined): ContextMode | null {
  const v = (raw ?? "").trim().toLowerCase();
  return v === "small" || v === "medium" || v === "large" ? v : null;
}

function parseIntEnv(raw: string | undefined, min = 1): number | null {
  if (!raw) return null;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n >= min ? n : null;
}

/**
 * The legacy plan model's context window, parsed leniently: a value that is
 * not a usable token count leaves the window undeclared instead of failing
 * the configuration, so today's deployments keep working unchanged.
 */
export function parseContextTokens(raw: string | undefined): number | null {
  return parseIntEnv(raw, 1024);
}

/**
 * The exploration stage's own model window (#1789). Unset or empty means
 * "no override" and falls through to the legacy vars; an explicitly set but
 * malformed value is bad configuration, and sizing the loop for the wrong
 * window silently is not acceptable, so it fails at config load naming the
 * var (the legacy `DISPATCH_GROOMER_MODEL_CONTEXT_TOKENS` keeps its lenient
 * parse: legacy configurations must reproduce today's semantics).
 */
export function parseExploreContextTokens(raw: string | undefined): number | null {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return null;
  if (!/^[0-9]+$/.test(trimmed)) {
    throw new Error("DISPATCH_GROOMER_EXPLORE_MODEL_CONTEXT_TOKENS must be a whole number of tokens");
  }
  const n = Number(trimmed);
  if (!Number.isSafeInteger(n) || n < 1) {
    throw new Error("DISPATCH_GROOMER_EXPLORE_MODEL_CONTEXT_TOKENS must be a whole number of tokens");
  }
  return n;
}

/**
 * Derive a budget from the model's context window, reserving the rest of the
 * window for everything exploration does not own.
 *
 * The window is the capacity boundary: exploration gets `WINDOW_SHARE` of the
 * declared tokens, converted to bytes at the conservative `BYTES_PER_TOKEN`
 * rate. The allowance is that share and never more. A window too small to
 * cover the share therefore gets a smaller share, so a small model fails
 * safely before exploration can overflow the provider context
 * (dispatch#1558). There is no universal byte ceiling on top either — a
 * larger declared window simply permits more exploration. Runaway work is
 * bounded instead by the derived timeout and by
 * `DISPATCH_GROOMER_MAX_ROUNDS`.
 */
export function deriveFromContextTokens(tokens: number): ExplorationBudgetLimits {
  // The window's own byte capacity, and the slice of it exploration owns.
  const windowBytes = Math.floor(tokens * BYTES_PER_TOKEN);
  const shareBytes = Math.floor(tokens * WINDOW_SHARE * BYTES_PER_TOKEN);
  // Never more than the reserved share, and never more than the window itself.
  const maxTotalBytes = Math.min(shareBytes, windowBytes);
  return {
    maxTotalBytes,
    // A quarter of the budget, so no single file can consume the whole thing
    // and leave nothing for the searches that found it. At least 2 KB, and
    // never more than the total budget: a window whose share is under 2 KB
    // gives one file the whole allowance.
    maxFileBytes: Math.min(maxTotalBytes, Math.max(2_048, Math.floor(maxTotalBytes / 4))),
    // 60s of headroom plus 5s per KB, matching the grooming call's own curve.
    timeoutMs: Math.max(60_000, Math.min(300_000, 60_000 + Math.ceil(maxTotalBytes / 1024) * 5_000)),
  };
}

export function resolveExplorationBudget(
  env: Record<string, string | undefined> = process.env,
): ExplorationBudget {
  const mode = parseMode(env.DISPATCH_GROOMER_CONTEXT_MODE) ?? DEFAULT_CONTEXT_MODE;
  // #1789: the exploration stage's own window wins over the plan model's, so
  // a smaller exploration model derives a smaller budget instead of
  // inheriting the plan model's oversized cap.
  const exploreTokens = parseExploreContextTokens(env.DISPATCH_GROOMER_EXPLORE_MODEL_CONTEXT_TOKENS);
  const contextTokens = exploreTokens ?? parseContextTokens(env.DISPATCH_GROOMER_MODEL_CONTEXT_TOKENS);

  const base = contextTokens ? deriveFromContextTokens(contextTokens) : MODES[mode];
  const derivedSource: ExplorationBudgetSource = exploreTokens
    ? "explore-derived"
    : contextTokens
      ? "derived"
      : mode;

  const totalOverride = parseIntEnv(env.DISPATCH_GROOMER_EXPLORE_MAX_BYTES, 1024);
  const fileOverride = parseIntEnv(env.DISPATCH_GROOMER_EXPLORE_MAX_FILE_BYTES, 512);
  // #1914: the timeout is the exploration loop's abort delay (setTimeout in
  // explore.ts); Node clamps a delay above 2^31 - 1 down to 1ms. parseIntEnv
  // rejects values below 1000 (the preset then applies) and integer-normalizes;
  // the cap lives here so the record still shows what the operator asked for.
  const requestedTimeout = parseIntEnv(env.DISPATCH_GROOMER_EXPLORE_TIMEOUT_MS, 1_000);
  const timeoutOverride =
    requestedTimeout === null ? null : Math.min(requestedTimeout, EXPLORE_TIMEOUT_MAX_MS);

  // #1789: with a declared exploration window the derived budget is the
  // ceiling of the tool output. An explicit byte budget above it contradicts
  // the window the operator declared, and picking either one silently would
  // size the loop for a context the model does not have — so it is refused.
  if (exploreTokens !== null && totalOverride !== null && totalOverride > base.maxTotalBytes) {
    throw new Error(
      `DISPATCH_GROOMER_EXPLORE_MAX_BYTES (${totalOverride} bytes) contradicts ` +
        `DISPATCH_GROOMER_EXPLORE_MODEL_CONTEXT_TOKENS (${exploreTokens} tokens, ` +
        `${base.maxTotalBytes} exploration bytes): lower the byte budget or raise the declared window.`,
    );
  }

  const maxTotalBytes = totalOverride ?? base.maxTotalBytes;
  // Never let a single file exceed the whole budget, however it was set.
  const maxFileBytes = Math.min(fileOverride ?? base.maxFileBytes, maxTotalBytes);

  // #1847: the operator's overrides are recorded by name and by the value the
  // loop ran under, so the run row shows what was pinned even when the total
  // budget was derived — and shows a clamped per-file cap for the cap that
  // was actually in force, not the one that was asked for.
  const overrides: ExplorationBudgetOverride[] = [];
  if (totalOverride !== null) {
    overrides.push({
      name: "DISPATCH_GROOMER_EXPLORE_MAX_BYTES",
      requested: totalOverride,
      effective: maxTotalBytes,
    });
  }
  if (fileOverride !== null) {
    overrides.push({
      name: "DISPATCH_GROOMER_EXPLORE_MAX_FILE_BYTES",
      requested: fileOverride,
      effective: maxFileBytes,
    });
  }
  if (requestedTimeout !== null) {
    overrides.push({
      name: "DISPATCH_GROOMER_EXPLORE_TIMEOUT_MS",
      requested: requestedTimeout,
      effective: timeoutOverride ?? requestedTimeout,
    });
  }

  return {
    maxTotalBytes,
    maxFileBytes,
    timeoutMs: timeoutOverride ?? base.timeoutMs,
    // Where the total byte budget came from (#1847): the operator's explicit
    // byte budget, or the path that derived it. A per-file or timeout
    // override moves neither the total nor its provenance — the applied
    // overrides are recorded beside it.
    source: totalOverride !== null ? "env" : derivedSource,
    overrides,
    windowTokens: exploreTokens,
  };
}
