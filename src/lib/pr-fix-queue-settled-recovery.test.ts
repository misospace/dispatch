/**
 * Settled acknowledged generation recovery (#1840) — the regression suite for
 * the incident shape:
 *
 *   a PR-fix item is QUEUED at generation g, handed out and ACKNOWLEDGED, the
 *   attempt ended (its run reported) but the queue row still holds the
 *   acknowledgement, the acknowledging worker is busy elsewhere, and new
 *   actionable evidence arrived.
 *
 * The row was stranded: the acknowledgement pins the generation, the holder is
 * skipped for re-hand, and the reclaim ladder reads the busy agent's activity
 * as proof of attempt liveness. The recovery must open exactly ONE fresh
 * generation so an eligible worker can pick the work up again — and must not
 * do so while a writer is still live, while the writer's state is unknown, or
 * without new actionable evidence.
 */
import { describe, expect, it, vi, beforeEach } from "vitest";
import { recoverSettledAcknowledgedPrFixGenerations } from "@/lib/pr-fix-queue";
import { classifyPrFixAttemptWriter, prFixSettlementGraceMs } from "@/lib/pr-fix-queue/attempt-writer";
import { requeuePrFixItem } from "@/lib/pr-fix-queue/requeue";

const githubPrsMocks = vi.hoisted(() => ({
  fetchPullRequestHeadSha: vi.fn(async (_repo: string, _pr: number): Promise<string | null> => null),
  fetchPullRequestState: vi.fn(async (_repo: string, _pr: number) => ({ state: "open", mergedAt: null })),
}));

vi.mock("@/lib/github-prs", () => ({
  fetchPullRequestHeadSha: githubPrsMocks.fetchPullRequestHeadSha,
  fetchPullRequestState: githubPrsMocks.fetchPullRequestState,
}));

const REPO = "org/repo";
const PR = 42;
const AGENT = "worker";

interface FakeOptions {
  /** Attempt-scoped run rows (the #1183 attempt identity). */
  runs?: Array<{ id: string; agentName: string; itemId: string; generation: number; finishedAt: Date | null }>;
  /** Rows handed to the fake; the same objects the fake mutates in place. */
  items?: any[];
}

function arrayPin(condition: any, actual: unknown): boolean {
  if (condition === undefined) return true;
  return JSON.stringify((actual as any[]) ?? []) === JSON.stringify(condition.equals ?? []);
}

/** Apply a Prisma-shaped patch (atomic increments included) to a row. */
function applyData(row: any, data: Record<string, any>): void {
  for (const [key, value] of Object.entries(data)) {
    if (value && typeof value === "object" && typeof value.increment === "number") {
      row[key] = (row[key] ?? 0) + value.increment;
    } else if (value && typeof value === "object" && Array.isArray(value.push)) {
      const existing: any[] = Array.isArray(row[key]) ? row[key] : [];
      row[key] = [...existing, ...value.push.filter((entry: any) => !existing.includes(entry))];
    } else {
      row[key] = value;
    }
  }
}

/**
 * A minimal in-memory queue client. It mirrors the CAS semantics the recovery
 * depends on (generation/status/dispatch-stamp pins and the hand-out array
 * pins) so a lost race is a no-op, exactly like the real engine.
 */
