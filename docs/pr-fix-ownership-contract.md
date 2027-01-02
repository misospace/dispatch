# PR-fix ownership evidence contract (#1569)

## Problem

PR-fix repair work must keep its owning lane and its original claimant, separately from the consumer that receives any given hand-out.

A fresh hand-out recipient never becomes the original claimant. A lane re-classification (for example by a groomer) never transfers existing PR ownership. Dispatch records and exposes this evidence.

Dispatch does not map claimants to lanes or tiers itself. It keeps no client-specific identity list. It never infers identity from prefixes and never special-cases individual names.

## Storage

Each `PrFixQueueItem` gains:

- `claimant` — an identity string.
- `claimantSource` — the provenance of that string.

The `author` column stays as the PR author login. It is a distinct boundary from the claimant.

The `agentHandouts` field stays per-generation receiving consumers. It is another distinct boundary.

## Provenance values and resolution order

At ingestion or materialization, claimant provenance resolves in this order:

1. `lease` — a live, unexpired `Lease` on the linked issue.
2. `agent-label` — exactly one distinct `agent/<name>` label.
3. `owner-label` — exactly one distinct `owner/<name>` label.
4. `work-record` — #1838/#1844 durable fallback: a `Lease` or `AgentWork` work record on the linked issue whose `prUrl` is THIS PR names an authenticated identity tied to the PR. The two record kinds are different evidence (#1844 review): a `Lease` record with a `prUrl` comes only from the operator-reassign carry-over, so it names the agent the operator transferred the PR work to — the owner by an explicit operator act, not necessarily the original publisher, and if the transfer predates ingestion that transferee IS the owner at ingestion; an `AgentWork` record would name the agent an authenticated start act tied to the PR, but no production writer stamps `AgentWork.prUrl` today, so that evidence kind is reserved and the read is defensive. Lease and AgentWork records need the linked issue. A record counts only when its URL VERIFIES as this repository's PR — host, repo and number, in either the html form (`https://github.com/<org>/<repo>/pull/<n>`) or the API form (`https://api.github.com/repos/<org>/<repo>/pulls/<n>`). A URL on another host, a bare PR number without a verifying URL, and another repo's PR are not repo-correlated evidence. Live assignment evidence is transient — an ordinary claim release removes the lease and the `agent/*` label, and #1695 invalidation clears the agent-label-derived claimant with it — but the work record ties the identity to the PR itself, so PR-fix ownership survives normal claim release and a later unrelated claim by another agent (or a human board claim) cannot transfer it. **Execution observations are NOT ownership evidence and never resolve (#1844 re-review):** the observations writer contract carries no claim receipt, fence token, or lease data, and the source contract forbids telemetry from claiming source ownership, so a reporter identity — including a fix-pr worker reporting its own attempt, or a stale observer — is telemetry, not publication authority, and can never bypass the #1615 human-owned classification or manufacture an ambiguity. Observations remain operator-visible telemetry (the maintainer-tier observation listing and the Agents page) as recovery hints for the explicit operator assignment below. Residual recovery gap: current production code stamps neither `prUrl` field on the normal path (the claim, report, and agent-work-start routes do not write it; only the operator-reassign carry-over copies an existing value), so the fallback is dormant today and fires only where such records exist. A row whose only surviving evidence was an execution observation — or whose linked Issue row was pruned — stays unresolved and takes the explicit operator path (`POST /api/pr-fix-queue/claimant` stamp/transfer, or requeue re-resolving from the authoritative records); #1838 stays open until a supported mechanism closes both the producer gap and the observation-only gap. The issue's claim history (`claim` lifecycle events) is NOT ownership evidence: it names who claimed the ISSUE, with no PR/publication/attempt correlation, and never resolves from it (#1844 review). The fallback fires ONLY on a definitive no-live-evidence result: conflicting/ambiguous evidence still parks, two distinct work-record agents tied to the same PR park as ambiguous, an excluded (#1615 rebase-executor) name never resolves, and a failed read records nothing. It is consulted at every resolution point that carries the PR identity (ingestion, materialization, issuance backfill, operator requeue, rebase transfer).
5. `pr-author` — no linked issue; uses the PR author login.
6. `operator` — an explicit operator stamp (recovery path).

