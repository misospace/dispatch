/**
 * Lane availability and routing decisions (#1955).
 *
 * Consumer signals are the ONLY availability evidence this module reads: no
 * heartbeat, no AgentRun, no liveness probe. A lane is served when a consumer
 * says it is available; a lane whose telemetry is missing or stale is
 * "unknown", and unknown telemetry never authorizes a reassignment.
 *
 * The module is deliberately pure apart from two bounded loaders
 * ({@link loadLaneConsumerSignals} and {@link loadLiveWriterIssueIds}), which
 * fail closed: a missing table or an unreadable row yields "no evidence",
 * never a routing change.
 */

import {
  getBacklogLane,
  getConfiguredLanes,
  getLaneById,
  isValidLane,
  laneAcceptsConsumer,
  resolveLaneId,
  type LaneConfig,
  type LaneFallbackPolicy,
} from "./lane-config";
import { isAgentLabel } from "@/types";

// ─── Types ────────────────────────────────────────────────────────────────────

/** Availability state of a lane, as observed by the router. */
export type LaneAvailabilityState =
  | "available"
  | "disabled"
  | "unserved"
  | "temporarily_busy"
  | "unknown";

/** Availability a consumer reports for a lane. */
export type LaneSignalAvailability = "available" | "busy" | "unavailable";

/** The accepted consumer-reported availability values. */
export const LANE_SIGNAL_AVAILABILITIES: readonly LaneSignalAvailability[] = [
  "available",
  "busy",
  "unavailable",
];

/** A consumer's report for one lane. */
export interface LaneSignal {
  lane: string;
  agentName: string;
  availability: LaneSignalAvailability;
  reason?: string | null;
  retryAfter?: Date | null;
  observedAt: Date;
}

/** The evidence a state was derived from. */
export interface LaneAvailabilityEvidence {
  source: "config" | "consumer-signal";
  state?: string;
  agentName?: string;
  observedAt?: string;
  retryAfter?: string | null;
  detail?: string;
  stale?: boolean;
}

/** The derived availability of one configured lane. */
export interface LaneAvailability {
  lane: string;
  state: LaneAvailabilityState;
  reason: string;
  policy: LaneFallbackPolicy;
  fallbackLane: string | null;
  allowEscalationOnlyFallback: boolean;
  lastEvidence: LaneAvailabilityEvidence | null;
}

/** The routing decision for one issue. */
export interface LaneRoutingDecision {
  configuredLane: string | null;
  effectiveLane: string | null;
  state: LaneAvailabilityState;
  policy: LaneFallbackPolicy;
  reason: string;
  held: boolean;
  fallbackAuthorized: boolean;
  escalationOnlyFallbackAuthorized: boolean;
  affectedCount: number;
  lastEvidence: LaneAvailabilityEvidence | null;
}

/** The operator-facing summary of one configured lane. */
export interface LaneAvailabilitySummary {
  id: string;
  title: string;
  claimable: boolean;
  role?: "default" | "escalation";
  state: LaneAvailabilityState;
  policy: LaneFallbackPolicy;
  fallbackLane: string | null;
  effectiveDestination: string | null;
  allowEscalationOnlyFallback: boolean;
  reason: string;
  affectedCount: number;
  lastEvidence: LaneAvailabilityEvidence | null;
}

/** Everything a caller needs to render or act on lane routing. */
export interface LaneRoutingContext {
  decisions: Map<string, LaneRoutingDecision>;
  summaries: LaneAvailabilitySummary[];
  availability: Map<string, LaneAvailability>;
}

/** The issue shape the routing context needs. */
export interface LaneRoutingIssue {
  id: string;
  currentLane?: string | null;
  state?: string | null;
  /**
   * Issue labels, read for the `agent/*` claim: an assigned issue keeps its
   * assignment and is never held, rerouted or backlog-routed, because the
   * availability policies apply to unclaimed work only (#1955 review).
   * Optional — a caller without labels routes on liveness alone.
   */
  labels?: readonly string[];
}

// ─── Configuration ────────────────────────────────────────────────────────────

/** Default freshness window of a consumer signal (15 minutes). */
export const DEFAULT_LANE_SIGNAL_TTL_MS = 15 * 60_000;