function makeClient(options: FakeOptions = {}) {
  const items: any[] = options.items ?? [];
  const history: any[] = [];
  const runs = options.runs ?? [];
  let seq = 0;
  const client: any = {
    items,
    history,
    runs,
    inTransaction: false,
    hooks: { beforeUpdateMany: null },
    $transaction: async (fn: any) => {
      client.inTransaction = true;
      try {
        return await fn(client);
      } finally {
        client.inTransaction = false;
      }
    },
    agentRun: {
      findFirst: async ({ where, orderBy }: any) => {
        const w = where ?? {};
        let matches = runs.filter(
          (r) =>
            (w.prFixQueueItemId === undefined || r.itemId === w.prFixQueueItemId) &&
            (w.prFixGeneration === undefined || r.generation === w.prFixGeneration) &&
            (w.finishedAt === undefined ||
              (w.finishedAt === null ? r.finishedAt == null : r.finishedAt === w.finishedAt)),
        );
        if (orderBy?.finishedAt === "desc") {
          // Mirror the production ordering: the LATEST finished run governs.
          matches = [...matches].sort((a, b) => {
            const at = a.finishedAt ? a.finishedAt.getTime() : -Infinity;
            const bt = b.finishedAt ? b.finishedAt.getTime() : -Infinity;
            return bt - at;
          });
        }
        return matches[0] ?? null;
      },
    },
    issue: {
      findFirst: async () => null,
    },
    prFixHistory: {
      create: async ({ data }: any) => {
        const row = { id: `history-${++seq}`, at: new Date(), ...data };
        history.push(row);
        return row;
      },
    },
    prFixQueueItem: {
      findUnique: async ({ where }: any) => {
        if (where.id !== undefined) return items.find((i) => i.id === where.id) ?? null;
        return items.find((i) => i.repo === where.repo_pr.repo && i.pr === where.repo_pr.pr) ?? null;
      },
      findMany: async ({ where, take, cursor, skip }: any) => {
        let rows = items.filter((i) => {
          if (where?.status !== undefined && i.status !== where.status) return false;
          if (where?.dispatchedGeneration?.not !== undefined && i.dispatchedGeneration == null) return false;
          return true;
        });
        rows = rows.sort(
          (a, b) => new Date(a.dispatchedAt ?? 0).getTime() - new Date(b.dispatchedAt ?? 0).getTime(),
        );
        if (cursor?.id) {
          const idx = rows.findIndex((r) => r.id === cursor.id);
          if (idx >= 0) rows = rows.slice(idx + (skip ?? 0));
        }
        if (typeof take === "number") rows = rows.slice(0, take);
        return rows;
      },
      update: async ({ where, data }: any) => {
        const row = items.find((i) => i.id === where.id);
        if (!row) throw new Error("record to update does not exist");
        applyData(row, data);
        return row;
      },
      updateMany: async ({ where, data }: any) => {
        client.hooks.beforeUpdateMany?.();
        client.hooks.beforeUpdateMany = null;
        const matches = items.filter(
          (i) =>
            (where.id === undefined || i.id === where.id) &&
            (where.generation === undefined || i.generation === where.generation) &&
            (where.status === undefined || i.status === where.status) &&
            (where.dispatchedGeneration === undefined ||
              i.dispatchedGeneration === where.dispatchedGeneration) &&
            arrayPin(where.handoutAcks, i.handoutAcks) &&
            arrayPin(where.handoutAckTimes, i.handoutAckTimes) &&
            arrayPin(where.handoutReceipts, i.handoutReceipts) &&
            arrayPin(where.agentHandouts, i.agentHandouts),
        );
        for (const match of matches) applyData(match, data);
        return { count: matches.length };
      },
    },
  };
  return client;
}

/**
 * The incident row: QUEUED at generation 3, handed out at that generation,
 * acknowledged, with the attempt's evidence boundary stamped.
 */
