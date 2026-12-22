import { describe, expect, it, vi } from "vitest";
import {
  ESCALATION_HANDOFF_APPLIED,
  ESCALATION_HANDOFF_PENDING,
  MAX_COMPLETED_ESCALATION_REPORT_RECEIPTS,
  appendEscalationReportReceipt,
  escalationBriefDigest,
  escalationReportReceipt,
  invalidateEscalationHandoffOnAssignmentChange,
  markEscalationHandoffApplied,
  markEscalationHandoffConsumed,
  readEscalationHandoff,
  recordEscalationHandoffProgress,
  recordEscalationIncomingAddAttempt,
  recordEscalationRemovalAttempt,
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
  const updateMany = vi.fn().mockImplementation(async ({ where }: any) => {
    // The consumption mark is conditional: it spends a row only when the
    // where clause matches it.
    if (!row) return { count: 0 };
    if (where.issueId !== undefined && row.issueId !== where.issueId) return { count: 0 };
    if (where.identity !== undefined && row.identity !== where.identity) return { count: 0 };
    if (where.consumedAt === null && row.consumedAt !== null) return { count: 0 };
    if (where.incomingApplied !== undefined && row.incomingApplied !== where.incomingApplied) {
      return { count: 0 };
    }
    return { count: 1 };
  });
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
        completedReportReceipts: [],
        pendingRemovals: ["agent/alpha"],
        incomingApplied: false,
      });

      const create = upsert.mock.calls[0][0].create;
      expect(create.state).toBe(ESCALATION_HANDOFF_PENDING);
      expect(create.reportKey).toBe("key-1");
      expect(create.completedReportReceipts).toEqual([]);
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

    it("records the removal attempt on the row (#1918 review)", async () => {
      const { client } = fakeClient();
      await recordEscalationRemovalAttempt(client, "handoff-1", ["agent/alpha"]);
      expect(client.escalationHandoff.update).toHaveBeenCalledWith({
        where: { id: "handoff-1" },
        data: { removalsAttempted: ["agent/alpha"] },
      });
    });

    it("starts a written or replaced row with no attempt recorded (#1918 review)", async () => {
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
        completedReportReceipts: [],
        pendingRemovals: ["agent/alpha"],
        incomingApplied: false,
      });

      // Both branches: the marker describes the CURRENT generation only.
      expect(upsert.mock.calls[0][0].create.removalsAttempted).toEqual([]);
      expect(upsert.mock.calls[0][0].update.removalsAttempted).toEqual([]);
    });

    it("starts a written or replaced row with the add attempt cleared (#1918 review)", async () => {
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
        completedReportReceipts: [],
        pendingRemovals: ["agent/alpha"],
        incomingApplied: false,
      });

      // Both branches: like the removal marker, the add-attempt describes the
      // CURRENT generation only, so a fresh hand-off owes a fresh add.
      expect(upsert.mock.calls[0][0].create.incomingAddAttempted).toBe(false);
      expect(upsert.mock.calls[0][0].update.incomingAddAttempted).toBe(false);
    });

    it("keeps the consumption mark on a resume and resets it for a new escalation (#1918 review)", async () => {
      const { client } = fakeClient();
      const upsert = vi.fn().mockResolvedValue({ id: "handoff-1" });
      (client.escalationHandoff as any).upsert = upsert;

      const base = {
        issueId: "issue-1",
        repoFullName: "org/repo",
        issueNumber: 42,
        sourceAgentName: "alpha",
        target: "design-review-lane",
        identity: "beta",
        lane: "frontier",
        brief: BRIEF,
        briefDigest: escalationBriefDigest(BRIEF, "alpha"),
        completedReportReceipts: [],
        pendingRemovals: [] as string[],
        incomingApplied: true,
      };

      // A resume leaves consumedAt untouched (undefined => Prisma keeps it),
      // so a destination that already claimed cannot be handed the brief twice.
      await writeEscalationHandoff(client, { ...base, reportKey: "key-1", preserveConsumedAt: true });
      expect(upsert.mock.calls[0][0].update.consumedAt).toBeUndefined();

      // A new escalation (or replacement) resets it: the fresh brief is owed.
      await writeEscalationHandoff(client, { ...base, reportKey: "key-2" });
      expect(upsert.mock.calls[1][0].update.consumedAt).toBeNull();
    });

    it("records the destination add attempt on the row (#1918 review)", async () => {
      const { client } = fakeClient();
      await recordEscalationIncomingAddAttempt(client, "handoff-1");
      expect(client.escalationHandoff.update).toHaveBeenCalledWith({
        where: { id: "handoff-1" },
        data: { incomingAddAttempted: true },
      });
    });
  });

  describe("the per-report completion receipts (#1918 review)", () => {
    it("binds each receipt to the reporting agent AND the report key", () => {
      expect(escalationReportReceipt("alpha", "key-1")).toBe(escalationReportReceipt("alpha", "key-1"));
      // Idempotency keys are unique only per agent: the same key string under
      // another agent must not inherit the earlier completion.
      expect(escalationReportReceipt("alpha", "key-1")).not.toBe(escalationReportReceipt("gamma", "key-1"));
      expect(escalationReportReceipt("alpha", "key-1")).not.toBe(escalationReportReceipt("alpha", "key-2"));
    });

    it("appends once, drops junk, and trims the oldest to the cap", () => {
      const receipts = appendEscalationReportReceipt(["a", 7, "b"], "c");
      expect(receipts).toEqual(["a", "b", "c"]);
      expect(appendEscalationReportReceipt(receipts, "c")).toEqual(receipts);
      expect(appendEscalationReportReceipt(receipts, null)).toEqual(receipts);

      const many = Array.from({ length: MAX_COMPLETED_ESCALATION_REPORT_RECEIPTS }, (_, i) => `r${i}`);
      const trimmed = appendEscalationReportReceipt(many, "fresh");
      expect(trimmed).toHaveLength(MAX_COMPLETED_ESCALATION_REPORT_RECEIPTS);
      expect(trimmed.at(-1)).toBe("fresh");
      expect(trimmed).not.toContain("r0");
    });

    it("carries the receipts across a replacement and writes them on apply", async () => {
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
        reportKey: "key-2",
        completedReportReceipts: ["r-old"],
        pendingRemovals: [],
        incomingApplied: true,
      });

      // A replacement supersedes this escalation, not the earlier reports'
      // completions: both branches carry the receipts.
      expect(upsert.mock.calls[0][0].create.completedReportReceipts).toEqual(["r-old"]);
      expect(upsert.mock.calls[0][0].update.completedReportReceipts).toEqual(["r-old"]);

      await markEscalationHandoffApplied(client, "handoff-1", new Date(), ["r-old", "r-new"]);
      expect(client.escalationHandoff.update).toHaveBeenCalledWith({
        where: { id: "handoff-1" },
        data: {
          state: ESCALATION_HANDOFF_APPLIED,
          appliedAt: expect.any(Date),
          pendingRemovals: [],
          completedReportReceipts: ["r-old", "r-new"],
        },
      });
    });
  });

  describe("the consumption mark", () => {
    it("is written for the destination identity only", async () => {
      const { client, updateMany } = fakeClient({
        issueId: "issue-1",
        identity: "beta",
        incomingApplied: true,
        consumedAt: null,
      });

      const marked = await markEscalationHandoffConsumed(client, {
        issueId: "issue-1",
        agentName: "beta",
      });

      expect(marked).toBe(true);
      expect(updateMany).toHaveBeenCalledWith({
        where: {
          issueId: "issue-1",
          identity: "beta",
          consumedAt: null,
          incomingApplied: true,
        },
        data: { consumedAt: expect.any(Date) },
      });
    });

    it("spends a deliverable hand-off (#1918 review)", async () => {
      // The destination's label is on the forge, so the brief is owed and the
      // destination's claim spends it.
      const { client } = fakeClient({
        issueId: "issue-1",
        identity: "beta",
        incomingApplied: true,
        consumedAt: null,
      });

      const marked = await markEscalationHandoffConsumed(client, {
        issueId: "issue-1",
        agentName: "beta",
      });

      expect(marked).toBe(true);
    });

    it("does not spend a hand-off whose brief was never deliverable (#1918 review)", async () => {
      // The destination's label never landed, so no brief was ever owed: the
      // claim must not consume the hand-off.
      const { client } = fakeClient({
        issueId: "issue-1",
        identity: "beta",
        incomingApplied: false,
        consumedAt: null,
      });

      const marked = await markEscalationHandoffConsumed(client, {
        issueId: "issue-1",
        agentName: "beta",
      });

      expect(marked).toBe(false);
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

  describe("the assignment-change invalidation (#1918 review)", () => {
    const pendingRow = (): Partial<EscalationHandoffRow> => ({
      id: "handoff-1",
      issueId: "issue-1",
      sourceAgentName: "alpha",
      identity: "beta",
      state: ESCALATION_HANDOFF_PENDING,
      pendingRemovals: ["agent/alpha"],
      incomingApplied: true,
      appliedAt: null,
      consumedAt: null,
    });
    const appliedRow = (): Partial<EscalationHandoffRow> => ({
      id: "handoff-1",
      issueId: "issue-1",
      sourceAgentName: "alpha",
      identity: "beta",
      state: ESCALATION_HANDOFF_APPLIED,
      pendingRemovals: [],
      incomingApplied: true,
      appliedAt: new Date(),
      consumedAt: null,
    });

    it("revokes a pending hand-off when a foreign agent claims the issue", async () => {
      const { client } = fakeClient(pendingRow());

      const invalidated = await invalidateEscalationHandoffOnAssignmentChange(client, {
        issueId: "issue-1",
        grantedAgentName: "gamma",
      });

      expect(invalidated).toBe(true);
      expect(client.escalationHandoff.update).toHaveBeenCalledWith({
        where: { id: "handoff-1" },
        data: { state: "revoked", incomingApplied: false, pendingRemovals: [] },
      });
    });

    it("records the terminal revocation on the owning report's dedupe row (#1918 review)", async () => {
      // The hand-off row is replaceable: a newer escalation supersedes it, and
      // a revocation that lives only there disappears — the original key's
      // later retry would then re-transfer the issue on its stale brief once
      // the item returns to the original reporter.
      const { client } = fakeClient({ ...pendingRow(), reportKey: "key-1" });
      const dedupeUpdateMany = vi.fn().mockResolvedValue({ count: 1 });
      (client as any).agentReportDedupe = { updateMany: dedupeUpdateMany };

      const invalidated = await invalidateEscalationHandoffOnAssignmentChange(client, {
        issueId: "issue-1",
        grantedAgentName: "gamma",
      });

      expect(invalidated).toBe(true);
      expect(dedupeUpdateMany).toHaveBeenCalledWith({
        where: { agentName: "alpha", idempotencyKey: "key-1" },
        data: { escalationTransfer: { applied: false, reason: "assignment-revoked" } },
      });
    });

    it("writes no dedupe revocation for a row that carries no report key", async () => {
      const { client } = fakeClient(pendingRow());
      const dedupeUpdateMany = vi.fn().mockResolvedValue({ count: 0 });
      (client as any).agentReportDedupe = { updateMany: dedupeUpdateMany };

      const invalidated = await invalidateEscalationHandoffOnAssignmentChange(client, {
        issueId: "issue-1",
        grantedAgentName: "gamma",
      });

      expect(invalidated).toBe(true);
      expect(dedupeUpdateMany).not.toHaveBeenCalled();
    });

    it("writes no dedupe revocation for an applied row: its own completion stays terminal", async () => {
      // The applied report genuinely transferred the item; the unassignment
      // ends DELIVERABILITY, not the report's durable `applied` answer.
      const { client } = fakeClient({ ...appliedRow(), reportKey: "key-1" });
      const dedupeUpdateMany = vi.fn().mockResolvedValue({ count: 1 });
      (client as any).agentReportDedupe = { updateMany: dedupeUpdateMany };

      const invalidated = await invalidateEscalationHandoffOnAssignmentChange(client, {
        issueId: "issue-1",
        removedAgentNames: ["beta"],
      });

      expect(invalidated).toBe(true);
      expect(dedupeUpdateMany).not.toHaveBeenCalled();
    });

    it("leaves the hand-off alone when the destination's own agent claims", async () => {
      const { client } = fakeClient(pendingRow());

      const invalidated = await invalidateEscalationHandoffOnAssignmentChange(client, {
        issueId: "issue-1",
        grantedAgentName: "beta",
      });

      expect(invalidated).toBe(false);
      expect(client.escalationHandoff.update).not.toHaveBeenCalled();
    });

    it("strips deliverability from an applied hand-off when the destination is unassigned", async () => {
      const { client } = fakeClient(appliedRow());

      const invalidated = await invalidateEscalationHandoffOnAssignmentChange(client, {
        issueId: "issue-1",
        removedAgentNames: ["beta"],
      });

      expect(invalidated).toBe(true);
      // The completed record stays — the report retry must still replay
      // `applied` — and only the deliverability flag is cleared.
      expect(client.escalationHandoff.update).toHaveBeenCalledWith({
        where: { id: "handoff-1" },
        data: { incomingApplied: false },
      });
    });

    it("leaves an applied hand-off alone when another agent's label is removed", async () => {
      const { client } = fakeClient(appliedRow());

      const invalidated = await invalidateEscalationHandoffOnAssignmentChange(client, {
        issueId: "issue-1",
        removedAgentNames: ["alpha"],
      });

      expect(invalidated).toBe(false);
      expect(client.escalationHandoff.update).not.toHaveBeenCalled();
    });

    it("never touches a consumed hand-off", async () => {
      const { client } = fakeClient({ ...pendingRow(), consumedAt: new Date() });

      const invalidated = await invalidateEscalationHandoffOnAssignmentChange(client, {
        issueId: "issue-1",
        grantedAgentName: "gamma",
      });

      expect(invalidated).toBe(false);
      expect(client.escalationHandoff.update).not.toHaveBeenCalled();
    });

    it("is a no-op on a revoked row", async () => {
      const { client } = fakeClient({ ...pendingRow(), state: "revoked" });

      const invalidated = await invalidateEscalationHandoffOnAssignmentChange(client, {
        issueId: "issue-1",
        grantedAgentName: "gamma",
      });

      expect(invalidated).toBe(false);
      expect(client.escalationHandoff.update).not.toHaveBeenCalled();
    });

    it("does nothing when the change grants and removes nobody", async () => {
      const { client } = fakeClient(pendingRow());

      const invalidated = await invalidateEscalationHandoffOnAssignmentChange(client, {
        issueId: "issue-1",
      });

      expect(invalidated).toBe(false);
      expect(client.escalationHandoff.findUnique).not.toHaveBeenCalled();
      expect(client.escalationHandoff.update).not.toHaveBeenCalled();
    });

    it("fences the invalidation to the observed row: a replacement row is a no-op (#1918 review)", async () => {
      // A read-only poll reads the live labels, then calls this helper. Between
      // those two steps a NEW escalation can replace the row. The helper must
      // not invalidate the replacement based on a stale observation.
      const { client } = fakeClient({ ...pendingRow(), id: "handoff-new" });

      const invalidated = await invalidateEscalationHandoffOnAssignmentChange(client, {
        issueId: "issue-1",
        removedAgentNames: ["beta"],
        expectedRowId: "handoff-1",
      });

      expect(invalidated).toBe(false);
      expect(client.escalationHandoff.update).not.toHaveBeenCalled();
    });

    it("invalidates the observed row when the id matches (#1918 review)", async () => {
      const { client } = fakeClient(pendingRow());

      const invalidated = await invalidateEscalationHandoffOnAssignmentChange(client, {
        issueId: "issue-1",
        removedAgentNames: ["beta"],
        expectedRowId: "handoff-1",
      });

      expect(invalidated).toBe(true);
      expect(client.escalationHandoff.update).toHaveBeenCalledWith({
        where: { id: "handoff-1" },
        data: { state: "revoked", incomingApplied: false, pendingRemovals: [] },
      });
    });

    it("never breaks the caller when the write fails", async () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const { client } = fakeClient(pendingRow());
      (client.escalationHandoff as any).findUnique = vi
        .fn()
        .mockRejectedValue(new Error("database is down"));

      const invalidated = await invalidateEscalationHandoffOnAssignmentChange(client, {
        issueId: "issue-1",
        grantedAgentName: "gamma",
      });

      expect(invalidated).toBe(false);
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
      incomingAddAttempted: false,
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
