import { describe, expect, it, vi } from "vitest";
import {
  ESCALATION_HANDOFF_APPLIED,
  ESCALATION_HANDOFF_PENDING,
  ESCALATION_HANDOFF_REVOKED,
  applyEscalationHandoffInvalidationPlan,
  invalidateEscalationHandoffOnAssignmentChange,
  markEscalationHandoffConsumed,
  planEscalationHandoffInvalidation,
  reconcileEscalationHandoffInvalidation,
  sameEscalationBrief,
  stampEscalationHandoffReportRevocation,
  toEscalationHandoffTransport,
  writeEscalationHandoff,
  type EscalationHandoffRow,
} from "./escalation-handoff";

const BRIEF = {
  target: "design-review-lane",
  decisionNeeded: "Which schema owns retry policy?",
  alternativesConsidered: ["Per call", "Per batch"],
  evidence: "trace",
  workCompleted: "reproducer",
};

function row(over: Partial<EscalationHandoffRow> = {}): EscalationHandoffRow {
  return {
    id: "handoff-1",
    issueId: "issue-1",
    repoFullName: "org/repo",
    issueNumber: 42,
    sourceAgentName: "alpha",
    target: BRIEF.target,
    identity: "beta",
    lane: "frontier",
    decisionNeeded: BRIEF.decisionNeeded,
    alternativesConsidered: BRIEF.alternativesConsidered,
    evidence: BRIEF.evidence,
    workCompleted: BRIEF.workCompleted,
    reportKey: "report-1",
    state: ESCALATION_HANDOFF_PENDING,
    cleanupLeaseId: null,
    cleanupClaimToken: null,
    cleanupAgentWorkIds: [],
    appliedAt: null,
    consumedAt: null,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    updatedAt: new Date("2026-01-01T00:00:00Z"),
    ...over,
  };
}

