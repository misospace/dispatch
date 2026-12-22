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

function ledgerRow(identity: string, actionable = true): ReviewEvidenceLedgerIdentity {
  return { identity, kind: "review", actionable };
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
          { identity: "review:acme/widgets#7:100", kind: "review", actionable: false },
        ],
        liveReviews: [],
      }),
    );

    expect(decision.outcome, "unaccounted feedback keeps the row").toBe("issue");
  });

  it("#1922 review: disposes when feedback count matches the ledger count", () => {
    // With an equal count, every feedback entry is accounted for by a cleared
    // ledger row — the disposition is safe.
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

    expect(decision.outcome).toBe("dispose");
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
