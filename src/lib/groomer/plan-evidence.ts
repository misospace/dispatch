import type { EvidenceProvenance, GroomingEvidenceSnapshot } from "./evidence-snapshot";
import {
  EMPTY_PINNED_CONTENT,
  isExplicitRegressionReport,
  parseAcceptanceCriteria,
  parseExpectedFiles,
  type CloseGroundingContext,
  type PinnedReadContent,
  type ReopenRegressionEvidence,
} from "./close-grounding";
import { MAX_BASELINE_DEPENDENCIES, parseDependencyKey } from "./freshness";
import { dependencyKey } from "@/lib/issue-dependencies";
import type { GroomingPlan } from "./plan";

/**
 * The citable view of a run's evidence snapshot.
 *
 * A GroomingPlan cites evidence by id. The ids come from this catalog, which
 * is built from the snapshot after exploration, rendered into the grooming
 * prompt, enum-constrained in the response schema, and checked by the plan
 * validator. An id that is not in the catalog is not evidence.
 *
 * Id formats:
 * - `issue`             the groomed issue's live title/body/labels
 * - `comment:<id>`      one issue comment (human or automation)
 * - `repo:<path>`       a repository path read or surfaced this run
 * - `github:<kind>:...` related GitHub work, using the snapshot's evidence key
 */

export type EvidenceSubject = "issue" | "comment" | "repository" | "related_work";

export interface EvidenceCatalogEntry {
  id: string;
  subject: EvidenceSubject;
  provenance: EvidenceProvenance;
  /** False only for automation-authored comments: context, never authority. */
  authoritative: boolean;
  /** Repository sources only: read at the snapshot's pinned head SHA. */
  pinned: boolean;
  /** Related work only: the GitHub state observed for it. */
  state: "open" | "closed" | "merged" | null;
  /** Pull requests read directly: the issues GitHub records it as closing (`owner/repo#N`). */
  closes?: string[];
  /** Pull requests read directly: the branch it targets. */
  baseRef?: string;
  /** Short description for the prompt and for history. */
  label: string;
}

/** What a plan is bound to: the snapshot identity it was derived from. */
export interface GroomingPlanEvidenceBinding {
  evidenceDigest: string;
  issueFingerprint: string;
  headSha: string | null;
  pinnedRef: string | null;
  defaultBranch: string | null;
  capturedAt: string;
}

export interface EvidenceCatalog {
  binding: GroomingPlanEvidenceBinding;
  entries: EvidenceCatalogEntry[];
  /**
   * What an already_done close is grounded against (dispatch#1099): the
   * issue's own expected files and acceptance criteria, parsed from the
   * captured body, and the content of files read at the pinned head. Not
   * evidence ids: never rendered as citable, never persisted.
   */
  grounding: CloseGroundingContext;
}

export const ISSUE_EVIDENCE_ID = "issue";

const MAX_LABEL_CHARS = 160;

function clip(value: string, max = MAX_LABEL_CHARS): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

export function repositoryEvidenceId(path: string): string {
  return `repo:${path}`;
}

export function commentEvidenceId(commentId: string): string {
  return `comment:${commentId}`;
}

/** Cap on explicit regression reports retained in the grounding context (#1113). */
const MAX_REGRESSION_REPORTS = 5;

function reopenRegressionEvidenceOf(snapshot: GroomingEvidenceSnapshot): ReopenRegressionEvidence {
  return {
    reopened: snapshot.issue.stateReason === "reopened",
    historyKnown: snapshot.issue.stateReason !== undefined,
    regressionReports: snapshot.comments
      .filter((comment) => comment.authoritative && isExplicitRegressionReport(comment.body))
      .slice(0, MAX_REGRESSION_REPORTS)
      .map((comment) => `comment:${comment.id} by ${comment.author}`),
  };
}

/**
 * Build the catalog from a snapshot. Deterministic: entries keep snapshot
 * order (issue, comments, then sources) and duplicate ids keep the first.
 * `pinnedContent` is what the run read at the pinned head; without it no
 * close excerpt can be checked, so no criterion-grounded close is possible.
 */
