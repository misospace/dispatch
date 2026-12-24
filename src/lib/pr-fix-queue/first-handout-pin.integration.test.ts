/**
 * The #1933 first-hand-out-only pin at the hand-out append, against a real
 * PostgreSQL.
 *
 * The review finding on PR #1934: the mocked "three pollers race one
 * generation" test in `next-task/route.test.ts` awaited the first GET before
 * starting the remaining two, so it exercised only an already-held row — not
 * competing issuance from the same initially-empty generation. The #1933 fix
 * makes a PR-fix generation carry exactly one live hand-out via the
 * conditional append in next-task's `issueHandout`:
 *
 *   updateMany({
 *     where: { ..., AND: [ ..., { agentHandouts: { isEmpty: true } }] },
 *     data: { agentHandouts: { push: [...] }, handoutReceipts: { push: [...] } },
 *   })
 *
 * A mocked suite can simulate this, but the guarantee is a DATABASE guarantee:
 * PostgreSQL evaluates the `isEmpty` pin atomically inside the conditional
 * UPDATE, so N concurrent pollers produce exactly one `count: 1` and N-1
 * `count: 0` — never two sibling writers whose extra receipt would strand the
 * conflict transfer (`rebase-transfer.ts` skips generations with
 * `receipts.length > 1`).
 *
 * Here three pollers fire the route's exact append shape concurrently against
 * one initially-empty row. Exactly one grant and one receipt must land.
 *
 * Opt-in via RUN_DB_INTEGRATION=1 (same gating as the other integration
 * tests). The database-integration CI job applies the migrations and opts in
 * explicitly.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { prisma } from "@/lib/prisma";
import type { PrFixType } from "@/types";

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

const REPO = "integration/first-handout-pin";

/** The #1933 append pin from next-task's `issueHandout` (route.ts:1162-1169). */
function appendWhere(id: string, generation: number, agentToken: string, lane: PrFixType) {
  return {
    id,
    generation,
    status: "QUEUED" as const,
    NOT: { agentHandouts: { has: agentToken } },
    OR: [{ type: lane }, { attemptType: lane }],
    AND: [
      { OR: [{ ciParkState: null }, { ciParkState: { not: "active" } }] },
      { agentHandouts: { isEmpty: true } },
    ],
  };
}

suite("First-hand-out-only pin at the hand-out append against a real PostgreSQL (#1933)", () => {
  beforeAll(() => {
    void prisma.$connect?.();
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  beforeEach(async () => {
    await prisma.prFixQueueItem.deleteMany({ where: { repo: REPO } });
  });

  it("three concurrent pollers racing one initially-empty generation produce exactly one grant and one receipt", async () => {
    const row = await prisma.prFixQueueItem.create({
      data: {
        repo: REPO,
        pr: 1,
        lane: "NORMAL",
        type: "REVIEW_FEEDBACK",
        reason: "PR review: CHANGES_REQUESTED",
        feedback: ["update tests"],
        evidenceKeys: ["ci:1"],
        status: "QUEUED",
        generation: 2,
        agentHandouts: [],
        handoutReceipts: [],
      },
    });
    expect(row.agentHandouts).toEqual([]);
    expect(row.handoutReceipts).toEqual([]);

    const agents = ["agent-a", "agent-b", "agent-c"];
    const generation = 2;

    // Fire all three pollers' appends concurrently. Each uses the route's
    // exact conditional-write shape: the `agentHandouts: { isEmpty: true }`
    // pin is evaluated atomically by PostgreSQL, so only the first UPDATE to
    // land sees an empty list and applies; the other two match zero rows.
    const results = await Promise.all(
      agents.map((agent, index) =>
        prisma.prFixQueueItem.updateMany({
          where: appendWhere(row.id, generation, `${agent}@${generation}`, "REVIEW_FEEDBACK"),
          data: {
            agentHandouts: { push: [`${agent}@${generation}`] },
            handoutReceipts: { push: [`hnd_race${index}@${agent}@${generation}`] },
            attemptType: "REVIEW_FEEDBACK",
          },
        }),
      ),
    );

    // Exactly one append landed; the other two were refused (count 0).
    const wins = results.filter((r) => r.count === 1);
    const losses = results.filter((r) => r.count === 0);
    expect(wins).toHaveLength(1);
    expect(losses).toHaveLength(2);

    // The row carries exactly one live hand-out and one receipt — no sibling
    // writer was created, which is the #1933 stranding shape the pin prevents.
    const after = await prisma.prFixQueueItem.findUnique({ where: { id: row.id } });
    expect(after?.agentHandouts).toHaveLength(1);
    expect(after?.handoutReceipts).toHaveLength(1);
    expect(after?.agentHandouts[0]).toMatch(/^agent-[abc]@2$/);
    expect(after?.handoutReceipts[0]).toMatch(/^hnd_race\d@agent-[abc]@2$/);
    expect(after?.attemptType).toBe("REVIEW_FEEDBACK");

    // A fourth poller racing the now-held generation is refused outright.
    const late = await prisma.prFixQueueItem.updateMany({
      where: appendWhere(row.id, generation, `agent-d@${generation}`, "REVIEW_FEEDBACK"),
      data: {
        agentHandouts: { push: [`agent-d@${generation}`] },
        handoutReceipts: { push: [`hnd_late@agent-d@${generation}`] },
      },
    });
    expect(late.count).toBe(0);
    const final = await prisma.prFixQueueItem.findUnique({ where: { id: row.id } });
    expect(final?.agentHandouts).toHaveLength(1);
    expect(final?.handoutReceipts).toHaveLength(1);
  });
});
