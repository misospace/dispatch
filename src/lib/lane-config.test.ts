import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  classifyLaneFromSignals,
  getDefaultClaimableLane,
  getEscalationLane,
  getBacklogLane,
  getClaimableLanes,
  getConfiguredLanes,
  getLaneById,
  getLaneIds,
  getLaneAliases,
  isBacklogLane,
  isClaimableLane,
  isValidLane,
  laneAcceptsConsumer,
  laneDeclaresConsumer,
  resetLaneConfig,
  resolveLaneId,
  isKnownOrAliasedLane,
  getUnconfiguredLaneInfo,
  laneMatchesConfigured,
  prFixLaneForRequest,
  resolveRequestLane,
  assertValidLaneForWrite,
  setLaneConfig,
} from "./lane-config";

describe("lane-config defaults", () => {
  beforeEach(() => resetLaneConfig());

  it("returns two default lanes", () => {
    const lanes = getConfiguredLanes();
    expect(lanes).toHaveLength(2);
    expect(lanes.map((l) => l.id)).toEqual(["default", "backlog"]);
  });

  it("default is claimable, backlog is not", () => {
    expect(isClaimableLane("default")).toBe(true);
    expect(isClaimableLane("backlog")).toBe(false);
  });

  it("getClaimableLanes returns only claimable lanes", () => {
    const claimable = getClaimableLanes();
    expect(claimable).toHaveLength(1);
    expect(claimable.map((l) => l.id)).toEqual(["default"]);
  });

  it("getBacklogLane returns the non-claimable lane", () => {
    const backlog = getBacklogLane();
    expect(backlog).toBeDefined();
    expect(backlog?.id).toBe("backlog");
    expect(backlog?.claimable).toBe(false);
  });

  it("isValidLane returns correct values for defaults", () => {
    expect(isValidLane("default")).toBe(true);
    expect(isValidLane("backlog")).toBe(true);
    expect(isValidLane("unknown")).toBe(false);
  });

  it("isBacklogLane identifies the backlog lane", () => {
    expect(isBacklogLane("backlog")).toBe(true);
    expect(isBacklogLane("default")).toBe(false);
    expect(isBacklogLane("unknown")).toBe(false);
  });

  it("getLaneById returns the lane or undefined", () => {
    expect(getLaneById("default")?.title).toBe("Default");
    expect(getLaneById("nonexistent")).toBeUndefined();
  });

  it("getLaneIds returns all configured ids", () => {
    expect(getLaneIds()).toEqual(["default", "backlog"]);
  });

  it("returns a deep copy (mutations do not leak)", () => {
    const lanes = getConfiguredLanes();
    lanes[0].id = "mutated";
    expect(getConfiguredLanes()[0].id).toBe("default");
  });

  it("never returns an id outside the default lane set", () => {
    const combos = [
      { signals: { isBacklog: false, isEscalation: false }, expected: "default" },
      { signals: { isBacklog: false, isEscalation: true }, expected: "default" },
      { signals: { isBacklog: true, isEscalation: false }, expected: "backlog" },
      { signals: { isBacklog: true, isEscalation: true }, expected: "backlog" },
    ] as const;

    for (const { signals, expected } of combos) {
      const result = classifyLaneFromSignals(signals);
      expect(["default", "backlog"]).toContain(result);
      expect(result).toBe(expected);
    }
  });
});

