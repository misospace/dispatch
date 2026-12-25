/**
 * Operator release of a stale acknowledged hand-out (#1840).
 *
 * The incident shape: a PR-fix item is QUEUED at generation g, handed out and
 * ACKNOWLEDGED, the worker is gone, and the acknowledgement pins the row —
 * the holder is skipped for re-hand and no fresh attempt starts. The fix this
 * round ships is the OPERATOR escape hatch: `POST /api/pr-fix-queue/requeue`
 * releases such a row as one fresh generation, but only with an explicit
 * `confirmWriterDead` confirmation, and only through a write CAS-pinned on
 * the generation, the dispatch stamp and the exact hand-out/receipt arrays
 * the operator's call observed.
 *
 * Automatic recovery is deliberately NOT part of this change: the run-ledger
 * pair `(prFixQueueItemId, prFixGeneration)` is generation-level telemetry —
 * `tasks/report` stamps it after checking repo/PR and the issued generation
 * range only, never the agent, the hand-out token, or a successful settlement
 * — and a same-generation release/reclaim (#1256, #1340) rotates a fresh
 * receipt onto the SAME generation. An aged report from a former holder
 * therefore cannot prove anything about the CURRENT receipt holder, and no
 * automatic path may clear an acknowledged hand-out from it. Automatic
 * recovery returns only with settlement evidence tied to the current receipt
 * (#1840 remains open).
 */
import { describe, expect, it, vi, beforeEach } from "vitest";
import { classifyPrFixAttemptWriter, prFixSettlementGraceMs } from "@/lib/pr-fix-queue/attempt-writer";
import { requeuePrFixItem, prFixHandoutSnapshotToken, PrFixRequeueConfirmationRequiredError } from "@/lib/pr-fix-queue/requeue";
import { parseRequeuePrFixInput } from "@/lib/pr-fix-queue/inputs";

const surfacingMocks = vi.hoisted(() => ({
  surfacePrFixRequeued: vi.fn(async (): Promise<{ labelRemoved: boolean; commentUpdated: boolean; errors: string[] }> => ({
    labelRemoved: true,
    commentUpdated: true,
    errors: [],
  })),
}));

