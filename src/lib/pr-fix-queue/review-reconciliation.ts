/**
 * Review-evidence reconciliation (#1817): the pure decision that tells the
 * PR-fix queue whether a PR's outstanding REVIEWER findings are verifiably
 * done, so a conflicted PR whose review work is finished can be routed onto
 * the mechanical REBASE lane instead of being pinned to a review hand-out
 * that will never be satisfied.
 *
 * AUTHORITATIVE FORGE STATE ONLY. Every verdict is derived from what the
 * forge reports and from what the durable evidence ledger (#1249) recorded —
 * never from prose, a heuristic, or an inference about what a reviewer
 * "probably" meant. An unreadable fact leaves the finding STANDING: a
 * missing read is never a resolution.
 *
 * The three rules that carry the weight:
 * - the ledger's stored `actionable` flag is the baseline: a review that left
 *   `changes_requested`, or an inline thread that was explicitly resolved or
 *   outdated, demands no work;
 * - a reviewer's OWN later review, written against the CURRENT head and
 *   carrying an affirmative disposition (APPROVED or CHANGES_REQUESTED),
 *   withdraws their earlier request — the newest-per-reviewer convention
 *   GitHub's own branch protection applies (`deriveReviewDecision` /
 *   `deriveBlockingReview`). A PENDING draft, a COMMENTED-only review, and a
 *   dismissed re-review are not dispositions and never withdraw a request.
 * - a head move alone withdraws nothing. A CHANGES_REQUESTED review bound to
 *   an older head still stands until that same reviewer says otherwise.
 *
 * Pure by construction (no Prisma, no network): the durable ledger rows and
 * the live forge read live in the enqueue that calls this.
 */

/** What the reconciliation concluded about a PR's outstanding findings. */
export type ReviewEvidenceVerdict = "cleared" | "actionable" | "unknown";

/** One durable ledger row, projected to what the reconciliation reads. */
export interface ReviewEvidenceLedgerIdentity {
  identity: string;
  /** The ledger's kind: "review" | "review_comment" (others are ignored). */
  kind: string;
  /** The ledger's stored actionability for the CURRENT version. */
  actionable: boolean;
  /** The ledger's canonical version string (#1922 review): encodes the
   * state-bearing fields, e.g. `state=CHANGES_REQUESTED|commit=...` for a
   * review. Used to distinguish a feedback-producing review (CHANGES_REQUESTED)
   * from a record-only observation (APPROVED/DISMISSED/COMMENTED/PENDING) that
   * writes a ledger row but no feedback body. */
  version?: string;
}

/** One live review, projected to what the reconciliation reads. */
export interface ReviewEvidenceLiveReview {
  /** The forge's review id, as the ledger identity's trailing segment. */
  id: string;
  /** The reviewer's login — a supersession only counts from the SAME actor. */
  actorLogin: string | null;
  state: string | null;
  commitId: string | null;
  submittedAt: string | null;
}

export interface ReviewEvidenceReconciliation {
  verdict: ReviewEvidenceVerdict;
  /** Identities that still demand work. */
  standing: string[];
  /** Identities authoritatively resolved or superseded. */
  cleared: string[];
  /** Bounded human-readable explanation of the verdict. */
  reason: string;
}

/** The ledger kinds that carry reviewer findings. */
export const REVIEW_EVIDENCE_KINDS = new Set(["review", "review_comment"]);

/**
 * The review states that carry an AFFIRMATIVE disposition (#1817 review):
 * the repo's own `deriveReviewDecision` convention gives weight to APPROVED
 * and CHANGES_REQUESTED only. A PENDING (draft) or COMMENTED-only review is
 * not a disposition — it never withdraws an outstanding request — and neither
 * does a DISMISSED one. Only these states supersede an earlier finding.
 */
const AUTHORITATIVE_REVIEW_STATES = new Set(["APPROVED", "CHANGES_REQUESTED"]);

function normKind(value: string | null | undefined): string {
  return (value ?? "").trim().toLowerCase();
}

/** Whether a ledger kind carries reviewer findings (the review kinds only). */
export function isReviewEvidenceKind(kind: string | null | undefined): boolean {
  return REVIEW_EVIDENCE_KINDS.has(normKind(kind));
}

function normState(value: string | null | undefined): string {
  return (value ?? "").trim().toUpperCase();
}

/**
 * A review's submission time as a sortable epoch. An unparseable timestamp
 * sorts as "oldest" rather than poisoning the ordering with NaN — the same
 * convention `deriveBlockingReview` uses.
 */
