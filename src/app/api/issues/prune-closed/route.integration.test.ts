/**
 * #1775 bulk retention prune against real PostgreSQL.
 *
 * The mocked suite in route.test.ts cannot see the two bug classes this path
 * lives or dies by: a row-returning `SELECT ... FOR UPDATE` only returns rows
 * through `$queryRaw`, and the lock-then-count exclusion depends on genuine
 * Postgres lock semantics — a dependent insert takes a `FOR KEY SHARE` lock
 * on the parent that blocks the prune's `FOR UPDATE`, so no insert can slip
 * between the lock and the counts. Both are invisible to a mocked
 * transaction client (same lesson as issue-sync-delete.integration.test.ts,
 * which this file follows).
 *
 * Scenarios:
 * 1. A closed issue past the cutoff is pruned end-to-end (the raw lock query
 *    executes) with its derived history (lifecycle events, lane rows), while
 *    a closed issue inside the retention window is untouched.
 * 2. A candidate carrying a live-state dependent (a Lease) is excluded and
 *    kept whole; its clean sibling is still pruned.
 * 3. A dependent insert that COMMITS while the prune waits on the parent lock
 *    is seen by the counts, and the prune excludes the issue instead of
 *    cascade-deleting the just-committed work. This is the scenario that
 *    discriminates the lock mode.
 * 4. A dependent insert that ROLLS BACK lets the counts see nothing and the
 *    prune completes.
 *
 * Opt-in via RUN_DB_INTEGRATION=1, NOT merely DATABASE_URL (that variable is
 * set workflow-wide in ci.yaml; only the database-integration job opts in).
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { TEST_AGENT_TOKEN, makeDispatchEnvMock, authedRequest } from "@/test/route-helpers";

process.env.DISPATCH_AGENT_TOKEN = TEST_AGENT_TOKEN;

vi.mock("@/lib/dispatch-env", () => makeDispatchEnvMock());

const url = process.env.DATABASE_URL;
const enabled = process.env.RUN_DB_INTEGRATION === "1" && Boolean(url);
const suite = enabled ? describe : describe.skip;

const RETENTION_DAYS = 30;
const REPO_PREFIX = "integration/prune-closed-";
const UNSET_ID = "integration-prune-closed-unset-id";

import { resetAuthCaches } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { POST } from "./route";

function pruneRequest(): Request {
  return authedRequest("http://localhost/api/issues/prune-closed", { method: "POST" });
}

suite("the #1775 bulk retention prune against a real PostgreSQL", () => {
  let other: PrismaClient;
  let repoIds: string[] = [];
  let issueIds: string[] = [];

  beforeAll(async () => {
    // Resolve the lazy prisma proxy once so a bad DATABASE_URL fails loudly
    // in setup rather than mid-test.
    await prisma.$connect();
    other = new PrismaClient({ adapter: new PrismaPg({ connectionString: url as string }) });
  });

  afterAll(async () => {
    await prisma.$disconnect();
    await other.$disconnect();
  });

  beforeEach(() => {
    delete process.env.DISPATCH_AUTH_MODE;
    resetAuthCaches();
  });

  afterEach(async () => {
    // Issue-scoped deletes are guarded so their filters are never built from
    // an unset id (Prisma omits `undefined`, which would be unscoped).
    if (issueIds.length > 0) {
      await other.lease.deleteMany({ where: { issueId: { in: issueIds } } });
      await prisma.issue.deleteMany({ where: { id: { in: issueIds } } });
      issueIds = [];
    }
    if (repoIds.length > 0) {
      await prisma.repository.deleteMany({ where: { id: { in: repoIds } } });
      repoIds = [];
    }
  });

  async function seedClosedIssue(daysSinceClose: number): Promise<string> {
    const repo = await prisma.repository.create({
      data: {
        name: REPO_PREFIX,
        owner: "integration",
        fullName: `${REPO_PREFIX}repo-${Date.now()}-${Math.random().toString(36).slice(2)}`,
      },
    });
    repoIds.push(repo.id);
    const issue = await prisma.issue.create({
      data: {
        number: 1,
        repositoryId: repo.id,
        title: "closed past retention",
        state: "closed",
        url: "https://example.test/prune-closed",
        labels: [],
        assignees: [],
        createdAt: new Date(Date.now() - (daysSinceClose + 10) * 86_400_000),
        updatedAt: new Date(),
        closedAt: new Date(Date.now() - daysSinceClose * 86_400_000),
      },
    });
    issueIds.push(issue.id);
    return issue.id;
  }

  it("prunes a past-cutoff closed issue end-to-end with its derived history, keeping a within-window issue", async () => {
    const staleId = await seedClosedIssue(RETENTION_DAYS + 10);
    const recentId = await seedClosedIssue(5);
    await prisma.issueLifecycleEvent.create({
      data: {
        issueId: staleId,
        repoFullName: "integration/prune-closed-derived",
        issueNumber: 1,
        kind: "status_changed",
        source: "sync",
        actor: "github",
        fromStatus: "status/in-progress",
        toStatus: "status/done",
        occurredAt: new Date(),
      },
    });
    await prisma.issueLane.create({ data: { issueId: staleId, lane: "normal", confidence: "high" } });

    const res = await POST(pruneRequest());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.prunedCount).toBe(1);
    expect(body.excludedCount).toBe(0);
    expect(body.retentionDays).toBe(RETENTION_DAYS);

    await expect(prisma.issue.findUnique({ where: { id: staleId } })).resolves.toBeNull();
    await expect(prisma.issueLifecycleEvent.count({ where: { issueId: staleId } })).resolves.toBe(0);
    await expect(prisma.issueLane.count({ where: { issueId: staleId } })).resolves.toBe(0);
    await expect(prisma.issue.findUnique({ where: { id: recentId } })).resolves.not.toBeNull();
  });

  it("excludes a candidate carrying a live-state dependent and keeps the row whole", async () => {
    const heldId = await seedClosedIssue(RETENTION_DAYS + 10);
    const cleanId = await seedClosedIssue(RETENTION_DAYS + 10);
    await prisma.lease.create({
      data: {
        agentName: "worker",
        issueId: heldId,
        checkpoint: "issue_claimed",
        expiredAt: new Date(Date.now() + 60_000),
      },
    });

    const res = await POST(pruneRequest());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.prunedCount).toBe(1);
    expect(body.excludedCount).toBe(1);

    await expect(prisma.issue.findUnique({ where: { id: heldId } })).resolves.not.toBeNull();
    await expect(prisma.lease.count({ where: { issueId: heldId } })).resolves.toBe(1);
    await expect(prisma.issue.findUnique({ where: { id: cleanId } })).resolves.toBeNull();
  });

  it("a committed dependent insert is never cascade-deleted by the prune", async () => {
    const issueId = await seedClosedIssue(RETENTION_DAYS + 10);

    let releaseGate: () => void = () => {};
    let signalInserted: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const inserted = new Promise<void>((resolve) => {
      signalInserted = resolve;
    });
    const dependentTx = other.$transaction(async (tx) => {
      await tx.lease.create({
        data: {
          agentName: "concurrent",
          issueId,
          checkpoint: "issue_claimed",
          expiredAt: new Date(Date.now() + 60_000),
        },
      });
      // The INSERT has executed: the FOR KEY SHARE lock on the parent row is
      // held uncommitted, so the prune's FOR UPDATE cannot pass this row.
      signalInserted();
      await gate;
      // A resolved callback proves the transaction COMMITTED (a rollback
      // rejects), which is the precondition this scenario turns on.
      return "committed" as const;
    });

    await inserted;
    const prunePromise = POST(pruneRequest());
    let pruneSettled = false;
    void prunePromise.then(
      () => {
        pruneSettled = true;
      },
      () => {
        pruneSettled = true;
      },
    );
    try {
      // The prune is blocked on the parent lock and cannot even reach its
      // dependent lookups while the insert is open.
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(pruneSettled).toBe(false);

      // Commit: the KEY SHARE releases, the lease row becomes visible to the
      // fresh READ COMMITTED snapshot, the lookups see it, the candidate is
      // excluded. The regression this pins: a weaker lock let the counts run
      // first against the uncommitted state, and the delete then destroyed
      // the just-committed dependent work.
      releaseGate();
      await expect(dependentTx).resolves.toBe("committed");
      const res = await prunePromise;
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.prunedCount).toBe(0);
      expect(body.excludedCount).toBe(1);
      await expect(prisma.issue.findUnique({ where: { id: issueId } })).resolves.not.toBeNull();
      await expect(other.lease.count({ where: { issueId } })).resolves.toBe(1);
    } finally {
      // Never leave the dependent transaction open: it holds FOR KEY SHARE on
      // the parent row, which would hang the afterEach cleanup.
      releaseGate();
      await dependentTx.catch(() => {});
      await prunePromise?.catch(() => {});
    }
  });

  it("a rolled-back dependent insert lets the prune complete", async () => {
    const issueId = await seedClosedIssue(RETENTION_DAYS + 10);

    let releaseGate: () => void = () => {};
    let signalInserted: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });
    const inserted = new Promise<void>((resolve) => {
      signalInserted = resolve;
    });
    const dependentTx = other.$transaction(async (tx) => {
      await tx.lease.create({
        data: {
          agentName: "concurrent",
          issueId,
          checkpoint: "issue_claimed",
          expiredAt: new Date(Date.now() + 60_000),
        },
      });
      signalInserted();
      await gate;
      throw new Error("force-rollback");
    });
    const dependentSettled = dependentTx.catch((error) => String(error));

    await inserted;
    const prunePromise = POST(pruneRequest());
    let pruneSettled = false;
    void prunePromise.then(
      () => {
        pruneSettled = true;
      },
      () => {
        pruneSettled = true;
      },
    );
    try {
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(pruneSettled).toBe(false);

      // Rollback: the KEY SHARE releases, the lease row never becomes
      // visible, the lookups find nothing, the candidate is pruned.
      releaseGate();
      expect(await dependentSettled).toContain("force-rollback");
      const res = await prunePromise;
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.prunedCount).toBe(1);
      expect(body.excludedCount).toBe(0);
      await expect(prisma.issue.findUnique({ where: { id: issueId } })).resolves.toBeNull();
    } finally {
      releaseGate();
      await dependentTx.catch(() => {});
      await prunePromise?.catch(() => {});
    }
  });
});
