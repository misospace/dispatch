import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { TEST_AGENT_TOKEN as mockToken, makeDispatchEnvMock, authedRequest } from "@/test/route-helpers";

process.env.DISPATCH_AGENT_TOKEN = mockToken;

vi.mock("@/lib/dispatch-env", () =>
  makeDispatchEnvMock(mockToken, { "test-worker-token": "worker" }, { "bound-token": "alpha" }),
);

const { mocks } = vi.hoisted(() => ({
  mocks: {
    upsert: vi.fn(),
    auditCreate: vi.fn(),
  },
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    laneConsumerSignal: { upsert: mocks.upsert },
    auditLog: { create: mocks.auditCreate },
  },
}));

import { POST } from "./route";
import { resetAuthCaches } from "@/lib/auth";
import { resetRateLimits } from "@/lib/rate-limit";
import { setLaneConfig } from "@/lib/lane-config";

const TEST_AGENT = "test-agent";

function makeRequest(body: unknown, options: { token?: string; agentName?: string } = {}) {
  const { token = mockToken, agentName = TEST_AGENT } = options;
  return POST(authedRequest(`http://localhost/api/agents/${agentName}/lane-signal`, { method: "POST", token, body }), {
    params: Promise.resolve({ agentName }),
  });
}

describe("POST /api/agents/[agentName]/lane-signal", () => {
  beforeEach(() => {
    delete process.env.DISPATCH_AUTH_MODE;
    resetAuthCaches();
    resetRateLimits();
    vi.clearAllMocks();
    mocks.upsert.mockResolvedValue({});
  });

  afterEach(() => {
    delete process.env.DISPATCH_LANE_SIGNAL_TTL_MS;
  });

  it("returns 401 when no auth header is present", async () => {
    const res = await POST(
      new Request(`http://localhost/api/agents/${TEST_AGENT}/lane-signal`, { method: "POST" }),
      { params: Promise.resolve({ agentName: TEST_AGENT }) },
    );

    expect(res.status).toBe(401);
    expect((await res.json()).error).toBe("Unauthorized");
    expect(mocks.upsert).not.toHaveBeenCalled();
  });

  it("returns 401 for a bad bearer token", async () => {
    const res = await POST(
      new Request(`http://localhost/api/agents/${TEST_AGENT}/lane-signal`, {
        method: "POST",
        headers: { Authorization: "Bearer wrong-token" },
      }),
      { params: Promise.resolve({ agentName: TEST_AGENT }) },
    );

    expect(res.status).toBe(401);
    expect(mocks.upsert).not.toHaveBeenCalled();
  });

  it("accepts a single signal and records it", async () => {
    const res = await makeRequest({ lane: "local", availability: "available" });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.agentName).toBe(TEST_AGENT);
    expect(body.signals).toHaveLength(1);
    expect(body.signals[0]).toMatchObject({ lane: "local", availability: "available" });

    expect(mocks.upsert).toHaveBeenCalledTimes(1);
    const arg = mocks.upsert.mock.calls[0][0];
    expect(arg.where).toEqual({ lane_agentName: { lane: "local", agentName: TEST_AGENT } });
    expect(arg.create.lane).toBe("local");
    expect(arg.create.agentName).toBe(TEST_AGENT);
    expect(arg.create.availability).toBe("available");
    expect(arg.create.observedAt).toBeInstanceOf(Date);
    expect(arg.update.availability).toBe("available");
  });

  it("resolves an aliased lane to its configured lane", async () => {
    const res = await makeRequest({ lane: "NORMAL", availability: "busy" });

    expect(res.status).toBe(200);
    const arg = mocks.upsert.mock.calls[0][0];
    expect(arg.create.lane).toBe("local");
    expect((await res.json()).signals[0].lane).toBe("local");
  });

  it("stamps the observation with the server clock", async () => {
    const res = await makeRequest({
      lane: "local",
      availability: "available",
      observedAt: "2020-01-01T00:00:00.000Z",
    });

    expect(res.status).toBe(200);
    const arg = mocks.upsert.mock.calls[0][0];
    expect(arg.create.observedAt.getTime()).toBeGreaterThan(Date.now() - 60_000);
    expect((await res.json()).signals[0].observedAt).not.toBe("2020-01-01T00:00:00.000Z");
  });

  it("accepts several signals in one request", async () => {
    const res = await makeRequest({
      signals: [
        { lane: "local", availability: "available" },
        { lane: "cloud", availability: "busy", reason: "model busy" },
      ],
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.signals).toHaveLength(2);
    expect(mocks.upsert).toHaveBeenCalledTimes(2);
    expect(mocks.upsert.mock.calls[1][0].create.lane).toBe("cloud");
    expect(mocks.upsert.mock.calls[1][0].create.reason).toBe("model busy");
  });

  it("trims the reason and keeps an explicit null retryAfter", async () => {
    const res = await makeRequest({
      lane: "local",
      availability: "unavailable",
      reason: "  no quota  ",
      retryAfter: null,
    });

    expect(res.status).toBe(200);
    const arg = mocks.upsert.mock.calls[0][0];
    expect(arg.create.reason).toBe("no quota");
    expect(arg.create.retryAfter).toBeNull();
  });

  it("accepts an ISO retryAfter and an epoch retryAfter", async () => {
    const iso = await makeRequest({
      lane: "local",
      availability: "busy",
      retryAfter: "2026-12-25T12:30:00.000Z",
    });
    expect(iso.status).toBe(200);
    expect(mocks.upsert.mock.calls[0][0].create.retryAfter.toISOString()).toBe(
      "2026-12-25T12:30:00.000Z",
    );

    const epoch = await makeRequest({
      lane: "local",
      availability: "busy",
      retryAfter: 1795516200000,
    });
    expect(epoch.status).toBe(200);
    expect(mocks.upsert.mock.calls[1][0].create.retryAfter.getTime()).toBe(1795516200000);
  });

  it("rejects an unknown lane", async () => {
    const res = await makeRequest({ lane: "nowhere", availability: "available" });

    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('Invalid lane: "nowhere"');
    expect(mocks.upsert).not.toHaveBeenCalled();
  });

  it("rejects an unknown availability", async () => {
    const res = await makeRequest({ lane: "local", availability: "maybe" });

    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("Invalid availability");
    expect(mocks.upsert).not.toHaveBeenCalled();
  });

  it("rejects an invalid retryAfter", async () => {
    const res = await makeRequest({
      lane: "local",
      availability: "busy",
      retryAfter: "not-a-date",
    });

    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("Invalid retryAfter");
    expect(mocks.upsert).not.toHaveBeenCalled();
  });

  it("rejects a non-positive epoch retryAfter", async () => {
    const res = await makeRequest({
      lane: "local",
      availability: "busy",
      retryAfter: -5,
    });

    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("Invalid retryAfter");
  });

  it("rejects an empty signal list", async () => {
    const res = await makeRequest({ signals: [] });

    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("at least one signal");
    expect(mocks.upsert).not.toHaveBeenCalled();
  });

  it("rejects more than 32 signals", async () => {
    const signals = Array.from({ length: 33 }, () => ({ lane: "local", availability: "available" }));
    const res = await makeRequest({ signals });

    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("at most 32 signals");
    expect(mocks.upsert).not.toHaveBeenCalled();
  });

  it("rejects a malformed body", async () => {
    const res = await POST(
      new Request(`http://localhost/api/agents/${TEST_AGENT}/lane-signal`, {
        method: "POST",
        headers: { Authorization: `Bearer ${mockToken}`, "Content-Type": "application/json" },
        body: "not json",
      }),
      { params: Promise.resolve({ agentName: TEST_AGENT }) },
    );

    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("Invalid JSON body");
  });

  it("returns 500 when the write fails", async () => {
    mocks.upsert.mockRejectedValue(new Error("connection refused"));

    const res = await makeRequest({ lane: "local", availability: "available" });

    expect(res.status).toBe(500);
    expect((await res.json()).error).toBe("Failed to record lane consumer signal");
  });
});

