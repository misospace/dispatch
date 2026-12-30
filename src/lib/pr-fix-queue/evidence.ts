import { extractUrlsFromText } from "../pr-fix-surfacing";
import { fetchPullRequestHeadSha, type PullRequestReview, type PullRequestReviewWaitState } from "../github-prs";
import { isPrFixEvidenceKind, ledgerRowsToPostDispatchEntries, normalizeEvidenceContentSignature } from "../pr-fix-evidence";
import {
  identityObjectId,
  isReviewEvidenceKind,
  supersededByOwnersLaterReview,
  type ReviewEvidenceLedgerIdentity,
  type ReviewEvidenceLiveReview,
} from "./review-reconciliation";
import { type PrFixQueueClient } from "./client";
import { laneLabel, parseEvidenceObservedAt } from "./shared";
import { type EnqueuePrFixInput } from "./inputs";

/** The item's ledger state relevant to ONE incoming observation. */
export interface EvidenceLedgerView {
  /** Whether this enqueue carries durable evidence fields AND the client
   * exposes the ledger table. False keeps pre-#1249 cache semantics. */
  records: boolean;
  /** The CURRENTLY stored row for this identity, if any. */
  prior: { version: string; sequence: number; contentSignature?: string | null; deliveredFeedback?: string | null } | null;
  /** Another identity already holds this observation's content signature. */
  repeatedSignature: boolean;
}

/**
 * The evidence block of ONE observation: the identity/provenance fields the
 * durable ledger records, and nothing about the work itself. `EnqueuePrFixInput`
 * carries these plus lane/type/reason/feedback, so it satisfies this shape;
 * a record-only observation that must never touch work (#1276) passes exactly
 * this and nothing more, which makes "records evidence, enqueues no work" a
 * property of the signature rather than of reviewer discipline.
 */
export type EvidenceObservation = Pick<
  EnqueuePrFixInput,
  | "evidenceKey"
  | "evidenceKind"
  | "evidenceVersion"
  | "evidenceContentSignature"
  | "evidenceObservedAt"
  | "evidenceHeadSha"
  | "evidenceSource"
  | "evidenceActionable"
>;

/**
 * Whether an enqueue carries a COMPLETE durable evidence block. A missing or
 * blank `evidenceVersion` fails closed to the pre-#1249 cache semantics:
 * without a version there is no way to tell a re-read from a transition, and
 * defaulting it to "" would mint a fresh ledger transition (and counter bump)
 * on every periodic re-observation of the same evidence.
 */
export function carriesLedgerFields(input: EvidenceObservation): boolean {
  return (
    !!input.evidenceKey &&
    isPrFixEvidenceKind(input.evidenceKind) &&
    typeof input.evidenceVersion === "string" &&
    input.evidenceVersion.trim().length > 0
  );
}

export async function readEvidenceLedgerView(
  tx: PrFixQueueClient,
  itemId: string,
  input: EvidenceObservation,
): Promise<EvidenceLedgerView> {
  if (!carriesLedgerFields(input) || !tx.prFixEvidence) {
    return { records: false, prior: null, repeatedSignature: false };
  }
  const prior = (await tx.prFixEvidence.findFirst({
    where: { itemId, identity: input.evidenceKey },
  })) as EvidenceLedgerView["prior"];
  let repeatedSignature = false;
  const signature = normalizeEvidenceContentSignature(input.evidenceContentSignature);
  if (signature) {
    const matches = await tx.prFixEvidence.findMany({
      where: { itemId, contentSignature: signature },
    });
    repeatedSignature = (matches ?? []).some((row: any) => row.identity !== input.evidenceKey);
  }
  return { records: true, prior: prior ?? null, repeatedSignature };
}

/**
 * The item's durable REVIEW evidence (#1817): the recorded review /
 * review_comment identities and their CURRENT actionability.
 *
 * The ledger is the authority for "does this row still hold review work": a
 * finding's actionability is its recorded version's flag, never the prose the
 * row carries. The kind filter is applied HERE as well as in the query, so a
 * client that ignores the `in` predicate can never turn a merge-conflict
 * baseline into a review finding.
 */
export async function readReviewEvidenceRows(
  tx: PrFixQueueClient,
  itemId: string,
): Promise<ReviewEvidenceLedgerIdentity[]> {
  if (!tx.prFixEvidence) return [];
  const rows = await tx.prFixEvidence.findMany({
    where: { itemId, kind: { in: ["review", "review_comment"] } },
  });
  return (rows ?? [])
    .filter((row: any) => isReviewEvidenceKind(row.kind))
    .map((row: any) => ({
      identity: String(row.identity),
      kind: String(row.kind ?? ""),
      // Only an explicit false clears: a missing flag reads as actionable.
      actionable: row.actionable !== false,
      // #1922 review: the canonical version string, so the successor
      // reconciliation can distinguish a feedback-producing review
      // (CHANGES_REQUESTED) from a record-only observation (APPROVED etc.).
      version: typeof row.version === "string" ? row.version : "",
    }));
}

