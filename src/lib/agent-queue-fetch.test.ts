import { describe, it, expect, vi, beforeEach } from "vitest";

const { mocks } = vi.hoisted(() => ({
  mocks: {
    findMany: vi.fn(),
    buildAgentQueue: vi.fn(),
    listQueuedPrFixItems: vi.fn(),
    toAgentQueuePrFixItem: vi.fn((x: unknown) => x),
    findLeasedIssueIds: vi.fn(),
    resolveRequestLane: vi.fn(),
    getLaneIds: vi.fn(() => ["local", "cloud", "frontier", "backlog"]),
    prFixLaneForRequest: vi.fn((l: string | null | undefined) => (!l ? undefined : l === "frontier" ? "ESCALATED" : l === "local" ? "NORMAL" : null)),
    parseExcludedLabels: vi.fn(() => []),
    // #1506: the terminal no-PR conclusion park ledger read/cleanup.
    noPrFindMany: vi.fn().mockResolvedValue([]),
    noPrDeleteMany: vi.fn().mockResolvedValue({ count: 0 }),
    // #1562: the repeated-blocked-settlement park ledger read/cleanup.
    blockedFindMany: vi.fn().mockResolvedValue([]),
    blockedDeleteMany: vi.fn().mockResolvedValue({ count: 0 }),
    // #1917: the durable escalation hand-off read, and the claim read that
    // can consume it.
    escalationHandoffFindMany: vi.fn().mockResolvedValue([]),
    escalationFindMany: vi.fn().mockResolvedValue([]),
    // the live label read that proves the destination still
    // holds the issue, and the assignment-change invalidation it triggers.
    getLiveIssueLabels: vi.fn().mockResolvedValue(["agent/beta", "status/ready"]),
    escalationHandoffFindUnique: vi.fn().mockResolvedValue(null),
    escalationHandoffUpdate: vi.fn().mockResolvedValue({}),
    escalationHandoffUpdateMany: vi.fn().mockResolvedValue({ count: 0 }),
    agentReportDedupeUpdateMany: vi.fn().mockResolvedValue({ count: 0 }),
  },
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    issue: { findMany: mocks.findMany },
    noPrConclusion: { findMany: mocks.noPrFindMany, deleteMany: mocks.noPrDeleteMany },
    blockedExternalPark: { findMany: mocks.blockedFindMany, deleteMany: mocks.blockedDeleteMany },
    issueLifecycleEvent: { findMany: mocks.escalationFindMany },
    escalationHandoff: {
      findMany: mocks.escalationHandoffFindMany,
      findUnique: mocks.escalationHandoffFindUnique,
      update: mocks.escalationHandoffUpdate,
      updateMany: mocks.escalationHandoffUpdateMany,
    },
    agentReportDedupe: { updateMany: mocks.agentReportDedupeUpdateMany },
  },
  asPrFixQueueClient: (c: unknown) => c,
}));
vi.mock("@/lib/claim-gate", () => ({ getLiveIssueLabels: mocks.getLiveIssueLabels }));
vi.mock("@/lib/agent-queue", () => ({ buildAgentQueue: mocks.buildAgentQueue }));
vi.mock("@/lib/pr-fix-queue", () => ({
  listQueuedPrFixItems: mocks.listQueuedPrFixItems,
  toAgentQueuePrFixItem: mocks.toAgentQueuePrFixItem,
}));
vi.mock("@/lib/lease", () => ({ findLeasedIssueIds: mocks.findLeasedIssueIds }));
vi.mock("@/lib/config", () => ({ parseExcludedLabels: mocks.parseExcludedLabels }));
vi.mock("@/lib/lane-config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/lane-config")>();
  return {
    ...actual,
    resolveRequestLane: mocks.resolveRequestLane,
    getLaneIds: mocks.getLaneIds,
    prFixLaneForRequest: mocks.prFixLaneForRequest,
  };
});

import { fetchAgentQueueData } from "./agent-queue-fetch";
import { computeConclusionContentFingerprint } from "@/lib/no-pr-conclusion";

function issue(id: string, over: Record<string, unknown> = {}) {
  return { id, number: 1, title: `#${id}`, url: "u", labels: [], currentLane: "local", decomposed: false, repository: { fullName: "org/repo" }, ...over };
}

function params(over: { agentName?: string; lane?: string | null } = {}) {
  return { agentName: "a", lane: null, excludeDecomposed: false, includeClaimed: false, includeRenovate: false, ...over };
}

