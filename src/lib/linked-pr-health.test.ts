import { describe, it, expect } from "vitest";
import { computeLinkedPrHealth, toPersistedLinkedPrHealth } from "./linked-pr-health";

describe("computeLinkedPrHealth", () => {
  it("returns null for draft PRs", () => {
    const result = computeLinkedPrHealth({
      url: "https://github.com/org/repo/pull/1",
      number: 1,
      state: "open",
      draft: true,
      mergedAt: null,
      mergeStateStatus: "clean",
      reviewDecision: null,
      checkFailures: [],
    });
    expect(result).toBeNull();
  });

  it("returns null for closed PRs", () => {
    const result = computeLinkedPrHealth({
      url: "https://github.com/org/repo/pull/2",
      number: 2,
      state: "closed",
      draft: false,
      mergedAt: null,
      mergeStateStatus: "clean",
      reviewDecision: null,
      checkFailures: [],
    });
    expect(result).toBeNull();
  });

  it("returns null for merged PRs", () => {
    const result = computeLinkedPrHealth({
      url: "https://github.com/org/repo/pull/3",
      number: 3,
      state: "merged",
      draft: false,
      mergedAt: "2026-01-01T00:00:00Z",
      mergeStateStatus: "clean",
      reviewDecision: null,
      checkFailures: [],
    });
    expect(result).toBeNull();
  });

  it("detects changes_requested as needing follow-up", () => {
    const result = computeLinkedPrHealth({
      url: "https://github.com/org/repo/pull/10",
      number: 10,
      state: "open",
      draft: false,
      mergedAt: null,
      mergeStateStatus: "clean",
      reviewDecision: "CHANGES_REQUESTED",
      checkFailures: [],
    });
    expect(result).not.toBeNull();
    expect(result!.needsFollowup).toBe(true);
    expect(result!.followupReasons).toContain("changes_requested");
  });

  it("detects failing checks as needing follow-up", () => {
    const result = computeLinkedPrHealth({
      url: "https://github.com/org/repo/pull/11",
      number: 11,
      state: "open",
      draft: false,
      mergedAt: null,
      mergeStateStatus: "clean",
      reviewDecision: null,
      checkFailures: [
        { name: "Docker Build", conclusion: "FAILURE" },
        { name: "Lint", conclusion: "failure" },
      ],
    });
    expect(result).not.toBeNull();
    expect(result!.needsFollowup).toBe(true);
    expect(result!.followupReasons).toContain("failing_checks");
    expect(result!.failingChecks.length).toBe(2);
  });

  it("detects merge conflict as needing follow-up", () => {
    const result = computeLinkedPrHealth({
      url: "https://github.com/org/repo/pull/12",
      number: 12,
      state: "open",
      draft: false,
      mergedAt: null,
      mergeStateStatus: "DIRTY",
      reviewDecision: null,
      checkFailures: [],
    });
    expect(result).not.toBeNull();
    expect(result!.needsFollowup).toBe(true);
    expect(result!.followupReasons).toContain("merge_conflict");
    expect(result!.hasMergeConflict).toBe(true);
  });

  it("does NOT flag BEHIND alone as needing follow-up", () => {
    const result = computeLinkedPrHealth({
      url: "https://github.com/org/repo/pull/13",
      number: 13,
      state: "open",
      draft: false,
      mergedAt: null,
      mergeStateStatus: "BEHIND",
      reviewDecision: null,
      checkFailures: [],
    });
    expect(result).not.toBeNull();
    expect(result!.needsFollowup).toBe(false);
    expect(result!.followupReasons).toEqual([]);
  });

  it("does NOT flag BLOCKED alone as needing follow-up", () => {
    const result = computeLinkedPrHealth({
      url: "https://github.com/org/repo/pull/14",
      number: 14,
      state: "open",
      draft: false,
      mergedAt: null,
      mergeStateStatus: "BLOCKED",
      reviewDecision: null,
      checkFailures: [],
    });
    expect(result).not.toBeNull();
    expect(result!.needsFollowup).toBe(false);
    expect(result!.followupReasons).toEqual([]);
  });

  it("flags BEHIND when paired with failing checks", () => {
    const result = computeLinkedPrHealth({
      url: "https://github.com/org/repo/pull/15",
      number: 15,
      state: "open",
      draft: false,
      mergedAt: null,
      mergeStateStatus: "BEHIND",
      reviewDecision: null,
      checkFailures: [{ name: "CI", conclusion: "failure" }],
    });
    expect(result).not.toBeNull();
    expect(result!.needsFollowup).toBe(true);
    expect(result!.followupReasons).toContain("failing_checks");
    expect(result!.followupReasons).toContain("merge_state_behind");
  });

  it("flags BLOCKED when paired with changes_requested", () => {
    const result = computeLinkedPrHealth({
      url: "https://github.com/org/repo/pull/16",
      number: 16,
      state: "open",
      draft: false,
      mergedAt: null,
      mergeStateStatus: "BLOCKED",
      reviewDecision: "CHANGES_REQUESTED",
      checkFailures: [],
    });
    expect(result).not.toBeNull();
    expect(result!.needsFollowup).toBe(true);
    expect(result!.followupReasons).toContain("changes_requested");
    expect(result!.followupReasons).toContain("merge_state_blocked");
  });

  it("handles healthy PR with no issues", () => {
    const result = computeLinkedPrHealth({
      url: "https://github.com/org/repo/pull/20",
      number: 20,
      state: "open",
      draft: false,
      mergedAt: null,
      mergeStateStatus: "CLEAN",
      reviewDecision: "APPROVED",
      checkFailures: [],
    });
    expect(result).not.toBeNull();
    expect(result!.needsFollowup).toBe(false);
    expect(result!.followupReasons).toEqual([]);
  });

  it("handles REVIEW_REQUIRED as not needing follow-up on its own", () => {
    const result = computeLinkedPrHealth({
      url: "https://github.com/org/repo/pull/21",
      number: 21,
      state: "open",
      draft: false,
      mergedAt: null,
      mergeStateStatus: "clean",
      reviewDecision: "REVIEW_REQUIRED",
      checkFailures: [],
    });
    expect(result).not.toBeNull();
    expect(result!.needsFollowup).toBe(false);
  });

  it("includes all health metadata fields correctly", () => {
    const result = computeLinkedPrHealth({
      url: "https://github.com/org/repo/pull/30",
      number: 30,
      state: "open",
      draft: false,
      mergedAt: null,
      mergeStateStatus: "DIRTY",
      reviewDecision: "CHANGES_REQUESTED",
      checkFailures: [
        { name: "Docker Build", conclusion: "FAILURE" },
        { name: "Test Suite", conclusion: "cancelled" },
        { name: "Ignored Check", conclusion: "success" },
      ],
    });
    expect(result).not.toBeNull();
    expect(result!.linkedPrUrl).toBe("https://github.com/org/repo/pull/30");
    expect(result!.linkedPrNumber).toBe(30);
    expect(result!.reviewDecision).toBe("CHANGES_REQUESTED");
    expect(result!.mergeStateStatus).toBe("DIRTY");
    expect(result!.failingChecks.length).toBe(2); // "success" is filtered out
    expect(result!.hasMergeConflict).toBe(true);
    expect(result!.needsFollowup).toBe(true);
    expect(result!.followupReasons).toContain("changes_requested");
    expect(result!.followupReasons).toContain("failing_checks");
    expect(result!.followupReasons).toContain("merge_conflict");
  });

  it("handles cancelled and timed_out check conclusions", () => {
    const result = computeLinkedPrHealth({
      url: "https://github.com/org/repo/pull/40",
      number: 40,
      state: "open",
      draft: false,
      mergedAt: null,
      mergeStateStatus: "clean",
      reviewDecision: null,
      checkFailures: [
        { name: "Build", conclusion: "cancelled" },
        { name: "Deploy", conclusion: "timed_out" },
        { name: "Action Required", conclusion: "action_required" },
      ],
    });
    expect(result).not.toBeNull();
    expect(result!.needsFollowup).toBe(true);
    expect(result!.failingChecks.length).toBe(3);
  });
});

