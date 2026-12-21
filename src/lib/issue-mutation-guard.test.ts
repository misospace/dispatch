import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  GITHUB_RETRY_MAX_DELAY_MS,
  githubCallBudgetMs,
  githubFetchTimeoutMs,
} from "@/lib/github-auth";
import {
  GUARD_HEARTBEAT_MS,
  GUARD_OVERRIDE_MIN_AGE_MS,
  fencedWriteTimeoutForCalls,
  fencedWriteTimeoutMs,
  withIssueMutationGuard,
} from "./issue-mutation-guard";

vi.mock("@/lib/prisma", () => ({ prisma: {
  issueMutationGuard: { create: vi.fn(), findUnique: vi.fn(), updateMany: vi.fn(), deleteMany: vi.fn() },
  $transaction: vi.fn(),
} }));

const request = { issueId: "issue-1", operation: "claim" };
const row = (overrides = {}) => ({ issueId: "issue-1", ownerToken: "existing", operation: "claim", agentName: null, claimToken: null, executing: false, ...overrides });

describe("issue mutation guard", () => {
  let prisma: Awaited<typeof import("@/lib/prisma")>["prisma"];
  beforeEach(async () => {
    vi.clearAllMocks();
    prisma = (await import("@/lib/prisma")).prisma;
  });

  it("creates a committed fence and removes only its owner on completion", async () => {
    vi.mocked(prisma.issueMutationGuard.create).mockResolvedValue({} as never);
    vi.mocked(prisma.issueMutationGuard.findUnique).mockResolvedValue(row({ executing: true }) as never);
    vi.mocked(prisma.issueMutationGuard.deleteMany as any).mockResolvedValue({ count: 1 });
    const callback = vi.fn(async (tx, context) => ({ complete: true, value: [tx, context.resuming] }));
    await expect(withIssueMutationGuard(request, callback)).resolves.toMatchObject({ status: "completed", value: [undefined, false] });
    expect(callback).toHaveBeenCalledOnce();
    expect(prisma.issueMutationGuard.deleteMany).toHaveBeenCalledWith({ where: { issueId: "issue-1", ownerToken: "existing", executing: true } });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });

  it("removes a freshly created ownership guard when the operation throws (#1251)", async () => {
    vi.mocked(prisma.issueMutationGuard.create).mockResolvedValue({} as never);
    vi.mocked(prisma.issueMutationGuard.findUnique).mockResolvedValue(row({ operation: "ownership", executing: true }) as never);
    vi.mocked(prisma.issueMutationGuard.deleteMany as any).mockResolvedValue({ count: 1 });
    const boom = new Error("db blip");
    await expect(
      withIssueMutationGuard({ issueId: "issue-1", operation: "ownership", agentName: "alpha", claimToken: "t1" }, async () => {
        throw boom;
      }),
    ).rejects.toBe(boom);
    // Ownership writes are local + idempotent: a failed attempt must not leave
    // an unrecoverable guard (no resume branch exists for "ownership").
    expect(prisma.issueMutationGuard.deleteMany).toHaveBeenCalledWith({ where: { issueId: "issue-1", ownerToken: "existing", executing: true } });
    expect(prisma.issueMutationGuard.updateMany).not.toHaveBeenCalled();
  });

  it("removes a freshly created unassign guard when the operation throws (#1361)", async () => {
    vi.mocked(prisma.issueMutationGuard.create).mockResolvedValue({} as never);
    vi.mocked(prisma.issueMutationGuard.findUnique).mockResolvedValue(row({ operation: "unassign", executing: true }) as never);
    vi.mocked(prisma.issueMutationGuard.deleteMany as any).mockResolvedValue({ count: 1 });
    const boom = new Error("db blip");
    await expect(
      withIssueMutationGuard({ issueId: "issue-1", operation: "unassign" }, async () => {
        throw boom;
      }),
    ).rejects.toBe(boom);
    // No resume branch exists for "unassign", so a failed attempt must not
    // leave a demoted guard row behind: a demoted row is invisible to the
    // ownership inspect surface and would wedge every writer on the issue.
    expect(prisma.issueMutationGuard.deleteMany).toHaveBeenCalledWith({ where: { issueId: "issue-1", ownerToken: "existing", executing: true } });
    expect(prisma.issueMutationGuard.updateMany).not.toHaveBeenCalled();
  });

  it("removes a freshly created unclaim guard when the operation throws (#1367)", async () => {
    vi.mocked(prisma.issueMutationGuard.create).mockResolvedValue({} as never);
    vi.mocked(prisma.issueMutationGuard.findUnique).mockResolvedValue(row({ operation: "unclaim", executing: true }) as never);
    vi.mocked(prisma.issueMutationGuard.deleteMany as any).mockResolvedValue({ count: 1 });
    const boom = new Error("db blip");
    await expect(
      withIssueMutationGuard({ issueId: "issue-1", operation: "unclaim", agentName: "worker" }, async () => {
        throw boom;
      }),
    ).rejects.toBe(boom);
    // Same posture as unassign (#1361): the unclaim route releases the anchor
    // on every handled path, so a failed attempt must not leave a demoted
    // guard row behind — a demoted row is invisible to the ownership inspect
    // surface and would wedge every writer on the issue.
    expect(prisma.issueMutationGuard.deleteMany).toHaveBeenCalledWith({ where: { issueId: "issue-1", ownerToken: "existing", executing: true } });
    expect(prisma.issueMutationGuard.updateMany).not.toHaveBeenCalled();
  });

  it("removes a freshly created reassign guard when the operation throws (#1395)", async () => {
    vi.mocked(prisma.issueMutationGuard.create).mockResolvedValue({} as never);
    vi.mocked(prisma.issueMutationGuard.findUnique).mockResolvedValue(row({ operation: "reassign", executing: true }) as never);
    vi.mocked(prisma.issueMutationGuard.deleteMany as any).mockResolvedValue({ count: 1 });
    const boom = new Error("db blip");
    await expect(
      withIssueMutationGuard({ issueId: "issue-1", operation: "reassign", agentName: "new-agent" }, async () => {
        throw boom;
      }),
    ).rejects.toBe(boom);
    // Same posture as unclaim (#1367): the agent-work reassign route releases
    // the anchor on every handled path and has no resume branch, so an
    // escaped throw must not leave a demoted guard row behind — a demoted
    // row is invisible to the ownership inspect surface and would wedge
    // every writer on the issue, claims included.
    expect(prisma.issueMutationGuard.deleteMany).toHaveBeenCalledWith({ where: { issueId: "issue-1", ownerToken: "existing", executing: true } });
    expect(prisma.issueMutationGuard.updateMany).not.toHaveBeenCalled();
  });

  it("allows only the exact nonexecuting release to CAS-resume", async () => {
    vi.mocked(prisma.issueMutationGuard.create).mockRejectedValue({ code: "P2002" } as never);
    vi.mocked(prisma.issueMutationGuard.findUnique).mockResolvedValue(row({ operation: "capacity-release", agentName: "worker", claimToken: "token" }) as never);
    vi.mocked(prisma.issueMutationGuard.updateMany as any).mockResolvedValue({ count: 1 });
    const result = await withIssueMutationGuard({ issueId: "issue-1", operation: "capacity-release", agentName: "worker", claimToken: "token" }, async (_, context) => ({ complete: false, value: context.resuming }));
    expect(result).toMatchObject({ status: "retained", value: true });
    expect(prisma.issueMutationGuard.updateMany).toHaveBeenCalledWith({ where: { issueId: "issue-1", ownerToken: "existing", executing: false }, data: { executing: true } });
    expect(prisma.issueMutationGuard.updateMany).toHaveBeenLastCalledWith({ where: { issueId: "issue-1", ownerToken: "existing", executing: true }, data: { executing: false } });
  });

  it.each([
    { operation: "capacity-release", agentName: "other", claimToken: "token" },
    { operation: "capacity-release", agentName: "worker", claimToken: "other" },
    { operation: "claim", agentName: "worker", claimToken: "token" },
  ])("rejects mismatched credentials", async (attempt) => {
    vi.mocked(prisma.issueMutationGuard.create).mockRejectedValue({ code: "P2002" } as never);
    vi.mocked(prisma.issueMutationGuard.findUnique).mockResolvedValue(row({ operation: "capacity-release", agentName: "worker", claimToken: "token" }) as never);
    const callback = vi.fn();
    expect(await withIssueMutationGuard({ issueId: "issue-1", ...attempt }, callback)).toMatchObject({ status: "busy" });
    expect(callback).not.toHaveBeenCalled();
    expect(prisma.issueMutationGuard.updateMany).not.toHaveBeenCalled();
  });

  it("allows only the exact same agent to resume a nonexecuting claim", async () => {
    vi.mocked(prisma.issueMutationGuard.create).mockRejectedValue({ code: "P2002" } as never);
    vi.mocked(prisma.issueMutationGuard.findUnique).mockResolvedValue(row({ agentName: "worker" }) as never);
    vi.mocked(prisma.issueMutationGuard.updateMany as any).mockResolvedValue({ count: 1 });
    const callback = vi.fn(async (_, context) => ({ complete: true, value: context.resuming }));
    await expect(withIssueMutationGuard({ ...request, agentName: "worker" }, callback)).resolves.toMatchObject({ status: "completed", value: true });
    expect(callback).toHaveBeenCalledOnce();
  });

  it("keeps an executing exact retry busy", async () => {
    vi.mocked(prisma.issueMutationGuard.create).mockRejectedValue({ code: "P2002" } as never);
    vi.mocked(prisma.issueMutationGuard.findUnique).mockResolvedValue(row({ operation: "capacity-release", agentName: "worker", claimToken: "token", executing: true }) as never);
    expect(await withIssueMutationGuard({ issueId: "issue-1", operation: "capacity-release", agentName: "worker", claimToken: "token" }, vi.fn())).toMatchObject({ status: "busy" });
    expect(prisma.issueMutationGuard.updateMany).not.toHaveBeenCalled();
  });

  it("blocks a same-agent reclaim while old cleanup is paused, then admits a new epoch", async () => {
    let stored: any = null;
    vi.mocked(prisma.issueMutationGuard.create as any).mockImplementation(async ({ data }: any) => {
      if (stored) throw { code: "P2002" };
      stored = { ...data };
      return stored;
    });
    vi.mocked(prisma.issueMutationGuard.findUnique as any).mockImplementation(async () => stored);
    vi.mocked(prisma.issueMutationGuard.deleteMany as any).mockImplementation(async ({ where }: any) => {
      if (stored?.ownerToken !== where.ownerToken) return { count: 0 };
      stored = null;
      return { count: 1 };
    });
    let resume!: () => void;
    let started!: () => void;
    const entered = new Promise<void>((resolve) => { started = resolve; });
    const pause = new Promise<void>((resolve) => { resume = resolve; });
    const release = withIssueMutationGuard({ issueId: "issue-1", operation: "capacity-release", agentName: "worker", claimToken: "old-token" }, async () => {
      started();
      await pause;
      return { complete: true, value: "old cleanup finished" };
    });
    await entered;
    const newClaim = vi.fn(async () => ({ complete: true, value: "new-token" }));
    expect(await withIssueMutationGuard({ ...request, agentName: "worker" }, newClaim)).toMatchObject({ status: "busy" });
    expect(newClaim).not.toHaveBeenCalled();
    resume();
    await release;
    expect(await withIssueMutationGuard({ ...request, agentName: "worker" }, newClaim)).toMatchObject({ status: "completed", value: "new-token" });
  });

  it("removes a new lease guard after transient failure so a retry can acquire it", async () => {
    let stored: any = null;
    vi.mocked(prisma.issueMutationGuard.create as any).mockImplementation(async ({ data }: any) => {
      if (stored) throw { code: "P2002" };
      stored = { ...data };
      return stored;
    });
    vi.mocked(prisma.issueMutationGuard.findUnique as any).mockImplementation(async () => stored);
    vi.mocked(prisma.issueMutationGuard.deleteMany as any).mockImplementation(async ({ where }: any) => {
      if (stored?.ownerToken !== where.ownerToken) return { count: 0 };
      stored = null;
      return { count: 1 };
    });
    const leaseRequest = { issueId: "issue-1", operation: "lease", agentName: "worker" };
    await expect(withIssueMutationGuard(leaseRequest, async () => { throw new Error("transient"); })).rejects.toThrow("transient");
    expect(stored).toBeNull();
    const retry = await withIssueMutationGuard(leaseRequest, async () => ({ complete: true, value: "lease created" }));
    expect(retry).toMatchObject({ status: "completed", value: "lease created" });
    expect(prisma.issueMutationGuard.create).toHaveBeenCalledTimes(2);
  });

  it("removes a new groom-undo guard after a leaked throw so the issue is never wedged (#1738 review)", async () => {
    // The undo has no resume branch: a leaked throw (a GitHub read failing
    // mid-undo, a store outage) deletes the anchor instead of leaving a
    // demoted row that would refuse every writer on the issue.
    let stored: any = null;
    vi.mocked(prisma.issueMutationGuard.create as any).mockImplementation(async ({ data }: any) => {
      if (stored) throw { code: "P2002" };
      stored = { ...data };
      return stored;
    });
    vi.mocked(prisma.issueMutationGuard.findUnique as any).mockImplementation(async () => stored);
    vi.mocked(prisma.issueMutationGuard.deleteMany as any).mockImplementation(async ({ where }: any) => {
      if (stored?.ownerToken !== where.ownerToken) return { count: 0 };
      stored = null;
      return { count: 1 };
    });
    const undoRequest = { issueId: "issue-1", operation: "groom-undo" };
    await expect(
      withIssueMutationGuard(undoRequest, async () => { throw new Error("github read failed"); }),
    ).rejects.toThrow("github read failed");
    expect(stored).toBeNull();
    const retry = await withIssueMutationGuard(undoRequest, async () => ({ complete: true, value: "undone" }));
    expect(retry).toMatchObject({ status: "completed", value: "undone" });
  });

  it("allows only the exact same agent to resume a nonexecuting stale-release (#1251)", async () => {
    // The stale-work sweep fences its whole decide-and-release pipeline under
    // "stale-release". A failed release leaves the guard non-executing; the
    // NEXT sweep of the same (issue, agent) must resume it — its steps are
    // conditional updates keyed off persisted state plus an epoch-deduped
    // release, so re-entry is safe.
    vi.mocked(prisma.issueMutationGuard.create).mockRejectedValue({ code: "P2002" } as never);
    vi.mocked(prisma.issueMutationGuard.findUnique).mockResolvedValue(
      row({ operation: "stale-release", agentName: "alpha" }) as never,
    );
    vi.mocked(prisma.issueMutationGuard.updateMany as any).mockResolvedValue({ count: 1 });
    const callback = vi.fn(async (_tx, context) => ({ complete: true, value: context.resuming }));
    await expect(
      withIssueMutationGuard({ issueId: "issue-1", operation: "stale-release", agentName: "alpha" }, callback),
    ).resolves.toMatchObject({ status: "completed", value: true });
    expect(callback).toHaveBeenCalledOnce();
  });

  it.each([
    { operation: "stale-release", agentName: "beta" },
    { operation: "claim", agentName: "alpha" },
    { operation: "lease", agentName: "alpha" },
  ])("does not let mismatched writers resume a stale-release guard", async (attempt) => {
    // Resume is exact on operation AND agent: a different agent's sweep, or
    // any claim-path writer, still gets `busy` and touches nothing.
    vi.mocked(prisma.issueMutationGuard.create).mockRejectedValue({ code: "P2002" } as never);
    vi.mocked(prisma.issueMutationGuard.findUnique).mockResolvedValue(
      row({ operation: "stale-release", agentName: "alpha" }) as never,
    );
    const callback = vi.fn();
    expect(await withIssueMutationGuard({ issueId: "issue-1", ...attempt }, callback)).toMatchObject({ status: "busy" });
    expect(callback).not.toHaveBeenCalled();
    expect(prisma.issueMutationGuard.updateMany).not.toHaveBeenCalled();
  });

  it("keeps an executing stale-release guard fail-closed to its own agent", async () => {
    // A crashed sweep leaves executing=true with no automatic takeover — the
    // same fail-closed posture as a crashed claim guard (operator-visible,
    // never silently stolen).
    vi.mocked(prisma.issueMutationGuard.create).mockRejectedValue({ code: "P2002" } as never);
    vi.mocked(prisma.issueMutationGuard.findUnique).mockResolvedValue(
      row({ operation: "stale-release", agentName: "alpha", executing: true }) as never,
    );
    expect(
      await withIssueMutationGuard({ issueId: "issue-1", operation: "stale-release", agentName: "alpha" }, vi.fn()),
    ).toMatchObject({ status: "busy" });
    expect(prisma.issueMutationGuard.updateMany).not.toHaveBeenCalled();
  });

  it("override refuses an executing guard too young to prove a crash (#1254 review)", async () => {
    // A live request-scoped writer (claim route, reconciler pass) can hold
    // its guard for seconds — stealing a YOUNG executing guard would race it
    // through the §8.7 anchor. The age fence keeps the override fail-closed
    // until no legitimate holder could still be running.
    vi.mocked(prisma.issueMutationGuard.create).mockRejectedValue({ code: "P2002" } as never);
    vi.mocked(prisma.issueMutationGuard.findUnique).mockResolvedValue(
      row({ operation: "reconcile-release", agentName: "alpha", executing: true, updatedAt: new Date() }) as never,
    );
    vi.mocked(prisma.issueMutationGuard.deleteMany as any).mockImplementation(
      async ({ where }: any) => ({ count: where.updatedAt.lte >= new Date() ? 1 : 0 }),
    );
    const callback = vi.fn();
    expect(
      await withIssueMutationGuard({ issueId: "issue-1", operation: "claim", agentName: "beta", override: true }, callback),
    ).toMatchObject({ status: "busy" });
    expect(callback).not.toHaveBeenCalled();
    expect(prisma.issueMutationGuard.deleteMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ updatedAt: { lte: expect.any(Date) } }) }),
    );
  });

  it("override clears an executing guard older than any bounded live hold", async () => {
    vi.mocked(prisma.issueMutationGuard.create)
      .mockRejectedValueOnce({ code: "P2002" } as never)
      .mockResolvedValueOnce({} as never);
    vi.mocked(prisma.issueMutationGuard.findUnique)
      .mockResolvedValueOnce(row({ operation: "reconcile-release", agentName: "alpha", executing: true, updatedAt: new Date(Date.now() - 10 * 60_000) }) as never)
      .mockResolvedValueOnce(row({ ownerToken: "fresh", executing: true }) as never);
    vi.mocked(prisma.issueMutationGuard.deleteMany as any)
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 1 });
    const callback = vi.fn(async () => ({ complete: true, value: "force claimed" }));
    await expect(
      withIssueMutationGuard({ issueId: "issue-1", operation: "claim", agentName: "beta", override: true }, callback),
    ).resolves.toMatchObject({ status: "completed", value: "force claimed" });
    expect(callback).toHaveBeenCalledOnce();
  });

  it("re-admits a silent escalation-transfer guard to the same agent (#1918 review)", async () => {
    // A process that died mid-transfer leaves the anchor `executing`, and the
    // half-applied hand-off is only finishable by a retry of the same report.
    // Silence past the override window is the crash evidence; the takeover is
    // exact on operation AND agent, so the retry — never another writer —
    // re-enters and the durable hand-off row still gates what it may do.
    vi.mocked(prisma.issueMutationGuard.create)
      .mockRejectedValueOnce({ code: "P2002" } as never)
      .mockResolvedValueOnce({} as never);
    vi.mocked(prisma.issueMutationGuard.findUnique)
      .mockResolvedValueOnce(
        row({ operation: "escalation-transfer", agentName: "alpha", executing: true, updatedAt: new Date(Date.now() - 10 * 60_000) }) as never,
      )
      .mockResolvedValueOnce(row({ ownerToken: "fresh", operation: "escalation-transfer", agentName: "alpha", executing: true }) as never);
    vi.mocked(prisma.issueMutationGuard.deleteMany as any)
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 1 });
    const callback = vi.fn(async () => ({ complete: true, value: "transfer finished" }));
    await expect(
      withIssueMutationGuard({ issueId: "issue-1", operation: "escalation-transfer", agentName: "alpha" }, callback),
    ).resolves.toMatchObject({ status: "completed", value: "transfer finished" });
    expect(callback).toHaveBeenCalledOnce();
    expect(prisma.issueMutationGuard.deleteMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ ownerToken: "existing", executing: true, updatedAt: { lte: expect.any(Date) } }),
      }),
    );
  });

  it("keeps a live escalation-transfer holder's guard fail-closed to its retry (#1918 review)", async () => {
    // Silence is the evidence, not the retry itself: a holder stamped inside
    // the override window is provably alive (heartbeat, or a fenced region's
    // commit-time re-stamp), the takeover CAS misses, and the retry waits
    // with `busy` — the slow-holder race stays closed.
    vi.mocked(prisma.issueMutationGuard.create).mockRejectedValue({ code: "P2002" } as never);
    vi.mocked(prisma.issueMutationGuard.findUnique).mockResolvedValue(
      row({ operation: "escalation-transfer", agentName: "alpha", executing: true, updatedAt: new Date() }) as never,
    );
    vi.mocked(prisma.issueMutationGuard.deleteMany as any).mockImplementation(
      async ({ where }: any) => ({ count: where.updatedAt.lte >= new Date() ? 1 : 0 }),
    );
    const callback = vi.fn();
    expect(
      await withIssueMutationGuard({ issueId: "issue-1", operation: "escalation-transfer", agentName: "alpha" }, callback),
    ).toMatchObject({ status: "busy" });
    expect(callback).not.toHaveBeenCalled();
  });

  it.each([
    { operation: "escalation-transfer", agentName: "beta" },
    { operation: "claim", agentName: "alpha" },
    { operation: "escalation-transfer" },
  ])("never lets a mismatched writer ($operation/$agentName) take over a silent escalation-transfer guard", async (attempt) => {
    // The takeover is the crashed writer's OWN retry, nobody else's: a
    // different agent, a different operation, or an anonymous request still
    // gets `busy` and touches nothing.
    vi.mocked(prisma.issueMutationGuard.create).mockRejectedValue({ code: "P2002" } as never);
    vi.mocked(prisma.issueMutationGuard.findUnique).mockResolvedValue(
      row({ operation: "escalation-transfer", agentName: "alpha", executing: true, updatedAt: new Date(Date.now() - 10 * 60_000) }) as never,
    );
    const callback = vi.fn();
    expect(await withIssueMutationGuard({ issueId: "issue-1", ...attempt }, callback)).toMatchObject({ status: "busy" });
    expect(callback).not.toHaveBeenCalled();
    expect(prisma.issueMutationGuard.deleteMany).not.toHaveBeenCalled();
  });

  it("stamps the guard while a live holder runs, and stops on release (#1254 round 4)", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(prisma.issueMutationGuard.create).mockResolvedValue({} as never);
      vi.mocked(prisma.issueMutationGuard.findUnique).mockResolvedValue(row({ executing: true }) as never);
      vi.mocked(prisma.issueMutationGuard.deleteMany as any).mockResolvedValue({ count: 1 });
      let resume!: () => void;
      let started!: () => void;
      const entered = new Promise<void>((resolve) => { started = resolve; });
      const pause = new Promise<void>((resolve) => { resume = resolve; });
      const run = withIssueMutationGuard(request, async () => {
        started();
        await pause;
        return { complete: true, value: "done" };
      });
      await entered;
      await vi.advanceTimersByTimeAsync(GUARD_HEARTBEAT_MS * 2 + 1);
      // The stamp is CAS'd to this owner's executing guard and only ever
      // refreshes `updatedAt`: it keeps the age fence honest (a stamped guard
      // is never old enough for an override) without touching fence state.
      expect(prisma.issueMutationGuard.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { issueId: "issue-1", ownerToken: "existing", executing: true },
          data: { updatedAt: expect.any(Date) },
        }),
      );
      const stampsWhileRunning = vi.mocked(prisma.issueMutationGuard.updateMany).mock.calls.length;
      resume();
      await run;
      // After release the heartbeat is stopped: no further stamps ever land.
      await vi.advanceTimersByTimeAsync(GUARD_HEARTBEAT_MS * 3);
      expect(vi.mocked(prisma.issueMutationGuard.updateMany).mock.calls.length).toBe(stampsWhileRunning);
    } finally {
      vi.useRealTimers();
    }
  });

   it("reopens a thrown callback but keeps the owner barrier", async () => {
     vi.mocked(prisma.issueMutationGuard.create).mockResolvedValue({} as never);
     vi.mocked(prisma.issueMutationGuard.findUnique).mockResolvedValue(row({ executing: true }) as never);
     vi.mocked(prisma.issueMutationGuard.updateMany as any).mockResolvedValue({ count: 1 });
     const error = new Error("failure");
     await expect(withIssueMutationGuard(request, async () => { throw error; })).rejects.toBe(error);
     expect(prisma.issueMutationGuard.updateMany).toHaveBeenCalledWith({ where: { issueId: "issue-1", ownerToken: "existing", executing: true }, data: { executing: false } });
     expect(prisma.issueMutationGuard.deleteMany).not.toHaveBeenCalled();
   });

   it("stillHoldsGuard reports true while this holder still owns the anchor (#1254)", async () => {
     vi.mocked(prisma.issueMutationGuard.create).mockResolvedValue({} as never);
     vi.mocked(prisma.issueMutationGuard.deleteMany as any).mockResolvedValue({ count: 1 });
     // Acquisition read, then the callback's re-check read: both still ours.
     vi.mocked(prisma.issueMutationGuard.findUnique)
       .mockResolvedValueOnce(row({ ownerToken: "existing", executing: true }) as never)
       .mockResolvedValueOnce(row({ ownerToken: "existing", executing: true }) as never);
     const result = await withIssueMutationGuard(request, async (_tx, context) => ({
       complete: true,
       value: await context.stillHoldsGuard(),
     }));
     expect(result).toMatchObject({ status: "completed", value: true });
   });

   it("stillHoldsGuard reports false once an override re-owns the anchor (#1254)", async () => {
     vi.mocked(prisma.issueMutationGuard.create).mockResolvedValue({} as never);
     vi.mocked(prisma.issueMutationGuard.deleteMany as any).mockResolvedValue({ count: 1 });
     // Acquisition read is ours; the callback's re-check read returns a guard
     // a different ownerToken now holds — a maintainer force-claim took it.
     vi.mocked(prisma.issueMutationGuard.findUnique)
       .mockResolvedValueOnce(row({ ownerToken: "existing", executing: true }) as never)
       .mockResolvedValueOnce(row({ ownerToken: "override-owner", executing: true }) as never);
     const result = await withIssueMutationGuard(request, async (_tx, context) => ({
       complete: true,
       value: await context.stillHoldsGuard(),
     }));
     expect(result).toMatchObject({ status: "completed", value: false });
   });

   it("stillHoldsGuard reports false when the anchor row has been deleted (#1254)", async () => {
     vi.mocked(prisma.issueMutationGuard.create).mockResolvedValue({} as never);
     vi.mocked(prisma.issueMutationGuard.deleteMany as any).mockResolvedValue({ count: 1 });
     // Acquisition read is ours; the re-check read finds no row (deleted, and
     // the override's own create has not committed yet).
     vi.mocked(prisma.issueMutationGuard.findUnique)
       .mockResolvedValueOnce(row({ ownerToken: "existing", executing: true }) as never)
       .mockResolvedValueOnce(null as never);
     const result = await withIssueMutationGuard(request, async (_tx, context) => ({
       complete: true,
       value: await context.stillHoldsGuard(),
     }));
     expect(result).toMatchObject({ status: "completed", value: false });
   });
});

