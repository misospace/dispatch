import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { TEST_AGENT_TOKEN as mockToken, makeDispatchEnvMock, authedRequest } from "@/test/route-helpers";

process.env.DISPATCH_AGENT_TOKEN = mockToken;

vi.mock("@/lib/dispatch-env", () => makeDispatchEnvMock(mockToken, { "test-worker-token": "worker" }, { "bound-token": "alpha", "bound-report-agent": "test-agent" }));

const { mocks, mockAgentRun, mockDedupe, prFixResolveMock, closeResolveMock, prismaMock, getLiveIssueLabelsMock, addIssueLabelMock, removeIssueLabelMock, releaseLeaseMock, releaseAgentWorkMock } = vi.hoisted(() => {
  const mockAgentRun = {
    create: vi.fn().mockResolvedValue({
      id: "run-1",
      agentName: "test-agent",
      runType: "implement",
      status: "completed",
      startedAt: new Date(),
      finishedAt: new Date(),
      summary: null,
      errorMessage: null,
      touchedIssueUrls: [],
    }),
  };
  const mockDedupe = {
    create: vi.fn().mockResolvedValue({
      id: "claim-1",
      agentName: "test-agent",
      idempotencyKey: "key-1",
      payloadHash: "hash-1",
      agentRunId: null,
      prFixResolution: null,
    }),
    findUnique: vi.fn().mockResolvedValue(null),
    update: vi.fn().mockResolvedValue({}),
  };
  const prismaMock: any = {
    agentRun: mockAgentRun,
    repository: {
      findUnique: vi.fn().mockResolvedValue(null),
    },
    issue: {
      findUnique: vi.fn().mockResolvedValue(null),
      update: vi.fn().mockResolvedValue({}),
    },
    // #1917: the escalation lane transfer writes the lane history row.
    issueLane: {
      create: vi.fn().mockResolvedValue({}),
    },
    // #1917: the durable escalation hand-off. The default read finds no row,
    // so an escalation starts a fresh transfer.
    escalationHandoff: {
      findUnique: vi.fn().mockResolvedValue(null),
      findMany: vi.fn().mockResolvedValue([]),
      upsert: vi.fn().mockResolvedValue({ id: "handoff-1" }),
      update: vi.fn().mockResolvedValue({ id: "handoff-1" }),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    // #1917: the transfer proves that no OTHER agent holds a live claim on
    // the issue before it releases the outgoing claimant's records.
    lease: { findMany: vi.fn().mockResolvedValue([]) },
    agentWork: { findMany: vi.fn().mockResolvedValue([]) },
    // #1506: the terminal no-PR conclusion park ledger. The report route records
    // a park (upsert) for a terminal no-PR outcome on an implement task; the
    // default read finds none so an unrelated report stays a no-op.
    noPrConclusion: {
      findUnique: vi.fn().mockResolvedValue(null),
      upsert: vi.fn().mockResolvedValue({}),
      delete: vi.fn().mockResolvedValue({}),
    },
    // #1562: repeated-blocked-settlement park ledger. Same inert-by-default
    // contract: the read finds no row, so a blocked report on an issue with
    // no history stays a no-op.
    blockedExternalPark: {
      findUnique: vi.fn().mockResolvedValue(null),
      upsert: vi.fn().mockResolvedValue({ consecutiveCount: 1 }),
      delete: vi.fn().mockResolvedValue({}),
    },
    issueLifecycleEvent: {
      create: vi.fn().mockResolvedValue({ id: "evt-1" }),
      upsert: vi.fn().mockResolvedValue({ id: "evt-1" }),
    },
    // `tasks/report` resolves a queued pr-fix item when the agent reports
    // back on PR coordinates. Tests that send `repoFullName` +
    // `pullRequestNumber` should keep the pr-fix queue empty by default;
    // tests that want the resolution path can override per-test.
    prFixQueueItem: {
      findUnique: vi.fn(async () => null),
    },
    agentReportDedupe: mockDedupe,
    $transaction: (fn: any) => fn(prismaMock),
  };
  return {
    mockAgentRun,
    mockDedupe,
    prFixResolveMock: vi.fn().mockResolvedValue({
      matched: false,
      action: "none",
      itemId: null,
      reason: "no matching pr-fix queue item",
    }),
    closeResolveMock: vi.fn().mockResolvedValue({
      matched: true,
      action: "closed",
      reason: "issue closed after the close policy was satisfied",
      reasons: [],
      repoFullName: "org/repo",
      issueNumber: 42,
      headSha: "abc123",
      evidenceDigest: "digest",
      criteria: [{ criterion: "Login redirects", path: "src/auth/login.ts" }],
    }),
    mocks: {
      repoFindUnique: prismaMock.repository.findUnique,
      issueFindUnique: prismaMock.issue.findUnique,
      noPrConclusionUpsert: prismaMock.noPrConclusion.upsert,
      noPrConclusionFindUnique: prismaMock.noPrConclusion.findUnique,
      blockedParkFindUnique: prismaMock.blockedExternalPark.findUnique,
      blockedParkUpsert: prismaMock.blockedExternalPark.upsert,
      blockedParkDelete: prismaMock.blockedExternalPark.delete,
    },
    prismaMock,
    getLiveIssueLabelsMock: vi.fn(),
    // #1917: the escalation transfer's GitHub label writes and the release of
    // the outgoing claimant's local claim records.
    addIssueLabelMock: vi.fn().mockResolvedValue(undefined),
    removeIssueLabelMock: vi.fn().mockResolvedValue(undefined),
    releaseLeaseMock: vi.fn().mockResolvedValue(1),
    releaseAgentWorkMock: vi.fn().mockResolvedValue(1),
  };
});

vi.mock("@/lib/prisma", () => ({ prisma: prismaMock }));

// Real Prisma error shape so the `instanceof` check in the route triggers.
vi.mock("@prisma/client", () => ({
  Prisma: {
    PrismaClientKnownRequestError: class PrismaClientKnownRequestError extends Error {
      code: string;
      clientVersion: string;
      constructor(message: string, opts: { code: string; clientVersion?: string }) {
        super(message);
        this.code = opts.code;
        this.clientVersion = opts.clientVersion ?? "test";
      }
    },
  },
}));

// The barrel mock keeps the REAL exports (the #1675 rebaseRefusal shape gate
// runs the real parser from rebase-transfer.ts) and overrides only the
// resolver.
vi.mock("@/lib/pr-fix-queue", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/pr-fix-queue")>()),
  resolvePrFixFromAgentReport: prFixResolveMock,
}));

vi.mock("@/lib/report-close", () => ({
  resolveAlreadyDoneFromAgentReport: closeResolveMock,
}));

vi.mock("@/lib/claim-gate", () => ({
  getLiveIssueLabels: getLiveIssueLabelsMock,
}));

// #1917: the escalation transfer's only GitHub surface is the two label
// calls; the rest of the barrel stays real.
vi.mock("@/lib/github", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/github")>()),
  addIssueLabel: addIssueLabelMock,
  removeIssueLabel: removeIssueLabelMock,
}));

// #1917: the transfer releases the outgoing claimant's lease and AgentWork
// rows through the shared lease helpers — fenced to the claim the hand-off row
// recorded (#1918 review).
vi.mock("@/lib/lease", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/lease")>()),
  releaseLeaseByRecordedClaim: releaseLeaseMock,
  releaseAgentWorkByRecordedIds: releaseAgentWorkMock,
}));

// #1917: the transfer runs under the per-issue mutation guard, the anchor
// that keeps a claim from interleaving with the hand-off.
vi.mock("@/lib/issue-mutation-guard", () => ({
  withIssueMutationGuard: async (_request: unknown, callback: any) => {
    const result = await callback(undefined, {
      resuming: false,
      stillHoldsGuard: async () => true,
      runFencedRemoteWrite: async (fn: any) => ({ status: "written", value: await fn(undefined) }),
    });
    return { status: result.complete ? "completed" : "retained", value: result.value };
  },
  fencedWriteTimeoutForCalls: (calls: number) => calls * 1000,
}));

import { POST } from "./route";
import { resetAuthCaches } from "@/lib/auth";
import { Prisma } from "@prisma/client";
import { resetRateLimits } from "@/lib/rate-limit";
import { escalationBriefDigest } from "@/lib/escalation-handoff";

// The rate limiter keeps module-global state — reset it so the per-credential
// window never leaks between tests.
beforeEach(() => {
  resetRateLimits();
});

function postRequest(body: unknown, agentName = "test-agent", includeAuth = true) {
  return POST(
    authedRequest(`http://localhost/api/agents/${agentName}/tasks/report`, {
      method: "POST",
      body,
      includeAuth,
    }),
    { params: Promise.resolve({ agentName }) },
  );
}

describe("POST /api/agents/[agentName]/tasks/report — auth", () => {
  beforeEach(() => {
    delete process.env.DISPATCH_AUTH_MODE;
    resetAuthCaches();
    vi.clearAllMocks();
  });

  it("returns 401 when no authorization header is provided", async () => {
    const res = await postRequest(
      { taskType: "implement", outcome: "pr_opened" },
      "test-agent",
      false,
    );
    expect(res.status).toBe(401);
  });

  it("returns 401 when token is incorrect", async () => {
    const res = await POST(
      new Request("http://localhost/api/agents/test-agent/tasks/report", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer wrong-token",
        },
        body: JSON.stringify({ taskType: "implement", outcome: "pr_opened" }),
      }),
      { params: Promise.resolve({ agentName: "test-agent" }) },
    );
    expect(res.status).toBe(401);
  });

  it("accepts valid Bearer auth with correct token", async () => {
    const res = await postRequest({ taskType: "implement", outcome: "pr_opened" });
    expect(res.status).toBe(200);
  });
});

