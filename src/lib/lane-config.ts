/**
 * Central lane configuration module.
 *
 * Provides a typed, configurable lane model so that all lane consumers go
 * through one helper instead of scattered string unions and constants.
 *
 * The default config preserves current behavior (normal / escalated / backlog).
 */

// ─── Types ────────────────────────────────────────────────────────────────────

/**
 * Administrative availability of a lane.
 *
 * "disabled" is an operator decision and outranks every consumer signal: a
 * disabled lane is never served, whatever its consumers report.
 */
export type LaneAvailabilityDeclaration = "available" | "disabled";

/**
 * What happens to work whose lane is currently unavailable.
 *
 * - "wait": keep the work on its lane, held unclaimed.
 * - "fallback": route the work to the configured fallback lane.
 * - "backlog": return the unclaimed work to the backlog lane for grooming.
 */
export type LaneFallbackPolicy = "wait" | "fallback" | "backlog";

/**
 * A single lane definition.
 */
export interface LaneConfig {
  /** Unique identifier (e.g. "local", "cloud", "frontier", "backlog") */
  id: string;
  /** Display title */
  title: string;
  /** Whether workers may claim issues in this lane */
  claimable: boolean;
  /** Optional role hint for heuristic classification ("default" or "escalation") */
  role?: "default" | "escalation";
  /** Optional human-readable description */
  description?: string;
  /** Optional hex color for UI rendering */
  color?: string;
  /** Default agent that handles this lane (optional) */
  defaultAgent?: string;
  /** Administrative availability; "disabled" outranks consumer signals */
  availability?: LaneAvailabilityDeclaration;
  /** Policy applied when the lane is unavailable (default: "wait") */
  fallbackPolicy?: LaneFallbackPolicy;
  /** Destination lane for the "fallback" policy; must be a configured claimable lane */
  fallbackLane?: string;
  /**
   * Whether work that requires escalation capability may leave this lane when
   * it falls back. Escalation-only requirements are preserved unless this is
   * explicitly set to true.
   */
  allowEscalationOnlyFallback?: boolean;
  /**
   * Operator-declared consumer allowlist for availability signals, and the
   * fail-closed activation of worker-reported availability for the lane.
   *
   * When present, only the listed agents (trim/case-insensitive, the same
   * convention as the worker pools) may report this lane's availability
   * through bound worker credentials, and only their reports count as
   * availability evidence. When absent, the lane declares no consumers and
   * bound-worker reports for it are refused. Maintainer-tier credentials
   * bypass the allowlist.
   */
  consumers?: string[];
}

/**
 * Full lane configuration set.
 */
export interface LaneConfigSet {
  lanes: LaneConfig[];
  /**
   * Migration aliases: map legacy lane IDs to currently configured lane IDs.
   *
   * Used for read-time compatibility when deploying a custom lane set to an
   * existing install that has issues stored under legacy lane names (normal,
   * escalated, backlog) from before lanes were configurable. These legacy names
   * are not configured or default lanes — they only ever appear as alias source
   * keys, resolved at read time. Aliases are purely a read-time resolution
   * mechanism — they do not rewrite issue data.
   *
   * Example:
   *   { normal: "local", escalated: "frontier", backlog: "parking-lot" }
   *
   * Read-time resolution stays non-rewriting for legacy stored rows. Write-time
   * callers must go through {@link assertValidLaneForWrite}, which resolves
   * aliases and persists the resolved configured id — so any row written after
   * a clamp-equipped write site carries a configured lane id.
   */
  laneAliases?: Record<string, string>;
}

// ─── Defaults ─────────────────────────────────────────────────────────────────

/**
 * Default lane configuration — minimal, lane-agnostic.
 *
 * Ships with a single `default` claimable lane + `backlog` for non-actionable
 * items. Real lane topologies (local/cloud/frontier, etc.) are injected at
 * deploy time via `DISPATCH_LANE_CONFIG_JSON` env var (see module-load init below).
 */
