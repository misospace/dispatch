import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_LANE_SIGNAL_TTL_MS,
  LANE_SIGNAL_AVAILABILITIES,
  annotateIssuesWithLaneRouting,
  deriveAllLaneAvailability,
  deriveLaneAvailability,
  getLaneRoutingContext,
  getLaneSignalTtlMs,
  loadLaneConsumerSignals,
  loadLiveWriterIssueIds,
  resolveLaneRoutingForIssue,
  withLaneRoutingAnnotations,
  type LaneSignal,
  type LaneSignalAvailability,
} from "./lane-routing";
import { getConfiguredLanes, getLaneById, resetLaneConfig, setLaneConfig } from "./lane-config";

const NOW = new Date("2026-12-25T12:00:00.000Z");

function makeSignal(
  lane: string,
  agentName: string,
  availability: LaneSignalAvailability,
  overrides: Partial<LaneSignal> = {},
): LaneSignal {
  return {
    lane,
    agentName,
    availability,
    reason: null,
    retryAfter: null,
    observedAt: NOW,
    ...overrides,
  };
}

function configureLanes(lanes: Parameters<typeof setLaneConfig>[0]["lanes"]) {
  setLaneConfig({ lanes });
}

/** A client exposing only the delegates the loaders may touch. */
function makeClient(options: {
  signals?: unknown[];
  leases?: unknown[];
  agentWork?: unknown[];
} = {}) {
  return {
    laneConsumerSignal: { findMany: vi.fn().mockResolvedValue(options.signals ?? []) },
    lease: { findMany: vi.fn().mockResolvedValue(options.leases ?? []) },
    agentWork: { findMany: vi.fn().mockResolvedValue(options.agentWork ?? []) },
  };
}

afterEach(() => {
  resetLaneConfig();
  vi.restoreAllMocks();
});

describe("lane-routing configuration", () => {
  it("exposes the accepted consumer availability values", () => {
    expect(LANE_SIGNAL_AVAILABILITIES).toEqual(["available", "busy", "unavailable"]);
  });

  it("defaults the signal TTL to 15 minutes", () => {
    delete process.env.DISPATCH_LANE_SIGNAL_TTL_MS;
    expect(DEFAULT_LANE_SIGNAL_TTL_MS).toBe(900_000);
    expect(getLaneSignalTtlMs()).toBe(900_000);
  });

  it("clamps the signal TTL into [1m, 24h]", () => {
    process.env.DISPATCH_LANE_SIGNAL_TTL_MS = "1000";
    expect(getLaneSignalTtlMs()).toBe(60_000);
    process.env.DISPATCH_LANE_SIGNAL_TTL_MS = String(10 * 24 * 60 * 60_000);
    expect(getLaneSignalTtlMs()).toBe(24 * 60 * 60_000);
    delete process.env.DISPATCH_LANE_SIGNAL_TTL_MS;
  });

  it("falls back to the default TTL for a malformed value", () => {
    process.env.DISPATCH_LANE_SIGNAL_TTL_MS = "not-a-number";
    expect(getLaneSignalTtlMs()).toBe(DEFAULT_LANE_SIGNAL_TTL_MS);
    delete process.env.DISPATCH_LANE_SIGNAL_TTL_MS;
  });
});

