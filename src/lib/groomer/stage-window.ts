/**
 * Per-stage context windows for the hosted groomer (dispatch#1789).
 *
 * The opt-in split gives the exploration and the plan stage their own models,
 * and a smaller model has a smaller context. The window is the capacity
 * boundary: a stage's COMPLETE request — system prompt, issue context,
 * findings, evidence catalog, response schema and the model's own output —
 * has to fit inside it, or the request is refused before it is sent.
 *
 * An undeclared window changes nothing: the stage keeps the legacy budgets
 * and no request is measured.
 */

/** Bytes per token. Deliberately conservative so a derived budget under-fills
 *  the window rather than overflowing it. */
export const BYTES_PER_TOKEN = 3.5;

/**
 * Cap on the findings block appended to the plan stage's request. The findings
 * ride in the same user turn as the issue context: the final grooming call
 * stays a single schema-constrained completion, and that grammar constraint is
 * what makes a small model's output reliable.
 */
export const MAX_FINDINGS_BYTES = 4096;

/** Share of the plan stage's window the issue context may occupy. */
export const PLAN_CONTEXT_SHARE = 0.35;
/** Share of the plan stage's window the exploration findings may occupy. */
export const PLAN_FINDINGS_SHARE = 0.15;
/** Share of the exploration stage's window the issue context may occupy. */
export const EXPLORE_CONTEXT_SHARE = 0.25;

export interface StageWindow {
  /** The declared window in tokens; null when the stage declared none. */
  tokens: number | null;
  /** The whole window in bytes. */
  windowBytes: number;
  /** Bytes held back for the model's own output. */
  outputReserveBytes: number;
  /** The bytes a complete request may occupy. */
  maxRequestBytes: number;
  /** The bytes the stage's issue context may occupy. */
  maxContextBytes: number;
  /** The bytes the stage's findings block may occupy; null when it has none. */
  maxFindingsBytes: number | null;
  /** The env var that declared the window; null when undeclared. */
  declaredBy: string | null;
  source: "declared" | "undeclared";
}

/**
 * Resolve a stage's window from its declared token count.
 *
 * An undeclared window keeps the legacy budgets untouched: no request is
 * measured against it and nothing is capped. A declared window divides
 * itself: the issue context (and the findings block, where the stage has
 * one) get their share, and the rest is left for the system prompt, the
 * evidence catalog, the response schema and the model's own output. The
 * output reserve is a quarter of the window, never below 4 KiB, never above
 * 64 KiB and never more than half of it — a small window must still leave
 * room for an answer.
 */
export function resolveStageWindow(input: {
  tokens: number | null;
  declaredBy: string | null;
  legacyContextBytes: number;
  legacyFindingsBytes?: number;
  contextShare: number;
  findingsShare?: number;
}): StageWindow {
  if (input.tokens === null) {
    return {
      tokens: null,
      windowBytes: 0,
      outputReserveBytes: 0,
      maxRequestBytes: Number.POSITIVE_INFINITY,
      maxContextBytes: input.legacyContextBytes,
      maxFindingsBytes: input.legacyFindingsBytes ?? null,
      declaredBy: null,
      source: "undeclared",
    };
  }

  const windowBytes = Math.floor(input.tokens * BYTES_PER_TOKEN);
  const outputReserveBytes = Math.min(
    65_536,
    Math.max(4_096, Math.floor(windowBytes * 0.25)),
    Math.floor(windowBytes / 2),
  );
  return {
    tokens: input.tokens,
    windowBytes,
    outputReserveBytes,
    maxRequestBytes: windowBytes - outputReserveBytes,
    maxContextBytes: Math.min(input.legacyContextBytes, Math.floor(windowBytes * input.contextShare)),
    maxFindingsBytes:
      input.legacyFindingsBytes === undefined
        ? null
        : Math.min(input.legacyFindingsBytes, Math.floor(windowBytes * (input.findingsShare ?? 0))),
    declaredBy: input.declaredBy,
    source: "declared",
  };
}

/** How many bytes a request overshoots the window by (0 or less when it fits). */
export function stageWindowOverflowBytes(window: StageWindow, requestBytes: number): number {
  return requestBytes + window.outputReserveBytes - window.windowBytes;
}

/**
 * The refusal for a request that does not fit its stage's window. It names the
 * window that was declared and the two numbers that disagree, because the
 * operator can only fix it by sizing the inputs or the window.
 */
export function stageWindowOverflowError(window: StageWindow, requestBytes: number): Error {
  const shortfall = stageWindowOverflowBytes(window, requestBytes);
  return new Error(
    `${window.declaredBy ?? "the declared stage window"} cannot hold this request: ` +
      `${requestBytes} request bytes plus ${window.outputReserveBytes} reserved output bytes ` +
      `exceed the ${window.windowBytes} byte window by ${shortfall} bytes. ` +
      "Lower DISPATCH_GROOMER_MAX_CONTEXT_BYTES or the exploration budget, or raise the declared window.",
  );
}
