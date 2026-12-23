// @vitest-environment node
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { __resetGitHubAppState } from "./github-auth";
import {
  fetchClosedPullRequests,
  fetchLinkedPrHealthInput,
  fetchPullRequestCheckFailures,
  fetchPullRequestCommitMessages,
  fetchPullRequestDetail,
  fetchPullRequestHeadSha,
  fetchPullRequestHealthSignals,
  fetchPullRequestLabels,
  fetchPullRequestListingEvidence,
  fetchPullRequestMergeState,
  fetchPullRequestPresence,
  fetchPullRequestReviewWaitState,
  fetchPullRequestState,
  fetchPullRequests,
  type GithubPR,
} from "./github-prs";

// #1784: co-located coverage for the github-prs fetchers. Token-mode bearer
// auth (github-prs-head-repo pattern): the real getHeadersAsync()/
// fetchWithRetry()/fetchPaginated() run; only global fetch is stubbed.
process.env.GITHUB_TOKEN = "test-token-for-github-prs-tests";

const fetchMock = vi.fn();

const T1 = "2026-01-01T00:00:00Z";
const T2 = "2026-01-02T00:00:00Z";
const T3 = "2026-01-03T00:00:00Z";

function jsonResponse(status: number, value: unknown, link?: string) {
  const headers = new Map<string, string>();
  if (link) headers.set("link", link);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name: string) => headers.get(name.toLowerCase()) ?? null },
    json: async () => value,
    text: async () => JSON.stringify(value),
  } as unknown as Response;
}

function prRecord(number: number, createdAt: string) {
  return {
    number,
    url: `https://github.com/org/repo/pull/${number}`,
    title: `PR ${number}`,
    state: "open",
    user: { login: `author-${number}` },
    head: { ref: `branch-${number}` },
    base: { ref: "main" },
    created_at: createdAt,
    updated_at: createdAt,
    merged_at: null,
    draft: false,
  };
}

function review(login: string, state: string, submittedAt: string) {
  return { user: { login }, state, submitted_at: submittedAt };
}

// #1871: a review record carrying the fields `fetchPullRequestReviewWaitState`
// derives the approval-at-head fact from (id for the tie-break, commit_id for
// the current-head check, body for the #1833 handoff envelope).
function waitReview(
  id: number,
  login: string,
  state: string,
  submittedAt: string,
  commitId: string,
  body?: string,
) {
  return { id, user: { login }, state, submitted_at: submittedAt, commit_id: commitId, body };
}

beforeAll(() => {
  vi.stubGlobal("fetch", fetchMock);
});

beforeEach(() => {
  __resetGitHubAppState();
  delete process.env.GITHUB_APP_ID;
  delete process.env.GITHUB_APP_INSTALLATION_ID;
  delete process.env.GITHUB_APP_PRIVATE_KEY;
  process.env.GITHUB_TOKEN = "test-token-for-github-prs-tests";
  fetchMock.mockReset();
});

afterEach(() => {
  delete process.env.GITHUB_TOKEN;
});

afterAll(() => {
  vi.unstubAllGlobals();
});