describe("lane-routing availability derivation", () => {
  beforeEach(() => {
    configureLanes([
      { id: "local", title: "Local", claimable: true, role: "default" },
      { id: "cloud", title: "Cloud", claimable: true },
      { id: "backlog", title: "Backlog", claimable: false },
    ]);
  });

  it("preserves the configured routing when no signal was reported", () => {
    const availability = deriveLaneAvailability(getLaneById("local")!, [], NOW);
    expect(availability.state).toBe("available");
    expect(availability.reason).toContain("no availability signal");
    expect(availability.lastEvidence).toBeNull();
  });

  it("reports a configuration-disabled lane as disabled", () => {
    configureLanes([
      { id: "local", title: "Local", claimable: true, availability: "disabled" },
      { id: "backlog", title: "Backlog", claimable: false },
    ]);
    const availability = deriveLaneAvailability(getLaneById("local")!, [], NOW);
    expect(availability.state).toBe("disabled");
    expect(availability.reason).toContain("disabled by configuration");
    expect(availability.lastEvidence).toEqual({
      source: "config",
      state: "disabled",
      detail: "availability=disabled",
    });
  });

  it("lets a configuration-disabled lane outrank a consumer signal", () => {
    configureLanes([
      { id: "local", title: "Local", claimable: true, availability: "disabled" },
      { id: "backlog", title: "Backlog", claimable: false },
    ]);
    const availability = deriveLaneAvailability(getLaneById("local")!, [
      makeSignal("local", "alpha", "available"),
    ], NOW);
    expect(availability.state).toBe("disabled");
    expect(availability.lastEvidence?.source).toBe("config");
  });

  it("keeps a shared lane served when one consumer reports availability", () => {
    const availability = deriveLaneAvailability(getLaneById("local")!, [
      makeSignal("local", "alpha", "available"),
      makeSignal("local", "bravo", "unavailable"),
    ], NOW);
    expect(availability.state).toBe("available");
    expect(availability.reason).toContain("alpha");
    expect(availability.lastEvidence?.agentName).toBe("alpha");
    expect(availability.lastEvidence?.source).toBe("consumer-signal");
  });

  it("matches signals case-insensitively", () => {
    const availability = deriveLaneAvailability(getLaneById("local")!, [
      makeSignal("LOCAL", "alpha", "available"),
    ], NOW);
    expect(availability.state).toBe("available");
  });

  it("reports a lane with no available consumer as unserved", () => {
    const availability = deriveLaneAvailability(getLaneById("local")!, [
      makeSignal("local", "alpha", "unavailable"),
      makeSignal("local", "bravo", "unavailable"),
    ], NOW);
    expect(availability.state).toBe("unserved");
    expect(availability.reason).toContain("no available consumer");
    expect(availability.lastEvidence?.state).toBe("unavailable");
  });

  it("reports busy consumers as temporarily busy with the earliest retry", () => {
    const availability = deriveLaneAvailability(getLaneById("local")!, [
      makeSignal("local", "alpha", "busy", { retryAfter: new Date("2026-12-25T12:30:00.000Z") }),
      makeSignal("local", "bravo", "busy", { retryAfter: new Date("2026-12-25T12:10:00.000Z") }),
    ], NOW);
    expect(availability.state).toBe("temporarily_busy");
    expect(availability.reason).toContain("2 consumer(s) reported busy");
    expect(availability.reason).toContain("2026-12-25T12:10:00.000Z");
  });

  it("stops treating a busy signal as active once its retry window passed", () => {
    const availability = deriveLaneAvailability(getLaneById("local")!, [
      makeSignal("local", "alpha", "busy", { retryAfter: new Date("2026-12-25T11:59:00.000Z") }),
    ], NOW);
    expect(availability.state).not.toBe("temporarily_busy");
    expect(availability.state).toBe("unknown");
  });

  it("treats stale telemetry as unknown and names it as stale", () => {
    const availability = deriveLaneAvailability(getLaneById("local")!, [
      makeSignal("local", "alpha", "available", { observedAt: new Date("2026-12-25T11:00:00.000Z") }),
    ], NOW);
    expect(availability.state).toBe("unknown");
    expect(availability.reason).toContain("stale");
    expect(availability.reason).toContain("reassignment is not authorized");
    expect(availability.lastEvidence?.stale).toBe(true);
  });

  it("keeps a signal observed in the future active", () => {
    const availability = deriveLaneAvailability(getLaneById("local")!, [
      makeSignal("local", "alpha", "available", { observedAt: new Date("2026-12-25T12:05:00.000Z") }),
    ], NOW);
    expect(availability.state).toBe("available");
  });

  it("carries the consumer reason into the derived reason", () => {
    const availability = deriveLaneAvailability(getLaneById("local")!, [
      makeSignal("local", "alpha", "available", { reason: "model quota free" }),
    ], NOW);
    expect(availability.reason).toContain("model quota free");
  });

  it("ignores signals from agents outside a lane's declared consumer allowlist", () => {
    configureLanes([
      { id: "local", title: "Local", claimable: true, role: "default", consumers: ["alpha"] },
      { id: "backlog", title: "Backlog", claimable: false },
    ]);
    const availability = deriveLaneAvailability(getLaneById("local")!, [
      makeSignal("local", "bravo", "unavailable"),
    ], NOW);
    expect(availability.state).toBe("available");
    expect(availability.reason).toContain("no availability signal");
    expect(availability.lastEvidence).toBeNull();
  });

  it("counts a declared consumer's unavailable report on a restricted lane", () => {
    configureLanes([
      { id: "local", title: "Local", claimable: true, role: "default", consumers: ["alpha"] },
      { id: "backlog", title: "Backlog", claimable: false },
    ]);
    const availability = deriveLaneAvailability(getLaneById("local")!, [
      makeSignal("local", "bravo", "available"),
      makeSignal("local", "alpha", "unavailable"),
    ], NOW);
    expect(availability.state).toBe("unserved");
  });

  it("matches consumer membership case-insensitively", () => {
    configureLanes([
      { id: "local", title: "Local", claimable: true, role: "default", consumers: ["ALPHA"] },
      { id: "backlog", title: "Backlog", claimable: false },
    ]);
    const availability = deriveLaneAvailability(getLaneById("local")!, [
      makeSignal("local", "alpha", "unavailable"),
    ], NOW);
    expect(availability.state).toBe("unserved");
  });

  it("treats a restricted lane whose only signals are stale non-member reports as evidence-free", () => {
    configureLanes([
      { id: "local", title: "Local", claimable: true, role: "default", consumers: ["alpha"] },
      { id: "backlog", title: "Backlog", claimable: false },
    ]);
    const availability = deriveLaneAvailability(getLaneById("local")!, [
      makeSignal("local", "bravo", "unavailable", {
        observedAt: new Date("2026-12-25T11:00:00.000Z"),
      }),
    ], NOW);
    expect(availability.state).toBe("available");
    expect(availability.lastEvidence).toBeNull();
  });

  it("derives availability for every configured lane", () => {
    const availability = deriveAllLaneAvailability(
      [makeSignal("local", "alpha", "available")],
      getConfiguredLanes(),
      NOW,
    );
    expect([...availability.keys()]).toEqual(["local", "cloud", "backlog"]);
    expect(availability.get("local")?.state).toBe("available");
    expect(availability.get("cloud")?.state).toBe("available");
  });
});

