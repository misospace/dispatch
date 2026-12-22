import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { resetLaneConfig, setLaneConfig } from "./lane-config";

const {
  getLiveIssueLabelsMock,
  addIssueLabelMock,
  removeIssueLabelMock,
  releaseLeaseRecordedMock,
  releaseAgentWorkRecordedMock,
  guardState,
} = vi.hoisted(() => ({
  getLiveIssueLabelsMock: vi.fn(),
  addIssueLabelMock: vi.fn(),
  removeIssueLabelMock: vi.fn(),
  releaseLeaseRecordedMock: vi.fn(),
  releaseAgentWorkRecordedMock: vi.fn(),
  guardState: { busy: false, guardLost: false, inCallback: false, inFencedWrite: false },
}));

vi.mock("@/lib/claim-gate", () => ({ getLiveIssueLabels: getLiveIssueLabelsMock }));
vi.mock("@/lib/github", () => ({
  addIssueLabel: addIssueLabelMock,
  removeIssueLabel: removeIssueLabelMock,
}));
vi.mock("@/lib/lease", () => ({
  releaseLeaseByRecordedClaim: releaseLeaseRecordedMock,
  releaseAgentWorkByRecordedIds: releaseAgentWorkRecordedMock,
}));
// The transfer runs under the per-issue mutation guard: the guard is the
// anchor that keeps a claim from interleaving with the hand-off.
vi.mock("@/lib/issue-mutation-guard", () => ({
  withIssueMutationGuard: async (_request: unknown, callback: any) => {
    if (guardState.busy) {
      return { status: "busy", ownerToken: "other", operation: "claim" };
    }
    // `inCallback` lets a test prove the hand-off is read and CLASSIFIED
    // under the guard: the fake guard sets it only while the callback runs.
    guardState.inCallback = true;
    try {
      const result = await callback(undefined, {
        resuming: false,
        stillHoldsGuard: async () => true,
        runFencedRemoteWrite: async (fn: any) => {
          if (guardState.guardLost) return { status: "guard-lost" };
          // `inFencedWrite` lets a test prove a write landed INSIDE the
          // fenced region rather than after it.
          guardState.inFencedWrite = true;
          try {
            return { status: "written", value: await fn(undefined) };
          } finally {
            guardState.inFencedWrite = false;
          }
        },
      });
      return { status: result.complete ? "completed" : "retained", value: result.value };
    } finally {
      guardState.inCallback = false;
    }
  },
  fencedWriteTimeoutForCalls: (calls: number) => calls * 1000,
}));

import { applyEscalationTransfer, type EscalationTransferClient } from "./escalation-transfer";
import { escalationBriefDigest, escalationReportReceipt } from "./escalation-handoff";
import type { EscalationBrief } from "./escalation-outcome";
import type { EscalationTargetConfig } from "./escalation-target";

/** The identity of the brief in the fixtures below. */
const digestOf = (brief: EscalationBrief) => escalationBriefDigest(brief, "alpha");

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
  escalationHandoff: {
    findUnique: Mock;
    findMany: Mock;
    upsert: Mock;
    update: Mock;
    updateMany: Mock;
  };
  agentReportDedupe: { findUnique: Mock; updateMany: Mock };
  lease: { findMany: Mock };
  agentWork: { findMany: Mock };
  $transaction: Mock;
  /**
   * How many transactions were open when each dedupe write ran. The
   * completion must commit ATOMICALLY with the applied mark, so this must
   * be greater than zero.
   */
  dedupeWriteDepths: number[];
  /**
   * The transaction each hand-off-row upsert and each dedupe write ran in
   * (null outside one). The replacement and the superseded report's key
   * retirement must share ONE transaction, so both writes name the same
   * non-null id.
   */
  handoffUpsertTxs: Array<number | null>;
  dedupeWriteTxs: Array<number | null>;
  /**
   * Whether each hand-off write ran INSIDE the fenced write region. The
   * region is the atomic block around the forge calls.
   */
  fencedWrites: boolean[];
}

/**
 * The live-claim rows a query returns. A query that names ONE agent as an
 * inclusion filter (`agentName: "alpha"`) gets that agent's rows; a query that
 * EXCLUDES agents (`agentName: { notIn: [...] }`) gets everyone else's, so a
 * query that ignores an identity really ignores it.
 */
function liveClaimRows(
  rows: Array<{ agentName: string }>,
  where: any,
): Array<{ agentName: string }> {
  const agentName = where?.agentName;
  if (typeof agentName === "string") {
    return rows.filter((row) => row.agentName === agentName);
  }
  const excluded = new Set<string>();
  if (typeof agentName?.not === "string") excluded.add(agentName.not);
  for (const name of agentName?.notIn ?? []) excluded.add(name);
  return rows.filter((row) => !excluded.has(row.agentName));
}

/** The hand-off row the fake store keeps, so a retry can resume it. */
function fakePrisma(
  issue: Record<string, unknown> | null,
  options: {
    handoff?: Record<string, unknown> | null;
    leases?: Array<{ agentName: string; id?: string; claimToken?: string | null }>;
    agentWork?: Array<{ agentName: string; id?: string }>;
    /** The report's dedupe row, as the report route left it (#1918 review). */
    dedupeStored?: Record<string, unknown> | null;
  } = {},
): FakePrismaClient {
  const handoff = { id: "handoff-1", ...(options.handoff ?? {}) };
  const dedupeWriteDepths: number[] = [];
  const handoffUpsertTxs: Array<number | null> = [];
  const dedupeWriteTxs: Array<number | null> = [];
  const fencedWrites: boolean[] = [];
  let openTransactions = 0;
  // The identity of the transaction each write runs in (null outside one):
  // the atomicity proofs compare these, so the retirement and the row
  // replacement must name the SAME id.
  let openTransactionId: number | null = null;
  let transactionSeq = 0;
  const client: FakePrismaClient = {
    issue: {
      findUnique: vi.fn().mockResolvedValue(issue),
      update: vi.fn().mockResolvedValue({}),
    },
    issueLane: { create: vi.fn().mockResolvedValue({}) },
    issueLifecycleEvent: { create: vi.fn().mockResolvedValue({}), upsert: vi.fn().mockResolvedValue({}) },
    escalationHandoff: {
      findUnique: vi.fn().mockResolvedValue(options.handoff === undefined ? null : options.handoff),
      findMany: vi.fn().mockResolvedValue([]),
      upsert: vi.fn().mockImplementation(async (args: any) => {
        handoffUpsertTxs.push(openTransactionId);
        Object.assign(handoff, args.create, { id: handoff.id });
        return handoff;
      }),
      update: vi.fn().mockImplementation(async (args: any) => {
        Object.assign(handoff, args.data);
        fencedWrites.push(guardState.inFencedWrite);
        return handoff;
      }),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    // #1918 review: the completion is stored on the report's dedupe row, and
    // the transfer re-reads it under the guard.
    agentReportDedupe: {
      findUnique: vi.fn().mockResolvedValue(options.dedupeStored ?? null),
      updateMany: vi.fn().mockImplementation(async () => {
        dedupeWriteDepths.push(openTransactions);
        dedupeWriteTxs.push(openTransactionId);
        return { count: 1 };
      }),
    },
    lease: {
      findMany: vi.fn().mockImplementation(async ({ where }: any) =>
        liveClaimRows(options.leases ?? [], where),
      ),
    },
    agentWork: {
      findMany: vi.fn().mockImplementation(async ({ where }: any) =>
        liveClaimRows(options.agentWork ?? [], where),
      ),
    },
    $transaction: vi.fn(),
    dedupeWriteDepths,
    handoffUpsertTxs,
    dedupeWriteTxs,
    fencedWrites,
  };
  client.$transaction.mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) => {
    openTransactions += 1;
    const previousTransactionId = openTransactionId;
    openTransactionId = (transactionSeq += 1);
    try {
      return await fn(client);
    } finally {
      openTransactionId = previousTransactionId;
      openTransactions -= 1;
    }
  });
  return client;
}