describe("lane-config custom config", () => {
  afterEach(() => {
    resetLaneConfig();
  });

  it("accepts a single claimable lane plus backlog", () => {
    setLaneConfig({
      lanes: [
        { id: "default", title: "Default", claimable: true },
        { id: "backlog", title: "Backlog", claimable: false },
      ],
    });

    expect(getConfiguredLanes()).toHaveLength(2);
    expect(isClaimableLane("default")).toBe(true);
    expect(isClaimableLane("backlog")).toBe(false);
    expect(getBacklogLane()?.id).toBe("backlog");
  });

  it("accepts multiple claimable lanes plus backlog", () => {
    setLaneConfig({
      lanes: [
        { id: "fast", title: "Fast Lane", claimable: true },
        { id: "slow", title: "Slow Lane", claimable: true },
        { id: "parked", title: "Parked", claimable: false },
      ],
    });

    expect(getClaimableLanes()).toHaveLength(2);
    expect(isClaimableLane("fast")).toBe(true);
    expect(isClaimableLane("slow")).toBe(true);
    expect(isClaimableLane("parked")).toBe(false);
    expect(getBacklogLane()?.id).toBe("parked");
  });

  it("rejects empty lane array", () => {
    expect(() => setLaneConfig({ lanes: [] })).toThrow(
      "Lane config must contain at least one lane",
    );
  });

  it("rejects duplicate lane ids", () => {
    expect(() =>
      setLaneConfig({
        lanes: [
          { id: "a", title: "A", claimable: true },
          { id: "a", title: "A dup", claimable: false },
        ],
      }),
    ).toThrow("Duplicate lane id: a");
  });

  it("rejects empty lane id", () => {
    expect(() =>
      setLaneConfig({ lanes: [{ id: "", title: "X", claimable: true }] }),
    ).toThrow("Lane id must be a non-empty string");
  });

  it("rejects missing title", () => {
    // @ts-expect-error — testing runtime validation
    expect(() => setLaneConfig({ lanes: [{ id: "x", claimable: true }] })).toThrow(
      'Lane "x" must have a non-empty title',
    );
  });

  it("rejects two claimable lanes claiming the same role", () => {
    // Consumers resolve "the escalation lane" by role, so a duplicate makes
    // that lookup depend on array order rather than on config.
    expect(() =>
      setLaneConfig({
        lanes: [
          { id: "a", title: "A", claimable: true, role: "default" },
          { id: "b", title: "B", claimable: true, role: "escalation" },
          { id: "c", title: "C", claimable: true, role: "escalation" },
        ],
      }),
    ).toThrow('Role "escalation" is claimed by more than one claimable lane: b, c');
  });

  it("allows a duplicate role when the extra lane is not claimable", () => {
    // Only claimable lanes are resolution targets, so a parked lane carrying a
    // stale role is inert rather than ambiguous.
    expect(() =>
      setLaneConfig({
        lanes: [
          { id: "a", title: "A", claimable: true, role: "escalation" },
          { id: "shelf", title: "Shelf", claimable: false, role: "escalation" },
        ],
      }),
    ).not.toThrow();
  });

  it("allows lanes with no role at all", () => {
    expect(() =>
      setLaneConfig({
        lanes: [
          { id: "a", title: "A", claimable: true },
          { id: "b", title: "B", claimable: true },
        ],
      }),
    ).not.toThrow();
  });

  it("rejects all non-claimable lanes", () => {
    expect(() =>
      setLaneConfig({
        lanes: [
          { id: "a", title: "A", claimable: false },
          { id: "b", title: "B", claimable: false },
        ],
      }),
    ).toThrow("Lane config must contain at least one claimable lane");
  });

  it("custom lanes are accepted by isValidLane and isClaimableLane", () => {
    setLaneConfig({
      lanes: [
        { id: "fast", title: "Fast Lane", claimable: true },
        { id: "slow", title: "Slow Lane", claimable: true },
        { id: "parked", title: "Parked", claimable: false },
      ],
    });

    expect(isValidLane("fast")).toBe(true);
    expect(isValidLane("slow")).toBe(true);
    expect(isValidLane("parked")).toBe(true);
    expect(isValidLane("normal")).toBe(false);
    expect(isClaimableLane("fast")).toBe(true);
    expect(isClaimableLane("parked")).toBe(false);
    expect(isBacklogLane("parked")).toBe(true);
    expect(isBacklogLane("fast")).toBe(false);
  });

  it("supports optional fields (description, color, defaultAgent)", () => {
    setLaneConfig({
      lanes: [
        {
          id: "custom",
          title: "Custom",
          claimable: true,
          description: "A custom lane",
          color: "#ff0000",
          defaultAgent: "custom-agent",
        },
        { id: "backlog", title: "Backlog", claimable: false },
      ],
    });

    const lane = getLaneById("custom");
    expect(lane?.description).toBe("A custom lane");
    expect(lane?.color).toBe("#ff0000");
    expect(lane?.defaultAgent).toBe("custom-agent");
  });
});

