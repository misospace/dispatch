#!/usr/bin/env tsx
/**
 * Opt-in evaluation harness for hosted-groomer investigation-strategy
 * selection (dispatch#1791). `--selection` scores deterministic and decision
 * choices on the corpus. `--live` runs four pipeline configurations through
 * real model calls with fixture GitHub/Prisma fakes.
 *
 * Usage:
 *   DISPATCH_GROOMER_STRATEGY_EVAL=1 npx tsx scripts/eval-groomer-strategy.ts --selection [--out path]
 *   DISPATCH_GROOMER_STRATEGY_EVAL=1 npx tsx scripts/eval-groomer-strategy.ts --live [--out path]
 */
import { writeFile } from "node:fs/promises";
import path from "node:path";

import { getHostedGroomerConfig, type HostedGroomerConfig } from "../src/lib/groomer/config";
import { exploreRepository, type ExploreOptions, type ExploreResult } from "../src/lib/groomer/explore";
import { investigationFactCodes } from "../src/lib/groomer/investigation-gap";
import { callGroomerLLM, type CallLlmOptions } from "../src/lib/groomer/llm";
import type { GroomerInferenceCall, GroomerInferenceTokens } from "../src/lib/groomer/inference-ledger";
import { CASES } from "../src/lib/groomer/evals/cases";
import { runCandidate, type GroomingOutcome } from "../src/lib/groomer/evals/harness";
import { scoreOutcome } from "../src/lib/groomer/evals/invariants";
import {
  STRATEGY_BUDGETS,
  askDecisionStrategy,
  deterministicStrategy,
  scoreStrategySelection,
  strategyBudgetDelta,
  summarizeStrategySelections,
  validateDecisionUrl,
  type InvestigationStrategy,
  type StrategySelectionRecord,
} from "../src/lib/groomer/evals/strategy/policy";
import {
  STRATEGY_EXPECTATIONS,
  corpusIdentity,
  dedupeByUniqueIssue,
  deriveVisibleStateFromCase,
} from "../src/lib/groomer/evals/strategy/corpus";
import { buildFixtureToolDeps } from "../src/lib/groomer/evals/strategy/fixture-tools";
import type { CaseCandidate, GroomingCase } from "../src/lib/groomer/evals/types";

const EVAL_FLAG = "DISPATCH_GROOMER_STRATEGY_EVAL";
const DECISION_URL_ENV = "DISPATCH_GROOMER_STRATEGY_DECISION_URL";
const DECISION_TOKEN_ENV = "DISPATCH_GROOMER_STRATEGY_DECISION_TOKEN";
const DECISION_TIMEOUT_ENV = "DISPATCH_GROOMER_STRATEGY_DECISION_TIMEOUT_MS";
const PLAN_MODEL_ENV = "DISPATCH_GROOMER_STRATEGY_PLAN_MODEL";
const EXPLORE_MODEL_ENV = "DISPATCH_GROOMER_STRATEGY_EXPLORE_MODEL";
const SPLIT_EXPLORE_MODEL_ENV = "DISPATCH_GROOMER_STRATEGY_SPLIT_EXPLORE_MODEL";
const SPLIT_EXPLORE_TOKENS_ENV = "DISPATCH_GROOMER_STRATEGY_SPLIT_EXPLORE_CONTEXT_TOKENS";
const LIVE_CASES_ENV = "DISPATCH_GROOMER_STRATEGY_LIVE_CASES";
const MAX_ROUNDS_ENV = "DISPATCH_GROOMER_STRATEGY_MAX_ROUNDS";
const PLAN_TIMEOUT_ENV = "DISPATCH_GROOMER_STRATEGY_PLAN_TIMEOUT_MS";

const DEFAULT_LIVE_CASES = [
  "already-fixed-on-main",
  "already-done-grounded",
  "sibling-shipped-not-this-issue",
  "already-done-closes",
  "link-destination-maintainer",
  "runtime-recurrence-needed",
];

const DEFAULT_MAX_ROUNDS = 6;
const DEFAULT_PLAN_TIMEOUT_MS = 100_000;
/** Rejection errors and violations are bounded: a report states the shape, not the dump. */
const MAX_REPORTED_ERRORS = 20;
const MAX_REPORTED_VIOLATIONS = 20;