const DEFAULT_LANE_CONFIG: LaneConfigSet = {
  lanes: [
    {
      id: "default",
      title: "Default",
      claimable: true,
      role: "default",
      description: "Default execution lane. Override via DISPATCH_LANE_CONFIG_JSON for multi-lane setups.",
      color: "#3b82f6",
    },
    {
      id: "backlog",
      title: "Backlog",
      claimable: false,
      description: "Needs grooming before work can start. Not directly claimable.",
      color: "#6b7280",
    },
  ],
};

// ─── Config State ─────────────────────────────────────────────────────────────

let laneConfigSet: LaneConfigSet = DEFAULT_LANE_CONFIG;

/**
 * Override the lane configuration (e.g. from environment or custom config file).
 *
 * Validates that every lane has a unique, non-empty id and that at least one
 * claimable lane exists. Throws on invalid config.
 */
export function setLaneConfig(config: LaneConfigSet): void {
  validateLaneConfigSet(config);
  laneConfigSet = config;
}

/**
 * Reset to the default lane configuration.
 */
export function resetLaneConfig(): void {
  laneConfigSet = DEFAULT_LANE_CONFIG;
}

// ─── Public Helpers ───────────────────────────────────────────────────────────

/**
 * Return all configured lanes (deep copy).
 */
export function getConfiguredLanes(): LaneConfig[] {
  return laneConfigSet.lanes.map((lane) => ({ ...lane }));
}

/**
 * Return only claimable lanes.
 */
export function getClaimableLanes(): LaneConfig[] {
  return getConfiguredLanes().filter((lane) => lane.claimable);
}

/**
 * Return the non-claimable "backlog" fallback lane, if configured.
 * Returns `undefined` when no non-claimable lane exists.
 */
export function getBacklogLane(): LaneConfig | undefined {
  return getConfiguredLanes().find((lane) => !lane.claimable);
}

/**
 * Check whether a lane id is configured.
 *
 * Read-only predicate: reads the config directly instead of going through
 * `getConfiguredLanes()`, whose per-lane copies exist only to keep
 * `LaneConfig`-returning callers from mutating the stored config.
 */
export function isValidLane(id: string): boolean {
  return laneConfigSet.lanes.some((lane) => lane.id === id);
}

/**
 * Check whether a lane id is both configured and claimable.
 */
export function isClaimableLane(id: string): boolean {
  return laneConfigSet.lanes.some((lane) => lane.id === id && lane.claimable);
}

/**
 * Look up a lane by id. Returns `undefined` when not found.
 */
export function getLaneById(id: string): LaneConfig | undefined {
  return getConfiguredLanes().find((lane) => lane.id === id);
}

/**
 * Return all configured lane ids.
 */
export function getLaneIds(): string[] {
  return laneConfigSet.lanes.map((lane) => lane.id);
}

/**
 * Check whether a lane id is the non-claimable (backlog) lane.
 */
export function isBacklogLane(id: string): boolean {
  const backlog = getBacklogLane();
  return backlog !== undefined && backlog.id === id;
}

/**
 * Whether a signal from `agentName` counts as availability evidence for the
 * lane (the derivation-side predicate).
 *
 * A declared lane counts only its listed agents (trim/case-insensitive, the
 * same convention as the worker pools), whoever wrote the report. An
 * undeclared lane counts every report: the write gate refuses bound workers
 * on such lanes, so only operator-authored evidence can exist there. An
 * unconfigured lane is refused.
 */
export function laneAcceptsConsumer(lane: LaneConfig | undefined, agentName: string): boolean {
  if (!lane) return false;
  if (lane.consumers === undefined) return true;
  const agent = agentName.trim().toLowerCase();
  if (agent.length === 0) return false;
  return lane.consumers.some((consumer) => consumer.trim().toLowerCase() === agent);
}

/**
 * Whether the lane declares `agentName` as a consumer (the write-gate
 * predicate, fail-closed): a lane without a `consumers` declaration declares
 * nobody, so bound-worker availability reports for it are refused.
 */
export function laneDeclaresConsumer(laneId: string, agentName: string): boolean {
  const lane = getLaneById(laneId);
  if (!lane || lane.consumers === undefined) return false;
  return laneAcceptsConsumer(lane, agentName);
}

// ─── Alias / Migration Helpers ────────────────────────────────────────────────

/**
 * Return the configured lane alias map (empty object if none).
 */
