import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";

const { mocks, writes } = vi.hoisted(() => {
  const writeMethodNames = ["create", "update", "updateMany", "upsert", "delete", "deleteMany"] as const;
  type MockFn = ReturnType<typeof vi.fn>;
  const writes: MockFn[] = [];
  const delegate = (reads: Record<string, MockFn>) => {
    const out: Record<string, MockFn> = { ...reads };
    for (const name of writeMethodNames) {
      const fn = vi.fn().mockRejectedValue(new Error(`write attempted: ${name}`));
      out[name] = fn;
      writes.push(fn);
    }
    return out;
  };
  const mocks = {
    prFixQueueItem: delegate({ findMany: vi.fn() }),
    agentExecution: delegate({ findMany: vi.fn() }),
    ownershipReleaseIntent: delegate({ findMany: vi.fn() }),
    noPrConclusion: delegate({ findMany: vi.fn() }),
    issue: delegate({ findMany: vi.fn() }),
  };
  return { mocks, writes };
});

vi.mock("@/lib/prisma", () => ({ prisma: mocks }));

import { collectNeedsAttentionSnapshot } from "./needs-attention-snapshot";
import { resetLaneConfig, setLaneConfig } from "./lane-config";

const NOW = new Date("2026-11-04T12:00:00.000Z");

const PR_FIX_ROW = {
  id: "pf1",
  repo: "org/repo",
  pr: 7,
  issue: 42,
  url: null,
  title: "Blocked fix",
  status: "BLOCKED",
  lane: "NEEDS_HUMAN",
  type: "CI_FAILURE",
  outcome: "human_decision",
  decisionDetail: { question: "Keep or revert?", options: ["keep", "revert"], evidence: "ci log" },
  queuedAt: new Date("2026-11-04T10:00:00.000Z"),
};

const EXECUTION_ROW = {
  id: "exec1",
  agentName: "alpha",
  executionState: "AWAITING_REVIEW",
  endedAt: null,
  startedAt: new Date("2026-11-04T09:00:00.000Z"),
  lastObservedAt: new Date("2026-11-04T11:00:00.000Z"),
  workRefUrl: "https://github.com/org/repo/pull/9",
  pullRequestNumber: 9,
  summary: null,
};

const INTENT_ROW = {
  id: "intent1",
  agentName: "alpha",
  agentLabel: "agent/alpha",
  phase: "pending",
  parkedAt: new Date("2026-11-04T08:00:00.000Z"),
  issue: {
    number: 5,
    title: "Stale claim",
    url: "https://github.com/owner/repo/issues/5",
    repository: { fullName: "owner/repo" },
  },
};

const NO_PR_ROW = {
  id: "noprc1",
  agentName: "beta",
  outcome: "no_changes_needed",
  summary: null,
  createdAt: new Date("2026-11-04T07:00:00.000Z"),
  issue: {
    number: 11,
    title: "Already done",
    url: "https://github.com/owner/repo/issues/11",
    repository: { fullName: "owner/repo" },
  },
};

const HOLD_ROW = {
  id: "hold1",
  repo: "org/repo",
  pr: 7,
  issue: 42,
  claimant: null,
  claimantSource: "missing",
  demotionDeferredAt: new Date("2026-11-04T06:00:00.000Z"),
  demotionDeferredIssue: null,
};

const ESCALATION_ISSUE_ROW = {
  number: 42,
  title: "Design the API",
  url: "https://github.com/org/repo/issues/42",
  currentLane: "frontier",
  repository: { fullName: "org/repo" },
};

/** A lane set with an explicit escalation lane (#1713's precondition). */
const MULTI_LANE = {
  lanes: [
    { id: "local", title: "Local", claimable: true, role: "default" as const },
    { id: "frontier", title: "Frontier", claimable: true, role: "escalation" as const },
    { id: "backlog", title: "Backlog", claimable: false },
  ],
};

