import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { rebaseWorkItem } from "@/lib/pr-fix-rebase";
import { setLaneConfig } from "@/lib/lane-config";
import { TEST_AGENT_TOKEN as mockToken, makeDispatchEnvMock, authedRequest } from "@/test/route-helpers";

process.env.DISPATCH_AGENT_TOKEN = mockToken;
// #1569: the ownership gate refuses a row with no recorded claimant in EVERY
// mode, so this suite's fixtures carry a resolved claimant (injected by the
// prisma mock below, so a fixture that does not state one is still owned).
// The gate therefore runs here exactly as it runs in production, and the
// pre-#1569 dispatch paths are tested against a RESOLVED row — the one state
// in which they still dispatch. The #1569 describes below script the
// unresolved states explicitly; the gate's per-mode semantics and the
// claimant capture are covered in src/lib/pr-fix-ownership-queue.test.ts.
process.env.DISPATCH_PR_FIX_OWNERSHIP_MODE = "enforce";

vi.mock("@/lib/dispatch-env", () => makeDispatchEnvMock(mockToken, { "test-worker-token": "worker" }, { "bound-token": "alpha" }));

const { mocks } = vi.hoisted(() => ({
  mocks: {
    issueFindMany: vi.fn(),
    // #1503: linked-issue escalation provenance read by the hand-out gate.
    issueFindFirst: vi.fn(),
    // #1503 review: the fence's locked parent read (SELECT ... FOR SHARE) —
    // the in-transaction serialization boundary.
    issueFindFirstLocked: vi.fn(),
    prFixFindMany: vi.fn(),
    prFixCreate: vi.fn(),
    prFixHistoryCreate: vi.fn(),
    prFixFindUnique: vi.fn(),
    prFixFindUniqueByRepo: vi.fn(),
    prFixUpdateMany: vi.fn(),
    prFixEvidenceFindMany: vi.fn().mockResolvedValue([]),
    findLeasedIssueIds: vi.fn(),
    linkedRows: [] as any[],
    fetchPullRequestLabels: vi.fn().mockResolvedValue([]),
    // Mirrors the github-prs head mock's default: the successor
    // reconciliation's pre-issuance re-verification reads through this
    // surface, so the two defaults must agree for a scripted hand-out.
    fetchPullRequestHeadSha: vi.fn().mockResolvedValue("46c3e2764d9b3f1a2c4e5f60718293a4b5c6d7e8"),
    // #1638: the materialization gate proves the head repo against the base
    // repo; echo the requested repo so fixtures keep their behavior.
    fetchPullRequestHeadRepo: vi.fn(async (repo: string): Promise<string | null> => repo),
    // #1901: the approved-advisory hand-out gate reads the PR head + reviews
    // through github-prs directly (the queue lib, not the @/lib/github barrel).
    // #1922: the successor evidence reconciliation reads the SAME two surfaces
    // before every non-REBASE hand-out, so the file-level defaults make those
    // reads succeed (a readable head, no outstanding review) — the
    // reconciliation's own scenarios script the reads explicitly.
    gprsHeadSha: vi.fn().mockResolvedValue("46c3e2764d9b3f1a2c4e5f60718293a4b5c6d7e8"),
    gprsReviews: vi.fn().mockResolvedValue([]),
    // #1922 review: the successor evidence reconciliation reads the live
    // inline comments and the PR author (to classify them) when comments
    // exist. Both stay stubbed so no fixture can hit the network.
    gprsReviewComments: vi.fn().mockResolvedValue([]),
    gprsReviewDetail: vi.fn().mockResolvedValue(null),
    capacityHandoffFindMany: vi.fn().mockResolvedValue([]),
    capacityHandoffDeleteMany: vi.fn().mockResolvedValue({ count: 0 }),
    // #1327 review: when set, the REBASE admission transaction fails
    // (the advisory lock cannot be taken). The route must then fail CLOSED.
    prFixTransactionError: null as Error | null,
    // Queue-client surfaces touched THROUGH the admission transaction.
    prFixTxSurfaces: [] as string[],
    // #1506: the terminal no-PR conclusion park ledger read/cleanup.
    noPrConclusionFindMany: vi.fn().mockResolvedValue([]),
    noPrConclusionDeleteMany: vi.fn().mockResolvedValue({ count: 0 }),
    // #1569: the live Lease read the ownership gate's lazy claimant
    // re-resolution performs (the client's `lease` model).
    leaseFindFirst: vi.fn(),
    // #1955: lane availability signal and live-writer reads in the queue fetch.
    laneSignalFindMany: vi.fn(async (): Promise<Record<string, unknown>[]> => []),
    liveLeaseFindMany: vi.fn(async (): Promise<Record<string, unknown>[]> => []),
    liveWorkFindMany: vi.fn(async (): Promise<Record<string, unknown>[]> => []),
    // #1917: the escalation hand-off read (queue fetch) and the claim read that
    // decides whether a hand-off was already consumed. The implementation is
    // passed to `vi.fn` so `clearAllMocks` cannot strip the empty default.
    escalationHandoffFindMany: vi.fn(async (): Promise<Record<string, unknown>[]> => []),
    lifecycleEventFindMany: vi.fn(async (): Promise<Record<string, unknown>[]> => []),
  },
}));

vi.mock("@/lib/prisma", () => {
  // #1569: unresolved ownership never authorizes an automatic hand-out, in
  // any mode, so this suite's fixtures must carry a RESOLVED claimant. A
  // fixture that states its own `claimant` (the #1569 describes script the
  // unresolved states explicitly) is left untouched.
  const withClaimant = (row: any) => {
    if (!row || row.claimant !== undefined) return row;
    const author = typeof row.author === "string" && row.author.trim() !== "" ? row.author : null;
    return {
      ...row,
      claimant: author ?? "fixture-owner",
      claimantSource: author ? "pr-author" : "operator",
    };
  };
  const prFixQueueItem = {
    findMany: async (args: any) => ((await mocks.prFixFindMany(args)) ?? []).map(withClaimant),
    findUnique: vi.fn(async ({ where }: any) => {
      const rows = [...mocks.linkedRows, ...((await mocks.prFixFindMany()) ?? [])].map(withClaimant);
      if (where?.id !== undefined) {
        const byId = await mocks.prFixFindUnique({ where });
        return withClaimant(byId) ?? rows.find((row: any) => row.id === where.id) ?? null;
      }
      if (where?.repo_pr) return mocks.prFixFindUniqueByRepo({ where });
      if (where?.repo !== undefined && where?.pr !== undefined) {
        return rows.find((row: any) => row.repo === where.repo && row.pr === where.pr) ?? null;
      }
      return null;
    }),
    create: mocks.prFixCreate,
    updateMany: mocks.prFixUpdateMany,
  };
  // The admission transaction hands out its OWN queue-client surface, so a
  // route test can prove that the gate read, the dispatch stamp, and the
  // hand-out push happened INSIDE the admission transaction — the
  // serialization the concurrency-1 invariant depends on. The module client
  // and the transaction client share the same underlying mocks, so the
  // rows behave identically; only the recorded surface differs.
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
      // #1569: the ownership gate's lazy claimant re-resolution may read a
      // live Lease through the client's `lease` model.
      lease: { findFirst: mocks.leaseFindFirst, findMany: mocks.liveLeaseFindMany },
      laneConsumerSignal: { findMany: mocks.laneSignalFindMany },
      agentWork: { findMany: mocks.liveWorkFindMany },
      // #1506: the terminal no-PR conclusion park ledger read/cleanup.
      noPrConclusion: {
        findMany: mocks.noPrConclusionFindMany,
        deleteMany: mocks.noPrConclusionDeleteMany,
      },
      prFixQueueItem,
      // #1922: the successor evidence reconciliation reads the durable
      // review-evidence ledger through the top-level client (outside any
      // transaction).
      prFixEvidence: { findMany: mocks.prFixEvidenceFindMany },
      prFixHistory: { create: mocks.prFixHistoryCreate },
      capacityHandoff: {
        findMany: mocks.capacityHandoffFindMany,
        deleteMany: mocks.capacityHandoffDeleteMany,
      },
      // #1917: the escalation hand-off reads the shared queue fetch performs.
      escalationHandoff: { findMany: mocks.escalationHandoffFindMany },
      issueLifecycleEvent: { findMany: mocks.lifecycleEventFindMany },
      // The #1327 REBASE admission transaction runs the concurrency gate,
      // the dispatch stamp, and the hand-out push on the TRANSACTION client;
      // it mirrors the top-level surface here. $executeRaw is a no-op
      // standing in for the advisory lock (its real serialization is proven
      // against PostgreSQL in pr-fix-rebase-type.integration.test.ts).
      $transaction: async (fn: any) => {
        // A failed admission (lock timeout, aborted transaction) must make
        // the route fail CLOSED, so the failure is injectable here. The
        // error is ONE-SHOT (consumed on throw): a poll's later transaction
        // — e.g. the #1503 non-rebase issuance fence after a failed REBASE
        // admission — runs normally, mirroring production where the
        // advisory-lock wait and a separate issuance transaction fail
        // independently.
        if (mocks.prFixTransactionError) {
          const error = mocks.prFixTransactionError;
          mocks.prFixTransactionError = null;
          throw error;
        }
        return fn({
          prFixQueueItem: txPrFixQueueItem,
          prFixEvidence: { findMany: mocks.prFixEvidenceFindMany },
          prFixHistory: { create: mocks.prFixHistoryCreate },
          // #1503 review: the hand-out fence re-runs the escalation gate
          // INSIDE the transaction, which reads the linked issue's
          // `currentLane` through the tx surface (plain + LOCKED read) —
          // mirror the top-level surface here.
          issue: {
            findFirst: mocks.issueFindFirst,
            findFirstLocked: mocks.issueFindFirstLocked,
          },
          // #1569: the ownership gate's lazy re-resolution may read a live
          // Lease inside the issuance transaction.
          lease: { findFirst: mocks.leaseFindFirst },
          $executeRaw: async () => {
            mocks.prFixTxSurfaces.push("executeRaw");
            return 1;
          },
        });
      },
    },
    asPrFixQueueClient: (client: any) => client,
  };
});

vi.mock("@/lib/github", () => ({
  fetchPullRequestLabels: mocks.fetchPullRequestLabels,
  fetchPullRequestHeadSha: mocks.fetchPullRequestHeadSha,
  fetchPullRequestHeadRepo: mocks.fetchPullRequestHeadRepo,
}));

// #1901: the queue lib (approved-advisory gate, reclaim sweep) reads the PR
// head/reviews/state through github-prs directly. Mirror the real module and
// override only the two reads the hand-out gate makes — every other
// github-prs consumer keeps the production behavior, and the null defaults
// fail the gate open for suites that do not script them.
vi.mock("@/lib/github-prs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/github-prs")>();
  return {
    ...actual,
    fetchPullRequestHeadSha: mocks.gprsHeadSha,
    fetchPullRequestReviews: mocks.gprsReviews,
    // The successor evidence reconciliation (#1922) also reads the live
    // inline comments; an empty set is the neutral stub for route-level tests,
    // and the classification reads stay stubbed so no fixture can hit network.
    fetchPullRequestReviewComments: mocks.gprsReviewComments,
    fetchPullRequestReviewThreadStates: vi.fn().mockResolvedValue(new Map()),
    fetchPullRequestDetail: mocks.gprsReviewDetail,
  };
});

vi.mock("@/lib/lease", () => ({
  findLeasedIssueIds: mocks.findLeasedIssueIds,
}));

// the queue proves the destination still HOLDS the issue
// before it delivers the brief, and the proof reads the LIVE labels.
vi.mock("@/lib/claim-gate", () => ({
  getLiveIssueLabels: vi.fn(async () => ["status/in-progress", "agent/example-agent"]),
}));

// The production queue-mutation functions (enqueue/mark/requeue) surface
// outcomes to GitHub; no-op them so route-level lifecycle tests can drive the
// real state machine without network.
vi.mock("@/lib/pr-fix-surfacing", () => ({
  NEEDS_HUMAN_LABEL: "needs-human",
  surfacePrFixBlocked: vi.fn().mockResolvedValue({ labelApplied: false, commentPosted: false, errors: [] }),
  surfacePrFixRequeued: vi.fn().mockResolvedValue({ labelRemoved: false, commentUpdated: false, errors: [] }),
  surfacePrFixUnblocked: vi.fn().mockResolvedValue({ labelRemoved: false, commentUpdated: false, errors: [] }),
  extractUrlsFromText: vi.fn(() => []),
}));

import { GET } from "./route";
import { resetAuthCaches } from "@/lib/auth";
import { enqueuePrFixItem, markPrFixItem, requeuePrFixItem } from "@/lib/pr-fix-queue";

/**
 * Minimal in-memory PrFixQueueClient backing the production queue-mutation
 * functions: findUnique by (repo, pr), update by id (with Prisma `increment`
 * support), findMany by status/lane, and history append.
 */
function makeQueueStore() {
  const items: any[] = [];
  let seq = 0;
  const client: any = {
    items,
    $transaction: async (fn: any) => fn(client),
    prFixQueueItem: {
      findUnique: async ({ where }: any) =>
        items.find((i) =>
          where.id !== undefined
            ? i.id === where.id
            : i.repo === where.repo_pr.repo && i.pr === where.repo_pr.pr,
        ) ?? null,
      create: async ({ data }: any) => {
        const item = { id: `prfix-${++seq}`, generation: 1, queuedAt: new Date("2026-01-01T00:00:00Z"), updatedAt: new Date("2026-01-01T00:00:00Z"), ...data };
        items.push(item);
        return item;
      },
      update: async ({ where, data }: any) => {
        const idx = items.findIndex((i) => i.id === where.id);
        const patch: Record<string, any> = { ...data };
        for (const key of Object.keys(patch)) {
          const value = patch[key];
          if (value && typeof value === "object" && typeof value.increment === "number") {
            patch[key] = (items[idx][key] ?? 0) + value.increment;
          }
        }
        items[idx] = { ...items[idx], ...patch, updatedAt: new Date("2026-01-02T00:00:00Z") };
        return items[idx];
      },
      updateMany: async ({ where, data }: any) => {
        const idx = items.findIndex((i) =>
          where.id !== undefined
            ? i.id === where.id && (where.generation === undefined || i.generation === where.generation)
            : i.repo === where.repo_pr.repo && i.pr === where.repo_pr.pr,
        );
        if (idx === -1) return { count: 0 };
        const patch: Record<string, any> = { ...data };
        for (const key of Object.keys(patch)) {
          const value = patch[key];
          if (value && typeof value === "object" && typeof value.increment === "number") {
            patch[key] = (items[idx][key] ?? 0) + value.increment;
          }
        }
        items[idx] = { ...items[idx], ...patch, updatedAt: new Date("2026-01-02T00:00:00Z") };
        return { count: 1 };
      },
      findMany: async ({ where }: any) => {
        let result = items.slice();
        if (where?.status) {
          result = Array.isArray(where.status.in)
            ? result.filter((i) => where.status.in.includes(i.status))
            : result.filter((i) => i.status === where.status);
        }
        if (where?.lane) result = result.filter((i) => i.lane === where.lane);
        return result;
      },
    },
    prFixHistory: {
      create: async ({ data }: any) => ({ ...data }),
    },
  };
  return client;
}

/**
 * Mirrors the route's first-hand-out-only stamp `where` against a stateful
 * fake row: match id + generation, then every composed AND group of the pin —
 * (dispatchedGeneration IS NULL OR != the stamped generation) and (ciParkState
 * IS NULL OR != "active", #495), plus the #1933 first-hand-out append pin
 * (agentHandouts IS EMPTY). Both inequality forms are evaluated, so a
 * predicate rejected by an advanced counter misses while the `gte` lower bound
 * applies. The hand-out flow's other writes (the evidence watermark stamp,
 * the per-agent hand-out record) defer to `matchesFirstHandOut` / their own
 * mocks.
 */
/**
 * Evaluate the OR clause of a pr-fix queue updateMany against a fake row.
 * Two shapes exist: the dispatch stamp's first-hand-out arms
 * (`dispatchedGeneration`) and the hand-out append's issuance pin (#1327),
 * whose arms anchor the lane being issued (`type` / `attemptType`).
 */
function matchesOrConditions(row: any, or: any[]): boolean {
  return or.some((cond: any) => {
    if ("dispatchedGeneration" in cond) {
      if (cond.dispatchedGeneration === null) return row.dispatchedGeneration == null;
      return (
        row.dispatchedGeneration != null &&
        row.dispatchedGeneration !== cond.dispatchedGeneration.not
      );
    }
    // The issuance pin: the row still anchors the lane being issued — its
    // `type` matches, or the attempt stamp already names it (a re-hand-out
    // of a dispatched lane). Fixtures that do not model a lane (`type`
    // absent) cannot race a flip, so the pin is vacuously satisfied for them.
    if ("type" in cond) return row.type === undefined || row.type === cond.type;
    if ("attemptType" in cond) return row.attemptType === cond.attemptType;
    return false;
  });
}

function matchesFirstHandOut(row: any, where: any): boolean {
  if (row.id !== where.id || row.generation !== where.generation) return false;
  // #495: the composed AND groups — the first-hand-out pin and the CI park
  // deferral guard — each carry OR alternatives, and every group must have
  // at least one arm that the row satisfies.
  for (const group of where.AND ?? []) {
    if (Array.isArray(group.OR) && !group.OR.some((cond: any) => matchesNullableColumnCondition(row, cond))) return false;
    // #1933: the first-hand-out append pin — a live sibling hand-out (a
    // non-empty list) refuses the append. The group carries no OR arms.
    if (group.agentHandouts?.isEmpty === true && (row.agentHandouts ?? []).length > 0) return false;
  }
  // Top-level first-hand-out pin (the stamp-clear write): an isEmpty demand
  // fails once any hand-out record is present.
  if (where.agentHandouts?.isEmpty === true && (row.agentHandouts ?? []).length > 0) return false;
  // #1327: the issuance pin — the top-level OR arms anchor the lane being
  // issued (`type` / `attemptType`).
  if (!where.OR) return true;
  return matchesOrConditions(row, where.OR);
}

/**
 * One column condition of a composed Prisma pin, with the nullable-column
 * semantics the #495 guard leans on: `{ col: null }` matches NULL/absent rows
 * while `{ col: { not: x } }` does NOT (SQL `<>` excludes NULL). Everything
 * else in the mirrored shape must be enumerated here — an unknown condition
 * fails closed.
 */
function matchesNullableColumnCondition(row: any, cond: any): boolean {
  if ("dispatchedGeneration" in cond) {
    if (cond.dispatchedGeneration === null) return row.dispatchedGeneration == null;
    return row.dispatchedGeneration != null && row.dispatchedGeneration !== cond.dispatchedGeneration.not;
  }
  if ("ciParkState" in cond) {
    if (cond.ciParkState === null) return row.ciParkState == null;
    return row.ciParkState != null && row.ciParkState !== cond.ciParkState.not;
  }
  return false;
}

/**
 * Apply a Prisma update patch to a fake row, resolving the array-mutation
 * shapes the route writes: `{ push: [...] }` for the per-agent hand-out
 * record (#1133) and `{ increment: n }` for counters. A plain value is
 * assigned as-is.
 */
function applyUpdate(row: any, data: any): void {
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
}

/**
 * Mirrors the route's evidence-watermark stamp `where` against a stateful fake
 * row, so the stamp is genuinely applied or rejected: id + generation, an
 * unstamped row (`attemptEvidenceWatermark: null`), and a counter pin on the
 * delivered sequence. Both inequality forms are evaluated, so a predicate
 * rejected by an advanced counter (the pre-fix `lte`) misses while the `gte`
 * lower bound applies. The hand-out flow's other writes (the dispatch stamp,
 * the per-agent hand-out record) defer to `matchesFirstHandOut`.
 */
function matchesLiveRow(row: any, where: any): boolean {
  if (!("evidenceSequence" in where)) return matchesFirstHandOut(row, where);
  if (row.id !== where.id || row.generation !== where.generation) return false;
  if (where.attemptEvidenceWatermark === null && row.attemptEvidenceWatermark != null) return false;
  const bound = where.evidenceSequence ?? {};
  if (typeof bound.gte === "number" && !(row.evidenceSequence >= bound.gte)) return false;
  if (typeof bound.lte === "number" && !(row.evidenceSequence <= bound.lte)) return false;
  return true;
}

function request(url: string, agentName = "example-agent", includeAuth = true) {
  return authedRequest(`http://localhost${url}`, { includeAuth });
}

/** A plain issue with no linked PR: independent implement work. */
function independentIssue(number: number, overrides: Record<string, unknown> = {}) {
  return {
    id: `issue-${number}`,
    number,
    title: `Issue ${number}`,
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
    ...overrides,
  };
}

function linkedIssue(number: number, pr: number, overrides: Record<string, unknown> = {}) {
  return {
    id: `issue-${number}`,
    number,
    title: `Issue ${number}`,
    url: `https://github.com/org/repo/issues/${number}`,
    // #1569: the `owner/<name>` label is the linked issue's ownership
    // evidence. A linked PR materialized from an issue WITHOUT ownership
    // evidence records an unresolved claimant and is refused at the hand-out
    // boundary — the fixtures therefore state an owner. An `owner/*` label
    // (not `agent/*`) keeps the issue visible to every poller's queue.
    labels: ["priority/p0", "status/ready", "owner/board-owner"],
    currentLane: "local",
    decomposed: false,
    repository: { fullName: "org/repo" },
    linkedPrNumber: pr,
    linkedPrUrl: `https://github.com/org/repo/pull/${pr}`,
    linkedPrNeedsFollowup: true,
    linkedPrFollowupReasons: ["changes requested", "checks failing"],
    linkedPrReviewDecision: "CHANGES_REQUESTED",
    linkedPrMergeState: null,
    linkedPrHealthCheckedAt: new Date("2026-10-01T00:00:00Z"),
    ...overrides,
  };
}

