import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  evaluatePrFixHandoutOwnership,
  markPrFixItem,
  setPrFixClaimant,
  transferPrFixClaimant,
  type PrFixQueueClient,
} from "@/lib/pr-fix-queue";
import { legacyWaitTimeRefusal } from "./handout-ownership";
import { wakeCooldownWaitAfterClaimantChange } from "@/lib/pr-fix-queue/external-wait";
import { fetchPullRequestState } from "../github-prs";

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
  dispatchedClaimant: string | null;
  dispatchedClaimantSource: string | null;
  disposedAt: Date | null;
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
    dispatchedClaimant: null,
    dispatchedClaimantSource: null,
    disposedAt: null,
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

/** A QUEUED row with no dispatch at any generation — the only shape a
 * stale-refusal fence may bump (a live dispatch must be preserved). */
const noDispatch = {
  dispatchedGeneration: null,
  dispatchedAt: null,
  agentHandouts: [],
  handoutReceipts: [],
  handoutAcks: [],
  handoutAckTimes: [],
  postDispatchEvidenceKeys: [],
};

const markedCooldownWait = {
  kind: "external_service",
  ref: "claimant-lane",
  evidence: "hand-out declined: claimant belongs to another lane",
  trigger: { kind: "cooldown_recheck" },
  ownershipRefusal: "rebase-executor-claimant",
};

function valuesEqual(a: unknown, b: unknown): boolean {
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  return a === b;
}