describe("lane-config consumer allowlist", () => {
  beforeEach(() => resetLaneConfig());

  it("accepts a declared consumers allowlist", () => {
    setLaneConfig({
      lanes: [
        { id: "local", title: "Local", claimable: true, consumers: ["alpha", "bravo"] },
        { id: "backlog", title: "Backlog", claimable: false },
      ],
    });
    expect(getLaneById("local")?.consumers).toEqual(["alpha", "bravo"]);
  });

  it("rejects an empty consumers array", () => {
    expect(() =>
      setLaneConfig({
        lanes: [
          { id: "local", title: "Local", claimable: true, consumers: [] },
          { id: "backlog", title: "Backlog", claimable: false },
        ],
      }),
    ).toThrow("consumers must be a non-empty array");
  });

  it("rejects a non-array consumers value", () => {
    expect(() =>
      setLaneConfig({
        lanes: [
          { id: "local", title: "Local", claimable: true, consumers: "alpha" as unknown as string[] },
          { id: "backlog", title: "Backlog", claimable: false },
        ],
      }),
    ).toThrow("consumers must be a non-empty array");
  });

  it("rejects empty consumers entries", () => {
    expect(() =>
      setLaneConfig({
        lanes: [
          { id: "local", title: "Local", claimable: true, consumers: ["alpha", "  "] },
          { id: "backlog", title: "Backlog", claimable: false },
        ],
      }),
    ).toThrow("consumers must contain only non-empty agent names");
  });

  it("rejects non-string consumers entries", () => {
    expect(() =>
      setLaneConfig({
        lanes: [
          { id: "local", title: "Local", claimable: true, consumers: [123 as unknown as string] },
          { id: "backlog", title: "Backlog", claimable: false },
        ],
      }),
    ).toThrow("consumers must contain only non-empty agent names");
  });

  it("counts every report on an undeclared lane but refuses worker writes there", () => {
    setLaneConfig({
      lanes: [
        { id: "local", title: "Local", claimable: true },
        { id: "backlog", title: "Backlog", claimable: false },
      ],
    });
    // Derivation-side: operator-authored evidence on an undeclared lane counts.
    expect(laneAcceptsConsumer(getLaneById("local"), "any-agent")).toBe(true);
    // Write-gate side: fail-closed — an undeclared lane declares no consumer.
    expect(laneDeclaresConsumer("local", "any-agent")).toBe(false);
  });

  it("restricts a declared lane to its listed agents, case-insensitively", () => {
    setLaneConfig({
      lanes: [
        { id: "local", title: "Local", claimable: true, consumers: ["Alpha"] },
        { id: "backlog", title: "Backlog", claimable: false },
      ],
    });
    expect(laneDeclaresConsumer("local", "alpha")).toBe(true);
    expect(laneDeclaresConsumer("local", " ALPHA ")).toBe(true);
    expect(laneDeclaresConsumer("local", "bravo")).toBe(false);
    expect(laneDeclaresConsumer("local", "")).toBe(false);
    expect(laneAcceptsConsumer(getLaneById("local"), "alpha")).toBe(true);
    expect(laneAcceptsConsumer(getLaneById("local"), "bravo")).toBe(false);
  });

  it("refuses membership and evidence for an unconfigured lane", () => {
    expect(laneDeclaresConsumer("nowhere", "alpha")).toBe(false);
    expect(laneAcceptsConsumer(undefined, "alpha")).toBe(false);
  });
});

describe("lane-config reset", () => {
  beforeEach(() => resetLaneConfig());

  it("resetLaneConfig restores defaults", () => {
    setLaneConfig({
      lanes: [
        { id: "only", title: "Only", claimable: true },
      ],
    });
    expect(getConfiguredLanes()).toHaveLength(1);

    resetLaneConfig();
    expect(getConfiguredLanes()).toHaveLength(2);
    expect(getLaneIds()).toEqual(["default", "backlog"]);
  });
});

describe("lane-config classification helpers", () => {
  afterEach(() => {
    resetLaneConfig();
  });

  describe("getDefaultClaimableLane", () => {
    it("returns the lane with role=default by default config", () => {
      expect(getDefaultClaimableLane()?.id).toBe("local");
    });

    it("returns the first claimable lane when no role is set", () => {
      setLaneConfig({
        lanes: [
          { id: "fast", title: "Fast", claimable: true },
          { id: "slow", title: "Slow", claimable: true },
          { id: "parked", title: "Parked", claimable: false },
        ],
      });
      expect(getDefaultClaimableLane()?.id).toBe("fast");
    });

    it("prefers explicit role=default over first claimable", () => {
      setLaneConfig({
        lanes: [
          { id: "fast", title: "Fast", claimable: true },
          { id: "default-lane", title: "Default", claimable: true, role: "default" },
          { id: "parked", title: "Parked", claimable: false },
        ],
      });
      expect(getDefaultClaimableLane()?.id).toBe("default-lane");
    });
  });

  describe("getEscalationLane", () => {
    it("returns the lane with role=escalation by default config", () => {
      expect(getEscalationLane()?.id).toBe("frontier");
    });

    it("falls back to default claimable when no escalation role exists", () => {
      setLaneConfig({
        lanes: [
          { id: "default", title: "Default", claimable: true },
          { id: "backlog", title: "Backlog", claimable: false },
        ],
      });
      expect(getEscalationLane()?.id).toBe("default");
    });

    it("returns explicit escalation lane when configured", () => {
      setLaneConfig({
        lanes: [
          { id: "normal", title: "Normal", claimable: true, role: "default" },
          { id: "senior-review", title: "Senior Review", claimable: true, role: "escalation" },
          { id: "backlog", title: "Backlog", claimable: false },
        ],
      });
      expect(getEscalationLane()?.id).toBe("senior-review");
    });
  });

  describe("classifyLaneFromSignals", () => {
    it("maps backlog signals to the non-claimable lane", () => {
      expect(
        classifyLaneFromSignals({ isBacklog: true, isEscalation: false }),
      ).toBe("backlog");
    });

    it("maps escalation signals to the escalation lane", () => {
      expect(
        classifyLaneFromSignals({ isBacklog: false, isEscalation: true }),
      ).toBe("frontier");
    });

    it("maps default signals to the default claimable lane", () => {
      expect(
        classifyLaneFromSignals({ isBacklog: false, isEscalation: false }),
      ).toBe("local");
    });

    it("with single claimable lane: all actionable goes to that lane", () => {
      setLaneConfig({
        lanes: [
          { id: "work", title: "Work", claimable: true },
          { id: "backlog", title: "Backlog", claimable: false },
        ],
      });
      expect(
        classifyLaneFromSignals({ isBacklog: false, isEscalation: false }),
      ).toBe("work");
      // High-complexity falls back to same lane since no escalation role
      expect(
        classifyLaneFromSignals({ isBacklog: false, isEscalation: true }),
      ).toBe("work");
      expect(
        classifyLaneFromSignals({ isBacklog: true, isEscalation: false }),
      ).toBe("backlog");
    });

    it("with single claimable lane and escalation role: maps correctly", () => {
      setLaneConfig({
        lanes: [
          { id: "work", title: "Work", claimable: true, role: "default" },
          { id: "expert", title: "Expert", claimable: true, role: "escalation" },
          { id: "backlog", title: "Backlog", claimable: false },
        ],
      });
      expect(
        classifyLaneFromSignals({ isBacklog: false, isEscalation: false }),
      ).toBe("work");
      expect(
        classifyLaneFromSignals({ isBacklog: false, isEscalation: true }),
      ).toBe("expert");
      expect(
        classifyLaneFromSignals({ isBacklog: true, isEscalation: false }),
      ).toBe("backlog");
    });

    it("with no backlog lane: backlog signals fall back to default claimable", () => {
      setLaneConfig({
        lanes: [
          { id: "work", title: "Work", claimable: true },
        ],
      });
      expect(
        classifyLaneFromSignals({ isBacklog: true, isEscalation: false }),
      ).toBe("work");
    });

    it("never returns unknown lane ids", () => {
      setLaneConfig({
        lanes: [
          { id: "alpha", title: "Alpha", claimable: true },
          { id: "beta", title: "Beta", claimable: true, role: "escalation" },
          { id: "gamma", title: "Gamma", claimable: false },
        ],
      });
      const results = [
        classifyLaneFromSignals({ isBacklog: false, isEscalation: false }),
        classifyLaneFromSignals({ isBacklog: false, isEscalation: true }),
        classifyLaneFromSignals({ isBacklog: true, isEscalation: false }),
      ];
      for (const lane of results) {
        expect(["alpha", "beta", "gamma"]).toContain(lane);
      }
    });
  });
});

