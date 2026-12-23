# PR review-fix queue

> **Issue:** [misospace/dispatch#113](https://github.com/misospace/dispatch/issues/113)

Dispatch represents PR review-fix work as first-class assignment-layer queue items in the `PrFixQueueItem` model, with `PrFixHistory` preserving audit events. This is the native, authoritative flow — no workspace-local JSON queue is required.

## Queue item fields

Each item is deduped by `(repo, pr)` and stores:

- `repo`, `pr`, `branch`, `url`, `title`
- optional source `issue` (extracted from PR title/body)
- `lane`: `NORMAL`, `ESCALATED`, or `NEEDS_HUMAN`
- `status`: `QUEUED`, `FIXED`, `BLOCKED`, `PARKED`, `STALE`, `IGNORED`, or `WAITING_EXTERNAL`
- `outcome`: `human_decision`, `no_progress`, `infra_failure`, or `security_failure`; human decisions may also store `decisionDetail`. External waits use report outcome `waiting-external` and status `WAITING_EXTERNAL`, with a bounded cooldown before a fresh generation checks readiness.
- `reason`, `feedback[]`, `evidenceKeys[]`
- `headSha` and `author` metadata
- `generation` — Dispatch-owned work generation (see below)
- `queuedAt`, `updatedAt`, and history entries

## Ingestion paths

Dispatch accepts PR follow-up events through two paths that converge on the same ingestion logic:

### Pull-based sync

`POST /api/pr-followup/sync` periodically scans tracked repos for bot-authored PRs and collects:

- New comments on bot-authored PRs (excluding self-comments)
- `CHANGES_REQUESTED` reviews
- Failing check runs (`failure`, `cancelled`, `timed_out`, `action_required`)
- Problematic merge state changes (`behind`, `dirty`, `unstable`, `has_hooks`)

Configuration:

| Env Var | Description | Default |
|---------|-------------|---------|
| `PR_FOLLOWUP_BOT_IDENTITIES` | Comma-separated GitHub logins whose PRs are eligible | `github-actions[bot]` |
| `PR_FOLLOWUP_BOT_IDENTITY_SCOPES` | JSON object narrowing a configured login to PRs whose head repository is the base repository AND whose head branch starts with one of its prefixes, e.g. `{"renovate[bot]": ["renovate/"]}`. Fail closed when the head repo or branch is missing. Unscoped logins in `PR_FOLLOWUP_BOT_IDENTITIES` keep the legacy behavior. | Unset (no scopes) |
| `PR_FOLLOWUP_BRANCH_OWNERS` | Comma-separated repo owners allowed for queueing | All (opt-in safety) |
| `PR_REVIEWER_IDENTITIES` | Comma-separated logins of automated reviewer publishers. Only their bodies carry machine authority. No built-in default. See "Reviewer-observation intake (#1833)". | Unset (no reviewer holds; intake unchanged) |
| `PR_REVIEW_CHECK_NAMES` | Comma-separated check-run names produced by the reviewer workflow, e.g. `review`. A failed check under one of these names is decided by failure evidence instead of the generic CI gate. | Unset (every failed check keeps the generic intake) |

### Real-time webhooks

`POST /api/pr-followup/webhook` receives GitHub events in real-time:

- `pull_request_review` — CHANGES_REQUESTED reviews
- `pull_request_review_comment` — review comments on PRs
- `issue_comment` — comments on PRs (when linked to an issue)
- `check_run` — failing CI checks
- `pull_request` — merge state changes

Signature verification uses HMAC-SHA256 with `WEBHOOK_SECRET`.

**Head-repository check (#1637).** Before either path accepts PR-fix work, it
compares the PR's head repository against the base repository. They must match,
ignoring case. A fork PR fails this check. Its `branch` names a branch of the
fork, and the fix loop operates on the base repository, where that branch
usually does not exist. A missing or unreadable head repository also fails
(fail-closed). The webhook path reads the value from the event payload, so a
payload shape that carries no head repository (for example `issue_comment`) is
refused; the pull-based sync scan reads the full PR object and covers the same
comments later, while the PR is still open. The `/dispatch-fix` command path
enforces the same rule (#1622).

**Fail-closed default:** If `WEBHOOK_SECRET` is not configured, requests are
rejected with a 503 response unless `WEBHOOK_GATEWAY_MODE` is explicitly set to
`"true"` (indicating the endpoint is behind an API gateway that handles its own
authentication and signature verification).

A related endpoint, `POST /api/issues/webhook`, ingests GitHub `issues`
`labeled`/`unlabeled` events directly into the issue label cache using the same
signature-verification model (see the `WEBHOOK_SECRET` row in the README).

### Head-repository eligibility (#1637/#1638)

Fix workers operate on the base repository, but a fork PR's head branch lives
on the fork. A queue row for a fork PR can therefore never be done. The rule
(pinned in #1637, shared as `isHeadRepoOfBaseRepo` in
`src/lib/pr-fix-queue/head-repo.ts`): a writer refuses a PR whose head
repository is not the base repository (case-insensitive), and refuses outright
when the head repository cannot be verified.

Producers gated at the time of writing:

- `POST /api/pr-fix-queue/enqueue` verifies the coordinates against GitHub
  before writing: a confirmed fork answers 409, an unverifiable head repo
  answers 503, and neither enqueues (#1638).
- linked-PR materialization at next-task (which mints a queue row and can hand
  it out in the same request) refuses the materialization outright when the
  head repository is a fork or cannot be verified — no row is created (#1638).

Two more producers carry their gates in their own open changes, not in this
tree:

- pr-followup ingestion (pull-scan and webhook) is wired through the ingestion
  call sites by #1637's own PR. Until that merges, ingestion can still create
  a fork row, and a worker may be handed it before a later sync cycle drains
  it; the drain below then reaps the row.
- the `/dispatch-fix` PR comment command (#1622, added in #1634) enforces the
  same rule at its eligibility gate. That command is not a writer until the
  #1634 change lands.

The CI park/reserve/repair routes (`cipark`, `cireserve`, `cirepair`) are not
producers and carry no head-repo gate: they resolve an existing row through
its hand-out marker and write only the `ciPark*` columns through a
generation-pinned CAS. They cannot create a row, change its status, or revive
a retired one — a retired fork row stays retired through the whole CI
lifecycle — so they can neither mint nor un-gate work.

Any row from a producer that is not gated — including rows enqueued before
this rule existed — drains through the sync cycle: `reconcileForkPrFixItems`
probes each UNPROVEN active row's PR (bounded page budget, pages advancing by
a plain `id` keyset seek so pages never skip or re-read) and marks a confirmed
fork row `STALE`. An unverifiable probe defers the row to the next
cycle — an unknown fact never authorizes a terminal transition, and it earns
no proof. A confirmed match stamps the row (`headRepoVerifiedAt`): a PR's
head repository is fixed at PR creation, so the proof is durable and the
stamped row leaves the probe set until a slow re-verify bound (30 days)
re-probes it for the PR-number-reuse corner. That stamp is what keeps the
scan fair: a per-cycle scan that restarts at the oldest row only starves the
tail if rows it has already proven stay in the probe set, and every probe
outcome except an unverifiable one takes a row out of it (STALE or stamped).
Steady-state probe cost therefore tracks newly-arriving and unverifiable
rows, not the whole active population.

Operator paths stay explicit acts: an operator requeue (`POST
/api/pr-fix-queue/requeue`) or a maintainer mark is an auditable decision that
can restore any retired row.

## Feedback classification

Incoming feedback is classified as **actionable** or **needs_human**:

- **Actionable** → `NORMAL` lane: specific error messages, test failures, code-level fixes, lint complaints
- **Human decision** → `NEEDS_HUMAN` lane: an unresolved design, scope, authorization, or conflicting-requirements decision that automation cannot safely make
- **Insufficient information or operational failure** → do not classify as a human decision solely for being vague or security-sensitive; bounded no-progress, infrastructure/auth, and security failures park as `PARKED` in the `NORMAL` lane

Items in the `NEEDS_HUMAN` lane receive `BLOCKED` status and are excluded from the normal agent queue unless `include_blocked=true`.

## Reviewer-observation intake (#1833)

A missing reviewer approval is not evidence that a PR needs code changes. When
a reviewer abstains, Dispatch must not create coding work. The shared
classifier lives in `src/lib/reviewer-observation.ts`.

It reads the published `review-handoff/v1` block in the reviewer's managed
body. Trust starts with provenance: the forge-reported author must be in
`PR_REVIEWER_IDENTITIES`. The marker alone never proves ownership, because any
reader of a repository can post a look-alike block. The envelope also names
the exact head it reviewed. Dispatch acts on it only when that head is still
the current PR head.

The classifier decides a valid, current-head envelope in one of two ways:

- It carries findings, or a proven-unmet review obligation: the review is
  delivered as `REVIEW_FEEDBACK` work. This includes a `COMMENTED` review
  that carries genuine findings, and a proven-unmet obligation, which is a
  requirement the PR proved false. That is PR-owned work.
- It carries no PR-owned signal: the observation is a hold. This covers an
  INCOMPLETE review without findings, a partial or approved review that only
  carries reviewer-owned coverage gaps, and a NO-VERDICT or model-unavailable
  run with an empty handoff. A hold never creates, reopens, requeues, or
  advances stagnation of a coding attempt. It holds even when the native
  state is `CHANGES_REQUESTED` or the verdict field says `request_changes`
  over zero items.

When the envelope is absent, malformed, stale, or from an unconfigured
publisher, the machine surface decides nothing. Intake then falls back to the
pre-#1833 rules: native review state for reviews, and the actionable-comment
gate for comments. A malformed or foreign envelope never suppresses genuine
feedback, and it never certifies an approval.

Coverage statements never create work. `derived_obligation_state`, unresolved
requirement ids, and unresolved required-check ids explain why the reviewer
withheld approval. They are reviewer-owned investigation gaps. The reviewer
workflow and its retry policy own them, not a coding attempt.

A failed check under a `PR_REVIEW_CHECK_NAMES` name is coding work only when
the fetched job log names an actual PR-caused workflow or config failure, for
example an invalid workflow file. Provider, tool, quota, network, and
publication failures belong to reviewer recovery. No evidence is no decision:
the failure is recorded with `actionable: false` and enqueues nothing. Checks
under any other name keep the generic CI_FAILURE intake.

The same decision governs every path that could create or re-create work: the
pull-based sync and the webhook, the durable evidence ledger, the evidence
reopen set at settlement, and the linked-PR health materialization. The review
and check-run ledger versions carry the intake token, so a re-observation
after rollout restamps an old ledger row to the authoritative actionability.
Materialization drops a named reviewer-job check from `failing_checks`, and a
`CHANGES_REQUESTED` decision whose pending requests are all reviewer holds
drops `changes_requested`. Human changes-requested always survive. The
explicit `/dispatch-fix` operator handoff, genuine inline review comments,
rebase work, merge blocking, and required checks are unchanged. Dispatch
invents no approval.

## Ownership evidence (#1569)

Each queue row records the work's ORIGINAL CLAIMANT (`claimant` + provenance
`claimantSource`) separately from the PR author (`author`) and from the
per-generation hand-out recipients (`agentHandouts`). A fresh hand-out
recipient never becomes the claimant, and a lane re-classification never
transfers ownership. At issuance the lane gate is bidirectional (normal
cannot take frontier work; frontier cannot take normal work; an unverifiable
classification refuses both declared lanes), and a row whose ownership is
unresolved ("missing", "ambiguous", or legacy) is never auto-handed out in
any rollout mode — resolution comes from re-ingestion, an operator requeue, or
`POST /api/pr-fix-queue/claimant` (`action: "clear" | "transfer"`); #1695
sync invalidates stale `agent-label` evidence independent of mode. Rollout mode:
`DISPATCH_PR_FIX_OWNERSHIP_MODE` (default `enforce`); the mode changes the log
marker and whether the issuance-side backfill runs, never the refusal. Full
contract, provenance order, and the capability-gated `ownership` payload on the
hand-out: [pr-fix-ownership-contract.md](pr-fix-ownership-contract.md).

## Mechanical rebase lane (#1327)

A PR that goes dirty (GitHub `mergeable_state` = `dirty`, or `mergeable` = `CONFLICTING`) is not handed to the code-fix loop: a fix generation cannot rebase, so the item churned while consuming paid capacity on work a bounded local rebase can do. The queue enqueues an item of type **`REBASE`** instead — one bounded mechanical rebase attempt.

- **Trigger:** three paths enqueue `REBASE` (Normal lane, top type priority alongside the legacy `MERGE_CONFLICT`): the `merge_state` ingestion descriptor, `ingestMergeConflict`, and the linked-PR health materialization in `next-task` (the reconcile path that observes `linkedPrMergeState`). Non-conflict merge states (`behind`, `unstable`, `has_hooks`) stay ordinary fix work.
- **Contract:** the item's `feedback` is the worker contract — rebase onto the base, reconcile conflicts mechanically only (lockfiles, version strings, import order, doc indexes, adjacent non-overlapping hunks, comment-only overlaps where one side is a strict subset), push with `--force-with-lease`, run the repo's bounded typecheck after a clean rebase, and bail to a human on any semantic conflict (`blocked` + `blockReason: "human_decision"`). The queue has no merge capability, so a rebase task can never merge a PR.
- **Success:** while GitHub recomputes mergeability, the `pr_updated` report defers; the next PR-followup sync settles the row through `clearResolvedConflictItems`, which clears `REBASE` (and legacy `MERGE_CONFLICT`) rows and marks them `FIXED` against the cleared `merge_conflict` ledger baseline.
- **Failure:** the `blocked`/`human_decision` report settles the row `BLOCKED`/`NEEDS_HUMAN` (needs-human label + marker comment). The settlement records `blockedOrigin: "machine"` (#1900): fresh actionable change-request evidence can reactivate the hold through recovery row 16a — charged, cooldown-gated, and only with no human-owned claimant and no live hand-out — while an operator-recorded hold stays operator-only.
- **Bound:** "one attempt per dirty episode" is enforced server-side, not just prose. A worker's `failed` report on a `REBASE` attempt settles to a terminal `PARKED`: it never reopens a fresh attempt the way other fix types do under the stagnation budget (`PR_FIX_MAX_STAGNATION`, #1543). A bare give-up parks the same way; a semantic conflict pins `BLOCKED`/`NEEDS_HUMAN`. The bound keys on the lane the attempt was **dispatched** as (the per-attempt `attemptType` stamp next-task writes with the hand-out), not the row's mutable `type` — enqueue overwrites `type` on every re-observation, so a mid-attempt flip neither smuggles a failed rebase back onto the ladder nor terminal-parks an ordinary fix attempt. A new dirty episode is fresh evidence at a new head, which reactivates the park through the row-recovery path (#1253, cooldown-gated) exactly as it reactivates a cap-parked fix item. An unacknowledged hand-out is reclaimed by the generic reclaim sweep (recovery of an attempt that never ran, not a retry). Every transition is visible in `PrFixHistory`.
- **Reopen (#1575):** the conflict episode closes when the conflict **clears** — `clearResolvedConflictItems` marks the row `FIXED` against the cleared `merge_conflict` baseline — not when an attempt settles. A PR head never moves while a conflict persists (the base advanced under the PR), so a re-observed `CONFLICTING` at the same identity and version reads as "known evidence" forever, and a `FIXED` `REBASE` row on a still-conflicted PR kept the rebase lane idle. `enqueuePrFixItem` now reopens exactly that case as a fresh generation: incoming `type` `REBASE`, actionable observation, snapshot `FIXED`. The boundaries hold: a conflict persisting across sync cycles on an already-QUEUED row stays the one attempt (no generation churn); `PARKED`, `BLOCKED`, and `WAITING_EXTERNAL` still route through the row-recovery hold; `STALE`/`IGNORED` stay sticky; and each reopen consumes the #1543 stagnation budget (the head has not advanced), so an unfixable conflict parks at the cap instead of churning. Operator consequence: marking a still-conflicted `REBASE` row `FIXED` is transient — the next PR-followup sync reopens it; ending an episode without a rebase means `IGNORED` (or closing the PR).
- **Concurrency:** the lane is concurrency 1 with no fan-out. `next-task` defers handing out a `REBASE` item while any QUEUED rebase-lane row carries a live hand-out record (`hasInFlightRebaseHandout`), including the candidate itself — a second hand-out would put two `--force-with-lease` pushes on one branch. "Live" follows the queue's ownership semantics, not a clock: a hand-out record on a still-QUEUED REBASE row gates the lane until it is explicitly cleared — by settlement (mark/release/terminal dispositions), or by the reclaim sweep, which is the only path that ages a hand-out out (`PR_FIX_HANDOUT_TIMEOUT_MS`, default 30m, bounds the sweep's staleness population, NOT the gate): a stale UNACKNOWLEDGED hand-out is reclaimed with a generation bump that clears its hand-out state, at which point the lane is free. An ACKNOWLEDGED hand-out is deliberately never reclaimed (#1211 — the worker durably owns its generation) and gates until it settles; an acked-then-crashed rebase holds the lane until the worker reports, the dead-owner recovery ladder reclaims it once its ack ages past `PR_FIX_ACK_LIVENESS_MS` with no liveness evidence (#1419), or an operator requeues — a visibly stuck lane is recoverable, a silently shared lane is two `--force-with-lease` pushes on one branch (the earlier time-boxed gate freed the lane under a still-live hand-out once the timeout passed — a concurrency-2 window the ownership model does not license). Admission is SERIALIZED at the database boundary, not preflight-advisory: every REBASE hand-out runs inside `withRebaseLaneAdmission`, one transaction holding a transaction-scoped advisory lock (`pg_advisory_xact_lock`) across the gate read AND the dispatch stamp + hand-out push, so a competing poll's gate observes the winner's committed hand-out instead of racing past it. The lock is MANDATORY and admission fails CLOSED: when it cannot be taken (no raw SQL surface, the `lock_timeout` on the wait, an aborted transaction) the hand-out is DEFERRED and the next poll retries it — there is no unlocked fallback, because a check-then-write outside the lock is precisely the fan-out the lane forbids. Ordinary fix work never takes the lock, so it dispatches unchanged even while a rebase is live or the lane's admission is failing. The gate keys on the DISPATCHED lane (`attemptType`, falling back to the queue type): a row whose mutable `type` flipped mid-attempt belongs to whichever lane is live on it. The lane stamp is written ONLY by the hand-out append — atomically with the issued hand-out record, and pinned: the append applies only while the row still anchors the lane being issued (its `type` still matches, or `attemptType` already names it for a re-hand-out) — so a persisted stamp always has an issued hand-out behind it; a failed append leaves the row laneless and the next poll re-derives the lane from the row's live type (a concurrent flip to `REBASE` then walks the pool + admission gates) instead of trusting a stamp no hand-out ever backed. Model-pool routing (the issue's "local-only pool") is operator-declared server-side: `DISPATCH_REBASE_AGENTS` (comma or whitespace separated agent names, case-insensitive) restricts `REBASE` hand-outs to that pool — an agent outside the pool defers the candidate before the lane admission (the lock is never contended, ordinary work dispatches unchanged) and the item waits QUEUED for an eligible poller. The #1701 dual-role pool (`DISPATCH_REBASE_DUAL_ROLE_AGENTS`, comma- or whitespace-separated, case-insensitive) is a second lane-eligibility source: an agent named there also receives `REBASE` hand-outs — WITHOUT the dedicated-executor claimant exclusion that `DISPATCH_REBASE_AGENTS` names carry (see [docs/rebase-only-intake.md](rebase-only-intake.md)). The default is FAIL CLOSED: each rebase pool that is unset or EMPTY admits no agent, and the lane stops dispatching until the operator names workers — #1327 exists to keep rebases off paid cloud capacity, so a missing allowlist must not hand the lane to every polling agent (Dispatch is harness-agnostic and knows nothing about which agents run local models — the hand-off payload carries `prFixItem.fixType` so a deployment can also confine `REBASE` consumption harness-side). A bare `*` value is the explicit unrestricted opt-in for debugging/backcompat, restoring the pre-#1327 behavior where any polling worker may take the lane — as long as that worker declares the `rebase-executor:1` capability (#1532 below). A `REBASE` hand-out also needs the polling client to declare the `rebase-executor:1` capability in that same request (#1532): the pool names agents, and an allowlisted name alone does not prove the client can execute a mechanical rebase. A poll without the declaration defers the candidate, the item stays QUEUED for a capable poll, and ordinary fix work is untouched. See [docs/rebase-only-intake.md](rebase-only-intake.md).

`REBASE` is a Postgres enum value (`PrFixType`), so the schema, the migration, and the app-side type union must move together — `src/lib/pr-fix-type-enum.test.ts` guards that, and `src/lib/pr-fix-rebase-type.integration.test.ts` proves the write path against a real PostgreSQL.

## Review feedback with a merge conflict (#1689)

A PR can have review feedback and a merge conflict at the same time. The queue keeps one row per PR, and review feedback wins. A fix run can rebase while it fixes, so a `CONFLICTING` observation never flips a live review row (`QUEUED`, `BLOCKED`, `PARKED`, or `WAITING_EXTERNAL`) to `REBASE`. It records a structured marker on the row instead:

- **Marker columns:** `conflictState` holds the literal `CONFLICTING` while the marker is live. `conflictHeadSha` holds the head the observation saw. `conflictFlaggedAt` holds when the observation ran. The enqueue-side collapse in `pr-fix-queue/enqueue.ts` is the only writer.
- **Refresh:** every later `CONFLICTING` observation refreshes the marker. A head that a rebase moved updates the recorded head. The row keeps its `type`, `lane`, `reason`, and review instruction — the REBASE observation skips the #1503 escalation raise, so the collapse also never writes its own lane: a live `ESCALATED` review row is not silently lowered to the ordinary lane. The mechanical rebase wall never lands on a review row.
- **Hand-out:** the hand-out reads the marker from the same row snapshot it ships. With a live marker, the `followup-pr` task carries `mergeConflict` (`{ observedHeadSha, flaggedAt }`), and `reasons` end with the short instruction from `reviewFeedbackRebaseInstruction`: rebase onto the live base first, then apply the review fixes. The flag keys on the DISPATCHED lane (`attemptType`, the same derivation settlement uses), not the mutable `type`: a row dispatched as `REBASE` whose type later flipped to `REVIEW_FEEDBACK` ships the plain rebase hand-out, and the mirror flip keeps its review instruction. A task without a marker stays byte-identical to a pre-#1689 task.
- **Clear:** the PR-followup sync calls `clearResolvedConflictItems` on every verified `MERGEABLE` observation (`UNKNOWN` defers — an unverified read never settles the prerequisite). For a review row it clears the three marker columns and records the cleared `merge_conflict` ledger baseline. It does not touch the row's `type` or `status`. A standalone `REBASE` row still settles `FIXED` the same way. Both writes share one fenced transaction pinned to the exact marker this observation saw: a newer `CONFLICTING` that commits mid-sweep keeps its marker and its actionable baseline, and the next sweep re-decides. A ledger record that throws or gives up without writing also gives up the clear, so a cleared marker never sits over an absent cleared baseline. A ledger that already holds the cleared version is an inert replay: the clear still proceeds, and the ledger stays untouched.
- **Listing shape:** every queue listing row carries `mergeConflict`: null unless the marker is live, `{ observedHeadSha, flaggedAt }` when it is. This matches every other additive field on that projection (`ciParkState`, `semanticConflict`): the key is always present, so a consumer never has to branch on key presence.
- **Standalone conflicts:** a `CONFLICTING` PR without live review feedback (no row, `FIXED`, `CI_FAILURE`, and so on) still produces or flips to a `REBASE` item. Its ownership keeps the rebase-in-any-lane rules (#1327, #1575).

## Review evidence reconciliation and the rebase prerequisite (#1817)

The #1689 collapse keeps a review row on the review lane while its findings stand. #1817 reconciles those findings before the queue picks a lane. It also lets the mechanical rebase lane run the conflict that blocks the review work.

- **Reconciliation:** `reconcileReviewEvidence` in `pr-fix-queue/review-reconciliation.ts` reads the durable evidence ledger of the row and the live reviews of the PR. It returns `cleared`, `actionable`, or `unknown`. The verdict uses forge state only. A dismissed or approved review, a resolved thread, an outdated thread, and the own later review of a reviewer clear a finding: the later review must carry an affirmative disposition (`APPROVED` or `CHANGES_REQUESTED`) and must name the observed head. A PENDING draft, a COMMENTED-only review, and a dismissed re-review carry no disposition and never withdraw the earlier request. An author reply, the approval of another reviewer, a head move, and an unreadable forge never clear a finding. The verdict `unknown` defers, so the row keeps the #1689 behavior.
- **Cleared evidence:** a `QUEUED` review row whose findings are all cleared does not collapse — unless a dispatch stamp names the current generation, i.e. a writer holds the attempt: the lift waits for that writer to settle, and the row keeps the #1689 collapse and its marker until then. The `CONFLICTING` observation writes the type `REBASE`, so the dedicated rebase lane takes the row and the bounded model-assisted phase applies. A held row (`BLOCKED`, `PARKED`, `WAITING_EXTERNAL`) keeps the collapse, so no human hold, no security hold, and no external prerequisite is re-routed.
- **Prerequisite rebase:** a review row keeps its findings and its conflict, and it still needs a rebase. The enqueue writes the type `REBASE` when four facts hold: the findings stand (`actionable`), the row already burned one attempt without progress (`stagnationCount >= 1`), the row is idle at the current generation (a dispatch stamp naming this generation means a writer holds the attempt — the enqueue never retypes a row under a live writer), and the conflict is verified. The review reason and the review feedback stay on the row, and the findings stay in the durable ledger. The dedicated rebase lane then runs the conflict.
- **Review-lane conflict refusal (#1865):** a review-fix attempt whose pre-flight refuses the conflict as non-mechanical is a settled attempt without proven progress, and its settlement arms the `stagnationCount >= 1` guard above instead of stranding the row on a human hold. A transfer-eligible structured refusal (`nonmechanical_conflict`, #1675) on an attempt **dispatched as `REVIEW_FEEDBACK`** settles behind the transfer fence — the row `QUEUED` at the reported generation, the reporting agent's exact live hand-out receipt, no other live writer, and the PR remote head verified unchanged against the attempt baseline. The settlement consumes one unit of the #1543 consecutive-stagnation budget: an exhausted budget parks the row (`no_progress`, surfaced like every other exhaustion park), and a budget with room re-opens the review work as a fresh attempt with the review reason, feedback, lane, and claimant untouched. The next `CONFLICTING` observation then routes the conflict to the mechanical REBASE lane. The settlement never consults the episode record (a stale REBASE episode marker must not swallow it), never writes the episode or model markers, and reports `requeued`, not blocked. Every OTHER non-REBASE dispatched lane keeps the ordinary blocked treatment (a transferred fix attempt's second semantic refusal settles ordinarily, #1675), a refusal without the exact receipt, with a moved head, or with an unverifiable head still declines fail-closed, and an ordinary blocked report without the structured refusal is unchanged.
- **No lane bounce:** while the row waits on its prerequisite, a later observation of any kind does not write the type. The row keeps the mechanical lane, the review reason, and the marker. Repeated observations never mint an attempt and never move the lane.
- **Hand-out wall:** a REBASE-lane hand-out whose row carries no persisted mechanical wall — the prerequisite-flipped review row keeps its review reason and feedback for the restore — ships the canonical `rebaseWorkItem` contract instead, so the rebase executor receives the mechanical-only rules and the structured-refusal instruction, not review findings it must not act on. A pure rebase row ships its persisted wall untouched, and the model-assist path keeps its own composition.
- **Restore:** when the conflict clears, `clearResolvedConflictItems` re-queues a prerequisite row onto the review lane as a fresh attempt — but only on a verified `MERGEABLE` observation (`UNKNOWN` defers), and only when the row is verified **undispatched** at the current generation: any current dispatch evidence (dispatch stamp, hand-out, receipt, ack) defers the whole clear and keeps the marker, whatever the attempt-writer telemetry says. The classifier is generation-level advisory telemetry (#1842) and never authorizes clearing a hand-out — a finished old report alongside a current receipt still leaves a rotated writer the gate cannot see — and a live or settling run defers as well. The row waits for its normal settlement (a landed report settles the row `FIXED`, and the reopen below restores the review work) or the operator's explicit dead-writer release (#1842). The restore write is pinned to the exact generation, dispatch stamp, hand-out records, and evidence sequence the decision read, so a concurrent hand-out, transfer, or settlement misses the pin and the next sweep re-decides. The premise is re-reconciled at restore: a finding the reviewer's own later review at the observed head superseded is done, and the row settles instead of restoring. A restored row keeps its claimant, lane, reason, and feedback. A `FIXED` row restores too, because a rebase report completes the prerequisite and not the review work; a transferred repair row (#1675) that still holds standing review evidence restores the same way instead of settling `FIXED` (the same undispatched gate applies). A row that holds no standing review evidence keeps the old behavior: the marker clears and the row settles `FIXED`.

## Addressed review feedback and the review-owned wait (#1871)

A review-fix attempt can finish its work — the worker addresses the findings and
publishes a candidate — while the human re-review is still pending. The queue
must not re-dispatch a coding attempt against addressed feedback just because
the reviewer has not withdrawn the stale `CHANGES_REQUESTED` review: a head move
alone never withdraws a request (#1817), and the periodic re-read keeps
re-observing the same evidence every sweep. Two gates treated that stale
evidence as work; the #1866 incident had the same shape here.

- **The #940 tombstone net measures against the attempt baseline, and trusts
  the tombstone ONLY on a recorded wait for review evidence.** A `FIXED` row
  whose PR head has not moved since the attempt's immutable baseline
  (`attemptHeadSha`, legacy `headSha` fallback — the same baseline the
  settlement-side head-moved guard uses) is an untrusted tombstone, and
  re-detected known evidence reopens it (the #940 false-FIXED recovery). A head
  move past the baseline does NOT by itself make the tombstone trusted: an
  unrelated push, or a settlement without an authoritative approving review,
  must not permanently suppress recovery of known actionable evidence at the
  newer head. The row stays trusted ONLY while the settlement-recorded
  review-owned wait (`reviewWaitHeadSha`) names the observed head — a reopened
  row re-earns the wait on fresh proof. The wait retires REVIEW evidence only:
  check and other non-review evidence keeps the pre-#1871 #940 scope (the
  row's last observed head equals the observed head) and a recorded wait never
  suppresses that recovery, so CI and non-review recovery stay independent of
  reviewer approval. Comparing against the mutable last-observed `headSha` read
  "unchanged" one sweep after the worker's push (the last observation already
  named the candidate head) and re-dispatched the addressed feedback; trusting
  the head move alone lost the #940 recovery net instead.
- **The post-dispatch evidence gate carries a review-owned wait proof (#1871).**
  The #1119 gate reopens a `FIXED` settlement on recorded post-dispatch
  review/comment entries. Such entries do not reopen ONLY when every fact is
  positively proven (`reviewWaitProofHolds` in
  `src/lib/pr-fix-queue/evidence.ts`): the settling attempt published a
  candidate (its observed head advanced past the attempt baseline); the
  authoritative head is readable; an approval at that head stands as the
  effective review disposition (`approvalAtHead`, read through
  `fetchPullRequestReviewWaitState`) — per-reviewer, never a global timestamp
  winner: the NEWEST disposition-bearing review (APPROVED / CHANGES_REQUESTED,
  ordered by `submitted_at` then id) of a CONFIGURED reviewer identity
  (`PR_REVIEWER_IDENTITIES`) is an APPROVED review submitted at that head,
  carrying a POSITIVELY approving handoff bound to that exact head — the
  producer's `approve` verdict with a non-abstaining review result
  (`handoffApprovalSurface`; a `partial` result is the producer's coverage
  abstention and never authorizes approval) — and no newer review of that
  reviewer carrying a withheld or no-verdict handoff at that head
  (`newerWithheldReviewSurface`), so a later abstaining re-review is not ignored
  in favor of the earlier approval; any reviewer whose newest disposition is a
  changes-request at that head blocks it (a stale changes-request at an older
  head does not); CI at that head is proven green on BOTH of GitHub's CI
  surfaces — the Checks API check runs AND the older commit-status contexts
  (external CI and legacy integrations report there instead of, or in addition
  to, check runs): no failing check run or status context, none in flight, a
  completed run whose conclusion is not an explicitly success-equivalent one —
  `success`, `skipped`, `neutral` — is not green, a `failure`/`error` status
  context or a still-`pending` one is not green, a status read that cannot be
  read or recognized is not settled green, and a malformed or truncated check-
  run read is not settled green; a surface with NO contexts is vacuous on that
  surface (a check-runs-only repo stays green — GitHub's "pending" default for
  an empty status-context set is NOT treated as pending CI); no review/comment entry
  names the current head or an unrecorded head; and — the consumption proof —
  EVERY remaining entry is
  authoritatively superseded: its review identity is withdrawn by the SAME
  reviewer's own newer disposition-bearing review at the candidate head (the
  #1817 convention `supersededByOwnersLaterReview`). Head inequality alone is
  never consumption proof: a comment that first arrived after the hand-out may
  never have been seen by the worker, so delayed old-head comments, inline
  threads, and issue comments keep reopening. The approval fact is deliberately
  NOT the aggregate `deriveReviewDecision` rule: that rule lets a standing
  changes-request from ANY reviewer mask an approval at the candidate head,
  which is exactly the #1866 shape the wait exists to retire. A stale
  `CHANGES_REQUESTED` at an older head is not the newest disposition, so it
  does not block the wait; a changes-request newer than the approval (a current
  changes-request) is the newest disposition, so it does. The authoritative read
  runs OUTSIDE any transaction, is bounded, and fails closed: an unreadable
  state is no proof and the entries keep their #1119 as-is actionability.
- **The settled row records the wait.** When the proof's facts hold at a
  `FIXED` settlement (`reviewWaitRecordHead`), the settlement writes
  `reviewWaitHeadSha` = the candidate head on the SAME guarded write — including
  the #1866 shape where no post-dispatch entries exist (the standing request
  predates the hand-out; the wait retires the WORK, not the request). The
  re-decision loop re-earns the record from the fresh row and fresh entries, so
  a proof that stopped holding in the gap writes no record. The history note
  carries the deterministic reason. The record is cleared by every fresh attempt
  (`freshAttemptGeneration`) and terminal dispositions (STALE/IGNORED), so a
  reopened row re-earns it on fresh proof. The enqueue #940 net reads it — for
  review evidence it is the only thing that makes a moved-head tombstone
  trusted; non-review evidence never consults it. The record is not
  settlement-only: the enqueue net also RE-DERIVES it when the approval followed
  the report (the bullet below), so a wait the settlement could not yet certify
  is not lost.
- **New work still reopens.** Genuine new actionable review feedback, comments
  at the current head, or failing required checks reopen work on the current
  head. The proof never fires when an entry names the current head or an
  unrecorded head, when no approval at the current head stands as the effective
  disposition (a current changes-request, an approval only at an older head, a
  non-configured reviewer, or no disposition at all), when CI is not proven
  green, when the attempt published no candidate, when any recorded entry lacks
  its owner's supersession at the candidate head, or when the authoritative
  state cannot be read. A reviewer approval at the candidate head — the
  withdrawal of the stale request — is exactly the shape the wait retires; a
  fresh changes-requested is not. Evidence that lands while the settlement is
  in flight re-decides the proof on the fresh row: the gap reopen wins and the
  held wait never absorbs it.
- **The enqueue #940 net RE-DERIVES the wait when the approval followed the
  report.** The settlement-side proof can record the wait only when the
  authoritative approval ALREADY stands at settle time, but the ordinary
  ordering is the reverse: the worker pushes the candidate, reports, the attempt
  settles `FIXED` with no record, and the reviewer's approval lands after the
  push. Without a later path, every sweep would re-dispatch the addressed
  feedback through the #940 net — each reopen bumping the generation and
  charging the stagnation budget until the row parks, the #1866 failure class.
  So when a re-detected REPLAY of known review evidence (the stored version is
  unchanged) would reopen a `FIXED` row through the #940 net with no wait
  recorded at the observed head, the enqueue reads the authoritative state
  OUTSIDE the transaction (the same bounded, fail-closed read) and re-evaluates
  the acceptance proof (`reviewWaitRederivationHead` in
  `src/lib/pr-fix-queue/evidence.ts`): the authoritative head IS the observed
  head; an approval stands as the effective disposition at it (the same
  per-reviewer `approvalAtHead` derivation); CI is proven green; no recorded
  ACTIONABLE review-feedback ledger row and no post-dispatch entry names the
  observed head or an unrecorded head; and every recorded post-dispatch review
  entry is authoritatively consumed. When the proof holds, the row RE-EARNS the
  wait on the same generation-pinned guarded write and stays `FIXED` — no
  hand-out, no stagnation charge — and the history note carries the
  deterministic reason. The re-derivation deliberately does NOT require the
  settlement proof's candidate publication: trust comes from the forge's
  acceptance at the observed head, never from which attempt published, so a row
  that settled already-addressed earns the same wait when its head is approved,
  and any head move past the record invalidates it on the next observation.
  Non-actionable ledger rows are excluded from the naming fact by design: the
  approval itself is one (a record-only observation naming the candidate), and
  it is the acceptance the wait stands on, not feedback against it. A NEW
  version of any identity is new evidence and reopens as before; every unproven
  fact — an unreadable state, a head mismatch, a current changes-request, a
  not-green CI, recorded feedback at the candidate — keeps the #940 reopen
  exactly as before.
- **The QUEUED-side counterpart retires a row the #940 net reopened before the
  approval arrived.** The re-derivation above keys on a `FIXED` row, but the
  #940 net can reopen a row BEFORE the approval lands — the reopened row is
  `QUEUED` and dispatchable, and a later approval had no path back to it (repeat
  known evidence on a `QUEUED` row is sticky, so the addressed feedback would
  re-dispatch). The next re-observation after the approval RETIRES the
  dispatchable row on the same generation+status-pinned guarded write (settle
  `FIXED` + record the wait), scoped to `REVIEW_FEEDBACK` rows so CI and
  mechanical recovery stay independent of reviewer approval. Retirement
  additionally requires a COMPLETED ATTEMPT CYCLE — the row sits at
  `fixAttempts >= 2` (a brand-new never-dispatched row is at the schema default
  1, and only a row whose attempt settled, was reclaimed, or cycled re-enters
  dispatch) — and a positively undispatched generation (the dispatch-stamp pin
  fences a concurrent hand-out landing in the read→write gap). The issue retires
  an attempt that published a candidate or equivalent evidence a completed
  attempt awaits re-review; it never retires evidence a worker never held, and
  never under a live writer. Every other unproven fact keeps the sticky decision
  exactly as before.
- **Remaining path: no approval while the row churns.** The re-derivation
  re-earns the wait only while the row is `FIXED` and the forge accepts the
  observed head. When the approval never lands — or lands only after the
  consecutive-stagnation budget is exhausted — the preserved #940 recovery
  reopens the row on EVERY sweep: each reopen dispatches a hand-out and charges
  the budget until the row parks at `PR_FIX_MAX_STAGNATION` (default 5). The
  consequence is repeated hand-outs plus a park notice, not a single bounded
  one — the untrusted-tombstone recovery working as designed (a `FIXED` claim
  without authoritative acceptance stays recoverable), with the park notice as
  the operator surface. This is the prescribed fallback, not an oversight: #1871
  conditions the review-owned wait on an authoritative approval at the head,
  green CI, and consumed work, and forbids holding unprovable work — a worker
  without established addressed/consumed evidence "must not be falsely marked
  FIXED," and the safe review hold must be distinguished from unknown/unresolved
  work. Retiring before the forge accepts would drop a finding on the worker's
  own unverified assertion. The churn is bounded by approval latency and ends at
  the stagnation park; once the approval lands, the re-derivation stops it.
  Whether Courier should report "implementation complete,
  awaiting reviewer" instead of a no-change NeedsHuman in that shape is a
  cross-repo contract question (#1871): the Dispatch-side wait cannot certify a
  proof the forge did not yet hold.

## Endpoints

### Enqueue

`POST /api/pr-fix-queue/enqueue` — Creates or updates a queue item. Requires `DISPATCH_AGENT_TOKEN` bearer auth. Duplicate evidence keys are not added twice; new feedback and metadata append to the existing `(repo, pr)` item.

**Request body:**
```json
{
  "repo": "org/repo",
  "pr": 42,
  "lane": "normal",
  "reason": "PR review: CHANGES_REQUESTED",
  "feedback": "Change X to Y",
  "evidenceKey": "review:org/repo#42:123"
}
```

### List queued items

`GET /api/pr-fix-queue/queued?lane=normal&include_blocked=false` — Returns queued items for a lane, ordered by `queuedAt`, `repo`, then `pr`. Requires auth.

### Mark item status

`POST /api/pr-fix-queue/mark` — Marks an item `FIXED`, `BLOCKED`, `PARKED`, `STALE`, `IGNORED`, or `WAITING_EXTERNAL` and records a history event. Requires auth. The body may include an `outcome` (`human_decision`, `no_progress`, `infra_failure`, or `security_failure`) and a `decision` object (`question`, `options`, and `evidence`) when recording a human decision; a `BLOCKED` mark without a `decision` gets a synthesized `decisionDetail` built from the note (#1340). A worker-tier `BLOCKED` mark may escalate a same-generation `PARKED` item (#1340); every other overwrite of a recorded `BLOCKED`/`PARKED` stays refused without operator `allowStickyReclassify`. Worker-tier bearer marks are hand-out-bound (#1428): the request must come from a **bound** credential (`DISPATCH_WORKER_TOKENS`; the legacy unbound `DISPATCH_WORKER_TOKEN` is refused) and may settle only rows whose `agentHandouts` carry that agent's `<agentName>@<generation>` marker at the settled generation; a row the caller does not hold returns `403` with `reason: "not-handed"` — a caller-binding refusal, distinct from the row's outcome vocabulary. Maintainer-tier callers stay unconstrained. A duplicate `WAITING_EXTERNAL` mark at the same generation remains idempotent without extending the cooldown (#1231), but for a bound worker that replay is granted only to the agent recorded as having started the wait; another bound worker gets the same `403` `not-handed` refusal and no row (#1430). A wait started by a maintainer/operator records no waiter and replays only to unscoped callers.

**Request body:**
```json
{
  "repo": "org/repo",
  "pr": 42,
  "status": "fixed",
  "note": "Pushed fix and validation passed",
  "generation": 2
}
```

`generation` is **required for bearer (agent/bridge) marks** — a bearer request without it is rejected with `400` (`generation is required for agent/bridge marks (#1074)`) — and optional for operator paths (OIDC session, basic auth, disabled mode), which keep the unconditional behavior for compatibility. When supplied, the write is generation-conditional: if the item's current generation no longer matches, the request is rejected with `409` and nothing is mutated (the caller's read predates a re-issued attempt). A `FIXED` mark additionally re-reads the item's per-attempt `attemptHeadSha` baseline before writing; if the PR head has not moved since the attempt was recorded, the item is refused `FIXED` (back to `QUEUED`, or `BLOCKED` once the attempt cap is spent) — and the refusal never transiently stores `FIXED`. Every fresh attempt (enqueue reopen, requeue, mark back to `QUEUED`, refusal) records its baseline from the newest head Dispatch has observed, so a sync that sees the worker's push before its report cannot turn a real fix into a refusal. A mark for an unknown item returns `404`.

`POST /api/agents/{agentName}/tasks/report` accepts optional `blockReason` and `decision` fields for a blocked follow-up report. `blockReason` is one of `human_decision`, `no_progress`, `infra_failure`, or `security_failure`; `decision` may include `question`, `options`, and `evidence`. A bare `outcome: "blocked"` without `blockReason` is classified as `no_progress` and parks the item rather than declaring a human decision.

## Assignment queue behavior

`GET /api/agents/:agentName/queue` prepends queued PR review-fix items before ranked issue work. This preserves the worker contract: review-fix work is consumed before selecting new board work.

Lane filtering applies to both PR-fix items and issue work:

| `lane` param | PR-fix filter | Issue filter |
|--------------|---------------|--------------|
| `normal` | `NORMAL` lane, `QUEUED` status only | `normal` lane, excludes `backlog` |
| `escalated` (or `gpt` as a deprecated compatibility alias) | `ESCALATED` lane, `QUEUED` status only | `escalated` lane |
| *(none)* | All lanes, `QUEUED` status only | Excludes `backlog` and `done` |

The implementation is generic: there are no hardcoded agent names or repository names.

## Deduplication

Items are deduplicated by `(repo, pr)`. The repo is case-folded
(`normalizeQueueRepo`) on every write and identity lookup, because the unique
key itself is case-sensitive while GitHub is not — otherwise `Org/Repo` and
`org/repo` would be two rows owning the same PR and the second could shadow a
`BLOCKED` verdict (#1145). When the same PR receives additional feedback:

- New feedback strings are appended (up to 12, unique)
- New evidence keys are appended (up to 40, unique)
- Metadata (branch, title, headSha, author) is refreshed
- A new `PrFixHistory` entry records the enqueue action

## Agent workflow for PR fixes

Workers consuming from the agent queue should:

1. Check `GET /api/agents/{agentName}/queue?lane=normal` — PR-fix items appear first in the response array
2. For each `type: "pr-review-fix"` item:
   - Verify the PR is still open and authored by the expected bot account
   - Checkout the queued branch, fetch latest changes
   - Read `feedback[]` to determine requested fixes
   - Apply minimal changes, validate locally
   - Push to the same branch, comment on the PR
   - Mark fixed via `POST /api/pr-fix-queue/mark` with `status: "fixed"`
3. If no PR-fix items remain, consume from ranked issue work

## Work generation identity

Each queue item carries a Dispatch-owned `generation` (integer, starts at `1`). `GET /api/agents/{agentName}/next-task` surfaces it on `followup-pr` tasks that are backed by a queue item:

```json
{
  "type": "followup-pr",
  "pullRequest": { "repoFullName": "org/repo", "number": 42 },
  "prFixItem": { "id": "cktz...", "generation": 2 }
}
```

- `prFixItem.id` — stable for the persistent `PrFixQueueItem` row.
- `prFixItem.generation` — changes only when Dispatch creates a fresh dispatchable attempt: an explicit requeue from `BLOCKED` or `FIXED`, genuinely new evidence reopening a resolved item, recovery from a no-progress `FIXED` tombstone (#940), or the refused-`FIXED` head-SHA rollback. Repeated reads, repeated sync of known evidence, and updates that stay within the same active attempt never change it.
- `prFixItem.originalClaimant` / `prFixItem.claimantSource` (#1582) — additive: the identity that originally owned the work, mirrored inline on every hand-out so a gate-enforcing consumer that never negotiated the `pr-ownership-evidence:1` capability still receives it. See [PR-fix ownership evidence contract](./pr-fix-ownership-contract.md).

Together the pair answers "which distinct unit of PR-fix work is this". Consumers should treat `(id, generation)` as opaque work identity — for example, to key their own per-attempt records — and must not derive queue policy from the number. `generation` is an integer; the SHA-256 hex derivation from this change's first revision was superseded before ever shipping, so no released contract exposed a string form. Follow-up tasks discovered by linked-PR health are materialized into a `PrFixQueueItem` before hand-out and therefore always carry `prFixItem` (see "Linked-PR follow-up ownership" below); a hand-out never ships without one.

For downstream consumers that also report results through `POST /api/agents/{agentName}/tasks/report`: reports accept an optional opaque `idempotencyKey` that makes retries safe — a retry with the same key and payload returns the original `agentRunId` (with `duplicate: true`) and never re-runs PR-fix resolution; the stored resolution is replayed when it has been persisted, and otherwise the response carries an explicit `action: "skipped"` resolution. The same key with a different payload is rejected with `409`, as is a claim whose referenced run was deleted; an unexpected persistence failure returns a structured `500` whose retry lands in the duplicate branch. Full contract: [the worker-contract skill](../.agents/skills/dispatch-worker-contract/SKILL.md).

**Attempt-token settlement.** `tasks/report` accepts the attempt token as `prFixItem: { id, generation }` — the same pair `next-task` issued on the `followup-pr` task the worker was dispatched. The token is the settlement authority for the PR-fix queue:

- **Token present** → the report settles exactly that item + generation. A missing item, a report repo/PR that doesn't match the token's item, a stale generation (the attempt was re-issued after dispatch: new evidence, requeue, refused-`FIXED` rollback), or an already-settled status all produce an `action: "skipped"` resolution with no mutation. Every status write in settlement is generation-conditional, so a concurrent re-issue between the check and the write still lands as a no-op (commit-time revalidation).
- **Token absent** (legacy report) → the queue is **never** mutated: the report matches the item (so the response stays informative) but takes no action and makes no GitHub calls. A worker that was never issued an attempt can no longer settle an item.

The token is part of the report's canonical payload, so it participates in `idempotencyKey` replay semantics: a retry with the same key and a different `prFixItem` is a `409`, exactly like any other payload change.

## Linked-PR follow-up ownership (#1145)

The queue is the single owner of dispatchable follow-up attempts. Linked-PR
health (failing checks, requested changes, merge conflicts) is only a
*discovery* signal: it never produces a task of its own.

- **Any existing row wins.** If a `PrFixQueueItem` exists for the PR — in any
  status, any lane — the linked-PR scan defers to it. A `BLOCKED` /
  `NEEDS_HUMAN` verdict is never bypassed. This check deliberately does **not**
  consult the cached `linkedPrNeedsFollowup` column: that column is refreshed on
  a reconcile cadence and can lag the row's creation, so a stale `false` must
  not let the issue through to implement pickup on a PR the queue is holding
  back.
- **First discovery materializes.** A PR with follow-up health and no queue row
  is created as a real row (lane derived from the issue's lane: default →
  `NORMAL`, escalation → `ESCALATED`, otherwise `NORMAL`) with an `enqueue`
  history entry, then handed out through the normal generation flow. Creation
  is create-only against the `(repo, pr)` unique key: a concurrent
  `enqueuePrFixItem` wins and its row is never mutated or reopened.
- **`needs-human` PRs are skipped.** The label is read from the PR, which is
  where `surfacePrFixBlocked` applies it. If the label read fails, the
  candidate is skipped for that poll rather than materialized — a transient
  GitHub failure must not be what bypasses a human-intervention verdict.
- **No identity-less hand-outs.** A worker is never issued a `followup-pr`
  task without a `prFixItem: { id, generation }` token, so dropping a task no
  longer causes it to be re-served on every poll.

### The owning issue is deferred from implement pickup

While the queue owns a PR for this poll, the linked *issue* is withheld from
ordinary implement work for that poll. Without this, a worker handed the issue
as an `implement` task would push to the very PR the queue is holding back —
bypassing a `BLOCKED` verdict and re-creating the starvation loop. The same
applies to an issue whose PR-fix item was already handed to this agent.

`next-task` then returns the next independent issue, or idles with a
distinguishing reason:

```json
{ "type": "idle", "shouldRun": false,
  "reason": "No work available (2 ready issues deferred: linked PR follow-up is owned by the PR-fix queue)" }
```

A grooming-admission hold and a queue-owned deferral are reported together when
both apply. Note the deferral is **not** time-bounded: an issue whose PR sits in
`BLOCKED` stays deferred until an operator requeues or resolves the item, or
until a health reconcile observes the PR closed.

## Status lifecycle

```
QUEUED → FIXED (completed)
QUEUED → BLOCKED (genuine human decision)
QUEUED → PARKED (bounded exhaustion, infrastructure/auth failure, or security failure)
PARKED → BLOCKED (worker escalation: a parked attempt that turns out to need a human decision, #1340)
QUEUED → STALE (no longer relevant)
QUEUED → IGNORED (deliberately skipped)
```

`BLOCKED` in the `NEEDS_HUMAN` lane is reserved for genuine unresolved design, scope, authorization, or conflicting-requirements decisions. It is surfaced with the `needs-human` label and a `<!-- dispatch-pr-fix-blocked -->` marker comment that renders the decision question, options, and evidence. Bounded retry/no-progress exhaustion, infrastructure/auth failures, and security failures instead become `PARKED` in the `NORMAL` lane, with a diagnostic `<!-- dispatch-pr-fix-parked -->` comment and no `needs-human` label. Evidence-driven reactivation releases budget-available operational `PARKED` items (row 8) and machine-origin `BLOCKED`/`human_decision` holds with no human-owned claimant and no live hand-out (row 16a, #1900); operator-recorded `BLOCKED` holds, fail-closed parks, and cap-exhausted parks stay operator-only — an explicit operator requeue (or a maintainer mark to `QUEUED`) releases them. See [PR-fix recovery on fresh evidence](pr-fix-recovery-policy.md) for the freshness model, the reactivation rules, and the `WAITING_EXTERNAL` dependency contract.

### Stagnation guard

The loop stop is a consecutive-stagnation budget, not a lifetime attempt count (#1543). `PR_FIX_MAX_STAGNATION` (default 5) bounds how many attempts IN A ROW may end without authoritative progress before the item parks as `PARKED` with outcome `no_progress`; it never adds the `needs-human` label. Progress is proven only from durable source state: the observed PR head advancing past the consumed attempt's baseline (`attemptHeadSha`, with the legacy `headSha` fallback). A proven progress event resets the stagnation count to 0, so a head-advancing reviewer/fixer loop iterates for as many rounds as it needs. A deferred done-like settlement counts as one of those attempts: it ends without a verified settlement and never opens a fresh attempt, so it follows the same progress rule as every other consumer — a settlement that observed the PR head advancing past its baseline proves progress and RESETS the count, while one that observed no movement consumes a unit of the budget (#1866). The deferred settlement's baseline is the head observed at the **last deferral** (`deferredHeadSha`), because the deferred attempt is the one that produced the head: against the attempt's own baseline every deferral reads "advanced", the count never accumulates, and the row is re-dispatched at the same generation without bound. Evidence that lands while the item is already `QUEUED`, such as the other inline comments of the same review, is the same attempt and never counts. `fixAttempts` still counts every dispatched attempt for telemetry and attempt-chain reporting; it is no longer a stop condition. The retired `PR_FIX_MAX_ATTEMPTS` env is no longer read. `POST /api/pr-fix-queue/requeue` resets both the attempt count and the stagnation count.

## Outcome classification

`BLOCKED` is for genuine human decisions; `PARKED` is for bounded exhaustion and fail-closed operational/security failures. See [PR-fix outcome policy](pr-fix-outcome-policy.md) for the classification, surfacing, budgets, and operator recovery contract.

## Hand-out acknowledgement and reclamation (#1211)

A hand-out is stamped when `next-task` issues a `followup-pr` task (the item's
current generation is recorded in `dispatchedGeneration`/`dispatchedAt`). The
stamp belongs to the hand-out, not the row: **every fresh attempt mints a new
generation AND clears `dispatchedGeneration`/`dispatchedAt` alongside the
per-agent hand-out records** (`handoutReceipts`/`agentHandouts`/`handoutAcks`/
`handoutAckTimes`) and the dispatched-lane stamp (`attemptType`) — all through
the single `freshAttemptGeneration()` helper. A row that re-entered the queue as
a fresh attempt but kept a current-generation stamp read as "already handed out
at this generation", so a completed rebase episode transferring back to its fix
work (or a #1817 review-lane restore) never re-dispatched until an operator
requeue (#1864). To
prove the stamped hand-out reached a live worker, the worker acknowledges it
**after durably creating the run that owns the work**:

- `POST /api/pr-fix-queue/ack` — body `{ repo, pr, generation, agentName }`.
  Bearer auth only (or `DISPATCH_AUTH_MODE=disabled` for dev); basic / OIDC
  sessions are rejected with 403 because they would otherwise let any signed-in
  user forge an ack for any (repo, pr, generation). The route also enforces
  the worker identity-scope gate from #1129 / #1207: a worker-tier caller
  must be **bound** to the agent it is acking for, so the legacy
  `DISPATCH_WORKER_TOKEN` (which has no binding) is refused with 403, and a
  bound credential for the wrong agent is refused with 403. Maintainer-tier
  bearers (`DISPATCH_AGENT_TOKEN` / `DISPATCH_MAINTAINER_TOKEN`) pass
  through and may ack for any agent the hand-out table actually stamped —
  the operator escape hatch for the reclaimer sweep. The subject of the ack
  is the body's `agentName` (#1425): it is **not** equality-checked against
  the audit-only `auth.actor` (the self-reported `x-agent-name` header with
  an `"agent"` fallback), so a client that carries its agent binding in the
  body without an identity header — e.g. Courier's dispatch adapter — is
  honored at maintainer tier. The defenses against forging are the bound
  gate (worker credentials) and the hand-out table itself: an ack for an
  agent that was never handed the stamped generation is refused `403`
  (`not-handed`). The underlying write is generation-pinned and idempotent: a
  repeat ack for the same `(agent, generation)` returns `200` with
  `alreadyAcknowledged: true`, a late ack for an older generation is
  refused `409` (`generation-mismatch`), a non-`QUEUED` item is refused
  `409` (`not-queued`), an item that was never stamped is refused `409`
  (`not-stamped`), and an item that was stamped but not handed to the
  authenticated agent is refused `403` (`not-handed`). The write is a CAS
  pinned on `id + generation + status + handoutAcks`, so a concurrent
  reclaim, settlement, or ack that moves the row in the read→write gap
  no-ops it. Worker tokens may call it (a worker acks its own hand-out);
  the sweep below is maintainer-only.
- MCP `ack_pr_fix` wraps the same endpoint.

An unacknowledged hand-out older than `PR_FIX_HANDOUT_TIMEOUT_MS` (default
30 min) is treated as abandoned (the executor likely died before creating its
run) and reclaimed by `POST /api/pr-fix-queue/sweep`, also scheduled in-process
as the `pr-fix-sweep` job:

- **Default-disabled** (`DISPATCH_PR_FIX_SWEEP_INTERVAL_MS=0`). Until every
  worker that takes a pr-fix hand-out durably acks it after Create, an active
  sweep can wipe in-flight CoderRuns that simply never acked and dispatch a
  fresh attempt. Opt in by setting a positive interval. The operator endpoint
  `POST /api/pr-fix-queue/sweep` is the audit-friendly alternative for a
  small set of items — it is a maintainer-only POST and runs the same code
  path as the scheduled job, so the lock + report shape are identical.
- The sweep is bounded and paged: it filters on `dispatchedAt < now - timeout`
  so ineligible rows never occupy the head of the queue, and pages through
  eligible rows until a short page returns. Multiple workers writing the same
  `dispatchedAt` advance past the cursor deterministically.
- A **reclaimed** item is reopened as a **fresh generation** — a new work
  identity — but `fixAttempts` is **not** bumped, because the hand-out never
  reached a worker. The CAS pins the exact `handoutAcks` snapshot the sweep
  read, so an ack landing in the read→write gap no-ops the reclaim.
- An **acknowledged live attempt whose owner shows liveness is never
  reclaimed**: the ack pins the generation and every terminal write (STALE,
  BLOCKED, fresh-generation) is CAS-pinned on the same `handoutAcks` snapshot,
  so a worker that acknowledges mid-sweep is not clobbered. (The next bullet
  defines when an acked generation stops being protected.)
- **Dead-owner recovery (#1419):** the durable ack is no longer authoritative
  forever. Each ack records a landing timestamp (`handoutAckTimes`, parallel to
  `handoutAcks`); past `PR_FIX_ACK_LIVENESS_MS` (default 24 h) an acked
  generation is reclaimable through the same bounded ladder when EVERY acking
  agent is provably dead — no recent `AgentRun` activity by the agent (the
  operative guard: workers heartbeat per task cycle), plus a defensive probe
  for an open `AgentRun` associated with the `(item, generation)` attempt.
  Probes and probe errors fail closed; legacy acks without a timestamp are
  dated by the dispatch stamp so already-stranded rows stay recoverable. Queue listings expose the stuck generation
  (`handoutAcks`, `dispatchedAt`, `dispatchedGeneration`) and a derived
  `idleReason`; the observability snapshot counts `overdueAcked`.
- **Settled generations held by a stale acknowledged hand-out (#1840):** an
  acknowledgement pins a generation only while its attempt runs. When the
  attempt ends and the row stays `QUEUED` at that generation, the holder is
  skipped for re-hand and the item strands. The run ledger's attempt identity
  `(item, generation)` is generation-level telemetry: `tasks/report` stamps it
  after checking repo/PR and the issued generation range only — never the
  agent, the hand-out token, or a successful settlement — and a
  same-generation release/reclaim (#1256, #1340) rotates a fresh receipt onto
  the same generation. So no automatic pass may clear an acknowledged hand-out
  from ledger evidence: an aged report from a former holder cannot prove
  anything about the current receipt holder, and clearing a live one would
  fence its later report out as stale. The release is therefore an operator
  escape hatch: `POST /api/pr-fix-queue/requeue` accepts such a row only with
  an explicit `confirmWriterDead: true`, refuses `live`, `settling`, and
  unreadable-ledger attempts, and CAS-pins the generation, the dispatch stamp
  and the exact hand-out/receipt arrays so a receipt rotated in after the read
  survives untouched. The refusal also carries an opaque SHA-256 fingerprint of
  that hand-out state. A confirmed retry echoes the fingerprint as
  `snapshotToken`, and the server refuses a release whose fingerprint no
  longer matches, so a confirmation that outlived a receipt rotation never
  releases the new holder. The fingerprint is a digest, so raw receipt tokens
  never leave the server. Automatic recovery waits for settlement evidence tied to
  the current receipt (#1840 stays open).
- **A deferred done-like settlement retires its own hand-out (#1864).** The
  settlement boundary is the release point: a report that ends the attempt
  without settling the row releases the REPORTING agent's receipt-fenced
  records through `releaseAgentHandout`, exactly like the #1340 `BLOCKED` and
  #1256 capacity paths. The live case was a REBASE prerequisite: the rebase
  succeeded and was force-pushed, but GitHub computes `mergeable` asynchronously,
  so the success report deferred on the merge-state gate and (before the fix)
  released nothing. The row then sat `QUEUED` at a generation holding dispatch
  evidence every recovery owner correctly defers on — the #1817 restore writer
  gate (a `QUEUED` row restores only verified-undispatched, #1842), the REBASE
  lane's concurrency-1 self-gate, and the enqueue routing arms — while #1419
  never ages out an acked hand-out of a still-heartbeating agent. Only the
  operator `confirmWriterDead` release moved it.
  This releases the REPORTER's records and nothing else: it is fenced on the
  report's own `handoutToken` (a missing or rotated token releases nothing,
  fail-closed), and the stamps survive while any OTHER hand-out is still live
  at the generation. It is not a weakening of the #1842 fence or #1419: no
  pass clears a hand-out it does not hold.
- **A deferred done-like settlement is bounded (#1866).** The released row is
  dispatchable again, so the deferral is bounded by the row's
  consecutive-stagnation budget (#1543) — the queue's only bounded loop stop.
  A deferred attempt ends WITHOUT a verified settlement, so it consumes the
  budget on the same terms every other consumer does: a settlement that observed
  the PR head advancing past its baseline proves progress and RESETS the count,
  and one that observed no movement consumes a unit. Without the bound, a PR
  whose merge state never verifies (a conflict the fix lane cannot clear, a
  mergeability GitHub never computes) is re-dispatched at the same generation
  round after round, burning one worker attempt each time. At the cap the row
  parks (`PARKED`/`no_progress`, surfaced to the operator) instead of being
  re-dispatched — the same shape every other exhausted-budget park uses.
  The budget is consumed only when the deferral actually re-armed the row
  (while another live hand-out keeps the stamps, the row stays pinned and no
  re-dispatch can happen), and only by a report that ended a LIVE attempt (a
  replay, a token-less or rotated report, and a lost release race retire
  nothing and spend nothing).
  The baseline the movement is measured against is the head observed at the
  **last deferral** (`deferredHeadSha`), not the attempt's own
  `attemptHeadSha`: the deferred attempt is the one that produced the head, so
  the attempt baseline reads "advanced" on every deferral, the count is pinned
  at 0, and the row is re-dispatched at the same generation without bound. The
  attempt's baseline cannot be re-based instead — it is the #1074 head-moved
  guard's baseline, and moving it would refuse the fix the worker already
  published. The first deferral of an attempt compares against the attempt's
  own baseline (the sibling rule, unchanged); every later deferral compares
  against the previous deferral's observation, so consecutive deferrals measure
  the movement between them and the budget accumulates.
- **A deferred REBASE attempt ends the mechanical lane's episode (#1866,
  #1327).** The mechanical rebase lane gets ONE attempt per DIRTY episode. A
  deferred REBASE attempt has spent it — the lane's success path (the rebase
  published) is exactly what the merge-state gate could not verify — so the
  deferral parks the row instead of re-dispatching it as another mechanical
  rebase of the same episode. The park is fail-closed (`infra_failure`): PR
  evidence never reopens it, and it is NOT surfaced on the PR (a "parked"
  comment would outlive the hold). The conflict-clearing sweep is its only
  automatic release: once the PR's merge state verifies, the prerequisite
  completed and the row returns to the review lane as a fresh attempt (or
  settles when no review work stands) — no operator requeue, which is the
  point of #1864. A deferred ordinary fix-lane attempt is not parked by the
  lane rule; it follows the budget above.
- A **merged or closed** PR goes `STALE` (nothing left to fix).
- A **hard-deleted** PR also goes `STALE` (#1641). A hard-deleted PR is in no
  PR listing, so the merged and closed reap never sees the row. Two routes run
  an item-driven deleted-PR reap (`reconcileDeletedPrFixItems`): the
  pr-followup sync and the issues reconcile route. The reap is item-driven, so
  it needs no tracked repository: both routes run it even when the tracked
  repository list is empty, before their no-tracked-repos early return (#1651).
  Both empty paths sit behind a GitHub-credential check: no credential, no
  probes. Without one, every presence probe answers `unknown` before it
  reaches the forge, each due row still counts as considered and is stamped,
  and a doomed pass rotates the one-hour re-verify window on clean-looking
  zero-error counts without reaping anything. The pr-followup sync fails the
  whole request with 500 in that case. The issues reconcile route keeps its
  404, and its body reports
  `prFixQueueDeletedReapSkipped: "no-github-credential"` instead of reap
  counts (#1652 review).
  The reap probes the per-PR endpoint for the rows it reaches. A confirmation
  needs three facts:
  - The per-PR endpoint answers `404`.
  - The repository reads through the same credential.
  - The repository's PR listing does not show the PR.

  The row then gets the same generation-AND-status-pinned terminal write. Any
  other answer defers the row and never reaps it. That includes a `404` at an
  unreadable repository, a transport failure, a rate limit, a listing that
  could not be read, a listing that cannot prove the absence, and a listing
  that still shows the PR. The reap fails open, like the archived-repo reap.
- The listing read is bounded and cached for one pass. The reap reads one
  listing per repository per pass, and it reads a listing only for a row whose
  per-PR endpoint already answered `404`. A queue of present PRs therefore
  pays no listing traffic at all. A pass reads at most 10 repositories'
  listings. A row outside that budget defers, and the rotation brings it back
  in a later pass. The read stops as soon as it can prove the candidate's
  absence: the listing is sorted newest-first and PR numbers grow with
  creation time, so a read that has passed the candidate's number has seen
  every PR that could be it, and a repository with more than 500 PRs can
  still prove a recent PR's absence. The proof rests on the listing's
  `created_at` order: records that share a second are ordered arbitrarily, so
  the read closes a second only when the next record carries another one, and
  a candidate that shares a second with a smaller number is judged only once
  that whole second has been read. A listing the read cannot order — or
  cannot enumerate, because a record carries no number — proves nothing at
  all. The read stops after 500 records at the latest, and a candidate whose
  number the read never reached still defers. The listing names the
  repository directly, so a row whose repository is no longer tracked stays
  eligible.
- The listing budget is a deferral, not an error. When a pass exhausts the
  budget of 10 repository listings, the row whose listing read the budget
  refused was never considered. The pass stops at that row, so the deferred
  row and every row after it keep their rotation position and lead the next
  pass. The rows the pass considered before the budget ran out stay stamped.
  Reaching the budget never counts as an error. Without this rule the same
  first 10 repositories consumed the budget on every pass, and a confirmed
  deletion in a later repository stayed unconfirmed and unreaped forever.
- The deleted-PR reap is bounded and it rotates through the queue (#1641
  review). The pass reads at most 100 queue rows and issues at most 50 per-PR
  probes. It reads the rows that it considered least recently first. It stamps
  every row that it actually considered, including the rows whose probe
  answered unknown. The stamp is the column `prPresenceCheckedAt`. A stamped
  row leaves the head of the order until the re-verify bound of one hour
  elapses. Every row the pass did not consider stays unstamped, so it leads
  the next pass. Two bounds cut a pass short and both leave the rows they cut
  off unstamped. The probe bound leaves the rows the pass never reached
  unstamped, and the listing budget leaves the row that hit the budget
  unstamped together with every row after it. Two properties follow from
  this. The pass never restarts at the same head, and rows that answer
  unknown forever can no longer hide a confirmed deletion behind them. Both
  routes read the same stamp, so running both routes one after the other does
  not probe the same row twice. Two routes that run at the same time can
  still overlap by one pass, because each route stamps the rows it considered
  only at the end of its pass.
- The worst case for one pass is 150 HTTP requests. A pass issues at most 50
  per-PR probes. It issues at most 50 repository reachability reads, and only
  after a `404`. It reads at most 10 repository listings, and each listing
  costs at most 5 pages. A healthy queue of present PRs spends far less,
  because the reachability read and the listing read only follow a `404`.
- **Unknown PR state** defers the item (`unknownState`): a possibly-closed PR is
  never reclaimed into a fresh attempt.
- Past `PR_FIX_MAX_RECLAIMS` (default 3) the item parks as `PARKED` with
  outcome `no_progress`; it does not become `BLOCKED` or enter the
  `NEEDS_HUMAN` lane. Operator requeue resets the recovery budget.

### Migration handling for pre-existing stamped rows

The `20261009000000_add_pr_fix_handout_acks` migration intentionally backfills
**no acks**: a row that was stamped by `next-task` before this column existed
starts at `handoutAcks = []` and `handoutReclaims = 0`. A sweep enabled
immediately after deploy will therefore see those rows as "never acked" the
moment they cross `PR_FIX_HANDOUT_TIMEOUT_MS`, even when a worker is actively
running them. If you enable the sweep on a deployment with in-flight Courier
work, drain (or explicitly requeue) the queue first, or set
`PR_FIX_HANDOUT_TIMEOUT_MS` to a value larger than the slowest worker's
expected run time, so the pre-existing rows have a chance to ack through the
new route.

### Migration handling for the deleted-PR reap stamp

The `20261116000000_add_pr_fix_presence_probe_stamp` migration adds the
nullable column `prPresenceCheckedAt` and backfills no value. Every row that
existed before the deploy therefore reads as never considered, so the whole
active queue is due at once. The first pass after the deploy probes at most 50
rows. The rotation then spreads the remaining rows over the following passes.
No row is skipped and no row is probed twice because of the migration.

The CI job applies this migration to a copy of the production schema that
carries production-shaped rows. The check proves the additive column and the
rotation index landed, the pre-existing rows survived with their values
intact, and the column back-fills nothing.
