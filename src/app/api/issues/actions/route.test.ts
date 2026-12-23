import { describe, expect, it, vi, beforeEach } from "vitest";
import { TEST_AGENT_TOKEN as mockToken, makeDispatchEnvMock, authedRequest } from "@/test/route-helpers";

// vi.hoisted() runs at the very top of the file, before vi.mock() hoisting.
const { mocks, guardState } = vi.hoisted(() => ({
  guardState: { stillHolds: true },
  mocks: {
    findIssue: vi.fn().mockResolvedValue(null),
    updateIssue: vi.fn().mockResolvedValue(undefined),
    createAuditLog: vi.fn().mockResolvedValue({ id: "log-1" }),
    updateIssueLabels: vi.fn().mockResolvedValue(undefined),
    getLiveIssueLabels: vi.fn().mockResolvedValue([] as string[]),
    // the assign path records an assignment change against an
    // unconsumed escalation hand-off whose destination the assignment took.
    escalationHandoffFindUnique: vi.fn().mockResolvedValue(null),
    escalationHandoffUpdate: vi.fn().mockResolvedValue({}),
  },
}));

// Mock dependencies — return the mock functions directly
vi.mock("@/lib/prisma", () => {
  const prisma = {
    // #1254: assign supersedes any pending reconciler release intent.
    ownershipReleaseIntent: { findFirst: vi.fn(async () => null) },
    issue: {
      findUnique: mocks.findIssue,
      update: mocks.updateIssue,
    },
    auditLog: {
      create: mocks.createAuditLog,
    },
    escalationHandoff: {
      findUnique: mocks.escalationHandoffFindUnique,
      update: mocks.escalationHandoffUpdate,
    },
    $transaction: (fn: (tx: unknown) => Promise<unknown>) => fn(prisma),
  };
  return { prisma };
});

