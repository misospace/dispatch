import { describe, expect, it, vi, beforeEach } from "vitest";

const { mocks } = vi.hoisted(() => ({
  mocks: {
    leaseFindUnique: vi.fn(),
    leaseCreate: vi.fn(),
    leaseUpdate: vi.fn(),
    leaseDelete: vi.fn(),
    leaseDeleteMany: vi.fn(),
    leaseFindFirst: vi.fn(),
    leaseFindMany: vi.fn(),
    leaseUpdateMany: vi.fn(),
    issueFindUnique: vi.fn(),
    auditLogCreate: vi.fn(),
    // The durable issuance ledger write (#1491): the fenced retry's ONLY
    // authority. If the mint stopped recording it, every retry would answer
    // `stale-generation` while the rest of the suite stayed green.
    attemptIssuanceCreate: vi.fn(),
    // #1918 review: the recorded-claim AgentWork release surfaces.
    agentWorkFindMany: vi.fn(),
    agentWorkUpdate: vi.fn(),
    agentWorkHistoryCreate: vi.fn(),
  },
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    lease: {
      findUnique: mocks.leaseFindUnique,
      create: mocks.leaseCreate,
      update: mocks.leaseUpdate,
      delete: mocks.leaseDelete,
      deleteMany: mocks.leaseDeleteMany,
      findFirst: mocks.leaseFindFirst,
      findMany: mocks.leaseFindMany,
      updateMany: mocks.leaseUpdateMany,
    },
    issue: {
      findUnique: mocks.issueFindUnique,
    },
    auditLog: {
      create: mocks.auditLogCreate,
    },
    attemptIssuance: {
      create: mocks.attemptIssuanceCreate,
    },
    agentWork: {
      findMany: mocks.agentWorkFindMany,
      update: mocks.agentWorkUpdate,
    },
    agentWorkHistory: {
      create: mocks.agentWorkHistoryCreate,
    },
    $transaction: async (arg: any) => (Array.isArray(arg) ? Promise.all(arg) : arg()),
  },
}));

vi.mock("@/lib/issue-mutation-guard", () => ({
  withIssueMutationGuard: async (_request: unknown, callback: any) => {
    const result = await callback(undefined, { resuming: false });
    return { status: "completed", value: result.value };
  },
}));

vi.mock("@/lib/next-action", () => ({
  buildResumeContext: vi.fn((input) => ({ ...input, nextAction: "inspect_issue" })),
  isValidCheckpoint: vi.fn((cp) => ["issue_claimed", "branch_created", "changes_made"].includes(cp)),
}));

import { Prisma } from "@prisma/client";
import { upsertLease, findActiveLeasesForIssue, releaseLease, releaseLeaseIfUnchanged, releaseExpiredLeases, resolveActiveWork, findLeasedIssueIds, calculateLeaseExpiry, releaseLeaseByRecordedClaim, releaseAgentWorkByRecordedIds, DEFAULT_LEASE_TTL_MS } from "./lease";