export function getLaneAliases(): Record<string, string> {
  return laneConfigSet.laneAliases ?? {};
}

/**
 * The configured-lane target of a stored lane id's alias, or `undefined`
 * when there is no alias or the alias target is not a configured lane.
 * Single resolution path for the alias-accepting callers below;
 * `isKnownOrAliasedLane` and `laneMatchesConfigured` deliberately keep their
 * own alias-presence / direct-target checks, which do not require the
 * target to be configured.
 */
function aliasTarget(laneId: string): string | undefined {
  const resolved = getLaneAliases()[laneId];
  return resolved && isValidLane(resolved) ? resolved : undefined;
}

/**
 * Resolve a stored lane ID through the alias map.
 *
 * - Returns `null` for null/undefined/empty input.
 * - Returns the original lane ID if it is a currently configured lane.
 * - Returns the mapped configured lane ID if an alias exists.
 * - Returns the original lane ID otherwise (preserves visibility of unknown lanes).
 *
 * This function never silently maps unknown lanes to a default — it only
 * resolves explicitly configured aliases.
 */
export function resolveLaneId(laneId: string | null | undefined): string | null {
  if (!laneId) return null;
  // Already a configured lane
  if (isValidLane(laneId)) return laneId;
  // Unknown lane — return as-is so UI can show "Unknown: <id>"
  return aliasTarget(laneId) ?? laneId;
}

/**
 * Check whether a lane ID is either configured or has an alias.
 * Returns true for null/undefined (treated as "no lane set", which is valid).
 */
export function isKnownOrAliasedLane(laneId: string | null | undefined): boolean {
  if (!laneId) return true;
  if (isValidLane(laneId)) return true;
  const aliases = getLaneAliases();
  return laneId in aliases;
}

/**
 * Return info about an unconfigured lane ID, if it is unknown.
 * Returns `null` when the lane is configured or aliased.
 */
export function getUnconfiguredLaneInfo(
  laneId: string | null | undefined,
): { rawId: string; isAliased: boolean; resolvedId?: string } | null {
  if (!laneId) return null;
  if (isValidLane(laneId)) return null;
  const resolved = aliasTarget(laneId);
  if (resolved) {
    return { rawId: laneId, isAliased: true, resolvedId: resolved };
  }
  return { rawId: laneId, isAliased: false };
}

/**
 * Check whether a stored lane ID matches the given configured lane,
 * either directly or through an alias.
 */
export function laneMatchesConfigured(storedLane: string | null | undefined, configuredLaneId: string): boolean {
  if (!storedLane) return false;
  if (storedLane === configuredLaneId) return true;
  const aliases = getLaneAliases();
  return aliases[storedLane] === configuredLaneId;
}

/**
 * Write-time clamp for `Issue.currentLane` (and lane-bearing write fields such
 * as `GroomingRun.laneAfter`): validate the id against the configured lane set
 * before persisting it.
 *
 * - `null`/`undefined` pass through unchanged ("no lane set" is valid).
 * - A configured lane id is returned unchanged.
 * - An alias source id is resolved through `laneAliases` and the resolved
 *   configured id is returned — callers persist the return value so new
 *   writes never store alias names.
 * - Anything else throws: the caller must refuse the write rather than
 *   persist an id that no configured lane (or alias) recognizes.
 *
 * Read-time aliasing ({@link resolveLaneId}) still exists for rows stored
 * before a lane reconfiguration; this helper only governs new writes. The
 * provisional `laneBefore` mirror stamped at GroomingRun creation
 * (src/lib/groomer/history.ts) intentionally stores the candidate's existing
 * lane unclamped — it records prior state, not a new assignment. The
 * provisional `laneAfter` seed is different: it is a lane-stamp column, so it
 * carries only what this helper would accept (alias resolved) or `null` when
 * the stored id is unknown — see `provisionalLaneStampOf` in
 * src/lib/groomer/run.ts.
 */
export function assertValidLaneForWrite(laneId: string | null | undefined): string | null | undefined {
  if (laneId === null || laneId === undefined) return laneId;
  if (isValidLane(laneId)) return laneId;
  const resolved = aliasTarget(laneId);
  if (resolved) return resolved;
  throw new Error(
    `assertValidLaneForWrite: refusing to persist unknown lane id "${laneId}" (not configured and not resolvable via laneAliases)`,
  );
}

