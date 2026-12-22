import { Prisma } from "@prisma/client";
import { normalizePrFixLane, normalizePrFixOutcome, normalizePrFixType, PrFixDecisionContext, PrFixLane, PrFixOutcome, PrFixStatus } from "@/types";
import { type PrFixUnblockOutcome, surfacePrFixBlocked, surfacePrFixParked, surfacePrFixUnblocked } from "../pr-fix-surfacing";
import { bodylessChangeRequestFeedback, isPrFixEvidenceKind, normalizeEvidenceContentSignature, type PrFixEvidenceKind } from "../pr-fix-evidence";
import { fetchPullRequestReviews, fetchPullRequestReviewWaitState, type PullRequestReviewWaitState } from "../github-prs";
import { parseStoredExternalWait } from "../pr-fix-external-wait";
import { classifyParkedBudget, evaluateRecovery, recoveryCooldownMs, type RecoveryDecision } from "../pr-fix-recovery";
import { ingestionClaimantPatch, resolveIngestionClaimant, claimantMayBeHumanOwned, prFixOwnershipEvidence } from "../pr-fix-ownership";
import { prFixWorkerAgentIdentitySet } from "./handout-ownership";
import { type PrFixQueueClient } from "./client";
import { appendFeedbackEvidenceKey, appendFeedbackWithPublisher, maxPrFixReclaims, normalizeFeedbackEvidenceKeys, normalizeFeedbackPublishers, normalizeQueueRepo, uniqueAppend } from "./shared";
import { rebaseExecutorClaimantExclusion } from "./lane-admission";
import { rebaseEpisodeIdentity } from "./rebase-transfer";
import { type CreateLinkedPrFixInput, type EnqueuePrFixInput } from "./inputs";
import { linkedIssueEscalationClassified, linkedIssueEscalationClassifiedLocked, type LinkedIssueEscalationClassification } from "./escalation-lane";
import {
  appendPostDispatchEvidenceEntry,
  buildPrFixBlockedContext,
  carriesLedgerFields,
  coveredReviewCandidateHead,
  describeReviewWaitRederivation,
  describeReviewWaitRetirement,
  encodePostDispatchEvidenceKey,
  readEvidenceLedgerView,
  readRecordedReviewEvidenceRows,
  readReviewEvidenceRows,
  recordEvidenceTransition,
  reviewWaitRederivationHead,
  type EvidenceLedgerView,
  type EvidenceObservation,
  type RecordedReviewEvidenceRow,
} from "./evidence";
import { attemptHeadAdvanced, maxPrFixStagnation } from "./external-wait";
import { freshAttemptGeneration, parseAgentHandoutToken } from "./handout";
import { reconcileReviewEvidence, type ReviewEvidenceLiveReview, type ReviewEvidenceReconciliation } from "./review-reconciliation";

/**
 * A GitHub Actions run/job URL: what the pre-#1098 ingestion stored as an
 * item URL for CI failures. Never valid item identity (#1118).
 */
const ACTIONS_RUN_URL = /^https:\/\/github\.com\/[^/]+\/[^/]+\/actions\/runs\//;

function isActionsRunUrl(url: string | null | undefined): boolean {
  return typeof url === "string" && ACTIONS_RUN_URL.test(url);
}

/** The item URL an enqueue may write: never a CI job URL (#1098, #1118). */
function itemUrlFromInput(input: EnqueuePrFixInput): string | undefined {
  return input.url && !isActionsRunUrl(input.url) ? input.url : undefined;
}

// `url` is not part of this patch (#1098): the item URL is identity (the PR
// URL) — set at first enqueue, backfilled only while empty. A CI-failure
// re-enqueue's job URL must not flip it; job links belong in feedback/
// evidence (pr-followup-ingestion), not the item URL.
function metadataPatch(input: EnqueuePrFixInput): Record<string, string | number> {
  const patch: Record<string, string | number> = {};
  for (const [key, value] of Object.entries({
    issue: input.issue ?? undefined,
    branch: input.branch ?? undefined,
    title: input.title ?? undefined,
    headSha: input.headSha ?? undefined,
    author: input.author ?? undefined,
  })) {
    if (value !== undefined && value !== null && value !== "") patch[key] = value as string | number;
  }
  return patch;
}

/**
 * #1713: the escalation-demotion audit note rides the SAME transaction as the
 * item write that created (or re-observed) the row, so an item the first
 * settled follow-up created can never commit without its queue-side audit.
 * Refused on a non-default-lane row: after a concurrent re-classification the
 * note's claim would be false.
 */
async function recordDemotionAuditNote(
  tx: PrFixQueueClient,
  item: { id: string; lane: string; status: string },
  note: string | null | undefined,
) {
  if (!note || item.lane !== "NORMAL") return;
  await tx.prFixHistory.create({
    data: { itemId: item.id, action: "mark", status: item.status, lane: "NORMAL", note },
  });
}

/**
 * The PR's live reviews, read ONCE per REBASE observation (#1817). A failed
 * or truncated read returns null: the reconciliation then keeps every finding
 * standing, so an unreadable forge can never clear review evidence.
 */
async function readLiveReviews(repo: string, pr: number): Promise<ReviewEvidenceLiveReview[] | null> {
  try {
    const reviews = await fetchPullRequestReviews(repo, pr);
    if (!reviews) return null;
    return reviews.map((review) => ({
      id: review.id == null ? "" : String(review.id),
      actorLogin: review.user,
      state: review.state,
      commitId: review.commitId,
      submittedAt: review.submittedAt,
    }));
  } catch (error) {
    console.warn(
      `[pr-fix-queue] live reviews unavailable for ${repo}#${pr}: ${error instanceof Error ? error.message : error}`,
    );
    return null;
  }
}

/**
 * The row's review-evidence state, read INSIDE the transaction so the routing
 * decision commits against the rows it read (#1817).
 *
 * Two facts come out of ONE ledger read: the reconciliation verdict (the
 * review findings reconciled against the forge — a ROUTING input only: it
 * never touches status, generation, outcome, claimant, or the ledger rows)
 * and whether the ledger still holds at least one ACTIONABLE review identity
 * (the prerequisite-state premise).
 */
async function readReviewEvidenceState(
  tx: PrFixQueueClient,
  itemId: string,
  inputHeadSha: string | null | undefined,
  liveReviews: readonly ReviewEvidenceLiveReview[] | null,
  reconcile: boolean,
): Promise<{ reconciliation: ReviewEvidenceReconciliation | null; actionableReviewEvidence: boolean }> {
  if (!tx.prFixEvidence) return { reconciliation: null, actionableReviewEvidence: false };
  const ledger = await readReviewEvidenceRows(tx, itemId);
  return {
    // Only a REBASE observation reconciles: the verdict exists to route a
    // CONFLICTING observation, and the reconciliation is the only decision
    // that needs the forge's live reviews.
    reconciliation: reconcile
      ? reconcileReviewEvidence({
          // #1817 review: the OBSERVED current head is what a reviewer's
          // later review must name — the attempt baseline (`attemptHeadSha`)
          // is an immutable older head a newer review would never match. An
          // unobserved head defers: `null` authorizes no supersession, so
          // every finding stays standing (a head move alone never withdraws
          // a request).
          headSha: inputHeadSha ?? null,
          ledger,
          liveReviews,
        })
      : null,
    actionableReviewEvidence: ledger.some((row) => row.actionable),
  };
}

