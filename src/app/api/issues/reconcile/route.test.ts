import { describe, expect, it, vi, beforeEach } from "vitest";
import { TEST_AGENT_TOKEN as mockToken, makeDispatchEnvMock, authedRequest } from "@/test/route-helpers";

process.env.DISPATCH_AGENT_TOKEN = mockToken;

vi.mock("@/lib/dispatch-env", () => makeDispatchEnvMock());

const { mocks, prismaMocks, githubMocks, configMocks, reconciliationMocks } = vi.hoisted(() => ({
  mocks: {
    acquireLock: vi.fn().mockResolvedValue({ locked: true, runId: "test-run" }),
    releaseLock: vi.fn().mockResolvedValue(undefined),
    auditLogFindMany: vi.fn().mockResolvedValue([]),
    // #1641: the deleted-PR reap is stubbed here so the route test never
    // calls the forge. The real reap is covered by the unit suite and by the
    // real-PostgreSQL integration test.
    reconcileDeletedPrFixItems: vi.fn(async () => ({ checked: 0, markedStale: 0, errored: 0 })),
  },
  prismaMocks: {
    issueFindMany: vi.fn((_args?: unknown) => Promise.resolve([] as any)),
    issueUpdate: vi.fn(() => Promise.resolve({} as any)),
    // Mirror repair (#1730 review): compare-and-set clearing of a stale cached
    // `closedAt`; defaults to "row still held the observed value" (count 1).
    issueUpdateMany: vi.fn(() => Promise.resolve({ count: 1 } as any)),
    issueLaneCreate: vi.fn((_args: { data: any }) => Promise.resolve({} as any)),
    transaction: vi.fn(async (ops: unknown[]) => Promise.all(ops as Promise<unknown>[])),
    auditLogCreate: vi.fn((_args: any) => Promise.resolve({} as any)),
    // #1727: the skip-annotation dedupe read; defaults to "no prior skip" so
    // the first annotation always writes.
    auditLogFindFirst: vi.fn(async (_args?: any) => null as any),
    auditRows: [] as Array<Record<string, any>>,
    prFixQueueItemFindMany: vi.fn(() => Promise.resolve([] as any)),
    prFixQueueItemUpdateMany: vi.fn(() => Promise.resolve({ count: 0 } as any)),
    lifecycleRows: [] as Array<Record<string, any>>,
    // #1727 reopen-evidence read: defaults to "no reopen observed" so
    // pre-#1727 tests keep their close behavior.
    lifecycleEventFindMany: vi.fn(async (_args?: any) => [] as any[]),
  },
  githubMocks: {
    fetchPullRequests: vi.fn(() => Promise.resolve([] as any)),
    fetchClosedPullRequests: vi.fn(() => Promise.resolve([] as any)),
    fetchIssues: vi.fn(() => Promise.resolve([] as any)),
    fetchLinkedPrHealthInput: vi.fn(),
    // #1727 review: live re-read before a close — open by default so close
    // suites keep closing.
    fetchIssue: vi.fn(async () => ({ state: "open" } as any)),
    // #1727 review: reopen confirmation over the timeline. Every close
    // candidate owes this read, so the default answers "clean timeline"
    // (nothing reopened after the merge) and keeps close suites closing;
    // suites that pin a post-merge reopen override it with the time.
    fetchReopenAfter: vi.fn(async () => null as any),
    // The credential check in front of the no-tracked-repos reap (#1652
    // review): resolves by default so the reap runs; the skip test rejects it.
    getGitHubToken: vi.fn(async () => "test-token"),
  },
  configMocks: {
    getSyncRepos: vi.fn(() => Promise.resolve([] as any)),
  },
  reconciliationMocks: {
    executeActions: vi.fn((_actions: unknown, _labels: unknown) => Promise.resolve([] as any)),
  },
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    auditLog: {
      findMany: mocks.auditLogFindMany,
      findFirst: prismaMocks.auditLogFindFirst,
      create: vi.fn(async (args: any) => {
        prismaMocks.auditRows.push({ ...args.data, createdAt: new Date() });
        return prismaMocks.auditLogCreate(args);
      }),
    },
    issue: {
      findMany: prismaMocks.issueFindMany,
      update: prismaMocks.issueUpdate,
      updateMany: prismaMocks.issueUpdateMany,
    },
    issueLane: { create: prismaMocks.issueLaneCreate },
        $transaction: prismaMocks.transaction,
    prFixQueueItem: { findMany: prismaMocks.prFixQueueItemFindMany, updateMany: prismaMocks.prFixQueueItemUpdateMany },
    issueLifecycleEvent: {
      create: vi.fn(async ({ data }: any) => {
        prismaMocks.lifecycleRows.push({ ...data });
        return data;
      }),
      upsert: vi.fn(async ({ where, create }: any) => {
        const existing = prismaMocks.lifecycleRows.find((row) => row.dedupeKey === where.dedupeKey);
        if (existing) return existing;
        prismaMocks.lifecycleRows.push({ ...create });
        return create;
      }),
      findMany: prismaMocks.lifecycleEventFindMany,
    },
  },
}));

vi.mock("@/lib/github", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/github")>()),
  fetchPullRequests: githubMocks.fetchPullRequests,
  fetchClosedPullRequests: githubMocks.fetchClosedPullRequests,
  fetchIssues: githubMocks.fetchIssues,
  fetchIssue: githubMocks.fetchIssue,
  fetchReopenAfter: githubMocks.fetchReopenAfter,
  fetchLinkedPrHealthInput: githubMocks.fetchLinkedPrHealthInput,
  getGitHubToken: githubMocks.getGitHubToken,
}));

vi.mock("@/lib/pr-fix-queue", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/pr-fix-queue")>()),
  reconcileDeletedPrFixItems: mocks.reconcileDeletedPrFixItems,
}));

vi.mock("@/lib/config", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/config")>()),
  getSyncRepos: configMocks.getSyncRepos,
}));

vi.mock("@/lib/sync-lock", () => ({
  acquireLock: mocks.acquireLock,
  releaseLock: mocks.releaseLock,
}));

vi.mock("@/lib/issue-reconciliation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/issue-reconciliation")>()),
  executeActions: reconciliationMocks.executeActions,
}));

import { GET, POST } from "./route";
import { ReopenTimelineUnboundedError, ReopenTimelineUnreadableError } from "@/lib/github";
import {
  REOPEN_TIMELINE_UNREADABLE_NOTE,
  REOPEN_CLOSE_CACHE_CLEARED_NOTE,
  CLOSE_AUTHORITY_AMBIGUOUS_MERGE_NOTE,
} from "@/lib/issue-reconciliation";
import { resetAuthCaches } from "@/lib/auth";
import { resetRateLimits } from "@/lib/rate-limit";

function request(urlString: string, includeAuth = true) {
  return authedRequest(urlString, { includeAuth });
}

describe("POST /api/issues/reconcile", () => {
  beforeEach(() => {
    delete process.env.DISPATCH_AUTH_MODE;
    resetAuthCaches();
    // Reset process-global per-actor rate-limit windows per test (see claim suite).
    resetRateLimits();
    vi.clearAllMocks();
    mocks.acquireLock.mockResolvedValue({ locked: true, runId: "test-run" });
    mocks.releaseLock.mockResolvedValue(undefined);
    mocks.reconcileDeletedPrFixItems.mockResolvedValue({ checked: 0, markedStale: 0, errored: 0 });
  });

  it("returns 409 when another reconciliation holds the lock", async () => {
    mocks.acquireLock.mockResolvedValue({ locked: false });

    const res = await POST(authedRequest("http://localhost/api/issues/reconcile", { method: "POST" }));

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ locked: true });
    expect(mocks.acquireLock).toHaveBeenCalledWith("reconcile");
    expect(mocks.releaseLock).not.toHaveBeenCalled();
  });

  it("runs the deleted-PR reap even with no tracked repos (#1651)", async () => {
    // The reap is item-driven: it names each row's own repository directly,
    // so the no-tracked-repos early return must not skip it. A row whose PR
    // was deleted upstream must not stay dispatchable because the instance
    // (or the `repo` filter) tracks nothing. The 404 stays the answer, and
    // it reports the reap counts (#1652 review).
    configMocks.getSyncRepos.mockResolvedValue([]);
    mocks.reconcileDeletedPrFixItems.mockResolvedValue({ checked: 2, markedStale: 1, errored: 0 });

    const res = await POST(authedRequest("http://localhost/api/issues/reconcile", { method: "POST", body: {} }));

    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({
      error: "No tracked repos found",
      prFixQueueDeletedChecked: 2,
      prFixQueueDeletedMarked: 1,
      prFixQueueDeletedErrored: 0,
    });
    expect(mocks.reconcileDeletedPrFixItems).toHaveBeenCalledTimes(1);
    // The repo-list-driven work stays skipped on this path.
    expect(githubMocks.fetchPullRequests).not.toHaveBeenCalled();
    expect(githubMocks.fetchClosedPullRequests).not.toHaveBeenCalled();
  });

  it("still returns the 404 when the deleted-PR reap fails on the no-tracked-repos path (#1651)", async () => {
    // A failed reap is reported in the logs and in the counts, and never
    // turns the "no repos" answer into a 500.
    configMocks.getSyncRepos.mockResolvedValue([]);
    mocks.reconcileDeletedPrFixItems.mockRejectedValueOnce(new Error("forge unreachable"));

    const res = await POST(authedRequest("http://localhost/api/issues/reconcile", { method: "POST", body: {} }));

    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({
      error: "No tracked repos found",
      prFixQueueDeletedChecked: 0,
      prFixQueueDeletedMarked: 0,
      prFixQueueDeletedErrored: 1,
    });
    expect(mocks.reconcileDeletedPrFixItems).toHaveBeenCalledTimes(1);
    expect(githubMocks.fetchPullRequests).not.toHaveBeenCalled();
    expect(githubMocks.fetchClosedPullRequests).not.toHaveBeenCalled();
  });

  it("skips the deleted-PR reap when no GitHub credential is configured (#1652 review)", async () => {
    // Without a credential every presence probe answers `unknown` before it
    // reaches the forge, each due row still counts as considered and is
    // stamped, and a doomed pass rotates the 1-hour re-verify window on
    // clean-looking zero-error counts without reaping anything. Skip the reap
    // and say so in the body instead.
    configMocks.getSyncRepos.mockResolvedValue([]);
    githubMocks.getGitHubToken.mockRejectedValueOnce(new Error("GITHUB_TOKEN environment variable is not set"));

    const res = await POST(authedRequest("http://localhost/api/issues/reconcile", { method: "POST", body: {} }));

    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({
      error: "No tracked repos found",
      prFixQueueDeletedChecked: 0,
      prFixQueueDeletedMarked: 0,
      prFixQueueDeletedErrored: 0,
      prFixQueueDeletedReapSkipped: "no-github-credential",
    });
    expect(mocks.reconcileDeletedPrFixItems).not.toHaveBeenCalled();
  });
});

describe("GET /api/issues/reconcile", () => {
  beforeEach(() => {
    delete process.env.DISPATCH_AUTH_MODE;
    resetAuthCaches();
    vi.clearAllMocks();
    mocks.acquireLock.mockResolvedValue({ locked: true, runId: "test-run" });
    mocks.releaseLock.mockResolvedValue(undefined);
    mocks.auditLogFindMany.mockResolvedValue([]);
  });

  it("returns 401 when no auth header is present", async () => {
    const res = await GET(request("http://localhost/api/issues/reconcile", false));

    expect(res.status).toBe(401);
    const body = await res.json();
    expect(body.error).toBe("Unauthorized");
  });

  it("returns 401 for bad bearer token", async () => {
    const headers: Record<string, string> = { Authorization: "Bearer wrong-token" };
    const res = await GET(new Request("http://localhost/api/issues/reconcile", { headers }));

    expect(res.status).toBe(401);
  });

  it("returns reconciliation status when authorized", async () => {
    mocks.auditLogFindMany.mockResolvedValue([
      {
        id: "log-1",
        actor: "reconciler",
        action: "reconcile_add_label",
        repoFullName: "org/repo",
        issueNumber: 42,
        notes: "health check",
        success: true,
        beforeLabels: [],
        afterLabels: ["status/ready"],
        createdAt: new Date(),
      },
    ]);

    const res = await GET(request("http://localhost/api/issues/reconcile"));

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.lastRuns).toBeDefined();
    expect(Array.isArray(body.lastRuns)).toBe(true);
  });

  it("limits recent logs to 10", async () => {
    await GET(request("http://localhost/api/issues/reconcile"));

    const call = mocks.auditLogFindMany.mock.calls[0][0];
    expect(call.take).toBe(10);
  });

  it("filters by reconciler actor", async () => {
    await GET(request("http://localhost/api/issues/reconcile"));

    const call = mocks.auditLogFindMany.mock.calls[0][0];
    expect(call.where).toMatchObject({ actor: "reconciler" });
  });

  it("returns 500 on database error", async () => {
    mocks.auditLogFindMany.mockRejectedValue(new Error("db connection lost"));

    const res = await GET(request("http://localhost/api/issues/reconcile"));

    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.error).toBe("Failed to fetch status");
  });

  it("unauthorized request does not call prisma", async () => {
    await GET(request("http://localhost/api/issues/reconcile", false));

    expect(mocks.auditLogFindMany).not.toHaveBeenCalled();
  });
});

