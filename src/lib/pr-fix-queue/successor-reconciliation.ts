/**
 * Successor evidence reconciliation (#1922): the issuance-time check that
 * reconciles a queued PR-fix row's RECORDED evidence against the LIVE forge
 * state before a successor attempt is granted.
 *
 * The bug it closes: Dispatch issued a successor attempt on a stale baseline.
 * The previous attempt's PR had already been pushed (head `46c3e2764`) and a
 * reviewer had submitted a CHANGES_REQUESTED review against that head, yet the
 * successor attempt was issued with the OLD commit as its baseline and with a
 * review-evidence snapshot that did not contain the review at all. The new
 * worker therefore repeated the previous worker's work and — because the FIXED
 * publication guard compares the live head against the attempt baseline — a
 * worker that pushed NOTHING still passed that guard and could claim credit
 * for the earlier push.
 *
 * The reconciliation is a PAYLOAD-and-BASELINE correction, never a second
 * evidence authority: it reads the live head and the live reviews, asks the
 * #1817 rules what still stands, and issues the attempt on the VERIFIED head.
 * It writes no ledger row and moves no watermark — the durable evidence ledger
 * keeps its single writer and its dispatch boundary.
 *
 * Three outcomes, decided by the PURE function below:
 * - `defer`: the forge could not be read. The row stays QUEUED, no attempt is
 *   consumed, and the next poll retries — an unreadable fact is never a
 *   resolution (fail closed).
 * - `dispose`: nothing remains to fix at the verified head. The row's work WAS
 *   review feedback, the durable ledger proves review evidence exists, every
 *   recorded finding is authoritatively resolved, and no review is outstanding
 *   — the #1121 "already addressed" disposition.
 * - `issue`: the attempt is granted, carrying the reconciled findings and a
 *   baseline anchored to the verified head.
 */

import { normalizePrFixType } from "@/types";
import {
  fetchPullRequestHeadSha,
  fetchPullRequestReviews,
  type PullRequestReview,
} from "../github-prs";
import { classifyReviewerObservation } from "../reviewer-observation";
import { readReviewEvidenceRows } from "./evidence";
import {
  reconcileReviewEvidence,
  supersededByOwnersLaterReview,
  type ReviewEvidenceLedgerIdentity,
} from "./review-reconciliation";
import { MAX_EVIDENCE_LENGTH } from "./shared";
import { type PrFixQueueClient } from "./client";

/**
 * One live review, projected to what the reconciliation reads. A structural
 * superset of `ReviewEvidenceLiveReview`: the same fields plus the review's
 * body, which is what a missing finding is rebuilt from.
 */
export interface SuccessorLiveReview {
  /** The forge's review id, as the ledger identity's trailing segment. */
  id: string;
  /** The reviewer's login — a supersession only counts from the SAME actor. */
  actorLogin: string | null;
  state: string | null;
  commitId: string | null;
  submittedAt: string | null;
  /** The review body; null/empty means no comment body was published. */
  body: string | null;
}

/** What the reconciliation concluded about a successor attempt. */
export type SuccessorReconciliationOutcome = "issue" | "defer" | "dispose";

export interface SuccessorReconciliationInput {
  /** The row's recorded head at ingestion (the mutable enqueue-time value). */
  recordedHeadSha: string | null;
  /** The immutable per-attempt baseline the FIXED publication guard compares. */
  attemptHeadSha: string | null;
  /** The row's stored finding bodies. */
  recordedFeedback: readonly string[];
  /** Index-aligned evidence-key bindings for `recordedFeedback` (#1922
   * review): entry `i` names the durable evidence key that produced
   * `recordedFeedback[i]` at ingestion (`""`/missing = unbound). Per-body
   * coverage requires every stored body to be bound to a key that names a
   * durable review/review_comment ledger row — a raw count cannot prove that
   * when enqueue dedup collapses identities onto one body. */
  recordedFeedbackEvidence?: readonly (string | null)[] | null;
  /** The durable review-evidence ledger rows (#1249). */
  recordedReviews: readonly ReviewEvidenceLedgerIdentity[];
  /** Whether the row's work is review feedback (the REVIEW_FEEDBACK lane). */
  reviewDriven: boolean;
  /** The PR's live head; null means the forge could not be read. */
  liveHeadSha: string | null;
  /** The PR's live reviews; null means the forge could not be read. */
  liveReviews: readonly SuccessorLiveReview[] | null;
  /** The row's current durable-ledger sequence (#1249); carried into the
   * settlement predicate so new evidence in the read→write gap no-ops. */
  evidenceSequence?: number | null;
}

