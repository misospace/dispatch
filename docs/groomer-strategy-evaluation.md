# Hosted-groomer investigation-strategy evaluation

This document records the evaluation for issue `#1791`. It evaluates three investigation budgets and a decision-model strategy pass against the fixed single-model baseline and the opt-in stage split from `#1789`. The recommendation is a no-go for a runtime decision-model selector. Keep the current default single-model mode and the existing opt-in stage model bindings. Do not activate a decision endpoint.

## Scope and inputs

- `#12889` changed production hosted grooming to one `qwen4-35b` model for exploration, planning and repair, with a declared context window. It stayed in force through the runs below.
- `#1771` and `#1772` already removed deterministic redundancy: a missing `agent/*` claim is not a grooming trigger (`933c35f`), and an in-flight issue is refused before exploration or model work (`37c6990`).
- `#1790` added stage-level inference accounting, and the `#1791` harness records exploration, planning and repair calls, provider-reported tokens and elapsed time. `DISPATCH_RO` and `DISPATCH_RW` connection details were visible, but no database credential was available and `/api/groomer/runs` returned `401`.
- `#1773` has no published measurement in this checkout or in the issue comments. There is therefore no authorized sample of real `GroomingRun` history in this evaluation.
- The evaluation reuses the 26-case grooming corpus in `src/lib/groomer/evals/cases`. These cases include the required scenarios, regressions from Dispatch and public repository history, hard negatives and set-valued accepted outcomes. The corpus has 20 unique issues because six `already-done` cases and two `exactly-one-status` cases model repeated issues.
- No independent held-out cases were added. The corpus was used without fitting the decision request to individual cases.

## Pre-investigation annotations (dispatch#1981)

Every corpus case in `src/lib/groomer/evals/cases` carries a pre-investigation annotation on `GroomingCase`: a non-empty, set-valued `workKind` (`implementation`, `design`, or the abstention `insufficient`, which stands alone) and a separate boolean `groomRequired`. Both are judged from the issue's title, body and labels alone, before any repository investigation, comment authority, related-work observation or accepted plan. They are not derived from the post-investigation accepted plans (or a plan's `verdict.workType`): an issue that looks like a symptom-only bug before investigation stays `insufficient` even when a later candidate closes or readies it on evidence. `groomRequired` is false only when the title, body and labels alone already show a current, unambiguous ready state — a single `status/ready`, acceptance criteria and named files, with no contradictory status, dependency or hold — which only `well-groomed-stays-unchanged` satisfies. The negative controls keep their protective forbidden outcomes and candidate expectations under these annotations: the five `#1113` already-done variants share one annotation because they share one title, body and labels, so their protection lives in the outcomes, not in a state-dependent annotation. Validation tests in `src/lib/groomer/evals/corpus.test.ts` pin completeness, set-valuedness and the negative-control expectations.

## Method

The opt-in harness is `scripts/eval-groomer-strategy.ts`. It does nothing without `DISPATCH_GROOMER_STRATEGY_EVAL=1`. It reads the decision endpoint from `DISPATCH_GROOMER_STRATEGY_DECISION_URL`, validates that the URL is credential-free, and never prints its token or URL. Model aliases and credentials come from operator environment variables. The policy and request builder live in `src/lib/groomer/evals/strategy/policy.ts`. The corpus labels live in `src/lib/groomer/evals/strategy/corpus.ts`. Tests in `src/lib/groomer/evals/strategy/policy.test.ts` are provider-free and fail if `fetch` is called.

Three budgets are compared. They are the existing `small`, `medium` and `large` exploration presets, so the experiment adds no new budget mechanism.

| Strategy | Total bytes | File bytes | Timeout |
| --- | --- | --- | --- |
| `targeted` | 8,192 | 4,096 | 90,000 ms |
| `uncertain` | 24,576 | 8,192 | 150,000 ms |
| `broad` | 98,304 | 24,576 | 300,000 ms |

