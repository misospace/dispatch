import {
  buildGroomerToolDefinitions,
  defaultGroomerToolDeps,
  executeGroomerTool,
  type GroomerToolDeps,
} from "./tools";
import type { RelatedWorkObservation } from "./evidence-snapshot";
import type { PinnedRead } from "./close-grounding";
import type { InvestigationGapFacts } from "./investigation-gap";
import { sanitizeModelJson, sanitizeModelText } from "./sanitize";
import { litellmSessionHeaders } from "./session-affinity";
import {
  extractInferenceUsage,
  extractReportedModel,
  reportInferenceCall,
  type GroomerInferenceCall,
  type GroomerInferenceOutcome,
  type GroomerInferenceTokens,
} from "./inference-ledger";
import { stageWindowOverflowBytes, type StageWindow } from "./stage-window";

export interface ExploreOptions {
  baseUrl: string;
  apiKey: string;
  model: string;
  repoFullName: string;
  /** The same issue context the final grooming call receives. */
  prompt: string;
  timeoutMs: number;
  /** Model round-trips the loop may make. One round can carry several tool
   *  calls, so this is not a cap on calls — see maxToolCalls' doc comment. */
  maxRounds: number;
  maxTotalBytes: number;
  maxSearchResults: number;
  maxFileBytes: number;
  maxDirEntries: number;
  /** The snapshot SHA all file/directory reads in this exploration are pinned
   *  to; forwarded to the tool layer. */
  pinnedRef?: string;
  /**
   * LiteLLM session affinity (dispatch#1677): the id every round of this loop
   * sends in `x-litellm-session-id`, the same id the plan call uses, so the
   * exploration rounds and the plan turn of one grooming run stay pinned to
   * the deployment the first request landed on. Absent for a caller with no
   * run session. See `session-affinity.ts`.
   */
  sessionId?: string;
  /**
   * The reasoning effort this loop asks for (#1972), sent as `reasoning_effort`
   * on every round's request. Absent omits the parameter and keeps the round's
   * request byte-identical to a no-effort round. The value is sent verbatim:
   * an effort the backend does not support surfaces through the round's own
   * unavailable path, never as a silent retry without the parameter.
   */
  reasoningEffort?: string;
  /**
   * The exploration stage's declared context window (#1789). When declared,
   * every round's COMPLETE request — system prompt, tool definitions and the
   * accumulated message history — is measured against the window (plus the
   * output reserve) before it is sent; a request that cannot fit ends the
   * investigation through the existing budget-gap facts, keeping everything
   * gathered so far. Absent or undeclared means the legacy path: no
   * measurement, every round is sent.
   */
  stageWindow?: StageWindow | null;
  /**
   * Receives one record per exploration round (#1790), stamped with the
   * "exploration" stage: transport attempts, provider-reported usage, elapsed
   * ms and the round's outcome. Best-effort; never affects the loop.
   */
  report?: (call: GroomerInferenceCall) => void;
}

export interface ExploreToolRecord {
  name: string;
  arguments: Record<string, unknown>;
  ok: boolean;
  bytes: number;
  /** Truncated for storage; the model saw the full result. */
  preview: string;
  /**
   * True when this call's result was clipped (a read by bytes, a directory
   * listing by entries, a related-work payload reduced to the byte budget)
   * and the model saw a prefix, not the whole result (dispatch#1452,
   * dispatch#1468). False for submit_findings and for every tool that does
   * not truncate.
   */
  truncated: boolean;
}

