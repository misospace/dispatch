/**
 * Idempotent application of a validated GroomingPlan (dispatch#1063).
 *
 * The applier turns a plan into a diff against the live issue (never the
 * cached one), names that diff with a stable application key, claims the key
 * in GroomingApplication, and applies the diff in a fixed order from least to
 * most impact, halting at the first failure:
 *
 *   labels → comment → title/body → close → status/done
 *
 * Retrying the same key replays recorded steps instead of repeating them;
 * the posted comment also carries the key as a hidden marker, so a comment
 * that landed without being recorded is found on GitHub rather than posted
 * twice. Every other step is a diff from live state, so re-applying it is a
 * no-op rather than a second side effect.
 */

import { createHash } from "crypto";

import type { Prisma } from "@prisma/client";

import type { StatusLabel } from "@/types";
import {
  childBriefKey,
  CHILD_ISSUE_LABELS,
  renderChildIssueBody,
  setDecompositionState,
  UMBRELLA_LABEL,
  type ChildIssueTarget,
  type DecompositionStateClient,
} from "@/lib/decomposition";
import { getBacklogLane } from "@/lib/lane-config";
import { isUniqueViolation } from "@/lib/prisma-errors";
import { isAutomationAuthor } from "./context";
import { errorMessage, neutralizeMentions } from "./sanitize";
import {
  inFlightStatus,
  renderImplementationStepsSection,
  toGroomerOutput,
  type ChildBrief,
  type GroomingPlan,
  type PlanStep,
  type ReleaseSignal,
  type StepGrounding,
} from "./plan";
import { buildStepGrounding, type EvidenceCatalog } from "./plan-evidence";
import type { GroomerOutput } from "./schema";
import {
  evaluateClosePolicy,
  evaluateDecompositionPolicy,
  evaluateReadyPolicy,
  type LiveComment,
  type LiveIssueState,
} from "./mutation-validator";

/**
 * v4 (dispatch#1470): the persisted verdict summary joined the application
 * intent, so a re-groom whose verdict summary changed is applied — the
 * `Issue.groomingSummary` column carries the new text — rather than replayed
 * with the stale one. The summary text is not stored on a
 * `GroomingApplication` row, so pre-v4 keys cannot be recomputed: rows are
 * NOT migrated, and the decided deploy behaviour is the same one re-apply as
 * v2 and v3 — the first post-deploy groom of an already-groomed issue applies
 * again under its fresh v4 key (its comment re-posts, subject to the comment
 * cooldown) before the new key is claimed and idempotency resumes.
 *
 * v3 (dispatch#1481): the canonical intent shape gained `releaseSignal`, so
 * every stored v2 key was computed under the old shape. The field addition
 * changes hashes regardless, so stored keys are deliberately invalidated once
 * at deploy: the first post-deploy groom of an already-groomed issue is
 * applied again under its fresh v3 key before idempotency resumes.
 *
 * v2 (dispatch#1461): the persisted verdict reason — and the verdict action
 * that decides the field it persists to — joined the application intent, so a
 * key recorded under v1 can never match a post-deploy key. The
 * rows are NOT migrated — the reason text is not stored on a
 * GroomingApplication row, so a v1 key cannot be recomputed — and the decided
 * deploy behaviour is one re-apply: the first post-deploy groom of an
 * already-groomed issue is applied again under its fresh v2 key (its GitHub
 * comment re-posts, subject to the comment cooldown) before the new key is
 * claimed and idempotency resumes.
 */
export const APPLICATION_KEY_VERSION = 4;
export const MAX_GITHUB_COMMENT_CHARS = 4096;
/**
 * The largest body the applier will write to GitHub. GitHub's issue body cap
 * is ~125k characters; a write at or over it fails, so a section render that
 * would cross this cap is refused (like a malformed marker) rather than
 * failing on every retry and never landing the umbrella.
 */
export const MAX_GITHUB_BODY_CHARS = 120_000;

// ─── Label helpers (moved from run.ts) ───────────────────────────────────────

export function applyLabelChanges(current: string[], toAdd: string[], toRemove: string[]): string[] {
  let labels = [...current];
  for (const label of toAdd) {
    if (!labels.includes(label)) labels.push(label);
  }
  for (const label of toRemove) {
    labels = labels.filter((l) => l !== label);
  }
  return labels;
}

/**
 * The exactly-one-status post-condition (dispatch#941): after an applied
 * groom the plan's derived status is the only status/* label, whatever other
 * status labels (owned by the groomer or not) the issue carried.
 */
export function withDerivedStatus(labels: string[], status: StatusLabel): string[] {
  return [...labels.filter((l) => !l.startsWith("status/")), status];
}

function sameLabelSet(a: string[], b: string[]): boolean {
  const x = [...new Set(a)].sort();
  const y = [...new Set(b)].sort();
  return x.length === y.length && x.every((value, index) => value === y[index]);
}

// ─── Title / body guards (moved from run.ts) ─────────────────────────────────

/**
 * A "bad" title the groomer may rewrite: under 10 chars, or a single generic
 * token. Descriptive titles are never rewritten.
 */
export function shouldRewriteTitle(title: string): boolean {
  const trimmed = title.trim();
  if (trimmed.length === 0) return true;
  if (trimmed.length < 10) return true;
  const words = trimmed.split(/\s+/);
  if (words.length === 1) {
    const lower = trimmed.toLowerCase();
    const GENERIC_TOKENS = ["p0", "p1", "p2", "p3", "p4", "todo", "bug", "fix", "fixme", "wip", "help", "urgent", "critical"];
    if (GENERIC_TOKENS.includes(lower)) return true;
    if (/^[a-z0-9]+$/i.test(trimmed) && trimmed.length <= 6) return true;
  }
  return false;
}

/**
 * Whether the body still needs enrichment. Length is not the test: a body
 * naming files and a change but missing any of the four signals still gets
 * the missing detail, and a complete body stays unchanged on every later
 * pass. A signal counts only when its section is populated: a heading needs
 * a substantive line before the next heading, label line, or horizontal
 * rule, and a label needs substantive content after the colon or on a
 * following line (until the next heading, label, or horizontal rule), so a
 * footer after a separator never stands in for section content. The four
 * signals are distinct: an
 * Acceptance criteria section states outcomes, it does not substitute for a
 * populated Verify section of checks and expected results. Placeholder-only
 * content (`TBD`, `TODO`, `to be determined`, …) is not populated, in either
 * form: a heading or label whose only content is a placeholder still needs
 * enrichment.
 */