vi.mock("@/lib/github", () => ({
  updateIssueLabels: mocks.updateIssueLabels,
  removeIssueLabel: vi.fn().mockResolvedValue(undefined),
  addIssueLabel: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/lib/claim-gate", () => ({ getLiveIssueLabels: mocks.getLiveIssueLabels }));
vi.mock("@/lib/issue-mutation-guard", () => ({
  // #1254: the assign path serializes on the per-issue anchor; the fake
  // always grants the lock.
  withIssueMutationGuard: async (
    _req: unknown,
    cb: (
      tx: unknown,
      context: {
        resuming: boolean;
        stillHoldsGuard: () => Promise<boolean>;
        runFencedRemoteWrite: <T>(fn: () => Promise<T>) => Promise<{ status: string; value?: T }>;
      },
    ) => Promise<{ complete: boolean; value: unknown }>,
  ) => ({
    status: "completed",
    value: (await cb(undefined, {
      resuming: false,
      stillHoldsGuard: async () => guardState.stillHolds,
      // #1254: the fenced remote write is ATOMIC with the guard check — a
      // stolen guard means the forge function is NEVER called. #1918 review:
      // the region's transaction client carries the escalation hand-off
      // delegate, so an in-region revocation reaches the same mock.
      runFencedRemoteWrite: async (fn: any) => {
        if (!guardState.stillHolds) return { status: "guard-lost" };
        return {
          status: "written",
          value: await fn({ escalationHandoff: { update: mocks.escalationHandoffUpdate } }),
        };
      },
    })).value,
  }),
}));

// Import the route after mocks are set up
process.env.DISPATCH_AGENT_TOKEN = mockToken;

vi.mock("@/lib/dispatch-env", () => makeDispatchEnvMock());

import { resetRateLimits } from "@/lib/rate-limit";
import { POST } from "./route";

// Reset process-global per-actor rate-limit windows per test (see claim suite).
beforeEach(() => {
  guardState.stillHolds = true;
  resetRateLimits();
});

function makePayload(overrides = {}) {
  return {
    issueId: "issue-1",
    repoFullName: "org/repo",
    issueNumber: 42,
    action: "assign_agent" as const,
    value: "agent/worker",
    ...overrides,
  };
}

function postRequest(payload = makePayload(), includeAuth = true) {
  return POST(authedRequest("http://localhost/api/issues/actions", { method: "POST", body: payload, includeAuth }));
}

describe("POST /api/issues/actions — auth", () => {
  it("returns 401 when no authorization header is provided", async () => {
    const res = await POST(
      new Request("http://localhost/api/issues/actions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(makePayload()),
      })
    );
    expect(res.status).toBe(401);
  });

  it("returns 401 when token is incorrect", async () => {
    const res = await POST(
      new Request("http://localhost/api/issues/actions", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer wrong-token" },
        body: JSON.stringify(makePayload()),
      })
    );
    expect(res.status).toBe(401);
  });
});

describe("POST /api/issues/actions — validation", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findIssue.mockResolvedValue({
      id: "issue-1",
      state: "open",
      labels: ["status/backlog", "type/feature"],
    });
    mocks.updateIssue.mockResolvedValue(undefined);
    mocks.createAuditLog.mockResolvedValue({ id: "log-1" });
    mocks.updateIssueLabels.mockResolvedValue(undefined);
  });

  it("returns 400 when action is missing", async () => {
    const res = await postRequest(makePayload({ action: undefined as unknown as "assign_agent" }));
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe("Missing required fields: action, value");
  });

  it("returns 400 when value is missing", async () => {
    const res = await postRequest(makePayload({ value: undefined as unknown as string }));
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe("Missing required fields: action, value");
  });

  it("returns 400 for invalid action", async () => {
    const res = await postRequest(makePayload({ action: "invalid_action" as unknown as "assign_agent" }));
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toMatch(/Invalid action/);
  });

  it("returns 400 when value is not a string", async () => {
    const res = await postRequest(makePayload({ value: 42 as unknown as string }));
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe("value must be a non-empty string");
  });

  it("returns 400 when value is an empty string", async () => {
    const res = await postRequest(makePayload({ value: "" }));
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe("value must be a non-empty string");
  });

  it("returns 400 when issueId is missing", async () => {
    const res = await postRequest(makePayload({ issueId: undefined as unknown as string }));
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe("Missing required fields: issueId, repoFullName, issueNumber");
  });

  it("returns 400 when repoFullName is missing", async () => {
    const res = await postRequest(makePayload({ repoFullName: undefined as unknown as string }));
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe("Missing required fields: issueId, repoFullName, issueNumber");
  });

  it("returns 400 when issueNumber is missing", async () => {
    const res = await postRequest(makePayload({ issueNumber: undefined as unknown as number }));
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe("Missing required fields: issueId, repoFullName, issueNumber");
  });

  it("returns 400 when value does not match expected prefix for assign_agent", async () => {
    const res = await postRequest(makePayload({ value: "owner/worker" }));
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toMatch(/must start with "agent\//);
  });

  it("returns 400 when value does not match expected prefix for assign_owner", async () => {
    const res = await postRequest(makePayload({ action: "assign_owner" as const, value: "agent/worker" }));
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toMatch(/must start with "owner\//);
  });

  it("returns 404 when issue is not found", async () => {
    mocks.findIssue.mockResolvedValueOnce(null);
    const res = await postRequest(makePayload());
    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.error).toMatch(/Issue not found/);
  });

  it("returns 400 when issue is closed", async () => {
    mocks.findIssue.mockResolvedValueOnce({
      id: "issue-1",
      state: "closed",
      labels: ["status/backlog"],
    });
    const res = await postRequest(makePayload());
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toMatch(/Cannot assign to closed issue/);
  });

  it("returns 400 on malformed JSON body", async () => {
    const res = await POST(
      new Request("http://localhost/api/issues/actions", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${mockToken}` },
        body: "not-json",
      })
    );
    expect(res.status).toBe(400);
  });

  it("returns 400 on non-object JSON body", async () => {
    const res = await POST(
      new Request("http://localhost/api/issues/actions", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${mockToken}` },
        body: JSON.stringify([1, 2, 3]),
      })
    );
    expect(res.status).toBe(400);
  });
});