function makeClient(initial: Row[]) {
  const rows = initial.map((row) => ({ ...row }));
  const history: Array<{ itemId: string; action: string; status?: string; lane?: string | null; note: string; at?: Date }> = [];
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
          Object.entries(where).every(([key, expected]) => key in item && valuesEqual(
            item[key as keyof Row],
            // Prisma scalar-list pins use `{ equals: [...] }`; the fake must
            // unwrap them exactly as the real client would interpret them.
            expected !== null && typeof expected === "object" && !Array.isArray(expected) && !(expected instanceof Date) && "equals" in expected
              ? expected.equals
              : expected,
          )),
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
      create: async ({ data }: any) => { const entry = { ...data, at: new Date() }; history.push(entry); return entry; },
      findMany: async ({ where, orderBy, take }: any = {}) => {
        let matched = history.filter((entry) => !where?.itemId || entry.itemId === where.itemId);
        // Mirror Prisma's `at: { gt }` so earliest-entry proofs are not
        // masked by insertion order alone.
        if (where?.at?.gt instanceof Date) {
          const cutoff = where.at.gt.getTime();
          matched = matched.filter((entry) => entry.at instanceof Date && entry.at.getTime() > cutoff);
        }
        const specs = Array.isArray(orderBy) ? orderBy : orderBy ? [orderBy] : [];
        // Break `at` ties by insertion order (later insertions are later
        // writes): the fake stamps history with millisecond `new Date()`,
        // so rapid successive writes can share a timestamp, and a plain
        // stable sort would return them in insertion order even for
        // `desc` scans, hiding the most recent entry behind earlier ones.
        // Single chained comparator over the specs in order, like Prisma's
        // multi-key orderBy: later keys break ties of earlier ones, and
        // insertion order (later insertions are later writes) breaks
        // remaining ties — the fake stamps history with millisecond
        // `new Date()`, so rapid successive writes can share a timestamp.
        const decorated = matched.map((entry, idx) => ({ entry, idx }));
        decorated.sort((a: any, b: any) => {
          for (const spec of specs) {
            const [key, dir] = Object.entries(spec)[0] ?? [];
            if (!key || !dir) continue;
            const av = a.entry[key] instanceof Date ? a.entry[key].getTime() : a.entry[key];
            const bv = b.entry[key] instanceof Date ? b.entry[key].getTime() : b.entry[key];
            const cmp = av < bv ? -1 : av > bv ? 1 : 0;
            if (cmp !== 0) return dir === "desc" ? -cmp : cmp;
          }
          const lastDir = specs.length > 0 ? Object.values(specs[specs.length - 1])[0] : "asc";
          return lastDir === "desc" ? b.idx - a.idx : a.idx - b.idx;
        });
        const ordered = decorated.map((decoratedEntry) => decoratedEntry.entry);
        return typeof take === "number" ? ordered.slice(0, take) : ordered;
      },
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

/** Report the upstream PR merged so a forge-checkable wait's live
 * predicate evaluates `satisfied` at wake (the module mock defaults to
 * `state: null`, which evaluates `unknown` and preserves the wait). */
function satisfyUpstreamPrPredicate() {
  vi.mocked(fetchPullRequestState).mockResolvedValue({ state: "merged", mergedAt: "2026-12-30T00:00:00.000Z" });
}

const fenceHistory = (history: Array<{ note?: string | null }>) => history.filter((entry) => entry.note?.includes("#1980"));

beforeEach(() => {
  vi.stubEnv("DISPATCH_PR_FIX_OWNERSHIP_MODE", "enforce");
  vi.stubEnv("DISPATCH_REBASE_AGENTS", "rebase-bot, rebase-bot-2");
  vi.stubEnv("DISPATCH_REBASE_DUAL_ROLE_AGENTS", "");
  vi.stubEnv("DISPATCH_PR_FIX_AGENTS", "fix-bot, rebase-bot, rebase-bot-2");
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.mocked(fetchPullRequestState).mockImplementation(async () => ({ state: null, mergedAt: null }));
});

describe("#1980 claimant transfer preserves waits and fences stale refusals", () => {
  it("preserves an unrelated upstream-PR cooldown when transfer flips the gate from refuse to eligible", async () => {
    const fake = makeClient([makeRow()]);
    expect(gate(fake.rows[0]).decision).toBe("refuse");

    const result = await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "fix-bot" });

    expect(result).toMatchObject({ updated: true, previousClaimant: "rebase-bot", previousSource: "agent-label" });
    expect(fake.rows[0]).toMatchObject({
      status: "WAITING_EXTERNAL",
      generation: 4,
      claimant: "fix-bot",
      claimantSource: "operator",
    });
    expect(fake.rows[0].externalWait).toEqual(cooldownWait);
    expect(fenceHistory(fake.history)).toHaveLength(0);
    expect(gate(fake.rows[0]).decision).toBe("eligible");
  });

  it("preserves a human-owned cooldown wait transferred to an eligible claimant", async () => {
    const fake = makeClient([makeRow({ claimant: "alice", claimantSource: "agent-label" })]);
    expect(gate(fake.rows[0]).decision).toBe("refuse");

    await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "fix-bot" });

    expect(fake.rows[0]).toMatchObject({ status: "WAITING_EXTERNAL", generation: 4, claimant: "fix-bot" });
    expect(fake.rows[0].externalWait).toEqual(cooldownWait);
    expect(fenceHistory(fake.history)).toHaveLength(0);
  });

  it("preserves a cooldown wait stamped from a NULL claimant", async () => {
    const fake = makeClient([makeRow({ claimant: null, claimantSource: "missing" })]);

    const result = await setPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "fix-bot" });

    expect(result).toEqual({ updated: true });
    expect(fake.rows[0]).toMatchObject({ status: "WAITING_EXTERNAL", generation: 4, claimant: "fix-bot" });
    expect(fake.rows[0].externalWait).toEqual(cooldownWait);
    expect(fenceHistory(fake.history)).toHaveLength(0);
  });

  describe("legacy unmarked waits (#1980 history provenance)", () => {
    const waitAt = new Date("2026-12-30T10:00:00.000Z");
    const unmarkedService = { ...markedCooldownWait };
    delete (unmarkedService as { ownershipRefusal?: string }).ownershipRefusal;
    const seedHistory = (fake: ReturnType<typeof makeClient>, note: string, at: string, id: string) => {
      fake.history.push({ itemId: "pf1", action: "mark", note, at: new Date(at) } as any);
    };

    it("wakes a legacy forge-checkable wait whose pre-wait claimant-write history proves a refused wait-time pair", async () => {
      // `upstream_pr` re-verifies its live predicate (merged) at wake, so the
      // history proof may earn the marker; the mocked forge read reports the
      // PR merged.
      satisfyUpstreamPrPredicate();
      const fake = makeClient([makeRow({ externalWait: cooldownWait, disposedAt: waitAt })]);
      seedHistory(fake, '#1695 operator claimant transfer: rebase-bot-2 (provenance "agent-label") -> rebase-bot (provenance "operator").', "2026-12-30T09:00:00.000Z", "h1");

      const result = await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "fix-bot" });

      expect(result).toMatchObject({ updated: true });
      expect(fake.rows[0]).toMatchObject({ status: "QUEUED", generation: 5, claimant: "fix-bot" });
    });

    it("wakes a legacy forge-checkable wait when the first post-wait claimant write proves the wait-time pair refused", async () => {
      satisfyUpstreamPrPredicate();
      const fake = makeClient([makeRow({ externalWait: cooldownWait, disposedAt: waitAt, claimant: "human-alice", claimantSource: "operator" })]);
      seedHistory(fake, '#1695 operator claimant transfer: rebase-bot (provenance "agent-label") -> human-alice (provenance "operator").', "2026-12-30T11:00:00.000Z", "h1");

      await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "fix-bot" });

      expect(fake.rows[0]).toMatchObject({ status: "QUEUED", generation: 5 });
    });

    it("preserves a legacy wait whose wait-time pair was eligible", async () => {
      const fake = makeClient([makeRow({ externalWait: unmarkedService, disposedAt: waitAt })]);
      seedHistory(fake, '#1695 operator claimant transfer: alice (provenance "agent-label") -> fix-bot (provenance "operator").', "2026-12-30T09:00:00.000Z", "h1");

      await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "fix-bot" });

      expect(fake.rows[0]).toMatchObject({ status: "WAITING_EXTERNAL", generation: 4, externalWait: unmarkedService });
    });

    it("preserves a legacy external_service wait when the triggering transfer is the only claimant-write history", async () => {
      // The fixture carries dispatch evidence at the current generation
      // (dispatchedGeneration 4, handouts/receipts/acks for generation
      // 4), so the first-witness proof fails on dispatch evidence: an
      // eligible dispatch may have produced a genuine cooldown. No
      // anchored proof exists either, so the transfer's previous pair
      // alone must not wake the cooldown.
      const fake = makeClient([makeRow({ externalWait: unmarkedService, disposedAt: waitAt })]);

      await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "fix-bot" });

      expect(fake.rows[0]).toMatchObject({ status: "WAITING_EXTERNAL", generation: 4, externalWait: unmarkedService });
    });

    it("never wakes a legacy external_service wait on a repeated transfer when no earlier claimant-write history exists", async () => {
      // The fixture carries dispatch evidence at the current generation
      // (dispatchedGeneration 4, handouts/receipts/acks for generation
      // 4) throughout, so the first-witness proof fails on dispatch
      // evidence on both transfers: the earliest entry's refused
      // previous pair would otherwise wake a genuine service cooldown
      // on the repeat, when that entry becomes the post-wait witness.
      const fake = makeClient([makeRow({ externalWait: unmarkedService, disposedAt: waitAt })]);

      await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "fix-bot" });
      expect(fake.rows[0]).toMatchObject({ status: "WAITING_EXTERNAL", generation: 4, externalWait: unmarkedService });

      await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "other-fix" });
      expect(fake.rows[0]).toMatchObject({ status: "WAITING_EXTERNAL", generation: 4, externalWait: unmarkedService });
      expect(fenceHistory(fake.history)).toHaveLength(0);
    });

    it("wakes a legacy external_service wait on a first transfer when no dispatch evidence survives at the current generation", async () => {
      // No dispatch evidence (as a real post-wait row has) and no seeded
      // history: the triggering transfer is the earliest claimant-write
      // entry and the first entry after the wait, its previous pair
      // refused, so the first-witness proof earns the wake.
      const fake = makeClient([makeRow({ externalWait: unmarkedService, disposedAt: waitAt, ...noDispatch })]);

      const result = await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "fix-bot" });

      expect(result).toMatchObject({ updated: true });
      expect(fake.rows[0]).toMatchObject({ status: "QUEUED", generation: 5, claimant: "fix-bot" });
    });

    it("preserves a legacy external_service wait whose first witness note records no parseable next pair", async () => {
      const fake = makeClient([makeRow({ externalWait: unmarkedService, disposedAt: waitAt, ...noDispatch })]);
      seedHistory(fake, '#1695 operator claimant transfer: rebase-bot (provenance "agent-label") -> garbage', "2026-12-30T11:00:00.000Z", "h1");

      await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "fix-bot" });

      expect(fake.rows[0]).toMatchObject({ status: "WAITING_EXTERNAL", generation: 4, externalWait: unmarkedService });
    });

    it("preserves a legacy external_service wait when a pre-witness prose claimant transition changed the pair", async () => {
      const fake = makeClient([makeRow({ externalWait: unmarkedService, disposedAt: waitAt, ...noDispatch })]);
      seedHistory(fake, ' Claimant transition: rebase-bot (provenance "agent-label") -> fix-bot (provenance "operator"): a rebase-executor claimant cannot own ordinary fix work (#1615).', "2026-12-30T09:00:00.000Z", "h1");

      await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "fix-bot" });

      expect(fake.rows[0]).toMatchObject({ status: "WAITING_EXTERNAL", generation: 4, externalWait: unmarkedService });
    });

    it("preserves a legacy external_service wait when a pre-wait escalation-demotion prose transition put an eligible pair in effect", async () => {
      // Anchored refused pairs (rebase-bot-2 -> rebase-bot, both refused)
      // alone would wake, but the pre-wait demotion prose transition to
      // the eligible fix-bot is unaccounted by the claimant-write parsers:
      // a dispatch during that window could have recorded a genuine
      // cooldown, so the proof fails closed.
      const fake = makeClient([makeRow({ externalWait: unmarkedService, disposedAt: waitAt })]);
      seedHistory(fake, '#1695 operator claimant transfer: rebase-bot-2 (provenance "agent-label") -> rebase-bot (provenance "operator").', "2026-12-30T09:00:00.000Z", "h1");
      seedHistory(fake, '#1713 demotion: org/repo#90 design settled on an open, non-draft, published PR. Escalation lane -> default; claimant rebase-bot (provenance "agent-label") -> fix-bot (provenance "operator"). Linked issue #42 re-classified frontier -> default.', "2026-12-30T09:30:00.000Z", "h2");

      await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "fix-bot" });

      expect(fake.rows[0]).toMatchObject({ status: "WAITING_EXTERNAL", generation: 4, externalWait: unmarkedService });
    });

    it("fails the legacy proof closed when a prose transition intervenes before the first post-wait claimant write", async () => {
      // No pre-wait anchor: the first post-wait claimant write reports
      // rebase-bot as its previous pair, but a prose transition changed
      // the pair from the eligible fix-bot to rebase-bot before that
      // write, so the wait-time pair was eligible, not refused.
      const fake = makeClient([makeRow({ externalWait: unmarkedService, disposedAt: waitAt, claimant: "rebase-bot-2", claimantSource: "agent-label" })]);
      seedHistory(fake, ' Claimant transition: fix-bot (provenance "operator") -> rebase-bot (provenance "agent-label"): a rebase-executor claimant cannot own ordinary fix work (#1615).', "2026-12-30T11:00:00.000Z", "h1");
      seedHistory(fake, '#1695 operator claimant transfer: rebase-bot (provenance "agent-label") -> rebase-bot-2 (provenance "agent-label").', "2026-12-30T12:00:00.000Z", "h2");

      expect(await legacyWaitTimeRefusal(fake.client, fake.rows[0])).toBeNull();
    });

    it("still proves a refused wait-time pair when a prose transition follows the first post-wait claimant write", async () => {
      const fake = makeClient([makeRow({ externalWait: unmarkedService, disposedAt: waitAt, claimant: "rebase-bot-2", claimantSource: "agent-label" })]);
      seedHistory(fake, '#1695 operator claimant transfer: rebase-bot (provenance "agent-label") -> rebase-bot-2 (provenance "agent-label").', "2026-12-30T11:00:00.000Z", "h1");
      seedHistory(fake, ' Claimant transition: rebase-bot-2 (provenance "agent-label") -> fix-bot (provenance "operator"): a rebase-executor claimant cannot own ordinary fix work (#1615).', "2026-12-30T12:00:00.000Z", "h2");

      expect(await legacyWaitTimeRefusal(fake.client, fake.rows[0])).toBe("rebase-executor-claimant");
    });

    it("preserves a legacy external_service wait when a pre-wait claimant backfill put an eligible pair in effect", async () => {
      // The clear's next pair (NULL) refuses, but the pre-wait backfill's
      // next pair (fix-bot) is eligible: the backfill note is part of the
      // claimant-write family and its pairs must be checked.
      const fake = makeClient([makeRow({ externalWait: unmarkedService, disposedAt: waitAt, claimant: "fix-bot", claimantSource: "operator" })]);
      seedHistory(fake, '#1695 operator claimant clear: rebase-bot (provenance "agent-label") -> (unset).', "2026-12-30T09:00:00.000Z", "h1");
      seedHistory(fake, '#1569 claimant backfill: (unset) -> fix-bot (provenance "operator").', "2026-12-30T09:30:00.000Z", "h2");

      await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "other-fix" });

      expect(fake.rows[0]).toMatchObject({ status: "WAITING_EXTERNAL", generation: 4, externalWait: unmarkedService });
    });

    it("fails the legacy proof closed when a prose transition shares the first post-wait claimant write's timestamp", async () => {
      // Same `at`: (at, id) ordering cannot prove the claimant write
      // preceded the prose transition, so the witness is untrusted.
      const fake = makeClient([makeRow({ externalWait: unmarkedService, disposedAt: waitAt, claimant: "rebase-bot-2", claimantSource: "agent-label" })]);
      seedHistory(fake, '#1695 operator claimant transfer: rebase-bot (provenance "agent-label") -> rebase-bot-2 (provenance "agent-label").', "2026-12-30T11:00:00.000Z", "h1");
      seedHistory(fake, ' Claimant transition: fix-bot (provenance "operator") -> rebase-bot (provenance "agent-label"): a rebase-executor claimant cannot own ordinary fix work (#1615).', "2026-12-30T11:00:00.000Z", "h2");

      expect(await legacyWaitTimeRefusal(fake.client, fake.rows[0])).toBeNull();
    });

    it("fails the first-witness proof closed when a prose transition shares the first claimant write's timestamp", async () => {
      const fake = makeClient([makeRow({ externalWait: unmarkedService, disposedAt: waitAt, claimant: "human-alice", claimantSource: "operator", ...noDispatch })]);
      seedHistory(fake, '#1695 operator claimant transfer: rebase-bot (provenance "agent-label") -> human-alice (provenance "operator").', "2026-12-30T11:00:00.000Z", "h1");
      seedHistory(fake, ' Claimant transition: fix-bot (provenance "operator") -> rebase-bot (provenance "agent-label"): a rebase-executor claimant cannot own ordinary fix work (#1615).', "2026-12-30T11:00:00.000Z", "h2");

      expect(await legacyWaitTimeRefusal(fake.client, fake.rows[0], { allowFirstWitness: true, requirePreWaitAnchor: true })).toBeNull();
    });

    it("preserves a legacy external_service wait with no dispatch when a pre-wait claimant write put an eligible pair in effect", async () => {
      // An eligible window before the wait leaves a pre-wait entry, so
      // the first-witness proof fails on the no-pre-wait rule and the
      // anchored proof fails on the eligible next pair.
      const fake = makeClient([makeRow({ externalWait: unmarkedService, disposedAt: waitAt, ...noDispatch })]);
      seedHistory(fake, '#1695 operator claimant transfer: rebase-bot (provenance "agent-label") -> fix-bot (provenance "operator").', "2026-12-30T09:00:00.000Z", "h1");

      await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "fix-bot" });

      expect(fake.rows[0]).toMatchObject({ status: "WAITING_EXTERNAL", generation: 4, externalWait: unmarkedService });
    });

    it("does not double-wake a legacy external_service wait on a second transfer after the first-witness wake", async () => {
      const fake = makeClient([makeRow({ externalWait: unmarkedService, disposedAt: waitAt, ...noDispatch })]);

      await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "fix-bot" });
      expect(fake.rows[0]).toMatchObject({ status: "QUEUED", generation: 5, claimant: "fix-bot" });

      await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "other-fix" });

      expect(fake.rows[0]).toMatchObject({ status: "QUEUED", generation: 5, claimant: "other-fix" });
      expect(fenceHistory(fake.history)).toHaveLength(1);
    });

    it("wakes a legacy external_service wait when pre-wait history anchors a refused wait-time pair", async () => {
      // A claimant write before the wait durably records every pair in
      // effect then as refused, so no dispatch was possible and the wait
      // is a refusal artifact: the anchored proof earns the marker even
      // though `external_service` has no live predicate to re-verify.
      const fake = makeClient([makeRow({ externalWait: unmarkedService, disposedAt: waitAt })]);
      seedHistory(fake, '#1695 operator claimant transfer: rebase-bot-2 (provenance "agent-label") -> rebase-bot (provenance "operator").', "2026-12-30T09:00:00.000Z", "h1");

      const result = await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "fix-bot" });

      expect(result).toMatchObject({ updated: true });
      expect(fake.rows[0]).toMatchObject({ status: "QUEUED", generation: 5, claimant: "fix-bot" });
    });

    it("does not exclude a pre-wait triggering entry whose next pair was eligible at the wait", async () => {
      const fake = makeClient([makeRow({ externalWait: unmarkedService, disposedAt: waitAt, claimant: "fix-bot", claimantSource: "operator" })]);
      fake.history.push(
        {
          itemId: "pf1",
          action: "mark",
          note: '#1695 operator claimant transfer: rebase-bot-2 (provenance "agent-label") -> rebase-bot (provenance "agent-label").',
          at: new Date("2026-12-30T08:00:00.000Z"),
        } as any,
        {
          itemId: "pf1",
          action: "mark",
          note: '#1695 operator claimant transfer: rebase-bot (provenance "agent-label") -> fix-bot (provenance "operator").',
          at: new Date("2026-12-30T09:00:00.000Z"),
        } as any,
      );

      const refusal = await legacyWaitTimeRefusal(fake.client, fake.rows[0], {
        triggeringEntry: { previousClaimant: "rebase-bot", previousSource: "agent-label" },
      });
      expect(refusal).toBeNull();
    });

    it("proves a refused wait-time pair from the triggering entry only when it is included", async () => {
      const fake = makeClient([makeRow({ externalWait: unmarkedService, disposedAt: waitAt, claimant: "fix-bot", claimantSource: "operator" })]);
      fake.history.push({
        itemId: "pf1",
        action: "mark",
        note: '#1695 operator claimant transfer: rebase-bot (provenance "agent-label") -> fix-bot (provenance "operator").',
        at: new Date("2026-12-30T11:00:00.000Z"),
      } as any);

      const excluded = await legacyWaitTimeRefusal(fake.client, fake.rows[0], {
        triggeringEntry: { previousClaimant: "rebase-bot", previousSource: "agent-label" },
      });
      expect(excluded).toBeNull();
      const included = await legacyWaitTimeRefusal(fake.client, fake.rows[0], {
        triggeringEntry: { previousClaimant: "rebase-bot", previousSource: "agent-label" },
        includeTriggeringEntry: true,
      });
      expect(included).toBe("rebase-executor-claimant");
    });

    it("preserves a legacy wait when the triggering transfer's previous pair was eligible", async () => {
      const fake = makeClient([makeRow({ externalWait: unmarkedService, disposedAt: waitAt, claimant: "fix-bot", claimantSource: "operator" })]);

      await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "other-fix" });

      expect(fake.rows[0]).toMatchObject({ status: "WAITING_EXTERNAL", generation: 4, externalWait: unmarkedService });
    });

    it("preserves a legacy wait written after the triggering transfer, under the eligible pair it established", async () => {
      const fake = makeClient([makeRow({ externalWait: unmarkedService, disposedAt: new Date("2030-01-01T00:00:00.000Z") })]);

      await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "fix-bot" });

      expect(fake.rows[0]).toMatchObject({ status: "WAITING_EXTERNAL", generation: 4, externalWait: unmarkedService });
    });

    it("preserves a legacy wait whose only claimant-write note is unrecoverable", async () => {
      const fake = makeClient([makeRow({ externalWait: unmarkedService, disposedAt: waitAt })]);
      seedHistory(fake, "#1695 operator claimant transfer: garbage", "2026-12-30T11:00:00.000Z", "h1");

      await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "fix-bot" });

      expect(fake.rows[0]).toMatchObject({ status: "WAITING_EXTERNAL", generation: 4 });
    });

    it("preserves a legacy wait when an eligible pair intervened between refused pairs before the wait", async () => {
      // History: refused → eligible → refused before the wait. The wait
      // was written at disposedAt when the pair was refused (rebase-bot-2),
      // but the dispatch happened during the eligible window (fix-bot was
      // claimant between the two writes), so this is a genuine
      // external_service cooldown — not an ownership refusal. The proof
      // must check the intervening eligible pair and fail closed.
      const fake = makeClient([makeRow({ externalWait: unmarkedService, disposedAt: waitAt, claimant: "rebase-bot-2", claimantSource: "agent-label" })]);
      seedHistory(fake, '#1695 operator claimant transfer: rebase-bot (provenance "agent-label") -> fix-bot (provenance "operator").', "2026-12-30T09:00:00.000Z", "h1");
      seedHistory(fake, '#1695 operator claimant transfer: fix-bot (provenance "operator") -> rebase-bot-2 (provenance "agent-label").', "2026-12-30T09:30:00.000Z", "h2");

      await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "fix-bot" });

      expect(fake.rows[0]).toMatchObject({ status: "WAITING_EXTERNAL", generation: 4, externalWait: unmarkedService });
    });

    it("preserves a legacy wait when an eligible dispatch window sits beyond the first 200 history entries", async () => {
      // An old, busy row: exactly 200 entries precede the decisive claimant
      // writes, so a bounded scan of the oldest entries sees only the
      // refused pair from c1 and would wrongly wake a genuine cooldown from
      // the eligible window (fix-bot, 08:30-08:45). The complete scan must
      // see a1/b1 and fail the proof closed.
      const fake = makeClient([makeRow({ externalWait: unmarkedService, disposedAt: waitAt, claimant: "rebase-bot-2", claimantSource: "agent-label" })]);
      for (let i = 0; i < 150; i++) seedHistory(fake, `filler ${i}`, new Date(Date.UTC(2026, 11, 30, 0, i)).toISOString(), `f${i}`);
      seedHistory(fake, '#1695 operator claimant transfer: rebase-bot (provenance "agent-label") -> rebase-bot-2 (provenance "agent-label").', "2026-12-30T03:00:00.000Z", "c1");
      for (let i = 0; i < 49; i++) seedHistory(fake, `filler-b ${i}`, new Date(Date.UTC(2026, 11, 30, 3, i + 1)).toISOString(), `g${i}`);
      seedHistory(fake, '#1695 operator claimant transfer: rebase-bot-2 (provenance "agent-label") -> fix-bot (provenance "operator").', "2026-12-30T08:30:00.000Z", "a1");
      seedHistory(fake, '#1695 operator claimant transfer: fix-bot (provenance "operator") -> rebase-bot-2 (provenance "agent-label").', "2026-12-30T08:45:00.000Z", "b1");

      await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "fix-bot" });

      expect(fake.rows[0]).toMatchObject({ status: "WAITING_EXTERNAL", generation: 4, externalWait: unmarkedService });
    });

    it("wakes a legacy forge-checkable wait when every pair beyond the first 200 history entries also refuses", async () => {
      // Same old, busy row shape, but the claimant writes past entry 200
      // never put an eligible pair in effect: the complete proof still
      // earns the wake instead of over-preserving the wait. `upstream_pr`
      // re-verifies its live predicate (merged) at wake.
      satisfyUpstreamPrPredicate();
      const fake = makeClient([makeRow({ externalWait: cooldownWait, disposedAt: waitAt, claimant: "rebase-bot-2", claimantSource: "agent-label" })]);
      for (let i = 0; i < 150; i++) seedHistory(fake, `filler ${i}`, new Date(Date.UTC(2026, 11, 30, 0, i)).toISOString(), `f${i}`);
      seedHistory(fake, '#1695 operator claimant transfer: rebase-bot (provenance "agent-label") -> rebase-bot-2 (provenance "agent-label").', "2026-12-30T03:00:00.000Z", "c1");
      for (let i = 0; i < 49; i++) seedHistory(fake, `filler-b ${i}`, new Date(Date.UTC(2026, 11, 30, 3, i + 1)).toISOString(), `g${i}`);
      seedHistory(fake, '#1695 operator claimant transfer: rebase-bot-2 (provenance "agent-label") -> rebase-bot (provenance "agent-label").', "2026-12-30T08:30:00.000Z", "a1");
      seedHistory(fake, '#1695 operator claimant transfer: rebase-bot (provenance "agent-label") -> rebase-bot-2 (provenance "agent-label").', "2026-12-30T08:45:00.000Z", "b1");

      await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "fix-bot" });

      expect(fake.rows[0]).toMatchObject({ status: "QUEUED", generation: 5, claimant: "fix-bot" });
    });

    it("wakes a legacy forge-checkable wait when the first post-wait claimant write sits beyond the first 200 history entries", async () => {
      // The wait-time pair is proven by the first post-wait claimant write
      // (p1), but 250 later entries push it past a bounded oldest-first
      // scan: the complete scan still recovers the stranded wait.
      // `upstream_pr` re-verifies its live predicate (merged) at wake.
      satisfyUpstreamPrPredicate();
      const fake = makeClient([makeRow({ externalWait: cooldownWait, disposedAt: waitAt, claimant: "human-alice", claimantSource: "operator" })]);
      for (let i = 0; i < 250; i++) seedHistory(fake, `filler ${i}`, new Date(Date.UTC(2026, 11, 30, 11, i)).toISOString(), `f${i}`);
      seedHistory(fake, '#1695 operator claimant transfer: rebase-bot (provenance "agent-label") -> human-alice (provenance "operator").', "2026-12-30T16:00:00.000Z", "p1");

      await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "fix-bot" });

      expect(fake.rows[0]).toMatchObject({ status: "QUEUED", generation: 5, claimant: "fix-bot" });
    });

    it("preserves a legacy wait when an unrecoverable claimant-write note sits beyond the first 200 history entries", async () => {
      // A malformed claimant-write note past entry 200 is inside the
      // complete scan and fails the proof closed; a bounded oldest-first
      // scan would miss it and wake on the refused pairs recorded before it.
      const fake = makeClient([makeRow({ externalWait: unmarkedService, disposedAt: waitAt, claimant: "rebase-bot-2", claimantSource: "agent-label" })]);
      for (let i = 0; i < 150; i++) seedHistory(fake, `filler ${i}`, new Date(Date.UTC(2026, 11, 30, 0, i)).toISOString(), `f${i}`);
      seedHistory(fake, '#1695 operator claimant transfer: rebase-bot (provenance "agent-label") -> rebase-bot-2 (provenance "agent-label").', "2026-12-30T03:00:00.000Z", "c1");
      for (let i = 0; i < 49; i++) seedHistory(fake, `filler-b ${i}`, new Date(Date.UTC(2026, 11, 30, 3, i + 1)).toISOString(), `g${i}`);
      seedHistory(fake, "#1695 operator claimant transfer: garbage", "2026-12-30T08:30:00.000Z", "a1");

      await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "fix-bot" });

      expect(fake.rows[0]).toMatchObject({ status: "WAITING_EXTERNAL", generation: 4, externalWait: unmarkedService });
    });
  });

  it("fences a late refusal at the old generation when a QUEUED transfer flips the gate", async () => {
    const fake = makeClient([makeRow({ status: "QUEUED", retryAt: null, externalWait: null, ...noDispatch })]);
    expect(gate(fake.rows[0]).decision).toBe("refuse");

    await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "fix-bot" });
    expect(fake.rows[0]).toMatchObject({ status: "QUEUED", generation: 5, claimant: "fix-bot" });

    const late = await markPrFixItem(fake.client, {
      repo: "org/repo",
      pr: 90,
      status: "WAITING_EXTERNAL",
      expectedGeneration: 4,
      externalWait: cooldownWait,
    });

    expect(late).toEqual({ mutated: false, reason: "generation-mismatch" });
    expect(fake.rows[0]).toMatchObject({ status: "QUEUED", generation: 5 });
    expect(fenceHistory(fake.history)).toHaveLength(1);
  });

  it("fences a QUEUED stamp from a NULL claimant", async () => {
    const fake = makeClient([makeRow({ status: "QUEUED", retryAt: null, externalWait: null, claimant: null, claimantSource: "missing", ...noDispatch })]);

    const result = await setPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "fix-bot" });

    expect(result).toEqual({ updated: true });
    expect(fake.rows[0]).toMatchObject({ status: "QUEUED", generation: 5, claimant: "fix-bot" });
    expect(fenceHistory(fake.history)).toHaveLength(1);
  });

  it("does not fence a QUEUED row whose previous claimant was already eligible", async () => {
    const fake = makeClient([makeRow({ status: "QUEUED", retryAt: null, externalWait: null, claimant: "fix-bot", claimantSource: "operator", ...noDispatch })]);
    expect(gate(fake.rows[0]).decision).toBe("eligible");

    await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "other-fix" });

    expect(fake.rows[0]).toMatchObject({ status: "QUEUED", generation: 4, claimant: "other-fix" });
    expect(fenceHistory(fake.history)).toHaveLength(0);
  });

  it("no-ops the fence when a second claimant write lands between the evaluation and the fence write", async () => {
    const fake = makeClient([makeRow({ status: "QUEUED", retryAt: null, externalWait: null, ...noDispatch })]);
    const updateMany = fake.client.prFixQueueItem.updateMany;
    let raced = false;
    fake.client.prFixQueueItem.updateMany = async (args: any) => {
      if (!raced && args.where.status === "QUEUED" && args.data.generation?.increment === 1) {
        raced = true;
        Object.assign(fake.rows[0], { claimant: "rebase-bot-2", claimantSource: "operator" });
      }
      return updateMany(args);
    };

    const result = await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "fix-bot" });

    expect(result.updated).toBe(true);
    expect(raced).toBe(true);
    expect(fake.rows[0]).toMatchObject({ status: "QUEUED", generation: 4, claimant: "rebase-bot-2" });
    expect(fenceHistory(fake.history)).toHaveLength(0);
  });

  it("re-fences when a superseding eligible-to-eligible transfer lands during the fence write", async () => {
    const fake = makeClient([makeRow({ status: "QUEUED", retryAt: null, externalWait: null, ...noDispatch })]);
    const updateMany = fake.client.prFixQueueItem.updateMany;
    let superseded = false;
    fake.client.prFixQueueItem.updateMany = async (args: any) => {
      if (!superseded && args.where.status === "QUEUED" && args.data.generation?.increment === 1) {
        superseded = true;
        Object.assign(fake.rows[0], { claimant: "other-fix", claimantSource: "operator" });
      }
      return updateMany(args);
    };

    const result = await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "fix-bot" });

    expect(result.updated).toBe(true);
    expect(superseded).toBe(true);
    expect(fake.rows[0]).toMatchObject({ status: "QUEUED", generation: 5, claimant: "other-fix" });
    expect(fenceHistory(fake.history)).toHaveLength(1);
  });

  it("keeps the wait and generation on repeated transfers of a WAITING_EXTERNAL row", async () => {
    const fake = makeClient([makeRow()]);
    await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "fix-bot" });
    expect(fake.rows[0]).toMatchObject({ status: "WAITING_EXTERNAL", generation: 4, claimant: "fix-bot" });

    const second = await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "other-fix" });

    expect(second).toMatchObject({ updated: true });
    expect(fake.rows[0]).toMatchObject({ status: "WAITING_EXTERNAL", generation: 4, claimant: "other-fix" });
    expect(fake.rows[0].externalWait).toEqual(cooldownWait);
    expect(fenceHistory(fake.history)).toHaveLength(0);
  });

  it("does not wake when the transfer still fails the gate", async () => {
    const fake = makeClient([makeRow()]);

    await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "rebase-bot-2" });

    expect(fake.rows[0]).toMatchObject({ status: "WAITING_EXTERNAL", generation: 4, claimant: "rebase-bot-2" });
    expect(fake.rows[0].externalWait).toEqual(cooldownWait);
    expect(fenceHistory(fake.history)).toHaveLength(0);
  });

  it("does not wake an unrelated cooldown whose gate was already eligible", async () => {
    const fake = makeClient([makeRow({ claimant: "fix-bot", claimantSource: "operator" })]);
    expect(gate(fake.rows[0]).decision).toBe("eligible");

    await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "other-fix" });

    expect(fake.rows[0]).toMatchObject({ status: "WAITING_EXTERNAL", generation: 4 });
    expect(fake.rows[0].externalWait).toEqual(cooldownWait);
    expect(fenceHistory(fake.history)).toHaveLength(0);
  });

  it("never wakes a live-predicate wait even when the gate transitions", async () => {
    const fake = makeClient([makeRow({ externalWait: mergedWait })]);
    expect(gate(fake.rows[0]).decision).toBe("refuse");

    await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "fix-bot" });

    expect(fake.rows[0]).toMatchObject({ status: "WAITING_EXTERNAL", generation: 4, claimant: "fix-bot" });
    expect(fake.rows[0].externalWait).toEqual(mergedWait);
    expect(fenceHistory(fake.history)).toHaveLength(0);
  });

  it("never wakes a service_ready wait", async () => {
    const serviceWait = { kind: "external_service", ref: "svc", evidence: "service down", trigger: { kind: "service_ready" } };
    const fake = makeClient([makeRow({ externalWait: serviceWait })]);

    await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "fix-bot" });

    expect(fake.rows[0]).toMatchObject({ status: "WAITING_EXTERNAL", generation: 4 });
    expect(fake.rows[0].externalWait).toEqual(serviceWait);
    expect(fenceHistory(fake.history)).toHaveLength(0);
  });

  it("never wakes a legacy unparseable wait", async () => {
    const fake = makeClient([makeRow({ externalWait: "legacy free-text wait" })]);

    await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "fix-bot" });

    expect(fake.rows[0]).toMatchObject({ status: "WAITING_EXTERNAL", generation: 4 });
    expect(fake.rows[0].externalWait).toBe("legacy free-text wait");
    expect(fenceHistory(fake.history)).toHaveLength(0);
  });

  it("never wakes a BLOCKED human hold", async () => {
    const fake = makeClient([makeRow({ status: "BLOCKED" })]);

    const result = await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "fix-bot" });

    expect(result.updated).toBe(true);
    expect(fake.rows[0]).toMatchObject({ status: "BLOCKED", generation: 4, claimant: "fix-bot" });
    expect(fenceHistory(fake.history)).toHaveLength(0);
  });

  it("does not wake when a stamp lands on an ineligible claimant", async () => {
    const fake = makeClient([makeRow({ claimant: null, claimantSource: "missing" })]);

    const result = await setPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "rebase-bot" });

    expect(result).toEqual({ updated: true });
    expect(fake.rows[0]).toMatchObject({ status: "WAITING_EXTERNAL", generation: 4, claimant: "rebase-bot" });
    expect(fake.rows[0].externalWait).toEqual(cooldownWait);
    expect(fenceHistory(fake.history)).toHaveLength(0);
  });

  it("preserves the wait when a transfer from a NULL claimant resolves the mismatch", async () => {
    const fake = makeClient([makeRow({ claimant: null, claimantSource: "missing" })]);
    expect(gate(fake.rows[0]).decision).toBe("refuse");

    const result = await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "fix-bot" });

    expect(result).toMatchObject({ updated: true, previousClaimant: null });
    expect(fake.rows[0]).toMatchObject({ status: "WAITING_EXTERNAL", generation: 4, claimant: "fix-bot" });
    expect(fake.rows[0].externalWait).toEqual(cooldownWait);
    expect(gate(fake.rows[0]).decision).toBe("eligible");
    expect(fenceHistory(fake.history)).toHaveLength(0);
  });

  it("fences once per resolved mismatch across repeated refuse-eligible cycles", async () => {
    const fake = makeClient([makeRow({ status: "QUEUED", retryAt: null, externalWait: null, ...noDispatch })]);
    await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "fix-bot" });
    expect(fake.rows[0]).toMatchObject({ status: "QUEUED", generation: 5 });

    await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "rebase-bot-2" });
    expect(fake.rows[0]).toMatchObject({ status: "QUEUED", generation: 5, claimant: "rebase-bot-2" });
    expect(fenceHistory(fake.history)).toHaveLength(1);

    await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "fix-bot" });
    expect(fake.rows[0]).toMatchObject({ status: "QUEUED", generation: 6, claimant: "fix-bot" });
    expect(fenceHistory(fake.history)).toHaveLength(2);
  });

  it("keeps the claimant commit and generation when the fence write fails", async () => {
    const fake = makeClient([makeRow({ status: "QUEUED", retryAt: null, externalWait: null, ...noDispatch })]);
    const updateMany = fake.client.prFixQueueItem.updateMany;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    fake.client.prFixQueueItem.updateMany = async (args: any) => {
      if (args.where.status === "QUEUED" && args.data.generation?.increment === 1) {
        throw new Error("simulated fence write failure");
      }
      return updateMany(args);
    };

    const result = await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "fix-bot" });

    // The claimant commit stands, but the fence did not land after the
    // internal retries: the caller must see a retryable failure, not
    // success — and a retry must complete the pending fence.
    expect(result).toMatchObject({ updated: true, fenceFailed: true });
    expect(warn).toHaveBeenCalled();
    expect(fake.rows[0]).toMatchObject({ status: "QUEUED", generation: 4, claimant: "fix-bot" });
    expect(fenceHistory(fake.history)).toHaveLength(0);
    warn.mockRestore();
  });

  it("recovers a pending QUEUED fence on a retry that establishes no new flip", async () => {
    const fake = makeClient([makeRow({ status: "QUEUED", retryAt: null, externalWait: null, ...noDispatch })]);
    const updateMany = fake.client.prFixQueueItem.updateMany;
    let failing = true;
    fake.client.prFixQueueItem.updateMany = async (args: any) => {
      if (failing && args.where.status === "QUEUED" && args.data.generation?.increment === 1) {
        throw new Error("simulated fence write failure");
      }
      return updateMany(args);
    };

    const first = await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "fix-bot" });
    expect(first).toMatchObject({ updated: true, fenceFailed: true });
    expect(fake.rows[0]).toMatchObject({ status: "QUEUED", generation: 4 });

    failing = false;
    const retry = await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "other-fix" });
    expect(retry).toMatchObject({ updated: true });
    expect(retry).not.toHaveProperty("fenceFailed");
    expect(fake.rows[0]).toMatchObject({ status: "QUEUED", generation: 5, claimant: "other-fix" });
    expect(fenceHistory(fake.history)).toHaveLength(1);
  });

  it("completes a QUEUED fence when the fence write fails once and then succeeds", async () => {
    const fake = makeClient([makeRow({ status: "QUEUED", retryAt: null, externalWait: null, ...noDispatch })]);
    const updateMany = fake.client.prFixQueueItem.updateMany;
    let failuresLeft = 1;
    fake.client.prFixQueueItem.updateMany = async (args: any) => {
      if (failuresLeft > 0 && args.where.status === "QUEUED" && args.data.generation?.increment === 1) {
        failuresLeft -= 1;
        throw new Error("simulated transient fence write failure");
      }
      return updateMany(args);
    };

    const result = await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "fix-bot" });

    expect(result).toMatchObject({ updated: true });
    expect(result).not.toHaveProperty("fenceFailed");
    expect(fake.rows[0]).toMatchObject({ status: "QUEUED", generation: 5, claimant: "fix-bot" });
    expect(fenceHistory(fake.history)).toHaveLength(1);
  });

  it("recovers a marked WAITING_EXTERNAL wake on a retry that establishes no new flip", async () => {
    const fake = makeClient([makeRow({ externalWait: markedCooldownWait, ...noDispatch })]);
    const updateMany = fake.client.prFixQueueItem.updateMany;
    let failing = true;
    fake.client.prFixQueueItem.updateMany = async (args: any) => {
      if (failing && args.where.status === "WAITING_EXTERNAL" && args.data.generation?.increment === 1) {
        throw new Error("simulated wake failure");
      }
      return updateMany(args);
    };

    const first = await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "fix-bot" });
    expect(first).toMatchObject({ updated: true, fenceFailed: true });
    expect(fake.rows[0]).toMatchObject({ status: "WAITING_EXTERNAL", generation: 4, claimant: "fix-bot" });

    failing = false;
    const retry = await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "other-fix" });
    expect(retry).toMatchObject({ updated: true });
    expect(retry).not.toHaveProperty("fenceFailed");
    expect(fake.rows[0]).toMatchObject({ status: "QUEUED", generation: 5, claimant: "other-fix", retryAt: null });
    expect(fenceHistory(fake.history)).toHaveLength(1);
  });

  it("never wakes a marked external_service wait whose trigger is service_ready", async () => {
    const serviceReady = { ...markedCooldownWait, trigger: { kind: "service_ready" } };
    const fake = makeClient([makeRow({ externalWait: serviceReady, ...noDispatch })]);

    await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "fix-bot" });

    expect(fake.rows[0]).toMatchObject({ status: "WAITING_EXTERNAL", generation: 4, claimant: "fix-bot" });
    expect(fake.rows[0].externalWait).toEqual(serviceReady);
    expect(fenceHistory(fake.history)).toHaveLength(0);
  });

  it("leaves exactly one dispatchable QUEUED row with eligible ownership after a QUEUED fence", async () => {
    const fake = makeClient([makeRow({ status: "QUEUED", retryAt: null, externalWait: null, ...noDispatch })]);
    await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "fix-bot" });

    const queued = await fake.client.prFixQueueItem.findMany({ where: { status: "QUEUED" } });

    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({ id: "pf1", generation: 5, claimant: "fix-bot" });
    expect(gate(queued[0] as Row).decision).toBe("eligible");
    expect(fenceHistory(fake.history)).toHaveLength(1);
  });

  it("wakes a marked external_service cooldown when the flip resolves the recorded refusal", async () => {
    // external_service names no forge-checkable dependency: the refusal
    // marker plus the verified refuse → eligible flip is the recheck, so
    // the ownership-only cooldown wakes instead of waiting out retryAt.
    const fake = makeClient([makeRow({ externalWait: markedCooldownWait, ...noDispatch })]);
    expect(gate(fake.rows[0]).decision).toBe("refuse");

    const result = await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "fix-bot" });

    expect(result).toMatchObject({ updated: true });
    expect(fake.rows[0]).toMatchObject({ status: "QUEUED", generation: 5, claimant: "fix-bot", retryAt: null });
    expect(fenceHistory(fake.history)).toHaveLength(1);
  });

  it("re-wakes a marked external_service cooldown when a superseding eligible-to-eligible transfer lands during the wake", async () => {
    const fake = makeClient([makeRow({ externalWait: markedCooldownWait, ...noDispatch })]);
    expect(gate(fake.rows[0]).decision).toBe("refuse");
    const updateMany = fake.client.prFixQueueItem.updateMany;
    let superseded = false;
    fake.client.prFixQueueItem.updateMany = async (args: any) => {
      // The wake's QUEUED-ifying write is the only updateMany carrying the
      // fresh-generation increment on a WAITING row: a second claimant
      // write lands before it, no-oping the wake's claimant-pair pin.
      if (!superseded && args.where.status === "WAITING_EXTERNAL" && args.data.generation?.increment === 1) {
        superseded = true;
        Object.assign(fake.rows[0], { claimant: "other-fix", claimantSource: "operator" });
      }
      return updateMany(args);
    };

    const result = await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "fix-bot" });

    expect(result).toMatchObject({ updated: true });
    expect(superseded).toBe(true);
    expect(fake.rows[0]).toMatchObject({ status: "QUEUED", generation: 5, claimant: "other-fix", retryAt: null });
    expect(fenceHistory(fake.history)).toHaveLength(1);
  });

  it("preserves an unmarked external_service cooldown on the same flip", async () => {
    // No wait-time refusal marker: the wait was recorded while the gate
    // authorized the pair, so it names a dependency, not the mismatch.
    const unmarked = { ...markedCooldownWait };
    delete (unmarked as { ownershipRefusal?: string }).ownershipRefusal;
    const fake = makeClient([makeRow({ externalWait: unmarked, ...noDispatch })]);

    await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "fix-bot" });

    expect(fake.rows[0]).toMatchObject({ status: "WAITING_EXTERNAL", generation: 4, claimant: "fix-bot" });
    expect(fake.rows[0].externalWait).toEqual(unmarked);
    expect(fenceHistory(fake.history)).toHaveLength(0);
  });

  it("wakes a marked external_service cooldown recorded by a live-dispatch refusal, then transferred back", async () => {
    // Late-refusal ordering: the row was handed out, the claimant moved to
    // a refused pair, and the in-flight refusal recorded a marked wait
    // while the gate refused. Transferring back flips refuse → eligible
    // and the marked cooldown wakes; the live-dispatch fence never runs
    // on a WAITING_EXTERNAL row.
    const fake = makeClient([makeRow({ status: "QUEUED", retryAt: null, externalWait: null })]);
    expect(gate(fake.rows[0]).decision).toBe("refuse");
    const marked = await markPrFixItem(fake.client, {
      repo: "org/repo",
      pr: 90,
      status: "WAITING_EXTERNAL",
      expectedGeneration: 4,
      externalWait: { kind: "external_service", ref: "claimant-lane", evidence: "hand-out declined: claimant belongs to another lane", trigger: { kind: "cooldown_recheck" } },
    });
    expect(marked.mutated).toBe(true);
    expect(fake.rows[0].externalWait).toMatchObject({ ownershipRefusal: "rebase-executor-claimant" });

    await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "fix-bot" });

    expect(fake.rows[0]).toMatchObject({ status: "QUEUED", generation: 5, claimant: "fix-bot", retryAt: null });
    expect(fenceHistory(fake.history)).toHaveLength(1);
  });

  it("wakes an external_service cooldown with no dispatch recorded when the fence-time first-witness proof earns the marker", async () => {
    // No dispatch-time pair: mark-time stamping correctly withholds the
    // marker. The fence-time first-witness proof still earns the wake:
    // the pair was refused since ingestion, the triggering transfer is
    // the earliest claimant-write entry after the wait, and no dispatch
    // evidence survives at the current generation.
    const fake = makeClient([makeRow({ status: "QUEUED", retryAt: null, externalWait: null, ...noDispatch })]);
    expect(gate(fake.rows[0]).decision).toBe("refuse");
    const marked = await markPrFixItem(fake.client, {
      repo: "org/repo",
      pr: 90,
      status: "WAITING_EXTERNAL",
      expectedGeneration: 4,
      externalWait: { kind: "external_service", ref: "claimant-lane", evidence: "hand-out declined: claimant belongs to another lane", trigger: { kind: "cooldown_recheck" } },
    });
    expect(marked.mutated).toBe(true);
    expect(fake.rows[0].externalWait).not.toHaveProperty("ownershipRefusal");
    // The wait predates the transfer: backdate `disposedAt` so the
    // triggering entry is unambiguously after it (the fake stamps
    // history with millisecond `new Date()`, which can share a
    // millisecond with the mark's stamp).
    fake.rows[0].disposedAt = new Date("2026-12-30T10:00:00.000Z");

    await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "fix-bot" });

    expect(fake.rows[0]).toMatchObject({ status: "QUEUED", generation: 5, claimant: "fix-bot", retryAt: null });
    expect(fenceHistory(fake.history)).toHaveLength(1);
  });

  it("preserves a marker-carrying cooldown wait when the transfer still fails the gate", async () => {
    const fake = makeClient([makeRow({ externalWait: markedCooldownWait, ...noDispatch })]);

    await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "rebase-bot-2" });

    expect(fake.rows[0]).toMatchObject({ status: "WAITING_EXTERNAL", generation: 4, claimant: "rebase-bot-2" });
    expect(fake.rows[0].externalWait).toEqual(markedCooldownWait);
    expect(fenceHistory(fake.history)).toHaveLength(0);
  });

  it("preserves a marker-carrying upstream-PR cooldown whose dependency is still open", async () => {
    const fake = makeClient([makeRow({ externalWait: { ...cooldownWait, ownershipRefusal: "rebase-executor-claimant" as const }, ...noDispatch })]);

    await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "fix-bot" });

    expect(fake.rows[0]).toMatchObject({ status: "WAITING_EXTERNAL", generation: 4, claimant: "fix-bot" });
    expect(fake.rows[0].externalWait).toMatchObject({ kind: "upstream_pr", trigger: { kind: "cooldown_recheck" } });
    expect(fenceHistory(fake.history)).toHaveLength(0);
  });

  it("does not fence a QUEUED row with a live dispatch at the current generation", async () => {
    const fake = makeClient([makeRow({ status: "QUEUED", retryAt: null, externalWait: null })]);
    expect(gate(fake.rows[0]).decision).toBe("refuse");

    const result = await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "fix-bot" });

    expect(result).toMatchObject({ updated: true });
    expect(fake.rows[0]).toMatchObject({
      status: "QUEUED",
      generation: 4,
      claimant: "fix-bot",
      dispatchedGeneration: 4,
      agentHandouts: ["worker@4"],
      handoutReceipts: ["receipt@4"],
    });
    expect(fenceHistory(fake.history)).toHaveLength(0);
  });

  it("does not fence when a live dispatch lands between the evaluation and the fence write", async () => {
    const fake = makeClient([makeRow({ status: "QUEUED", retryAt: null, externalWait: null, ...noDispatch })]);
    const updateMany = fake.client.prFixQueueItem.updateMany;
    let raced = false;
    fake.client.prFixQueueItem.updateMany = async (args: any) => {
      if (!raced && args.where.status === "QUEUED" && args.data.generation?.increment === 1) {
        raced = true;
        Object.assign(fake.rows[0], { dispatchedGeneration: 4, dispatchedAt: new Date(), agentHandouts: ["worker@4"], handoutReceipts: ["receipt@4"] });
      }
      return updateMany(args);
    };

    const result = await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "fix-bot" });

    expect(result.updated).toBe(true);
    expect(raced).toBe(true);
    expect(fake.rows[0]).toMatchObject({ status: "QUEUED", generation: 4, claimant: "fix-bot", dispatchedGeneration: 4, agentHandouts: ["worker@4"] });
    expect(fenceHistory(fake.history)).toHaveLength(0);
  });

  it("records the ownership refusal on a wait created while the gate refuses, and none when it authorizes", async () => {
    const refusing = makeClient([makeRow({ status: "QUEUED", retryAt: null, externalWait: null, ...noDispatch })]);
    const marked = await markPrFixItem(refusing.client, {
      repo: "org/repo",
      pr: 90,
      status: "WAITING_EXTERNAL",
      expectedGeneration: 4,
      externalWait: { kind: "upstream_pr", ref: "org/deps#77", evidence: "upstream PR open", trigger: { kind: "cooldown_recheck" } },
    });
    expect(marked.mutated).toBe(true);
    expect(refusing.rows[0].externalWait).toMatchObject({ ownershipRefusal: "rebase-executor-claimant" });

    const eligible = makeClient([makeRow({ status: "QUEUED", retryAt: null, externalWait: null, claimant: "fix-bot", claimantSource: "operator", ...noDispatch })]);
    const unmarked = await markPrFixItem(eligible.client, {
      repo: "org/repo",
      pr: 90,
      status: "WAITING_EXTERNAL",
      expectedGeneration: 4,
      externalWait: { kind: "upstream_pr", ref: "org/deps#77", evidence: "upstream PR open", trigger: { kind: "cooldown_recheck" } },
    });
    expect(unmarked.mutated).toBe(true);
    expect(eligible.rows[0].externalWait).not.toHaveProperty("ownershipRefusal");
  });

  it("drops a caller-supplied ownershipRefusal on a wait recorded while the gate authorizes", async () => {
    const fake = makeClient([makeRow({ status: "QUEUED", retryAt: null, externalWait: null, claimant: "fix-bot", claimantSource: "operator", ...noDispatch })]);

    const result = await markPrFixItem(fake.client, {
      repo: "org/repo",
      pr: 90,
      status: "WAITING_EXTERNAL",
      expectedGeneration: 4,
      externalWait: {
        kind: "external_service",
        ref: "claimant-lane",
        evidence: "hand-out declined: claimant belongs to another lane",
        trigger: { kind: "cooldown_recheck" },
        ownershipRefusal: "rebase-executor-claimant",
      },
    });

    expect(result.mutated).toBe(true);
    expect(fake.rows[0].externalWait).not.toHaveProperty("ownershipRefusal");
  });

  it("retries a WAITING_EXTERNAL write against the fresh pair when a claimant transfer lands between the gate read and the wait commit", async () => {
    const fake = makeClient([makeRow({ status: "QUEUED", retryAt: null, externalWait: null, ...noDispatch })]);
    expect(gate(fake.rows[0]).decision).toBe("refuse");
    const updateMany = fake.client.prFixQueueItem.updateMany;
    let raced = false;
    fake.client.prFixQueueItem.updateMany = async (args: any) => {
      if (!raced && args.data?.status === "WAITING_EXTERNAL") {
        raced = true;
        // The operator transfer commits first: the gate now authorizes.
        // The first pinned write no-ops, but the row is still QUEUED at the
        // same generation, so settlement retries against the fresh pair
        // instead of reporting a generation change that never happened.
        Object.assign(fake.rows[0], { claimant: "fix-bot", claimantSource: "operator" });
      }
      return updateMany(args);
    };

    const result = await markPrFixItem(fake.client, {
      repo: "org/repo",
      pr: 90,
      status: "WAITING_EXTERNAL",
      expectedGeneration: 4,
      externalWait: cooldownWait,
    });

    expect(raced).toBe(true);
    expect(result.mutated).toBe(true);
    expect(fake.rows[0]).toMatchObject({ status: "WAITING_EXTERNAL", generation: 4, claimant: "fix-bot" });
    expect(fake.rows[0].externalWait).toEqual(cooldownWait);
  });

  it("retries a WAITING_EXTERNAL write against a still-refused fresh pair and stamps the refusal", async () => {
    const fake = makeClient([makeRow({ status: "QUEUED", retryAt: null, externalWait: null, ...noDispatch })]);
    const updateMany = fake.client.prFixQueueItem.updateMany;
    let raced = false;
    fake.client.prFixQueueItem.updateMany = async (args: any) => {
      if (!raced && args.data?.status === "WAITING_EXTERNAL") {
        raced = true;
        Object.assign(fake.rows[0], { claimant: "rebase-bot-2", claimantSource: "operator" });
      }
      return updateMany(args);
    };

    const result = await markPrFixItem(fake.client, {
      repo: "org/repo",
      pr: 90,
      status: "WAITING_EXTERNAL",
      expectedGeneration: 4,
      // Forge-checkable kind: with no dispatch recorded, the stamp is
      // safe because the wake independently proves the dependency.
      externalWait: cooldownWait,
    });

    expect(raced).toBe(true);
    expect(result.mutated).toBe(true);
    expect(fake.rows[0]).toMatchObject({ status: "WAITING_EXTERNAL", generation: 4, claimant: "rebase-bot-2" });
    expect(fake.rows[0].externalWait).toMatchObject({ ownershipRefusal: "rebase-executor-claimant" });
  });

  it("retries a stale-dispatch WAITING_EXTERNAL write against an eligible fresh pair and wakes it", async () => {
    const fake = makeClient([makeRow({
      status: "QUEUED",
      retryAt: null,
      externalWait: null,
      dispatchedAt: new Date(Date.now() - 60_000),
      dispatchedClaimant: "rebase-bot",
      dispatchedClaimantSource: "agent-label",
    })]);
    const updateMany = fake.client.prFixQueueItem.updateMany;
    let raced = false;
    fake.client.prFixQueueItem.updateMany = async (args: any) => {
      if (!raced && args.data?.status === "WAITING_EXTERNAL") {
        raced = true;
        // Transfer to an eligible pair while the live dispatch is preserved:
        // the retry must stamp staleDispatchRefusal and wake immediately.
        Object.assign(fake.rows[0], { claimant: "fix-bot", claimantSource: "operator" });
      }
      return updateMany(args);
    };

    const result = await markPrFixItem(fake.client, {
      repo: "org/repo",
      pr: 90,
      status: "WAITING_EXTERNAL",
      expectedGeneration: 4,
      externalWait: { kind: "external_service", ref: "claimant-lane", evidence: "hand-out declined: claimant belongs to another lane", trigger: { kind: "cooldown_recheck" } },
    });

    expect(raced).toBe(true);
    expect(result.mutated).toBe(true);
    expect(fake.rows[0]).toMatchObject({ status: "QUEUED", generation: 5, claimant: "fix-bot" });
  });

  it("retries a scoped WAITING_EXTERNAL write against the fresh pair and keeps the scoped binding", async () => {
    const fake = makeClient([makeRow({ status: "QUEUED", retryAt: null, externalWait: null, ...noDispatch, agentHandouts: ["worker@4"] })]);
    const updateMany = fake.client.prFixQueueItem.updateMany;
    let raced = false;
    fake.client.prFixQueueItem.updateMany = async (args: any) => {
      if (!raced && args.data?.status === "WAITING_EXTERNAL") {
        raced = true;
        Object.assign(fake.rows[0], { claimant: "fix-bot", claimantSource: "operator" });
      }
      return updateMany(args);
    };

    const result = await markPrFixItem(fake.client, {
      repo: "org/repo",
      pr: 90,
      status: "WAITING_EXTERNAL",
      expectedGeneration: 4,
      handoutScopedAgent: "worker",
      externalWait: cooldownWait,
    });

    expect(raced).toBe(true);
    expect(result.mutated).toBe(true);
    expect(fake.rows[0]).toMatchObject({ status: "WAITING_EXTERNAL", generation: 4, claimant: "fix-bot" });
  });

  it("answers generation-mismatch when the generation moves during a WAITING_EXTERNAL retry", async () => {
    const fake = makeClient([makeRow({ status: "QUEUED", retryAt: null, externalWait: null, ...noDispatch })]);
    const updateMany = fake.client.prFixQueueItem.updateMany;
    let raced = false;
    fake.client.prFixQueueItem.updateMany = async (args: any) => {
      if (!raced && args.data?.status === "WAITING_EXTERNAL") {
        raced = true;
        Object.assign(fake.rows[0], { generation: 5, claimant: "fix-bot", claimantSource: "operator" });
      }
      return updateMany(args);
    };

    const result = await markPrFixItem(fake.client, {
      repo: "org/repo",
      pr: 90,
      status: "WAITING_EXTERNAL",
      expectedGeneration: 4,
      externalWait: cooldownWait,
    });

    expect(raced).toBe(true);
    expect(result).toEqual({ mutated: false, reason: "generation-mismatch" });
    expect(fake.rows[0]).toMatchObject({ status: "QUEUED", generation: 5 });
  });

  it("wakes a late refusal immediately when a claimant write landed after the dispatch and the gate is eligible", async () => {
    // Transfer completed BEFORE the worker's wait lands: the claimant-pair
    // pin cannot see it, and the gate reads eligible — the wait must not be
    // stored as an unrelated unmarked wait stranded until retryAt. The ack
    // preceding the transfer bounds it to post-issuance.
    const fake = makeClient([makeRow({ status: "QUEUED", retryAt: null, externalWait: null, claimant: "fix-bot", claimantSource: "operator", dispatchedAt: new Date(Date.now() - 60_000) })]);
    fake.history.push(
      {
        itemId: "pf1",
        action: "ack",
        status: "QUEUED",
        note: "Hand-out acknowledged for generation 4 by worker.",
        at: new Date(Date.now() - 50_000),
      },
      {
        itemId: "pf1",
        action: "mark",
        note: '#1695 operator claimant transfer: rebase-bot (provenance "agent-label") -> fix-bot (provenance "operator").',
        at: new Date(Date.now() - 30_000),
      },
    );

    const result = await markPrFixItem(fake.client, {
      repo: "org/repo",
      pr: 90,
      status: "WAITING_EXTERNAL",
      expectedGeneration: 4,
      externalWait: { kind: "external_service", ref: "claimant-lane", evidence: "hand-out declined: claimant belongs to another lane", trigger: { kind: "cooldown_recheck" } },
    });

    expect(result.mutated).toBe(true);
    expect(fake.rows[0]).toMatchObject({ status: "QUEUED", generation: 5, claimant: "fix-bot", retryAt: null });
    expect(fenceHistory(fake.history)).toHaveLength(1);
  });

  it("fails closed on a first refused previous pair with no issuance bound, even when it clears to NULL", async () => {
    // A clear landing before the confirming re-read leaves the row NULL,
    // after which a backfill can issue an eligible pair — the same
    // ambiguity as a refuse→eligible transfer, so no marker either way.
    const fake = makeClient([makeRow({ status: "QUEUED", retryAt: null, externalWait: null, claimant: null, claimantSource: null, dispatchedAt: new Date(Date.now() - 60_000) })]);
    fake.history.push({
      itemId: "pf1",
      action: "mark",
      note: '#1695 operator claimant clear: rebase-bot (provenance "agent-label") -> (unset).',
      at: new Date(Date.now() - 30_000),
    });

    const result = await markPrFixItem(fake.client, {
      repo: "org/repo",
      pr: 90,
      status: "WAITING_EXTERNAL",
      expectedGeneration: 4,
      externalWait: { kind: "external_service", ref: "external-svc", evidence: "external service cooling down", trigger: { kind: "cooldown_recheck" } },
    });

    expect(result.mutated).toBe(true);
    expect(fake.rows[0]).toMatchObject({ status: "WAITING_EXTERNAL", generation: 4 });
    expect(fake.rows[0].externalWait).not.toHaveProperty("ownershipRefusal");
    expect(fake.rows[0].externalWait).not.toHaveProperty("staleDispatchRefusal");
  });

  it("fails closed on a first refuse→eligible transfer with no issuance bound", async () => {
    // The transfer may have landed between the dispatch stamp and the
    // confirming re-read, issuing the worker the eligible pair — its
    // wait is then a genuine cooldown, not a stale refusal. With no ack
    // or capacity handoff preceding it, the legacy proof cannot tell,
    // so it stamps neither marker and holds until retryAt.
    const fake = makeClient([makeRow({ status: "QUEUED", retryAt: null, externalWait: null, claimant: "fix-bot", claimantSource: "operator", dispatchedAt: new Date(Date.now() - 60_000) })]);
    fake.history.push({
      itemId: "pf1",
      action: "mark",
      note: '#1695 operator claimant transfer: rebase-bot (provenance "agent-label") -> fix-bot (provenance "operator").',
      at: new Date(Date.now() - 30_000),
    });

    const result = await markPrFixItem(fake.client, {
      repo: "org/repo",
      pr: 90,
      status: "WAITING_EXTERNAL",
      expectedGeneration: 4,
      externalWait: { kind: "external_service", ref: "billing-svc", evidence: "billing service returning 503", trigger: { kind: "cooldown_recheck" } },
    });

    expect(result.mutated).toBe(true);
    expect(fake.rows[0]).toMatchObject({ status: "WAITING_EXTERNAL", generation: 4 });
    expect(fake.rows[0].externalWait).not.toHaveProperty("ownershipRefusal");
    expect(fake.rows[0].externalWait).not.toHaveProperty("staleDispatchRefusal");
  });

  it("wakes a late refusal after a post-dispatch stamp over a cleared (NULL) claimant", async () => {
    // Clear-then-stamp: the stamp's previous pair is NULL, which the gate
    // always refuses, so a stamp landing after the dispatch is stale
    // ownership evidence even though its note carries no provenance pair.
    // The ack preceding it bounds it to post-issuance.
    const fake = makeClient([makeRow({ status: "QUEUED", retryAt: null, externalWait: null, claimant: "fix-bot", claimantSource: "operator", dispatchedAt: new Date(Date.now() - 60_000) })]);
    fake.history.push(
      {
        itemId: "pf1",
        action: "ack",
        status: "QUEUED",
        note: "Hand-out acknowledged for generation 4 by worker.",
        at: new Date(Date.now() - 50_000),
      },
      {
        itemId: "pf1",
        action: "mark",
        note: '#1569 operator claimant stamp: (unset) -> fix-bot (provenance "operator").',
        at: new Date(Date.now() - 30_000),
      },
    );

    const result = await markPrFixItem(fake.client, {
      repo: "org/repo",
      pr: 90,
      status: "WAITING_EXTERNAL",
      expectedGeneration: 4,
      externalWait: { kind: "external_service", ref: "claimant-lane", evidence: "hand-out declined: claimant belongs to another lane", trigger: { kind: "cooldown_recheck" } },
    });

    expect(result.mutated).toBe(true);
    expect(fake.rows[0]).toMatchObject({ status: "QUEUED", generation: 5, claimant: "fix-bot", retryAt: null });
    expect(fenceHistory(fake.history)).toHaveLength(1);
  });

  it("preserves a genuine external wait after an eligible dispatch, even when the gate refuses at wait time", async () => {
    const fake = makeClient([makeRow({ status: "QUEUED", retryAt: null, externalWait: null, dispatchedAt: new Date(Date.now() - 60_000) })]);
    fake.history.push({
      itemId: "pf1",
      action: "mark",
      note: '#1695 operator claimant transfer: fix-bot (provenance "operator") -> rebase-bot (provenance "operator").',
      at: new Date(Date.now() - 30_000),
    });

    const marked = await markPrFixItem(fake.client, {
      repo: "org/repo",
      pr: 90,
      status: "WAITING_EXTERNAL",
      expectedGeneration: 4,
      externalWait: { kind: "external_service", ref: "claimant-lane", evidence: "hand-out declined: claimant belongs to another lane", trigger: { kind: "cooldown_recheck" } },
    });

    expect(marked.mutated).toBe(true);
    expect(fake.rows[0]).toMatchObject({ status: "WAITING_EXTERNAL", generation: 4 });
    // The dispatch-time pair (fix-bot) was eligible, so neither marker is
    // stamped even though the wait-time gate refuses the current pair.
    expect(fake.rows[0].externalWait).not.toHaveProperty("ownershipRefusal");
    expect(fake.rows[0].externalWait).not.toHaveProperty("staleDispatchRefusal");

    await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "fix-bot" });
    expect(fake.rows[0]).toMatchObject({ status: "WAITING_EXTERNAL", generation: 4, claimant: "fix-bot" });
    expect(fake.rows[0].externalWait).not.toHaveProperty("ownershipRefusal");
    expect(fake.rows[0].externalWait).not.toHaveProperty("staleDispatchRefusal");
  });

  it("stamps the wait-time refusal when the dispatch-time pair was refused and the gate still refuses", async () => {
    // The ack preceding the clear bounds it to post-issuance.
    const fake = makeClient([makeRow({ status: "QUEUED", retryAt: null, externalWait: null, claimant: null, claimantSource: null, dispatchedAt: new Date(Date.now() - 60_000) })]);
    fake.history.push(
      {
        itemId: "pf1",
        action: "ack",
        status: "QUEUED",
        note: "Hand-out acknowledged for generation 4 by worker.",
        at: new Date(Date.now() - 50_000),
      },
      {
        itemId: "pf1",
        action: "mark",
        note: '#1695 operator claimant clear: rebase-bot (provenance "agent-label") -> (unset).',
        at: new Date(Date.now() - 30_000),
      },
    );

    const marked = await markPrFixItem(fake.client, {
      repo: "org/repo",
      pr: 90,
      status: "WAITING_EXTERNAL",
      expectedGeneration: 4,
      externalWait: { kind: "external_service", ref: "external-svc", evidence: "external service cooling down", trigger: { kind: "cooldown_recheck" } },
    });

    expect(marked.mutated).toBe(true);
    expect(fake.rows[0]).toMatchObject({ status: "WAITING_EXTERNAL", generation: 4 });
    expect(fake.rows[0].externalWait).toMatchObject({ ownershipRefusal: "unresolved" });
    expect(fake.rows[0].externalWait).not.toHaveProperty("staleDispatchRefusal");

    await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "fix-bot" });
    expect(fake.rows[0]).toMatchObject({ status: "QUEUED", generation: 5, claimant: "fix-bot", retryAt: null });
  });

  it("keeps a live-dispatch wait unmarked when no claimant write intervened", async () => {
    const fake = makeClient([makeRow({ status: "QUEUED", retryAt: null, externalWait: null, claimant: "fix-bot", claimantSource: "operator" })]);

    const result = await markPrFixItem(fake.client, {
      repo: "org/repo",
      pr: 90,
      status: "WAITING_EXTERNAL",
      expectedGeneration: 4,
      externalWait: cooldownWait,
    });

    expect(result.mutated).toBe(true);
    expect(fake.rows[0]).toMatchObject({ status: "WAITING_EXTERNAL", generation: 4 });
    expect(fake.rows[0].externalWait).not.toHaveProperty("ownershipRefusal");
    expect(fake.rows[0].externalWait).not.toHaveProperty("staleDispatchRefusal");
  });

  it("does not mark a genuine wait after an eligible-to-eligible transfer during the dispatch", async () => {
    const fake = makeClient([makeRow({ status: "QUEUED", retryAt: null, externalWait: null, claimant: "fix-bot", claimantSource: "operator", dispatchedAt: new Date(Date.now() - 60_000) })]);
    fake.history.push({
      itemId: "pf1",
      action: "mark",
      note: '#1695 operator claimant transfer: other-fix (provenance "operator") -> fix-bot (provenance "operator").',
      at: new Date(Date.now() - 30_000),
    });

    const result = await markPrFixItem(fake.client, {
      repo: "org/repo",
      pr: 90,
      status: "WAITING_EXTERNAL",
      expectedGeneration: 4,
      externalWait: { kind: "external_service", ref: "billing-svc", evidence: "billing service returning 503", trigger: { kind: "cooldown_recheck" } },
    });

    expect(result.mutated).toBe(true);
    expect(fake.rows[0]).toMatchObject({ status: "WAITING_EXTERNAL", generation: 4 });
    expect(fake.rows[0].externalWait).not.toHaveProperty("ownershipRefusal");
    expect(fake.rows[0].externalWait).not.toHaveProperty("staleDispatchRefusal");
  });

  it("drops a caller-supplied staleDispatchRefusal on a wait with no intervening claimant write", async () => {
    const fake = makeClient([makeRow({ status: "QUEUED", retryAt: null, externalWait: null, claimant: "fix-bot", claimantSource: "operator" })]);

    const result = await markPrFixItem(fake.client, {
      repo: "org/repo",
      pr: 90,
      status: "WAITING_EXTERNAL",
      expectedGeneration: 4,
      externalWait: { kind: "external_service", ref: "billing-svc", evidence: "billing service returning 503", trigger: { kind: "cooldown_recheck" }, staleDispatchRefusal: true },
    });

    expect(result.mutated).toBe(true);
    expect(fake.rows[0].externalWait).not.toHaveProperty("staleDispatchRefusal");
  });

  it("holds a stale forge-checkable wait whose live predicate is not satisfied", async () => {
    const fake = makeClient([makeRow({ status: "QUEUED", retryAt: null, externalWait: null, claimant: "fix-bot", claimantSource: "operator", dispatchedAt: new Date(Date.now() - 60_000) })]);
    fake.history.push(
      {
        itemId: "pf1",
        action: "ack",
        status: "QUEUED",
        note: "Hand-out acknowledged for generation 4 by worker.",
        at: new Date(Date.now() - 50_000),
      },
      {
        itemId: "pf1",
        action: "mark",
        note: '#1695 operator claimant transfer: rebase-bot (provenance "agent-label") -> fix-bot (provenance "operator").',
        at: new Date(Date.now() - 30_000),
      },
    );

    const result = await markPrFixItem(fake.client, {
      repo: "org/repo",
      pr: 90,
      status: "WAITING_EXTERNAL",
      expectedGeneration: 4,
      externalWait: cooldownWait,
    });

    expect(result.mutated).toBe(true);
    expect(fake.rows[0]).toMatchObject({ status: "WAITING_EXTERNAL", generation: 4 });
    expect(fake.rows[0].externalWait).toMatchObject({ staleDispatchRefusal: true });
    expect(fake.rows[0].externalWait).not.toHaveProperty("ownershipRefusal");
  });

  it("does not mark a genuine wait after an eligible dispatch saw eligible → refused → eligible flips", async () => {
    // The dispatch-time pair (first post-dispatch write's previous pair)
    // was eligible, so the worker was accepted: a later refused
    // previous pair is intervening history, not proof the wait is a
    // stale ownership refusal.
    const fake = makeClient([makeRow({ status: "QUEUED", retryAt: null, externalWait: null, claimant: "fix-bot", claimantSource: "operator", dispatchedAt: new Date(Date.now() - 60_000) })]);
    fake.history.push(
      {
        itemId: "pf1",
        action: "mark",
        note: '#1695 operator claimant transfer: other-fix (provenance "operator") -> rebase-bot (provenance "operator").',
        at: new Date(Date.now() - 40_000),
      },
      {
        itemId: "pf1",
        action: "mark",
        note: '#1695 operator claimant transfer: rebase-bot (provenance "operator") -> fix-bot (provenance "operator").',
        at: new Date(Date.now() - 30_000),
      },
    );

    const result = await markPrFixItem(fake.client, {
      repo: "org/repo",
      pr: 90,
      status: "WAITING_EXTERNAL",
      expectedGeneration: 4,
      externalWait: { kind: "external_service", ref: "billing-svc", evidence: "billing service returning 503", trigger: { kind: "cooldown_recheck" } },
    });

    expect(result.mutated).toBe(true);
    expect(fake.rows[0]).toMatchObject({ status: "WAITING_EXTERNAL", generation: 4 });
    expect(fake.rows[0].externalWait).not.toHaveProperty("ownershipRefusal");
    expect(fake.rows[0].externalWait).not.toHaveProperty("staleDispatchRefusal");
  });

  it("retries a transient failure of the immediate stale-dispatch wake", async () => {
    const fake = makeClient([makeRow({ status: "QUEUED", retryAt: null, externalWait: null, claimant: "fix-bot", claimantSource: "operator", dispatchedAt: new Date(Date.now() - 60_000) })]);
    fake.history.push(
      {
        itemId: "pf1",
        action: "ack",
        status: "QUEUED",
        note: "Hand-out acknowledged for generation 4 by worker.",
        at: new Date(Date.now() - 50_000),
      },
      {
        itemId: "pf1",
        action: "mark",
        note: '#1695 operator claimant transfer: rebase-bot (provenance "agent-label") -> fix-bot (provenance "operator").',
        at: new Date(Date.now() - 30_000),
      },
    );
    // The wait write is the first $transaction; fail the wake's once.
    const originalTransaction = fake.client.$transaction;
    let txCalls = 0;
    (fake.client as any).$transaction = async (fn: any) => {
      txCalls += 1;
      if (txCalls === 2) throw new Error("transient wake failure");
      return originalTransaction(fn);
    };

    const result = await markPrFixItem(fake.client, {
      repo: "org/repo",
      pr: 90,
      status: "WAITING_EXTERNAL",
      expectedGeneration: 4,
      externalWait: { kind: "external_service", ref: "claimant-lane", evidence: "hand-out declined: claimant belongs to another lane", trigger: { kind: "cooldown_recheck" } },
    });

    expect(result.mutated).toBe(true);
    expect(fake.rows[0]).toMatchObject({ status: "QUEUED", generation: 5, retryAt: null });
  });

  it("wakes a stale-dispatch wait on a same-generation settlement replay", async () => {
    const staleWait = {
      kind: "external_service" as const,
      ref: "claimant-lane",
      evidence: "hand-out declined: claimant belongs to another lane",
      trigger: { kind: "cooldown_recheck" as const },
      staleDispatchRefusal: true as const,
    };
    const fake = makeClient([makeRow({
      status: "WAITING_EXTERNAL",
      generation: 4,
      claimant: "fix-bot",
      claimantSource: "operator",
      retryAt: new Date(Date.now() + 6 * 60 * 60 * 1000),
      externalWait: staleWait,
      dispatchedGeneration: null,
      dispatchedAt: null,
      agentHandouts: [],
      handoutReceipts: [],
      handoutAcks: [],
      handoutAckTimes: [],
      postDispatchEvidenceKeys: [],
      externalWaitBy: "worker",
    })]);

    const result = await markPrFixItem(fake.client, {
      repo: "org/repo",
      pr: 90,
      status: "WAITING_EXTERNAL",
      expectedGeneration: 4,
      externalWait: { kind: "external_service", ref: "claimant-lane", evidence: "hand-out declined: claimant belongs to another lane", trigger: { kind: "cooldown_recheck" } },
      handoutScopedAgent: "worker",
    });

    expect(result.mutated).toBe(true);
    expect(fake.rows[0]).toMatchObject({ status: "QUEUED", generation: 5, retryAt: null });

    // An unmarked same-generation replay keeps the idempotent answer.
    const unmarked = makeClient([makeRow({
      status: "WAITING_EXTERNAL",
      generation: 4,
      claimant: "fix-bot",
      claimantSource: "operator",
      retryAt: new Date(Date.now() + 6 * 60 * 60 * 1000),
      externalWait: { ...staleWait, staleDispatchRefusal: undefined },
      dispatchedGeneration: null,
      dispatchedAt: null,
      agentHandouts: [],
      handoutReceipts: [],
      handoutAcks: [],
      handoutAckTimes: [],
      postDispatchEvidenceKeys: [],
      externalWaitBy: "worker",
    })]);
    delete (unmarked.rows[0].externalWait as any).staleDispatchRefusal;
    const held = await markPrFixItem(unmarked.client, {
      repo: "org/repo",
      pr: 90,
      status: "WAITING_EXTERNAL",
      expectedGeneration: 4,
      externalWait: { kind: "external_service", ref: "claimant-lane", evidence: "hand-out declined: claimant belongs to another lane", trigger: { kind: "cooldown_recheck" } },
      handoutScopedAgent: "worker",
    });
    expect(held.mutated).toBe(true);
    expect(unmarked.rows[0]).toMatchObject({ status: "WAITING_EXTERNAL", generation: 4 });
  });

  it("does not mark a genuine wait when an invalidation cleared an eligible dispatch-time claimant", async () => {
    // Invalidation is the first post-dispatch entry and its previous
    // pair (fix-bot/agent-label) was eligible, so the later stamp's
    // NULL previous pair must not witness a refused dispatch.
    const fake = makeClient([makeRow({ status: "QUEUED", retryAt: null, externalWait: null, claimant: "fix-bot", claimantSource: "operator", dispatchedAt: new Date(Date.now() - 60_000) })]);
    fake.history.push(
      {
        itemId: "pf1",
        action: "mark",
        note: "#1695 claimant invalidated: agent/fix-bot is no longer on the issue's reconciled labels; ownership returns to unresolved pending re-resolution.",
        at: new Date(Date.now() - 40_000),
      },
      {
        itemId: "pf1",
        action: "mark",
        note: '#1569 operator claimant stamp: (unset) -> fix-bot (provenance "operator").',
        at: new Date(Date.now() - 30_000),
      },
    );

    const result = await markPrFixItem(fake.client, {
      repo: "org/repo",
      pr: 90,
      status: "WAITING_EXTERNAL",
      expectedGeneration: 4,
      externalWait: { kind: "external_service", ref: "billing-svc", evidence: "billing service returning 503", trigger: { kind: "cooldown_recheck" } },
    });

    expect(result.mutated).toBe(true);
    expect(fake.rows[0]).toMatchObject({ status: "WAITING_EXTERNAL", generation: 4 });
    expect(fake.rows[0].externalWait).not.toHaveProperty("staleDispatchRefusal");
  });

  it("wakes a late refusal when an invalidation cleared a refused dispatch-time claimant", async () => {
    // The ack preceding the invalidation bounds it to post-issuance.
    const fake = makeClient([makeRow({ status: "QUEUED", retryAt: null, externalWait: null, claimant: "fix-bot", claimantSource: "operator", dispatchedAt: new Date(Date.now() - 60_000) })]);
    fake.history.push(
      {
        itemId: "pf1",
        action: "ack",
        status: "QUEUED",
        note: "Hand-out acknowledged for generation 4 by worker.",
        at: new Date(Date.now() - 50_000),
      },
      {
        itemId: "pf1",
        action: "mark",
        note: "#1695 claimant invalidated: agent/rebase-bot is no longer on the issue's reconciled labels; ownership returns to unresolved pending re-resolution.",
        at: new Date(Date.now() - 40_000),
      },
      {
        itemId: "pf1",
        action: "mark",
        note: '#1569 operator claimant stamp: (unset) -> fix-bot (provenance "operator").',
        at: new Date(Date.now() - 30_000),
      },
    );

    const result = await markPrFixItem(fake.client, {
      repo: "org/repo",
      pr: 90,
      status: "WAITING_EXTERNAL",
      expectedGeneration: 4,
      externalWait: { kind: "external_service", ref: "claimant-lane", evidence: "hand-out declined: claimant belongs to another lane", trigger: { kind: "cooldown_recheck" } },
    });

    expect(result.mutated).toBe(true);
    expect(fake.rows[0]).toMatchObject({ status: "QUEUED", generation: 5, retryAt: null });
  });

  it("wakes a late refusal when a hand-out ack precedes the claimant transfer", async () => {
    // The ack is the first post-dispatch history entry and carries no
    // claimant pair; it must be skipped so the transfer behind it can
    // still witness the refused dispatch-time pair.
    const fake = makeClient([makeRow({ status: "QUEUED", retryAt: null, externalWait: null, claimant: "fix-bot", claimantSource: "operator", dispatchedAt: new Date(Date.now() - 60_000) })]);
    fake.history.push(
      {
        itemId: "pf1",
        action: "ack",
        status: "QUEUED",
        note: "Hand-out acknowledged for generation 4 by worker.",
        at: new Date(Date.now() - 50_000),
      },
      {
        itemId: "pf1",
        action: "mark",
        note: '#1695 operator claimant transfer: rebase-bot (provenance "agent-label") -> fix-bot (provenance "operator").',
        at: new Date(Date.now() - 30_000),
      },
    );

    const result = await markPrFixItem(fake.client, {
      repo: "org/repo",
      pr: 90,
      status: "WAITING_EXTERNAL",
      expectedGeneration: 4,
      externalWait: { kind: "external_service", ref: "claimant-lane", evidence: "hand-out declined: claimant belongs to another lane", trigger: { kind: "cooldown_recheck" } },
    });

    expect(result.mutated).toBe(true);
    expect(fake.rows[0]).toMatchObject({ status: "QUEUED", generation: 5, claimant: "fix-bot", retryAt: null });
  });

  it("wakes a late refusal immediately when a capacity handoff precedes the claimant transfer", async () => {
    // A capacity handoff releases the hand-out without touching the
    // claimant pair, so it must be skipped like an ack instead of
    // failing the dispatch-time proof closed.
    const fake = makeClient([makeRow({ status: "QUEUED", retryAt: null, externalWait: null, claimant: "fix-bot", claimantSource: "operator", dispatchedAt: new Date(Date.now() - 60_000) })]);
    fake.history.push(
      {
        itemId: "pf1",
        action: "capacity_handoff",
        status: "QUEUED",
        note: "Capacity exhausted: gpu; attempt generation 4 released by worker without consuming retry budget; item stays QUEUED.",
        at: new Date(Date.now() - 50_000),
      },
      {
        itemId: "pf1",
        action: "mark",
        note: '#1695 operator claimant transfer: rebase-bot (provenance "agent-label") -> fix-bot (provenance "operator").',
        at: new Date(Date.now() - 30_000),
      },
    );

    const result = await markPrFixItem(fake.client, {
      repo: "org/repo",
      pr: 90,
      status: "WAITING_EXTERNAL",
      expectedGeneration: 4,
      externalWait: { kind: "external_service", ref: "claimant-lane", evidence: "hand-out declined: claimant belongs to another lane", trigger: { kind: "cooldown_recheck" } },
    });

    expect(result.mutated).toBe(true);
    expect(fake.rows[0]).toMatchObject({ status: "QUEUED", generation: 5, claimant: "fix-bot", retryAt: null });
    expect(fenceHistory(fake.history)).toHaveLength(1);
  });

  it("fails closed when a capacity handoff precedes an unparseable mark entry", async () => {
    const fake = makeClient([makeRow({ status: "QUEUED", retryAt: null, externalWait: null, claimant: "fix-bot", claimantSource: "operator", dispatchedAt: new Date(Date.now() - 60_000) })]);
    fake.history.push(
      {
        itemId: "pf1",
        action: "capacity_handoff",
        status: "QUEUED",
        note: "Capacity exhausted: gpu; attempt generation 4 released by worker without consuming retry budget; item stays QUEUED.",
        at: new Date(Date.now() - 50_000),
      },
      {
        itemId: "pf1",
        action: "mark",
        note: "Operator note with no claimant pair.",
        at: new Date(Date.now() - 30_000),
      },
    );

    const result = await markPrFixItem(fake.client, {
      repo: "org/repo",
      pr: 90,
      status: "WAITING_EXTERNAL",
      expectedGeneration: 4,
      externalWait: { kind: "external_service", ref: "billing-svc", evidence: "billing service returning 503", trigger: { kind: "cooldown_recheck" } },
    });

    expect(result.mutated).toBe(true);
    expect(fake.rows[0]).toMatchObject({ status: "WAITING_EXTERNAL", generation: 4 });
    expect(fake.rows[0].externalWait).not.toHaveProperty("ownershipRefusal");
    expect(fake.rows[0].externalWait).not.toHaveProperty("staleDispatchRefusal");
  });

  it("does not mark a genuine wait when only a hand-out ack follows the dispatch", async () => {
    const fake = makeClient([makeRow({ status: "QUEUED", retryAt: null, externalWait: null, claimant: "fix-bot", claimantSource: "operator", dispatchedAt: new Date(Date.now() - 60_000) })]);
    fake.history.push({
      itemId: "pf1",
      action: "ack",
      status: "QUEUED",
      note: "Hand-out acknowledged for generation 4 by worker.",
      at: new Date(Date.now() - 50_000),
    });

    const result = await markPrFixItem(fake.client, {
      repo: "org/repo",
      pr: 90,
      status: "WAITING_EXTERNAL",
      expectedGeneration: 4,
      externalWait: { kind: "external_service", ref: "billing-svc", evidence: "billing service returning 503", trigger: { kind: "cooldown_recheck" } },
    });

    expect(result.mutated).toBe(true);
    expect(fake.rows[0]).toMatchObject({ status: "WAITING_EXTERNAL", generation: 4 });
    expect(fake.rows[0].externalWait).not.toHaveProperty("staleDispatchRefusal");
  });

  it("does not mark a wait after a clear-then-stamp over an eligible dispatch-time claimant", async () => {
    const fake = makeClient([makeRow({ status: "QUEUED", retryAt: null, externalWait: null, claimant: "fix-bot", claimantSource: "operator", dispatchedAt: new Date(Date.now() - 60_000) })]);
    fake.history.push(
      {
        itemId: "pf1",
        action: "mark",
        note: '#1695 operator claimant clear: fix-bot (provenance "operator") -> (unset).',
        at: new Date(Date.now() - 40_000),
      },
      {
        itemId: "pf1",
        action: "mark",
        note: '#1569 operator claimant stamp: (unset) -> fix-bot (provenance "operator").',
        at: new Date(Date.now() - 30_000),
      },
    );

    const result = await markPrFixItem(fake.client, {
      repo: "org/repo",
      pr: 90,
      status: "WAITING_EXTERNAL",
      expectedGeneration: 4,
      externalWait: { kind: "external_service", ref: "billing-svc", evidence: "billing service returning 503", trigger: { kind: "cooldown_recheck" } },
    });

    expect(result.mutated).toBe(true);
    expect(fake.rows[0]).toMatchObject({ status: "WAITING_EXTERNAL", generation: 4 });
    expect(fake.rows[0].externalWait).not.toHaveProperty("staleDispatchRefusal");
  });

  it("propagates a persistent failure of the immediate stale-dispatch wake", async () => {
    const fake = makeClient([makeRow({ status: "QUEUED", retryAt: null, externalWait: null, claimant: "fix-bot", claimantSource: "operator", dispatchedAt: new Date(Date.now() - 60_000) })]);
    fake.history.push(
      {
        itemId: "pf1",
        action: "ack",
        status: "QUEUED",
        note: "Hand-out acknowledged for generation 4 by worker.",
        at: new Date(Date.now() - 50_000),
      },
      {
        itemId: "pf1",
        action: "mark",
        note: '#1695 operator claimant transfer: rebase-bot (provenance "agent-label") -> fix-bot (provenance "operator").',
        at: new Date(Date.now() - 30_000),
      },
    );
    const originalTransaction = fake.client.$transaction;
    let txCalls = 0;
    (fake.client as any).$transaction = async (fn: any) => {
      txCalls += 1;
      if (txCalls >= 2) throw new Error("persistent wake failure");
      return originalTransaction(fn);
    };

    await expect(markPrFixItem(fake.client, {
      repo: "org/repo",
      pr: 90,
      status: "WAITING_EXTERNAL",
      expectedGeneration: 4,
      externalWait: { kind: "external_service", ref: "claimant-lane", evidence: "hand-out declined: claimant belongs to another lane", trigger: { kind: "cooldown_recheck" } },
    })).rejects.toThrow("persistent wake failure");
    expect(fake.rows[0]).toMatchObject({ status: "WAITING_EXTERNAL", generation: 4 });
    expect(fake.rows[0].externalWait).toMatchObject({ staleDispatchRefusal: true });
  });

  it("prefers the recorded eligible dispatched pair over a post-dispatch refused->eligible history entry", async () => {
    const fake = makeClient([makeRow({
      status: "QUEUED", retryAt: null, externalWait: null,
      claimant: "fix-bot", claimantSource: "operator",
      dispatchedAt: new Date(Date.now() - 60_000),
      dispatchedClaimant: "fix-bot", dispatchedClaimantSource: "operator",
    })]);
    fake.history.push({
      itemId: "pf1",
      action: "mark",
      note: '#1695 operator claimant transfer: rebase-bot (provenance "agent-label") -> fix-bot (provenance "operator").',
      at: new Date(Date.now() - 30_000),
    });

    const result = await markPrFixItem(fake.client, {
      repo: "org/repo",
      pr: 90,
      status: "WAITING_EXTERNAL",
      expectedGeneration: 4,
      externalWait: { kind: "external_service", ref: "billing-svc", evidence: "billing service returning 503", trigger: { kind: "cooldown_recheck" } },
    });

    expect(result.mutated).toBe(true);
    expect(fake.rows[0]).toMatchObject({ status: "WAITING_EXTERNAL", generation: 4 });
    expect(fake.rows[0].externalWait).not.toHaveProperty("ownershipRefusal");
    expect(fake.rows[0].externalWait).not.toHaveProperty("staleDispatchRefusal");
  });

  it("stamps staleDispatchRefusal from the recorded refused dispatched pair when the wait-time gate authorizes", async () => {
    const fake = makeClient([makeRow({
      status: "QUEUED", retryAt: null, externalWait: null,
      claimant: "fix-bot", claimantSource: "operator",
      dispatchedAt: new Date(Date.now() - 60_000),
      dispatchedClaimant: "rebase-bot", dispatchedClaimantSource: "agent-label",
    })]);

    const result = await markPrFixItem(fake.client, {
      repo: "org/repo",
      pr: 90,
      status: "WAITING_EXTERNAL",
      expectedGeneration: 4,
      externalWait: cooldownWait,
    });

    expect(result.mutated).toBe(true);
    expect(fake.rows[0]).toMatchObject({ status: "WAITING_EXTERNAL", generation: 4 });
    expect(fake.rows[0].externalWait).toMatchObject({ staleDispatchRefusal: true });
    expect(fake.rows[0].externalWait).not.toHaveProperty("ownershipRefusal");
  });

  it("does not log a refusal for the internal previous-pair evaluation", async () => {
    const fake = makeClient([makeRow({ status: "QUEUED", retryAt: null, externalWait: null, ...noDispatch })]);
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);

    await transferPrFixClaimant(fake.client, { repo: "org/repo", pr: 90, claimant: "fix-bot" });

    expect(info).not.toHaveBeenCalled();
    expect(fake.rows[0]).toMatchObject({ status: "QUEUED", generation: 5 });
    info.mockRestore();
  });
});

