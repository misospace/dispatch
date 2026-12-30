/**
 * #1532: the rebase-only intake contract at the next-task route.
 *
 * Self-contained harness: the PR-fix queue is a stateful in-memory store so
 * a hand-out genuinely mutates the row (the deferred/duplicate/concurrent
 * cases depend on the row's live state, not on call counts).
 */
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { TEST_AGENT_TOKEN as mockToken, makeDispatchEnvMock, authedRequest } from "@/test/route-helpers";
import { resetLaneConfig, setLaneConfig } from "@/lib/lane-config";
import { rebaseEpisodeIdentity } from "@/lib/pr-fix-queue";

process.env.DISPATCH_AGENT_TOKEN = mockToken;
// #1569: the ownership gate refuses a row with no recorded claimant in every
// mode, so the rollout mode is pinned here instead of inherited from whichever
// suite the worker ran before (the mode is process-global). The fixtures
// below carry a resolved claimant, so the hand-out path is the same in every
// mode; the gate's per-mode semantics are covered in
// src/lib/pr-fix-ownership-queue.test.ts.
process.env.DISPATCH_PR_FIX_OWNERSHIP_MODE = "enforce";

vi.mock("@/lib/dispatch-env", () => makeDispatchEnvMock(mockToken));

const { mocks, matchRow, applyData } = vi.hoisted(() => {
  /** One OR arm of a composed Prisma pin, evaluated against a fake row. */
  const matchesOrArm = (row: any, cond: any): boolean => {
    if ("dispatchedGeneration" in cond) {
      return cond.dispatchedGeneration === null
        ? row.dispatchedGeneration == null
        : row.dispatchedGeneration != null && row.dispatchedGeneration !== cond.dispatchedGeneration.not;
    }
    if ("ciParkState" in cond) {
      return cond.ciParkState === null
        ? row.ciParkState == null
        : row.ciParkState != null && row.ciParkState !== cond.ciParkState.not;
    }
    // The issuance pin (#1327): the row must still anchor the lane being
    // issued — its mutable type, or the attempt stamp that names it.
    if ("type" in cond) return row.type === cond.type;
    if ("attemptType" in cond) return row.attemptType === cond.attemptType;
    return false;
  };

  const matchRow = (row: any, where: any): boolean => {
    if (!where) return true;
    if (where.id !== undefined && row.id !== where.id) return false;
    if (where.generation !== undefined && row.generation !== where.generation) return false;
    if (typeof where.dispatchedGeneration === "number" && row.dispatchedGeneration !== where.dispatchedGeneration) return false;
    if (where.lane !== undefined && row.lane !== where.lane) return false;
    if (where.status !== undefined) {
      if (typeof where.status === "string") {
        if (row.status !== where.status) return false;
      } else if (Array.isArray(where.status?.in) && !where.status.in.includes(row.status)) {
        return false;
      }
    }
    if (Array.isArray(where.agentHandouts?.equals) && (row.agentHandouts ?? []).length !== where.agentHandouts.equals.length) {
      return false;
    }
    if (where.agentHandouts?.isEmpty === true && (row.agentHandouts ?? []).length > 0) {
      return false;
    }
    if (where.NOT?.agentHandouts?.has !== undefined && (row.agentHandouts ?? []).includes(where.NOT.agentHandouts.has)) {
      return false;
    }
    if (where.evidenceSequence?.gte !== undefined && !(row.evidenceSequence >= where.evidenceSequence.gte)) {
      return false;
    }
    if (where.attemptEvidenceWatermark === null && row.attemptEvidenceWatermark != null) return false;
    // #1676 re-review: the model-phase append pins the authority read-set the
    // gate decided on (linked issue + head/episode identity); enforce that
    // equality like any other scalar so the pin's miss is observable.
    for (const key of ["issue", "headSha", "attemptHeadSha", "rebaseEpisodeId"] as const) {
      if (key in where && (row[key] ?? null) !== (where[key] ?? null)) return false;
    }
    if (
      Array.isArray(where.postDispatchEvidenceKeys?.equals) &&
      JSON.stringify(row.postDispatchEvidenceKeys ?? []) !== JSON.stringify(where.postDispatchEvidenceKeys.equals)
    ) {
      return false;
    }
    if (where.OR && !where.OR.some((cond: any) => matchesOrArm(row, cond))) return false;
    for (const group of where.AND ?? []) {
      if (group.OR && !group.OR.some((cond: any) => matchesOrArm(row, cond))) return false;
    }
    return true;
  };

  const applyData = (row: any, data: any): void => {
    const patch: Record<string, any> = { ...data };
    for (const key of Object.keys(patch)) {
      const value = patch[key];
      if (value && typeof value === "object" && Array.isArray(value.push)) {
        patch[key] = [...(Array.isArray(row[key]) ? row[key] : []), ...value.push];
      } else if (value && typeof value === "object" && typeof value.increment === "number") {
        patch[key] = (row[key] ?? 0) + value.increment;
      }
    }
    Object.assign(row, patch);
  };

  return {
    mocks: {
      prFixRows: [] as any[],
      issueFindMany: vi.fn(),
      issueFindFirst: vi.fn(),
      issueFindFirstLocked: vi.fn(),
      prFixFindMany: vi.fn(),
      prFixFindUnique: vi.fn(),
      prFixCreate: vi.fn(),
      prFixHistoryCreate: vi.fn(),
      prFixUpdateMany: vi.fn(),
      fetchPullRequestLabels: vi.fn(),
      fetchPullRequestHeadSha: vi.fn(),
      // #1638: materialization gate proof — echo the base repo by default.
      fetchPullRequestHeadRepo: vi.fn(),
      findLeasedIssueIds: vi.fn(),
      capacityHandoffFindMany: vi.fn(),
      capacityHandoffDeleteMany: vi.fn(),
      noPrConclusionFindMany: vi.fn(),
      noPrConclusionDeleteMany: vi.fn(),
      // #1918: the durable escalation hand-off read, and the claim read that
      // can consume it. A rebase-only poll is still the destination
      // identity's poll, so it loads the brief too.
      escalationHandoffFindMany: vi.fn(),
      lifecycleEventFindMany: vi.fn(),
      // Queue-client surfaces touched THROUGH a transaction (the REBASE
      // admission transaction and the #1503 issuance fence).
      prFixTxSurfaces: [] as string[],
    },
    matchRow,
    applyData,
  };
});

vi.mock("@/lib/prisma", () => {
  const prFixQueueItem = {
    findMany: async ({ where }: any = {}) => {
      mocks.prFixFindMany({ where });
      return mocks.prFixRows.filter((row: any) => matchRow(row, where));
    },
    findUnique: async ({ where }: any) => {
      mocks.prFixFindUnique({ where });
      if (where?.id !== undefined) return mocks.prFixRows.find((row: any) => row.id === where.id) ?? null;
      return mocks.prFixRows.find((row: any) => row.repo === where?.repo_pr?.repo && row.pr === where?.repo_pr?.pr) ?? null;
    },
    create: async (args: any) => mocks.prFixCreate(args),
    updateMany: async (args: any) => mocks.prFixUpdateMany(args),
  };
  // The transaction client shares the module client's rows, so a hand-out
  // written inside the admission transaction is visible to the next poll —
  // only the recorded surface differs.
  const txPrFixQueueItem = {
    findMany: async (args: any) => {
      mocks.prFixTxSurfaces.push("findMany");
      return prFixQueueItem.findMany(args);
    },
    findUnique: async (args: any) => {
      mocks.prFixTxSurfaces.push("findUnique");
      return prFixQueueItem.findUnique(args);
    },
    create: async (args: any) => {
      mocks.prFixTxSurfaces.push("create");
      return prFixQueueItem.create(args);
    },
    updateMany: async (args: any) => {
      mocks.prFixTxSurfaces.push("updateMany");
      return prFixQueueItem.updateMany(args);
    },
  };
  return {
    prisma: {
      issue: { findMany: mocks.issueFindMany, findFirst: mocks.issueFindFirst },
      // #1918: the escalation hand-off read and the claim read that can
      // consume it. No hand-off row exists in these cases unless a test says
      // otherwise.
      escalationHandoff: { findMany: mocks.escalationHandoffFindMany },
      issueLifecycleEvent: { findMany: mocks.lifecycleEventFindMany },
      noPrConclusion: {
        findMany: mocks.noPrConclusionFindMany,
        deleteMany: mocks.noPrConclusionDeleteMany,
      },
      prFixQueueItem,
      prFixHistory: { create: mocks.prFixHistoryCreate },
      capacityHandoff: {
        findMany: mocks.capacityHandoffFindMany,
        deleteMany: mocks.capacityHandoffDeleteMany,
      },
      $transaction: async (fn: any) =>
        fn({
          prFixQueueItem: txPrFixQueueItem,
          prFixHistory: { create: mocks.prFixHistoryCreate },
          issue: {
            findFirst: mocks.issueFindFirst,
            findFirstLocked: mocks.issueFindFirstLocked,
          },
          // The advisory lock of the REBASE admission (#1327); its real
          // serialization is proven against PostgreSQL elsewhere.
          $executeRaw: async () => {
            mocks.prFixTxSurfaces.push("executeRaw");
            return 1;
          },
        }),
    },
    asPrFixQueueClient: (client: unknown) => client,
  };
});

vi.mock("@/lib/github", () => ({
  fetchPullRequestLabels: mocks.fetchPullRequestLabels,
  fetchPullRequestHeadSha: mocks.fetchPullRequestHeadSha,
  fetchPullRequestHeadRepo: mocks.fetchPullRequestHeadRepo,
}));

// #1922: the successor evidence reconciliation reads the PR head and the PR
// reviews through github-prs directly before every non-REBASE hand-out, so the
// ordinary (non-rebase) row in the "still serves ordinary work" case needs a
// READABLE head: an unreadable one defers the hand-out.
vi.mock("@/lib/github-prs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/github-prs")>()),
  fetchPullRequestHeadSha: vi.fn().mockResolvedValue("46c3e2764d9b3f1a2c4e5f60718293a4b5c6d7e8"),
  fetchPullRequestReviews: vi.fn().mockResolvedValue([]),
  // The successor evidence reconciliation (#1922) also reads the live
  // inline comments; an empty set is the neutral stub for route-level tests,
  // and the classification reads stay stubbed so no fixture can hit network.
  fetchPullRequestReviewComments: vi.fn().mockResolvedValue([]),
  fetchPullRequestReviewThreadStates: vi.fn().mockResolvedValue(new Map()),
  fetchPullRequestDetail: vi.fn().mockResolvedValue(null),
}));

vi.mock("@/lib/lease", () => ({ findLeasedIssueIds: mocks.findLeasedIssueIds }));

// the queue proves the destination still HOLDS the issue
// before it delivers the brief, and the proof reads the LIVE labels.
vi.mock("@/lib/claim-gate", () => ({
  getLiveIssueLabels: vi.fn(async () => ["status/in-progress", "agent/example-agent"]),
}));

