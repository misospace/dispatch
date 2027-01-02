# Hosted LLM Groomer

Dispatch can run an optional hosted issue groomer that calls an OpenAI-compatible LLM endpoint and updates one GitHub issue per invocation.

The hosted groomer is intentionally narrow:

- It enriches issue labels, lane, grooming metadata, and optionally one GitHub comment.
- It runs at most one issue per request.
- It does not edit code, open PRs, merge PRs, or run shell commands. It closes an issue only when its plan's verdict is `already_done` at high confidence with current-revision evidence that proves that issue's own acceptance (see [Close policy](#close-policy)).
- Before writing anything it re-checks that the issue and default branch still match the evidence the plan was built on, and it applies each plan at most once (see [Applying a plan](#applying-a-plan)).
- External `next-task?mode=groom` task dispatch is retired (#1200). Hosted grooming remains available through `POST /api/groomer/run`.

## Configuration

The feature is disabled by default.

| Variable | Default | Description |
| --- | --- | --- |
| `DISPATCH_HOSTED_GROOMER_ENABLED` | `false` | Enables `POST /api/groomer/run` when set to `true` or `1`. |
| `DISPATCH_LLM_BASE_URL` | required when enabled | OpenAI-compatible base URL, without `/chat/completions`. Must be a credential-free http(s) URL: userinfo (`user:pass@`) or a query string fails at config load (#1741). |
| `DISPATCH_LLM_API_KEY` | required when enabled | LLM provider API key. |
| `DISPATCH_GROOMER_MODEL` | required when enabled | Model sent to the chat completions API. Must be set explicitly when the hosted groomer is enabled. Also the plan and repair stage's model (#1789). |
| `DISPATCH_GROOMER_EXPLORE_MODEL` | unset | Optional model for the repository exploration stage only (#1789). Unset or empty means the exploration stage uses `DISPATCH_GROOMER_MODEL`; the plan and repair stages always use `DISPATCH_GROOMER_MODEL`. Both stages share the configured base URL and key. Binding a different model requires `DISPATCH_GROOMER_EXPLORE_MODEL_CONTEXT_TOKENS`; the config load fails without it. |
| `DISPATCH_GROOMER_EXPLORE_MODEL_CONTEXT_TOKENS` | unset | The exploration model's real context window in tokens (#1789). When set, the exploration budget is derived from it instead of `DISPATCH_GROOMER_MODEL_CONTEXT_TOKENS`, so a smaller exploration model never inherits an oversized budget. It is also the ceiling of the exploration tool output, and every exploration round's complete request is measured against it before it is sent. A set but malformed value fails at config load. |
| `DISPATCH_GROOMER_REASONING_EFFORT` | unset | The reasoning effort sent as `reasoning_effort` on the plan, repair and exploration requests (#1972). Unset or empty omits the parameter, keeping the requests byte-identical to a no-effort call. The value is sent verbatim — there is no Dispatch-side allowlist, because backends differ on which levels they accept; an effort the backend does not support surfaces as the backend's own error, never as a silent retry without the parameter or a downgrade to another level. |
| `DISPATCH_GROOMER_EXPLORE_REASONING_EFFORT` | unset | The exploration stage's effort override (#1972). Unset or empty falls back to `DISPATCH_GROOMER_REASONING_EFFORT`; the plan and repair stages always use the default. It exists so one model can run its exploration loop at a different effort than its planning call, with no model aliases and no gateway changes. |
| `DISPATCH_GROOMER_TIMEOUT_MS` | Scaled | LLM request timeout. Defaults to `60s + 5s/KB of maxContextBytes`, clamped to 60s–300s. An explicit value is floored at 1s and capped at 2147483647ms; a malformed, zero, or negative value falls back to the scaled default. |
| `DISPATCH_GROOMER_MAX_CONTEXT_BYTES` | `8192` | Budget for issue context sent to the model. A malformed, zero, or negative value falls back to this default (#1914). |
| `DISPATCH_GROOMER_DRY_RUN` | `true` | Keeps rollout safe by returning a mutation plan without writes. Legacy boolean view of `DISPATCH_GROOMER_MODE`. |
| `DISPATCH_GROOMER_MODE` | derived | Off/observe/auto rollout mode (#1542): `observe` runs the full assessment with zero external writes and records a would-disposition receipt; `auto` writes; `off` disables. Unset maps from `DISPATCH_GROOMER_DRY_RUN` (`true` → `observe`, `false` → `auto`); an explicit mode wins over the dry-run boolean; an unrecognized value warns once and falls back to the dry-run mapping. |
| `DISPATCH_LLM_RESPONSE_FORMAT` | `true` | Send `response_format` (`json_schema`, then `json_object`). Set `false` for backends that implement neither. |
| `DISPATCH_GROOMER_REPO_CONTEXT_ENABLED` | `false` | Enables bounded GitHub API repository context. When true, the groomer gathers repository metadata, code-search snippets, and file text through GitHub REST APIs only — it never clones repositories or runs shell commands. |
| `DISPATCH_GROOMER_MAX_CONTEXT_FILES` | `5` | Maximum number of files included in repository context. |
| `DISPATCH_GROOMER_MAX_SEARCHES` | `3` | Maximum GitHub code searches per grooming run. |
| `DISPATCH_GROOMER_MAX_FILE_BYTES` | `4096` | Maximum bytes per fetched file snippet. |
| `DISPATCH_GROOMER_COMMENT_COOLDOWN_HOURS` | `24` | Suppresses repeated hosted-groomer comments on the same issue. A comment is skipped (and recorded on the run) when a run that recorded a comment was last updated within this window, or a hosted-groomer comment (found by its hidden marker) was posted on the issue within it, unless `force` is true. |
| `DISPATCH_GROOMER_TOOL_LOOP_ENABLED` | `true` | Lets the groomer drive its own repository exploration with tools (`search_code`, `read_file`, `list_directory`, `submit_findings`) instead of one pre-computed context block. |
| `DISPATCH_GROOMER_MAX_ROUNDS` | `12` | Model round-trips the exploration loop may make. One round can carry several tool calls, so this is not a cap on calls. `DISPATCH_GROOMER_MAX_TOOL_CALLS` is accepted as a deprecated alias. |
| `DISPATCH_GROOMER_MAX_SEARCH_RESULTS` | `10` | Maximum code-search results returned to the model per `search_code` call. |
| `DISPATCH_GROOMER_MAX_DIR_ENTRIES` | `60` | Maximum directory entries returned to the model per `list_directory` call. |
| `DISPATCH_GROOMER_CONTEXT_MODE` | `medium` | Exploration budget preset: `small`, `medium`, `large`. See below. |
| `DISPATCH_GROOMER_MODEL_CONTEXT_TOKENS` | unset | The plan model's real context window in tokens. When set, the exploration budget is derived from it and `DISPATCH_GROOMER_CONTEXT_MODE` is ignored. The derived budget has no fixed byte cap, and it never exceeds the share of the window reserved for exploration. When the exploration stage is explicitly bound, the same value also bounds the plan stage's complete request; alone, it keeps its legacy meaning and changes nothing for the plan stage. |
| `DISPATCH_GROOMER_EXPLORE_MAX_BYTES` | from mode | Overrides the exploration byte budget. When an exploration window is declared, a value above that window's ceiling fails at config load. |
| `DISPATCH_GROOMER_EXPLORE_MAX_FILE_BYTES` | from mode | Overrides bytes per file returned to the model. Never exceeds the total budget. |
| `DISPATCH_GROOMER_EXPLORE_TIMEOUT_MS` | from mode | Overrides the wall-clock cap on the exploration loop. A value below 1000ms is ignored and the mode/derived preset applies; a value above 2147483647ms is capped. |
| `DISPATCH_GROOMER_TOKEN` | unset | Optional bearer token for scheduled or admin groomer invocations. When set, `POST /api/groomer/run` accepts this token in addition to `DISPATCH_AGENT_TOKEN`. |
| `DISPATCH_GROOMER_TRUSTED_LOGINS` | empty | Comma- or newline-separated GitHub logins treated as trusted participants for the external-participant reply gate. |
| `DISPATCH_GROOMER_EXTERNAL_REPLIES` | `pending` | `pending` queues externally-engaged comments for operator approval; `off` suppresses them without queueing. |
| `DISPATCH_GROOMER_INTERVAL_MS` | 600000 | Interval for the in-process scheduler's `groomer` job. Dispatch still processes at most one issue per run. |
| `DISPATCH_GROOMER_MODEL_LIMIT_DISCOVERY` | `false` | Opt-in gateway model-limit discovery (#1987). When `true`, each run first queries `GET /models` on the configured base URL with the configured key and tightens stage budgets from the reported limits. It never increases an operator-declared budget. See [Model-limit discovery](#model-limit-discovery). |
| `DISPATCH_GROOMER_MODEL_LIMIT_DISCOVERY_TIMEOUT_MS` | `5000` | Timeout for the `GET /models` discovery request. Floored at 1000ms and capped at 30000ms; a malformed, zero, or negative value falls back to `5000`. |

## External-participant reply gate

The hosted groomer's public-comment side effect is gated independently from its ordinary grooming writes. Issue labels, status, and other validated grooming changes can still apply, but an externally-engaged issue never receives an autonomous public groomer comment; the proposed reply is held for an operator to review and approve.

Trust is resolved per issue author and commenter. Dispatch's internal automation authors are trusted, as are logins explicitly listed in `DISPATCH_GROOMER_TRUSTED_LOGINS`. `author_association` values `OWNER`, `MEMBER`, and `COLLABORATOR` are only trusted after a live repository collaborator-permission lookup confirms `admin`, `maintain`, or `write`. Every other association and permission is untrusted. Missing logins, unknown associations, lookup errors, and any other failure fail closed as untrusted. The issue is externally engaged when any participant is untrusted.

`DISPATCH_GROOMER_EXTERNAL_REPLIES` controls the held-comment behavior: `pending` (the default) creates a pending approval item, while `off` suppresses the comment without queueing it. `DISPATCH_GROOMER_TRUSTED_LOGINS` accepts comma- or newline-separated GitHub logins; configure it only for accounts that operators intend to trust.

Operators can review pending replies in the Hosted Groomer page or use `GET /api/groomer/pending-replies`, then call `POST /api/groomer/pending-replies/{id}/approve` or `POST /api/groomer/pending-replies/{id}/dismiss`. Approval posts the saved reply with its idempotency marker; dismissal records the operator decision without posting. Both mutation endpoints require operator authentication: an OIDC session, basic auth, or auth-disabled mode. Any bearer token is rejected, including `DISPATCH_GROOMER_TOKEN` (401) and maintainer-tier `DISPATCH_AGENT_TOKEN` (403); bearer tokens cannot approve or dismiss a held reply. Audit actions include `groomer_reply_held`, `groomer_reply_suppressed`, `groomer_reply_approved`, and `groomer_reply_dismissed`.

**External grooming retired (#1200):** `GET /api/agents/<name>/next-task?mode=groom` returns HTTP `410 Gone` and never hands out a task. The Hosted Groomer page calls `POST /api/groomer/run` directly. Disable legacy external pollers and revoke their unnecessary GitHub write credentials; removing task discovery cannot revoke independently held credentials.

## Exploration budget

Repository exploration is a multi-turn tool loop, so it needs a budget of its
own rather than the single-call one. Four ways to size it, most specific first:

1. the individual `DISPATCH_GROOMER_EXPLORE_*` overrides,
2. `DISPATCH_GROOMER_EXPLORE_MODEL_CONTEXT_TOKENS`, the exploration stage's own
   model window (#1789), which wins over the plan model's window so a smaller
   exploration model never inherits an oversized budget,
3. `DISPATCH_GROOMER_MODEL_CONTEXT_TOKENS`, which derives the budget from the
   model's real context window and reserves the rest for the system prompt, the
   issue context and the model's own output,
4. `DISPATCH_GROOMER_CONTEXT_MODE`.

When the exploration stage declares its own window, that window is the ceiling
of the tool output. An explicit `DISPATCH_GROOMER_EXPLORE_MAX_BYTES` above the
ceiling contradicts the window, so the config load fails and names both
variables. Without a declared exploration window, an explicit byte budget
still wins, as before.

| Mode | Total bytes | Per file | Timeout |
| --- | --- | --- | --- |
| `small` | 8 KB | 4 KB | 90s |
| `medium` (default) | 24 KB | 8 KB | 150s |
| `large` | 96 KB | 24 KB | 300s |

With two rounds left the loop tells the model to submit what it has, so a run
that explores well but never volunteers findings is not discarded empty. The
byte budget carries the same nudge when it runs out.

The default suits a modest self-hosted model. If your model's window is much
larger, set `DISPATCH_GROOMER_MODEL_CONTEXT_TOKENS`. The derived budget takes
35% of the declared window and converts it to bytes at 3.5 bytes per token.
The budget never exceeds that 35% share, so a small window gets a small
budget instead of an allowance the window cannot hold. There is no universal
byte ceiling on the derived budget. A 131,072-token window derives about
160 KB, and a 245,760-token window derives about 300 KB. The per-file cap is
a quarter of the total budget, so a large source file is not truncated while
context capacity remains. The cap never exceeds the total budget. A window
whose share is under 2 KB gives one file the whole allowance.

The model context window is the capacity boundary. Time and rounds are the
runaway-work boundaries, and they stay bounded. The derived timeout is 60s
plus 5s per KB, clamped to 300s, and `DISPATCH_GROOMER_MAX_ROUNDS` bounds the
loop. Set `DISPATCH_GROOMER_EXPLORE_TIMEOUT_MS` when your model needs more
wall-clock time. A starved loop stops mid-investigation and reports fewer
files, which shows up as `repository exploration hit its byte budget` in a
run's `contextWarnings`. The resolved budget, which path produced its total
byte budget, and which operator-set variables were applied are recorded on
every run under `contextSummary.exploration.budget`. Each recorded override
carries the value the operator set and the value the loop ran under. A
per-file cap above the total byte budget is clamped down, so the record shows
the clamped value and not the value that was asked for.

## Stage model bindings (#1789)

The hosted groomer keeps its single-model default: `DISPATCH_GROOMER_MODEL`
serves both the repository exploration loop and the plan/repair stage, with
one request sequence, budgeting, retry and output semantics as before.

Operators who want to bind repository investigation and final planning to
different models can set `DISPATCH_GROOMER_EXPLORE_MODEL`. The override is
optional and stage-scoped:

- The exploration tool loop sends `DISPATCH_GROOMER_EXPLORE_MODEL` (or
  `DISPATCH_GROOMER_MODEL` when it is unset or empty).
- The plan stage, its schema fallback, its bounded retries and its repair turn
  always use `DISPATCH_GROOMER_MODEL`; the run row's `model` column keeps
  recording it.
- Both stages share the configured OpenAI-compatible base URL and key
  (`DISPATCH_LLM_BASE_URL`, `DISPATCH_LLM_API_KEY`). There is no automatic
  fallback to another provider and no dynamic router.

Size the exploration budget for the exploration model by setting
`DISPATCH_GROOMER_EXPLORE_MODEL_CONTEXT_TOKENS` to its real context window.
It takes precedence over `DISPATCH_GROOMER_MODEL_CONTEXT_TOKENS` for the
exploration budget only, so a smaller exploration model derives a smaller
budget instead of inheriting the plan model's oversized cap. A value that is
set but not a whole number fails at config load, naming the variable, instead
of silently sizing the loop for the wrong window.

Binding a different model requires declaring that window: the config load
fails without it, so the exploration stage can never silently run on the plan
model's derived budget with unmeasured rounds. Binding the same model — or
leaving the override unset — is no split and needs no window.

The effective exploration binding is recorded on every run under
`contextSummary.exploration.model`, so a run can be read back afterwards with
the model each stage actually used. Do not infer the upstream backend identity
from the requested alias.

Because the two stages can now be different model histories, they never share
one LiteLLM session pin: when the bindings differ, the exploration loop pins
under `<run id>-explore` and the plan stage keeps the run's own id (see
[Model session affinity](#model-session-affinity-1677)). When both stages
share the model — the default — the run keeps its single pin unchanged.

Rollback is unset-the-override: removing `DISPATCH_GROOMER_EXPLORE_MODEL`
(and optionally `DISPATCH_GROOMER_EXPLORE_MODEL_CONTEXT_TOKENS`) restores the
single-model behavior with no further change. Disabled hosted grooming stays
disabled and ignores the overrides entirely.

### Context boundary

A stage that declares a window sizes its own inputs. Each stage reads its own
issue context, and the plan stage checks its complete request before it sends
it. The plan window is declared only once the operator has explicitly bound
the exploration stage — `DISPATCH_GROOMER_EXPLORE_MODEL` or
`DISPATCH_GROOMER_EXPLORE_MODEL_CONTEXT_TOKENS` is set — so
`DISPATCH_GROOMER_MODEL_CONTEXT_TOKENS` alone keeps its legacy single-model
meaning: it derives the exploration budget and neither resizes the plan stage
nor adds its preflight.

The exploration window is the ceiling of the exploration tool output, as
described above. It also sizes the exploration stage's issue context. The
exploration stage takes a quarter of its window for the issue context. The
plan stage takes 35 percent of its window. Both budgets stay at or below
`DISPATCH_GROOMER_MAX_CONTEXT_BYTES`. When both stages have the same budget,
they share one context, as before.

The exploration stage measures every round's complete request — the system
prompt, the tool definitions and the accumulated assistant and tool history —
against the exploration window, plus a reserve for the round's own answer,
before it sends it. When a round's request does not fit, the investigation
ends there: everything gathered so far is kept, and the cut-short
investigation is recorded through the existing budget-gap facts, so the plan
stage sees what the investigation lost.

Size the exploration window for that whole request too: the exploration
system prompt and the tool definitions take about 7.8 KB on their own, so a
window below about 6,500 tokens fails closed at round 1 — before any
investigation happens — for a full default issue context.

The plan stage checks its complete request against the plan window. The
request carries the system prompt, the issue context, the findings block, the
evidence catalog and the response schema. The repair turn adds the echoed
answer. The check adds a reserve for the model's own answer, which is a
quarter of the window.

If the request does not fit, the run fails before the request is sent. The
error names the window, the byte counts and the shortfall. Dispatch does not
trim the request. The evidence catalog keeps its authority, because the plan
is validated against it.

These window calculations are byte-based estimates at 3.5 bytes per token —
deliberately conservative, but not exact tokenizer limits. Size the plan
window for the whole request, not for the issue body. The system prompt and
the response schema take about 26 KB on their own, so a window below about
16,000 tokens fails closed for a full-size issue context.

A stage without a declared window keeps the legacy budgets, and Dispatch does
not measure its requests. The effective windows are recorded on every run
under `contextSummary.stages`.

## Model-limit discovery

Discovery is opt-in only (`DISPATCH_GROOMER_MODEL_LIMIT_DISCOVERY=true`, default
`false`). When enabled, a run first calls `GET /models` on the existing
`DISPATCH_LLM_BASE_URL` with the existing `DISPATCH_LLM_API_KEY` and a bounded
timeout (`DISPATCH_GROOMER_MODEL_LIMIT_DISCOVERY_TIMEOUT_MS`, default 5000ms,
capped at 30000ms), before candidate selection, and tightens the plan and
exploration stage budgets from the gateway's reported limits. The plan and
exploration models are discovered separately, so a smaller exploration model
never inherits the plan model's limit. Discovery reuses only the existing
gateway and credentials; it makes no retries and never logs credentials or
full gateway responses.

Input caps (`max_input_tokens`, `max_prompt_tokens`, `input_token_limit`) and
total context (`max_model_len`, `context_window`, `max_context_length`,
`context_length`) are distinguished: a model's effective limit is the smaller
of the input and total caps it reports, and output caps such as `max_tokens`
are ignored. Duplicate rows for the same model id combine by taking the
minimum of each field separately, so a repeated deployment row can only
tighten a limit, never widen it. Discovered limits only ever tighten: a
declared window or exploration budget smaller than the discovered limit is
kept, and a discovered limit applies only where it is smaller than what the
operator already declared.

If discovery is unavailable or incomplete — a non-2xx response, a network
error, a timeout, malformed JSON, or a row with no usable cap — the run keeps
its existing budgets and continues; discovery never fails a run. A single
warning names only the host/path and the status or error name. With discovery
off, behavior is unchanged.

## Per-stage reasoning effort (#1972)

Stage bindings are not only models. `DISPATCH_GROOMER_REASONING_EFFORT` sets
the reasoning effort for every model stage, and
`DISPATCH_GROOMER_EXPLORE_REASONING_EFFORT` overrides it for the exploration
loop alone, so one model can investigate at one effort level and plan at
another. The split is configuration in Dispatch: no model aliases, no gateway
changes, and both stages keep sharing the configured base URL and key.

- The plan stage, its schema fallback, its bounded retries and the repair turn
  send `DISPATCH_GROOMER_REASONING_EFFORT`. The repair turn inherits the
  plan call's binding with it.
- The exploration loop sends `DISPATCH_GROOMER_EXPLORE_REASONING_EFFORT` when
  set, otherwise the default, and the run's LiteLLM pins are unaffected: the
  effort does not split the model history, so the #1677 pinning is unchanged.
- Unset or empty omits `reasoning_effort` from the request entirely. The
  requests stay byte-identical to a no-effort call, including the window
  measurement, which counts the effort parameter whenever one is set.
- The value is sent verbatim. Dispatch keeps no allowlist of effort levels,
  because backends disagree on which they accept; a value the configured
  backend does not support fails as the backend's own error — a run error on
  the plan and repair calls, and the exploration loop's recorded
  "unavailable" warning — instead of being silently dropped or downgraded to
  another level.

## Model session affinity (#1677)

One grooming run makes several model calls. The exploration loop makes one call
per tool round. The planning call can add a fallback call and a repair turn.
LiteLLM routes each request on its own, so these calls land on different
backends, and a later call loses the context an earlier call left warm.

The groomer sends one session id on every model call of one run. It uses the
header `x-litellm-session-id`, which the LiteLLM proxy reads natively. The
proxy pins the session: the backend that serves the first request also serves
the later ones, while that backend stays healthy.

When the exploration stage is bound to a different model than the plan stage
(#1789), the two are distinct model histories and must not share one pin, so
the run sends two: the exploration loop pins under `<run id>-explore` and the
plan stage keeps the run's own id. With the default single-model binding every
call of the run carries the one id, unchanged.

The id comes from the `GroomingRun` row. `groomerSessionId()`
(`src/lib/groomer/session-affinity.ts`) returns the run id when it is already a
safe header value (`[A-Za-z0-9_-]`, 8 to 128 characters), and a short digest of
it otherwise. Two runs therefore never share an id, and no run gets a value a
proxy could reject.

Two paths must keep carrying the id, and tests cover both:

- `src/lib/groomer/explore.ts` sends it on every round of the tool loop.
- `src/lib/groomer/llm.ts` sends it on the planning call, its `json_object`
  fallback, every retry, and the repair turn.

One-shot calls stay unpinned on purpose: any caller outside these two paths
sends no session id and keeps LiteLLM's normal per-request routing.

## Inference usage attribution (#1790)

A run's model spend is attributed to the stage and the model that produced it,
not just to the run. Every `GroomingRun` row can carry an `inferenceUsage`
record: the effective model binding of each stage (exploration, planning,
repair), the budgets each stage runs under, and one bounded record per logical
model call.

Each call record carries:

- the model alias the stage asked for (`requestedModel`), and the identity the
  provider reported on the response (`reportedModel`) when the response names
  one. `reportedModel` is response metadata, not a verified deployment: a
  gateway such as LiteLLM can echo the requested alias. The ledger stores both
  and never merges them;
- logical calls versus transport attempts: one logical call can span transient
  retries and the `json_schema` → `json_object` fallback, and the record counts
  the HTTP requests behind it and flags the downgrade;
- the provider-reported token counts (input, output, cached input, reasoning)
  when the response carries them. A response with no usage reports `null`,
  which is not the same as a reported zero, and a reported zero stays zero;
- elapsed milliseconds and the call's outcome: `ok`, `failed`, `timeout`,
  `refused` (a 2xx with no usable completion), or `parse_failed` (an answer
  that was not JSON, which triggers the repair turn). A usable completion is
  text the caller can read or tool calls it can run. An empty `choices` list,
  or a message with neither, is `refused`: an HTTP success alone is not a
  completion, for a plan call or for an exploration round. The exploration loop
  ends on either shape and keeps what it already gathered.

The stages map onto the run's own paths: every exploration round of the tool
loop is one call (`src/lib/groomer/explore.ts`), the plan call and its
retries/fallback are one call (`src/lib/groomer/llm.ts`), and the repair turn
of the model stage is its own call, attributed to `repair`
(`src/lib/groomer/model-stage.ts`).

The repair budget carries two caps: `timeoutMs` is the configured per-call cap
the turn could get, and `effectiveTimeoutMs` is the cap it actually ran under —
the smaller of that cap and the run's remaining time. It stays null while the
run has not reached the repair stage (its first answer validated), and a cap
too short to run the turn is recorded as-is — a past-deadline turn reads as
zero — because that is when the configured cap would overstate what the turn
got. A truncated or skipped repair turn is therefore never read as having had
the full timeout.

Partial and failed runs keep their receipt: the record persists with every run
write — the explored and planned stage updates and every terminal write — so a
run that died after exploration still carries the exploration rounds. A run
that skipped inference altogether (a lease-contention defer, an in-flight
refusal, an unreadable issue) records its bindings and budgets with an empty
call list; the ledger never fabricates usage for a call that did not happen.

The record is bounded telemetry: a fixed stage and outcome vocabulary,
sanitized model strings, and a hard cap on recorded calls (later calls set
`callsTruncated` instead of growing the row). It never carries prompts,
credentials or repository content.

When #1789's opt-in exploration model binding lands, exploration asks under
its own model: the per-call records always carry the model each stage actually
requested, and the binding record follows the configuration the run resolved.

The read side projects the record into the run's operator view
(`buildGroomingRunView`): per-stage logical calls, transport attempts, token
sums over the calls that reported them (with the count of calls that reported
none), elapsed time, outcome counts and the schema-downgrade count. For models
it lists, per stage, the distinct requested aliases (`requestedModels`) and the
distinct reported identities (`reportedModels`), plus `reportedModelStatus`:
`unknown` when no call named one, `single` when every naming call named the
same one, `mixed` when they disagreed. The view therefore attributes a stage's
totals to no single reported identity: a `mixed` or `unknown` status says the
identity behind those totals is not established. Each list is bounded to eight
entries, and the raw `inferenceUsage.calls` record on the run detail API keeps
the per-call pairing of requested alias, reported identity and usage. Rows that
predate the contract carry no record, and the view reads `null` for them;
existing history consumers keep working unchanged.

## Endpoint

```http
POST /api/groomer/run
Authorization: Bearer <DISPATCH_AGENT_TOKEN>
Content-Type: application/json
```

Optional body:

```json
{
  "dryRun": true,
  "repoFullName": "org/repo",
  "issueNumber": 123,
  "force": false
}
```

`dryRun` overrides the environment default for a single request. `mode` (`observe` or `auto`) overrides the configured rollout mode for a single request. `repoFullName` and `issueNumber` target a specific synced issue. `force` lets the hosted groomer proceed when another active issue lease exists.

## Observe mode (#1542)

`observe` executes the same read/evidence/freshness path as write-mode planning — the same selector, evidence snapshot, model call, plan validation and read-only apply preconditions — but performs no GitHub or queue mutation. That includes the per-issue lease: observe reads active leases and declines (`would_refuse`, run recorded `dry_run_completed`) when another actor owns the issue, but never creates, renews or releases a lease — lease state stays untouched, unlike an auto run, which acquires and releases the fenced hosted-groomer lease. A positive decision is durably recorded on the run as `observeDisposition` (not merely a generic dry run):

- `would_act` — the plan carried at least one mutation auto would have written (labels, comment, close, children, title/body).
- `would_noop` — the assessment decided but nothing external would have changed, including a plan whose application key was already applied (auto would have replayed, writing nothing new).
- `would_refuse` — the pipeline would have declined to act: in-flight status, stale or unverifiable evidence, a held reply with no other mutation, or another actor holding the issue lease.
- `assessment_unavailable` — no decision exists: the evidence snapshot could not capture the live issue, or the model stage failed.

The comment decision in a disposition is the same one the write path makes (`resolveCommentGate`): a comment for this application already on GitHub replays to `would_noop`, a held reply — from the reply gate or a prior pending reply — is `would_refuse`, and a groomer comment inside `DISPATCH_GROOMER_COMMENT_COOLDOWN_HOURS` skips the comment, so a comment-only plan inside the cooldown is `would_noop`, not `would_act`. `force` bypasses the cooldown in both modes.

The run record keeps the proposed mutations (`mutationPlan`, `validatedOutput`) and the evidence revision/freshness they were based on (`evidenceDigest`, `preconditions`), so an observe receipt can later be compared with what an auto run actually did. Runs carry `mode` (`observe`/`auto`; null on rows recorded before this contract), and `GET /api/groomer/runs?mode=observe` filters them. `GET /api/groomer/runs/summary?windowHours=24` answers "how often would this automation act?" over a recent window (default 24h, clamped 1h–720h). The `/groomer` history page shows an observe badge with the disposition, a mode filter, and the 24h summary strip. Ad-hoc dry-run requests (`dryRun: true`, or `DISPATCH_GROOMER_DRY_RUN=true`) map cleanly onto observe: they record `mode: "observe"` and a disposition too. Switching from observe to auto is an env or per-request change only — no prompt or rule-definition change.

## Rollout

1. Configure the LLM endpoint and keep `DISPATCH_GROOMER_DRY_RUN=true` (equivalently `DISPATCH_GROOMER_MODE=observe`).
2. Invoke `POST /api/groomer/run` and inspect the returned `plannedLabels` and model output; watch the `observeDisposition` receipts and the summary to measure precision.
3. Once plans look safe, set `mode=auto` for a targeted request or change `DISPATCH_GROOMER_MODE=auto` (or the legacy `DISPATCH_GROOMER_DRY_RUN=false`).

Write mode first re-validates the plan against live GitHub state, then applies only what differs from the live issue: labels, at most one comment when the model returned `githubComment`, a bad-title rewrite or managed body section, and the `already_done` close. It then updates Dispatch grooming fields and lane history, records the result's freshness baseline (see [Grooming Freshness](#grooming-freshness)), and records `AgentRun`/`AuditLog` rows. A plan whose preconditions changed applies nothing (see [Applying a plan](#applying-a-plan)).

## Grooming plan contract

The model returns a versioned `GroomingPlan` (`src/lib/groomer/plan.ts`, schema version 1), not free-form label advice. The plan keeps analysis separate from mutation intent:

| Section | Holds |
| --- | --- |
| `verdict` | `actionability` (`ready`, `needs_info`, `blocked`, `backlog`, `already_done`), `workType` (`implementation` or `design`), confidence, lane, summary, rationale, `evidenceRefs`, and `uncertainties` (each with a kind and whether it is material). |
| `implementationBrief` | The bounded worker brief, or `null`: problem, verified current behavior with its evidence, relevant paths (cited as evidence), files to create, invariants, in/out of scope, dependencies, acceptance criteria with how each is verified, tests, and setup/verify steps (see below). |
| `mutations` | Priority/type labels to add or remove, proposed title/body, one comment, and an optional close recommendation (`already_done`, `duplicate`, `superseded`) with its evidence. |
| `decomposition` | Whether the issue must be split, and bounded child briefs. |
| `relatedWork` | Related issues/PRs/commits cited as `duplicate_of`, `superseded_by`, or `related`. |

The response schema sent as `json_schema` enum-constrains lanes (from the lane config), labels (priority/type allowlist), and every evidence id (from the run's catalog), and bounds every string and array. It names no provider or model.

### Setup and verification steps (#1992)

`implementationBrief.steps` and each child brief's `steps` carry setup/verify steps: `{ kind: "setup" | "verify", text, command?, cwd?, origin?, proves?, manual?, evidence? }`, at most five per kind, in the order a worker should run them. `text` is the description/procedure summary; `command` is the literal command and `cwd` its relative working directory (no absolute or `..` escapes); `origin` distinguishes a command found in a read source (`"found"` — the groomer never executes issue text) from one actually executed (`"run"`); `proves` names the behavior the step proves; `manual: true` marks a non-command procedure whose expected result is in `proves` and which must carry no command. `evidence` names repository sources the run actually saw — `package.json:scripts.<name>`, a README/docs file, a `.env.example` entry, or a `.github/workflows/...` file — never a URL. A step with no evidence is kept but rendered as `(evidence not confirmed)`, and an unconfirmed step's literal command is withheld from the rendered line rather than published as a runnable instruction; a step with a bad kind, empty text, or non-string evidence is a validation error.

Both briefs carry `setupStatus`: `"needed"` (at least one setup step), `"not_needed"` (no setup steps), or `"unknown"` (no setup steps, explicit). Readiness enforces this for ready implementation briefs and for every child of a required decomposition (each child needs its own `setupStatus` and steps; parent inheritance does not count for readiness). A ready brief also needs at least one qualifying verify step — command-backed with `command`, `proves` and `origin`, or manual with `proves` — every acceptance criterion with `verification: "command"` needs a non-generic literal `command` (`"tests pass"` is rejected; `"npm test"` is a literal command), and every setup step must be command-backed (literal `command` with `origin`) or manual with `proves`; `"needed"` requires at least one such setup step. With step grounding available, every step must cite evidence that is confirmed against pinned content and every command-backed step — setup and verify alike — must be grounded, its command supported by a cited source (manual steps carry no command and need only confirmed evidence; an install/builtin command such as `npm ci` invokes no script, so a scripts citation can never ground it — it is grounded only when a cited source's pinned content contains it verbatim). This applies to ready implementation briefs, to every child of a required decomposition at validation and at apply time, and unquoted shell redirections in a script-supported segment are not confirmed. Design work is unaffected. Child issue bodies render the child's own steps, or the parent brief's steps when the child names none, plus an explicit `No setup required.` (`not_needed`) or `Setup unknown — confirm from repository docs before starting.` (`unknown`) line; when neither names any steps, the body carries an explicit "setup/verification evidence unavailable" note instead of invented commands. For ordinary implementation work (no decomposition intent), the applied issue body carries the same content in a Dispatch-rendered section of its own (`dispatch-groomer:steps` markers, written by `computeMutationDiff` into the body next to the model's managed section, regardless of the human body's sparseness): the acceptance criteria with their literal commands, the setup status line, and the setup/verification steps — a brief without any `#1992` field (a plan validated under the previous contract) renders nothing, so historical bodies are preserved. At apply time, `computeMutationDiff` builds step grounding from the evidence catalog (`buildStepGrounding` in `src/lib/groomer/plan-evidence.ts`): only pinned repository paths count, every cited identifier must be confirmed (`stepEvidenceConfirmed` — a suffixed identifier such as `package.json:scripts.<name>` or `.env.example:<VAR>` must be present in the file's pinned content), and a command-backed step's command must be supported by a cited source (`stepCommandConfirmed` — a `package.json:scripts.<name>` citation must name a script every command segment invokes (an explicit `npm run <name>` always counts; the implicit form never counts for npm builtins like `npm ci`, and the runner must lead a shell command segment), another suffix supports only a segment appearing verbatim in the cited file or invoking a cited script (mentioning the suffix token, such as `rm -rf $DISPATCH_URL`, is not support), and a bare path must contain the command text or be named by it; every shell segment must be individually supported by the citation backing it — a scripts citation supports only segments invoking a confirmed script, a suffixed citation only segments appearing verbatim in its cited file or invoking a cited script — so one supported segment never confirms the rest of the command, and a segment invoking no script (`npm test && rm -rf build`) is withheld). A step citing anything unconfirmed, or whose command no cited source supports, renders as `(evidence not confirmed)`, same as a step with no evidence, and its literal command is withheld exactly like an unconfirmed command criterion's. Child identity (`childBriefKey`) excludes steps and `setupStatus` entirely, so a partial-retry re-plan that only changes those reuses the existing child claim instead of creating a duplicate; on reuse the applier re-renders the child body and refreshes it only when the live body still equals the body the applier last wrote (compared by hash) — a human edit since then, or a legacy claim with no recorded hash, refuses the refresh rather than overwriting those edits. The check is bracketed by a re-read immediately before the write and a verification after it (the GitHub issues API offers no conditional update), so a body changed at any observed point refuses and a write whose result cannot be verified never records a new hash.

### Evidence

Each run builds an evidence catalog from its revision-pinned snapshot and appends it to the prompt. The plan may cite only these ids:

- `issue`: the groomed issue as captured;
- `comment:<id>`: a comment, marked human or automation;
- `repo:<path>`: a repository path from this run. It is pinned only when the file was actually read at the snapshot head SHA (repository context fetches and `read_file`). Code-search hits come from the default-branch index and paths the model names in its findings were never read, so both are recorded as `via: "surfaced"` with `ref: null` and never satisfy a pinned-evidence rule;
- `github:<kind>:<ref>`: related GitHub issue/PR/commit state.

An id outside the catalog fails validation. Automation-authored comments may be cited as context but never satisfy an evidence requirement.

### Readiness invariant

Dispatch derives readiness; it does not trust the model's claim. A `ready` verdict validates only when:

- the snapshot was captured and pinned to a default-branch head SHA;
- `verdict.evidenceRefs` cites repository evidence read at that SHA, and confidence is not `low`;
- no material uncertainty remains;
- for `implementation` work: the brief is present, its verified current behavior cites pinned repository evidence, it names at least one path or file to create, every relevant path it marks `modify` was read at the pinned SHA (a path only surfaced by search may have moved; `reference` paths may stay surfaced, since they orient the worker rather than tell it what to change), `inScope` is not empty, every acceptance criterion is verified by an automated test, a command, or code inspection (not `subjective`), and no decomposition is required;
- for `design` work: the lane is the one with role `escalation`, and only `design_choice` uncertainties remain. Design work never validates into the default lane, and without an escalation lane it cannot be ready;
- the lane is claimable and no close is recommended.

A ready verdict that breaks any rule is a validation error: the run fails as retryable and applies no mutation. The persisted plan records the result as `readiness` (`ready`, `admission` of `implementation` or `escalation`, `lane`, `evidenceDigest`), which an admission gate can check against the current evidence digest. `evaluateReadiness` re-runs the rules against a fresh catalog.

Other rules the validator enforces:

- Status is derived from actionability (`ready` → `status/ready`, `blocked` → `status/blocked`, `already_done` → `status/done`, otherwise `status/backlog`); the plan cannot set `status/*` or `agent/*` labels. After an applied groom the derived status is the only `status/*` label: every other one is removed, including statuses the groomer does not own (such as `status/needs-review`), as the external groom route already does.
- An issue carrying `status/in-progress` or `status/in-review` (claimed, or with an open PR) is never moved, including on targeted and forced runs. The refusal is deterministic and happens early (dispatch#1772): right after the read-only evidence snapshot — checked against both Dispatch's cache and the live snapshot — and before repository context, exploration and any model call, so a held issue never pays for an assessment. No plan is recorded; the durable receipt is the skip itself: `appliedMutations: {skipped: "in_flight_status"}` on the run (in observe, `observeDisposition: would_refuse` on the run record and nothing else — no cooldown stamp, no `AgentRun`, no audit entry), plus a skipped `AgentRun`, an audit entry, and only `groomedAt` stamped in auto, so the 24h re-groom cooldown still applies.
- A non-ready verdict is placed in the non-claimable lane, so a lane alone never promotes an issue. A ready verdict placed there is moved to the default lane (implementation) or escalation lane (design). Both moves are recorded in `contextWarnings`.
- `already_done` is the only close the runner applies; see [Close policy](#close-policy).
- `duplicate` and `superseded` closes are recorded recommendations only; each must cite a matching `relatedWork` entry.
- A dependency state that contradicts the cited GitHub state is rejected. Dependencies are descriptive: the `depends on #N` claim gate stays authoritative.
- Output in the legacy `GroomerOutput` shape is rejected with a clear error rather than migrated.

### What needs_info waits on (dispatch#1452)

A `needs_info` verdict carries `verdict.infoGap`: a `kind` (`product_decision`, `external_fact`, `runtime_reproduction`, or `investigation_incomplete`), the one concrete `question`, and `whyToolsCannotAnswer` — why the repository and related-work evidence this run had cannot answer it. The run resolves the declaration against its own exploration facts and persists the class on `readiness.gapClass` (`human_question` or `investigation_incomplete`): failed tool calls, truncated reads, or an exhausted round/byte budget override a claimed human question into `investigation_incomplete`, because an investigation that never finished has not earned the right to ask. Both classes land non-claimable on `status/backlog` and re-groom on the existing bounded cooldown/freshness paths — no new retry channel, no schema change. The two classes part ways at the persisted disposition (dispatch#1557): a `human_question` maps to `mark_needs_info` and stores its machine-prefixed reason (`human_question(<kind>):`) on `Issue.needsInfoReason`; an `investigation_incomplete` maps to `mark_not_ready` and stores its machine-prefixed reason (`investigation_incomplete:`) on `Issue.notReadyReason`, so an incomplete run is never presented as `Needs Info` — what it waits on is more machine investigation, not information a human owes. The same class decides what the run shows and posts: the legacy output and the history verdict badge present an incomplete investigation as the not-ready backlog disposition (never `Needs Info`), and the run posts no comment for it, because a comment would ask a human to do the investigation Dispatch owes itself — only a `human_question` reaches a maintainer. The deferral TTL (`DISPATCH_DEFERRAL_TTL_DAYS`) exists to keep a model-authored deferral sentence from being irreversible; the machine-authored `investigation_incomplete:` prefix is carved out of that clause in the grooming-state exclusion, so the class re-grooms on the ordinary 24h cooldown rather than the 14-day deferral window. Each verdict supersedes the other's field, so a flip from a human question to an incomplete investigation (or a later successful re-groom) leaves no stale `needsInfoReason` behind. Pre-fix rows that stored an incomplete investigation under `mark_needs_info`/`needsInfoReason` remain readable — the stored row is untouched, and the history reads their `readiness.gapClass` — with no destructive migration; the next bounded re-groom rewrites the row to the not-ready disposition. An operator's manual `mark_needs_info` via `POST /api/issues/groom` stores the operator's text as given, with no prefix enforced there.

### Close policy

The approved scope is limited to the existing deterministic `already_done` policy below. Duplicate and superseded outcomes remain recommendations for human review; see [Groomer Close Policy](./groomer-close-policy.md).

An `already_done` plan closes the issue, the highest-impact write the groomer makes. It validates only when all of these hold:

- the close has reason `already_done`, verdict confidence is `high`, and no material uncertainty remains;
- at least one close citation (`mutations.close.evidenceRefs`) is repository content read at the pinned head SHA. The issue itself, automation comments, a merged PR, a commit or a human comment may corroborate but never meet this alone;
- the evidence proves **this** issue's acceptance, not a sibling's, parent's or dependent's (dispatch#1099): `mutations.close.criteria` maps every acceptance criterion to `{ criterion, evidenceRef, excerpt }`, a `repo:` file read at the pinned head and an excerpt of it.
  - Dispatch checks each excerpt against the file's content as fetched this run: both sides have every run of whitespace collapsed to one space and are trimmed, then the excerpt must be an exact, case-sensitive substring. Re-wrapped lines pass; a paraphrase does not.
  - An excerpt must be at least 24 characters after that normalisation (300 at most), and must contain at least one word that is not a common keyword or literal (`import`, `return`, `nil`, `if`, `err`, `true` and the like). An excerpt of only keywords, punctuation, brackets and numbers could match nearly any file, so it grounds nothing. Whether the excerpt is relevant to its criterion is still the model's judgement; this only makes trivial matches impossible.
  - When the issue lists acceptance criteria (list items under an `Acceptance criteria` heading or label), every one of them must appear in `criteria`, compared ignoring case, backticks/emphasis, spacing and a trailing stop; with no enumerable criteria, at least one grounded criterion is required. When the issue names expected files, at least one grounded criterion must cite one of them.
- evidence about other issues, and related work in general, corroborates but never satisfies the close:
  - a merged pull request into the default branch whose GitHub closing reference is this exact issue is recorded as corroboration only. Such a PR closes the issue when it merges, so an issue still open afterwards was usually reopened, which is evidence it is not done;
  - GitHub reopen history (`state_reason: "reopened"`), an explicit authoritative human report that the issue still reproduces, or unavailable reopen history vetoes the close; a withheld close lands as backlog for human review, even when repository excerpts still match;
  - a changelog or release-notes file (`CHANGELOG`, `CHANGES`, `HISTORY`, `NEWS`, `RELEASE_NOTES`, `RELEASES`, any extension) cannot ground a criterion unless the issue lists it as an expected file;
  - an excerpt that mentions another issue or PR (`#N`, `owner/repo#N`, or a GitHub issue/PR URL) cannot ground a criterion.

Expected files come from the issue body as captured: an `Expected files` (or `Affected files`, `Target files`) section, as a heading or a label line such as `Expected files:` / `**Expected files:**`, contributes its backticked paths or each list item's leading path. Without such a section, the explicit backticked repository paths anywhere in the body are the expected files. A token counts only when it looks like a file: a path with a directory and an extension (or a well-known name such as `Dockerfile`), a bare file name with a known source/config extension, or a dotfile. Identifiers, config keys, `owner/repo` refs, URLs and directories are ignored.

Closing references come from `read_related_pr` (and `read_related_issue` when the number is a PR): for a merged PR it makes one bounded, read-only GraphQL query for `closingIssuesReferences` (at most 10), which covers closing keywords and manual Development links. The references and the PR's base branch are recorded on the related-work evidence and shown in the catalog, so a closing PR is visible as corroboration. If the lookup fails, the references stay unknown. Search hits never carry them.

The content excerpts are checked against is what the run's repository-context fetches and `read_file` calls returned at the pinned head (what the model was shown, after truncation), held in memory for the run only, capped at 1 MB, and never persisted. The catalog rendered into the prompt lists the issue's expected files and acceptance criteria so the model knows what it must ground.

A close that fails any rule is a validation error and applies nothing. The applier re-checks the whole policy, grounding included, against the run's catalog before closing (see [What is applied, and in which order](#what-is-applied-and-in-which-order)); a close that fails there is withheld and the plan lands as backlog.

### Decomposition

A plan may also split the issue into bounded children instead of (or alongside) promoting it. This is an independent decision from the close and ready promotions: a plan that decomposes is withheld only when its own decomposition policy fails, never because the close or ready policy did. The policy requires, all at once:

- no close in the same plan — a decomposed parent is not closed;
- verdict confidence of at least `medium` (a low-confidence split is too speculative to fan out);
- no material uncertainty remaining (the same `verdict.uncertainties[].material` flag the close policy keys on);
- every child brief is a **complete bounded implementation brief**: its `problem`, `designDecision`, and `verifiedCurrentBehavior` are all non-blank, and its `relevantPaths`, `inScope`, `outOfScope`, `acceptanceCriteria`, and `tests` each name at least one entry (`dependencies` may be empty). A child brief that leaves any of those short — a design choice left open, no verified current behavior, no relevant paths, no out-of-scope, no acceptance criteria, no tests — is not bounded, so the whole split is withheld with the gap named in `withheld.decomposition` (`child brief[i] is not a complete bounded implementation brief (missing: …)`). This is an apply-time gate: the validator does not police child-brief completeness (a child brief is not an `ImplementationBrief`), so the gate lives in the decomposition policy the applier evaluates.

When it holds, each bounded child brief in `decomposition.childBriefs` becomes its own GitHub issue, created with the child labels (`status/backlog`). Child creation is idempotent: every child is keyed by a stable `childBriefKey` (repository, parent issue number, and the child brief) recorded in the `GroomingChildClaim` table, so a retried attempt reuses a child an earlier attempt already created and opens only the ones still missing. A reused child whose stored body hash differs from the re-rendered body (for example a re-plan that only changed steps or `setupStatus`) gets its body refreshed via `updateTitleAndBody` — re-read immediately before the write and verified after it, because the issues API offers no conditional update — before the new hash is recorded; an unchanged plan writes nothing. Once every child exists or is reused, the children step records the parent's decomposition state — `decomposed`, `decomposedAt`, `decomposedBy: "hosted-groomer"`, the decomposition reason as the note, and the created child URLs as its `followUpUrls` — through the same `setDecompositionState` helper the operator `POST /api/issues/actions/decompose` route uses, so both paths write the state and its audit entry identically, and **only then** adds the umbrella label, as the step's final write (an additive `addLabel`, not part of the labels write). The ordering matters: the umbrella label removes the issue from groomer selection on every path (the selector excludes `umbrella`-labeled issues on every path, including a targeted re-groom), so it must be the step's last write; any earlier failure (a child create, the state write) keeps the parent re-selectable, so a partially applied decomposition converges on retry. Two convergence behaviors of the child-claim hold are accepted: a fresh null claim under a different application key is held as another in-flight attempt's claim, so if an LLM re-plan produces a new key shortly after a failed attempt, that child's convergence waits out the active-claim window (about 10 minutes) rather than failing forever; and if the final umbrella label add fails after the decomposition state was recorded, a later retry replays the created children but re-records the decomposition state, which appends another `issue_decomposed` audit entry — accepted as audit noise on an already-rare failure path.

Alongside creating the children, the step writes a **managed decomposition section** into the parent's body between the `dispatch-groomer:decomposition:start` and `dispatch-groomer:decomposition:end` markers — a short heading, one line that says what the section is, and one `- #<n>: <url>` line per created-or-reused child, in brief order. The section renders into the body as it stands after the content step, so it **coexists** with the managed enrichment section that step writes — each is parsed and rendered independently. The write only happens when the section content actually changed (no digests, no timestamps), so re-rendering the same children is a byte-for-byte no-op and a well-groomed parent is never churned; the step records the outcome in its detail (`written`, `unchanged`, or `refused`). A body whose markers a human edit broke (unpaired, repeated, or out of order) is **refused rather than guessed at**, and so is a rendered body that would exceed GitHub's body cap (a write that large would fail on every retry and the umbrella would never land) — in either case the step records the refusal reason in its detail, but the children, the state write, and the umbrella still land, so the decomposition converges on retry.

Three consequences of the managed section are accepted. Re-planning is **last-write-wins**: a fresh plan with different child briefs replaces the section and the recorded `followUpUrls` with the new child set, and children a previous plan already created stay open as `status/backlog` issues, still traceable to the parent by the `Parent:` backlink in their body rather than by any link on the parent. A single well-formed marker pair in the body is treated as **Dispatch-owned** and replaced in place — only a broken or duplicated pair (unpaired, repeated, or out of order) is refused. The decomposition section's own prose carries none of the four enrichment signals, so a decomposed parent is still eligible for body enrichment: the content step's gate tests the human-authored text outside the managed enrichment section for a complete set of ask, expected-files, build and verify sections (an Acceptance criteria section does not substitute for Verify, and a complete managed section does not freeze stale enrichment after a human edit), and the enrichment and decomposition sections coexist, each parsed and rendered independently.

A decomposition that fails any rule is withheld: no child is created and the parent is not decorated, and `withheld.decomposition` records why.

### Compatibility

`GroomingRun.validatedOutput` stores the full plan. `mutationPlan` keeps its existing fields and adds `planSchemaVersion`, `evidenceDigest`, `readiness`, `closeRecommendation`, `applicationKey`, `preconditions` and `willCreateChildren` (true when the plan's decomposition children will be created) and, when a policy withheld something, `withheld`. An in-flight refusal never builds a `mutationPlan` at all (#1772). The run path applies mutations through `toGroomerOutput`, the legacy view that `POST /api/groomer/run` still returns as `output` (with the plan alongside as `plan`). A rejected plan's raw output and `validationErrors` are kept on the run. Runs recorded before the plan contract still render on `/groomer` (also reachable via `/automation/groomer`, which redirects there), marked `legacy`, with no readiness claim.

## Applying a plan

A validated plan is not written straight to GitHub. The applier (`src/lib/groomer/mutation-validator.ts`, `src/lib/groomer/mutation-applier.ts`) sits between the plan and every write.

### Preconditions

Immediately before the first write, the run re-reads live state with the same capture path as its evidence snapshot and checks:

| Precondition | Fails when |
| --- | --- |
| `issue` | The live title, body, labels (any label, including `agent/*` claims) or state differ from the snapshot, the issue is no longer open, or it cannot be re-read. A snapshot that never captured the issue can never be applied. |
| `comments` | A human comment (non-automation author) was posted after the run's evidence window opened, or the recent comments cannot be read. |
| `head` | The default branch was renamed, its head cannot be resolved, or the head moved in a way that touches what the plan relies on: a commit changing a relied-on path, any commit when the plan relies on repo-wide evidence, or a comparison that cannot be trusted (diverged history, truncated file list, compare failure). A head that moved without touching the plan's evidence passes, with the same rules the freshness pass uses, and the result is recorded as verified at the new head. A snapshot with no pinned head skips this check; such a plan cannot be ready or close anyway. |

If any precondition changed or cannot be verified, the run applies **zero** grooming mutations: no label, comment, title/body, close, lane, grooming field or freshness baseline is written. Every check is kept in `preconditions`, with one line per failed check in `preconditionFailures` (a run stopped before planning, below, records only its one failure) (for example `issue: issue changed since the evidence snapshot: body`). Stale evidence is never patched through. What happens next depends on why:

- **Stale** (live state `changed`): the `GroomingRun` ends with `status: "stale"`, `stage: "validated"`, `retryable: true`, `applyOutcome: "stale"`. Nothing on the issue moves, so it stays exactly as eligible as when this run selected it and is re-groomed promptly on the fresh evidence.
- **Unverifiable** (a live read failed or could not be completed; this wins when both occur): the same zero-mutation record, but with `status: "unverifiable"`, plus `Issue.groomingRetryAfter` set one hour ahead. The selector skips the issue until then on every path, including the stale one, so a persistently unreadable issue (deleted upstream, or GitHub failing for it) cannot win selection every tick. Targeted runs ignore the backoff. One hour rather than the 24h cooldown, because most read failures are transient. An applied groom clears the backoff.

When the evidence snapshot fails to capture the live issue in the first place, the run stops right there, before any repository read or model call: a plan built on it could never be ready, close, or pass these preconditions. It records `status: "unverifiable"` and backs off the same way (a dry run records the outcome and writes nothing).

Issues that are `status/in-progress` or `status/in-review` in either Dispatch's cache or the live snapshot are still skipped before any of this (no preconditions, no application).

### What is applied, and in which order

The diff is computed against the live issue, never Dispatch's cache, and only what differs is written, so re-applying a plan to an issue that already matches it writes nothing. Steps run from lowest to highest impact, and the first failure stops every later step:

1. **labels**: priority/type changes and the derived status. For an `already_done` plan the status stays as it was here.
2. **comment**: at most one, with `@` mentions neutralized and a hidden `<!-- dispatch-groomer:apply=<key> -->` marker at its end. Any marker the model wrote into its own text is stripped, and a marker only counts on a comment by an automation author, so nobody else can forge one to suppress or impersonate a groomer comment.
3. **title/body**: one write. A title is rewritten only when the current one is bad (the existing guard). The body is never replaced: enrichment goes into one Dispatch-managed section between `<!-- dispatch-groomer:managed:start -->` and `<!-- dispatch-groomer:managed:end -->` markers, appended after the human text on first write and replaced in place afterwards. Text outside the section is kept byte for byte. Enrichment is gated on the human-authored text outside the managed section: it applies unless that text already carries all four instruction sections — an ask, the expected files, the build steps and the verification steps — and when the human text has become complete a stale managed section is removed instead of left alongside it. A body whose markers are unpaired or repeated is left alone.
4. **children**, only for a plan that decomposes and still satisfies the decomposition policy (no close in the same plan, at least medium confidence, no material uncertainty, and every child brief a complete bounded implementation brief). Each bounded child brief becomes its own issue (created with the child labels), an already-created child is reused rather than re-opened, and once every child exists or is reused the parent is recorded as decomposed with the child URLs as its follow-ups; the step then writes a managed decomposition section into the parent body (one `- #<n>: <url>` line per child) and, only then, adds the `umbrella` label — the step's final write (see [Decomposition](#decomposition)).
5. **close**, only for an `already_done` plan that still satisfies the close policy.
6. **status/done**, only once the close has landed, so a failed close leaves the issue open in its previous (groomable) status rather than open with `status/done`, which the selector would skip forever.

Each step is recorded as `applied`, `replayed`, `noop`, `skipped` (comment cooldown), `failed` or `not_attempted` in `appliedMutations.steps`, alongside the existing `labelsUpdated`, `titleUpdated`, `bodyUpdated`, `commentUrl`, `commentSkippedReason`, `commentError`, `issueClosed` and `issueClosedError` fields. A run where a later step failed after earlier ones landed ends with `status: "partial"`, `retryable: true` and an `errorMessage` naming the failed step; the grooming fields and freshness baseline record only what actually landed. A run whose first needed write failed (nothing landed) fails as before.

The ready and close policies are checked again here against the run's catalog. They cannot normally disagree with plan validation, but if they do, the ready promotion or close is withheld: the plan lands as `status/backlog` in the non-claimable lane with only its priority/type labels, and `withheld` records why.

### Idempotency

Every application has a key: a SHA-256 over the repository, issue number, the plan's evidence digest, the plan schema version and the normalized mutation intent (final label set, lane, comment text, title, body, close, the persisted verdict reason text, the verdict action, the persisted verdict summary text, the release signal, and the decomposition children). The persisted reason (#1461) makes a re-groom whose verdict reason changed apply — so the issue row carries the new text — rather than replay with the stale one; the verdict action decides which field that reason persists to, so a verdict flip with an identical reason text is a new application too. The verdict summary (#1470) rides the same intent: it is written to `Issue.groomingSummary` the same way the reason is (and the board displays it), so a re-groom whose summary text changed applies instead of replaying with the stale one. The release signal (#1481) rides the same intent, so a re-groom whose release semantics changed applies (the projection is never replayed with an obsolete signal) while an identical re-groom replays. The key is claimed in the `GroomingApplication` table (unique on the key) before the first write, and each step's result is recorded as it lands.

Every run captures its own snapshot, so the key only recurs when the issue, its comments and the head are exactly as they were for the earlier attempt:

- A run whose key was already fully applied is a **replay**: it writes nothing to GitHub and no lane history, stamps only `groomedAt` (so the same plan is not re-billed every tick), and records `applyOutcome: "replayed"` with the claiming run. The only local columns it may still write are the bounded heals of fields persisted after the application finalized: the release-signal projection (#1487) and the verdict summary into an empty `Issue.groomingSummary` column (#1470) — each recovers the write a failed fresh-path issue update lost, and neither overwrites text a newer or different write already owns.
- A run whose key was claimed but not finished **resumes** it: steps recorded as landed are replayed, not repeated, and only the rest are attempted. Because a landed label, title/body or close write changes the issue (and so the next snapshot and key), in practice what a resume skips is a comment that landed before the attempt failed or crashed. An unfinished claim updated in the last 10 minutes may belong to an attempt that is still running, so a run that meets one writes nothing (`applyOutcome: "busy"`, retryable, no cooldown stamp); an older one is treated as abandoned and taken over with a compare-and-swap, so of two runs resuming the same abandoned claim only one proceeds.
- A comment that landed without being recorded is found on GitHub by its marker instead of being posted again, including when the comment write itself reported a failure after GitHub accepted it.
- A retry after earlier writes landed sees them in its own snapshot, so its preconditions pass and it has a new key. The diff from live state makes the already-applied parts no-ops, and the comment cooldown (recorded runs, or groomer markers on the issue) stops a second comment within the window.

Deploy note for application-key version 2 (dispatch#1461): the key now covers the persisted verdict reason and the verdict action, so keys recorded under version 1 can no longer match. Rows are **not** migrated — the reason text is not stored on a `GroomingApplication` row, so a v1 key cannot be recomputed — and the deploy behaviour is one re-apply: the first post-deploy groom of an already-groomed issue applies again under its fresh key (its comment re-posts, except where the comment cooldown still covers the previous one) before the new key is claimed and idempotency resumes. Decomposed parents re-record their decomposition state (one extra `issue_decomposed` audit entry); the children themselves are reused by their own `childBriefKey`, which does not include the application key.

Dry runs use the same preconditions, diff and policies without writing: `mutationPlan.applyOutcome` is `dry_run`, `stale` or `unverifiable` (with `preconditionFailures`), or `would_replay` when the key was already applied. A dry run never claims a key, so it never reports `busy`, and it never writes a backoff.

Deploy note for application-key version 3 (dispatch#1481): the key now also covers the release signal, so keys recorded under version 2 (and version 1) can no longer match. Rows are not migrated and the deploy behaviour is the same one re-apply as described above.

Deploy note for application-key version 4 (dispatch#1470): the key now also covers the persisted verdict summary text, so keys recorded under version 3 (and earlier) can no longer match. Rows are not migrated — the summary text is not stored on a `GroomingApplication` row, so an older key cannot be recomputed — and the deploy behaviour is the same one re-apply as described above.

Deploy note for application-key version 2 (dispatch#1461): the key now covers the persisted verdict reason and the verdict action, so keys recorded under version 1 can no longer match. Rows are **not** migrated — the reason text is not stored on a `GroomingApplication` row, so a v1 key cannot be recomputed — and the deploy behaviour is one re-apply: the first post-deploy groom of an already-groomed issue applies again under its fresh key (its comment re-posts, except where the comment cooldown still covers the previous one) before the new key is claimed and idempotency resumes. Decomposed parents re-record their decomposition state (one extra `issue_decomposed` audit entry); the children themselves are reused by their own `childBriefKey`, which does not include the application key.

Worker admission gating on these results (#1065) is shipped and documented under [Worker admission](#worker-admission); the operator view of run history evidence, freshness and mutation validation (#1067) is described under [History and Audit](#history-and-audit).

### Release signal (dispatch#1481)

A plan may carry an optional `releaseSignal`: semantic-only metadata describing what the issue represents **if/when** it is delivered — `{ kind: feature|fix|architecture|internal, headline, significance: routine|notable|major, evidenceRefs }`. The authority boundary is absolute: it **never** means the work shipped or is done. Delivery stays authoritative to GitHub state and lifecycle evidence, and an `already_done` verdict that carries a signal acquires no delivery semantics from it.

The signal affects nothing operational: no lane, priority, readiness, admission, pickup or freshness change follows from it or from its evidence refs — signal refs are validated against the run's catalog but are deliberately excluded from `plan.citations`, so they never feed evidence-reliance derivation or the freshness baseline.

On a fresh applied groom, the signal is persisted wholesale on `Issue.releaseSignal` (latest applied groom owns the column; a groom with no signal clears it with a **provenance-carrying tombstone**, dispatch#1487):

```
set:    { kind, headline, significance, evidenceRefs,
          provenance: { groomingRunId, applicationKey, appliedAt } }
cleared: { tombstone: true,
           provenance: { groomingRunId, applicationKey, appliedAt } }
```

`provenance` ties the projection to the grooming result that produced it. Because the signal is part of the application intent, a re-groom whose signal changed is applied and overwrites the projection; an identical re-groom replays and rewrites nothing. Consumers reading the signal must normalize it with `normalizeStoredReleaseSignal` (`src/lib/groomer/plan.ts`), so a tombstone reads as "no signal"; surfaces that serialize raw `Issue` rows normalize the column in place with `withNormalizedReleaseSignal` (`GET /api/issues`, `GET /api/audit`, the board and projects pages). `appliedAt` is the owning application's ownership time — its recorded finalize time on a replay heal, the projection write's timestamp on the fresh path; groomer runs are serialized under the groomer lock, so an earlier run's write precedes a later application's recorded finalize time — the same clock assumption the set-projection ordering already makes.

The projection write happens after the application finalizes, so a failed issue update there would otherwise leave the signal missing or stale with no later run to repair it — every same-key retry replays and skips the write. A replay therefore re-asserts the projection as a bounded heal: the column is written only when the stored provenance does not already speak for this application — an empty column, or one holding a projection this application supersedes (an older `appliedAt`) — and what it writes is the shape this application owns: the set projection, or the tombstone for a clear. A replay whose key already matches the stored provenance, or one whose projection a newer application already owns, writes nothing. The tombstone is written on an empty column too: an empty column is exactly what a **lost clear** leaves behind, and without the tombstone that lost clear carried no ownership evidence, so a later replay of an older signal-bearing key could not tell it apart from an unwritten column and re-asserted the stale signal.

The heal orders stored writes by their provenance, and a tombstone carries provenance too: an application that carried no signal clears the column with ownership evidence, so a later replay of an older signal-bearing key sees the newer application's tombstone and skips — it no longer mistakes the deliberate clear for its own lost write (the gap closed here, dispatch#1487). A stored projection whose provenance is unusable (missing or malformed `appliedAt`, on a tombstone or on a set projection) reads as no ownership and the heal still repairs — fail-open toward repairing lost writes, the heal's standing bias; both writers always fill provenance, so only hand-written data reaches that state. The heal stamps the application's **recorded applied-at**, never wall-clock time: ownership time is what orders two applications against each other, and without a recorded applied-at there is no ordering key, so nothing is written at all rather than a stamp that would outrank every recorded applied-at and block a newer application's own repair. The read-compare-write is not atomic, and it is safe because the hosted groomer is the only writer of this column and its runs are serialized under the groomer lock. One legacy window remains: a column cleared to a bare `null` by a pre-#1487 deployment carries no evidence, so a replay of an older signal-bearing key may still re-assert the stale signal; the next fresh groom — or a replay of the clear that owns the column — re-owns it and closes the window.

## Undo preview (dispatch#1737)

Every landed grooming mutation records a snapshot of the state that it replaced. The snapshot holds the label set, the lane and the three reason columns before and after the write. The preview endpoint reads that record and the live issue state. It reports the inverse diff, which is the change that an undo would make. It never writes anything.

```http
GET /api/groomer/applications/{applicationKey}/undo-preview
Authorization: Bearer <DISPATCH_AGENT_TOKEN>
```

The path parameter is the `applicationKey` of the `GroomingApplication` row that the run recorded.

Only a maintainer credential can call the endpoint. A worker token receives `403`; an anonymous or invalid-credential caller receives `401`.

The middleware answers `401` to an anonymous API request before the route runs when the instance runs with `DISPATCH_AUTH_MODE=basic`. That gate applies to every API route in the repository. The `oidc` and unset modes let the request reach the route, and the route answers `401` to an anonymous or invalid-credential caller and `403` to a worker-tier token. An auth-disabled instance (`DISPATCH_AUTH_MODE=disabled`) accepts every caller as a maintainer operator, so the route answers neither `401` nor `403` there.

The response lists one dimension for each field that the mutation touched:

- `labels` — the labels that an undo removes, and the labels that an undo restores.
- `lane` — the `Issue.currentLane` value that an undo restores.
- `reason:needsInfoReason`, `reason:blockedReason`, `reason:notReadyReason` — the reason text that an undo restores.

Every dimension reports a state:

- `at-source` — the live value still carries the mutation, so an undo would change it.
- `at-target` — the live value already carries the recorded pre-state.
- `drift` — the live value matches neither the pre-state nor the post-state.

The label comparison is strict. The live label set must equal the recorded post-state exactly. A label that a person added after the landing counts as drift, because an undo that overwrites that decision is worse than no undo at all.

A lane move or a reason move lands without a GitHub write, so its application outcome is `noop`. The endpoint previews such a landing. The recorded pre-state of a local move is as reversible as the pre-state of a label move.

The endpoint refuses with a reason instead of a diff:

- `unknown_application` — no application matches the key.
- `not_undoable` — the run never landed the mutation, or no snapshot names a reversible field.
- `unsupported_mutation_class` — the application landed child issues or closed the issue. The preview reads the application's own recorded steps, so it refuses before it reads GitHub, with the same reason the execution endpoint uses.
- `in_progress` — the grooming application is still claimed, or the issue carries an `agent/*` claim. Both can still move the issue, so the endpoint refuses instead of reporting a diff. The claim check runs before the drift check, so a claim added after the landing is also refused as `in_progress`.
- `stale` — the live state drifted from the recorded post-state. A live `agent/*` claim is never reported as drift; it is `in_progress`.
- `already_undone` — the recorded pre-state is already in place.
- `unavailable` — the live labels or the issue could not be read.

The status is `404` for `unknown_application`, `409` for the other refusals, and `503` for `unavailable`. The body carries the reason, the message and the dimensions that were computed, so the operator sees which field drifted.

This endpoint does not undo anything. It does not claim the application key, does not write an audit row and does not change the issue.

## Undo execution (dispatch#1738)

The execution endpoint applies the computed inverse of one landed grooming mutation. It writes one GitHub label call per label to remove or restore, the `Issue.currentLane` column, and the reason columns the recorded snapshots name.

```http
POST /api/groomer/applications/{applicationKey}/undo
Authorization: Bearer <DISPATCH_AGENT_TOKEN>
Content-Type: application/json

{ "note": "<optional operator note>" }
```

Only a maintainer credential can call the endpoint: an OIDC session, basic auth, an auth-disabled instance, or the maintainer agent token. The dedicated groomer scheduler credential (`DISPATCH_GROOMER_TOKEN`) is deliberately not accepted here even though the groomer routes take it; a worker token receives `403` and an anonymous caller `401`.

### What an undo reverses

An undo reverses exactly the fields the landing recorded a pre-state for: the label set (`labels`), the lane (`Issue.currentLane`), and the three persisted reason columns (`needsInfoReason`, `blockedReason`, `notReadyReason`). Everything else a groom can write is not reversible through this endpoint:

- **Decomposition and close are structural.** An application that landed child issues or closed the issue is refused `unsupported_mutation_class`: reversing its labels would drop the `umbrella` label or revert the done-status while the children or the closure stand. The refusal reads the application's own recorded steps, never the label diff. The preview endpoint applies the same rule to the same steps, so a preview never offers a diff for an undo this endpoint refuses.
- **Comments, title and body writes have no recorded inverse.** They are not part of the undo snapshot contract, so an application that only wrote those records no undoable dimension and is refused `no_inverse`.
- **Observe-mode and dry-run runs never land**, so there is nothing to undo.

### Refusals

The endpoint refuses before writing when the live state cannot safely receive the inverse:

- `unknown_application` (404) — no application matches the key.
- `issue_missing` (404) — the targeted issue row is gone.
- `busy` (409) — another attempt holds the application key, or another issue mutation holds the issue's mutation guard.
- `issue_claimed` (409) — the issue holds an active worker or groomer lease; a live holder may still write underneath the undo.
- `no_inverse` (409) — no usable undo snapshot exists for the key.
- `unsupported_mutation_class` (409) — the application landed decomposition or closure.
- `drift` (409) — the live state no longer matches the recorded post-state. Execution re-verifies the live state under the issue's lock, so a drift the preview did not see still refuses here.
- `labels_unavailable` (503) — the live labels could not be read.

### Outcomes

- `complete` — every dimension reversed; `200`.
- `already_undone` — the recorded pre-state is already in place; `200`, with no duplicate GitHub writes and no duplicate audit receipt.
- `partial` — some of the inverse landed before a write failed; `409` with the per-step results. GitHub and Postgres are not in one transaction, so a partial undo is reported, never claimed as complete, and no atomic rollback is attempted. A retry recomputes from the live state: it converges or drifts to a refusal, never compounds.
- `failed` — nothing landed; `500`.

### Concurrency and audit

The undo runs under the issue's mutation guard, the same coordination every other writer of the issue takes, so it serializes against concurrent grooming, claims and status moves. It claims the application key for the duration of the write. Every settled undo writes an `AuditLog` row with action `groomer_undo`, naming the application key, the operator actor, and the outcome with per-step detail; that row is the durable receipt of the undo. A failed or partial attempt writes a row too, but only a settled outcome (`complete` or `already_undone`) counts as the receipt.

## Undo from the operator UI (dispatch#1739)

The `/groomer` page exposes the undo of a landed application from the run's detail view:

1. Expand a run in **Recent Grooming Runs** (rows with an operator view expand; the row carries the chevron).
2. In **Idempotent application**, click **Undo…**. The page calls the preview endpoint first; that call writes nothing.
3. When the preview reports the application undoable, a confirmation panel lists the exact per-field inverse diff: for labels, the labels the undo removes and restores; for the lane and each reason column, the value the undo restores. Each field shows its state (`at-source`, `at-target`, or `drift`).
4. **Confirm undo** calls the execution endpoint; **Cancel** closes the panel without any write.

When the preview refuses, the panel shows the refusal message and reason — one of the preview's own documented reasons (`unknown_application`, `not_undoable`, `unsupported_mutation_class`, `in_progress`, `stale`, `already_undone`, `unavailable`) — and, when the server computed them, the dimension list the refusal carried, so a `stale` refusal shows which field drifted. A refusal never shows a confirmation diff. After execution, the result panel reports the outcome (`complete`, `already_undone`, `partial`, `failed`, or a refusal) with the per-step results, so a partial undo is visible as partial and never reads as complete.

The control appears only when the run's application view carries an application key **and** the run itself landed a reversible mutation. It is hidden for: an observe-mode or dry-run run; any run whose apply outcome is not `applied`, `partial` or `noop` (`stale`, `unverifiable`, `failed`, `busy`, `replayed`, or no recorded outcome); any run whose recorded steps show a landed decomposition or closure (`view.application.structuralLanding`); and any run whose latest application row already carries the `undone` status (`view.application.applicationStatus`) — the status a settled undo leaves behind. The apply outcome records what the run's own attempt did, so it still reads `applied` after a later undo; the application's current status is the signal that nothing is left to reverse. The two non-reversible cases say so in the panel instead of showing a dead control. Those checks are a display gate over the same recorded steps the undo service reads; the preview endpoint still decides the final undoability (drift, claims, snapshot state, already-undone), and the control does not second-guess it. The control uses the operator's own session (`authedFetch`), so it works under OIDC, basic and auth-disabled modes; a worker-tier credential that can reach the API receives the documented `403`.

The gate is evaluated from the list payload: `GET /api/groomer/runs` returns every scalar of the run row (including `appliedMutations`, the recorded steps behind `structuralLanding`) plus its latest application row with `createdAt` and `status`, and strips the raw JSON fields after folding them into the view. Narrowing that query with a top-level `select` would silently make `structuralLanding` always false and offer an undo of a landed close or decomposition; the server would still refuse it with `unsupported_mutation_class`, and a test in `src/lib/groomer/history.test.ts` holds the query shape in place.

### What the mutation guard does not cover

The undo serializes against the writers Dispatch coordinates — claims, leases, status moves and other groomer runs — through the issue's mutation guard. Writes that happen on the GitHub side are outside that guard: a person editing the labels directly on github.com, or any external tool, holds no guard row and cannot be serialized against. Execution narrows the window — it reads the live labels under the guard's lock, refuses on drift, revalidates every touched local column behind a row lock, and re-reads the labels after a failed write region to confirm what landed — but a GitHub-side write that lands between the final read and the undo's own write is still a race the guard cannot see. An undo is a best-effort inverse against a live issue, not a transaction across GitHub and Dispatch.

### Re-grooming after an undo

An undo does not rewrite the grooming freshness record; what happens next follows from the existing freshness and application contracts:

- A **label** undo moves the issue's labels back to the pre-groom set, which no longer matches the `groomedIssueFingerprint` the groom recorded from its post-state. The next sync sees the difference and marks the result stale (`issue_changed`, see [Grooming Freshness](#grooming-freshness)). A stale issue skips the 24h cooldown and the blocked/not-ready parking, but is not re-groomed within 30 minutes of the last groom, so the next grooming pass re-evaluates the issue.
- A **lane or reason** undo restores a local Dispatch column. The fingerprint covers title, body, state and labels, not these columns, so the recorded baseline stays as it was and the undo itself does not stale the result. The reverted state can still re-enter selection through the ordinary triggers (a restored empty lane is a classification gap, for example), and an operator can force a targeted re-groom of the issue at any time.
- A re-groom never **replays** an undone application into the undone state. A settled undo sets the application row's status to `undone` and marks the reversed steps as no longer landed, so a later run that carries the same application key writes the mutation again instead of taking the replay path: if the same mutation lands again it lands as a fresh application. Sync never applies grooming mutations, so normal sync cannot reintroduce the undone state on its own.

## History and Audit

Every hosted grooming run is recorded in a dedicated `GroomingRun` table. Operators can inspect recent runs at `/groomer` (also reachable via `/automation/groomer`, which redirects there), including dry-run plans, write-mode applied mutations, context warnings, the LLM output summary, labels before/after, lane before/after, and the failure stage when a run fails.

Each run's row also carries an operator view (#1067) that answers the debugging questions without reading Postgres JSON by hand:

- **Evidence and provenance** — the exact default-branch head SHA the run analyzed (or an explicit "unpinned" marker when none could be captured), the evidence digest and issue fingerprint the plan is bound to, counts of repository paths read at the pinned revision versus merely surfaced, and related GitHub issue/PR/commit refs. Each evidence source is also listed with its identity and attribution: repository sources show the path and whether it was read at the pinned SHA or merely surfaced, and related-work sources show their stable key, live state, URL, and whether they were read directly or via a (possibly lagging) search-index hit. Comment provenance distinguishes human (authoritative) from automation comments, which are visibly marked non-authoritative.
- **Pipeline and freshness** — the run's status and stage (evidence collection, plan validation, precondition validation, mutation application are all distinguishable via the `stage` progression), plus the apply-time precondition result: each check (issue, comments, head) with pass/changed/unverifiable status and what changed, so a stale-aborted run shows exactly why it was refused.
- **Idempotent application** — the `applicationKey` and `applyOutcome`, with a replay visibly marked and described as "nothing was written", distinct from a fresh application, along with how many applications were recorded for the key, the latest application timestamp and that row's current status (`undone` once an undo has settled; populated on both the list and detail views). The detail view also carries the undo control for the landed mutation (see [Undo from the operator UI](#undo-from-the-operator-ui-dispatch1739)).
- **High-impact decisions** — the close recommendation's reason, rationale and cited evidence refs; a ready promotion with its admission (implementation or escalation) and the evidence refs that authorized it; and a decomposition with its reason, cited evidence refs and links to the child issues created or reused. Each decision also carries the plan verdict's confidence (`high`/`medium`/`low`, or `unknown` when a legacy run's output predates the verdict contract), since the close, promotion and decomposition policies are confidence-gated.
- **Inference usage** (#1790) — per-stage logical calls, transport attempts, reported token sums (with the count of calls that reported none, so missing usage never reads as zero), elapsed time, outcome counts and the schema-downgrade count, plus the run's effective stage bindings. Rows that predate the contract project `null` and stay readable.

The primary operator view never carries comment bodies, proposed bodies, raw model output or file contents. Those raw debugging fields — including the full `validatedOutput` plan (proposed bodies, comment drafts, briefs), the `mutationPlan` and the applied mutations — remain available on the detail API (`GET /api/groomer/runs/[id]`), which returns the full row; the list API strips them and attaches the operator view, so the verdict cell renders from the view's plan summary alone.

`AgentRun` and `AuditLog` rows are still written for compatibility with existing activity and audit views. `GroomingRun` is the detailed drilldown for hosted grooming and is the source of truth for `/groomer` (also reachable via `/automation/groomer`, which redirects there).

Two history API endpoints back the UI and integrations:

- `GET /api/groomer/runs` lists recent runs with filters for repo, issue number, status, dry-run/write mode, and model.
- `GET /api/groomer/runs/[id]` returns one run with its full plan, applied result, context summary, and error details.

## Grooming Freshness

A grooming result is only valid for the evidence it was checked against. After every applied (non-dry-run) groom, Dispatch records that evidence on the issue, and later syncs mark the result stale when the evidence changes. The groomer then picks the issue up again, even when it is fully classified `status/ready`, `status/backlog` or a parked `status/blocked`.

What is recorded (the `groomed*` columns on `Issue`):

- the default-branch head SHA and branch the run was pinned to;
- a fingerprint of the issue as the groom left it: title, body, state and labels, excluding `agent/*` claim labels. It is computed from what the groomer itself wrote, so its own label/title/body/close writes never read back as an external change;
- the comment count and the start of the run's evidence window;
- the evidence digest from the evidence snapshot, and the `GroomingRun` that produced the result;
- the repository paths the result relied on, plus an evidence scope: `paths` (a bounded path set), `global` (a code search found nothing, the result cites a path that was only surfaced by search or findings and never read, or the run consulted the repository without reading a path), or `none` (the run used no repository evidence). Only paths fetched at the pinned SHA (`via: "read"`) can bound a result. When the plan cites repository evidence, the cited read paths are what it relied on; when it cites none, every read path counts;
- the `depends on #N` keys in the body (parsed by the same code as dependency gating) and which of them were open;
- the related issues and PRs the plan cites, with the state it saw (or, when it cites none, those the run read directly).

What makes a result stale (`groomingStaleAt`, `groomingStaleReasons`, `groomingStaleDetail`):

| Reason | Trigger |
| --- | --- |
| `issue_changed` | Title, body, state or a non-`agent/*` label differs from what the groom left. |
| `human_comment` | A comment by a non-automation author after the run started. Automation authors (the same list the groomer uses to tag comments) never stale a result, including the groomer's own comment. |
| `dependency_changed` | A declared blocker closed or reopened. |
| `related_work_changed` | A related issue or PR the run read changed state (e.g. a PR merged). |
| `evidence_path_changed` | A default-branch commit touched a path the result relied on (exact file, or a file under an evidenced directory). |
| `global_evidence_commit` | Any new default-branch commit, when the result relied on `global` evidence. |
| `compare_unreliable` | The commit comparison cannot be trusted: the base SHA is gone, the histories diverged, or GitHub truncated the changed-file list. |
| `evidence_incomplete` | (#1459) A parked explained block with no recorded dependency anchor was revisited after the reconsideration window (see below). |

A commit that only touches unrelated paths does not stale a `paths` result; the issue's `groomingVerifiedSha` advances to the new head instead, so each later check compares a small range. A transient compare failure leaves the result fresh but unverified (`groomingVerifiedSha` behind the head) and is retried on the next sync. A run whose head SHA could not be pinned stays unverified rather than stale, so a repository whose head cannot be resolved does not re-groom in a loop.

How it runs:

- The scheduled and manual issue syncs run a freshness pass after syncing. It never calls the model. Database checks (issue fingerprint, dependencies, tracked related issues) cost nothing extra; GitHub reads are capped per pass: one head lookup per repository branch, at most 10 commit comparisons (shared by every issue verified at the same SHA), 10 comment reads (only when the comment count grew) and 10 related-work reads. Anything the budget does not reach is checked on a later pass. Issues a worker owns (`status/in-progress`, `status/in-review`) are not evaluated.
- `POST /api/issues/webhook` also accepts `issue_comment` `created` events and stales a result immediately for a new human comment. Without webhooks, the sync pass catches it.
- Writes are guarded on the recorded `GroomingRun` id and on the result still being fresh, so repeated passes are idempotent and a pass racing a new groom cannot stale the newer result. Each invalidation writes a `grooming_stale` `AuditLog` row.
- The selector offers stale issues ahead of routine backlog re-grooming but behind anything missing classification. A missing `agent/*` claim is not a classification gap ([see below](#an-unclaimed-issue-is-not-a-grooming-trigger), #1771). A stale issue skips the 24h cooldown and the blocked/not-ready parking (the evidence that parked it changed), but is not re-groomed within 30 minutes of its last groom. The re-groom's `GroomingRun` records `candidateSource: "stale"` and the `staleReasons` that triggered it.
- Targeted runs (`issueNumber`) still force a re-evaluation regardless of freshness.
- A run skipped because the issue is `status/in-progress` or `status/in-review` records no baseline and leaves any earlier one as it was.

Freshness unknown: issues groomed before this existed, or through `POST /api/issues/groom` (which carries no evidence and resets any recorded baseline), have no fingerprint. The hosted groomer backfills them at the lowest priority, only when nothing else wants grooming and outside the usual 24h cooldown; deliberately blocked issues are not backfilled. External groomers polling `next-task?mode=groom` are not offered backfill work. [Worker admission](#worker-admission) decides how unknown and unverified results are treated.

### An unclaimed issue is not a grooming trigger

A missing `agent/*` label is not a reason to groom (#1771). A claim is not triage: plan validation rejects `agent/*` in `labelsToAdd` and in `labelsToRemove`, and the freshness fingerprint excludes claim labels. So no groom can repair a missing claim, and an issue that only lacks a claim would come back for a model call on every cooldown, forever. A worker claim or an operator assignment is the only writer of an `agent/*` label, and neither is grooming.

Dispatch grooms such an issue only while it cannot prove that the issue's own grooming result is current. It reads the freshness baseline and the `GroomingRun` behind it, and applies the same rule as [worker admission](#worker-admission) — plus one condition admission itself does not check: the issue's stored lane must resolve (aliases included) to a configured, claimable lane, because admission only validates the lane for an escalation-only plan and a retired or non-claimable lane makes the row unroutable. It grooms the issue when any of these is true:

- the issue has no baseline, or the freshness pass marked the result stale;
- the cached issue no longer matches the baseline fingerprint, so an edit the freshness pass has not recorded yet still costs a groom;
- a baseline that rests on repository evidence is not pinned to a verified SHA;
- the run behind the baseline is missing, or was a dry run, or did not reach `stage: "applied"` with `status: "completed"`;
- the plan has no readiness decision, is not `ready`, or is bound to another evidence digest;
- the plan admitted the issue for escalation only, and the issue is not on the escalation lane;
- the stored lane is retired, unconfigured, or non-claimable (also through an alias to the backlog lane) — re-grooming is the only writer that can move the issue back onto a lane a worker can claim.

An admission decision that never gated the issue (`not_gated`) is not proof either; only a gated decision that admits counts.

The configured admission mode is not evidence here. `off` and `audit` withhold nothing, so neither can make a result current, and an unclaimed issue is exempted the same way in every mode. The exemption also does not depend on `admissionRegroom`: the selector reads the baseline columns always, and reads the `GroomingRun` rows in one batched primary-key lookup only when a candidate needs them. When the currentness cannot be proved, the issue keeps its old place in the queue, and a claim-only gap never names the pick: `selectionReason` reports the strongest trigger by precedence (triage gap, staleness, withheld admission) before a bare missing claim, so a run record says what the groomer can actually repair.

### Blocked verdict reconsideration (#1459)

An issue parked with an explained block (`blockedReason`, `status/blocked`) can stay parked after its named prerequisites close: a legacy park has no freshness baseline the freshness pass can evaluate, and a baselined park whose dependency evidence is incomplete (nothing saved for the body or the verdict) is skipped by the freshness pass's dependency check. A bounded reconciliation pass — read-only over the cache, run after each sync next to the freshness pass — revisits such parked blocks. Only groomer-owned parks are considered, and a park is a card on the blocked column that still carries its block reason: a park carrying the groomer's own verdict marker (`nextGroomingAction` is `mark_blocked`), or a legacy park that carries no marker because the verdict that wrote it omitted the action — there the last verdict must be the hosted groomer's (`groomedBy` is `hosted-groomer`), the row must have been actually judged (`groomedAt` is set), the card must still sit on the blocked column, and the row must carry no operator evidence. Operator evidence is a deliberate human hold the pass never revisits, and the status route is its only source: it is the only writer of an operator's block reason, and it stamps the row with the actor that decided (`groomedBy`), so a hold written now is excluded by that stamp alone — atomically with the hold, which no audit row can promise, since the audit write is best-effort and happens after the commit. Two history filters cover the holds written before that stamp existed: a `status_changed` lifecycle event from the status route, and a successful `set_status` audit row; both are checked because the event is only written when the status label actually moves, so a re-block of an already-blocked issue leaves only the audit row, and a failed write proves nothing. A board move and a manual groom are not holds here: neither writes a block reason, and the card's column is what they change — a card a human moved off the blocked column is not a park at all — while manual `POST /api/issues/groom` parks (which write a prose marker) stay outside the pass's reach by construction, and a park the pass cannot see remains reachable through a targeted re-groom or the operator's recovery audit. Reconsideration emits one stale reason, `evidence_incomplete`: a park with no typed dependency anchor is revisited on a bounded 24h window. An anchorless park is revisited even when a candidate dependency is still open: with no anchor the pass cannot tell which dependency the verdict relied on, so an open prerequisite is not proof that the park still holds, and the window-bounded re-groom re-reads the dependency state and re-decides (it never unblocks the issue on its own — the stale mark only schedules the re-groom — and the observed open set rides along in the audit detail). The cost stays bounded: at most one re-groom per anchorless park per window.

The anchor — the persisted dependency set: the issue body's `depends on #N` refs unioned with the verdict's typed, evidence-grounded dependencies (the plan brief's `open`/`unknown` dependencies backed by a cited GitHub issue) — decides ownership. A park WITH an anchor is the freshness pass's territory: it compares the recorded open blockers against the current open set and marks `dependency_changed` only when they really change. The anchor, not the recorded open-blocker set, decides that ownership: a dependency that was unknown or already closed at verdict time leaves the open-blocker set empty while the anchor stands, and such a row is not revisited on the window either — nothing about its dependencies changed, so re-grooming it would only churn the model. After a reconsideration the park usually carries an anchor (the body's refs are persisted with the new baseline), so it moves to the freshness pass's regime: from then on it is re-groomed when its evidence changes — an issue edit, a new human comment, a changed dependency set, changed related work — instead of on a window.

A park whose typed dependency Dispatch cannot observe (an untracked or disabled repository) therefore gets no automatic reconsideration at all: its closure is invisible to the cache, and it stays reachable through a targeted re-groom or the operator's recovery audit. The pass itself never auto-promotes to ready and never closes: the stale mark is the selector's reconsideration path, and the fresh groom it schedules is what re-decides the issue's status. Operator admission overrides, worker-owned statuses, retry backoff and the write race guards are preserved.

The scan is capped per repository, so the cap rotates: every row the scan reaches is stamped with the time it was last considered (`Issue.blockedReconciliationAt`, audit-only — no freshness, admission or block predicate reads it) and the scan orders least-recently-considered first (`NULLS FIRST`, so never-considered and never-groomed legacy rows lead). A row the scan cannot act on — one it skips in memory (worker-owned status, renovate issue), one it defers (its reconsideration window has not elapsed), or one whose mark lost the race — would otherwise hold the capped slice on every pass and starve every later parked issue out of reconsideration. Rows the scan never reached (cut off by the cap) stay unstamped and lead the next pass.

## Worker Admission

Worker admission (#1065) decides whether a `status/ready` issue may be handed to an autonomous implementation worker, from persisted state only: no model call, no GitHub call, and nothing is written by `next-task` or `/queue`. It is opt-in via `DISPATCH_QUEUE_ADMISSION_MODE`:

| Mode | Behaviour |
| --- | --- |
| `off` (default) | Queue behaviour is exactly what it was: same query, same items, no `admission` field. Unset or unrecognised values mean `off` (an unrecognised value is logged once), so a typo can never starve the fleet. |
| `audit` | Nothing is filtered. Every issue item in `/queue` and `get_queue` carries an `admission` decision, board cards show "Would be withheld from workers (audit): ...", and `next-task` logs a `[queue-admission] audit:` warning when it hands out an item enforce mode would withhold. |
| `enforce` | Withheld issues are removed from implementation pickup. `next-task` never returns an `implement` task for them and goes idle with `No work available (N ready issues withheld by grooming admission)` when nothing else is left. `GET /api/agents/{name}/queue?includeWithheld=true` (MCP `get_queue` `includeWithheld`) appends them with `claimable: false` for diagnostics; board cards show "Withheld from workers: ...". |

Roll out with `audit` first, check which ready issues would be withheld and why, then switch to `enforce`.

### Admission rule

Only `status/ready` issues are gated. A worker's `status/in-progress` work is never withheld (the freshness pass does not track worker-owned statuses, so gating them would only strand claimed work). A ready issue is admitted only when all of these hold:

1. No open `depends on #N` blocker (#1038). The dependency gate still runs first and stays authoritative; admission never re-admits a blocked issue.
2. The issue has a freshness baseline (not unknown) that is not marked stale.
3. The cached issue still matches the baseline's fingerprint, so an edit the freshness pass has not recorded yet still withholds it. The groomer does not write its own title/body changes into Dispatch's cache, so right after a groom that rewrote them the issue reads as `grooming_issue_changed` until the next sync.
4. A baseline whose evidence scope depends on the repository (`paths`, `global`) was pinned to a verified SHA (`groomingVerifiedSha`). Ongoing head verification is the freshness pass's job: it marks the result stale on a relevant commit.
5. Either the baseline is a current operator override (below), or the grooming run it points at (`groomedRunId`) was fully applied (`stage: "applied"`, `status: "completed"`, not a dry run; `partial` is withheld until the retry lands) and its plan's readiness (#1062) is `ready`, bound to the same evidence digest the baseline records, with an `escalation` admission sitting on the escalation lane.

Readiness is read only from the run the baseline points at. Skipped (in-flight), stale, unverifiable, failed and dry runs never write a baseline, so their stored readiness is never consulted.

The decision on a queue item:

```json
"admission": {
  "mode": "enforce",
  "admitted": false,
  "basis": "grooming",
  "reasons": [{ "code": "grooming_stale", "message": "Grooming decision is stale (human_comment); awaiting re-grooming" }],
  "summary": "Grooming decision is stale (human_comment); awaiting re-grooming",
  "groomedRunId": "clx..."
}
```

`basis` is `grooming`, `override`, or `not_gated` (not a ready issue). Reason codes: `dependency_blocked`, `grooming_unknown`, `grooming_stale`, `grooming_issue_changed`, `grooming_unverified`, `grooming_run_missing`, `grooming_not_applied`, `grooming_partial`, `grooming_readiness_missing`, `grooming_not_ready`, `grooming_evidence_mismatch`, `escalation_lane_mismatch`.

Admission gates what the queue hands out (`next-task`, `/queue`, `get_queue`); it does not gate the claim APIs for an issue a caller names explicitly, the same as the dependency gate.

PR-fix queue items are never subject to admission, and linked-PR follow-up routing in `next-task` scans the queue before admission, so a withheld issue's PR can still be followed up.

Cost: the queue loads a few extra `Issue` columns and does one primary-key `GroomingRun` lookup for the ready issues' baselines, only when admission is on.

### Withheld work stays groomable

Re-grooming is the only way withheld work gets admitted, so with admission on the hosted groomer keeps it eligible: stale results take the existing stale path; a ready issue with no baseline is backfilled ahead of routine backlog re-grooming instead of last; and a fresh result the gate withholds (partial, unpinned, not ready, missing readiness, lane mismatch) is re-selected after the normal 24h cooldown with `candidateSource: "admission_withheld"`. That reason wins over the missing-claim score, so an unclaimed withheld issue is recorded the same way as a claimed one (#1771). External groomers are not offered this work, for the same reason as backfill.

### Operator override

A bare `status/ready` label is never an override. An operator records one explicitly:

- `POST /api/issues/{issueId}/admission-override` with an optional body `{ "reason": "...", "headSha": "<40-hex>" }`. The issue must be open and already `status/ready` in Dispatch's cache. Without `headSha`, the live default-branch head is resolved from GitHub.
- `DELETE /api/issues/{issueId}/admission-override` clears it; if it was still the baseline, freshness returns to unknown.

The override records the actor, time, reason and head SHA on the issue (`admissionOverride*` columns) and an `admission_override` `AuditLog` row. It is written as the freshness baseline itself, with `groomedRunId` set to the override id and evidence scope `global` (the override vouches for the whole repository at that SHA), so it goes stale under exactly the checks a grooming result does: an issue edit, a new human comment, a dependency change, or any default-branch commit. A later applied groom replaces the baseline and supersedes the override. It never bypasses a `depends on #N` blocker. It also sets `groomedAt`, so the periodic groomer does not replace it on its next tick. Only operator auth can record or clear an override: an OIDC session, basic auth, or `DISPATCH_AUTH_MODE=disabled`. Agent bearer tokens (`DISPATCH_AGENT_TOKEN`, which every worker holds) get `403` on both `POST` and `DELETE`, so a worker cannot override the gate that exists to stop it. In legacy auth mode (no `DISPATCH_AUTH_MODE`) only bearer auth exists, so overrides are unavailable there. The actor is the authenticated operator, and the audit row records it with the auth type.

## Repository Context

When `DISPATCH_GROOMER_REPO_CONTEXT_ENABLED=true`, the groomer gathers bounded repository context through GitHub REST APIs only — it does not clone repositories, execute shell commands, or run GitHub Actions. The number of searches, number of files, bytes per file, and total prompt context are all capped by configuration.

Repository context is best-effort: fetch warnings are recorded on the `GroomingRun` record and the groomer proceeds with issue-only context when the targeted GitHub issue can still be loaded from Dispatch's cache.

## Scheduling

Dispatch exposes a one-run endpoint (`POST /api/groomer/run`), driven by the in-process scheduler in `src/lib/scheduler.ts` on the `DISPATCH_GROOMER_INTERVAL_MS` interval (default 10 minutes). The endpoint remains callable directly — by an external scheduler, or by hand with `DISPATCH_AGENT_TOKEN` or `DISPATCH_GROOMER_TOKEN` — and processes at most one issue per run either way.
