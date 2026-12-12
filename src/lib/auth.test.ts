import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import {
  getAuthMode,
  getBasicAuthCredentials,
  parseAuthorizationHeader,
  isAuthorizedBearerToken,
  isAuthorizedBasicAuth,
  authenticateRequest,
  authorizeRequest,
  getAuthorizedActor,
  getBoundWorkerAgent,
  requiredTierForRoute,
  authErrorResponse,
  resetAuthCaches,
  validateOidcConfig,
  authorizeGroomerRequest,
} from "./auth";
import { enforceWorkerAgentScope, enforceWorkerBound } from "./worker-identity";
import { enforceRateLimit, resetRateLimits, type RateLimitOptions, type RateLimitResult } from "./rate-limit";

const { mocks } = vi.hoisted(() => ({
  mocks: {
    auth: vi.fn(),
    auditCreate: vi.fn(),
    checkRateLimit: vi.fn(),
    // Stashed by the vi.mock factory below so the tier describe's
    // beforeEach can re-assert the real limiter as the mock's default.
    realCheckRateLimit: null as unknown as (key: string, opts: RateLimitOptions) => RateLimitResult,
  },
}));

vi.mock("@/lib/auth-next", () => ({
  auth: mocks.auth,
}));

// The tier-denial audit row is written through a lazy prisma import; mock it
// so the denial path is testable without a database.
vi.mock("./prisma", () => ({
  prisma: {
    auditLog: {
      create: mocks.auditCreate,
    },
  },
}));

// The tier-denial audit path is throttled through ./rate-limit. Wrap the
// real limiter in a vi.fn so individual tests can inject one-shot failures
// (mocks.checkRateLimit.mockImplementationOnce). The real implementation is
// stashed on mocks.realCheckRateLimit here and re-asserted as the mock's
// default in the tier describe's beforeEach, immediately after a
// mockReset() (which also flushes any queued one-shots) — a reset-proof
// pattern, while a per-test mockImplementationOnce still wins (it is
// queued ahead of the default).
vi.mock("./rate-limit", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./rate-limit")>();
  mocks.realCheckRateLimit = actual.checkRateLimit;
  mocks.checkRateLimit.mockImplementation(actual.checkRateLimit);
  return {
    ...actual,
    checkRateLimit: mocks.checkRateLimit,
  };
});

function clearAll() {
  delete process.env.DISPATCH_AUTH_MODE;
  delete process.env.DISPATCH_AUTH_USERNAME;
  delete process.env.DISPATCH_AUTH_PASSWORD;
  delete process.env.DISPATCH_AGENT_TOKEN;
  delete process.env.DISPATCH_MAINTAINER_TOKEN;
  delete process.env.DISPATCH_WORKER_TOKEN;
  delete process.env.DISPATCH_WORKER_TOKENS;
  delete process.env.DISPATCH_GROOMER_TOKEN;
}

describe("getAuthMode", () => {
  beforeEach(() => { clearAll(); resetAuthCaches(); });
  afterEach(() => { clearAll(); });

  it('returns "basic" when DISPATCH_AUTH_MODE=basic', () => {
    process.env.DISPATCH_AUTH_MODE = "basic";
    expect(getAuthMode()).toBe("basic");
  });

  it('returns "disabled" when DISPATCH_AUTH_MODE=disabled', () => {
    process.env.DISPATCH_AUTH_MODE = "disabled";
    expect(getAuthMode()).toBe("disabled");
  });

  it('returns "oidc" when DISPATCH_AUTH_MODE=oidc', () => {
    process.env.DISPATCH_AUTH_MODE = "oidc";
    expect(getAuthMode()).toBe("oidc");
  });

  it("returns undefined when DISPATCH_AUTH_MODE is not set", () => {
    expect(getAuthMode()).toBeUndefined();
  });

  it("ignores invalid values and returns undefined", () => {
    process.env.DISPATCH_AUTH_MODE = "oauth";
    expect(getAuthMode()).toBeUndefined();
  });

  it("caches the result", () => {
    process.env.DISPATCH_AUTH_MODE = "basic";
    const first = getAuthMode();
    process.env.DISPATCH_AUTH_MODE = "disabled";
    // Still returns cached value
    expect(getAuthMode()).toBe(first);
  });
});

describe("validateOidcConfig", () => {
  beforeEach(() => {
    clearAll();
    delete process.env.DISPATCH_OIDC_ISSUER;
    delete process.env.DISPATCH_OIDC_CLIENT_ID;
    delete process.env.DISPATCH_OIDC_CLIENT_SECRET;
  });
  afterEach(() => {
    clearAll();
    delete process.env.DISPATCH_OIDC_ISSUER;
    delete process.env.DISPATCH_OIDC_CLIENT_ID;
    delete process.env.DISPATCH_OIDC_CLIENT_SECRET;
  });

  it("does not throw when all three OIDC env vars are present", () => {
    process.env.DISPATCH_OIDC_ISSUER = "https://auth.example.com";
    process.env.DISPATCH_OIDC_CLIENT_ID = "client-id";
    process.env.DISPATCH_OIDC_CLIENT_SECRET = "client-secret";
    expect(() => validateOidcConfig()).not.toThrow();
  });

  it("throws listing the missing keys when all three are absent", () => {
    expect(() => validateOidcConfig()).toThrow(
      "OIDC authentication is misconfigured — missing required env vars: DISPATCH_OIDC_ISSUER, DISPATCH_OIDC_CLIENT_ID, DISPATCH_OIDC_CLIENT_SECRET",
    );
  });

  it("throws listing only the missing keys when some are present", () => {
    process.env.DISPATCH_OIDC_ISSUER = "https://auth.example.com";
    process.env.DISPATCH_OIDC_CLIENT_ID = "client-id";
    expect(() => validateOidcConfig()).toThrow(
      "OIDC authentication is misconfigured — missing required env vars: DISPATCH_OIDC_CLIENT_SECRET",
    );
  });

  it("treats whitespace-only values as missing", () => {
    process.env.DISPATCH_OIDC_ISSUER = "https://auth.example.com";
    process.env.DISPATCH_OIDC_CLIENT_ID = "   ";
    process.env.DISPATCH_OIDC_CLIENT_SECRET = "client-secret";
    expect(() => validateOidcConfig()).toThrow(
      "OIDC authentication is misconfigured — missing required env vars: DISPATCH_OIDC_CLIENT_ID",
    );
  });
});

describe("getBasicAuthCredentials", () => {
  beforeEach(() => { clearAll(); resetAuthCaches(); });
  afterEach(() => { clearAll(); });

  it("returns username and password when both are set", () => {
    process.env.DISPATCH_AUTH_USERNAME = "operator";
    process.env.DISPATCH_AUTH_PASSWORD = "s3cret";
    expect(getBasicAuthCredentials()).toEqual({ username: "operator", password: "s3cret" });
  });

  it("returns null when username is not set", () => {
    process.env.DISPATCH_AUTH_PASSWORD = "s3cret";
    expect(getBasicAuthCredentials()).toBeNull();
  });

  it("returns null when password is not set", () => {
    process.env.DISPATCH_AUTH_USERNAME = "operator";
    expect(getBasicAuthCredentials()).toBeNull();
  });

  it("returns null when neither is set", () => {
    expect(getBasicAuthCredentials()).toBeNull();
  });
});