describe("POST /api/agents/[agentName]/lane-signal — identity scope", () => {
  beforeEach(() => {
    delete process.env.DISPATCH_AUTH_MODE;
    resetAuthCaches();
    resetRateLimits();
    vi.clearAllMocks();
    mocks.upsert.mockResolvedValue({});
  });

  it("allows a bound worker to report for its own agent", async () => {
    setLaneConfig({
      lanes: [
        { id: "local", title: "Local", claimable: true, role: "default", consumers: ["alpha"] },
        { id: "backlog", title: "Backlog", claimable: false },
      ],
    });

    const res = await makeRequest(
      { lane: "local", availability: "available" },
      { token: "bound-token", agentName: "alpha" },
    );

    expect(res.status).toBe(200);
    expect(mocks.upsert.mock.calls[0][0].create.agentName).toBe("alpha");
  });

  it("refuses a bound worker reporting for another agent", async () => {
    const res = await makeRequest(
      { lane: "local", availability: "available" },
      { token: "bound-token", agentName: "bravo" },
    );

    expect(res.status).toBe(403);
    expect(mocks.upsert).not.toHaveBeenCalled();
  });

  it("refuses the unbound legacy worker token", async () => {
    const res = await makeRequest(
      { lane: "local", availability: "available" },
      { token: "test-worker-token", agentName: "alpha" },
    );

    expect(res.status).toBe(403);
    expect(mocks.upsert).not.toHaveBeenCalled();
  });
});