const MIN_LANE_SIGNAL_TTL_MS = 60_000;
const MAX_LANE_SIGNAL_TTL_MS = 24 * 60 * 60_000;

/**
 * Freshness window of a consumer signal, read from
 * `DISPATCH_LANE_SIGNAL_TTL_MS`. An unset or malformed value falls back to
 * {@link DEFAULT_LANE_SIGNAL_TTL_MS}; a valid one is clamped to [1m, 24h].
 */
export function getLaneSignalTtlMs(): number {
  const raw = process.env.DISPATCH_LANE_SIGNAL_TTL_MS;
  if (raw === undefined || raw.trim().length === 0) return DEFAULT_LANE_SIGNAL_TTL_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return DEFAULT_LANE_SIGNAL_TTL_MS;
  return Math.min(MAX_LANE_SIGNAL_TTL_MS, Math.max(MIN_LANE_SIGNAL_TTL_MS, Math.floor(parsed)));
}

/** States in which a lane is not being served. */
const UNAVAILABLE_STATES: ReadonlySet<LaneAvailabilityState> = new Set<LaneAvailabilityState>([
  "disabled",
  "unserved",
  "temporarily_busy",
]);

// ─── Derivation ───────────────────────────────────────────────────────────────

/**
 * Whether a signal still describes the lane's current state.
 *
 * A signal ages out after the TTL, and a "busy" signal whose retry window has
 * passed describes a lane that is free again. A signal observed in the future
 * is still active: the server clock is not authoritative over the report.
 */
function isActiveSignal(signal: LaneSignal, now: Date, ttlMs: number): boolean {
  const observed = signal.observedAt.getTime();
  if (!Number.isFinite(observed)) return false;
  if (observed + ttlMs <= now.getTime()) return false;
  if (
    signal.availability === "busy" &&
    signal.retryAfter instanceof Date &&
    Number.isFinite(signal.retryAfter.getTime()) &&
    signal.retryAfter.getTime() <= now.getTime()
  ) {
    return false;
  }
  return true;
}

/** The most recently observed signal of a set. */
function latestSignal(signals: LaneSignal[]): LaneSignal {
  return signals.reduce((latest, signal) =>
    signal.observedAt.getTime() >= latest.observedAt.getTime() ? signal : latest,
  );
}

/** The evidence record of a consumer signal. */
function evidenceOf(signal: LaneSignal, stale = false): LaneAvailabilityEvidence {
  return {
    source: "consumer-signal",
    state: signal.availability,
    agentName: signal.agentName,
    observedAt: signal.observedAt.toISOString(),
    retryAfter: signal.retryAfter ? signal.retryAfter.toISOString() : null,
    ...(signal.reason ? { detail: signal.reason } : {}),
    ...(stale ? { stale: true } : {}),
  };
}

/** Append the consumer-supplied reasons to a derived reason. */
function withSignalReasons(base: string, signals: LaneSignal[]): string {
  const parts = signals
    .filter((signal) => typeof signal.reason === "string" && signal.reason.trim().length > 0)
    .map((signal) => `${signal.agentName}: "${signal.reason!.trim()}"`);
  if (parts.length === 0) return base;
  return `${base} — ${parts.join("; ")}`;
}

/**
 * Derive the availability of one lane from the consumer signals reported for it.
 *
 * One available consumer keeps a shared lane served: the lane needs a serving
 * consumer, not a majority of them.
 */