describe("fetchPullRequestListingEvidence (#1784)", () => {
  it("reports a complete listing with collected numbers for a single page without a next link", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, [prRecord(3, T3), prRecord(2, T3)]));

    await expect(fetchPullRequestListingEvidence("org/repo", null)).resolves.toEqual({
      numbers: new Set([3, 2]),
      complete: true,
      numbersUsable: true,
      absentProvenFrom: null,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("follows the rel=next link across pages and completes on the last page", async () => {
    const page2Url =
      "https://api.github.com/repos/org/repo/pulls?state=all&sort=created&direction=desc&per_page=100&page=2";
    fetchMock.mockImplementation(async (url: string) =>
      url === page2Url
        ? jsonResponse(200, [prRecord(2, T2)])
        : jsonResponse(200, [prRecord(3, T3)], `<${page2Url}>; rel="next"`),
    );

    await expect(fetchPullRequestListingEvidence("org/repo", null)).resolves.toEqual({
      numbers: new Set([3, 2]),
      complete: true,
      numbersUsable: true,
      absentProvenFrom: 3,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1]![0]).toBe(page2Url);
  });

  it("stops the read and reports numbersUsable=false on a record without a number", async () => {
    const page2Url =
      "https://api.github.com/repos/org/repo/pulls?state=all&sort=created&direction=desc&per_page=100&page=2";
    fetchMock.mockResolvedValue(
      jsonResponse(200, [prRecord(3, T3), { created_at: T3 }], `<${page2Url}>; rel="next"`),
    );

    await expect(fetchPullRequestListingEvidence("org/repo", null)).resolves.toEqual({
      numbers: new Set([3]),
      complete: false,
      numbersUsable: false,
      absentProvenFrom: null,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("stops early when the candidate number appears in the listing", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, [prRecord(4, T3), prRecord(2, T2)]));

    await expect(fetchPullRequestListingEvidence("org/repo", 2)).resolves.toEqual({
      numbers: new Set([4, 2]),
      complete: false,
      numbersUsable: true,
      absentProvenFrom: 4,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("proves absence from a closed created-at group and stops once the candidate is passed", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, [prRecord(10, T3), prRecord(8, T2), prRecord(7, T1)]));

    await expect(fetchPullRequestListingEvidence("org/repo", 9)).resolves.toEqual({
      numbers: new Set([10, 8, 7]),
      complete: false,
      numbersUsable: true,
      absentProvenFrom: 8,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("voids the order proof when a record lacks created_at but still collects numbers", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, [prRecord(3, T3), { number: 2 }]));

    await expect(fetchPullRequestListingEvidence("org/repo", null)).resolves.toEqual({
      numbers: new Set([3, 2]),
      complete: true,
      numbersUsable: true,
      absentProvenFrom: null,
    });
  });

  it("voids the order proof when records arrive out of created-at order", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, [prRecord(3, T2), prRecord(2, T3)]));

    await expect(fetchPullRequestListingEvidence("org/repo", null)).resolves.toEqual({
      numbers: new Set([3, 2]),
      complete: true,
      numbersUsable: true,
      absentProvenFrom: null,
    });
  });

  it("returns null when the listing read hits a non-2xx response", async () => {
    fetchMock.mockResolvedValue(jsonResponse(403, { message: "forbidden" }));

    await expect(fetchPullRequestListingEvidence("org/repo", 2)).resolves.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("fetchPullRequests / fetchClosedPullRequests (#1784)", () => {
  it("paginates fetchPullRequests across pages linked by the Link header", async () => {
    const page2Url = "https://api.github.com/repos/org/repo/pulls?state=open&per_page=100&page=2";
    fetchMock.mockImplementation(async (url: string) =>
      url === page2Url
        ? jsonResponse(200, [prRecord(2, T2)])
        : jsonResponse(200, [prRecord(3, T3)], `<${page2Url}>; rel="next"`),
    );

    const prs = await fetchPullRequests("org/repo");

    expect(prs.map((pr) => pr.number)).toEqual([3, 2]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1]![0]).toBe(page2Url);
  });

  it("caps fetchClosedPullRequests at maxItems without following the next link", async () => {
    const page2Url =
      "https://api.github.com/repos/org/repo/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=2";
    fetchMock.mockResolvedValue(
      jsonResponse(200, [prRecord(3, T3), prRecord(2, T2), prRecord(1, T1)], `<${page2Url}>; rel="next"`),
    );

    const prs = await fetchClosedPullRequests("org/repo", 2);

    expect(prs.map((pr) => pr.number)).toEqual([3, 2]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("fetchPullRequestHealthSignals (#1784)", () => {
  it("derives the decision from each reviewer's newest review by submitted_at", async () => {
    fetchMock.mockImplementation(async (url: string) =>
      url.includes("/reviews")
        ? jsonResponse(200, [
            review("alice", "CHANGES_REQUESTED", T1),
            review("alice", "APPROVED", T2),
            review("bob", "COMMENTED", T1),
          ])
        : jsonResponse(200, { mergeable_state: "dirty" }),
    );

    await expect(fetchPullRequestHealthSignals("org/repo", 42)).resolves.toEqual({
      reviewDecision: "APPROVED",
      mergeStateStatus: "dirty",
    });
  });

  it("lets CHANGES_REQUESTED beat APPROVED across reviewers", async () => {
    fetchMock.mockImplementation(async (url: string) =>
      url.includes("/reviews")
        ? jsonResponse(200, [review("alice", "APPROVED", T1), review("bob", "CHANGES_REQUESTED", T2)])
        : jsonResponse(200, { mergeable_state: "clean" }),
    );

    await expect(fetchPullRequestHealthSignals("org/repo", 42)).resolves.toEqual({
      reviewDecision: "CHANGES_REQUESTED",
      mergeStateStatus: "clean",
    });
  });

  it("ignores DISMISSED reviews without superseding the reviewer's other reviews", async () => {
    fetchMock.mockImplementation(async (url: string) =>
      url.includes("/reviews")
        ? jsonResponse(200, [review("alice", "APPROVED", T1), review("alice", "DISMISSED", T2)])
        : jsonResponse(200, { mergeable_state: "clean" }),
    );

    await expect(fetchPullRequestHealthSignals("org/repo", 42)).resolves.toEqual({
      reviewDecision: "APPROVED",
      mergeStateStatus: "clean",
    });
  });

  it("returns a null reviewDecision when no review carries a deciding state", async () => {
    fetchMock.mockImplementation(async (url: string) =>
      url.includes("/reviews")
        ? jsonResponse(200, [review("alice", "COMMENTED", T1), review("bob", "DISMISSED", T2)])
        : jsonResponse(200, { mergeable_state: "clean" }),
    );

    await expect(fetchPullRequestHealthSignals("org/repo", 42)).resolves.toEqual({
      reviewDecision: null,
      mergeStateStatus: "clean",
    });
  });

  it("maps a failing detail leg to a null mergeStateStatus while reviews still resolve", async () => {
    fetchMock.mockImplementation(async (url: string) =>
      url.includes("/reviews")
        ? jsonResponse(200, [review("alice", "CHANGES_REQUESTED", T1)])
        : jsonResponse(403, { message: "forbidden" }),
    );

    await expect(fetchPullRequestHealthSignals("org/repo", 42)).resolves.toEqual({
      reviewDecision: "CHANGES_REQUESTED",
      mergeStateStatus: null,
    });
  });

  it("maps a failing reviews leg to a null reviewDecision while merge state still resolves", async () => {
    fetchMock.mockImplementation(async (url: string) =>
      url.includes("/reviews")
        ? jsonResponse(403, { message: "forbidden" })
        : jsonResponse(200, { mergeable_state: "clean" }),
    );

    await expect(fetchPullRequestHealthSignals("org/repo", 42)).resolves.toEqual({
      reviewDecision: null,
      mergeStateStatus: "clean",
    });
  });
});

describe("fetchPullRequestReviewWaitState (#1871)", () => {
  // The legs: head detail, reviews, check-runs, and commit-status contexts at
  // the head (#1871 review: CI is reported on both surfaces).
  function mockWaitState(opts: {
    headSha?: string | null;
    headStatus?: number;
    reviews?: unknown;
    reviewsStatus?: number;
    checkRuns?: unknown;
    checkStatus?: number;
    statusContexts?: Array<{ state?: string; context?: string }>;
    statusStatus?: number;
  }) {
    const {
      headSha = "bbb2",
      headStatus = 200,
      reviews = [],
      reviewsStatus = 200,
      checkRuns = [],
      checkStatus = 200,
      statusContexts = [],
      statusStatus = 200,
    } = opts;
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("/reviews")) {
        return reviewsStatus === 200 ? jsonResponse(200, reviews) : jsonResponse(reviewsStatus, { message: "forbidden" });
      }
      if (url.includes("/check-runs")) {
        return checkStatus === 200 ? jsonResponse(200, { check_runs: checkRuns }) : jsonResponse(checkStatus, { message: "forbidden" });
      }
      if (url.includes("/status")) {
        // Mirror GitHub's combined-state rule: failure if any context fails or
        // errors, pending if any is pending (or there are none), else success.
        const state =
          statusContexts.length === 0
            ? "pending"
            : statusContexts.some((s) => s.state === "failure" || s.state === "error")
              ? "failure"
              : statusContexts.some((s) => s.state === "pending")
                ? "pending"
                : "success";
        return statusStatus === 200
          ? jsonResponse(200, { state, statuses: statusContexts, total_count: statusContexts.length, sha: headSha })
          : jsonResponse(statusStatus, { message: "forbidden" });
      }
      return headStatus === 200 ? jsonResponse(200, { head: { sha: headSha } }) : jsonResponse(headStatus, { message: "not found" });
    });
  }

  // #1871: the wait certifies only a CONFIGURED reviewer's APPROVED review whose
  // body carries a POSITIVELY approving handoff bound to the head (the
  // producer's `approve` verdict with a non-abstaining result). This is that
  // genuine approve document.
  function approveBody(headSha: string): string {
    const doc = {
      schema: "review-handoff/v1",
      review_id: "r-approve",
      head_sha: headSha,
      verdict: "approve",
      review_result: "clean",
      required_checks: "complete",
      items: [],
      items_total: 0,
      items_truncated: false,
      unresolved_requirement_ids: [],
      unresolved_required_checks: [],
      unresolved_review_obligations: [],
      derived_obligation_state: "complete",
    };
    return `<!-- ai-pr-reviewer-handoff:v1 -->\n\`\`\`json\n${JSON.stringify(doc)}\n\`\`\``;
  }

  // #1871 review: the contradictory-proof negative — a native APPROVED over a
  // handoff that does NOT authorize approval (request_changes verdict, partial
  // abstention, incomplete checks). It certifies nothing.
  function withholdBody(headSha: string): string {
    const doc = {
      schema: "review-handoff/v1",
      review_id: "r-hold",
      head_sha: headSha,
      verdict: "request_changes",
      review_result: "partial",
      required_checks: "incomplete",
      items: [],
      items_total: 0,
      items_truncated: false,
      unresolved_requirement_ids: [],
      unresolved_required_checks: [],
      unresolved_review_obligations: [],
      derived_obligation_state: "unavailable",
    };
    return `<!-- ai-pr-reviewer-handoff:v1 -->\n\`\`\`json\n${JSON.stringify(doc)}\n\`\`\``;
  }

  // #1871: the approval fact certifies only a configured reviewer identity, so
  // the approval-at-head tests configure the logins they exercise.
  beforeEach(() => {
    process.env.PR_REVIEWER_IDENTITIES = "saffron[bot],human-reviewer";
  });
  afterEach(() => {
    delete process.env.PR_REVIEWER_IDENTITIES;
  });

  it("reports the live head, the approval-at-head fact, and the CI verdict", async () => {
    mockWaitState({ headSha: "bbb2", reviews: [], checkRuns: [] });

    await expect(fetchPullRequestReviewWaitState("org/repo", 42)).resolves.toEqual({
      headSha: "bbb2",
      approvalAtHead: false,
      checkStatus: "green",
      reviews: [],
    });
  });

  it("returns null when the head itself is unreadable", async () => {
    mockWaitState({ headStatus: 404 });

    await expect(fetchPullRequestReviewWaitState("org/repo", 42)).resolves.toBeNull();
  });

  // The blocker fix: the aggregate decision lets a standing changes-request from
  // any reviewer mask an approval at the candidate head. The wait's approval fact
  // must not.
  it("a stale changes-request at an older head does NOT block an approval at the current head", async () => {
    mockWaitState({
      headSha: "bbb2",
      reviews: [
        waitReview(100, "human-reviewer", "CHANGES_REQUESTED", T1, "aaa1"),
        waitReview(200, "saffron[bot]", "APPROVED", T2, "bbb2", approveBody("bbb2")),
      ],
      checkRuns: [],
    });

    await expect(fetchPullRequestReviewWaitState("org/repo", 42)).resolves.toMatchObject({
      headSha: "bbb2",
      approvalAtHead: true,
    });
  });

  it("a changes-request NEWER than the approval blocks it (a current changes-request)", async () => {
    mockWaitState({
      headSha: "bbb2",
      reviews: [
        waitReview(200, "saffron[bot]", "APPROVED", T1, "bbb2"),
        waitReview(300, "human-reviewer", "CHANGES_REQUESTED", T2, "bbb2"),
      ],
      checkRuns: [],
    });

    await expect(fetchPullRequestReviewWaitState("org/repo", 42)).resolves.toMatchObject({
      approvalAtHead: false,
    });
  });

  it("an approval at an OLDER head does not prove the wait (the candidate is unapproved)", async () => {
    mockWaitState({
      headSha: "bbb2",
      reviews: [waitReview(100, "saffron[bot]", "APPROVED", T1, "aaa1")],
      checkRuns: [],
    });

    await expect(fetchPullRequestReviewWaitState("org/repo", 42)).resolves.toMatchObject({
      approvalAtHead: false,
    });
  });

  it("a reviewer's own later approval withdraws their earlier changes-request", async () => {
    mockWaitState({
      headSha: "bbb2",
      reviews: [
        waitReview(100, "human-reviewer", "CHANGES_REQUESTED", T1, "bbb2"),
        waitReview(200, "human-reviewer", "APPROVED", T2, "bbb2", approveBody("bbb2")),
      ],
      checkRuns: [],
    });

    await expect(fetchPullRequestReviewWaitState("org/repo", 42)).resolves.toMatchObject({
      approvalAtHead: true,
    });
  });

  it("a native APPROVED over a non-approving handoff certifies nothing (contradictory proof, #1871 review)", async () => {
    mockWaitState({
      headSha: "bbb2",
      reviews: [waitReview(200, "saffron[bot]", "APPROVED", T1, "bbb2", withholdBody("bbb2"))],
      checkRuns: [],
    });

    await expect(fetchPullRequestReviewWaitState("org/repo", 42)).resolves.toMatchObject({
      approvalAtHead: false,
    });
  });

  it("a later COMMENTED withheld/no-verdict handoff from the approving reviewer is not ignored (#1871 review)", async () => {
    mockWaitState({
      headSha: "bbb2",
      reviews: [
        waitReview(200, "saffron[bot]", "APPROVED", T1, "bbb2", approveBody("bbb2")),
        waitReview(300, "saffron[bot]", "COMMENTED", T2, "bbb2", withholdBody("bbb2")),
      ],
      checkRuns: [],
    });

    await expect(fetchPullRequestReviewWaitState("org/repo", 42)).resolves.toMatchObject({
      approvalAtHead: false,
    });
  });

  it("a later plain COMMENTED review without a machine surface does not veto the approval", async () => {
    mockWaitState({
      headSha: "bbb2",
      reviews: [
        waitReview(200, "saffron[bot]", "APPROVED", T1, "bbb2", approveBody("bbb2")),
        waitReview(300, "saffron[bot]", "COMMENTED", T2, "bbb2"),
      ],
      checkRuns: [],
    });

    await expect(fetchPullRequestReviewWaitState("org/repo", 42)).resolves.toMatchObject({
      approvalAtHead: true,
    });
  });

  it("a reviewer's own later changes-request after an approval blocks it", async () => {
    mockWaitState({
      headSha: "bbb2",
      reviews: [
        waitReview(200, "human-reviewer", "APPROVED", T1, "bbb2"),
        waitReview(300, "human-reviewer", "CHANGES_REQUESTED", T2, "bbb2"),
      ],
      checkRuns: [],
    });

    await expect(fetchPullRequestReviewWaitState("org/repo", 42)).resolves.toMatchObject({
      approvalAtHead: false,
    });
  });

  it("non-disposition reviews (COMMENTED / DISMISSED) never decide the approval fact", async () => {
    mockWaitState({
      headSha: "bbb2",
      reviews: [
        waitReview(100, "human-reviewer", "COMMENTED", T1, "bbb2"),
        waitReview(200, "saffron[bot]", "DISMISSED", T2, "bbb2"),
      ],
      checkRuns: [],
    });

    await expect(fetchPullRequestReviewWaitState("org/repo", 42)).resolves.toMatchObject({
      approvalAtHead: false,
    });
  });

  it("maps a failing reviews leg to approvalAtHead=null while head and CI still resolve", async () => {
    mockWaitState({ headSha: "bbb2", reviewsStatus: 403, checkRuns: [] });

    await expect(fetchPullRequestReviewWaitState("org/repo", 42)).resolves.toEqual({
      headSha: "bbb2",
      approvalAtHead: null,
      checkStatus: "green",
      reviews: null,
    });
  });

  it("reports a failing CI verdict at the head", async () => {
    mockWaitState({
      headSha: "bbb2",
      reviews: [waitReview(200, "saffron[bot]", "APPROVED", T1, "bbb2", approveBody("bbb2"))],
      checkRuns: [{ status: "completed", conclusion: "failure" }],
    });

    await expect(fetchPullRequestReviewWaitState("org/repo", 42)).resolves.toMatchObject({
      approvalAtHead: true,
      checkStatus: "failing",
    });
  });

  it("reports an in-flight check run as unknown CI (green is not proven by absence)", async () => {
    mockWaitState({
      headSha: "bbb2",
      reviews: [],
      checkRuns: [{ status: "in_progress", conclusion: null }],
    });

    await expect(fetchPullRequestReviewWaitState("org/repo", 42)).resolves.toMatchObject({
      checkStatus: "unknown",
    });
  });

  it("reports unknown CI for a completed run whose conclusion is not success-equivalent (#1871 review)", async () => {
    mockWaitState({
      headSha: "bbb2",
      reviews: [],
      checkRuns: [{ status: "completed", conclusion: "startup_failure" }],
    });

    await expect(fetchPullRequestReviewWaitState("org/repo", 42)).resolves.toMatchObject({
      checkStatus: "unknown",
    });
  });

  it("reports green CI only for explicit success-equivalent conclusions (#1871 review)", async () => {
    mockWaitState({
      headSha: "bbb2",
      reviews: [],
      checkRuns: [
        { status: "completed", conclusion: "success" },
        { status: "completed", conclusion: "skipped" },
        { status: "completed", conclusion: "NEUTRAL" },
      ],
    });

    await expect(fetchPullRequestReviewWaitState("org/repo", 42)).resolves.toMatchObject({
      checkStatus: "green",
    });
  });

  // #1871 review: CI is reported on TWO surfaces. A failing or pending commit
  // status context must not pass the wait proof even when check runs are green
  // or empty — CI is then not proven green.
  it("reports failing CI when a commit status context fails despite empty check runs (#1871 review)", async () => {
    mockWaitState({
      headSha: "bbb2",
      reviews: [],
      checkRuns: [],
      statusContexts: [{ state: "failure", context: "ci/external" }],
    });

    await expect(fetchPullRequestReviewWaitState("org/repo", 42)).resolves.toMatchObject({
      checkStatus: "failing",
    });
  });

  it("reports unknown CI when a commit status context is still pending (#1871 review)", async () => {
    mockWaitState({
      headSha: "bbb2",
      reviews: [],
      checkRuns: [{ status: "completed", conclusion: "success" }],
      statusContexts: [{ state: "pending", context: "ci/external" }],
    });

    await expect(fetchPullRequestReviewWaitState("org/repo", 42)).resolves.toMatchObject({
      checkStatus: "unknown",
    });
  });

  it("fails closed to unknown CI when the status-contexts read fails (#1871 review)", async () => {
    mockWaitState({
      headSha: "bbb2",
      reviews: [],
      checkRuns: [{ status: "completed", conclusion: "success" }],
      statusStatus: 500,
    });

    await expect(fetchPullRequestReviewWaitState("org/repo", 42)).resolves.toMatchObject({
      checkStatus: "unknown",
    });
  });

  it("keeps a check-runs-only repo green: no status contexts is vacuous, not pending (#1871 review)", async () => {
    mockWaitState({
      headSha: "bbb2",
      reviews: [],
      checkRuns: [{ status: "completed", conclusion: "success" }],
      statusContexts: [],
    });

    await expect(fetchPullRequestReviewWaitState("org/repo", 42)).resolves.toMatchObject({
      checkStatus: "green",
    });
  });
});

describe("fetchPullRequestPresence (#1784)", () => {
  it("returns present on a 2xx response", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { number: 42 }));

    await expect(fetchPullRequestPresence("org/repo", 42)).resolves.toBe("present");
  });

  it("returns deleted on a 404 response", async () => {
    fetchMock.mockResolvedValue(jsonResponse(404, { message: "Not Found" }));

    await expect(fetchPullRequestPresence("org/repo", 42)).resolves.toBe("deleted");
  });

  it("returns unknown on a non-404 error status", async () => {
    fetchMock.mockResolvedValue(jsonResponse(403, { message: "forbidden" }));

    await expect(fetchPullRequestPresence("org/repo", 42)).resolves.toBe("unknown");
  });

  it("returns unknown when the fetch rejects", async () => {
    fetchMock.mockRejectedValue(new Error("network down"));

    await expect(fetchPullRequestPresence("org/repo", 42)).resolves.toBe("unknown");
  });
});

describe("fetchPullRequestMergeState (#1784)", () => {
  it("maps mergeable_state and mergeable on a 2xx response", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(200, { mergeable_state: "dirty", mergeable: false, head: { sha: "abc1234" } }),
    );

    await expect(fetchPullRequestMergeState("org/repo", 42)).resolves.toEqual({
      mergeableState: "dirty",
      mergeable: false,
      // #1866: the same read carries the PR's live head.
      headSha: "abc1234",
    });
  });

  it("returns nulls on a non-2xx response", async () => {
    fetchMock.mockResolvedValue(jsonResponse(404, { message: "Not Found" }));

    await expect(fetchPullRequestMergeState("org/repo", 42)).resolves.toEqual({
      mergeableState: null,
      mergeable: null,
      headSha: null,
    });
  });

  it("returns nulls when the fetch rejects", async () => {
    fetchMock.mockRejectedValue(new Error("network down"));

    await expect(fetchPullRequestMergeState("org/repo", 42)).resolves.toEqual({
      mergeableState: null,
      mergeable: null,
      headSha: null,
    });
  });
});

describe("fetchPullRequestCheckFailures (#1784)", () => {
  it("keeps failure-shaped conclusions case-insensitively and maps missing names to unknown", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(200, {
        check_runs: [
          { name: "lint", conclusion: "FAILURE" },
          { name: "docs", conclusion: "success" },
          { conclusion: "cancelled" },
          { name: "nightly", conclusion: "Timed_Out" },
          { name: "gate", conclusion: "action_required" },
          { name: "skip", conclusion: "skipped" },
        ],
      }),
    );

    await expect(fetchPullRequestCheckFailures("org/repo", "feature/x")).resolves.toEqual([
      { name: "lint", conclusion: "FAILURE" },
      { name: "unknown", conclusion: "cancelled" },
      { name: "nightly", conclusion: "Timed_Out" },
      { name: "gate", conclusion: "action_required" },
    ]);
  });

  it("returns an empty list on a non-2xx response", async () => {
    fetchMock.mockResolvedValue(jsonResponse(403, { message: "forbidden" }));

    await expect(fetchPullRequestCheckFailures("org/repo", "main")).resolves.toEqual([]);
  });

  it("returns an empty list when the fetch rejects", async () => {
    fetchMock.mockRejectedValue(new Error("network down"));

    await expect(fetchPullRequestCheckFailures("org/repo", "main")).resolves.toEqual([]);
  });
});