export interface ExploreResult {
  /** Rendered block appended to the grooming prompt. Empty when nothing was learned. */
  findings: string;
  /** Repo paths the model reported as relevant, if it called submit_findings. */
  files: string[];
  /** The model's statement of the ask in repo terms, if it called submit_findings. */
  ask: string | null;
  /** Repository paths the exploration read or surfaced. Never related-work refs. */
  sources: string[];
  /**
   * The subset of `sources` actually fetched with read_file (at the pinned
   * ref when one is set). Search hits and submitted findings are not reads.
   */
  readSources: string[];
  /**
   * What each successful read_file showed the model, with the ref it was read
   * at. Held in memory for close-excerpt checks (dispatch#1099); bounded by
   * the exploration byte budget and never persisted.
   */
  readContents: PinnedRead[];
  toolCalls: ExploreToolRecord[];
  bytes: number;
  warnings: string[];
  /** search_related_work queries the model ran. */
  relatedWorkQueries: string[];
  /** Evidence keys of related work obtained, e.g. github:pr:org/repo#12. */
  relatedWorkRefs: string[];
  /** Structured GitHub state behind relatedWorkRefs, for the evidence snapshot. */
  relatedWork: RelatedWorkObservation[];
  /**
   * What this run's investigation could not establish (dispatch#1452),
   * derived from the loop's own control flow; model-authored tokens inside it
   * (a failed unknown-tool name, a fallback read path) are sanitized and
   * clamped at intake. The plan validator resolves a needs_info verdict
   * against it: a human question asserted on top of a broken investigation
   * resolves to an incomplete investigation.
   */
  gaps: InvestigationGapFacts;
}

export interface ExploreDeps {
  tools: GroomerToolDeps;
  fetchImpl: typeof fetch;
}

export const defaultExploreDeps: ExploreDeps = {
  tools: defaultGroomerToolDeps,
  fetchImpl: fetch,
};

const EXPLORE_SYSTEM_PROMPT = `You are orienting yourself in a GitHub repository so that an issue can be turned into a task a worker can pick up.

The issue below was written by someone reporting a problem or asking for a change. They may not know this codebase at all, so the issue probably describes symptoms rather than files. Your job is to find the code the issue is actually about.

Work like this:
- Search for distinctive strings from the issue: identifiers, environment variables, error text, config keys.
- When a search returns nothing, that is information — the thing may be what is missing.
- Read the files that look relevant. Follow what you find; a file that imports something interesting is worth opening.
- A truncated read is not the whole file. When the output says it continues at line N (or was truncated), call read_file again with \`startLine=N\` to keep reading — never treat an unseen tail as evidence of anything.
- If search_code reports an outage or timeout, do not retry the same search: fall back to list_directory on the directories the issue names and read_file on the specific paths. That fallback stays bounded and is usually enough to finish the investigation.
- When verifying whether the issue's premise still holds, read against the repository's default branch (pass the branch name in the \`ref\` parameter). The issue was filed against an older snapshot; what matters is what \`main\` looks like now. If the file the issue mentions no longer exists or the situation has already been resolved, that is the answer — say so in your findings.
- Use list_directory when you are unsure what exists, rather than guessing paths.

Related-work evidence (the repository's GitHub history) is read-only and bounded:
- If the issue names specific issues, PRs, or commits, read them first with read_related_issue, read_related_pr, or read_related_commit.
- Use search_related_work only as a fallback when the issue names no refs.
- The state returned by read_related_issue / read_related_pr (open, closed, merged) is structured, authoritative evidence about that work — do not infer status from comment prose.
- Bot comments (CI, dependency bots) and Dispatch's own grooming comments are not independent evidence.

Call submit_findings once you can name the files a worker would change and state what the issue is asking for in this repository's own terms. Be concrete: real paths you have actually seen, never a guess.`;

function relatedWorkRefsOf(observations: RelatedWorkObservation[]): string[] {
  return [...new Set(observations.map((observation) => observation.key))];
}

/** Rounds remaining at which the model is told to wrap up. */
export const ROUNDS_REMAINING_WARNING = 2;

const EMPTY: Omit<ExploreResult, "warnings"> = {
  findings: "",
  files: [],
  ask: null,
  sources: [],
  readSources: [],
  readContents: [],
  toolCalls: [],
  bytes: 0,
  relatedWorkQueries: [],
  relatedWorkRefs: [],
  relatedWork: [],
  gaps: {
    explorationRan: true,
    toolFailures: [],
    truncatedReads: [],
    budgetExhausted: false,
    roundsExhausted: false,
    aborted: false,
    unavailable: false,
  },
};

interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: unknown;
  tool_call_id?: string;
  name?: string;
}

