import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { TEST_AGENT_TOKEN as mockToken, makeDispatchEnvMock, authedRequest } from "@/test/route-helpers";

process.env.DISPATCH_AGENT_TOKEN = mockToken;

vi.mock("@/lib/dispatch-env", () =>
  makeDispatchEnvMock(mockToken, { "test-worker-token": "worker" }, { "bound-token": "alpha" }),
);

const { mocks } = vi.hoisted(() => ({
  mocks: {
    findUnique: vi.fn(),
    create: vi.fn(),
    updateMany: vi.fn(),
    auditCreate: vi.fn(),
  },
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    laneConsumerSignal: {
      findUnique: mocks.findUnique,
      create: mocks.create,
      updateMany: mocks.updateMany,
    },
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

// Reset the lane-signal write mocks to a clean "no stored row" state, so a
// report takes the create path. mockReset clears any once-queues from a prior
// test; the defaults then make updateMany miss (count 0) and findUnique return
// null, which is exactly the fresh-row case.
function resetLaneSignalMocks() {
  mocks.findUnique.mockReset();
  mocks.create.mockReset();
  mocks.updateMany.mockReset();
  mocks.findUnique.mockResolvedValue(null);
  mocks.create.mockResolvedValue({});
  mocks.updateMany.mockResolvedValue({ count: 0 });
}

describe("POST /api/agents/[agentName]/lane-signal", () => {
  beforeEach(() => {
    delete process.env.DISPATCH_AUTH_MODE;
    resetAuthCaches();
    resetRateLimits();
    vi.clearAllMocks();
    resetLaneSignalMocks();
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
    expect(mocks.create).not.toHaveBeenCalled();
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
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("accepts a single signal and records it", async () => {
    const res = await makeRequest({ lane: "local", availability: "available" });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.agentName).toBe(TEST_AGENT);
    expect(body.signals).toHaveLength(1);
    expect(body.signals[0]).toMatchObject({ lane: "local", availability: "available" });

    // Fresh-row path: the conditional update misses, findUnique sees no row,
    // and the report is created.
    expect(mocks.create).toHaveBeenCalledTimes(1);
    const arg = mocks.create.mock.calls[0][0];
    expect(arg.data.lane).toBe("local");
    expect(arg.data.agentName).toBe(TEST_AGENT);
    expect(arg.data.availability).toBe("available");
    expect(arg.data.observedAt).toBeInstanceOf(Date);
  });

  it("resolves an aliased lane to its configured lane", async () => {
    const res = await makeRequest({ lane: "NORMAL", availability: "busy" });

    expect(res.status).toBe(200);
    expect(mocks.create.mock.calls[0][0].data.lane).toBe("local");
    expect((await res.json()).signals[0].lane).toBe("local");
  });

  it("stamps the observation with the server clock", async () => {
    const res = await makeRequest({
      lane: "local",
      availability: "available",
      observedAt: "2020-01-01T00:00:00.000Z",
    });

    expect(res.status).toBe(200);
    expect(mocks.create.mock.calls[0][0].data.observedAt.getTime()).toBeGreaterThan(Date.now() - 60_000);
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
    expect(mocks.create).toHaveBeenCalledTimes(2);
    expect(mocks.create.mock.calls[1][0].data.lane).toBe("cloud");
    expect(mocks.create.mock.calls[1][0].data.reason).toBe("model busy");
  });

  it("trims the reason and keeps an explicit null retryAfter", async () => {
    const res = await makeRequest({
      lane: "local",
      availability: "unavailable",
      reason: "  no quota  ",
      retryAfter: null,
    });

    expect(res.status).toBe(200);
    const arg = mocks.create.mock.calls[0][0];
    expect(arg.data.reason).toBe("no quota");
    expect(arg.data.retryAfter).toBeNull();
  });

  it("accepts an ISO retryAfter and an epoch retryAfter", async () => {
    const iso = await makeRequest({
      lane: "local",
      availability: "busy",
      retryAfter: "2026-12-25T12:30:00.000Z",
    });
    expect(iso.status).toBe(200);
    expect(mocks.create.mock.calls[0][0].data.retryAfter.toISOString()).toBe(
      "2026-12-25T12:30:00.000Z",
    );

    const epoch = await makeRequest({
      lane: "local",
      availability: "busy",
      retryAfter: 1795516200000,
    });
    expect(epoch.status).toBe(200);
    expect(mocks.create.mock.calls[1][0].data.retryAfter.getTime()).toBe(1795516200000);
  });

  it("rejects an unknown lane", async () => {
    const res = await makeRequest({ lane: "nowhere", availability: "available" });

    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('Invalid lane: "nowhere"');
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("rejects an unknown availability", async () => {
    const res = await makeRequest({ lane: "local", availability: "maybe" });

    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("Invalid availability");
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("rejects an invalid retryAfter", async () => {
    const res = await makeRequest({
      lane: "local",
      availability: "busy",
      retryAfter: "not-a-date",
    });

    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("Invalid retryAfter");
    expect(mocks.create).not.toHaveBeenCalled();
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
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("rejects more than 32 signals", async () => {
    const signals = Array.from({ length: 33 }, () => ({ lane: "local", availability: "available" }));
    const res = await makeRequest({ signals });

    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain("at most 32 signals");
    expect(mocks.create).not.toHaveBeenCalled();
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
    mocks.create.mockRejectedValue(new Error("connection refused"));

    const res = await makeRequest({ lane: "local", availability: "available" });

    expect(res.status).toBe(500);
    expect((await res.json()).error).toBe("Failed to record lane consumer signal");
  });

  // (#1955 review) Observation ordering: a report is only applied when it is
  // at least as recent as the row already stored for its (lane, agent), so a
  // delayed older request can never replace a newer committed one.
  it("fences the conditional update on the report's observedAt", async () => {
    mocks.updateMany.mockResolvedValue({ count: 1 });

    await makeRequest({ lane: "local", availability: "available" });

    expect(mocks.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          lane: "local",
          agentName: TEST_AGENT,
          observedAt: { lte: expect.any(Date) },
        }),
      }),
    );
  });

  it("ignores a report older than the stored row", async () => {
    // A newer report is already stored: the conditional update misses and the
    // re-decide sees the newer row, so this older report is not recorded.
    mocks.findUnique.mockResolvedValue({ observedAt: new Date(Date.now() + 60_000) });

    const res = await makeRequest({ lane: "local", availability: "available" });

    expect(res.status).toBe(200);
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("replaces an older stored report with the newer one", async () => {
    // The conditional update matches (this report is at least as recent), so it
    // is applied in place and no new row is created.
    mocks.updateMany.mockResolvedValue({ count: 1 });

    const res = await makeRequest({
      lane: "local",
      availability: "unavailable",
      reason: "quota exhausted",
    });

    expect(res.status).toBe(200);
    expect(mocks.updateMany).toHaveBeenCalledTimes(1);
    expect(mocks.create).not.toHaveBeenCalled();
    const arg = mocks.updateMany.mock.calls[0][0];
    expect(arg.data.availability).toBe("unavailable");
    expect(arg.data.reason).toBe("quota exhausted");
  });

  it("re-decides against the stored winner after losing a create race", async () => {
    // The first create loses the unique race; the re-decide finds a newer
    // stored row and skips, so the older report is not forced in.
    mocks.findUnique.mockResolvedValueOnce(null);
    mocks.findUnique.mockResolvedValue({ observedAt: new Date(Date.now() + 60_000) });
    mocks.create.mockRejectedValueOnce(
      Object.assign(new Error("Unique constraint violation"), { code: "P2002" }),
    );

    const res = await makeRequest({ lane: "local", availability: "available" });

    expect(res.status).toBe(200);
    expect(mocks.create).toHaveBeenCalledTimes(1);
  });
});

describe("POST /api/agents/[agentName]/lane-signal — identity scope", () => {
  beforeEach(() => {
    delete process.env.DISPATCH_AUTH_MODE;
    resetAuthCaches();
    resetRateLimits();
    vi.clearAllMocks();
    resetLaneSignalMocks();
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
    expect(mocks.create.mock.calls[0][0].data.agentName).toBe("alpha");
  });

  it("refuses a bound worker reporting for another agent", async () => {
    const res = await makeRequest(
      { lane: "local", availability: "available" },
      { token: "bound-token", agentName: "bravo" },
    );

    expect(res.status).toBe(403);
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("refuses the unbound legacy worker token", async () => {
    const res = await makeRequest(
      { lane: "local", availability: "available" },
      { token: "test-worker-token", agentName: "alpha" },
    );

    expect(res.status).toBe(403);
    expect(mocks.create).not.toHaveBeenCalled();
  });
});

describe("POST /api/agents/[agentName]/lane-signal — lane membership", () => {
  beforeEach(() => {
    delete process.env.DISPATCH_AUTH_MODE;
    resetAuthCaches();
    resetRateLimits();
    vi.clearAllMocks();
    resetLaneSignalMocks();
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
    expect(mocks.create).not.toHaveBeenCalled();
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
    expect(mocks.create).not.toHaveBeenCalled();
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
    expect(mocks.create).toHaveBeenCalledTimes(1);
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
    expect(mocks.create.mock.calls[0][0].data.lane).toBe("local");

    // The alias resolves to a lane that does not declare the agent: refused.
    const refused = await makeRequest(
      { lane: "ESCALATED", availability: "available" },
      { token: "bound-token", agentName: "alpha" },
    );
    expect(refused.status).toBe(403);
    expect(mocks.create).toHaveBeenCalledTimes(1);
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
    expect(mocks.create).toHaveBeenCalledTimes(1);
    expect(mocks.create.mock.calls[0][0].data.agentName).toBe("alpha");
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
    expect(mocks.create.mock.calls[0][0].data.agentName).toBe("bravo");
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
    expect(mocks.create).not.toHaveBeenCalled();
  });
});