vi.mock("@/lib/pr-fix-surfacing", () => ({
  surfacePrFixRequeued: surfacingMocks.surfacePrFixRequeued,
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
 * A minimal in-memory queue client. It mirrors the CAS semantics the release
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
    hooks: { beforeUpdateMany: null as (() => void) | null },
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
function settledRun(overrides: Partial<{ id: string; agentName: string; generation: number; finishedAt: Date | null }> = {}) {
  return {
    id: overrides.id ?? "run-1",
    agentName: overrides.agentName ?? AGENT,
    itemId: "item-1",
    generation: overrides.generation ?? 3,
    finishedAt: overrides.finishedAt === undefined ? new Date("2026-01-01T02:00:00Z") : overrides.finishedAt,
  };
}

/** Call shape of a confirmed operator release of the handed-out generation. */
const CONFIRMED = { confirmWriterDead: true, isPrMergedOrClosed: false } as const;

beforeEach(() => {
  vi.clearAllMocks();
});

describe("attempt writer classification (#1840, advisory telemetry)", () => {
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

describe("operator release of a QUEUED handed-out row (#1840)", () => {
  it("refuses to release a handed-out generation without explicit confirmation", async () => {
    const row = stuckRow();
    // A settled ledger does NOT authorize the release on its own: the stamp
    // is generation-level telemetry, never proof about the current receipt
    // holder (a same-generation rotation leaves an aged former-holder report
    // on the same pair). Confirmation is the authority.
    const client = makeClient({ items: [row], runs: [settledRun()] });

    await expect(
      requeuePrFixItem(client as any, { repo: REPO, pr: PR, note: null, isPrMergedOrClosed: false }),
    ).rejects.toThrow(/requires explicit confirmation that its writer is dead — send confirmWriterDead: true/);
    expect(row.generation).toBe(3);
    expect(row.status).toBe("QUEUED");
    expect(row.dispatchedGeneration).toBe(3);
    expect(row.handoutAcks).toEqual([`${AGENT}@3`]);
    expect(row.handoutReceipts).toEqual([`hnd_0123456789abcdef@${AGENT}@3`]);
    expect(client.history).toHaveLength(0);
  });

  it("names the current hand-out holders in the refusal", async () => {
    const row = stuckRow();
    const client = makeClient({ items: [row], runs: [] });

    await expect(
      requeuePrFixItem(client as any, { repo: REPO, pr: PR, note: null, isPrMergedOrClosed: false }),
    ).rejects.toThrow(/generation 3 was handed out held by worker@3/);
  });

  it("releases a settled acknowledged generation as a fresh generation with confirmation", async () => {
    const row = stuckRow();
    const client = makeClient({ items: [row], runs: [settledRun()] });

    const updated = await requeuePrFixItem(client as any, { repo: REPO, pr: PR, note: null, ...CONFIRMED });

    expect(updated).not.toBeNull();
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
    expect(row.fixAttempts).toBe(1);
    expect(client.history.at(-1)).toMatchObject({ action: "requeue", status: "QUEUED" });
    expect(client.history.at(-1).note).toContain("writer death explicitly confirmed");
    expect(client.history.at(-1).note).toContain("worker@3");
  });

  it("releases an evidence-absent unknown hand-out with confirmation (the escape hatch)", async () => {
    const row = stuckRow();
    // No attempt-scoped run evidence: the state cannot be established either
    // way (the worker may have died before its run row landed, the ledger may
    // have been pruned, or a worker may still be running and silent). The
    // operator acts on knowledge Dispatch does not have — with confirmation.
    const client = makeClient({ items: [row], runs: [] });

    const updated = await requeuePrFixItem(client as any, { repo: REPO, pr: PR, note: null, ...CONFIRMED });

    expect(updated).not.toBeNull();
    expect(row.generation).toBe(4);
    expect(row.dispatchedGeneration).toBeNull();
  });

  it("refuses to release while the handed-out attempt has a live writer — confirmation does not override", async () => {
    const row = stuckRow();
    const client = makeClient({ items: [row], runs: [settledRun({ finishedAt: null })] });

    // A run row without a finish stamp is OBSERVED liveness: releasing would
    // clear the running worker's hand-out and fence its later report out as a
    // stale generation. An operator "death" confirmation cannot make it dead.
    await expect(
      requeuePrFixItem(client as any, { repo: REPO, pr: PR, note: null, ...CONFIRMED }),
    ).rejects.toThrow(/has a live writer/);
    expect(row.generation).toBe(3);
    expect(row.dispatchedGeneration).toBe(3);
    expect(client.history).toHaveLength(0);
  });

  it("refuses to release while the attempt's report may still be settling — confirmation does not override", async () => {
    const row = stuckRow();
    // A run that just finished is inside the settlement grace: its terminal
    // outcome may still be resolving, and a release would race that write and
    // skip a genuine hold or a done-like conclusion.
    const client = makeClient({ items: [row], runs: [settledRun({ finishedAt: new Date() })] });

    await expect(
      requeuePrFixItem(client as any, { repo: REPO, pr: PR, note: null, ...CONFIRMED }),
    ).rejects.toThrow(/may still be settling/);
    expect(row.generation).toBe(3);
    expect(row.dispatchedGeneration).toBe(3);
    expect(client.history).toHaveLength(0);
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
      requeuePrFixItem(client as any, { repo: REPO, pr: PR, note: null, ...CONFIRMED }),
    ).rejects.toThrow(/run ledger could not be read; retry/);
    expect(row.generation).toBe(3);
  });

  it("no-ops the release when a same-generation receipt rotation lands in the read→write gap", async () => {
    const row = stuckRow();
    const client = makeClient({ items: [row], runs: [] });
    // The production-shaped race: the operator confirmed the OLD holder dead,
    // but between the read and the pinned write the hand-out rotated to a new
    // worker on the SAME generation (#1256 release/reclaim keeps it). The
    // array pins must make the release miss instead of clearing the NEW
    // writer's hand-out — releasing that second writer is the regression
    // #1840 forbids.
    client.hooks.beforeUpdateMany = () => {
      row.agentHandouts = ["other@3"];
      row.handoutReceipts = ["hnd_ffffffffffffffff@other@3"];
      row.handoutAcks = ["other@3"];
      row.handoutAckTimes = ["2026-01-01T02:30:00Z"];
    };

    await expect(
      requeuePrFixItem(client as any, { repo: REPO, pr: PR, note: null, ...CONFIRMED }),
    ).rejects.toThrow(/the item changed while the release was in flight; retry/);
    // The new writer's hand-out is intact.
    expect(row.generation).toBe(3);
    expect(row.agentHandouts).toEqual(["other@3"]);
    expect(row.handoutAcks).toEqual(["other@3"]);
    expect(row.handoutReceipts).toEqual(["hnd_ffffffffffffffff@other@3"]);
    expect(client.history).toHaveLength(0);
  });

  it("refuses a release aimed at an aged report when the current receipt names a different holder (no automatic path exists)", async () => {
    // The exact second-writer shape from the review: generation 3 was handed
    // to `worker`, released, and re-handed to `other` on the SAME generation;
    // `other` acknowledged and is working. An aged `worker` run still stamps
    // the (item, generation) pair.
    const row = stuckRow({
      agentHandouts: ["other@3"],
      handoutReceipts: ["hnd_ffffffffffffffff@other@3"],
      handoutAcks: ["other@3"],
      handoutAckTimes: ["2026-01-01T02:30:00Z"],
    });
    const client = makeClient({ items: [row], runs: [settledRun({ agentName: AGENT })] });

    // Without confirmation NOTHING releases — the aged run is generation
    // telemetry about a former holder, never authority over `other`'s receipt.
    await expect(
      requeuePrFixItem(client as any, { repo: REPO, pr: PR, note: null, isPrMergedOrClosed: false }),
    ).rejects.toThrow(/requires explicit confirmation/);
    expect(row.generation).toBe(3);
    expect(row.handoutAcks).toEqual(["other@3"]);
    expect(client.history).toHaveLength(0);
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

  it("does not consult the gate or require confirmation for a BLOCKED release even with a live attempt run", async () => {
    const row = stuckRow({ status: "BLOCKED" });
    const client = makeClient({ items: [row], runs: [settledRun({ finishedAt: null })] });

    // The human-decision release path is unchanged by the #1840 gate.
    const updated = await requeuePrFixItem(client as any, { repo: REPO, pr: PR, note: null, isPrMergedOrClosed: false });

    expect(updated).not.toBeNull();
    expect(row.status).toBe("QUEUED");
    expect(row.generation).toBe(4);
  });

  it("keeps refusing a merged PR", async () => {
    const row = stuckRow();
    const client = makeClient({ items: [row], runs: [] });

    await expect(
      requeuePrFixItem(client as any, { repo: REPO, pr: PR, note: null, isPrMergedOrClosed: true, confirmWriterDead: true }),
    ).rejects.toThrow(/merged or closed/);
  });
});

describe("hand-out snapshot fingerprint on the confirmation flow (#1849 review)", () => {
  it("names the snapshot fingerprint in the confirmation refusal without exposing raw receipt tokens", async () => {
    const row = stuckRow();
    const client = makeClient({ items: [row], runs: [settledRun()] });

    const error = await requeuePrFixItem(client as any, { repo: REPO, pr: PR, note: null, isPrMergedOrClosed: false }).catch((e) => e);

    expect(error).toBeInstanceOf(PrFixRequeueConfirmationRequiredError);
    expect(error.snapshotToken).toMatch(/^[0-9a-f]{64}$/);
    expect(error.snapshotToken).not.toContain("hnd_0123456789abcdef");
    expect(error.message).not.toContain("hnd_0123456789abcdef");
    // The fingerprint covers the exact hand-out state the refusal read.
    expect(error.snapshotToken).toBe(
      prFixHandoutSnapshotToken({
        generation: row.generation,
        dispatchedGeneration: row.dispatchedGeneration,
        handoutReceipts: row.handoutReceipts,
        agentHandouts: row.agentHandouts,
        handoutAcks: row.handoutAcks,
        handoutAckTimes: row.handoutAckTimes,
      }),
    );
  });

  it("releases when the confirmed retry echoes the current snapshot", async () => {
    const row = stuckRow();
    const client = makeClient({ items: [row], runs: [settledRun()] });
    const snapshot = prFixHandoutSnapshotToken({
      generation: row.generation,
      dispatchedGeneration: row.dispatchedGeneration,
      handoutReceipts: row.handoutReceipts,
      agentHandouts: row.agentHandouts,
      handoutAcks: row.handoutAcks,
      handoutAckTimes: row.handoutAckTimes,
    });

    const updated = await requeuePrFixItem(client as any, {
      repo: REPO,
      pr: PR,
      note: null,
      ...CONFIRMED,
      snapshotToken: snapshot,
    });

    expect(updated).not.toBeNull();
    expect(row.generation).toBe(4);
    expect(row.dispatchedGeneration).toBeNull();
  });

  it("refuses a confirmed retry whose snapshot no longer matches and re-issues a fresh fingerprint", async () => {
    const row = stuckRow();
    const client = makeClient({ items: [row], runs: [] });
    const staleSnapshot = prFixHandoutSnapshotToken({
      generation: row.generation,
      dispatchedGeneration: row.dispatchedGeneration,
      handoutReceipts: row.handoutReceipts,
      agentHandouts: row.agentHandouts,
      handoutAcks: row.handoutAcks,
      handoutAckTimes: row.handoutAckTimes,
    });
    // The hand-out rotated between the refusal and the confirm click: a new
    // writer holds the SAME generation with a fresh receipt (#1256 rotation).
    row.agentHandouts = ["other@3"];
    row.handoutReceipts = ["hnd_ffffffffffffffff@other@3"];
    row.handoutAcks = ["other@3"];
    row.handoutAckTimes = ["2026-01-01T02:30:00Z"];

    const error = await requeuePrFixItem(client as any, {
      repo: REPO,
      pr: PR,
      note: null,
      ...CONFIRMED,
      snapshotToken: staleSnapshot,
    }).catch((e) => e);

    expect(error).toBeInstanceOf(PrFixRequeueConfirmationRequiredError);
    expect(error.message).toMatch(/hand-out changed since the confirmation prompt/);
    // A fresh fingerprint for the CURRENT holders, distinct from the stale one.
    expect(error.snapshotToken).toMatch(/^[0-9a-f]{64}$/);
    expect(error.snapshotToken).not.toBe(staleSnapshot);
    expect(error.snapshotToken).toBe(
      prFixHandoutSnapshotToken({
        generation: row.generation,
        dispatchedGeneration: row.dispatchedGeneration,
        handoutReceipts: row.handoutReceipts,
        agentHandouts: row.agentHandouts,
        handoutAcks: row.handoutAcks,
        handoutAckTimes: row.handoutAckTimes,
      }),
    );
    // The new writer's hand-out is intact and nothing was released.
    expect(row.generation).toBe(3);
    expect(row.agentHandouts).toEqual(["other@3"]);
    expect(client.history).toHaveLength(0);
  });

  it("keeps the explicit API/MCP confirmation path when no snapshot is echoed", async () => {
    const row = stuckRow();
    const client = makeClient({ items: [row], runs: [settledRun()] });

    // The direct operator call (no prompt, no fingerprint) keeps the #1840
    // behavior: the confirmation itself is the authority, and the in-request
    // CAS still pins the arrays this call read.
    const updated = await requeuePrFixItem(client as any, { repo: REPO, pr: PR, note: null, ...CONFIRMED });

    expect(updated).not.toBeNull();
    expect(row.generation).toBe(4);
  });

  it("parses the echoed snapshot only from a non-empty string", () => {
    expect(parseRequeuePrFixInput({ repo: "org/repo", pr: 42, snapshotToken: "  abc123  " })).toMatchObject({
      snapshotToken: "abc123",
    });
    expect(parseRequeuePrFixInput({ repo: "org/repo", pr: 42, snapshotToken: "   " })).toMatchObject({
      snapshotToken: undefined,
    });
    expect(parseRequeuePrFixInput({ repo: "org/repo", pr: 42, snapshotToken: 7 })).toMatchObject({
      snapshotToken: undefined,
    });
    expect(parseRequeuePrFixInput({ repo: "org/repo", pr: 42 })).toMatchObject({ snapshotToken: undefined });
  });
});

describe("parseRequeuePrFixInput confirmation (#1840)", () => {
  it("passes the operator confirmation through only when it is literally true", () => {
    // The confirmation is a deliberate operator act: a truthy string, a
    // missing field, or any non-`true` value must not authorize the release.
    expect(parseRequeuePrFixInput({ repo: "org/repo", pr: 42, confirmWriterDead: true })).toMatchObject({
      confirmWriterDead: true,
    });
    expect(parseRequeuePrFixInput({ repo: "org/repo", pr: 42 })).toMatchObject({ confirmWriterDead: false });
    expect(parseRequeuePrFixInput({ repo: "org/repo", pr: 42, confirmWriterDead: "true" })).toMatchObject({
      confirmWriterDead: false,
    });
    expect(parseRequeuePrFixInput({ repo: "org/repo", pr: 42, confirmWriterDead: 1 })).toMatchObject({
      confirmWriterDead: false,
    });
  });
});

// ─── Requeue routing of a conflicting review row (#1953) ──────────────────────
//
// The operator requeue was the only escape from a stranded review row, and it
// re-opened REVIEW work on the same conflicting head. A requeue of a row
// carrying a live conflict marker now routes onto the mechanical REBASE lane
// in the release write itself, clearing a stale transferred-episode marker so
// the routed row's own rebase refusal cannot be swallowed by the duplicate
// gate. The marker columns stay as the last verified observation recorded
// them — the requeue does not verify the remote head.

describe("requeue routing of a conflicting review row onto the REBASE lane (#1953)", () => {
  /** A PARKED review row under a live conflict marker: the stranded shape. */
  function parkedConflictReviewRow(overrides: Record<string, any> = {}): any {
    return {
      id: "item-1",
      repo: REPO,
      pr: PR,
      issue: null,
      branch: "feature",
      lane: "NORMAL",
      type: "REVIEW_FEEDBACK",
      reason: "review requested changes",
      feedback: ["rename the helper"],
      evidenceKeys: [],
      status: "PARKED",
      outcome: "no_progress",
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
      stagnationCount: 5,
      conflictState: "CONFLICTING",
      conflictHeadSha: "aaaaaaa",
      conflictFlaggedAt: new Date("2026-01-01T00:30:00Z"),
      rebaseEpisodeTransferred: true,
      rebaseEpisodeTransferredAt: new Date("2026-01-01T00:30:00Z"),
      rebaseEpisodeId: "episode-stale",
      dispatchedGeneration: null,
      dispatchedAt: null,
      handoutReceipts: [],
      postDispatchEvidenceKeys: [],
      agentHandouts: [],
      handoutAcks: [],
      handoutAckTimes: [],
      handoutReclaims: 0,
      retryAt: null,
      evidenceSequence: 4,
      attemptEvidenceWatermark: 3,
      externalWait: null,
      externalWaitBy: null,
      staleDisposition: true,
      disposedAt: new Date("2026-01-01T01:00:00Z"),
      disposedEvidence: null,
      recoveryAppliedAt: null,
      claimant: AGENT,
      claimantSource: "label",
      ...overrides,
    };
  }

  it("requeue routes a conflicting review row onto the REBASE lane", async () => {
    const row = parkedConflictReviewRow();
    const client = makeClient({ items: [row] });

    const updated = await requeuePrFixItem(client as any, { repo: REPO, pr: PR, note: null, isPrMergedOrClosed: false });

    expect(updated).not.toBeNull();
    expect(row.type, "the release routes the row onto the mechanical lane").toBe("REBASE");
    expect(row.status).toBe("QUEUED");
    expect(row.stagnationCount, "the mechanical lane gets a fresh bounded budget").toBe(0);
    expect(row.conflictState, "the marker stays as the last verified observation recorded it").toBe("CONFLICTING");
    expect(
      row.rebaseEpisodeTransferred,
      "a stale episode marker cannot swallow the routed row's own rebase refusal",
    ).toBe(false);
    expect(row.rebaseEpisodeTransferredAt).toBeNull();
    expect(row.reason, "the review work's reason is preserved").toBe("review requested changes");
    expect(row.feedback, "the review feedback is preserved").toEqual(["rename the helper"]);
    expect(client.history.at(-1)).toMatchObject({ action: "requeue", status: "QUEUED" });
    expect(client.history.at(-1).note).toContain("#1953");
  });

  it("requeue keeps an unmarked review row on the review lane", async () => {
    const row = parkedConflictReviewRow({
      conflictState: null,
      conflictHeadSha: null,
      conflictFlaggedAt: null,
      rebaseEpisodeTransferred: false,
      rebaseEpisodeTransferredAt: null,
      rebaseEpisodeId: null,
    });
    const client = makeClient({ items: [row] });

    const updated = await requeuePrFixItem(client as any, { repo: REPO, pr: PR, note: null, isPrMergedOrClosed: false });

    expect(updated).not.toBeNull();
    expect(row.type, "no live conflict marker — the row keeps the review lane").toBe("REVIEW_FEEDBACK");
    expect(row.status).toBe("QUEUED");
  });

  it("requeue routes a FIXED review row under a live marker too (operator release is the authority)", async () => {
    const row = parkedConflictReviewRow({ status: "FIXED", outcome: null });
    const client = makeClient({ items: [row] });

    const updated = await requeuePrFixItem(client as any, { repo: REPO, pr: PR, note: null, isPrMergedOrClosed: false });

    expect(updated).not.toBeNull();
    expect(row.type, "a conflicting review row is routed whatever held status it releases from").toBe("REBASE");
    expect(row.status).toBe("QUEUED");
    expect(row.conflictState).toBe("CONFLICTING");
  });
});