function makeNow() { return new Date(); }
function makeLease(overrides: Partial<any> = {}) {
  const now = makeNow();
  return { id: "l-1", agentName: "saffron", issueId: "i-1", checkpoint: "issue_claimed", branch: null, prUrl: null, expiredAt: now, renewedAt: null, createdAt: now, ...overrides };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("calculateLeaseExpiry", () => {
  it("returns a date TTL milliseconds in the future", () => {
    const expiry = calculateLeaseExpiry(60_000);
    expect(expiry.getTime()).toBeGreaterThan(Date.now());
    expect(expiry.getTime() - Date.now()).toBeGreaterThan(59_000);
  });

  it("uses DEFAULT_LEASE_TTL_MS when no TTL provided", () => {
    const before = Date.now();
    const expiry = calculateLeaseExpiry();
    const after = Date.now();
    expect(expiry.getTime() - before).toBeGreaterThanOrEqual(DEFAULT_LEASE_TTL_MS - 2);
    expect(expiry.getTime() - before).toBeLessThanOrEqual(DEFAULT_LEASE_TTL_MS + 2);
  });
});

describe("upsertLease", () => {
  describe("create path", () => {
    it("creates a new lease when none exists", async () => {
      mocks.leaseFindUnique.mockImplementation(() => Promise.resolve(null));
      const now = makeNow();
      mocks.leaseCreate.mockImplementation((args: any) => Promise.resolve({ id: "l-1", ...args.data }));

      const result = await upsertLease({ agentName: "saffron", issueId: "i-1" });

      expect(result.created).toBe(true);
      const callData = (mocks.leaseCreate.mock.calls[0] as any)[0].data;
      expect(callData.agentName).toBe("saffron");
      expect(callData.issueId).toBe("i-1");
      expect(callData.checkpoint).toBe("issue_claimed");
    });

    it("passes checkpoint and branch to create", async () => {
      mocks.leaseFindUnique.mockImplementation(() => Promise.resolve(null));
      mocks.leaseCreate.mockImplementation((args: any) => Promise.resolve({ id: "l-1", ...args.data }));

      await upsertLease({ agentName: "saffron", issueId: "i-1", checkpoint: "branch_created", branch: "fix/123" });

      const callData = (mocks.leaseCreate.mock.calls[0] as any)[0].data;
      expect(callData.checkpoint).toBe("branch_created");
      expect(callData.branch).toBe("fix/123");
    });

    it("passes prUrl to create", async () => {
      mocks.leaseFindUnique.mockImplementation(() => Promise.resolve(null));
      mocks.leaseCreate.mockImplementation((args: any) => Promise.resolve({ id: "l-1", ...args.data }));

      await upsertLease({ agentName: "saffron", issueId: "i-1", checkpoint: "pr_opened", branch: "fix/123", prUrl: "https://github.com/org/repo/pull/456" });

      const callData = (mocks.leaseCreate.mock.calls[0] as any)[0].data;
      expect(callData.prUrl).toBe("https://github.com/org/repo/pull/456");
    });

    it("reports that the create minted the claim token", async () => {
      // #1254: the caller that may destroy the receipt must know it minted
      // it — a renewal that merely echoed a live attempt's token may not.
      mocks.leaseFindUnique.mockImplementation(() => Promise.resolve(null));
      mocks.leaseCreate.mockImplementation((args: any) => Promise.resolve({ id: "l-1", ...args.data }));

      const result = await upsertLease({ agentName: "saffron", issueId: "i-1" });

      expect(result.created).toBe(true);
      expect(result.mintedToken).toBe(true);
    });

    it("records the durable issuance for the minted token (#1491)", async () => {
      // The mint IS the issuance: the fenced retry's ONLY authority is the
      // durable ledger row written here. Without it every retry for this
      // attempt would answer `stale-generation` — and nothing else in the
      // suite would notice.
      mocks.leaseFindUnique.mockImplementation(() => Promise.resolve(null));
      mocks.leaseCreate.mockImplementation((args: any) => Promise.resolve({ id: "l-1", ...args.data }));

      await upsertLease({ agentName: "saffron", issueId: "i-1" });

      expect(mocks.attemptIssuanceCreate).toHaveBeenCalledTimes(1);
      const data = (mocks.attemptIssuanceCreate.mock.calls[0] as any)[0].data;
      expect(data).toMatchObject({
        surface: "issue",
        attemptId: "i-1",
        agentName: "saffron",
        token: expect.any(String),
      });
      // The recorded token IS the token the lease carries — a retry presents
      // exactly that receipt.
      const leaseData = (mocks.leaseCreate.mock.calls[0] as any)[0].data;
      expect(data.token).toBe(leaseData.claimToken);
    });
  });

  describe("concurrent create race", () => {
    it("returns the winner's lease when a concurrent create hits the unique constraint", async () => {
      // Both callers pass the findUnique null check before either lease
      // exists. The first create wins; the second hits P2002 on
      // @@unique([agentName, issueId]) and must re-read the winner.
      const winner = makeLease({ id: "l-winner" });
      let createCount = 0;
      mocks.leaseFindUnique.mockImplementation(() => {
        // First call per caller: no lease yet. Re-read after P2002: winner.
        return Promise.resolve(createCount > 0 ? winner : null);
      });
      mocks.leaseCreate.mockImplementation(() => {
        createCount += 1;
        if (createCount === 1) return Promise.resolve(winner);
        return Promise.reject(
          new Prisma.PrismaClientKnownRequestError("unique", { code: "P2002", clientVersion: "test" })
        );
      });

      const [a, b] = await Promise.all([
        upsertLease({ agentName: "saffron", issueId: "i-1" }),
        upsertLease({ agentName: "saffron", issueId: "i-1" }),
      ]);

      expect(mocks.leaseCreate).toHaveBeenCalledTimes(2);
      // Both callers end up with the winner's lease, no 500.
      expect(a.lease.id).toBe("l-winner");
      expect(b.lease.id).toBe("l-winner");
      expect(a.created).toBe(true);
      expect(b.created).toBe(false);
      // #1254: the loser did NOT mint the winner's token — only the caller
      // that created the row may treat the receipt as its own.
      expect(a.mintedToken).toBe(true);
      expect(b.mintedToken).toBe(false);
    });

    it("re-throws non-unique create errors", async () => {
      mocks.leaseFindUnique.mockImplementation(() => Promise.resolve(null));
      mocks.leaseCreate.mockImplementation(() => Promise.reject(new Error("connection lost")));

      await expect(upsertLease({ agentName: "saffron", issueId: "i-1" })).rejects.toThrow("connection lost");
      expect(mocks.leaseFindUnique).toHaveBeenCalledTimes(1);
    });

    it("succeeds when a transient create failure is retried", async () => {
      mocks.leaseFindUnique.mockResolvedValue(null);
      mocks.leaseCreate
        .mockRejectedValueOnce(new Error("connection lost"))
        .mockImplementation(async ({ data }: any) => ({ id: "l-1", ...data }));

      await expect(upsertLease({ agentName: "saffron", issueId: "i-1" })).rejects.toThrow("connection lost");
      const retry = await upsertLease({ agentName: "saffron", issueId: "i-1" });
      expect(retry.created).toBe(true);
      expect(retry.lease.claimToken).toMatch(/^claim_/);
      expect(mocks.leaseCreate).toHaveBeenCalledTimes(2);
    });
  });

  describe("renew path", () => {
    it("renews an existing lease (same agent, same issue)", async () => {
      mocks.leaseFindUnique.mockImplementation(() => Promise.resolve(makeLease({ id: "l-1" })));
      mocks.leaseUpdate.mockImplementation((args: any) => Promise.resolve({ ...makeLease(args.where), ...args.data }));

      const result = await upsertLease({ agentName: "saffron", issueId: "i-1" });

      expect(result.created).toBe(false);
      expect(mocks.leaseUpdate).toHaveBeenCalled();
      const updateData = (mocks.leaseUpdate.mock.calls[0] as any)[0].data;
      expect(updateData.renewedAt).toBeDefined();
    });

    it("updates checkpoint on renewal", async () => {
      mocks.leaseFindUnique.mockImplementation(() => Promise.resolve(makeLease({ id: "l-1" })));
      mocks.leaseUpdate.mockImplementation((args: any) => Promise.resolve({ ...makeLease(args.where), ...args.data }));

      await upsertLease({ agentName: "saffron", issueId: "i-1", checkpoint: "branch_created", branch: "fix/123" });

      const updateData = (mocks.leaseUpdate.mock.calls[0] as any)[0].data;
      expect(updateData.checkpoint).toBe("branch_created");
      expect(updateData.branch).toBe("fix/123");
    });

    it("clears terminal ownership evidence on a claim-path re-claim of a live row (#1251)", async () => {
      mocks.leaseFindUnique.mockImplementation(() =>
        Promise.resolve(makeLease({ id: "l-1", disposition: "released", dispositionNote: "done", retryAfter: new Date(), waitReason: "dep" })),
      );
      mocks.leaseUpdate.mockImplementation((args: any) => Promise.resolve({ ...makeLease(args.where), ...args.data }));

      const result = await upsertLease({ agentName: "saffron", issueId: "i-1" });

      expect(result.created).toBe(false);
      const updateData = (mocks.leaseUpdate.mock.calls[0] as any)[0].data;
      // A fresh claim assertion must not inherit the previous attempt's
      // terminal disposition or external-wait marker (#1251 review MAJOR-2).
      expect(updateData.disposition).toBeNull();
      expect(updateData.dispositionNote).toBeNull();
      expect(updateData.successorRef).toBeNull();
      expect(updateData.dispositionOccurredAt).toBeNull();
      expect(updateData.dispositionObservedAt).toBeNull();
      expect(updateData.retryAfter).toBeNull();
      expect(updateData.waitReason).toBeNull();
    });

    it("rotates the claim token and resets ownership provenance when reactivating a live-but-disposed row (#1251/#1256)", async () => {
      // The claim route reuses the row instead of creating one, so the
      // retired incarnation's token must not survive into the new attempt.
      mocks.leaseFindUnique.mockImplementation(() =>
        Promise.resolve(
          makeLease({
            id: "l-1",
            claimToken: "claim_retired",
            disposition: "released",
            dispositionNote: "done",
            successorRef: "next-agent",
            dispositionOccurredAt: new Date(),
            dispositionObservedAt: new Date(),
            retryAfter: new Date(),
            waitReason: "dep",
            runRef: "run-old",
            registeredAt: new Date(),
            registrationOccurredAt: new Date(),
            renewCount: 7,
            lastRenewalObservedAt: new Date(),
            lastRenewalOccurredAt: new Date(),
          }),
        ),
      );
      mocks.leaseUpdate.mockImplementation((args: any) =>
        Promise.resolve({ ...makeLease(args.where), ...args.data }),
      );

      const result = await upsertLease({ agentName: "saffron", issueId: "i-1" });

      expect(result.created).toBe(false);
      const updateData = (mocks.leaseUpdate.mock.calls[0] as any)[0].data;
      // New attempt ⇒ new fencing token, minted with the clear.
      expect(updateData.claimToken).toEqual(expect.stringMatching(/^claim_/));
      expect(updateData.claimToken).not.toBe("claim_retired");
      // The returned lease carries the rotated token, never the stale one.
      expect(result.lease.claimToken).toBe(updateData.claimToken);
      expect(result.lease.claimToken).not.toBe("claim_retired");
      // #1254: the reactivation minted the token — the row is this attempt's
      // own receipt, so a supersede cleanup may delete it.
      expect(result.mintedToken).toBe(true);
      // Terminal evidence cleared.
      expect(updateData.disposition).toBeNull();
      expect(updateData.dispositionNote).toBeNull();
      expect(updateData.successorRef).toBeNull();
      expect(updateData.dispositionOccurredAt).toBeNull();
      expect(updateData.dispositionObservedAt).toBeNull();
      expect(updateData.retryAfter).toBeNull();
      expect(updateData.waitReason).toBeNull();
      // Retired attempt's ownership provenance reset to fresh defaults.
      expect(updateData.runRef).toBeNull();
      expect(updateData.registeredAt).toBeNull();
      expect(updateData.registrationOccurredAt).toBeNull();
      expect(updateData.renewCount).toBe(0);
      expect(updateData.lastRenewalObservedAt).toBeNull();
      expect(updateData.lastRenewalOccurredAt).toBeNull();
    });

    it("keeps the claim token and registration evidence when renewing a live non-disposed row", async () => {
      mocks.leaseFindUnique.mockImplementation(() =>
        Promise.resolve(
          makeLease({
            id: "l-1",
            claimToken: "claim_live",
            disposition: null,
            runRef: "run-live",
            registeredAt: new Date(),
            registrationOccurredAt: new Date(),
            renewCount: 3,
            lastRenewalObservedAt: new Date(),
            lastRenewalOccurredAt: new Date(),
          }),
        ),
      );
      mocks.leaseUpdate.mockImplementation((args: any) =>
        Promise.resolve({ ...makeLease(args.where), claimToken: "claim_live", ...args.data }),
      );

      const result = await upsertLease({ agentName: "saffron", issueId: "i-1", checkpoint: "branch_created" });

      expect(result.created).toBe(false);
      expect(result.lease.claimToken).toBe("claim_live");
      const updateData = (mocks.leaseUpdate.mock.calls[0] as any)[0].data;
      // A heartbeating worker keeps its receipt and its liveness evidence.
      expect(updateData.claimToken).toBeUndefined();
      expect(updateData.runRef).toBeUndefined();
      expect(updateData.registeredAt).toBeUndefined();
      expect(updateData.registrationOccurredAt).toBeUndefined();
      expect(updateData.renewCount).toBeUndefined();
      expect(updateData.lastRenewalObservedAt).toBeUndefined();
      expect(updateData.lastRenewalOccurredAt).toBeUndefined();
      // #1254: this renewal only echoed the live attempt's token — it did NOT
      // mint the receipt, so a supersede cleanup must leave the row intact.
      expect(result.mintedToken).toBe(false);
    });

    it("mints a fresh claim token when renewing a token-less row retired by Phase A (#1254)", async () => {
      // The reconciler's Phase A retires the fence with `claimToken = null`
      // while leaving `disposition = null`. A claim that supersedes the
      // pending intent must NOT echo that null token into the new attempt.
      mocks.leaseFindUnique.mockImplementation(() =>
        Promise.resolve(
          makeLease({
            id: "l-1",
            claimToken: null,
            disposition: null,
            registeredAt: new Date(),
            renewCount: 4,
            lastRenewalObservedAt: new Date(),
          }),
        ),
      );
      mocks.leaseUpdate.mockImplementation((args: any) =>
        Promise.resolve({ ...makeLease(args.where), claimToken: null, ...args.data }),
      );

      const result = await upsertLease({ agentName: "saffron", issueId: "i-1" });

      expect(result.created).toBe(false);
      const updateData = (mocks.leaseUpdate.mock.calls[0] as any)[0].data;
      expect(updateData.claimToken).toEqual(expect.stringMatching(/^claim_/));
      expect(result.lease.claimToken).toBe(updateData.claimToken);
      // Not a reactivation: the row's liveness provenance survives.
      expect(updateData.runRef).toBeUndefined();
      expect(updateData.registeredAt).toBeUndefined();
      expect(updateData.renewCount).toBeUndefined();
      // #1254: the renewal minted the fresh token — the receipt is this
      // attempt's own, so a supersede cleanup may delete it.
      expect(result.mintedToken).toBe(true);
      // #1491: a minted token IS an issuance — the durable ledger row is the
      // fenced retry's only authority, so the mint must record it.
      expect(mocks.attemptIssuanceCreate).toHaveBeenCalledTimes(1);
      const issuanceData = (mocks.attemptIssuanceCreate.mock.calls[0] as any)[0].data;
      expect(issuanceData).toMatchObject({
        surface: "issue",
        attemptId: "i-1",
        agentName: "saffron",
        token: updateData.claimToken,
      });
    });
  });
});

describe("findActiveLeasesForIssue", () => {
  it("returns leases with expiredAt in the future", async () => {
    mocks.leaseFindMany.mockImplementation(() => Promise.resolve([makeLease({ id: "l-1", expiredAt: new Date(Date.now() + 1000) })]));

    const result = await findActiveLeasesForIssue("i-1");

    expect(result).toHaveLength(1);
    expect(mocks.leaseFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ issueId: "i-1", expiredAt: { gt: expect.any(Date) } }),
    }));
  });

  it("returns empty array when no active leases exist", async () => {
    mocks.leaseFindMany.mockImplementation(() => Promise.resolve([]));

    const result = await findActiveLeasesForIssue("i-99");

    expect(result).toEqual([]);
  });
});