describe("lane-config prFixLaneForRequest", () => {
  beforeEach(() => {
    setLaneConfig({
      lanes: [
        { id: "local", title: "Local", claimable: true, role: "default" },
        { id: "cloud", title: "Cloud", claimable: true },
        { id: "frontier", title: "Frontier", claimable: true, role: "escalation" },
        { id: "backlog", title: "Backlog", claimable: false },
      ],
      laneAliases: { normal: "local", escalated: "frontier" },
    });
  });
  afterEach(() => resetLaneConfig());

  it("maps an escalation-role lane to ESCALATED", () => {
    expect(prFixLaneForRequest("frontier")).toBe("ESCALATED");
  });

  it("maps the default-role lane to NORMAL", () => {
    expect(prFixLaneForRequest("local")).toBe("NORMAL");
  });

  it("skips PR-fix work for a claimable lane without a PR-fix role", () => {
    expect(prFixLaneForRequest("cloud")).toBeNull();
  });

  it("skips PR-fix work for a non-claimable lane", () => {
    expect(prFixLaneForRequest("backlog")).toBeNull();
  });

  it("returns undefined when no lane was resolved", () => {
    expect(prFixLaneForRequest(null)).toBeUndefined();
    expect(prFixLaneForRequest(undefined)).toBeUndefined();
  });
});