export async function enqueuePrFixItem(client: PrFixQueueClient, rawInput: EnqueuePrFixInput) {
  // Fold the repo before any read or write: `(repo, pr)` is the ownership key
  // and must not depend on the caller's casing (#1145).
  const input: EnqueuePrFixInput = { ...rawInput, repo: normalizeQueueRepo(rawInput.repo) };
  const lane = normalizePrFixLane(input.lane);
  const type = normalizePrFixType(input.type);
  // #1503: the linked issue's authoritative escalation classification is read
  // BEFORE the transaction as the OPTIMISTIC lane. The authoritative value for
  // a linked non-REBASE item that this enqueue would RAISE to ESCALATED is
  // re-read UNDER the Issue `FOR SHARE` lock inside the transaction below
  // (#1713 review): that lock is what serializes this materialization against
  // the #1713 demotion, which locks the same Issue row `FOR UPDATE` before
  // enumerating and transferring the linked rows. Without it, an enqueue for a
  // previously unseen sibling PR could read ESCALATED, then materialize its
  // ESCALATED row AFTER a concurrent demotion had already enumerated the
  // existing rows (this one absent) and committed the issue back to default —
  // the exact stranded-sibling state #1713 closes.
  // #1503 review, tri-state: "UNKNOWN" (unavailable lookup) conservatively
  // KEEPS the supplied lane — enqueue is an ingestion-side convenience, and
  // the stored-ESCALATED arm in buildUpdate still protects already-raised
  // rows — while "ESCALATED" raises a NORMAL lane and "NOT_ESCALATED" leaves
  // it exactly as supplied.
  // REBASE is the declared mechanical exception (#1327): its exclusivity is
  // the DISPATCH_REBASE_AGENTS local-only pool, and raising a merge-conflict
  // row's lane would strand it with no eligible worker.
  let escalation: LinkedIssueEscalationClassification | false =
    type !== "REBASE" && (await linkedIssueEscalationClassified(client, input.repo, input.issue));
  // #1569: ORIGINAL CLAIMANT resolution runs once per enqueue, alongside the
  // lane classification: linked issue → live Lease / single `agent/*` label /
  // single `owner/*` label; no linked issue → PR author login. The value is
  // WRITTEN AT CREATION and only ever BACKFILLED on an update while the
  // row's claimant is still NULL — a recorded claimant (any provenance,
  // "operator" included) is never transferred, refreshed, or cleared by
  // re-ingestion, so a later owner change or lane flip cannot move existing
  // PR ownership.
  // #1615: on a non-REBASE item the rebase-executor pool (DISPATCH_REBASE_AGENTS)
  // is not claimant evidence — the rebase executor is not a fix-work owner —
  // so its name (agent label or a live lease) falls through to the next
  // source instead of propagating a claimant no fix connector can own.
  const claimantResolution = await resolveIngestionClaimant(
    client,
    input.repo,
    input.issue,
    input.author,
    undefined,
    rebaseExecutorClaimantExclusion(type),
    // #1844: the durable work-record fallback correlates to THIS PR, so the
    // row's own identity is the correlation anchor.
    { repo: input.repo, number: input.pr },
  );
  const claimantPatch = ingestionClaimantPatch(claimantResolution);

  // #1817: the review-evidence reconciliation needs the PR's live reviews, and
  // ONLY a REBASE observation on an EXISTING row can change a row's routing —
  // a brand-new conflict has no review evidence to reconcile. So the read is
  // skipped for every other observation AND for a new row (one unique-index
  // existence probe first; the hot path pays no forge call). It runs BEFORE
  // the transaction: no network call may run inside the pinned-write loop
  // (#1124), and a failed read fails open to null (an unreadable forge never
  // clears a finding). A row created between probe and transaction reads the
  // same null fail-open: #1689 precedence keeps, the next sweep re-decides.
  const rowMayExist =
    type === "REBASE" &&
    (await client.prFixQueueItem.findUnique({
      where: { repo_pr: { repo: input.repo, pr: input.pr } },
      select: { id: true },
    })) !== null;
  const liveReviews = rowMayExist ? await readLiveReviews(input.repo, input.pr) : null;

  // #1871: the review-wait RE-DERIVATION read. The settlement can record the
  // wait only when the authoritative approval ALREADY stands at settle time;
  // when the approval follows the report (the ordinary ordering), the row
  // settles FIXED without a record and every sweep would otherwise re-dispatch
  // the addressed feedback through the #940 net — charging stagnation until
  // the budget parks it, the #1866 failure class. When this observation
  // re-observes review evidence on a FIXED row with no wait recorded at the
  // observed head, read the authoritative state OUTSIDE the transaction
  // (bounded, never throws, fails closed to null): the in-transaction decision
  // re-earns the wait on the same guarded write when the proof now positively
  // holds, and keeps the #940 reopen exactly as before on every unproven fact.
  // The probe ALSO covers a QUEUED review-feedback row: a replay that lands
  // BEFORE the approval reopens the row (#940), and when the approval
  // subsequently arrives the reopened QUEUED attempt would otherwise still be
  // handed out — the in-transaction decision RETIRES it (settle FIXED + record
  // the wait) on the same guarded write when the acceptance proof now holds.
  // Scoped to REVIEW_FEEDBACK rows so CI and mechanical recovery stay
  // independent of reviewer approval. The probe keeps the hot path free of the
  // forge call — a non-review or keyless observation, a non-actionable version
  // (the #940 net's own exclusions: none can trigger the re-derivation), a
  // headless input, a non-review-work row, or a wait already recorded at the
  // observed head pays nothing.
  const reobservedHead =
    typeof input.headSha === "string" && input.headSha.trim() ? input.headSha : null;
  let reviewWaitRederivationState: PullRequestReviewWaitState | null = null;
  if (
    reobservedHead !== null &&
    !!input.evidenceKey &&
    input.evidenceActionable !== false &&
    (input.evidenceKind === "review" ||
      input.evidenceKind === "review_comment" ||
      input.evidenceKind === "comment")
  ) {
    const waitProbe = await client.prFixQueueItem.findUnique({
      where: { repo_pr: { repo: input.repo, pr: input.pr } },
      select: { status: true, reviewWaitHeadSha: true, type: true, completedReviewHeadSha: true },
    });
    if (
      waitProbe &&
      waitProbe.completedReviewHeadSha === reobservedHead &&
      (waitProbe.status === "FIXED" ||
        (waitProbe.status === "QUEUED" && waitProbe.type === "REVIEW_FEEDBACK")) &&
      waitProbe.reviewWaitHeadSha !== reobservedHead
    ) {
      reviewWaitRederivationState = await fetchPullRequestReviewWaitState(input.repo, input.pr);
    }
  }

  let previousStatus: PrFixStatus | undefined;
  const item = await client.$transaction(async (tx) => {
    // #1713 review: materialize the escalation lane only under the linked
    // Issue's `FOR SHARE` lock, so this enqueue serializes against the #1713
    // demotion (which takes the same Issue row `FOR UPDATE` before enumerating
    // and transferring the linked rows) — Issue-before-queue, the same order as
    // the demotion and the #1503 issuance fence, so none deadlocks against
    // another. When the demotion is already in flight it holds the `FOR UPDATE`
    // lock and this locked read blocks until it commits the issue back to
    // default, so the re-read lands `NOT_ESCALATED` and the row is materialized
    // on the default lane. When this enqueue holds the share lock first the
    // demotion cannot enumerate-and-commit until this transaction releases it,
    // so a row committed here on the escalation lane is seen by the demotion's
    // enumeration and transferred with the rest. Beyond that optimistic raise,
    // the lock also re-derives a lane a PARENT-DERIVED caller supplied directly:
    // the scan-failure recurrence reads `issue.currentLane` OUTSIDE this
    // transaction and hard-supplies `lane = "ESCALATED"` (marked
    // `parentDerivedLane`), so a concurrent demotion can commit between that read
    // and here and leave the supplied value stale. A deliberate (unmarked)
    // ESCALATED — an operator enqueue, say — carries no parent derivation to
    // re-verify and is never lowered. The lock is still skipped for a client
    // without the locking surface (it keeps the supplied lane; the next
    // observation re-derives it).
    const parentDerivedLane =
      input.parentDerivedLane === true &&
      type !== "REBASE" &&
      input.issue !== null &&
      input.issue !== undefined;
    let lockedVerdict: LinkedIssueEscalationClassification | null = null;
    if (
      type !== "REBASE" &&
      (escalation === "ESCALATED" || (parentDerivedLane && lane === "ESCALATED")) &&
      typeof tx.issue.findFirstLocked === "function"
    ) {
      lockedVerdict = await linkedIssueEscalationClassifiedLocked(tx, input.repo, input.issue);
      // A definitive locked read is authoritative over the optimistic value;
      // `UNKNOWN` (an errored/absent-row read) keeps it — an absent row proves
      // no demotion ran, and an errored read aborts this transaction anyway.
      if (lockedVerdict !== "UNKNOWN") escalation = lockedVerdict;
    }
    // A NORMAL classification may be raised to the exclusive escalation lane by
    // the linked issue. A parent-derived supplied ESCALATED is lowered to the
    // default lane ONLY on a definitive locked NOT_ESCALATED read — the race the
    // lock above closes: the caller read ESCALATED, then a demotion committed the
    // issue back to default before this transaction locked it. An UNKNOWN locked
    // read never lowers (conservative keep, matching the optimistic-UNKNOWN
    // rule); an UNMARKED deliberate ESCALATED is never lowered; a NEEDS_HUMAN
    // human hold is never touched (BLOCKED stops dispatch anyway).
    const authoritativeLane: PrFixLane =
      escalation === "ESCALATED" && lane === "NORMAL"
        ? "ESCALATED"
        : parentDerivedLane && lockedVerdict === "NOT_ESCALATED" && lane === "ESCALATED"
          ? "NORMAL"
          : lane;
    const nextStatus: PrFixStatus = authoritativeLane === "NEEDS_HUMAN" ? "BLOCKED" : "QUEUED";
    const existing = await tx.prFixQueueItem.findUnique({ where: { repo_pr: { repo: input.repo, pr: input.pr } } });
    // Deliberately the FIRST-read status: the #1134 pinned loop may re-decide
    // from fresher snapshots, and the post-transaction BLOCKED-surfacing
    // comparison keeps its pre-#1134 meaning.
    previousStatus = existing?.status;
    // #1569: backfill the ORIGINAL CLAIMANT on an EXISTING row as its own
    // write, pinned on `claimant IS NULL` — never folded into the decision
    // payload. The pin is what makes this safe against the recovery paths:
    // an operator stamp (`POST /api/pr-fix-queue/claimant`) or an
    // issuance-side backfill committing in this read→write gap wins, and a
    // re-ingestion can then neither transfer NOR clear a recorded claimant
    // (a failure-state resolution would otherwise write `claimant: null`
    // over it). Only a RESOLVED value is ever written here: an unresolved
    // observation leaves the row's source NULL ("legacy") instead of
    // churning the row or recording a transient read failure as provenance.
    if (existing && existing.claimant == null && claimantResolution.state === "resolved") {
      await tx.prFixQueueItem.updateMany({
        where: { id: existing.id, claimant: null },
        data: { claimant: claimantResolution.claimant, claimantSource: claimantResolution.source },
      });
    }
    // One wall-clock instant per enqueue decision (#1253): every
    // disposition stamp (`disposedAt`) and reactivation stamp
    // (`recoveryAppliedAt`) this decision writes uses the same `now`, so the
    // pinned-loop re-derivations stay internally consistent instead of
    // drifting per loop iteration.
    const now = new Date();
    if (existing) {
      // buildUpdate: the per-snapshot decision + write payload. Everything the
      // write and the history row depend on is derived from ONE row snapshot,
      // so the #1134 pinned-write loop below can re-derive it from a fresh
      // read instead of replaying a stale decision.
      const buildUpdate = (
        snapshot: any,
        ledgerView: EvidenceLedgerView,
        reviewReconciliation: ReviewEvidenceReconciliation | null,
        actionableReviewEvidence: boolean,
        reviewWaitRows: RecordedReviewEvidenceRow[] | null,
      ) => {
        // Evidence this item has already recorded must not move it back to
        // QUEUED. The sync re-reads every open PR each sweep, so an event that
        // never goes away — an undismissed CHANGES_REQUESTED review, a comment
        // — otherwise resurrects the item after every resolution and dispatches
        // a coder again 15 minutes later. Observed on misospace/pinchflat#25.
        //
        // The enqueue is still recorded in history: knowing the sync re-observed
        // the evidence is useful, and it is the status flip that causes the
        // churn. New evidence flows through normally.
        //
        // One exception (#940): a `FIXED` item whose PR head has not moved
        // since its attempt's baseline must be reopened, because the FIXED
        // tombstone is untrusted — a workload reported success without pushing
        // a fix. This is the safety net for the case where markPrFixItem's
        // head-SHA guard ran with missing data or before this re-detection
        // loop kicked in.
        //
        // #1871: "not moved" is measured against the attempt's IMMUTABLE
        // baseline (`attemptHeadSha`, legacy `headSha` fallback) — the same
        // baseline the settlement-side head-moved guard uses — never against
        // the mutable last-observed `headSha`. A head move alone NEVER makes
        // the tombstone trusted: an unrelated push, or a settlement without an
        // authoritative approving review, must not permanently suppress
        // recovery of known actionable evidence at the newer head. The FIXED
        // row stays trusted ONLY while the settlement-recorded review-owned
        // wait (`reviewWaitHeadSha`, written when the wait proof positively
        // holds) names the observed head — and a reopened row re-earns the
        // wait on fresh proof. The wait retires REVIEW evidence only: check
        // and other non-review evidence keeps the pre-#1871 #940 scope (the
        // row's last observed head equals the observed head), never suppressed
        // by a wait, so CI recovery stays independent of reviewer approval.
        //
        // #1249: when the enqueue carries durable evidence fields, KNOWN means
        // the ledger holds this identity at an UNCHANGED version — not mere
        // membership in the bounded 40-entry cache. A replay of recorded
        // evidence stays inert after eviction (the design's control 8), a new
        // VERSION of a known identity is new evidence (review state change),
        // a new identity repeating an already-recorded signature is recorded
        // but not actionable on its own (control 3/7), and a non-actionable
        // version (dismissed review, cleared condition) is recorded and kept
        // sticky (control 4). Without ledger fields the pre-#1249
        // identity-only cache semantics stand.
        const evidenceKind: PrFixEvidenceKind | null = isPrFixEvidenceKind(input.evidenceKind)
          ? input.evidenceKind
          : null;
        // Condition kinds are persistent states, not one-shot observations:
        // their baseline is the durable per-condition ledger row, and a
        // re-read of the SAME (state, head) must never reopen — even at FIXED
        // with an unchanged head, where the #940 net reopens one-shot evidence
        // (design control 19: a persistent old `dirty` re-discovered after
        // eviction, dispositioned by unrelated review R, stays closed).
        const isConditionKind = evidenceKind === "merge_state" || evidenceKind === "merge_conflict";
        const cacheKnown = !!input.evidenceKey && (snapshot.evidenceKeys ?? []).includes(input.evidenceKey);
        const identityKnown = !!input.evidenceKey && (!!ledgerView?.prior || cacheKnown);
        const versionUnchanged =
          !!input.evidenceKey &&
          (ledgerView?.prior
            ? ledgerView.prior.version === (input.evidenceVersion ?? "")
            : cacheKnown);
        // Repeated text: a NEW identity whose content signature was already
        // recorded under another identity at the same commit. An already-known
        // identity repeating itself is the duplicate-version case below, not
        // this one.
        const isRepeatedText = !!ledgerView?.repeatedSignature && !ledgerView?.prior;
        const isNonActionableVersion = input.evidenceActionable === false;
        const isKnownEvidence = versionUnchanged || isRepeatedText || isNonActionableVersion;
        // #1871: measured against the attempt's immutable baseline, never the
        // mutable last-observed head (see the #940 note above).
        const attemptBaseline = snapshot.attemptHeadSha ?? snapshot.headSha;
        const observedHead = typeof input.headSha === "string" ? input.headSha : null;
        const completedReview = {
          headSha: snapshot.completedReviewHeadSha ?? null,
          watermark: snapshot.completedReviewWatermark ?? null,
        };
        const headMovedPastBaseline =
          !!attemptBaseline && observedHead !== null && attemptBaseline !== observedHead;
        // #1871 review: the tombstone is trusted ONLY while the
        // settlement-recorded review-owned wait names the observed head —
        // head movement alone is never proof the findings were addressed.
        const waitRecordedAtObservedHead =
          completedReview.headSha === observedHead &&
          completedReview.watermark !== null &&
          !!ledgerView?.prior && versionUnchanged &&
          ledgerView.prior.sequence > 0 && ledgerView.prior.sequence <= completedReview.watermark &&
          typeof snapshot.reviewWaitHeadSha === "string" &&
          snapshot.reviewWaitHeadSha.length > 0 &&
          observedHead !== null &&
          snapshot.reviewWaitHeadSha === observedHead;
        // #1871 review: the wait retires REVIEW evidence only, and the #940
        // net keeps its pre-#1871 scope for everything else. Check and other
        // non-review evidence reopens a FIXED row only when the row's last
        // observed head equals the observed head, and a recorded wait never
        // suppresses that recovery — CI and non-review recovery stay
        // independent of reviewer approval instead of every FIXED item being
        // coupled to it.
        const isReviewEvidence =
          evidenceKind === "review" || evidenceKind === "review_comment" || evidenceKind === "comment";
        const rowHeadUnchanged =
          !!snapshot.headSha && observedHead !== null && snapshot.headSha === observedHead;
        // #1303: the #940 net reopens on re-observed ACTIONABLE evidence only.
        // A non-actionable version of a known identity (`evidenceActionable
        // === false`, e.g. a re-read review in an APPROVED/DISMISSED/COMMENTED
        // state) at a FIXED/unchanged head falls through to the sticky
        // `isKnownEvidence` branch (control 4) — the tombstone stays closed.
        const reopenFixStale =
          snapshot.status === "FIXED" &&
          observedHead !== null &&
          identityKnown &&
          !isConditionKind &&
          !isNonActionableVersion &&
          !(isReviewEvidence && waitRecordedAtObservedHead) &&
          (isReviewEvidence ? rowHeadUnchanged || headMovedPastBaseline : rowHeadUnchanged);

        // A dispatch stamp naming the CURRENT generation means a writer holds
        // the attempt right now: no routing arm retypes a row under a live
        // writer — the flip below, the collapse lift, and the #1871 review-wait
        // retirement all defer on it. (On a PARKED row the stamp can instead be
        // a settled attempt's residue — the #1953 routing fence distinguishes.)
        const dispatchedThisGeneration =
          snapshot.dispatchedGeneration != null && snapshot.dispatchedGeneration === snapshot.generation;

        // A covered replay must not reopen completed work while approval or CI is pending.
        const coveredCandidateHead =
          reopenFixStale &&
          isReviewEvidence &&
          versionUnchanged && ledgerView?.prior &&
          observedHead !== null &&
          reviewWaitRows !== null &&
          reviewWaitRederivationState?.approvalAtHead != null &&
          reviewWaitRederivationState.checkStatus !== "failing"
            ? coveredReviewCandidateHead(
                observedHead,
                reviewWaitRows,
                snapshot.postDispatchEvidenceKeys ?? [],
                reviewWaitRederivationState,
                completedReview,
              )
            : null;
        const reviewWaitRederivedHead =
          reviewWaitRederivationState?.approvalAtHead === true && reviewWaitRederivationState.checkStatus === "green"
            ? coveredCandidateHead
            : null;

        // #1871 review: the QUEUED-side counterpart. The #940 net above can
        // reopen a FIXED row BEFORE the approval arrives; the reopened row is
        // QUEUED and dispatchable, and a later approval has no path back to it
        // — the #940 net and the re-derivation above both key on FIXED, and
        // repeat known evidence on a QUEUED row is #25-sticky (the row stays
        // dispatchable and is handed out again: the addressed feedback re-
        // dispatches, the #1866 failure class). When this observation re-
        // observes a REPLAY on a QUEUED REVIEW_FEEDBACK row with no wait
        // recorded at the observed head, the same acceptance proof RETIRES the
        // row (settle FIXED + record the wait) on this same guarded write.
        // Scoped to REVIEW_FEEDBACK rows so CI and mechanical recovery stay
        // independent of reviewer approval. Every unproven fact keeps the #25
        // sticky decision exactly as before.
        //
        const reviewWaitRetiredHead =
          snapshot.status === "QUEUED" &&
          snapshot.type === "REVIEW_FEEDBACK" &&
          // #1871 review: retire only a positively undispatched generation — a
          // dispatch stamp naming the current generation means a live writer
          // holds the attempt, and retiring under it orphans the worker (the
          // hand-out bumps neither the generation nor the status, so the stamp
          // pin in the write is what fences the read→write race).
          !dispatchedThisGeneration &&
          ledgerView?.prior &&
          isReviewEvidence &&
          versionUnchanged &&
          observedHead !== null &&
          reviewWaitRows !== null
            ? reviewWaitRederivationHead(
                observedHead,
                reviewWaitRows,
                snapshot.postDispatchEvidenceKeys ?? [],
                reviewWaitRederivationState,
                completedReview,
              )
            : null;

        // #1575: a REBASE conflict episode is closed by the conflict CLEARING
        // (`clearResolvedConflictItems`), not by an attempt settling. A re-read
        // CONFLICTING observation of the same (identity, version) at a FIXED
        // tombstone therefore is not settled "known evidence": the earlier
        // attempt left the PR exactly as conflicted as it found it (the head
        // never moves — the BASE advanced), and the sticky arm kept the row
        // closed while the rebase lane starved. Reopen it as a fresh attempt.
        // The loop stays bounded by every existing guard: only FIXED reaches
        // here (terminal STALE/IGNORED are sticky above, PARKED/BLOCKED/
        // WAITING_EXTERNAL route through `evaluateRecovery`, and an unchanged
        // condition on an already-QUEUED row stays the same attempt); the head
        // has not advanced, so the #1543 stagnation budget below counts this
        // reopen and parks at the cap instead of churning; and the pinned
        // generation write rejects decisions computed from a row that moved
        // under us.
        const rebaseEpisodeOpen =
          type === "REBASE" &&
          snapshot.status === "FIXED" &&
          input.evidenceActionable === true;

        // #1675: a conflict episode that already TRANSFERRED onto the ordinary
        // fix lane must never be bounced back onto the mechanical REBASE lane
        // by a repeat observation of the SAME conflict — that is exactly the
        // resync/restart/re-read loop the transfer exists to end. The
        // comparison keys on the stable episode identity
        // (`rebaseEpisodeIdentity`, authoritative repo/PR/ref/head state):
        // the transferred record's id vs the id of the conflict this enqueue
        // observes. Same id → the observation is the SAME episode → the
        // `type` write below is suppressed (the row keeps the fix lane it was
        // transferred to) and a note records why. A new head derives a
        // DIFFERENT id (a new DIRTY episode, #1327), which releases the gate
        // and lets the rebase lane run again. The row's own authoritative
        // state folds in when the observation carries neither a head ref nor
        // a head sha: the stored `branch`, and the row's last authoritative
        // head observation (`attemptHeadSha`, legacy `headSha` fallback — the
        // same #1543 baseline derivation the transfer writer keyed on), so a
        // partially-observed resync still derives the SAME identity the
        // transfer stored (fail toward no-bounce, never toward a rebase
        // re-entry). An observation that does carry a moved head still
        // derives the DIFFERENT id and re-opens the mechanical lane.
        const transferredEpisodeId =
          snapshot.rebaseEpisodeTransferred === true && typeof snapshot.rebaseEpisodeId === "string"
            ? snapshot.rebaseEpisodeId
            : null;
        const observedRebaseEpisodeId =
          type === "REBASE"
            ? rebaseEpisodeIdentity(
                snapshot.repo ?? normalizeQueueRepo(input.repo),
                snapshot.pr ?? input.pr,
                input.branch ?? snapshot.branch ?? null,
                input.headSha ?? snapshot.attemptHeadSha ?? snapshot.headSha ?? null,
              )
            : null;
        const transferredEpisodeReobserved =
          type === "REBASE" &&
          transferredEpisodeId !== null &&
          transferredEpisodeId === observedRebaseEpisodeId;

        // STALE/IGNORED stay sticky inline (#1000): terminal states never
        // reactivate on evidence and are operator-only, so they are kept OUT
        // of the recovery module's decision path entirely. The three
        // dispositions below (BLOCKED human hold, PARKED operational hold,
        // WAITING_EXTERNAL) DO route through `evaluateRecovery` (#1253):
        // fresh actionable evidence may reactivate an operational hold
        // (rows 8/13) and must surface as a stale disposition on the holds
        // evidence must not override (rows 9/10/11/16).
        const isTerminalStatus =
          snapshot.status === "STALE" ||
          snapshot.status === "IGNORED";
        const isDispositionedStatus =
          snapshot.status === "BLOCKED" ||
          snapshot.status === "PARKED" ||
          snapshot.status === "WAITING_EXTERNAL";

        // #1689: review feedback supersedes the mechanical rebase lane. A
        // CONFLICTING observation of a PR whose row already holds a
        // NON-TERMINAL REVIEW_FEEDBACK item collapses into that row: the
        // type/reason/feedback writes are suppressed (no lane flip, no
        // mechanical instruction wall on a review hand-out) and the conflict
        // is recorded as a structured marker (state + observed head + stamp)
        // that hand-outs carry with a rebase-before-review-fixes instruction.
        // FIXED keeps its existing treatment (a re-conflict reopens on the
        // mechanical lane, #1575); a terminal row is sticky and inert.
        const isNonTerminalStatus =
          snapshot.status === "QUEUED" || isDispositionedStatus;
        // #1817: the collapse is lifted ONLY when the row's review evidence is
        // verifiably CLEARED and the row is dispatchable. A held row
        // (BLOCKED/PARKED/WAITING_EXTERNAL) keeps the collapse exactly as
        // before: no human hold, security hold, or external prerequisite is
        // auto-cleared or re-routed by a routing input, and its reason stays
        // visible. An `actionable` or `unknown` verdict keeps the #1689
        // precedence — genuinely outstanding review feedback still wins over
        // the mechanical lane. A row a writer holds at the current generation
        // is not retyped mid-attempt either (#1817 review): the lift waits
        // for the writer to settle.
        const reviewEvidenceCleared = reviewReconciliation?.verdict === "cleared";
        const reviewFeedbackCollapseLifted =
          reviewEvidenceCleared && snapshot.status === "QUEUED" && !dispatchedThisGeneration;
        const reviewFeedbackConflictCollapse =
          type === "REBASE" &&
          snapshot.type === "REVIEW_FEEDBACK" &&
          isNonTerminalStatus &&
          !reviewFeedbackCollapseLifted;

        // #1817: THE PREREQUISITE FLIP. A row that holds STANDING review
        // feedback AND a verified merge conflict is stranded on the review
        // lane: the conflict is what blocks the review work, so the
        // PREREQUISITE rebase must run on the dedicated mechanical lane (the
        // pool / capability / concurrency gates and the bounded model phase
        // live there) while the review findings stay durable and become
        // eligible again once the conflict clears.
        //
        // The flip needs an EXACT SETTLED PREREQUISITE, not generic
        // stagnation: the findings STILL STAND (the reconciliation says
        // `actionable` — an `unknown` verdict is no proof), the row already
        // burned a settled attempt without proven progress (#1543 stagnation;
        // 0 means no attempt has settled without progress yet), AND the row
        // is IDLE at the current generation — a dispatch stamp naming this
        // generation means a writer holds the attempt RIGHT NOW, and retyping
        // it mid-hand-out would swap the work under a live writer on a stale
        // stagnation count. A held row is never re-routed, and the flip is a
        // ROUTING input only: status, generation, outcome, lane, claimant,
        // attempt counters and the ledger rows stay untouched.
        const reviewPrerequisiteFlip =
          type === "REBASE" &&
          snapshot.type === "REVIEW_FEEDBACK" &&
          snapshot.status === "QUEUED" &&
          reviewReconciliation?.verdict === "actionable" &&
          (snapshot.stagnationCount ?? 0) >= 1 &&
          !dispatchedThisGeneration;

        // #1817: the row ALREADY carries the prerequisite state — a review row
        // routed through the rebase lane: REBASE-typed, a live CONFLICTING
        // marker, and durable review evidence that still stands. A repeat
        // CONFLICTING observation must keep the row there (it must not
        // overwrite the review work's reason/feedback with the conflict's),
        // and a later observation of any other kind must not flip the row
        // back onto the review lane: the sync re-reads every review (and every
        // failing check) on every sweep, so the row would oscillate every
        // sweep and the prerequisite would never run.
        const reviewPrerequisiteState =
          snapshot.type === "REBASE" &&
          snapshot.conflictState === "CONFLICTING" &&
          actionableReviewEvidence;
        // The flip-back suppression: an observation on a row in the
        // prerequisite state keeps the row on the mechanical lane. Only a
        // REBASE observation may re-decide the row's lane, and the CONFLICTING
        // one is handled by the arm below.
        const reviewPrerequisiteFlipBack = type !== "REBASE" && reviewPrerequisiteState;
        // A CONFLICTING observation on a row already in the prerequisite
        // state: the conflict's own reason/feedback are NOT appended (the
        // review work's stay), but the conflict marker is refreshed — the row
        // is still a conflicted PR.
        const reviewPrerequisiteConflictObservation = type === "REBASE" && reviewPrerequisiteState;

        // #1953: THE PARKED-PREREQUISITE ROUTING. A budget-exhausted PARKED review
        // row with standing findings is stranded: recovery row 9 holds it forever
        // (auto-reopen would only re-park — the cap guard re-parks any exhausted
        // transition) and the operator requeue is the only previous escape, which
        // re-opened review work on the same conflicting head. A verified CONFLICTING
        // observation routes the row onto the mechanical REBASE lane instead:
        // QUEUED + REBASE + the live marker, with both bounded budgets restarted —
        // the mechanical lane is the designed remedy for a conflict the review
        // lane provably cannot run. BLOCKED human holds (status gate) and
        // fail-closed parks (budget class gate) are never re-routed.
        //
        // #1953 review: the writer fence must distinguish a SETTLED parked attempt
        // from a LIVE writer. The settlements that park a spent attempt (the
        // #1865 review-lane refusal park included) clear the hand-out records but
        // leave the dispatch stamp naming the consumed generation, so on a PARKED
        // row the stamp alone is residue — deferring on it stranded exactly the
        // rows this routing exists to recover. A live writer leaves its hand-out
        // evidence behind (a hand-out token, a receipt, or an ack at the current
        // generation); a settled park leaves the stamp as its only trace. The
        // fence defers only on that hand-out evidence.
        const liveWriterHoldsParkedAttempt =
          dispatchedThisGeneration &&
          ((snapshot.agentHandouts ?? []).some((entry: unknown) => {
            const parsed = parseAgentHandoutToken(entry);
            return parsed !== null && parsed.generation === snapshot.generation;
          }) ||
            (snapshot.handoutReceipts ?? []).length > 0 ||
            (snapshot.handoutAcks ?? []).length > 0);

        const reviewParkedConflictRouting =
          type === "REBASE" &&
          !transferredEpisodeReobserved &&
          snapshot.type === "REVIEW_FEEDBACK" &&
          snapshot.status === "PARKED" &&
          reviewReconciliation?.verdict === "actionable" &&
          classifyParkedBudget(snapshot, maxPrFixStagnation(), maxPrFixReclaims()) === "exhausted" &&
          !liveWriterHoldsParkedAttempt &&
          input.evidenceActionable !== false;

        // #1253: fresh actionable evidence = a NEW ledger transition that is
        // actionable by kind. `isKnownEvidence` already covers
        // version-unchanged replays, repeated review text, and
        // non-actionable versions; the explicit `evidenceActionable !==
        // false` guard keeps the predicate self-contained even if the
        // isKnownEvidence composition changes.
        const freshEvidence = !isKnownEvidence && input.evidenceActionable !== false;
        const recovery: RecoveryDecision | null = isDispositionedStatus
          ? evaluateRecovery({
              status: snapshot.status,
              outcome: snapshot.outcome ?? null,
              stagnationCount: snapshot.stagnationCount,
              handoutReclaims: snapshot.handoutReclaims,
              hasValidExternalWait:
                snapshot.status === "WAITING_EXTERNAL" ? !!parseStoredExternalWait(snapshot.externalWait) : false,
              freshEvidence,
              // #1900 row 16a kind gate: only reviewer feedback (the ledger's
              // text-bearing kinds) reopens a machine no-change hold; a check
              // run, merge condition, or unknown kind fails closed to row 16.
              changeRequestEvidence:
                evidenceKind === "review" ||
                evidenceKind === "review_comment" ||
                evidenceKind === "comment",
              // #1253 control 8: a REACTIVATION requires durable-ledger
              // provenance — an observation the pre-#1249 cache semantics
              // call fresh but no ledger row recorded cannot mint one. The
              // HOLD + stale-flag rows keep working on the cache semantics.
              ledgerProvenance: ledgerView.records,
              now,
              disposedAt: snapshot.disposedAt ?? null,
              recoveryAppliedAt: snapshot.recoveryAppliedAt ?? null,
              // #1900: the three gates that decide whether a BLOCKED hold
              // is a machine-made hold fresh change-request evidence may
              // reopen (row 16a) or a human hold row 16 protects: the
              // hold's recorded origin, the #1615 human-owned claimant
              // classification (an unprovable claimant keeps the hold —
              // the reopen fails closed where #1615 dispatch fails open),
              // and a live hand-out at the row's current generation (a
              // writer may still hold the attempt).
              blockedOrigin: snapshot.blockedOrigin ?? null,
              humanOwned: claimantMayBeHumanOwned(
                prFixOwnershipEvidence(snapshot),
                prFixWorkerAgentIdentitySet(),
              ),
              activeHandout: (snapshot.agentHandouts ?? []).some((entry: unknown) => {
                const parsed = parseAgentHandoutToken(entry);
                return parsed !== null && parsed.generation === snapshot.generation;
              }),
              maxStagnation: maxPrFixStagnation(),
              maxReclaims: maxPrFixReclaims(),
              cooldownMs: recoveryCooldownMs(),
            })
          : null;

        const nextEvidenceKeys = uniqueAppend(snapshot.evidenceKeys ?? [], input.evidenceKey, 40);

        let resolvedStatus: PrFixStatus;
        let resolvedLane: PrFixLane = authoritativeLane;
        let statusNote: string | null = null;
        let resolvedOutcome: PrFixOutcome | null = null;
        let resolvedDecision: PrFixDecisionContext | null = null;
        let recoveryNote: string | null = null;
        if (isTerminalStatus) {
          resolvedStatus = snapshot.status; // sticky — never resurrect a gone PR
          // Preserve the stored lane: a sticky terminal item keeps its lane,
          // regardless of the enqueue's lane argument (#1218).
          resolvedLane = snapshot.lane ?? resolvedLane;
        } else if (recovery?.action === "reactivate") {
          // #1253 row 8/13: fresh actionable evidence reopens an operational
          // hold as a QUEUED fresh attempt. The lane is preserved from the
          // snapshot when it is NORMAL, else NORMAL — evidence must never
          // manufacture a human lane (never NEEDS_HUMAN).
          resolvedStatus = "QUEUED";
          resolvedLane = snapshot.lane === "NEEDS_HUMAN" ? "NORMAL" : (snapshot.lane ?? "NORMAL");
          recoveryNote = recovery.reason;
        } else if (reviewParkedConflictRouting) {
          // #1953: the parked row leaves its hold for the mechanical lane; the
          // stored lane is preserved (routing never re-classifies it). The
          // history note arm carries the audit rationale.
          resolvedStatus = "QUEUED";
          resolvedLane = snapshot.lane === "NEEDS_HUMAN" ? "NORMAL" : (snapshot.lane ?? "NORMAL");
        } else if (recovery) {
          // #1253 hold rows (16/9/10/11/15/19-via-inline): the disposition
          // stands. `setStaleDisposition` surfaces fresh evidence without
          // reopening; a hold without the flag leaves the row untouched
          // apart from the evidence recording shared below.
          resolvedStatus = snapshot.status; // sticky
          resolvedLane = snapshot.lane ?? resolvedLane;
          if (recovery.setStaleDisposition) recoveryNote = recovery.reason;
        } else if (reopenFixStale) {
          resolvedStatus = coveredCandidateHead !== null ? snapshot.status : nextStatus;
        } else if (reviewWaitRetiredHead !== null) {
          // #1871 review: the row was reopened BEFORE the approval arrived and
          // is dispatchable; the proof now positively accepts the candidate, so
          // RETIRE it (FIXED + wait record on this same guarded write) instead
          // of handing the addressed feedback out again.
          resolvedStatus = "FIXED";
        } else if (isKnownEvidence && rebaseEpisodeOpen) {
          resolvedStatus = nextStatus; // #1575: a still-conflicting PR re-enters the rebase lane
        } else if (isKnownEvidence) {
          resolvedStatus = snapshot.status; // #25 anti-churn: repeat evidence never flips status
        } else {
          resolvedStatus = nextStatus;
        }

        // Guard the fix loop (#1543, replacing the retired lifetime
        // PR_FIX_MAX_ATTEMPTS cap of #1001). Only a transition back to QUEUED
        // opens a new attempt — more evidence on already-QUEUED work (the rest
        // of one review's inline comments) is the same attempt and never
        // counts (#1103). Progress is proven ONLY from durable source state:
        // the observed head advancing past the consumed attempt's baseline
        // (`attemptHeadSha`, legacy `headSha` fallback). A progressing loop
        // resets the stagnation budget and iterates for as many rounds as it
        // needs; a loop that keeps burning attempts without advancing the head
        // exhausts the consecutive-stagnation budget and PARKS (#1218) —
        // bounded exhaustion, not a human decision, so it never carries the
        // needs-human label. This check runs AFTER the recovery decision
        // (#1253): a budget-available reactivation that lands at the
        // stagnation cap parks here with the stale-disposition flag (row 9
        // semantics — the fresh evidence that justified the reopen is still
        // unaddressed and must surface to the operator).
        let capParked = false;
        let stagnationCountWrite: number | undefined;
        if (resolvedStatus === "QUEUED" && snapshot.status !== "QUEUED") {
          if (reviewParkedConflictRouting) {
            // #1953: the routing IS the recovery decision — the mechanical
            // lane starts a fresh bounded budget, and without the reset the
            // cap guard below would instantly re-park the routed row.
            stagnationCountWrite = 0;
          } else if (attemptHeadAdvanced(input.headSha, snapshot.attemptHeadSha ?? snapshot.headSha)) {
            stagnationCountWrite = 0; // proven progress resets the budget (#1543)
          } else {
            const nextStagnation = (snapshot.stagnationCount ?? 0) + 1;
            if (nextStagnation >= maxPrFixStagnation()) {
              resolvedStatus = "PARKED";
              resolvedLane = "NORMAL";
              resolvedOutcome = normalizePrFixOutcome(input.outcome) ?? "no_progress";
              statusNote = `Stagnation budget exhausted: ${nextStagnation} consecutive attempts with no head advancement (PR_FIX_MAX_STAGNATION=${maxPrFixStagnation()}); parked instead of re-queuing (#1543, replaces the retired #1001 attempt cap).`;
              capParked = true;
            }
            stagnationCountWrite = nextStagnation;
          }
        }

        // #1503: escalation-lane exclusivity is authoritative over this
        // enqueue's lane argument (and over the cap-park NORMAL reset above,
        // whose intent was only "not a human lane"). A row whose linked issue
        // is escalation-classified, or that already carries ESCALATED, never
        // lands back on NORMAL through a generic re-enqueue: that is how a
        // frontier parent's review fix fell into the shared normal queue.
        // Terminal sticky rows keep their stored lane; NEEDS_HUMAN human
        // holds are untouched; REBASE is the declared mechanical exception.
        if (
          !isTerminalStatus &&
          type !== "REBASE" &&
          resolvedLane === "NORMAL" &&
          (escalation === "ESCALATED" || snapshot.lane === "ESCALATED")
        ) {
          resolvedLane = "ESCALATED";
          const raiseReason =
            escalation === "ESCALATED"
              ? `linked issue #${input.issue} is escalation-classified`
              : "the row already carries the exclusive escalation lane";
          statusNote = statusNote
            ? `${statusNote} Lane held at ESCALATED: ${raiseReason} (#1503).`
            : `Lane held at ESCALATED: ${raiseReason} (#1503).`;
        }

        if (resolvedStatus === "BLOCKED") {
          resolvedOutcome = "human_decision";
          resolvedDecision = input.decision ?? snapshot.decisionDetail ?? null;
        } else if (resolvedStatus === "PARKED") {
          resolvedOutcome =
            resolvedOutcome ??
            normalizePrFixOutcome(input.outcome) ??
            normalizePrFixOutcome(snapshot.outcome) ??
            "no_progress";
        }

        // A transition from a non-QUEUED status back to QUEUED is a fresh
        // dispatchable attempt — new work a worker should run — so the item's
        // work-generation identity must change (#1044). Staying QUEUED (e.g.
        // additional evidence on already-pending work) is the same attempt and
        // must keep the identity stable.
        const isFreshAttempt = resolvedStatus === "QUEUED" && snapshot.status !== "QUEUED";

        // Evidence that arrives AFTER this generation was handed to a worker
        // cannot reach the worker already running on it, so record it in
        // postDispatchEvidenceKeys: settlement must open a fresh attempt
        // instead of absorbing it into the in-flight one (#1119).
        // Evidence arriving before hand-out (dispatchedGeneration !==
        // generation, or never dispatched) still joins the same attempt, as
        // before.
        const isPostDispatchNewEvidence =
          !isTerminalStatus &&
          !isKnownEvidence &&
          snapshot.status === "QUEUED" &&
          dispatchedThisGeneration;

        // #1249: a NEW identity, or a version change of a known identity, is a
        // durable ledger transition and claims the next per-item sequence from
        // the SAME snapshot this write is computed on (the pinned loop
        // re-derives it on a contention retry). Re-recording a stored
        // (identity, version) — replayed webhook, at-least-once redelivery,
        // periodic re-read — is inert here: no increment, no restamp.
        const isNewLedgerTransition =
          ledgerView.records &&
          (!ledgerView.prior || ledgerView.prior.version !== (input.evidenceVersion ?? ""));
        const assignedEvidenceSequence = (snapshot.evidenceSequence ?? 0) + 1;

        // #1901/#1922: the feedback triple is computed ONCE so `feedback`, its
        // publisher provenance, and its evidence-key binding can never drift
        // out of index alignment across the preserve/replace/append branches
        // below.
        const feedbackWrite = (() => {
          if (
            transferredEpisodeReobserved ||
            reviewFeedbackConflictCollapse ||
            reviewPrerequisiteConflictObservation
          ) {
            // #1817: the row's stored feedback is preserved untouched — its
            // provenance and binding are preserved with it (normalized to the
            // stored feedback's length so a legacy row's arrays stay aligned
            // on the next append).
            const feedback = snapshot.feedback ?? [];
            return {
              feedback,
              feedbackPublishers: normalizeFeedbackPublishers(snapshot.feedbackPublishers, feedback.length),
              feedbackEvidenceKeys: normalizeFeedbackEvidenceKeys(snapshot.feedbackEvidenceKeys, feedback.length),
            };
          }
          if (reviewFeedbackCollapseLifted) {
            // #1817: the row's remaining work IS the rebase — the row carries
            // the REBASE observation's feedback (and publisher) alone, bound to
            // that observation's evidence key.
            return {
              feedback: [input.feedback],
              feedbackPublishers: [input.feedbackPublisher ?? ""],
              feedbackEvidenceKeys: [input.evidenceKey ?? ""],
            };
          }
          const appended = appendFeedbackWithPublisher(
            snapshot.feedback ?? [],
            snapshot.feedbackPublishers,
            input.feedback,
            input.feedbackPublisher,
            12,
          );
          return {
            feedback: appended.feedback,
            feedbackPublishers: appended.feedbackPublishers,
            // #1922 review: the binding follows the append — a dedupe hit keeps
            // the body's first binding, a new body binds this observation's key.
            feedbackEvidenceKeys: appendFeedbackEvidenceKey(
              snapshot.feedbackEvidenceKeys,
              (snapshot.feedback ?? []).length,
              appended.appended,
              input.evidenceKey,
              12,
            ),
          };
        })();

        const data = {
          // #1689 review: the collapse keeps the review row's stored lane. The
          // REBASE observation skips the #1503 raise arm (mechanical exception),
          // so without this the enqueue's own lane argument would silently
          // move a live ESCALATED review row to the ordinary lane — the same
          // "no lane flip" the type/reason/feedback suppression guarantees.
          // #1817: the LIFTED collapse keeps the stored lane for the same
          // reason — the reconciliation is a routing input, never a lane edit.
          // #1817: the prerequisite routing (the flip, its repeat
          // observations, and the flip-back suppression) keeps the stored lane
          // too: routing the work between the two lanes never re-classifies
          // it.
          lane:
            (reviewFeedbackConflictCollapse ||
              reviewFeedbackCollapseLifted ||
              reviewPrerequisiteFlipBack ||
              reviewPrerequisiteConflictObservation) &&
            !recovery
              ? (snapshot.lane ?? resolvedLane)
              : resolvedLane,
          // #1675: when the observed conflict is the SAME episode already
          // transferred onto the fix lane, the REBASE type write is
          // suppressed — the row keeps the lane the transfer gave it, so the
          // mechanical rebase lane cannot re-enter a transferred episode. The
          // rebase work item's reason/instruction wall are suppressed with it
          // (they are the REBASE lane's worker contract; writing them onto a
          // fix-lane attempt would hand the next fix hand-out mechanical
          // rebase instructions). Any other type/reason/feedback write
          // (non-REBASE observations, new episodes) is unchanged.
          // #1817: the PREREQUISITE FLIP is the one collapse that DOES write
          // the type — the row is routed onto the mechanical lane on purpose.
          // The flip-back suppression keeps the row there when a later
          // REVIEW_FEEDBACK observation re-reads the review that is still
          // standing.
          ...(transferredEpisodeReobserved ||
          (reviewFeedbackConflictCollapse && !reviewPrerequisiteFlip && !reviewParkedConflictRouting) ||
          reviewPrerequisiteFlipBack
            ? {}
            : { type }),
          status: resolvedStatus,
          // #1817: the review work's reason/feedback are PRESERVED while the
          // row waits on its prerequisite — the review work is not done, it
          // only waits. The conflict observation's own reason/feedback are
          // therefore not appended, and an observation that lands on a row in
          // the prerequisite state keeps the review reason (the observation's
          // own feedback is still appended below).
          reason:
            transferredEpisodeReobserved ||
            reviewFeedbackConflictCollapse ||
            reviewPrerequisiteConflictObservation ||
            reviewPrerequisiteFlipBack
              ? snapshot.reason ?? input.reason
              : input.reason,
          // #1817: with the collapse LIFTED the row's remaining work IS the
          // rebase — the reviewer's findings are verifiably done — so the row
          // carries the REBASE observation's feedback alone. A retained review
          // body would hand the rebase worker findings that no longer stand.
          // #1901: the pair (feedback + publisher provenance) was computed
          // once above; both branches keep the arrays index-aligned.
          feedback: feedbackWrite.feedback,
          feedbackPublishers: feedbackWrite.feedbackPublishers,
          feedbackEvidenceKeys: feedbackWrite.feedbackEvidenceKeys,
          evidenceKeys: nextEvidenceKeys,
          // #1098: the item URL is identity — write-once. Backfill it only
          // while empty; never overwrite an existing URL with a re-enqueue's
          // value (e.g. a CI job URL). A stored CI job URL left by the
          // pre-#1098 ingestion counts as empty, so it heals on the next
          // enqueue instead of being frozen by the guard (#1118).
          ...((!snapshot.url || isActionsRunUrl(snapshot.url)) && itemUrlFromInput(input)
            ? { url: itemUrlFromInput(input) }
            : {}),
          // A fresh attempt gets a fresh per-attempt head baseline (#1074):
          // the head the sync observed in THIS enqueue, else the last one
          // observed (#1104). metadataPatch below keeps refreshing the mutable
          // `headSha` as before — the two columns now mean different things.
          ...(isFreshAttempt
            ? {
                ...freshAttemptGeneration(),
                ...(reopenFixStale && versionUnchanged && completedReview.headSha === observedHead
                  ? { completedReviewHeadSha: completedReview.headSha, completedReviewWatermark: completedReview.watermark }
                  : {}),
                fixAttempts: { increment: 1 },
                // #1543: the consumed attempt's progress classification —
                // 0 after proven head advancement, the incremented
                // consecutive-stagnation count otherwise.
                ...(stagnationCountWrite !== undefined ? { stagnationCount: stagnationCountWrite } : {}),
                attemptHeadSha: input.headSha ?? snapshot.headSha ?? null,
              }
            : {}),
          // Post-dispatch evidence (#1119): record the key that landed on a
          // dispatched QUEUED item, encoded with the enqueue's observed head
          // (or "unknown") so a check entry can be revalidated at settle time.
          // A fresh attempt resets the list. Mutually exclusive with
          // isFreshAttempt (one requires QUEUED, the other not). Past 20
          // entries appendPostDispatchEvidenceEntry evicts the oldest
          // NON-actionable entry (review/comment entries survive eviction).
          ...(isPostDispatchNewEvidence
            ? {
                postDispatchEvidenceKeys: appendPostDispatchEvidenceEntry(
                  snapshot.postDispatchEvidenceKeys ?? [],
                  encodePostDispatchEvidenceKey(input.evidenceKey, input.headSha),
                  20,
                ),
              }
            : {}),
          // A fresh attempt resets the post-dispatch list AND the per-agent
          // hand-out records: the prior generation's records are dead either
          // way, and the skip check must match only the current identity
          // (#1119, #1133, #1211). It also clears the #1253 recovery
          // bookkeeping — the stale-disposition flag and the disposition
          // audit stamp — so ANY fresh attempt (not just a recovery
          // reactivation; e.g. the #940 reopen of a previously-flagged FIXED
          // row) starts clean.
          ...(isFreshAttempt
            ? {
                postDispatchEvidenceKeys: [],
                agentHandouts: [],
                externalWaitBy: null, // #1430: the wait this generation recorded died with these hand-out records
                handoutAcks: [],
                handoutAckTimes: [],
                handoutReceipts: [],
                staleDisposition: false,
                disposedAt: null,
                disposedEvidence: null,
              }
            : {}),
          // Structured outcome (#1218): recorded on the same write as the
          // status. Only BLOCKED/PARKED carry one; decisionDetail is persisted
          // only for a human-decision BLOCKED.
          ...(resolvedOutcome ? { outcome: resolvedOutcome } : {}),
          ...(resolvedStatus === "BLOCKED" && resolvedDecision ? { decisionDetail: resolvedDecision } : {}),
          // #1253: a recovery reactivation sheds the disposition it was held
          // under. `retryAt`/`externalWait`/`recoveryAppliedAt`/
          // `staleDisposition` apply EVEN when the cap check above flipped
          // the row to PARKED (the later `capParked` spread re-sets
          // staleDisposition true — spread order makes it win);
          // `outcome`/`decisionDetail` only clear on an actual fresh attempt
          // so the cap park's `no_progress` outcome survives.
          ...(recovery?.action === "reactivate"
            ? {
                retryAt: null,
                externalWait: Prisma.DbNull,
                recoveryAppliedAt: now,
                staleDisposition: false,
                ...(isFreshAttempt ? { outcome: null, decisionDetail: null } : {}),
              }
            : {}),
          // #1953: the routed row sheds its park — the exhausted outcome and
          // the disposition payload die with the hold, and the routing
          // decision is stamped as the recovery that reopened the row. Both
          // bounded budgets restart with the fresh generation (the operator
          // requeue resets them the same way, requeue.ts), and a stale
          // transferred-episode marker dies with the routing so the routed
          // row's OWN rebase refusal cannot be swallowed by the duplicate
          // gate (rebase-transfer.ts) — the same rule the #1865 settlement
          // and the requeue routing writes follow.
          ...(reviewParkedConflictRouting
            ? {
                outcome: null,
                decisionDetail: null,
                recoveryAppliedAt: now,
                handoutReclaims: 0,
                rebaseEpisodeTransferred: false,
                rebaseEpisodeTransferredAt: null,
              }
            : {}),
          // #1253: a hold whose fresh evidence must be surfaced writes the
          // stale-disposition flag without touching status; a cap park (row
          // 9 semantics — the fresh evidence that forced the reopen is still
          // unaddressed) flags too. The #1953 routing is the exception: its
          // fresh CONFLICTING evidence IS the routing decision, so the routed
          // row keeps the fresh-attempt reset (staleDisposition: false).
          ...(recovery?.action === "hold" && recovery.setStaleDisposition && !reviewParkedConflictRouting
            ? { staleDisposition: true }
            : {}),
          ...(capParked ? { staleDisposition: true } : {}),
          // #1543: the stagnation-exhaustion park records the exhausted
          // count so queue/observability show how the budget was spent.
          ...(capParked && stagnationCountWrite !== undefined ? { stagnationCount: stagnationCountWrite } : {}),
          // #1253: disposition stamps — written only when THIS decision
          // transitions the row INTO a disposition from a different status.
          // Idempotent sticky re-marks (the sync's duplicate enqueues onto a
          // held row) never restamp, so they cannot keep pushing a PARKED
          // item's recovery-cooldown anchor forward. Audit-only: never a
          // freshness predicate (#1249).
          ...((resolvedStatus === "PARKED" || resolvedStatus === "BLOCKED") && snapshot.status !== resolvedStatus
            ? {
                disposedAt: now,
                disposedEvidence: input.evidenceKey || null,
                // #1900: an enqueue-side BLOCKED lands from the NEEDS_HUMAN
                // lane — the #1218 genuine-human-decision path — so its
                // origin record is "human" and row 16 holds it.
                ...(resolvedStatus === "BLOCKED" ? { blockedOrigin: "human" } : {}),
              }
            : {}),
          // #1900: a decision that moves the row OFF a BLOCKED hold (a
          // recovery reactivation, a cap park, a re-classification) sheds
          // the hold's origin record along with its human-decision payload —
          // a PARKED cap-out must not keep advertising a question nobody is
          // waiting on; a hold that stands keeps both.
          ...(snapshot.status === "BLOCKED" && resolvedStatus !== "BLOCKED"
            ? { blockedOrigin: null, decisionDetail: null }
            : {}),
          // #1249: the ledger row itself is upserted AFTER the (pinned) item
          // write succeeds, with `assignedEvidenceSequence`; the item only
          // carries the atomic counter bump here.
          ...(isNewLedgerTransition ? { evidenceSequence: { increment: 1 } } : {}),
          // #1689: the collapse records the structured conflict marker on the
          // review row. A non-actionable conflict version never stamps (the
          // clear-side sweep retires the marker, not the ledger baseline).
          // #1817: a repeat CONFLICTING observation on a row already routed
          // through the rebase lane refreshes the marker too — the row is
          // still a conflicted PR, and the marker is what the restore reads.
          ...((reviewFeedbackConflictCollapse || reviewPrerequisiteConflictObservation) &&
          input.evidenceActionable !== false
            ? {
                conflictState: "CONFLICTING",
                conflictHeadSha: input.headSha ?? null,
                conflictFlaggedAt: now,
              }
            : {}),
          // #1871: the re-derived / re-derived-at-QUEUED wait rides the SAME
          // guarded write as the decision — the FIXED snapshot pins the
          // generation and the QUEUED retirement pins generation + status, so
          // a concurrent settle/requeue in the gap misses the pin and the
          // bounded loop re-decides from the fresh row. A decision that did
          // not re-derive never touches the column (a re-settle cannot carry
          // an unproven wait forward).
          ...(reviewWaitRederivedHead !== null || reviewWaitRetiredHead !== null
            ? { reviewWaitHeadSha: reviewWaitRederivedHead ?? reviewWaitRetiredHead }
            : {}),
          ...metadataPatch(input),
        };

        return {
          data,
          statusNote,
          reopenFixStale,
          coveredCandidateHead,
          // #1871: the head this decision RE-EARNED the review-owned wait at
          // (null: no re-derivation — the #940 reopen stands). Audit + note only.
          reviewWaitRederivedHead,
          // #1871 review: the head this QUEUED decision RETIRED the row at
          // (null: no retirement — the #25 sticky decision stands). Audit +
          // note only.
          reviewWaitRetiredHead,
          outcome: resolvedOutcome,
          isNewLedgerTransition,
          assignedEvidenceSequence,
          recoveryNote,
          // #1675: the observation named the REBASE lane but the row's
          // transferred episode matched, so the type write was suppressed.
          // Audit-only fields for the history note below.
          transferredEpisodeReobserved,
          observedRebaseEpisodeId,
          // #1689: audit-only — the conflict collapsed into the review row.
          reviewFeedbackConflictCollapse,
          // #1817: audit-only — the collapse was LIFTED (the row's review
          // evidence is verifiably cleared), so the conflict observation
          // routed the row onto the mechanical REBASE lane.
          reviewFeedbackCollapseLifted,
          // #1817: audit-only — the PREREQUISITE FLIP routed the row onto the
          // mechanical lane as the review work's prerequisite.
          reviewPrerequisiteFlip,
          // #1817: audit-only — the flip-back suppression kept a row in the
          // prerequisite state on the mechanical lane.
          reviewPrerequisiteFlipBack,
          // #1817: audit-only — a repeat CONFLICTING observation on a row
          // already routed through the rebase lane.
          reviewPrerequisiteConflictObservation,
          // #1953: audit-only — a budget-exhausted PARKED review row routed
          // onto the mechanical lane by a verified CONFLICTING observation.
          reviewParkedConflictRouting,
          reviewReconciliation,
          // #1134: the append above is computed from THIS snapshot's key list,
          // so the write must be pinned on exactly that list. The
          // isFreshAttempt reset-to-[] is mutually exclusive with the append
          // and is deliberately NOT pinned.
          pinnedKeys: isPostDispatchNewEvidence ? (snapshot.postDispatchEvidenceKeys ?? []) : null,
          // #1249: a ledger transition claims `assignedEvidenceSequence` from
          // THIS snapshot, so the write is also pinned on the counter value it
          // was derived from — a concurrent transition landing in the gap
          // misses the pin (the atomic increment moved the counter) and the
          // re-decide loop recomputes both the decision and the sequence from
          // the fresh row instead of double-issuing or skipping a sequence.
          // #1871 review: QUEUED-side retirement replays known evidence (no
          // increment) but still pins the counter it read — a concurrent
          // evidence append bumps evidenceSequence WITHOUT touching
          // generation/status/stamp, so an unpinned retirement CAS still
          // matches and writes FIXED on a stale evidence set.
          pinnedEvidenceSequence:
            isNewLedgerTransition || reviewWaitRetiredHead !== null || coveredCandidateHead !== null
              ? (snapshot.evidenceSequence ?? 0)
              : null,
          // #1253: a decision computed from a NON-QUEUED snapshot (a sticky
          // hold, a recovery reactivation, FIXED tombstone handling) is also
          // pinned on the generation it decided from — a concurrent
          // requeue/settlement that bumped the generation in the read→write
          // gap misses the pin and the loop re-decides from the fresh row.
          // #1675 review: a REBASE conflict observation ALWAYS pins, QUEUED
          // snapshots included. The no-bounce gate is only sound if a decision
          // computed WITHOUT the transferred-episode marker can never land
          // after the transfer commits: the transfer's write bumps the
          // generation atomically with the marker, so the generation pin turns
          // the stale write into a miss and the re-decide sees the marker.
          // #1871 review: a QUEUED retirement pins too — a concurrent transfer
          // that keeps the row QUEUED still bumps the generation, and the
          // retirement must never land after it.
          pinnedGeneration:
            snapshot.status !== "QUEUED" || type === "REBASE" || reviewWaitRetiredHead !== null
              ? (snapshot.generation ?? null)
              : null,
          // #1675 review: the conflict decision's full read-set pins. `status`
          // covers the transfer's bounded-exhaustion PARK (no generation bump)
          // and any disposition landing in the gap — a stale replay computed
          // from a QUEUED snapshot must never resurrect a dispositioned row.
          // `rebaseEpisodeId` pins the episode the no-bounce gate compared;
          // every marker writer touches it in its write. Both apply only to
          // conflict observations — the mechanical lane is the only decision
          // that consumes them.
          pinnedConflictStatus: type === "REBASE" ? snapshot.status : null,
          pinnedEpisodeId: type === "REBASE" ? (snapshot.rebaseEpisodeId ?? null) : null,
          // #1871 review: the QUEUED-side retirement settles a dispatchable
          // row, and a concurrent settlement flips the status WITHOUT bumping
          // the generation — pin the status too (the generation pin above
          // catches the writers that DO bump it), so a stale retirement misses
          // and the bounded loop re-decides from the fresh row.
          pinnedReviewRetireStatus: reviewWaitRetiredHead !== null || coveredCandidateHead !== null ? snapshot.status : null,
          // #1871 review: the retirement also pins the dispatch stamp it read.
          // The hand-out stamp writes `dispatchedGeneration` WITHOUT bumping
          // the generation or flipping the status, so the pins above cannot
          // fence it — a concurrent first hand-out in the read→write gap must
          // miss this pin and the bounded loop re-decides from the fresh row
          // (which then shows the generation dispatched and refuses the
          // retirement). `undefined` means "no pin"; null is a pin value.
          pinnedDispatchedGeneration:
            reviewWaitRetiredHead !== null ? (snapshot.dispatchedGeneration ?? null) : undefined,
        };
      };

      // #1134: a plain `update` computed from the read at the top of this
      // branch would clobber a concurrent post-dispatch append that commits in
      // the read→write gap — one entry escapes flagging. So when the write
      // appends post-dispatch evidence, it is pinned on the exact
      // `postDispatchEvidenceKeys` snapshot it read (mirroring markPrFixItem's
      // settle-side pin): a concurrent append in the gap misses the pin, and a
      // bounded in-transaction re-decide re-reads and re-derives EVERY decision
      // (status/lane/attempts/postDispatch) from the fresh row instead of
      // dropping the entry. No network call runs in this loop, so the #1124
      // transaction-timeout hazard does not apply.
      const maxPinnedEnqueueWrites = 3;
      let snapshot = existing;
      let ledgerView = await readEvidenceLedgerView(tx, existing.id, input);
      // #1817: the row's review evidence, read from the durable ledger INSIDE
      // the transaction. The read is only issued when it can change the
      // decision: a REBASE observation always reconciles, and any other
      // observation only needs the prerequisite-state detection (a
      // REBASE-typed row carrying a live conflict marker). Every other
      // observation pays nothing.
      const readReviewState = async (rowSnapshot: any) => {
        const prerequisiteCandidate =
          rowSnapshot.type === "REBASE" && rowSnapshot.conflictState === "CONFLICTING";
        // #1871: the re-derivation's recorded-evidence read — ONLY when the
        // pre-transaction forge read fired for this observation AND the
        // snapshot still matches its gate (FIXED, or QUEUED review-feedback
        // work, with no wait recorded at the observed head). A snapshot that
        // moved off that shape needs no rows: the decision no longer
        // re-derives, and the null fails the proof closed instead of deciding
        // against an unread set.
        const reviewWaitRows =
          tx.prFixEvidence && reviewWaitRederivationState !== null &&
          reobservedHead !== null &&
          (rowSnapshot.status === "FIXED" ||
            (rowSnapshot.status === "QUEUED" && rowSnapshot.type === "REVIEW_FEEDBACK")) &&
          rowSnapshot.reviewWaitHeadSha !== reobservedHead
            ? await readRecordedReviewEvidenceRows(tx, existing.id)
            : null;
        if (type !== "REBASE" && !prerequisiteCandidate) {
          return { reconciliation: null, actionableReviewEvidence: false, reviewWaitRows };
        }
        const reviewState = await readReviewEvidenceState(
          tx,
          existing.id,
          input.headSha,
          liveReviews,
          type === "REBASE",
        );
        return { ...reviewState, reviewWaitRows };
      };
      const initialReviewState = await readReviewState(snapshot);
      let reviewReconciliation = initialReviewState.reconciliation;
      let actionableReviewEvidence = initialReviewState.actionableReviewEvidence;
      let decided = buildUpdate(
        snapshot,
        ledgerView,
        reviewReconciliation,
        actionableReviewEvidence,
        initialReviewState.reviewWaitRows,
      );
      let updated: any;
      // True when the exhausted-loop fallback below wrote the item without its
      // pins; suppresses the ledger record for that write (see there).
      let unpinnedLedgerWrite = false;
      // #1675 review: the loop's row-existence bookkeeping — the exhausted
      // fallback must distinguish "kept losing the pin" from "the row was
      // deleted mid-loop" (the latter must keep throwing P2025 exactly like
      // the pre-#1134 path).
      let loopRowDeleted = false;
      if (
        decided.pinnedKeys !== null ||
        decided.pinnedEvidenceSequence !== null ||
        decided.pinnedGeneration !== null ||
        decided.pinnedConflictStatus !== null ||
        decided.pinnedEpisodeId !== null ||
        decided.pinnedReviewRetireStatus !== null ||
        decided.pinnedDispatchedGeneration !== undefined
      ) {
        let pinnedKeys: string[] | null = decided.pinnedKeys;
        let pinnedEvidenceSequence: number | null = decided.pinnedEvidenceSequence;
        let pinnedGeneration: number | null = decided.pinnedGeneration;
        let pinnedConflictStatus: string | null = decided.pinnedConflictStatus;
        let pinnedEpisodeId: string | null = decided.pinnedEpisodeId;
        let pinnedReviewRetireStatus: string | null = decided.pinnedReviewRetireStatus;
        let pinnedDispatchedGeneration: number | null | undefined = decided.pinnedDispatchedGeneration;
        for (let i = 0; i < maxPinnedEnqueueWrites; i += 1) {
          const { count } = await tx.prFixQueueItem.updateMany({
            where: {
              id: existing.id,
              ...(pinnedKeys !== null ? { postDispatchEvidenceKeys: { equals: pinnedKeys } } : {}),
              ...(pinnedEvidenceSequence !== null ? { evidenceSequence: pinnedEvidenceSequence } : {}),
              ...(pinnedGeneration !== null ? { generation: pinnedGeneration } : {}),
              // #1871 review: the retirement's status pin — a concurrent
              // settle that flips the status without a generation bump misses
              // it and the loop re-decides from the fresh row.
              ...(pinnedReviewRetireStatus !== null ? { status: pinnedReviewRetireStatus } : {}),
              // #1871 review: the retirement's dispatch-stamp pin — a
              // concurrent hand-out stamps `dispatchedGeneration` without
              // bumping the generation or flipping the status, so it misses
              // this pin and the loop re-decides from the fresh row.
              ...(pinnedDispatchedGeneration !== undefined
                ? { dispatchedGeneration: pinnedDispatchedGeneration }
                : {}),
              // #1675 review: the conflict decision's read-set pins (status
              // covers dispositions that land without a generation bump; the
              // episode id pins the marker the no-bounce gate compared).
              ...(type === "REBASE" ? { status: pinnedConflictStatus, rebaseEpisodeId: pinnedEpisodeId } : {}),
            },
            data: decided.data,
          });
          if (count === 1) {
            updated = await tx.prFixQueueItem.findUnique({ where: { id: existing.id } });
            break;
          }
          // The pin missed: a concurrent append, ledger transition, or
          // generation bump (requeue/settlement) landed in the read→write gap
          // (or the row was deleted). Re-read in-transaction and re-decide
          // from the fresh snapshot — no decision is reused from the stale
          // read.
          const fresh = await tx.prFixQueueItem.findUnique({ where: { id: existing.id } });
          // Row deleted mid-loop: stop re-deciding; the exhausted-loop fallback
          // below runs its plain `update`, which surfaces Prisma's P2025 exactly
          // like the pre-#1134 path did for a deleted row.
          if (!fresh) {
            loopRowDeleted = true;
            break;
          }
          snapshot = fresh;
          // Re-read the ledger alongside the fresh row so a concurrent
          // transition that landed in the gap re-decides known/version
          // instead of replaying the stale ledger snapshot's decision.
          ledgerView = await readEvidenceLedgerView(tx, existing.id, input);
          // #1817: re-read the review evidence alongside the fresh row, so a
          // concurrent transition that landed in the gap re-decides the
          // routing instead of replaying the stale ledger view's verdict.
          const freshReviewState = await readReviewState(fresh);
          reviewReconciliation = freshReviewState.reconciliation;
          actionableReviewEvidence = freshReviewState.actionableReviewEvidence;
          decided = buildUpdate(
            fresh,
            ledgerView,
            reviewReconciliation,
            actionableReviewEvidence,
            freshReviewState.reviewWaitRows,
          );
          // Pin the retry against the key list / counter value / generation
          // the NEW write was computed from, so a further gap write no-ops it
          // the same way.
          pinnedKeys = decided.pinnedKeys;
          pinnedEvidenceSequence = decided.pinnedEvidenceSequence;
          pinnedGeneration = decided.pinnedGeneration;
          pinnedConflictStatus = decided.pinnedConflictStatus;
          pinnedEpisodeId = decided.pinnedEpisodeId;
          pinnedReviewRetireStatus = decided.pinnedReviewRetireStatus;
          pinnedDispatchedGeneration = decided.pinnedDispatchedGeneration;
        }
        if (updated === undefined) {
          if (!loopRowDeleted && (decided.reviewWaitRetiredHead || decided.coveredCandidateHead)) return snapshot;
          // #1675 review: a REBASE conflict decision that would WRITE the
          // mechanical lane (`type: REBASE` plus its instruction wall — one
          // computed WITHOUT the transferred-episode marker) never falls back
          // to an unpinned write. Sustained contention means the row is moving
          // under us, and the one-way transfer fence outranks recording this
          // one observation: the conflict condition is re-observed
          // periodically, and the next observation re-derives the decision
          // from the fresh row — seeing the transferred marker, the new
          // disposition, or the genuinely new episode it is meant to see. The
          // ledger row is suppressed with the write (the `unpinnedLedgerWrite`
          // posture below), so nothing claims a sequence it did not pin;
          // skipping is self-healing. A suppressed decision (marker matched —
          // the write carries no type/wall) keeps the degraded fallback: it
          // cannot re-enter the mechanical lane either way.
          if (type === "REBASE" && !decided.transferredEpisodeReobserved && !loopRowDeleted) {
            console.info(
              `[pr-fix-queue] REBASE conflict write skipped on ${input.repo}#${input.pr} after ${maxPinnedEnqueueWrites} lost pinned writes (#1675): the mechanical-lane write is never applied unpinned`,
            );
            await tx.prFixHistory.create({
              data: {
                itemId: existing.id,
                action: "enqueue",
                lane: snapshot.lane,
                reason: input.reason,
                evidenceKey: input.evidenceKey,
                note: `Repeat CONFLICTING observation skipped after sustained contention (${maxPinnedEnqueueWrites} pinned writes lost): the REBASE type/instruction-wall write is never applied unpinned (#1675). The condition is re-observed on the next cycle.`,
              },
            });
            return snapshot;
          }
          // The pin kept missing under sustained contention, or the row was
          // deleted mid-loop (then this plain `update` throws P2025, as the
          // pre-#1134 path did). Otherwise: fall back to ONE plain unpinned
          // write from the last recomputed snapshot. This degrades to the
          // pre-#1134 worst case (a concurrent entry in the final gap can
          // still be clobbered) only when the gap loses 3 writes in a row; no
          // network call runs in here, so the #1124 transaction-timeout hazard
          // does not apply. The same degradation now also applies to the
          // operator-facing staleDisposition/recoveryAppliedAt stamps a
          // concurrent decision tried to write — bounded, and self-healing on
          // the next observation.
          await tx.prFixQueueItem.update({ where: { id: existing.id }, data: decided.data });
          updated = await tx.prFixQueueItem.findUnique({ where: { id: existing.id } });
          // #1249: the counter this write bumped belongs to a row nobody pinned,
          // so `assignedEvidenceSequence` is not a position this transaction
          // actually claimed. Recording the ledger row at it could MOVE an
          // existing identity's row backwards (a re-versioned row now restamps
          // its sequence), i.e. bury fresh evidence below a live watermark.
          // Skipping is self-healing: the next observation of this identity
          // still sees the stored version and records the transition then.
          unpinnedLedgerWrite = true;
        }
      } else {
        // No post-dispatch append: the write does not touch the key list, so it
        // stays a plain update, exactly as before #1134.
        updated = await tx.prFixQueueItem.update({ where: { id: existing.id }, data: decided.data });
      }

      // #1249: the durable ledger transition rides the SAME transaction as the
      // item write it was decided from — a rolled-back write rolls back the
      // ledger row, and a committed decision can never miss its ledger row
      // ("concurrent settlement vs enqueue cannot discard an observation").
      // Exception: the unpinned exhausted-loop fallback above, where the write
      // claims no sequence this transaction can vouch for.
      if (decided.isNewLedgerTransition && !unpinnedLedgerWrite) {
        await recordEvidenceTransition(
          tx,
          existing.id,
          input,
          decided.assignedEvidenceSequence,
          ledgerView.repeatedSignature,
          input.feedback,
        );
      } else if (!unpinnedLedgerWrite &&
        input.evidenceActionable !== false && input.feedback && updated.feedback?.includes(input.feedback) &&
        ledgerView.prior?.version === input.evidenceVersion && ledgerView.prior?.deliveredFeedback === null &&
        (ledgerView.prior.contentSignature
          ? ledgerView.prior.contentSignature === normalizeEvidenceContentSignature(input.evidenceContentSignature)
          : input.evidenceKind === "review" && input.evidenceKey && input.evidenceContentSignature == null &&
            input.feedback === bodylessChangeRequestFeedback(input.evidenceKey))) {
        // Recover migrated text on an exact replay; only a future handout can prove delivery.
        await tx.prFixEvidence?.updateMany?.({
          where: {
            itemId: existing.id,
            identity: input.evidenceKey,
            version: input.evidenceVersion,
            contentSignature: ledgerView.prior.contentSignature,
            deliveredFeedback: null,
            actionable: true,
          },
          data: { deliveredFeedback: input.feedback },
        });
      }

      const historyData: Record<string, unknown> = {
        itemId: updated.id,
        action: "enqueue",
        lane: updated.lane,
        reason: input.reason,
        evidenceKey: input.evidenceKey,
      };
      if (decided.outcome) historyData.outcome = decided.outcome;
      if (decided.transferredEpisodeReobserved) {
        // #1675: the audit trail must say WHY the rebase lane was not
        // (re-)entered — otherwise a repeat observation looks like it
        // silently ignored the mechanical lane.
        historyData.note = `Repeat observation of conflict episode ${decided.observedRebaseEpisodeId ?? "unknown"}: the episode is already transferred onto the fix lane, so the REBASE type write was suppressed (#1675).`;
      } else if (decided.reviewPrerequisiteFlip) {
        // #1817: the audit trail must say WHY the row left the review lane
        // while its review findings are still standing.
        historyData.note = `CONFLICTING observation routed the row onto the mechanical REBASE lane as the review work's PREREQUISITE (#1817): the review findings still stand (${decided.reviewReconciliation?.reason ?? "no standing findings"}) and the row already burned an attempt without proven progress. The review reason/feedback stay on the row and become eligible again once the conflict clears.`;
      } else if (decided.reviewPrerequisiteFlipBack) {
        // #1817: the audit trail must say WHY the row did not return to the
        // review lane.
        historyData.note = `Observation kept the row on the mechanical REBASE lane (#1817): the row is waiting on its conflict prerequisite and the review findings still stand.`;
      } else if (decided.reviewPrerequisiteConflictObservation) {
        historyData.note = `Repeat CONFLICTING observation kept the row on the mechanical REBASE lane (#1817): the row's review work waits on this conflict prerequisite, and the conflict marker records head ${input.headSha ?? "unknown"}.`;
      } else if (decided.reviewParkedConflictRouting) {
        historyData.note = `CONFLICTING observation routed the budget-exhausted PARKED review row onto the mechanical REBASE lane (#1953): recovery row 9 holds budget-exhausted parks and the operator requeue was the only previous escape, which re-opened review work on the same conflicting head. The row is QUEUED on the mechanical lane with a fresh stagnation budget; the review reason/feedback stay on the row for the restore.`;
      } else if (decided.reviewFeedbackConflictCollapse) {
        historyData.note = `CONFLICTING observation collapsed into the live REVIEW_FEEDBACK row (#1689): the row keeps its review type and instruction wall, and the conflict marker records head ${input.headSha ?? "unknown"}.`;
      } else if (decided.reviewFeedbackCollapseLifted) {
        // #1817: the audit trail must say WHY the row left the review lane.
        historyData.note = `CONFLICTING observation routed the row onto the mechanical REBASE lane (#1817): the row's review evidence is verifiably cleared (${decided.reviewReconciliation?.reason ?? "no standing findings"}).`;
      } else if (decided.reviewWaitRederivedHead) {
        // #1871: the audit trail must say the tombstone RE-EARNED the wait —
        // otherwise a replay that stays FIXED looks like it silently ignored
        // the #940 recovery. Takes precedence over the reopen note: the re-
        // derivation fired ON the would-be reopen, but the row stayed FIXED.
        historyData.note =
          describeReviewWaitRederivation(decided.reviewWaitRederivedHead) ?? undefined;
      } else if (decided.reviewWaitRetiredHead) {
        // #1871 review: the audit trail must say the dispatchable row was
        // RETIRED — otherwise a QUEUED→FIXED flip on a replay looks like it
        // silently skipped the hand-out.
        historyData.note =
          describeReviewWaitRetirement(decided.reviewWaitRetiredHead) ?? undefined;
      } else if (decided.coveredCandidateHead) {
        historyData.note = `Completed handout covers the replayed feedback at ${decided.coveredCandidateHead}; no new attempt while review and checks are pending.`;
      } else if (decided.reopenFixStale) {
        // #1871: the note names which arm reopened — the untrusted tombstone
        // (review evidence on a head that moved past the attempt baseline with
        // no review-owned wait recorded at the observed head) or the
        // no-progress tombstone (the row's own head never moved).
        const reviewArmMoved =
          (input.evidenceKind === "review" ||
            input.evidenceKind === "review_comment" ||
            input.evidenceKind === "comment") &&
          attemptHeadAdvanced(input.headSha, snapshot.attemptHeadSha ?? snapshot.headSha);
        historyData.note = reviewArmMoved
          ? `Reopened: no review-owned wait recorded at the observed head; re-detected evidence on an untrusted tombstone — head movement alone never retires known evidence (#940, #1871).`
          : `Reopened: PR head unchanged on the row (${snapshot.headSha ?? "unknown"}); re-detected evidence on a no-progress tombstone (#940, #1871).`;
      } else if (decided.statusNote && decided.recoveryNote) {
        // #1253: a cap-flipped reactivation carries BOTH notes — the
        // recovery rationale and the cap park — composed deterministically
        // (recovery reason first) instead of one shadowing the other.
        historyData.note = `${decided.recoveryNote} ${decided.statusNote}`;
      } else if (decided.statusNote) {
        historyData.note = decided.statusNote;
      } else if (decided.recoveryNote) {
        // #1253: the recovery decision's rationale (reactivation or
        // stale-disposition surfacing) is the audit note.
        historyData.note = decided.recoveryNote;
      }
      await tx.prFixHistory.create({ data: historyData });
      await recordDemotionAuditNote(tx, updated, input.demotionAuditNote);
      return updated;
    }

    // A brand-new item's first durable observation opens the ledger at
    // sequence 1 (#1249); legacy enqueues without evidence fields stay 0.
    const createsEvidenceLedger = !!tx.prFixEvidence && carriesLedgerFields(input);
    const created = await tx.prFixQueueItem.create({
      data: {
        repo: input.repo,
        pr: input.pr,
        lane: authoritativeLane,
        type,
        status: nextStatus,
        reason: input.reason,
        feedback: [input.feedback],
        // #1901: the first body's publisher provenance rides with it, so a
        // row created by a configured reviewer's observation is hold-eligible
        // and one created by anyone else is never suppression authority.
        feedbackPublishers: [input.feedbackPublisher ?? ""],
        // #1922 review: the first body's evidence binding rides with it, so
        // the successor reconciliation can prove per-body coverage once the
        // row's review evidence is reconciled.
        feedbackEvidenceKeys: [input.evidenceKey ?? ""],
        evidenceKeys: [input.evidenceKey],
        ...(createsEvidenceLedger ? { evidenceSequence: 1 } : {}),
        // #1098: the item URL is identity (the PR URL) — set it at first
        // enqueue, explicitly, so it is never left to the update patch.
        ...(itemUrlFromInput(input) ? { url: itemUrlFromInput(input) } : {}),
        // A brand-new item is a fresh attempt: capture the head the sync
        // observed now as its immutable per-attempt baseline (#1074).
        attemptHeadSha: input.headSha ?? null,
        // A brand-new NEEDS_HUMAN enqueue is a genuine human decision (#1218);
        // #1900 records that origin so recovery row 16 holds it.
        ...(nextStatus === "BLOCKED"
          ? {
              outcome: "human_decision",
              blockedOrigin: "human",
              ...(input.decision ? { decisionDetail: input.decision } : {}),
            }
          : {}),
        // #1569: a brand-new row records its ORIGINAL CLAIMANT (or its
        // failure state "missing"/"ambiguous") at creation. A FAILED fact read
        // records nothing: the row stays source-NULL ("legacy", unresolved and
        // therefore never auto-handed out) and re-resolves on the next
        // observation, so a transient error is never stored as provenance.
        // Provenance and missing-value behavior: docs/pr-fix-ownership-contract.md.
        ...claimantPatch,
        ...metadataPatch(input),
      },
    });
    if (createsEvidenceLedger) {
      await recordEvidenceTransition(tx, created.id, input, 1, false, input.feedback);
    }
    await tx.prFixHistory.create({
      data: {
        itemId: created.id,
        action: "enqueue",
        lane: created.lane,
        reason: input.reason,
        evidenceKey: input.evidenceKey,
        ...(nextStatus === "BLOCKED" ? { outcome: "human_decision" } : {}),
      },
    });
    await recordDemotionAuditNote(tx, created, input.demotionAuditNote);
    return created;
  });

  const wasBlocked = previousStatus === "BLOCKED";
  const wasParked = previousStatus === "PARKED";
  if (item.status === "BLOCKED" && !wasBlocked) {
    const context = await buildPrFixBlockedContext(client, item);
    await surfacePrFixBlocked({
      repo: input.repo,
      pr: input.pr,
      reason: item.reason,
      latestNote: null,
      context,
      decision: item.decisionDetail ?? input.decision ?? null,
    });
  } else if (item.status === "PARKED" && !wasParked) {
    const context = await buildPrFixBlockedContext(client, item);
    await surfacePrFixParked({
      repo: input.repo,
      pr: input.pr,
      reason: item.reason,
      outcome: item.outcome ?? "no_progress",
      latestNote: null,
      context,
    });
  } else if ((wasBlocked || wasParked) && (item.status === "QUEUED" || item.status === "FIXED")) {
    await retractNeedsHuman(input.repo, input.pr, item.status === "FIXED" ? "resolved" : "requeued", "New evidence reopened this item.");
  }
  return item;
}