describe("recordReconciledAction — lifecycle evidence (#1202)", () => {
  function makeClient() {
    const rows: Array<Record<string, any>> = [];
    const client = {
      issueLifecycleEvent: {
        create: vi.fn(async ({ data }: any) => {
          rows.push({ ...data });
          return data;
        }),
        upsert: vi.fn(async ({ where, create }: any) => {
          const existing = rows.find((row) => row.dedupeKey === where.dedupeKey);
          if (existing) return existing;
          rows.push({ ...create });
          return create;
        }),
      },
    };
    return { client, rows };
  }

  const repo = { id: "repo-1", fullName: "org/repo" };

  it("records the merge and the close as separate facts", async () => {
    const { recordReconciledAction } = await import("./route");
    const { client, rows } = makeClient();

    await recordReconciledAction({
      repo,
      issueNumber: 42,
      existingIssue: { id: "issue-1" },
      mergedPr: { number: 7, merged_at: "2026-10-02T08:00:00Z" },
      executed: {
        action: { type: "close_issue", issueNumber: 42, repoFullName: "org/repo", reason: "fixed" },
        success: true,
        beforeLabels: ["status/in-review"],
        afterLabels: [],
      },
      client,
    });

    expect(rows.map((row) => row.kind)).toEqual(["pr_merged", "issue_closed"]);
    // The merge is dated by the PR's own merged_at, not by the reconcile pass.
    expect(rows[0]).toMatchObject({
      source: "reconciler",
      sourceEventId: "pr-7",
      occurredAt: new Date("2026-10-02T08:00:00Z"),
      metadata: { pullRequestNumber: 7 },
    });
  });

  it("does not record a second merge when a later pass re-derives the same one", async () => {
    const { recordReconciledAction } = await import("./route");
    const { client, rows } = makeClient();
    const input = {
      repo,
      issueNumber: 42,
      existingIssue: { id: "issue-1" },
      mergedPr: { number: 7, merged_at: "2026-10-02T08:00:00Z" },
      executed: {
        action: { type: "close_issue" as const, issueNumber: 42, repoFullName: "org/repo", reason: "fixed" },
        success: true,
        beforeLabels: ["status/in-review"],
        afterLabels: [],
      },
      client,
    };

    await recordReconciledAction(input);
    await recordReconciledAction(input);

    expect(rows).toHaveLength(2);
  });

  it("records a PR-driven status move with the PR as its identity", async () => {
    const { recordReconciledAction } = await import("./route");
    const { client, rows } = makeClient();

    await recordReconciledAction({
      repo,
      issueNumber: 42,
      existingIssue: { id: "issue-1" },
      mergedPr: { number: 9, merged_at: null },
      executed: {
        action: { type: "set_status", issueNumber: 42, repoFullName: "org/repo", label: "status/in-review", reason: "PR healthy" },
        success: true,
        beforeLabels: ["status/backlog"],
        afterLabels: ["status/in-review"],
      },
      client,
    });

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kind: "status_changed",
      source: "reconciler",
      fromStatus: "status/backlog",
      toStatus: "status/in-review",
      dedupeKey: "reconciler|org/repo|42|status_changed|9|unknown",
    });
  });

  it("records nothing for a failed action or an uncached issue", async () => {
    const { recordReconciledAction } = await import("./route");
    const { client, rows } = makeClient();

    await recordReconciledAction({
      repo,
      issueNumber: 42,
      existingIssue: { id: "issue-1" },
      mergedPr: null,
      executed: {
        action: { type: "set_status", issueNumber: 42, repoFullName: "org/repo", label: "status/ready", reason: "x" },
        success: false,
        error: "github 500",
        beforeLabels: ["status/backlog"],
        afterLabels: ["status/backlog"],
      },
      client,
    });
    await recordReconciledAction({
      repo,
      issueNumber: 42,
      existingIssue: undefined,
      mergedPr: null,
      executed: {
        action: { type: "set_status", issueNumber: 42, repoFullName: "org/repo", label: "status/ready", reason: "x" },
        success: true,
        beforeLabels: ["status/backlog"],
        afterLabels: ["status/ready"],
      },
      client,
    });

    expect(rows).toHaveLength(0);
  });
});

describe("recordReconciledAction — linked-merge evidence (#1203)", () => {
  function makeClient() {
    const rows: Array<Record<string, any>> = [];
    const client = {
      issueLifecycleEvent: {
        create: vi.fn(async ({ data }: any) => {
          rows.push({ ...data });
          return data;
        }),
        upsert: vi.fn(async ({ where, create }: any) => {
          const existing = rows.find((row) => row.dedupeKey === where.dedupeKey);
          if (existing) return existing;
          rows.push({ ...create });
          return create;
        }),
      },
    };
    return { client, rows };
  }

  const repo = { id: "repo-1", fullName: "org/repo" };
  const closeExecuted = {
    action: { type: "close_issue" as const, issueNumber: 42, repoFullName: "org/repo", reason: "fixed" },
    success: true,
    beforeLabels: ["status/in-review"],
    afterLabels: [],
  };

  it("records one merge event per explicitly linked PR with its provenance", async () => {
    const { recordReconciledAction } = await import("./route");
    const { client, rows } = makeClient();

    await recordReconciledAction({
      repo,
      issueNumber: 42,
      existingIssue: { id: "issue-1" },
      mergedPr: { number: 7, merged_at: "2026-10-02T08:00:00Z" },
      mergedPrs: [
        { prNumber: 7, mergedAt: "2026-10-02T08:00:00Z", prUrl: "https://github.com/org/repo/pull/7", linkSource: "body-keyword" },
        { prNumber: 9, mergedAt: "2026-10-01T09:00:00Z", prUrl: "https://github.com/org/repo/pull/9", linkSource: "branch-name" },
      ],
      executed: closeExecuted,
      client,
    });

    const merges = rows.filter((row) => row.kind === "pr_merged");
    expect(merges).toHaveLength(2);
    expect(merges.map((row) => row.metadata.pullRequestNumber).sort()).toEqual([7, 9]);
    expect(merges[0].metadata).toMatchObject({ pullRequestUrl: "https://github.com/org/repo/pull/7", linkSource: "body-keyword" });
    expect(merges[1].metadata).toMatchObject({ linkSource: "branch-name" });
  });

  it("never infers a link from a title: a PR without explicit evidence records only the honest close-trigger provenance", async () => {
    const { recordReconciledAction } = await import("./route");
    const { client, rows } = makeClient();

    await recordReconciledAction({
      repo,
      issueNumber: 42,
      existingIssue: { id: "issue-1" },
      mergedPr: { number: 7, merged_at: "2026-10-02T08:00:00Z" },
      mergedPrs: null,
      executed: closeExecuted,
      client,
    });

    const merge = rows.find((row) => row.kind === "pr_merged")!;
    expect(merge.metadata.linkSource).toBe("reconcile-close-trigger");
    expect(merge.metadata.linkSource).not.toBe("title-keyword");
  });

  it("keys a Date-form merge onto the same row as the pre-#1203 string form", async () => {
    const { recordReconciledAction } = await import("./route");
    const { client, rows } = makeClient();
    const base = { repo, issueNumber: 42, existingIssue: { id: "issue-1" }, executed: closeExecuted, client };

    await recordReconciledAction({ ...base, mergedPr: { number: 7, merged_at: "2026-10-02T08:00:00Z" } });
    await recordReconciledAction({
      ...base,
      mergedPr: { number: 7, merged_at: "2026-10-02T08:00:00Z" },
      mergedPrs: [{ prNumber: 7, mergedAt: new Date("2026-10-02T08:00:00Z"), linkSource: "body-keyword" }],
    });

    expect(rows.filter((row) => row.kind === "pr_merged")).toHaveLength(1);
    expect(rows.filter((row) => row.kind === "issue_closed")).toHaveLength(1);
  });
});

describe("recordLinkedMergeEvidence — decoupled merge evidence (#1203)", () => {
  function makeClient(existingIssues: Array<{ id: string; number: number; repositoryId?: string }> = []) {
    const rows: Array<Record<string, any>> = [];
    const client = {
      issueLifecycleEvent: {
        create: vi.fn(async ({ data }: any) => {
          rows.push({ ...data });
          return data;
        }),
        upsert: vi.fn(async ({ where, create }: any) => {
          const existing = rows.find((row) => row.dedupeKey === where.dedupeKey);
          if (existing) return existing;
          rows.push({ ...create });
          return create;
        }),
      },
      issue: {
        // Faithful to the Prisma read: rows are scoped by repositoryId AND number.
        findMany: vi.fn(async ({ where }: any) =>
          existingIssues.filter(
            (row: { number: number; repositoryId?: string }) =>
              where.number.in.includes(row.number) && row.repositoryId === where.repositoryId,
          ),
        ),
      },
    };
    return { client, rows };
  }

  const repo = { id: "repo-1", fullName: "org/repo" };
  const bodyKeywordMerge = {
    prNumber: 7,
    prUrl: "https://github.com/org/repo/pull/7",
    mergedAt: "2026-10-02T08:00:00Z",
    mergeCommitSha: "merge-sha",
    headSha: "head-sha",
    linkSource: "body-keyword",
  };
  const branchNameMerge = {
    prNumber: 9,
    prUrl: "https://github.com/org/repo/pull/9",
    mergedAt: "2026-10-05T09:00:00Z",
    mergeCommitSha: "merge-sha-9",
    headSha: "head-sha-9",
    linkSource: "branch-name",
  };

  it("records exactly one pr_merged for a closed issue's linked merged PR, with body-keyword provenance and no close/status writes", async () => {
    const { recordLinkedMergeEvidence } = await import("./route");
    const { client, rows } = makeClient([{ id: "issue-42", number: 42, repositoryId: "repo-1" }]);

    await recordLinkedMergeEvidence({
      repo,
      mergedPrLinkEvidence: new Map([[42, [bodyKeywordMerge]]]),
      client,
    });

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      kind: "pr_merged",
      issueId: "issue-42",
      issueNumber: 42,
      source: "reconciler",
      actor: "reconciler",
      fromStatus: null,
      toStatus: null,
      occurredAt: new Date("2026-10-02T08:00:00Z"),
      metadata: {
        pullRequestNumber: 7,
        pullRequestUrl: "https://github.com/org/repo/pull/7",
        linkSource: "body-keyword",
      },
    });
  });

  it("records nothing when a linked number has no cached issue row", async () => {
    const { recordLinkedMergeEvidence } = await import("./route");
    const { client, rows } = makeClient([]);

    await recordLinkedMergeEvidence({
      repo,
      mergedPrLinkEvidence: new Map([[42, [bodyKeywordMerge]]]),
      client,
    });

    expect(rows).toHaveLength(0);
  });

  it("records nothing when the cached row belongs to a different repository", async () => {
    const { recordLinkedMergeEvidence } = await import("./route");
    const { client, rows } = makeClient([{ id: "issue-42", number: 42, repositoryId: "repo-other" }]);

    await recordLinkedMergeEvidence({
      repo,
      mergedPrLinkEvidence: new Map([[42, [bodyKeywordMerge]]]),
      client,
    });

    expect(rows).toHaveLength(0);
  });

  it("records merge evidence for issues the open loop already acted on — decoupled from close execution and open-state", async () => {
    const { recordLinkedMergeEvidence } = await import("./route");
    const { client, rows } = makeClient([{ id: "issue-42", number: 42, repositoryId: "repo-1" }]);

    await recordLinkedMergeEvidence({
      repo,
      mergedPrLinkEvidence: new Map([[42, [bodyKeywordMerge]]]),
      client,
    });

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "pr_merged", issueNumber: 42 });
  });

  it("records exactly one event per PR across sequential merges and repeated reconciliation", async () => {
    const { recordLinkedMergeEvidence } = await import("./route");
    const { client, rows } = makeClient([{ id: "issue-42", number: 42, repositoryId: "repo-1" }]);
    // PR #7 merged and closed the issue; PR #9 merged later in the window.
    const evidence = new Map([[42, [bodyKeywordMerge, branchNameMerge]]]);

    await recordLinkedMergeEvidence({ repo, mergedPrLinkEvidence: evidence, client });
    await recordLinkedMergeEvidence({ repo, mergedPrLinkEvidence: evidence, client });

    const merges = rows.filter((row) => row.kind === "pr_merged");
    expect(merges).toHaveLength(2);
    expect(merges.map((row) => row.metadata.pullRequestNumber).sort()).toEqual([7, 9]);
    expect(merges.map((row) => row.metadata.linkSource).sort()).toEqual(["body-keyword", "branch-name"]);
  });
});

