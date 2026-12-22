# Escalation lane transfer (#1917)

A worker can hit a design question that it cannot answer alone. Failing the
attempt spends a fix round. Parking the issue for a human wastes a worker that
an escalation lane can absorb.

The `escalated` outcome is the third path. The worker reports the question it
could not answer. Dispatch moves the ISSUE to a designated escalation identity
on a designated lane, and the question travels with the item. The attempt did
not fail, and the issue is not parked for a human. The work moved.

> **Issue:** [misospace/dispatch#1917](https://github.com/misospace/dispatch/issues/1917)
> **Peer contract:** misospace/courier#930
> **Date:** 2026-12-21

## The report

```http
POST /api/agents/{agentName}/tasks/report
Authorization: Bearer <TOKEN>
Content-Type: application/json

{
  "taskType": "implement",
  "outcome": "escalated",
  "repoFullName": "org/repo",
  "issueNumber": 42,
  "summary": "the retry budget has no obvious owner",
  "escalation": {
    "target": "design-review-lane",
    "decisionNeeded": "Which schema owns the retry budget?",
    "alternativesConsidered": ["Retry per call", "Retry per batch"],
    "evidence": "the two traces",
    "workCompleted": "the reproducer"
  }
}
```

`outcome: "escalated"` is a member of the task-report outcome vocabulary. It
is a TRANSFER, not a settlement: no PR-fix generation advances, no fix attempt
is spent, and the issue is not parked for a human.

## The `escalation` block

| Field | Required | Bound | Meaning |
|---|---|---|---|
| `target` | Yes | 253 characters | The operator-configured escalation target. Exact match, no surrounding whitespace. |
| `decisionNeeded` | Yes | 8192 characters | The question the escalation identity has to answer. |
| `alternativesConsidered` | No | 8 entries, 2048 characters each | What the worker already weighed. |
| `evidence` | No | 4096 characters | The evidence backing the question. |
| `workCompleted` | No | 4096 characters | What the worker finished before it stopped. |

The rules:

- The block must be an object.
- `target` must be a non-empty string WITHOUT surrounding whitespace. A padded
  target is refused, never trimmed: the peer refuses one too, and trimming it
  here would route the escalation somewhere the worker never named.
- `decisionNeeded` must be a non-empty string once trimmed.
- `alternativesConsidered` must be an array of non-empty strings when present.
  It defaults to an empty list.
- `evidence` and `workCompleted` are optional strings. An empty string counts
  as absent.
- Unknown keys are ignored, so a newer peer can add fields without breaking an
  older Dispatch.
- `decisionNeeded` and every alternative are stored trimmed; `target` is not.

## Rejections

Every rejection returns HTTP 400 with `{"error": "<message>"}`, and nothing
is written: no agent run, no queue item, no claimant change.

| Rejection | HTTP 400 message |
|---|---|
| The block is not an object | `escalation must be an object` |
| `target` is missing or not a string | `escalation.target must be a string` |
| `target` is blank | `escalation.target must be a non-empty string` |
| `target` has surrounding whitespace | `escalation.target must not have surrounding whitespace` |
| `target` is over the length bound | `escalation.target exceeds the maximum length (253 characters)` |
| `decisionNeeded` is missing or not a string | `escalation.decisionNeeded must be a string` |
| `decisionNeeded` is blank | `escalation.decisionNeeded must be a non-empty string` |
| `decisionNeeded` is over the length bound | `escalation.decisionNeeded exceeds the maximum length (8192 characters)` |
| `alternativesConsidered` is not an array | `escalation.alternativesConsidered must be an array` |
| Too many alternatives | `escalation.alternativesConsidered exceeds the maximum count (8)` |
| An alternative is not a non-empty string | `escalation.alternativesConsidered[<n>] must be a string` / `... must be a non-empty string` |
| An alternative is over the length bound | `escalation.alternativesConsidered[<n>] exceeds the maximum length (2048 characters)` |
| `evidence` / `workCompleted` is not a string | `escalation.evidence must be a string` / `escalation.workCompleted must be a string` |
| `evidence` / `workCompleted` is over the length bound | `escalation.evidence exceeds the maximum length (4096 characters)` / `escalation.workCompleted exceeds the maximum length (4096 characters)` |
| The report has no issue coordinates | `an escalated report requires repoFullName and issueNumber` |
| The target is not configured | `escalation target "<target>" is not a configured escalation target` |

The target row above applies only to a report that has never been accepted.
An EXACT retry — the same agent replaying an idempotency key whose dedupe row
already exists — passes this gate even when the operator removed the target
or made its lane non-claimable since, so a transfer that was already
authorized and half-applied can still finish against the destination the
hand-off row persisted. A retry whose transfer was never durably authorized
then refuses inside the transfer with the non-terminal
`target-unavailable` reason (a later retry proceeds once the operator
restores the target); every other already-accepted retry replays or resumes
as described under "The durable hand-off".

An `escalation` block on a report whose outcome is NOT `escalated` is ignored
completely: it is not parsed, not hashed, not persisted, and never refused.

## The capability negotiation

The `escalation-outcome` capability (version 1) is the peer half of the
contract. A polling client declares it on `next-task`:

```
capabilities=rebase-executor:1,pr-ownership-evidence:1,escalation-outcome:1
```

Dispatch answers with a verdict in the intake acknowledgment:

```json
{ "name": "escalation-outcome", "requested": 1, "granted": true }
```

- `escalation-outcome` at version 1 is granted ONLY when the deployment has a
  usable target (see the operator configuration below). With no target that
  resolves — none configured, none valid, or every configured lane
  non-claimable — the verdict is `{ "granted": false, "reason":
  "not-configured" }`: a grant is a promise that the report endpoint can honor
  the outcome, and a peer that took that promise would give up its own blocked
  fallback for a report this instance then refuses. The configuration is read
  per poll, so the grant appears as soon as the operator configures a target.
- Any other version is not granted (`unsupported-version`).
- A peer that never declared it is unaffected: nothing about its polls,
  hand-outs, or settlements changes.

The capability is negotiated, never inferred from an agent name or a lane
name. It is the peer's half of the contract; Dispatch's half is the target
configuration below.

## The operator configuration

`DISPATCH_ESCALATION_TARGETS` holds a JSON **array** of objects:

```json
[
  { "target": "design-review-lane", "lane": "frontier", "identity": "escalation-agent" }
]
```

| Field | Meaning |
|---|---|
| `target` | The name a worker reports as `escalation.target` (exact, case-sensitive). |
| `lane` | The configured CLAIMABLE lane the escalated item lands on. |
| `identity` | The agent identity that takes the item over (the `agent/<identity>` label). |

The rules:

- Unset or empty configures no target. Every `escalated` report is then
  refused (fail closed), and `escalation-outcome:1` is not granted either, so
  a peer keeps its own blocked fallback instead of reporting an outcome that
  cannot land.
- The value must be valid JSON and an array. Anything else configures no
  target and is reported once on stderr.
- Each entry is validated INDEPENDENTLY: a bad entry is dropped with a
  message naming the problem, and the other entries still load.
- A duplicated `target` keeps the FIRST entry and drops the later one:
  ambiguity fails closed.
- At most 32 entries are loaded; the rest are dropped with a message.
- `target` must be a non-empty string without surrounding whitespace; `lane`
  and `identity` must be non-empty strings (trimmed).
- A target whose `lane` is not a configured CLAIMABLE lane never resolves: an
  escalation lane nobody can pick up from would strand the item. If that is
  true of EVERY entry, the deployment has no usable target and the capability
  is not granted either.

## What the transfer does

When the report is accepted, Dispatch:

1. checks that the reporting worker owns the issue. The live `agent/<name>`
   label is the proof, because the local cache can lag the forge. A worker
   that does not hold the label cannot move another worker's item;
2. checks that no other agent holds a live claim on the issue (a live lease
   or an active work record), and that the issue carries no third `agent/*`
   label. A foreign claim or a foreign label means the item changed hands
   after the escalation was authorized, so the transfer refuses;
3. writes the durable hand-off row (see below) BEFORE any GitHub write;
4. adds `agent/<identity>` FIRST and only then removes the outgoing
   `agent/<name>` label — additive label writes only, never a whole-label-set
   write. The order is the crash-window contract: the item never sits with no
   `agent/*` label at all, so a retry always reads the source label as the
   epoch that authorized the transfer. The writes run inside the per-issue
   mutation guard, so a claim cannot run at the same time and an operator
   override cannot slip between the check and the write;
 5. releases the reporting worker's lease and AgentWork records, so the new
    owner can take the issue (a live lease keeps the item out of the queue for
    every other agent). No other agent's records are touched. The release is
    fenced to the claim the hand-off row RECORDED when the transfer started —
    the live lease row (id + claim token) and the active AgentWork ids — never
    to whatever claim the agent holds when the call runs: a same-identity
    retry whose first attempt already released the claim would otherwise
    delete the destination's fresh claim by agent+issue (#1918 review);
6. commits the local mirror (`labels`, `currentLane`), the lane-history row,
   the durable `escalated` lifecycle event, and the applied mark of the
   hand-off row in ONE transaction.

The lifecycle event carries the brief, so the escalation identity receives the
question when it picks the item up:

```json
{
  "kind": "escalated",
  "source": "agent-report",
  "metadata": {
    "target": "design-review-lane",
    "decisionNeeded": "Which schema owns the retry budget?",
    "alternativesConsidered": ["Retry per call", "Retry per batch"],
    "evidence": "the two traces",
    "workCompleted": "the reproducer",
    "lane": "frontier",
    "identity": "escalation-agent",
    "outgoingAgent": "the-reporting-agent"
  }
}
```

## The durable hand-off

One `EscalationHandoff` row per issue holds three things: the brief, the
recoverable state of the transfer, and the consumption mark.

The row is written before the GitHub writes. It records the plan (the
`agent/*` labels the transfer still has to remove), the progress (what already
landed on the forge), the brief, and the identity of the escalation.

A transfer that dies half-way therefore leaves a record. A report that is
retried finishes the hand-off instead of skipping it: the retry reads the
live labels, writes only the missing labels, and commits the mirror and the
`escalated` event. A report that carries an idempotency key and lands in the
duplicate branch still finishes an INCOMPLETE transfer.

If the transfer's PROCESS dies mid-write rather than merely failing one
call, the per-issue mutation guard is left `executing`, and only a retry of
the same report can finish the half-applied hand-off. So a retry that is the
SAME `escalation-transfer` operation from the SAME agent may re-enter a guard
whose holder has gone SILENT past the operator override's own window —
evidence no live holder can produce (the heartbeat, the bounded remote calls,
and the fenced region's commit-time re-stamp all keep a live row fresh, and a
steal attempt against a fenced region serializes behind its row lock and
fails the silence predicate there). A merely-slow holder keeps its anchor:
the takeover CAS misses and the retry waits with `issue-busy` as before. No
other operation and no other agent gets this re-entry, and the takeover only
opens the door to the durable row — the epoch classification, the ownership
proof, and the fenced writes still gate everything the retry may do.

The row also carries the report's idempotency key — the REPORT epoch. The
duplicate branch is scoped to its OWN report: it finishes its own incomplete
transfer and replays its own applied one. It never resumes — or overwrites
the epoch of — another report's IN-FLIGHT (pending) hand-off: that is
`no-pending-transfer`. What it may do against a row that is no longer in
flight is start its own transfer: when the first attempt died BEFORE its
durable write (the issue was busy — including while an earlier report's
APPLIED row sat on the issue and a different request held the guard), the
retry runs the full transfer, whether it finds no row at all or a spent
(applied) row of another epoch. The report's own side effect never started,
so stranding it would lose the escalation forever; the full transfer
re-proves the live `agent/<name>` ownership before it replaces the spent
row, so a stale replay cannot write anything unless its worker provably
owns the item again.

"my durable write never landed" must not be provable by ABSENCE alone,
though: once a NEWER escalation replaces the row, a completed report and a
never-started one are indistinguishable, and when the issue later returns to
the original worker its live label would justify re-running the stale brief
 again. Each completion therefore leaves a RECEIPT — a digest binding the
 reporting agent to the idempotency key — written with the applied mark and
 carried across later replacements. A duplicate that finds its own receipt
 replays as already applied and writes nothing. The agent is part of the
 receipt because keys are unique only per agent, and the row keeps a bounded
 window of the most recent receipts.

 Because that window is bounded, the completion is ALSO stored on the report's
 dedupe row (`escalationTransfer`), the same pattern as the PR-fix and close
 resolutions: the duplicate branch replays that stored result before it ever
 consults a hand-off row, so "this report's transfer completed" lives exactly
 as long as the duplicate detection that trusts it. A completion reached by a
 resume is persisted the same way. The transfer writes that stored completion
 in the same transaction as the applied mark, so the completion and the mark
 appear together or not at all.

  The TERMINAL revocation (`assignment-revoked`) is stored and replayed the
  same way (#1918 review): a revocation is a decided result, not a retryable
  refusal, so the route persists it on the dedupe row and a duplicate replays
  it — before any hand-off row is consulted. The transfer backs that up: a
  REVOKED row is terminal for its own report key, so a retry that replays the
  revocation directly (the persist having failed, say) also never falls
  through to a fresh ownership proof and transfers the issue again. A FRESH
  report — another key — still starts a new transfer over a revoked row: the
  revocation is terminal for its key only.

 The TERMINAL supersession (`superseded`) closes the same window from the
 replacement side (#1918 review): a NEW transfer that replaces ANOTHER report's
 PENDING hand-off retires that report's key ATOMICALLY with the swap — the
 terminal `superseded` result is written to the replaced report's dedupe row in
 the same transaction as the row replacement. Without it the replaced report's
 retry would find a consumed row of a newer epoch — neither its own pending row
 to resume nor its own applied row to replay — and once the issue returned to
 its reporter it would re-transfer on the stale brief. A resume rewrites its OWN
 epoch and retires nothing, and an APPLIED row's owner already carries its
 terminal completion, so a replacement over an applied row retires nothing.

 The transfer RE-READS the report's stored answer under the issue guard before
 it starts anything (#1918 review). The report route reads that dedupe row
 BEFORE it calls the transfer, and a NEWER same-identity escalation can
 supersede this report in between: the newer report retires this report's key
 with the terminal `superseded`, and the older duplicate — whose route read a
 null result — would then find the newer APPLIED row (a DIFFERENT report epoch,
 so no replay), still see its own live `agent/<name>` label, and replace the
 newer hand-off with its stale brief. The recheck runs where the superseding
 transfer committed, under the same guard, and replays the terminal answer
 instead of starting a transfer. Only a TERMINAL answer is replayed: a
 retryable result (a failed attempt) leaves the transfer free to run.

Replay is scoped to the epoch, NOT to the brief text: the same question
re-escalated under a FRESH key (the operator gave the item back to the
original worker and the worker escalated again) is a NEW transfer, with a new
 hand-off row, a new `escalated` event, and a freshly-armed brief. Only an
 INCOMPLETE resume skips the ownership proof (its row already shows the
 transfer owned the label); a fresh key re-proves it.

 The resume is fenced to the ASSIGNMENT EPOCH it authorized. The row records
 what landed on the forge — including "both sides landed" right after a fully
 successful label write — and the resume only continues while the live labels
 still match that progress: the destination label the transfer installed must
  still be live, and the source label may only be live while the row still
  owes its removal (or while it IS the destination's own label — the shared
  case below). If an operator unassigned the destination or handed the
 item back to the original worker after the forge writes (and the local
 completion transaction died before the applied mark), replaying the original
 report refuses with `assignment-revoked` instead of reinstalling the
 destination label over the operator's decision.

 The resume also derives its destination from the ROW, not the current mapping
 (#1918 review): the row is the durable record of the decision the forge
 already carries. If the operator remaps the target's identity or lane between
 the row's write and the retry, the resume finishes the transfer the row
 authorized — the persisted identity's label is the one it checks and re-adds,
 the persisted lane is the one the item lands on, and the row keeps its own
 identity across the rewrite — instead of reading the remapped identity's
 missing label as a revoke, clearing the original destination's brief while it
 still owns the issue, and re-homing the item to an identity the escalation
 never named.

 The row records each step of the write, so the resume can tell its own work
 from somebody else's. The transfer writes the progress "the destination's
 label landed" right after the add succeeds — with the removals STILL owed —
 and the progress "the removals landed" after the removals succeed. Those
 writes stay outside the fenced transaction on purpose: the progress must
 survive a later failure inside the write region.

 Because the add lands first, the source label is the ONLY epoch the resume
 reads: while it is live, an add that the row recorded as attempted but never
 confirmed is this transfer's own unfinished work and the retry re-adds it;
 a crash there never leaves the item without an owner. (An older ordering
 removed the source label first, which left a window with no `agent/*` label
 at all, where the retry could not tell its own missing add from an operator's
 revoke.)

 The progress write cannot land before the removals — it records what HAS
 landed — so a process that died between a removal landing and that write
 left the row still owing the removal while the label was already gone. The
 transfer therefore ALSO records the labels whose removal it ATTEMPTED,
 durably, BEFORE the removal calls (`removalsAttempted`), and a replacement
 row starts clean. The attempt marker is what lets the resume tell the two
 apart: an ATTEMPTED label that is gone is this transfer's own removal whose
 progress write a crash lost, and the resume completes it; without the
 marker, the crash would strand the issue between owners with its brief
 undelivered.

  With that progress in place, the resume refuses in three cases. The
  destination label the transfer installed is gone. The source label is live
  again while the row does not owe its removal. The source label is gone while
  the row still owes its removal AND no removal was ever attempted, which
  means somebody else removed it. In the third case the assignment was revoked
  before the transfer wrote anything, so the replay refuses with
  `assignment-revoked` instead of moving the item to the escalation identity
  over the operator's decision.

  The second case does NOT apply when the escalation destination is the
  reporting identity itself (#1918 review): an operator may map a target onto
  the same agent on another lane, and then the source label IS the destination
  label, its removal was never owed, and its liveness is the expected state.
  Reading it as a re-grant would terminally revoke an unchanged assignment on
  every retry after a failed local completion. The first case still catches an
  operator removing the shared label, and a third agent's label is still an
  ownership conflict.

 That refusal is TERMINAL for the report key that produced it (#1918 review):
 the row is marked REVOKED, the result is stored on the report's dedupe row,
 and every later retry of the same key replays the revocation instead of
 falling through to a fresh ownership proof — a revoked row is neither
 pending nor applied, and the fresh proof would otherwise pass once the
 operator hands the issue back to the source, letting the old report transfer
  it again. A fresh report (another key) is a new escalation decision and
  starts a new transfer over the row.

  The claim cleanup is fenced to the claim the row RECORDED (#1918 review).
  When a NEW transfer starts, it records the source claim it is authorized to
  release — the live lease row (id + claim token) and the active AgentWork ids
  — on the hand-off row, and the release at the end of the transfer deletes
  ONLY that lease (CAS'd on id + token, so a re-claimed row with a fresh token
  or a re-created row with a fresh id never matches) and releases ONLY those
  AgentWork ids. A RESUME keeps the row's recorded fence; it never re-reads the
  live claim. Without the fence, a same-identity transfer — a target mapped onto
  the reporting identity — whose first attempt released the claim and then died
  before the final local transaction would have the retry release by
  agent+issue again, deleting the fresh claim the destination (the same agent)
  acquired in between. A replacement row records the new transfer's own fence.

A hand-off is CONSUMED when the escalation identity acquires the claim. The
transfer installs the destination's `agent/<identity>` label, so that claim
changes neither a label nor (usually) a status, and the claim recorder emits
no event. The claim writes the consumption mark instead, and a later poll of
the escalation identity carries no brief. A claim recorded after the
hand-off was applied consumes it as well — but only ever a claim BY THE
DESTINATION IDENTITY.

An assignment change by ANYONE ELSE ends the hand-off instead of consuming it
(#1918 review). Every authoritative assignment path through Dispatch — claim,
unclaim, unassign, the assign action, the operator work reassign, and the
generic label routes that clear an `agent/*` label — records
the change against an unconsumed hand-off: a claim or assign by an agent other
than the destination identity, or the removal of the destination's own
`agent/*` label, marks a PENDING row REVOKED and strips deliverability from an
APPLIED row (its completed record stays, so the report retry still replays
`applied`). Marking the PENDING row REVOKED also stores the terminal
`assignment-revoked` result on the OWNING report's dedupe row (#1918 review):
the hand-off row is replaceable — a newer escalation supersedes it — and a
revocation that lived only on the row would disappear with it, letting the
original key's later retry pass a fresh ownership proof and re-transfer the
issue on its stale brief once the item returned to the original reporter. The label snapshot the resume fence reads cannot tell a
force-claim landing inside the unconfirmed-add window from the transfer's own
crash — both read "source label live, add unconfirmed" — so the change is
recorded where it happens: the brief stops, and the report retry replays the
terminal `assignment-revoked` instead of reinstalling the destination's labels
over the operator's decision. The source agent's own label coming off is NOT a
revocation: the item still sits with the destination, the brief is still owed,
and the resume finishes the removal the row already owes. The invalidation is
best-effort, like the consumption mark — a failing write never fails the
assignment change — and the resume's live-label fence still refuses every
change the label state can prove. Release-only paths (capacity handoff, the
ownership reconciler, stale-work recovery) release a claim; they grant no
assignment, and an unconsumed hand-off's issue carries no destination claim
for them to release — the resume fence reads their label-state divergence.

The brief is DELIVERABLE once the destination's `agent/<identity>` label is on
the forge, which the row records as `incomingApplied` — not only after the
transfer's final local transaction committed. A transfer whose forge writes
landed and whose local completion transaction failed therefore still delivers
its decision. The consumption mark spends only a deliverable hand-off, so a
claim never consumes a hand-off whose brief was never owed, and the
destination's own live claim does not block the retry that finalizes the
transfer: a third agent's claim still refuses it with `foreign-claim`. The
retry proves the destination from the LIVE label, not from the row's
confirmation flag: in the window where the add landed but its progress write
did not, the row still claims the label never landed, and gating the exemption
on that flag would strand the hand-off behind the destination's own force-claim
— every retry refusing while the row's flag keeps the brief undeliverable. A
destination lease whose label the forge does not carry is not addressed to the
escalation, and stays foreign.

Deliverability is proven against the LIVE label set, not against the row's
`incomingApplied` flag alone (#1918 review). The flag says the destination's
label LANDED; it does not say the label is still there. A removal that never
went through Dispatch's assignment paths — a label cleared on the forge, or a
removal route that did not invalidate the row — would otherwise leave every
later poll offering the old brief as actionable, and the destination would act
on an issue that is not its own. A hand-off whose destination no longer holds
the issue is invalidated (recorded like every other assignment change) and is
not delivered; a live read that FAILS defers exactly that issue, because a
brief withheld for a proven lost assignment is lost for good.

The brief is delivered to the escalation identity alone. The shared queue
serves the items of other agents too (`includeClaimed=true` returns them
directly), so the brief never rides along with an item the requesting agent
cannot act on. It carries the decision, the evidence, and what the reporting
worker completed.

Delivery is NOT tied to the task type, only to the identity and to the issue
still carrying the hand-off: the `escalation` block rides the `implement`
hand-out of the transferred issue, a `followup-pr` hand-out whose linked issue
is that same issue (the transfer can land while the earlier lane's PR is still
settling), and — when the poll could not hand the issue out at all, because
the PR-fix queue owns its linked PR, an issue-side hold withholds it, or a
preserved `status/*` label keeps the issue out of the implement queue — the
`idle` response, whose `reason` also names the target. And because a
destination kept busy with UNRELATED work would otherwise never see an idle
response, every next-task response — idle or not — carries
`pendingEscalations` when this identity has one (#1918 review round 6). The
decision therefore never disappears behind PR-fix settlement or unrelated
dispatch. Delivery does not consume the
hand-off; only the destination's claim does, so a brief that was not acted on
is offered again on the next poll.

The brief is loaded by DESTINATION IDENTITY, independently of which task types
the poll may receive. That includes the rebase-only intake: the mode serves no
issue work, but it is still this identity's poll, so a destination that polls
only in that supported mode must still receive its decision. Its `idle`
response carries the brief and the pending list like any other idle response.
A brief that could not be loaded never takes the mechanical lane down with it:
the rebase-only poll dispatches no issue work, so no issue can be claimed
without its brief, and the deferral rides the response for the operator.

Every delivered `escalation` block carries its issue coordinates (`repo`,
`issueNumber`): the idle response names no item, so without them the
destination could not tell which issue the decision belongs to. And because a
single `escalation` block is only the OLDEST brief, the response additionally
carries `pendingEscalations` — every unconsumed hand-off
addressed to this identity, oldest-applied first, each entry carrying its OWN
full brief (the same bounded block: decision, alternatives, evidence,
work-completed, lane, identity) with REQUIRED coordinates. The destination
may not be able to claim the oldest issue at all, so a later escalation listed
without its decision text would stay unreadable while the oldest one holds;
 every entry must therefore be self-contained. The listing is scope-identical
 to the brief itself: the destination identity's own, unconsumed, open-issue
 hand-offs only.

 A brief that is never delivered is lost for good as soon as the destination
  claims the issue, because that claim consumes the hand-off. So a poll that
  cannot load a brief does not dispatch the affected issue. If the consumption
  evidence cannot be read, the affected issues are exactly the loaded hand-offs,
  and the poll defers them. If the hand-off read itself fails, the affected set
  is unknown, so the poll dispatches no issue work at all for that identity. A
  missing hand-off table is the one exception: no hand-off row can exist then,
  so no brief can be lost and the poll keeps today's behavior. The response
  names the deferral in `escalationDeferral`, with the affected issues when they
  are known.

  The deferral gates PR-fix issuance too (#1918 review). The issue-queue filters
  cover implement pickup and the linked-PR follow-up path, but a QUEUED PR-fix
  candidate is a separate list: without the gate, the poll could hand out a
  `followup-pr` task for the very deferred issue — work on an issue whose
  decision the destination never received. So a PR-fix candidate whose issue is
  deferred is not handed out (it stays QUEUED for a healthy poll), and under an
  unknown affected set no PR-fix candidate is handed out at all. The REBASE-only
  intake keeps its intended behavior: it serves no issue work, so the deferral
  gates nothing there and the mechanical lane keeps serving.


## What is deliberately NOT touched

An escalation is a transfer, not a failed attempt. Dispatch does not:

- advance a PR-fix generation or increment `fixAttempts`;
- settle, park, or re-queue a PR-fix queue item;
- park the issue for a human (neither the terminal no-PR conclusion park nor
  the repeated blocked-settlement park applies to it);
- close or comment on the issue, and create no issue on GitHub;
- change the `status/*` label.

## Fail-closed rules

The transfer refuses rather than half-applies:

| Situation | Result |
|---|---|
| The issue is not tracked | `applied: false`, reason `issue-not-tracked` |
| The issue is not open | `applied: false`, reason `issue-not-open` |
| The live labels cannot be read | `applied: false`, reason `live-labels-unavailable` |
| The reporting worker does not own the issue | `applied: false`, reason `not-assigned` |
| The issue carries another agent's `agent/*` label | `applied: false`, reason `ownership-conflict` |
| Another agent holds a live claim on the issue | `applied: false`, reason `foreign-claim` |
| Another writer holds the issue (the mutation guard) | `applied: false`, reason `issue-busy` |
| The anchor was lost before the GitHub write | `applied: false`, reason `guard-lost` |
| A GitHub label write fails | `applied: false`, reason `github-label-write-failed` — the local mirror is NOT committed, and the hand-off row stays pending so a retry can finish the transfer |
| The target's lane is not configured | `applied: false`, reason `lane-not-configured` |
| An accepted report's retry finds no current target, and its transfer was never durably authorized | `applied: false`, reason `target-unavailable` — non-terminal, so a later retry proceeds once the operator restores the target; a retry that DOES face its own pending hand-off resumes against the row's persisted destination regardless of the current configuration |
 | A retried report faces another report's PENDING hand-off | `applied: false`, reason `no-pending-transfer` |
 | An operator revoked or re-granted the assignment after the transfer recorded the landing | `applied: false`, reason `assignment-revoked` — the resume is fenced to the epoch its row records, so a replay cannot reinstall the destination label. An assignment change through Dispatch that lands inside the unconfirmed-add window is recorded against the hand-off itself (the label snapshot cannot tell it from the transfer's own crash), so the retry replays the terminal revocation there too |
 | An authoritative assignment change takes the issue away from an unconsumed hand-off (claim, assign, unclaim, unassign, or operator reassign by/away from another identity) | the hand-off ends where the change happens: a pending row is marked REVOKED, an applied row loses deliverability (its completed record stays), so the brief stops and the report retry refuses with `assignment-revoked` instead of reinstalling the destination's labels over the operator's decision |
 | A resume faces a target remapped since its row was written | the resume finishes the transfer the ROW authorized — the persisted destination identity and lane — never the current mapping's identity |
| An operator revoked the assignment before the transfer attempted the removal | `applied: false`, reason `assignment-revoked` — the source label is gone while the row still owes its removal and never attempted it, so the resume does not move the item over that decision; a removal the transfer ATTEMPTED is its own, and the resume finishes it |
 | A retry of a report whose transfer was revoked | the revocation replays as a TERMINAL result for that report key — stored on the dedupe row, and a REVOKED row is terminal for its own key — so a second retry never falls through to a fresh ownership proof and transfers the issue again; a fresh report (another key) still starts a new transfer |
 | A NEW transfer replaces ANOTHER report's PENDING hand-off | the replaced report's key is retired with the TERMINAL `superseded` result, stored on its dedupe row in the same transaction as the row swap — so the replaced report's retry replays `superseded` instead of finding a consumed row of a newer epoch and re-transferring on its stale brief once the issue returns to it; a resume rewrites its own epoch and an applied row's owner already carries its completion, so neither retires |
| The process died after the add was ATTEMPTED but before it landed | the retry re-adds the destination label, then performs the removal it still owes — the add runs before any removal, so the source label is still live and the unfinished add is this transfer's own work, never a strand |
| The escalation brief cannot be loaded for an issue | the issue is deferred for that poll (`escalationDeferral`), and no brief is delivered for it |
| The hand-off read fails, so the affected set is unknown | the poll dispatches no issue work at all for that identity (`escalationDeferral`) |
| The destination no longer holds the issue (the live labels do not carry its `agent/<identity>` label) | the hand-off is invalidated where the change is observed and the brief is not delivered — a destination is never handed a decision for an issue that is not its own |
| The live labels of a deliverable hand-off cannot be read | that issue alone is deferred for the poll (`escalationDeferral`); the rest of the poll keeps serving |
| The report's stored terminal answer (`applied`, `assignment-revoked`, `superseded`) is found when the transfer starts | the answer replays and no transfer starts — the retry never replaces a newer hand-off with its stale brief |

A refused transfer never fails the report: the run stays recorded and the
response carries the refusal in `escalationTransfer`. A report whose key was
never accepted and that names an unconfigured target is refused BEFORE the run
is created, so it leaves no run, no item, and no claimant change; an exact
retry of an already-accepted key is never refused by that gate, so a
half-applied transfer stays recoverable after the operator removes the target.

## Enablement: compatible peers and valid grants

Dispatch's half of the contract is the target configuration and the transfer.
The peer's half is the `escalation-outcome:1` declaration and the report
itself. A peer that does not negotiate the capability keeps today's behavior
exactly: it never reports the outcome, and every other report is unchanged.

Enablement is therefore "a configured target plus a peer that reports the
outcome" — never a wait for a particular release.

## API reference summary

| Endpoint | Method | Purpose |
|---|---|---|
| `/api/agents/{agentName}/tasks/report` | POST | Report the `escalated` outcome with the bounded brief. |
| `/api/agents/{agentName}/next-task` | GET | Pick up the transferred item; the `implement` hand-out, a `followup-pr` hand-out for the same issue, and an otherwise-`idle` poll all carry the `escalation` block (with its issue coordinates) for the destination identity. Every response — idle or not — also lists every unconsumed hand-off in `pendingEscalations`, each entry carrying its own full brief. When a brief cannot be loaded, the response names the deferral in `escalationDeferral`. |