/**
 * Upsert the ledger row for a NEW transition, claiming `sequence` (the value
 * the incrementing item write assigned from the same snapshot). Only called
 * when the (identity, version) pair actually changed — re-recording a stored
 * version never reaches here, so replays never restamp or resequence.
 *
 * Two concurrent transitions for DIFFERENT identities can both assign the
 * same sequence under contention when the pinned write fell back to the
 * unpinned exhausted-loop update (the pin below covers the common path; the
 * fallback is the documented #1134 degradation). Duplicate sequence numbers
 * are benign for watermark comparisons: both rows straddle any watermark
 * together, so a collision can at most reproduce the bounded
 * redundant-attempt cost #1119 already accepts — it can never fake a
 * post-watermark transition that never happened.
 */
export async function recordEvidenceTransition(
  tx: PrFixQueueClient,
  itemId: string,
  input: EvidenceObservation,
  sequence: number,
  repeatedSignature = false,
  deliveredFeedback: string | null = null,
): Promise<void> {
  if (!tx.prFixEvidence || !input.evidenceKey || !isPrFixEvidenceKind(input.evidenceKind)) return;
  const row = {
    kind: input.evidenceKind,
    version: input.evidenceVersion ?? "",
    contentSignature: normalizeEvidenceContentSignature(input.evidenceContentSignature),
    observedAt: parseEvidenceObservedAt(input.evidenceObservedAt),
    headSha: input.evidenceHeadSha ?? null,
    source: input.evidenceSource ?? null,
    // Missing provenance (legacy caller without the field) records as
    // actionable = true only for kinds the caller gated already; `unknown`
    // kinds stay non-actionable, never silently fresh (design: unknown
    // evidence defers, it does not resolve).
    //
    // #1249 controls 3/7: a NEW identity repeating an already-recorded
    // content signature is recorded as a transition for audit but stamped
    // NON-actionable, so neither the enqueue decision (sticky via
    // isKnownEvidence) nor the settlement durable read (filtered on
    // actionable:true) can ever treat repeated text as fresh work.
    actionable: input.evidenceActionable !== false && !repeatedSignature,
    // The row's ledger position tracks its CURRENT version's transition. A
    // re-versioned row (a dismissed review that is requested again, a
    // condition that reappears) that kept its first version's sequence would
    // sit at or below any live watermark and be silently absorbed at
    // settlement — a false silence, the loss class the watermark exists to
    // prevent. Replay inertness is upstream of this function: a stored
    // (identity, version) never reaches it.
    sequence,
    deliveredFeedback,
  };
  await tx.prFixEvidence.upsert({
    where: { itemId_identity: { itemId, identity: input.evidenceKey } },
    create: { itemId, identity: input.evidenceKey, ...row, sequence },
    update: row,
  });
}

/**
 * Durable post-dispatch entries for a settling attempt (#1249): actionable
 * ledger transitions recorded AFTER the attempt's evidence-snapshot watermark,
 * projected into the #1119 `<evidenceKey>@<head>` format so settlement
 * revalidates them (head-gated for checks) through `hasActionablePostDispatch-
 * Evidence` exactly like the bounded cache. No watermark → empty list: the
 * cache fast path stands (legacy rows and lost best-effort stamps behave as
 * before #1249; they never gain a false reopen from ledger rows they cannot
 * bound).
 */
export async function listDurablePostDispatchEntries(
  client: PrFixQueueClient,
  row: any,
): Promise<string[]> {
  if (!client.prFixEvidence || typeof row.attemptEvidenceWatermark !== "number") return [];
  const rows = await client.prFixEvidence.findMany({
    where: { itemId: row.id, sequence: { gt: row.attemptEvidenceWatermark }, actionable: true },
    orderBy: { sequence: "asc" },
  });
  return ledgerRowsToPostDispatchEntries(rows ?? []);
}

/**
 * #1833: the durable ledger is the authoritative CURRENT state of an
 * identity; the bounded cache can only ever look stale. When the ledger's
 * LATEST row for an identity is NON-actionable (a cleared condition, a
 * dismissed review, a held managed comment), it supersedes every cached
 * copy of the identity, so a known-cleared review-only observation cannot
 * mint a successor coding generation at settlement. A LATER actionable row
 * (a fresh findings observation) un-supersedes. Identities the ledger
 * never recorded keep the legacy kind-based decision — the fallback exists
 * for genuinely unrecorded entries (pre-#1249 rows, lost stamps) only.
 */
