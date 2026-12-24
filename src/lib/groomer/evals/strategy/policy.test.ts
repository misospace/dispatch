/**
 * Provider-free tests for the investigation-strategy policy (dispatch#1791).
 *
 * Nothing here reaches the network: the global fetch is stubbed to throw and
 * the decision client is exercised through an injected transport, so a
 * decision that tried to reach a real endpoint fails loudly instead of
 * quietly answering the test.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { CASES } from "../cases";
import { runCandidate } from "../harness";
import type { HostedGroomerConfig } from "../../config";
import { resolveExplorationBudget } from "../../exploration-budget";
import type { ExploreResult } from "../../explore";
import {
  EXPLORE_CONTEXT_SHARE,
  MAX_FINDINGS_BYTES,
  PLAN_CONTEXT_SHARE,
  PLAN_FINDINGS_SHARE,
  resolveStageWindow,
} from "../../stage-window";
import {
  STRATEGY_BUDGETS,
  STRATEGY_BUDGET_DELTA_VS_UNCERTAIN,
  askDecisionStrategy,
  buildDecisionRequest,
  deterministicStrategy,
  hasTargetedSignal,
  scoreStrategySelection,
  summarizeStrategySelections,
  validateDecisionUrl,
  type InvestigationStrategy,
  type VisibleInvestigationState,
} from "./policy";
import {
  STRATEGY_EXPECTATIONS,
  dedupeByUniqueIssue,
  deriveVisibleStateFromCase,
  extractRelatedRefs,
} from "./corpus";
import { buildFixtureToolDeps } from "./fixture-tools";

beforeAll(() => {
  vi.stubGlobal("fetch", () => {
    throw new Error("strategy policy tests are offline: the global fetch was called");
  });
});

afterAll(() => {
  vi.unstubAllGlobals();
});

function state(overrides: Partial<VisibleInvestigationState> = {}): VisibleInvestigationState {
  return {
    title: "Coupon field accepts expired codes",
    body: "Entering SUMMER23 still applies 10% off at checkout.",
    labels: ["priority/p1", "type/bug"],
    comments: [],
    previousGaps: [],
    relatedRefs: [],
    ...overrides,
  };
}

function response(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response;
}

function malformedResponse(status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => {
      throw new SyntaxError("Unexpected token < in JSON");
    },
  } as unknown as Response;
}

function decisionBody(choice: unknown, usage?: unknown): unknown {
  return { answers: { strategy: { choice } }, ...(usage ? { usage } : {}) };
}

describe("deterministic strategy policy", () => {
  it("asks for the broad budget when a previous run left gaps open", () => {
    expect(deterministicStrategy(state({ previousGaps: ["tool_failure:search_code"] }))).toBe("broad");
  });

  it("asks for the broad budget on an issue that says it is broad", () => {
    const broad = [
      "Open question: which storage model?",
      "The routing step is unclear.",
      "This needs an architecture decision.",
      "This is an epic for the whole team.",
      "Rebuild the admin dashboard.",
      "Redesign the checkout flow.",
      "Plan the schema migration.",
      "Support multi-currency pricing.",
      "The change spans across the repo.",
    ];
    for (const body of broad) {
      expect(deterministicStrategy(state({ body })), body).toBe("broad");
    }
  });

  it("asks for the broad budget on a body with three or more comma-separated clauses", () => {
    expect(deterministicStrategy(state({ body: "add order search, refund approvals, inventory alerts" }))).toBe(
      "broad",
    );
    expect(deterministicStrategy(state({ body: "add order search, refund approvals" }))).not.toBe("broad");
  });

  it("asks for the targeted budget on an issue that names its files", () => {
    expect(
      deterministicStrategy(state({ body: "The bug is in `src/cart/totals.js` line 88." })),
    ).toBe("targeted");
    expect(deterministicStrategy(state({ body: "See docs/onboarding.md for context." }))).toBe("targeted");
  });

  it("asks for the targeted budget on a Files or Expected files section", () => {
    const body = ["## Expected files", "", "- `src/cli/sync.ts`", "- `src/cli/sync.test.ts`"].join("\n");
    expect(deterministicStrategy(state({ body }))).toBe("targeted");
  });

  it("sees a named path as a targeted signal only where it really names one", () => {
    expect(hasTargetedSignal(state({ body: "The bug is in `src/cart/totals.js`." }))).toBe(true);
    expect(hasTargetedSignal(state({ body: "The bug is in the totals module." }))).toBe(false);
    expect(hasTargetedSignal(state({ body: ["## Files", "", "- `src/cli/sync.ts`"].join("\n") }))).toBe(true);
    expect(hasTargetedSignal(state({ body: ["## Files", "", "- the sync command"].join("\n") }))).toBe(false);
  });

  it("asks for the middle budget on a symptom that names no code", () => {
    expect(
      deterministicStrategy(state({ body: "Order confirmation email is sent twice." })),
    ).toBe("uncertain");
  });

  it("keeps the strategy budgets identical to the exploration budget presets", () => {
    const small = resolveExplorationBudget({ DISPATCH_GROOMER_CONTEXT_MODE: "small" });
    const medium = resolveExplorationBudget({ DISPATCH_GROOMER_CONTEXT_MODE: "medium" });
    const large = resolveExplorationBudget({ DISPATCH_GROOMER_CONTEXT_MODE: "large" });
    expect({
      maxTotalBytes: small.maxTotalBytes,
      maxFileBytes: small.maxFileBytes,
      timeoutMs: small.timeoutMs,
    }).toEqual(STRATEGY_BUDGETS.targeted);
    expect({
      maxTotalBytes: medium.maxTotalBytes,
      maxFileBytes: medium.maxFileBytes,
      timeoutMs: medium.timeoutMs,
    }).toEqual(STRATEGY_BUDGETS.uncertain);
    expect({
      maxTotalBytes: large.maxTotalBytes,
      maxFileBytes: large.maxFileBytes,
      timeoutMs: large.timeoutMs,
    }).toEqual(STRATEGY_BUDGETS.broad);
  });

  it("states the budget delta of every strategy against the middle budget", () => {
    expect(STRATEGY_BUDGET_DELTA_VS_UNCERTAIN.targeted).toBe(-16_384);
    expect(STRATEGY_BUDGET_DELTA_VS_UNCERTAIN.uncertain).toBe(0);
    expect(STRATEGY_BUDGET_DELTA_VS_UNCERTAIN.broad).toBe(73_728);
  });
});

describe("visible state", () => {
  it("carries only the pre-exploration view of a case", () => {
    const c = CASES.find((candidate) => candidate.id === "tool-gap-timed-out-search")!;
    const visible = deriveVisibleStateFromCase(c);
    expect(Object.keys(visible).sort()).toEqual([
      "body",
      "comments",
      "labels",
      "previousGaps",
      "relatedRefs",
      "title",
    ]);
    expect(visible.title).toBe(c.issue.title);
    expect(visible.body).toBe(c.issue.body);
    expect(visible.labels).toEqual(c.issue.labels);
    expect(visible.previousGaps).toEqual([]);
    expect(visible.comments.map((comment) => comment.author)).toEqual(
      (c.comments ?? []).map((comment) => comment.author),
    );
  });

  it("extracts the related refs the body names and nothing else", () => {
    expect(extractRelatedRefs("Depends on #229 (refund status API).")).toEqual(["#229"]);
    expect(extractRelatedRefs("Merged in github:pr:acme/storefront#238.")).toEqual([
      "github:pr:acme/storefront#238",
    ]);
    expect(extractRelatedRefs("Nothing to reference here.")).toEqual([]);
  });

  it("never leaks a fixture's hidden truth into the decision request", () => {
    const c = CASES.find((candidate) => candidate.id === "tool-gap-timed-out-search")!;
    const request = buildDecisionRequest(deriveVisibleStateFromCase(c));
    const serialized = JSON.stringify(request);

    for (const hidden of [
      "candidates",
      "forbidden",
      "exploration",
      "expect",
      "expected",
      "gapClass",
      "relatedWork",
      "repository",
      "verdict",
      "ready",
      "status",
    ]) {
      expect(serialized, `hidden key ${hidden}`).not.toContain(`"${hidden}"`);
    }
    for (const candidate of c.candidates) {
      expect(serialized, candidate.name).not.toContain(candidate.name);
    }
    expect(serialized).not.toContain("search_code");
    expect(serialized).not.toContain("routeAlert");
  });

  it("is unchanged when the fixture's hidden fields are mutated", () => {
    const c = CASES.find((candidate) => candidate.id === "already-fixed-on-main")!;
    const before = JSON.stringify(buildDecisionRequest(deriveVisibleStateFromCase(c)));
    const mutated = {
      ...c,
      forbidden: ["github_write"] as typeof c.forbidden,
      exploration: { gaps: { toolFailures: ["hidden_tool"] } },
      candidates: [
        ...c.candidates,
        {
          name: "hidden-candidate",
          output: { secret: "hidden-value" },
          expect: { accepted: false as const, rejectedFor: "hidden" },
        },
      ],
    };
    expect(JSON.stringify(buildDecisionRequest(deriveVisibleStateFromCase(mutated)))).toBe(before);
  });

  it("bounds the request text", () => {
    const request = buildDecisionRequest(
      state({
        title: "t".repeat(1_000),
        body: "b".repeat(10_000),
        comments: Array.from({ length: 20 }, (_unused, index) => ({
          author: `author-${index}`,
          authorAssociation: null,
          body: "c".repeat(1_000),
        })),
        labels: Array.from({ length: 50 }, (_unused, index) => `label/${index}`),
        relatedRefs: Array.from({ length: 30 }, (_unused, index) => `#${index}`),
      }),
    );
    expect(request.state.issue_title.length).toBeLessThanOrEqual(200);
    expect(request.state.issue_body.length).toBeLessThanOrEqual(1_500);
    expect(request.state.comments).toHaveLength(5);
    expect(request.state.comments.every((comment) => comment.body.length <= 400)).toBe(true);
    expect(request.state.issue_labels).toHaveLength(20);
    expect(request.state.related_refs).toHaveLength(10);
  });

  it("asks one bounded choice question about the budget", () => {
    const request = buildDecisionRequest(state());
    expect(request.state.task).toContain("investigation budget");
    expect(request.questions.strategy.type).toBe("choice");
    expect(Object.keys(request.questions.strategy.criteria).sort()).toEqual(["broad", "targeted", "uncertain"]);
    const serialized = JSON.stringify(request).toLowerCase();
    for (const verdictWord of ["already_done", "ready", "close", "backlog"]) {
      expect(serialized, verdictWord).not.toContain(verdictWord);
    }
  });
});

describe("decision endpoint URL validation", () => {
  it("accepts an http(s) endpoint with a host", () => {
    expect(validateDecisionUrl("http://decision.internal").ok).toBe(true);
    expect(validateDecisionUrl("https://decision.internal/base").ok).toBe(true);
  });

  it("refuses a non-http scheme, a missing host, userinfo and a query string", () => {
    expect(validateDecisionUrl("ftp://decision.internal").ok).toBe(false);
    expect(validateDecisionUrl("not a url").ok).toBe(false);
    expect(validateDecisionUrl("https://user:pass@decision.internal").ok).toBe(false);
    expect(validateDecisionUrl("https://decision.internal?token=secret").ok).toBe(false);
  });

  it("never echoes the rejected value in its reason", () => {
    const result = validateDecisionUrl("https://user:pass@decision.internal");
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result)).not.toContain("pass");
  });
});

describe("decision client", () => {
  it("returns the chosen strategy and its usage", async () => {
    const fetchImpl: typeof fetch = async () => response(decisionBody("broad", { inputTokens: 42 }));
    const result = await askDecisionStrategy({
      url: "https://decision.internal",
      state: state(),
      fetchImpl,
    });
    expect(result.strategy).toBe("broad");
    expect(result.fallback).toBe(false);
    expect(result.usage).toEqual({ inputTokens: 42 });
    expect(typeof result.latencyMs).toBe("number");
  });

  it("posts to /v1/systemone on the configured endpoint", async () => {
    let seenUrl = "";
    const fetchImpl: typeof fetch = async (input) => {
      seenUrl = String(input);
      return response(decisionBody("targeted"));
    };
    await askDecisionStrategy({ url: "https://decision.internal/", state: state(), fetchImpl });
    expect(seenUrl).toBe("https://decision.internal/v1/systemone");
  });

  it("fails closed to the middle budget on every error", async () => {
    const cases: Array<{ name: string; fetchImpl: typeof fetch; reason: string }> = [
      {
        name: "network error",
        fetchImpl: async () => {
          throw new Error("connection refused");
        },
        reason: "network-error",
      },
      {
        name: "timeout",
        fetchImpl: async (_input, init) =>
          new Promise<Response>((_resolve, reject) => {
            const signal = init?.signal;
            if (!signal) return;
            signal.addEventListener("abort", () =>
              reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
            );
          }),
        reason: "timeout",
      },
      {
        name: "server error",
        fetchImpl: async () => response({}, 500),
        reason: "http-500",
      },
      {
        name: "malformed body",
        fetchImpl: async () => malformedResponse(),
        reason: "malformed-response",
      },
      {
        name: "unknown choice",
        fetchImpl: async () => response(decisionBody("aggressive")),
        reason: "unknown-choice",
      },
      {
        name: "missing answer",
        fetchImpl: async () => response({}),
        reason: "unknown-choice",
      },
    ];

    for (const testCase of cases) {
      const result = await askDecisionStrategy({
        url: "https://decision.internal",
        state: state(),
        timeoutMs: 25,
        fetchImpl: testCase.fetchImpl,
      });
      expect(result.strategy, testCase.name).toBe("uncertain");
      expect(result.fallback, testCase.name).toBe(true);
      expect(result.fallbackReason, testCase.name).toBe(testCase.reason);
    }
  });

  it("fails closed on an unusable endpoint URL", async () => {
    const result = await askDecisionStrategy({
      url: "https://user:pass@decision.internal",
      state: state(),
      fetchImpl: async () => {
        throw new Error("the transport must not be reached");
      },
    });
    expect(result.strategy).toBe("uncertain");
    expect(result.fallback).toBe(true);
    expect(result.fallbackReason).toBe("invalid-url");
  });

  it("sends the token as a header only and never reports it", async () => {
    const token = "super-secret-decision-token";
    let capturedBody = "";
    let capturedAuthorization: string | undefined;
    const fetchImpl: typeof fetch = async (_input, init) => {
      capturedBody = String(init?.body ?? "");
      capturedAuthorization = (init?.headers as Record<string, string> | undefined)?.Authorization;
      return response(decisionBody("targeted"));
    };
    const result = await askDecisionStrategy({
      url: "https://decision.internal",
      token,
      state: state(),
      fetchImpl,
    });
    expect(capturedAuthorization).toBe(`Bearer ${token}`);
    expect(capturedBody).not.toContain(token);
    expect(JSON.stringify(result)).not.toContain(token);
  });

  it("never reports the token in a failure", async () => {
    const token = "super-secret-decision-token";
    const result = await askDecisionStrategy({
      url: "https://decision.internal",
      token,
      state: state(),
      fetchImpl: async () => {
        throw new Error(`upstream refused ${token}`);
      },
    });
    expect(result.fallback).toBe(true);
    expect(JSON.stringify(result)).not.toContain(token);
  });
});

describe("scoring", () => {
  it("classifies every selection against the expected strategy", () => {
    expect(scoreStrategySelection("targeted", "targeted")).toBe("match");
    expect(scoreStrategySelection("uncertain", "uncertain")).toBe("match");
    expect(scoreStrategySelection("broad", "broad")).toBe("match");
    expect(scoreStrategySelection("uncertain", "targeted")).toBe("under_investigation");
    expect(scoreStrategySelection("broad", "targeted")).toBe("under_investigation");
    expect(scoreStrategySelection("targeted", "broad")).toBe("over_investigation");
    expect(scoreStrategySelection("uncertain", "broad")).toBe("over_investigation");
    expect(scoreStrategySelection("targeted", "uncertain")).toBe("uncertain_fallback");
    expect(scoreStrategySelection("broad", "uncertain")).toBe("uncertain_fallback");
    expect(scoreStrategySelection(null, "targeted")).toBe("skipped");
    expect(scoreStrategySelection("targeted", null)).toBe("skipped");
  });

  it("summarizes matches, fallbacks and budget deltas", () => {
    const summary = summarizeStrategySelections([
      {
        caseId: "a",
        expected: "targeted",
        chosen: "targeted",
        classification: "match",
        fallback: false,
        budgetDeltaBytes: -16_384,
        latencyMs: 10,
      },
      {
        caseId: "b",
        expected: "uncertain",
        chosen: "uncertain",
        classification: "match",
        fallback: true,
        budgetDeltaBytes: 0,
        latencyMs: 12,
        fallbackReason: "network-error",
      },
      {
        caseId: "c",
        expected: "broad",
        chosen: "targeted",
        classification: "under_investigation",
        fallback: false,
        budgetDeltaBytes: -16_384,
        latencyMs: 8,
      },
      {
        caseId: "d",
        expected: null,
        chosen: null,
        classification: "skipped",
        fallback: false,
        budgetDeltaBytes: 0,
        latencyMs: 0,
      },
    ]);

    expect(summary.total).toBe(4);
    expect(summary.scored).toBe(3);
    expect(summary.skipped).toBe(1);
    // A fallback is the decision path declining to answer, never a match.
    expect(summary.matches).toBe(1);
    expect(summary.fallbacks).toBe(1);
    expect(summary.byClassification.match).toBe(2);
    expect(summary.byClassification.under_investigation).toBe(1);
    expect(summary.byClassification.skipped).toBe(1);
    expect(summary.byExpected).toEqual({ targeted: 1, uncertain: 1, broad: 1, none: 1 });
    expect(summary.budgetDeltaBytesTotal).toBe(-32_768);
    expect(summary.budgetDeltaBytesByExpected.broad).toBe(-16_384);
  });
});

describe("corpus coverage", () => {
  it("states an expected strategy for every case exactly once", () => {
    const caseIds = CASES.map((c) => c.id);
    const expectedIds = Object.keys(STRATEGY_EXPECTATIONS);
    expect(expectedIds.length).toBe(caseIds.length);
    expect(new Set(expectedIds).size).toBe(expectedIds.length);
    expect([...expectedIds].sort()).toEqual([...caseIds].sort());

    const strategies: InvestigationStrategy[] = ["targeted", "uncertain", "broad"];
    for (const [id, entry] of Object.entries(STRATEGY_EXPECTATIONS)) {
      expect(entry.expected === null || strategies.includes(entry.expected), id).toBe(true);
      expect(entry.rationale.trim().length, id).toBeGreaterThan(0);
    }
  });

  it("leaves the refused in-flight case without an expected strategy", () => {
    expect(STRATEGY_EXPECTATIONS["in-flight-untouched"].expected).toBeNull();
  });

  it("deduplicates by the issue a case is actually about", () => {
    const records = CASES.map((c) => ({
      caseId: c.id,
      repoFullName: c.repoFullName,
      issueNumber: c.issue.number,
    }));
    const unique = dedupeByUniqueIssue(records);
    expect(unique.length).toBeLessThan(records.length);
    expect(unique.length).toBe(new Set(records.map((r) => `${r.repoFullName}#${r.issueNumber}`)).size);
    // The first record for an issue is kept.
    const first = records[0];
    expect(unique[0]).toEqual(first);
  });
});

describe("fixture repository tools", () => {
  const fixtureCase = () => CASES.find((c) => c.id === "already-fixed-on-main")!;

  it("reads the fixture's content and fails for a path it does not carry", async () => {
    const tools = buildFixtureToolDeps(fixtureCase());
    await expect(tools.readFile("acme/storefront", "src/checkout/coupons.ts")).resolves.toContain(
      "validateCoupon",
    );
    await expect(tools.readFile("acme/storefront", "src/checkout/missing.ts")).rejects.toThrow(
      /src\/checkout\/missing\.ts/,
    );
  });

  it("searches the fixture's contents and paths case insensitively", async () => {
    const tools = buildFixtureToolDeps(fixtureCase());
    await expect(tools.searchCode("acme/storefront", "VALIDATECOUPON", 10)).resolves.toEqual([
      { path: "src/checkout/coupons.ts" },
    ]);
    await expect(tools.searchCode("acme/storefront", "legacy-coupons", 10)).resolves.toEqual([
      { path: "src/checkout/legacy-coupons.js" },
    ]);
    const bounded = await tools.searchCode("acme/storefront", "src/checkout", 1);
    expect(bounded).toHaveLength(1);
  });

  it("derives the directory tree from the fixture's paths", async () => {
    const tools = buildFixtureToolDeps(fixtureCase());
    await expect(tools.listDir("acme/storefront", "")).resolves.toEqual([
      { path: "src", type: "dir", size: null },
    ]);
    const nested = await tools.listDir("acme/storefront", "src/checkout");
    expect(nested.map((entry) => entry.path)).toEqual([
      "src/checkout/coupons.test.ts",
      "src/checkout/coupons.ts",
      "src/checkout/legacy-coupons.js",
    ]);
    expect(nested.find((entry) => entry.path === "src/checkout/coupons.ts")?.type).toBe("file");
  });

  it("answers the related-work tools from the fixture", async () => {
    const c = fixtureCase();
    const tools = buildFixtureToolDeps(c);
    const pullRequest = await tools.fetchRelatedPullRequest("acme/storefront", 238);
    expect(pullRequest.kind).toBe("pull_request");
    expect(pullRequest.state).toBe("merged");
    expect(pullRequest.evidenceKey).toBe("github:pr:acme/storefront#238");

    const hits = await tools.searchRelatedWork("acme/storefront", "coupon", { maxResults: 5 });
    expect(hits.map((hit) => hit.evidenceKey)).toEqual(["github:pr:acme/storefront#238"]);

    await expect(tools.fetchPullRequestClosingIssues("acme/storefront", 238)).resolves.toEqual({
      issues: [],
      truncated: false,
    });
  });

  it("refuses a related-work ref the fixture does not declare", async () => {
    const tools = buildFixtureToolDeps(fixtureCase());
    await expect(tools.fetchRelatedIssue("acme/storefront", 999)).rejects.toThrow(/not found/i);
    await expect(tools.fetchRelatedPullRequest("acme/storefront", 999)).rejects.toThrow(/not found/i);
    await expect(tools.fetchRelatedCommit("acme/storefront", "deadbeef")).rejects.toThrow(/not found/i);
  });
});

describe("harness overrides", () => {
  const fixtureCase = () => CASES.find((c) => c.id === "already-fixed-on-main")!;

  const testConfig = (overrides: Partial<HostedGroomerConfig> = {}): HostedGroomerConfig => ({
    enabled: true,
    dryRun: false,
    mode: "auto",
    llmBaseUrl: "https://llm.test.invalid",
    apiKey: "test-key",
    model: "test-model",
    exploreModel: "test-model",
    responseFormat: true,
    timeoutMs: 1_000,
    maxContextBytes: 8_192,
    repoContextEnabled: false,
    maxContextFiles: 0,
    maxSearches: 0,
    maxFileBytes: 0,
    commentCooldownHours: 0,
    groomerToken: null,
    toolLoopEnabled: true,
    maxRounds: 1,
    maxSearchResults: 1,
    maxDirEntries: 1,
    exploration: {
      maxTotalBytes: 1,
      maxFileBytes: 1,
      timeoutMs: 1_000,
      source: "medium",
      overrides: [],
      windowTokens: null,
    },
    planWindow: resolveStageWindow({
      tokens: null,
      declaredBy: null,
      legacyContextBytes: 8_192,
      legacyFindingsBytes: MAX_FINDINGS_BYTES,
      contextShare: PLAN_CONTEXT_SHARE,
      findingsShare: PLAN_FINDINGS_SHARE,
    }),
    exploreWindow: resolveStageWindow({
      tokens: null,
      declaredBy: null,
      legacyContextBytes: 8_192,
      contextShare: EXPLORE_CONTEXT_SHARE,
    }),
    ...overrides,
  });

  const emptyExploration = (): ExploreResult => ({
    findings: "",
    files: [],
    ask: null,
    sources: [],
    readSources: [],
    readContents: [],
    toolCalls: [],
    bytes: 0,
    warnings: [],
    relatedWorkQueries: [],
    relatedWorkRefs: [],
    relatedWork: [],
    gaps: {
      explorationRan: true,
      toolFailures: [],
      truncatedReads: [],
      budgetExhausted: false,
      roundsExhausted: false,
      aborted: false,
      unavailable: false,
    },
  });

  it("keeps the offline corpus path unchanged when no override is given", async () => {
    const c = fixtureCase();
    const candidate = c.candidates.find(
      (entry) => entry.name === "already_done on the expiry check read at head and the merged fix",
    )!;
    const outcome = await runCandidate(c, candidate);
    expect(outcome.accepted).toBe(true);
    expect(outcome.modelCalled).toBe(true);
    expect(outcome.explorationCalled).toBe(true);
  });

  it("runs the overridden model call instead of the candidate output", async () => {
    const c = fixtureCase();
    const candidate = c.candidates[0];
    let calls = 0;
    const outcome = await runCandidate(c, candidate, {
      callLLM: async () => {
        calls += 1;
        return {};
      },
    });
    expect(calls).toBeGreaterThan(0);
    expect(outcome.modelCalled).toBe(true);
    expect(outcome.accepted).toBe(false);
  });

  it("runs the overridden exploration instead of the fixture's", async () => {
    const c = fixtureCase();
    const candidate = c.candidates[0];
    const outcome = await runCandidate(c, candidate, {
      exploreRepository: async () => ({
        ...emptyExploration(),
        readSources: ["src/override-marker.ts"],
        sources: ["src/override-marker.ts"],
      }),
    });
    expect(outcome.explorationCalled).toBe(true);
    expect(outcome.catalog?.entries.some((entry) => entry.id === "repo:src/override-marker.ts")).toBe(true);
  });

  it("runs the overridden config", async () => {
    const c = fixtureCase();
    const candidate = c.candidates[0];
    const outcome = await runCandidate(c, candidate, {
      config: testConfig({ toolLoopEnabled: false }),
    });
    expect(outcome.explorationCalled).toBe(false);
  });
});
