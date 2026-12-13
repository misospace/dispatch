/**
 * Undo concurrency guarantees (#1738 review) against a real PostgreSQL. The
 * mocked suites check the call shapes; only a real database proves the
 * guarantees this endpoint's safety rests on:
 *
 * - the locked restore revalidates the touched local columns and the landing
 *   receipt at the write itself, so a concurrent lane write or a newer landing
 *   is refused instead of silently overwritten, and the outcome says partial;
 * - the undo runs under the issue's mutation guard, so a concurrent claim is
 *   busy while the undo writes and an in-flight claim refuses the undo;
 * - the undo's GitHub label writes run inside the guard's fenced remote-write
 *   region: an anchor taken over mid-undo is detected, the forge function
 *   never runs, and nothing lands;
 * - the application-key lock release is fenced to the undo's own attempt
 *   version, so a successor that claimed the key in the meantime keeps its
 *   state;
 * - an active worker or groomer lease on the issue excludes the undo;
 * - an application that landed decomposition or closure is refused from its
 *   own recorded steps;
 * - the already-undone reconciliation is durable: an at-target state with no
 *   recorded undo receipt leaves one, and a repeat does not duplicate it —
 *   however many older undo audit rows the issue has accumulated.
 *
 * Opt-in via RUN_DB_INTEGRATION=1 (the database-integration CI job), like
 * undo-snapshots.integration.test.ts.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { GUARD_OVERRIDE_MIN_AGE_MS, withIssueMutationGuard } from "@/lib/issue-mutation-guard";
import { makePrismaApplicationStore } from "./mutation-applier";
import { makeUndoStore, undoMutationGuard, UNDO_RECEIPT_SCAN_LIMIT } from "./undo-store";
import { undoGroomingApplication, type UndoGitHub } from "./undo";

const enabled = process.env.RUN_DB_INTEGRATION === "1" && Boolean(process.env.DATABASE_URL);
const suite = enabled ? describe : describe.skip;

const REPO = "it-groomer/undo-concurrency";
const KEY = "it-uc-key-1";
const T0 = new Date("2026-01-01T00:00:00.000Z").getTime();

interface FakeGithubOptions {
  labels?: string[];
  postWriteLabels?: string[];
  onRemoveLabel?: (label: string) => Promise<void>;
  onAddLabel?: (label: string) => Promise<void>;
  /** Awaited before every label read; the concurrency tests block the first one. */
  onFetchLabels?: () => Promise<void>;
}

function fakeGitHub(options: FakeGithubOptions = {}): { github: UndoGitHub; calls: string[] } {
  const calls: string[] = [];
  let wrote = false;
  const github: UndoGitHub = {
    fetchLabels: async () => {
      await options.onFetchLabels?.();
      if (wrote) return options.postWriteLabels ?? options.labels ?? [];
      return options.labels ?? [];
    },
    removeLabel: async (_repo, _number, label) => {
      calls.push(`remove:${label}`);
      wrote = true;
      await options.onRemoveLabel?.(label);
    },
    addLabel: async (_repo, _number, label) => {
      calls.push(`add:${label}`);
      wrote = true;
      await options.onAddLabel?.(label);
    },
  };
  return { github, calls };
}

function deps(github: UndoGitHub) {
  return {
    store: makeUndoStore(prisma),
    github,
    applicationStore: makePrismaApplicationStore(prisma),
    mutationGuard: undoMutationGuard,
  };
}