describe("POST /api/agents/[agentName]/tasks/report — validation", () => {
  beforeEach(() => {
    delete process.env.DISPATCH_AUTH_MODE;
    resetAuthCaches();
    vi.clearAllMocks();
  });

  it("returns 200 for a valid implement report", async () => {
    const res = await postRequest({
      taskType: "implement",
      outcome: "pr_opened",
      repoFullName: "org/repo",
      issueNumber: 42,
      pullRequestNumber: 10,
      pullRequestUrl: "https://github.com/org/repo/pull/10",
      summary: "Implemented the feature",
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.report.taskType).toBe("implement");
    expect(body.report.outcome).toBe("pr_opened");
  });

  it("returns 200 for a valid followup-pr report", async () => {
    const res = await postRequest({
      taskType: "followup-pr",
      outcome: "pr_updated",
      repoFullName: "org/repo",
      pullRequestNumber: 10,
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.report.taskType).toBe("followup-pr");
    expect(body.report.outcome).toBe("pr_updated");
  });

  it("rejects retired groom task reports", async () => {
    const res = await postRequest({ taskType: "groom", outcome: "issue_updated" });
    expect(res.status).toBe(400);
  });

  it("returns 200 with minimal valid payload", async () => {
    const res = await postRequest({
      taskType: "implement",
      outcome: "no_changes_needed",
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
  });

  it("returns 400 for invalid JSON body", async () => {
    const res = await POST(
      new Request("http://localhost/api/agents/test-agent/tasks/report", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${mockToken}`,
        },
        body: "not-json",
      }),
      { params: Promise.resolve({ agentName: "test-agent" }) },
    );

    expect(res.status).toBe(400);
  });

  it("returns 400 when body is not an object", async () => {
    const res = await postRequest("string-body");
    expect(res.status).toBe(400);
  });

  it("returns 400 when body is null", async () => {
    const res = await postRequest(null);
    expect(res.status).toBe(400);
  });

  it("returns 400 when taskType is missing", async () => {
    const res = await postRequest({ outcome: "pr_opened" });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toMatch(/taskType/i);
  });

  it("returns 400 when taskType is invalid", async () => {
    const res = await postRequest({ taskType: "unknown-type", outcome: "pr_opened" });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toMatch(/taskType/i);
  });

  it("returns 400 when outcome is missing", async () => {
    const res = await postRequest({ taskType: "implement" });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toMatch(/outcome/i);
  });

  it("returns 400 when outcome is invalid", async () => {
    const res = await postRequest({ taskType: "implement", outcome: "unknown-outcome" });
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toMatch(/outcome/i);
  });

  it("returns 400 when issueNumber is not a number", async () => {
    const res = await postRequest({
      taskType: "implement",
      outcome: "pr_opened",
      issueNumber: "not-a-number",
    });
    expect(res.status).toBe(400);
  });

  it("returns 400 when pullRequestNumber is not a number", async () => {
    const res = await postRequest({
      taskType: "implement",
      outcome: "pr_opened",
      pullRequestNumber: "not-a-number",
    });
    expect(res.status).toBe(400);
  });

  it("returns 200 when issueNumber is a valid number", async () => {
    const res = await postRequest({
      taskType: "implement",
      outcome: "pr_opened",
      issueNumber: 42,
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.report.issueNumber).toBe(42);
  });

  it("returns 200 when pullRequestNumber is a valid number", async () => {
    const res = await postRequest({
      taskType: "implement",
      outcome: "pr_opened",
      pullRequestNumber: 10,
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.report.pullRequestNumber).toBe(10);
  });

  it("accepts all valid outcomes", async () => {
    const validOutcomes = [
      "pr_opened",
      "pr_updated",
      "issue_updated",
      "issue_closed",
      "blocked",
      "failed",
      "no_changes_needed",
      "already_addressed",
      "handed-off",
      "waiting-external",
    ];

    for (const outcome of validOutcomes) {
      const res = await postRequest({ taskType: "implement", outcome });
      expect(res.status).toBe(200);
    }
  });

  it("accepts all valid taskTypes", async () => {
    const validTaskTypes = ["implement", "followup-pr"];

    for (const taskType of validTaskTypes) {
      const res = await postRequest({ taskType, outcome: "no_changes_needed" });
      expect(res.status).toBe(200);
    }
  });

  it("returns 400 when repoFullName is not a string", async () => {
    const res = await postRequest({
      taskType: "implement",
      outcome: "pr_opened",
      repoFullName: 123,
    });
    expect(res.status).toBe(400);
  });

  it("returns 400 when pullRequestUrl is not a string", async () => {
    const res = await postRequest({
      taskType: "implement",
      outcome: "pr_opened",
      pullRequestUrl: 123,
    });
    expect(res.status).toBe(400);
  });

  it("returns 400 when summary is not a string", async () => {
    const res = await postRequest({
      taskType: "implement",
      outcome: "pr_opened",
      summary: true,
    });
    expect(res.status).toBe(400);
  });

  it("returns 400 when error is not a string", async () => {
    const res = await postRequest({
      taskType: "implement",
      outcome: "failed",
      error: 500,
    });
    expect(res.status).toBe(400);
  });

  it("returns 400 when issueNumber is a decimal", async () => {
    const res = await postRequest({
      taskType: "implement",
      outcome: "pr_opened",
      issueNumber: 42.5,
    });
    expect(res.status).toBe(400);
  });

  it("returns 400 when pullRequestNumber is a decimal", async () => {
    const res = await postRequest({
      taskType: "implement",
      outcome: "pr_opened",
      pullRequestNumber: 10.7,
    });
    expect(res.status).toBe(400);
  });

  it("does not echo secrets or auth data", async () => {
    const res = await postRequest({
      taskType: "implement",
      outcome: "pr_opened",
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).not.toHaveProperty("token");
    expect(body).not.toHaveProperty("authorization");
    expect(body).not.toHaveProperty("bearer");
  });

  it("does not require harness-specific fields", async () => {
    const res = await postRequest({
      taskType: "implement",
      outcome: "pr_opened",
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect("harness" in body).toBe(false);
    expect("workflowRepo" in body).toBe(false);
  });

  it("forwards trimmed evidence to the pr-fix resolver for an already_addressed report", async () => {
    const res = await postRequest({
      taskType: "followup-pr",
      outcome: "already_addressed",
      repoFullName: "o/r",
      pullRequestNumber: 5,
      evidence: "  already addressed in commit abc123  ",
      prFixItem: { id: "item-1", generation: 1 },
    });
    expect(res.status).toBe(200);
    expect(prFixResolveMock).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: "already_addressed",
        evidence: "already addressed in commit abc123",
      }),
    );
  });

  it("ignores evidence on a non-already_addressed outcome so it stays out of the payload", async () => {
    const res = await postRequest({
      taskType: "followup-pr",
      outcome: "pr_updated",
      repoFullName: "o/r",
      pullRequestNumber: 5,
      evidence: "should be ignored",
      prFixItem: { id: "item-1", generation: 1 },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    // Evidence is scoped to already_addressed before the resolver sees it and
    // before the idempotency hash is computed, so it must be absent here.
    expect(body.report.evidence).toBeUndefined();
    const arg = prFixResolveMock.mock.calls.at(-1)?.[0];
    expect(arg.evidence).toBeUndefined();
  });

  it("returns 400 when evidence exceeds MAX_EVIDENCE_LENGTH for an already_addressed report", async () => {
    const res = await postRequest({
      taskType: "followup-pr",
      outcome: "already_addressed",
      repoFullName: "o/r",
      pullRequestNumber: 5,
      evidence: "x".repeat(2001),
      prFixItem: { id: "item-1", generation: 1 },
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/2000/);
  });

  it("returns 400 when evidence is present but not a string", async () => {
    const res = await postRequest({
      taskType: "followup-pr",
      outcome: "already_addressed",
      repoFullName: "o/r",
      pullRequestNumber: 5,
      evidence: 123,
      prFixItem: { id: "item-1", generation: 1 },
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/evidence must be a string/);
  });
});

describe("POST /api/agents/[agentName]/tasks/report — structured block outcome (#1218)", () => {
  beforeEach(() => {
    delete process.env.DISPATCH_AUTH_MODE;
    resetAuthCaches();
    vi.clearAllMocks();
  });

  const blockedReport = {
    taskType: "followup-pr",
    outcome: "blocked",
    repoFullName: "o/r",
    pullRequestNumber: 5,
    prFixItem: { id: "item-1", generation: 1 },
  };

  it("passes a human_decision blockReason and decision payload through to the resolver", async () => {
    const decision = { question: "Which behavior?", options: ["keep", "change"], evidence: "see thread" };
    const res = await postRequest({
      ...blockedReport,
      blockReason: "human_decision",
      decision,
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.report.blockReason).toBe("human_decision");
    expect(body.report.decision).toEqual(decision);
    expect(prFixResolveMock).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: "blocked",
        blockReason: "human_decision",
        decision,
      }),
    );
  });

  it("accepts a blocked report without a blockReason (bare give-up → parked)", async () => {
    const res = await postRequest({ ...blockedReport });

    expect(res.status).toBe(200);
    expect(prFixResolveMock).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: "blocked", blockReason: undefined }),
    );
  });

  it("returns 400 for an invalid blockReason", async () => {
    const res = await postRequest({ ...blockedReport, blockReason: "not-a-real-outcome" });

    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/blockReason/);
    expect(mockAgentRun.create).not.toHaveBeenCalled();
    expect(prFixResolveMock).not.toHaveBeenCalled();
  });

  it("returns 400 when blockReason is not a string", async () => {
    const res = await postRequest({ ...blockedReport, blockReason: 42 });

    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/blockReason/);
  });

  it("returns 400 when decision is not a non-array object", async () => {
    const asString = await postRequest({ ...blockedReport, decision: "nope" });
    expect(asString.status).toBe(400);
    expect((await asString.json()).error).toMatch(/decision must be an object/);

    const asArray = await postRequest({ ...blockedReport, decision: ["a", "b"] });
    expect(asArray.status).toBe(400);
    expect((await asArray.json()).error).toMatch(/decision must be an object/);
  });

  it("returns 400 when decision fields are malformed", async () => {
    const badQuestion = await postRequest({ ...blockedReport, decision: { question: 123 } });
    expect(badQuestion.status).toBe(400);
    expect((await badQuestion.json()).error).toMatch(/decision\.question/);

    const badOptions = await postRequest({ ...blockedReport, decision: { options: "not-an-array" } });
    expect(badOptions.status).toBe(400);
    expect((await badOptions.json()).error).toMatch(/decision\.options/);

    const nonStringOptions = await postRequest({ ...blockedReport, decision: { options: ["ok", 5] } });
    expect(nonStringOptions.status).toBe(400);
    expect((await nonStringOptions.json()).error).toMatch(/decision\.options/);

    const badEvidence = await postRequest({ ...blockedReport, decision: { evidence: 5 } });
    expect(badEvidence.status).toBe(400);
    expect((await badEvidence.json()).error).toMatch(/decision\.evidence/);
  });

  it("normalizes a valid decision payload (trims strings, drops empty options)", async () => {
    const res = await postRequest({
      ...blockedReport,
      blockReason: "human_decision",
      decision: { question: "  Which?  ", options: ["  A  ", "", "B"], evidence: "  ctx  " },
    });

    expect(res.status).toBe(200);
    expect(prFixResolveMock).toHaveBeenCalledWith(
      expect.objectContaining({
        decision: { question: "Which?", options: ["A", "B"], evidence: "ctx" },
      }),
    );
  });
});

describe("POST /api/agents/[agentName]/tasks/report — rebaseRefusal (#1675)", () => {
  beforeEach(() => {
    delete process.env.DISPATCH_AUTH_MODE;
    resetAuthCaches();
    vi.clearAllMocks();
  });

  const blockedReport = {
    taskType: "followup-pr",
    outcome: "blocked",
    repoFullName: "o/r",
    pullRequestNumber: 5,
    prFixItem: { id: "item-1", generation: 1 },
  };

  const refusal = {
    kind: "nonmechanical_conflict",
    conflictingFiles: ["package-lock.json", "src/lib/a.ts"],
    explanation: "two-sided edit of the same retry loop",
    baseRef: "main",
    expectedRemoteHead: "54b9b7c",
  };

  it("passes a well-formed rebaseRefusal through to the resolver", async () => {
    const res = await postRequest({ ...blockedReport, blockReason: "human_decision", rebaseRefusal: refusal });

    expect(res.status).toBe(200);
    expect(prFixResolveMock).toHaveBeenCalledWith(
      expect.objectContaining({ blockReason: "human_decision", rebaseRefusal: refusal }),
    );
  });

  it("returns 400 for a non-object rebaseRefusal", async () => {
    const asString = await postRequest({ ...blockedReport, rebaseRefusal: "conflict" });
    expect(asString.status).toBe(400);
    expect((await asString.json()).error).toMatch(/rebaseRefusal must be an object/);

    const asArray = await postRequest({ ...blockedReport, rebaseRefusal: ["a"] });
    expect(asArray.status).toBe(400);
    expect((await asArray.json()).error).toMatch(/rebaseRefusal must be an object/);
  });

  it("returns 400 when the refusal kind or bounds are malformed", async () => {
    const noKind = await postRequest({ ...blockedReport, rebaseRefusal: { conflictingFiles: [] } });
    expect(noKind.status).toBe(400);
    expect((await noKind.json()).error).toMatch(/rebaseRefusal\.kind/);

    const tooManyFiles = await postRequest({
      ...blockedReport,
      rebaseRefusal: { kind: "nonmechanical_conflict", conflictingFiles: Array.from({ length: 21 }, () => "a.ts") },
    });
    expect(tooManyFiles.status).toBe(400);
    expect((await tooManyFiles.json()).error).toMatch(/rebaseRefusal\.conflictingFiles/);

    const longExplanation = await postRequest({
      ...blockedReport,
      rebaseRefusal: { kind: "nonmechanical_conflict", explanation: "x".repeat(1001) },
    });
    expect(longExplanation.status).toBe(400);
    expect((await longExplanation.json()).error).toMatch(/rebaseRefusal\.explanation/);
  });

  it("returns 400 for a control character in a conflicting-file entry (a NUL must fail closed, not break the report write)", async () => {
    const nulPath = await postRequest({
      ...blockedReport,
      rebaseRefusal: { kind: "nonmechanical_conflict", conflictingFiles: ["src/lib/a\u0000.ts"] },
    });
    expect(nulPath.status).toBe(400);
    expect((await nulPath.json()).error).toMatch(/must not contain control characters/);
  });

  it("accepts other refusal kinds (they settle ordinarily; the resolver gates the transfer)", async () => {
    const res = await postRequest({ ...blockedReport, blockReason: "human_decision", rebaseRefusal: { kind: "auth_failure" } });
    expect(res.status).toBe(200);
    expect(prFixResolveMock).toHaveBeenCalledWith(
      expect.objectContaining({ rebaseRefusal: { kind: "auth_failure" } }),
    );
  });
});

describe("POST /api/agents/[agentName]/tasks/report — AgentRun persistence", () => {
  beforeEach(() => {
    delete process.env.DISPATCH_AUTH_MODE;
    resetAuthCaches();
    vi.clearAllMocks();
  });

  it("authorized valid report creates an AgentRun", async () => {
    const res = await postRequest({
      taskType: "implement",
      outcome: "pr_opened",
      repoFullName: "org/repo",
      issueNumber: 42,
      pullRequestUrl: "https://github.com/org/repo/pull/10",
      summary: "Implemented the feature",
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.agentRunId).toBe("run-1");

    expect(mockAgentRun.create).toHaveBeenCalledTimes(1);
    const call = mockAgentRun.create.mock.calls[0][0].data;
    expect(call.agentName).toBe("test-agent");
    expect(call.runType).toBe("implement");
    expect(call.status).toBe("completed");
    expect(call.summary).toBe("Implemented the feature");
  });

  it("issue report links issueId when matching repo + issue number exists", async () => {
    mocks.repoFindUnique.mockResolvedValue({ id: "repo-1" });
    mocks.issueFindUnique.mockResolvedValue({ id: "issue-42" });

    const res = await postRequest({
      taskType: "implement",
      outcome: "pr_opened",
      repoFullName: "org/repo",
      issueNumber: 42,
    });

    expect(res.status).toBe(200);

    // Verify repository lookup
    expect(mocks.repoFindUnique).toHaveBeenCalledWith({
      where: { fullName: "org/repo" },
      select: { id: true },
    });
    expect(mocks.issueFindUnique).toHaveBeenCalledWith({
      where: { repositoryId_number: { repositoryId: "repo-1", number: 42 } },
      select: { id: true },
    });

    const call = mockAgentRun.create.mock.calls[0][0].data;
    expect(call.issueId).toBe("issue-42");
  });

  it("PR-only report stores touched PR URL", async () => {
    const res = await postRequest({
      taskType: "followup-pr",
      outcome: "pr_updated",
      repoFullName: "org/repo",
      pullRequestNumber: 10,
    });

    expect(res.status).toBe(200);

    const call = mockAgentRun.create.mock.calls[0][0].data;
    expect(call.touchedIssueUrls).toContain("https://github.com/org/repo/pull/10");
    expect(call.issueId).toBeNull();
  });

  it("report with pullRequestUrl stores that URL", async () => {
    const res = await postRequest({
      taskType: "followup-pr",
      outcome: "pr_updated",
      pullRequestUrl: "https://github.com/org/repo/pull/10",
    });

    expect(res.status).toBe(200);

    const call = mockAgentRun.create.mock.calls[0][0].data;
    expect(call.touchedIssueUrls).toContain("https://github.com/org/repo/pull/10");
  });

  it("report with both issue and PR stores both URLs", async () => {
    mocks.repoFindUnique.mockResolvedValue({ id: "repo-1" });
    mocks.issueFindUnique.mockResolvedValue({ id: "issue-42" });

    const res = await postRequest({
      taskType: "implement",
      outcome: "pr_opened",
      repoFullName: "org/repo",
      issueNumber: 42,
      pullRequestUrl: "https://github.com/org/repo/pull/10",
    });

    expect(res.status).toBe(200);

    const call = mockAgentRun.create.mock.calls[0][0].data;
    expect(call.touchedIssueUrls).toContain("https://github.com/org/repo/issues/42");
    expect(call.touchedIssueUrls).toContain("https://github.com/org/repo/pull/10");
  });

  it("failed report maps to failed status and stores error", async () => {
    const res = await postRequest({
      taskType: "implement",
      outcome: "failed",
      error: "Something went wrong",
    });

    expect(res.status).toBe(200);

    const call = mockAgentRun.create.mock.calls[0][0].data;
    expect(call.status).toBe("failed");
    expect(call.errorMessage).toBe("Something went wrong");
  });

  it("blocked report maps to blocked status", async () => {
    const res = await postRequest({
      taskType: "implement",
      outcome: "blocked",
      summary: "Blocked on external dependency",
    });

    expect(res.status).toBe(200);

    const call = mockAgentRun.create.mock.calls[0][0].data;
    expect(call.status).toBe("blocked");
    expect(call.summary).toBe("Blocked on external dependency");
  });

  it("validation failures do not create AgentRun", async () => {
    await postRequest({ taskType: "invalid-type", outcome: "pr_opened" });
    expect(mockAgentRun.create).not.toHaveBeenCalled();

    await postRequest({ taskType: "implement", outcome: "invalid-outcome" });
    expect(mockAgentRun.create).not.toHaveBeenCalled();

    await postRequest({
      taskType: "implement",
      outcome: "pr_opened",
      issueNumber: "not-a-number",
    });
    expect(mockAgentRun.create).not.toHaveBeenCalled();
  });

  it("unauthorized requests do not create AgentRun", async () => {
    await postRequest(
      { taskType: "implement", outcome: "pr_opened" },
      "test-agent",
      false,
    );
    expect(mockAgentRun.create).not.toHaveBeenCalled();
  });

  it("response includes agentRunId", async () => {
    const res = await postRequest({
      taskType: "implement",
      outcome: "pr_opened",
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.agentRunId).toBe("run-1");
  });

  it("response includes the route agentName", async () => {
    const res = await postRequest(
      { taskType: "implement", outcome: "pr_opened" },
      "my-special-agent",
    );

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.agentName).toBe("my-special-agent");
  });

  it("preserves optional fields in response", async () => {
    const res = await postRequest({
      taskType: "followup-pr",
      outcome: "blocked",
      repoFullName: "org/repo",
      issueNumber: 42,
      pullRequestNumber: 10,
      pullRequestUrl: "https://github.com/org/repo/pull/10",
      summary: "Blocked on external dependency",
      error: "Cannot proceed without API access",
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.report.repoFullName).toBe("org/repo");
    expect(body.report.issueNumber).toBe(42);
    expect(body.report.pullRequestNumber).toBe(10);
    expect(body.report.pullRequestUrl).toBe("https://github.com/org/repo/pull/10");
    expect(body.report.summary).toBe("Blocked on external dependency");
    expect(body.report.error).toBe("Cannot proceed without API access");
  });

  it("sets issueId to null when repo not found", async () => {
    mocks.repoFindUnique.mockResolvedValue(null);

    await postRequest({
      taskType: "implement",
      outcome: "pr_opened",
      repoFullName: "nonexistent/repo",
      issueNumber: 42,
    });

    const call = mockAgentRun.create.mock.calls[0][0].data;
    expect(call.issueId).toBeNull();
  });

  it("sets issueId to null when issue not found in repo", async () => {
    mocks.repoFindUnique.mockResolvedValue({ id: "repo-1" });
    mocks.issueFindUnique.mockResolvedValue(null);

    await postRequest({
      taskType: "implement",
      outcome: "pr_opened",
      repoFullName: "org/repo",
      issueNumber: 999,
    });

    const call = mockAgentRun.create.mock.calls[0][0].data;
    expect(call.issueId).toBeNull();
  });

  it("sets issueId to null when no repoFullName or issueNumber", async () => {
    await postRequest({
      taskType: "implement",
      outcome: "pr_opened",
    });

    const call = mockAgentRun.create.mock.calls[0][0].data;
    expect(call.issueId).toBeNull();
  });

  it("uses correct timestamps", async () => {
    await postRequest({
      taskType: "implement",
      outcome: "pr_opened",
    });

    const call = mockAgentRun.create.mock.calls[0][0].data;
    expect(call.startedAt).toBeInstanceOf(Date);
    expect(call.finishedAt).toBeInstanceOf(Date);
  });

  it("stores empty touchedIssueUrls when no URLs available", async () => {
    await postRequest({
      taskType: "implement",
      outcome: "no_changes_needed",
    });

    const call = mockAgentRun.create.mock.calls[0][0].data;
    expect(call.touchedIssueUrls).toEqual([]);
  });
});

describe("POST /api/agents/[agentName]/tasks/report — startedAt (#1120)", () => {
  beforeEach(() => {
    delete process.env.DISPATCH_AUTH_MODE;
    resetAuthCaches();
    vi.clearAllMocks();
  });

  it("stores a valid worker-reported startedAt as the run start (duration > 0)", async () => {
    const startInstant = new Date(Date.now() - 60 * 60 * 1000);
    const startedAtIso = startInstant.toISOString();
    const res = await postRequest({
      taskType: "implement",
      outcome: "pr_opened",
      startedAt: startedAtIso,
    });

    expect(res.status).toBe(200);
    const call = mockAgentRun.create.mock.calls[0][0].data;
    expect(call.startedAt).toBeInstanceOf(Date);
    expect(call.startedAt.getTime()).toBe(startInstant.getTime());
    expect(call.finishedAt).toBeInstanceOf(Date);
    expect(call.finishedAt.getTime()).toBeGreaterThanOrEqual(call.startedAt.getTime());
    expect(call.finishedAt.getTime() - call.startedAt.getTime()).toBeGreaterThan(0);
  });

  it("falls back to the report time when startedAt is missing (startedAt ≈ finishedAt)", async () => {
    const before = Date.now();
    const res = await postRequest({
      taskType: "implement",
      outcome: "pr_opened",
    });
    const after = Date.now();

    expect(res.status).toBe(200);
    const call = mockAgentRun.create.mock.calls[0][0].data;
    expect(call.startedAt).toBeInstanceOf(Date);
    expect(call.finishedAt).toBeInstanceOf(Date);
    // Same instant: both collapse to the report time.
    expect(call.startedAt.getTime()).toBe(call.finishedAt.getTime());
    expect(call.finishedAt.getTime()).toBeGreaterThanOrEqual(before);
    expect(call.finishedAt.getTime()).toBeLessThanOrEqual(after);
  });

  it("falls back to the report time when startedAt is a malformed string", async () => {
    const res = await postRequest({
      taskType: "implement",
      outcome: "pr_opened",
      startedAt: "not-a-date",
    });

    expect(res.status).toBe(200);
    const call = mockAgentRun.create.mock.calls[0][0].data;
    expect(call.startedAt.getTime()).toBe(call.finishedAt.getTime());
  });

  it("falls back to the report time when startedAt is a number (no 400)", async () => {
    const res = await postRequest({
      taskType: "implement",
      outcome: "pr_opened",
      startedAt: 123,
    });

    expect(res.status).toBe(200);
    const call = mockAgentRun.create.mock.calls[0][0].data;
    expect(call.startedAt.getTime()).toBe(call.finishedAt.getTime());
  });

  it("falls back to the report time when startedAt is an object (no 400)", async () => {
    const res = await postRequest({
      taskType: "implement",
      outcome: "pr_opened",
      startedAt: {},
    });

    expect(res.status).toBe(200);
    const call = mockAgentRun.create.mock.calls[0][0].data;
    expect(call.startedAt.getTime()).toBe(call.finishedAt.getTime());
  });

  it("falls back to the report time when startedAt is an empty string", async () => {
    const res = await postRequest({
      taskType: "implement",
      outcome: "pr_opened",
      startedAt: "",
    });

    expect(res.status).toBe(200);
    const call = mockAgentRun.create.mock.calls[0][0].data;
    expect(call.startedAt.getTime()).toBe(call.finishedAt.getTime());
  });

  it("falls back to the report time when startedAt is in the future", async () => {
    const res = await postRequest({
      taskType: "implement",
      outcome: "pr_opened",
      startedAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    });

    expect(res.status).toBe(200);
    const call = mockAgentRun.create.mock.calls[0][0].data;
    expect(call.startedAt.getTime()).toBe(call.finishedAt.getTime());
  });

  it("falls back to the report time when startedAt is older than 24h", async () => {
    const res = await postRequest({
      taskType: "implement",
      outcome: "pr_opened",
      startedAt: new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString(),
    });

    expect(res.status).toBe(200);
    const call = mockAgentRun.create.mock.calls[0][0].data;
    expect(call.startedAt.getTime()).toBe(call.finishedAt.getTime());
  });

  it("accepts a startedAt ~23h old (24h bound is not over-eager)", async () => {
    const startInstant = new Date(Date.now() - 23 * 60 * 60 * 1000);
    const startedAtIso = startInstant.toISOString();
    const res = await postRequest({
      taskType: "implement",
      outcome: "pr_opened",
      startedAt: startedAtIso,
    });

    expect(res.status).toBe(200);
    const call = mockAgentRun.create.mock.calls[0][0].data;
    expect(call.startedAt.getTime()).toBe(startInstant.getTime());
    expect(call.finishedAt.getTime() - call.startedAt.getTime()).toBeGreaterThan(0);
  });

  it("echoes the normalized startedAt in the response for a valid value", async () => {
    const startInstant = new Date(Date.now() - 60 * 60 * 1000);
    const res = await postRequest({
      taskType: "implement",
      outcome: "pr_opened",
      startedAt: startInstant.toISOString(),
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.report.startedAt).toBe(startInstant.toISOString());
  });

  it("omits startedAt from the response when the value is invalid", async () => {
    const res = await postRequest({
      taskType: "implement",
      outcome: "pr_opened",
      startedAt: "not-a-date",
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.report.startedAt).toBeUndefined();
  });

  it("reports differing only by startedAt hash to distinct idempotency payload hashes", async () => {
    const base = {
      taskType: "implement",
      outcome: "pr_opened",
      idempotencyKey: "worker-run-1:report",
    };
    const first = await postRequest({
      ...base,
      startedAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
    });
    const second = await postRequest({
      ...base,
      startedAt: new Date(Date.now() - 120 * 60 * 60 * 1000).toISOString(),
    });

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(mockDedupe.create).toHaveBeenCalledTimes(2);
    const hashA = mockDedupe.create.mock.calls[0][0].data.payloadHash;
    const hashB = mockDedupe.create.mock.calls[1][0].data.payloadHash;
    expect(hashA).not.toBe(hashB);
  });

  it("falls back to the report time for malformed formats (bare-year, date-only, locale string)", async () => {
    const malformedFormats = ["2026", "2026-10-02", "10/02/2026 12:00"];

    for (const startedAt of malformedFormats) {
      const res = await postRequest({
        taskType: "implement",
        outcome: "pr_opened",
        startedAt,
      });

      expect(res.status).toBe(200);
      const call = mockAgentRun.create.mock.calls.at(-1)![0].data;
      expect(call.startedAt).toBeInstanceOf(Date);
      expect(call.finishedAt).toBeInstanceOf(Date);
      // Malformed → collapsed to the report time: within ~2s of finishedAt.
      expect(Math.abs(call.startedAt.getTime() - call.finishedAt.getTime())).toBeLessThan(2000);
      // And the response must not echo the malformed value.
      const body = await res.json();
      expect(body.report.startedAt).toBeUndefined();
    }
  });

  it("accepts a python-isoformat offset (+00:00) as a valid startedAt", async () => {
    const startInstant = new Date(Date.now() - 2 * 60 * 60 * 1000);
    const pythonIso = startInstant.toISOString().replace("Z", "+00:00");
    const res = await postRequest({
      taskType: "implement",
      outcome: "pr_opened",
      startedAt: pythonIso,
    });

    expect(res.status).toBe(200);
    const call = mockAgentRun.create.mock.calls[0][0].data;
    expect(call.startedAt).toBeInstanceOf(Date);
    expect(call.startedAt.getTime()).toBe(startInstant.getTime());
  });

  it("accepts a non-zero UTC offset (+05:30) and stores the normalized UTC instant", async () => {
    const startInstant = new Date(Date.now() - 2 * 60 * 60 * 1000);
    // Same instant rendered in a +05:30 zone: shift the UTC clock by the
    // offset and tag the reading with it.
    const shifted = new Date(startInstant.getTime() + 5.5 * 60 * 60 * 1000);
    const startedAt = shifted.toISOString().replace("Z", "+05:30");
    const res = await postRequest({
      taskType: "implement",
      outcome: "pr_opened",
      startedAt,
    });

    expect(res.status).toBe(200);
    const call = mockAgentRun.create.mock.calls[0][0].data;
    expect(call.startedAt).toBeInstanceOf(Date);
    // Proves TZ conversion, not just acceptance: the stored instant equals
    // the UTC reading, not the +05:30 clock reading.
    expect(call.startedAt.toISOString()).toBe(startInstant.toISOString());
  });

  it("accepts a startedAt exactly 24h old (24h bound is inclusive)", async () => {
    const T0 = new Date("2026-10-03T12:00:00Z").getTime();
    const startedAtIso = new Date(T0 - 24 * 60 * 60 * 1000).toISOString();

    vi.useFakeTimers({ now: T0 });
    try {
      const res = await postRequest({
        taskType: "implement",
        outcome: "pr_opened",
        startedAt: startedAtIso,
      });

      expect(res.status).toBe(200);
      const call = mockAgentRun.create.mock.calls[0][0].data;
      expect(call.startedAt).toBeInstanceOf(Date);
      expect(call.startedAt.getTime()).toBe(T0 - 24 * 60 * 60 * 1000);
      // Accepted: the run kept the worker-reported start, not the report
      // time (a fallback would collapse startedAt onto finishedAt).
      expect(call.startedAt.getTime()).not.toBe(call.finishedAt.getTime());
    } finally {
      vi.useRealTimers();
    }
  });

  it("an identical-body retry keeps the same payload hash across the 24h boundary (duplicate, not 409)", async () => {
    const T0 = new Date("2026-10-03T12:00:00Z").getTime();
    const startedAtIso = new Date(T0 - 23 * 60 * 60 * 1000).toISOString();
    const body = {
      taskType: "implement",
      outcome: "issue_updated",
      idempotencyKey: "key-stability",
      startedAt: startedAtIso,
    };

    vi.useFakeTimers({ now: T0 });
    try {
      const first = await postRequest(body);
      expect(first.status).toBe(200);
      const payloadHash = mockDedupe.create.mock.calls[0][0].data.payloadHash;

      // 25h later: the same startedAt string is now 48h old and no longer
      // accepted, so the validated report changes — but the RAW-body hash
      // must stay the same, so the retry dedupes instead of 409ing.
      vi.setSystemTime(T0 + 25 * 60 * 60 * 1000);

      mockDedupe.create.mockRejectedValueOnce(
        new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
          code: "P2002",
          clientVersion: "test",
        }),
      );
      mockDedupe.findUnique.mockResolvedValueOnce({
        id: "claim-1",
        agentName: "test-agent",
        idempotencyKey: "key-stability",
        payloadHash,
        agentRunId: "run-1",
        prFixResolution: null,
      });

      const retry = await postRequest(body);

      expect(retry.status).toBe(200);
      expect(retry.status).not.toBe(409);
      const retryBody = await retry.json();
      expect(retryBody.duplicate).toBe(true);
      expect(retryBody.agentRunId).toBe("run-1");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("POST /api/agents/[agentName]/tasks/report — idempotencyKey", () => {
  beforeEach(() => {
    delete process.env.DISPATCH_AUTH_MODE;
    resetAuthCaches();
    vi.clearAllMocks();
  });

  const keyedBody = {
    taskType: "followup-pr",
    outcome: "pr_updated",
    repoFullName: "org/repo",
    pullRequestNumber: 12,
    summary: "pushed the fix",
    idempotencyKey: "worker-run-1:report",
  };

  function p2002(): Error {
    return new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
      code: "P2002",
      clientVersion: "test",
    });
  }

  it.each(["implement", "followup-pr"])("persists %s handoff identity without duplicate lifecycle writes", async (taskType) => {
    mocks.repoFindUnique.mockResolvedValueOnce({ id: "repo-1" });
    mocks.issueFindUnique.mockResolvedValueOnce({ id: "issue-42" });
    const body = { ...keyedBody, taskType, outcome: "handed-off", issueNumber: 42, pullRequestUrl: "https://github.com/org/repo/pull/12" };
    const first = await postRequest(body);
    expect(first.status).toBe(200);
    const firstJson = await first.json();
    expect(firstJson.report).toMatchObject({ outcome: "handed-off", issueNumber: 42, pullRequestNumber: 12, pullRequestUrl: body.pullRequestUrl });
    expect(firstJson.report.repoFullName).toBe("org/repo");
    expect(mockAgentRun.create).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        runType: taskType,
        status: "handed-off",
        issueId: "issue-42",
        finishedAt: expect.any(Date),
        touchedIssueUrls: ["https://github.com/org/repo/issues/42", body.pullRequestUrl],
      }),
    }));
    expect(prFixResolveMock).toHaveBeenCalledTimes(1);
    expect(prFixResolveMock.mock.calls[0][0].outcome).toBe("handed-off");

    const payloadHash = mockDedupe.create.mock.calls[0][0].data.payloadHash;
    mockDedupe.create.mockRejectedValueOnce(p2002());
    mockDedupe.findUnique.mockResolvedValueOnce({
      id: "claim-1", agentName: "test-agent", idempotencyKey: body.idempotencyKey,
      payloadHash, agentRunId: "run-1", prFixResolution: firstJson.prFixResolution,
    });
    const retry = await postRequest(body);
    expect(retry.status).toBe(200);
    const retryJson = await retry.json();
    expect(retryJson.duplicate).toBe(true);
    expect(retryJson.agentRunId).toBe(firstJson.agentRunId);
    expect(retryJson.prFixResolution).toEqual(firstJson.prFixResolution);
    expect(mockAgentRun.create).toHaveBeenCalledTimes(1);
    expect(prFixResolveMock).toHaveBeenCalledTimes(1);
  });

  it("reports without idempotencyKey keep at-least-once behavior", async () => {
    const body = { taskType: "implement", outcome: "pr_opened" };

    const first = await postRequest(body);
    const second = await postRequest(body);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    // No key → no claim, and repeated reports create repeated AgentRuns.
    expect(mockDedupe.create).not.toHaveBeenCalled();
    expect(mockAgentRun.create).toHaveBeenCalledTimes(2);
    expect((await first.json()).duplicate).toBeUndefined();
    expect((await second.json()).duplicate).toBeUndefined();
  });

  it("rejects a non-string or empty idempotencyKey without side effects", async () => {
    const badType = await postRequest({ taskType: "implement", outcome: "pr_opened", idempotencyKey: 42 });
    expect(badType.status).toBe(400);
    expect((await badType.json()).error).toBe("idempotencyKey must be a non-empty string");
    const empty = await postRequest({ taskType: "implement", outcome: "pr_opened", idempotencyKey: "  " });
    expect(empty.status).toBe(400);
    expect((await empty.json()).error).toBe("idempotencyKey must be a non-empty string");
    const tooLong = await postRequest({
      taskType: "implement",
      outcome: "pr_opened",
      idempotencyKey: "k".repeat(201),
    });
    expect(tooLong.status).toBe(400);
    expect((await tooLong.json()).error).toBe("idempotencyKey must be at most 200 characters");

    expect(mockAgentRun.create).not.toHaveBeenCalled();
    expect(mockDedupe.create).not.toHaveBeenCalled();
    expect(prFixResolveMock).not.toHaveBeenCalled();
  });

  it("trims surrounding whitespace from an idempotencyKey before claiming", async () => {
    const res = await postRequest({
      ...keyedBody,
      idempotencyKey: "  worker-run-1:report  ",
    });

    expect(res.status).toBe(200);
    expect(mockDedupe.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ idempotencyKey: "worker-run-1:report" }),
    });
  });

  it("a retry with the untrimmed form of the same key is recognized as a duplicate", async () => {
    await postRequest({ ...keyedBody, idempotencyKey: "  worker-run-1:report  " });
    const payloadHash = mockDedupe.create.mock.calls[0][0].data.payloadHash;

    mockDedupe.create.mockRejectedValueOnce(p2002());
    mockDedupe.findUnique.mockResolvedValueOnce({
      id: "claim-1",
      agentName: "test-agent",
      idempotencyKey: "worker-run-1:report",
      payloadHash,
      agentRunId: "run-1",
      prFixResolution: null,
    });

    const retry = await postRequest({ ...keyedBody, idempotencyKey: "worker-run-1:report" });

    expect(retry.status).toBe(200);
    expect((await retry.json()).duplicate).toBe(true);
  });

  it("payload key order does not change identity: a reordered retry is a duplicate, not a conflict", async () => {
    await postRequest(keyedBody);
    const payloadHash = mockDedupe.create.mock.calls[0][0].data.payloadHash;

    mockDedupe.create.mockRejectedValueOnce(p2002());
    mockDedupe.findUnique.mockResolvedValueOnce({
      id: "claim-1",
      agentName: "test-agent",
      idempotencyKey: "worker-run-1:report",
      payloadHash,
      agentRunId: "run-1",
      prFixResolution: null,
    });

    // Same logical report, different JSON key order in the request body.
    const reordered = {
      idempotencyKey: "worker-run-1:report",
      summary: "pushed the fix",
      pullRequestNumber: 12,
      repoFullName: "org/repo",
      outcome: "pr_updated",
      taskType: "followup-pr",
    };
    const retry = await postRequest(reordered);

    expect(retry.status).toBe(200);
    const body = await retry.json();
    expect(body.duplicate).toBe(true);
    expect(body.agentRunId).toBe("run-1");
  });

  it("first report with a key claims the key, creates one AgentRun, and runs PR-fix resolution", async () => {
    const res = await postRequest(keyedBody);

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.duplicate).toBeUndefined();

    expect(mockDedupe.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        agentName: "test-agent",
        idempotencyKey: "worker-run-1:report",
        payloadHash: expect.stringMatching(/^[0-9a-f]{64}$/),
      }),
    });
    expect(mockAgentRun.create).toHaveBeenCalledTimes(1);
    expect(prFixResolveMock).toHaveBeenCalledTimes(1);
    // The claim is stamped with the AgentRun id inside the same transaction.
    expect(mockDedupe.update).toHaveBeenCalledWith({
      where: { id: "claim-1" },
      data: { agentRunId: "run-1" },
    });
  });

  it("identical retry returns success with the original agentRunId and stored resolution", async () => {
    const first = await postRequest(keyedBody);
    expect(first.status).toBe(200);
    const payloadHash = mockDedupe.create.mock.calls[0][0].data.payloadHash;

    // Simulate the retry hitting the committed claim from the first report.
    mockDedupe.create.mockRejectedValueOnce(p2002());
    mockDedupe.findUnique.mockResolvedValueOnce({
      id: "claim-1",
      agentName: "test-agent",
      idempotencyKey: "worker-run-1:report",
      payloadHash,
      agentRunId: "run-1",
      prFixResolution: { matched: true, action: "fixed", itemId: 7, reason: "pr merge state verified" },
    });

    const retry = await postRequest(keyedBody);

    expect(retry.status).toBe(200);
    const body = await retry.json();
    expect(body.ok).toBe(true);
    expect(body.duplicate).toBe(true);
    expect(body.agentRunId).toBe("run-1");
    expect(body.prFixResolution).toEqual({
      matched: true,
      action: "fixed",
      itemId: 7,
      reason: "pr merge state verified",
    });
  });

  it("a retry creates no second AgentRun", async () => {
    await postRequest(keyedBody);
    const payloadHash = mockDedupe.create.mock.calls[0][0].data.payloadHash;
    mockDedupe.create.mockRejectedValueOnce(p2002());
    mockDedupe.findUnique.mockResolvedValueOnce({
      id: "claim-1",
      agentName: "test-agent",
      idempotencyKey: "worker-run-1:report",
      payloadHash,
      agentRunId: "run-1",
      prFixResolution: null,
    });

    await postRequest(keyedBody);

    expect(mockAgentRun.create).toHaveBeenCalledTimes(1);
  });

  it("a retry does not repeat PR-fix resolution side effects", async () => {
    await postRequest(keyedBody);
    expect(prFixResolveMock).toHaveBeenCalledTimes(1);

    const payloadHash = mockDedupe.create.mock.calls[0][0].data.payloadHash;
    mockDedupe.create.mockRejectedValueOnce(p2002());
    mockDedupe.findUnique.mockResolvedValueOnce({
      id: "claim-1",
      agentName: "test-agent",
      idempotencyKey: "worker-run-1:report",
      payloadHash,
      agentRunId: "run-1",
      prFixResolution: null,
    });

    const retry = await postRequest(keyedBody);
    expect(retry.status).toBe(200);

    expect(prFixResolveMock).toHaveBeenCalledTimes(1);
    const body = await retry.json();
    // No stored resolution → explicit skip marker, never a re-run.
    expect(body.prFixResolution.action).toBe("skipped");
    expect(body.prFixResolution.reason).toContain("not re-run");
  });

  it("concurrent same-key submissions create exactly one logical report", async () => {
    // The winner claims the key; the loser hits the unique constraint and
    // reads back the winner's committed claim.
    let winnerData: any;
    mockDedupe.create
      .mockImplementationOnce(async ({ data }: any) => {
        winnerData = data;
        return {
          id: "claim-1",
          agentName: data.agentName,
          idempotencyKey: data.idempotencyKey,
          payloadHash: data.payloadHash,
          agentRunId: null,
          prFixResolution: null,
        };
      })
      .mockImplementationOnce(() => Promise.reject(p2002()));
    mockDedupe.findUnique.mockImplementationOnce(async () => ({
      id: "claim-1",
      agentName: "test-agent",
      idempotencyKey: "worker-run-1:report",
      payloadHash: winnerData.payloadHash,
      agentRunId: "run-1",
      prFixResolution: null,
    }));

    const [winner, loser] = await Promise.all([
      postRequest(keyedBody),
      postRequest(keyedBody),
    ]);

    expect(winner.status).toBe(200);
    expect(loser.status).toBe(200);
    const winnerBody = await winner.json();
    const loserBody = await loser.json();
    expect(mockAgentRun.create).toHaveBeenCalledTimes(1);
    expect(loserBody.duplicate).toBe(true);
    expect(loserBody.agentRunId).toBe("run-1");
    expect(winnerBody.agentRunId).toBe("run-1");
  });

  it("a claim without a recorded agentRunId is rejected as a conflict, never re-run", async () => {
    // Defensive guard: while the claim and the AgentRun commit together this
    // is unreachable, a future refactor that decouples them must fail loudly
    // instead of silently re-running the report.
    mockDedupe.create.mockRejectedValueOnce(p2002());
    // The create call is recorded (with the route-computed hash) before
    // findUnique runs, so read the hash back at invocation time.
    mockDedupe.findUnique.mockImplementationOnce(async () => ({
      id: "claim-1",
      agentName: "test-agent",
      idempotencyKey: "worker-run-1:report",
      payloadHash: mockDedupe.create.mock.calls[0]?.[0]?.data?.payloadHash,
      agentRunId: null,
      prFixResolution: null,
    }));

    const res = await postRequest(keyedBody);

    expect(res.status).toBe(409);
    expect((await res.json()).error).toContain("no recorded result");
    expect(mockAgentRun.create).not.toHaveBeenCalled();
    expect(prFixResolveMock).not.toHaveBeenCalled();
  });

  it("same key with a different payload is rejected as a conflict", async () => {
    mockDedupe.create.mockRejectedValueOnce(p2002());
    mockDedupe.findUnique.mockResolvedValueOnce({
      id: "claim-1",
      agentName: "test-agent",
      idempotencyKey: "worker-run-1:report",
      payloadHash: "hash-of-a-different-payload",
      agentRunId: "run-1",
      prFixResolution: null,
    });

    const res = await postRequest(keyedBody);

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toContain("different report payload");
    // No second AgentRun and no side effects for a conflicting payload.
    expect(mockAgentRun.create).not.toHaveBeenCalled();
    expect(prFixResolveMock).not.toHaveBeenCalled();
  });

  it("different keys produce independent reports", async () => {
    mockAgentRun.create
      .mockResolvedValueOnce({ id: "run-1" })
      .mockResolvedValueOnce({ id: "run-2" });

    const first = await postRequest({ ...keyedBody, idempotencyKey: "key-a" });
    const second = await postRequest({ ...keyedBody, idempotencyKey: "key-b" });

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(mockDedupe.create).toHaveBeenCalledTimes(2);
    expect(mockAgentRun.create).toHaveBeenCalledTimes(2);
    expect((await first.json()).agentRunId).toBe("run-1");
    expect((await second.json()).agentRunId).toBe("run-2");
  });

  it("different agents may use the same opaque key without colliding", async () => {
    mockAgentRun.create
      .mockResolvedValueOnce({ id: "run-1" })
      .mockResolvedValueOnce({ id: "run-2" });

    const first = await postRequest({ ...keyedBody, idempotencyKey: "shared-key" }, "agent-one");
    const second = await postRequest({ ...keyedBody, idempotencyKey: "shared-key" }, "agent-two");

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(mockDedupe.create).toHaveBeenCalledTimes(2);
    const claimedAgents = mockDedupe.create.mock.calls.map((c: any) => c[0].data.agentName);
    expect(claimedAgents).toEqual(["agent-one", "agent-two"]);
    expect(mockAgentRun.create).toHaveBeenCalledTimes(2);
  });

  it("a failed resolution-store update returns a structured 500; the retry still dedupes to the skip marker", async () => {
    // The claim + AgentRun transaction commits (first update), then the
    // resolution persistence fails: the report itself is durable, so this
    // response fails with a structured 5xx and the worker retries into the
    // duplicate branch.
    mockDedupe.update
      .mockResolvedValueOnce({}) // in-transaction agentRunId stamp
      .mockRejectedValueOnce(new Error("db hiccup"));

    const first = await postRequest(keyedBody);

    expect(first.status).toBe(500);
    expect((await first.json()).error).toBe("Failed to report task");
    expect(mockAgentRun.create).toHaveBeenCalledTimes(1);

    mockDedupe.create.mockRejectedValueOnce(p2002());
    mockDedupe.findUnique.mockResolvedValueOnce({
      id: "claim-1",
      agentName: "test-agent",
      idempotencyKey: "worker-run-1:report",
      payloadHash: mockDedupe.create.mock.calls[0][0].data.payloadHash,
      agentRunId: "run-1",
      prFixResolution: null,
    });

    const retry = await postRequest(keyedBody);

    expect(retry.status).toBe(200);
    const body = await retry.json();
    expect(body.duplicate).toBe(true);
    expect(body.agentRunId).toBe("run-1");
    expect(body.prFixResolution.action).toBe("skipped");
    // No second AgentRun and no repeated resolution despite the failed store.
    expect(mockAgentRun.create).toHaveBeenCalledTimes(1);
    expect(prFixResolveMock).toHaveBeenCalledTimes(1);
  });

  it("an AgentRun write failure on the no-key path returns a structured 500", async () => {
    mockAgentRun.create.mockRejectedValueOnce(new Error("db down"));

    const res = await postRequest({ taskType: "implement", outcome: "pr_opened" });

    expect(res.status).toBe(500);
    expect((await res.json()).error).toBe("Failed to report task");
  });

  it("a resolver failure on the keyed path returns a structured 500 and records the claim", async () => {
    // The claim + AgentRun transaction commits, then the resolver throws:
    // the report is durable; the response must still be a structured 5xx.
    prFixResolveMock.mockRejectedValueOnce(new Error("github unreachable"));

    const res = await postRequest(keyedBody);

    expect(res.status).toBe(500);
    expect((await res.json()).error).toBe("Failed to report task");
    expect(mockAgentRun.create).toHaveBeenCalledTimes(1);
    // The committed claim still identifies the report for the worker's retry.
    expect(mockDedupe.update).toHaveBeenCalledWith({
      where: { id: "claim-1" },
      data: { agentRunId: "run-1" },
    });
  });
});

describe("POST /api/agents/[agentName]/tasks/report — capacity exhaustion handoff", () => {
  const validReport = { taskType: "followup-pr", outcome: "pr_updated", repoFullName: "org/repo", pullRequestNumber: 10 };

  it("requires a recognized capacity identifier and issued PR-fix attempt token", async () => {
    const missingCapacity = await postRequest({ ...validReport, taskType: "followup-pr", outcome: "capacity-exhausted", prFixItem: { id: "item-1", generation: 1, handoutToken: "hnd_deadbeef00" } });
    expect(missingCapacity.status).toBe(400);
    const missingAttempt = await postRequest({ ...validReport, taskType: "followup-pr", outcome: "capacity-exhausted", capacity: "provider/model" });
    expect(missingAttempt.status).toBe(400);
    // #1256 review: the per-hand-out receipt token is a hard gate for this
    // outcome — (id, generation) alone cannot identify the exact hand-out.
    const missingReceipt = await postRequest({ ...validReport, taskType: "followup-pr", outcome: "capacity-exhausted", capacity: "provider/model", prFixItem: { id: "item-1", generation: 1 } });
    expect(missingReceipt.status).toBe(400);
    expect((await missingReceipt.json()).error).toMatch(/handoutToken/);
  });

  it("passes the normalized capacity and issued attempt token to the resolver", async () => {
    const response = await postRequest({
      ...validReport, taskType: "followup-pr", outcome: "capacity-exhausted",
      capacity: "  provider/model  ", prFixItem: { id: "item-1", generation: 2, handoutToken: "  hnd_deadbeef00  " },
    });
    expect(response.status).toBe(200);
    expect(prFixResolveMock).toHaveBeenCalledWith(expect.objectContaining({
      outcome: "capacity-exhausted", capacity: "provider/model",
      attempt: { itemId: "item-1", generation: 2, handoutToken: "hnd_deadbeef00" },
    }));
  });
});

describe("POST /api/agents/[agentName]/tasks/report — prFixItem attempt token (#1074)", () => {
  beforeEach(() => {
    delete process.env.DISPATCH_AUTH_MODE;
    resetAuthCaches();
    vi.clearAllMocks();
  });

  const validReport = {
    taskType: "followup-pr",
    outcome: "pr_updated",
    repoFullName: "org/repo",
    pullRequestNumber: 10,
  };

  it("returns 200 for a report carrying a valid prFixItem token", async () => {
    const res = await postRequest({
      ...validReport,
      prFixItem: { id: "cktz-abc", generation: 2 },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.report.prFixItem).toEqual({ id: "cktz-abc", generation: 2 });
  });

  it.each(["implement", "followup-pr"] as const)("accepts waiting-external for %s and records a neutral run", async (taskType) => {
    const body = { ...validReport, taskType, outcome: "waiting-external", error: "missing prerequisite: X", ...(taskType === "followup-pr" ? { prFixItem: { id: "cktz-abc", generation: 2 } } : {}) };
    const res = await postRequest(body);
    expect(res.status).toBe(200);
    expect(prFixResolveMock).toHaveBeenCalledWith(expect.objectContaining({ outcome: "waiting-external", error: "missing prerequisite: X", attempt: taskType === "followup-pr" ? { itemId: "cktz-abc", generation: 2 } : null }));
    expect(mockAgentRun.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: "waiting-external" }) }));
  });

  it("passes a structured externalWait contract through to the queue resolver (#1250)", async () => {
    const externalWait = { kind: "upstream_pr", ref: "org/deps#7", evidence: "upstream PR open", trigger: { kind: "merged" } };
    const body = { ...validReport, taskType: "followup-pr" as const, outcome: "waiting-external", error: "missing prerequisite: X", externalWait, prFixItem: { id: "cktz-abc", generation: 2 } };
    const res = await postRequest(body);
    expect(res.status).toBe(200);
    expect(prFixResolveMock).toHaveBeenCalledWith(expect.objectContaining({ externalWait }));
  });

  it("400s when externalWait is not an object (#1250)", async () => {
    const res = await postRequest({ ...validReport, outcome: "waiting-external", externalWait: "upstream", prFixItem: { id: "cktz-abc", generation: 2 } });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/externalWait must be an object/);
  });

  it("returns 400 when prFixItem is not an object", async () => {
    const res = await postRequest({ ...validReport, prFixItem: "cktz-abc" });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/prFixItem must be an object/);
  });

  it("returns 400 when prFixItem is an array", async () => {
    const res = await postRequest({ ...validReport, prFixItem: ["cktz-abc"] });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/prFixItem must be an object/);
  });

  it("returns 400 when prFixItem.id is missing", async () => {
    const res = await postRequest({ ...validReport, prFixItem: { generation: 2 } });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/prFixItem.id must be a non-empty string/);
  });

  it("returns 400 when prFixItem.id is empty/whitespace", async () => {
    const res = await postRequest({ ...validReport, prFixItem: { id: "   ", generation: 2 } });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/prFixItem.id must be a non-empty string/);
  });

  it("returns 400 when prFixItem.generation is missing", async () => {
    const res = await postRequest({ ...validReport, prFixItem: { id: "cktz-abc" } });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/prFixItem.generation must be an integer >= 1/);
  });

  it("returns 400 when prFixItem.generation is not an integer", async () => {
    const res = await postRequest({ ...validReport, prFixItem: { id: "cktz-abc", generation: 1.5 } });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/prFixItem.generation must be an integer >= 1/);
  });

  it("returns 400 when prFixItem.generation is below 1", async () => {
    const res = await postRequest({ ...validReport, prFixItem: { id: "cktz-abc", generation: 0 } });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/prFixItem.generation must be an integer >= 1/);
  });

  it("validation failures with a bad prFixItem create no AgentRun and resolve nothing", async () => {
    await postRequest({ ...validReport, prFixItem: { id: "", generation: 2 } });
    expect(mockAgentRun.create).not.toHaveBeenCalled();
    expect(prFixResolveMock).not.toHaveBeenCalled();
  });

  it("passes the attempt token through to PR-fix settlement", async () => {
    const res = await postRequest({
      ...validReport,
      prFixItem: { id: "  cktz-abc  ", generation: 3 },
    });
    expect(res.status).toBe(200);
    expect(prFixResolveMock).toHaveBeenCalledTimes(1);
    expect(prFixResolveMock).toHaveBeenCalledWith(
      expect.objectContaining({ attempt: { itemId: "cktz-abc", generation: 3 } }),
    );
  });

  it("passes a null attempt when no prFixItem is provided (legacy report)", async () => {
    const res = await postRequest(validReport);
    expect(res.status).toBe(200);
    expect(prFixResolveMock).toHaveBeenCalledTimes(1);
    expect(prFixResolveMock).toHaveBeenCalledWith(expect.objectContaining({ attempt: null }));
  });

  it("a prFixItem change alters the report payload identity (idempotency)", async () => {
    const withToken = { ...validReport, idempotencyKey: "key-a", prFixItem: { id: "cktz", generation: 1 } };
    const first = await postRequest(withToken);
    expect(first.status).toBe(200);

    // Same key, same coordinates, but a different attempt token → different
    // payload → conflict, because settlement identity differs (#1074).
    const other = { ...validReport, idempotencyKey: "key-a", prFixItem: { id: "cktz", generation: 2 } };
    mockDedupe.create.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
        code: "P2002",
        clientVersion: "test",
      }),
    );
    mockDedupe.findUnique.mockResolvedValueOnce({
      id: "claim-1",
      agentName: "test-agent",
      idempotencyKey: "key-a",
      payloadHash: "hash-of-a-different-payload",
      agentRunId: "run-1",
      prFixResolution: null,
    });
    const conflict = await postRequest(other);
    expect(conflict.status).toBe(409);
    expect((await conflict.json()).error).toContain("different report payload");
  });
});

describe("POST /api/agents/[agentName]/tasks/report — late/duplicate settlement (#1074)", () => {
  beforeEach(() => {
    delete process.env.DISPATCH_AUTH_MODE;
    resetAuthCaches();
    vi.clearAllMocks();
  });

  const tokenReport = {
    taskType: "followup-pr",
    outcome: "pr_updated",
    repoFullName: "org/repo",
    pullRequestNumber: 10,
    prFixItem: { id: "cktz-abc", generation: 1 },
  };

  it("first keyed report persists the settlement resolution on the dedupe row for replay", async () => {
    prFixResolveMock.mockResolvedValueOnce({
      matched: true,
      action: "fixed",
      itemId: 7,
      reason: "pr merge state verified",
      attemptGeneration: 1,
    });

    const res = await postRequest({
      ...tokenReport,
      idempotencyKey: "worker-run-9:report",
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.prFixResolution.action).toBe("fixed");
    // The in-transaction agentRunId stamp is the first update; the
    // resolution store is the second — this is what a retry replays.
    expect(mockDedupe.update).toHaveBeenNthCalledWith(1, {
      where: { id: "claim-1" },
      data: { agentRunId: "run-1" },
    });
    expect(mockDedupe.update).toHaveBeenNthCalledWith(2, {
      where: { agentName_idempotencyKey: { agentName: "test-agent", idempotencyKey: "worker-run-9:report" } },
      data: { prFixResolution: expect.objectContaining({ action: "fixed" }) },
    });
  });

  it("a second report with a NEW key against the now-FIXED item is skipped and the skip is stored", async () => {
    prFixResolveMock
      .mockResolvedValueOnce({
        matched: true,
        action: "fixed",
        itemId: 7,
        reason: "pr merge state verified",
        attemptGeneration: 1,
      })
      .mockResolvedValueOnce({
        matched: true,
        action: "skipped",
        itemId: 7,
        reason: "pr-fix item already FIXED",
        attemptGeneration: 1,
      });

    const first = await postRequest({
      ...tokenReport,
      idempotencyKey: "worker-run-9:report",
    });
    expect(first.status).toBe(200);

    // A different logical report (new key) for the same repo/PR lands after
    // the first one settled the item.
    const second = await postRequest({
      ...tokenReport,
      idempotencyKey: "worker-run-9:report-2",
      prFixItem: { id: "cktz-abc", generation: 2 },
    });
    expect(second.status).toBe(200);
    const body = await second.json();
    expect(body.duplicate).toBeUndefined();
    expect(body.prFixResolution.action).toBe("skipped");
    expect(body.prFixResolution.reason).toContain("already FIXED");
    // The skip is persisted for the second key's future retries too.
    expect(mockDedupe.update).toHaveBeenNthCalledWith(4, {
      where: { agentName_idempotencyKey: { agentName: "test-agent", idempotencyKey: "worker-run-9:report-2" } },
      data: { prFixResolution: expect.objectContaining({ action: "skipped" }) },
    });
  });
});

describe("POST /api/agents/[agentName]/tasks/report — bound worker scope (#1129)", () => {
  beforeEach(() => {
    resetAuthCaches();
    vi.clearAllMocks();
  });

  it("denies a bound worker reporting for another agent", async () => {
    const res = await POST(
      authedRequest("http://localhost/api/agents/bravo/tasks/report", {
        method: "POST",
        token: "bound-token",
        body: { taskType: "implement", outcome: "pr_opened" },
      }),
      { params: Promise.resolve({ agentName: "bravo" }) },
    );
    expect(res.status).toBe(403);
    expect(mockAgentRun.create).not.toHaveBeenCalled();
  });
});

describe("POST /api/agents/[agentName]/tasks/report — hard cutover (#1129)", () => {
  beforeEach(() => {
    resetAuthCaches();
    vi.clearAllMocks();
  });

  it("denies an unbound legacy worker token", async () => {
    const res = await POST(
      authedRequest("http://localhost/api/agents/alpha/tasks/report", {
        method: "POST",
        token: "test-worker-token",
        body: { taskType: "implement", outcome: "pr_opened" },
      }),
      { params: Promise.resolve({ agentName: "alpha" }) },
    );
    expect(res.status).toBe(403);
    expect(mockAgentRun.create).not.toHaveBeenCalled();
  });
});

describe("POST /api/agents/[agentName]/tasks/report — already_done close (#1143)", () => {
  beforeEach(() => {
    delete process.env.DISPATCH_AUTH_MODE;
    resetAuthCaches();
    vi.clearAllMocks();
  });

  const groundedCriterion = {
    criterion: "Login redirects after password reset",
    path: "src/auth/login.ts",
    excerpt: 'return session.returnTo ?? "/";',
  };

  const validBody = {
    taskType: "implement",
    outcome: "already_done",
    repoFullName: "org/repo",
    issueNumber: 42,
    idempotencyKey: "worker-run-1:already_done",
    close: { criteria: [groundedCriterion] },
  };

  function p2002(): Error {
    return new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
      code: "P2002",
      clientVersion: "test",
    });
  }

  it.each([
    { taskType: "followup-pr", prFixItem: undefined },
    { taskType: "followup-pr", prFixItem: { id: "item-1", generation: 1 } },
    { taskType: "implement", prFixItem: { id: "item-1", generation: 1 } },
  ])("rejects already_done for $taskType with invalid task/token combination before side effects", async ({ taskType, prFixItem }) => {
    const res = await postRequest({ ...validBody, taskType, ...(prFixItem ? { prFixItem } : {}) });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/only valid for implement reports without prFixItem/);
    expect(mockAgentRun.create).not.toHaveBeenCalled();
    expect(mockDedupe.create).not.toHaveBeenCalled();
    expect(prFixResolveMock).not.toHaveBeenCalled();
    expect(closeResolveMock).not.toHaveBeenCalled();
  });

  it("returns 400 when already_done has no idempotencyKey", async () => {
    const { idempotencyKey: _omit, ...body } = validBody;
    const res = await postRequest(body);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/idempotencyKey/);
    expect(closeResolveMock).not.toHaveBeenCalled();
  });

  it("returns 400 when already_done has no repoFullName/issueNumber", async () => {
    const { repoFullName: _r, issueNumber: _i, ...body } = validBody;
    const res = await postRequest(body);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/repoFullName and issueNumber/);
  });

  it("returns 400 when close is missing", async () => {
    const { close: _c, ...body } = validBody;
    const res = await postRequest(body);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/close must be an object/);
  });

  it("returns 400 when close.criteria is empty", async () => {
    const res = await postRequest({ ...validBody, close: { criteria: [] } });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/close.criteria must have between/);
  });

  it("returns 400 when close.criteria exceeds the limit", async () => {
    const criteria = Array.from({ length: 13 }, () => groundedCriterion);
    const res = await postRequest({ ...validBody, close: { criteria } });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/close.criteria must have between/);
  });

  it("returns 400 when a criterion item is not an object", async () => {
    const res = await postRequest({ ...validBody, close: { criteria: ["nope"] } });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/close.criteria\[0\] must be an object/);
  });

  it("returns 400 when a criterion path is not a repository file path", async () => {
    const res = await postRequest({
      ...validBody,
      close: { criteria: [{ ...groundedCriterion, path: "not a path!" }] },
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/path must be a repository file path/);
  });

  it("returns 400 when a criterion has no criterion text", async () => {
    const res = await postRequest({
      ...validBody,
      close: { criteria: [{ ...groundedCriterion, criterion: "   " }] },
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/criterion must be a non-empty string/);
  });

  it("returns 400 when a criterion excerpt is not a string", async () => {
    const res = await postRequest({
      ...validBody,
      close: { criteria: [{ ...groundedCriterion, excerpt: 123 }] },
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/excerpt must be a non-empty string/);
  });

  it("returns 200 and runs the close resolver for a valid already_done report", async () => {
    const res = await postRequest({ ...validBody, evidence: "  shipped in abc123  " });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.closeResolution).toEqual(
      expect.objectContaining({ action: "closed", repoFullName: "org/repo", issueNumber: 42 }),
    );
    expect(closeResolveMock).toHaveBeenCalledTimes(1);
    const arg = closeResolveMock.mock.calls[0][0];
    expect(arg).toEqual(
      expect.objectContaining({
        repoFullName: "org/repo",
        issueNumber: 42,
        actor: "test-agent",
        criteria: [groundedCriterion],
        evidence: "shipped in abc123",
        client: prismaMock,
      }),
    );
  });

  it("persists the close resolution on the idempotency claim", async () => {
    await postRequest(validBody);
    expect(mockDedupe.update).toHaveBeenCalledWith({
      where: { agentName_idempotencyKey: { agentName: "test-agent", idempotencyKey: validBody.idempotencyKey } },
      data: { closeResolution: expect.objectContaining({ action: "closed" }) },
    });
  });

  it("replays the stored close resolution on an idempotent retry without re-closing", async () => {
    const first = await postRequest(validBody);
    const payloadHash = mockDedupe.create.mock.calls[0][0].data.payloadHash;
    expect(first.status).toBe(200);

    mockDedupe.create.mockRejectedValueOnce(p2002());
    mockDedupe.findUnique.mockResolvedValueOnce({
      id: "claim-1",
      agentName: "test-agent",
      idempotencyKey: validBody.idempotencyKey,
      payloadHash,
      agentRunId: "run-1",
      prFixResolution: null,
      closeResolution: {
        matched: true,
        action: "closed",
        reason: "issue closed after the close policy was satisfied",
        reasons: [],
        repoFullName: "org/repo",
        issueNumber: 42,
        headSha: "abc123",
        evidenceDigest: "digest",
        criteria: [{ criterion: "Login redirects", path: "src/auth/login.ts" }],
      },
    });

    const retry = await postRequest(validBody);
    expect(retry.status).toBe(200);
    const body = await retry.json();
    expect(body.duplicate).toBe(true);
    expect(body.closeResolution.action).toBe("closed");
    // The close resolver ran only for the first report, never the replay.
    expect(closeResolveMock).toHaveBeenCalledTimes(1);
  });

  it("settles followup-pr already_addressed with its generation token", async () => {
    const res = await postRequest({
      taskType: "followup-pr",
      outcome: "already_addressed",
      repoFullName: "o/r",
      pullRequestNumber: 5,
      evidence: "done",
      prFixItem: { id: "item-1", generation: 2 },
    });
    expect(res.status).toBe(200);
    expect(prFixResolveMock).toHaveBeenCalledWith(expect.objectContaining({
      outcome: "already_addressed",
      attempt: { itemId: "item-1", generation: 2 },
    }));
  });

  it("does not route already_addressed through the close resolver", async () => {
    const res = await postRequest({
      taskType: "followup-pr",
      outcome: "already_addressed",
      repoFullName: "o/r",
      pullRequestNumber: 5,
      evidence: "done",
      prFixItem: { id: "item-1", generation: 1 },
    });
    expect(res.status).toBe(200);
    expect(prFixResolveMock).toHaveBeenCalledTimes(1);
    expect(closeResolveMock).not.toHaveBeenCalled();
  });

  it("does not route already_done through PR-fix settlement (no PR coordinates)", async () => {
    await postRequest(validBody);
    // The route still calls the shared resolver, which no-ops for already_done;
    // the important guarantee is that the close resolver ran and no pr-fix
    // side effects were attempted (no PR coordinates here).
    expect(prFixResolveMock).toHaveBeenCalledWith(expect.objectContaining({ outcome: "already_done" }));
    expect(closeResolveMock).toHaveBeenCalledTimes(1);
  });

  it("returns 400 when repoFullName is not an owner/repo slug", async () => {
    const res = await postRequest({ ...validBody, repoFullName: "not a repo" });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/owner\/repo slug/);
    expect(closeResolveMock).not.toHaveBeenCalled();
  });

  it("reports an honest skipped close resolution when the first attempt's outcome was not persisted", async () => {
    // First attempt: the AgentRun/claim commit, the PR-fix resolution
    // persists, then the close-resolution persistence fails, so the response
    // is a structured 5xx.
    mockDedupe.update
      .mockResolvedValueOnce({}) // in-transaction agentRunId stamp
      .mockResolvedValueOnce({}) // prFixResolution persistence
      .mockRejectedValueOnce(new Error("db hiccup")); // closeResolution persistence

    const first = await postRequest(validBody);
    expect(first.status).toBe(500);

    // Retry with the same key lands in the duplicate branch with no stored
    // closeResolution: the route must NOT claim a close and must NOT re-run it.
    mockDedupe.create.mockRejectedValueOnce(p2002());
    mockDedupe.findUnique.mockResolvedValueOnce({
      id: "claim-1",
      agentName: "test-agent",
      idempotencyKey: validBody.idempotencyKey,
      payloadHash: mockDedupe.create.mock.calls[0][0].data.payloadHash,
      agentRunId: "run-1",
      prFixResolution: null,
      closeResolution: null,
    });

    const retry = await postRequest(validBody);
    expect(retry.status).toBe(200);
    const body = await retry.json();
    expect(body.duplicate).toBe(true);
    expect(body.closeResolution.action).toBe("skipped");
    expect(body.closeResolution.reason).toContain("not re-run");
    // The close resolver ran only for the first attempt.
    expect(closeResolveMock).toHaveBeenCalledTimes(1);
  });

  it("lets a maintainer-tier caller submit already_done (audit actor is the path agent)", async () => {
    const res = await postRequest(validBody, "operator-agent");
    expect(res.status).toBe(200);
    expect(closeResolveMock).toHaveBeenCalledWith(
      expect.objectContaining({ actor: "operator-agent", repoFullName: "org/repo", issueNumber: 42 }),
    );
  });

  it("does not pass boundAgent to the resolver for a maintainer-tier caller (no extra constraint)", async () => {
    // #1143 review of #1219 P1: maintainer / OIDC / basic / auth-disabled
    // callers leave `boundAgent` undefined so the apply-time freshness re-
    // check's independent bound-agent check is a no-op. Only the snapshot-
    // vs-final labels diff applies.
    const res = await postRequest(validBody, "operator-agent");
    expect(res.status).toBe(200);
    expect(closeResolveMock.mock.calls[0][0].boundAgent).toBeUndefined();
  });
});

describe("POST /api/agents/[agentName]/tasks/report — bound worker scope on already_done close (#1143 review of #1219)", () => {
  const BOUND = "bound-token";
  const boundBody = {
    taskType: "implement",
    outcome: "already_done",
    repoFullName: "org/repo",
    issueNumber: 42,
    idempotencyKey: "worker-run-bound:already_done",
    close: {
      criteria: [
        {
          criterion: "Login redirects after password reset",
          path: "src/auth/login.ts",
          excerpt: 'return session.returnTo ?? "/";',
        },
      ],
    },
  };

  function setupTrackedIssue() {
    // The default tracked state: the issue exists in Dispatch's cache with a
    // known id. Both `resolveIssueId` calls (the route's pre-AgentRun one and
    // the gate's) succeed. Override per-test to model an untracked issue.
    prismaMock.repository.findUnique.mockReset().mockResolvedValue({ id: "repo-1" });
    prismaMock.issue.findUnique.mockReset().mockResolvedValue({ id: "issue-42" });
    // #1143 review: re-establish default AgentReportDedupe/AgentRun behavior
    // so prior tests' `mockReset()` doesn't leave later requests returning
    // undefined (which becomes a 500 from the route's outer catch).
    mockDedupe.create.mockReset().mockResolvedValue({
      id: "claim-1",
      agentName: "test-agent",
      idempotencyKey: "key-1",
      payloadHash: "hash-1",
      agentRunId: null,
      prFixResolution: null,
    });
    mockDedupe.findUnique.mockReset().mockResolvedValue(null);
    mockDedupe.update.mockReset().mockResolvedValue({});
    getLiveIssueLabelsMock.mockReset();
  }

  function setupUntrackedIssue() {
    prismaMock.repository.findUnique.mockReset().mockResolvedValue(null);
    prismaMock.issue.findUnique.mockReset().mockResolvedValue(null);
  }

  beforeEach(() => {
    delete process.env.DISPATCH_AUTH_MODE;
    resetAuthCaches();
    vi.clearAllMocks();
    setupTrackedIssue();
  });

  function workerRequest(body: unknown, agentName = "alpha") {
    return POST(
      authedRequest(`http://localhost/api/agents/${agentName}/tasks/report`, {
        method: "POST",
        token: BOUND,
        body,
      }),
      { params: Promise.resolve({ agentName }) },
    );
  }

  it("lets a bound worker close an issue live-assigned to it", async () => {
    getLiveIssueLabelsMock.mockReset().mockResolvedValueOnce(["agent/alpha", "priority/p1", "status/backlog"]);
    const res = await workerRequest(boundBody);
    expect(res.status).toBe(200);
    expect(getLiveIssueLabelsMock).toHaveBeenCalledWith("org/repo", 42);
    expect(closeResolveMock).toHaveBeenCalledTimes(1);
    // #1143 review of #1219 P1: the resolver receives the bound agent so the
    // apply-time freshness re-check independently enforces that the FINAL
    // live labels still assign the issue to agent/alpha — closing the
    // snapshot/final-read TOCTOU window the gate alone leaves open.
    expect(closeResolveMock.mock.calls[0][0]).toEqual(
      expect.objectContaining({ boundAgent: "alpha" }),
    );
  });

  it("denies (403) a bound worker closing an issue live-assigned to a different agent", async () => {
    getLiveIssueLabelsMock.mockReset().mockResolvedValueOnce(["agent/bravo", "priority/p1", "status/backlog"]);
    const res = await workerRequest(boundBody);
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.error).toMatch(/agent "alpha" and may only close issues live-assigned/);
    // The close resolver must not run; the gate denies before it ever would.
    // (The in-transaction claim-update still runs for the AgentRun commit —
    // that's the durable idempotency claim, not a close write.)
    expect(closeResolveMock).not.toHaveBeenCalled();
    // No closeResolution persistence may follow a denial.
    expect(mockDedupe.update).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ closeResolution: expect.anything() }) }),
    );
  });

  it("denies (403) a bound worker closing an issue with no live agent label", async () => {
    getLiveIssueLabelsMock.mockReset().mockResolvedValueOnce(["priority/p1", "status/backlog"]);
    const res = await workerRequest(boundBody);
    expect(res.status).toBe(403);
    expect(closeResolveMock).not.toHaveBeenCalled();
  });

  it("denies (403) a bound worker closing an issue Dispatch does not track", async () => {
    setupUntrackedIssue();
    const res = await workerRequest(boundBody);
    expect(res.status).toBe(403);
    const body = await res.json();
    expect(body.error).toMatch(/not tracked/);
    expect(getLiveIssueLabelsMock).not.toHaveBeenCalled();
    expect(closeResolveMock).not.toHaveBeenCalled();
  });

  it("denies (503) when the live GitHub label fetch fails (fail closed)", async () => {
    getLiveIssueLabelsMock.mockReset().mockRejectedValue(new Error("github down"));
    const res = await workerRequest(boundBody);
    expect(res.status).toBe(503);
    expect(closeResolveMock).not.toHaveBeenCalled();
  });

  it("denies (403) an unbound legacy worker token from any already_done close", async () => {
    setupTrackedIssue();
    const res = await POST(
      authedRequest("http://localhost/api/alpha/tasks/report", {
        method: "POST",
        token: "test-worker-token",
        body: boundBody,
      }),
      { params: Promise.resolve({ agentName: "alpha" }) },
    );
    // Falls under the 403 from enforceWorkerAgentScope — an unbound token
    // cannot even act for "alpha", so the route short-circuits before the
    // already_done-specific scope check.
    expect(res.status).toBe(403);
    expect(closeResolveMock).not.toHaveBeenCalled();
  });

  it("bypasses the scope gate on idempotent replay (replays stored closed result)", async () => {
    // First request passes the gate, close resolver runs, dedupe persists the
    // closed resolution.
    getLiveIssueLabelsMock.mockReset().mockResolvedValue(["agent/alpha", "priority/p1", "status/backlog"]);
    const first = await workerRequest(boundBody);
    expect(first.status).toBe(200);
    expect(getLiveIssueLabelsMock).toHaveBeenCalledTimes(1);
    expect(closeResolveMock).toHaveBeenCalledTimes(1);

    const firstPayloadHash = mockDedupe.create.mock.calls[0][0].data.payloadHash;

    // Retry: simulate P2002 + findUnique returns the prior dedupe row with
    // the stored close resolution. The gate must NOT re-fire on replay.
    mockDedupe.create.mockReset().mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
        code: "P2002",
        clientVersion: "test",
      }),
    );
    mockDedupe.findUnique.mockReset().mockResolvedValueOnce({
      id: "claim-1",
      agentName: "alpha",
      idempotencyKey: boundBody.idempotencyKey,
      payloadHash: firstPayloadHash,
      agentRunId: "run-1",
      prFixResolution: null,
      closeResolution: {
        matched: true,
        action: "closed",
        reason: "issue closed after the close policy was satisfied",
        reasons: [],
        repoFullName: "org/repo",
        issueNumber: 42,
        headSha: "abc123",
        evidenceDigest: "digest",
        criteria: [{ criterion: "Login redirects", path: "src/auth/login.ts" }],
      },
    });

    const retry = await workerRequest(boundBody);
    expect(retry.status).toBe(200);
    const body = await retry.json();
    expect(body.duplicate).toBe(true);
    expect(body.closeResolution.action).toBe("closed");
    // Critical: the gate must not re-fetch live labels and the close resolver
    // must not re-fire on replay.
    expect(getLiveIssueLabelsMock).toHaveBeenCalledTimes(1);
    expect(closeResolveMock).toHaveBeenCalledTimes(1);
  });

  it("reports an honest skipped close on replay when the first attempt was denied at the gate", async () => {
    // First request: tracked but assigned to bravo — gate denies with 403,
    // but the dedupe commit ($transaction) still lands and stores no close
    // resolution. Idempotent replay must re-emit an honest "skipped" rather
    // than re-running the gate or the resolver.
    getLiveIssueLabelsMock.mockReset().mockResolvedValueOnce(["agent/bravo", "priority/p1", "status/backlog"]);
    const first = await workerRequest(boundBody);
    expect(first.status).toBe(403);
    expect(getLiveIssueLabelsMock).toHaveBeenCalledTimes(1);
    expect(closeResolveMock).not.toHaveBeenCalled();

    const firstPayloadHash = mockDedupe.create.mock.calls[0][0].data.payloadHash;

    mockDedupe.create.mockReset().mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
        code: "P2002",
        clientVersion: "test",
      }),
    );
    mockDedupe.findUnique.mockReset().mockResolvedValueOnce({
      id: "claim-1",
      agentName: "alpha",
      idempotencyKey: boundBody.idempotencyKey,
      payloadHash: firstPayloadHash,
      agentRunId: "run-1",
      prFixResolution: null,
      closeResolution: null,
    });

    const retry = await workerRequest(boundBody);
    expect(retry.status).toBe(200);
    const body = await retry.json();
    expect(body.duplicate).toBe(true);
    expect(body.closeResolution.action).toBe("skipped");
    expect(body.closeResolution.reason).toContain("not re-run");
    // The duplicate branch must NOT re-fire the gate or run the resolver.
    expect(getLiveIssueLabelsMock).toHaveBeenCalledTimes(1);
    expect(closeResolveMock).not.toHaveBeenCalled();
  });
});

