// @vitest-environment node
// #1922: the successor evidence reconciliation. Before a successor PR-fix
// attempt is granted, Dispatch reconciles the row's RECORDED evidence against
// the LIVE forge state and issues the attempt on the verified head.
//
// The bug it closes: a successor attempt was issued with the previous
// attempt's commit as its baseline and with a review snapshot that did not
// contain the reviewer's CHANGES_REQUESTED review at all — so the new worker
// repeated the previous worker's work, and a worker that pushed NOTHING still
// passed the FIXED publication guard (which compares the live head against the
// attempt baseline).
import { describe, it, expect, vi, beforeEach } from "vitest";

const { mocks } = vi.hoisted(() => ({
  mocks: {
    headSha: vi.fn(),
    reviews: vi.fn(),
    reviewComments: vi.fn(),
    threadStates: vi.fn(),
    detail: vi.fn(),
  },
}));

vi.mock("@/lib/github-prs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/github-prs")>();
  return {
    ...actual,
    fetchPullRequestHeadSha: mocks.headSha,
    fetchPullRequestReviews: mocks.reviews,
    fetchPullRequestReviewComments: mocks.reviewComments,
    fetchPullRequestReviewThreadStates: mocks.threadStates,
    fetchPullRequestDetail: mocks.detail,
  };
});

import {
  decideSuccessorReconciliation,
  reconcileSuccessorEvidence,
  type SuccessorReconciliationInput,
} from "./pr-fix-queue/successor-reconciliation";
import type { ReviewEvidenceLedgerIdentity } from "./pr-fix-queue/review-reconciliation";

const LIVE_HEAD = "46c3e2764d9b3f1a2c4e5f60718293a4b5c6d7e8";
const OLD_HEAD = "e4593829b1c2d3e4f5061728394a5b6c7d8e9f01";

function ledgerRow(identity: string, actionable = true, version = ""): ReviewEvidenceLedgerIdentity {
  return { identity, kind: "review", actionable, version };
}

function liveReview(overrides: Record<string, unknown> = {}) {
  return {
    id: "6447585454",
    actorLogin: "reviewer",
    state: "CHANGES_REQUESTED",
    commitId: LIVE_HEAD,
    submittedAt: "2026-10-08T10:00:00Z",
    body: "Please fix the flaky test",
    ...overrides,
  };
}

/** An inline review comment from a reviewer other than the PR author. */
function inlineComment(overrides: Record<string, unknown> = {}) {
  return {
    id: "500",
    actorLogin: "reviewer",
    body: "Anchor this finding on the exact line",
    path: "src/flaky.ts",
    line: 42,
    ...overrides,
  };
}

/** A thread-state map placing every listed comment id in an open thread. */
function openThreads(...ids: string[]) {
  return new Map(ids.map((id) => [id, { resolved: false, outdated: false }]));
}

function input(overrides: Partial<SuccessorReconciliationInput> = {}): SuccessorReconciliationInput {
  return {
    recordedHeadSha: OLD_HEAD,
    attemptHeadSha: OLD_HEAD,
    recordedFeedback: [],
    recordedReviews: [],
    reviewDriven: false,
    liveHeadSha: LIVE_HEAD,
    liveReviews: [],
    prAuthorLogin: "pr-author",
    liveInlineComments: [],
    liveThreadStates: new Map(),
    ...overrides,
  };
}

/** A queue client whose durable review-evidence ledger holds `rows`. */
function makeClient(rows: unknown[] = []): any {
  return {
    prFixEvidence: {
      findMany: async () => rows,
    },
  };
}