// The production queue-mutation functions surface outcomes to GitHub; no-op
// them so the route can be exercised without network.
vi.mock("@/lib/pr-fix-surfacing", () => ({
  NEEDS_HUMAN_LABEL: "needs-human",
  surfacePrFixBlocked: vi.fn().mockResolvedValue({ labelApplied: false, commentPosted: false, errors: [] }),
  surfacePrFixParked: vi.fn().mockResolvedValue({ labelApplied: false, commentPosted: false, errors: [] }),
  surfacePrFixRequeued: vi.fn().mockResolvedValue({ labelRemoved: false, commentUpdated: false, errors: [] }),
  surfacePrFixUnblocked: vi.fn().mockResolvedValue({ labelRemoved: false, commentUpdated: false, errors: [] }),
  extractUrlsFromText: vi.fn(() => []),
}));

import { GET } from "./route";
import { resetAuthCaches } from "@/lib/auth";

const AGENT = "example-agent";

function request(url: string) {
  return authedRequest(`http://localhost${url}`);
}

function poll(query: string, agentName = AGENT) {
  return GET(request(`/api/agents/${agentName}/next-task${query}`), {
    params: Promise.resolve({ agentName }),
  });
}

/** A queued PR-fix row in the mechanical rebase lane. */
function rebaseRow(pr = 41, over: Record<string, unknown> = {}) {
  return {
    id: `prfix-${pr}`,
    repo: "org/repo",
    pr,
    issue: null,
    branch: "work/41",
    url: `https://github.com/org/repo/pull/${pr}`,
    title: "Rebase me",
    lane: "NORMAL",
    status: "QUEUED",
    type: "REBASE",
    attemptType: null,
    reason: "Mechanical rebase: PR dirty against base (#1327)",
    feedback: ["MECHANICALLY ONLY"],
    evidenceKeys: ["review:1"],
    author: "bot",
    // #1569: unresolved ownership never authorizes an automatic hand-out, in
    // any mode. This row has no linked issue, so its claimant is the PR
    // author — stated here so the row dispatches in every mode.
    claimant: "bot",
    claimantSource: "pr-author",
    generation: 1,
    queuedAt: new Date("2026-01-01T00:00:00Z"),
    updatedAt: new Date("2026-01-01T00:00:00Z"),
    dispatchedAt: null,
    dispatchedGeneration: null,
    attemptEvidenceWatermark: null,
    postDispatchEvidenceKeys: [],
    agentHandouts: [],
    handoutAcks: [],
    handoutReceipts: [],
    ciParkState: null,
    ...over,
  };
}

/** An ordinary PR-fix row (not the mechanical rebase lane). */
function ordinaryRow(pr = 42, over: Record<string, unknown> = {}) {
  return {
    ...rebaseRow(pr, over),
    id: `prfix-${pr}`,
    type: "CI_FAILURE",
    reason: "checks failing",
    feedback: ["fix the build"],
  };
}

/** A ready issue — ordinary implementation work. */
function readyIssue(number = 7) {
  return {
    id: `issue-${number}`,
    number,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    title: `Issue ${number}`,
    body: "body",
    url: `https://github.com/org/repo/issues/${number}`,
    labels: ["priority/p2", "status/ready"],
    currentLane: "local",
    decomposed: false,
    repository: { fullName: "org/repo" },
    linkedPrNumber: null,
    linkedPrUrl: null,
    linkedPrNeedsFollowup: false,
    linkedPrFollowupReasons: [],
    linkedPrReviewDecision: null,
    linkedPrMergeState: null,
    linkedPrHealthCheckedAt: null,
  };
}

const REBASE_ONLY = "?work_scope=rebase-only&work_scope_version=1&capabilities=rebase-executor:1";
const CAPABLE = "?capabilities=rebase-executor:1";

beforeEach(() => {
  delete process.env.DISPATCH_AUTH_MODE;
  resetAuthCaches();
  vi.clearAllMocks();
  mocks.prFixRows = [];
  mocks.prFixTxSurfaces = [];
  // The rebase worker pool is operator-declared (#1327); the tests that care
  // about the pool pin it themselves.
  process.env.DISPATCH_REBASE_AGENTS = AGENT;
  mocks.issueFindMany.mockResolvedValue([]);
  mocks.issueFindFirst.mockResolvedValue(null);
  mocks.issueFindFirstLocked.mockResolvedValue(null);
  mocks.findLeasedIssueIds.mockResolvedValue([]);
  mocks.capacityHandoffFindMany.mockResolvedValue([]);
  mocks.capacityHandoffDeleteMany.mockResolvedValue({ count: 0 });
  mocks.noPrConclusionFindMany.mockResolvedValue([]);
  mocks.noPrConclusionDeleteMany.mockResolvedValue({ count: 0 });
  mocks.escalationHandoffFindMany.mockResolvedValue([]);
  mocks.lifecycleEventFindMany.mockResolvedValue([]);
  mocks.fetchPullRequestLabels.mockResolvedValue([]);
  mocks.fetchPullRequestHeadSha.mockResolvedValue(null);
  mocks.fetchPullRequestHeadRepo.mockImplementation(async (repo: string) => repo);
  mocks.prFixCreate.mockImplementation(async ({ data }: any) => {
    const item = { id: "materialized-prfix", generation: 1, status: "QUEUED", agentHandouts: [], ...data };
    mocks.prFixRows.push(item);
    return item;
  });
  mocks.prFixHistoryCreate.mockResolvedValue({});
  mocks.prFixUpdateMany.mockImplementation(async ({ where, data }: any) => {
    const row = mocks.prFixRows.find((candidate: any) => matchRow(candidate, where));
    if (!row) return { count: 0 };
    applyData(row, data);
    return { count: 1 };
  });
});

afterEach(() => {
  delete process.env.DISPATCH_REBASE_AGENTS;
});

describe("rebase-only intake — eligible work only (#1532)", () => {
  it("hands out a queued REBASE item and acknowledges the scope", async () => {
    const row = rebaseRow();
    mocks.prFixRows.push(row);

    const response = await poll(REBASE_ONLY);
    expect(response.status).toBe(200);
    const body = await response.json();

    expect(body.type).toBe("followup-pr");
    expect(body.shouldRun).toBe(true);
    expect(body.prFixItem.fixType).toBe("REBASE");
    expect(body.prFixItem.id).toBe(row.id);
    expect(body.intake).toEqual({
      version: 1,
      scope: "rebase-only",
      scopeEnforced: true,
      capabilities: [{ name: "rebase-executor", requested: 1, granted: true }],
    });
  });

  it("never serves an ordinary PR-fix item, and leaves it untouched", async () => {
    const ordinary = ordinaryRow();
    mocks.prFixRows.push(ordinary);

    const body = await (await poll(REBASE_ONLY)).json();

    expect(body.type).toBe("idle");
    expect(body.shouldRun).toBe(false);
    expect(body.prFixItem).toBeUndefined();
    // The ordinary item is untouched: no hand-out, no dispatch stamp.
    expect(ordinary.agentHandouts).toEqual([]);
    expect(ordinary.dispatchedGeneration).toBeNull();
  });

  it("never serves implementation work", async () => {
    mocks.issueFindMany.mockResolvedValue([readyIssue()]);
    mocks.prFixRows.push(rebaseRow());

    const body = await (await poll(REBASE_ONLY)).json();

    // The REBASE item is handed out; the ready issue is never offered.
    expect(body.type).toBe("followup-pr");
    expect(body.issue).toBeUndefined();
  });

  it("idles on a ready issue alone and never reads the issue queue", async () => {
    mocks.issueFindMany.mockResolvedValue([readyIssue()]);

    const body = await (await poll(REBASE_ONLY)).json();

    expect(body.type).toBe("idle");
    expect(body.shouldRun).toBe(false);
    expect(body.issue).toBeUndefined();
    // The rebase-only fetch reads NO issue queue at all.
    expect(mocks.issueFindMany).not.toHaveBeenCalled();
  });

  it("never materializes linked-PR work", async () => {
    mocks.issueFindMany.mockResolvedValue([
      {
        ...readyIssue(11),
        linkedPrNumber: 55,
        linkedPrUrl: "https://github.com/org/repo/pull/55",
        linkedPrNeedsFollowup: true,
        linkedPrFollowupReasons: ["merge_conflict"],
        linkedPrMergeState: "dirty",
      },
    ]);

    const body = await (await poll(REBASE_ONLY)).json();

    expect(body.type).toBe("idle");
    // No queue row was created, and no GitHub state was read.
    expect(mocks.prFixCreate).not.toHaveBeenCalled();
    expect(mocks.prFixHistoryCreate).not.toHaveBeenCalled();
    expect(mocks.fetchPullRequestLabels).not.toHaveBeenCalled();
    expect(mocks.fetchPullRequestHeadSha).not.toHaveBeenCalled();
  });
});

describe("rebase-only intake — the escalation brief still reaches the destination", () => {
  /** An applied, unconsumed hand-off addressed to the polling identity. */
  function handoffRow(over: Record<string, unknown> = {}) {
    return {
      issueId: "issue-7",
      repoFullName: "org/repo",
      issueNumber: 7,
      identity: AGENT,
      lane: "frontier",
      target: "design-review-lane",
      decisionNeeded: "Which schema owns the retry budget?",
      alternativesConsidered: ["Retry per call"],
      evidence: null,
      workCompleted: null,
      // the brief is deliverable once the destination's label
      // landed on the forge, so the fixture records that.
      state: "applied",
      consumedAt: null,
      appliedAt: new Date("2026-12-01T00:00:00.000Z"),
      ...over,
    };
  }

  it("delivers the brief on a rebase-only idle poll", async () => {
    // The rebase-only intake serves no issue work, but it is still the
    // destination identity's poll: a destination that polls only in this
    // supported mode must still receive its decision — not even an idle
    // poll may hide it, or the escalation strands with no way to deliver it.
    mocks.escalationHandoffFindMany.mockResolvedValue([handoffRow()]);

    const body = await (await poll(REBASE_ONLY)).json();

    expect(body.type).toBe("idle");
    expect(body.escalation).toMatchObject({
      target: "design-review-lane",
      decisionNeeded: "Which schema owns the retry budget?",
      alternativesConsidered: ["Retry per call"],
      lane: "frontier",
      identity: AGENT,
      repo: "org/repo",
      issueNumber: 7,
    });
    expect(body.pendingEscalations).toHaveLength(1);
  });

  it("does not broadcast a pending brief on an unrelated rebase hand-out", async () => {
    mocks.prFixRows.push(rebaseRow());
    mocks.escalationHandoffFindMany.mockResolvedValue([handoffRow()]);

    const body = await (await poll(REBASE_ONLY)).json();

    expect(body.type).toBe("followup-pr");
    expect(body.escalation).toBeUndefined();
    expect(body.pendingEscalations).toBeUndefined();
  });

  it("carries the brief on a linked rebase hand-out", async () => {
    mocks.prFixRows.push(rebaseRow(41, { issue: 7 }));
    mocks.escalationHandoffFindMany.mockResolvedValue([handoffRow()]);

    const body = await (await poll(REBASE_ONLY)).json();

    expect(body.type).toBe("followup-pr");
    expect(body.issue.number).toBe(7);
    expect(body.escalation).toMatchObject({
      target: "design-review-lane",
      identity: AGENT,
      issueNumber: 7,
    });
  });

  it("never delivers another identity's brief", async () => {
    mocks.escalationHandoffFindMany.mockResolvedValue([handoffRow({ identity: "someone-else" })]);

    const body = await (await poll(REBASE_ONLY)).json();

    expect(body.escalation).toBeUndefined();
    expect(body.pendingEscalations).toBeUndefined();
  });

  it("withholds a rebase hand-out when the brief cannot be loaded", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.prFixRows.push(rebaseRow());
    mocks.escalationHandoffFindMany.mockRejectedValue(new Error("connection reset"));

    const body = await (await poll(REBASE_ONLY)).json();

    expect(body.type).toBe("idle");
    expect(body.prFixItem).toBeUndefined();
    expect(mocks.prFixRows[0].agentHandouts).toEqual([]);
    expect(body.escalationDeferral).toEqual({
      scope: "all",
      issues: [],
      note: expect.stringContaining("escalation brief could not be loaded"),
    });
    warnSpy.mockRestore();
  });

  it("defers a linked rebase item for a pending hand-off without leaking its brief", async () => {
    mocks.prFixRows.push(rebaseRow(41, { issue: 7 }));
    mocks.escalationHandoffFindMany.mockResolvedValue([
      handoffRow({ state: "pending", identity: "someone-else" }),
    ]);

    const body = await (await poll(REBASE_ONLY)).json();

    expect(body.type).toBe("idle");
    expect(body.escalation).toBeUndefined();
    expect(body.pendingEscalations).toBeUndefined();
    expect(mocks.prFixRows[0].agentHandouts).toEqual([]);
  });
});

