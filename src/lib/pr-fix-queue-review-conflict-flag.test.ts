// @vitest-environment node
// #1689: a CONFLICTING observation of a PR whose PrFixQueueItem row is a
// NON-TERMINAL REVIEW_FEEDBACK row COLLAPSES into that row: the type/reason/
// feedback writes are suppressed and the conflict is recorded as a structured
// marker (conflictState/conflictHeadSha/conflictFlaggedAt). A FIXED row keeps
// the #1575 treatment (type flips to REBASE); a non-REVIEW_FEEDBACK row is
// unaffected by the collapse. The clear-side sweep (`clearResolvedConflictItems`)
// nulls the three marker columns on any non-CONFLICTING observation without
// touching the row's status. Hand-outs read the marker defensively via
// `readMergeConflictFlag` and transport it as `followup-pr.mergeConflict`.
//
// Fake-client based, mirroring pr-fix-queue-rebase-reopen.test.ts.
import { describe, it, expect, vi } from "vitest";

import { enqueuePrFixItem, type PrFixQueueClient } from "./pr-fix-queue";
import { clearResolvedConflictItems } from "./pr-followup-ingestion";
import { readMergeConflictFlag } from "./pr-fix-queue/handout";
import { reviewFeedbackRebaseInstruction, rebaseWorkItem } from "./pr-fix-rebase";
import { createFollowupPrTask } from "./agent-task";
import { conditionEvidenceKey, computeEvidenceVersion, isActionableEvidenceVersion } from "./pr-fix-evidence";

// ─── Fake client (extends the #1575 reopen-test fake) ────────────────────────