describe("GET /api/agents/[agentName]/next-task", () => {
  it("rejects malformed or unsupported exclusions before reading queues", async () => {
    const before = mocks.issueFindMany.mock.calls.length;
    for (const url of [
      "/api/agents/example-agent/next-task?exclude_pr_fix=org/repo%231%401",
      "/api/agents/example-agent/next-task?exclude_pr_fix_version=2&exclude_pr_fix=org/repo%231%401",
      "/api/agents/example-agent/next-task?exclude_pr_fix_version=1&exclude_pr_fix=bad",
    ]) {
      const response = await GET(request(url), { params: Promise.resolve({ agentName: "example-agent" }) });
      expect(response.status).toBe(400);
    }
    expect(mocks.issueFindMany).toHaveBeenCalledTimes(before);
    expect(mocks.prFixFindMany).not.toHaveBeenCalled();
  });

  function exclusionUrl(entries = ["org/repo#12@2"]): string {
    const params = new URLSearchParams({ lane: "local", exclude_pr_fix_version: "1" });
    for (const entry of entries) params.append("exclude_pr_fix", entry);
    return `/api/agents/example-agent/next-task?${params}`;
  }

  /**
   * A poll URL that declares the `rebase-executor` capability (#1532). A
   * REBASE hand-out requires the client to declare the mechanical execution
   * contract — an allowlisted agent NAME alone no longer proves the client
   * can execute a rebase — so the REBASE hand-out cases poll as a capable
   * client. The capability gate is covered by its own suite
   * (next-task/rebase-intake.test.ts).
   */
  function capableExclusionUrl(entries = ["org/repo#12@2"]): string {
    return `${exclusionUrl(entries)}&capabilities=rebase-executor:1`;
  }

  function prFixRow(pr = 12, generation = 2) {
    return {
      id: `prfix-${pr}`, repo: "org/repo", pr, issue: null,
      url: `https://github.com/org/repo/pull/${pr}`, lane: "NORMAL", status: "QUEUED",
      reason: "checks failing", feedback: [], evidenceKeys: [], author: "bot",
      generation, agentHandouts: [],
    };
  }

  it("skips active A and returns PR-fix B without touching A", async () => {
    const a = { ...prFixRow(), agentHandouts: ["other-agent:2"] };
    const b = prFixRow(13);
    mocks.prFixFindMany.mockResolvedValue([a, b]);
    mocks.prFixFindUnique.mockImplementation(async ({ where }: any) => where.id === b.id ? b : a);
    const body = await (await GET(request(exclusionUrl()), {
      params: Promise.resolve({ agentName: "example-agent" }),
    })).json();
    expect(body.pullRequest.number).toBe(13);
    expect(body.prFixItem.id).toBe(b.id);
    expect(mocks.prFixUpdateMany.mock.calls.every(([args]) => args.where.id === b.id)).toBe(true);
  });

  it("marks the dispatched PR-fix identity with the item's fixType (#1327)", async () => {
    mocks.prFixFindMany.mockResolvedValue([{ ...prFixRow(13), type: "REBASE", reason: "Mechanical rebase: PR dirty against base (#1327)" }]);
    const body = await (await GET(request(capableExclusionUrl()), {
      params: Promise.resolve({ agentName: "example-agent" }),
    })).json();
    expect(body.type).toBe("followup-pr");
    expect(body.prFixItem.fixType).toBe("REBASE");
    expect(body.reasons[0]).toContain("Mechanical rebase");
  });

  describe("rebase worker pool eligibility (DISPATCH_REBASE_AGENTS, #1327)", () => {
    const rebaseRow = () => ({ ...prFixRow(31), type: "REBASE", reason: "Mechanical rebase: PR dirty against base (#1327)" });

    function rowMocks(row: any) {
      mocks.prFixFindMany.mockImplementation(async ({ where }: any = {}) =>
        where?.OR ? [row] : [row]);
      mocks.prFixFindUnique.mockImplementation(async ({ where }: any) =>
        (where.id === row.id ? { ...row } : null));
    }

    afterEach(() => {
      delete process.env.DISPATCH_REBASE_AGENTS;
      delete process.env.DISPATCH_REBASE_DUAL_ROLE_AGENTS;
    });

    it("defers REBASE for an agent outside the configured local pool", async () => {
      // #1327's rebase worker is the local-only pool; the operator declares
      // it server-side via DISPATCH_REBASE_AGENTS. An agent outside the pool
      // must not receive the hand-out — the candidate is deferred (transient,
      // retried by the next eligible poll), and the deferral happens BEFORE
      // the lane admission, so the advisory lock is never contended.
      process.env.DISPATCH_REBASE_AGENTS = "local-coder, other-local";
      const row = rebaseRow();
      rowMocks(row);

      const body = await (await GET(request(exclusionUrl()), {
        params: Promise.resolve({ agentName: "example-agent" }),
      })).json();
      expect(body.shouldRun).toBe(false);
      expect(body.prFixItem).toBeUndefined();
      // Deferred before admission: no hand-out stamp, no transaction surface.
      expect(mocks.prFixUpdateMany).not.toHaveBeenCalled();
      expect(mocks.prFixTxSurfaces).toEqual([]);
      expect(row.agentHandouts).toEqual([]);
    });

    it("hands REBASE to an agent inside the configured local pool", async () => {
      process.env.DISPATCH_REBASE_AGENTS = "local-coder, Example-Agent";
      const row = rebaseRow();
      rowMocks(row);

      const body = await (await GET(request(capableExclusionUrl()), {
        params: Promise.resolve({ agentName: "example-agent" }),
      })).json();
      expect(body.type).toBe("followup-pr");
      expect(body.prFixItem.fixType).toBe("REBASE");
      expect(body.prFixItem.id).toBe(row.id);
      // The config gate precedes, not replaces, the serialized admission:
      // the hand-out still runs inside the advisory-lock transaction.
      expect(mocks.prFixTxSurfaces).toContain("findMany");
      expect(mocks.prFixTxSurfaces).toContain("updateMany");
    });

    it("#1701: hands REBASE to a dual-role agent that is not in the executor pool", async () => {
      // The dual-role companion is a lane-eligibility source of its own: a
      // name declared there receives REBASE hand-outs without being listed
      // in DISPATCH_REBASE_AGENTS — and without the dedicated-executor
      // claimant exclusion (the ownership suites cover the claimant side).
      process.env.DISPATCH_REBASE_DUAL_ROLE_AGENTS = "example-agent";
      const row = rebaseRow();
      rowMocks(row);

      const body = await (await GET(request(capableExclusionUrl()), {
        params: Promise.resolve({ agentName: "example-agent" }),
      })).json();
      expect(body.type).toBe("followup-pr");
      expect(body.prFixItem.fixType).toBe("REBASE");
      expect(body.prFixItem.id).toBe(row.id);
      // The hand-out still runs inside the serialized admission transaction.
      expect(mocks.prFixTxSurfaces).toContain("updateMany");
    });

    it("#1701: an agent in neither pool still defers the REBASE candidate", async () => {
      // Both pools declared, the polling agent in neither: fail-closed
      // stays intact — the candidate defers for an eligible poll.
      process.env.DISPATCH_REBASE_AGENTS = "local-coder";
      process.env.DISPATCH_REBASE_DUAL_ROLE_AGENTS = "dual-coder";
      const row = rebaseRow();
      rowMocks(row);

      const body = await (await GET(request(capableExclusionUrl()), {
        params: Promise.resolve({ agentName: "example-agent" }),
      })).json();
      expect(body.shouldRun).toBe(false);
      expect(body.prFixItem).toBeUndefined();
      expect(mocks.prFixUpdateMany).not.toHaveBeenCalled();
      expect(row.agentHandouts).toEqual([]);
    });

    it("still dispatches ordinary fix work for an agent outside the pool", async () => {
      // The pool gates the REBASE lane only: the same ineligible poll must
      // keep serving ordinary fix work and issue work.
      process.env.DISPATCH_REBASE_AGENTS = "local-coder";
      const rebase = rebaseRow();
      const fix = prFixRow(32);
      mocks.prFixFindMany.mockImplementation(async ({ where }: any = {}) =>
        where?.OR ? [rebase] : [rebase, fix]);
      mocks.prFixFindUnique.mockImplementation(async ({ where }: any) =>
        where.id === fix.id ? { ...fix } : where.id === rebase.id ? { ...rebase } : null);

      const body = await (await GET(request(exclusionUrl()), {
        params: Promise.resolve({ agentName: "example-agent" }),
      })).json();
      expect(body.type).toBe("followup-pr");
      expect(body.pullRequest.number).toBe(32);
    });

    it("empty pool value is fail-closed: no agent receives REBASE", async () => {
      process.env.DISPATCH_REBASE_AGENTS = "   ";
      const row = rebaseRow();
      rowMocks(row);

      const body = await (await GET(request(exclusionUrl()), {
        params: Promise.resolve({ agentName: "example-agent" }),
      })).json();
      expect(body.shouldRun).toBe(false);
      expect(mocks.prFixUpdateMany).not.toHaveBeenCalled();
      expect(row.agentHandouts).toEqual([]);
    });

    it("unset pool is fail-closed: REBASE defers while ordinary fix work still dispatches", async () => {
      // #1327's fail-closed default: with no operator-declared pool, NO
      // agent is eligible — an unset allowlist must not hand the local-only
      // lane to every polling agent. The ineligible poll still serves
      // ordinary fix work, and the REBASE item stays QUEUED (no hand-out
      // stamp; the next eligible poll retries it).
      delete process.env.DISPATCH_REBASE_AGENTS;
      const rebase = rebaseRow();
      const fix = prFixRow(32);
      mocks.prFixFindMany.mockImplementation(async ({ where }: any = {}) =>
        where?.OR ? [rebase] : [rebase, fix]);
      mocks.prFixFindUnique.mockImplementation(async ({ where }: any) =>
        where.id === fix.id ? { ...fix } : where.id === rebase.id ? { ...rebase } : null);

      const body = await (await GET(request(exclusionUrl()), {
        params: Promise.resolve({ agentName: "example-agent" }),
      })).json();
      expect(body.type).toBe("followup-pr");
      expect(body.pullRequest.number).toBe(32);
      // Only the ordinary fix row was stamped: the REBASE item keeps its
      // QUEUED state for the next eligible poll.
      expect(mocks.prFixUpdateMany).toHaveBeenCalled();
      expect(mocks.prFixUpdateMany.mock.calls.every(([args]) => args.where.id === fix.id)).toBe(true);
      expect(rebase.agentHandouts).toEqual([]);
    });

    it("a bare * value is the explicit unrestricted opt-in", async () => {
      // Debugging/backcompat hatch: `*` reopens the lane to every poller —
      // including an agent no named pool would admit — but only as the
      // entire value, and never by default.
      process.env.DISPATCH_REBASE_AGENTS = "*";
      const row = rebaseRow();
      rowMocks(row);

      const body = await (await GET(request(capableExclusionUrl()), {
        params: Promise.resolve({ agentName: "some-cloud-agent" }),
      })).json();
      expect(body.type).toBe("followup-pr");
      expect(body.prFixItem.fixType).toBe("REBASE");
      // The hand-out still runs inside the serialized admission transaction.
      expect(mocks.prFixTxSurfaces).toContain("updateMany");
    });

    it("a failed append leaves no lane stamp: the flipped row re-enters the REBASE gates (#1327)", async () => {
      // Regression: the dispatch stamp used to write `attemptType` BEFORE the
      // hand-out append, so a failed append left a stale same-generation lane
      // stamp. A row that then flipped to REBASE was trusted as its stale
      // lane, and the next poll bypassed the worker-pool and serialized
      // admission gates. The lane stamp now rides the append — atomic with
      // issuance, pinned to the row's type — so after a failed append the row
      // is laneless: the next poll re-derives REBASE from the row and
      // enforces the REBASE gates.
      const row: any = { ...prFixRow(33), type: "CI_FAILURE" };
      mocks.prFixFindMany.mockImplementation(async ({ where }: any = {}) =>
        where?.OR
          // The rebase concurrency gate read: only rows anchored to REBASE.
          ? [row].filter((r: any) => (r.attemptType ?? r.type) === "REBASE")
          : [row]);
      mocks.prFixFindUnique.mockImplementation(async ({ where }: any) =>
        (where.id === row.id ? { ...row } : null));

      // Poll 1 — ordinary lane: the dispatch stamp lands, the hand-out
      // append FAILS.
      let stampArgs: any;
      let appendArgs: any;
      mocks.prFixUpdateMany
        .mockImplementationOnce(async (args: any) => { stampArgs = args; return { count: 1 }; })
        .mockImplementationOnce(async (args: any) => { appendArgs = args; throw new Error("hand-out append failed"); });
      const first = await (await GET(request(exclusionUrl()), {
        params: Promise.resolve({ agentName: "example-agent" }),
      })).json();
      expect(first.prFixItem).toBeUndefined();
      // The stamp ran WITHOUT the lane: attemptType cannot become
      // authoritative before a hand-out exists.
      expect(stampArgs.data.attemptType).toBeUndefined();
      expect(stampArgs.data.dispatchedGeneration).toBe(row.generation);
      // The append carried the lane and the type pin, and failed.
      expect(appendArgs.data.attemptType).toBe("CI_FAILURE");
      expect(appendArgs.where.OR).toEqual([{ type: "CI_FAILURE" }, { attemptType: "CI_FAILURE" }]);

      // A concurrent same-generation re-observation flips the row to REBASE.
      row.type = "REBASE";

      // Poll 2a — an agent outside the pool is deferred BEFORE the admission
      // transaction: no gate read, no writes. (Poll 1's #1503 issuance-fence
      // surfaces remain in the log; slice past them.)
      process.env.DISPATCH_REBASE_AGENTS = "local-coder";
      mocks.prFixUpdateMany.mockClear();
      const surfacesBeforeDeferred = mocks.prFixTxSurfaces.length;
      const deferred = await (await GET(request(capableExclusionUrl()), {
        params: Promise.resolve({ agentName: "example-agent" }),
      })).json();
      expect(deferred.prFixItem).toBeUndefined();
      expect(mocks.prFixUpdateMany).not.toHaveBeenCalled();
      expect(mocks.prFixTxSurfaces.slice(surfacesBeforeDeferred)).toEqual([]);

      // Poll 2b — a pool-eligible poll re-derives the lane from the flipped
      // row and enforces the serialized admission: the gate read and the
      // hand-out write (carrying the lane stamp) run inside the advisory-lock
      // transaction, shipping REBASE.
      process.env.DISPATCH_REBASE_AGENTS = "example-agent";
      const surfacesBefore = mocks.prFixTxSurfaces.length;
      const second = await (await GET(request(capableExclusionUrl()), {
        params: Promise.resolve({ agentName: "example-agent" }),
      })).json();
      expect(second.type).toBe("followup-pr");
      expect(second.prFixItem.fixType).toBe("REBASE");
      const surfaces = mocks.prFixTxSurfaces.slice(surfacesBefore);
      expect(surfaces).toContain("findMany");
      expect(surfaces).toContain("updateMany");
      // The lane stamp rode the issuance, pinned to the flipped row's type.
      const issued: any = mocks.prFixUpdateMany.mock.calls
        .map(([args]: any) => args)
        .find((args: any) => Array.isArray(args.data?.agentHandouts?.push));
      expect(issued.data.attemptType).toBe("REBASE");
      expect(issued.where.OR).toEqual([{ type: "REBASE" }, { attemptType: "REBASE" }]);
    });
  });

  it("defers REBASE hand-outs while any rebase hand-out is live (concurrency 1, #1327)", async () => {
    // `live` is a REBASE already handed out (live hand-out record, still
    // QUEUED); `waiting` is the next DIRTY PR. Neither may be handed out:
    // `waiting` because the lane is busy, `live` because a second hand-out
    // would put two force-with-lease pushes on one branch.
    const live = { ...prFixRow(21, 2), type: "REBASE", agentHandouts: ["other-agent@2"], dispatchedAt: new Date() };
    const waiting = { ...prFixRow(22), type: "REBASE" };
    mocks.prFixFindMany.mockImplementation(async ({ where }: any = {}) =>
      where?.OR
        ? [live, waiting].filter((r: any) => r.type === "REBASE" || r.attemptType === "REBASE")
        : [live, waiting].filter((r) => r.status === "QUEUED"));
    mocks.prFixFindUnique.mockImplementation(async ({ where }: any) =>
      (where.id === waiting.id ? waiting : live));
    const body = await (await GET(request(exclusionUrl()), {
      params: Promise.resolve({ agentName: "example-agent" }),
    })).json();
    expect(body.shouldRun).toBe(false);
    // Deferred, not dispatched: no hand-out stamp on either item.
    expect(mocks.prFixUpdateMany).not.toHaveBeenCalled();
    expect(live.agentHandouts).toEqual(["other-agent@2"]);
    expect(waiting.agentHandouts).toEqual([]);
  });

  it("an acknowledged REBASE hand-out gates the lane however stale it is (#1327, #1211)", async () => {
    // #1211: an acknowledged hand-out is never reclaimed — the worker
    // durably owns its generation — so it gates the lane until it settles.
    // The old gate freed the lane once `dispatchedAt` passed the hand-out
    // timeout, letting a second hand-out (a second `--force-with-lease`
    // push on one branch) issue under a still-live first attempt.
    const live = {
      ...prFixRow(21, 2), type: "REBASE",
      agentHandouts: ["other-agent@2"], handoutAcks: ["other-agent@2"],
      dispatchedAt: new Date(Date.now() - 2 * 60 * 60 * 1000),
    };
    const waiting = { ...prFixRow(22), type: "REBASE" };
    mocks.prFixFindMany.mockImplementation(async ({ where }: any = {}) =>
      where?.OR
        ? [live, waiting].filter((r: any) => r.type === "REBASE" || r.attemptType === "REBASE")
        : [live, waiting].filter((r) => r.status === "QUEUED"));
    mocks.prFixFindUnique.mockImplementation(async ({ where }: any) =>
      (where.id === waiting.id ? waiting : live));

    const body = await (await GET(request(exclusionUrl()), {
      params: Promise.resolve({ agentName: "example-agent" }),
    })).json();
    expect(body.shouldRun).toBe(false);
    expect(body.prFixItem).toBeUndefined();
    // No second hand-out was stamped while the acknowledged attempt is live.
    expect(mocks.prFixUpdateMany).not.toHaveBeenCalled();
    expect(live.agentHandouts).toEqual(["other-agent@2"]);
  });

  it("a stale unacknowledged REBASE frees the lane only once the reclaim sweep clears it (#1327, #1211)", async () => {
    // The hand-out timeout bounds the reclaim sweep's staleness population,
    // not the gate: a stale unacknowledged hand-out keeps gating PAST the
    // timeout, and the lane re-opens only through the sweep's committed
    // reclaim — the generation bump that clears the hand-out state
    // (exercised for real against the lib in pr-fix-queue.test.ts).
    const stale: any = {
      ...prFixRow(23), type: "REBASE",
      agentHandouts: ["other-agent@2"],
      dispatchedGeneration: 2,
      dispatchedAt: new Date(Date.now() - 2 * 60 * 60 * 1000),
    };
    mocks.prFixFindMany.mockImplementation(async ({ where }: any = {}) =>
      where?.OR
        ? [stale].filter((r: any) => r.type === "REBASE" || r.attemptType === "REBASE")
        : [stale].filter((r) => r.status === "QUEUED"));
    mocks.prFixFindUnique.mockImplementation(async ({ where }: any) =>
      (where.id === stale.id ? { ...stale } : null));

    const blocked = await (await GET(request(capableExclusionUrl()), {
      params: Promise.resolve({ agentName: "example-agent" }),
    })).json();
    expect(blocked.prFixItem).toBeUndefined();
    // Still gated past the timeout: no hand-out was stamped.
    expect(mocks.prFixUpdateMany).not.toHaveBeenCalled();

    // The reclaim sweep's committed effect: generation bump + cleared
    // hand-out state (agentHandouts/acks/receipts, dispatched stamps,
    // attemptType).
    stale.generation += 1;
    stale.agentHandouts = [];
    stale.dispatchedGeneration = null;
    stale.dispatchedAt = null;
    stale.attemptType = null;

    const surfacesBefore = mocks.prFixTxSurfaces.length;
    const body = await (await GET(request(capableExclusionUrl()), {
      params: Promise.resolve({ agentName: "example-agent" }),
    })).json();
    expect(body.type).toBe("followup-pr");
    expect(body.prFixItem.fixType).toBe("REBASE");
    // The re-issued hand-out ran inside the serialized admission transaction.
    const surfaces = mocks.prFixTxSurfaces.slice(surfacesBefore);
    expect(surfaces).toContain("findMany");
    expect(surfaces).toContain("updateMany");
  });

  it("defers a REBASE hand-out when the admission transaction fails (fail closed, #1327 review)", async () => {
    // The advisory lock could not be taken (lock_timeout, aborted
    // transaction). The lane is concurrency 1, so the hand-out must be
    // DEFERRED: the removed fallback ran an unlocked check-then-write, which
    // let two concurrent polls both see an idle lane and both issue a REBASE
    // task. Deferral costs one poll; the fan-out costs two
    // `--force-with-lease` pushes on one branch.
    const row = { ...prFixRow(24), type: "REBASE", reason: "Mechanical rebase: PR dirty against base (#1327)" };
    mocks.prFixFindMany.mockImplementation(async ({ where }: any = {}) =>
      where?.OR ? [row] : [row]);
    mocks.prFixFindUnique.mockImplementation(async ({ where }: any) =>
      (where.id === row.id ? { ...row } : null));
    mocks.prFixTransactionError = new Error("canceling statement due to lock timeout");

    const body = await (await GET(request(exclusionUrl()), {
      params: Promise.resolve({ agentName: "example-agent" }),
    })).json();
    expect(body.shouldRun).toBe(false);
    // Deferred, not dispatched: no hand-out stamp on the item.
    expect(mocks.prFixUpdateMany).not.toHaveBeenCalled();
  });

  it("defers a REBASE hand-out when the gate read fails inside the admission (fail closed, #1327 review)", async () => {
    // One level deeper than the transaction-failure case: the transaction
    // runs and the advisory lock is taken, but the gate read itself throws
    // inside the serialized window. The failure must propagate to the same
    // fail-closed deferral — never a dispatch without the gate (the removed
    // fallback's behavior) and no hand-out write of any kind.
    const row = { ...prFixRow(24), type: "REBASE", reason: "Mechanical rebase: PR dirty against base (#1327)" };
    mocks.prFixFindMany.mockImplementation(async ({ where }: any = {}) => {
      if (where?.OR) throw new Error("gate read unavailable");
      return [row];
    });
    mocks.prFixFindUnique.mockImplementation(async ({ where }: any) =>
      (where.id === row.id ? { ...row } : null));

    const response = await GET(request(exclusionUrl()), {
      params: Promise.resolve({ agentName: "example-agent" }),
    });
    // The poll stays healthy (no 500); the candidate is deferred.
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.shouldRun).toBe(false);
    expect(body.prFixItem).toBeUndefined();
    expect(mocks.prFixUpdateMany).not.toHaveBeenCalled();
    expect(row.agentHandouts).toEqual([]);
  });

  it("still dispatches ordinary fix work when the rebase admission fails (#1327 review)", async () => {
    // The fail-closed deferral is REBASE-only: ordinary fix work never takes
    // the lane lock, so a failing REBASE admission must not strand it.
    const rebase = { ...prFixRow(25), type: "REBASE" };
    const fix = { ...prFixRow(26) };
    mocks.prFixFindMany.mockImplementation(async ({ where }: any = {}) =>
      where?.OR ? [rebase] : [rebase, fix]);
    mocks.prFixFindUnique.mockImplementation(async ({ where }: any) =>
      where.id === fix.id ? { ...fix } : where.id === rebase.id ? { ...rebase } : null);
    mocks.prFixTransactionError = new Error("canceling statement due to lock timeout");

    const body = await (await GET(request(capableExclusionUrl()), {
      params: Promise.resolve({ agentName: "example-agent" }),
    })).json();
    expect(body.type).toBe("followup-pr");
    expect(body.pullRequest.number).toBe(26);
  });

  it("writes a REBASE hand-out inside the admission transaction (#1327 review)", async () => {
    // The concurrency-1 gate only holds if the gate read AND the hand-out
    // write commit together, inside the advisory-locked transaction. If the
    // hand-out escaped to the module client it would be an unlocked write
    // next to a locked read — the check-then-write the lane forbids.
    const row = { ...prFixRow(27), type: "REBASE", reason: "Mechanical rebase: PR dirty against base (#1327)" };
    mocks.prFixFindMany.mockImplementation(async ({ where }: any = {}) =>
      where?.OR ? [row] : [row]);
    mocks.prFixFindUnique.mockImplementation(async ({ where }: any) =>
      (where.id === row.id ? { ...row } : null));

    const body = await (await GET(request(capableExclusionUrl()), {
      params: Promise.resolve({ agentName: "example-agent" }),
    })).json();
    expect(body.type).toBe("followup-pr");
    // The dispatch stamp and the hand-out push both ran on the transaction
    // client.
    expect(mocks.prFixTxSurfaces.filter((s) => s === "updateMany").length).toBeGreaterThanOrEqual(2);
    expect(mocks.prFixTxSurfaces).toContain("findMany");
    expect(mocks.prFixTxSurfaces).toContain("findUnique");
  });

  it("keeps ordinary fix hand-outs off the REBASE admission transaction (#1327 review)", async () => {
    // Ordinary fix work never takes the rebase lane lock. Since #1503 it
    // DOES run inside its own issuance fence (serializable transaction around
    // the escalation classification + hand-out), but that fence never reads
    // the rebase concurrency gate (`findMany`, the in-flight hand-out probe)
    // — the lane-lock signature read — and never touches $executeRaw. The
    // hand-out itself still dispatches.
    const fix = { ...prFixRow(28) };
    mocks.prFixFindMany.mockImplementation(async ({ where }: any) =>
      where?.OR ? [] : [fix]);
    mocks.prFixFindUnique.mockImplementation(async ({ where }: any) =>
      (where.id === fix.id ? { ...fix } : null));

    const body = await (await GET(request(exclusionUrl()), {
      params: Promise.resolve({ agentName: "example-agent" }),
    })).json();
    expect(body.type).toBe("followup-pr");
    // Its OWN #1503 fence ran (stamp + append on the tx surface)...
    expect(mocks.prFixTxSurfaces).toContain("findUnique");
    expect(mocks.prFixTxSurfaces).toContain("updateMany");
    // ...but the REBASE admission's lane lock ($executeRaw advisory lock) and
    // its concurrency gate read never did: the #1503 fence is a plain
    // locking-read transaction, not the advisory-lock boundary.
    expect(mocks.prFixTxSurfaces).not.toContain("findMany");
    expect(mocks.prFixTxSurfaces).not.toContain("executeRaw");
  });

  it("retries a deferred REBASE hand-out on the next poll (#1327 review)", async () => {
    // Fail-closed defers, it does not strand: a transient admission failure
    // must leave the item QUEUED and the next poll must hand it out.
    const row = { ...prFixRow(29), type: "REBASE", reason: "Mechanical rebase: PR dirty against base (#1327)" };
    mocks.prFixFindMany.mockImplementation(async ({ where }: any = {}) =>
      where?.OR ? [row] : [row]);
    mocks.prFixFindUnique.mockImplementation(async ({ where }: any) =>
      (where.id === row.id ? { ...row } : null));
    mocks.prFixTransactionError = new Error("canceling statement due to lock timeout");

    const deferred = await (await GET(request(capableExclusionUrl()), {
      params: Promise.resolve({ agentName: "example-agent" }),
    })).json();
    expect(deferred.shouldRun).toBe(false);

    // The lane recovers on the next poll: the lock is free again.
    mocks.prFixTransactionError = null;
    const retried = await (await GET(request(capableExclusionUrl()), {
      params: Promise.resolve({ agentName: "example-agent" }),
    })).json();
    expect(retried.type).toBe("followup-pr");
    expect(retried.prFixItem.fixType).toBe("REBASE");
  });

  it("dispatches ordinary fix work while a rebase hand-out is live (#1327)", async () => {
    // The concurrency-1 gate is REBASE-only: OTHER fix work is unaffected.
    const live = { ...prFixRow(21, 2), type: "REBASE", agentHandouts: ["other-agent@2"], dispatchedAt: new Date() };
    const fix = prFixRow(23);
    mocks.prFixFindMany.mockImplementation(async ({ where }: any = {}) =>
      where?.OR
        ? [live].filter((r: any) => r.type === "REBASE" || r.attemptType === "REBASE")
        : [live, fix].filter((r) => r.status === "QUEUED"));
    mocks.prFixFindUnique.mockImplementation(async ({ where }: any) =>
      (where.id === fix.id ? fix : live));
    const body = await (await GET(request(exclusionUrl()), {
      params: Promise.resolve({ agentName: "example-agent" }),
    })).json();
    expect(body.type).toBe("followup-pr");
    expect(body.pullRequest.number).toBe(23);
  });

  it("gates a REBASE-dispatched row whose type flipped to OTHER while its hand-out is live (#1327 review)", async () => {
    // Self-live case on the DISPATCHED lane: the row was handed out as
    // REBASE and a re-observation flipped the mutable `type` to OTHER. A
    // second hand-out would still put two `--force-with-lease` pushes on
    // one branch, so the concurrency gate must defer it.
    const row = { ...prFixRow(33), type: "OTHER", attemptType: "REBASE", agentHandouts: ["other-agent@1"], dispatchedAt: new Date() };
    mocks.prFixFindMany.mockImplementation(async ({ where }: any = {}) =>
      where?.OR
        ? [row].filter((r: any) => (r.attemptType ?? r.type) === "REBASE")
        : [row].filter((r: any) => r.status === "QUEUED"));
    mocks.prFixFindUnique.mockImplementation(async ({ where }: any) =>
      (where.id === row.id ? { ...row } : null));
    const body = await (await GET(request(exclusionUrl()), {
      params: Promise.resolve({ agentName: "example-agent" }),
    })).json();
    expect(body.shouldRun).toBe(false);
    expect(mocks.prFixUpdateMany).not.toHaveBeenCalled();
  });

  it("ships the persisted dispatched lane when the row type flipped to REBASE mid-attempt (#1327 review)", async () => {
    // The row was DISPATCHED as an ordinary fix (attemptType stamped at the
    // first hand-out); a re-observation flipped the mutable `type` to REBASE.
    // The task must carry the lane the server will settle against
    // (`attemptType ?? type`), not the mutable row type.
    const row = { ...prFixRow(31), type: "REBASE", attemptType: "CI_FAILURE" };
    mocks.prFixFindMany.mockImplementation(async ({ where }: any = {}) =>
      where?.OR
        // The concurrency gate keys on the dispatched lane: this row is not
        // a live REBASE, so it must not gate itself.
        ? [row].filter((r: any) => (r.attemptType ?? r.type) === "REBASE" && (r.agentHandouts ?? []).length > 0)
        : [row].filter((r: any) => r.status === "QUEUED"));
    mocks.prFixFindUnique.mockImplementation(async ({ where }: any) =>
      (where.id === row.id ? { ...row } : null));
    const body = await (await GET(request(exclusionUrl()), {
      params: Promise.resolve({ agentName: "example-agent" }),
    })).json();
    expect(body.type).toBe("followup-pr");
    expect(body.prFixItem.fixType).toBe("CI_FAILURE");
  });

  it("ships the persisted REBASE dispatched lane after a mid-attempt flip away from REBASE (#1327 review)", async () => {
    // Mirror direction: dispatched as REBASE, the row's mutable `type` has
    // since flipped to OTHER. The worker must still see REBASE — settlement
    // will bound this attempt on the rebase lane (terminal PARKED on
    // failure), and a payload claiming OTHER would promise the generic
    // retry ladder the rebase lane deliberately does not get.
    const row = { ...prFixRow(32), type: "OTHER", attemptType: "REBASE" };
    mocks.prFixFindMany.mockImplementation(async ({ where }: any = {}) =>
      where?.OR
        ? [row].filter((r: any) => (r.attemptType ?? r.type) === "REBASE" && (r.agentHandouts ?? []).length > 0)
        : [row].filter((r: any) => r.status === "QUEUED"));
    mocks.prFixFindUnique.mockImplementation(async ({ where }: any) =>
      (where.id === row.id ? { ...row } : null));
    const body = await (await GET(request(capableExclusionUrl()), {
      params: Promise.resolve({ agentName: "example-agent" }),
    })).json();
    expect(body.type).toBe("followup-pr");
    expect(body.prFixItem.fixType).toBe("REBASE");
  });

  it("skips linked generation 1 before materialization or GitHub reads", async () => {
    mocks.issueFindMany.mockResolvedValue([linkedIssue(42, 12), independentIssue(99)]);
    const body = await (await GET(request(exclusionUrl(["org/repo#12@1"])), {
      params: Promise.resolve({ agentName: "example-agent" }),
    })).json();
    expect(body.type).toBe("implement");
    expect(body.issue.number).toBe(99);
    expect(body.prFixExclusions.skipped[0].phase).toBe("linked");
    expect(mocks.prFixCreate).not.toHaveBeenCalled();
    expect(mocks.prFixHistoryCreate).not.toHaveBeenCalled();
    expect(mocks.fetchPullRequestLabels).not.toHaveBeenCalled();
    expect(mocks.fetchPullRequestHeadSha).not.toHaveBeenCalled();
    expect(mocks.prFixUpdateMany).not.toHaveBeenCalled();
  });

  it.each(["BLOCKED", "FIXED", "QUEUED"])("preserves retained %s ownership and skips to independent work", async (status) => {
    const row = { ...prFixRow(), issue: 42, status };
    mocks.linkedRows = [row];
    mocks.issueFindMany.mockResolvedValue([linkedIssue(42, 12), independentIssue(99)]);
    const body = await (await GET(request(exclusionUrl()), {
      params: Promise.resolve({ agentName: "example-agent" }),
    })).json();
    expect(body.type).toBe("implement");
    expect(body.issue.number).toBe(99);
    expect(body.prFixExclusions.skipped[0].phase).toBe(status);
    expect(row.status).toBe(status);
    expect(mocks.prFixUpdateMany).not.toHaveBeenCalled();
    expect(mocks.prFixCreate).not.toHaveBeenCalled();
  });

  it("distinguishes exclusion idle from genuinely empty work", async () => {
    mocks.prFixFindMany.mockResolvedValue([prFixRow()]);
    const body = await (await GET(request(exclusionUrl()), {
      params: Promise.resolve({ agentName: "example-agent" }),
    })).json();
    expect(body.shouldRun).toBe(false);
    expect(body.reason).toContain("client exclusion");
    expect(body.prFixExclusions.skipped).toHaveLength(1);
    expect(mocks.prFixUpdateMany).not.toHaveBeenCalled();
  });

  it("does not stamp an excluded generation discovered during confirmation", async () => {
    const row = prFixRow(12, 1);
    mocks.prFixFindMany.mockResolvedValue([row]);
    mocks.prFixFindUnique.mockResolvedValue({ ...row, generation: 2 });
    const body = await (await GET(request(exclusionUrl()), {
      params: Promise.resolve({ agentName: "example-agent" }),
    })).json();
    expect(body.shouldRun).toBe(false);
    expect(mocks.prFixUpdateMany).toHaveBeenCalledTimes(1);
    expect(mocks.prFixUpdateMany.mock.calls[0][0].where.generation).toBe(1);
    expect(body.prFixExclusions.skipped[0].generation).toBe(2);
  });

  it("fences concurrent polls for the same agent and generation", async () => {
    const row = prFixRow();
    mocks.prFixFindMany.mockResolvedValue([row]);
    mocks.prFixFindUnique.mockResolvedValue(row);
    let claimed = false;
    mocks.prFixUpdateMany.mockImplementation(async ({ where }: any) => {
      if (!where.NOT) return { count: 1 };
      if (claimed) return { count: 0 };
      claimed = true;
      return { count: 1 };
    });
    const poll = () => GET(request(exclusionUrl([])), {
      params: Promise.resolve({ agentName: "example-agent" }),
    }).then((response) => response.json());
    const bodies = await Promise.all([poll(), poll()]);
    expect(bodies.filter((body) => body.type === "followup-pr")).toHaveLength(1);
    expect(bodies.filter((body) => body.type === "idle")).toHaveLength(1);
  });

  it("keeps auth and lane validation with exclusions", async () => {
    const unauthorized = await GET(request(exclusionUrl(), "example-agent", false), {
      params: Promise.resolve({ agentName: "example-agent" }),
    });
    expect(unauthorized.status).toBe(401);
    const wrongAgent = await GET(authedRequest(`http://localhost${exclusionUrl()}`, { token: "bound-token" }), {
      params: Promise.resolve({ agentName: "example-agent" }),
    });
    expect(wrongAgent.status).toBe(403);
    expect(mocks.issueFindMany).not.toHaveBeenCalled();
    const invalidLane = await GET(request(exclusionUrl().replace("lane=local", "lane=not-configured")), {
      params: Promise.resolve({ agentName: "example-agent" }),
    });
    expect(invalidLane.status).toBe(400);
    expect(mocks.prFixUpdateMany).not.toHaveBeenCalled();
  });

  it("preserves old-client response shape", async () => {
    const body = await (await GET(request("/api/agents/example-agent/next-task"), {
      params: Promise.resolve({ agentName: "example-agent" }),
    })).json();
    expect(body.prFixExclusions).toBeUndefined();
  });

  it("rejects bounded-contract violations before reads or writes", async () => {
    const urls = [
      exclusionUrl(Array.from({ length: 33 }, (_, i) => `org/repo#${i + 1}@1`)),
      exclusionUrl(["a".repeat(301)]),
      exclusionUrl(["org/repo#9007199254740992@1"]),
      exclusionUrl(["org/re po#12@2"]),
      exclusionUrl() + "&exclude_pr_fix_version=1",
    ];
    for (const url of urls) {
      const response = await GET(request(url), { params: Promise.resolve({ agentName: "example-agent" }) });
      expect(response.status).toBe(400);
    }
    expect(mocks.issueFindMany).not.toHaveBeenCalled();
    expect(mocks.prFixUpdateMany).not.toHaveBeenCalled();
  });

  it("skips only the exactly excluded PR-fix generation and reports it", async () => {
    const excludedItem = {
      id: "prfix-1", repo: "Org/Repo", pr: 12, issue: null, branch: "fix/x",
      url: "https://github.com/Org/Repo/pull/12", title: "Excluded fix", lane: "NORMAL",
      status: "QUEUED", reason: "review requested changes", feedback: [],
      evidenceKeys: [], author: "bot", generation: 2,
    };
    mocks.prFixFindMany.mockResolvedValue([excludedItem]);
    mocks.issueFindMany.mockResolvedValue([independentIssue(99)]);

    const res = await GET(
      request("/api/agents/example-agent/next-task?lane=local&exclude_pr_fix_version=1&exclude_pr_fix=org%2Frepo%2312%402"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.type).toBe("implement");
    expect(body.issue.number).toBe(99);
    expect(body.prFixExclusions).toEqual({
      version: 1,
      skipped: [{ repoFullName: "org/repo", pullRequestNumber: 12, generation: 2, phase: "QUEUED", reason: "client-excluded" }],
    });
    expect(mocks.prFixUpdateMany).not.toHaveBeenCalled();
  });

  it("does not exclude a different generation of the same PR", async () => {
    mocks.prFixFindMany.mockResolvedValue([{
      id: "prfix-1", repo: "org/repo", pr: 12, issue: null, branch: "fix/x",
      url: "https://github.com/org/repo/pull/12", title: "Fix", lane: "NORMAL",
      status: "QUEUED", reason: "review requested changes", feedback: [],
      evidenceKeys: [], author: "bot", generation: 3,
    }]);

    const res = await GET(
      request("/api/agents/example-agent/next-task?lane=local&exclude_pr_fix_version=1&exclude_pr_fix=org%2Frepo%2312%402"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );

    const body = await res.json();
    expect(body.type).toBe("followup-pr");
    expect(body.prFixItem).toMatchObject({ id: "prfix-1", generation: 3 });
    expect(body.prFixExclusions).toEqual({ version: 1, skipped: [] });
  });

  beforeEach(() => {
    delete process.env.DISPATCH_AUTH_MODE;
    // The REBASE lane mechanic tests dispatch to `example-agent`; the
    // operator pool itself is pinned per-test in the rebase-worker-pool
    // describe. Unset/empty admits nobody, so the mechanic tests declare a
    // pool containing their agent and afterEach clears it again.
    process.env.DISPATCH_REBASE_AGENTS = "example-agent";
    resetAuthCaches();
    vi.clearAllMocks();
    mocks.prFixFindMany.mockResolvedValue([]);
    mocks.linkedRows = [];
    mocks.prFixTransactionError = null;
    mocks.prFixTxSurfaces = [];
    mocks.prFixFindUniqueByRepo.mockImplementation(async ({ where }: any) => {
      const rows = [...mocks.linkedRows, ...(await mocks.prFixFindMany())];
      return rows.find((row: any) => row.repo === where.repo_pr.repo && row.pr === where.repo_pr.pr) ?? null;
    });
    mocks.fetchPullRequestLabels.mockResolvedValue([]);
    mocks.fetchPullRequestHeadSha.mockResolvedValue(null);
    mocks.prFixCreate.mockImplementation(async ({ data }: any) => {
      const item = { id: "linked-prfix", generation: 1, status: "QUEUED", agentHandouts: [], ...data };
      mocks.linkedRows.push(item);
      return item;
    });
    mocks.prFixHistoryCreate.mockResolvedValue({});
    // Default re-read mirrors production: the row read back after the stamp
    // is the same live row listQueuedPrFixItems served. Stateful tests
    // override this with their own implementation.
    mocks.prFixFindUnique.mockImplementation(async () => {
      const items = await mocks.prFixFindMany();
      const first = items[0];
      return first
        ? { reason: first.reason, feedback: first.feedback, generation: first.generation, status: first.status, lane: first.lane, agentHandouts: first.agentHandouts, attemptType: first.attemptType, type: first.type }
        : null;
    });
    mocks.prFixUpdateMany.mockResolvedValue({ count: 1 });
    mocks.issueFindMany.mockResolvedValue([]);
    // #1503: no linked issue resolves as escalation-classified unless a test
    // opts in (keeps the hand-out gate inert for pre-existing fixtures).
    // #1569: the CLAIMANT-FACT read (select: id/labels) is a different
    // question — it must see the real issue row, so the linked issue's
    // ownership evidence is available. Serve the row the route already read
    // for that issue number; the lane read (select: currentLane) keeps the
    // scripted "no row" answer.
    mocks.issueFindFirst.mockImplementation(async ({ where, select }: any = {}) => {
      if (select?.id === undefined && select?.labels === undefined) return null;
      const rows = (await mocks.issueFindMany()) ?? [];
      return rows.find((row: any) => row.number === where?.number) ?? null;
    });
    // #1503 review: the fence's locked parent read defaults to "no linked
    // issue row" (definitive NOT_ESCALATED) unless a test scripts it.
    mocks.issueFindFirstLocked.mockResolvedValue(null);
    mocks.findLeasedIssueIds.mockResolvedValue([]);
  });

  afterEach(() => {
    delete process.env.DISPATCH_REBASE_AGENTS;
  });

  it("returns idle when the queue is empty", async () => {
    const res = await GET(
      request("/api/agents/example-agent/next-task"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.type).toBe("idle");
    expect(body.shouldRun).toBe(false);
    expect(body.reason).toBe("No work available");
  });

  it("returns idle when queue is empty (not an array)", async () => {
    const res = await GET(
      request("/api/agents/example-agent/next-task"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );

    const body = await res.json();
    expect(Array.isArray(body)).toBe(false);
  });

  it("returns one implement task for a normal issue", async () => {
    mocks.issueFindMany.mockResolvedValue([
      {
        id: "issue-1",
        number: 42,
        title: "Fix login bug",
        url: "https://github.com/org/repo/issues/42",
        labels: ["priority/p0", "status/ready"],
        currentLane: "local",
        decomposed: false,
        repository: { fullName: "org/repo" },
      },
    ]);

    const res = await GET(
      request("/api/agents/example-agent/next-task?lane=local"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.type).toBe("implement");
    expect(body.shouldRun).toBe(true);
    expect(body.agentName).toBe("example-agent");
    expect(body.issue.number).toBe(42);
    expect(body.issue.title).toBe("Fix login bug");
    expect(body.issue.repoFullName).toBe("org/repo");
    expect(body.issue.url).toBe("https://github.com/org/repo/issues/42");
  });

  it("returns exactly one task, not an array", async () => {
    mocks.issueFindMany.mockResolvedValue([
      {
        id: "issue-1",
        number: 42,
        title: "First issue",
        url: "https://github.com/org/repo/issues/42",
        labels: ["priority/p0", "status/ready"],
        currentLane: "local",
        decomposed: false,
        repository: { fullName: "org/repo" },
      },
      {
        id: "issue-2",
        number: 43,
        title: "Second issue",
        url: "https://github.com/org/repo/issues/43",
        labels: ["priority/p1", "status/ready"],
        currentLane: "local",
        decomposed: false,
        repository: { fullName: "org/repo" },
      },
    ]);

    const res = await GET(
      request("/api/agents/example-agent/next-task?lane=local"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );

    const body = await res.json();
    expect(Array.isArray(body)).toBe(false);
    expect(body.type).toBe("implement");
  });

  it("returns followup-pr task when a PR-fix item is ahead of issue work", async () => {
    mocks.prFixFindMany.mockResolvedValue([
      {
        id: "prfix-1",
        repo: "org/repo",
        pr: 12,
        issue: 67,
        branch: "fix/issue-67",
        url: "https://github.com/org/repo/pull/12",
        title: "Fix issue 67",
        lane: "NORMAL",
        status: "QUEUED",
        reason: "review changes requested",
        feedback: ["please update tests"],
        evidenceKeys: ["review:1"],
        author: "itsmiso-ai",
        generation: 1,
        queuedAt: new Date("2026-01-01T00:00:00Z"),
        updatedAt: new Date("2026-01-01T00:00:00Z"),
      },
    ]);
    mocks.issueFindMany.mockResolvedValue([
      {
        id: "issue-1",
        number: 99,
        title: "Regular issue",
        url: "https://github.com/org/repo/issues/99",
        labels: ["priority/p0", "status/ready"],
        currentLane: "local",
        decomposed: false,
        repository: { fullName: "org/repo" },
      },
    ]);

    const res = await GET(
      request("/api/agents/example-agent/next-task?lane=local"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.type).toBe("followup-pr");
    expect(body.shouldRun).toBe(true);
    expect(body.agentName).toBe("example-agent");
    expect(body.pullRequest.repoFullName).toBe("org/repo");
    expect(body.pullRequest.number).toBe(12);
    expect(body.pullRequest.url).toBe("https://github.com/org/repo/pull/12");
    expect(body.prFixItem).toMatchObject({
      id: "prfix-1",
      generation: 1,
    });
    expect(Array.isArray(body.reasons)).toBe(true);
  });

  it("serves distinct (id, generation) identities across a requeue of the same PR", async () => {
    // The route is a read over the persisted queue row; a requeue bumps the
    // row's generation without changing its id. First attempt:
    const item = {
      id: "prfix-1",
      repo: "org/repo",
      pr: 12,
      issue: null,
      branch: "fix/something",
      url: "https://github.com/org/repo/pull/12",
      title: "Fix something",
      lane: "NORMAL",
      status: "QUEUED",
      reason: "review changes requested",
      feedback: ["please update tests"],
      evidenceKeys: ["review:1"],
      author: "bot",
      generation: 1,
      queuedAt: new Date("2026-01-01T00:00:00Z"),
      updatedAt: new Date("2026-01-01T00:00:00Z"),
    };
    mocks.prFixFindMany.mockResolvedValue([item]);

    const first = await GET(
      request("/api/agents/example-agent/next-task?lane=local"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );
    const firstBody = await first.json();
    expect(firstBody.prFixItem).toMatchObject({ id: "prfix-1", generation: 1 });

    // Same queue row after an explicit requeue — same id, bumped generation.
    item.generation = 2;
    const second = await GET(
      request("/api/agents/example-agent/next-task?lane=local"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );
    const secondBody = await second.json();
    expect(secondBody.type).toBe("followup-pr");
    expect(secondBody.prFixItem).toMatchObject({ id: "prfix-1", generation: 2 });
    expect(secondBody.prFixItem.id).toBe(firstBody.prFixItem.id);
  });

  it("withholds future external waits and lazily hands out due retries at a new generation (#1231)", async () => {
    const client = makeQueueStore();
    mocks.prFixFindMany.mockImplementation(async ({ where }: any = {}) =>
      client.prFixQueueItem.findMany({ where }),
    );
    mocks.prFixFindUnique.mockImplementation(async ({ where }: any) =>
      client.items.find((row: any) => row.id === where.id) ?? null,
    );
    mocks.prFixUpdateMany.mockImplementation(async ({ where, data }: any) => {
      const row = client.items.find((candidate: any) =>
        candidate.id === where.id && candidate.generation === where.generation &&
        (where.status === undefined || candidate.status === where.status) &&
        (where.retryAt === undefined || candidate.retryAt?.getTime() === where.retryAt.getTime()) &&
        (!where.OR || matchesOrConditions(candidate, where.OR)),
      );
      if (!row) return { count: 0 };
      const patch: Record<string, any> = { ...data };
      for (const [key, value] of Object.entries(patch)) {
        if (value && typeof value === "object" && Array.isArray((value as any).push)) {
          patch[key] = [...(row[key] ?? []), ...(value as any).push];
        } else if (value && typeof value === "object" && typeof (value as any).increment === "number") {
          patch[key] = (row[key] ?? 0) + (value as any).increment;
        }
      }
      Object.assign(row, patch);
      return { count: 1 };
    });
    const item = await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 123, lane: "NORMAL", reason: "review changes requested",
      feedback: "please update tests", evidenceKey: "review:123",
      // #1569: no linked issue, so the PR author is the claimant source. A row
      // with no resolvable claimant is refused at the hand-out boundary.
      author: "pr-author",
    });
    await markPrFixItem(client, {
      repo: "org/repo", pr: 123, status: "WAITING_EXTERNAL",
      expectedGeneration: item.generation, note: "waiting on prerequisite",
      externalWait: { kind: "upstream_pr", ref: "org/deps#7", evidence: "upstream PR open", trigger: { kind: "merged" } },
    });
    const waiting = client.items[0];
    const issuedGeneration = waiting.generation;
    expect(waiting.retryAt.getTime()).toBeGreaterThan(Date.now());

    const poll = async () => GET(
      request("/api/agents/example-agent/next-task"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );
    const early = await poll();
    expect((await early.json()).type).toBe("idle");
    expect(waiting.status).toBe("WAITING_EXTERNAL");

    waiting.retryAt = new Date(Date.now() - 1_000);
    const due = await poll();
    const body = await due.json();
    expect(body.type).toBe("followup-pr");
    expect(body.prFixItem).toMatchObject({ id: waiting.id, generation: issuedGeneration + 1 });
    expect(waiting.status).toBe("QUEUED");
    expect(waiting.generation).toBeGreaterThan(issuedGeneration);
    expect(waiting.fixAttempts).toBeUndefined();
    expect(waiting.dispatchedGeneration).toBe(waiting.generation);

    const repeat = await poll();
    expect((await repeat.json()).type).toBe("idle");
  });

  it("serves the bumped generation through the production requeue path", async () => {
    // Drive the real queue state machine (enqueue → BLOCKED → requeue) against
    // an in-memory store, and verify next-task surfaces the persisted identity.
    const client = makeQueueStore();
    mocks.prFixFindMany.mockImplementation(async ({ where }: any) =>
      client.prFixQueueItem.findMany({ where }),
    );

    await enqueuePrFixItem(client, {
      repo: "org/repo",
      pr: 12,
      lane: "NORMAL",
      reason: "review changes requested",
      feedback: "please update tests",
      evidenceKey: "review:1",
      // #1569: no linked issue, so the PR author is the claimant source. A row
      // with no resolvable claimant is refused at the hand-out boundary.
      author: "pr-author",
    });

    const first = await GET(
      request("/api/agents/example-agent/next-task"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );
    const firstBody = await first.json();
    expect(firstBody.type).toBe("followup-pr");
    expect(firstBody.prFixItem.generation).toBe(1);
    const itemId = firstBody.prFixItem.id;

    await markPrFixItem(client, { repo: "org/repo", pr: 12, status: "BLOCKED", note: "stuck" });
    const requeued = await requeuePrFixItem(client, { repo: "org/repo", pr: 12, note: "try again" });
    expect(requeued?.status).toBe("QUEUED");
    expect(requeued?.generation).toBe(2);

    const second = await GET(
      request("/api/agents/example-agent/next-task"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );
    const secondBody = await second.json();
    expect(secondBody.type).toBe("followup-pr");
    expect(secondBody.prFixItem).toMatchObject({ id: itemId, generation: 2 });
  });

  it("stamps the hand-out with a generation-conditional update (#1119)", async () => {
    mocks.prFixFindMany.mockResolvedValue([
      {
        id: "prfix-1",
        repo: "org/repo",
        pr: 12,
        issue: null,
        branch: "fix/something",
        url: "https://github.com/org/repo/pull/12",
        title: "Fix something",
        lane: "NORMAL",
        status: "QUEUED",
        reason: "CI failure on main",
        feedback: ["update tests"],
        evidenceKeys: ["ci:1"],
        author: "bot",
        generation: 2,
        queuedAt: new Date("2026-01-01T00:00:00Z"),
        updatedAt: new Date("2026-01-01T00:00:00Z"),
      },
    ]);

    const res = await GET(
      request("/api/agents/example-agent/next-task?lane=local"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.type).toBe("followup-pr");
    expect(mocks.prFixUpdateMany).toHaveBeenCalledWith({
      where: {
        id: "prfix-1",
        generation: 2,
        status: "QUEUED",
        // #495: the first-hand-out pin and the CI-park guard compose as
        // AND-of-OR groups (the explicit null arm matches rows whose
        // deferral column never recorded a lifecycle).
        AND: [
          {
            OR: [{ dispatchedGeneration: null }, { dispatchedGeneration: { not: 2 } }],
          },
          {
            OR: [{ ciParkState: null }, { ciParkState: { not: "active" } }],
          },
        ],
      },
      data: expect.objectContaining({
        dispatchedAt: expect.any(Date),
        dispatchedGeneration: 2,
        postDispatchEvidenceKeys: [],
      }),
    });
  });

  it("another agent's hand-out of a stamped generation is refused and leaves the row untouched (#1119, #1933)", async () => {
    // Stateful fake row: the updateMany mock honors the first-hand-out-only
    // where clause, so a hand-out of an already-stamped generation genuinely
    // no-ops instead of re-stamping and clearing the post-dispatch keys.
    const row: any = {
      id: "prfix-1",
      repo: "org/repo",
      pr: 7,
      issue: null,
      branch: "fix/x",
      url: "https://github.com/org/repo/pull/7",
      title: "Fix something",
      lane: "NORMAL",
      status: "QUEUED",
      reason: "CI failure on main",
      feedback: ["update tests"],
      evidenceKeys: ["ci:1"],
      author: "bot",
      generation: 2,
      queuedAt: new Date("2026-01-01T00:00:00Z"),
      updatedAt: new Date("2026-01-01T00:00:00Z"),
      dispatchedAt: null,
      dispatchedGeneration: null,
      postDispatchEvidenceKeys: [],
      agentHandouts: [],
    };
    mocks.prFixFindMany.mockResolvedValue([row]);
    mocks.prFixUpdateMany.mockImplementation(async ({ where, data }: any) => {
      if (!matchesFirstHandOut(row, where)) return { count: 0 };
      applyUpdate(row, data);
      return { count: 1 };
    });
    mocks.prFixFindUnique.mockImplementation(async () => ({
      id: row.id,
      reason: row.reason,
      feedback: row.feedback,
      generation: row.generation,
    }));

    // (a) First hand-out of generation 2, by agent A: stamps and clears the keys.
    const first = await GET(
      request("/api/agents/example-agent/next-task?lane=local"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );
    expect((await first.json()).type).toBe("followup-pr");
    expect(row.dispatchedGeneration).toBe(2);
    expect(row.dispatchedAt).toBeInstanceOf(Date);
    expect(row.postDispatchEvidenceKeys).toEqual([]);
    expect(row.agentHandouts).toEqual(["example-agent@2"]);
    // #1256 review: the hand-out pushed a per-hand-out receipt alongside the
    // record, and the task carries its token back to the worker.
    const firstIssued = /^(hnd_[0-9a-f]+)@example-agent@2$/.exec(row.handoutReceipts[0] ?? "");
    expect(firstIssued).not.toBeNull();
    const stampedAt = row.dispatchedAt;

    // (b) New evidence enqueues mid-run, after the dispatch.
    row.postDispatchEvidenceKeys = ["review:o/r#7:r2@H1"];

    // (c) Agent B polls the same still-QUEUED generation: the stamp no-ops
    // (dispatchedGeneration already == 2) and the hand-out append is refused
    // by the #1933 first-hand-out pin — the row already carries a live
    // hand-out. B defers (no second writer), so the post-dispatch keys, the
    // stamp, and A's hand-out record all survive exactly as the in-flight
    // worker needs them (#1119).
    const second = await GET(
      request("/api/agents/other-agent/next-task?lane=local"),
      { params: Promise.resolve({ agentName: "other-agent" }) },
    );
    const secondBody = await second.json();
    expect(secondBody.type).toBe("idle");
    expect(secondBody.prFixItem).toBeUndefined();
    expect(row.handoutReceipts).toHaveLength(1);
    expect(row.postDispatchEvidenceKeys).toEqual(["review:o/r#7:r2@H1"]);
    expect(row.dispatchedGeneration).toBe(2);
    expect(row.dispatchedAt).toBe(stampedAt);
    expect(row.agentHandouts).toEqual(["example-agent@2"]);

    // (d) Agent A re-polling at the same generation is SKIPPED (#1133): it
    // already has a run for this work identity, so re-handing would only
    // starve the lane. The request falls through to issue work.
    mocks.issueFindMany.mockResolvedValue([
      {
        id: "issue-1",
        number: 99,
        title: "Regular issue",
        url: "https://github.com/org/repo/issues/99",
        labels: ["priority/p0", "status/ready"],
        currentLane: "local",
        decomposed: false,
        repository: { fullName: "org/repo" },
      },
    ]);
    const third = await GET(
      request("/api/agents/example-agent/next-task?lane=local"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );
    const thirdBody = await third.json();
    expect(thirdBody.type).toBe("implement");
    expect(thirdBody.prFixItem).toBeUndefined();
    // The skip left the row untouched: the stamp and the recorded keys are
    // exactly as the in-flight worker needs them.
    expect(row.postDispatchEvidenceKeys).toEqual(["review:o/r#7:r2@H1"]);
    expect(row.dispatchedGeneration).toBe(2);
    expect(row.agentHandouts).toEqual(["example-agent@2"]);
  });

  it("serves the next pr-fix item when the first was already handed to this agent (#1133)", async () => {
    const handed: any = {
      id: "prfix-1",
      repo: "org/repo",
      pr: 7,
      issue: null,
      branch: "fix/x",
      url: "https://github.com/org/repo/pull/7",
      title: "Fix something",
      lane: "NORMAL",
      status: "QUEUED",
      reason: "CI failure on main",
      feedback: ["update tests"],
      evidenceKeys: ["ci:1"],
      author: "bot",
      generation: 2,
      queuedAt: new Date("2026-01-01T00:00:00Z"),
      updatedAt: new Date("2026-01-01T00:00:00Z"),
      dispatchedAt: new Date("2026-01-01T00:05:00Z"),
      dispatchedGeneration: 2,
      postDispatchEvidenceKeys: [],
      agentHandouts: ["example-agent@2"],
    };
    const fresh: any = {
      id: "prfix-2",
      repo: "org/other",
      pr: 9,
      issue: null,
      branch: "fix/y",
      url: "https://github.com/org/other/pull/9",
      title: "Fix something else",
      lane: "NORMAL",
      status: "QUEUED",
      reason: "review changes requested",
      feedback: ["address comments"],
      evidenceKeys: ["review:2"],
      author: "bot",
      generation: 1,
      queuedAt: new Date("2026-01-01T00:06:00Z"),
      updatedAt: new Date("2026-01-01T00:06:00Z"),
      dispatchedAt: null,
      dispatchedGeneration: null,
      postDispatchEvidenceKeys: [],
      agentHandouts: [],
    };
    mocks.prFixFindMany.mockResolvedValue([handed, fresh]);
    mocks.prFixUpdateMany.mockImplementation(async ({ where, data }: any) => {
      const target = handed.id === where.id ? handed : fresh.id === where.id ? fresh : null;
      if (!target || !matchesFirstHandOut(target, where)) return { count: 0 };
      applyUpdate(target, data);
      return { count: 1 };
    });
    mocks.prFixFindUnique.mockImplementation(async ({ where }: any) => {
      const target = handed.id === where.id ? handed : fresh;
      return { id: target.id, reason: target.reason, feedback: target.feedback, generation: target.generation };
    });

    const res = await GET(
      request("/api/agents/example-agent/next-task?lane=local"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );

    const body = await res.json();
    // The already-handed item is skipped; the NEXT pr-fix item ships.
    expect(body.type).toBe("followup-pr");
    expect(body.prFixItem).toMatchObject({ id: "prfix-2", generation: 1 });
    expect(handed.agentHandouts).toEqual(["example-agent@2"]);
    expect(fresh.agentHandouts).toEqual(["example-agent@1"]);
  });

  it("suppresses the issue of an already-handed pr-fix item from the implement fallback (#1145)", async () => {
    // The item's issue is ready for implement pickup and carries no linked-PR
    // health flag, so only the pr-fix skip marks it queue-owned.
    mocks.prFixFindMany.mockResolvedValue([
      {
        id: "prfix-1",
        repo: "org/repo",
        pr: 7,
        issue: 42,
        branch: "fix/issue-42",
        url: "https://github.com/org/repo/pull/7",
        title: "Fix 42",
        lane: "NORMAL",
        status: "QUEUED",
        reason: "review changes requested",
        feedback: ["address comments"],
        evidenceKeys: ["review:1"],
        author: "bot",
        generation: 2,
        queuedAt: new Date("2026-01-01T00:00:00Z"),
        updatedAt: new Date("2026-01-01T00:00:00Z"),
        dispatchedAt: new Date("2026-01-01T00:05:00Z"),
        dispatchedGeneration: 2,
        postDispatchEvidenceKeys: [],
        agentHandouts: ["example-agent@2"],
      },
    ]);
    mocks.issueFindMany.mockResolvedValue([independentIssue(42), independentIssue(99)]);

    const res = await GET(
      request("/api/agents/example-agent/next-task?lane=local"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );

    const body = await res.json();
    expect(body.type).toBe("implement");
    expect(body.issue.number).toBe(99);
  });

  it("suppresses the issue when the queue row's repo casing differs from the issue's (#1145)", async () => {
    mocks.prFixFindMany.mockResolvedValue([
      {
        id: "prfix-1",
        repo: "Org/Repo",
        pr: 7,
        issue: 42,
        branch: "fix/issue-42",
        url: "https://github.com/Org/Repo/pull/7",
        title: "Fix 42",
        lane: "NORMAL",
        status: "QUEUED",
        reason: "review changes requested",
        feedback: ["address comments"],
        evidenceKeys: ["review:1"],
        author: "bot",
        generation: 2,
        queuedAt: new Date("2026-01-01T00:00:00Z"),
        updatedAt: new Date("2026-01-01T00:00:00Z"),
        postDispatchEvidenceKeys: [],
        agentHandouts: ["example-agent@2"],
      },
    ]);
    mocks.issueFindMany.mockResolvedValue([independentIssue(42), independentIssue(99)]);

    const res = await GET(
      request("/api/agents/example-agent/next-task?lane=local"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );

    const body = await res.json();
    expect(body.type).toBe("implement");
    expect(body.issue.number).toBe(99);
  });

  it("idles when the only ready issue belongs to an already-handed pr-fix item (#1145)", async () => {
    mocks.prFixFindMany.mockResolvedValue([
      {
        id: "prfix-1",
        repo: "org/repo",
        pr: 7,
        issue: 42,
        branch: "fix/issue-42",
        url: "https://github.com/org/repo/pull/7",
        title: "Fix 42",
        lane: "NORMAL",
        status: "QUEUED",
        reason: "review changes requested",
        feedback: ["address comments"],
        evidenceKeys: ["review:1"],
        author: "bot",
        generation: 2,
        queuedAt: new Date("2026-01-01T00:00:00Z"),
        updatedAt: new Date("2026-01-01T00:00:00Z"),
        postDispatchEvidenceKeys: [],
        agentHandouts: ["example-agent@2"],
      },
    ]);
    mocks.issueFindMany.mockResolvedValue([independentIssue(42)]);

    const res = await GET(
      request("/api/agents/example-agent/next-task?lane=local"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );

    const body = await res.json();
    expect(body.type).toBe("idle");
    expect(body.shouldRun).toBe(false);
    expect(body.reason).toContain("deferred");
  });

  it("hands the item to the same agent again after its generation moves (#1133)", async () => {
    const row: any = {
      id: "prfix-1",
      repo: "org/repo",
      pr: 7,
      issue: null,
      branch: "fix/x",
      url: "https://github.com/org/repo/pull/7",
      title: "Fix something",
      lane: "NORMAL",
      status: "QUEUED",
      reason: "CI failure on main",
      feedback: ["update tests"],
      evidenceKeys: ["ci:1"],
      author: "bot",
      generation: 2,
      queuedAt: new Date("2026-01-01T00:00:00Z"),
      updatedAt: new Date("2026-01-01T00:00:00Z"),
      dispatchedAt: null,
      dispatchedGeneration: null,
      postDispatchEvidenceKeys: [],
      agentHandouts: [],
    };
    mocks.prFixFindMany.mockResolvedValue([row]);
    mocks.prFixUpdateMany.mockImplementation(async ({ where, data }: any) => {
      if (!matchesFirstHandOut(row, where)) return { count: 0 };
      applyUpdate(row, data);
      return { count: 1 };
    });
    mocks.prFixFindUnique.mockImplementation(async () => ({
      id: row.id,
      reason: row.reason,
      feedback: row.feedback,
      generation: row.generation,
    }));
    mocks.issueFindMany.mockResolvedValue([]);

    const first = await GET(
      request("/api/agents/example-agent/next-task?lane=local"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );
    expect((await first.json()).prFixItem).toMatchObject({ id: "prfix-1", generation: 2 });
    expect(row.agentHandouts).toEqual(["example-agent@2"]);

    // The item is re-issued as a fresh attempt (requeue/reopen): generation
    // bumps, and the fresh attempt cleared the hand-out records.
    row.generation = 3;
    row.dispatchedGeneration = null;
    row.agentHandouts = [];

    const second = await GET(
      request("/api/agents/example-agent/next-task?lane=local"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );
    const secondBody = await second.json();
    expect(secondBody.type).toBe("followup-pr");
    expect(secondBody.prFixItem).toMatchObject({ id: "prfix-1", generation: 3 });
    expect(row.agentHandouts).toEqual(["example-agent@3"]);
  });

  it("does not hand a pr-fix item to a second agent while a sibling hand-out is live (#1133, #1933)", async () => {
    // The #1133 per-agent records keyed the receiving agent's name, so an
    // item handed to another agent stayed dispatchable to this one. #1933
    // supersedes that at issuance: a generation carries ONE live hand-out,
    // and a poll by a different agent defers instead of creating a sibling
    // writer — whose extra receipt would strand the conflict transfer
    // (rebase-transfer skips generations with more than one receipt).
    const row: any = {
      id: "prfix-1",
      repo: "org/repo",
      pr: 7,
      issue: null,
      branch: "fix/x",
      url: "https://github.com/org/repo/pull/7",
      title: "Fix something",
      lane: "NORMAL",
      status: "QUEUED",
      reason: "CI failure on main",
      feedback: ["update tests"],
      evidenceKeys: ["ci:1"],
      author: "bot",
      generation: 2,
      queuedAt: new Date("2026-01-01T00:00:00Z"),
      updatedAt: new Date("2026-01-01T00:00:00Z"),
      dispatchedAt: new Date("2026-01-01T00:05:00Z"),
      dispatchedGeneration: 2,
      postDispatchEvidenceKeys: [],
      agentHandouts: ["some-other-agent@2"],
      handoutReceipts: [],
    };
    mocks.prFixFindMany.mockResolvedValue([row]);
    mocks.prFixUpdateMany.mockImplementation(async ({ where, data }: any) => {
      if (!matchesFirstHandOut(row, where)) return { count: 0 };
      applyUpdate(row, data);
      return { count: 1 };
    });
    mocks.prFixFindUnique.mockImplementation(async () => ({
      id: row.id,
      reason: row.reason,
      feedback: row.feedback,
      generation: row.generation,
    }));

    const res = await GET(
      request("/api/agents/example-agent/next-task?lane=local"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );

    const body = await res.json();
    // The sibling live hand-out refuses the append: the item is not served to
    // the second agent, and the row keeps exactly the one hand-out it has.
    expect(body.type).toBe("idle");
    expect(body.prFixItem).toBeUndefined();
    expect(row.agentHandouts).toEqual(["some-other-agent@2"]);
    expect(row.handoutReceipts).toEqual([]);
  });

  it("races three pollers for one generation: exactly one hand-out, the rest defer (#1933)", async () => {
    // The #1933 stranding shape: sibling hand-outs to different agents at the
    // SAME generation leave more than one receipt on the row, and the
    // conflict transfer skips a generation with concurrent writers. The
    // append's first-hand-out pin (agentHandouts IS EMPTY) is an atomic
    // conditional write: three pollers racing the same initially-empty
    // generation must produce exactly one grant and one receipt.
    const row: any = {
      id: "prfix-1",
      repo: "org/repo",
      pr: 7,
      issue: null,
      branch: "fix/x",
      url: "https://github.com/org/repo/pull/7",
      title: "Fix something",
      lane: "NORMAL",
      status: "QUEUED",
      reason: "CI failure on main",
      feedback: ["update tests"],
      evidenceKeys: ["ci:1"],
      author: "bot",
      generation: 2,
      queuedAt: new Date("2026-01-01T00:00:00Z"),
      updatedAt: new Date("2026-01-01T00:00:00Z"),
      dispatchedAt: null,
      dispatchedGeneration: null,
      postDispatchEvidenceKeys: [],
      agentHandouts: [],
      handoutReceipts: [],
    };
    mocks.prFixFindMany.mockResolvedValue([row]);
    // The stateful fake row honors the first-hand-out pin atomically: the
    // check-and-apply runs synchronously inside the mock, so whichever
    // poller's append executes first wins and the others see a non-empty
    // list and are refused (count 0) — mirroring PostgreSQL's conditional
    // UPDATE semantics under a genuine race.
    mocks.prFixUpdateMany.mockImplementation(async ({ where, data }: any) => {
      if (!matchesFirstHandOut(row, where)) return { count: 0 };
      applyUpdate(row, data);
      return { count: 1 };
    });
    // The confirming re-read mirrors the live row (as production does), so
    // the per-agent skip sees the hand-out the winner just pushed.
    mocks.prFixFindUnique.mockImplementation(async () => ({
      id: row.id,
      reason: row.reason,
      feedback: row.feedback,
      generation: row.generation,
      agentHandouts: row.agentHandouts,
    }));

    // Fire all three pollers concurrently against the same initially-empty
    // generation. The mock's synchronous check-and-apply serializes each
    // conditional write, so exactly one append lands.
    const responses = await Promise.all([
      GET(request("/api/agents/example-agent/next-task?lane=local"), {
        params: Promise.resolve({ agentName: "example-agent" }),
      }),
      GET(request("/api/agents/other-agent/next-task?lane=local"), {
        params: Promise.resolve({ agentName: "other-agent" }),
      }),
      GET(request("/api/agents/third-agent/next-task?lane=local"), {
        params: Promise.resolve({ agentName: "third-agent" }),
      }),
    ]);
    const bodies = await Promise.all(responses.map((res) => res.json()));

    // Exactly one grant; the other two pollers defer.
    const granted = bodies.filter((body) => body.type === "followup-pr");
    const deferred = bodies.filter((body) => body.type === "idle");
    expect(granted).toHaveLength(1);
    expect(deferred).toHaveLength(2);
    for (const body of deferred) {
      expect(body.prFixItem).toBeUndefined();
    }

    // The row carries exactly one live hand-out at the generation, with its
    // single receipt — no sibling writer was created.
    expect(row.agentHandouts).toHaveLength(1);
    expect(row.handoutReceipts).toHaveLength(1);
    expect(row.dispatchedGeneration).toBe(2);

    // The granted agent matches the hand-out record on the row.
    expect(row.agentHandouts[0]).toBe(`${granted[0].agentName}@2`);
  });

  it("hands independent pr-fix rows out in parallel and re-opens a released generation (#1933)", async () => {
    // The guard is per row and per generation, never global: a second agent
    // deferred by a live hand-out still takes an INDEPENDENT item, and a
    // released hand-out (settlement/reclaim clears the list with the attempt)
    // re-opens its row for the next poll.
    const rowA: any = {
      ...prFixRow(12, 2),
      dispatchedAt: null,
      dispatchedGeneration: null,
      postDispatchEvidenceKeys: [],
      handoutReceipts: [],
    };
    const rowB: any = {
      ...prFixRow(13, 1),
      dispatchedAt: null,
      dispatchedGeneration: null,
      postDispatchEvidenceKeys: [],
      handoutReceipts: [],
    };
    mocks.prFixFindMany.mockResolvedValue([rowA, rowB]);
    mocks.prFixUpdateMany.mockImplementation(async ({ where, data }: any) => {
      const target = [rowA, rowB].find((r) => r.id === where.id);
      if (!target || !matchesFirstHandOut(target, where)) return { count: 0 };
      applyUpdate(target, data);
      return { count: 1 };
    });
    mocks.prFixFindUnique.mockImplementation(async ({ where }: any) => {
      const target = [rowA, rowB].find((r) => r.id === where.id);
      return target
        ? {
            id: target.id,
            reason: target.reason,
            feedback: target.feedback,
            generation: target.generation,
            agentHandouts: target.agentHandouts,
          }
        : null;
    });

    // Agent A takes the first row; the independent row is untouched by it.
    const first = await GET(
      request("/api/agents/example-agent/next-task?lane=local"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );
    expect((await first.json()).prFixItem).toMatchObject({ id: rowA.id });
    expect(rowB.agentHandouts).toEqual([]);

    // Agent B's poll defers on the held rowA but hands out on rowB.
    const second = await GET(
      request("/api/agents/other-agent/next-task?lane=local"),
      { params: Promise.resolve({ agentName: "other-agent" }) },
    );
    const secondBody = await second.json();
    expect(secondBody.type).toBe("followup-pr");
    expect(secondBody.prFixItem).toMatchObject({ id: rowB.id });
    expect(rowA.agentHandouts).toEqual(["example-agent@2"]);
    expect(rowB.agentHandouts).toEqual(["other-agent@1"]);

    // The released shape: the last hand-out's release clears the list, its
    // receipts, and the dispatch stamps with the attempt.
    rowA.agentHandouts = [];
    rowA.handoutReceipts = [];
    rowA.dispatchedGeneration = null;
    rowA.dispatchedAt = null;
    const third = await GET(
      request("/api/agents/third-agent/next-task?lane=local"),
      { params: Promise.resolve({ agentName: "third-agent" }) },
    );
    const thirdBody = await third.json();
    expect(thirdBody.type).toBe("followup-pr");
    expect(thirdBody.prFixItem).toMatchObject({ id: rowA.id });
    expect(rowA.agentHandouts).toEqual(["third-agent@2"]);
    expect(rowB.agentHandouts).toEqual(["other-agent@1"]);
  });

  it("first hand-out of a new generation re-stamps and clears stale evidence keys", async () => {
    // Same PR requeued: generation bumped to 3, but the row still carries
    // the generation-2 stamp and its stale post-dispatch keys.
    const row: any = {
      id: "prfix-1",
      repo: "org/repo",
      pr: 7,
      issue: null,
      branch: "fix/x",
      url: "https://github.com/org/repo/pull/7",
      title: "Fix something",
      lane: "NORMAL",
      status: "QUEUED",
      reason: "CI failure on main",
      feedback: ["update tests"],
      evidenceKeys: ["ci:2"],
      author: "bot",
      generation: 3,
      queuedAt: new Date("2026-01-01T00:00:00Z"),
      updatedAt: new Date("2026-01-02T00:00:00Z"),
      dispatchedAt: new Date("2026-01-02T00:00:00Z"),
      dispatchedGeneration: 2,
      postDispatchEvidenceKeys: ["review:o/r#7:r1@H1"],
    };
    mocks.prFixFindMany.mockResolvedValue([row]);
    mocks.prFixUpdateMany.mockImplementation(async ({ where, data }: any) => {
      if (!matchesFirstHandOut(row, where)) return { count: 0 };
      applyUpdate(row, data);
      return { count: 1 };
    });
    mocks.prFixFindUnique.mockImplementation(async () => ({
      id: row.id,
      reason: row.reason,
      feedback: row.feedback,
      generation: row.generation,
    }));

    const res = await GET(
      request("/api/agents/example-agent/next-task?lane=local"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );
    const body = await res.json();
    expect(body.type).toBe("followup-pr");
    // A new generation is a first hand-out: it re-stamps and clears the
    // stale post-dispatch keys from the prior generation.
    expect(row.dispatchedGeneration).toBe(3);
    expect(row.postDispatchEvidenceKeys).toEqual([]);
    expect(row.dispatchedAt).not.toEqual(new Date("2026-01-02T00:00:00Z"));
  });

  it("ships the payload from the confirming read, not the queue snapshot (#1119)", async () => {
    // The row's reason and feedback changed between the queue read and the
    // confirming read, at the same generation. The payload must carry the
    // latest read, so the worker receives the work as it stands now.
    const row: any = {
      id: "prfix-1",
      repo: "org/repo",
      pr: 7,
      issue: null,
      branch: "fix/x",
      url: "https://github.com/org/repo/pull/7",
      title: "Fix something",
      lane: "NORMAL",
      status: "QUEUED",
      reason: "CI failure on main",
      feedback: ["update tests"],
      evidenceKeys: ["ci:1"],
      author: "bot",
      generation: 2,
      queuedAt: new Date("2026-01-01T00:00:00Z"),
      updatedAt: new Date("2026-01-01T00:00:00Z"),
      dispatchedAt: null,
      dispatchedGeneration: null,
      postDispatchEvidenceKeys: [],
    };
    mocks.prFixFindMany.mockResolvedValue([row]);
    mocks.prFixUpdateMany.mockImplementation(async ({ where, data }: any) => {
      if (!matchesFirstHandOut(row, where)) return { count: 0 };
      applyUpdate(row, data);
      return { count: 1 };
    });
    mocks.prFixFindUnique.mockImplementation(async () => ({
      id: row.id,
      reason: "CI failure on main (re-issued)",
      feedback: ["update tests", "fix lint"],
      generation: row.generation,
    }));

    const res = await GET(
      request("/api/agents/example-agent/next-task?lane=local"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );
    const body = await res.json();
    expect(body.type).toBe("followup-pr");
    expect(body.reasons).toContain("CI failure on main (re-issued)");
    expect(body.reasons).toContain("fix lint");
  });

  it("does not hand out a token for a generation the reconciliation did not decide (#1119 + #1922 review)", async () => {
    // The row is re-issued between the queue read and the stamp, so the
    // confirming read sees generation 3. #1119 requires the poll never to ship
    // a token for a generation it did not confirm. The #1922 successor
    // reconciliation adds the stronger rule: the issuance must not carry a
    // reconciliation decided for ANOTHER generation — an operator requeue
    // bumps the generation without changing either head SHA, so the head pins
    // alone cannot catch it, and the newer generation would inherit a
    // baseline verified against a head that may since have moved. The poll
    // refuses the issuance and undoes its own stamp; the next poll reconciles
    // the live generation and hands out there.
    const row: any = {
      id: "prfix-1",
      repo: "org/repo",
      pr: 7,
      issue: null,
      branch: "fix/x",
      url: "https://github.com/org/repo/pull/7",
      title: "Fix something",
      lane: "NORMAL",
      status: "QUEUED",
      reason: "CI failure on main",
      feedback: ["update tests"],
      evidenceKeys: ["ci:1"],
      author: "bot",
      generation: 2,
      queuedAt: new Date("2026-01-01T00:00:00Z"),
      updatedAt: new Date("2026-01-01T00:00:00Z"),
      dispatchedAt: null,
      dispatchedGeneration: null,
      postDispatchEvidenceKeys: [],
    };
    mocks.prFixFindMany.mockResolvedValue([row]);
    let stampCount = 0;
    const stamps: any[] = [];
    mocks.prFixUpdateMany.mockImplementation(async ({ where, data }: any) => {
      // Stamps carry the first-hand-out arms inside an AND group (#495 moved
      // them off the top-level OR so the CI park guard can AND with them); the
      // per-agent hand-out record push (#1133) carries the issuance pin
      // (#1327) and a NOT, never a dispatchedGeneration arm.
      const isStamp =
        Array.isArray(where.AND) &&
        where.AND.some((group: any) =>
          Array.isArray(group.OR) && group.OR.some((cond: any) => "dispatchedGeneration" in cond),
        );
      if (!isStamp) {
        const recorded = matchesFirstHandOut(row, where);
        if (recorded) applyUpdate(row, data);
        return { count: recorded ? 1 : 0 };
      }
      stampCount += 1;
      stamps.push(where);
      if (!matchesFirstHandOut(row, where)) return { count: 0 };
      applyUpdate(row, data);
      if (stampCount === 1) {
        // A concurrent re-issue moves the row in the read→stamp gap.
        row.generation = 3;
        row.reason = "CI failure on main (re-issued)";
        row.feedback = ["update tests", "fix lint"];
      }
      return { count: 1 };
    });
    mocks.prFixFindUnique.mockImplementation(async () => ({
      id: row.id,
      reason: row.reason,
      feedback: row.feedback,
      generation: row.generation,
    }));

    const res = await GET(
      request("/api/agents/example-agent/next-task?lane=local"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );

    expect(res.status).toBe(200);
    const body = await res.json();
    // No token: the issuance would carry a reconciliation decided for the
    // previous generation.
    expect(body.type).toBe("idle");
    // The first stamp targeted 2; the retry targeted the NEW generation.
    expect(stampCount).toBe(2);
    expect(stamps[0].generation).toBe(2);
    expect(stamps[1].generation).toBe(3);
    // The refusal undoes its own dispatch stamp, so the row is left
    // undispatched and the next poll can hand it out at the live generation.
    expect(row.dispatchedGeneration).toBe(null);
    expect(row.postDispatchEvidenceKeys).toEqual([]);
  });

  it("does not hand out an unconfirmed token when the generation moves on both retry passes (#1119)", async () => {
    // A concurrent re-issue keeps winning the race: every successful stamp
    // is immediately followed by another generation bump, so neither pass
    // can confirm the generation it stamped. The route must not ship a
    // token for a generation it never confirmed — mid-run evidence would be
    // classified as pre-dispatch and absorbed, the exact #1119 loss.
    const row: any = {
      id: "prfix-1",
      repo: "org/repo",
      pr: 7,
      issue: null,
      branch: "fix/x",
      url: "https://github.com/org/repo/pull/7",
      title: "Fix something",
      lane: "NORMAL",
      status: "QUEUED",
      reason: "CI failure on main",
      feedback: ["update tests"],
      evidenceKeys: ["ci:1"],
      author: "bot",
      generation: 2,
      queuedAt: new Date("2026-01-01T00:00:00Z"),
      updatedAt: new Date("2026-01-01T00:00:00Z"),
      dispatchedAt: null,
      dispatchedGeneration: null,
      postDispatchEvidenceKeys: [],
    };
    mocks.prFixFindMany.mockResolvedValue([row]);
    let stampCount = 0;
    mocks.prFixUpdateMany.mockImplementation(async ({ where, data }: any) => {
      stampCount += 1;
      if (!matchesFirstHandOut(row, where)) return { count: 0 };
      applyUpdate(row, data);
      row.generation = (where.generation as number) + 1;
      row.reason = `re-issued at generation ${row.generation}`;
      return { count: 1 };
    });
    mocks.prFixFindUnique.mockImplementation(async () => ({
      id: row.id,
      reason: row.reason,
      feedback: row.feedback,
      generation: row.generation,
    }));
    mocks.issueFindMany.mockResolvedValue([
      {
        id: "issue-1",
        number: 99,
        title: "Regular issue",
        url: "https://github.com/org/repo/issues/99",
        labels: ["priority/p0", "status/ready"],
        currentLane: "local",
        decomposed: false,
        repository: { fullName: "org/repo" },
      },
    ]);

    const res = await GET(
      request("/api/agents/example-agent/next-task?lane=local"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );

    expect(res.status).toBe(200);
    const body = await res.json();
    // The bounded retry ran both passes, then gave up.
    expect(stampCount).toBe(2);
    // No pr-fix token ships: the last observed generation (4) was never
    // stamped or confirmed. The request falls through to issue work.
    expect(body.type).toBe("implement");
    expect(body.issue.number).toBe(99);
    expect(body.prFixItem).toBeUndefined();
    // The last confirmed stamp (generation 3) stays on the row, so a later
    // poll confirms and hands it out against the then-live row.
    expect(row.dispatchedGeneration).toBe(3);
  });

  it("does not hand out a stale token when the second pass throws after a move was observed (#1119)", async () => {
    // Pass 1 observes the generation move; pass 2 then fails. Falling back
    // to first.generation would hand out a stale token whose settle report
    // is rejected as a generation mismatch — the move was already observed,
    // so no unconfirmed token may ship.
    const row: any = {
      id: "prfix-1",
      repo: "org/repo",
      pr: 7,
      issue: null,
      branch: "fix/x",
      url: "https://github.com/org/repo/pull/7",
      title: "Fix something",
      lane: "NORMAL",
      status: "QUEUED",
      reason: "CI failure on main",
      feedback: ["update tests"],
      evidenceKeys: ["ci:1"],
      author: "bot",
      generation: 2,
      queuedAt: new Date("2026-01-01T00:00:00Z"),
      updatedAt: new Date("2026-01-01T00:00:00Z"),
      dispatchedAt: null,
      dispatchedGeneration: null,
      postDispatchEvidenceKeys: [],
    };
    mocks.prFixFindMany.mockResolvedValue([row]);
    let stampCount = 0;
    mocks.prFixUpdateMany.mockImplementation(async ({ where, data }: any) => {
      stampCount += 1;
      if (stampCount === 2) throw new Error("db down");
      if (!matchesFirstHandOut(row, where)) return { count: 0 };
      applyUpdate(row, data);
      // A concurrent re-issue moves the row in the read→stamp gap.
      row.generation = 3;
      return { count: 1 };
    });
    mocks.prFixFindUnique.mockImplementation(async () => ({
      id: row.id,
      reason: row.reason,
      feedback: row.feedback,
      generation: row.generation,
    }));
    mocks.issueFindMany.mockResolvedValue([
      {
        id: "issue-1",
        number: 99,
        title: "Regular issue",
        url: "https://github.com/org/repo/issues/99",
        labels: ["priority/p0", "status/ready"],
        currentLane: "local",
        decomposed: false,
        repository: { fullName: "org/repo" },
      },
    ]);

    const res = await GET(
      request("/api/agents/example-agent/next-task?lane=local"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(stampCount).toBe(2);
    // Neither the stale generation 2 nor the un-stamped generation 3 ships;
    // the request falls through to issue work instead.
    expect(body.type).toBe("implement");
    expect(body.issue.number).toBe(99);
    expect(body.prFixItem).toBeUndefined();
  });

  it("still serves the pre-stamp token when the dispatch tracking stamp throws (#1119)", async () => {
    const item: any = {
      id: "prfix-1",
      repo: "org/repo",
      pr: 7,
      issue: null,
      branch: "fix/x",
      url: "https://github.com/org/repo/pull/7",
      title: "Fix something",
      lane: "NORMAL",
      status: "QUEUED",
      reason: "CI failure on main",
      feedback: ["update tests"],
      evidenceKeys: ["ci:1"],
      author: "bot",
      generation: 2,
      queuedAt: new Date("2026-01-01T00:00:00Z"),
      updatedAt: new Date("2026-01-01T00:00:00Z"),
      dispatchedAt: null,
      dispatchedGeneration: null,
      postDispatchEvidenceKeys: [],
    };
    mocks.prFixFindMany.mockResolvedValue([item]);
    mocks.prFixUpdateMany.mockRejectedValueOnce(new Error("db down"));

    const res = await GET(
      request("/api/agents/example-agent/next-task?lane=local"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.type).toBe("followup-pr");
    // Best-effort: the task is served with the pre-stamp snapshot's
    // generation and reasons.
    expect(body.prFixItem).toMatchObject({ id: "prfix-1", generation: 2 });
    expect(body.reasons).toContain("CI failure on main");
    expect(body.reasons).toContain("update tests");
  });

  it("feeds the re-read row's fresh feedback into the task payload (#1119)", async () => {
    mocks.prFixFindMany.mockResolvedValue([
      {
        id: "prfix-1",
        repo: "org/repo",
        pr: 12,
        issue: null,
        branch: "fix/something",
        url: "https://github.com/org/repo/pull/12",
        title: "Fix something",
        lane: "NORMAL",
        status: "QUEUED",
        reason: "CI failure on main",
        feedback: ["update tests"],
        evidenceKeys: ["ci:1"],
        author: "bot",
        generation: 2,
        queuedAt: new Date("2026-01-01T00:00:00Z"),
        updatedAt: new Date("2026-01-01T00:00:00Z"),
      },
    ]);
    mocks.prFixUpdateMany.mockResolvedValue({ count: 1 });
    mocks.prFixFindUnique.mockResolvedValue({
      reason: "CI failure on main",
      feedback: ["update tests", "fix lint (enqueued after the hand-out read)"],
    });

    const res = await GET(
      request("/api/agents/example-agent/next-task?lane=local"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.type).toBe("followup-pr");
    expect(body.prFixItem).toMatchObject({ id: "prfix-1", generation: 2 });
    expect(body.reasons).toContain("CI failure on main");
    expect(body.reasons).toContain("update tests");
    // Only present in the re-read row — proves the payload reasons come from
    // the fresh row, not the stale queue snapshot.
    expect(body.reasons).toContain("fix lint (enqueued after the hand-out read)");
  });

  it("stamps the evidence watermark from the same snapshot it ships (#1276)", async () => {
    // The ledger counter moves BETWEEN the queue snapshot and the confirming
    // re-read (a sync recorded a transition). The boundary must follow the
    // re-read that assembled this hand-out's payload — never a later read,
    // which would sit ABOVE the delivered evidence and make settlement absorb a
    // transition this worker never received.
    mocks.prFixFindMany.mockResolvedValue([
      {
        id: "prfix-1",
        repo: "org/repo",
        pr: 12,
        issue: null,
        branch: "fix/something",
        url: "https://github.com/org/repo/pull/12",
        title: "Fix something",
        lane: "NORMAL",
        status: "QUEUED",
        reason: "CI failure on main",
        feedback: ["update tests"],
        evidenceKeys: ["check:1"],
        author: "itsmiso-ai",
        generation: 2,
        evidenceSequence: 5,
        agentHandouts: [],
        queuedAt: new Date("2026-01-01T00:00:00Z"),
        updatedAt: new Date("2026-01-01T00:00:00Z"),
      },
    ]);
    mocks.prFixFindUnique.mockImplementation(async (args: any) => {
      // A counter-only read — the pre-fix shape — would answer 99 here, which
      // is exactly the "watermark above delivered evidence" bug this pins.
      if (args?.select && Object.keys(args.select).length === 1 && "evidenceSequence" in args.select) {
        return { evidenceSequence: 99 };
      }
      return {
        reason: "CI failure on main",
        feedback: ["update tests", "and lint"],
        generation: 2,
        status: "QUEUED",
        lane: "NORMAL",
        agentHandouts: [],
        evidenceSequence: 7,
      };
    });
    const updateManyCalls: any[] = [];
    mocks.prFixUpdateMany.mockImplementation(async (args: any) => {
      updateManyCalls.push(args);
      return { count: 1 };
    });

    const res = await GET(
      request("/api/agents/example-agent/next-task?lane=local"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );

    expect(res.status).toBe(200);
    const stamps = updateManyCalls.filter((call) => call.data && "attemptEvidenceWatermark" in call.data);
    expect(stamps).toHaveLength(1);
    // The boundary is the delivered payload's own position (7), not the
    // counter's later value (99), and the pin admits the counter having moved
    // on — transitions recorded after the payload are what must stay fresh.
    expect(stamps[0].where.evidenceSequence).toEqual({ gte: 7 });
    expect(stamps[0].where.attemptEvidenceWatermark).toBeNull();
    expect(stamps[0].data.attemptEvidenceWatermark).toBe(7);
  });

  it("stamps the watermark when a transition moves the counter past the delivered sequence (#1276)", async () => {
    // A concurrent sync commits a transition in the re-read→stamp gap: the row
    // counter is N+1 while the payload shipped N. That evidence is exactly what
    // this worker never received, so the stamp must still apply at the delivered
    // position — the pre-fix `lte` pin rejected it (count 0) and left the attempt
    // with no durable boundary once the bounded cache was evicted.
    const row: any = {
      id: "prfix-1",
      repo: "org/repo",
      pr: 12,
      issue: null,
      branch: "fix/something",
      url: "https://github.com/org/repo/pull/12",
      title: "Fix something",
      lane: "NORMAL",
      status: "QUEUED",
      reason: "CI failure on main",
      feedback: ["update tests"],
      evidenceKeys: ["check:1"],
      author: "itsmiso-ai",
      generation: 2,
      evidenceSequence: 6,
      attemptEvidenceWatermark: null,
      agentHandouts: [],
      queuedAt: new Date("2026-01-01T00:00:00Z"),
      updatedAt: new Date("2026-01-01T00:00:00Z"),
      dispatchedAt: null,
      dispatchedGeneration: null,
      postDispatchEvidenceKeys: [],
    };
    mocks.prFixFindMany.mockResolvedValue([row]);
    let raced = false;
    mocks.prFixFindUnique.mockImplementation(async ({ where }: any) => {
      const snapshot = {
        reason: row.reason,
        feedback: row.feedback,
        generation: row.generation,
        status: row.status,
        lane: row.lane,
        agentHandouts: row.agentHandouts,
        evidenceSequence: row.evidenceSequence,
      };
      if (where?.id === row.id && !raced) {
        raced = true;
        row.evidenceSequence += 1;
      }
      return snapshot;
    });
    const updateManyCalls: any[] = [];
    mocks.prFixUpdateMany.mockImplementation(async ({ where, data }: any) => {
      updateManyCalls.push({ where, data });
      if (!matchesLiveRow(row, where)) return { count: 0 };
      applyUpdate(row, data);
      return { count: 1 };
    });

    const res = await GET(
      request("/api/agents/example-agent/next-task?lane=local"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.type).toBe("followup-pr");
    expect(body.prFixItem).toMatchObject({ id: "prfix-1", generation: 2 });
    const stamps = updateManyCalls.filter((call) => call.data && "attemptEvidenceWatermark" in call.data);
    expect(stamps).toHaveLength(1);
    expect(stamps[0].where.evidenceSequence).toEqual({ gte: 6 });
    expect(stamps[0].where.attemptEvidenceWatermark).toBeNull();
    // The delivered position, never the counter this worker raced ahead of.
    expect(stamps[0].data.attemptEvidenceWatermark).toBe(6);
    expect(row.attemptEvidenceWatermark).toBe(6);
    expect(row.evidenceSequence).toBe(7);
  });

  it("never overwrites a watermark another reader stamped, and still hands out the task (#1276)", async () => {
    // The `attemptEvidenceWatermark: null` fence is the idempotence guard: an
    // existing boundary for this generation must survive the stamp attempt, and
    // a miss is best-effort — it must never cost the worker its hand-out.
    const row: any = {
      id: "prfix-1",
      repo: "org/repo",
      pr: 12,
      issue: null,
      branch: "fix/something",
      url: "https://github.com/org/repo/pull/12",
      title: "Fix something",
      lane: "NORMAL",
      status: "QUEUED",
      reason: "CI failure on main",
      feedback: ["update tests"],
      evidenceKeys: ["check:1"],
      author: "itsmiso-ai",
      generation: 2,
      evidenceSequence: 6,
      attemptEvidenceWatermark: 4,
      agentHandouts: [],
      queuedAt: new Date("2026-01-01T00:00:00Z"),
      updatedAt: new Date("2026-01-01T00:00:00Z"),
      dispatchedAt: null,
      dispatchedGeneration: null,
      postDispatchEvidenceKeys: [],
    };
    mocks.prFixFindMany.mockResolvedValue([row]);
    mocks.prFixFindUnique.mockImplementation(async () => ({
      reason: row.reason,
      feedback: row.feedback,
      generation: row.generation,
      status: row.status,
      lane: row.lane,
      agentHandouts: row.agentHandouts,
      evidenceSequence: row.evidenceSequence,
    }));
    const stampCounts: number[] = [];
    mocks.prFixUpdateMany.mockImplementation(async ({ where, data }: any) => {
      const matched = matchesLiveRow(row, where);
      if (matched) applyUpdate(row, data);
      else if (data && "attemptEvidenceWatermark" in data) stampCounts.push(0);
      return { count: matched ? 1 : 0 };
    });

    const res = await GET(
      request("/api/agents/example-agent/next-task?lane=local"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.type).toBe("followup-pr");
    expect(body.prFixItem).toMatchObject({ id: "prfix-1", generation: 2 });
    expect(stampCounts).toEqual([0]);
    expect(row.attemptEvidenceWatermark).toBe(4);
    // The dispatch stamp itself did apply — the fence is specific to the
    // watermark, not a blanket refusal on this hand-out.
    expect(row.dispatchedGeneration).toBe(2);
    expect(row.agentHandouts).toEqual(["example-agent@2"]);
  });

  it("includes linked issue context when PR-fix has an issue number", async () => {
    mocks.prFixFindMany.mockResolvedValue([
      {
        id: "prfix-1",
        repo: "org/repo",
        pr: 12,
        issue: 67,
        branch: "fix/issue-67",
        url: "https://github.com/org/repo/pull/12",
        title: "Fix issue 67",
        lane: "NORMAL",
        status: "QUEUED",
        reason: "review changes requested",
        feedback: ["please update tests"],
        evidenceKeys: ["review:1"],
        author: "itsmiso-ai",
        queuedAt: new Date("2026-01-01T00:00:00Z"),
        updatedAt: new Date("2026-01-01T00:00:00Z"),
      },
    ]);

    const res = await GET(
      request("/api/agents/example-agent/next-task?lane=local"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );

    const body = await res.json();
    expect(body.type).toBe("followup-pr");
    expect(body.issue.repoFullName).toBe("org/repo");
    expect(body.issue.number).toBe(67);
  });

  it("includes both reason and feedback in reasons", async () => {
    mocks.prFixFindMany.mockResolvedValue([
      {
        id: "prfix-1",
        repo: "org/repo",
        pr: 12,
        issue: null,
        branch: "fix/something",
        url: "https://github.com/org/repo/pull/12",
        title: "Fix something",
        lane: "NORMAL",
        status: "QUEUED",
        reason: "CI failure on main",
        feedback: ["update tests", "fix lint"],
        evidenceKeys: ["ci:1"],
        author: "bot",
        queuedAt: new Date("2026-01-01T00:00:00Z"),
        updatedAt: new Date("2026-01-01T00:00:00Z"),
      },
    ]);

    const res = await GET(
      request("/api/agents/example-agent/next-task?lane=local"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );

    const body = await res.json();
    expect(body.type).toBe("followup-pr");
    expect(body.reasons).toContain("CI failure on main");
    expect(body.reasons).toContain("update tests");
    expect(body.reasons).toContain("fix lint");
  });

  it("preserves lane filtering", async () => {
    mocks.issueFindMany.mockResolvedValue([
      {
        id: "issue-normal",
        number: 10,
        title: "Normal issue",
        url: "https://github.com/org/repo/issues/10",
        labels: ["priority/p0", "status/ready"],
        currentLane: "local",
        decomposed: false,
        repository: { fullName: "org/repo" },
      },
      {
        id: "issue-escalated",
        number: 20,
        title: "Escalated issue",
        url: "https://github.com/org/repo/issues/20",
        labels: ["priority/p0", "status/ready"],
        currentLane: "frontier",
        decomposed: false,
        repository: { fullName: "org/repo" },
      },
    ]);

    const res = await GET(
      request("/api/agents/example-agent/next-task?lane=local"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );

    const body = await res.json();
    expect(body.type).toBe("implement");
    expect(body.issue.number).toBe(10);
  });

  it("passes through includeClaimed behavior", async () => {
    mocks.issueFindMany.mockResolvedValue([
      {
        id: "issue-claimed-other",
        number: 30,
        title: "Claimed by other agent",
        url: "https://github.com/org/repo/issues/30",
        labels: ["agent/other-agent", "status/ready"],
        currentLane: "local",
        decomposed: false,
        repository: { fullName: "org/repo" },
      },
    ]);

    const res = await GET(
      request("/api/agents/example-agent/next-task?lane=local"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );

    const body = await res.json();
    expect(body.type).toBe("idle");
  });

  it("includes claimed issues when includeClaimed=true", async () => {
    mocks.issueFindMany.mockResolvedValue([
      {
        id: "issue-claimed-other",
        number: 30,
        title: "Claimed by other agent",
        url: "https://github.com/org/repo/issues/30",
        labels: ["agent/other-agent", "status/ready"],
        currentLane: "local",
        decomposed: false,
        repository: { fullName: "org/repo" },
      },
    ]);

    const res = await GET(
      request("/api/agents/example-agent/next-task?lane=local&includeClaimed=true"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );

    const body = await res.json();
    expect(body.type).toBe("implement");
    expect(body.issue.number).toBe(30);
  });

  it("does not require harness-specific fields", async () => {
    mocks.issueFindMany.mockResolvedValue([
      {
        id: "issue-1",
        number: 42,
        title: "Test issue",
        url: "https://github.com/org/repo/issues/42",
        labels: ["priority/p0", "status/ready"],
        currentLane: "local",
        decomposed: false,
        repository: { fullName: "org/repo" },
      },
    ]);

    const res = await GET(
      request("/api/agents/example-agent/next-task?lane=local"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );

    const body = await res.json();
    expect("harness" in body).toBe(false);
    expect("workflowRepo" in body).toBe(false);
  });

  it("followup-pr task uses reason when feedback is empty", async () => {
    mocks.prFixFindMany.mockResolvedValue([
      {
        id: "prfix-1",
        repo: "org/repo",
        pr: 12,
        issue: null,
        branch: "fix/something",
        url: "https://github.com/org/repo/pull/12",
        title: "Fix something",
        lane: "NORMAL",
        status: "QUEUED",
        reason: "CI failure on main",
        feedback: [],
        evidenceKeys: ["ci:1"],
        author: "bot",
        queuedAt: new Date("2026-01-01T00:00:00Z"),
        updatedAt: new Date("2026-01-01T00:00:00Z"),
      },
    ]);

    const res = await GET(
      request("/api/agents/example-agent/next-task?lane=local"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );

    const body = await res.json();
    expect(body.type).toBe("followup-pr");
    expect(body.reasons).toEqual(["CI failure on main"]);
  });

  it("does not mutate issue or claim state", async () => {
    mocks.issueFindMany.mockResolvedValue([
      {
        id: "issue-1",
        number: 42,
        title: "Test issue",
        url: "https://github.com/org/repo/issues/42",
        labels: ["priority/p0", "status/ready"],
        currentLane: "local",
        decomposed: false,
        repository: { fullName: "org/repo" },
      },
    ]);

    await GET(
      request("/api/agents/example-agent/next-task?lane=local"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );

    expect(mocks.issueFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ state: "open" }),
      }),
    );
  });

  // Linked PR follow-up tests

  it("returns followup-pr when issue has linked PR needing follow-up", async () => {
    mocks.issueFindMany.mockResolvedValue([
      linkedIssue(42, 15, {
        title: "Fix login bug",
        linkedPrFollowupReasons: ["tests failing", "lint errors"],
        linkedPrReviewDecision: null,
      }),
    ]);

    const res = await GET(
      request("/api/agents/example-agent/next-task?lane=local"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.type).toBe("followup-pr");
    expect(body.shouldRun).toBe(true);
    expect(body.prFixItem).toMatchObject({ id: "linked-prfix", generation: 1 });
    expect(mocks.prFixCreate).toHaveBeenCalledTimes(1);
    expect(mocks.prFixHistoryCreate).toHaveBeenCalledTimes(1);
  });

  it("the PR-fix queue owns a linked PR that also qualifies as a queued issue", async () => {
    mocks.prFixFindMany.mockResolvedValue([
      {
        id: "existing-prfix",
        repo: "org/repo",
        pr: 15,
        issue: 42,
        branch: null,
        url: "https://github.com/org/repo/pull/15",
        title: "Existing queued work",
        lane: "NORMAL",
        status: "QUEUED",
        reason: "review changes requested",
        feedback: ["update tests"],
        evidenceKeys: ["review:1"],
        agentHandouts: [],
        generation: 3,
        queuedAt: new Date("2026-01-01T00:00:00Z"),
        updatedAt: new Date("2026-01-01T00:00:00Z"),
      },
    ]);
    mocks.issueFindMany.mockResolvedValue([linkedIssue(42, 15)]);

    const res = await GET(
      request("/api/agents/example-agent/next-task?lane=local"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );

    const body = await res.json();
    expect(body.type).toBe("followup-pr");
    expect(body.prFixItem).toMatchObject({ id: "existing-prfix", generation: 3 });
    expect(mocks.prFixCreate).not.toHaveBeenCalled();
    expect(mocks.fetchPullRequestLabels).not.toHaveBeenCalled();
  });

  it("linked-only work is materialized once and handout identity is not repeated", async () => {
    mocks.issueFindMany.mockResolvedValue([linkedIssue(42, 15)]);

    const first = await GET(
      request("/api/agents/example-agent/next-task?lane=local"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );
    const firstBody = await first.json();
    expect(firstBody.type).toBe("followup-pr");
    expect(firstBody.prFixItem).toMatchObject({ id: "linked-prfix", generation: 1 });
    expect(mocks.prFixHistoryCreate).toHaveBeenCalledTimes(1);

    const second = await GET(
      request("/api/agents/example-agent/next-task?lane=local"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );
    // The queue owns the PR now, so the issue is not re-served as implement work.
    expect((await second.json()).type).toBe("idle");
    expect(mocks.fetchPullRequestLabels).toHaveBeenCalledTimes(1);
    expect(mocks.prFixCreate).toHaveBeenCalledTimes(1);
    expect(mocks.prFixHistoryCreate).toHaveBeenCalledTimes(1);
    expect(mocks.prFixUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({
        id: "linked-prfix", generation: 1, status: "QUEUED",
        NOT: { agentHandouts: { has: "example-agent@1" } },
      }),
      // #1256 review: the hand-out record and its per-hand-out receipt are
      // pushed in the same conditional write (token rotates per issuance).
      data: expect.objectContaining({
        agentHandouts: { push: ["example-agent@1"] },
        handoutReceipts: { push: [expect.stringMatching(/^hnd_[0-9a-f]+@example-agent@1$/)] },
      }),
    }));
  });

  it.each(
    ["QUEUED", "BLOCKED", "FIXED", "IGNORED", "STALE"].flatMap((status) =>
      ["NORMAL", "ESCALATED", "NEEDS_HUMAN"].map((lane) => [status, lane]),
    ),
  )("linked path defers to existing %s/%s queue row and does not hand the issue out as implement work", async (status, lane) => {
    mocks.issueFindMany.mockResolvedValue([linkedIssue(42, 15), independentIssue(99)]);
    mocks.linkedRows.push({ repo: "org/repo", pr: 15, status, lane });

    const res = await GET(
      request("/api/agents/example-agent/next-task?lane=local"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );
    const body = await res.json();
    // The next independent issue, never the deferred linked one (#1145).
    expect(body.type).toBe("implement");
    expect(body.issue.number).toBe(99);
    expect(mocks.prFixCreate).not.toHaveBeenCalled();
    expect(mocks.fetchPullRequestLabels).not.toHaveBeenCalled();
  });

  it.each(["QUEUED", "BLOCKED", "FIXED", "IGNORED", "STALE"])(
    "idles rather than re-serving a deferred linked issue (%s row) as implement work",
    async (status) => {
      mocks.issueFindMany.mockResolvedValue([linkedIssue(42, 15)]);
      mocks.linkedRows.push({ repo: "org/repo", pr: 15, status, lane: "NEEDS_HUMAN" });

      const res = await GET(
        request("/api/agents/example-agent/next-task?lane=local"),
        { params: Promise.resolve({ agentName: "example-agent" }) },
      );
      const body = await res.json();
      expect(body.type).toBe("idle");
      expect(body.shouldRun).toBe(false);
      expect(body.reason).toContain("deferred");
    },
  );

  it("does not dispatch or mutate a concurrent queue winner during linked materialization", async () => {
    const winner = {
      id: "concurrent-prfix",
      repo: "org/repo",
      pr: 15,
      issue: 7,
      lane: "ESCALATED",
      status: "BLOCKED",
      generation: 4,
      reason: "operator blocked",
      feedback: ["wait for approval"],
      agentHandouts: [],
    };
    mocks.issueFindMany.mockResolvedValue([linkedIssue(42, 15), independentIssue(99)]);
    mocks.prFixCreate.mockRejectedValue(Object.assign(new Error("unique constraint"), { code: "P2002" }));
    mocks.prFixFindUniqueByRepo.mockResolvedValueOnce(null).mockResolvedValueOnce(winner);
    mocks.linkedRows.push(winner);

    const res = await GET(
      request("/api/agents/example-agent/next-task?lane=local"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );

    const raceBody = await res.json();
    expect(raceBody.type).toBe("implement");
    expect(raceBody.issue.number).toBe(99);
    expect(mocks.prFixCreate).toHaveBeenCalledTimes(1);
    expect(mocks.prFixHistoryCreate).not.toHaveBeenCalled();
    expect(mocks.prFixUpdateMany).not.toHaveBeenCalled();
    expect(winner).toMatchObject({ status: "BLOCKED", generation: 4, lane: "ESCALATED", agentHandouts: [] });
  });

  it("does not create linked follow-up for a PR with the needs-human label, and serves the next issue", async () => {
    mocks.issueFindMany.mockResolvedValue([linkedIssue(42, 15), independentIssue(99)]);
    mocks.fetchPullRequestLabels.mockResolvedValue(["needs-human"]);

    const res = await GET(
      request("/api/agents/example-agent/next-task?lane=local"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );

    const body = await res.json();
    expect(body.type).toBe("implement");
    expect(body.issue.number).toBe(99);
    expect(mocks.prFixCreate).not.toHaveBeenCalled();
  });

  it("defers the issue when the needs-human label read is unavailable, and serves the next issue", async () => {
    // A transient GitHub failure must not fail the verdict open: the PR may be
    // human-blocked, so the issue is not eligible for implement pickup either.
    mocks.issueFindMany.mockResolvedValue([linkedIssue(42, 15), independentIssue(99)]);
    mocks.fetchPullRequestLabels.mockResolvedValue(null);

    const res = await GET(
      request("/api/agents/example-agent/next-task?lane=local"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );

    const body = await res.json();
    expect(body.type).toBe("implement");
    expect(body.issue.number).toBe(99);
    expect(mocks.prFixCreate).not.toHaveBeenCalled();
  });

  it("idles when the label read is unavailable and the linked issue is the only ready work", async () => {
    mocks.issueFindMany.mockResolvedValue([linkedIssue(42, 15)]);
    mocks.fetchPullRequestLabels.mockResolvedValue(null);

    const res = await GET(
      request("/api/agents/example-agent/next-task?lane=local"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );

    const body = await res.json();
    expect(body.type).toBe("idle");
    expect(body.reason).toContain("deferred");
    expect(mocks.prFixCreate).not.toHaveBeenCalled();
  });

  it("continues to the next linked PR when the first cannot be materialized", async () => {
    mocks.issueFindMany.mockResolvedValue([
      linkedIssue(42, 15),
      linkedIssue(43, 16, { id: "issue-43", number: 43, title: "Second issue", url: "https://github.com/org/repo/issues/43" }),
    ]);
    mocks.linkedRows.push({ repo: "org/repo", pr: 15, status: "BLOCKED", lane: "NEEDS_HUMAN" });
    mocks.prFixCreate.mockImplementation(async ({ data }: any) => {
      const item = { id: "linked-prfix-2", generation: 1, status: "QUEUED", agentHandouts: [], ...data };
      mocks.linkedRows.push(item);
      return item;
    });

    const res = await GET(
      request("/api/agents/example-agent/next-task?lane=local"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );
    const body = await res.json();
    expect(body.type).toBe("followup-pr");
    expect(body.pullRequest.number).toBe(16);
    expect(body.prFixItem).toMatchObject({ id: "linked-prfix-2", generation: 1 });
  });

  it("materializes linked-only work for a lane without a PR-fix equivalent, without handing it to that lane", async () => {
    // "cloud" is claimable but carries no role, so prFixLaneForRequest returns
    // null: discovered work must still converge onto the queue (NORMAL) so a
    // capable lane picks it up, rather than being silently dropped. The cloud
    // caller itself must not consume PR-fix work (#1046).
    mocks.issueFindMany.mockResolvedValue([
      linkedIssue(42, 15, { currentLane: "cloud" }),
      independentIssue(99, { currentLane: "cloud" }),
    ]);

    const res = await GET(
      request("/api/agents/example-agent/next-task?lane=cloud"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );

    const body = await res.json();
    // The linked issue is queue-owned; the caller drains to its next issue.
    expect(body.type).toBe("implement");
    expect(body.issue.number).toBe(99);
    expect(mocks.prFixCreate).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ lane: "NORMAL", status: "QUEUED" }),
    }));
    expect(mocks.prFixUpdateMany).not.toHaveBeenCalled();
  });

  it("records the discovered head as the attempt baseline when materializing linked work", async () => {
    mocks.issueFindMany.mockResolvedValue([linkedIssue(42, 15)]);
    mocks.fetchPullRequestHeadSha.mockResolvedValue("b".repeat(40));

    const res = await GET(
      request("/api/agents/example-agent/next-task?lane=local"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );

    expect((await res.json()).type).toBe("followup-pr");
    expect(mocks.prFixCreate).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ headSha: "b".repeat(40), attemptHeadSha: "b".repeat(40) }),
    }));
  });

  it("does not fail the poll when linked materialization errors, and still serves the next candidate", async () => {
    mocks.issueFindMany.mockResolvedValue([
      linkedIssue(42, 15),
      linkedIssue(43, 16, { id: "issue-43", number: 43, title: "Second issue", url: "https://github.com/org/repo/issues/43" }),
      independentIssue(99),
    ]);
    mocks.prFixCreate
      .mockRejectedValueOnce(Object.assign(new Error("db down"), { code: "P2024" }))
      .mockImplementation(async ({ data }: any) => {
        const item = { id: "linked-prfix-2", generation: 1, status: "QUEUED", agentHandouts: [], ...data };
        mocks.linkedRows.push(item);
        return item;
      });

    const res = await GET(
      request("/api/agents/example-agent/next-task?lane=local"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.type).toBe("followup-pr");
    expect(body.pullRequest.number).toBe(16);
  });

  it("defers a linked issue whose PR has a queue row even when cached health says no follow-up", async () => {
    // The cached health column is refreshed on a reconcile cadence and can lag
    // the queue row's creation. A false value must not let the issue through to
    // implement pickup on a PR the queue is holding back (BLOCKED rows are not
    // in the pr-fix list, so nothing else would stop it).
    mocks.issueFindMany.mockResolvedValue([
      linkedIssue(42, 15, { linkedPrNeedsFollowup: false, linkedPrFollowupReasons: [] }),
      independentIssue(99),
    ]);
    mocks.linkedRows.push({ repo: "org/repo", pr: 15, status: "BLOCKED", lane: "NEEDS_HUMAN" });

    const res = await GET(
      request("/api/agents/example-agent/next-task?lane=local"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );

    const body = await res.json();
    expect(body.type).toBe("implement");
    expect(body.issue.number).toBe(99);
    expect(mocks.prFixCreate).not.toHaveBeenCalled();
  });

  it("still serves implement work for a linked PR that needs no follow-up and has no queue row", async () => {
    mocks.issueFindMany.mockResolvedValue([
      linkedIssue(42, 15, { linkedPrNeedsFollowup: false, linkedPrFollowupReasons: [] }),
    ]);

    const res = await GET(
      request("/api/agents/example-agent/next-task?lane=local"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );

    const body = await res.json();
    expect(body.type).toBe("implement");
    expect(body.issue.number).toBe(42);
    expect(mocks.prFixCreate).not.toHaveBeenCalled();
    expect(mocks.fetchPullRequestLabels).not.toHaveBeenCalled();
  });

  it("finds an existing queue row when the issue cache's repo casing differs from the queue key", async () => {
    // Queue rows are stored under a case-folded repo; the issue cache is not
    // normalized against them, so the identity lookup must fold too (#1145).
    mocks.issueFindMany.mockResolvedValue([
      linkedIssue(42, 15, { repository: { fullName: "Org/Repo" } }),
      independentIssue(99, { repository: { fullName: "Org/Repo" } }),
    ]);
    mocks.linkedRows.push({ repo: "org/repo", pr: 15, status: "BLOCKED", lane: "NEEDS_HUMAN" });

    const res = await GET(
      request("/api/agents/example-agent/next-task?lane=local"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );

    const body = await res.json();
    expect(body.type).toBe("implement");
    expect(body.issue.number).toBe(99);
    expect(mocks.prFixCreate).not.toHaveBeenCalled();
  });

  it("linked PR follow-up beats normal implement work", async () => {
    mocks.issueFindMany.mockResolvedValue([
      linkedIssue(42, 15, { title: "Issue with PR needing follow-up", linkedPrFollowupReasons: ["needs changes"] }),
      {
        id: "issue-normal",
        number: 99,
        title: "Normal issue",
        url: "https://github.com/org/repo/issues/99",
        labels: ["priority/p0", "status/ready"],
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
      },
    ]);

    const res = await GET(
      request("/api/agents/example-agent/next-task?lane=local"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );

    const body = await res.json();
    expect(body.type).toBe("followup-pr");
    expect(body.pullRequest.number).toBe(15);
  });

  it("PR-fix queue item still beats linked PR follow-up", async () => {
    mocks.prFixFindMany.mockResolvedValue([
      {
        id: "prfix-1",
        repo: "org/repo",
        pr: 12,
        issue: null,
        branch: "fix/something",
        url: "https://github.com/org/repo/pull/12",
        title: "Fix something",
        lane: "NORMAL",
        status: "QUEUED",
        reason: "review changes requested",
        feedback: ["update tests"],
        evidenceKeys: ["review:1"],
        author: "bot",
        queuedAt: new Date("2026-01-01T00:00:00Z"),
        updatedAt: new Date("2026-01-01T00:00:00Z"),
      },
    ]);
    mocks.issueFindMany.mockResolvedValue([
      {
        id: "issue-followup",
        number: 42,
        title: "Issue with PR needing follow-up",
        url: "https://github.com/org/repo/issues/42",
        labels: ["priority/p0", "status/ready"],
        currentLane: "local",
        decomposed: false,
        repository: { fullName: "org/repo" },
        linkedPrNumber: 15,
        linkedPrUrl: "https://github.com/org/repo/pull/15",
        linkedPrNeedsFollowup: true,
        linkedPrFollowupReasons: ["needs changes"],
        linkedPrReviewDecision: null,
        linkedPrMergeState: null,
        linkedPrHealthCheckedAt: new Date("2026-01-01T00:00:00Z"),
      },
    ]);

    const res = await GET(
      request("/api/agents/example-agent/next-task?lane=local"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );

    const body = await res.json();
    expect(body.type).toBe("followup-pr");
    expect(body.pullRequest.number).toBe(12);
  });

  it("linked PR follow-up includes issue context", async () => {
    mocks.issueFindMany.mockResolvedValue([
      linkedIssue(42, 15, { title: "Fix login bug", linkedPrFollowupReasons: ["needs changes"] }),
    ]);

    const res = await GET(
      request("/api/agents/example-agent/next-task?lane=local"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );

    const body = await res.json();
    expect(body.type).toBe("followup-pr");
    expect(body.issue.repoFullName).toBe("org/repo");
    expect(body.issue.number).toBe(42);
    expect(body.issue.title).toBe("Fix login bug");
    expect(body.issue.url).toBe("https://github.com/org/repo/issues/42");
  });

  it("linked PR follow-up includes pull request context", async () => {
    mocks.issueFindMany.mockResolvedValue([
      linkedIssue(42, 15, { title: "Fix login bug", linkedPrFollowupReasons: ["needs changes"] }),
    ]);

    const res = await GET(
      request("/api/agents/example-agent/next-task?lane=local"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );

    const body = await res.json();
    expect(body.type).toBe("followup-pr");
    expect(body.pullRequest.repoFullName).toBe("org/repo");
    expect(body.pullRequest.number).toBe(15);
    expect(body.pullRequest.url).toBe("https://github.com/org/repo/pull/15");
  });

  it("linked PR follow-up uses followup reasons", async () => {
    mocks.issueFindMany.mockResolvedValue([
      linkedIssue(42, 15, { linkedPrFollowupReasons: ["tests failing", "lint errors", "missing docs"] }),
    ]);

    const res = await GET(
      request("/api/agents/example-agent/next-task?lane=local"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );

    const body = await res.json();
    expect(body.type).toBe("followup-pr");
    expect(body.reasons).toContain("tests failing");
    expect(body.reasons).toContain("lint errors");
    expect(body.reasons).toContain("missing docs");
  });

  it("missing followup reasons uses fallback reason", async () => {
    mocks.issueFindMany.mockResolvedValue([
      {
        id: "issue-1",
        number: 42,
      title: "Fix login bug",
      url: "https://github.com/org/repo/issues/42",
      labels: ["priority/p0", "status/ready", "owner/board-owner"],
      currentLane: "local",
      decomposed: false,
      repository: { fullName: "org/repo" },
      linkedPrNumber: 15,
      linkedPrUrl: "https://github.com/org/repo/pull/15",
      linkedPrNeedsFollowup: true,
      linkedPrFollowupReasons: [],
        linkedPrReviewDecision: null,
        linkedPrMergeState: null,
        linkedPrHealthCheckedAt: new Date("2026-01-01T00:00:00Z"),
      },
    ]);

    const res = await GET(
      request("/api/agents/example-agent/next-task?lane=local"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );

    const body = await res.json();
    expect(body.type).toBe("followup-pr");
    expect(body.reasons).toEqual(["Linked PR needs follow-up"]);
  });

  it("dispatches a conflicted linked PR through the mechanical rebase lane (#1327)", async () => {
    mocks.issueFindMany.mockResolvedValue([
      linkedIssue(42, 15, {
        linkedPrMergeState: "dirty",
        linkedPrFollowupReasons: ["merge_conflict"],
      }),
    ]);

    const res = await GET(
      request("/api/agents/example-agent/next-task?lane=local&capabilities=rebase-executor:1"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );

    const body = await res.json();
    expect(body.type).toBe("followup-pr");
    expect(body.pullRequest.number).toBe(15);
    // The dispatch identity names the rebase lane, not the ordinary fix lane.
    expect(body.prFixItem.fixType).toBe("REBASE");
    // The materialized row is a REBASE item carrying the contract as its
    // single feedback entry (the same shape the ingestion path writes).
    expect(mocks.prFixCreate).toHaveBeenCalledTimes(1);
    const materialized = mocks.prFixCreate.mock.calls[0][0].data;
    expect(materialized.type).toBe("REBASE");
    expect(materialized.feedback).toHaveLength(1);
    expect(materialized.reason).toContain("Mechanical rebase");
    // The contract IS the instruction wall: it must reach the worker.
    const contract = body.reasons.join("\n");
    expect(contract).toContain("MECHANICALLY ONLY");
    expect(contract).toContain("--force-with-lease");
    expect(contract).toContain("human_decision");
  });

  it("defers a materialized conflicted linked PR for an agent outside the rebase pool (#1327)", async () => {
    // The linked-PR materialization loop is a second dispatchPrFixCandidate
    // caller: the pool gate must hold there too — the row is still
    // materialized (an eligible poller consumes it next poll), but this
    // ineligible agent receives no hand-out and never enters the lane
    // admission.
    process.env.DISPATCH_REBASE_AGENTS = "local-coder";
    try {
      mocks.issueFindMany.mockResolvedValue([
        linkedIssue(42, 15, {
          linkedPrMergeState: "dirty",
          linkedPrFollowupReasons: ["merge_conflict"],
        }),
      ]);

      const res = await GET(
        request("/api/agents/example-agent/next-task?lane=local"),
        { params: Promise.resolve({ agentName: "example-agent" }) },
      );

      const body = await res.json();
      expect(body.shouldRun).toBe(false);
      expect(body.prFixItem).toBeUndefined();
      // The row is materialized QUEUED (not dropped), but no hand-out was
      // stamped and the admission transaction was never entered.
      expect(mocks.prFixCreate).toHaveBeenCalledTimes(1);
      expect(mocks.prFixCreate.mock.calls[0][0].data.type).toBe("REBASE");
      expect(mocks.prFixUpdateMany).not.toHaveBeenCalled();
      // The only transaction surface is the materialization create itself
      // (createLinkedPrFixItem writes in its own $transaction); the rebase
      // lane admission — gate read + hand-out stamp — was never entered.
      expect(mocks.prFixTxSurfaces).toEqual(["create"]);
    } finally {
      delete process.env.DISPATCH_REBASE_AGENTS;
    }
  });

  it("materializes a linked PR without a merge conflict as an ordinary fix item (#1327)", async () => {
    mocks.issueFindMany.mockResolvedValue([
      linkedIssue(42, 15, {
        linkedPrMergeState: "behind",
        linkedPrFollowupReasons: ["merge_state_behind"],
      }),
    ]);

    const res = await GET(
      request("/api/agents/example-agent/next-task?lane=local"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );

    const body = await res.json();
    expect(body.type).toBe("followup-pr");
    expect(body.prFixItem.fixType).toBe("OTHER");
    expect(mocks.prFixCreate).toHaveBeenCalledTimes(1);
    const materialized = mocks.prFixCreate.mock.calls[0][0].data;
    expect(materialized.type).toBe("OTHER");
    expect(materialized.feedback).toEqual(["merge_state_behind"]);
    // No conflict, no contract: the health reasons stand unchanged.
    expect(body.reasons).toEqual(["merge_state_behind"]);
  });

  it("refuses to materialize a linked PR from a fork (#1638)", async () => {
    // This path mints a fresh QUEUED row AND hands it out in the same request,
    // so the reconcile drain cannot gate it — the head-repo check must refuse
    // at creation. No row, no hand-out, and the attempt skips even the
    // head-sha capture because the fork refusal comes first.
    mocks.issueFindMany.mockResolvedValue([
      linkedIssue(42, 15, {
        linkedPrMergeState: "behind",
        linkedPrFollowupReasons: ["merge_state_behind"],
      }),
    ]);
    mocks.fetchPullRequestHeadRepo.mockResolvedValueOnce("contributor/windowstead");

    const res = await GET(
      request("/api/agents/example-agent/next-task?lane=local"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );

    const body = await res.json();
    expect(body.shouldRun).toBe(false);
    expect(mocks.prFixCreate).not.toHaveBeenCalled();
    expect(mocks.fetchPullRequestHeadSha).not.toHaveBeenCalled();
  });

  it("refuses an unverifiable linked-PR head repo fail-closed at materialization (#1638)", async () => {
    mocks.issueFindMany.mockResolvedValue([
      linkedIssue(42, 15, {
        linkedPrMergeState: "behind",
        linkedPrFollowupReasons: ["merge_state_behind"],
      }),
    ]);
    mocks.fetchPullRequestHeadRepo.mockResolvedValueOnce(null);

    const res = await GET(
      request("/api/agents/example-agent/next-task?lane=local"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );

    const body = await res.json();
    expect(body.shouldRun).toBe(false);
    expect(mocks.prFixCreate).not.toHaveBeenCalled();
  });

  it("normal issue still returns implement when no follow-up exists", async () => {
    mocks.issueFindMany.mockResolvedValue([
      {
        id: "issue-1",
        number: 42,
        title: "Fix login bug",
        url: "https://github.com/org/repo/issues/42",
        labels: ["priority/p0", "status/ready"],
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
      },
    ]);

    const res = await GET(
      request("/api/agents/example-agent/next-task?lane=local"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );

    const body = await res.json();
    expect(body.type).toBe("implement");
    expect(body.issue.number).toBe(42);
  });

  it("idle still works when queue is empty", async () => {
    mocks.issueFindMany.mockResolvedValue([]);

    const res = await GET(
      request("/api/agents/example-agent/next-task"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );

    const body = await res.json();
    expect(body.type).toBe("idle");
    expect(body.shouldRun).toBe(false);
  });

  // ─── Worker idle read-only tests ─────────────────────────────────────

  describe("worker idle is read-only", () => {
    it("empty issue queue returns idle with shouldRun false", async () => {
      mocks.issueFindMany.mockResolvedValue([]);
      mocks.prFixFindMany.mockResolvedValue([]);

      const res = await GET(
        request("/api/agents/example-agent/next-task?lane=local"),
        { params: Promise.resolve({ agentName: "example-agent" }) },
      );

      const body = await res.json();
      expect(body.type).toBe("idle");
      expect(body.shouldRun).toBe(false);
    });

    it("empty PR-fix queue returns idle with shouldRun false", async () => {
      mocks.issueFindMany.mockResolvedValue([]);
      mocks.prFixFindMany.mockResolvedValue([]);

      const res = await GET(
        request("/api/agents/example-agent/next-task?lane=local"),
        { params: Promise.resolve({ agentName: "example-agent" }) },
      );

      const body = await res.json();
      expect(body.type).toBe("idle");
      expect(body.shouldRun).toBe(false);
    });

    it("idle reason is a short non-empty string", async () => {
      mocks.issueFindMany.mockResolvedValue([]);

      const res = await GET(
        request("/api/agents/example-agent/next-task?lane=local"),
        { params: Promise.resolve({ agentName: "example-agent" }) },
      );

      const body = await res.json();
      expect(typeof body.reason).toBe("string");
      expect(body.reason.length).toBeGreaterThan(0);
      expect(body.reason.length).toBeLessThan(200);
    });

    it("idle check does not mutate issues", async () => {
      mocks.issueFindMany.mockResolvedValue([]);

      await GET(
        request("/api/agents/example-agent/next-task?lane=local"),
        { params: Promise.resolve({ agentName: "example-agent" }) },
      );

      expect(mocks.issueFindMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ state: "open" }),
        }),
      );
    });

    it("idle check does not mutate PR-fix queue", async () => {
      mocks.issueFindMany.mockResolvedValue([]);
      mocks.prFixFindMany.mockResolvedValue([]);

      await GET(
        request("/api/agents/example-agent/next-task?lane=local"),
        { params: Promise.resolve({ agentName: "example-agent" }) },
      );

      // listQueuedPrFixItems reads via prisma.prFixQueueItem.findMany
      // An idle check must not create, update, or delete any PR-fix queue items
      expect(mocks.prFixFindMany).toHaveBeenCalled();
    });

    it("idle check does not mutate leases", async () => {
      mocks.issueFindMany.mockResolvedValue([]);

      await GET(
        request("/api/agents/example-agent/next-task?lane=local"),
        { params: Promise.resolve({ agentName: "example-agent" }) },
      );

      // findLeasedIssueIds is a read-only query; no lease mutations should occur
      expect(mocks.findLeasedIssueIds).toHaveBeenCalledWith("example-agent");
    });
  });

  // ─── Retired external grooming mode ────────────────────────────────
  describe("retired mode=groom", () => {
    it("returns 410 for maintainer tokens without queue, issue, or lease reads", async () => {
      const res = await GET(request("/api/agents/groomer/next-task?mode=groom"),
        { params: Promise.resolve({ agentName: "groomer" }) });
      expect(res.status).toBe(410);
      expect((await res.json()).error).toContain("retired");
      expect(mocks.issueFindMany).not.toHaveBeenCalled();
      expect(mocks.prFixFindMany).not.toHaveBeenCalled();
      expect(mocks.findLeasedIssueIds).not.toHaveBeenCalled();
    });

    it("returns 410 for worker-tier bearer tokens", async () => {
      const res = await GET(authedRequest("http://localhost/api/agents/worker/next-task?mode=groom", { token: "test-worker-token" }),
        { params: Promise.resolve({ agentName: "worker" }) });
      expect(res.status).toBe(410);
      expect(mocks.issueFindMany).not.toHaveBeenCalled();
      expect(mocks.prFixFindMany).not.toHaveBeenCalled();
    });
  });

  // ─── PR-fix lane filter tests ──────────────────────────────────────────

  describe("PR-fix lane filter (#1046)", () => {
    function prFixStore(items: any[]) {
      mocks.prFixFindMany.mockImplementation(async ({ where }: any) => {
        let result = items.slice();
        if (where?.status) {
          result = Array.isArray(where.status.in)
            ? result.filter((i) => where.status.in.includes(i.status))
            : result.filter((i) => i.status === where.status);
        }
        if (where?.lane) result = result.filter((i) => i.lane === where.lane);
        return result;
      });
    }
    function prFixItem(id: string, lane: string, extra: Record<string, unknown> = {}) {
      return {
        id, repo: "org/repo", pr: 12, issue: null, branch: "fix/x",
        url: "https://github.com/org/repo/pull/12", title: "Fix", lane,
        status: "QUEUED", reason: "review changes requested", feedback: [],
        evidenceKeys: ["review:1"], author: "bot", generation: 1,
        queuedAt: new Date("2026-01-01T00:00:00Z"),
        updatedAt: new Date("2026-01-01T00:00:00Z"),
        ...extra,
      };
    }

    it("serves NORMAL PR-fix work for a normal configured lane", async () => {
      prFixStore([prFixItem("prfix-1", "NORMAL")]);

      const res = await GET(
        request("/api/agents/example-agent/next-task?lane=local"),
        { params: Promise.resolve({ agentName: "example-agent" }) },
      );

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.type).toBe("followup-pr");
      expect(body.pullRequest.number).toBe(12);
      expect(mocks.prFixFindMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ lane: "NORMAL" }),
        }),
      );
    });

    it("does not coerce a normal lane to NEEDS_HUMAN", async () => {
      prFixStore([prFixItem("prfix-nh", "NEEDS_HUMAN")]);

      const res = await GET(
        request("/api/agents/example-agent/next-task?lane=local"),
        { params: Promise.resolve({ agentName: "example-agent" }) },
      );

      const body = await res.json();
      expect(body.type).toBe("idle");
      expect(mocks.prFixFindMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ lane: "NORMAL" }),
        }),
      );
    });

    it("resolves an alias lane to NORMAL PR-fix work", async () => {
      prFixStore([prFixItem("prfix-1", "NORMAL")]);

      const res = await GET(
        request("/api/agents/example-agent/next-task?lane=normal"),
        { params: Promise.resolve({ agentName: "example-agent" }) },
      );

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.type).toBe("followup-pr");
    });

    it("routes escalation lane to ESCALATED PR-fix work", async () => {
      prFixStore([prFixItem("prfix-e", "ESCALATED")]);

      const res = await GET(
        request("/api/agents/example-agent/next-task?lane=frontier"),
        { params: Promise.resolve({ agentName: "example-agent" }) },
      );

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.type).toBe("followup-pr");
    });

    it("backlog and custom no-role lanes do not pick up PR-fix work", async () => {
      for (const lane of ["backlog", "cloud"]) {
        vi.clearAllMocks();
        prFixStore([prFixItem("prfix-n", "NORMAL"), prFixItem("prfix-e", "ESCALATED")]);
        mocks.issueFindMany.mockResolvedValue([]);
        mocks.findLeasedIssueIds.mockResolvedValue([]);

        const res = await GET(
          request(`/api/agents/example-agent/next-task?lane=${lane}`),
          { params: Promise.resolve({ agentName: "example-agent" }) },
        );

        expect(res.status).toBe(200);
        expect((await res.json()).type).toBe("idle");
        expect(mocks.prFixFindMany).not.toHaveBeenCalled();
      }
    });

    it("escalation lane does not pick up NORMAL PR-fix work", async () => {
      prFixStore([prFixItem("prfix-1", "NORMAL")]);

      const res = await GET(
        request("/api/agents/example-agent/next-task?lane=frontier"),
        { params: Promise.resolve({ agentName: "example-agent" }) },
      );

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.type).toBe("idle");
      expect(mocks.prFixFindMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ lane: "ESCALATED" }),
        }),
      );
    });

    it("returns 400 for an unknown lane", async () => {
      prFixStore([prFixItem("prfix-1", "NORMAL")]);

      const res = await GET(
        request("/api/agents/example-agent/next-task?lane=definitely-not-a-lane"),
        { params: Promise.resolve({ agentName: "example-agent" }) },
      );

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toContain("Invalid lane");
      expect(mocks.prFixFindMany).not.toHaveBeenCalled();
    });
  });

  // ─── Auth tests ──────────────────────────────────────────────────

  describe("auth", () => {
    it("returns 401 when no authorization header is provided", async () => {
      const res = await GET(
        request("/api/agents/example-agent/next-task", "example-agent", false),
        { params: Promise.resolve({ agentName: "example-agent" }) },
      );
      expect(res.status).toBe(401);
    });

    it("returns 401 when bearer token is wrong", async () => {
      const res = await GET(
        new Request("http://localhost/api/agents/example-agent/next-task", {
          headers: { Authorization: "Bearer wrong-token" },
        }),
        { params: Promise.resolve({ agentName: "example-agent" }) },
      );
      expect(res.status).toBe(401);
    });

    it("allows normal worker next-task with valid bearer token", async () => {
      mocks.issueFindMany.mockResolvedValue([
        {
          id: "issue-1",
          number: 42,
          title: "Fix login bug",
          url: "https://github.com/org/repo/issues/42",
          labels: ["priority/p0", "status/ready"],
          currentLane: "local",
          decomposed: false,
          repository: { fullName: "org/repo" },
        },
      ]);

      const res = await GET(
        request("/api/agents/example-agent/next-task?lane=local"),
        { params: Promise.resolve({ agentName: "example-agent" }) },
      );

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.type).toBe("implement");
      expect(body.issue.number).toBe(42);
    });

    it("unauthorized normal request does not call pr-fix, issues, or leases", async () => {
      const res = await GET(
        request("/api/agents/example-agent/next-task", "example-agent", false),
        { params: Promise.resolve({ agentName: "example-agent" }) },
      );

      expect(res.status).toBe(401);
      expect(mocks.issueFindMany).not.toHaveBeenCalled();
      expect(mocks.prFixFindMany).not.toHaveBeenCalled();
      expect(mocks.findLeasedIssueIds).not.toHaveBeenCalled();
    });

    it("unauthorized groom request does not call issues, pr-fix, or leases", async () => {
      const res = await GET(
        request("/api/agents/groomer/next-task?mode=groom", "groomer", false),
        { params: Promise.resolve({ agentName: "groomer" }) },
      );

      expect(res.status).toBe(401);
      expect(mocks.issueFindMany).not.toHaveBeenCalled();
      expect(mocks.prFixFindMany).not.toHaveBeenCalled();
      expect(mocks.findLeasedIssueIds).not.toHaveBeenCalled();
    });
  });

  it("ships a flagged REVIEW_FEEDBACK hand-out with the conflict flag and the rebase instruction (#1689)", async () => {
    const flagged = {
      ...prFixRow(14),
      type: "REVIEW_FEEDBACK",
      reason: "Review feedback needs fixes",
      feedback: ["rename the helper"],
      conflictState: "CONFLICTING",
      conflictHeadSha: "b".repeat(40),
      conflictFlaggedAt: new Date("2026-11-08T13:00:00.000Z"),
    };
    mocks.prFixFindMany.mockResolvedValue([flagged]);
    mocks.prFixFindUnique.mockImplementation(async ({ where }: any) =>
      where.id === flagged.id ? flagged : null,
    );
    const body = await (
      await GET(request(exclusionUrl()), {
        params: Promise.resolve({ agentName: "example-agent" }),
      })
    ).json();
    expect(body.type).toBe("followup-pr");
    expect(body.prFixItem.fixType).toBe("REVIEW_FEEDBACK");
    expect(body.mergeConflict).toEqual({
      observedHeadSha: "b".repeat(40),
      flaggedAt: "2026-11-08T13:00:00.000Z",
    });
    expect(body.reasons[0]).toBe("Review feedback needs fixes");
    expect(
      body.reasons.some(
        (entry: string) =>
          entry.includes("Merge conflict flag") &&
          entry.includes("b".repeat(40)) &&
          entry.includes("rebase"),
      ),
    ).toBe(true);
  });

  it("omits the conflict fields from an unflagged review hand-out (#1689)", async () => {
    const plain = {
      ...prFixRow(15),
      type: "REVIEW_FEEDBACK",
      reason: "Review feedback needs fixes",
      feedback: [],
    };
    mocks.prFixFindMany.mockResolvedValue([plain]);
    mocks.prFixFindUnique.mockImplementation(async ({ where }: any) =>
      where.id === plain.id ? plain : null,
    );
    const body = await (
      await GET(request(exclusionUrl()), {
        params: Promise.resolve({ agentName: "example-agent" }),
      })
    ).json();
    expect(body.type).toBe("followup-pr");
    expect("mergeConflict" in body).toBe(false);
    expect(body.reasons).toEqual(["Review feedback needs fixes"]);
  });

  it("keeps a REBASE-dispatched hand-out plain when the type flipped to REVIEW_FEEDBACK mid-attempt (#1689 review)", async () => {
    // The attempt was issued on the mechanical rebase lane (attemptType
    // stamped REBASE); a later re-observation rewrote the mutable type to
    // REVIEW_FEEDBACK while the live conflict marker stayed. The hand-out is
    // still the REBASE lane — it must not ship the review conflict flag or
    // the rebase-before-review-fixes instruction.
    const row: any = {
      ...prFixRow(16),
      type: "REVIEW_FEEDBACK",
      attemptType: "REBASE",
      reason: "Review feedback needs fixes",
      feedback: ["rename the helper"],
      conflictState: "CONFLICTING",
      conflictHeadSha: "c".repeat(40),
      conflictFlaggedAt: new Date("2026-11-08T14:00:00.000Z"),
    };
    mocks.prFixFindMany.mockImplementation(async () => [row]);
    mocks.prFixFindUnique.mockImplementation(async ({ where }: any) =>
      where.id === row.id ? { ...row } : null,
    );
    const body = await (
      await GET(request(capableExclusionUrl()), {
        params: Promise.resolve({ agentName: "example-agent" }),
      })
    ).json();
    expect(body.type).toBe("followup-pr");
    expect(body.prFixItem.fixType).toBe("REBASE");
    expect("mergeConflict" in body).toBe(false);
    expect(
      body.reasons.some((entry: string) => entry.includes("Merge conflict flag")),
    ).toBe(false);
  });

  it("ships the canonical mechanical wall on a prerequisite-flipped REBASE hand-out (#1817)", async () => {
    // #1817: the prerequisite flip preserves the review work's reason/feedback
    // on the row (the restore needs them), so the hand-out carries NO persisted
    // wall. The hand-out boundary composes the canonical #1327 rebase work item
    // instead: the rebase executor receives the mechanical contract — including
    // the structured-refusal instruction the model phase depends on — not
    // review findings it must not act on.
    const row: any = {
      ...prFixRow(18),
      type: "REVIEW_FEEDBACK",
      attemptType: "REBASE",
      reason: "Review feedback needs fixes",
      feedback: ["rename the helper"],
      conflictState: "CONFLICTING",
      conflictHeadSha: "e".repeat(40),
      conflictFlaggedAt: new Date("2026-11-08T16:00:00.000Z"),
    };
    mocks.prFixFindMany.mockImplementation(async () => [row]);
    mocks.prFixFindUnique.mockImplementation(async ({ where }: any) =>
      where.id === row.id ? { ...row } : null,
    );
    const body = await (
      await GET(request(capableExclusionUrl()), {
        params: Promise.resolve({ agentName: "example-agent" }),
      })
    ).json();
    expect(body.type).toBe("followup-pr");
    expect(body.prFixItem.fixType).toBe("REBASE");
    const canonical = rebaseWorkItem("CONFLICTING");
    expect(body.reasons).toEqual([canonical.reason, canonical.feedback]);
    expect(body.reasons.some((entry: string) => entry.includes("rename the helper")), "the review findings do not ship as rebase work").toBe(
      false,
    );
    expect(body.reasons.some((entry: string) => entry.includes("MECHANICALLY ONLY")), "the structured-refusal contract ships").toBe(
      true,
    );
  });

  it("ships a pure rebase row's persisted wall untouched (#1817)", async () => {
    // The mirror: a row that IS the mechanical work carries the persisted wall
    // (reason + feedback ARE the work item), so the hand-out ships them as-is.
    const canonical = rebaseWorkItem("CONFLICTING");
    const row: any = {
      ...prFixRow(19),
      type: "REBASE",
      attemptType: "REBASE",
      reason: canonical.reason,
      feedback: [canonical.feedback],
      conflictState: "CONFLICTING",
      conflictHeadSha: "f".repeat(40),
      conflictFlaggedAt: new Date("2026-11-08T17:00:00.000Z"),
    };
    mocks.prFixFindMany.mockImplementation(async () => [row]);
    mocks.prFixFindUnique.mockImplementation(async ({ where }: any) =>
      where.id === row.id ? { ...row } : null,
    );
    const body = await (
      await GET(request(capableExclusionUrl()), {
        params: Promise.resolve({ agentName: "example-agent" }),
      })
    ).json();
    expect(body.reasons).toEqual([canonical.reason, canonical.feedback]);
  });

  it("ships the conflict flag on a REVIEW_FEEDBACK-dispatched hand-out after the type flipped to REBASE (#1689 review)", async () => {
    // The mirror flip: the attempt was issued as review feedback, a later
    // CONFLICTING re-observation rewrote the mutable type. The dispatched
    // lane is still REVIEW_FEEDBACK, so the hand-out keeps the flag and the
    // rebase-before-review-fixes instruction.
    const row: any = {
      ...prFixRow(17),
      type: "REBASE",
      attemptType: "REVIEW_FEEDBACK",
      reason: "Review feedback needs fixes",
      feedback: [],
      conflictState: "CONFLICTING",
      conflictHeadSha: "d".repeat(40),
      conflictFlaggedAt: new Date("2026-11-08T15:00:00.000Z"),
    };
    mocks.prFixFindMany.mockImplementation(async () => [row]);
    mocks.prFixFindUnique.mockImplementation(async ({ where }: any) =>
      where.id === row.id ? { ...row } : null,
    );
    const body = await (
      await GET(request(exclusionUrl()), {
        params: Promise.resolve({ agentName: "example-agent" }),
      })
    ).json();
    expect(body.type).toBe("followup-pr");
    expect(body.prFixItem.fixType).toBe("REVIEW_FEEDBACK");
    expect(body.mergeConflict).toEqual({
      observedHeadSha: "d".repeat(40),
      flaggedAt: "2026-11-08T15:00:00.000Z",
    });
    expect(
      body.reasons.some(
        (entry: string) =>
          entry.includes("Merge conflict flag") && entry.includes("d".repeat(40)),
      ),
    ).toBe(true);
  });
});

describe("GET /api/agents/[agentName]/next-task — bound worker scope (#1129)", () => {
  it("denies a bound worker requesting another agent's task", async () => {
    const res = await GET(
      authedRequest("http://localhost/api/agents/bravo/next-task", { token: "bound-token" }),
      { params: Promise.resolve({ agentName: "bravo" }) },
    );
    expect(res.status).toBe(403);
  });

  it("denies an unbound legacy worker token", async () => {
    const res = await GET(
      authedRequest("http://localhost/api/agents/alpha/next-task", { token: "test-worker-token" }),
      { params: Promise.resolve({ agentName: "alpha" }) },
    );
    expect(res.status).toBe(403);
  });
});

describe("GET /api/agents/[agentName]/next-task — capacity-scoped handoff cooldowns (#1256)", () => {
  beforeEach(() => {
    delete process.env.DISPATCH_AUTH_MODE;
    resetAuthCaches();
    vi.clearAllMocks();
    mocks.prFixFindMany.mockResolvedValue([]);
    mocks.issueFindMany.mockResolvedValue([]);
    mocks.findLeasedIssueIds.mockResolvedValue([]);
    mocks.prFixUpdateMany.mockResolvedValue({ count: 1 });
    mocks.prFixFindUnique.mockResolvedValue(null);
    mocks.prFixFindUniqueByRepo.mockResolvedValue(null);
    mocks.capacityHandoffFindMany.mockResolvedValue([]);
    mocks.capacityHandoffDeleteMany.mockResolvedValue({ count: 0 });
  });

  function cooledPrRow(): any {
    return {
      id: "prfix-cooled",
      repo: "org/repo",
      pr: 70,
      issue: null,
      branch: "work/70",
      url: "https://github.com/org/repo/pull/70",
      lane: "NORMAL",
      status: "QUEUED",
      reason: "review changes requested",
      feedback: [],
      generation: 1,
      queuedAt: new Date("2026-01-01T00:00:00Z"),
      updatedAt: new Date("2026-01-01T00:00:00Z"),
      dispatchedAt: null,
      dispatchedGeneration: null,
      postDispatchEvidenceKeys: [],
      agentHandouts: [],
    };
  }

  it("rejects a malformed capacity query", async () => {
    const res = await GET(
      request(`/api/agents/example-agent/next-task?capacity=${"x".repeat(250)}`),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );
    expect(res.status).toBe(400);
  });

  it("does not re-hand a cooled PR-fix attempt to the exhausted capacity, but hands it to an unrelated capacity", async () => {
    const row = cooledPrRow();
    mocks.prFixFindMany.mockResolvedValue([row]);
    mocks.prFixUpdateMany.mockImplementation(async ({ where, data }: any) => {
      if (row.id !== where.id) return { count: 0 };
      if (where.generation !== undefined && row.generation !== where.generation) return { count: 0 };
      applyUpdate(row, data);
      return { count: 1 };
    });
    mocks.prFixFindUnique.mockImplementation(async () => ({
      reason: row.reason, feedback: row.feedback, generation: row.generation,
      status: row.status, lane: row.lane, agentHandouts: row.agentHandouts,
    }));
    mocks.capacityHandoffFindMany.mockResolvedValue([
      { kind: "pr_fix", capacity: "model-a", repoFullName: "org/repo", issueNumber: null, prNumber: 70 },
    ]);

    // The exhausted capacity is suppressed; with no other work it goes idle.
    const cooled = await GET(
      request("/api/agents/example-agent/next-task?lane=local&capacity=model-a"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );
    expect((await cooled.json()).type).toBe("idle");

    // An unrelated capacity still gets the work — the cooldown is scoped.
    const unrelated = await GET(
      request("/api/agents/example-agent/next-task?lane=local&capacity=model-b"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );
    const body = await unrelated.json();
    expect(body.type).toBe("followup-pr");
    expect(body.pullRequest.number).toBe(70);
    expect(body.prFixItem).toMatchObject({ id: row.id, generation: 1 });
  });

  it("suppresses a cooled issue only for the exhausted capacity; undeclared workers skip conservatively", async () => {
    mocks.issueFindMany.mockResolvedValue([independentIssue(101)]);
    mocks.capacityHandoffFindMany.mockResolvedValue([
      { kind: "issue", capacity: "model-a", repoFullName: "org/repo", issueNumber: 101, prNumber: null },
    ]);

    const exhausted = await GET(
      request("/api/agents/example-agent/next-task?lane=local&capacity=model-a"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );
    expect((await exhausted.json()).type).toBe("idle");

    // Fail-closed for workers that declare no capacity: Dispatch cannot prove
    // they are not the exhausted capacity.
    const undeclared = await GET(
      request("/api/agents/example-agent/next-task?lane=local"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );
    expect((await undeclared.json()).type).toBe("idle");

    const unrelated = await GET(
      request("/api/agents/example-agent/next-task?lane=local&capacity=model-b"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );
    const body = await unrelated.json();
    expect(body.type).toBe("implement");
    expect(body.issue.number).toBe(101);
  });

  it("resumes normal dispatch once no active cooldown exists (expiry is lazy)", async () => {
    mocks.issueFindMany.mockResolvedValue([independentIssue(101)]);
    // The route filters by `cooldownUntil > now`; expiry simply means the row
    // no longer comes back from the active read.
    mocks.capacityHandoffFindMany.mockResolvedValue([]);

    const res = await GET(
      request("/api/agents/example-agent/next-task?lane=local&capacity=model-a"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );
    const body = await res.json();
    expect(body.type).toBe("implement");
    expect(body.issue.number).toBe(101);
  });

  it("dispatches without capacity suppression when the cooldown read fails (availability over strictness)", async () => {
    mocks.issueFindMany.mockResolvedValue([independentIssue(101)]);
    mocks.capacityHandoffFindMany.mockRejectedValue(new Error("db down"));

    const res = await GET(
      request("/api/agents/example-agent/next-task?lane=local&capacity=model-a"),
      { params: Promise.resolve({ agentName: "example-agent" }) },
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.type).toBe("implement");
    expect(body.issue.number).toBe(101);
  });
});

describe("GET /api/agents/[agentName]/next-task — CI park deferral suppression (#495)", () => {
  beforeEach(() => {
    delete process.env.DISPATCH_AUTH_MODE;
    resetAuthCaches();
    vi.clearAllMocks();
    mocks.prFixFindMany.mockResolvedValue([]);
    mocks.issueFindMany.mockResolvedValue([]);
    mocks.findLeasedIssueIds.mockResolvedValue([]);
    mocks.prFixUpdateMany.mockResolvedValue({ count: 1 });
    mocks.prFixFindUnique.mockResolvedValue(null);
    mocks.prFixFindUniqueByRepo.mockResolvedValue(null);
    mocks.capacityHandoffFindMany.mockResolvedValue([]);
    mocks.capacityHandoffDeleteMany.mockResolvedValue({ count: 0 });
  });

  /** A QUEUED pr-fix row whose CI park deferral column is configurable. */
  function ciParkRow(ciParkState?: string | null): any {
    return {
      id: "prfix-77", repo: "org/repo", pr: 77, issue: null,
      url: "https://github.com/org/repo/pull/77", lane: "NORMAL",
      status: "QUEUED", reason: "checks failing", feedback: [],
      evidenceKeys: [], author: "bot", generation: 2, agentHandouts: [],
      ...(ciParkState !== undefined ? { ciParkState } : {}),
    };
  }

  const url = "/api/agents/example-agent/next-task?lane=local";

  it("suppresses the hand-out while the deferral is active, for ANY polling agent", async () => {
    // Suppression is PER-ITEM and GLOBAL: the notice's agentName is transport
    // identity only, so a different polling agent is held back too.
    mocks.prFixFindMany.mockResolvedValue([ciParkRow("active")]);
    const response = await GET(request(url), { params: Promise.resolve({ agentName: "example-agent" }) });

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.type).toBe("idle");
    // No stamp, no claim: the item is never written while suppression holds.
    expect(mocks.prFixUpdateMany).not.toHaveBeenCalled();
  });

  it("emits the [next-task-pr-fix] diagnostic whose reason names the active deferral", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      mocks.prFixFindMany.mockResolvedValue([ciParkRow("active")]);
      await GET(request(url), { params: Promise.resolve({ agentName: "example-agent" }) });
      expect(info).toHaveBeenCalledWith(
        "[next-task-pr-fix]",
        expect.objectContaining({
          repoFullName: "org/repo",
          pullRequestNumber: 77,
          generation: 2,
          reason: "ci-park-active",
        }),
      );
    } finally {
      info.mockRestore();
    }
  });

  it.each([
    ["a lifecycle-never-recorded row (absent column)", ciParkRow()],
    ["an explicit null ciParkState", ciParkRow(null)],
    ["a released deferral", ciParkRow("released")],
    ["a settled deferral", ciParkRow("settled")],
  ])("%s dispatches normally", async (_name, row) => {
    mocks.prFixFindMany.mockResolvedValue([row]);
    const response = await GET(request(url), { params: Promise.resolve({ agentName: "example-agent" }) });

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.type).toBe("followup-pr");
    expect(body.prFixItem.id).toBe(row.id);
  });

  it("pins the composed guards: both the stamp and the claim where exclude ONLY active deferrals", async () => {
    mocks.prFixFindMany.mockResolvedValue([ciParkRow()]);
    mocks.issueFindMany.mockResolvedValue([]);
    await GET(request(url), { params: Promise.resolve({ agentName: "example-agent" }) });

    // Two item writes per successful hand-out: the stamp (#1119) and the
    // claim (#1133). Both carry the #495 guard as an AND group whose OR
    // alternatives are spelled NULL-inclusively (Prisma `{ not: "active" }`
    // does not match NULL rows — the explicit null arm is the pin).
    const calls = mocks.prFixUpdateMany.mock.calls as Array<[{ where: any }, any]>;
    expect(calls).toHaveLength(2);
    for (const [{ where }] of calls) {
      const group = (where.AND ?? []).find((g: any) => Array.isArray(g.OR) && g.OR.some((cond: any) => "ciParkState" in cond));
      expect(group).toBeDefined();
      expect(group.OR).toEqual([{ ciParkState: null }, { ciParkState: { not: "active" } }]);
    }
    // The stamp's first-hand-out pin survives the composition intact.
    const stampWhere = calls[0][0].where;
    const stampedOr = stampWhere.AND.find((g: any) => Array.isArray(g.OR) && g.OR.some((cond: any) => "dispatchedGeneration" in cond));
    expect(stampedOr.OR).toEqual([{ dispatchedGeneration: null }, { dispatchedGeneration: { not: 2 } }]);
  });

  it("a deferral that activates between the queue read and the hand-out stops both the stamp and the claim", async () => {
    // Race-hardening: the listing carried the pre-deferral row, but a
    // concurrent cipark commit lands before the stamp evaluates — the
    // simulator flips the row exactly there. NULL and inactive states keep
    // passing both pins; the active one fails them (count 0).
    const row = ciParkRow();
    mocks.prFixFindMany.mockResolvedValue([row]);
    mocks.prFixFindUnique.mockImplementation(async () => row);
    mocks.prFixUpdateMany.mockImplementation(async ({ where, data }: any) => {
      row.ciParkState = "active";
      if (where.NOT) {
        // The claim: id/generation/status, the per-agent NOT append pin, and
        // the #495 AND group.
        if (row.id !== where.id || row.generation !== where.generation || row.status !== where.status) return { count: 0 };
        if (Array.isArray(row.agentHandouts) && row.agentHandouts.includes(where.NOT.agentHandouts?.has)) return { count: 0 };
        for (const group of where.AND ?? []) {
          if (Array.isArray(group.OR) && !group.OR.some((cond: any) => matchesNullableColumnCondition(row, cond))) return { count: 0 };
        }
        applyUpdate(row, data);
        return { count: 1 };
      }
      if (!matchesFirstHandOut(row, where)) return { count: 0 };
      applyUpdate(row, data);
      return { count: 1 };
    });

    const response = await GET(request(url), { params: Promise.resolve({ agentName: "example-agent" }) });
    const body = await response.json();
    // The stamp missed (row active) and the claim's guard refused: no
    // hand-out record materialized and the item stays queue-owned.
    expect(body.type).toBe("idle");
    expect(row.agentHandouts).toEqual([]);
    expect(row.dispatchedGeneration ?? null).toBeNull();
  });
});

// ─── #1901: approved-advisory first-hand-out hold ───────────────────────────
//
// Under DISPATCH_APPROVED_ADVISORY_MODE=hold, a REVIEW_FEEDBACK row whose
// stored findings the machine surface proves advisory-only on a PR whose
// current head carries an authoritative approval is not handed out — the row
// stays QUEUED and the next poll re-decides. This covers a row admitted before
// the mode flip on its FIRST hand-out, not only after a stale hand-out (the
// recovery gate in the reclaim sweep). Every unproven arm fails open.

describe("GET /api/agents/[agentName]/next-task — approved-advisory hand-out hold (#1901)", () => {
  const ADV_HEAD = "76cb576500000000000000000000000000000000";
  const ADV_OTHER_HEAD = "5d8ad35800000000000000000000000000000000";
  const ADV_AI_INFO = '<!-- ai-pr-reviewer:{"review_result":"findings","open_findings":[{"severity":"info","message":"naming nit"}]} -->';
  const ADV_AI_MAJOR = '<!-- ai-pr-reviewer:{"review_result":"findings","open_findings":[{"severity":"major","message":"real bug"}]} -->';
  const url = "/api/agents/example-agent/next-task?lane=local";

  beforeEach(() => {
    delete process.env.DISPATCH_AUTH_MODE;
    resetAuthCaches();
    vi.clearAllMocks();
    mocks.prFixFindMany.mockResolvedValue([]);
    mocks.issueFindMany.mockResolvedValue([]);
    mocks.findLeasedIssueIds.mockResolvedValue([]);
    mocks.prFixUpdateMany.mockResolvedValue({ count: 1 });
    mocks.prFixFindUnique.mockResolvedValue(null);
    mocks.prFixFindUniqueByRepo.mockResolvedValue(null);
    mocks.capacityHandoffFindMany.mockResolvedValue([]);
    mocks.capacityHandoffDeleteMany.mockResolvedValue({ count: 0 });
    // Fail-open defaults: no approval and no machine surface never hold.
    // #1922: the successor evidence reconciliation reads the same two
    // surfaces before every non-REBASE hand-out, so the head must be READABLE
    // here (an unreadable head defers the hand-out) and the reviews empty.
    mocks.gprsHeadSha.mockResolvedValue(ADV_HEAD);
    mocks.gprsReviews.mockResolvedValue([]);
    delete process.env.DISPATCH_APPROVED_ADVISORY_MODE;
    // #1901: the recovery gate only trusts a machine surface from a
    // configured reviewer publisher (#1833); these rows record that publisher.
    process.env.PR_REVIEWER_IDENTITIES = "saffron[bot]";
  });

  afterEach(() => {
    delete process.env.DISPATCH_APPROVED_ADVISORY_MODE;
    delete process.env.PR_REVIEWER_IDENTITIES;
  });

  /** A QUEUED REVIEW_FEEDBACK row carrying machine-surfaced review findings. */
  function advisoryRow(feedback: string[], overrides: Record<string, unknown> = {}): any {
    return {
      id: "prfix-901", repo: "org/repo", pr: 901, issue: null,
      url: "https://github.com/org/repo/pull/901", lane: "NORMAL",
      status: "QUEUED", reason: "PR review: findings carried without a blocking verdict",
      feedback, evidenceKeys: [], author: "bot", generation: 1, agentHandouts: [],
      type: "REVIEW_FEEDBACK",
      // #1901: every body was published by the configured reviewer above.
      feedbackPublishers: feedback.map(() => "saffron[bot]"),
      ...overrides,
    };
  }

  function advApproval(commitId: string | null = ADV_HEAD, actor = "saffron[bot]") {
    return [{ id: 6421295035, user: actor, state: "APPROVED", submittedAt: "2026-12-19T03:33:03Z", commitId, body: null }];
  }

  it("defers the first hand-out of an approved advisory row under hold mode", async () => {
    process.env.DISPATCH_APPROVED_ADVISORY_MODE = "hold";
    mocks.gprsHeadSha.mockResolvedValue(ADV_HEAD);
    mocks.gprsReviews.mockResolvedValue(advApproval());
    mocks.prFixFindMany.mockResolvedValue([advisoryRow([ADV_AI_INFO])]);
    const response = await GET(request(url), { params: Promise.resolve({ agentName: "example-agent" }) });
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.type).toBe("idle");
    // The hold lands before any row write: no stamp, no claim, no watermark.
    expect(mocks.prFixUpdateMany).not.toHaveBeenCalled();
  });

  it("emits the [next-task-pr-fix] diagnostic whose reason names the hold", async () => {
    process.env.DISPATCH_APPROVED_ADVISORY_MODE = "hold";
    mocks.gprsHeadSha.mockResolvedValue(ADV_HEAD);
    mocks.gprsReviews.mockResolvedValue(advApproval());
    mocks.prFixFindMany.mockResolvedValue([advisoryRow([ADV_AI_INFO])]);
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      await GET(request(url), { params: Promise.resolve({ agentName: "example-agent" }) });
      expect(info).toHaveBeenCalledWith(
        "[next-task-pr-fix]",
        expect.objectContaining({
          repoFullName: "org/repo",
          pullRequestNumber: 901,
          generation: 1,
          reason: "approved-advisory-hold",
        }),
      );
    } finally {
      info.mockRestore();
    }
  });

  it("hands the same row out under the default work mode without any forge read", async () => {
    mocks.prFixFindMany.mockResolvedValue([advisoryRow([ADV_AI_INFO])]);
    const body = await (await GET(request(url), { params: Promise.resolve({ agentName: "example-agent" }) })).json();
    expect(body.type).toBe("followup-pr");
    expect(body.prFixItem.id).toBe("prfix-901");
    // The mode gate short-circuits before the approval read. #1922:
    // the successor evidence reconciliation reads the forge for every
    // non-REBASE hand-out, so the per-poll saving the gate used to buy
    // is gone — the approval read simply does not decide the hand-out.
  });

  it("hands the row out under hold mode when a LATER stored body carries a mandatory finding", async () => {
    process.env.DISPATCH_APPROVED_ADVISORY_MODE = "hold";
    mocks.gprsHeadSha.mockResolvedValue(ADV_HEAD);
    mocks.gprsReviews.mockResolvedValue(advApproval());
    // The row accumulated an advisory payload AND a later major finding: the
    // combined proof is mandatory, so the hand-out proceeds (#1901 review).
    mocks.prFixFindMany.mockResolvedValue([advisoryRow([ADV_AI_INFO, ADV_AI_MAJOR])]);
    const body = await (await GET(request(url), { params: Promise.resolve({ agentName: "example-agent" }) })).json();
    expect(body.type).toBe("followup-pr");
    expect(body.prFixItem.id).toBe("prfix-901");
  });

  it("hands the row out under hold mode when no authoritative approval exists", async () => {
    process.env.DISPATCH_APPROVED_ADVISORY_MODE = "hold";
    mocks.gprsHeadSha.mockResolvedValue(ADV_HEAD);
    mocks.gprsReviews.mockResolvedValue([]);
    mocks.prFixFindMany.mockResolvedValue([advisoryRow([ADV_AI_INFO])]);
    const body = await (await GET(request(url), { params: Promise.resolve({ agentName: "example-agent" }) })).json();
    expect(body.type).toBe("followup-pr");
  });

  it("hands the row out under hold mode when the approval binds an older head", async () => {
    process.env.DISPATCH_APPROVED_ADVISORY_MODE = "hold";
    mocks.gprsHeadSha.mockResolvedValue(ADV_HEAD);
    mocks.gprsReviews.mockResolvedValue(advApproval(ADV_OTHER_HEAD));
    mocks.prFixFindMany.mockResolvedValue([advisoryRow([ADV_AI_INFO])]);
    const body = await (await GET(request(url), { params: Promise.resolve({ agentName: "example-agent" }) })).json();
    expect(body.type).toBe("followup-pr");
  });

  it("never gates non-REVIEW_FEEDBACK rows", async () => {
    process.env.DISPATCH_APPROVED_ADVISORY_MODE = "hold";
    mocks.gprsHeadSha.mockResolvedValue(ADV_HEAD);
    mocks.gprsReviews.mockResolvedValue(advApproval());
    mocks.prFixFindMany.mockResolvedValue([advisoryRow([ADV_AI_INFO], { type: "CI_FAILURE" })]);
    const body = await (await GET(request(url), { params: Promise.resolve({ agentName: "example-agent" }) })).json();
    expect(body.type).toBe("followup-pr");
    // The type gate skips the approval read entirely. #1922: the successor
    // evidence reconciliation still reads the forge for this hand-out.
  });

  it("hands the row out under hold mode when no publisher provenance is recorded", async () => {
    process.env.DISPATCH_APPROVED_ADVISORY_MODE = "hold";
    mocks.gprsHeadSha.mockResolvedValue(ADV_HEAD);
    mocks.gprsReviews.mockResolvedValue(advApproval());
    // A legacy row (or any row whose bodies carry no recorded publisher):
    // the machine surface proves nothing, so the gate fails open (#1901).
    mocks.prFixFindMany.mockResolvedValue([advisoryRow([ADV_AI_INFO], { feedbackPublishers: [] })]);
    const body = await (await GET(request(url), { params: Promise.resolve({ agentName: "example-agent" }) })).json();
    expect(body.type).toBe("followup-pr");
    expect(body.prFixItem.id).toBe("prfix-901");
  });

  it("hands the row out under hold mode when the machine surface was published by a foreign publisher", async () => {
    process.env.DISPATCH_APPROVED_ADVISORY_MODE = "hold";
    mocks.gprsHeadSha.mockResolvedValue(ADV_HEAD);
    mocks.gprsReviews.mockResolvedValue(advApproval());
    // The look-alike attack (#1901 review): a body carrying an advisory
    // machine surface that was NOT published by a configured reviewer is no
    // suppression authority — the row dispatches exactly as before.
    mocks.prFixFindMany.mockResolvedValue([advisoryRow([ADV_AI_INFO], { feedbackPublishers: ["someone-else"] })]);
    const body = await (await GET(request(url), { params: Promise.resolve({ agentName: "example-agent" }) })).json();
    expect(body.type).toBe("followup-pr");
    expect(body.prFixItem.id).toBe("prfix-901");
  });

  it("hands the row out under hold mode when ANY stored body carries a foreign publisher", async () => {
    process.env.DISPATCH_APPROVED_ADVISORY_MODE = "hold";
    mocks.gprsHeadSha.mockResolvedValue(ADV_HEAD);
    mocks.gprsReviews.mockResolvedValue(advApproval());
    // Mixed provenance: one reviewer-published body and one foreign body —
    // the set cannot be proven, so the hand-out proceeds (fail open).
    mocks.prFixFindMany.mockResolvedValue([
      advisoryRow([ADV_AI_INFO, ADV_AI_INFO], { feedbackPublishers: ["saffron[bot]", "someone-else"] }),
    ]);
    const body = await (await GET(request(url), { params: Promise.resolve({ agentName: "example-agent" }) })).json();
    expect(body.type).toBe("followup-pr");
  });

  it("hands the row out under hold mode when the stored feedback carries no machine surface", async () => {
    process.env.DISPATCH_APPROVED_ADVISORY_MODE = "hold";
    mocks.gprsHeadSha.mockResolvedValue(ADV_HEAD);
    mocks.gprsReviews.mockResolvedValue(advApproval());
    // Prose feedback carries no machine surface: the set is unprovable under
    // ANY head binding, so the binding-agnostic floor skips both forge reads
    // for a row that can never be held (#1901 review: per-poll cost).
    mocks.prFixFindMany.mockResolvedValue([advisoryRow(["This test could be named more clearly."])]);
    const body = await (await GET(request(url), { params: Promise.resolve({ agentName: "example-agent" }) })).json();
    expect(body.type).toBe("followup-pr");
    expect(body.prFixItem.id).toBe("prfix-901");
    // #1922: the successor evidence reconciliation reads the forge for
    // this hand-out even though the approval read is skipped.
  });
});

// ─── #1503: escalation-lane (frontier) exclusivity at hand-out ──────────────
//
// A row linked to a frontier-classified issue is escalation-authoritative no
// matter how it was classified at enqueue. The declared-normal poll must be
// refused and the queued row corrected; the escalation poll keeps serving; the
// mechanical REBASE lane (#1327) is the declared exception.

describe("GET next-task escalation-lane exclusivity (#1503)", () => {
  beforeEach(() => {
    delete process.env.DISPATCH_AUTH_MODE;
    // REBASE admission runs for `example-agent` (the declared exception's
    // pool), mirroring the main describe's harness defaults.
    process.env.DISPATCH_REBASE_AGENTS = "example-agent";
    resetAuthCaches();
    vi.clearAllMocks();
    mocks.prFixFindMany.mockResolvedValue([]);
    mocks.linkedRows = [];
    mocks.prFixTransactionError = null;
    mocks.prFixTxSurfaces = [];
    mocks.prFixUpdateMany.mockResolvedValue({ count: 1 });
    mocks.prFixHistoryCreate.mockResolvedValue({});
    mocks.issueFindMany.mockResolvedValue([]);
    mocks.issueFindFirst.mockResolvedValue(null);
    // #1503 review: the fence's locked parent read defaults to "no linked
    // issue row" (definitive NOT_ESCALATED) unless a test scripts it.
    mocks.issueFindFirstLocked.mockResolvedValue(null);
    mocks.findLeasedIssueIds.mockResolvedValue([]);
    mocks.fetchPullRequestLabels.mockResolvedValue([]);
    mocks.fetchPullRequestHeadSha.mockResolvedValue(null);
    mocks.prFixFindUniqueByRepo.mockResolvedValue(null);
  });
  afterEach(() => {
    delete process.env.DISPATCH_REBASE_AGENTS;
  });

  function frontierLinkedRow(pr = 40) {
    return {
      id: `prfix-${pr}`, repo: "org/repo", pr, issue: 737,
      url: `https://github.com/org/repo/pull/${pr}`, lane: "NORMAL", status: "QUEUED",
      reason: "PR review: CHANGES_REQUESTED", feedback: [], evidenceKeys: [], author: "bot",
      generation: 1, agentHandouts: [],
    };
  }

  it("refuses a misclassified frontier row for the normal lane and issues the safe correction", async () => {
    const row = frontierLinkedRow();
    mocks.prFixFindMany.mockResolvedValue([row]);
    mocks.issueFindFirst.mockResolvedValue({ currentLane: "frontier" });
    const body = await (
      await GET(request("/api/agents/example-agent/next-task?lane=local"), {
        params: Promise.resolve({ agentName: "example-agent" }),
      })
    ).json();
    // Nothing handed out to the shared lane...
    expect(body.type).toBe("idle");
    // ...and the queued-row correction CAS fired with the live-attempt pins.
    const cas = mocks.prFixUpdateMany.mock.calls.map(([args]: any) => args)
      .find((args: any) => args.data?.lane === "ESCALATED");
    expect(cas).toBeTruthy();
    expect(cas.where).toMatchObject({
      id: row.id,
      lane: "NORMAL",
      status: "QUEUED",
      generation: 1,
      agentHandouts: { equals: [] },
    });
    expect(cas.where.OR).toEqual([
      { dispatchedGeneration: null },
      { dispatchedGeneration: { not: 1 } },
    ]);
    expect(mocks.prFixHistoryCreate).toHaveBeenCalled();
  });

  it("refuses an already-ESCALATED row for the normal lane without touching it", async () => {
    const row = { ...frontierLinkedRow(41), lane: "ESCALATED" };
    mocks.prFixFindMany.mockResolvedValue([row]);
    const body = await (
      await GET(request("/api/agents/example-agent/next-task?lane=local"), {
        params: Promise.resolve({ agentName: "example-agent" }),
      })
    ).json();
    expect(body.type).toBe("idle");
    expect(mocks.prFixUpdateMany).not.toHaveBeenCalled();
  });

  it("serves an ESCALATED row to the frontier lane", async () => {
    const row = { ...frontierLinkedRow(42), lane: "ESCALATED" };
    mocks.prFixFindMany.mockResolvedValue([row]);
    mocks.prFixFindUnique.mockImplementation(async ({ where }: any) => (where.id === row.id ? row : null));
    const body = await (
      await GET(request("/api/agents/example-agent/next-task?lane=frontier"), {
        params: Promise.resolve({ agentName: "example-agent" }),
      })
    ).json();
    expect(body.type).toBe("followup-pr");
    expect(body.prFixItem.id).toBe(row.id);
  });

  it("hands a REBASE row out on the normal lane despite a frontier link (#1327 exception)", async () => {
    const row = {
      ...frontierLinkedRow(43),
      type: "REBASE",
      reason: "Mechanical rebase: PR CONFLICTING against base (#1327)",
    };
    mocks.prFixFindMany.mockResolvedValue([row]);
    mocks.prFixFindUnique.mockImplementation(async ({ where }: any) => (where.id === row.id ? row : null));
    mocks.issueFindFirst.mockResolvedValue({ currentLane: "frontier" });
    const body = await (
      await GET(request("/api/agents/example-agent/next-task?lane=local&capabilities=rebase-executor:1"), {
        params: Promise.resolve({ agentName: "example-agent" }),
      })
    ).json();
    expect(body.type).toBe("followup-pr");
    expect(body.prFixItem.fixType).toBe("REBASE");
    // The mechanical lane skipped the escalation lookup entirely.
    expect(mocks.issueFindFirst).not.toHaveBeenCalled();
  });

  it("refuses a NORMAL→frontier parent flip that lands between the gate read and the issuance write (TOCTOU race regression, #1503)", async () => {
    // The pre-transaction gate reads the parent as still `local` (eligible),
    // then the parent is reclassified `frontier` before the hand-out write.
    // The issuance fence re-runs the gate INSIDE the transaction and takes the
    // LOCKED parent read (`SELECT ... FOR SHARE`) as the authority, so the
    // flip is seen atomically with issuance: refused + corrected, and the
    // ordinary read-then-append window can never issue NORMAL work for a
    // frontier parent.
    const row = frontierLinkedRow(44);
    mocks.prFixFindMany.mockResolvedValue([row]);
    // Unlocked reads (pre-transaction gate + the fence's in-tx gate): the
    // parent still looks `local`.
    mocks.issueFindFirst.mockResolvedValue({ currentLane: "local" });
    // The locked authority read inside the fence transaction sees the flip.
    mocks.issueFindFirstLocked.mockResolvedValue({ currentLane: "frontier" });
    const body = await (
      await GET(request("/api/agents/example-agent/next-task?lane=local"), {
        params: Promise.resolve({ agentName: "example-agent" }),
      })
    ).json();
    expect(body.type).toBe("idle");
    // The unlocked parent was read by both gates, and the locked authority
    // read ran exactly once — inside the issuance fence transaction.
    expect(mocks.issueFindFirst).toHaveBeenCalledTimes(2);
    expect(mocks.issueFindFirstLocked).toHaveBeenCalledTimes(1);
    // The escalation correction CAS fired on the TRANSACTION surface (the
    // fence's tx), with the same live-attempt pin shape as the plain-gate CAS.
    const cas = mocks.prFixUpdateMany.mock.calls.map(([args]: any) => args)
      .find((args: any) => args.data?.lane === "ESCALATED");
    expect(cas).toBeTruthy();
    expect(cas.where).toMatchObject({
      id: row.id,
      lane: "NORMAL",
      status: "QUEUED",
      generation: 1,
      agentHandouts: { equals: [] },
    });
    expect(cas.where.OR).toEqual([
      { dispatchedGeneration: null },
      { dispatchedGeneration: { not: 1 } },
    ]);
    expect(mocks.prFixTxSurfaces).toContain("updateMany");
    expect(mocks.prFixHistoryCreate).toHaveBeenCalled();
    // No hand-out was stamped or appended for the normal consumer.
    expect(mocks.prFixUpdateMany.mock.calls.filter((([args]: any) => Array.isArray(args.data?.agentHandouts?.push))).length).toBe(0);
  });

  it("defers a hand-out when the parent classification is unverifiable (lookup fails) for the normal lane (fail closed, #1503)", async () => {
    const row = frontierLinkedRow(45);
    mocks.prFixFindMany.mockResolvedValue([row]);
    mocks.issueFindFirst.mockRejectedValue(new Error("db down"));
    const body = await (
      await GET(request("/api/agents/example-agent/next-task?lane=local"), {
        params: Promise.resolve({ agentName: "example-agent" }),
      })
    ).json();
    expect(body.type).toBe("idle");
    // UNKNOWN never manufactures a correction: nothing was verified, so no
    // CAS, no history row — and of course no hand-out.
    expect(mocks.prFixUpdateMany.mock.calls.filter((([args]: any) => args.data?.lane === "ESCALATED")).length).toBe(0);
    expect(mocks.prFixHistoryCreate).not.toHaveBeenCalled();
    expect(mocks.prFixUpdateMany.mock.calls.filter((([args]: any) => Array.isArray(args.data?.agentHandouts?.push))).length).toBe(0);
  });
});

// ─── #1569: PR-fix ownership evidence at hand-out ────────────────────────────
//
// The #1569 ownership gate at the hand-out boundary: a row whose original
// claimant is unresolved (missing, ambiguous, or an unrecorded legacy row) is
// never handed out automatically in enforce mode (the rollout default). An
// unresolved row is backfilled lazily from the linked issue's LIVE ownership
// evidence (Lease → agent label → owner label → PR author; the first single
// surviving candidate wins, conflicts stay ambiguous). Capability-negotiated
// polls (`pr-ownership-evidence:1`, #1532 intake) additionally receive the
// versioned, non-secret evidence block; un-negotiated tasks never see the
// block itself (#1582 mirrors the claimant inline on `prFixItem` for every
// hand-out). Lane isolation is bidirectional (#1503 + #1569): a
// NON-escalation row is refused for the escalation lane, and an
// unverifiable (UNKNOWN) parent classification refuses BOTH declared lanes.
// Linked-PR materialization defers on UNKNOWN (no row is manufactured from
// an unverifiable classification).
//
// The file-level default is "off" (top of this file); every test here runs
// "enforce" and restores "off" afterward.

describe("GET next-task PR-fix ownership evidence (#1569)", () => {
  beforeEach(() => {
    delete process.env.DISPATCH_AUTH_MODE;
    // The gate under test: the #1569 rollout mode, enforced (the default).
    process.env.DISPATCH_PR_FIX_OWNERSHIP_MODE = "enforce";
    resetAuthCaches();
    vi.clearAllMocks();
    mocks.prFixFindMany.mockResolvedValue([]);
    mocks.linkedRows = [];
    mocks.prFixTransactionError = null;
    mocks.prFixTxSurfaces = [];
    mocks.prFixUpdateMany.mockResolvedValue({ count: 1 });
    mocks.prFixHistoryCreate.mockResolvedValue({});
    mocks.issueFindMany.mockResolvedValue([]);
    // The linked parent's lane evidence defaults to "no row" (a definitive
    // read: NOT_ESCALATED) unless a test scripts it.
    mocks.issueFindFirst.mockResolvedValue(null);
    mocks.issueFindFirstLocked.mockResolvedValue(null);
    mocks.findLeasedIssueIds.mockResolvedValue([]);
    mocks.leaseFindFirst.mockResolvedValue(null);
    mocks.fetchPullRequestLabels.mockResolvedValue([]);
    mocks.fetchPullRequestHeadSha.mockResolvedValue(null);
    mocks.prFixFindUniqueByRepo.mockResolvedValue(null);
  });
  afterEach(() => {
    // Restore the file-level default for any later describes.
    process.env.DISPATCH_PR_FIX_OWNERSHIP_MODE = "enforce";
  });

  /** A queued NORMAL-lane PR-fix row linked to issue 737, with #1569 fields. */
  function ownershipRow(pr: number, overrides: Record<string, unknown> = {}) {
    return {
      id: `prfix-${pr}`, repo: "org/repo", pr, issue: 737,
      url: `https://github.com/org/repo/pull/${pr}`, lane: "NORMAL", status: "QUEUED",
      reason: "PR review: CHANGES_REQUESTED", feedback: [], evidenceKeys: [], author: "bot",
      generation: 1, agentHandouts: [], claimant: null, claimantSource: null,
      ...overrides,
    };
  }

  function scriptConfirmed(row: Record<string, unknown>) {
    mocks.prFixFindUnique.mockImplementation(async ({ where }: any) => (where.id === row.id ? row : null));
  }

  function handoutWrites() {
    return mocks.prFixUpdateMany.mock.calls.map(([args]: any) => args);
  }

  it("#1701: hands out a row whose recorded claimant is a dual-role agent", async () => {
    // A dual-role name keeps REBASE lane eligibility but is NOT a dedicated
    // executor, so its recorded claimant on a non-REBASE row is ownable:
    // the #1615 rebase-executor arm must not refuse it.
    process.env.DISPATCH_REBASE_AGENTS = "courier-rebase";
    process.env.DISPATCH_REBASE_DUAL_ROLE_AGENTS = "courier-dual";
    try {
      const row = ownershipRow(63, { claimant: "courier-dual", claimantSource: "agent-label" });
      mocks.prFixFindMany.mockResolvedValue([row]);
      scriptConfirmed(row);
      const body = await (
        await GET(request("/api/agents/example-agent/next-task?lane=local"), {
          params: Promise.resolve({ agentName: "example-agent" }),
        })
      ).json();
      expect(body.type).toBe("followup-pr");
      expect(body.prFixItem.id).toBe(row.id);
      expect(body.prFixItem.originalClaimant).toBe("courier-dual");
      // #1980: the append pins the gate-evaluated pair and records it as
      // the dispatch-time pair, so settlement need not infer it from history.
      const append = handoutWrites().find((args: any) => Array.isArray(args.data?.agentHandouts?.push));
      expect(append?.where).toMatchObject({ claimant: "courier-dual", claimantSource: "agent-label" });
      expect(append?.data).toMatchObject({ dispatchedClaimant: "courier-dual", dispatchedClaimantSource: "agent-label" });
    } finally {
      delete process.env.DISPATCH_REBASE_AGENTS;
      delete process.env.DISPATCH_REBASE_DUAL_ROLE_AGENTS;
    }
  });

  it("#1701: still refuses an unmarked rebase-executor claimant on a non-REBASE row", async () => {
    // The dual-role mark on ANOTHER name does not weaken the #1615 arm for
    // the unmarked dedicated executor.
    process.env.DISPATCH_REBASE_AGENTS = "courier-rebase";
    process.env.DISPATCH_REBASE_DUAL_ROLE_AGENTS = "courier-dual";
    try {
      const row = ownershipRow(64, { claimant: "courier-rebase", claimantSource: "agent-label" });
      mocks.prFixFindMany.mockResolvedValue([row]);
      scriptConfirmed(row);
      const body = await (
        await GET(request("/api/agents/example-agent/next-task?lane=local"), {
          params: Promise.resolve({ agentName: "example-agent" }),
        })
      ).json();
      expect(body.type).toBe("idle");
    } finally {
      delete process.env.DISPATCH_REBASE_AGENTS;
      delete process.env.DISPATCH_REBASE_DUAL_ROLE_AGENTS;
    }
  });

  it("ships the versioned ownership evidence block to a capability-granted poll", async () => {
    const row = ownershipRow(50, { claimant: "worker-7", claimantSource: "agent-label" });
    mocks.prFixFindMany.mockResolvedValue([row]);
    scriptConfirmed(row);
    const body = await (
      await GET(request("/api/agents/example-agent/next-task?lane=local&capabilities=pr-ownership-evidence:1"), {
        params: Promise.resolve({ agentName: "example-agent" }),
      })
    ).json();
    expect(body.type).toBe("followup-pr");
    expect(body.prFixItem.id).toBe(row.id);
    // #1582: the claimant is ALSO mirrored inline on the item identity, so a
    // gate-enforcing consumer that never negotiated reads the same evidence.
    expect(body.prFixItem.originalClaimant).toBe("worker-7");
    expect(body.prFixItem.claimantSource).toBe("agent-label");
    expect(body.ownership).toEqual({
      contract: 1,
      owningLane: "NORMAL",
      originalClaimant: "worker-7",
      provenance: "agent-label",
      prAuthor: "bot",
    });
    // The intake acknowledgment records the granted capability.
    expect(body.intake.capabilities).toEqual([
      { name: "pr-ownership-evidence", requested: 1, granted: true },
    ]);
  });

  it("omits the versioned ownership block but still ships the inline claimant for a poll that never negotiated the capability", async () => {
    const row = ownershipRow(51, { claimant: "worker-7", claimantSource: "agent-label" });
    mocks.prFixFindMany.mockResolvedValue([row]);
    scriptConfirmed(row);
    const body = await (
      await GET(request("/api/agents/example-agent/next-task?lane=local"), {
        params: Promise.resolve({ agentName: "example-agent" }),
      })
    ).json();
    expect(body.type).toBe("followup-pr");
    // The versioned block stays negotiation-gated (#1569/#1532)...
    expect(body.ownership).toBeUndefined();
    expect(body.intake).toBeUndefined();
    // ...while the inline claimant evidence (#1582) reaches every consumer,
    // including the deployed pre-negotiation client.
    expect(body.prFixItem).toEqual({
      id: row.id,
      generation: 1,
      handoutToken: expect.any(String),
      fixType: "OTHER",
      originalClaimant: "worker-7",
      claimantSource: "agent-label",
    });
  });

  it("ships the inline claimant and omits the source for a legacy claimant-bearing row (#1582)", async () => {
    // A row predating the contract: claimant recorded, no recorded source.
    // It still dispatches (provenance "legacy"), and the inline mirror ships
    // the claimant with NO claimantSource key.
    const row = ownershipRow(59, { claimant: "worker-7", claimantSource: null });
    mocks.prFixFindMany.mockResolvedValue([row]);
    scriptConfirmed(row);
    const body = await (
      await GET(request("/api/agents/example-agent/next-task?lane=local"), {
        params: Promise.resolve({ agentName: "example-agent" }),
      })
    ).json();
    expect(body.type).toBe("followup-pr");
    expect(body.ownership).toBeUndefined();
    expect(body.prFixItem.originalClaimant).toBe("worker-7");
    expect(body.prFixItem).not.toHaveProperty("claimantSource");
  });

  it("refuses an unresolved (legacy) row in enforce mode — no automatic hand-out, no backfill write", async () => {
    const row = ownershipRow(52); // no recorded claimant, no recorded source
    mocks.prFixFindMany.mockResolvedValue([row]);
    scriptConfirmed(row);
    // The linked issue row is missing (a definitive read) and no other live
    // evidence exists: resolution stays "missing", the backfill writes
    // nothing, and the gate refuses the automatic hand-out.
    const body = await (
      await GET(request("/api/agents/example-agent/next-task?lane=local"), {
        params: Promise.resolve({ agentName: "example-agent" }),
      })
    ).json();
    expect(body.type).toBe("idle");
    const writes = handoutWrites();
    expect(writes.filter((args) => args.data?.claimant !== undefined)).toHaveLength(0);
    expect(writes.filter((args) => Array.isArray(args.data?.agentHandouts?.push))).toHaveLength(0);
    // The refusal lands BEFORE the dispatch stamp: the row is not stamped at
    // all, so a refused poll leaves no row state behind.
    expect(mocks.prFixUpdateMany).not.toHaveBeenCalled();
  });

  it("audit mode refuses an unresolved row — no mode authorizes an automatic hand-out", async () => {
    process.env.DISPATCH_PR_FIX_OWNERSHIP_MODE = "audit";
    const row = ownershipRow(57); // no recorded claimant, no recorded source
    mocks.prFixFindMany.mockResolvedValue([row]);
    scriptConfirmed(row);
    // The linked issue row is missing (a definitive read): resolution stays
    // "missing", so the backfill writes nothing and the gate refuses.
    const body = await (
      await GET(request("/api/agents/example-agent/next-task?lane=local"), {
        params: Promise.resolve({ agentName: "example-agent" }),
      })
    ).json();
    expect(body.type).toBe("idle");
    // A refusal in ANY mode disturbs no row state: no dispatch stamp, no
    // backfill write, no hand-out append.
    expect(mocks.prFixUpdateMany).not.toHaveBeenCalled();
    expect(mocks.prFixHistoryCreate).not.toHaveBeenCalled();
  });

  it("off mode refuses an unresolved row and performs no issuance-side write", async () => {
    process.env.DISPATCH_PR_FIX_OWNERSHIP_MODE = "off";
    const row = ownershipRow(58); // no recorded claimant, no recorded source
    mocks.prFixFindMany.mockResolvedValue([row]);
    scriptConfirmed(row);
    // The live evidence WOULD resolve this row (exactly one agent label) —
    // but "off" performs no issuance-side write, so the claimant is never
    // backfilled and the unresolved row is refused. Recovery is operator
    // driven (re-ingestion, operator requeue, or the stamp endpoint).
    mocks.issueFindFirst.mockResolvedValue({ id: "issue-737", labels: ["agent/worker-7"] });
    const body = await (
      await GET(request("/api/agents/example-agent/next-task?lane=local"), {
        params: Promise.resolve({ agentName: "example-agent" }),
      })
    ).json();
    expect(body.type).toBe("idle");
    // No dispatch stamp, no backfill write, no hand-out append.
    expect(mocks.prFixUpdateMany).not.toHaveBeenCalled();
    expect(mocks.prFixHistoryCreate).not.toHaveBeenCalled();
  });

  it("audit mode still self-heals a resolvable row (the lazy backfill is not disabled)", async () => {
    process.env.DISPATCH_PR_FIX_OWNERSHIP_MODE = "audit";
    const row = ownershipRow(59); // unresolved at the hand-out boundary...
    mocks.prFixFindMany.mockResolvedValue([row]);
    scriptConfirmed(row);
    // ...but the live evidence resolves it: exactly one agent label.
    mocks.issueFindFirst.mockResolvedValue({ id: "issue-737", labels: ["agent/worker-7"] });
    const body = await (
      await GET(request("/api/agents/example-agent/next-task?lane=local"), {
        params: Promise.resolve({ agentName: "example-agent" }),
      })
    ).json();
    expect(body.type).toBe("followup-pr");
    const backfill = handoutWrites().find((args) => args.data?.claimant !== undefined);
    expect(backfill?.data).toEqual({ claimant: "worker-7", claimantSource: "agent-label" });
  });

  it("re-decides ownership against the confirmed live row (concurrent ownership change)", async () => {
    // The queue-read snapshot names a claimant, so the cheap early arm passes.
    const snapshot = ownershipRow(60, { claimant: "worker-7", claimantSource: "agent-label" });
    mocks.prFixFindMany.mockResolvedValue([snapshot]);
    // The confirmed live row does NOT carry one. The authoritative
    // re-decision runs against the confirmed row, not the snapshot, so the
    // hand-out is refused.
    scriptConfirmed(ownershipRow(60, { claimant: null, claimantSource: null }));
    const body = await (
      await GET(request("/api/agents/example-agent/next-task?lane=local"), {
        params: Promise.resolve({ agentName: "example-agent" }),
      })
    ).json();
    expect(body.type).toBe("idle");
    // No hand-out append: the row never reaches a receiving consumer.
    expect(handoutWrites().filter((args) => Array.isArray(args.data?.agentHandouts?.push))).toHaveLength(0);
  });

  /**
   * #1867: a post-stamp refusal must undo the dispatch stamp. These cases use a
   * stateful fake row so the stamp, the evidence watermark, and the rollback
   * are genuinely applied rather than only observed in the emitted `where`.
   */
  function stampedOwnershipRow(pr: number, overrides: Record<string, unknown> = {}) {
    return {
      ...ownershipRow(pr, { claimant: "worker-7", claimantSource: "agent-label" }),
      dispatchedAt: null,
      dispatchedGeneration: null,
      postDispatchEvidenceKeys: [],
      attemptEvidenceWatermark: null,
      evidenceSequence: 5,
      ...overrides,
    };
  }

  function statefulQueueWrites(row: any) {
    mocks.prFixUpdateMany.mockImplementation(async ({ where, data }: any) => {
      if (!matchesLiveRow(row, where)) return { count: 0 };
      applyUpdate(row, data);
      return { count: 1 };
    });
  }

  it.each([
    { capability: "pr-fix-publication:1", feedback: "fix this", covered: true },
    { capability: "pr-fix-publication:1", feedback: "evicted finding", covered: false },
    { capability: "pr-fix-publication:1", feedback: null, covered: false },
    { capability: "", feedback: "fix this", covered: false },
  ])("pins publication only to a negotiated handout covering the ledger ($feedback, $capability)", async ({ capability, feedback, covered }) => {
    const row = stampedOwnershipRow(61, { type: "REVIEW_FEEDBACK", feedback: ["fix this"] });
    mocks.prFixFindMany.mockResolvedValue([row]);
    mocks.prFixEvidenceFindMany.mockResolvedValue([{ deliveredFeedback: feedback }]);
    scriptConfirmed(row);
    statefulQueueWrites(row);

    const response = await GET(request(`/api/agents/example-agent/next-task?lane=local&capabilities=${capability}`), {
      params: Promise.resolve({ agentName: "example-agent" }),
    });
    const task = await response.json();
    expect(task.type).toBe("followup-pr");
    expect(task.reasons).toContain("fix this");
    const claim = handoutWrites().find((args) => args.data?.handoutReceipts?.push);
    expect(claim.data.publicationReceipt).toBe(covered ? `${task.prFixItem.handoutToken}@example-agent@1` : undefined);
    if (covered) expect(claim.where.evidenceSequence).toBe(5);
  });

  it("rolls back the dispatch stamp and evidence watermark when the confirmed-row ownership gate refuses (#1867)", async () => {
    // The queue-read snapshot names a claimant so the cheap early arm passes;
    // the confirmed live row does not, so the authoritative arm refuses AFTER
    // `confirmPrFixHandOut` already flipped this generation's stamp and pinned
    // its watermark (#1249). Leaving either in place would bound a payload no
    // worker received and block the next real hand-out from re-stamping.
    const row = stampedOwnershipRow(61);
    mocks.prFixFindMany.mockResolvedValue([row]);
    scriptConfirmed({ ...row, claimant: null, claimantSource: null });
    statefulQueueWrites(row);

    const body = await (
      await GET(request("/api/agents/example-agent/next-task?lane=local"), {
        params: Promise.resolve({ agentName: "example-agent" }),
      })
    ).json();

    expect(body.type).toBe("idle");
    expect(handoutWrites().filter((args) => Array.isArray(args.data?.agentHandouts?.push))).toHaveLength(0);
    // This generation is back to its undispatched state: stamp, timestamp,
    // evidence-key pin, and watermark all cleared together.
    expect(row.dispatchedGeneration).toBeNull();
    expect(row.dispatchedAt).toBeNull();
    expect(row.postDispatchEvidenceKeys).toEqual([]);
    expect(row.attemptEvidenceWatermark).toBeNull();
    // The clear is CAS-pinned to the facts this pass may undo, so it cannot
    // roll back another reader's stamp or race evidence that landed with it.
    const rollback = handoutWrites().find((args) => args.data?.dispatchedGeneration === null);
    expect(rollback).toBeTruthy();
    expect(rollback.where).toEqual({
      id: row.id,
      generation: 1,
      status: "QUEUED",
      dispatchedGeneration: 1,
      agentHandouts: { isEmpty: true },
      postDispatchEvidenceKeys: { equals: [] },
    });
    expect(rollback.data).toEqual({
      dispatchedGeneration: null,
      dispatchedAt: null,
      dispatchedClaimant: null,
      dispatchedClaimantSource: null,
      postDispatchEvidenceKeys: [],
      attemptEvidenceWatermark: null,
    });
  });

  it("leaves a stamp belonging to another agent's live hand-out intact when the ownership gate refuses (#1867)", async () => {
    // This generation was already dispatched by another agent, so this pass's
    // stamp update no-ops (`newlyDispatched` false). The refusal must not undo
    // an issuance that really happened.
    const row = stampedOwnershipRow(62, {
      dispatchedAt: new Date("2026-01-01T00:00:00Z"),
      dispatchedGeneration: 1,
      postDispatchEvidenceKeys: ["review:org/repo#62:r1@H1"],
      attemptEvidenceWatermark: 4,
      evidenceSequence: 9,
      agentHandouts: ["other-agent@1"],
    });
    mocks.prFixFindMany.mockResolvedValue([row]);
    scriptConfirmed({ ...row, claimant: null, claimantSource: null });
    statefulQueueWrites(row);

    const body = await (
      await GET(request("/api/agents/example-agent/next-task?lane=local"), {
        params: Promise.resolve({ agentName: "example-agent" }),
      })
    ).json();

    expect(body.type).toBe("idle");
    expect(handoutWrites().filter((args) => args.data?.dispatchedGeneration === null)).toHaveLength(0);
    expect(row.dispatchedGeneration).toBe(1);
    expect(row.dispatchedAt).toEqual(new Date("2026-01-01T00:00:00Z"));
    expect(row.postDispatchEvidenceKeys).toEqual(["review:org/repo#62:r1@H1"]);
    expect(row.attemptEvidenceWatermark).toBe(4);
  });

  it("leaves no dispatch stamp or watermark when a client exclusion refuses the hand-out (#1867)", async () => {
    // The live row moved to generation 2 after the queue read, and the client
    // excluded generation 2. The stamp is generation-pinned, so the
    // stale-generation stamp attempt misses and the exclusion refusal lands
    // with this poll holding no stamp and no watermark at all.
    const live = stampedOwnershipRow(63, { generation: 2 });
    mocks.prFixFindMany.mockResolvedValue([{ ...live, generation: 1 }]);
    scriptConfirmed(live);
    statefulQueueWrites(live);

    const params = new URLSearchParams({
      lane: "local",
      exclude_pr_fix_version: "1",
      exclude_pr_fix: "org/repo#63@2",
    });
    const body = await (
      await GET(request(`/api/agents/example-agent/next-task?${params}`), {
        params: Promise.resolve({ agentName: "example-agent" }),
      })
    ).json();

    expect(body.type).toBe("idle");
    expect(body.prFixExclusions.skipped).toEqual([
      { repoFullName: "org/repo", pullRequestNumber: 63, generation: 2, phase: "QUEUED", reason: "client-excluded" },
    ]);
    expect(handoutWrites().filter((args) => Array.isArray(args.data?.agentHandouts?.push))).toHaveLength(0);
    expect(live.dispatchedGeneration).toBeNull();
    expect(live.dispatchedAt).toBeNull();
    expect(live.attemptEvidenceWatermark).toBeNull();
  });

  it("backfills the original claimant from the linked issue's agent label and hands out", async () => {
    const row = ownershipRow(53); // unresolved at the hand-out boundary...
    mocks.prFixFindMany.mockResolvedValue([row]);
    scriptConfirmed(row);
    // ...but the live evidence resolves it: exactly one agent label.
    mocks.issueFindFirst.mockResolvedValue({ id: "issue-737", labels: ["agent/worker-7"] });
    const body = await (
      await GET(request("/api/agents/example-agent/next-task?lane=local&capabilities=pr-ownership-evidence:1"), {
        params: Promise.resolve({ agentName: "example-agent" }),
      })
    ).json();
    expect(body.type).toBe("followup-pr");
    expect(body.ownership).toEqual({
      contract: 1,
      owningLane: "NORMAL",
      originalClaimant: "worker-7",
      provenance: "agent-label",
      prAuthor: "bot",
    });
    // #1582: the inline mirror carries the RESOLVED claimant too — never the
    // stale unresolved row state the gate started from.
    expect(body.prFixItem.originalClaimant).toBe("worker-7");
    expect(body.prFixItem.claimantSource).toBe("agent-label");
    // The lazy backfill pinned the pre-write state (claimant: null) so a
    // concurrent resolution cannot be clobbered.
    const backfill = handoutWrites().find((args) => args.data?.claimant !== undefined);
    expect(backfill).toBeTruthy();
    expect(backfill.where).toEqual({ id: row.id, claimant: null });
    expect(backfill.data).toEqual({ claimant: "worker-7", claimantSource: "agent-label" });
  });

  it("treats conflicting lease and agent-label evidence as ambiguous and refuses in enforce mode", async () => {
    const row = ownershipRow(54); // unresolved; conflicting live evidence below
    mocks.prFixFindMany.mockResolvedValue([row]);
    scriptConfirmed(row);
    // A live Lease for one agent and a DIFFERENT agent label: two distinct
    // ownership candidates → ambiguous → never an automatic hand-out.
    mocks.leaseFindFirst.mockResolvedValue({ agentName: "worker-7" });
    mocks.issueFindFirst.mockResolvedValue({ id: "issue-737", labels: ["agent/other-agent"] });
    const body = await (
      await GET(request("/api/agents/example-agent/next-task?lane=local"), {
        params: Promise.resolve({ agentName: "example-agent" }),
      })
    ).json();
    expect(body.type).toBe("idle");
    const writes = handoutWrites();
    // Ambiguity is only ever recorded at INGESTION; the hand-out boundary
    // writes nothing and hands nothing out.
    expect(writes.filter((args) => args.data?.claimant !== undefined)).toHaveLength(0);
    expect(writes.filter((args) => Array.isArray(args.data?.agentHandouts?.push))).toHaveLength(0);
  });

  it("refuses a NON-escalation row for the escalation lane (bidirectional isolation, #1569)", async () => {
    const row = ownershipRow(55, { claimant: "worker-7", claimantSource: "agent-label" });
    mocks.prFixFindMany.mockResolvedValue([row]);
    scriptConfirmed(row);
    // The linked parent is definitively a NORMAL lane ("local")...
    mocks.issueFindFirst.mockResolvedValue({ currentLane: "local" });
    const body = await (
      await GET(request("/api/agents/example-agent/next-task?lane=frontier"), {
        params: Promise.resolve({ agentName: "example-agent" }),
      })
    ).json();
    // ...so the NORMAL row is refused for the frontier poll: the isolation
    // is bidirectional — normal work may not ride the escalation lane.
    expect(body.type).toBe("idle");
    // A pre-hand-out refusal writes nothing at all: no correction, no
    // dispatch stamp, no hand-out append, no history row.
    expect(mocks.prFixUpdateMany).not.toHaveBeenCalled();
    expect(mocks.prFixHistoryCreate).not.toHaveBeenCalled();
  });

  it("refuses an unverifiable (UNKNOWN) parent classification for the escalation lane (fail closed)", async () => {
    const row = ownershipRow(56, { claimant: "worker-7", claimantSource: "agent-label" });
    mocks.prFixFindMany.mockResolvedValue([row]);
    scriptConfirmed(row);
    mocks.issueFindFirst.mockRejectedValue(new Error("db down"));
    const body = await (
      await GET(request("/api/agents/example-agent/next-task?lane=frontier"), {
        params: Promise.resolve({ agentName: "example-agent" }),
      })
    ).json();
    expect(body.type).toBe("idle");
    // UNKNOWN never manufactures a correction or a hand-out: nothing was
    // verified, so no CAS, no history row, no append.
    const writes = handoutWrites();
    expect(writes.filter((args) => args.data?.lane === "ESCALATED")).toHaveLength(0);
    expect(mocks.prFixHistoryCreate).not.toHaveBeenCalled();
    expect(writes.filter((args) => Array.isArray(args.data?.agentHandouts?.push))).toHaveLength(0);
  });

  it("defers linked-PR materialization when the parent classification is unverifiable (no row is manufactured)", async () => {
    // A ready issue whose linked PR needs follow-up and has NO existing
    // PrFixQueueItem row would normally be materialized at poll time.
    mocks.issueFindMany.mockResolvedValue([linkedIssue(42, 15)]);
    mocks.prFixFindUniqueByRepo.mockResolvedValue(null);
    mocks.issueFindFirst.mockRejectedValue(new Error("db down"));
    const body = await (
      await GET(request("/api/agents/example-agent/next-task?lane=local"), {
        params: Promise.resolve({ agentName: "example-agent" }),
      })
    ).json();
    expect(body.type).toBe("idle");
    // The UNKNOWN parent classification defers the materialization (and the
    // implement pickup with it): no row is manufactured.
    expect(body.reason).toContain("deferred");
    expect(mocks.prFixCreate).not.toHaveBeenCalled();
  });
});

// ─── escalation-brief delivery is not tied to task type ─────
//
// The transfer installs the destination's assignment; the decision it carries
// must reach that identity whatever the poll returns. A transferred issue can
// still be settled as PR-fix work, and it can be un-dispatchable entirely
// (the PR-fix queue owns its linked PR) — neither state may swallow the brief.

describe("GET next-task escalation-brief delivery", () => {
  const APPLIED_AT = new Date("2026-12-01T00:00:00.000Z");
  // the delivered brief carries its issue coordinates — an
  // idle response names no issue otherwise.
  const BRIEF = {
    target: "design-review-lane",
    decisionNeeded: "Which schema owns the retry budget?",
    alternativesConsidered: ["Per-call budget"],
    lane: "local",
    identity: "example-agent",
    repo: "org/repo",
    issueNumber: 42,
  };

  beforeEach(() => {
    delete process.env.DISPATCH_AUTH_MODE;
    resetAuthCaches();
    vi.clearAllMocks();
    mocks.prFixFindMany.mockResolvedValue([]);
    mocks.prFixUpdateMany.mockResolvedValue({ count: 1 });
    mocks.prFixHistoryCreate.mockResolvedValue({});
    mocks.prFixFindUniqueByRepo.mockResolvedValue(null);
    mocks.issueFindMany.mockResolvedValue([]);
    // #1503: the lane-exclusivity read says "not escalation-classified" unless
    // a test opts in; the claimant-fact read must see the real issue row.
    mocks.issueFindFirst.mockImplementation(async ({ where, select }: any = {}) => {
      if (select?.id === undefined && select?.labels === undefined) return null;
      const rows = (await mocks.issueFindMany()) ?? [];
      return rows.find((row: any) => row.number === where?.number) ?? null;
    });
    mocks.issueFindFirstLocked.mockResolvedValue(null);
    mocks.findLeasedIssueIds.mockResolvedValue([]);
    mocks.fetchPullRequestLabels.mockResolvedValue([]);
  });

  function poll() {
    return GET(request("/api/agents/example-agent/next-task?lane=local"), {
      params: Promise.resolve({ agentName: "example-agent" }),
    });
  }

  function handoffRow(over: Record<string, unknown> = {}) {
    return {
      issueId: "issue-42",
      repoFullName: "org/repo",
      issueNumber: 42,
      identity: BRIEF.identity,
      lane: BRIEF.lane,
      target: BRIEF.target,
      decisionNeeded: BRIEF.decisionNeeded,
      alternativesConsidered: BRIEF.alternativesConsidered,
      evidence: null,
      workCompleted: null,
      // the brief is deliverable once the destination's label
      // landed on the forge, so the fixture records that.
      state: "applied",
      consumedAt: null,
      appliedAt: APPLIED_AT,
      ...over,
    };
  }

  function liveHandoff(over: Record<string, unknown> = {}) {
    mocks.escalationHandoffFindMany.mockResolvedValue([handoffRow(over)]);
  }

  function prFixStore(items: any[]) {
    mocks.prFixFindMany.mockImplementation(async ({ where }: any = {}) => {
      let result = items.slice();
      if (where?.status) {
        result = Array.isArray(where.status.in)
          ? result.filter((i) => where.status.in.includes(i.status))
          : result.filter((i) => i.status === where.status);
      }
      if (where?.lane) result = result.filter((i) => i.lane === where.lane);
      return result;
    });
  }

  function queueRow(pr: number, status: string, extra: Record<string, unknown> = {}) {
    return {
      id: `prfix-${pr}`, repo: "org/repo", pr, issue: 42, branch: "fix/x",
      url: `https://github.com/org/repo/pull/${pr}`, title: "Fix", lane: "NORMAL",
      status, reason: "PR review: CHANGES_REQUESTED", feedback: [],
      evidenceKeys: ["review:1"], author: "bot", generation: 1,
      queuedAt: new Date("2026-01-01T00:00:00Z"),
      updatedAt: new Date("2026-01-01T00:00:00Z"),
      agentHandouts: [],
      ...extra,
    };
  }

  it("carries the brief on the implement hand-out of the escalated issue", async () => {
    liveHandoff();
    mocks.issueFindMany.mockResolvedValue([independentIssue(42)]);

    const body = await (await poll()).json();

    expect(body.type).toBe("implement");
    expect(body.issue.number).toBe(42);
    expect(body.escalation).toEqual(BRIEF);
  });

  it("carries the brief on a follow-up PR hand-out for the same issue", async () => {
    liveHandoff();
    mocks.issueFindMany.mockResolvedValue([independentIssue(42)]);
    prFixStore([queueRow(12, "QUEUED")]);

    const body = await (await poll()).json();

    expect(body.type).toBe("followup-pr");
    expect(body.pullRequest.number).toBe(12);
    expect(body.escalation).toEqual(BRIEF);
  });

  it("delivers the brief on the idle response when the PR-fix queue owns the issue", async () => {
    // A BLOCKED row is never handed out, and the linked-PR pass defers the
    // issue from implement pickup (#1145). The poll ends idle: the decision is
    // still delivered instead of being lost behind the settlement.
    liveHandoff();
    mocks.issueFindMany.mockResolvedValue([linkedIssue(42, 12)]);
    mocks.prFixFindUniqueByRepo.mockResolvedValue({ generation: 1, status: "BLOCKED" });

    const body = await (await poll()).json();

    expect(body.type).toBe("idle");
    expect(body.reason).toContain("deferred");
    expect(body.escalation).toEqual(BRIEF);
    expect(body.reason).toContain("design-review-lane");
  });

  it("delivers the brief when queue eligibility filters the escalated issue out", async () => {
    // The transfer preserves status labels: an item that escalated while
    // `status/in-review` lands on the destination still in-review, which the
    // default worker queue filters out. The decision must still reach the
    // destination identity — it is loaded by DESTINATION, not by queue items.
    liveHandoff();
    mocks.issueFindMany.mockResolvedValue([
      independentIssue(42, { labels: ["priority/p2", "status/in-review", "agent/example-agent"] }),
    ]);

    const body = await (await poll()).json();

    expect(body.type).toBe("idle");
    expect(body.escalation).toEqual(BRIEF);
    expect(body.reason).toContain("design-review-lane");
  });

  it("does not broadcast pending briefs on an unrelated hand-out", async () => {
    liveHandoff();
    mocks.issueFindMany.mockResolvedValue([
      independentIssue(42, { labels: ["priority/p2", "status/in-review", "agent/example-agent"] }),
      independentIssue(7),
    ]);

    const body = await (await poll()).json();

    expect(body.type).toBe("implement");
    expect(body.issue.number).toBe(7);
    expect(body.escalation).toBeUndefined();
    expect(body.pendingEscalations).toBeUndefined();
  });

  it("never delivers another identity's brief", async () => {
    liveHandoff({ identity: "beta" });
    mocks.issueFindMany.mockResolvedValue([independentIssue(42)]);
    prFixStore([queueRow(12, "QUEUED")]);

    const body = await (await poll()).json();

    expect(body.type).toBe("followup-pr");
    expect(body.escalation).toBeUndefined();
    expect(body.pendingEscalations).toBeUndefined();
  });

  it("delivers EVERY pending hand-off's full brief on the idle response", async () => {
    // Several filtered issues sharing this destination used to hide behind
    // the single oldest brief on every idle poll, and listing the later ones
    // without their decision text kept them unreadable while the oldest issue
    // stayed on hold. Every entry now carries its OWN brief with coordinates;
    // `escalation` stays the oldest full brief, and the reason names every
    // issue.
    const LATER_AT = new Date("2026-12-02T00:00:00.000Z");
    mocks.escalationHandoffFindMany.mockResolvedValue([
      handoffRow(),
      handoffRow({
        issueId: "issue-43",
        issueNumber: 43,
        target: "arch-review-lane",
        decisionNeeded: "Which provider owns the retry policy?",
        appliedAt: LATER_AT,
      }),
    ]);
    mocks.issueFindMany.mockResolvedValue([
      independentIssue(42, { labels: ["priority/p2", "status/in-review", "agent/example-agent"] }),
      independentIssue(43, { labels: ["priority/p2", "status/in-review", "agent/example-agent"] }),
    ]);

    const body = await (await poll()).json();

    expect(body.type).toBe("idle");
    expect(body.escalation.issueNumber).toBe(42);
    expect(body.pendingEscalations).toEqual([
      BRIEF,
      {
        ...BRIEF,
        target: "arch-review-lane",
        decisionNeeded: "Which provider owns the retry policy?",
        issueNumber: 43,
      },
    ]);
    // The oldest issue's claimability never gates the newer question.
    expect(body.pendingEscalations[1].decisionNeeded).toBe("Which provider owns the retry policy?");
    expect(body.reason).toContain("2 escalations");
    expect(body.reason).toContain("org/repo#42");
    expect(body.reason).toContain("org/repo#43");
  });

  it("selects the CONFIRMED parent's brief when a relink lands on a non-deferred issue", async () => {
    // The counterpart of the relink deferral above: the queue-read snapshot
    // named an unrelated issue (43, which carries NO brief), so the snapshot's
    // brief lookup would ship the hand-out WITHOUT a decision — or attach some
    // other issue's. Confirmation rereads the live row and finds it relinked
    // onto issue 42 (the escalated issue) at the same generation. The brief
    // must follow the CONFIRMED parent — exactly as the deferral gate above
    // already does — so the hand-out carries issue 42's brief.
    liveHandoff();
    mocks.issueFindMany.mockResolvedValue([independentIssue(42)]);
    prFixStore([queueRow(12, "QUEUED", { issue: 43 })]);
    mocks.prFixFindUnique.mockResolvedValue(queueRow(12, "QUEUED", { issue: 42 }));

    const body = await (await poll()).json();

    expect(body.type).toBe("followup-pr");
    expect(body.pullRequest.number).toBe(12);
    expect(body.issue.number).toBe(42);
    expect(body.escalation).toEqual(BRIEF);
  });

  it("defers a confirmed relink onto a pending transfer", async () => {
    liveHandoff({ state: "pending", identity: "someone-else" });
    mocks.issueFindMany.mockResolvedValue([independentIssue(42)]);
    prFixStore([queueRow(12, "QUEUED", { issue: 43 })]);
    mocks.prFixFindUnique.mockResolvedValue(queueRow(12, "QUEUED", { issue: 42 }));

    const body = await (await poll()).json();

    expect(body.type).toBe("idle");
    expect(body.prFixItem).toBeUndefined();
    expect(body.escalation).toBeUndefined();
    expect(body.pendingEscalations).toBeUndefined();
  });

  it("defers a linked PR hand-out for a pending transfer without leaking the brief", async () => {
    liveHandoff({ state: "pending", identity: "someone-else" });
    mocks.issueFindMany.mockResolvedValue([independentIssue(42)]);
    const queued = queueRow(12, "QUEUED");
    prFixStore([queued]);

    const body = await (await poll()).json();

    expect(body.type).toBe("idle");
    expect(body.prFixItem).toBeUndefined();
    expect(body.escalation).toBeUndefined();
    expect(body.pendingEscalations).toBeUndefined();
    expect(queued.agentHandouts).toEqual([]);
  });

  it("dispatches no PR-fix work when the hand-off read fails", async () => {
    // The affected set is unknown, so the poll fails closed for PR-fix
    // issuance too: no candidate is handed out without its brief.
    mocks.escalationHandoffFindMany.mockRejectedValueOnce(new Error("connection reset"));
    mocks.issueFindMany.mockResolvedValue([independentIssue(42)]);
    prFixStore([queueRow(12, "QUEUED")]);

    const body = await (await poll()).json();

    expect(body.type).toBe("idle");
    expect(body.prFixItem).toBeUndefined();
    expect(body.escalationDeferral).toMatchObject({ scope: "all" });
  });

  it("dispatches no issue work and says so when the hand-off read fails", async () => {
    // The affected set is unknown, so the poll fails closed: no issue work
    // is dispatched and the worker is told why.
    mocks.escalationHandoffFindMany.mockRejectedValueOnce(new Error("connection reset"));
    mocks.issueFindMany.mockResolvedValue([independentIssue(42)]);

    const body = await (await poll()).json();

    expect(body.type).toBe("idle");
    expect(body.reason).toContain("escalation brief could not be loaded");
    expect(body.reason).toContain("no issue or PR-fix work");
    expect(body.escalationDeferral).toEqual({
      scope: "all",
      issues: [],
      note: expect.stringContaining("escalation brief could not be loaded"),
    });
  });
});

describe("next-task lane availability routing (#1955)", () => {
  beforeEach(() => {
    delete process.env.DISPATCH_AUTH_MODE;
    resetAuthCaches();
    vi.clearAllMocks();
    mocks.prFixFindMany.mockResolvedValue([]);
    mocks.issueFindMany.mockResolvedValue([]);
    mocks.issueFindFirst.mockResolvedValue(null);
    mocks.findLeasedIssueIds.mockResolvedValue([]);
    mocks.laneSignalFindMany.mockResolvedValue([]);
    mocks.liveLeaseFindMany.mockResolvedValue([]);
    mocks.liveWorkFindMany.mockResolvedValue([]);
    mocks.escalationHandoffFindMany.mockResolvedValue([]);
    mocks.lifecycleEventFindMany.mockResolvedValue([]);
    mocks.capacityHandoffFindMany.mockResolvedValue([]);
    mocks.noPrConclusionFindMany.mockResolvedValue([]);
  });

  function poll(url = "/api/agents/example-agent/next-task?lane=local") {
    return GET(request(url), { params: Promise.resolve({ agentName: "example-agent" }) });
  }

  function configureLanes(overrides: Record<string, unknown> = {}) {
    setLaneConfig({
      lanes: [
        { id: "local", title: "Local", claimable: true, role: "default" },
        {
          id: "frontier",
          title: "Frontier",
          claimable: true,
          role: "escalation",
          availability: "disabled",
          fallbackPolicy: "fallback",
          fallbackLane: "local",
          allowEscalationOnlyFallback: true,
          ...overrides,
        },
        { id: "backlog", title: "Backlog", claimable: false },
      ],
    });
  }

  it("hands out a fallback issue to the effective lane with the routing decision", async () => {
    configureLanes();
    mocks.issueFindMany.mockResolvedValue([independentIssue(42, { currentLane: "frontier" })]);

    const body = await (await poll()).json();

    expect(body.type).toBe("implement");
    expect(body.lane).toBe("local");
    expect(body.configuredLane).toBe("frontier");
    expect(body.laneRouting).toMatchObject({
      configuredLane: "frontier",
      effectiveLane: "local",
      state: "disabled",
      policy: "fallback",
      held: false,
      fallbackAuthorized: true,
      escalationOnlyFallbackAuthorized: true,
      affectedCount: 1,
    });
  });

  it("does not hand out a wait-held issue and explains the hold", async () => {
    configureLanes({ fallbackPolicy: "wait", fallbackLane: undefined });
    mocks.issueFindMany.mockResolvedValue([independentIssue(42, { currentLane: "frontier" })]);

    const body = await (await poll("/api/agents/example-agent/next-task?lane=frontier")).json();

    expect(body.type).toBe("idle");
    expect(body.shouldRun).toBe(false);
    expect(body.reason).toContain("held by lane availability");
  });

  it("never moves a live writer to the fallback lane", async () => {
    configureLanes();
    mocks.issueFindMany.mockResolvedValue([independentIssue(42, { currentLane: "frontier" })]);
    mocks.liveLeaseFindMany.mockResolvedValue([{ issueId: "issue-42" }]);

    const body = await (await poll("/api/agents/example-agent/next-task")).json();

    expect(body.type).toBe("implement");
    expect(body.lane).toBe("frontier");
    expect(body.configuredLane).toBe("frontier");
    expect(body.laneRouting.effectiveLane).toBe("frontier");
    expect(body.laneRouting.fallbackAuthorized).toBe(false);
    expect(body.laneRouting.reason).toContain("live writer preserved");
  });
});

// ─── #1922: successor evidence reconciliation at hand-out ─────────────────────
//
// A successor attempt must not be granted on the row's RECORDED evidence alone.
// The reconciliation reads the PR's live head and live reviews through the
// configured forge capability before the hand-out, and either issues the
// attempt on the VERIFIED head (carrying the findings the recorded evidence
// never held), defers the candidate when freshness cannot be established, or
// records an explicit disposition when nothing remains to fix.
//
// The #1922 timeline: the previous attempt's PR had already been pushed
// (head 46c3e2764) and a reviewer had requested changes against that head,
// yet the successor attempt was issued with the OLD commit as its baseline and
// without that review — so the new worker repeated the previous worker's work
// and could claim credit for the earlier push (the FIXED publication guard
// compares the live head against the attempt baseline).

describe("GET next-task — successor evidence reconciliation (#1922)", () => {
  const LIVE_HEAD = "46c3e2764d9b3f1a2c4e5f60718293a4b5c6d7e8";
  const OLD_HEAD = "e4593829b1c2d3e4f5061728394a5b6c7d8e9f01";
  const CHANGES_REQUESTED_REVIEW = {
    id: 6447585454,
    user: "reviewer",
    state: "CHANGES_REQUESTED",
    commitId: LIVE_HEAD,
    submittedAt: "2026-12-21T19:59:08Z",
    body: "Please fix the flaky test",
  };

  // The row the conditional writes act on: the scripted one, else the freshest
  // (a materialized linked-PR row lands in `linkedRows`).
  let scriptedRow: any = null;

  beforeEach(() => {
    delete process.env.DISPATCH_AUTH_MODE;
    resetAuthCaches();
    // Each case starts from a clean call log: the block's assertions count the
    // writes of ONE poll.
    vi.clearAllMocks();
    mocks.linkedRows = [];
    scriptedRow = null;
    mocks.prFixHistoryCreate.mockResolvedValue({});
    mocks.issueFindMany.mockResolvedValue([]);
    mocks.issueFindFirst.mockResolvedValue(null);
    mocks.issueFindFirstLocked.mockResolvedValue(null);
    mocks.leaseFindFirst.mockResolvedValue(null);
    mocks.findLeasedIssueIds.mockResolvedValue([]);
    mocks.fetchPullRequestLabels.mockResolvedValue([]);
    mocks.fetchPullRequestHeadSha.mockResolvedValue(null);
    mocks.noPrConclusionFindMany.mockResolvedValue([]);
    mocks.noPrConclusionDeleteMany.mockResolvedValue({ count: 0 });
    // The reconciliation reads the live head and the live reviews; both must
    // be readable for the attempt to be issued. The route re-verifies the
    // head once more before issuance through @/lib/github's read.
    mocks.gprsHeadSha.mockResolvedValue(LIVE_HEAD);
    mocks.fetchPullRequestHeadSha.mockResolvedValue(LIVE_HEAD);
    mocks.gprsReviews.mockResolvedValue([]);
    // The inline reads are reset per case: a case that scripts them must not
    // leak its comments or its author into the next one.
    mocks.gprsReviewComments.mockResolvedValue([]);
    mocks.gprsReviewDetail.mockResolvedValue(null);
    mocks.prFixEvidenceFindMany.mockResolvedValue([]);
    // The settlement writer reads the row by (repo, pr); serve the queued row.
    mocks.prFixFindUniqueByRepo.mockImplementation(async ({ where }: any) => {
      const rows = [...mocks.linkedRows, ...((await mocks.prFixFindMany()) ?? [])];
      return rows.find((row: any) => row.repo === where.repo_pr.repo && row.pr === where.repo_pr.pr) ?? null;
    });
    // The issuance and the settlement are CONDITIONAL writes. Model them
    // against the live row: a pin the row cannot satisfy is a real miss (the
    // hand-out is dropped, the settlement no-ops), and a write that lands is
    // reflected in the row the next read sees. The head pins are the ones the
    // #1922 reconciliation added — they are exactly what the row must still
    // carry for the write to apply.
    mocks.prFixUpdateMany.mockImplementation(async ({ where, data }: any) => {
      const row = liveRow();
      if (!row) return { count: 1 };
      if (where?.id !== undefined && row.id !== where.id) return { count: 0 };
      if (where?.generation !== undefined && row.generation !== where.generation) return { count: 0 };
      if (where?.headSha !== undefined && (row.headSha ?? null) !== where.headSha) return { count: 0 };
      if (where?.attemptHeadSha !== undefined && (row.attemptHeadSha ?? null) !== where.attemptHeadSha) {
        return { count: 0 };
      }
      applyUpdate(row, data);
      return { count: 1 };
    });
  });

  /** The row the conditional writes act on: the scripted one, else the freshest. */
  function liveRow(): any {
    return scriptedRow ?? mocks.linkedRows[mocks.linkedRows.length - 1] ?? null;
  }

  /** A successor attempt: a review-fix row whose baseline is the OLD head. */
  function successorRow(overrides: Record<string, unknown> = {}) {
    return {
      id: "prfix-1922",
      repo: "org/repo",
      pr: 1918,
      issue: null,
      url: "https://github.com/org/repo/pull/1918",
      lane: "NORMAL",
      status: "QUEUED",
      type: "REVIEW_FEEDBACK",
      attemptType: "REVIEW_FEEDBACK",
      reason: "PR review: CHANGES_REQUESTED",
      feedback: ["recorded finding"],
      // #1922 review: the recorded finding is bound to the review evidence
      // identity the dispose tests put in the durable ledger, so the
      // per-body coverage proof can name a ledger row for it.
      feedbackEvidenceKeys: ["review:org/repo#1918:6447585454"],
      evidenceKeys: [],
      author: "bot",
      generation: 2,
      agentHandouts: [],
      headSha: OLD_HEAD,
      attemptHeadSha: OLD_HEAD,
      queuedAt: new Date("2026-01-01T00:00:00Z"),
      updatedAt: new Date("2026-01-01T00:00:00Z"),
      ...overrides,
    };
  }

  function scriptRow(row: Record<string, unknown>) {
    scriptedRow = row;
    mocks.prFixFindMany.mockResolvedValue([row]);
    mocks.prFixFindUnique.mockImplementation(async ({ where }: any) =>
      where.id === row.id ? { ...row } : null,
    );
  }

  /** The writes that pushed a hand-out record. */
  function handoutWrites() {
    return mocks.prFixUpdateMany.mock.calls
      .map(([args]: any) => args)
      .filter((args) => Array.isArray(args.data?.agentHandouts?.push));
  }

  it("issues the successor attempt on the verified head and ships the live review finding", async () => {
    const row = successorRow();
    scriptRow(row);
    // The review the recorded evidence never held: it landed after the row
    // was enqueued and the sync had not picked it up.
    mocks.gprsReviews.mockResolvedValue([CHANGES_REQUESTED_REVIEW]);

    const body = await (
      await GET(request("/api/agents/example-agent/next-task"), {
        params: Promise.resolve({ agentName: "example-agent" }),
      })
    ).json();

    expect(body.type).toBe("followup-pr");
    expect(body.reasons).toContain(
      `Review 6447585454 requested changes on ${LIVE_HEAD} by reviewer: Please fix the flaky test`,
    );
    // The recorded finding is still shipped — the reconciliation adds to the
    // recorded evidence, it never replaces it.
    expect(body.reasons).toContain("recorded finding");
    // The attempt's baseline is anchored to the VERIFIED head, so the FIXED
    // publication guard can only be satisfied by a push that lands after this
    // attempt started.
    const append = handoutWrites()[0];
    expect(append.data.attemptHeadSha).toBe(LIVE_HEAD);
    expect(append.data.headSha).toBe(LIVE_HEAD);
    // The write is pinned on the head values the reconciliation read, so a
    // head change between the reconciliation and the write defers the
    // hand-out instead of issuing it on a stale baseline.
    expect(append.where.headSha).toBe(OLD_HEAD);
    expect(append.where.attemptHeadSha).toBe(OLD_HEAD);
    // The dedup that produced the shipped findings ran against this exact
    // feedback snapshot: pin it so a concurrent enqueue evicting a body
    // between the reconciliation and the append misses instead of issuing
    // an attempt without that finding.
    expect(append.where.feedback).toEqual({ equals: ["recorded finding"] });
    expect(append.where.agentHandouts).toEqual({ equals: [] });
  });

  it("defers when the forge head moves between reconciliation and issuance", async () => {
    const row = successorRow();
    scriptRow(row);
    // The reconciliation verifies LIVE_HEAD (head, recheck, final), but a
    // push lands before the route's pre-issuance re-verification: the DB
    // pins still match (sync has not moved the row), so only the
    // re-verification catches it.
    mocks.gprsHeadSha
      .mockResolvedValueOnce(LIVE_HEAD)
      .mockResolvedValueOnce(LIVE_HEAD)
      .mockResolvedValueOnce(LIVE_HEAD)
      .mockResolvedValue("deadbeefdeadbeefdeadbeefdeadbeefdeadbeef");

    const body = await (
      await GET(request("/api/agents/example-agent/next-task"), {
        params: Promise.resolve({ agentName: "example-agent" }),
      })
    ).json();

    expect(body.type).toBe("idle");
    expect(handoutWrites()).toHaveLength(0);
  });

  it("defers the candidate when the forge head cannot be read (no stranded hand-out)", async () => {
    const row = successorRow();
    scriptRow(row);
    mocks.gprsHeadSha.mockResolvedValue(null);

    const body = await (
      await GET(request("/api/agents/example-agent/next-task"), {
        params: Promise.resolve({ agentName: "example-agent" }),
      })
    ).json();

    expect(body.type).toBe("idle");
    expect(body.shouldRun).toBe(false);
    // No hand-out, no dispatch stamp, no settlement: the row stays QUEUED
    // and the next poll retries.
    expect(handoutWrites()).toHaveLength(0);
    expect(
      mocks.prFixUpdateMany.mock.calls.filter(([args]: any) => args.data?.status === "FIXED"),
    ).toHaveLength(0);
  });

  it("defers the candidate when the forge's review evidence cannot be read", async () => {
    const row = successorRow();
    scriptRow(row);
    mocks.gprsReviews.mockResolvedValue(null);

    const body = await (
      await GET(request("/api/agents/example-agent/next-task"), {
        params: Promise.resolve({ agentName: "example-agent" }),
      })
    ).json();

    expect(body.type).toBe("idle");
    expect(handoutWrites()).toHaveLength(0);
  });

  it("never rewrites the baseline of an ACTIVE attempt", async () => {
    // Another agent already holds this generation: the attempt is active, so
    // its baseline is immutable and only the findings are reconciled.
    const row = successorRow({ agentHandouts: ["other-agent@2"] });
    scriptRow(row);
    mocks.gprsReviews.mockResolvedValue([CHANGES_REQUESTED_REVIEW]);

    const body = await (
      await GET(request("/api/agents/example-agent/next-task"), {
        params: Promise.resolve({ agentName: "example-agent" }),
      })
    ).json();

    expect(body.type).toBe("followup-pr");
    const append = handoutWrites()[0];
    expect(append.data.attemptHeadSha, "an active attempt's baseline is untouched").toBeUndefined();
    expect(append.data.headSha).toBeUndefined();
    // The reconciled finding still reaches the second worker.
    expect(body.reasons).toContain(
      `Review 6447585454 requested changes on ${LIVE_HEAD} by reviewer: Please fix the flaky test`,
    );
  });

  it("records an explicit disposition when nothing remains at the verified head", async () => {    const row = successorRow();
    scriptRow(row);
    // The durable ledger proves review evidence exists, and its recorded
    // version is no longer actionable: the finding was resolved. No live
    // review is outstanding, so nothing remains to fix.
    mocks.prFixEvidenceFindMany.mockResolvedValue([
      {
        itemId: row.id,
        identity: "review:org/repo#1918:6447585454",
        kind: "review",
        actionable: false,
        version: "state=changes_requested|commit=abc",
      },
    ]);

    const body = await (
      await GET(request("/api/agents/example-agent/next-task"), {
        params: Promise.resolve({ agentName: "example-agent" }),
      })
    ).json();

    expect(body.type, "nothing remains, so no worker run is spent").toBe("idle");
    expect(handoutWrites()).toHaveLength(0);
    // The row is settled through the canonical settlement writer as an
    // already-addressed fix.
    const settled = mocks.prFixUpdateMany.mock.calls.filter(
      ([args]: any) => args.data?.status === "FIXED",
    );
    expect(settled).toHaveLength(1);
    expect(mocks.prFixHistoryCreate).toHaveBeenCalled();
  });

  it("does not gate the mechanical REBASE lane", async () => {
    // The REBASE work item is re-derived live by its executor and its
    // model-phase marker is head-scoped, so the reconciliation does not apply
    // to that lane: the hand-out is granted without the successor reads.
    process.env.DISPATCH_REBASE_AGENTS = "example-agent";
    try {
      const row = successorRow({
        type: "REBASE",
        attemptType: "REBASE",
        reason: "Mechanical rebase: PR dirty against base (#1327)",
      });
      scriptRow(row);

      const body = await (
        await GET(
          request("/api/agents/example-agent/next-task?lane=local&capabilities=rebase-executor:1"),
          { params: Promise.resolve({ agentName: "example-agent" }) },
        )
      ).json();

      expect(body.type).toBe("followup-pr");
      expect(body.prFixItem.fixType).toBe("REBASE");
      expect(mocks.gprsHeadSha, "the REBASE lane reads no live head").not.toHaveBeenCalled();
      expect(mocks.gprsReviews, "the REBASE lane reads no live reviews").not.toHaveBeenCalled();
    } finally {
      delete process.env.DISPATCH_REBASE_AGENTS;
    }
  });

  it("#1922 review: defers when the head moves during the review fetch", async () => {
    // The head read returns LIVE_HEAD, the review fetch succeeds, but the
    // recheck head read returns a NEWER head: a push landed during the review
    // read. The reconciliation must defer, not issue on the stale head.
    const row = successorRow();
    scriptRow(row);
    mocks.gprsReviews.mockResolvedValue([CHANGES_REQUESTED_REVIEW]);
    const NEW_HEAD = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    let headReadCount = 0;
    mocks.gprsHeadSha.mockImplementation(async () => {
      headReadCount += 1;
      return headReadCount === 1 ? LIVE_HEAD : NEW_HEAD;
    });

    const body = await (
      await GET(request("/api/agents/example-agent/next-task"), {
        params: Promise.resolve({ agentName: "example-agent" }),
      })
    ).json();

    expect(body.type).toBe("idle");
    expect(body.shouldRun).toBe(false);
    expect(handoutWrites()).toHaveLength(0);
    expect(
      mocks.prFixUpdateMany.mock.calls.filter(([args]: any) => args.data?.status === "FIXED"),
    ).toHaveLength(0);
  });

  it("#1922 review: defers when the head recheck itself fails", async () => {
    // The first head read succeeds, the review fetch succeeds, but the recheck
    // head read throws: the head cannot be verified as stable, so defer.
    const row = successorRow();
    scriptRow(row);
    mocks.gprsReviews.mockResolvedValue([]);
    let headReadCount = 0;
    mocks.gprsHeadSha.mockImplementation(async () => {
      headReadCount += 1;
      if (headReadCount === 1) return LIVE_HEAD;
      throw new Error("forge unavailable");
    });

    const body = await (
      await GET(request("/api/agents/example-agent/next-task"), {
        params: Promise.resolve({ agentName: "example-agent" }),
      })
    ).json();

    expect(body.type).toBe("idle");
    expect(handoutWrites()).toHaveLength(0);
  });

  it("#1922 review: defers when the head moves during the inline evidence scan", async () => {
    // The first two head reads agree (the early recheck after the review
    // read), then a push lands while the inline comments, thread states, and
    // PR detail are read. The queue row still carries the OLD heads — sync had
    // not caught up — so the hand-out write's head pins cannot see the
    // forge-only change. The reconciliation must defer, so no successor
    // attempt is issued on the stale baseline.
    const row = successorRow();
    scriptRow(row);
    mocks.gprsReviews.mockResolvedValue([CHANGES_REQUESTED_REVIEW]);
    mocks.gprsReviewComments.mockResolvedValue([
      { id: "500", user: "reviewer", body: "Anchor this finding", path: "src/flaky.ts", line: 42 },
    ]);
    mocks.gprsReviewDetail.mockResolvedValue({ author: "bot" });
    const NEW_HEAD = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    let headReadCount = 0;
    mocks.gprsHeadSha.mockImplementation(async () => {
      headReadCount += 1;
      return headReadCount < 3 ? LIVE_HEAD : NEW_HEAD;
    });

    const body = await (
      await GET(request("/api/agents/example-agent/next-task"), {
        params: Promise.resolve({ agentName: "example-agent" }),
      })
    ).json();

    expect(body.type).toBe("idle");
    expect(handoutWrites(), "no hand-out on a head that moved during the evidence scan").toHaveLength(0);
    expect(
      mocks.prFixUpdateMany.mock.calls.filter(([args]: any) => args.data?.status === "FIXED"),
    ).toHaveLength(0);
  });

  it("#1922 review: pins the reconciled head snapshot on every ordinary issuance, not just when reanchoring", async () => {
    // The baseline already matches the live head (no rewrite needed), but the
    // append must still pin the head values the reconciliation read so a
    // concurrent queue update in the gap no-ops the write.
    const row = successorRow({
      headSha: LIVE_HEAD,
      attemptHeadSha: LIVE_HEAD,
    });
    scriptRow(row);
    mocks.gprsReviews.mockResolvedValue([]);

    const body = await (
      await GET(request("/api/agents/example-agent/next-task"), {
        params: Promise.resolve({ agentName: "example-agent" }),
      })
    ).json();

    expect(body.type).toBe("followup-pr");
    const append = handoutWrites()[0];
    // No reanchor: the data does not rewrite the baseline.
    expect(append.data.attemptHeadSha).toBeUndefined();
    expect(append.data.headSha).toBeUndefined();
    // But the where clause still pins the reconciled head values.
    expect(append.where.headSha).toBe(LIVE_HEAD);
    expect(append.where.attemptHeadSha).toBe(LIVE_HEAD);
  });

  it("#1922 review: the dispose settlement pins agentHandouts equals [] atomically", async () => {
    // The row is settled as already-addressed. The settlement write must pin
    // `agentHandouts: { equals: [] }` so a concurrent hand-out in the gap
    // no-ops the settlement instead of marking the row FIXED underneath the
    // new worker.
    const row = successorRow();
    scriptRow(row);
    mocks.prFixEvidenceFindMany.mockResolvedValue([
      {
        itemId: row.id,
        identity: "review:org/repo#1918:6447585454",
        kind: "review",
        actionable: false,
        version: "state=changes_requested|commit=abc",
      },
    ]);

    const body = await (
      await GET(request("/api/agents/example-agent/next-task"), {
        params: Promise.resolve({ agentName: "example-agent" }),
      })
    ).json();

    expect(body.type).toBe("idle");
    const settled = mocks.prFixUpdateMany.mock.calls.filter(
      ([args]: any) => args.data?.status === "FIXED",
    );
    expect(settled).toHaveLength(1);
    const settleWhere = settled[0][0].where;
    expect(settleWhere.agentHandouts).toEqual({ equals: [] });
  });

  it("#1922 review: the dispose settlement pins the RECORDED head, not the verified forge head", async () => {
    // The disposition was decided on a reconciled snapshot: the VERIFIED forge
    // head and the durable-ledger sequence. The conditional write must pin the
    // RECORDED head the decision was made AGAINST — the row's own head as read
    // from the row — because that is the row state the write targets. Pinning
    // the forge head made the write miss on every poll while the forge was
    // ahead of the queue, and the route logged FIXED anyway.
    const row = successorRow({ evidenceSequence: 42 });
    scriptRow(row);
    mocks.prFixEvidenceFindMany.mockResolvedValue([
      {
        itemId: row.id,
        identity: "review:org/repo#1918:6447585454",
        kind: "review",
        actionable: false,
        version: "state=changes_requested|commit=abc",
      },
    ]);

    const body = await (
      await GET(request("/api/agents/example-agent/next-task"), {
        params: Promise.resolve({ agentName: "example-agent" }),
      })
    ).json();

    expect(body.type).toBe("idle");
    const settled = mocks.prFixUpdateMany.mock.calls.filter(
      ([args]: any) => args.data?.status === "FIXED",
    );
    expect(settled).toHaveLength(1);
    const settleWhere = settled[0][0].where;
    expect(settleWhere.headSha).toBe(OLD_HEAD);
    expect(settleWhere.evidenceSequence).toBe(42);
    // #1922 review: the queued feedback snapshot is pinned too — the ledger
    // sequence does not advance when ingestion appends feedback without a
    // ledger row (unreadable-thread inline comments), so the feedback pin
    // closes that gap.
    expect(settleWhere.feedback).toEqual({ equals: ["recorded finding"] });
    // The verified head is kept separate: it describes the decision, in the
    // note the history records.
    expect(mocks.prFixHistoryCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ note: expect.stringContaining(LIVE_HEAD) }),
      }),
    );
  });

  it("#1922 review: a disposition that does not land is not reported as FIXED", async () => {
    // The settlement is a conditional write and can miss (a concurrent hand-out,
    // a head move, new evidence). A miss leaves the row QUEUED — or requeues it
    // as a fresh attempt — and never settles it. The route must report the
    // miss instead of logging a FIXED disposition that did not happen: the
    // operator otherwise sees a settled row that is still queued, and every
    // poll repeats the same failed disposition.
    const row = successorRow();
    scriptRow(row);
    mocks.prFixEvidenceFindMany.mockResolvedValue([
      {
        itemId: row.id,
        identity: "review:org/repo#1918:6447585454",
        kind: "review",
        actionable: false,
        version: "state=changes_requested|commit=abc",
      },
    ]);
    // The settlement write cannot apply: the row moved under the decision.
    mocks.prFixUpdateMany.mockImplementation(async ({ data }: any) =>
      data?.status === "FIXED" ? { count: 0 } : { count: 1 },
    );
    const info = vi.spyOn(console, "info").mockImplementation(() => {});

    try {
      const body = await (
        await GET(request("/api/agents/example-agent/next-task"), {
          params: Promise.resolve({ agentName: "example-agent" }),
        })
      ).json();

      expect(body.type).toBe("idle");
      expect(handoutWrites()).toHaveLength(0);
      const dispositions = info.mock.calls.map(
        (call: any[]) => (call.find((arg: any) => arg && typeof arg === "object") ?? {}).reason,
      );
      expect(dispositions, "a disposition that did not land is never logged as FIXED").not.toContain(
        "successor-evidence-disposed",
      );
      expect(dispositions).toContain("successor-evidence-disposition-missed");
    } finally {
      info.mockRestore();
    }
  });

  it("#1922 review: a linked-PR materialization keeps its own head pins, so the hand-out lands", async () => {
    // The materialization persists the head it read from the forge into BOTH
    // head columns. A candidate that omits them makes the issuance pin demand
    // NULL heads, which the fresh row cannot satisfy — the same-poll hand-out
    // is dropped and the work waits for a later poll.
    mocks.prFixFindMany.mockResolvedValue([]);
    mocks.issueFindMany.mockResolvedValue([linkedIssue(42, 15)]);
    // The claimant-fact read sees the linked issue row; the lane read keeps
    // its "no row" answer (a definitive NOT_ESCALATED parent).
    mocks.issueFindFirst.mockImplementation(async ({ where, select }: any = {}) => {
      if (select?.id === undefined && select?.labels === undefined) return null;
      const rows = (await mocks.issueFindMany()) ?? [];
      return rows.find((row: any) => row.number === where?.number) ?? null;
    });
    mocks.fetchPullRequestHeadSha.mockResolvedValue("b".repeat(40));
    mocks.gprsHeadSha.mockResolvedValue("b".repeat(40));
    mocks.prFixCreate.mockImplementation(async ({ data }: any) => {
      const item = { id: "linked-prfix", generation: 1, status: "QUEUED", agentHandouts: [], ...data };
      mocks.linkedRows.push(item);
      return item;
    });

    const body = await (
      await GET(request("/api/agents/example-agent/next-task?lane=local"), {
        params: Promise.resolve({ agentName: "example-agent" }),
      })
    ).json();

    expect(body.type).toBe("followup-pr");
    const append = handoutWrites()[0];
    // The pins describe the row the write targets: the head the
    // materialization persisted.
    expect(append.where.headSha).toBe("b".repeat(40));
    expect(append.where.attemptHeadSha).toBe("b".repeat(40));
  });

  it("#1922 review: a generation that moves under the reconciliation refuses the hand-out", async () => {
    // The queue read saw generation 2; the confirming read sees generation 3
    // (an operator requeue bumped it without changing either head SHA). The
    // reconciliation was decided for generation 2, so the newer generation must
    // not inherit its baseline — it would credit an earlier push as its own
    // progress. The issuance is refused; the next poll re-reconciles.
    const row = successorRow();
    mocks.prFixFindMany.mockResolvedValue([row]);
    mocks.prFixFindUnique.mockImplementation(async ({ where }: any) =>
      where.id === row.id ? { ...row, generation: 3 } : null,
    );
    mocks.prFixUpdateMany.mockResolvedValue({ count: 1 });

    const body = await (
      await GET(request("/api/agents/example-agent/next-task"), {
        params: Promise.resolve({ agentName: "example-agent" }),
      })
    ).json();

    expect(body.type).toBe("idle");
    expect(handoutWrites(), "no hand-out on a generation the reconciliation did not decide").toHaveLength(0);
  });
});
