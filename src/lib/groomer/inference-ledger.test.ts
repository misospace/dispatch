import { describe, expect, it } from "vitest";
import {
  MAX_RECORDED_INFERENCE_CALLS,
  createInferenceLedger,
  extractInferenceUsage,
  extractReportedModel,
  reportInferenceCall,
  type GroomerInferenceBudgets,
  type GroomerInferenceCall,
} from "./inference-ledger";

const budgets: GroomerInferenceBudgets = {
  exploration: { maxTotalBytes: 65536, maxFileBytes: 4096, timeoutMs: 120000, maxRounds: 12, source: "small" },
  planning: { timeoutMs: 60000, maxContextBytes: 8192 },
  repair: { timeoutMs: 60000, effectiveTimeoutMs: null },
};

function bindings() {
  return { exploration: "gpt-4o-mini", planning: "gpt-4o-mini", repair: "gpt-4o-mini" };
}

function call(overrides: Partial<GroomerInferenceCall> = {}): GroomerInferenceCall {
  return {
    stage: "planning",
    requestedModel: "gpt-4o-mini",
    reportedModel: "gpt-4o-mini-2024-07-18",
    transportAttempts: 1,
    schemaDowngraded: false,
    usage: { inputTokens: 100, outputTokens: 20, cachedInputTokens: null, reasoningTokens: null },
    elapsedMs: 1500,
    outcome: "ok",
    ...overrides,
  };
}

describe("extractInferenceUsage", () => {
  it("reads the OpenAI-style token counts, including cache and reasoning details", () => {
    const usage = extractInferenceUsage({
      usage: {
        prompt_tokens: 1200,
        completion_tokens: 340,
        total_tokens: 1540,
        prompt_tokens_details: { cached_tokens: 800 },
        completion_tokens_details: { reasoning_tokens: 120 },
      },
    });
    expect(usage).toEqual({ inputTokens: 1200, outputTokens: 340, cachedInputTokens: 800, reasoningTokens: 120 });
  });

  it("returns null when the response carries no usage at all", () => {
    expect(extractInferenceUsage({ choices: [] })).toBeNull();
    expect(extractInferenceUsage(null)).toBeNull();
    expect(extractInferenceUsage({ usage: null })).toBeNull();
    expect(extractInferenceUsage("nonsense")).toBeNull();
  });

  it("keeps a reported usage object with missing fields distinct from no usage", () => {
    const usage = extractInferenceUsage({ usage: { prompt_tokens: 50 } });
    expect(usage).toEqual({ inputTokens: 50, outputTokens: null, cachedInputTokens: null, reasoningTokens: null });
  });

  it("drops negative, non-finite and non-numeric token counts", () => {
    const usage = extractInferenceUsage({
      usage: { prompt_tokens: -5, completion_tokens: Number.NaN, prompt_tokens_details: { cached_tokens: "8" } },
    });
    expect(usage).toEqual({ inputTokens: null, outputTokens: null, cachedInputTokens: null, reasoningTokens: null });
  });

  it("treats a reported zero as a number, not a missing value", () => {
    const usage = extractInferenceUsage({ usage: { prompt_tokens: 0, completion_tokens: 0 } });
    expect(usage?.inputTokens).toBe(0);
    expect(usage?.outputTokens).toBe(0);
  });
});

describe("extractReportedModel", () => {
  it("returns the trimmed model the backend reported serving", () => {
    expect(extractReportedModel({ model: "  llama-3-q8  " })).toBe("llama-3-q8");
  });

  it("returns null when no deployment is named", () => {
    expect(extractReportedModel({})).toBeNull();
    expect(extractReportedModel({ model: "" })).toBeNull();
    expect(extractReportedModel({ model: 42 })).toBeNull();
    expect(extractReportedModel(undefined)).toBeNull();
  });
});