function parseArguments(raw: unknown): Record<string, unknown> {
  let value: Record<string, unknown>;
  if (typeof raw !== "string") {
    value = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  } else {
    try {
      const parsed = JSON.parse(raw);
      value = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
    } catch {
      value = {};
    }
  }
  // Tool-call arguments are model-authored. Strip NUL and the other C0 controls
  // (keeping newline and tab) once, at this single ingestion point, before they
  // are clamped, rendered into the prompt, recorded on the tool-call, or
  // persisted (dispatch#1130): submitted findings, the recorded query behind the
  // groomer's empty search_code evidence (Issue.groomedSearchCodeQueries, a
  // Postgres text[] that rejects NUL), and related-work queries all descend here.
  return sanitizeModelJson(value) as Record<string, unknown>;
}

const MAX_FILES = 20;
const MAX_PATH_CHARS = 300;
const MAX_TEXT_CHARS = 2000;

/** Findings come back from the model, so they are bounded before they are
 *  rendered into the grooming prompt or persisted. */
function clampText(value: string, max = MAX_TEXT_CHARS): string {
  return value.length <= max ? value : `${value.slice(0, max)}…`;
}

/**
 * Gap facts name tools and paths to operators and to the plan validator
 * (dispatch#1452). Their raw source can be model-authored (an unknown tool
 * name is exactly the model's request string), so each token is control-char
 * stripped and tightly bounded before it enters the facts.
 */
const MAX_GAP_FACT_CHARS = 80;
function gapFactToken(value: string): string {
  return clampText(sanitizeModelText(value).trim(), MAX_GAP_FACT_CHARS);
}

/**
 * The token recorded for a tool failure whose model-authored name sanitizes
 * to nothing (dispatch#1452). Fixed and model-uncontrolled: the call did
 * fail, and losing the fact would turn a broken investigation back into a
 * human question.
 */
const UNKNOWN_TOOL_FAILURE = "unknown_tool";

/**
 * The token recorded for a truncated listing of the repository root, which
 * has no path to name (dispatch#1452).
 */
const ROOT_TRUNCATED_READ = "the repository root";

/**
 * The bounded lines of the findings' "## Investigation gaps" section
 * (dispatch#1452): one per distinct adverse fact, so the planning model sees
 * exactly what its investigation lost. The section is absent when the
 * investigation is complete.
 */
function renderInvestigationGapLines(gaps?: InvestigationGapFacts | null): string[] {
  if (!gaps) return [];
  const lines: string[] = [];
  const failed = [...new Set(gaps.toolFailures)];
  for (const name of failed.slice(0, 5)) lines.push(`${clampText(name)} failed`);
  if (failed.length > 5) lines.push(`${failed.length} tool calls failed`);
  const truncated = [...new Set(gaps.truncatedReads)];
  for (const path of truncated.slice(0, 5)) lines.push(`the read of ${clampText(path)} was truncated`);
  if (truncated.length > 5) lines.push(`${truncated.length} reads were truncated`);
  if (gaps.budgetExhausted) lines.push("the byte budget ended this investigation");
  if (gaps.roundsExhausted) lines.push("all rounds were used without submitted findings");
  if (gaps.unavailable) lines.push("the exploration backend was unavailable");
  if (gaps.aborted) lines.push("the exploration was aborted");
  return lines;
}

function renderFindings(
  files: string[],
  ask: string | null,
  notes: string,
  records: ExploreToolRecord[],
  gaps?: InvestigationGapFacts | null,
): string {
  const lines: string[] = [];
  if (ask) lines.push(`What the issue is asking for, in repo terms: ${ask}`);
  if (files.length > 0) {
    lines.push(`Files a worker will likely need to change:\n${files.map((f) => `- ${f}`).join("\n")}`);
  }
  if (notes) lines.push(`Notes: ${notes}`);
  if (lines.length === 0 && records.length > 0) {
    // The model explored but never submitted. Its reading is still worth
    // carrying forward — the paths it opened are evidence about where the
    // issue lives, even without a conclusion.
    const seen = records.flatMap((r) =>
      r.name === "read_file" && typeof r.arguments.path === "string" ? [r.arguments.path] : [],
    );
    if (seen.length > 0) {
      lines.push(`Files examined while investigating:\n${seen.map((f) => `- ${f}`).join("\n")}`);
    }
  }

  const sections: string[] = [];
  if (lines.length > 0) sections.push(`## Repository investigation\n\n${lines.join("\n\n")}`);
  const gapLines = renderInvestigationGapLines(gaps);
  if (gapLines.length > 0) {
    sections.push(`## Investigation gaps\n\n${gapLines.map((line) => `- ${line}`).join("\n")}`);
  }
  if (sections.length === 0) return "";
  return sections.join("\n\n");
}

