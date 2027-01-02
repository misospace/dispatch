import { describe, expect, it, beforeEach, afterAll, vi } from "vitest";
import { getHostedGroomerConfig } from "./config";
import { MAX_FINDINGS_BYTES } from "./stage-window";

// The env keys this suite mutates. Cleared BEFORE each test and AFTER the
// last one: this file runs in the shared `jsdom-shared` (vmThreads, non-
// isolated) worker, so a value left set at file end leaks into whatever suite
// the scheduler places next in the same worker — e.g. a leaked
// `DISPATCH_LLM_BASE_URL` silently changes another suite's config resolution.
const MANAGED_ENV_KEYS = [
  "DISPATCH_HOSTED_GROOMER_ENABLED",
  "DISPATCH_LLM_BASE_URL",
  "DISPATCH_LLM_API_KEY",
  "DISPATCH_GROOMER_MODEL",
  "DISPATCH_GROOMER_TIMEOUT_MS",
  "DISPATCH_GROOMER_MAX_CONTEXT_BYTES",
  "DISPATCH_GROOMER_DRY_RUN",
  "DISPATCH_GROOMER_MODE",
  "DISPATCH_LLM_RESPONSE_FORMAT",
  "DISPATCH_GROOMER_REPO_CONTEXT_ENABLED",
  "DISPATCH_GROOMER_MAX_CONTEXT_FILES",
  "DISPATCH_GROOMER_MAX_SEARCHES",
  "DISPATCH_GROOMER_MAX_FILE_BYTES",
  "DISPATCH_GROOMER_COMMENT_COOLDOWN_HOURS",
  "DISPATCH_GROOMER_TOKEN",
  "DISPATCH_GROOMER_TRUSTED_LOGINS",
  "DISPATCH_GROOMER_EXTERNAL_REPLIES",
  "DISPATCH_GROOMER_EXPLORE_MODEL",
  "DISPATCH_GROOMER_EXPLORE_MODEL_CONTEXT_TOKENS",
  "DISPATCH_GROOMER_MODEL_CONTEXT_TOKENS",
  "DISPATCH_GROOMER_REASONING_EFFORT",
  "DISPATCH_GROOMER_EXPLORE_REASONING_EFFORT",
  "DISPATCH_GROOMER_MODEL_LIMIT_DISCOVERY",
  "DISPATCH_GROOMER_MODEL_LIMIT_DISCOVERY_TIMEOUT_MS",
];

function clearManagedEnv() {
  for (const key of MANAGED_ENV_KEYS) delete process.env[key];
}

