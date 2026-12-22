import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";

const {
  getLiveIssueLabelsMock,
  updateIssueLabelsMock,
  releaseLeaseMock,
  releaseAgentWorkMock,
  recordLifecycleEventMock,
  guardState,
} = vi.hoisted(() => ({
  getLiveIssueLabelsMock: vi.fn(),
  updateIssueLabelsMock: vi.fn(),
  releaseLeaseMock: vi.fn(),
  releaseAgentWorkMock: vi.fn(),
  recordLifecycleEventMock: vi.fn(),
  guardState: { busy: false, guardLost: false, client: null as any },
}));

vi.mock("@/lib/claim-gate", () => ({ getLiveIssueLabels: getLiveIssueLabelsMock }));
vi.mock("@/lib/github", () => ({ updateIssueLabels: updateIssueLabelsMock }));
vi.mock("@/lib/lease", () => ({
  releaseLeaseByRecordedClaim: releaseLeaseMock,
  releaseAgentWorkByRecordedIds: releaseAgentWorkMock,
}));
vi.mock("@/lib/issue-lifecycle", () => ({ recordLifecycleEvent: recordLifecycleEventMock }));
vi.mock("@/lib/lane-config", () => ({ assertValidLaneForWrite: (lane: string) => lane }));
vi.mock("@/lib/issue-mutation-guard", () => ({
  fencedWriteTimeoutForCalls: () => 1000,
  withIssueMutationGuard: async (_request: unknown, callback: any) => {
    if (guardState.busy) return { status: "busy", ownerToken: "other", operation: "claim" };
    const result = await callback(undefined, {
      resuming: false,
      stillHoldsGuard: async () => true,
      runFencedRemoteWrite: async (fn: any) => {
        if (guardState.guardLost) return { status: "guard-lost" };
        return { status: "written", value: await fn(guardState.client) };
      },
    });
    return { status: result.complete ? "completed" : "retained", value: result.value };
  },
}));

import { applyEscalationTransfer, type EscalationTransferClient } from "./escalation-transfer";
import type { EscalationBrief } from "./escalation-outcome";

const TARGET = { target: "design-review-lane", lane: "frontier", identity: "beta" };
const BRIEF: EscalationBrief = {
  target: TARGET.target,
  decisionNeeded: "Which schema owns retry policy?",
  alternativesConsidered: ["Per call", "Per batch"],
  evidence: "trace",
  workCompleted: "reproducer",
};
const NOW = new Date("2026-01-01T00:00:00Z");

function handoff(over: Record<string, unknown> = {}) {
  return {
    id: "handoff-1",
    issueId: "issue-1",
    repoFullName: "org/repo",
    issueNumber: 42,
    sourceAgentName: "alpha",
    target: TARGET.target,
    identity: "beta",
    lane: "frontier",
    decisionNeeded: BRIEF.decisionNeeded,
    alternativesConsidered: BRIEF.alternativesConsidered,
    evidence: BRIEF.evidence,
    workCompleted: BRIEF.workCompleted,
    reportKey: "key-1",
    state: "pending",
    cleanupLeaseId: null,
    cleanupClaimToken: null,
    cleanupAgentWorkIds: [],
    appliedAt: null,
    consumedAt: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...over,
  };
}

