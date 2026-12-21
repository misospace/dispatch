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

- `escalation-outcome` at version 1 is granted.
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
  refused (fail closed).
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
  escalation lane nobody can pick up from would strand the item.

## What the transfer does

When the report is accepted, Dispatch:

1. reads the LIVE GitHub labels of the issue (the local cache can lag the
   forge);
2. removes every outgoing `agent/*` label and adds `agent/<identity>` — additive
   label writes only, never a whole-label-set write;
3. releases the outgoing claimants' lease and AgentWork records, so the new
   owner can take the issue (a live lease keeps the item out of the queue for
   every other agent);
4. commits the local mirror (`labels`, `currentLane`), the lane-history row,
   and the durable `escalated` lifecycle event in ONE transaction.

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

The implement task carries the same brief in its `escalation` block, and only
for an issue that carries an unconsumed escalation: a claim newer than the
escalation consumes the hand-off, so a claimed issue carries none.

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
| A GitHub label write fails | `applied: false`, reason `github-label-write-failed` — the local mirror is NOT committed |
| The target's lane is not configured | `applied: false`, reason `lane-not-configured` |

A refused transfer never fails the report: the run stays recorded and the
response carries the refusal in `escalationTransfer`. A report that names an
unconfigured target is refused BEFORE the run is created, so it leaves no run,
no item, and no claimant change.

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
| `/api/agents/{agentName}/next-task` | GET | Pick up the transferred item; the task carries the `escalation` block. |