describe("lane-config aliases", () => {
  afterEach(() => {
    resetLaneConfig();
  });

  describe("getLaneAliases", () => {
    it("returns empty object when no aliases are configured", () => {
      resetLaneConfig();
      expect(getLaneAliases()).toEqual({});
    });

    it("returns the alias map when configured", () => {
      setLaneConfig({
        lanes: [
          { id: "local", title: "Local", claimable: true, role: "default" },
          { id: "frontier", title: "Frontier", claimable: true, role: "escalation" },
          { id: "parking-lot", title: "Parking Lot", claimable: false },
        ],
        laneAliases: {
          normal: "local",
          escalated: "frontier",
          backlog: "parking-lot",
        },
      });
      expect(getLaneAliases()).toEqual({
        normal: "local",
        escalated: "frontier",
        backlog: "parking-lot",
      });
    });
  });

  describe("resolveLaneId", () => {
    it("returns null for null/undefined/empty input", () => {
      expect(resolveLaneId(null)).toBeNull();
      expect(resolveLaneId(undefined)).toBeNull();
      expect(resolveLaneId("")).toBeNull();
    });

    it("returns the original lane ID if it is configured (default config)", () => {
      expect(resolveLaneId("normal")).toBe("local");
      expect(resolveLaneId("escalated")).toBe("frontier");
      expect(resolveLaneId("backlog")).toBe("backlog");
    });

    it("returns the mapped configured lane ID if an alias exists", () => {
      setLaneConfig({
        lanes: [
          { id: "local", title: "Local", claimable: true, role: "default" },
          { id: "frontier", title: "Frontier", claimable: true, role: "escalation" },
          { id: "parking-lot", title: "Parking Lot", claimable: false },
        ],
        laneAliases: {
          normal: "local",
          escalated: "frontier",
          backlog: "parking-lot",
        },
      });
      expect(resolveLaneId("normal")).toBe("local");
      expect(resolveLaneId("escalated")).toBe("frontier");
      expect(resolveLaneId("backlog")).toBe("parking-lot");
    });

    it("returns the original lane ID for unknown lanes (preserves visibility)", () => {
      setLaneConfig({
        lanes: [
          { id: "local", title: "Local", claimable: true },
          { id: "parking-lot", title: "Parking Lot", claimable: false },
        ],
        laneAliases: { normal: "local" },
      });
      expect(resolveLaneId("unknown-old-lane")).toBe("unknown-old-lane");
    });

    it("does not silently map unknown lanes to default", () => {
      setLaneConfig({
        lanes: [
          { id: "local", title: "Local", claimable: true, role: "default" },
          { id: "parking-lot", title: "Parking Lot", claimable: false },
        ],
      });
      expect(resolveLaneId("someRandomLane")).toBe("someRandomLane");
    });

    it("returns configured lane when input matches a configured lane (not aliased)", () => {
      setLaneConfig({
        lanes: [
          { id: "local", title: "Local", claimable: true },
          { id: "parking-lot", title: "Parking Lot", claimable: false },
        ],
        laneAliases: { normal: "local" },
      });
      expect(resolveLaneId("local")).toBe("local");
      expect(resolveLaneId("parking-lot")).toBe("parking-lot");
    });
  });

  describe("isKnownOrAliasedLane", () => {
    it("returns true for null/undefined (no lane set is valid)", () => {
      expect(isKnownOrAliasedLane(null)).toBe(true);
      expect(isKnownOrAliasedLane(undefined)).toBe(true);
    });

    it("returns true for configured lanes and aliases", () => {
      expect(isKnownOrAliasedLane("local")).toBe(true);
      expect(isKnownOrAliasedLane("frontier")).toBe(true);
      expect(isKnownOrAliasedLane("backlog")).toBe(true);
    });

    it("returns false for unknown lanes without alias", () => {
      expect(isKnownOrAliasedLane("unknown-lane")).toBe(false);
    });

    it("returns true for aliased lanes", () => {
      setLaneConfig({
        lanes: [
          { id: "local", title: "Local", claimable: true },
          { id: "parking-lot", title: "Parking Lot", claimable: false },
        ],
        laneAliases: { normal: "local", escalated: "local" },
      });
      expect(isKnownOrAliasedLane("normal")).toBe(true);
      expect(isKnownOrAliasedLane("escalated")).toBe(true);
      expect(isKnownOrAliasedLane("unknown-lane")).toBe(false);
    });
  });

  describe("getUnconfiguredLaneInfo", () => {
    it("returns null for configured lanes", () => {
      expect(getUnconfiguredLaneInfo("local")).toBeNull();
      expect(getUnconfiguredLaneInfo("frontier")).toBeNull();
      expect(getUnconfiguredLaneInfo("backlog")).toBeNull();
    });

    it("returns null for null input", () => {
      expect(getUnconfiguredLaneInfo(null)).toBeNull();
    });

    it("returns aliased info when lane has an alias", () => {
      setLaneConfig({
        lanes: [
          { id: "local", title: "Local", claimable: true },
          { id: "parking-lot", title: "Parking Lot", claimable: false },
        ],
        laneAliases: { normal: "local", backlog: "parking-lot" },
      });
      expect(getUnconfiguredLaneInfo("normal")).toEqual({
        rawId: "normal",
        isAliased: true,
        resolvedId: "local",
      });
      expect(getUnconfiguredLaneInfo("backlog")).toEqual({
        rawId: "backlog",
        isAliased: true,
        resolvedId: "parking-lot",
      });
    });

    it("returns unaliased info for unknown lanes", () => {
      setLaneConfig({
        lanes: [
          { id: "local", title: "Local", claimable: true },
        ],
        laneAliases: { normal: "local" },
      });
      expect(getUnconfiguredLaneInfo("unknown-lane")).toEqual({
        rawId: "unknown-lane",
        isAliased: false,
      });
    });
  });

  describe("laneMatchesConfigured", () => {
    it("returns true when stored lane equals configured lane", () => {
      expect(laneMatchesConfigured("local", "local")).toBe(true);
    });

    it("returns false when stored lane differs from configured lane (no alias)", () => {
      expect(laneMatchesConfigured("frontier", "local")).toBe(false);
    });

    it("returns true when stored lane aliases to configured lane", () => {
      setLaneConfig({
        lanes: [
          { id: "local", title: "Local", claimable: true },
          { id: "parking-lot", title: "Parking Lot", claimable: false },
        ],
        laneAliases: { normal: "local", backlog: "parking-lot" },
      });
      expect(laneMatchesConfigured("normal", "local")).toBe(true);
      expect(laneMatchesConfigured("backlog", "parking-lot")).toBe(true);
      expect(laneMatchesConfigured("unknown", "local")).toBe(false);
    });

    it("returns false for null stored lane", () => {
      expect(laneMatchesConfigured(null, "default")).toBe(false);
    });
  });

  describe("resolveRequestLane", () => {
    it("returns null for null/undefined input", () => {
      expect(resolveRequestLane(null)).toBeNull();
      expect(resolveRequestLane(undefined)).toBeNull();
    });

    it("returns the configured lane ID for valid lanes", () => {
      expect(resolveRequestLane("local")).toBe("local");
      expect(resolveRequestLane("frontier")).toBe("frontier");
    });

    it("resolves aliased lane names to configured lane ID", () => {
      setLaneConfig({
        lanes: [
          { id: "local", title: "Local", claimable: true },
          { id: "parking-lot", title: "Parking Lot", claimable: false },
        ],
        laneAliases: { normal: "local", backlog: "parking-lot" },
      });
      expect(resolveRequestLane("normal")).toBe("local");
      expect(resolveRequestLane("backlog")).toBe("parking-lot");
    });

    it("returns null for unknown lanes (caller should return 400)", () => {
      expect(resolveRequestLane("unknown-lane")).toBeNull();
    });
  });

  describe("setLaneConfig validation with aliases", () => {
    it("rejects aliases that point to unconfigured lanes", () => {
      expect(() =>
        setLaneConfig({
          lanes: [
            { id: "local", title: "Local", claimable: true },
          ],
          laneAliases: { normal: "nonexistent" },
        }),
      ).toThrow('Lane alias "normal" -> "nonexistent" references an unconfigured lane');
    });

    it("accepts aliases that point to configured lanes", () => {
      expect(() =>
        setLaneConfig({
          lanes: [
            { id: "local", title: "Local", claimable: true },
            { id: "parking-lot", title: "Parking Lot", claimable: false },
          ],
          laneAliases: { normal: "local", backlog: "parking-lot" },
        }),
      ).not.toThrow();
    });

    it("allows empty alias map", () => {
      expect(() =>
        setLaneConfig({
          lanes: [
            { id: "local", title: "Local", claimable: true },
          ],
          laneAliases: {},
        }),
      ).not.toThrow();
    });
  });

  describe("migration scenarios", () => {
    it("global test config treats normal/escalated as aliases", () => {
      // normal and escalated are aliases, not valid lanes themselves
      expect(isValidLane("normal")).toBe(false);
      expect(isValidLane("escalated")).toBe(false);
      expect(isValidLane("backlog")).toBe(true);
      // But they resolve through aliases
      expect(resolveLaneId("normal")).toBe("local");
      expect(resolveLaneId("escalated")).toBe("frontier");
      expect(resolveLaneId("backlog")).toBe("backlog");
    });

    it("custom config with laneAliases maps old normal to new default lane", () => {
      setLaneConfig({
        lanes: [
          { id: "local", title: "Local", claimable: true, role: "default" },
          { id: "parking-lot", title: "Parking Lot", claimable: false },
        ],
        laneAliases: { normal: "local" },
      });
      expect(isValidLane("normal")).toBe(false);
      expect(resolveLaneId("normal")).toBe("local");
      expect(laneMatchesConfigured("normal", "local")).toBe(true);
    });

    it("custom config with laneAliases maps old escalated to configured escalation lane", () => {
      setLaneConfig({
        lanes: [
          { id: "local", title: "Local", claimable: true, role: "default" },
          { id: "frontier", title: "Frontier", claimable: true, role: "escalation" },
          { id: "parking-lot", title: "Parking Lot", claimable: false },
        ],
        laneAliases: { escalated: "frontier" },
      });
      expect(resolveLaneId("escalated")).toBe("frontier");
      expect(laneMatchesConfigured("escalated", "frontier")).toBe(true);
    });

    it("custom config with laneAliases maps old backlog to configured non-claimable lane", () => {
      setLaneConfig({
        lanes: [
          { id: "local", title: "Local", claimable: true },
          { id: "parking-lot", title: "Parking Lot", claimable: false },
        ],
        laneAliases: { backlog: "parking-lot" },
      });
      expect(resolveLaneId("backlog")).toBe("parking-lot");
      expect(isBacklogLane(resolveLaneId("backlog")!)).toBe(true);
    });

    it("single claimable lane plus backlog works with aliases from old default lanes", () => {
      setLaneConfig({
        lanes: [
          { id: "work", title: "Work", claimable: true, role: "default" },
          { id: "parking-lot", title: "Parking Lot", claimable: false },
        ],
        laneAliases: {
          normal: "work",
          escalated: "work",
          backlog: "parking-lot",
        },
      });
      expect(resolveLaneId("normal")).toBe("work");
      expect(resolveLaneId("escalated")).toBe("work");
      expect(resolveLaneId("backlog")).toBe("parking-lot");
      expect(laneMatchesConfigured("normal", "work")).toBe(true);
      expect(laneMatchesConfigured("escalated", "work")).toBe(true);
      expect(laneMatchesConfigured("backlog", "parking-lot")).toBe(true);
    });
  });
});

