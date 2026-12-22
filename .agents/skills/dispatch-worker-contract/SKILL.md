---
name: dispatch-worker-contract
description: Review Dispatch changes to agent task APIs, queue ordering, authentication, worker execution, task reporting, idempotency, and lifecycle/state transitions.
---

## Agent Workflow Contract

This section is the source of truth for how any worker or harness interacts with Dispatch. It supersedes all prior workflow guidance.

### Canonical One-Task Worker Loop

Every agent heartbeat follows this loop:

> `normal` is not a built-in lane ID. It works because this deployment maps it
> through `laneAliases` (`normal` → `local`) in `DISPATCH_LANE_CONFIG_JSON`. The
> shipped defaults are `default` and `backlog`, so an unaliased deployment must
> use a configured lane ID or `next-task` returns HTTP 400.

1. **`GET /api/agents/{agentName}/next-task?lane=normal`** (bearer-auth required). Returns exactly one `AgentTask`. If idle (`shouldRun: false`), stop immediately — do not start the model.
2. **Execute exactly one task.** The task type determines what to do (see Task Types below).
3. **`POST /api/agents/{agentName}/tasks/report`** (bearer-auth required). Report the outcome, then stop.

```python
def heartbeat(agent_name, dispatch_url):
    # WORKER_BEARER_TOKEN is a client-side secret containing this agent's
    # bound token provisioned through the server's DISPATCH_WORKER_TOKENS map.
    auth = {"Authorization": f"Bearer {WORKER_BEARER_TOKEN}"}

    # Step 1: fetch next task (auth required)
    task = get(
        f"{dispatch_url}/api/agents/{agent_name}/next-task?lane=normal",
        headers=auth,
    )

    # Step 2: idle check — stop before model work
    if not task["shouldRun"]:
        return

    # Step 3: execute exactly one task
    result = execute(task)

    # Step 4: report outcome (auth required)
    post(
        f"{dispatch_url}/api/agents/{agent_name}/tasks/report",
        headers=auth,
        json={"taskType": task["type"], "outcome": result["outcome"], **result["metadata"]},
    )

    # Stop
```

**Optional preflight sync:** Agents may call `POST /api/sync` before fetching their next task to refresh Dispatch's issue cache. This is a best-effort, out-of-band operation — not required for the worker loop and not something agents depend on before every task. Sync failures should be logged as freshness warnings and must not block task execution.

### Auth Requirements

Both `next-task` and `tasks/report` require bearer authentication. Worker processes must use a token bound to their own agent through the server's `DISPATCH_WORKER_TOKENS` setting (`agentName:token` pairs). In the examples below, `WORKER_BEARER_TOKEN` is a client-side secret containing that agent's bound token; it is an example variable name, not a Dispatch server setting. `DISPATCH_AGENT_TOKEN` and its `DISPATCH_MAINTAINER_TOKEN` alias are maintainer-tier credentials with full rights, not the normal worker credential.

```bash
# Fetch next task
curl -s -H "Authorization: Bearer $WORKER_BEARER_TOKEN" \
  "$DISPATCH_URL/api/agents/$AGENT_NAME/next-task?lane=normal"

# Report outcome
curl -s -X POST -H "Authorization: Bearer $WORKER_BEARER_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"taskType":"implement","outcome":"pr_opened","repoFullName":"org/repo","issueNumber":42,"pullRequestUrl":"https://github.com/org/repo/pull/50"}' \
  "$DISPATCH_URL/api/agents/$AGENT_NAME/tasks/report"
```

### Task Types

The `next-task` endpoint returns one of three task types:

| Type | `shouldRun` | Description |
|------|-------------|-------------|
| `idle` | `false` | No work available. Stop immediately — do not start the model. |
| `implement` | `true` | Work exactly one GitHub issue. Open or update one PR, then stop. |
| `followup-pr` | `true` | Update exactly one existing PR with requested changes, then stop. |

### Intake contract (`work_scope`, `capabilities`)

`GET /api/agents/{agentName}/next-task` accepts three intake parameters. A client declares what it can execute, and Dispatch answers with an acknowledgment.