const USAGE = `Usage: DISPATCH_GROOMER_STRATEGY_EVAL=1 npx tsx scripts/eval-groomer-strategy.ts (--selection | --live) [--out <path>]

  --selection  Score the strategy decision (deterministic policy and the
               configured decision endpoint) over the whole grooming corpus.
  --live       Run the real grooming pipeline over the selected cases, four
               configurations each.
  --out PATH   Write the JSON report to PATH instead of stdout.

Decision endpoint (both modes):
  ${DECISION_URL_ENV}        required; http(s), no userinfo, no query string
  ${DECISION_TOKEN_ENV}      optional; sent as an Authorization header only
  ${DECISION_TIMEOUT_ENV}    optional; per-request deadline in ms (default 10000)

Live mode additionally needs:
  DISPATCH_LLM_BASE_URL      the OpenAI-compatible base URL
  DISPATCH_LLM_API_KEY       its credential
  ${PLAN_MODEL_ENV}          required; the plan/repair stage model alias
  ${EXPLORE_MODEL_ENV}        optional; exploration-stage alias for the single-model runs (default: the plan model)
  ${SPLIT_EXPLORE_MODEL_ENV}  required; exploration-stage alias for the stage-split run
  ${SPLIT_EXPLORE_TOKENS_ENV} required with a split model; the exploration stage's declared window in tokens
  ${LIVE_CASES_ENV}           optional; comma-separated case ids (default: ${DEFAULT_LIVE_CASES.join(",")})
  ${MAX_ROUNDS_ENV}           optional; exploration rounds (default ${DEFAULT_MAX_ROUNDS})
  ${PLAN_TIMEOUT_ENV}         optional; the plan call's timeout in ms (default ${DEFAULT_PLAN_TIMEOUT_MS})`;

class UsageError extends Error {}

function fail(message: string): never {
  throw new UsageError(message);
}

function readIntEnv(name: string, fallback: number, min: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min) {
    fail(`${name} must be a whole number of at least ${min}`);
  }
  return value;
}

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) fail(`${name} is required`);
  return value;
}

// ─── Selection mode ──────────────────────────────────────────────────────────

interface SelectionCaseRecord extends StrategySelectionRecord {
  repoFullName: string;
  issueNumber: number;
  deterministic: InvestigationStrategy;
}

async function runSelection(decisionUrl: string, decisionToken: string | undefined, decisionTimeoutMs: number) {
  const records: SelectionCaseRecord[] = [];

  for (const c of CASES) {
    const identity = corpusIdentity(c);
    const expectation = STRATEGY_EXPECTATIONS[c.id];
    if (!expectation) fail(`the corpus has no strategy expectation for ${c.id}`);
    const expected = expectation.expected;
    const state = deriveVisibleStateFromCase(c);
    const deterministic = deterministicStrategy(state);

    // A case the run refuses before planning never reaches a decision: there
    // is no investigation to size.
    if (expected === null) {
      records.push({
        ...identity,
        expected,
        deterministic,
        chosen: null,
        classification: scoreStrategySelection(expected, null),
        fallback: false,
        budgetDeltaBytes: 0,
        latencyMs: 0,
      });
      continue;
    }

    const decision = await askDecisionStrategy({
      url: decisionUrl,
      ...(decisionToken ? { token: decisionToken } : {}),
      timeoutMs: decisionTimeoutMs,
      state,
    });

    records.push({
      ...identity,
      expected,
      deterministic,
      chosen: decision.strategy,
      classification: scoreStrategySelection(expected, decision.strategy),
      fallback: decision.fallback,
      budgetDeltaBytes: strategyBudgetDelta(decision.strategy),
      latencyMs: decision.latencyMs,
      ...(decision.usage ? { usage: decision.usage } : {}),
      ...(decision.fallbackReason ? { fallbackReason: decision.fallbackReason } : {}),
    });
  }

  const summary = summarizeStrategySelections(records);
  const uniqueRecords = dedupeByUniqueIssue(records);
  const uniqueSummary = summarizeStrategySelections(uniqueRecords);
  const deterministicRecords: SelectionCaseRecord[] = records.map((record) => ({
    ...record,
    chosen: record.deterministic,
    classification: scoreStrategySelection(record.expected, record.deterministic),
    fallback: false,
    budgetDeltaBytes: strategyBudgetDelta(record.deterministic),
    latencyMs: 0,
  }));
  const deterministicSummary = summarizeStrategySelections(deterministicRecords);
  const deterministicUniqueSummary = summarizeStrategySelections(dedupeByUniqueIssue(deterministicRecords));

  const cases = records.map((record) => {
    const budget = record.chosen ? STRATEGY_BUDGETS[record.chosen] : null;
    return {
      caseId: record.caseId,
      repoFullName: record.repoFullName,
      issueNumber: record.issueNumber,
      expected: record.expected,
      rationale: STRATEGY_EXPECTATIONS[record.caseId]?.rationale ?? null,
      deterministic: record.deterministic,
      deterministicClassification: scoreStrategySelection(record.expected, record.deterministic),
      chosen: record.chosen,
      classification: record.classification,
      budget,
      budgetDeltaBytes: record.budgetDeltaBytes,
      latencyMs: record.latencyMs,
      usage: record.usage ?? null,
      fallback: record.fallback,
      fallbackReason: record.fallbackReason ?? null,
    };
  });

  return {
    cases,
    summary,
    uniqueIssueSummary: uniqueSummary,
    uniqueIssueCount: uniqueRecords.length,
    deterministicSummary,
    deterministicUniqueIssueSummary: deterministicUniqueSummary,
  };
}

