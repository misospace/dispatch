import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyDiscoveredModelLimits,
  discoverModelLimits,
  explorationWindowUnresolved,
  parseModelLimitsPayload,
  planningWindowUnresolved,
  type DiscoveredModelLimits,
} from "./model-discovery";
import { getHostedGroomerConfig, type HostedGroomerConfig } from "./config";
import { deriveFromContextTokens, resolveExplorationBudget } from "./exploration-budget";
import {
  EXPLORE_CONTEXT_SHARE,
  MAX_FINDINGS_BYTES,
  PLAN_CONTEXT_SHARE,
  PLAN_FINDINGS_SHARE,
  resolveStageWindow,
} from "./stage-window";

const API_KEY = "sk-secret-discovery-key";

function baseConfig(overrides: Partial<HostedGroomerConfig> = {}): HostedGroomerConfig {
  return {
    enabled: true,
    dryRun: false,
    llmBaseUrl: "https://llm.example.com/v1",
    apiKey: API_KEY,
    model: "plan-model",
    exploreModel: "explore-model",
    responseFormat: true,
    timeoutMs: 60_000,
    maxContextBytes: 8192,
    repoContextEnabled: false,
    maxContextFiles: 5,
    maxSearches: 3,
    maxFileBytes: 4096,
    commentCooldownHours: 24,
    groomerToken: null,
    toolLoopEnabled: false,
    maxRounds: 12,
    maxSearchResults: 10,
    maxDirEntries: 60,
    exploration: { maxTotalBytes: 24_576, maxFileBytes: 8_192, timeoutMs: 150_000, source: "medium", overrides: [], windowTokens: null },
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
    modelLimitDiscovery: { enabled: true, timeoutMs: 5000 },
    ...overrides,
  };
}

function limits(partial: Partial<DiscoveredModelLimits> & { effectiveTokens: number }): DiscoveredModelLimits {
  return { inputTokens: null, totalTokens: null, ...partial };
}

