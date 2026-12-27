import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLaneConfig } from "@/lib/lane-config";

const { mocks } = vi.hoisted(() => ({
  mocks: {
    issueFindMany: vi.fn(),
    signalFindMany: vi.fn(),
    liveLeaseFindMany: vi.fn(),
    liveWorkFindMany: vi.fn(),
    escalationHandoffFindMany: vi.fn(),
  },
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    issue: { findMany: mocks.issueFindMany },
    laneConsumerSignal: { findMany: mocks.signalFindMany },
    lease: { findMany: mocks.liveLeaseFindMany },
    agentWork: { findMany: mocks.liveWorkFindMany },
    escalationHandoff: { findMany: mocks.escalationHandoffFindMany },
  },
  asPrFixQueueClient: (client: unknown) => client,
}));

vi.mock("@/lib/lease", () => ({
  findLeasedIssueIds: vi.fn().mockResolvedValue([]),
}));

vi.mock("@/lib/pr-fix-queue", () => ({
  listQueuedPrFixItems: vi.fn().mockResolvedValue([]),
  toAgentQueuePrFixItem: (item: unknown) => item,
}));

import { fetchAgentQueueData } from "./agent-queue-fetch";

function issue(number: number, currentLane: string) {
  return {
    id: `issue-${number}`,
    number,
    title: `Issue ${number}`,
    body: null,
    nativeBlockedBy: null,
    url: `https://github.com/org/repo/issues/${number}`,
    labels: ["priority/p2", "status/ready"],
    currentLane,
    decomposed: false,
    repository: { fullName: "org/repo" },
    linkedPrNumber: null,
    linkedPrUrl: null,
    linkedPrNeedsFollowup: false,
    linkedPrFollowupReasons: [],
    linkedPrReviewDecision: null,
    linkedPrMergeState: null,
    linkedPrHealthCheckedAt: null,
  };
}

function params(lane: string | null = null) {
  return {
    agentName: "local-worker",
    lane,
    excludeDecomposed: false,
    includeClaimed: false,
    includeRenovate: false,
  };
}

