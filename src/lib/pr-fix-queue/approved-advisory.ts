/**
 * Approved-advisory suppression (#1901): the operator-configurable gate that
 * keeps advisory-only reviewer findings on an approved current head from
 * becoming dispatchable fix work.
 *
 * The queue admitted findings by counting items and obligations and never
 * read the verdict, so an authoritative approval of the current head did not
 * stop an advisory `Info` finding from enqueuing a coder — a human approval
 * and an approve-with-findings review both left QUEUED rows on heads the
 * reviewers had approved.
 *
 * The gate rides the existing observation and recovery surfaces: admission
 * (PR follow-up ingestion) consults it before enqueueing review-surface work,
 * and both hand-out surfaces consult it before dispatching a REVIEW_FEEDBACK
 * row — the next-task hand-out (first hand-out) and the stale hand-out
 * reclaimer (re-dispatch). Both fail open: an unreadable forge, an unbound
 * head, or an evidence shape that cannot PROVE every outstanding item is
 * informational never suppresses — it dispatches exactly as before.
 */

import {
  isReviewerIdentity,
  parseAiReviewerFindings,
  parseReviewerHandoff,
  parseReviewerHandoffBlock,
  type AiReviewerPayload,
  type ReviewerHandoffSummary,
} from "@/lib/reviewer-observation";
import { isNewerReview, type ReviewEvidenceLiveReview } from "./review-reconciliation";

/**
 * `DISPATCH_APPROVED_ADVISORY_MODE` — global mode for advisory suppression.
 * `work` (default, and every unrecognized value): current behavior, advisory
 * findings dispatch as before. `hold`: advisory-only findings under an
 * authoritative approval of the exact current head are recorded as a
 * non-dispatchable disposition instead of enqueued.
 */
export type ApprovedAdvisoryMode = "work" | "hold";

export function approvedAdvisoryMode(): ApprovedAdvisoryMode {
  const raw = (process.env.DISPATCH_APPROVED_ADVISORY_MODE ?? "").trim().toLowerCase();
  return raw === "hold" ? "hold" : "work";
}

/**
 * The severity vocabulary below the mandatory line: `major` and `blocker`
 * items stay dispatchable under any setting; anything outside the closed
 * handoff vocabulary is not proof of advisory work.
 */
const INFORMATIONAL_SEVERITIES = new Set(["info", "minor"]);

const UNPROVEN: AdvisoryEvidenceProof = { proven: false, advisory: false };

/** Whether the machine surface proved every outstanding item is informational. */
export interface AdvisoryEvidenceProof {
  /** True only when a machine surface names the severity of EVERY outstanding item. */
  proven: boolean;
  /** True when the proven items are all informational and no PR-owned obligation is unmet. */
  advisory: boolean;
}

/** The approval facts the live forge reviews carry about one observed head. */
export interface AdvisoryApprovalFacts {
  /** An authoritative APPROVED review is bound to the exact observed head. */
  approvedOnCurrentHead: boolean;
  /** A user's latest affirmative review is still CHANGES_REQUESTED. */
  standingChangesRequested: boolean;
}

export interface ApprovedAdvisoryDecision {
  hold: boolean;
  /** Audit-stable reason code; `approved_advisory_hold` only when `hold`. */
  reason: string;
}

/**
 * Derive the approval facts from the PR's live reviews. Only affirmative
 * dispositions (APPROVED, CHANGES_REQUESTED) participate in the
 * latest-per-reviewer convention — a PENDING draft, a COMMENTED-only review,
 * and a dismissed re-review are not dispositions and never withdraw or carry
 * a request (#1817). The approval binds the exact head: a review whose
 * `commit_id` is absent or names another head proves nothing about the
 * observed head, so a push to a new head invalidates the suppression.
 * `null` reviews (unreadable forge) yields no facts — the caller fails open.
 */
