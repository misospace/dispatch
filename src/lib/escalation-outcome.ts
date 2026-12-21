/**
 * #1917: the `escalated` task-report outcome and its bounded brief.
 *
 * A worker that hits an unresolved design question does NOT fail and does NOT
 * park the issue for a human: it hands the item to a designated escalation
 * identity, on a designated lane, carrying the question. The brief is the
 * payload of that hand-off, so it is bounded and validated fail-closed here —
 * the same shape Courier validates on its side, so a report that Courier
 * accepts is a report Dispatch can route.
 *
 * The brief travels on the report itself (`escalation` block) and, once the
 * transfer lands, on the issue's `escalated` lifecycle event (the durable
 * record) and on the implement task the escalation identity picks up.
 */

/**
 * The client-side execution capability a peer negotiates to take part in the
 * escalated-outcome contract. It is declared on a poll, never inferred: a
 * worker that never declared it keeps today's behavior.
 */
export const ESCALATION_OUTCOME_CAPABILITY = "escalation-outcome";

/** The supported version of the `escalation-outcome` capability. */
export const ESCALATION_OUTCOME_CAPABILITY_VERSION = 1;

/** The escalation target is a short token; the bound mirrors Courier's own. */
export const MAX_ESCALATION_TARGET_LENGTH = 253;

/** The decision the escalation identity has to make, bounded. */
export const MAX_ESCALATION_DECISION_LENGTH = 8192;

/** How many alternatives the brief may carry. */
export const MAX_ESCALATION_ALTERNATIVES = 8;

/** One alternative, bounded. */
export const MAX_ESCALATION_ALTERNATIVE_LENGTH = 2048;

/** The evidence backing the question, bounded. */
export const MAX_ESCALATION_EVIDENCE_LENGTH = 4096;

/** What the worker completed before it stopped, bounded. */
export const MAX_ESCALATION_WORK_COMPLETED_LENGTH = 4096;

/**
 * The bounded question a worker hands to the escalation identity.
 *
 * `target` names the operator-configured escalation target (exact match, no
 * surrounding whitespace). `decisionNeeded` is the question itself.
 * `alternativesConsidered` is what the worker already weighed, so the
 * escalation identity does not redo the exploration.
 */
export interface EscalationBrief {
  target: string;
  decisionNeeded: string;
  alternativesConsidered: string[];
  evidence?: string;
  workCompleted?: string;
}

/**
 * Parse and bound an `escalation` block.
 *
 * Every violation fails closed with a reason: a malformed brief is a 400, not
 * a silently-truncated hand-off. Unknown keys are ignored so a newer peer can
 * add fields without breaking an older Dispatch.
 */
export function parseEscalationBrief(
  raw: unknown,
): { ok: true; brief: EscalationBrief } | { ok: false; reason: string } {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, reason: "escalation must be an object" };
  }
  const entry = raw as Record<string, unknown>;

  const rawTarget = entry.target;
  if (typeof rawTarget !== "string") {
    return { ok: false, reason: "escalation.target must be a string" };
  }
  if (rawTarget.trim().length === 0) {
    return { ok: false, reason: "escalation.target must be a non-empty string" };
  }
  // A padded target is rejected, never trimmed: Courier refuses one, and
  // trimming here would route the escalation somewhere the peer never named.
  if (rawTarget !== rawTarget.trim()) {
    return { ok: false, reason: "escalation.target must not have surrounding whitespace" };
  }
  if (rawTarget.length > MAX_ESCALATION_TARGET_LENGTH) {
    return {
      ok: false,
      reason: `escalation.target exceeds the maximum length (${MAX_ESCALATION_TARGET_LENGTH} characters)`,
    };
  }

  const rawDecision = entry.decisionNeeded;
  if (typeof rawDecision !== "string") {
    return { ok: false, reason: "escalation.decisionNeeded must be a string" };
  }
  if (rawDecision.length > MAX_ESCALATION_DECISION_LENGTH) {
    return {
      ok: false,
      reason: `escalation.decisionNeeded exceeds the maximum length (${MAX_ESCALATION_DECISION_LENGTH} characters)`,
    };
  }
  const decisionNeeded = rawDecision.trim();
  if (decisionNeeded.length === 0) {
    return { ok: false, reason: "escalation.decisionNeeded must be a non-empty string" };
  }

  const alternativesConsidered: string[] = [];
  const rawAlternatives = entry.alternativesConsidered;
  if (rawAlternatives !== undefined && rawAlternatives !== null) {
    if (!Array.isArray(rawAlternatives)) {
      return { ok: false, reason: "escalation.alternativesConsidered must be an array" };
    }
    if (rawAlternatives.length > MAX_ESCALATION_ALTERNATIVES) {
      return {
        ok: false,
        reason: `escalation.alternativesConsidered exceeds the maximum count (${MAX_ESCALATION_ALTERNATIVES})`,
      };
    }
    for (let index = 0; index < rawAlternatives.length; index += 1) {
      const alternative = rawAlternatives[index];
      if (typeof alternative !== "string") {
        return {
          ok: false,
          reason: `escalation.alternativesConsidered[${index}] must be a string`,
        };
      }
      if (alternative.length > MAX_ESCALATION_ALTERNATIVE_LENGTH) {
        return {
          ok: false,
          reason: `escalation.alternativesConsidered[${index}] exceeds the maximum length (${MAX_ESCALATION_ALTERNATIVE_LENGTH} characters)`,
        };
      }
      const trimmed = alternative.trim();
      if (trimmed.length === 0) {
        return {
          ok: false,
          reason: `escalation.alternativesConsidered[${index}] must be a non-empty string`,
        };
      }
      alternativesConsidered.push(trimmed);
    }
  }

  const evidence = parseOptionalText(
    entry.evidence,
    "escalation.evidence",
    MAX_ESCALATION_EVIDENCE_LENGTH,
  );
  if (!evidence.ok) return evidence;
  const workCompleted = parseOptionalText(
    entry.workCompleted,
    "escalation.workCompleted",
    MAX_ESCALATION_WORK_COMPLETED_LENGTH,
  );
  if (!workCompleted.ok) return workCompleted;

  const brief: EscalationBrief = {
    target: rawTarget,
    decisionNeeded,
    alternativesConsidered,
  };
  if (evidence.value !== undefined) brief.evidence = evidence.value;
  if (workCompleted.value !== undefined) brief.workCompleted = workCompleted.value;
  return { ok: true, brief };
}

/**
 * One optional free-text field: a non-string is malformed, an empty string is
 * absent, and an over-long one is refused.
 */
function parseOptionalText(
  raw: unknown,
  field: string,
  maxLength: number,
): { ok: true; value: string | undefined } | { ok: false; reason: string } {
  if (raw === undefined || raw === null) return { ok: true, value: undefined };
  if (typeof raw !== "string") {
    return { ok: false, reason: `${field} must be a string` };
  }
  if (raw.length > maxLength) {
    return { ok: false, reason: `${field} exceeds the maximum length (${maxLength} characters)` };
  }
  if (raw === "") return { ok: true, value: undefined };
  return { ok: true, value: raw };
}