function configureFrontier(overrides: Record<string, unknown> = {}) {
  setLaneConfig({
    lanes: [
      { id: "local", title: "Local", claimable: true, role: "default" },
      {
        id: "frontier",
        title: "Frontier",
        claimable: true,
        role: "escalation",
        availability: "disabled",
        fallbackPolicy: "fallback",
        fallbackLane: "local",
        allowEscalationOnlyFallback: true,
        ...overrides,
      },
      { id: "backlog", title: "Backlog", claimable: false },
    ],
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.issueFindMany.mockResolvedValue([]);
  mocks.signalFindMany.mockResolvedValue([]);
  mocks.liveLeaseFindMany.mockResolvedValue([]);
  mocks.liveWorkFindMany.mockResolvedValue([]);
  mocks.escalationHandoffFindMany.mockResolvedValue([]);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("fetchAgentQueueData lane availability routing (#1955)", () => {
  it("routes an unclaimed issue to the explicit fallback destination and keeps the configured lane", async () => {
    configureFrontier();
    mocks.issueFindMany.mockResolvedValue([issue(1, "frontier")]);

    const result = await fetchAgentQueueData(params("local"));

    expect(result.rankedQueue).toHaveLength(1);
    const item = result.rankedQueue[0];
    expect(item.lane).toBe("local");
    expect(item.configuredLane).toBe("frontier");
    expect(item.laneRouting).toMatchObject({
      configuredLane: "frontier",
      effectiveLane: "local",
      state: "disabled",
      policy: "fallback",
      held: false,
      fallbackAuthorized: true,
      escalationOnlyFallbackAuthorized: true,
      affectedCount: 1,
    });
    expect(item.laneRouting?.reason).toContain("fallback");
    expect(item.laneRouting?.lastEvidence).toMatchObject({ source: "config", state: "disabled" });
  });

  it("holds unclaimed work on the configured lane when the policy is wait", async () => {
    configureFrontier({ fallbackPolicy: "wait", fallbackLane: undefined });
    mocks.issueFindMany.mockResolvedValue([issue(1, "frontier")]);

    const result = await fetchAgentQueueData(params());

    expect(result.rankedQueue).toEqual([]);
    // fullQueue keeps the held item: linked-PR follow-up discovery is PR
    // work and is not gated by implementation-availability holds (#1955).
    expect(result.fullQueue.map((item) => item.number)).toEqual([1]);
    expect(result.fullQueue[0].laneRouting?.held).toBe(true);
    expect(result.withheldQueue).toHaveLength(1);
    expect(result.withheldQueue[0]).toMatchObject({
      number: 1,
      claimable: false,
      configuredLane: "frontier",
      laneRouting: {
        effectiveLane: "frontier",
        state: "disabled",
        policy: "wait",
        held: true,
      },
    });
    expect(result.withheldQueue[0].laneRouting?.reason).toContain("wait");
  });

  it("keeps a lane-held issue in fullQueue for linked-PR follow-up discovery", async () => {
    configureFrontier({ fallbackPolicy: "backlog", fallbackLane: undefined });
    mocks.issueFindMany.mockResolvedValue([
      { ...issue(1, "frontier"), linkedPrNumber: 42, linkedPrNeedsFollowup: true },
    ]);

    const result = await fetchAgentQueueData(params());

    // The hold withholds implementation pickup, but the issue stays visible
    // to the linked-PR discovery scan (fullQueue), and is listed once, as
    // lane-held, in the withheld queue.
    expect(result.rankedQueue).toEqual([]);
    expect(result.fullQueue.map((item) => item.number)).toEqual([1]);
    expect(result.fullQueue[0].laneRouting).toMatchObject({ effectiveLane: "backlog", held: true });
    expect(result.withheldQueue.map((item) => item.number)).toEqual([1]);
    expect(result.withheldQueue[0]).toMatchObject({ claimable: false });
  });

  it("returns unclaimed work to the backlog lane with a grooming reason", async () => {
    configureFrontier({ fallbackPolicy: "backlog", fallbackLane: undefined });
    mocks.issueFindMany.mockResolvedValue([issue(1, "frontier")]);

    const result = await fetchAgentQueueData(params());

    expect(result.rankedQueue).toEqual([]);
    expect(result.withheldQueue).toHaveLength(1);
    expect(result.withheldQueue[0]).toMatchObject({
      number: 1,
      claimable: false,
      laneRouting: {
        configuredLane: "frontier",
        effectiveLane: "backlog",
        state: "disabled",
        policy: "backlog",
        held: true,
      },
    });
    expect(result.withheldQueue[0].laneRouting?.reason).toContain("grooming");
  });

  it("keeps a backlog-routed item visible to a poll scoped to its configured source lane", async () => {
    configureFrontier({ fallbackPolicy: "backlog", fallbackLane: undefined });
    mocks.issueFindMany.mockResolvedValue([issue(1, "frontier")]);

    const result = await fetchAgentQueueData(params("frontier"));

    expect(result.rankedQueue).toEqual([]);
    expect(result.withheldQueue).toHaveLength(1);
    expect(result.withheldQueue[0]).toMatchObject({
      number: 1,
      claimable: false,
      configuredLane: "frontier",
      laneRouting: {
        configuredLane: "frontier",
        effectiveLane: "backlog",
        policy: "backlog",
        held: true,
      },
    });
  });

  it("keeps a wait-held item visible to a poll scoped to its configured source lane", async () => {
    configureFrontier({ fallbackPolicy: "wait", fallbackLane: undefined });
    mocks.issueFindMany.mockResolvedValue([issue(1, "frontier")]);

    const result = await fetchAgentQueueData(params("frontier"));

    expect(result.rankedQueue).toEqual([]);
    expect(result.withheldQueue).toHaveLength(1);
    expect(result.withheldQueue[0]).toMatchObject({
      number: 1,
      claimable: false,
      configuredLane: "frontier",
      laneRouting: {
        configuredLane: "frontier",
        effectiveLane: "frontier",
        policy: "wait",
        held: true,
      },
    });
  });

  it("keeps a fallback-routed issue discoverable to a poll scoped to its configured source lane", async () => {
    configureFrontier();
    mocks.issueFindMany.mockResolvedValue([
      { ...issue(1, "frontier"), linkedPrNumber: 42, linkedPrNeedsFollowup: true },
    ]);

    const result = await fetchAgentQueueData(params("frontier"));

    // The fallback policy routes implementation pickup to the destination
    // lane, so the source-lane poll hands nothing out — but linked-PR
    // discovery scans fullQueue and PR-fix work stays on the configured
    // lane, so the issue must remain visible there (#1955 review).
    expect(result.rankedQueue).toEqual([]);
    expect(result.fullQueue.map((item) => item.number)).toEqual([1]);
    expect(result.fullQueue[0].laneRouting).toMatchObject({
      configuredLane: "frontier",
      effectiveLane: "local",
      held: false,
      fallbackAuthorized: true,
    });
    expect(result.withheldQueue).toEqual([]);
  });

  it("keeps a fallback-routed item dispatchable to an unfiltered poll", async () => {
    configureFrontier();
    mocks.issueFindMany.mockResolvedValue([issue(1, "frontier")]);

    const result = await fetchAgentQueueData(params());

    // An unfiltered poll serves every lane, so fallback-authorized work stays
    // dispatchable there — the source-lane visibility split only narrows polls
    // scoped to another lane (#1955 review).
    expect(result.rankedQueue).toHaveLength(1);
    expect(result.rankedQueue[0]).toMatchObject({
      lane: "local",
      configuredLane: "frontier",
      laneRouting: { effectiveLane: "local", held: false, fallbackAuthorized: true },
    });
  });

  it("keeps a fallback-routed item out of the enforce admission split but visible in fullQueue", async () => {
    process.env.DISPATCH_QUEUE_ADMISSION_MODE = "enforce";
    try {
      configureFrontier();
      mocks.issueFindMany.mockResolvedValue([issue(1, "frontier")]);

      const result = await fetchAgentQueueData(params("frontier"));

      // A status/ready issue with no freshness baseline is "not admitted", but
      // routed-away work is destination-lane work: the enforce split never
      // withholds or lists it on a source-lane poll, while discovery still
      // sees it in fullQueue (#1955 review).
      expect(result.rankedQueue).toEqual([]);
      expect(result.fullQueue.map((item) => item.number)).toEqual([1]);
      expect(result.fullQueue[0].admission?.admitted).toBe(false);
      expect(result.withheldQueue).toEqual([]);
    } finally {
      delete process.env.DISPATCH_QUEUE_ADMISSION_MODE;
    }
  });

  it("audit: keeps a fallback-routed item out of rankedQueue but visible in fullQueue", async () => {
    process.env.DISPATCH_QUEUE_ADMISSION_MODE = "audit";
    try {
      configureFrontier();
      mocks.issueFindMany.mockResolvedValue([issue(1, "frontier")]);

      const result = await fetchAgentQueueData(params("frontier"));

      expect(result.rankedQueue).toEqual([]);
      expect(result.fullQueue.map((item) => item.number)).toEqual([1]);
      expect(result.withheldQueue).toEqual([]);
    } finally {
      delete process.env.DISPATCH_QUEUE_ADMISSION_MODE;
    }
  });

  it("never moves an issue with a live writer", async () => {
    configureFrontier();
    mocks.issueFindMany.mockResolvedValue([issue(1, "frontier")]);
    mocks.liveLeaseFindMany.mockResolvedValue([{ issueId: "issue-1" }]);

    const result = await fetchAgentQueueData(params("local"));

    expect(result.rankedQueue).toEqual([]);
    const unfiltered = await fetchAgentQueueData(params());
    expect(unfiltered.rankedQueue).toHaveLength(1);
    expect(unfiltered.rankedQueue[0]).toMatchObject({
      lane: "frontier",
      configuredLane: "frontier",
      laneRouting: {
        effectiveLane: "frontier",
        held: false,
        fallbackAuthorized: false,
      },
    });
    expect(unfiltered.rankedQueue[0].laneRouting?.reason).toContain("live writer preserved");
  });

  it("preserves a claimed issue on an unavailable lane instead of holding it", async () => {
    configureFrontier({ fallbackPolicy: "wait", fallbackLane: undefined });
    mocks.issueFindMany.mockResolvedValue([
      { ...issue(1, "frontier"), labels: ["priority/p2", "status/ready", "agent/local-worker"] },
    ]);

    const result = await fetchAgentQueueData(params());

    // The agent/* claim preserves the assignment: the issue stays dispatchable
    // to its owner on the configured lane and is never lane-held (#1955
    // review — the availability policies apply to unclaimed work only).
    expect(result.rankedQueue).toHaveLength(1);
    expect(result.rankedQueue[0]).toMatchObject({
      lane: "frontier",
      configuredLane: "frontier",
      laneRouting: {
        configuredLane: "frontier",
        effectiveLane: "frontier",
        state: "disabled",
        policy: "wait",
        held: false,
        fallbackAuthorized: false,
      },
    });
    expect(result.rankedQueue[0].laneRouting?.reason).toContain("claimed assignment preserved");
    expect(result.withheldQueue).toEqual([]);
  });

  it("does not return a claimed issue to the backlog lane", async () => {
    configureFrontier({ fallbackPolicy: "backlog", fallbackLane: undefined });
    mocks.issueFindMany.mockResolvedValue([
      { ...issue(1, "frontier"), labels: ["priority/p2", "status/ready", "agent/local-worker"] },
    ]);

    const result = await fetchAgentQueueData(params());

    expect(result.rankedQueue).toHaveLength(1);
    expect(result.rankedQueue[0].laneRouting).toMatchObject({
      configuredLane: "frontier",
      effectiveLane: "frontier",
      held: false,
    });
    expect(result.withheldQueue).toEqual([]);
  });

  it("restores normal routing when consumer availability returns", async () => {
    setLaneConfig({
      lanes: [
        { id: "local", title: "Local", claimable: true, role: "default" },
        {
          id: "frontier",
          title: "Frontier",
          claimable: true,
          role: "escalation",
          fallbackPolicy: "fallback",
          fallbackLane: "local",
          allowEscalationOnlyFallback: true,
        },
        { id: "backlog", title: "Backlog", claimable: false },
      ],
    });
    mocks.issueFindMany.mockResolvedValue([issue(1, "frontier")]);
    const observedAt = new Date();
    mocks.signalFindMany.mockResolvedValue([
      { lane: "frontier", agentName: "frontier-worker", availability: "unavailable", observedAt },
    ]);

    const fallenBack = await fetchAgentQueueData(params("local"));
    expect(fallenBack.rankedQueue).toHaveLength(1);
    expect(fallenBack.rankedQueue[0].laneRouting?.effectiveLane).toBe("local");

    mocks.signalFindMany.mockResolvedValue([
      { lane: "frontier", agentName: "frontier-worker", availability: "available", observedAt },
    ]);
    const restoredLocal = await fetchAgentQueueData(params("local"));
    expect(restoredLocal.rankedQueue).toEqual([]);
    const restoredFrontier = await fetchAgentQueueData(params("frontier"));
    expect(restoredFrontier.rankedQueue).toHaveLength(1);
    expect(restoredFrontier.rankedQueue[0]).toMatchObject({
      lane: "frontier",
      configuredLane: "frontier",
      laneRouting: { effectiveLane: "frontier", state: "available", fallbackAuthorized: false },
    });
  });

  it("treats temporary quota exhaustion as busy and stops the fallback when retryAfter passes", async () => {
    setLaneConfig({
      lanes: [
        { id: "local", title: "Local", claimable: true, role: "default" },
        {
          id: "frontier",
          title: "Frontier",
          claimable: true,
          role: "escalation",
          fallbackPolicy: "fallback",
          fallbackLane: "local",
          allowEscalationOnlyFallback: true,
        },
        { id: "backlog", title: "Backlog", claimable: false },
      ],
    });
    mocks.issueFindMany.mockResolvedValue([issue(1, "frontier")]);
    const observedAt = new Date();
    mocks.signalFindMany.mockResolvedValue([
      {
        lane: "frontier",
        agentName: "frontier-worker",
        availability: "busy",
        reason: "quota exhausted",
        retryAfter: new Date(Date.now() + 60_000),
        observedAt,
      },
    ]);

    const busy = await fetchAgentQueueData(params("local"));
    expect(busy.rankedQueue).toHaveLength(1);
    expect(busy.rankedQueue[0].laneRouting).toMatchObject({
      state: "temporarily_busy",
      effectiveLane: "local",
    });

    mocks.signalFindMany.mockResolvedValue([
      {
        lane: "frontier",
        agentName: "frontier-worker",
        availability: "busy",
        reason: "quota exhausted",
        retryAfter: new Date(Date.now() - 60_000),
        observedAt,
      },
    ]);
    const expired = await fetchAgentQueueData(params("local"));
    expect(expired.rankedQueue).toEqual([]);
    const original = await fetchAgentQueueData(params("frontier"));
    expect(original.rankedQueue).toHaveLength(1);
    expect(original.rankedQueue[0].laneRouting).toMatchObject({
      state: "unknown",
      effectiveLane: "frontier",
      fallbackAuthorized: false,
    });
  });
});
