// (#1955) Lane consumer availability signal.
//
// POST /api/agents/[agentName]/lane-signal — a consumer reports whether it can
// currently take work on a lane. The report is the ONLY availability evidence
// the router reads, so it is persisted rather than derived from a heartbeat
// or a run record.
//
// Identity boundaries:
// - a BOUND worker credential may only report for its own agent
//   (`enforceWorkerAgentScope`), and only for lanes that declare it as a
//   consumer (the lane `consumers` allowlist, fail-closed); the legacy
//   UNBOUND worker token carries no identity and is refused (403);
// - maintainers (bearer maintainer / basic / OIDC) may report for any agent
//   and any lane.
//
// The report is inert on its own: it never moves work. It only informs the
// routing decision, which stays fail-closed on stale or missing telemetry.

import { NextResponse } from "next/server";
import { errorResponse, handleApiError, readJsonObjectBody } from "@/lib/api-errors";
import { authorizeRequest, authErrorResponse } from "@/lib/auth";
import { enforceWorkerAgentScope, recordLaneMembershipDenial } from "@/lib/worker-identity";
import { enforceRateLimit } from "@/lib/rate-limit";
import { prisma } from "@/lib/prisma";
import { isUniqueViolation } from "@/lib/prisma-errors";
import { resolveRequestLane, laneDeclaresConsumer } from "@/lib/lane-config";
import { LANE_SIGNAL_AVAILABILITIES, type LaneSignalAvailability } from "@/lib/lane-routing";

const RATE_LIMIT = { limit: 30, windowMs: 60_000 };
const MAX_SIGNALS_PER_REQUEST = 32;
const MAX_REASON_LENGTH = 500;

interface NormalizedSignal {
  lane: string;
  availability: LaneSignalAvailability;
  reason: string | null;
  retryAfter: Date | null;
}

/** Parse a retry marker: null, an ISO date string, or positive epoch millis. */
function parseRetryAfter(value: unknown): Date | null | undefined {
  if (value === undefined || value === null) return null;
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) return undefined;
    return new Date(value);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length === 0) return undefined;
    if (/^\d+$/.test(trimmed)) {
      const epochMs = Number(trimmed);
      if (!Number.isFinite(epochMs) || epochMs <= 0) return undefined;
      return new Date(epochMs);
    }
    const parsed = new Date(trimmed);
    if (!Number.isFinite(parsed.getTime())) return undefined;
    return parsed;
  }
  return undefined;
}

/**
 * Validate one raw report entry.
 * Returns the normalized signal, or an error message to answer with.
 */
function normalizeEntry(
  entry: Record<string, unknown>,
): { signal: NormalizedSignal } | { error: string } {
  const rawLane = typeof entry.lane === "string" ? entry.lane.trim() : "";
  if (rawLane.length === 0) return { error: 'Invalid lane: ""' };
  const lane = resolveRequestLane(rawLane.toLowerCase());
  if (!lane) return { error: `Invalid lane: "${rawLane}"` };

  const availability = entry.availability;
  if (
    typeof availability !== "string" ||
    !LANE_SIGNAL_AVAILABILITIES.includes(availability as LaneSignalAvailability)
  ) {
    return { error: `Invalid availability: ${JSON.stringify(entry.availability ?? null)}` };
  }

  let reason: string | null = null;
  if (entry.reason !== undefined && entry.reason !== null) {
    if (typeof entry.reason !== "string") {
      return { error: "Invalid reason: expected a string" };
    }
    const trimmed = entry.reason.trim();
    if (trimmed.length > MAX_REASON_LENGTH) {
      return { error: `Invalid reason: must be at most ${MAX_REASON_LENGTH} characters` };
    }
    reason = trimmed.length > 0 ? trimmed : null;
  }

  const retryAfter = parseRetryAfter(entry.retryAfter);
  if (retryAfter === undefined) {
    return { error: `Invalid retryAfter: ${JSON.stringify(entry.retryAfter ?? null)}` };
  }

  return { signal: { lane, availability: availability as LaneSignalAvailability, reason, retryAfter } };
}

// (#1955 review) A report is applied only when it is at least as recent as the
// row stored for its (lane, agent), so a delayed older request can never
// replace a newer committed one. Bounded read-decide-write loop — the same
// observation-ordering discipline as agent-executions.
const LANE_SIGNAL_MAX_WRITE_ATTEMPTS = 3;