describe("POST /api/issues/actions — assign_agent", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findIssue.mockResolvedValue({
      id: "issue-1",
      state: "open",
      labels: ["status/backlog", "type/feature"],
    });
    mocks.updateIssue.mockResolvedValue(undefined);
    mocks.createAuditLog.mockResolvedValue({ id: "log-1" });
    mocks.updateIssueLabels.mockResolvedValue(undefined);
  });

  it("assigns agent and preserves existing labels", async () => {
    mocks.getLiveIssueLabels.mockResolvedValueOnce(["status/backlog", "type/feature"]);
    const res = await postRequest(makePayload());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.labels).toContain("agent/worker");
    expect(body.labels).toContain("status/backlog");
    expect(body.labels).toContain("type/feature");

    // Verify GitHub update
    expect(mocks.updateIssueLabels).toHaveBeenCalledWith(
      "org/repo",
      42,
      ["status/backlog", "type/feature", "agent/worker"]
    );

    // Verify local cache update
    expect(mocks.updateIssue).toHaveBeenCalledWith({
      where: { id: "issue-1" },
      data: expect.objectContaining({
        labels: ["status/backlog", "type/feature", "agent/worker"],
      }),
    });

    // Verify audit log
    expect(mocks.createAuditLog).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: "assign_agent",
        repoFullName: "org/repo",
        issueNumber: 42,
        success: true,
      }),
    });
  });

  it("replaces existing agent label with new one", async () => {
    mocks.findIssue.mockResolvedValueOnce({
      id: "issue-1",
      state: "open",
      labels: ["status/backlog", "agent/old-worker"],
    });
    mocks.getLiveIssueLabels.mockResolvedValueOnce(["status/backlog", "agent/old-worker"]);

    const res = await postRequest(makePayload());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.labels).toContain("agent/worker");
    expect(body.labels).not.toContain("agent/old-worker");
    expect(body.labels).toContain("status/backlog");

    expect(mocks.updateIssueLabels).toHaveBeenCalledWith(
      "org/repo",
      42,
      ["status/backlog", "agent/worker"]
    );
  });

  it("handles agent label that appears multiple times (replaces all)", async () => {
    mocks.findIssue.mockResolvedValueOnce({
      id: "issue-1",
      state: "open",
      labels: ["status/backlog", "agent/dup", "agent/dup2"],
    });
    mocks.getLiveIssueLabels.mockResolvedValueOnce(["status/backlog", "agent/dup", "agent/dup2"]);

    const res = await postRequest(makePayload());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.labels).toContain("agent/worker");
    // Should only have one agent label in the result (the new one)
    expect(body.labels.filter((l: string) => l.startsWith("agent/")).length).toBe(1);
  });

  it("preserves owner labels when assigning agent", async () => {
    mocks.findIssue.mockResolvedValueOnce({
      id: "issue-1",
      state: "open",
      labels: ["owner/alice", "status/in-progress"],
    });
    mocks.getLiveIssueLabels.mockResolvedValueOnce(["owner/alice", "status/in-progress"]);

    const res = await postRequest(makePayload());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.labels).toContain("agent/worker");
    expect(body.labels).toContain("owner/alice");
    expect(body.labels).toContain("status/in-progress");

    expect(mocks.updateIssueLabels).toHaveBeenCalledWith(
      "org/repo",
      42,
      ["owner/alice", "status/in-progress", "agent/worker"]
    );
  });

  it("handles force_claim flag without changing behavior", async () => {
    mocks.findIssue.mockResolvedValueOnce({
      id: "issue-1",
      state: "open",
      labels: ["status/backlog", "agent/other-agent"],
    });
    mocks.getLiveIssueLabels.mockResolvedValueOnce(["status/backlog", "agent/other-agent"]);

    const res = await postRequest(makePayload({ force_claim: true }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.labels).toContain("agent/worker");
    expect(body.labels).not.toContain("agent/other-agent");

    // force_claim is accepted but doesn't change the replacement behavior
    expect(mocks.updateIssueLabels).toHaveBeenCalledWith(
      "org/repo",
      42,
      ["status/backlog", "agent/worker"]
    );
  });

  it("preserves priority and type labels when assigning agent", async () => {
    mocks.findIssue.mockResolvedValueOnce({
      id: "issue-1",
      state: "open",
      labels: ["priority/p1", "type/bug", "agent/old"],
    });
    mocks.getLiveIssueLabels.mockResolvedValueOnce(["priority/p1", "type/bug", "agent/old"]);

    const res = await postRequest(makePayload());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.labels).toContain("agent/worker");
    expect(body.labels).toContain("priority/p1");
    expect(body.labels).toContain("type/bug");
    expect(body.labels).not.toContain("agent/old");
  });

  it("does not commit a superseded assign_agent before the remote label write and audits the guard loss (#1254)", async () => {
    guardState.stillHolds = false;
    mocks.getLiveIssueLabels.mockResolvedValueOnce(["status/backlog", "type/feature"]);
    const res = await postRequest(makePayload());
    expect(res.status).toBe(409);
    expect((await res.json()).error).toContain("superseded");
    // No remote label write, no local cache write: the holder lost the guard.
    expect(mocks.updateIssueLabels).not.toHaveBeenCalled();
    expect(mocks.updateIssue).not.toHaveBeenCalled();
    // #1254: the guard loss is audited — the skipped assignment must be
    // visible, not silent.
    expect(mocks.createAuditLog).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: "assign_agent",
        repoFullName: "org/repo",
        issueNumber: 42,
        issueId: "issue-1",
        success: false,
        errorMessage: "Assignment was superseded by an operator override before the remote label write",
      }),
    });
  });

  it("commits a normal assign_agent when the guard is still held (control)", async () => {
    guardState.stillHolds = true;
    mocks.getLiveIssueLabels.mockResolvedValueOnce(["status/backlog", "type/feature"]);
    const res = await postRequest(makePayload());
    expect(res.status).toBe(200);
    expect(mocks.updateIssueLabels).toHaveBeenCalled();
  });
});