function sameValue(a: unknown, b: unknown): boolean {
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

function matches(row: any, where: any): boolean {
  for (const [key, cond] of Object.entries(where ?? {})) {
    const value = row[key];
    if (cond !== null && typeof cond === "object" && !(cond instanceof Date) && !Array.isArray(cond)) {
      const ops = cond as Record<string, unknown>;
      for (const [op, operand] of Object.entries(ops)) {
        if (op === "equals") {
          if (!sameValue(value, operand)) return false;
        } else if (op === "in") {
          if (!(operand as unknown[]).includes(value)) return false;
        } else {
          throw new Error(`test fake: unsupported where operator ${key}.${op}`);
        }
      }
      continue;
    }
    if (!sameValue(value, cond)) return false;
  }
  return true;
}

function applyData(row: any, data: any): void {
  for (const [key, value] of Object.entries(data ?? {})) {
    if (value !== null && typeof value === "object" && !Array.isArray(value) && "increment" in (value as any)) {
      row[key] = (row[key] ?? 0) + (value as any).increment;
    } else {
      row[key] = value;
    }
  }
}

function makeClient(): PrFixQueueClient & { items: any[]; ledger: any[]; history: any[] } {
  const items: any[] = [];
  const ledger: any[] = [];
  const history: any[] = [];
  let nextId = 1;
  const client: any = {
    items,
    ledger,
    history,
    issue: { findFirst: async () => null },
    prFixQueueItem: {
      findUnique: async ({ where }: any) => {
        if (where.repo_pr) return items.find((r) => r.repo === where.repo_pr.repo && r.pr === where.repo_pr.pr) ?? null;
        return items.find((r) => r.id === where.id) ?? null;
      },
      create: async ({ data }: any) => {
        const row = {
          id: `item-${nextId++}`,
          generation: 1,
          fixAttempts: 1,
          stagnationCount: 0,
          handoutReclaims: 0,
          evidenceSequence: 0,
          attemptEvidenceWatermark: null,
          staleDisposition: false,
          disposedAt: null,
          disposedEvidence: null,
          recoveryAppliedAt: null,
          status: "QUEUED",
          lane: "NORMAL",
          feedback: [],
          evidenceKeys: [],
          postDispatchEvidenceKeys: [],
          dispatchedGeneration: null,
          dispatchedAt: null,
          agentHandouts: [],
          handoutAcks: [],
          handoutAckTimes: [],
          handoutReceipts: [],
          retryAt: null,
          outcome: null,
          decisionDetail: null,
          queuedAt: new Date(Date.UTC(2026, 0, 1, 0, nextId)),
          updatedAt: new Date(Date.UTC(2026, 0, 1, 0, nextId)),
          ...data,
        };
        items.push(row);
        return row;
      },
      update: async ({ where, data }: any) => {
        const row = items.find((r) => r.id === where.id);
        if (!row) throw Object.assign(new Error("P2025"), { code: "P2025" });
        applyData(row, data);
        return row;
      },
      updateMany: async ({ where, data }: any) => {
        const hits = items.filter((r) => matches(r, where));
        for (const row of hits) applyData(row, data);
        return { count: hits.length };
      },
      findMany: async ({ where }: any) => items.filter((r) => matches(r, where ?? {})),
    },
    prFixHistory: {
      create: async ({ data }: any) => {
        history.push({ id: `history-${history.length + 1}`, at: new Date(), ...data });
        return data;
      },
      findMany: async () => history,
    },
    prFixEvidence: {
      findFirst: async ({ where }: any) =>
        ledger.find((r) => r.itemId === where.itemId && r.identity === where.identity) ?? null,
      findMany: async ({ where }: any) =>
        ledger.filter(
          (r) =>
            (!where?.itemId || r.itemId === where.itemId) &&
            (where?.contentSignature === undefined || r.contentSignature === where.contentSignature),
        ),
      upsert: async ({ where, create, update }: any) => {
        const existing = ledger.find(
          (r) => r.itemId === where.itemId_identity.itemId && r.identity === where.itemId_identity.identity,
        );
        if (existing) {
          Object.assign(existing, update);
          return existing;
        }
        const row = { ...create };
        ledger.push(row);
        return row;
      },
    },
    // Snapshot/restore on throw so an aborted transaction really writes
    // nothing in the fake, the way Postgres rolls the statements back.
    $transaction: async (fn: any) => {
      const snapshot = {
        items: structuredClone(items),
        ledger: structuredClone(ledger),
        history: structuredClone(history),
      };
      try {
        return await fn(client);
      } catch (error) {
        items.length = 0;
        items.push(...snapshot.items);
        ledger.length = 0;
        ledger.push(...snapshot.ledger);
        history.length = 0;
        history.push(...snapshot.history);
        throw error;
      }
    },
  };
  return client;
}

// ─── Scenario helpers ────────────────────────────────────────────────────────

const REPO = "acme/widgets";
const PR = 7;
const HEAD = "a".repeat(40);

function conflictKey() {
  return conditionEvidenceKey("merge_conflict", REPO, PR);
}

function seedReviewRow(
  client: any,
  overrides: Record<string, unknown> = {},
) {
  const row = {
    id: "item-review",
    repo: REPO,
    pr: PR,
    type: "REVIEW_FEEDBACK",
    lane: "NORMAL",
    status: "QUEUED",
    reason: "Review feedback needs fixes",
    feedback: ["rename the helper"],
    evidenceKeys: [],
    evidenceSequence: 0,
    postDispatchEvidenceKeys: [],
    agentHandouts: [],
    handoutAcks: [],
    handoutAckTimes: [],
    handoutReceipts: [],
    handoutReclaims: 0,
    generation: 1,
    fixAttempts: 1,
    stagnationCount: 0,
    headSha: HEAD,
    attemptHeadSha: HEAD,
    dispatchedGeneration: null,
    dispatchedAt: null,
    attemptEvidenceWatermark: null,
    staleDisposition: false,
    disposedAt: null,
    disposedEvidence: null,
    recoveryAppliedAt: null,
    retryAt: null,
    outcome: null,
    decisionDetail: null,
    claimant: "pr-author-bot",
    claimantSource: "pr-author",
    url: `https://github.com/${REPO}/pull/${PR}`,
    queuedAt: new Date(Date.UTC(2026, 10, 8, 11, 0, 0)),
    updatedAt: new Date(Date.UTC(2026, 10, 8, 12, 0, 0)),
    ...overrides,
  };
  client.items.push(row);
  return row;
}

function conflictEnqueueInput(headSha: string) {
  const conditionFields = { mergeable: "CONFLICTING", headSha };
  return {
    repo: REPO,
    pr: PR,
    ...rebaseWorkItem("CONFLICTING"),
    evidenceKey: conflictKey(),
    evidenceKind: "merge_conflict" as const,
    evidenceVersion: computeEvidenceVersion("merge_conflict", conditionFields),
    evidenceActionable: isActionableEvidenceVersion("merge_conflict", conditionFields),
    evidenceHeadSha: headSha,
    headSha,
    author: "pr-author-bot",
  };
}

// ─── Enqueue-side collapse ───────────────────────────────────────────────────

describe("review-feedback conflict flag (#1689)", () => {
  it("collapses a CONFLICTING observation into a live QUEUED REVIEW_FEEDBACK row without touching type/reason/feedback", async () => {
    const client = makeClient();
    const row = seedReviewRow(client);

    await enqueuePrFixItem(client, conflictEnqueueInput("b".repeat(40)) as any);

    const after = client.items[0];
    expect(after).toBe(row);
    expect(after.type, "the review lane is not flipped onto the mechanical rebase lane").toBe("REVIEW_FEEDBACK");
    expect(after.reason).toBe("Review feedback needs fixes");
    expect(after.feedback, "no mechanical-rebase instruction wall is appended").toEqual(["rename the helper"]);
    expect(after.status).toBe("QUEUED");
    expect(after.conflictState).toBe("CONFLICTING");
    expect(after.conflictHeadSha).toBe("b".repeat(40));
    expect(after.conflictFlaggedAt).toBeInstanceOf(Date);
  });

  it("refreshes the conflict marker on a repeat CONFLICTING observation at a new head", async () => {
    const client = makeClient();
    seedReviewRow(client);

    await enqueuePrFixItem(client, conflictEnqueueInput("b".repeat(40)) as any);
    await enqueuePrFixItem(client, conflictEnqueueInput("c".repeat(40)) as any);

    const after = client.items[0];
    expect(after.conflictHeadSha).toBe("c".repeat(40));
    expect(after.conflictState).toBe("CONFLICTING");
    expect(after.type, "the refresh still does not flip the review type").toBe("REVIEW_FEEDBACK");
  });

  it("keeps the #1575 treatment for a FIXED REVIEW_FEEDBACK row: type flips to REBASE, no marker", async () => {
    const client = makeClient();
    seedReviewRow(client, { status: "FIXED", dispatchedGeneration: 1, dispatchedAt: new Date() });

    await enqueuePrFixItem(client, conflictEnqueueInput("b".repeat(40)) as any);

    const after = client.items[0];
    expect(after.status, "a still-conflicting PR re-enters the rebase lane (#1575)").toBe("QUEUED");
    expect(after.type).toBe("REBASE");
    expect(after.conflictState ?? null, "the marker is a live-review-row-only concept").toBeNull();
    expect(after.conflictHeadSha ?? null).toBeNull();
    expect(after.conflictFlaggedAt ?? null).toBeNull();
  });

  it("does not collapse a non-REVIEW_FEEDBACK row: type flips to REBASE, no marker", async () => {
    const client = makeClient();
    seedReviewRow(client, { type: "CI_FAILURE", reason: "CI failing", feedback: ["test red"] });

    await enqueuePrFixItem(client, conflictEnqueueInput("b".repeat(40)) as any);

    const after = client.items[0];
    expect(after.type).toBe("REBASE");
    expect(after.conflictState ?? null).toBeNull();
    expect(after.conflictHeadSha ?? null).toBeNull();
    expect(after.conflictFlaggedAt ?? null).toBeNull();
  });

  it("keeps the row's stored lane on a collapse: an ESCALATED review row is not silently lowered (#1689 review, #1503)", async () => {
    const client = makeClient();
    seedReviewRow(client, { lane: "ESCALATED" });

    await enqueuePrFixItem(client, conflictEnqueueInput("b".repeat(40)) as any);

    const after = client.items[0];
    expect(after.lane, "the REBASE observation skips the #1503 raise arm, so the collapse must not write its own lane either").toBe("ESCALATED");
    expect(after.type).toBe("REVIEW_FEEDBACK");
    expect(after.status).toBe("QUEUED");
    expect(after.conflictState).toBe("CONFLICTING");
  });

  it("keeps the row's stored lane on a collapse of a held (PARKED) review row", async () => {
    const client = makeClient();
    seedReviewRow(client, { lane: "ESCALATED", status: "PARKED", outcome: "no_progress", disposedAt: new Date(Date.UTC(2026, 10, 8, 13, 0, 0)) });

    await enqueuePrFixItem(client, conflictEnqueueInput("b".repeat(40)) as any);

    const after = client.items[0];
    expect(after.lane).toBe("ESCALATED");
    expect(after.type).toBe("REVIEW_FEEDBACK");
  });

  // ─── Clear-side sweep ──────────────────────────────────────────────────────

  it("clears the three marker columns when a flagged review row is observed non-CONFLICTING, leaving status untouched", async () => {
    const client = makeClient();
    seedReviewRow(client, {
      conflictState: "CONFLICTING",
      conflictHeadSha: "b".repeat(40),
      conflictFlaggedAt: new Date(Date.UTC(2026, 10, 8, 13, 0, 0)),
    });

    const cleared = await clearResolvedConflictItems(client as any, {
      repoFullName: REPO,
      prNumber: PR,
      mergeable: "MERGEABLE",
      headSha: "d".repeat(40),
    });

    expect(cleared).toBe(true);
    const after = client.items[0];
    expect(after.conflictState).toBeNull();
    expect(after.conflictHeadSha).toBeNull();
    expect(after.conflictFlaggedAt).toBeNull();
    expect(after.status, "the clear touches only the marker columns").toBe("QUEUED");
    expect(after.type).toBe("REVIEW_FEEDBACK");
  });

  it("returns false for an unflagged review row and for a flagged row observed still CONFLICTING", async () => {
    const unflagged = makeClient();
    seedReviewRow(unflagged);
    const unflaggedCleared = await clearResolvedConflictItems(unflagged as any, {
      repoFullName: REPO,
      prNumber: PR,
      mergeable: "MERGEABLE",
      headSha: "d".repeat(40),
    });
    expect(unflaggedCleared).toBe(false);

    const stillConflicting = makeClient();
    seedReviewRow(stillConflicting, {
      conflictState: "CONFLICTING",
      conflictHeadSha: "b".repeat(40),
      conflictFlaggedAt: new Date(Date.UTC(2026, 10, 8, 13, 0, 0)),
    });
    const notCleared = await clearResolvedConflictItems(stillConflicting as any, {
      repoFullName: REPO,
      prNumber: PR,
      mergeable: "CONFLICTING",
      headSha: "d".repeat(40),
    });
    expect(notCleared).toBe(false);
    const after = stillConflicting.items[0];
    expect(after.conflictState).toBe("CONFLICTING");
    expect(after.conflictHeadSha).toBe("b".repeat(40));
    expect(after.conflictFlaggedAt).toBeInstanceOf(Date);
  });

  it("does not erase a newer conflict that commits mid-sweep: the marker-fenced clear gives up", async () => {
    // The interleaving the fence exists for: the sweep reads the marker at
    // head b, then a newer CONFLICTING ingestion at head e commits (marker +
    // actionable ledger baseline) before the clear's write lands. The stale
    // clear must miss its pin and write NOTHING — the newer marker and its
    // actionable baseline survive, and the next sweep re-decides from them.
    const client = makeClient();
    seedReviewRow(client);
    await enqueuePrFixItem(client, conflictEnqueueInput("b".repeat(40)) as any);
    expect(client.items[0].conflictHeadSha).toBe("b".repeat(40));

    // Model Prisma's materialized reads: a row returned by a find is a
    // snapshot, not a live pointer a concurrent write mutates in place.
    const originalFindUnique = client.prFixQueueItem.findUnique;
    client.prFixQueueItem.findUnique = async (args: any) => {
      const row = await originalFindUnique(args);
      return row ? structuredClone(row) : null;
    };
    // The clear's marker-nulling write is the rendezvous point: land the
    // newer conflict just before it, the way a concurrent committed
    // transaction lands before Postgres re-checks the UPDATE predicate. Both
    // write shapes are hooked so an unfenced clear is caught the same way.
    let interleaved = false;
    const landNewerConflict = async () => {
      if (interleaved) return;
      interleaved = true;
      await enqueuePrFixItem(client, conflictEnqueueInput("e".repeat(40)) as any);
    };
    const originalUpdateMany = client.prFixQueueItem.updateMany;
    client.prFixQueueItem.updateMany = async (args: any) => {
      if (args.data?.conflictState === null) await landNewerConflict();
      return originalUpdateMany(args);
    };
    const originalUpdate = client.prFixQueueItem.update;
    client.prFixQueueItem.update = async (args: any) => {
      if (args.data?.conflictState === null) await landNewerConflict();
      return originalUpdate(args);
    };

    const cleared = await clearResolvedConflictItems(client as any, {
      repoFullName: REPO,
      prNumber: PR,
      mergeable: "MERGEABLE",
      headSha: "d".repeat(40),
    });

    expect(interleaved).toBe(true);
    expect(cleared, "a stale observation must not clear a newer marker").toBe(false);
    expect(client.items).toHaveLength(1);
    const after = client.items[0];
    expect(after.conflictState).toBe("CONFLICTING");
    expect(after.conflictHeadSha, "the newer conflict's marker survives").toBe("e".repeat(40));
    expect(after.type).toBe("REVIEW_FEEDBACK");
    expect(client.ledger[0]).toMatchObject({
      identity: conflictKey(),
      version: `mergeable=conflicting|head=${"e".repeat(40)}`,
      actionable: true,
    });
    expect(
      client.history.filter((h: any) => String(h.note).includes("flag cleared")),
      "no cleared-marker history on a given-up sweep",
    ).toHaveLength(0);
  });

  it("leaves the marker in place when the cleared ledger record fails (no clear on ledger failure)", async () => {
    const client = makeClient();
    seedReviewRow(client, {
      conflictState: "CONFLICTING",
      conflictHeadSha: "b".repeat(40),
      conflictFlaggedAt: new Date(Date.UTC(2026, 10, 8, 13, 0, 0)),
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    (client.prFixEvidence as NonNullable<PrFixQueueClient["prFixEvidence"]>).upsert = async () => {
      throw new Error("ledger unavailable");
    };

    try {
      const cleared = await clearResolvedConflictItems(client as any, {
        repoFullName: REPO,
        prNumber: PR,
        mergeable: "MERGEABLE",
        headSha: "d".repeat(40),
      });

      // The whole transaction rolled back: marker intact, no history — the
      // next sweep retries the clear against a live marker instead of leaving
      // a cleared marker over an actionable baseline.
      expect(cleared).toBe(false);
      const after = client.items[0];
      expect(after.conflictState).toBe("CONFLICTING");
      expect(after.conflictHeadSha).toBe("b".repeat(40));
      expect(client.history).toHaveLength(0);
      expect(
        warn.mock.calls.some((call) => JSON.stringify(call[0]).includes("review-conflict flag clear aborted")),
      ).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  it("aborts the clear when the ledger record gives up on pin contention (false without throw)", async () => {
    // recordPrFixEvidenceBaseline answers false WITHOUT throwing when its
    // pinned sequence write misses 3 times. Committing the marker clear on
    // that answer would leave a cleared marker over a still-actionable
    // baseline; the clear must treat it as a ledger failure and retry later.
    const client = makeClient();
    seedReviewRow(client);
    await enqueuePrFixItem(client, conflictEnqueueInput("b".repeat(40)) as any);

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const originalUpdateMany = client.prFixQueueItem.updateMany;
    client.prFixQueueItem.updateMany = async (args: any) => {
      if ((args.data?.evidenceSequence as any)?.increment !== undefined) return { count: 0 };
      return originalUpdateMany(args);
    };

    try {
      const cleared = await clearResolvedConflictItems(client as any, {
        repoFullName: REPO,
        prNumber: PR,
        mergeable: "MERGEABLE",
        headSha: "d".repeat(40),
      });

      expect(cleared).toBe(false);
      const after = client.items[0];
      expect(after.conflictState, "the marker survives the aborted sweep").toBe("CONFLICTING");
      expect(after.conflictHeadSha).toBe("b".repeat(40));
      expect(client.ledger[0]).toMatchObject({
        identity: conflictKey(),
        version: `mergeable=conflicting|head=${"b".repeat(40)}`,
        actionable: true,
      });
      expect(
        client.history.filter((h: any) => String(h.note).includes("flag cleared")),
        "no cleared-marker history on an aborted sweep",
      ).toHaveLength(0);
    } finally {
      client.prFixQueueItem.updateMany = originalUpdateMany;
      warn.mockRestore();
    }
  });

  it("still clears when the cleared ledger baseline was already recorded (inert replay)", async () => {
    const client = makeClient();
    seedReviewRow(client, {
      conflictState: "CONFLICTING",
      conflictHeadSha: "b".repeat(40),
      conflictFlaggedAt: new Date(Date.UTC(2026, 10, 8, 13, 0, 0)),
    });
    const clearedVersion = computeEvidenceVersion("merge_conflict", {
      mergeable: "MERGEABLE",
      headSha: "d".repeat(40),
    });
    client.ledger.push({
      itemId: "item-review",
      identity: conflictKey(),
      kind: "merge_conflict",
      version: clearedVersion,
      sequence: 1,
      actionable: false,
    });

    const cleared = await clearResolvedConflictItems(client as any, {
      repoFullName: REPO,
      prNumber: PR,
      mergeable: "MERGEABLE",
      headSha: "d".repeat(40),
    });

    expect(cleared, "a stored cleared version is a satisfied baseline, not a failure").toBe(true);
    const after = client.items[0];
    expect(after.conflictState).toBeNull();
    expect(after.conflictHeadSha).toBeNull();
    expect(after.conflictFlaggedAt).toBeNull();
    expect(client.ledger, "replay stays inert: no second ledger write").toHaveLength(1);
    expect(after.evidenceSequence, "replay claims no new sequence").toBe(0);
  });

  // ─── Hand-out read + task transport ────────────────────────────────────────

  it("readMergeConflictFlag reads the marker defensively and falls back to updatedAt then now", () => {
    expect(readMergeConflictFlag({})).toBeNull();
    expect(readMergeConflictFlag({ conflictState: "RESOLVED", conflictHeadSha: "b".repeat(40) })).toBeNull();

    const flaggedAt = new Date(Date.UTC(2026, 10, 8, 13, 0, 0));
    const flagged = readMergeConflictFlag({
      conflictState: "CONFLICTING",
      conflictHeadSha: "b".repeat(40),
      conflictFlaggedAt: flaggedAt,
    });
    expect(flagged).not.toBeNull();
    expect(flagged!.observedHeadSha).toBe("b".repeat(40));
    expect(flagged!.flaggedAt).toBe(flaggedAt.toISOString());

    const updatedAt = new Date(Date.UTC(2026, 10, 8, 14, 0, 0));
    const fallback = readMergeConflictFlag({ conflictState: "CONFLICTING", updatedAt });
    expect(fallback).not.toBeNull();
    expect(fallback!.observedHeadSha).toBeNull();
    expect(fallback!.flaggedAt).toBe(updatedAt.toISOString());
  });

  it("reviewFeedbackRebaseInstruction names the observed head, or says unknown", () => {
    const unknown = reviewFeedbackRebaseInstruction(null);
    expect(unknown).toContain("unknown");
    expect(unknown).toContain("rebase");

    const known = reviewFeedbackRebaseInstruction("a".repeat(40));
    expect(known).toContain("a".repeat(40));
  });

  it("createFollowupPrTask passes mergeConflict through when set and omits it otherwise", () => {
    const base = {
      agentName: "alpha",
      pullRequest: { repoFullName: REPO, number: PR },
      reasons: ["review feedback"],
    };
    const flag = { observedHeadSha: "b".repeat(40), flaggedAt: new Date().toISOString() };

    const withFlag = createFollowupPrTask({ ...base, mergeConflict: flag });
    expect(withFlag.mergeConflict).toEqual(flag);

    const withoutFlag = createFollowupPrTask(base);
    expect("mergeConflict" in withoutFlag).toBe(false);
  });
});