- `work_scope`: only `rebase-only` exists in contract version 1. A client sends it only together with `work_scope_version`. A repeated scope parameter and a scope value over 64 characters are refused.
- `work_scope_version`: only `1` exists in contract version 1.
- `capabilities`: comma-separated `<name>:<version>` tokens. The known capabilities are `rebase-executor` version 1 (proof the client executes the mechanical-rebase contract), `pr-ownership-evidence` version 1 (#1569, requests the versioned `ownership` evidence block on a `followup-pr` task), and `rebase-model-executor` version 1 (#1674, advertises the model-assisted rebase execution contract; a model-required item is granted only when the operator also lists the agent in `DISPATCH_REBASE_MODEL_AGENTS` and the parent issue is not escalation-classified at the locked issuance read), and `escalation-outcome` version 1 (#1917, advertises the client-side contract for reporting the `escalated` outcome; a poll that declares it is granted it ONLY when this deployment has a usable escalation target (a configured target whose lane is claimable): verdict `{ name: "escalation-outcome", requested: 1, granted: true }`, otherwise `{ name: "escalation-outcome", requested: 1, granted: false, reason: "not-configured" }` and the peer must keep its own blocked fallback; a poll that never declared it keeps every other behavior unchanged). A granted `rebase-model-executor:1` only authorizes Dispatch's half: the client must also create its model resolver only for a hand-out carrying an affirmative per-hand-out `rebaseModel` grant, so a peer enabled from local config alone is not compatible with this contract. A declaration is proof that the client implements that client-side execution contract. The declaration is bounded at 512 characters and 16 tokens. An empty element in the list is ignored.

A rejected declaration returns HTTP 400 before any queue read: an unknown `work_scope`, a scope without a version, a version without a scope, an unsupported scope version, a repeated scope parameter, a scope value over the size limit, a malformed capability token, a capability name declared twice, a declaration over the size limit, and a `rebase-only` request without a granted `rebase-executor:1` capability. An unknown capability name or version is not an error. It grants nothing and never broadens the queue.

A client that declared a scope or a capability receives an `intake` acknowledgment on the task: `{ version: 1, scope: "rebase-only" | null, scopeEnforced: true, capabilities: [{ name, requested, granted, reason? }] }`. A client that declared nothing receives no `intake` field, so an ordinary consumer sees the same response as before.

A client that requested the `rebase-only` scope and receives NO `intake` acknowledgment talks to a server that does not support the contract. That client must not execute the task the server returned, and it must not poll again in a loop. A client that declared nothing expects no acknowledgment, and its task is unchanged.

In the `rebase-only` scope the poll serves only queued items whose dispatched lane is `REBASE`. It never serves ordinary PR-fix work, never materializes linked-PR work, and never serves issue implementation work.

A client that receives a REBASE hand-out it cannot execute declines it with `outcome: "capacity-exhausted"`, the issued `prFixItem: { id, generation, handoutToken }` token, and a `capacity` identifier that names the incapable executor. Dispatch fences the release to that exact receipt and generation. It removes only the reporting agent's receipt, hand-out, and ack, keeps the item QUEUED at the same generation, spends no retry budget, and records a capacity-scoped cooldown bounded by `DISPATCH_CAPACITY_COOLDOWN_MS` (default 15m). Never fabricate completion, never reset a generation, never clear another writer's hand-out, and never create a new attempt to work around an incompatibility.

See [docs/rebase-only-intake.md](../../../docs/rebase-only-intake.md) for the full client-facing contract.

### PR-fix lanes (`prFixItem.fixType`)

A `followup-pr` task names the queued item's lane in `prFixItem.fixType`. The task's `reasons` carry the full contract for the item; `fixType` is the branch key that lets a worker pick the lane without parsing prose. `fixType` is the DISPATCHED lane (the stamped `attemptType`, falling back to the row's current type for pre-stamp rows) — the same value settlement keys on — not the row's mutable type, so a mid-attempt re-observation cannot change the lane a live attempt runs and settles as. The stamp is written only by the hand-out issuance itself (atomically with the hand-out record), so it never names a lane that no issued hand-out backed.

For `REBASE` the one-attempt bound is enforced server-side, not only in prose (#1327): `next-task` hands out at most one live rebase at a time across all PRs (concurrency 1, no fan-out; a live hand-out gates the lane until it settles or the reclaim sweep clears it — a hand-out whose acking agents show no liveness evidence past `PR_FIX_ACK_LIVENESS_MS` (default 24h) is reclaimable by the dead-owner recovery ladder (#1419), so a worker that acks must keep heartbeating or report to stay protected; deferred candidates are retried next poll, including when the lane's admission lock cannot be taken — a rebase is never handed out unlocked), and a `failed` or give-up `blocked` report on a `REBASE` item settles as a terminal `PARKED` — it is never re-dispatched as a fresh attempt the way other fix types are under the consecutive-stagnation budget (`PR_FIX_MAX_STAGNATION`, #1543). A new dirty episode (a new head) re-opens the item. The lane's worker pool is also enforced server-side when the deployment declares it: `DISPATCH_REBASE_AGENTS` (comma or whitespace separated agent names) restricts `REBASE` hand-outs to that local-only pool; an agent outside the pool never receives a REBASE hand-out (unset or empty is fail-closed — no agent is eligible and the lane stops dispatching until the operator declares the pool; a bare `*` value is the explicit unrestricted opt-in). Lane eligibility is the mechanical pool UNION the dual-role pool `DISPATCH_REBASE_DUAL_ROLE_AGENTS` (#1701): a listed name gains REBASE hand-out eligibility without the dedicated-executor claimant exclusion (the name need not be in `DISPATCH_REBASE_AGENTS`; the `human-owned` claimant arm still applies), and a bare `*` there is the same unrestricted opt-in. A REBASE hand-out also needs the polling client to declare the `rebase-executor:1` capability in that same request (#1532): the pool names agents, and an allowlisted name alone does not prove the client can execute a mechanical rebase. A poll without the declaration defers the candidate, the item stays QUEUED for a capable poll, and ordinary fix work is untouched.

| `fixType` | Contract |
|-----------|----------|
| `REBASE` | Mechanical rebase lane (#1327). Rebase the PR branch onto its base and reconcile conflicts **mechanically only**: lockfiles, version strings, import order, doc indexes, adjacent non-overlapping hunks, and comment-only overlaps where one side is a strict subset. Never edit the same logic on both sides, never merge, never open a PR. Push with `--force-with-lease`, then run the repo's bounded typecheck — an unfixable error in a file this PR touches means the rebase was not mechanical. On **any** semantic conflict, report `outcome: "blocked"` with `blockReason: "human_decision"`, the conflicting files, and why the conflict is not mechanical; do not resolve it yourself. One attempt per dirty episode: do not retry. |
| `MERGE_CONFLICT` | Pre-#1327 merge-conflict items. Same mechanical walls as `REBASE` — rebase onto the base, reconcile mechanically only, push with `--force-with-lease`, bail to a human on a semantic conflict — but a legacy item's stored reason can be a one-liner, so follow the walls above rather than the item's wording. |
| `CI_FAILURE`, `REVIEW_FEEDBACK`, `OTHER` | Ordinary requested changes on the PR. A `REVIEW_FEEDBACK` hand-out whose PR is also `CONFLICTING` carries `mergeConflict: { observedHeadSha, flaggedAt }` (#1689) and appends a rebase-before-review-fixes instruction to `reasons`: rebase the branch onto the live base and push with `--force-with-lease` BEFORE applying the review fixes. The flag rides ordinary review work only — a `REBASE` hand-out never carries it. |

### Ownership evidence (#1569)

A `followup-pr` task carries an `ownership` block **only** when the poll declared and was granted `pr-ownership-evidence:1`: `{ contract: 1, owningLane, originalClaimant, provenance, prAuthor? }`. An un-negotiated poll never sees that block; the original claimant additionally rides on **every** hand-out as the additive inline fields `prFixItem.originalClaimant` (always present on a shipped hand-out) and `prFixItem.claimantSource` (present when a source was recorded), so a gate-enforcing consumer that never negotiated still receives the evidence (#1582).

- `originalClaimant` is the identity that originally owned the work (live Lease → single `agent/*` label → single `owner/*` label → a durable work record tied to THIS PR (#1838/#1844 fallback: a `Lease`/`AgentWork` row whose `prUrl` is this PR — survives claim release; uncorrelated issue claim history never resolves) → PR author when no issue is linked). It is never a hand-out recipient, and a lane re-classification never transfers it.
- `owningLane` is the queue ROW's lane, not the dispatched lane (`prFixItem.fixType` names the dispatched lane).
- `provenance` records why the value is what it is, including the failure states `missing`, `ambiguous`, and `legacy` (a row predating the contract) and the `work-record` fallback. `legacy` on a claimant-bearing row still dispatches, and the value set is descriptive and open: read `originalClaimant`, not `provenance`, to decide ownership — a provenance value a consumer does not know cannot change that decision, because both failure states always carry a null claimant.
- A row whose claimant is unresolved is never auto-handed out, in every mode of `DISPATCH_PR_FIX_OWNERSHIP_MODE` (`enforce` is the default). Recovery is re-ingestion, an operator requeue, or `POST /api/pr-fix-queue/claimant` (maintainer tier), including `action: "clear" | "transfer"`; #1695 label-cache writers also auditably invalidate stale `agent-label` claimants. The ownership gate applies to every lane, `REBASE` included.
- The ownership block rides on a granted hand-out only. The gate refuses a row with no resolvable claimant in every mode, so a shipped block always names an identity. The queue listing shows the null claimant of a row that still needs recovery. A capability grant is not a promise of a claimant.

Full contract: [docs/pr-fix-ownership-contract.md](../../../docs/pr-fix-ownership-contract.md).

### Report Outcomes

The `tasks/report` endpoint accepts these outcomes:

| Outcome | Meaning |
|---------|---------|
| `pr_opened` | A new PR was opened for the issue |
| `pr_updated` | An existing PR was updated with changes |
| `issue_updated` | The issue was updated (labels, body, etc.) |
| `issue_closed` | The issue was closed |
| `blocked` | Work cannot proceed without external input |
| `failed` | The task failed unexpectedly |
| `no_changes_needed` | No action was required. On an **implement** task this is a terminal no-PR conclusion: Dispatch parks the issue out of queue pickup — unless report carries a PR-fix attempt token, which makes it PR-fix work and parks nothing (#1506, see [docs/no-pr-conclusion-park.md](../../../docs/no-pr-conclusion-park.md)); the response echoes `conclusionPark`. |
| `already_addressed` | A PR-fix attempt whose feedback was already handled — settles the queue item with an optional evidence string (commit SHAs/paths) and no new push (#1121). Still gated on PR merge state; a repeated same-evidence disagreement with an unchanged head reopens via #940 and parks to BLOCKED at the consecutive-stagnation cap (`PR_FIX_MAX_STAGNATION`, #1543). On an **implement** task it is a terminal no-PR conclusion and parks the issue out of queue pickup, unless report carries a PR-fix attempt token (#1506). |
| `already_done` | Implement-only assertion that the work already shipped. Runs the evidence-pinned close policy (#1143); a refused close still records the terminal no-PR park so the issue stops being re-offered (#1506). A successful close supersedes the park. |

The three terminal no-PR outcomes (`no_changes_needed`, `already_addressed` on implement, `already_done`) park the issue in Dispatch only: no GitHub label and no close. The park is issue work: a report that carries a PR-fix attempt token is PR-fix work and parks nothing (the response echoes `conclusionPark: { applied: false, reason: "pr-fix-attempt" }`). A worker-tier report may only park an issue its agent actually owns: the route checks the issue's live GitHub label set for `agent/<bound agent>` before parking, and a report for an issue not live-assigned to the reporting agent parks nothing (`conclusionPark: { applied: false, reason: "not-assigned" }`); the report itself still succeeds. The park ends when the issue title or body is edited, or when an operator clears it (`DELETE /api/issues/[issueId]/no-pr-conclusion`, a status change, a board move, or a maintainer force-claim). A parked issue is refused by `POST /api/issues/claim` with 409 for every non-force claim.
| `handed-off` | The worker accepted the task but handed it to another process; records a neutral terminal run status and preserves supplied issue/PR identity without settling the PR-fix queue. Independent pr-followup sync owns ingestion. |
| `capacity-exhausted` | Explicit recognition that the worker's execution capacity cannot run the handed PR-fix attempt (#1256). Requires the issued `prFixItem` token (including its per-hand-out `handoutToken` receipt) and a `capacity` identifier; releases exactly the issued hand-out without spending repair budget and records a capacity-scoped cooldown. For claimed issue work use `POST /api/issues/capacity-handoff` instead. |
| `escalated` | The worker hit an unresolved design question and hands the issue to the configured escalation identity (#1917). Requires a bounded `escalation` block (`target`, `decisionNeeded`, optional `alternativesConsidered`, `evidence`, `workCompleted`) and the issue coordinates. Dispatch moves the issue to the configured lane and identity, releases the reporting worker's claim, and records the `escalated` lifecycle event; it is a transfer, not a failed attempt: no PR-fix generation advances, no fix attempt is spent, and the issue is not parked for a human. The transfer requires proof of the current claim: the live `agent/<name>` label must name the reporting worker, no other agent may hold a live claim on the issue, and no third `agent/*` label may be present; otherwise the transfer is refused and the report still succeeds. A target that is not configured is refused with HTTP 400 before the run is recorded. |

A worker may report `outcome: "escalated"` only when it genuinely cannot resolve a design question alone: the `escalation` block names an operator-configured target (`DISPATCH_ESCALATION_TARGETS`), the decision that identity has to make, and what the worker already weighed. The target name is matched exactly and must be configured, and the target's lane must be a configured claimable lane, so an unconfigured target is refused with HTTP 400 and leaves no run, no item, and no claimant change. The brief travels with the transferred item: only the escalation identity receives it, in the `escalation` block of whatever its poll returns — the implement hand-out, a followup-pr hand-out for the same issue, or an idle response when the issue cannot be handed out yet — and EVERY next-task response additionally carries `pendingEscalations`, this identity's full unconsumed briefs with issue coordinates, so a destination kept busy with unrelated work still receives the decision (#1918 review) — until that identity claims the item. The brief is loaded by DESTINATION IDENTITY, independently of which task types the poll may receive: a rebase-only poll (which serves no issue work) still carries this identity's brief and pending list, so a destination that polls only in that mode is not left waiting for a decision that never arrives. A transfer that dies half-way stays recoverable: a retried report finishes it, and the idempotency key does not skip it. The destination's `agent/<identity>` label is added BEFORE the reporting worker's is removed, so a transfer that dies mid-write never leaves the item with no `agent/*` label, and the source label is the epoch the recovery reads: an add the row recorded as attempted but never confirmed, with the source label still live, is the transfer's own unfinished work and the retry re-adds it. The recovery is fenced to the assignment epoch its hand-off row records: once the row recorded the destination's landing, an operator who unassigns the destination or hands the item back ends the hand-off, and a replaying report refuses with `assignment-revoked` instead of reinstalling the destination label. Authoritative assignment changes through Dispatch — a claim or assign by an agent other than the destination, the removal of the destination's own `agent/*` label (by the dedicated assignment paths or by a generic label route that clears one), an operator reassign — are recorded against an unconsumed hand-off where they happen: a pending row is marked revoked, an applied row loses deliverability (its completed record stays), so the brief stops and the report retry refuses with `assignment-revoked` instead of reinstalling the destination's labels over the operator's decision; the source agent's own label coming off is not a revocation — the item still sits with the destination, and the resume finishes the removal the row already owes. The resume also derives its destination from the ROW, not the current mapping: a target remapped after the row was written does not re-home the item — the resume finishes the transfer the row authorized, on the persisted identity and lane. An operator who revoked the assignment before the transfer wrote anything ends it as well: the row still owes the source label's removal, so the label's absence is not the transfer's own removal, and the replay refuses with `assignment-revoked`. That refusal is terminal for the report key that produced it: the revocation is stored with the report's dedupe claim, the hand-off row is marked revoked, and later retries of the same key replay the revocation instead of re-running a fresh ownership proof that would transfer the issue again once the operator hands it back; a fresh report (another key) still starts a new transfer. The transfer re-reads that stored answer under the issue guard before it starts anything, so a retry that raced a newer same-identity escalation replays the terminal answer instead of replacing the newer hand-off with its stale brief. The brief is deliverable once the destination's `agent/<identity>` label is on the forge — the hand-off row records that as `incomingApplied` — not only after the transfer's final local transaction, so a transfer whose local completion failed still delivers its decision, and the consumption mark spends only a deliverable hand-off. Deliverability is proven against the LIVE label set, not that flag alone: a destination that no longer holds the issue is not offered the brief again, and a live read that fails defers exactly that issue. The destination's own live claim does not block the retry that finalizes the transfer; a third agent's claim still refuses it. A poll that cannot load a brief does not dispatch the affected issue, because a brief that is never delivered is lost for good as soon as the destination claims the issue and that claim consumes the hand-off: the response names the deferral in `escalationDeferral` (the affected issues when they are known), and the next healthy poll delivers the brief. The deferral also gates PR-fix issuance (#1918 review): a queued PR-fix candidate for a deferred issue is not handed out (it stays QUEUED), and under an unknown affected set no PR-fix candidate is handed out, so a `followup-pr` task is never issued for a deferred issue without its brief; the REBASE-only intake keeps its intended behavior and the deferral gates nothing there. The claim cleanup is fenced to the claim the hand-off row recorded when the transfer started — the live lease row (id + claim token) and the active AgentWork ids — and a resume keeps that recorded fence, so a same-identity retry whose first attempt already released the claim can never delete a fresh claim the destination acquired in between. Never fabricate a decision, never report an escalation for ordinary work, and never use it for a failure or a missing prerequisite — those are `failed` and `blocked`.
Queue-backed `followup-pr` reports must echo the `prFixItem.{id, generation}` token issued by `next-task` on the task. Reports without it still record the AgentRun, but never settle PR-fix queue state — the item stays queued and the report is a no-op against the queue (#1074).

Workers may report `outcome: "capacity-exhausted"` only when a recognized execution capacity is genuinely unavailable, with a non-empty `capacity` identifier (an opaque worker-chosen name, for example a provider/model or runner pool) and the issued `prFixItem: { id, generation, handoutToken }` token. Dispatch fences the settlement to the **exact issued hand-out**: the `handoutToken` is a per-hand-out receipt next-task mints (rotated on every issuance), and the release removes only the reporting agent's receipt/hand-out/ack — other agents' live hand-outs at that generation are preserved, and the hand-out stamps clear only when the last live hand-out is consumed. While the item is still `QUEUED` the attempt token is consumed but the item **stays `QUEUED` at the same generation with the same `fixAttempts` count, branch, and PR identity** — no repair budget is spent and there is no global wait. The suppression is **capacity-scoped**: Dispatch records a bounded cooldown (`DISPATCH_CAPACITY_COOLDOWN_MS`, default 15m, clamped to 1m–6h) for that capacity on that item only. `next-task` requests may declare `?capacity=`; a request whose capacity matches the exhausted one skips the item until the cooldown expires, an unrelated capacity is never suppressed, and a request that declares no capacity conservatively skips cooled items. The capacity is caller-declared trusted *scoping*, never identity: settlement authority comes only from the issued receipt token, the cooldown deliberately does not filter by agent (the same worker with a different, unrelated capacity is legitimately allowed), and lying about a capacity grants nothing beyond re-acquiring work for the capacity one claims to have exhausted. A `capacity_handoff` history row and a `CapacityHandoff` row record the transition. A changed generation, an already-settled status, or a human hold (BLOCKED/PARKED/NEEDS_HUMAN) is never overwritten — the report settles as a no-op. Do not use this outcome for worker-local failures, ordinary errors, or an unrecognized capacity.

For **claimed issue work** the fenced counterpart is `POST /api/issues/capacity-handoff` (bearer-auth; bound workers only for their own agent). The worker presents the `claimToken` that `POST /api/issues/claim` issued on the claim (also surfaced by `active-work` resume context and the MCP `claim_issue` result). A persistent per-issue `IssueMutationGuard` serializes cooperating claim, `upsertLease`, and release mutations under a PostgreSQL advisory lock. Dispatch fences release to that exact claim (agent + lease row + token, verified against live GitHub labels); if ownership changed during verification, cleanup removes only this worker's agent label and never changes status. Human holds (closed/done, any live `status/blocked`, a cached block carrying a `blockedReason`) and changed/missing ownership are refused. The lease remains until remote label cleanup succeeds; then it is consumed, active AgentWork rows are retired with history, an audit row is written, and the same capacity-scoped cooldown applies to issue pickup. Failed cleanup retains the lease and guard so an exact-token retry can resume. An optional `settlementKey` (≤200 chars, #1262) makes the settlement durable and idempotent: the successful release is recorded bound to the exact claim token, and a retry with the same key and original `claimToken` replays the recorded success (`replayed: true`) with zero mutation — even across a held mutation guard after a post-release crash; expired proofs (7-day retention) and keys reused across claim incarnations are refused fail-closed. Guards are persistent and have no automatic timeout: after a process crash, an operator must confirm the process stopped and reconcile live GitHub state before removing one. Branch/PR identity on the lease and work history is retained; nothing is re-pushed and no repair budget exists for issue work. See [docs/capacity-handoff.md](../../../docs/capacity-handoff.md) for the lease/label effects and the GitHub-vs-database consistency boundary.

The report body also accepts an optional `startedAt` — an extended ISO 8601 timestamp with timezone (`Z` or `±HH:MM`), for example `2026-10-03T04:20:58Z` or `2026-10-03T04:20:58.123456+00:00`, marking when the worker began the task. When it parses, is not in the future, and is no more than 24 hours before the report, it is stored as the run's start time so the run records a real duration; missing, malformed, future, or too-old values silently fall back to the report time (never a 400). The raw body value participates in the idempotency payload identity, so an identical-body retry always replays as a duplicate. An accepted `startedAt` is normalized to UTC (`Z`) form when stored and echoed back in the response. The echo reflects re-validation of the current request, so on an idempotent duplicate replay the echoed `startedAt` may be absent even though the original accepted run stored it — for example when an identical-body retry lands more than 24 hours after the reported start (the stored AgentRun is unaffected).

#### Idempotent reporting (optional)

`tasks/report` accepts an optional `idempotencyKey` (opaque string, trimmed, at most 200 characters). When present, `(agentName, idempotencyKey)` uniquely identifies the logical report: a retried request with the same key and the same payload returns the original `agentRunId` (with `duplicate: true`) without creating another `AgentRun` or re-running PR-fix resolution — the stored resolution is replayed when it has been persisted, and while the original report is still completing (or if its persistence failed) the retry receives an explicit `action: "skipped"` resolution instead; side effects are never repeated either way. Reusing the same key with a different payload is rejected with `409`, as is a claim that exists without a recorded result (only possible if the referenced run was deleted). An unexpected persistence failure returns a structured `500` — a worker that retries after it lands in the duplicate branch above. If a referenced `AgentRun` is later deleted, its claim stays behind and further retries with that key return `409`; the recovery is for the worker to proceed under a fresh key, or for an operator to delete the stale `AgentReportDedupe` row. Reports that omit the key keep the current at-least-once behavior. Workers that may crash between reporting and recording the result locally should derive the key from a durable per-run identity (for example `"<work-item-id>:<lifecycle-event>"`); Dispatch treats the value as fully opaque. Keys are persisted in Dispatch's database — do not embed secrets or personal data in them.

### Worker Boundaries

Workers must respect these constraints:

* **Do not merge PRs.** Workers never merge pull requests.
* **Do not groom through external harnesses.** The `groom` task type and `?mode=groom` were retired (#1200). Use the hosted groomer.
* **Do not claim another issue after finishing one task.** Report outcome and stop. The next heartbeat fetches the next task.
* **Report outcome and stop.** Every heartbeat executes at most one task.

### Source of Truth

* **GitHub Issues and PRs remain the source of truth.** Dispatch's Postgres is a cache; do not write back to it as if it were authoritative.
* **Do not rely on GitHub Projects.** The Projects board is deprecated for this workflow — group by repository instead.
* **Do not auto-close issues without explicit evidence of completion.** A green pipeline, merged PR, or human approval is required.

### Failure Modes

* **`next-task` failure:** If the endpoint returns an error, log a warning and stop — do not start the model.
* **`tasks/report` failure:** If reporting fails after execution, log a warning and stop. The work was completed; the report is best-effort visibility.
* **Optional sync failure:** Log as a freshness warning. Never block task execution.
* **`POST /api/issues/claim` returns `409 "Ownership release is pending on this issue"` (#1254):** the ownership reconciler is releasing a previously abandoned claim on that issue and its two-sided release barrier holds every claim until the release settles (typically one sweep tick). Treat this 409 as transient: retry the claim after a short backoff, or pick different work. A maintainer `force=true` claim supersedes the pending intent instead of waiting.
* **Tokens are secrets.** Never log, echo, or persist `DISPATCH_WORKER_TOKENS`, a worker's `WORKER_BEARER_TOKEN`, `DISPATCH_AGENT_TOKEN`, `DISPATCH_MAINTAINER_TOKEN`, or `GITHUB_TOKEN`. Keep maintainer-tier credentials out of ordinary worker processes.

### Auditability

* Label, lane, and issue state changes that go through Dispatch mutation APIs produce AuditLog entries. Operators trace these through `/api/audit`.
* Task execution reports create AgentRun rows via `tasks/report`.

### Legacy APIs

The following endpoints remain available for internal use and backward compatibility but are **not** the primary agent workflow:

* `POST /api/sync` — optional best-effort cache refresh
* `POST /api/agent-runs` — legacy run ingestion (superseded by `tasks/report`)
* `GET /api/issues` — raw issue listing (superseded by `next-task`)
* `GET /api/agents/{name}/queue` — legacy queue endpoint (superseded by `next-task`)
* `POST /api/agents/{name}/heartbeat` — internal sync/reconcile pass; returns
  `touchedIssueUrls: []` because the sync phase is repo-scoped and carries no
  per-issue URL data. `AgentRun.touchedIssueUrls` is URL-only across all
  producers (groomer, task reports, heartbeat); non-`http(s)` entries are
  rejected by `POST /api/agent-runs`. External agent clients should treat the
  heartbeat response's `touchedIssueUrls` as always empty — do not rely on
  the field to surface per-issue URLs from sync passes.

### Detailed Worker Contract

For the detailed worker execution contract (PR fix queue precedence, duplicate PR avoidance, hard completion gates, branch naming conventions, failure response format), see [docs/worker-execution-contract.md](../../../docs/worker-execution-contract.md). This supersedes ad-hoc behavior and applies to all agent workers.

### Generic Harness Loop

For harness-agnostic integration examples (curl, OpenClaw, Codex, Claude Code), see [docs/generic-harness-loop.md](../../../docs/generic-harness-loop.md).

### Worker Cron Prompt Migration

Worker cron prompts have been migrated from GitHub Project board readers to Dispatch queue APIs. For migration details, affected cron jobs, and the deprecation of board-reading scripts, see [docs/worker-cron-prompt-migration.md](../../../docs/worker-cron-prompt-migration.md).

### Release cut process

Dispatch follows semver. Releases are started from **Actions → Manual Release → Run workflow** after notable fixes or features merge.

1. Enter the package version without a `v` prefix (for example `0.5.4`) and operator-focused Markdown release notes.
2. Follow the linked version-bump PR. It auto-merges after the protected branch checks pass.
3. `Publish Release` verifies the two package version files, creates `v<version>` at the merge commit, and publishes the supplied notes.

The tag triggers `Build Dispatch Image`, which publishes `ghcr.io/misospace/dispatch:<version>`. Do not use generated notes; keep the workflow input focused on user-visible fixes, features, and material maintenance.

## Focused review procedure

- Treat this contract as normative for the worker API. Check changed endpoints and state transitions against the exact request/response and failure behavior documented here.
- For auth or queue changes, verify bearer-token tiering and authorization happen before data access or mutation; do not leak agent/GitHub tokens into logs, storage, or responses.
- For task reporting changes, test retries, duplicate/idempotency keys, missing or stale run references, and the distinction between GitHub's authoritative issue/PR state and Dispatch's cached state.
- For worker-loop changes, verify a heartbeat still executes at most one task, does not claim a second issue after finishing, does not merge PRs, and reports the outcome before stopping.
- Prefer contract tests for HTTP status, response schema, auth boundaries, and failure behavior. A green build alone does not establish compatibility with existing workers.