describe("parseModelLimitsPayload", () => {
  it("uses an input cap when only an input field is present", () => {
    const parsed = parseModelLimitsPayload({ data: [{ id: "m", max_input_tokens: 4096 }] });
    expect(parsed.get("m")).toEqual({ inputTokens: 4096, totalTokens: null, effectiveTokens: 4096 });
  });

  it("uses the min of input and total caps when both are present", () => {
    const parsed = parseModelLimitsPayload({
      data: [{ id: "m", max_input_tokens: 8192, max_model_len: 4096 }],
    });
    expect(parsed.get("m")).toEqual({ inputTokens: 8192, totalTokens: 4096, effectiveTokens: 4096 });
  });

  it("takes the minimum valid field when a row reports several aliases", () => {
    const parsed = parseModelLimitsPayload({
      data: [
        { id: "a", max_prompt_tokens: 8192, max_input_tokens: 4096 },
        { id: "b", max_input_tokens: 512, max_prompt_tokens: 8192 },
        { id: "c", context_window: 8192, max_model_len: 4096 },
        { id: "d", max_model_len: 512, context_window: 8192 },
        { id: "e", max_input_tokens: 131_072, max_prompt_tokens: 4096 },
        { id: "f", max_model_len: 131_072, context_window: 4096 },
      ],
    });
    expect(parsed.get("a")?.inputTokens).toBe(4096);
    expect(parsed.get("b")?.inputTokens).toBe(512);
    expect(parsed.get("c")?.totalTokens).toBe(4096);
    expect(parsed.get("d")?.totalTokens).toBe(512);
    expect(parsed.get("e")?.inputTokens).toBe(4096);
    expect(parsed.get("f")?.totalTokens).toBe(4096);
  });

  it("accepts a bare array and the total-context aliases", () => {
    const parsed = parseModelLimitsPayload([
      { id: "a", input_token_limit: 2048 },
      { id: "b", context_length: 3072 },
      { id: "c", max_context_length: 4096 },
    ]);
    expect(parsed.get("a")?.effectiveTokens).toBe(2048);
    expect(parsed.get("b")?.effectiveTokens).toBe(3072);
    expect(parsed.get("c")?.effectiveTokens).toBe(4096);
  });

  it("combines duplicate rows by field-wise min, not by first row", () => {
    const parsed = parseModelLimitsPayload({
      data: [
        { id: "m", max_input_tokens: 16_384, max_model_len: 131_072 },
        { id: "m", max_input_tokens: 8192 },
        { id: "n", max_model_len: 8192 },
        { id: "n", max_input_tokens: 4096 },
      ],
    });
    expect(parsed.get("m")).toEqual({ inputTokens: 8192, totalTokens: 131_072, effectiveTokens: 8192 });
    expect(parsed.get("n")).toEqual({ inputTokens: 4096, totalTokens: 8192, effectiveTokens: 4096 });
  });

  it("preserves the smallest positive cap across duplicate rows for input and total separately", () => {
    const parsed = parseModelLimitsPayload({
      data: [
        { id: "input", max_input_tokens: 8192 },
        { id: "input", max_input_tokens: 512 },
        { id: "total", max_model_len: 8192 },
        { id: "total", max_model_len: 512 },
      ],
    });
    expect(parsed.get("input")).toEqual({ inputTokens: 512, totalTokens: null, effectiveTokens: 512 });
    expect(parsed.get("total")).toEqual({ inputTokens: null, totalTokens: 512, effectiveTokens: 512 });
  });

  it("preserves the smallest positive alias cap within a single row", () => {
    const parsed = parseModelLimitsPayload({
      data: [
        { id: "input", max_input_tokens: 512, max_prompt_tokens: 8192 },
        { id: "total", max_model_len: 512, context_window: 8192 },
      ],
    });
    expect(parsed.get("input")).toEqual({ inputTokens: 512, totalTokens: null, effectiveTokens: 512 });
    expect(parsed.get("total")).toEqual({ inputTokens: null, totalTokens: 512, effectiveTokens: 512 });
  });

  it("preserves very small positive caps", () => {
    const parsed = parseModelLimitsPayload({
      data: [
        { id: "one", max_input_tokens: 1 },
        { id: "small", max_model_len: 512 },
      ],
    });
    expect(parsed.get("one")).toEqual({ inputTokens: 1, totalTokens: null, effectiveTokens: 1 });
    expect(parsed.get("small")).toEqual({ inputTokens: null, totalTokens: 512, effectiveTokens: 512 });
  });

  it("ignores max_tokens and output caps", () => {
    const parsed = parseModelLimitsPayload({
      data: [
        { id: "only-output", max_tokens: 8192 },
        { id: "mixed", max_tokens: 65_536, max_output_tokens: 65_536, max_input_tokens: 4096 },
      ],
    });
    expect(parsed.has("only-output")).toBe(false);
    expect(parsed.get("mixed")).toEqual({ inputTokens: 4096, totalTokens: null, effectiveTokens: 4096 });
  });

  it("ignores malformed, incomplete and non-object rows", () => {
    const parsed = parseModelLimitsPayload({
      data: [
        null,
        "row",
        42,
        { id: 123, max_input_tokens: 8192 },
        { id: "zero", max_input_tokens: 0 },
        { id: "negative", max_input_tokens: -5 },
        { id: "fraction", max_input_tokens: 1024.5 },
        { id: "string", max_input_tokens: "8192" },
        { id: "neither" },
      ],
    });
    expect(parsed.size).toBe(0);
    expect(parseModelLimitsPayload(null).size).toBe(0);
    expect(parseModelLimitsPayload({ data: "nope" }).size).toBe(0);
    expect(parseModelLimitsPayload({}).size).toBe(0);
    expect(parseModelLimitsPayload([{ id: "floor", max_input_tokens: 1024 }]).get("floor")?.effectiveTokens).toBe(1024);
  });
});

