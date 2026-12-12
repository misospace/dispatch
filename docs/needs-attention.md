# Needs Attention View (#1541)

Dispatch tracks a lot of workflow state. The Needs Attention view groups the
part of that state where a person can unblock the work. It is a projection:
Dispatch derives it from records it already stores, and it writes nothing.
There are no new labels and no new statuses.

## Where to find it

- UI: the **Attention** page in the header navigation (`/attention`).
- API: `GET /api/needs-attention`. Maintainer tier only. Responses carry
  `Cache-Control: no-store`.

## What appears

Each item carries a bounded category, a repo and issue or PR identity, a
reason, an age, and a link when one exists. Groups sort by urgency, then by
age, oldest first.

| Category | Source record | Meaning |
|---|---|---|
| Human decision | `PrFixQueueItem` `BLOCKED` with outcome `human_decision` | A worker escalated a decision. The item shows the question, the options, and the evidence. |
| Semantic conflict | `PrFixQueueItem` with type `MERGE_CONFLICT` or `REBASE` whose state names a human disposition: a `BLOCKED` hold, or a `PARKED` row whose outcome is not a transient automated state | Automation refused a semantic rebase or conflict and waits for a call. The type is the subject, not the disposition. |
| Security failure | `PrFixQueueItem` `PARKED` with outcome `security_failure` | A durable security failure. Only a person can act. |
| Invalid external wait | `PrFixQueueItem` `PARKED` with outcome `invalid_wait`, on any type | An external wait without a verifiable dependency parked the item fail-closed (#1250). The disposition, not the type, decides visibility (#1548): an operator requeue is required. |
| Ownership parked | `OwnershipReleaseIntent` `pending` with `parkedAt` set | An ownership release exhausted its bounded forge retries (#1254 §8.7) and parked. |
| Review ready | `AgentExecution` `AWAITING_REVIEW`, not ended | An agent finished work and the PR awaits review. |
| No-PR conclusion | `NoPrConclusion` rows | An agent concluded that no changes are needed. Clear the park or edit the issue to resume. |
| Unowned escalation | `PrFixQueueItem` on the escalation lane whose #1713 demotion deferred for a missing claimant, joined to the issue still classified escalation | The issue cannot leave the escalation lane: the demotion refuses to move a row nobody owns, and no automated writer can give it one. The item names the blocking row and the read-only steps that repair it. |

## Unowned escalation (#1797)

An escalation-classified issue is demoted to the default lane when its design
settles on an open, non-draft, published PR (#1713). That demotion refuses to
move a PR-fix row nobody owns: the #1569 ownership gate refuses a row with no
claimant, or one whose only provenance is a label naming someone outside the
declared PR-fix worker space, in every rollout mode. Transferring such a row
would strand it with no automated route back, so the whole demotion defers and
the issue stays escalation-classified. Nothing surfaced that stall — the issue
simply never came back down.

The row is stamped when the deferral happens (`demotionDeferredReason` /
`demotionDeferredAt` / `demotionDeferredIssue`), and the item is derived from
the live state of both sides: the row must still sit on the escalation lane with
no dispatchable claimant, and its issue must still be escalation-classified.
The stamp names the issue the demotion was holding, so a row that carries no
stored issue still surfaces. The stamp follows that issue: a queued row's linked
issue can be re-pointed (the enqueue refreshes it from the PR's currently
extracted linked issue), so a deferral for a different issue re-stamps the row
rather than leaving the view on the earlier issue while a newer one is held.

"Unowned" is the demotion's own rule, not a new one:

- No recorded claimant (`missing`, `ambiguous`, or a pre-contract row) — unowned.
- A label-sourced or PR-author claimant naming an identity outside
  `DISPATCH_PR_FIX_AGENTS` — unowned, because the gate refuses it as human-owned
  and it dispatches nowhere.
- A claimant an operator stamped, or one naming a declared worker — owned, so
  the item never appears. An operator's deliberate call is never relabeled as a
  missing claimant.
- A deployment that declares no worker space at all keeps #1615's fail-open
  reading: nothing is human-owned, so a labeled row is dispatchable.

The item is guidance, not an action. The view writes nothing, so the item names
the blocking row and lists the two halves of the recovery instead of changing
any record:

- Ownership repair: give the linked issue a dispatchable owner, re-ingest or
  requeue the row so it resolves the claimant again, or clear a recorded
  claimant that names someone outside the declared worker space.
- Lane demotion: the issue stays escalation-classified until the demotion lands,
  and the demotion lands on the next settled PR follow-up once the row's claimant
  resolves to a dispatchable worker.

The two halves are separate. A claimant stamp or transfer makes the row
dispatchable, but it does not demote the issue: #1713 refuses to move a row with
an operator-owned claimant. Such a stamp also ends the item, because an operator
decision is not a missing claimant. The issue can still be escalation-classified
after that, so check its lane when the hold matters. Otherwise the item goes
away when the row gets a dispatchable claimant, when the row leaves the
escalation lane, or when a later settled follow-up lands the demotion.

## What does not appear

Healthy autonomous work, ordinary queued work, and transient retry states
stay out of the view. That includes `QUEUED` items, `WAITING_EXTERNAL` rows,
and `PARKED` items with outcome `infra_failure` or `no_progress` — on any
type, including `MERGE_CONFLICT` and `REBASE`. A `PARKED` row without an
outcome carries the implicit `no_progress` park (#1218) and is excluded the
same way. A conflict or rebase `type` is the subject of the work, not its
disposition: it does not surface a row whose outcome names a transient
automated state (#1546). A parked row with outcome `invalid_wait` stays
visible on every type, in its own group, because an operator requeue is
required (#1250, #1548). These excluded
states have bounded automated recovery, so they must not take operator
attention.

## How items leave the view

The projection holds no state of its own. When the underlying record moves,
the item disappears or reclassifies on the next read:

- Fresh evidence requeues a blocked item. The mark also clears the outcome
  and the decision payload, so the item stops being derived.
- An execution leaves `AWAITING_REVIEW` or ends.
- An operator clears a no-PR-conclusion park, or an issue content edit ends
  it.
- A parked ownership intent resolves through the reconciler.
- An unowned escalation row gets a dispatchable claimant, leaves the escalation
  lane, or its issue stops being escalation-classified.

## Files

- `src/lib/needs-attention.ts`: pure derivation. Unit tested in
  `src/lib/needs-attention.test.ts`.
- `src/lib/needs-attention-snapshot.ts`: read-only collector. It issues
  `findMany` selects only and never calls the forge.
- `src/app/api/needs-attention/route.ts`: the authenticated read route.
- `src/app/attention/`: the UI page and client.