export async function dropLedgerSupersededEntries(
  client: PrFixQueueClient,
  itemId: string,
  entries: string[],
): Promise<string[]> {
  if (entries.length === 0 || !client.prFixEvidence) return entries;
  const identities = new Set<string>();
  for (const entry of entries) identities.add(parsePostDispatchEvidenceEntry(entry).key);
  const rows = await client.prFixEvidence.findMany({
    where: { itemId, identity: { in: [...identities] } },
  });
  const latest = new Map<string, any>();
  for (const row of rows ?? []) {
    const current = latest.get(row.identity);
    if (!current || (row.sequence ?? 0) > (current.sequence ?? 0)) latest.set(row.identity, row);
  }
  const superseded = new Set(
    [...latest.entries()]
      .filter(([, row]) => row.actionable === false)
      .map(([identity]) => identity),
  );
  if (superseded.size === 0) return entries;
  return entries.filter((entry) => !superseded.has(parsePostDispatchEvidenceEntry(entry).key));
}

/**
 * Append one post-dispatch evidence entry, evicting the OLDEST NON-PRIORITY
 * entry when the list would exceed `maxItems` (#1119). Priority = parsed
 * eventType is `review` / `review_comment` / `comment`: a human asking for
 * changes is actionable no matter what the PR head is, so an actionable
 * review must not be silently evicted in favor of a stale check — the exact
 * loss class #1119 exists to prevent. If every entry is priority, the
 * oldest priority entry is evicted (nothing better to drop).
 */
export function appendPostDispatchEvidenceEntry(values: string[], entry: string, maxItems: number): string[] {
  const next = values.includes(entry) ? values : [...values, entry];
  if (next.length <= maxItems) return next;
  const isPriority = (value: string) => {
    const { eventType } = parsePostDispatchEvidenceEntry(value);
    return eventType === "review" || eventType === "review_comment" || eventType === "comment";
  };
  const firstNonPriority = next.findIndex((value) => !isPriority(value));
  const evictIndex = firstNonPriority === -1 ? 0 : firstNonPriority;
  return [...next.slice(0, evictIndex), ...next.slice(evictIndex + 1)];
}

/**
 * Encode one post-dispatch evidence entry as `<evidenceKey>@<head>` (#1119):
 * `head` is the enqueue input's headSha (trimmed, verbatim) when present,
 * else the literal "unknown", so a check_run entry can later be revalidated
 * against the PR's current head at settlement time.
 *
 * Exact contract, honored by `parsePostDispatchEvidenceEntry`:
 * - the entry is split on the FIRST "@": an `@` inside the headSha (an
 *   unvalidated caller string) is part of the head half, not a separator;
 * - a head that is not git-shape (4-64 hex chars) reads back as "unknown" —
 *   so an `@`-bearing headSha degrades to an unknown head, whose entry stays
 *   actionable (conservative) instead of being revalidated against a
 *   fragment of the real head;
 * - the evidenceKey namespace is internal: an `@`-bearing key is not forged
 *   into an actionable check entry, because the event type comes from the
 *   part before the FIRST "@".
 */
export function encodePostDispatchEvidenceKey(evidenceKey: string, headSha: string | null | undefined): string {
  const head = typeof headSha === "string" && headSha.trim() ? headSha.trim() : "unknown";
  return `${evidenceKey}@${head}`;
}

/**
 * Parse one post-dispatch evidence entry back into { eventType, head }
 * (#1119): the entry is split on the FIRST "@" — `eventType` is the
 * substring before the FIRST ":" of the part before it, and `head` is the
 * substring after it. `head` is then sanitized to "unknown" unless it is
 * git-shape (`/^[0-9a-fA-F]{4,64}$/`): an invalid-shape head cannot be
 * revalidated, and "unknown" counts as actionable. An absent head reads
 * back as "unknown" — it was never recorded. Unknown event types are
 * non-actionable (fail-closed) in `hasActionablePostDispatchEvidence`.
 */
function parsePostDispatchEvidenceEntry(entry: string): { eventType: string; head: string; key: string } {
  const at = entry.indexOf("@");
  const keyPart = at >= 0 ? entry.slice(0, at) : entry;
  const headPart = at >= 0 ? entry.slice(at + 1) : "";
  const colon = keyPart.indexOf(":");
  const eventType = colon >= 0 ? keyPart.slice(0, colon) : keyPart;
  const head = /^[0-9a-fA-F]{4,64}$/.test(headPart) ? headPart : "unknown";
  return { eventType, head, key: keyPart };
}

