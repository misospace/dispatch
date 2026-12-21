import { describe, expect, it } from "vitest";
import {
  ESCALATION_OUTCOME_CAPABILITY,
  ESCALATION_OUTCOME_CAPABILITY_VERSION,
  MAX_ESCALATION_ALTERNATIVE_LENGTH,
  MAX_ESCALATION_ALTERNATIVES,
  MAX_ESCALATION_DECISION_LENGTH,
  MAX_ESCALATION_EVIDENCE_LENGTH,
  MAX_ESCALATION_TARGET_LENGTH,
  MAX_ESCALATION_WORK_COMPLETED_LENGTH,
  parseEscalationBrief,
} from "./escalation-outcome";

describe("the escalation-outcome capability (#1917)", () => {
  it("pins the capability name and version byte-for-byte", () => {
    expect(ESCALATION_OUTCOME_CAPABILITY).toBe("escalation-outcome");
    expect(ESCALATION_OUTCOME_CAPABILITY_VERSION).toBe(1);
  });
});

describe("parseEscalationBrief (#1917)", () => {
  it("accepts a complete brief and trims the decision and the alternatives", () => {
    const parsed = parseEscalationBrief({
      target: "design-review-lane",
      decisionNeeded: "  Which schema owns the retry budget?  ",
      alternativesConsidered: ["  Retry per call ", " Retry per batch "],
      evidence: "the two traces",
      workCompleted: "the reproducer",
    });

    expect(parsed).toEqual({
      ok: true,
      brief: {
        target: "design-review-lane",
        decisionNeeded: "Which schema owns the retry budget?",
        alternativesConsidered: ["Retry per call", "Retry per batch"],
        evidence: "the two traces",
        workCompleted: "the reproducer",
      },
    });
  });

  it("defaults the alternatives to an empty list and omits absent optional text", () => {
    const parsed = parseEscalationBrief({ target: "t", decisionNeeded: "d" });

    expect(parsed).toEqual({
      ok: true,
      brief: { target: "t", decisionNeeded: "d", alternativesConsidered: [] },
    });
  });

  it("treats an empty optional string as absent", () => {
    const parsed = parseEscalationBrief({
      target: "t",
      decisionNeeded: "d",
      evidence: "",
      workCompleted: "",
    });

    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.brief.evidence).toBeUndefined();
    expect(parsed.brief.workCompleted).toBeUndefined();
  });

  it("ignores unknown keys so a newer peer stays compatible", () => {
    const parsed = parseEscalationBrief({
      target: "t",
      decisionNeeded: "d",
      somethingNew: { nested: true },
    });

    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.brief).toEqual({ target: "t", decisionNeeded: "d", alternativesConsidered: [] });
  });

  it("rejects a non-object brief", () => {
    for (const raw of [null, undefined, "brief", 42, true]) {
      const parsed = parseEscalationBrief(raw);
      expect(parsed).toEqual({ ok: false, reason: "escalation must be an object" });
    }
  });

  it("rejects an array brief", () => {
    const parsed = parseEscalationBrief([{ target: "t", decisionNeeded: "d" }]);

    expect(parsed).toEqual({ ok: false, reason: "escalation must be an object" });
  });

  it("rejects a missing target", () => {
    expect(parseEscalationBrief({ decisionNeeded: "d" })).toEqual({
      ok: false,
      reason: "escalation.target must be a string",
    });
  });

  it("rejects a blank target", () => {
    expect(parseEscalationBrief({ target: "   ", decisionNeeded: "d" })).toEqual({
      ok: false,
      reason: "escalation.target must be a non-empty string",
    });
  });

  it("rejects a padded target instead of silently routing it elsewhere", () => {
    expect(parseEscalationBrief({ target: " design-review-lane ", decisionNeeded: "d" })).toEqual({
      ok: false,
      reason: "escalation.target must not have surrounding whitespace",
    });
  });

  it("rejects an over-long target", () => {
    const parsed = parseEscalationBrief({
      target: "t".repeat(MAX_ESCALATION_TARGET_LENGTH + 1),
      decisionNeeded: "d",
    });

    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.reason).toContain(`${MAX_ESCALATION_TARGET_LENGTH}`);
  });

  it("accepts a target at the length bound", () => {
    const parsed = parseEscalationBrief({
      target: "t".repeat(MAX_ESCALATION_TARGET_LENGTH),
      decisionNeeded: "d",
    });

    expect(parsed.ok).toBe(true);
  });

  it("rejects a missing decision", () => {
    expect(parseEscalationBrief({ target: "t" })).toEqual({
      ok: false,
      reason: "escalation.decisionNeeded must be a string",
    });
  });

  it("rejects a blank decision", () => {
    expect(parseEscalationBrief({ target: "t", decisionNeeded: "   " })).toEqual({
      ok: false,
      reason: "escalation.decisionNeeded must be a non-empty string",
    });
  });

  it("rejects an over-long decision", () => {
    const parsed = parseEscalationBrief({
      target: "t",
      decisionNeeded: "d".repeat(MAX_ESCALATION_DECISION_LENGTH + 1),
    });

    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.reason).toContain(`${MAX_ESCALATION_DECISION_LENGTH}`);
  });

  it("rejects alternatives that are not an array", () => {
    expect(parseEscalationBrief({ target: "t", decisionNeeded: "d", alternativesConsidered: "a" })).toEqual({
      ok: false,
      reason: "escalation.alternativesConsidered must be an array",
    });
  });

  it("rejects too many alternatives", () => {
    const parsed = parseEscalationBrief({
      target: "t",
      decisionNeeded: "d",
      alternativesConsidered: Array.from({ length: MAX_ESCALATION_ALTERNATIVES + 1 }, (_, i) => `a${i}`),
    });

    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.reason).toContain(`${MAX_ESCALATION_ALTERNATIVES}`);
  });

  it("rejects a non-string alternative", () => {
    expect(
      parseEscalationBrief({ target: "t", decisionNeeded: "d", alternativesConsidered: ["ok", 7] }),
    ).toEqual({
      ok: false,
      reason: "escalation.alternativesConsidered[1] must be a string",
    });
  });

  it("rejects a blank alternative", () => {
    expect(
      parseEscalationBrief({ target: "t", decisionNeeded: "d", alternativesConsidered: ["  "] }),
    ).toEqual({
      ok: false,
      reason: "escalation.alternativesConsidered[0] must be a non-empty string",
    });
  });

  it("rejects an over-long alternative", () => {
    const parsed = parseEscalationBrief({
      target: "t",
      decisionNeeded: "d",
      alternativesConsidered: ["a".repeat(MAX_ESCALATION_ALTERNATIVE_LENGTH + 1)],
    });

    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.reason).toContain(`${MAX_ESCALATION_ALTERNATIVE_LENGTH}`);
  });

  it("rejects over-long evidence", () => {
    const parsed = parseEscalationBrief({
      target: "t",
      decisionNeeded: "d",
      evidence: "e".repeat(MAX_ESCALATION_EVIDENCE_LENGTH + 1),
    });

    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.reason).toContain(`${MAX_ESCALATION_EVIDENCE_LENGTH}`);
  });

  it("rejects over-long completed work", () => {
    const parsed = parseEscalationBrief({
      target: "t",
      decisionNeeded: "d",
      workCompleted: "w".repeat(MAX_ESCALATION_WORK_COMPLETED_LENGTH + 1),
    });

    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.reason).toContain(`${MAX_ESCALATION_WORK_COMPLETED_LENGTH}`);
  });

  it("rejects a non-string optional text field", () => {
    expect(parseEscalationBrief({ target: "t", decisionNeeded: "d", evidence: 5 })).toEqual({
      ok: false,
      reason: "escalation.evidence must be a string",
    });
    expect(parseEscalationBrief({ target: "t", decisionNeeded: "d", workCompleted: 5 })).toEqual({
      ok: false,
      reason: "escalation.workCompleted must be a string",
    });
  });
});