describe("parseAuthorizationHeader", () => {
  it("parses Bearer token", () => {
    const result = parseAuthorizationHeader("Bearer my-token-123");
    expect(result).toEqual({ type: "bearer", token: "my-token-123" });
  });

  it("parses Basic auth credentials", () => {
    // base64("operator:s3cret") = "b3BlcmF0b3I6czNjcmV0"
    const result = parseAuthorizationHeader("Basic b3BlcmF0b3I6czNjcmV0");
    expect(result).toEqual({ type: "basic", username: "operator", password: "s3cret" });
  });

  it("handles case-insensitive Bearer scheme", () => {
    const result = parseAuthorizationHeader("bearer my-token");
    expect(result).toEqual({ type: "bearer", token: "my-token" });
  });

  it("handles case-insensitive Basic scheme", () => {
    const result = parseAuthorizationHeader("basic b3BlcmF0b3I6czNjcmV0");
    expect(result).toEqual({ type: "basic", username: "operator", password: "s3cret" });
  });

  it("returns null for empty string", () => {
    expect(parseAuthorizationHeader("")).toBeNull();
  });

  it("returns null for null", () => {
    expect(parseAuthorizationHeader(null)).toBeNull();
  });

  it("returns null for unrecognized scheme", () => {
    expect(parseAuthorizationHeader("Token my-token")).toBeNull();
  });

  it("handles Bearer token with extra whitespace", () => {
    const result = parseAuthorizationHeader("Bearer   my-token  ");
    expect(result).toEqual({ type: "bearer", token: "my-token" });
  });

  it("returns null for Basic auth without colon separator", () => {
    // base64("noColonHere") = "bm9Db2xvbkhlcmU="
    const result = parseAuthorizationHeader("Basic bm9Db2xvbkhlcmU=");
    expect(result).toBeNull();
  });
});

describe("isAuthorizedBearerToken", () => {
  beforeEach(() => { clearAll(); resetAuthCaches(); });
  afterEach(() => { clearAll(); });

  it("returns true for DISPATCH_AGENT_TOKEN", () => {
    process.env.DISPATCH_AGENT_TOKEN = "valid-token";
    expect(isAuthorizedBearerToken("valid-token")).toBe(true);
  });

  it("returns false for wrong token", () => {
    process.env.DISPATCH_AGENT_TOKEN = "valid-token";
    expect(isAuthorizedBearerToken("wrong-token")).toBe(false);
  });

  it("returns false when no tokens configured", () => {
    expect(isAuthorizedBearerToken("any-token")).toBe(false);
  });

  it("uses timing-safe comparison (no early return on mismatch)", () => {
    process.env.DISPATCH_AGENT_TOKEN = "a";
    // Should not throw or behave differently for short inputs
    expect(isAuthorizedBearerToken("b")).toBe(false);
  });
});

describe("isAuthorizedBasicAuth", () => {
  beforeEach(() => { clearAll(); resetAuthCaches(); });
  afterEach(() => { clearAll(); });

  it("returns true for correct credentials", () => {
    process.env.DISPATCH_AUTH_USERNAME = "operator";
    process.env.DISPATCH_AUTH_PASSWORD = "s3cret";
    expect(isAuthorizedBasicAuth("operator", "s3cret")).toBe(true);
  });

  it("returns false for wrong username", () => {
    process.env.DISPATCH_AUTH_USERNAME = "operator";
    process.env.DISPATCH_AUTH_PASSWORD = "s3cret";
    expect(isAuthorizedBasicAuth("wrong", "s3cret")).toBe(false);
  });

  it("returns false for wrong password", () => {
    process.env.DISPATCH_AUTH_USERNAME = "operator";
    process.env.DISPATCH_AUTH_PASSWORD = "s3cret";
    expect(isAuthorizedBasicAuth("operator", "wrong")).toBe(false);
  });

  it("returns false when no credentials configured", () => {
    expect(isAuthorizedBasicAuth("any", "any")).toBe(false);
  });

  it("returns false when username or password is empty", () => {
    process.env.DISPATCH_AUTH_USERNAME = "";
    process.env.DISPATCH_AUTH_PASSWORD = "s3cret";
    expect(isAuthorizedBasicAuth("", "s3cret")).toBe(false);
  });

  it("returns false when neither is set", () => {
    expect(isAuthorizedBasicAuth("any", "any")).toBe(false);
  });
});

describe("authenticateRequest (typed entry point)", () => {
  beforeEach(() => { clearAll(); resetAuthCaches(); mocks.auth.mockReset(); });
  afterEach(() => { clearAll(); });

  it('returns { authorized: true, type: "bearer" } in disabled mode', () => {
    process.env.DISPATCH_AUTH_MODE = "disabled";
    const request = new Request("http://localhost/api/test");
    expect(authenticateRequest(request)).toEqual({ authorized: true, type: "bearer", tier: "maintainer" });
  });

  it('returns { authorized: true, type: "basic", username } for valid Basic Auth', () => {
    process.env.DISPATCH_AUTH_MODE = "basic";
    process.env.DISPATCH_AUTH_USERNAME = "operator";
    process.env.DISPATCH_AUTH_PASSWORD = "s3cret";
    const request = new Request("http://localhost/api/test", {
      headers: { Authorization: "Basic b3BlcmF0b3I6czNjcmV0" },
    });
    expect(authenticateRequest(request)).toEqual({ authorized: true, type: "basic", username: "operator" });
  });

  it('returns { authorized: true, type: "bearer" } for valid Bearer in basic mode', () => {
    process.env.DISPATCH_AUTH_MODE = "basic";
    process.env.DISPATCH_AUTH_USERNAME = "operator";
    process.env.DISPATCH_AUTH_PASSWORD = "s3cret";
    process.env.DISPATCH_AGENT_TOKEN = "agent-token";
    const request = new Request("http://localhost/api/test", {
      headers: { Authorization: "Bearer agent-token" },
    });
    expect(authenticateRequest(request)).toEqual({ authorized: true, type: "bearer", tier: "maintainer" });
  });

  it("returns { authorized: false } for invalid Basic Auth", () => {
    process.env.DISPATCH_AUTH_MODE = "basic";
    process.env.DISPATCH_AUTH_USERNAME = "operator";
    process.env.DISPATCH_AUTH_PASSWORD = "s3cret";
    const request = new Request("http://localhost/api/test");
    expect(authenticateRequest(request)).toEqual({ authorized: false });
  });

  it('returns { authorized: true, type: "bearer" } for valid Bearer in legacy mode', () => {
    process.env.DISPATCH_AGENT_TOKEN = "agent-token";
    const request = new Request("http://localhost/api/test", {
      headers: { Authorization: "Bearer agent-token" },
    });
    expect(authenticateRequest(request)).toEqual({ authorized: true, type: "bearer", tier: "maintainer" });
  });

  it("returns { authorized: false } for invalid Bearer in legacy mode", () => {
    process.env.DISPATCH_AGENT_TOKEN = "agent-token";
    const request = new Request("http://localhost/api/test", {
      headers: { Authorization: "Bearer wrong-token" },
    });
    expect(authenticateRequest(request)).toEqual({ authorized: false });
  });

  it('returns { authorized: true, type: "bearer" } for valid Bearer in oidc mode', () => {
    process.env.DISPATCH_AUTH_MODE = "oidc";
    process.env.DISPATCH_AGENT_TOKEN = "agent-token";
    const request = new Request("http://localhost/api/test", {
      headers: { Authorization: "Bearer agent-token" },
    });
    expect(authenticateRequest(request)).toEqual({ authorized: true, type: "bearer", tier: "maintainer" });
  });

  it("returns { authorized: false } for invalid Bearer in oidc mode", () => {
    process.env.DISPATCH_AUTH_MODE = "oidc";
    process.env.DISPATCH_AGENT_TOKEN = "agent-token";
    const request = new Request("http://localhost/api/test", {
      headers: { Authorization: "Bearer wrong-token" },
    });
    expect(authenticateRequest(request)).toEqual({ authorized: false });
  });

  it("returns { authorized: false } for unauthenticated request in oidc mode", () => {
    process.env.DISPATCH_AUTH_MODE = "oidc";
    const request = new Request("http://localhost/api/test");
    expect(authenticateRequest(request)).toEqual({ authorized: false });
  });
});

