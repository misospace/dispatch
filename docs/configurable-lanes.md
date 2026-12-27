# Configurable Execution Lanes

## What Are Lanes?

Execution lanes categorize issues by the type of work they require and whether agents may claim them. Lanes determine:

- **Queue visibility**: Which issues appear in an agent's task queue
- **Claimability**: Whether a worker agent can pick up an issue for implementation
- **Classification routing**: Where heuristic or model-backed classification places new issues

Lanes are distinct from GitHub status labels (`status/backlog`, `status/ready`, etc.). Status labels control Kanban board columns; lanes control agent queue behavior. See [Status Labels vs Execution Lanes](#status-labels-vs-execution-lanes) for details.

For classification logic and routing rules, see [Issue Lane Classification](./issue-lane-classification.md).
For queue behavior and worker contracts, see [Worker Execution Contract](./worker-execution-contract.md).

---

## Default Lane Setup

Out of the box, Dispatch configures two lanes:

| ID | Title | Claimable | Role | Color | Description |
|----|-------|-----------|------|-------|-------------|
| `default` | Default | Yes | `default` | `#3b82f6` (blue) | Standard execution lane for concrete, scoped implementation work |
| `backlog` | Backlog | No | — | `#6b7280` (gray) | Not actionable yet; needs grooming before work can start |

A multi-lane setup (for example `local` / `frontier` / `backlog`) is configured
through `DISPATCH_LANE_CONFIG_JSON`; `normal` and `escalated` are not built in.
Use `laneAliases` to keep older stored lane IDs resolving after a rename.

This default configuration requires no environment variables. Issues are classified into these lanes during sync via heuristic or model-backed classification.

---

## Lane Configuration Fields

Each lane is defined as a `LaneConfig` object:

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `id` | `string` | Yes | Unique identifier (e.g., `"normal"`, `"local"`, `"frontier"`) |
| `title` | `string` | Yes | Human-readable display name shown in the UI |
| `claimable` | `boolean` | Yes | Whether worker agents may claim issues in this lane |
| `role` | `"default"` \| `"escalation"` | No | The lane's function, used for classification and by external consumers (see [Lane Roles](#lane-roles)). Validated unique across claimable lanes |
| `description` | `string` | No | Human-readable description of the lane's purpose |
| `color` | `string` | No | Hex color for UI rendering (e.g., `"#4CAF50"`) |
| `defaultAgent` | `string` | No | Default agent that handles this lane |

### Lane Roles

Roles name what a lane is *for*, independently of what it is called. Lane ids stay
free-form and descriptive — `local` and `frontier` say which hardware and which
model — while the role is the stable thing other systems key off.

- **`role: "default"`** — The standard claimable lane. Issues with no special signals route here. Exactly one claimable lane should have this role.
- **`role: "escalation"`** — The lane for higher-judgment tasks. Issues with architecture, design, or cross-service signals route here. Optional; at most one claimable lane should have this role.
- **No role** — Non-claimable lanes (like backlog) do not need a role.

Both rules are **enforced**: a config in which two *claimable* lanes declare the
same role is rejected at load with both ids named. A non-claimable lane carrying
a stale role is inert and allowed, since only claimable lanes are resolution
targets. Roles remain optional — a single-lane deployment needs neither.

When `classifyLaneFromSignals()` runs:
1. Backlog signals → routes to the non-claimable lane (if configured), otherwise falls back to the default claimable lane
2. Escalation signals → routes to the lane with `role: "escalation"`, or falls back to the default claimable lane
3. No signals → routes to the lane with `role: "default"`, or the first claimable lane

### Reading the topology from outside (`GET /api/lanes`)

External workers should resolve lanes **by role**, never by hardcoding this
deployment's lane ids. `GET /api/lanes` returns the configured set:

```json
[
  {"id": "local",    "title": "Local",    "claimable": true,  "role": "default"},
  {"id": "frontier", "title": "Frontier", "claimable": true,  "role": "escalation"},
  {"id": "backlog",  "title": "Backlog",  "claimable": false}
]
```

It is a pure reflection of `DISPATCH_LANE_CONFIG_JSON` and contributes no lane
names of its own: a deployment running the shipped default gets back `default`
and `backlog`, one running five tiers gets five.

This exists so a worker asking for "the escalation lane" does not have to be
told a literal id. A setting like `ESCALATION_LANE=frontier` names a role but
holds a deployment-specific value, so renaming a lane silently breaks the link
and every adopter hand-syncs lane names across two systems.

---

## Configuration Examples

### Single Claimable Lane + Backlog

A minimal setup with one work lane and a backlog for non-actionable items:

```json
{
  "lanes": [
    {
      "id": "work",
      "title": "Work",
      "claimable": true,
      "role": "default",
      "color": "#3b82f6",
      "description": "Actionable issues ready for agent work."
    },
    {
      "id": "backlog",
      "title": "Backlog",
      "claimable": false,
      "color": "#6b7280",
      "description": "Not actionable yet. Needs grooming."
    }
  ]
}
```

With this setup, all claimable issues go to the `work` lane regardless of complexity. There is no escalation path — every actionable issue is treated the same.

### Three Claimable Lanes + Backlog

A setup that distinguishes between routine work, complex work, and review-only items:

```json
{
  "lanes": [
    {
      "id": "routine",
      "title": "Routine",
      "claimable": true,
      "role": "default",
      "color": "#22c55e",
      "description": "Standard implementation work for local workers."
    },
    {
      "id": "complex",
      "title": "Complex",
      "claimable": true,
      "role": "escalation",
      "color": "#f97316",
      "description": "Higher-judgment tasks requiring expert models."
    },
    {
      "id": "review",
      "title": "Review",
      "claimable": true,
      "color": "#a855f7",
      "description": "Issues awaiting human review before work begins."
    },
    {
      "id": "backlog",
      "title": "Backlog",
      "claimable": false,
      "color": "#6b7280",
      "description": "Not actionable yet."
    }
  ]
}
```

Here, `routine` is the default lane, `complex` handles escalation signals, and `review` is an additional claimable lane that classification does not route to automatically (no role). Issues in `review` would be placed there manually via the lane API.

### Custom Lane IDs

Lane IDs are arbitrary strings — they do not need to match `normal`, `escalated`, or `backlog`. Any non-empty string is valid:

```json
{
  "lanes": [
    { "id": "local", "title": "Local", "claimable": true, "role": "default" },
    { "id": "frontier", "title": "Frontier", "claimable": true, "role": "escalation" },
    { "id": "parking-lot", "title": "Parking Lot", "claimable": false }
  ]
}
```

---

## Migration Aliases (`laneAliases`)

When deploying a custom lane configuration to an existing instance, issues may have `currentLane` values from the previous configuration. Migration aliases provide **read-time compatibility** by mapping old lane IDs to new configured lane IDs:

```json
{
  "lanes": [
    { "id": "local", "title": "Local", "claimable": true, "role": "default" },
    { "id": "frontier", "title": "Frontier", "claimable": true, "role": "escalation" },
    { "id": "parking-lot", "title": "Parking Lot", "claimable": false }
  ],
  "laneAliases": {
    "normal": "local",
    "escalated": "frontier",
    "backlog": "parking-lot"
  }
}
```

With this configuration:
- Issues stored with `currentLane: "normal"` resolve to `"local"`
- Issues stored with `currentLane: "escalated"` resolve to `"frontier"`
- Issues stored with `currentLane: "backlog"` resolve to `"parking-lot"`

### Key Properties of Aliases

- **No data migration required**: Aliases work at read time. Existing issues retain their original `currentLane` values.
- **No automatic rewriting**: Dispatch does not update issue `currentLane` values based on aliases.
- **Validation**: Aliases must point to currently configured lane IDs. An alias pointing to an unconfigured lane is rejected at startup.
- **Request-time filtering**: The `?lane=` query parameter also resolves through aliases, so `?lane=normal` will match issues aliased to `local`.

### Safe Migration Example

Migrating from default lanes (`normal`, `escalated`, `backlog`) to custom names:

```json
{
  "lanes": [
    { "id": "local", "title": "Local", "claimable": true, "role": "default" },
    { "id": "frontier", "title": "Frontier", "claimable": true, "role": "escalation" },
    { "id": "parking-lot", "title": "Parking Lot", "claimable": false }
  ],
  "laneAliases": {
    "normal": "local",
    "escalated": "frontier",
    "backlog": "parking-lot"
  }
}
```

Deploy this configuration. All existing issues remain visible and correctly categorized through alias resolution. New classifications will use the new lane IDs (`local`, `frontier`, `parking-lot`). Over time, as issues are reclassified, the aliases become less relevant but remain harmless.

---

## Status Labels vs Execution Lanes

**Status labels and execution lanes serve different purposes. Do not confuse them.**

| Aspect | Status Labels | Execution Lanes |
|--------|--------------|-----------------|
| **Purpose** | Control Kanban board column placement | Control agent queue behavior and claimability |
| **Stored as** | GitHub labels on the issue (`status/ready`, etc.) | Dispatch database (`IssueLane.currentLane`) |
| **Modified by** | Drag-and-drop on the board, `POST /api/issues/move` | Classification API, sync pipeline |
| **Values** | `backlog`, `ready`, `in-progress`, `in-review`, `done` | Configurable: `normal`, `escalated`, `backlog` (default) |
| **Agent impact** | None directly — agents read queue from lanes | Determines whether an agent can claim the issue |

### Important Warning

An issue can be `status/ready` (on the Ready board column) but in the `backlog` execution lane (not claimable by agents). This is valid and expected:

- The issue has been groomed enough to move off the Backlog column
- But it has not yet been classified as actionable work for an agent
- The agent queue will **not** surface this issue until its lane is changed to a claimable lane

Similarly, an issue can be `status/in-progress` but in the `escalated` lane. This means:

- Someone is actively working on it (board shows In Progress)
- It requires higher-judgment model support (queue routes to escalation-capable agents)

---

## Queue APIs and Lane Filtering

Agent queue endpoints accept a `?lane=` query parameter to filter by execution lane:

```bash
# Get next task from the normal lane
GET /api/agents/{agentName}/next-task?lane=normal

# Get next task from any claimable lane (omit lane param)
GET /api/agents/{agentName}/next-task
```

The `lane` parameter:
- Accepts configured lane IDs and resolved aliases
- Returns 400 for unknown lane values
- Defaults to all claimable lanes when omitted
- Excludes non-claimable lanes (backlog) from the queue by default

For full queue behavior details, see [Worker Execution Contract](./worker-execution-contract.md).

---

## Classification and Reconciliation Behavior

When issues are synced or explicitly classified:

1. **Heuristic classification** uses label-based signals to determine the lane
2. **Model-backed classification** (when available) sends issue metadata to a model for routing decisions
3. **Lane reconciliation** ensures every issue has a valid lane value

The `classifyLaneFromSignals()` function in `src/lib/lane-config.ts` maps classification signals to configured lanes:

- `isBacklog: true` → routes to the non-claimable lane (if configured), falls back to default claimable
- `isEscalation: true` → routes to the escalation lane (if configured), falls back to default claimable
- Neither signal → routes to the default claimable lane

For classification routing rules and signal definitions, see [Issue Lane Classification](./issue-lane-classification.md).

---

## Unknown / Unconfigured Lane Visibility

Issues with lane IDs that do not match any configured lane or alias are considered **unknown lanes**. These issues:

1. **Are NOT hidden** — they remain visible in issue listings and board views
2. Display an `"Unknown: <lane-id>"` indicator in the UI
3. Are tracked separately in the work summary API under `unknownLanes`
4. Are **never reclassified** by reconciliation (preserves data integrity)

This behavior ensures no issues are silently lost when deploying a new lane configuration. If you see unknown lanes, add an alias or manually reclassify the affected issues.

---

## Lane Availability and Fallback Policies (#1955)

A configured lane can be unavailable even when its ID is valid. For example, the operator can disable an expensive execution profile while issues still carry that lane. Dispatch shows the lane state and applies only the configured policy. By default, Dispatch keeps the existing routing and permissions.

### Configuration Fields

Each lane accepts these optional fields:

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `availability` | `"available"` \| `"disabled"` | `"available"` | Operator availability declaration. `"disabled"` outranks consumer signals. |
| `fallbackPolicy` | `"wait"` \| `"fallback"` \| `"backlog"` | `"wait"` | Policy for unclaimed work when the lane is unavailable. |
| `fallbackLane` | string | none | Destination lane for `"fallback"`. It must be a configured claimable lane and must not equal the source lane. |
| `allowEscalationOnlyFallback` | boolean | `false` | Explicit authorization to move escalation-only work from an escalation-role source lane to a non-escalation fallback lane. |
| `consumers` | `string[]` | none | Operator-declared consumer allowlist for availability signals, and the fail-closed activation of worker-reported availability. Bound worker credentials may report only lanes that list the agent (case-insensitive); reports for other lanes, and for lanes with no declaration, are refused with `403`. On a declared lane, only listed members' reports count as availability evidence. Maintainer credentials bypass the allowlist. |

Dispatch rejects invalid targets and fallback cycles at startup. A `"fallback"` policy requires `fallbackLane`. A `"backlog"` policy requires a configured non-claimable lane. A lane may only set `fallbackLane` when its policy is `"fallback"`.

Example: disable `frontier` and explicitly allow suitable unclaimed work on `local`.

```json
{
  "lanes": [
    { "id": "local", "title": "Local", "claimable": true, "role": "default" },
    {
      "id": "frontier",
      "title": "Frontier",
      "claimable": true,
      "role": "escalation",
      "availability": "disabled",
      "fallbackPolicy": "fallback",
      "fallbackLane": "local",
      "allowEscalationOnlyFallback": true
    },
    { "id": "backlog", "title": "Backlog", "claimable": false }
  ]
}
```

The stored issue lane does not change. The original design classification stays in `Issue.currentLane`. Dispatch computes the effective destination at read and hand-out time, so normal routing returns when the lane is available again.

### Policies

- `wait` keeps the work on its configured lane and holds unclaimed work. The reason explains the hold.
- `fallback` offers eligible unclaimed work only to the configured `fallbackLane`. The fallback chain is transitive and must be acyclic.
- `backlog` returns eligible unclaimed work to the configured non-claimable lane for grooming. The reason names the backlog destination.

A lane can fall back only to an explicitly configured destination. Escalation-role lanes keep escalation-only requirements unless the operator sets `allowEscalationOnlyFallback: true` and the destination is a configured claimable lane. Grooming admission still enforces escalation-only plans unless that explicit fallback authorization exists.

### Availability States

| State | Meaning |
|-------|---------|
| `available` | A serving consumer reported availability, or no availability signal exists and configured routing is preserved. |
| `disabled` | The operator set `availability: "disabled"` in lane configuration. |
| `unserved` | Active consumer signals report no available consumer. |
| `temporarily_busy` | Active consumer signals report busy, for example during temporary quota exhaustion. A future `retryAfter` marks the retry window. |
| `unknown` | The issue lane is not configured or aliased, or all consumer signals are stale. Unknown and stale evidence never authorize a reassignment. |

One available consumer keeps a shared lane served, even when another consumer reports unavailable or busy. Dispatch does not use a heartbeat or an AgentRun as availability evidence. A missing heartbeat alone cannot mark a lane unserved and cannot authorize a reassignment.

### Consumer Signals

A compatible worker can report lane availability through `POST /api/agents/{agentName}/lane-signal`. The route is worker-tier and identity-scoped. A bound worker credential can report only for its own agent. The legacy unbound worker token is refused with `403`. Maintainer credentials can report for any agent. The route accepts one signal object or a `signals` array of 1 to 32 objects.

Lane membership is part of the same boundary, and it is fail-closed. A bound worker credential may report only lanes that declare it as a consumer: a report for a lane that lists other agents, or for a lane with no `consumers` declaration at all, is refused with `403` and writes nothing. Worker-reported availability for a lane is therefore operator-activated by declaring its `consumers`, and a denial is recorded as a best-effort `lane_membership_denied` audit row. On a declared lane, only listed members' reports count as availability evidence, whoever wrote them. An undeclared lane accepts no worker report, so the only evidence it can carry is operator-authored. Maintainer credentials bypass the allowlist and may report for any agent and lane.

```json
{
  "lane": "frontier",
  "availability": "busy",
  "reason": "temporary model quota exhaustion",
  "retryAfter": "2026-12-25T12:30:00Z"
}
```

`availability` is `available`, `busy`, or `unavailable`. `reason` is optional text up to 500 characters. `retryAfter` is optional. It accepts an ISO date string or positive epoch milliseconds. Dispatch stores the server time as `observedAt`.

Signals persist in the `LaneConsumerSignal` table, so they survive a restart. The freshness window is `DISPATCH_LANE_SIGNAL_TTL_MS` (default 900000 ms, clamped to 1 minute through 24 hours). When a signal ages out, the lane becomes `unknown` and normal configured routing resumes without a fallback. A busy signal also becomes inactive when its `retryAfter` time passes.

### Routing and Safety Rules

- Dispatch applies the policy to new and existing unclaimed open issues.
- Queue listings, grooming admission, and actual hand-outs use the same effective destination.
- Dispatch never moves an issue with a live writer. A live lease or non-terminal `AgentWork` row preserves the configured lane.
- Dispatch never moves a claimed issue. An issue carrying an `agent/*` assignment label preserves its configured lane: it is never held, rerouted, or returned to the backlog lane, because the availability policies apply to unclaimed work only. The queue's existing claimed filter still scopes it to its assigned agent.
- PR-fix work keeps its own lane exclusivity, ownership gate, and active attempts. Lane availability policies do not reroute PR-fix queue items.
- Closed issues and issues without a lane are not routed.

### Visibility

The board shows a lane availability summary with the configured lane, effective destination, state, policy, reason, affected count, and last evidence. Each issue card shows the configured lane and, when routing changed, the effective destination and reason.

The queue API includes the routing decision on each issue item. The fields are `configuredLane`, effective `lane`, and `laneRouting` with `configuredLane`, `effectiveLane`, `state`, `policy`, `reason`, `held`, `fallbackAuthorized`, `escalationOnlyFallbackAuthorized`, `affectedCount`, and `lastEvidence`. `GET /api/issues` adds the same `laneRouting` annotation to issue rows. `GET /api/lanes` continues to return the configured lane set.

---

## Configuring via Environment Variable

Custom lane configurations are set via the `DISPATCH_LANE_CONFIG_JSON` environment variable:

```bash
export DISPATCH_LANE_CONFIG_JSON='{"lanes":[{"id":"local","title":"Local","claimable":true,"role":"default","color":"#22c55e"},{"id":"frontier","title":"Frontier","claimable":true,"role":"escalation","color":"#f97316"},{"id":"parking-lot","title":"Parking Lot","claimable":false,"color":"#6b7280"}],"laneAliases":{"normal":"local","escalated":"frontier","backlog":"parking-lot"}}'
```

The value must be a valid JSON string matching the `LaneConfigSet` interface. Dispatch validates the configuration at startup and throws on errors:

- At least one lane is required
- All lane IDs must be unique and non-empty
- At least one claimable lane is required
- Aliases must point to configured lane IDs
- Availability, fallback policy, fallback target, and fallback cycle rules must pass validation
- A declared `consumers` allowlist must be a non-empty array of non-empty agent names

If `DISPATCH_LANE_CONFIG_JSON` is not set, Dispatch uses the [default lane setup](#default-lane-setup).

---

## API Reference

### Lane Configuration Endpoints

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/issues/[issueId]/lane` | `GET` | Get current lane classification for an issue |
| `/api/issues/[issueId]/lane` | `POST` | Classify or reclassify an issue |

### Queue Endpoints

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/agents/{agentName}/next-task?lane=<id>` | `GET` | Fetch next task, optionally filtered by lane |
| `/api/agents/{agentName}/queue?lane=<id>` | `GET` | List queued issues, optionally filtered by lane |

---

## Further Reading

- [Issue Lane Classification](./issue-lane-classification.md) — Classification logic, routing rules, data model, and API details
- [Worker Execution Contract](./worker-execution-contract.md) — How agents consume lanes via the queue, PR fix queue precedence, and worker boundaries
