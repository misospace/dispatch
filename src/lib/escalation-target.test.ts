import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetLaneConfig, setLaneConfig } from "./lane-config";
import {
  MAX_ESCALATION_TARGETS,
  getEscalationTargets,
  parseEscalationTargets,
  resolveEscalationTarget,
} from "./escalation-target";

const originalEnv = process.env.DISPATCH_ESCALATION_TARGETS;

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(console, "error").mockImplementation(() => {});
  resetLaneConfig();
  setLaneConfig({
    lanes: [
      { id: "local", title: "Local", claimable: true, role: "default" },
      { id: "frontier", title: "Frontier", claimable: true, role: "escalation" },
      { id: "holding", title: "Holding", claimable: false },
    ],
  });
});

afterEach(() => {
  if (originalEnv === undefined) delete process.env.DISPATCH_ESCALATION_TARGETS;
  else process.env.DISPATCH_ESCALATION_TARGETS = originalEnv;
  resetLaneConfig();
});

describe("parseEscalationTargets (#1917)", () => {
  it("returns an empty list when the configuration is unset or empty", () => {
    expect(parseEscalationTargets(undefined)).toEqual([]);
    expect(parseEscalationTargets("")).toEqual([]);
    expect(parseEscalationTargets("   ")).toEqual([]);
  });

  it("returns an empty list for malformed JSON, and says so", () => {
    expect(parseEscalationTargets("{not json")).toEqual([]);
    expect(console.error).toHaveBeenCalledTimes(1);
  });

  it("returns an empty list for a non-array configuration, and says so", () => {
    expect(parseEscalationTargets('{"target":"t","lane":"frontier","identity":"beta"}')).toEqual([]);
    expect(console.error).toHaveBeenCalledTimes(1);
  });

  it("loads a well-formed entry", () => {
    const targets = parseEscalationTargets(
      JSON.stringify([{ target: "design-review-lane", lane: "frontier", identity: "beta" }]),
    );

    expect(targets).toEqual([
      { target: "design-review-lane", lane: "frontier", identity: "beta" },
    ]);
    expect(console.error).not.toHaveBeenCalled();
  });

  it("drops an invalid entry and keeps the valid ones", () => {
    const targets = parseEscalationTargets(
      JSON.stringify([
        { target: "good", lane: "frontier", identity: "beta" },
        { lane: "frontier", identity: "beta" },
        { target: "padded ", lane: "frontier", identity: "beta" },
        { target: "no-lane", identity: "beta" },
        { target: "no-identity", lane: "frontier" },
        "not-an-object",
      ]),
    );

    expect(targets).toEqual([{ target: "good", lane: "frontier", identity: "beta" }]);
    expect(console.error).toHaveBeenCalled();
  });

  it("keeps the FIRST entry of a duplicated target and drops the later one", () => {
    const targets = parseEscalationTargets(
      JSON.stringify([
        { target: "dup", lane: "frontier", identity: "beta" },
        { target: "dup", lane: "local", identity: "gamma" },
      ]),
    );

    expect(targets).toEqual([{ target: "dup", lane: "frontier", identity: "beta" }]);
    expect(console.error).toHaveBeenCalled();
  });

  it("caps the configured list and drops the extra entries", () => {
    const entries = Array.from({ length: MAX_ESCALATION_TARGETS + 5 }, (_, i) => ({
      target: `t${i}`,
      lane: "frontier",
      identity: "beta",
    }));

    const targets = parseEscalationTargets(JSON.stringify(entries));

    expect(targets).toHaveLength(MAX_ESCALATION_TARGETS);
    expect(targets[0].target).toBe("t0");
    expect(console.error).toHaveBeenCalled();
  });

  it("trims the lane and the identity but never the target", () => {
    const targets = parseEscalationTargets(
      JSON.stringify([{ target: "t", lane: " frontier ", identity: " beta " }]),
    );

    expect(targets).toEqual([{ target: "t", lane: "frontier", identity: "beta" }]);
  });
});

describe("getEscalationTargets (#1917)", () => {
  it("reads the configuration from the environment on every call", () => {
    process.env.DISPATCH_ESCALATION_TARGETS = JSON.stringify([
      { target: "one", lane: "frontier", identity: "beta" },
    ]);
    expect(getEscalationTargets()).toHaveLength(1);

    process.env.DISPATCH_ESCALATION_TARGETS = JSON.stringify([
      { target: "one", lane: "frontier", identity: "beta" },
      { target: "two", lane: "local", identity: "gamma" },
    ]);
    expect(getEscalationTargets()).toHaveLength(2);
  });
});

describe("resolveEscalationTarget (#1917)", () => {
  beforeEach(() => {
    process.env.DISPATCH_ESCALATION_TARGETS = JSON.stringify([
      { target: "design-review-lane", lane: "frontier", identity: "beta" },
      { target: "holding-lane", lane: "holding", identity: "gamma" },
      { target: "unknown-lane", lane: "nowhere", identity: "delta" },
    ]);
  });

  it("resolves an exact, case-sensitive match", () => {
    expect(resolveEscalationTarget("design-review-lane")).toEqual({
      target: "design-review-lane",
      lane: "frontier",
      identity: "beta",
    });
  });

  it("does not resolve a name that differs in case", () => {
    expect(resolveEscalationTarget("Design-Review-Lane")).toBeNull();
  });

  it("returns null for an unconfigured target", () => {
    expect(resolveEscalationTarget("no-such-target")).toBeNull();
  });

  it("returns null when the target's lane is not configured", () => {
    expect(resolveEscalationTarget("unknown-lane")).toBeNull();
  });

  it("returns null when the target's lane is not claimable", () => {
    expect(resolveEscalationTarget("holding-lane")).toBeNull();
  });

  it("returns null when nothing is configured at all (fail closed)", () => {
    delete process.env.DISPATCH_ESCALATION_TARGETS;
    expect(resolveEscalationTarget("design-review-lane")).toBeNull();
  });
});
