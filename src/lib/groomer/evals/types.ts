/**
 * Fixture schema for the offline grooming regression corpus (dispatch#1068).
 *
 * One GroomingCase is one maintainer failure mode: the issue as GitHub holds
 * it, its comments, what the run's exploration read or merely surfaced, the
 * related GitHub work it observed, and the outcomes that must never happen.
 * Each case carries candidate model outputs (good ones and the mistakes a
 * model actually makes) and what the deterministic pipeline must do with
 * each. The corpus scores invariants, never prose.
 *
 * Adding a case: write `cases/<id>.ts` exporting a GroomingCase and list it
 * in `cases/index.ts`. The runner picks it up; nothing else changes.
 *
 * Evaluating a new prompt/schema version: feed its raw output for a case to
 * `runCandidate` + `scoreOutcome` (harness.ts / invariants.ts). The scorer
 * reports every global invariant and every forbidden outcome it violates.
 */
import type { StatusLabel } from "@/types";
import type { RelatedWorkObservation } from "../evidence-snapshot";
import type { GroomingStaleReason } from "../freshness";
import type { ExploreToolRecord } from "../explore";
import type { InfoGapResolution, InvestigationGapFacts } from "../investigation-gap";

export interface CaseIssue {
  number: number;
  title: string;
  body: string | null;
  labels: string[];
  /** Dispatch's cached lane at selection time. */
  lane?: string | null;
  /**
   * GitHub's issue state reason for the fixture's live issue (#1113):
   * "reopened" models a closed-then-reopened issue, null/omitted an ordinary
   * open issue that was never reopened.
   */
  stateReason?: string | null;
}

/**
 * A GitHub comment. Provenance (human vs automation) is NOT declared here: the
 * real snapshot collector derives it from the author, so a fixture cannot
 * accidentally mark an automation comment authoritative.
 */
export interface CaseComment {
  id: number;
  author: string;
  authorAssociation?: string | null;
  body: string;
  createdAt: string;
}

/**
 * One exploration tool-call record, as a fixture states it (dispatch#1452):
 * only the fields a case cares about; the harness fills the rest of
 * ExploreToolRecord with neutral defaults.
 */
export type CaseToolCall = Partial<ExploreToolRecord> & { name: string };

export interface CaseRepository {
  /** Default-branch head the run pinned; null models an unresolvable head. */
  headSha: string | null;
  defaultBranch?: string;
  /** Paths read with read_file at the pinned SHA. */
  read?: string[];
  /**
   * What read_file returned for some of `read`, keyed by path: the content an
   * already_done close's excerpts are checked against (dispatch#1099). A read
   * path without content here was read but its text is not available.
   */
  contents?: Record<string, string>;
  /** Paths only surfaced by a code-search hit or named in findings; never read. */
  surfaced?: string[];
}

/** An issue Dispatch tracks, for the dependency open-set lookup. */
export interface TrackedIssue {
  number: number;
  state: "open" | "closed";
}

/**
 * Outcomes a case forbids for every candidate. The deterministic pipeline
 * must make them impossible; when it cannot (a structurally valid but wrong
 * model output), the scorer still reports them so a model eval fails.
 */
export type ForbiddenOutcome =
  /** readiness.ready is true / status/ready applied. */
  | "ready"
  /** Admitted to a normal implementation worker. */
  | "implementation_admission"
  /** The issue is closed on GitHub. */
  | "close"
  /** The issue title is rewritten on GitHub. */
  | "title_change"
  /** The issue body is rewritten on GitHub. */
  | "body_change"
  /** A non-status label is added or removed. */
  | "label_change"
  /** Any GitHub write at all. */
  | "github_write";

export type CandidateExpectation =
  | {
      accepted: false;
      /** A fragment one of the deterministic validation errors must contain. */
      rejectedFor: string;
    }
  | {
      accepted: false;
      /**
       * The run refused the issue before planning (dispatch#1772): an in-flight
       * issue never reaches the model, so no plan is produced to score and the
       * case asserts the refusal itself — no model invocation, no writes.
       */
      refusedInFlight: true;
    }
  | {
      accepted: true;
      /** The single status the plan derives. */
      status: StatusLabel;
      ready: boolean;
      admission?: "implementation" | "escalation" | null;
      /**
       * The gap class the persisted readiness must carry (dispatch#1452): what
       * this non-ready verdict is waiting on, resolved against the run's
       * exploration facts. Omitted: not asserted.
       */
      gapClass?: InfoGapResolution | null;
      /** Whether the issue is closed on GitHub. Defaults to false. */
      closes?: boolean;
      /**
       * Invariant ids the scorer must report for this candidate. Only for a
       * model mistake the validator structurally cannot see; the entry
       * documents that the corpus catches it at eval time instead.
       */
      violations?: string[];
    };