describe("rebase-only intake — the rebase-executor capability is required (#1532)", () => {
  it("defers a REBASE item for an allowlisted agent that did not declare the capability", async () => {
    // The "new Dispatch + old Courier" case: the agent name is allowlisted,
    // but the client never declared the rebase-executor contract, so the
    // mechanical lane must not be handed to it.
    const row = rebaseRow();
    mocks.prFixRows.push(row);
    const info = vi.spyOn(console, "info").mockImplementation(() => {});

    const body = await (await poll("")).json();

    expect(body.shouldRun).toBe(false);
    expect(body.prFixItem).toBeUndefined();
    expect(row.agentHandouts).toEqual([]);
    expect(row.dispatchedGeneration).toBeNull();
    expect(row.dispatchedAt).toBeNull();
    expect(info.mock.calls.flat().join(" ")).toContain("rebase-executor:1");
    info.mockRestore();
  });

  it("tells the operator why the rebase lane did not dispatch", async () => {
    // A deployment whose client never learned the contract must see the
    // reason in the poll response, not only in the server log.
    const row = rebaseRow();
    mocks.prFixRows.push(row);

    const body = await (await poll("")).json();

    expect(body.type).toBe("idle");
    expect(body.reason).toContain("1 rebase candidate deferred");
    expect(body.reason).toContain("rebase-executor:1");
  });

  it("hands the same item to a later capable poll", async () => {
    const row = rebaseRow();
    mocks.prFixRows.push(row);
    const info = vi.spyOn(console, "info").mockImplementation(() => {});

    await (await poll("")).json();
    const capable = await (await poll(CAPABLE)).json();

    expect(capable.type).toBe("followup-pr");
    expect(capable.prFixItem.fixType).toBe("REBASE");
    expect(row.agentHandouts).toEqual([`${AGENT}@1`]);
    info.mockRestore();
  });

  it("does not grant an unknown capability version, and still serves ordinary work", async () => {
    const rebase = rebaseRow();
    const ordinary = ordinaryRow();
    mocks.prFixRows.push(rebase, ordinary);

    const body = await (await poll("?capabilities=rebase-executor:2")).json();

    expect(body.type).toBe("followup-pr");
    expect(body.pullRequest.number).toBe(ordinary.pr);
    expect(rebase.agentHandouts).toEqual([]);
    expect(body.intake.capabilities).toEqual([
      { name: "rebase-executor", requested: 2, granted: false, reason: "unsupported-version" },
    ]);
  });

  it("rejects an unsupported scope version and a malformed capability", async () => {
    const badVersion = await poll("?work_scope=rebase-only&work_scope_version=2&capabilities=rebase-executor:1");
    expect(badVersion.status).toBe(400);
    expect((await badVersion.json()).error).toContain("Unsupported work_scope_version");

    const malformed = await poll("?capabilities=rebase-executor");
    expect(malformed.status).toBe(400);
    expect((await malformed.json()).error).toContain("Malformed capabilities entry");

    const noCapability = await poll("?work_scope=rebase-only&work_scope_version=1");
    expect(noCapability.status).toBe(400);
    expect((await noCapability.json()).error).toContain("rebase-executor:1 capability declaration");

    // A rejected declaration never reaches the queue: no read, and no write.
    expect(mocks.prFixFindMany).not.toHaveBeenCalled();
    expect(mocks.issueFindMany).not.toHaveBeenCalled();
    expect(mocks.prFixUpdateMany).not.toHaveBeenCalled();
    expect(mocks.prFixCreate).not.toHaveBeenCalled();
    expect(mocks.prFixHistoryCreate).not.toHaveBeenCalled();
  });

  it("leaves an ordinary poll untouched: no acknowledgment, today's behavior", async () => {
    mocks.issueFindMany.mockResolvedValue([readyIssue()]);

    const body = await (await poll("")).json();

    expect(body.type).toBe("implement");
    expect(body.issue.number).toBe(7);
    expect(body.intake).toBeUndefined();
    expect("intake" in body).toBe(false);
  });
});

describe("rebase-only intake — hand-out races (#1532)", () => {
  it("does not land a hand-out when the lane flips between the read and the write", async () => {
    const row = rebaseRow();
    mocks.prFixRows.push(row);
    // A concurrent re-observation flips the row's lane after the queue read
    // (the dispatch stamp lands) and before the hand-out append: the
    // issuance pin must refuse the append.
    mocks.prFixUpdateMany.mockImplementation(async ({ where, data }: any) => {
      const target = mocks.prFixRows.find((candidate: any) => matchRow(candidate, where));
      if (!target) return { count: 0 };
      if (data?.dispatchedGeneration !== undefined) target.type = "CI_FAILURE";
      applyData(target, data);
      return { count: 1 };
    });

    const body = await (await poll(REBASE_ONLY)).json();

    expect(body.type).toBe("idle");
    expect(body.prFixItem).toBeUndefined();
    expect(row.agentHandouts).toEqual([]);
  });

  it("does not hand the same item out twice to the same agent", async () => {
    const row = rebaseRow();
    mocks.prFixRows.push(row);

    const first = await (await poll(REBASE_ONLY)).json();
    expect(first.type).toBe("followup-pr");
    expect(row.agentHandouts).toEqual([`${AGENT}@1`]);
    expect(row.handoutReceipts).toHaveLength(1);

    const second = await (await poll(REBASE_ONLY)).json();
    expect(second.shouldRun).toBe(false);
    expect(second.prFixItem).toBeUndefined();
    // The second poll minted no new hand-out.
    expect(row.agentHandouts).toEqual([`${AGENT}@1`]);
    expect(row.handoutReceipts).toHaveLength(1);
  });

  it("gives the second concurrent poll the first hand-out and hands out nothing twice", async () => {
    // The advisory lock that serializes the lane is proven against a real
    // PostgreSQL elsewhere. What this harness proves is the state read inside
    // the admission: the second poll observes the first hand-out and defers.
    const row = rebaseRow();
    mocks.prFixRows.push(row);

    const bodies = await Promise.all([poll(REBASE_ONLY), poll(REBASE_ONLY)].map((p) => p.then((r) => r.json())));

    expect(bodies.filter((body) => body.type === "followup-pr")).toHaveLength(1);
    expect(bodies.filter((body) => body.type === "idle")).toHaveLength(1);
    expect(row.agentHandouts).toEqual([`${AGENT}@1`]);
    // The hand-out ran inside the REBASE admission transaction.
    expect(mocks.prFixTxSurfaces).toContain("executeRaw");
    expect(mocks.prFixTxSurfaces).toContain("updateMany");
  });

  it("reports the deferred rebase candidates in the idle reason", async () => {
    // A candidate this agent already holds is not handed out again. The poll
    // must say that it deferred a candidate, not that the lane has no work.
    const row = rebaseRow();
    mocks.prFixRows.push(row);

    const first = await (await poll(REBASE_ONLY)).json();
    expect(first.type).toBe("followup-pr");

    const second = await (await poll(REBASE_ONLY)).json();
    expect(second.type).toBe("idle");
    expect(second.reason).toContain("1 rebase candidate deferred");
  });

  it("refuses a rebase-only poll from an agent outside the rebase worker pool", async () => {
    process.env.DISPATCH_REBASE_AGENTS = "some-other-agent";
    const row = rebaseRow();
    mocks.prFixRows.push(row);

    const body = await (await poll(REBASE_ONLY)).json();

    expect(body.type).toBe("idle");
    expect(body.shouldRun).toBe(false);
    expect(body.reason).toContain("rebase worker pool");
    expect(row.agentHandouts).toEqual([]);
  });
});

// ─── #1674: the model-assisted rebase capability ─────────────────────────────

// Old Courier's EXACT declaration bytes (courier internal/source/dispatch
// client.go): the rebase-executor capability, then the ownership-evidence
// capability, with the rebase-only scope on the dedicated worker's polls.
const OLD_COURIER_REBASE_ONLY =
  "?work_scope=rebase-only&work_scope_version=1&capabilities=rebase-executor:1,pr-ownership-evidence:1";
// New Courier's declaration adds the model-assisted executor (#1674).
const NEW_COURIER_REBASE_ONLY =
  "?work_scope=rebase-only&work_scope_version=1&capabilities=rebase-executor:1,pr-ownership-evidence:1,rebase-model-executor:1";
const MODEL_DECLARATION = "?capabilities=rebase-model-executor:1";

/** A REBASE row carrying a bounded semantic-conflict context (model-required). */
function modelRequiredRebaseRow(pr = 77) {
  // A real REBASE row knows the head it conflicted at, and #1676 scopes the
  // persisted context to that head, so the fixture carries both together —
  // derived with the producer's own helper so it cannot drift.
  const row = { ...rebaseRow(pr), headSha: "b".repeat(40) };
  return {
    ...row,
    rebaseEpisodeId: rebaseEpisodeIdentity(row.repo, row.pr, row.branch, row.headSha),
    semanticConflict: {
      base: "main",
      files: ["src/enrich_flux.go"],
      reason: "two-sided code edit outside the mechanical rules",
    },
  };
}