export function buildEvidenceCatalog(
  snapshot: GroomingEvidenceSnapshot,
  pinnedContent: PinnedReadContent = EMPTY_PINNED_CONTENT,
): EvidenceCatalog {
  const entries: EvidenceCatalogEntry[] = [];
  const seen = new Set<string>();
  const push = (entry: EvidenceCatalogEntry) => {
    if (seen.has(entry.id)) return;
    seen.add(entry.id);
    entries.push(entry);
  };

  push({
    id: ISSUE_EVIDENCE_ID,
    subject: "issue",
    provenance: "github_issue",
    authoritative: true,
    pinned: false,
    state: null,
    label: `this issue (#${snapshot.issue.number}): title, body and labels as captured`,
  });

  for (const comment of snapshot.comments) {
    const automation = comment.provenance === "automation_comment";
    push({
      id: commentEvidenceId(comment.id),
      subject: "comment",
      provenance: comment.provenance,
      authoritative: comment.authoritative,
      pinned: false,
      state: null,
      label: clip(
        `comment by ${comment.author}${comment.createdAt ? ` at ${comment.createdAt}` : ""} (${
          automation ? "automation: context only, never authority" : "human"
        })`,
      ),
    });
  }

  for (const source of snapshot.sources) {
    if (source.provenance === "repository") {
      // Only a read at the snapshot SHA is pinned. A search hit comes from the
      // default-branch index and a surfaced path was never read at all.
      const pinned = source.via === "read" && source.ref !== null && source.ref === snapshot.headSha;
      push({
        id: repositoryEvidenceId(source.path),
        subject: "repository",
        provenance: "repository",
        authoritative: true,
        pinned,
        state: null,
        label: clip(
          source.via === "surfaced"
            ? "repository path surfaced by search or findings, not read (unpinned)"
            : `repository path${pinned ? ` at ${source.ref!.slice(0, 12)}` : " (unpinned read)"}`,
        ),
      });
    } else {
      const closes = source.closes && source.closes.length > 0 ? `, closes ${source.closes.join(" ")}` : "";
      const base = source.baseRef ? `, into ${source.baseRef}` : "";
      push({
        id: source.key,
        subject: "related_work",
        provenance: source.provenance,
        authoritative: true,
        pinned: false,
        state: source.state,
        ...(source.closes !== undefined ? { closes: [...source.closes] } : {}),
        ...(source.baseRef !== undefined ? { baseRef: source.baseRef } : {}),
        label: clip(
          `${source.provenance.replace("github_", "").replace("_", " ")}${source.state ? `, ${source.state}` : ""}${base}${closes} (GitHub state via ${source.via})`,
        ),
      });
    }
  }

  return {
    binding: {
      evidenceDigest: snapshot.evidenceDigest,
      issueFingerprint: snapshot.issueFingerprint,
      headSha: snapshot.headSha,
      pinnedRef: snapshot.pinnedRef,
      defaultBranch: snapshot.defaultBranch,
      capturedAt: snapshot.capturedAt,
    },
    entries,
    grounding: {
      issueKey: `${snapshot.repoFullName}#${snapshot.issue.number}`,
      expectedFiles: parseExpectedFiles(snapshot.issue.body),
      acceptanceCriteria: parseAcceptanceCriteria(snapshot.issue.body),
      pinnedContent: pinnedContent.headSha === snapshot.headSha ? pinnedContent : EMPTY_PINNED_CONTENT,
      counterEvidence: reopenRegressionEvidenceOf(snapshot),
    },
  };
}

export function catalogIds(catalog: EvidenceCatalog, subject?: EvidenceSubject): string[] {
  return catalog.entries.filter((entry) => !subject || entry.subject === subject).map((entry) => entry.id);
}

/** The `github:issue:owner/repo#N` prefix of a related-work issue evidence id. */
const GITHUB_ISSUE_EVIDENCE_PREFIX = "github:issue:";

/**
 * Typed dependency keys (`owner/repo#N`) a mark_blocked verdict relies on
 * (#1459): the brief's dependencies in `open` or `unknown` state whose
 * evidenceRef resolves in the catalog to a related-work entry observed as a
 * GitHub issue. Entries that do not resolve contribute nothing — that is the
 * deliberate "evidence stays incomplete" path — so the blocked verdict is
 * only anchored where the model actually grounded it. Deduped, excluding the
 * groomed issue's own key, capped like the freshness baseline.
 */
