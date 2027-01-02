/**
 * GroomingPlan: the versioned, evidence-backed contract the hosted groomer's
 * model produces (dispatch#1062).
 *
 * The model emits a GroomingPlanDraft: an analysis (verdict, implementation
 * brief, decomposition, related work) kept separate from mutation intent.
 * validateGroomingPlan checks the draft against the run's evidence catalog,
 * canonicalizes it, derives the status and readiness, and stamps it with the
 * snapshot it was derived from. The result is the GroomingPlan persisted on
 * GroomingRun.validatedOutput.
 *
 * Readiness is derived here, never trusted from the model: a plan is ready
 * only when its verdict says so AND every readiness invariant holds (see
 * evaluateReadiness). A ready claim that fails an invariant is a validation
 * error, so an inconsistent plan applies no mutation at all.
 */

import type { GroomAction, StatusLabel } from "@/types";
import { PRIORITY_LABELS } from "@/types";
import {
  getBacklogLane,
  getClaimableLanes,
  getDefaultClaimableLane,
  isClaimableLane,
  type LaneConfig,
} from "@/lib/lane-config";
import type { ResolutionEvent } from "./enum-config";
import { resolveEnumConfig } from "./enum-config";
import { GROOMER_ENUM_CONFIGS } from "./enum-configs";
import type {
  EvidenceCatalog,
  EvidenceCatalogEntry,
  EvidenceSubject,
  GroomingPlanEvidenceBinding,
} from "./plan-evidence";
import { ISSUE_EVIDENCE_ID, buildStepGrounding, criterionCommandConfirmed, stepCommandConfirmed, stepEvidenceConfirmed, type StepGroundingIndex } from "./plan-evidence";
import { evaluateCloseGrounding } from "./close-grounding";
import type { GroomerOutput } from "./schema";
import { isObj, type Obj } from "@/lib/json-guards";
import {
  infoGapReadinessReason,
  resolveInfoGap,
  INFO_GAP_KIND_VALUES,
  INCOMPLETE_INVESTIGATION_ACTIONABILITY,
  INCOMPLETE_INVESTIGATION_REASON_PREFIX,
  type InfoGap,
  type InfoGapResolution,
  type InvestigationGapFacts,
} from "./investigation-gap";

export const GROOMING_PLAN_SCHEMA_VERSION = 1 as const;

// ─── Enums ────────────────────────────────────────────────────────────────────

export const ACTIONABILITY_VALUES = ["ready", "needs_info", "blocked", "backlog", "already_done"] as const;
export const CONFIDENCE_VALUES = ["high", "medium", "low"] as const;
export const WORK_TYPE_VALUES = ["implementation", "design"] as const;
export const UNCERTAINTY_KIND_VALUES = [
  "missing_information",
  "unverified_premise",
  "design_choice",
  "scope",
  "other",
] as const;
export const VERIFICATION_VALUES = ["automated_test", "command", "code_inspection", "subjective"] as const;
export const PATH_CHANGE_VALUES = ["modify", "reference"] as const;
export const DEPENDENCY_STATE_VALUES = ["open", "closed", "merged", "unknown"] as const;
export const CLOSE_REASON_VALUES = ["already_done", "duplicate", "superseded"] as const;
export const RELATION_VALUES = ["duplicate_of", "superseded_by", "related"] as const;
export const RELEASE_SIGNAL_KIND_VALUES = ["feature", "fix", "architecture", "internal"] as const;
export const RELEASE_SIGNAL_SIGNIFICANCE_VALUES = ["routine", "notable", "major"] as const;
export const PLAN_STEP_KIND_VALUES = ["setup", "verify"] as const;
export const PLAN_STEP_ORIGIN_VALUES = ["found", "run"] as const;
export const SETUP_STATUS_VALUES = ["needed", "not_needed", "unknown"] as const;

export type Actionability = (typeof ACTIONABILITY_VALUES)[number];
export type Confidence = (typeof CONFIDENCE_VALUES)[number];
export type WorkType = (typeof WORK_TYPE_VALUES)[number];
export type UncertaintyKind = (typeof UNCERTAINTY_KIND_VALUES)[number];
export type Verification = (typeof VERIFICATION_VALUES)[number];
export type PathChange = (typeof PATH_CHANGE_VALUES)[number];
export type DependencyState = (typeof DEPENDENCY_STATE_VALUES)[number];
export type CloseReason = (typeof CLOSE_REASON_VALUES)[number];
export type RelatedWorkRelation = (typeof RELATION_VALUES)[number];
export type ReleaseSignalKind = (typeof RELEASE_SIGNAL_KIND_VALUES)[number];
export type ReleaseSignalSignificance = (typeof RELEASE_SIGNAL_SIGNIFICANCE_VALUES)[number];
export type PlanStepKind = (typeof PLAN_STEP_KIND_VALUES)[number];
export type PlanStepOrigin = (typeof PLAN_STEP_ORIGIN_VALUES)[number];
export type SetupStatus = (typeof SETUP_STATUS_VALUES)[number];

/**
 * Labels the plan may add or remove directly. Status is not here: it is
 * derived from verdict.actionability, so a plan cannot say "blocked" while
 * adding status/ready.
 */
export const PLAN_TYPE_LABELS = ["type/bug", "type/feature", "type/chore", "type/research", "type/security"] as const;
export const PLAN_LABELS: readonly string[] = [...PRIORITY_LABELS, ...PLAN_TYPE_LABELS];

/** Bounds shared by the response schema and the validator. */
export const PLAN_LIMITS = {
  shortText: 300,
  summary: 500,
  text: 1000,
  evidenceRefs: 12,
  uncertainties: 8,
  listItems: 12,
  relevantPaths: 20,
  filesToCreate: 10,
  dependencies: 10,
  childBriefs: 8,
  childCriteria: 8,
  relatedWork: 10,
  labels: 8,
  titleMin: 10,
  titleMax: 200,
  body: 9999,
  comment: 4000,
  /** already_done criterion evidence (dispatch#1099). */
  closeCriteria: 12,
  /** releaseSignal.headline (dispatch#1481): one bounded dashboard sentence. */
  releaseHeadline: 120,
  /** Before whitespace normalisation; the grounding check applies MIN_EXCERPT_CHARS after it. */
  excerptMin: 24,
  excerpt: 300,
  /** Advisory setup/verify steps (#1992): at most this many per kind, this many overall. */
  setupSteps: 5,
  verifySteps: 5,
  planSteps: 10,
  stepEvidence: 4,
} as const;

// ─── Contract types ───────────────────────────────────────────────────────────

export interface Uncertainty {
  kind: UncertaintyKind;
  question: string;
  /** Material = it changes what a worker would do. Material blocks readiness. */
  material: boolean;
}

export interface GroomingVerdict {
  actionability: Actionability;
  workType: WorkType;
  confidence: Confidence;
  lane: { id: string; confidence: Confidence; reason: string };
  summary: string;
  rationale: string;
  evidenceRefs: string[];
  uncertainties: Uncertainty[];
  /**
   * What a needs_info verdict is actually waiting on (dispatch#1452): a
   * concrete human question the tools cannot answer, or an honest
   * investigation_incomplete. Required by the validator for needs_info and
   * rejected on every other actionability; optional in the type so
   * pre-#1452 plans and drafts stay constructible.
   */
  infoGap?: InfoGap | null;
}

/**
 * One setup/verify step (#1992). `text` is the description/procedure summary;
 * `command`/`cwd` are the literal command and its relative working directory
 * when the step is command-backed; `origin` is "found" when the command was
 * found in a read source (the groomer never executes issue text) and "run"
 * only when it was actually executed; `proves` is the behavior the step
 * proves; `manual` marks a non-command procedure whose expected result is
 * in `proves`. Absent/null new fields parse as absent, so pre-#1992 steps
 * (kind/text/evidence only) still parse.
 */
export interface PlanStep {
  kind: PlanStepKind;
  text: string;
  command?: string | null;
  cwd?: string | null;
  origin?: PlanStepOrigin;
  proves?: string | null;
  manual?: boolean;
  evidence?: string[];
}

export interface ImplementationBrief {
  problem: string;
  verifiedCurrentBehavior: { statement: string; evidenceRefs: string[] };
  /** Existing paths, cited as repository evidence ids (`repo:<path>`). */
  relevantPaths: Array<{ ref: string; change: PathChange }>;
  /** New files a worker will create; not evidence, so plain paths. */
  filesToCreate: string[];
  invariants: string[];
  inScope: string[];
  outOfScope: string[];
  /** Descriptive only: Dispatch's `depends on #N` gate owns claimability. */
  dependencies: Array<{ ref: string; state: DependencyState; evidenceRef: string | null }>;
  acceptanceCriteria: Array<{ criterion: string; verification: Verification; command?: string | null; cwd?: string | null }>;
  tests: string[];
  /** Whether setup is needed, not needed, or unknown; absent on pre-#1992 briefs. */
  setupStatus?: SetupStatus;
  /** Setup/verify steps; omitted (undefined) when the plan names none. */
  steps?: PlanStep[];
}

