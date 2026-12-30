import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Prisma } from "@prisma/client";
import {
  evaluatePrFixHandoutOwnership,
  markPrFixItem,
  setPrFixClaimant,
  transferPrFixClaimant,
  wakeCooldownWaitAfterClaimantChange,
  type PrFixQueueClient,
} from "@/lib/pr-fix-queue";

vi.mock("../pr-fix-surfacing", () => ({
  surfacePrFixBlocked: vi.fn().mockResolvedValue({ labelApplied: false, commentPosted: false, errors: [] }),
  surfacePrFixParked: vi.fn().mockResolvedValue({ commentPosted: false, commentUpdated: false, skippedTerminal: false, errors: [] }),
  surfacePrFixRequeued: vi.fn().mockResolvedValue({ labelRemoved: false, commentUpdated: false, errors: [] }),
  surfacePrFixUnblocked: vi.fn().mockResolvedValue({ labelRemoved: false, commentUpdated: false, errors: [] }),
  extractUrlsFromText: vi.fn(() => []),
}));

vi.mock("../github-prs", () => ({
  fetchPullRequestMergeState: vi.fn(async () => ({ mergeableState: null, mergeable: null })),
  fetchPullRequestHeadSha: vi.fn(async () => null),
  fetchPullRequestState: vi.fn(async () => ({ state: null, mergedAt: null })),
  fetchPullRequestReviewWaitState: vi.fn(async () => null),
}));

type Row = {
  id: string;
  repo: string;
  issue: number;
  pr: number;
  status: string;
  generation: number;
  lane: string;
  type: string;
  attemptType: string | null;
  headSha: string | null;
  attemptHeadSha: string | null;
  author: string | null;
  claimant: string | null;
  claimantSource: string | null;
  retryAt: Date | null;
  externalWait: unknown;
  dispatchedGeneration: number | null;
  dispatchedAt: Date | null;
  postDispatchEvidenceKeys: string[];
  agentHandouts: string[];
  handoutAcks: string[];
  handoutAckTimes: string[];
  handoutReceipts: string[];
  externalWaitBy: string | null;
  outcome: string | null;
  decisionDetail: string | null;
};

const cooldownWait = {
  kind: "upstream_pr",
  ref: "org/deps#77",
  evidence: "upstream PR open, not merged",
  trigger: { kind: "cooldown_recheck" },
};

const mergedWait = {
  kind: "upstream_pr",
  ref: "org/deps#77",
  evidence: "upstream PR open, not merged",
  trigger: { kind: "merged" },
};

function makeRow(overrides: Partial<Row> = {}): Row {
  return {
    id: "pf1",
    repo: "org/repo",
    issue: 42,
    pr: 90,
    status: "WAITING_EXTERNAL",
    generation: 4,
    lane: "NORMAL",
    type: "OTHER",
    attemptType: null,
    headSha: "head-1",
    attemptHeadSha: "attempt-1",
    author: "bot",
    claimant: "rebase-bot",
    claimantSource: "agent-label",
    retryAt: new Date(Date.now() + 6 * 60 * 60 * 1000),
    externalWait: cooldownWait,
    dispatchedGeneration: 4,
    dispatchedAt: new Date(),
    postDispatchEvidenceKeys: ["evidence-1"],
    agentHandouts: ["worker@4"],
    handoutAcks: ["worker@4"],
    handoutAckTimes: ["2026-01-01T00:00:00.000Z"],
    handoutReceipts: ["receipt@4"],
    externalWaitBy: "worker",
    outcome: "waiting",
    decisionDetail: "cooldown",
    ...overrides,
  };
}

function valuesEqual(a: unknown, b: unknown): boolean {
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  return a === b;
}

function makeClient(initial: Row[]) {
  const rows = initial.map((row) => ({ ...row }));
  const history: Array<{ itemId: string; action: string; status?: string; lane?: string | null; note: string }> = [];
  const client: PrFixQueueClient = {
    issue: { findFirst: async () => null },
    prFixQueueItem: {
      findMany: async ({ where }: any = {}) =>
        rows.filter((row) =>
          Object.entries(where ?? {}).every(([key, expected]) => key in row && valuesEqual(row[key as keyof Row], expected)),
        ).map((row) => ({ ...row })),
      findUnique: async ({ where }: any) => {
        const row = where.id !== undefined
          ? rows.find((item) => item.id === where.id)
          : rows.find((item) => item.repo === where.repo_pr.repo && item.pr === where.repo_pr.pr);
        return row ? { ...row } : null;
      },
      create: async () => ({}),
      update: async () => ({}),
      updateMany: async ({ where, data }: any) => {
        const row = rows.find((item) =>
          Object.entries(where).every(([key, expected]) => key in item && valuesEqual(item[key as keyof Row], expected)),
        );
        if (!row) return { count: 0 };
        for (const [key, value] of Object.entries(data)) {
          if (key === "generation" && typeof value === "object" && value !== null && "increment" in value) {
            row.generation += (value as { increment: number }).increment;
          } else {
            (row as unknown as Record<string, unknown>)[key] = value;
          }
        }
        return { count: 1 };
      },
    },
    prFixHistory: {
      create: async ({ data }: any) => { history.push(data); return data; },
    },
    $transaction: async (fn) => fn(client),
  };
  return { client, rows, history };
}