export function deriveLaneAvailability(
  lane: LaneConfig,
  signals: LaneSignal[],
  now: Date = new Date(),
  ttlMs: number = getLaneSignalTtlMs(),
): LaneAvailability {
  const policy = lane.fallbackPolicy ?? "wait";
  const fallbackLane = lane.fallbackLane ?? null;
  const allowEscalationOnlyFallback = lane.allowEscalationOnlyFallback === true;

  // An administrative "disabled" outranks every consumer signal.
  if (lane.availability === "disabled") {
    return {
      lane: lane.id,
      state: "disabled",
      reason: `Lane "${lane.id}" is disabled by configuration`,
      policy,
      fallbackLane,
      allowEscalationOnlyFallback,
      lastEvidence: { source: "config", state: "disabled", detail: "availability=disabled" },
    };
  }

  // Evidence from an agent the operator did not declare a consumer of the
  // lane is not trusted availability evidence (#1955 review): a lane with a
  // declared `consumers` allowlist counts only its members' reports.
  const laneSignals = signals.filter(
    (signal) =>
      (signal.lane ?? "").toLowerCase() === lane.id.toLowerCase() &&
      laneAcceptsConsumer(lane, signal.agentName),
  );
  const active = laneSignals.filter((signal) => isActiveSignal(signal, now, ttlMs));

  const availableSignals = active.filter((signal) => signal.availability === "available");
  if (availableSignals.length > 0) {
    return {
      lane: lane.id,
      state: "available",
      reason: withSignalReasons(
        `Lane "${lane.id}" is available: ${availableSignals.length} consumer(s) reported availability (${availableSignals
          .map((signal) => signal.agentName)
          .join(", ")})`,
        availableSignals,
      ),
      policy,
      fallbackLane,
      allowEscalationOnlyFallback,
      lastEvidence: evidenceOf(latestSignal(availableSignals)),
    };
  }

  const busySignals = active.filter((signal) => signal.availability === "busy");
  if (busySignals.length > 0) {
    const retries = busySignals
      .map((signal) => signal.retryAfter)
      .filter((retry): retry is Date => retry instanceof Date && Number.isFinite(retry.getTime()));
    const earliest = retries.reduce<Date | null>(
      (acc, retry) => (acc === null || retry.getTime() < acc.getTime() ? retry : acc),
      null,
    );
    return {
      lane: lane.id,
      state: "temporarily_busy",
      reason: withSignalReasons(
        `Lane "${lane.id}" is temporarily busy: ${busySignals.length} consumer(s) reported busy (${busySignals
          .map((signal) => signal.agentName)
          .join(", ")})${earliest ? `; earliest retry at ${earliest.toISOString()}` : ""}`,
        busySignals,
      ),
      policy,
      fallbackLane,
      allowEscalationOnlyFallback,
      lastEvidence: evidenceOf(latestSignal(busySignals)),
    };
  }

  const unavailableSignals = active.filter((signal) => signal.availability === "unavailable");
  if (unavailableSignals.length > 0) {
    return {
      lane: lane.id,
      state: "unserved",
      reason: withSignalReasons(
        `Lane "${lane.id}" is unserved: no available consumer (${unavailableSignals.length} consumer(s) reported unavailable (${unavailableSignals
          .map((signal) => signal.agentName)
          .join(", ")}))`,
        unavailableSignals,
      ),
      policy,
      fallbackLane,
      allowEscalationOnlyFallback,
      lastEvidence: evidenceOf(latestSignal(unavailableSignals)),
    };
  }

  // Signals exist but none of them is active: the telemetry is stale, and
  // stale telemetry never authorizes a reassignment.
  if (laneSignals.length > 0) {
    return {
      lane: lane.id,
      state: "unknown",
      reason: withSignalReasons(
        `Lane "${lane.id}" availability is unknown: consumer telemetry is stale and reassignment is not authorized`,
        laneSignals,
      ),
      policy,
      fallbackLane,
      allowEscalationOnlyFallback,
      lastEvidence: evidenceOf(latestSignal(laneSignals), true),
    };
  }

  return {
    lane: lane.id,
    state: "available",
    reason: `Lane "${lane.id}" has no availability signal; configured routing is preserved`,
    policy,
    fallbackLane,
    allowEscalationOnlyFallback,
    lastEvidence: null,
  };
}

/**
 * Derive the availability of every configured lane.
 */
export function deriveAllLaneAvailability(
  signals: LaneSignal[],
  lanes: LaneConfig[] = getConfiguredLanes(),
  now: Date = new Date(),
  ttlMs: number = getLaneSignalTtlMs(),
): Map<string, LaneAvailability> {
  const availability = new Map<string, LaneAvailability>();
  for (const lane of lanes) {
    availability.set(lane.id, deriveLaneAvailability(lane, signals, now, ttlMs));
  }
  return availability;
}