describe("decideSuccessorReconciliation (#1922)", () => {
  it("issues on the verified head when the recorded baseline is behind the live head", () => {
    const decision = decideSuccessorReconciliation(
      input({
        recordedFeedback: ["update the tests"],
        liveReviews: [liveReview()],
      }),
    );

    expect(decision.outcome).toBe("issue");
    expect(decision.staleBaseline, "the recorded baseline is behind the live head").toBe(true);
    expect(decision.verifiedHeadSha).toBe(LIVE_HEAD);
    expect(decision.additionalFindings).toHaveLength(1);
    expect(decision.additionalFindings[0]).toContain("6447585454");
    expect(decision.additionalFindings[0]).toContain("Please fix the flaky test");
    expect(decision.findings).toContain("update the tests");
    expect(decision.findings).toContain(decision.additionalFindings[0]);
  });

  it("carries a live review the ledger never recorded into the findings", () => {
    const decision = decideSuccessorReconciliation(
      input({
        recordedReviews: [ledgerRow("review:acme/widgets#7:100")],
        liveReviews: [liveReview()],
      }),
    );

    expect(decision.outcome).toBe("issue");
    expect(decision.additionalFindings).toHaveLength(1);
    expect(decision.findings).toContain(
      "Review 6447585454 requested changes on 46c3e2764d9b3f1a2c4e5f60718293a4b5c6d7e8 by reviewer: Please fix the flaky test",
    );
  });

  it("disposes the row when the reviewer's own newer approval withdraws the recorded request", () => {
    const decision = decideSuccessorReconciliation(
      input({
        reviewDriven: true,
        recordedReviews: [ledgerRow("review:acme/widgets#7:6447585454")],
        liveReviews: [
          liveReview(),
          liveReview({
            id: "6447585455",
            state: "APPROVED",
            submittedAt: "2026-10-08T11:00:00Z",
          }),
        ],
      }),
    );

    expect(decision.outcome, "nothing remains to fix at the verified head").toBe("dispose");
    expect(decision.additionalFindings).toEqual([]);
    expect(decision.findings).toEqual([]);
  });

  it("does not re-add a review the ledger already recorded, nor duplicate a repeated body", () => {
    const decision = decideSuccessorReconciliation(
      input({
        recordedFeedback: ["Please fix the flaky test", "Please fix the flaky test"],
        recordedReviews: [ledgerRow("review:acme/widgets#7:6447585454")],
        liveReviews: [liveReview()],
      }),
    );

    expect(decision.additionalFindings, "the recorded review is not re-added").toEqual([]);
    expect(decision.findings, "the repeated body is not duplicated").toEqual(["Please fix the flaky test"]);
  });

  it("#1922 review: a COMMENTED review from a configured reviewer with current-head machine findings is outstanding", () => {
    // Ingestion treats a configured reviewer's current-head machine findings
    // in a COMMENTED review as actionable (the handoff envelope carries
    // PR-owned signals). The live scan must reuse the same classification or
    // such a review would be omitted from the hand-out.
    process.env.PR_REVIEWER_IDENTITIES = "ai-reviewer";
    try {
      const decision = decideSuccessorReconciliation(
        input({
          liveReviews: [
            liveReview({
              id: "300",
              actorLogin: "ai-reviewer",
              state: "COMMENTED",
              body: "<!-- ai-pr-reviewer-handoff:v1 -->\n```json\n{\"schema\":\"review-handoff/v1\",\"review_id\":\"r1\",\"head_sha\":\"" + LIVE_HEAD + "\",\"verdict\":\"request_changes\",\"review_result\":\"issues\",\"required_checks\":\"\",\"items\":[{\"severity\":\"major\",\"message\":\"Fix the flaky test\"}]}\n```",
            }),
          ],
        }),
      );

      expect(decision.outcome).toBe("issue");
      expect(decision.additionalFindings).toHaveLength(1);
      expect(decision.additionalFindings[0]).toContain("300");
    } finally {
      delete process.env.PR_REVIEWER_IDENTITIES;
    }
  });

  it("#1922 review: a COMMENTED review from an unconfigured reviewer is not outstanding", () => {
    process.env.PR_REVIEWER_IDENTITIES = "ai-reviewer";
    try {
      const decision = decideSuccessorReconciliation(
        input({
          liveReviews: [
            liveReview({
              id: "301",
              actorLogin: "someone-else",
              state: "COMMENTED",
              body: "just a comment",
            }),
          ],
        }),
      );

      expect(decision.additionalFindings).toHaveLength(0);
    } finally {
      delete process.env.PR_REVIEWER_IDENTITIES;
    }
  });

  it("#1922 review: a machine-surface COMMENTED review superseded by a later approval is not outstanding", () => {
    process.env.PR_REVIEWER_IDENTITIES = "ai-reviewer";
    try {
      const decision = decideSuccessorReconciliation(
        input({
          liveReviews: [
            liveReview({
              id: "300",
              actorLogin: "ai-reviewer",
              state: "COMMENTED",
              submittedAt: "2026-10-08T10:00:00Z",
              body: "<!-- ai-pr-reviewer-handoff:v1 -->\n```json\n{\"schema\":\"review-handoff/v1\",\"review_id\":\"r1\",\"head_sha\":\"" + LIVE_HEAD + "\",\"verdict\":\"request_changes\",\"review_result\":\"issues\",\"required_checks\":\"\",\"items\":[{\"severity\":\"major\",\"message\":\"Fix the flaky test\"}]}\n```",
            }),
            liveReview({
              id: "301",
              actorLogin: "ai-reviewer",
              state: "APPROVED",
              submittedAt: "2026-10-08T11:00:00Z",
            }),
          ],
        }),
      );

      expect(decision.additionalFindings).toHaveLength(0);
    } finally {
      delete process.env.PR_REVIEWER_IDENTITIES;
    }
  });

  it("#1922 review: a DISMISSED configured-reviewer review is not outstanding even with machine findings", () => {
    // Ingestion withdraws DISMISSED reviews before consulting the machine
    // surface. The live scan must do the same.
    process.env.PR_REVIEWER_IDENTITIES = "ai-reviewer";
    try {
      const decision = decideSuccessorReconciliation(
        input({
          liveReviews: [
            liveReview({
              id: "302",
              actorLogin: "ai-reviewer",
              state: "DISMISSED",
              body: "<!-- ai-pr-reviewer-handoff:v1 -->\n```json\n{\"schema\":\"review-handoff/v1\",\"review_id\":\"r1\",\"head_sha\":\"" + LIVE_HEAD + "\",\"verdict\":\"request_changes\",\"review_result\":\"issues\",\"required_checks\":\"\",\"items\":[{\"severity\":\"major\",\"message\":\"Fix the flaky test\"}]}\n```",
            }),
          ],
        }),
      );

      expect(decision.additionalFindings).toHaveLength(0);
    } finally {
      delete process.env.PR_REVIEWER_IDENTITIES;
    }
  });

  it("#1922 review: a PENDING configured-reviewer review is not outstanding", () => {
    process.env.PR_REVIEWER_IDENTITIES = "ai-reviewer";
    try {
      const decision = decideSuccessorReconciliation(
        input({
          liveReviews: [
            liveReview({
              id: "303",
              actorLogin: "ai-reviewer",
              state: "PENDING",
              body: "<!-- ai-pr-reviewer-handoff:v1 -->\n```json\n{\"schema\":\"review-handoff/v1\",\"review_id\":\"r1\",\"head_sha\":\"" + LIVE_HEAD + "\",\"verdict\":\"request_changes\",\"review_result\":\"issues\",\"required_checks\":\"\",\"items\":[{\"severity\":\"major\",\"message\":\"Fix the flaky test\"}]}\n```",
            }),
          ],
        }),
      );

      expect(decision.additionalFindings).toHaveLength(0);
    } finally {
      delete process.env.PR_REVIEWER_IDENTITIES;
    }
  });

  it("#1922 review: an outstanding review whose body was evicted from feedback is re-added despite the ledger ID", () => {
    // Enqueue caps stored feedback at 12 entries. A review whose body was
    // evicted is still outstanding, and its ledger ID must not suppress
    // re-adding the finding — the worker would otherwise receive no copy.
    const decision = decideSuccessorReconciliation(
      input({
        recordedFeedback: ["some newer feedback that evicted the review body"],
        recordedReviews: [ledgerRow("review:acme/widgets#7:6447585454", true, "state=changes_requested|commit=abc")],
        liveReviews: [liveReview()],
      }),
    );

    expect(decision.additionalFindings, "the evicted review body is re-added").toHaveLength(1);
    expect(decision.additionalFindings[0]).toContain("Please fix the flaky test");
  });

  it("#1922 review: an outstanding review whose body is still in feedback is not re-added", () => {
    const decision = decideSuccessorReconciliation(
      input({
        recordedFeedback: ["Please fix the flaky test"],
        recordedReviews: [ledgerRow("review:acme/widgets#7:6447585454", true, "state=changes_requested|commit=abc")],
        liveReviews: [liveReview()],
      }),
    );

    expect(decision.additionalFindings, "the recorded body covers the finding").toHaveLength(0);
  });

  it("defers when the live head is unreadable", () => {
    const decision = decideSuccessorReconciliation(input({ liveHeadSha: null }));

    expect(decision.outcome).toBe("defer");
    expect(decision.reason).toContain("head");
    expect(decision.verifiedHeadSha).toBeNull();
  });

  it("defers when the live review evidence is unreadable", () => {
    const decision = decideSuccessorReconciliation(input({ liveReviews: null }));

    expect(decision.outcome).toBe("defer");
    expect(decision.reason).toContain("review");
  });

  it("never disposes a row whose recorded finding could not be evaluated", () => {
    // An identity that names no forge object id cannot be matched to a live
    // review: the verdict is `unknown`, and an unevaluated finding is not a
    // resolved one.
    const decision = decideSuccessorReconciliation(
      input({
        reviewDriven: true,
        recordedReviews: [{ identity: "review:", kind: "review", actionable: true }],
        liveReviews: [],
      }),
    );

    expect(decision.outcome).toBe("issue");
  });

  it("#1922 review: does not dispose when feedback exceeds the ledger count (unaccounted inline comment)", () => {
    // Ingestion can queue an actionable inline review comment WITHOUT writing
    // a ledger row when its thread state is unreadable. The gate fetches review
    // summaries, not inline threads, so a cleared older review must not cause
    // the row to be marked FIXED while the inline finding is still pending.
    // When the row carries more feedback entries than ledger rows, some
    // feedback has no ledger entry and cannot be proven resolved.
    const decision = decideSuccessorReconciliation(
      input({
        reviewDriven: true,
        recordedFeedback: ["review finding", "inline comment finding"],
        recordedReviews: [
          { identity: "review:acme/widgets#7:100", kind: "review", actionable: false, version: "state=changes_requested|commit=abc" },
        ],
        liveReviews: [],
      }),
    );

    expect(decision.outcome, "unaccounted feedback keeps the row").toBe("issue");
  });

  it("#1922 review: disposes when feedback is covered by feedback-producing ledger identities", () => {
    // A CHANGES_REQUESTED review produced one feedback body and its ledger
    // identity carries `state=changes_requested` in the version, so the single
    // feedback entry is covered by a feedback-producing identity. The body is
    // BOUND to that identity's evidence key, which is what proves per-body
    // coverage (#1922 review).
    const decision = decideSuccessorReconciliation(
      input({
        reviewDriven: true,
        recordedFeedback: ["review finding"],
        recordedFeedbackEvidence: ["review:acme/widgets#7:100"],
        recordedReviews: [
          { identity: "review:acme/widgets#7:100", kind: "review", actionable: false, version: "state=changes_requested|commit=abc" },
        ],
        liveReviews: [],
      }),
    );

    expect(decision.outcome).toBe("dispose");
  });

  it("#1922 review: does not dispose when a record-only approval inflates the ledger count", () => {
    // A record-only APPROVED review writes a ledger row but NO feedback body.
    // An unreadable-thread inline comment appends feedback WITHOUT a ledger
    // row. The raw counts match (2 feedback, 2 ledger rows) but coverage does
    // not: only one ledger identity produced feedback. The disposition must
    // not fire.
    const decision = decideSuccessorReconciliation(
      input({
        reviewDriven: true,
        recordedFeedback: ["review finding", "inline comment finding"],
        recordedReviews: [
          { identity: "review:acme/widgets#7:100", kind: "review", actionable: true, version: "state=changes_requested|commit=abc" },
          { identity: "review:acme/widgets#7:200", kind: "review", actionable: false, version: "state=approved|commit=abc" },
        ],
        liveReviews: [],
      }),
    );

    // The CHANGES_REQUESTED identity is `actionable: true` with no live review
    // to supersede it, so the verdict is `actionable` — the row keeps its work
    // regardless of the count. To isolate the count check, clear the identity
    // via a superseding approval.
    expect(decision.outcome).toBe("issue");
  });

  it("#1922 review: record-only approval plus unreadable-thread comment with matching counts does not dispose", () => {
    // The exact scenario from the review: a cleared CHANGES_REQUESTED review
    // (superseded by the reviewer's own approval) AND a record-only APPROVED
    // review give two ledger identities; the review body AND an unreadable-
    // thread inline comment give two feedback bodies. Counts match (2=2) but
    // only one ledger identity produced feedback, so the inline comment is
    // unaccounted for and the row must keep its work.
    const decision = decideSuccessorReconciliation(
      input({
        reviewDriven: true,
        recordedFeedback: ["Please fix the flaky test", "inline comment finding"],
        recordedReviews: [
          { identity: "review:acme/widgets#7:100", kind: "review", actionable: true, version: "state=changes_requested|commit=abc" },
          { identity: "review:acme/widgets#7:200", kind: "review", actionable: false, version: "state=approved|commit=abc" },
        ],
        liveReviews: [
          liveReview({ id: "100" }),
          liveReview({ id: "200", state: "APPROVED", submittedAt: "2026-10-08T11:00:00Z" }),
        ],
      }),
    );

    expect(decision.outcome, "unaccounted inline comment keeps the row").toBe("issue");
  });

  it("#1922 review: does not dispose when a review identity has no version (legacy row)", () => {
    // A legacy ledger row without a version cannot be classified as
    // feedback-producing or record-only. Fail closed: it is not counted, so
    // the disposition cannot prove coverage.
    const decision = decideSuccessorReconciliation(
      input({
        reviewDriven: true,
        recordedFeedback: ["review finding"],
        recordedReviews: [
          { identity: "review:acme/widgets#7:100", kind: "review", actionable: false },
        ],
        liveReviews: [],
      }),
    );

    expect(decision.outcome, "unclassifiable legacy row keeps the row").toBe("issue");
  });

  it("#1922 review: a review with ri=findings in its version counts as feedback-producing", () => {
    // A configured reviewer's current-head machine findings in a COMMENTED
    // review produce feedback (ingestion enqueues it with ri=findings in the
    // version). The count must include it so the disposition can prove
    // coverage once the review is superseded.
    const decision = decideSuccessorReconciliation(
      input({
        reviewDriven: true,
        recordedFeedback: ["machine finding from commented review"],
        recordedFeedbackEvidence: ["review:acme/widgets#7:300"],
        recordedReviews: [
          {
            identity: "review:acme/widgets#7:300",
            kind: "review",
            actionable: false,
            version: "state=commented|commit=abc|ri=findings",
          },
        ],
        liveReviews: [],
      }),
    );

    expect(decision.outcome).toBe("dispose");
  });

  it("#1922 review: a review_comment identity counts as feedback-producing", () => {
    // An inline review comment identity always produces feedback (when its
    // thread state was readable). It must count toward coverage.
    const decision = decideSuccessorReconciliation(
      input({
        reviewDriven: true,
        recordedFeedback: ["inline comment finding"],
        recordedFeedbackEvidence: ["review_comment:acme/widgets#7:400"],
        recordedReviews: [
          {
            identity: "review_comment:acme/widgets#7:400",
            kind: "review_comment",
            actionable: false,
            version: "commit=abc|updated=2026-10-08|resolved=y|outdated=n",
          },
        ],
        liveReviews: [],
      }),
    );

    expect(decision.outcome).toBe("dispose");
  });

  it("#1922 review: a dedup-collapsed body plus an unbound inline comment does not dispose despite matching counts", () => {
    // The exact attack from the review. Two cleared feedback-producing review
    // identities collapse onto ONE stored body (enqueue dedups identical
    // bodies), while an actionable inline comment whose thread state was
    // unreadable — enqueued WITHOUT a ledger row of its own — adds a SECOND
    // body. The raw counts match (2 feedback = 2 feedback-producing
    // identities), so the count guard alone would dispose. But the inline
    // body is bound to a key with no durable ledger row, so per-body coverage
    // cannot be proven and the row keeps its work (fail closed).
    const decision = decideSuccessorReconciliation(
      input({
        reviewDriven: true,
        recordedFeedback: ["Please fix the flaky test", "inline comment finding"],
        recordedFeedbackEvidence: ["review:acme/widgets#7:100", "review_comment:acme/widgets#7:999"],
        recordedReviews: [
          { identity: "review:acme/widgets#7:100", kind: "review", actionable: true, version: "state=changes_requested|commit=abc" },
          { identity: "review:acme/widgets#7:200", kind: "review", actionable: false, version: "state=changes_requested|commit=abc" },
        ],
        liveReviews: [
          liveReview({ id: "100" }),
          liveReview({ id: "200", state: "APPROVED", submittedAt: "2026-10-08T11:00:00Z" }),
        ],
      }),
    );

    expect(decision.outcome, "the unbound inline comment keeps the row").toBe("issue");
  });

  it("#1922 review: an unbound feedback body (legacy row) does not dispose", () => {
    // A legacy row stored feedback bodies before evidence-key bindings
    // existed, so the bodies are unbound (empty/missing). Per-body coverage
    // cannot be proven, so the row keeps its work even when every ledger
    // identity is cleared.
    const decision = decideSuccessorReconciliation(
      input({
        reviewDriven: true,
        recordedFeedback: ["review finding"],
        recordedReviews: [
          { identity: "review:acme/widgets#7:100", kind: "review", actionable: false, version: "state=changes_requested|commit=abc" },
        ],
        liveReviews: [],
      }),
    );

    expect(decision.outcome, "unbound bodies keep the row").toBe("issue");
  });

  // ── #1922 review (round 4): the live INLINE evidence ────────────────────
  //
  // The reviewer's anchored findings live on `pulls/N/comments`, an endpoint
  // the review-summary scan never read. A review whose findings are all
  // inline shows an empty summary body, and a review sync has not recorded
  // yet is invisible to the ledger — both must be reconciled before issuing
  // or disposing.

  it("#1922 review: carries the inline findings when an outstanding review's body is empty", () => {
    // The delayed-review failure class: the review summary carries no body,
    // so the placeholder alone would reach the worker instead of the findings.
    const decision = decideSuccessorReconciliation(
      input({
        liveReviews: [liveReview({ body: "" })],
        liveInlineComments: [inlineComment()],
        liveThreadStates: openThreads("500"),
      }),
    );

    expect(decision.outcome).toBe("issue");
    expect(
      decision.additionalFindings.find((finding) => finding.startsWith("Inline review comment 500")),
      "the inline finding reaches the hand-out in full",
    ).toContain("Anchor this finding on the exact line");
    expect(
      decision.additionalFindings.find((finding) => finding.startsWith("Inline review comment 500")),
    ).toContain("src/flaky.ts:42");
  });

  it("#1922 review: carries an inline finding under a review that is not outstanding", () => {
    // A machine reviewer's COMMENTED review (no findings envelope in the
    // body) is not outstanding as a review, but its inline comments are
    // findings of their own — ingestion enqueues them independently.
    const decision = decideSuccessorReconciliation(
      input({
        liveReviews: [liveReview({ id: "300", actorLogin: "someone-else", state: "COMMENTED", body: "just a comment" })],
        liveInlineComments: [inlineComment({ actorLogin: "someone-else" })],
        liveThreadStates: openThreads("500"),
      }),
    );

    expect(decision.outcome).toBe("issue");
    expect(decision.additionalFindings).toHaveLength(1);
    expect(decision.additionalFindings[0]).toContain("Inline review comment 500");
  });

  it("#1922 review: does not dispose when a live inline comment is outstanding", () => {
    // The exact disposal hole: every recorded review is cleared (superseded),
    // the ledger and the count guards all pass — but a live inline comment
    // that sync has not recorded yet would never be evaluated.
    const decision = decideSuccessorReconciliation(
      input({
        reviewDriven: true,
        recordedFeedback: ["Please fix the flaky test"],
        recordedFeedbackEvidence: ["review:acme/widgets#7:100"],
        recordedReviews: [
          { identity: "review:acme/widgets#7:100", kind: "review", actionable: true, version: "state=changes_requested|commit=abc" },
        ],
        liveReviews: [
          liveReview({ id: "100" }),
          liveReview({ id: "200", state: "APPROVED", submittedAt: "2026-10-08T11:00:00Z" }),
        ],
        liveInlineComments: [inlineComment({ id: "501" })],
        liveThreadStates: openThreads("501"),
      }),
    );

    expect(decision.outcome, "the unrecorded inline comment keeps the row").toBe("issue");
    expect(decision.additionalFindings.some((finding) => finding.startsWith("Inline review comment 501"))).toBe(true);
  });

  it("#1922 review: disposes when the live inline comments sit in resolved or outdated threads", () => {
    const decision = decideSuccessorReconciliation(
      input({
        reviewDriven: true,
        recordedFeedback: ["Please fix the flaky test"],
        recordedFeedbackEvidence: ["review:acme/widgets#7:100"],
        recordedReviews: [
          { identity: "review:acme/widgets#7:100", kind: "review", actionable: true, version: "state=changes_requested|commit=abc" },
        ],
        liveReviews: [
          liveReview({ id: "100" }),
          liveReview({ id: "200", state: "APPROVED", submittedAt: "2026-10-08T11:00:00Z" }),
        ],
        liveInlineComments: [
          inlineComment({ id: "501" }),
          inlineComment({ id: "502" }),
        ],
        liveThreadStates: new Map([
          ["501", { resolved: true, outdated: false }],
          ["502", { resolved: false, outdated: true }],
        ]),
      }),
    );

    expect(decision.outcome, "resolved/outdated threads demand no work").toBe("dispose");
  });

  it("#1922 review: defers when the inline comment read fails", () => {
    const decision = decideSuccessorReconciliation(input({ liveInlineComments: null }));

    expect(decision.outcome).toBe("defer");
    expect(decision.reason).toContain("inline");
  });

  it("#1922 review: defers when inline comments exist but the PR author is unreadable", () => {
    // The author's own comments are not findings; without the author the
    // comment set cannot be classified.
    const decision = decideSuccessorReconciliation(
      input({
        prAuthorLogin: null,
        liveInlineComments: [inlineComment()],
        liveThreadStates: openThreads("500"),
      }),
    );

    expect(decision.outcome).toBe("defer");
    expect(decision.reason).toContain("author");
  });

  it("#1922 review: skips the PR author's own inline comment", () => {
    const decision = decideSuccessorReconciliation(
      input({
        liveInlineComments: [inlineComment({ actorLogin: "pr-author", body: "fixed in the next push" })],
        liveThreadStates: openThreads("500"),
      }),
    );

    expect(decision.additionalFindings).toHaveLength(0);
  });

  it("#1922 review: skips an informational inline comment", () => {
    // Parity with the ingestion gate: a Dispatch marker comment reports
    // state, it does not request work — it must never block the disposition.
    const decision = decideSuccessorReconciliation(
      input({
        liveInlineComments: [inlineComment({ body: "<!-- dispatch-pr-fix-blocked -->\n> needs human" })],
        liveThreadStates: openThreads("500"),
      }),
    );

    expect(decision.additionalFindings).toHaveLength(0);
  });

  it("#1922 review: treats an unreadable thread state as outstanding (fail closed)", () => {
    const decision = decideSuccessorReconciliation(
      input({
        reviewDriven: true,
        recordedFeedback: ["Please fix the flaky test"],
        recordedFeedbackEvidence: ["review:acme/widgets#7:100"],
        recordedReviews: [
          { identity: "review:acme/widgets#7:100", kind: "review", actionable: true, version: "state=changes_requested|commit=abc" },
        ],
        liveReviews: [
          liveReview({ id: "100" }),
          liveReview({ id: "200", state: "APPROVED", submittedAt: "2026-10-08T11:00:00Z" }),
        ],
        liveInlineComments: [inlineComment({ id: "501" })],
        liveThreadStates: null,
      }),
    );

    expect(decision.outcome, "unknown thread state stays actionable").toBe("issue");
    expect(decision.additionalFindings.some((finding) => finding.startsWith("Inline review comment 501"))).toBe(true);
  });

  it("#1922 review: does not re-add an inline comment the recorded feedback already carries", () => {
    const decision = decideSuccessorReconciliation(
      input({
        recordedFeedback: ["src/flaky.ts:42 — Anchor this finding on the exact line"],
        liveInlineComments: [inlineComment()],
        liveThreadStates: openThreads("500"),
      }),
    );

    expect(decision.additionalFindings, "the ingestion-shaped body covers the comment").toHaveLength(0);
  });

  it("#1922 review: a raw body alone does not cover an anchored comment", () => {
    // #1922 review: a stored entry that merely repeats the comment's TEXT is
    // not coverage — it may be a review body, or a comment anchored
    // elsewhere. Matching it drops the comment's anchor from the hand-out, so
    // the worker never learns where the finding lives. The coverage test
    // matches the ingestion-shaped body, which preserves the anchor.
    const decision = decideSuccessorReconciliation(
      input({
        recordedFeedback: ["Anchor this finding on the exact line"],
        liveInlineComments: [inlineComment()],
        liveThreadStates: openThreads("500"),
      }),
    );

    expect(decision.additionalFindings).toHaveLength(1);
    expect(decision.additionalFindings[0]).toContain("Inline review comment 500");
    expect(decision.additionalFindings[0]).toContain("src/flaky.ts:42");
  });

  it("#1922 review: an unanchored comment is covered by the body it stores", () => {
    // Ingestion stores an unanchored comment as its raw body, so that shape
    // IS its ingestion-shaped body and covers it.
    const decision = decideSuccessorReconciliation(
      input({
        recordedFeedback: ["Anchor this finding on the exact line"],
        liveInlineComments: [inlineComment({ path: null, line: null })],
        liveThreadStates: openThreads("500"),
      }),
    );

    expect(decision.additionalFindings).toHaveLength(0);
  });

  it("#1922 review: identical comments on different files keep both anchors", () => {
    // Two reviewers' comments with the same text on different files: the
    // stored entry covers only the first one, and the second comment joins
    // the hand-out with its own anchor.
    const decision = decideSuccessorReconciliation(
      input({
        recordedFeedback: ["src/flaky.ts:42 — Anchor this finding on the exact line"],
        liveInlineComments: [
          inlineComment({ id: "500" }),
          inlineComment({ id: "501", path: "src/other.ts", line: 7 }),
        ],
        liveThreadStates: openThreads("500", "501"),
      }),
    );

    expect(decision.additionalFindings).toHaveLength(1);
    expect(decision.additionalFindings[0]).toContain("Inline review comment 501");
    expect(decision.additionalFindings[0]).toContain("src/other.ts:7");
  });

  // ── #1922 review (round 4): full finding delivery ───────────────────────

  it("#1922 review: delivers a review finding longer than the evidence cap in full", () => {
    // Truncating the reconstruction issued a DETECTED review without the
    // findings past the boundary; ingestion stores the whole body, so the
    // reconstruction must carry the same content.
    const longBody = "F".repeat(1500) + "TAIL-FINDING " + "F".repeat(1500);
    const decision = decideSuccessorReconciliation(
      input({
        liveReviews: [liveReview({ body: longBody })],
      }),
    );

    expect(decision.outcome).toBe("issue");
    expect(decision.additionalFindings[0]).toContain("TAIL-FINDING");
    expect(decision.additionalFindings[0].length).toBeGreaterThan(3000);
    expect(decision.additionalFindings[0]).not.toContain("…");
  });

  it("#1922 review: delivers an inline comment finding longer than the evidence cap in full", () => {
    const longBody = "I".repeat(2500) + "TAIL-COMMENT";
    const decision = decideSuccessorReconciliation(
      input({
        liveInlineComments: [inlineComment({ body: longBody })],
        liveThreadStates: openThreads("500"),
      }),
    );

    expect(decision.additionalFindings[0]).toContain("TAIL-COMMENT");
    expect(decision.additionalFindings[0]).not.toContain("…");
  });
});