/**
 * Let the model drive its own repository exploration, bounded by a tool-call
 * budget and a byte budget, then hand back what it learned.
 *
 * Never throws. Exploration is an enrichment step: if the backend does not
 * support tool calling, or the loop errors partway, grooming proceeds with
 * whatever was gathered (possibly nothing) rather than failing the run.
 */
export async function exploreRepository(
  options: ExploreOptions,
  deps: ExploreDeps = defaultExploreDeps,
): Promise<ExploreResult> {
  const warnings: string[] = [];
  const records: ExploreToolRecord[] = [];
  // What this run's investigation could not establish (dispatch#1452): set
  // only from the loop's own control flow; model-authored tokens are sanitized
  // and clamped at intake by gapFactToken before entering these lists.
  const gaps: InvestigationGapFacts = {
    explorationRan: true,
    toolFailures: [],
    truncatedReads: [],
    budgetExhausted: false,
    roundsExhausted: false,
    aborted: false,
    unavailable: false,
  };
  const sources: string[] = [];
  const readSources: string[] = [];
  const readContents: PinnedRead[] = [];
  const relatedWorkQueries: string[] = [];
  const relatedWork: RelatedWorkObservation[] = [];
  let bytes = 0;
  // Highest line shown per real path across the whole run (dispatch#1451):
  // retirement of a truncation fact must continue from what was already shown.
  const shownThrough = new Map<string, number>();
  // Distinct real paths owing each truncation-fact token (dispatch#1451
  // review): gapFactToken clamps at 80 chars, so two different long paths can
  // share one token. The token retires only once every real path behind it
  // has established — completing one path must not hide another's unseen
  // content.
  const truncatedFactPaths = new Map<string, Set<string>>();

  let roundsExhausted = false;
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), options.timeoutMs);

  const messages: ChatMessage[] = [
    { role: "system", content: EXPLORE_SYSTEM_PROMPT },
    { role: "user", content: options.prompt },
  ];
  // The tool definitions ride in every round's request; built once so the
  // window measurement and the fetch see the same bytes.
  const toolDefinitions = buildGroomerToolDefinitions();

  try {
    for (let turn = 0; turn < options.maxRounds; turn++) {
      roundsExhausted = turn === options.maxRounds - 1;
      // Tell the model when it is running out of rounds. The byte-budget path
      // already does this and the model reliably submits when it hears it; the
      // round limit used to just end the loop, so a run that explored well but
      // did not volunteer findings was discarded with nothing to show. Give it
      // the same deadline pressure rather than a silent cut-off.
      const roundsLeft = options.maxRounds - turn;
      if (roundsLeft <= ROUNDS_REMAINING_WARNING && roundsLeft > 0 && records.length > 0) {
        messages.push({
          role: "user",
          content:
            `You have ${roundsLeft} round(s) left before this investigation ends. ` +
            "Call submit_findings now with the files you have already opened, " +
            "even if you have not finished exploring.",
        });
      }

      // #1789: measure the COMPLETE request this round would send — system
      // prompt, tool definitions and the whole accumulated history — against
      // the stage's declared window before it is sent. A request that cannot
      // fit ends the investigation here: what was gathered is kept and the
      // cut-short rides the existing budget-gap facts. No ledger record for
      // this round: it never issued a request.
      const requestBody = JSON.stringify({
        model: options.model,
        messages,
        tools: toolDefinitions,
        tool_choice: "auto",
        temperature: 0.1,
        ...(options.reasoningEffort ? { reasoning_effort: options.reasoningEffort } : {}),
      });
      if (
        options.stageWindow &&
        options.stageWindow.tokens !== null &&
        stageWindowOverflowBytes(options.stageWindow, Buffer.byteLength(requestBody, "utf8")) > 0
      ) {
        gaps.budgetExhausted = true;
        warnings.push(
          `repository exploration hit its declared ${options.stageWindow.tokens}-token context window before round ${turn + 1}`,
        );
        break;
      }

      // Inference ledger (#1790): one record per round, reported from the
      // finally so every exit — a non-ok response, a prose answer, a timeout,
      // a submitted return or a thrown tool — still carries the round's
      // attempts, usage and outcome. Pessimistic default: the round counts as
      // failed until a usable completion body proves otherwise.
      const roundStartedAt = Date.now();
      let outcome: GroomerInferenceOutcome = "failed";
      let reportedModel: string | null = null;
      let usage: GroomerInferenceTokens | null = null;
      // The model-request window, snapshotted before any tool runs so elapsedMs
      // never charges repo-tool time to the model; null until it completes.
      let requestElapsedMs: number | null = null;
      try {
        const response = await deps.fetchImpl(`${options.baseUrl}/chat/completions`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${options.apiKey}`,
            "Content-Type": "application/json",
            ...litellmSessionHeaders(options.sessionId),
          },
          body: requestBody,
          signal: controller.signal,
        });

        if (!response.ok) {
          gaps.unavailable = true;
          const text = await response.text();
          warnings.push(
            `repository exploration unavailable (${response.status}); grooming without it: ${sanitizeModelText(text.slice(0, 200))}`,
          );
          break;
        }

        const data = await response.json();
        reportedModel = extractReportedModel(data);
        usage = extractInferenceUsage(data);
        const message = data.choices?.[0]?.message;
        const toolCalls = message?.tool_calls;
        const hasToolCalls = Array.isArray(toolCalls) && toolCalls.length > 0;
        // A 2xx is not a completion. No choices, or a message with neither text
        // nor tool calls, is a refused or filtered answer: record `refused`, as
        // llm.ts does for an empty plan response. Control flow is unchanged.
        const hasText = typeof message?.content === "string" && message.content.trim().length > 0;
        outcome = hasToolCalls || hasText ? "ok" : "refused";
        requestElapsedMs = Date.now() - roundStartedAt;

        if (!hasToolCalls) {
          // The model answered in prose instead of calling a tool. Nothing more
          // to gather; keep whatever it already looked at.
          break;
        }

        messages.push({ role: "assistant", content: message.content ?? null, tool_calls: toolCalls });

        let submitted: { files: string[]; ask: string | null; notes: string } | null = null;

        for (const toolCall of toolCalls) {
          const name = toolCall?.function?.name ?? "";
          const args = parseArguments(toolCall?.function?.arguments);

          if (name === "submit_findings") {
            const files = (Array.isArray(args.files) ? args.files : [])
              .filter((f): f is string => typeof f === "string" && f.trim().length > 0)
              .slice(0, MAX_FILES)
              .map((f) => clampText(f.trim(), MAX_PATH_CHARS));
            submitted = {
              files,
              ask: typeof args.ask === "string" && args.ask.trim() ? clampText(args.ask.trim()) : null,
              notes: typeof args.notes === "string" ? clampText(args.notes.trim()) : "",
            };
            sources.push(...files);
            records.push({ name, arguments: args, ok: true, bytes: 0, preview: "", truncated: false });
            messages.push({
              role: "tool",
              tool_call_id: toolCall.id,
              name,
              content: "Findings recorded.",
            });
            continue;
          }

          const remaining = options.maxTotalBytes - bytes;
          if (remaining <= 0) {
            gaps.budgetExhausted = true;
            warnings.push("repository exploration hit its byte budget");
            messages.push({
              role: "tool",
              tool_call_id: toolCall.id,
              name,
              content: "Context budget exhausted. Call submit_findings with what you have.",
            });
            continue;
          }

          const result = await executeGroomerTool(
            { name, arguments: args },
            {
              repoFullName: options.repoFullName,
              maxSearchResults: options.maxSearchResults,
              maxFileBytes: options.maxFileBytes,
              // The budget this run has left. A tool answer is charged against
              // it in full — framing included — so no answer can push the run
              // past its total byte budget (dispatch#1451).
              maxTotalBytesRemaining: remaining,
              maxDirEntries: options.maxDirEntries,
              pinnedRef: options.pinnedRef,
            },
            deps.tools,
          );

          // A tool answer that reports `chargedBytes` charges that instead
          // (dispatch#1451): an empty search keeps `bytes: 0` as the freshness
          // negative-evidence sentinel while its rendered answer still spends
          // the run's budget.
          bytes += result.chargedBytes ?? result.bytes;
          sources.push(...result.sources);
          if (name === "read_file" && result.ok) readSources.push(...result.sources);
          if (name === "read_file" && result.ok && result.file) readContents.push(result.file);
          if (result.warnings?.length) warnings.push(...result.warnings);
          if (result.relatedWork?.length) relatedWork.push(...result.relatedWork);
          if (name === "search_related_work" && result.ok) {
            const query = typeof args.query === "string" ? args.query.trim() : "";
            if (query) relatedWorkQueries.push(query);
          }
          const truncated = result.truncated === true;
          records.push({
            name,
            arguments: args,
            ok: result.ok,
            bytes: result.bytes,
            preview: result.content.slice(0, 500),
            truncated,
          });
          if (!result.ok) {
            // Tool names come from the model (an unknown-tool failure names
            // whatever the model asked for), and these facts persist into the
            // plan's readiness reasons and the issue row's groom reason field
            // (needsInfoReason or, since #1557, notReadyReason) — channels the
            // model-answer sanitizer never sees. Strip control characters and
            // clamp at intake (#1130 discipline, dispatch#1452).
            //
            // A name that sanitizes to nothing still names a real failure: the
            // call failed. Keep the fact under a fixed, model-uncontrolled
            // token so the failure cannot be lost — the fact, not the name, is
            // what the verdict is resolved against (dispatch#1452).
            gaps.toolFailures.push(gapFactToken(name) || UNKNOWN_TOOL_FAILURE);
          } else if (name === "read_file" || name === "list_directory") {
            // The normalized path when available, recorded argument
            // otherwise (a pinned-ref read records its pinned arguments).
            const path = result.file?.path ?? (typeof args.path === "string" ? args.path : null);
            const gapPath = gapFactToken(path ?? "") || ROOT_TRUNCATED_READ;
            // The real path behind the fact, used to judge continuity (and to
            // retire the fact) per path rather than per token: gapFactToken
            // clamps at 80 chars, so distinct long paths can share a token and
            // must not lend each other shown lines or retire each other's
            // facts (dispatch#1451 review). Sanitized but not clamped, so a
            // path that names nothing falls to the same fixed token as its
            // fact (a root listing), while two long paths stay distinct here
            // even when their facts clamp together. Two spellings of one path
            // ("src/x" vs "src/x/") owe the fact separately and can only
            // settle it in their own spelling — fail-closed, and no wider
            // than the token itself, which never matched across spellings.
            const factKey = (path ? sanitizeModelText(path).trim() : "") || gapPath;
            // Track what the run has shown of this path — truncated reads
            // included (dispatch#1451) — so a later continuation's continuity
            // is judged against the lines actually shown so far.
            if (result.shownRange) {
              const prior = shownThrough.get(factKey) ?? 0;
              if (result.shownRange.start <= prior + 1) {
                shownThrough.set(factKey, Math.max(prior, result.shownRange.end));
              }
            }
            if (truncated) {
              // A root listing has no path to name: keep the fact under a fixed
              // token rather than losing it (dispatch#1452).
              gaps.truncatedReads.push(gapPath);
              const owners = truncatedFactPaths.get(gapPath) ?? new Set<string>();
              owners.add(factKey);
              truncatedFactPaths.set(gapPath, owners);
            } else if (result.established === true) {
              // A completed read retires the path's earlier truncation fact
              // (dispatch#1451): a continuation that reaches EOF — or a whole
              // file, or a listing that showed every entry — means the run did
              // establish what that file holds. Leaving the stale fact in place
              // would keep classifying a completed investigation incomplete.
              // Only an answer that actually showed the path's content claims
              // this (dispatch#1451 review): a past-the-end coordinate, an
              // unreadable/empty file, a budget-exhausted notice or an empty
              // listing shows nothing and establishes nothing, so it must
              // never retire an earlier truncation fact.
              //
              // A read_file continuation retires the fact only when it
              // continued from what was already shown (dispatch#1451): a read
              // that skips unseen lines shows a tail, not the whole file, so
              // the fact stands. A listing carries no line coordinates and
              // retires as before.
              if (
                !result.shownRange ||
                (result.shownRange.eof === true &&
                  (shownThrough.get(factKey) ?? 0) + 1 >= result.shownRange.start)
              ) {
                // Retire per real path (dispatch#1451 review): the token may
                // stand for several distinct long paths that clamped to the
                // same 80 chars; it disappears only when this read settles the
                // last path still owing it.
                const owners = truncatedFactPaths.get(gapPath);
                owners?.delete(factKey);
                if (!owners || owners.size === 0) {
                  if (owners) truncatedFactPaths.delete(gapPath);
                  gaps.truncatedReads = gaps.truncatedReads.filter((p) => p !== gapPath);
                }
              }
            }
          }
          messages.push({ role: "tool", tool_call_id: toolCall.id, name, content: result.content });
        }

        if (submitted) {
          return {
            findings: renderFindings(submitted.files, submitted.ask, submitted.notes, records, gaps),
            files: submitted.files,
            ask: submitted.ask,
            sources: [...new Set(sources)],
            readSources: [...new Set(readSources)],
            readContents,
            toolCalls: records,
            bytes,
            warnings,
            relatedWorkQueries: [...new Set(relatedWorkQueries)],
            relatedWorkRefs: relatedWorkRefsOf(relatedWork),
            relatedWork,
            gaps,
          };
        }
      } catch (err) {
        // A timed-out fetch aborts the round; any other throw (a tool, a
        // parse) propagates to the loop's own handler with the round's
        // record already delivered.
        if (err instanceof Error && err.name === "AbortError") outcome = "timeout";
        throw err;
      } finally {
        reportInferenceCall(options.report, {
          stage: "exploration",
          requestedModel: options.model,
          reportedModel,
          transportAttempts: 1,
          schemaDowngraded: false,
          usage,
          elapsedMs: requestElapsedMs ?? Date.now() - roundStartedAt,
          outcome,
        });
      }
    }

    if (roundsExhausted) {
      gaps.roundsExhausted = true;
      warnings.push("repository exploration used all its rounds without submitting findings");
    }

    return {
      ...EMPTY,
      gaps,
      findings: renderFindings([], null, "", records, gaps),
      sources: [...new Set(sources)],
      readSources: [...new Set(readSources)],
      readContents,
      toolCalls: records,
      bytes,
      warnings,
      relatedWorkQueries: [...new Set(relatedWorkQueries)],
      relatedWorkRefs: relatedWorkRefsOf(relatedWork),
      relatedWork,
    };
  } catch (err) {
    // Any failure of the loop is an aborted investigation, whatever the
    // cause: a timed-out fetch (AbortError) or a thrown tool.
    gaps.aborted = true;
    const message = err instanceof Error ? err.message : String(err);
    warnings.push(
      err instanceof Error && err.name === "AbortError"
        ? `repository exploration aborted after ${options.timeoutMs}ms`
        : `repository exploration failed: ${message}`,
    );
    return {
      ...EMPTY,
      gaps,
      findings: renderFindings([], null, "", records, gaps),
      sources: [...new Set(sources)],
      readSources: [...new Set(readSources)],
      readContents,
      toolCalls: records,
      bytes,
      warnings,
      relatedWorkQueries: [...new Set(relatedWorkQueries)],
      relatedWorkRefs: relatedWorkRefsOf(relatedWork),
      relatedWork,
    };
  } finally {
    clearTimeout(timeoutId);
  }
}