beforeEach(() => {
  vi.clearAllMocks();
  delete process.env.DISPATCH_NO_PR_CONCLUSION_MODE;
  delete process.env.DISPATCH_QUEUE_ADMISSION_MODE;
  delete process.env.DISPATCH_BLOCKED_EXTERNAL_PARK_MODE;
  delete process.env.DISPATCH_BLOCKED_EXTERNAL_PARK_THRESHOLD;
  mocks.findMany.mockResolvedValue([]);
  mocks.findLeasedIssueIds.mockResolvedValue([]);
  mocks.listQueuedPrFixItems.mockResolvedValue([]);
  mocks.buildAgentQueue.mockReturnValue([]);
  mocks.resolveRequestLane.mockReturnValue(null);
  mocks.noPrFindMany.mockResolvedValue([]);
  mocks.noPrDeleteMany.mockResolvedValue({ count: 0 });
  mocks.blockedFindMany.mockResolvedValue([]);
  mocks.blockedDeleteMany.mockResolvedValue({ count: 0 });
  mocks.escalationHandoffFindMany.mockResolvedValue([]);
  mocks.escalationFindMany.mockResolvedValue([]);
  mocks.getLiveIssueLabels.mockResolvedValue(["agent/beta", "status/ready"]);
  mocks.escalationHandoffFindUnique.mockResolvedValue(null);
  mocks.escalationHandoffUpdate.mockResolvedValue({});
  mocks.escalationHandoffUpdateMany.mockResolvedValue({ count: 0 });
  mocks.agentReportDedupeUpdateMany.mockResolvedValue({ count: 0 });
});

describe("fetchAgentQueueData", () => {
  it("marks the lane invalid when a lane is given but resolves to null", async () => {
    mocks.resolveRequestLane.mockReturnValue(null);
    const r = await fetchAgentQueueData(params({ lane: "bogus" }));
    expect(r.laneValid).toBe(false);
    expect(r.resolvedLane).toBeNull();
    expect(mocks.listQueuedPrFixItems).not.toHaveBeenCalled();
    expect(mocks.findMany).not.toHaveBeenCalled();
  });

  it("treats an absent lane as valid and leaves PR-fix work unfiltered", async () => {
    const r = await fetchAgentQueueData(params());
    expect(r.laneValid).toBe(true);
    expect(mocks.listQueuedPrFixItems).toHaveBeenCalledWith(expect.anything(), { lane: undefined });
  });

  it("treats a resolvable lane as valid and passes it to the ranker", async () => {
    mocks.resolveRequestLane.mockReturnValue("local");
    const r = await fetchAgentQueueData(params({ lane: "normal" }));
    expect(r.laneValid).toBe(true);
    expect(r.resolvedLane).toBe("local");
    expect(mocks.buildAgentQueue).toHaveBeenCalledWith(expect.any(Array), "a", expect.objectContaining({ lane: "local" }));
  });

  it("excludes issues with active leases from other agents before ranking", async () => {
    mocks.findMany.mockResolvedValue([issue("keep"), issue("leased")]);
    mocks.findLeasedIssueIds.mockResolvedValue(["leased"]);

    await fetchAgentQueueData(params());

    const ranked = mocks.buildAgentQueue.mock.calls[0][0] as Array<{ issueId: string }>;
    expect(ranked.map((i) => i.issueId)).toEqual(["keep"]);
  });

  it("does not filter Renovate issues at the DB level — buildAgentQueue owns that decision", async () => {
    await fetchAgentQueueData(params());

    const where = mocks.findMany.mock.calls[0][0].where;
    expect(where).toEqual({ state: "open", repository: { enabled: true } });
  });

  it("forwards includeRenovate to buildAgentQueue", async () => {
    await fetchAgentQueueData({ ...params(), includeRenovate: true });
    expect(mocks.buildAgentQueue).toHaveBeenCalledWith(expect.any(Array), "a", expect.objectContaining({ includeRenovate: true }));

    await fetchAgentQueueData(params());
    expect(mocks.buildAgentQueue).toHaveBeenLastCalledWith(expect.any(Array), "a", expect.objectContaining({ includeRenovate: false }));
  });

  it("returns the ranked queue, mapped pr-fix items, and available lanes", async () => {
    mocks.buildAgentQueue.mockReturnValue([{ issueId: "x" }]);
    mocks.listQueuedPrFixItems.mockResolvedValue([{ id: "pf1" }]);

    const r = await fetchAgentQueueData(params());

    expect(r.rankedQueue).toEqual([{ issueId: "x" }]);
    expect(r.prFixItems).toEqual([{ id: "pf1" }]);
    expect(r.availableLanes).toEqual(["local", "cloud", "frontier", "backlog"]);
  });

  it("derives the PR-fix lane from the resolved request lane (#1046)", async () => {
    // Normal configured lane → NORMAL PR-fix filter
    mocks.resolveRequestLane.mockReturnValue("local");
    await fetchAgentQueueData(params({ lane: "normal" }));
    expect(mocks.listQueuedPrFixItems).toHaveBeenLastCalledWith(expect.anything(), { lane: "NORMAL" });

    // Escalation lane → ESCALATED PR-fix filter
    mocks.resolveRequestLane.mockReturnValue("frontier");
    await fetchAgentQueueData(params({ lane: "escalated" }));
    expect(mocks.listQueuedPrFixItems).toHaveBeenLastCalledWith(expect.anything(), { lane: "ESCALATED" });

    mocks.listQueuedPrFixItems.mockClear();
    mocks.resolveRequestLane.mockReturnValue("backlog");
    expect((await fetchAgentQueueData(params({ lane: "backlog" }))).prFixItems).toEqual([]);
    mocks.resolveRequestLane.mockReturnValue("cloud");
    expect((await fetchAgentQueueData(params({ lane: "cloud" }))).prFixItems).toEqual([]);
    expect(mocks.listQueuedPrFixItems).not.toHaveBeenCalled();
  });
});

