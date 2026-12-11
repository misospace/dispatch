/**
 * The #1713 escalation-demotion lock boundary + end-to-end demotion against a
 * real PostgreSQL.
 *
 * The AI-review finding on PR #1792: the demotion's `FOR UPDATE` lock path
 * (`issue.lockForUpdate` via `asPrFixQueueTx` in src/lib/prisma.ts) had no
 * live-database integration test, unlike the sibling #1503 `FOR SHARE` fence
 * (`pr-fix-handout-lane-fence.integration.test.ts`). A mocked suite cannot
 * prove the locking boundary — the overlap is a DATABASE interleaving:
 *
 * 1. Lock boundary: the demotion's FIRST statement locks the linked Issue row
 *    `FOR UPDATE` (the #1503 Issue-before-queue lock order). Here that lock is
 *    held open on one transaction while a separate connection flips the issue
 *    lane: the flip must BLOCK on the lock until the holder commits, so a
 *    concurrent re-classification can never land between the demotion's locked
 *    read and its own CAS writes.
 * 2. End-to-end demotion: an escalation-classified issue with a QUEUED
 *    ESCALATED queue row demotes on a settled (open, non-draft, published-head)
 *    PR observation — issue lane → default, row lane → NORMAL with the
 *    claimant re-resolved from the issue's `owner/*` label, plus the IssueLane
 *    and PrFixHistory audit rows.
 * 3. The #1713 review fix: the row CAS deliberately does NOT pin `status`, so
 *    a PARKED escalation row demotes too, and its PrFixHistory row carries the
 *    parked status it was observed in.
 *
 * Opt-in via RUN_DB_INTEGRATION=1 (same gating as the other integration
 * tests). The database-integration CI job applies the migrations and opts in
 * explicitly.
 */
import { describe, it, expect, afterAll, beforeEach, vi } from "vitest";
import { prisma, asPrFixQueueClient } from "@/lib/prisma";
import { setLaneConfig, resetLaneConfig } from "../lane-config";
import { demoteEscalatedIssueForOpenPr, type EscalationDemotionInput } from "./escalation-demotion";
import { enqueuePrFixItem } from "./enqueue";

vi.mock("../pr-fix-surfacing", () => ({
  surfacePrFixBlocked: vi.fn().mockResolvedValue({ labelApplied: false, commentPosted: false, errors: [] }),
  surfacePrFixParked: vi.fn().mockResolvedValue({ labelRemoved: false, commentPosted: false, errors: [] }),
  surfacePrFixRequeued: vi.fn().mockResolvedValue({ labelRemoved: false, commentPosted: false, errors: [] }),
  surfacePrFixUnblocked: vi.fn().mockResolvedValue({ labelRemoved: false, commentPosted: false, errors: [] }),
  extractUrlsFromText: vi.fn(() => []),
}));

const url = process.env.DATABASE_URL;
const enabled = process.env.RUN_DB_INTEGRATION === "1" && Boolean(url);
const suite = enabled ? describe : describe.skip;

const REPO = "integration/escalation-demotion";
const ESCALATION_LANE_ID = "frontier";
const DEFAULT_LANE_ID = "default";
const ISSUE_NUMBER = 1;
const PR_NUMBER = 1;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