/**
 * #1871: the reopen-decision context a FIXED settlement supplies to the
 * post-dispatch evidence gate. `candidatePublished` records that the settling
 * attempt's observed head advanced past the attempt's immutable baseline — the
 * attempt published a candidate. `authoritative` is the bounded forge read the
 * caller fetched OUTSIDE any transaction (null: not read or unreadable — the
 * review-owned wait proof is then unavailable and review entries keep the
 * #1119 as-is actionability). The same context feeds the wait RECORD: the
 * settlement writes `reviewWaitHeadSha` on the FIXED row only when the record
 * predicate below positively holds, and that record is the durable identity
 * the enqueue #940 tombstone net reads.
 */
export interface PostDispatchReopenContext {
  candidatePublished: boolean;
  authoritative: PullRequestReviewWaitState | null;
}

/** The ledger/entry event kinds that carry reviewer findings (#1871). */
const REVIEW_OR_COMMENT_EVENT_TYPES = new Set(["review", "review_comment", "comment"]);

/** Project one live forge review to the reconciliation's shape (#1871). */
function toLiveReview(review: PullRequestReview): ReviewEvidenceLiveReview {
  return {
    id: review.id == null ? "" : String(review.id),
    actorLogin: review.user,
    state: review.state,
    commitId: review.commitId,
    submittedAt: review.submittedAt,
  };
}

/**
 * Whether a post-dispatch entry's review is AUTHORITATIVELY consumed (#1871
 * review): its review identity matches a live review whose OWN owner submitted
 * a newer disposition-bearing review at the candidate head — the #1817
 * supersession convention, never head inequality. Only a `review` identity can
 * be matched: an inline thread (`review_comment`) or issue comment carries no
 * review the owner can withdraw with a later review, so it is never consumable
 * here and keeps reopening. Unreadable live reviews consume nothing.
 */
function entryReviewConsumed(
  entry: { eventType: string; key: string },
  liveReviews: readonly ReviewEvidenceLiveReview[],
  headSha: string,
): boolean {
  if (entry.eventType !== "review") return false;
  const objectId = identityObjectId(entry.key);
  if (!objectId) return false;
  const live = liveReviews.find((review) => review.id === objectId);
  if (!live || !live.actorLogin) return false;
  return supersededByOwnersLaterReview(live, liveReviews, headSha);
}

/**
 * The wait facts every proof shape shares (#1871): the settling attempt
 * published a candidate; the authoritative head is readable; an approval at
 * that head stands as the effective disposition (a configured reviewer's
 * newest disposition is an APPROVED review at that head with a valid #1833
 * zero-signal envelope; a current changes-request blocks); CI at that head is
 * green; and no review/comment entry names the current head or an unrecorded
 * head — feedback AT the candidate is new work. Every unproven fact reads
 * false: the proof fails closed and the entries keep their #1119 actionability.
 */
function reviewWaitFactsHold(
  parsed: ReadonlyArray<{ eventType: string; head: string; key: string }>,
  context: PostDispatchReopenContext | undefined,
): boolean {
  if (!context?.candidatePublished) return false;
  const authoritative = context.authoritative;
  if (!authoritative) return false;
  if (authoritative.approvalAtHead !== true) return false;
  if (authoritative.checkStatus !== "green") return false;
  const head = authoritative.headSha.toLowerCase();
  return !parsed.some(
    (entry) =>
      REVIEW_OR_COMMENT_EVENT_TYPES.has(entry.eventType) &&
      (entry.head === "unknown" || entry.head.toLowerCase() === head),
  );
}

/**
 * #1871: the review-owned wait proof. It suppresses post-dispatch
 * review/comment entries ONLY when every fact is positively proven:
 * - the shared wait facts (`reviewWaitFactsHold`);
 * - at least one review/comment entry exists to suppress;
 * - EVERY remaining entry is authoritatively consumed: its review is
 *   superseded by its owner's own later review at the candidate head (#1817
 *   convention). A head move alone proves nothing — a comment that first
 *   arrived after the hand-out may never have been seen by the worker, so
 *   head inequality is never consumption proof (#1871 review).
 * Every unproven fact keeps the entries actionable (#1119): the proof exists
 * to retire ADDRESSED feedback while the human re-review is pending, never to
 * silence a forge read failure or a fresh finding.
 */