describe("applyDiscoveredModelLimits", () => {
  it("applies plan and exploration limits independently", () => {
    const config = baseConfig({
      planWindow: resolveStageWindow({
        tokens: 131_072,
        declaredBy: "DISPATCH_GROOMER_MODEL_CONTEXT_TOKENS",
        legacyContextBytes: 8192,
        legacyFindingsBytes: MAX_FINDINGS_BYTES,
        contextShare: PLAN_CONTEXT_SHARE,
        findingsShare: PLAN_FINDINGS_SHARE,
      }),
      exploreWindow: resolveStageWindow({
        tokens: 8192,
        declaredBy: "DISPATCH_GROOMER_EXPLORE_MODEL_CONTEXT_TOKENS",
        legacyContextBytes: 8192,
        contextShare: EXPLORE_CONTEXT_SHARE,
      }),
      exploration: resolveExplorationBudget({ DISPATCH_GROOMER_EXPLORE_MODEL_CONTEXT_TOKENS: "8192" }),
    });
    const next = applyDiscoveredModelLimits(
      config,
      new Map([
        ["plan-model", limits({ inputTokens: 4096, effectiveTokens: 4096 })],
        ["explore-model", limits({ totalTokens: 2048, effectiveTokens: 2048 })],
      ]),
    );
    expect(next.planWindow.tokens).toBe(4096);
    expect(next.planWindow.declaredBy).toBe("DISPATCH_GROOMER_MODEL_CONTEXT_TOKENS");
    expect(next.exploreWindow.tokens).toBe(2048);
    expect(next.exploreWindow.declaredBy).toBe("DISPATCH_GROOMER_EXPLORE_MODEL_CONTEXT_TOKENS");
    expect(next.exploration.windowTokens).toBe(2048);
    expect(next.exploration.source).toBe("discovered");
  });

  it("declares undeclared windows from discovery and leaves the other stage untouched", () => {
    const config = baseConfig();
    const next = applyDiscoveredModelLimits(
      config,
      new Map([["plan-model", limits({ inputTokens: 8192, effectiveTokens: 8192 })]]),
    );
    expect(next.planWindow.tokens).toBe(8192);
    expect(next.planWindow.declaredBy).toBe("DISPATCH_GROOMER_MODEL_LIMIT_DISCOVERY");
    expect(next.exploreWindow).toBe(config.exploreWindow);
    expect(next.exploration).toBe(config.exploration);
  });

  it("tightens both stage windows to a very small discovered cap of 512", () => {
    const config = baseConfig();
    const next = applyDiscoveredModelLimits(
      config,
      new Map([
        ["plan-model", limits({ inputTokens: 512, effectiveTokens: 512 })],
        ["explore-model", limits({ totalTokens: 512, effectiveTokens: 512 })],
      ]),
    );
    expect(next.planWindow.tokens).toBe(512);
    expect(next.planWindow.declaredBy).toBe("DISPATCH_GROOMER_MODEL_LIMIT_DISCOVERY");
    expect(next.exploreWindow.tokens).toBe(512);
    expect(next.exploreWindow.declaredBy).toBe("DISPATCH_GROOMER_MODEL_LIMIT_DISCOVERY");
  });

  it("clamps the exploration budget from a smaller discovered window", () => {
    const derived = deriveFromContextTokens(8192);
    const config = baseConfig({
      exploration: {
        maxTotalBytes: 100_000,
        maxFileBytes: 20_000,
        timeoutMs: 200_000,
        source: "medium",
        overrides: [],
        windowTokens: 131_072,
      },
    });
    const next = applyDiscoveredModelLimits(
      config,
      new Map([["explore-model", limits({ totalTokens: 8192, effectiveTokens: 8192 })]]),
    );
    expect(next.exploration).toMatchObject({
      maxTotalBytes: Math.min(100_000, derived.maxTotalBytes),
      maxFileBytes: Math.min(20_000, derived.maxFileBytes, derived.maxTotalBytes),
      timeoutMs: Math.min(200_000, derived.timeoutMs),
      windowTokens: 8192,
      source: "discovered",
    });
  });

  it("keeps preset provenance when a discovered limit exceeds the undeclared budget", () => {
    const config = baseConfig();
    const next = applyDiscoveredModelLimits(
      config,
      new Map([["explore-model", limits({ totalTokens: 131_072, effectiveTokens: 131_072 })]]),
    );
    expect(next.exploration).toBe(config.exploration);
  });

  it("never increases a smaller declared window or exploration budget", () => {
    const exploration = resolveExplorationBudget({ DISPATCH_GROOMER_EXPLORE_MODEL_CONTEXT_TOKENS: "8192" });
    const config = baseConfig({
      planWindow: resolveStageWindow({
        tokens: 4096,
        declaredBy: "DISPATCH_GROOMER_MODEL_CONTEXT_TOKENS",
        legacyContextBytes: 8192,
        legacyFindingsBytes: MAX_FINDINGS_BYTES,
        contextShare: PLAN_CONTEXT_SHARE,
        findingsShare: PLAN_FINDINGS_SHARE,
      }),
      exploreWindow: resolveStageWindow({
        tokens: 8192,
        declaredBy: "DISPATCH_GROOMER_EXPLORE_MODEL_CONTEXT_TOKENS",
        legacyContextBytes: 8192,
        contextShare: EXPLORE_CONTEXT_SHARE,
      }),
      exploration,
    });
    const next = applyDiscoveredModelLimits(
      config,
      new Map([
        ["plan-model", limits({ inputTokens: 262_144, effectiveTokens: 262_144 })],
        ["explore-model", limits({ inputTokens: 262_144, effectiveTokens: 262_144 })],
      ]),
    );
    expect(next.planWindow.tokens).toBe(4096);
    expect(next.exploreWindow.tokens).toBe(8192);
    expect(next.exploration).toBe(exploration);
  });

  it("returns the same config when discovery is off or there are no entries", () => {
    const disabled = baseConfig({ modelLimitDiscovery: { enabled: false, timeoutMs: 5000 } });
    expect(
      applyDiscoveredModelLimits(disabled, new Map([["plan-model", limits({ effectiveTokens: 1024 })]])),
    ).toBe(disabled);
    const enabled = baseConfig();
    expect(applyDiscoveredModelLimits(enabled, new Map())).toBe(enabled);
    const legacy = baseConfig();
    delete legacy.modelLimitDiscovery;
    expect(applyDiscoveredModelLimits(legacy, new Map([["plan-model", limits({ effectiveTokens: 1024 })]]))).toBe(legacy);
  });
});

