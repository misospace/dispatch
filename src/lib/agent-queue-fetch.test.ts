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
    // #1918 review: the live label read that proves the destination still
    // holds the issue, and the assignment-change invalidation it triggers.
    getLiveIssueLabels: vi.fn().mockResolvedValue(["agent/beta"]),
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
vi.mock("@/lib/lane-config", () => ({ resolveRequestLane: mocks.resolveRequestLane, getLaneIds: mocks.getLaneIds, prFixLaneForRequest: mocks.prFixLaneForRequest }));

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
  mocks.getLiveIssueLabels.mockResolvedValue(["agent/beta"]);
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
  // #1918 review: the delivered brief carries its issue coordinates — the
  // idle delivery has no queue item to name the issue.
  const brief = {
    target: "design-review-lane",
    decisionNeeded: "Which schema owns the retry budget?",
    alternativesConsidered: ["Retry per call"],
    lane: "frontier",
    identity: "beta",
    repo: "org/repo",
    issueNumber: 42,
  };

  const APPLIED_AT = new Date("2026-12-01T00:00:00.000Z");
  const CLAIMED_AT = new Date("2026-12-02T00:00:00.000Z");
  /** The progress write that recorded the destination label's landing. */
  const LANDED_AT = new Date("2026-12-01T12:00:00.000Z");

  function handoffRow(over: Record<string, unknown> = {}) {
    return {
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
      incomingApplied: true,
      appliedAt: APPLIED_AT,
      updatedAt: APPLIED_AT,
      ...over,
    };
  }

  /**
   * The read is two bounded queries: the applied, unconsumed hand-offs, then
   * only the claims that could have consumed one of them.
   */
  function mockHandoff(rows: unknown[], claims: unknown[] = []) {
    mocks.escalationHandoffFindMany.mockResolvedValue(rows);
    mocks.escalationFindMany.mockResolvedValue(claims);
  }

  function escalationQueue() {
    mocks.findMany.mockResolvedValue([issue("escalated-issue")]);
    mocks.buildAgentQueue.mockReturnValue([{ issueId: "escalated-issue", title: "#x", labels: [] }]);
  }

  it("attaches the brief to the escalation identity's own poll", async () => {
    escalationQueue();
    mockHandoff([handoffRow()]);

    const r = await fetchAgentQueueData(params({ agentName: "beta" }));

    expect(r.rankedQueue[0].escalation).toEqual(brief);
    // #1918 review: the read is keyed by DESTINATION IDENTITY, not by the
    // queue items that survived implement filtering — one bounded query for
    // this agent's escalations, not one per item.
    expect(mocks.escalationHandoffFindMany.mock.calls[0][0].where).toEqual({
      identity: "beta",
      consumedAt: null,
      incomingApplied: true,
      issue: { state: "open", repository: { enabled: true } },
    });
    expect(r.escalations).toEqual([
      {
        issueId: "escalated-issue",
        repoFullName: "org/repo",
        issueNumber: 42,
        escalation: brief,
      },
    ]);
  });

  it("never attaches the brief to another worker's poll", async () => {
    escalationQueue();
    mockHandoff([handoffRow()]);

    const r = await fetchAgentQueueData(params({ agentName: "gamma" }));

    // The brief carries the decision, the evidence, and what the reporting
    // worker completed: it belongs to the escalation identity alone, no
    // matter what the shared queue serves.
    expect(r.rankedQueue[0].escalation).toBeUndefined();
    expect(r.escalations).toEqual([]);
    // The claim read is skipped when the hand-off is not addressed here.
    expect(mocks.escalationFindMany).not.toHaveBeenCalled();
  });

  it("reads only the escalations when the queue holds none", async () => {
    escalationQueue();
    mockHandoff([]);

    const r = await fetchAgentQueueData(params({ agentName: "beta" }));

    expect(r.rankedQueue[0].escalation).toBeUndefined();
    // The second (claim) read is skipped when there is nothing to consume.
    expect(mocks.escalationHandoffFindMany).toHaveBeenCalledTimes(1);
    expect(mocks.escalationFindMany).not.toHaveBeenCalled();
  });

  it("drops the brief once a later claim consumed the hand-off", async () => {
    escalationQueue();
    mockHandoff([handoffRow()], [{ issueId: "escalated-issue", occurredAt: CLAIMED_AT }]);

    const r = await fetchAgentQueueData(params({ agentName: "beta" }));

    expect(r.rankedQueue[0].escalation).toBeUndefined();
    // The claim read is scoped to the claims that could consume the hand-off:
    // the DESTINATION's own claims only (#1918 review) — another agent's
    // force-claim must not suppress this identity's brief.
    expect(mocks.escalationFindMany.mock.calls[0][0].where.OR).toEqual([
      { issueId: "escalated-issue", kind: "claim", agentName: "beta", occurredAt: { gt: APPLIED_AT } },
    ]);
  });

  it("delivers a still-pending hand-off whose destination label landed (#1918 review)", async () => {
    // #1918 review: the forge writes landed but the transfer's final local
    // transaction failed, so the row is still PENDING. The brief is owed all
    // the same: the destination's label is on the forge.
    escalationQueue();
    mockHandoff([handoffRow({ state: "pending", appliedAt: null, updatedAt: LANDED_AT })]);

    const r = await fetchAgentQueueData(params({ agentName: "beta" }));

    expect(r.rankedQueue[0].escalation).toEqual(brief);
    expect(r.escalations).toEqual([
      {
        issueId: "escalated-issue",
        repoFullName: "org/repo",
        issueNumber: 42,
        escalation: brief,
      },
    ]);
  });

  it("never delivers a hand-off whose destination label never landed (#1918 review)", async () => {
    // The brief is owed only once the destination's label is on the forge: a
    // hand-off that never got there carries no decision to deliver.
    escalationQueue();
    mockHandoff([handoffRow({ state: "pending", incomingApplied: false, appliedAt: null })]);

    const r = await fetchAgentQueueData(params({ agentName: "beta" }));

    expect(r.rankedQueue[0].escalation).toBeUndefined();
    expect(r.escalations).toEqual([]);
    // Nothing to consume either: the claim read is skipped.
    expect(mocks.escalationFindMany).not.toHaveBeenCalled();
  });

  it("never delivers a hand-off without a landed label, whatever the row's state (#1918 review)", async () => {
    // The in-code filter asks the row whether the destination's label landed,
    // not whether the row carries an applied state: a hand-off that owes no
    // decision must not deliver one.
    escalationQueue();
    mockHandoff([handoffRow({ state: "applied", appliedAt: APPLIED_AT, incomingApplied: false })]);

    const r = await fetchAgentQueueData(params({ agentName: "beta" }));

    expect(r.rankedQueue[0].escalation).toBeUndefined();
    expect(r.escalations).toEqual([]);
    expect(mocks.escalationFindMany).not.toHaveBeenCalled();
  });

  it("windows the consumption read on the pending row's landing timestamp (#1918 review)", async () => {
    // A pending deliverable row has no applied timestamp: the window is the
    // progress write that recorded the landing, so a claim AFTER that write
    // consumes the brief and an earlier claim does not.
    escalationQueue();
    mockHandoff([handoffRow({ state: "pending", appliedAt: null, updatedAt: LANDED_AT })]);

    await fetchAgentQueueData(params({ agentName: "beta" }));

    expect(mocks.escalationFindMany.mock.calls[0][0].where.OR).toEqual([
      { issueId: "escalated-issue", kind: "claim", agentName: "beta", occurredAt: { gt: LANDED_AT } },
    ]);
  });

  it("keeps the brief when only another agent claimed after the hand-off", async () => {
    // An operator force-claimed the issue for a third agent while this
    // destination never polled: the destination never acquired the claim, so
    // the identity-matched read returns nothing and the brief stays owed.
    escalationQueue();
    mocks.escalationHandoffFindMany.mockResolvedValue([handoffRow()]);
    mocks.escalationFindMany.mockImplementation(async ({ where }: any) => {
      const clauses: any[] = where.OR ?? [];
      return clauses.some(
        (c) => c.issueId === "escalated-issue" && c.agentName === "intruder",
      )
        ? [{ issueId: "escalated-issue" }]
        : [];
    });

    const r = await fetchAgentQueueData(params({ agentName: "beta" }));

    expect(r.rankedQueue[0].escalation).toEqual(brief);
  });

  it("keeps the brief when the claim is older than the hand-off", async () => {
    escalationQueue();
    mockHandoff([handoffRow()], []);

    const r = await fetchAgentQueueData(params({ agentName: "beta" }));

    expect(r.rankedQueue[0].escalation).toEqual(brief);
  });

  it("attaches nothing when the stored brief is malformed", async () => {
    escalationQueue();
    mockHandoff([handoffRow({ decisionNeeded: "" })]);

    const r = await fetchAgentQueueData(params({ agentName: "beta" }));

    expect(r.rankedQueue[0].escalation).toBeUndefined();
  });

  it("fails closed when the hand-off read fails", async () => {
    // #1918 review: the affected set is UNKNOWN when the hand-off read
    // fails — a brief may be owed for an issue this poll would dispatch —
    // so the poll fails CLOSED: it dispatches no issue work at all. A claim
    // on a brief-less issue would consume the hand-off for good.
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    escalationQueue();
    mocks.listQueuedPrFixItems.mockResolvedValue([{ id: "pf1" }]);
    mocks.escalationHandoffFindMany.mockRejectedValue(new Error("connection reset"));

    const r = await fetchAgentQueueData(params({ agentName: "beta" }));

    expect(r.rankedQueue).toEqual([]);
    expect(r.fullQueue).toEqual([]);
    expect(r.escalations).toEqual([]);
    expect(r.escalationDeferral).toEqual({ scope: "all", issues: [] });
    // The PR-fix lane is a separate lane: the brief does not ride it, so it
    // keeps serving.
    expect(r.prFixItems).toEqual([{ id: "pf1" }]);
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it("defers the hand-off's issue when the consumption read fails", async () => {
    // #1918 review: the hand-off rows loaded, so the affected set is known:
    // exactly those issues are deferred for this poll. The destination must
    // not claim the issue without the brief — the claim would consume the
    // hand-off for good — and the next healthy poll delivers the brief.
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    escalationQueue();
    mocks.escalationHandoffFindMany.mockResolvedValue([handoffRow()]);
    mocks.escalationFindMany.mockRejectedValue(new Error("claim table unavailable"));

    const r = await fetchAgentQueueData(params({ agentName: "beta" }));

    expect(r.rankedQueue.map((i) => i.issueId)).toEqual([]);
    expect(r.fullQueue.map((i) => i.issueId)).toEqual([]);
    expect(r.escalations).toEqual([]);
    expect(r.escalationDeferral).toEqual({
      scope: "issues",
      issues: [{ issueId: "escalated-issue", repoFullName: "org/repo", issueNumber: 42 }],
    });
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it("defers only the affected issue when the consumption read fails", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.findMany.mockResolvedValue([issue("escalated-issue"), issue("other")]);
    mocks.buildAgentQueue.mockReturnValue([
      { issueId: "escalated-issue", title: "#x", labels: [] },
      { issueId: "other", title: "#y", labels: [] },
    ]);
    mocks.escalationHandoffFindMany.mockResolvedValue([handoffRow()]);
    mocks.escalationFindMany.mockRejectedValue(new Error("claim table unavailable"));

    const r = await fetchAgentQueueData(params({ agentName: "beta" }));

    // The unrelated issue still dispatches; only the affected one waits.
    expect(r.rankedQueue.map((i) => i.issueId)).toEqual(["other"]);
    expect(r.fullQueue.map((i) => i.issueId)).toEqual(["other"]);
    warnSpy.mockRestore();
  });

  it("degrades to today's behavior when the hand-off table does not exist", async () => {
    // A schema error means no hand-off row can exist, so no brief can be
    // lost: the queue keeps serving.
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    escalationQueue();
    mocks.escalationHandoffFindMany.mockRejectedValue(
      Object.assign(new Error("table does not exist"), { code: "P2021" }),
    );

    const r = await fetchAgentQueueData(params({ agentName: "beta" }));

    expect(r.rankedQueue.map((i) => i.issueId)).toEqual(["escalated-issue"]);
    expect(r.fullQueue.map((i) => i.issueId)).toEqual(["escalated-issue"]);
    expect(r.escalations).toEqual([]);
    expect(r.escalationDeferral).toBeNull();
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it("delivers the hand-off even when queue filtering drops the escalated issue (#1918 review)", async () => {
    // A transfer preserves the issue's status labels, so a transferred item
    // can keep `status/in-review` and never survive the default worker
    // queue's claimable-status filter. The destination's poll must still
    // load its hand-off: the brief is delivered by the CALLER (follow-up PR
    // hand-out or idle response), independent of implement eligibility.
    mocks.findMany.mockResolvedValue([issue("escalated-issue")]);
    mocks.buildAgentQueue.mockReturnValue([]); // the queue filtered it out
    mockHandoff([handoffRow()]);

    const r = await fetchAgentQueueData(params({ agentName: "beta" }));

    expect(r.rankedQueue).toEqual([]);
    expect(mocks.escalationHandoffFindMany).toHaveBeenCalledTimes(1);
    expect(r.escalations).toEqual([
      {
        issueId: "escalated-issue",
        repoFullName: "org/repo",
        issueNumber: 42,
        escalation: brief,
      },
    ]);
  });

it("returns no escalations when the stored brief is malformed or consumed", async () => {
    escalationQueue();
    mockHandoff([handoffRow({ decisionNeeded: "" })], [{ issueId: "escalated-issue" }]);

    const r = await fetchAgentQueueData(params({ agentName: "beta" }));

    expect(r.escalations).toEqual([]);
  });

  it("loads the destination's brief in the rebase-only intake (#1918 review)", async () => {
    // The rebase-only intake serves no issue work, but it is still the
    // destination identity's poll: the brief is loaded by DESTINATION
    // IDENTITY, independently of which task types the poll may receive. A
    // destination that polls only in that supported mode must still receive
    // its decision.
    mockHandoff([handoffRow()]);

    const r = await fetchAgentQueueData({ ...params({ agentName: "beta" }), rebaseOnly: true });

    expect(r.rankedQueue).toEqual([]);
    expect(r.fullQueue).toEqual([]);
    expect(r.escalations).toEqual([
      {
        issueId: "escalated-issue",
        repoFullName: "org/repo",
        issueNumber: 42,
        escalation: brief,
      },
    ]);
    expect(r.escalationDeferral).toBeNull();
    // The read stays scoped to the destination identity.
    expect(mocks.escalationHandoffFindMany.mock.calls[0][0].where.identity).toBe("beta");
  });

  it("delivers no brief in the rebase-only intake for another identity (#1918 review)", async () => {
    mockHandoff([handoffRow({ identity: "gamma" })]);

    const r = await fetchAgentQueueData({ ...params({ agentName: "beta" }), rebaseOnly: true });

    expect(r.escalations).toEqual([]);
    expect(r.escalationDeferral).toBeNull();
  });

  it("stops delivering the brief once the destination no longer holds the issue (#1918 review)", async () => {
    // #1918 review: `incomingApplied` says the destination's label LANDED; it
    // does not say the label is still there. The forge no longer carries it —
    // the assignment was taken away without going through a Dispatch
    // assignment path — so the brief is not actionable any more.
    escalationQueue();
    mockHandoff([handoffRow()]);
    mocks.getLiveIssueLabels.mockResolvedValue(["status/in-progress"]);

    const r = await fetchAgentQueueData(params({ agentName: "beta" }));

    expect(r.escalations).toEqual([]);
    expect(r.rankedQueue[0].escalation).toBeUndefined();
    expect(r.escalationDeferral).toBeNull();
    // The change is recorded like every other assignment change, so the
    // transfer cannot reinstall the label over it.
    expect(mocks.escalationHandoffFindUnique).toHaveBeenCalledWith({
      where: { issueId: "escalated-issue" },
    });
  });

  it("defers exactly the issue whose live labels could not be read (#1918 review)", async () => {
    // The assignment could not be proven, so the brief is withheld and the
    // issue waits: a claim on a brief-less issue consumes the hand-off for
    // good.
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.findMany.mockResolvedValue([issue("escalated-issue"), issue("other")]);
    mocks.buildAgentQueue.mockReturnValue([
      { issueId: "escalated-issue", title: "#x", labels: [] },
      { issueId: "other", title: "#y", labels: [] },
    ]);
    mockHandoff([handoffRow()]);
    mocks.getLiveIssueLabels.mockRejectedValue(new Error("github is down"));

    const r = await fetchAgentQueueData(params({ agentName: "beta" }));

    expect(r.escalations).toEqual([]);
    expect(r.escalationDeferral).toEqual({
      scope: "issues",
      issues: [{ issueId: "escalated-issue", repoFullName: "org/repo", issueNumber: 42 }],
    });
    // The unrelated issue still dispatches; only the affected one waits.
    expect(r.rankedQueue.map((i) => i.issueId)).toEqual(["other"]);
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });
});