describe("POST /api/agents/[agentName]/tasks/report — lifecycle evidence (#1202)", () => {
  beforeEach(() => {
    delete process.env.DISPATCH_AUTH_MODE;
    resetAuthCaches();
    vi.clearAllMocks();
    mockAgentRun.create.mockResolvedValue({
      id: "run-1",
      agentName: "test-agent",
      runType: "implement",
      status: "failed",
      startedAt: new Date(),
      finishedAt: new Date(),
      summary: null,
      errorMessage: null,
      touchedIssueUrls: [],
    });
    // A cached issue, so the report resolves to an issueId to attach evidence to.
    mocks.issueFindUnique.mockResolvedValue({ id: "issue-1" });
  });

  it("records a failed attempt as its own lifecycle fact", async () => {
    const res = await postRequest({
      taskType: "implement",
      outcome: "failed",
      repoFullName: "org/repo",
      issueNumber: 42,
      error: "tests failed",
    });

    expect(res.status).toBe(200);
    expect(prismaMock.issueLifecycleEvent.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        issueId: "issue-1",
        repoFullName: "org/repo",
        issueNumber: 42,
        kind: "attempt_failed",
        source: "agent-report",
        actor: "test-agent",
        agentName: "test-agent",
        sourceEventId: "agent-run:run-1",
        metadata: { outcome: "failed", error: "tests failed" },
      }),
    });
  });

  it("records nothing for an ordinary successful report", async () => {
    const res = await postRequest({
      taskType: "implement",
      outcome: "pr_opened",
      repoFullName: "org/repo",
      issueNumber: 42,
    });

    expect(res.status).toBe(200);
    expect(prismaMock.issueLifecycleEvent.create).not.toHaveBeenCalled();
  });

  it("records nothing when the report could not resolve a cached issue", async () => {
    mocks.issueFindUnique.mockResolvedValue(null);

    const res = await postRequest({
      taskType: "implement",
      outcome: "blocked",
      repoFullName: "org/repo",
      issueNumber: 42,
    });

    expect(res.status).toBe(200);
    expect(prismaMock.issueLifecycleEvent.create).not.toHaveBeenCalled();
  });

  it("keeps the report successful when the evidence write fails", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    prismaMock.issueLifecycleEvent.create.mockRejectedValueOnce(new Error("db down"));

    const res = await postRequest({
      taskType: "implement",
      outcome: "failed",
      repoFullName: "org/repo",
      issueNumber: 42,
    });

    expect(res.status).toBe(200);
    expect(warn).toHaveBeenCalled();
  });
});