describe("collectNeedsAttentionSnapshot", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.prFixQueueItem.findMany.mockResolvedValue([]);
    mocks.agentExecution.findMany.mockResolvedValue([]);
    mocks.ownershipReleaseIntent.findMany.mockResolvedValue([]);
    mocks.noPrConclusion.findMany.mockResolvedValue([]);
    mocks.issue.findMany.mockResolvedValue([]);
  });

  it("selects only the two human-unblockable PR-fix statuses", async () => {
    await collectNeedsAttentionSnapshot(NOW);

    expect(mocks.prFixQueueItem.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { status: { in: ["BLOCKED", "PARKED"] } },
        select: expect.objectContaining({
          status: true,
          outcome: true,
          decisionDetail: true,
          queuedAt: true,
        }),
      }),
    );
  });

  it("selects only live AWAITING_REVIEW executions (endedAt null)", async () => {
    await collectNeedsAttentionSnapshot(NOW);

    expect(mocks.agentExecution.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { executionState: "AWAITING_REVIEW", endedAt: null },
        select: expect.objectContaining({
          executionState: true,
          endedAt: true,
          workRefUrl: true,
          pullRequestNumber: true,
        }),
      }),
    );
  });

  it("selects only pending, parked ownership release intents (#1254 §8.7)", async () => {
    await collectNeedsAttentionSnapshot(NOW);

    expect(mocks.ownershipReleaseIntent.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { phase: "pending", parkedAt: { not: null } },
        select: expect.objectContaining({
          parkedAt: true,
          issue: expect.objectContaining({
            select: expect.objectContaining({ repository: { select: { fullName: true } } }),
          }),
        }),
      }),
    );
  });

  it("selects every live no-PR-conclusion park without a restrictive where (#1506)", async () => {
    await collectNeedsAttentionSnapshot(NOW);

    const [arg] = mocks.noPrConclusion.findMany.mock.calls[0] as [Record<string, unknown>];
    expect(arg).not.toHaveProperty("where");
    expect(arg.select).toEqual(
      expect.objectContaining({
        outcome: true,
        createdAt: true,
        issue: {
          select: { number: true, title: true, url: true, repository: { select: { fullName: true } } },
        },
      }),
    );
  });

  it("maps every source row into the derived snapshot, flattening the nested repository", async () => {
    mocks.prFixQueueItem.findMany.mockResolvedValue([PR_FIX_ROW]);
    mocks.agentExecution.findMany.mockResolvedValue([EXECUTION_ROW]);
    mocks.ownershipReleaseIntent.findMany.mockResolvedValue([INTENT_ROW]);
    mocks.noPrConclusion.findMany.mockResolvedValue([NO_PR_ROW]);

    const snapshot = await collectNeedsAttentionSnapshot(NOW);

    expect(snapshot.now).toBe(NOW.toISOString());
    expect(snapshot.items.map((i) => i.category)).toEqual([
      "human_decision",
      "ownership_parked",
      "no_pr_conclusion",
      "review_ready",
    ]);

    const humanDecision = snapshot.items.find((i) => i.category === "human_decision")!;
    expect(humanDecision.id).toBe("human_decision:pf1");
    expect(humanDecision.repo).toBe("org/repo");
    expect(humanDecision.prNumber).toBe(7);
    expect(humanDecision.issueNumber).toBe(42);
    expect(humanDecision.url).toBe("https://github.com/org/repo/pull/7");
    expect(humanDecision.decision).toEqual({
      question: "Keep or revert?",
      options: ["keep", "revert"],
      evidence: "ci log",
    });

    // The nested Prisma select must flatten to `repoFullName` for the pure
    // derivation, otherwise the ownership/no-PR items lose their repo identity.
    const ownership = snapshot.items.find((i) => i.category === "ownership_parked")!;
    expect(ownership.repo).toBe("owner/repo");
    expect(ownership.issueNumber).toBe(5);
    expect(ownership.url).toBe("https://github.com/owner/repo/issues/5");

    const noPr = snapshot.items.find((i) => i.category === "no_pr_conclusion")!;
    expect(noPr.repo).toBe("owner/repo");
    expect(noPr.issueNumber).toBe(11);
    expect(noPr.reason).toContain("agent beta reported no_changes_needed");

    const reviewReady = snapshot.items.find((i) => i.category === "review_ready")!;
    expect(reviewReady.repo).toBe("org/repo");
    expect(reviewReady.prNumber).toBe(9);
  });

  it("tolerates an attention row without its joined issue (no crash, null identity)", async () => {
    mocks.ownershipReleaseIntent.findMany.mockResolvedValue([{ ...INTENT_ROW, issue: null }]);
    mocks.noPrConclusion.findMany.mockResolvedValue([{ ...NO_PR_ROW, issue: null }]);

    const snapshot = await collectNeedsAttentionSnapshot(NOW);

    const ownership = snapshot.items.find((i) => i.category === "ownership_parked")!;
    expect(ownership.repo).toBeNull();
    expect(ownership.issueNumber).toBeNull();
    expect(ownership.url).toBeNull();

    const noPr = snapshot.items.find((i) => i.category === "no_pr_conclusion")!;
    expect(noPr.repo).toBeNull();
    expect(noPr.issueNumber).toBeNull();
  });

  it("returns an empty snapshot for healthy state", async () => {
    const snapshot = await collectNeedsAttentionSnapshot(NOW);
    expect(snapshot).toEqual({ now: NOW.toISOString(), items: [] });
  });

  it("is read-only: never issues a write against any attention source", async () => {
    mocks.prFixQueueItem.findMany.mockResolvedValue([PR_FIX_ROW]);
    mocks.agentExecution.findMany.mockResolvedValue([EXECUTION_ROW]);
    mocks.ownershipReleaseIntent.findMany.mockResolvedValue([INTENT_ROW]);
    mocks.noPrConclusion.findMany.mockResolvedValue([NO_PR_ROW]);

    await collectNeedsAttentionSnapshot(NOW);

    for (const write of writes) {
      expect(write).not.toHaveBeenCalled();
    }
  });

  describe("held-escalation rows (#1797)", () => {
    afterEach(() => {
      resetLaneConfig();
      delete process.env.DISPATCH_PR_FIX_AGENTS;
    });

    it("selects only escalation rows the demotion deferred for a missing claimant", async () => {
      setLaneConfig(MULTI_LANE);
      await collectNeedsAttentionSnapshot(NOW);

      const holdCall = (mocks.prFixQueueItem.findMany.mock.calls as [Record<string, unknown>?][]).find(
        ([arg]) => (arg?.where as Record<string, unknown> | undefined)?.demotionDeferredReason !== undefined,
      );
      expect(holdCall?.[0]).toEqual(
        expect.objectContaining({
          where: {
            lane: "ESCALATED",
            type: { not: "REBASE" },
            demotionDeferredReason: "claimant-unresolved",
            demotionDeferredAt: { not: null },
          },
          select: expect.objectContaining({
            claimant: true,
            claimantSource: true,
            demotionDeferredAt: true,
            demotionDeferredIssue: true,
          }),
        }),
      );
    });

    it("stays inert with no explicit escalation lane: no issue read, no item", async () => {
      // A lane set declaring no escalation lane runs no #1713 demotion, so nothing
      // can be held (#1503's explicitness rule). Set explicitly: this file shares
      // the lane-config module, so "whatever the default is" is not a premise.
      resetLaneConfig();
      mocks.prFixQueueItem.findMany.mockResolvedValue([HOLD_ROW]);

      const snapshot = await collectNeedsAttentionSnapshot(NOW);

      expect(snapshot.items).toEqual([]);
      expect(mocks.issue.findMany).not.toHaveBeenCalled();
    });

    it("surfaces the held issue, identified by the issue and actionable on the row", async () => {
      setLaneConfig(MULTI_LANE);
      mocks.prFixQueueItem.findMany.mockImplementation((args: { where?: Record<string, unknown> }) =>
        Promise.resolve(args?.where?.lane === "ESCALATED" ? [HOLD_ROW] : []),
      );
      mocks.issue.findMany.mockResolvedValue([ESCALATION_ISSUE_ROW]);

      const snapshot = await collectNeedsAttentionSnapshot(NOW);

      expect(snapshot.items).toHaveLength(1);
      const item = snapshot.items[0];
      expect(item.category).toBe("unowned_escalation");
      expect(item.id).toBe("unowned_escalation:hold1");
      expect(item.title).toBe("Design the API");
      expect(item.issueNumber).toBe(42);
      expect(item.prNumber).toBeNull();
      expect(item.url).toBe("https://github.com/org/repo/issues/42");
      expect(item.ageStartedAt).toBe("2026-11-04T06:00:00.000Z");
      expect(item.unownedEscalation?.repo).toBe("org/repo");
      expect(item.unownedEscalation?.pr).toBe(7);
    });

    it("asks for the linked issues case-insensitively on repo (#1145 casing rule)", async () => {
      setLaneConfig(MULTI_LANE);
      mocks.prFixQueueItem.findMany.mockImplementation((args: { where?: Record<string, unknown> }) =>
        Promise.resolve(args?.where?.lane === "ESCALATED" ? [HOLD_ROW] : []),
      );
      mocks.issue.findMany.mockResolvedValue([{ ...ESCALATION_ISSUE_ROW, repository: { fullName: "Org/Repo" } }]);

      const snapshot = await collectNeedsAttentionSnapshot(NOW);

      const args = mocks.issue.findMany.mock.calls[0]?.[0] as {
        where: { repository: { fullName: { in: unknown[]; mode?: string } }; number: { in: unknown[] } };
      };
      expect(args.where.repository.fullName).toEqual({ in: ["org/repo"], mode: "insensitive" });
      expect(args.where.number).toEqual({ in: [42] });
      expect(snapshot.items.map((i) => i.id)).toEqual(["unowned_escalation:hold1"]);
    });

    it("drops a row whose issue is no longer escalation-classified (the stall is gone)", async () => {
      setLaneConfig(MULTI_LANE);
      mocks.prFixQueueItem.findMany.mockImplementation((args: { where?: Record<string, unknown> }) =>
        Promise.resolve(args?.where?.lane === "ESCALATED" ? [HOLD_ROW] : []),
      );
      mocks.issue.findMany.mockResolvedValue([{ ...ESCALATION_ISSUE_ROW, currentLane: "local" }]);

      const snapshot = await collectNeedsAttentionSnapshot(NOW);

      expect(snapshot.items).toEqual([]);
    });

    it("drops a deferral whose row names no issue at all, without reading any issue", async () => {
      // No stored issue AND no stamped issue: there is no known issue to join
      // the stall to, so the row cannot be shown.
      setLaneConfig(MULTI_LANE);
      mocks.prFixQueueItem.findMany.mockImplementation((args: { where?: Record<string, unknown> }) =>
        Promise.resolve(
          args?.where?.lane === "ESCALATED"
            ? [{ ...HOLD_ROW, issue: null, demotionDeferredIssue: null }]
            : [],
        ),
      );

      const snapshot = await collectNeedsAttentionSnapshot(NOW);

      expect(snapshot.items).toEqual([]);
      expect(mocks.issue.findMany).not.toHaveBeenCalled();
    });

    it("surfaces a deferral whose row has no stored issue but a stamped one", async () => {
      // The demotion holds a row whose stored `issue` is null (the issue comes
      // from the demotion input), so the stamp names it: the stall must not
      // disappear from the view.
      setLaneConfig(MULTI_LANE);
      mocks.prFixQueueItem.findMany.mockImplementation((args: { where?: Record<string, unknown> }) =>
        Promise.resolve(
          args?.where?.lane === "ESCALATED"
            ? [{ ...HOLD_ROW, issue: null, demotionDeferredIssue: 42 }]
            : [],
        ),
      );
      mocks.issue.findMany.mockResolvedValue([ESCALATION_ISSUE_ROW]);

      const snapshot = await collectNeedsAttentionSnapshot(NOW);

      expect(snapshot.items).toHaveLength(1);
      const item = snapshot.items[0];
      expect(item.id).toBe("unowned_escalation:hold1");
      expect(item.issueNumber).toBe(42);
      expect(item.url).toBe("https://github.com/org/repo/issues/42");
      const args = mocks.issue.findMany.mock.calls[0]?.[0] as {
        where: { number: { in: number[] } };
      };
      expect(args.where.number.in).toEqual([42]);
    });

    it("prefers the stamped issue over the row's stored one", async () => {
      // The stamp names the issue the demotion actually held; the stored
      // `issue` column can lag behind it.
      setLaneConfig(MULTI_LANE);
      mocks.prFixQueueItem.findMany.mockImplementation((args: { where?: Record<string, unknown> }) =>
        Promise.resolve(
          args?.where?.lane === "ESCALATED"
            ? [{ ...HOLD_ROW, issue: 7, demotionDeferredIssue: 42 }]
            : [],
        ),
      );
      mocks.issue.findMany.mockResolvedValue([ESCALATION_ISSUE_ROW]);

      const snapshot = await collectNeedsAttentionSnapshot(NOW);

      expect(snapshot.items).toHaveLength(1);
      expect(snapshot.items[0].issueNumber).toBe(42);
      const args = mocks.issue.findMany.mock.calls[0]?.[0] as {
        where: { number: { in: number[] } };
      };
      expect(args.where.number.in).toEqual([42]);
    });

    it("honours the declared PR-fix worker space when deciding who owns the row", async () => {
      setLaneConfig(MULTI_LANE);
      process.env.DISPATCH_PR_FIX_AGENTS = "alpha";
      mocks.prFixQueueItem.findMany.mockImplementation((args: { where?: Record<string, unknown> }) =>
        Promise.resolve(
          args?.where?.lane === "ESCALATED"
            ? [
                // A declared worker: dispatchable, so nothing is held for it.
                { ...HOLD_ROW, id: "owned", claimant: "alpha", claimantSource: "agent-label" },
                // A name outside the declared space: the gate refuses it, so the
                // operator has to transfer it.
                { ...HOLD_ROW, id: "human", claimant: "someone", claimantSource: "owner-label" },
              ]
            : [],
        ),
      );
      mocks.issue.findMany.mockResolvedValue([ESCALATION_ISSUE_ROW, { ...ESCALATION_ISSUE_ROW, number: 43 }]);

      const snapshot = await collectNeedsAttentionSnapshot(NOW);

      expect(snapshot.items.map((i) => [i.id, i.unownedEscalation?.pr])).toEqual([
        ["unowned_escalation:human", 7],
      ]);
    });
  });
});