export function typedVerdictDependencyKeys(plan: GroomingPlan, catalog: EvidenceCatalog): string[] {
  const self = parseDependencyKey(catalog.grounding.issueKey);
  const selfKey = self ? dependencyKey(self.repo, self.number) : null;
  const keys: string[] = [];
  for (const dep of plan.implementationBrief?.dependencies ?? []) {
    if (dep.state !== "open" && dep.state !== "unknown") continue;
    const entry = dep.evidenceRef ? catalog.entries.find((e) => e.id === dep.evidenceRef) : undefined;
    if (!entry || entry.subject !== "related_work" || entry.provenance !== "github_issue") continue;
    if (!entry.id.startsWith(GITHUB_ISSUE_EVIDENCE_PREFIX)) continue;
    const parsed = parseDependencyKey(entry.id.slice(GITHUB_ISSUE_EVIDENCE_PREFIX.length));
    if (!parsed?.repo) continue;
    const key = dependencyKey(parsed.repo, parsed.number);
    if (key === selfKey || keys.includes(key)) continue;
    keys.push(key);
    if (keys.length >= MAX_BASELINE_DEPENDENCIES) break;
  }
  return keys;
}

/** The repository path an evidence identifier names, e.g. `package.json:scripts.test` -> `package.json`. */
export function evidencePath(identifier: string): string {
  const trimmed = identifier.trim();
  const repo = trimmed.startsWith("repo:") ? trimmed.slice("repo:".length) : trimmed;
  return repo.split(":")[0] ?? "";
}

/** Only pinned repository sources: the ids and bare paths a step may cite. */
export function catalogConfirmedSources(catalog: EvidenceCatalog): Set<string> {
  const sources = new Set<string>();
  for (const entry of catalog.entries) {
    if (entry.subject !== "repository" || !entry.pinned) continue;
    sources.add(entry.id);
    const path = evidencePath(entry.id);
    if (path) sources.add(path);
  }
  return sources;
}

export interface StepGroundingIndex {
  /** `repo:<path>` ids and bare paths of repository entries read at the pinned head. */
  pinnedPaths: Set<string>;
  /** Path to the pinned-content segments read at the pinned head. */
  pinnedFiles: Map<string, string[]>;
  /** Path to the segments that include the file's first line; only these prove a file's top level. */
  pinnedRoots: Map<string, string[]>;
}

