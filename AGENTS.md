# AGENTS.md

## Dispatch Overview

Dispatch is a self-hosted Next.js/TypeScript Kanban and work dispatch layer for AI agents. It uses Prisma with PostgreSQL as its database.

## Repository Independence

Dispatch is an **optional Courier connector**, not a hard dependency. Dispatch and Courier must remain independently mergeable, releasable, and deployable.

- Neither repository's PR may block on the other's PR, issue, release, or deployment.
- Cross-repository feature availability is **not** a merge gate. Breaking compatibility **is**.
- When a change spans both repositories, each half ships complete in its own repository: versioned capability/field negotiation (declare and grant; fail closed on unknown or unsupported values), and local contract fixtures covering both release orders — never a test that requires checking out or running the other repository.
- Document enablement in terms of **compatible peers and valid capability grants**, never "wait for `<other repo>#N`". A peer that does not support the negotiated contract keeps its previous, deterministic behavior.
- A shared umbrella/parent tracker may reference both halves, but it must not gate either implementation.
- When filing or grooming issues: scope the ask to this repository's own behavior, and never record another repository's open work as a blocker or a `depends on` gate.

## Tech Stack

- **Framework**: Next.js 16 (App Router)
- **Language**: TypeScript
- **Database**: PostgreSQL via Prisma v7 ORM
- **Styling**: Tailwind CSS
- **Container**: Docker (Debian bookworm-slim based)

## Key Commands

```bash
mise run bootstrap   # Pinned Node + deps + Prisma client (idempotent; no DATABASE_URL, no migrations, no git hooks)
mise run check       # Lint + typecheck (mirrors CI jobs)
mise run test        # Vitest suite
npm install          # Install dependencies (runs `prisma generate` via postinstall)
npm run dev          # Start development server
npm run build        # Production build
npm run lint         # Lint check
npm run typecheck    # TypeScript check
npm run db:generate  # Regenerate Prisma client (also runs on postinstall; re-run after editing schema.prisma)
npm run db:push      # Push schema (dev)
npm run db:deploy    # Deploy migrations (prod)
```