/**
 * Record a durable ledger transition for an observation that enqueues NO work
 * (#1276), and report whether one was recorded.
 *
 * A review that moves CHANGES_REQUESTED → APPROVED/DISMISSED/COMMENTED is a
 * real observation of the same identity: the ledger must learn that the
 * actionable baseline is gone, or the item keeps a stale actionable version
 * forever. Ingestion previously dropped every non-CHANGES_REQUESTED review, so
 * that transition was never delivered and never recorded.
 *
 * Deliberately NOT an enqueue, in every respect that matters:
 * - no item is created, and no item's status / lane / feedback / outcome /
 *   generation / fixAttempts is touched — the only item write is the atomic
 *   `evidenceSequence` counter bump that claims the ledger row's position;
 * - no `prFixHistory` row: the ledger row IS the audit record for this
 *   transition, and an `enqueue` history row would report work that was never
 *   enqueued (and re-trigger the needs-human/parked surfacing in
 *   `enqueuePrFixItem`, which this path must never do);
 * - no item → no write at all (false). An observation for a PR with no queue
 *   item has nothing to attach a ledger row to, and creating an item here would
 *   manufacture work out of a state transition.
 * - no status filter. A transition is recorded wherever the item currently
 *   sits, and that is deliberate: a settled/awaiting item carries no attempt,
 *   and every terminal disposition clears `attemptEvidenceWatermark`, so its
 *   durable read is empty and a recorded dismissal provably cannot reopen it.
 *   The row is still what makes the review's verdict durable — it is the
 *   baseline a later operator requeue (fresh attempt) and the periodic
 *   reconciliation (#1253) read, instead of a stale actionable version.
 *
 * Replay inertness is the same invariant the enqueue path holds (control 8): a
 * stored (identity, version) pair is not a transition, so there is no counter
 * bump, no restamp, and no write of any kind — the periodic re-read of a
 * dismissed review cannot inflate the counter forever. Only a VERSION change
 * records, and it rides the same transaction as the counter bump that claims its
 * sequence, pinned on the exact counter value the claim was derived from: a
 * concurrent transition landing in the read→write gap misses the pin, and the
 * bounded in-transaction loop re-reads and re-derives instead of double-issuing
 * a sequence. A ledger row is never written for a sequence the write did not
 * claim — the pin gives up (false) rather than writing an unclaimed one.
 */