function client(handoff: EscalationHandoffRow | null = null) {
  return {
    escalationHandoff: {
      findUnique: vi.fn().mockResolvedValue(handoff),
      findMany: vi.fn().mockResolvedValue([]),
      upsert: vi.fn().mockImplementation(async (args) => ({ ...args.create, id: "handoff-1", updatedAt: new Date() })),
      update: vi.fn().mockResolvedValue({}),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    agentReportDedupe: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
  } as any;
}

describe("escalation hand-off", () => {
  it("writes one pending epoch with the brief and cleanup fence", async () => {
    const store = client();
    await writeEscalationHandoff(store, {
      issueId: "issue-1",
      repoFullName: "org/repo",
      issueNumber: 42,
      sourceAgentName: "alpha",
      target: BRIEF.target,
      identity: "beta",
      lane: "frontier",
      brief: BRIEF,
      reportKey: "report-1",
      cleanupLeaseId: "lease-1",
      cleanupClaimToken: "token-1",
      cleanupAgentWorkIds: ["work-1"],
    });

    const args = store.escalationHandoff.upsert.mock.calls[0][0];
    expect(args.create).toMatchObject({
      issueId: "issue-1",
      state: ESCALATION_HANDOFF_PENDING,
      decisionNeeded: BRIEF.decisionNeeded,
      cleanupLeaseId: "lease-1",
      cleanupClaimToken: "token-1",
      cleanupAgentWorkIds: ["work-1"],
      consumedAt: null,
    });
    expect(args.update.state).toBe(ESCALATION_HANDOFF_PENDING);
  });

  it("matches a retry by the complete brief, not just its target", () => {
    const current = row();
    expect(sameEscalationBrief(current, BRIEF)).toBe(true);
    expect(sameEscalationBrief(current, { ...BRIEF, decisionNeeded: "Another question" })).toBe(false);
  });

  it("consumes only the destination's unspent hand-off after an exact brief echo", async () => {
    const current = row({ state: ESCALATION_HANDOFF_APPLIED, appliedAt: new Date() });
    const store = client(current);
    await expect(
      markEscalationHandoffConsumed(store, { issueId: "issue-1", agentName: "beta", brief: BRIEF, expectedRow: current }),
    ).resolves.toBe(true);
    expect(store.escalationHandoff.updateMany).toHaveBeenCalledWith({
      where: {
        id: current.id,
        issueId: "issue-1",
        identity: "beta",
        consumedAt: null,
        state: ESCALATION_HANDOFF_APPLIED,
        updatedAt: current.updatedAt,
      },
      data: { consumedAt: expect.any(Date) },
    });
  });

  it("leaves the hand-off unspent without the exact brief echo", async () => {
    const current = row({ state: ESCALATION_HANDOFF_APPLIED, appliedAt: new Date() });
    const store = client(current);
    await expect(
      markEscalationHandoffConsumed(store, { issueId: "issue-1", agentName: "beta", brief: null, expectedRow: current }),
    ).resolves.toBe(false);
    await expect(
      markEscalationHandoffConsumed(store, {
        issueId: "issue-1",
        agentName: "beta",
        brief: { ...BRIEF, decisionNeeded: "A different question" },
        expectedRow: current,
      }),
    ).resolves.toBe(false);
    expect(store.escalationHandoff.updateMany).not.toHaveBeenCalled();
  });

  it("does not reread a replacement row when the expected version is stale", async () => {
    const expected = row({ state: ESCALATION_HANDOFF_APPLIED, appliedAt: new Date(), updatedAt: new Date("2026-01-01T00:00:00Z") });
    const replacement = row({ id: "handoff-2", state: ESCALATION_HANDOFF_APPLIED, appliedAt: new Date(), updatedAt: new Date("2026-01-02T00:00:00Z") });
    const store = client(replacement);
    store.escalationHandoff.updateMany.mockResolvedValue({ count: 0 });

    await expect(
      markEscalationHandoffConsumed(store, {
        issueId: "issue-1",
        agentName: "beta",
        brief: BRIEF,
        expectedRow: expected,
      }),
    ).resolves.toBe(false);
    expect(store.escalationHandoff.findUnique).not.toHaveBeenCalled();
    expect(store.escalationHandoff.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: expected.id, updatedAt: expected.updatedAt }),
      }),
    );
  });

  it("revokes a pending assignment change and retires its report", async () => {
    const current = row();
    const store = client(current);
    await expect(
      invalidateEscalationHandoffOnAssignmentChange(store, {
        issueId: "issue-1",
        removedAgentNames: ["beta"],
      }),
    ).resolves.toBe("revoked");
    expect(store.escalationHandoff.update).toHaveBeenCalledWith({
      where: { id: current.id },
      data: { state: ESCALATION_HANDOFF_REVOKED },
    });
    expect(store.agentReportDedupe.updateMany).toHaveBeenCalledWith({
      where: { agentName: "alpha", idempotencyKey: "report-1" },
      data: { escalationTransfer: { applied: false, reason: "assignment-revoked" } },
    });
  });

  it("does not let a stale observation revoke a replacement epoch", async () => {
    const current = row({ updatedAt: new Date("2026-01-02T00:00:00Z") });
    const store = client(current);
    await expect(
      invalidateEscalationHandoffOnAssignmentChange(store, {
        issueId: "issue-1",
        removedAgentNames: ["beta"],
        expectedRowId: current.id,
        expectedUpdatedAt: new Date("2026-01-01T00:00:00Z"),
      }),
    ).resolves.toBe("not-applicable");
    expect(store.escalationHandoff.update).not.toHaveBeenCalled();
  });

  it("uses the observed row for invalidation without rereading a replacement", async () => {
    const expected = row({ state: ESCALATION_HANDOFF_APPLIED, appliedAt: new Date() });
    const replacement = row({ id: "handoff-2", state: ESCALATION_HANDOFF_APPLIED, appliedAt: new Date() });
    const store = client(replacement);

    await expect(
      invalidateEscalationHandoffOnAssignmentChange(store, {
        issueId: "issue-1",
        grantedAgentName: "gamma",
        expectedRow: expected,
      }),
    ).resolves.toBe("revoked");
    expect(store.escalationHandoff.findUnique).not.toHaveBeenCalled();
    expect(store.escalationHandoff.update).toHaveBeenCalledWith({
      where: { id: expected.id, updatedAt: expected.updatedAt },
      data: { state: ESCALATION_HANDOFF_REVOKED },
    });
  });

  it("revokes delivery without changing an applied report's result", async () => {
    const current = row({ state: ESCALATION_HANDOFF_APPLIED, appliedAt: new Date() });
    const store = client(current);
    await invalidateEscalationHandoffOnAssignmentChange(store, {
      issueId: "issue-1",
      grantedAgentName: "gamma",
    });
    expect(store.escalationHandoff.update).toHaveBeenCalledWith({
      where: { id: current.id },
      data: { state: ESCALATION_HANDOFF_REVOKED },
    });
    expect(store.agentReportDedupe.updateMany).not.toHaveBeenCalled();
  });

  it("reports failure when the invalidation read fails", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const store = client(row());
    store.escalationHandoff.findUnique.mockRejectedValue(new Error("database is down"));

    await expect(
      invalidateEscalationHandoffOnAssignmentChange(store, {
        issueId: "issue-1",
        grantedAgentName: "gamma",
      }),
    ).resolves.toBe("failed");
    expect(store.escalationHandoff.update).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it("reports failure when the revocation write fails", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const store = client(row());
    store.escalationHandoff.update.mockRejectedValue(new Error("row lock timeout"));

    await expect(
      invalidateEscalationHandoffOnAssignmentChange(store, {
        issueId: "issue-1",
        grantedAgentName: "gamma",
      }),
    ).resolves.toBe("failed");
    warnSpy.mockRestore();
  });

  it("treats a missing hand-off table as not applicable", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const store = client(row());
    store.escalationHandoff.findUnique.mockRejectedValue(
      Object.assign(new Error("table does not exist"), { code: "P2021" }),
    );

    await expect(
      invalidateEscalationHandoffOnAssignmentChange(store, {
        issueId: "issue-1",
        grantedAgentName: "gamma",
      }),
    ).resolves.toBe("not-applicable");
    expect(store.escalationHandoff.update).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it("keeps the revocation when only the dedupe stamp fails", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const store = client(row());
    store.agentReportDedupe.updateMany.mockRejectedValue(new Error("dedupe is down"));

    await expect(
      invalidateEscalationHandoffOnAssignmentChange(store, {
        issueId: "issue-1",
        grantedAgentName: "gamma",
      }),
    ).resolves.toBe("revoked");
    expect(store.escalationHandoff.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { state: ESCALATION_HANDOFF_REVOKED } }),
    );
    warnSpy.mockRestore();
  });

  it("re-validates stored brief text before transport", () => {
    expect(toEscalationHandoffTransport(row())).toEqual({
      ...BRIEF,
      lane: "frontier",
      identity: "beta",
    });
    expect(toEscalationHandoffTransport(row({ decisionNeeded: "" }))).toBeNull();
  });
});

