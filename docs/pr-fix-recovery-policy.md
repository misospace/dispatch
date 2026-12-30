# PR-fix recovery on fresh evidence

> **Issue:** [misospace/dispatch#1244](https://github.com/misospace/dispatch/issues/1244)
>
> **Status: partially implemented (#1253, #1900).** The recovery transition table
> (rows 8-16 semantics: the recovery cooldown, stale-disposition flag,
> disposition audit stamps, and evidence-driven reactivation of
> budget-available PARKED and structured WAITING_EXTERNAL items) is
> implemented in `src/lib/pr-fix-recovery.ts` (`evaluateRecovery`) and wired
> into the enqueue path and `reconcileExternalWaitTriggers` as of #1253.
> Row 16a (#1900) — evidence-driven reactivation of a MACHINE-origin
> `BLOCKED`/`human_decision` hold — is implemented as of #1900; the hold's
> origin is recorded in `PrFixQueueItem.blockedOrigin`. The rest of this
> document remains the specification.

**Reading this document.** Every claim is marked:

- **Current** — implemented today; the cited code is the authority.
- **Proposed** — specified by this design and not yet implemented.
- **Gap** — required by the issue but missing from current behavior.

Where a sentence mixes current and proposed behavior, the qualifier is explicit.
The state-transition table marks proposed rows.

## Problem

Actionable PR feedback can remain stranded behind an older disposition. A
`no_change_needed`/`FIXED` tombstone, a `PARKED` operational hold, or a
`WAITING_EXTERNAL` wait can all predate feedback posted afterwards, and the
queue has no general rule that says "this evidence is newer than that
disposition, so the work must be reactivated."

Observed 2026-10-13 on Courier PR #294 and Dispatch PR #1239: newer review
blockers sat behind preceding attempts while items were reported
`WAITING_EXTERNAL` with scheduled retries and the note *"no changes pushed;
queued feedback resolution is not verified."* PR #1239 had also received a
successful push from another attempt — a single queue note is not the complete
PR history. These observations motivate the design; they do not prove the
precise transition defect.

The root shape of the defect is a **missing freshness relation**: the queue
records *that* evidence was seen (dedupe keys) but not *what state it was
relative to which attempt*, so it cannot answer "was this observation part of
the input the settling attempt was handed, or did it arrive after that attempt
was dispatched?" The boundary is the attempt's evidence snapshot, not the wall
time the disposition happened to be written — a delayed or lost webhook lands
after settlement while being strictly newer than anything the worker saw.

## Scope

This design covers Dispatch's `PrFixQueueItem` lifecycle as implemented in
`src/lib/pr-fix-queue/`, `src/lib/pr-followup-ingestion.ts`,
`src/lib/pr-fix-surfacing.ts`, and the `/api/pr-fix-queue/*`,
`/api/pr-followup/*`, and `/api/agents/{agentName}/tasks/report` routes. It
defines evidence identity, freshness, disposition classes, reactivation rules,
ownership fencing, reconciliation, unknown-evidence behavior, and negative
controls. It is worker-independent: it coordinates only through the documented
queue API, the `(id, generation)` attempt token, and `tasks/report`.

## Non-goals

- No implementation, automatic bulk requeues, attempt-counter erasure,
  credential changes, timeout increases, or deployment changes.
- Not a Courier contract. No requirement for Courier, its phases, or its
  telemetry. Execution-provider exhaustion is
  [misospace/courier#320](https://github.com/misospace/courier/issues/320), not
  Dispatch recovery ownership.
- No change to the `PR_FIX_MAX_STAGNATION`, `PR_FIX_MAX_RECLAIMS`, or
  `PR_FIX_EXTERNAL_WAIT_COOLDOWN_MS` defaults. Reactivation uses the existing
  stagnation budget (#1543); this design adds no counter.

## Vocabulary

| Term | Meaning |
|------|---------|
| **Evidence identity** | The stable key of an observation, e.g. `review:<repo>#<pr>:<reviewId>`. Replayed webhooks of the same observation share it. Current format: `computeEvidenceKey` in `src/lib/pr-followup-ingestion.ts:270`. |
| **Evidence version** | The state-bearing fields of an identity (head SHA, review state/`commit_id`, comment resolution/`updated_at`, check `status`/`conclusion`). A new *version* of a known identity is only fresh if its transition is actionable. |
| **Evidence ledger** | The durable, per-item record of every distinct observation: one row per `(item, identity)` holding the current `version`, the ledger sequence at which the transition was first recorded, and the forge-side event timestamp where one exists. **Proposed.** Re-recording an already-stored `(identity, version)` never creates a transition and never restamps anything. See [Evidence watermark lifetime](#evidence-watermark-lifetime). |
| **Evidence watermark** | The evidence ledger's recorded `(identity, version)` transitions for the item, relative to which freshness is measured. Today only approximated by `evidenceKeys` (40, FIFO) and `postDispatchEvidenceKeys` (20, priority-eviction), both bounded and lossy; see [Evidence watermark lifetime](#evidence-watermark-lifetime). |
| **Attempt watermark** | The ledger high-water mark (`attemptEvidenceWatermark`) stamped on a hand-out: the ledger sequence at dispatch. Evidence whose transition was recorded after an attempt's watermark **was not in the issued hand-out snapshot** and can be fresh; evidence recorded at or before it was. A worker may still fetch newer forge state on its own and address it in the same attempt; settlement head-revalidation then bounds the resulting redundant reopen to one bounded attempt (#1119 behavior, unchanged). **Proposed.** |
| **Attempt** | One dispatchable unit of PR-fix work, identified by `(id, generation)`. |
| **Disposition** | The reason an item is not actively dispatchable: `human_decision`, `no_progress`, `infra_failure`, `security_failure`, or `external_wait`. Distinct from `status` (see below). |
| **Hold class** | The recovery semantics of a disposition: `active`, `resolved`, `operational`, `human`, or `terminal`. Recovery keys off hold class, not status alone. |
| **Hand-out** | A stamped dispatch of an attempt to a worker (`dispatchedGeneration`/`dispatchedAt`). |
| **Ack** | The worker's durable claim of a hand-out (`handoutAcks`), which protects a live attempt from reclamation. |

## Authoritative evidence identity

Freshness must be computed from identities the forge guarantees, never from
prose. The configured forge capability is the only read/write path; this design
does not depend on any forge-specific CLI or on a particular provider, only on
the presence of the following fields through the configured capability.

| Event kind | Identity | Version / freshness fields | Actionable transition |
|------------|----------|----------------------------|-----------------------|
| `review` | review id | `state`, `commit_id`, `submitted_at` | `CHANGES_REQUESTED` (and only while it is the review's current state) |
| `review_comment` | comment id | `commit_id`, `updated_at`, resolution/outdated state (**Proposed** read) | unresolved comment on the current or a newer head |
| `comment` | comment id | `updated_at`, author association | non-bot comment on the PR |
| `check_run` | check run id | `head_sha`, `status`, `conclusion`, `completed_at` | `failure`/`timed_out`/`action_required`/`cancelled` on the current or a newer head |
| `merge_state` | **Proposed:** stable `merge_state:<repo>#<pr>` (current derives it from the state string, which prevents a durable baseline; see [Conditions vs one-shot events](#conditions-vs-one-shot-events)) | `(state string, head)` | a **persistent** problematic state (`behind`, `dirty`, `unstable`, `has_hooks`) |
| `merge_conflict` | **Proposed:** stable `merge_conflict:<repo>#<pr>` | `(mergeable, head)` | `CONFLICTING` persists |

**Gap:** the current forge reads expose head SHA, merge state, and PR state
(`src/lib/github-prs.ts`) but **not** review-comment resolution/outdated state.
Discriminating "already-resolved comments" (a required behavior) therefore needs
a new read capability; this design assumes it can be obtained through the
configured forge capability and marks the field **Proposed**.

Two rules make this "fresh" rather than merely "seen":

1. **Identity is stable across replays.** A duplicated webhook, a re-read by the
   periodic sync, or an at-least-once redelivery has the same identity and must
   be a no-op. The current `evidenceKeys` dedupe (`uniqueAppend`,
   `src/lib/pr-fix-queue/shared.ts:68`) gives this for identity; this design extends
   it with version.
2. **Version transitions, not repetitions, are fresh.** A `check_run` that was
   `pending` at the snapshot and is now `failure` is fresh. A `review` submitted
   on a *new* commit is fresh; a second review with the same body and the same
   `commit_id` submitted as a new review id is **repeated review text** and is
   not fresh. An issue comment that was resolved/outdated and is re-read
   unchanged is not fresh. This closes the gap where a new id alone counted as
   new work.

### Content signature (anti-repetition)

To distinguish genuinely new feedback from repeated review text, freshness for
`review` and `comment`/`review_comment` kinds also compares a **content
signature** = hash of `(normalized body, author identity, state, commit_id)`.
If a new identity carries a signature already present in the ledger at the same
or newer head, it is recorded for audit but is **not** actionable on its own.
Body text alone never establishes freshness; the authoritative identity and
version do.

### Conditions vs one-shot events

`merge_state` and `merge_conflict` describe a **condition** that can persist or
clear, not a single observation. They are actionable only while the condition
holds and only when it is persistent across at least one re-read (so transient
`behind` churn during normal rebases does not open work). A condition that
clears is not evidence of anything and must not reactivate.

**Current gap in the identity itself:** the identity is *derived from the state
string*, so each state string reads as a distinct observation and a stable
per-condition baseline cannot exist. **Proposed:** each condition kind gets one
stable ledger identity per PR — `merge_state:<repo>#<pr>`,
`merge_conflict:<repo>#<pr>` — with version `(state string, head SHA)`. The
ledger row is then a **durable per-condition baseline**: exactly one row per
condition kind, updated on *every* observation (webhook or reconciliation),
independent of any disposition, and not subject to FIFO eviction.

Consequences the implementation must honor:

- A re-read of an unchanged condition (`(identity, version)` equals the ledger
  row) is not a transition and can never reopen — even after older keys are
  evicted from the bounded fast-path caches, and even when the current
  disposition was triggered by *different* evidence (say review `R`). A
  disposition's `disposedEvidence` can never serve as the condition baseline:
  it records only the disposition's one cause, so an unrelated cause silently
  discards the condition's prior known state and the unchanged condition then
  reads as new.
- A **transition** is: entry into an actionable state (`clean → dirty`,
  `mergeable → CONFLICTING`), or the same problematic state observed at a
  **new head** (the old resolution no longer applies to the new base). Only a
  transition recorded after the boundary attempt's watermark, confirmed
  persistent by one re-read, is fresh.

## Evidence watermark lifetime

Freshness cannot rely on "not present in a cache" alone, because the current
caches are bounded and lossy:

- **Current:** `evidenceKeys` is a 40-entry FIFO (`uniqueAppend` is
  `slice(-maxItems)`, `src/lib/pr-fix-queue/shared.ts:68`), and one review contributes
  one key per inline comment, so eviction is routine.
- **Current:** `postDispatchEvidenceKeys` is a *separate* 20-entry list with
  priority eviction (`src/lib/pr-fix-queue/evidence.ts:165`). Every fresh attempt **clears** it (`src/lib/pr-fix-queue/enqueue.ts:449`).
- **Current:** `PrFixHistory` is the immutable audit record.

The design therefore makes a **durable evidence ledger plus a per-attempt
watermark** the authoritative freshness boundary — not cache membership, and not
a comparison against the moment a disposition was written:

- **Proposed:** each item has a durable evidence ledger: one row per
  `(item, identity)` storing the current `version`, the position in a per-item
  monotonic transition sequence, and the forge-side event timestamp
  (`review.submitted_at`, `comment.updated_at`, `check_run.completed_at`) where
  one exists. Recording an already-stored `(identity, version)` is a no-op: it
  creates no transition and restamps nothing, so duplicated webhooks,
  at-least-once redeliveries, and periodic re-reads are inert against the
  ledger.
- **Proposed:** each hand-out stamps `attemptEvidenceWatermark` — the ledger
  sequence at dispatch — as the durable record of *what the worker was actually
  given*. The hand-out snapshot is built from the same authoritative reads the
  admission decision used; if those reads fail, admission defers (see
  [Unknown-evidence behavior](#unknown-evidence-behavior)) rather than minting
  an attempt with an unknown boundary. For a disposition written without any
  dispatched attempt (e.g. an enqueue-path cap park), the boundary is the
  ledger sequence at the moment the disposition was recorded — no worker was
  given a snapshot, so nothing recorded before the park can read as unseen.
- `observedAt` remains the **forge-side event timestamp** and is audit data,
  never the freshness boundary. Two adversarial cases decide this:
  - **Late first discovery.** A review submitted during a dispatched attempt
    whose webhook is delayed or lost is first discovered — by reconciliation,
    after the worker has already settled — and its ledger transition is
    recorded *after* the settled attempt's watermark. It stays fresh even
    though its forge `observedAt` precedes the disposition timestamp. A rule
    comparing `observedAt > disposedAt` would strand exactly this evidence,
    which is the case this design exists to recover.
  - **Replay of known evidence.** An old already-recorded review re-read after
    a disposition (and after cache eviction) never creates a ledger
    transition, and its transition predates the watermark, so it is not fresh
    no matter when it is re-read. Note this is why ingestion/re-read *time*
    is never the freshness source either: freshness comes from *transition
    existence*, and only a genuine `(identity, version)` change appends.
- Cache membership remains a fast-path dedupe; the ledger is the correctness
  boundary that survives eviction.
- **Proposed:** each item also stores `disposedAt`, `recoveryAppliedAt`, and
  `disposedEvidence` (the `(identity, version)` that triggered the current
  disposition) as the **audit** record of why and when the disposition
  happened — operator-readable, referenced by history — but they are not
  freshness predicates. In particular `disposedEvidence` is a single key and
  can never be the baseline for timestamp-less condition kinds; those use the
  durable per-condition ledger row ([Conditions vs one-shot
  events](#conditions-vs-one-shot-events)).
- The per-attempt reset of `postDispatchEvidenceKeys` is preserved as an
  optimization; the ledger generalizes it durably — post-dispatch evidence is
  exactly evidence whose transition postdates the current attempt's watermark.
  The immutable history preserves the prior attempt's reason (issue: "Preserve
  immutable prior attempts and reasons").
- **Ledger bounds.** The ledger grows with distinct identities, not with reads.
  Pruning is allowed only for terminal items; for a live item, pruning any
  transition older than the newest reactivation requires that a re-read of a
  pruned identity falls to the unknown-evidence path (defer + audit), never to
  "assume fresh", and the current per-condition baseline rows are never
  pruned on a live item — evicting control 19's baseline would degrade it to
  the defer path.

## Disposition model: status, disposition, hold class

Today `status` overloads three meanings. The design separates them. Reactivation
by fresh evidence depends on **hold class** and **remaining budget**, not on
`status` alone.

| `status` | `disposition` | Hold class | Reactivatable by fresh evidence? |
|----------|---------------|------------|----------------------------------|
| `QUEUED` | — | active | n/a |
| `FIXED` | — (resolved tombstone) | resolved | **Yes**, bounded by the stagnation budget |
| `PARKED` | `no_progress`, budget available | operational | **Yes**, after cooldown, bounded |
| `PARKED` | `no_progress`, budget exhausted | operational (budget-exhausted) | **No**; sets stale-disposition flag (**Proposed**); operator requeue resets budget. #1953 carve-out: a review row with standing findings and a verified conflict is routed onto the mechanical REBASE lane instead of holding |
| `PARKED` | `infra_failure` | operational (fail-closed) | **No**; needs a recovery trigger or operator |
| `PARKED` | `security_failure` | operational (fail-closed) | **No**; operator only |
| `WAITING_EXTERNAL` | `external_wait` (structured) | operational | **Yes** (cooldown today; trigger / fresh feedback **Proposed**, rows 12–13) |
| `WAITING_EXTERNAL` | `external_wait` (no dependency) | operational (fail-closed) | **No**; downgraded, see [contract](#waiting_external-contract) |
| `BLOCKED` | `human_decision`, operator-recorded or unrecorded origin | human | **No**; operator/maintainer only |
| `BLOCKED` | `human_decision`, machine origin (#1900: no human-owned claimant, no live hand-out) | operational | **Yes**, after cooldown, bounded (row 16a) |
| any | maintainer hold (**Proposed**) | human | **No** |
| `STALE` | — | terminal | **No**; maintainer mark to `QUEUED` |
| `IGNORED` | — | terminal | **No**; maintainer mark to `QUEUED` |

**Budget-exhausted** means `stagnationCount >= PR_FIX_MAX_STAGNATION` **or**
`handoutReclaims >= PR_FIX_MAX_RECLAIMS` (#1543). This matters because
`PARKED`/`no_progress` is *created by* those caps: seven of the nine `PARKED`
write sites are cap-exhaustion (`src/lib/pr-fix-queue/enqueue.ts:615`, `src/lib/pr-fix-queue/settlement.ts:298`, `src/lib/pr-fix-queue/settlement.ts:581`,
`src/lib/pr-fix-queue/settlement.ts:898`, `src/lib/pr-fix-queue/report-resolution.ts:654`, `src/lib/pr-fix-queue/report-resolution.ts:1102`, `src/lib/pr-fix-queue/claim-handout.ts:484`). The eighth is the generic `markPrFixItem` `PARKED`
path (`src/lib/pr-fix-queue/settlement.ts:454`), reachable from the worker-tier
`POST /api/pr-fix-queue/mark` and from the bare-`blocked` report in
`resolvePrFixFromAgentReport` (`src/lib/pr-fix-queue/report-resolution.ts:444`); it parks without consuming the
stagnation budget, so it is **budget-available** and reactivatable. The ninth
is the deferred REBASE park (`src/lib/pr-fix-queue/report-resolution.ts:1036`),
which is **fail-closed** (`infra_failure`) and released only by the
conflict-clearing sweep.

The newest of the seven is `src/lib/pr-fix-queue/report-resolution.ts:1102`: a
deferred done-like settlement (#1864) re-arms its row, and the re-dispatch it
enables is bounded by the same budget — at the cap the row parks instead of
being handed out again.

A deferred **REBASE** attempt parks on a different ground (#1866, #1327): the
mechanical rebase lane gets one attempt per DIRTY episode, so the deferred
attempt is parked fail-closed (`infra_failure`) instead of re-running the
rebase on the same episode. That park is **not** budget-exhausted — it is
released by the conflict-clearing sweep (the prerequisite's success returns the
row to the review lane), never by PR evidence, which is the fail-closed
classification's whole point.

**Proposed:** the item records why it parked (cap-exhausted vs. budget-available
vs. fail-closed), so reactivation never mistakes an exhausted park for a
recoverable one. Reactivation itself increments `fixAttempts`, so repeated
park→reopen cycles terminate at the cap; no new counter is introduced.

Two hard separations the design enforces:

- **Operational parking ≠ human decision.** `PARKED` never carries the
  `needs-human` label; only `BLOCKED`/`human_decision` does
  (`docs/pr-fix-outcome-policy.md`). Evidence may reactivate *operational* holds;
  it must never auto-override a human decision or maintainer hold.
- **Terminal ≠ recoverable.** A merged, closed, or archived PR is `STALE` and
  is never reactivated by evidence (`reconcileStalePrFixItems`,
  `reconcileArchivedRepoPrFixItems`, `src/lib/pr-fix-queue/reconcile.ts:16`, `src/lib/pr-fix-queue/reconcile.ts:97`).

**On "dependency block" (issue bullet 4).** That bullet's non-overridable
"dependency block" is read as the human/maintainer hold class and unresolved
scope decisions — a `BLOCKED` item, or a maintainer hold. An automated
`WAITING_EXTERNAL` on an external dependency is an *operational* wait: fresh
feedback on the PR is new work, not an override of the dependency (the
dependency is re-checked when the new attempt runs).

## Fresh actionable evidence

Let `A` be the attempt that wrote the item's current disposition, `W =
attemptEvidenceWatermark(A)` its durable hand-out snapshot boundary, and `L`
the item's durable evidence ledger. An observation `o = (identity, version,
observedAt)` is **fresh actionable evidence** iff all hold:

1. `o.identity` is actionable by kind (table above) and is not in a
   terminal/resolved state (review no longer `CHANGES_REQUESTED`, comment
   resolved/outdated, condition cleared);
2. `o` is a **new ledger transition**: `(o.identity, o.version)` records this
   identity for the first time, or transitions the version of a known identity.
   Dedupe is by identity **and** version on the durable ledger, not the bounded
   cache; a re-read or replay of a stored version is not a transition and is
   inert here and in every predicate below;
3. `o.contentSignature` is not already recorded in `L` at the same or newer
   head (anti-repetition);
4. `o`'s ledger transition was recorded **after `W`** — the settling attempt
   was not in the issued hand-out snapshot. This replaces any `observedAt >
   disposedAt` comparison: a webhook delayed past settlement still records a
   transition after `W` even though its forge timestamp predates the
   disposition, so late-arriving feedback recovers, while a re-read of
   already-known evidence (even after cache eviction) has a transition at or
   before `W` and never mints a new one, so replays stay inert. Forge
   `observedAt` and ingestion time are both excluded as freshness sources; only
   transition existence against `W` decides.
   For a repeat following a reactivation, no separate `recoveryAppliedAt`
   comparison is needed: reactivation bumps the generation and the next
   hand-out stamps a fresh watermark, so anything already seen is
   pre-watermark by construction; `recoveryAppliedAt` remains only as the
   cooldown timestamp.
   Condition kinds without a forge event timestamp (`merge_state`,
   `merge_conflict`) follow the same ledger rule with the stable per-condition
   identity and version `(state, head)`; their baseline is the durable
   per-condition ledger row, **never** the single `disposedEvidence` key — the
   disposition's cause may be unrelated evidence, which says nothing about
   whether the condition is new to the settling attempt. See [Conditions vs
   one-shot events](#conditions-vs-one-shot-events).

**Unknown evidence** is handled separately (see
[Unknown-evidence behavior](#unknown-evidence-behavior)); it never silently
satisfies or violates these predicates.

## State-transition table

Rows marked **P** are proposed; unmarked rows are current. `gen` = generation
change; `att` = `fixAttempts` change. "Cooldown" is
`PR_FIX_RECOVERY_COOLDOWN_MS` (**Proposed**, default 6 h) unless the external
cooldown is named.

| # | Current | Trigger | Result | gen | att | Budget / cooldown | Notes |
|---|---------|---------|--------|-----|-----|-------------------|-------|
| 1 | `QUEUED` (not dispatched) | new actionable evidence | stays `QUEUED`; version recorded | — | — | — | Same attempt; inline comments of one review never count (`#1103`). |
| 2 | `QUEUED` (dispatched) | new actionable evidence | stays `QUEUED`; recorded in `postDispatchEvidenceKeys` | — | — | — | In-flight worker cannot see it; settlement must reopen (`#1119`). |
| 3 | `QUEUED` | duplicate / replayed event | no-op | — | — | — | Identity+version already in `L` at or before `W`. |
| 4 | `QUEUED` | non-actionable/cleared condition | no-op; recorded for audit | — | — | — | Transient `behind`, resolved comment, dismissed review. |
| 5 | `FIXED` | fresh actionable evidence | `QUEUED` fresh attempt | +1 | +1 | cap → `PARKED` + stale flag (row 9) | Enqueue reopen (`src/lib/pr-fix-queue/enqueue.ts:288`). |
| 6 | `FIXED` | known evidence, head unchanged | `QUEUED` fresh attempt | +1 | +1 | cap → `PARKED` + stale flag (row 9) | `#940`; FIXED tombstone is untrusted (`src/lib/pr-fix-queue/enqueue.ts:183`). |
| 7 | **P** `FIXED` | duplicate/repeated text | no-op | — | — | — | Content signature (proposed); today only the same-identity `#25` path no-ops, and never at `FIXED`/unchanged head (row 6 `#940` runs first). |
| 8 | **P** `PARKED`/`no_progress`, **budget available** | fresh actionable evidence, cooldown elapsed | `QUEUED` fresh attempt; clear `retryAt`/stale flag | +1 | +1 | cap → `PARKED` | **Gap today:** `PARKED` is sticky to enqueue (`src/lib/pr-fix-queue/enqueue.ts:278`). |
| 9 | **P** `PARKED`/`no_progress`, **budget exhausted** | fresh actionable evidence | stays `PARKED`; set stale-disposition flag; record evidence | — | — | — | Operator requeue resets budget. Prevents livelock. #1953 carve-out: a budget-exhausted review row with standing findings and a live/verified merge conflict is routed onto the mechanical REBASE lane by a `CONFLICTING` observation (`enqueue.ts` `reviewParkedConflictRouting`) or by an operator requeue instead of holding; every other budget-exhausted park still holds. |
| 10 | `PARKED`/`infra_failure` | PR feedback | stays `PARKED`; recorded; stale flag | — | — | — | Infra recovery is not PR evidence; needs health signal/operator. |
| 11 | `PARKED`/`security_failure` | PR feedback | stays `PARKED`; recorded | — | — | — | Operator only (fail-closed). |
| 12 | **P** `WAITING_EXTERNAL` | recorded recovery trigger fires | `QUEUED` recheck; clear `retryAt` | +1 | — | — | Recheck of the dependency; uncharged (matches current cooldown). |
| 13 | **P** `WAITING_EXTERNAL` | fresh actionable feedback | `QUEUED` fresh attempt; dependency re-checked on run; clear `retryAt` | +1 | +1 | cap | New work independent of the dependency. |
| 14 | `WAITING_EXTERNAL` | cooldown elapsed, no trigger | `QUEUED` recheck; clear `retryAt` | +1 | — | `PR_FIX_EXTERNAL_WAIT_COOLDOWN_MS` | Current `reactivateDueExternalWaits` (`src/lib/pr-fix-queue/external-wait.ts:52`); **uncharged**. |
| 15 | `WAITING_EXTERNAL` | duplicate mark / late mark | no-op | — | — | — | Idempotent; cannot change generation (`src/lib/pr-fix-queue/report-resolution.ts:233`). |
| 16 | `BLOCKED`/`human_decision`, operator-recorded or unrecorded origin | any automatic evidence | stays `BLOCKED`; recorded; stale flag | — | — | — | Human hold; operator requeue/maintainer only. #1900 scopes this row to genuine human holds — see row 16a for the machine-origin carve-out. |
| 16a | `BLOCKED`/`human_decision`, **machine origin** (`blockedOrigin: "machine"` — the report chain settled a no-change run's `blocked` report without a decision question), no human-owned claimant, no live hand-out at the generation | fresh actionable **change-request** evidence (reviewer feedback kinds: `review`/`review_comment`/`comment`), cooldown elapsed | `QUEUED` fresh attempt; clear `retryAt`/stale flag | +1 | +1 | cap → `PARKED` + stale flag (row 9) | #1900: the hold recorded no human decision, so fresh change-request evidence is new work. Charged and cooldown-paced exactly like row 8; requires durable ledger provenance (control 8). Every gate fails closed to row 16: unrecorded origin, `blockedOrigin: "human"`, a human-owned claimant (#1615; with no declared worker identity space an unauthenticated-source claimant cannot be proven a worker and also holds — the reopen fails closed where #1615 dispatch fails open), a live hand-out at the generation, or evidence that is not reviewer change-request feedback (a fresh check run, merge state/conflict, or unknown kind only sets the stale-disposition flag). |
| 17 | **P** any active | maintainer hold set | stays; hold recorded | — | — | — | Explicit hold; evidence cannot override. |
| 18 | any active | PR merged/closed/archived | `STALE` | — | — | — | Terminal (`src/lib/pr-fix-queue/reconcile.ts:16`, `src/lib/pr-fix-queue/reconcile.ts:97`). |
| 19 | `STALE`/`IGNORED` | evidence | stays | — | — | — | Maintainer mark to `QUEUED` only (`requeue` rejects `STALE`, `src/lib/pr-fix-queue/requeue.ts:38`). |
| 20 | any | operator requeue | `QUEUED` fresh attempt; budgets reset | +1 | reset | — | `requeuePrFixItem` (`src/lib/pr-fix-queue/requeue.ts:23`). |
| 21 | any | maintainer mark `QUEUED` | `QUEUED` fresh attempt | +1 | +1 | — | `markPrFixItem` QUEUED path (`src/lib/pr-fix-queue/settlement.ts:456`). |
| 22 | dispatched, unacked, stale | reclaim | `QUEUED` fresh generation | +1 | — | `PR_FIX_MAX_RECLAIMS` → `PARKED` | Hand-out never reached a worker (`#1211`). |
| 23 | dispatched, **acked**, stale | reclaim attempt | never reclaimed unless every acking agent is dead | — | — | `PR_FIX_MAX_RECLAIMS` → `PARKED` | Durable ack is separated from enduring liveness (#1419): an acked generation is recoverable only when its ack is older than `PR_FIX_ACK_LIVENESS_MS` (default 24h) AND the acking agent produced no recent `AgentRun` activity, plus a defensive open-run probe. Any live evidence or probe error fails closed and keeps the protection. A legacy ack without a timestamp is dated by the dispatch stamp, so pre-#1419 stranded rows stay recoverable. |
| 24 | any | old-worker settle at stale generation | no-op (`skipped`) | — | — | — | Settlement token fencing (`src/lib/pr-fix-queue/report-resolution.ts:204`). |

Row 12 vs row 14: a wait that ends because its dependency resolved is an
uncharged recheck (as today); a wait interrupted by *new feedback* opens a
charged attempt (row 13), consistent with `FIXED` reopening on new evidence.

**The `#940` exception and its precedence over rows 3/7.** Row 6 is the `#940`
stale-`FIXED` safety net (`src/lib/pr-fix-queue/enqueue.ts:183`, `src/lib/pr-fix-queue/evidence.ts:144`): on a `FIXED`
item whose PR head has not moved, re-detecting **even already-known**
triggering evidence reopens. That is deliberate — `FIXED` asserts the feedback
was addressed, and the same evidence persisting at an unchanged head
disproves the tombstone — so the duplicate/replay no-ops of rows 3/7 do **not**
apply to it. Precedence is explicit:

1. On `FIXED` with an unchanged head, evaluate the `#940` rule **first**. A
   re-observation of actionable evidence for that item reopens (row 6),
   regardless of whether its `(identity, version)` is already in the ledger.
2. Duplicate/replay suppression (rows 3/7) applies at every other status, and
   at `FIXED` it applies only to *anti-repetition* matches — repeated review
   text under a new review id (row 7, content signature) is not evidence that
   the tombstone is false and stays a no-op.
3. Implementation must not let the ledger dedupe of predicate 2 or the
   content-signature rule of predicate 3 silently delete the `#940` net; a
   dedupe suppression on `FIXED` at an unchanged head is a bug, and negative
   control 18 pins both directions.

## Recovery policy

### Hold origin record (#1900)

A no-change run arrives as a `blocked` report and settles its item
`BLOCKED`/`human_decision` mechanically — no human records a decision, and
nothing is human-owned. Row 16 used to protect every such hold as if a
human owned it, so a reviewer's later fresh `CHANGES_REQUESTED` only ever
gained the stale-disposition flag and the work stayed stranded until an
authorized manual recovery.

`PrFixQueueItem.blockedOrigin` records the hold's origin at every write
site, so recovery can tell the two apart:

| Origin | Written by | Recovery |
|--------|-----------|----------|
| `"human"` | A maintainer-tier `BLOCKED` mark (explicit operator decision), a `NEEDS_HUMAN`-lane enqueue (the #1218 genuine-human-decision path), or any settlement carrying a decision **question** (`decision.question`) — a human was asked to choose, whatever credential sent it | Row 16 hold: fresh evidence surfaces as a stale disposition, never a reopen. |
| `"machine"` | The report chain: a worker-tier `blocked` report / `BLOCKED` mark with `blockReason: human_decision` **and no decision question** (including the #1340 `PARKED`→`BLOCKED` escalation) — the no-change give-up whose `decisionDetail` is only the #1340 synthesized context | Row 16a: reactivates on fresh actionable change-request evidence after the recovery cooldown, charged like row 8 — but only with no human-owned claimant and no live hand-out at the generation. |
| `NULL` (unrecorded) | Legacy rows predating the column; non-`BLOCKED` rows | Fails closed to the row 16 hold. |

The row 16a trigger is narrow on purpose. "Change-request evidence" means the
reviewer feedback kinds the evidence ledger records — `review`
(`CHANGES_REQUESTED`), `review_comment`, and `comment`. A fresh `check_run`,
`merge_state`, or `merge_conflict` observation (or one of unknown kind) never
reopens the hold; it only sets the stale-disposition flag. The origin asks two
questions, not one: did a maintainer-tier credential record the hold, and did
the settlement pose a decision question? A worker-tier `BLOCKED` mark or
`blocked` report that carries a real question is `"human"` — retracting a
needs-human surface a human was asked about is not evidence-driven
reactivation — while the same credential settling without a question stays
`"machine"`. A payload with only `options`/`evidence`, or an empty object, is
not a question and does not upgrade the settlement.

The origin is cleared wherever the hold's `outcome`/`decisionDetail` are
cleared on departure (a recovery reactivation, a cap park, an operator requeue
or release, a terminal settlement, a `BLOCKED`→`PARKED` de-escalation), so it
always describes the CURRENT hold — and a row that is not `BLOCKED` carries
neither the origin nor a stale decision question. The reopen path adds no
scheduler, queue, or service: it reuses the existing ingestion, ledger, and
recovery facilities, and it does not depend on any forge-specific CLI — the
configured forge capability remains the only read/write path.

### Event-driven

1. The configured forge capability delivers an observation (webhook or pull
   sync). Ingestion derives `(identity, version, contentSignature)` and
   populates `observedAt` from the forge payload, appends a ledger transition
   only when the version actually changes (see
   [watermark lifetime](#evidence-watermark-lifetime)), and calls the enqueue
   path.
2. Enqueue is a **commit-time decision** pinned on the row's current
   `generation` and evidence watermark. It appends the observation, then
   re-derives the transition from the same snapshot the write is pinned on, so
   a concurrent append cannot be silently absorbed or clobbered (the `#1134`
   pinned loop, `src/lib/pr-fix-queue/evidence.ts:92`).
3. The transition follows the state-transition table by hold class and remaining
   budget. Only `FIXED`, budget-available `PARKED`/`no_progress`, and structured
   `WAITING_EXTERNAL` are reactivatable by evidence; `BLOCKED`, fail-closed
   parks, budget-exhausted parks, and terminal states are not.

### Bounded periodic reconciliation (missed events)

Webhooks can be lost and a single sync tick can miss a head. A bounded periodic
pass re-derives each active item's watermark from authoritative reads through
the configured forge capability and applies the **same** transition rules. It
must be:

- **Bounded** per run (page/cap, like `reclaimStalePrFixHandouts`,
  `src/lib/pr-fix-queue/claim-handout.ts:271`), so a backlog never becomes a thundering herd;
- **Fair-rotating** — the bounded external-wait trigger pass
  (`reconcileExternalWaitTriggers`) reads waits least-recently-considered first
  and stamps every row it considered in `triggerEvaluatedAt`, so an earlier
  unsatisfied or invalid wait can never starve a later one out of discovery;
- **Idempotent** — it re-computes `(identity, version)` and no-ops on anything
  already in the ledger, **except** the `#940` re-observation at `FIXED` with an
  unchanged head (row 6 — ledger dedupe must not swallow that net on the
  periodic path), while remaining able to discover transitions that webhooks
  never delivered (the control-17 case);
- **Cooldown-guarded** — a reactivation sets `recoveryAppliedAt` so
  reconciliation cannot reopen the same item in a tight loop;
- **Audited** — every reactivation writes `PrFixHistory` with the actor
  (`reconciler`) and the evidence that justified it.

Cadence follows existing jobs (`pr-followup` 15 min, `reconcile` 30 min;
`src/lib/scheduler.ts`). This design adds no required interval; it requires that
whatever periodic pass exists applies the transition table rather than only
reaping closed PRs.

### Idempotency, cooldowns, budgets

- **Ledger transitions** make replays and repeated reads no-ops: only a new
  `(identity, version)` appends, and reads never restate the baseline.
- **Content signature** makes repeated review text no-ops (excepting the `#940`
  precedence on `FIXED` at an unchanged head — see the table note).
- **The durable ledger plus the per-attempt watermark** make cache eviction
  harmless and late discovery recoverable (see
  [watermark lifetime](#evidence-watermark-lifetime)); condition kinds carry
  their baseline in the per-condition ledger row, so no disposition key is
  ever consulted for freshness.
- **Cooldown** (`PR_FIX_RECOVERY_COOLDOWN_MS`, **Proposed**; default 6 h,
  matching the external-wait cooldown) paces evidence-driven reactivation of
  operational holds.
- **Budgets are unchanged.** `PR_FIX_MAX_STAGNATION` (consecutive attempts
  without head advancement, #1543) and `PR_FIX_MAX_RECLAIMS` (unacked
  hand-outs) continue to bound loops. Reactivation increments `fixAttempts`
  and consumes stagnation budget when the reactivating evidence does not
  advance the head, so a park→reopen→park cycle with no head movement
  terminates at the stagnation cap; a budget-exhausted park is not
  reactivated at all (row 9). The one carve-out (#1953): a budget-exhausted
  review row with standing findings and a live/verified merge conflict is
  routed onto the mechanical REBASE lane by a `CONFLICTING` observation
  (`src/lib/pr-fix-queue/enqueue.ts`, `reviewParkedConflictRouting`) or by an
  operator requeue (`src/lib/pr-fix-queue/requeue.ts`) instead of holding;
  the routing restarts both bounded budgets (stagnation and reclaim counts)
  with the fresh generation, and every other budget-exhausted park still
  holds.
- **Generation bump** gives each reactivation a new `(id, generation)`, so
  already-consumed worker identities cannot suppress or double-run it.

### Dead-owner recovery for acknowledged hand-outs (#1419)

A durable ack previously pinned a generation against reclamation forever, so a
worker that acked (durably created its run) and then crashed stranded the item
in a single-agent lane indefinitely. The ack is now separated from enduring
liveness:

- `handoutAckTimes` (parallel to `handoutAcks`) records when each ack landed.
- An acked generation becomes recoverable through the SAME reclaim ladder
  (merged/closed → `STALE`, cap → `PARKED`, else fresh generation) only when
  EVERY acking agent of the current generation is dead: its ack is older than
  `PR_FIX_ACK_LIVENESS_MS` (default 24 h — far longer than legitimate model
  runs) and the agent produced no `AgentRun` row after `now − window`
  (heartbeat, report, or legacy ingestion). An additional defensive probe
  checks for an open `AgentRun` associated with the `(item, generation)`
  attempt; today attempt-scoped runs are only recorded at report time, so
  the agent-activity probe is the operative guard and the association probe
  is forward defense for any future writer that records in-flight runs.
- All liveness probes fail closed: an unreadable ledger or a live signal
  keeps the protection. A legacy ack recorded before this shipped carries no
  timestamp and is dated by the dispatch stamp (an ack cannot predate its
  dispatch), so already-stranded rows stay recoverable rather than being
  fenced forever by the missing timestamp. A live worker keeps
  heartbeating, so a live long-running Courier attempt is never reclaimed
  by the operative guard; a worker that stays silent past the 24 h window
  without any run evidence is treated as dead — the deliberate, bounded
  trade the window encodes. Note the guard is agent-wide: an agent that
  keeps working on OTHER items keeps a dead single attempt protected
  (fail-closed direction); such an item is recoverable by operator requeue.
- The reclaim count is shared with the unacked path; past
  `PR_FIX_MAX_RECLAIMS` the item parks as `no_progress`, never `needs-human`.
- Exposure: agent queue listings carry `handoutAcks`, `dispatchedAt`,
  `dispatchedGeneration`, and a derived `idleReason`
  (`stale-acknowledged-handout` / `stale-unacknowledged-handout`); the
  observability snapshot counts `overdueAcked` stuck generations. The
  scheduled sweep remains default-disabled.

### Settled generations held by a stale acknowledged hand-out (#1840)

An acknowledgement pins its generation while the attempt runs. The pin leaks
when the attempt ends and the row stays `QUEUED` at that generation. The
holder is skipped for re-hand (`agentAlreadyHanded`), so no worker takes the
item again. The acknowledgement keeps the reclaim ladder away, and the
agent-wide liveness probe of #1419 keeps it away longer: a worker that is
busy with other work looks alive, so the settled generation waits for the
ack-liveness window. New actionable evidence lands on the row and is never
addressed.

Dispatch reads the run ledger through an ADVISORY attempt writer state
(`classifyPrFixAttemptWriter`, `src/lib/pr-fix-queue/attempt-writer.ts`).
It gates the operator release below against observed liveness; it never
authorizes an automatic clearing:

| State | Evidence | Meaning |
|-------|----------|---------|
| `settled` | a run row stamped with the attempt identity `(item, generation)`, finished, and finished past the settlement grace | the latest stamped run reported and left its bounded settlement window — generation-level telemetry, never proof about the current receipt holder |
| `settling` | a run row stamped with the same attempt identity and a finish stamp, but inside the settlement grace | the run finished, but its queue settlement may still be resolving — `tasks/report` persists the run BEFORE it settles the queue row |
| `live` | a run row stamped with the same attempt identity and no finish stamp | a writer is still executing on that generation — defensive floor: `tasks/report` stamps the pair only on the finished run row it creates, so a worker that has not reported yet leaves no stamped row and reads `unknown` |
| `unknown` | no run row for that attempt identity | the attempt state cannot be established — this is where a still-running, not-yet-reported worker actually appears |

The grace exists because `tasks/report` commits the finished run row BEFORE
it settles the queue row. A fresh finish stamp therefore reads as `settling`
until the bounded settlement window (`SETTLEMENT_GRACE_FORGE_CALLS` ×
`githubCallBudgetMs()`) elapses. The LATEST finished run governs the grace,
so an aged earlier stamp cannot hide a report that is still resolving.

**The ledger is telemetry, not receipt-bound settlement proof.**
`tasks/report` stamps the `(prFixQueueItemId, prFixGeneration)` pair after
verifying repo/PR and the issued generation range only (#1183). It never
verifies the reporting agent, the hand-out token, or a successful queue
settlement. And a same-generation capacity release or reclaim (#1256, #1340)
rotates a FRESH receipt onto the SAME generation. So an aged report from a
former holder is evidence stamped on the very generation a new holder has
acknowledged. A timeout cannot fix that: silence says nothing about WHICH
writer ended.

**Why no automatic recovery ships here.** An automatic pass over generation
telemetry cannot tell "the current receipt's writer ended" from "some earlier
holder of this same generation reported long ago". Clearing a hand-out on the
second reading would wipe a live second writer's receipt and fence its later
report out as a stale generation — exactly the regression #1840 must not
introduce. Automatic recovery waits for settlement evidence tied to the
current receipt; #1840 stays open for it. This fix adds no scheduler and no
new telemetry subsystem.

**What ships: a fenced operator release.**
`POST /api/pr-fix-queue/requeue` accepts a `QUEUED` row whose current
generation was handed out, and the release mints a fresh generation with the
hand-out state and the dispatch stamp cleared. Because Dispatch cannot prove
the writer is gone, the operator must say so: the call must carry
`confirmWriterDead: true`, and a call without it changes nothing. The refusal
names the hand-out holders the call would clear, so the operator confirms the
right worker. The release then runs through a compare-and-swap pinned on the
observed generation, the dispatch stamp, AND the exact `handoutReceipts`,
`agentHandouts`, `handoutAcks` and `handoutAckTimes` arrays. A receipt that
rotated onto the same generation after the operator's read fails the pin and
the release no-ops: the call can only clear the hand-out it confirmed.

The queue page's confirm-then-retry flow binds the confirmation to the exact
hand-out state it named: the refusal carries an opaque SHA-256 fingerprint of
the generation, the dispatch stamp and the hand-out/receipt/ack arrays (a
digest only — raw receipt tokens are never exposed), the page echoes it back
as `snapshotToken` on the confirmed retry, and a mismatch refuses the release
and re-issues a fresh fingerprint, so a prompt that outlived a receipt rotation
can never release the new holder. The MCP `requeue_pr_fix` tool carries the
same field: the refusal surfaces the fingerprint to the caller, and the caller
sends it back as `snapshotToken` with `confirmWriterDead: true`. An explicit
API or MCP confirmation that sends no snapshot remains available; there the
confirmation is the operator's own deliberate act, unmediated by a prompt.

The advisory floor holds even with confirmation:

- a `live` attempt is refused — a run row without a finish stamp is an
  observed live writer, and no confirmation makes it dead (defensive floor:
  current writers stamp only finished runs, so a not-yet-reported worker
  reads `unknown` instead);
- a `settling` attempt is refused — its terminal report may still be landing,
  and a release would fence it out as stale and lose a genuine hold or a
  done-like conclusion; retry after the settlement grace elapses;
- an unreadable ledger is refused — that is retryable, not evidence.

For the `unknown` shape (no stamped row yet) the ledger can prove presence,
never absence: the release rests on the operator's confirmation, which is
exactly why it is required and never inferred from a timeout.

`BLOCKED`, `PARKED` and `FIXED` releases consult neither the confirmation nor
the gate; they are the unchanged human-decision paths. A `QUEUED` row that
was never handed out stays refused, because it needs no release; a `QUEUED`
row whose stamp names an older generation is refused with its own reason —
that stamp died with its generation. A `QUEUED`-to-`QUEUED` mark is not a
release: `markPrFixItem` keeps the generation, the acknowledgement and the
dispatch stamp as they are.

### Approved-advisory suppression under a current-head approval (#1901)

`DISPATCH_APPROVED_ADVISORY_MODE` lets an operator stop advisory-only reviewer
findings on an approved head from becoming dispatchable fix work. The queue
admitted findings by counting items and obligations and never read the verdict,
so a human approval and an approve-with-findings review both left `QUEUED` rows
on heads the reviewers had approved — burning coder generations while the
reviewers said the work was done.

- **Modes.** `work` (default, and every unrecognized value) preserves current
  admission. `hold` activates the suppression below. The mode is global; there
  is no per-agent split.
- **Approval fact.** An authoritative approval exists when a user's latest
  affirmative review (the `APPROVED`/`CHANGES_REQUESTED` convention of #1817)
  is `APPROVED` **bound to the exact current head** (`commit_id` match; a null
  or older-head binding proves nothing). A push to a new head therefore
  invalidates the suppression. A user's latest affirmative review being
  `CHANGES_REQUESTED` is a standing change request and blocks suppression —
  approval never crosses reviewers.
- **Advisory proof.** Suppression requires positive machine evidence that every
  outstanding item is informational: a handoff envelope bound to the observed
  head whose listed items are all `info`/`minor` severity, with zero unmet
  review obligations, zero unresolved required checks or requirement ids, and
  no truncation hiding an unlisted severity; or `ai-pr-reviewer:` payloads on
  the inline surface whose every listed finding carries an informational
  severity. A `request_changes` verdict vetoes. Legacy telemetry, prose, a
  malformed or stale envelope, and an unweighted finding prove nothing. A row's
  feedback accumulates one body per observation, so EVERY stored body
  contributes: the set is advisory only when every machine surface in it proves
  advisory-only — one advisory envelope does not mask a later mandatory or
  unweighted finding.
- **Publisher authority.** A machine surface is suppression authority only
  from a configured reviewer identity (`PR_REVIEWER_IDENTITIES`, #1833): any
  reader of a repository can post a look-alike envelope or payload, so the
  marker alone never decides. Ingestion records the publishing login
  index-aligned with the row's stored `feedback` (`feedbackPublishers`); both
  recovery gates trust a stored body's machine surface only when its recorded
  publisher is a configured reviewer at decision time. Rows without recorded
  provenance — legacy rows, dispatch-generated instruction walls, operator
  enqueues with no forge publisher — prove nothing and never hold.
- **Admission gate.** Under `hold`, a review/review_comment/comment event from
  a configured reviewer publisher whose only signal meets the proof above is
  recorded through the existing record-only ledger mechanism
  (`evidenceActionable: false`) instead of enqueuing — the held disposition is
  durable audit, and no queue row is created for it. The live-review read is
  paid only after the cheap synchronous proof passes, and only under `hold`.
- **Recovery gate.** Neither hand-out surface dispatches a `REVIEW_FEEDBACK`
  row whose stored feedback proves advisory-only under an approval of the PR's
  current head: the row stays `QUEUED` at its generation and the next contact
  re-decides — a head move, a withdrawn approval, or a standing change request
  releases it. The next-task hand-out defers the FIRST hand-out of such a row
  (logged as `approved-advisory-hold`), so a row admitted before the mode flip
  — or before an approval existed — is covered on its initial dispatch, not
  only after a stale hand-out. The stale hand-out reclaimer defers the
  re-dispatch the same way (counted as `approvedAdvisoryHeld` in the sweep
  report). Both consult the gate AFTER their merged/closed probe, so a merged
  or closed PR is reaped to `STALE` regardless of the hold — a held row never
  strands a dead PR. Both also verify the publisher authority above before
  trusting any stored machine surface. Non-`REVIEW_FEEDBACK` rows are never
  gated.
- **Fail open everywhere.** An unreadable forge, an unbound head, a mandatory
  severity, an unmet obligation or required check, a newer-head finding, an
  unproven evidence shape, an unrecorded or foreign publisher provenance, and
  the default/unknown mode all dispatch exactly as before #1901. A standing
  `CHANGES_REQUESTED` review event is never held, whatever other reviewers
  approved.

### Successor evidence reconciliation before a hand-out (#1922)
Dispatch issued a successor PR-fix attempt with the evidence of an older
attempt. The PR had already been pushed, and a reviewer had requested
changes against the new head. The successor attempt still carried the older
commit as its baseline, and its review evidence did not hold the review at
all. The new worker repeated the previous worker's work. The worker could
also claim credit for the earlier push, because the FIXED publication guard
compares the live head with the attempt baseline, and the stale baseline
made that guard pass for a push that never happened.

Before Dispatch grants a PR-fix hand-out, it now reconciles the recorded
evidence of the row with the live state of the PR. The reconciliation reads
the live head, the live reviews, and the live inline review comments through
the configured forge capability (`fetchPullRequestHeadSha`,
`fetchPullRequestReviews`, and `fetchPullRequestReviewComments`, plus the
review-thread state read and the PR author when inline comments exist). It
runs outside the issuance transaction, because the repository does not allow
a network call inside one. The result is one of three outcomes:

- **issue.** The attempt is granted. The hand-out carries the findings that
  the recorded evidence did not hold — review findings and inline-comment
  findings alike — so the worker receives every finding that stands at the
  verified head. A finding is delivered in full, never truncated to an
  evidence bound: a detected review whose findings were cut at the boundary
  would be issued without them. The attempt's baseline is anchored to the
  verified head, so the FIXED publication guard accepts only a push that
  lands after the attempt started. A repeated finding is added once: a review
  whose body the stored feedback already carries is not added again.
- **defer.** The forge did not answer, or it did not answer completely. The
  row stays `QUEUED`. Dispatch writes no dispatch stamp, records no hand-out,
  consumes no attempt, and bumps no generation. The next poll retries the
  row, in the same way that the CI-park, rebase-only-lane, and
  approved-advisory holds retry. An unreadable fact is never a resolution.
- **dispose.** Nothing remains to fix at the verified head. The work of the
  row was review feedback, the durable ledger proves that review evidence
  exists, every recorded finding is resolved or superseded, and no live
  review or inline comment is outstanding. The row is settled through the
  canonical settlement writer as an already-addressed fix (#1121), so no
  worker run is spent on work that no longer exists. A row with a live
  hand-out keeps its own attempt: an issuance-time disposition never settles
  an active attempt.

The reconciliation changes the payload and the baseline only. It writes no
durable ledger row and moves no evidence watermark, so the ledger keeps its
single writer and its dispatch boundary. The baseline is re-anchored only
when the row has no live hand-out at its current generation, so the baseline
of an active attempt never changes. The hand-out write is pinned on the head
values that the reconciliation read, so a head change between the
reconciliation and the write defers the hand-out to a fresh poll.

The head is verified twice, and the second verification is the authoritative
one. The first recheck runs after the review read, so a push that lands during
that read ends the reconciliation early. The second recheck runs after the
complete evidence scan — the inline comments, the review-thread states, and
the PR detail — because a push that lands during those reads leaves the
verified head stale, and the head pins of the hand-out write cannot see a
forge-only change: the queue row still carries the old heads until the sync
catches up. An attempt issued on that stale head would anchor its baseline to
a pre-push commit, and the previous push would satisfy the successor's FIXED
publication guard. A head that moved, or a head that cannot be re-read,
defers the attempt.

The reconciliation belongs to one generation, the one it read. If the
confirming read finds that the row moved to a newer generation, for example
because an operator requeued the row, then Dispatch refuses the hand-out and
undoes its own dispatch stamp. An operator requeue raises the generation
without changing the head values, so the head pins alone cannot detect this
case. The next poll reconciles the live generation and hands the row out
there.

The dispose outcome writes the row through the same conditional settlement
write as every other settlement. The write is pinned on the recorded head of
the row and on the sequence of the durable evidence ledger, because the
decision was made against those two values. The verified head stays in the
note of the history row. If the write does not apply, for example because a
concurrent poll handed the row out or new evidence arrived, then the row stays
`QUEUED` and Dispatch reports the miss. It never records a settled row that
the write did not produce.

The dispose outcome proves coverage per body, not by count. Enqueue
deduplicates identical bodies and caps stored feedback, so a raw count cannot
prove that every stored finding belongs to a cleared ledger identity: two
cleared review identities can collapse onto one stored body, while an
actionable inline comment whose thread state was unreadable — enqueued without
a ledger row of its own — adds a second, unaccounted body, and the counts then
match even though the inline finding was never evaluated. Each feedback body
is therefore bound at ingestion to the durable evidence key that produced it
(`feedbackEvidenceKeys`, index-aligned with `feedback`), and dispose requires
that every stored body's bound key name a durable review or review_comment
ledger row. A body whose key names no ledger row — a legacy row, a
dispatch-generated wall, or an unreadable-thread enqueue — proves nothing, so
the row keeps its work.

The live scan reconciles the inline evidence too, because the reviewer's
anchored findings live on the inline comment surface: a review whose findings
are all inline shows an empty summary body, and a review that sync has not
recorded yet is invisible to the ledger. An inline comment is outstanding
when it carries real, non-informational content from someone other than the
PR author and its thread was not explicitly resolved or outdated — the
ingestion gate's own filters, so the successor path and the lane-routing path
never disagree about what stands. An unreadable thread state stays
outstanding, exactly where ingestion defers. Outstanding inline comments
block the dispose outcome and join the hand-out on issue; a comment whose
ingestion-shaped body (`path:line — body`) the stored feedback already
carries is not added again. A stored entry that merely repeats the comment's
text does not cover it: it may be a review body, or a comment anchored
somewhere else, and it carries no anchor of its own. Two comments with the
same text on different files therefore both reach the worker, each with its
own anchor. An unreadable inline read, or inline comments that cannot be
classified because the PR author is unreadable, defers the attempt: the
delayed-review failure class — a hand-out with a no-body placeholder, or a
disposition over findings never evaluated — stays closed.

The gate applies to the ordinary fix lanes. The mechanical REBASE lane is
not gated: its work item is derived live by its executor, and its model-phase
marker is scoped to a head.

### Audit trail

Every transition appends an immutable `PrFixHistory` row. **Proposed** fields
extend the current row (`prisma/schema.prisma:491`) with: from/to `status`,
`generation`, actor class (worker / operator / maintainer / reconciler), and the
triggering `(identity, version)`. Prior attempts and their reasons are
preserved; reactivation never erases the record of why the item was parked or
resolved. The stale-disposition flag (rows 9, 10, 16) is a **Proposed**
per-item field with an operator read path and a clearing rule (cleared on the
next reactivation or operator requeue).

### Operator controls

| Control | Effect |
|---------|--------|
| `POST /api/pr-fix-queue/requeue` | Release `BLOCKED`, `PARKED`, or `FIXED`; fresh generation; reset attempt and reclaim budgets. |
| `POST /api/pr-fix-queue/requeue` for a `QUEUED` row whose current generation was handed out (#1840) | Release a generation that was handed out and never settled (the stale acknowledged hand-out shape); fresh generation; the hand-out state and the dispatch stamp are cleared. REQUIRES explicit `confirmWriterDead: true` — the run ledger is generation-level telemetry, never proof about the current receipt holder. Refused while the attempt classifies as `live` or `settling` (releasing would fence the in-flight or still-settling report out as stale, even with confirmation) and while the run ledger is unreadable (retryable). The write is pinned on the observed generation, dispatch stamp and the exact hand-out/receipt arrays, so a same-generation receipt rotated in after the read is never released. A `QUEUED` row that was never handed out stays refused, and so does a `QUEUED` row whose dispatch stamp names an older generation — each with its own reason. |
| Mark to `QUEUED` (maintainer tier) | Release a sticky settlement including `STALE`/`IGNORED`; fresh generation; +1 attempt. A `QUEUED` to `QUEUED` mark is NOT a release: it leaves the generation, the acknowledgement and the dispatch stamp as they are. |
| `POST /api/pr-fix-queue/requeue` for `WAITING_EXTERNAL` (**Proposed**) | Explicitly end an external wait early; today `requeue` rejects it (`src/lib/pr-fix-queue/requeue.ts:38`). |
| Maintainer hold (**Proposed**) | Explicit hold that evidence cannot override; cleared only by an operator. |
| `GET /api/audit` / `PrFixHistory` | Inspect why an item is held and what evidence has arrived since. |

## WAITING_EXTERNAL contract

`WAITING_EXTERNAL` must name a **concrete dependency**, not merely "we have not
pushed a patch." Today the status carries only a free-text note and a timer
(`markPrFixItem`, `src/lib/pr-fix-queue/settlement.ts:31`); the note is not machine
checkable, so the queue cannot tell whether the dependency resolved.

A conforming wait records:

| Field | Meaning |
|-------|---------|
| `dependencyKind` | `upstream_pr` \| `upstream_issue` \| `ci_check` \| `external_service` |
| `dependencyRef` | Authoritative identity, e.g. `org/repo#123`, `check:<name>@<head>` |
| `observedEvidence` | What was observed that shows the dependency is not satisfied |
| `recoveryTrigger` | An event predicate (`upstream PR merged`, `check <name> concludes success on head <h>`) or a cooldown recheck predicate |
| `recheckAt` | Cooldown deadline for the bounded recheck (today `retryAt`) |

Rules:

- **Lack of a patch is not an external dependency.** A worker that simply has
  not produced a fix parks as `PARKED`/`no_progress`, not `WAITING_EXTERNAL`.
- **Proposed:** a *new* wait mark without a concrete
  `dependencyKind`/`dependencyRef` is invalid and is downgraded to a
  **fail-closed** park (`PARKED`, not reactivatable by evidence) with an audit
  note; it requires an operator to requeue. The downgrade is generation-pinned
  so it cannot clobber a newer attempt, and it is **prospective only** — legacy
  free-text waits are flagged for operator action, never auto-downgraded in
  bulk (issue non-goal: "no automatic bulk requeues").
- The wait is invalidated by (a) its `recoveryTrigger` firing, (b) fresh
  actionable feedback (new generation; dependency re-checked on run), or
  (c) `recheckAt` elapsing. Whichever is first.
- Duplicate or late marks for the same generation are idempotent and do not
  extend the cooldown.

## Ownership and fencing

- **Settlement authority is the attempt token.** A report settles exactly the
  `(id, generation)` it was issued; a stale generation, mismatched repo/PR, or
  already-settled status yields `action: "skipped"` with no mutation
  (`resolvePrFixFromAgentReport`, `src/lib/pr-fix-queue/report-resolution.ts:136`; fences at `src/lib/pr-fix-queue/report-resolution.ts:192`, `src/lib/pr-fix-queue/report-resolution.ts:204`, `src/lib/pr-fix-queue/report-resolution.ts:251`). An old
  worker can never settle newer feedback.
- **Commit-time pins.** Settlement, reclaim, enqueue, and terminal-reap writes
  are generation-conditional and, where they touch the watermark, pinned on the
  exact snapshot they decided from, so a concurrent re-issue between read and
  write no-ops the loser. The terminal reap in `reconcileStalePrFixItems`
  (`src/lib/pr-fix-queue/reconcile.ts:50`) and `reconcileArchivedRepoPrFixItems`
  (`src/lib/pr-fix-queue/reconcile.ts:118`) pins each `STALE` write on `id`,
  `status`, and `generation` (#1253): a concurrent requeue or settlement that
  bumped the generation or moved the status in the read→write gap wins, and the
  reap no-ops (count 0, no history row) instead of clobbering it.
- **Hand-out ownership.** An acked attempt is protected unless every acking
  agent is provably dead (#1419: ack age past `PR_FIX_ACK_LIVENESS_MS` plus no
  recent agent activity); reclamation otherwise targets only unacked stamped
  hand-outs and counts toward `PR_FIX_MAX_RECLAIMS` (`src/lib/pr-fix-queue/claim-handout.ts:271`–`src/lib/pr-fix-queue/claim-handout.ts:623`).
  Reactivation must not clear a healthy owner's ack or duplicate an active
  hand-out.
- **Generation bump on every reactivation** is what makes old-worker settling
  safe: the consumed identity is no longer current.

## Unknown-evidence behavior

| Situation | Behavior |
|-----------|----------|
| Unparseable / unknown event kind | Do **not** advance the watermark; record an `unknown_evidence` audit entry; do **not** reopen (fail-closed against churn); bounded reconciliation re-reads authoritative state. |
| Missing head SHA on a check | Treat as actionable (conservative) but bounded by cooldown and attempt cap; re-fetch on the next pass. |
| Missing/unknown PR state | Defer; never reopen or reap into a fresh attempt (`report.unknownState`, `src/lib/pr-fix-queue/claim-handout.ts:408`). |
| Head fetch failure | Defer with an audit note; never silently absorb and never loop unbounded. |

The asymmetry is deliberate: absorbing real evidence is the bug this design
fixes, so unknown-but-plausibly-actionable evidence is conservatively
actionable; unknown-but-unverifiable evidence defers rather than fabricating a
transition.

## Negative controls (to specify before implementation)

These are the invariants implementation tests must pin:

1. **Duplicate webhook** with the same `(identity, version)` → no generation
   bump, no attempt increment, one history row per distinct observation.
2. **Replayed event** delivered out of order after a newer attempt → no-op; the
   newer attempt's state is untouched.
3. **Repeated review text** under a new review id and same `commit_id` → not
   fresh (content signature match); no reopen.
4. **Already-resolved comment** re-read by sync → not fresh.
5. **Transient `behind`** that clears before the next pass → never opens work.
6. **Budget-available `PARKED`** + fresh evidence → reopens, consumes an attempt;
   repeated cycles terminate at the cap in `PARKED`/`no_progress`.
7. **Cap-exhausted `PARKED`** + fresh evidence → no reopen, no attempt
   increment, no generation bump; stale flag set; operator requeue required.
8. **Evicted watermark key** re-read → not fresh: the durable ledger holds its
   `(identity, version)` with a transition at or before the boundary attempt's
   watermark, and the re-read mints no new transition — regardless of when it
   is re-read or what `disposedEvidence` references.
9. **Watermark reset** at a fresh attempt → the prior attempt's reason survives
   in history; no re-open of already-settled evidence.
   - **`FIXED` reopened at the attempt cap** → lands `PARKED`/`no_progress`
     **with** the stale-disposition flag (row 9), never a silent park.
10. **Old worker settle** at a superseded generation → `skipped`, no mutation.
11. **Reclaim vs ack race** — an ack landing in the read→write gap no-ops the
    reclaim; a healthy owner's lease is never cleared.
12. **Merged/closed/archived PR** → `STALE`; evidence never reactivates.
13. **Human hold / maintainer hold** — no amount of automatic evidence
    overrides a genuine human hold; only an operator release does. #1900
    scopes this control to genuine human holds: an operator-recorded
    decision (`blockedOrigin: "human"`), an unrecorded (legacy) origin, a
    human-owned claimant (#1615), or a live hand-out at the generation. A
    machine-origin hold with none of those reopens per row 16a — new-work
    admission, never an override. An unauthenticated-source claimant with
    no declared worker identity space counts here too (control 20).
14. **Unknown evidence** — unparseable input neither absorbs nor loops; it
    defers and audits.
15. **Reconcile vs requeue** — the generation-pinned reap does not clobber a
    concurrent requeue.
16. **Wait downgrade** — a new dependency-less wait parks fail-closed and is not
    evidence-reactivatable; a legacy wait is flagged, not bulk-downgraded.
17. **Delayed webhook during the attempt** — hand-out at 10:00 (watermark
    stamped); review submitted 10:05, webhook lost; worker settles
    `FIXED`/no-change (or `WAITING_EXTERNAL`) at 10:10; reconciliation first
    discovers the review at 10:15. Its ledger transition postdates the attempt
    watermark → fresh, reopen, **even though** `submitted_at (10:05) <
    disposedAt (10:10)`. A design that compares forge timestamps against the
    disposition time fails this control.
18. **Old-known replay vs `#940`** — an evidence identity already recorded at
    or before the hand-out watermark is replayed or re-read after the
    disposition, following cache eviction → no ledger transition, no reopen at
    any status **except** `FIXED` at an unchanged head, where the `#940` rule
    (row 6) reopens; and the reverse direction: repeated review text under a
    new review id at `FIXED`/unchanged head stays a no-op via content
    signature. Both directions must hold together — dedupe must not swallow
    the `#940` net, and `#940` must not resurrect anti-repetition reopening.
19. **Persistent condition across eviction and an unrelated disposition** —
    `dirty` merge state observed and recorded before the attempt; the item is
    parked by unrelated review `R`; later observations evict the `dirty` key
    from the bounded fast-path caches; reconciliation re-reads the unchanged
    `dirty` at the same head → the per-condition ledger row already holds that
    `(state, head)` version → no transition, **no reopen**, even though
    `disposedEvidence` references `R` and not `dirty`. Paired positive: a
    clean→dirty transition, or the same `dirty` observed at a new head, is a
    ledger transition and may reopen (subject to persistence, cooldown, and
    budget).
20. **Machine no-change hold gates (#1900)** — a `BLOCKED`/`human_decision`
    row reopens on fresh actionable change-request evidence (row 16a) only
    when EVERY gate holds: `blockedOrigin: "machine"`, the claimant is not
    human-owned and not unprovable (#1615: with a declared worker space, a
    name outside it is human-owned; with none declared, an
    unauthenticated-source claimant keeps the hold while authenticated
    provenance reopens), no hand-out record names the row's current
    generation, the observation is a durable ledger transition (control 8),
    and the recovery cooldown has elapsed. Each failure fails closed to the
    row 16 hold: a duplicate/replayed review, an unrecorded (legacy) origin,
    a recorded operator decision or a hold that posed a decision question to
    a human, a human-owned claimant, a live writer at the generation, or an
    observation inside the cooldown. A reopen consumes an attempt and is
    bounded by the stagnation cap exactly like row 8.

## Worked examples

### 1. Feedback arrives during execution

Item is `QUEUED` and dispatched (generation `g`). A new `CHANGES_REQUESTED`
review lands before the worker reports. It is recorded in
`postDispatchEvidenceKeys` bound to `g`. When the worker reports `FIXED`/`no_changes_needed`,
settlement sees actionable post-dispatch evidence and reopens a fresh attempt
at `g+1` (`src/lib/pr-fix-queue/report-resolution.ts:568`) instead of marking `FIXED`. Current behavior already matches
this case.

**The webhook is lost instead.** Hand-out at 10:00 stamps the attempt
watermark; the review is submitted 10:05 but its webhook never arrives; the
worker settles `FIXED`/no-change (or `WAITING_EXTERNAL`) at 10:10; the bounded
reconciliation pass first discovers the 10:05 review at 10:15. It was never in
the hand-out snapshot, so its ledger transition is recorded after the attempt
watermark and it is fresh despite `submitted_at (10:05) < disposedAt (10:10)`:
the item reopens at `g+1`. Rejecting it on a timestamp comparison against the
disposition would strand exactly the missed-event case #1244 exists to
recover — pinned by negative control 17.

### 2. Feedback arrives after no-change

Worker reports `no_changes_needed`; item becomes `FIXED` at head `H`. Later a
review requests changes on head `H` (same head) or on a newer head. With new
actionable evidence, enqueue reopens a fresh attempt (`src/lib/pr-fix-queue/enqueue.ts:288`). With the same
evidence and an unchanged head, the `#940` path reopens (`src/lib/pr-fix-queue/enqueue.ts:183`) because the
FIXED tombstone is untrusted. **Gap:** if the new feedback is repeated text
under a new review id, today it reopens; the design suppresses it via content
signature.

### 3. Feedback arrives during an external wait

Item is `WAITING_EXTERNAL` on `org/repo#123` with `retryAt = +6h`. A
`CHANGES_REQUESTED` review lands at +1h. **Current:** the item stays
`WAITING_EXTERNAL` until the cooldown (sticky at `src/lib/pr-fix-queue/enqueue.ts:278`), so the new feedback
is stranded. **Proposed:** fresh actionable feedback opens a fresh generation
immediately (row 13); the worker re-checks the dependency and, if it is still
unsatisfied, re-parks with a refreshed `recheckAt`. Alternatively, if the
recorded `recoveryTrigger` fires (e.g. upstream merged), the wait is invalidated
without waiting for the cooldown (row 12).

### 4. Feedback arrives while operationally parked

Two sub-cases:

- **Budget available** (e.g. a bare `blocked` report parked without exhausting
  the cap): after `PR_FIX_RECOVERY_COOLDOWN_MS`, fresh actionable evidence opens
  a fresh attempt (row 8); the attempt cap bounds the loop.
- **Budget exhausted** (the common `no_progress` park, created by the cap):
  fresh evidence does **not** auto-reopen (row 9). The item is flagged
  stale-disposition and an operator requeue (which resets budgets) is the
  recovery. This is deliberate: the loop is already bounded, so auto-reopening
  would only re-park or livelock. `PARKED`/`infra_failure` and
  `PARKED`/`security_failure` are not reactivated by PR feedback either — they
  need a recovery trigger or an operator, preserving fail-closed behavior.

### 5. Feedback arrives after an explicit human hold

Item is `BLOCKED`/`human_decision` on an unresolved scope question. A review
comments again. **Current and design:** the item stays `BLOCKED`; the evidence
is recorded and flagged as a stale disposition for operator visibility. Only
`POST /api/pr-fix-queue/requeue` (or a maintainer mark to `QUEUED`) releases it.
New evidence must never silently override a maintainer hold, authorization
boundary, dependency block, or unresolved scope decision. The #1900 carve-out
(row 16a) does not apply here: an explicit human hold records
`blockedOrigin: "human"`, and so does every unrecorded (legacy) origin — both
fail closed to this example. Only a machine-origin hold with no human-owned
claimant and no live hand-out reopens (row 16a).

### 6. Feedback arrives after merge/close

The PR merged. Reconcile marks the item `STALE` (`src/lib/pr-fix-queue/reconcile.ts:16`). A late webhook then
arrives. **Current and design:** no reopen; terminal states are inert. The late
observation is recorded for audit only.

## Current behavior vs gaps

| Requirement | Current behavior | Gap |
|-------------|------------------|-----|
| Fresh evidence by authoritative identity | `evidenceKeys` dedupe by identity only (`src/lib/pr-fix-queue/shared.ts:68`); `postDispatchEvidenceKeys` for the FIXED-settle path (`src/lib/pr-fix-queue/settlement.ts:410`) | No version/content-signature model; new id ⇒ fresh even for repeated text. |
| Already-resolved comments excluded | No resolution/outdated state is read (`src/lib/github-prs.ts`) | **Gap:** needs a new forge read capability. |
| Watermark sound under bounds | 40-entry FIFO + 20-entry priority caches; per-attempt reset (`src/lib/pr-fix-queue/enqueue.ts:449`) | No durable ledger and no per-attempt evidence watermark: evicted keys can read as fresh, and late-discovered events fail any timestamp-vs-disposition comparison. |
| Durable baseline for condition kinds | `merge_state`/`merge_conflict` identity derived from the state string; only bounded caches hold observations | No stable per-condition row: an unchanged persistent condition re-read after eviction reads as new, and no single disposition key can preserve it. |
| Reactivate operational parking | `PARKED` and `WAITING_EXTERNAL` are sticky to enqueue (`src/lib/pr-fix-queue/enqueue.ts:278`) | Fresh evidence does not reactivate budget-available `no_progress`; cap-exhausted parks need an explicit operator path + stale flag. |
| WAITING_EXTERNAL concrete dependency | Free-text note + timer only (`src/lib/pr-fix-queue/settlement.ts:31`, `src/lib/pr-fix-queue/external-wait.ts:52`) | No machine-checkable dependency/evidence/recovery trigger; "no patch" can masquerade as an external wait. |
| Event-driven invalidation of a wait | Cooldown only | No recovery-trigger or fresh-feedback invalidation. |
| Preserve human decisions | `BLOCKED` sticky; worker settlements pinned (`src/lib/pr-fix-queue/settlement.ts:238`) | No explicit maintainer hold distinct from `BLOCKED`; no stale-disposition flag when evidence arrives. |
| Settlement fencing | Attempt token + generation pins + ack/reclaim (`src/lib/pr-fix-queue/report-resolution.ts:136`, `src/lib/pr-fix-queue/claim-handout.ts:271`); terminal reaps are generation-AND-status pinned too (`src/lib/pr-fix-queue/reconcile.ts:50`, `src/lib/pr-fix-queue/reconcile.ts:118`) | No known gap in settlement/reclaim/reap fencing. |
| Bounded periodic reconciliation | `pr-followup` sync + `reconcile` reap closed/archived | Reconciliation reaps terminal PRs but does not apply the freshness transition table to active items. |
| Unknown evidence | Split: unknown event kinds non-actionable; unknown head actionable (`src/lib/pr-fix-queue/evidence.ts:242`) | No single documented policy; no audit entry. |

## Implementation outline (for the follow-up, not this issue)

1. Add a durable per-item evidence ledger (one row per `(item, identity)`:
   `version`, monotonic transition position, forge-side event timestamp,
   content signature) and stamp `attemptEvidenceWatermark` on every hand-out;
   extend the in-band evidence record with `(version, contentSignature,
   observedAt)` as its fast-path projection; add `disposedAt`/
   `recoveryAppliedAt`/`disposedEvidence` to `PrFixQueueItem` as audit fields
   (not freshness predicates); give `merge_state`/`merge_conflict` stable
   per-PR identities; keep `evidenceKeys` for backward compatibility.
2. Add a disposition/hold classifier (including cap-exhausted vs budget-available)
   and a single `evaluateRecovery(watermark, observation)` used by both the
   event-driven enqueue path and the periodic reconciliation pass.
3. Add structured `WAITING_EXTERNAL` fields; downgrade **new** dependency-less
   waits to a fail-closed park; flag legacy waits for operators.
4. Add `PR_FIX_RECOVERY_COOLDOWN_MS` (default 6 h) and a stale-disposition flag.
5. Extend `PrFixHistory` with from/to `status`, `generation`, actor class, and
   `(identity, version)`; extend `PrFixOutcome`/`VALID_PR_FIX_OUTCOMES`
   (`src/types/index.ts:266`) if `external_wait` is promoted to a stored
   outcome, or keep it status-implied.
6. Terminal reap writes are generation-pinned — done (#1253): each `STALE` write
   pins `id`, `status`, and `generation` (`src/lib/pr-fix-queue/reconcile.ts:50`,
   `src/lib/pr-fix-queue/reconcile.ts:118`).
7. Add the negative-control tests above.

## Open questions

- Should `infra_failure` auto-recover from a health signal, or always require an
  operator? (Design proposes: explicit recovery trigger or operator.)
- Should a maintainer hold be a new `status`/`outcome` value or an orthogonal
  column? (Design proposes orthogonal, to avoid overloading `status` further.)
- Content-signature normalization rules (whitespace, quotes, code fences) need a
  bounded, documented definition before implementation.
- Whether `external_wait` becomes a stored `PrFixOutcome` or remains
  status-implied.

## Related

- [PR-fix outcome policy](pr-fix-outcome-policy.md) — `BLOCKED` vs `PARKED`,
  budgets, operator recovery.
- [PR review-fix queue](pr-review-fix-queue.md) — queue model, generation
  identity, attempt-token settlement, hand-out acknowledgement/reclamation.
- [Worker execution contract](worker-execution-contract.md) — worker-side
  settlement and completion gates.

### Fenced attempt-requeue (Courier retry, #1491)

`POST /api/pr-fix-queue/attempt-requeue` is a fourth control in the table
above, distinct from the operator reset in kind, not just in caller:

| Control | Effect |
|---|---|
| `POST /api/pr-fix-queue/attempt-requeue` (fenced, idempotent) | Reactivate exactly the generation named by an ISSUED hand-out receipt: fresh generation, **no** `fixAttempts` advance, **no** reclaim/recovery budget reset. Refuses `STALE` (`item-closed`), `IGNORED`/`FIXED`/moved (`superseded`), `NEEDS_HUMAN` (`human-hold`), unprovable fence (`stale-generation`). |

The fence validates against the durable `AttemptIssuance` ledger written at
hand-out mint: the terminal report that failed the attempt already released
the live receipt, so only recorded issuance can authorize the retry — the
server never accepts an unfenced requeue, and the current owner of a newer
generation is never touched. A live receipt is a GUARD, never an
authorization: it names the CURRENT holder of the generation (a rotated
token at the same generation means the issuance was released and re-issued,
and the retry is refused `stale-generation` without touching that owner), but
it never substitutes for the recorded issuance — a retry whose issuance is
not in the ledger is refused even while its receipt is still held. "Another
owner" is ANY live hand-out at the fenced generation: a second receipt beside
the presented one, or a hand-out entry without a receipt (legacy rows). The
transition clears the whole hand-out state, so it would erase that owner —
the retry refuses `stale-generation` instead, and the CAS pins the hand-out
arrays so a hand-out landing inside the transaction window loses the CAS and
the retry mutates nothing.

`FIXED` is refused `superseded`: the work already moved on (the fix landed),
so a fenced retry of a stale attempt must never revert a resolved item to
`QUEUED`. Reopening a `FIXED` item stays with the evidence-driven reopen
paths (new post-dispatch evidence) and the unfenced operator reset. A
committed idempotency key replays its fresh generation from
`PrFixRequeueSettlement` with zero mutation. The `needs-human` disposition
class stays reserved to the operator reset: a retry that cannot speak for a
human is refused.