/**
 * Resolve a request-time lane filter value.
 * Returns the configured lane ID if the input is valid or aliased,
 * or `null` if the input is unknown (caller should return 400).
 */
export function resolveRequestLane(lane: string | null | undefined): string | null {
  if (!lane) return null;
  if (isValidLane(lane)) return lane;
  return aliasTarget(lane) ?? null;
}

/**
 * Map an already-resolved request-time configured lane to the PR-fix queue's
 * internal lane vocabulary.
 *
 * The PR-fix queue uses a separate enum (`NORMAL` / `ESCALATED` / `NEEDS_HUMAN`)
 * and must NOT be fed a raw request lane: doing so lets `normalizePrFixLane`
 * silently coerce unknown/custom lane ids to `NEEDS_HUMAN` and hide work
 * (#1046). Callers must first resolve/validate the request lane through
 * {@link resolveRequestLane}; this helper then derives the PR-fix lane from the
 * resolved lane's role. Lanes without a PR-fix equivalent must not consume
 * PR-fix work, even if they are claimable.
 *
 * `undefined` means no filter was requested; `null` means skip PR-fix work.
 */
export function prFixLaneForRequest(
  resolvedLane: string | null | undefined,
): "NORMAL" | "ESCALATED" | null | undefined {
  if (!resolvedLane) return undefined;
  const configured = getLaneById(resolvedLane);
  if (!configured?.claimable) return null;
  if (configured.role === "default") return "NORMAL";
  if (configured.role === "escalation") return "ESCALATED";
  return null;
}

// ─── Classification Helpers ──────────────────────────────────────────────────

/**
 * Return the default claimable lane.
 * Prefers a lane with role "default", falls back to the first claimable lane.
 */
export function getDefaultClaimableLane(): LaneConfig | undefined {
  const lanes = getConfiguredLanes();
  const explicitDefault = lanes.find((l) => l.claimable && l.role === "default");
  if (explicitDefault) return explicitDefault;
  return lanes.find((l) => l.claimable);
}

/**
 * The lane a newly-ingested issue should start on: the deployment's configured
 * default claimable lane, or null when no claimable lane is configured. Used at
 * every issue-create site so an ungroomed issue is grabbable on a real lane
 * rather than the removed hardcoded "normal" column default (dispatch#964).
 *
 * This lives next to the lane configuration (and not in issue-sync) so a write
 * site can read the default lane and validate it against the configured lane
 * set at the point of persistence (dispatch#1588).
 */
export function defaultCurrentLane(): string | null {
  return getDefaultClaimableLane()?.id ?? null;
}

/**
 * Return the escalation lane, if configured.
 * Prefers a lane with role "escalation". Falls back to the default claimable
 * lane when no escalation lane exists — ensuring we never return an unknown id.
 */
export function getEscalationLane(): LaneConfig | undefined {
  const lanes = getConfiguredLanes();
  const explicitEscalation = lanes.find((l) => l.claimable && l.role === "escalation");
  if (explicitEscalation) return explicitEscalation;
  // Fall back to default claimable so we always have a valid lane id.
  return getDefaultClaimableLane();
}

/**
 * Signals used by heuristic classification to decide which lane an issue belongs to.
 */
export interface LaneSignals {
  /** Issue has backlog/not-ready indicators (status/backlog, placeholder, etc.) */
  isBacklog: boolean;
  /** Issue has escalation/high-complexity indicators (architecture, RFC, etc.) */
  isEscalation: boolean;
}

/**
 * Map heuristic signals to a configured lane id.
 * Never returns an unknown lane id — always falls back to the default claimable lane.
 */