// ─── Routing ──────────────────────────────────────────────────────────────────

/** The availability of a lane that carries no evidence at all. */
function defaultAvailability(laneId: string): LaneAvailability {
  const config = getLaneById(laneId);
  return {
    lane: laneId,
    state: "available",
    reason: `Lane "${laneId}" has no availability signal; configured routing is preserved`,
    policy: config?.fallbackPolicy ?? "wait",
    fallbackLane: config?.fallbackLane ?? null,
    allowEscalationOnlyFallback: config?.allowEscalationOnlyFallback === true,
    lastEvidence: null,
  };
}

/** The outcome of applying a lane's fallback policy. */
interface PolicyOutcome {
  effectiveLane: string | null;
  held: boolean;
  fallbackAuthorized: boolean;
  escalationOnlyFallbackAuthorized: boolean;
  reason: string;
}

/** The wait-like outcome: keep the work on its lane, held unclaimed. */
function waitOutcome(laneId: string, laneAvailability: LaneAvailability, detail = ""): PolicyOutcome {
  return {
    effectiveLane: laneId,
    held: true,
    fallbackAuthorized: false,
    escalationOnlyFallbackAuthorized: false,
    reason:
      `${laneAvailability.reason}; lane "${laneId}" is unavailable and policy "wait" preserves the assignment ` +
      `(unclaimed work stays held)${detail ? `; ${detail}` : ""}`,
  };
}

/**
 * Apply the configured fallback policy of an unavailable lane.
 *
 * `visited` carries the lanes already walked, so a cycle in the fallback graph
 * fails closed on the origin lane instead of looping.
 */
function applyFallbackPolicy(
  laneId: string,
  laneAvailability: LaneAvailability,
  availability: Map<string, LaneAvailability>,
  visited: Set<string>,
  originLane: string,
): PolicyOutcome {
  if (visited.has(laneId)) {
    return {
      effectiveLane: originLane,
      held: true,
      fallbackAuthorized: false,
      escalationOnlyFallbackAuthorized: laneAvailability.allowEscalationOnlyFallback === true,
      reason: `${laneAvailability.reason}; lane fallback cycle detected at "${laneId}" — holding work on "${originLane}"`,
    };
  }
  visited.add(laneId);

  if (laneAvailability.policy === "backlog") {
    const backlog = getBacklogLane();
    if (!backlog) {
      return waitOutcome(laneId, laneAvailability, "no backlog lane is configured");
    }
    return {
      effectiveLane: backlog.id,
      held: true,
      fallbackAuthorized: false,
      escalationOnlyFallbackAuthorized: false,
      reason: `${laneAvailability.reason}; lane "${laneId}" is unavailable and policy "backlog" returns unclaimed work to "${backlog.id}" for grooming`,
    };
  }

  if (laneAvailability.policy === "fallback") {
    const target = laneAvailability.fallbackLane;
    if (!target || !isValidLane(target)) {
      return waitOutcome(laneId, laneAvailability, `fallbackLane "${target ?? ""}" is not a configured lane`);
    }

    // Work that requires escalation capability stays on an escalation-capable
    // lane unless the operator authorized the fallback explicitly.
    const sourceRole = getLaneById(laneId)?.role;
    const targetRole = getLaneById(target)?.role;
    if (
      sourceRole === "escalation" &&
      targetRole !== "escalation" &&
      laneAvailability.allowEscalationOnlyFallback !== true
    ) {
      return {
        effectiveLane: laneId,
        held: true,
        fallbackAuthorized: false,
        escalationOnlyFallbackAuthorized: false,
        reason: `${laneAvailability.reason}; lane "${laneId}" requires escalation capability and fallback to "${target}" is not authorized`,
      };
    }

    const targetAvailability = availability.get(target) ?? defaultAvailability(target);
    if (targetAvailability.state === "available" || targetAvailability.state === "unknown") {
      return {
        effectiveLane: target,
        held: false,
        fallbackAuthorized: true,
        escalationOnlyFallbackAuthorized: laneAvailability.allowEscalationOnlyFallback === true,
        reason: `${laneAvailability.reason}; lane "${laneId}" is unavailable and policy "fallback" routes to "${target}" (destination state: ${targetAvailability.state})`,
      };
    }

    const downstream = applyFallbackPolicy(
      target,
      targetAvailability,
      availability,
      visited,
      originLane,
    );
    return {
      effectiveLane: downstream.effectiveLane,
      held: downstream.held,
      // The chain reached its destination through a fallback edge unless it
      // ended back on the origin lane (a cycle).
      fallbackAuthorized: downstream.fallbackAuthorized || downstream.effectiveLane !== originLane,
      escalationOnlyFallbackAuthorized: laneAvailability.allowEscalationOnlyFallback === true,
      reason: `${laneAvailability.reason}; ${downstream.reason}`,
    };
  }

  return waitOutcome(laneId, laneAvailability);
}