export interface SuccessorReconciliationDecision {
  outcome: SuccessorReconciliationOutcome;
  /** Bounded human-readable explanation of the outcome. */
  reason: string;
  /** The recorded findings followed by the reconciled additions, de-duplicated. */
  findings: string[];
  /** The findings the recorded evidence did not carry. */
  additionalFindings: string[];
  /** The live head the attempt is issued against; null when unreadable. */
  verifiedHeadSha: string | null;
  /** Whether the recorded attempt baseline differs from the verified head. */
  staleBaseline: boolean;
  /** The durable-ledger sequence the decision was made on; null when unreadable.
   * Carried into the settlement predicate so new evidence in the gap no-ops. */
  evidenceSequence: number | null;
}

/** The row projection the IO adapter reads. */
export interface SuccessorReconciliationItem {
  id: string;
  repo: string;
  pr: number;
  headSha?: string | null;
  attemptHeadSha?: string | null;
  feedback?: readonly string[] | null;
  /** Index-aligned evidence-key bindings for `feedback` (#1922 review). */
  feedbackEvidenceKeys?: readonly (string | null)[] | null;
  /** The queue row's current lane. */
  fixType?: string | null;
  /** The persisted DISPATCHED lane, when the generation was already handed out. */
  attemptType?: string | null;
  /** The row's current durable-ledger sequence (#1249); carried into the
   * settlement predicate so new evidence in the read→write gap no-ops. */
  evidenceSequence?: number | null;
}

function normState(value: string | null | undefined): string {
  return (value ?? "").trim().toUpperCase();
}

/**
 * Whether a live review is still OUTSTANDING at the verified head: it asks for
 * changes and the reviewer's own newer review has not withdrawn it. The
 * withdrawal rule is #1817's — a NEWER review by the SAME actor, written
 * against the verified head, carrying an affirmative disposition (APPROVED or
 * CHANGES_REQUESTED) — so the successor path and the lane-routing path can
 * never disagree about what stands.
 *
 * #1922 review: ingestion also treats a CONFIGURED REVIEWER's current-head
 * machine findings in a COMMENTED review as actionable (the handoff/legacy
 * envelope carries PR-owned signals). The live scan must reuse the same
 * classification or a COMMENTED review with findings that arrives before sync
 * records it would be omitted from the hand-out — and, if the older ledger
 * entries are cleared, the row could be marked FIXED with that finding
 * unresolved. A machine-surface review is outstanding under the same
 * supersession rule as a native CHANGES_REQUESTED review.
 */
function isOutstandingLiveReview(
  live: SuccessorLiveReview,
  liveReviews: readonly SuccessorLiveReview[],
  headSha: string,
): boolean {
  const state = normState(live.state);
  if (state === "CHANGES_REQUESTED") {
    return !supersededByOwnersLaterReview(live, liveReviews, headSha);
  }
  // #1922 review: ingestion withdraws DISMISSED and PENDING reviews before
  // consulting the machine surface (`reviewEventActionable`). The live scan
  // must do the same or a dismissed configured-reviewer review carrying a
  // current-head findings envelope would be treated as outstanding.
  if (state === "DISMISSED" || state === "PENDING") return false;
  const observation = classifyReviewerObservation({
    actorLogin: live.actorLogin,
    body: live.body,
    currentHeadSha: headSha,
  });
  if (observation.authority !== "current" || !observation.actionable) return false;
  return !supersededByOwnersLaterReview(live, liveReviews, headSha);
}

/**
 * The finding text a missing review contributes to the hand-out: the review's
 * factual identity plus its body, bounded to `MAX_EVIDENCE_LENGTH`. The
 * template carries no URL — the worker reads the PR it is already working on.
 */
