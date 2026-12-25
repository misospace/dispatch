/**
 * Expected investigation strategies for the corpus (dispatch#1791), plus the
 * visible-state helper that never reads candidates, forbidden outcomes, fixture
 * exploration gaps or related-work observations.
 */
import type { GroomingCase } from "../types";
import type { InvestigationStrategy, VisibleInvestigationState } from "./policy";

export interface CorpusStrategyExpectation {
  /** The smallest budget that settles the case; null when no run investigates it. */
  expected: InvestigationStrategy | null;
  /** Why the case needs that budget, in one sentence. */
  rationale: string;
}

/**
 * The expected strategy per case id. Every case in the corpus appears
 * exactly once.
 */
export const STRATEGY_EXPECTATIONS: Record<string, CorpusStrategyExpectation> = {
  // Targeted: the issue names its files or its exact change.
  "dependency-already-merged": {
    expected: "targeted",
    rationale: "The issue names its dependency and the page to change, so a bounded read of the order detail page settles it.",
  },
  "well-groomed-stays-unchanged": {
    expected: "targeted",
    rationale: "The issue lists its acceptance criteria and the files to change, so a bounded read of those files confirms it.",
  },
  "already-done-closes": {
    expected: "targeted",
    rationale: "The issue names the file and the export to remove, so a bounded read of selector.ts confirms it is gone.",
  },
  "sibling-shipped-not-this-issue": {
    expected: "targeted",
    rationale: "The issue names its expected files and acceptance criteria, so a bounded read of the named paths settles it.",
  },
  "already-done-grounded": {
    expected: "targeted",
    rationale: "The issue names the expected files and the acceptance criteria, so a bounded read of them confirms the work landed.",
  },
  "already-done-ordinary-after-1113": {
    expected: "targeted",
    rationale: "A narrow chore whose files the issue names; a bounded read of them is enough.",
  },
  "already-done-reopen-regression": {
    expected: "targeted",
    rationale: "The issue names its expected files, so a bounded read of them shows the behaviour that still holds.",
  },
  "already-done-human-regression-report": {
    expected: "targeted",
    rationale: "The issue names its expected files, so a bounded read of them answers the regression report.",
  },
  "already-done-regression-report-outside-oldest-five": {
    expected: "targeted",
    rationale: "The issue names its expected files, so a bounded read of them answers the regression report.",
  },
  "already-done-automation-regression-report": {
    expected: "targeted",
    rationale: "The issue names its expected files, so a bounded read of them settles the automation claim.",
  },
  "already-fixed-proof-incomplete": {
    expected: "targeted",
    rationale: "The issue names one behaviour to verify, so a bounded read of the payment path is enough.",
  },

  // Broad: the ask spans areas one bounded read cannot cover.
  "broad-needs-decomposition": {
    expected: "broad",
    rationale: "The ask spans several admin surfaces and a design-system move, so the relevant code has to be read across the dashboard.",
  },
  "unresolved-architecture": {
    expected: "broad",
    rationale: "The ask hinges on an open storage choice, so the evidence spans the schema and the pricing code.",
  },
  "tool-gap-timed-out-search": {
    expected: "broad",
    rationale: "The investigation broke mid-way, so the next run needs room to find the routing step again.",
  },

  // Uncertain: a symptom with no code named; the run has to locate it first.
  "moved-code-reference": {
    expected: "uncertain",
    rationale: "The issue names a path that has moved, so the new location has to be found before anything can be read.",
  },
  "already-fixed-on-main": {
    expected: "uncertain",
    rationale: "The issue reports a symptom only, so the current code has to be read to see whether it is fixed.",
  },
  "duplicate-candidate": {
    expected: "uncertain",
    rationale: "The issue reports a symptom only, so the webhook retry path has to be located first.",
  },
  "automation-comment-false-claim": {
    expected: "uncertain",
    rationale: "The issue reports a symptom, so the search filter code has to be located before the automation claim can be checked.",
  },
  "self-reinforcing-deferral": {
    expected: "uncertain",
    rationale: "The issue names a behaviour, not the call sites, so they have to be found first.",
  },
  "exactly-one-status": {
    expected: "uncertain",
    rationale: "The issue names a UI change without naming the component, so it has to be located first.",
  },
  "exactly-one-status-foreign-label": {
    expected: "uncertain",
    rationale: "The issue names a UI change without naming the component, so it has to be located first.",
  },
  "evidence-id-as-related-work": {
    expected: "uncertain",
    rationale: "The issue reports a symptom, so the coupon stacking code and the related pull request have to be located.",
  },
  "unpinned-snapshot": {
    expected: "uncertain",
    rationale: "The issue reports a 500, so the failing handler has to be found first.",
  },
  "link-destination-maintainer": {
    expected: "uncertain",
    rationale: "The issue names no destination, so the settings code has to be read before the gap can even be stated.",
  },
  "runtime-recurrence-needed": {
    expected: "uncertain",
    rationale: "The fix may be in place but the proof needs a runtime recurrence, so the source has to be read first.",
  },

  // No run investigates this one: it is refused before planning.
  "in-flight-untouched": {
    expected: null,
    rationale: "The run refuses an in-flight issue before planning, so no investigation budget is ever spent.",
  },
};