// ─── The fenced remote write (#1254 review) ──────────────────────────────────
//
// The read-only tripwire could still let a stale callback land its remote
// ownership write AFTER a maintainer force-claim stole the guard: the check
// was not atomic with the mutation. The fenced write closes that hole — the
// guard row's lock is held ACROSS the forge call, so the check and the write
// are one step and a steal can never commit between them.

describe("issue mutation guard — fenced remote write (#1254 review)", () => {
  let prisma: Awaited<typeof import("@/lib/prisma")>["prisma"];
  const events: string[] = [];
  let guardRows: { count: number };
  const guardUpdateMany = vi.fn(async () => {
    events.push("guard:update");
    return { count: guardRows.count };
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    events.length = 0;
    guardRows = { count: 1 };
    prisma = (await import("@/lib/prisma")).prisma;
    vi.mocked(prisma.issueMutationGuard.create).mockResolvedValue({} as never);
    vi.mocked(prisma.issueMutationGuard.findUnique).mockResolvedValue(row({ executing: true }) as never);
    vi.mocked(prisma.issueMutationGuard.deleteMany as any).mockResolvedValue({ count: 1 });
    // The fake transaction records that the callback ran INSIDE it, so the
    // test can prove the forge call happens under the row lock.
    vi.mocked(prisma.$transaction as any).mockImplementation(async (fn: any) => {
      events.push("tx:begin");
      const tx = { issueMutationGuard: { updateMany: guardUpdateMany } };
      try {
        const result = await fn(tx);
        events.push("tx:end");
        return result;
      } catch (error) {
        events.push("tx:end");
        throw error;
      }
    });
  });

  it("does NOT call the forge function when the guard was deleted or re-owned before the write", async () => {
    // The override won: the guard row is gone (or a different ownerToken holds
    // it), so the fenced `UPDATE` matches no row and the forge function must
    // never run — no remote write can land after the steal.
    guardRows.count = 0;
    const forge = vi.fn(async () => "written");

    const result = await withIssueMutationGuard(request, async (_tx, context) => ({
      complete: true,
      value: await context.runFencedRemoteWrite(forge),
    }));

    expect(result).toMatchObject({ status: "completed", value: { status: "guard-lost" } });
    expect(forge).not.toHaveBeenCalled();
  });

  it("calls the forge function and returns its value while the guard is held", async () => {
    const forge = vi.fn(async () => "written");

    const result = await withIssueMutationGuard(request, async (_tx, context) => ({
      complete: true,
      value: await context.runFencedRemoteWrite(forge),
    }));

    expect(result).toMatchObject({ status: "completed", value: { status: "written", value: "written" } });
    expect(forge).toHaveBeenCalledOnce();
  });

  it("issues the forge call inside the $transaction callback", async () => {
    const forge = vi.fn(async () => {
      events.push("forge");
      return "written";
    });

    await withIssueMutationGuard(request, async (_tx, context) => ({
      complete: true,
      value: await context.runFencedRemoteWrite(forge),
    }));

    // What this proves: the forge call is issued from INSIDE the
    // `$transaction` callback, so it runs while the transaction — and with it
    // the guard row's lock — is open. It does NOT by itself prove the lock
    // is held: that is the database's guarantee for an `UPDATE` inside a
    // transaction, exercised against a real PostgreSQL in
    // `issue-mutation-guard.integration.test.ts`.
    //
    // The SECOND `"guard:update"` is the COMMIT-TIME RE-STAMP: it lands
    // AFTER the forge call and BEFORE the commit, inside the same
    // transaction. The fence's OPENING stamp is as old as the region, and
    // the heartbeat's own stamp waits behind this transaction's row lock, so
    // a region that outran the operator override's silence window would
    // otherwise commit a guard row that looks SILENT — and a waiting
    // maintainer force-claim could steal the anchor right after the region's
    // writes landed. The re-stamp makes the COMMITTED row fresh however long
    // the region ran, so the waiting override re-evaluates its silence
    // predicate against that fresh row and reports `busy` instead of taking
    // the anchor.
    expect(events).toEqual(["tx:begin", "guard:update", "forge", "guard:update", "tx:end"]);
  });

  it("re-stamps the guard and bounds the transaction by the forge call budget", async () => {
    await withIssueMutationGuard(request, async (_tx, context) => ({
      complete: true,
      value: await context.runFencedRemoteWrite(async () => "written"),
    }));

    // The fenced `UPDATE` is CAS-scoped to THIS holder and refreshes the
    // liveness stamp, so the override's silence predicate cannot match a
    // guard that is inside a fenced write.
    expect(guardUpdateMany).toHaveBeenCalledWith({
      where: { issueId: "issue-1", ownerToken: "existing", executing: true },
      data: { executing: true, updatedAt: expect.any(Date) },
    });
    expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), {
      timeout: fencedWriteTimeoutMs(),
      maxWait: 5_000,
    });
  });

  it("re-stamps the guard row at commit, CAS-scoped to THIS holder", async () => {
    await withIssueMutationGuard(request, async (_tx, context) => ({
      complete: true,
      value: await context.runFencedRemoteWrite(async () => "written"),
    }));

    // Two stamps on the guard row: the fence's OPENING stamp (which takes
    // the row lock) and the COMMIT-TIME RE-STAMP.
    expect(guardUpdateMany).toHaveBeenCalledTimes(2);

    // The re-stamp is CAS-scoped to THIS holder — the same issueId +
    // ownerToken + `executing` predicate the fence itself uses, so it can
    // never refresh a guard a different holder now owns — and it refreshes
    // ONLY `updatedAt`: the fence state (`executing`) is untouched, and the
    // fresh stamp is what makes the committed row look LIVE to a waiting
    // override.
    expect(guardUpdateMany).toHaveBeenNthCalledWith(2, {
      where: { issueId: "issue-1", ownerToken: "existing", executing: true },
      data: { updatedAt: expect.any(Date) },
    });
  });

  it("a region that outran the silence window still commits a FRESH guard row (the commit-time re-stamp)", async () => {
    // The fence's OPENING stamp is as old as the region, and the heartbeat's
    // own stamp waits behind the region's row lock — so a region that runs
    // LONGER than the override's silence window (`GUARD_OVERRIDE_MIN_AGE_MS`,
    // 5 min) would, without the commit-time re-stamp, commit a guard row that
    // looks SILENT: a maintainer force-claim waiting on that row's lock could
    // then take the anchor right after the region's writes landed.
    //
    // This test models the DATABASE semantics the fix rests on: a stateful
    // guard row whose `updatedAt` carries the CURRENT stamp (what the real row
    // would carry once the region's transaction commits), a region that runs
    // for ten minutes, and the override's silence predicate evaluated against
    // the COMMITTED row.
    vi.useFakeTimers();
    const defaultGuardUpdateMany = async () => {
      events.push("guard:update");
      return { count: guardRows.count };
    };
    try {
      // The stateful guard row: every stamp the region applies lands on it.
      let row = { issueId: "issue-1", ownerToken: "existing", executing: true, updatedAt: new Date(0) };
      const stamps: Date[] = [];
      const statefulUpdateMany = vi.fn(async (args: any) => {
        events.push("guard:update");
        const where = args?.where ?? {};
        const matches =
          where.issueId === row.issueId &&
          where.ownerToken === row.ownerToken &&
          where.executing === row.executing;
        if (!matches) return { count: 0 };
        const stamp = args?.data?.updatedAt as Date | undefined;
        if (stamp) {
          row.updatedAt = stamp;
          stamps.push(stamp);
        }
        return { count: 1 };
      });
      guardUpdateMany.mockImplementation(statefulUpdateMany as any);

      const forge = vi.fn(async () => {
        // The region runs for TEN MINUTES: its opening stamp is now older
        // than `GUARD_OVERRIDE_MIN_AGE_MS` (5 min) — exactly the situation the
        // commit-time re-stamp exists for.
        vi.setSystemTime(new Date(Date.now() + 10 * 60_000));
        return "written";
      });

      const result = await withIssueMutationGuard(request, async (_tx, context) => ({
        complete: true,
        value: await context.runFencedRemoteWrite(forge),
      }));

      expect(result).toMatchObject({ status: "completed", value: { status: "written", value: "written" } });
      expect(forge).toHaveBeenCalledOnce();

      // (a) EXACTLY TWO stamps reached the row: the fence's opening stamp
      // (which takes the row lock) and the commit-time re-stamp.
      expect(stamps).toHaveLength(2);
      const [openingStamp, commitStamp] = stamps;

      // (b) The COMMITTED row carries the POST-region stamp, not the region's
      // opening stamp (which is now ten minutes old).
      expect(row.updatedAt).toBe(commitStamp);
      expect(row.updatedAt.getTime()).toBeGreaterThan(openingStamp.getTime());

      // (c) So the override's silence predicate against the COMMITTED row is
      // FALSE: the committed row is NOT stealable — a maintainer force-claim
      // that waits on the row lock finds a LIVE holder and reports `busy`
      // instead of taking the anchor.
      const cutoff = new Date(Date.now() - GUARD_OVERRIDE_MIN_AGE_MS);
      expect(row.updatedAt > cutoff).toBe(true);
    } finally {
      // Restore the shared fake's default behaviour for the following tests:
      // `vi.clearAllMocks()` clears CALLS, not IMPLEMENTATIONS.
      guardUpdateMany.mockImplementation(defaultGuardUpdateMany);
      vi.useRealTimers();
    }
  });

  it("re-stamps the guard even when the region's budget exceeds the override's silence window", async () => {
    // The region may run LONGER than the override's silence window
    // (`GUARD_OVERRIDE_MIN_AGE_MS`, 5 min) — that is exactly the shape the
    // raised budgets (the unclaim route's `fencedWriteTimeoutMs() * 5`) take.
    // The budget no longer has to fit inside the silence window: the
    // commit-time re-stamp carries the invariant instead, so the committed
    // row is FRESH however long the region ran.
    await withIssueMutationGuard(request, async (_tx, context) => ({
      complete: true,
      value: await context.runFencedRemoteWrite(async () => "written", { timeoutMs: 975_000 }),
    }));

    // The region's own budget is what the transaction gets.
    expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), {
      timeout: 975_000,
      maxWait: 5_000,
    });

    // ...and the re-stamp still happened, so the committed guard row looks
    // fresh to a maintainer force-claim waiting on the row lock.
    expect(guardUpdateMany).toHaveBeenCalledTimes(2);
    expect(guardUpdateMany).toHaveBeenNthCalledWith(2, {
      where: { issueId: "issue-1", ownerToken: "existing", executing: true },
      data: { updatedAt: expect.any(Date) },
    });
  });

  it("keeps the region committed when the commit-time re-stamp fails", async () => {
    // The re-stamp is BEST-EFFORT: the region's remote write has already
    // landed by the time it runs, so a stamp error must not turn a landed
    // write into a failed region on its own (rolling the region back would
    // drop the release's local mirror while the GitHub write stands, i.e.
    // exactly the divergence the fence exists to prevent). A stamp error
    // that does not poison the transaction is swallowed; one that does
    // poisons fails the region as a whole, like any other database failure
    // inside it. A failed stamp leaves the guard carrying the region's
    // opening stamp (the pre-fix behaviour).
    guardUpdateMany
      .mockImplementationOnce(async () => {
        events.push("guard:update");
        return { count: guardRows.count };
      })
      .mockImplementationOnce(async () => {
        events.push("guard:update");
        throw new Error("stamp failed");
      });

    const result = await withIssueMutationGuard(request, async (_tx, context) => ({
      complete: true,
      value: await context.runFencedRemoteWrite(async () => "written"),
    }));

    // The region's remote write landed, so the region commits as written.
    expect(result).toEqual({ status: "completed", value: { status: "written", value: "written" } });

    // Restore the shared fake's default behaviour for the following tests.
    guardUpdateMany.mockImplementation(async () => {
      events.push("guard:update");
      return { count: guardRows.count };
    });
  });

  it("skips the heartbeat's stamp while a fenced region holds the row lock, and stamps again after it (#1367 review)", async () => {
    vi.useFakeTimers();
    try {
      // The heartbeat stamps through the MODULE's client (the region's own
      // stamps go through the transaction client), so this counts the
      // heartbeat's ticks alone.
      const moduleUpdateMany = vi.mocked(prisma.issueMutationGuard.updateMany);
      moduleUpdateMany.mockClear();

      const forge = vi.fn(async () => {
        // The region spans a heartbeat tick. The tick must NOT stamp the row:
        // the region holds the row's lock, so the stamp would block behind it
        // and hold a pooled connection for the region's whole duration.
        await vi.advanceTimersByTimeAsync(GUARD_HEARTBEAT_MS + 1);
        expect(moduleUpdateMany).not.toHaveBeenCalled();
        return "written";
      });

      await withIssueMutationGuard(request, async (_tx, context) => {
        const outcome = await context.runFencedRemoteWrite(forge);
        expect(outcome).toMatchObject({ status: "written" });
        // The region's lock is released: the heartbeat may stamp the row
        // again — the row's liveness is the holder's to prove again.
        await vi.advanceTimersByTimeAsync(GUARD_HEARTBEAT_MS + 1);
        expect(moduleUpdateMany).toHaveBeenCalled();
        return { complete: true, value: outcome };
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("budgets the fenced transaction above the worst case of the mutating call it wraps", async () => {
    await withIssueMutationGuard(request, async (_tx, context) => ({
      complete: true,
      value: await context.runFencedRemoteWrite(async () => "written"),
    }));

    // ADEQUACY, not equality: the region's transaction budget must DOMINATE
    // the worst case of the ONE mutating forge call it holds. A budget below
    // that would let the transaction abort with the remote effect still in
    // flight — releasing the guard row's lock while the write lands, which
    // is exactly the hole the fence closes.
    //
    // The worst case is derived here from the primitives, independently of
    // the production formula: the attempt chain (3 attempts × the per-attempt
    // timeout), the capped retry backoff between attempts, and one cold App
    // installation-token fetch.
    const attempts = 3;
    const worstCaseOneCallMs =
      attempts * githubFetchTimeoutMs() +
      (attempts - 1) * GITHUB_RETRY_MAX_DELAY_MS +
      githubFetchTimeoutMs();

    expect(worstCaseOneCallMs).toBe(githubCallBudgetMs());
    expect(fencedWriteTimeoutMs()).toBeGreaterThanOrEqual(worstCaseOneCallMs);

    // The region hands that budget to `$transaction` — a mid-flight abort is
    // the failure mode this budget exists to prevent.
    const [, options] = vi.mocked(prisma.$transaction as any).mock.calls[0] as [any, any];
    expect(options.timeout).toBeGreaterThanOrEqual(worstCaseOneCallMs);
    expect(options.timeout).toBe(fencedWriteTimeoutMs());
    // Pool waiters fail fast instead of queueing behind the held connection.
    expect(options.maxWait).toBe(5_000);
  });
});

describe("fencedWriteTimeoutForCalls (#1367 review)", () => {
  it("scales the per-call budget by the derived call count", () => {
    expect(fencedWriteTimeoutForCalls(1)).toBe(fencedWriteTimeoutMs());
    expect(fencedWriteTimeoutForCalls(3)).toBe(
      githubCallBudgetMs() * 3 + (fencedWriteTimeoutMs() - githubCallBudgetMs()),
    );
    expect(fencedWriteTimeoutForCalls(9)).toBeGreaterThan(fencedWriteTimeoutForCalls(3));
  });

  it("never answers below the single-call budget", () => {
    expect(fencedWriteTimeoutForCalls(0)).toBe(fencedWriteTimeoutForCalls(1));
    expect(fencedWriteTimeoutForCalls(0.5)).toBe(fencedWriteTimeoutForCalls(1));
    expect(fencedWriteTimeoutForCalls(-2)).toBe(fencedWriteTimeoutForCalls(1));
  });

  it("dominates the call sequence it was derived for", () => {
    // The review's counterexample: six duplicated status labels chain six
    // removals + the add on top of the agent removal; the budget derived for
    // that count must exceed the call chain itself (the helper charges the
    // per-call bound, cold-token term included, plus slack).
    const calls = 9;
    expect(fencedWriteTimeoutForCalls(calls)).toBeGreaterThan(githubCallBudgetMs() * calls);
  });
});