describe("authorizeRequest (route helper)", () => {
  beforeEach(() => { clearAll(); resetAuthCaches(); mocks.auth.mockReset(); });
  afterEach(() => { clearAll(); });

  it("returns disabled authorization when auth mode is disabled", async () => {
    process.env.DISPATCH_AUTH_MODE = "disabled";
    const request = new Request("http://localhost/api/test");
    await expect(authorizeRequest(request)).resolves.toEqual({
      authorized: true,
      type: "disabled",
      actor: "operator",
      throttleKey: "disabled:operator",
      tier: "maintainer",
    });
  });

  it("authorizes Basic Auth and uses the username as actor", async () => {
    process.env.DISPATCH_AUTH_MODE = "basic";
    process.env.DISPATCH_AUTH_USERNAME = "operator";
    process.env.DISPATCH_AUTH_PASSWORD = "s3cret";
    const request = new Request("http://localhost/api/test", {
      headers: { Authorization: "Basic b3BlcmF0b3I6czNjcmV0" },
    });
    await expect(authorizeRequest(request)).resolves.toEqual({
      authorized: true,
      type: "basic",
      username: "operator",
      actor: "operator",
      throttleKey: "basic:operator",
      tier: "maintainer",
    });
  });

  it("authorizes Bearer auth in basic mode and uses x-agent-name as actor", async () => {
    process.env.DISPATCH_AUTH_MODE = "basic";
    process.env.DISPATCH_AUTH_USERNAME = "operator";
    process.env.DISPATCH_AUTH_PASSWORD = "s3cret";
    process.env.DISPATCH_AGENT_TOKEN = "agent-token";
    const request = new Request("http://localhost/api/test", {
      headers: { Authorization: "Bearer agent-token", "x-agent-name": "worker-1" },
    });
    await expect(authorizeRequest(request)).resolves.toEqual({
      authorized: true,
      type: "bearer",
      actor: "worker-1",
      // The actor is header-derived for attribution, but the throttle key is
      // credential-derived and must not contain or depend on x-agent-name.
      throttleKey: expect.stringMatching(/^maintainer-cred:[0-9a-f]{32}$/),
      tier: "maintainer",
    });
  });

  it("authorizes OIDC sessions and uses email as actor", async () => {
    process.env.DISPATCH_AUTH_MODE = "oidc";
    mocks.auth.mockResolvedValue({ user: { email: "operator@example.com", name: "Operator" } });
    const request = new Request("http://localhost/api/test");
    await expect(authorizeRequest(request)).resolves.toEqual({
      authorized: true,
      type: "oidc",
      actor: "operator@example.com",
      throttleKey: "oidc:operator@example.com",
      tier: "maintainer",
    });
  });

  it("authorizes Bearer auth in oidc mode without calling NextAuth", async () => {
    process.env.DISPATCH_AUTH_MODE = "oidc";
    process.env.DISPATCH_AGENT_TOKEN = "agent-token";
    const request = new Request("http://localhost/api/test", {
      headers: { Authorization: "Bearer agent-token" },
    });
    await expect(authorizeRequest(request)).resolves.toEqual({
      authorized: true,
      type: "bearer",
      actor: "agent",
      throttleKey: expect.stringMatching(/^maintainer-cred:[0-9a-f]{32}$/),
      tier: "maintainer",
    });
    expect(mocks.auth).not.toHaveBeenCalled();
  });

  it("rejects unauthenticated OIDC requests with no session", async () => {
    process.env.DISPATCH_AUTH_MODE = "oidc";
    mocks.auth.mockResolvedValue(null);
    const request = new Request("http://localhost/api/test");
    await expect(authorizeRequest(request)).resolves.toEqual({ authorized: false });
  });
});

describe("resetAuthCaches", () => {
  beforeEach(() => { clearAll(); resetAuthCaches(); });
  afterEach(() => { clearAll(); });

  it("resets auth mode cache", () => {
    process.env.DISPATCH_AUTH_MODE = "basic";
    expect(getAuthMode()).toBe("basic");
    resetAuthCaches();
    delete process.env.DISPATCH_AUTH_MODE;
    expect(getAuthMode()).toBeUndefined();
  });

  it("resets accepted tokens cache", () => {
    process.env.DISPATCH_AGENT_TOKEN = "token1";
    expect(isAuthorizedBearerToken("token1")).toBe(true);
    resetAuthCaches();
    process.env.DISPATCH_AGENT_TOKEN = "token2";
    expect(isAuthorizedBearerToken("token1")).toBe(false);
    expect(isAuthorizedBearerToken("token2")).toBe(true);
  });
});