function fakePrisma(options: {
  live?: Record<string, unknown> | null;
  handoff?: ReturnType<typeof handoff> | null;
  leases?: Array<Record<string, unknown>>;
  work?: Array<Record<string, unknown>>;
  dedupe?: Record<string, unknown> | null;
} = {}) {
  let storedHandoff = options.handoff === undefined ? null : options.handoff;
  const client: any = {
    issue: {
      findUnique: vi.fn().mockResolvedValue(options.live === undefined ? { id: "issue-1", state: "open" } : options.live),
      update: vi.fn().mockResolvedValue({}),
    },
    issueLane: { create: vi.fn().mockResolvedValue({}) },
    issueLifecycleEvent: { create: vi.fn().mockResolvedValue({}), upsert: vi.fn().mockResolvedValue({}) },
    escalationHandoff: {
      findUnique: vi.fn().mockImplementation(async () => storedHandoff),
      findMany: vi.fn().mockResolvedValue([]),
      upsert: vi.fn().mockImplementation(async (args) => {
        storedHandoff = { ...args.create, id: "handoff-1", createdAt: NOW, updatedAt: new Date() };
        return storedHandoff;
      }),
      update: vi.fn().mockImplementation(async (args) => {
        storedHandoff = { ...storedHandoff, ...args.data };
        return storedHandoff;
      }),
      updateMany: vi.fn().mockImplementation(async (args) => {
        if (args.where?.state === "pending" && storedHandoff?.state !== "pending") return { count: 0 };
        storedHandoff = { ...storedHandoff, ...args.data };
        return { count: 1 };
      }),
    },
    agentReportDedupe: {
      findUnique: vi.fn().mockResolvedValue(options.dedupe ?? null),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    lease: {
      findMany: vi.fn().mockImplementation(async ({ where }: any) => {
        const rows = options.leases ?? [];
        if (typeof where.agentName === "string") return rows.filter((entry) => entry.agentName === where.agentName);
        const excluded = new Set(where.agentName?.notIn ?? []);
        return rows.filter((entry) => !excluded.has(entry.agentName));
      }),
    },
    agentWork: {
      findMany: vi.fn().mockImplementation(async ({ where }: any) => {
        const rows = options.work ?? [];
        if (typeof where.agentName === "string") return rows.filter((entry) => entry.agentName === where.agentName);
        const excluded = new Set(where.agentName?.notIn ?? []);
        return rows.filter((entry) => !excluded.has(entry.agentName));
      }),
    },
    $transaction: vi.fn().mockImplementation(async (fn: any) => fn(client)),
  };
  guardState.client = client;
  return client as EscalationTransferClient & { [key: string]: any };
}

function transfer(client: any, overrides: Record<string, unknown> = {}) {
  return applyEscalationTransfer({
    prisma: client,
    issueId: "issue-1",
    repoFullName: "org/repo",
    issueNumber: 42,
    sourceAgentName: "alpha",
    target: TARGET,
    brief: BRIEF,
    ...overrides,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  guardState.busy = false;
  guardState.guardLost = false;
  getLiveIssueLabelsMock.mockResolvedValue(["agent/alpha", "status/in-review", "type/bug"]);
  updateIssueLabelsMock.mockResolvedValue(undefined);
  releaseLeaseMock.mockResolvedValue(0);
  releaseAgentWorkMock.mockResolvedValue(0);
  recordLifecycleEventMock.mockResolvedValue(undefined);
});

describe("applyEscalationTransfer", () => {
  it("atomically transfers the claimant and makes the issue ready", async () => {
    const client = fakePrisma();
    const result = await transfer(client);

    expect(result).toMatchObject({ applied: true, lane: "frontier", identity: "beta", resumed: false });
    expect(updateIssueLabelsMock).toHaveBeenCalledWith("org/repo", 42, ["type/bug", "agent/beta", "status/ready"]);
    expect(client.issue.update).toHaveBeenCalledWith({
      where: { id: "issue-1" },
      data: {
        labels: ["type/bug", "agent/beta", "status/ready"],
        currentLane: "frontier",
        lastSyncedAt: expect.any(Date),
      },
    });
    expect(client.escalationHandoff.upsert).toHaveBeenCalledTimes(1);
    expect(updateIssueLabelsMock.mock.invocationCallOrder[0]).toBeGreaterThan(
      (client.escalationHandoff.upsert as Mock).mock.invocationCallOrder[0],
    );
  });

  it("refuses a reporter that does not hold the live assignment", async () => {
    getLiveIssueLabelsMock.mockResolvedValue(["agent/gamma", "status/ready"]);
    const client = fakePrisma();
    await expect(transfer(client)).resolves.toEqual({ applied: false, reason: "not-assigned" });
    expect(updateIssueLabelsMock).not.toHaveBeenCalled();
    expect(client.escalationHandoff.upsert).not.toHaveBeenCalled();
  });

  it("refuses a third claimant instead of stealing it", async () => {
    getLiveIssueLabelsMock.mockResolvedValue(["agent/alpha", "agent/gamma", "status/ready"]);
    const client = fakePrisma();
    await expect(transfer(client)).resolves.toEqual({ applied: false, reason: "ownership-conflict" });
    expect(updateIssueLabelsMock).not.toHaveBeenCalled();
  });

  it("refuses a foreign live claim", async () => {
    const client = fakePrisma({ leases: [{ id: "lease-2", agentName: "gamma", claimToken: "other" }] });
    await expect(transfer(client)).resolves.toEqual({ applied: false, reason: "foreign-claim" });
    expect(updateIssueLabelsMock).not.toHaveBeenCalled();
  });

  it("does not clear a human hold", async () => {
    getLiveIssueLabelsMock.mockResolvedValue(["agent/alpha", "status/blocked"]);
    const client = fakePrisma();
    await expect(transfer(client)).resolves.toEqual({ applied: false, reason: "issue-not-claimable" });
    expect(updateIssueLabelsMock).not.toHaveBeenCalled();
  });

  it("finishes the local mirror when the atomic PUT already landed", async () => {
    const current = handoff();
    const client = fakePrisma({ handoff: current });
    getLiveIssueLabelsMock.mockResolvedValue(["type/bug", "agent/beta", "status/ready"]);

    const result = await transfer(client, { reportKey: "key-1" });
    expect(result).toMatchObject({ applied: true, resumed: true });
    expect(updateIssueLabelsMock).not.toHaveBeenCalled();
    expect(client.escalationHandoff.upsert).not.toHaveBeenCalled();
    expect(client.issue.update).toHaveBeenCalledTimes(1);
  });

  it("fences recovery finalization when the mutation guard is lost", async () => {
    const client = fakePrisma({ handoff: handoff() });
    getLiveIssueLabelsMock.mockResolvedValue(["type/bug", "agent/beta", "status/ready"]);
    guardState.guardLost = true;

    await expect(transfer(client, { reportKey: "key-1" })).resolves.toEqual({
      applied: false,
      reason: "guard-lost",
    });
    expect(client.issue.update).not.toHaveBeenCalled();
  });

  it("re-runs the atomic PUT when a pending transfer still has the source", async () => {
    const client = fakePrisma({ handoff: handoff() });
    const result = await transfer(client, { reportKey: "key-1" });
    expect(result).toMatchObject({ applied: true, resumed: true });
    expect(updateIssueLabelsMock).toHaveBeenCalledWith("org/repo", 42, ["type/bug", "agent/beta", "status/ready"]);
    expect(client.escalationHandoff.upsert).not.toHaveBeenCalled();
  });

  it("replays a revoked report without reading the forge", async () => {
    const client = fakePrisma({ handoff: handoff({ state: "revoked" }) });
    const result = await transfer(client, { reportKey: "key-1" });
    expect(result).toEqual({ applied: false, reason: "assignment-revoked", resumed: true });
    expect(getLiveIssueLabelsMock).not.toHaveBeenCalled();
  });

  it("does not let an unkeyed report overwrite another pending epoch", async () => {
    const client = fakePrisma({ handoff: handoff({ reportKey: "other-key" }) });
    await expect(transfer(client, { reportKey: null })).resolves.toEqual({ applied: false, reason: "issue-busy" });
    expect(client.escalationHandoff.upsert).not.toHaveBeenCalled();
  });

  it("does not supersede a pending epoch while its destination label is live", async () => {
    const client = fakePrisma({ handoff: handoff({ reportKey: "old-key" }) });
    getLiveIssueLabelsMock.mockResolvedValue(["agent/alpha", "agent/beta", "status/ready"]);

    await expect(transfer(client, { reportKey: "new-key" })).resolves.toEqual({
      applied: false,
      reason: "issue-busy",
    });
    expect(client.escalationHandoff.upsert).not.toHaveBeenCalled();
    expect(updateIssueLabelsMock).not.toHaveBeenCalled();
  });

  it("does not let an unkeyed retry reinstall a revoked epoch", async () => {
    const client = fakePrisma({ handoff: handoff({ state: "revoked", reportKey: null }) });

    await expect(transfer(client, { reportKey: null })).resolves.toEqual({
      applied: false,
      reason: "issue-busy",
    });
    expect(updateIssueLabelsMock).not.toHaveBeenCalled();
  });

  it("retires a replaced keyed epoch with the new pending row", async () => {
    const client = fakePrisma({ handoff: handoff({ reportKey: "old-key" }) });
    const result = await transfer(client, { reportKey: "new-key" });
    expect(result.applied).toBe(true);
    expect(client.agentReportDedupe!.updateMany).toHaveBeenCalledWith({
      where: { agentName: "alpha", idempotencyKey: "old-key" },
      data: { escalationTransfer: { applied: false, reason: "superseded" } },
    });
  });

  it("replays an unkeyed applied transfer only while its desired labels are live", async () => {
    const current = handoff({ state: "applied", reportKey: null, appliedAt: NOW });
    const client = fakePrisma({ handoff: current });
    getLiveIssueLabelsMock.mockResolvedValue(["type/bug", "agent/beta", "status/ready"]);
    await expect(transfer(client, { reportKey: null })).resolves.toMatchObject({ applied: true, resumed: true });
    expect(updateIssueLabelsMock).not.toHaveBeenCalled();
  });

  it("returns busy when the issue mutation guard is held", async () => {
    guardState.busy = true;
    const client = fakePrisma();
    await expect(transfer(client)).resolves.toEqual({ applied: false, reason: "issue-busy" });
    expect(getLiveIssueLabelsMock).not.toHaveBeenCalled();
  });
});
