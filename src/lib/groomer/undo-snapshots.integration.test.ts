/**
 * Undo-snapshot landing guarantees (#1736, #1770 review) against a real
 * PostgreSQL. The mocked suites check the call shapes; only a real database
 * proves the FOR UPDATE pre-state read with its landing stamp, the
 * (applicationKey, stepName) coalesce with its continuity AND receipt rules,
 * tombstone durability (a discontinuous landing invalidates the stale row,
 * and no later landing re-creates the key+dimension), and the snapshot-store
 * failure isolation: the Issue update and its landing stamp commit even when
 * the undo rows cannot be written, and a retained stale row stays provably
 * non-consumable because the stamp retired it.
 *
 * Opt-in via RUN_DB_INTEGRATION=1 (the database-integration CI job), like
 * apply.integration.test.ts.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/prisma";
import { updateIssueWithUndoSnapshots } from "./run";
import { resolveLatestLandingRunId, undoSnapshotIsConsumable } from "./mutation-applier";

const enabled = process.env.RUN_DB_INTEGRATION === "1" && Boolean(process.env.DATABASE_URL);
const suite = enabled ? describe : describe.skip;

const REPO = "it-groomer/undo";
// Fixed base for fixture attempt timestamps; landing stamps use wall clock.
const T0 = new Date("2026-01-01T00:00:00.000Z").getTime();

suite("undo snapshots against a real PostgreSQL", () => {
  let repositoryId: string;
  let automationRepoId: string;

  async function issue(number: number, extra: Record<string, unknown> = {}) {
    return prisma.issue.create({
      data: {
        number,
        repositoryId,
        title: `Undo fixture ${number}`,
        state: "open",
        url: `https://github.com/${REPO}/issues/${number}`,
        labels: [],
        assignees: [],
        createdAt: new Date(),
        updatedAt: new Date(),
        ...extra,
      },
    });
  }

  /** The run row the groomer created at start; the landing stamp is written
   * by updateIssueWithUndoSnapshots' transaction, not by the fixture. */
  async function makeRun(row: { id: string; number: number }, runId: string, at: number) {
    return prisma.groomingRun.create({
      data: {
        id: runId,
        issueId: row.id,
        repoId: automationRepoId,
        repoFullName: REPO,
        issueNumber: row.number,
        issueUrl: `https://github.com/${REPO}/issues/${row.number}`,
        status: "running",
        dryRun: false,
        createdAt: new Date(at),
      },
    });
  }

  /** A completed run that landed nothing (the replay shape) and therefore
   * must never count as a landing receipt. */
  async function makeReplayedRun(row: { id: string; number: number }, runId: string, applicationKey: string) {
    return prisma.groomingRun.create({
      data: {
        id: runId,
        issueId: row.id,
        repoId: automationRepoId,
        repoFullName: REPO,
        issueNumber: row.number,
        issueUrl: `https://github.com/${REPO}/issues/${row.number}`,
        status: "completed",
        dryRun: false,
        stage: "applied",
        applyOutcome: "replayed",
        applicationKey,
        completedAt: new Date(),
        createdAt: new Date(Date.now() + 60_000),
      },
    });
  }

  /**
   * A client whose interactive transactions run for real but whose
   * GroomingUndoSnapshot access always fails — the injected partial
   * snapshot-store outage from the #1770 review.
   */
  function failingSnapshotClient() {
    return new Proxy(prisma, {
      get(target, prop) {
        if (prop === "$transaction") {
          return async (callback: (tx: unknown) => Promise<unknown>, options?: unknown) =>
            (target as any).$transaction(async (tx: any) =>
              callback(
                new Proxy(tx, {
                  get(inner, innerProp) {
                    if (innerProp === "groomingUndoSnapshot") {
                      throw new Error("injected snapshot store failure");
                    }
                    const value = (inner as any)[innerProp];
                    return typeof value === "function" ? value.bind(inner) : value;
                  },
                }),
              ),
            options);
        }
        const value = (target as any)[prop];
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as typeof prisma;
  }

  /** The key's current landing receipt, as a consumer computes it. */
  async function landingReceiptId(applicationKey: string, excludeRunId?: string) {
    const landed = await prisma.groomingRun.findMany({
      where: {
        applicationKey,
        undoLandedAt: { not: null },
        ...(excludeRunId ? { id: { not: excludeRunId } } : {}),
      },
      orderBy: [{ undoLandedAt: "desc" }, { id: "asc" }],
      select: { id: true, undoLandedAt: true },
      take: 2,
    });
    return resolveLatestLandingRunId(landed);
  }

  const base = (row: { id: string; number: number }, applicationKey: string) => ({
    issueId: row.id,
    applicationKey,
    groomingRunId: "run-1",
    repoFullName: REPO,
    issueNumber: row.number,
    provenance: "hosted-groomer",
  });

  beforeEach(async () => {
    await prisma.groomingUndoSnapshot.deleteMany({ where: { repoFullName: REPO } });
    await prisma.groomingRun.deleteMany({ where: { repoFullName: REPO } });
    await prisma.issue.deleteMany({ where: { repository: { fullName: REPO } } });
    await prisma.automationRepo.deleteMany({ where: { fullName: REPO } });
    await prisma.repository.deleteMany({ where: { fullName: REPO } });
    const repository = await prisma.repository.create({
      data: { fullName: REPO, name: "undo", owner: "it-groomer", enabled: true },
    });
    repositoryId = repository.id;
    const automationRepo = await prisma.automationRepo.create({
      data: { fullName: REPO, name: "undo", owner: "it-groomer" },
    });
    automationRepoId = automationRepo.id;
  });

  afterAll(async () => {
    await prisma.groomingUndoSnapshot.deleteMany({ where: { repoFullName: REPO } });
    await prisma.groomingRun.deleteMany({ where: { repoFullName: REPO } });
    await prisma.issue.deleteMany({ where: { repository: { fullName: REPO } } });
    await prisma.automationRepo.deleteMany({ where: { fullName: REPO } });
    await prisma.repository.deleteMany({ where: { fullName: REPO } });
    await prisma.$disconnect();
  });

  it("creates a per-column row from the actual pre-state, and coalesces a continuous same-key resume", async () => {
    const row = await issue(1, { currentLane: "backlog", blockedReason: "waiting on the rollout" });
    await makeRun(row, "run-1", T0);
    await updateIssueWithUndoSnapshots(prisma, {
      ...base(row, "key-continuous"),
      outcome: "partial",
      data: { currentLane: "local", blockedReason: null },
    });

    const lane = await prisma.groomingUndoSnapshot.findUnique({
      where: { applicationKey_stepName: { applicationKey: "key-continuous", stepName: "lane" } },
    });
    expect(lane).toMatchObject({ laneBefore: "backlog", laneAfter: "local", outcome: "partial", groomingRunId: "run-1" });
    const reason = await prisma.groomingUndoSnapshot.findUnique({
      where: { applicationKey_stepName: { applicationKey: "key-continuous", stepName: "reason:blockedReason" } },
    });
    expect(reason).toMatchObject({ reasonBefore: "waiting on the rollout", reasonAfter: null, outcome: "partial" });
    expect(await landingReceiptId("key-continuous")).toBe("run-1");

    // A completed replay landed nothing: it must not hijack the receipt and
    // block the legitimate coalesce below.
    await makeReplayedRun(row, "run-replay", "key-continuous");

    // Continuous resume of the same key: the lane now holds what the first
    // landing wrote, so a second move coalesces into one row — the original
    // `before` survives, `after`/`outcome` follow the completing landing, and
    // the row is re-stamped to the resuming run so it stays receipt-current.
    await makeRun(row, "run-2", T0 + 60_000);
    await updateIssueWithUndoSnapshots(prisma, {
      ...base(row, "key-continuous"),
      groomingRunId: "run-2",
      outcome: "applied",
      data: { currentLane: "hotpath" },
    });
    const coalesced = await prisma.groomingUndoSnapshot.findMany({
      where: { applicationKey: "key-continuous", stepName: "lane" },
    });
    expect(coalesced).toHaveLength(1);
    expect(coalesced[0]).toMatchObject({
      laneBefore: "backlog",
      laneAfter: "hotpath",
      outcome: "applied",
      groomingRunId: "run-2",
      invalidated: false,
    });
  });

  it("tombstones the stored row when an intervening local write breaks continuity, and lands the update", async () => {
    const row = await issue(2, { currentLane: "backlog" });
    await makeRun(row, "run-1", T0);
    await updateIssueWithUndoSnapshots(prisma, {
      ...base(row, "key-break"),
      outcome: "applied",
      data: { currentLane: "local" },
    });

    // A maintainer moves the lane outside the groomer; the same-key retry
    // then replaces the maintainer's value, not the stored after side.
    await prisma.issue.update({ where: { id: row.id }, data: { currentLane: "escalated" } });
    await makeRun(row, "run-2", T0 + 60_000);
    await updateIssueWithUndoSnapshots(prisma, {
      ...base(row, "key-break"),
      groomingRunId: "run-2",
      outcome: "applied",
      data: { currentLane: "local" },
    });

    const stored = await prisma.groomingUndoSnapshot.findMany({ where: { applicationKey: "key-break" } });
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ invalidated: true, laneBefore: "backlog", laneAfter: "local" });
    const after = await prisma.issue.findUnique({ where: { id: row.id }, select: { currentLane: true } });
    expect(after?.currentLane).toBe("local");

    // A later same-key landing never re-creates the dimension over a
    // tombstone: absence had to stay distinguishable from invalidation.
    await makeRun(row, "run-3", T0 + 120_000);
    await updateIssueWithUndoSnapshots(prisma, {
      ...base(row, "key-break"),
      groomingRunId: "run-3",
      outcome: "applied",
      data: { currentLane: "hotpath" },
    });
    const stillTombstoned = await prisma.groomingUndoSnapshot.findMany({
      where: { applicationKey: "key-break", stepName: "lane" },
    });
    expect(stillTombstoned).toHaveLength(1);
    expect(stillTombstoned[0]).toMatchObject({ invalidated: true, laneAfter: "local", groomingRunId: "run-1" });
  });

  it("commits the Issue update even when snapshot recording fails", async () => {
    const row = await issue(3, { currentLane: "backlog" });
    await makeRun(row, "run-1", T0);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    await expect(
      updateIssueWithUndoSnapshots(failingSnapshotClient(), {
        ...base(row, "key-failure"),
        outcome: "applied",
        data: { currentLane: "local", blockedReason: "moved" },
      }),
    ).resolves.toBeUndefined();

    // The ordinary write landed and stamped its receipt; the optional undo
    // record is simply absent.
    const after = await prisma.issue.findUnique({
      where: { id: row.id },
      select: { currentLane: true, blockedReason: true },
    });
    expect(after).toMatchObject({ currentLane: "local", blockedReason: "moved" });
    expect(await prisma.groomingUndoSnapshot.findMany({ where: { applicationKey: "key-failure" } })).toEqual([]);
    expect((await prisma.groomingRun.findUnique({ where: { id: "run-1" }, select: { undoLandedAt: true } }))?.undoLandedAt).not.toBeNull();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("undo snapshots unavailable"));
    warnSpy.mockRestore();
  });

  it("keeps a stale retained row non-consumable when the invalidation write itself fails (#1770 counterexample)", async () => {
    // First partial landing A->B records the row and stamps run-1.
    const row = await issue(4, { currentLane: "backlog" });
    await makeRun(row, "run-1", T0);
    await updateIssueWithUndoSnapshots(prisma, {
      ...base(row, "key-stale"),
      outcome: "partial",
      data: { currentLane: "local" },
    });

    // Operator sets C; the same-key retry commits C->B through a snapshot
    // store whose every undo write fails — so the original A/B row survives
    // un-invalidated, and the live value B again equals its after side.
    await prisma.issue.update({ where: { id: row.id }, data: { currentLane: "escalated" } });
    await makeRun(row, "run-2", T0 + 60_000);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    await updateIssueWithUndoSnapshots(failingSnapshotClient(), {
      ...base(row, "key-stale"),
      groomingRunId: "run-2",
      outcome: "applied",
      data: { currentLane: "local" },
    });
    warnSpy.mockRestore();

    const live = await prisma.issue.findUnique({ where: { id: row.id }, select: { currentLane: true } });
    expect(live?.currentLane).toBe("local");
    const retained = await prisma.groomingUndoSnapshot.findUnique({
      where: { applicationKey_stepName: { applicationKey: "key-stale", stepName: "lane" } },
    });
    expect(retained).toMatchObject({ invalidated: false, groomingRunId: "run-1", laneBefore: "backlog", laneAfter: "local" });

    // run-2's landing stamp committed atomically with its Issue update —
    // ordinary-path state written despite the failed undo store (and it would
    // commit even if the run then died before completing). The retained row
    // names run-1, so the consumability contract already rejects it: an
    // inverse can never skip C.
    expect((await prisma.groomingRun.findUnique({ where: { id: "run-2" }, select: { undoLandedAt: true } }))?.undoLandedAt).not.toBeNull();
    const receipt = await landingReceiptId("key-stale");
    expect(receipt).toBe("run-2");
    expect(undoSnapshotIsConsumable({ invalidated: false, groomingRunId: "run-1" }, receipt)).toBe(false);

    // Third landing, healthy store: continuity would now PASS (the live value
    // equals the stored after side), but the row is not the key's latest
    // landing, so it is durably tombstoned instead of absorbing this write.
    await makeRun(row, "run-3", T0 + 120_000);
    await updateIssueWithUndoSnapshots(prisma, {
      ...base(row, "key-stale"),
      groomingRunId: "run-3",
      outcome: "applied",
      data: { currentLane: "hotpath" },
    });
    const tombstoned = await prisma.groomingUndoSnapshot.findMany({
      where: { applicationKey: "key-stale", stepName: "lane" },
    });
    expect(tombstoned).toHaveLength(1);
    expect(tombstoned[0]).toMatchObject({ invalidated: true, groomingRunId: "run-1", laneAfter: "local" });
    const final = await prisma.issue.findUnique({ where: { id: row.id }, select: { currentLane: true } });
    expect(final?.currentLane).toBe("hotpath");
  });

  it("keeps rapid same-key landings strictly ordered so the receipt never ties (#1770 review)", async () => {
    const row = await issue(5, { currentLane: "backlog" });
    await makeRun(row, "run-1", T0);
    await makeRun(row, "run-2", T0);
    await updateIssueWithUndoSnapshots(prisma, {
      ...base(row, "key-rapid"),
      outcome: "partial",
      data: { currentLane: "local" },
    });
    // Back-to-back landings: even inside one wall-clock millisecond the
    // monotonic stamp puts the second strictly after the first, so the
    // receipt ordering never faces a tie.
    await updateIssueWithUndoSnapshots(prisma, {
      ...base(row, "key-rapid"),
      groomingRunId: "run-2",
      outcome: "applied",
      data: { currentLane: "hotpath" },
    });
    const stamps = await prisma.groomingRun.findMany({
      where: { applicationKey: "key-rapid" },
      select: { id: true, undoLandedAt: true },
      orderBy: { undoLandedAt: "asc" },
    });
    expect(stamps.map((s) => s.id)).toEqual(["run-1", "run-2"]);
    expect(stamps[1].undoLandedAt!.getTime()).toBeGreaterThan(stamps[0].undoLandedAt!.getTime());
    expect(await landingReceiptId("key-rapid")).toBe("run-2");
  });

  it("fails closed when two landed runs share a stamp (#1770 review)", async () => {
    const row = await issue(6, { currentLane: "backlog" });
    await makeRun(row, "run-1", T0);
    await makeRun(row, "run-2", T0);
    await prisma.groomingRun.updateMany({
      where: { id: { in: ["run-1", "run-2"] } },
      data: { applicationKey: "key-tie", undoLandedAt: new Date(T0 + 5_000) },
    });
    // A current run landing now excludes only itself; the two prior receipts
    // are tied, so the landing order is unrecoverable and the receipt is null.
    expect(await landingReceiptId("key-tie", "run-3")).toBeNull();
  });
});
