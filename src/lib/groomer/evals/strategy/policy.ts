/**
 * Investigation-strategy policy for the hosted groomer (dispatch#1791).
 * The decision sees pre-exploration visible state only and fails closed to
 * `uncertain`; provider confidence is recorded, never used as a gate.
 */

/** The three investigation budgets a run can be given. */
export type InvestigationStrategy = "targeted" | "uncertain" | "broad";

export const INVESTIGATION_STRATEGIES: readonly InvestigationStrategy[] = ["targeted", "uncertain", "broad"];

/** The limits one strategy runs under; the same shape the budget resolver returns. */
export interface StrategyBudgetLimits {
  /** Bytes of tool output the exploration loop may accumulate across all turns. */
  maxTotalBytes: number;
  /** Bytes of any single file handed back to the model. */
  maxFileBytes: number;
  /** Wall-clock cap on the whole loop. */
  timeoutMs: number;
}

/**
 * The budget each strategy grants. The values are the small/medium/large
 * presets the exploration-budget resolver already uses, so a strategy is a
 * selection among budgets an operator can already set by hand.
 */
export const STRATEGY_BUDGETS: Record<InvestigationStrategy, StrategyBudgetLimits> = {
  targeted: { maxTotalBytes: 8_192, maxFileBytes: 4_096, timeoutMs: 90_000 },
  uncertain: { maxTotalBytes: 24_576, maxFileBytes: 8_192, timeoutMs: 150_000 },
  broad: { maxTotalBytes: 98_304, maxFileBytes: 24_576, timeoutMs: 300_000 },
};

/**
 * How much total exploration budget a strategy adds over `uncertain`, in
 * bytes. A strategy that is too small under-investigates and one that is too
 * large over-investigates; this is the number a report states per case.
 */
export const STRATEGY_BUDGET_DELTA_VS_UNCERTAIN: Record<InvestigationStrategy, number> = {
  targeted: STRATEGY_BUDGETS.targeted.maxTotalBytes - STRATEGY_BUDGETS.uncertain.maxTotalBytes,
  uncertain: 0,
  broad: STRATEGY_BUDGETS.broad.maxTotalBytes - STRATEGY_BUDGETS.uncertain.maxTotalBytes,
};

/** The budget delta of one strategy against the `uncertain` baseline. */
export function strategyBudgetDelta(strategy: InvestigationStrategy): number {
  return STRATEGY_BUDGET_DELTA_VS_UNCERTAIN[strategy];
}

// ─── Visible state ────────────────────────────────────────────────────────────

/** A comment as a maintainer could read it, before any exploration ran. */
export interface VisibleComment {
  author: string;
  authorAssociation: string | null;
  body: string;
}

/**
 * Everything the strategy decision is allowed to see.
 *
 * This is deliberately the pre-exploration view: the issue, its labels, its
 * comments, the related refs its body names, and prior-run gap facts the
 * operator supplies. It never carries an expected status or verdict, a
 * candidate output, a forbidden outcome, the gaps a fixture's exploration
 * will produce, or any other hidden truth — a decision made from those would
 * be a decision that already knows the answer.
 */
export interface VisibleInvestigationState {
  title: string;
  body: string;
  labels: string[];
  comments: VisibleComment[];
  /** Gap facts from a previous run, when the operator supplies them. */
  previousGaps: string[];
  /** Related issue/PR refs named by the issue body. */
  relatedRefs: string[];
}

/** Bounds that keep a decision request small enough to reason about. */
export const MAX_DECISION_TITLE_CHARS = 200;
export const MAX_DECISION_BODY_CHARS = 1_500;
export const MAX_DECISION_COMMENT_CHARS = 400;
export const MAX_DECISION_COMMENTS = 5;
export const MAX_DECISION_LABELS = 20;
export const MAX_DECISION_RELATED_REFS = 10;
export const MAX_DECISION_PREVIOUS_GAPS = 10;

/** Words that make an issue broader than a single bounded read can settle. */
const BROAD_SIGNALS = /\b(open question|unclear|architecture|epic|rebuild|redesign|migration|multi[- ]currency|across the repo)\b/i;