describe("POST /api/agents/[agentName]/tasks/report — executionMetadata (#1183)", () => {
  beforeEach(() => {
    delete process.env.DISPATCH_AUTH_MODE;
    resetAuthCaches();
    vi.clearAllMocks();
    // Later describes' mockReset() strips the hoisted default implementations
    // (see the already_done suite); re-establish them so a keyed report's
    // claim/create/update path behaves like the fresh-file default.
    mockAgentRun.create.mockReset().mockResolvedValue({ id: "run-1" });
    mockDedupe.create.mockReset().mockResolvedValue({
      id: "claim-1",
      agentName: "test-agent",
      idempotencyKey: "em-key-1",
      payloadHash: "hash",
      agentRunId: null,
      prFixResolution: null,
    });
    mockDedupe.findUnique.mockReset().mockResolvedValue(null);
    mockDedupe.update.mockReset().mockResolvedValue({});
    prFixResolveMock.mockReset().mockResolvedValue({
      matched: false,
      action: "none",
      itemId: null,
      reason: "no matching pr-fix queue item",
    });
    getLiveIssueLabelsMock.mockReset();
  });

  const bag = {
    worker: "courier",
    model: "gpt-5.5",
    reasoningEffort: "high",
    runtimeRevision: "abc123",
    cohortLabel: "exp-42",
  };

  it("(a) a legacy report without executionMetadata stores no executionMetadata on the AgentRun", async () => {
    const res = await postRequest({ taskType: "implement", outcome: "pr_opened" });

    expect(res.status).toBe(200);
    // Absent stays null in the column: the route only writes the key when a
    // non-empty validated bag was supplied.
    const call = mockAgentRun.create.mock.calls[0][0].data;
    expect(call.executionMetadata).toBeUndefined();
  });

  it("(b) a report with a valid bag stores it on the AgentRun row", async () => {
    const res = await postRequest({
      taskType: "implement",
      outcome: "pr_opened",
      executionMetadata: bag,
    });

    expect(res.status).toBe(200);
    const call = mockAgentRun.create.mock.calls[0][0].data;
    expect(call.executionMetadata).toEqual(bag);
  });

  it("(c) an identical keyed retry with the bag replays as a duplicate, no second AgentRun", async () => {
    const body = {
      taskType: "implement",
      outcome: "pr_opened",
      idempotencyKey: "em-key-1",
      executionMetadata: bag,
    };
    const first = await postRequest(body);
    expect(first.status).toBe(200);
    const payloadHash = mockDedupe.create.mock.calls[0][0].data.payloadHash;

    // The retry hits the committed claim from the first report: same hash
    // (the bag participates in the payload hash) → duplicate branch.
    mockDedupe.create.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
        code: "P2002",
        clientVersion: "test",
      }),
    );
    mockDedupe.findUnique.mockResolvedValueOnce({
      id: "claim-1",
      agentName: "test-agent",
      idempotencyKey: "em-key-1",
      payloadHash,
      agentRunId: "run-1",
      prFixResolution: null,
    });

    const retry = await postRequest(body);

    expect(retry.status).toBe(200);
    const retryBody = await retry.json();
    expect(retryBody.duplicate).toBe(true);
    expect(retryBody.agentRunId).toBe("run-1");
    expect(mockAgentRun.create).toHaveBeenCalledTimes(1);
  });

  it("(d) an empty object bag is rejected with 400", async () => {
    const res = await postRequest({
      taskType: "implement",
      outcome: "pr_opened",
      executionMetadata: {},
    });

    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/at least one/);
    expect(mockAgentRun.create).not.toHaveBeenCalled();
  });

  it("(e) an unknown key is rejected with 400", async () => {
    const res = await postRequest({
      taskType: "implement",
      outcome: "pr_opened",
      executionMetadata: { worker: "courier", prompt: "leak" },
    });

    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/prompt is not a recognized key/);
    expect(mockAgentRun.create).not.toHaveBeenCalled();
  });

  it("(f) oversized or newline-containing values are rejected with 400", async () => {
    const oversized = await postRequest({
      taskType: "implement",
      outcome: "pr_opened",
      executionMetadata: { worker: "x".repeat(129) },
    });
    expect(oversized.status).toBe(400);
    expect((await oversized.json()).error).toMatch(/at most 128/);

    const newline = await postRequest({
      taskType: "implement",
      outcome: "pr_opened",
      executionMetadata: { worker: "line1\nline2" },
    });
    expect(newline.status).toBe(400);

    expect(mockAgentRun.create).not.toHaveBeenCalled();
  });
});

