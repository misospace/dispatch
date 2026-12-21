import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { resetLaneConfig, setLaneConfig } from "./lane-config";

const { getLiveIssueLabelsMock, addIssueLabelMock, removeIssueLabelMock, releaseLeaseMock, releaseAgentWorkMock } =
  vi.hoisted(() => ({
    getLiveIssueLabelsMock: vi.fn(),
    addIssueLabelMock: vi.fn(),
    removeIssueLabelMock: vi.fn(),
    releaseLeaseMock: vi.fn(),
    releaseAgentWorkMock: vi.fn(),
  }));

vi.mock("@/lib/claim-gate", () => ({ getLiveIssueLabels: getLiveIssueLabelsMock }));
vi.mock("@/lib/github", () => ({
  addIssueLabel: addIssueLabelMock,
  removeIssueLabel: removeIssueLabelMock,
}));
vi.mock("@/lib/lease", () => ({
  releaseLeaseByAgentAndIssue: releaseLeaseMock,
  releaseAgentWorkByAgentAndIssue: releaseAgentWorkMock,
}));

import { applyEscalationTransfer, type EscalationTransferClient } from "./escalation-transfer";
import type { EscalationBrief } from "./escalation-outcome";
import type { EscalationTargetConfig } from "./escalation-target";

const TARGET: EscalationTargetConfig = {
  target: "design-review-lane",
  lane: "frontier",
  identity: "beta",
};

const BRIEF: EscalationBrief = {
  target: "design-review-lane",
  decisionNeeded: "Which schema owns the retry budget?",
  alternativesConsidered: ["Retry per call", "Retry per batch"],
  evidence: "the two traces",
  workCompleted: "the reproducer",
};

/** The fake write surface, with the mock handles the assertions read. */
interface FakePrismaClient {
  issue: { findUnique: Mock; update: Mock };
  issueLane: { create: Mock };
  issueLifecycleEvent: { create: Mock; upsert: Mock };
  $transaction: Mock;
}

function fakePrisma(issue: Record<string, unknown> | null): FakePrismaClient {
  const client: FakePrismaClient = {
    issue: {
      findUnique: vi.fn().mockResolvedValue(issue),
      update: vi.fn().mockResolvedValue({}),
    },
    issueLane: { create: vi.fn().mockResolvedValue({}) },
    issueLifecycleEvent: { create: vi.fn().mockResolvedValue({}), upsert: vi.fn().mockResolvedValue({}) },
    $transaction: vi.fn(),
  };
  client.$transaction.mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) => fn(client));
  return client;
}