function gate(row: Row) {
  return evaluatePrFixHandoutOwnership({
    id: row.id,
    repo: row.repo,
    pr: row.pr,
    generation: row.generation,
    lane: row.lane,
    issue: row.issue,
    author: row.author,
    claimant: row.claimant,
    claimantSource: row.claimantSource,
    fixType: row.attemptType ?? row.type ?? null,
  });
}

const wakeHistory = (history: Array<{ note?: string | null }>) => history.filter((entry) => entry.note?.includes("#1980"));

beforeEach(() => {
  vi.stubEnv("DISPATCH_PR_FIX_OWNERSHIP_MODE", "enforce");
  vi.stubEnv("DISPATCH_REBASE_AGENTS", "rebase-bot, rebase-bot-2");
  vi.stubEnv("DISPATCH_REBASE_DUAL_ROLE_AGENTS", "");
  vi.stubEnv("DISPATCH_PR_FIX_AGENTS", "fix-bot, rebase-bot, rebase-bot-2");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("#1980 claimant transfer wakes a cooldown wait", () => {
  it("wakes a cooldown wait when transfer flips the gate from refuse to eligible", async () => {
    const fake = makeClient([makeRow()]);
    expect(gate(fake.rows[0]).decision).toBe("refuse");

    const result = await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "fix-bot" });

    expect(result).toMatchObject({ updated: true, previousClaimant: "rebase-bot", previousSource: "agent-label" });
    expect(fake.rows[0]).toMatchObject({
      status: "QUEUED",
      generation: 5,
      claimant: "fix-bot",
      claimantSource: "operator",
      retryAt: null,
      dispatchedGeneration: null,
      dispatchedAt: null,
      postDispatchEvidenceKeys: [],
      agentHandouts: [],
      handoutAcks: [],
      handoutAckTimes: [],
      handoutReceipts: [],
      externalWaitBy: null,
      outcome: null,
      decisionDetail: null,
      attemptHeadSha: "head-1",
    });
    expect(fake.rows[0].externalWait).toBe(Prisma.DbNull);
    expect(gate(fake.rows[0]).decision).toBe("eligible");
    expect(wakeHistory(fake.history)).toHaveLength(1);
    expect(wakeHistory(fake.history)[0].note).toContain("#1980");
  });

  it("wakes a human-owned cooldown wait transferred to an eligible claimant", async () => {
    const fake = makeClient([makeRow({ claimant: "alice", claimantSource: "agent-label" })]);
    expect(gate(fake.rows[0]).decision).toBe("refuse");

    await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "fix-bot" });

    expect(fake.rows[0].status).toBe("QUEUED");
    expect(fake.rows[0].generation).toBe(5);
    expect(fake.rows[0].externalWait).toBe(Prisma.DbNull);
    expect(wakeHistory(fake.history)).toHaveLength(1);
  });

  it("wakes a cooldown wait stamped from a NULL claimant", async () => {
    const fake = makeClient([makeRow({ claimant: null, claimantSource: "missing" })]);

    const result = await setPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "fix-bot" });

    expect(result).toEqual({ updated: true });
    expect(fake.rows[0].status).toBe("QUEUED");
    expect(fake.rows[0].generation).toBe(5);
    expect(wakeHistory(fake.history)).toHaveLength(1);
  });

  it("refuses a late refusal at the old generation and leaves the woken row QUEUED", async () => {
    const fake = makeClient([makeRow()]);
    const stale = { ...fake.rows[0] };
    await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "fix-bot" });
    expect(fake.rows[0].status).toBe("QUEUED");

    const landed = await wakeCooldownWaitAfterClaimantChange(fake.client, stale);

    expect(landed).toBe(false);
    expect(fake.rows[0].status).toBe("QUEUED");
    expect(fake.rows[0].generation).toBe(5);
    expect(wakeHistory(fake.history)).toHaveLength(1);
  });

  it("no-ops the pinned wake write when the wait moved between the decision read and the write", async () => {
    const fake = makeClient([makeRow()]);
    const updateMany = fake.client.prFixQueueItem.updateMany;
    let moved = false;
    fake.client.prFixQueueItem.updateMany = async (args: any) => {
      if (!moved && args.where.status === "WAITING_EXTERNAL" && args.data.status === "QUEUED") {
        moved = true;
        Object.assign(fake.rows[0], { generation: 99, retryAt: new Date(Date.now() + 60 * 60 * 1000) });
      }
      return updateMany(args);
    };

    const result = await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "fix-bot" });

    expect(result.updated).toBe(true);
    expect(moved).toBe(true);
    expect(fake.rows[0]).toMatchObject({ status: "WAITING_EXTERNAL", generation: 99, claimant: "fix-bot" });
    expect(fake.rows[0].externalWait).toEqual(cooldownWait);
    expect(wakeHistory(fake.history)).toHaveLength(0);
  });

  it("is idempotent on a repeated transfer after the wake", async () => {
    const fake = makeClient([makeRow()]);
    await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "fix-bot" });
    expect(fake.rows[0].status).toBe("QUEUED");

    const second = await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "other-fix" });

    expect(second).toMatchObject({ updated: true });
    expect(fake.rows[0]).toMatchObject({ status: "QUEUED", generation: 5, claimant: "other-fix" });
    expect(wakeHistory(fake.history)).toHaveLength(1);
  });

  it("does not wake when the transfer still fails the gate", async () => {
    const fake = makeClient([makeRow()]);

    await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "rebase-bot-2" });

    expect(fake.rows[0]).toMatchObject({ status: "WAITING_EXTERNAL", generation: 4, claimant: "rebase-bot-2" });
    expect(fake.rows[0].externalWait).toEqual(cooldownWait);
    expect(wakeHistory(fake.history)).toHaveLength(0);
  });

  it("does not wake an unrelated cooldown whose gate was already eligible", async () => {
    const fake = makeClient([makeRow({ claimant: "fix-bot", claimantSource: "operator" })]);
    expect(gate(fake.rows[0]).decision).toBe("eligible");

    await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "other-fix" });

    expect(fake.rows[0]).toMatchObject({ status: "WAITING_EXTERNAL", generation: 4 });
    expect(fake.rows[0].externalWait).toEqual(cooldownWait);
    expect(wakeHistory(fake.history)).toHaveLength(0);
  });

  it("never wakes a live-predicate wait even when the gate transitions", async () => {
    const fake = makeClient([makeRow({ externalWait: mergedWait })]);
    expect(gate(fake.rows[0]).decision).toBe("refuse");

    await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "fix-bot" });

    expect(fake.rows[0]).toMatchObject({ status: "WAITING_EXTERNAL", generation: 4, claimant: "fix-bot" });
    expect(fake.rows[0].externalWait).toEqual(mergedWait);
    expect(wakeHistory(fake.history)).toHaveLength(0);
  });

  it("never wakes a service_ready wait", async () => {
    const serviceWait = { kind: "external_service", ref: "svc", evidence: "service down", trigger: { kind: "service_ready" } };
    const fake = makeClient([makeRow({ externalWait: serviceWait })]);

    await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "fix-bot" });

    expect(fake.rows[0]).toMatchObject({ status: "WAITING_EXTERNAL", generation: 4 });
    expect(fake.rows[0].externalWait).toEqual(serviceWait);
    expect(wakeHistory(fake.history)).toHaveLength(0);
  });

  it("never wakes a legacy unparseable wait", async () => {
    const fake = makeClient([makeRow({ externalWait: "legacy free-text wait" })]);

    await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "fix-bot" });

    expect(fake.rows[0]).toMatchObject({ status: "WAITING_EXTERNAL", generation: 4 });
    expect(fake.rows[0].externalWait).toBe("legacy free-text wait");
    expect(wakeHistory(fake.history)).toHaveLength(0);
  });

  it("never wakes a BLOCKED human hold", async () => {
    const fake = makeClient([makeRow({ status: "BLOCKED" })]);

    const result = await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "fix-bot" });

    expect(result.updated).toBe(true);
    expect(fake.rows[0]).toMatchObject({ status: "BLOCKED", generation: 4, claimant: "fix-bot" });
    expect(wakeHistory(fake.history)).toHaveLength(0);
  });

  it("does not wake when a stamp lands on an ineligible claimant", async () => {
    const fake = makeClient([makeRow({ claimant: null, claimantSource: "missing" })]);

    const result = await setPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "rebase-bot" });

    expect(result).toEqual({ updated: true });
    expect(fake.rows[0]).toMatchObject({ status: "WAITING_EXTERNAL", generation: 4, claimant: "rebase-bot" });
    expect(fake.rows[0].externalWait).toEqual(cooldownWait);
    expect(wakeHistory(fake.history)).toHaveLength(0);
  });

  it("wakes when a transfer from a NULL claimant resolves the mismatch", async () => {
    const fake = makeClient([makeRow({ claimant: null, claimantSource: "missing" })]);
    expect(gate(fake.rows[0]).decision).toBe("refuse");

    const result = await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "fix-bot" });

    expect(result).toMatchObject({ updated: true, previousClaimant: null });
    expect(fake.rows[0]).toMatchObject({ status: "QUEUED", generation: 5, claimant: "fix-bot" });
    expect(gate(fake.rows[0]).decision).toBe("eligible");
    expect(wakeHistory(fake.history)).toHaveLength(1);
  });

  it("fences a late refusal through the production settlement path", async () => {
    const fake = makeClient([makeRow()]);
    await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "fix-bot" });
    expect(fake.rows[0]).toMatchObject({ status: "QUEUED", generation: 5 });

    const late = await markPrFixItem(fake.client, {
      repo: "org/repo",
      pr: 90,
      status: "WAITING_EXTERNAL",
      expectedGeneration: 4,
      externalWait: cooldownWait,
    });

    expect(late).toEqual({ mutated: false, reason: "generation-mismatch" });
    expect(fake.rows[0]).toMatchObject({ status: "QUEUED", generation: 5 });
    expect(wakeHistory(fake.history)).toHaveLength(1);
  });

  it("no-ops the wake when a second claimant write lands between the evaluation and the wake write", async () => {
    const fake = makeClient([makeRow()]);
    const updateMany = fake.client.prFixQueueItem.updateMany;
    let raced = false;
    fake.client.prFixQueueItem.updateMany = async (args: any) => {
      if (!raced && args.where.status === "WAITING_EXTERNAL" && args.data.status === "QUEUED") {
        raced = true;
        Object.assign(fake.rows[0], { claimant: "rebase-bot-2", claimantSource: "operator" });
      }
      return updateMany(args);
    };

    const result = await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "fix-bot" });

    expect(result.updated).toBe(true);
    expect(raced).toBe(true);
    expect(fake.rows[0]).toMatchObject({ status: "WAITING_EXTERNAL", generation: 4, claimant: "rebase-bot-2" });
    expect(fake.rows[0].externalWait).toEqual(cooldownWait);
    expect(wakeHistory(fake.history)).toHaveLength(0);
  });

  it("wakes exactly once per resolved mismatch across repeated refuse-eligible cycles", async () => {
    const fake = makeClient([makeRow()]);
    await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "fix-bot" });
    expect(fake.rows[0]).toMatchObject({ status: "QUEUED", generation: 5 });

    const rewaited = await markPrFixItem(fake.client, {
      repo: "org/repo",
      pr: 90,
      status: "WAITING_EXTERNAL",
      expectedGeneration: 5,
      externalWait: cooldownWait,
    });
    expect(rewaited.mutated).toBe(true);
    expect(fake.rows[0]).toMatchObject({ status: "WAITING_EXTERNAL", generation: 5 });

    await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "rebase-bot-2" });
    expect(fake.rows[0]).toMatchObject({ status: "WAITING_EXTERNAL", generation: 5, claimant: "rebase-bot-2" });
    expect(wakeHistory(fake.history)).toHaveLength(1);

    await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "fix-bot" });
    expect(fake.rows[0]).toMatchObject({ status: "QUEUED", generation: 6, claimant: "fix-bot" });
    expect(wakeHistory(fake.history)).toHaveLength(2);
  });

  it("keeps the claimant commit and the wait when the wake write fails", async () => {
    const fake = makeClient([makeRow()]);
    const updateMany = fake.client.prFixQueueItem.updateMany;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    fake.client.prFixQueueItem.updateMany = async (args: any) => {
      if (args.where.status === "WAITING_EXTERNAL" && args.data.status === "QUEUED") {
        throw new Error("simulated wake write failure");
      }
      return updateMany(args);
    };

    const result = await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "fix-bot" });

    expect(result.updated).toBe(true);
    expect(warn).toHaveBeenCalled();
    expect(fake.rows[0]).toMatchObject({ status: "WAITING_EXTERNAL", generation: 4, claimant: "fix-bot" });
    expect(fake.rows[0].externalWait).toEqual(cooldownWait);
    expect(wakeHistory(fake.history)).toHaveLength(0);
    warn.mockRestore();
  });

  it("leaves exactly one dispatchable QUEUED row with eligible ownership after the wake", async () => {
    const fake = makeClient([makeRow()]);
    await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "fix-bot" });

    const queued = await fake.client.prFixQueueItem.findMany({ where: { status: "QUEUED" } });

    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({ id: "pf1", generation: 5, claimant: "fix-bot" });
    expect(gate(queued[0] as Row).decision).toBe("eligible");
    expect(wakeHistory(fake.history)).toHaveLength(1);
  });

  it("does not log a refusal for the internal previous-pair evaluation", async () => {
    const fake = makeClient([makeRow()]);
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);

    await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "fix-bot" });

    expect(info).not.toHaveBeenCalled();
    expect(fake.rows[0].status).toBe("QUEUED");
    info.mockRestore();
  });
});
