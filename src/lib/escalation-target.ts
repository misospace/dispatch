import { isClaimableLane } from "@/lib/lane-config";

/**
 * #1917: the operator-configured escalation targets.
 *
 * An `escalated` report names a target; the operator decides what that target
 * MEANS — which lane the item lands on and which identity takes it. Dispatch
 * never invents a target: an unconfigured name is refused (fail closed), so a
 * typo cannot route an escalation to the wrong identity.
 *
 * The configuration is a JSON array in `DISPATCH_ESCALATION_TARGETS`:
 *
 *   [ { "target": "design-review-lane", "lane": "frontier", "identity": "escalation-agent" } ]
 */

/** One configured escalation target. */
export interface EscalationTargetConfig {
  /** The name a worker reports as `escalation.target` (exact match). */
  target: string;
  /** The lane the transferred item lands on. */
  lane: string;
  /** The agent identity that takes the item over. */
  identity: string;
}

/** The bound on the configured target list; extra entries are dropped. */
export const MAX_ESCALATION_TARGETS = 32;

/** The bound on a target name (mirrors the brief's target bound). */
export const MAX_ESCALATION_TARGET_NAME_LENGTH = 253;

/**
 * Parse the operator's escalation-target configuration.
 *
 * A malformed configuration never blocks an escalation outright: each entry is
 * validated INDEPENDENTLY, so one bad entry does not disable the others. The
 * ambiguous case fails closed — a duplicated target keeps the FIRST entry and
 * drops the later one, because two answers to one name cannot both be right.
 */
export function parseEscalationTargets(raw: string | undefined): EscalationTargetConfig[] {
  if (raw === undefined || raw.trim() === "") return [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    console.error("[escalation-target] DISPATCH_ESCALATION_TARGETS is not valid JSON; no escalation target is configured");
    return [];
  }
  if (!Array.isArray(parsed)) {
    console.error("[escalation-target] DISPATCH_ESCALATION_TARGETS must be a JSON array; no escalation target is configured");
    return [];
  }

  const targets: EscalationTargetConfig[] = [];
  const seen = new Set<string>();
  const entries = parsed.slice(0, MAX_ESCALATION_TARGETS);
  if (parsed.length > MAX_ESCALATION_TARGETS) {
    console.error(
      `[escalation-target] DISPATCH_ESCALATION_TARGETS holds ${parsed.length} entries; only the first ${MAX_ESCALATION_TARGETS} are loaded`,
    );
  }

  for (const entry of entries) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      console.error("[escalation-target] dropping an escalation target that is not an object");
      continue;
    }
    const candidate = entry as Record<string, unknown>;

    const rawTarget = candidate.target;
    if (typeof rawTarget !== "string" || rawTarget.trim().length === 0) {
      console.error("[escalation-target] dropping an escalation target without a non-empty target");
      continue;
    }
    if (rawTarget !== rawTarget.trim()) {
      console.error(`[escalation-target] dropping the escalation target "${rawTarget}": the target must not have surrounding whitespace`);
      continue;
    }
    if (rawTarget.length > MAX_ESCALATION_TARGET_NAME_LENGTH) {
      console.error(`[escalation-target] dropping the escalation target "${rawTarget}": the target exceeds the maximum length`);
      continue;
    }
    if (seen.has(rawTarget)) {
      console.error(`[escalation-target] dropping the duplicate escalation target "${rawTarget}"; the first entry wins`);
      continue;
    }

    const rawLane = candidate.lane;
    if (typeof rawLane !== "string" || rawLane.trim().length === 0) {
      console.error(`[escalation-target] dropping the escalation target "${rawTarget}": the lane must be a non-empty string`);
      continue;
    }
    const lane = rawLane.trim();

    const rawIdentity = candidate.identity;
    if (typeof rawIdentity !== "string" || rawIdentity.trim().length === 0) {
      console.error(`[escalation-target] dropping the escalation target "${rawTarget}": the identity must be a non-empty string`);
      continue;
    }
    const identity = rawIdentity.trim();

    seen.add(rawTarget);
    targets.push({ target: rawTarget, lane, identity });
  }

  return targets;
}

/**
 * The configured escalation targets. The environment is read on every call so
 * an operator (or a test) can change it without a restart.
 */
export function getEscalationTargets(): EscalationTargetConfig[] {
  return parseEscalationTargets(process.env.DISPATCH_ESCALATION_TARGETS);
}

/**
 * Resolve one reported target name to its configuration.
 *
 * The match is exact and case-sensitive, and the target's lane MUST be a
 * configured CLAIMABLE lane: an escalation lane nobody can pick up from would
 * strand the item, so the target is refused instead.
 */
export function resolveEscalationTarget(target: string): EscalationTargetConfig | null {
  const match = getEscalationTargets().find((candidate) => candidate.target === target);
  if (!match) return null;
  if (!isClaimableLane(match.lane)) return null;
  return match;
}

/**
 * Whether THIS deployment can honor any escalated report at all.
 *
 * The escalation-outcome capability grant is a promise about the report
 * endpoint: a peer that is granted it sends `escalated` instead of its own
 * blocked fallback. Withholding the grant when no configured target resolves
 * (none configured, or every configured lane is non-claimable) keeps that
 * promise honest — otherwise the peer gives up its fallback and every report
 * is then refused here. Same resolution rule as `resolveEscalationTarget`, so
 * the grant and the endpoint can never disagree.
 */
export function hasUsableEscalationTarget(): boolean {
  return getEscalationTargets().some((candidate) => isClaimableLane(candidate.lane));
}