describe("POST /api/agents/[agentName]/tasks/report — rate limit", () => {
  beforeEach(() => {
    delete process.env.DISPATCH_AUTH_MODE;
    resetAuthCaches();
    vi.clearAllMocks();
    resetRateLimits();
  });

  it("returns 429 after exceeding the rate limit (30 per 60s) without recording runs", async () => {
    for (let i = 0; i < 30; i++) {
      const res = await postRequest({ taskType: "implement", outcome: "pr_opened" });
      expect(res.status).toBe(200);
    }

    const res = await postRequest({ taskType: "implement", outcome: "pr_opened" });
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(await res.json()).toEqual({ error: "Rate limit exceeded" });
    // The rejected request recorded no AgentRun.
    expect(mockAgentRun.create).toHaveBeenCalledTimes(30);
  });

  it("keeps an independent window for a second credential (#1322)", async () => {
    // Primary requests carry the same x-agent-name the second credential is
    // bound to, so a limiter regressing to the self-reported actor (or a
    // shared bucket) collapses both credentials into one window and 429s here.
    const primary = () =>
      POST(
        authedRequest("http://localhost/api/agents/test-agent/tasks/report", {
          method: "POST",
          body: { taskType: "implement", outcome: "pr_opened" },
          headers: { "x-agent-name": "test-agent" },
        }),
        { params: Promise.resolve({ agentName: "test-agent" }) },
      );
    for (let i = 0; i < 30; i++) {
      const res = await primary();
      expect(res.status).toBe(200);
    }
    const throttled = await primary();
    expect(throttled.status).toBe(429);

    // A different credential reporting for the same agent name still succeeds:
    // the window is keyed on the credential-derived throttleKey, never a
    // shared or caller-supplied agent-name bucket.
    const res = await POST(
      authedRequest("http://localhost/api/agents/test-agent/tasks/report", {
        method: "POST",
        token: "bound-report-agent",
        body: { taskType: "implement", outcome: "pr_opened" },
      }),
      { params: Promise.resolve({ agentName: "test-agent" }) },
    );
    expect(res.status).toBe(200);
  });
});

describe("POST /api/agents/[agentName]/tasks/report — durable run→fix-round association (#1183 review)", () => {
  beforeEach(() => {
    delete process.env.DISPATCH_AUTH_MODE;
    resetAuthCaches();
    vi.clearAllMocks();
    resetRateLimits();
  });

  const queueRow = { id: "item-9", repo: "org/repo", pr: 10, generation: 3 };
  const fixReport = {
    taskType: "followup-pr",
    outcome: "pr_updated",
    repoFullName: "Org/Repo",
    pullRequestNumber: 10,
  };

  it("stamps the verified (item, generation) pair on the created AgentRun", async () => {
    prismaMock.prFixQueueItem.findUnique.mockResolvedValueOnce(queueRow);

    const res = await postRequest({ ...fixReport, prFixItem: { id: "item-9", generation: 2 } });
    expect(res.status).toBe(200);
    expect(prismaMock.prFixQueueItem.findUnique).toHaveBeenCalledWith({
      where: { id: "item-9" },
      select: { id: true, repo: true, pr: true, generation: true },
    });
    expect(mockAgentRun.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ prFixQueueItemId: "item-9", prFixGeneration: 2 }),
    });
  });

  it("stamps a superseded generation (the round really ran), fail-closed on a future one", async () => {
    prismaMock.prFixQueueItem.findUnique.mockResolvedValueOnce(queueRow);
    await postRequest({ ...fixReport, prFixItem: { id: "item-9", generation: 1 } });
    expect(mockAgentRun.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ prFixQueueItemId: "item-9", prFixGeneration: 1 }),
    });

    vi.clearAllMocks();
    prismaMock.prFixQueueItem.findUnique.mockResolvedValueOnce({ ...queueRow, generation: 1 });
    await postRequest({ ...fixReport, prFixItem: { id: "item-9", generation: 4 } });
    const data = mockAgentRun.create.mock.calls[0][0].data;
    expect(data).not.toHaveProperty("prFixQueueItemId");
    expect(data).not.toHaveProperty("prFixGeneration");
  });

  it("stamps nothing when the token does not match real queue state", async () => {
    // Item not found.
    prismaMock.prFixQueueItem.findUnique.mockResolvedValueOnce(null);
    await postRequest({ ...fixReport, prFixItem: { id: "ghost", generation: 1 } });
    expect(mockAgentRun.create.mock.calls[0][0].data).not.toHaveProperty("prFixQueueItemId");

    vi.clearAllMocks();
    // Repo/PR mismatch against the REPORT coordinates (folded compare).
    prismaMock.prFixQueueItem.findUnique.mockResolvedValueOnce({ ...queueRow, pr: 11 });
    await postRequest({ ...fixReport, prFixItem: { id: "item-9", generation: 1 } });
    expect(mockAgentRun.create.mock.calls[0][0].data).not.toHaveProperty("prFixQueueItemId");

    vi.clearAllMocks();
    prismaMock.prFixQueueItem.findUnique.mockResolvedValueOnce({ ...queueRow, repo: "other/repo" });
    await postRequest({ ...fixReport, prFixItem: { id: "item-9", generation: 1 } });
    expect(mockAgentRun.create.mock.calls[0][0].data).not.toHaveProperty("prFixQueueItemId");
  });

  it("stamps nothing for hand-offs or capacity exhaustion (the round was not implemented)", async () => {
    prismaMock.prFixQueueItem.findUnique.mockResolvedValue(queueRow);

    await postRequest({
      ...fixReport,
      outcome: "handed-off",
      prFixItem: { id: "item-9", generation: 2 },
    });
    expect(mockAgentRun.create.mock.calls[0][0].data).not.toHaveProperty("prFixQueueItemId");
    expect(prismaMock.prFixQueueItem.findUnique).not.toHaveBeenCalled();

    vi.clearAllMocks();
    mockAgentRun.create.mockResolvedValue({ id: "run-1" });
    prismaMock.prFixQueueItem.findUnique.mockResolvedValue(queueRow);
    await postRequest({
      ...fixReport,
      outcome: "capacity-exhausted",
      capacity: "provider/model",
      prFixItem: { id: "item-9", generation: 2, handoutToken: "hnd_deadbeef00" },
    });
    expect(mockAgentRun.create.mock.calls[0][0].data).not.toHaveProperty("prFixQueueItemId");
    expect(prismaMock.prFixQueueItem.findUnique).not.toHaveBeenCalled();
  });

  it("stamps nothing for issue work (implement) or reports without a token", async () => {
    prismaMock.prFixQueueItem.findUnique.mockResolvedValueOnce(queueRow);
    await postRequest({
      taskType: "implement",
      outcome: "pr_opened",
      repoFullName: "org/repo",
      issueNumber: 42,
      pullRequestNumber: 10,
    });
    expect(mockAgentRun.create.mock.calls[0][0].data).not.toHaveProperty("prFixQueueItemId");
    // The verification read runs only for followup-pr reports with a token.
    expect(prismaMock.prFixQueueItem.findUnique).not.toHaveBeenCalled();

    vi.clearAllMocks();
    prismaMock.prFixQueueItem.findUnique.mockResolvedValueOnce(queueRow);
    await postRequest(fixReport);
    expect(mockAgentRun.create.mock.calls[0][0].data).not.toHaveProperty("prFixQueueItemId");
    expect(prismaMock.prFixQueueItem.findUnique).not.toHaveBeenCalled();
  });
});