describe("groomer config", () => {
  beforeEach(() => {
    clearManagedEnv();
  });

  afterAll(() => {
    clearManagedEnv();
  });

  it("is disabled by default and includes safe external-reply defaults", () => {
    const config = getHostedGroomerConfig();
    expect(config.enabled).toBe(false);
    expect(config.trustedLogins).toEqual([]);
    expect(config.externalReplyPolicy).toBe("pending");
  });

  it("is dry-run by default when enabled", () => {
    process.env.DISPATCH_HOSTED_GROOMER_ENABLED = "true";
    process.env.DISPATCH_LLM_BASE_URL = "https://llm.example.com";
    process.env.DISPATCH_LLM_API_KEY = "test-key";
    process.env.DISPATCH_GROOMER_MODEL = "gpt-4o-mini";
    const config = getHostedGroomerConfig();
    expect(config.enabled).toBe(true);
    expect(config.dryRun).toBe(true);
  });

  it("enables when DISPATCH_HOSTED_GROOMER_ENABLED is true", () => {
    process.env.DISPATCH_HOSTED_GROOMER_ENABLED = "true";
    process.env.DISPATCH_LLM_BASE_URL = "https://llm.example.com";
    process.env.DISPATCH_LLM_API_KEY = "test-key";
    process.env.DISPATCH_GROOMER_MODEL = "gpt-4o-mini";
    const config = getHostedGroomerConfig();
    expect(config.enabled).toBe(true);
  });

  it("stays disabled when enabled is 0", () => {
    process.env.DISPATCH_HOSTED_GROOMER_ENABLED = "0";
    const config = getHostedGroomerConfig();
    expect(config.enabled).toBe(false);
  });

  it("stays disabled when enabled is false", () => {
    process.env.DISPATCH_HOSTED_GROOMER_ENABLED = "false";
    const config = getHostedGroomerConfig();
    expect(config.enabled).toBe(false);
  });

  it("stays disabled when enabled is empty string", () => {
    process.env.DISPATCH_HOSTED_GROOMER_ENABLED = "";
    const config = getHostedGroomerConfig();
    expect(config.enabled).toBe(false);
  });

  it("sends response_format by default", () => {
    process.env.DISPATCH_HOSTED_GROOMER_ENABLED = "true";
    process.env.DISPATCH_LLM_BASE_URL = "https://llm.example.com";
    process.env.DISPATCH_LLM_API_KEY = "test-key";
    process.env.DISPATCH_GROOMER_MODEL = "gpt-4o-mini";
    expect(getHostedGroomerConfig().responseFormat).toBe(true);
  });

  it("reads responseFormat=false when explicitly set", () => {
    process.env.DISPATCH_HOSTED_GROOMER_ENABLED = "true";
    process.env.DISPATCH_LLM_BASE_URL = "https://llm.example.com";
    process.env.DISPATCH_LLM_API_KEY = "test-key";
    process.env.DISPATCH_GROOMER_MODEL = "gpt-4o-mini";
    process.env.DISPATCH_LLM_RESPONSE_FORMAT = "false";
    expect(getHostedGroomerConfig().responseFormat).toBe(false);
  });

  it("reads dryRun=false when explicitly set", () => {
    process.env.DISPATCH_HOSTED_GROOMER_ENABLED = "true";
    process.env.DISPATCH_LLM_BASE_URL = "https://llm.example.com";
    process.env.DISPATCH_LLM_API_KEY = "test-key";
    process.env.DISPATCH_GROOMER_MODEL = "gpt-4o-mini";
    process.env.DISPATCH_GROOMER_DRY_RUN = "false";
    const config = getHostedGroomerConfig();
    expect(config.dryRun).toBe(false);
  });

  it("reads dryRun=true when explicitly set", () => {
    process.env.DISPATCH_HOSTED_GROOMER_ENABLED = "true";
    process.env.DISPATCH_LLM_BASE_URL = "https://llm.example.com";
    process.env.DISPATCH_LLM_API_KEY = "test-key";
    process.env.DISPATCH_GROOMER_MODEL = "gpt-4o-mini";
    process.env.DISPATCH_GROOMER_DRY_RUN = "true";
    const config = getHostedGroomerConfig();
    expect(config.dryRun).toBe(true);
  });

  it("maps an unset mode from the legacy dry-run boolean (#1542)", () => {
    process.env.DISPATCH_HOSTED_GROOMER_ENABLED = "true";
    process.env.DISPATCH_LLM_BASE_URL = "https://llm.example.com";
    process.env.DISPATCH_LLM_API_KEY = "test-key";
    process.env.DISPATCH_GROOMER_MODEL = "gpt-4o-mini";
    expect(getHostedGroomerConfig().mode).toBe("observe");
    process.env.DISPATCH_GROOMER_DRY_RUN = "false";
    expect(getHostedGroomerConfig().mode).toBe("auto");
    expect(getHostedGroomerConfig().dryRun).toBe(false);
  });

  it("an explicit mode wins over the dry-run boolean (#1542)", () => {
    process.env.DISPATCH_HOSTED_GROOMER_ENABLED = "true";
    process.env.DISPATCH_LLM_BASE_URL = "https://llm.example.com";
    process.env.DISPATCH_LLM_API_KEY = "test-key";
    process.env.DISPATCH_GROOMER_MODEL = "gpt-4o-mini";
    process.env.DISPATCH_GROOMER_MODE = "auto";
    process.env.DISPATCH_GROOMER_DRY_RUN = "true";
    let config = getHostedGroomerConfig();
    expect(config.mode).toBe("auto");
    expect(config.dryRun).toBe(false);
    process.env.DISPATCH_GROOMER_MODE = "observe";
    process.env.DISPATCH_GROOMER_DRY_RUN = "false";
    config = getHostedGroomerConfig();
    expect(config.mode).toBe("observe");
    expect(config.dryRun).toBe(true);
  });

  it("an unrecognized mode warns once and falls back to the dry-run mapping (#1542)", () => {
    process.env.DISPATCH_HOSTED_GROOMER_ENABLED = "true";
    process.env.DISPATCH_LLM_BASE_URL = "https://llm.example.com";
    process.env.DISPATCH_LLM_API_KEY = "test-key";
    process.env.DISPATCH_GROOMER_MODEL = "gpt-4o-mini";
    process.env.DISPATCH_GROOMER_MODE = "shadow";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const config = getHostedGroomerConfig();
      expect(config.mode).toBe("observe");
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toContain("DISPATCH_GROOMER_MODE");
    } finally {
      warn.mockRestore();
    }
  });

  it("a disabled groomer reports mode off", () => {
    const config = getHostedGroomerConfig();
    expect(config.enabled).toBe(false);
    expect(config.mode).toBe("off");
    expect(config.dryRun).toBe(true);
  });

  it("reads llmBaseUrl from env", () => {
    process.env.DISPATCH_HOSTED_GROOMER_ENABLED = "true";
    process.env.DISPATCH_LLM_BASE_URL = "https://custom.llm/api";
    process.env.DISPATCH_LLM_API_KEY = "test-key";
    process.env.DISPATCH_GROOMER_MODEL = "gpt-4o-mini";
    const config = getHostedGroomerConfig();
    expect(config.llmBaseUrl).toBe("https://custom.llm/api");
  });

  it("reads apiKey from env", () => {
    process.env.DISPATCH_HOSTED_GROOMER_ENABLED = "true";
    process.env.DISPATCH_LLM_BASE_URL = "https://llm.example.com";
    process.env.DISPATCH_LLM_API_KEY = "sk-custom-key-123";
    process.env.DISPATCH_GROOMER_MODEL = "gpt-4o-mini";
    const config = getHostedGroomerConfig();
    expect(config.apiKey).toBe("sk-custom-key-123");
  });

  it("reads model from env", () => {
    process.env.DISPATCH_HOSTED_GROOMER_ENABLED = "true";
    process.env.DISPATCH_LLM_BASE_URL = "https://llm.example.com";
    process.env.DISPATCH_LLM_API_KEY = "test-key";
    process.env.DISPATCH_GROOMER_MODEL = "gpt-4o-mini";
    const config = getHostedGroomerConfig();
    expect(config.model).toBe("gpt-4o-mini");
  });

  it("throws when enabled but missing model", () => {
    process.env.DISPATCH_HOSTED_GROOMER_ENABLED = "true";
    process.env.DISPATCH_LLM_BASE_URL = "https://llm.example.com";
    process.env.DISPATCH_LLM_API_KEY = "test-key";
    expect(() => getHostedGroomerConfig()).toThrow(/model/i);
  });

  it("reads timeoutMs from env", () => {
    process.env.DISPATCH_HOSTED_GROOMER_ENABLED = "true";
    process.env.DISPATCH_LLM_BASE_URL = "https://llm.example.com";
    process.env.DISPATCH_LLM_API_KEY = "test-key";
    process.env.DISPATCH_GROOMER_MODEL = "gpt-4o-mini";
    process.env.DISPATCH_GROOMER_TIMEOUT_MS = "30000";
    const config = getHostedGroomerConfig();
    expect(config.timeoutMs).toBe(30000);
  });

  it("env override DISPATCH_GROOMER_TIMEOUT_MS wins over scaled default", () => {
    process.env.DISPATCH_HOSTED_GROOMER_ENABLED = "true";
    process.env.DISPATCH_LLM_BASE_URL = "https://llm.example.com";
    process.env.DISPATCH_LLM_API_KEY = "test-key";
    process.env.DISPATCH_GROOMER_MODEL = "gpt-4o-mini";
    process.env.DISPATCH_GROOMER_MAX_CONTEXT_BYTES = "16384";
    // Without override, 16KB would yield 140000. Override to 45000 should win.
    process.env.DISPATCH_GROOMER_TIMEOUT_MS = "45000";
    const config = getHostedGroomerConfig();
    expect(config.timeoutMs).toBe(45000);
  });

  it("falls back to the scaled default for a malformed DISPATCH_GROOMER_TIMEOUT_MS (#1914)", () => {
    process.env.DISPATCH_HOSTED_GROOMER_ENABLED = "true";
    process.env.DISPATCH_LLM_BASE_URL = "https://llm.example.com";
    process.env.DISPATCH_LLM_API_KEY = "test-key";
    process.env.DISPATCH_GROOMER_MODEL = "gpt-4o-mini";
    process.env.DISPATCH_GROOMER_TIMEOUT_MS = "abc";
    // Default maxContextBytes = 8192 → 100000, never NaN.
    expect(getHostedGroomerConfig().timeoutMs).toBe(100_000);
  });

  it("clamps DISPATCH_GROOMER_TIMEOUT_MS to the AbortSignal.timeout range (#1914)", () => {
    process.env.DISPATCH_HOSTED_GROOMER_ENABLED = "true";
    process.env.DISPATCH_LLM_BASE_URL = "https://llm.example.com";
    process.env.DISPATCH_LLM_API_KEY = "test-key";
    process.env.DISPATCH_GROOMER_MODEL = "gpt-4o-mini";
    process.env.DISPATCH_GROOMER_TIMEOUT_MS = "2147483648";
    expect(getHostedGroomerConfig().timeoutMs).toBe(2_147_483_647);
    process.env.DISPATCH_GROOMER_TIMEOUT_MS = "999";
    expect(getHostedGroomerConfig().timeoutMs).toBe(1_000);
    process.env.DISPATCH_GROOMER_TIMEOUT_MS = "45000.7";
    expect(getHostedGroomerConfig().timeoutMs).toBe(45_000);
  });

  it("scales default timeoutMs with maxContextBytes (8192 → 100000)", () => {
    process.env.DISPATCH_HOSTED_GROOMER_ENABLED = "true";
    process.env.DISPATCH_LLM_BASE_URL = "https://llm.example.com";
    process.env.DISPATCH_LLM_API_KEY = "test-key";
    process.env.DISPATCH_GROOMER_MODEL = "gpt-4o-mini";
    // default maxContextBytes = 8192 → ceil(8)*5000 + 60000 = 100000
    const config = getHostedGroomerConfig();
    expect(config.timeoutMs).toBe(100_000);
  });

  it("scales default timeoutMs with maxContextBytes (2048 → floor 60000)", () => {
    process.env.DISPATCH_HOSTED_GROOMER_ENABLED = "true";
    process.env.DISPATCH_LLM_BASE_URL = "https://llm.example.com";
    process.env.DISPATCH_LLM_API_KEY = "test-key";
    process.env.DISPATCH_GROOMER_MODEL = "gpt-4o-mini";
    process.env.DISPATCH_GROOMER_MAX_CONTEXT_BYTES = "2048";
    // ceil(2048/1024)*5000 + 60000 = 70000, above floor so no clamp needed
    const config = getHostedGroomerConfig();
    expect(config.timeoutMs).toBe(70_000);
  });

  it("scales default timeoutMs with maxContextBytes (16384 → 140000)", () => {
    process.env.DISPATCH_HOSTED_GROOMER_ENABLED = "true";
    process.env.DISPATCH_LLM_BASE_URL = "https://llm.example.com";
    process.env.DISPATCH_LLM_API_KEY = "test-key";
    process.env.DISPATCH_GROOMER_MODEL = "gpt-4o-mini";
    process.env.DISPATCH_GROOMER_MAX_CONTEXT_BYTES = "16384";
    // ceil(16)*5000 + 60000 = 140000
    const config = getHostedGroomerConfig();
    expect(config.timeoutMs).toBe(140_000);
  });

  it("clamps default timeoutMs to 300000 ceiling at large maxContextBytes", () => {
    process.env.DISPATCH_HOSTED_GROOMER_ENABLED = "true";
    process.env.DISPATCH_LLM_BASE_URL = "https://llm.example.com";
    process.env.DISPATCH_LLM_API_KEY = "test-key";
    process.env.DISPATCH_GROOMER_MODEL = "gpt-4o-mini";
    process.env.DISPATCH_GROOMER_MAX_CONTEXT_BYTES = "65536";
    // ceil(64)*5000 + 60000 = 380000 → clamped to 300000
    const config = getHostedGroomerConfig();
    expect(config.timeoutMs).toBe(300_000);
  });

  it("reads maxContextBytes from env", () => {
    process.env.DISPATCH_HOSTED_GROOMER_ENABLED = "true";
    process.env.DISPATCH_LLM_BASE_URL = "https://llm.example.com";
    process.env.DISPATCH_LLM_API_KEY = "test-key";
    process.env.DISPATCH_GROOMER_MODEL = "gpt-4o-mini";
    process.env.DISPATCH_GROOMER_MAX_CONTEXT_BYTES = "16384";
    const config = getHostedGroomerConfig();
    expect(config.maxContextBytes).toBe(16384);
  });

  it("defaults maxContextBytes to 8192 when not set", () => {
    process.env.DISPATCH_HOSTED_GROOMER_ENABLED = "true";
    process.env.DISPATCH_LLM_BASE_URL = "https://llm.example.com";
    process.env.DISPATCH_LLM_API_KEY = "test-key";
    process.env.DISPATCH_GROOMER_MODEL = "gpt-4o-mini";
    const config = getHostedGroomerConfig();
    expect(config.maxContextBytes).toBe(8192);
  });

  it("falls back to the default context budget for a malformed DISPATCH_GROOMER_MAX_CONTEXT_BYTES (#1914)", () => {
    process.env.DISPATCH_HOSTED_GROOMER_ENABLED = "true";
    process.env.DISPATCH_LLM_BASE_URL = "https://llm.example.com";
    process.env.DISPATCH_LLM_API_KEY = "test-key";
    process.env.DISPATCH_GROOMER_MODEL = "gpt-4o-mini";
    process.env.DISPATCH_GROOMER_MAX_CONTEXT_BYTES = "abc";
    // A bare parseInt would yield NaN, poisoning the derived default timeout
    // (setTimeout treats NaN as ~1ms) and the legacy stage budgets.
    const config = getHostedGroomerConfig();
    expect(config.maxContextBytes).toBe(8192);
    expect(config.timeoutMs).toBe(100_000);
    expect(config.planWindow.maxContextBytes).toBe(8192);
    expect(config.exploreWindow.maxContextBytes).toBe(8192);
  });

  it("falls back to the default context budget for a zero or negative DISPATCH_GROOMER_MAX_CONTEXT_BYTES (#1914)", () => {
    process.env.DISPATCH_HOSTED_GROOMER_ENABLED = "true";
    process.env.DISPATCH_LLM_BASE_URL = "https://llm.example.com";
    process.env.DISPATCH_LLM_API_KEY = "test-key";
    process.env.DISPATCH_GROOMER_MODEL = "gpt-4o-mini";
    // A zero or negative budget would truncate the issue body to empty.
    process.env.DISPATCH_GROOMER_MAX_CONTEXT_BYTES = "0";
    let config = getHostedGroomerConfig();
    expect(config.maxContextBytes).toBe(8192);
    expect(config.timeoutMs).toBe(100_000);
    process.env.DISPATCH_GROOMER_MAX_CONTEXT_BYTES = "-1";
    config = getHostedGroomerConfig();
    expect(config.maxContextBytes).toBe(8192);
  });

  it("throws when enabled but missing baseUrl", () => {
    process.env.DISPATCH_HOSTED_GROOMER_ENABLED = "true";
    process.env.DISPATCH_LLM_API_KEY = "test-key";
    expect(() => getHostedGroomerConfig()).toThrow(/base.?url/i);
  });

  it("throws when enabled but missing apiKey", () => {
    process.env.DISPATCH_HOSTED_GROOMER_ENABLED = "true";
    process.env.DISPATCH_LLM_BASE_URL = "https://llm.example.com";
    expect(() => getHostedGroomerConfig()).toThrow(/api.?key/i);
  });

  it("is disabled when baseUrl or apiKey is missing (no throw)", () => {
    const config = getHostedGroomerConfig();
    expect(config.enabled).toBe(false);
  });

  it("parses the trust allowlist and external-reply policy", () => {
    process.env.DISPATCH_HOSTED_GROOMER_ENABLED = "true";
    process.env.DISPATCH_LLM_BASE_URL = "https://llm.example.com";
    process.env.DISPATCH_LLM_API_KEY = "test-key";
    process.env.DISPATCH_GROOMER_MODEL = "gpt-4o-mini";
    process.env.DISPATCH_GROOMER_TRUSTED_LOGINS = " Alice,BOB\n Carol ";
    process.env.DISPATCH_GROOMER_EXTERNAL_REPLIES = "off";

    const config = getHostedGroomerConfig();

    expect(config.trustedLogins).toEqual(["alice", "bob", "carol"]);
    expect(config.externalReplyPolicy).toBe("off");
  });

  it("defaults repository context and cooldown settings safely", () => {
    process.env.DISPATCH_HOSTED_GROOMER_ENABLED = "true";
    process.env.DISPATCH_LLM_BASE_URL = "https://llm.example.com";
    process.env.DISPATCH_LLM_API_KEY = "test-key";
    process.env.DISPATCH_GROOMER_MODEL = "gpt-4o-mini";
    const config = getHostedGroomerConfig();
    expect(config.repoContextEnabled).toBe(false);
    expect(config.maxContextFiles).toBe(5);
    expect(config.maxSearches).toBe(3);
    expect(config.maxFileBytes).toBe(4096);
    expect(config.commentCooldownHours).toBe(24);
    expect(config.groomerToken).toBeNull();
  });

  it("reads repository context and scheduler token settings", () => {
    process.env.DISPATCH_HOSTED_GROOMER_ENABLED = "true";
    process.env.DISPATCH_LLM_BASE_URL = "https://llm.example.com";
    process.env.DISPATCH_LLM_API_KEY = "test-key";
    process.env.DISPATCH_GROOMER_MODEL = "gpt-4o-mini";
    process.env.DISPATCH_GROOMER_REPO_CONTEXT_ENABLED = "true";
    process.env.DISPATCH_GROOMER_MAX_CONTEXT_FILES = "2";
    process.env.DISPATCH_GROOMER_MAX_SEARCHES = "1";
    process.env.DISPATCH_GROOMER_MAX_FILE_BYTES = "1024";
    process.env.DISPATCH_GROOMER_COMMENT_COOLDOWN_HOURS = "6";
    process.env.DISPATCH_GROOMER_TOKEN = "scheduled-token";
    const config = getHostedGroomerConfig();
    expect(config.repoContextEnabled).toBe(true);
    expect(config.maxContextFiles).toBe(2);
    expect(config.maxSearches).toBe(1);
    expect(config.maxFileBytes).toBe(1024);
    expect(config.commentCooldownHours).toBe(6);
    expect(config.groomerToken).toBe("scheduled-token");
  });
});