describe("invalidation plan/apply split (#1918 review)", () => {
  it("plans a revocation for a foreign assignment change without writing", async () => {
    const current = row();
    const store = client(current);

    const plan = await planEscalationHandoffInvalidation(store, {
      issueId: "issue-1",
      grantedAgentName: "gamma",
    });

    expect(plan).toEqual({ kind: "revoke", row: current, fenceVersion: false });
    expect(store.escalationHandoff.update).not.toHaveBeenCalled();
    expect(store.agentReportDedupe.updateMany).not.toHaveBeenCalled();
  });

  it("plans a version-fenced revocation from the expected row without rereading", async () => {
    const current = row({ state: ESCALATION_HANDOFF_APPLIED, appliedAt: new Date() });
    const store = client(current);

    const plan = await planEscalationHandoffInvalidation(store, {
      issueId: "issue-1",
      grantedAgentName: "gamma",
      expectedRow: current,
    });

    expect(plan.kind).toBe("revoke");
    if (plan.kind !== "revoke") return;
    expect(plan.fenceVersion).toBe(true);
    expect(plan.row).toBe(current);
    expect(store.escalationHandoff.findUnique).not.toHaveBeenCalled();
  });

  it("plans nothing when the change keeps the hand-off's identity", async () => {
    const store = client(row());

    const plan = await planEscalationHandoffInvalidation(store, {
      issueId: "issue-1",
      grantedAgentName: "beta",
    });

    expect(plan.kind).toBe("not-applicable");
  });

  it("plans failed on a read error and not-applicable on a missing table", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const store = client(row());
    store.escalationHandoff.findUnique.mockRejectedValue(new Error("database is down"));
    await expect(
      planEscalationHandoffInvalidation(store, { issueId: "issue-1", grantedAgentName: "gamma" }),
    ).resolves.toEqual({ kind: "failed" });

    const driftStore = client(row());
    driftStore.escalationHandoff.findUnique.mockRejectedValue(
      Object.assign(new Error("table does not exist"), { code: "P2021" }),
    );
    await expect(
      planEscalationHandoffInvalidation(driftStore, { issueId: "issue-1", grantedAgentName: "gamma" }),
    ).resolves.toEqual({ kind: "not-applicable" });
    warnSpy.mockRestore();
  });

  it("applies the planned revocation on the given client, fencing the planned version", async () => {
    const current = row();
    const store = client(current);

    await expect(
      applyEscalationHandoffInvalidationPlan(store, { kind: "revoke", row: current, fenceVersion: true }),
    ).resolves.toBe("revoked");
    expect(store.escalationHandoff.update).toHaveBeenCalledWith({
      where: { id: current.id, updatedAt: current.updatedAt },
      data: { state: ESCALATION_HANDOFF_REVOKED },
    });

    const unfencedStore = client(row());
    await expect(
      applyEscalationHandoffInvalidationPlan(unfencedStore, { kind: "revoke", row: current, fenceVersion: false }),
    ).resolves.toBe("revoked");
    expect(unfencedStore.escalationHandoff.update).toHaveBeenCalledWith({
      where: { id: current.id },
      data: { state: ESCALATION_HANDOFF_REVOKED },
    });
  });

  it("reports failed when the revocation write fails", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const store = client(row());
    store.escalationHandoff.update.mockRejectedValue(new Error("row lock timeout"));

    await expect(
      applyEscalationHandoffInvalidationPlan(store, { kind: "revoke", row: row(), fenceVersion: false }),
    ).resolves.toBe("failed");
    warnSpy.mockRestore();
  });

  it("stamps only a pending epoch's report retry and tolerates stamp failure", async () => {
    const pending = row();
    const store = client(pending);
    await stampEscalationHandoffReportRevocation(store, pending);
    expect(store.agentReportDedupe.updateMany).toHaveBeenCalledWith({
      where: { agentName: "alpha", idempotencyKey: "report-1" },
      data: { escalationTransfer: { applied: false, reason: "assignment-revoked" } },
    });

    const applied = row({ state: ESCALATION_HANDOFF_APPLIED, appliedAt: new Date() });
    const appliedStore = client(applied);
    await stampEscalationHandoffReportRevocation(appliedStore, applied);
    expect(appliedStore.agentReportDedupe.updateMany).not.toHaveBeenCalled();

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const failingStore = client(row());
    failingStore.agentReportDedupe.updateMany.mockRejectedValue(new Error("database is down"));
    await expect(stampEscalationHandoffReportRevocation(failingStore, row())).resolves.toBeUndefined();
    warnSpy.mockRestore();
  });
});