`npm run lint` runs `eslint . --max-warnings=0` (dispatch#1671): any new warning fails CI.
Keep the source tree warning-free; suppress an intentional pattern with a narrowly-scoped
`eslint-disable-next-line` and a one-line justification. Generated `coverage/` artifacts are
ignored by `eslint.config.mjs` so a local coverage run cannot break lint.

`.mise/config.toml` + `.mise/mise.lock` are the repository development-bootstrap contract
(Courier #414): Node is the pinned runtime tool, `bootstrap`/`check`/`test` are the shared task
names, and `check`/`test` delegate to the authoritative `npm run` commands. Do not add
git-hook installation, migrations, DATABASE_URL requirements, or test execution to `bootstrap`.

## Important Conventions

### Environment Variables

#### Preferred (v0.2.1+)

| Variable | Required | Description |
|----------|----------|-------------|
| `DATABASE_URL` | Yes | PostgreSQL connection string (canonical) |
| `GITHUB_TOKEN` | Yes | GitHub Personal Access Token |
| `DISPATCH_AGENT_TOKEN` | Yes | Bearer token for agent API (maintainer tier — full rights) |
| `DISPATCH_MAINTAINER_TOKEN` | No | Optional alias for the maintainer-tier bearer token (same rights as `DISPATCH_AGENT_TOKEN`) |
| `DISPATCH_WORKER_TOKEN` | No | Legacy **unbound** worker-tier bearer token. Explicit allowlist: next-task, tasks/report, heartbeat, active-work, queue, work-summary, agent-work start/checkpoint/finish + GET listing, non-force claim / unclaim, issue state/status, PR-fix queue reads, PR-fix hand-out ack (`POST /api/pr-fix-queue/claimant` (#1569) is NOT on the allowlist — maintainer tier only). It carries **no agent identity**: identity-scoped routes (all `/api/agents/{agentName}/*`, agent-work start/checkpoint/finish + GET, claim/unclaim, status, PR-fix queue marks — a settlement must hold the row's hand-out, #1428) now require a bound credential from `DISPATCH_WORKER_TOKENS` and return 403 for this token; it remains a migration-window fallback for identity-free routes (issue listing, PR-fix reads) and logs a deprecation warning at boot. A value duplicating a maintainer token resolves to worker tier (fail-closed). |
| `DISPATCH_WORKER_TOKENS` | No | **Bound** worker credentials, comma/newline-separated `agentName:token` pairs. Each token authenticates as exactly that agent; the caller's identity is derived from the token, never from `x-agent-name` or a request-body `agentName`. A bound worker may only read/report/poll/start/checkpoint/finish/claim/unclaim/set-status for its own agent (status is additionally scoped to issues assigned to it); a token bound to two different agents is rejected (fail-closed). Multiple tokens per agent support rotation. Agent-work operator release/reassign and sweep stay maintainer-only. |
| `GITHUB_REPOSITORIES` | Yes | **One-time** bootstrap seed for tracked repos (comma or newline separated). Read only when `AutomationRepo` is empty. After first seed, manage via `/automation` UI or `POST /api/automation/repos`. Seeded repos carry `source: "env"`; UI-added repos carry `source: "user"`. |
| `DISPATCH_URL` | No | Base URL of your Dispatch instance (used by outbound clients and MCP bridge) |
| `DISPATCH_SOURCE_OFFER_URL` | No | Public URL of the **exact source revision deployed** (#1721). Renders a "Source code" footer link (target `_blank`, `rel="noopener noreferrer"`, fixed label) so a network user of a modified instance can find the corresponding source per AGPL §13. Must never point at an unmodified upstream branch and never carry secrets. Non-http(s) values or values containing ASCII control characters (which a browser's URL parser would strip, retargeting the host) are ignored fail-closed with a one-time warning; link omitted when unset. |
| `DISPATCH_DATABASE_URL` | No | Alternative database URL alias — used if `DATABASE_URL` is not set |
| `NEXTAUTH_SECRET` | No | NextAuth.js secret |
| `NEXTAUTH_URL` | No | NextAuth.js URL |
| `DISPATCH_SCHEDULER_ENABLED` | No | `true` runs periodic jobs (sync, groomer, PR-followup, prune-closed) in-process instead of via external cronjobs. Off by default. Confine to a single replica. |
| `DISPATCH_SYNC_INTERVAL_MS` | No | Scheduled-sync interval when the scheduler is enabled (default 900000 = 15m; `0` disables the job) |
| `DISPATCH_SYNC_PIPELINE` | No | Declares whether the issue-sync pipeline is expected to run: `auto` (default — "the in-process scheduler decides"), `external` (required for a cron/CronJob-driven pipeline, so the sync-freshness alerts fire without the in-process scheduler), or `off` (explicit operator opt-out, never a page). The arm state is the declaration plus in-process facts; sync history is never evidence. See [docs/observability-packaging.md](./docs/observability-packaging.md). |
| `DISPATCH_GROOMER_INTERVAL_MS` | No | Groomer run interval (default 600000 = 10m; `0` disables) |
| `DISPATCH_GROOMER_MODE` | No | Off/observe/auto rollout mode for the hosted groomer (#1542). Unset maps from `DISPATCH_GROOMER_DRY_RUN` (true→observe, false→auto); an explicit mode wins over the dry-run boolean. `observe` runs the full assessment with zero external writes and records a durable `would_act`/`would_noop`/`would_refuse`/`assessment_unavailable` disposition on `GroomingRun`; see [docs/hosted-groomer.md](./docs/hosted-groomer.md). |
| `DISPATCH_GROOMER_MODEL_LIMIT_DISCOVERY` | No | Opt-in gateway model-limit discovery (#1987, default off). When `true`, a groomer run queries `GET /models` on the configured base URL/key with `DISPATCH_GROOMER_MODEL_LIMIT_DISCOVERY_TIMEOUT_MS` (default 5000, capped 30000) and only tightens stage budgets from input/total caps; unavailable or malformed metadata keeps existing budgets and the run continues, except that a split-stage run defers when discovery leaves a stage window unresolved (plan window via `DISPATCH_GROOMER_MODEL_CONTEXT_TOKENS`, exploration window when the tool loop is enabled). See [docs/hosted-groomer.md](./docs/hosted-groomer.md#model-limit-discovery). |
| `DISPATCH_PR_FOLLOWUP_INTERVAL_MS` | No | PR-followup sync interval (default 900000 = 15m; `0` disables) |
| `DISPATCH_PRUNE_CLOSED_INTERVAL_MS` | No | Closed-issue prune interval (default 86400000 = 24h; `0` disables) |
| `DISPATCH_AGENT_EXECUTIONS_PRUNE_INTERVAL_MS` | No | Terminal `AgentExecution` retention-prune interval (#1499, default 86400000 = 24h; `0` disables). The retention window itself is `DISPATCH_AGENT_EXECUTION_RETENTION_MS` (default 7d, clamped 1h–90d); the prune deletes terminal observation rows older than it and never touches `AgentWork`, `Lease`, or ownership state. |
| `DISPATCH_CAPACITY_COOLDOWN_MS` | No | Bounded cooldown for explicit capacity-exhaustion handoffs (default 900000 = 15m, clamped 1m–6h). Scoped to the exhausted capacity on the handed item only; unrelated capacities keep dispatch. See [docs/capacity-handoff.md](./docs/capacity-handoff.md) |
| `DISPATCH_LANE_SIGNAL_TTL_MS` | No | Freshness window for lane consumer availability signals (#1955) (default 900000 = 15m, clamped 1m–24h). Signals older than this are stale telemetry: the lane becomes `unknown` and stale telemetry never authorizes a fallback reassignment. See [docs/configurable-lanes.md](./docs/configurable-lanes.md). |
| `DISPATCH_AGENT_ACTIVITY_WINDOW_MS` | No | Recency window for the Agents page default view (#1494): an identity with no open assignment and no live work stays visible while its latest AgentRun report/heartbeat falls inside it (default 604800000 = 7d, clamped 1m–30d). Hiding is display-only; history is never deleted and new activity re-lists the identity. See `src/lib/agent-directory.ts`. |
| `DISPATCH_OWNERSHIP_ACTIVE_WINDOW_MS` | No | Ownership liveness window (#1251): renewals inside it keep a claim `CLAIMED_ACTIVE` (default 900000 = 15m, clamped 1m–6h). See [docs/worker-ownership-capability.md](./docs/worker-ownership-capability.md) |
| `DISPATCH_OWNERSHIP_LONG_RUN_GRACE_MS` | No | Long-run grace (#1251): sustained silence inside it is `CLAIMED_LONG_RUNNING`, never release (default 2700000 = 45m, clamped ≥ active window, ≤24h) |
| `DISPATCH_OWNERSHIP_RENEW_TTL_MS` | No | Expiry a renewed lease receives (#1251) (default 1800000 = 30m, clamped 1m–24h) |
| `DISPATCH_OWNERSHIP_RECONCILE_MODE` | No | Ownership reconciler (#1254): `off` (default — starts no new release, but still settles intents committed before the mode change), `audit` (annotate ladder candidates only — zero forge writes, zero release mutations, no replay either) or `enforce` (release confirmed-abandoned claims through the §8.7 two-sided intent protocol). Runs in the stale-work scheduler slot. |
| `DISPATCH_RECONCILE_MAX_RECLAIMS` | No | Per-claim reclaim counter cap (#1254); on exhaustion the claim parks as needs-human instead of churning (default 3, clamped 1–10). |
| `DISPATCH_RECONCILE_BATCH_SIZE` | No | Candidates examined per reconcile pass (#1254 per-run quota) (default 25, clamped 1–200). |
| `DISPATCH_RECONCILE_RECHECK_INTERVAL_MS` | No | Separation between the two confirmation observations of the ladder (#1254 §8.2) (default 300000 = 5m, clamped 1m–24h). |
| `DISPATCH_RECONCILE_RECLAIM_COOLDOWN_MS` | No | Minimum spacing between release attempts on the same claim (#1254 §8.3) (default = the re-check interval, clamped 0–24h). |
| `DISPATCH_RECONCILE_MAX_FORGE_RETRIES` | No | Bounded Phase-B forge retries before a pending release intent parks for the operator (#1254 §8.7 fail-closed) (default 5, clamped 1–20). |
| `DISPATCH_RECONCILE_ANNOTATION_REEMIT_MS` | No | Re-emit window for the reconciler's per-pass audit annotations (#1363): a per-candidate annotation identical to the candidate's latest one is suppressed until the window elapses, then re-emitted once as a fresh confirmation; state, ladder and label changes are always annotated (default 86400000 = 24h, clamped 1m–7d). |
| `DISPATCH_GITHUB_TIMEOUT_MS` | No | Hard per-attempt timeout on every GitHub REST request (#1347), plus a capped retry backoff — the enforced premise of the guard-override silence fence and the reconciler's commit-time re-checks (default 30000, floored at 1000 and capped at 2147483647, normalized to whole milliseconds). |
| `DISPATCH_MCP_TIMEOUT_MS` | No | Hard per-request timeout on every Dispatch HTTP call the MCP client makes (#1876), so a stalled Dispatch connection cannot hang an MCP tool call. Composed with any caller-supplied signal via `AbortSignal.any`; a timed-out request rejects with a `DispatchClientError` (default 30000, floored at 1000 and capped at 2147483647, normalized to whole milliseconds). Long-running endpoints carry a per-call override that can only extend this bound, never shrink it (#1903), so raising the global stays unnecessary for them. |
| `DISPATCH_MCP_GROOMER_TIMEOUT_MS` | No | Per-endpoint client bound for `run_groomer` (`POST /api/groomer/run`) in the MCP client (#1903). The groomer runs synchronously server-side, and its sequential stage budgets (exploration default 150s + plan request default 100s + one repair turn at the same cap) sum to ~350s in the default configuration, so this call defaults above that sum (with ~40s of headroom) and above the 30s global. Raising `DISPATCH_GROOMER_TIMEOUT_MS` or the exploration budget requires raising this bound to match: keep it at least the exploration budget (`DISPATCH_GROOMER_EXPLORE_TIMEOUT_MS`, else the `DISPATCH_GROOMER_CONTEXT_MODE` preset or window-derived value) plus twice the groomer LLM cap (`DISPATCH_GROOMER_TIMEOUT_MS`, else its context-scaled default), so `DISPATCH_GROOMER_CONTEXT_MODE=large` and a declared model window each count. The headroom does not cover the GitHub phases: the pre-stage context build reads the issue, comments, and repository data, and in auto mode the apply phase performs several sequential mutations, each bounded per attempt by `DISPATCH_GITHUB_TIMEOUT_MS` (default 30s), so add those calls' budget (reads + mutations x that timeout) when sizing — a slow GitHub can otherwise push the run past the bound. The 300s ceilings on those two server budgets are the **computed defaults only**: explicit values are clamped — `DISPATCH_GROOMER_TIMEOUT_MS` is floored at 1s and capped at 2147483647ms (a malformed, zero, or negative value falls back to the scaled default), and `DISPATCH_GROOMER_EXPLORE_TIMEOUT_MS` is capped at 2147483647ms (a value below 1000ms is ignored and the preset applies) — so size this bound from the numbers you actually configure. Applies only to that endpoint; every other call keeps `DISPATCH_MCP_TIMEOUT_MS`. A value shorter than the global is ignored (the override only extends, never shrinks) (default 390000, floored at 1000 and capped at 2147483647, normalized to whole milliseconds). |
| `DISPATCH_REBASE_AGENTS` | No | Comma or whitespace separated agent names (case-insensitive) eligible for `REBASE` lane hand-outs (#1327) — the operator-declared local-only worker pool. An agent outside the pool defers the candidate (item stays QUEUED for an eligible poller). FAIL CLOSED by default: unset or empty admits no agent and the lane stops dispatching until the operator names workers; a bare `*` value is the explicit unrestricted opt-in (debugging/backcompat). A `REBASE` hand-out also needs the polling client to declare the `rebase-executor:1` capability in that same request (#1532): the pool names agents, and an allowlisted name alone does not prove the client can execute a mechanical rebase. A poll without the declaration defers the candidate and the item stays QUEUED for a capable poll. See [docs/rebase-only-intake.md](./docs/rebase-only-intake.md). |
| `DISPATCH_REBASE_DUAL_ROLE_AGENTS` | No | Comma or whitespace separated agent names (case-insensitive) marked **dual-role** (#1701): they are granted `REBASE` lane hand-out eligibility WITHOUT the dedicated-executor claimant exclusion. A listed name may receive `REBASE` hand-outs (the pool is a lane-eligibility source of its own — the name need not be in `DISPATCH_REBASE_AGENTS`), claimant resolution never filters it, and the hand-out gate's `rebase-executor-claimant` arm never refuses its recorded claimant on a non-REBASE PR-fix row (the `human-owned` arm is unaffected: a label-sourced claimant outside `DISPATCH_PR_FIX_AGENTS` is still refused, dual-role or not). This lets an ordinary owning-lane connector do rebases without its own repair work becoming un-routable. A name in both pools keeps its lane eligibility but drops the executor exclusion. FAIL CLOSED like the rebase pool: unset or empty declares no dual-role names and changes nothing; a bare `*` value is the explicit unrestricted opt-in (every name is dual-role, so no name is excluded as a dedicated executor). See [docs/rebase-only-intake.md](./docs/rebase-only-intake.md) and [docs/pr-fix-ownership-contract.md](./docs/pr-fix-ownership-contract.md). |
| `DISPATCH_REBASE_MODEL_AGENTS` | No | Comma or whitespace separated agent names (case-insensitive) eligible for **model-assisted** rebase work (#1674) — the operator-declared model worker pool. A `REBASE` item carrying a bounded semantic-conflict context is model-required and is handed out only to a poll that declares **and** is granted the `rebase-model-executor:1` capability **and** whose agent is listed here (the lane configured for the one coordinator model, concurrency one, no delegation). FAIL CLOSED: unset or empty is deterministic-only, so model-required items defer for every poll; a bare `*` value is the explicit unrestricted opt-in. The model path is additionally gated on the parent issue's authoritative classification at issuance (`SELECT ... FOR SHARE`): `ESCALATED` or `UNKNOWN` at the locking read — including an absent parent row, since a share lock on no row serializes nothing — permits the deterministic mechanical exception, never the model wall. Model execution also requires a **compatible peer** that declares the capability **and** creates its resolver only for an affirmative per-hand-out `rebaseModel` grant; a client enabled from local config alone can still run its model on a withheld offer, so pair the pool with a peer that validates the grant. Peer readiness is a deployment choice, never a cross-repository release gate. An accepted semantic-conflict refusal routes through the model phase first and the bounded ordinary fix-pr fallback second; with no pool named it goes straight to the fallback (#1676). The stored model-required marker is also the episode's **single** model authorization: Dispatch grants the model wall and its `rebaseModel` block on no marker-free offer, so a fresh episode's first REBASE attempt is mechanical-only even for a pool member, and the fallback that follows the model refusal clears the marker. A model worker must be named in **both** a mechanical pool (`DISPATCH_REBASE_AGENTS`, or marked dual-role in `DISPATCH_REBASE_DUAL_ROLE_AGENTS` (#1701)) and the model pool: the mechanical gate decides every REBASE hand-out, the model pool only widens what an eligible hand-out may do. See [docs/rebase-only-intake.md](./docs/rebase-only-intake.md). |
| `DISPATCH_PR_FIX_AGENTS` | No | Comma or whitespace separated agent names (case-insensitive) forming the PR-fix worker identity space (#1615). A PR-fix claimant established by an unauthenticated source (`agent-label`, `owner-label`, `pr-author`) that names nobody in this space is HUMAN-OWNED: the hand-out gate refuses it in every mode, the row stays QUEUED without burning attempts, and the operator queue lists it with `humanOwned: true`. A rebase-executor claimant (in `DISPATCH_REBASE_AGENTS`, and not marked dual-role in `DISPATCH_REBASE_DUAL_ROLE_AGENTS` (#1701)) is also kept off non-REBASE items, at claimant resolution and at the gate. FAIL OPEN: unset or empty declares no space and classifies nobody (pre-#1615 behavior). See [docs/pr-fix-ownership-contract.md](./docs/pr-fix-ownership-contract.md). |
| `DISPATCH_ESCALATION_TARGETS` | No | The operator-configured escalation targets (#1917), a JSON ARRAY of objects: `[ { "target": "design-review-lane", "lane": "frontier", "identity": "escalation-agent" } ]`. `target` is the exact name a worker reports as `escalation.target`, `lane` is the configured CLAIMABLE lane the escalated item lands on, `identity` is the agent that takes the item over. A worker report of `outcome: "escalated"` with a bounded `escalation` block transfers the ISSUE to that identity on that lane, carrying the brief: no PR-fix generation advances, no `fixAttempts` is spent, and the issue is not parked for a human. FAIL CLOSED: unset or empty configures no target, every `escalated` report is then refused (no run, no item, no claimant change), **and the `escalation-outcome:1` capability is not granted either** (verdict `reason: "not-configured"`), so a compatible peer keeps its own blocked fallback instead of reporting an outcome this deployment refuses; a reported target that is not configured is refused the same way, and a target whose lane is not claimable never resolves. Each entry is validated independently (a bad one is dropped with a message, the rest still load), a duplicated `target` keeps the first entry, and at most 32 entries are loaded. See [docs/escalation-lane-transfer.md](./docs/escalation-lane-transfer.md). |
| `DISPATCH_QUEUE_ADMISSION_MODE` | No | Grooming freshness admission for worker pickup: `off` (default, unchanged), `audit` (annotate queue items, filter nothing) or `enforce` (withhold ready issues without a current applied grooming decision or operator override). See [docs/hosted-groomer.md](./docs/hosted-groomer.md#worker-admission). |
| `DISPATCH_NO_PR_CONCLUSION_MODE` | No | Terminal no-PR conclusion park (#1506): an implement report of `no_changes_needed` / `already_addressed` / `already_done` parks the issue out of queue pickup. A report that carries a PR-fix attempt token is PR-fix work and parks nothing. A worker-tier report may only park an issue its agent actually owns (live `agent/<agent>` label check); other reports still succeed but park nothing. `enforce` (default, withhold), `audit` (annotate only), `off` (legacy). The park is a Dispatch-side ledger row (no GitHub writes); it ends on an issue title/body edit or an operator clear (`DELETE /api/issues/[issueId]/no-pr-conclusion`, status set, board move, maintainer force-claim). Unrecognized values run `audit`. See [docs/no-pr-conclusion-park.md](./docs/no-pr-conclusion-park.md). |
| `DISPATCH_PR_FIX_OWNERSHIP_MODE` | No | PR-fix ownership gate (#1569): every mode refuses a PR-fix hand-out whose original claimant is unresolved (missing, ambiguous, or a row predating the contract) until re-ingestion, an operator requeue, or `POST /api/pr-fix-queue/claimant` resolves it (including operator clear/transfer); sync also invalidates stale `agent-label` claimants (#1695, mode-independent). `enforce` (default) and `audit` run the issuance-side backfill, so a row that the authoritative records can resolve repairs itself on first contact; `audit` also marks the refusal log with `AUDIT` for the migration window. `off` runs no issuance-side backfill, so Dispatch writes nothing to the row at hand-out time. Unrecognized values run `enforce`. Lane isolation at issuance is bidirectional (#1503 + #1569) and unconditional. See [docs/pr-fix-ownership-contract.md](./docs/pr-fix-ownership-contract.md). |
| `DISPATCH_BLOCKED_EXTERNAL_PARK_THRESHOLD` | No | Repeated blocked-settlement park (#1562): this many CONSECUTIVE `blocked` / `waiting-external` implement settlements carrying the same missing-prerequisite descriptor park an issue out of queue pickup. A different descriptor resets the count, so the first settlement always stays recoverable and re-offerable. Integer clamped 2–10, default 3. See [docs/blocked-external-park.md](./docs/blocked-external-park.md). |
| `DISPATCH_BLOCKED_EXTERNAL_PARK_MODE` | No | Rollout mode for the #1562 park: `enforce` (default, withhold), `audit` (annotate queue items only), `off` (nothing withheld; the ledger still records settlements, so a later switch to `enforce` reflects the history the operator already saw). The ledger row is Dispatch-side only (no GitHub writes); it ends on an issue title/body edit, an operator clear (`DELETE /api/issues/[issueId]/blocked-external`, status set, board move, maintainer force-claim), or a later implement report that shows real progress or a terminal conclusion (not a failed/handed-off/capacity release). Unrecognized values run `audit`. See [docs/blocked-external-park.md](./docs/blocked-external-park.md). |
| `DISPATCH_APPROVED_ADVISORY_MODE` | No | Approved-advisory suppression (#1901): `work` (default, and every unrecognized value) preserves current admission — advisory findings dispatch as before. `hold` records a review-surface event whose only signal is informational (`info`/`minor`) findings with zero unmet obligations, required checks, or review requirements as a non-dispatchable observation instead of enqueueing it, and defers the hand-out of a `REVIEW_FEEDBACK` row whose stored findings are provably advisory-only — first hand-out and stale-hand-out reclaim alike — but only when the PR's current head carries an authoritative approval (an `APPROVED` review bound to the exact head SHA) and no standing `CHANGES_REQUESTED` survives. Suppression never crosses reviewers or heads: a standing change request, a `major`/`blocker` item, an unmet obligation or required check, a finding on a newer head, and any unproven evidence shape (unreadable forge, stale/malformed envelope, unweighted prose, truncated item list) all dispatch exactly as before; every stored feedback body contributes to the proof, so one advisory envelope never masks a later mandatory finding. A stored machine surface is suppression authority only from a configured reviewer publisher (`PR_REVIEWER_IDENTITIES`, #1833); a row whose feedback carries no recorded reviewer provenance never holds. The approval binds the head, so a push to a new head invalidates the suppression, and merged/closed PRs are reaped to STALE regardless of the hold. See [docs/pr-fix-recovery-policy.md](./docs/pr-fix-recovery-policy.md). |
| `DISPATCH_OBSERVABILITY_STRANDED_ASSIGNMENT_MS` | No | Age threshold for the read-only `GET /api/observability` snapshot (#1252): known-age `agent/*` assignments with no observed Lease/AgentWork execution past this age count as aged un-picked-up (default 1800000 = 30m, clamped 1m–24h). Assignments without persisted age evidence stay `unknown` and are never reported aged. See [docs/observability-snapshot.md](./docs/observability-snapshot.md). |
| `DISPATCH_GROOMING_STALL_INTERVALS` | No | Groomer stall window for the A14 starvation signal (#1420): N groomer intervals (`DISPATCH_GROOMER_INTERVAL_MS`) without a successful applied grooming run, while `DISPATCH_QUEUE_ADMISSION_MODE=enforce` withholds ready work, arms the alert (default 2, clamped 1–24). The stall never bypasses enforcement; it names the outage and the impacted-ready count. See [docs/observability.md](./docs/observability.md) §4.8/§6. |
| `DISPATCH_METRICS_ENABLED` | No | Opt-in Prometheus text exposition of the observability catalogue at `GET /api/metrics` (#1255): strict `=== "true"`, default off (404 while disabled). Read-only, maintainer tier only. See [docs/observability-packaging.md](./docs/observability-packaging.md). |
| `DISPATCH_COURIER_ADMISSION_URL` | No | Operator-configured Courier HTTP admission endpoint (#1537, e.g. `https://courier.internal/v1/contributions`; Courier #708 wire contract). http(s) URLs only. Never derived from request data; fetch refuses redirects, so a credential-bearing request cannot be bounced elsewhere. See [docs/external-contributions.md](./docs/external-contributions.md). |
| `DISPATCH_COURIER_ADMISSION_TOKEN` | No | Server-side bearer credential for the admission endpoint (#1537). Never logged, stored, or returned; every diagnostic is token-redacted before it reaches a log, the ledger, or a response. |
| `DISPATCH_COURIER_ADMISSION_NAMESPACES` | No | Approved Courier namespaces for submission (#1537), comma/newline separated. Fail-closed: unset or empty disables submission; a request outside the list is a 400. |
| `DISPATCH_COURIER_ADMISSION_TIMEOUT_MS` | No | Per-attempt timeout on the admission POST (#1537) (default 30000, floored at 1000 and capped at 2147483647, normalized to whole milliseconds). A timeout is `uncertain` delivery, retried later with the original idempotency key. |
| `DISPATCH_COURIER_READ_TOKEN` | No | Read-only bearer credential for Courier lifecycle status reads (#1538, `GET /v1/contributions/<run>` on the admission surface; Courier's `contributeAPI.readKeySecret`). The admission token never authenticates reads and this token never admits. Unset disables tracking with a named "tracking unavailable" answer; submission is untouched. Never logged, stored, or returned; diagnostics stay token-redacted. |
| `DISPATCH_COURIER_TRACKING_STALE_MS` | No | Age after which non-final tracking evidence reports `stale` on the stored-evidence projection (#1538) (default 900000 = 15m, clamped 30s–24h). Final evidence (published/completed/failed/expired) never goes stale. See [docs/external-contributions.md](./docs/external-contributions.md). |

Resolution order: `DATABASE_URL` > `DISPATCH_DATABASE_URL`. `DISPATCH_AGENT_TOKEN` for agent API bearer auth.

### Label Conventions

Labels follow a `category/value` pattern:

- **Status**: `status/backlog`, `status/ready`, `status/in-progress`, `status/in-review`, `status/blocked`, `status/done`
- **Owner**: `owner/*` (e.g., `owner/alice`); Board owner filtering is label-based and does not use GitHub assignees
- **Agent**: `agent/*` (e.g., `agent/alpha`); Board agent filtering is label-based and does not use AgentRun names, configured agents, or GitHub assignees
- **Project**: `project/*` (e.g., `project/k8s`)
- **Note:** `project/*` labels are **optional** and not required for the Projects view. Projects groups issues by repository by default.
- **Priority**: `priority/p0` through `priority/p3`
- **Type**: `type/bug`, `type/feature`, `type/chore`, `type/research`, `type/security`

#### Label hygiene

`.github/labels.yaml` is the source of truth for managed labels. The label-sync
workflow (`.github/workflows/label-sync.yaml`) keeps the repo in sync with it.

- **Umbrella labels are allowed; per-attempt / per-model variants are not.**
  `blocked/infra` is the single managed label for infrastructure-blocked work.
  Do NOT create `blocked/infra-attempt/<N>` or `blocked/infra-model/<name>`
  labels: an external emitter (bridge / pr-followup path) used to write a fresh
  one per failed GHA attempt, accumulating ~95 dead labels that polluted every
  kanban label filter, repo add-label call, and audit view (#916).
- The label-sync workflow prunes exactly the `blocked/infra-attempt/*` and
  `blocked/infra-model/*` shapes (on push to main touching the label files and
  on a weekly schedule) and keeps the `blocked/infra` umbrella.
- If you need to distinguish infra failure modes, encode them in the issue
  body / audit log, not in a new label. A single repo failure mode does not
  need N unique identifiers.


### Issue Execution Lane Classification

Dispatch classifies issues into three execution lanes:

- **NORMAL**: Concrete, scoped, testable implementation work suitable for a standard worker. Examples: bounded frontend/backend fixes, documentation, tests, CI/lint, release/version drift, dependency updates, concrete follow-up issues with clear acceptance criteria.
- **ESCALATED**: Requires higher-judgment model support (may be GPT-5.5, Claude Opus, GLM-5.1, or another provider). Examples: architecture/security/API/auth boundary design, database/schema migration strategy, distributed/cross-service design, ambiguous product behavior, broad refactor planning, RFC/design/alternatives decisions, audit parent decomposition.
- **BACKLOG**: Not actionable yet — placeholder, missing enough detail, or a parent/umbrella item that hasn't been decomposed into concrete work.

Each classification stores: `lane`, `confidence` (`high`/`medium`/`low`), `reason`, and `model/source`. A full history of classifications is maintained in the `IssueLane` table.

**Routing rules:**
- Do NOT route to ESCALATED only because labels include `needs-escalation`, legacy `needs-gpt`, `escalated`, or `priority/p1`.
- DO route broad audit parent/umbrella issues to ESCALATED for decomposition/design unless already decomposed.
- If the issue has clear acceptance criteria, prefer NORMAL.
- If confidence is low and the issue is not actionable, choose BACKLOG.

**API endpoints:**
- `GET /api/issues/[issueId]/lane` — get the current lane classification for an issue
- `POST /api/issues/[issueId]/lane` — classify or reclassify an issue (body: `{ force?: boolean, model?: string, classification?: Record<string, unknown> }`). Omit body to return current lane; provide `classification` to set it directly; use `force` to bypass lazy evaluation.

**Agent queue integration:**
- Agent queue endpoint (`GET /api/agents/[agentName]/queue`) accepts a `lane` query param to filter by lane.
- By default, BACKLOG issues are excluded from the normal agent queue.
- Grooming admission (`DISPATCH_QUEUE_ADMISSION_MODE`, #1065): in `audit`/`enforce` each issue item carries an `admission` decision with machine-readable reason codes; in `enforce` withheld ready issues are left out (`?includeWithheld=true` lists them with `claimable: false`). PR-fix items are never gated. Operators admit an issue explicitly with `POST /api/issues/[issueId]/admission-override` (`DELETE` clears it); operator auth only (OIDC, basic, or auth disabled), agent bearer tokens get 403. A bare `status/ready` label is not an override.

**Sync integration:**
- The sync pipeline can optionally classify lanes after syncing issues. Classification failures default to NORMAL and do not break the sync.

### GitHub Permissions Required

For read-only automation visibility:
- `metadata:read`, `contents:read`, `actions:read`, `pull_requests:read`, `packages:read`

For control actions (rerun, dispatch):
- `actions:write`

## Code Standards

1. **No agent-specific names in generic docs** - Use generic patterns like `agent/*` not specific agent names
2. **Prisma schema** - Keep relations strict; do not make foreign keys nullable to hide bugs
3. **API routes** - Return appropriate HTTP status codes; use JSON for responses
4. **Error handling** - Use `error instanceof Error` pattern; provide meaningful error messages
5. **Validation** - Validate inputs before database operations
6. **No commit of secrets** - Never commit `.env` files, `node_modules`, `.next`, or build output

## Prisma Notes

- Schema is in `prisma/schema.prisma`
- Local dev: `db push` (push schema without migrations)
- Production: `prisma migrate deploy` runs automatically on container startup
- binaryTargets includes `linux-arm64-openssl-3.0.x` for Debian bookworm-slim runtime

## Docker

- Base image: `node:26-bookworm-slim`
- OpenSSL and ca-certificates installed in builder stage for Prisma generation
- Runtime image installs same packages for Prisma client operation
- Multi-stage build: deps → builder → runner

## GitHub Actions CI

- `.github/workflows/image.yaml` builds and publishes to GHCR
- Trivy scanning is advisory only (`continue-on-error: true`)
- Lint/typecheck blocks CI; must pass
- Push to `main` creates `main` and `sha-<shortsha>` tags

## Common Issues

### Prisma client fails to load
- Ensure `npx prisma generate` has run during build
- Check OpenSSL is installed in the image
- Verify correct binaryTargets for the runtime

### DATABASE_URL not found at build time
- Next.js static generation runs at build time; Prisma initializes lazily
- The error appears during build but does not block it; runtime needs the env var

## File Structure

```
src/
  app/
    api/
      agents/[agentName]/   # next-task, tasks/report, queue, heartbeat, active-work
      agent-work/           # start, checkpoint, finish, operator release
      agent-runs/           # legacy run ingestion
      audit/                # audit log read
      automation/           # sync, runs, workflows, events, repos
      health/               # health check
      issues/               # listing, move, claim, unclaim, unassign, status, groom, lane, actions, reconcile, refresh, prune-closed, untriaged, webhook
      observability/        # read-only standalone signal snapshot (#1252)
      pr-fix-queue/         # enqueue, queued, mark
      pr-followup/          # sync, webhook
      repos/                # repository config
      sync/                 # issue sync (+ scheduled)
    automation/             # automation UI
    board/                  # Kanban board (page.tsx server, kanban-board-client.tsx client)
    projects/               # project view
    agents/                 # agent activity page
  components/
    kanban-board.tsx        # board DnD context, auto-refresh, move logic
    issue-card.tsx          # card + ⋮ assignment/groom dropdown
    kanban-column.tsx       # droppable column
    filter-bar.tsx          # board filters
  lib/
    prisma.ts               # Prisma client singleton
    github.ts               # GitHub label/comment API helpers
    auth.ts                 # authorizeRequest, getAuthorizedActor (bearer/basic/oidc)
    lease.ts                # Lease TTL, upsert, release, resolveActiveWork
    issue-lifecycle.ts      # IssueLifecycleEvent taxonomy + idempotent recorder
    agent-work.ts           # AgentWork start/checkpoint/finish, stale recovery
    assignment-conflicts.ts # label conflict analysis (agent/owner add/remove)
    kanban.ts               # getIssuesByStatus, getIssueStatus
    client-auth.ts          # authedFetch (browser → API, session-aware)
    version.ts              # version label for header
  types/index.ts            # Issue, StatusLabel, BOARD_COLUMNS, label helpers
```

### Subsystem Map

Cross-cutting concerns and where they live. Read these first when working in that area.

| Concern | Files |
|---|---|
| Issue status movement (board drag) | `components/kanban-board.tsx` (client move), `app/api/issues/move/route.ts` |
| Agent claim / unclaim (lease + status) | `app/api/issues/claim/route.ts`, `app/api/issues/unclaim/route.ts`, `lib/lease.ts` |
| Assign / unassign (label-only, no lease) | `app/api/issues/actions/route.ts`, `app/api/issues/unassign/route.ts`, `lib/assignment-conflicts.ts` |
| AgentWork lifecycle | `app/api/agent-work/route.ts`, `app/api/agent-work/{start,checkpoint,finish}/route.ts`, `lib/agent-work.ts` |
| Fenced capacity handoff (#1256) | `app/api/issues/capacity-handoff/route.ts`, `lib/issue-capacity-handoff.ts`, `lib/capacity-handoff.ts`, `lib/issue-handoff-settlement.ts` (durable replay, #1262), `lib/pr-fix-queue/report-resolution.ts` (report resolver), `lib/lease.ts` (claim token), [docs/capacity-handoff.md](./docs/capacity-handoff.md) |
| Terminal no-PR conclusion park (#1506) | `lib/no-pr-conclusion.ts` (fingerprint + ledger + modes), `app/api/agents/[agentName]/tasks/report/route.ts` (park on terminal implement reports), `lib/agent-queue-fetch.ts` (withhold filter), `app/api/issues/claim/route.ts` (409 gate + force discharge), `app/api/issues/status/route.ts` + `app/api/issues/move/route.ts` (operator clear), `app/api/issues/[issueId]/no-pr-conclusion/` (inspect/clear), [docs/no-pr-conclusion-park.md](./docs/no-pr-conclusion-park.md) |
| Repeated blocked-settlement park (#1562) | `lib/blocked-external-park.ts` (descriptor + counter + ledger + modes), `app/api/agents/[agentName]/tasks/report/route.ts` (count + park on blocked implement reports, clear on fresh outcomes), `lib/agent-queue-fetch.ts` (withhold filter), `app/api/issues/claim/route.ts` (409 gate + force discharge), `app/api/issues/status/route.ts` + `app/api/issues/move/route.ts` (operator clear), `app/api/issues/[issueId]/blocked-external/` (inspect/clear), [docs/blocked-external-park.md](./docs/blocked-external-park.md) |
| Escalation lane transfer (#1917) | `lib/escalation-outcome.ts` (the bounded brief + the `escalation-outcome:1` capability), `lib/escalation-target.ts` (the operator target configuration), `lib/escalation-handoff.ts` (the durable hand-off: the recoverable transfer state, the brief, and the consumption mark), `lib/escalation-transfer.ts` (the transfer: the ownership proof, the fencing, the resume), `app/api/agents/[agentName]/tasks/report/route.ts` (the `escalated` outcome), `app/api/issues/claim/route.ts` (the consumption mark), `lib/agent-queue-fetch.ts` (the brief transport, scoped to the destination identity, plus the deferral when a brief cannot be loaded), [docs/escalation-lane-transfer.md](./docs/escalation-lane-transfer.md) |
| External contribution requests (#1537) + lifecycle tracking (#1538) | `lib/courier-admission.ts` (operator config + credential-bounded HTTP client), `lib/external-contribution.ts` (persist-before-network ledger + exactly-once state machine), `lib/courier-tracking.ts` (read-only status client, separate read token), `lib/external-contribution-tracking.ts` (identity-bound observations, expired-vs-completed, bounded refresh), `lib/external-contribution-view.ts` (shared projection), `app/api/external-contributions/route.ts` (POST submit + GET listing), `app/api/external-contributions/[id]/` (stored read), `app/api/external-contributions/[id]/refresh/` (bounded refresh), `app/contributions/` (operator UI page + client, #1539 — consumer of the four routes, no new write path), [docs/external-contributions.md](./docs/external-contributions.md) |
| Worker ownership capability + derived states (#1251) | `app/api/agent-work/ownership/route.ts` (register/renew/disposition), `lib/worker-ownership.ts`, `lib/ownership-state.ts` (derivation), `lib/ownership-inspect.ts`, `app/api/issues/[issueId]/ownership/` + `app/api/issues/ownership/` (operator inspect), [docs/worker-ownership-capability.md](./docs/worker-ownership-capability.md) |
| Rebase-only intake contract (#1532) | `lib/rebase-intake.ts` (scope + capability parsing, acknowledgment), `app/api/agents/[agentName]/next-task/route.ts` (400 rejections, `intake` acknowledgment, REBASE capability gate), `lib/agent-queue-fetch.ts` (rebase-only queue read), `lib/agent-task.ts` (`intake` field), `lib/pr-fix-queue/lane-admission.ts` (worker pool + concurrency-1 admission), [docs/rebase-only-intake.md](./docs/rebase-only-intake.md) |
| Ownership reconciliation + §8.7 release intents (#1254) | `lib/ownership-reconciliation.ts` (ladder + Phase A/B/C + supersede), `OwnershipReleaseIntent`/`OwnershipReconcileCandidate` (schema), claim-route barrier (409 while intent pending) + lease-before-remote-add, [docs/ownership-reconciliation.md](./docs/ownership-reconciliation.md) |
| Stale acknowledged hand-out release (#1840) | `lib/pr-fix-queue/attempt-writer.ts` (advisory attempt-scoped writer state: settled / settling / live / unknown — generation-level telemetry, never receipt-bound settlement proof), `lib/pr-fix-queue/requeue.ts` (operator release of a `QUEUED` handed-out row: requires `confirmWriterDead`, CAS-pins the generation, dispatch stamp and hand-out/receipt arrays, and binds the confirmation to an opaque snapshot fingerprint of that hand-out state), `lib/pr-fix-queue/shared.ts` (the shared hand-out predicate behind the release gate and the QUEUED release button), [docs/pr-fix-recovery-policy.md](./docs/pr-fix-recovery-policy.md) |
| Successor evidence reconciliation at hand-out (#1922) | `lib/pr-fix-queue/successor-reconciliation.ts` (the pure decision and the forge reads: issue / defer / dispose), `app/api/agents/[agentName]/next-task/route.ts` (the gate before the hand-out, the baseline re-anchor in the hand-out write, the already-addressed disposition), `lib/pr-fix-queue/review-reconciliation.ts` (the standing-finding and withdrawal rules), [docs/pr-fix-recovery-policy.md](./docs/pr-fix-recovery-policy.md) |
| Auth & audit actor identity | `lib/auth.ts` (`authorizeRequest`, `getAuthorizedActor`) |
| Sync-pipeline arm state (#1255) | `lib/sync-pipeline.ts` (declaration + arm-state resolution), `lib/observability-signals.ts` (derivation), `lib/observability-alerts.ts` / `lib/observability-export.ts` (consumers) |
| Lifecycle event stream (claim/status evidence, #1202) | `lib/issue-lifecycle.ts`, `docs/issue-lifecycle-events.md` |
| Standalone observability snapshot (#1252) | `app/api/observability/route.ts`, `lib/observability-signals.ts` (pure derivation + allowlists), `lib/observability-snapshot.ts` (read-only collector), `docs/observability-snapshot.md` |
| Board UI component tree | `app/board/page.tsx` → `kanban-board-client.tsx` → `components/kanban-board.tsx` → `components/issue-card.tsx` |
| App shell / header / nav | `app/layout.tsx` |
| Label & status constants | `types/index.ts` (`BOARD_COLUMNS`, `StatusLabel`, `AGENT_PREFIX`, `OWNER_PREFIX`) |

## Health Endpoint

`GET /api/health` returns:
```json
{
  "ok": true,
  "database": "ok",
  "version": "0.1.13"
}
```

Returns 503 if database is unreachable.

## Agent Workflow Contract

The detailed worker API and lifecycle contract lives in
[.agents/skills/dispatch-worker-contract/SKILL.md](.agents/skills/dispatch-worker-contract/SKILL.md).
Load it before changing agent queue, auth, task execution, reporting, or worker
lifecycle behavior. It is normative for those areas.

### Source of Truth

GitHub Issues and PRs remain authoritative; Dispatch's Postgres is a cache, not a replacement source of truth. See the worker-contract skill for the full operational rules.

## Filing issues for the autonomous loop

Issues here are picked up by an autonomous coding loop (dispatch → foreman), and two
parts of the body feed deterministic reviewer rails. Agents filing issues in this repo
must include both.

**1. State the ask in one imperative sentence.** The reviewer quotes it verbatim to
prove it actually read the issue. If it can only paraphrase, its GO is demoted to NO-GO
unless the rail below vouches — costing a revision cycle and an escalation review.

**2. Name the concrete file paths the fix is expected to touch** (backticks are fine).
The scope-overlap rail vouches for a diff that touches a named file, and that vouch is
what survives a paraphrased ask.

Name only paths you are confident about. An issue that names files the diff does *not*
touch is read as scope drift and also gets the change rejected — so when unsure, name
none rather than guessing.

## Source comments

- Prefer clear names and straightforward code over explanatory comments. Omit comments that merely narrate what the code does.
- Keep each inline implementation comment to one concise line by default. Explain the non-obvious why, not the what; do not evade the limit with an overlong line or consecutive one-line comments.
- Use multiple lines only when needed for a complex algorithm, non-obvious invariant, security constraint, compatibility requirement, or external protocol behavior. Preserve public API documentation, required docstrings, license headers, and machine-readable directives.
- Keep issue history, PR review discussions, prior implementation narratives, and agent reasoning out of source comments; put durable explanations in appropriate documentation.
- While editing code, remove redundant comments and shorten verbose comments in the affected area. Preserve meaningful warnings, invariants, and directives; do not expand the diff into unrelated cleanup.
- Before opening or updating a PR, inspect added and modified source comments and remove or shorten unnecessary prose. Review comment quality semantically, not by mechanically counting lines.