// #1741: DISPATCH_LLM_BASE_URL is operator configuration and may carry a
// credential. Node fetch echoes a userinfo URL (credentials included) in its
// TypeError, and the groomer persists thrown messages into
// GroomingRun/AgentRun/AuditLog error columns — so the resolver must reject
// such values at config load with a message that never echoes the value.
describe("groomer config: DISPATCH_LLM_BASE_URL validation (#1741)", () => {
  beforeEach(() => {
    clearManagedEnv();
    process.env.DISPATCH_HOSTED_GROOMER_ENABLED = "true";
    process.env.DISPATCH_LLM_API_KEY = "test-key";
    process.env.DISPATCH_GROOMER_MODEL = "gpt-4o-mini";
  });

  afterAll(() => {
    clearManagedEnv();
  });

  function capturedError(): Error {
    try {
      getHostedGroomerConfig();
    } catch (error) {
      expect(error).toBeInstanceOf(Error);
      return error as Error;
    }
    throw new Error("expected getHostedGroomerConfig() to throw");
  }

  it("rejects userinfo credentials at config load", () => {
    process.env.DISPATCH_LLM_BASE_URL = "https://user:secretpw@llm.example.com/v1";
    expect(() => getHostedGroomerConfig()).toThrow(/userinfo/);
  });

  it("never echoes the userinfo credential in the rejection", () => {
    process.env.DISPATCH_LLM_BASE_URL = "https://user:secretpw@llm.example.com/v1";
    const message = capturedError().message;
    expect(message).not.toContain("secretpw");
    expect(message).not.toContain("user@");
    expect(message).not.toContain("llm.example.com");
  });

  it("rejects a token-as-user URL without echoing the token", () => {
    process.env.DISPATCH_LLM_BASE_URL = "https://sk-live-abcdef0123456789@llm.example.com/v1";
    const message = capturedError().message;
    expect(message).toMatch(/userinfo/);
    expect(message).not.toContain("sk-live-abcdef0123456789");
  });

  it("rejects percent-encoded userinfo without echoing it", () => {
    process.env.DISPATCH_LLM_BASE_URL = "https://user:p%40ssw0rd@llm.example.com/v1";
    const message = capturedError().message;
    expect(message).toMatch(/userinfo/);
    expect(message).not.toContain("p%40ssw0rd");
    expect(message).not.toContain("p@ssw0rd");
  });

  it("rejects a query string without echoing the query credential", () => {
    process.env.DISPATCH_LLM_BASE_URL = "https://llm.example.com/v1?token=***";
    const message = capturedError().message;
    expect(message).toMatch(/query/);
    expect(message).not.toContain("tok_query_123");
    expect(message).not.toContain("llm.example.com");
  });

  it("rejects a non-http(s) scheme", () => {
    process.env.DISPATCH_LLM_BASE_URL = "ftp://llm.example.com/v1";
    expect(() => getHostedGroomerConfig()).toThrow(/http\(s\)/);
  });

  it("rejects an unparsable URL without echoing it", () => {
    process.env.DISPATCH_LLM_BASE_URL = "https://user:secretpw@bad host/v1";
    const message = capturedError().message;
    expect(message).toMatch(/valid http\(s\) URL/);
    expect(message).not.toContain("secretpw");
    expect(message).not.toContain("bad host");
  });

  it("keeps a valid credential-free base URL working unchanged", () => {
    process.env.DISPATCH_LLM_BASE_URL = "https://litellm.internal:4000/v1";
    const config = getHostedGroomerConfig();
    expect(config.enabled).toBe(true);
    expect(config.llmBaseUrl).toBe("https://litellm.internal:4000/v1");
  });

  it("accepts a trailing empty query", () => {
    process.env.DISPATCH_LLM_BASE_URL = "https://litellm.internal/v1?";
    expect(getHostedGroomerConfig().llmBaseUrl).toBe("https://litellm.internal/v1?");
  });

  it("a disabled groomer does not validate the base URL", () => {
    delete process.env.DISPATCH_HOSTED_GROOMER_ENABLED;
    process.env.DISPATCH_LLM_BASE_URL = "https://user:secretpw@llm.example.com/v1";
    const config = getHostedGroomerConfig();
    expect(config.enabled).toBe(false);
    expect(config.llmBaseUrl).toBeNull();
  });
});