describe("explorationWindowUnresolved (#1998)", () => {
  it("is true for a discovery-on split with an undeclared explore window", () => {
    expect(explorationWindowUnresolved(baseConfig())).toBe(true);
  });

  it("is false when discovery is off", () => {
    expect(explorationWindowUnresolved(baseConfig({ modelLimitDiscovery: { enabled: false, timeoutMs: 5000 } }))).toBe(false);
  });

  it("is false when both stages use the same model", () => {
    expect(explorationWindowUnresolved(baseConfig({ exploreModel: "plan-model" }))).toBe(false);
  });

  it("is false when the explore window is explicitly declared", () => {
    expect(
      explorationWindowUnresolved(
        baseConfig({
          exploreWindow: resolveStageWindow({
            tokens: 8192,
            declaredBy: "DISPATCH_GROOMER_EXPLORE_MODEL_CONTEXT_TOKENS",
            legacyContextBytes: 8192,
            contextShare: EXPLORE_CONTEXT_SHARE,
          }),
        }),
      ),
    ).toBe(false);
  });

  it("stays true when discovery only declares the plan window", () => {
    const next = applyDiscoveredModelLimits(
      baseConfig(),
      new Map([["plan-model", limits({ inputTokens: 8192, effectiveTokens: 8192 })]]),
    );
    expect(next.planWindow.tokens).toBe(8192);
    expect(next.exploreWindow.tokens).toBeNull();
    expect(explorationWindowUnresolved(next)).toBe(true);
  });

  it("becomes false once discovery declares the explore window", () => {
    const next = applyDiscoveredModelLimits(
      baseConfig(),
      new Map([["explore-model", limits({ totalTokens: 4096, effectiveTokens: 4096 })]]),
    );
    expect(next.exploreWindow.tokens).toBe(4096);
    expect(explorationWindowUnresolved(next)).toBe(false);
  });

  it("applies a replacement model's own limit, larger or smaller, on a fresh config (#1998)", () => {
    const first = applyDiscoveredModelLimits(
      baseConfig(),
      new Map([["explore-model", limits({ totalTokens: 4096, effectiveTokens: 4096 })]]),
    );
    expect(first.exploreWindow.tokens).toBe(4096);

    // A later run rebuilds the config from env with a replacement model. The
    // fresh config declares no window, so the new model's own limit applies,
    // larger or smaller than the previous model's. No limit is inherited.
    const larger = applyDiscoveredModelLimits(
      baseConfig({ exploreModel: "explore-new" }),
      new Map([["explore-new", limits({ totalTokens: 131_072, effectiveTokens: 131_072 })]]),
    );
    expect(larger.exploreWindow.tokens).toBe(131_072);
    const smaller = applyDiscoveredModelLimits(
      baseConfig({ exploreModel: "explore-new" }),
      new Map([["explore-new", limits({ totalTokens: 2048, effectiveTokens: 2048 })]]),
    );
    expect(smaller.exploreWindow.tokens).toBe(2048);
  });

  it("honors a single explicit cap while discovery resolves the other stage independently", () => {
    const config = baseConfig({
      exploreWindow: resolveStageWindow({
        tokens: 8192,
        declaredBy: "DISPATCH_GROOMER_EXPLORE_MODEL_CONTEXT_TOKENS",
        legacyContextBytes: 8192,
        contextShare: EXPLORE_CONTEXT_SHARE,
      }),
    });
    const next = applyDiscoveredModelLimits(
      config,
      new Map([
        ["plan-model", limits({ inputTokens: 4096, effectiveTokens: 4096 })],
        ["explore-model", limits({ inputTokens: 262_144, effectiveTokens: 262_144 })],
      ]),
    );
    expect(next.planWindow.tokens).toBe(4096);
    expect(next.planWindow.declaredBy).toBe("DISPATCH_GROOMER_MODEL_LIMIT_DISCOVERY");
    expect(next.exploreWindow.tokens).toBe(8192);
    expect(next.exploreWindow.declaredBy).toBe("DISPATCH_GROOMER_EXPLORE_MODEL_CONTEXT_TOKENS");
    expect(explorationWindowUnresolved(next)).toBe(false);
  });
});