describe("model-assisted rebase negotiation (#1674)", () => {
  it("NEW DISPATCH / OLD COURIER: the old client's exact declaration hands out deterministic REBASE work, byte-compatible", async () => {
    const row = rebaseRow();
    mocks.prFixRows.push(row);

    const response = await poll(OLD_COURIER_REBASE_ONLY);
    expect(response.status).toBe(200);
    const body = await response.json();

    expect(body.type).toBe("followup-pr");
    expect(body.prFixItem.fixType).toBe("REBASE");
    // The mechanical instruction wall rides the hand-out unchanged: the old
    // client's contract is exactly what it was before #1674 — the row's
    // persisted feedback (the mechanical wall, stubbed here as the harness
    // row carries it) is the shipped reasons, NOT the model wall.
    expect(body.reasons).toEqual([
      "Mechanical rebase: PR dirty against base (#1327)",
      "MECHANICALLY ONLY",
    ]);
    expect(JSON.stringify(body.reasons)).not.toContain("CONFIGURED MODEL COORDINATOR");
    // NO model transport: the field did not exist in the old contract and the
    // old client must never receive it.
    expect("rebaseModel" in body).toBe(false);
    // The acknowledgment carries exactly the two verdicts the old client
    // declared — nothing more.
    expect(body.intake.capabilities).toEqual([
      { name: "rebase-executor", requested: 1, granted: true },
      { name: "pr-ownership-evidence", requested: 1, granted: true },
    ]);
    expect(row.agentHandouts).toEqual([`${AGENT}@1`]);
  });

  it("NEW DISPATCH / OLD COURIER: a model-required item is never handed to the deterministic-only client", async () => {
    const row = modelRequiredRebaseRow();
    mocks.prFixRows.push(row);

    const body = await (await poll(OLD_COURIER_REBASE_ONLY)).json();

    // Fail closed with a clear disposition: deferred, not handed out, not
    // silently executed by a deterministic consumer.
    expect(body.type).toBe("idle");
    expect(body.prFixItem).toBeUndefined();
    expect(row.agentHandouts).toEqual([]);
    expect(row.dispatchedGeneration).toBeNull();
    expect(body.reason).toContain("model-required rebase candidate");
    expect(body.reason).toContain("rebase-model-executor:1");
    expect(body.reason).toContain("DISPATCH_REBASE_MODEL_AGENTS");
  });

  it("NEW COURIER / OLD DISPATCH: this server grants the exact model capability, and an unknown one would fail closed", async () => {
    // The new client's declaration is granted on this server…
    const grantedPoll = await poll(NEW_COURIER_REBASE_ONLY);
    expect(grantedPoll.status).toBe(200);
    const granted = await grantedPoll.json();
    expect(granted.intake.capabilities).toContainEqual({
      name: "rebase-model-executor",
      requested: 1,
      granted: true,
    });
    // …and the OLD-Dispatch verdict for the same declaration is pinned by the
    // negotiation-layer contract test (unknown-capability, poll not failed).
    // Here the route-level fail-closed half: a NEWER model version is
    // unsupported and grants nothing.
    const badVersion = await poll("?work_scope=rebase-only&work_scope_version=1&capabilities=rebase-executor:1,rebase-model-executor:2");
    expect(badVersion.status).toBe(200);
    const body = await badVersion.json();
    expect(body.intake.capabilities).toEqual([
      { name: "rebase-executor", requested: 1, granted: true },
      { name: "rebase-model-executor", requested: 2, granted: false, reason: "unsupported-version" },
    ]);
  });

  it("model-required item defers when the capability is granted but the agent is outside the model worker pool", async () => {
    process.env.DISPATCH_REBASE_MODEL_AGENTS = "the-27b-worker";
    const row = modelRequiredRebaseRow();
    mocks.prFixRows.push(row);
    const info = vi.spyOn(console, "info").mockImplementation(() => {});

    const body = await (await poll(NEW_COURIER_REBASE_ONLY)).json();

    expect(body.type).toBe("idle");
    expect(row.agentHandouts).toEqual([]);
    expect(body.reason).toContain("not authorized for model-assisted rebase");
    expect(info.mock.calls.flat().join(" ")).toContain("model worker pool DISPATCH_REBASE_MODEL_AGENTS");
    info.mockRestore();
  });

  it("model-required item defers when the model worker pool is unset (fail closed)", async () => {
    delete process.env.DISPATCH_REBASE_MODEL_AGENTS;
    const row = modelRequiredRebaseRow();
    mocks.prFixRows.push(row);

    const body = await (await poll(NEW_COURIER_REBASE_ONLY)).json();

    expect(body.type).toBe("idle");
    expect(row.agentHandouts).toEqual([]);
    expect(body.reason).toContain("model-required rebase candidate");
    // With no pool declared, NO poll can ever be granted this episode's model
    // phase, so the reason names the operator decision rather than implying the
    // ordinary fix-pr fallback arrives on its own (#1676 review).
    expect(body.reason).toContain("OPERATOR hold");
    expect(body.reason).toContain("never runs by itself");
  });

  it("the model hand-out carries the model wall ALONE: the row's persisted mechanical wall stays off it (#1676)", async () => {
    process.env.DISPATCH_REBASE_MODEL_AGENTS = AGENT;
    const row = modelRequiredRebaseRow(79);
    // The row's persisted feedback is the mechanical-only wall (#1327), the
    // contract its deterministic attempt received. Shipped alongside the model
    // wall it would forbid the very resolution this hand-out authorizes.
    expect(row.feedback).toEqual(["MECHANICALLY ONLY"]);
    mocks.prFixRows.push(row);

    const body = await (await poll(NEW_COURIER_REBASE_ONLY)).json();

    expect(body.type).toBe("followup-pr");
    const reasons = body.reasons.join("\n");
    expect(reasons).toContain("CONFIGURED MODEL COORDINATOR");
    expect(reasons).not.toContain("MECHANICALLY ONLY");
    // The model-required offer transports the context it was created with.
    expect(body.rebaseModel.semanticConflict).toEqual({
      base: "main",
      files: ["src/enrich_flux.go"],
      reason: "two-sided code edit outside the mechanical rules",
    });
  });

  it("asserts a REAL model call is possible for a semantic case: the authorized poll receives the model wall and the transport block", async () => {
    process.env.DISPATCH_REBASE_MODEL_AGENTS = AGENT;
    const row = modelRequiredRebaseRow();
    mocks.prFixRows.push(row);

    const body = await (await poll(NEW_COURIER_REBASE_ONLY)).json();

    // The hand-out happens (the deterministic refusal is not what made this
    // possible — the negotiation did).
    expect(body.type).toBe("followup-pr");
    expect(body.prFixItem.fixType).toBe("REBASE");
    expect(row.agentHandouts).toEqual([`${AGENT}@1`]);
    // The versioned transport block carries the exact granted capability and
    // the item's bounded semantic-conflict context.
    expect(body.rebaseModel).toEqual({
      capability: "rebase-model-executor",
      version: 1,
      semanticConflict: {
        base: "main",
        files: ["src/enrich_flux.go"],
        reason: "two-sided code edit outside the mechanical rules",
      },
    });
    // The instruction wall is the MODEL contract: it authorizes the one
    // configured coordinator and does NOT carry the mechanical refusal that
    // would forbid resolving a semantic conflict.
    const reasons = body.reasons.join("\n");
    expect(reasons).toContain("CONFIGURED MODEL COORDINATOR");
    expect(reasons).toContain("no delegation");
    expect(reasons).not.toContain("do NOT resolve it yourself");
  });

  it("a model-capable poll on a fresh, marker-free row stays MECHANICAL: no transport block, no model wall (#1676)", async () => {
    process.env.DISPATCH_REBASE_MODEL_AGENTS = AGENT;
    const mechanical = rebaseRow(88);
    mocks.prFixRows.push(mechanical);

    const body = await (await poll(NEW_COURIER_REBASE_ONLY)).json();

    expect(body.type).toBe("followup-pr");
    // The episode has no persisted model-required marker, so its FIRST attempt
    // is mechanical-only even for a pool member: shipping the wall here would
    // let this attempt spend the episode's single model authorization while the
    // settlement router still reads the episode as mechanical and offers a
    // second authorized model attempt (#1676).
    expect("rebaseModel" in body).toBe(false);
    const reasons = body.reasons.join("\n");
    expect(reasons).toContain("MECHANICALLY ONLY");
    expect(reasons).not.toContain("CONFIGURED MODEL COORDINATOR");
    expect(mechanical.agentHandouts).toEqual([`${AGENT}@1`]);
  });

  it("a poll that declared the model capability without the executor contract still receives no REBASE work", async () => {
    const row = rebaseRow();
    mocks.prFixRows.push(row);

    const body = await (await poll(MODEL_DECLARATION)).json();

    // Capability-only poll: ordinary queue, no scope. The REBASE item needs
    // the rebase-executor declaration, which the poll did not make.
    expect(body.type).toBe("idle");
    expect(body.prFixItem).toBeUndefined();
    expect(row.agentHandouts).toEqual([]);
    expect(body.intake.capabilities).toEqual([
      { name: "rebase-model-executor", requested: 1, granted: true },
    ]);
  });

  it("an ordinary poll that is not authorized for model work sees the model-required hold in its idle reason", async () => {
    const row = modelRequiredRebaseRow();
    mocks.prFixRows.push(row);

    const body = await (await poll(OLD_COURIER_REBASE_ONLY)).json();

    expect(body.type).toBe("idle");
    expect(body.reason).toContain("1 model-required rebase candidate deferred");
  });
});

/**
 * #1674 review blocker: the model-capable REBASE path must clear the
 * AUTHORITATIVE parent classification. The mechanical REBASE lane is the
 * declared exception to #1503 lane-exclusivity (its exclusivity is the
 * DISPATCH_REBASE_AGENTS pool, not the lane column), but that exception
 * authorizes DETERMINISTIC work only — a frontier-owned parent (ESCALATED) or
 * an unverifiable one (UNKNOWN, fail closed) must never cross into the local
 * model-assist path merely because the poll's agent sits in the rebase and
 * model pools.
 */