describe("lane-routing decisions", () => {
  beforeEach(() => {
    configureLanes([
      { id: "local", title: "Local", claimable: true, role: "default" },
      { id: "cloud", title: "Cloud", claimable: true },
      { id: "frontier", title: "Frontier", claimable: true, role: "escalation" },
      { id: "backlog", title: "Backlog", claimable: false },
    ]);
  });

  it("keeps an issue without a lane unrouted", () => {
    const decision = resolveLaneRoutingForIssue(null, new Map());
    expect(decision.configuredLane).toBeNull();
    expect(decision.effectiveLane).toBeNull();
    expect(decision.state).toBe("unknown");
    expect(decision.policy).toBe("wait");
    expect(decision.held).toBe(false);
    expect(decision.reason).toBe("Issue has no lane");
    expect(decision.lastEvidence).toBeNull();
  });

  it("keeps an unconfigured lane visible and unrouted", () => {
    const decision = resolveLaneRoutingForIssue("legacy-lane", new Map());
    expect(decision.configuredLane).toBe("legacy-lane");
    expect(decision.effectiveLane).toBe("legacy-lane");
    expect(decision.state).toBe("unknown");
    expect(decision.held).toBe(false);
    expect(decision.fallbackAuthorized).toBe(false);
    expect(decision.reason).toContain("not a configured lane");
  });

  it("resolves an aliased lane to its configured lane", () => {
    setLaneConfig({
      lanes: [
        { id: "local", title: "Local", claimable: true, role: "default" },
        { id: "backlog", title: "Backlog", claimable: false },
      ],
      laneAliases: { normal: "local" },
    });
    const decision = resolveLaneRoutingForIssue("normal", new Map());
    expect(decision.configuredLane).toBe("local");
    expect(decision.effectiveLane).toBe("local");
  });

  it("keeps an available lane on its lane", () => {
    const availability = deriveAllLaneAvailability([], getConfiguredLanes(), NOW);
    const decision = resolveLaneRoutingForIssue("local", availability);
    expect(decision.effectiveLane).toBe("local");
    expect(decision.state).toBe("available");
    expect(decision.held).toBe(false);
    expect(decision.fallbackAuthorized).toBe(false);
    expect(decision.escalationOnlyFallbackAuthorized).toBe(false);
  });

  it("holds an unavailable lane when the policy is wait", () => {
    configureLanes([
      { id: "local", title: "Local", claimable: true, availability: "disabled", fallbackPolicy: "wait" },
      { id: "cloud", title: "Cloud", claimable: true },
      { id: "backlog", title: "Backlog", claimable: false },
    ]);
    const availability = deriveAllLaneAvailability([], getConfiguredLanes(), NOW);
    const decision = resolveLaneRoutingForIssue("local", availability);
    expect(decision.state).toBe("disabled");
    expect(decision.effectiveLane).toBe("local");
    expect(decision.held).toBe(true);
    expect(decision.fallbackAuthorized).toBe(false);
    expect(decision.reason).toContain("wait");
  });

  it("returns unclaimed work to the backlog lane when the policy is backlog", () => {
    configureLanes([
      { id: "local", title: "Local", claimable: true, availability: "disabled", fallbackPolicy: "backlog" },
      { id: "cloud", title: "Cloud", claimable: true },
      { id: "backlog", title: "Backlog", claimable: false },
    ]);
    const availability = deriveAllLaneAvailability([], getConfiguredLanes(), NOW);
    const decision = resolveLaneRoutingForIssue("local", availability);
    expect(decision.effectiveLane).toBe("backlog");
    expect(decision.held).toBe(true);
    expect(decision.fallbackAuthorized).toBe(false);
    expect(decision.reason).toContain("backlog");
  });

  it("holds a fallback chain that ends at a backlog-policy lane on the backlog lane", () => {
    // The decision keeps the ORIGIN lane's policy ("fallback") while the
    // terminal outcome is work held on the backlog lane: consumers that care
    // about the backlog transition must read the terminal state, not the
    // policy field (#1955 review).
    configureLanes([
      {
        id: "local",
        title: "Local",
        claimable: true,
        availability: "disabled",
        fallbackPolicy: "fallback",
        fallbackLane: "cloud",
      },
      {
        id: "cloud",
        title: "Cloud",
        claimable: true,
        availability: "disabled",
        fallbackPolicy: "backlog",
      },
      { id: "backlog", title: "Backlog", claimable: false },
    ]);
    const availability = deriveAllLaneAvailability([], getConfiguredLanes(), NOW);
    const decision = resolveLaneRoutingForIssue("local", availability);
    expect(decision.effectiveLane).toBe("backlog");
    expect(decision.held).toBe(true);
    expect(decision.policy).toBe("fallback");
    expect(decision.reason).toContain("backlog");
  });

  it("routes to the configured fallback lane when the policy is fallback", () => {
    configureLanes([
      {
        id: "local",
        title: "Local",
        claimable: true,
        availability: "disabled",
        fallbackPolicy: "fallback",
        fallbackLane: "cloud",
      },
      { id: "cloud", title: "Cloud", claimable: true },
      { id: "backlog", title: "Backlog", claimable: false },
    ]);
    const availability = deriveAllLaneAvailability([], getConfiguredLanes(), NOW);
    const decision = resolveLaneRoutingForIssue("local", availability);
    expect(decision.effectiveLane).toBe("cloud");
    expect(decision.held).toBe(false);
    expect(decision.fallbackAuthorized).toBe(true);
    expect(decision.reason).toContain("cloud");
  });

  it("fails closed when the fallback target is not configured", () => {
    configureLanes([
      {
        id: "local",
        title: "Local",
        claimable: true,
        availability: "disabled",
        fallbackPolicy: "fallback",
        fallbackLane: "cloud",
      },
      { id: "cloud", title: "Cloud", claimable: true },
      { id: "backlog", title: "Backlog", claimable: false },
    ]);
    // A fallback target that is not a configured lane can only reach the
    // router through a hand-built availability map: the configuration
    // validation rejects it up front.
    const availability = new Map([
      [
        "local",
        {
          lane: "local",
          state: "disabled" as const,
          reason: "Lane \"local\" is disabled by configuration",
          policy: "fallback" as const,
          fallbackLane: "nowhere",
          allowEscalationOnlyFallback: false,
          lastEvidence: null,
        },
      ],
    ]);
    const decision = resolveLaneRoutingForIssue("local", availability);
    expect(decision.effectiveLane).toBe("local");
    expect(decision.held).toBe(true);
    expect(decision.fallbackAuthorized).toBe(false);
  });

  it("follows a fallback chain to the first served destination", () => {
    configureLanes([
      {
        id: "local",
        title: "Local",
        claimable: true,
        availability: "disabled",
        fallbackPolicy: "fallback",
        fallbackLane: "cloud",
      },
      {
        id: "cloud",
        title: "Cloud",
        claimable: true,
        availability: "disabled",
        fallbackPolicy: "fallback",
        fallbackLane: "frontier",
      },
      { id: "frontier", title: "Frontier", claimable: true, role: "escalation" },
      { id: "backlog", title: "Backlog", claimable: false },
    ]);
    const availability = deriveAllLaneAvailability([], getConfiguredLanes(), NOW);
    const decision = resolveLaneRoutingForIssue("local", availability);
    expect(decision.effectiveLane).toBe("frontier");
    expect(decision.held).toBe(false);
    expect(decision.fallbackAuthorized).toBe(true);
    expect(decision.policy).toBe("fallback");
    expect(decision.reason).toContain("disabled");
  });

  it("preserves an escalation-only requirement unless the fallback is authorized", () => {
    configureLanes([
      {
        id: "frontier",
        title: "Frontier",
        claimable: true,
        role: "escalation",
        availability: "disabled",
        fallbackPolicy: "fallback",
        fallbackLane: "cloud",
      },
      { id: "cloud", title: "Cloud", claimable: true },
      { id: "backlog", title: "Backlog", claimable: false },
    ]);
    const availability = deriveAllLaneAvailability([], getConfiguredLanes(), NOW);
    const decision = resolveLaneRoutingForIssue("frontier", availability);
    expect(decision.effectiveLane).toBe("frontier");
    expect(decision.held).toBe(true);
    expect(decision.fallbackAuthorized).toBe(false);
    expect(decision.escalationOnlyFallbackAuthorized).toBe(false);
    expect(decision.reason).toContain("escalation");
  });

  it("authorizes an escalation-only fallback when it is explicitly enabled", () => {
    configureLanes([
      {
        id: "frontier",
        title: "Frontier",
        claimable: true,
        role: "escalation",
        availability: "disabled",
        fallbackPolicy: "fallback",
        fallbackLane: "cloud",
        allowEscalationOnlyFallback: true,
      },
      { id: "cloud", title: "Cloud", claimable: true },
      { id: "backlog", title: "Backlog", claimable: false },
    ]);
    const availability = deriveAllLaneAvailability([], getConfiguredLanes(), NOW);
    const decision = resolveLaneRoutingForIssue("frontier", availability);
    expect(decision.effectiveLane).toBe("cloud");
    expect(decision.held).toBe(false);
    expect(decision.fallbackAuthorized).toBe(true);
    expect(decision.escalationOnlyFallbackAuthorized).toBe(true);
  });

  it("falls back in a deployment that configures no escalation role", () => {
    configureLanes([
      {
        id: "local",
        title: "Local",
        claimable: true,
        availability: "disabled",
        fallbackPolicy: "fallback",
        fallbackLane: "cloud",
      },
      { id: "cloud", title: "Cloud", claimable: true },
    ]);
    const availability = deriveAllLaneAvailability([], getConfiguredLanes(), NOW);
    const decision = resolveLaneRoutingForIssue("local", availability);
    expect(decision.effectiveLane).toBe("cloud");
    expect(decision.fallbackAuthorized).toBe(true);
  });

  it("never moves a live writer, whatever the policy says", () => {
    configureLanes([
      {
        id: "local",
        title: "Local",
        claimable: true,
        availability: "disabled",
        fallbackPolicy: "fallback",
        fallbackLane: "cloud",
      },
      { id: "cloud", title: "Cloud", claimable: true },
      { id: "backlog", title: "Backlog", claimable: false },
    ]);
    const availability = deriveAllLaneAvailability([], getConfiguredLanes(), NOW);
    const decision = resolveLaneRoutingForIssue("local", availability, { liveWriter: true });
    expect(decision.effectiveLane).toBe("local");
    expect(decision.held).toBe(false);
    expect(decision.fallbackAuthorized).toBe(false);
    expect(decision.reason).toContain("live writer preserved");
  });

  it("never moves a live writer when the policy is backlog", () => {
    configureLanes([
      {
        id: "local",
        title: "Local",
        claimable: true,
        availability: "disabled",
        fallbackPolicy: "backlog",
      },
      { id: "cloud", title: "Cloud", claimable: true },
      { id: "backlog", title: "Backlog", claimable: false },
    ]);
    const availability = deriveAllLaneAvailability([], getConfiguredLanes(), NOW);
    const decision = resolveLaneRoutingForIssue("local", availability, { liveWriter: true });
    expect(decision.effectiveLane).toBe("local");
    expect(decision.held).toBe(false);
    expect(decision.reason).toContain("live writer preserved");
  });

  it("never moves a claimed issue, whatever the policy says", () => {
    configureLanes([
      {
        id: "local",
        title: "Local",
        claimable: true,
        availability: "disabled",
        fallbackPolicy: "fallback",
        fallbackLane: "cloud",
      },
      { id: "cloud", title: "Cloud", claimable: true },
      { id: "backlog", title: "Backlog", claimable: false },
    ]);
    const availability = deriveAllLaneAvailability([], getConfiguredLanes(), NOW);
    const decision = resolveLaneRoutingForIssue("local", availability, { claimed: true });
    expect(decision.effectiveLane).toBe("local");
    expect(decision.held).toBe(false);
    expect(decision.fallbackAuthorized).toBe(false);
    expect(decision.reason).toContain("claimed assignment preserved");
  });

  it("never moves a claimed issue when the policy is backlog", () => {
    configureLanes([
      {
        id: "local",
        title: "Local",
        claimable: true,
        availability: "disabled",
        fallbackPolicy: "backlog",
      },
      { id: "cloud", title: "Cloud", claimable: true },
      { id: "backlog", title: "Backlog", claimable: false },
    ]);
    const availability = deriveAllLaneAvailability([], getConfiguredLanes(), NOW);
    const decision = resolveLaneRoutingForIssue("local", availability, { claimed: true });
    expect(decision.effectiveLane).toBe("local");
    expect(decision.held).toBe(false);
    expect(decision.reason).toContain("claimed assignment preserved");
  });

  it("changes nothing for a claimed issue on an available lane", () => {
    configureLanes([
      { id: "local", title: "Local", claimable: true, role: "default" },
      { id: "cloud", title: "Cloud", claimable: true },
      { id: "backlog", title: "Backlog", claimable: false },
    ]);
    const availability = deriveAllLaneAvailability([], getConfiguredLanes(), NOW);
    const claimed = resolveLaneRoutingForIssue("local", availability, { claimed: true });
    const unclaimed = resolveLaneRoutingForIssue("local", availability);
    expect(claimed).toEqual(unclaimed);
  });

  it("does not reassign work on stale telemetry", () => {
    const availability = deriveAllLaneAvailability(
      [makeSignal("local", "alpha", "available", { observedAt: new Date("2026-12-25T11:00:00.000Z") })],
      getConfiguredLanes(),
      NOW,
    );
    const decision = resolveLaneRoutingForIssue("local", availability);
    expect(decision.state).toBe("unknown");
    expect(decision.effectiveLane).toBe("local");
    expect(decision.held).toBe(false);
    expect(decision.fallbackAuthorized).toBe(false);
    expect(decision.lastEvidence?.stale).toBe(true);
  });

  it("fails closed on a runtime fallback cycle", () => {
    configureLanes([
      { id: "local", title: "Local", claimable: true },
      { id: "cloud", title: "Cloud", claimable: true },
    ]);
    const cyclic = new Map([
      [
        "local",
        {
          lane: "local",
          state: "disabled" as const,
          reason: "Lane \"local\" is disabled by configuration",
          policy: "fallback" as const,
          fallbackLane: "cloud",
          allowEscalationOnlyFallback: false,
          lastEvidence: null,
        },
      ],
      [
        "cloud",
        {
          lane: "cloud",
          state: "disabled" as const,
          reason: "Lane \"cloud\" is disabled by configuration",
          policy: "fallback" as const,
          fallbackLane: "local",
          allowEscalationOnlyFallback: false,
          lastEvidence: null,
        },
      ],
    ]);
    const decision = resolveLaneRoutingForIssue("local", cyclic);
    expect(decision.effectiveLane).toBe("local");
    expect(decision.held).toBe(true);
    expect(decision.reason).toContain("cycle");
  });
});