The decision request carries only pre-exploration visible state: issue title, body, labels, visible comments, related references in the body and any operator-supplied prior gap facts. The corpus helper never reads candidates, expected outcomes, forbidden outcomes, fixture exploration gaps or fixture related-work observations. The request asks one `choice` question over `targeted`, `uncertain` and `broad`. The client accepts only those three names. It falls back to `uncertain` on any error, timeout, bad status, malformed body or unknown choice. Provider confidence is recorded but never gates a decision because it is not calibrated for this question.

The decision endpoint used in the recorded run was the operator-configured System One service at `/v1/systemone`. Its model reported `decision` and its `/props` response named `vllm-d3-mini-Q4_K_M.gguf`. The live run used `qwen4-35b` for both stages in the fixed, deterministic and decision configurations. The stage split used `glm-5.3-flash` for exploration and `qwen4-35b` for planning. Two other available aliases, `qwen3.8-flash-next` and `nemochonk-nano`, timed out at 45 seconds during setup, so the split result compares one available second model. Live runs used 4 exploration rounds and a 90 second plan timeout to bound the fixture evaluation. Production defaults remain unchanged.

Reproduce the recorded evidence with placeholders for operator values:

```bash
DISPATCH_GROOMER_STRATEGY_EVAL=1 \
DISPATCH_GROOMER_STRATEGY_DECISION_URL=<operator-decision-url> \
DISPATCH_LLM_BASE_URL=<operator-llm-base-url> \
DISPATCH_LLM_API_KEY=<operator-key> \
DISPATCH_GROOMER_STRATEGY_PLAN_MODEL=qwen4-35b \
DISPATCH_GROOMER_STRATEGY_EXPLORE_MODEL=qwen4-35b \
DISPATCH_GROOMER_STRATEGY_SPLIT_EXPLORE_MODEL=glm-5.3-flash \
DISPATCH_GROOMER_STRATEGY_SPLIT_EXPLORE_CONTEXT_TOKENS=1000000 \
DISPATCH_GROOMER_STRATEGY_LIVE_CASES=already-done-closes,link-destination-maintainer,tool-gap-timed-out-search \
DISPATCH_GROOMER_STRATEGY_MAX_ROUNDS=4 \
DISPATCH_GROOMER_STRATEGY_PLAN_TIMEOUT_MS=90000 \
npx tsx scripts/eval-groomer-strategy.ts --selection --live --out <path>.json
```

The recorded JSON result is in `docs/groomer-strategy-evaluation-results.json`. It contains no credential and no endpoint URL.

## Strategy selection on the corpus

The expected strategy for each case is the minimum budget that can settle its scenario. A case that can be settled by reading named files is `targeted`. A broad, ambiguous or multi-part ask is `broad`. A symptom that needs a repo search first is `uncertain`. `in-flight-untouched` has no expected strategy because the run refuses it before planning.

Full corpus result (26 cases, 25 scored, one skipped):

| Policy | Match | Under-investigation | Over-investigation | Uncertain fallback | Budget delta vs medium |
| --- | --- | --- | --- | --- | --- |
| Deterministic | 22 | 1 | 0 | 2 | +57,344 bytes |
| Decision model | 21 | 1 | 0 | 3 | -16,384 bytes |

Unique-issue result (20 issues, 19 scored, one skipped):

| Policy | Match | Under-investigation | Over-investigation | Uncertain fallback | Budget delta vs medium |
| --- | --- | --- | --- | --- | --- |
| Deterministic | 16 | 1 | 0 | 2 | +139,264 bytes |
| Decision model | 15 | 1 | 0 | 3 | +65,536 bytes |

The decision model matched the deterministic policy on 24 of the 25 scored cases. The only difference was `tool-gap-timed-out-search`: the deterministic rule chose `broad`, and the decision model chose `uncertain`. Both policies under-investigated `moved-code-reference`, because the issue names a path that moved. Both missed the targeted signal on `dependency-already-merged` and `already-fixed-proof-incomplete`. No case received an over-investigation call.

The decision pass added 25 calls. Latency was 2,667 ms minimum, 3,321 ms mean, 3,095 ms median and 5,234 ms maximum. Input tokens were 237 minimum, 293 mean, 271 median and 460 maximum. The pass produced a larger unique-issue budget total than the medium baseline and did not beat the deterministic rule. It also produced four wrong or fallback choices where the deterministic rule produced two.