/**
 * Resolve the routing decision for one issue.
 *
 * `liveWriter` marks an issue that a worker is actively writing and `claimed`
 * marks an issue carrying an `agent/*` assignment label: either is never moved,
 * whatever the lane's availability says. The wait/fallback/backlog policies
 * apply to unclaimed work only.
 */
export function resolveLaneRoutingForIssue(
  rawLane: string | null | undefined,
  availability: Map<string, LaneAvailability>,
  options?: { liveWriter?: boolean; claimed?: boolean },
): LaneRoutingDecision {
  const liveWriter = options?.liveWriter === true;
  const claimed = options?.claimed === true;

  if (!rawLane) {
    return {
      configuredLane: null,
      effectiveLane: null,
      state: "unknown",
      policy: "wait",
      reason: "Issue has no lane",
      held: false,
      fallbackAuthorized: false,
      escalationOnlyFallbackAuthorized: false,
      affectedCount: 0,
      lastEvidence: null,
    };
  }

  const resolved = resolveLaneId(rawLane) ?? rawLane;
  if (!isValidLane(resolved)) {
    return {
      configuredLane: rawLane,
      effectiveLane: rawLane,
      state: "unknown",
      policy: "wait",
      reason: `Lane "${rawLane}" is not a configured lane; availability is unknown and routing is unchanged`,
      held: false,
      fallbackAuthorized: false,
      escalationOnlyFallbackAuthorized: false,
      affectedCount: 0,
      lastEvidence: null,
    };
  }

  const laneAvailability = availability.get(resolved) ?? defaultAvailability(resolved);

  if (liveWriter || claimed) {
    return {
      configuredLane: resolved,
      effectiveLane: resolved,
      state: laneAvailability.state,
      policy: laneAvailability.policy,
      reason:
        laneAvailability.state === "available"
          ? laneAvailability.reason
          : `${laneAvailability.reason}; ${liveWriter ? "live writer" : "claimed assignment"} preserved (never moved)`,
      held: false,
      fallbackAuthorized: false,
      escalationOnlyFallbackAuthorized: false,
      affectedCount: 0,
      lastEvidence: laneAvailability.lastEvidence,
    };
  }

  if (!UNAVAILABLE_STATES.has(laneAvailability.state)) {
    return {
      configuredLane: resolved,
      effectiveLane: resolved,
      state: laneAvailability.state,
      policy: laneAvailability.policy,
      reason: laneAvailability.reason,
      held: false,
      fallbackAuthorized: false,
      escalationOnlyFallbackAuthorized: false,
      affectedCount: 0,
      lastEvidence: laneAvailability.lastEvidence,
    };
  }

  const outcome = applyFallbackPolicy(
    resolved,
    laneAvailability,
    availability,
    new Set<string>(),
    resolved,
  );

  return {
    configuredLane: resolved,
    effectiveLane: outcome.effectiveLane,
    state: laneAvailability.state,
    policy: laneAvailability.policy,
    reason: outcome.reason,
    held: outcome.held,
    fallbackAuthorized: outcome.fallbackAuthorized,
    escalationOnlyFallbackAuthorized: outcome.escalationOnlyFallbackAuthorized,
    affectedCount: 0,
    lastEvidence: laneAvailability.lastEvidence,
  };
}

// ─── Loaders ──────────────────────────────────────────────────────────────────