function transfer(client: FakePrismaClient, overrides: Record<string, unknown> = {}) {
  return applyEscalationTransfer({
    prisma: client as unknown as EscalationTransferClient,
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
  guardState.inCallback = false;
  guardState.inFencedWrite = false;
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
  releaseLeaseRecordedMock.mockResolvedValue(1);
  releaseAgentWorkRecordedMock.mockResolvedValue(1);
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

    // The outgoing claimant's local claim records are released — fenced to
    // the claim the row recorded. This fixture carries no live claim, so the
    // fence is empty and the release names nothing.
    expect(releaseLeaseRecordedMock).toHaveBeenCalledWith("alpha", "issue-1", null, null);
    expect(releaseAgentWorkRecordedMock).toHaveBeenCalledWith("alpha", "issue-1", []);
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

  it("writes the durable hand-off BEFORE the forge writes", async () => {
    const client = fakePrisma({ id: "issue-1", state: "open" });

    await transfer(client);

    expect(client.escalationHandoff.upsert).toHaveBeenCalledTimes(1);
    const plan = client.escalationHandoff.upsert.mock.calls[0][0].create;
    expect(plan.issueId).toBe("issue-1");
    expect(plan.sourceAgentName).toBe("alpha");
    expect(plan.identity).toBe("beta");
    expect(plan.lane).toBe("frontier");
    expect(plan.state).toBe("pending");
    expect(plan.reportKey).toBeNull();
    expect(plan.pendingRemovals).toEqual(["agent/alpha"]);
    expect(plan.incomingApplied).toBe(false);
    expect(plan.decisionNeeded).toBe(BRIEF.decisionNeeded);

    const upsertOrder = client.escalationHandoff.upsert.mock.invocationCallOrder[0];
    const removalOrder = removeIssueLabelMock.mock.invocationCallOrder[0];
    const addOrder = addIssueLabelMock.mock.invocationCallOrder[0];
    expect(upsertOrder).toBeLessThan(removalOrder);
    expect(upsertOrder).toBeLessThan(addOrder);
  });

  it("reads and classifies the hand-off under the guard, not on a pre-guard snapshot", async () => {
    // #1918 review: the replay/resume classification must read the CURRENT
    // row under the per-issue guard. A snapshot taken before the guard goes
    // stale the moment a concurrent request completes the same hand-off, and
    // acting on it would re-emit the escalation event and reset a
    // consumption mark the destination has already spent.
    const client = fakePrisma({ id: "issue-1", state: "open" });
    client.escalationHandoff.findUnique.mockImplementation(async () => {
      expect(guardState.inCallback).toBe(true);
      return null;
    });

    const result = await transfer(client);

    expect(result.applied).toBe(true);
    expect(client.escalationHandoff.findUnique).toHaveBeenCalledTimes(1);
  });

  it("marks the hand-off applied together with the mirror and the event", async () => {
    const client = fakePrisma({ id: "issue-1", state: "open" });

    await transfer(client);

    const applied = client.escalationHandoff.update.mock.calls.at(-1)?.[0].data;
    expect(applied.state).toBe("applied");
    expect(applied.appliedAt).toEqual(expect.any(Date));
    expect(applied.pendingRemovals).toEqual([]);
  });

  it("does not re-add the incoming label when the live labels already carry it", async () => {
    getLiveIssueLabelsMock.mockResolvedValue(["agent/alpha", "agent/beta"]);
    const client = fakePrisma({ id: "issue-1", state: "open" });

    const result = await transfer(client);

    expect(result.applied).toBe(true);
    expect(addIssueLabelMock).not.toHaveBeenCalled();
    expect(removeIssueLabelMock).toHaveBeenCalledWith("org/repo", 42, "agent/alpha");
    expect(client.issue.update.mock.calls[0][0].data.labels).toEqual(["agent/beta"]);
  });

  describe("the ownership proof", () => {
    it("refuses a report from a worker that does not own the issue", async () => {
      getLiveIssueLabelsMock.mockResolvedValue(["status/in-progress", "agent/gamma"]);
      const client = fakePrisma({ id: "issue-1", state: "open" });

      const result = await transfer(client);

      expect(result).toEqual({ applied: false, reason: "not-assigned" });
      expect(removeIssueLabelMock).not.toHaveBeenCalled();
      expect(addIssueLabelMock).not.toHaveBeenCalled();
      expect(releaseLeaseRecordedMock).not.toHaveBeenCalled();
      expect(releaseAgentWorkRecordedMock).not.toHaveBeenCalled();
      expect(client.issue.update).not.toHaveBeenCalled();
      expect(client.escalationHandoff.upsert).not.toHaveBeenCalled();
    });

    it("refuses when a third agent holds the assignment", async () => {
      getLiveIssueLabelsMock.mockResolvedValue(["status/in-progress", "agent/alpha", "agent/gamma"]);
      const client = fakePrisma({ id: "issue-1", state: "open" });

      const result = await transfer(client);

      expect(result).toEqual({ applied: false, reason: "ownership-conflict" });
      expect(removeIssueLabelMock).not.toHaveBeenCalled();
      expect(addIssueLabelMock).not.toHaveBeenCalled();
      expect(releaseLeaseRecordedMock).not.toHaveBeenCalled();
      expect(client.issue.update).not.toHaveBeenCalled();
    });

    it("refuses when another agent holds a live lease on the issue", async () => {
      const client = fakePrisma(
        { id: "issue-1", state: "open" },
        { leases: [{ agentName: "gamma" }] },
      );

      const result = await transfer(client);

      expect(result).toEqual({ applied: false, reason: "foreign-claim" });
      expect(removeIssueLabelMock).not.toHaveBeenCalled();
      expect(releaseLeaseRecordedMock).not.toHaveBeenCalled();
      expect(client.issue.update).not.toHaveBeenCalled();
    });

    it("refuses when another agent holds an active work record", async () => {
      const client = fakePrisma(
        { id: "issue-1", state: "open" },
        { agentWork: [{ agentName: "gamma" }] },
      );

      const result = await transfer(client);

      expect(result).toEqual({ applied: false, reason: "foreign-claim" });
      expect(removeIssueLabelMock).not.toHaveBeenCalled();
      expect(releaseAgentWorkRecordedMock).not.toHaveBeenCalled();
    });

    it("releases only the reporting worker's claim records", async () => {
      const client = fakePrisma({ id: "issue-1", state: "open" });

      await transfer(client);

      expect(releaseLeaseRecordedMock).toHaveBeenCalledTimes(1);
      expect(releaseLeaseRecordedMock).toHaveBeenCalledWith("alpha", "issue-1", null, null);
      expect(releaseAgentWorkRecordedMock).toHaveBeenCalledTimes(1);
      expect(releaseAgentWorkRecordedMock).toHaveBeenCalledWith("alpha", "issue-1", []);
    });
  });

  describe("the cleanup fence (#1918 review)", () => {
    it("records the source's live claim as the cleanup fence when the transfer starts", async () => {
      // A NEW transfer records the source claim it is authorized to release —
      // the live lease row (id + claim token) and the active AgentWork ids —
      // on the hand-off row, and the cleanup fences to that recorded claim.
      const client = fakePrisma(
        { id: "issue-1", state: "open" },
        {
          leases: [{ agentName: "alpha", id: "lease-1", claimToken: "tok-1" }],
          agentWork: [{ agentName: "alpha", id: "work-1" }],
        },
      );

      await transfer(client);

      const plan = client.escalationHandoff.upsert.mock.calls[0][0].create;
      expect(plan.cleanupLeaseId).toBe("lease-1");
      expect(plan.cleanupClaimToken).toBe("tok-1");
      expect(plan.cleanupAgentWorkIds).toEqual(["work-1"]);
      expect(releaseLeaseRecordedMock).toHaveBeenCalledWith("alpha", "issue-1", "lease-1", "tok-1");
      expect(releaseAgentWorkRecordedMock).toHaveBeenCalledWith("alpha", "issue-1", ["work-1"]);
    });

    it("fences a same-identity retry to the recorded claim, never a fresh one (#1918 review)", async () => {
      // The finding's scenario: a same-identity transfer whose first attempt
      // released the original claim (lease-1/tok-1) and then died before the
      // final local transaction. The agent re-claimed (lease-2/tok-2) before
      // the retry. The retry keeps the ROW's recorded fence — it must never
      // re-read the live claim and delete the destination's fresh one.
      getLiveIssueLabelsMock.mockResolvedValue(["status/in-progress", "agent/alpha"]);
      const client = fakePrisma(
        { id: "issue-1", state: "open" },
        {
          handoff: {
            id: "handoff-1",
            issueId: "issue-1",
            sourceAgentName: "alpha",
            identity: "alpha",
            lane: "frontier",
            briefDigest: digestOf(BRIEF),
            reportKey: "key-1",
            state: "pending",
            pendingRemovals: [],
            incomingApplied: true,
            cleanupLeaseId: "lease-1",
            cleanupClaimToken: "tok-1",
            cleanupAgentWorkIds: ["work-1"],
            appliedAt: null,
            consumedAt: null,
          },
          leases: [{ agentName: "alpha", id: "lease-2", claimToken: "tok-2" }],
          agentWork: [{ agentName: "alpha", id: "work-2" }],
        },
      );

      const result = await transfer(client, { resumeOnly: true, reportKey: "key-1" });

      expect(result.applied).toBe(true);
      // The cleanup fences to the RECORDED claim; the fresh claim is not named.
      expect(releaseLeaseRecordedMock).toHaveBeenCalledWith("alpha", "issue-1", "lease-1", "tok-1");
      expect(releaseAgentWorkRecordedMock).toHaveBeenCalledWith("alpha", "issue-1", ["work-1"]);
    });

    it("records the new transfer's own fence when a replacement supersedes the row", async () => {
      // An existing row carries an OLD transfer's fence. A fresh escalation
      // (another brief, another report key) replaces it and must record ITS
      // OWN live claim as the fence, not inherit the old one.
      const client = fakePrisma(
        { id: "issue-1", state: "open" },
        {
          handoff: {
            id: "handoff-1",
            issueId: "issue-1",
            sourceAgentName: "alpha",
            identity: "beta",
            lane: "frontier",
            briefDigest: "a-different-escalation-digest",
            reportKey: "key-old",
            state: "pending",
            pendingRemovals: ["agent/alpha"],
            cleanupLeaseId: "lease-old",
            cleanupClaimToken: "tok-old",
            cleanupAgentWorkIds: ["work-old"],
            appliedAt: null,
            consumedAt: null,
          },
          leases: [{ agentName: "alpha", id: "lease-new", claimToken: "tok-new" }],
          agentWork: [{ agentName: "alpha", id: "work-new" }],
        },
      );

      await transfer(client, { reportKey: "key-new" });

      const plan = client.escalationHandoff.upsert.mock.calls[0][0].create;
      expect(plan.cleanupLeaseId).toBe("lease-new");
      expect(plan.cleanupClaimToken).toBe("tok-new");
      expect(plan.cleanupAgentWorkIds).toEqual(["work-new"]);
      expect(releaseLeaseRecordedMock).toHaveBeenCalledWith("alpha", "issue-1", "lease-new", "tok-new");
    });

    it("retires the replaced report's key in the replacement transaction (#1918 review)", async () => {
      // The finding's scenario: the first report's transfer stopped after its
      // pending-row write, and a FRESH report replaced that row and completed.
      // The replacement must retire the replaced report's key ATOMICALLY with
      // the row swap — otherwise the replaced report's retry finds a consumed
      // row of a newer epoch and, once the issue returns to its reporter,
      // re-transfers on the stale brief. The terminal answer lives on the
      // replaced report's dedupe row, which the report route replays.
      getLiveIssueLabelsMock.mockResolvedValue(["status/in-progress", "agent/alpha"]);
      const client = fakePrisma(
        { id: "issue-1", state: "open" },
        {
          handoff: {
            id: "handoff-1",
            issueId: "issue-1",
            sourceAgentName: "alpha",
            identity: "beta",
            lane: "frontier",
            briefDigest: digestOf(BRIEF),
            reportKey: "key-old",
            state: "pending",
            pendingRemovals: [],
            incomingApplied: false,
            appliedAt: null,
            consumedAt: null,
          },
        },
      );

      const result = await transfer(client, { reportKey: "key-new" });

      expect(result.applied).toBe(true);
      // The replaced report's key gets its TERMINAL answer...
      expect(client.agentReportDedupe.updateMany).toHaveBeenCalledWith({
        where: { agentName: "alpha", idempotencyKey: "key-old" },
        data: { escalationTransfer: { applied: false, reason: "superseded" } },
      });
      // ...in the SAME transaction as the row replacement, so neither can
      // commit without the other; the completion keeps its own transaction.
      const retirementIndex = client.agentReportDedupe.updateMany.mock.calls.findIndex(
        ([args]: any) => args.data?.escalationTransfer?.reason === "superseded",
      );
      expect(retirementIndex).toBe(0);
      expect(client.dedupeWriteTxs[retirementIndex]).not.toBeNull();
      expect(client.dedupeWriteTxs[retirementIndex]).toBe(client.handoffUpsertTxs[0]);
      expect(client.agentReportDedupe.updateMany).toHaveBeenLastCalledWith(
        expect.objectContaining({
          where: { agentName: "alpha", idempotencyKey: "key-new" },
        }),
      );
    });

    it("retires nothing when a resume rewrites its own epoch (#1918 review)", async () => {
      // The epoch-matched resume rewrites the SAME row: its report's key is
      // not superseded by anything, so no retirement fires — the only dedupe
      // write stays the completion.
      getLiveIssueLabelsMock.mockResolvedValue(["status/in-progress"]);
      const client = fakePrisma(
        { id: "issue-1", state: "open" },
        {
          handoff: {
            id: "handoff-1",
            issueId: "issue-1",
            sourceAgentName: "alpha",
            identity: "beta",
            lane: "frontier",
            briefDigest: digestOf(BRIEF),
            reportKey: "key-1",
            state: "pending",
            pendingRemovals: [],
            incomingApplied: false,
            appliedAt: null,
            consumedAt: null,
          },
        },
      );

      const result = await transfer(client, { resumeOnly: true, reportKey: "key-1" });

      expect(result.applied).toBe(true);
      expect(result.resumed).toBe(true);
      const superseded = client.agentReportDedupe.updateMany.mock.calls.some(
        ([args]: any) => args.data?.escalationTransfer?.reason === "superseded",
      );
      expect(superseded).toBe(false);
    });

    it("retires nothing when a replacement supersedes an APPLIED row (#1918 review)", async () => {
      // The applied row's owner already carries its terminal completion on
      // its own dedupe row: the replacement must not overwrite that answer.
      getLiveIssueLabelsMock.mockResolvedValue(["status/in-progress", "agent/alpha"]);
      const client = fakePrisma(
        { id: "issue-1", state: "open" },
        {
          handoff: {
            id: "handoff-1",
            issueId: "issue-1",
            sourceAgentName: "alpha",
            identity: "beta",
            lane: "frontier",
            briefDigest: digestOf(BRIEF),
            reportKey: "key-1",
            completedReportReceipts: [escalationReportReceipt("alpha", "key-1")],
            state: "applied",
            pendingRemovals: [],
            incomingApplied: true,
            appliedAt: new Date(),
            consumedAt: new Date(),
          },
        },
      );

      const result = await transfer(client, { reportKey: "key-2" });

      expect(result.applied).toBe(true);
      const superseded = client.agentReportDedupe.updateMany.mock.calls.some(
        ([args]: any) => args.data?.escalationTransfer?.reason === "superseded",
      );
      expect(superseded).toBe(false);
      expect(client.agentReportDedupe.updateMany).toHaveBeenCalledTimes(1);
    });
  });

  describe("the recoverable hand-off", () => {
    it("leaves a pending hand-off when the destination label cannot be added", async () => {
      // The add fails and NOTHING was removed: the forge still carries the
      // outgoing label, so a failed transfer never leaves the item unowned.
      getLiveIssueLabelsMock
        .mockResolvedValueOnce(["status/in-progress", "agent/alpha"])
        .mockResolvedValueOnce(["status/in-progress", "agent/alpha"]);
      addIssueLabelMock.mockRejectedValue(new Error("github is down"));
      const client = fakePrisma({ id: "issue-1", state: "open" });

      const result = await transfer(client);

      expect(result).toEqual({ applied: false, reason: "github-label-write-failed" });
      // No removal ran: the destination's label is the first write.
      expect(removeIssueLabelMock).not.toHaveBeenCalled();
      // The local mirror is NOT committed.
      expect(client.issue.update).not.toHaveBeenCalled();
      expect(client.issueLane.create).not.toHaveBeenCalled();
      expect(client.issueLifecycleEvent.create).not.toHaveBeenCalled();
      // The hand-off stays recoverable: the plan and the reconciled progress
      // both still owe the source label's removal, and the row no longer
      // claims an add the forge does not carry.
      const plan = client.escalationHandoff.upsert.mock.calls[0][0].create;
      expect(plan.pendingRemovals).toEqual(["agent/alpha"]);
      expect(plan.incomingApplied).toBe(false);
      const progress = client.escalationHandoff.update.mock.calls
        .map((call: any) => call[0].data)
        .filter((data: any) => data.pendingRemovals !== undefined)
        .at(-1);
      expect(progress).toEqual({
        pendingRemovals: ["agent/alpha"],
        incomingApplied: false,
        incomingAddAttempted: false,
      });
    });

    it("writes nothing to the forge when the anchor was lost", async () => {
      guardState.guardLost = true;
      const client = fakePrisma({ id: "issue-1", state: "open" });

      const result = await transfer(client);

      expect(result).toEqual({ applied: false, reason: "guard-lost" });
      expect(removeIssueLabelMock).not.toHaveBeenCalled();
      expect(addIssueLabelMock).not.toHaveBeenCalled();
      expect(client.issue.update).not.toHaveBeenCalled();
    });

    it("finishes a half-applied hand-off on the retry", async () => {
      // The outgoing label is already gone and the incoming one never landed.
      // The row records the removals as LANDED (the staged progress write
      // inside the write region), so their absence is this transfer's own
      // removal and not an operator's revoke.
      getLiveIssueLabelsMock.mockResolvedValue(["status/in-progress"]);
      const client = fakePrisma(
        { id: "issue-1", state: "open" },
        {
          handoff: {
            id: "handoff-1",
            issueId: "issue-1",
            sourceAgentName: "alpha",
            identity: "beta",
            lane: "frontier",
            briefDigest: digestOf(BRIEF),
            state: "pending",
            pendingRemovals: [],
            incomingApplied: false,
            appliedAt: null,
            consumedAt: null,
          },
        },
      );

      const result = await transfer(client, { resumeOnly: true });

      expect(result.applied).toBe(true);
      expect(result.resumed).toBe(true);
      // The removal already landed, so only the incoming label is written.
      expect(removeIssueLabelMock).not.toHaveBeenCalled();
      expect(addIssueLabelMock).toHaveBeenCalledWith("org/repo", 42, "agent/beta");
      expect(client.issueLifecycleEvent.create).toHaveBeenCalledTimes(1);
    });

    it("refuses a resume whose row still owes the source label's removal (#1918 review)", async () => {
      // The row still owes the source label's removal and NEVER attempted
      // one, so the label's absence is NOT this transfer's removal: somebody
      // else removed it. The assignment was revoked before the transfer wrote,
      // and the resume must not re-home the item on the escalation identity
      // over that decision.
      getLiveIssueLabelsMock.mockResolvedValue(["status/in-progress"]);
      const client = fakePrisma(
        { id: "issue-1", state: "open" },
        {
          handoff: {
            id: "handoff-1",
            issueId: "issue-1",
            sourceAgentName: "alpha",
            identity: "beta",
            lane: "frontier",
            briefDigest: digestOf(BRIEF),
            reportKey: "key-1",
            state: "pending",
            pendingRemovals: ["agent/alpha"],
            incomingApplied: false,
            appliedAt: null,
            consumedAt: null,
          },
        },
      );

      const result = await transfer(client, { resumeOnly: true, reportKey: "key-1" });

      expect(result).toEqual({ applied: false, reason: "assignment-revoked" });
      expect(removeIssueLabelMock).not.toHaveBeenCalled();
      expect(addIssueLabelMock).not.toHaveBeenCalled();
      expect(releaseLeaseRecordedMock).not.toHaveBeenCalled();
      expect(client.issue.update).not.toHaveBeenCalled();
      // #1918 review: the revoked hand-off is marked non-deliverable so the
      // former destination stops receiving an actionable brief for an issue
      // the operator took away.
      expect(client.escalationHandoff.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: "handoff-1" },
          data: expect.objectContaining({ state: "revoked", incomingApplied: false }),
        }),
      );
    });

    it("finishes a resume whose attempted removal landed but the progress write was lost (#1918 review)", async () => {
      // The transfer attempted the source label's removal and the removal
      // landed, but the process died before the progress write recorded it:
      // the row still owes the removal while the label is already gone. The
      // attempt marker is this transfer's OWN removal, not an operator's
      // revoke, so the resume completes the transfer instead of stranding
      // the issue between owners.
      getLiveIssueLabelsMock.mockResolvedValue(["status/in-progress", "agent/beta"]);
      const client = fakePrisma(
        { id: "issue-1", state: "open" },
        {
          handoff: {
            id: "handoff-1",
            issueId: "issue-1",
            sourceAgentName: "alpha",
            identity: "beta",
            lane: "frontier",
            briefDigest: digestOf(BRIEF),
            reportKey: "key-1",
            state: "pending",
            pendingRemovals: ["agent/alpha"],
            removalsAttempted: ["agent/alpha"],
            incomingAddAttempted: true,
            incomingApplied: true,
            appliedAt: null,
            consumedAt: null,
          },
        },
      );

      const result = await transfer(client, { resumeOnly: true, reportKey: "key-1" });

      expect(result.applied).toBe(true);
      expect(result.resumed).toBe(true);
      // Both labels are already in their final shape, so no forge write runs.
      expect(removeIssueLabelMock).not.toHaveBeenCalled();
      expect(addIssueLabelMock).not.toHaveBeenCalled();
      expect(client.issueLifecycleEvent.create).toHaveBeenCalledTimes(1);
    });

    it("redoes a removal the attempt marker shows never landed (#1918 review)", async () => {
      // The attempt marker is durable but the removal call itself never
      // landed (the process died between the two): the source label is still
      // live, so the resume re-attempts the removal and finishes the
      // transfer. The marker never suppresses a removal that is still owed.
      getLiveIssueLabelsMock.mockResolvedValue([
        "status/in-progress",
        "agent/alpha",
        "agent/beta",
      ]);
      const client = fakePrisma(
        { id: "issue-1", state: "open" },
        {
          handoff: {
            id: "handoff-1",
            issueId: "issue-1",
            sourceAgentName: "alpha",
            identity: "beta",
            lane: "frontier",
            briefDigest: digestOf(BRIEF),
            reportKey: "key-1",
            state: "pending",
            pendingRemovals: ["agent/alpha"],
            removalsAttempted: ["agent/alpha"],
            incomingAddAttempted: true,
            incomingApplied: true,
            appliedAt: null,
            consumedAt: null,
          },
        },
      );

      const result = await transfer(client, { resumeOnly: true, reportKey: "key-1" });

      expect(result.applied).toBe(true);
      expect(result.resumed).toBe(true);
      expect(removeIssueLabelMock).toHaveBeenCalledWith("org/repo", 42, "agent/alpha");
      // The destination's label is live, so it is not written twice.
      expect(addIssueLabelMock).not.toHaveBeenCalled();
    });

    it("re-adds a destination add whose attempt was recorded before the crash (#1918 review)", async () => {
      // The transfer recorded the add attempt and died before the forge call
      // landed. Because the add runs FIRST, the source label is still on the
      // issue: the row's unfinished add is this transfer's own work, so the
      // retry completes it instead of reading the missing destination label as
      // an operator's revoke and stranding the item with no owner.
      getLiveIssueLabelsMock.mockResolvedValue(["status/in-progress", "agent/alpha"]);
      const client = fakePrisma(
        { id: "issue-1", state: "open" },
        {
          handoff: {
            id: "handoff-1",
            issueId: "issue-1",
            sourceAgentName: "alpha",
            identity: "beta",
            lane: "frontier",
            briefDigest: digestOf(BRIEF),
            reportKey: "key-1",
            state: "pending",
            pendingRemovals: ["agent/alpha"],
            incomingAddAttempted: true,
            incomingApplied: false,
            appliedAt: null,
            consumedAt: null,
          },
        },
      );

      const result = await transfer(client, { resumeOnly: true, reportKey: "key-1" });

      expect(result.applied).toBe(true);
      expect(result.resumed).toBe(true);
      expect(addIssueLabelMock).toHaveBeenCalledWith("org/repo", 42, "agent/beta");
      expect(removeIssueLabelMock).toHaveBeenCalledWith("org/repo", 42, "agent/alpha");
      expect(client.issueLifecycleEvent.create).toHaveBeenCalledTimes(1);
    });

    it("finishes a resume whose crash left the add confirmed and the removal unattempted (#1918 review)", async () => {
      // The crash window between the staged progress write (the add landed)
      // and the removal-attempt marker: the row still owes the removal and
      // attempted nothing, and BOTH labels are live. The live source label is
      // what the row owes, so this is the transfer's own work, not a revoke,
      // and the retry performs the single removal left.
      getLiveIssueLabelsMock.mockResolvedValue([
        "status/in-progress",
        "agent/alpha",
        "agent/beta",
      ]);
      const client = fakePrisma(
        { id: "issue-1", state: "open" },
        {
          handoff: {
            id: "handoff-1",
            issueId: "issue-1",
            sourceAgentName: "alpha",
            identity: "beta",
            lane: "frontier",
            briefDigest: digestOf(BRIEF),
            reportKey: "key-1",
            state: "pending",
            pendingRemovals: ["agent/alpha"],
            removalsAttempted: [],
            incomingAddAttempted: true,
            incomingApplied: true,
            appliedAt: null,
            consumedAt: null,
          },
        },
      );

      const result = await transfer(client, { resumeOnly: true, reportKey: "key-1" });

      expect(result.applied).toBe(true);
      expect(result.resumed).toBe(true);
      expect(addIssueLabelMock).not.toHaveBeenCalled();
      expect(removeIssueLabelMock).toHaveBeenCalledWith("org/repo", 42, "agent/alpha");
      expect(client.issueLifecycleEvent.create).toHaveBeenCalledTimes(1);
    });

    it("keeps the landed add and the owed removal when the removal itself fails (#1918 review)", async () => {
      // The add landed and the removal did not: the reconciled progress records
      // the add as delivered and the removal as still owed, so the item is
      // owned on both sides and the retry only re-attempts the removal.
      getLiveIssueLabelsMock
        .mockResolvedValueOnce(["status/in-progress", "agent/alpha"])
        .mockResolvedValueOnce(["status/in-progress", "agent/alpha", "agent/beta"]);
      removeIssueLabelMock.mockRejectedValueOnce(new Error("github is down"));
      const firstClient = fakePrisma({ id: "issue-1", state: "open" });

      const first = await transfer(firstClient, { reportKey: "key-1" });

      expect(first).toEqual({ applied: false, reason: "github-label-write-failed" });
      expect(addIssueLabelMock).toHaveBeenCalledTimes(1);
      expect(firstClient.issue.update).not.toHaveBeenCalled();
      const updates = firstClient.escalationHandoff.update.mock.calls.map(
        (call: any) => call[0].data,
      );
      // The staged write after the add, then the reconciled failure record.
      expect(updates).toContainEqual({
        pendingRemovals: ["agent/alpha"],
        incomingApplied: true,
      });
      expect(updates.at(-1)).toEqual({
        pendingRemovals: ["agent/alpha"],
        incomingApplied: true,
        incomingAddAttempted: true,
      });

      getLiveIssueLabelsMock.mockResolvedValue([
        "status/in-progress",
        "agent/alpha",
        "agent/beta",
      ]);
      const retryClient = fakePrisma(
        { id: "issue-1", state: "open" },
        {
          handoff: {
            id: "handoff-1",
            issueId: "issue-1",
            sourceAgentName: "alpha",
            identity: "beta",
            lane: "frontier",
            briefDigest: digestOf(BRIEF),
            reportKey: "key-1",
            state: "pending",
            pendingRemovals: ["agent/alpha"],
            removalsAttempted: ["agent/alpha"],
            incomingAddAttempted: true,
            incomingApplied: true,
            appliedAt: null,
            consumedAt: null,
          },
        },
      );

      const retry = await transfer(retryClient, { resumeOnly: true, reportKey: "key-1" });

      expect(retry.applied).toBe(true);
      expect(retry.resumed).toBe(true);
      // The add already landed, so it is never written twice; the removal runs
      // once more and completes the transfer.
      expect(addIssueLabelMock).toHaveBeenCalledTimes(1);
      expect(removeIssueLabelMock).toHaveBeenCalledTimes(2);
      expect(removeIssueLabelMock).toHaveBeenLastCalledWith("org/repo", 42, "agent/alpha");
    });

    it("refuses a resume whose unconfirmed add coincides with a missing source label (#1918 review)", async () => {
      // The same unconfirmed add, but the source label is gone too while the
      // row still owes its removal and never attempted one. The transfer never
      // reaches the removals before the add lands, so the source label's
      // absence is the operator's doing: the resume must not re-home the item.
      getLiveIssueLabelsMock.mockResolvedValue(["status/in-progress"]);
      const client = fakePrisma(
        { id: "issue-1", state: "open" },
        {
          handoff: {
            id: "handoff-1",
            issueId: "issue-1",
            sourceAgentName: "alpha",
            identity: "beta",
            lane: "frontier",
            briefDigest: digestOf(BRIEF),
            reportKey: "key-1",
            state: "pending",
            pendingRemovals: ["agent/alpha"],
            incomingAddAttempted: true,
            incomingApplied: false,
            appliedAt: null,
            consumedAt: null,
          },
        },
      );

      const result = await transfer(client, { resumeOnly: true, reportKey: "key-1" });

      expect(result).toEqual({ applied: false, reason: "assignment-revoked" });
      expect(addIssueLabelMock).not.toHaveBeenCalled();
      expect(removeIssueLabelMock).not.toHaveBeenCalled();
      expect(releaseLeaseRecordedMock).not.toHaveBeenCalled();
      expect(client.issue.update).not.toHaveBeenCalled();
    });

    it("re-adds the destination label when a failed add cleared the attempt marker (#1918 review)", async () => {
      // The add call itself failed, so recordRemainingProgress cleared the
      // attempt marker: the destination label never landed and no operator was
      // involved, and the source label is still live. The resume must still
      // finish the transfer, not read the absence as a revoke.
      getLiveIssueLabelsMock.mockResolvedValue(["status/in-progress", "agent/alpha"]);
      const client = fakePrisma(
        { id: "issue-1", state: "open" },
        {
          handoff: {
            id: "handoff-1",
            issueId: "issue-1",
            sourceAgentName: "alpha",
            identity: "beta",
            lane: "frontier",
            briefDigest: digestOf(BRIEF),
            reportKey: "key-1",
            state: "pending",
            pendingRemovals: ["agent/alpha"],
            removalsAttempted: [],
            incomingAddAttempted: false,
            incomingApplied: false,
            appliedAt: null,
            consumedAt: null,
          },
        },
      );

      const result = await transfer(client, { resumeOnly: true, reportKey: "key-1" });

      expect(result.applied).toBe(true);
      expect(result.resumed).toBe(true);
      expect(addIssueLabelMock).toHaveBeenCalledWith("org/repo", 42, "agent/beta");
      expect(removeIssueLabelMock).toHaveBeenCalledWith("org/repo", 42, "agent/alpha");
    });

    it("does not re-spend a consumed hand-off when the same report resumes (#1918 review)", async () => {
      // The forge writes landed and the destination claimed the item (the
      // consumption mark is set), but the transfer's final local transaction
      // failed. The same report's retry resumes the transfer; it must NOT
      // clear the consumption mark, or the brief becomes deliverable again to
      // an identity that already acquired the claim.
      getLiveIssueLabelsMock.mockResolvedValue(["status/in-progress", "agent/beta"]);
      const client = fakePrisma(
        { id: "issue-1", state: "open" },
        {
          handoff: {
            id: "handoff-1",
            issueId: "issue-1",
            sourceAgentName: "alpha",
            identity: "beta",
            lane: "frontier",
            briefDigest: digestOf(BRIEF),
            reportKey: "key-1",
            state: "pending",
            pendingRemovals: [],
            removalsAttempted: ["agent/alpha"],
            incomingAddAttempted: true,
            incomingApplied: true,
            appliedAt: null,
            consumedAt: new Date(),
          },
        },
      );

      const result = await transfer(client, { resumeOnly: true, reportKey: "key-1" });

      expect(result.applied).toBe(true);
      expect(result.resumed).toBe(true);
      // The destination label already landed, so no forge add runs again.
      expect(addIssueLabelMock).not.toHaveBeenCalled();
      // The resume's write PRESERVES consumedAt (undefined => Prisma keeps it).
      const update = client.escalationHandoff.upsert.mock.calls[0][0].update;
      expect(update.consumedAt).toBeUndefined();
    });

    it("leaves the removal owed when the add fails, and the retry finishes both writes (#1918 review)", async () => {
      // The add failed FIRST, so nothing was removed: the reconciled progress
      // still owes the source label's removal and no longer claims an add the
      // forge does not carry. The retry of the same report adds the
      // destination label, then performs the one removal it owes.
      getLiveIssueLabelsMock
        .mockResolvedValueOnce(["status/in-progress", "agent/alpha"])
        .mockResolvedValueOnce(["status/in-progress", "agent/alpha"]);
      addIssueLabelMock.mockRejectedValueOnce(new Error("github is down"));
      const firstClient = fakePrisma({ id: "issue-1", state: "open" });

      const first = await transfer(firstClient, { reportKey: "key-1" });

      expect(first).toEqual({ applied: false, reason: "github-label-write-failed" });
      expect(removeIssueLabelMock).not.toHaveBeenCalled();
      const updates = firstClient.escalationHandoff.update.mock.calls.map(
        (call: any) => call[0].data,
      );
      expect(updates).toContainEqual({
        pendingRemovals: ["agent/alpha"],
        incomingApplied: false,
        incomingAddAttempted: false,
      });

      getLiveIssueLabelsMock.mockResolvedValue(["status/in-progress", "agent/alpha"]);
      const retryClient = fakePrisma(
        { id: "issue-1", state: "open" },
        {
          handoff: {
            id: "handoff-1",
            issueId: "issue-1",
            sourceAgentName: "alpha",
            identity: "beta",
            lane: "frontier",
            briefDigest: digestOf(BRIEF),
            reportKey: "key-1",
            state: "pending",
            pendingRemovals: ["agent/alpha"],
            removalsAttempted: [],
            incomingAddAttempted: false,
            incomingApplied: false,
            appliedAt: null,
            consumedAt: null,
          },
        },
      );

      const retry = await transfer(retryClient, { resumeOnly: true, reportKey: "key-1" });

      expect(retry.applied).toBe(true);
      expect(retry.resumed).toBe(true);
      // The failed attempt removed nothing, so the retry performs the single
      // removal the transfer owes.
      expect(removeIssueLabelMock).toHaveBeenCalledTimes(1);
      expect(removeIssueLabelMock).toHaveBeenCalledWith("org/repo", 42, "agent/alpha");
      expect(addIssueLabelMock).toHaveBeenLastCalledWith("org/repo", 42, "agent/beta");
    });

    it("records the removal attempt before the forge call (#1918 review)", async () => {
      // The marker must be durable BEFORE the removal call: a crash between
      // the two is the only window the marker closes, so the ordering is the
      // contract.
      const client = fakePrisma({ id: "issue-1", state: "open" });

      await transfer(client, { reportKey: "key-1" });

      const attempt = client.escalationHandoff.update.mock.calls
        .map((call: any) => call[0].data)
        .find((data: any) => data.removalsAttempted !== undefined);
      expect(attempt).toEqual({ removalsAttempted: ["agent/alpha"] });
      const attemptOrder = client.escalationHandoff.update.mock.invocationCallOrder[
        client.escalationHandoff.update.mock.calls.findIndex(
          (call: any) => call[0].data.removalsAttempted !== undefined,
        )
      ];
      expect(attemptOrder).toBeLessThan(removeIssueLabelMock.mock.invocationCallOrder[0]);
    });

    it("finishes a resume whose add landed but whose confirmation write was lost (#1918 review)", async () => {
      // The add landed even though the row does not record it as applied (the
      // confirmation write was lost): the resume completes the transfer WITHOUT
      // re-adding the label, and performs the removal it still owes. The live
      // source label proves nobody revoked the assignment in between.
      getLiveIssueLabelsMock.mockResolvedValue([
        "status/in-progress",
        "agent/alpha",
        "agent/beta",
      ]);
      const client = fakePrisma(
        { id: "issue-1", state: "open" },
        {
          handoff: {
            id: "handoff-1",
            issueId: "issue-1",
            sourceAgentName: "alpha",
            identity: "beta",
            lane: "frontier",
            briefDigest: digestOf(BRIEF),
            reportKey: "key-1",
            state: "pending",
            pendingRemovals: ["agent/alpha"],
            incomingAddAttempted: true,
            incomingApplied: false,
            appliedAt: null,
            consumedAt: null,
          },
        },
      );

      const result = await transfer(client, { resumeOnly: true, reportKey: "key-1" });

      expect(result.applied).toBe(true);
      expect(result.resumed).toBe(true);
      expect(addIssueLabelMock).not.toHaveBeenCalled();
      expect(removeIssueLabelMock).toHaveBeenCalledWith("org/repo", 42, "agent/alpha");
      expect(client.issueLifecycleEvent.create).toHaveBeenCalledTimes(1);
    });

    it("converges a resume whose destination label is live while the source was removed by hand (#1918 review)", async () => {
      // The destination's label is on the forge and the source's is gone, so
      // the item already sits with the escalation identity: the resume records
      // that truth (no forge write is derived from the live labels) instead of
      // refusing on a revoke it did not cause.
      getLiveIssueLabelsMock.mockResolvedValue(["status/in-progress", "agent/beta"]);
      const client = fakePrisma(
        { id: "issue-1", state: "open" },
        {
          handoff: {
            id: "handoff-1",
            issueId: "issue-1",
            sourceAgentName: "alpha",
            identity: "beta",
            lane: "frontier",
            briefDigest: digestOf(BRIEF),
            reportKey: "key-1",
            state: "pending",
            pendingRemovals: ["agent/alpha"],
            incomingApplied: false,
            appliedAt: null,
            consumedAt: null,
          },
        },
      );

      const result = await transfer(client, { resumeOnly: true, reportKey: "key-1" });

      expect(result.applied).toBe(true);
      expect(result.resumed).toBe(true);
      expect(addIssueLabelMock).not.toHaveBeenCalled();
      expect(removeIssueLabelMock).not.toHaveBeenCalled();
      expect(client.issueLifecycleEvent.create).toHaveBeenCalledTimes(1);
    });

    it("runs the full transfer when the retried report never started one", async () => {
      // #1918 review: the first attempt died before the durable write (the
      // issue was busy), so there is no row. The retry carries the same key
      // and must TRANSFER, not return "no-pending-transfer" forever.
      const client = fakePrisma({ id: "issue-1", state: "open" });

      const result = await transfer(client, { resumeOnly: true, reportKey: "key-1" });

      expect(result.applied).toBe(true);
      expect(result.resumed).toBe(false);
      expect(removeIssueLabelMock).toHaveBeenCalledWith("org/repo", 42, "agent/alpha");
      expect(addIssueLabelMock).toHaveBeenCalledWith("org/repo", 42, "agent/beta");
      const plan = client.escalationHandoff.upsert.mock.calls[0][0].create;
      expect(plan.reportKey).toBe("key-1");
    });

    it("refuses an older report's duplicate against a newer report's pending hand-off", async () => {
      // #1918 review: the pending row belongs to a NEWER report of the SAME
      // escalation (same brief, same agent). The older report's duplicate
      // must not resume it: the proof skip belongs to the report that WROTE
      // the row, and resuming would also overwrite the newer report's epoch
      // so that report could no longer recover or replay its own transfer.
      const client = fakePrisma(
        { id: "issue-1", state: "open" },
        {
          handoff: {
            id: "handoff-1",
            issueId: "issue-1",
            sourceAgentName: "alpha",
            identity: "beta",
            lane: "frontier",
            briefDigest: digestOf(BRIEF),
            reportKey: "key-2",
            state: "pending",
            pendingRemovals: [],
            incomingApplied: false,
            appliedAt: null,
            consumedAt: null,
          },
        },
      );

      const result = await transfer(client, { resumeOnly: true, reportKey: "key-1" });

      expect(result).toEqual({ applied: false, reason: "no-pending-transfer" });
      expect(addIssueLabelMock).not.toHaveBeenCalled();
      expect(removeIssueLabelMock).not.toHaveBeenCalled();
      expect(client.escalationHandoff.upsert).not.toHaveBeenCalled();
      expect(client.issue.update).not.toHaveBeenCalled();
    });

    it("re-proves ownership for a fresh escalation over another report's pending hand-off", async () => {
      // Without the resume the older report is an ordinary escalation: it
      // must show the live `agent/<name>` label, and a refusal must not
      // touch the newer row's epoch.
      getLiveIssueLabelsMock.mockResolvedValue(["status/in-progress", "agent/beta"]);
      const client = fakePrisma(
        { id: "issue-1", state: "open" },
        {
          handoff: {
            id: "handoff-1",
            issueId: "issue-1",
            sourceAgentName: "alpha",
            identity: "beta",
            lane: "frontier",
            briefDigest: digestOf(BRIEF),
            reportKey: "key-2",
            state: "pending",
            pendingRemovals: [],
            incomingApplied: false,
            appliedAt: null,
            consumedAt: null,
          },
        },
      );

      const result = await transfer(client, { reportKey: "key-1" });

      expect(result).toEqual({ applied: false, reason: "not-assigned" });
      expect(addIssueLabelMock).not.toHaveBeenCalled();
      expect(removeIssueLabelMock).not.toHaveBeenCalled();
      expect(client.escalationHandoff.upsert).not.toHaveBeenCalled();
    });

    it("finishes its own pending hand-off when the retry carries the matching key", async () => {
      // The epoch-matched resume stays available: the report that wrote the
      // row may still finish the transfer it started. The row records the
      // removals as landed, so the missing source label is this transfer's
      // own removal.
      getLiveIssueLabelsMock.mockResolvedValue(["status/in-progress"]);
      const client = fakePrisma(
        { id: "issue-1", state: "open" },
        {
          handoff: {
            id: "handoff-1",
            issueId: "issue-1",
            sourceAgentName: "alpha",
            identity: "beta",
            lane: "frontier",
            briefDigest: digestOf(BRIEF),
            reportKey: "key-1",
            state: "pending",
            pendingRemovals: [],
            incomingApplied: false,
            appliedAt: null,
            consumedAt: null,
          },
        },
      );

      const result = await transfer(client, { resumeOnly: true, reportKey: "key-1" });

      expect(result.applied).toBe(true);
      expect(result.resumed).toBe(true);
      expect(addIssueLabelMock).toHaveBeenCalledWith("org/repo", 42, "agent/beta");
    });

    it("refuses a retry whose key matches no hand-off of this escalation", async () => {
      // The row belongs to a DIFFERENT escalation: this report's retry must
      // not supersede it.
      const client = fakePrisma(
        { id: "issue-1", state: "open" },
        {
          handoff: {
            id: "handoff-1",
            issueId: "issue-1",
            sourceAgentName: "alpha",
            identity: "beta",
            lane: "frontier",
            briefDigest: "some-other-digest",
            reportKey: "key-9",
            state: "pending",
            pendingRemovals: [],
            incomingApplied: false,
            appliedAt: null,
            consumedAt: null,
          },
        },
      );

      const result = await transfer(client, { resumeOnly: true, reportKey: "key-1" });

      expect(result).toEqual({ applied: false, reason: "no-pending-transfer" });
      expect(addIssueLabelMock).not.toHaveBeenCalled();
      expect(client.issue.update).not.toHaveBeenCalled();
    });

    it("does not touch the forge again when the report replays its own applied hand-off", async () => {
      const client = fakePrisma(
        { id: "issue-1", state: "open" },
        {
          handoff: {
            id: "handoff-1",
            issueId: "issue-1",
            sourceAgentName: "alpha",
            identity: "beta",
            lane: "frontier",
            briefDigest: digestOf(BRIEF),
            reportKey: "key-1",
            state: "applied",
            pendingRemovals: [],
            incomingApplied: true,
            appliedAt: new Date(),
            consumedAt: null,
          },
        },
      );

      const result = await transfer(client, { resumeOnly: true, reportKey: "key-1" });

      expect(result.applied).toBe(true);
      expect(result.resumed).toBe(true);
      expect(addIssueLabelMock).not.toHaveBeenCalled();
      expect(removeIssueLabelMock).not.toHaveBeenCalled();
      expect(client.issue.update).not.toHaveBeenCalled();
      expect(client.escalationHandoff.upsert).not.toHaveBeenCalled();
    });

    it("re-transfers the same brief escalated again under a fresh key", async () => {
      // #1918 review: the operator gave the item back to the original worker
      // and the worker escalated the same unresolved question again. The
      // applied hand-off of the earlier report must NOT swallow this as a
      // replay: it is a new transfer with a new event and a new brief.
      const client = fakePrisma(
        { id: "issue-1", state: "open" },
        {
          handoff: {
            id: "handoff-1",
            issueId: "issue-1",
            sourceAgentName: "alpha",
            identity: "beta",
            lane: "frontier",
            briefDigest: digestOf(BRIEF),
            reportKey: "key-1",
            state: "applied",
            pendingRemovals: [],
            incomingApplied: true,
            appliedAt: new Date(),
            consumedAt: new Date(),
          },
        },
      );

      const result = await transfer(client, { reportKey: "key-2" });

      expect(result.applied).toBe(true);
      expect(result.resumed).toBe(false);
      expect(removeIssueLabelMock).toHaveBeenCalledWith("org/repo", 42, "agent/alpha");
      expect(addIssueLabelMock).toHaveBeenCalledWith("org/repo", 42, "agent/beta");
      expect(client.issueLifecycleEvent.create).toHaveBeenCalledTimes(1);
      const plan = client.escalationHandoff.upsert.mock.calls[0][0].create;
      expect(plan.reportKey).toBe("key-2");
      expect(plan.state).toBe("pending");
    });

    it("re-proves ownership for a fresh escalation over an applied hand-off", async () => {
      // The proof skip belongs to an INCOMPLETE resume only: a fresh key on
      // an applied row must still show the live `agent/<name>` label.
      getLiveIssueLabelsMock.mockResolvedValue(["status/in-progress", "agent/beta"]);
      const client = fakePrisma(
        { id: "issue-1", state: "open" },
        {
          handoff: {
            id: "handoff-1",
            issueId: "issue-1",
            sourceAgentName: "alpha",
            identity: "beta",
            lane: "frontier",
            briefDigest: digestOf(BRIEF),
            reportKey: "key-1",
            state: "applied",
            pendingRemovals: [],
            incomingApplied: true,
            appliedAt: new Date(),
            consumedAt: null,
          },
        },
      );

      const result = await transfer(client, { reportKey: "key-2" });

      expect(result).toEqual({ applied: false, reason: "not-assigned" });
      expect(removeIssueLabelMock).not.toHaveBeenCalled();
      expect(addIssueLabelMock).not.toHaveBeenCalled();
      expect(client.issue.update).not.toHaveBeenCalled();
    });

    it("re-runs the full transfer for a retry whose own write never landed behind an applied row", async () => {
      // #1918 review: the fresh report recorded its run but hit `issue-busy`
      // BEFORE replacing the earlier report's applied row. Every later retry
      // used to answer "no-pending-transfer" forever. The retry still holds
      // the live `agent/alpha` label, so it re-proves ownership and starts
      // its own transfer against the spent row.
      const client = fakePrisma(
        { id: "issue-1", state: "open" },
        {
          handoff: {
            id: "handoff-1",
            issueId: "issue-1",
            sourceAgentName: "alpha",
            identity: "beta",
            lane: "frontier",
            briefDigest: digestOf(BRIEF),
            reportKey: "key-2",
            state: "applied",
            pendingRemovals: [],
            incomingApplied: true,
            appliedAt: new Date(),
            consumedAt: null,
          },
        },
      );

      const result = await transfer(client, { resumeOnly: true, reportKey: "key-1" });

      expect(result.applied).toBe(true);
      expect(result.resumed).toBe(false);
      expect(removeIssueLabelMock).toHaveBeenCalledWith("org/repo", 42, "agent/alpha");
      expect(addIssueLabelMock).toHaveBeenCalledWith("org/repo", 42, "agent/beta");
      expect(client.issueLifecycleEvent.create).toHaveBeenCalledTimes(1);
      const plan = client.escalationHandoff.upsert.mock.calls[0][0].create;
      expect(plan.reportKey).toBe("key-1");
      expect(plan.state).toBe("pending");
    });

    it("replays a completed report whose applied row a newer escalation replaced", async () => {
      // #1918 review: report key-1 transferred and went APPLIED; key-2's newer
      // escalation then replaced the row, and the operator gave the issue
      // back to alpha. The OLD report's retry finds its own live label and
      // must replay — re-running it would spend the new claim on the stale
      // brief and re-emit the old escalation event.
      getLiveIssueLabelsMock.mockResolvedValue(["status/in-progress", "agent/alpha"]);
      const client = fakePrisma(
        { id: "issue-1", state: "open" },
        {
          handoff: {
            id: "handoff-1",
            issueId: "issue-1",
            sourceAgentName: "alpha",
            identity: "beta",
            lane: "frontier",
            briefDigest: digestOf({ ...BRIEF, decisionNeeded: "a newer question" }),
            reportKey: "key-2",
            completedReportReceipts: [
              escalationReportReceipt("alpha", "key-1"),
              escalationReportReceipt("alpha", "key-2"),
            ],
            state: "applied",
            pendingRemovals: [],
            incomingApplied: true,
            appliedAt: new Date(),
            consumedAt: null,
          },
        },
      );

      const result = await transfer(client, { resumeOnly: true, reportKey: "key-1" });

      expect(result.applied).toBe(true);
      expect(result.resumed).toBe(true);
      expect(removeIssueLabelMock).not.toHaveBeenCalled();
      expect(addIssueLabelMock).not.toHaveBeenCalled();
      expect(client.escalationHandoff.upsert).not.toHaveBeenCalled();
      expect(client.escalationHandoff.update).not.toHaveBeenCalled();
      expect(client.issueLifecycleEvent.create).not.toHaveBeenCalled();
      expect(client.issue.update).not.toHaveBeenCalled();
    });

    it("records the report's receipt on completion and carries it across a replacement", async () => {
      const carried = escalationReportReceipt("alpha", "key-1");
      const client = fakePrisma(
        { id: "issue-1", state: "open" },
        {
          handoff: {
            id: "handoff-1",
            issueId: "issue-1",
            sourceAgentName: "alpha",
            identity: "beta",
            lane: "frontier",
            briefDigest: digestOf(BRIEF),
            reportKey: "key-1",
            completedReportReceipts: [carried],
            state: "applied",
            pendingRemovals: [],
            incomingApplied: true,
            appliedAt: new Date(),
            consumedAt: null,
          },
        },
      );

      // A fresh escalation of the same brief is a NEW transfer (#1918): its
      // durable write carries the earlier receipt, and its own receipt lands
      // with the applied mark.
      const result = await transfer(client, { reportKey: "key-2" });

      expect(result.applied).toBe(true);
      expect(result.resumed).toBe(false);
      const plan = client.escalationHandoff.upsert.mock.calls[0][0].create;
      expect(plan.completedReportReceipts).toEqual([carried]);
      const applied = client.escalationHandoff.update.mock.calls.at(-1)?.[0].data;
      expect(applied.completedReportReceipts).toEqual([
        carried,
        escalationReportReceipt("alpha", "key-2"),
      ]);
    });

    it("does not let another agent reuse a receipt for the same key string", async () => {
      // Idempotency keys are unique only PER AGENT: alpha's report under
      // "key-1" never completed even though gamma completed one under the
      // same string — alpha's retry must still transfer, not replay.
      getLiveIssueLabelsMock.mockResolvedValue(["status/in-progress", "agent/alpha"]);
      const client = fakePrisma(
        { id: "issue-1", state: "open" },
        {
          handoff: {
            id: "handoff-1",
            issueId: "issue-1",
            sourceAgentName: "gamma",
            identity: "beta",
            lane: "frontier",
            briefDigest: digestOf(BRIEF),
            reportKey: "key-1",
            completedReportReceipts: [escalationReportReceipt("gamma", "key-1")],
            state: "applied",
            pendingRemovals: [],
            incomingApplied: true,
            appliedAt: new Date(),
            consumedAt: null,
          },
        },
      );

      const result = await transfer(client, { resumeOnly: true, reportKey: "key-1" });

      expect(result.applied).toBe(true);
      expect(result.resumed).toBe(false);
      expect(removeIssueLabelMock).toHaveBeenCalledWith("org/repo", 42, "agent/alpha");
      expect(addIssueLabelMock).toHaveBeenCalledWith("org/repo", 42, "agent/beta");
    });

    it("refuses a retry against another report's applied row when its own claim is gone", async () => {
      // The recovery re-proves, it does not assume: a retry whose worker no
      // longer holds the live `agent/<name>` label writes nothing at all —
      // the earlier report's applied row survives untouched.
      getLiveIssueLabelsMock.mockResolvedValue(["status/in-progress", "agent/beta"]);
      const client = fakePrisma(
        { id: "issue-1", state: "open" },
        {
          handoff: {
            id: "handoff-1",
            issueId: "issue-1",
            sourceAgentName: "alpha",
            identity: "beta",
            lane: "frontier",
            briefDigest: digestOf(BRIEF),
            reportKey: "key-2",
            state: "applied",
            pendingRemovals: [],
            incomingApplied: true,
            appliedAt: new Date(),
            consumedAt: null,
          },
        },
      );

      const result = await transfer(client, { resumeOnly: true, reportKey: "key-1" });

      expect(result).toEqual({ applied: false, reason: "not-assigned" });
      expect(addIssueLabelMock).not.toHaveBeenCalled();
      expect(removeIssueLabelMock).not.toHaveBeenCalled();
      expect(client.escalationHandoff.upsert).not.toHaveBeenCalled();
      expect(client.issue.update).not.toHaveBeenCalled();
    });

    it("refuses an applied-row retry while another agent holds a live claim", async () => {
      // The recovery's proof chain is the full one: a live foreign lease
      // refuses the retry and leaves the earlier report's applied row intact.
      const client = fakePrisma(
        { id: "issue-1", state: "open" },
        {
          leases: [{ agentName: "delta" }],
          handoff: {
            id: "handoff-1",
            issueId: "issue-1",
            sourceAgentName: "alpha",
            identity: "beta",
            lane: "frontier",
            briefDigest: digestOf(BRIEF),
            reportKey: "key-2",
            state: "applied",
            pendingRemovals: [],
            incomingApplied: true,
            appliedAt: new Date(),
            consumedAt: null,
          },
        },
      );

      const result = await transfer(client, { resumeOnly: true, reportKey: "key-1" });

      expect(result).toEqual({ applied: false, reason: "foreign-claim" });
      expect(addIssueLabelMock).not.toHaveBeenCalled();
      expect(removeIssueLabelMock).not.toHaveBeenCalled();
      expect(client.escalationHandoff.upsert).not.toHaveBeenCalled();
      expect(client.issue.update).not.toHaveBeenCalled();
    });

    it("refuses a resumed hand-off when a third agent took the issue", async () => {
      // #1918 review: the row still owes the source label's removal and the
      // source label is gone, so the assignment was revoked before the
      // transfer wrote — the resume refuses before it can re-home the item.
      getLiveIssueLabelsMock.mockResolvedValue(["status/in-progress", "agent/delta"]);
      const client = fakePrisma(
        { id: "issue-1", state: "open" },
        {
          handoff: {
            id: "handoff-1",
            issueId: "issue-1",
            sourceAgentName: "alpha",
            identity: "beta",
            lane: "frontier",
            briefDigest: digestOf(BRIEF),
            state: "pending",
            pendingRemovals: ["agent/alpha"],
            incomingApplied: false,
            appliedAt: null,
            consumedAt: null,
          },
        },
      );

      const result = await transfer(client, { resumeOnly: true });

      expect(result).toEqual({ applied: false, reason: "assignment-revoked" });
      expect(removeIssueLabelMock).not.toHaveBeenCalled();
      expect(addIssueLabelMock).not.toHaveBeenCalled();
    });

    it("refuses a resumed hand-off when a third agent took the item after the removals landed", async () => {
      // The removals landed, so the missing source label is this transfer's
      // own removal and the revoke fence does not fire: the third agent's
      // assignment is what refuses the resume.
      getLiveIssueLabelsMock.mockResolvedValue(["status/in-progress", "agent/delta"]);
      const client = fakePrisma(
        { id: "issue-1", state: "open" },
        {
          handoff: {
            id: "handoff-1",
            issueId: "issue-1",
            sourceAgentName: "alpha",
            identity: "beta",
            lane: "frontier",
            briefDigest: digestOf(BRIEF),
            state: "pending",
            pendingRemovals: [],
            incomingApplied: false,
            appliedAt: null,
            consumedAt: null,
          },
        },
      );

      const result = await transfer(client, { resumeOnly: true });

      expect(result).toEqual({ applied: false, reason: "ownership-conflict" });
      expect(removeIssueLabelMock).not.toHaveBeenCalled();
      expect(addIssueLabelMock).not.toHaveBeenCalled();
    });

    it("refuses a resume once an operator unassigned the destination (#1918 review)", async () => {
      // The forge writes all landed and the local completion transaction died,
      // so the row is pending with the progress "both sides landed". An
      // operator then removed the destination's label. Replaying the original
      // report must NOT reinstall that label over the operator's decision.
      getLiveIssueLabelsMock.mockResolvedValue(["status/in-progress"]);
      const client = fakePrisma(
        { id: "issue-1", state: "open" },
        {
          handoff: {
            id: "handoff-1",
            issueId: "issue-1",
            sourceAgentName: "alpha",
            identity: "beta",
            lane: "frontier",
            briefDigest: digestOf(BRIEF),
            reportKey: "key-1",
            state: "pending",
            pendingRemovals: [],
            incomingApplied: true,
            appliedAt: null,
            consumedAt: null,
          },
        },
      );

      const result = await transfer(client, { resumeOnly: true, reportKey: "key-1" });

      expect(result).toEqual({ applied: false, reason: "assignment-revoked" });
      expect(addIssueLabelMock).not.toHaveBeenCalled();
      expect(removeIssueLabelMock).not.toHaveBeenCalled();
      expect(releaseLeaseRecordedMock).not.toHaveBeenCalled();
      expect(client.issue.update).not.toHaveBeenCalled();
    });

    it("refuses a resume once the item was handed back to the original worker (#1918 review)", async () => {
      // The row's progress says the source removal already landed, so a live
      // source label means somebody re-granted it AFTER the transfer's forge
      // writes — not that the removal is still owed.
      getLiveIssueLabelsMock.mockResolvedValue([
        "status/in-progress",
        "agent/beta",
        "agent/alpha",
      ]);
      const client = fakePrisma(
        { id: "issue-1", state: "open" },
        {
          handoff: {
            id: "handoff-1",
            issueId: "issue-1",
            sourceAgentName: "alpha",
            identity: "beta",
            lane: "frontier",
            briefDigest: digestOf(BRIEF),
            reportKey: "key-1",
            state: "pending",
            pendingRemovals: [],
            incomingApplied: true,
            appliedAt: null,
            consumedAt: null,
          },
        },
      );

      const result = await transfer(client, { resumeOnly: true, reportKey: "key-1" });

      expect(result).toEqual({ applied: false, reason: "assignment-revoked" });
      expect(removeIssueLabelMock).not.toHaveBeenCalled();
      expect(addIssueLabelMock).not.toHaveBeenCalled();
    });

    it("finishes a same-identity lane move on retry instead of revoking it (#1918 review)", async () => {
      // An operator may map a target onto the REPORTING identity: the item
      // changes lanes but keeps its owner, so the transfer planned no
      // source-label removal. When the local completion transaction died, the
      // shared label is still live — the expected state, not a re-grant. The
      // retry must finish the lane move, not terminally revoke an unchanged
      // assignment.
      getLiveIssueLabelsMock.mockResolvedValue(["status/in-progress", "agent/alpha"]);
      const client = fakePrisma(
        { id: "issue-1", state: "open" },
        {
          handoff: {
            id: "handoff-1",
            issueId: "issue-1",
            sourceAgentName: "alpha",
            identity: "alpha",
            lane: "frontier",
            briefDigest: digestOf(BRIEF),
            reportKey: "key-1",
            state: "pending",
            pendingRemovals: [],
            incomingApplied: true,
            appliedAt: null,
            consumedAt: null,
          },
        },
      );

      const result = await transfer(client, {
        resumeOnly: true,
        reportKey: "key-1",
        target: { target: "design-review-lane", lane: "frontier", identity: "alpha" },
      });

      expect(result).toEqual({
        applied: true,
        lane: "frontier",
        identity: "alpha",
        outgoingAgent: "alpha",
        resumed: true,
      });
      // No forge write is owed: the shared label already carries both sides.
      expect(addIssueLabelMock).not.toHaveBeenCalled();
      expect(removeIssueLabelMock).not.toHaveBeenCalled();
      expect(client.issue.update).toHaveBeenCalledWith({
        where: { id: "issue-1" },
        data: {
          labels: ["status/in-progress", "agent/alpha"],
          currentLane: "frontier",
          lastSyncedAt: expect.any(Date),
        },
      });
      // The completion lands on the hand-off row and the report's dedupe row.
      const appliedMark = client.escalationHandoff.update.mock.calls.some(
        ([args]) => args.data?.state === "applied",
      );
      expect(appliedMark).toBe(true);
      expect(client.agentReportDedupe.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            escalationTransfer: expect.objectContaining({ applied: true }),
          }),
        }),
      );
    });

    it("revokes a same-identity resume once the shared label was removed (#1918 review)", async () => {
      // With the destination and source labels identical, the destination
      // label arm of the fence is what catches the operator's unassign.
      getLiveIssueLabelsMock.mockResolvedValue(["status/in-progress"]);
      const client = fakePrisma(
        { id: "issue-1", state: "open" },
        {
          handoff: {
            id: "handoff-1",
            issueId: "issue-1",
            sourceAgentName: "alpha",
            identity: "alpha",
            lane: "frontier",
            briefDigest: digestOf(BRIEF),
            reportKey: "key-1",
            state: "pending",
            pendingRemovals: [],
            incomingApplied: true,
            appliedAt: null,
            consumedAt: null,
          },
        },
      );

      const result = await transfer(client, {
        resumeOnly: true,
        reportKey: "key-1",
        target: { target: "design-review-lane", lane: "frontier", identity: "alpha" },
      });

      expect(result).toEqual({ applied: false, reason: "assignment-revoked" });
      expect(addIssueLabelMock).not.toHaveBeenCalled();
      expect(client.issue.update).not.toHaveBeenCalled();
    });

    it("replays the terminal revocation on a second retry of the same key (#1918 review)", async () => {
      // The first retry recorded the revocation and marked the row revoked.
      // The second retry must replay that TERMINAL result: a revoked row is
      // neither pending nor applied, and falling through to a fresh ownership
      // proof would let the old report transfer the issue again once the
      // operator handed it back to the source.
      getLiveIssueLabelsMock.mockResolvedValue(["status/in-progress", "agent/alpha"]);
      const client = fakePrisma(
        { id: "issue-1", state: "open" },
        {
          handoff: {
            id: "handoff-1",
            issueId: "issue-1",
            sourceAgentName: "alpha",
            identity: "beta",
            lane: "frontier",
            briefDigest: digestOf(BRIEF),
            reportKey: "key-1",
            state: "revoked",
            pendingRemovals: [],
            incomingApplied: false,
            appliedAt: null,
            consumedAt: null,
          },
        },
      );

      const result = await transfer(client, { resumeOnly: true, reportKey: "key-1" });

      expect(result).toEqual({
        applied: false,
        reason: "assignment-revoked",
        resumed: true,
      });
      expect(addIssueLabelMock).not.toHaveBeenCalled();
      expect(removeIssueLabelMock).not.toHaveBeenCalled();
      expect(releaseLeaseRecordedMock).not.toHaveBeenCalled();
      expect(client.issue.update).not.toHaveBeenCalled();
      // The revoked row is terminal: it is not replaced, and the completion
      // is not recorded — the revocation already is the result.
      expect(client.escalationHandoff.upsert).not.toHaveBeenCalled();
      expect(client.agentReportDedupe.updateMany).not.toHaveBeenCalled();
    });

    it("does not replay another agent's revocation for the same key text (#1918 review)", async () => {
      // Report keys are unique only PER AGENT. A revoked row recorded by
      // "alpha" must not refuse "gamma"'s valid escalation that happens to
      // reuse the key text: gamma runs its own ownership proof and transfers.
      getLiveIssueLabelsMock.mockResolvedValue(["status/in-progress", "agent/gamma"]);
      const client = fakePrisma(
        { id: "issue-1", state: "open" },
        {
          handoff: {
            id: "handoff-1",
            issueId: "issue-1",
            sourceAgentName: "alpha",
            identity: "beta",
            lane: "frontier",
            briefDigest: digestOf(BRIEF),
            reportKey: "key-1",
            state: "revoked",
            pendingRemovals: [],
            incomingApplied: false,
            appliedAt: null,
            consumedAt: null,
          },
        },
      );

      const result = await transfer(client, { sourceAgentName: "gamma", reportKey: "key-1" });

      expect(result.applied).toBe(true);
      expect(client.escalationHandoff.upsert).toHaveBeenCalledTimes(1);
      expect(addIssueLabelMock).toHaveBeenCalledWith("org/repo", 42, "agent/beta");
      expect(removeIssueLabelMock).toHaveBeenCalledWith("org/repo", 42, "agent/gamma");
    });

    it("starts a new transfer for a fresh report key over a revoked row (#1918 review)", async () => {
      // The revocation is terminal for ITS report key only: a fresh report
      // (another key) with the issue back on the source is a new escalation
      // decision and may start a new transfer over the row.
      getLiveIssueLabelsMock.mockResolvedValue(["status/in-progress", "agent/alpha"]);
      const client = fakePrisma(
        { id: "issue-1", state: "open" },
        {
          handoff: {
            id: "handoff-1",
            issueId: "issue-1",
            sourceAgentName: "alpha",
            identity: "beta",
            lane: "frontier",
            briefDigest: digestOf(BRIEF),
            reportKey: "key-1",
            state: "revoked",
            pendingRemovals: [],
            incomingApplied: false,
            appliedAt: null,
            consumedAt: null,
          },
        },
      );

      const result = await transfer(client, { reportKey: "key-2" });

      expect(result.applied).toBe(true);
      expect(client.escalationHandoff.upsert).toHaveBeenCalledTimes(1);
      expect(addIssueLabelMock).toHaveBeenCalledWith("org/repo", 42, "agent/beta");
      expect(removeIssueLabelMock).toHaveBeenCalledWith("org/repo", 42, "agent/alpha");
    });

    it("finishes the resume against the destination the row persisted, not the remapped one (#1918 review)", async () => {
      // The operator remapped the target between the row's write and the
      // retry. The row is the durable record of the decision the forge
      // already carries, so the resume finishes against the PERSISTED
      // identity and lane — resuming against the current mapping would read
      // the remapped identity's missing label as a revoke, clear the
      // original destination's brief while it still owns the issue, and
      // re-home the item to an identity the escalation never named.
      getLiveIssueLabelsMock.mockResolvedValue(["status/in-progress", "agent/alpha", "agent/beta"]);
      const client = fakePrisma(
        { id: "issue-1", state: "open" },
        {
          handoff: {
            id: "handoff-1",
            issueId: "issue-1",
            sourceAgentName: "alpha",
            target: "design-review-lane",
            identity: "beta",
            lane: "frontier",
            briefDigest: digestOf(BRIEF),
            reportKey: "key-1",
            state: "pending",
            pendingRemovals: ["agent/alpha"],
            incomingApplied: true,
            appliedAt: null,
            consumedAt: null,
          },
        },
      );

      const result = await transfer(client, {
        resumeOnly: true,
        reportKey: "key-1",
        target: { target: "design-review-lane", lane: "local", identity: "gamma" },
      });

      expect(result.applied).toBe(true);
      expect(result.resumed).toBe(true);
      expect(result.identity).toBe("beta");
      expect(result.lane).toBe("frontier");
      // The persisted destination's label is already live: no re-add, and
      // the remapped identity's label is never touched.
      expect(addIssueLabelMock).not.toHaveBeenCalled();
      expect(removeIssueLabelMock).toHaveBeenCalledWith("org/repo", 42, "agent/alpha");
      // The row keeps its own identity and lane across the resume.
      const plan = client.escalationHandoff.upsert.mock.calls[0][0].create;
      expect(plan.identity).toBe("beta");
      expect(plan.lane).toBe("frontier");
      // The mirror and the evidence carry the persisted decision.
      expect(client.issue.update).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ currentLane: "frontier" }) }),
      );
      const event = client.issueLifecycleEvent.create.mock.calls[0][0].data;
      expect(event.metadata.identity).toBe("beta");
      expect(event.metadata.lane).toBe("frontier");
    });

    it("re-adds the PERSISTED destination when the remapped target's add never landed (#1918 review)", async () => {
      // The crash window with a remap: the add never landed and the operator
      // remapped the target since. The resume finishes the transfer the row
      // authorized — adding the PERSISTED identity's label — instead of
      // re-homing the item to the remapped identity.
      getLiveIssueLabelsMock.mockResolvedValue(["status/in-progress", "agent/alpha"]);
      const client = fakePrisma(
        { id: "issue-1", state: "open" },
        {
          handoff: {
            id: "handoff-1",
            issueId: "issue-1",
            sourceAgentName: "alpha",
            target: "design-review-lane",
            identity: "beta",
            lane: "frontier",
            briefDigest: digestOf(BRIEF),
            reportKey: "key-1",
            state: "pending",
            pendingRemovals: ["agent/alpha"],
            incomingApplied: false,
            appliedAt: null,
            consumedAt: null,
          },
        },
      );

      const result = await transfer(client, {
        resumeOnly: true,
        reportKey: "key-1",
        target: { target: "design-review-lane", lane: "local", identity: "gamma" },
      });

      expect(result.applied).toBe(true);
      expect(result.identity).toBe("beta");
      expect(addIssueLabelMock).toHaveBeenCalledWith("org/repo", 42, "agent/beta");
      expect(removeIssueLabelMock).toHaveBeenCalledWith("org/repo", 42, "agent/alpha");
    });

    it("records that both forge sides landed before the local completion (#1918 review)", async () => {
      // The epoch fence reads this progress: a row must never claim it still
      // owes a removal whose label the transfer already wrote.
      const client = fakePrisma({ id: "issue-1", state: "open" });

      const result = await transfer(client, { reportKey: "key-1" });

      expect(result.applied).toBe(true);
      const progress = client.escalationHandoff.update.mock.calls
        .map((call: any) => call[0].data)
        .filter((data: any) => data.state === undefined && data.pendingRemovals !== undefined)
        .at(-1);
      expect(progress).toEqual({ pendingRemovals: [], incomingApplied: true });
    });

    it("adds the destination label before removing the source label (#1918 review)", async () => {
      // The ordering is the crash-window contract: while the add is in flight
      // the source label is still on the issue, so no window leaves the item
      // with no `agent/*` label and the resume always has the source label as
      // its epoch.
      const client = fakePrisma({ id: "issue-1", state: "open" });

      await transfer(client, { reportKey: "key-1" });

      expect(addIssueLabelMock).toHaveBeenCalledTimes(1);
      expect(removeIssueLabelMock).toHaveBeenCalledTimes(1);
      expect(addIssueLabelMock.mock.invocationCallOrder[0]).toBeLessThan(
        removeIssueLabelMock.mock.invocationCallOrder[0],
      );
      // The staged progress written right after the add still OWES the
      // removal: a crash there leaves the row describing exactly the work left.
      const stagedIndex = client.escalationHandoff.update.mock.calls.findIndex(
        (call: any) =>
          call[0].data.state === undefined && call[0].data.incomingApplied === true,
      );
      expect(stagedIndex).toBeGreaterThanOrEqual(0);
      const staged = client.escalationHandoff.update.mock.calls[stagedIndex][0].data;
      expect(staged).toEqual({ pendingRemovals: ["agent/alpha"], incomingApplied: true });
      const stagedOrder = client.escalationHandoff.update.mock.invocationCallOrder[stagedIndex];
      expect(stagedOrder).toBeLessThan(removeIssueLabelMock.mock.invocationCallOrder[0]);
    });

    it("records the destination label's landing right after the add (#1918 review)", async () => {
      // The row must be DELIVERABLE as soon as the destination's label is on
      // the forge: a transfer whose final local transaction fails must still
      // deliver its decision. The progress therefore lands right after the
      // add, inside the fenced write region, on the caller's client.
      const client = fakePrisma({ id: "issue-1", state: "open" });

      await transfer(client, { reportKey: "key-1" });

      const landingIndex = client.escalationHandoff.update.mock.calls.findIndex(
        (call: any) =>
          call[0].data.state === undefined && call[0].data.incomingApplied === true,
      );
      expect(landingIndex).toBeGreaterThanOrEqual(0);
      const landing = client.escalationHandoff.update.mock.calls[landingIndex][0].data;
      expect(landing).toEqual({ pendingRemovals: ["agent/alpha"], incomingApplied: true });
      // The landing was recorded after the forge add...
      const landingOrder = client.escalationHandoff.update.mock.invocationCallOrder[landingIndex];
      expect(landingOrder).toBeGreaterThan(addIssueLabelMock.mock.invocationCallOrder[0]);
      // ...and inside the fenced write region, so it survives a failure of
      // the transfer's final local transaction.
      expect(client.fencedWrites[landingIndex]).toBe(true);
    });

    it("finalizes the transfer when the destination identity holds a live claim (#1918 review)", async () => {
      // The forge writes landed but the final local transaction failed, so the
      // row is still pending and the destination already holds the claim it
      // was given. The destination's own claim must not block the retry that
      // finalizes the transfer.
      getLiveIssueLabelsMock.mockResolvedValue(["status/in-progress", "agent/beta"]);
      const client = fakePrisma(
        { id: "issue-1", state: "open" },
        {
          leases: [{ agentName: "beta" }],
          handoff: {
            id: "handoff-1",
            issueId: "issue-1",
            sourceAgentName: "alpha",
            identity: "beta",
            lane: "frontier",
            briefDigest: digestOf(BRIEF),
            reportKey: "key-1",
            state: "pending",
            pendingRemovals: [],
            incomingApplied: true,
            appliedAt: null,
            consumedAt: null,
          },
        },
      );

      const result = await transfer(client, { resumeOnly: true, reportKey: "key-1" });

      expect(result.applied).toBe(true);
      expect(result.resumed).toBe(true);
      // The applied mark and the mirror are written.
      const applied = client.escalationHandoff.update.mock.calls.at(-1)?.[0].data;
      expect(applied.state).toBe("applied");
      expect(applied.appliedAt).toEqual(expect.any(Date));
      expect(client.issue.update).toHaveBeenCalledWith({
        where: { id: "issue-1" },
        data: {
          labels: ["status/in-progress", "agent/beta"],
          currentLane: "frontier",
          lastSyncedAt: expect.any(Date),
        },
      });
    });

    it("finishes a resume whose add landed before its confirmation, under a destination claim (#1918 review)", async () => {
      // The crash window: the destination's label LANDED on the forge but the
      // progress write confirming it did not, so the row still says the add
      // never landed. A maintainer then force-claims the issue FOR that
      // destination. Gating the exemption on the row's stale flag would read
      // the destination's own lease as a foreign claim and strand the
      // hand-off: every retry refused, the brief undeliverable forever. The
      // live label decides instead — the retry re-adds nothing (the label is
      // live), performs the one removal it owes, and finalizes.
      getLiveIssueLabelsMock.mockResolvedValue([
        "status/in-progress",
        "agent/alpha",
        "agent/beta",
      ]);
      const client = fakePrisma(
        { id: "issue-1", state: "open" },
        {
          leases: [{ agentName: "beta" }],
          handoff: {
            id: "handoff-1",
            issueId: "issue-1",
            sourceAgentName: "alpha",
            identity: "beta",
            lane: "frontier",
            briefDigest: digestOf(BRIEF),
            reportKey: "key-1",
            state: "pending",
            pendingRemovals: ["agent/alpha"],
            removalsAttempted: [],
            incomingAddAttempted: true,
            incomingApplied: false,
            appliedAt: null,
            consumedAt: null,
          },
        },
      );

      const result = await transfer(client, { resumeOnly: true, reportKey: "key-1" });

      expect(result.applied).toBe(true);
      expect(result.resumed).toBe(true);
      expect(addIssueLabelMock).not.toHaveBeenCalled();
      expect(removeIssueLabelMock).toHaveBeenCalledWith("org/repo", 42, "agent/alpha");
      const applied = client.escalationHandoff.update.mock.calls.at(-1)?.[0].data;
      expect(applied.state).toBe("applied");
      expect(client.issue.update).toHaveBeenCalledWith({
        where: { id: "issue-1" },
        data: {
          labels: ["status/in-progress", "agent/beta"],
          currentLane: "frontier",
          lastSyncedAt: expect.any(Date),
        },
      });
    });

    it("still refuses a destination claim whose label the forge does not carry (#1918 review)", async () => {
      // The exemption proves the forge ADDRESSES the destination — the live
      // label — a lease alone is not that proof. With the add unconfirmed and
      // the destination's label absent, the destination's claim stays foreign
      // and the retry refuses rather than building on an unproven state.
      getLiveIssueLabelsMock.mockResolvedValue(["status/in-progress", "agent/alpha"]);
      const client = fakePrisma(
        { id: "issue-1", state: "open" },
        {
          leases: [{ agentName: "beta" }],
          handoff: {
            id: "handoff-1",
            issueId: "issue-1",
            sourceAgentName: "alpha",
            identity: "beta",
            lane: "frontier",
            briefDigest: digestOf(BRIEF),
            reportKey: "key-1",
            state: "pending",
            pendingRemovals: ["agent/alpha"],
            removalsAttempted: [],
            incomingAddAttempted: true,
            incomingApplied: false,
            appliedAt: null,
            consumedAt: null,
          },
        },
      );

      const result = await transfer(client, { resumeOnly: true, reportKey: "key-1" });

      expect(result).toEqual({ applied: false, reason: "foreign-claim" });
      expect(addIssueLabelMock).not.toHaveBeenCalled();
      expect(removeIssueLabelMock).not.toHaveBeenCalled();
      expect(client.issue.update).not.toHaveBeenCalled();
    });

    it("still refuses the retry when a third agent holds a live claim (#1918 review)", async () => {
      // Only the DESTINATION's own claim is ignored: a third agent's claim
      // still refuses the transfer.
      getLiveIssueLabelsMock.mockResolvedValue(["status/in-progress", "agent/beta"]);
      const client = fakePrisma(
        { id: "issue-1", state: "open" },
        {
          leases: [{ agentName: "gamma" }],
          handoff: {
            id: "handoff-1",
            issueId: "issue-1",
            sourceAgentName: "alpha",
            identity: "beta",
            lane: "frontier",
            briefDigest: digestOf(BRIEF),
            reportKey: "key-1",
            state: "pending",
            pendingRemovals: [],
            incomingApplied: true,
            appliedAt: null,
            consumedAt: null,
          },
        },
      );

      const result = await transfer(client, { resumeOnly: true, reportKey: "key-1" });

      expect(result).toEqual({ applied: false, reason: "foreign-claim" });
      expect(addIssueLabelMock).not.toHaveBeenCalled();
      expect(removeIssueLabelMock).not.toHaveBeenCalled();
      expect(client.issue.update).not.toHaveBeenCalled();
    });

    it("writes the completion onto the report's dedupe row with the applied mark (#1918 review)", async () => {
      // The completion commits ATOMICALLY with the applied mark: the
      // hand-off row's receipts are capped and can be evicted, while the
      // dedupe row lives exactly as long as the duplicate detection.
      const client = fakePrisma({ id: "issue-1", state: "open" });

      const result = await transfer(client, { reportKey: "key-1" });

      expect(result.applied).toBe(true);
      expect(client.agentReportDedupe.updateMany).toHaveBeenCalledTimes(1);
      expect(client.agentReportDedupe.updateMany).toHaveBeenCalledWith({
        where: { agentName: "alpha", idempotencyKey: "key-1" },
        data: {
          escalationTransfer: {
            applied: true,
            lane: "frontier",
            identity: "beta",
            outgoingAgent: "alpha",
            resumed: false,
          },
        },
      });
      // The write joined the completion transaction, so it commits with the
      // applied mark.
      expect(client.dedupeWriteDepths).toEqual([1]);
    });

    it("does not write a dedupe completion for a report without a key", async () => {
      const client = fakePrisma({ id: "issue-1", state: "open" });

      const result = await transfer(client);

      expect(result.applied).toBe(true);
      expect(client.agentReportDedupe.updateMany).not.toHaveBeenCalled();
    });
  });

  describe("the fail-closed rules", () => {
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
      expect(releaseLeaseRecordedMock).not.toHaveBeenCalled();
    });

    it("refuses a target whose lane is not configured", async () => {
      const client = fakePrisma({ id: "issue-1", state: "open" });

      const result = await applyEscalationTransfer({
        prisma: client as unknown as EscalationTransferClient,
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

    it("refuses while another writer holds the issue", async () => {
      guardState.busy = true;
      const client = fakePrisma({ id: "issue-1", state: "open" });

      const result = await transfer(client);

      expect(result).toEqual({ applied: false, reason: "issue-busy" });
      expect(removeIssueLabelMock).not.toHaveBeenCalled();
      expect(addIssueLabelMock).not.toHaveBeenCalled();
      expect(client.issue.update).not.toHaveBeenCalled();
    });

    it("finishes a resume for its own key after the operator removed the target (#1918 review)", async () => {
      // The destination label landed and the source removal is still owed
      // when the retry arrives; the operator removed the target configuration
      // in between. The retry must still finish the transfer the ROW
      // authorized: the row, not today's configuration, is the durable record
      // of the decision the forge already carries.
      getLiveIssueLabelsMock.mockResolvedValue([
        "status/in-progress",
        "agent/alpha",
        "agent/beta",
      ]);
      const client = fakePrisma(
        { id: "issue-1", state: "open" },
        {
          handoff: {
            id: "handoff-1",
            issueId: "issue-1",
            sourceAgentName: "alpha",
            target: "design-review-lane",
            identity: "beta",
            lane: "frontier",
            briefDigest: digestOf(BRIEF),
            reportKey: "key-1",
            state: "pending",
            pendingRemovals: ["agent/alpha"],
            incomingApplied: true,
            appliedAt: null,
            consumedAt: null,
          },
        },
      );

      const result = await transfer(client, {
        target: undefined,
        resumeOnly: true,
        reportKey: "key-1",
      });

      expect(result.applied).toBe(true);
      expect(result.resumed).toBe(true);
      expect(result.identity).toBe("beta");
      expect(result.lane).toBe("frontier");
      expect(removeIssueLabelMock).toHaveBeenCalledWith("org/repo", 42, "agent/alpha");
      expect(addIssueLabelMock).not.toHaveBeenCalled();
      expect(client.issue.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ currentLane: "frontier" }),
        }),
      );
    });

    it("refuses an accepted retry whose transfer was never durably authorized when the target is gone (#1918 review)", async () => {
      // No hand-off row means the first attempt died before its durable
      // write: with no current configuration the escalation was never
      // authorized, so the retry writes nothing. The refusal is non-terminal,
      // so a later retry runs the full transfer once the operator restores
      // the target.
      const client = fakePrisma({ id: "issue-1", state: "open" });

      const result = await transfer(client, {
        target: undefined,
        resumeOnly: true,
        reportKey: "key-1",
      });

      expect(result).toEqual({ applied: false, reason: "target-unavailable" });
      expect(addIssueLabelMock).not.toHaveBeenCalled();
      expect(removeIssueLabelMock).not.toHaveBeenCalled();
      expect(client.escalationHandoff.upsert).not.toHaveBeenCalled();
      expect(client.issue.update).not.toHaveBeenCalled();
      expect(client.issueLifecycleEvent.create).not.toHaveBeenCalled();
    });

    it("replays the report's terminal result instead of starting a transfer (#1918 review)", async () => {
      // The report route read a null result before a NEWER same-identity
      // escalation superseded this report; the superseding transfer retired
      // this report's key with the terminal `superseded`. The retry must
      // replay that answer instead of replacing the newer hand-off with its
      // stale brief.
      const client = fakePrisma(
        { id: "issue-1", state: "open" },
        { dedupeStored: { escalationTransfer: { applied: false, reason: "superseded" } } },
      );

      const result = await transfer(client, { reportKey: "key-1", resumeOnly: true });

      expect(result).toEqual({ applied: false, reason: "superseded", resumed: true });
      expect(client.escalationHandoff.upsert).not.toHaveBeenCalled();
      expect(getLiveIssueLabelsMock).not.toHaveBeenCalled();
      expect(addIssueLabelMock).not.toHaveBeenCalled();
      expect(removeIssueLabelMock).not.toHaveBeenCalled();
      expect(client.issue.update).not.toHaveBeenCalled();
    });

    it("re-reads the report's terminal result under the issue guard (#1918 review)", async () => {
      // The recheck only closes the window if it reads the answer where the
      // superseding transfer committed — under the guard.
      const readUnderGuard: boolean[] = [];
      const client = fakePrisma({ id: "issue-1", state: "open" });
      client.agentReportDedupe.findUnique.mockImplementation(async () => {
        readUnderGuard.push(guardState.inCallback);
        return { escalationTransfer: { applied: false, reason: "superseded" } };
      });

      await transfer(client, { reportKey: "key-1" });

      expect(readUnderGuard).toEqual([true]);
      expect(client.agentReportDedupe.findUnique).toHaveBeenCalledWith({
        where: { agentName_idempotencyKey: { agentName: "alpha", idempotencyKey: "key-1" } },
        select: { escalationTransfer: true },
      });
    });

    it("runs the transfer when the stored result is not terminal (#1918 review)", async () => {
      // Only a TERMINAL answer is replayed: a non-terminal result (a failed
      // attempt that is retryable) must not fence the transfer.
      const client = fakePrisma(
        { id: "issue-1", state: "open" },
        { dedupeStored: { escalationTransfer: { applied: false, reason: "github-label-write-failed" } } },
      );

      const result = await transfer(client, { reportKey: "key-1" });

      expect(result.applied).toBe(true);
      expect(addIssueLabelMock).toHaveBeenCalledWith("org/repo", 42, "agent/beta");
    });
  });
});