export async function recordPrFixEvidenceBaseline(
  client: PrFixQueueClient,
  rawInput: EvidenceObservation & { repo: string; pr: number },
): Promise<boolean> {
  // Same identity fold as enqueuePrFixItem (#1145): (repo, pr) is the ownership
  // key and must not depend on the caller's casing.
  const input = { ...rawInput, repo: normalizeQueueRepo(rawInput.repo) };
  // Fail closed exactly like the enqueue path: without a complete evidence
  // block there is no way to tell a re-read from a transition, and a client
  // without the ledger surface has nowhere to record.
  if (!carriesLedgerFields(input) || !client.prFixEvidence) return false;

  // Non-transactional pre-check (#1276 review): a sync sweep re-observes every
  // review on every open PR, and almost all of them are replays of a stored
  // version or have no item at all. Answering those without opening a
  // transaction keeps the record-only path's cost proportional to real
  // transitions. Purely an optimization — the transaction below re-reads and
  // re-checks, so a lost race still lands on the in-transaction decision.
  const precheck = await client.prFixQueueItem.findUnique({
    where: { repo_pr: { repo: input.repo, pr: input.pr } },
  });
  if (!precheck) return false;
  const precheckLedger = await readEvidenceLedgerView(client, precheck.id, input);
  if (precheckLedger.prior && precheckLedger.prior.version === (input.evidenceVersion ?? "")) {
    return false;
  }

  // #1134/#1249 pin budget, shared with the enqueue path: three in-transaction
  // retries are enough to ride out a concurrent transition, and giving up is
  // safe because nothing was written.
  const maxPinnedBaselineWrites = 3;

  return client.$transaction(async (tx) => {
    if (!tx.prFixEvidence) return false;
    let snapshot = await tx.prFixQueueItem.findUnique({
      where: { repo_pr: { repo: input.repo, pr: input.pr } },
    });
    // No item, no write — and no item is ever created for a record-only
    // observation.
    if (!snapshot) return false;

    let ledgerView = await readEvidenceLedgerView(tx, snapshot.id, input);
    if (!ledgerView.records) return false;

    for (let attempt = 0; attempt < maxPinnedBaselineWrites; attempt += 1) {
      // Replay of a stored (identity, version): inert. Re-read every attempt so
      // a transition that landed in a previous attempt's gap is seen here.
      if (ledgerView.prior && ledgerView.prior.version === (input.evidenceVersion ?? "")) {
        return false;
      }
      const claimedSequence = (snapshot.evidenceSequence ?? 0) + 1;
      const { count } = await tx.prFixQueueItem.updateMany({
        where: { id: snapshot.id, evidenceSequence: snapshot.evidenceSequence ?? 0 },
        data: { evidenceSequence: { increment: 1 } },
      });
      if (count === 1) {
        await recordEvidenceTransition(tx, snapshot.id, input, claimedSequence, ledgerView.repeatedSignature);
        return true;
      }
      // The pin missed (concurrent transition in the read→write gap, or the row
      // was deleted). Re-read in-transaction and re-derive; nothing has been
      // written by the missed `updateMany`, so there is nothing to unwind.
      const fresh = await tx.prFixQueueItem.findUnique({ where: { id: snapshot.id } });
      if (!fresh) return false;
      snapshot = fresh;
      ledgerView = await readEvidenceLedgerView(tx, snapshot.id, input);
    }
    // Sustained contention: give up rather than write a ledger row for a
    // sequence no item write claimed. The next sweep re-observes and records it.
    return false;
  });
}