describe("createInferenceLedger", () => {
  it("snapshots the bindings, budgets and recorded calls", () => {
    const ledger = createInferenceLedger({ bindings: bindings(), budgets });
    ledger.record(call());
    const snapshot = ledger.snapshot();
    expect(snapshot.schemaVersion).toBe(1);
    expect(snapshot.bindings).toEqual(bindings());
    expect(snapshot.budgets).toEqual(budgets);
    expect(snapshot.calls).toHaveLength(1);
    expect(snapshot.calls[0].stage).toBe("planning");
    expect(snapshot.callsTruncated).toBe(false);
  });

  it("starts empty: a run with no inference call records bindings without fabricated usage", () => {
    const snapshot = createInferenceLedger({ bindings: bindings(), budgets }).snapshot();
    expect(snapshot.calls).toEqual([]);
    expect(snapshot.bindings.exploration).toBe("gpt-4o-mini");
  });

  it("sanitizes model strings and clamps counts at the persistence boundary", () => {
    const ledger = createInferenceLedger({ bindings: bindings(), budgets });
    ledger.record(
      call({
        requestedModel: " model\u0000 name ",
        reportedModel: "served\u0001",
        transportAttempts: -3,
        elapsedMs: Number.NaN,
      }),
    );
    const recorded = ledger.snapshot().calls[0];
    expect(recorded.requestedModel).toBe("model name");
    expect(recorded.reportedModel).toBe("served");
    expect(recorded.transportAttempts).toBe(0);
    expect(recorded.elapsedMs).toBe(0);
  });

  it("drops a call whose stage or outcome is outside the vocabulary", () => {
    const ledger = createInferenceLedger({ bindings: bindings(), budgets });
    ledger.record(call({ stage: "deployment" as GroomerInferenceCall["stage"] }));
    ledger.record(call({ outcome: "maybe" as GroomerInferenceCall["outcome"] }));
    ledger.record(call({ requestedModel: "   " }));
    expect(ledger.snapshot().calls).toEqual([]);
  });

  it("bounds the recorded calls and flags truncation", () => {
    const ledger = createInferenceLedger({ bindings: bindings(), budgets });
    for (let i = 0; i < MAX_RECORDED_INFERENCE_CALLS + 5; i++) {
      ledger.record(call({ elapsedMs: i }));
    }
    const snapshot = ledger.snapshot();
    expect(snapshot.calls).toHaveLength(MAX_RECORDED_INFERENCE_CALLS);
    expect(snapshot.callsTruncated).toBe(true);
  });

  it("hands out snapshots that do not share mutable state with the ledger", () => {
    const ledger = createInferenceLedger({ bindings: bindings(), budgets });
    ledger.record(call());
    const first = ledger.snapshot();
    ledger.record(call({ stage: "repair" }));
    expect(first.calls).toHaveLength(1);
    expect(ledger.snapshot().calls).toHaveLength(2);
  });

  it("narrows the repair budget to the observed cap without rewriting earlier snapshots", () => {
    const ledger = createInferenceLedger({ bindings: bindings(), budgets });
    const before = ledger.snapshot();
    expect(before.budgets.repair).toEqual({ timeoutMs: 60000, effectiveTimeoutMs: null });
    ledger.observeRepairBudget(30000);
    expect(ledger.snapshot().budgets.repair).toEqual({ timeoutMs: 60000, effectiveTimeoutMs: 30000 });
    expect(before.budgets.repair).toEqual({ timeoutMs: 60000, effectiveTimeoutMs: null });
  });

  it("records a past-deadline repair cap as zero, distinct from an unreached stage", () => {
    const ledger = createInferenceLedger({ bindings: bindings(), budgets });
    ledger.observeRepairBudget(-30000);
    expect(ledger.snapshot().budgets.repair?.effectiveTimeoutMs).toBe(0);
  });

  it("tolerates observing a repair budget the run never declared", () => {
    const ledger = createInferenceLedger({
      bindings: bindings(),
      budgets: { ...budgets, repair: null },
    });
    expect(() => ledger.observeRepairBudget(30000)).not.toThrow();
    expect(ledger.snapshot().budgets.repair).toBeNull();
  });
});

describe("reportInferenceCall", () => {
  it("delivers the record to the report and tolerates an absent one", () => {
    const seen: GroomerInferenceCall[] = [];
    reportInferenceCall(undefined, call());
    reportInferenceCall((record) => seen.push(record), call({ stage: "exploration" }));
    expect(seen).toHaveLength(1);
    expect(seen[0].stage).toBe("exploration");
  });

  it("never lets a reporting fault escape", () => {
    expect(() =>
      reportInferenceCall(() => {
        throw new Error("ledger down");
      }, call()),
    ).not.toThrow();
  });
});