export function deriveAdvisoryApproval(
  reviews: readonly ReviewEvidenceLiveReview[] | null | undefined,
  headSha: string | null | undefined,
): AdvisoryApprovalFacts | null {
  if (!reviews) return null;
  const head = (headSha ?? "").trim().toLowerCase();
  if (!head) return null;
  const latestByUser = new Map<string, ReviewEvidenceLiveReview>();
  for (const review of reviews) {
    const login = review.actorLogin?.trim();
    if (!login) continue;
    const state = (review.state ?? "").trim().toUpperCase();
    if (state !== "APPROVED" && state !== "CHANGES_REQUESTED") continue;
    const key = login.toLowerCase();
    const prev = latestByUser.get(key);
    if (!prev || isNewerReview(review, prev)) latestByUser.set(key, review);
  }
  let approvedOnCurrentHead = false;
  let standingChangesRequested = false;
  for (const review of latestByUser.values()) {
    if ((review.state ?? "").trim().toUpperCase() === "APPROVED") {
      if ((review.commitId ?? "").trim().toLowerCase() === head) approvedOnCurrentHead = true;
    } else {
      standingChangesRequested = true;
    }
  }
  return { approvedOnCurrentHead, standingChangesRequested };
}

/**
 * Proof from a parsed handoff envelope: a truncated list hides the unlisted
 * items' severities (no proof), an unmet PR-owned obligation or an unresolved
 * required check / requirement stays mandatory under any setting, and a
 * blocking verdict is the reviewer asking for changes — never advisory.
 */
export function handoffAdvisoryProof(summary: ReviewerHandoffSummary | null | undefined): AdvisoryEvidenceProof {
  if (!summary) return UNPROVEN;
  if (summary.itemsTotal != null && summary.itemsTotal > summary.items) return UNPROVEN;
  if (summary.obligationsTotal != null && summary.obligationsTotal > summary.obligations) return UNPROVEN;
  const verdict = summary.verdict.trim().toLowerCase();
  if (verdict === "request_changes" || verdict === "changes_requested") return { proven: true, advisory: false };
  if (summary.obligations > 0) return { proven: true, advisory: false };
  if (summary.unresolvedRequiredChecks || summary.unresolvedRequirementIds) return { proven: true, advisory: false };
  for (const severity of summary.itemSeverities) {
    if (!INFORMATIONAL_SEVERITIES.has(severity.trim().toLowerCase())) return { proven: true, advisory: false };
  }
  return { proven: true, advisory: true };
}

/**
 * Proof from an `ai-pr-reviewer:` payload (the inline-finding surface): every
 * listed finding must carry a severity in the informational vocabulary. A
 * finding without a severity is never weighted as advisory — prose labels
 * alone are not machine authority (#1833).
 */
export function aiFindingsAdvisoryProof(payload: AiReviewerPayload | null | undefined): AdvisoryEvidenceProof {
  if (!payload) return UNPROVEN;
  const findings = payload.open_findings;
  if (!Array.isArray(findings)) return UNPROVEN;
  for (const finding of findings) {
    const severity = typeof finding.severity === "string" ? finding.severity.trim().toLowerCase() : "";
    if (!severity) return UNPROVEN;
    if (!INFORMATIONAL_SEVERITIES.has(severity)) return { proven: true, advisory: false };
  }
  return { proven: true, advisory: true };
}

/**
 * The machine-surface outcome of one body against the bound head. A body with
 * no machine surface at all is unweighted content — its findings cannot be
 * weighted — so the set fails open to dispatch; an envelope naming another head
 * is not about the observed head and decides nothing (skip).
 */
type BodySurfaceOutcome =
  | { kind: "contribute"; proof: AdvisoryEvidenceProof }
  | { kind: "skip" }
  | { kind: "unproven" };

function bodyMachineSurfaceProof(body: string, bound: string): BodySurfaceOutcome {
  const block = parseReviewerHandoffBlock(body);
  if (block.status === "ok") {
    const parsed = parseReviewerHandoff(block.payload);
    if (!parsed.ok) return { kind: "unproven" };
    if (bound && parsed.doc.head_sha.trim().toLowerCase() !== bound) return { kind: "skip" };
    return { kind: "contribute", proof: handoffAdvisoryProof(parsed.doc) };
  }
  if (block.status === "malformed_fence") return { kind: "unproven" };
  const payload = parseAiReviewerFindings(body);
  if (payload) return { kind: "contribute", proof: aiFindingsAdvisoryProof(payload) };
  return { kind: "unproven" };
}