/**
 * Drop the needs-human label and fold the BLOCKED marker comment whenever an
 * item leaves BLOCKED. Only requeue used to do this, so an item settled FIXED
 * by a mark kept `needs-human` on an approved PR (#1105). Never throws.
 */
export async function retractNeedsHuman(repo: string, pr: number, outcome: PrFixUnblockOutcome, note?: string | null) {
  await surfacePrFixUnblocked(repo, pr, outcome, note ?? undefined).catch((error) => {
    console.error(`pr-fix-queue needs-human cleanup error for ${repo}#${pr}:`, error);
  });
}

export async function createLinkedPrFixItem(
  client: PrFixQueueClient,
  rawInput: CreateLinkedPrFixInput,
): Promise<{ item: any; created: boolean }> {
  // Same identity fold as enqueuePrFixItem (#1145).
  const input: CreateLinkedPrFixInput = { ...rawInput, repo: normalizeQueueRepo(rawInput.repo) };
  // #1569: a materialized row records its ORIGINAL CLAIMANT at creation,
  // resolved from the linked issue's authoritative records (live Lease →
  // single `agent/*` label → single `owner/*` label). No PR-author input
  // exists here (the row is minted from health, not a PR event), so an
  // unresolved issue records its failure state; the issuance-time lazy
  // backfill and operator recovery resolve it later. Ownership is never
  // inherited from any consuming poll.
  // #1615: on a non-REBASE item the rebase-executor pool is not claimant
  // evidence (same rule as enqueuePrFixItem).
  const materializedType = normalizePrFixType(input.type);
  const claimantResolution = await resolveIngestionClaimant(
    client,
    input.repo,
    input.issue,
    null,
    undefined,
    rebaseExecutorClaimantExclusion(materializedType),
    // #1844: correlate the durable work-record fallback to this row's PR.
    { repo: input.repo, number: input.pr },
  );
  // #1569: same rule as enqueue — a resolved identity or an honest failure
  // state is recorded at materialization; a failed fact read records nothing
  // and the row stays unresolved ("legacy").
  const claimantPatch = ingestionClaimantPatch(claimantResolution);
  try {
    const item = await client.$transaction(async (tx) => {
      // #1713 review: an escalation-lane materialization must not strand a
      // sibling after a concurrent demotion moves the linked issue back to the
      // default lane. Take the same Issue `FOR SHARE` lock the demotion
      // serializes against (Issue-before-queue) and let a definitive locked read
      // override the caller's ESCALATED lane to the default lane. A still-
      // ESCALATED parent keeps the exclusive lane — the demotion, serialized
      // behind this share lock, transfers it with the issue's other rows;
      // `UNKNOWN` (errored/absent row) keeps it, since an absent row proves no
      // demotion ran. Only an ESCALATED, non-REBASE materialization can strand,
      // and only a locking-capable transaction takes the lock.
      let lane = input.lane;
      if (input.lane === "ESCALATED" && materializedType !== "REBASE" && typeof tx.issue.findFirstLocked === "function") {
        const locked = await linkedIssueEscalationClassifiedLocked(tx, input.repo, input.issue);
        if (locked === "NOT_ESCALATED") lane = "NORMAL";
      }
      const item = await tx.prFixQueueItem.create({
        data: {
          repo: input.repo,
          pr: input.pr,
          issue: input.issue,
          lane,
          ...claimantPatch,
          // The caller picks the lane's type (#1327): a conflicted linked PR
          // materializes as REBASE, everything else stays the ordinary fix
          // lane (OTHER).
          type: normalizePrFixType(input.type),
          status: "QUEUED",
          reason: input.reason,
          feedback: input.feedback,
          // #1901: provenance for the materialized bodies; materialized rows
          // carry dispatch-generated feedback, so this is normally empty —
          // normalized to the feedback's length so the pair is always aligned.
          feedbackPublishers: normalizeFeedbackPublishers(input.feedbackPublishers, input.feedback.length),
          // #1922 review: materialized bodies are dispatch-generated reason
          // walls, not forge evidence bodies, so they carry no per-body
          // evidence binding ("" = unbound, fail closed). Normalized to the
          // feedback's length so the binding stays aligned.
          feedbackEvidenceKeys: normalizeFeedbackEvidenceKeys([], input.feedback.length),
          evidenceKeys: [input.evidenceKey],
          ...(input.url ? { url: input.url } : {}),
          ...(input.title ? { title: input.title } : {}),
          headSha: input.headSha ?? null,
          attemptHeadSha: input.headSha ?? null,
        },
      });
      await tx.prFixHistory.create({
        data: {
          itemId: item.id,
          action: "enqueue",
          lane: item.lane,
          reason: input.reason,
          evidenceKey: input.evidenceKey,
          note: "Materialized from linked PR health scan.",
        },
      });
      return item;
    });
    return { item, created: true };
  } catch (error) {
    // The unique (repo, pr) constraint is the ownership boundary. If another
    // enqueue won, return its row without mutating or reopening it. A
    // transaction-level P2002 may also come from history, so only treat it as
    // the ownership race when the unique-key winner can be read back.
    if ((error as { code?: string })?.code !== "P2002") throw error;
    const item = await client.prFixQueueItem.findUnique({
      where: { repo_pr: { repo: input.repo, pr: input.pr } },
    });
    if (!item) throw error;
    return { item, created: false };
  }
}