describe("assertValidLaneForWrite", () => {
  afterEach(() => {
    resetLaneConfig();
  });

  it("passes through null and undefined (no lane set is valid)", () => {
    resetLaneConfig();
    expect(assertValidLaneForWrite(null)).toBeNull();
    expect(assertValidLaneForWrite(undefined)).toBeUndefined();
  });

  it("returns a configured lane id unchanged", () => {
    setLaneConfig({
      lanes: [
        { id: "local", title: "Local", claimable: true, role: "default" },
        { id: "frontier", title: "Frontier", claimable: true, role: "escalation" },
        { id: "parking-lot", title: "Parking Lot", claimable: false },
      ],
    });
    expect(assertValidLaneForWrite("local")).toBe("local");
    expect(assertValidLaneForWrite("frontier")).toBe("frontier");
    expect(assertValidLaneForWrite("parking-lot")).toBe("parking-lot");
  });

  it("resolves an alias source id to the configured lane id", () => {
    setLaneConfig({
      lanes: [
        { id: "local", title: "Local", claimable: true, role: "default" },
        { id: "frontier", title: "Frontier", claimable: true, role: "escalation" },
        { id: "parking-lot", title: "Parking Lot", claimable: false },
      ],
      laneAliases: { normal: "local", escalated: "frontier", backlog: "parking-lot" },
    });
    expect(assertValidLaneForWrite("normal")).toBe("local");
    expect(assertValidLaneForWrite("escalated")).toBe("frontier");
    expect(assertValidLaneForWrite("backlog")).toBe("parking-lot");
  });

  it("throws for an unknown id (e.g. legacy 'normal' with no alias configured)", () => {
    resetLaneConfig();
    expect(() => assertValidLaneForWrite("normal")).toThrow(/unknown lane id "normal"/);
    expect(() => assertValidLaneForWrite("")).toThrow(/unknown lane id ""/);
  });
});