export function buildStepGrounding(catalog: EvidenceCatalog): StepGroundingIndex {
  return {
    pinnedPaths: catalogConfirmedSources(catalog),
    pinnedFiles: new Map(catalog.grounding.pinnedContent.files),
    pinnedRoots: new Map(catalog.grounding.pinnedContent.roots),
  };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Direct keys of the `scripts` object a package.json segment shows at its
 * top level. The scan is string- and bracket-aware, so a dependency or
 * config key that merely shares a script's name never confirms
 * `package.json:scripts.<name>`; only keys the segment actually shows are
 * collected, and a segment that never opens the file's top-level object
 * collects nothing.
 */
function topLevelScriptKeys(segment: string): ReadonlySet<string> {
  const keys = new Set<string>();
  let depth = 0;
  let scriptsKeyDepth = 0;
  let collecting = false;
  let i = 0;
  while (i < segment.length) {
    const char = segment[i];
    if (char === '"') {
      let value = "";
      let j = i + 1;
      let closed = false;
      while (j < segment.length) {
        const c = segment[j];
        if (c === "\\") {
          value += segment[j + 1] ?? "";
          j += 2;
          continue;
        }
        if (c === '"') {
          closed = true;
          j++;
          break;
        }
        value += c;
        j++;
      }
      if (!closed) return keys;
      let k = j;
      while (k < segment.length && /\s/.test(segment[k])) k++;
      const isKey = segment[k] === ":";
      if (isKey && depth === 1 && value === "scripts") {
        let m = k + 1;
        while (m < segment.length && /\s/.test(segment[m])) m++;
        if (segment[m] === "{") {
          // A duplicate top-level `scripts` key is last-wins, as JSON.parse.
          keys.clear();
          collecting = true;
          scriptsKeyDepth = depth + 1;
        }
      } else if (isKey && collecting && depth === scriptsKeyDepth) {
        keys.add(value);
      }
      i = j;
      continue;
    }
    if (char === "{" || char === "[") depth++;
    else if (char === "}" || char === "]") {
      depth--;
      if (collecting && depth < scriptsKeyDepth) collecting = false;
    }
    i++;
  }
  return keys;
}

/**
 * Whether an evidence identifier is confirmed against pinned repository
 * content: the path must be pinned, and a `:<suffix>` must be present in the
 * pinned file's content (`package.json:scripts.<name>` needs the script key
 * as a direct key of the file's top-level `scripts` object, proven only from
 * content that includes the file's first line; `.env.example:<VAR>` needs the
 * variable token). Fail closed without content.
 */
export function stepEvidenceConfirmed(index: StepGroundingIndex, identifier: string): boolean {
  const trimmed = identifier.trim();
  if (!trimmed) return false;
  const bare = trimmed.startsWith("repo:") ? trimmed.slice("repo:".length) : trimmed;
  const colon = bare.indexOf(":");
  const path = colon === -1 ? bare : bare.slice(0, colon);
  const suffix = colon === -1 ? "" : bare.slice(colon + 1);
  if (!path || !index.pinnedPaths.has(path) || !index.pinnedPaths.has(`repo:${path}`)) return false;
  if (!suffix) return true;
  const segments = index.pinnedFiles.get(path);
  if (!segments || segments.length === 0) return false;
  if (path.split("/").pop() === "package.json" && suffix.startsWith("scripts.")) {
    const name = suffix.slice("scripts.".length);
    if (!name) return false;
    // A segment that may start mid-file cannot prove the file's top level.
    const roots = index.pinnedRoots.get(path) ?? [];
    return roots.some((segment) => topLevelScriptKeys(segment).has(name));
  }
  if (path.endsWith(".env.example")) {
    const token = new RegExp(`(^|[^A-Za-z0-9_])${escapeRegExp(suffix)}([^A-Za-z0-9_]|$)`);
    return segments.some((segment) => token.test(segment));
  }
  const needle = suffix.toLowerCase();
  return segments.some((segment) => segment.toLowerCase().includes(needle));
}

/** Package-manager runners that can invoke a package.json script by name. */
const SCRIPT_RUNNERS = "npm|pnpm|yarn|bun";

/**
 * CLI builtin commands that shadow package.json scripts in the implicit
 * `<runner> <name>` form (`npm ci` installs dependencies, it never runs a
 * `ci` script; `bun test` is bun's test runner, not the `test` script).
 * Lists err toward inclusion: a gap here is a false positive, and grounding
 * is advisory rendering only. The explicit `run` form always runs a script.
 */
const IMPLICIT_RUNNER_BUILTINS: Record<"npm" | "pnpm" | "yarn", ReadonlySet<string>> = {
  npm: new Set([
    "access", "add", "adduser", "audit", "bin", "bugs", "c", "cache", "ci", "completion", "config", "dedupe", "deprecate",
    "diff", "dist-tag", "docs", "doctor", "edit", "exec", "explore", "fund", "get", "help", "hook", "i", "init", "install",
    "link", "ll", "list", "login", "logout", "ls", "outdated", "owner", "pack", "ping", "prefix", "profile", "prune",
    "publish", "query", "rebuild", "remove", "repo", "restart", "rm", "root", "run", "run-script", "show", "search", "set",
    "star", "stars", "uninstall", "unlink", "unpublish", "unstar", "update", "upgrade", "version", "view", "whoami",
  ]),
  pnpm: new Set([
    "add", "audit", "cache", "config", "create", "dedupe", "deploy", "dlx", "exec", "filter", "i", "import", "init",
    "install", "link", "list", "login", "logout", "ls", "outdated", "patch", "patch-commit", "publish", "rebuild",
    "recursive", "remove", "rm", "root", "run", "show", "store", "sync", "unlink", "uninstall", "update", "upgrade",
    "view", "why", "workspace", "whoami", "info",
  ]),
  yarn: new Set([
    "add", "audit", "cache", "clean", "config", "create", "dlx", "errors", "exec", "import", "info", "init", "install",
    "link", "list", "login", "logout", "ls", "outdated", "plugin", "policies", "publish", "remove", "run", "set", "show",
    "telemetry", "unlink", "uninstall", "upgrade", "version", "view", "why", "workspace", "workspaces", "whoami",
  ]),
};

/**
 * Whether a command-backed step's command is supported by the repository
 * content it cites: a `package.json:scripts.<name>` citation must name a
 * script every command segment invokes (`npm test`, `npm run test`, …); any
 * other suffixed citation supports only a segment that appears verbatim in
 * the cited file's pinned content or invokes a proven script — mentioning
 * the suffix token is not support, since any verb naming it (`rm -rf
 * $DISPATCH_URL`) would otherwise pass; a bare-path citation must contain
 * the command text in its pinned content. Naming the cited file's basename
 * is not support: any verb naming the file (`rm README.md`) would otherwise
 * pass. One supported segment never confirms the rest of the instruction:
 * every shell segment must be individually supported, so a segment that
 * invokes no confirmed script and appears in no cited content (`npm test &&
 * rm -rf build`) is not source-backed even when a sibling segment is. Fail
 * closed: an invented command citing a pinned file it never appeared in is
 * not source-backed.
 */
export function stepCommandConfirmed(
  index: StepGroundingIndex,
  step: { command?: string | null; evidence?: string[] },
): boolean {
  const command = step.command?.trim();
  if (!command) return true;
  const entries = (step.evidence ?? [])
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  if (entries.length === 0) return false;
  const citedScripts = new Set<string>();
  for (const entry of entries) {
    if (!stepEvidenceConfirmed(index, entry)) continue;
    const { path, suffix } = splitEvidenceIdentifier(entry);
    if (path.split("/").pop() === "package.json" && suffix.startsWith("scripts.")) {
      const name = suffix.slice("scripts.".length);
      if (name) citedScripts.add(name);
    }
  }
  return entries.some((entry) => commandSupportedByCitation(command, entry, index, citedScripts));
}

/**
 * Split a shell command at unquoted separators, so `echo 'x;npm test'` is one
 * segment. `$(...)` and backticks start a new segment even inside double
 * quotes, where the shell still executes them: a substitution's body is
 * itself a command (`npm test $(rm -rf build)` is not a single `npm test`
 * segment), and grounding must judge it. Backslash escapes the next
 * character outside single quotes, so `foo\(bar\)` is one argument.
 */
function shellSegments(command: string): string[] {
  const segments: string[] = [];
  let current = "";
  let quote: string | null = null;
  let substDepth = 0;
  const push = () => {
    segments.push(current);
    current = "";
  };
  for (let i = 0; i < command.length; i++) {
    const char = command[i];
    if (quote !== null) {
      if (quote === '"' && char === "\\" && i + 1 < command.length) {
        current += char + command[i + 1];
        i++;
        continue;
      }
      if (quote === '"' && substDepth > 0 && char === ")") {
        push();
        substDepth--;
        continue;
      }
      if (quote === '"' && substDepth > 0 && (char === "&" || char === "|" || char === ";" || char === "\n")) {
        push();
        if ((char === "&" || char === "|") && command[i + 1] === char) i++;
        continue;
      }
      if (quote === '"' && (char === "`" || (char === "(" && command[i - 1] === "$"))) {
        push();
        if (char === "(") substDepth++;
        continue;
      }
      current += char;
      if (char === quote) quote = null;
      continue;
    }
    if (char === "\\" && i + 1 < command.length) {
      current += char + command[i + 1];
      i++;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      current += char;
      continue;
    }
    if (char === "&" || char === "|" || char === ";" || char === "\n" || char === "(" || char === ")" || char === "`") {
      push();
      if (char === "(") substDepth++;
      else if (char === ")") substDepth = Math.max(0, substDepth - 1);
      if ((char === "&" || char === "|") && command[i + 1] === char) i++;
      continue;
    }
    current += char;
  }
  segments.push(current);
  // A segment left holding only a quote (the closing quote of a substitution
  // split) carries no command; drop it so it cannot fail a segment check.
  return segments.filter((segment) => segment.trim().length > 0 && !/^["']+$/.test(segment.trim()));
}

/** Split an evidence identifier into its repository path and `:` suffix. */
function splitEvidenceIdentifier(identifier: string): { path: string; suffix: string } {
  const trimmed = identifier.trim();
  const bare = trimmed.startsWith("repo:") ? trimmed.slice("repo:".length) : trimmed;
  const colon = bare.indexOf(":");
  return { path: colon === -1 ? bare : bare.slice(0, colon), suffix: colon === -1 ? "" : bare.slice(colon + 1) };
}

/**
 * The package.json script names a command invokes: the runner must lead a
 * shell command segment (a mention inside another command, like
 * `echo npm test`, does not count), the explicit `run` form always counts,
 * and the implicit form counts only when the name is not a builtin of that
 * runner (bun requires `bun run <name>` for scripts at all). A `-`-prefixed
 * first token is a flag (`npm --version`), not a script name.
 */
function invokedScripts(command: string): string[] {
  const names: string[] = [];
  for (const segment of shellSegments(command)) {
    const match = new RegExp(`^(${SCRIPT_RUNNERS})[ \\t]+(run(?:-script)?[ \\t]+)?(\\S+)`).exec(segment.trim());
    if (!match) continue;
    const [, runner, runKeyword, invoked] = match;
    if (invoked.startsWith("-")) continue;
    if (!runKeyword && (runner === "bun" || IMPLICIT_RUNNER_BUILTINS[runner as "npm" | "pnpm" | "yarn"].has(invoked))) continue;
    names.push(invoked);
  }
  return names;
}

/** Whether a shell segment contains an unquoted redirection (`>`, `<`, `2>`, `&>`, …); quoted or escaped operators are arguments. */
function hasUnquotedRedirection(segment: string): boolean {
  let quote: string | null = null;
  for (let i = 0; i < segment.length; i++) {
    const char = segment[i];
    if (quote !== null) {
      if (char === "\\" && quote === '"' && i + 1 < segment.length) i++;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === "\\" && i + 1 < segment.length) { i++; continue; }
    if (char === "'" || char === '"') { quote = char; continue; }
    if (char === ">" || char === "<") return true;
  }
  return false;
}

/** Whether pinned content proves `name` a direct key of a pinned package.json's top-level `scripts` object. */
function pinnedScriptConfirmed(index: StepGroundingIndex, name: string): boolean {
  for (const [path, roots] of index.pinnedRoots) {
    if (path.split("/").pop() !== "package.json") continue;
    for (const segment of roots) {
      if (topLevelScriptKeys(segment).has(name)) return true;
    }
  }
  return false;
}

function commandSupportedByCitation(
  command: string,
  identifier: string,
  index: StepGroundingIndex,
  citedScripts: ReadonlySet<string>,
): boolean {
  const { path, suffix } = splitEvidenceIdentifier(identifier);
  if (!path || !index.pinnedPaths.has(path)) return false;
  const basename = path.split("/").pop() ?? path;
  const invocationConfirmed = (name: string): boolean => citedScripts.has(name) || pinnedScriptConfirmed(index, name);
  const commandSegments = shellSegments(command)
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);
  if (commandSegments.length === 0) return false;
  if (basename === "package.json" && suffix.startsWith("scripts.")) {
    const name = suffix.slice("scripts.".length);
    if (!name) return false;
    // Every segment must invoke a confirmed script: the cited script and any
    // sibling invocation must each be proven, and a segment that invokes no
    // script (`rm -rf build`, `cd src`, `npm ci`) is not supported by a
    // scripts citation. One supported segment never confirms a sibling.
    return commandSegments.every((segment) => {
      if (hasUnquotedRedirection(segment)) return false;
      const names = invokedScripts(segment);
      return names.length === 1 && (names[0] === name || invocationConfirmed(names[0]));
    });
  }
  if (suffix) {
    // A suffix proves the token exists in the cited file, not that the
    // command does: every segment must itself appear verbatim in the cited
    // file's pinned content or invoke exactly one script a citation names.
    // Mentioning the token is not support — `rm -rf $DISPATCH_URL` would
    // otherwise pass on a file that only defines the variable, and a script
    // confirmed only by uncited pinned package.json content is not support
    // through this citation either.
    const fileSegments = index.pinnedFiles.get(path) ?? [];
    return commandSegments.every((segment) => {
      if (hasUnquotedRedirection(segment)) return false;
      const names = invokedScripts(segment);
      if (names.length === 1 && citedScripts.has(names[0])) return true;
      const needle = segment.replace(/\s+/g, " ").trim().toLowerCase();
      return fileSegments.some((content) => content.replace(/\s+/g, " ").toLowerCase().includes(needle));
    });
  }
  const needle = command.replace(/\s+/g, " ").trim().toLowerCase();
  const fileSegments = index.pinnedFiles.get(path) ?? [];
  return fileSegments.some((segment) => segment.replace(/\s+/g, " ").toLowerCase().includes(needle));
}

/**
 * Whether an acceptance criterion's command is supported by pinned
 * repository content, for a brief that carries no citation for it: the
 * command text appears verbatim in a pinned file, or every shell segment
 * invokes a script proven to be a direct key of a pinned `package.json`'s
 * top-level `scripts` object — one proven segment never confirms an
 * unsupported sibling segment. Fail closed without such evidence.
 */
export function criterionCommandConfirmed(index: StepGroundingIndex, command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed) return false;
  const needle = trimmed.replace(/\s+/g, " ").toLowerCase();
  for (const segments of index.pinnedFiles.values()) {
    if (segments.some((segment) => segment.replace(/\s+/g, " ").toLowerCase().includes(needle))) return true;
  }
  const commandSegments = shellSegments(trimmed)
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);
  return (
    commandSegments.length > 0 &&
    commandSegments.every((segment) => {
      if (hasUnquotedRedirection(segment)) return false;
      const names = invokedScripts(segment);
      return names.length === 1 && pinnedScriptConfirmed(index, names[0]);
    })
  );
}