describe("releaseLease", () => {
  it("deletes the lease and returns it", async () => {
    mocks.leaseDelete.mockImplementation(() => Promise.resolve(makeLease({ id: "l-1" })));

    const result = await releaseLease("l-1");

    expect(result).not.toBeNull();
    expect(result!.id).toBe("l-1");
    expect(mocks.leaseDelete).toHaveBeenCalledWith({ where: { id: "l-1" } });
  });

  it("returns null on failure", async () => {
    mocks.leaseDelete.mockImplementation(() => Promise.reject(new Error("not found")));

    const result = await releaseLease("nonexistent");

    expect(result).toBeNull();
  });
});

describe("releaseLeaseIfUnchanged", () => {
  /**
   * SQL-equivalent evaluation of the CAS where-clause against a lease row,
   * so the fence's behavior (a row renewed or re-tokenized after acquisition
   * must NOT match) is asserted behaviorally rather than as a where-shape
   * snapshot.
   */
  function receiptMatches(row: Record<string, unknown>, where: Record<string, unknown>): boolean {
    return (
      row.id === where.id &&
      row.claimToken === where.claimToken &&
      Number(row.renewedAt) === Number(where.renewedAt)
    );
  }

  it("deletes through the fence and reports the row count", async () => {
    mocks.leaseDeleteMany.mockImplementation(() => Promise.resolve({ count: 1 }));

    const result = await releaseLeaseIfUnchanged({ id: "l-1", claimToken: "tok-a", renewedAt: new Date(1_000) });

    expect(result).toBe(1);
  });

  it("carries the acquired receipt values as null-normalized fence terms", async () => {
    mocks.leaseDeleteMany.mockImplementation(() => Promise.resolve({ count: 1 }));

    await releaseLeaseIfUnchanged({ id: "l-1", claimToken: undefined, renewedAt: undefined });

    expect(mocks.leaseDeleteMany).toHaveBeenCalledWith({
      where: { id: "l-1", claimToken: null, renewedAt: null },
    });
  });

  it("does not destroy a row renewed or re-tokenized after acquisition (stale attempt)", async () => {
    mocks.leaseDeleteMany.mockImplementation(() => Promise.resolve({ count: 0 }));

    // The attempt acquired a minted receipt; a newer attempt then renewed the
    // row (#1256: renewals re-stamp `renewedAt`, reactivations rotate
    // `claimToken`). Deleting through the captured fence terms must keep
    // matching the original row and the newer incarnation's row must NOT
    // match — the stale attempt's release selects 0 rows.
    const acquired = { id: "l-1", claimToken: "tok-a", renewedAt: new Date(1_000) };
    await releaseLeaseIfUnchanged(acquired);

    const where = mocks.leaseDeleteMany.mock.calls[0][0].where;
    expect(receiptMatches({ id: "l-1", claimToken: "tok-a", renewedAt: new Date(1_000) }, where)).toBe(true);
    expect(receiptMatches({ id: "l-1", claimToken: "tok-a", renewedAt: new Date(2_000) }, where)).toBe(false);
    expect(receiptMatches({ id: "l-1", claimToken: "tok-b", renewedAt: new Date(1_000) }, where)).toBe(false);
    expect(receiptMatches({ id: "l-1", claimToken: null, renewedAt: null }, where)).toBe(false);
  });

  it("reports 0 when the fence matches no row", async () => {
    mocks.leaseDeleteMany.mockImplementation(() => Promise.resolve({ count: 0 }));

    const result = await releaseLeaseIfUnchanged({ id: "l-1", claimToken: "tok-a", renewedAt: new Date(1_000) });

    expect(result).toBe(0);
  });

  it("swallows store errors and reports 0 (best-effort cleanup)", async () => {
    mocks.leaseDeleteMany.mockImplementation(() => Promise.reject(new Error("not found")));

    const result = await releaseLeaseIfUnchanged({ id: "l-1", claimToken: "tok-a", renewedAt: new Date(1_000) });

    expect(result).toBe(0);
  });
});