describe("POST /api/issues/actions — assign_owner", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findIssue.mockResolvedValue({
      id: "issue-1",
      state: "open",
      labels: ["status/in-progress", "type/bug"],
    });
    mocks.updateIssue.mockResolvedValue(undefined);
    mocks.createAuditLog.mockResolvedValue({ id: "log-1" });
    mocks.updateIssueLabels.mockResolvedValue(undefined);
  });

  it("assigns owner and preserves existing labels", async () => {
    mocks.getLiveIssueLabels.mockResolvedValueOnce(["status/in-progress", "type/bug"]);
    const res = await postRequest(
      makePayload({ action: "assign_owner" as const, value: "owner/alice" })
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.labels).toContain("owner/alice");
    expect(body.labels).toContain("status/in-progress");
    expect(body.labels).toContain("type/bug");

    expect(mocks.updateIssueLabels).toHaveBeenCalledWith(
      "org/repo",
      42,
      ["status/in-progress", "type/bug", "owner/alice"]
    );
  });

  it("replaces existing owner label with new one", async () => {
    mocks.findIssue.mockResolvedValueOnce({
      id: "issue-1",
      state: "open",
      labels: ["status/in-progress", "owner/bob"],
    });
    mocks.getLiveIssueLabels.mockResolvedValueOnce(["status/in-progress", "owner/bob"]);

    const res = await postRequest(
      makePayload({ action: "assign_owner" as const, value: "owner/alice" })
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.labels).toContain("owner/alice");
    expect(body.labels).not.toContain("owner/bob");

    expect(mocks.updateIssueLabels).toHaveBeenCalledWith(
      "org/repo",
      42,
      ["status/in-progress", "owner/alice"]
    );
  });

  it("does not commit a superseded assign_owner before the remote label write and audits the guard loss (#1254 review)", async () => {
    // #1254: `updateIssueLabels` replaces the WHOLE label set, so the set it
    // writes is a snapshot taken before the write — a stale snapshot strips
    // every label another writer added in the meantime, including the
    // `agent/*` label a maintainer force-claim owns. The write is therefore
    // fenced for EVERY action, not only `assign_agent`.
    guardState.stillHolds = false;
    mocks.getLiveIssueLabels.mockResolvedValueOnce(["status/in-progress", "type/bug"]);
    const res = await postRequest(
      makePayload({ action: "assign_owner" as const, value: "owner/alice" })
    );
    expect(res.status).toBe(409);
    expect((await res.json()).error).toContain("superseded");
    // No remote label write, no local cache write: the holder lost the guard.
    expect(mocks.updateIssueLabels).not.toHaveBeenCalled();
    expect(mocks.updateIssue).not.toHaveBeenCalled();
    // The skip is audited — it must not be silent.
    expect(mocks.createAuditLog).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: "assign_owner",
        repoFullName: "org/repo",
        issueNumber: 42,
        issueId: "issue-1",
        success: false,
        errorMessage: "Assignment was superseded by an operator override before the remote label write",
      }),
    });
  });

  it("can assign both agent and owner on same issue", async () => {
    // First assign agent
    mocks.findIssue.mockResolvedValueOnce({
      id: "issue-1",
      state: "open",
      labels: ["status/backlog"],
    });
    mocks.getLiveIssueLabels.mockResolvedValueOnce(["status/backlog"]);
    let res = await postRequest(makePayload());
    expect(res.status).toBe(200);

    // Then assign owner — findIssue is called again, so mock updated state
    mocks.findIssue.mockResolvedValueOnce({
      id: "issue-1",
      state: "open",
      labels: ["status/backlog", "agent/worker"],
    });
    mocks.getLiveIssueLabels.mockResolvedValueOnce(["status/backlog", "agent/worker"]);
    res = await postRequest(
      makePayload({ action: "assign_owner" as const, value: "owner/alice" })
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.labels).toContain("agent/worker");
    expect(body.labels).toContain("owner/alice");
    expect(body.labels).toContain("status/backlog");
  });

  it("preserves status labels when assigning agent", async () => {
    mocks.findIssue.mockResolvedValueOnce({
      id: "issue-1",
      state: "open",
      labels: ["status/in-review", "priority/p1"],
    });
    mocks.getLiveIssueLabels.mockResolvedValueOnce(["status/in-review", "priority/p1"]);

    const res = await postRequest(makePayload());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.labels).toContain("status/in-review");
    expect(body.labels).toContain("priority/p1");
    expect(body.labels).toContain("agent/worker");
  });

  it("preserves agent labels when assigning owner", async () => {
    mocks.findIssue.mockResolvedValueOnce({
      id: "issue-1",
      state: "open",
      labels: ["agent/worker", "status/in-progress"],
    });
    mocks.getLiveIssueLabels.mockResolvedValueOnce(["agent/worker", "status/in-progress"]);

    const res = await postRequest(
      makePayload({ action: "assign_owner" as const, value: "owner/alice" })
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.labels).toContain("agent/worker");
    expect(body.labels).toContain("owner/alice");
    expect(body.labels).toContain("status/in-progress");

    expect(mocks.updateIssueLabels).toHaveBeenCalledWith(
      "org/repo",
      42,
      ["agent/worker", "status/in-progress", "owner/alice"]
    );
  });
});