/**
 * Render the catalog for the grooming prompt. Bounded by the catalog itself
 * (the snapshot caps sources and comments), one line per entry.
 */
export function renderEvidenceCatalog(catalog: EvidenceCatalog): string {
  const lines = catalog.entries.map((entry) => `- ${entry.id} — ${entry.label}`);
  const pin = catalog.binding.headSha
    ? `Repository reads are pinned to ${catalog.binding.headSha.slice(0, 12)} on ${catalog.binding.defaultBranch ?? "the default branch"}.`
    : "Repository reads this run are NOT pinned to a head SHA, so they cannot support a ready verdict.";
  const { grounding } = catalog;
  const closeLines: string[] = [];
  if (grounding.expectedFiles.length > 0) {
    closeLines.push(`This issue names expected files: ${grounding.expectedFiles.join(", ")}.`);
  }
  if (grounding.acceptanceCriteria.length > 0) {
    closeLines.push(
      "Its acceptance criteria, which an already_done close must ground one by one:",
      ...grounding.acceptanceCriteria.map((criterion) => `- ${criterion}`),
    );
  }
  const { counterEvidence } = grounding;
  if (!counterEvidence.historyKnown) {
    closeLines.push("This issue's reopen history was not captured; an already_done close cannot be trusted without it.");
  }
  if (counterEvidence.reopened) {
    closeLines.push("This issue was reopened after being closed; do not close it as already_done.");
  }
  if (counterEvidence.regressionReports.length > 0) {
    closeLines.push(
      `Authoritative comments report this issue still reproduces (${counterEvidence.regressionReports.join(", ")}); do not close it as already_done.`,
    );
  }
  return [
    "## Evidence you can cite",
    "",
    "Cite these ids, exactly as written, wherever the plan asks for evidenceRefs or a ref. No other id is valid.",
    pin,
    "",
    ...lines,
    ...(closeLines.length > 0 ? ["", ...closeLines] : []),
  ].join("\n");
}
