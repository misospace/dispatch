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

function postRequest(body: unknown) {
  return POST(
    authedRequest("http://localhost/api/agents/test-agent/tasks/report", { method: "POST", body }),
    { params: Promise.resolve({ agentName: "test-agent" }) },
  );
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