/**
 * SQL three-valued evaluation of the `releaseExpiredLeases` tombstone CAS
 * against one lease row, so the park-skip and already-dispositioned guards
 * are behavioral rather than a where-shape snapshot. The clause stamps
 * leases whose `expiredAt` has elapsed, whose wait marker is gone
 * (`retryAfter IS NULL` — unknown-safe: the NULL arm is literal null
 * equality — or `retryAfter` already elapsed) and that carry no disposition
 * yet: a tombstoned row is skipped by idempotency, a reactivated row
 * (disposition cleared by a re-claim) is skipped while its new epoch lives.
 */
function matchesReleaseExpiredWhere(
  lease: Record<string, unknown>,
  where: { expiredAt: { lte: Date }; disposition: null; OR: Array<Record<string, unknown>> },
): boolean {
  const expiredAt = lease.expiredAt as Date;
  const retryAfter = (lease.retryAfter ?? null) as Date | null;
  const disposition = (lease.disposition ?? null) as string | null;
  if (expiredAt.getTime() > where.expiredAt.lte.getTime()) return false;
  if (disposition !== where.disposition) return false;
  for (const arm of where.OR) {
    if (arm.retryAfter === null) {
      if (retryAfter === null) return true;
      continue;
    }
    const armLte = (arm.retryAfter as { lte: Date }).lte;
    if (retryAfter !== null && retryAfter.getTime() <= armLte.getTime()) return true;
  }
  return false;
}

