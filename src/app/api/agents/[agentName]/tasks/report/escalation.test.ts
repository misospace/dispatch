import { beforeEach, describe, expect, it, vi } from "vitest";
import { TEST_AGENT_TOKEN as mockToken, makeDispatchEnvMock, authedRequest } from "@/test/route-helpers";

process.env.DISPATCH_AGENT_TOKEN = mockToken;

const { prismaMock, agentRunCreate, dedupe, prFixResolve, applyTransfer } = vi.hoisted(() => {
  const agentRunCreate = vi.fn();
  const dedupe = {
    create: vi.fn(),
    findUnique: vi.fn(),
    update: vi.fn(),
  };
  const prismaMock: any = {
    repository: { findUnique: vi.fn() },
    issue: { findUnique: vi.fn() },
    agentRun: { create: agentRunCreate },
    agentReportDedupe: dedupe,
    prFixQueueItem: { findUnique: vi.fn() },
    noPrConclusion: { findUnique: vi.fn(), upsert: vi.fn(), delete: vi.fn() },
    blockedExternalPark: { findUnique: vi.fn(), upsert: vi.fn(), delete: vi.fn() },
    issueLifecycleEvent: { create: vi.fn(), upsert: vi.fn() },
    $transaction: (fn: any) => fn(prismaMock),
  };
  return {
    prismaMock,
    agentRunCreate,
    dedupe,
    prFixResolve: vi.fn(),
    applyTransfer: vi.fn(),
  };
});

vi.mock("@/lib/dispatch-env", () => makeDispatchEnvMock(mockToken, { "test-worker-token": "worker" }, { "bound-token": "alpha", "bound-report-agent": "test-agent" }));
vi.mock("@/lib/prisma", () => ({ prisma: prismaMock }));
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
vi.mock("@/lib/pr-fix-queue", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/pr-fix-queue")>()),
  resolvePrFixFromAgentReport: prFixResolve,
}));
vi.mock("@/lib/escalation-transfer", () => ({
  applyEscalationTransfer: applyTransfer,
  isTerminalEscalationTransferResult: (result: any) =>
    result && (result.applied === true || result.reason === "assignment-revoked" || result.reason === "superseded"),
}));
vi.mock("@/lib/claim-gate", () => ({ getLiveIssueLabels: vi.fn().mockResolvedValue(["agent/test-agent"]) }));

import { POST } from "./route";
import { resetAuthCaches } from "@/lib/auth";
import { resetRateLimits } from "@/lib/rate-limit";
import { Prisma } from "@prisma/client";

function p2002() {
  return new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
    code: "P2002",
    clientVersion: "test",
  });
}

function postRequest(body: unknown) {
  return POST(
    authedRequest("http://localhost/api/agents/test-agent/tasks/report", { method: "POST", body }),
    { params: Promise.resolve({ agentName: "test-agent" }) },
  );
}

function mockDuplicate(stored: Record<string, unknown> = {}) {
  let payloadHash: string | undefined;
  dedupe.create
    .mockImplementationOnce(async ({ data }: any) => {
      payloadHash = data.payloadHash;
      return { id: "claim-1" };
    })
    .mockRejectedValueOnce(p2002());
  dedupe.findUnique.mockImplementation(async () => ({
    id: "claim-1",
    agentName: "test-agent",
    idempotencyKey: "report-retry",
    payloadHash,
    agentRunId: "run-1",
    prFixResolution: null,
    ...stored,
  }));
}

const body = {
  taskType: "implement",
  outcome: "escalated",
  repoFullName: "org/repo",
  issueNumber: 42,
  escalation: {
    target: "design-review-lane",
    decisionNeeded: "Which schema owns retry policy?",
    alternativesConsidered: ["Per call", "Per batch"],
  },
};

beforeEach(() => {
  vi.clearAllMocks();
  resetAuthCaches();
  resetRateLimits();
  delete process.env.DISPATCH_AUTH_MODE;
  process.env.DISPATCH_ESCALATION_TARGETS = JSON.stringify([
    { target: "design-review-lane", lane: "frontier", identity: "beta" },
  ]);
  prismaMock.repository.findUnique.mockResolvedValue({ id: "repo-1" });
  prismaMock.issue.findUnique.mockResolvedValue({ id: "issue-42", state: "open" });
  prismaMock.prFixQueueItem.findUnique.mockResolvedValue(null);
  prismaMock.noPrConclusion.findUnique.mockResolvedValue(null);
  prismaMock.blockedExternalPark.findUnique.mockResolvedValue(null);
  agentRunCreate.mockResolvedValue({ id: "run-1" });
  dedupe.create.mockResolvedValue({ id: "claim-1" });
  dedupe.findUnique.mockResolvedValue(null);
  dedupe.update.mockResolvedValue({});
  prFixResolve.mockResolvedValue({ matched: false, action: "none", itemId: null, reason: "transfer" });
  applyTransfer.mockResolvedValue({ applied: true, lane: "frontier", identity: "beta", outgoingAgent: "test-agent", resumed: false });
});

