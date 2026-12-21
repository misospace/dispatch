import { describe, expect, it, vi } from "vitest";
import {
  ESCALATION_HANDOFF_APPLIED,
  ESCALATION_HANDOFF_PENDING,
  escalationBriefDigest,
  markEscalationHandoffConsumed,
  readEscalationHandoff,
  recordEscalationHandoffProgress,
  toEscalationHandoffTransport,
  writeEscalationHandoff,
  type EscalationHandoffClient,
  type EscalationHandoffRow,
} from "./escalation-handoff";
import type { EscalationBrief } from "./escalation-outcome";

const BRIEF: EscalationBrief = {
  target: "design-review-lane",
  decisionNeeded: "Which schema owns the retry budget?",
  alternativesConsidered: ["Retry per call", "Retry per batch"],
  evidence: "the two traces",
  workCompleted: "the reproducer",
};

function fakeClient(row: Partial<EscalationHandoffRow> | null = null) {
  const updateMany = vi.fn().mockResolvedValue({ count: 1 });
  const client = {
    escalationHandoff: {
      findUnique: vi.fn().mockResolvedValue(row),
      findMany: vi.fn().mockResolvedValue([]),
      upsert: vi.fn().mockResolvedValue({ id: "handoff-1", ...row }),
      update: vi.fn().mockResolvedValue({ id: "handoff-1" }),
      updateMany,
    },
  };
  return { client: client as unknown as EscalationHandoffClient, updateMany };
}