describe("fetchPullRequestDetail (#1784)", () => {
  it("maps the full detail payload", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(200, {
        state: "open",
        merged_at: null,
        draft: false,
        head: { sha: "abc123", ref: "feature", repo: { full_name: "fork/repo" } },
        user: { login: "alice" },
        title: "Title",
        body: "Body",
        html_url: "https://github.com/org/repo/pull/42",
      }),
    );

    await expect(fetchPullRequestDetail("org/repo", 42)).resolves.toEqual({
      state: "open",
      mergedAt: null,
      draft: false,
      headSha: "abc123",
      headRef: "feature",
      headRepoFullName: "fork/repo",
      author: "alice",
      title: "Title",
      body: "Body",
      htmlUrl: "https://github.com/org/repo/pull/42",
    });
  });

  it("returns null on a non-2xx response", async () => {
    fetchMock.mockResolvedValue(jsonResponse(404, { message: "Not Found" }));

    await expect(fetchPullRequestDetail("org/repo", 42)).resolves.toBeNull();
  });

  it("returns null when the fetch rejects", async () => {
    fetchMock.mockRejectedValue(new Error("network down"));

    await expect(fetchPullRequestDetail("org/repo", 42)).resolves.toBeNull();
  });
});

describe("fetchPullRequestState (#1784)", () => {
  it("maps state and merged_at on a 2xx response", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { state: "closed", merged_at: T2 }));

    await expect(fetchPullRequestState("org/repo", 42)).resolves.toEqual({ state: "closed", mergedAt: T2 });
  });

  it("returns nulls on a non-2xx response", async () => {
    fetchMock.mockResolvedValue(jsonResponse(404, { message: "Not Found" }));

    await expect(fetchPullRequestState("org/repo", 42)).resolves.toEqual({ state: null, mergedAt: null });
  });
});