export function classifyLaneFromSignals(signals: LaneSignals): string {
  if (signals.isBacklog) {
    const backlog = getBacklogLane();
    if (backlog) return backlog.id;
    // No non-claimable lane configured — fall back to default claimable.
    const defaultLane = getDefaultClaimableLane();
    if (defaultLane) return defaultLane.id;
  }

  if (signals.isEscalation) {
    const escalation = getEscalationLane();
    if (escalation) return escalation.id;
  }

  // Default: actionable issue -> default claimable lane.
  const defaultLane = getDefaultClaimableLane();
  if (defaultLane) return defaultLane.id;

  // Should never happen: config validation requires at least one claimable lane
  // and the branches above return a configured id whenever any claimable or
  // backlog lane exists. Fail loudly instead of returning an unknown literal id.
  throw new Error(
    "classifyLaneFromSignals: no claimable or backlog lane is configured",
  );
}

// ─── Validation ───────────────────────────────────────────────────────────────

/**
 * Validate a LaneConfigSet and throw on errors.
 */
function validateLaneConfigSet(config: LaneConfigSet): void {
  if (!Array.isArray(config.lanes) || config.lanes.length === 0) {
    throw new Error("Lane config must contain at least one lane");
  }

  const ids = new Set<string>();

  for (const lane of config.lanes) {
    if (typeof lane.id !== "string" || lane.id.trim().length === 0) {
      throw new Error(`Lane id must be a non-empty string, got: ${JSON.stringify(lane.id)}`);
    }

    if (ids.has(lane.id)) {
      throw new Error(`Duplicate lane id: ${lane.id}`);
    }
    ids.add(lane.id);

    if (typeof lane.title !== "string" || lane.title.trim().length === 0) {
      throw new Error(`Lane "${lane.id}" must have a non-empty title`);
    }

    if (typeof lane.claimable !== "boolean") {
      throw new Error(`Lane "${lane.id}" must have a boolean claimable field`);
    }
  }

  const hasClaimable = config.lanes.some((l) => l.claimable);
  if (!hasClaimable) {
    throw new Error("Lane config must contain at least one claimable lane");
  }

  // At most one CLAIMABLE lane per role. Consumers resolve "the escalation
  // lane" by role rather than by id (see /api/lanes), so two claimable lanes
  // declaring the same role makes getEscalationLane's "find the first" depend
  // on array order -- a silent, config-dependent answer. Roles stay optional:
  // a single-lane deployment needs neither.
  const byRole = new Map<string, string[]>();
  for (const lane of config.lanes) {
    if (!lane.claimable || !lane.role) continue;
    byRole.set(lane.role, [...(byRole.get(lane.role) ?? []), lane.id]);
  }
  for (const [role, laneIds] of byRole) {
    if (laneIds.length > 1) {
      throw new Error(
        `Role "${role}" is claimed by more than one claimable lane: ${laneIds.join(", ")}`,
      );
    }
  }

  // Validate aliases point to configured lanes
  if (config.laneAliases) {
    for (const [from, to] of Object.entries(config.laneAliases)) {
      if (!ids.has(to)) {
        throw new Error(`Lane alias "${from}" -> "${to}" references an unconfigured lane`);
      }
    }
  }

  validateAvailabilityConfig(config);
}

/**
 * Validate the availability declaration and the fallback policy of every lane.
 *
 * The fallback graph must stay acyclic: a cycle has no correct destination,
 * so it is rejected at configuration time rather than resolved at runtime.
 */