function stuckRow(overrides: Record<string, any> = {}): any {
  return {
    id: "item-1",
    repo: REPO,
    pr: PR,
    issue: null,
    branch: "feature",
    lane: "NORMAL",
    type: "REVIEW_FEEDBACK",
    reason: "review requested changes",
    feedback: [],
    evidenceKeys: [],
    status: "QUEUED",
    outcome: null,
    decisionDetail: null,
    generation: 3,
    queuedAt: new Date("2026-01-01T00:00:00Z"),
    updatedAt: new Date("2026-01-01T00:00:00Z"),
    url: null,
    title: "a pull request",
    headSha: "aaaaaaa",
    attemptHeadSha: "aaaaaaa",
    attemptType: null,
    fixAttempts: 2,
    stagnationCount: 0,
    dispatchedGeneration: 3,
    dispatchedAt: new Date("2026-01-01T01:00:00Z"),
    handoutReceipts: [`hnd_0123456789abcdef@${AGENT}@3`],
    postDispatchEvidenceKeys: ["review:org/repo#42:99@bbbbbbb"],
    agentHandouts: [`${AGENT}@3`],
    handoutAcks: [`${AGENT}@3`],
    handoutAckTimes: ["2026-01-01T01:05:00Z"],
    handoutReclaims: 0,
    retryAt: null,
    evidenceSequence: 4,
    attemptEvidenceWatermark: 3,
    externalWait: null,
    externalWaitBy: null,
    staleDisposition: false,
    disposedAt: null,
    disposedEvidence: null,
    recoveryAppliedAt: null,
    claimant: AGENT,
    claimantSource: "label",
    ...overrides,
  };
}

/** The attempt-scoped run row the report path stamps (#1183). */
function settledRun(overrides: Partial<{ id: string; finishedAt: Date | null }> = {}) {
  return {
    id: overrides.id ?? "run-1",
    agentName: AGENT,
    itemId: "item-1",
    generation: 3,
    finishedAt: overrides.finishedAt === undefined ? new Date("2026-01-01T02:00:00Z") : overrides.finishedAt,
  };
}

const alwaysOpen = async () => false;
const alwaysActionable = async () => true;

beforeEach(() => {
  vi.clearAllMocks();
  githubPrsMocks.fetchPullRequestHeadSha.mockResolvedValue(null);
  githubPrsMocks.fetchPullRequestState.mockResolvedValue({ state: "open", mergedAt: null });
});

describe("attempt writer classification (#1840)", () => {
  it("reads a finished attempt-scoped run as settled", async () => {
    const client = makeClient({ runs: [settledRun()] });

    const evidence = await classifyPrFixAttemptWriter(client, { itemId: "item-1", generation: 3 });

    expect(evidence.state).toBe("settled");
    expect(evidence.runId).toBe("run-1");
    expect(evidence.finishedAt).toBeInstanceOf(Date);
  });

  it("reads a finished run inside the settlement grace as settling, not settled", async () => {
    const finishedAt = new Date("2026-01-01T02:00:00Z");
    const client = makeClient({ runs: [settledRun({ finishedAt })] });

    const evidence = await classifyPrFixAttemptWriter(client, {
      itemId: "item-1",
      generation: 3,
      now: new Date(finishedAt.getTime() + prFixSettlementGraceMs() - 1),
    });

    expect(evidence.state).toBe("settling");
    expect(evidence.runId).toBe("run-1");
    expect(evidence.finishedAt).toBeInstanceOf(Date);
  });

  it("reads a finished run at the settlement grace boundary as settled", async () => {
    const finishedAt = new Date("2026-01-01T02:00:00Z");
    const client = makeClient({ runs: [settledRun({ finishedAt })] });

    const evidence = await classifyPrFixAttemptWriter(client, {
      itemId: "item-1",
      generation: 3,
      now: new Date(finishedAt.getTime() + prFixSettlementGraceMs()),
    });

    expect(evidence.state).toBe("settled");
  });

  it("lets the latest finished run govern when an attempt reported twice", async () => {
    const earlyAt = new Date("2026-01-01T02:00:00Z");
    const lateAt = new Date("2026-01-01T03:00:00Z");
    const client = makeClient({
      runs: [
        settledRun({ id: "run-early", finishedAt: earlyAt }),
        settledRun({ id: "run-late", finishedAt: lateAt }),
      ],
    });

    // The early run is past the grace, but the late report is still inside
    // it: the attempt's settlement may still be resolving.
    const evidence = await classifyPrFixAttemptWriter(client, {
      itemId: "item-1",
      generation: 3,
      now: new Date(lateAt.getTime() + prFixSettlementGraceMs() - 1),
    });

    expect(evidence.state).toBe("settling");
    expect(evidence.runId).toBe("run-late");
  });

  it("reads an unfinished attempt-scoped run as a live writer", async () => {
    const client = makeClient({ runs: [settledRun({ finishedAt: null })] });

    const evidence = await classifyPrFixAttemptWriter(client, { itemId: "item-1", generation: 3 });

    expect(evidence.state).toBe("live");
  });

  it("reads a run for another generation as no evidence at all", async () => {
    const client = makeClient({ runs: [{ ...settledRun(), generation: 2 }] });

    const evidence = await classifyPrFixAttemptWriter(client, { itemId: "item-1", generation: 3 });

    expect(evidence.state).toBe("unknown");
  });

  it("fails closed when the run ledger cannot be read", async () => {
    const client = makeClient();
    client.agentRun.findFirst = async () => {
      throw new Error("ledger unavailable");
    };

    const evidence = await classifyPrFixAttemptWriter(client, { itemId: "item-1", generation: 3 });

    expect(evidence.state).toBe("unknown");
  });

  it("fails closed when the run surface is absent", async () => {
    const client = makeClient();
    delete client.agentRun;

    const evidence = await classifyPrFixAttemptWriter(client, { itemId: "item-1", generation: 3 });

    expect(evidence.state).toBe("unknown");
  });

  it("reports the publication (moved head) as audit context only", async () => {
    const client = makeClient({ runs: [settledRun()] });

    const evidence = await classifyPrFixAttemptWriter(client, {
      itemId: "item-1",
      generation: 3,
      headSha: "bbbbbbb",
      attemptHeadSha: "aaaaaaa",
    });

    expect(evidence.state).toBe("settled");
    expect(evidence.published).toBe(true);
  });
});