describe("groomer stage model bindings (#1789)", () => {
  beforeEach(() => {
    for (const key of MANAGED_ENV_KEYS) delete process.env[key];
    process.env.DISPATCH_HOSTED_GROOMER_ENABLED = "true";
    process.env.DISPATCH_LLM_BASE_URL = "https://llm.example.com";
    process.env.DISPATCH_LLM_API_KEY = "test-key";
    process.env.DISPATCH_GROOMER_MODEL = "planner-model";
  });

  afterAll(() => {
    for (const key of MANAGED_ENV_KEYS) delete process.env[key];
  });

  it("binds both stages to DISPATCH_GROOMER_MODEL when the override is unset", () => {
    const config = getHostedGroomerConfig();
    expect(config.model).toBe("planner-model");
    expect(config.exploreModel).toBe("planner-model");
  });

  it("treats an empty or whitespace override as unset", () => {
    process.env.DISPATCH_GROOMER_EXPLORE_MODEL = "";
    expect(getHostedGroomerConfig().exploreModel).toBe("planner-model");
    process.env.DISPATCH_GROOMER_EXPLORE_MODEL = "   ";
    expect(getHostedGroomerConfig().exploreModel).toBe("planner-model");
  });

  it("binds the exploration stage to the override and keeps the plan model", () => {
    process.env.DISPATCH_GROOMER_EXPLORE_MODEL = "  explore-model  ";
    process.env.DISPATCH_GROOMER_EXPLORE_MODEL_CONTEXT_TOKENS = "8192";
    const config = getHostedGroomerConfig();
    expect(config.exploreModel).toBe("explore-model");
    expect(config.model).toBe("planner-model");
  });

  it("fails clearly when a different exploration model is bound without its window", () => {
    // #1789 review: without the declaration the exploration stage would
    // inherit the plan model's derived budget with unmeasured rounds.
    process.env.DISPATCH_GROOMER_EXPLORE_MODEL = "explore-model";
    expect(() => getHostedGroomerConfig()).toThrow(
      /DISPATCH_GROOMER_EXPLORE_MODEL binds a different model/,
    );
  });

  it("allows a different exploration model without its window when discovery is on (#1998)", () => {
    process.env.DISPATCH_GROOMER_MODEL_LIMIT_DISCOVERY = "true";
    process.env.DISPATCH_GROOMER_EXPLORE_MODEL = "explore-model";
    const config = getHostedGroomerConfig();
    expect(config.exploreModel).toBe("explore-model");
    expect(config.exploreWindow.tokens).toBeNull();
    expect(config.modelLimitDiscovery).toEqual({ enabled: true, timeoutMs: 5000 });
  });

  it("allows model swaps in both directions when discovery is on (#1998)", () => {
    process.env.DISPATCH_GROOMER_MODEL_LIMIT_DISCOVERY = "true";
    process.env.DISPATCH_GROOMER_EXPLORE_MODEL = "explore-a";
    expect(getHostedGroomerConfig().exploreModel).toBe("explore-a");
    process.env.DISPATCH_GROOMER_EXPLORE_MODEL = "explore-b";
    expect(getHostedGroomerConfig().exploreModel).toBe("explore-b");
    process.env.DISPATCH_GROOMER_EXPLORE_MODEL = "explore-a";
    expect(getHostedGroomerConfig().exploreModel).toBe("explore-a");
  });

  it("allows a different exploration model once its window is declared", () => {
    process.env.DISPATCH_GROOMER_EXPLORE_MODEL = "explore-model";
    process.env.DISPATCH_GROOMER_EXPLORE_MODEL_CONTEXT_TOKENS = "8192";
    const config = getHostedGroomerConfig();
    expect(config.exploreModel).toBe("explore-model");
    expect(config.exploreWindow.tokens).toBe(8192);
  });

  it("treats binding the same model as no split and needs no window", () => {
    process.env.DISPATCH_GROOMER_EXPLORE_MODEL = "planner-model";
    const config = getHostedGroomerConfig();
    expect(config.exploreModel).toBe("planner-model");
    expect(config.exploreWindow.source).toBe("undeclared");
  });

  it("derives the exploration budget from the exploration stage's window", () => {
    process.env.DISPATCH_GROOMER_MODEL_CONTEXT_TOKENS = "262144";
    process.env.DISPATCH_GROOMER_EXPLORE_MODEL_CONTEXT_TOKENS = "8192";
    const config = getHostedGroomerConfig();
    expect(config.exploration.source).toBe("explore-derived");
    expect(config.exploration.maxTotalBytes).toBe(Math.floor(8192 * 0.35 * 3.5));
  });

  it("keeps the legacy derivation when the exploration window is unset", () => {
    process.env.DISPATCH_GROOMER_MODEL_CONTEXT_TOKENS = "131072";
    expect(getHostedGroomerConfig().exploration.source).toBe("derived");
  });

  it("fails clearly on a malformed exploration window at config load", () => {
    process.env.DISPATCH_GROOMER_EXPLORE_MODEL_CONTEXT_TOKENS = "not-a-number";
    expect(() => getHostedGroomerConfig()).toThrow(
      /DISPATCH_GROOMER_EXPLORE_MODEL_CONTEXT_TOKENS must be a whole number of tokens/,
    );
  });

  it("a disabled groomer stays disabled and ignores a malformed exploration window", () => {
    delete process.env.DISPATCH_HOSTED_GROOMER_ENABLED;
    process.env.DISPATCH_GROOMER_EXPLORE_MODEL_CONTEXT_TOKENS = "not-a-number";
    const config = getHostedGroomerConfig();
    expect(config.enabled).toBe(false);
    expect(config.exploreModel).toBe("gpt-4o-mini");
  });

  it("exposes each stage's declared window", () => {
    process.env.DISPATCH_GROOMER_MAX_CONTEXT_BYTES = "65536";
    process.env.DISPATCH_GROOMER_MODEL_CONTEXT_TOKENS = "32768";
    process.env.DISPATCH_GROOMER_EXPLORE_MODEL_CONTEXT_TOKENS = "8192";
    const config = getHostedGroomerConfig();

    // The plan stage's window caps the legacy context budget.
    expect(config.planWindow.source).toBe("declared");
    expect(config.planWindow.tokens).toBe(32768);
    expect(config.planWindow.declaredBy).toBe("DISPATCH_GROOMER_MODEL_CONTEXT_TOKENS");
    expect(config.planWindow.maxContextBytes).toBe(
      Math.floor(Math.floor(32768 * 3.5) * 0.35),
    );
    expect(config.planWindow.maxFindingsBytes).toBe(MAX_FINDINGS_BYTES);

    // The exploration stage's window is its own, and it carries no findings.
    expect(config.exploreWindow.source).toBe("declared");
    expect(config.exploreWindow.tokens).toBe(8192);
    expect(config.exploreWindow.declaredBy).toBe("DISPATCH_GROOMER_EXPLORE_MODEL_CONTEXT_TOKENS");
    expect(config.exploreWindow.maxContextBytes).toBe(
      Math.floor(Math.floor(8192 * 3.5) * 0.25),
    );
    expect(config.exploreWindow.maxFindingsBytes).toBeNull();
  });

  it("keeps the legacy budgets when no window is declared", () => {
    process.env.DISPATCH_GROOMER_MAX_CONTEXT_BYTES = "65536";
    const config = getHostedGroomerConfig();

    expect(config.planWindow.source).toBe("undeclared");
    expect(config.planWindow.tokens).toBeNull();
    expect(config.planWindow.maxContextBytes).toBe(config.maxContextBytes);
    expect(config.planWindow.maxFindingsBytes).toBe(MAX_FINDINGS_BYTES);
    expect(config.exploreWindow.source).toBe("undeclared");
    expect(config.exploreWindow.tokens).toBeNull();
    expect(config.exploreWindow.maxContextBytes).toBe(config.maxContextBytes);
    expect(config.exploreWindow.maxFindingsBytes).toBeNull();
  });

  it("leaves the plan window undeclared on a malformed token count", () => {
    process.env.DISPATCH_GROOMER_MODEL_CONTEXT_TOKENS = "not-a-number";
    const config = getHostedGroomerConfig();
    expect(config.planWindow.tokens).toBeNull();
    expect(config.planWindow.source).toBe("undeclared");
  });

  it("keeps the plan window undeclared when only the legacy token knob is set", () => {
    // #1789 review: DISPATCH_GROOMER_MODEL_CONTEXT_TOKENS alone is the legacy
    // single-model knob — it derives the exploration budget and must not
    // resize the plan stage's context or add its request preflight.
    process.env.DISPATCH_GROOMER_MODEL_CONTEXT_TOKENS = "131072";
    const config = getHostedGroomerConfig();
    expect(config.planWindow.source).toBe("undeclared");
    expect(config.planWindow.tokens).toBeNull();
    expect(config.planWindow.maxContextBytes).toBe(config.maxContextBytes);
    // The legacy derivation still applies to the exploration budget.
    expect(config.exploration.source).toBe("derived");
  });

  it("declares the plan window once the exploration stage is explicitly bound", () => {
    process.env.DISPATCH_GROOMER_MODEL_CONTEXT_TOKENS = "131072";
    process.env.DISPATCH_GROOMER_EXPLORE_MODEL = "explore-model";
    process.env.DISPATCH_GROOMER_EXPLORE_MODEL_CONTEXT_TOKENS = "8192";
    const config = getHostedGroomerConfig();
    expect(config.planWindow.source).toBe("declared");
    expect(config.planWindow.tokens).toBe(131072);
    expect(config.planWindow.declaredBy).toBe("DISPATCH_GROOMER_MODEL_CONTEXT_TOKENS");
  });

  it("an explicitly same-model binding also opens the plan-window gate", () => {
    process.env.DISPATCH_GROOMER_MODEL_CONTEXT_TOKENS = "131072";
    process.env.DISPATCH_GROOMER_EXPLORE_MODEL = "planner-model";
    const config = getHostedGroomerConfig();
    expect(config.planWindow.source).toBe("declared");
    expect(config.planWindow.tokens).toBe(131072);
  });

  it("an exploration-window declaration also opens the plan-window gate", () => {
    process.env.DISPATCH_GROOMER_MODEL_CONTEXT_TOKENS = "131072";
    process.env.DISPATCH_GROOMER_EXPLORE_MODEL_CONTEXT_TOKENS = "8192";
    const config = getHostedGroomerConfig();
    expect(config.planWindow.source).toBe("declared");
    expect(config.planWindow.tokens).toBe(131072);
  });

  it("treats a whitespace-only stage binding as unset for the plan-window gate", () => {
    process.env.DISPATCH_GROOMER_MODEL_CONTEXT_TOKENS = "131072";
    process.env.DISPATCH_GROOMER_EXPLORE_MODEL = "   ";
    const config = getHostedGroomerConfig();
    expect(config.planWindow.source).toBe("undeclared");
  });
});