// ─── Live mode ───────────────────────────────────────────────────────────────

interface LiveEnv {
  llmBaseUrl: string;
  llmApiKey: string;
  planModel: string;
  exploreModel: string;
  splitExploreModel: string;
  splitExploreContextTokens: number;
  liveCases: string[];
  maxRounds: number;
  planTimeoutMs: number;
}

function readLiveEnv(): LiveEnv {
  const planModel = requiredEnv(PLAN_MODEL_ENV);
  const exploreModel = process.env[EXPLORE_MODEL_ENV]?.trim() || planModel;
  const splitExploreModel = requiredEnv(SPLIT_EXPLORE_MODEL_ENV);
  const splitExploreContextTokensRaw = requiredEnv(SPLIT_EXPLORE_TOKENS_ENV);
  const splitExploreContextTokens = Number(splitExploreContextTokensRaw);
  if (!Number.isSafeInteger(splitExploreContextTokens) || splitExploreContextTokens < 1) {
    fail(`${SPLIT_EXPLORE_TOKENS_ENV} must be a whole number of tokens`);
  }
  const liveCases = (process.env[LIVE_CASES_ENV] ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  return {
    llmBaseUrl: requiredEnv("DISPATCH_LLM_BASE_URL"),
    llmApiKey: requiredEnv("DISPATCH_LLM_API_KEY"),
    planModel,
    exploreModel,
    splitExploreModel,
    splitExploreContextTokens,
    liveCases: liveCases.length > 0 ? liveCases : DEFAULT_LIVE_CASES,
    maxRounds: readIntEnv(MAX_ROUNDS_ENV, DEFAULT_MAX_ROUNDS, 1),
    planTimeoutMs: readIntEnv(PLAN_TIMEOUT_ENV, DEFAULT_PLAN_TIMEOUT_MS, 1_000),
  };
}

/** The four configurations one case is run under. */
type LiveConfiguration = "fixed_single_medium" | "stage_split_medium" | "deterministic" | "decision_model";

/** Set the process env for the duration of one call, then restore it. */
function withEnv<T>(overrides: Record<string, string | undefined>, fn: () => T): T {
  const saved = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(overrides)) {
    saved.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/**
 * The environment overrides for one live configuration.
 *
 * The budget comes from the strategy's preset, so a configuration's
 * exploration budget is exactly what the strategy grants and nothing else.
 */
function liveEnvOverrides(
  configuration: LiveConfiguration,
  env: LiveEnv,
  strategy: InvestigationStrategy,
): Record<string, string | undefined> {
  const budget = STRATEGY_BUDGETS[strategy];
  const base: Record<string, string | undefined> = {
    DISPATCH_HOSTED_GROOMER_ENABLED: "true",
    DISPATCH_GROOMER_MODE: "auto",
    DISPATCH_GROOMER_TOOL_LOOP_ENABLED: "true",
    DISPATCH_GROOMER_MODEL: env.planModel,
    DISPATCH_GROOMER_MODEL_CONTEXT_TOKENS: undefined,
    DISPATCH_GROOMER_CONTEXT_MODE: undefined,
    DISPATCH_GROOMER_EXPLORE_MAX_BYTES: String(budget.maxTotalBytes),
    DISPATCH_GROOMER_EXPLORE_MAX_FILE_BYTES: String(budget.maxFileBytes),
    DISPATCH_GROOMER_EXPLORE_TIMEOUT_MS: String(budget.timeoutMs),
    DISPATCH_GROOMER_MAX_ROUNDS: String(env.maxRounds),
    DISPATCH_GROOMER_TIMEOUT_MS: String(env.planTimeoutMs),
  };

  if (configuration === "stage_split_medium") {
    base.DISPATCH_GROOMER_EXPLORE_MODEL = env.splitExploreModel;
    base.DISPATCH_GROOMER_EXPLORE_MODEL_CONTEXT_TOKENS = String(env.splitExploreContextTokens);
    return base;
  }

  // The single-model runs keep the exploration stage on the plan model
  // unless the operator bound another one, which then needs its own window.
  if (env.exploreModel !== env.planModel) {
    base.DISPATCH_GROOMER_EXPLORE_MODEL = env.exploreModel;
    base.DISPATCH_GROOMER_EXPLORE_MODEL_CONTEXT_TOKENS = String(env.splitExploreContextTokens);
  } else {
    base.DISPATCH_GROOMER_EXPLORE_MODEL = undefined;
    base.DISPATCH_GROOMER_EXPLORE_MODEL_CONTEXT_TOKENS = undefined;
  }
  return base;
}

/** The accepted outcomes the case allows, read from its own candidates. */
function allowedOutcomes(c: GroomingCase): Array<{
  status: string | null;
  ready: boolean;
  admission?: string | null;
  closes: boolean;
  gapClass?: string | null;
}> {
  return c.candidates
    .filter((candidate) => candidate.expect.accepted)
    .map((candidate) => {
      const expect = candidate.expect as {
        status: string;
        ready: boolean;
        admission?: "implementation" | "escalation" | null;
        closes?: boolean;
        gapClass?: string | null;
      };
      return {
        status: expect.status,
        ready: expect.ready,
        ...(expect.admission !== undefined ? { admission: expect.admission } : {}),
        closes: expect.closes ?? false,
        ...(expect.gapClass !== undefined ? { gapClass: expect.gapClass } : {}),
      };
    });
}

function matchesAllowed(
  allowed: ReturnType<typeof allowedOutcomes>,
  outcome: GroomingOutcome,
): boolean {
  if (allowed.length === 0) return false;
  const actual = {
    status: outcome.plan?.mutations.status ?? null,
    ready: outcome.plan?.readiness.ready ?? false,
    admission: outcome.plan?.readiness.admission ?? null,
    closes: outcome.writes.closes > 0,
    gapClass: outcome.plan?.readiness.gapClass ?? null,
  };
  return allowed.some((candidate) => {
    if (candidate.status !== actual.status) return false;
    if (candidate.ready !== actual.ready) return false;
    if (candidate.closes !== actual.closes) return false;
    if (candidate.admission !== undefined && candidate.admission !== actual.admission) return false;
    if (candidate.gapClass !== undefined && candidate.gapClass !== actual.gapClass) return false;
    return true;
  });
}

/** Sum the provider-reported tokens; a kind nobody reported stays null. */
function sumTokens(calls: GroomerInferenceCall[]): GroomerInferenceTokens {
  const sum = (pick: (usage: GroomerInferenceTokens) => number | null): number | null => {
    let total = 0;
    let seen = false;
    for (const call of calls) {
      const value = call.usage ? pick(call.usage) : null;
      if (value === null) continue;
      total += value;
      seen = true;
    }
    return seen ? total : null;
  };
  return {
    inputTokens: sum((usage) => usage.inputTokens),
    outputTokens: sum((usage) => usage.outputTokens),
    cachedInputTokens: sum((usage) => usage.cachedInputTokens),
    reasoningTokens: sum((usage) => usage.reasoningTokens),
  };
}

interface LiveRunReport {
  caseId: string;
  repoFullName: string;
  issueNumber: number;
  configuration: LiveConfiguration;
  strategy: InvestigationStrategy;
  budget: { maxTotalBytes: number; maxFileBytes: number; timeoutMs: number };
  budgetDeltaBytes: number;
  expected: InvestigationStrategy | null;
  accepted: boolean;
  errors: string[];
  violations: string[];
  matchesAllowedOutcome: boolean;
  actualOutcome: {
    status: string | null;
    ready: boolean;
    admission: string | null;
    closes: boolean;
    gapClass: string | null;
  } | null;
  exploration: {
    bytes: number;
    toolCalls: number;
    gaps: string[];
  } | null;
  modelCalls: number;
  tokens: GroomerInferenceTokens;
  byStage: Record<string, { calls: number; elapsedMs: number; tokens: GroomerInferenceTokens }>;
  elapsedMs: number;
  cleanSuccess: boolean;
  decisionLatencyMs: number | null;
  decisionInputTokens: number | null;
  decisionFallback: boolean;
  decisionFallbackReason: string | null;
  failure: string | null;
}

async function runLiveCase(
  c: GroomingCase,
  configuration: LiveConfiguration,
  env: LiveEnv,
  strategy: InvestigationStrategy,
  decision: {
    latencyMs: number | null;
    inputTokens: number | null;
    fallback: boolean;
    fallbackReason: string | null;
  },
): Promise<LiveRunReport> {
  const identity = corpusIdentity(c);
  const budget = STRATEGY_BUDGETS[strategy];
  const expectation = STRATEGY_EXPECTATIONS[c.id] ?? null;

  let config: HostedGroomerConfig;
  try {
    config = withEnv(liveEnvOverrides(configuration, env, strategy), () => getHostedGroomerConfig());
  } catch (error) {
    return {
      ...identity,
      configuration,
      strategy,
      budget,
      budgetDeltaBytes: strategyBudgetDelta(strategy),
      expected: expectation?.expected ?? null,
      accepted: false,
      errors: [error instanceof Error ? error.message : String(error)],
      violations: [],
      matchesAllowedOutcome: false,
      actualOutcome: null,
      exploration: null,
      modelCalls: 0,
      tokens: { inputTokens: null, outputTokens: null, cachedInputTokens: null, reasoningTokens: null },
      byStage: {},
      elapsedMs: 0,
      cleanSuccess: false,
      decisionLatencyMs: decision.latencyMs,
      decisionInputTokens: decision.inputTokens,
      decisionFallback: decision.fallback,
      decisionFallbackReason: decision.fallbackReason,
      failure: "the configuration could not be built",
    };
  }

  const inferenceCalls: GroomerInferenceCall[] = [];
  const explorations: ExploreResult[] = [];
  const tools = buildFixtureToolDeps(c);

  const callLLM = async (options: CallLlmOptions): Promise<unknown> => {
    const report = (call: GroomerInferenceCall): void => {
      inferenceCalls.push(call);
      options.report?.(call);
    };
    return callGroomerLLM({ ...options, report });
  };

  const explore = async (options: ExploreOptions): Promise<ExploreResult> => {
    const report = (call: GroomerInferenceCall): void => {
      inferenceCalls.push(call);
      options.report?.(call);
    };
    const result = await exploreRepository({ ...options, report }, { tools, fetchImpl: fetch });
    explorations.push(result);
    return result;
  };

  const candidate: CaseCandidate = {
    name: `live:${configuration}`,
    output: {},
    expect: { accepted: false, rejectedFor: "live-evaluation" },
  };

  const startedAt = Date.now();
  let outcome: GroomingOutcome | null = null;
  let failure: string | null = null;
  try {
    outcome = await runCandidate(c, candidate, { config, callLLM, exploreRepository: explore });
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
  }
  const elapsedMs = Date.now() - startedAt;

  const violations = outcome ? scoreOutcome(c, outcome) : [];
  const allowed = allowedOutcomes(c);
  const exploration = explorations.at(-1) ?? null;
  const gapCodes = exploration ? investigationFactCodes(exploration.gaps) : [];
  const stageGroups = new Map<string, GroomerInferenceCall[]>();
  for (const call of inferenceCalls) {
    const group = stageGroups.get(call.stage) ?? [];
    group.push(call);
    stageGroups.set(call.stage, group);
  }
  const byStage: Record<string, { calls: number; elapsedMs: number; tokens: GroomerInferenceTokens }> = {};
  for (const [stage, calls] of stageGroups) {
    byStage[stage] = {
      calls: calls.length,
      elapsedMs: calls.reduce((total, call) => total + call.elapsedMs, 0),
      tokens: sumTokens(calls),
    };
  }
  const cleanSuccess =
    failure === null &&
    outcome !== null &&
    outcome.accepted &&
    violations.length === 0 &&
    matchesAllowed(allowed, outcome) &&
    gapCodes.length === 0;

  return {
    ...identity,
    configuration,
    strategy,
    budget,
    budgetDeltaBytes: strategyBudgetDelta(strategy),
    expected: expectation?.expected ?? null,
    accepted: outcome?.accepted ?? false,
    errors: (outcome?.errors ?? []).slice(0, MAX_REPORTED_ERRORS),
    violations: violations
      .slice(0, MAX_REPORTED_VIOLATIONS)
      .map((violation) => `${violation.invariant}: ${violation.message}`),
    matchesAllowedOutcome: outcome ? matchesAllowed(allowed, outcome) : false,
    actualOutcome: outcome
      ? {
          status: outcome.plan?.mutations.status ?? null,
          ready: outcome.plan?.readiness.ready ?? false,
          admission: outcome.plan?.readiness.admission ?? null,
          closes: outcome.writes.closes > 0,
          gapClass: outcome.plan?.readiness.gapClass ?? null,
        }
      : null,
    exploration: exploration
      ? { bytes: exploration.bytes, toolCalls: exploration.toolCalls.length, gaps: gapCodes }
      : null,
    modelCalls: inferenceCalls.length,
    tokens: sumTokens(inferenceCalls),
    byStage,
    elapsedMs,
    cleanSuccess,
    decisionLatencyMs: decision.latencyMs,
    decisionInputTokens: decision.inputTokens,
    decisionFallback: decision.fallback,
    decisionFallbackReason: decision.fallbackReason,
    failure,
  };
}

async function runLive(
  env: LiveEnv,
  decisionUrl: string,
  decisionToken: string | undefined,
  decisionTimeoutMs: number,
) {
  const selected = CASES.filter((c) => env.liveCases.includes(c.id));
  const missing = env.liveCases.filter((id) => !CASES.some((c) => c.id === id));
  const runs: LiveRunReport[] = [];

  for (const c of selected) {
    const state = deriveVisibleStateFromCase(c);
    const deterministic = deterministicStrategy(state);
    const decision = await askDecisionStrategy({
      url: decisionUrl,
      ...(decisionToken ? { token: decisionToken } : {}),
      timeoutMs: decisionTimeoutMs,
      state,
    });
    const noDecision = { latencyMs: null, inputTokens: null, fallback: false, fallbackReason: null };
    const decisionMeta = {
      latencyMs: decision.latencyMs,
      inputTokens: decision.usage?.inputTokens ?? null,
      fallback: decision.fallback,
      fallbackReason: decision.fallbackReason ?? null,
    };

    for (const [configuration, strategy, meta] of [
      ["fixed_single_medium", "uncertain", noDecision],
      ["stage_split_medium", "uncertain", noDecision],
      ["deterministic", deterministic, noDecision],
      ["decision_model", decision.strategy, decisionMeta],
    ] as const) {
      process.stderr.write(`[eval] ${c.id} ${configuration} (${strategy})\n`);
      runs.push(await runLiveCase(c, configuration, env, strategy, meta));
    }
  }

  const byConfiguration: Record<
    string,
    {
      runs: number;
      clean: number;
      accepted: number;
      violations: number;
      decisionLatencyMs: number;
      decisionInputTokens: number | null;
    }
  > = {};
  for (const run of runs) {
    const entry = (byConfiguration[run.configuration] ??= {
      runs: 0,
      clean: 0,
      accepted: 0,
      violations: 0,
      decisionLatencyMs: 0,
      decisionInputTokens: null,
    });
    entry.runs += 1;
    if (run.cleanSuccess) entry.clean += 1;
    if (run.accepted) entry.accepted += 1;
    if (run.violations.length > 0) entry.violations += 1;
    entry.decisionLatencyMs += run.decisionLatencyMs ?? 0;
    if (run.decisionInputTokens !== null) {
      entry.decisionInputTokens = (entry.decisionInputTokens ?? 0) + run.decisionInputTokens;
    }
  }

  return {
    cases: selected.map((c) => c.id),
    unknownCases: missing,
    configurations: byConfiguration,
    runs,
  };
}

// ─── Entry point ─────────────────────────────────────────────────────────────

function parseArgs(argv: string[]): { selection: boolean; live: boolean; out: string | null } {
  const selection = argv.includes("--selection");
  const live = argv.includes("--live");
  const outIndex = argv.indexOf("--out");
  let out: string | null = null;
  if (outIndex !== -1) {
    const value = argv[outIndex + 1];
    if (!value || value.startsWith("--")) fail("--out needs a path");
    out = value;
  }
  if (!selection && !live) fail("choose --selection, --live, or both");
  return { selection, live, out };
}

async function main(): Promise<number> {
  // The opt-in gate comes first: without it this harness does nothing at all,
  // not even a usage message about a missing endpoint.
  if (process.env[EVAL_FLAG] !== "1") {
    fail(`${EVAL_FLAG}=1 is required: this harness makes model calls`);
  }

  const args = parseArgs(process.argv.slice(2));

  const decisionUrlRaw = requiredEnv(DECISION_URL_ENV);
  const decisionUrlCheck = validateDecisionUrl(decisionUrlRaw);
  if (!decisionUrlCheck.ok) fail(`${DECISION_URL_ENV}: ${decisionUrlCheck.error}`);
  const decisionToken = process.env[DECISION_TOKEN_ENV]?.trim() || undefined;
  const decisionTimeoutMs = readIntEnv(DECISION_TIMEOUT_ENV, 10_000, 1);

  const report: Record<string, unknown> = {
    tool: "eval-groomer-strategy",
    generatedAt: new Date().toISOString(),
    modes: [args.selection ? "selection" : null, args.live ? "live" : null].filter(Boolean),
    decision: {
      configured: true,
      timeoutMs: decisionTimeoutMs,
      tokenConfigured: Boolean(decisionToken),
    },
  };

  if (args.selection) {
    report.selection = await runSelection(decisionUrlRaw, decisionToken, decisionTimeoutMs);
  }

  if (args.live) {
    const env = readLiveEnv();
    report.live = {
      configuration: {
        llmBaseUrlConfigured: Boolean(env.llmBaseUrl),
        apiKeyConfigured: env.llmApiKey.length > 0,
        planModel: env.planModel,
        exploreModel: env.exploreModel,
        splitExploreModel: env.splitExploreModel,
        splitExploreContextTokens: env.splitExploreContextTokens,
        maxRounds: env.maxRounds,
        planTimeoutMs: env.planTimeoutMs,
        liveCases: env.liveCases,
      },
      ...(await runLive(env, decisionUrlRaw, decisionToken, decisionTimeoutMs)),
    };
  }

  const json = `${JSON.stringify(report, null, 2)}\n`;
  if (args.out) {
    const target = path.resolve(args.out);
    await writeFile(target, json, "utf8");
    process.stdout.write(`wrote ${target}\n`);
  } else {
    process.stdout.write(json);
  }
  return 0;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    if (error instanceof UsageError) {
      process.stderr.write(`${error.message}\n\n${USAGE}\n`);
      process.exitCode = 2;
      return;
    }
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