const ENRICH_HEADING = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/;
const ENRICH_LABEL_LINE =
  /^\s*(?:\*\*|__)?([A-Za-z][A-Za-z0-9 /()'-]{0,60}?)\s*(?::\s*(?:\*\*|__)|(?:\*\*|__)\s*:|:)\s*(.*)$/;

function enrichHeadingTitle(line: string): string | null {
  const match = ENRICH_HEADING.exec(line);
  return match ? match[1].replace(/[*_`:]/g, "").trim() : null;
}

function enrichLabel(line: string): { title: string; remainder: string } | null {
  const match = ENRICH_LABEL_LINE.exec(line.replace(/^\s*[-*+]\s+/, ""));
  return match ? { title: match[1].trim(), remainder: match[2] } : null;
}

/** A Markdown horizontal rule (`---`, `***`, `___`): a section boundary, not section content. */
function isEnrichHorizontalRule(line: string): boolean {
  return /^([-*_])\s*(?:\1\s*){2,}$/.test(line.trim());
}

// Whole-content placeholders: a section whose only content is one of these
// states nothing, however non-empty the line is.
const ENRICH_PLACEHOLDER_PHRASES = new Set([
  "tbd",
  "todo",
  "tba",
  "tbc",
  "n/a",
  "n.a",
  "unknown",
  "unknown yet",
  "yet unknown",
  "unspecified",
  "placeholder",
  "none",
  "to be determined",
  "to be decided",
  "to be specified",
  "not yet known",
  "not yet determined",
  "not yet specified",
  "not specified yet",
  "not known yet",
  "fill in",
  "fill me in",
  "see above",
  "see below",
  "as above",
  "as noted",
  "ditto",
]);
const ENRICH_PLACEHOLDER_TOKENS = new Set(["tbd", "todo", "tba", "tbc", "unknown", "unspecified", "placeholder", "none"]);

function enrichContentIsSubstantive(content: string): boolean {
  const raw = content
    .toLowerCase()
    .replace(/[*_~`]/g, "")
    .replace(/^\s*(?:[-*+]|\d+[.)])\s*/, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[.!?:;]+$/, "")
    .trim();
  if (!raw) return false;
  if (ENRICH_PLACEHOLDER_PHRASES.has(raw)) return false;
  const tokens = raw.replace(/[^a-z0-9\s]/g, " ").split(" ").filter(Boolean);
  return tokens.length > 0 && !tokens.every((token) => ENRICH_PLACEHOLDER_TOKENS.has(token));
}

// A Verify line states a check only when it is concrete: a named command,
// file or path, a check action with a concrete object, or a stated outcome
// with specific content words. A bare `test`/`tests` token states no check
// ("Tests need to be determined"), nor does an admission of ignorance
// ("I don't know how to test this") or generic prose ("check it works"),
// however substantive it reads; none of these may suppress enrichment.
const VERIFY_ACTIONS = new Set([
  "run", "runs", "running", "execute", "executes", "executing", "check", "checks", "checking",
  "confirm", "confirms", "confirming", "verify", "verifying", "open", "opens", "opening",
  "navigate", "navigates", "navigating", "click", "clicks", "clicking", "submit", "submits",
  "submitting", "enter", "enters", "press", "presses", "type", "types", "inspect", "inspects",
  "observe", "observes", "observing", "expect", "expects", "assert", "asserts", "ensure",
  "ensures", "validate", "validates", "test", "tests", "lint", "build",
  // Outcome verbs state an expected result only with a concrete object after
  // them ("downloads a CSV", "keeps the return URL"); alone they are no check.
  "download", "downloads", "downloading", "downloaded", "show", "shows", "showing", "shown",
  "display", "displays", "displaying", "displayed", "render", "renders", "rendering", "rendered",
  "return", "returns", "returning", "returned", "keep", "keeps", "keeping", "kept",
  "preserve", "preserves", "preserving", "preserved", "accept", "accepts", "accepting", "accepted",
  "reject", "rejects", "rejecting", "rejected", "land", "lands", "landing", "landed",
  "load", "loads", "loading", "loaded", "list", "lists", "listing", "listed",
  "expose", "exposes", "exposing", "exposed", "export", "exports", "exporting", "exported",
  "save", "saves", "saving", "saved", "update", "updates", "updating", "updated",
  "create", "creates", "creating", "created", "delete", "deletes", "deleting", "deleted",
  "remove", "removes", "removing", "removed", "hide", "hides", "hiding", "hidden",
  "enable", "enables", "enabling", "enabled", "disable", "disables", "disabling", "disabled",
]);
const VERIFY_STOPWORDS = new Set([
  "the", "a", "an", "and", "or", "to", "of", "in", "on", "at", "for", "with", "by", "it", "its",
  "they", "them", "their", "we", "our", "you", "your", "he", "she", "his", "her", "him",
  "this", "that", "these", "those", "is", "are", "was", "were", "be", "been", "should", "must",
  "will", "would", "can", "could", "if", "then", "when", "so", "as", "from", "into", "over",
  "under", "all", "any", "some", "works", "working", "fine", "properly", "correctly", "well",
  "ok", "okay", "good", "bad", "expected", "result", "results",
]);
// Bare "make"/"go" are excluded: they are ordinary verbs, so a check naming
// only them and a test token ("make test") still needs a concrete object.
const VERIFY_COMMANDS = new Set([
  "npm", "pnpm", "yarn", "node", "python", "python3", "pytest", "cargo", "docker", "kubectl",
  "npx", "bun", "deno", "go", "make", "vitest", "jest",
]);
// A stated-unavailable or negated check ("npm test is unavailable",
// "login.test.ts should not pass") states no check to run, however concrete.
const VERIFY_NEGATED_CHECK =
  /\b(unavailable|not available|not installed|not present|missing|broken|outdated)\b|\b(cannot|can't|can not|could not|unable to|should not|is not|isn't|does not|do not|never)\s+(?:pass(?:es|ing)?|run|runs|work(?:s|ing)?|be run)\b/;
const VERIFY_IGNORANCE =
  /(?:don't know|do not know|didn't know|doesn't know|not sure|no idea|no clue|clueless|no concept|not the slightest|unsure|unclear|unknown how|not known|can't tell|cannot tell|no way to|never tested|not tested|haven'?t tested|have not tested|no checks?|no tests?|figure out how|work out how|still figuring|yet to (?:test|verify|check)|dunno|idk)/;
// A deferral states no check, however many content words it carries:
// "Tests need to be determined" names neither a check nor an expected result.
const VERIFY_DEFERRAL =
  /(?:need(?:s)?\b[^.]{0,30}\b(?:determined|decided|specified|worked out|figured out)\b|\b(?:to be|will be|are to be|is to be|yet to be|still to be)\s+(?:determined|decided|specified|known)\b|\bnot yet\s+(?:determined|decided|specified|known)\b|\btests?\s+(?:are\s+)?(?:pending|to be determined|yet to be determined)\b|\bverification\s+(?:is\s+)?(?:pending|needed)\b)/;
// Generic Verify vocabulary: content words, but not specific enough on their
// own to prove a check ("tests pass", "check the tests").
const VERIFY_GENERIC_TOKENS = new Set([
  "test", "tests", "check", "checks", "verify", "verifying", "verification",
  "passes", "passing", "pass", "fails", "failing", "fail", "passed", "failed",
  "succeeds", "succeeded", "succeeding",
  // Process words naming no procedure, object, or expected result.
  "manual", "testing", "tested",
  // Generic outcome nouns: "shows no problems" states no concrete result.
  "problems", "problem",
]);

/** A content word that proves specificity: not a stopword, generic Verify
 * vocabulary, placeholder, or check action verb ("confirm all tests pass"
 * names no specific check). */
function isSpecificVerifyToken(token: string): boolean {
  // Adverbs (`manually`, `carefully`) qualify a check; they name no object.
  return (
    !VERIFY_STOPWORDS.has(token) &&
    !VERIFY_GENERIC_TOKENS.has(token) &&
    !ENRICH_PLACEHOLDER_TOKENS.has(token) &&
    !VERIFY_ACTIONS.has(token) &&
    !token.endsWith("ly")
  );
}

function verifyContentIsCheck(content: string): boolean {
  const raw = content
    .replace(/[’‘]/g, "'")
    .toLowerCase()
    .replace(/[*_~`]/g, "")
    .replace(/^\s*(?:[-*+]|\d+[.)])\s*/, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[.!?:;]+$/, "")
    .trim();
  if (!raw || ENRICH_PLACEHOLDER_PHRASES.has(raw) || VERIFY_IGNORANCE.test(raw) || VERIFY_DEFERRAL.test(raw)) return false;
  const tokens = raw.replace(/[^a-z0-9\s]/g, " ").split(" ").filter(Boolean);
  if (tokens.length === 0 || tokens.every((token) => ENRICH_PLACEHOLDER_TOKENS.has(token))) return false;
  // Word count is on `raw` (bullet stripped): a lone command (`npm`) or
  // path names no check or expected result, and a bullet is not a word.
  // An anchor counts only as part of an actionable check: a command
  // invocation (`npm test`, `pytest tests/login.py`) or a test file with a
  // stated outcome. A mere mention ("npm is unavailable", "src/... is
  // mentioned") states no check, however concrete the anchor reads.
  if (VERIFY_NEGATED_CHECK.test(raw)) return false;
  const wordCount = raw.split(/\s+/).filter(Boolean).length;
  const words = raw.split(/\s+/).filter(Boolean);
  const VERIFY_OUTCOME_TOKENS = new Set(["passes", "passing", "pass", "passed", "fails", "failing", "fail", "failed", "succeeds", "succeeded"]);
  const VERIFY_INVOCATION_ARGS = new Set(["test", "tests", "run", "lint", "build", "check", "ci", "dev", "exec", "apply"]);
  const VERIFY_TEST_RUNNERS = new Set(["pytest", "python", "python3", "node", "cargo", "go", "npx", "bun", "deno", "vitest", "jest", "make"]);
  const anchored =
    wordCount >= 2 &&
    (words.some((word, i) => {
      if (!VERIFY_COMMANDS.has(word) || i + 1 >= words.length) return false;
      const next = words[i + 1].replace(/[.!?:;]+$/, "");
      if (next.startsWith("-")) return true;
      const arg = next.replace(/[^\w-]/g, "");
      if ((word === "npx" || word === "bun") && VERIFY_TEST_RUNNERS.has(arg)) return true;
      if (VERIFY_INVOCATION_ARGS.has(arg)) {
        // `npm run`/`kubectl apply` name a subcommand, not a check,
        // without a target; `vitest run` is complete on its own.
        return !(arg === "run" || arg === "apply") || !["npm", "pnpm", "yarn", "kubectl"].includes(word) || (i + 2 < words.length && !VERIFY_STOPWORDS.has(words[i + 2]));
      }
      // A path or file target counts only for a test runner, or as a test
      // file: `npm 8.0` is a version, `npm src/... is mentioned` a mention.
      return (/[/]/.test(next) || /\.(?:test|spec)\.[a-z]+/i.test(next)) && (VERIFY_TEST_RUNNERS.has(word) || /\.(?:test|spec)\.[a-z]+/i.test(next));
    }) ||
      (/\.(?:test|spec)\.[a-z]+/i.test(content) && tokens.some((token) => VERIFY_OUTCOME_TOKENS.has(token))));
  if (anchored) return true;
  // A named check with a stated outcome ("The login test passes") is a
  // check even with only one specific word; generic pass/fail wording
  // alone ("the tests pass") names no check.
  if (
    wordCount >= 2 &&
    tokens.some((token) => isSpecificVerifyToken(token)) &&
    tokens.some((token) => token === "test" || token === "tests") &&
    tokens.some((token) => VERIFY_OUTCOME_TOKENS.has(token))
  )
    return true;
  // No count-only branch: two specific content words do not state a check
  // ("Manual testing is required before release" is process prose, however
  // many content words it carries). A check is an action whose first
  // meaningful token is a concrete object: "run the login test" states a
  // check, "run the tests" only names the generic token, and "loads before
  // release" names no object at all. Filler (`required`, `before`, …) is
  // skipped, so a filler word later in the line cannot stand in for one.
  const VERIFY_FILLER_TOKENS = new Set([
    "required", "needed", "necessary", "before", "after", "release", "deployment", "deploy",
    "tomorrow", "today", "later", "now", "then", "whenever", "always", "never", "next", "first", "no",
  ]);
  const VERIFY_FILE_EXTENSIONS = new Set(["ts", "tsx", "js", "jsx", "mjs", "cjs", "py", "json", "md", "css", "html", "go", "rs", "sh"]);
  for (let i = 0; i < tokens.length; i++) {
    if (!VERIFY_ACTIONS.has(tokens[i])) continue;
    for (let j = i + 1; j < tokens.length; j++) {
      if (VERIFY_STOPWORDS.has(tokens[j]) || VERIFY_FILLER_TOKENS.has(tokens[j])) continue;
      // A filename component is not an object: "login.test.ts" names no
      // check beyond the file itself (the test-file outcome branch above
      // already covers a stated outcome for such a line).
      if (VERIFY_FILE_EXTENSIONS.has(tokens[j])) break;
      if (isSpecificVerifyToken(tokens[j])) return true;
      break;
    }
  }
  return false;
}

function hasPopulatedEnrichSection(
  lines: string[],
  title: RegExp,
  isContent: (content: string) => boolean = enrichContentIsSubstantive,
): boolean {
  for (let i = 0; i < lines.length; i++) {
    const heading = enrichHeadingTitle(lines[i]);
    if (heading !== null && title.test(heading)) {
      for (let j = i + 1; j < lines.length; j++) {
        if (enrichHeadingTitle(lines[j]) !== null || enrichLabel(lines[j]) !== null || isEnrichHorizontalRule(lines[j])) break;
        if (isContent(lines[j])) return true;
      }
      continue;
    }
    const label = enrichLabel(lines[i]);
    if (label && title.test(label.title)) {
      if (isContent(label.remainder)) return true;
      for (let j = i + 1; j < lines.length; j++) {
        if (enrichHeadingTitle(lines[j]) !== null || enrichLabel(lines[j]) !== null || isEnrichHorizontalRule(lines[j])) break;
        if (isContent(lines[j])) return true;
      }
    }
  }
  return false;
}

export function shouldEnrichBody(body: string | null): boolean {
  if (body === null || body.trim().length === 0) return true;
  const lines = body.replace(/<!--[\s\S]*?-->/g, "").split(/\r?\n/);
  return !(
    hasPopulatedEnrichSection(lines, /^ask\b/i) &&
    hasPopulatedEnrichSection(lines, /^expected\s+files\b/i) &&
    hasPopulatedEnrichSection(lines, /^build\b/i) &&
    hasPopulatedEnrichSection(lines, /^(?:how\s+to\s+)?verif(?:y|ication)\b/i, verifyContentIsCheck)
  );
}

// ─── Managed body section ─────────────────────────────────────────────────────

export const MANAGED_BODY_START = "<!-- dispatch-groomer:managed:start -->";
export const MANAGED_BODY_END = "<!-- dispatch-groomer:managed:end -->";

export type ManagedBody =
  | { ok: true; human: string; before: string; after: string; managed: string | null }
  | { ok: false; reason: string };

/**
 * Split an issue body around its one Dispatch-managed section, if present.
 * `human` is the human-authored text (everything outside the section).
 * Malformed markers (unpaired, repeated, or out of order) are reported rather
 * than guessed at, so a human edit that broke them never makes the groomer
 * rewrite text it does not own.
 */
export function parseManagedBody(body: string | null): ManagedBody {
  const text = body ?? "";
  const starts = text.split(MANAGED_BODY_START).length - 1;
  const ends = text.split(MANAGED_BODY_END).length - 1;
  if (starts === 0 && ends === 0) return { ok: true, human: text, before: text, after: "", managed: null };
  if (starts !== 1 || ends !== 1) return { ok: false, reason: "the managed section markers are unpaired or repeated" };
  const start = text.indexOf(MANAGED_BODY_START);
  const end = text.indexOf(MANAGED_BODY_END);
  if (end < start) return { ok: false, reason: "the managed section end marker precedes its start" };
  const before = text.slice(0, start);
  const after = text.slice(end + MANAGED_BODY_END.length);
  const managed = text.slice(start + MANAGED_BODY_START.length, end).trim();
  const human = [before.trim(), after.trim()].filter((part) => part.length > 0).join("\n\n");
  return { ok: true, human, before, after, managed };
}

/**
 * The body with the managed section removed. Every byte outside the markers
 * is kept as written — including leading/trailing whitespace and newline
 * runs straddling the junction. `parsed.human` is not used here: it trims
 * both sides and re-joins them, losing exactly that.
 */
export function removeManagedSection(parsed: Extract<ManagedBody, { ok: true }>): string {
  return `${parsed.before}${parsed.after}`;
}

function managedSection(content: string): string {
  const cleaned = content.split(MANAGED_BODY_START).join("").split(MANAGED_BODY_END).join("").trim();
  return `${MANAGED_BODY_START}\n${cleaned}\n${MANAGED_BODY_END}`;
}

/**
 * The body with `content` as its one managed section. An existing section is
 * replaced in place; otherwise the section is appended after the
 * human-authored text. Text outside the section is kept byte for byte, so
 * re-rendering the same content is a fixed point.
 */
export function renderManagedBody(parsed: Extract<ManagedBody, { ok: true }>, content: string): string {
  const section = managedSection(content);
  if (parsed.managed !== null) return `${parsed.before}${section}${parsed.after}`;
  const human = parsed.before;
  if (human.trim().length === 0) return section;
  const separator = human.endsWith("\n\n") ? "" : human.endsWith("\n") ? "\n" : "\n\n";
  return `${human}${separator}${section}`;
}

// ─── Managed decomposition section ─────────────────────────────────────────────

export const DECOMPOSITION_BODY_START = "<!-- dispatch-groomer:decomposition:start -->";
export const DECOMPOSITION_BODY_END = "<!-- dispatch-groomer:decomposition:end -->";

export type DecompositionBody =
  | { ok: true; human: string; before: string; after: string; decomposition: string | null }
  | { ok: false; reason: string };

/**
 * Split an issue body around its one managed decomposition section, if
 * present. The section the children step writes after a decomposition (the
 * children the issue was split into): the same marker discipline as the
 * managed section — malformed markers (unpaired, repeated, or out of order)
 * are reported rather than guessed at, so a human edit that broke them never
 * makes the groomer rewrite text it does not own.
 */
export function parseDecompositionBody(body: string | null): DecompositionBody {
  const text = body ?? "";
  const starts = text.split(DECOMPOSITION_BODY_START).length - 1;
  const ends = text.split(DECOMPOSITION_BODY_END).length - 1;
  if (starts === 0 && ends === 0) return { ok: true, human: text, before: text, after: "", decomposition: null };
  if (starts !== 1 || ends !== 1) return { ok: false, reason: "the decomposition section markers are unpaired or repeated" };
  const start = text.indexOf(DECOMPOSITION_BODY_START);
  const end = text.indexOf(DECOMPOSITION_BODY_END);
  if (end < start) return { ok: false, reason: "the decomposition section end marker precedes its start" };
  const before = text.slice(0, start);
  const after = text.slice(end + DECOMPOSITION_BODY_END.length);
  const decomposition = text.slice(start + DECOMPOSITION_BODY_START.length, end).trim();
  const human = [before.trim(), after.trim()].filter((part) => part.length > 0).join("\n\n");
  return { ok: true, human, before, after, decomposition };
}

function decompositionSection(content: string): string {
  const cleaned = content.split(DECOMPOSITION_BODY_START).join("").split(DECOMPOSITION_BODY_END).join("").trim();
  return `${DECOMPOSITION_BODY_START}\n${cleaned}\n${DECOMPOSITION_BODY_END}`;
}

/**
 * The body with `content` as its one managed decomposition section. An
 * existing section is replaced in place; otherwise the section is appended
 * after the text that precedes it. Everything outside the section — including
 * the managed enrichment section — is kept byte for byte, so re-rendering the
 * same content is a fixed point.
 */
export function renderDecompositionBody(parsed: Extract<DecompositionBody, { ok: true }>, content: string): string {
  const section = decompositionSection(content);
  if (parsed.decomposition !== null) return `${parsed.before}${section}${parsed.after}`;
  const human = parsed.before;
  if (human.trim().length === 0) return section;
  const separator = human.endsWith("\n\n") ? "" : human.endsWith("\n") ? "\n" : "\n\n";
  return `${human}${separator}${section}`;
}

/**
 * The section content: a human-readable heading and the one sentence that
 * says what the section is, then one line per created-or-reused child link,
 * in brief order. Deterministic — no timestamps, no digests — so re-rendering
 * the same children is a fixed point.
 */
export function renderDecompositionSection(children: ChildIssueLink[]): string {
  const bullets = children.map((child) => `- #${child.number}: ${child.url}`).join("\n");
  return [
    "## Decomposition",
    "",
    "Created from this parent's grooming decomposition plan. Each child starts `status/backlog` and needs its own grooming pass before pickup.",
    "",
    bullets,
  ].join("\n");
}

// ─── Implementation steps section ─────────────────────────────────────────────

export const IMPLEMENTATION_STEPS_BODY_START = "<!-- dispatch-groomer:steps:start -->";
export const IMPLEMENTATION_STEPS_BODY_END = "<!-- dispatch-groomer:steps:end -->";

export type ImplementationStepsBody =
  | { ok: true; human: string; before: string; after: string; steps: string | null }
  | { ok: false; reason: string };

/**
 * Split an issue body around its one Dispatch-rendered implementation steps
 * section, if present: the acceptance criteria, setup status and
 * setup/verification steps the content step renders from a ready plan's
 * implementation brief (#1992 review). The same marker discipline as the
 * managed and decomposition sections — malformed markers (unpaired,
 * repeated, or out of order) are reported rather than guessed at, so a
 * human edit that broke them never makes the groomer rewrite text it does
 * not own.
 */
export function parseImplementationStepsBody(body: string | null): ImplementationStepsBody {
  const text = body ?? "";
  const starts = text.split(IMPLEMENTATION_STEPS_BODY_START).length - 1;
  const ends = text.split(IMPLEMENTATION_STEPS_BODY_END).length - 1;
  if (starts === 0 && ends === 0) return { ok: true, human: text, before: text, after: "", steps: null };
  if (starts !== 1 || ends !== 1) return { ok: false, reason: "the implementation steps section markers are unpaired or repeated" };
  const start = text.indexOf(IMPLEMENTATION_STEPS_BODY_START);
  const end = text.indexOf(IMPLEMENTATION_STEPS_BODY_END);
  if (end < start) return { ok: false, reason: "the implementation steps section end marker precedes its start" };
  const before = text.slice(0, start);
  const after = text.slice(end + IMPLEMENTATION_STEPS_BODY_END.length);
  const steps = text.slice(start + IMPLEMENTATION_STEPS_BODY_START.length, end).trim();
  const human = [before.trim(), after.trim()].filter((part) => part.length > 0).join("\n\n");
  return { ok: true, human, before, after, steps };
}

function implementationStepsSection(content: string): string {
  const cleaned = content
    .split(IMPLEMENTATION_STEPS_BODY_START)
    .join("")
    .split(IMPLEMENTATION_STEPS_BODY_END)
    .join("")
    .trim();
  return `${IMPLEMENTATION_STEPS_BODY_START}\n${cleaned}\n${IMPLEMENTATION_STEPS_BODY_END}`;
}

/**
 * The body with `content` as its one implementation steps section. An
 * existing section is replaced in place; otherwise the section is appended
 * after the text that precedes it. Everything outside the section — the
 * human body, the managed enrichment section and the decomposition section
 * alike — is kept byte for byte, so re-rendering the same content is a
 * fixed point.
 */
export function renderImplementationStepsBody(parsed: Extract<ImplementationStepsBody, { ok: true }>, content: string): string {
  const section = implementationStepsSection(content);
  if (parsed.steps !== null) return `${parsed.before}${section}${parsed.after}`;
  const human = parsed.before;
  if (human.trim().length === 0) return section;
  const separator = human.endsWith("\n\n") ? "" : human.endsWith("\n") ? "\n" : "\n\n";
  return `${human}${separator}${section}`;
}

// ─── Comment marker ───────────────────────────────────────────────────────────

/** Only the marker Dispatch appends counts: it must end the comment. */
const COMMENT_MARKER_PATTERN = /<!-- dispatch-groomer:apply=([0-9a-f]{64}) -->\s*$/;
/** Any Dispatch groomer marker, to strip from model-written text. */
const ANY_GROOMER_MARKER = /<!--\s*dispatch-groomer:[\s\S]*?-->/g;

export function commentMarker(applicationKey: string): string {
  return `<!-- dispatch-groomer:apply=${applicationKey} -->`;
}

/** The application key a groomer comment carries, if any. */
export function commentMarkerKey(body: string): string | null {
  return COMMENT_MARKER_PATTERN.exec(body)?.[1] ?? null;
}

/**
 * The application key of a comment Dispatch itself posted. A marker in a
 * comment by anyone else is ignored, so a user cannot forge one to suppress
 * or impersonate groomer comments.
 */
export function groomerCommentKey(comment: Pick<LiveComment, "author" | "body">): string | null {
  return isAutomationAuthor(comment.author) ? commentMarkerKey(comment.body) : null;
}

// ─── Diff ─────────────────────────────────────────────────────────────────────

/**
 * The plan's decomposition intent, when the plan splits the issue into
 * bounded children (dispatch#1066). `null` when the plan does not decompose
 * (or the decomposition was withheld at apply time).
 */
export interface DecompositionIntent {
  briefs: ChildBrief[];
  reason: string | null;
  /** Parent implementation brief's steps, inherited by children that name none (#1992). */
  parentSteps?: PlanStep[];
  /** Pinned grounding for step evidence (#1992). */
  confirmedSources?: StepGrounding;
}

export interface GroomingMutationDiff {
  /** The effective legacy view the diff was computed from (after any withholding). */
  output: GroomerOutput;
  /** Why an intended close, ready promotion or decomposition was withheld at apply time. */
  withheld: { close?: string[]; ready?: string[]; decomposition?: string[] };
  labelsBefore: string[];
  /** Final label set. */
  labelsAfter: string[];
  /** Label set of the labels step; differs from labelsAfter only for a close (status/done lands after the close). */
  labelsStep: string[];
  lane: string;
  /** Comment text without the marker; null for none. */
  comment: string | null;
  /** New title; null when unchanged. */
  title: string | null;
  /** New full body; null when unchanged. */
  body: string | null;
  /**
   * The live body the diff was computed from, before any of this diff's
   * writes; null when the issue has no body. The children step renders its
   * managed section into the body as it stands after the content step — the
   * post-content body when that step has a write, this live body otherwise.
   * The apply preconditions verify the live body equals the evidence
   * snapshot's, so this is exactly the body the children step starts from
   * when the content step writes nothing.
   */
  bodyBefore: string | null;
  /** Why proposed body enrichment was not applied, when it was not. */
  bodySkippedReason: string | null;
  close: boolean;
  /**
   * The reason text this verdict persists on the Issue row (dispatch#1461):
   * the same value the run's mutation path writes (needs_info/human_question
   * → needsInfoReason, needs_info with an incomplete investigation →
   * notReadyReason via mark_not_ready (#1557), blocked → blockedReason,
   * backlog → notReadyReason), null when the verdict persists none. It is
   * part of the application intent, so a re-groom whose verdict reason
   * changed is applied — the Issue row carries the new text — rather than
   * replayed with the stale one.
   */
  persistedReason: string | null;
  /** The plan's decomposition intent; null when the plan does not decompose. */
  children: DecompositionIntent | null;
  /**
   * The canonical release signal this application persists on the issue row
   * (dispatch#1481) — the plan's projection content without provenance — null
   * when none. Part of the application intent, so a signal-only re-groom is
   * applied (the projection is never replayed with an obsolete signal) and an
   * identical re-groom replays. Semantic-only: it never means shipped.
   */
  releaseSignal: ReleaseSignal | null;
}

export interface MutationDiffInput {
  plan: GroomingPlan;
  live: LiveIssueState;
  catalog: EvidenceCatalog;
}

function clip(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

/**
 * The plan with its close or ready promotion withheld: it lands as backlog in
 * the non-claimable lane, and its comment/title/body (written for the
 * withheld decision) are dropped. Only priority/type labels still apply.
 */
function withholdPlan(plan: GroomingPlan, what: string, reasons: string[]): GroomingPlan {
  const backlog = getBacklogLane();
  const rationale = clip(`Dispatch withheld the ${what}: ${reasons.join("; ")}. Model rationale: ${plan.verdict.rationale}`, 1000);
  return {
    ...plan,
    verdict: {
      ...plan.verdict,
      actionability: "backlog",
      rationale,
      lane: backlog
        ? { ...plan.verdict.lane, id: backlog.id, reason: `${plan.verdict.lane.reason} [withheld ${what}]` }
        : { ...plan.verdict.lane },
    },
    mutations: {
      ...plan.mutations,
      status: "status/backlog",
      close: null,
      githubComment: null,
      proposedTitle: null,
      proposedBody: null,
    },
    readiness: {
      ready: false,
      admission: null,
      lane: null,
      evidenceDigest: plan.readiness.evidenceDigest,
      reasons: [`withheld ${what}: ${reasons.join("; ")}`],
      // #1452: a withheld promotion lands as backlog, not as a gap: what it
      // waits on is Dispatch's own rejection, recorded in reasons.
      gapClass: null,
    },
  };
}

/**
 * Compute exactly what to write, against the live issue. The close and ready
 * policies are applied here, so nothing downstream can write status/done or
 * status/ready for a plan that does not satisfy them.
 */
export function computeMutationDiff(input: MutationDiffInput): GroomingMutationDiff {
  const { plan, live, catalog } = input;
  const withheld: GroomingMutationDiff["withheld"] = {};
  let effective = plan;
  if (plan.verdict.actionability === "already_done") {
    const reasons = evaluateClosePolicy(plan, catalog);
    if (reasons.length > 0) {
      withheld.close = reasons;
      effective = withholdPlan(plan, "already_done close", reasons);
    }
  } else if (plan.mutations.status === "status/ready") {
    const reasons = evaluateReadyPolicy(plan, catalog);
    if (reasons.length > 0) {
      withheld.ready = reasons;
      effective = withholdPlan(plan, "ready promotion", reasons);
    }
  }

  // The decomposition is a separate, independent decision from the close and
  // ready promotions above: a plan that splits the issue into children is
  // withheld only when its own decomposition policy fails (a close in the
  // same plan, low confidence, or a material uncertainty), never because the
  // close or ready policy did.
  let children: DecompositionIntent | null =
    plan.decomposition.required && plan.decomposition.childBriefs.length > 0
      ? { briefs: plan.decomposition.childBriefs, reason: plan.decomposition.reason, parentSteps: plan.implementationBrief?.steps, confirmedSources: buildStepGrounding(catalog) }
      : null;
  if (children) {
    const reasons = evaluateDecompositionPolicy(plan, catalog);
    if (reasons.length > 0) {
      withheld.decomposition = reasons;
      children = null;
    }
  }

  const output = toGroomerOutput(effective, live.labels);
  const done = effective.verdict.actionability === "already_done";
  const labelsBefore = [...live.labels];
  // status/ready can only be the derived status of a plan whose readiness
  // held (the validator and the ready policy above both require it).
  const labelsAfter = withDerivedStatus(
    applyLabelChanges(labelsBefore, output.labelsToAdd, output.labelsToRemove),
    effective.mutations.status,
  );

  // The umbrella label is deliberately NOT part of labelsAfter (and so not of
  // the labels step): it is added by the children step, and only after every
  // child exists or is reused. The groomer selector excludes umbrella-labeled
  // issues from selection on every path — including a targeted re-groom by
  // issueNumber (which bypasses only the grooming-state exclusion, not the
  // umbrella one) — so landing the umbrella first would make a decomposition
  // that fails halfway un-reselectable, breaking "a partial create converges on
  // retry". The label we write is still folded into ApplyResult.labels below so
  // the freshness baseline and audit record it.
  // status/done lands only after the close succeeds, so a failed close
  // leaves the issue open with its previous status (still groomable),
  // never open with status/done (which the selector skips forever). An issue
  // that carried several statuses is collapsed to status/backlog here, so a
  // failed close cannot leave it with more than one.
  const liveStatuses = labelsBefore.filter((l) => l.startsWith("status/"));
  const withoutStatus = labelsAfter.filter((l) => !l.startsWith("status/"));
  const labelsStep = !done
    ? labelsAfter
    : liveStatuses.length > 1
      ? withDerivedStatus(labelsAfter, "status/backlog")
      : [...withoutStatus, ...liveStatuses];

  // Model text written to the issue never carries a live @-mention.
  const proposedTitle = output.proposedTitle !== undefined ? neutralizeMentions(output.proposedTitle) : undefined;
  const title =
    proposedTitle !== undefined && shouldRewriteTitle(live.title) && proposedTitle !== live.title ? proposedTitle : null;

  let body: string | null = null;
  let bodySkippedReason: string | null = null;
  let renderedBody = live.body ?? "";
  const parsed = parseManagedBody(live.body);
  if (!parsed.ok) {
    if (output.proposedBody !== undefined) bodySkippedReason = parsed.reason;
  } else if (!shouldEnrichBody(parsed.human)) {
    // Gate on the human-authored text only: the managed section was
    // derived from an earlier version of that text, so counting it would
    // freeze a stale enrichment in place after a human edit. When the
    // human text now carries all four sections, any managed section is
    // redundant enrichment for a superseded request: drop it (whether or
    // not the model proposed a replacement) instead of leaving the old
    // instructions alongside the complete human request.
    if (parsed.managed !== null) {
      const removed = removeManagedSection(parsed);
      if (removed !== renderedBody) renderedBody = removed;
    } else if (output.proposedBody !== undefined) {
      bodySkippedReason = "the body already carries all four implementation-instruction sections";
    }
  } else if (output.proposedBody !== undefined) {
    // A marker the model wrote into its enrichment is stripped before it
    // lands (like the comment's, below): a decomposition marker in
    // particular would otherwise be parsed as the children step's own
    // section — an embedded pair would have the model's text between it
    // replaced, an unpaired one would poison the body into a refusal.
    const enrichment = neutralizeMentions(output.proposedBody.replace(ANY_GROOMER_MARKER, ""));
    const rendered = renderManagedBody(parsed, enrichment);
    if (rendered !== renderedBody) renderedBody = rendered;
    else bodySkippedReason = "the managed section already holds this content";
  }

  // #1992 review: for ordinary implementation work (no decomposition
  // intent), the plan's acceptance criteria and setup/verification steps
  // must reach the issue a worker picks up — child rendering was their only
  // production consumer before. The section is Dispatch-rendered from the
  // validated plan like the decomposition section, so it lands regardless
  // of the human body's sparseness; the model's own enrichment above keeps
  // its sparseness gate. A brief without any #1992 field (a plan validated
  // under the previous contract) renders nothing, preserving its body.
  const stepsBrief = children === null && effective.verdict.actionability === "ready" ? effective.implementationBrief : null;
  const stepsMarkdown =
    stepsBrief && (stepsBrief.steps !== undefined || stepsBrief.setupStatus !== undefined)
      ? neutralizeMentions(renderImplementationStepsSection(stepsBrief, buildStepGrounding(catalog)).replace(ANY_GROOMER_MARKER, ""))
      : "";
  if (stepsMarkdown) {
    const parsedSteps = parseImplementationStepsBody(renderedBody);
    if (!parsedSteps.ok) {
      bodySkippedReason = [bodySkippedReason, `the implementation steps section write refused: ${parsedSteps.reason}`].filter(Boolean).join("; ");
    } else {
      const rendered = renderImplementationStepsBody(parsedSteps, stepsMarkdown);
      if (rendered !== renderedBody) {
        if (rendered.length > MAX_GITHUB_BODY_CHARS) {
          bodySkippedReason = [bodySkippedReason, `the implementation steps section write refused: body would exceed ${MAX_GITHUB_BODY_CHARS} characters`]
            .filter(Boolean)
            .join("; ");
        } else {
          renderedBody = rendered;
        }
      }
    }
  }
  if (renderedBody !== (live.body ?? "")) body = renderedBody;

  // The model's text never carries a Dispatch marker of its own.
  const rawComment = output.githubComment?.replace(ANY_GROOMER_MARKER, "").trim();
  const comment = rawComment ? neutralizeMentions(rawComment) : null;

  // The reason text the verdict persists (dispatch#1461), read from the
  // effective output: a withheld close or ready promotion lands as backlog
  // with its withheld rationale, and keys on the text it actually persists.
  // The run path may yet replace the backlog text with its own fallback
  // (run.ts's mark_not_ready fallback), which overrides this before the
  // application key is computed.
  const persistedReason =
    output.nextGroomingAction === "mark_needs_info"
      ? output.needsInfoReason || null
      : output.nextGroomingAction === "mark_blocked"
        ? output.blockedReason || null
        : output.nextGroomingAction === "mark_not_ready"
          ? output.notReadyReason || null
          : null;

  return {
    output,
    withheld,
    labelsBefore,
    labelsAfter,
    labelsStep,
    lane: output.lane.id,
    comment,
    title,
    body,
    bodyBefore: live.body,
    bodySkippedReason,
    close: done && live.state === "open" && inFlightStatus(live.labels) === null,
    persistedReason,
    children,
    releaseSignal: effective.releaseSignal ?? null,
  };
}

/**
 * Stable identity of one logical application: this repo and issue, the
 * evidence the plan was bound to, the plan schema version, and the
 * normalized mutation intent (the final state the diff writes).
 */
export function computeApplicationKey(input: {
  repoFullName: string;
  issueNumber: number;
  plan: GroomingPlan;
  diff: GroomingMutationDiff;
}): string {
  const { diff } = input;
  const canonical = {
    v: APPLICATION_KEY_VERSION,
    repo: input.repoFullName.toLowerCase(),
    issue: input.issueNumber,
    evidenceDigest: input.plan.evidence.evidenceDigest,
    planVersion: input.plan.schemaVersion,
    intent: {
      labels: [...new Set(diff.labelsAfter)].sort(),
      lane: diff.lane,
      comment: diff.comment,
      title: diff.title,
      body: diff.body,
      close: diff.close,
      // The persisted reason text is part of the intent (dispatch#1461): a
      // re-groom whose verdict reason changed must be applied, so the Issue
      // row carries the new text, not replayed with the stale one. The
      // verdict action rides along: it decides which field the reason is
      // persisted to (and the row's nextGroomingAction), so a verdict flip
      // that leaves the reason text identical is still a new application.
      reason: diff.persistedReason,
      action: diff.output.nextGroomingAction ?? null,
      // The persisted verdict summary is part of the intent (dispatch#1470):
      // it is written to the Issue row the same way the reason is (the run's
      // mutation path persists `output.summary` into `Issue.groomingSummary`,
      // and the board displays it), so a re-groom whose summary text changed
      // must be applied — the column carries the new text — rather than
      // replayed with the stale one. It carries the run's write-guard
      // normalization: an empty summary persists nothing (the column keeps
      // its previous text), so it keys as null.
      summary: diff.output.summary || null,
      // The release signal is part of the intent (dispatch#1481): a re-groom
      // that changes only release semantics is applied so the projection never
      // replays an obsolete signal; it rides the existing application key
      // rather than a second mechanism.
      releaseSignal: diff.releaseSignal,
      // The decomposition is part of the intent: its children are the stable
      // childBriefKeys, so a change to the split (or its withholding) changes
      // the application key. Sorted, because the brief order is not identity —
      // the same set of children in a different order is the same application.
      children: diff.children
        ? diff.children.briefs.map((brief) => childBriefKey(input.repoFullName, input.issueNumber, brief)).sort()
        : null,
    },
  };
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

// ─── Application ──────────────────────────────────────────────────────────────

/**
 * A step write that failed partway, carrying the partial result that did
 * complete (e.g. the children created before a later child's create threw) so
 * the failed step record — and a retry — can see and reuse it.
 */
export class PartialStepError extends Error {
  constructor(message: string, readonly partial: Partial<ApplyStepResult>) {
    super(message);
    this.name = "PartialStepError";
  }
}

export const APPLY_STEPS = ["labels", "comment", "content", "children", "close", "done_label"] as const;
export type ApplyStep = (typeof APPLY_STEPS)[number];

/**
 * - applied: written this attempt.
 * - replayed: already written by an earlier attempt of this key (recorded,
 *   or found on GitHub by its marker); not repeated.
 * - noop: live state already matches; nothing to write.
 * - skipped: deliberately not written (comment cooldown).
 * - failed: the write failed; later steps were not attempted.
 * - not_attempted: an earlier step failed.
 * - undone: written by an earlier attempt of this key and reversed by an
 *   operator undo; a later attempt writes it again instead of replaying it.
 */
export type ApplyStepStatus =
  | "applied"
  | "replayed"
  | "noop"
  | "skipped"
  | "held"
  | "failed"
  | "not_attempted"
  | "undone";

/** A created-or-reused child issue, auditable from the run and the parent. */
export interface ChildIssueLink {
  key: string;
  number: number;
  url: string;
}

/** The child issues a decomposition step created and reused this attempt. */
export interface AppliedChildIssues {
  created: ChildIssueLink[];
  reused: ChildIssueLink[];
}

export interface CommentPolicy {
  mode: "publish" | "hold";
  reason: string;
  detail: string;
}

export interface ApplyStepResult {
  status: ApplyStepStatus;
  detail?: string;
  error?: string;
  commentUrl?: string | null;
  at?: string;
  /** Children step: the child issues created and reused this attempt. */
  children?: AppliedChildIssues;
}

export type ApplySteps = Partial<Record<ApplyStep, ApplyStepResult>>;

/**
 * - applied: at least one write, no failure.
 * - noop: nothing needed writing.
 * - partial: some writes landed, a later one failed.
 * - failed: the first needed write failed; nothing landed.
 * - replayed: this key was already fully applied; nothing written.
 * - busy: another attempt claimed this key moments ago and has not finished;
 *   nothing written, so two attempts never apply the same plan at once.
 */
export type ApplyOutcome = "applied" | "noop" | "partial" | "failed" | "replayed" | "busy";

/**
 * An unfinished claim younger than this belongs to an attempt that may still
 * be running; an older one was abandoned (a crash) and may be resumed. Matches
 * the hosted groomer's issue lease TTL.
 */
export const ACTIVE_CLAIM_MS = 10 * 60 * 1000;

export interface ApplicationRecord {
  applicationKey: string;
  groomingRunId: string | null;
  status: string;
  steps: unknown;
  attempts: number;
  updatedAt?: Date | string | null;
}

/**
 * A GroomingChildClaim row, as the applier reads it: the stable child key and
 * the created child's number/URL once the creation has been recorded. A claim
 * whose childNumber is null means the creation write has not been recorded, so
 * re-creating it covers a crashed attempt — though a create whose response was
 * lost after GitHub accepted it can still duplicate, which the child body
 * marker exists to surface for manual discovery.
 */
export interface ChildClaimRecord {
  childKey: string;
  childNumber: number | null;
  childUrl: string | null;
  /**
   * The application that claimed this child (dispatch#1066); null for rows
   * written before the column existed (none in any deployed env). The resume
   * CAS (which serializes attempts while the prior application claim is fresh)
   * plus the single-replica confinement of the groomer make concurrent
   * same-key application attempts not expected, so a null claim under MY key
   * is my own abandoned create, not a concurrent holder.
   */
  applicationKey: string | null;
  /** When the claim row was last written; the prisma store returns it. */
  updatedAt?: Date | string | null;
  bodyHash?: string | null;
}

/** The three mutually exclusive persisted-reason columns on `Issue`. */
export type UndoReasonField = "needsInfoReason" | "blockedReason" | "notReadyReason";

/**
 * A landed mutation an undo snapshot covers (#1736). One `GroomingUndoSnapshot`
 * row per name per application: `labels` (recorded by the applier at its
 * confirmed GitHub write), `lane` and a per-column `reason:<column>` (recorded
 * by run.ts alongside the local Issue update that actually moved them).
 * A reason that moves between columns is two rows, so field identity is never
 * flattened away. Only the matching before/after pair is populated.
 */
export type UndoStepName = "labels" | "lane" | `reason:${UndoReasonField}`;

/** One typed before/after snapshot of a landed step. */
export interface UndoSnapshotRecord {
  stepName: UndoStepName;
  outcome: string;
  labelsBefore?: string[];
  labelsAfter?: string[];
  laneBefore?: string | null;
  laneAfter?: string | null;
  reasonBefore?: string | null;
  reasonAfter?: string | null;
}

/** The row fields shared by every snapshot writer (issue, key, provenance). */
export interface UndoSnapshotBase {
  applicationKey: string;
  groomingRunId: string;
  repoFullName: string;
  issueNumber: number;
  issueId: string;
  provenance: string;
}

/**
 * The full create payload for one snapshot row. Both writers (the applier's
 * store and run.ts's local-write transaction) map through this so the row
 * shape never drifts between them.
 */
export function undoSnapshotCreateData(
  base: UndoSnapshotBase,
  snapshot: UndoSnapshotRecord,
): Prisma.GroomingUndoSnapshotUncheckedCreateInput {
  return {
    applicationKey: base.applicationKey,
    groomingRunId: base.groomingRunId,
    repoFullName: base.repoFullName,
    issueNumber: base.issueNumber,
    issueId: base.issueId,
    provenance: base.provenance,
    stepName: snapshot.stepName,
    outcome: snapshot.outcome,
    labelsBefore: snapshot.labelsBefore ?? [],
    labelsAfter: snapshot.labelsAfter ?? [],
    laneBefore: snapshot.laneBefore ?? null,
    laneAfter: snapshot.laneAfter ?? null,
    reasonBefore: snapshot.reasonBefore ?? null,
    reasonAfter: snapshot.reasonAfter ?? null,
  };
}

/**
 * The update side of a snapshot coalesce: the after column of that step and
 * the outcome follow the latest confirmed landing; the undo target stays the
 * *original* pre-state, so a retry of the same application key (which can land
 * more after an earlier partial — e.g. the close step's final label set) never
 * rewrites `before`, never leaves a stale `after` behind, and never reports a
 * step `partial` after a later attempt of the same key landed it fully.
 * Coalescing on the after side is only sound while the retry actually
 * continues the stored landing (see `undoSnapshotCoalesces`); the `labels`
 * dimension is bound by construction — the application key hashes the
 * evidence digest, so maintainer label movement between attempts of one key
 * produces a different key and a different row.
 */
export function undoSnapshotAfterData(snapshot: UndoSnapshotRecord): Prisma.GroomingUndoSnapshotUncheckedUpdateInput {
  if (snapshot.stepName === "labels") return { outcome: snapshot.outcome, labelsAfter: snapshot.labelsAfter ?? [] };
  if (snapshot.stepName === "lane") return { outcome: snapshot.outcome, laneAfter: snapshot.laneAfter ?? null };
  return { outcome: snapshot.outcome, reasonAfter: snapshot.reasonAfter ?? null };
}

/** The stored-row columns the continuity check reads. */
export interface StoredUndoSnapshotContinuation {
  provenance: string;
  laneAfter: string | null;
  reasonAfter: string | null;
  invalidated: boolean;
  groomingRunId: string | null;
}

/**
 * Whether a stored same-key snapshot row may absorb this lane/reason landing
 * (#1770 review). Three conditions, all required:
 *
 * 1. The row is not a tombstone. A tombstone means undo for this
 *    key+dimension was permanently invalidated; it is never re-absorbed and
 *    the dimension is never re-recorded under the same key.
 * 2. The row is receipt-current: its `groomingRunId` is the run that most
 *    recently landed a step for this application key. Absence of a tombstone
 *    cannot distinguish "continuous" from "tombstone write failed" — a
 *    discontinuous landing whose invalidation write also failed would
 *    otherwise leave a row whose after side still matches the live value and
 *    whose continuity check passes again on the next attempt. The landing
 *    receipt is a `GroomingRun` row written by the ordinary groomer path,
 *    independent of the snapshot store, so a retained stale row stays
 *    provably non-coalescible across retries and partial store failures.
 * 3. Continuity: the row's after side equals the value this write actually
 *    replaces (read under the Issue row lock) and the provenance matches.
 *    Lane and reason columns are local-only — unlike `labels` they are
 *    invisible to the application key's evidence digest — so an intervening
 *    maintainer write CAN land under the same key; when it does, the stored
 *    undo target is obsolete and the honest answer is that undo for that
 *    dimension is unavailable, never a coalesced row that silently drops the
 *    intervening decision.
 */
export function undoSnapshotCoalesces(
  stored: StoredUndoSnapshotContinuation,
  snapshot: UndoSnapshotRecord,
  provenance: string,
  latestLandingRunId: string | null,
): boolean {
  if (stored.invalidated) return false;
  if (stored.provenance !== provenance) return false;
  if (latestLandingRunId === null || stored.groomingRunId !== latestLandingRunId) return false;
  const actualBefore = snapshot.stepName === "lane" ? snapshot.laneBefore ?? null : snapshot.reasonBefore ?? null;
  const storedAfter = snapshot.stepName === "lane" ? stored.laneAfter ?? null : stored.reasonAfter ?? null;
  return storedAfter === actualBefore;
}

/**
 * The consumability contract for a stored undo snapshot (#1770 review): a
 * future undo may consume a row only when it is not tombstoned AND its
 * `groomingRunId` names the run that most recently landed a step for this
 * application key. A row whose landing run is no longer the key's latest
 * describes a pre-state an intervening write already replaced — the inverse
 * would skip that decision — so it must be treated as unavailable, even when
 * its after side happens to equal the live value again. A consumer must also
 * check the row's after side against the current live value: this contract
 * retires rows across landings, not across operator edits made after the
 * latest landing.
 */
export function undoSnapshotIsConsumable(
  stored: { invalidated: boolean; groomingRunId: string | null },
  latestLandingRunId: string | null,
): boolean {
  if (stored.invalidated) return false;
  return latestLandingRunId !== null && stored.groomingRunId === latestLandingRunId;
}

/**
 * The next landing stamp for an application key (#1770 review). Landings
 * serialize behind the Issue row lock, but two can still share a wall-clock
 * millisecond. When the key's newest stamp is not older than `nowMs`, advance
 * one millisecond past it instead, so every landing carries a strictly later
 * stamp and receipt ordering never faces a tie.
 */
export function nextLandingStamp(nowMs: number, prevLandedAtMs: number | null): Date {
  if (prevLandedAtMs !== null && prevLandedAtMs >= nowMs) return new Date(prevLandedAtMs + 1);
  return new Date(nowMs);
}

/**
 * The key's latest landing receipt (#1770 review). Rows arrive ordered by
 * landing stamp, newest first. A stamp collision leaves the landing order
 * unrecoverable: when the two newest stamps are equal, return null so every
 * consumer fails closed instead of coalescing into — or retiring — the row of
 * a run that is not provably the latest.
 */
export function resolveLatestLandingRunId(
  landed: ReadonlyArray<{ id: string; undoLandedAt: Date | null }>,
): string | null {
  const [newest, runnerUp] = landed;
  if (!newest) return null;
  const newestAt = newest.undoLandedAt?.getTime();
  const runnerUpAt = runnerUp?.undoLandedAt?.getTime();
  if (newestAt !== undefined && runnerUpAt !== undefined && newestAt === runnerUpAt) return null;
  return newest.id;
}

/**
 * What an undo hands back to the application key when it releases the lock
 * (dispatch#1738): the status the key returns to, and — for an undo that
 * reversed the mutation — the recorded steps that must no longer claim the
 * reversed write landed.
 */
export interface UndoApplicationRelease {
  /** The status the key returns to: its pre-undo status, or `undone`. */
  status: string;
  /** The recorded steps, when the undo changed what the row claims landed. */
  steps?: ApplySteps;
}

export interface ApplicationStore {
  /** The record for a key, if one exists. Read-only (dry runs use it). */
  find(applicationKey: string): Promise<ApplicationRecord | null>;
  /** Claim the key. `existing` is the prior record when the key was already claimed. */
  claim(input: {
    applicationKey: string;
    issueId: string;
    groomingRunId: string;
    repoFullName: string;
    issueNumber: number;
  }): Promise<{ existing: ApplicationRecord | null }>;
  save(applicationKey: string, data: { status: string; steps: ApplySteps }): Promise<void>;
  /**
   * Take over an unfinished claim, atomically: succeeds only if the record is
   * still as `seen` (same status and attempt count), so of two attempts
   * resuming the same abandoned claim exactly one proceeds.
   */
  resume(applicationKey: string, seen: ApplicationRecord): Promise<boolean>;
  /**
   * Take the undo lock for a key, atomically (dispatch#1738): succeeds only if
   * the record is still as `seen` (same status and attempt count), so of two
   * concurrent undo attempts exactly one proceeds. On success the key is held
   * `in_progress` — the state an application attempt reads as busy, so a
   * concurrent grooming attempt is refused instead of racing the undo.
   */
  claimUndo(applicationKey: string, seen: ApplicationRecord): Promise<boolean>;
  /**
   * Release the undo lock, restoring the key's pre-undo status — or the status
   * that records a reversed mutation — fenced to the attempt version the
   * undo's own `claimUndo` took (`claimUndo` increments `attempts`, so the
   * holder knows it exactly). A successor that claimed the key in the
   * meantime (its CAS bumped `attempts`, or its `save` moved the status)
   * matches nothing here, so a stale undo never overwrites the successor's
   * state.
   */
  releaseUndo(applicationKey: string, release: UndoApplicationRelease, heldAttempts: number): Promise<void>;
  /** Whether a hosted-groomer comment was recorded on this issue since `since`. */
  hasRecentComment(issueId: string, since: Date): Promise<boolean>;
  /**
   * Claim a child key, atomically (dispatch#1066). `existing` is the prior
   * claim when the child was already created, so a retry reuses it rather than
   * creating a second child. `applicationKey` is recorded on a new claim so a
   * same-key retry can tell its own abandoned create apart from a fresh
   * claim held by a DIFFERENT application.
   */
  claimChild(input: {
    childKey: string;
    parentIssueId: string;
    repoFullName: string;
    parentNumber: number;
    title: string;
    applicationKey: string;
  }): Promise<{ existing: ChildClaimRecord | null }>;
  /** Record the created child's number/URL, or refresh its body hash, on its claim. */
  saveChild(childKey: string, data: { childNumber?: number; childUrl?: string; bodyHash?: string }): Promise<void>;
  /**
   * Persist a parent's decomposition state and its audit entry (dispatch#1066),
   * sharing the operator route's persistence path.
   */
  setDecompositionState(input: {
    issue: { id: string; labels: readonly string[] };
    repoFullName: string;
    issueNumber: number;
    actor: string;
    decomposed: boolean;
    note: string | null;
    followUpUrls: string[];
  }): Promise<void>;
  /**
   * Persist typed before/after snapshots for the landed steps of an
   * `applied`/`partial` application (#1736). Upsert keyed by application key
   * plus step: a re-apply refreshes the after side and outcome only, so
   * `before` stays the original pre-state even when a retry lands more after
   * an earlier partial. Best-effort at the call site — a failure never undoes
   * a write that already landed. The applier records only its own `labels`
   * write, whose key binds the evidence digest, so same-key coalescing cannot
   * absorb a maintainer label move; the local-only `lane`/`reason` dimensions
   * are recorded by run.ts at the Issue update that lands them, behind the
   * continuity check in `undoSnapshotCoalesces`. This upsert never reads
   * `invalidated`: tombstones are a lane/reason rule, and a consumer of any
   * dimension gates on `undoSnapshotIsConsumable` regardless.
   */
  recordUndoSnapshots(input: UndoSnapshotBase & { snapshots: UndoSnapshotRecord[] }): Promise<void>;
}

export interface ApplierGitHub {
  updateLabels(repoFullName: string, issueNumber: number, labels: string[]): Promise<void>;
  addComment(repoFullName: string, issueNumber: number, body: string): Promise<{ url: string | null }>;
  updateTitleAndBody(repoFullName: string, issueNumber: number, fields: { title?: string; body?: string | null }): Promise<void>;
  closeIssue(repoFullName: string, issueNumber: number): Promise<void>;
  /** Newest first; used to find a comment that landed before its write reported success. */
  fetchRecentComments(repoFullName: string, issueNumber: number, max: number): Promise<LiveComment[]>;
  /** Open a new issue (a decomposition child); returns its number and URL. */
  createIssue(repoFullName: string, input: { title: string; body: string; labels?: string[] }): Promise<{ number: number; url: string }>;
  /** The live body of an issue, for comparing before overwriting a reused child's body. */
  fetchIssueBody(repoFullName: string, issueNumber: number): Promise<string | null>;
  /** Add a single label to the issue (the children step's umbrella). */
  addLabel(repoFullName: string, issueNumber: number, label: string): Promise<void>;
}

export interface ApplyInput {
  repoFullName: string;
  issueNumber: number;
  issueId: string;
  /** The parent issue's URL, so a child body can link back to it. */
  parentUrl: string;
  groomingRunId: string;
  applicationKey: string;
  diff: GroomingMutationDiff;
  /** Comments re-read by the preconditions, newest first. */
  recentComments: LiveComment[];
  force: boolean;
  commentCooldownHours: number;
  /** Undefined means publish. A hold is persisted under the stable application key. */
  commentPolicy?: CommentPolicy;
  /** Provenance discriminator written on the label snapshot row (#1736). */
  provenance?: string;
  now?: () => Date;
}

export interface ApplyResult {
  outcome: ApplyOutcome;
  steps: ApplySteps;
  /** The run that first claimed this key, when it was not this run. */
  claimedByRunId: string | null;
  commentUrl: string | null;
  /**
   * Replay-only: when the applied record was last written (its finalize save),
   * so the caller can order this application against issue writes that landed
   * after it — e.g. a release-signal projection a newer application already
   * owns. Null when the store does not expose a timestamp.
   */
  appliedRecordedAt: string | null;
  /** Labels on GitHub after this attempt, as far as the recorded steps show. */
  labels: string[];
  /** Child issues created or reused this attempt, in brief order. */
  children: ChildIssueLink[];
  title: string | null;
  body: string | null;
  closed: boolean;
  failure: { step: ApplyStep; error: string } | null;
}

export function readSteps(value: unknown): ApplySteps {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const steps: ApplySteps = {};
  for (const step of APPLY_STEPS) {
    const entry = (value as Record<string, unknown>)[step];
    if (entry && typeof entry === "object" && typeof (entry as ApplyStepResult).status === "string") {
      steps[step] = entry as ApplyStepResult;
    }
  }
  return steps;
}

function landed(result: ApplyStepResult | undefined): boolean {
  return result?.status === "applied" || result?.status === "replayed";
}

// The status a completed undo leaves behind, shared with the read-side run view.
export { UNDONE_APPLICATION_STATUS } from "./application-status";

/**
 * The recorded steps of an application whose label write an operator undo
 * reversed (dispatch#1738): the label step is no longer landed, so a later
 * same-key application writes the labels again instead of replaying them.
 * Every other recorded step stays landed — the undo reverses the labels, not
 * the comment or the content enrichment, so those are never written twice.
 */
export function undoneApplicationSteps(steps: unknown): ApplySteps {
  const recorded = readSteps(steps);
  if (!recorded.labels || !landed(recorded.labels)) return recorded;
  return { ...recorded, labels: { ...recorded.labels, status: "undone" } };
}

export interface CommentGateInput {
  applicationKey: string;
  /** The prior application's recorded comment step, if any. */
  priorComment: ApplyStepResult | undefined;
  /** Comments re-read by the preconditions, newest first. */
  recentComments: LiveComment[];
  commentPolicy?: CommentPolicy;
  force: boolean;
  commentCooldownHours: number;
  issueId: string;
  hasRecentComment(issueId: string, since: Date): Promise<boolean>;
  now?: () => Date;
}

/**
 * The one comment-eligibility decision both the write path and the observe
 * disposition (#1542) share, so observe always reports what auto would have
 * done: this application's comment already on GitHub or recorded as landed
 * replays, the reply gate (or a prior hold) holds it, a groomer comment
 * inside the cooldown skips it, and otherwise auto would post. Returns the
 * step result to record without writing, or null when the comment would be
 * posted. The landed-prior branch is only reached by observe callers; the
 * write path replays a landed prior through its own step runner.
 */
export async function resolveCommentGate(input: CommentGateInput): Promise<ApplyStepResult | null> {
  if (landed(input.priorComment)) {
    return { ...input.priorComment!, status: "replayed" };
  }
  const own = input.recentComments.find((c) => groomerCommentKey(c) === input.applicationKey);
  if (own) {
    return { status: "replayed", detail: "already posted for this application", commentUrl: own.url };
  }
  if (input.priorComment?.status === "held") {
    return input.priorComment;
  }
  if (input.commentPolicy?.mode === "hold") {
    return { status: "held", detail: `pending_approval:${input.commentPolicy.reason}` };
  }
  if (!input.force && input.commentCooldownHours > 0) {
    const now = input.now ?? (() => new Date());
    const since = new Date(now().getTime() - input.commentCooldownHours * 60 * 60 * 1000);
    const markedRecently = input.recentComments.some((c) => {
      const at = Date.parse(c.createdAt);
      return groomerCommentKey(c) !== null && Number.isFinite(at) && at >= since.getTime();
    });
    if (markedRecently || (await input.hasRecentComment(input.issueId, since))) {
      return { status: "skipped", detail: "cooldown" };
    }
  }
  return null;
}

/** The comment body with its marker, within GitHub's comment cap. */
export function commentBodyWithMarker(comment: string, applicationKey: string): string {
  const marker = commentMarker(applicationKey);
  const room = MAX_GITHUB_COMMENT_CHARS - marker.length - 2;
  return `${comment.slice(0, room)}\n\n${marker}`;
}

/** Whether adding Dispatch's marker would force an approved comment to be truncated. */
export function willExceedCommentCap(comment: string, applicationKey: string): boolean {
  return comment.length + 2 + commentMarker(applicationKey).length > MAX_GITHUB_COMMENT_CHARS;
}

/** Post once, resolving ambiguous failures through the canonical application marker. */
export async function postCommentIdempotently(
  github: Pick<ApplierGitHub, "addComment" | "fetchRecentComments">,
  input: { repoFullName: string; issueNumber: number; applicationKey: string; comment: string },
): Promise<{ url: string | null }> {
  const body = commentBodyWithMarker(input.comment, input.applicationKey);
  try {
    return await github.addComment(input.repoFullName, input.issueNumber, body);
  } catch (first) {
    let found: LiveComment | undefined;
    try {
      found = (await github.fetchRecentComments(input.repoFullName, input.issueNumber, 10)).find(
        (comment) => groomerCommentKey(comment) === input.applicationKey,
      );
    } catch {
      throw first;
    }
    if (found) return { url: found.url };
    try {
      return await github.addComment(input.repoFullName, input.issueNumber, body);
    } catch {
      throw first;
    }
  }
}

/**
 * The label-set before/after snapshot for a landed application (#1736): a row
 * only when the final landed set differs from the set the run read. The applier
 * owns this because it is the only writer that sees the label set land (its own
 * GitHub write). The lane and reason dimensions live on the Issue row and are
 * written by run.ts, so run.ts records them at that write (see
 * `buildIssueUndoSnapshots`), never from a selection-time guess. `outcome` is
 * the application outcome at record time — `partial` when a later step failed,
 * so the row never claims a fully applied landing the application did not have.
 */
export function buildUndoSnapshots(
  diff: GroomingMutationDiff,
  landedLabels: string[],
  outcome: ApplyOutcome,
): UndoSnapshotRecord[] {
  if (sameLabelSet(diff.labelsBefore, landedLabels)) return [];
  return [
    {
      stepName: "labels",
      outcome,
      labelsBefore: [...diff.labelsBefore],
      labelsAfter: [...landedLabels],
    },
  ];
}

function childBodyHash(body: string): string {
  return createHash("sha256").update(body).digest("hex");
}

/**
 * Apply a diff under its application key. Never throws for a GitHub write
 * failure: the failure is recorded on its step and later steps are not
 * attempted. Store failures while recording progress are logged and do not
 * undo a write that already landed.
 */
export async function applyGroomingMutations(
  input: ApplyInput,
  github: ApplierGitHub,
  store: ApplicationStore,
): Promise<ApplyResult> {
  const now = input.now ?? (() => new Date());
  const { diff, repoFullName, issueNumber, applicationKey } = input;
  const { existing } = await store.claim({
    applicationKey,
    issueId: input.issueId,
    groomingRunId: input.groomingRunId,
    repoFullName,
    issueNumber,
  });
  const prior = readSteps(existing?.steps);
  const claimedByRunId = existing && existing.groomingRunId !== input.groomingRunId ? existing.groomingRunId : null;
  const nothing = {
    claimedByRunId,
    commentUrl: null,
    appliedRecordedAt: null as string | null,
    labels: diff.labelsBefore,
    children: [] as ChildIssueLink[],
    title: null,
    body: null,
    closed: false,
    failure: null,
  };

  if (existing && existing.status !== "applied") {
    const updatedAt = existing.updatedAt ? new Date(existing.updatedAt).getTime() : NaN;
    if (existing.status === "in_progress" && Number.isFinite(updatedAt) && now().getTime() - updatedAt < ACTIVE_CLAIM_MS) {
      return { outcome: "busy", steps: prior, ...nothing };
    }
    if (!(await store.resume(applicationKey, existing))) {
      return { outcome: "busy", steps: prior, ...nothing };
    }
  }

  if (existing?.status === "applied") {
    const commentUrl = prior.comment?.commentUrl ?? null;
    // A replay surfaces the children an earlier attempt created or reused.
    const children = prior.children?.children
      ? [...prior.children.children.created, ...prior.children.children.reused]
      : [];
    return {
      outcome: "replayed",
      steps: Object.fromEntries(
        Object.entries(prior).map(([step, result]) => [
          step,
          landed(result) ? { ...result, status: "replayed" as const } : result,
        ]),
      ) as ApplySteps,
      ...nothing,
      commentUrl,
      children,
      appliedRecordedAt: existing.updatedAt ? new Date(existing.updatedAt).toISOString() : null,
    };
  }

  const steps: ApplySteps = {};
  let failure: ApplyResult["failure"] = null;
  let commentUrl: string | null = null;
  let labels = diff.labelsBefore;
  let appliedChildren: ChildIssueLink[] = [];

  const persist = async (status: string) => {
    try {
      await store.save(applicationKey, { status, steps });
    } catch (err) {
      console.warn(`[groomer] ${repoFullName}#${issueNumber}: failed to record application progress:`, err);
    }
  };

  const run = async (
    step: ApplyStep,
    needed: boolean,
    write: () => Promise<Omit<ApplyStepResult, "at" | "status"> | void>,
    noopDetail?: string,
  ): Promise<void> => {
    if (landed(prior[step])) {
      steps[step] = { ...prior[step]!, status: "replayed" };
      if (step === "comment") commentUrl = prior.comment?.commentUrl ?? null;
      // A replayed children step surfaces its links in the result, the same
      // as the full-replay path.
      if (step === "children" && prior.children?.children) {
        appliedChildren = [...prior.children.children.created, ...prior.children.children.reused];
      }
      return;
    }
    if (failure) {
      steps[step] = { status: "not_attempted", detail: `halted after ${failure.step} failed` };
      return;
    }
    if (!needed) {
      steps[step] = { status: "noop", ...(noopDetail ? { detail: noopDetail } : {}) };
      return;
    }
    try {
      const result = await write();
      steps[step] = { status: "applied", ...(result ?? {}), at: now().toISOString() };
    } catch (err) {
      const error = errorMessage(err);
      // A PartialStepError carries the partial result that completed (e.g. the
      // children created before a later create threw), so the failed step
      // record — and a retry — can see and reuse it.
      steps[step] = {
        status: "failed",
        error,
        ...(err instanceof PartialStepError ? err.partial : {}),
        at: now().toISOString(),
      };
      failure = { step, error };
      console.error(`[groomer] ${repoFullName}#${issueNumber}: ${step} failed; later steps not attempted:`, err);
    }
    await persist("in_progress");
  };

  // 1. Labels (status, priority, type). The lowest-impact write, and the one
  //    every later step depends on.
  await run("labels", !sameLabelSet(diff.labelsStep, diff.labelsBefore), async () => {
    await github.updateLabels(repoFullName, issueNumber, diff.labelsStep);
    labels = diff.labelsStep;
  }, "labels already match");

  // 2. Comment. A comment carrying this key's marker is already this
  //    application's comment; a groomer comment inside the cooldown window
  //    (recorded on a run, or found on GitHub by its marker) suppresses a new one.
  //    The eligibility decision is shared with the observe disposition
  //    (resolveCommentGate, #1542) so both paths always agree.
  let commentDecision: ApplyStepResult | null = null;
  if (!failure && !landed(prior.comment) && diff.comment) {
    commentDecision = await resolveCommentGate({
      applicationKey,
      priorComment: prior.comment,
      recentComments: input.recentComments,
      commentPolicy: input.commentPolicy,
      force: input.force,
      commentCooldownHours: input.commentCooldownHours,
      issueId: input.issueId,
      hasRecentComment: (issueId, since) => store.hasRecentComment(issueId, since),
      now: input.now,
    });
  }
  if (commentDecision) {
    steps.comment = commentDecision;
    if (commentDecision.status === "replayed" && commentDecision.commentUrl) {
      commentUrl = commentDecision.commentUrl;
    }
    await persist("in_progress");
  } else {
    await run("comment", diff.comment !== null, async () => {
      const posted = await postCommentIdempotently(github, {
        repoFullName,
        issueNumber,
        applicationKey,
        comment: diff.comment!,
      });
      commentUrl = posted.url ?? null;
      return { commentUrl };
    }, "no comment in the plan");
  }

  // 3. Title and body, in one write. The body change only ever replaces the
  //    Dispatch-managed section; the title only replaces a bad title.
  const fields: { title?: string; body?: string } = {};
  if (diff.title !== null) fields.title = diff.title;
  if (diff.body !== null) fields.body = diff.body;
  await run("content", Object.keys(fields).length > 0, async () => {
    await github.updateTitleAndBody(repoFullName, issueNumber, fields);
    return { detail: Object.keys(fields).join("+") };
  }, diff.bodySkippedReason ?? "title and body unchanged");

  // 4. Children (dispatch#1066): one bounded child issue per brief. Creation
  //    is idempotent through the GroomingChildClaim keyed by the childBriefKey
  //    (a retry reuses a created child and creates only the missing ones). Only
  //    after every child exists or is reused does this step record the parent's
  //    decomposition state with the child URLs as the follow-ups, and only then
  //    add the umbrella label (an additive write) last. The umbrella lands last
  //    — after the state write — so a decomposition that fails mid-create, or
  //    whose state write fails, leaves the parent still re-selectable (the
  //    selector excludes umbrella issues) and converges on retry. It lands
  //    before the close, so a close is never applied on top of a decomposition
  //    that failed to land.
  const children = diff.children;
  // The body the children step starts from: the post-content body when the
  // content step has a write (the managed enrichment section, if it lands),
  // the live body as diffed otherwise. `childrenFinalBody` records what the
  // step's section write leaves the body as (the unchanged body when the
  // write is refused or a no-op), so the result can report the real
  // post-apply body for the freshness baseline.
  const baseBody = diff.body !== null ? diff.body : (diff.bodyBefore ?? "");
  const liveUnchangedBody = diff.body !== null ? diff.body : diff.bodyBefore;
  let childrenFinalBody: string | null = null;
  await run(
    "children",
    children !== null,
    async () => {
      if (children === null) return;
      const parentTarget: ChildIssueTarget = { repoFullName, number: issueNumber, url: input.parentUrl };
      const created: ChildIssueLink[] = [];
      const reused: ChildIssueLink[] = [];
      let refreshed = 0;
      let refused = 0;
      const links: ChildIssueLink[] = [];
      try {
        for (const brief of children.briefs) {
          const childKey = childBriefKey(repoFullName, issueNumber, brief);
          const { existing } = await store.claimChild({
            childKey,
            parentIssueId: input.issueId,
            repoFullName,
            parentNumber: issueNumber,
            title: brief.title,
            applicationKey: input.applicationKey,
          });
          if (existing && existing.childNumber !== null && existing.childUrl !== null) {
            // An earlier attempt already created this child.
            const link: ChildIssueLink = { key: childKey, number: existing.childNumber, url: existing.childUrl };
            reused.push(link);
            links.push(link);
            const rendered = renderChildIssueBody({
              brief,
              parent: parentTarget,
              decompositionReason: children.reason,
              childKey,
              parentSteps: children.parentSteps,
              confirmedSources: children.confirmedSources,
            });
            const hash = childBodyHash(rendered);
            if (existing.bodyHash !== hash) {
              // Refresh only when the live body still equals the body this
              // applier last wrote: a human edit since then — or a legacy
              // claim with no recorded hash, where the last write cannot be
              // proven — means the live body is not ours to overwrite. A
              // thrown read fails the step before any decomposition state or
              // umbrella lands (retryable); a readable null body is not
              // proven ours, so it refuses like a human edit. The write is
              // bracketed by a re-read before it and a verification after
              // it, so a body changed at any observed point refuses and an
              // unverified write never records a new hash.
              const liveBody = await github.fetchIssueBody(repoFullName, existing.childNumber);
              if (liveBody === rendered) {
                // Already current (a legacy claim whose body was never
                // hashed): record the hash so later comparisons can prove it.
                await store.saveChild(childKey, { bodyHash: hash });
              } else if (
                typeof existing.bodyHash === "string" &&
                liveBody !== null &&
                childBodyHash(liveBody) === existing.bodyHash
              ) {
                // The GitHub issues API offers no conditional update, so the
                // guard re-reads immediately before the write: a body changed
                // since the first read refuses instead of being overwritten.
                // The remaining window is the PATCH call itself, which no
                // client-side check can close.
                const liveBeforeWrite = await github.fetchIssueBody(repoFullName, existing.childNumber);
                if (liveBeforeWrite !== liveBody) {
                  refused += 1;
                } else {
                  await github.updateTitleAndBody(repoFullName, existing.childNumber, { body: rendered });
                  // Verify the write landed as written: a body that differs
                  // afterwards was changed by someone else since our write,
                  // so the new hash is not proven to be the applier's last
                  // write and is not recorded (fail closed; a later run
                  // re-checks and refuses or heals). A thrown read fails the
                  // step retryably, like the first read.
                  const liveAfterWrite = await github.fetchIssueBody(repoFullName, existing.childNumber);
                  if (liveAfterWrite === rendered) {
                    await store.saveChild(childKey, { bodyHash: hash });
                    refreshed += 1;
                  } else {
                    refused += 1;
                  }
                }
              } else {
                refused += 1;
              }
            }
          } else {
            // A null claim under a DIFFERENT application key with a fresh
            // updatedAt is held by another in-flight attempt claiming the same
            // child; do not create a duplicate on top of it. A null claim under
            // THIS key is my own abandoned create: the GroomingApplication
            // resume CAS (which serializes attempts only while the prior
            // application claim is fresh) plus the single-replica confinement
            // of the groomer make concurrent same-key application attempts not
            // expected, so creating on top of it is how an immediate same-key
            // retry converges. A row with no applicationKey (none exists in any
            // deployed env; the migration ships with the feature) is not mine,
            // so a fresh one is a foreign holder.
            const heldAt = existing?.updatedAt ? new Date(existing.updatedAt).getTime() : NaN;
            if (
              existing &&
              existing.childNumber === null &&
              existing.applicationKey !== input.applicationKey &&
              Number.isFinite(heldAt) &&
              now().getTime() - heldAt < ACTIVE_CLAIM_MS
            ) {
              throw new Error(`child claim ${childKey} is held by another in-flight attempt`);
            }
            const body = renderChildIssueBody({
              brief,
              parent: parentTarget,
              decompositionReason: children.reason,
              childKey,
              parentSteps: children.parentSteps,
              confirmedSources: children.confirmedSources,
            });
            const issue = await github.createIssue(repoFullName, {
              title: brief.title,
              body,
              labels: [...CHILD_ISSUE_LABELS],
            });
            await store.saveChild(childKey, { childNumber: issue.number, childUrl: issue.url, bodyHash: childBodyHash(body) });
            const link: ChildIssueLink = { key: childKey, number: issue.number, url: issue.url };
            created.push(link);
            links.push(link);
          }
        }
        appliedChildren = links;
        // Record the decomposition state with the parent's label set at the
        // moment of the state write (labelsAfter — the umbrella genuinely is
        // not on the issue yet) and the child URLs, BEFORE the umbrella add:
        // a failure here — like a failed child create above — must leave the
        // parent still re-selectable, so the umbrella, which removes it from
        // every selection path, is the step's final write. The audit entry
        // records labels at state-write time; the umbrella add lands
        // afterwards and its own success/failure is visible on the children
        // step record and the run's groom audit, so the entry never claims a
        // label that has not landed.
        await store.setDecompositionState({
          issue: { id: input.issueId, labels: diff.labelsAfter },
          repoFullName,
          issueNumber,
          actor: "hosted-groomer",
          decomposed: true,
          note: children.reason,
          followUpUrls: links.map((child) => child.url),
        });
        // The managed decomposition section: one section in the parent's body
        // listing the children this decomposition created or reused. It
        // renders into the body as it stands after the content step, so the
        // managed enrichment section and this one coexist, each parsed and
        // rendered independently. A failed write here throws like a failed
        // child create above, so the umbrella never lands on a decomposition
        // whose section write failed, and a retry converges; a body whose
        // markers a human edit broke is refused, not guessed at, and a
        // rendered body that would exceed GitHub's body cap is refused
        // likewise (the write would fail on every retry, and the umbrella
        // would never land) — in either case the children, the state and the
        // umbrella still land.
        // The step's detail carries the created/reused counts plus the
        // section outcome (written, unchanged, or refused with the reason),
        // so the run record shows what the body write did without re-reading
        // the issue.
        let detail = `${created.length} created, ${reused.length} reused`;
        if (refreshed > 0) detail += `; ${refreshed} child body refreshed`;
        if (refused > 0) detail += `; ${refused} child body refresh refused (live body not proven to be the applier's last write)`;
        const parsedSection = parseDecompositionBody(baseBody);
        if (!parsedSection.ok) {
          detail += `; decomposition section write refused: ${parsedSection.reason}`;
          childrenFinalBody = liveUnchangedBody;
        } else {
          const rendered = renderDecompositionBody(parsedSection, renderDecompositionSection(links));
          if (rendered !== baseBody) {
            if (rendered.length > MAX_GITHUB_BODY_CHARS) {
              detail += `; decomposition section write refused: body would exceed ${MAX_GITHUB_BODY_CHARS} characters`;
              childrenFinalBody = liveUnchangedBody;
            } else {
              await github.updateTitleAndBody(repoFullName, issueNumber, { body: rendered });
              childrenFinalBody = rendered;
              detail += "; decomposition section written";
            }
          } else {
            childrenFinalBody = liveUnchangedBody;
            detail += "; decomposition section unchanged";
          }
        }
        // The umbrella lands last, now that every child exists or is reused,
        // the decomposition state is recorded and the section is written or
        // refused; a failed create, a failed state write or a failed section
        // write throws before this line, so a partial decomposition never
        // lands the umbrella.
        await github.addLabel(repoFullName, issueNumber, UMBRELLA_LABEL);
        return { children: { created, reused }, detail };
      } catch (err) {
        // Carry what completed so far so the failed step record (and a retry)
        // can see the children that did land.
        throw new PartialStepError(errorMessage(err), { children: { created, reused } });
      }
    },
    "no decomposition in the plan",
  );

  // 5. Close, the highest-impact write, only after everything above landed.
  await run("close", diff.close, async () => {
    await github.closeIssue(repoFullName, issueNumber);
  }, "no close in the plan");

  // 6. status/done, only once the issue is actually closed.
  const closed = landed(steps.close);
  await run(
    "done_label",
    closed && !sameLabelSet(diff.labelsAfter, diff.labelsStep),
    async () => {
      await github.updateLabels(repoFullName, issueNumber, diff.labelsAfter);
    },
    "no status change after close",
  );

  if (landed(steps.labels)) labels = diff.labelsStep;
  if (landed(steps.done_label)) labels = diff.labelsAfter;
  // The children step writes the umbrella additively (it is not part of
  // diff.labelsAfter), so fold in the label we actually wrote. A union with the
  // current set (not a reset to diff.labelsAfter) keeps whatever the labels /
  // done-label step landed while adding the umbrella the children step wrote.
  if (landed(steps.children)) labels = [...new Set([...labels, UMBRELLA_LABEL])];

  const wrote = APPLY_STEPS.some((step) => steps[step]?.status === "applied" || steps[step]?.status === "replayed");
  const outcome: ApplyOutcome = failure ? (wrote ? "partial" : "failed") : wrote ? "applied" : "noop";
  await persist(failure ? (wrote ? "partial" : "failed") : "applied");

  // The label-set undo snapshot (#1736), recorded only for an application whose
  // label write actually landed (`applied` or `partial`) — never a noop, a
  // failed write, a replay, or a dry-run/observe plan (run.ts returns before
  // reaching this function in those modes). The lane and reason dimensions are
  // Issue-row columns written by run.ts, which records them atomically with
  // that write; the applier never claims them. Best-effort: a store failure is
  // logged, never allowed to undo a landed write.
  if (outcome === "applied" || outcome === "partial") {
    const snapshots = buildUndoSnapshots(diff, labels, outcome);
    if (snapshots.length > 0) {
      try {
        await store.recordUndoSnapshots({
          applicationKey,
          groomingRunId: input.groomingRunId,
          repoFullName,
          issueNumber,
          issueId: input.issueId,
          provenance: input.provenance ?? "hosted-groomer",
          snapshots,
        });
      } catch (err) {
        console.warn(`[groomer] ${repoFullName}#${issueNumber}: failed to record undo snapshots:`, err);
      }
    }
  }

  // The real post-apply body, for the freshness baseline (run.ts): the
  // children step's section write is the last word on the body, so what it
  // left behind wins whenever it was reached (even if the step then failed at
  // the umbrella — the write itself landed); otherwise the content step's
  // write; otherwise null (nothing written, the baseline falls back to the
  // snapshot).
  const finalBody =
    childrenFinalBody !== null
      ? childrenFinalBody
      : landed(steps.content) && diff.body !== null
        ? diff.body
        : null;

  return {
    outcome,
    steps,
    claimedByRunId,
    commentUrl,
    appliedRecordedAt: null,
    labels,
    children: appliedChildren,
    title: landed(steps.content) && diff.title !== null ? diff.title : null,
    body: finalBody,
    closed,
    failure,
  };
}

// ─── Prisma store ─────────────────────────────────────────────────────────────

interface GroomingApplicationDelegateLike {
  findUnique(args: { where: { applicationKey: string } }): Promise<ApplicationRecord | null>;
  create(args: { data: Record<string, unknown> }): Promise<unknown>;
  update(args: { where: { applicationKey: string }; data: Record<string, unknown> }): Promise<unknown>;
  updateMany(args: { where: Record<string, unknown>; data: Record<string, unknown> }): Promise<{ count: number }>;
}

/**
 * The slice of the Prisma client the application store needs. Extends
 * `DecompositionStateClient` so the store can also persist a parent's
 * decomposition state through the shared helper (dispatch#1066).
 */
export interface ApplicationStoreClient extends DecompositionStateClient {
  groomingApplication: GroomingApplicationDelegateLike;
  groomingRun: { findFirst(args: unknown): Promise<unknown> };
  /** GroomingChildClaim rows keying a decomposition's children (dispatch#1066). */
  groomingChildClaim: {
    findUnique(args: { where: { childKey: string } }): Promise<ChildClaimRecord | null>;
    create(args: { data: Record<string, unknown> }): Promise<unknown>;
    update(args: { where: { childKey: string }; data: Record<string, unknown> }): Promise<unknown>;
  };
  /** GroomingUndoSnapshot rows: typed before/after of a landed step (#1736). */
  groomingUndoSnapshot: {
    upsert(args: {
      where: { applicationKey_stepName: { applicationKey: string; stepName: string } };
      create: Prisma.GroomingUndoSnapshotUncheckedCreateInput;
      update: Prisma.GroomingUndoSnapshotUncheckedUpdateInput;
    }): Promise<unknown>;
  };
}

/**
 * GroomingApplication-backed store. The unique applicationKey makes the
 * claim atomic: a concurrent claimant loses with P2002 and reads the winner.
 */
export function makePrismaApplicationStore(client: ApplicationStoreClient): ApplicationStore {
  const delegate = client.groomingApplication;
  return {
    find(applicationKey) {
      return delegate.findUnique({ where: { applicationKey } });
    },
    async claim(input) {
      const existing = await delegate.findUnique({ where: { applicationKey: input.applicationKey } });
      if (existing) return { existing };
      try {
        await delegate.create({
          data: {
            applicationKey: input.applicationKey,
            issueId: input.issueId,
            groomingRunId: input.groomingRunId,
            repoFullName: input.repoFullName,
            issueNumber: input.issueNumber,
            status: "in_progress",
            steps: {},
          },
        });
        return { existing: null };
      } catch (err) {
        if (!isUniqueViolation(err)) throw err;
        return { existing: await delegate.findUnique({ where: { applicationKey: input.applicationKey } }) };
      }
    },
    async save(applicationKey, data) {
      await delegate.update({ where: { applicationKey }, data: { status: data.status, steps: data.steps } });
    },
    async resume(applicationKey, seen) {
      // Compare-and-swap on the record as read, with attempts as the version:
      // the winner bumps it, so a second resumer holding the same read
      // matches nothing. Every run that works on the application records its
      // key on its own GroomingRun, so attribution is by applicationKey.
      const { count } = await delegate.updateMany({
        where: { applicationKey, status: seen.status, attempts: seen.attempts },
        data: { attempts: { increment: 1 } },
      });
      return count > 0;
    },
    async claimUndo(applicationKey, seen) {
      // The same compare-and-swap as `resume`, but the winner also takes the
      // lock: `in_progress` is what an application attempt reads as busy.
      const { count } = await delegate.updateMany({
        where: { applicationKey, status: seen.status, attempts: seen.attempts },
        data: { status: "in_progress", attempts: { increment: 1 } },
      });
      return count > 0;
    },
    async releaseUndo(applicationKey, release, heldAttempts) {
      // Only the status (and the steps a completed undo changed), and only
      // while the key still carries the attempt version this undo's claim
      // took: the applier's step record must survive the undo, and a
      // successor that resumed or re-claimed the key in the meantime keeps
      // its own state (its bump matches no row here).
      const data: Record<string, unknown> = { status: release.status };
      if (release.steps) data.steps = release.steps;
      await delegate.updateMany({
        where: { applicationKey, status: "in_progress", attempts: heldAttempts },
        data,
      });
    },
    async hasRecentComment(issueId, since) {
      // A run's comment lands between its createdAt and its last update, so
      // updatedAt is the conservative bound: a run still inside the window
      // may have posted inside it.
      const recent = await client.groomingRun.findFirst({
        where: { issueId, commentUrl: { not: null }, updatedAt: { gte: since } },
      });
      return recent !== null && recent !== undefined;
    },
    async claimChild(input) {
      // The unique childKey makes the claim atomic: a concurrent creator for
      // the same child loses with P2002 and reads the winner's row, so two
      // attempts never create the same child twice. The create records
      // applicationKey (and findUnique selects it back), so a same-key retry
      // can tell its own abandoned create apart from a foreign in-flight
      // holder.
      const child = client.groomingChildClaim;
      const existing = await child.findUnique({ where: { childKey: input.childKey } });
      if (existing) return { existing };
      try {
        await child.create({
          data: {
            childKey: input.childKey,
            parentIssueId: input.parentIssueId,
            repoFullName: input.repoFullName,
            parentNumber: input.parentNumber,
            title: input.title,
            applicationKey: input.applicationKey,
          },
        });
        return { existing: null };
      } catch (err) {
        if (!isUniqueViolation(err)) throw err;
        return { existing: await child.findUnique({ where: { childKey: input.childKey } }) };
      }
    },
    async saveChild(childKey, data) {
      await client.groomingChildClaim.update({ where: { childKey }, data });
    },
    async setDecompositionState(input) {
      await setDecompositionState(client, input);
    },
    async recordUndoSnapshots(input) {
      // Upsert on the unique (applicationKey, stepName): a re-apply of the same
      // key refreshes the after side and outcome, so `before` stays the
      // original pre-state even when a retry lands more after an earlier partial.
      for (const snapshot of input.snapshots) {
        await client.groomingUndoSnapshot.upsert({
          where: {
            applicationKey_stepName: { applicationKey: input.applicationKey, stepName: snapshot.stepName },
          },
          create: undoSnapshotCreateData(input, snapshot),
          update: { groomingRunId: input.groomingRunId, ...undoSnapshotAfterData(snapshot) },
        });
      }
    },
  };
}