describe("reconcileEscalationHandoffInvalidation (#1918 review)", () => {
  const revokePlan = () => ({ kind: "revoke", row: row(), fenceVersion: false }) as const;

  it("records the revocation when the intended owner label is live", async () => {
    // A failed region may have landed the remote write while the revocation
    // rolled back: the live intended assignment proves it, so the
    // revocation is recorded durably and the report retry is stamped.
    const current = row();
    const store = client(current);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    await reconcileEscalationHandoffInvalidation(
      store,
      { kind: "revoke", row: current, fenceVersion: false },
      async () => ["agent/gamma", "status/ready"],
      "agent/gamma",
    );

    expect(store.escalationHandoff.update).toHaveBeenCalledWith({
      where: { id: current.id },
      data: { state: ESCALATION_HANDOFF_REVOKED },
    });
    expect(store.agentReportDedupe.updateMany).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it("does nothing when the intended owner label is absent", async () => {
    // The remote write never landed (or a later writer replaced it): the
    // hand-off stays as-is and the operator retry converges.
    const store = client(row());

    await reconcileEscalationHandoffInvalidation(
      store,
      revokePlan(),
      async () => ["status/ready"],
      "agent/gamma",
    );

    expect(store.escalationHandoff.update).not.toHaveBeenCalled();
    expect(store.agentReportDedupe.updateMany).not.toHaveBeenCalled();
  });

  it("skips plans that are not revocations without reading", async () => {
    const store = client(row());
    const readLiveLabels = vi.fn(async () => ["agent/gamma"]);

    await reconcileEscalationHandoffInvalidation(store, { kind: "not-applicable" }, readLiveLabels, "agent/gamma");
    await reconcileEscalationHandoffInvalidation(store, { kind: "failed" }, readLiveLabels, "agent/gamma");

    expect(readLiveLabels).not.toHaveBeenCalled();
    expect(store.escalationHandoff.update).not.toHaveBeenCalled();
  });

  it("tolerates a read failure and an apply failure", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const readStore = client(row());
    await expect(
      reconcileEscalationHandoffInvalidation(
        readStore,
        revokePlan(),
        async () => {
          throw new Error("github is down");
        },
        "agent/gamma",
      ),
    ).resolves.toBeUndefined();
    expect(readStore.escalationHandoff.update).not.toHaveBeenCalled();

    const applyStore = client(row());
    applyStore.escalationHandoff.update.mockRejectedValue(new Error("database is down"));
    await expect(
      reconcileEscalationHandoffInvalidation(applyStore, revokePlan(), async () => ["agent/gamma"], "agent/gamma"),
    ).resolves.toBeUndefined();
    expect(applyStore.agentReportDedupe.updateMany).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });
});