function reviewWaitProofHolds(
  parsed: ReadonlyArray<{ eventType: string; head: string; key: string }>,
  context: PostDispatchReopenContext | undefined,
): boolean {
  if (!reviewWaitFactsHold(parsed, context)) return false;
  const authoritative = context?.authoritative;
  if (!authoritative) return false;
  const reviewEntries = parsed.filter((entry) =>
    REVIEW_OR_COMMENT_EVENT_TYPES.has(entry.eventType),
  );
  if (reviewEntries.length === 0) return false;
  const liveReviews = authoritative.reviews
    ? authoritative.reviews.map(toLiveReview)
    : null;
  if (!liveReviews) return false;
  return reviewEntries.every((entry) =>
    entryReviewConsumed(entry, liveReviews, authoritative.headSha),
  );
}

/**
 * #1871: the candidate head a FIXED settlement records as its review-owned
 * wait (`PrFixQueueItem.reviewWaitHeadSha`), or null when the record must not
 * be written. The record predicate is the shared wait facts PLUS authoritative
 * consumption of every recorded review/comment entry (vacuously true when none
 * exist — the #1866 shape, where the standing request predates the hand-out
 * and the wait retires the WORK, not the request). The enqueue #940 tombstone
 * net reads the record: a FIXED row whose head moved past its attempt baseline
 * is a trusted tombstone ONLY while the record names the observed head.
 */
export function reviewWaitRecordHead(
  entries: readonly string[],
  context: PostDispatchReopenContext | undefined,
): string | null {
  const parsed = entries.map((entry) => parsePostDispatchEvidenceEntry(entry));
  if (!reviewWaitFactsHold(parsed, context)) return null;
  const authoritative = context?.authoritative;
  if (!authoritative) return null;
  const reviewEntries = parsed.filter((entry) =>
    REVIEW_OR_COMMENT_EVENT_TYPES.has(entry.eventType),
  );
  if (reviewEntries.length > 0) {
    const liveReviews = authoritative.reviews
      ? authoritative.reviews.map(toLiveReview)
      : null;
    if (!liveReviews) return null;
    if (!reviewEntries.every((entry) => entryReviewConsumed(entry, liveReviews, authoritative.headSha))) {
      return null;
    }
  }
  return authoritative.headSha;
}

/** One recorded review-feedback ledger row as the re-derivation reads it (#1871). */
export interface RecordedReviewEvidenceRow {
  /** The ledger identity (the evidence key) the row records. */
  identity: string;
  kind: string;
  /** The head the observation recorded, or null when it never recorded one. */
  headSha: string | null;
  /** The ledger's stored actionability for the CURRENT version. */
  actionable: boolean;
  sequence: number;
}

/**
 * #1871: the review-feedback ledger rows the enqueue #940 net's wait
 * re-derivation reads: every recorded review / review_comment / comment row
 * (the kinds the net's review arm retires), WITH the recorded head — the
 * reconciliation reader (`readReviewEvidenceRows`) drops both the comment kind
 * and the head, and the re-derivation needs both. `null` head rows are kept
 * (an unrecorded head blocks the proof, fail closed).
 */
export async function readRecordedReviewEvidenceRows(
  tx: PrFixQueueClient,
  itemId: string,
): Promise<RecordedReviewEvidenceRow[]> {
  if (!tx.prFixEvidence) return [];
  const rows = await tx.prFixEvidence.findMany({
    where: { itemId, kind: { in: ["review", "review_comment", "comment"] } },
  });
  return (rows ?? [])
    .filter((row: any) =>
      REVIEW_OR_COMMENT_EVENT_TYPES.has(String(row.kind ?? "").trim().toLowerCase()),
    )
    .map((row: any) => ({
      identity: String(row.identity),
      kind: String(row.kind ?? ""),
      headSha: row.headSha == null ? null : String(row.headSha),
      // Only an explicit false clears: a missing flag reads as actionable.
      actionable: row.actionable !== false,
      sequence: Number(row.sequence),
    }));
}