describe("planningWindowUnresolved", () => {
  it("is true for a discovery-on split with an undeclared plan window", () => {
    expect(planningWindowUnresolved(baseConfig())).toBe(true);
  });

  it("is false when discovery is off", () => {
    expect(planningWindowUnresolved(baseConfig({ modelLimitDiscovery: { enabled: false, timeoutMs: 5000 } }))).toBe(false);
  });

  it("is false when both stages use the same model", () => {
    expect(planningWindowUnresolved(baseConfig({ exploreModel: "plan-model" }))).toBe(false);
  });

  it("is false when the plan window is explicitly declared", () => {
    expect(
      planningWindowUnresolved(
        baseConfig({
          planWindow: resolveStageWindow({
            tokens: 8192,
            declaredBy: "DISPATCH_GROOMER_MODEL_CONTEXT_TOKENS",
            legacyContextBytes: 8192,
            legacyFindingsBytes: MAX_FINDINGS_BYTES,
            contextShare: PLAN_CONTEXT_SHARE,
            findingsShare: PLAN_FINDINGS_SHARE,
          }),
        }),
      ),
    ).toBe(false);
  });

  it("stays true when discovery only declares the explore window", () => {
    const next = applyDiscoveredModelLimits(
      baseConfig(),
      new Map([["explore-model", limits({ inputTokens: 8192, effectiveTokens: 8192 })]]),
    );
    expect(next.exploreWindow.tokens).toBe(8192);
    expect(next.planWindow.tokens).toBeNull();
    expect(planningWindowUnresolved(next)).toBe(true);
  });

  it("becomes false once discovery declares the plan window", () => {
    const next = applyDiscoveredModelLimits(
      baseConfig(),
      new Map([["plan-model", limits({ totalTokens: 4096, effectiveTokens: 4096 })]]),
    );
    expect(next.planWindow.tokens).toBe(4096);
    expect(planningWindowUnresolved(next)).toBe(false);
  });
});