function transfer(client: FakePrismaClient) {
  return applyEscalationTransfer({
    prisma: client as unknown as EscalationTransferClient,
    issueId: "issue-1",
    repoFullName: "org/repo",
    issueNumber: 42,
    sourceAgentName: "alpha",
    target: TARGET,
    brief: BRIEF,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  resetLaneConfig();
  setLaneConfig({
    lanes: [
      { id: "local", title: "Local", claimable: true, role: "default" },
      { id: "frontier", title: "Frontier", claimable: true, role: "escalation" },
    ],
  });
  getLiveIssueLabelsMock.mockResolvedValue(["status/in-progress", "agent/alpha"]);
  addIssueLabelMock.mockResolvedValue(undefined);
  removeIssueLabelMock.mockResolvedValue(undefined);
  releaseLeaseMock.mockResolvedValue(1);
  releaseAgentWorkMock.mockResolvedValue(1);
});

describe("applyEscalationTransfer (#1917)", () => {
  it("moves the item to the escalation identity on the configured lane", async () => {
    const client = fakePrisma({ id: "issue-1", state: "open" });

    const result = await transfer(client);

    expect(result.applied).toBe(true);
    expect(result.lane).toBe("frontier");
    expect(result.identity).toBe("beta");
    expect(result.outgoingAgent).toBe("alpha");

    // The outgoing claimant's label comes off, the incoming one goes on.
    expect(removeIssueLabelMock).toHaveBeenCalledWith("org/repo", 42, "agent/alpha");
    expect(addIssueLabelMock).toHaveBeenCalledWith("org/repo", 42, "agent/beta");

    // The local mirror carries the transfer.
    expect(client.issue.update).toHaveBeenCalledWith({
      where: { id: "issue-1" },
      data: {
        labels: ["status/in-progress", "agent/beta"],
        currentLane: "frontier",
        lastSyncedAt: expect.any(Date),
      },
    });

    // The lane history row records the transfer.
    expect(client.issueLane.create).toHaveBeenCalledWith({
      data: {
        issueId: "issue-1",
        lane: "frontier",
        confidence: "high",
        reason: "escalation transfer to beta",
        model: "escalation-transfer",
      },
    });

    // The outgoing claimant's local claim records are released.
    expect(releaseLeaseMock).toHaveBeenCalledWith("alpha", "issue-1");
    expect(releaseAgentWorkMock).toHaveBeenCalledWith("alpha", "issue-1");
  });

  it("takes every claimant's label off and releases each claimant's claim records", async () => {
    getLiveIssueLabelsMock.mockResolvedValue(["status/in-progress", "agent/alpha", "agent/gamma"]);
    const client = fakePrisma({ id: "issue-1", state: "open" });

    const result = await transfer(client);

    expect(result.applied).toBe(true);
    expect(result.outgoingAgent).toBe("alpha");
    expect(removeIssueLabelMock).toHaveBeenCalledWith("org/repo", 42, "agent/alpha");
    expect(removeIssueLabelMock).toHaveBeenCalledWith("org/repo", 42, "agent/gamma");
    expect(addIssueLabelMock).toHaveBeenCalledWith("org/repo", 42, "agent/beta");
    // A live lease keeps the item out of the queue for every other agent, so
    // each claimant's lease goes.
    expect(releaseLeaseMock).toHaveBeenCalledWith("alpha", "issue-1");
    expect(releaseLeaseMock).toHaveBeenCalledWith("gamma", "issue-1");
    expect(releaseAgentWorkMock).toHaveBeenCalledWith("gamma", "issue-1");
  });

  it("records the escalated lifecycle event with the agreed metadata", async () => {
    const client = fakePrisma({ id: "issue-1", state: "open" });

    await transfer(client);

    expect(client.issueLifecycleEvent.create).toHaveBeenCalledTimes(1);
    const write = client.issueLifecycleEvent.create.mock.calls[0][0].data;
    expect(write.kind).toBe("escalated");
    expect(write.source).toBe("agent-report");
    expect(write.actor).toBe("alpha");
    expect(write.agentName).toBe("alpha");
    expect(write.issueId).toBe("issue-1");
    expect(write.repoFullName).toBe("org/repo");
    expect(write.issueNumber).toBe(42);
    expect(write.metadata).toEqual({
      target: "design-review-lane",
      decisionNeeded: "Which schema owns the retry budget?",
      alternativesConsidered: ["Retry per call", "Retry per batch"],
      evidence: "the two traces",
      workCompleted: "the reproducer",
      lane: "frontier",
      identity: "beta",
      outgoingAgent: "alpha",
    });
  });

  it("does not re-add the incoming label when the live labels already carry it", async () => {
    getLiveIssueLabelsMock.mockResolvedValue(["agent/beta"]);
    const client = fakePrisma({ id: "issue-1", state: "open" });

    const result = await transfer(client);

    expect(result.applied).toBe(true);
    expect(addIssueLabelMock).not.toHaveBeenCalled();
    expect(removeIssueLabelMock).not.toHaveBeenCalled();
    expect(client.issue.update.mock.calls[0][0].data.labels).toEqual(["agent/beta"]);
  });

  it("reports no outgoing claimant when the issue carried no agent label", async () => {
    getLiveIssueLabelsMock.mockResolvedValue(["status/ready"]);
    const client = fakePrisma({ id: "issue-1", state: "open" });

    const result = await transfer(client);

    expect(result.outgoingAgent).toBeNull();
    expect(client.issueLifecycleEvent.create.mock.calls[0][0].data.metadata.outgoingAgent).toBeNull();
  });

  it("refuses an untracked issue and writes nothing", async () => {
    const client = fakePrisma(null);

    const result = await transfer(client);

    expect(result).toEqual({ applied: false, reason: "issue-not-tracked" });
    expect(client.issue.update).not.toHaveBeenCalled();
    expect(client.issueLane.create).not.toHaveBeenCalled();
    expect(client.issueLifecycleEvent.create).not.toHaveBeenCalled();
    expect(addIssueLabelMock).not.toHaveBeenCalled();
  });

  it("refuses a closed issue and writes nothing", async () => {
    const client = fakePrisma({ id: "issue-1", state: "closed" });

    const result = await transfer(client);

    expect(result).toEqual({ applied: false, reason: "issue-not-open" });
    expect(client.issue.update).not.toHaveBeenCalled();
    expect(client.issueLane.create).not.toHaveBeenCalled();
    expect(client.issueLifecycleEvent.create).not.toHaveBeenCalled();
    expect(addIssueLabelMock).not.toHaveBeenCalled();
  });

  it("refuses when the live labels cannot be read, and writes nothing", async () => {
    getLiveIssueLabelsMock.mockRejectedValue(new Error("github is down"));
    const client = fakePrisma({ id: "issue-1", state: "open" });

    const result = await transfer(client);

    expect(result).toEqual({ applied: false, reason: "live-labels-unavailable" });
    expect(client.issue.update).not.toHaveBeenCalled();
    expect(client.issueLane.create).not.toHaveBeenCalled();
    expect(client.issueLifecycleEvent.create).not.toHaveBeenCalled();
    expect(addIssueLabelMock).not.toHaveBeenCalled();
  });

  it("aborts on a failed GitHub label write without committing the local mirror", async () => {
    removeIssueLabelMock.mockRejectedValue(new Error("github is down"));
    const client = fakePrisma({ id: "issue-1", state: "open" });

    const result = await transfer(client);

    expect(result).toEqual({ applied: false, reason: "github-label-write-failed" });
    expect(client.issue.update).not.toHaveBeenCalled();
    expect(client.issueLane.create).not.toHaveBeenCalled();
    expect(client.issueLifecycleEvent.create).not.toHaveBeenCalled();
    expect(releaseLeaseMock).not.toHaveBeenCalled();
  });

  it("refuses a target whose lane is not configured", async () => {
    const client = fakePrisma({ id: "issue-1", state: "open" });

    const result = await applyEscalationTransfer({
      prisma: client,
      issueId: "issue-1",
      repoFullName: "org/repo",
      issueNumber: 42,
      sourceAgentName: "alpha",
      target: { ...TARGET, lane: "nowhere" },
      brief: BRIEF,
    });

    expect(result).toEqual({ applied: false, reason: "lane-not-configured" });
    expect(client.issue.update).not.toHaveBeenCalled();
    expect(addIssueLabelMock).not.toHaveBeenCalled();
  });
});