/**
 * The proof one or more body texts carry, with the caller's publisher check
 * already applied (the admission gate verifies `isReviewerIdentity` before it
 * calls). EVERY body contributes: a REVIEW_FEEDBACK row accumulates one body
 * per observation, so the set is advisory only when every machine surface in it
 * proves advisory-only. A valid handoff envelope bound to `boundHeadSha`
 * contributes its proof and the scan continues — a later body can still carry a
 * mandatory or unweighted finding; an envelope naming another head is not about
 * the observed head and decides nothing; an intended-but-refused envelope
 * (malformed fence or rejected document) proves nothing; with no envelope,
 * every `ai-pr-reviewer:` payload must prove advisory. A non-empty body with no
 * machine surface at all proves nothing — its findings cannot be weighted — so
 * the set is unproven.
 */
export function approvedAdvisoryProofFromBodies(
  bodies: readonly (string | null | undefined)[],
  boundHeadSha?: string | null,
): AdvisoryEvidenceProof {
  const bound = (boundHeadSha ?? "").trim().toLowerCase();
  let sawMachineProof = false;
  for (const body of bodies) {
    if (!body || !body.trim()) continue;
    const outcome = bodyMachineSurfaceProof(body, bound);
    if (outcome.kind === "unproven") return UNPROVEN;
    if (outcome.kind === "skip") continue;
    if (!outcome.proof.advisory) return outcome.proof;
    sawMachineProof = true;
  }
  return sawMachineProof ? { proven: true, advisory: true } : UNPROVEN;
}

/**
 * The recovery-surface proof (#1901): the same fold, but EVERY body must also
 * carry a recorded publisher that is a configured reviewer identity. The stored
 * feedback of a row accumulates bodies from any observation source, and a
 * machine surface is suppression authority only from a configured reviewer
 * publisher (#1833) — a look-alike payload posted by anyone else must never
 * weight the set. An unrecorded or foreign publisher (including a legacy row's
 * missing provenance) makes the set unprovable, so the gate fails open to
 * dispatch exactly as before.
 */
export function approvedAdvisoryProofFromPublishedBodies(
  bodies: readonly (string | null | undefined)[],
  publishers: readonly (string | null | undefined)[],
  boundHeadSha?: string | null,
): AdvisoryEvidenceProof {
  const bound = (boundHeadSha ?? "").trim().toLowerCase();
  let sawMachineProof = false;
  for (let index = 0; index < bodies.length; index++) {
    const body = bodies[index];
    if (!body || !body.trim()) continue;
    if (!isReviewerIdentity(publishers[index])) return UNPROVEN;
    const outcome = bodyMachineSurfaceProof(body, bound);
    if (outcome.kind === "unproven") return UNPROVEN;
    if (outcome.kind === "skip") continue;
    if (!outcome.proof.advisory) return outcome.proof;
    sawMachineProof = true;
  }
  return sawMachineProof ? { proven: true, advisory: true } : UNPROVEN;
}

/** The proof one event body carries (a single-text convenience). */
export function approvedAdvisoryProofFromBody(
  body: string | null | undefined,
  boundHeadSha?: string | null,
): AdvisoryEvidenceProof {
  return approvedAdvisoryProofFromBodies([body], boundHeadSha);
}

/**
 * The one decision both surfaces ride. Suppression requires positive evidence
 * on every arm: hold mode, an approval bound to the exact head, no standing
 * change request, and a proven advisory-only evidence set. Every unproven
 * arm fails open to dispatch.
 */
export function decideApprovedAdvisoryHold(input: {
  mode: ApprovedAdvisoryMode;
  approval: AdvisoryApprovalFacts | null;
  proof: AdvisoryEvidenceProof;
  /** A CHANGES_REQUESTED review event is itself a standing change request. */
  eventStandingChangesRequested?: boolean;
}): ApprovedAdvisoryDecision {
  if (input.mode !== "hold") return { hold: false, reason: "mode_work" };
  if (input.eventStandingChangesRequested) return { hold: false, reason: "event_change_request" };
  if (!input.approval) return { hold: false, reason: "approval_unavailable" };
  if (!input.approval.approvedOnCurrentHead) return { hold: false, reason: "no_current_head_approval" };
  if (input.approval.standingChangesRequested) return { hold: false, reason: "standing_change_request" };
  if (!input.proof.proven) return { hold: false, reason: "advisory_unproven" };
  if (!input.proof.advisory) return { hold: false, reason: "mandatory_work" };
  return { hold: true, reason: "approved_advisory_hold" };
}