describe("discoverModelLimits", () => {
  const originalFetch = globalThis.fetch;
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    warn.mockRestore();
    vi.restoreAllMocks();
  });

  function mockJson(status: number, payload: unknown) {
    globalThis.fetch = vi.fn(async () => ({
      ok: status >= 200 && status < 300,
      status,
      json: async () => payload,
    })) as unknown as typeof fetch;
  }

  it("fetches /models with the bearer token and filters to requested models", async () => {
    mockJson(200, { data: [{ id: "plan-model", max_input_tokens: 4096 }, { id: "other", max_input_tokens: 8192 }] });
    const result = await discoverModelLimits({
      baseUrl: "https://llm.example.com/v1",
      apiKey: API_KEY,
      timeoutMs: 5000,
      models: ["plan-model", "explore-model"],
    });
    expect(result.get("plan-model")?.effectiveTokens).toBe(4096);
    expect(result.has("other")).toBe(false);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    const [url, init] = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(url).toBe("https://llm.example.com/v1/models");
    expect(init.headers.Authorization).toBe(`Bearer ${API_KEY}`);
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("returns an empty map on non-2xx without logging body or key", async () => {
    globalThis.fetch = vi.fn(async () => ({
      ok: false,
      status: 503,
      json: async () => ({ error: "BODY-MARKER-SECRET" }),
    })) as unknown as typeof fetch;
    const result = await discoverModelLimits({
      baseUrl: "https://llm.example.com/v1",
      apiKey: API_KEY,
      timeoutMs: 5000,
      models: ["plan-model"],
    });
    expect(result.size).toBe(0);
    expect(warn).toHaveBeenCalledTimes(1);
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).toContain("llm.example.com");
    expect(logged).toContain("503");
    expect(logged).not.toContain(API_KEY);
    expect(logged).not.toContain("BODY-MARKER-SECRET");
  });

  it("returns an empty map on network error without logging the error message", async () => {
    globalThis.fetch = vi.fn(async () => {
      throw new TypeError(`fetch failed for ${API_KEY}`);
    }) as unknown as typeof fetch;
    const result = await discoverModelLimits({
      baseUrl: "https://llm.example.com/v1",
      apiKey: API_KEY,
      timeoutMs: 5000,
      models: ["plan-model"],
    });
    expect(result.size).toBe(0);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(API_KEY);
    expect(JSON.stringify(warn.mock.calls)).toContain("TypeError");
  });

  it("returns an empty map on timeout abort", async () => {
    globalThis.fetch = vi.fn(
      (_url: string, init: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          init.signal.addEventListener("abort", () => {
            const error = new Error("aborted");
            error.name = "AbortError";
            reject(error);
          });
        }),
    ) as unknown as typeof fetch;
    const result = await discoverModelLimits({
      baseUrl: "https://llm.example.com/v1",
      apiKey: API_KEY,
      timeoutMs: 20,
      models: ["plan-model"],
    });
    expect(result.size).toBe(0);
    expect(JSON.stringify(warn.mock.calls)).toContain("AbortError");
    expect(JSON.stringify(warn.mock.calls)).not.toContain(API_KEY);
  });

  it("returns an empty map on malformed JSON", async () => {
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => {
        throw new SyntaxError("Unexpected token");
      },
    })) as unknown as typeof fetch;
    const result = await discoverModelLimits({
      baseUrl: "https://llm.example.com/v1",
      apiKey: API_KEY,
      timeoutMs: 5000,
      models: ["plan-model"],
    });
    expect(result.size).toBe(0);
    expect(JSON.stringify(warn.mock.calls)).toContain("SyntaxError");
  });
});