/** Convert a persisted value into a Date, or null when it is not one. */
function toDate(value: unknown): Date | null {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value : null;
  if (typeof value === "string" || typeof value === "number") {
    const parsed = new Date(value);
    return Number.isFinite(parsed.getTime()) ? parsed : null;
  }
  return null;
}

/** Normalize a persisted row into a signal; malformed rows are skipped. */
function normalizeSignalRow(row: unknown): LaneSignal | null {
  if (!row || typeof row !== "object") return null;
  const record = row as Record<string, unknown>;
  const lane = typeof record.lane === "string" ? record.lane : "";
  if (lane.trim().length === 0) return null;
  const agentName = typeof record.agentName === "string" ? record.agentName : "";
  if (agentName.trim().length === 0) return null;
  const availability = typeof record.availability === "string" ? record.availability : "";
  if (!LANE_SIGNAL_AVAILABILITIES.includes(availability as LaneSignalAvailability)) return null;
  const observedAt = toDate(record.observedAt);
  if (!observedAt) return null;
  return {
    lane,
    agentName,
    availability: availability as LaneSignalAvailability,
    reason: typeof record.reason === "string" ? record.reason : null,
    retryAfter: toDate(record.retryAfter),
    observedAt,
  };
}

/**
 * Load the persisted consumer signals for the configured lanes.
 *
 * Every configured lane's latest signal per agent is loaded — no global row
 * cap — so a lane's still-fresh unavailable signal is never pushed past a
 * truncation limit by unrelated lanes' reporting volume. Signals for
 * unconfigured lanes are ignored by the derivation anyway.
 *
 * Fails closed: a client without the delegate, a missing table (Prisma
 * P2021), or any read error yields no evidence at all, which keeps the
 * configured routing intact.
 */