describe("settled acknowledged generation recovery (#1840)", () => {
  it("reopens a settled acknowledged generation as exactly one fresh generation", async () => {
    const row = stuckRow();
    const client = makeClient({ items: [row], runs: [settledRun()] });

    const report = await recoverSettledAcknowledgedPrFixGenerations(client, {
      isPrMergedOrClosed: alwaysOpen,
      hasActionableEvidence: alwaysActionable,
    });

    expect(report.recovered).toBe(1);
    expect(row.generation).toBe(4);
    expect(row.status).toBe("QUEUED");
    // The stale hand-out state is released: the fresh generation is not
    // "already handed" to the previous holder any more.
    expect(row.handoutAcks).toEqual([]);
    expect(row.handoutAckTimes).toEqual([]);
    expect(row.handoutReceipts).toEqual([]);
    expect(row.agentHandouts).toEqual([]);
    expect(row.dispatchedGeneration).toBeNull();
    expect(row.dispatchedAt).toBeNull();
    expect(row.postDispatchEvidenceKeys).toEqual([]);
    // The fresh attempt is baselined at the head observed now.
    expect(row.attemptHeadSha).toBe("aaaaaaa");
    expect(client.history.at(-1)).toMatchObject({ action: "reclaim", status: "QUEUED" });
  });

  it("recovers even when the acknowledging worker is busy elsewhere", async () => {
    const row = stuckRow();
    const client = makeClient({ items: [row], runs: [settledRun()] });

    const report = await recoverSettledAcknowledgedPrFixGenerations(client, {
      isPrMergedOrClosed: alwaysOpen,
      hasActionableEvidence: alwaysActionable,
    });

    expect(report.recovered).toBe(1);
    expect(report.skippedUnknownWriter).toBe(0);
    expect(row.generation).toBe(4);
  });

  it("keeps a live writer's generation", async () => {
    const row = stuckRow();
    const client = makeClient({ items: [row], runs: [settledRun({ finishedAt: null })] });

    const report = await recoverSettledAcknowledgedPrFixGenerations(client, {
      isPrMergedOrClosed: alwaysOpen,
      hasActionableEvidence: alwaysActionable,
    });

    expect(report.recovered).toBe(0);
    expect(report.skippedLiveWriter).toBe(1);
    expect(row.generation).toBe(3);
    expect(row.handoutAcks).toEqual([`${AGENT}@3`]);
  });

  it("keeps a generation whose writer state is unknown", async () => {
    const row = stuckRow();
    const client = makeClient({ items: [row], runs: [] });

    const report = await recoverSettledAcknowledgedPrFixGenerations(client, {
      isPrMergedOrClosed: alwaysOpen,
      hasActionableEvidence: alwaysActionable,
    });

    expect(report.recovered).toBe(0);
    expect(report.skippedUnknownWriter).toBe(1);
    expect(row.generation).toBe(3);
  });

  it("keeps a generation whose report is still settling", async () => {
    // #1840 review: the report route persists the finished run BEFORE it
    // settles the queue row. A scan inside that window must not reopen the
    // generation — the in-flight settlement would be fenced out as stale and
    // its terminal outcome lost.
    const row = stuckRow();
    const client = makeClient({ items: [row], runs: [settledRun({ finishedAt: new Date() })] });

    const report = await recoverSettledAcknowledgedPrFixGenerations(client, {
      isPrMergedOrClosed: alwaysOpen,
      hasActionableEvidence: alwaysActionable,
    });

    expect(report.recovered).toBe(0);
    expect(report.skippedSettling).toBe(1);
    expect(row.generation).toBe(3);
    expect(row.handoutAcks).toEqual([`${AGENT}@3`]);
  });

  it("recovers the same generation once the settlement grace has elapsed", async () => {
    const row = stuckRow();
    const finishedAt = new Date("2026-01-01T02:00:00Z");
    const client = makeClient({ items: [row], runs: [settledRun({ finishedAt })] });

    const report = await recoverSettledAcknowledgedPrFixGenerations(client, {
      now: new Date(finishedAt.getTime() + prFixSettlementGraceMs() + 1000),
      isPrMergedOrClosed: alwaysOpen,
      hasActionableEvidence: alwaysActionable,
    });

    expect(report.recovered).toBe(1);
    expect(report.skippedSettling).toBe(0);
    expect(row.generation).toBe(4);
  });

  it("keeps a settled generation with no new actionable evidence", async () => {
    const row = stuckRow({ postDispatchEvidenceKeys: [] });
    const client = makeClient({ items: [row], runs: [settledRun()] });

    const report = await recoverSettledAcknowledgedPrFixGenerations(client, {
      isPrMergedOrClosed: alwaysOpen,
      hasActionableEvidence: alwaysActionable,
    });

    expect(report.recovered).toBe(0);
    expect(report.skippedNoActionableEvidence).toBe(1);
    expect(row.generation).toBe(3);
  });

  it("does not recover twice when the same evidence is observed again", async () => {
    const row = stuckRow();
    const client = makeClient({ items: [row], runs: [settledRun()] });

    const first = await recoverSettledAcknowledgedPrFixGenerations(client, {
      isPrMergedOrClosed: alwaysOpen,
      hasActionableEvidence: alwaysActionable,
    });
    const second = await recoverSettledAcknowledgedPrFixGenerations(client, {
      isPrMergedOrClosed: alwaysOpen,
      hasActionableEvidence: alwaysActionable,
    });

    expect(first.recovered).toBe(1);
    expect(second.recovered).toBe(0);
    expect(row.generation).toBe(4);
  });

  it("ignores an acknowledgement that names an older generation", async () => {
    const row = stuckRow({ handoutAcks: [`${AGENT}@2`], handoutAckTimes: ["2026-01-01T01:05:00Z"] });
    const client = makeClient({ items: [row], runs: [settledRun()] });

    const report = await recoverSettledAcknowledgedPrFixGenerations(client, {
      isPrMergedOrClosed: alwaysOpen,
      hasActionableEvidence: alwaysActionable,
    });

    expect(report.recovered).toBe(0);
    expect(report.skippedNotAcknowledged).toBe(1);
    expect(row.generation).toBe(3);
  });

  it("resets the stagnation budget when the attempt published its work", async () => {
    const row = stuckRow({ headSha: "bbbbbbb", attemptHeadSha: "aaaaaaa", stagnationCount: 2 });
    const client = makeClient({ items: [row], runs: [settledRun()] });

    await recoverSettledAcknowledgedPrFixGenerations(client, {
      isPrMergedOrClosed: alwaysOpen,
      hasActionableEvidence: alwaysActionable,
    });

    expect(row.stagnationCount).toBe(0);
    expect(row.fixAttempts).toBe(3);
  });

  it("recovers after a restart — the decision comes from the persisted row", async () => {
    const row = stuckRow();
    const first = makeClient({ items: [row], runs: [settledRun()] });
    await recoverSettledAcknowledgedPrFixGenerations(first, {
      isPrMergedOrClosed: alwaysOpen,
      hasActionableEvidence: alwaysActionable,
    });

    // A restarted process re-reads the row: the acknowledgement is gone, so
    // the row is no longer in the stuck shape and nothing is recovered twice.
    const restarted = makeClient({ items: [row], runs: [settledRun()] });
    const report = await recoverSettledAcknowledgedPrFixGenerations(restarted, {
      isPrMergedOrClosed: alwaysOpen,
      hasActionableEvidence: alwaysActionable,
    });

    expect(report.recovered).toBe(0);
    expect(row.generation).toBe(4);
  });

  it("defers a merged or closed PR to the terminal reap", async () => {
    const row = stuckRow();
    const client = makeClient({ items: [row], runs: [settledRun()] });

    const report = await recoverSettledAcknowledgedPrFixGenerations(client, {
      isPrMergedOrClosed: async () => true,
      hasActionableEvidence: alwaysActionable,
    });

    expect(report.recovered).toBe(0);
    expect(report.skippedClosed).toBe(1);
    expect(row.generation).toBe(3);
  });

  it("defers a PR whose state cannot be determined", async () => {
    const row = stuckRow();
    const client = makeClient({ items: [row], runs: [settledRun()] });

    const report = await recoverSettledAcknowledgedPrFixGenerations(client, {
      isPrMergedOrClosed: async () => null,
      hasActionableEvidence: alwaysActionable,
    });

    expect(report.recovered).toBe(0);
    expect(row.generation).toBe(3);
  });

  it("no-ops when a concurrent hand-out lands in the read→write gap", async () => {
    const row = stuckRow();
    const client = makeClient({ items: [row], runs: [settledRun()] });
    client.hooks.beforeUpdateMany = () => {
      // A second worker is handed the same generation in the gap: the row's
      // hand-out state changes, so the pinned write must not land.
      row.agentHandouts = [`${AGENT}@3`, "other@3"];
      row.handoutReceipts = [...row.handoutReceipts, "hnd_ffffffffffffffff@other@3"];
    };

    const report = await recoverSettledAcknowledgedPrFixGenerations(client, {
      isPrMergedOrClosed: alwaysOpen,
      hasActionableEvidence: alwaysActionable,
    });

    expect(report.recovered).toBe(0);
    expect(row.generation).toBe(3);
    expect(row.handoutAcks).toEqual([`${AGENT}@3`]);
  });

  it("never touches a genuine hold", async () => {
    const blocked = stuckRow({ id: "item-blocked", status: "BLOCKED", lane: "NEEDS_HUMAN" });
    const parked = stuckRow({ id: "item-parked", status: "PARKED" });
    const client = makeClient({ items: [blocked, parked], runs: [settledRun()] });

    const report = await recoverSettledAcknowledgedPrFixGenerations(client, {
      isPrMergedOrClosed: alwaysOpen,
      hasActionableEvidence: alwaysActionable,
    });

    expect(report.recovered).toBe(0);
    expect(report.examined).toBe(0);
    expect(blocked.status).toBe("BLOCKED");
    expect(parked.status).toBe("PARKED");
  });

  it("uses the post-dispatch actionability contract (published verification)", async () => {
    const row = stuckRow({
      postDispatchEvidenceKeys: ["check_run:org/repo#42:7@bbbbbbb"],
    });
    const client = makeClient({ items: [row], runs: [settledRun()] });
    // The recorded check ran on the CURRENT head: still actionable.
    githubPrsMocks.fetchPullRequestHeadSha.mockResolvedValue("bbbbbbb");

    const report = await recoverSettledAcknowledgedPrFixGenerations(client, {
      isPrMergedOrClosed: alwaysOpen,
    });

    expect(report.recovered).toBe(1);
    expect(row.generation).toBe(4);
  });

  it("does not reopen on a check that ran on a superseded head", async () => {
    const row = stuckRow({
      postDispatchEvidenceKeys: ["check_run:org/repo#42:7@bbbbbbb"],
    });
    const client = makeClient({ items: [row], runs: [settledRun()] });
    githubPrsMocks.fetchPullRequestHeadSha.mockResolvedValue("ccccccc");

    const report = await recoverSettledAcknowledgedPrFixGenerations(client, {
      isPrMergedOrClosed: alwaysOpen,
    });

    expect(report.recovered).toBe(0);
    expect(row.generation).toBe(3);
  });
});