describe("POST — merge evidence after close (#1203)", () => {
  beforeEach(() => {
    delete process.env.DISPATCH_AUTH_MODE;
    resetAuthCaches();
    // Reset process-global per-actor rate-limit windows per test (see claim suite).
    resetRateLimits();
    vi.clearAllMocks();
    prismaMocks.lifecycleRows.length = 0;
    mocks.acquireLock.mockResolvedValue({ locked: true, runId: "test-run" });
    mocks.releaseLock.mockResolvedValue(undefined);
    configMocks.getSyncRepos.mockResolvedValue([{ id: "repo-1", fullName: "org/repo" }]);
    reconciliationMocks.executeActions.mockResolvedValue([]);
    githubMocks.fetchPullRequests.mockResolvedValue([]);
    githubMocks.fetchClosedPullRequests.mockResolvedValue([
      {
        number: 7,
        state: "closed",
        title: "Fix the crash",
        body: "Fixes #42",
        merged_at: "2026-10-02T08:00:00Z",
        html_url: "https://github.com/org/repo/pull/7",
        merge_commit_sha: "merge-sha",
        head: { ref: "issue-42", sha: "head-sha" },
      },
    ]);
    // The issue is closed on GitHub, so the open-issue fetch never returns it.
    githubMocks.fetchIssues.mockResolvedValue([
      { number: 5, title: "Open issue", body: null, state: "open", labels: [] },
    ]);
    const cachedRows = [
      { id: "issue-42", number: 42, repositoryId: "repo-1", currentLane: "normal", linkedPrNumber: null },
      { id: "issue-5", number: 5, repositoryId: "repo-1", currentLane: "normal", linkedPrNumber: null },
    ];
    prismaMocks.issueFindMany.mockImplementation(async ({ where }: any) =>
      cachedRows.filter(
        (row: { number: number; repositoryId: string }) =>
          where.number.in.includes(row.number) && row.repositoryId === where.repositoryId,
      ),
    );
  });

  it("records the closed issue's linked merge once and replays idempotently", async () => {
    const run = async () => {
      const res = await POST(authedRequest("http://localhost/api/issues/reconcile", { method: "POST", body: {} }));
      expect(res.status).toBe(200);
      return res.json();
    };

    const first = await run();
    const second = await run();

    expect(first.success).toBe(true);
    expect(second.success).toBe(true);
    expect(prismaMocks.lifecycleRows).toHaveLength(1);
    expect(prismaMocks.lifecycleRows[0]).toMatchObject({
      kind: "pr_merged",
      issueId: "issue-42",
      issueNumber: 42,
      source: "reconciler",
      fromStatus: null,
      toStatus: null,
      occurredAt: new Date("2026-10-02T08:00:00Z"),
      metadata: { pullRequestNumber: 7, linkSource: "body-keyword" },
    });
  });

  it("never closes or records a merge from a title-only match", async () => {
    // Regression (#1203 review): a merged PR with no body whose title says
    // "Fixes #42" is not link evidence — it must neither close issue 42 nor
    // record a pr_merged event for it.
    githubMocks.fetchClosedPullRequests.mockResolvedValue([
      {
        number: 7,
        state: "closed",
        title: "Fixes #42",
        body: null,
        merged_at: "2026-10-02T08:00:00Z",
        html_url: "https://github.com/org/repo/pull/7",
        merge_commit_sha: "merge-sha",
        head: { ref: "feature/other", sha: "head-sha" },
      },
    ]);
    githubMocks.fetchIssues.mockResolvedValue([
      { number: 42, title: "Crash on save", body: null, state: "open", labels: ["status/in-progress"] },
    ]);
    const cachedRows = [{ id: "issue-42", number: 42, repositoryId: "repo-1", currentLane: "normal", linkedPrNumber: null }];
    prismaMocks.issueFindMany.mockImplementation(async ({ where }: any) =>
      cachedRows.filter(
        (row: { number: number; repositoryId: string }) =>
          where.number.in.includes(row.number) && row.repositoryId === where.repositoryId,
      ),
    );

    const res = await POST(authedRequest("http://localhost/api/issues/reconcile", { method: "POST", body: {} }));

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.issuesClosed).toBe(0);
    expect(reconciliationMocks.executeActions).not.toHaveBeenCalled();
    expect(prismaMocks.lifecycleRows).toHaveLength(0);
    expect(prismaMocks.auditLogCreate).not.toHaveBeenCalled();
  });

  it("converges to one pr_merged per PR when the close succeeds in the same run", async () => {
    // Regression (#1203 review): the close path and the merge-evidence pass
    // both observe the same linked merges in one run — exactly one event per
    // PR, keeping the close's status-transition context on the row.
    githubMocks.fetchIssues.mockResolvedValue([
      { number: 42, title: "Crash on save", body: null, state: "open", labels: ["status/in-progress"] },
    ]);
    const cachedRows = [{ id: "issue-42", number: 42, repositoryId: "repo-1", currentLane: "normal", linkedPrNumber: null }];
    prismaMocks.issueFindMany.mockImplementation(async ({ where }: any) =>
      cachedRows.filter(
        (row: { number: number; repositoryId: string }) =>
          where.number.in.includes(row.number) && row.repositoryId === where.repositoryId,
      ),
    );
    reconciliationMocks.executeActions.mockResolvedValue([
      {
        action: { type: "close_issue", issueNumber: 42, repoFullName: "org/repo", reason: "fixed" },
        success: true,
        beforeLabels: ["status/in-progress"],
        afterLabels: [],
      },
    ]);

    const res = await POST(authedRequest("http://localhost/api/issues/reconcile", { method: "POST", body: {} }));

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.issuesClosed).toBe(1);
    expect(prismaMocks.lifecycleRows.map((row) => row.kind).sort()).toEqual(["issue_closed", "pr_merged"]);
    const merges = prismaMocks.lifecycleRows.filter((row) => row.kind === "pr_merged");
    expect(merges).toHaveLength(1);
    expect(merges[0]).toMatchObject({
      issueNumber: 42,
      fromStatus: "status/in-progress",
      toStatus: null,
      metadata: { pullRequestNumber: 7, linkSource: "body-keyword" },
    });
  });

  it("keeps the branch link when the PR number collides with an issue number in the close-decision map", async () => {
    // Regression (#1203 review): the branch-name evidence used to be skipped
    // whenever the PR's own number was already in the close-decision map, so
    // PR #42 (body "Fixes #42") never recorded its branch link to issue #99
    // and issue #99's merge went unrecorded.
    githubMocks.fetchClosedPullRequests.mockResolvedValue([
      {
        number: 42,
        state: "closed",
        title: "Fix the crash",
        body: "Fixes #42",
        merged_at: "2026-10-02T08:00:00Z",
        html_url: "https://github.com/org/repo/pull/42",
        merge_commit_sha: "merge-sha",
        head: { ref: "issue-99", sha: "head-sha" },
      },
    ]);
    githubMocks.fetchIssues.mockResolvedValue([
      { number: 5, title: "Open issue", body: null, state: "open", labels: [] },
    ]);
    const cachedRows = [
      { id: "issue-42", number: 42, repositoryId: "repo-1", currentLane: "normal", linkedPrNumber: null },
      { id: "issue-99", number: 99, repositoryId: "repo-1", currentLane: "normal", linkedPrNumber: null },
      { id: "issue-5", number: 5, repositoryId: "repo-1", currentLane: "normal", linkedPrNumber: null },
    ];
    prismaMocks.issueFindMany.mockImplementation(async ({ where }: any) =>
      cachedRows.filter(
        (row: { number: number; repositoryId: string }) =>
          where.number.in.includes(row.number) && row.repositoryId === where.repositoryId,
      ),
    );

    const res = await POST(authedRequest("http://localhost/api/issues/reconcile", { method: "POST", body: {} }));

    expect(res.status).toBe(200);
    const merges = prismaMocks.lifecycleRows.filter((row) => row.kind === "pr_merged");
    const issue99Merge = merges.find((row) => row.issueNumber === 99)!;
    expect(issue99Merge).toMatchObject({
      kind: "pr_merged",
      issueId: "issue-99",
      issueNumber: 99,
      source: "reconciler",
      occurredAt: new Date("2026-10-02T08:00:00Z"),
      metadata: { pullRequestNumber: 42, linkSource: "branch-name" },
    });
    // The body keyword was recorded first for issue #42 and keeps its
    // provenance — the branch link is additive, never a replacement.
    const issue42Merge = merges.find((row) => row.issueNumber === 42)!;
    expect(issue42Merge).toMatchObject({
      metadata: { pullRequestNumber: 42, linkSource: "body-keyword" },
    });
  });

  it("keeps the branch link without closing in the collision case (#1727)", async () => {
    // #1727 reversed the collision behavior this test once pinned: the
    // branch claim is link evidence only, so PR #42 (body "Fixes #42", head
    // ref "issue-99") records the branch link for issue #99 — merge evidence,
    // nothing else. It no longer closes issue #99.
    githubMocks.fetchClosedPullRequests.mockResolvedValue([
      {
        number: 42,
        state: "closed",
        title: "Fix the crash",
        body: "Fixes #42",
        merged_at: "2026-10-02T08:00:00Z",
        html_url: "https://github.com/org/repo/pull/42",
        merge_commit_sha: "merge-sha",
        head: { ref: "issue-99", sha: "head-sha" },
      },
    ]);
    githubMocks.fetchIssues.mockResolvedValue([
      { number: 99, title: "Another issue", body: null, state: "open", labels: [] },
    ]);
    const cachedRows = [
      { id: "issue-42", number: 42, repositoryId: "repo-1", currentLane: "normal", linkedPrNumber: null },
      { id: "issue-99", number: 99, repositoryId: "repo-1", currentLane: "normal", linkedPrNumber: null },
    ];
    prismaMocks.issueFindMany.mockImplementation(async ({ where }: any) =>
      cachedRows.filter(
        (row: { number: number; repositoryId: string }) =>
          where.number.in.includes(row.number) && row.repositoryId === where.repositoryId,
      ),
    );

    const res = await POST(authedRequest("http://localhost/api/issues/reconcile", { method: "POST", body: {} }));

    expect(res.status).toBe(200);
    expect(reconciliationMocks.executeActions).not.toHaveBeenCalled();
    const merges = prismaMocks.lifecycleRows.filter((row) => row.kind === "pr_merged");
    const issue99Merge = merges.find((row) => row.issueNumber === 99)!;
    expect(issue99Merge).toMatchObject({
      kind: "pr_merged",
      issueId: "issue-99",
      metadata: { pullRequestNumber: 42, linkSource: "branch-name" },
    });
  });

  it("records the merge even when the close action fails", async () => {
    // Regression (#1203 review): pr_merged recording is decoupled from close
    // execution — a failed close must not lose the authoritative merge.
    githubMocks.fetchIssues.mockResolvedValue([
      { number: 42, title: "Crash on save", body: null, state: "open", labels: ["status/in-progress"] },
    ]);
    const cachedRows = [{ id: "issue-42", number: 42, repositoryId: "repo-1", currentLane: "normal", linkedPrNumber: null }];
    prismaMocks.issueFindMany.mockImplementation(async ({ where }: any) =>
      cachedRows.filter(
        (row: { number: number; repositoryId: string }) =>
          where.number.in.includes(row.number) && row.repositoryId === where.repositoryId,
      ),
    );
    reconciliationMocks.executeActions.mockResolvedValue([
      {
        action: { type: "close_issue", issueNumber: 42, repoFullName: "org/repo", reason: "fixed" },
        success: false,
        error: "github 500",
        beforeLabels: ["status/in-progress"],
        afterLabels: ["status/in-progress"],
      },
    ]);

    const res = await POST(authedRequest("http://localhost/api/issues/reconcile", { method: "POST", body: {} }));

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.issuesClosed).toBe(0);
    expect(prismaMocks.lifecycleRows.map((row) => row.kind)).toEqual(["pr_merged"]);
    expect(prismaMocks.lifecycleRows[0]).toMatchObject({
      issueNumber: 42,
      metadata: { pullRequestNumber: 7, linkSource: "body-keyword" },
    });
  });
});

describe("POST — lane history rows (#1598)", () => {
  beforeEach(() => {
    delete process.env.DISPATCH_AUTH_MODE;
    resetAuthCaches();
    // Reset process-global per-actor rate-limit windows per test (see claim suite).
    resetRateLimits();
    vi.clearAllMocks();
    mocks.acquireLock.mockResolvedValue({ locked: true, runId: "test-run" });
    mocks.releaseLock.mockResolvedValue(undefined);
    configMocks.getSyncRepos.mockResolvedValue([{ id: "repo-1", fullName: "org/repo" }]);
    reconciliationMocks.executeActions.mockResolvedValue([]);
    githubMocks.fetchPullRequests.mockResolvedValue([]);
    githubMocks.fetchClosedPullRequests.mockResolvedValue([]);
  });

  function mockIssueRow(overrides: Record<string, unknown>) {
    const row = { id: "issue-5", number: 5, repositoryId: "repo-1", linkedPrNumber: null, ...overrides };
    prismaMocks.issueFindMany.mockImplementation(async ({ where }: any) =>
      [row].filter(
        (r: { number: number; repositoryId: string }) =>
          where.number.in.includes(r.number) && r.repositoryId === where.repositoryId,
      ),
    );
    return row;
  }

  it("creates an IssueLane history row alongside the first-time currentLane write", async () => {
    const { classifyLaneByHeuristics } = await import("@/lib/issue-reconciliation");
    mockIssueRow({ currentLane: null });
    githubMocks.fetchIssues.mockResolvedValue([
      { number: 5, title: "Add dark mode toggle", body: null, state: "open", labels: [{ name: "enhancement" }] },
    ]);

    const res = await POST(authedRequest("http://localhost/api/issues/reconcile", { method: "POST", body: {} }));

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.lanesClassified).toBe(1);
    const expected = classifyLaneByHeuristics("Add dark mode toggle", null, ["enhancement"]);
    expect(prismaMocks.issueLaneCreate).toHaveBeenCalledTimes(1);
    expect(prismaMocks.issueLaneCreate).toHaveBeenCalledWith({
      data: {
        issueId: "issue-5",
        lane: expected.lane,
        confidence: expected.confidence,
        reason: expected.reason,
        model: "heuristic",
      },
    });
    // History row and column write share one transaction.
    expect(prismaMocks.transaction).toHaveBeenCalledTimes(1);
    expect(prismaMocks.transaction.mock.calls[0][0]).toHaveLength(2);
    expect(prismaMocks.issueUpdate).toHaveBeenCalledWith({
      where: { repositoryId_number: { repositoryId: "repo-1", number: 5 } },
      data: { currentLane: expected.lane },
    });
  });

  it("runs the deleted-PR reap and reports its counts (#1641)", async () => {
    // #1641: the deleted-PR reap is queue-wide, so it runs once after the
    // per-repo loop. Its counts reach the response, and a transient forge
    // failure stays a reported number instead of failing the whole
    // reconciliation.
    mocks.reconcileDeletedPrFixItems.mockResolvedValue({ checked: 4, markedStale: 1, errored: 0 });

    const res = await POST(authedRequest("http://localhost/api/issues/reconcile", { method: "POST", body: {} }));
    expect(res.status).toBe(200);

    const body = await res.json();
    expect(mocks.reconcileDeletedPrFixItems).toHaveBeenCalledTimes(1);
    expect(body.prFixQueueDeletedChecked).toBe(4);
    expect(body.prFixQueueDeletedMarked).toBe(1);
    expect(body.prFixQueueDeletedErrored).toBe(0);
    expect(body.success).toBe(true);
  });

  it("keeps a transient deleted-PR reap failure out of the reconciliation result (#1641)", async () => {
    mocks.reconcileDeletedPrFixItems.mockResolvedValue({ checked: 4, markedStale: 0, errored: 1 });

    const res = await POST(authedRequest("http://localhost/api/issues/reconcile", { method: "POST", body: {} }));
    expect(res.status).toBe(200);

    const body = await res.json();
    // The reap error is reported, but the issues this route reconciled were
    // reconciled: `success` stays about the issues.
    expect(body.prFixQueueDeletedErrored).toBe(1);
    expect(body.success).toBe(true);
  });

  it("creates an IssueLane history row for stale-backlog reclassification", async () => {
    const { classifyLaneByHeuristics } = await import("@/lib/issue-reconciliation");
    mockIssueRow({ currentLane: "backlog" });
    githubMocks.fetchIssues.mockResolvedValue([
      { number: 5, title: "Add dark mode toggle", body: null, state: "open", labels: [{ name: "status/ready" }, { name: "enhancement" }] },
    ]);

    const res = await POST(authedRequest("http://localhost/api/issues/reconcile", { method: "POST", body: {} }));

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.lanesClassified).toBe(1);
    const expected = classifyLaneByHeuristics("Add dark mode toggle", null, ["status/ready", "enhancement"]);
    expect(prismaMocks.issueLaneCreate).toHaveBeenCalledTimes(1);
    expect(prismaMocks.issueLaneCreate).toHaveBeenCalledWith({
      data: {
        issueId: "issue-5",
        lane: "local",
        confidence: expected.confidence,
        reason: expected.reason,
        model: "reconcile",
      },
    });
    expect(prismaMocks.issueUpdate).toHaveBeenCalledWith({
      where: { repositoryId_number: { repositoryId: "repo-1", number: 5 } },
      data: { currentLane: "local" },
    });
  });

  it("records the stale-backlog fallback when the classifier itself still says backlog", async () => {
    // A placeholder issue reclassifies away from the backlog lane even though
    // the heuristic classifier still lands on backlog; the history row must
    // name the lane actually written and note the fallback.
    mockIssueRow({ currentLane: "backlog" });
    githubMocks.fetchIssues.mockResolvedValue([
      { number: 5, title: "New feature TBD", body: "This is a placeholder. More details needed.", state: "open", labels: [{ name: "status/ready" }] },
    ]);

    const res = await POST(authedRequest("http://localhost/api/issues/reconcile", { method: "POST", body: {} }));

    expect(res.status).toBe(200);
    expect(prismaMocks.issueLaneCreate).toHaveBeenCalledTimes(1);
    const data = prismaMocks.issueLaneCreate.mock.calls[0][0].data;
    expect(data.model).toBe("reconcile");
    expect(data.lane).not.toBe("backlog");
    expect(data.reason).toContain("default claimable lane");
    expect(prismaMocks.issueUpdate).toHaveBeenCalledWith({
      where: { repositoryId_number: { repositoryId: "repo-1", number: 5 } },
      data: { currentLane: data.lane },
    });
  });

  it("writes no lane history row when the lane is already set and not backlog", async () => {
    mockIssueRow({ currentLane: "normal" });
    githubMocks.fetchIssues.mockResolvedValue([
      { number: 5, title: "Open issue", body: null, state: "open", labels: [] },
    ]);

    const res = await POST(authedRequest("http://localhost/api/issues/reconcile", { method: "POST", body: {} }));

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.lanesClassified).toBe(0);
    expect(prismaMocks.issueLaneCreate).not.toHaveBeenCalled();
    expect(prismaMocks.transaction).not.toHaveBeenCalled();
  });
});