describe("reconcileSuccessorEvidence (#1922)", () => {
  beforeEach(() => {
    mocks.headSha.mockReset();
    mocks.reviews.mockReset();
    mocks.reviewComments.mockReset();
    mocks.threadStates.mockReset();
    mocks.detail.mockReset();
    mocks.headSha.mockResolvedValue(LIVE_HEAD);
    mocks.reviews.mockResolvedValue([]);
    mocks.reviewComments.mockResolvedValue([]);
    mocks.threadStates.mockResolvedValue(new Map());
    mocks.detail.mockResolvedValue({ author: "pr-author" });
  });

  it("defers when the head read fails", async () => {
    mocks.headSha.mockResolvedValue(null);

    const decision = await reconcileSuccessorEvidence(makeClient(), {
      id: "prfix-1",
      repo: "acme/widgets",
      pr: 7,
      attemptHeadSha: OLD_HEAD,
    });

    expect(decision.outcome).toBe("defer");
    expect(decision.reason).toContain("head");
  });

  it("defers when the review read fails", async () => {
    mocks.reviews.mockResolvedValue(null);

    const decision = await reconcileSuccessorEvidence(makeClient(), {
      id: "prfix-1",
      repo: "acme/widgets",
      pr: 7,
      attemptHeadSha: OLD_HEAD,
    });

    expect(decision.outcome).toBe("defer");
    expect(decision.reason).toContain("review");
  });

  it("issues (never disposes) when the durable ledger is unreadable", async () => {
    mocks.reviews.mockResolvedValue([
      {
        id: 6447585454,
        user: "reviewer",
        state: "CHANGES_REQUESTED",
        commitId: LIVE_HEAD,
        submittedAt: "2026-10-08T10:00:00Z",
        body: "Please fix the flaky test",
      },
    ]);

    // A client without the ledger surface cannot prove that the row carries
    // recorded review evidence, so the "nothing remains" disposition is
    // unreachable.
    const decision = await reconcileSuccessorEvidence({} as any, {
      id: "prfix-1",
      repo: "acme/widgets",
      pr: 7,
      attemptHeadSha: OLD_HEAD,
      fixType: "REVIEW_FEEDBACK",
    });

    expect(decision.outcome).toBe("issue");
    expect(decision.additionalFindings).toHaveLength(1);
  });

  it("reconciles the durable ledger rows against the live reviews", async () => {
    mocks.reviews.mockResolvedValue([
      {
        id: 6447585454,
        user: "reviewer",
        state: "CHANGES_REQUESTED",
        commitId: LIVE_HEAD,
        submittedAt: "2026-10-08T10:00:00Z",
        body: "Please fix the flaky test",
      },
      {
        id: 6447585455,
        user: "reviewer",
        state: "APPROVED",
        commitId: LIVE_HEAD,
        submittedAt: "2026-10-08T11:00:00Z",
        body: "looks good now",
      },
    ]);

    const decision = await reconcileSuccessorEvidence(
      makeClient([
        {
          identity: "review:acme/widgets#7:6447585454",
          kind: "review",
          actionable: true,
        },
      ]),
      {
        id: "prfix-1",
        repo: "acme/widgets",
        pr: 7,
        attemptHeadSha: OLD_HEAD,
        fixType: "REVIEW_FEEDBACK",
      },
    );

    expect(decision.outcome, "the recorded request was withdrawn by the reviewer's own approval").toBe("dispose");
    expect(decision.verifiedHeadSha).toBe(LIVE_HEAD);
  });

  it("#1922 review: reads the live inline evidence and carries it into the hand-out", async () => {
    // The delayed-review failure class end to end: the review summary carries
    // no body, the findings live in an inline comment sync has not recorded,
    // and the hand-out must carry the finding itself.
    mocks.reviews.mockResolvedValue([
      {
        id: 6447585454,
        user: "reviewer",
        state: "CHANGES_REQUESTED",
        commitId: LIVE_HEAD,
        submittedAt: "2026-10-08T10:00:00Z",
        body: "",
      },
    ]);
    mocks.reviewComments.mockResolvedValue([
      { id: "500", user: "reviewer", body: "Anchor this finding on the exact line", path: "src/flaky.ts", line: 42 },
    ]);
    mocks.threadStates.mockResolvedValue(new Map([["500", { resolved: false, outdated: false }]]));
    mocks.detail.mockResolvedValue({ author: "pr-author" });

    const decision = await reconcileSuccessorEvidence(makeClient(), {
      id: "prfix-1",
      repo: "acme/widgets",
      pr: 7,
      attemptHeadSha: OLD_HEAD,
      fixType: "REVIEW_FEEDBACK",
    });

    expect(decision.outcome).toBe("issue");
    expect(
      decision.additionalFindings.find((finding) => finding.startsWith("Inline review comment 500")),
      "the inline finding is carried in full",
    ).toContain("Anchor this finding on the exact line");
  });

  it("#1922 review: defers when the inline comment read fails", async () => {
    mocks.reviewComments.mockResolvedValue(null);

    const decision = await reconcileSuccessorEvidence(makeClient(), {
      id: "prfix-1",
      repo: "acme/widgets",
      pr: 7,
      attemptHeadSha: OLD_HEAD,
      fixType: "REVIEW_FEEDBACK",
    });

    expect(decision.outcome).toBe("defer");
    expect(decision.reason).toContain("inline");
  });

  it("#1922 review: does not read thread states or the author when there are no inline comments", async () => {
    await reconcileSuccessorEvidence(makeClient(), {
      id: "prfix-1",
      repo: "acme/widgets",
      pr: 7,
      attemptHeadSha: OLD_HEAD,
      fixType: "REVIEW_FEEDBACK",
    });

    expect(mocks.threadStates).not.toHaveBeenCalled();
    expect(mocks.detail).not.toHaveBeenCalled();
  });

  it("#1922 review: defers when inline comments exist but the author read fails", async () => {
    mocks.reviewComments.mockResolvedValue([
      { id: "500", user: "reviewer", body: "Anchor this finding", path: "src/flaky.ts", line: 42 },
    ]);
    mocks.threadStates.mockResolvedValue(new Map([["500", { resolved: false, outdated: false }]]));
    mocks.detail.mockResolvedValue(null);

    const decision = await reconcileSuccessorEvidence(makeClient(), {
      id: "prfix-1",
      repo: "acme/widgets",
      pr: 7,
      attemptHeadSha: OLD_HEAD,
      fixType: "REVIEW_FEEDBACK",
    });

    expect(decision.outcome).toBe("defer");
    expect(decision.reason).toContain("author");
  });

  it("#1922 review: keeps the row when thread states are unreadable and an inline comment is outstanding", async () => {
    // The dispose-eligible shape from the pure-function test, end to end:
    // every recorded review is superseded and the ledger guards pass — the
    // unreadable thread state must keep the outstanding inline comment (and
    // thus the row) instead of disposing over an unevaluated finding.
    mocks.reviews.mockResolvedValue([
      {
        id: 100,
        user: "reviewer",
        state: "CHANGES_REQUESTED",
        commitId: LIVE_HEAD,
        submittedAt: "2026-10-08T10:00:00Z",
        body: "Please fix the flaky test",
      },
      {
        id: 200,
        user: "reviewer",
        state: "APPROVED",
        commitId: LIVE_HEAD,
        submittedAt: "2026-10-08T11:00:00Z",
        body: "looks good now",
      },
    ]);
    mocks.reviewComments.mockResolvedValue([
      { id: "501", user: "reviewer", body: "Anchor this finding on the exact line", path: "src/flaky.ts", line: 42 },
    ]);
    mocks.threadStates.mockResolvedValue(null);
    mocks.detail.mockResolvedValue({ author: "pr-author" });

    const decision = await reconcileSuccessorEvidence(
      makeClient([
        { identity: "review:acme/widgets#7:100", kind: "review", actionable: true, version: "state=changes_requested|commit=abc" },
      ]),
      {
        id: "prfix-1",
        repo: "acme/widgets",
        pr: 7,
        attemptHeadSha: OLD_HEAD,
        feedback: ["Please fix the flaky test"],
        feedbackEvidenceKeys: ["review:acme/widgets#7:100"],
        fixType: "REVIEW_FEEDBACK",
      },
    );

    expect(decision.outcome, "the unreadable thread state keeps the row").toBe("issue");
    expect(
      decision.additionalFindings.some((finding) => finding.startsWith("Inline review comment 501")),
    ).toBe(true);
  });

  it("#1922 review: defers when the head moves during the inline evidence scan", async () => {
    // The first two head reads agree (the early recheck after the review
    // read), then a push lands while the inline comments, thread states, and
    // PR details are read. The verified head is now stale: issuing on it
    // would anchor the baseline to a pre-push commit and let the previous
    // push satisfy the successor's FIXED guard. The final recheck defers.
    mocks.reviewComments.mockResolvedValue([
      { id: "500", user: "reviewer", body: "Anchor this finding", path: "src/flaky.ts", line: 42 },
    ]);
    mocks.threadStates.mockResolvedValue(new Map([["500", { resolved: false, outdated: false }]]));
    const NEW_HEAD = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    let headReadCount = 0;
    mocks.headSha.mockImplementation(async () => {
      headReadCount += 1;
      return headReadCount < 3 ? LIVE_HEAD : NEW_HEAD;
    });

    const decision = await reconcileSuccessorEvidence(makeClient(), {
      id: "prfix-1",
      repo: "acme/widgets",
      pr: 7,
      attemptHeadSha: OLD_HEAD,
      fixType: "REVIEW_FEEDBACK",
    });

    expect(decision.outcome).toBe("defer");
    expect(decision.reason).toContain("moved during the inline evidence read");
    expect(decision.verifiedHeadSha).toBeNull();
  });

  it("#1922 review: defers when the final head recheck fails", async () => {
    // The head cannot be verified as stable after the evidence scan, so the
    // decision cannot be made on a known head: defer.
    let headReadCount = 0;
    mocks.headSha.mockImplementation(async () => {
      headReadCount += 1;
      if (headReadCount < 3) return LIVE_HEAD;
      throw new Error("forge unavailable");
    });

    const decision = await reconcileSuccessorEvidence(makeClient(), {
      id: "prfix-1",
      repo: "acme/widgets",
      pr: 7,
      attemptHeadSha: OLD_HEAD,
      fixType: "REVIEW_FEEDBACK",
    });

    expect(decision.outcome).toBe("defer");
    expect(decision.reason).toContain("could not be re-verified");
  });
});