Only the recovery endpoint can stamp `operator`.

Failure states:

- `ambiguous` — authoritative sources disagree. Never resolved by preference. Two or more distinct `owner/<name>` labels are a conflict even when a live lease or a single `agent/<name>` label would otherwise resolve: the contradictory owner evidence parks the row, the higher source does not out-vote it. Parks for recovery.
- `missing` — no source resolved.
- `legacy` — the row predates this contract, so `claimantSource` is NULL. Treated like missing.

A recorded claimant is never overwritten or refreshed, with two #1695 exceptions: label-cache writers invalidate stale `agent-label` evidence, pinned on the exact recorded pair, and operator clear/transfer, pinned on the observed claimant and provenance pair. Invalidation runs in every mode and applies to all row statuses, including FIXED: FIXED is a recoverable tombstone (#940/#1218), and requeue re-resolves only while the claimant is NULL. The invalidation is audited in `PrFixHistory` and its note names the invalidated identity (there is no ingestion-time capture note). `operator`, `pr-author`, `lease`, `owner-label`, and `work-record` sources are never auto-invalidated — the work-record fallback exists precisely so a label-cache pass cannot strand the row it resolved from (#1838), and its evidence is a durable work record, not a label; operator clear/transfer remains the override. The operator stamp refuses a row that already carries a claimant (`409`), and a successful stamp is audited in `PrFixHistory`.

## Enforcement at issuance (next-task)

The ownership gate applies to every automatic hand-out: normal, escalation, unfiltered operator poll, and REBASE alike.

Unresolved ownership never authorizes an automatic hand-out, in every rollout mode. The gate logs each refusal with the provenance.