describe("POST /api/issues/actions — error handling", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findIssue.mockResolvedValue({
      id: "issue-1",
      state: "open",
      labels: ["status/backlog"],
    });
    mocks.updateIssue.mockResolvedValue(undefined);
    mocks.createAuditLog.mockResolvedValue({ id: "log-1" });
  });

  it("writes AuditLog with success=false when GitHub mutation fails", async () => {
    mocks.updateIssueLabels.mockRejectedValueOnce(new Error("github 500"));

    const res = await postRequest(makePayload());
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.error).toBe("github 500");

    expect(mocks.createAuditLog).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: "assign_agent",
        repoFullName: "org/repo",
        issueNumber: 42,
        success: false,
        errorMessage: "github 500",
      }),
    });
  });

  it("writes AuditLog even when audit log creation itself fails during error handling", async () => {
    // First call (normal) succeeds
    mocks.updateIssueLabels.mockResolvedValueOnce(undefined);
    let res = await postRequest(makePayload());
    expect(res.status).toBe(200);

    vi.clearAllMocks();
    mocks.findIssue.mockResolvedValue({
      id: "issue-1",
      state: "open",
      labels: ["status/backlog"],
    });
    // Second call fails on GitHub
    mocks.updateIssueLabels.mockRejectedValueOnce(new Error("network timeout"));
    // Audit log creation also fails during error handling
    const originalCreate = mocks.createAuditLog;
    mocks.createAuditLog.mockRejectedValueOnce(new Error("db down"));

    res = await postRequest(makePayload());
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.error).toBe("network timeout");
  });
});

