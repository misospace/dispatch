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
  },
}));

vi.mock("@/lib/github-prs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/github-prs")>();
  return {
    ...actual,
    fetchPullRequestHeadSha: mocks.headSha,
    fetchPullRequestReviews: mocks.reviews,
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

function input(overrides: Partial<SuccessorReconciliationInput> = {}): SuccessorReconciliationInput {
  return {
    recordedHeadSha: OLD_HEAD,
    attemptHeadSha: OLD_HEAD,
    recordedFeedback: [],
    recordedReviews: [],
    reviewDriven: false,
    liveHeadSha: LIVE_HEAD,
    liveReviews: [],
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
});

describe("reconcileSuccessorEvidence (#1922)", () => {
  beforeEach(() => {
    mocks.headSha.mockReset();
    mocks.reviews.mockReset();
    mocks.headSha.mockResolvedValue(LIVE_HEAD);
    mocks.reviews.mockResolvedValue([]);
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
});
