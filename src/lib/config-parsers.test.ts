import { describe, expect, it } from "vitest";

import { hasControlChars, parseBoundedTimeoutMs, TIMEOUT_MAX_MS } from "./config-parsers";

// Single source of truth for the single-line wire-field rule enforced by
// `parseContributionInput` (server) and mirrored by the #1539 operator form.
describe("hasControlChars", () => {
  it("accepts ordinary printable text, spaces, and non-ASCII words", () => {
    expect(hasControlChars("contribution")).toBe(false);
    expect(hasControlChars("team alpha/rebase — v2 ✓")).toBe(false);
  });

  it("rejects C0 controls and DEL anywhere in the string", () => {
    expect(hasControlChars("contrib\tution")).toBe(true);
    expect(hasControlChars("contrib\nution")).toBe(true);
    expect(hasControlChars("contrib\rution")).toBe(true);
    expect(hasControlChars("contrib\u0000ution")).toBe(true);
    expect(hasControlChars("contrib\u007fution")).toBe(true);
    expect(hasControlChars("\nleading")).toBe(true);
  });

  it("accepts the empty string", () => {
    expect(hasControlChars("")).toBe(false);
  });
});

describe("parseBoundedTimeoutMs", () => {
  it("returns null for absent, malformed, or non-positive values", () => {
    expect(parseBoundedTimeoutMs(Number.NaN)).toBeNull();
    expect(parseBoundedTimeoutMs(Number.POSITIVE_INFINITY)).toBeNull();
    expect(parseBoundedTimeoutMs(Number.NEGATIVE_INFINITY)).toBeNull();
    expect(parseBoundedTimeoutMs(0)).toBeNull();
    expect(parseBoundedTimeoutMs(-30_000)).toBeNull();
  });

  it("passes finite positive values through as integers", () => {
    expect(parseBoundedTimeoutMs(30_000)).toBe(30_000);
    expect(parseBoundedTimeoutMs(1500.9)).toBe(1500);
  });

  it("floors sub-floor values at 1s", () => {
    expect(parseBoundedTimeoutMs(500)).toBe(1_000);
    expect(parseBoundedTimeoutMs(1_000)).toBe(1_000);
  });

  it("caps values at the AbortSignal.timeout maximum", () => {
    expect(parseBoundedTimeoutMs(3_000_000_000)).toBe(TIMEOUT_MAX_MS);
    expect(parseBoundedTimeoutMs(TIMEOUT_MAX_MS)).toBe(TIMEOUT_MAX_MS);
    expect(TIMEOUT_MAX_MS).toBe(2_147_483_647);
  });
});
