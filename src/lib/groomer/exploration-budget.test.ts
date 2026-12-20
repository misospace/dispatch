import { describe, expect, it } from "vitest";
import {
  DEFAULT_CONTEXT_MODE,
  deriveFromContextTokens,
  resolveExplorationBudget,
} from "./exploration-budget";

describe("resolveExplorationBudget", () => {
  it("defaults to medium when nothing is set", () => {
    const b = resolveExplorationBudget({});
    expect(b.source).toBe(DEFAULT_CONTEXT_MODE);
    expect(b.maxTotalBytes).toBe(24_576);
    expect(b.maxFileBytes).toBe(8_192);
    expect(b.timeoutMs).toBe(150_000);
  });

  it("honours each named mode", () => {
    expect(resolveExplorationBudget({ DISPATCH_GROOMER_CONTEXT_MODE: "small" })).toMatchObject({
      source: "small",
      maxTotalBytes: 8_192,
    });
    expect(resolveExplorationBudget({ DISPATCH_GROOMER_CONTEXT_MODE: "large" })).toMatchObject({
      source: "large",
      maxTotalBytes: 98_304,
    });
  });

  it("grows monotonically across the modes", () => {
    const s = resolveExplorationBudget({ DISPATCH_GROOMER_CONTEXT_MODE: "small" });
    const m = resolveExplorationBudget({ DISPATCH_GROOMER_CONTEXT_MODE: "medium" });
    const l = resolveExplorationBudget({ DISPATCH_GROOMER_CONTEXT_MODE: "large" });
    expect(s.maxTotalBytes).toBeLessThan(m.maxTotalBytes);
    expect(m.maxTotalBytes).toBeLessThan(l.maxTotalBytes);
    expect(s.maxFileBytes).toBeLessThan(m.maxFileBytes);
    expect(m.maxFileBytes).toBeLessThan(l.maxFileBytes);
    expect(s.timeoutMs).toBeLessThanOrEqual(m.timeoutMs);
    expect(m.timeoutMs).toBeLessThanOrEqual(l.timeoutMs);
  });

  it("falls back to the default mode on an unrecognised value", () => {
    expect(resolveExplorationBudget({ DISPATCH_GROOMER_CONTEXT_MODE: "enormous" }).source).toBe(
      DEFAULT_CONTEXT_MODE,
    );
  });

  it("derives from the model's context window when given one, ignoring the mode", () => {
    const b = resolveExplorationBudget({
      DISPATCH_GROOMER_CONTEXT_MODE: "small",
      DISPATCH_GROOMER_MODEL_CONTEXT_TOKENS: "131072",
    });
    expect(b.source).toBe("derived");
    // The derived source ignores the named mode and scales with the window.
    expect(b.maxTotalBytes).toBe(Math.floor(131_072 * 0.35 * 3.5));
    expect(b.maxTotalBytes).toBeGreaterThan(98_304);
  });

  it("derives a small budget for a small window", () => {
    const b = resolveExplorationBudget({ DISPATCH_GROOMER_MODEL_CONTEXT_TOKENS: "8192" });
    expect(b.source).toBe("derived");
    expect(b.maxTotalBytes).toBeLessThan(24_576);
    expect(b.maxTotalBytes).toBeGreaterThanOrEqual(4_096);
  });

  it("lets an explicit byte override win over a derived budget", () => {
    const b = resolveExplorationBudget({
      DISPATCH_GROOMER_MODEL_CONTEXT_TOKENS: "262144",
      DISPATCH_GROOMER_EXPLORE_MAX_BYTES: "40960",
    });
    expect(b.source).toBe("env");
    expect(b.maxTotalBytes).toBe(40_960);
    expect(b.maxTotalBytes).toBeLessThan(Math.floor(262_144 * 0.35 * 3.5));
  });

  it("never lets a single file exceed the whole budget", () => {
    const b = resolveExplorationBudget({
      DISPATCH_GROOMER_EXPLORE_MAX_BYTES: "10000",
      DISPATCH_GROOMER_EXPLORE_MAX_FILE_BYTES: "999999",
    });
    expect(b.maxFileBytes).toBe(10_000);
  });

  it("lets individual env vars override a mode", () => {
    const b = resolveExplorationBudget({
      DISPATCH_GROOMER_CONTEXT_MODE: "small",
      DISPATCH_GROOMER_EXPLORE_MAX_BYTES: "50000",
      DISPATCH_GROOMER_EXPLORE_TIMEOUT_MS: "200000",
    });
    expect(b.source).toBe("env");
    expect(b.maxTotalBytes).toBe(50_000);
    expect(b.timeoutMs).toBe(200_000);
    // Unset override still comes from the mode.
    expect(b.maxFileBytes).toBe(4_096);
    expect(b.overrides).toEqual([
      { name: "DISPATCH_GROOMER_EXPLORE_MAX_BYTES", requested: 50_000, effective: 50_000 },
      { name: "DISPATCH_GROOMER_EXPLORE_TIMEOUT_MS", requested: 200_000, effective: 200_000 },
    ]);
  });

  it("caps an oversized exploration timeout at the AbortSignal.timeout maximum (#1914)", () => {
    const b = resolveExplorationBudget({
      DISPATCH_GROOMER_EXPLORE_TIMEOUT_MS: "2147483648",
    });
    expect(b.timeoutMs).toBe(2_147_483_647);
    expect(b.overrides).toEqual([
      {
        name: "DISPATCH_GROOMER_EXPLORE_TIMEOUT_MS",
        requested: 2_147_483_648,
        effective: 2_147_483_647,
      },
    ]);
  });

  it("ignores non-numeric and out-of-range overrides", () => {
    const b = resolveExplorationBudget({
      DISPATCH_GROOMER_EXPLORE_MAX_BYTES: "not-a-number",
      DISPATCH_GROOMER_MODEL_CONTEXT_TOKENS: "0",
    });
    expect(b.source).toBe(DEFAULT_CONTEXT_MODE);
    expect(b.maxTotalBytes).toBe(24_576);
  });

  describe("exploration-stage model window (#1789)", () => {
    it("derives from the exploration stage's own window and records the source", () => {
      const b = resolveExplorationBudget({
        DISPATCH_GROOMER_EXPLORE_MODEL_CONTEXT_TOKENS: "8192",
      });
      expect(b.source).toBe("explore-derived");
      expect(b.maxTotalBytes).toBe(Math.floor(8_192 * 0.35 * 3.5));
      expect(b.maxTotalBytes).toBeLessThan(24_576);
    });

    it("does not inherit the plan model's oversized cap for a smaller exploration window", () => {
      const b = resolveExplorationBudget({
        DISPATCH_GROOMER_MODEL_CONTEXT_TOKENS: "262144",
        DISPATCH_GROOMER_EXPLORE_MODEL_CONTEXT_TOKENS: "8192",
      });
      expect(b.source).toBe("explore-derived");
      expect(b.maxTotalBytes).toBe(Math.floor(8_192 * 0.35 * 3.5));
      expect(b.maxTotalBytes).toBeLessThan(Math.floor(262_144 * 0.35 * 3.5));
    });

    it("falls back to the legacy window and mode when the override is unset or empty", () => {
      expect(
        resolveExplorationBudget({
          DISPATCH_GROOMER_MODEL_CONTEXT_TOKENS: "131072",
          DISPATCH_GROOMER_EXPLORE_MODEL_CONTEXT_TOKENS: "",
        }).source,
      ).toBe("derived");
      expect(
        resolveExplorationBudget({
          DISPATCH_GROOMER_MODEL_CONTEXT_TOKENS: "131072",
          DISPATCH_GROOMER_EXPLORE_MODEL_CONTEXT_TOKENS: "   ",
        }).source,
      ).toBe("derived");
      expect(
        resolveExplorationBudget({ DISPATCH_GROOMER_CONTEXT_MODE: "small" })
          .source,
      ).toBe("small");
    });

    it("fails clearly on an explicitly set but malformed window", () => {
      for (const raw of ["not-a-number", "0", "-5", "12.5", "1e5", "8192 tokens"]) {
        expect(() =>
          resolveExplorationBudget({ DISPATCH_GROOMER_EXPLORE_MODEL_CONTEXT_TOKENS: raw }),
        ).toThrow(/DISPATCH_GROOMER_EXPLORE_MODEL_CONTEXT_TOKENS/);
      }
    });

    it("still lets the individual byte overrides win over the derived budget", () => {
      const b = resolveExplorationBudget({
        DISPATCH_GROOMER_EXPLORE_MODEL_CONTEXT_TOKENS: "262144",
        DISPATCH_GROOMER_EXPLORE_MAX_BYTES: "40960",
      });
      expect(b.source).toBe("env");
      expect(b.maxTotalBytes).toBe(40_960);
    });
  });

  describe("the exploration window is the ceiling of the tool output (#1789)", () => {
    it("rejects an explicit byte budget above the declared exploration window", () => {
      let message = "";
      try {
        resolveExplorationBudget({
          DISPATCH_GROOMER_EXPLORE_MODEL_CONTEXT_TOKENS: "8192",
          DISPATCH_GROOMER_EXPLORE_MAX_BYTES: "98304",
        });
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toMatch(/DISPATCH_GROOMER_EXPLORE_MAX_BYTES/);
      expect(message).toMatch(/DISPATCH_GROOMER_EXPLORE_MODEL_CONTEXT_TOKENS/);
      // Both byte values: the requested cap and the derived ceiling.
      expect(message).toContain("98304");
      expect(message).toContain(String(Math.floor(8_192 * 0.35 * 3.5)));
    });

    it("honours an explicit byte budget within the declared exploration window", () => {
      const b = resolveExplorationBudget({
        DISPATCH_GROOMER_EXPLORE_MODEL_CONTEXT_TOKENS: "131072",
        DISPATCH_GROOMER_EXPLORE_MAX_BYTES: "24576",
      });
      expect(b.maxTotalBytes).toBe(24_576);
      expect(b.source).toBe("env");
      expect(b.windowTokens).toBe(131_072);
    });

    it("keeps the legacy explicit cap when no exploration window is declared", () => {
      // Without a declared exploration window there is no ceiling to contradict:
      // the explicit cap still wins over the plan-model-derived budget.
      const b = resolveExplorationBudget({
        DISPATCH_GROOMER_MODEL_CONTEXT_TOKENS: "262144",
        DISPATCH_GROOMER_EXPLORE_MAX_BYTES: "98304",
      });
      expect(b.maxTotalBytes).toBe(98_304);
      expect(b.source).toBe("env");
      expect(b.windowTokens).toBeNull();
    });
  });

  describe("recorded budget provenance (#1847)", () => {
    it("records the derived source when only the per-file cap is overridden", () => {
      const b = resolveExplorationBudget({
        DISPATCH_GROOMER_MODEL_CONTEXT_TOKENS: "262144",
        DISPATCH_GROOMER_EXPLORE_MAX_FILE_BYTES: "4096",
      });
      // The total budget still came from the model's window.
      expect(b.source).toBe("derived");
      expect(b.maxTotalBytes).toBe(Math.floor(262_144 * 0.35 * 3.5));
      // The operator's override is still recorded.
      expect(b.overrides).toEqual([
        { name: "DISPATCH_GROOMER_EXPLORE_MAX_FILE_BYTES", requested: 4_096, effective: 4_096 },
      ]);
      expect(b.maxFileBytes).toBe(4_096);
    });

    it("records the derived source when only the timeout is overridden", () => {
      const b = resolveExplorationBudget({
        DISPATCH_GROOMER_EXPLORE_MODEL_CONTEXT_TOKENS: "8192",
        DISPATCH_GROOMER_EXPLORE_TIMEOUT_MS: "200000",
      });
      expect(b.source).toBe("explore-derived");
      expect(b.maxTotalBytes).toBe(Math.floor(8_192 * 0.35 * 3.5));
      expect(b.overrides).toEqual([
        { name: "DISPATCH_GROOMER_EXPLORE_TIMEOUT_MS", requested: 200_000, effective: 200_000 },
      ]);
      expect(b.timeoutMs).toBe(200_000);
    });

    it("records the named mode when only the per-file cap is overridden", () => {
      const b = resolveExplorationBudget({
        DISPATCH_GROOMER_CONTEXT_MODE: "small",
        DISPATCH_GROOMER_EXPLORE_MAX_FILE_BYTES: "2048",
      });
      expect(b.source).toBe("small");
      expect(b.maxTotalBytes).toBe(8_192);
      expect(b.overrides).toEqual([
        { name: "DISPATCH_GROOMER_EXPLORE_MAX_FILE_BYTES", requested: 2_048, effective: 2_048 },
      ]);
    });

    it("still records the operator override for the total byte budget", () => {
      const b = resolveExplorationBudget({
        DISPATCH_GROOMER_MODEL_CONTEXT_TOKENS: "262144",
        DISPATCH_GROOMER_EXPLORE_MAX_BYTES: "40960",
      });
      expect(b.source).toBe("env");
      expect(b.maxTotalBytes).toBe(40_960);
      expect(b.overrides).toEqual([
        { name: "DISPATCH_GROOMER_EXPLORE_MAX_BYTES", requested: 40_960, effective: 40_960 },
      ]);
    });

    it("names every applied override", () => {
      const b = resolveExplorationBudget({
        DISPATCH_GROOMER_EXPLORE_MAX_BYTES: "50000",
        DISPATCH_GROOMER_EXPLORE_MAX_FILE_BYTES: "4096",
        DISPATCH_GROOMER_EXPLORE_TIMEOUT_MS: "200000",
      });
      expect(b.source).toBe("env");
      expect(b.overrides).toEqual([
        { name: "DISPATCH_GROOMER_EXPLORE_MAX_BYTES", requested: 50_000, effective: 50_000 },
        { name: "DISPATCH_GROOMER_EXPLORE_MAX_FILE_BYTES", requested: 4_096, effective: 4_096 },
        { name: "DISPATCH_GROOMER_EXPLORE_TIMEOUT_MS", requested: 200_000, effective: 200_000 },
      ]);
    });

    it("records the clamped value when a per-file cap exceeds the total byte budget", () => {
      const b = resolveExplorationBudget({
        DISPATCH_GROOMER_EXPLORE_MAX_BYTES: "10000",
        DISPATCH_GROOMER_EXPLORE_MAX_FILE_BYTES: "999999",
      });
      // The loop ran under the total budget, not under the pin that was asked
      // for, so the record shows the clamped value.
      expect(b.maxFileBytes).toBe(10_000);
      expect(b.overrides).toEqual([
        { name: "DISPATCH_GROOMER_EXPLORE_MAX_BYTES", requested: 10_000, effective: 10_000 },
        { name: "DISPATCH_GROOMER_EXPLORE_MAX_FILE_BYTES", requested: 999_999, effective: 10_000 },
      ]);
    });

    it("records the clamped value when a per-file cap exceeds a derived total byte budget", () => {
      const b = resolveExplorationBudget({
        DISPATCH_GROOMER_CONTEXT_MODE: "small",
        DISPATCH_GROOMER_EXPLORE_MAX_FILE_BYTES: "999999",
      });
      expect(b.source).toBe("small");
      expect(b.maxTotalBytes).toBe(8_192);
      expect(b.maxFileBytes).toBe(8_192);
      expect(b.overrides).toEqual([
        { name: "DISPATCH_GROOMER_EXPLORE_MAX_FILE_BYTES", requested: 999_999, effective: 8_192 },
      ]);
    });

    it("records no override when the operator set nothing", () => {
      expect(resolveExplorationBudget({}).overrides).toEqual([]);
    });

    it("ignores an override value the operator could not have meant", () => {
      const b = resolveExplorationBudget({
        DISPATCH_GROOMER_EXPLORE_MAX_BYTES: "not-a-number",
        DISPATCH_GROOMER_EXPLORE_MAX_FILE_BYTES: "10",
      });
      expect(b.source).toBe(DEFAULT_CONTEXT_MODE);
      expect(b.overrides).toEqual([]);
    });
  });
});

describe("deriveFromContextTokens", () => {
  it("reserves most of the window for everything exploration does not own", () => {
    const d = deriveFromContextTokens(100_000);
    expect(d.maxTotalBytes).toBeLessThan(100_000 * 3.5 * 0.5);
  });

  it("never lets a derived allowance exceed the window it came from", () => {
    // A small window must fail safely: exploration can never be allowed more
    // bytes than the window holds, and never more than the share reserved for
    // it (dispatch#1558).
    for (const tokens of [1_024, 2_048, 4_096, 8_192, 131_072, 245_760]) {
      const d = deriveFromContextTokens(tokens);
      expect(d.maxTotalBytes).toBeLessThanOrEqual(Math.floor(tokens * 3.5));
      expect(d.maxTotalBytes).toBeLessThanOrEqual(Math.floor(tokens * 0.35 * 3.5));
      expect(d.maxFileBytes).toBeLessThanOrEqual(d.maxTotalBytes);
    }
  });

  it("gives a tiny window a smaller allowance instead of a floor above its capacity", () => {
    const d = deriveFromContextTokens(1_024);
    expect(d.maxTotalBytes).toBe(Math.floor(1_024 * 0.35 * 3.5));
    expect(d.maxTotalBytes).toBeLessThan(4_096);
    expect(d.maxFileBytes).toBeLessThanOrEqual(d.maxTotalBytes);
  });

  it("scales derived budgets across small, 131k and 245k windows", () => {
    const small = deriveFromContextTokens(8_192);
    const mid = deriveFromContextTokens(131_072);
    const large = deriveFromContextTokens(245_760);
    expect(small.maxTotalBytes).toBe(Math.floor(8_192 * 0.35 * 3.5));
    expect(mid.maxTotalBytes).toBe(Math.floor(131_072 * 0.35 * 3.5));
    expect(large.maxTotalBytes).toBe(Math.floor(245_760 * 0.35 * 3.5));
    expect(small.maxTotalBytes).toBeLessThan(mid.maxTotalBytes);
    expect(mid.maxTotalBytes).toBeLessThan(large.maxTotalBytes);
    // Neither window is pinned to the legacy 96 KiB `large` preset cap.
    expect(mid.maxTotalBytes).toBeGreaterThan(98_304);
    expect(large.maxTotalBytes).toBeGreaterThan(98_304);
  });

  it("lets exploration exceed the legacy 96 KiB cap when the window permits it", () => {
    const d = deriveFromContextTokens(245_760);
    expect(d.maxTotalBytes).toBeGreaterThan(98_304);
    expect(d.maxFileBytes).toBeGreaterThan(24_576);
    expect(d.maxFileBytes).toBe(Math.floor(d.maxTotalBytes / 4));
    // Still bounded: a whole quarter of the budget per file, never more.
    expect(d.maxFileBytes).toBeLessThan(d.maxTotalBytes);
  });

  it("keeps the derived timeout a bounded runaway limit", () => {
    const d = deriveFromContextTokens(245_760);
    expect(d.timeoutMs).toBe(300_000);
    expect(deriveFromContextTokens(8_192).timeoutMs).toBeLessThanOrEqual(300_000);
  });

  it("keeps per-file at a quarter of the budget", () => {
    const d = deriveFromContextTokens(131_072);
    expect(d.maxFileBytes).toBe(Math.floor(d.maxTotalBytes / 4));
  });
});