suite("Escalation demotion lock boundary + end-to-end demotion against a real PostgreSQL (#1713)", () => {
  // The global vitest setup re-applies its 3-tier lane config (default "local")
  // in its OWN beforeEach, which runs BEFORE this file's hooks. Setting the
  // config in a beforeAll therefore gets overwritten before every test and the
  // demotion lands on "local" — pin it in a beforeEach so it is the last write
  // before each test runs.
  beforeEach(() => {
    setLaneConfig({
      lanes: [
        { id: DEFAULT_LANE_ID, title: "Default", claimable: true, role: "default" },
        { id: ESCALATION_LANE_ID, title: "Frontier", claimable: true, role: "escalation" },
      ],
    });
  });

  afterAll(async () => {
    resetLaneConfig();
    await prisma.$disconnect();
  });

  beforeEach(async () => {
    // PrFixHistory cascades with its queue item; IssueLane cascades with the issue.
    await prisma.prFixQueueItem.deleteMany({ where: { repo: REPO } });
    await prisma.issue.deleteMany({ where: { repository: { fullName: REPO } } });
    await prisma.repository.deleteMany({ where: { fullName: REPO } });
  });

  /** Seed the repository + an escalation-classified issue owned by the default owner. */
  async function seedIssue(currentLane: string = ESCALATION_LANE_ID, labels: string[] = ["owner/default-owner"]) {
    const repository = await prisma.repository.create({
      data: { name: "escalation-demotion", owner: "integration", fullName: REPO },
    });
    return prisma.issue.create({
      data: {
        repositoryId: repository.id,
        number: ISSUE_NUMBER,
        title: "design issue",
        state: "OPEN",
        url: `https://github.com/${REPO}/issues/${ISSUE_NUMBER}`,
        labels,
        assignees: [],
        createdAt: new Date(),
        updatedAt: new Date(),
        currentLane,
      },
    });
  }

  /**
   * Seed an escalation-lane queue row with a lease-sourced claimant: a lease
   * provenance is never human-owned under #1615, so the demotion's claimant
   * gates stay environment-independent, and the re-resolution from the issue's
   * `owner/*` label transfers the claimant to the default owner.
   */
  async function seedEscalatedQueueRow(status: "QUEUED" | "PARKED") {
    return prisma.prFixQueueItem.create({
      data: {
        repo: REPO,
        pr: PR_NUMBER,
        issue: ISSUE_NUMBER,
        lane: "ESCALATED",
        type: "REVIEW_FEEDBACK",
        reason: "PR review: CHANGES_REQUESTED",
        feedback: [],
        evidenceKeys: [],
        status,
        generation: 1,
        dispatchedGeneration: null,
        agentHandouts: [],
        claimant: "esc-agent",
        claimantSource: "lease",
      },
    });
  }

  function settledInput(over: Partial<EscalationDemotionInput> = {}): EscalationDemotionInput {
    return {
      repoFullName: REPO,
      prNumber: PR_NUMBER,
      linkedIssue: ISSUE_NUMBER,
      prState: "open",
      prMergedAt: null,
      prIsDraft: false,
      headSha: "abc123def456",
      ...over,
    };
  }

  it("holds the demotion's FOR UPDATE issue lock against a concurrent lane flip (#1713)", async () => {
    const issue = await seedIssue();

    // Mirror the demotion transaction's first statement, then HOLD the lock
    // open so the concurrent re-classification must queue behind it.
    let releaseLockTx: () => void = () => {};
    const hold = new Promise<void>((resolve) => {
      releaseLockTx = resolve;
    });
    const lockTxPromise = asPrFixQueueClient(prisma).$transaction(async (tx) => {
      const lockedRow = (await tx.issue.lockForUpdate?.(REPO, ISSUE_NUMBER)) ?? null;
      await hold;
      return lockedRow;
    });

    // Let the lock land, then flip the issue lane from a separate connection.
    // The plain UPDATE is a READ COMMITTED write: it must BLOCK on the FOR
    // UPDATE lock (a lock wait, not a serialization abort). Without the lock
    // the flip would commit here and land between the locked read and the
    // demotion's CAS — the interleaving #1713's lock order closes.
    await sleep(300);
    const flipPromise = prisma.issue
      .updateMany({ where: { id: issue.id }, data: { currentLane: "other" } })
      .then(() => "flipped" as const);
    const raced = await Promise.race([
      flipPromise,
      sleep(750).then(() => "still-blocked" as const),
    ]);
    try {
      expect(
        raced,
        "the lane flip must still be blocked by the demotion's FOR UPDATE lock — if it committed, a re-classification can land between the locked read and the demotion's CAS",
      ).toBe("still-blocked");
    } finally {
      // Always release so a failing expectation cannot hang the worker on the held lock.
      releaseLockTx();
    }

    // The lock transaction commits holding the lane it locked; the flip then proceeds.
    const committed = await lockTxPromise;
    expect(committed, "the locked read must return the issue row with its escalation lane").toMatchObject({
      id: issue.id,
      currentLane: ESCALATION_LANE_ID,
    });
    expect(await flipPromise).toBe("flipped");
    const after = await prisma.issue.findUnique({ where: { id: issue.id }, select: { currentLane: true } });
    expect(after?.currentLane).toBe("other");
  });

  it("demotes an escalation issue with a QUEUED escalation row end to end (#1713)", async () => {
    const issue = await seedIssue();
    const row = await seedEscalatedQueueRow("QUEUED");

    const result = await demoteEscalatedIssueForOpenPr(asPrFixQueueClient(prisma), settledInput());
    expect(result).toEqual({ demoted: true, reason: "demoted", rowPresent: true });

    const afterIssue = await prisma.issue.findUnique({ where: { id: issue.id }, select: { currentLane: true } });
    expect(afterIssue?.currentLane).toBe(DEFAULT_LANE_ID);

    const afterRow = await prisma.prFixQueueItem.findUnique({ where: { id: row.id } });
    expect(afterRow?.lane).toBe("NORMAL");
    expect(afterRow?.claimant).toBe("default-owner");
    expect(afterRow?.claimantSource).toBe("owner-label");

    const laneHistory = await prisma.issueLane.findFirst({ where: { issueId: issue.id } });
    expect(laneHistory).toMatchObject({
      issueId: issue.id,
      lane: DEFAULT_LANE_ID,
      confidence: "high",
      model: "pr-followup-ingestion",
    });
    expect(String(laneHistory?.reason)).toContain("#1713 demotion");

    const history = await prisma.prFixHistory.findFirst({ where: { itemId: row.id } });
    expect(history).toMatchObject({ itemId: row.id, action: "mark", lane: "NORMAL", status: "QUEUED" });
    expect(String(history?.note)).toContain("#1713 demotion");
    expect(String(history?.note)).toContain("esc-agent");
    expect(String(history?.note)).toContain("default-owner");
  });

  it("demotes a PARKED escalation row — the row CAS deliberately does not pin status (#1713 review)", async () => {
    const issue = await seedIssue();
    const row = await seedEscalatedQueueRow("PARKED");

    const result = await demoteEscalatedIssueForOpenPr(asPrFixQueueClient(prisma), settledInput());
    expect(result).toEqual({ demoted: true, reason: "demoted", rowPresent: true });

    const afterIssue = await prisma.issue.findUnique({ where: { id: issue.id }, select: { currentLane: true } });
    expect(afterIssue?.currentLane).toBe(DEFAULT_LANE_ID);

    const afterRow = await prisma.prFixQueueItem.findUnique({ where: { id: row.id } });
    expect(afterRow?.lane).toBe("NORMAL");

    const history = await prisma.prFixHistory.findFirst({ where: { itemId: row.id } });
    expect(history).toMatchObject({ itemId: row.id, lane: "NORMAL", status: "PARKED" });
    expect(String(history?.note)).toContain("#1713 demotion");
  });

  it("defers while an escalation row has no claimant, then transfers it once the records resolve (#1713 review)", async () => {
    // An escalation row with NO claimant (legacy / recorded "missing") cannot be
    // handed out on either lane. Transferring it to the default lane would strand
    // it there with no retry, so the demotion defers; the escalation classification
    // is what keeps it eligible for a later attempt.
    const issue = await seedIssue(ESCALATION_LANE_ID, []);
    const row = await prisma.prFixQueueItem.create({
      data: {
        repo: REPO,
        pr: PR_NUMBER,
        issue: ISSUE_NUMBER,
        lane: "ESCALATED",
        type: "REVIEW_FEEDBACK",
        reason: "PR review: CHANGES_REQUESTED",
        feedback: [],
        evidenceKeys: [],
        status: "QUEUED",
        generation: 1,
        agentHandouts: [],
        claimant: null,
        claimantSource: "missing",
      },
    });

    const deferred = await demoteEscalatedIssueForOpenPr(asPrFixQueueClient(prisma), settledInput());
    expect(deferred.reason).toBe("claimant-unresolved");
    expect((await prisma.issue.findUnique({ where: { id: issue.id } }))?.currentLane).toBe(ESCALATION_LANE_ID);
    expect((await prisma.prFixQueueItem.findUnique({ where: { id: row.id } }))?.lane).toBe("ESCALATED");
    expect(await prisma.prFixHistory.findFirst({ where: { itemId: row.id } })).toBeNull();

    // Ownership becomes resolvable from the authoritative records. The next settled
    // follow-up retries through the SAME code path, and the row lands on the default
    // lane WITH a claimant — the state the ownership gate accepts.
    await prisma.issue.update({ where: { id: issue.id }, data: { labels: ["owner/default-owner"] } });
    const demoted = await demoteEscalatedIssueForOpenPr(asPrFixQueueClient(prisma), settledInput());
    expect(demoted).toMatchObject({ demoted: true, rowPresent: true });

    const after = await prisma.prFixQueueItem.findUnique({ where: { id: row.id } });
    expect(after?.lane).toBe("NORMAL");
    expect(after?.claimant).toBe("default-owner");
    expect(after?.claimantSource).toBe("owner-label");
    expect((await prisma.issue.findUnique({ where: { id: issue.id } }))?.currentLane).toBe(DEFAULT_LANE_ID);
  });

  it("demotes every linked escalation row, and defers the whole issue while a sibling is live (#1713 sibling review)", async () => {
    const issue = await seedIssue();
    const observed = await seedEscalatedQueueRow("QUEUED");
    // A SIBLING linked PR's escalation row, mid-flight at its current generation.
    const sibling = await prisma.prFixQueueItem.create({
      data: {
        repo: REPO,
        pr: 2,
        issue: ISSUE_NUMBER,
        lane: "ESCALATED",
        type: "REVIEW_FEEDBACK",
        reason: "PR review: CHANGES_REQUESTED",
        feedback: [],
        evidenceKeys: [],
        status: "QUEUED",
        generation: 1,
        agentHandouts: ["runner@1"],
        claimant: "esc-agent",
        claimantSource: "lease",
      },
    });

    // First settled follow-up on the observed PR: the live SIBLING defers the whole
    // demotion, so neither the issue nor the observed row moves — no half-applied
    // lane split that would strand the sibling escalation row.
    const deferred = await demoteEscalatedIssueForOpenPr(asPrFixQueueClient(prisma), settledInput());
    expect(deferred.reason).toBe("live-handout-in-flight");
    expect((await prisma.issue.findUnique({ where: { id: issue.id } }))?.currentLane).toBe(ESCALATION_LANE_ID);
    expect((await prisma.prFixQueueItem.findUnique({ where: { id: observed.id } }))?.lane).toBe("ESCALATED");

    // The sibling's run settles. A later observation demotes the issue AND both
    // linked escalation rows atomically — the sibling follows the demoted issue.
    await prisma.prFixQueueItem.update({ where: { id: sibling.id }, data: { agentHandouts: [] } });
    const demoted = await demoteEscalatedIssueForOpenPr(asPrFixQueueClient(prisma), settledInput());
    expect(demoted).toMatchObject({ demoted: true, rowPresent: true });

    expect((await prisma.issue.findUnique({ where: { id: issue.id } }))?.currentLane).toBe(DEFAULT_LANE_ID);
    for (const id of [observed.id, sibling.id]) {
      const after = await prisma.prFixQueueItem.findUnique({ where: { id } });
      expect(after?.lane).toBe("NORMAL");
      expect(after?.claimant).toBe("default-owner");
      expect(after?.claimantSource).toBe("owner-label");
      const mark = await prisma.prFixHistory.findFirst({ where: { itemId: id } });
      expect(String(mark?.note)).toContain("#1713 demotion");
    }
  });

  it("an escalation materialization holds the Issue FOR SHARE lock, blocking a concurrent demotion's FOR UPDATE enumeration (#1713 review)", async () => {
    const issue = await seedIssue();
    const observed = await seedEscalatedQueueRow("QUEUED");

    // Model the enqueue / linked-materialization serialization boundary: the
    // linked escalation lane is now materialized only under the Issue `FOR SHARE`
    // lock, taken Issue-before-queue. Here the share lock is held open on one
    // transaction while a previously-unseen sibling's ESCALATED row is written
    // under it (a linked PR the demotion's enumeration has not seen). The
    // demotion locks the same Issue row `FOR UPDATE` before enumerating, so it
    // must block until this transaction commits — it cannot enumerate-and-commit
    // the issue to default while the materialization's read→write window is open.
    let releaseLockTx: () => void = () => {};
    const hold = new Promise<void>((resolve) => {
      releaseLockTx = resolve;
    });
    let siblingId = "";
    const lockTxPromise = asPrFixQueueClient(prisma).$transaction(async (tx) => {
      const lockedRow = (await tx.issue.findFirstLocked?.(REPO, ISSUE_NUMBER)) ?? null;
      const sibling = await tx.prFixQueueItem.create({
        data: {
          repo: REPO,
          pr: 2,
          issue: ISSUE_NUMBER,
          lane: "ESCALATED",
          type: "REVIEW_FEEDBACK",
          reason: "PR review: CHANGES_REQUESTED",
          feedback: ["fix"],
          evidenceKeys: [],
          status: "QUEUED",
          generation: 1,
          dispatchedGeneration: null,
          agentHandouts: [],
          claimant: "esc-agent",
          claimantSource: "lease",
        },
      });
      siblingId = sibling.id;
      await hold;
      return lockedRow;
    });

    // Let the share lock land, then run the demotion on a separate connection.
    // Without the share lock the demotion would commit here (enumerate existing
    // rows — sibling absent — flip the issue to default) and the sibling below
    // would strand as an escalation row on a demoted issue. With it, the demotion
    // blocks on the `FOR UPDATE` lock wait.
    await sleep(300);
    const demotionPromise = demoteEscalatedIssueForOpenPr(asPrFixQueueClient(prisma), settledInput());
    const raced = await Promise.race([
      demotionPromise.then(() => "committed" as const),
      sleep(750).then(() => "still-blocked" as const),
    ]);
    try {
      expect(raced, "the demotion must still be blocked by the materialization's FOR SHARE lock — if it committed, the escalation lane is not serialized against the demotion").toBe("still-blocked");
    } finally {
      releaseLockTx();
    }

    // The materialization commits its escalation read; the demotion then proceeds
    // and, enumerating under its `FOR UPDATE` lock, sees the committed sibling and
    // transfers it with the observed row — no stranded escalation row.
    const committed = await lockTxPromise;
    expect(committed?.currentLane, "the locked materialization read saw the issue still escalation-classified").toBe(ESCALATION_LANE_ID);
    expect(await demotionPromise).toMatchObject({ demoted: true });
    expect((await prisma.issue.findUnique({ where: { id: issue.id } }))?.currentLane).toBe(DEFAULT_LANE_ID);
    for (const id of [observed.id, siblingId]) {
      expect((await prisma.prFixQueueItem.findUnique({ where: { id } }))?.lane, "every linked escalation row follows the demoted issue to the default lane").toBe("NORMAL");
    }
  });

  it("enqueues a NEW linked sibling on the default lane AFTER the demotion committed (no stranded escalation row, second order)", async () => {
    await seedIssue();
    await seedEscalatedQueueRow("QUEUED");

    const demoted = await demoteEscalatedIssueForOpenPr(asPrFixQueueClient(prisma), settledInput());
    expect(demoted).toMatchObject({ demoted: true });

    // The issue is now on the default lane. A previously-unseen linked sibling PR
    // enqueues AFTER the demotion: its escalation re-read sees the default lane,
    // so the row materializes on the default lane rather than as a stranded
    // ESCALATED sibling the demotion would never revisit.
    const sibling = await enqueuePrFixItem(asPrFixQueueClient(prisma), {
      repo: REPO,
      pr: 2,
      lane: "NORMAL",
      type: "REVIEW_FEEDBACK",
      reason: "PR review: CHANGES_REQUESTED",
      feedback: "fix",
      evidenceKey: "review:sibling",
      issue: ISSUE_NUMBER,
    });
    expect(sibling.lane).toBe("NORMAL");
  });
});