async function recordLaneSignal(
  signal: NormalizedSignal,
  agentName: string,
  observedAt: Date,
): Promise<void> {
  const data = {
    availability: signal.availability,
    reason: signal.reason,
    retryAfter: signal.retryAfter,
    observedAt,
  };
  for (let attempt = 1; attempt <= LANE_SIGNAL_MAX_WRITE_ATTEMPTS; attempt++) {
    // Atomic: the update lands only while this report is at least as recent as
    // the stored row, keeping observedAt monotonic.
    const updated = await prisma.laneConsumerSignal.updateMany({
      where: { lane: signal.lane, agentName, observedAt: { lte: observedAt } },
      data,
    });
    if (updated.count > 0) return;

    // Nothing updated: either no row exists yet or a newer report is stored.
    const existing = await prisma.laneConsumerSignal.findUnique({
      where: { lane_agentName: { lane: signal.lane, agentName } },
      select: { observedAt: true },
    });
    if (existing) {
      if (existing.observedAt.getTime() > observedAt.getTime()) {
        // A newer report is already stored; this one is stale.
        return;
      }
      // The row appeared after this attempt's update; retry so the newer of
      // the two still wins by observedAt.
      continue;
    }
    try {
      await prisma.laneConsumerSignal.create({
        data: { lane: signal.lane, agentName, ...data },
      });
      return;
    } catch (error) {
      // Lost the create race: re-decide against the winning row, not fail.
      if (isUniqueViolation(error)) continue;
      throw error;
    }
  }
  // Attempts exhausted: a newer report won; treat this one as stale.
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ agentName: string }> },
) {
  const { agentName } = await params;

  const auth = await authorizeRequest(request);
  if (!auth.authorized) {
    return authErrorResponse(auth);
  }

  // A bound worker credential may only report for its own agent; an unbound
  // legacy worker token is refused here (403).
  const scopeError = await enforceWorkerAgentScope(auth, agentName);
  if (scopeError) return scopeError;

  const limited = enforceRateLimit(`lane-signal:${auth.throttleKey}`, RATE_LIMIT);
  if (limited) return limited;

  const parsed = await readJsonObjectBody(request, { rejectArrays: true });
  if ("error" in parsed) return parsed.error;
  const body = parsed.body;

  const rawEntries: unknown[] = Array.isArray(body.signals)
    ? (body.signals as unknown[])
    : [body];

  if (rawEntries.length === 0) {
    return errorResponse("Invalid signals: at least one signal is required", 400);
  }
  if (rawEntries.length > MAX_SIGNALS_PER_REQUEST) {
    return errorResponse(
      `Invalid signals: at most ${MAX_SIGNALS_PER_REQUEST} signals per request`,
      400,
    );
  }

  // Validate every entry before writing any of them, so a rejected request
  // never leaves a half-written set of signals behind.
  const signals: NormalizedSignal[] = [];
  for (const rawEntry of rawEntries) {
    if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) {
      return errorResponse("Invalid signal: expected an object", 400);
    }
    const normalized = normalizeEntry(rawEntry as Record<string, unknown>);
    if ("error" in normalized) return errorResponse(normalized.error, 400);
    signals.push(normalized.signal);
  }

  // Lane membership is fail-closed: a bound worker credential may only
  // report lanes that declare it as a consumer. Maintainer-tier credentials
  // bypass the allowlist. Refuse the whole request before any write.
  if (auth.type === "bearer" && auth.tier === "worker") {
    for (const signal of signals) {
      if (!laneDeclaresConsumer(signal.lane, agentName)) {
        await recordLaneMembershipDenial(auth, agentName, signal.lane);
        return errorResponse(
          `Agent "${agentName}" is not a declared consumer of lane "${signal.lane}" and may not report its availability`,
          403,
        );
      }
    }
  }

  try {
    const observedAt = new Date();
    for (const signal of signals) {
      await recordLaneSignal(signal, agentName, observedAt);
    }

    // The echo acknowledges receipt, not storage: a report that lost to a
    // newer one for its (lane, agent) is intentionally not recorded.
    return NextResponse.json({
      agentName,
      signals: signals.map((signal) => ({
        lane: signal.lane,
        availability: signal.availability,
        reason: signal.reason,
        retryAfter: signal.retryAfter ? signal.retryAfter.toISOString() : null,
        observedAt: observedAt.toISOString(),
      })),
    });
  } catch (error) {
    return handleApiError("record lane consumer signal", error);
  }
}