describe("POST /api/issues/actions — #1037 live label gate", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findIssue.mockResolvedValue({
      id: "issue-1",
      state: "open",
      labels: ["status/backlog"],
    });
    mocks.updateIssue.mockResolvedValue(undefined);
    mocks.createAuditLog.mockResolvedValue({ id: "log-1" });
    mocks.updateIssueLabels.mockResolvedValue(undefined);
  });

  it("returns 503 and performs no writes when live GitHub labels cannot be verified", async () => {
    mocks.getLiveIssueLabels.mockRejectedValueOnce(new Error("github 500"));
    const res = await postRequest(makePayload());
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.error).toBe("Could not verify live GitHub labels: github 500");
    expect(mocks.updateIssueLabels).not.toHaveBeenCalled();
    expect(mocks.updateIssue).not.toHaveBeenCalled();
    expect(mocks.createAuditLog).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: "assign_agent",
        success: false,
        errorMessage: "Could not verify live GitHub labels: github 500",
      }),
    });
  });

  it("assigns based on live labels, not the cached labels", async () => {
    // Stale cache shows a ghost agent; live GitHub labels do not
    mocks.findIssue.mockResolvedValueOnce({
      id: "issue-1",
      state: "open",
      labels: ["status/backlog", "agent/ghost"],
    });
    mocks.getLiveIssueLabels.mockResolvedValueOnce(["status/backlog"]);
    const res = await postRequest(makePayload());
    expect(res.status).toBe(200);
    expect(mocks.updateIssueLabels).toHaveBeenCalledWith(
      "org/repo",
      42,
      ["status/backlog", "agent/worker"]
    );
    expect(mocks.createAuditLog).toHaveBeenCalledWith({
      data: expect.objectContaining({ beforeLabels: ["status/backlog"] }),
    });
  });
});