function parseSubmittedAt(value: string | null | undefined): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * The forge object id an evidence identity names: its trailing segment
 * (`review:<repo>#<pr>:<reviewId>` → `<reviewId>`). Empty when the identity
 * carries no id at all. Exported (#1871) for the review-owned wait proof,
 * and (#1922) so the successor reconciliation reads a recorded review's
 * id from the SAME identity shape instead of mirroring the parsing rule.
 */
export function identityObjectId(identity: string): string {
  const separator = identity.lastIndexOf(":");
  if (separator < 0) return "";
  return identity.slice(separator + 1).trim();
}

/** Compare two forge object ids: numerically when both are ids, else by text. */
function compareIds(left: string, right: string): number {
  if (/^\d+$/.test(left) && /^\d+$/.test(right)) {
    const a = BigInt(left);
    const b = BigInt(right);
    return a === b ? 0 : a < b ? -1 : 1;
  }
  return left === right ? 0 : left < right ? -1 : 1;
}

/**
 * The stable ordering for the reported identity lists: ascending by identity,
 * so repeated evaluations of the same evidence produce identical output.
 */
export function sortReviewEvidenceIdentities(identities: readonly string[]): string[] {
  return [...identities].sort((left, right) => (left === right ? 0 : left < right ? -1 : 1));
}

/**
 * Whether `candidate` is strictly newer than `reference` (submittedAt, then id).
 * Exported (#1901) so the approved-advisory approval derivation orders the
 * latest-per-reviewer reviews by the same convention.
 */
export function isNewerReview(
  candidate: ReviewEvidenceLiveReview,
  reference: ReviewEvidenceLiveReview,
): boolean {
  const candidateAt = parseSubmittedAt(candidate.submittedAt);
  const referenceAt = parseSubmittedAt(reference.submittedAt);
  if (candidateAt !== referenceAt) return candidateAt > referenceAt;
  return compareIds(candidate.id, reference.id) > 0;
}

/**
 * Whether the reviewer's own later review withdraws an earlier request: a
 * NEWER review by the SAME actor, written against the CURRENT head, carrying
 * an AFFIRMATIVE disposition (APPROVED or CHANGES_REQUESTED).
 *
 * Only that shape clears the earlier finding. Another reviewer's approval, a
 * PENDING draft, a COMMENTED-only review, a dismissed re-review, and a head
 * move all leave the standing request alone — Dispatch must not drop a
 * reviewer's outstanding finding on an inference, nor clear it on a state
 * that is not an affirmative disposition (#1817 review).
 *
 * Exported (#1871) for the review-owned wait proof, and (#1922) so the
 * successor reconciliation asks the same question about a live review the
 * row's recorded evidence never carried.
 */
export function supersededByOwnersLaterReview(
  live: ReviewEvidenceLiveReview,
  liveReviews: readonly ReviewEvidenceLiveReview[],
  headSha: string | null,
): boolean {
  const head = typeof headSha === "string" ? headSha.trim() : "";
  if (!head) return false;
  return liveReviews.some((candidate) => {
    if (candidate.id === live.id) return false;
    if (!candidate.actorLogin || candidate.actorLogin !== live.actorLogin) return false;
    if (!AUTHORITATIVE_REVIEW_STATES.has(normState(candidate.state))) return false;
    if ((candidate.commitId ?? "").trim() !== head) return false;
    return isNewerReview(candidate, live);
  });
}

/**
 * Reconcile a row's recorded review evidence against the forge's live
 * reviews.
 *
 * Per identity:
 * - a ledger row whose CURRENT version is not actionable is CLEARED (the
 *   review left `changes_requested`, or the inline thread was explicitly
 *   resolved / outdated);
 * - an actionable inline thread (`review_comment`) STANDS: an unknown thread
 *   state stays actionable, so it defers safely;
 * - an actionable review (`review`) STANDS unless the reviewer's own newer
 *   review at the current head withdraws it.
 *
 * The verdict is `actionable` while anything stands, `unknown` when an
 * identity could not be evaluated at all, and `cleared` only when every
 * recorded identity is authoritatively resolved or superseded.
 */
export function reconcileReviewEvidence(input: {
  headSha: string | null;
  ledger: readonly ReviewEvidenceLedgerIdentity[];
  /** The PR's live reviews; null/undefined means "not read". */
  liveReviews?: readonly ReviewEvidenceLiveReview[] | null;
}): ReviewEvidenceReconciliation {
  const reviewIdentities = input.ledger.filter((row) => isReviewEvidenceKind(row.kind));
  if (reviewIdentities.length === 0) {
    return {
      verdict: "unknown",
      standing: [],
      cleared: [],
      reason: "No review evidence is recorded for this item.",
    };
  }

  const liveReviews = input.liveReviews ?? null;
  const standing: string[] = [];
  const cleared: string[] = [];
  const unevaluated: string[] = [];

  for (const row of reviewIdentities) {
    if (!row.actionable) {
      cleared.push(row.identity);
      continue;
    }
    if (normKind(row.kind) === "review_comment") {
      standing.push(row.identity);
      continue;
    }
    const objectId = identityObjectId(row.identity);
    if (!objectId) {
      // Without the forge object id the identity cannot be matched to a live
      // review at all: it is neither confirmed cleared nor confirmed
      // standing, so the verdict degrades to `unknown`.
      unevaluated.push(row.identity);
      continue;
    }
    if (!liveReviews) {
      // A failed or absent live read NEVER clears: the finding stands.
      standing.push(row.identity);
      continue;
    }
    const live = liveReviews.find((review) => review.id === objectId);
    if (!live || !live.actorLogin) {
      standing.push(row.identity);
      continue;
    }
    if (supersededByOwnersLaterReview(live, liveReviews, input.headSha)) {
      cleared.push(row.identity);
      continue;
    }
    standing.push(row.identity);
  }

  const sortedStanding = sortReviewEvidenceIdentities(standing);
  const sortedCleared = sortReviewEvidenceIdentities(cleared);
  const unevaluatedNote =
    unevaluated.length > 0 ? ` ${unevaluated.length} could not be evaluated.` : "";

  if (sortedStanding.length > 0) {
    return {
      verdict: "actionable",
      standing: sortedStanding,
      cleared: sortedCleared,
      reason: `${sortedStanding.length} of ${reviewIdentities.length} recorded review identities still demand work.${unevaluatedNote}`,
    };
  }
  if (unevaluated.length > 0) {
    return {
      verdict: "unknown",
      standing: [],
      cleared: sortedCleared,
      reason: `${unevaluated.length} of ${reviewIdentities.length} recorded review identities could not be evaluated.`,
    };
  }
  return {
    verdict: "cleared",
    standing: [],
    cleared: sortedCleared,
    reason: `All ${sortedCleared.length} recorded review identities are resolved or superseded.`,
  };
}
