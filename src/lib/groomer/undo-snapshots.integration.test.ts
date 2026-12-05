/**
 * Undo-snapshot landing guarantees (#1736, #1770 review) against a real
 * PostgreSQL. The mocked suites check the call shapes; only a real database
 * proves the FOR UPDATE pre-state read, the (applicationKey, stepName) coalesce
 * with its continuity rule, and the snapshot-failure isolation (the Issue
 * update commits even when the undo rows cannot be written).
 *
 * Opt-in via RUN_DB_INTEGRATION=1 (the database-integration CI job), like
 * apply.integration.test.ts.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma } from "@/lib/prisma";
import { updateIssueWithUndoSnapshots } from "./run";

const enabled = process.env.RUN_DB_INTEGRATION === "1" && Boolean(process.env.DATABASE_URL);
const suite = enabled ? describe : describe.skip;

const REPO = "it-groomer/undo";

suite("undo snapshots against a real PostgreSQL", () => {
  let repositoryId: string;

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
    await prisma.issue.deleteMany({ where: { repository: { fullName: REPO } } });
    await prisma.repository.deleteMany({ where: { fullName: REPO } });
    const repository = await prisma.repository.create({
      data: { fullName: REPO, name: "undo", owner: "it-groomer", enabled: true },
    });
    repositoryId = repository.id;
  });

  afterAll(async () => {
    await prisma.groomingUndoSnapshot.deleteMany({ where: { repoFullName: REPO } });
    await prisma.issue.deleteMany({ where: { repository: { fullName: REPO } } });
    await prisma.repository.deleteMany({ where: { fullName: REPO } });
    await prisma.$disconnect();
  });

  it("creates a per-column row from the actual pre-state, and coalesces a continuous same-key resume", async () => {
    const row = await issue(1, { currentLane: "backlog", blockedReason: "waiting on the rollout" });
    await updateIssueWithUndoSnapshots(prisma, {
      ...base(row, "key-continuous"),
      outcome: "partial",
      data: { currentLane: "local", blockedReason: null },
    });

    const lane = await prisma.groomingUndoSnapshot.findUnique({
      where: { applicationKey_stepName: { applicationKey: "key-continuous", stepName: "lane" } },
    });
    expect(lane).toMatchObject({ laneBefore: "backlog", laneAfter: "local", outcome: "partial" });
    const reason = await prisma.groomingUndoSnapshot.findUnique({
      where: { applicationKey_stepName: { applicationKey: "key-continuous", stepName: "reason:blockedReason" } },
    });
    expect(reason).toMatchObject({ reasonBefore: "waiting on the rollout", reasonAfter: null, outcome: "partial" });

    // Continuous resume of the same key: the lane now holds what the first
    // landing wrote, so a second move coalesces into one row — the original
    // `before` survives, `after`/`outcome` follow the completing landing.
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
    });
  });

  it("invalidates the stored row when an intervening local write breaks continuity, and lands the update", async () => {
    const row = await issue(2, { currentLane: "backlog" });
    await updateIssueWithUndoSnapshots(prisma, {
      ...base(row, "key-break"),
      outcome: "applied",
      data: { currentLane: "local" },
    });

    // A maintainer moves the lane outside the groomer; the same-key retry
    // then replaces the maintainer's value, not the stored after side.
    await prisma.issue.update({ where: { id: row.id }, data: { currentLane: "escalated" } });
    await updateIssueWithUndoSnapshots(prisma, {
      ...base(row, "key-break"),
      groomingRunId: "run-2",
      outcome: "applied",
      data: { currentLane: "local" },
    });

    const stored = await prisma.groomingUndoSnapshot.findMany({ where: { applicationKey: "key-break" } });
    expect(stored).toEqual([]);
    const after = await prisma.issue.findUnique({ where: { id: row.id }, select: { currentLane: true } });
    expect(after?.currentLane).toBe("local");
  });

  it("commits the Issue update even when snapshot recording fails", async () => {
    const row = await issue(3, { currentLane: "backlog" });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const failingClient = new Proxy(prisma, {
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

    await expect(
      updateIssueWithUndoSnapshots(failingClient, {
        ...base(row, "key-failure"),
        outcome: "applied",
        data: { currentLane: "local", blockedReason: "moved" },
      }),
    ).resolves.toBeUndefined();

    // The ordinary write landed; the optional undo record is simply absent.
    const after = await prisma.issue.findUnique({
      where: { id: row.id },
      select: { currentLane: true, blockedReason: true },
    });
    expect(after).toMatchObject({ currentLane: "local", blockedReason: "moved" });
    expect(await prisma.groomingUndoSnapshot.findMany({ where: { applicationKey: "key-failure" } })).toEqual([]);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("undo snapshots unavailable"));
    warnSpy.mockRestore();
  });
});