/**
 * #1871: the review-wait RE-DERIVATION at the enqueue #940 net. The settlement
 * can record the wait only when the authoritative approval ALREADY stands at
 * settle time; when the approval follows the report (the ordinary ordering),
 * the row settles FIXED without a record and every sweep would otherwise
 * re-dispatch the addressed feedback — charging stagnation until the budget
 * parks it, the #1866 failure class. This re-evaluates the acceptance proof at
 * re-observation time, from the forge read the caller took OUTSIDE any
 * transaction, and returns the head the row should record
 * (`reviewWaitHeadSha`) — or null: the proof does not hold and the #940 reopen
 * stands exactly as before. Fail closed on every unproven fact:
 *
 * - the authoritative state is readable and its head IS the observed head (a
 *   head move between the read and the decision invalidates the proof);
 * - an approval at that head stands as the effective disposition
 *   (`approvalAtHead === true` — the per-reviewer derivation in
 *   `deriveApprovalAtHead`: a configured reviewer's newest disposition is a
 *   positively approving APPROVED review at that head; a current
 *   changes-request blocks, an older-head one does not);
 * - CI at that head is proven green;
 * - no recorded ACTIONABLE review-feedback ledger row names the observed head
 *   or an unrecorded head, and no post-dispatch entry (any kind) names the
 *   observed head or reads back "unknown" — feedback AT the candidate is new
 *   work the wait never retires. Non-actionable ledger rows are excluded by
 *   design: the approval itself is one (a record-only observation naming the
 *   candidate), and it is the acceptance the wait stands on, not feedback
 *   against it;
 * - every recorded post-dispatch review/comment entry is authoritatively
 *   consumed — the settlement record predicate's consumption proof, reused
 *   verbatim (a review superseded by its owner's own later review at the head;
 *   comments and inline threads are never consumable). Normally vacuous: an
 *   actionable post-dispatch entry reopens its row at settlement or on
 *   arrival, so a settled FIXED row carries none.
 *
 * Publication must match the candidate head, and each actionable version must
 * have been recorded by the time the completed attempt received its handout.
 */
export function reviewWaitRederivationHead(
  observedHead: string,
  recordedRows: readonly RecordedReviewEvidenceRow[],
  postDispatchEntries: readonly string[],
  authoritative: PullRequestReviewWaitState | null,
  completed: { headSha: string | null; watermark: number | null },
): string | null {
  if (authoritative?.approvalAtHead !== true || authoritative.checkStatus !== "green") return null;
  return coveredReviewCandidateHead(observedHead, recordedRows, postDispatchEntries, authoritative, completed);
}

export function coveredReviewCandidateHead(
  observedHead: string,
  recordedRows: readonly RecordedReviewEvidenceRow[],
  postDispatchEntries: readonly string[],
  authoritative: PullRequestReviewWaitState | null,
  completed: { headSha: string | null; watermark: number | null },
): string | null {
  if (!authoritative) return null;
  const head = authoritative.headSha.trim().toLowerCase();
  if (!head || head !== observedHead.trim().toLowerCase()) return null;
  if (completed.headSha !== head || completed.watermark == null || !Number.isInteger(completed.watermark)) return null;
  const liveReviews = authoritative.reviews?.map(toLiveReview);
  for (const row of recordedRows) {
    if (!row.actionable) continue;
    const rowHead = row.headSha == null ? "" : row.headSha.trim().toLowerCase();
    if (!rowHead || rowHead === head) return null;
    if (Number.isInteger(row.sequence) && row.sequence >= 1 && row.sequence <= completed.watermark) continue;
    if (!liveReviews || !entryReviewConsumed({ eventType: row.kind, key: row.identity }, liveReviews, head)) return null;
  }
  const parsed = postDispatchEntries.map((entry) => parsePostDispatchEvidenceEntry(entry));
  if (parsed.some((entry) => entry.head === "unknown" || entry.head.toLowerCase() === head)) return null;
  const reviewEntries = parsed.filter((entry) => REVIEW_OR_COMMENT_EVENT_TYPES.has(entry.eventType));
  if (reviewEntries.length > 0) {
    if (!liveReviews) return null;
    if (!reviewEntries.every((entry) => entryReviewConsumed(entry, liveReviews, authoritative.headSha))) {
      return null;
    }
  }
  return authoritative.headSha;
}

/**
 * #1871: the deterministic audit reason for an enqueue that RE-DERIVED the
 * review-owned wait at the #940 net (the approval followed the report and the
 * re-observation re-earned the record). Null when no re-derivation happened.
 * Pure: mirrors the re-derivation proof, no reads.
 */
export function describeReviewWaitRederivation(head: string | null): string | null {
  if (!head) return null;
  return `Re-derived review-owned wait (#1871): the re-detected review evidence is a replay of the recorded version, and the authoritative read now shows an approval at head ${head} standing as the effective disposition with proven-green CI and no recorded feedback naming it. The FIXED tombstone re-earns the wait at this head (reviewWaitHeadSha=${head}), so the addressed feedback does not re-dispatch while re-review is pending; a genuinely new finding, a failing check, a changes-request at the head, or a head move past the record reopens work.`;
}

/**
 * #1871 review: the deterministic audit reason for an enqueue that RETIRED a
 * dispatchable review-feedback row on the re-derivation proof — the #940 net
 * reopened the row before the approval arrived, and the approval now stands at
 * the observed head. Null when no retirement happened. Pure: mirrors the
 * re-derivation proof, no reads.
 */