describe("fetchPullRequestHeadSha (#1784)", () => {
  it("returns head.sha on a 2xx response", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { head: { sha: "sha-1" } }));

    await expect(fetchPullRequestHeadSha("org/repo", 42)).resolves.toBe("sha-1");
  });

  it("returns null on a non-2xx response", async () => {
    fetchMock.mockResolvedValue(jsonResponse(404, { message: "Not Found" }));

    await expect(fetchPullRequestHeadSha("org/repo", 42)).resolves.toBeNull();
  });
});

describe("fetchPullRequestLabels (#1784)", () => {
  it("collects label names and skips records without one", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, [{ name: "bug" }, {}, { name: "p1" }]));

    await expect(fetchPullRequestLabels("org/repo", 42)).resolves.toEqual(["bug", "p1"]);
  });

  it("returns null on a non-2xx response", async () => {
    fetchMock.mockResolvedValue(jsonResponse(403, { message: "forbidden" }));

    await expect(fetchPullRequestLabels("org/repo", 42)).resolves.toBeNull();
  });
});

describe("fetchPullRequestCommitMessages (#1784)", () => {
  it("maps commit messages and drops empty ones", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(200, [{ commit: { message: "first" } }, { commit: { message: "" } }, {}]),
    );

    await expect(fetchPullRequestCommitMessages("org/repo", 42)).resolves.toEqual(["first"]);
  });
});