const MANAGED_ENV_KEYS = [
  "DISPATCH_HOSTED_GROOMER_ENABLED",
  "DISPATCH_LLM_BASE_URL",
  "DISPATCH_LLM_API_KEY",
  "DISPATCH_GROOMER_MODEL",
  "DISPATCH_GROOMER_MODEL_LIMIT_DISCOVERY",
  "DISPATCH_GROOMER_MODEL_LIMIT_DISCOVERY_TIMEOUT_MS",
];

describe("model-limit discovery config parsing", () => {
  beforeEach(() => {
    for (const key of MANAGED_ENV_KEYS) delete process.env[key];
  });

  afterAll(() => {
    for (const key of MANAGED_ENV_KEYS) delete process.env[key];
  });

  function enabledEnv() {
    process.env.DISPATCH_HOSTED_GROOMER_ENABLED = "true";
    process.env.DISPATCH_LLM_BASE_URL = "https://llm.example.com";
    process.env.DISPATCH_LLM_API_KEY = "test-key";
    process.env.DISPATCH_GROOMER_MODEL = "gpt-4o-mini";
  }

  it("defaults to disabled with a 5000ms timeout, including when disabled", () => {
    expect(getHostedGroomerConfig().modelLimitDiscovery).toEqual({ enabled: false, timeoutMs: 5000 });
    enabledEnv();
    expect(getHostedGroomerConfig().modelLimitDiscovery).toEqual({ enabled: false, timeoutMs: 5000 });
  });

  it("parses enabled and a bad timeout falls back to 5000", () => {
    enabledEnv();
    process.env.DISPATCH_GROOMER_MODEL_LIMIT_DISCOVERY = "true";
    expect(getHostedGroomerConfig().modelLimitDiscovery).toEqual({ enabled: true, timeoutMs: 5000 });
    process.env.DISPATCH_GROOMER_MODEL_LIMIT_DISCOVERY_TIMEOUT_MS = "abc";
    expect(getHostedGroomerConfig().modelLimitDiscovery?.timeoutMs).toBe(5000);
    process.env.DISPATCH_GROOMER_MODEL_LIMIT_DISCOVERY_TIMEOUT_MS = "9999";
    expect(getHostedGroomerConfig().modelLimitDiscovery?.timeoutMs).toBe(9999);
  });

  it("caps the discovery timeout at 30000 and floors it at 1000", () => {
    enabledEnv();
    process.env.DISPATCH_GROOMER_MODEL_LIMIT_DISCOVERY = "1";
    process.env.DISPATCH_GROOMER_MODEL_LIMIT_DISCOVERY_TIMEOUT_MS = "60000";
    expect(getHostedGroomerConfig().modelLimitDiscovery?.timeoutMs).toBe(30_000);
    process.env.DISPATCH_GROOMER_MODEL_LIMIT_DISCOVERY_TIMEOUT_MS = "999";
    expect(getHostedGroomerConfig().modelLimitDiscovery?.timeoutMs).toBe(1000);
  });
});
