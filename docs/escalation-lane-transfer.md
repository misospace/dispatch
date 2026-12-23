# Escalation lane transfer

A worker can report an unresolved design question with `outcome: "escalated"`.
Dispatch moves the issue to the configured escalation identity and lane.
The brief travels with the issue. The attempt does not fail.
The issue is not parked for a human.

> Issue: [misospace/dispatch#1917](https://github.com/misospace/dispatch/issues/1917)
> Peer contract: misospace/courier#930

## Report contract

```http
POST /api/agents/{agentName}/tasks/report
Authorization: Bearer <TOKEN>
Content-Type: application/json

{
  "taskType": "implement",
  "outcome": "escalated",
  "repoFullName": "org/repo",
  "issueNumber": 42,
  "escalation": {
    "target": "design-review-lane",
    "decisionNeeded": "Which schema owns the retry budget?",
    "alternativesConsidered": ["Retry per call", "Retry per batch"],
    "evidence": "the two traces",
    "workCompleted": "the reproducer"
  }
}
```

The `escalation` block is required for this outcome.
The report must also include `repoFullName` and `issueNumber`.

| Field | Required | Bound | Meaning |
|---|---|---|---|
| `target` | Yes | 253 characters | Exact operator-configured target name. |
| `decisionNeeded` | Yes | 8192 characters | Question for the escalation identity. |
| `alternativesConsidered` | No | 8 entries, 2048 characters each | Alternatives the worker already considered. |
| `evidence` | No | 4096 characters | Evidence for the question. |
| `workCompleted` | No | 4096 characters | Work completed before the report. |

The block must be an object.
The target must not have surrounding whitespace.
The decision and alternatives are trimmed.
An empty optional string is omitted.
Unknown keys are ignored for forward compatibility.
An `escalation` block on another outcome is ignored.

An unknown target returns HTTP 400 before the run, queue item, or claimant changes.
A malformed brief also returns HTTP 400 before those writes.

## Capability negotiation

A peer declares `escalation-outcome:1` on `next-task`.
Dispatch grants it only when at least one configured target has a claimable lane.
The acknowledgment contains `granted: true` or `granted: false` with `reason: "not-configured"`.
A peer that does not declare the capability keeps its existing behavior.
A peer without a grant keeps its blocked-report fallback.

## Peer compatibility

The escalation contract has two halves.
The outbound half: a peer declares `escalation-outcome:1` on `next-task` and sends the structured `escalated` report.
The inbound half: the destination peer keeps the delivered brief and echoes it in `escalationBrief` on the claim.
A peer without the inbound half cannot complete a transfer.
Its claim returns HTTP 409 and the hand-off stays available.
Enable a target only for a peer that carries both halves.
A transferred issue then waits for a compatible peer or an operator.
A foreign claim revokes the hand-off and takes the issue.

## Target configuration

`DISPATCH_ESCALATION_TARGETS` is a JSON array.

```json
[
  { "target": "design-review-lane", "lane": "frontier", "identity": "escalation-agent" }
]
```

Each entry requires a `target`, a claimable `lane`, and an `identity`.
Entries are validated independently.
A malformed entry is dropped.
A duplicate target keeps the first entry.
At most 32 entries are loaded.
An unset or empty configuration grants no escalation capability.

## Transfer behavior

Dispatch verifies the live issue and the `agent/*` label of the reporting worker.
A third claimant or a foreign live lease or work record refuses the transfer.
Issues with `status/done` or `status/blocked` are refused.

One durable `EscalationHandoff` row per issue stores the brief, destination, report key, state, and source cleanup fence.
The row is written before the GitHub write.

The transfer uses one atomic full-label GitHub `PUT`.
It preserves unrelated labels.
It installs the destination `agent/*` label and `status/ready`.
It removes the source assignment and the previous status labels.
The source lease and active work rows are released only by their recorded IDs and claim fence.

After the GitHub write, the local issue mirror, lane history, lifecycle event, and applied hand-off state commit in the fenced transaction.
The report does not create a `PrFixQueueItem`.
It does not advance a generation or increment `fixAttempts`.

## Recovery and replay

A keyed retry replays the terminal result stored on its report dedupe row.
A matching pending hand-off resumes with its persisted brief and destination.
A pending report without a usable key match returns `issue-busy`.
Infrastructure and label-write failures return HTTP 503.
Other nonterminal refusals return HTTP 409.
Retry the report with the same idempotency key to resume the pending row.
The terminal epoch results `assignment-revoked` and `superseded` return HTTP 200 with `escalationTransfer.applied: false`.
A new keyed epoch can replace an older pending epoch only when the old destination label is absent.

If the atomic label write landed before the process stopped, a retry can finish the local mirror.
A single destination `agent/*` label with `status/ready` and no other status label is enough to finish that recovery.
A retry with the source label still present repeats the atomic label write.
Recovery finalization uses the fenced transaction.

A destination cannot claim a pending hand-off.
The claim returns HTTP 409 until recovery finishes.
Only an applied hand-off can be consumed by the destination.

## Brief delivery

An applied, unconsumed hand-off is loaded for its destination identity.
The live issue must carry the destination label and `status/ready` or `status/in-progress`.
The matching implement or PR hand-out carries the brief in `escalation`.
An idle response carries the oldest brief in `escalation` and all deliverable briefs in `pendingEscalations`.
Idle and rebase-only responses use this same delivery path.
Unrelated non-idle hand-outs do not carry the pending list.
The destination must echo the exact stored brief in `escalationBrief` on the claim.
The echo must contain the target, decision, alternatives, and any evidence or completed-work text.
A claim without an exact echo returns HTTP 409 before any lease or label write.
A client that cannot echo the brief cannot complete the transfer.
Dispatch keeps the hand-off available instead of silently discarding the brief.
Consumption and invalidation use the hand-off row ID and `updatedAt` version checked before the claim.

A pending hand-off defers the affected issue and its linked PR-fix work for every poller.
This includes rebase-only polls.
Brief delivery remains scoped to the destination identity.
A malformed brief or an unreadable live assignment defers the affected issue and its linked work.
For an applied hand-off, a missing destination assignment revokes the hand-off when invalidation succeeds.
A done or blocked issue also revokes the hand-off when invalidation succeeds.
A pending hand-off stays deferred until recovery finishes or the assignment changes.
A failed hand-off read fails closed: the poll dispatches no issue or PR-fix work.

## Assignment changes

Dispatch assignment routes and generic label removal routes use the issue mutation guard.
Removing the destination assignment revokes the active hand-off.
An assignment records its revocation inside the fenced region that writes the labels: the two commit together, or neither lands.
An assignment whose revocation cannot be recorded is refused before any label write lands: the issue is unchanged, and the operator retries against the untouched hand-off.
A failed label write rolls the revocation back, so a failed assignment cannot silently discard the hand-off.
GitHub is not part of the database transaction, so a failed ownership write is ambiguous: the remote write may have landed while the revocation rolled back.
Each route reconciles that ambiguity against the live labels: when the intended assignment is live, the revocation is recorded durably, and a keyed report replay sees the revoked row and refuses instead of reinstalling the old destination.
A stale queue observation must match the hand-off row it read before it can revoke a replacement epoch.
A foreign claim also revokes the hand-off so a retry cannot reinstall the old destination; its revocation rides in the fenced region that adds the claimant label, so a failed claim leaves the hand-off untouched.
An operator work reassign away from the hand-off's destination revokes it the same way: the revocation rides in the fenced region that adds the new owner's label, and a reassign that cannot record it is refused before any write lands.

## PR-fix accounting

The escalated outcome is a lane transfer, not a PR-fix settlement.
The report resolver leaves PR-fix rows, generations, and attempt counts untouched.
The issue remains in the normal issue queue on the configured lane with its brief.
