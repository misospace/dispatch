import { describe, expect, it } from "vitest";
import {
  BYTES_PER_TOKEN,
  EXPLORE_CONTEXT_SHARE,
  MAX_FINDINGS_BYTES,
  PLAN_CONTEXT_SHARE,
  PLAN_FINDINGS_SHARE,
  resolveStageWindow,
  stageWindowOverflowBytes,
  stageWindowOverflowError,
} from "./stage-window";

function planWindow(tokens: number | null, legacyContextBytes = 8192) {
  return resolveStageWindow({
    tokens,
    declaredBy: tokens === null ? null : "DISPATCH_GROOMER_MODEL_CONTEXT_TOKENS",
    legacyContextBytes,
    legacyFindingsBytes: MAX_FINDINGS_BYTES,
    contextShare: PLAN_CONTEXT_SHARE,
    findingsShare: PLAN_FINDINGS_SHARE,
  });
}

describe("resolveStageWindow", () => {
  it("leaves an undeclared window on the legacy budgets", () => {
    const window = planWindow(null);
    expect(window.source).toBe("undeclared");
    expect(window.tokens).toBeNull();
    expect(window.declaredBy).toBeNull();
    expect(window.windowBytes).toBe(0);
    expect(window.outputReserveBytes).toBe(0);
    expect(window.maxRequestBytes).toBe(Number.POSITIVE_INFINITY);
    expect(window.maxContextBytes).toBe(8192);
    expect(window.maxFindingsBytes).toBe(MAX_FINDINGS_BYTES);
  });

  it("leaves a stage without a findings block without a findings cap", () => {
    const window = resolveStageWindow({
      tokens: null,
      declaredBy: null,
      legacyContextBytes: 8192,
      contextShare: EXPLORE_CONTEXT_SHARE,
    });
    expect(window.maxFindingsBytes).toBeNull();
  });

  it("derives a declared window from its token count", () => {
    const window = planWindow(32_768);
    expect(window.source).toBe("declared");
    expect(window.declaredBy).toBe("DISPATCH_GROOMER_MODEL_CONTEXT_TOKENS");
    expect(window.tokens).toBe(32_768);
    expect(window.windowBytes).toBe(Math.floor(32_768 * BYTES_PER_TOKEN));
    expect(window.maxContextBytes).toBe(Math.min(8192, Math.floor(window.windowBytes * PLAN_CONTEXT_SHARE)));
    expect(window.maxFindingsBytes).toBe(
      Math.min(MAX_FINDINGS_BYTES, Math.floor(window.windowBytes * PLAN_FINDINGS_SHARE)),
    );
    expect(window.maxRequestBytes).toBe(window.windowBytes - window.outputReserveBytes);
  });

  it("never lets the legacy budgets grow past the window", () => {
    const window = resolveStageWindow({
      tokens: 131_072,
      declaredBy: "DISPATCH_GROOMER_MODEL_CONTEXT_TOKENS",
      legacyContextBytes: 1_000_000,
      legacyFindingsBytes: 1_000_000,
      contextShare: PLAN_CONTEXT_SHARE,
      findingsShare: PLAN_FINDINGS_SHARE,
    });
    expect(window.maxContextBytes).toBe(Math.floor(window.windowBytes * PLAN_CONTEXT_SHARE));
    expect(window.maxFindingsBytes).toBe(Math.floor(window.windowBytes * PLAN_FINDINGS_SHARE));
  });

  it("keeps the legacy budget when it is already the smaller one", () => {
    const window = resolveStageWindow({
      tokens: 131_072,
      declaredBy: "DISPATCH_GROOMER_MODEL_CONTEXT_TOKENS",
      legacyContextBytes: 1024,
      legacyFindingsBytes: MAX_FINDINGS_BYTES,
      contextShare: PLAN_CONTEXT_SHARE,
      findingsShare: PLAN_FINDINGS_SHARE,
    });
    expect(window.maxContextBytes).toBe(1024);
    expect(window.maxFindingsBytes).toBe(MAX_FINDINGS_BYTES);
  });

  it("reserves a quarter of the window for the model's own output", () => {
    const window = planWindow(32_768);
    expect(window.outputReserveBytes).toBe(Math.floor(window.windowBytes * 0.25));
  });

  it("never reserves less than 4 KiB", () => {
    const window = planWindow(4096);
    expect(window.windowBytes).toBe(14_336);
    expect(window.outputReserveBytes).toBe(4096);
  });

  it("never reserves more than half of a small window", () => {
    const window = planWindow(1024);
    expect(window.windowBytes).toBe(3584);
    expect(window.outputReserveBytes).toBe(Math.floor(window.windowBytes / 2));
    expect(window.maxRequestBytes).toBeGreaterThan(0);
  });

  it("never reserves more than 64 KiB", () => {
    const window = planWindow(262_144);
    expect(window.outputReserveBytes).toBe(65_536);
  });
});

describe("stage window overflow", () => {
  it("reports the shortfall in bytes", () => {
    const window = planWindow(32_768);
    expect(stageWindowOverflowBytes(window, window.maxRequestBytes)).toBeLessThanOrEqual(0);
    expect(stageWindowOverflowBytes(window, window.maxRequestBytes + 1)).toBe(1);
    expect(stageWindowOverflowBytes(window, window.windowBytes)).toBe(window.outputReserveBytes);
  });

  it("names the window, the bytes and the fix", () => {
    const window = planWindow(32_768);
    const error = stageWindowOverflowError(window, window.windowBytes);
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toContain("DISPATCH_GROOMER_MODEL_CONTEXT_TOKENS");
    expect(error.message).toContain(String(window.windowBytes));
    expect(error.message).toContain(String(window.outputReserveBytes));
    expect(error.message).toContain("DISPATCH_GROOMER_MAX_CONTEXT_BYTES");
    expect(error.message).toContain("raise the declared window");
  });
});