export function describeReviewWaitRetirement(head: string | null): string | null {
  if (!head) return null;
  return `Retired dispatchable review-feedback row (#1871): the row was reopened before the approval arrived; the authoritative read now shows an approval at head ${head} standing as the effective disposition with proven-green CI and no recorded feedback naming it. The row settles FIXED and records the wait (reviewWaitHeadSha=${head}) on the same guarded write, so the addressed feedback is never handed out again while re-review is pending; a genuinely new finding, a failing check, a changes-request at the head, or a head move past the record reopens work.`;
}

/**
 * #1871: the deterministic audit reason for a settlement that recorded a
 * review-owned wait. Null when the record predicate does not hold (the caller
 * keeps the #1119 canned note for every other no-reopen shape). Pure: mirrors
 * the gate's proof, no reads.
 */
export function describeReviewWaitSuppression(
  entries: readonly string[],
  context: PostDispatchReopenContext | undefined,
): string | null {
  const head = reviewWaitRecordHead(entries, context);
  if (!head) return null;
  const reviewEntries = entries.filter((entry) =>
    REVIEW_OR_COMMENT_EVENT_TYPES.has(parsePostDispatchEvidenceEntry(entry).eventType),
  );
  const retired =
    reviewEntries.length === 0
      ? "no review/comment feedback names the candidate"
      : `no review/comment entry names the candidate and every recorded review entry is authoritatively superseded by its owner's own later review at that head, so the ${reviewEntries.length} recorded entr${reviewEntries.length === 1 ? "y" : "ies"} do not reopen it`;
  return `Review-owned wait (#1871): the attempt published a candidate at head ${head}; the authoritative review decision is APPROVED with green CI, ${retired}. The row records the wait (reviewWaitHeadSha=${head}), so re-detected known evidence does not re-dispatch addressed feedback. Dispatch is intentionally not re-dispatching addressed feedback; a human re-review is the authoritative disposition — genuinely new actionable review feedback, comments at the candidate, or failing required checks reopen work at the current head.`;
}

/**
 * Whether any recorded post-dispatch evidence entry is ACTIONABLE for the
 * current PR state, i.e. would justify reopening a settlement as a fresh
 * attempt (#1119, per the #1124 review):
 *
 * - review / review_comment / comment entries are actionable as-is: a human
 *   asking for changes is actionable no matter what the PR head is, so this
 *   is a short-circuit with NO GitHub call (checked first, so a mixed list
 *   with a check entry listed before the review still skips the fetch).
 *   #1871 refines the short-circuit ONLY when the caller supplies a
 *   `PostDispatchReopenContext`: a published candidate plus a positively
 *   proven APPROVED + green authoritative head retires older review/comment
 *   entries into the review-owned wait ONLY when every entry is also
 *   authoritatively consumed (its review superseded by its owner's own later
 *   review at the candidate head) — head inequality alone is never consumption
 *   proof (#1871 review); see `reviewWaitProofHolds`. Without a context the
 *   as-is actionability is unchanged.
 * - a check_run entry is actionable only when its recorded head is "unknown"
 *   (the check ran on a head we never recorded) or equals the PR's current
 *   head (fetched ONCE, shared by all check entries; the context's
 *   authoritative head, when present, replaces the fetch). A failing check on
 *   a superseded head is stale — the worker already pushed past it. An
 *   unavailable head (fetchPullRequestHeadSha RETURNS null on unreachable
 *   GitHub / unknown shape / deleted PR, and THROWS only in genuinely
 *   unexpected cases) counts the entry as ACTIONABLE (conservative): missing
 *   a reopen silently absorbs the evidence — the exact #1119 bug class —
 *   while a false reopen is cheap, because a merged/deleted PR is reaped to
 *   STALE by the reconcile pass before a worker wastes a run on it.
 * - anything else (merge_state, merge_conflict, unknown) is not actionable.
 *
 * Empty list → false.
 */