describe("wakeCooldownWaitAfterClaimantChange (#1980 forge-checkable waits)", () => {
  it("wakes a marked upstream-PR cooldown only when the dependency is merged", async () => {
    const wait = { ...cooldownWait, ownershipRefusal: "rebase-executor-claimant" as const };
    const merged = makeClient([makeRow({ externalWait: wait, claimant: "fix-bot", claimantSource: "operator", ...noDispatch })]);
    const landed = await wakeCooldownWaitAfterClaimantChange(merged.client, merged.rows[0], {
      fetchPullRequestState: async () => ({ state: "merged", mergedAt: "2026-12-30T00:00:00.000Z" }),
    });
    expect(landed).toBe(true);
    expect(merged.rows[0]).toMatchObject({ status: "QUEUED", generation: 5, retryAt: null });

    const open = makeClient([makeRow({ externalWait: wait, claimant: "fix-bot", claimantSource: "operator", ...noDispatch })]);
    const preserved = await wakeCooldownWaitAfterClaimantChange(open.client, open.rows[0], {
      fetchPullRequestState: async () => ({ state: "open", mergedAt: null }),
    });
    expect(preserved).toBe(false);
    expect(open.rows[0]).toMatchObject({ status: "WAITING_EXTERNAL", generation: 4, claimant: "fix-bot" });
    expect(open.rows[0].externalWait).toEqual(wait);
  });

  it("wakes a marked external_service cooldown on the verified flip, with no forge predicate to prove", async () => {
    const fake = makeClient([makeRow({ externalWait: markedCooldownWait, claimant: "fix-bot", claimantSource: "operator", ...noDispatch })]);

    const landed = await wakeCooldownWaitAfterClaimantChange(fake.client, fake.rows[0]);

    expect(landed).toBe(true);
    expect(fake.rows[0]).toMatchObject({ status: "QUEUED", generation: 5, retryAt: null });
  });

  it("does not wake an unmarked external_service cooldown", async () => {
    const unmarked = { ...markedCooldownWait };
    delete (unmarked as { ownershipRefusal?: string }).ownershipRefusal;
    const fake = makeClient([makeRow({ externalWait: unmarked, claimant: "fix-bot", claimantSource: "operator", ...noDispatch })]);

    const landed = await wakeCooldownWaitAfterClaimantChange(fake.client, fake.rows[0]);

    expect(landed).toBe(false);
    expect(fake.rows[0]).toMatchObject({ status: "WAITING_EXTERNAL", generation: 4 });
    expect(fake.rows[0].externalWait).toEqual(unmarked);
  });

  it("wakes a stale-dispatch cooldown without an ownership-refusal marker", async () => {
    const wait = { ...markedCooldownWait, staleDispatchRefusal: true };
    delete (wait as { ownershipRefusal?: string }).ownershipRefusal;
    const fake = makeClient([makeRow({ externalWait: wait, claimant: "fix-bot", claimantSource: "operator", ...noDispatch })]);

    const landed = await wakeCooldownWaitAfterClaimantChange(fake.client, fake.rows[0]);

    expect(landed).toBe(true);
    expect(fake.rows[0]).toMatchObject({ status: "QUEUED", generation: 5, retryAt: null });
  });

  it("does not wake a marked cooldown wait when the dependency read is unknown", async () => {
    const wait = { ...cooldownWait, ownershipRefusal: "unresolved" as const };
    const fake = makeClient([makeRow({ externalWait: wait, claimant: "fix-bot", claimantSource: "operator", ...noDispatch })]);

    const landed = await wakeCooldownWaitAfterClaimantChange(fake.client, fake.rows[0], {
      fetchPullRequestState: async () => ({ state: null, mergedAt: null }),
    });

    expect(landed).toBe(false);
    expect(fake.rows[0]).toMatchObject({ status: "WAITING_EXTERNAL", generation: 4 });
  });
});