describe("POST /api/issues/actions — rate limit", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findIssue.mockResolvedValue({
      id: "issue-1",
      state: "open",
      labels: ["status/backlog"],
    });
    mocks.updateIssue.mockResolvedValue(undefined);
    mocks.createAuditLog.mockResolvedValue({ id: "log-1" });
    mocks.updateIssueLabels.mockResolvedValue(undefined);
    mocks.getLiveIssueLabels.mockResolvedValue(["status/backlog"]);
  });

  it("returns 429 after exceeding the rate limit (30 per 10s)", async () => {
    // Fake timers freeze Date.now(), so the 10s window cannot roll mid-burst
    // on a slow runner and the 31st request is still rejected.
    vi.useFakeTimers();
    try {
      for (let i = 0; i < 30; i++) {
        const res = await postRequest(makePayload());
        expect(res.status).toBe(200);
      }

      const res = await postRequest(makePayload());
      expect(res.status).toBe(429);
      expect(Number(res.headers.get("Retry-After"))).toBeGreaterThan(0);
      expect(await res.json()).toEqual({ error: "Rate limit exceeded" });
      // The 31st request is rejected before any GitHub label write or cache write.
      expect(mocks.updateIssueLabels).toHaveBeenCalledTimes(30);
      expect(mocks.updateIssue).toHaveBeenCalledTimes(30);
      expect(mocks.createAuditLog).toHaveBeenCalledTimes(30);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("POST /api/issues/actions — the escalation hand-off", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findIssue.mockResolvedValue({
      id: "issue-1",
      state: "open",
      labels: ["status/backlog", "type/feature"],
    });
    mocks.updateIssue.mockResolvedValue(undefined);
    mocks.createAuditLog.mockResolvedValue({ id: "log-1" });
    mocks.updateIssueLabels.mockResolvedValue(undefined);
    mocks.getLiveIssueLabels.mockResolvedValue(["status/backlog", "type/feature"]);
    mocks.escalationHandoffFindUnique.mockResolvedValue(null);
    mocks.escalationHandoffUpdate.mockResolvedValue({});
  });

  it("records a foreign assignment against an unconsumed hand-off", async () => {
    // assign_agent by an agent other than the hand-off's destination identity
    // takes the item away from the escalation it was authorized for: the
    // change is recorded against the hand-off, so the brief stops and the
    // report retry refuses instead of reinstalling the destination's labels.
    mocks.escalationHandoffFindUnique.mockResolvedValue({
      id: "handoff-1",
      issueId: "issue-1",
      identity: "esc-identity",
      state: "pending",
      consumedAt: null,
    });

    const res = await postRequest(makePayload({ value: "agent/worker" }));

    expect(res.status).toBe(200);
    expect(mocks.escalationHandoffUpdate).toHaveBeenCalledWith({
      where: { id: "handoff-1" },
      data: { state: "revoked" },
    });
  });

  it("does not record an assignment to the destination identity", async () => {
    mocks.escalationHandoffFindUnique.mockResolvedValue({
      id: "handoff-1",
      issueId: "issue-1",
      identity: "esc-identity",
      state: "pending",
      consumedAt: null,
    });

    const res = await postRequest(makePayload({ value: "agent/esc-identity" }));

    expect(res.status).toBe(200);
    expect(mocks.escalationHandoffUpdate).not.toHaveBeenCalled();
  });

  it("does not record an owner assignment", async () => {
    // assign_owner never touches an agent label, so it cannot end a hand-off.
    const res = await postRequest(
      makePayload({ action: "assign_owner" as const, value: "owner/alice" }),
    );

    expect(res.status).toBe(200);
    expect(mocks.escalationHandoffFindUnique).not.toHaveBeenCalled();
    expect(mocks.escalationHandoffUpdate).not.toHaveBeenCalled();
  });

  it("refuses the assignment when the invalidation cannot be written", async () => {
    // #1918 review: a pending hand-off that survives a failed invalidation
    // lets a keyed report retry reinstall the old destination over the newer
    // assignment, so the route fails closed BEFORE any label write instead
    // of recording success. The operator retries against an untouched hand-off.
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.escalationHandoffFindUnique.mockRejectedValue(new Error("database is down"));

    const res = await postRequest(makePayload({ value: "agent/worker" }));

    expect(res.status).toBe(409);
    expect(mocks.updateIssueLabels).not.toHaveBeenCalled();
    expect(mocks.createAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ success: false, afterLabels: [] }),
      }),
    );
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it("refuses the assignment when the revocation write fails", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.escalationHandoffFindUnique.mockResolvedValue({
      id: "handoff-1",
      issueId: "issue-1",
      identity: "esc-identity",
      state: "pending",
      consumedAt: null,
    });
    mocks.escalationHandoffUpdate.mockRejectedValue(new Error("row lock timeout"));

    const res = await postRequest(makePayload({ value: "agent/worker" }));

    expect(res.status).toBe(409);
    expect(mocks.updateIssueLabels).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it("keeps the assignment when the hand-off table is missing", async () => {
    // P2021 schema drift: no hand-off row can exist, so there is nothing to
    // revoke — the assignment must not be bricked by a missing table.
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.escalationHandoffFindUnique.mockRejectedValue(
      Object.assign(new Error("table does not exist"), { code: "P2021" }),
    );

    const res = await postRequest(makePayload({ value: "agent/worker" }));

    expect(res.status).toBe(200);
    expect(mocks.updateIssueLabels).toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it("does not revoke the hand-off when the guard is lost", async () => {
    // #1918 review: a lost guard means the forge function is NEVER called —
    // the revocation must not have applied either, so the failed assignment
    // leaves the hand-off untouched for the operator's retry.
    guardState.stillHolds = false;
    mocks.escalationHandoffFindUnique.mockResolvedValue({
      id: "handoff-1",
      issueId: "issue-1",
      identity: "esc-identity",
      state: "pending",
      consumedAt: null,
    });

    const res = await postRequest(makePayload({ value: "agent/worker" }));

    expect(res.status).toBe(409);
    expect(mocks.escalationHandoffUpdate).not.toHaveBeenCalled();
    expect(mocks.updateIssueLabels).not.toHaveBeenCalled();
  });

  it("applies the revocation inside the fenced region, before the label write", async () => {
    // #1918 review: the revocation and the label write are ONE unit — the
    // revocation applies on the region's transaction client before the PUT.
    // Atomicity itself is the transaction's contract; this pins the wiring
    // and the order inside the region.
    mocks.escalationHandoffFindUnique.mockResolvedValue({
      id: "handoff-1",
      issueId: "issue-1",
      identity: "esc-identity",
      state: "pending",
      consumedAt: null,
    });

    const res = await postRequest(makePayload({ value: "agent/worker" }));

    expect(res.status).toBe(200);
    expect(mocks.escalationHandoffUpdate).toHaveBeenCalledTimes(1);
    expect(mocks.escalationHandoffUpdate.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.updateIssueLabels.mock.invocationCallOrder[0],
    );
  });

  it("leaves no success trail when the label write fails after the revocation applied", async () => {
    // #1918 review: a failed label PUT rolls the revocation back (the
    // transaction's contract). The route pins its failure shape: 5xx,
    // failure audit, no cache write — a failed assignment never looks
    // applied and never discards the hand-off silently.
    mocks.escalationHandoffFindUnique.mockResolvedValue({
      id: "handoff-1",
      issueId: "issue-1",
      identity: "esc-identity",
      state: "pending",
      consumedAt: null,
    });
    mocks.updateIssueLabels.mockRejectedValue(new Error("github is down"));

    const res = await postRequest(makePayload({ value: "agent/worker" }));

    expect(res.status).toBe(500);
    expect(mocks.escalationHandoffUpdate).toHaveBeenCalledTimes(1);
    expect(mocks.updateIssue).not.toHaveBeenCalled();
    expect(mocks.createAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ success: false }),
      }),
    );
  });

  it("records the revocation when the failed label write left the assignment live", async () => {
    // #1918 review: the region failure is AMBIGUOUS — the PUT may have
    // landed server-side before the error. The reconciliation re-reads
    // the live labels; the assigned label is live, so the planned
    // revocation is recorded durably (second update call) and a keyed
    // report replay cannot reinstall the old destination over it.
    mocks.escalationHandoffFindUnique.mockResolvedValue({
      id: "handoff-1",
      issueId: "issue-1",
      identity: "esc-identity",
      state: "pending",
      consumedAt: null,
    });
    mocks.updateIssueLabels.mockRejectedValue(new Error("github is down"));
    mocks.getLiveIssueLabels.mockResolvedValue(["status/backlog", "type/feature", "agent/worker"]);

    const res = await postRequest(makePayload({ value: "agent/worker" }));

    expect(res.status).toBe(500);
    expect(mocks.escalationHandoffUpdate).toHaveBeenCalledTimes(2);
    expect(mocks.updateIssue).not.toHaveBeenCalled();
  });
});