Before refusing, the gate makes one lazy re-resolution attempt from the authoritative records (Lease, labels, the PR-associated durable work records, PR author) and backfills conditionally, only when `claimant` is NULL. That is the bulk recovery path for legacy rows and for rows stranded by a released claim (#1838). The `off` mode does not run this attempt.

Mode env `DISPATCH_PR_FIX_OWNERSHIP_MODE`:

The mode never allows an automatic hand-out of a row with unresolved ownership. Every mode refuses that row. The mode controls only what the system does around the refusal.

- `enforce` — the default. The gate refuses the row and logs the refusal. The issuance-side backfill runs, so a row that the authoritative records can resolve repairs itself on first contact.
- `audit` — the gate refuses the row and logs the refusal with an `AUDIT` marker. The issuance-side backfill runs. Use this mode during a migration to list the rows that still need a claimant.
- `off` — the gate refuses the row and logs the refusal. The issuance-side backfill does not run, so Dispatch writes nothing to the row at hand-out time. An operator repairs the row through re-ingestion, an operator requeue, or the claimant endpoint.

## Recovery paths for an unresolved row

1. Re-ingestion while unresolved.
2. Operator requeue (re-resolves).
3. `POST /api/pr-fix-queue/claimant` with `{ repo, pr, claimant }` — maintainer-only; stamps provenance `operator`. The stamp refuses an existing claimant with `409`.
4. The same endpoint with `action: "clear"` clears to unresolved (idempotently), or `action: "transfer"` overwrites any claimant with provenance `operator`. Both are audited; neither refuses an existing claimant. Input validation still applies: `clear` must omit `claimant` (`400` otherwise) and `transfer` must carry one. A missing row returns `404`. The bounded optimistic loop returns retryable `503`; lock contention exceeding the interactive-transaction timeout surfaces as `500`. Both are retryable by the caller.

## Stale-refusal fence after a resolved mismatch (#1980)

An operator claimant write (stamp or transfer) can remove a lane mismatch. The write decides only on the recorded claimant pair through `evaluatePrFixHandoutOwnership` (previous pair vs. re-read pair); it never reads a wait's diagnostic text. When the gate flips refuse → eligible on a `QUEUED` row, the row gets a fresh attempt generation pinned on status, generation, and the re-read claimant pair, so an in-flight refusal carrying the old generation — including one that writes after the claimant commit but before any wait existed — fails the generation pin instead of stranding the now-eligible claimant. A second claimant write landing between the evaluation and the fence write misses the claimant-pair pin and no-ops; a superseding eligible→eligible write is retried against the fresh pair on both the `QUEUED` and `WAITING_EXTERNAL` branches. The fence is retried on transient errors and is durable: if it still cannot land, the claimant write reports `fenceFailed` (the route answers `503`), and a later transfer — including an eligible→eligible one, which establishes no new flip — recovers the pending fence from the claimant-write audit history. A stamp cannot be retried (it refuses an existing claimant), so a failed stamp fence is completed by a transfer to the same claimant.

`WAITING_EXTERNAL` rows wake only on authoritative wait-time provenance: `markPrFixItem` stamps the stored wait's `ownershipRefusal` with the hand-out ownership arm that refused the row's recorded claimant pair at wait time, and pins that claimant pair on the wait write, so a transfer landing between the gate evaluation and the wait commit no-ops the pinned write instead of recording it against the new pair; the settlement then retries (up to three attempts) against the fresh pair with the refusal stamp recomputed from it while the row is still `QUEUED` at the same generation, and only a genuine generation or status move — or three consecutive lost races — answers `generation-mismatch`. An operator claimant write wakes a marked wait only when its trigger is `cooldown_recheck` and the current pair is eligible — keyed on the marker and current eligibility, not on this write's flip, so a retry after a failed wake completes it. Forge-checkable kinds (`upstream_pr` / `upstream_issue` / `ci_check`) additionally require the underlying live predicate (merged / closed / check_success) to now evaluate `satisfied`; `external_service` names no forge-checkable dependency, so the marker plus current eligibility is itself the recheck that wakes it — a waking is a recheck, not a dependency-satisfaction claim: the requeued worker re-records a wait if the service problem persists, and no attempt is charged. A genuine service dependency is asserted with the `service_ready` trigger, which never wakes on a claimant write. A wait recorded while the gate authorized the claimant pair and no claimant write intervened names a dependency, not a mismatch: its `cooldown_recheck` trigger proves nothing about the flip, so it stays held until `reactivateDueExternalWaits` at `retryAt`, with eligibility rechecked at hand-out. The same holds when no dispatch is recorded at all: with no dispatch-time pair there is no proof the refusal caused the wait, so `markPrFixItem` stamps `ownershipRefusal` in that case only for forge-checkable kinds, whose wake independently proves the dependency; an `external_service` wait recorded with no dispatch is never stamped, and a wait-time refusal alone does not wake it. A claimant write landing after the dispatch a wait settles is a second stale-proof: `markPrFixItem` stamps `staleDispatchRefusal` only when the dispatch-time pair — the pair recorded at hand-out issuance, gate-evaluated and pinned on the append — was refused and the gate now authorizes the current pair; for rows handed out before that record existed, the earliest claimant-write audit entry after `dispatchedAt` (transfer / clear / stamp; a stamp lands only on a NULL claimant, whose pair the gate always refuses) is the legacy fallback witness, so an eligible dispatch followed by eligible → refused → eligible flips during the work proves no causation and marks nothing, and a genuine dependency wait is preserved. A first entry whose previous pair refuses is ambiguous — it may have landed between the dispatch stamp and the confirming re-read, after which a later eligible pair was issued — so it marks nothing unless an `ack` or `capacity_handoff` entry for the generation precedes it, proving the hand-out was already appended. The wait is then woken immediately instead of being stored as an unrelated unmarked wait stranded until `retryAt`; a same-generation settlement replay retries a wake that failed after the wait committed, instead of answering idempotent success; when the gate still refuses, the wait carries `ownershipRefusal` and the flip wakes it under the same rules. Live-predicate waits, `service_ready` waits, human holds, and remaining mismatches stay untouched. Legacy waits created before the marker existed wake only when the claimant-write history proves the pair in effect at wait time (`disposedAt`) refused the gate — the next pair of the last claimant write at or before the wait, or the previous pair of the first claimant write after it — and every recorded pair the history puts in effect at or before the wait refused too, so the history shows no eligible pair before the wait; an eligible wait-time pair, an eligible earliest pair, or an unrecoverable history preserves the wait. The history proof earns a synthesized marker only for forge-checkable kinds (`upstream_pr` / `upstream_issue` / `ci_check`), whose wake independently re-verifies the live predicate. A legacy `external_service` wait earns a synthesized marker only from an anchored proof — a claimant write at or before the wait durably records every pair in effect then as refused — or, failing that, from a first-witness proof: the earliest claimant-write entry in the complete history is the first entry after the wait, no claimant write precedes the wait, its previous pair refused, and no dispatch evidence survives at the current generation. A pair refused since ingestion with no intervening claimant write could not have dispatched, so either proof shows the wait is a refusal artifact rather than a service report from a live dispatch; any eligible window leaves a pre-wait entry, a prose pair-change note from a non-claimant-write writer, or dispatch evidence, all of which fail the proof. Otherwise the wait stays held until `retryAt`, mirroring the no-dispatch stamping rule above. A `QUEUED` row with a live dispatch at the current generation is never generation-fenced by a claimant write; the live worker's hand-out, stamp, and receipts survive. Only operator stamp/transfer writes run the fence; ingestion backfill and escalation demotion re-resolve claimants on their own pinned paths and leave a wait held until `retryAt`, where reactivation re-checks eligibility at hand-out.

## Lane isolation at issuance

Lane isolation is bidirectional and extends #1503:

- Declared-NORMAL consumers cannot take escalation-authoritative work.
- Declared-ESCALATED consumers cannot take work that is authoritatively NORMAL.
- An unverifiable classification refuses both declared lanes.

The #1046 unfiltered poll stays unrestricted for the lane arm, but not for the ownership arm.

Linked-PR materialization derives the row lane from the linked issue's tri-state classification. `UNKNOWN` defers materialization instead of falling back to NORMAL.

## Evidence payload

The followup-pr task gains an `ownership` object only when the poll declared and was granted the intake capability `pr-ownership-evidence:1`. Negotiation is versioned per #1532, via `?capabilities=pr-ownership-evidence:1`.

Shape:

```json
{
  "contract": 1,
  "owningLane": "...",
  "originalClaimant": "...",
  "provenance": "...",
  "prAuthor": "..."
}
```

`originalClaimant` is null when ownership is unresolved. `prAuthor` is included when available.

### Inline claimant (#1582)

Every hand-out also mirrors the claimant inline on the task's `prFixItem`: `originalClaimant`, plus `claimantSource` when a source was recorded. This is the fallback for a gate-enforcing consumer that never negotiated — a deployed build predating the #1532 intake that reads only `prFixItem` — so the same evidence heals a running fleet without waiting for a client release. For a negotiated peer the versioned `ownership` block is authoritative; the inline field carries the same claimant the gate authorized the hand-out with. Because the gate refuses an unresolved row in every mode, a shipped hand-out always names a claimant inline. Consumers treat it as the same non-secret identity the queue listings already expose.

A legacy row (a row that predates this contract) carries no recorded source, so its hand-out ships `originalClaimant` and omits the `claimantSource` key. An inline-only consumer therefore cannot distinguish a legacy claimant from a source-resolved one. That is intentional: the claimant is the authority (see "Reading the provenance"), so an inline consumer treats both the same. A peer that needs to distinguish them negotiates and reads `provenance: "legacy"` in the `ownership` block.

Mixed-version behavior: the `ownership` block never appears for an un-negotiated task; the only delta such a peer sees is the additive `prFixItem` fields, which ignore-unknown-field consumers skip. The ack lists the capability as granted or unsupported, so a new client can refuse unsupported servers safely.

Queue listings carry `claimant`, `claimantSource`, and `ownership` additively.

### Reading the provenance

- `originalClaimant` is the authority. A row that carries a claimant dispatches, whatever its `provenance` says.
- The `provenance` value set is DESCRIPTIVE and open within contract 1: it names why a claimant was recorded, and only the two failure states below refuse. Both failure states always carry a null `originalClaimant`, so the authorization signal is the claimant, never the provenance string. A peer that meets a provenance value it does not know — the `work-record` value (#1838/#1844) is newer than the first peers that negotiated `pr-ownership-evidence:1` — reads the same decision: a claimed row dispatches, an unclaimed row refuses. Dispatch's own writer maps any unrecognized source to `legacy`, so the server never ships an unknown provenance string.
- `provenance: "legacy"` means the row predates this contract or has no recorded source. It does not by itself mean "unowned": a claimant-bearing row with no recorded source still reports `legacy` and still dispatches. An invalidated (#1695) or operator-cleared row also reports `legacy` while unresolved (`claimant` NULL and `claimantSource` NULL).
- `missing` and `ambiguous` are the recorded failure states. Both refuse an automatic hand-out in every mode.
- The ownership block rides on a granted hand-out only. The gate refuses a row with no resolvable claimant in every mode, so a shipped block always names an identity.
- The queue listing shows a null `originalClaimant` for a row that still needs recovery. A capability grant is not a promise of a claimant.
- `owningLane` is the ROW's lane, not the dispatched lane. A `REBASE` hand-out ships `owningLane` from the row (often `NORMAL`) alongside `prFixItem.fixType: "REBASE"`. Bind identity to the row, never to the execution lane.

## Write rules

- A claimant is written at row creation, and afterwards by writes pinned on `claimant IS NULL` (re-ingestion backfill, issuance backfill, operator requeue, operator stamp), except mode-independent sync-side invalidation of stale `agent-label` evidence (pinned on the exact recorded pair) and operator clear/transfer (pinned on the observed claimant and provenance pair, so a concurrent transfer that keeps the identity but changes provenance still forces the re-read). Invalidation is a sync-side evidence-truthfulness write, not an issuance-side write, and applies to ALL row statuses including FIXED: FIXED is a recoverable tombstone and requeue re-resolves only while claimant is NULL. This does not change `off` mode's no-issuance-write promise.
- Re-ingestion and requeue write only a RESOLVED value. An unresolved observation leaves an existing row untouched instead of rewriting a failure state every cycle.
- A backfill that loses its `claimant IS NULL` write race (a sibling backfill or the operator stamp committed first) re-reads the row and reports the PERSISTED claimant. The losing caller's locally resolved identity was rejected and is never shipped; if the re-read fails, the caller reports no claimant and the gate refuses.
- A failed claimant-fact read records nothing at all. The row stays unresolved (`claimantSource` NULL, reported as `legacy`), and a later observation or recovery re-resolves it — a transient database error is never stored as provenance.
- A refused hand-out disturbs nothing on the row: no dispatch stamp, no evidence-watermark change, no hand-out record.

## Human-owned and rebase-executor claimants (#1615)

A resolved claimant can still be an identity that no connector may own. Two flows caused offer, decline, and park loops. Both fixes are operator-config-derived. Dispatch never invents an identity list.

### Human-owned claimants (Part A)

A human can claim an issue on the board. The claim records an `agent/<name>` label, and the PR-fix item resolves that label as the claimant. No connector holds that identity, so every connector declines the hand-out. The item belongs to that human. It is their queue entry, not the pool's.

The operator declares the PR-fix worker identity space with `DISPATCH_PR_FIX_AGENTS` (comma or whitespace separated agent names, case-insensitive). A claimant from an unauthenticated source (`agent-label`, `owner-label`, or `pr-author`) that names nobody in this space is human-owned. The hand-out gate refuses the row in every rollout mode. The row stays QUEUED, burns no attempt, and the operator queue lists it with `humanOwned: true`.

Fail-open rule: an unset or empty `DISPATCH_PR_FIX_AGENTS` declares no space. Classification is then unavailable, nothing is human-owned, and dispatch behaves as before #1615. An incomplete list can strand items, so declare the full connector set when you opt in.

A live `lease` holder, a `work-record` worker, and an `operator` stamp never classify as human-owned. All three authenticated to Dispatch through its own API — a work record is written by an authenticated claim/start act — so they are worker identities by construction.

### Rebase-executor claimants (Part B)

The rebase executor (`DISPATCH_REBASE_AGENTS` pool) can be the claimant of record for a PR whose follow-up work is ordinary fix work. The fix work is not rebase work, and no fix connector can own a claimant bound to the rebase connector's queue lane. The item is structurally un-routable.

Two rules keep the pool off non-REBASE items:

1. At claimant resolution (enqueue, materialization, requeue, and the lazy issuance backfill), a rebase-executor name is not ownership evidence on a non-REBASE item. An `agent/<name>` label is filtered out, and a live lease held by the pool name is treated as absent. Resolution falls through to the next source, or records `missing` for operator stamping. The excluded name also cannot manufacture an `ambiguous` state against the identities that remain. A REBASE-typed item keeps its rebase-executor claimant.
2. At the hand-out gate, a row with an already-recorded rebase-executor claimant and a non-REBASE dispatched lane is refused in every rollout mode. #1695 caveat: if the supporting `agent/*` label moves, invalidation clears the poison claimant to unresolved; enforce/audit self-heal through backfill, which still excludes rebase-executor names, while off leaves recovery to the operator.

A bare `*` in `DISPATCH_REBASE_AGENTS` is a lane-eligibility opt-in only. It declares no executor names and excludes nothing from claimant resolution.

### Dual-role agents (#1701)

`DISPATCH_REBASE_AGENTS` once carried two meanings at the same time: a listed name was lane-eligible for `REBASE` hand-outs (#1327), and the same name marked a dedicated rebase executor subject to the two rules above. An ordinary owning-lane connector that also rebases could not be named without its own repair work becoming un-routable.

`DISPATCH_REBASE_DUAL_ROLE_AGENTS` separates the two meanings per name. A name marked dual-role is granted `REBASE` lane-eligibility WITHOUT the dedicated-executor claimant exclusion:

1. At claimant resolution the dual-role name is ownership evidence like any other — neither rule 1 nor rule 2 applies to it. Its `agent/<name>` label and any live lease it holds resolve as the claimant on non-REBASE items, and it never filters into `missing`/`ambiguous`.
2. At the hand-out gate its recorded claimant on a non-REBASE row is ownable: the `rebase-executor-claimant` arm never refuses it, in every rollout mode. The `human-owned` arm is unaffected: a label-sourced claimant outside `DISPATCH_PR_FIX_AGENTS` is still refused, dual-role or not (see Human-owned claimants above).

The dual-role pool is a lane-eligibility source of its own: a name listed there may receive `REBASE` hand-outs even when it is not in `DISPATCH_REBASE_AGENTS`. A name in both pools keeps its lane eligibility and drops the executor exclusion. Parse rules match the rebase pool (comma or whitespace separated, case-insensitive); a bare `*` is the explicit unrestricted opt-in (every name is dual-role, so no name is excluded as a dedicated executor). Unset or empty declares no dual-role names, and every configuration that does not set the variable behaves exactly as before #1701.

## Companion rollout note

A consuming client enforces its own claimant-to-lane bindings using this evidence. Dispatch deliberately does not.

## Definitions

- **Claimant** — the identity that owns the PR-fix work, recorded in `PrFixQueueItem.claimant` with provenance in `claimantSource`.
- **Author** — the PR author login (`author`), a distinct boundary from the claimant.
- **Hand-out recipient** — a per-generation receiving consumer recorded in `agentHandouts`; never becomes the original claimant.