describe("groomer reasoning effort (#1972)", () => {
  beforeEach(() => {
    for (const key of MANAGED_ENV_KEYS) delete process.env[key];
    process.env.DISPATCH_HOSTED_GROOMER_ENABLED = "true";
    process.env.DISPATCH_LLM_BASE_URL = "https://llm.example.com";
    process.env.DISPATCH_LLM_API_KEY = "test-key";
    process.env.DISPATCH_GROOMER_MODEL = "planner-model";
  });

  afterAll(() => {
    for (const key of MANAGED_ENV_KEYS) delete process.env[key];
  });

  it("leaves both stages' effort unset when neither variable is set", () => {
    const config = getHostedGroomerConfig();
    expect(config.reasoningEffort).toBeNull();
    expect(config.exploreReasoningEffort).toBeNull();
  });

  it("serves the default effort to every stage when the override is unset", () => {
    process.env.DISPATCH_GROOMER_REASONING_EFFORT = "medium";
    const config = getHostedGroomerConfig();
    expect(config.reasoningEffort).toBe("medium");
    expect(config.exploreReasoningEffort).toBe("medium");
  });

  it("binds the exploration override and keeps the default for plan and repair", () => {
    process.env.DISPATCH_GROOMER_REASONING_EFFORT = "high";
    process.env.DISPATCH_GROOMER_EXPLORE_REASONING_EFFORT = "low";
    const config = getHostedGroomerConfig();
    expect(config.reasoningEffort).toBe("high");
    expect(config.exploreReasoningEffort).toBe("low");
  });

  it("applies the exploration override without a default", () => {
    process.env.DISPATCH_GROOMER_EXPLORE_REASONING_EFFORT = "minimal";
    const config = getHostedGroomerConfig();
    expect(config.reasoningEffort).toBeNull();
    expect(config.exploreReasoningEffort).toBe("minimal");
  });

  it("treats empty and whitespace-only values as unset", () => {
    process.env.DISPATCH_GROOMER_REASONING_EFFORT = "";
    process.env.DISPATCH_GROOMER_EXPLORE_REASONING_EFFORT = "   ";
    const config = getHostedGroomerConfig();
    expect(config.reasoningEffort).toBeNull();
    expect(config.exploreReasoningEffort).toBeNull();
  });

  it("trims the declared values and keeps anything else verbatim", () => {
    // No allowlist: backends differ on which levels they accept, so the value
    // is sent as declared and an unsupported one surfaces as the backend's
    // own error instead of being dropped or downgraded here.
    process.env.DISPATCH_GROOMER_REASONING_EFFORT = "  high  ";
    process.env.DISPATCH_GROOMER_EXPLORE_REASONING_EFFORT = " some-future-level ";
    const config = getHostedGroomerConfig();
    expect(config.reasoningEffort).toBe("high");
    expect(config.exploreReasoningEffort).toBe("some-future-level");
  });

  it("a disabled groomer ignores the effort variables", () => {
    delete process.env.DISPATCH_HOSTED_GROOMER_ENABLED;
    process.env.DISPATCH_GROOMER_REASONING_EFFORT = "high";
    process.env.DISPATCH_GROOMER_EXPLORE_REASONING_EFFORT = "low";
    const config = getHostedGroomerConfig();
    expect(config.enabled).toBe(false);
    expect(config.reasoningEffort).toBeNull();
    expect(config.exploreReasoningEffort).toBeNull();
  });
});