/**
 * One acceptance criterion of the issue, grounded for an already_done close
 * (dispatch#1099): a repository file read at the pinned head and a short
 * excerpt that occurs verbatim in it.
 */
export interface CloseCriterionEvidence {
  criterion: string;
  /** A `repo:` evidence id read at the pinned head SHA. */
  evidenceRef: string;
  excerpt: string;
}

export interface CloseRecommendation {
  reason: CloseReason;
  rationale: string;
  evidenceRefs: string[];
  /**
   * already_done: every acceptance criterion, grounded (dispatch#1099).
   * Validation always sets it (empty when absent); plans stored before
   * #1099 lack it.
   */
  criteria?: CloseCriterionEvidence[];
}

export interface GroomingMutationIntent {
  labelsToAdd: string[];
  labelsToRemove: string[];
  proposedTitle: string | null;
  proposedBody: string | null;
  githubComment: string | null;
  close: CloseRecommendation | null;
}

/**
 * One bounded child brief (dispatch#1066). Rich enough that a fresh worker
 * with no other context can implement the child: problem/motivation, the
 * current behavior the parent's analysis verified, the relevant code paths,
 * the settled design decision, explicit scope, dependencies, deterministic
 * acceptance criteria and tests. The child still gets its own evidence-backed
 * grooming pass before worker admission; the brief orients, it does not
 * certify.
 */
export interface ChildBrief {
  title: string;
  problem: string;
  /** The settled design decision this child implements; null when there is no decision left. */
  designDecision: string | null;
  /** Current behavior verified by the parent's analysis; null when not verified. */
  verifiedCurrentBehavior: string | null;
  /** Current relevant code paths the child touches or reads. */
  relevantPaths: string[];
  inScope: string[];
  outOfScope: string[];
  /** Descriptive only: dependencies between siblings or on external work. */
  dependencies: string[];
  acceptanceCriteria: string[];
  tests: string[];
  /** Whether setup is needed, not needed, or unknown; absent on pre-#1992 briefs. */
  setupStatus?: SetupStatus;
  /** Setup/verify steps; when omitted, a child inherits the parent brief's steps for rendering only. */
  steps?: PlanStep[];
}

export interface GroomingDecomposition {
  required: boolean;
  reason: string | null;
  childBriefs: ChildBrief[];
}

export const SETUP_VERIFICATION_UNAVAILABLE_NOTE =
  "Setup/verification evidence unavailable — confirm from repository docs before starting.";

export type StepGrounding = StepGroundingIndex | ReadonlySet<string>;

function isGroundingIndex(grounding: StepGrounding): grounding is StepGroundingIndex {
  return typeof grounding === "object" && grounding !== null && "pinnedPaths" in grounding && "pinnedFiles" in grounding && "pinnedRoots" in grounding;
}

/**
 * Ungrounded: no non-empty evidence entry, or — when grounding is given —
 * not confirmed against it. A Set keeps the legacy path-matching behavior
 * (back-compat); a StepGroundingIndex requires every cited entry to be
 * confirmed against pinned repository content and, for a command-backed
 * step, the command to be supported by a cited source. Rendering is advisory;
 * readiness gates every command-backed step (setup and verify alike) on it
 * when a grounding index is supplied, so a ready brief never publishes a
 * step whose command the renderer would withhold.
 */
export function isUngroundedStep(step: PlanStep, grounding?: StepGrounding): boolean {
  const entries = (step.evidence ?? []).filter((entry) => typeof entry === "string" && entry.trim().length > 0);
  if (entries.length === 0) return true;
  if (!grounding) return false;
  if (isGroundingIndex(grounding)) {
    if (!entries.every((entry) => stepEvidenceConfirmed(grounding, entry))) return true;
    return !stepCommandConfirmed(grounding, step);
  }
  return !entries.some((entry) => {
    const trimmed = entry.trim();
    const bare = trimmed.startsWith("repo:") ? trimmed.slice("repo:".length) : trimmed;
    return grounding.has(trimmed) || grounding.has(bare.split(":")[0] ?? "");
  });
}

function escapeForRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Executables that may not lead an unconfirmed step's text or `proves`. */
const UNCONFIRMED_COMMAND_HEADS: ReadonlySet<string> = new Set([
  "npm", "pnpm", "yarn", "bun", "npx", "node", "deno", "python", "python3", "pip", "pip3", "rm", "cp", "mv",
  "chmod", "chown", "chgrp", "git", "curl", "wget", "sh", "bash", "zsh", "fish", "make", "cmake", "go", "cargo",
  "rustc", "java", "dotnet", "php", "ruby", "perl", "sed", "awk", "grep", "find", "ls", "cat", "head", "tail",
  "tee", "touch", "mkdir", "rmdir", "sudo", "su", "ssh", "scp", "ps", "kill", "systemctl", "brew", "apt",
  "apt-get", "yarnpkg", "docker", "kubectl",
]);

