// @vitest-environment node
// #1817: the pure review-evidence reconciliation. It decides whether a PR's
// outstanding REVIEWER findings are verifiably done, so a conflicted PR whose
// review work is finished can go to the mechanical REBASE lane.
//
// The rules are AUTHORITATIVE FORGE STATE ONLY: the ledger's stored
// actionability, plus a reviewer's OWN later review at the current head. No
// prose, no heuristic, no inference — an unreadable fact leaves the finding
// standing.
import { describe, it, expect } from "vitest";

import {
  reconcileReviewEvidence,
  sortReviewEvidenceIdentities,
  type ReviewEvidenceLedgerIdentity,
  type ReviewEvidenceLiveReview,
} from "./pr-fix-queue/review-reconciliation";

const HEAD = "a".repeat(40);
const OLD_HEAD = "b".repeat(40);

function ledgerRow(identity: string, kind: string, actionable: boolean): ReviewEvidenceLedgerIdentity {
  return { identity, kind, actionable };
}

function liveReview(overrides: Partial<ReviewEvidenceLiveReview> = {}): ReviewEvidenceLiveReview {
  return {
    id: "900",
    actorLogin: "reviewer",
    state: "CHANGES_REQUESTED",
    commitId: HEAD,
    submittedAt: "2026-10-08T10:00:00Z",
    ...overrides,
  };
}

