import { describe, expect, it, vi, beforeEach } from "vitest";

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
  };
  return { mocks, writes };
});

vi.mock("@/lib/prisma", () => ({ prisma: mocks }));

import { collectNeedsAttentionSnapshot } from "./needs-attention-snapshot";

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

describe("collectNeedsAttentionSnapshot", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.prFixQueueItem.findMany.mockResolvedValue([]);
    mocks.agentExecution.findMany.mockResolvedValue([]);
    mocks.ownershipReleaseIntent.findMany.mockResolvedValue([]);
    mocks.noPrConclusion.findMany.mockResolvedValue([]);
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
});