describe("toPersistedLinkedPrHealth", () => {
  const checkedAt = new Date("2026-05-29T12:00:00Z");

  it("maps an actionable health snapshot to persisted columns", () => {
    const health = computeLinkedPrHealth({
      url: "https://github.com/org/repo/pull/7",
      number: 7,
      state: "open",
      draft: false,
      mergedAt: null,
      mergeStateStatus: "dirty",
      reviewDecision: "CHANGES_REQUESTED",
      checkFailures: [{ name: "build", conclusion: "failure" }],
    });

    const persisted = toPersistedLinkedPrHealth(health, checkedAt);
    expect(persisted).toEqual({
      linkedPrNumber: 7,
      linkedPrUrl: "https://github.com/org/repo/pull/7",
      linkedPrNeedsFollowup: true,
      linkedPrFollowupReasons: expect.arrayContaining(["changes_requested", "failing_checks", "merge_conflict"]),
      linkedPrReviewDecision: "CHANGES_REQUESTED",
      linkedPrMergeState: "dirty",
      linkedPrHealthCheckedAt: checkedAt,
    });
  });

  it("clears the columns when health is null (no actionable linked PR)", () => {
    const persisted = toPersistedLinkedPrHealth(null, checkedAt);
    expect(persisted).toEqual({
      linkedPrNumber: null,
      linkedPrUrl: null,
      linkedPrNeedsFollowup: false,
      linkedPrFollowupReasons: [],
      linkedPrReviewDecision: null,
      linkedPrMergeState: null,
      linkedPrHealthCheckedAt: checkedAt,
    });
  });

  it("persists a healthy (non-followup) snapshot without reasons", () => {
    const health = computeLinkedPrHealth({
      url: "https://github.com/org/repo/pull/8",
      number: 8,
      state: "open",
      draft: false,
      mergedAt: null,
      mergeStateStatus: "clean",
      reviewDecision: "APPROVED",
      checkFailures: [],
    });

    const persisted = toPersistedLinkedPrHealth(health, checkedAt);
    expect(persisted.linkedPrNumber).toBe(8);
    expect(persisted.linkedPrNeedsFollowup).toBe(false);
    expect(persisted.linkedPrFollowupReasons).toEqual([]);
    expect(persisted.linkedPrReviewDecision).toBe("APPROVED");
  });
});