function validateAvailabilityConfig(config: LaneConfigSet): void {
  const claimableIds = new Set(
    config.lanes.filter((lane) => lane.claimable).map((lane) => lane.id),
  );
  const hasBacklogLane = config.lanes.some((lane) => !lane.claimable);

  for (const lane of config.lanes) {
    if (
      lane.availability !== undefined &&
      lane.availability !== "available" &&
      lane.availability !== "disabled"
    ) {
      throw new Error(
        `Lane "${lane.id}" availability must be "available" or "disabled", got: ${JSON.stringify(lane.availability)}`,
      );
    }

    if (
      lane.fallbackPolicy !== undefined &&
      lane.fallbackPolicy !== "wait" &&
      lane.fallbackPolicy !== "fallback" &&
      lane.fallbackPolicy !== "backlog"
    ) {
      throw new Error(
        `Lane "${lane.id}" fallbackPolicy must be "wait", "fallback" or "backlog", got: ${JSON.stringify(lane.fallbackPolicy)}`,
      );
    }

    if (
      lane.allowEscalationOnlyFallback !== undefined &&
      typeof lane.allowEscalationOnlyFallback !== "boolean"
    ) {
      throw new Error(
        `Lane "${lane.id}" allowEscalationOnlyFallback must be a boolean, got: ${JSON.stringify(lane.allowEscalationOnlyFallback)}`,
      );
    }

    if (lane.consumers !== undefined) {
      if (!Array.isArray(lane.consumers) || lane.consumers.length === 0) {
        throw new Error(
          `Lane "${lane.id}" consumers must be a non-empty array of agent names`,
        );
      }
      for (const consumer of lane.consumers) {
        if (typeof consumer !== "string" || consumer.trim().length === 0) {
          throw new Error(
            `Lane "${lane.id}" consumers must contain only non-empty agent names`,
          );
        }
      }
    }

    if (lane.fallbackLane !== undefined) {
      if (typeof lane.fallbackLane !== "string" || lane.fallbackLane.trim().length === 0) {
        throw new Error(`Lane "${lane.id}" fallbackLane must be a non-empty string`);
      }
      if (!claimableIds.has(lane.fallbackLane)) {
        throw new Error(
          `Lane "${lane.id}" fallbackLane "${lane.fallbackLane}" must name a configured claimable lane`,
        );
      }
      if (lane.fallbackLane === lane.id) {
        throw new Error(
          `Lane fallback cycle detected: ${lane.id} -> ${lane.fallbackLane} (lane "${lane.id}" fallbackLane must not equal its own lane id)`,
        );
      }
      if (lane.fallbackPolicy !== "fallback") {
        throw new Error(
          `Lane "${lane.id}" may only set fallbackLane when fallbackPolicy is "fallback"`,
        );
      }
    }

    if (lane.fallbackPolicy === "fallback" && lane.fallbackLane === undefined) {
      throw new Error(`Lane "${lane.id}" with fallbackPolicy "fallback" requires a fallbackLane`);
    }

    if (lane.fallbackPolicy === "backlog" && !hasBacklogLane) {
      throw new Error(
        `Lane "${lane.id}" with fallbackPolicy "backlog" requires a configured non-claimable lane`,
      );
    }
  }

  // A fallback chain must terminate: a cycle has no destination, so reject it.
  const fallbackTargets = new Map<string, string>();
  for (const lane of config.lanes) {
    if (lane.fallbackPolicy === "fallback" && lane.fallbackLane) {
      fallbackTargets.set(lane.id, lane.fallbackLane);
    }
  }

  for (const start of fallbackTargets.keys()) {
    const path: string[] = [start];
    const seen = new Map<string, number>([[start, 0]]);
    let current = start;
    while (true) {
      const next = fallbackTargets.get(current);
      if (next === undefined) break;
      const firstSeenAt = seen.get(next);
      if (firstSeenAt !== undefined) {
        const chain = [...path.slice(firstSeenAt), next].join(" -> ");
        throw new Error(`Lane fallback cycle detected: ${chain}`);
      }
      seen.set(next, path.length);
      path.push(next);
      current = next;
    }
  }
}

// ─── Environment Init (Module-Load Side Effect) ──────────────────────────────

/**
 * Initialize lane config from DISPATCH_LANE_CONFIG_JSON env var.
 *
 * This runs as a module-load side effect so the config is available in the same
 * module instance that route handlers import — avoiding Turbopack standalone
 * chunk isolation where instrumentation.ts would mutate a separate instance.
 *
 * Placed at the bottom of this file so all declarations (DEFAULT_LANE_CONFIG,
 * laneConfigSet, setLaneConfig, validateLaneConfigSet) are already initialized.
 */
(function initFromEnv(): void {
  const raw = process.env.DISPATCH_LANE_CONFIG_JSON;
  if (!raw) return;

  try {
    const parsed = JSON.parse(raw) as LaneConfigSet;
    setLaneConfig(parsed);
    console.log(`[lane-config] Loaded ${parsed.lanes.length} lanes from DISPATCH_LANE_CONFIG_JSON`);
  } catch (err) {
    console.error("[lane-config] Failed to parse DISPATCH_LANE_CONFIG_JSON:", err);
  }
})();