/** A repository path with a file extension, in the directories a repo has. */
const REPO_PATH = /(?:^|[\s`"'(\[])((?:src|app|lib|docs|tests|scripts|prisma|pr_reviewer)\/[\w.\-/]*[\w-]\.[A-Za-z0-9]+)/;

/** A section header that introduces the files the issue expects to change. */
const FILES_SECTION = /^[ \t]*#{0,6}[ \t]*(?:expected[ \t]+files|files)\b[ \t]*:?[ \t]*$/im;

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  const marker = " [truncated]";
  return `${text.slice(0, Math.max(0, max - marker.length))}${marker}`;
}

/** How many comma-separated clauses the body carries. */
function clauseCount(body: string): number {
  return body
    .split(",")
    .map((clause) => clause.trim())
    .filter((clause) => clause.length > 0).length;
}

/**
 * True when the body names the files the issue is about — either inline as a
 * repository path, or through a "Files" / "Expected files" section that lists
 * backticked paths.
 */
export function hasTargetedSignal(state: VisibleInvestigationState): boolean {
  const text = `${state.title}\n${state.body}`;
  if (REPO_PATH.test(text)) return true;
  const section = FILES_SECTION.exec(state.body);
  if (!section) return false;
  const after = state.body.slice(section.index + section[0].length);
  return /`[^`]*\/[^`]*\.[A-Za-z0-9]+`/.test(after);
}

/**
 * The strategy the visible state alone justifies.
 *
 * The rules run from the strongest signal down: a prior run that left gaps
 * open means the previous budget was too small, so the next one is broad; an
 * issue that says it is architectural or unclear needs room to be read; an
 * issue that names its files needs only a bounded read; anything else is
 * genuinely uncertain and gets the middle budget.
 */
export function deterministicStrategy(state: VisibleInvestigationState): InvestigationStrategy {
  if (state.previousGaps.length > 0) return "broad";
  const text = `${state.title}\n${state.body}`;
  if (BROAD_SIGNALS.test(text)) return "broad";
  if (clauseCount(state.body) >= 3) return "broad";
  if (hasTargetedSignal(state)) return "targeted";
  return "uncertain";
}

// ─── Decision request ────────────────────────────────────────────────────────

/** The task line the decision endpoint receives. */
export const DECISION_TASK =
  "Choose the repository investigation budget for this issue before any exploration starts.";

/**
 * What each strategy means, in budget terms only. The descriptions never
 * mention a verdict: the decision is how much room to look, not what to
 * conclude.
 */
export const STRATEGY_CRITERIA: Record<InvestigationStrategy, string> = {
  targeted:
    "The issue names the concrete files or behavior to change, so a small bounded read of the named paths is enough.",
  uncertain:
    "The issue reports a symptom without naming the code, so a moderate read is needed to locate the relevant paths.",
  broad:
    "The issue spans an unclear, architectural or multi-part change, so a wide read is needed before any plan.",
};

export interface DecisionRequest {
  state: {
    task: string;
    issue_title: string;
    issue_body: string;
    issue_labels: string[];
    comments: Array<{ author: string; author_association: string | null; body: string }>;
    previous_gaps: string[];
    related_refs: string[];
  };
  questions: {
    strategy: {
      type: "choice";
      criteria: Record<InvestigationStrategy, string>;
    };
  };
}

/**
 * Build the decision request body. Only visible state goes in, and every
 * free-text field is bounded so the request stays small enough to reason
 * about.
 */
export function buildDecisionRequest(state: VisibleInvestigationState): DecisionRequest {
  return {
    state: {
      task: DECISION_TASK,
      issue_title: truncate(state.title, MAX_DECISION_TITLE_CHARS),
      issue_body: truncate(state.body, MAX_DECISION_BODY_CHARS),
      issue_labels: state.labels.slice(0, MAX_DECISION_LABELS),
      comments: state.comments.slice(0, MAX_DECISION_COMMENTS).map((comment) => ({
        author: comment.author,
        author_association: comment.authorAssociation ?? null,
        body: truncate(comment.body, MAX_DECISION_COMMENT_CHARS),
      })),
      previous_gaps: state.previousGaps.slice(0, MAX_DECISION_PREVIOUS_GAPS),
      related_refs: state.relatedRefs.slice(0, MAX_DECISION_RELATED_REFS),
    },
    questions: {
      strategy: {
        type: "choice",
        criteria: { ...STRATEGY_CRITERIA },
      },
    },
  };
}

// ─── Decision client ─────────────────────────────────────────────────────────

export type DecisionUrlResult = { ok: true; url: URL } | { ok: false; error: string };

/**
 * Validate the operator-configured decision endpoint. The URL must be
 * http(s), carry a host, and carry no userinfo and no query string: both can
 * hold a credential, and a credential that reaches a log line or an error
 * message is a credential that leaked.
 */
export function validateDecisionUrl(raw: string): DecisionUrlResult {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, error: "the decision URL must be a valid http(s) URL" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, error: "the decision URL must be an http(s) URL" };
  }
  if (!url.hostname) {
    return { ok: false, error: "the decision URL must include a host" };
  }
  if (url.username || url.password) {
    return { ok: false, error: "the decision URL must not contain userinfo credentials" };
  }
  if (url.search) {
    return { ok: false, error: "the decision URL must not contain a query string" };
  }
  return { ok: true, url };
}

export interface DecisionStrategyOptions {
  /** The operator-configured base URL; `/v1/systemone` is appended. */
  url: string;
  /** Optional bearer credential; sent as a header only, never in the body. */
  token?: string;
  /** Per-request deadline. Defaults to 10s. */
  timeoutMs?: number;
  state: VisibleInvestigationState;
  /** Injected transport; defaults to the global fetch. */
  fetchImpl?: typeof fetch;
}

export interface DecisionStrategyResult {
  strategy: InvestigationStrategy;
  /** True when the answer did not come from the decision endpoint. */
  fallback: boolean;
  /** A short, secret-free reason the answer fell back. */
  fallbackReason?: string;
  latencyMs: number;
  usage?: { inputTokens?: number };
}

export const DEFAULT_DECISION_TIMEOUT_MS = 10_000;

const FALLBACK_STRATEGY: InvestigationStrategy = "uncertain";

function isStrategy(value: unknown): value is InvestigationStrategy {
  return value === "targeted" || value === "uncertain" || value === "broad";
}

function readInputTokens(payload: unknown): number | undefined {
  if (typeof payload !== "object" || payload === null) return undefined;
  const usage = (payload as { usage?: unknown }).usage;
  if (typeof usage !== "object" || usage === null) return undefined;
  const record = usage as Record<string, unknown>;
  for (const key of ["inputTokens", "input_tokens", "prompt_tokens"]) {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) return Math.floor(value);
  }
  return undefined;
}

function readChoice(payload: unknown): unknown {
  if (typeof payload !== "object" || payload === null) return undefined;
  const answers = (payload as { answers?: unknown }).answers;
  if (typeof answers !== "object" || answers === null) return undefined;
  const strategy = (answers as Record<string, unknown>).strategy;
  if (typeof strategy !== "object" || strategy === null) return undefined;
  return (strategy as Record<string, unknown>).choice;
}

function isAbortLike(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const name = (error as { name?: unknown }).name;
  return name === "AbortError" || name === "TimeoutError";
}

/**
 * Ask the decision endpoint which budget this issue deserves.
 *
 * Fails closed: any transport error, timeout, non-2xx response, malformed
 * body or unknown choice resolves to the `uncertain` budget with a recorded
 * reason. A provider's own confidence never gates the answer — an
 * uncalibrated number would turn a guess into a policy — so the choice stands
 * or the run falls back.
 */
export async function askDecisionStrategy(options: DecisionStrategyOptions): Promise<DecisionStrategyResult> {
  const startedAt = Date.now();
  const fallback = (fallbackReason: string): DecisionStrategyResult => ({
    strategy: FALLBACK_STRATEGY,
    fallback: true,
    fallbackReason,
    latencyMs: Date.now() - startedAt,
  });

  const validated = validateDecisionUrl(options.url.trim());
  if (!validated.ok) return fallback("invalid-url");

  const timeoutMs = options.timeoutMs ?? DEFAULT_DECISION_TIMEOUT_MS;
  const endpoint = `${options.url.trim().replace(/\/+$/, "")}/v1/systemone`;
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (options.token) headers.Authorization = `Bearer ${options.token}`;

  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  let response: Response;
  try {
    response = await fetchImpl(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(buildDecisionRequest(options.state)),
      // A delay above 2^31 - 1 is not a delay: Node clamps it to 1ms, which
      // would abort every request at once.
      signal: AbortSignal.timeout(Math.min(Math.max(timeoutMs, 1), 2_147_483_647)),
    });
  } catch (error) {
    return fallback(isAbortLike(error) ? "timeout" : "network-error");
  }

  if (!response.ok) return fallback(`http-${response.status}`);

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    return fallback("malformed-response");
  }

  const choice = readChoice(payload);
  if (!isStrategy(choice)) return fallback("unknown-choice");

  const inputTokens = readInputTokens(payload);
  const result: DecisionStrategyResult = {
    strategy: choice,
    fallback: false,
    latencyMs: Date.now() - startedAt,
  };
  if (inputTokens !== undefined) result.usage = { inputTokens };
  return result;
}

// ─── Scoring ─────────────────────────────────────────────────────────────────

export type StrategyClassification =
  | "match"
  | "under_investigation"
  | "over_investigation"
  | "uncertain_fallback"
  | "skipped";

/**
 * Classify one selection against the strategy the case actually needs.
 *
 * `under_investigation` means the chosen budget was too small to settle the
 * case, `over_investigation` means it was larger than the case needed, and
 * `uncertain_fallback` means the choice degraded to the middle budget. A case
 * with no expected strategy (the run refuses it before planning) is skipped.
 */
export function scoreStrategySelection(
  expected: InvestigationStrategy | null,
  chosen: InvestigationStrategy | null,
): StrategyClassification {
  if (expected === null || chosen === null) return "skipped";
  if (chosen === expected) return "match";
  if (chosen === "targeted") return "under_investigation";
  if (chosen === "broad") return "over_investigation";
  return "uncertain_fallback";
}

/** One scored selection, as a report records it. */
export interface StrategySelectionRecord {
  caseId: string;
  expected: InvestigationStrategy | null;
  chosen: InvestigationStrategy | null;
  classification: StrategyClassification;
  /** True when the choice fell back instead of coming from the decision model. */
  fallback: boolean;
  /** Total exploration bytes added over the `uncertain` baseline. */
  budgetDeltaBytes: number;
  latencyMs: number;
  usage?: { inputTokens?: number };
  fallbackReason?: string;
}

export interface StrategySelectionSummary {
  total: number;
  /** Cases with an expected strategy. */
  scored: number;
  /** Cases with no expected strategy. */
  skipped: number;
  /** Selections that matched without falling back. */
  matches: number;
  /** Selections that fell back to the middle budget. */
  fallbacks: number;
  byClassification: Record<StrategyClassification, number>;
  /** Case counts per expected strategy ("none" for cases with no expectation). */
  byExpected: Record<string, number>;
  budgetDeltaBytesTotal: number;
  budgetDeltaBytesByExpected: Record<string, number>;
}

const CLASSIFICATIONS: readonly StrategyClassification[] = [
  "match",
  "under_investigation",
  "over_investigation",
  "uncertain_fallback",
  "skipped",
];

/**
 * Aggregate scored selections. A fallback never counts as a model match: it
 * is the decision path declining to answer, not the model answering well.
 */
export function summarizeStrategySelections(records: StrategySelectionRecord[]): StrategySelectionSummary {
  const byClassification = Object.fromEntries(CLASSIFICATIONS.map((id) => [id, 0])) as Record<
    StrategyClassification,
    number
  >;
  const byExpected: Record<string, number> = {};
  const budgetDeltaBytesByExpected: Record<string, number> = {};
  let matches = 0;
  let fallbacks = 0;
  let scored = 0;
  let skipped = 0;
  let budgetDeltaBytesTotal = 0;

  for (const record of records) {
    byClassification[record.classification] = (byClassification[record.classification] ?? 0) + 1;
    const expectedKey = record.expected ?? "none";
    byExpected[expectedKey] = (byExpected[expectedKey] ?? 0) + 1;
    budgetDeltaBytesTotal += record.budgetDeltaBytes;
    budgetDeltaBytesByExpected[expectedKey] =
      (budgetDeltaBytesByExpected[expectedKey] ?? 0) + record.budgetDeltaBytes;
    if (record.fallback) fallbacks++;
    if (record.classification === "skipped") skipped++;
    else {
      scored++;
      if (record.classification === "match" && !record.fallback) matches++;
    }
  }

  return {
    total: records.length,
    scored,
    skipped,
    matches,
    fallbacks,
    byClassification,
    byExpected,
    budgetDeltaBytesTotal,
    budgetDeltaBytesByExpected,
  };
}