describe("releaseExpiredLeases (#1417 tombstone)", () => {
  it("tombstones expired leases with a system-stamped disposition and returns the count", async () => {
    mocks.leaseUpdateMany.mockImplementation(() => Promise.resolve({ count: 2 }));

    const result = await releaseExpiredLeases("i-1");

    expect(result).toBe(2);
    // The cleanup must never delete: a deleted row is destroyed evidence
    // (#1417), and the park/epoch guards below are only meaningful while the
    // row survives.
    expect(mocks.leaseDeleteMany).not.toHaveBeenCalled();
    const call = (mocks.leaseUpdateMany.mock.calls[0] as any)[0];
    // The tombstone write touches ONLY the disposition marker fields: the
    // claim-epoch fence (claimToken/expiredAt) and the renewal provenance
    // must survive untouched for the reconciler's Phase A epoch CAS.
    expect(call.data).toEqual({
      disposition: "expired",
      dispositionNote: expect.stringContaining("#1417"),
      dispositionObservedAt: expect.any(Date),
    });
    expect(call.where.issueId).toBe("i-1");
    expect(call.where.disposition).toBeNull();
    expect(call.where.expiredAt).toBeDefined();
    expect(call.where.OR).toBeDefined();
  });

  it("returns 0 when no expired lease matches", async () => {
    mocks.leaseUpdateMany.mockImplementation(() => Promise.resolve({ count: 0 }));

    const result = await releaseExpiredLeases("i-99");

    expect(result).toBe(0);
  });

  it("does not select a lease whose retryAfter park is still running, so cleanup cannot erase the park evidence (#1316, #1334)", async () => {
    let capturedWhere: { expiredAt: { lte: Date }; disposition: null; OR: Array<Record<string, unknown>> } | undefined;
    mocks.leaseUpdateMany.mockImplementation(async (args: any) => {
      capturedWhere = args.where;
      return { count: 0 };
    });

    const result = await releaseExpiredLeases("i-1");

    expect(result).toBe(0);
    expect(capturedWhere).toBeDefined();

    // A still-running park — expired ownership TTL, wait deadline in the
    // future — is NOT selected: the block park (or a renewal's externalWait)
    // owns its receipt until the deadline elapses.
    expect(
      matchesReleaseExpiredWhere(
        makeLease({ expiredAt: new Date(Date.now() - 5 * 60_000), retryAfter: new Date(Date.now() + 3600_000) }),
        capturedWhere!,
      ),
    ).toBe(false);
    // The expired lease this cleanup exists for is still selected…
    expect(
      matchesReleaseExpiredWhere(
        makeLease({ expiredAt: new Date(Date.now() - 5 * 60_000), retryAfter: null }),
        capturedWhere!,
      ),
    ).toBe(true);
    // …and the lease-existence gate stays intact: a non-expired lease is
    // never selected by the cleanup, park or no park.
    expect(
      matchesReleaseExpiredWhere(
        makeLease({ expiredAt: new Date(Date.now() + 5 * 60_000), retryAfter: null }),
        capturedWhere!,
      ),
    ).toBe(false);
  });

  it("selects an expired lease once its retryAfter has elapsed (park over)", async () => {
    let capturedWhere: { expiredAt: { lte: Date }; disposition: null; OR: Array<Record<string, unknown>> } | undefined;
    mocks.leaseUpdateMany.mockImplementation(async (args: any) => {
      capturedWhere = args.where;
      return { count: 0 };
    });

    await releaseExpiredLeases("i-1");

    expect(capturedWhere).toBeDefined();
    expect(
      matchesReleaseExpiredWhere(
        makeLease({ expiredAt: new Date(Date.now() - 5 * 60_000), retryAfter: new Date(Date.now() - 60_000) }),
        capturedWhere!,
      ),
    ).toBe(true);
    // The boundary is inclusive per `lte`: a retryAfter exactly at the
    // cleanup's `now` is no longer a park.
    expect(
      matchesReleaseExpiredWhere(
        makeLease({ expiredAt: new Date(Date.now() - 5 * 60_000), retryAfter: capturedWhere!.expiredAt.lte }),
        capturedWhere!,
      ),
    ).toBe(true);
  });

  it("is idempotent and never re-stamps a row that already carries a disposition", async () => {
    let capturedWhere: { expiredAt: { lte: Date }; disposition: null; OR: Array<Record<string, unknown>> } | undefined;
    mocks.leaseUpdateMany.mockImplementation(async (args: any) => {
      capturedWhere = args.where;
      return { count: 0 };
    });

    await releaseExpiredLeases("i-1");

    expect(capturedWhere).toBeDefined();
    // A row this call already tombstoned (disposition "expired") or a row
    // with any terminal disposition does not match the CAS again…
    expect(
      matchesReleaseExpiredWhere(
        makeLease({ expiredAt: new Date(Date.now() - 5 * 60_000), disposition: "expired" }),
        capturedWhere!,
      ),
    ).toBe(false);
    expect(
      matchesReleaseExpiredWhere(
        makeLease({ expiredAt: new Date(Date.now() - 5 * 60_000), disposition: "completed" }),
        capturedWhere!,
      ),
    ).toBe(false);
    // …and neither does a row a concurrent re-claim just reactivated: the
    // reactivation pushed `expiredAt` forward (a fresh TTL), so the expiry
    // predicate — not the disposition — is what protects the live attempt.
    expect(
      matchesReleaseExpiredWhere(
        makeLease({ expiredAt: new Date(Date.now() + 5 * 60_000), disposition: null, renewedAt: new Date() }),
        capturedWhere!,
      ),
    ).toBe(false);
  });
});