describe("computeLinkedPrHealth — reviewer-observation intake (#1833)", () => {
  const base = {
    url: "https://github.com/org/repo/pull/9",
    number: 9,
    state: "open" as const,
    draft: false,
    mergedAt: null,
    mergeStateStatus: "blocked",
    checkFailures: [],
  };

  it("counts CHANGES_REQUESTED as follow-up when no reviewer observation exists", () => {
    const result = computeLinkedPrHealth({ ...base, reviewDecision: "CHANGES_REQUESTED" });
    expect(result?.needsFollowup).toBe(true);
    expect(result?.followupReasons).toContain("changes_requested");
    expect(result?.deferredSignals).toEqual([]);
  });

  it("withholds changes_requested for a current-head reviewer hold", () => {
    const result = computeLinkedPrHealth({
      ...base,
      reviewDecision: "CHANGES_REQUESTED",
      reviewerObservation: { actionable: false },
    });
    expect(result?.needsFollowup).toBe(false);
    expect(result?.followupReasons).not.toContain("changes_requested");
    expect(result?.deferredSignals).toContain("reviewer_hold_no_pr_owned_findings");
  });

  it("keeps changes_requested when the reviewer envelope carries findings", () => {
    const result = computeLinkedPrHealth({
      ...base,
      reviewDecision: "CHANGES_REQUESTED",
      reviewerObservation: { actionable: true },
    });
    expect(result?.needsFollowup).toBe(true);
    expect(result?.followupReasons).toContain("changes_requested");
  });

  it("defers a failing reviewer-job check out of the follow-up signal", () => {
    process.env.PR_REVIEW_CHECK_NAMES = "review,ai pr review";
    try {
      const result = computeLinkedPrHealth({
        ...base,
        reviewDecision: null,
        checkFailures: [
          { name: "review", conclusion: "failure" },
          { name: "AI PR Review", conclusion: "timed_out" },
        ],
      });
      expect(result?.needsFollowup).toBe(false);
      expect(result?.failingChecks).toEqual([]);
      expect(result?.deferredSignals).toContain("reviewer_check_failure:review");
      expect(result?.deferredSignals).toContain("reviewer_check_failure:AI PR Review");
    } finally {
      delete process.env.PR_REVIEW_CHECK_NAMES;
    }
  });

  it("keeps genuine PR-owned check failures and pairs merge states with them", () => {
    process.env.PR_REVIEW_CHECK_NAMES = "review";
    try {
      const result = computeLinkedPrHealth({
        ...base,
        mergeStateStatus: "unstable",
        reviewDecision: null,
        checkFailures: [
          { name: "test", conclusion: "failure" },
          { name: "review", conclusion: "failure" },
        ],
      });
      expect(result?.needsFollowup).toBe(true);
      expect(result?.followupReasons).toContain("failing_checks");
      expect(result?.followupReasons).toContain("merge_state_unstable");
      expect(result?.deferredSignals).toContain("reviewer_check_failure:review");
    } finally {
      delete process.env.PR_REVIEW_CHECK_NAMES;
    }
  });
});
