import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { Prisma } from "@prisma/client";
import { TEST_AGENT_TOKEN as mockToken, makeDispatchEnvMock, authedRequest } from "@/test/route-helpers";
import { resetRateLimits } from "@/lib/rate-limit";

process.env.DISPATCH_AGENT_TOKEN = mockToken;

vi.mock("@/lib/dispatch-env", () => makeDispatchEnvMock());

const { mocks } = vi.hoisted(() => ({
  mocks: {
    transaction: vi.fn(),
    queryRaw: vi.fn(),
    deleteMany: vi.fn(),
    snapshotDeleteMany: vi.fn(),
    groomingUndoSnapshotFindMany: vi.fn(),
    agentRunFindMany: vi.fn(),
    agentWorkFindMany: vi.fn(),
    leaseFindMany: vi.fn(),
    groomingRunFindMany: vi.fn(),
    groomingApplicationFindMany: vi.fn(),
    issueMutationGuardFindMany: vi.fn(),
    groomerPendingReplyFindMany: vi.fn(),
    issueHandoffSettlementFindMany: vi.fn(),
    ownershipReleaseIntentFindMany: vi.fn(),
    ownershipReconcileCandidateFindMany: vi.fn(),
    groomingChildClaimFindMany: vi.fn(),
    noPrConclusionFindMany: vi.fn(),
    blockedExternalParkFindMany: vi.fn(),
  },
}));

// The transaction client the route's callback runs on: the raw candidate lock
// read, the undo-snapshot expiry, the 14 live-state dependent lookups, and the
// batched delete.
const txClient = {
  $queryRaw: mocks.queryRaw,
  issue: { deleteMany: mocks.deleteMany },
  groomingUndoSnapshot: { deleteMany: mocks.snapshotDeleteMany, findMany: mocks.groomingUndoSnapshotFindMany },
  agentRun: { findMany: mocks.agentRunFindMany },
  agentWork: { findMany: mocks.agentWorkFindMany },
  lease: { findMany: mocks.leaseFindMany },
  groomingRun: { findMany: mocks.groomingRunFindMany },
  groomingApplication: { findMany: mocks.groomingApplicationFindMany },
  issueMutationGuard: { findMany: mocks.issueMutationGuardFindMany },
  groomerPendingReply: { findMany: mocks.groomerPendingReplyFindMany },
  issueHandoffSettlement: { findMany: mocks.issueHandoffSettlementFindMany },
  ownershipReleaseIntent: { findMany: mocks.ownershipReleaseIntentFindMany },
  ownershipReconcileCandidate: { findMany: mocks.ownershipReconcileCandidateFindMany },
  groomingChildClaim: { findMany: mocks.groomingChildClaimFindMany },
  noPrConclusion: { findMany: mocks.noPrConclusionFindMany },
  blockedExternalPark: { findMany: mocks.blockedExternalParkFindMany },
};

const dependentFindManyMocks = [
  mocks.agentRunFindMany,
  mocks.agentWorkFindMany,
  mocks.leaseFindMany,
  mocks.groomingRunFindMany,
  mocks.groomingApplicationFindMany,
  mocks.groomingUndoSnapshotFindMany,
  mocks.issueMutationGuardFindMany,
  mocks.groomerPendingReplyFindMany,
  mocks.issueHandoffSettlementFindMany,
  mocks.ownershipReleaseIntentFindMany,
  mocks.ownershipReconcileCandidateFindMany,
  mocks.groomingChildClaimFindMany,
  mocks.noPrConclusionFindMany,
  mocks.blockedExternalParkFindMany,
];

vi.mock("@/lib/prisma", () => ({
  prisma: {
    $transaction: mocks.transaction,
  },
}));

import { POST } from "./route";

function pruneRequest(): Request {
  return authedRequest("http://localhost/api/issues/prune-closed", { method: "POST" });
}