describe("fetchAgentQueueData — terminal no-PR conclusion park (#1506)", () => {
  // Build a live park row for issue `id`: its fingerprint matches the issue's
  // current title/body, so `loadLiveNoPrConclusions` treats it as live.
  function parkFor(id: string, over: Record<string, unknown> = {}) {
    return {
      id: `park-${id}`,
      issueId: id,
      agentName: "worker",
      outcome: "no_changes_needed",
      contentFingerprint: computeConclusionContentFingerprint({ title: `#${id}`, body: null }),
      createdAt: new Date("2026-01-01T00:00:00Z"),
      summary: "no PR needed",
      ...over,
    };
  }

  it("enforce: a live park withholds the issue into withheldQueue and out of rankedQueue", async () => {
    process.env.DISPATCH_NO_PR_CONCLUSION_MODE = "enforce";
    mocks.findMany.mockResolvedValue([issue("parked")]);
    mocks.noPrFindMany.mockResolvedValue([parkFor("parked")]);
    mocks.buildAgentQueue.mockReturnValue([{ issueId: "parked", title: "#parked", labels: [] }]);

    const r = await fetchAgentQueueData(params());

    expect(r.rankedQueue).toEqual([]);
    expect(r.withheldQueue).toEqual([
      expect.objectContaining({
        issueId: "parked",
        claimable: false,
        noPrConclusion: expect.objectContaining({ agentName: "worker", outcome: "no_changes_needed" }),
      }),
    ]);
    // fullQueue retains the parked issue for linked-PR follow-up routing.
    expect(r.fullQueue.map((i) => i.issueId)).toEqual(["parked"]);
  });

  it("audit mode: a live park attaches the mark but withholds nothing", async () => {
    process.env.DISPATCH_NO_PR_CONCLUSION_MODE = "audit";
    mocks.findMany.mockResolvedValue([issue("parked")]);
    mocks.noPrFindMany.mockResolvedValue([parkFor("parked")]);
    mocks.buildAgentQueue.mockReturnValue([{ issueId: "parked", title: "#parked", labels: [] }]);

    const r = await fetchAgentQueueData(params());

    expect(r.withheldQueue).toEqual([]);
    expect(r.rankedQueue).toEqual([
      expect.objectContaining({
        issueId: "parked",
        noPrConclusion: expect.objectContaining({ agentName: "worker", outcome: "no_changes_needed" }),
      }),
    ]);
    expect(r.fullQueue.map((i) => i.issueId)).toEqual(["parked"]);
  });

  it("admission-audit + conclusion-enforce: the park still withholds (#1506 knob independence)", async () => {
    process.env.DISPATCH_NO_PR_CONCLUSION_MODE = "enforce";
    process.env.DISPATCH_QUEUE_ADMISSION_MODE = "audit";
    // labels [] keeps grooming admission "not_gated": the withheld entry can
    // only come from the park, proving the two knobs are independent.
    mocks.findMany.mockResolvedValue([issue("parked")]);
    mocks.noPrFindMany.mockResolvedValue([parkFor("parked")]);
    mocks.buildAgentQueue.mockReturnValue([{ issueId: "parked", title: "#parked", labels: [] }]);

    const r = await fetchAgentQueueData(params());

    expect(r.admissionMode).toBe("audit");
    // Admission audit annotates without filtering, but the enforce park split
    // must still run: the parked issue is not implementation pickup.
    expect(r.rankedQueue).toEqual([]);
    expect(r.withheldQueue).toEqual([
      expect.objectContaining({
        issueId: "parked",
        claimable: false,
        noPrConclusion: expect.objectContaining({ agentName: "worker" }),
      }),
    ]);
    expect(r.fullQueue.map((i) => i.issueId)).toEqual(["parked"]);
  });

  it("a ledger read failure degrades the poll open instead of halting pickup", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    process.env.DISPATCH_NO_PR_CONCLUSION_MODE = "enforce";
    mocks.findMany.mockResolvedValue([issue("parked")]);
    mocks.noPrFindMany.mockRejectedValue(new Error("table missing"));
    mocks.buildAgentQueue.mockReturnValue([{ issueId: "parked", title: "#parked", labels: [] }]);

    const r = await fetchAgentQueueData(params());

    expect(r.rankedQueue.map((i) => i.issueId)).toEqual(["parked"]);
    expect(r.withheldQueue).toEqual([]);
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it("off: no park ledger read and no mark is attached", async () => {
    process.env.DISPATCH_NO_PR_CONCLUSION_MODE = "off";
    mocks.findMany.mockResolvedValue([issue("parked")]);
    mocks.noPrFindMany.mockResolvedValue([parkFor("parked")]);
    mocks.buildAgentQueue.mockReturnValue([{ issueId: "parked", title: "#parked", labels: [] }]);

    const r = await fetchAgentQueueData(params());

    expect(mocks.noPrFindMany).not.toHaveBeenCalled();
    expect(r.rankedQueue).toEqual([{ issueId: "parked", title: "#parked", labels: [] }]);
    expect(r.withheldQueue).toEqual([]);
    expect(r.rankedQueue[0].noPrConclusion).toBeUndefined();
  });

  it("an expired park (fingerprint mismatch) is not live: nothing withheld, stale row cleaned up", async () => {
    process.env.DISPATCH_NO_PR_CONCLUSION_MODE = "enforce";
    mocks.findMany.mockResolvedValue([issue("edited")]);
    // Recorded against old content; the issue's title has since moved, so the
    // fingerprint no longer matches — the park ended the moment the edit landed.
    const staleRow = parkFor("edited", {
      contentFingerprint: computeConclusionContentFingerprint({ title: "#edited-OLD", body: null }),
    });
    mocks.noPrFindMany.mockResolvedValue([staleRow]);
    mocks.buildAgentQueue.mockReturnValue([{ issueId: "edited", title: "#edited", labels: [] }]);

    const r = await fetchAgentQueueData(params());

    expect(r.rankedQueue.map((i) => i.issueId)).toEqual(["edited"]);
    expect(r.withheldQueue).toEqual([]);
    expect(r.rankedQueue[0].noPrConclusion).toBeUndefined();
    expect(mocks.noPrDeleteMany).toHaveBeenCalledWith({ where: { id: { in: ["park-edited"] } } });
  });
});

describe("fetchAgentQueueData — repeated blocked-external settlement park (#1562)", () => {
  // Build a LIVE blocked-external row for issue `id`: fingerprint matches the
  // issue's current title/body and the count has reached the default
  // threshold (3), so the loader treats it as a live park.
  function blockedFor(id: string, over: Record<string, unknown> = {}) {
    return {
      id: `blocked-${id}`,
      issueId: id,
      agentName: "courier",
      outcome: "blocked",
      descriptor: "blocked:abc123",
      consecutiveCount: 3,
      summary: "harness missing on main",
      contentFingerprint: computeConclusionContentFingerprint({ title: `#${id}`, body: null }),
      lastSettledAt: new Date("2026-11-06T12:00:00Z"),
      createdAt: new Date("2026-11-06T00:00:00Z"),
      updatedAt: new Date("2026-11-06T12:00:00Z"),
      ...over,
    };
  }

  it("enforce: a live park withholds the issue into withheldQueue and out of rankedQueue", async () => {
    process.env.DISPATCH_BLOCKED_EXTERNAL_PARK_MODE = "enforce";
    mocks.findMany.mockResolvedValue([issue("looped")]);
    mocks.blockedFindMany.mockResolvedValue([blockedFor("looped")]);
    mocks.buildAgentQueue.mockReturnValue([{ issueId: "looped", title: "#looped", labels: [] }]);

    const r = await fetchAgentQueueData(params());

    expect(r.rankedQueue).toEqual([]);
    expect(r.withheldQueue).toEqual([
      expect.objectContaining({
        issueId: "looped",
        claimable: false,
        blockedExternalPark: expect.objectContaining({ agentName: "courier", count: 3, threshold: 3 }),
      }),
    ]);
    expect(r.fullQueue.map((i) => i.issueId)).toEqual(["looped"]);
  });

  it("a sub-threshold counter is not a park: nothing withheld", async () => {
    process.env.DISPATCH_BLOCKED_EXTERNAL_PARK_MODE = "enforce";
    mocks.findMany.mockResolvedValue([issue("looped")]);
    mocks.blockedFindMany.mockResolvedValue([blockedFor("looped", { consecutiveCount: 2 })]);
    mocks.buildAgentQueue.mockReturnValue([{ issueId: "looped", title: "#looped", labels: [] }]);

    const r = await fetchAgentQueueData(params());

    expect(r.rankedQueue.map((i) => i.issueId)).toEqual(["looped"]);
    expect(r.withheldQueue).toEqual([]);
    // The counter still annotates the item in a non-off mode.
    expect(r.rankedQueue[0].blockedExternalPark).toBeUndefined();
  });

  it("audit mode: a live park attaches the mark but withholds nothing", async () => {
    process.env.DISPATCH_BLOCKED_EXTERNAL_PARK_MODE = "audit";
    mocks.findMany.mockResolvedValue([issue("looped")]);
    mocks.blockedFindMany.mockResolvedValue([blockedFor("looped")]);
    mocks.buildAgentQueue.mockReturnValue([{ issueId: "looped", title: "#looped", labels: [] }]);

    const r = await fetchAgentQueueData(params());

    expect(r.withheldQueue).toEqual([]);
    expect(r.rankedQueue).toEqual([
      expect.objectContaining({
        issueId: "looped",
        blockedExternalPark: expect.objectContaining({ agentName: "courier", outcome: "blocked" }),
      }),
    ]);
  });

  it("off: no park ledger read and no mark is attached", async () => {
    process.env.DISPATCH_BLOCKED_EXTERNAL_PARK_MODE = "off";
    mocks.findMany.mockResolvedValue([issue("looped")]);
    mocks.blockedFindMany.mockResolvedValue([blockedFor("looped")]);
    mocks.buildAgentQueue.mockReturnValue([{ issueId: "looped", title: "#looped", labels: [] }]);

    const r = await fetchAgentQueueData(params());

    expect(mocks.blockedFindMany).not.toHaveBeenCalled();
    expect(r.rankedQueue.map((i) => i.issueId)).toEqual(["looped"]);
    expect(r.withheldQueue).toEqual([]);
    expect(r.rankedQueue[0].blockedExternalPark).toBeUndefined();
  });

  it("an expired park (fingerprint mismatch) is not live: nothing withheld, stale row cleaned up", async () => {
    process.env.DISPATCH_BLOCKED_EXTERNAL_PARK_MODE = "enforce";
    mocks.findMany.mockResolvedValue([issue("edited")]);
    const staleRow = blockedFor("edited", {
      contentFingerprint: computeConclusionContentFingerprint({ title: "#edited-OLD", body: null }),
    });
    mocks.blockedFindMany.mockResolvedValue([staleRow]);
    mocks.buildAgentQueue.mockReturnValue([{ issueId: "edited", title: "#edited", labels: [] }]);

    const r = await fetchAgentQueueData(params());

    expect(r.rankedQueue.map((i) => i.issueId)).toEqual(["edited"]);
    expect(r.withheldQueue).toEqual([]);
    expect(mocks.blockedDeleteMany).toHaveBeenCalledWith({ where: { id: { in: ["blocked-edited"] } } });
  });

  it("a ledger read failure degrades the poll open instead of halting pickup", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    process.env.DISPATCH_BLOCKED_EXTERNAL_PARK_MODE = "enforce";
    mocks.findMany.mockResolvedValue([issue("looped")]);
    mocks.blockedFindMany.mockRejectedValue(new Error("table missing"));
    mocks.buildAgentQueue.mockReturnValue([{ issueId: "looped", title: "#looped", labels: [] }]);

    const r = await fetchAgentQueueData(params());

    expect(r.rankedQueue.map((i) => i.issueId)).toEqual(["looped"]);
    expect(r.withheldQueue).toEqual([]);
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it("admission-audit + blocked-enforce: the park still withholds (knob independence)", async () => {
    process.env.DISPATCH_BLOCKED_EXTERNAL_PARK_MODE = "enforce";
    process.env.DISPATCH_QUEUE_ADMISSION_MODE = "audit";
    mocks.findMany.mockResolvedValue([issue("looped")]);
    mocks.blockedFindMany.mockResolvedValue([blockedFor("looped")]);
    mocks.buildAgentQueue.mockReturnValue([{ issueId: "looped", title: "#looped", labels: [] }]);

    const r = await fetchAgentQueueData(params());

    expect(r.admissionMode).toBe("audit");
    expect(r.rankedQueue).toEqual([]);
    expect(r.withheldQueue).toEqual([
      expect.objectContaining({ issueId: "looped", claimable: false }),
    ]);
  });

  it("admission-enforce + a live park: the issue is counted once in withheldQueue", async () => {
    process.env.DISPATCH_BLOCKED_EXTERNAL_PARK_MODE = "enforce";
    process.env.DISPATCH_QUEUE_ADMISSION_MODE = "enforce";
    // labels [] keeps grooming admission "not_gated", so the park alone
    // withholds the item — and the admission-withheld / park-withheld lists
    // stay disjoint, proving no double-listing in the merged return.
    mocks.findMany.mockResolvedValue([issue("looped")]);
    mocks.blockedFindMany.mockResolvedValue([blockedFor("looped")]);
    mocks.buildAgentQueue.mockReturnValue([{ issueId: "looped", title: "#looped", labels: [] }]);

    const r = await fetchAgentQueueData(params());

    const listed = r.withheldQueue.filter((i) => i.issueId === "looped");
    expect(listed).toHaveLength(1);
    expect(listed[0].claimable).toBe(false);
    expect(r.rankedQueue).toEqual([]);
  });

  it("both parks live on one issue: the issue is withheld once, carrying both marks", async () => {
    process.env.DISPATCH_NO_PR_CONCLUSION_MODE = "enforce";
    process.env.DISPATCH_BLOCKED_EXTERNAL_PARK_MODE = "enforce";
    mocks.findMany.mockResolvedValue([issue("doubled")]);
    mocks.noPrFindMany.mockResolvedValue([
      {
        id: "park-doubled",
        issueId: "doubled",
        agentName: "worker",
        outcome: "no_changes_needed",
        contentFingerprint: computeConclusionContentFingerprint({ title: "#doubled", body: null }),
        createdAt: new Date("2026-01-01T00:00:00Z"),
        summary: null,
      },
    ]);
    mocks.blockedFindMany.mockResolvedValue([blockedFor("doubled")]);
    mocks.buildAgentQueue.mockReturnValue([{ issueId: "doubled", title: "#doubled", labels: [] }]);

    const r = await fetchAgentQueueData(params());

    expect(r.rankedQueue).toEqual([]);
    const listed = r.withheldQueue.filter((i) => i.issueId === "doubled");
    expect(listed).toHaveLength(1);
    expect(listed[0].claimable).toBe(false);
    expect(listed[0].noPrConclusion).toBeDefined();
    expect(listed[0].blockedExternalPark).toBeDefined();
  });
});

describe("fetchAgentQueueData — the escalation hand-off (#1917)", () => {
  const brief = {
    target: "design-review-lane",
    decisionNeeded: "Which schema owns the retry budget?",
    alternativesConsidered: ["Retry per call"],
    lane: "frontier",
    identity: "beta",
    repo: "org/repo",
    issueNumber: 42,
  };
  const appliedAt = new Date("2026-12-01T00:00:00.000Z");

  function handoffRow(over: Record<string, unknown> = {}) {
    return {
      id: "handoff-1",
      issueId: "escalated-issue",
      repoFullName: "org/repo",
      issueNumber: 42,
      identity: "beta",
      lane: "frontier",
      target: "design-review-lane",
      decisionNeeded: "Which schema owns the retry budget?",
      alternativesConsidered: ["Retry per call"],
      evidence: null,
      workCompleted: null,
      state: "applied",
      consumedAt: null,
      appliedAt,
      createdAt: appliedAt,
      updatedAt: appliedAt,
      ...over,
    };
  }

  function escalationQueue() {
    mocks.findMany.mockResolvedValue([issue("escalated-issue")]);
    mocks.buildAgentQueue.mockReturnValue([{ issueId: "escalated-issue", title: "#x", labels: [] }]);
  }

  it("attaches an applied brief only to its destination", async () => {
    escalationQueue();
    mocks.escalationHandoffFindMany.mockResolvedValue([handoffRow()]);

    const result = await fetchAgentQueueData(params({ agentName: "beta" }));

    expect(result.rankedQueue[0].escalation).toEqual(brief);
    expect(result.escalations).toEqual([
      { issueId: "escalated-issue", repoFullName: "org/repo", issueNumber: 42, escalation: brief },
    ]);
    expect(mocks.escalationHandoffFindMany.mock.calls[0][0].where).toMatchObject({
      consumedAt: null,
      state: { in: ["pending", "applied"] },
    });
    expect(mocks.escalationHandoffFindMany.mock.calls[0][0].where.identity).toBeUndefined();
  });

  it("does not attach the brief to another identity", async () => {
    escalationQueue();
    mocks.escalationHandoffFindMany.mockResolvedValue([handoffRow()]);

    const result = await fetchAgentQueueData(params({ agentName: "gamma" }));

    expect(result.rankedQueue[0].escalation).toBeUndefined();
    expect(result.escalations).toEqual([]);
  });

  it("defers a pending transfer and ignores a consumed row", async () => {
    escalationQueue();
    mocks.escalationHandoffFindMany.mockResolvedValue([
      handoffRow({ state: "pending" }),
      handoffRow({ id: "consumed", consumedAt: new Date() }),
    ]);

    const result = await fetchAgentQueueData(params({ agentName: "beta" }));

    expect(result.escalations).toEqual([]);
    expect(result.rankedQueue).toEqual([]);
    expect(result.escalationDeferral).toEqual({
      scope: "issues",
      issues: [{ issueId: "escalated-issue", repoFullName: "org/repo", issueNumber: 42 }],
    });
  });

  it("defers a pending transfer before the destination label lands", async () => {
    escalationQueue();
    mocks.escalationHandoffFindMany.mockResolvedValue([handoffRow({ state: "pending" })]);
    mocks.getLiveIssueLabels.mockResolvedValue(["agent/alpha", "status/ready"]);

    const result = await fetchAgentQueueData(params({ agentName: "beta" }));

    expect(result.escalations).toEqual([]);
    expect(result.rankedQueue).toEqual([]);
    expect(result.escalationDeferral?.scope).toBe("issues");
  });

  it("defers a pending transfer for the source poller without delivering its brief", async () => {
    escalationQueue();
    mocks.escalationHandoffFindMany.mockResolvedValue([handoffRow({ state: "pending" })]);
    mocks.getLiveIssueLabels.mockResolvedValue(["agent/alpha", "status/ready"]);

    const result = await fetchAgentQueueData(params({ agentName: "alpha" }));

    expect(result.escalations).toEqual([]);
    expect(result.rankedQueue).toEqual([]);
    expect(result.escalationDeferral).toEqual({
      scope: "issues",
      issues: [{ issueId: "escalated-issue", repoFullName: "org/repo", issueNumber: 42 }],
    });
    expect(mocks.getLiveIssueLabels).not.toHaveBeenCalled();
  });

  it("defers linked PR-fix work for a pending transfer from every poller", async () => {
    escalationQueue();
    mocks.listQueuedPrFixItems.mockResolvedValue([
      { id: "linked", repo: "org/repo", issue: 42, type: "OTHER" },
      { id: "other", repo: "org/repo", issue: 7, type: "OTHER" },
    ]);
    mocks.escalationHandoffFindMany.mockResolvedValue([handoffRow({ state: "pending" })]);

    const result = await fetchAgentQueueData(params({ agentName: "alpha" }));

    expect(result.prFixItems.map((item) => item.id)).toEqual(["other"]);
    expect(result.rankedQueue).toEqual([]);
  });

  it("defers rebase-only PR-fix work for a pending hand-off", async () => {
    mocks.listQueuedPrFixItems.mockResolvedValue([
      { id: "rebase", repo: "org/repo", issue: 42, type: "REBASE", attemptType: null },
    ]);
    mocks.escalationHandoffFindMany.mockResolvedValue([handoffRow({ state: "pending" })]);

    const result = await fetchAgentQueueData({ ...params({ agentName: "alpha" }), rebaseOnly: true });

    expect(result.prFixItems).toEqual([]);
    expect(result.escalationDeferral?.scope).toBe("issues");
  });

  it("defers a malformed stored brief instead of consuming it", async () => {
    escalationQueue();
    mocks.escalationHandoffFindMany.mockResolvedValue([handoffRow({ decisionNeeded: "" })]);

    const result = await fetchAgentQueueData(params({ agentName: "beta" }));

    expect(result.escalations).toEqual([]);
    expect(result.rankedQueue).toEqual([]);
    expect(result.escalationDeferral?.scope).toBe("issues");
  });

  it("stops delivery when the destination label is gone", async () => {
    escalationQueue();
    const row = handoffRow();
    mocks.escalationHandoffFindMany.mockResolvedValue([row]);
    mocks.escalationHandoffFindUnique.mockResolvedValue(row);
    mocks.getLiveIssueLabels.mockResolvedValue(["status/ready"]);

    const result = await fetchAgentQueueData(params({ agentName: "beta" }));

    expect(result.escalations).toEqual([]);
    expect(mocks.escalationHandoffUpdate).toHaveBeenCalledWith({
      where: { id: "handoff-1", updatedAt: appliedAt },
      data: { state: "revoked" },
    });
  });

  it("revokes delivery when the issue has a human hold", async () => {
    escalationQueue();
    const row = handoffRow();
    mocks.escalationHandoffFindMany.mockResolvedValue([row]);
    mocks.escalationHandoffFindUnique.mockResolvedValue(row);
    mocks.getLiveIssueLabels.mockResolvedValue(["agent/beta", "status/blocked"]);

    const result = await fetchAgentQueueData(params({ agentName: "beta" }));

    expect(result.escalations).toEqual([]);
    expect(mocks.escalationHandoffUpdate).toHaveBeenCalledWith({
      where: { id: "handoff-1", updatedAt: appliedAt },
      data: { state: "revoked" },
    });
  });

  it("defers only the issue whose live assignment cannot be read", async () => {
    mocks.findMany.mockResolvedValue([issue("escalated-issue"), issue("other")]);
    mocks.buildAgentQueue.mockReturnValue([
      { issueId: "escalated-issue", title: "#x", labels: [] },
      { issueId: "other", title: "#y", labels: [] },
    ]);
    mocks.escalationHandoffFindMany.mockResolvedValue([handoffRow()]);
    mocks.getLiveIssueLabels.mockRejectedValue(new Error("github is down"));

    const result = await fetchAgentQueueData(params({ agentName: "beta" }));

    expect(result.escalations).toEqual([]);
    expect(result.escalationDeferral).toEqual({
      scope: "issues",
      issues: [{ issueId: "escalated-issue", repoFullName: "org/repo", issueNumber: 42 }],
    });
    expect(result.rankedQueue.map((item) => item.issueId)).toEqual(["other"]);
  });

  it("fails closed when the hand-off read fails", async () => {
    escalationQueue();
    mocks.escalationHandoffFindMany.mockRejectedValue(new Error("connection reset"));

    const result = await fetchAgentQueueData(params({ agentName: "beta" }));

    expect(result.rankedQueue).toEqual([]);
    expect(result.fullQueue).toEqual([]);
    expect(result.escalationDeferral).toEqual({ scope: "all", issues: [] });
  });

  it("loads the destination brief for a rebase-only poll", async () => {
    mocks.escalationHandoffFindMany.mockResolvedValue([handoffRow()]);

    const result = await fetchAgentQueueData({ ...params({ agentName: "beta" }), rebaseOnly: true });

    expect(result.rankedQueue).toEqual([]);
    expect(result.escalations).toHaveLength(1);
  });
});

describe("fetchAgentQueueData — lane-availability hold visibility (#1955)", () => {
  const heldDecision = {
    configuredLane: "frontier",
    effectiveLane: "backlog",
    state: "disabled",
    policy: "backlog",
    reason: 'Lane "frontier" is unavailable and policy "backlog" returns unclaimed work to "backlog" for grooming',
    held: true,
    fallbackAuthorized: false,
    escalationOnlyFallbackAuthorized: false,
    affectedCount: 1,
    lastEvidence: null,
  };

  it("keeps a lane-held issue in fullQueue for linked-PR discovery but out of rankedQueue", async () => {
    mocks.findMany.mockResolvedValue([issue("held")]);
    mocks.buildAgentQueue.mockReturnValue([
      { issueId: "held", title: "#held", labels: [], laneRouting: heldDecision },
    ]);

    const r = await fetchAgentQueueData(params());

    expect(r.rankedQueue).toEqual([]);
    // The hold withholds implementation pickup, but fullQueue still carries
    // the issue so linked-PR follow-up discovery can see it.
    expect(r.fullQueue.map((i) => i.issueId)).toEqual(["held"]);
    expect(r.withheldQueue.map((i) => i.issueId)).toEqual(["held"]);
    expect(r.withheldQueue[0]).toMatchObject({ claimable: false });
  });

  it("lists a lane-held issue once even when admission would also withhold it", async () => {
    process.env.DISPATCH_QUEUE_ADMISSION_MODE = "enforce";
    // status/ready with no freshness baseline: admission evaluates "not
    // admitted", so the only thing keeping this out of a second listing is
    // the lane-hold side's exclusion from the admission split.
    mocks.findMany.mockResolvedValue([issue("held", { labels: ["status/ready"] })]);
    mocks.buildAgentQueue.mockReturnValue([
      {
        issueId: "held",
        title: "#held",
        labels: ["status/ready"],
        laneRouting: heldDecision,
      },
    ]);

    const r = await fetchAgentQueueData(params());

    expect(r.rankedQueue).toEqual([]);
    expect(r.fullQueue.map((i) => i.issueId)).toEqual(["held"]);
    expect(r.fullQueue[0].admission?.admitted).toBe(false);
    // Counted on the lane-hold side, never double-listed on the admission side.
    expect(r.withheldQueue).toHaveLength(1);
    expect(r.withheldQueue[0]).toMatchObject({ issueId: "held", claimable: false });
  });

  it("audit: a lane-held issue stays out of rankedQueue but visible in fullQueue", async () => {
    process.env.DISPATCH_QUEUE_ADMISSION_MODE = "audit";
    mocks.findMany.mockResolvedValue([issue("held", { labels: ["status/ready"] })]);
    mocks.buildAgentQueue.mockReturnValue([
      {
        issueId: "held",
        title: "#held",
        labels: ["status/ready"],
        laneRouting: heldDecision,
      },
    ]);

    const r = await fetchAgentQueueData(params());

    // Audit annotates without filtering admission, but a lane hold still
    // withholds implementation pickup in every mode.
    expect(r.rankedQueue).toEqual([]);
    expect(r.fullQueue.map((i) => i.issueId)).toEqual(["held"]);
    expect(r.withheldQueue.map((i) => i.issueId)).toEqual(["held"]);
  });

  it("keeps a dispatchable issue beside a lane-held issue in fullQueue", async () => {
    mocks.findMany.mockResolvedValue([issue("held"), issue("ok")]);
    mocks.buildAgentQueue.mockReturnValue([
      { issueId: "held", title: "#held", labels: [], laneRouting: heldDecision },
      { issueId: "ok", title: "#ok", labels: [], laneRouting: null },
    ]);

    const r = await fetchAgentQueueData(params());

    expect(r.rankedQueue.map((i) => i.issueId)).toEqual(["ok"]);
    expect(r.fullQueue.map((i) => i.issueId)).toEqual(["held", "ok"]);
    expect(r.withheldQueue.map((i) => i.issueId)).toEqual(["held"]);
  });
});