describe("the escalation hand-off store (#1917)", () => {
  describe("the brief identity", () => {
    it("is stable for the same brief and the same reporter", () => {
      expect(escalationBriefDigest(BRIEF, "alpha")).toBe(escalationBriefDigest({ ...BRIEF }, "alpha"));
    });

    it("differs for another reporter", () => {
      expect(escalationBriefDigest(BRIEF, "alpha")).not.toBe(escalationBriefDigest(BRIEF, "gamma"));
    });

    it("differs for another question", () => {
      expect(escalationBriefDigest(BRIEF, "alpha")).not.toBe(
        escalationBriefDigest({ ...BRIEF, decisionNeeded: "another question" }, "alpha"),
      );
    });

    it("ignores the key order of the brief", () => {
      const reordered = {
        workCompleted: BRIEF.workCompleted,
        decisionNeeded: BRIEF.decisionNeeded,
        target: BRIEF.target,
        alternativesConsidered: BRIEF.alternativesConsidered,
        evidence: BRIEF.evidence,
      } as EscalationBrief;
      expect(escalationBriefDigest(reordered, "alpha")).toBe(escalationBriefDigest(BRIEF, "alpha"));
    });
  });

  describe("the row", () => {
    it("is written pending, with the plan, before anything else happens", async () => {
      const { client } = fakeClient();
      const upsert = vi.fn().mockResolvedValue({ id: "handoff-1" });
      (client.escalationHandoff as any).upsert = upsert;

      await writeEscalationHandoff(client, {
        issueId: "issue-1",
        repoFullName: "org/repo",
        issueNumber: 42,
        sourceAgentName: "alpha",
        target: "design-review-lane",
        identity: "beta",
        lane: "frontier",
        brief: BRIEF,
        briefDigest: escalationBriefDigest(BRIEF, "alpha"),
        reportKey: "key-1",
        pendingRemovals: ["agent/alpha"],
        incomingApplied: false,
      });

      const create = upsert.mock.calls[0][0].create;
      expect(create.state).toBe(ESCALATION_HANDOFF_PENDING);
      expect(create.reportKey).toBe("key-1");
      expect(create.pendingRemovals).toEqual(["agent/alpha"]);
      expect(create.incomingApplied).toBe(false);
      expect(create.appliedAt).toBeNull();
      expect(create.consumedAt).toBeNull();
      expect(create.decisionNeeded).toBe(BRIEF.decisionNeeded);
      expect(create.alternativesConsidered).toEqual(BRIEF.alternativesConsidered);
    });

    it("is read back by issue", async () => {
      const { client } = fakeClient({ id: "handoff-1", issueId: "issue-1" });
      const row = await readEscalationHandoff(client, "issue-1");
      expect(row?.id).toBe("handoff-1");
    });

    it("records the forge progress as it lands", async () => {
      const { client } = fakeClient();
      await recordEscalationHandoffProgress(client, "handoff-1", {
        pendingRemovals: [],
        incomingApplied: true,
      });
      expect(client.escalationHandoff.update).toHaveBeenCalledWith({
        where: { id: "handoff-1" },
        data: { pendingRemovals: [], incomingApplied: true },
      });
    });
  });

  describe("the consumption mark", () => {
    it("is written for the destination identity only", async () => {
      const { client, updateMany } = fakeClient();

      const marked = await markEscalationHandoffConsumed(client, {
        issueId: "issue-1",
        agentName: "beta",
      });

      expect(marked).toBe(true);
      expect(updateMany).toHaveBeenCalledWith({
        where: { issueId: "issue-1", identity: "beta", consumedAt: null },
        data: { consumedAt: expect.any(Date) },
      });
    });

    it("never marks a row twice", async () => {
      const { client, updateMany } = fakeClient();
      updateMany.mockResolvedValue({ count: 0 });

      const marked = await markEscalationHandoffConsumed(client, {
        issueId: "issue-1",
        agentName: "beta",
      });

      expect(marked).toBe(false);
    });

    it("is a no-op for a client that does not carry the model", async () => {
      const marked = await markEscalationHandoffConsumed(
        { issueLifecycleEvent: {} } as unknown as EscalationHandoffClient,
        { issueId: "issue-1", agentName: "beta" },
      );
      expect(marked).toBe(false);
    });

    it("never breaks the caller when the write fails", async () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const { client, updateMany } = fakeClient();
      updateMany.mockRejectedValue(new Error("database is down"));

      const marked = await markEscalationHandoffConsumed(client, {
        issueId: "issue-1",
        agentName: "beta",
      });

      expect(marked).toBe(false);
      expect(warnSpy).toHaveBeenCalled();
      warnSpy.mockRestore();
    });
  });

  describe("the transport shape", () => {
    const row: EscalationHandoffRow = {
      id: "handoff-1",
      issueId: "issue-1",
      sourceAgentName: "alpha",
      target: "design-review-lane",
      identity: "beta",
      lane: "frontier",
      briefDigest: "digest",
      state: ESCALATION_HANDOFF_APPLIED,
      pendingRemovals: [],
      incomingApplied: true,
      appliedAt: new Date(),
      consumedAt: null,
      decisionNeeded: BRIEF.decisionNeeded,
      alternativesConsidered: BRIEF.alternativesConsidered,
      evidence: BRIEF.evidence,
      workCompleted: BRIEF.workCompleted,
    };

    it("carries the brief, the lane, and the identity", () => {
      expect(toEscalationHandoffTransport(row)).toEqual({
        target: "design-review-lane",
        decisionNeeded: BRIEF.decisionNeeded,
        alternativesConsidered: BRIEF.alternativesConsidered,
        lane: "frontier",
        identity: "beta",
        evidence: BRIEF.evidence,
        workCompleted: BRIEF.workCompleted,
      });
    });

    it("refuses a row without a question", () => {
      expect(toEscalationHandoffTransport({ ...row, decisionNeeded: "" })).toBeNull();
    });

    it("refuses a row with an over-long question", () => {
      expect(toEscalationHandoffTransport({ ...row, decisionNeeded: "x".repeat(8193) })).toBeNull();
    });

    it("refuses a row without an identity", () => {
      expect(toEscalationHandoffTransport({ ...row, identity: "" })).toBeNull();
    });

    it("drops an over-long alternative", () => {
      const handoff = toEscalationHandoffTransport({
        ...row,
        alternativesConsidered: ["x".repeat(2049), "kept"],
      });
      expect(handoff?.alternativesConsidered).toEqual(["kept"]);
    });
  });
});