suite("undo concurrency against a real PostgreSQL", () => {
  let repositoryId: string;
  let automationRepoId: string;

  async function issue(number: number, extra: Record<string, unknown> = {}) {
    return prisma.issue.create({
      data: {
        number,
        repositoryId,
        title: `Undo concurrency fixture ${number}`,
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

  /** A landed run: the receipt stamp is what the consumability gate reads. */
  async function makeLandedRun(row: { id: string; number: number }, runId: string, at: number, applicationKey: string) {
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
        applyOutcome: "applied",
        applicationKey,
        undoLandedAt: new Date(at),
        completedAt: new Date(at),
        createdAt: new Date(at),
      },
    });
  }

  async function makeApplication(
    row: { id: string; number: number },
    steps: Prisma.InputJsonValue = {},
    applicationKey = KEY,
  ) {
    return prisma.groomingApplication.create({
      data: {
        applicationKey,
        issueId: row.id,
        repoFullName: REPO,
        issueNumber: row.number,
        status: "applied",
        steps,
        attempts: 1,
      },
    });
  }

  /**
   * The standard landed mutation: labels status/backlog → status/ready and
   * lane backlog → normal, both receipt-stamped by uc-run-1 under KEY. The
   * application row records the landed label write, so an undo that reverses
   * it has something to un-record.
   */
  async function seedLandedMutation(row: { id: string; number: number }, applicationKey = KEY, runId = "uc-run-1") {
    await makeApplication(row, { labels: { status: "applied" } }, applicationKey);
    await makeLandedRun(row, runId, T0, applicationKey);
    await prisma.groomingUndoSnapshot.createMany({
      data: [
        {
          applicationKey,
          groomingRunId: runId,
          issueId: row.id,
          repoFullName: REPO,
          issueNumber: row.number,
          stepName: "labels",
          outcome: "applied",
          labelsBefore: ["status/backlog"],
          labelsAfter: ["status/ready"],
        },
        {
          applicationKey,
          groomingRunId: runId,
          issueId: row.id,
          repoFullName: REPO,
          issueNumber: row.number,
          stepName: "lane",
          outcome: "applied",
          laneBefore: "backlog",
          laneAfter: "normal",
        },
      ],
    });
  }

  /**
   * The recorded label step's status on an application row, read the way the
   * applier reads it: an unreadable record has no status, never a guess.
   */
  function recordedLabelStep(steps: Prisma.JsonValue | null | undefined): string | null {
    if (!steps || typeof steps !== "object" || Array.isArray(steps)) return null;
    const labels = (steps as Record<string, unknown>).labels;
    if (!labels || typeof labels !== "object" || Array.isArray(labels)) return null;
    const status = (labels as Record<string, unknown>).status;
    return typeof status === "string" ? status : null;
  }

  beforeEach(async () => {
    await prisma.auditLog.deleteMany({ where: { repoFullName: REPO } });
    await prisma.groomingUndoSnapshot.deleteMany({ where: { repoFullName: REPO } });
    await prisma.groomingRun.deleteMany({ where: { repoFullName: REPO } });
    await prisma.groomingApplication.deleteMany({ where: { repoFullName: REPO } });
    await prisma.lease.deleteMany({ where: { issue: { repository: { fullName: REPO } } } });
    await prisma.issueMutationGuard.deleteMany({ where: { issue: { repository: { fullName: REPO } } } });
    await prisma.issue.deleteMany({ where: { repository: { fullName: REPO } } });
    await prisma.automationRepo.deleteMany({ where: { fullName: REPO } });
    await prisma.repository.deleteMany({ where: { fullName: REPO } });
    const repository = await prisma.repository.create({
      data: { fullName: REPO, name: "undo-concurrency", owner: "it-groomer", enabled: true },
    });
    repositoryId = repository.id;
    const automationRepo = await prisma.automationRepo.create({
      data: { fullName: REPO, name: "undo-concurrency", owner: "it-groomer" },
    });
    automationRepoId = automationRepo.id;
  });

  afterAll(async () => {
    await prisma.auditLog.deleteMany({ where: { repoFullName: REPO } });
    await prisma.groomingUndoSnapshot.deleteMany({ where: { repoFullName: REPO } });
    await prisma.groomingRun.deleteMany({ where: { repoFullName: REPO } });
    await prisma.groomingApplication.deleteMany({ where: { repoFullName: REPO } });
    await prisma.lease.deleteMany({ where: { issue: { repository: { fullName: REPO } } } });
    await prisma.issueMutationGuard.deleteMany({ where: { issue: { repository: { fullName: REPO } } } });
    await prisma.issue.deleteMany({ where: { repository: { fullName: REPO } } });
    await prisma.automationRepo.deleteMany({ where: { fullName: REPO } });
    await prisma.repository.deleteMany({ where: { fullName: REPO } });
    await prisma.$disconnect();
  });

  it("restores labels and lane through the real store and audits the observed state", async () => {
    const row = await issue(1, { currentLane: "normal" });
    await seedLandedMutation(row);
    const { github, calls } = fakeGitHub({ labels: ["status/ready"], postWriteLabels: ["status/backlog"] });

    const result = await undoGroomingApplication(deps(github), { applicationKey: KEY, actor: "operator" });

    expect(result.status).toBe("completed");
    if (result.status !== "completed") return;
    expect(result.outcome).toBe("complete");
    expect(calls).toEqual(["remove:status/ready", "add:status/backlog"]);
    const after = await prisma.issue.findUnique({ where: { id: row.id }, select: { currentLane: true } });
    expect(after?.currentLane).toBe("backlog");
    const application = await prisma.groomingApplication.findUnique({ where: { applicationKey: KEY } });
    // The mutation is reversed, so the row must stop claiming it is in
    // effect: a later same-key application re-applies it instead of replaying
    // it (#1738 review).
    expect(application?.status).toBe("undone");
    expect(application?.attempts).toBe(2);
    expect(recordedLabelStep(application?.steps)).toBe("undone");
    const audit = await prisma.auditLog.findFirst({ where: { action: "groomer_undo", repoFullName: REPO } });
    expect(audit).toMatchObject({ success: true, beforeLabels: ["status/ready"], afterLabels: ["status/backlog"] });
  });

  it("refuses the locked restore when a concurrent lane write lands mid-undo, and never overwrites it", async () => {
    const row = await issue(2, { currentLane: "normal" });
    await seedLandedMutation(row);
    // A concurrent writer moves the lane while the undo is in its GitHub
    // phase: the locked restore must see the moved column and refuse.
    const { github } = fakeGitHub({
      labels: ["status/ready"],
      postWriteLabels: ["status/backlog"],
      onRemoveLabel: async () => {
        await prisma.issue.update({ where: { id: row.id }, data: { currentLane: "escalated" } });
      },
    });

    const result = await undoGroomingApplication(deps(github), { applicationKey: KEY, actor: "operator" });

    expect(result.status).toBe("completed");
    if (result.status !== "completed") return;
    // The label writes landed; the local restore was refused — partial, and
    // the concurrent writer's lane stands.
    expect(result.outcome).toBe("partial");
    expect(result.steps.map((step) => [step.step, step.status])).toEqual([
      ["labels", "applied"],
      ["lane", "failed"],
    ]);
    const after = await prisma.issue.findUnique({ where: { id: row.id }, select: { currentLane: true } });
    expect(after?.currentLane).toBe("escalated");
    const audit = await prisma.auditLog.findFirst({ where: { action: "groomer_undo", repoFullName: REPO } });
    expect(audit?.success).toBe(false);
    // The key lock released normally: no successor was involved.
    const application = await prisma.groomingApplication.findUnique({ where: { applicationKey: KEY } });
    // The labels are reversed, so the row must not claim the mutation stands
    // and its recorded label write must no longer claim to have landed.
    expect(application?.status).toBe("undone");
    expect(recordedLabelStep(application?.steps)).toBe("undone");
  });

  it("refuses the locked restore when the landing receipt advanced mid-undo", async () => {
    const row = await issue(3, { currentLane: "normal" });
    await seedLandedMutation(row);
    // A newer landing for the same key stamps a later receipt while the undo
    // is in its GitHub phase: the snapshots are no longer the key's latest.
    const { github } = fakeGitHub({
      labels: ["status/ready"],
      postWriteLabels: ["status/backlog"],
      onRemoveLabel: async () => {
        await makeLandedRun(row, "uc-run-2", T0 + 60_000, KEY);
      },
    });

    const result = await undoGroomingApplication(deps(github), { applicationKey: KEY, actor: "operator" });

    expect(result.status).toBe("completed");
    if (result.status !== "completed") return;
    expect(result.outcome).toBe("partial");
    const after = await prisma.issue.findUnique({ where: { id: row.id }, select: { currentLane: true } });
    expect(after?.currentLane).toBe("normal");
  });

  it("does not overwrite a successor that claimed the key mid-undo (fenced release)", async () => {
    const row = await issue(4, { currentLane: "normal" });
    await seedLandedMutation(row);
    // The undo's claim took the key at attempts 2; a successor resumes it
    // (its CAS bumps attempts to 3) while the undo writes. The undo's
    // release is fenced to attempts 2 and must match nothing.
    const { github } = fakeGitHub({
      labels: ["status/ready"],
      postWriteLabels: ["status/backlog"],
      onRemoveLabel: async () => {
        const { count } = await prisma.groomingApplication.updateMany({
          where: { applicationKey: KEY, status: "in_progress", attempts: 2 },
          data: { attempts: { increment: 1 } },
        });
        expect(count).toBe(1);
      },
    });

    const result = await undoGroomingApplication(deps(github), { applicationKey: KEY, actor: "operator" });

    expect(result.status).toBe("completed");
    const application = await prisma.groomingApplication.findUnique({ where: { applicationKey: KEY } });
    // The successor's state survives: still its claim, attempts 3.
    expect(application?.status).toBe("in_progress");
    expect(application?.attempts).toBe(3);
  });

  it("excludes a concurrent claim while the undo holds the issue guard, and is excluded by one", async () => {
    const row = await issue(5, { currentLane: "normal" });
    await seedLandedMutation(row);

    // (a) The undo blocks in its GitHub read phase with the guard held; a
    // claim that arrives while the guard is held is busy, not a race. The
    // block is on the read, not inside the fenced label-write region: a claim
    // there would also wait on the region's guard-row lock (correct
    // serialization, but this test would deadlock against its own block).
    let releaseLabelRead: () => void = () => {};
    const blocked = new Promise<void>((resolve) => {
      releaseLabelRead = resolve;
    });
    let labelReadEntered = false;
    const { github } = fakeGitHub({
      labels: ["status/ready"],
      postWriteLabels: ["status/backlog"],
      onFetchLabels: async () => {
        labelReadEntered = true;
        await blocked;
      },
    });
    const undoPromise = undoGroomingApplication(deps(github), { applicationKey: KEY, actor: "operator" });
    // Wait until the undo is inside its GitHub phase (the guard is held).
    await vi.waitFor(() => expect(labelReadEntered).toBe(true));
    let entered = false;
    const claimProbe = withIssueMutationGuard({ issueId: row.id, operation: "claim", agentName: "worker" }, async () => {
      entered = true;
      return { complete: true, value: null };
    });
    const claim = await claimProbe;
    expect(claim.status).toBe("busy");
    expect(entered).toBe(false);
    const guardRow = await prisma.issueMutationGuard.findUnique({ where: { issueId: row.id } });
    expect(guardRow?.operation).toBe("groom-undo");

    releaseLabelRead();
    const undo = await undoPromise;
    expect(undo.status).toBe("completed");
    // The completed undo released its guard: a claim can now take it.
    const afterClaim = await withIssueMutationGuard({ issueId: row.id, operation: "claim", agentName: "worker" }, async () => ({
      complete: true,
      value: null,
    }));
    expect(afterClaim.status).toBe("completed");

    // (b) The other direction: a claim holds the guard; the undo refuses.
    let releaseClaimHold: () => void = () => {};
    const claimHold = new Promise<void>((resolve) => {
      releaseClaimHold = resolve;
    });
    const holdPromise = withIssueMutationGuard({ issueId: row.id, operation: "claim", agentName: "worker" }, async () => {
      await claimHold;
      return { complete: true, value: null };
    });
    await vi.waitFor(async () => {
      const guard = await prisma.issueMutationGuard.findUnique({ where: { issueId: row.id } });
      expect(guard?.operation).toBe("claim");
    });
    const refused = await undoGroomingApplication(deps(fakeGitHub({ labels: ["status/ready"] }).github), {
      applicationKey: KEY,
      actor: "operator",
    });
    expect(refused.status).toBe("refused");
    if (refused.status !== "refused") return;
    expect(refused.reason).toBe("busy");
    releaseClaimHold();
    await holdPromise;
  });

  it("excludes the undo while any active lease holds the issue, worker or groomer", async () => {
    const row = await issue(6, { currentLane: "normal" });
    await seedLandedMutation(row);
    const { github, calls } = fakeGitHub({ labels: ["status/ready"] });

    await prisma.lease.create({
      data: {
        agentName: "hosted-groomer",
        issueId: row.id,
        checkpoint: "issue_claimed",
        expiredAt: new Date(Date.now() + 30 * 60 * 1000),
      },
    });
    const groomerHeld = await undoGroomingApplication(deps(github), { applicationKey: KEY, actor: "operator" });
    expect(groomerHeld.status).toBe("refused");
    if (groomerHeld.status === "refused") expect(groomerHeld.reason).toBe("issue_claimed");

    await prisma.lease.update({ where: { agentName_issueId: { agentName: "hosted-groomer", issueId: row.id } }, data: { agentName: "alpha" } });
    const workerHeld = await undoGroomingApplication(deps(github), { applicationKey: KEY, actor: "operator" });
    expect(workerHeld.status).toBe("refused");
    if (workerHeld.status === "refused") expect(workerHeld.reason).toBe("issue_claimed");
    expect(calls).toEqual([]);
  });

  it("refuses an application that recorded a landed close from its own steps record", async () => {
    const row = await issue(7, { currentLane: "normal" });
    await makeApplication(row, { close: { status: "applied" }, done_label: { status: "applied" } });
    await makeLandedRun(row, "uc-run-1", T0, KEY);
    await prisma.groomingUndoSnapshot.create({
      data: {
        applicationKey: KEY,
        groomingRunId: "uc-run-1",
        issueId: row.id,
        repoFullName: REPO,
        issueNumber: row.number,
        stepName: "labels",
        outcome: "applied",
        labelsBefore: ["status/backlog"],
        labelsAfter: ["status/done"],
      },
    });
    const { github, calls } = fakeGitHub({ labels: ["status/done"] });

    const result = await undoGroomingApplication(deps(github), { applicationKey: KEY, actor: "operator" });

    expect(result.status).toBe("refused");
    if (result.status !== "refused") return;
    expect(result.reason).toBe("unsupported_mutation_class");
    expect(calls).toEqual([]);
  });

  it("reconciles the already-undone state durably, once", async () => {
    const row = await issue(8, { currentLane: "backlog" });
    await makeApplication(row);
    await makeLandedRun(row, "uc-run-1", T0, KEY);
    await prisma.groomingUndoSnapshot.createMany({
      data: [
        {
          applicationKey: KEY,
          groomingRunId: "uc-run-1",
          issueId: row.id,
          repoFullName: REPO,
          issueNumber: row.number,
          stepName: "labels",
          outcome: "applied",
          labelsBefore: ["status/backlog"],
          labelsAfter: ["status/ready"],
        },
        {
          applicationKey: KEY,
          groomingRunId: "uc-run-1",
          issueId: row.id,
          repoFullName: REPO,
          issueNumber: row.number,
          stepName: "lane",
          outcome: "applied",
          laneBefore: "backlog",
          laneAfter: "normal",
        },
      ],
    });
    const { github, calls } = fakeGitHub({ labels: ["status/backlog"] });

    const first = await undoGroomingApplication(deps(github), { applicationKey: KEY, actor: "operator" });
    expect(first.status).toBe("completed");
    if (first.status !== "completed") return;
    expect(first.outcome).toBe("already_undone");
    // No receipt existed: the reconciliation is recorded durably.
    expect(first.auditLogId).toBeTruthy();
    expect(calls).toEqual([]);

    const second = await undoGroomingApplication(deps(github), { applicationKey: KEY, actor: "operator" });
    expect(second.status).toBe("completed");
    if (second.status !== "completed") return;
    expect(second.outcome).toBe("already_undone");
    // The receipt now exists: a repeat writes nothing.
    expect(second.auditLogId).toBeNull();
    const audits = await prisma.auditLog.findMany({ where: { action: "groomer_undo", repoFullName: REPO } });
    expect(audits).toHaveLength(1);
  });

  it("detects an anchor taken over mid-undo: the fenced label writes never run and nothing lands (#1738 review)", async () => {
    const row = await issue(9, { currentLane: "normal" });
    await seedLandedMutation(row);
    // The undo blocks in its GitHub read phase; meanwhile the guard is made
    // silent and an operator override steals it through the production path.
    // The undo's fenced label writes then match no guard row: the forge
    // function never runs, no label is written, and the local restore does
    // not follow an undo the issue no longer belongs to.
    let releaseLabelRead: () => void = () => {};
    const blocked = new Promise<void>((resolve) => {
      releaseLabelRead = resolve;
    });
    let labelReadEntered = false;
    const { github, calls } = fakeGitHub({
      labels: ["status/ready"],
      postWriteLabels: ["status/backlog"],
      onFetchLabels: async () => {
        labelReadEntered = true;
        await blocked;
      },
    });
    const undoPromise = undoGroomingApplication(deps(github), { applicationKey: KEY, actor: "operator" });
    await vi.waitFor(() => expect(labelReadEntered).toBe(true));

    // Make the undo's guard look silent, then steal it (the force-claim path).
    await prisma.$executeRaw`
      UPDATE "IssueMutationGuard"
      SET "updatedAt" = ${new Date(Date.now() - 2 * GUARD_OVERRIDE_MIN_AGE_MS)}
      WHERE "issueId" = ${row.id}
    `;
    const override = await withIssueMutationGuard(
      { issueId: row.id, operation: "claim", agentName: "override", override: true },
      async () => ({ complete: true, value: null }),
    );
    expect(override.status).toBe("completed");

    releaseLabelRead();
    const undo = await undoPromise;
    expect(undo.status).toBe("completed");
    if (undo.status !== "completed") return;
    // Nothing landed: the fence never issued the label writes, and the local
    // restore did not follow.
    expect(calls).toEqual([]);
    expect(undo.outcome).toBe("failed");
    const after = await prisma.issue.findUnique({ where: { id: row.id }, select: { currentLane: true } });
    expect(after?.currentLane).toBe("normal");
    const audit = await prisma.auditLog.findFirst({ where: { action: "groomer_undo", repoFullName: REPO } });
    expect(audit?.success).toBe(false);
  });

  it("finds the undo receipt however many older audit rows the issue has (#1738 review)", async () => {
    const row = await issue(10, { currentLane: "backlog" });
    await makeApplication(row);
    await makeLandedRun(row, "uc-run-1", T0, KEY);
    await prisma.groomingUndoSnapshot.createMany({
      data: [
        {
          applicationKey: KEY,
          groomingRunId: "uc-run-1",
          issueId: row.id,
          repoFullName: REPO,
          issueNumber: row.number,
          stepName: "labels",
          outcome: "applied",
          labelsBefore: ["status/backlog"],
          labelsAfter: ["status/ready"],
        },
        {
          applicationKey: KEY,
          groomingRunId: "uc-run-1",
          issueId: row.id,
          repoFullName: REPO,
          issueNumber: row.number,
          stepName: "lane",
          outcome: "applied",
          laneBefore: "backlog",
          laneAfter: "normal",
        },
      ],
    });
    // The key's receipt, then 51 newer undo audits for OTHER keys: a scan
    // bounded to the issue's newest rows would miss the receipt and reconcile
    // it a second time. The keyed scan finds it regardless of the pile.
    await prisma.auditLog.create({
      data: {
        actor: "operator",
        action: "groomer_undo",
        repoFullName: REPO,
        issueNumber: row.number,
        issueId: row.id,
        beforeLabels: [],
        afterLabels: [],
        success: true,
        errorMessage: null,
        notes: JSON.stringify({ applicationKey: KEY, outcome: "complete" }),
        createdAt: new Date(T0),
      },
    });
    for (let i = 0; i < 51; i += 1) {
      await prisma.auditLog.create({
        data: {
          actor: "operator",
          action: "groomer_undo",
          repoFullName: REPO,
          issueNumber: row.number,
          issueId: row.id,
          beforeLabels: [],
          afterLabels: [],
          success: true,
          errorMessage: null,
          notes: JSON.stringify({ applicationKey: `other-key-${i}`, outcome: "complete" }),
          createdAt: new Date(T0 + 1_000 + i),
        },
      });
    }
    const { github, calls } = fakeGitHub({ labels: ["status/backlog"] });

    const result = await undoGroomingApplication(deps(github), { applicationKey: KEY, actor: "operator" });
    expect(result.status).toBe("completed");
    if (result.status !== "completed") return;
    // The receipt was found under the pile: no duplicate reconciliation row.
    expect(result.outcome).toBe("already_undone");
    expect(result.auditLogId).toBeNull();
    expect(calls).toEqual([]);
    const audits = await prisma.auditLog.findMany({ where: { action: "groomer_undo", repoFullName: REPO } });
    expect(audits).toHaveLength(52);
  });

  it("records the reversed mutation durably: a complete undo leaves the row undone (#1738 review)", async () => {
    const row = await issue(11, { currentLane: "normal" });
    await seedLandedMutation(row, "it-uc-key-complete", "uc-run-complete");
    const { github } = fakeGitHub({ labels: ["status/ready"], postWriteLabels: ["status/backlog"] });

    const result = await undoGroomingApplication(deps(github), {
      applicationKey: "it-uc-key-complete",
      actor: "operator",
    });

    expect(result.status).toBe("completed");
    if (result.status !== "completed") return;
    expect(result.outcome).toBe("complete");
    const application = await prisma.groomingApplication.findUnique({ where: { applicationKey: "it-uc-key-complete" } });
    // The mutation is reversed: the row must stop claiming it is in effect,
    // and its recorded label write must no longer claim to have landed —
    // otherwise a later same-key application replays it and skips the labels.
    expect(application?.status).toBe("undone");
    expect(recordedLabelStep(application?.steps)).toBe("undone");
  });

  it("stops the row claiming the mutation when a partial undo landed the labels (#1738 review)", async () => {
    const row = await issue(12, { currentLane: "normal" });
    await seedLandedMutation(row, "it-uc-key-partial", "uc-run-partial");
    // A concurrent writer moves the lane while the undo is in its GitHub
    // phase: the locked restore refuses, so the undo lands only the labels.
    const { github } = fakeGitHub({
      labels: ["status/ready"],
      postWriteLabels: ["status/backlog"],
      onRemoveLabel: async () => {
        await prisma.issue.update({ where: { id: row.id }, data: { currentLane: "escalated" } });
      },
    });

    const result = await undoGroomingApplication(deps(github), {
      applicationKey: "it-uc-key-partial",
      actor: "operator",
    });

    expect(result.status).toBe("completed");
    if (result.status !== "completed") return;
    expect(result.outcome).toBe("partial");
    const application = await prisma.groomingApplication.findUnique({ where: { applicationKey: "it-uc-key-partial" } });
    // The labels are reversed, so the row must not claim the mutation stands
    // and its recorded label write must no longer claim to have landed —
    // otherwise a later same-key application replays it and skips the labels.
    expect(application?.status).toBe("undone");
    expect(recordedLabelStep(application?.steps)).toBe("undone");
  });

  it("leaves the row undone when the state was already undone (#1738 review)", async () => {
    const row = await issue(13, { currentLane: "backlog" });
    await seedLandedMutation(row, "it-uc-key-undone", "uc-run-undone");
    // The mutation is not in effect, so the row must not claim that it is.
    const { github } = fakeGitHub({ labels: ["status/backlog"] });

    const result = await undoGroomingApplication(deps(github), {
      applicationKey: "it-uc-key-undone",
      actor: "operator",
    });

    expect(result.status).toBe("completed");
    if (result.status !== "completed") return;
    expect(result.outcome).toBe("already_undone");
    const application = await prisma.groomingApplication.findUnique({ where: { applicationKey: "it-uc-key-undone" } });
    expect(application?.status).toBe("undone");
    expect(recordedLabelStep(application?.steps)).toBe("undone");
  });

  it("degrades a receipt past the bounded scan page to one reconciliation row (#1738 review)", async () => {
    const row = await issue(14, { currentLane: "backlog" });
    await seedLandedMutation(row, "it-uc-key-capped", "uc-run-capped");
    const receipt = {
      actor: "operator",
      action: "groomer_undo",
      repoFullName: REPO,
      issueNumber: row.number,
      issueId: row.id,
      beforeLabels: [],
      afterLabels: [],
      success: true,
      errorMessage: null,
      notes: JSON.stringify({ applicationKey: "it-uc-key-capped", outcome: "complete" }),
      createdAt: new Date(T0),
    };
    await prisma.auditLog.create({ data: receipt });
    // A full page of newer same-key rows (failed attempts, which never count
    // as a receipt) pushes the real receipt out of the capped page.
    for (let i = 0; i < UNDO_RECEIPT_SCAN_LIMIT; i += 1) {
      await prisma.auditLog.create({
        data: {
          ...receipt,
          success: false,
          errorMessage: "attempt failed",
          notes: JSON.stringify({ applicationKey: "it-uc-key-capped", outcome: "failed" }),
          createdAt: new Date(T0 + 1_000 + i),
        },
      });
    }
    const { github, calls } = fakeGitHub({ labels: ["status/backlog"] });

    const result = await undoGroomingApplication(deps(github), {
      applicationKey: "it-uc-key-capped",
      actor: "operator",
    });

    expect(result.status).toBe("completed");
    if (result.status !== "completed") return;
    // The missed receipt is the conservative case: the undo still writes
    // nothing, and the reconciliation row records the at-target state again.
    expect(result.outcome).toBe("already_undone");
    expect(calls).toEqual([]);
    expect(result.auditLogId).not.toBeNull();
    const audits = await prisma.auditLog.findMany({
      where: { action: "groomer_undo", issueId: row.id },
      orderBy: { createdAt: "asc" },
    });
    expect(audits).toHaveLength(UNDO_RECEIPT_SCAN_LIMIT + 2);
    const reconciliation = JSON.parse(String(audits[audits.length - 1]?.notes));
    expect(reconciliation).toMatchObject({ applicationKey: "it-uc-key-capped", outcome: "already_undone", reconciled: true });
  });
});