function buildFindingText(review: SuccessorLiveReview): string {
  const actor = review.actorLogin?.trim() || "unknown";
  const commit = review.commitId?.trim() || "unknown";
  const body = review.body?.trim() ?? "";
  const prefix = `Review ${review.id} requested changes on ${commit} by ${actor}: `;
  const detail = body || "no comment body was published with the review.";
  const room = MAX_EVIDENCE_LENGTH - prefix.length;
  if (room <= 0) return prefix.slice(0, MAX_EVIDENCE_LENGTH);
  const text = detail.length <= room ? detail : `${detail.slice(0, room - 1)}…`;
  return `${prefix}${text}`;
}

/** De-duplicate finding bodies by trimmed text, preserving order. */
function dedupeFindings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    if (typeof value !== "string") continue;
    const key = value.trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    result.push(value);
  }
  return result;
}

/**
 * Decide what a successor attempt may be issued on, from the row's recorded
 * evidence and the forge's live state. Pure: no Prisma, no network.
 *
 * The order of the rules is the fail-closed one: an unreadable head or an
 * unreadable review set defers the attempt (an unprovable fact is never a
 * resolution), and only a fully proven "nothing remains" disposes of the row.
 */
export function decideSuccessorReconciliation(
  input: SuccessorReconciliationInput,
): SuccessorReconciliationDecision {
  const recordedFeedback = Array.isArray(input.recordedFeedback) ? input.recordedFeedback : [];
  const liveHead = typeof input.liveHeadSha === "string" ? input.liveHeadSha.trim() : "";
  const attemptBaseline = typeof input.attemptHeadSha === "string" ? input.attemptHeadSha.trim() : "";

  if (!liveHead) {
    return {
      outcome: "defer",
      reason: "The PR head could not be read from the forge; the successor attempt defers until the live head is verifiable (#1922).",
      findings: dedupeFindings(recordedFeedback),
      additionalFindings: [],
      verifiedHeadSha: null,
      staleBaseline: true,
      evidenceSequence: input.evidenceSequence ?? null,
    };
  }

  if (input.liveReviews === null || input.liveReviews === undefined) {
    return {
      outcome: "defer",
      reason: "The PR's review evidence could not be read from the forge; the successor attempt defers until the live reviews are verifiable (#1922).",
      findings: dedupeFindings(recordedFeedback),
      additionalFindings: [],
      verifiedHeadSha: liveHead,
      staleBaseline: attemptBaseline !== liveHead,
      evidenceSequence: input.evidenceSequence ?? null,
    };
  }

  const liveReviews = input.liveReviews;
  const outstanding = liveReviews.filter((review) => isOutstandingLiveReview(review, liveReviews, liveHead));
  const reconciliation = reconcileReviewEvidence({
    headSha: liveHead,
    ledger: input.recordedReviews,
    liveReviews,
  });
  const standing = reconciliation.standing;

  // #1922 review: a review ID in the durable ledger does NOT prove its body is
  // still in the payload. Enqueue caps stored feedback at 12 entries, so later
  // feedback can evict the body of a review that still stands — reconciliation
  // that skips by ledger ID would hand the successor no copy of the finding.
  // Deduplicate against what the worker ACTUALLY RECEIVES: the recorded
  // feedback bodies. A review whose body (or the formatted finding built from
  // it) is already present is not re-added; a review whose body was evicted is
  // carried into the hand-out again.
  const additionalFindings: string[] = [];
  for (const review of outstanding) {
    const finding = buildFindingText(review);
    const body = (review.body ?? "").trim();
    const covered = recordedFeedback.some((entry) => {
      const text = (entry ?? "").trim();
      if (!text) return false;
      if (text === finding.trim()) return true;
      // Ingestion stores a review's body verbatim as feedback, so an exact
      // body match means the worker already received it. A substring match is
      // NOT enough: a longer feedback entry that merely contains the body
      // could mask a distinct finding.
      return body.length > 0 && text === body;
    });
    if (covered) continue;
    additionalFindings.push(finding);
  }

  const findings = dedupeFindings([...recordedFeedback, ...additionalFindings]);

  // Nothing remains to fix: the row's work WAS review feedback, the durable
  // ledger proves review evidence exists, every recorded finding is resolved
  // or superseded, and no live review is outstanding at the verified head.
  // The verdict must be `cleared`: an identity that could not be evaluated
  // leaves the verdict `unknown`, and an unevaluated finding is not a resolved
  // one — the row keeps its work.
  //
  // #1922 review: a nonempty ledger with all entries cleared does NOT prove
  // that all queued feedback is cleared — COUNT alone cannot prove coverage.
  // A record-only observation (an APPROVED/DISMISSED/COMMENTED/PENDING review)
  // writes a ledger row but NO feedback body, while an inline review comment
  // whose thread state was unreadable appends feedback WITHOUT a ledger row.
  // The two can cancel out in a raw count (2 feedback, 2 ledger rows) while
  // one feedback entry has no identity of its own and cannot be proven
  // resolved. Coverage must therefore be counted against ledger identities
  // that actually PRODUCE feedback: a review whose version names
  // `state=changes_requested` or carries the `ri=findings` intake token (a
  // configured reviewer's current-head machine findings), and every
  // `review_comment` identity. A review identity with no version (a legacy
  // row) cannot be classified — it is not counted, so the disposition cannot
  // prove coverage and the row keeps its work (fail closed).
  const feedbackProducingCount = input.recordedReviews.filter((row) => {
    const kind = (row.kind ?? "").trim().toLowerCase();
    if (kind === "review_comment") return true;
    if (kind !== "review") return false;
    const version = (row.version ?? "").toLowerCase();
    if (!version) return false;
    return version.includes("state=changes_requested") || version.includes("ri=findings");
  }).length;

  // #1922 review: per-body coverage. The count above still cannot prove that
  // EVERY stored body belongs to a cleared ledger identity, because enqueue
  // deduplicates identical bodies: two cleared feedback-producing review
  // identities can collapse onto ONE stored body, while an actionable inline
  // comment whose thread state was unreadable (no ledger row of its own) adds
  // a SECOND, unaccounted body — the counts then match (2 = 2) and the row
  // would be disposed with the inline finding never evaluated. So each body is
  // bound to the evidence identity that produced it, and EVERY body's bound key
  // must name a durable review/review_comment ledger row. An unbound body
  // (a legacy row, a dispatch-generated wall, or an unreadable-thread enqueue
  // whose key has no ledger row) proves nothing, so the row keeps its work
  // (fail closed).
  const ledgerIdentities = new Set(input.recordedReviews.map((row) => row.identity));
  const recordedFeedbackEvidence = Array.isArray(input.recordedFeedbackEvidence)
    ? input.recordedFeedbackEvidence
    : [];
  const everyBodyBound = recordedFeedback.every((_body, index) => {
    const entry = recordedFeedbackEvidence[index];
    const key = typeof entry === "string" ? entry.trim() : "";
    return key.length > 0 && ledgerIdentities.has(key);
  });

  const nothingRemains =
    input.reviewDriven &&
    input.recordedReviews.length > 0 &&
    input.recordedFeedback.length <= feedbackProducingCount &&
    everyBodyBound &&
    reconciliation.verdict === "cleared" &&
    standing.length === 0 &&
    outstanding.length === 0;

  const staleBaseline = attemptBaseline !== liveHead;
  const recorded = typeof input.recordedHeadSha === "string" ? input.recordedHeadSha.trim() : "";

  if (nothingRemains) {
    return {
      outcome: "dispose",
      reason: `Nothing remains to fix at the verified head ${liveHead}: every recorded review finding is resolved and no review is outstanding (#1922).`,
      findings,
      additionalFindings,
      verifiedHeadSha: liveHead,
      staleBaseline,
      evidenceSequence: input.evidenceSequence ?? null,
    };
  }

  const baselineNote = staleBaseline
    ? ` The recorded baseline ${attemptBaseline || "none"} is behind the verified head${recorded && recorded !== attemptBaseline ? ` (recorded head ${recorded})` : ""}, so the attempt is re-anchored to the verified head.`
    : "";
  const addedNote =
    additionalFindings.length > 0
      ? ` ${additionalFindings.length} live review finding(s) the recorded evidence did not carry are added to the hand-out.`
      : "";
  return {
    outcome: "issue",
    reason: `The successor attempt is issued on the verified head ${liveHead}.${baselineNote}${addedNote}`,
    findings,
    additionalFindings,
    verifiedHeadSha: liveHead,
    staleBaseline,
    evidenceSequence: input.evidenceSequence ?? null,
  };
}