export async function loadLaneConsumerSignals(
  client: unknown,
  now: Date = new Date(),
): Promise<LaneSignal[]> {
  const delegate = (
    client as { laneConsumerSignal?: { findMany?: unknown } } | null | undefined
  )?.laneConsumerSignal?.findMany;
  if (typeof delegate !== "function") return [];

  const laneIds = getConfiguredLanes().map((lane) => lane.id);

  try {
    const rows = await (
      client as { laneConsumerSignal: { findMany: (args: unknown) => Promise<unknown> } }
    ).laneConsumerSignal.findMany({
      where: { lane: { in: laneIds } },
      orderBy: { observedAt: "desc" },
    });
    if (!Array.isArray(rows)) return [];
    const signals: LaneSignal[] = [];
    for (const row of rows) {
      const signal = normalizeSignalRow(row);
      if (signal) signals.push(signal);
    }
    return signals;
  } catch (error) {
    console.warn(
      `[lane-routing] could not read lane consumer signals at ${now.toISOString()}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return [];
  }
}

/**
 * Load the issue ids a worker is actively writing.
 *
 * Returns `null` when liveness cannot be verified (no delegates, or a query
 * failure): the caller then treats every issue as live, so no work is moved.
 */
export async function loadLiveWriterIssueIds(
  client: unknown,
  now: Date = new Date(),
): Promise<Set<string> | null> {
  const leaseFindMany = (client as { lease?: { findMany?: unknown } } | null | undefined)?.lease
    ?.findMany;
  const agentWorkFindMany = (client as { agentWork?: { findMany?: unknown } } | null | undefined)
    ?.agentWork?.findMany;
  if (typeof leaseFindMany !== "function" || typeof agentWorkFindMany !== "function") {
    return null;
  }

  try {
    const leases = (await leaseFindMany({
      where: { expiredAt: { gt: now }, disposition: null },
      select: { issueId: true },
    })) as Array<{ issueId?: unknown }> | null;
    const works = (await agentWorkFindMany({
      where: { state: { in: ["CLAIMED", "IN_PROGRESS", "BLOCKED"] } },
      select: { issueId: true },
    })) as Array<{ issueId?: unknown }> | null;

    const issueIds = new Set<string>();
    for (const row of [...(leases ?? []), ...(works ?? [])]) {
      const issueId = row?.issueId;
      if (typeof issueId === "string" && issueId.length > 0) issueIds.add(issueId);
    }
    return issueIds;
  } catch (error) {
    console.warn(
      `[lane-routing] could not read live writers at ${now.toISOString()}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
    return null;
  }
}

// ─── Context ──────────────────────────────────────────────────────────────────

/**
 * Build the routing context for a set of issues.
 *
 * The live-writer probe runs only when a lane is actually unavailable: with
 * every lane served there is nothing to move, and the probe stays out of the
 * way of the default routing.
 */
export async function getLaneRoutingContext(
  issues: LaneRoutingIssue[],
  options?: { now?: Date; ttlMs?: number; client?: unknown },
): Promise<LaneRoutingContext> {
  const now = options?.now ?? new Date();
  const ttlMs = options?.ttlMs ?? getLaneSignalTtlMs();
  const lanes = getConfiguredLanes();

  const signals = await loadLaneConsumerSignals(options?.client, now);
  const availability = deriveAllLaneAvailability(signals, lanes, now, ttlMs);

  const hasUnavailableLane = [...availability.values()].some((lane) =>
    UNAVAILABLE_STATES.has(lane.state),
  );

  let liveWriters: Set<string> | null = null;
  let liveWriterUnknown = false;
  if (hasUnavailableLane) {
    liveWriters = await loadLiveWriterIssueIds(options?.client, now);
    liveWriterUnknown = liveWriters === null;
  }

  const decisions = new Map<string, LaneRoutingDecision>();
  const openIssues = issues.filter((issue) => issue.state !== "closed");
  for (const issue of openIssues) {
    const liveWriter = liveWriterUnknown ? true : (liveWriters?.has(issue.id) ?? false);
    const claimed = (issue.labels ?? []).some(isAgentLabel);
    decisions.set(
      issue.id,
      resolveLaneRoutingForIssue(issue.currentLane, availability, { liveWriter, claimed }),
    );
  }

  const summaries: LaneAvailabilitySummary[] = lanes.map((lane) => {
    const laneAvailability = availability.get(lane.id) ?? defaultAvailability(lane.id);
    const served = !UNAVAILABLE_STATES.has(laneAvailability.state);
    const affectedCount = served
      ? 0
      : openIssues.filter((issue) => decisions.get(issue.id)?.configuredLane === lane.id).length;
    const effectiveDestination = served
      ? lane.id
      : (resolveLaneRoutingForIssue(lane.id, availability, { liveWriter: false }).effectiveLane ??
        lane.id);
    return {
      id: lane.id,
      title: lane.title,
      claimable: lane.claimable,
      ...(lane.role ? { role: lane.role } : {}),
      state: laneAvailability.state,
      policy: laneAvailability.policy,
      fallbackLane: laneAvailability.fallbackLane,
      effectiveDestination,
      allowEscalationOnlyFallback: laneAvailability.allowEscalationOnlyFallback,
      reason: laneAvailability.reason,
      affectedCount,
      lastEvidence: laneAvailability.lastEvidence,
    };
  });

  const summaryByLane = new Map(summaries.map((summary) => [summary.id, summary]));
  for (const decision of decisions.values()) {
    decision.affectedCount = decision.configuredLane
      ? (summaryByLane.get(decision.configuredLane)?.affectedCount ?? 0)
      : 0;
  }

  return { decisions, summaries, availability };
}

/**
 * Annotate issues with their routing decision.
 *
 * A closed issue has no routing decision, and neither has an issue without a
 * lane.
 */
export function annotateIssuesWithLaneRouting<T extends LaneRoutingIssue>(
  issues: T[],
  context: LaneRoutingContext,
): Array<T & { laneRouting: LaneRoutingDecision | null }> {
  return issues.map((issue) => ({
    ...issue,
    laneRouting:
      issue.state === "closed" || !issue.currentLane
        ? null
        : (context.decisions.get(issue.id) ?? null),
  }));
}

/**
 * Load the routing context and annotate issues with it in one call.
 */
export async function withLaneRoutingAnnotations<T extends LaneRoutingIssue>(
  issues: T[],
  client?: unknown,
): Promise<Array<T & { laneRouting: LaneRoutingDecision | null }>> {
  const context = await getLaneRoutingContext(issues, { client });
  return annotateIssuesWithLaneRouting(issues, context);
}