describe("POST /api/agents/[agentName]/tasks/report — terminal no-PR conclusion park (#1506)", () => {
  beforeEach(() => {
    delete process.env.DISPATCH_AUTH_MODE;
    resetAuthCaches();
    vi.clearAllMocks();
    resetRateLimits();
    // Re-establish the hoisted defaults a preceding describe's mockReset() may
    // have stripped, so the park path starts from a well-known state.
    mocks.repoFindUnique.mockResolvedValue(null);
    mocks.issueFindUnique.mockResolvedValue(null);
    mocks.noPrConclusionUpsert.mockResolvedValue({});
    prismaMock.issueLifecycleEvent.create.mockResolvedValue({ id: "evt-1" });
    prismaMock.prFixQueueItem.findUnique.mockResolvedValue(null);
    // The PR-fix resolver settles the queue item; the park gate reads the
    // report's attempt token, not this verdict. The default "no matching
    // pr-fix queue item" is the value a report without a token gets.
    // Re-established per test so a test that stages a settlement cannot leak
    // into the next one.
    prFixResolveMock.mockReset().mockResolvedValue({
      matched: false,
      action: "none",
      itemId: null,
      reason: "no matching pr-fix queue item",
    });
  });

  const issueRow = (over: Record<string, unknown> = {}) => ({
    id: "issue-42",
    title: "Fix login redirect",
    body: "Steps to reproduce: log in, then click settings",
    state: "open",
    ...over,
  });

  function p2002() {
    return new Prisma.PrismaClientKnownRequestError("P2002", {
      code: "P2002",
      meta: { target: ["agentName_idempotencyKey"] },
      clientVersion: "5.0.0",
    });
  }

  it("no_changes_needed on an implement report records the park with a title+body fingerprint", async () => {
    mocks.repoFindUnique.mockResolvedValue({ id: "repo-1" });
    mocks.issueFindUnique.mockResolvedValue(issueRow());

    const res = await postRequest({
      taskType: "implement",
      outcome: "no_changes_needed",
      repoFullName: "org/repo",
      issueNumber: 42,
      summary: "Already fixed in main",
    });
    expect(res.status).toBe(200);
    expect(mocks.noPrConclusionUpsert).toHaveBeenCalledTimes(1);
    const arg = mocks.noPrConclusionUpsert.mock.calls[0][0];
    expect(arg.where).toEqual({ issueId: "issue-42" });
    expect(arg.create).toEqual(
      expect.objectContaining({
        issueId: "issue-42",
        agentName: "test-agent",
        outcome: "no_changes_needed",
        summary: "Already fixed in main",
        contentFingerprint: expect.any(String),
      }),
    );
    // The park is also a first-class lifecycle event.
    expect(prismaMock.issueLifecycleEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          issueId: "issue-42",
          kind: "conclusion_parked",
          agentName: "test-agent",
        }),
      }),
    );
    // The park decision is echoed to the reporting worker (#1506 contract).
    const body = await res.json();
    expect(body.conclusionPark).toEqual({
      applied: true,
      outcome: "no_changes_needed",
      reason: "parked",
    });
  });

  it("already_addressed on an implement report records the park, carrying the evidence", async () => {
    mocks.repoFindUnique.mockResolvedValue({ id: "repo-1" });
    mocks.issueFindUnique.mockResolvedValue(issueRow());

    const res = await postRequest({
      taskType: "implement",
      outcome: "already_addressed",
      repoFullName: "org/repo",
      issueNumber: 42,
      evidence: "shipped in abc12345",
    });
    expect(res.status).toBe(200);
    expect(mocks.noPrConclusionUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { issueId: "issue-42" },
        create: expect.objectContaining({
          outcome: "already_addressed",
          evidence: "shipped in abc12345",
        }),
      }),
    );
  });

  it("followup-pr already_addressed does NOT record a park (issue-work terminal only)", async () => {
    mocks.repoFindUnique.mockResolvedValue({ id: "repo-1" });
    mocks.issueFindUnique.mockResolvedValue(issueRow());

    const res = await postRequest({
      taskType: "followup-pr",
      outcome: "already_addressed",
      repoFullName: "org/repo",
      pullRequestNumber: 5,
    });
    expect(res.status).toBe(200);
    expect(mocks.noPrConclusionUpsert).not.toHaveBeenCalled();
  });

  it("an implement report that carries a PR-fix attempt token does NOT record a park", async () => {
    // #1510 review (hard blocker): a report that carries a PR-fix attempt
    // token is PR-fix work. Parking the issue on top of that settlement would
    // withhold the issue while the PR-fix lane owns the PR, so the issue-work
    // conclusion is dropped with it.
    mocks.repoFindUnique.mockResolvedValue({ id: "repo-1" });
    mocks.issueFindUnique.mockResolvedValue(issueRow());
    prFixResolveMock.mockResolvedValue({
      matched: true,
      action: "fixed",
      itemId: 9,
      reason: "pr merge state verified",
    });

    const res = await postRequest({
      taskType: "implement",
      outcome: "no_changes_needed",
      repoFullName: "org/repo",
      issueNumber: 42,
      pullRequestNumber: 10,
      prFixItem: { id: "item-9", generation: 1 },
    });
    expect(res.status).toBe(200);
    // The PR-fix half still happens — only the issue park is withheld.
    expect(prFixResolveMock).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: "no_changes_needed",
        attempt: { itemId: "item-9", generation: 1, handoutToken: undefined },
      }),
    );
    expect(mocks.noPrConclusionUpsert).not.toHaveBeenCalled();
    expect(prismaMock.issueLifecycleEvent.create).not.toHaveBeenCalled();
    // The decision is still echoed, so the worker learns why nothing parked.
    const body = await res.json();
    expect(body.conclusionPark).toEqual({ applied: false, reason: "pr-fix-attempt" });
  });

  it("an ACCEPTED mixed implement+prFixItem no-PR outcome records NO park", async () => {
    // #1510 review (hard blocker): the report is accepted, but it presents a
    // PR-fix attempt token, so Dispatch reads it as PR-fix work and never
    // parks the issue. The exclusion keys on the token's presence, not on the
    // settlement's verdict, so the token settling nothing changes the reason
    // but not the decision.
    mocks.repoFindUnique.mockResolvedValue({ id: "repo-1" });
    mocks.issueFindUnique.mockResolvedValue(issueRow());
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const res = await postRequest({
      taskType: "implement",
      outcome: "no_changes_needed",
      repoFullName: "org/repo",
      issueNumber: 42,
      prFixItem: { id: "item-9", generation: 1 },
    });
    expect(res.status).toBe(200);
    expect(mocks.noPrConclusionUpsert).not.toHaveBeenCalled();
    expect(prismaMock.issueLifecycleEvent.create).not.toHaveBeenCalled();
    const body = await res.json();
    expect(body.conclusionPark).toEqual({ applied: false, reason: "pr-fix-attempt" });
    // The suppression is logged, so a worker that repeats it leaves a trace.
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("item-9"));
    warn.mockRestore();
  });

  it("an accepted mixed implement+prFixItem already_addressed outcome records NO park", async () => {
    // `already_addressed` is the other no-PR outcome that accepts a
    // prFixItem, so it carries the same exclusion as `no_changes_needed`.
    mocks.repoFindUnique.mockResolvedValue({ id: "repo-1" });
    mocks.issueFindUnique.mockResolvedValue(issueRow());

    const res = await postRequest({
      taskType: "implement",
      outcome: "already_addressed",
      repoFullName: "org/repo",
      issueNumber: 42,
      prFixItem: { id: "item-9", generation: 1 },
    });
    expect(res.status).toBe(200);
    expect(mocks.noPrConclusionUpsert).not.toHaveBeenCalled();
    expect(prismaMock.issueLifecycleEvent.create).not.toHaveBeenCalled();
    const body = await res.json();
    expect(body.conclusionPark).toEqual({ applied: false, reason: "pr-fix-attempt" });
  });

  it("an implement report with an explicitly null prFixItem records a park", async () => {
    // `prFixItem: null` is not a token — it must not read as PR-fix work.
    mocks.repoFindUnique.mockResolvedValue({ id: "repo-1" });
    mocks.issueFindUnique.mockResolvedValue(issueRow());

    const res = await postRequest({
      taskType: "implement",
      outcome: "no_changes_needed",
      repoFullName: "org/repo",
      issueNumber: 42,
      prFixItem: null,
    });
    expect(res.status).toBe(200);
    expect(mocks.noPrConclusionUpsert).toHaveBeenCalledTimes(1);
    const body = await res.json();
    expect(body.conclusionPark).toEqual({ applied: true, outcome: "no_changes_needed", reason: "parked" });
  });

  it("an unresolvable issue (no cached row) records no park", async () => {
    mocks.repoFindUnique.mockResolvedValue({ id: "repo-1" });
    mocks.issueFindUnique.mockResolvedValue(null);

    const res = await postRequest({
      taskType: "implement",
      outcome: "no_changes_needed",
      repoFullName: "org/repo",
      issueNumber: 999,
    });
    expect(res.status).toBe(200);
    expect(mocks.noPrConclusionUpsert).not.toHaveBeenCalled();
    const body = await res.json();
    expect(body.conclusionPark).toEqual({ applied: false, reason: "issue-not-tracked" });
  });

  it("a closed issue is not parked (skipped, not an error)", async () => {
    mocks.repoFindUnique.mockResolvedValue({ id: "repo-1" });
    mocks.issueFindUnique.mockResolvedValue(issueRow({ state: "closed" }));

    const res = await postRequest({
      taskType: "implement",
      outcome: "no_changes_needed",
      repoFullName: "org/repo",
      issueNumber: 42,
    });
    expect(res.status).toBe(200);
    expect(mocks.noPrConclusionUpsert).not.toHaveBeenCalled();
    const body = await res.json();
    expect(body.conclusionPark).toEqual({ applied: false, reason: "issue-not-open" });
  });

  it("a park-write failure does not fail the report", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.repoFindUnique.mockResolvedValue({ id: "repo-1" });
    mocks.issueFindUnique.mockResolvedValue(issueRow());
    mocks.noPrConclusionUpsert.mockRejectedValueOnce(new Error("db down"));

    const res = await postRequest({
      taskType: "implement",
      outcome: "no_changes_needed",
      repoFullName: "org/repo",
      issueNumber: 42,
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.conclusionPark).toEqual({ applied: false, reason: "park-write-failed" });
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it("already_done with a REFUSED close still parks — the defect case (close refused must stop re-offers)", async () => {
    closeResolveMock.mockResolvedValue({
      matched: true,
      action: "refused",
      reason: "close policy not satisfied",
      reasons: ["no merged PR"],
      repoFullName: "org/repo",
      issueNumber: 42,
      headSha: null,
      evidenceDigest: null,
      criteria: [],
    });
    mocks.repoFindUnique.mockResolvedValue({ id: "repo-1" });
    mocks.issueFindUnique.mockResolvedValue(issueRow());

    const res = await postRequest({
      taskType: "implement",
      outcome: "already_done",
      repoFullName: "org/repo",
      issueNumber: 42,
      idempotencyKey: "worker-run-1:already_done",
      close: {
        criteria: [
          {
            criterion: "Login redirects after password reset",
            path: "src/auth/login.ts",
            excerpt: 'return session.returnTo ?? "/";',
          },
        ],
      },
    });
    expect(res.status).toBe(200);
    expect(closeResolveMock).toHaveBeenCalled();
    expect(mocks.noPrConclusionUpsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { issueId: "issue-42" },
        create: expect.objectContaining({ outcome: "already_done" }),
      }),
    );
    const body = await res.json();
    expect(body.conclusionPark).toEqual({ applied: true, outcome: "already_done", reason: "parked" });
  });

  it("already_done with a SUCCESSFUL close does not park (the close is the harder stop)", async () => {
    closeResolveMock.mockResolvedValue({
      matched: true,
      action: "closed",
      reason: "issue closed after close policy was satisfied",
      reasons: [],
      repoFullName: "org/repo",
      issueNumber: 42,
      headSha: "abc123",
      evidenceDigest: "digest",
      criteria: [{ criterion: "Login redirects", path: "src/auth/login.ts" }],
    });
    mocks.repoFindUnique.mockResolvedValue({ id: "repo-1" });
    mocks.issueFindUnique.mockResolvedValue(issueRow());

    const res = await postRequest({
      taskType: "implement",
      outcome: "already_done",
      repoFullName: "org/repo",
      issueNumber: 42,
      idempotencyKey: "worker-run-1:closed",
      close: {
        criteria: [
          {
            criterion: "Login redirects after password reset",
            path: "src/auth/login.ts",
            excerpt: 'return session.returnTo ?? "/";',
          },
        ],
      },
    });
    expect(res.status).toBe(200);
    expect(mocks.noPrConclusionUpsert).not.toHaveBeenCalled();
    const body = await res.json();
    expect(body.conclusionPark).toEqual({ applied: false, reason: "issue-closed" });
  });

  it("a retried report with the same idempotency key does not re-park", async () => {
    const body = {
      taskType: "implement",
      outcome: "no_changes_needed",
      repoFullName: "org/repo",
      issueNumber: 42,
      idempotencyKey: "k:park",
    };
    mocks.repoFindUnique.mockResolvedValue({ id: "repo-1" });
    mocks.issueFindUnique.mockResolvedValue(issueRow());

    const first = await postRequest(body);
    expect(first.status).toBe(200);
    expect(mocks.noPrConclusionUpsert).toHaveBeenCalledTimes(1);

    // Same idempotency key, same payload → the claim P2002s and resolves to the
    // existing run; the original report owns the park, so the retry must not
    // record a second one.
    const payloadHash = mockDedupe.create.mock.calls[0][0].data.payloadHash;
    mockDedupe.create.mockRejectedValueOnce(p2002());
    mockDedupe.findUnique.mockResolvedValueOnce({
      id: "claim-1",
      agentName: "test-agent",
      idempotencyKey: body.idempotencyKey,
      payloadHash,
      agentRunId: "run-1",
      prFixResolution: null,
      closeResolution: null,
    });

const retry = await postRequest(body);
expect(retry.status).toBe(200);
const retryBody = await retry.json();
expect(retryBody.duplicate).toBe(true);
expect(retryBody.conclusionPark).toEqual({
applied: false,
reason: "duplicate report; the conclusion park was not re-run",
});
expect(mocks.noPrConclusionUpsert).toHaveBeenCalledTimes(1);
});

  it("a no-PR report without an issue reference does not park", async () => {
    const res = await postRequest({
      taskType: "implement",
      outcome: "no_changes_needed",
      issueNumber: 42,
    });
    expect(res.status).toBe(200);
    expect(mocks.noPrConclusionUpsert).not.toHaveBeenCalled();
  });
});

describe("POST /api/agents/[agentName]/tasks/report — park worker ownership (#1510 review)", () => {
  beforeEach(() => {
    delete process.env.DISPATCH_AUTH_MODE;
    resetAuthCaches();
    vi.clearAllMocks();
    resetRateLimits();
    mocks.repoFindUnique.mockResolvedValue({ id: "repo-1" });
    mocks.issueFindUnique.mockResolvedValue(issueRow());
    mocks.noPrConclusionUpsert.mockResolvedValue({});
    prismaMock.issueLifecycleEvent.create.mockResolvedValue({ id: "evt-1" });
    prismaMock.prFixQueueItem.findUnique.mockResolvedValue(null);
    // Full reset, not clearAllMocks: an earlier gate block in this file
    // installs a persistent `mockResolvedValue` on the live-label mock, and a
    // stale `agent/alpha` implementation would silently let a future test
    // that forgets its own stub park.
    getLiveIssueLabelsMock.mockReset();
  });

  const issueRow = (over: Record<string, unknown> = {}) => ({
    id: "issue-42",
    title: "Fix login redirect",
    body: "Steps to reproduce: log in, then click settings",
    state: "open",
    ...over,
  });

  // `bound-report-agent` is bound to `test-agent` in the dispatch-env mock;
  // `postRequest` defaults to the maintainer token, so worker-tier park tests
  // build their request with this token explicitly.
  function workerPostRequest(body: unknown) {
    return POST(
      authedRequest("http://localhost/api/agents/test-agent/tasks/report", {
        method: "POST",
        token: "bound-report-agent",
        body,
      }),
      { params: Promise.resolve({ agentName: "test-agent" }) },
    );
  }

  const parkBody = {
    taskType: "implement",
    outcome: "no_changes_needed",
    repoFullName: "org/repo",
    issueNumber: 42,
    summary: "Already fixed in main",
  };

  it("a worker report for an issue NOT live-assigned to it does not record a park", async () => {
    // #1510 review round 2: the park withholds queue pickup, so a bound
    // worker may only park an issue it actually owns. Live GitHub labels are
    // authoritative — the cache can lag a claim made on the forge (#1037).
    getLiveIssueLabelsMock.mockResolvedValueOnce(["status/ready", "priority/p1"]);

    const res = await workerPostRequest(parkBody);
    expect(res.status).toBe(200);
    expect(getLiveIssueLabelsMock).toHaveBeenCalledWith("org/repo", 42);
    expect(mocks.noPrConclusionUpsert).not.toHaveBeenCalled();
    expect(prismaMock.issueLifecycleEvent.create).not.toHaveBeenCalled();
    // The report still lands — the park is a best-effort side effect and the
    // report must never fail over it; the worker learns why nothing parked.
    const body = await res.json();
    expect(body.report.outcome).toBe("no_changes_needed");
    expect(body.conclusionPark).toEqual({ applied: false, reason: "not-assigned" });
  });

  it("a worker report for its live-assigned issue records the park", async () => {
    getLiveIssueLabelsMock.mockResolvedValueOnce(["agent/test-agent", "status/ready"]);

    const res = await workerPostRequest(parkBody);
    expect(res.status).toBe(200);
    expect(mocks.noPrConclusionUpsert).toHaveBeenCalledTimes(1);
    const body = await res.json();
    expect(body.conclusionPark).toEqual({
      applied: true,
      outcome: "no_changes_needed",
      reason: "parked",
    });
  });

  it("another agent's live assignment does not let a worker park the issue", async () => {
    getLiveIssueLabelsMock.mockResolvedValueOnce(["agent/bravo", "status/ready"]);

    const res = await workerPostRequest(parkBody);
    expect(res.status).toBe(200);
    expect(mocks.noPrConclusionUpsert).not.toHaveBeenCalled();
    const body = await res.json();
    expect(body.conclusionPark).toEqual({ applied: false, reason: "not-assigned" });
  });

  it("an unreadable live assignment withholds the park but the report still lands", async () => {
    // Fail-closed on the park (never withhold without proof of ownership),
    // fail-open on the report (a 5xx retry would land in the duplicate
    // branch and never re-park, so the report must not fail over the park).
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    getLiveIssueLabelsMock.mockRejectedValueOnce(new Error("github down"));

    const res = await workerPostRequest(parkBody);
    expect(res.status).toBe(200);
    expect(mocks.noPrConclusionUpsert).not.toHaveBeenCalled();
    const body = await res.json();
    expect(body.conclusionPark).toEqual({ applied: false, reason: "assignment-unverified" });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("assignment-unverified"));
    warn.mockRestore();
  });

  it("a closed issue skips the open check before the ownership gate is consulted", async () => {
    // Ordering pin: the tracked/open short-circuits come first, so a report
    // for a closed issue answers "issue-not-open" without a live-label
    // round-trip — the ownership gate is only reached for an open issue.
    mocks.issueFindUnique.mockResolvedValue(issueRow({ state: "closed" }));

    const res = await workerPostRequest(parkBody);
    expect(res.status).toBe(200);
    expect(getLiveIssueLabelsMock).not.toHaveBeenCalled();
    const body = await res.json();
    expect(body.conclusionPark).toEqual({ applied: false, reason: "issue-not-open" });
  });

  it("a maintainer report parks without any live assignment", async () => {
    // Maintainer-tier callers bypass the ownership gate — operators may
    // conclude any issue (same split as the already_done close gate).
    // getLiveIssueLabels must never be consulted for the maintainer tier.
    const res = await postRequest({ ...parkBody });
    expect(res.status).toBe(200);
    expect(getLiveIssueLabelsMock).not.toHaveBeenCalled();
    expect(mocks.noPrConclusionUpsert).toHaveBeenCalledTimes(1);
    const body = await res.json();
    expect(body.conclusionPark).toEqual({
      applied: true,
      outcome: "no_changes_needed",
      reason: "parked",
    });
  });
});