/** Whether sanitized text still reads as a runnable instruction. */
function looksRunnable(text: string): boolean {
  if (text.includes("$(")) return true;
  const parts = text.split(/(&&|\|\||;|\||&)/);
  return parts.some((part, index) => {
    if (index % 2 === 1) return false; // separator, not a segment
    const words = part.trim().split(/\s+/).map((word) => word.replace(/^['"(`]+/, "").toLowerCase());
    return words.some((word) => UNCONFIRMED_COMMAND_HEADS.has(word));
  });
}

/**
 * Text for an unconfirmed step: the literal command must not ride along in
 * `text` (or `proves`) to bypass the withholding of the command field, and
 * backticked code spans are command presentations, so both are stripped.
 * Anything that still reads as a runnable instruction is replaced with a
 * neutral placeholder.
 */
function unconfirmedStepText(text: string, command?: string | null): string {
  let sanitized = text;
  if (command) {
    const words = command.trim().split(/\s+/).map(escapeForRegex);
    sanitized = sanitized.replace(new RegExp(words.join("\\s+"), "gi"), "");
  }
  sanitized = sanitized.replace(/`[^`]*`/g, "").replace(/\s+/g, " ").trim();
  if (!sanitized || looksRunnable(sanitized)) return "Unconfirmed step";
  return sanitized;
}

export function formatPlanStep(step: PlanStep, index: number, grounding?: StepGrounding): string {
  const ungrounded = isUngroundedStep(step, grounding);
  const marker = ungrounded
    ? "(evidence not confirmed)"
    : `(evidence: ${step.evidence!.map((entry) => entry.trim()).filter(Boolean).join(", ")})`;
  let line = `${index + 1}. ${ungrounded ? unconfirmedStepText(step.text, step.command) : step.text}`;
  // Like a command criterion, an unconfirmed step's literal command is
  // withheld rather than published as a runnable instruction.
  if (step.command && !ungrounded) line += ` — ${step.command}${step.cwd ? ` (in ${step.cwd})` : ""}`;
  if (step.manual) line += " — manual procedure";
  if (step.proves) {
    const proves = ungrounded ? unconfirmedStepText(step.proves, step.command) : step.proves;
    if (proves && proves !== "Unconfirmed step") line += ` (proves: ${proves})`;
  }
  // An unconfirmed step never claims source-backing: the origin tag would
  // contradict the unconfirmed marker. Citation evidence never proves
  // execution and the groomer never runs commands, so only "found" earns a
  // tag; a "run" origin renders without one rather than claim a run.
  if (step.origin === "found" && !ungrounded) line += " [found in source]";
  return `${line} ${marker}`;
}

/** Ordered Setup/Verification sections for a step list; empty when there are no steps. */
export function setupVerificationSections(
  steps: readonly PlanStep[] | undefined,
  grounding?: StepGrounding,
): Array<{ heading: string; lines: string[] }> {
  if (!steps || steps.length === 0) return [];
  const sections: Array<{ heading: string; lines: string[] }> = [];
  for (const kind of PLAN_STEP_KIND_VALUES) {
    const filtered = steps.filter((step) => step.kind === kind);
    if (filtered.length > 0) {
      sections.push({ heading: kind === "setup" ? "Setup" : "Verification", lines: filtered.map((step, i) => formatPlanStep(step, i, grounding)) });
    }
  }
  return sections;
}

/**
 * The Dispatch-rendered section an ordinary implementation issue's body
 * carries below the model's own managed section: the brief's acceptance
 * criteria (with their literal commands), the setup status line, and the
 * setup/verification steps. Mirrors the child rendering in decomposition.ts
 * so a worker picking up either issue shape receives the same brief content.
 * Only meaningful for briefs carrying the #1992 contract fields; a brief
 * without any of them renders nothing, so historical plans keep their bodies.
 */
export function renderImplementationStepsSection(brief: ImplementationBrief, grounding?: StepGrounding): string {
  if (brief.steps === undefined && brief.setupStatus === undefined) return "";
  const lines: string[] = [];
  const section = (heading: string, bodyLines: string[]): void => {
    if (bodyLines.length === 0) return;
    if (lines.length > 0) lines.push("");
    lines.push(`## ${heading}`, ...bodyLines);
  };
  section(
    "Acceptance criteria",
    brief.acceptanceCriteria.map((criterion) => {
      // A criterion carries no citation, so its command renders only when a
      // grounding index confirms it against pinned content; otherwise the
      // command is withheld and the criterion is marked unconfirmed, rather
      // than presenting an invented literal as a verification instruction.
      const confirmed =
        criterion.verification === "command" &&
        criterion.command !== undefined &&
        criterion.command !== null &&
        grounding !== undefined &&
        isGroundingIndex(grounding) &&
        criterionCommandConfirmed(grounding, criterion.command);
      const command =
        confirmed
          ? ` — \`${criterion.command}\`${criterion.cwd ? ` (in \`${criterion.cwd}\`)` : ""}`
          : criterion.verification === "command" && criterion.command
            ? " (evidence not confirmed)"
            : "";
      return `- [ ] ${criterion.criterion}${command}`;
    }),
  );
  const statusLine =
    brief.setupStatus === "not_needed"
      ? "No setup required."
      : brief.setupStatus === "unknown"
        ? "Setup unknown — confirm from repository docs before starting."
        : null;
  const stepSections = setupVerificationSections(brief.steps, grounding);
  if (stepSections.length > 0) {
    if (statusLine) section("Setup status", [statusLine]);
    for (const stepSection of stepSections) section(stepSection.heading, stepSection.lines);
  } else if (statusLine) {
    section("Setup and verification", [statusLine]);
  }
  return lines.join("\n");
}

export interface RelatedWorkCandidate {
  ref: string;
  relation: RelatedWorkRelation;
  note: string;
}

/**
 * Semantic-only release metadata for the issue itself (dispatch#1481): what
 * the issue represents if/when it is delivered. It never means shipped or
 * done — delivery stays authoritative to GitHub state and lifecycle evidence
 * elsewhere — and it affects nothing operational: no lane, priority,
 * readiness, admission or pickup change. Null when the work has no
 * release-facing meaning.
 */
export interface ReleaseSignal {
  kind: ReleaseSignalKind;
  headline: string;
  significance: ReleaseSignalSignificance;
  evidenceRefs: string[];
}

/** Provenance envelope persisted with every owned `Issue.releaseSignal` write (dispatch#1481). */
export interface ReleaseSignalProvenance {
  groomingRunId?: string;
  applicationKey?: string;
  appliedAt?: string;
}

/**
 * A provenance-carrying tombstone persisted when an applied groom clears the
 * release-signal projection (dispatch#1487). A bare `null` clear carried no
 * ownership evidence, so a replay-time heal of an older signal-bearing key
 * could not tell a deliberate clear apart from its own lost write and
 * re-asserted the stale signal; the tombstone lets the heal's ordering check
 * see the newer application and skip. Readers must normalize it back to
 * "no signal" via {@link normalizeStoredReleaseSignal}.
 */
export interface ClearedReleaseSignalProjection {
  tombstone: true;
  provenance: ReleaseSignalProvenance;
}

export function clearedReleaseSignalProjection(provenance: ReleaseSignalProvenance): ClearedReleaseSignalProjection {
  return { tombstone: true, provenance };
}

export function isClearedReleaseSignalProjection(value: unknown): value is ClearedReleaseSignalProjection {
  return (
    !!value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    (value as { tombstone?: unknown }).tombstone === true
  );
}

/**
 * Normalize a persisted `Issue.releaseSignal` column value for consumers
 * (dispatch#1487): a tombstone or an empty column reads as "no signal"; a
 * set projection passes through. The column is only ever written by an
 * applied groom, so the projection shape itself is validated at plan time.
 */
export function normalizeStoredReleaseSignal(value: unknown): ReleaseSignal | null {
  if (value == null || isClearedReleaseSignalProjection(value)) return null;
  return value as ReleaseSignal;
}

/**
 * Return an issue-shaped row with a cleared-projection tombstone normalized
 * back to `null` (dispatch#1487), so surfaces that serialize raw `Issue` rows
 * never expose the tombstone shape where consumers previously saw only
 * `null` or a set projection. Rows without a tombstone are returned as-is.
 */
export function withNormalizedReleaseSignal<T extends { releaseSignal?: unknown }>(row: T): T {
  return isClearedReleaseSignalProjection(row.releaseSignal) ? { ...row, releaseSignal: null } : row;
}

/** What the model emits. */
export interface GroomingPlanDraft {
  verdict: GroomingVerdict;
  implementationBrief: ImplementationBrief | null;
  mutations: GroomingMutationIntent;
  decomposition: GroomingDecomposition;
  relatedWork: RelatedWorkCandidate[];
  /**
   * Semantic-only metadata describing what the issue represents if/when
   * delivered (dispatch#1481); never means shipped/done, and does not affect
   * readiness, lane, status, admission or pickup. Null when the work has no
   * release-facing meaning. Optional like verdict.infoGap, so pre-#1481
   * drafts stay constructible.
   */
  releaseSignal?: ReleaseSignal | null;
}

export interface GroomingPlanCitation {
  id: string;
  subject: EvidenceSubject;
  provenance: EvidenceCatalogEntry["provenance"];
  authoritative: boolean;
  pinned: boolean;
  state: EvidenceCatalogEntry["state"];
}

/**
 * The readiness invariant, as persisted. `ready` is the only field an
 * admission gate should trust, together with `evidenceDigest` for freshness.
 *
 * - admission "implementation": a normal worker may implement it.
 * - admission "escalation": design/decision work routed to the escalation
 *   lane; never admissible to the default implementation lane.
 */
export interface GroomingReadiness {
  ready: boolean;
  admission: "implementation" | "escalation" | null;
  lane: string | null;
  evidenceDigest: string;
  /** Why the plan is not ready; empty when ready. */
  reasons: string[];
  /**
   * The machine-distinguishable gap classification for a non-ready verdict
   * (dispatch#1452): what this plan is waiting on, resolved against the run's
   * exploration facts. null when ready, for pre-#1452 plans, and for a
   * needs_info answer that predates the infoGap contract.
   */
  gapClass: InfoGapResolution | null;
}

/** The validated, canonical plan. */
export interface GroomingPlan extends GroomingPlanDraft {
  schemaVersion: typeof GROOMING_PLAN_SCHEMA_VERSION;
  evidence: GroomingPlanEvidenceBinding;
  mutations: GroomingMutationIntent & { status: StatusLabel };
  readiness: GroomingReadiness;
  /** Every evidence id the plan cites, resolved against the catalog. */
  citations: GroomingPlanCitation[];
}

export interface GroomingPlanValidationContext {
  catalog: EvidenceCatalog;
  /**
   * The run's exploration diagnostics (#1452). When present, they outrank a
   * declared human question: a needs_info verdict that claims to await a
   * human, on a run whose tools failed or ran out of budget, resolves to an
   * incomplete investigation. Absent (legacy callers, unit tests) the
   * declaration stands on its own.
   */
  investigation?: InvestigationGapFacts | null;
}

export interface GroomingPlanValidationResult {
  valid: boolean;
  plan?: GroomingPlan;
  errors?: string[];
  resolutions?: ResolutionEvent[];
}

// ─── Structural parsing ───────────────────────────────────────────────────────

/**
 * Collects errors with a field path. Every reader returns a usable default
 * after recording an error, so one pass reports every structural problem in
 * a stable order.
 */
class Reader {
  readonly errors: string[] = [];

  error(path: string, message: string): void {
    this.errors.push(`${path}: ${message}`);
  }

  object(value: unknown, path: string): Obj {
    if (isObj(value)) return value;
    this.error(path, value === undefined ? "is required" : "must be an object");
    return {};
  }

  /** Required non-empty string, trimmed, bounded. */
  text(value: unknown, path: string, max: number, min = 1): string {
    if (typeof value !== "string") {
      this.error(path, value === undefined ? "is required" : "must be a string");
      return "";
    }
    const trimmed = value.trim();
    if (trimmed.length < min) {
      this.error(path, min <= 1 ? "must not be empty" : `must be at least ${min} characters`);
    } else if (trimmed.length > max) {
      this.error(path, `must be at most ${max} characters, got ${trimmed.length}`);
    }
    return trimmed;
  }

  /** Optional string: absent or null is null. Empty is null. */
  optionalText(value: unknown, path: string, max: number, min = 1): string | null {
    if (value === undefined || value === null) return null;
    if (typeof value !== "string") {
      this.error(path, "must be a string or null");
      return null;
    }
    const trimmed = value.trim();
    if (trimmed.length === 0) return null;
    if (trimmed.length < min) this.error(path, `must be at least ${min} characters, got ${trimmed.length}`);
    else if (trimmed.length > max) this.error(path, `must be at most ${max} characters, got ${trimmed.length}`);
    return trimmed;
  }

  enumValue<T extends string>(value: unknown, path: string, allowed: readonly T[], fallback: T): T {
    if (typeof value === "string" && (allowed as readonly string[]).includes(value)) return value as T;
    this.error(
      path,
      value === undefined ? "is required" : `must be one of ${allowed.join("|")}, got ${JSON.stringify(value)}`,
    );
    return fallback;
  }

  boolean(value: unknown, path: string): boolean {
    if (typeof value === "boolean") return value;
    this.error(path, value === undefined ? "is required" : "must be a boolean");
    return false;
  }

  /** Optional array (absent/null is []), bounded. */
  array(value: unknown, path: string, max: number): unknown[] {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) {
      this.error(path, "must be an array");
      return [];
    }
    if (value.length > max) this.error(path, `must have at most ${max} items, got ${value.length}`);
    return value.slice(0, max);
  }

  textList(value: unknown, path: string, maxItems: number, maxChars: number): string[] {
    return this.array(value, path, maxItems).map((item, i) => this.text(item, `${path}[${i}]`, maxChars));
  }
}

/** Optional enum: absent/null is undefined; an out-of-vocabulary value is a reader error. */
function optionalEnum<T extends string>(value: unknown, path: string, allowed: readonly T[], r: Reader): T | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string" && (allowed as readonly string[]).includes(value)) return value as T;
  r.error(path, `must be one of ${allowed.join("|")}, got ${JSON.stringify(value)}`);
  return undefined;
}

/** Optional boolean: absent/null is undefined; a non-boolean is a reader error. */
function optionalBoolean(value: unknown, path: string, r: Reader): boolean | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "boolean") return value;
  r.error(path, "must be a boolean or null");
  return undefined;
}

/** Relative working directory: non-empty, no absolute path, no `..` escape. */
function parseCwd(value: unknown, path: string, r: Reader): string | undefined {
  const cwd = r.optionalText(value, path, PLAN_LIMITS.shortText);
  if (cwd === null) return undefined;
  if (cwd.startsWith("/") || /^[A-Za-z]:[\\/]/.test(cwd) || cwd.split("/").some((segment) => segment === ".." || segment === "")) {
    r.error(path, "must be a non-empty relative path without absolute or \"..\" segments");
    return undefined;
  }
  return cwd;
}

function parseDraft(data: Obj, r: Reader): GroomingPlanDraft {
  const L = PLAN_LIMITS;

  const v = r.object(data.verdict, "verdict");
  const laneObj = r.object(v.lane, "verdict.lane");
  const verdict: GroomingVerdict = {
    actionability: r.enumValue(v.actionability, "verdict.actionability", ACTIONABILITY_VALUES, "backlog"),
    workType: r.enumValue(v.workType, "verdict.workType", WORK_TYPE_VALUES, "implementation"),
    confidence: r.enumValue(v.confidence, "verdict.confidence", CONFIDENCE_VALUES, "low"),
    lane: {
      id: r.text(laneObj.id, "verdict.lane.id", L.shortText),
      confidence: r.enumValue(laneObj.confidence, "verdict.lane.confidence", CONFIDENCE_VALUES, "low"),
      reason: r.text(laneObj.reason, "verdict.lane.reason", L.shortText),
    },
    summary: r.text(v.summary, "verdict.summary", L.summary),
    rationale: r.text(v.rationale, "verdict.rationale", L.text),
    evidenceRefs: r.textList(v.evidenceRefs, "verdict.evidenceRefs", L.evidenceRefs, L.shortText),
    uncertainties: r.array(v.uncertainties, "verdict.uncertainties", L.uncertainties).map((item, i) => {
      const path = `verdict.uncertainties[${i}]`;
      const u = r.object(item, path);
      return {
        kind: r.enumValue(u.kind, `${path}.kind`, UNCERTAINTY_KIND_VALUES, "other"),
        question: r.text(u.question, `${path}.question`, L.shortText),
        material: r.boolean(u.material, `${path}.material`),
      };
    }),
    infoGap: parseInfoGap(v.infoGap, r),
  };

  let implementationBrief: ImplementationBrief | null = null;
  if (data.implementationBrief !== undefined && data.implementationBrief !== null) {
    const b = r.object(data.implementationBrief, "implementationBrief");
    const vcb = r.object(b.verifiedCurrentBehavior, "implementationBrief.verifiedCurrentBehavior");
    const steps = parsePlanSteps(b.steps, "implementationBrief.steps", r);
    const setupStatus = optionalEnum(b.setupStatus, "implementationBrief.setupStatus", SETUP_STATUS_VALUES, r);
    implementationBrief = {
      problem: r.text(b.problem, "implementationBrief.problem", L.text),
      verifiedCurrentBehavior: {
        statement: r.text(vcb.statement, "implementationBrief.verifiedCurrentBehavior.statement", L.text),
        evidenceRefs: r.textList(
          vcb.evidenceRefs,
          "implementationBrief.verifiedCurrentBehavior.evidenceRefs",
          L.evidenceRefs,
          L.shortText,
        ),
      },
      relevantPaths: r.array(b.relevantPaths, "implementationBrief.relevantPaths", L.relevantPaths).map((item, i) => {
        const path = `implementationBrief.relevantPaths[${i}]`;
        const p = r.object(item, path);
        return {
          ref: r.text(p.ref, `${path}.ref`, L.shortText),
          change: r.enumValue(p.change, `${path}.change`, PATH_CHANGE_VALUES, "reference"),
        };
      }),
      filesToCreate: r.textList(b.filesToCreate, "implementationBrief.filesToCreate", L.filesToCreate, L.shortText),
      invariants: r.textList(b.invariants, "implementationBrief.invariants", L.listItems, L.shortText),
      inScope: r.textList(b.inScope, "implementationBrief.inScope", L.listItems, L.shortText),
      outOfScope: r.textList(b.outOfScope, "implementationBrief.outOfScope", L.listItems, L.shortText),
      dependencies: r.array(b.dependencies, "implementationBrief.dependencies", L.dependencies).map((item, i) => {
        const path = `implementationBrief.dependencies[${i}]`;
        const d = r.object(item, path);
        return {
          ref: r.text(d.ref, `${path}.ref`, L.shortText),
          state: r.enumValue(d.state, `${path}.state`, DEPENDENCY_STATE_VALUES, "unknown"),
          evidenceRef: r.optionalText(d.evidenceRef, `${path}.evidenceRef`, L.shortText),
        };
      }),
      acceptanceCriteria: r
        .array(b.acceptanceCriteria, "implementationBrief.acceptanceCriteria", L.listItems)
        .map((item, i) => {
          const path = `implementationBrief.acceptanceCriteria[${i}]`;
          const a = r.object(item, path);
          const command = r.optionalText(a.command, `${path}.command`, L.shortText);
          const cwd = parseCwd(a.cwd, `${path}.cwd`, r);
          return {
            criterion: r.text(a.criterion, `${path}.criterion`, L.shortText),
            verification: r.enumValue(a.verification, `${path}.verification`, VERIFICATION_VALUES, "subjective"),
            ...(command !== null ? { command } : {}),
            ...(cwd !== undefined ? { cwd } : {}),
          };
        }),
      tests: r.textList(b.tests, "implementationBrief.tests", L.listItems, L.shortText),
      ...(setupStatus !== undefined ? { setupStatus } : {}),
      ...(steps ? { steps } : {}),
    };
  }

  const m = r.object(data.mutations, "mutations");
  let close: CloseRecommendation | null = null;
  if (m.close !== undefined && m.close !== null) {
    const c = r.object(m.close, "mutations.close");
    close = {
      reason: r.enumValue(c.reason, "mutations.close.reason", CLOSE_REASON_VALUES, "already_done"),
      rationale: r.text(c.rationale, "mutations.close.rationale", L.text),
      evidenceRefs: r.textList(c.evidenceRefs, "mutations.close.evidenceRefs", L.evidenceRefs, L.shortText),
      criteria: r.array(c.criteria, "mutations.close.criteria", L.closeCriteria).map((item, i) => {
        const path = `mutations.close.criteria[${i}]`;
        const e = r.object(item, path);
        return {
          criterion: r.text(e.criterion, `${path}.criterion`, L.shortText),
          evidenceRef: r.text(e.evidenceRef, `${path}.evidenceRef`, L.shortText),
          excerpt: r.text(e.excerpt, `${path}.excerpt`, L.excerpt, L.excerptMin),
        };
      }),
    };
  }
  const mutations: GroomingMutationIntent = {
    labelsToAdd: r.textList(m.labelsToAdd, "mutations.labelsToAdd", L.labels, L.shortText),
    labelsToRemove: r.textList(m.labelsToRemove, "mutations.labelsToRemove", L.labels, L.shortText),
    proposedTitle: r.optionalText(m.proposedTitle, "mutations.proposedTitle", L.titleMax, L.titleMin),
    proposedBody: r.optionalText(m.proposedBody, "mutations.proposedBody", L.body),
    githubComment: r.optionalText(m.githubComment, "mutations.githubComment", L.comment),
    close,
  };

  let decomposition: GroomingDecomposition = { required: false, reason: null, childBriefs: [] };
  if (data.decomposition !== undefined && data.decomposition !== null) {
    const d = r.object(data.decomposition, "decomposition");
    decomposition = {
      required: r.boolean(d.required, "decomposition.required"),
      reason: r.optionalText(d.reason, "decomposition.reason", L.text),
      childBriefs: r.array(d.childBriefs, "decomposition.childBriefs", L.childBriefs).map((item, i) => {
        const path = `decomposition.childBriefs[${i}]`;
        const c = r.object(item, path);
        const steps = parsePlanSteps(c.steps, `${path}.steps`, r);
        const setupStatus = optionalEnum(c.setupStatus, `${path}.setupStatus`, SETUP_STATUS_VALUES, r);
        return {
          title: r.text(c.title, `${path}.title`, L.titleMax, L.titleMin),
          problem: r.text(c.problem, `${path}.problem`, L.text),
          designDecision: r.optionalText(c.designDecision, `${path}.designDecision`, L.text),
          verifiedCurrentBehavior: r.optionalText(c.verifiedCurrentBehavior, `${path}.verifiedCurrentBehavior`, L.text),
          relevantPaths: r.textList(c.relevantPaths, `${path}.relevantPaths`, L.listItems, L.shortText),
          inScope: r.textList(c.inScope, `${path}.inScope`, L.listItems, L.shortText),
          outOfScope: r.textList(c.outOfScope, `${path}.outOfScope`, L.listItems, L.shortText),
          dependencies: r.textList(c.dependencies, `${path}.dependencies`, L.listItems, L.shortText),
          acceptanceCriteria: r.textList(c.acceptanceCriteria, `${path}.acceptanceCriteria`, L.childCriteria, L.shortText),
          tests: r.textList(c.tests, `${path}.tests`, L.listItems, L.shortText),
          ...(setupStatus !== undefined ? { setupStatus } : {}),
          ...(steps ? { steps } : {}),
        };
      }),
    };
  }

  const relatedWork = r.array(data.relatedWork, "relatedWork", L.relatedWork).map((item, i) => {
    const path = `relatedWork[${i}]`;
    const w = r.object(item, path);
    return {
      ref: r.text(w.ref, `${path}.ref`, L.shortText),
      relation: r.enumValue(w.relation, `${path}.relation`, RELATION_VALUES, "related"),
      note: r.text(w.note, `${path}.note`, L.shortText),
    };
  });

  return { verdict, implementationBrief, mutations, decomposition, relatedWork, releaseSignal: parseReleaseSignal(data.releaseSignal, r) };
}

/**
 * Setup/verify steps (#1992): absent/null/empty is undefined, so
 * "unspecified" and "none" share one shape and child fallback works. A bad
 * kind, empty text or non-string evidence is a reader error (the plan is
 * rejected); a step with no evidence is kept and flagged at render time.
 * New fields are optional: absent/null parses as absent, so old step shapes
 * still parse (readiness, not parsing, requires the enriched fields).
 */
function parsePlanSteps(value: unknown, path: string, r: Reader): PlanStep[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) {
    r.error(path, "must be an array");
    return undefined;
  }
  if (value.length > PLAN_LIMITS.planSteps) {
    r.error(path, `must have at most ${PLAN_LIMITS.planSteps} items, got ${value.length}`);
  }
  const steps = value.slice(0, PLAN_LIMITS.planSteps).map((item, i) => {
    const stepPath = `${path}[${i}]`;
    const s = r.object(item, stepPath);
    const evidence = s.evidence === undefined || s.evidence === null ? undefined : parseStepEvidence(s.evidence, `${stepPath}.evidence`, r);
    const command = r.optionalText(s.command, `${stepPath}.command`, PLAN_LIMITS.shortText);
    const cwd = parseCwd(s.cwd, `${stepPath}.cwd`, r);
    const origin = optionalEnum(s.origin, `${stepPath}.origin`, PLAN_STEP_ORIGIN_VALUES, r);
    const proves = r.optionalText(s.proves, `${stepPath}.proves`, PLAN_LIMITS.shortText);
    const manual = optionalBoolean(s.manual, `${stepPath}.manual`, r);
    if (manual === true && command !== null) r.error(`${stepPath}.command`, "a manual step must not carry a command");
    return {
      kind: r.enumValue(s.kind, `${stepPath}.kind`, PLAN_STEP_KIND_VALUES, "setup"),
      text: r.text(s.text, `${stepPath}.text`, PLAN_LIMITS.shortText),
      ...(command !== null ? { command } : {}),
      ...(cwd !== undefined ? { cwd } : {}),
      ...(origin !== undefined ? { origin } : {}),
      ...(proves !== null ? { proves } : {}),
      ...(manual !== undefined ? { manual } : {}),
      ...(evidence !== undefined ? { evidence } : {}),
    };
  });
  for (const kind of PLAN_STEP_KIND_VALUES) {
    const count = steps.filter((step) => step.kind === kind).length;
    const cap = kind === "setup" ? PLAN_LIMITS.setupSteps : PLAN_LIMITS.verifySteps;
    if (count > cap) r.error(path, `must have at most ${cap} ${kind} steps, got ${count}`);
  }
  return steps.length > 0 ? steps : undefined;
}

function parseStepEvidence(value: unknown, path: string, r: Reader): string[] | undefined {
  if (!Array.isArray(value)) {
    r.error(path, "must be an array");
    return undefined;
  }
  if (value.length > PLAN_LIMITS.stepEvidence) {
    r.error(path, `must have at most ${PLAN_LIMITS.stepEvidence} items, got ${value.length}`);
  }
  const entries = value.slice(0, PLAN_LIMITS.stepEvidence).map((item, i) => r.text(item, `${path}[${i}]`, PLAN_LIMITS.shortText)).filter((entry) => entry.length > 0);
  return entries.length > 0 ? entries : undefined;
}

/**
 * Optional in the grammar (absent/null is null); the validator requires a
 * non-null gap on a needs_info verdict and rejects one anywhere else
 * (dispatch#1452).
 */
function parseInfoGap(value: unknown, r: Reader): InfoGap | null {
  if (value === undefined || value === null) return null;
  const path = "verdict.infoGap";
  const g = r.object(value, path);
  return {
    kind: r.enumValue(g.kind, `${path}.kind`, INFO_GAP_KIND_VALUES, "investigation_incomplete"),
    question: r.text(g.question, `${path}.question`, PLAN_LIMITS.text),
    whyToolsCannotAnswer: r.text(g.whyToolsCannotAnswer, `${path}.whyToolsCannotAnswer`, PLAN_LIMITS.text),
  };
}

/**
 * Optional semantic-only release metadata (dispatch#1481): absent/null is
 * null. An out-of-vocabulary kind or significance is a reader error (an
 * invalid plan); the enum fallback only fills the returned value after the
 * error is recorded, never to silently accept the input.
 */
function parseReleaseSignal(value: unknown, r: Reader): ReleaseSignal | null {
  if (value === undefined || value === null) return null;
  const path = "releaseSignal";
  const s = r.object(value, path);
  return {
    kind: r.enumValue(s.kind, `${path}.kind`, RELEASE_SIGNAL_KIND_VALUES, "internal"),
    headline: r.text(s.headline, `${path}.headline`, PLAN_LIMITS.releaseHeadline),
    significance: r.enumValue(s.significance, `${path}.significance`, RELEASE_SIGNAL_SIGNIFICANCE_VALUES, "routine"),
    evidenceRefs: r.textList(s.evidenceRefs, `${path}.evidenceRefs`, PLAN_LIMITS.evidenceRefs, PLAN_LIMITS.shortText),
  };
}

// ─── Evidence checks ──────────────────────────────────────────────────────────

interface CitedRef {
  path: string;
  id: string;
  /** Required subject for this position, if any. */
  subject?: EvidenceSubject;
  /**
   * Validated but not relied upon (dispatch#1481): a semantic-only citation
   * must exist in the catalog but never feeds plan.citations, so it cannot
   * drive deriveEvidenceReliance or the freshness baseline.
   */
  semanticOnly?: boolean;
}

function citedRefs(draft: GroomingPlanDraft): CitedRef[] {
  const refs: CitedRef[] = [];
  draft.verdict.evidenceRefs.forEach((id, i) => refs.push({ path: `verdict.evidenceRefs[${i}]`, id }));
  const brief = draft.implementationBrief;
  if (brief) {
    brief.verifiedCurrentBehavior.evidenceRefs.forEach((id, i) =>
      refs.push({ path: `implementationBrief.verifiedCurrentBehavior.evidenceRefs[${i}]`, id }),
    );
    brief.relevantPaths.forEach((p, i) =>
      refs.push({ path: `implementationBrief.relevantPaths[${i}].ref`, id: p.ref, subject: "repository" }),
    );
    brief.dependencies.forEach((d, i) => {
      if (d.evidenceRef !== null) {
        refs.push({ path: `implementationBrief.dependencies[${i}].evidenceRef`, id: d.evidenceRef, subject: "related_work" });
      }
    });
  }
  draft.mutations.close?.evidenceRefs.forEach((id, i) => refs.push({ path: `mutations.close.evidenceRefs[${i}]`, id }));
  draft.mutations.close?.criteria?.forEach((c, i) =>
    refs.push({ path: `mutations.close.criteria[${i}].evidenceRef`, id: c.evidenceRef, subject: "repository" }),
  );
  draft.relatedWork.forEach((w, i) => refs.push({ path: `relatedWork[${i}].ref`, id: w.ref, subject: "related_work" }));
  // The release signal describes the issue's own meaning (dispatch#1481), so
  // any evidence id it cites is acceptable — issue, comment, repo, related
  // work — no subject is required, and the refs are validated but flagged
  // semantic-only: they never become citations the plan is held to.
  draft.releaseSignal?.evidenceRefs.forEach((id, i) =>
    refs.push({ path: `releaseSignal.evidenceRefs[${i}]`, id, semanticOnly: true }),
  );
  return refs;
}

/** Pinned repository evidence: a path read at the snapshot's head SHA. */
function isPinnedRepository(entry: EvidenceCatalogEntry | undefined): boolean {
  return entry !== undefined && entry.subject === "repository" && entry.pinned;
}

/**
 * The lane explicitly configured for escalation. Unlike getEscalationLane()
 * this never falls back to the default lane: design work must not land there.
 */
function explicitEscalationLane(): LaneConfig | undefined {
  return getClaimableLanes().find((lane) => lane.role === "escalation");
}

const GENERIC_COMMANDS = new Set([
  "tests pass", "run tests", "run the tests", "run all tests", "all tests pass",
  "tests passing", "passing tests", "run test", "run the test", "test passes",
  "tests", "test", "verify tests pass", "run unit tests", "run the unit tests",
]);

/** Bare phrases that describe testing without naming a literal command. */
export function isGenericCommand(command: string): boolean {
  const normalized = command.trim().toLowerCase().replace(/[.!]+$/, "");
  return GENERIC_COMMANDS.has(normalized);
}

function stepHasEvidence(step: PlanStep): boolean {
  return (step.evidence ?? []).some((entry) => entry.trim().length > 0);
}

/** A verify step qualifies only as command-backed (command+proves+origin) or manual (proves, no command). */
function verifyStepReasons(step: PlanStep, at: string): string[] {
  const reasons: string[] = [];
  if (step.manual) {
    if (step.command) reasons.push(`${at}.command: a manual step must not carry a command`);
    if (!step.proves) reasons.push(`${at}.proves: a manual verify step must state the expected result (proves)`);
    return reasons;
  }
  if (!step.command) reasons.push(`${at}.command: a verify step must carry a literal command or be manual with proves`);
  else if (isGenericCommand(step.command)) reasons.push(`${at}.command: "${step.command}" is generic, not a literal command`);
  if (!step.proves) reasons.push(`${at}.proves: a command-backed verify step must state the behavior it proves (proves)`);
  if (!step.origin) reasons.push(`${at}.origin: a command-backed verify step must declare origin ("found" or "run")`);
  return reasons;
}

/** A setup step qualifies only as command-backed (literal command + origin) or manual with proves. */
function setupStepReasons(step: PlanStep, at: string): string[] {
  const reasons: string[] = [];
  if (step.manual) {
    if (step.command) reasons.push(`${at}.command: a manual step must not carry a command`);
    if (!step.proves) reasons.push(`${at}.proves: a manual setup step must state the expected result (proves)`);
    return reasons;
  }
  if (!step.command) reasons.push(`${at}.command: a setup step must carry a literal command or be manual with proves`);
  else if (isGenericCommand(step.command)) reasons.push(`${at}.command: "${step.command}" is generic, not a literal command`);
  if (!step.origin) reasons.push(`${at}.origin: a command-backed setup step must declare origin ("found" or "run")`);
  return reasons;
}

/** Shared step checks for a ready implementation brief and a required child. */
function stepReadinessReasons(
  brief: { setupStatus?: SetupStatus; steps?: PlanStep[] },
  prefix: string,
  grounding?: StepGroundingIndex,
): string[] {
  const reasons: string[] = [];
  const steps = brief.steps ?? [];
  if (!brief.setupStatus) reasons.push(`${prefix}.setupStatus: a ready brief must declare setupStatus ("needed", "not_needed" or "unknown")`);
  else if (brief.setupStatus === "needed" && !steps.some((step) => step.kind === "setup")) {
    reasons.push(`${prefix}.steps: setupStatus "needed" requires at least one setup step`);
  } else if (brief.setupStatus !== "needed" && steps.some((step) => step.kind === "setup")) {
    reasons.push(`${prefix}.steps: setupStatus "${brief.setupStatus}" forbids setup steps`);
  }
  steps.forEach((step, i) => {
    const at = `${prefix}.steps[${i}]`;
    if (grounding && !stepHasEvidence(step)) {
      reasons.push(`${at}.evidence: a step must cite evidence`);
    } else if (step.origin === "run" && !stepHasEvidence(step)) {
      reasons.push(`${at}.evidence: a "run" step must cite evidence`);
    }
    if (grounding && stepHasEvidence(step)) {
      const entries = (step.evidence ?? []).filter((entry) => typeof entry === "string" && entry.trim().length > 0);
      if (!entries.every((entry) => stepEvidenceConfirmed(grounding, entry))) {
        reasons.push(`${at}.evidence: every cited evidence entry must be confirmed against pinned content`);
      } else if (isUngroundedStep(step, grounding)) {
        reasons.push(`${at}.evidence: a ${step.kind} step must be grounded against pinned content (every cited identifier confirmed and its command supported)`);
      }
    }
    if (step.kind === "verify") reasons.push(...verifyStepReasons(step, at));
    if (step.kind === "setup") reasons.push(...setupStepReasons(step, at));
  });
  if (!steps.some((step) => step.kind === "verify")) {
    reasons.push(`${prefix}.steps: at least one verify step is required (command-backed with command, proves and origin, or manual with proves)`);
  }
  return reasons;
}

/** Readiness for one child of a required decomposition; empty means the child is ready. */
export function evaluateChildBriefReadiness(brief: ChildBrief, index?: number, grounding?: StepGroundingIndex): string[] {
  const prefix = index === undefined ? "decomposition.childBriefs[?]" : `decomposition.childBriefs[${index}]`;
  return stepReadinessReasons(brief, prefix, grounding);
}

// ─── Readiness invariant ──────────────────────────────────────────────────────

/**
 * The readiness invariant (dispatch#1062). Returns every reason the draft
 * cannot be ready against this catalog; empty means it may be ready. It does
 * not look at verdict.actionability, so a later gate (#1063/#1065) can
 * re-evaluate a stored plan against a fresh catalog.
 *
 * A plan may be ready only when:
 * - it is bound to a captured, pinned snapshot;
 * - it cites repository evidence read at that pin;
 * - no material uncertainty remains (for design work, only the design
 *   choices themselves may remain);
 * - implementation work has a bounded brief with deterministic acceptance
 *   criteria, every path it marks "modify" was read at the pin, and it needs
 *   no decomposition;
 * - design work routes to the escalation lane, never the default lane;
 * - the lane is claimable and no close is recommended.
 */
export function evaluateReadiness(draft: GroomingPlanDraft, catalog: EvidenceCatalog): string[] {
  const reasons: string[] = [];
  const byId = new Map(catalog.entries.map((entry) => [entry.id, entry]));
  const { verdict, implementationBrief: brief } = draft;
  const design = verdict.workType === "design";

  if (!catalog.binding.evidenceDigest) {
    reasons.push("the evidence snapshot was not captured, so nothing is current to cite");
  } else if (!catalog.binding.headSha) {
    reasons.push("the evidence snapshot is not pinned to a default-branch head SHA");
  }
  if (!verdict.evidenceRefs.some((id) => isPinnedRepository(byId.get(id)))) {
    reasons.push("verdict.evidenceRefs must cite at least one repository source read at the pinned head SHA");
  }
  if (verdict.confidence === "low") {
    reasons.push("verdict.confidence is low");
  }
  verdict.uncertainties.forEach((u, i) => {
    if (!u.material) return;
    if (design && u.kind === "design_choice") return;
    reasons.push(`material uncertainty remains (verdict.uncertainties[${i}]): ${u.question}`);
  });
  if (draft.mutations.close) {
    reasons.push("a close is recommended (mutations.close), which contradicts ready");
  }

  const laneId = verdict.lane.id;
  const escalation = explicitEscalationLane();
  if (design && !escalation) {
    reasons.push("design work cannot be ready: no escalation lane is configured");
  } else if (!isClaimableLane(laneId)) {
    reasons.push(`lane "${laneId}" is not claimable`);
  } else if (design && laneId !== escalation?.id) {
    reasons.push(`design work must route to the escalation lane "${escalation?.id}", not "${laneId}"`);
  }

  if (!design) {
    if (draft.decomposition.required) {
      reasons.push("decomposition.required is true; an issue that must be split is not implementation-ready");
    }
    if (!brief) {
      reasons.push("implementationBrief is required for ready implementation work");
    } else {
      if (!brief.verifiedCurrentBehavior.evidenceRefs.some((id) => isPinnedRepository(byId.get(id)))) {
        reasons.push(
          "implementationBrief.verifiedCurrentBehavior.evidenceRefs must cite repository evidence read at the pinned head SHA",
        );
      }
      if (brief.relevantPaths.length === 0 && brief.filesToCreate.length === 0) {
        reasons.push("implementationBrief must name at least one relevant path or file to create");
      }
      // A path the worker is told to modify must exist as read at the pin:
      // a search hit or a path the model named may be stale or moved.
      // Reference-only paths are orientation and may stay surfaced.
      brief.relevantPaths.forEach((p, i) => {
        if (p.change === "modify" && !isPinnedRepository(byId.get(p.ref))) {
          reasons.push(
            `implementationBrief.relevantPaths[${i}] ("${p.ref}") is marked modify but was not read at the pinned head SHA`,
          );
        }
      });
      if (brief.inScope.length === 0) {
        reasons.push("implementationBrief.inScope must not be empty");
      }
      if (brief.acceptanceCriteria.length === 0) {
        reasons.push("implementationBrief.acceptanceCriteria must not be empty");
      }
      const grounding = buildStepGrounding(catalog);
      brief.acceptanceCriteria.forEach((a, i) => {
        if (a.verification === "subjective") {
          reasons.push(`implementationBrief.acceptanceCriteria[${i}] is not deterministic (verification: subjective)`);
        }
        if (a.verification === "command") {
          if (!a.command) {
            reasons.push(`implementationBrief.acceptanceCriteria[${i}].command: a command verification must carry a literal command`);
          } else if (isGenericCommand(a.command)) {
            reasons.push(`implementationBrief.acceptanceCriteria[${i}].command: "${a.command}" is generic, not a literal command`);
          } else if (!criterionCommandConfirmed(grounding, a.command)) {
            reasons.push(`implementationBrief.acceptanceCriteria[${i}].command: "${a.command}" is not confirmed against pinned repository content`);
          }
        }
      });
      reasons.push(...stepReadinessReasons(brief, "implementationBrief", grounding));
    }
  }

  return reasons;
}

// ─── Status derivation ────────────────────────────────────────────────────────

/** Claimed or under-review work: never the groomer's to move. */
export const IN_FLIGHT_STATUSES: readonly StatusLabel[] = ["status/in-progress", "status/in-review"];

/** The in-flight status an issue carries, if any. */
export function inFlightStatus(labels: readonly string[]): StatusLabel | null {
  return IN_FLIGHT_STATUSES.find((status) => labels.includes(status)) ?? null;
}

/** Status is a function of the verdict, not a free-form label choice. */
export function statusForActionability(actionability: Actionability): StatusLabel {
  switch (actionability) {
    case "ready":
      return "status/ready";
    case "blocked":
      return "status/blocked";
    case "already_done":
      return "status/done";
    default:
      return "status/backlog";
  }
}

// ─── Validator ────────────────────────────────────────────────────────────────

function looksLikeLegacyOutput(data: Obj): boolean {
  return data.verdict === undefined && ("lane" in data || "labelsToAdd" in data || "labelsToRemove" in data);
}

/**
 * Validate a model-emitted draft against the run's evidence catalog and
 * return the canonical plan. Errors are deterministic: field-path prefixed,
 * in a fixed check order. Lane coercions are recorded as resolutions.
 */
export function validateGroomingPlan(data: unknown, context: GroomingPlanValidationContext): GroomingPlanValidationResult {
  const { catalog } = context;
  const resolutions: ResolutionEvent[] = [];

  if (!isObj(data)) return { valid: false, errors: ["plan must be a JSON object"] };
  if (looksLikeLegacyOutput(data)) {
    return {
      valid: false,
      errors: [
        `plan uses the legacy GroomerOutput shape (top-level lane/labels); expected GroomingPlan v${GROOMING_PLAN_SCHEMA_VERSION} with verdict, implementationBrief, mutations, decomposition and relatedWork`,
      ],
    };
  }

  const r = new Reader();
  const draft = parseDraft(data, r);
  const errors = r.errors;
  const byId = new Map(catalog.entries.map((entry) => [entry.id, entry]));

  // Lane: configured id or alias.
  const laneConfig = resolveEnumConfig(GROOMER_ENUM_CONFIGS["lane.id"]);
  const rawLane = draft.verdict.lane.id;
  if (rawLane) {
    if (laneConfig.validValues.includes(rawLane)) {
      // ok
    } else if (laneConfig.aliases[rawLane] && laneConfig.validValues.includes(laneConfig.aliases[rawLane])) {
      draft.verdict.lane.id = laneConfig.aliases[rawLane];
      resolutions.push({ field: "verdict.lane.id", rawValue: rawLane, resolvedValue: draft.verdict.lane.id, source: "alias" });
    } else {
      errors.push(`verdict.lane.id: must be a configured lane (${laneConfig.validValues.join("|")}), got "${rawLane}"`);
    }
  }

  // Evidence references: every cited id must exist in this run's catalog.
  for (const ref of citedRefs(draft)) {
    const entry = byId.get(ref.id);
    if (!entry) {
      errors.push(`${ref.path}: unknown evidence reference "${ref.id}"`);
    } else if (ref.subject && entry.subject !== ref.subject) {
      errors.push(`${ref.path}: "${ref.id}" must be ${ref.subject === "repository" ? "a repository" : "a related-work"} evidence reference`);
    }
  }

  // Labels: priority/type allowlist only.
  for (const [key, list] of [
    ["labelsToAdd", draft.mutations.labelsToAdd],
    ["labelsToRemove", draft.mutations.labelsToRemove],
  ] as const) {
    list.forEach((label, i) => {
      const path = `mutations.${key}[${i}]`;
      if (label.startsWith("agent/")) errors.push(`${path}: must not contain agent/* labels: ${label}`);
      else if (label.startsWith("status/")) errors.push(`${path}: status is derived from verdict.actionability; do not set ${label}`);
      else if (!PLAN_LABELS.includes(label)) errors.push(`${path}: disallowed label: ${label}`);
    });
  }

  // Dependencies: a state that contradicts the cited GitHub state is wrong.
  draft.implementationBrief?.dependencies.forEach((d, i) => {
    const entry = d.evidenceRef ? byId.get(d.evidenceRef) : undefined;
    const contradicts =
      entry !== undefined &&
      entry.subject === "related_work" &&
      entry.state !== null &&
      d.state !== "unknown" &&
      (d.state === "open") !== (entry.state === "open");
    if (entry && contradicts) {
      errors.push(
        `implementationBrief.dependencies[${i}].state: "${d.state}" contradicts the cited evidence (${entry.id} is ${entry.state})`,
      );
    }
  });

  const { actionability } = draft.verdict;

  // The verdict's gap (#1452): a needs_info verdict must say what it is
  // waiting on and why this run's repository/related-work evidence cannot
  // answer it. Ordinary implementation or research uncertainty is not a
  // human prerequisite: only the declared kind, cross-checked against the
  // run's exploration facts below, decides who owes an answer.
  if (actionability === "needs_info" && !draft.verdict.infoGap) {
    errors.push(
      'verdict.infoGap: a needs_info verdict must name the unanswered question (question) and why the repository and related-work evidence cannot answer it (whyToolsCannotAnswer)',
    );
  } else if (actionability !== "needs_info" && draft.verdict.infoGap) {
    errors.push(`verdict.infoGap: only a needs_info verdict carries an info gap (actionability is "${actionability}")`);
  }

  // Close recommendation: already_done is the only applied close, and it is
  // exactly the already_done verdict. Duplicate/superseded are recorded
  // recommendations that must point at the related work they rely on.
  const close = draft.mutations.close;
  if (actionability === "already_done") {
    if (!close || close.reason !== "already_done") {
      errors.push('mutations.close: an already_done verdict requires a close with reason "already_done"');
    } else {
      // The close policy (dispatch#1063): closing an issue is the
      // highest-impact write, so it needs high confidence and direct
      // current-revision evidence. A merged PR, a commit or a human comment
      // may corroborate, but only repository content read at the pinned
      // head shows the work is done on the code as it is now.
      if (draft.verdict.confidence !== "high") {
        errors.push(`verdict.confidence: already_done closes the issue, which requires high confidence, got "${draft.verdict.confidence}"`);
      }
      if (!close.evidenceRefs.some((id) => isPinnedRepository(byId.get(id)))) {
        errors.push(
          "mutations.close.evidenceRefs: already_done must cite pinned repository evidence, read at the head SHA (not the issue itself or automation comments); related work or a human comment may corroborate but cannot close an issue alone",
        );
      }
      draft.verdict.uncertainties.forEach((u, i) => {
        if (u.material) errors.push(`verdict.uncertainties[${i}]: already_done cannot carry a material uncertainty: ${u.question}`);
      });
      // Grounding (dispatch#1099): the evidence must establish THIS issue's
      // acceptance, criterion by criterion with verbatim excerpts, or be a
      // merged PR whose closing reference is this issue. Evidence about
      // sibling, parent or dependent work only corroborates.
      errors.push(...evaluateCloseGrounding({ evidenceRefs: close.evidenceRefs, criteria: close.criteria ?? [] }, catalog).errors);
    }
  } else if (close) {
    if (close.reason === "already_done") {
      errors.push('mutations.close.reason: "already_done" requires verdict.actionability "already_done"');
    } else {
      const relation = close.reason === "duplicate" ? "duplicate_of" : "superseded_by";
      const candidates = new Set(draft.relatedWork.filter((w) => w.relation === relation).map((w) => w.ref));
      if (!close.evidenceRefs.some((id) => candidates.has(id))) {
        errors.push(`mutations.close.evidenceRefs: a ${close.reason} recommendation must cite a relatedWork entry with relation "${relation}"`);
      }
    }
  }

  // Decomposition: required means children are described, and each child
  // carries its own setupStatus/steps readiness (no parent inheritance).
  if (draft.decomposition.required && draft.decomposition.childBriefs.length === 0) {
    errors.push("decomposition.childBriefs: required decomposition must describe at least one child");
  }
  if (draft.decomposition.required) {
    const grounding = buildStepGrounding(catalog);
    draft.decomposition.childBriefs.forEach((child, i) => {
      errors.push(...evaluateChildBriefReadiness(child, i, grounding));
    });
  }

  if (errors.length > 0) return { valid: false, errors, resolutions };

  // Lane/readiness coherence. A ready verdict parked in the non-claimable
  // lane is moved to the lane its work type routes to (dispatch#492). A
  // non-ready verdict never sits in a claimable lane: that was how claimable
  // lanes used to promote issues implicitly.
  const lane = draft.verdict.lane;
  const design = draft.verdict.workType === "design";
  if (actionability === "ready" && !isClaimableLane(lane.id)) {
    const target = design ? explicitEscalationLane() : getDefaultClaimableLane();
    if (target) {
      resolutions.push({ field: "verdict.lane.id", rawValue: lane.id, resolvedValue: target.id, source: "invariant" });
      lane.reason = `${lane.reason} [auto: ready ${draft.verdict.workType} moved from non-claimable "${lane.id}" to "${target.id}"]`;
      lane.id = target.id;
    }
  } else if (actionability !== "ready" && isClaimableLane(lane.id)) {
    const backlog = getBacklogLane();
    if (backlog) {
      resolutions.push({ field: "verdict.lane.id", rawValue: lane.id, resolvedValue: backlog.id, source: "invariant" });
      lane.reason = `${lane.reason} [auto: ${actionability} moved from claimable "${lane.id}" to "${backlog.id}"]`;
      lane.id = backlog.id;
    }
  }

  let readiness: GroomingReadiness;
  if (actionability === "ready") {
    const failures = evaluateReadiness(draft, catalog);
    if (failures.length > 0) {
      return { valid: false, errors: failures.map((reason) => `readiness: ${reason}`), resolutions };
    }
    readiness = {
      ready: true,
      admission: design ? "escalation" : "implementation",
      lane: lane.id,
      evidenceDigest: catalog.binding.evidenceDigest,
      reasons: [],
      gapClass: null,
    };
  } else {
    // #1452: classify what the not-ready verdict waits on. Exploration facts
    // outrank a declared human question; with no facts (legacy callers) the
    // declaration stands. A needs_info answer without a gap (only possible
    // for drafts that predate the contract, which validation rejects above)
    // keeps gapClass null.
    const infoGap =
      actionability === "needs_info"
        ? resolveInfoGap(draft.verdict.infoGap ?? null, context.investigation ?? null)
        : null;
    readiness = {
      ready: false,
      admission: null,
      lane: null,
      evidenceDigest: catalog.binding.evidenceDigest,
      reasons: [`verdict is ${actionability}`, ...(infoGap ? [infoGapReadinessReason(infoGap)] : [])],
      gapClass: infoGap ? infoGap.resolution : null,
    };
  }

  // Citations are the ids the plan RELIES on. The release signal's refs
  // (dispatch#1481) were validated against the catalog above but are excluded
  // here: citations feed deriveEvidenceReliance and the freshness baseline,
  // and letting a signal-only ref be relied on would make the semantic-only
  // signal operational (it could change whether a groom applies or stales).
  const citationIds = [...new Set(citedRefs(draft).filter((ref) => !ref.semanticOnly).map((ref) => ref.id))];
  const citations: GroomingPlanCitation[] = citationIds.map((id) => {
    const entry = byId.get(id)!;
    return {
      id,
      subject: entry.subject,
      provenance: entry.provenance,
      authoritative: entry.authoritative,
      pinned: entry.pinned,
      state: entry.state,
    };
  });

  const plan: GroomingPlan = {
    schemaVersion: GROOMING_PLAN_SCHEMA_VERSION,
    evidence: { ...catalog.binding },
    ...draft,
    mutations: { ...draft.mutations, status: statusForActionability(actionability) },
    readiness,
    citations,
  };
  return { valid: true, plan, resolutions };
}

// ─── Compatibility mapping ────────────────────────────────────────────────────

function nextGroomingActionFor(plan: GroomingPlan): GroomAction | undefined {
  switch (plan.verdict.actionability) {
    case "ready":
      return plan.readiness.admission === "escalation" ? "escalate" : "promote_to_ready";
    case "needs_info":
      // #1557: only a concrete human question earns mark_needs_info. An
      // incomplete investigation waits on more machine work, not on a
      // maintainer, so it lands as mark_not_ready on the same non-claimable
      // backlog status and re-grooms on the existing bounded cooldown.
      return plan.readiness.gapClass === "investigation_incomplete" ? "mark_not_ready" : "mark_needs_info";
    case "blocked":
      return "mark_blocked";
    case "backlog":
      return "mark_not_ready";
    default:
      return undefined;
  }
}

/**
 * Map a plan onto the legacy GroomerOutput the run path and existing
 * run/history consumers read, during the rollout of the plan contract.
 *
 * `currentLabels` are the labels the mutation will be applied to. Every other
 * status/* label is removed, so the derived status is the only one left and
 * the exactly-one-status post-condition cannot keep a stale status/ready or a
 * foreign status. An issue carrying an in-flight status (in-progress/in-review)
 * keeps its status labels untouched.
 *
 * #1557: the resolved gap class decides the human-facing disposition. An
 * incomplete investigation is presented as the not-ready backlog disposition
 * (never `needs_info`) and carries no comment, because the missing input is
 * more machine investigation, not an answer a human owes.
 */
export function toGroomerOutput(plan: GroomingPlan, currentLabels: string[]): GroomerOutput {
  const { verdict, mutations } = plan;
  const status = mutations.status;
  const inFlight = inFlightStatus(currentLabels) !== null;
  // #1557: an incomplete investigation is not a needs-info verdict. It waits
  // on more machine work, so the output carries the not-ready disposition the
  // run persists (backlog / mark_not_ready) and no maintainer-facing comment.
  const incompleteInvestigation = plan.readiness.gapClass === "investigation_incomplete";
  // The derived status is the only status an applied groom leaves: every
  // other status/* label goes, including ones the groomer does not own
  // (the external groom route already strips them all).
  const staleStatuses = inFlight ? [] : currentLabels.filter((label) => label.startsWith("status/") && label !== status);
  const output: GroomerOutput = {
    actionability: incompleteInvestigation ? INCOMPLETE_INVESTIGATION_ACTIONABILITY : verdict.actionability,
    confidence: verdict.confidence,
    labelsToAdd: inFlight ? [...mutations.labelsToAdd] : [...mutations.labelsToAdd, status],
    labelsToRemove: [...new Set([...mutations.labelsToRemove, ...staleStatuses])],
    lane: { ...verdict.lane },
    summary: verdict.summary,
  };
  // #1557: a comment on an incomplete investigation would ask a human to do
  // the investigation Dispatch owes itself, so the run posts none for that
  // class. A human question keeps its comment — that one is genuinely owed.
  if (mutations.githubComment && !incompleteInvestigation) output.githubComment = mutations.githubComment;
  if (mutations.proposedTitle) output.proposedTitle = mutations.proposedTitle;
  if (mutations.proposedBody) output.proposedBody = mutations.proposedBody;
  if (verdict.actionability === "needs_info") {
    // #1557: the gap class decides which human-facing field the reason lands
    // on. A human question persists needsInfoReason under mark_needs_info; an
    // incomplete investigation persists a machine-prefixed notReadyReason
    // under mark_not_ready, so no incomplete run is ever presented as
    // information a human owes.
    if (plan.readiness.gapClass === "investigation_incomplete") output.notReadyReason = gapReason(plan);
    else output.needsInfoReason = gapReason(plan);
  }
  if (verdict.actionability === "blocked") output.blockedReason = verdict.rationale;
  if (verdict.actionability === "backlog") output.notReadyReason = verdict.rationale;
  const action = nextGroomingActionFor(plan);
  if (action) output.nextGroomingAction = action;
  return output;
}

/**
 * The machine-prefixed gap reason the verdict persists (#1452, #1557): the
 * verdict rationale with a machine-readable gap prefix, so a board card and
 * any log reader can tell an incomplete investigation from a genuine human
 * question without parsing prose. #1557 sends the two classes to different
 * fields — `human_question` to `Issue.needsInfoReason` under mark_needs_info,
 * `investigation_incomplete` to `Issue.notReadyReason` under mark_not_ready —
 * but the prefix text is shared. Plans whose gap predates the contract keep
 * the bare rationale.
 */
function gapReason(plan: GroomingPlan): string {
  const gap = plan.readiness.gapClass;
  if (!gap) return plan.verdict.rationale;
  if (gap === "investigation_incomplete") return `${INCOMPLETE_INVESTIGATION_REASON_PREFIX} ${plan.verdict.rationale}`;
  return `human_question(${plan.verdict.infoGap?.kind ?? "unspecified"}): ${plan.verdict.rationale}`;
}