describe("bearer token tiers (#1111)", () => {
  const WORKER_TOKEN = "worker-tier-token";

  beforeEach(() => {
    clearAll();
    resetAuthCaches();
    resetRateLimits();
    mocks.auth.mockReset();
    mocks.auditCreate.mockReset();
    // Reset-proofing: mockReset() clears both the implementation and any
    // queued mockImplementationOnce entries (so a one-shot left over from an
    // earlier test cannot leak into this one), which is why the real limiter
    // (stashed on mocks.realCheckRateLimit by the vi.mock factory) is
    // re-asserted as the mock's default immediately after. Per-test
    // mockImplementationOnce overrides (set in the test, after this) still
    // win, as they are queued ahead of the default.
    mocks.checkRateLimit.mockReset();
    mocks.checkRateLimit.mockImplementation(mocks.realCheckRateLimit);
    process.env.DISPATCH_WORKER_TOKEN = WORKER_TOKEN;
  });
  afterEach(() => {
    clearAll();
  });

  function workerRequest(pathname: string, method = "GET"): Request {
    return new Request(`http://localhost${pathname}`, {
      method,
      headers: { Authorization: `Bearer ${WORKER_TOKEN}` },
    });
  }

  const workerAllowlistedRoutes: Array<[string, string]> = [
    ["GET", "/api/agents/saffron/next-task"],
    ["POST", "/api/agents/saffron/tasks/report"],
    ["POST", "/api/agents/saffron/heartbeat"],
    ["GET", "/api/agents/saffron/active-work"],
    ["GET", "/api/agents/saffron/queue"],
    ["GET", "/api/agents/saffron/work-summary"],
    ["GET", "/api/agent-work"],
    ["POST", "/api/agent-work/start"],
    ["POST", "/api/agent-work/checkpoint"],
    ["POST", "/api/agent-work/finish"],
    ["POST", "/api/issues/claim"],
    ["POST", "/api/issues/unclaim"],
    ["GET", "/api/issues/state"],
    ["POST", "/api/issues/status"],
    ["GET", "/api/issues"],
    ["GET", "/api/pr-fix-queue/queued"],
    ["GET", "/api/pr-fix-queue/history"],
    ["POST", "/api/pr-fix-queue/mark"],
    ["POST", "/api/pr-fix-queue/ack"],
  ];

  for (const [method, pathname] of workerAllowlistedRoutes) {
    it(`accepts a worker token on ${method} ${pathname}`, async () => {
      await expect(authorizeRequest(workerRequest(pathname, method))).resolves.toMatchObject({
        authorized: true,
        type: "bearer",
        tier: "worker",
      });
    });
  }

  const maintainerOnlyRoutes: Array<[string, string]> = [
    ["POST", "/api/agent-work"],
    ["POST", "/api/agent-work/sweep"],
    ["POST", "/api/pr-fix-queue/requeue"],
    ["POST", "/api/pr-fix-queue/sweep"],
    ["POST", "/api/sync"],
    ["POST", "/api/issues/move"],
    ["POST", "/api/issues/groom"],
    ["POST", "/api/groomer/run"],
    ["DELETE", "/api/automation/repos/foo/bar"],
    ["GET", "/api/automation/repos/foo/bar"],
    ["POST", "/api/issues/unassign"],
  ];

  for (const [method, pathname] of maintainerOnlyRoutes) {
    it(`forbids a worker token on ${method} ${pathname}`, async () => {
      await expect(authorizeRequest(workerRequest(pathname, method))).resolves.toEqual({
        authorized: false,
        forbidden: true,
        requiredTier: "maintainer",
      });
    });
  }

  it("records an auth_tier_denied audit row on a tier denial", async () => {
    await authorizeRequest(workerRequest("/api/sync", "POST"));
    expect(mocks.auditCreate).toHaveBeenCalledTimes(1);
    const call = mocks.auditCreate.mock.calls[0][0] as { data: Record<string, unknown> };
    expect(call.data.action).toBe("auth_tier_denied");
    expect(call.data.success).toBe(false);
  });

  it("a failing audit write never changes the tier-denial decision", async () => {
    // The audit write is best-effort and sits inside a try/catch: a DB
    // failure must not turn the 403 denial into a thrown/500 outcome.
    mocks.auditCreate.mockRejectedValueOnce(new Error("db down"));
    const forbidden: { authorized: false; forbidden: true; requiredTier: "maintainer" } = {
      authorized: false,
      forbidden: true,
      requiredTier: "maintainer",
    };
    const result = await authorizeRequest(workerRequest("/api/sync", "POST"));
    expect(result).toEqual(forbidden);
    // The write was attempted (then failed) and the result still maps to 403.
    expect(mocks.auditCreate).toHaveBeenCalledTimes(1);
    expect(authErrorResponse(forbidden).status).toBe(403);
  });

  it("a throwing rate-limiter never changes the tier-denial decision", async () => {
    // One-shot override on the wrapped limiter: the next checkRateLimit call
    // throws. Everything after reverts to the real limiter (the mock's
    // default implementation), so no restoration is needed in beforeEach.
    mocks.checkRateLimit.mockImplementationOnce(() => {
      throw new Error("limiter down");
    });
    const forbidden: { authorized: false; forbidden: true; requiredTier: "maintainer" } = {
      authorized: false,
      forbidden: true,
      requiredTier: "maintainer",
    };
    const result = await authorizeRequest(workerRequest("/api/sync", "POST"));
    expect(result).toEqual(forbidden);
    // The throw short-circuits before the prisma import: no audit row.
    expect(mocks.auditCreate).not.toHaveBeenCalled();
    expect(authErrorResponse(forbidden).status).toBe(403);
  });

  it("writes no audit row when the worker token is accepted", async () => {
    await authorizeRequest(workerRequest("/api/issues/claim", "POST"));
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it("throttles denial audit rows to one per actor/method/path per window", async () => {
    vi.useFakeTimers();
    try {
      const forbidden = { authorized: false, forbidden: true, requiredTier: "maintainer" } as const;
      await expect(authorizeRequest(workerRequest("/api/sync", "POST"))).resolves.toEqual(forbidden);
      await expect(authorizeRequest(workerRequest("/api/sync", "POST"))).resolves.toEqual(forbidden);
      await expect(authorizeRequest(workerRequest("/api/sync", "POST"))).resolves.toEqual(forbidden);
      expect(mocks.auditCreate).toHaveBeenCalledTimes(1);

      // A different path is a different per-path key — still denied, still audited.
      await expect(authorizeRequest(workerRequest("/api/issues/move", "POST"))).resolves.toEqual(forbidden);
      expect(mocks.auditCreate).toHaveBeenCalledTimes(2);

      // Advancing past the window re-opens auditing for the original path.
      vi.setSystemTime(Date.now() + 61_000);
      await expect(authorizeRequest(workerRequest("/api/sync", "POST"))).resolves.toEqual(forbidden);
      expect(mocks.auditCreate).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("caps per-actor denial audits even across distinct paths", async () => {
    for (let i = 0; i < 14; i += 1) {
      await authorizeRequest(workerRequest(`/api/issues/${i}/lane`, "POST"));
    }
    expect(mocks.auditCreate).toHaveBeenCalledTimes(10);
  });

  it("attributes denial audits to x-agent-name, never the bearer token", async () => {
    const request = new Request("http://localhost/api/sync", {
      method: "POST",
      headers: { Authorization: `Bearer ${WORKER_TOKEN}`, "x-agent-name": "courier-1" },
    });
    await authorizeRequest(request);
    expect(mocks.auditCreate).toHaveBeenCalledTimes(1);
    const call = mocks.auditCreate.mock.calls[0][0] as { data: Record<string, unknown> };
    expect(call.data.actor).toBe("courier-1");
    expect(JSON.stringify(call.data)).not.toContain(WORKER_TOKEN);
  });

  it("attributes BOUND worker denial audits to the token-derived identity, ignoring rotated x-agent-name (#1129 review)", async () => {
    // A denied alpha-bound worker previously could rotate the x-agent-name
    // header to bravo and either attribute the row to bravo or evade the
    // per-actor throttle. The audit row must follow the token.
    delete process.env.DISPATCH_WORKER_TOKEN;
    process.env.DISPATCH_WORKER_TOKENS = `alpha:bound-token`;
    const request = new Request("http://localhost/api/sync", {
      method: "POST",
      headers: { Authorization: "Bearer bound-token", "x-agent-name": "bravo" },
    });
    await authorizeRequest(request);
    expect(mocks.auditCreate).toHaveBeenCalledTimes(1);
    const call = mocks.auditCreate.mock.calls[0][0] as { data: Record<string, unknown> };
    expect(call.data.actor).toBe("alpha");
    // The throttle bucket must also derive from the token-derived identity.
    expect(JSON.stringify(call.data)).not.toContain("bound-token");
    expect(JSON.stringify(call.data)).not.toContain("bravo");
  });

  it("authorizeGroomerRequest preserves the worker-tier forbidden result", async () => {
    // No dedicated groomer token configured.
    await expect(authorizeGroomerRequest(workerRequest("/api/groomer/run", "POST"))).resolves.toEqual({
      authorized: false,
      forbidden: true,
      requiredTier: "maintainer",
    });

    // Groomer token configured but the caller presents the worker token.
    process.env.DISPATCH_GROOMER_TOKEN = "groomer-token";
    await expect(authorizeGroomerRequest(workerRequest("/api/groomer/run", "POST"))).resolves.toEqual({
      authorized: false,
      forbidden: true,
      requiredTier: "maintainer",
    });

    // The dedicated groomer token still authorizes at maintainer tier.
    const groomerRequest = new Request("http://localhost/api/groomer/run", {
      method: "POST",
      headers: { Authorization: "Bearer groomer-token" },
    });
    await expect(authorizeGroomerRequest(groomerRequest)).resolves.toMatchObject({
      authorized: true,
      type: "bearer",
      throttleKey: expect.stringMatching(/^groomer-cred:[0-9a-f]{32}$/),
      tier: "maintainer",
    });
  });

  it("does not escalate a groomer token that duplicates the worker token to maintainer", async () => {
    // The groomer token value is also the configured worker token: the tier
    // table resolves it to the lower worker tier, so the groomer route must
    // stay forbidden (fail-closed) rather than grant maintainer.
    process.env.DISPATCH_GROOMER_TOKEN = WORKER_TOKEN;
    await expect(authorizeGroomerRequest(workerRequest("/api/groomer/run", "POST"))).resolves.toEqual({
      authorized: false,
      forbidden: true,
      requiredTier: "maintainer",
    });
  });

  it("does not escalate a groomer token that duplicates a BOUND worker token to maintainer (#1129 review)", async () => {
    // The groomer token value is also a token listed in DISPATCH_WORKER_TOKENS:
    // the tier table resolves it to the lower worker tier, and the privileged
    // fallback must keep that fail-closed behaviour rather than promote the
    // value to the hosted-groomer maintainer identity.
    delete process.env.DISPATCH_WORKER_TOKEN;
    process.env.DISPATCH_WORKER_TOKENS = `alpha:${WORKER_TOKEN}`;
    process.env.DISPATCH_GROOMER_TOKEN = WORKER_TOKEN;
    const request = new Request("http://localhost/api/groomer/run", {
      method: "POST",
      headers: { Authorization: `Bearer ${WORKER_TOKEN}` },
    });
    await expect(authorizeGroomerRequest(request)).resolves.toEqual({
      authorized: false,
      forbidden: true,
      requiredTier: "maintainer",
    });
  });

  it("does not escalate an AMBIGUOUS bound token presented as the groomer token to maintainer (#1129 review)", async () => {
    // DISPATCH_WORKER_TOKENS="alpha:dup,bravo:dup" — the value is dropped from
    // the tier table as ambiguous, but its value MUST still fail-closed in the
    // privileged fallback so it cannot be promoted into the
    // hosted-groomer/maintainer identity through a value collision. The
    // ambiguous value is not a recognized identity at all, so the result here
    // is the same plain `authorized: false` (401 Unauthorized) the standard
    // auth path returns for an unknown token — what matters is that the
    // hostile escalation to maintainer is blocked.
    delete process.env.DISPATCH_WORKER_TOKEN;
    process.env.DISPATCH_WORKER_TOKENS = "alpha:dup,bravo:dup";
    process.env.DISPATCH_GROOMER_TOKEN = "dup";
    const request = new Request("http://localhost/api/groomer/run", {
      method: "POST",
      headers: { Authorization: "Bearer dup" },
    });
    const result = await authorizeGroomerRequest(request);
    expect(result).toEqual({ authorized: false });
    expect(result).not.toMatchObject({ tier: "maintainer" });
    // authErrorResponse maps a plain `authorized: false` to 401, so the
    // ambiguous value is denied rather than escalated.
    expect(authErrorResponse(result as Extract<typeof result, { authorized: false }>).status).toBe(401);
  });

  it("denies the exact 3-env ambiguous-token/legacy collision at the worker route gate (#1129 review)", async () => {
    // DISPATCH_WORKER_TOKENS="alpha:shared,bravo:shared" + DISPATCH_WORKER_TOKEN="shared".
    // The previous implementation demoted "shared" to the legacy unbound
    // worker credential ({ tier: "worker", legacyUnbound: true }) and let it
    // bypass the binding gate on identity-scoped worker routes. The #1129
    // contract requires fail-closed: the ambiguous value is rejected
    // outright, even though its value matches DISPATCH_WORKER_TOKEN, and the
    // standard auth path returns plain `authorized: false` (401). The
    // groomer fallback above already pins the maintainer-escape path; this
    // test pins the worker-route path for completeness.
    delete process.env.DISPATCH_GROOMER_TOKEN;
    process.env.DISPATCH_WORKER_TOKENS = "alpha:shared,bravo:shared";
    process.env.DISPATCH_WORKER_TOKEN = "shared";
    resetAuthCaches();
    const request = new Request("http://localhost/api/agents/alpha/next-task", {
      method: "GET",
      headers: { Authorization: "Bearer shared" },
    });
    const result = await authorizeRequest(request);
    expect(result).toEqual({ authorized: false });
    expect(result).not.toMatchObject({ tier: "worker", legacyUnbound: true });
    expect(result).not.toMatchObject({ tier: "worker" });
    expect(authErrorResponse(result as Extract<typeof result, { authorized: false }>).status).toBe(401);
  });

  it("still authorizes a distinct, non-worker groomer token at maintainer tier", async () => {
    // Sanity check that the new worker-configured-value guard does not
    // regress the plain happy path: a unique groomer token unrelated to any
    // worker credential still escalates to the maintainer tier.
    delete process.env.DISPATCH_WORKER_TOKEN;
    process.env.DISPATCH_GROOMER_TOKEN = "groomer-token";
    const request = new Request("http://localhost/api/groomer/run", {
      method: "POST",
      headers: { Authorization: "Bearer groomer-token" },
    });
    await expect(authorizeGroomerRequest(request)).resolves.toMatchObject({
      authorized: true,
      type: "bearer",
      tier: "maintainer",
    });
  });

  it("authErrorResponse maps a tier denial to 403 naming the maintainer tier", async () => {
    const res = authErrorResponse({ authorized: false, forbidden: true, requiredTier: "maintainer" });
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error: string };
    expect(body.error).toContain("maintainer");
  });

  it("authErrorResponse maps a plain unauthorized result to 401", async () => {
    const res = authErrorResponse({ authorized: false });
    expect(res.status).toBe(401);
    const body = (await res.json()) as { error: string };
    expect(body.error).toBe("Unauthorized");
  });

  it("defaults unknown routes to maintainer for worker tokens", async () => {
    await expect(authorizeRequest(workerRequest("/api/something/new", "PATCH"))).resolves.toEqual({
      authorized: false,
      forbidden: true,
      requiredTier: "maintainer",
    });
  });

  it("does not match lookalike paths or wrong methods in the worker allowlist", () => {
    expect(requiredTierForRoute("/api/agent-work-evil", "POST")).toBe("maintainer");
    expect(requiredTierForRoute("/api/agent-work/sweep", "POST")).toBe("maintainer");
    expect(requiredTierForRoute("/api/issues/claim", "GET")).toBe("maintainer");
    expect(requiredTierForRoute("/api/agents/saffron/next-task", "GET")).toBe("worker");
    expect(requiredTierForRoute("/api/issues/state", "GET")).toBe("worker");
    // The groomer undo endpoint is maintainer-only (dispatch#1738).
    expect(requiredTierForRoute("/api/groomer/applications/abc123/undo", "POST")).toBe("maintainer");
  });

  it("admits worker tokens to the execution observation endpoint (#1495), POST only", () => {
    expect(requiredTierForRoute("/api/agent-work/observations", "POST")).toBe("worker");
    expect(requiredTierForRoute("/api/agent-work/observations", "GET")).toBe("maintainer");
    expect(requiredTierForRoute("/api/agent-work/observations-evil", "POST")).toBe("maintainer");
  });

  it("keeps DISPATCH_AGENT_TOKEN at maintainer rights", async () => {
    delete process.env.DISPATCH_WORKER_TOKEN;
    process.env.DISPATCH_AGENT_TOKEN = "agent-token";
    const request = new Request("http://localhost/api/pr-fix-queue/requeue", {
      method: "POST",
      headers: { Authorization: "Bearer agent-token" },
    });
    await expect(authorizeRequest(request)).resolves.toMatchObject({
      authorized: true,
      type: "bearer",
      tier: "maintainer",
    });
  });

  it("fails closed on a cross-tier duplicate: a token in both tiers cannot authenticate as maintainer", async () => {
    // Same value in the worker and maintainer env vars — must resolve to the
    // LOWER worker tier, never escalate to maintainer.
    process.env.DISPATCH_AGENT_TOKEN = WORKER_TOKEN;
    const request = new Request("http://localhost/api/agent-work/sweep", {
      method: "POST",
      headers: { Authorization: `Bearer ${WORKER_TOKEN}` },
    });
    await expect(authorizeRequest(request)).resolves.toEqual({
      authorized: false,
      forbidden: true,
      requiredTier: "maintainer",
    });
    // The tier denial was audited once (fresh throttle window per test).
    expect(mocks.auditCreate).toHaveBeenCalledTimes(1);

    // The same token still works at worker tier on an allowlisted route.
    const workerRouteRequest = new Request("http://localhost/api/agents/saffron/next-task", {
      headers: { Authorization: `Bearer ${WORKER_TOKEN}` },
    });
    await expect(authorizeRequest(workerRouteRequest)).resolves.toMatchObject({
      authorized: true,
      type: "bearer",
      tier: "worker",
    });
  });

  it("resolves non-bearer modes to maintainer even with only a worker token configured", async () => {
    process.env.DISPATCH_AUTH_MODE = "disabled";
    const request = new Request("http://localhost/api/sync", { method: "POST" });
    await expect(authorizeRequest(request)).resolves.toMatchObject({
      authorized: true,
      tier: "maintainer",
    });
  });

  it("enforces the worker allowlist in basic mode, not just legacy", async () => {
    // basic mode: authenticateRequest parses the bearer and resolves its tier
    // before the mode branch, so the tier table must apply identically here
    // (regression lock — previously only legacy mode was covered).
    process.env.DISPATCH_AUTH_MODE = "basic";
    process.env.DISPATCH_AUTH_USERNAME = "operator";
    process.env.DISPATCH_AUTH_PASSWORD = "s3cret";

    // Maintainer-only route: worker token is forbidden, not silently rejected.
    await expect(authorizeRequest(workerRequest("/api/sync", "POST"))).resolves.toEqual({
      authorized: false,
      forbidden: true,
      requiredTier: "maintainer",
    });

    // Worker-allowlisted route: same token resolves at worker tier.
    await expect(authorizeRequest(workerRequest("/api/agents/saffron/next-task"))).resolves.toMatchObject({
      authorized: true,
      type: "bearer",
      tier: "worker",
    });
  });

  it("enforces the worker allowlist in oidc mode, not just legacy", async () => {
    // oidc mode: the bearer path is structurally identical to legacy — no
    // OIDC env vars are needed for bearer resolution (validateOidcConfig is
    // a startup-only check) and the NextAuth session lookup is only reached
    // when header auth fails. The worker allowlist must still apply.
    process.env.DISPATCH_AUTH_MODE = "oidc";

    // Maintainer-only route: worker token is forbidden, and the OIDC session
    // fallback must not rescue it.
    await expect(authorizeRequest(workerRequest("/api/agent-work/sweep", "POST"))).resolves.toEqual({
      authorized: false,
      forbidden: true,
      requiredTier: "maintainer",
    });
    expect(mocks.auth).not.toHaveBeenCalled();

    // Worker-allowlisted route: same token resolves at worker tier.
    await expect(authorizeRequest(workerRequest("/api/agents/saffron/next-task"))).resolves.toMatchObject({
      authorized: true,
      type: "bearer",
      tier: "worker",
    });
  });
});

describe("bound worker identity (#1129)", () => {
  const BOUND_TOKEN = "bound-worker-token";

  beforeEach(() => {
    clearAll();
    resetAuthCaches();
    resetRateLimits();
    process.env.DISPATCH_WORKER_TOKENS = `alpha:${BOUND_TOKEN}`;
  });
  afterEach(() => {
    clearAll();
  });

  function boundRequest(pathname: string, method = "GET", headers: Record<string, string> = {}): Request {
    return new Request(`http://localhost${pathname}`, {
      method,
      headers: { Authorization: `Bearer ${BOUND_TOKEN}`, ...headers },
    });
  }

  it("derives actor and agentName from the token, ignoring x-agent-name", async () => {
    const result = await authorizeRequest(
      boundRequest("/api/agents/alpha/next-task", "GET", { "x-agent-name": "bravo" }),
    );
    expect(result).toMatchObject({
      authorized: true,
      type: "bearer",
      tier: "worker",
      agentName: "alpha",
      actor: "alpha",
    });
  });

  it("authenticateRequest carries the bound agentName", () => {
    expect(authenticateRequest(boundRequest("/api/agents/alpha/next-task"))).toEqual({
      authorized: true,
      type: "bearer",
      tier: "worker",
      agentName: "alpha",
    });
  });

  it("getAuthorizedActor ignores a body fallback for a bound worker", async () => {
    const auth = await authorizeRequest(boundRequest("/api/issues/status", "POST"));
    expect(getAuthorizedActor(auth, boundRequest("/api/issues/status", "POST"), "bravo")).toBe("alpha");
  });

  it("getBoundWorkerAgent returns the bound agent and undefined for maintainers", async () => {
    const bound = await authorizeRequest(boundRequest("/api/agents/alpha/next-task"));
    expect(getBoundWorkerAgent(bound)).toBe("alpha");

    delete process.env.DISPATCH_WORKER_TOKENS;
    resetAuthCaches();
    process.env.DISPATCH_AGENT_TOKEN = "maintainer-token";
    const maintainer = await authorizeRequest(
      new Request("http://localhost/api/agents/alpha/next-task", {
        headers: { Authorization: "Bearer maintainer-token" },
      }),
    );
    expect(getBoundWorkerAgent(maintainer)).toBeUndefined();
  });

  it("keeps the x-agent-name fallback for maintainer tokens", async () => {
    delete process.env.DISPATCH_WORKER_TOKENS;
    resetAuthCaches();
    process.env.DISPATCH_AGENT_TOKEN = "maintainer-token";
    const result = await authorizeRequest(
      new Request("http://localhost/api/test", {
        headers: { Authorization: "Bearer maintainer-token", "x-agent-name": "bravo" },
      }),
    );
    expect(result).toMatchObject({ authorized: true, tier: "maintainer", actor: "bravo" });
  });

  it("legacy unbound worker token still resolves at worker tier (denied at the route gate)", async () => {
    delete process.env.DISPATCH_WORKER_TOKENS;
    resetAuthCaches();
    process.env.DISPATCH_WORKER_TOKEN = "legacy-token";
    const result = await authorizeRequest(
      new Request("http://localhost/api/agents/alpha/next-task", {
        headers: { Authorization: "Bearer legacy-token" },
      }),
    );
    expect(result).toMatchObject({ authorized: true, tier: "worker" });
    expect(getBoundWorkerAgent(result)).toBeUndefined();
  });
});

describe("enforceWorkerAgentScope (#1129)", () => {
  beforeEach(() => {
    resetRateLimits();
    mocks.auditCreate.mockReset();
  });

  it("allows maintainer, oidc, basic and disabled callers for any agent", async () => {
    await expect(
      enforceWorkerAgentScope(
        { authorized: true, type: "oidc", actor: "operator", throttleKey: "oidc:operator", tier: "maintainer" },
        "any-agent",
      ),
    ).resolves.toBeNull();
    await expect(
      enforceWorkerAgentScope(
        { authorized: true, type: "basic", username: "operator", actor: "operator", throttleKey: "basic:operator", tier: "maintainer" },
        "any-agent",
      ),
    ).resolves.toBeNull();
    await expect(
      enforceWorkerAgentScope(
        { authorized: true, type: "disabled", actor: "operator", throttleKey: "disabled:operator", tier: "maintainer" },
        "any-agent",
      ),
    ).resolves.toBeNull();
    await expect(
      enforceWorkerAgentScope(
        { authorized: true, type: "bearer", actor: "operator", throttleKey: "maintainer-cred:test", tier: "maintainer" },
        "any-agent",
      ),
    ).resolves.toBeNull();
  });

  it("allows a bound worker acting for its own agent", async () => {
    await expect(
      enforceWorkerAgentScope(
        { authorized: true, type: "bearer", actor: "alpha", throttleKey: "agent:alpha", tier: "worker", agentName: "alpha" },
        "alpha",
      ),
    ).resolves.toBeNull();
  });

  it("denies a bound worker acting for another agent with a 403 and no token leak", async () => {
    const res = await enforceWorkerAgentScope(
      { authorized: true, type: "bearer", actor: "alpha", throttleKey: "agent:alpha", tier: "worker", agentName: "alpha" },
      "bravo",
    );
    expect(res?.status).toBe(403);
    const body = (await res!.json()) as { error: string };
    expect(body.error).toContain("alpha");
    expect(body.error).toContain("bravo");
  });

  it("writes a best-effort worker_scope_denied audit row on denial", async () => {
    await enforceWorkerAgentScope(
      { authorized: true, type: "bearer", actor: "alpha", throttleKey: "agent:alpha", tier: "worker", agentName: "alpha" },
      "bravo",
    );
    expect(mocks.auditCreate).toHaveBeenCalledTimes(1);
    const call = mocks.auditCreate.mock.calls[0][0] as { data: Record<string, unknown> };
    expect(call.data.action).toBe("worker_scope_denied");
    expect(call.data.success).toBe(false);
    expect(call.data.actor).toBe("alpha");
    expect(JSON.stringify(call.data)).not.toContain("bound-worker-token");
  });

  it("a failing scope-denial audit write never changes the 403 decision", async () => {
    mocks.auditCreate.mockRejectedValueOnce(new Error("db down"));
    const res = await enforceWorkerAgentScope(
      { authorized: true, type: "bearer", actor: "alpha", throttleKey: "agent:alpha", tier: "worker", agentName: "alpha" },
      "bravo",
    );
    expect(res?.status).toBe(403);
  });

  it("a throwing rate limiter never changes the 403 decision", async () => {
    mocks.checkRateLimit.mockImplementationOnce(() => {
      throw new Error("limiter down");
    });
    const res = await enforceWorkerAgentScope(
      { authorized: true, type: "bearer", actor: "alpha", throttleKey: "agent:alpha", tier: "worker", agentName: "alpha" },
      "bravo",
    );
    expect(res?.status).toBe(403);
  });

  it("throttles scope-denial audit rows per actor", async () => {
    vi.useFakeTimers();
    try {
      for (let i = 0; i < 14; i += 1) {
        await enforceWorkerAgentScope(
          { authorized: true, type: "bearer", actor: "alpha", throttleKey: "agent:alpha", tier: "worker", agentName: "alpha" },
          "bravo",
        );
      }
      expect(mocks.auditCreate).toHaveBeenCalledTimes(10);
    } finally {
      vi.useRealTimers();
    }
  });

  it("denies an unbound legacy worker token with a 403 naming the migration env var", async () => {
    const res = await enforceWorkerAgentScope(
      { authorized: true, type: "bearer", actor: "agent", throttleKey: "worker-cred:test", tier: "worker" },
      "alpha",
    );
    expect(res?.status).toBe(403);
    const body = (await res!.json()) as { error: string };
    expect(body.error).toContain("DISPATCH_WORKER_TOKENS");
  });

  it("enforceWorkerBound passes bound workers and maintainers, denies unbound workers", async () => {
    await expect(
      enforceWorkerBound({ authorized: true, type: "bearer", actor: "alpha", throttleKey: "agent:alpha", tier: "worker", agentName: "alpha" }),
    ).resolves.toBeNull();
    await expect(
      enforceWorkerBound({ authorized: true, type: "bearer", actor: "operator", throttleKey: "maintainer-cred:test", tier: "maintainer" }),
    ).resolves.toBeNull();
    const res = await enforceWorkerBound({ authorized: true, type: "bearer", actor: "agent", throttleKey: "worker-cred:test", tier: "worker" });
    expect(res?.status).toBe(403);
  });
});

describe("throttle identity is credential-derived (#1322)", () => {
  const MAINTAINER_TOKEN = "maintainer-token-1322";
  const LEGACY_TOKEN = "legacy-worker-token-1322";

  function bearerRequest(pathname: string, token: string, agentHeader?: string) {
    return new Request(`http://localhost${pathname}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        ...(agentHeader ? { "x-agent-name": agentHeader } : {}),
      },
    });
  }

  beforeEach(() => {
    clearAll();
    resetAuthCaches();
    resetRateLimits();
    mocks.auditCreate.mockReset();
  });
  afterEach(() => {
    clearAll();
    resetRateLimits();
  });

  it("keeps one throttle key across rotated x-agent-name headers for the maintainer token", async () => {
    process.env.DISPATCH_AGENT_TOKEN = MAINTAINER_TOKEN;

    const first = await authorizeRequest(bearerRequest("/api/issues/status", MAINTAINER_TOKEN, "rot-a"));
    const second = await authorizeRequest(bearerRequest("/api/issues/status", MAINTAINER_TOKEN, "rot-b"));
    if (!first.authorized || !second.authorized) throw new Error("expected authorization");

    // Audit attribution still follows the header for readability...
    expect(first.actor).toBe("rot-a");
    expect(second.actor).toBe("rot-b");
    // ...but the throttle identity is credential-derived and header-immune.
    expect(first.throttleKey).toBe(second.throttleKey);
    expect(first.throttleKey).toMatch(/^maintainer-cred:[0-9a-f]{32}$/);
    expect(first.throttleKey).not.toContain(MAINTAINER_TOKEN);
  });

  it("exhausts one window across x-agent-name rotations — rotating the header opens no fresh window", async () => {
    process.env.DISPATCH_AGENT_TOKEN = MAINTAINER_TOKEN;

    const limit = { limit: 3, windowMs: 60_000 };
    const allowed: boolean[] = [];
    for (let i = 0; i < 6; i += 1) {
      const auth = await authorizeRequest(bearerRequest("/api/issues/status", MAINTAINER_TOKEN, `rot-${i}`));
      if (!auth.authorized) throw new Error("expected authorization");
      allowed.push(enforceRateLimit(`status:${auth.throttleKey}`, limit) === null);
    }
    expect(allowed).toEqual([true, true, true, false, false, false]);
  });

  it("keeps bound worker windows per agent and immune to header rotation", async () => {
    process.env.DISPATCH_WORKER_TOKENS = "alpha:tok-alpha,bravo:tok-bravo";

    for (const header of ["spoof-1", "spoof-2"]) {
      const alpha = await authorizeRequest(bearerRequest("/api/issues/status", "tok-alpha", header));
      if (!alpha.authorized) throw new Error("expected authorization");
      expect(alpha.throttleKey).toBe("agent:alpha");
    }
    const bravo = await authorizeRequest(bearerRequest("/api/issues/status", "tok-bravo", "alpha"));
    if (!bravo.authorized) throw new Error("expected authorization");
    expect(bravo.throttleKey).toBe("agent:bravo");

    const limit = { limit: 2, windowMs: 60_000 };
    expect(enforceRateLimit("status:agent:alpha", limit)).toBeNull();
    expect(enforceRateLimit("status:agent:alpha", limit)).toBeNull();
    expect(enforceRateLimit("status:agent:alpha", limit)?.status).toBe(429);
    // Exhausting alpha's bucket must not touch bravo's per-agent window.
    expect(enforceRateLimit("status:agent:bravo", limit)).toBeNull();
  });

  it("gives the legacy unbound worker token a stable bucket, distinct from the maintainer bucket", async () => {
    process.env.DISPATCH_WORKER_TOKEN = LEGACY_TOKEN;
    process.env.DISPATCH_AGENT_TOKEN = MAINTAINER_TOKEN;

    const unbound = await authorizeRequest(bearerRequest("/api/issues/status", LEGACY_TOKEN, "worker-x"));
    const unboundAgain = await authorizeRequest(bearerRequest("/api/issues/status", LEGACY_TOKEN, "worker-y"));
    const maintainer = await authorizeRequest(bearerRequest("/api/issues/status", MAINTAINER_TOKEN));
    if (!unbound.authorized || !unboundAgain.authorized || !maintainer.authorized) {
      throw new Error("expected authorization");
    }

    expect(unbound.throttleKey).toBe(unboundAgain.throttleKey);
    expect(unbound.throttleKey).toMatch(/^worker-cred:[0-9a-f]{32}$/);
    expect(unbound.throttleKey).not.toContain(LEGACY_TOKEN);
    expect(unbound.throttleKey).not.toBe(maintainer.throttleKey);
  });

  it("caps tier-denial audits per credential even when the unbound worker rotates x-agent-name", async () => {
    process.env.DISPATCH_WORKER_TOKEN = LEGACY_TOKEN;

    for (let i = 0; i < 14; i += 1) {
      await authorizeRequest(bearerRequest(`/api/issues/${i}/lane`, LEGACY_TOKEN, `rot-${i}`));
    }
    // One overall per-credential ceiling: the rotation cannot fan out into
    // fresh per-actor buckets (pre-#1322 this wrote 14 rows).
    expect(mocks.auditCreate).toHaveBeenCalledTimes(10);
  });
});