describe("model-assisted rebase — the parent-classification boundary (#1674 review)", () => {
  beforeEach(() => {
    // A parent can only classify as frontier where the operator declared an
    // escalation lane (#1503); without one every parent reads definitively
    // local. Pin one so the classification read actually decides.
    setLaneConfig({
      lanes: [
        { id: "local", title: "Local", claimable: true, role: "default" },
        { id: "frontier", title: "Frontier", claimable: true, role: "escalation" },
      ],
    });
    // This poll is FULLY model-authorized (capability granted, agent in the
    // model pool): every deferral below is caused by the parent
    // classification alone, and every mechanical hand-out loses exactly the
    // model path and nothing else.
    process.env.DISPATCH_REBASE_MODEL_AGENTS = AGENT;
  });

  afterEach(() => {
    resetLaneConfig();
    delete process.env.DISPATCH_REBASE_MODEL_AGENTS;
  });

  it("frontier-owned parent + model-required item: the authorized model worker is refused the hand-out (fail closed)", async () => {
    const row = { ...modelRequiredRebaseRow(), issue: 7 };
    mocks.prFixRows.push(row);
    mocks.issueFindFirst.mockResolvedValue({ currentLane: "frontier" });
    mocks.issueFindFirstLocked.mockResolvedValue({ currentLane: "frontier" });
    const info = vi.spyOn(console, "info").mockImplementation(() => {});

    const body = await (await poll(NEW_COURIER_REBASE_ONLY)).json();

    expect(body.type).toBe("idle");
    expect(body.prFixItem).toBeUndefined();
    expect(row.agentHandouts).toEqual([]);
    expect(row.dispatchedGeneration).toBeNull();
    expect(body.reason).toContain("model-required rebase candidate");
    // The deferral trace names the parent classification, not the pool — an
    // operator must not be sent to check DISPATCH_REBASE_MODEL_AGENTS.
    expect(info.mock.calls.flat().join(" ")).toContain("frontier-owned (ESCALATED)");
    expect(info.mock.calls.flat().join(" ")).toContain("frontier bypass");
    info.mockRestore();
  });

  it("frontier-owned parent + initially-mechanical row: the deterministic exception stays supported, on the MECHANICAL wall only", async () => {
    const row = rebaseRow(88, { issue: 7 });
    mocks.prFixRows.push(row);
    mocks.issueFindFirstLocked.mockResolvedValue({ currentLane: "frontier" });

    const body = await (await poll(NEW_COURIER_REBASE_ONLY)).json();

    // The hand-out happens — the mechanical REBASE exception is intentional
    // on frontier work — but the MODEL-ASSIST wall and the transport block
    // must not cross the boundary: the shipped contract is the persisted
    // mechanical wall, byte-identical to the pre-#1674 shape.
    expect(body.type).toBe("followup-pr");
    expect(body.prFixItem.fixType).toBe("REBASE");
    expect(row.agentHandouts).toEqual([`${AGENT}@1`]);
    expect(body.reasons).toEqual([
      "Mechanical rebase: PR dirty against base (#1327)",
      "MECHANICALLY ONLY",
    ]);
    expect(JSON.stringify(body.reasons)).not.toContain("CONFIGURED MODEL COORDINATOR");
    expect("rebaseModel" in body).toBe(false);
  });

  it("UNKNOWN parent classification + model-required item defers (fail closed)", async () => {
    const row = { ...modelRequiredRebaseRow(), issue: 7 };
    mocks.prFixRows.push(row);
    mocks.issueFindFirst.mockRejectedValue(new Error("classification read failed"));
    mocks.issueFindFirstLocked.mockRejectedValue(new Error("classification read failed"));
    const info = vi.spyOn(console, "info").mockImplementation(() => {});

    const body = await (await poll(NEW_COURIER_REBASE_ONLY)).json();

    // An unverifiable classification authorizes nothing on the model path.
    expect(body.type).toBe("idle");
    expect(body.prFixItem).toBeUndefined();
    expect(row.agentHandouts).toEqual([]);
    expect(info.mock.calls.flat().join(" ")).toContain("unverifiable classification (UNKNOWN, fail closed)");
    info.mockRestore();
  });

  it("UNKNOWN parent + initially-mechanical row still dispatches mechanically (fail closed toward the model path only)", async () => {
    const row = rebaseRow(89, { issue: 7 });
    mocks.prFixRows.push(row);
    mocks.issueFindFirstLocked.mockRejectedValue(new Error("classification read failed"));

    const body = await (await poll(NEW_COURIER_REBASE_ONLY)).json();

    expect(body.type).toBe("followup-pr");
    expect(row.agentHandouts).toEqual([`${AGENT}@1`]);
    expect("rebaseModel" in body).toBe(false);
    expect(JSON.stringify(body.reasons)).not.toContain("CONFIGURED MODEL COORDINATOR");
  });

  it("the post-phase flip names an operator hold: no fallback claim, no model failure, no ownership move (#1676 review)", async () => {
    // The row already carries the model-required marker (the episode was
    // accepted for model repair while its parent verified NOT_ESCALATED), and
    // the parent has since become frontier-classified. No poll can be granted
    // that model phase now, and no new report will arrive to route the episode
    // onward — so the reason must say who ends the hold instead of implying the
    // ordinary fix-pr fallback runs by itself.
    const row = { ...modelRequiredRebaseRow(91), issue: 7 };
    mocks.prFixRows.push(row);
    mocks.issueFindFirst.mockResolvedValue({ currentLane: "frontier" });
    mocks.issueFindFirstLocked.mockResolvedValue({ currentLane: "frontier" });

    const body = await (await poll(NEW_COURIER_REBASE_ONLY)).json();

    expect(body.type).toBe("idle");
    expect(body.reason).toContain("OPERATOR hold");
    expect(body.reason).toContain("never runs by itself");
    expect(body.reason).toContain("POST /api/pr-fix-queue/mark");
    // Honest evidence: nothing claims a model ran or failed on this episode.
    expect(JSON.stringify(body)).not.toContain("model attempt failed");
    expect(JSON.stringify(body)).not.toContain("model refused");
    // Zero mutation: the row keeps its claimant, its lane, and no hand-out.
    expect(row.agentHandouts).toEqual([]);
    expect(row.handoutReceipts).toEqual([]);
    expect(row.dispatchedGeneration).toBeNull();
    expect(row.claimant).toBe("bot");
    expect(row.claimantSource).toBe("pr-author");
    expect(row.lane).toBe("NORMAL");
    expect(row.semanticConflict).toMatchObject({ base: "main" });
  });

  it("a NOT_ESCALATED parent keeps the model path available to the authorized poll", async () => {
    const row = { ...modelRequiredRebaseRow(), issue: 7 };
    mocks.prFixRows.push(row);
    mocks.issueFindFirst.mockResolvedValue({ currentLane: "local" });
    mocks.issueFindFirstLocked.mockResolvedValue({ currentLane: "local" });

    const body = await (await poll(NEW_COURIER_REBASE_ONLY)).json();

    // The gate must not over-block: with an escalation lane CONFIGURED but
    // the parent verifiably local, the model wall + transport still ship.
    expect(body.type).toBe("followup-pr");
    expect(row.agentHandouts).toEqual([`${AGENT}@1`]);
    expect(body.rebaseModel).toEqual({
      capability: "rebase-model-executor",
      version: 1,
      semanticConflict: {
        base: "main",
        files: ["src/enrich_flux.go"],
        reason: "two-sided code edit outside the mechanical rules",
      },
    });
    expect(body.reasons.join("\n")).toContain("CONFIGURED MODEL COORDINATOR");
  });

  it("a parent flip between the pre-admission read and the locked issuance read defers a model-required row", async () => {
    const row = { ...modelRequiredRebaseRow(), issue: 7 };
    mocks.prFixRows.push(row);
    // The fail-fast read sees the local parent; the parent flips to frontier
    // before the admission transaction's locking read, which is the
    // authoritative decision. The hand-out must not cross into the model path.
    mocks.issueFindFirst.mockResolvedValue({ currentLane: "local" });
    mocks.issueFindFirstLocked.mockResolvedValue({ currentLane: "frontier" });
    const info = vi.spyOn(console, "info").mockImplementation(() => {});

    const body = await (await poll(NEW_COURIER_REBASE_ONLY)).json();

    expect(body.type).toBe("idle");
    expect(body.prFixItem).toBeUndefined();
    expect(row.agentHandouts).toEqual([]);
    expect(row.dispatchedGeneration).toBeNull();
    expect(body.reason).toContain("model-required rebase candidate");
    expect(info.mock.calls.flat().join(" ")).toContain("locked parent classification at issuance");
    // The post-phase flip is named for what it is: no poll can be granted this
    // episode's model phase now, so the reason points at the operator instead of
    // implying the ordinary fix-pr fallback arrives on its own.
    expect(body.reason).toContain("OPERATOR hold");
    expect(mocks.issueFindFirstLocked).toHaveBeenCalled();
    info.mockRestore();
  });

  it("an UNKNOWN locked classification stays an ordinary deferral, not an operator hold", async () => {
    const row = { ...modelRequiredRebaseRow(92), issue: 7 };
    mocks.prFixRows.push(row);
    mocks.issueFindFirst.mockResolvedValue({ currentLane: "local" });
    // A failed locked read may heal; naming it an operator decision would send
    // someone to mark a row the next poll would hand out.
    mocks.issueFindFirstLocked.mockRejectedValue(new Error("lock lookup failed"));

    const body = await (await poll(NEW_COURIER_REBASE_ONLY)).json();

    expect(body.type).toBe("idle");
    expect(row.agentHandouts).toEqual([]);
    expect(body.reason).toContain("model-required rebase candidate");
    expect(body.reason).not.toContain("OPERATOR hold");
  });

  it("a pruned parent row is an operator hold, not a healable UNKNOWN (#1676 review)", async () => {
    const row = { ...modelRequiredRebaseRow(95), issue: 7 };
    mocks.prFixRows.push(row);
    // The plain read succeeds and proves there is nothing to read; the locked
    // read answers UNKNOWN for the structural reason (FOR SHARE locks nothing
    // on a missing row). Every poll re-derives that same answer until a sync
    // recreates the row or an operator decides, so the episode needs the
    // operator's name, not another poll.
    mocks.issueFindFirst.mockResolvedValue(null);
    mocks.issueFindFirstLocked.mockResolvedValue(null);
    const info = vi.spyOn(console, "info").mockImplementation(() => {});

    const body = await (await poll(NEW_COURIER_REBASE_ONLY)).json();

    expect(body.type).toBe("idle");
    expect(row.agentHandouts).toEqual([]);
    expect(row.dispatchedGeneration).toBeNull();
    expect(row.semanticConflict).toMatchObject({ base: "main" });
    expect(body.reason).toContain("OPERATOR hold");
    expect(body.reason).toContain("linked Issue row is absent");
    expect(info.mock.calls.flat().join(" ")).toContain("linked Issue row is absent");
    info.mockRestore();
  });

  it("a parent row that is back keeps the locked UNKNOWN an ordinary deferral (#1676 review)", async () => {
    const row = { ...modelRequiredRebaseRow(96), issue: 7 };
    mocks.prFixRows.push(row);
    // A sync recreated the row between the locked read and the absence probe:
    // the next poll can verify a live parent, so naming an operator decision
    // now would send someone to mark a row the next poll would hand out.
    mocks.issueFindFirst.mockResolvedValue({ currentLane: "local" });
    mocks.issueFindFirstLocked.mockResolvedValue(null);

    const body = await (await poll(NEW_COURIER_REBASE_ONLY)).json();

    expect(body.type).toBe("idle");
    expect(row.agentHandouts).toEqual([]);
    expect(body.reason).toContain("model-required rebase candidate");
    expect(body.reason).not.toContain("OPERATOR hold");
  });

  it("a model pool that shares no worker with the mechanical pool is an operator hold (#1676)", async () => {
    // The mechanical pool gates every REBASE hand-out, so a model worker outside
    // it can never be dispatched: the hold is the operator's pool pair, not a
    // missing poller.
    process.env.DISPATCH_REBASE_MODEL_AGENTS = "not-a-rebase-worker";
    const row = modelRequiredRebaseRow(93);
    mocks.prFixRows.push(row);

    const body = await (await poll(NEW_COURIER_REBASE_ONLY)).json();

    expect(body.type).toBe("idle");
    expect(row.agentHandouts).toEqual([]);
    expect(body.reason).toContain("OPERATOR hold");
    expect(body.reason).toContain("DISPATCH_REBASE_AGENTS");
  });

  it("a reachable model pool plus an unauthorized poll stays a plain deferral", async () => {
    // The pool names THIS agent, so another (model-declaring) poll can take the
    // episode: nothing here is stuck and the reason must not say otherwise.
    process.env.DISPATCH_REBASE_MODEL_AGENTS = AGENT;
    const row = modelRequiredRebaseRow(94);
    mocks.prFixRows.push(row);

    const body = await (await poll(OLD_COURIER_REBASE_ONLY)).json();

    expect(body.type).toBe("idle");
    expect(row.agentHandouts).toEqual([]);
    expect(body.reason).toContain("model-required rebase candidate");
    expect(body.reason).not.toContain("OPERATOR hold");
  });

  it("a frontier parent is the OPERATOR hold even for a poll that was never model authorized (#1676 review)", async () => {
    // The stalled disposition must not depend on WHICH poller arrives: a
    // frontier parent voids this episode's model phase for every poll, so a
    // deployment whose model-capable poller never shows up would otherwise
    // surface the row only as "deferred", with no pointer to the decision.
    const row = { ...modelRequiredRebaseRow(97), issue: 7 };
    mocks.prFixRows.push(row);
    mocks.issueFindFirst.mockResolvedValue({ currentLane: "frontier" });

    const body = await (await poll(OLD_COURIER_REBASE_ONLY)).json();

    expect(body.type).toBe("idle");
    expect(body.reason).toContain("not authorized for model-assisted rebase");
    expect(body.reason).toContain("OPERATOR hold");
    expect(body.reason).toContain("POST /api/pr-fix-queue/mark");
    // Honest evidence: the refusal mutates nothing and claims no model ran.
    expect(row.agentHandouts).toEqual([]);
    expect(row.dispatchedGeneration).toBeNull();
    expect(row.handoutReceipts).toEqual([]);
  });

  it("a pruned parent is the OPERATOR hold for an unauthorized poll too (#1676 review)", async () => {
    // The locked issuance read can never verify a missing row, so no poll can
    // be granted this phase — the same hold, named the same way.
    const row = { ...modelRequiredRebaseRow(98), issue: 7 };
    mocks.prFixRows.push(row);
    mocks.issueFindFirst.mockResolvedValue(null);

    const body = await (await poll(OLD_COURIER_REBASE_ONLY)).json();

    expect(body.type).toBe("idle");
    expect(body.reason).toContain("OPERATOR hold");
    expect(body.reason).toContain("linked Issue row is absent");
  });

  it("a verifiably local parent keeps an unauthorized deferral plain (#1676 review)", async () => {
    // The probe must not over-block: a local parent leaves the episode for the
    // next model-declaring poll, so the reason must stay a deferral.
    const row = { ...modelRequiredRebaseRow(99), issue: 7 };
    mocks.prFixRows.push(row);
    mocks.issueFindFirst.mockResolvedValue({ currentLane: "local" });

    const body = await (await poll(OLD_COURIER_REBASE_ONLY)).json();

    expect(body.type).toBe("idle");
    expect(body.reason).toContain("not authorized for model-assisted rebase");
    expect(body.reason).not.toContain("OPERATOR hold");
  });

  it("a failed parent read on an unauthorized poll stays a plain deferral (#1676 review)", async () => {
    // An unverifiable probe may heal; naming an operator decision would send
    // someone to mark a row the next poll would hand out.
    const row = { ...modelRequiredRebaseRow(100), issue: 7 };
    mocks.prFixRows.push(row);
    mocks.issueFindFirst.mockRejectedValue(new Error("classification read failed"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const body = await (await poll(OLD_COURIER_REBASE_ONLY)).json();

    expect(body.type).toBe("idle");
    expect(body.reason).not.toContain("OPERATOR hold");
    warn.mockRestore();
  });

  it("the hold wording follows the LIVE parent, not the queue-read snapshot: stale frontier relinked local stays plain (#1676 review)", async () => {
    // The queue read saw a frontier parent (issue 7); an enqueue-side relink at
    // the SAME generation re-points the row to a local parent (issue 8) before
    // the pre-admission probe runs. Naming an OPERATOR hold off the stale
    // snapshot would send an operator to mark a row the next model poll can
    // still hand out, so the probe must re-read the live linked issue.
    const row = { ...modelRequiredRebaseRow(110), issue: 7 };
    mocks.prFixRows.push(row);
    mocks.issueFindFirst.mockImplementation(async ({ where }: any) =>
      where?.number === 8 ? { currentLane: "local" } : { currentLane: "frontier" },
    );
    // The first id-keyed read the unauthorized poll makes IS the probe — flip
    // the live row to the local parent right as it reads.
    let fired = false;
    mocks.prFixFindUnique.mockImplementation(({ where }: any) => {
      if (where?.id === row.id && !fired) {
        fired = true;
        row.issue = 8;
      }
      return undefined;
    });
    const info = vi.spyOn(console, "info").mockImplementation(() => {});

    const body = await (await poll(OLD_COURIER_REBASE_ONLY)).json();

    expect(body.type).toBe("idle");
    expect(body.reason).toContain("not authorized for model-assisted rebase");
    expect(body.reason).not.toContain("OPERATOR hold");
    info.mockRestore();
  });

  it("the hold wording follows the LIVE parent, not the queue-read snapshot: stale local relinked frontier names the hold (#1676 review)", async () => {
    // The mirror of the case above: the queue read saw a local parent, the live
    // row was relinked to the frontier parent. With no model-capable poller
    // running this row is a genuine OPERATOR hold, and the probe must name it
    // from the live parent rather than the stale local snapshot.
    const row = { ...modelRequiredRebaseRow(111), issue: 7 };
    mocks.prFixRows.push(row);
    mocks.issueFindFirst.mockImplementation(async ({ where }: any) =>
      where?.number === 8 ? { currentLane: "frontier" } : { currentLane: "local" },
    );
    let fired = false;
    mocks.prFixFindUnique.mockImplementation(({ where }: any) => {
      if (where?.id === row.id && !fired) {
        fired = true;
        row.issue = 8;
      }
      return undefined;
    });
    const info = vi.spyOn(console, "info").mockImplementation(() => {});

    const body = await (await poll(OLD_COURIER_REBASE_ONLY)).json();

    expect(body.type).toBe("idle");
    expect(body.reason).toContain("OPERATOR hold");
    info.mockRestore();
  });

  it("a parent flip before the locked issuance read cannot cross into model authorization for an initially-mechanical row", async () => {
    const row = rebaseRow(90, { issue: 7 });
    mocks.prFixRows.push(row);
    mocks.issueFindFirst.mockResolvedValue({ currentLane: "local" });
    mocks.issueFindFirstLocked.mockResolvedValue({ currentLane: "frontier" });

    const body = await (await poll(NEW_COURIER_REBASE_ONLY)).json();

    // The deterministic exception still issues the hand-out, but only with the
    // persisted mechanical wall and no transport block.
    expect(body.type).toBe("followup-pr");
    expect(row.agentHandouts).toEqual([`${AGENT}@1`]);
    expect(JSON.stringify(body.reasons)).not.toContain("CONFIGURED MODEL COORDINATOR");
    expect("rebaseModel" in body).toBe(false);
    // A marker-free offer authorizes the model path for NO parent classification
    // (#1676), so the locked read is not even issued: there is nothing left for a
    // frontier flip to withhold.
    expect(mocks.issueFindFirstLocked).not.toHaveBeenCalled();
  });

  it("an unavailable locked read fails the model path closed even when the fail-fast read is local", async () => {
    const row = { ...modelRequiredRebaseRow(), issue: 7 };
    mocks.prFixRows.push(row);
    mocks.issueFindFirst.mockResolvedValue({ currentLane: "local" });
    mocks.issueFindFirstLocked.mockRejectedValue(new Error("lock timeout"));
    const info = vi.spyOn(console, "info").mockImplementation(() => {});

    const body = await (await poll(NEW_COURIER_REBASE_ONLY)).json();

    expect(body.type).toBe("idle");
    expect(row.agentHandouts).toEqual([]);
    expect(info.mock.calls.flat().join(" ")).toContain("UNKNOWN, fail closed");
    info.mockRestore();
  });

  it("an ABSENT parent row under the locked read defers a model-required row (fail closed)", async () => {
    const row = { ...modelRequiredRebaseRow(), issue: 7 };
    mocks.prFixRows.push(row);
    // The fail-fast lookup finds the parent and reads it as local; the
    // authoritative locked read finds no row at all. `SELECT ... FOR SHARE` on
    // an absent row locks nothing, so a sync INSERT could land inside the
    // window — there is no serialized authority, hence UNKNOWN.
    mocks.issueFindFirst.mockResolvedValue({ currentLane: "local" });
    mocks.issueFindFirstLocked.mockResolvedValue(null);
    const info = vi.spyOn(console, "info").mockImplementation(() => {});

    const body = await (await poll(NEW_COURIER_REBASE_ONLY)).json();

    expect(body.type).toBe("idle");
    expect(body.prFixItem).toBeUndefined();
    expect(row.agentHandouts).toEqual([]);
    expect(info.mock.calls.flat().join(" ")).toContain("UNKNOWN, fail closed");
    info.mockRestore();
  });

  it("an ABSENT parent row under the locked read still issues an initially-mechanical row, on the mechanical wall", async () => {
    const row = rebaseRow(93, { issue: 7 });
    mocks.prFixRows.push(row);
    mocks.issueFindFirst.mockResolvedValue({ currentLane: "local" });
    mocks.issueFindFirstLocked.mockResolvedValue(null);

    const body = await (await poll(NEW_COURIER_REBASE_ONLY)).json();

    // The deterministic exception stays supported; only the model path is
    // withheld.
    expect(body.type).toBe("followup-pr");
    expect(row.agentHandouts).toEqual([`${AGENT}@1`]);
    expect("rebaseModel" in body).toBe(false);
    expect(JSON.stringify(body.reasons)).not.toContain("CONFIGURED MODEL COORDINATOR");
  });

  it("a model-required row with no linked parent keeps the model path (nothing to serialize)", async () => {
    const row = modelRequiredRebaseRow(94); // issue: null
    mocks.prFixRows.push(row);

    const body = await (await poll(NEW_COURIER_REBASE_ONLY)).json();

    expect(body.type).toBe("followup-pr");
    expect(body.rebaseModel).toBeTruthy();
    // No linked issue means no authority read is issued at all.
    expect(mocks.issueFindFirstLocked).not.toHaveBeenCalled();
  });

  it("a deployment with no declared escalation lane keeps the model path (nothing to serialize)", async () => {
    // Local-only topology: no lane carries role "escalation", so no parent can
    // be escalation-classified (#1503) and the locked read is not needed.
    setLaneConfig({
      lanes: [{ id: "local", title: "Local", claimable: true, role: "default" }],
    });
    const row = { ...modelRequiredRebaseRow(95), issue: 7 };
    mocks.prFixRows.push(row);
    mocks.issueFindFirst.mockResolvedValue({ currentLane: "local" });

    const body = await (await poll(NEW_COURIER_REBASE_ONLY)).json();

    expect(body.type).toBe("followup-pr");
    expect(body.rebaseModel).toBeTruthy();
    expect(mocks.issueFindFirstLocked).not.toHaveBeenCalled();
  });

  it("a stored ESCALATED row never reaches the model path even when its linked issue reads NOT_ESCALATED", async () => {
    const row = { ...modelRequiredRebaseRow(79), lane: "ESCALATED", issue: null };
    mocks.prFixRows.push(row);
    // No linked issue, and a missing issue row is a DEFINITIVE NOT_ESCALATED
    // read (#1503) — the row's own stored lane is what must hold the model
    // path here (a verified ESCALATED row is never demoted, #1503).
    mocks.issueFindFirst.mockResolvedValue(null);

    const body = await (await poll(NEW_COURIER_REBASE_ONLY)).json();

    expect(body.type).toBe("idle");
    expect(body.prFixItem).toBeUndefined();
    expect(row.agentHandouts).toEqual([]);
    expect(body.reason).toContain("model-required rebase candidate");
  });
});

/**
 * #1676 scoping regression: the persisted semantic-conflict context marks a
 * row MODEL-REQUIRED only while its `rebaseEpisodeId` still matches the row's
 * current head. A context left over from a superseded head (a new push is a
 * new episode) reads as none, so the row is ordinary mechanical work again —
 * never deferred behind a model gate it no longer needs, and never shipped
 * with stale evidence to a model worker.
 */
describe("superseded-head context is not model-required (#1676 scoping)", () => {
  afterEach(() => {
    delete process.env.DISPATCH_REBASE_MODEL_AGENTS;
  });

  /** A REBASE row whose persisted context keys an OLDER head than the row's. */
  function staleContextRebaseRow(pr = 97) {
    const row = { ...rebaseRow(pr), headSha: "c".repeat(40) };
    return {
      ...row,
      // Derived with the producer's own helper, pointing at the SUPERSEDED
      // head — the shape a new push leaves behind before the next settlement.
      rebaseEpisodeId: rebaseEpisodeIdentity(row.repo, row.pr, row.branch, "d".repeat(40)),
      semanticConflict: {
        base: "main",
        files: ["src/stale_episode.go"],
        reason: "context from a superseded conflict episode",
      },
    };
  }

  it("the deterministic-only poll receives it as ordinary mechanical work, with no model transport", async () => {
    delete process.env.DISPATCH_REBASE_MODEL_AGENTS;
    const row = staleContextRebaseRow();
    mocks.prFixRows.push(row);

    const body = await (await poll(OLD_COURIER_REBASE_ONLY)).json();

    // Before the scoping fix this row was deferred as model-required
    // (type idle) and starved the concurrency-1 rebase lane.
    expect(body.type).toBe("followup-pr");
    expect(body.prFixItem.fixType).toBe("REBASE");
    expect("rebaseModel" in body).toBe(false);
    expect(body.reasons).toEqual([
      "Mechanical rebase: PR dirty against base (#1327)",
      "MECHANICALLY ONLY",
    ]);
    expect(JSON.stringify(body.reasons)).not.toContain("CONFIGURED MODEL COORDINATOR");
    expect(row.agentHandouts).toEqual([`${AGENT}@1`]);
  });

  it("an authorized model poll sees a superseded context as a mechanical offer: no block, no stale evidence (#1676)", async () => {
    process.env.DISPATCH_REBASE_MODEL_AGENTS = AGENT;
    const row = staleContextRebaseRow(98);
    mocks.prFixRows.push(row);

    const body = await (await poll(NEW_COURIER_REBASE_ONLY)).json();

    expect(body.type).toBe("followup-pr");
    expect(row.agentHandouts).toEqual([`${AGENT}@1`]);
    // The scoped read drops the superseded evidence, so the row is no longer
    // MODEL-REQUIRED at all: an offer with no current context is mechanical, and
    // the model wall ships on no such offer — neither the stale file list nor a
    // null-context grant reaches the worker (#1676 review).
    expect("rebaseModel" in body).toBe(false);
    const reasons = body.reasons.join("\n");
    expect(reasons).not.toContain("src/stale_episode.go");
    expect(reasons).not.toContain("CONFIGURED MODEL COORDINATOR");
    expect(JSON.stringify(body)).not.toContain("src/stale_episode.go");
  });
});

describe("stale-candidate model-phase races (#1676 re-review)", () => {
  afterEach(() => {
    delete process.env.DISPATCH_REBASE_MODEL_AGENTS;
  });

  /**
   * Mutate the live row the FIRST time confirmPrFixHandOut re-reads it —
   * after the queue read (candidate) was projected and after the dispatch
   * stamp attempt, exactly where the reviewer's sequence lands.
   */
  function raceRowOnConfirmRead(targetId: string, mutate: (row: any) => void) {
    let fired = false;
    mocks.prFixFindUnique.mockImplementationOnce(({ where }: any) => {
      if (where?.id === targetId && !fired) {
        fired = true;
        const row = mocks.prFixRows.find((candidate: any) => candidate.id === targetId);
        if (row) mutate(row);
      }
      return undefined;
    });
    return () => fired;
  }

  /** The mechanical worker's settlement: model-required G+1 for a NEW head. */
  const settleModelPhase = (row: any) => {
    const nextHead = "c".repeat(40);
    Object.assign(row, {
      generation: 2,
      dispatchedGeneration: null,
      headSha: nextHead,
      attemptHeadSha: nextHead,
      rebaseEpisodeId: rebaseEpisodeIdentity(row.repo, row.pr, row.branch, nextHead),
      semanticConflict: {
        base: "main",
        files: ["pkg/handler.go"],
        reason: "two-sided edit outside the mechanical rules",
      },
    });
  };

  it("a deterministic poll whose snapshot predates the model phase issues NOTHING", async () => {
    const row = rebaseRow(101);
    mocks.prFixRows.push(row);
    const raced = raceRowOnConfirmRead(row.id, settleModelPhase);
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const body = await (await poll(CAPABLE)).json();

    expect(raced()).toBe(true);
    expect(body.type).toBe("idle");
    // The mechanical wall never lands on a model-required generation: no
    // hand-out record, no receipt — the episode's model stage stays unspent.
    expect(row.agentHandouts).toEqual([]);
    expect(row.handoutReceipts).toEqual([]);
    const logs = info.mock.calls.flat().join(" ");
    expect(logs).toContain("stale-candidate bypass refused");
    expect(logs).toContain("org/repo#101");
    info.mockRestore();
    warn.mockRestore();
  });

  it("a model-authorized poll in the same race is refused too, and the NEXT poll ships the model wall", async () => {
    process.env.DISPATCH_REBASE_MODEL_AGENTS = AGENT;
    const row = rebaseRow(102);
    mocks.prFixRows.push(row);
    const raced = raceRowOnConfirmRead(row.id, settleModelPhase);
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const first = await (await poll(NEW_COURIER_REBASE_ONLY)).json();

    // The stale snapshot never triggered the locked parent read, so even the
    // authorized poll refuses rather than minting a model grant on evidence
    // it never validated under the share lock.
    expect(raced()).toBe(true);
    expect(first.type).toBe("idle");
    expect(row.agentHandouts).toEqual([]);
    expect(row.handoutReceipts).toEqual([]);
    info.mockRestore();
    warn.mockRestore();

    // A fresh poll re-derives the lane under the full #1674 gates and ships
    // the ONE authorized model attempt for the new episode.
    const second = await (await poll(NEW_COURIER_REBASE_ONLY)).json();
    expect(second.type).toBe("followup-pr");
    expect(second.rebaseModel).toEqual({
      capability: "rebase-model-executor",
      version: 1,
      semanticConflict: {
        base: "main",
        files: ["pkg/handler.go"],
        reason: "two-sided edit outside the mechanical rules",
      },
    });
    expect(second.prFixItem.generation).toBe(2);
    expect(row.agentHandouts).toEqual([`${AGENT}@2`]);
    expect(row.handoutReceipts).toHaveLength(1);
  });

  it("a stale-candidate refusal with no reachable model pool names the OPERATOR hold (#1676 review)", async () => {
    // The confirming row is model-required but no agent is reachable for the
    // model phase (pool undeclared), so this is not a wait for a different
    // poller: no report can route it to the ordinary fix-pr fallback. The
    // confirmed-row refusal must count it as the stall, not an ordinary deferral.
    const row = rebaseRow(105);
    mocks.prFixRows.push(row);
    const raced = raceRowOnConfirmRead(row.id, settleModelPhase);
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const body = await (await poll(CAPABLE)).json();

    expect(raced()).toBe(true);
    expect(body.type).toBe("idle");
    expect(row.agentHandouts).toEqual([]);
    expect(row.handoutReceipts).toEqual([]);
    expect(body.reason).toContain("OPERATOR hold");
    expect(body.reason).toContain("POST /api/pr-fix-queue/mark");
    info.mockRestore();
    warn.mockRestore();
  });

  it("a stale-candidate refusal with a reachable model pool stays an ordinary deferral (#1676 review)", async () => {
    // The same race, but a model worker IS reachable (this agent is in both
    // pools); a fresh model-declaring poll can take the episode, so the reason
    // must not falsely claim an operator hold.
    process.env.DISPATCH_REBASE_MODEL_AGENTS = AGENT;
    const row = rebaseRow(106);
    mocks.prFixRows.push(row);
    const raced = raceRowOnConfirmRead(row.id, settleModelPhase);
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    // CAPABLE declares no model capability, so THIS poll defers; the pool is
    // reachable, so a later NEW_COURIER poll ships the model attempt.
    const body = await (await poll(CAPABLE)).json();

    expect(raced()).toBe(true);
    expect(body.type).toBe("idle");
    expect(row.agentHandouts).toEqual([]);
    expect(body.reason).toContain("model-required rebase candidate");
    expect(body.reason).not.toContain("OPERATOR hold");
    info.mockRestore();
    warn.mockRestore();
  });

  describe("confirming-row hold with an escalation lane configured (#1676 review)", () => {
    beforeEach(() => {
      setLaneConfig({
        lanes: [
          { id: "local", title: "Local", claimable: true, role: "default" },
          { id: "frontier", title: "Frontier", claimable: true, role: "escalation" },
        ],
      });
    });
    afterEach(() => resetLaneConfig());

    it("a frontier parent is the OPERATOR hold for a refusal this poll was never authorized for", async () => {
      // The stale-candidate refusal carries no locked parent read (this poll
      // declared no model capability), and the pool is reachable, so without
      // the confirming-row probe the row would read as an ordinary deferral
      // even though no poll can be granted the phase.
      process.env.DISPATCH_REBASE_MODEL_AGENTS = AGENT;
      const row = rebaseRow(107, { issue: 7 });
      mocks.prFixRows.push(row);
      const raced = raceRowOnConfirmRead(row.id, settleModelPhase);
      mocks.issueFindFirst.mockResolvedValue({ currentLane: "frontier" });
      const info = vi.spyOn(console, "info").mockImplementation(() => {});
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

      const body = await (await poll(CAPABLE)).json();

      expect(raced()).toBe(true);
      expect(body.type).toBe("idle");
      expect(row.agentHandouts).toEqual([]);
      expect(row.handoutReceipts).toEqual([]);
      expect(body.reason).toContain("OPERATOR hold");
      expect(body.reason).toContain("POST /api/pr-fix-queue/mark");
      info.mockRestore();
      warn.mockRestore();
    });

    it("a locally verified parent keeps that same refusal an ordinary deferral", async () => {
      process.env.DISPATCH_REBASE_MODEL_AGENTS = AGENT;
      const row = rebaseRow(108, { issue: 7 });
      mocks.prFixRows.push(row);
      const raced = raceRowOnConfirmRead(row.id, settleModelPhase);
      mocks.issueFindFirst.mockResolvedValue({ currentLane: "local" });
      const info = vi.spyOn(console, "info").mockImplementation(() => {});
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

      const body = await (await poll(CAPABLE)).json();

      expect(raced()).toBe(true);
      expect(body.type).toBe("idle");
      expect(body.reason).not.toContain("OPERATOR hold");
      info.mockRestore();
      warn.mockRestore();
    });
  });

  it("a same-generation push before the confirming read ships no stale context", async () => {
    process.env.DISPATCH_REBASE_MODEL_AGENTS = AGENT;
    const row = modelRequiredRebaseRow(103);
    mocks.prFixRows.push(row);
    // The push refreshes headSha (generation unchanged); the persisted
    // episode id now keys a superseded head.
    const raced = raceRowOnConfirmRead(row.id, (live: any) => {
      live.headSha = "e".repeat(40);
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const body = await (await poll(NEW_COURIER_REBASE_ONLY)).json();

    expect(raced()).toBe(true);
    // The row's episode was superseded, so it is mechanical-only again: the
    // hand-out lands, with NO model block and none of the stale file list.
    expect(body.type).toBe("followup-pr");
    expect("rebaseModel" in body).toBe(false);
    expect(JSON.stringify(body)).not.toContain("src/enrich_flux.go");
    expect(body.reasons.join("\n")).toContain("MECHANICALLY ONLY");
    expect(row.agentHandouts).toEqual([`${AGENT}@1`]);
    warn.mockRestore();
  });

  it("a refused stale-candidate hand-out rolls back its own dispatch stamp (#1676 review)", async () => {
    const row = rebaseRow(104, { evidenceSequence: 3 });
    mocks.prFixRows.push(row);
    const raced = raceRowOnConfirmRead(row.id, settleModelPhase);
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const first = await (await poll(CAPABLE)).json();

    expect(first.type).toBe("idle");
    expect(raced()).toBe(true);
    // The refused pass had flipped the dispatch stamp of the model-required
    // generation and stamped its evidence watermark before the confirmed-row
    // refusal landed. Both ride back: a watermark bounding a payload no
    // worker received would otherwise bind every later hand-out of this
    // generation (the #1249 first-hand-out pin blocks a re-stamp).
    expect(row.agentHandouts).toEqual([]);
    expect(row.handoutReceipts).toEqual([]);
    expect(row.dispatchedGeneration).toBeNull();
    expect(row.dispatchedAt).toBeNull();
    expect(row.attemptEvidenceWatermark).toBeNull();
    expect(mocks.prFixUpdateMany).toHaveBeenCalledWith({
      where: {
        id: row.id,
        generation: 2,
        status: "QUEUED",
        dispatchedGeneration: 2,
        agentHandouts: { isEmpty: true },
        postDispatchEvidenceKeys: { equals: [] },
      },
      data: {
        dispatchedGeneration: null,
        dispatchedAt: null,
        dispatchedClaimant: null,
        dispatchedClaimantSource: null,
        postDispatchEvidenceKeys: [],
        attemptEvidenceWatermark: null,
      },
    });
    info.mockRestore();
    warn.mockRestore();

    // With the generation back in its undispatched state, the authorized poll
    // issues the one model attempt AND stamps the watermark at ITS delivery
    // boundary.
    process.env.DISPATCH_REBASE_MODEL_AGENTS = AGENT;
    const second = await (await poll(NEW_COURIER_REBASE_ONLY)).json();
    expect(second.type).toBe("followup-pr");
    expect(second.rebaseModel).toBeTruthy();
    expect(second.prFixItem.generation).toBe(2);
    expect(row.dispatchedGeneration).toBe(2);
    expect(row.dispatchedAt).not.toBeNull();
    expect(row.attemptEvidenceWatermark).toBe(3);
  });

  it("an evidence append concurrent with the refusal keeps its generation (#1676 review)", async () => {
    const row = rebaseRow(105, { evidenceSequence: 4 });
    mocks.prFixRows.push(row);
    // First confirming read: the mechanical settlement opens model-required
    // G2, so the pass retries its stamp there. Second confirming read: an
    // enqueue appends its evidence key onto the generation this pass has just
    // stamped — the window the rollback's list pin must survive.
    mocks.prFixFindUnique
      .mockImplementationOnce(({ where }: any) => {
        if (where?.id === row.id) settleModelPhase(row);
        return undefined;
      })
      .mockImplementationOnce(({ where }: any) => {
        if (where?.id === row.id) (row as { postDispatchEvidenceKeys: unknown[] }).postDispatchEvidenceKeys = ["transition:42"];
        return undefined;
      });
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const body = await (await poll(CAPABLE)).json();

    expect(body.type).toBe("idle");
    expect(row.agentHandouts).toEqual([]);
    // The rollback's empty-list pin fails: the appended key stays on the
    // generation, and the tolerated pre-#1676 state (stamp left in place)
    // records the dispatch honestly instead of dropping evidence.
    expect(row.postDispatchEvidenceKeys).toEqual(["transition:42"]);
    expect(row.dispatchedGeneration).toBe(2);
    expect(row.dispatchedAt).not.toBeNull();
    expect(warn.mock.calls.flat().join(" ")).toContain("stamp rollback did not apply");
    info.mockRestore();
    warn.mockRestore();
  });

  // #1676 re-review (parent-relink authority): locking the queue-read issue
  // cannot authorize a row that enqueue has since moved to another parent at
  // the same generation. The model wall must be compared against the
  // confirming row's live `issue`, and pinned (with the head/episode identity)
  // on the append, so neither the snapshot window nor the append window can
  // ship it.
  it("a parent relink before the confirming read refuses the model-phase hand-out (#1676 re-review)", async () => {
    process.env.DISPATCH_REBASE_MODEL_AGENTS = AGENT;
    // Model-required row linked to NORMAL issue 7; the poll's queue read (and
    // both parent classification reads) see that identity.
    const row = { ...modelRequiredRebaseRow(108), issue: 7 };
    mocks.prFixRows.push(row);
    mocks.issueFindFirst.mockResolvedValue({ currentLane: "local" });
    mocks.issueFindFirstLocked.mockResolvedValue({ currentLane: "local" });
    const raced = raceRowOnConfirmRead(row.id, (live: any) => {
      live.issue = 8; // enqueue-side relink to the frontier parent, same generation
    });
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const body = await (await poll(NEW_COURIER_REBASE_ONLY)).json();

    expect(raced()).toBe(true);
    expect(body.type).toBe("idle");
    // Issue 7's NOT_ESCALATED lock never authorizes issue 8's row: no model
    // wall, no hand-out, no receipt — the episode's model stage stays unspent.
    expect("rebaseModel" in body).toBe(false);
    expect(row.agentHandouts).toEqual([]);
    expect(row.handoutReceipts).toEqual([]);
    // The refused pass rolls back its own dispatch stamp (#1676 review).
    expect(row.dispatchedGeneration).toBeNull();
    expect(row.dispatchedAt).toBeNull();
    const logs = info.mock.calls.flat().join(" ");
    expect(logs).toContain("enqueue-side relink");
    expect(logs).toContain("org/repo#108");
    info.mockRestore();
    warn.mockRestore();
  });

  it("a parent relink landing after the confirming snapshot misses the model-phase append pin (#1676 re-review)", async () => {
    process.env.DISPATCH_REBASE_MODEL_AGENTS = AGENT;
    const row = { ...modelRequiredRebaseRow(109), issue: 7 };
    mocks.prFixRows.push(row);
    mocks.issueFindFirst.mockResolvedValue({ currentLane: "local" });
    mocks.issueFindFirstLocked.mockResolvedValue({ currentLane: "local" });
    // The relink commits between the confirming snapshot and the append: the
    // hand-out append (the only write pushing agentHandouts) sees the row
    // already under the new parent, so its authority pin must miss.
    mocks.prFixUpdateMany.mockImplementation(async (args: any) => {
      if (Array.isArray(args?.data?.agentHandouts?.push)) row.issue = 8;
      const target = mocks.prFixRows.find((candidate: any) => matchRow(candidate, args.where));
      if (!target) return { count: 0 };
      applyData(target, args.data);
      return { count: 1 };
    });
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const body = await (await poll(NEW_COURIER_REBASE_ONLY)).json();

    expect(body.type).toBe("idle");
    // The confirmed snapshot saw issue 7, so no drift refusal fired; the
    // append's conditional pin is what keeps the wall off the relinked row.
    expect(row.agentHandouts).toEqual([]);
    expect(row.handoutReceipts).toEqual([]);
    // The pin miss is this pass's own refused issuance: its stamp rides back.
    expect(row.dispatchedGeneration).toBeNull();
    expect(row.dispatchedAt).toBeNull();
    info.mockRestore();
    warn.mockRestore();
  });

  it("a failed confirming read never authorizes the model phase from the queue-read mirror (#1676 review)", async () => {
    // The stamp succeeded and the confirming re-read then threw, so
    // `confirmPrFixHandOut` returns its best-effort fallback: the queue-read
    // mirror with NO authority read-set. That mirror still carries the marker
    // the poll began with, and it is the only evidence the model gate would
    // have — including for the linked-issue drift compare, which could only
    // match the projection against itself. The model phase requires the live
    // read, so the candidate defers instead of shipping the wall.
    process.env.DISPATCH_REBASE_MODEL_AGENTS = AGENT;
    const row = modelRequiredRebaseRow(112);
    mocks.prFixRows.push(row);
    let threw = false;
    mocks.prFixFindUnique.mockImplementationOnce(({ where }: any) => {
      if (where?.id === row.id && !threw) {
        threw = true;
        throw new Error("connection terminated unexpectedly");
      }
      return undefined;
    });
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    const body = await (await poll(NEW_COURIER_REBASE_ONLY)).json();

    expect(threw).toBe(true);
    expect(body.type).toBe("idle");
    expect("rebaseModel" in body).toBe(false);
    expect(row.agentHandouts).toEqual([]);
    expect(row.handoutReceipts).toEqual([]);
    // The pass owned the generation's stamp, so the refusal undid it and the
    // next hand-out of this generation still stamps its own boundary (#1249).
    expect(row.dispatchedGeneration).toBeNull();
    expect(row.dispatchedAt).toBeNull();
    const logs = info.mock.calls.flat().join(" ");
    expect(logs).toContain("the confirming read did not run");
    expect(logs).toContain("org/repo#112");

    // The failure is transient: a fresh poll reads the live row and ships the
    // episode's ONE authorized model attempt.
    const second = await (await poll(NEW_COURIER_REBASE_ONLY)).json();
    expect(second.type).toBe("followup-pr");
    expect(second.rebaseModel?.semanticConflict).toMatchObject({ files: ["src/enrich_flux.go"] });
    expect(row.agentHandouts).toEqual([`${AGENT}@1`]);
    info.mockRestore();
    warn.mockRestore();
    error.mockRestore();
  });

  it("an already-stamped model generation whose confirming read failed issues nothing and keeps the stamp (#1676 review)", async () => {
    // The reviewer's already-stamped path: this pass does not flip the stamp,
    // so its refusal leaves the previous reader's watermark alone and simply
    // withholds the wall.
    process.env.DISPATCH_REBASE_MODEL_AGENTS = AGENT;
    const row = {
      ...modelRequiredRebaseRow(113),
      generation: 2,
      dispatchedGeneration: 2,
      dispatchedAt: new Date("2026-01-02T00:00:00Z"),
      attemptEvidenceWatermark: 3,
    };
    mocks.prFixRows.push(row);
    let threw = false;
    mocks.prFixFindUnique.mockImplementationOnce(({ where }: any) => {
      if (where?.id === row.id && !threw) {
        threw = true;
        throw new Error("connection terminated unexpectedly");
      }
      return undefined;
    });
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    const body = await (await poll(NEW_COURIER_REBASE_ONLY)).json();

    expect(threw).toBe(true);
    expect(body.type).toBe("idle");
    expect("rebaseModel" in body).toBe(false);
    expect(row.agentHandouts).toEqual([]);
    expect(row.dispatchedGeneration).toBe(2);
    expect(row.attemptEvidenceWatermark).toBe(3);
    info.mockRestore();
    warn.mockRestore();
    error.mockRestore();
  });
});