describe("reconcileReviewEvidence (#1817)", () => {
  it("keeps an outstanding inline thread standing: a DISMISSED approval by another reviewer clears nothing (#1053 shape)", () => {
    const result = reconcileReviewEvidence({
      headSha: HEAD,
      ledger: [
        ledgerRow("review:acme/widgets#7:900", "review", true),
        ledgerRow("review_comment:acme/widgets#7:555", "review_comment", true),
      ],
      liveReviews: [
        liveReview({ id: "900", submittedAt: "2026-10-08T10:00:00Z" }),
        liveReview({
          id: "901",
          actorLogin: "other-reviewer",
          state: "DISMISSED",
          submittedAt: "2026-10-08T11:00:00Z",
        }),
      ],
    });

    expect(result.verdict, "a dismissed approval by another reviewer withdraws nobody's request").toBe("actionable");
    expect(result.standing).toEqual([
      "review:acme/widgets#7:900",
      "review_comment:acme/widgets#7:555",
    ]);
    expect(result.cleared).toEqual([]);
  });

  it("keeps an outstanding review standing: an APPROVED review by a DIFFERENT reviewer clears nothing", () => {
    const result = reconcileReviewEvidence({
      headSha: HEAD,
      ledger: [ledgerRow("review:acme/widgets#7:900", "review", true)],
      liveReviews: [
        liveReview({ id: "900", submittedAt: "2026-10-08T10:00:00Z" }),
        liveReview({
          id: "901",
          actorLogin: "other-reviewer",
          state: "APPROVED",
          submittedAt: "2026-10-08T11:00:00Z",
        }),
      ],
    });

    expect(result.verdict).toBe("actionable");
    expect(result.standing).toEqual(["review:acme/widgets#7:900"]);
  });

  it("clears a review that left changes_requested plus a resolved/outdated thread", () => {
    const result = reconcileReviewEvidence({
      headSha: HEAD,
      ledger: [
        ledgerRow("review:acme/widgets#7:900", "review", false),
        ledgerRow("review_comment:acme/widgets#7:555", "review_comment", false),
      ],
      liveReviews: [
        liveReview({ id: "900", state: "DISMISSED" }),
        liveReview({ id: "902", actorLogin: "other-reviewer", state: "APPROVED" }),
      ],
    });

    expect(result.verdict).toBe("cleared");
    expect(result.standing).toEqual([]);
    expect(result.cleared).toEqual([
      "review:acme/widgets#7:900",
      "review_comment:acme/widgets#7:555",
    ]);
  });

  it("clears a standing review the SAME reviewer superseded with a later review at the current head", () => {
    const result = reconcileReviewEvidence({
      headSha: HEAD,
      ledger: [ledgerRow("review:acme/widgets#7:900", "review", true)],
      liveReviews: [
        liveReview({ id: "900", submittedAt: "2026-10-08T10:00:00Z" }),
        liveReview({ id: "901", state: "APPROVED", submittedAt: "2026-10-08T11:00:00Z" }),
      ],
    });

    expect(result.verdict).toBe("cleared");
    expect(result.standing).toEqual([]);
    expect(result.cleared).toEqual(["review:acme/widgets#7:900"]);
  });

  it("keeps the standing review when the SAME reviewer's later review names a DIFFERENT head", () => {
    const result = reconcileReviewEvidence({
      headSha: HEAD,
      ledger: [ledgerRow("review:acme/widgets#7:900", "review", true)],
      liveReviews: [
        liveReview({ id: "900", submittedAt: "2026-10-08T10:00:00Z" }),
        liveReview({
          id: "901",
          state: "APPROVED",
          commitId: OLD_HEAD,
          submittedAt: "2026-10-08T11:00:00Z",
        }),
      ],
    });

    expect(result.verdict, "a head move alone never withdraws a reviewer's outstanding request").toBe("actionable");
    expect(result.standing).toEqual(["review:acme/widgets#7:900"]);
  });

  it("keeps the standing review when the SAME reviewer's later review is DISMISSED", () => {
    const result = reconcileReviewEvidence({
      headSha: HEAD,
      ledger: [ledgerRow("review:acme/widgets#7:900", "review", true)],
      liveReviews: [
        liveReview({ id: "900", submittedAt: "2026-10-08T10:00:00Z" }),
        liveReview({ id: "901", state: "DISMISSED", submittedAt: "2026-10-08T11:00:00Z" }),
      ],
    });

    expect(result.verdict).toBe("actionable");
    expect(result.standing).toEqual(["review:acme/widgets#7:900"]);
  });

  it("keeps the standing review when the SAME reviewer's later review carries no affirmative disposition", () => {
    // #1817 review: supersession requires an AFFIRMATIVE disposition
    // (APPROVED / CHANGES_REQUESTED). A PENDING draft and a COMMENTED-only
    // review say nothing about the standing request — they never clear it.
    for (const state of ["PENDING", "COMMENTED"]) {
      const result = reconcileReviewEvidence({
        headSha: HEAD,
        ledger: [ledgerRow("review:acme/widgets#7:900", "review", true)],
        liveReviews: [
          liveReview({ id: "900", submittedAt: "2026-10-08T10:00:00Z" }),
          liveReview({ id: "901", state, submittedAt: "2026-10-08T11:00:00Z" }),
        ],
      });

      expect(result.verdict, `a ${state} review is not a disposition`).toBe("actionable");
      expect(result.standing).toEqual(["review:acme/widgets#7:900"]);
    }
  });

  it("keeps a CHANGES_REQUESTED review bound to an OLDER head standing", () => {
    const result = reconcileReviewEvidence({
      headSha: HEAD,
      ledger: [ledgerRow("review:acme/widgets#7:900", "review", true)],
      liveReviews: [liveReview({ id: "900", commitId: OLD_HEAD })],
    });

    expect(result.verdict).toBe("actionable");
    expect(result.standing).toEqual(["review:acme/widgets#7:900"]);
  });

  it("verdict is unknown when no review evidence is recorded", () => {
    const result = reconcileReviewEvidence({
      headSha: HEAD,
      ledger: [],
      liveReviews: [],
    });

    expect(result.verdict).toBe("unknown");
    expect(result.standing).toEqual([]);
    expect(result.cleared).toEqual([]);
    expect(result.reason).toContain("No review evidence");
  });

  it("keeps a standing identity standing when the live read failed (null) or was never taken", () => {
    const withoutRead = reconcileReviewEvidence({
      headSha: HEAD,
      ledger: [ledgerRow("review:acme/widgets#7:900", "review", true)],
      liveReviews: null,
    });
    expect(withoutRead.verdict, "a failed read never clears a finding").toBe("actionable");
    expect(withoutRead.standing).toEqual(["review:acme/widgets#7:900"]);

    const absentRead = reconcileReviewEvidence({
      headSha: HEAD,
      ledger: [ledgerRow("review:acme/widgets#7:900", "review", true)],
    });
    expect(absentRead.verdict).toBe("actionable");
    expect(absentRead.standing).toEqual(["review:acme/widgets#7:900"]);
  });

  it("a comment-kind identity never affects the verdict", () => {
    const onlyComment = reconcileReviewEvidence({
      headSha: HEAD,
      ledger: [ledgerRow("comment:acme/widgets#7:12", "comment", true)],
      liveReviews: [],
    });
    expect(onlyComment.verdict, "an author reply is not review evidence").toBe("unknown");

    const withClearedReview = reconcileReviewEvidence({
      headSha: HEAD,
      ledger: [
        ledgerRow("comment:acme/widgets#7:12", "comment", true),
        ledgerRow("review:acme/widgets#7:900", "review", false),
      ],
      liveReviews: [],
    });
    expect(withClearedReview.verdict).toBe("cleared");
    expect(withClearedReview.cleared).toEqual(["review:acme/widgets#7:900"]);

    const withStandingReview = reconcileReviewEvidence({
      headSha: HEAD,
      ledger: [
        ledgerRow("comment:acme/widgets#7:12", "comment", true),
        ledgerRow("review:acme/widgets#7:900", "review", true),
      ],
      liveReviews: [liveReview({ id: "900" })],
    });
    expect(withStandingReview.verdict).toBe("actionable");
    expect(withStandingReview.standing).toEqual(["review:acme/widgets#7:900"]);
  });

  it("reports standing/cleared identities in a stable ascending order", () => {
    const ledger = [
      ledgerRow("review_comment:acme/widgets#7:900", "review_comment", true),
      ledgerRow("review:acme/widgets#7:100", "review", true),
      ledgerRow("review:acme/widgets#7:200", "review", false),
    ];
    const result = reconcileReviewEvidence({ headSha: HEAD, ledger, liveReviews: [] });

    expect(result.standing).toEqual([
      "review:acme/widgets#7:100",
      "review_comment:acme/widgets#7:900",
    ]);
    expect(result.cleared).toEqual(["review:acme/widgets#7:200"]);
    expect(
      reconcileReviewEvidence({ headSha: HEAD, ledger, liveReviews: [] }),
      "repeated evaluations produce identical output",
    ).toEqual(result);

    expect(sortReviewEvidenceIdentities(["b", "a", "c"])).toEqual(["a", "b", "c"]);
  });
});