describe("lane-config availability and fallback policy (#1955)", () => {
  afterEach(() => {
    resetLaneConfig();
  });

  describe("availability", () => {
    it("accepts the declared availability values", () => {
      expect(() =>
        setLaneConfig({
          lanes: [
            { id: "a", title: "A", claimable: true, availability: "available" },
            { id: "b", title: "B", claimable: true, availability: "disabled" },
            { id: "backlog", title: "Backlog", claimable: false },
          ],
        }),
      ).not.toThrow();
    });

    it("rejects an unknown availability value", () => {
      expect(() =>
        setLaneConfig({
          lanes: [
            { id: "a", title: "A", claimable: true, availability: "paused" as never },
          ],
        }),
      ).toThrow('Lane "a" availability must be "available" or "disabled"');
    });
  });

  describe("fallbackPolicy", () => {
    it("accepts the declared policies", () => {
      expect(() =>
        setLaneConfig({
          lanes: [
            { id: "a", title: "A", claimable: true, fallbackPolicy: "wait" },
            { id: "b", title: "B", claimable: true, fallbackPolicy: "backlog" },
            { id: "c", title: "C", claimable: true, fallbackPolicy: "fallback", fallbackLane: "a" },
            { id: "backlog", title: "Backlog", claimable: false },
          ],
        }),
      ).not.toThrow();
    });

    it("rejects an unknown policy", () => {
      expect(() =>
        setLaneConfig({
          lanes: [
            { id: "a", title: "A", claimable: true, fallbackPolicy: "reroute" as never },
          ],
        }),
      ).toThrow('Lane "a" fallbackPolicy must be "wait", "fallback" or "backlog"');
    });

    it("rejects a non-boolean allowEscalationOnlyFallback", () => {
      expect(() =>
        setLaneConfig({
          lanes: [
            {
              id: "a",
              title: "A",
              claimable: true,
              allowEscalationOnlyFallback: "yes" as never,
            },
          ],
        }),
      ).toThrow('Lane "a" allowEscalationOnlyFallback must be a boolean');
    });

    it("accepts a boolean allowEscalationOnlyFallback", () => {
      expect(() =>
        setLaneConfig({
          lanes: [
            { id: "a", title: "A", claimable: true, allowEscalationOnlyFallback: true },
            { id: "a2", title: "A2", claimable: true, allowEscalationOnlyFallback: false },
          ],
        }),
      ).not.toThrow();
    });
  });

  describe("fallbackLane", () => {
    it("rejects an empty fallbackLane", () => {
      expect(() =>
        setLaneConfig({
          lanes: [
            { id: "a", title: "A", claimable: true, fallbackPolicy: "fallback", fallbackLane: "  " },
          ],
        }),
      ).toThrow('Lane "a" fallbackLane must be a non-empty string');
    });

    it("rejects a fallbackLane that names an unconfigured lane", () => {
      expect(() =>
        setLaneConfig({
          lanes: [
            { id: "a", title: "A", claimable: true, fallbackPolicy: "fallback", fallbackLane: "nope" },
          ],
        }),
      ).toThrow('Lane "a" fallbackLane "nope" must name a configured claimable lane');
    });

    it("rejects a fallbackLane that names a non-claimable lane", () => {
      expect(() =>
        setLaneConfig({
          lanes: [
            { id: "a", title: "A", claimable: true, fallbackPolicy: "fallback", fallbackLane: "backlog" },
            { id: "backlog", title: "Backlog", claimable: false },
          ],
        }),
      ).toThrow('Lane "a" fallbackLane "backlog" must name a configured claimable lane');
    });

    it("rejects a fallbackLane that names the lane itself", () => {
      expect(() =>
        setLaneConfig({
          lanes: [
            { id: "a", title: "A", claimable: true, fallbackPolicy: "fallback", fallbackLane: "a" },
          ],
        }),
      ).toThrow("Lane fallback cycle detected: a -> a");
    });

    it("rejects a fallbackLane set without the fallback policy", () => {
      expect(() =>
        setLaneConfig({
          lanes: [
            { id: "a", title: "A", claimable: true, fallbackPolicy: "wait", fallbackLane: "b" },
            { id: "b", title: "B", claimable: true },
          ],
        }),
      ).toThrow('Lane "a" may only set fallbackLane when fallbackPolicy is "fallback"');
    });

    it("rejects the fallback policy without a fallbackLane", () => {
      expect(() =>
        setLaneConfig({
          lanes: [
            { id: "a", title: "A", claimable: true, fallbackPolicy: "fallback" },
          ],
        }),
      ).toThrow('Lane "a" with fallbackPolicy "fallback" requires a fallbackLane');
    });

    it("rejects the backlog policy without a configured non-claimable lane", () => {
      expect(() =>
        setLaneConfig({
          lanes: [
            { id: "a", title: "A", claimable: true, fallbackPolicy: "backlog" },
          ],
        }),
      ).toThrow('Lane "a" with fallbackPolicy "backlog" requires a configured non-claimable lane');
    });
  });

  describe("fallback cycles", () => {
    it("accepts an acyclic fallback chain", () => {
      expect(() =>
        setLaneConfig({
          lanes: [
            { id: "a", title: "A", claimable: true, fallbackPolicy: "fallback", fallbackLane: "b" },
            { id: "b", title: "B", claimable: true, fallbackPolicy: "fallback", fallbackLane: "c" },
            { id: "c", title: "C", claimable: true },
            { id: "backlog", title: "Backlog", claimable: false },
          ],
        }),
      ).not.toThrow();
    });

    it("rejects a two-lane fallback cycle and names the chain", () => {
      expect(() =>
        setLaneConfig({
          lanes: [
            { id: "a", title: "A", claimable: true, fallbackPolicy: "fallback", fallbackLane: "b" },
            { id: "b", title: "B", claimable: true, fallbackPolicy: "fallback", fallbackLane: "a" },
          ],
        }),
      ).toThrow("Lane fallback cycle detected: a -> b -> a");
    });

    it("rejects a three-lane fallback cycle and names the chain", () => {
      expect(() =>
        setLaneConfig({
          lanes: [
            { id: "a", title: "A", claimable: true, fallbackPolicy: "fallback", fallbackLane: "b" },
            { id: "b", title: "B", claimable: true, fallbackPolicy: "fallback", fallbackLane: "c" },
            { id: "c", title: "C", claimable: true, fallbackPolicy: "fallback", fallbackLane: "a" },
          ],
        }),
      ).toThrow("Lane fallback cycle detected: a -> b -> c -> a");
    });

    it("rejects a cycle reached through a longer chain", () => {
      expect(() =>
        setLaneConfig({
          lanes: [
            { id: "a", title: "A", claimable: true, fallbackPolicy: "fallback", fallbackLane: "b" },
            { id: "b", title: "B", claimable: true, fallbackPolicy: "fallback", fallbackLane: "c" },
            { id: "c", title: "C", claimable: true, fallbackPolicy: "fallback", fallbackLane: "b" },
          ],
        }),
      ).toThrow("Lane fallback cycle detected: b -> c -> b");
    });
  });
});
