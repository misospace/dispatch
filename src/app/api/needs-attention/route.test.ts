import { describe, expect, it, vi, beforeEach } from "vitest";
import { TEST_AGENT_TOKEN as mockToken, makeDispatchEnvMock, authedRequest } from "@/test/route-helpers";

process.env.DISPATCH_AGENT_TOKEN = mockToken;

vi.mock("@/lib/dispatch-env", () => makeDispatchEnvMock(mockToken, { "worker-token": "worker" }));

const { mocks, writes } = vi.hoisted(() => {
  const writeMethodNames = ["create", "update", "updateMany", "upsert", "delete", "deleteMany"] as const;
  type MockFn = ReturnType<typeof vi.fn>;
  const writes: MockFn[] = [];
  const delegate = (reads: Record<string, MockFn>) => {
    const out: Record<string, MockFn> = { ...reads };
    for (const name of writeMethodNames) {
      const fn = vi.fn().mockRejectedValue(new Error(`write attempted: ${name}`));
      out[name] = fn;
      writes.push(fn);
    }
    return out;
  };
  const mocks = {
    prFixQueueItem: delegate({ findMany: vi.fn().mockResolvedValue([]) }),
    agentExecution: delegate({ findMany: vi.fn().mockResolvedValue([]) }),
    ownershipReleaseIntent: delegate({ findMany: vi.fn().mockResolvedValue([]) }),
    noPrConclusion: delegate({ findMany: vi.fn().mockResolvedValue([]) }),
    // Best-effort tier-denial audit (authorizeRequest) — not an attention write.
    auditLog: { create: vi.fn().mockResolvedValue(null) },
  };
  return { mocks, writes };
});

vi.mock("@/lib/prisma", () => ({ prisma: mocks }));

import { GET } from "./route";
import { resetAuthCaches } from "@/lib/auth";

const URL = "http://localhost/api/needs-attention";

const PR_FIX_ROW = {
  id: "pf1",
  repo: "org/repo",
  pr: 7,
  issue: 42,
  url: null,
  title: "Blocked fix",
  status: "BLOCKED",
  lane: "NEEDS_HUMAN",
  type: "CI_FAILURE",
  outcome: "human_decision",
  decisionDetail: { question: "Keep or revert?", options: ["keep", "revert"], evidence: "ci log" },
  queuedAt: new Date("2026-11-04T10:00:00.000Z"),
};

describe("GET /api/needs-attention", () => {
  beforeEach(() => {
    delete process.env.DISPATCH_AUTH_MODE;
    resetAuthCaches();
    vi.clearAllMocks();
    mocks.prFixQueueItem.findMany.mockResolvedValue([]);
    mocks.agentExecution.findMany.mockResolvedValue([]);
    mocks.ownershipReleaseIntent.findMany.mockResolvedValue([]);
    mocks.noPrConclusion.findMany.mockResolvedValue([]);
    mocks.auditLog.create.mockResolvedValue(null);
  });

  it("401s an unauthenticated request", async () => {
    const res = await GET(authedRequest(URL, { includeAuth: false }));
    expect(res.status).toBe(401);
  });

  it("403s a worker-tier token (operator attention view is maintainer-only)", async () => {
    const res = await GET(authedRequest(URL, { token: "worker-token" }));
    expect(res.status).toBe(403);
    for (const read of [
      mocks.prFixQueueItem.findMany,
      mocks.agentExecution.findMany,
      mocks.ownershipReleaseIntent.findMany,
      mocks.noPrConclusion.findMany,
    ]) {
      expect(read).not.toHaveBeenCalled();
    }
  });

  it("returns the projection with no-store to a maintainer caller, without writing", async () => {
    mocks.prFixQueueItem.findMany.mockResolvedValue([PR_FIX_ROW]);

    const res = await GET(authedRequest(URL));

    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = await res.json();
    expect(typeof body.now).toBe("string");
    expect(body.items.map((i: { category: string }) => i.category)).toEqual(["human_decision"]);
    expect(body.items[0]).toEqual(
      expect.objectContaining({
        id: "human_decision:pf1",
        repo: "org/repo",
        prNumber: 7,
        issueNumber: 42,
      }),
    );
    for (const write of writes) {
      expect(write).not.toHaveBeenCalled();
    }
  });

  it("maps a collector failure to a 500 error response", async () => {
    mocks.prFixQueueItem.findMany.mockRejectedValueOnce(new Error("db connection lost"));
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      const res = await GET(authedRequest(URL));

      expect(res.status).toBe(500);
      const body = await res.json();
      expect(body.error).toBe("Failed to fetch needs-attention snapshot");
    } finally {
      errorSpy.mockRestore();
    }
  });
});