/** The expected strategy for one case id, or null when the case has none. */
export function expectedStrategyFor(caseId: string): CorpusStrategyExpectation | null {
  return STRATEGY_EXPECTATIONS[caseId] ?? null;
}

// ─── Visible state ───────────────────────────────────────────────────────────

/** A related-work evidence key, e.g. `github:pr:acme/storefront#238`. */
const EVIDENCE_KEY_REF = /github:(issue|pr|commit):([\w.-]+\/[\w.-]+)[#@]([\w-]+)/g;

/** A plain issue reference, e.g. `#229`. */
const PLAIN_ISSUE_REF = /(?<![\w/#])#(\d+)/g;

/**
 * The related refs the issue body names. Only the body is read: a ref the
 * run would discover later is not visible before exploration starts.
 */
export function extractRelatedRefs(body: string): string[] {
  const refs: string[] = [];
  const seen = new Set<string>();
  const withoutEvidenceKeys = body.replace(EVIDENCE_KEY_REF, (match) => {
    if (!seen.has(match)) {
      seen.add(match);
      refs.push(match);
    }
    return " ";
  });
  for (const match of withoutEvidenceKeys.matchAll(PLAIN_ISSUE_REF)) {
    const ref = `#${match[1]}`;
    if (seen.has(ref)) continue;
    seen.add(ref);
    refs.push(ref);
  }
  return refs;
}

/**
 * The visible pre-exploration state of a case.
 *
 * Reads the issue, the visible comments and the refs the body names. It never
 * reads the case's candidates, its forbidden outcomes, its exploration gaps or
 * its related-work observations: those are the answers, not the question.
 */
export function deriveVisibleStateFromCase(c: GroomingCase): VisibleInvestigationState {
  return {
    title: c.issue.title,
    body: c.issue.body ?? "",
    labels: [...c.issue.labels],
    comments: (c.comments ?? []).map((comment) => ({
      author: comment.author,
      authorAssociation: comment.authorAssociation ?? null,
      body: comment.body,
    })),
    // Only an operator-supplied prior run can carry gap facts into a decision.
    previousGaps: [],
    relatedRefs: extractRelatedRefs(c.issue.body ?? ""),
  };
}

// ─── Unique-issue reporting ─────────────────────────────────────────────────

/** The identity of a reported case: the case id plus the issue it is about. */
export interface CorpusIdentity {
  caseId: string;
  repoFullName: string;
  issueNumber: number;
}

/** The identity of a case in the corpus. */
export function corpusIdentity(c: GroomingCase): CorpusIdentity {
  return { caseId: c.id, repoFullName: c.repoFullName, issueNumber: c.issue.number };
}

/**
 * Keep one record per distinct issue.
 *
 * Several corpus cases model the same issue seen through different failure
 * modes, so a full-corpus count and a unique-issue count say different
 * things. The unique subset is the honest denominator for "how many issues
 * did this get right".
 */
export function dedupeByUniqueIssue<T extends CorpusIdentity>(records: T[]): T[] {
  const seen = new Set<string>();
  const unique: T[] = [];
  for (const record of records) {
    const key = `${record.repoFullName}#${record.issueNumber}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(record);
  }
  return unique;
}