describe("resolveActiveWork", () => {
  it("returns resume context when agent has an active lease", async () => {
    mocks.leaseFindFirst.mockImplementation(() => Promise.resolve({
      id: "l-1",
      agentName: "saffron",
      issueId: "i-1",
      checkpoint: "issue_claimed",
      branch: null,
      prUrl: null,
      expiredAt: new Date(Date.now() + 60_000),
      renewedAt: makeNow(),
      createdAt: makeNow(),
      issue: { number: 42, repository: { fullName: "misospace/dispatch" } },
    }));

    mocks.issueFindUnique.mockImplementation(() => Promise.resolve({ id: "i-1" }));

    const result = await resolveActiveWork("saffron");

    expect(result).not.toBeNull();
    expect(result!.issueNumber).toBe(42);
    expect(result!.repoFullName).toBe("misospace/dispatch");
  });

  it("returns null when agent has no active lease", async () => {
    mocks.leaseFindFirst.mockImplementation(() => Promise.resolve(null));

    const result = await resolveActiveWork("opencode");

    expect(result).toBeNull();
  });

  it("returns most recently renewed lease when multiple exist", async () => {
    mocks.leaseFindFirst.mockImplementation(() => Promise.resolve({
      id: "l-2",
      agentName: "saffron",
      issueId: "i-2",
      checkpoint: "branch_created",
      branch: "fix/123",
      prUrl: null,
      expiredAt: new Date(Date.now() + 60_000),
      renewedAt: makeNow(),
      createdAt: makeNow(),
      issue: { number: 123, repository: { fullName: "org/repo" } },
    }));

    mocks.issueFindUnique.mockImplementation(() => Promise.resolve({ id: "i-2" }));

    const result = await resolveActiveWork("saffron");

    expect(result!.issueNumber).toBe(123);
    expect(mocks.leaseFindFirst).toHaveBeenCalledWith(expect.objectContaining({
      orderBy: { renewedAt: "desc" },
    }));
  });

  it("releases and returns null for corrupted checkpoint", async () => {
    mocks.leaseFindFirst.mockImplementation(() => Promise.resolve({
      id: "l-1",
      agentName: "saffron",
      issueId: "i-1",
      checkpoint: "invalid_checkpoint_value",
      branch: null,
      prUrl: null,
      expiredAt: new Date(Date.now() + 60_000),
      renewedAt: makeNow(),
      createdAt: makeNow(),
      issue: { number: 42, repository: { fullName: "misospace/dispatch" } },
    }));

    const result = await resolveActiveWork("saffron");

    expect(result).toBeNull();
    expect(mocks.leaseDelete).toHaveBeenCalledWith({ where: { id: "l-1" } });
  });

  it("releases and returns null when referenced issue is missing (orphaned lease)", async () => {
    mocks.leaseFindFirst.mockImplementation(() => Promise.resolve({
      id: "l-1",
      agentName: "saffron",
      issueId: "i-missing",
      checkpoint: "issue_claimed",
      branch: null,
      prUrl: null,
      expiredAt: new Date(Date.now() + 60_000),
      renewedAt: makeNow(),
      createdAt: makeNow(),
      issue: { number: 999, repository: { fullName: "misospace/dispatch" } },
    }));

    mocks.issueFindUnique.mockImplementation(() => Promise.resolve(null));

    const result = await resolveActiveWork("saffron");

    expect(result).toBeNull();
    expect(mocks.leaseDelete).toHaveBeenCalledWith({ where: { id: "l-1" } });
    expect(mocks.auditLogCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: "orphan_lease_released",
          notes: expect.stringContaining("referenced issue i-missing not found in Dispatch"),
        }),
      })
    );
  });

  it("returns context and does not release when referenced issue exists", async () => {
    mocks.leaseFindFirst.mockImplementation(() => Promise.resolve({
      id: "l-1",
      agentName: "saffron",
      issueId: "i-1",
      checkpoint: "issue_claimed",
      branch: null,
      prUrl: null,
      expiredAt: new Date(Date.now() + 60_000),
      renewedAt: makeNow(),
      createdAt: makeNow(),
      issue: { number: 42, repository: { fullName: "misospace/dispatch" } },
    }));

    mocks.issueFindUnique.mockImplementation(() => Promise.resolve({ id: "i-1" }));

    const result = await resolveActiveWork("saffron");

    expect(result).not.toBeNull();
    expect(result!.issueNumber).toBe(42);
    expect(mocks.leaseDelete).not.toHaveBeenCalled();
  });
});