describe("fetchLinkedPrHealthInput (#1784)", () => {
  it("maps merged/closed/open states and merges the health signals", async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("/reviews")) return jsonResponse(200, [review("alice", "CHANGES_REQUESTED", T1)]);
      if (url.includes("/check-runs")) {
        return jsonResponse(200, { check_runs: [{ name: "ci", conclusion: "failure" }] });
      }
      return jsonResponse(200, { mergeable_state: "dirty" });
    });

    const base: GithubPR = {
      number: 42,
      url: "https://github.com/org/repo/pull/42",
      title: "PR 42",
      state: "open",
      user: { login: "alice" },
      head: { ref: "feature-x" },
      base: { ref: "main" },
      created_at: T1,
      updated_at: T1,
      merged_at: null,
      draft: false,
    };

    const open = await fetchLinkedPrHealthInput("org/repo", base);
    expect(open).toEqual({
      url: base.url,
      number: 42,
      state: "open",
      draft: false,
      mergedAt: null,
      mergeStateStatus: "dirty",
      reviewDecision: "CHANGES_REQUESTED",
      checkFailures: [{ name: "ci", conclusion: "failure" }],
      reviewerObservation: null,
    });

    const merged = await fetchLinkedPrHealthInput("org/repo", { ...base, state: "closed", merged_at: T2 });
    expect(merged.state).toBe("merged");
    expect(merged.mergedAt).toBe(T2);

    const closed = await fetchLinkedPrHealthInput("org/repo", { ...base, state: "closed" });
    expect(closed.state).toBe("closed");
  });
});