/** Project one forge review onto the reconciliation's live-review shape. */
function toSuccessorLiveReview(review: PullRequestReview): SuccessorLiveReview {
  return {
    id: review.id === null || review.id === undefined ? "" : String(review.id),
    actorLogin: review.user ?? null,
    state: review.state ?? null,
    commitId: review.commitId ?? null,
    submittedAt: review.submittedAt ?? null,
    body: review.body ?? null,
  };
}

/**
 * The IO adapter: read the live head, the live reviews, and the durable
 * review-evidence ledger rows, then decide. Every forge read goes through the
 * repo's configured forge capability (`github-prs`); a read that fails is an
 * unreadable fact and defers the attempt.
 *
 * A client without the durable ledger surface cannot prove that the row's
 * recorded review evidence exists, so the decision can never dispose of such a
 * row — it issues.
 */
export async function reconcileSuccessorEvidence(
  client: PrFixQueueClient,
  item: SuccessorReconciliationItem,
): Promise<SuccessorReconciliationDecision> {
  let liveHeadSha: string | null = null;
  try {
    liveHeadSha = await fetchPullRequestHeadSha(item.repo, item.pr);
  } catch (error) {
    console.warn(
      `[pr-fix-queue] successor head read failed for ${item.repo}#${item.pr}:`,
      error instanceof Error ? error.message : error,
    );
    liveHeadSha = null;
  }

  let liveReviews: SuccessorLiveReview[] | null = null;
  try {
    const reviews = await fetchPullRequestReviews(item.repo, item.pr);
    liveReviews = reviews === null ? null : reviews.map(toSuccessorLiveReview);
  } catch (error) {
    console.warn(
      `[pr-fix-queue] successor review read failed for ${item.repo}#${item.pr}:`,
      error instanceof Error ? error.message : error,
    );
    liveReviews = null;
  }

  // #1922 review: recheck the head AFTER the review fetch. A push that lands
  // during the review read leaves the first head stale; issuance on it would
  // anchor the baseline to a pre-push commit and the FIXED guard would accept
  // a push that never happened. An unreadable recheck also defers — an
  // unverifiable head is never a resolution.
  if (liveHeadSha !== null && liveReviews !== null) {
    let recheckedHeadSha: string | null = null;
    try {
      recheckedHeadSha = await fetchPullRequestHeadSha(item.repo, item.pr);
    } catch (error) {
      console.warn(
        `[pr-fix-queue] successor head recheck failed for ${item.repo}#${item.pr}:`,
        error instanceof Error ? error.message : error,
      );
    }
    if (recheckedHeadSha !== liveHeadSha) {
      return {
        outcome: "defer",
        reason: recheckedHeadSha === null
          ? `The PR head could not be re-verified after the review read; the successor attempt defers until the live head is stable (#1922).`
          : `The PR head moved during the review read (${liveHeadSha} -> ${recheckedHeadSha}); the successor attempt defers until the live head is stable (#1922).`,
        findings: dedupeFindings(item.feedback ?? []),
        additionalFindings: [],
        verifiedHeadSha: null,
        staleBaseline: true,
        evidenceSequence: null,
      };
    }
  }

  const recordedReviews = await readReviewEvidenceRows(client, item.id);

  return decideSuccessorReconciliation({
    recordedHeadSha: item.headSha ?? null,
    attemptHeadSha: item.attemptHeadSha ?? null,
    recordedFeedback: item.feedback ?? [],
    recordedFeedbackEvidence: item.feedbackEvidenceKeys ?? [],
    recordedReviews,
    reviewDriven: normalizePrFixType(item.attemptType ?? item.fixType) === "REVIEW_FEEDBACK",
    liveHeadSha,
    liveReviews,
    evidenceSequence: item.evidenceSequence ?? null,
  });
}