describe("POST /api/agents/[agentName]/lane-signal — lane membership", () => {
  beforeEach(() => {
    delete process.env.DISPATCH_AUTH_MODE;
    resetAuthCaches();
    resetRateLimits();
    vi.clearAllMocks();
    mocks.upsert.mockResolvedValue({});
  });

  it("refuses a bound worker reporting a lane its agent is not a declared consumer of", async () => {
    setLaneConfig({
      lanes: [
        { id: "local", title: "Local", claimable: true, role: "default", consumers: ["beta"] },
        { id: "cloud", title: "Cloud", claimable: true },
        { id: "backlog", title: "Backlog", claimable: false },
      ],
    });

    const res = await makeRequest(
      { lane: "local", availability: "unavailable" },
      { token: "bound-token", agentName: "alpha" },
    );

    expect(res.status).toBe(403);
    expect((await res.json()).error).toContain("not a declared consumer");
    expect(mocks.upsert).not.toHaveBeenCalled();
    const denial = mocks.auditCreate.mock.calls
      .map((call) => call[0].data)
      .find((data) => data.action === "lane_membership_denied");
    expect(denial).toBeDefined();
    expect(denial.actor).toBe("alpha");
  });

  it("refuses a bound worker on a lane without a declared consumer allowlist", async () => {
    const res = await makeRequest(
      { lane: "local", availability: "available" },
      { token: "bound-token", agentName: "alpha" },
    );

    expect(res.status).toBe(403);
    expect((await res.json()).error).toContain("not a declared consumer");
    expect(mocks.upsert).not.toHaveBeenCalled();
  });

  it("allows a bound worker reporting a declared lane with a case-insensitive match", async () => {
    setLaneConfig({
      lanes: [
        { id: "local", title: "Local", claimable: true, role: "default", consumers: ["ALPHA"] },
        { id: "backlog", title: "Backlog", claimable: false },
      ],
    });

    const res = await makeRequest(
      { lane: "local", availability: "busy" },
      { token: "bound-token", agentName: "alpha" },
    );

    expect(res.status).toBe(200);
    expect(mocks.upsert).toHaveBeenCalledTimes(1);
  });

  it("checks membership against the resolved lane for an aliased report", async () => {
    setLaneConfig({
      lanes: [
        { id: "local", title: "Local", claimable: true, role: "default", consumers: ["alpha"] },
        { id: "frontier", title: "Frontier", claimable: true, role: "escalation" },
        { id: "backlog", title: "Backlog", claimable: false },
      ],
      laneAliases: { normal: "local", escalated: "frontier" },
    });

    const allowed = await makeRequest(
      { lane: "NORMAL", availability: "available" },
      { token: "bound-token", agentName: "alpha" },
    );
    expect(allowed.status).toBe(200);
    expect(mocks.upsert.mock.calls[0][0].create.lane).toBe("local");

    // The alias resolves to a lane that does not declare the agent: refused.
    const refused = await makeRequest(
      { lane: "ESCALATED", availability: "available" },
      { token: "bound-token", agentName: "alpha" },
    );
    expect(refused.status).toBe(403);
    expect(mocks.upsert).toHaveBeenCalledTimes(1);
  });

  it("allows a bound worker reporting a lane its agent is a declared consumer of", async () => {
    setLaneConfig({
      lanes: [
        { id: "local", title: "Local", claimable: true, role: "default", consumers: ["alpha"] },
        { id: "backlog", title: "Backlog", claimable: false },
      ],
    });

    const res = await makeRequest(
      { lane: "local", availability: "busy" },
      { token: "bound-token", agentName: "alpha" },
    );

    expect(res.status).toBe(200);
    expect(mocks.upsert).toHaveBeenCalledTimes(1);
    expect(mocks.upsert.mock.calls[0][0].create.agentName).toBe("alpha");
  });

  it("allows a maintainer to report a restricted lane for any agent", async () => {
    setLaneConfig({
      lanes: [
        { id: "local", title: "Local", claimable: true, role: "default", consumers: ["beta"] },
        { id: "backlog", title: "Backlog", claimable: false },
      ],
    });

    const res = await makeRequest(
      { lane: "local", availability: "available" },
      { token: mockToken, agentName: "bravo" },
    );

    expect(res.status).toBe(200);
    expect(mocks.upsert.mock.calls[0][0].create.agentName).toBe("bravo");
  });

  it("refuses the whole batch when one lane is not a declared consumer", async () => {
    setLaneConfig({
      lanes: [
        { id: "local", title: "Local", claimable: true, role: "default", consumers: ["beta"] },
        { id: "cloud", title: "Cloud", claimable: true },
        { id: "backlog", title: "Backlog", claimable: false },
      ],
    });

    const res = await makeRequest(
      {
        signals: [
          { lane: "cloud", availability: "available" },
          { lane: "local", availability: "unavailable" },
        ],
      },
      { token: "bound-token", agentName: "alpha" },
    );

    expect(res.status).toBe(403);
    expect(mocks.upsert).not.toHaveBeenCalled();
  });
});