describe("lane-routing loaders", () => {
  it("returns no signals when the client has no delegate", async () => {
    await expect(loadLaneConsumerSignals({})).resolves.toEqual([]);
    await expect(loadLaneConsumerSignals(null)).resolves.toEqual([]);
  });

  it("returns no signals when the read fails", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const client = {
      laneConsumerSignal: {
        findMany: vi.fn().mockRejectedValue(Object.assign(new Error("missing table"), { code: "P2021" })),
      },
    };
    await expect(loadLaneConsumerSignals(client)).resolves.toEqual([]);
  });

  it("normalizes persisted rows and skips malformed ones", async () => {
    const client = {
      laneConsumerSignal: {
        findMany: vi.fn().mockResolvedValue([
          {
            lane: "local",
            agentName: "alpha",
            availability: "available",
            reason: "ready",
            retryAfter: new Date("2026-12-25T12:30:00.000Z"),
            observedAt: new Date("2026-12-25T12:00:00.000Z"),
          },
          { lane: "local", agentName: "bravo", availability: "bogus", observedAt: new Date() },
          { lane: "local", agentName: "charlie", availability: "busy", observedAt: "not-a-date" },
          { lane: "", agentName: "delta", availability: "available", observedAt: new Date() },
        ]),
      },
    };
    const signals = await loadLaneConsumerSignals(client);
    expect(signals).toHaveLength(1);
    expect(signals[0]).toMatchObject({
      lane: "local",
      agentName: "alpha",
      availability: "available",
      reason: "ready",
    });
    expect(signals[0].observedAt).toBeInstanceOf(Date);
    expect(signals[0].retryAfter).toBeInstanceOf(Date);
  });

  it("reads the signals newest first for the configured lanes without a global cap", async () => {
    const findMany = vi.fn().mockResolvedValue([]);
    await loadLaneConsumerSignals({ laneConsumerSignal: { findMany } });
    expect(findMany).toHaveBeenCalledWith({
      where: { lane: { in: getConfiguredLanes().map((lane) => lane.id) } },
      orderBy: { observedAt: "desc" },
    });
  });

  it("never reads heartbeat or run evidence", async () => {
    const client = {
      laneConsumerSignal: { findMany: vi.fn().mockResolvedValue([]) },
      get agentRun(): never {
        throw new Error("agentRun must not be read");
      },
      get agentRunHistory(): never {
        throw new Error("agentRunHistory must not be read");
      },
    };
    await expect(loadLaneConsumerSignals(client)).resolves.toEqual([]);
  });

  it("returns null when liveness cannot be verified", async () => {
    await expect(loadLiveWriterIssueIds({})).resolves.toBeNull();
    await expect(loadLiveWriterIssueIds(null)).resolves.toBeNull();
  });

  it("returns null when the liveness read fails", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const client = {
      lease: { findMany: vi.fn().mockRejectedValue(new Error("boom")) },
      agentWork: { findMany: vi.fn().mockResolvedValue([]) },
    };
    await expect(loadLiveWriterIssueIds(client)).resolves.toBeNull();
  });

  it("collects live lease and agent work issue ids", async () => {
    const client = makeClient({
      leases: [{ issueId: "issue-1" }, { issueId: "issue-2" }],
      agentWork: [{ issueId: "issue-2" }, { issueId: "issue-3" }, { issueId: null }],
    });
    const ids = await loadLiveWriterIssueIds(client, NOW);
    expect(ids).not.toBeNull();
    expect([...(ids as Set<string>)].sort()).toEqual(["issue-1", "issue-2", "issue-3"]);
  });
});