describe("fetchPullRequestHeadSha retry behavior (#1784)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("retries a 503 and resolves with the retried response", async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse(503, { message: "server error" }))
      .mockResolvedValueOnce(jsonResponse(200, { head: { sha: "sha-after-retry" } }));

    const promise = fetchPullRequestHeadSha("org/repo", 42);
    await vi.advanceTimersByTimeAsync(2000);

    await expect(promise).resolves.toBe("sha-after-retry");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
describe("fetchLinkedPrHealthInput reviewer observation (#1833)", () => {
  const HEAD = "c".repeat(40);
  const HOLD_DOC = {
    schema: "review-handoff/v1",
    review_id: "r-1",
    head_sha: HEAD,
    verdict: "request_changes",
    review_result: "partial",
    required_checks: "incomplete",
    items: [],
    items_total: 0,
    items_truncated: false,
    unresolved_requirement_ids: [],
    unresolved_required_checks: [],
    unresolved_review_obligations: [],
    derived_obligation_state: "unavailable",
  };
  const holdBody = `**Review unavailable**\n\n<!-- ai-pr-reviewer-handoff:v1 -->\n\`\`\`json\n${JSON.stringify(HOLD_DOC)}\n\`\`\``;

  function prHead() {
    return {
      number: 42,
      url: "https://github.com/org/repo/pull/42",
      title: "PR 42",
      state: "open",
      user: { login: "itsmiso-ai" },
      head: { ref: "feature-x", sha: HEAD },
      base: { ref: "main" },
      created_at: T1,
      updated_at: T1,
      merged_at: null,
      draft: false,
    } as GithubPR;
  }

  it("withholds the signal only when every pending changes-request is a current reviewer hold", async () => {
    process.env.PR_REVIEWER_IDENTITIES = "saffron[bot]";
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("/reviews")) {
        return jsonResponse(200, [{ user: { login: "saffron[bot]" }, state: "CHANGES_REQUESTED", submitted_at: T2, body: holdBody }]);
      }
      if (url.includes("/check-runs")) return jsonResponse(200, { check_runs: [] });
      return jsonResponse(200, { mergeable_state: "blocked" });
    });
    try {
      const input = await fetchLinkedPrHealthInput("org/repo", prHead());
      expect(input.reviewDecision).toBe("CHANGES_REQUESTED");
      expect(input.reviewerObservation).toEqual({ actionable: false });
    } finally {
      delete process.env.PR_REVIEWER_IDENTITIES;
    }
  });

  it("a pending human changes-request is never suppressed by a reviewer hold", async () => {
    process.env.PR_REVIEWER_IDENTITIES = "saffron[bot]";
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("/reviews")) {
        return jsonResponse(200, [
          { user: { login: "saffron[bot]" }, state: "CHANGES_REQUESTED", submitted_at: T2, body: holdBody },
          { user: { login: "octocat" }, state: "CHANGES_REQUESTED", submitted_at: T2, body: "guard the null case" },
        ]);
      }
      if (url.includes("/check-runs")) return jsonResponse(200, { check_runs: [] });
      return jsonResponse(200, { mergeable_state: "blocked" });
    });
    try {
      const input = await fetchLinkedPrHealthInput("org/repo", prHead());
      expect(input.reviewerObservation).toBeNull();
    } finally {
      delete process.env.PR_REVIEWER_IDENTITIES;
    }
  });

  it("no reviewer identities configured means no extra read and no observation", async () => {
    delete process.env.PR_REVIEWER_IDENTITIES;
    let reviewReads = 0;
    fetchMock.mockImplementation(async (url: string) => {
      if (url.includes("/reviews")) {
        reviewReads++;
        return jsonResponse(200, [{ user: { login: "octocat" }, state: "CHANGES_REQUESTED", submitted_at: T2 }]);
      }
      if (url.includes("/check-runs")) return jsonResponse(200, { check_runs: [] });
      return jsonResponse(200, { mergeable_state: "blocked" });
    });
    const input = await fetchLinkedPrHealthInput("org/repo", prHead());
    expect(input.reviewDecision).toBe("CHANGES_REQUESTED");
    expect(input.reviewerObservation).toBeNull();
    // The aggregate decision still comes from the health-signals read; the
    // observation read is skipped entirely when no reviewer is configured.
    expect(reviewReads).toBe(1);
  });
});