describe("findLeasedIssueIds", () => {
  it("returns issue IDs of leases from other agents", async () => {
    mocks.leaseFindMany.mockImplementation(() => Promise.resolve([
      { issueId: "i-1" },
      { issueId: "i-2" },
    ]));

    const result = await findLeasedIssueIds("saffron");

    expect(result).toEqual(["i-1", "i-2"]);
    expect(mocks.leaseFindMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ agentName: { not: "saffron" } }),
    }));
  });

  it("returns empty array when no other-agent leases exist", async () => {
    mocks.leaseFindMany.mockImplementation(() => Promise.resolve([]));

    const result = await findLeasedIssueIds("saffron");

    expect(result).toEqual([]);
  });
});

describe("claim token fencing (#1256)", () => {
  it("mints an opaque claim token on lease creation", async () => {
    mocks.leaseFindUnique.mockResolvedValue(null);
    mocks.leaseCreate.mockImplementation((args: any) => Promise.resolve({ id: "l-1", ...args.data }));

    const result = await upsertLease({ agentName: "saffron", issueId: "i-1" });

    const token = result.lease.claimToken;
    expect(typeof token).toBe("string");
    expect(token.length).toBeGreaterThan(10);
    expect(token).toMatch(/^claim_/);
  });

  it("issues a distinct token for every new claim (re-claims are fenced)", async () => {
    mocks.leaseFindUnique.mockResolvedValue(null);
    mocks.leaseCreate.mockImplementation((args: any) => Promise.resolve({ id: "l-1", ...args.data }));

    await upsertLease({ agentName: "saffron", issueId: "i-1" });
    await upsertLease({ agentName: "saffron", issueId: "i-1" });

    const [first, second] = mocks.leaseCreate.mock.calls.map((c: any) => c[0].data.claimToken);
    expect(first).not.toBe(second);
  });

  it("keeps the claim token stable across renewals (heartbeats do not invalidate it)", async () => {
    mocks.leaseFindUnique.mockResolvedValue(makeLease({ id: "l-1", claimToken: "claim_stable" }));
    mocks.leaseUpdate.mockImplementation((args: any) =>
      Promise.resolve({ ...makeLease(args.where), claimToken: "claim_stable", ...args.data }),
    );

    await upsertLease({ agentName: "saffron", issueId: "i-1", checkpoint: "branch_created" });

    const updateData = (mocks.leaseUpdate.mock.calls[0] as any)[0].data;
    // Renewal must NOT mint or rewrite a token — the issued receipt stays valid.
    expect(updateData.claimToken).toBeUndefined();
  });

  it("exposes the claim token on the resume context so a resuming worker keeps its receipt", async () => {
    mocks.leaseFindFirst.mockResolvedValue({
      id: "l-1",
      agentName: "saffron",
      issueId: "i-1",
      checkpoint: "issue_claimed",
      branch: null,
      prUrl: null,
      claimToken: "claim_resume-me",
      expiredAt: new Date(Date.now() + 60_000),
      renewedAt: makeNow(),
      createdAt: makeNow(),
      issue: { number: 42, repository: { fullName: "misospace/dispatch" } },
    });
    mocks.issueFindUnique.mockResolvedValue({ id: "i-1" });

    const result = await resolveActiveWork("saffron");

    expect(result).not.toBeNull();
    expect(result!.claimToken).toBe("claim_resume-me");
  });

  it("leaves claimToken undefined for legacy token-less leases", async () => {
    mocks.leaseFindFirst.mockResolvedValue({
      id: "l-1",
      agentName: "saffron",
      issueId: "i-1",
      checkpoint: "issue_claimed",
      branch: null,
      prUrl: null,
      claimToken: null,
      expiredAt: new Date(Date.now() + 60_000),
      renewedAt: makeNow(),
      createdAt: makeNow(),
      issue: { number: 42, repository: { fullName: "misospace/dispatch" } },
    });
    mocks.issueFindUnique.mockResolvedValue({ id: "i-1" });

    const result = await resolveActiveWork("saffron");

    expect(result!.claimToken).toBeUndefined();
  });
});