describe("POST /api/issues/prune-closed — auth", () => {
  it("returns 401 when no authorization header is provided", async () => {
    const res = await POST(authedRequest("http://localhost/api/issues/prune-closed", {
      method: "POST",
      includeAuth: false,
    }));
    expect(res.status).toBe(401);
  });

  it("returns 401 when token is incorrect", async () => {
    const res = await POST(authedRequest("http://localhost/api/issues/prune-closed", {
      method: "POST",
      token: "wrong-token",
    }));
    expect(res.status).toBe(401);
  });
});

describe("POST /api/issues/prune-closed — retention prune", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetRateLimits();
    mocks.transaction.mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) => fn(txClient));
    mocks.queryRaw.mockResolvedValue([]);
    mocks.deleteMany.mockResolvedValue({ count: 0 });
    mocks.snapshotDeleteMany.mockResolvedValue({ count: 0 });
    for (const mock of dependentFindManyMocks) mock.mockResolvedValue([]);
  });

  it("prunes closed issues past the cutoff and reports zero exclusions", async () => {
    mocks.queryRaw.mockResolvedValue([{ id: "issue-a" }, { id: "issue-b" }]);
    mocks.deleteMany.mockImplementation(async ({ where }: { where: { id: { in: string[] } } }) => ({
      count: where.id.in.length,
    }));

    const res = await POST(pruneRequest());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.prunedCount).toBe(2);
    expect(body.excludedCount).toBe(0);
    expect(body.retentionDays).toBe(30);
    expect(mocks.deleteMany).toHaveBeenCalledWith({ where: { id: { in: ["issue-a", "issue-b"] } } });
  });

  it("expires undo snapshots older than the same cutoff, so held issues are eventually reclaimed", async () => {
    mocks.queryRaw.mockResolvedValue([{ id: "issue-a" }]);
    mocks.snapshotDeleteMany.mockResolvedValue({ count: 4 });
    mocks.deleteMany.mockImplementation(async ({ where }: { where: { id: { in: string[] } } }) => ({
      count: where.id.in.length,
    }));

    const res = await POST(pruneRequest());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.expiredUndoSnapshots).toBe(4);
    // Only undo state on a closed issue that is itself past the cutoff is
    // expired: live undo state (recent snapshots, or an open issue) is never
    // cleared. Expiry is counted, so the removal is visible, not silent —
    // and the issue whose snapshots all aged out is reclaimed in the same
    // pass.
    expect(mocks.snapshotDeleteMany).toHaveBeenCalledWith({
      where: {
        createdAt: expect.objectContaining({ lt: expect.any(Date) }),
        issue: { state: "closed", closedAt: expect.objectContaining({ lt: expect.any(Date) }) },
      },
    });
    expect(mocks.deleteMany).toHaveBeenCalledWith({ where: { id: { in: ["issue-a"] } } });
  });

  it("excludes a candidate carrying a live undo snapshot and reports the excluded count", async () => {
    mocks.queryRaw.mockResolvedValue([{ id: "issue-a" }, { id: "issue-b" }]);
    mocks.groomingUndoSnapshotFindMany.mockResolvedValue([{ issueId: "issue-b" }]);
    mocks.deleteMany.mockImplementation(async ({ where }: { where: { id: { in: string[] } } }) => ({
      count: where.id.in.length,
    }));

    const res = await POST(pruneRequest());
    expect(res.status).toBe(200);
    const body = await res.json();
    // Undo snapshots are live undo state, not derived history: an issue that
    // carries one is excluded from the bulk delete exactly like the other
    // live-state dependents, and reclaimed once its snapshots expire.
    expect(body.prunedCount).toBe(1);
    expect(body.excludedCount).toBe(1);
    expect(mocks.deleteMany).toHaveBeenCalledWith({ where: { id: { in: ["issue-a"] } } });
  });

  it("excludes candidates carrying live-state dependents and reports the excluded count", async () => {
    mocks.queryRaw.mockResolvedValue([{ id: "issue-a" }, { id: "issue-b" }, { id: "issue-c" }]);
    mocks.leaseFindMany.mockResolvedValue([{ issueId: "issue-b" }]);
    mocks.deleteMany.mockImplementation(async ({ where }: { where: { id: { in: string[] } } }) => ({
      count: where.id.in.length,
    }));

    const res = await POST(pruneRequest());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.prunedCount).toBe(2);
    expect(body.excludedCount).toBe(1);
    expect(mocks.deleteMany).toHaveBeenCalledWith({ where: { id: { in: ["issue-a", "issue-c"] } } });
  });

  it("excludes a candidate whose dependent hangs off the parent link", async () => {
    mocks.queryRaw.mockResolvedValue([{ id: "issue-a" }, { id: "issue-b" }]);
    mocks.groomingChildClaimFindMany.mockResolvedValue([{ parentIssueId: "issue-b" }]);
    mocks.deleteMany.mockImplementation(async ({ where }: { where: { id: { in: string[] } } }) => ({
      count: where.id.in.length,
    }));

    const res = await POST(pruneRequest());
    const body = await res.json();
    expect(body.prunedCount).toBe(1);
    expect(body.excludedCount).toBe(1);
    expect(mocks.deleteMany).toHaveBeenCalledWith({ where: { id: { in: ["issue-a"] } } });
  });

  it("excludes a candidate even when several dependents share one issue", async () => {
    mocks.queryRaw.mockResolvedValue([{ id: "issue-a" }, { id: "issue-b" }]);
    mocks.leaseFindMany.mockResolvedValue([{ issueId: "issue-b" }]);
    mocks.agentRunFindMany.mockResolvedValue([{ issueId: "issue-b" }]);
    mocks.noPrConclusionFindMany.mockResolvedValue([{ issueId: "issue-b" }]);
    mocks.deleteMany.mockImplementation(async ({ where }: { where: { id: { in: string[] } } }) => ({
      count: where.id.in.length,
    }));

    const res = await POST(pruneRequest());
    const body = await res.json();
    expect(body.prunedCount).toBe(1);
    expect(body.excludedCount).toBe(1);
    expect(mocks.deleteMany).toHaveBeenCalledWith({ where: { id: { in: ["issue-a"] } } });
  });

  it("skips the delete and reports nothing when no closed issue is past the cutoff", async () => {
    const res = await POST(pruneRequest());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.prunedCount).toBe(0);
    expect(body.excludedCount).toBe(0);
    expect(mocks.deleteMany).not.toHaveBeenCalled();
  });

  it("runs the pass in a READ COMMITTED transaction with an explicit timeout", async () => {
    await POST(pruneRequest());
    // The timeout overrides Prisma's 5s interactive-transaction default so a
    // large retention pass is not failed whole before the next scheduled run.
    expect(mocks.transaction).toHaveBeenCalledWith(expect.any(Function), {
      isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
      timeout: 120_000,
    });
  });

  it("batches dependent lookups and deletes to stay under the parameter limit", async () => {
    const ids = Array.from({ length: 1200 }, (_, i) => `issue-${i}`);
    mocks.queryRaw.mockResolvedValue(ids.map((id) => ({ id })));
    mocks.deleteMany.mockImplementation(async ({ where }: { where: { id: { in: string[] } } }) => ({
      count: where.id.in.length,
    }));

    const res = await POST(pruneRequest());
    const body = await res.json();
    expect(body.prunedCount).toBe(1200);
    expect(body.excludedCount).toBe(0);
    // 1200 candidates split into 500/500/200 batches.
    expect(mocks.leaseFindMany).toHaveBeenCalledTimes(3);
    expect(mocks.deleteMany).toHaveBeenCalledTimes(3);
    expect(mocks.leaseFindMany.mock.calls[0]?.[0]).toEqual({
      where: { issueId: { in: ids.slice(0, 500) } },
      distinct: ["issueId"],
      select: { issueId: true },
    });
    expect(mocks.deleteMany.mock.calls[2]?.[0]).toEqual({ where: { id: { in: ids.slice(1000) } } });
  });

  it("runs the dependent lookups one at a time instead of fanning them out", async () => {
    // An interactive transaction is pinned to a single connection, so running
    // the lookups concurrently buys no parallelism — it only piles queued
    // statements onto the transaction that already holds the candidate lock.
    // This pins that order: a fan-out puts every lookup in flight at once.
    let inFlight = 0;
    let maxInFlight = 0;
    for (const mock of dependentFindManyMocks) {
      mock.mockImplementation(async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 0));
        inFlight -= 1;
        return [];
      });
    }
    mocks.queryRaw.mockResolvedValue([{ id: "issue-a" }, { id: "issue-b" }]);

    const res = await POST(pruneRequest());
    expect(res.status).toBe(200);
    expect(maxInFlight).toBe(1);
  });

  it("respects DISPATCH_CLOSED_ISSUE_RETENTION_DAYS env var", async () => {
    process.env.DISPATCH_CLOSED_ISSUE_RETENTION_DAYS = "7";
    const res = await POST(pruneRequest());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.retentionDays).toBe(7);
    delete process.env.DISPATCH_CLOSED_ISSUE_RETENTION_DAYS;
  });
});