describe("POST /api/agents/[agentName]/tasks/report — escalated", () => {
  it("accepts the bounded brief and leaves PR-fix accounting untouched", async () => {
    const response = await postRequest(body);
    const json = await response.json();

    expect(response.status).toBe(200);
    expect(json.escalationTransfer).toMatchObject({ applied: true, lane: "frontier", identity: "beta" });
    expect(applyTransfer).toHaveBeenCalledWith(expect.objectContaining({
      issueId: "issue-42",
      sourceAgentName: "test-agent",
      target: { target: "design-review-lane", lane: "frontier", identity: "beta" },
    }));
    expect(prFixResolve).toHaveBeenCalledWith(expect.objectContaining({ outcome: "escalated" }));
    expect(prismaMock.noPrConclusion.upsert).not.toHaveBeenCalled();
    expect(prismaMock.blockedExternalPark.upsert).not.toHaveBeenCalled();
  });

  it("returns a retryable failure when the label write fails", async () => {
    applyTransfer.mockResolvedValue({ applied: false, reason: "github-label-write-failed" });

    const response = await postRequest({ ...body, idempotencyKey: "report-1" });
    const json = await response.json();

    expect(response.status).toBe(503);
    expect(json.error).toContain("github-label-write-failed");
    expect(applyTransfer).toHaveBeenCalledOnce();
  });

  it("resumes a keyed retry after a retryable transfer failure", async () => {
    mockDuplicate();
    applyTransfer
      .mockResolvedValueOnce({ applied: false, reason: "github-label-write-failed" })
      .mockResolvedValueOnce({ applied: true, lane: "frontier", identity: "beta", resumed: true });
    const keyed = { ...body, idempotencyKey: "report-retry" };

    const first = await postRequest(keyed);
    const retry = await postRequest(keyed);
    const json = await retry.json();

    expect(first.status).toBe(503);
    expect(retry.status).toBe(200);
    expect(json.duplicate).toBe(true);
    expect(json.escalationTransfer).toMatchObject({ applied: true, resumed: true });
    expect(applyTransfer).toHaveBeenCalledTimes(2);
    expect(agentRunCreate).toHaveBeenCalledTimes(1);
    expect(prFixResolve).toHaveBeenCalledTimes(1);
  });

  it("replays a keyed terminal refusal without applying the transfer again", async () => {
    mockDuplicate({ escalationTransfer: { applied: false, reason: "assignment-revoked" } });
    applyTransfer.mockResolvedValue({ applied: false, reason: "assignment-revoked" });
    const keyed = { ...body, idempotencyKey: "report-retry" };

    const first = await postRequest(keyed);
    const retry = await postRequest(keyed);
    const json = await retry.json();

    expect(first.status).toBe(200);
    expect(retry.status).toBe(200);
    expect(json.duplicate).toBe(true);
    expect(json.escalationTransfer).toMatchObject({
      applied: false,
      reason: "assignment-revoked",
      resumed: true,
    });
    expect(applyTransfer).toHaveBeenCalledTimes(1);
    expect(agentRunCreate).toHaveBeenCalledTimes(1);
    expect(prFixResolve).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["github-label-write-failed", 503],
    ["issue-busy", 409],
  ])("keeps duplicate retry status %s as %s", async (reason, status) => {
    mockDuplicate({ escalationTransfer: { applied: false, reason } });
    applyTransfer.mockResolvedValue({ applied: false, reason });
    const keyed = { ...body, idempotencyKey: "report-retry" };

    const first = await postRequest(keyed);
    const retry = await postRequest(keyed);

    expect(first.status).toBe(status);
    expect(retry.status).toBe(status);
    expect(applyTransfer).toHaveBeenCalledTimes(2);
    expect(agentRunCreate).toHaveBeenCalledTimes(1);
    expect(prFixResolve).toHaveBeenCalledTimes(1);
  });

  it("returns retryable contention for an unfinished transfer", async () => {
    applyTransfer.mockResolvedValue({ applied: false, reason: "issue-busy" });

    const response = await postRequest(body);

    expect(response.status).toBe(409);
    expect(applyTransfer).toHaveBeenCalledOnce();
  });

  it("does not return success for a nonterminal refusal", async () => {
    applyTransfer.mockResolvedValue({ applied: false, reason: "not-assigned" });

    const response = await postRequest(body);

    expect(response.status).toBe(409);
  });

  it("returns a terminal refusal without reporting a successful transfer", async () => {
    applyTransfer.mockResolvedValue({ applied: false, reason: "assignment-revoked" });

    const response = await postRequest({ ...body, idempotencyKey: "report-1" });
    const json = await response.json();

    expect(response.status).toBe(200);
    expect(json.ok).toBe(true);
    expect(json.escalationTransfer).toMatchObject({ applied: false, reason: "assignment-revoked" });
    expect(dedupe.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        escalationTransfer: { applied: false, reason: "assignment-revoked" },
      }),
    }));
  });

  it("rejects an unknown target before creating a run", async () => {
    const response = await postRequest({
      ...body,
      escalation: { ...body.escalation, target: "not-configured" },
    });

    expect(response.status).toBe(400);
    expect(agentRunCreate).not.toHaveBeenCalled();
    expect(applyTransfer).not.toHaveBeenCalled();
  });

  it("rejects a malformed brief before creating a run", async () => {
    const response = await postRequest({ ...body, escalation: { target: "design-review-lane" } });

    expect(response.status).toBe(400);
    expect(agentRunCreate).not.toHaveBeenCalled();
    expect(applyTransfer).not.toHaveBeenCalled();
  });

  it("requires issue coordinates", async () => {
    const response = await postRequest({ taskType: "implement", outcome: "escalated", escalation: body.escalation });

    expect(response.status).toBe(400);
    expect(agentRunCreate).not.toHaveBeenCalled();
  });
});