describe("releaseLeaseByRecordedClaim (#1918 review)", () => {
  beforeEach(() => {
    mocks.leaseDeleteMany.mockResolvedValue({ count: 1 });
  });

  it("releases nothing when no lease was recorded", async () => {
    const count = await releaseLeaseByRecordedClaim("alpha", "i-1", null, null);

    expect(count).toBe(0);
    expect(mocks.leaseDeleteMany).not.toHaveBeenCalled();
  });

  it("deletes ONLY the recorded row, CAS'd on id and claim token", async () => {
    const count = await releaseLeaseByRecordedClaim("alpha", "i-1", "lease-1", "tok-1");

    expect(count).toBe(1);
    expect(mocks.leaseDeleteMany).toHaveBeenCalledTimes(1);
    const where = mocks.leaseDeleteMany.mock.calls[0][0].where;
    expect(where.id).toBe("lease-1");
    expect(where.agentName).toBe("alpha");
    expect(where.issueId).toBe("i-1");
    expect(where.claimToken).toBe("tok-1");
    expect(where.expiredAt).toEqual({ gt: expect.any(Date) });
  });

  it("matches a token-less recorded claim by a null token", async () => {
    await releaseLeaseByRecordedClaim("alpha", "i-1", "lease-1", null);

    const where = mocks.leaseDeleteMany.mock.calls[0][0].where;
    expect(where.claimToken).toBeNull();
  });
});

describe("releaseAgentWorkByRecordedIds (#1918 review)", () => {
  beforeEach(() => {
    mocks.agentWorkFindMany.mockResolvedValue([]);
    mocks.agentWorkUpdate.mockResolvedValue({});
    mocks.agentWorkHistoryCreate.mockResolvedValue({});
  });

  it("releases nothing when no AgentWork was recorded", async () => {
    const count = await releaseAgentWorkByRecordedIds("alpha", "i-1", []);

    expect(count).toBe(0);
    expect(mocks.agentWorkFindMany).not.toHaveBeenCalled();
    expect(mocks.agentWorkUpdate).not.toHaveBeenCalled();
  });

  it("releases ONLY the recorded ids that are still active", async () => {
    mocks.agentWorkFindMany.mockResolvedValue([{ id: "work-1" }]);

    const count = await releaseAgentWorkByRecordedIds("alpha", "i-1", ["work-1", "work-2"]);

    expect(count).toBe(1);
    const where = mocks.agentWorkFindMany.mock.calls[0][0].where;
    expect(where.id).toEqual({ in: ["work-1", "work-2"] });
    expect(where.agentName).toBe("alpha");
    expect(where.issueId).toBe("i-1");
    expect(where.state).toEqual({ in: ["CLAIMED", "IN_PROGRESS", "BLOCKED"] });
    expect(mocks.agentWorkUpdate).toHaveBeenCalledTimes(1);
    expect(mocks.agentWorkUpdate.mock.calls[0][0].where).toEqual({ id: "work-1" });
    expect(mocks.agentWorkUpdate.mock.calls[0][0].data.state).toBe("RELEASED");
    expect(mocks.agentWorkHistoryCreate).toHaveBeenCalledTimes(1);
  });

  it("releases nothing when the recorded rows are no longer active", async () => {
    mocks.agentWorkFindMany.mockResolvedValue([]);

    const count = await releaseAgentWorkByRecordedIds("alpha", "i-1", ["work-1"]);

    expect(count).toBe(0);
    expect(mocks.agentWorkUpdate).not.toHaveBeenCalled();
    expect(mocks.agentWorkHistoryCreate).not.toHaveBeenCalled();
  });
});