describe("POST /api/issues/prune-closed — retention setting validation", () => {
  const originalRetention = process.env.DISPATCH_CLOSED_ISSUE_RETENTION_DAYS;

  beforeEach(() => {
    vi.clearAllMocks();
    resetRateLimits();
    mocks.transaction.mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) => fn(txClient));
    mocks.queryRaw.mockResolvedValue([]);
    mocks.deleteMany.mockResolvedValue({ count: 0 });
    mocks.snapshotDeleteMany.mockResolvedValue({ count: 0 });
    for (const mock of dependentFindManyMocks) mock.mockResolvedValue([]);
  });

  afterEach(() => {
    if (originalRetention === undefined) {
      delete process.env.DISPATCH_CLOSED_ISSUE_RETENTION_DAYS;
    } else {
      process.env.DISPATCH_CLOSED_ISSUE_RETENTION_DAYS = originalRetention;
    }
  });

  async function postWithRetention(value: string) {
    process.env.DISPATCH_CLOSED_ISSUE_RETENTION_DAYS = value;
    return POST(pruneRequest());
  }

  it("rejects a non-numeric value with an actionable error and opens no transaction", async () => {
    const res = await postWithRetention("abc");
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.error).toContain("DISPATCH_CLOSED_ISSUE_RETENTION_DAYS");
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.deleteMany).not.toHaveBeenCalled();
  });

  it("rejects zero with an actionable error and opens no transaction", async () => {
    const res = await postWithRetention("0");
    expect(res.status).toBe(500);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("rejects a negative value with an actionable error and opens no transaction", async () => {
    const res = await postWithRetention("-5");
    expect(res.status).toBe(500);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("rejects a fractional value instead of truncating it", async () => {
    const res = await postWithRetention("7.5");
    expect(res.status).toBe(500);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("rejects a value above the accepted maximum", async () => {
    const res = await postWithRetention("36501");
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.error).toContain("36500");
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("rejects an astronomically large value that would overflow the cutoff date", async () => {
    const res = await postWithRetention("99999999999999999999");
    expect(res.status).toBe(500);
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("accepts the maximum accepted value", async () => {
    const res = await postWithRetention("36500");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.retentionDays).toBe(36500);
  });

  it("accepts the minimum accepted value", async () => {
    const res = await postWithRetention("1");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.retentionDays).toBe(1);
  });

  it("trims surrounding whitespace from a valid value", async () => {
    const res = await postWithRetention(" 7 ");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.retentionDays).toBe(7);
  });

  it("treats a blank value as unset and keeps the default", async () => {
    const res = await postWithRetention("");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.retentionDays).toBe(30);
  });
});