describe("POST — close authority and reopen gate (#1727)", () => {
  beforeEach(() => {
    delete process.env.DISPATCH_AUTH_MODE;
    resetAuthCaches();
    resetRateLimits();
    vi.clearAllMocks();
    prismaMocks.lifecycleRows.length = 0;
    prismaMocks.auditRows.length = 0;
    // clearAllMocks keeps permanent implementations, so re-assert the
    // clean-timeline default here: a suite that pins a confirmed reopen
    // must not leak into the tests after it.
    githubMocks.fetchReopenAfter.mockResolvedValue(null);
    mocks.acquireLock.mockResolvedValue({ locked: true, runId: "test-run" });
    mocks.releaseLock.mockResolvedValue(undefined);
    mocks.reconcileDeletedPrFixItems.mockResolvedValue({ checked: 0, markedStale: 0, errored: 0 });
    configMocks.getSyncRepos.mockResolvedValue([{ id: "repo-1", fullName: "org/repo" }]);
    reconciliationMocks.executeActions.mockResolvedValue([]);
    githubMocks.fetchPullRequests.mockResolvedValue([]);
    githubMocks.fetchClosedPullRequests.mockResolvedValue([]);
    // Faithful reopen-evidence read over the shared lifecycle rows.
    prismaMocks.lifecycleEventFindMany.mockImplementation(async ({ where }: any) =>
      prismaMocks.lifecycleRows
        .filter((row) => row.kind === where.kind && where.issueId.in.includes(row.issueId))
        .map((row) => ({ issueId: row.issueId, occurredAt: row.occurredAt })),
    );
    // Faithful latest-skip read over the shared audit rows, backing the
    // #1363-style annotation dedupe.
    prismaMocks.auditLogFindFirst.mockImplementation(async ({ where }: any) => {
      const matches = prismaMocks.auditRows.filter(
        (row) =>
          (where.actor === undefined || row.actor === where.actor) &&
          (where.action === undefined || row.action === where.action) &&
          (where.repoFullName === undefined || row.repoFullName === where.repoFullName) &&
          (where.issueNumber === undefined || row.issueNumber === where.issueNumber) &&
          (where.issueId === undefined || row.issueId === where.issueId),
      );
      return matches.length > 0 ? matches[matches.length - 1] : null;
    });
  });

  function mockBodyKeywordMerge(overrides: Record<string, unknown> = {}) {
    githubMocks.fetchClosedPullRequests.mockResolvedValue([
      {
        number: 7,
        state: "closed",
        title: "Fix the crash",
        body: "Fixes #42",
        merged_at: "2026-10-02T08:00:00Z",
        html_url: "https://github.com/org/repo/pull/7",
        merge_commit_sha: "merge-sha",
        head: { ref: "fix/issue-42", sha: "head-sha" },
        ...overrides,
      },
    ]);
  }

  function mockIssueRows(rows: Array<{ id: string; number: number; closedAt?: Date | null }>) {
    const cached = rows.map((row) => ({
      repositoryId: "repo-1",
      currentLane: "normal",
      linkedPrNumber: null,
      closedAt: null,
      ...row,
    }));
    prismaMocks.issueFindMany.mockImplementation(async ({ where }: any) =>
      cached.filter(
        (row: { number: number; repositoryId: string }) =>
          where.number.in.includes(row.number) && row.repositoryId === where.repositoryId,
      ),
    );
  }

  // Stand-in for the real executeActions (#1730 review): a close_issue action
  // runs the per-attempt verifyClose hook the route passes, and reports a
  // held close the way the real executor does — success false, no error,
  // closeHeldReason set — so the route's held-close skip path is exercised
  // end to end against the real verifyReconcileClose.
  async function executeActionsStandIn(
    rawActions: unknown,
    rawLabels: unknown,
    options?: { verifyClose?: () => Promise<void> },
  ) {
    const actions = rawActions as Array<Record<string, any>>;
    const labels = rawLabels as string[];
    const results: Array<Record<string, any>> = [];
    for (const action of actions) {
      if (action.type === "close_issue") {
        try {
          await options?.verifyClose?.();
        } catch (error) {
          results.push({
            action,
            success: false,
            beforeLabels: labels,
            afterLabels: labels,
            closeHeldReason: error instanceof Error ? error.message : String(error),
          });
          continue;
        }
        results.push({ action, success: true, beforeLabels: labels, afterLabels: [] });
      } else {
        results.push({ action, success: true, beforeLabels: labels, afterLabels: labels });
      }
    }
    return results;
  }

  it("records branch evidence without ever closing from branch correlation alone", async () => {
    // A merged PR that names the issue only through its branch pattern is
    // correlation, not completion evidence: the merge records, the issue
    // stays open, and no close action is even considered.
    githubMocks.fetchClosedPullRequests.mockResolvedValue([
      {
        number: 9,
        state: "closed",
        title: "Cleanup",
        body: null,
        merged_at: "2026-10-02T08:00:00Z",
        html_url: "https://github.com/org/repo/pull/9",
        merge_commit_sha: "merge-sha-9",
        head: { ref: "issue-77", sha: "head-sha-9" },
      },
    ]);
    githubMocks.fetchIssues.mockResolvedValue([
      { number: 77, title: "Old issue", body: null, state: "open", labels: [] },
    ]);
    mockIssueRows([{ id: "issue-77", number: 77 }]);

    const res = await POST(authedRequest("http://localhost/api/issues/reconcile", { method: "POST", body: {} }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.issuesClosed).toBe(0);
    expect(body.closesSkipped).toBe(0);
    expect(reconciliationMocks.executeActions).not.toHaveBeenCalled();

    const merges = prismaMocks.lifecycleRows.filter((row) => row.kind === "pr_merged");
    expect(merges).toHaveLength(1);
    expect(merges[0]).toMatchObject({
      issueNumber: 77,
      metadata: { pullRequestNumber: 9, linkSource: "branch-name" },
    });
  });

  it("does not re-close an issue reopened after the merge, on any pass", async () => {
    mockBodyKeywordMerge();
    githubMocks.fetchIssues.mockResolvedValue([
      { number: 42, title: "Crash on save", body: null, state: "open", labels: [{ name: "status/in-review" }] },
    ]);
    mockIssueRows([{ id: "issue-42", number: 42 }]);
    // Sync observed the maintainer's reopen on 2026-10-05, after the merge;
    // the timeline confirmation carries the same authoritative time.
    prismaMocks.lifecycleRows.push({
      kind: "issue_reopened",
      source: "sync",
      issueId: "issue-42",
      issueNumber: 42,
      dedupeKey: "sync|org/repo|42|issue_reopened|2026-10-05",
      occurredAt: new Date("2026-10-05T00:00:00Z"),
    });
    githubMocks.fetchReopenAfter.mockResolvedValue(new Date("2026-10-05T00:00:00Z"));

    const first = await (
      await POST(authedRequest("http://localhost/api/issues/reconcile", { method: "POST", body: {} }))
    ).json();
    expect(first.issuesClosed).toBe(0);
    expect(first.closesSkipped).toBe(1);
    // The withhold covers the close only. The issue's own status handling
    // still runs, so an in-review issue with no open PR is released to ready
    // instead of parking where no worker can see it.
    expect(reconciliationMocks.executeActions).toHaveBeenCalledWith(
      [expect.objectContaining({ type: "set_status", issueNumber: 42, label: "status/ready" })],
      ["status/in-review"],
    );

    // The withheld close is audited with a reason an operator can read, and
    // the row links to the cached issue so the #1363 composite index applies.
    const skipAudit = prismaMocks.auditLogCreate.mock.calls
      .map((call) => call[0].data)
      .find((data) => data.action === "reconcile_close_skipped");
    expect(skipAudit).toMatchObject({ actor: "reconciler", issueId: "issue-42", issueNumber: 42, success: true });
    expect(skipAudit.notes).toContain("reopened after merged PR #7");

    // Evidence stays decoupled: the merge still records despite the skip.
    expect(prismaMocks.lifecycleRows.filter((row) => row.kind === "pr_merged")).toHaveLength(1);

    // A second pass replays the same decision: still no close, the same
    // single pr_merged row, and — #1363-style — the identical skip
    // annotation is not re-written every pass.
    const second = await (
      await POST(authedRequest("http://localhost/api/issues/reconcile", { method: "POST", body: {} }))
    ).json();
    expect(second.issuesClosed).toBe(0);
    expect(second.closesSkipped).toBe(1);
    expect(
      reconciliationMocks.executeActions.mock.calls
        .flatMap((call) => call[0] as Array<{ type: string }>)
        .some((action) => action.type === "close_issue"),
    ).toBe(false);
    expect(prismaMocks.lifecycleRows.filter((row) => row.kind === "pr_merged")).toHaveLength(1);
    expect(
      prismaMocks.auditRows.filter((row) => row.action === "reconcile_close_skipped"),
    ).toHaveLength(1);
  });

  it("refutes a stale cached close on a clean timeline and lets the close proceed", async () => {
    // Issue.closedAt can be a locally stamped mirror value (sync's fallback,
    // the groomer, an agent close report). GitHub reports the issue open and
    // the bounded read found no post-merge reopen, so the cached close cannot
    // withhold every pass forever: the mirror is repaired and the close
    // follows its normal evidence (#1730 review).
    mockBodyKeywordMerge();
    githubMocks.fetchIssues.mockResolvedValue([
      { number: 42, title: "Crash on save", body: null, state: "open", labels: [{ name: "status/in-review" }] },
    ]);
    mockIssueRows([{ id: "issue-42", number: 42, closedAt: new Date("2026-10-04T00:00:00Z") }]);
    reconciliationMocks.executeActions.mockResolvedValue([
      {
        action: { type: "close_issue", issueNumber: 42, repoFullName: "org/repo", reason: "fixed" },
        success: true,
        beforeLabels: ["status/in-review"],
        afterLabels: [],
      },
    ]);

    const res = await POST(authedRequest("http://localhost/api/issues/reconcile", { method: "POST", body: {} }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.issuesClosed).toBe(1);
    expect(body.closesSkipped).toBe(0);
    // The repair is a compare-and-set pinned to the value this pass observed,
    // so a concurrent sync re-stamp is never clobbered.
    expect(prismaMocks.issueUpdateMany).toHaveBeenCalledWith({
      where: { id: "issue-42", closedAt: new Date("2026-10-04T00:00:00Z") },
      data: { closedAt: null },
    });
    const repairAudit = prismaMocks.auditRows.find((row) => row.action === "reconcile_stale_close_cleared");
    expect(repairAudit).toMatchObject({
      actor: "reconciler",
      issueId: "issue-42",
      issueNumber: 42,
      success: true,
      notes: REOPEN_CLOSE_CACHE_CLEARED_NOTE,
    });
    // Under refutation the issue simply closes: the release-to-ready handling
    // belongs to an observed reopen, which this pass did not see.
    const submitted = reconciliationMocks.executeActions.mock.calls[0]?.[0] as Array<{ type: string }>;
    expect(submitted.map((action) => action.type)).toEqual(["close_issue"]);
    expect(prismaMocks.auditRows.some((row) => row.action === "reconcile_close_skipped")).toBe(false);
  });

  it("holds the close when the reopen-evidence read fails (fail closed)", async () => {
    // Without the reopen stream there is no proof a close would not override
    // a maintainer. The close is repeatable, so the pass holds it and the
    // next pass retries; a lifecycle-table fault must not re-open the
    // re-close window. And because this withhold carries no evidence at all,
    // no label is written either — an in-review issue stays as it is.
    mockBodyKeywordMerge();
    githubMocks.fetchIssues.mockResolvedValue([
      { number: 42, title: "Crash on save", body: null, state: "open", labels: [{ name: "status/in-review" }] },
    ]);
    mockIssueRows([{ id: "issue-42", number: 42 }]);
    prismaMocks.lifecycleEventFindMany.mockRejectedValueOnce(new Error("lifecycle table unavailable"));

    const res = await POST(authedRequest("http://localhost/api/issues/reconcile", { method: "POST", body: {} }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.issuesClosed).toBe(0);
    expect(body.closesSkipped).toBe(1);
    expect(reconciliationMocks.executeActions).not.toHaveBeenCalled();
    const skipAudit = prismaMocks.auditRows.find((row) => row.action === "reconcile_close_skipped");
    expect(skipAudit?.notes).toContain("reopen evidence unavailable");

    // Merge evidence still records: the withhold touches only the close.
    expect(prismaMocks.lifecycleRows.filter((row) => row.kind === "pr_merged")).toHaveLength(1);
  });

  it("closes when the recorded close predates the merge", async () => {
    // An issue closed before the PR merged and reopened afterwards is fresh
    // work again — the later merge is a new completion claim.
    mockBodyKeywordMerge();
    githubMocks.fetchIssues.mockResolvedValue([
      { number: 42, title: "Crash on save", body: null, state: "open", labels: [{ name: "status/in-progress" }] },
    ]);
    mockIssueRows([{ id: "issue-42", number: 42, closedAt: new Date("2026-10-01T00:00:00Z") }]);
    reconciliationMocks.executeActions.mockResolvedValue([
      {
        action: { type: "close_issue", issueNumber: 42, repoFullName: "org/repo", reason: "fixed" },
        success: true,
        beforeLabels: ["status/in-progress"],
        afterLabels: [],
      },
    ]);

    const res = await POST(authedRequest("http://localhost/api/issues/reconcile", { method: "POST", body: {} }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.issuesClosed).toBe(1);
    expect(body.closesSkipped).toBe(0);
    // #1730 review: a close-bearing list is handed to executeActions with the
    // per-attempt verification hook, not pre-filtered by a route-level glance.
    expect(reconciliationMocks.executeActions).toHaveBeenCalledWith(
      [expect.objectContaining({ type: "close_issue", issueNumber: 42 })],
      expect.any(Array),
      expect.objectContaining({ verifyClose: expect.any(Function) }),
    );
  });

  it("keeps an older keyword merge from overriding a newer one for the same issue", async () => {
    // Two merged PRs carry "Fixes #42". The reopen lands between them, so
    // only the newest merge can carry the completion claim — and it postdates
    // the reopen, so the close stands. Had the authority map kept the first
    // (older) merge, the reopen would withhold a legitimate close.
    githubMocks.fetchClosedPullRequests.mockResolvedValue([
      {
        number: 5,
        state: "closed",
        title: "First attempt",
        body: "Fixes #42",
        merged_at: "2026-10-01T00:00:00Z",
        html_url: "https://github.com/org/repo/pull/5",
        merge_commit_sha: "merge-sha-5",
        head: { ref: "attempt-one", sha: "head-5" },
      },
      {
        number: 8,
        state: "closed",
        title: "Real fix",
        body: "Fixes #42",
        merged_at: "2026-10-07T00:00:00Z",
        html_url: "https://github.com/org/repo/pull/8",
        merge_commit_sha: "merge-sha-8",
        head: { ref: "attempt-two", sha: "head-8" },
      },
    ]);
    githubMocks.fetchIssues.mockResolvedValue([
      { number: 42, title: "Crash on save", body: null, state: "open", labels: [{ name: "status/in-review" }] },
    ]);
    mockIssueRows([{ id: "issue-42", number: 42 }]);
    prismaMocks.lifecycleRows.push({
      kind: "issue_reopened",
      source: "sync",
      issueId: "issue-42",
      issueNumber: 42,
      dedupeKey: "sync|org/repo|42|issue_reopened|2026-10-03",
      occurredAt: new Date("2026-10-03T00:00:00Z"),
    });
    reconciliationMocks.executeActions.mockResolvedValue([
      {
        action: { type: "close_issue", issueNumber: 42, repoFullName: "org/repo", reason: "fixed" },
        success: true,
        beforeLabels: ["status/in-review"],
        afterLabels: [],
      },
    ]);

    const res = await POST(authedRequest("http://localhost/api/issues/reconcile", { method: "POST", body: {} }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.issuesClosed).toBe(1);
    expect(body.closesSkipped).toBe(0);
    // The close is attributed to the newest keyword merge (#8).
    const closes = prismaMocks.lifecycleRows.filter((row) => row.kind === "issue_closed");
    expect(closes).toHaveLength(1);
    expect(closes[0].metadata).toMatchObject({ pullRequestNumber: 8 });
  });

  it("closes when the timeline refutes an inflated reopen stamp", async () => {
    // The lifecycle event's occurredAt is the issue's updated_at at sync
    // observation: a comment after the merge inflated it past the merge, and
    // the gate alone would withhold forever. The timeline carries the real
    // reopen time, and it holds no reopen after the merge — the documented
    // "a reopen that predates the merge does not suppress" contract stands.
    mockBodyKeywordMerge();
    githubMocks.fetchIssues.mockResolvedValue([
      { number: 42, title: "Crash on save", body: null, state: "open", labels: [{ name: "status/in-progress" }] },
    ]);
    mockIssueRows([{ id: "issue-42", number: 42 }]);
    prismaMocks.lifecycleRows.push({
      kind: "issue_reopened",
      source: "sync",
      issueId: "issue-42",
      issueNumber: 42,
      dedupeKey: "sync|org/repo|42|issue_reopened|2026-10-05",
      occurredAt: new Date("2026-10-05T00:00:00Z"),
    });
    githubMocks.fetchReopenAfter.mockResolvedValueOnce(null);
    reconciliationMocks.executeActions.mockResolvedValue([
      {
        action: { type: "close_issue", issueNumber: 42, repoFullName: "org/repo", reason: "fixed" },
        success: true,
        beforeLabels: ["status/in-progress"],
        afterLabels: [],
      },
    ]);

    const res = await POST(authedRequest("http://localhost/api/issues/reconcile", { method: "POST", body: {} }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.issuesClosed).toBe(1);
    expect(body.closesSkipped).toBe(0);
    expect(githubMocks.fetchReopenAfter).toHaveBeenCalledWith(
      "org/repo",
      42,
      new Date("2026-10-02T08:00:00Z"),
    );
    expect(
      prismaMocks.auditRows.filter((row) => row.action === "reconcile_close_skipped"),
    ).toHaveLength(0);
  });

  it("reports the timeline-confirmed reopen time in the skip reason", async () => {
    // The event stamp (2026-10-05) was inflated by post-reopen activity; the
    // timeline names the real reopen (2026-10-04). It still postdates the
    // merge, so the close stays held — with the authoritative time noted.
    mockBodyKeywordMerge();
    githubMocks.fetchIssues.mockResolvedValue([
      { number: 42, title: "Crash on save", body: null, state: "open", labels: [{ name: "status/in-review" }] },
    ]);
    mockIssueRows([{ id: "issue-42", number: 42 }]);
    prismaMocks.lifecycleRows.push({
      kind: "issue_reopened",
      source: "sync",
      issueId: "issue-42",
      issueNumber: 42,
      dedupeKey: "sync|org/repo|42|issue_reopened|2026-10-05",
      occurredAt: new Date("2026-10-05T00:00:00Z"),
    });
    githubMocks.fetchReopenAfter.mockResolvedValueOnce(new Date("2026-10-04T12:00:00Z"));

    const res = await POST(authedRequest("http://localhost/api/issues/reconcile", { method: "POST", body: {} }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.closesSkipped).toBe(1);
    // Timeline-confirmed reopen: the close is held and the issue is released
    // to ready rather than parked in in-review.
    expect(reconciliationMocks.executeActions).toHaveBeenCalledWith(
      [expect.objectContaining({ type: "set_status", label: "status/ready" })],
      ["status/in-review"],
    );
    const skipAudit = prismaMocks.auditRows.find((row) => row.action === "reconcile_close_skipped");
    expect(skipAudit?.notes).toContain("2026-10-04T12:00:00.000Z");
    expect(skipAudit?.notes).not.toContain("2026-10-05");
  });

  it("holds the close without a timeline call when the merge time is unparseable", async () => {
    // Nothing to compare against, so no confirmation can be asked for: the
    // event evidence wins fail-closed and the close stays held.
    mockBodyKeywordMerge({ merged_at: "not-a-date" });
    githubMocks.fetchIssues.mockResolvedValue([
      { number: 42, title: "Crash on save", body: null, state: "open", labels: [{ name: "status/in-review" }] },
    ]);
    mockIssueRows([{ id: "issue-42", number: 42 }]);
    prismaMocks.lifecycleRows.push({
      kind: "issue_reopened",
      source: "sync",
      issueId: "issue-42",
      issueNumber: 42,
      dedupeKey: "sync|org/repo|42|issue_reopened|2026-10-05",
      occurredAt: new Date("2026-10-05T00:00:00Z"),
    });

    const res = await POST(authedRequest("http://localhost/api/issues/reconcile", { method: "POST", body: {} }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.closesSkipped).toBe(1);
    expect(githubMocks.fetchReopenAfter).not.toHaveBeenCalled();
    const skipAudit = prismaMocks.auditRows.find((row) => row.action === "reconcile_close_skipped");
    expect(skipAudit?.notes).toContain("merge unknown");
  });

  it("holds the close when the reopen confirmation timeline is unreadable", async () => {
    // Fail closed: a timeline that cannot be read cannot prove the reopen
    // predates the merge, so the upper bound stands and the close waits. The
    // sync event is still reopen evidence, so this is the gate case: the
    // status release runs even though the confirmation did not.
    mockBodyKeywordMerge();
    githubMocks.fetchIssues.mockResolvedValue([
      { number: 42, title: "Crash on save", body: null, state: "open", labels: [{ name: "status/in-review" }] },
    ]);
    mockIssueRows([{ id: "issue-42", number: 42 }]);
    prismaMocks.lifecycleRows.push({
      kind: "issue_reopened",
      source: "sync",
      issueId: "issue-42",
      issueNumber: 42,
      dedupeKey: "sync|org/repo|42|issue_reopened|2026-10-05",
      occurredAt: new Date("2026-10-05T00:00:00Z"),
    });
    githubMocks.fetchReopenAfter.mockRejectedValueOnce(new Error("timeline 403"));

    const res = await POST(authedRequest("http://localhost/api/issues/reconcile", { method: "POST", body: {} }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.issuesClosed).toBe(0);
    expect(body.closesSkipped).toBe(1);
    const submitted = reconciliationMocks.executeActions.mock.calls[0]?.[0] as
      | Array<{ type: string; label?: string }>
      | undefined;
    expect(submitted?.map((action) => action.label)).toEqual(["status/ready"]);
  });

  it("confirms a cached close against the timeline and names the reopen it observes", async () => {
    // A cached post-merge close already withholds, but it is still read: no
    // open close candidate is decided on cache alone (#1730 review), and the
    // timeline carries the reopen's real time into the skip note instead of
    // the close's stamp.
    mockBodyKeywordMerge();
    githubMocks.fetchIssues.mockResolvedValue([
      { number: 42, title: "Crash on save", body: null, state: "open", labels: [{ name: "status/in-review" }] },
    ]);
    mockIssueRows([{ id: "issue-42", number: 42, closedAt: new Date("2026-10-04T00:00:00Z") }]);
    githubMocks.fetchReopenAfter.mockResolvedValueOnce(new Date("2026-10-05T06:00:00Z"));

    const res = await POST(authedRequest("http://localhost/api/issues/reconcile", { method: "POST", body: {} }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.closesSkipped).toBe(1);
    expect(githubMocks.fetchReopenAfter).toHaveBeenCalledWith(
      "org/repo",
      42,
      new Date("2026-10-02T08:00:00Z"),
    );
    const skipAudit = prismaMocks.auditRows.find((row) => row.action === "reconcile_close_skipped");
    expect(skipAudit?.notes).toContain("reopened after merged PR #7");
    expect(skipAudit?.notes).toContain("2026-10-05T06:00:00.000Z");
  });

  it("keeps a cached close withheld when the mirror repair write fails", async () => {
    // A refuted cached close only proceeds once the stale field is actually
    // cleared: if the repair fails, the close does not go forward on evidence
    // the pass could not converge, and the recorded close keeps withholding.
    mockBodyKeywordMerge();
    githubMocks.fetchIssues.mockResolvedValue([
      { number: 42, title: "Crash on save", body: null, state: "open", labels: [{ name: "status/in-review" }] },
    ]);
    mockIssueRows([{ id: "issue-42", number: 42, closedAt: new Date("2026-10-04T00:00:00Z") }]);
    githubMocks.fetchReopenAfter.mockResolvedValueOnce(null);
    // The repair attempt fails: the CAS write is pinned to the observed stamp.
    prismaMocks.issueUpdateMany.mockRejectedValueOnce(new Error("db write failed"));

    const res = await POST(authedRequest("http://localhost/api/issues/reconcile", { method: "POST", body: {} }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.closesSkipped).toBe(1);
    expect(body.issuesClosed).toBe(0);
    expect(githubMocks.fetchReopenAfter).toHaveBeenCalledTimes(1);
    expect(prismaMocks.issueUpdateMany).toHaveBeenCalledWith({
      where: { id: "issue-42", closedAt: new Date("2026-10-04T00:00:00Z") },
      data: { closedAt: null },
    });
    // The withhold is back to the recorded-close gate case, so the in-review
    // issue is still released to ready rather than parked.
    const submitted = reconciliationMocks.executeActions.mock.calls[0]?.[0] as
      | Array<{ type: string; label?: string }>
      | undefined;
    expect(submitted?.map((action) => action.label)).toEqual(["status/ready"]);
    const skipAudit = prismaMocks.auditRows.find((row) => row.action === "reconcile_close_skipped");
    expect(skipAudit?.notes).toContain("close recorded after merged PR #7");
    // A clear that never committed earns no annotation.
    expect(prismaMocks.auditRows.some((row) => row.action === "reconcile_stale_close_cleared")).toBe(false);
  });

  it("leaves the stale cached close in place when the close authority is ambiguous", async () => {
    // A clean timeline would normally refute the cached close, but no close will
    // be attempted while the authority is unorderable, so the mirror is not
    // cleared for a decision that waits (#1730 review).
    githubMocks.fetchClosedPullRequests.mockResolvedValue([
      {
        number: 7,
        state: "closed",
        title: "Fix the crash",
        body: "Fixes #42",
        merged_at: "2026-10-02T08:00:00Z",
        html_url: "https://github.com/org/repo/pull/7",
        merge_commit_sha: "merge-sha",
        head: { ref: "fix/issue-42", sha: "head-sha-7" },
      },
      {
        number: 9,
        state: "closed",
        title: "Also fixes the crash",
        body: "Closes #42",
        merged_at: "not-a-date",
        html_url: "https://github.com/org/repo/pull/9",
        merge_commit_sha: "merge-sha-9",
        head: { ref: "fix/issue-42-again", sha: "head-sha-9" },
      },
    ]);
    githubMocks.fetchIssues.mockResolvedValue([
      { number: 42, title: "Crash on save", body: null, state: "open", labels: [{ name: "status/in-review" }] },
    ]);
    mockIssueRows([{ id: "issue-42", number: 42, closedAt: new Date("2026-10-04T00:00:00Z") }]);

    const res = await POST(authedRequest("http://localhost/api/issues/reconcile", { method: "POST", body: {} }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.issuesClosed).toBe(0);
    expect(body.closesSkipped).toBe(1);
    expect(prismaMocks.issueUpdateMany).not.toHaveBeenCalled();
    const ambiguousSkip = prismaMocks.auditRows.find((row) => row.action === "reconcile_close_skipped");
    expect(ambiguousSkip?.notes).toContain("close recorded after merged PR #7");
  });

  it("keeps a cached close withheld when the compare-and-set clears no row", async () => {
    // A concurrent sync re-stamped closedAt between this pass's read and its
    // repair: count 0 means the field no longer holds the observed value, so
    // the refutation is stale and the recorded close withholds again.
    mockBodyKeywordMerge();
    githubMocks.fetchIssues.mockResolvedValue([
      { number: 42, title: "Crash on save", body: null, state: "open", labels: [{ name: "status/in-review" }] },
    ]);
    mockIssueRows([{ id: "issue-42", number: 42, closedAt: new Date("2026-10-04T00:00:00Z") }]);
    githubMocks.fetchReopenAfter.mockResolvedValueOnce(null);
    prismaMocks.issueUpdateMany.mockResolvedValueOnce({ count: 0 });

    const res = await POST(authedRequest("http://localhost/api/issues/reconcile", { method: "POST", body: {} }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.closesSkipped).toBe(1);
    expect(body.issuesClosed).toBe(0);
    // The trail never claims a clear that did not happen: the annotation is
    // written only after the compare-and-set committed a row.
    expect(prismaMocks.auditRows.some((row) => row.action === "reconcile_stale_close_cleared")).toBe(false);
    const skipAudit = prismaMocks.auditRows.find((row) => row.action === "reconcile_close_skipped");
    expect(skipAudit?.notes).toContain("close recorded after merged PR #7");
  });

  it("never repairs the mirror off an unreadable timeline: a cached close withholds on a terminal read", async () => {
    // The gap: refutation requires a CLEAN read. A terminal timeline error
    // cannot refute the cached close, so the recorded-close withhold stands
    // and no compare-and-set clears the field on evidence the read never gave.
    mockBodyKeywordMerge();
    githubMocks.fetchIssues.mockResolvedValue([
      { number: 42, title: "Crash on save", body: null, state: "open", labels: [{ name: "status/in-review" }] },
    ]);
    mockIssueRows([{ id: "issue-42", number: 42, closedAt: new Date("2026-10-04T00:00:00Z") }]);
    githubMocks.fetchReopenAfter.mockRejectedValueOnce(
      new ReopenTimelineUnreadableError("GitHub timeline for org/repo#42 carries a reopen without a usable created_at"),
    );

    const res = await POST(authedRequest("http://localhost/api/issues/reconcile", { method: "POST", body: {} }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.closesSkipped).toBe(1);
    expect(body.issuesClosed).toBe(0);
    expect(prismaMocks.issueUpdateMany).not.toHaveBeenCalled();
    // The recorded close is the gate's own reason, more specific than the
    // timeline park, and the in-review release still runs with it.
    const skipAudit = prismaMocks.auditRows.find((row) => row.action === "reconcile_close_skipped");
    expect(skipAudit?.notes).toContain("close recorded after merged PR #7");
    const submitted = reconciliationMocks.executeActions.mock.calls[0]?.[0] as
      | Array<{ type: string; label?: string }>
      | undefined;
    expect(submitted?.map((action) => action.label)).toEqual(["status/ready"]);
  });

  it("confirms a close candidate with no cached row against the timeline and holds on a confirmed reopen", async () => {
    // A close authority naming an issue Dispatch has never cached (or whose
    // row was pruned after its close and reopened since) has no local reopen
    // history: the bounded timeline read is its only evidence (#1730 review).
    // A confirmed post-merge reopen goes through the gate, so the issue is
    // also released to ready rather than parked.
    mockBodyKeywordMerge();
    githubMocks.fetchIssues.mockResolvedValue([
      { number: 42, title: "Crash on save", body: null, state: "open", labels: [{ name: "status/in-review" }] },
    ]);
    prismaMocks.issueFindMany.mockResolvedValue([]);
    githubMocks.fetchReopenAfter.mockResolvedValueOnce(new Date("2026-10-04T12:00:00Z"));

    const res = await POST(authedRequest("http://localhost/api/issues/reconcile", { method: "POST", body: {} }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.issuesClosed).toBe(0);
    expect(body.closesSkipped).toBe(1);
    expect(githubMocks.fetchReopenAfter).toHaveBeenCalledWith(
      "org/repo",
      42,
      new Date("2026-10-02T08:00:00Z"),
    );
    expect(reconciliationMocks.executeActions).toHaveBeenCalledWith(
      [expect.objectContaining({ type: "set_status", label: "status/ready" })],
      ["status/in-review"],
    );
    const skipAudit = prismaMocks.auditRows.find((row) => row.action === "reconcile_close_skipped");
    expect(skipAudit?.notes).toContain("2026-10-04T12:00:00.000Z");
    expect(skipAudit?.issueId).toBeNull();
  });

  it("closes a close candidate with no cached row when the timeline holds no post-merge reopen", async () => {
    // The timeline read answers: nothing reopened after the merge, so the
    // uncached candidate closes like any other — the live recheck now runs
    // per attempt inside the verifyClose hook (#1730 review), so the route
    // hands the close to executeActions instead of glancing at it itself.
    mockBodyKeywordMerge();
    githubMocks.fetchIssues.mockResolvedValue([
      { number: 42, title: "Crash on save", body: null, state: "open", labels: [{ name: "status/in-progress" }] },
    ]);
    prismaMocks.issueFindMany.mockResolvedValue([]);
    githubMocks.fetchReopenAfter.mockResolvedValueOnce(null);
    reconciliationMocks.executeActions.mockResolvedValue([
      {
        action: { type: "close_issue", issueNumber: 42, repoFullName: "org/repo", reason: "fixed" },
        success: true,
        beforeLabels: ["status/in-progress"],
        afterLabels: [],
      },
    ]);

    const res = await POST(authedRequest("http://localhost/api/issues/reconcile", { method: "POST", body: {} }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.issuesClosed).toBe(1);
    expect(body.closesSkipped).toBe(0);
    // One pass-start confirmation; the write-time re-read is the hook's job.
    expect(githubMocks.fetchReopenAfter).toHaveBeenCalledTimes(1);
    expect(reconciliationMocks.executeActions).toHaveBeenCalledWith(
      [expect.objectContaining({ type: "close_issue", issueNumber: 42 })],
      expect.any(Array),
      expect.objectContaining({ verifyClose: expect.any(Function) }),
    );
  });

  it("holds a close candidate with no cached row when its timeline is unreadable", async () => {
    // Fail closed: no cache row and no readable timeline means no evidence
    // either way, so the bare merge authority gets no close and no label.
    mockBodyKeywordMerge();
    githubMocks.fetchIssues.mockResolvedValue([
      { number: 42, title: "Crash on save", body: null, state: "open", labels: [{ name: "status/in-progress" }] },
    ]);
    prismaMocks.issueFindMany.mockResolvedValue([]);
    githubMocks.fetchReopenAfter.mockRejectedValueOnce(new Error("timeline 403"));

    const res = await POST(authedRequest("http://localhost/api/issues/reconcile", { method: "POST", body: {} }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.issuesClosed).toBe(0);
    expect(body.closesSkipped).toBe(1);
    expect(reconciliationMocks.executeActions).not.toHaveBeenCalled();
    const skipAudit = prismaMocks.auditRows.find((row) => row.action === "reconcile_close_skipped");
    expect(skipAudit?.notes).toContain("reopen evidence unavailable");
    expect(skipAudit?.issueId).toBeNull();
  });

  it("holds a close candidate with no cached row and an unparseable merge time without a timeline read", async () => {
    // No `since` bound to read and no local fallback: nothing can show the
    // close would not override a maintainer, so it waits fail-closed.
    mockBodyKeywordMerge({ merged_at: "not-a-date" });
    githubMocks.fetchIssues.mockResolvedValue([
      { number: 42, title: "Crash on save", body: null, state: "open", labels: [{ name: "status/in-progress" }] },
    ]);
    prismaMocks.issueFindMany.mockResolvedValue([]);

    const res = await POST(authedRequest("http://localhost/api/issues/reconcile", { method: "POST", body: {} }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.issuesClosed).toBe(0);
    expect(body.closesSkipped).toBe(1);
    expect(githubMocks.fetchReopenAfter).not.toHaveBeenCalled();
    expect(reconciliationMocks.executeActions).not.toHaveBeenCalled();
    const skipAudit = prismaMocks.auditRows.find((row) => row.action === "reconcile_close_skipped");
    expect(skipAudit?.notes).toContain("no usable merge time");
  });

  it("holds a cached candidate with no local reopen evidence when the timeline confirms a reopen", async () => {
    // The blocker shape: a close and a reopen completed inside one sync
    // interval, so sync never observed the closed state — no lifecycle
    // event, and GitHub nulled `closed_at` before the cache re-read. The
    // cache says "open, quiet"; only the forge timeline carries the
    // reopen, and a cached row is not evidence of complete lifecycle
    // coverage (#1727). The read runs, the reopen comes back confirmed,
    // and the close fails closed.
    mockBodyKeywordMerge();
    githubMocks.fetchIssues.mockResolvedValue([
      { number: 42, title: "Crash on save", body: null, state: "open", labels: [{ name: "status/in-review" }] },
    ]);
    mockIssueRows([{ id: "issue-42", number: 42 }]);
    githubMocks.fetchReopenAfter.mockResolvedValueOnce(new Date("2026-10-03T00:00:00Z"));

    const res = await POST(authedRequest("http://localhost/api/issues/reconcile", { method: "POST", body: {} }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.issuesClosed).toBe(0);
    expect(body.closesSkipped).toBe(1);
    expect(githubMocks.fetchReopenAfter).toHaveBeenCalledWith(
      "org/repo",
      42,
      new Date("2026-10-02T08:00:00Z"),
    );
    const skipAudit = prismaMocks.auditRows.find((row) => row.action === "reconcile_close_skipped");
    expect(skipAudit?.notes).toContain("reopened after merged PR #7");
    expect(skipAudit?.notes).toContain("2026-10-03T00:00:00.000Z");
    // The confirmed reopen is the gate case: the in-review issue is
    // released to ready rather than parked.
    expect(reconciliationMocks.executeActions).toHaveBeenCalledWith(
      [expect.objectContaining({ type: "set_status", label: "status/ready" })],
      ["status/in-review"],
    );
  });

  it("holds a cached candidate with no local reopen evidence when its timeline is unreadable", async () => {
    // Fail closed without a cache-row exception: an unreadable confirmation
    // proves nothing either way, so the bare merge authority gets no close
    // and no label, and the next pass retries.
    mockBodyKeywordMerge();
    githubMocks.fetchIssues.mockResolvedValue([
      { number: 42, title: "Crash on save", body: null, state: "open", labels: [{ name: "status/in-progress" }] },
    ]);
    mockIssueRows([{ id: "issue-42", number: 42 }]);
    githubMocks.fetchReopenAfter.mockRejectedValueOnce(new Error("timeline 403"));

    const res = await POST(authedRequest("http://localhost/api/issues/reconcile", { method: "POST", body: {} }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.issuesClosed).toBe(0);
    expect(body.closesSkipped).toBe(1);
    expect(reconciliationMocks.executeActions).not.toHaveBeenCalled();
    const skipAudit = prismaMocks.auditRows.find((row) => row.action === "reconcile_close_skipped");
    expect(skipAudit?.notes).toContain("reopen evidence unavailable");
  });

  it("parks a close whose timeline exceeds the bounded confirmation window", async () => {
    // The over-bound hold will not resolve on its own, so its skip names the
    // bound and the operator's escape instead of the generic retry wording.
    mockBodyKeywordMerge();
    githubMocks.fetchIssues.mockResolvedValue([
      { number: 42, title: "Crash on save", body: null, state: "open", labels: [{ name: "status/in-progress" }] },
    ]);
    mockIssueRows([{ id: "issue-42", number: 42 }]);
    githubMocks.fetchReopenAfter.mockRejectedValueOnce(
      new ReopenTimelineUnboundedError("GitHub timeline for org/repo#42 exceeded the bounded reopen-confirmation window"),
    );

    const res = await POST(authedRequest("http://localhost/api/issues/reconcile", { method: "POST", body: {} }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.issuesClosed).toBe(0);
    expect(body.closesSkipped).toBe(1);
    expect(reconciliationMocks.executeActions).not.toHaveBeenCalled();
    const skipAudit = prismaMocks.auditRows.find((row) => row.action === "reconcile_close_skipped");
    expect(skipAudit?.notes).toContain("bounded confirmation window");
    expect(skipAudit?.notes).toContain("operator");
  });

  it("parks a close whose timeline carries an unplaceable reopen entry", async () => {
    // A `reopened` entry with no usable created_at cannot be placed relative
    // to the merge, and retrying re-reads the same entry: terminal like the
    // over-bound park, so the skip names the park, not the generic retry.
    mockBodyKeywordMerge();
    githubMocks.fetchIssues.mockResolvedValue([
      { number: 42, title: "Crash on save", body: null, state: "open", labels: [{ name: "status/in-progress" }] },
    ]);
    mockIssueRows([{ id: "issue-42", number: 42 }]);
    githubMocks.fetchReopenAfter.mockRejectedValueOnce(
      new ReopenTimelineUnreadableError("GitHub timeline for org/repo#42 carries a reopen without a usable created_at"),
    );

    const res = await POST(authedRequest("http://localhost/api/issues/reconcile", { method: "POST", body: {} }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.issuesClosed).toBe(0);
    expect(body.closesSkipped).toBe(1);
    expect(reconciliationMocks.executeActions).not.toHaveBeenCalled();
    const skipAudit = prismaMocks.auditRows.find((row) => row.action === "reconcile_close_skipped");
    expect(skipAudit?.notes).toBe(REOPEN_TIMELINE_UNREADABLE_NOTE);
    expect(skipAudit?.notes).not.toContain("holding close for a later pass");
  });

  it("uses the transient retry note for a plain timeline failure, not the terminal park", async () => {
    // The split the park tests pin from the other side: a transport failure
    // the next pass may resolve must keep the retry wording, or the operator
    // chases a park that would have healed on its own.
    mockBodyKeywordMerge();
    githubMocks.fetchIssues.mockResolvedValue([
      { number: 42, title: "Crash on save", body: null, state: "open", labels: [{ name: "status/in-progress" }] },
    ]);
    mockIssueRows([{ id: "issue-42", number: 42 }]);
    githubMocks.fetchReopenAfter.mockRejectedValueOnce(new Error("timeline 502"));

    const res = await POST(authedRequest("http://localhost/api/issues/reconcile", { method: "POST", body: {} }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.issuesClosed).toBe(0);
    expect(body.closesSkipped).toBe(1);
    const skipAudit = prismaMocks.auditRows.find((row) => row.action === "reconcile_close_skipped");
    expect(skipAudit?.notes).toContain("holding close for a later pass");
    expect(skipAudit?.notes).not.toContain("parked for operator action");
  });

  it("closes normally on a single qualifying merge whose merge time is valid", async () => {
    // The ambiguity withhold must not spill over: one dated keyword merge is
    // orderable and closes like any other pass.
    mockBodyKeywordMerge();
    githubMocks.fetchIssues.mockResolvedValue([
      { number: 42, title: "Crash on save", body: null, state: "open", labels: [{ name: "status/in-progress" }] },
    ]);
    mockIssueRows([{ id: "issue-42", number: 42 }]);
    reconciliationMocks.executeActions.mockResolvedValue([
      {
        action: { type: "close_issue", issueNumber: 42, repoFullName: "org/repo", reason: "fixed" },
        success: true,
        beforeLabels: ["status/in-progress"],
        afterLabels: [],
      },
    ]);

    const res = await POST(authedRequest("http://localhost/api/issues/reconcile", { method: "POST", body: {} }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.issuesClosed).toBe(1);
    expect(body.closesSkipped).toBe(0);
    expect(prismaMocks.auditRows.some((row) => row.action === "reconcile_close_skipped")).toBe(false);
  });

  it("holds the close when several merges name the issue and one has no usable merge time", async () => {
    // The dated merge would win the newest-authority sort, but an unorderable
    // merge in the same qualifying set means "newest" is not knowable — the
    // undated one could postdate a reopen the pass cannot place. So no merge
    // gets to be the authority and the close waits (#1730 review).
    githubMocks.fetchClosedPullRequests.mockResolvedValue([
      {
        number: 7,
        state: "closed",
        title: "Fix the crash",
        body: "Fixes #42",
        merged_at: "2026-10-02T08:00:00Z",
        html_url: "https://github.com/org/repo/pull/7",
        merge_commit_sha: "merge-sha",
        head: { ref: "fix/issue-42", sha: "head-sha-7" },
      },
      {
        number: 9,
        state: "closed",
        title: "Also fixes the crash",
        body: "Closes #42",
        merged_at: "not-a-date",
        html_url: "https://github.com/org/repo/pull/9",
        merge_commit_sha: "merge-sha-9",
        head: { ref: "fix/issue-42-again", sha: "head-sha-9" },
      },
    ]);
    githubMocks.fetchIssues.mockResolvedValue([
      { number: 42, title: "Crash on save", body: null, state: "open", labels: [{ name: "status/in-progress" }] },
    ]);
    mockIssueRows([{ id: "issue-42", number: 42 }]);

    const res = await POST(authedRequest("http://localhost/api/issues/reconcile", { method: "POST", body: {} }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.issuesClosed).toBe(0);
    expect(body.closesSkipped).toBe(1);
    expect(reconciliationMocks.executeActions).not.toHaveBeenCalled();
    const skipAudit = prismaMocks.auditRows.find((row) => row.action === "reconcile_close_skipped");
    expect(skipAudit?.notes).toBe(CLOSE_AUTHORITY_AMBIGUOUS_MERGE_NOTE);
  });

  it("holds a cached candidate with no reopen evidence when the merge time is unparseable", async () => {
    // The gate used to reject an invalid merge time only when a reopen
    // existed to compare: a quiet cache row let an unorderable merge close
    // anyway (#1730 review). With no `since` bound nothing can be
    // confirmed, so the close waits fail-closed without a timeline read —
    // and with no reopen observed, no label rides along either, not even
    // the in-review release: an ambiguity withhold writes nothing.
    mockBodyKeywordMerge({ merged_at: "not-a-date" });
    githubMocks.fetchIssues.mockResolvedValue([
      { number: 42, title: "Crash on save", body: null, state: "open", labels: [{ name: "status/in-review" }] },
    ]);
    mockIssueRows([{ id: "issue-42", number: 42 }]);

    const res = await POST(authedRequest("http://localhost/api/issues/reconcile", { method: "POST", body: {} }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.issuesClosed).toBe(0);
    expect(body.closesSkipped).toBe(1);
    expect(githubMocks.fetchReopenAfter).not.toHaveBeenCalled();
    expect(reconciliationMocks.executeActions).not.toHaveBeenCalled();
    const skipAudit = prismaMocks.auditRows.find((row) => row.action === "reconcile_close_skipped");
    expect(skipAudit?.notes).toContain("no usable merge time");
  });

  it("still runs open-PR health handling for a close withheld on an unorderable merge time", async () => {
    // The ambiguity withhold covers the close only. An issue that also has an
    // open PR keeps that pass's health/status handling, so an unorderable merge
    // does not park the issue untracked for the whole pass (#1730 review).
    mockBodyKeywordMerge({ merged_at: "not-a-date" });
    githubMocks.fetchPullRequests.mockResolvedValue([
      {
        number: 11,
        state: "open",
        title: "Follow-up fix",
        body: null,
        merged_at: null,
        draft: false,
        url: "https://api.github.com/repos/org/repo/pulls/11",
        html_url: "https://github.com/org/repo/pull/11",
        head: { ref: "issue-42-followup", sha: "head-sha-11" },
      },
    ]);
    githubMocks.fetchLinkedPrHealthInput.mockResolvedValue({
      url: "https://github.com/org/repo/pull/11",
      number: 11,
      state: "open",
      draft: false,
      mergedAt: null,
      mergeStateStatus: "CLEAN",
      reviewDecision: null,
      checkFailures: [],
    });
    githubMocks.fetchIssues.mockResolvedValue([
      { number: 42, title: "Crash on save", body: null, state: "open", labels: [{ name: "status/ready" }] },
    ]);
    mockIssueRows([{ id: "issue-42", number: 42 }]);
    reconciliationMocks.executeActions.mockResolvedValueOnce([
      {
        action: {
          type: "set_status",
          issueNumber: 42,
          repoFullName: "org/repo",
          label: "status/in-review",
          reason: "Open PR #11 is healthy/pending",
        },
        success: true,
        beforeLabels: ["status/ready"],
        afterLabels: ["status/in-review"],
      },
    ]);

    const res = await POST(authedRequest("http://localhost/api/issues/reconcile", { method: "POST", body: {} }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.issuesClosed).toBe(0);
    expect(body.closesSkipped).toBe(1);
    expect(githubMocks.fetchReopenAfter).not.toHaveBeenCalled();
    const withholdAudit = prismaMocks.auditRows.filter((row) => row.action === "reconcile_close_skipped");
    expect(withholdAudit).toHaveLength(1);
    expect(withholdAudit[0]?.notes).toContain("no usable merge time");
    // The withhold stripped the close, not the open PR's status handling.
    expect(reconciliationMocks.executeActions).toHaveBeenCalledWith(
      [expect.objectContaining({ type: "set_status", label: "status/in-review" })],
      ["status/ready"],
    );
  });

  it("still runs open-PR health handling for a close withheld on an ambiguous close authority", async () => {
    // Same fall-through as a single unorderable merge: the ambiguity is about
    // which merge closes the issue, not about the open PR's own health, so the
    // healthy-PR status handling still runs while the close waits.
    githubMocks.fetchClosedPullRequests.mockResolvedValue([
      {
        number: 7,
        state: "closed",
        title: "Fix the crash",
        body: "Fixes #42",
        merged_at: "2026-10-02T08:00:00Z",
        html_url: "https://github.com/org/repo/pull/7",
        merge_commit_sha: "merge-sha-7",
        head: { ref: "fix/issue-42", sha: "head-sha-7" },
      },
      {
        number: 9,
        state: "closed",
        title: "Also fixes the crash",
        body: "Closes #42",
        merged_at: "not-a-date",
        html_url: "https://github.com/org/repo/pull/9",
        merge_commit_sha: "merge-sha-9",
        head: { ref: "fix/issue-42-again", sha: "head-sha-9" },
      },
    ]);
    githubMocks.fetchPullRequests.mockResolvedValue([
      {
        number: 11,
        state: "open",
        title: "Follow-up fix",
        body: null,
        merged_at: null,
        draft: false,
        url: "https://api.github.com/repos/org/repo/pulls/11",
        html_url: "https://github.com/org/repo/pull/11",
        head: { ref: "issue-42-followup", sha: "head-sha-11" },
      },
    ]);
    githubMocks.fetchLinkedPrHealthInput.mockResolvedValue({
      url: "https://github.com/org/repo/pull/11",
      number: 11,
      state: "open",
      draft: false,
      mergedAt: null,
      mergeStateStatus: "CLEAN",
      reviewDecision: null,
      checkFailures: [],
    });
    githubMocks.fetchIssues.mockResolvedValue([
      { number: 42, title: "Crash on save", body: null, state: "open", labels: [{ name: "status/ready" }] },
    ]);
    mockIssueRows([{ id: "issue-42", number: 42 }]);
    reconciliationMocks.executeActions.mockResolvedValueOnce([
      {
        action: {
          type: "set_status",
          issueNumber: 42,
          repoFullName: "org/repo",
          label: "status/in-review",
          reason: "Open PR #11 is healthy/pending",
        },
        success: true,
        beforeLabels: ["status/ready"],
        afterLabels: ["status/in-review"],
      },
    ]);

    const res = await POST(authedRequest("http://localhost/api/issues/reconcile", { method: "POST", body: {} }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.issuesClosed).toBe(0);
    expect(body.closesSkipped).toBe(1);
    const withholdAudit = prismaMocks.auditRows.filter((row) => row.action === "reconcile_close_skipped");
    expect(withholdAudit).toHaveLength(1);
    expect(withholdAudit[0]?.notes).toBe(CLOSE_AUTHORITY_AMBIGUOUS_MERGE_NOTE);
    // Unlike a single unorderable merge, the dated authority still owes (and
    // answers) its bounded read; the withhold is the newest-merge ambiguity.
    expect(githubMocks.fetchReopenAfter).toHaveBeenCalledWith(
      "org/repo",
      42,
      new Date("2026-10-02T08:00:00Z"),
    );
    // The withhold stripped the close, not the open PR's status handling.
    expect(reconciliationMocks.executeActions).toHaveBeenCalledWith(
      [expect.objectContaining({ type: "set_status", label: "status/in-review" })],
      ["status/ready"],
    );
  });

  it("skips a close the live issue already closed upstream", async () => {
    // #1730 review: the live recheck is no longer a route-level glance that
    // pre-filters the action — the close reaches executeActions with a
    // verifyClose hook, and the hook answers "already closed upstream".
    // Our close is redundant: it is held, recorded, and GitHub is not
    // written for this issue.
    mockBodyKeywordMerge();
    githubMocks.fetchIssues.mockResolvedValue([
      { number: 42, title: "Crash on save", body: null, state: "open", labels: [{ name: "status/in-progress" }] },
    ]);
    mockIssueRows([{ id: "issue-42", number: 42 }]);
    githubMocks.fetchIssue.mockResolvedValueOnce({ state: "closed" });
    reconciliationMocks.executeActions.mockImplementation(executeActionsStandIn);

    const res = await POST(authedRequest("http://localhost/api/issues/reconcile", { method: "POST", body: {} }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.issuesClosed).toBe(0);
    expect(body.closesSkipped).toBeGreaterThanOrEqual(1);
    // The close is handed to executeActions together with the hook — no
    // route-level pre-filtering anymore.
    expect(reconciliationMocks.executeActions).toHaveBeenCalledWith(
      expect.arrayContaining([expect.objectContaining({ type: "close_issue", issueNumber: 42 })]),
      expect.any(Array),
      expect.objectContaining({ verifyClose: expect.any(Function) }),
    );
    const skipAudit = prismaMocks.auditRows.find((row) => row.action === "reconcile_close_skipped");
    expect(skipAudit?.notes).toContain("already closed upstream");
    expect(skipAudit?.issueId).toBe("issue-42");
    // A held close is a skip, not a failed write: no generic close audit row.
    expect(prismaMocks.auditRows.some((row) => row.action === "reconcile_close_issue")).toBe(false);
  });

  it("holds a close when the live issue re-read fails", async () => {
    // Writing blind is not an option: the hook's failed read holds the close
    // retryably and the next pass retries. The note is stable text; the raw
    // error stays in the log.
    mockBodyKeywordMerge();
    githubMocks.fetchIssues.mockResolvedValue([
      { number: 42, title: "Crash on save", body: null, state: "open", labels: [{ name: "status/in-progress" }] },
    ]);
    mockIssueRows([{ id: "issue-42", number: 42 }]);
    githubMocks.fetchIssue.mockRejectedValueOnce(new Error("github 502"));
    reconciliationMocks.executeActions.mockImplementation(executeActionsStandIn);

    const res = await POST(authedRequest("http://localhost/api/issues/reconcile", { method: "POST", body: {} }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.issuesClosed).toBe(0);
    expect(body.closesSkipped).toBeGreaterThanOrEqual(1);
    const skipAudit = prismaMocks.auditRows.find((row) => row.action === "reconcile_close_skipped");
    expect(skipAudit?.notes).toContain("live issue recheck failed");
    expect(prismaMocks.auditRows.some((row) => row.action === "reconcile_close_issue")).toBe(false);
  });

  it("holds a close when the issue changed between the plan and the write", async () => {
    // #1727 review: the plan is only valid for the snapshot it read. A label,
    // claim, or body edit after the pass listed the issue moves `updated_at`,
    // and the write-time re-read catches it: no PATCH, a skip note, and the
    // next pass re-decides from the current state.
    mockBodyKeywordMerge();
    githubMocks.fetchIssues.mockResolvedValue([
      {
        number: 42,
        title: "Crash on save",
        body: null,
        state: "open",
        labels: [{ name: "status/in-progress" }],
        updated_at: "2026-10-03T00:00:00Z",
      },
    ]);
    mockIssueRows([{ id: "issue-42", number: 42 }]);
    githubMocks.fetchIssue.mockResolvedValue({ state: "open", updated_at: "2026-10-03T00:05:00Z" });
    reconciliationMocks.executeActions.mockImplementation(executeActionsStandIn);

    const res = await POST(authedRequest("http://localhost/api/issues/reconcile", { method: "POST", body: {} }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.issuesClosed).toBe(0);
    expect(body.closesSkipped).toBe(1);
    const skipAudit = prismaMocks.auditRows.find((row) => row.action === "reconcile_close_skipped");
    expect(skipAudit?.notes).toContain("issue changed since this pass planned the close");
    // #1730 review: the note carries no observation stamp — on a busy issue
    // every pass edits it, and an embedded `updated_at` would defeat the
    // #1363 identical-note suppression with a fresh skip row per pass.
    expect(skipAudit?.notes).not.toMatch(/\d{4}-\d{2}-\d{2}/);
    expect(prismaMocks.auditRows.some((row) => row.action === "reconcile_close_issue")).toBe(false);

    // A second pass holds the same way and the identical annotation is not
    // re-written.
    const second = await (
      await POST(authedRequest("http://localhost/api/issues/reconcile", { method: "POST", body: {} }))
    ).json();
    expect(second.closesSkipped).toBe(1);
    expect(prismaMocks.auditRows.filter((row) => row.action === "reconcile_close_skipped")).toHaveLength(1);
  });

  it("closes on the next pass once the listing carries the moved stamp", async () => {
    // #1730 review: the changed-snapshot withhold costs the pass that lost the
    // race, not the close. Every pass re-lists issues, so the next pass plans
    // from the stamp the writer moved and the guard compares equal stamps.
    mockBodyKeywordMerge();
    const listedAt = "2026-10-03T00:00:00Z";
    const movedAt = "2026-10-03T00:05:00Z";
    let snapshot = listedAt;
    githubMocks.fetchIssues.mockImplementation(async () => [
      {
        number: 42,
        title: "Crash on save",
        body: null,
        state: "open",
        labels: [{ name: "status/in-progress" }],
        updated_at: snapshot,
      },
    ]);
    mockIssueRows([{ id: "issue-42", number: 42 }]);
    githubMocks.fetchIssue.mockResolvedValue({ state: "open", updated_at: movedAt });
    reconciliationMocks.executeActions.mockImplementation(executeActionsStandIn);

    const first = await (
      await POST(authedRequest("http://localhost/api/issues/reconcile", { method: "POST", body: {} }))
    ).json();
    expect(first.issuesClosed).toBe(0);
    expect(first.closesSkipped).toBe(1);

    // The writer's edit is now the snapshot the pass starts from.
    snapshot = movedAt;
    const next = await (
      await POST(authedRequest("http://localhost/api/issues/reconcile", { method: "POST", body: {} }))
    ).json();
    expect(next.issuesClosed).toBe(1);
    expect(next.closesSkipped).toBe(0);
    expect(prismaMocks.auditRows.some((row) => row.action === "reconcile_close_issue")).toBe(true);
  });

  it("holds a close when the timeline shows a post-merge reopen at write time", async () => {
    // #1730 review: the pass-start confirmation is minutes stale by write
    // time. A reopen landing after it is invisible to the gate but caught by
    // the verifyClose re-read: the first fetchReopenAfter call (the bounded
    // confirmation pool) answers clean, the second (inside the hook, at the
    // merge-bound) confirms the reopen.
    mockBodyKeywordMerge();
    githubMocks.fetchIssues.mockResolvedValue([
      { number: 42, title: "Crash on save", body: null, state: "open", labels: [{ name: "status/in-progress" }] },
    ]);
    mockIssueRows([{ id: "issue-42", number: 42 }]);
    // lifecycleEventFindMany stays empty: no local evidence to narrow it.
    let reopenReads = 0;
    githubMocks.fetchReopenAfter.mockImplementation(async () => {
      reopenReads += 1;
      return reopenReads === 1 ? null : new Date("2026-10-04T12:00:00Z");
    });
    reconciliationMocks.executeActions.mockImplementation(executeActionsStandIn);

    const res = await POST(authedRequest("http://localhost/api/issues/reconcile", { method: "POST", body: {} }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.issuesClosed).toBe(0);
    expect(body.closesSkipped).toBe(1);
    const skipAudit = prismaMocks.auditRows.find((row) => row.action === "reconcile_close_skipped");
    expect(skipAudit?.notes).toContain("reopened after merged PR");
    expect(skipAudit?.notes).toContain("2026-10-04T12:00:00.000Z");
    expect(prismaMocks.auditRows.some((row) => row.action === "reconcile_close_issue")).toBe(false);
  });

  it("falls back to repo+number for the skip audit of an unsynced issue", async () => {
    // No cached row means no issueId to key the #1363 dedupe on: the skip
    // row still records, linked only by repo + number.
    mockBodyKeywordMerge();
    githubMocks.fetchIssues.mockResolvedValue([
      { number: 42, title: "Crash on save", body: null, state: "open", labels: [{ name: "status/in-progress" }] },
    ]);
    prismaMocks.issueFindMany.mockResolvedValue([]);
    // The uncached candidate first owes its bounded timeline read (#1730
    // review); a clean timeline lets the close reach the write-time hook,
    // whose live re-read then fails.
    githubMocks.fetchReopenAfter.mockResolvedValueOnce(null);
    githubMocks.fetchIssue.mockRejectedValueOnce(new Error("github 502"));
    reconciliationMocks.executeActions.mockImplementation(executeActionsStandIn);

    const res = await POST(authedRequest("http://localhost/api/issues/reconcile", { method: "POST", body: {} }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.closesSkipped).toBe(1);
    const skipAudit = prismaMocks.auditRows.find((row) => row.action === "reconcile_close_skipped");
    expect(skipAudit?.issueId).toBeNull();
    expect(skipAudit?.repoFullName).toBe("org/repo");
    expect(skipAudit?.issueNumber).toBe(42);
    const lookup = prismaMocks.auditLogFindFirst.mock.calls
      .map((call) => call[0].where)
      .find((where) => where.action === "reconcile_close_skipped");
    expect(lookup).toMatchObject({ repoFullName: "org/repo", issueNumber: 42 });
    expect(lookup).not.toHaveProperty("issueId");
  });

  it("releases a withheld in-review issue to ready so workers can see it again", async () => {
    // Withholding the close is not a freeze: a maintainer reopened the issue
    // over a merged PR, and an issue parked in `status/in-review` with no open
    // PR is invisible to the queue with nothing left to advance it. The skip
    // records, the close never happens, and the status release does.
    mockBodyKeywordMerge();
    githubMocks.fetchIssues.mockResolvedValue([
      {
        number: 42,
        title: "Crash on save",
        body: null,
        state: "open",
        labels: [{ name: "status/in-review" }],
      },
    ]);
    mockIssueRows([{ id: "issue-42", number: 42 }]);
    prismaMocks.lifecycleRows.push({
      kind: "issue_reopened",
      source: "sync",
      issueId: "issue-42",
      issueNumber: 42,
      dedupeKey: "sync|org/repo|42|issue_reopened|2026-10-05",
      occurredAt: new Date("2026-10-05T00:00:00Z"),
    });
    githubMocks.fetchReopenAfter.mockResolvedValue(new Date("2026-10-05T00:00:00Z"));

    const res = await POST(authedRequest("http://localhost/api/issues/reconcile", { method: "POST", body: {} }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.issuesClosed).toBe(0);
    expect(body.closesSkipped).toBe(1);
    expect(reconciliationMocks.executeActions).toHaveBeenCalledWith(
      [expect.objectContaining({ type: "set_status", issueNumber: 42, label: "status/ready" })],
      ["status/in-review"],
    );
    const submitted = reconciliationMocks.executeActions.mock.calls[0][0] as Array<{ type: string }>;
    expect(submitted.some((action) => action.type === "close_issue")).toBe(false);
  });

  it("orders the close authority by parsed merge time, not raw-string order", async () => {
    // GitHub's second-precision `...Z` shape sorts lexicographically like time,
    // but an ISO offset form does not: #5 merged at 07:00Z yet its string
    // outranks #8's 08:00Z. The reopen lands between them, so only a numeric
    // comparison picks the newest merge (#8) and lets the legitimate close
    // through.
    githubMocks.fetchClosedPullRequests.mockResolvedValue([
      {
        number: 5,
        state: "closed",
        title: "First attempt",
        body: "Fixes #42",
        merged_at: "2026-10-02T10:00:00+03:00",
        html_url: "https://github.com/org/repo/pull/5",
        merge_commit_sha: "merge-sha-5",
        head: { ref: "attempt-one", sha: "head-5" },
      },
      {
        number: 8,
        state: "closed",
        title: "Real fix",
        body: "Fixes #42",
        merged_at: "2026-10-02T08:00:00Z",
        html_url: "https://github.com/org/repo/pull/8",
        merge_commit_sha: "merge-sha-8",
        head: { ref: "attempt-two", sha: "head-8" },
      },
    ]);
    githubMocks.fetchIssues.mockResolvedValue([
      { number: 42, title: "Crash on save", body: null, state: "open", labels: [] },
    ]);
    mockIssueRows([{ id: "issue-42", number: 42 }]);
    prismaMocks.lifecycleRows.push({
      kind: "issue_reopened",
      source: "sync",
      issueId: "issue-42",
      issueNumber: 42,
      dedupeKey: "sync|org/repo|42|issue_reopened|2026-10-02T07:30",
      occurredAt: new Date("2026-10-02T07:30:00Z"),
    });
    reconciliationMocks.executeActions.mockResolvedValue([
      {
        action: { type: "close_issue", issueNumber: 42, repoFullName: "org/repo", reason: "fixed" },
        success: true,
        beforeLabels: [],
        afterLabels: [],
      },
    ]);

    const res = await POST(authedRequest("http://localhost/api/issues/reconcile", { method: "POST", body: {} }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.issuesClosed).toBe(1);
    expect(body.closesSkipped).toBe(0);
    const closes = prismaMocks.lifecycleRows.filter((row) => row.kind === "issue_closed");
    expect(closes).toHaveLength(1);
    expect(closes[0].metadata).toMatchObject({ pullRequestNumber: 8 });
  });

  it("confirms reopen evidence for many candidates in parallel, capped at the pool bound", async () => {
    // One bounded timeline read per candidate whose sync-recorded reopen
    // outstamps the merge. The candidates are independent, so a repo holding
    // many keyword merges must not pay for them one at a time — and must not
    // fan out without limit either.
    const numbers = [42, 43, 44, 45, 46, 47];
    githubMocks.fetchClosedPullRequests.mockResolvedValue(
      numbers.map((n, i) => ({
        number: 100 + i,
        state: "closed",
        title: `Fix ${n}`,
        body: `Fixes #${n}`,
        merged_at: "2026-10-02T08:00:00Z",
        html_url: `https://github.com/org/repo/pull/${100 + i}`,
        merge_commit_sha: `merge-sha-${n}`,
        head: { ref: `attempt-${n}`, sha: `head-${n}` },
      })),
    );
    githubMocks.fetchIssues.mockResolvedValue(
      numbers.map((n) => ({ number: n, title: `Issue ${n}`, body: null, state: "open", labels: [] })),
    );
    mockIssueRows(numbers.map((n) => ({ id: `issue-${n}`, number: n })));
    for (const n of numbers) {
      prismaMocks.lifecycleRows.push({
        kind: "issue_reopened",
        source: "sync",
        issueId: `issue-${n}`,
        issueNumber: n,
        dedupeKey: `sync|org/repo|${n}|issue_reopened|2026-10-05`,
        occurredAt: new Date("2026-10-05T00:00:00Z"),
      });
    }

    let inFlight = 0;
    let peak = 0;
    githubMocks.fetchReopenAfter.mockImplementation(async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      return new Date("2026-10-04T00:00:00Z");
    });

    const res = await POST(authedRequest("http://localhost/api/issues/reconcile", { method: "POST", body: {} }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(githubMocks.fetchReopenAfter).toHaveBeenCalledTimes(numbers.length);
    expect(body.closesSkipped).toBe(numbers.length);
    // More than one at a time, never more than the bound.
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(4);
  });
});