describe("lane-routing context", () => {
  beforeEach(() => {
    configureLanes([
      { id: "local", title: "Local", claimable: true, role: "default" },
      { id: "cloud", title: "Cloud", claimable: true },
      { id: "backlog", title: "Backlog", claimable: false },
    ]);
  });

  it("summarizes every configured lane", async () => {
    const context = await getLaneRoutingContext([{ id: "issue-1", currentLane: "local" }], {
      now: NOW,
      client: makeClient(),
    });
    expect(context.summaries.map((summary) => summary.id)).toEqual(["local", "cloud", "backlog"]);
    const local = context.summaries[0];
    expect(local.title).toBe("Local");
    expect(local.claimable).toBe(true);
    expect(local.role).toBe("default");
    expect(local.state).toBe("available");
    expect(local.policy).toBe("wait");
    expect(local.effectiveDestination).toBe("local");
    expect(local.affectedCount).toBe(0);
    expect(local.lastEvidence).toBeNull();
  });

  it("counts the affected issues of an unavailable lane", async () => {
    configureLanes([
      { id: "local", title: "Local", claimable: true, role: "default", availability: "disabled" },
      { id: "cloud", title: "Cloud", claimable: true },
      { id: "backlog", title: "Backlog", claimable: false },
    ]);
    const context = await getLaneRoutingContext(
      [
        { id: "issue-1", currentLane: "local" },
        { id: "issue-2", currentLane: "local" },
        { id: "issue-3", currentLane: "cloud" },
      ],
      { now: NOW, client: makeClient() },
    );
    const local = context.summaries.find((summary) => summary.id === "local");
    expect(local?.state).toBe("disabled");
    expect(local?.affectedCount).toBe(2);
    expect(local?.effectiveDestination).toBe("local");
    expect(context.decisions.get("issue-1")?.affectedCount).toBe(2);
    expect(context.decisions.get("issue-3")?.affectedCount).toBe(0);
  });

  it("skips closed issues and keeps their routing empty", async () => {
    const context = await getLaneRoutingContext(
      [
        { id: "issue-1", currentLane: "local", state: "open" },
        { id: "issue-2", currentLane: "local", state: "closed" },
      ],
      { now: NOW, client: makeClient() },
    );
    expect(context.decisions.has("issue-2")).toBe(false);
    const annotated = annotateIssuesWithLaneRouting(
      [
        { id: "issue-1", currentLane: "local", state: "open" },
        { id: "issue-2", currentLane: "local", state: "closed" },
      ],
      context,
    );
    expect(annotated[0].laneRouting?.configuredLane).toBe("local");
    expect(annotated[1].laneRouting).toBeNull();
  });

  it("keeps an issue without a lane unannotated", async () => {
    const context = await getLaneRoutingContext([{ id: "issue-1", currentLane: null }], {
      now: NOW,
      client: makeClient(),
    });
    expect(context.decisions.get("issue-1")?.configuredLane).toBeNull();
    const annotated = annotateIssuesWithLaneRouting([{ id: "issue-1", currentLane: null }], context);
    expect(annotated[0].laneRouting).toBeNull();
  });

  it("treats every issue as live when liveness cannot be verified", async () => {
    configureLanes([
      {
        id: "local",
        title: "Local",
        claimable: true,
        availability: "disabled",
        fallbackPolicy: "fallback",
        fallbackLane: "cloud",
      },
      { id: "cloud", title: "Cloud", claimable: true },
      { id: "backlog", title: "Backlog", claimable: false },
    ]);
    const client = {
      laneConsumerSignal: { findMany: vi.fn().mockResolvedValue([]) },
    };
    const context = await getLaneRoutingContext([{ id: "issue-1", currentLane: "local" }], {
      now: NOW,
      client,
    });
    const decision = context.decisions.get("issue-1");
    expect(decision?.effectiveLane).toBe("local");
    expect(decision?.held).toBe(false);
    expect(decision?.fallbackAuthorized).toBe(false);
  });

  it("never moves an issue a worker is writing", async () => {
    configureLanes([
      {
        id: "local",
        title: "Local",
        claimable: true,
        availability: "disabled",
        fallbackPolicy: "fallback",
        fallbackLane: "cloud",
      },
      { id: "cloud", title: "Cloud", claimable: true },
      { id: "backlog", title: "Backlog", claimable: false },
    ]);
    const client = makeClient({ leases: [{ issueId: "issue-1" }] });
    const context = await getLaneRoutingContext(
      [
        { id: "issue-1", currentLane: "local" },
        { id: "issue-2", currentLane: "local" },
      ],
      { now: NOW, client },
    );
    expect(context.decisions.get("issue-1")?.effectiveLane).toBe("local");
    expect(context.decisions.get("issue-1")?.reason).toContain("live writer preserved");
    expect(context.decisions.get("issue-2")?.effectiveLane).toBe("cloud");
  });

  it("never moves a claimed issue, whatever the policy says", async () => {
    configureLanes([
      {
        id: "local",
        title: "Local",
        claimable: true,
        role: "default",
        availability: "disabled",
        fallbackPolicy: "backlog",
      },
      { id: "cloud", title: "Cloud", claimable: true },
      { id: "backlog", title: "Backlog", claimable: false },
    ]);
    const context = await getLaneRoutingContext(
      [
        { id: "issue-1", currentLane: "local", labels: ["status/ready", "agent/alpha"] },
        { id: "issue-2", currentLane: "local" },
      ],
      { now: NOW, client: makeClient() },
    );
    // The claimed issue keeps its configured lane; the unclaimed sibling is
    // still returned to the backlog lane for grooming.
    const claimed = context.decisions.get("issue-1");
    expect(claimed?.effectiveLane).toBe("local");
    expect(claimed?.held).toBe(false);
    expect(claimed?.reason).toContain("claimed assignment preserved");
    expect(context.decisions.get("issue-2")?.effectiveLane).toBe("backlog");
  });

  it("treats a non-agent label as no claim", async () => {
    configureLanes([
      {
        id: "local",
        title: "Local",
        claimable: true,
        role: "default",
        availability: "disabled",
        fallbackPolicy: "backlog",
      },
      { id: "cloud", title: "Cloud", claimable: true },
      { id: "backlog", title: "Backlog", claimable: false },
    ]);
    const context = await getLaneRoutingContext(
      [{ id: "issue-1", currentLane: "local", labels: ["status/ready", "owner/alice"] }],
      { now: NOW, client: makeClient() },
    );
    // An owner/* label is not an agent claim: the backlog policy still applies.
    expect(context.decisions.get("issue-1")?.effectiveLane).toBe("backlog");
    expect(context.decisions.get("issue-1")?.held).toBe(true);
  });

  it("restores the persisted signals after a restart", async () => {
    const client = makeClient({
      signals: [
        {
          lane: "local",
          agentName: "alpha",
          availability: "unavailable",
          reason: "model busy",
          observedAt: new Date("2026-12-25T11:59:00.000Z"),
        },
      ],
    });
    const context = await getLaneRoutingContext([{ id: "issue-1", currentLane: "local" }], {
      now: NOW,
      client,
    });
    const availability = context.availability.get("local");
    expect(availability?.state).toBe("unserved");
    expect(availability?.lastEvidence?.agentName).toBe("alpha");
    expect(availability?.reason).toContain("model busy");
  });

  it("annotates issues with their routing decision", async () => {
    const annotated = await withLaneRoutingAnnotations(
      [{ id: "issue-1", currentLane: "local", state: "open" }],
      makeClient(),
    );
    expect(annotated[0].laneRouting?.configuredLane).toBe("local");
    expect(annotated[0].laneRouting?.state).toBe("available");
  });
});