describe("POST /api/agents/[agentName]/tasks/report — repeated blocked-settlement park (#1562)", () => {
  // Re-establish the hoisted defaults a preceding describe's mockReset() may
  // have stripped, so the park path starts from well-known state.
  beforeEach(() => {
    delete process.env.DISPATCH_AUTH_MODE;
    resetAuthCaches();
    vi.clearAllMocks();
    resetRateLimits();
    mocks.repoFindUnique.mockResolvedValue({ id: "repo-1" });
    mocks.issueFindUnique.mockResolvedValue(issueRow());
    prismaMock.issueLifecycleEvent.create.mockResolvedValue({ id: "evt-1" });
    prFixResolveMock.mockReset().mockResolvedValue({
      matched: false,
      action: "none",
      itemId: null,
      reason: "no matching pr-fix queue item",
    });
    // The blocked-external mocks carry per-test implementations (stateful
    // stores, rejection cases); reset them so nothing leaks between tests.
    mocks.blockedParkFindUnique.mockReset().mockResolvedValue(null);
    mocks.blockedParkUpsert.mockReset().mockResolvedValue({ consecutiveCount: 1 });
    mocks.blockedParkDelete.mockReset().mockResolvedValue({});
    // Sane live-label default for the worker-tier tests; tests that need a
    // different assignment override it with mockResolvedValueOnce.
    getLiveIssueLabelsMock.mockReset().mockResolvedValue(["agent/test-agent", "status/ready"]);
  });

  const issueRow = (over: Record<string, unknown> = {}) => ({
    id: "issue-42",
    title: "Fix login redirect",
    body: "Steps to reproduce: log in, then click settings",
    state: "open",
    ...over,
  });

  function workerPostRequest(body: unknown) {
    return POST(
      authedRequest("http://localhost/api/agents/test-agent/tasks/report", {
        method: "POST",
        token: "bound-report-agent",
        body,
      }),
      { params: Promise.resolve({ agentName: "test-agent" }) },
    );
  }

  const blockedBody = {
    taskType: "implement",
    outcome: "blocked",
    repoFullName: "org/repo",
    issueNumber: 42,
    summary: "harness missing on main",
  };

  it("the first blocked settlement counts without parking (first attempt unchanged)", async () => {
    const res = await postRequest(blockedBody);
    expect(res.status).toBe(200);
    expect(mocks.blockedParkFindUnique).toHaveBeenCalledWith({ where: { issueId: "issue-42" } });
    expect(mocks.blockedParkUpsert).toHaveBeenCalledTimes(1);
    const arg = mocks.blockedParkUpsert.mock.calls[0][0];
    expect(arg.where).toEqual({ issueId: "issue-42" });
    expect(arg.create).toEqual(
      expect.objectContaining({
        issueId: "issue-42",
        agentName: "test-agent",
        outcome: "blocked",
        descriptor: expect.stringMatching(/^blocked:[0-9a-f]{16}$/),
        consecutiveCount: 1,
        contentFingerprint: expect.any(String),
      }),
    );
    // No park event on the first settlement (the route also records the
    // generic attempt_failed lifecycle event for a blocked outcome, so the
    // assertion filters by kind).
    const parkEvents = prismaMock.issueLifecycleEvent.create.mock.calls
      .map((c: any[]) => c[0].data)
      .filter((d: any) => d.kind === "blocked_external_parked");
    expect(parkEvents).toHaveLength(0);
    const body = await res.json();
    expect(body.blockedExternalPark).toEqual({ recorded: true, count: 1, threshold: 3, live: false, reason: "counted" });
  });

  it("three consecutive same-descriptor settlements park once, on the crossing write", async () => {
    // A faithful in-memory prisma table: upsert applies `create` only when
    // the row is absent and `update` only when it exists, with atomic
    // increments. The counting business logic runs for real in the module.
    let stored: Record<string, unknown> | null = null;
    mocks.blockedParkFindUnique.mockImplementation(async () => stored);
    mocks.blockedParkUpsert.mockImplementation(async ({ where, create, update }: any) => {
      if (!stored) {
        stored = { id: "blocked-1", issueId: where.issueId, ...create };
      } else {
        const next = { ...stored } as Record<string, unknown>;
        for (const [k, v] of Object.entries(update as Record<string, unknown>)) {
          if (v !== null && typeof v === "object" && "increment" in (v as Record<string, unknown>)) {
            next[k] = ((next[k] as number) ?? 0) + (v as { increment: number }).increment;
          } else {
            next[k] = v;
          }
        }
        stored = next;
      }
      return { ...stored };
    });

    const first = await postRequest(blockedBody);
    expect((await first.json()).blockedExternalPark).toMatchObject({ count: 1, live: false, reason: "counted" });

    const second = await postRequest(blockedBody);
    expect((await second.json()).blockedExternalPark).toMatchObject({ count: 2, live: false, reason: "counted" });

    const third = await postRequest(blockedBody);
    const body = await third.json();
    expect(body.blockedExternalPark).toMatchObject({ count: 3, threshold: 3, live: true, reason: "parked" });
    // Exactly one crossing event, on the third write.
    const parkEvents = prismaMock.issueLifecycleEvent.create.mock.calls
      .map((c: any[]) => c[0].data)
      .filter((d: any) => d.kind === "blocked_external_parked");
    expect(parkEvents).toHaveLength(1);
    expect(parkEvents[0]).toMatchObject({ issueId: "issue-42", agentName: "test-agent" });
    expect(parkEvents[0].metadata).toMatchObject({ outcome: "blocked", count: 3, threshold: 3 });

    // The fourth settlement counts silently — no second event.
    await postRequest(blockedBody);
    expect(
      prismaMock.issueLifecycleEvent.create.mock.calls.filter((c: any[]) => c[0].data.kind === "blocked_external_parked"),
    ).toHaveLength(1);
  });

  it("a differently-worded blocker resets the count (a changed prerequisite is fresh)", async () => {
    let stored: Record<string, unknown> | null = null;
    mocks.blockedParkFindUnique.mockImplementation(async () => stored);
    mocks.blockedParkUpsert.mockImplementation(async ({ where, create, update }: any) => {
      if (!stored) stored = { id: "blocked-1", issueId: where.issueId, ...create };
      else {
        const next = { ...stored } as Record<string, unknown>;
        for (const [k, v] of Object.entries(update as Record<string, unknown>)) {
          if (v !== null && typeof v === "object" && "increment" in (v as Record<string, unknown>)) {
            next[k] = ((next[k] as number) ?? 0) + (v as { increment: number }).increment;
          } else next[k] = v;
        }
        stored = next;
      }
      return { ...stored };
    });

    await postRequest(blockedBody);
    await postRequest(blockedBody);
    const res = await postRequest({ ...blockedBody, summary: "a different blocker now" });
    const body = await res.json();
    expect(body.blockedExternalPark).toMatchObject({ count: 1, live: false, reason: "counted" });
  });

  it("an issue content edit between settlements resets the count (#1562 review B1)", async () => {
    let stored: Record<string, unknown> | null = null;
    mocks.blockedParkFindUnique.mockImplementation(async () => stored);
    mocks.blockedParkUpsert.mockImplementation(async ({ where, create, update }: any) => {
      if (!stored) stored = { id: "blocked-1", issueId: where.issueId, ...create };
      else {
        const next = { ...stored } as Record<string, unknown>;
        for (const [k, v] of Object.entries(update as Record<string, unknown>)) {
          if (v !== null && typeof v === "object" && "increment" in (v as Record<string, unknown>)) {
            next[k] = ((next[k] as number) ?? 0) + (v as { increment: number }).increment;
          } else next[k] = v;
        }
        stored = next;
      }
      return { ...stored };
    });

    await postRequest(blockedBody);
    await postRequest(blockedBody);
    // A human edits the issue body; the next same-text settlement restarts.
    mocks.issueFindUnique.mockResolvedValue(issueRow({ body: "edited body" }));
    const res = await postRequest(blockedBody);
    const body = await res.json();
    expect(body.blockedExternalPark).toMatchObject({ count: 1, live: false, reason: "counted" });
  });

  it("an idempotent duplicate replay neither counts nor clears", async () => {
    let stored: Record<string, unknown> | null = null;
    mocks.blockedParkFindUnique.mockImplementation(async () => stored);
    mocks.blockedParkUpsert.mockImplementation(async ({ where, create }: any) => {
      if (!stored) stored = { id: "blocked-1", issueId: where.issueId, ...create };
      return { ...stored };
    });

    // Idempotent-reporting harness (#1044): the first claim stores its
    // payload hash; the retry collides on the unique index and replays.
    let storedHash: string | null = null;
    mockDedupe.create.mockImplementationOnce(async (args: any) => {
      storedHash = args.data.payloadHash;
      return { id: "claim-1", agentRunId: null };
    });
    await postRequest({ ...blockedBody, idempotencyKey: "run-1" });
    expect(stored).not.toBeNull();
    const storedAfterFirst: Record<string, unknown> = { ...(stored as unknown as Record<string, unknown>) };

    mockDedupe.create.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError("P2002", {
        code: "P2002",
        meta: { target: ["agentName_idempotencyKey"] },
        clientVersion: "5.0.0",
      }),
    );
    mockDedupe.findUnique.mockResolvedValueOnce({
      agentName: "test-agent",
      idempotencyKey: "run-1",
      payloadHash: storedHash,
      agentRunId: "run-1",
      prFixResolution: null,
      closeResolution: null,
    });
    const retry = await postRequest({ ...blockedBody, idempotencyKey: "run-1" });
    const body = await retry.json();
    expect(body.duplicate).toBe(true);
    // The stored row is untouched by the replay.
    expect(stored).toEqual(storedAfterFirst);
    expect(body.blockedExternalPark).toBeUndefined();
  });

  it("a token-bearing blocked report is PR-fix work and does not count", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const res = await postRequest({
      ...blockedBody,
      prFixItem: { id: "item-9", generation: 1 },
    });
    expect(res.status).toBe(200);
    expect(mocks.blockedParkFindUnique).not.toHaveBeenCalled();
    expect(mocks.blockedParkUpsert).not.toHaveBeenCalled();
    const body = await res.json();
    expect(body.blockedExternalPark).toEqual({ reason: "pr-fix-attempt" });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("item-9"));
    warn.mockRestore();
  });

  it("a worker report for an issue NOT live-assigned to it does not count", async () => {
    getLiveIssueLabelsMock.mockResolvedValueOnce(["status/ready", "priority/p1"]);

    const res = await workerPostRequest(blockedBody);
    expect(res.status).toBe(200);
    expect(getLiveIssueLabelsMock).toHaveBeenCalledWith("org/repo", 42);
    expect(mocks.blockedParkFindUnique).not.toHaveBeenCalled();
    expect(mocks.blockedParkUpsert).not.toHaveBeenCalled();
    const body = await res.json();
    expect(body.blockedExternalPark).toEqual({ reason: "not-assigned" });
  });

  it("a worker report for its live-assigned issue counts", async () => {
    getLiveIssueLabelsMock.mockResolvedValueOnce(["agent/test-agent", "status/ready"]);

    const res = await workerPostRequest(blockedBody);
    expect(res.status).toBe(200);
    expect(mocks.blockedParkUpsert).toHaveBeenCalledTimes(1);
    const body = await res.json();
    expect(body.blockedExternalPark).toMatchObject({ recorded: true, count: 1, live: false });
  });

  it("a maintainer report counts without any live assignment", async () => {
    const res = await postRequest(blockedBody);
    expect(res.status).toBe(200);
    expect(getLiveIssueLabelsMock).not.toHaveBeenCalled();
    expect(mocks.blockedParkUpsert).toHaveBeenCalledTimes(1);
  });

  it("a closed issue is not counted (skipped, not an error)", async () => {
    mocks.issueFindUnique.mockResolvedValue(issueRow({ state: "closed" }));

    const res = await postRequest(blockedBody);
    expect(res.status).toBe(200);
    expect(mocks.blockedParkFindUnique).not.toHaveBeenCalled();
    expect(mocks.blockedParkUpsert).not.toHaveBeenCalled();
    const body = await res.json();
    expect(body.blockedExternalPark).toEqual({ reason: "issue-not-open" });
  });

  it("a record-write failure does not fail the report", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.blockedParkUpsert.mockRejectedValueOnce(new Error("db down"));

    const res = await postRequest(blockedBody);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.blockedExternalPark).toEqual({ reason: "record-write-failed" });
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("blocked-external"));
    warnSpy.mockRestore();
  });

  it("a fresh-work outcome clears a stored count and echoes the clearance", async () => {
    mocks.blockedParkFindUnique.mockResolvedValue({
      id: "blocked-1",
      issueId: "issue-42",
      agentName: "test-agent",
      outcome: "blocked",
      descriptor: "blocked:abc",
      consecutiveCount: 3,
      summary: null,
      contentFingerprint: "stale",
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const res = await postRequest({
      taskType: "implement",
      outcome: "pr_opened",
      repoFullName: "org/repo",
      issueNumber: 42,
      pullRequestNumber: 7,
    });
    expect(res.status).toBe(200);
    expect(mocks.blockedParkDelete).toHaveBeenCalledWith({ where: { issueId: "issue-42" } });
    const clearEvents = prismaMock.issueLifecycleEvent.create.mock.calls
      .map((c: any[]) => c[0].data)
      .filter((d: any) => d.kind === "blocked_external_cleared");
    expect(clearEvents).toHaveLength(1);
    const body = await res.json();
    expect(body.blockedExternalPark).toEqual({ cleared: true, reason: "fresh-outcome" });
  });

  it("a failed outcome clears nothing (it says nothing about the prerequisite)", async () => {
    mocks.blockedParkFindUnique.mockResolvedValue({
      id: "blocked-1",
      issueId: "issue-42",
      agentName: "test-agent",
      outcome: "blocked",
      descriptor: "blocked:abc",
      consecutiveCount: 2,
      summary: null,
      contentFingerprint: "stale",
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const res = await postRequest({
      taskType: "implement",
      outcome: "failed",
      repoFullName: "org/repo",
      issueNumber: 42,
      error: "build broke",
    });
    expect(res.status).toBe(200);
    expect(mocks.blockedParkDelete).not.toHaveBeenCalled();
    const body = await res.json();
    expect(body.blockedExternalPark).toBeUndefined();
  });

  it("a token-bearing fresh-work report clears nothing (PR-fix work owns its own lane)", async () => {
    mocks.blockedParkFindUnique.mockResolvedValue({
      id: "blocked-1",
      issueId: "issue-42",
      agentName: "test-agent",
      outcome: "blocked",
      descriptor: "blocked:abc",
      consecutiveCount: 3,
      summary: null,
      contentFingerprint: "stale",
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const res = await postRequest({
      taskType: "implement",
      outcome: "pr_opened",
      repoFullName: "org/repo",
      issueNumber: 42,
      pullRequestNumber: 7,
      prFixItem: { id: "item-9", generation: 1 },
    });
    expect(res.status).toBe(200);
    expect(mocks.blockedParkDelete).not.toHaveBeenCalled();
  });

  it("a worker fresh-work report on an issue NOT live-assigned to it clears nothing", async () => {
    getLiveIssueLabelsMock.mockResolvedValueOnce(["agent/bravo", "status/ready"]);

    const res = await workerPostRequest({
      taskType: "implement",
      outcome: "pr_opened",
      repoFullName: "org/repo",
      issueNumber: 42,
      pullRequestNumber: 7,
    });
    expect(res.status).toBe(200);
    expect(getLiveIssueLabelsMock).toHaveBeenCalledWith("org/repo", 42);
    expect(mocks.blockedParkDelete).not.toHaveBeenCalled();
  });

  it("an already_done worker report makes only ONE live-label call (the close path's gate)", async () => {
    // The already_done close path (#1143) verifies the live assignment; the
    // blocked-external clear must not repeat that round-trip.
    getLiveIssueLabelsMock.mockResolvedValueOnce(["agent/test-agent", "status/ready"]);

    const res = await workerPostRequest({
      taskType: "implement",
      outcome: "already_done",
      repoFullName: "org/repo",
      issueNumber: 42,
      idempotencyKey: "close-1",
      evidence: "shipped",
      close: { criteria: [{ criterion: "harness documented", path: "docs/run.md", excerpt: "run the harness locally" }] },
    });
    expect(res.status).toBe(200);
    expect(getLiveIssueLabelsMock).toHaveBeenCalledTimes(1);
    // The stored row (if any) was still cleared, without a second gate call.
    expect(mocks.blockedParkDelete).not.toHaveBeenCalled(); // no row stored in this test
  });

  it("fresh work on a closed issue clears the park WITHOUT a live-label call", async () => {
    // A successful already_done close lands before the park block, so the
    // tracked issue is already closed here. The clear is fail-open
    // housekeeping (the row withholds nothing while closed) and must not
    // resurrect on a reopen — the open-check protects the gate call, not
    // the clear itself.
    mocks.blockedParkFindUnique.mockResolvedValue({
      id: "blocked-1",
      issueId: "issue-42",
      agentName: "test-agent",
      outcome: "blocked",
      descriptor: "blocked:abc",
      consecutiveCount: 3,
      summary: null,
      contentFingerprint: "stale",
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    mocks.issueFindUnique.mockResolvedValue(issueRow({ state: "closed" }));

    const res = await workerPostRequest({
      taskType: "implement",
      outcome: "already_done",
      repoFullName: "org/repo",
      issueNumber: 42,
      idempotencyKey: "close-2",
      evidence: "shipped",
      close: { criteria: [{ criterion: "harness documented", path: "docs/run.md", excerpt: "run the harness locally" }] },
    });
    expect(res.status).toBe(200);
    expect(getLiveIssueLabelsMock).toHaveBeenCalledTimes(1); // close path only
    expect(mocks.blockedParkDelete).toHaveBeenCalledWith({ where: { issueId: "issue-42" } });
    const body = await res.json();
    expect(body.blockedExternalPark).toEqual({ cleared: true, reason: "fresh-outcome" });
  });
});

describe("POST /api/agents/[agentName]/tasks/report — the escalated outcome (#1917)", () => {
  const originalTargets = process.env.DISPATCH_ESCALATION_TARGETS;

  const issueRow = (over: Record<string, unknown> = {}) => ({
    id: "issue-42",
    title: "Fix login redirect",
    body: "Steps to reproduce: log in, then click settings",
    state: "open",
    ...over,
  });

  const escalatedBody = (over: Record<string, unknown> = {}) => ({
    taskType: "implement",
    outcome: "escalated",
    repoFullName: "org/repo",
    issueNumber: 42,
    summary: "hit an unresolved design question",
    escalation: {
      target: "design-review-lane",
      decisionNeeded: "Which schema owns the retry budget?",
      alternativesConsidered: ["Retry per call", "Retry per batch"],
    },
    ...over,
  });

  beforeEach(() => {
    delete process.env.DISPATCH_AUTH_MODE;
    resetAuthCaches();
    vi.clearAllMocks();
    resetRateLimits();

    mocks.repoFindUnique.mockReset().mockResolvedValue({ id: "repo-1" });
    mocks.issueFindUnique.mockReset().mockResolvedValue(issueRow());
    mockAgentRun.create
      .mockReset()
      .mockResolvedValue({
        id: "run-1",
        agentName: "test-agent",
        runType: "implement",
        status: "escalated",
        startedAt: new Date(),
        finishedAt: new Date(),
        summary: null,
        errorMessage: null,
        touchedIssueUrls: [],
      });
    prismaMock.issue.update.mockReset().mockResolvedValue({});
    prismaMock.issueLane.create.mockReset().mockResolvedValue({});
    prismaMock.issueLifecycleEvent.create.mockReset().mockResolvedValue({ id: "evt-1" });
    getLiveIssueLabelsMock.mockReset().mockResolvedValue(["agent/test-agent", "status/in-progress"]);
    addIssueLabelMock.mockReset().mockResolvedValue(undefined);
    removeIssueLabelMock.mockReset().mockResolvedValue(undefined);
    releaseLeaseMock.mockReset().mockResolvedValue(1);
    releaseAgentWorkMock.mockReset().mockResolvedValue(1);
    prFixResolveMock.mockReset().mockResolvedValue({
      matched: false,
      action: "none",
      itemId: null,
      reason: "escalated outcome: the lane transfer does not settle the queue item",
    });

    process.env.DISPATCH_ESCALATION_TARGETS = JSON.stringify([
      { target: "design-review-lane", lane: "frontier", identity: "beta" },
    ]);
  });

  afterEach(() => {
    if (originalTargets === undefined) delete process.env.DISPATCH_ESCALATION_TARGETS;
    else process.env.DISPATCH_ESCALATION_TARGETS = originalTargets;
  });

  it("applies the escalation transfer and reports it", async () => {
    const res = await postRequest(escalatedBody());

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.report.outcome).toBe("escalated");
    expect(body.escalationTransfer).toEqual({
      applied: true,
      lane: "frontier",
      identity: "beta",
      outgoingAgent: "test-agent",
      resumed: false,
    });

    // The claimant moves to the escalation identity.
    expect(removeIssueLabelMock).toHaveBeenCalledWith("org/repo", 42, "agent/test-agent");
    expect(addIssueLabelMock).toHaveBeenCalledWith("org/repo", 42, "agent/beta");
    expect(prismaMock.issue.update).toHaveBeenCalledWith({
      where: { id: "issue-42" },
      data: {
        labels: ["status/in-progress", "agent/beta"],
        currentLane: "frontier",
        lastSyncedAt: expect.any(Date),
      },
    });
    expect(prismaMock.issueLane.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ issueId: "issue-42", lane: "frontier" }),
    });
    // The outgoing claimant's local claim records are released — fenced to the
    // claim the row recorded. This fixture carries no live claim, so the fence
    // is empty and the release names nothing.
    expect(releaseLeaseMock).toHaveBeenCalledWith("test-agent", "issue-42", null, null);
    expect(releaseAgentWorkMock).toHaveBeenCalledWith("test-agent", "issue-42", []);

    // The durable record of the escalation.
    const escalationEvent = prismaMock.issueLifecycleEvent.create.mock.calls
      .map((c: any[]) => c[0].data)
      .find((d: any) => d.kind === "escalated");
    expect(escalationEvent).toBeDefined();
    expect(escalationEvent.metadata).toEqual({
      target: "design-review-lane",
      decisionNeeded: "Which schema owns the retry budget?",
      alternativesConsidered: ["Retry per call", "Retry per batch"],
      lane: "frontier",
      identity: "beta",
      outgoingAgent: "test-agent",
    });
  });

  it("stores the transfer completion on the dedupe row with the idempotency key (#1918 review)", async () => {
    const res = await postRequest(escalatedBody({ idempotencyKey: "esc-1" }));
    expect((await res.json()).escalationTransfer.applied).toBe(true);

    // The completion lives with the dedupe claim, so it outlives the capped
    // per-report receipts on the hand-off row.
    const stored = mockDedupe.update.mock.calls
      .map((c: any[]) => c[0])
      .find((arg: any) => arg.data.escalationTransfer !== undefined);
    expect(stored).toBeDefined();
    expect(stored.where).toEqual({
      agentName_idempotencyKey: { agentName: "test-agent", idempotencyKey: "esc-1" },
    });
    expect(stored.data.escalationTransfer).toMatchObject({
      applied: true,
      lane: "frontier",
      identity: "beta",
      outgoingAgent: "test-agent",
    });
  });

  it("replays the stored completion on a duplicate without touching the hand-off row (#1918 review)", async () => {
    const first = await postRequest(escalatedBody({ idempotencyKey: "esc-2" }));
    expect((await first.json()).escalationTransfer.applied).toBe(true);
    const payloadHash = mockDedupe.create.mock.calls[0][0].data.payloadHash;

    mockDedupe.create.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError("unique", { code: "P2002", clientVersion: "test" }),
    );
    mockDedupe.findUnique.mockResolvedValueOnce({
      id: "claim-2",
      agentName: "test-agent",
      idempotencyKey: "esc-2",
      payloadHash,
      agentRunId: "run-1",
      prFixResolution: null,
      // The receipt may have been trimmed or the row replaced: the stored
      // completion is the durable answer for this key.
      escalationTransfer: {
        applied: true,
        lane: "frontier",
        identity: "beta",
        outgoingAgent: "test-agent",
        resumed: false,
      },
    } as never);
    prismaMock.escalationHandoff.findUnique.mockClear();
    prismaMock.escalationHandoff.upsert.mockClear();
    getLiveIssueLabelsMock.mockClear();

    const res = await postRequest(escalatedBody({ idempotencyKey: "esc-2" }));
    const body = await res.json();

    expect(body.duplicate).toBe(true);
    expect(body.escalationTransfer).toEqual({
      applied: true,
      lane: "frontier",
      identity: "beta",
      outgoingAgent: "test-agent",
      resumed: true,
    });
    // The transfer never re-executes: no row read, no row write, no label read.
    expect(prismaMock.escalationHandoff.findUnique).not.toHaveBeenCalled();
    expect(prismaMock.escalationHandoff.upsert).not.toHaveBeenCalled();
    expect(getLiveIssueLabelsMock).not.toHaveBeenCalled();
  });

  it("refuses an unconfigured target before any write", async () => {
    const res = await postRequest(
      escalatedBody({
        escalation: { target: "no-such-target", decisionNeeded: "Which schema owns the retry budget?" },
      }),
    );

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain("no-such-target");
    expect(mockAgentRun.create).not.toHaveBeenCalled();
    expect(prismaMock.issue.update).not.toHaveBeenCalled();
    expect(addIssueLabelMock).not.toHaveBeenCalled();
  });

  it("refuses a malformed brief before any write", async () => {
    const res = await postRequest(escalatedBody({ escalation: { target: "design-review-lane" } }));

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain("decisionNeeded");
    expect(mockAgentRun.create).not.toHaveBeenCalled();
    expect(addIssueLabelMock).not.toHaveBeenCalled();
  });

  it("refuses an escalated report without issue coordinates", async () => {
    const res = await postRequest({
      taskType: "implement",
      outcome: "escalated",
      escalation: { target: "design-review-lane", decisionNeeded: "Which schema owns the retry budget?" },
    });

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe("an escalated report requires repoFullName and issueNumber");
    expect(mockAgentRun.create).not.toHaveBeenCalled();
  });

  it("does not park the issue and does not settle a PR-fix row", async () => {
    const res = await postRequest(escalatedBody());

    expect(res.status).toBe(200);
    // No park of either kind.
    expect(mocks.noPrConclusionUpsert).not.toHaveBeenCalled();
    expect(mocks.blockedParkUpsert).not.toHaveBeenCalled();
    const parkEvents = prismaMock.issueLifecycleEvent.create.mock.calls
      .map((c: any[]) => c[0].data)
      .filter((d: any) => d.kind === "conclusion_parked" || d.kind === "blocked_external_parked");
    expect(parkEvents).toHaveLength(0);

    // The PR-fix round is neither consumed nor settled.
    expect(prismaMock.prFixQueueItem.findUnique).not.toHaveBeenCalled();
    expect(prFixResolveMock).toHaveBeenCalledWith(expect.objectContaining({ outcome: "escalated" }));
    const body = await res.json();
    expect(body.prFixResolution.action).toBe("none");
  });

  it("ignores an escalation block on a report that is not escalated", async () => {
    const res = await postRequest({
      taskType: "implement",
      outcome: "pr_opened",
      repoFullName: "org/repo",
      issueNumber: 42,
      escalation: { target: "not-a-brief" },
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.report.escalation).toBeUndefined();
    expect(body.escalationTransfer).toBeUndefined();
    expect(addIssueLabelMock).not.toHaveBeenCalled();
  });

  it("refuses the transfer when the reporting worker does not own the issue", async () => {
    // The live `agent/*` label is the forge's own record of the claim. A
    // worker that does not hold it must not be able to replace another
    // worker's assignment or release that worker's claim records.
    getLiveIssueLabelsMock.mockResolvedValue(["agent/gamma", "status/in-progress"]);

    const res = await postRequest(escalatedBody());

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.escalationTransfer).toEqual({ applied: false, reason: "not-assigned" });
    expect(removeIssueLabelMock).not.toHaveBeenCalled();
    expect(addIssueLabelMock).not.toHaveBeenCalled();
    expect(releaseLeaseMock).not.toHaveBeenCalled();
    expect(prismaMock.issue.update).not.toHaveBeenCalled();
  });

  it("refuses the transfer when another agent holds a live claim on the issue", async () => {
    prismaMock.lease.findMany.mockResolvedValueOnce([{ agentName: "gamma" }]);

    const res = await postRequest(escalatedBody());

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.escalationTransfer).toEqual({ applied: false, reason: "foreign-claim" });
    expect(removeIssueLabelMock).not.toHaveBeenCalled();
    expect(releaseLeaseMock).not.toHaveBeenCalled();
  });

  it("finishes an incomplete transfer when the report is retried", async () => {
    // The first attempt died on the destination add. Because the add runs
    // BEFORE the source's removal, the outgoing label is still on the forge:
    // the item never lost its owner. The retried report carries the same
    // idempotency key, so it must finish the hand-off instead of skipping it.
    addIssueLabelMock.mockRejectedValueOnce(new Error("github is down"));

    const first = await postRequest(escalatedBody({ idempotencyKey: "key-1" }));
    expect(first.status).toBe(200);
    const firstBody = await first.json();
    expect(firstBody.escalationTransfer).toEqual({
      applied: false,
      reason: "github-label-write-failed",
    });
    // The destination's add was attempted and the outgoing label was NOT
    // removed, so the item is still owned while the hand-off is unfinished.
    expect(addIssueLabelMock).toHaveBeenCalledWith("org/repo", 42, "agent/beta");
    expect(removeIssueLabelMock).not.toHaveBeenCalled();
    expect(prismaMock.escalationHandoff.upsert).toHaveBeenCalledTimes(1);

    // The retry: the same body lands in the duplicate branch, and the
    // durable hand-off row says the transfer is still pending.
    const payloadHash = mockDedupe.create.mock.calls[0][0].data.payloadHash;
    mockDedupe.create.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError("unique", { code: "P2002", clientVersion: "test" }),
    );
    mockDedupe.findUnique.mockResolvedValueOnce({
      id: "claim-1",
      agentName: "test-agent",
      idempotencyKey: "key-1",
      payloadHash,
      agentRunId: "run-1",
      prFixResolution: null,
    } as never);
    prismaMock.escalationHandoff.findUnique.mockResolvedValueOnce({
      id: "handoff-1",
      issueId: "issue-42",
      sourceAgentName: "test-agent",
      identity: "beta",
      lane: "frontier",
      briefDigest: escalationBriefDigest(
        {
          target: "design-review-lane",
          decisionNeeded: "Which schema owns the retry budget?",
          alternativesConsidered: ["Retry per call", "Retry per batch"],
        },
        "test-agent",
      ),
      // The row this test's own first attempt wrote carries the report's key
      // (#1918): the retry's epoch matches, so it resumes.
      reportKey: "key-1",
      state: "pending",
      // The shape the failed attempt left behind: the add never landed (the
      // reconciled progress cleared its attempt marker) and the source's
      // removal is still owed.
      pendingRemovals: ["agent/test-agent"],
      incomingApplied: false,
      appliedAt: null,
      consumedAt: null,
    } as never);
    getLiveIssueLabelsMock.mockResolvedValue(["status/in-progress", "agent/test-agent"]);

    const res = await postRequest(escalatedBody({ idempotencyKey: "key-1" }));

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.duplicate).toBe(true);
    expect(body.escalationTransfer.applied).toBe(true);
    expect(body.escalationTransfer.resumed).toBe(true);
    // The retry issues the add it still owed, then the removal it still owed.
    expect(removeIssueLabelMock).toHaveBeenCalledTimes(1);
    expect(removeIssueLabelMock).toHaveBeenCalledWith("org/repo", 42, "agent/test-agent");
    expect(addIssueLabelMock).toHaveBeenLastCalledWith("org/repo", 42, "agent/beta");
    const escalationEvent = prismaMock.issueLifecycleEvent.create.mock.calls
      .map((c: any[]) => c[0].data)
      .find((d: any) => d.kind === "escalated");
    expect(escalationEvent).toBeDefined();
  });

  it("transfers on the retry when the first attempt never created a hand-off", async () => {
    // #1918 review: the first attempt recorded the report but never got as
    // far as the durable hand-off row (e.g. the issue was busy). The retry
    // of the SAME key must run the transfer, not skip it forever.
    const first = await postRequest(escalatedBody({ idempotencyKey: "key-1" }));
    expect(first.status).toBe(200);
    // The route hands the report's own key to the transfer.
    expect(prismaMock.escalationHandoff.upsert.mock.calls[0][0].create.reportKey).toBe("key-1");
    const payloadHash = mockDedupe.create.mock.calls[0][0].data.payloadHash;

    mockDedupe.create.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError("unique", { code: "P2002", clientVersion: "test" }),
    );
    mockDedupe.findUnique.mockResolvedValueOnce({
      id: "claim-1",
      agentName: "test-agent",
      idempotencyKey: "key-1",
      payloadHash,
      agentRunId: "run-1",
      prFixResolution: null,
    } as never);
    // The hand-off row never existed: the durable write never happened.
    prismaMock.escalationHandoff.findUnique.mockResolvedValue(null);

    const res = await postRequest(escalatedBody({ idempotencyKey: "key-1" }));

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.duplicate).toBe(true);
    expect(body.escalationTransfer).toEqual({
      applied: true,
      lane: "frontier",
      identity: "beta",
      outgoingAgent: "test-agent",
      resumed: false,
    });
    expect(removeIssueLabelMock).toHaveBeenCalledWith("org/repo", 42, "agent/test-agent");
    expect(addIssueLabelMock).toHaveBeenLastCalledWith("org/repo", 42, "agent/beta");
  });

  it("finishes a half-applied hand-off on retry after the operator removed the target (#1918 review)", async () => {
    // The first attempt died on the destination add, leaving the forge
    // mid-transfer with the hand-off row PENDING. The operator then removed
    // the target. Validating the CURRENT configuration before duplicate
    // detection used to 400 every later retry, so the item could never
    // finish moving; the exact retry must instead resume against the
    // destination the row persisted.
    addIssueLabelMock.mockRejectedValueOnce(new Error("github is down"));
    const first = await postRequest(escalatedBody({ idempotencyKey: "esc-gone" }));
    expect(first.status).toBe(200);
    const payloadHash = mockDedupe.create.mock.calls[0][0].data.payloadHash;

    process.env.DISPATCH_ESCALATION_TARGETS = "[]";
    mockDedupe.create.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError("unique", { code: "P2002", clientVersion: "test" }),
    );
    // Two reads on the retry: the recovery gate's acceptance check, then the
    // duplicate branch's own lookup of the claimed row.
    const acceptedClaim = {
      id: "claim-2",
      agentName: "test-agent",
      idempotencyKey: "esc-gone",
      payloadHash,
      agentRunId: "run-1",
      prFixResolution: null,
      closeResolution: null,
      escalationTransfer: null,
    } as never;
    mockDedupe.findUnique.mockResolvedValueOnce(acceptedClaim).mockResolvedValueOnce(acceptedClaim);
    prismaMock.escalationHandoff.findUnique.mockResolvedValueOnce({
      id: "handoff-1",
      issueId: "issue-42",
      sourceAgentName: "test-agent",
      target: "design-review-lane",
      identity: "beta",
      lane: "frontier",
      briefDigest: escalationBriefDigest(
        {
          target: "design-review-lane",
          decisionNeeded: "Which schema owns the retry budget?",
          alternativesConsidered: ["Retry per call", "Retry per batch"],
        },
        "test-agent",
      ),
      reportKey: "esc-gone",
      state: "pending",
      pendingRemovals: ["agent/test-agent"],
      incomingApplied: false,
      appliedAt: null,
      consumedAt: null,
    } as never);
    addIssueLabelMock.mockClear();
    removeIssueLabelMock.mockClear();

    const res = await postRequest(escalatedBody({ idempotencyKey: "esc-gone" }));

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.duplicate).toBe(true);
    expect(body.escalationTransfer.applied).toBe(true);
    expect(body.escalationTransfer.resumed).toBe(true);
    expect(body.escalationTransfer.identity).toBe("beta");
    // The transfer completes against the ROW's destination, not any current
    // mapping: the add it owed and the removal it owed both land.
    expect(addIssueLabelMock).toHaveBeenCalledWith("org/repo", 42, "agent/beta");
    expect(removeIssueLabelMock).toHaveBeenCalledWith("org/repo", 42, "agent/test-agent");
  });

  it("replays the stored completion after the operator removed the target (#1918 review)", async () => {
    // A completed report's retry must replay the terminal result stored with
    // the dedupe claim, not 400 on the removed configuration.
    const first = await postRequest(escalatedBody({ idempotencyKey: "esc-gone" }));
    expect(first.status).toBe(200);
    const payloadHash = mockDedupe.create.mock.calls[0][0].data.payloadHash;

    process.env.DISPATCH_ESCALATION_TARGETS = "[]";
    mockDedupe.create.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError("unique", { code: "P2002", clientVersion: "test" }),
    );
    const completedClaim = {
      id: "claim-2",
      agentName: "test-agent",
      idempotencyKey: "esc-gone",
      payloadHash,
      agentRunId: "run-1",
      prFixResolution: null,
      closeResolution: null,
      escalationTransfer: {
        applied: true,
        lane: "frontier",
        identity: "beta",
        outgoingAgent: "test-agent",
        resumed: false,
      },
    } as never;
    // The recovery gate reads the claim first, then the duplicate branch.
    mockDedupe.findUnique
      .mockResolvedValueOnce(completedClaim)
      .mockResolvedValueOnce(completedClaim);
    addIssueLabelMock.mockClear();
    removeIssueLabelMock.mockClear();
    prismaMock.escalationHandoff.upsert.mockClear();

    const res = await postRequest(escalatedBody({ idempotencyKey: "esc-gone" }));

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.duplicate).toBe(true);
    expect(body.escalationTransfer).toEqual({
      applied: true,
      lane: "frontier",
      identity: "beta",
      outgoingAgent: "test-agent",
      resumed: true,
    });
    expect(addIssueLabelMock).not.toHaveBeenCalled();
    expect(prismaMock.escalationHandoff.upsert).not.toHaveBeenCalled();
  });

  it("still refuses a never-accepted report once the operator removes the target (#1918 review)", async () => {
    // The recovery exception covers exact retries only: a report whose key
    // was never accepted still fails closed, before any run is written.
    process.env.DISPATCH_ESCALATION_TARGETS = "[]";

    const res = await postRequest(escalatedBody({ idempotencyKey: "esc-new-key" }));

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain("design-review-lane");
    expect(mockAgentRun.create).not.toHaveBeenCalled();
    expect(prismaMock.escalationHandoff.upsert).not.toHaveBeenCalled();
    expect(addIssueLabelMock).not.toHaveBeenCalled();
  });

  // #1918 review: the revocation is a TERMINAL result for the report key. The
  // first retry records it and marks the hand-off row revoked; a second retry
  // of the same key must replay the revocation — not fall through to a fresh
  // ownership proof the revoked row (neither pending nor applied) would
  // allow — and transfer the issue again once the operator hands it back.
  const revokedRowSetup = (reportKey: string) => {
    prismaMock.escalationHandoff.findUnique.mockResolvedValue({
      id: "handoff-1",
      issueId: "issue-42",
      sourceAgentName: "test-agent",
      identity: "beta",
      lane: "frontier",
      briefDigest: escalationBriefDigest(
        {
          target: "design-review-lane",
          decisionNeeded: "Which schema owns the retry budget?",
          alternativesConsidered: ["Retry per call", "Retry per batch"],
        },
        "test-agent",
      ),
      reportKey,
      state: "pending",
      pendingRemovals: ["agent/test-agent"],
      incomingApplied: false,
      appliedAt: null,
      consumedAt: null,
    } as never);
    // The operator revoked the assignment before the transfer wrote anything:
    // the source label is gone while the row still owes its removal.
    getLiveIssueLabelsMock.mockResolvedValue(["status/in-progress"]);
  };

  it("stores a terminal revocation on the dedupe row (#1918 review)", async () => {
    revokedRowSetup("esc-rev-1");

    const res = await postRequest(escalatedBody({ idempotencyKey: "esc-rev-1" }));

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.escalationTransfer).toEqual({
      applied: false,
      reason: "assignment-revoked",
    });
    // The hand-off row is marked revoked (non-deliverable)...
    expect(prismaMock.escalationHandoff.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "handoff-1" },
        data: expect.objectContaining({ state: "revoked", incomingApplied: false }),
      }),
    );
    // ...and the TERMINAL revocation lives with the dedupe claim, so a later
    // retry of the same key replays it instead of re-deriving it.
    const stored = mockDedupe.update.mock.calls
      .map((c: any[]) => c[0])
      .find((arg: any) => arg.data.escalationTransfer !== undefined);
    expect(stored).toBeDefined();
    expect(stored.where).toEqual({
      agentName_idempotencyKey: { agentName: "test-agent", idempotencyKey: "esc-rev-1" },
    });
    expect(stored.data.escalationTransfer).toEqual({
      applied: false,
      reason: "assignment-revoked",
    });
  });

  it("replays the stored revocation on a duplicate without re-running the transfer (#1918 review)", async () => {
    revokedRowSetup("esc-rev-2");

    const first = await postRequest(escalatedBody({ idempotencyKey: "esc-rev-2" }));
    expect((await first.json()).escalationTransfer).toEqual({
      applied: false,
      reason: "assignment-revoked",
    });
    const payloadHash = mockDedupe.create.mock.calls[0][0].data.payloadHash;

    // The second retry of the same key: the dedupe row carries the stored
    // terminal revocation, and the hand-off row may since have been replaced
    // — the stored result is the durable answer for this key.
    mockDedupe.create.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError("unique", { code: "P2002", clientVersion: "test" }),
    );
    mockDedupe.findUnique.mockResolvedValueOnce({
      id: "claim-2",
      agentName: "test-agent",
      idempotencyKey: "esc-rev-2",
      payloadHash,
      agentRunId: "run-1",
      prFixResolution: null,
      escalationTransfer: { applied: false, reason: "assignment-revoked" },
    } as never);
    prismaMock.escalationHandoff.findUnique.mockClear();
    prismaMock.escalationHandoff.upsert.mockClear();
    getLiveIssueLabelsMock.mockClear();

    const res = await postRequest(escalatedBody({ idempotencyKey: "esc-rev-2" }));
    const body = await res.json();

    expect(body.duplicate).toBe(true);
    expect(body.escalationTransfer).toEqual({
      applied: false,
      reason: "assignment-revoked",
      resumed: true,
    });
    // The transfer never re-executes: no row read, no row write, no label read.
    expect(prismaMock.escalationHandoff.findUnique).not.toHaveBeenCalled();
    expect(prismaMock.escalationHandoff.upsert).not.toHaveBeenCalled();
    expect(getLiveIssueLabelsMock).not.toHaveBeenCalled();
  });

  it("replays a stored supersession on a duplicate without re-running the transfer (#1918 review)", async () => {
    // A newer report replaced this report's pending hand-off and retired its
    // key with the TERMINAL supersession, stored on this report's dedupe row.
    // This report's retry must replay that stored answer — not fall through to
    // a fresh ownership proof against a consumed row of a newer epoch and
    // transfer the issue again on its stale brief once it returns to this
    // reporter.
    const first = await postRequest(escalatedBody({ idempotencyKey: "esc-sup-1" }));
    expect(first.status).toBe(200);
    const payloadHash = mockDedupe.create.mock.calls[0][0].data.payloadHash;

    // The retirement stored the TERMINAL supersession with the dedupe claim;
    // the hand-off row may since have been replaced. The stored result is the
    // durable answer for this key.
    mockDedupe.create.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError("unique", { code: "P2002", clientVersion: "test" }),
    );
    mockDedupe.findUnique.mockResolvedValueOnce({
      id: "claim-sup",
      agentName: "test-agent",
      idempotencyKey: "esc-sup-1",
      payloadHash,
      agentRunId: "run-1",
      prFixResolution: null,
      escalationTransfer: { applied: false, reason: "superseded" },
    } as never);
    prismaMock.escalationHandoff.findUnique.mockClear();
    prismaMock.escalationHandoff.upsert.mockClear();
    getLiveIssueLabelsMock.mockClear();

    const res = await postRequest(escalatedBody({ idempotencyKey: "esc-sup-1" }));
    const body = await res.json();

    expect(body.duplicate).toBe(true);
    expect(body.escalationTransfer).toEqual({
      applied: false,
      reason: "superseded",
      resumed: true,
    });
    // The transfer never re-executes: no row read, no row write, no label read.
    expect(prismaMock.escalationHandoff.findUnique).not.toHaveBeenCalled();
    expect(prismaMock.escalationHandoff.upsert).not.toHaveBeenCalled();
    expect(getLiveIssueLabelsMock).not.toHaveBeenCalled();
  });
});