export async function hasActionablePostDispatchEvidence(
  entries: string[],
  repo: string,
  pr: number,
  context?: PostDispatchReopenContext,
): Promise<boolean> {
  if (entries.length === 0) return false;
  const parsed = entries.map((entry) => parsePostDispatchEvidenceEntry(entry));

  // Without a context the #1119 review short-circuit stands exactly as before
  // (no GitHub call for a review-bearing list).
  const reviewEntries = parsed.filter((entry) =>
    REVIEW_OR_COMMENT_EVENT_TYPES.has(entry.eventType),
  );
  if (!context && reviewEntries.length > 0) return true;

  // Check entries keep the #1119 head rule FIRST when a context is supplied: a
  // failing required check at the current head (or an unverifiable one) is new
  // work the review-owned wait never suppresses, whatever the review side
  // proves (#1871).
  let currentHead: string | null | undefined = context?.authoritative?.headSha;
  for (const { eventType, head } of parsed) {
    if (eventType !== "check_run") continue;
    if (head === "unknown") return true;
    if (currentHead === undefined) {
      try {
        currentHead = await fetchPullRequestHeadSha(repo, pr);
      } catch (error) {
        console.warn(`[pr-fix-queue] post-dispatch head check failed for ${repo}#${pr}:`, error instanceof Error ? error.message : error);
        return true;
      }
    }
    // null = GitHub unreachable / shape unknown / PR deleted: cannot prove
    // the recorded head is superseded, so treat as actionable (#1119).
    if (currentHead === null) return true;
    if (head === currentHead) return true;
  }

  if (reviewEntries.length === 0) return false;

  // #1871: the review-owned wait. Older review/comment entries do not reopen a
  // settlement whose attempt published a candidate the forge positively accepts
  // (APPROVED + green CI at the current head) AND whose every recorded entry is
  // authoritatively consumed (superseded by its owner's own later review at the
  // candidate head — never head inequality alone). Every other shape keeps the
  // #1119 as-is actionability.
  if (reviewWaitProofHolds(parsed, context)) return false;
  return true;
}

/**
 * Build the surfacing context for a BLOCKED/PARKED item from data Dispatch
 * actually has: the item's worker-execution count (`fixAttempts`), its feedback
 * (the latest is the best available last-attempt context) and its history rows.
 * All fields are optional/fallback-safe so historical rows and old callers
 * still surface something useful. Never throws.
 *
 * Metrics truthfulness (#1218): `workerExecutions` is the dispatchable attempt
 * count and `enqueueRows` is the enqueue/evidence row count; the enqueue count
 * is deliberately NOT emitted as `totalAttempts`.
 */
export async function buildPrFixBlockedContext(
  client: PrFixQueueClient,
  item: { repo: string; pr: number; feedback?: string[] | null; fixAttempts?: number | null; stagnationCount?: number | null; staleDisposition?: boolean | null },
): Promise<import("../pr-fix-surfacing").PrFixSurfaceContext> {
  const context: import("../pr-fix-surfacing").PrFixSurfaceContext = {};

  // #1253: surface the stale-disposition flag when it is set — fresh
  // actionable evidence arrived while the item sat in a hold evidence must
  // not override. Read-only hint; never reopens anything.
  if (item.staleDisposition === true) context.staleDisposition = true;

  const feedback = Array.isArray(item.feedback) ? item.feedback : [];

  const links: string[] = [];
  let lastAttemptSummary: string | null = null;
  for (const entry of feedback) {
    if (!entry) continue;
    lastAttemptSummary = entry;
    const urls = extractUrlsFromTextSafe(entry);
    for (const u of urls) if (!links.includes(u)) links.push(u);
  }
  if (links.length > 0) context.failingRunLinks = links;
  if (lastAttemptSummary) context.lastAttemptSummary = lastAttemptSummary;

  // Worker executions are the real attempt count; report them explicitly, never as the
  // enqueue row count (#1218). The consecutive-stagnation count (#1543) rides
  // alongside so operators can tell a long-but-healthy loop from a stuck one.
  if (typeof item.fixAttempts === "number") context.workerExecutions = item.fixAttempts;
  else context.workerExecutions = null;
  if (typeof item.stagnationCount === "number") context.stagnationCount = item.stagnationCount;

  // Enqueue rows grouped by lane, plus the final failure signature from the
  // latest BLOCKED or PARKED tombstone note. Historical rows without a lane are
  // counted under "unknown".
  try {
    if (client.prFixHistory?.findMany) {
      const history = await client.prFixHistory.findMany({
        where: { item: { repo: item.repo, pr: item.pr } },
        orderBy: { at: "desc" },
      });

      const attemptsByLane: Record<string, number> = {};
      let enqueueCount = 0;
      for (const h of history) {
        if (h.action !== "enqueue") continue;
        enqueueCount += 1;
        const lane = laneLabel(h.lane);
        attemptsByLane[lane] = (attemptsByLane[lane] ?? 0) + 1;
      }
      context.enqueueRows = enqueueCount;
      if (Object.keys(attemptsByLane).length > 0) context.attemptsByLane = attemptsByLane;

      const terminal = history.find(
        (h) => h.action === "mark" && (h.status === "BLOCKED" || h.status === "PARKED") && h.note,
      );
      if (terminal?.note) context.finalFailureSignature = terminal.note;
    }
  } catch {
    // Failure to load history is non-fatal; we still surface with the rest.
  }

  return context;
}

function extractUrlsFromTextSafe(text: string): string[] {
  try {
    return extractUrlsFromText(text);
  } catch {
    return [];
  }
}