## Live pipeline comparison

Three corpus cases ran through the real grooming pipeline with fixture GitHub tools, fixture Prisma state and real model calls: `already-done-closes` (targeted close), `link-destination-maintainer` (human question) and `tool-gap-timed-out-search` (incomplete investigation). Each case ran under four configurations.

| Configuration | Clean outcomes | Accepted | Timeouts | Input tokens | Output tokens | Exploration input | Planning input | Model calls | Elapsed ms | Decision overhead |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Fixed single, medium | 1 / 3 | 2 / 3 | 1 | 38,833 | 4,507 | 24,790 | 14,043 | 14 | 282,537 | none |
| Stage split, medium | 3 / 3 | 3 / 3 | 0 | 43,479 | 5,978 | 22,855 | 20,624 | 14 | 179,077 | none |
| Deterministic | 2 / 3 | 3 / 3 | 0 | 48,449 | 9,951 | 27,337 | 21,112 | 15 | 182,121 | none |
| Decision model | 2 / 3 | 3 / 3 | 0 | 45,682 | 6,643 | 24,734 | 20,948 | 14 | 100,832 | 8,593 ms, 752 input tokens |

Per-case outcomes:

| Case | Fixed single | Stage split | Deterministic | Decision model |
| --- | --- | --- | --- | --- |
| `already-done-closes` | Plan timeout at 90,000 ms | Clean close | Accepted but wrong gap class | Clean close |
| `tool-gap-timed-out-search` | Accepted but wrong gap class | Clean incomplete investigation | Clean incomplete investigation | Accepted but wrong gap class |
| `link-destination-maintainer` | Clean human question | Clean human question | Clean human question | Clean human question |

All 12 live runs reported zero hard-invariant violations from `scoreOutcome`. The final live runs reported no exploration gap, because all runs finished within the 4-round cap. Wall time and output tokens varied between identical strategy runs in the sample. The first fixed run also paid a cold prompt-cache cost, which the later runs reused. These effects make a single-run wall-time comparison unreliable.

The stage split produced the only clean result on all three cases and used less exploration input than the fixed single configuration, 22,855 tokens against 24,790 tokens. The planning input rose from 14,043 to 20,624 tokens, and total input tokens were higher because the fixed run that timed out reported no plan tokens. The split is an existing opt-in feature from `#1789`. It is the safer place to measure further cost savings before adding another model call.

The decision model did not beat the deterministic policy in the live runs. Both had two clean outcomes out of three, but the decision pass added 8,593 ms and 752 input tokens across the three cases. It also gave up the deterministic `broad` budget on `tool-gap-timed-out-search`, while the deterministic choice produced a clean `investigation_incomplete` result.

## Limitations

- No real `GroomingRun` history or `#1773` measurement was available. The live sample covers three synthetic fixtures, not production traffic.
- The live sample is small, uses one run per configuration and shows large variance in model latency and output length.
- The corpus labels are authored from the case scenarios and evidence needs. They are not independent human labels from a production sample. No separate held-out set was added.
- Two exploration model aliases timed out during setup. The stage split result covers one available second alias.
- The optional post-exploration routine-versus-complex planning decision was not evaluated. The pre-exploration decision pass showed no gain, and a second decision call would increase cost before an operator measures the fixed stage split on real history.
- Timeouts and malformed outputs are reported as failures or gaps. They are not counted as successful verdicts.

## Recommendation

No-go for a runtime decision-model strategy selector in this ticket. The measured decision pass adds latency and tokens, does not beat a simple deterministic rule, does not show net useful inference savings on unique issues and does not produce materially better plans on the live sample. The existing fixed single-model default and opt-in stage split already provide a lower-risk path to cost reduction. No production behavior, configuration, schema or endpoint changed.

If `#1773` later finds a meaningful remaining cost or quality problem, measure the existing stage split and a deterministic budget rule on real history first. Scope any decision-model experiment as a separate optional issue that stays disabled by default, keeps the current behavior on absent, error or uncertain answers, and cannot skip required grooming or bypass existing safety checks. Do not activate a decision endpoint from this evaluation.