describe("operator release of a QUEUED handed-out row (#1840)", () => {
  it("releases an acknowledged QUEUED row as a fresh generation", async () => {
    const row = stuckRow();
    const client = makeClient({ items: [row], runs: [settledRun()] });

    const updated = await requeuePrFixItem(client as any, { repo: REPO, pr: PR, note: null, isPrMergedOrClosed: false });

    expect(updated).not.toBeNull();
    expect(row.generation).toBe(4);
    expect(row.status).toBe("QUEUED");
    expect(row.handoutAcks).toEqual([]);
    expect(row.handoutAckTimes).toEqual([]);
    expect(row.handoutReceipts).toEqual([]);
    expect(row.agentHandouts).toEqual([]);
    expect(row.dispatchedGeneration).toBeNull();
    expect(row.dispatchedAt).toBeNull();
    expect(row.fixAttempts).toBe(1);
    expect(client.history.at(-1)).toMatchObject({ action: "requeue", status: "QUEUED" });
  });

  it("still refuses a QUEUED row that was never handed out", async () => {
    const row = stuckRow({ dispatchedGeneration: null, dispatchedAt: null, handoutAcks: [], handoutAckTimes: [], agentHandouts: [], handoutReceipts: [] });
    const client = makeClient({ items: [row], runs: [] });

    await expect(
      requeuePrFixItem(client as any, { repo: REPO, pr: PR, note: null, isPrMergedOrClosed: false }),
    ).rejects.toThrow(/never handed out/);
    expect(row.generation).toBe(3);
  });

  it("refuses a QUEUED row whose stamp names an older generation, with a distinct reason", async () => {
    const row = stuckRow({ dispatchedGeneration: 2 });
    const client = makeClient({ items: [row], runs: [] });

    // Distinct from the never-handed-out refusal: this row WAS handed out, at
    // a generation that no longer exists.
    await expect(
      requeuePrFixItem(client as any, { repo: REPO, pr: PR, note: null, isPrMergedOrClosed: false }),
    ).rejects.toThrow(/dispatch stamp names generation 2, not the current 3; the stamp died with its generation/);
    expect(row.generation).toBe(3);
  });

  it("refuses to release while the handed-out attempt has a live writer", async () => {
    const row = stuckRow();
    const client = makeClient({ items: [row], runs: [settledRun({ finishedAt: null })] });

    // Releasing now would clear the running worker's hand-out and fence its
    // later report out as a stale generation.
    await expect(
      requeuePrFixItem(client as any, { repo: REPO, pr: PR, note: null, isPrMergedOrClosed: false }),
    ).rejects.toThrow(/has a live writer/);
    expect(row.generation).toBe(3);
    expect(row.dispatchedGeneration).toBe(3);
    expect(client.history).toHaveLength(0);
  });

  it("refuses to release while the attempt's report may still be settling", async () => {
    const row = stuckRow();
    // A run that just finished is inside the settlement grace: its terminal
    // outcome may still be resolving, and a release would race that write.
    const client = makeClient({ items: [row], runs: [settledRun({ finishedAt: new Date() })] });

    await expect(
      requeuePrFixItem(client as any, { repo: REPO, pr: PR, note: null, isPrMergedOrClosed: false }),
    ).rejects.toThrow(/may still be settling/);
    expect(row.generation).toBe(3);
    expect(row.dispatchedGeneration).toBe(3);
    expect(client.history).toHaveLength(0);
  });

  it("releases once the attempt is settled (the finished run is past the settlement grace)", async () => {
    const row = stuckRow();
    // The default settledRun finished long ago — past the grace.
    const client = makeClient({ items: [row], runs: [settledRun()] });

    const updated = await requeuePrFixItem(client as any, { repo: REPO, pr: PR, note: null, isPrMergedOrClosed: false });

    expect(updated).not.toBeNull();
    expect(row.generation).toBe(4);
    expect(row.dispatchedGeneration).toBeNull();
  });

  it("releases when the attempt state is unknown (the operator escape hatch)", async () => {
    const row = stuckRow();
    const client = makeClient({ items: [row], runs: [] });

    // No attempt-scoped run evidence: the automatic pass cannot prove this
    // settled, so the operator release must stay available.
    const updated = await requeuePrFixItem(client as any, { repo: REPO, pr: PR, note: null, isPrMergedOrClosed: false });

    expect(updated).not.toBeNull();
    expect(row.generation).toBe(4);
    expect(row.dispatchedGeneration).toBeNull();
  });

  it("releases when the only attempt-scoped runs belong to another generation", async () => {
    const row = stuckRow();
    // Runs for generation 2 prove nothing about the current generation 3:
    // the classification stays evidence-absent unknown and the release stands.
    const client = makeClient({ items: [row], runs: [{ ...settledRun({ finishedAt: null }), generation: 2 }] });

    const updated = await requeuePrFixItem(client as any, { repo: REPO, pr: PR, note: null, isPrMergedOrClosed: false });

    expect(updated).not.toBeNull();
    expect(row.generation).toBe(4);
  });

  it("does not consult the gate for a BLOCKED release even with a live attempt run", async () => {
    const row = stuckRow({ status: "BLOCKED" });
    const client = makeClient({ items: [row], runs: [settledRun({ finishedAt: null })] });

    // The human-decision release path is unchanged by the #1840 gate.
    const updated = await requeuePrFixItem(client as any, { repo: REPO, pr: PR, note: null, isPrMergedOrClosed: false });

    expect(updated).not.toBeNull();
    expect(row.status).toBe("QUEUED");
    expect(row.generation).toBe(4);
  });

  it("refuses the release while the run ledger cannot be read (retryable, not evidence)", async () => {
    const row = stuckRow();
    const client = makeClient({ items: [row], runs: [] });
    client.agentRun.findFirst = async () => {
      throw new Error("ledger unavailable");
    };

    // A read error must not be conflated with absent evidence: releasing here
    // could fence a still-live worker's report out as stale.
    await expect(
      requeuePrFixItem(client as any, { repo: REPO, pr: PR, note: null, isPrMergedOrClosed: false }),
    ).rejects.toThrow(/run ledger could not be read; retry/);
    expect(row.generation).toBe(3);
  });

  it("keeps refusing a merged PR", async () => {
    const row = stuckRow();
    const client = makeClient({ items: [row], runs: [] });

    await expect(
      requeuePrFixItem(client as any, { repo: REPO, pr: PR, note: null, isPrMergedOrClosed: true }),
    ).rejects.toThrow(/merged or closed/);
  });
});