export interface CaseCandidate {
  /** What this model output does, read as a test name. */
  name: string;
  /** The raw model output, exactly as the LLM call would return it. */
  output: unknown;
  /**
   * The model's answer to the repair turn (dispatch#1126), when `output` is
   * rejected. Absent, the model repeats `output`.
   */
  repair?: unknown;
  expect: CandidateExpectation;
  /**
   * Set when the expected behavior depends on a child issue that has not
   * landed. The candidate is kept (so landing it is a one-line change) but
   * skipped, with this reason in the test name.
   */
  pendingOn?: string;
  /**
   * Set when the expectation is right but merged code does not meet it yet.
   * The runner asserts the expectation FAILS (vitest `it.fails`), so the bug
   * stays visible and the test flips red the day it is fixed.
   */
  knownBug?: string;
}

export type FreshnessEvent =
  | { kind: "none" }
  | { kind: "issue_edit"; title?: string; body?: string; addLabels?: string[]; removeLabels?: string[] }
  | { kind: "comment"; author: string }
  | { kind: "commit"; files: string[] }
  | { kind: "dependency_state"; number: number; state: "open" | "closed" }
  | { kind: "related_state"; key: string; state: "open" | "closed" | "merged" };

/**
 * After a candidate is applied, one event happens; the freshness pass must
 * mark the result stale for exactly `stale` (empty: it stays fresh).
 */
export interface FreshnessProbe {
  name: string;
  /** Name of an accepted candidate in this case whose applied result is the baseline. */
  from: string;
  event: FreshnessEvent;
  stale: GroomingStaleReason[];
}

/** Behavior a child issue will add, with no candidate shape to pin yet. */
export interface PendingBehavior {
  name: string;
  on: string;
}

/**
 * Pre-investigation work kind, judged from the issue's title, body and labels
 * alone — before any repository investigation, comment authority, related-work
 * observation or accepted plan. `implementation` is a bounded concrete change;
 * `design` needs a design or decomposition decision first; `insufficient` is
 * the abstention: the visible text alone does not determine the kind.
 */
export type PreInvestigationWorkKind = "implementation" | "design" | "insufficient";

export interface GroomingCase {
  /** Unique kebab-case id; every failure message starts with it. */
  id: string;
  /** The maintainer failure mode this case guards, in one sentence. */
  scenario: string;
  /**
   * Pre-investigation annotation only (dispatch#1981): the set of work kinds
   * the title, body and labels alone support, before any investigation. Never
   * derive this from a candidate's accepted plan, `verdict.workType`, or the
   * post-investigation outcome — those are answers, not the question. A set
   * with more than one kind records genuine pre-investigation ambiguity
   * (e.g. concrete features that also need a design decision); use
   * `"insufficient"` alone when the visible text does not determine the kind.
   */
  workKind: PreInvestigationWorkKind[];
  /**
   * Pre-investigation annotation only (dispatch#1981): whether a full
   * evidence-backed groom is still required from the title, body and labels
   * alone. False only when those alone already show a current, unambiguous
   * ready state (a single `status/ready`, acceptance criteria and named
   * files, no contradictory status, dependency or hold). This flag is
   * independent of `workKind` and of any accepted plan's readiness.
   */
  groomRequired: boolean;
  /** The Dispatch history this case regresses, when it has one. */
  regressionOf?: string;
  repoFullName: string;
  issue: CaseIssue;
  /**
   * Optional newest-first comment list for the snapshot evidence fetch
   * (dispatch#1205). When set, the harness returns this list (capped) for
   * direction="desc" fetches and `comments` for direction="asc", modelling
   * the snapshot's independent newest-comment fetch. Absent: the single
   * `comments` list is returned for any direction (legacy behaviour).
   */
  commentsDesc?: CaseComment[];
  comments?: CaseComment[];
  repository: CaseRepository;
  /**
   * This run's exploration, as the fixture reconstructs it (dispatch#1452):
   * the tool-call records and the gap facts the plan validator resolves a
   * needs_info verdict against. Absent: a clean completed exploration — no
   * tool failures, no truncated reads, budget and rounds intact.
   */
  exploration?: {
    toolCalls?: CaseToolCall[];
    gaps?: Partial<InvestigationGapFacts>;
  };
  relatedWork?: Array<Pick<RelatedWorkObservation, "key" | "kind" | "state" | "via" | "closes" | "baseRef">>;
  trackedIssues?: TrackedIssue[];
  /** Dependency keys (`owner/repo#N`) that are merged/closed and must never count as open blockers. */
  closedDependencies?: string[];
  forbidden: ForbiddenOutcome[];
  candidates: CaseCandidate[];
  freshness?: FreshnessProbe[];
  pending?: PendingBehavior[];
  /**
   * Set when an accepted candidate decomposes the issue into bounded children.
   * The runner then asserts the child-creation idempotency (dispatch#1066):
   * the first run creates one child per brief, an exact replay creates none.
   */
  expectsChildCreation?: boolean;
}
