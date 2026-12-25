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
import { describe, it, expect, beforeEach, vi } from "vitest";

// The live review read the #1817 reconciliation performs for a REBASE
// observation. The default answer is null (an unreadable forge), which keeps
// every finding standing — the conservative shape.
const githubPrsMocks = vi.hoisted(() => ({
  fetchPullRequestReviews: vi.fn(async (): Promise<any[] | null> => null),
  // #1865: the review-lane refusal settlement verifies the PR's remote head
  // before it consumes the attempt; the default answers the row's HEAD.
  fetchPullRequestHeadSha: vi.fn(async (): Promise<string | null> => null),
}));

vi.mock("./github-prs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./github-prs")>()),
  fetchPullRequestReviews: githubPrsMocks.fetchPullRequestReviews,
  fetchPullRequestHeadSha: githubPrsMocks.fetchPullRequestHeadSha,
}));

// The post-transaction surfacing (needs-human label/comment folding) never
// runs against the fake client: the #1953 routing transitions a PARKED row to
// QUEUED, which retracts the needs-human marker.
vi.mock("./pr-fix-surfacing", () => ({
  surfacePrFixBlocked: vi.fn(async () => null),
  surfacePrFixParked: vi.fn(async () => null),
  surfacePrFixRequeued: vi.fn(async () => null),
  surfacePrFixUnblocked: vi.fn(async () => null),
  extractUrlsFromText: vi.fn(() => []),
  PARKED_COMMENT_MARKER: "<!-- dispatch-pr-fix-parked -->",
  DISPATCH_FIX_REPLY_MARKER: "<!-- dispatch-fix-reply -->",
}));

import { enqueuePrFixItem, type PrFixQueueClient } from "./pr-fix-queue";
import { maxPrFixStagnation } from "./pr-fix-queue/external-wait";
import { maxPrFixReclaims } from "./pr-fix-queue/shared";
import { clearResolvedConflictItems } from "./pr-followup-ingestion";
import { readMergeConflictFlag } from "./pr-fix-queue/handout";
import { reviewFeedbackRebaseInstruction, rebaseWorkItem, rebaseEpisodeIdentity } from "./pr-fix-rebase";
import { createFollowupPrTask } from "./agent-task";
import { conditionEvidenceKey, computeEvidenceVersion, isActionableEvidenceVersion } from "./pr-fix-evidence";
// #1865: the review-lane refusal settlement routes the row onto the #1817
// prerequisite state (the mechanical REBASE lane) itself.
import { NONMECHANICAL_CONFLICT_KIND, parseRebaseRefusal, transferRebaseEpisodeToFix } from "./pr-fix-queue/rebase-transfer";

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

/**
 * A durable ledger row for the review row: the reconciliation reads the
 * row's review-ish identities and their stored actionability.
 */
function seedReviewEvidence(
  client: any,
  options: { identity?: string; kind?: string; actionable?: boolean } = {},
) {
  const row = {
    itemId: "item-review",
    identity: options.identity ?? "review:acme/widgets#7:900",
    kind: options.kind ?? "review",
    version: "state=changes_requested|commit=aaa",
    sequence: 1,
    actionable: options.actionable ?? false,
  };
  client.ledger.push(row);
  return row;
}

/** One live review, in the adapter's shape. */
function liveReview(overrides: Record<string, unknown> = {}) {
  return {
    id: 900,
    user: "reviewer",
    state: "CHANGES_REQUESTED",
    submittedAt: "2026-10-08T10:00:00Z",
    commitId: HEAD,
    body: "",
    ...overrides,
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

// ─── Review-evidence reconciliation arms (#1817) ────────────────────────────

describe("review-evidence reconciliation before rebase routing (#1817)", () => {
  beforeEach(() => {
    githubPrsMocks.fetchPullRequestReviews.mockReset();
    githubPrsMocks.fetchPullRequestReviews.mockResolvedValue(null);
  });

  it("routes a QUEUED review row onto the mechanical REBASE lane when its review evidence is verifiably cleared", async () => {
    const client = makeClient();
    seedReviewRow(client);
    seedReviewEvidence(client, { kind: "review", actionable: false });
    githubPrsMocks.fetchPullRequestReviews.mockResolvedValue([]);

    await enqueuePrFixItem(client, conflictEnqueueInput("b".repeat(40)) as any);

    const after = client.items[0];
    expect(after.type, "the dedicated REBASE lane takes the row").toBe("REBASE");
    expect(after.reason, "the reason follows the conflict observation").toBe(
      "Mechanical rebase: PR CONFLICTING against base (#1327)",
    );
    expect(after.feedback, "the row carries the rebase work, not the settled review findings").toEqual([
      rebaseWorkItem("CONFLICTING").feedback,
    ]);
    expect(after.status).toBe("QUEUED");
    expect(after.generation, "a routing change is not a fresh attempt").toBe(1);
    expect(after.fixAttempts).toBe(1);
    expect(after.conflictState ?? null, "the collapse marker belongs to the collapsed review row").toBeNull();
  });

  it("does not collapse-lift a row a writer holds at the current generation (#1817 review)", async () => {
    const client = makeClient();
    seedReviewRow(client, {
      dispatchedGeneration: 1,
      dispatchedAt: new Date(Date.UTC(2026, 10, 8, 12, 0, 0)),
      agentHandouts: ["alpha@1"],
      handoutReceipts: ["receipt-1"],
    });
    seedReviewEvidence(client, { kind: "review", actionable: false });
    githubPrsMocks.fetchPullRequestReviews.mockResolvedValue([]);

    await enqueuePrFixItem(client, conflictEnqueueInput("b".repeat(40)) as any);

    const after = client.items[0];
    expect(after.type, "a live writer's row is never retyped mid-attempt").toBe("REVIEW_FEEDBACK");
    expect(after.reason).toBe("Review feedback needs fixes");
    expect(after.status).toBe("QUEUED");
    expect(after.generation).toBe(1);
    expect(after.conflictState, "the conflict collapses into the row as the marker").toBe("CONFLICTING");
    expect(after.conflictHeadSha).toBe("b".repeat(40));
  });

  it("keeps the #1689 collapse while the review evidence still stands", async () => {
    const client = makeClient();
    seedReviewRow(client);
    seedReviewEvidence(client, { kind: "review", actionable: true });
    githubPrsMocks.fetchPullRequestReviews.mockResolvedValue([liveReview()]);

    await enqueuePrFixItem(client, conflictEnqueueInput("b".repeat(40)) as any);

    const after = client.items[0];
    expect(after.type, "outstanding review feedback keeps the row on the review lane").toBe("REVIEW_FEEDBACK");
    expect(after.reason).toBe("Review feedback needs fixes");
    expect(after.feedback).toEqual(["rename the helper"]);
    expect(after.conflictState).toBe("CONFLICTING");
    expect(after.conflictHeadSha).toBe("b".repeat(40));
  });

  it("keeps the #1689 collapse when the live review read failed (unknown verdict)", async () => {
    const client = makeClient();
    seedReviewRow(client);
    seedReviewEvidence(client, { kind: "review", actionable: true });
    githubPrsMocks.fetchPullRequestReviews.mockResolvedValue(null);

    await enqueuePrFixItem(client, conflictEnqueueInput("b".repeat(40)) as any);

    const after = client.items[0];
    expect(after.type, "an unreadable forge never clears a finding").toBe("REVIEW_FEEDBACK");
    expect(after.reason).toBe("Review feedback needs fixes");
    expect(after.feedback).toEqual(["rename the helper"]);
    expect(after.conflictState).toBe("CONFLICTING");
  });

  it("reconciles at the OBSERVED head, not the attempt baseline: a later review at the new head supersedes", async () => {
    const client = makeClient();
    // #1817 review: the row's `attemptHeadSha` is an IMMUTABLE older head the
    // attempt was dispatched at. A reviewer's later review names the CURRENT
    // (observed) head, so the reconciliation must read the observed head —
    // preferring the attempt baseline would never match the newer review.
    const OLD_BASELINE = "0".repeat(40);
    seedReviewRow(client, { attemptHeadSha: OLD_BASELINE });
    seedReviewEvidence(client, { kind: "review", actionable: true });
    githubPrsMocks.fetchPullRequestReviews.mockResolvedValue([
      liveReview({ id: 900 }),
      // The SAME reviewer's own affirmative disposition at the observed head.
      liveReview({ id: 901, state: "APPROVED", submittedAt: "2026-10-08T11:00:00Z", commitId: HEAD }),
    ]);

    await enqueuePrFixItem(client, conflictEnqueueInput(HEAD) as any);

    const after = client.items[0];
    expect(after.type, "the standing finding is superseded at the observed head").toBe("REBASE");
    expect(after.conflictState ?? null).toBeNull();
  });

  it("defers supersession when the observed head is unobserved: no head, no review can supersede", async () => {
    const client = makeClient();
    seedReviewRow(client);
    seedReviewEvidence(client, { kind: "review", actionable: true });
    githubPrsMocks.fetchPullRequestReviews.mockResolvedValue([
      liveReview({ id: 900 }),
      liveReview({ id: 901, state: "APPROVED", submittedAt: "2026-10-08T11:00:00Z" }),
    ]);

    await enqueuePrFixItem(client, { ...conflictEnqueueInput(HEAD), headSha: undefined } as any);

    const after = client.items[0];
    expect(after.type, "an unobserved head authorizes no supersession").toBe("REVIEW_FEEDBACK");
    expect(after.conflictState, "the finding keeps the row on the review lane").toBe("CONFLICTING");
  });

  it("does not re-route a BLOCKED (human_decision) review row with cleared review evidence", async () => {
    const client = makeClient();
    seedReviewRow(client, {
      status: "BLOCKED",
      outcome: "human_decision",
      decisionDetail: { question: "Which behavior is intended?" },
      disposedAt: new Date(Date.UTC(2026, 10, 8, 13, 0, 0)),
    });
    seedReviewEvidence(client, { kind: "review", actionable: false });
    githubPrsMocks.fetchPullRequestReviews.mockResolvedValue([]);

    await enqueuePrFixItem(client, conflictEnqueueInput("b".repeat(40)) as any);

    const after = client.items[0];
    expect(after.type, "a human hold is never re-routed by a routing input").toBe("REVIEW_FEEDBACK");
    expect(after.status).toBe("BLOCKED");
    expect(after.outcome).toBe("human_decision");
    expect(after.reason).toBe("Review feedback needs fixes");
  });

  it("does not re-route a PARKED (security_failure) review row with cleared review evidence", async () => {
    const client = makeClient();
    seedReviewRow(client, {
      status: "PARKED",
      outcome: "security_failure",
      disposedAt: new Date(Date.UTC(2026, 10, 8, 13, 0, 0)),
    });
    seedReviewEvidence(client, { kind: "review", actionable: false });
    githubPrsMocks.fetchPullRequestReviews.mockResolvedValue([]);

    await enqueuePrFixItem(client, conflictEnqueueInput("b".repeat(40)) as any);

    const after = client.items[0];
    expect(after.type, "a security hold is never auto-cleared or re-routed").toBe("REVIEW_FEEDBACK");
    expect(after.status).toBe("PARKED");
    expect(after.outcome).toBe("security_failure");
    expect(after.reason).toBe("Review feedback needs fixes");
  });

  it("is idempotent across repeated CONFLICTING observations: no status/generation change, no attempt minted, no lane oscillation", async () => {
    const client = makeClient();
    seedReviewRow(client);
    seedReviewEvidence(client, { kind: "review", actionable: false });
    githubPrsMocks.fetchPullRequestReviews.mockResolvedValue([]);

    await enqueuePrFixItem(client, conflictEnqueueInput("b".repeat(40)) as any);
    const first = { ...client.items[0] };
    await enqueuePrFixItem(client, conflictEnqueueInput("b".repeat(40)) as any);
    const after = client.items[0];

    expect(after.type, "the lane never oscillates back to the review lane").toBe("REBASE");
    expect(after.status).toBe("QUEUED");
    expect(after.generation).toBe(first.generation);
    expect(after.fixAttempts).toBe(first.fixAttempts);
    expect(after.reason).toBe(first.reason);
    expect(after.feedback).toEqual(first.feedback);
  });

  it("never reads the live reviews for a non-REBASE observation (the hot path pays no API call)", async () => {
    const client = makeClient();
    seedReviewRow(client);

    await enqueuePrFixItem(client, {
      repo: REPO,
      pr: PR,
      lane: "NORMAL",
      type: "REVIEW_FEEDBACK",
      reason: "PR review: CHANGES_REQUESTED",
      feedback: "rename the helper again",
      evidenceKey: "review:acme/widgets#7:901",
      headSha: HEAD,
      author: "pr-author-bot",
    } as any);

    expect(githubPrsMocks.fetchPullRequestReviews).not.toHaveBeenCalled();
    expect(client.items[0].type).toBe("REVIEW_FEEDBACK");
  });

  it("does not read the live reviews for a brand-new conflict row (#1817 review)", async () => {
    githubPrsMocks.fetchPullRequestReviews.mockReset();
    githubPrsMocks.fetchPullRequestReviews.mockResolvedValue([liveReview()]);

    const client = makeClient();
    await enqueuePrFixItem(client, conflictEnqueueInput("b".repeat(40)) as any);

    expect(
      githubPrsMocks.fetchPullRequestReviews,
      "a brand-new conflict has no review evidence to reconcile: no forge call",
    ).not.toHaveBeenCalled();
    const row = client.items[0];
    expect(row.type).toBe("REBASE");
    expect(row.status).toBe("QUEUED");
  });
});

// ─── Prerequisite rebase routing for a conflicted review row (#1817) ─────────
//
// A review row that holds STANDING findings AND a verified merge conflict is
// stranded on the review lane: the conflict blocks the review work, so the
// PREREQUISITE rebase must run on the dedicated mechanical lane (the pool /
// capability / concurrency gates and the bounded model phase live there) while
// the review findings stay durable and become eligible again once the
// conflict clears. The flip needs PROOF that the ordinary attempt could not
// proceed: the findings still stand AND the row already burned an attempt
// without proven progress (#1543 stagnation).

/** A REVIEW_FEEDBACK observation (the sync re-reads every review, every sweep). */
function reviewEnqueueInput(overrides: Record<string, unknown> = {}) {
  return {
    repo: REPO,
    pr: PR,
    lane: "NORMAL",
    type: "REVIEW_FEEDBACK",
    reason: "PR review: CHANGES_REQUESTED",
    feedback: "rename the helper again",
    evidenceKey: "review:acme/widgets#7:901",
    evidenceKind: "review" as const,
    evidenceVersion: "state=changes_requested|commit=bbb",
    evidenceActionable: true,
    headSha: HEAD,
    author: "pr-author-bot",
    ...overrides,
  };
}

describe("prerequisite rebase routing for a conflicted review row (#1817)", () => {
  beforeEach(() => {
    githubPrsMocks.fetchPullRequestReviews.mockReset();
    githubPrsMocks.fetchPullRequestReviews.mockResolvedValue(null);
  });

  it("routes a QUEUED review row with standing findings and a burned attempt onto the mechanical REBASE lane", async () => {
    const client = makeClient();
    seedReviewRow(client, { stagnationCount: 1 });
    seedReviewEvidence(client, { kind: "review", actionable: true });
    githubPrsMocks.fetchPullRequestReviews.mockResolvedValue([liveReview()]);

    await enqueuePrFixItem(client, conflictEnqueueInput("b".repeat(40)) as any);

    const after = client.items[0];
    expect(after.type, "the dedicated REBASE lane takes the row").toBe("REBASE");
    expect(after.reason, "the review work's reason is preserved — it only waits for its prerequisite").toBe(
      "Review feedback needs fixes",
    );
    expect(after.feedback, "the conflict observation's instruction wall is not appended").toEqual([
      "rename the helper",
    ]);
    expect(after.conflictState, "the row is still a conflicted PR").toBe("CONFLICTING");
    expect(after.conflictHeadSha).toBe("b".repeat(40));
    expect(after.conflictFlaggedAt).toBeInstanceOf(Date);
    // The flip is a ROUTING input only.
    expect(after.status).toBe("QUEUED");
    expect(after.generation, "no fresh attempt is minted").toBe(1);
    expect(after.fixAttempts).toBe(1);
    expect(after.stagnationCount, "the attempt counters are untouched").toBe(1);
    expect(after.lane).toBe("NORMAL");
    expect(after.claimant).toBe("pr-author-bot");
  });

  it("keeps the #1689 collapse when no attempt has settled without progress yet", async () => {
    const client = makeClient();
    seedReviewRow(client, { stagnationCount: 0 });
    seedReviewEvidence(client, { kind: "review", actionable: true });
    githubPrsMocks.fetchPullRequestReviews.mockResolvedValue([liveReview()]);

    await enqueuePrFixItem(client, conflictEnqueueInput("b".repeat(40)) as any);

    const after = client.items[0];
    expect(after.type, "no proven stagnation yet — the review lane keeps the row").toBe("REVIEW_FEEDBACK");
    expect(after.reason).toBe("Review feedback needs fixes");
    expect(after.feedback).toEqual(["rename the helper"]);
    expect(after.conflictState).toBe("CONFLICTING");
  });

  it("does not flip a REVIEW_FEEDBACK row back onto the review lane when it is already in the prerequisite state", async () => {
    const client = makeClient();
    seedReviewRow(client, {
      type: "REBASE",
      conflictState: "CONFLICTING",
      conflictHeadSha: "b".repeat(40),
      conflictFlaggedAt: new Date(Date.UTC(2026, 10, 8, 13, 0, 0)),
    });
    seedReviewEvidence(client, { kind: "review", actionable: true });

    await enqueuePrFixItem(client, reviewEnqueueInput() as any);

    const after = client.items[0];
    expect(after.type, "the row waits on its prerequisite — no lane bounce").toBe("REBASE");
    expect(after.feedback, "the finding is still added to the row's feedback").toEqual([
      "rename the helper",
      "rename the helper again",
    ]);
    expect(after.reason, "the review work's reason survives — the row's work waits on its prerequisite").toBe(
      "Review feedback needs fixes",
    );
    expect(after.status).toBe("QUEUED");
    expect(after.generation).toBe(1);
    expect(after.lane).toBe("NORMAL");
    expect(
      client.ledger.find((row: any) => row.identity === "review:acme/widgets#7:901"),
      "the finding is still recorded in the durable ledger",
    ).toMatchObject({ kind: "review", actionable: true });
  });

  it("keeps a prerequisite row on the mechanical lane when an unrelated observation lands on it", async () => {
    const client = makeClient();
    seedReviewRow(client, {
      type: "REBASE",
      conflictState: "CONFLICTING",
      conflictHeadSha: "b".repeat(40),
      conflictFlaggedAt: new Date(Date.UTC(2026, 10, 8, 13, 0, 0)),
    });
    seedReviewEvidence(client, { kind: "review", actionable: true });

    await enqueuePrFixItem(client, {
      repo: REPO,
      pr: PR,
      lane: "NORMAL",
      type: "CI_FAILURE",
      reason: "Failing check: ci/build (failure)",
      feedback: "CI check \"ci/build\" failed.",
      evidenceKey: "check_run:acme/widgets#7:ci-build",
      evidenceKind: "check_run" as const,
      evidenceVersion: "head=bbb|status=completed|conclusion=failure",
      evidenceActionable: true,
      headSha: HEAD,
      author: "pr-author-bot",
    } as any);

    const after = client.items[0];
    expect(after.type, "the prerequisite keeps the row on the mechanical lane").toBe("REBASE");
    expect(after.reason, "the review work's reason survives").toBe("Review feedback needs fixes");
    expect(after.feedback.join(" "), "the new observation's feedback is appended").toContain("CI check");
    expect(after.conflictState, "the marker still tracks the conflict").toBe("CONFLICTING");
  });

  it("still routes a new review finding to the review lane on a PURE rebase row", async () => {
    const client = makeClient();
    seedReviewRow(client, {
      type: "REBASE",
      reason: "Mechanical rebase: PR CONFLICTING against base (#1327)",
      feedback: ["Mechanical rebase required: this PR is CONFLICTING against its base branch (#1327)."],
      conflictState: "CONFLICTING",
      conflictHeadSha: "b".repeat(40),
      conflictFlaggedAt: new Date(Date.UTC(2026, 10, 8, 13, 0, 0)),
    });
    // No actionable review evidence in the ledger: this row never held review
    // work, so a new finding routes to the review lane as today.
    seedReviewEvidence(client, { kind: "review", actionable: false });

    await enqueuePrFixItem(client, reviewEnqueueInput() as any);

    const after = client.items[0];
    expect(after.type, "a pure rebase row is not a prerequisite row").toBe("REVIEW_FEEDBACK");
    expect(after.feedback).toContain("rename the helper again");
  });

  it("never re-routes a held review row (BLOCKED / PARKED)", async () => {
    for (const held of [
      { status: "BLOCKED", outcome: "human_decision" },
      { status: "PARKED", outcome: "security_failure" },
    ]) {
      const client = makeClient();
      seedReviewRow(client, { ...held, stagnationCount: 1, disposedAt: new Date(Date.UTC(2026, 10, 8, 13, 0, 0)) });
      seedReviewEvidence(client, { kind: "review", actionable: true });
      githubPrsMocks.fetchPullRequestReviews.mockResolvedValue([liveReview()]);

      await enqueuePrFixItem(client, conflictEnqueueInput("b".repeat(40)) as any);

      const after = client.items[0];
      expect(after.type, `a ${held.status} hold is never re-routed`).toBe("REVIEW_FEEDBACK");
      expect(after.status).toBe(held.status);
      expect(after.outcome).toBe(held.outcome);
      expect(after.reason, "the hold's reason is not silently replaced").toBe("Review feedback needs fixes");
    }
  });

  it("does not flip a row a writer holds right now: a current-generation dispatch stamp defers the flip", async () => {
    const client = makeClient();
    // The exact settled prerequisite, not generic stagnation (#1817 review):
    // a dispatch stamp naming the CURRENT generation means a writer holds the
    // attempt — retyping the row mid-hand-out would swap the work under a
    // live writer on a stale stagnation count.
    seedReviewRow(client, {
      stagnationCount: 1,
      dispatchedGeneration: 1,
      dispatchedAt: new Date(Date.UTC(2026, 10, 8, 12, 0, 0)),
      agentHandouts: ["alpha@1"],
      handoutReceipts: ["receipt-1"],
    });
    seedReviewEvidence(client, { kind: "review", actionable: true });
    githubPrsMocks.fetchPullRequestReviews.mockResolvedValue([liveReview()]);

    await enqueuePrFixItem(client, conflictEnqueueInput("b".repeat(40)) as any);

    const after = client.items[0];
    expect(after.type, "the row waits for its live writer — no retype under it").toBe("REVIEW_FEEDBACK");
    expect(after.status).toBe("QUEUED");
    expect(after.generation).toBe(1);
    expect(after.stagnationCount, "the counters are untouched").toBe(1);
    expect(after.conflictState, "the marker still tracks the conflict").toBe("CONFLICTING");
  });

  it("is idempotent across repeated CONFLICTING observations on a prerequisite row", async () => {
    const client = makeClient();
    seedReviewRow(client, { stagnationCount: 1 });
    seedReviewEvidence(client, { kind: "review", actionable: true });
    githubPrsMocks.fetchPullRequestReviews.mockResolvedValue([liveReview()]);

    await enqueuePrFixItem(client, conflictEnqueueInput("b".repeat(40)) as any);
    const first = { ...client.items[0] };
    await enqueuePrFixItem(client, conflictEnqueueInput("c".repeat(40)) as any);
    const after = client.items[0];

    expect(after.type, "the lane never oscillates").toBe("REBASE");
    expect(after.status).toBe(first.status);
    expect(after.generation, "no attempt is minted").toBe(first.generation);
    expect(after.fixAttempts).toBe(first.fixAttempts);
    expect(after.stagnationCount).toBe(first.stagnationCount);
    expect(after.lane).toBe(first.lane);
    expect(after.reason, "the review work's reason survives the repeat").toBe(first.reason);
    expect(after.feedback, "the conflict instruction wall is not appended on the repeat").toEqual(first.feedback);
    expect(after.conflictHeadSha, "the marker still tracks the conflict").toBe("c".repeat(40));
  });
});

// ─── Parked-row recovery for a conflicted review row (#1953) ─────────────────
//
// A budget-exhausted PARKED review row with standing findings is stranded:
// recovery row 9 holds budget-exhausted parks forever, and the operator
// requeue — the only previous escape — re-opened review work on the same
// conflicting head. A verified CONFLICTING observation now routes the row
// onto the mechanical REBASE lane (QUEUED + REBASE + the live marker) with
// both bounded budgets restarted, in the same pinned write. BLOCKED human holds and
// fail-closed parks are never re-routed.

describe("parked-row recovery for a conflicted review row (#1953)", () => {
  beforeEach(() => {
    githubPrsMocks.fetchPullRequestReviews.mockReset();
    githubPrsMocks.fetchPullRequestReviews.mockResolvedValue(null);
  });

  it("routes a budget-exhausted PARKED review row onto the mechanical REBASE lane", async () => {
    const client = makeClient();
    seedReviewRow(client, {
      status: "PARKED",
      outcome: "no_progress",
      stagnationCount: maxPrFixStagnation(),
      disposedAt: new Date(Date.UTC(2026, 10, 8, 13, 0, 0)),
      // #1953 review: the PRODUCTION park shape — the capped refusal
      // settlement parks the row WITHOUT bumping the generation or clearing
      // the dispatch stamp, even though it clears the hand-out records. The
      // stamp naming the consumed generation is settled-attempt residue,
      // not a live writer, so the routing must recover it.
      generation: 1,
      dispatchedGeneration: 1,
      dispatchedAt: new Date(Date.UTC(2026, 10, 8, 12, 30, 0)),
      agentHandouts: [],
      handoutReceipts: [],
      handoutAcks: [],
      handoutAckTimes: [],
      // A stale transferred-episode marker from a superseded episode (a
      // different id than the observed one) must not survive the routing:
      // the routed row's OWN rebase refusal could be swallowed by the
      // duplicate gate.
      rebaseEpisodeTransferred: true,
      rebaseEpisodeTransferredAt: new Date(Date.UTC(2026, 10, 8, 12, 0, 0)),
      rebaseEpisodeId: "episode-superseded",
    });
    seedReviewEvidence(client, { kind: "review", actionable: true });
    githubPrsMocks.fetchPullRequestReviews.mockResolvedValue([liveReview()]);

    await enqueuePrFixItem(client, conflictEnqueueInput("b".repeat(40)) as any);

    const after = client.items[0];
    expect(after.type, "the mechanical lane takes the stranded row").toBe("REBASE");
    expect(after.status).toBe("QUEUED");
    expect(after.conflictState).toBe("CONFLICTING");
    expect(after.conflictHeadSha).toBe("b".repeat(40));
    expect(after.stagnationCount, "the mechanical lane starts a fresh bounded budget").toBe(0);
    expect(after.generation, "the routing mints a fresh attempt").toBe(2);
    expect(after.dispatchedGeneration, "the fresh attempt clears the residue stamp").toBeNull();
    expect(after.outcome, "the park's exhausted outcome dies with the hold").toBeNull();
    expect(after.staleDisposition, "the routing decision addresses the fresh evidence — no stale flag").toBe(false);
    expect(after.rebaseEpisodeTransferred, "the stale episode marker dies with the routing").toBe(false);
    expect(after.rebaseEpisodeTransferredAt).toBeNull();
    expect(after.reason, "the review work's reason is preserved").toBe("Review feedback needs fixes");
    expect(after.feedback, "the review feedback is preserved").toEqual(["rename the helper"]);
    expect(after.lane, "routing never re-classifies the stored lane").toBe("NORMAL");
    expect(after.claimant, "the claimant is preserved").toBe("pr-author-bot");
    expect(
      client.history.some((h: any) => String(h.note).includes("#1953")),
      "the routing is audited in history",
    ).toBe(true);
  });

  it("never re-routes a parked row whose hand-out evidence still names the current generation", async () => {
    const client = makeClient();
    // #1953 review: the writer fence is NOT the dispatch stamp alone —
    // hand-out evidence AT the current generation is. A row still carrying
    // a hand-out token or receipt at its generation may have a writer
    // holding the attempt; the routing defers on it and the row keeps its
    // hold (the operator requeue stays the escape).
    seedReviewRow(client, {
      status: "PARKED",
      outcome: "no_progress",
      stagnationCount: maxPrFixStagnation(),
      disposedAt: new Date(Date.UTC(2026, 10, 8, 13, 0, 0)),
      generation: 1,
      dispatchedGeneration: 1,
      dispatchedAt: new Date(Date.UTC(2026, 10, 8, 12, 30, 0)),
      agentHandouts: ["alpha@1"],
      handoutReceipts: ["receipt-1"],
    });
    seedReviewEvidence(client, { kind: "review", actionable: true });
    githubPrsMocks.fetchPullRequestReviews.mockResolvedValue([liveReview()]);

    await enqueuePrFixItem(client, conflictEnqueueInput("b".repeat(40)) as any);

    const after = client.items[0];
    expect(after.type, "the writer fence defers the routing").toBe("REVIEW_FEEDBACK");
    expect(after.status, "the row keeps its hold").toBe("PARKED");
    expect(after.generation, "no fresh attempt is minted").toBe(1);
    expect(
      after.staleDisposition,
      "the fresh evidence surfaces as a stale disposition on the held row (row 9)",
    ).toBe(true);
  });

  it("routes a park whose hand-out token names an OLDER generation (the token arm is generation-scoped)", async () => {
    const client = makeClient();
    // #1953 review coverage: a prior-generation hand-out token is not
    // evidence of a LIVE writer at the current generation — the token arm
    // parses the token's generation, so stale residue routes.
    seedReviewRow(client, {
      status: "PARKED",
      outcome: "no_progress",
      stagnationCount: maxPrFixStagnation(),
      disposedAt: new Date(Date.UTC(2026, 10, 8, 13, 0, 0)),
      generation: 2,
      dispatchedGeneration: 2,
      dispatchedAt: new Date(Date.UTC(2026, 10, 8, 12, 30, 0)),
      agentHandouts: ["alpha@1"],
    });
    seedReviewEvidence(client, { kind: "review", actionable: true });
    githubPrsMocks.fetchPullRequestReviews.mockResolvedValue([liveReview()]);

    await enqueuePrFixItem(client, conflictEnqueueInput("b".repeat(40)) as any);

    const after = client.items[0];
    expect(after.type, "the stale token does not hold the row").toBe("REBASE");
    expect(after.status).toBe("QUEUED");
    expect(after.generation).toBe(3);
    expect(after.agentHandouts, "the fresh attempt clears the residue token").toEqual([]);
  });

  it("defers on an ack-only hand-out record at the current generation", async () => {
    const client = makeClient();
    // The ack arm defers on its own: no token, no receipt — but the
    // acknowledgement still names the current generation.
    seedReviewRow(client, {
      status: "PARKED",
      outcome: "no_progress",
      stagnationCount: maxPrFixStagnation(),
      disposedAt: new Date(Date.UTC(2026, 10, 8, 13, 0, 0)),
      generation: 1,
      dispatchedGeneration: 1,
      dispatchedAt: new Date(Date.UTC(2026, 10, 8, 12, 30, 0)),
      handoutAcks: ["alpha@1"],
    });
    seedReviewEvidence(client, { kind: "review", actionable: true });
    githubPrsMocks.fetchPullRequestReviews.mockResolvedValue([liveReview()]);

    await enqueuePrFixItem(client, conflictEnqueueInput("b".repeat(40)) as any);

    const after = client.items[0];
    expect(after.type, "the ack arm defers the routing").toBe("REVIEW_FEEDBACK");
    expect(after.status).toBe("PARKED");
    expect(after.generation).toBe(1);
  });

  it("routes a reclaim-exhausted park and restarts both bounded budgets", async () => {
    const client = makeClient();
    seedReviewRow(client, {
      status: "PARKED",
      outcome: "no_progress",
      stagnationCount: 0,
      handoutReclaims: maxPrFixReclaims(),
      disposedAt: new Date(Date.UTC(2026, 10, 8, 13, 0, 0)),
    });
    seedReviewEvidence(client, { kind: "review", actionable: true });
    githubPrsMocks.fetchPullRequestReviews.mockResolvedValue([liveReview()]);

    await enqueuePrFixItem(client, conflictEnqueueInput("b".repeat(40)) as any);

    const after = client.items[0];
    expect(after.type, "the reclaim cap is an exhaustion too").toBe("REBASE");
    expect(after.status).toBe("QUEUED");
    expect(after.stagnationCount).toBe(0);
    expect(after.handoutReclaims, "the fresh generation restarts the reclaim budget too").toBe(0);
  });

  it("never re-routes an already-transferred episode reobservation", async () => {
    const client = makeClient();
    const observedHead = "b".repeat(40);
    seedReviewRow(client, {
      status: "PARKED",
      outcome: "no_progress",
      stagnationCount: maxPrFixStagnation(),
      disposedAt: new Date(Date.UTC(2026, 10, 8, 13, 0, 0)),
      rebaseEpisodeTransferred: true,
      rebaseEpisodeId: rebaseEpisodeIdentity(REPO, PR, null, observedHead),
    });
    seedReviewEvidence(client, { kind: "review", actionable: true });
    githubPrsMocks.fetchPullRequestReviews.mockResolvedValue([liveReview()]);

    await enqueuePrFixItem(client, conflictEnqueueInput(observedHead) as any);

    const after = client.items[0];
    expect(after.type, "the transferred episode keeps its own treatment (#1675)").toBe("REVIEW_FEEDBACK");
    expect(after.status).toBe("PARKED");
  });

  it("never re-routes a parked row that is not review-typed", async () => {
    const client = makeClient();
    seedReviewRow(client, {
      status: "PARKED",
      outcome: "no_progress",
      stagnationCount: maxPrFixStagnation(),
      disposedAt: new Date(Date.UTC(2026, 10, 8, 13, 0, 0)),
      type: "REBASE",
      conflictState: "CONFLICTING",
      conflictHeadSha: "b".repeat(40),
      conflictFlaggedAt: new Date(Date.UTC(2026, 10, 8, 13, 0, 0)),
    });
    seedReviewEvidence(client, { kind: "review", actionable: true });
    githubPrsMocks.fetchPullRequestReviews.mockResolvedValue([liveReview()]);

    await enqueuePrFixItem(client, conflictEnqueueInput("b".repeat(40)) as any);

    const after = client.items[0];
    expect(after.type, "only a REVIEW_FEEDBACK row is a routing candidate").toBe("REBASE");
    expect(after.status).toBe("PARKED");
  });

  it("keeps a budget-available PARKED review row held", async () => {
    const client = makeClient();
    seedReviewRow(client, {
      status: "PARKED",
      outcome: "no_progress",
      stagnationCount: 0,
      disposedAt: new Date(),
    });
    seedReviewEvidence(client, { kind: "review", actionable: true });
    githubPrsMocks.fetchPullRequestReviews.mockResolvedValue([liveReview()]);

    await enqueuePrFixItem(client, conflictEnqueueInput("b".repeat(40)) as any);

    const after = client.items[0];
    expect(after.type, "budget available — the row stays on the review lane").toBe("REVIEW_FEEDBACK");
    expect(after.status).toBe("PARKED");
  });

  it("does not route when the review evidence is not standing", async () => {
    const client = makeClient();
    seedReviewRow(client, {
      status: "PARKED",
      outcome: "no_progress",
      stagnationCount: maxPrFixStagnation(),
      disposedAt: new Date(Date.UTC(2026, 10, 8, 13, 0, 0)),
    });
    seedReviewEvidence(client, { kind: "review", actionable: false });

    await enqueuePrFixItem(client, conflictEnqueueInput("b".repeat(40)) as any);

    const after = client.items[0];
    expect(after.type, "no standing findings — no routing").toBe("REVIEW_FEEDBACK");
    expect(after.status).toBe("PARKED");
  });

  it("never re-routes a fail-closed park, even with an exhausted budget", async () => {
    const client = makeClient();
    seedReviewRow(client, {
      status: "PARKED",
      outcome: "security_failure",
      stagnationCount: maxPrFixStagnation(),
      disposedAt: new Date(Date.UTC(2026, 10, 8, 13, 0, 0)),
    });
    seedReviewEvidence(client, { kind: "review", actionable: true });
    githubPrsMocks.fetchPullRequestReviews.mockResolvedValue([liveReview()]);

    await enqueuePrFixItem(client, conflictEnqueueInput("b".repeat(40)) as any);

    const after = client.items[0];
    expect(after.type, "a fail-closed park is never re-routed").toBe("REVIEW_FEEDBACK");
    expect(after.status).toBe("PARKED");
    expect(after.outcome).toBe("security_failure");
  });
});

// ─── Review-lane conflict refusal routes the prerequisite (#1865) ─────────────
//
// The #1817 prerequisite routing needs PROOF the ordinary review attempt could
// not proceed: the findings still stand AND the row already burned a settled
// attempt without proven progress (#1543 stagnation). A review-fix attempt
// whose pre-flight refuses the conflict as non-mechanical is exactly such a
// settled no-progress attempt — and before #1865 its settlement declined to a
// human BLOCKED hold without counting, so the conflicted review row stranded.
// The settlement now consumes one unit of the budget AND routes the row onto
// the mechanical REBASE lane itself (the #1817 prerequisite state), so a later
// CONFLICTING observation keeps the row there instead of re-dispatching review
// work that would refuse again.

describe("review-lane conflict refusal routes the #1817 prerequisite (#1865)", () => {
  const AGENT = "smurf";
  const TOKEN = "hnd_1865cafe";
  const REFUSAL = (() => {
    const parsed = parseRebaseRefusal({
      kind: NONMECHANICAL_CONFLICT_KIND,
      conflictingFiles: ["src/lib/a.ts"],
      explanation: "the hunks rewrite the same function",
      baseRef: "main",
      expectedRemoteHead: HEAD,
    });
    if (!parsed.ok) throw new Error("fixture refusal must parse");
    return parsed.refusal;
  })();

  /** Seed the review row dispatched to AGENT at generation 1 with the live receipt. */
  function seedDispatchedReviewRow(client: any, overrides: Record<string, unknown> = {}) {
    return seedReviewRow(client, {
      generation: 1,
      dispatchedGeneration: 1,
      dispatchedAt: new Date(Date.UTC(2026, 10, 8, 12, 30, 0)),
      agentHandouts: [`${AGENT}@1`],
      handoutAcks: [`${AGENT}@1`],
      handoutAckTimes: [new Date(Date.UTC(2026, 10, 8, 12, 30, 5)).toISOString()],
      handoutReceipts: [`${TOKEN}@${AGENT}@1`],
      conflictState: "CONFLICTING",
      conflictHeadSha: HEAD,
      conflictFlaggedAt: new Date(Date.UTC(2026, 10, 8, 12, 0, 0)),
      ...overrides,
    });
  }

  beforeEach(() => {
    githubPrsMocks.fetchPullRequestReviews.mockReset();
    githubPrsMocks.fetchPullRequestHeadSha.mockReset();
  });

  it("the refusal settlement routes the row onto the REBASE lane itself, and the next CONFLICTING observation keeps it there", async () => {
    const client = makeClient();
    seedDispatchedReviewRow(client);
    seedReviewEvidence(client, { kind: "review", actionable: true });
    githubPrsMocks.fetchPullRequestHeadSha.mockResolvedValue(HEAD);
    githubPrsMocks.fetchPullRequestReviews.mockResolvedValue([liveReview()]);

    // The review-fix attempt's pre-flight refuses the conflict as non-mechanical.
    const settled = await transferRebaseEpisodeToFix(client as any, {
      itemId: "item-review",
      generation: 1,
      agentName: AGENT,
      handoutToken: TOKEN,
      refusal: REFUSAL,
    });
    expect(settled.action).toBe("refusal_settled");
    expect(client.items[0].stagnationCount, "the refusal counts toward #1543 stagnation").toBe(1);
    expect(client.items[0].status).toBe("QUEUED");
    expect(client.items[0].dispatchedGeneration).toBeNull();
    expect(client.items[0].type, "the settlement itself routes the row onto the mechanical lane").toBe("REBASE");

    // The next sync sweep re-observes the conflict: the row already carries the
    // prerequisite state, so the observation keeps it on the mechanical lane —
    // the review work's reason/feedback stay on the row and become eligible
    // again once the conflict clears.
    await enqueuePrFixItem(client, conflictEnqueueInput(HEAD) as any);

    const after = client.items[0];
    expect(after.type, "the prerequisite keeps the row on the mechanical REBASE lane").toBe("REBASE");
    expect(after.status).toBe("QUEUED");
    expect(after.reason, "the review work's reason is preserved").toBe("Review feedback needs fixes");
    expect(after.feedback, "the review feedback is preserved").toEqual(["rename the helper"]);
    expect(after.conflictState).toBe("CONFLICTING");
    expect(after.stagnationCount, "the observation is routing-neutral; the counters stay").toBe(1);
    expect(after.generation, "no fresh attempt is minted").toBe(2);
  });

  it("without the settlement the same observation keeps the #1689 collapse: the guard stays unarmed", async () => {
    const client = makeClient();
    seedDispatchedReviewRow(client);
    seedReviewEvidence(client, { kind: "review", actionable: true });
    githubPrsMocks.fetchPullRequestReviews.mockResolvedValue([liveReview()]);

    // No settlement ran: the row still holds zero settled no-progress attempts.
    expect(client.items[0].stagnationCount).toBe(0);

    await enqueuePrFixItem(client, conflictEnqueueInput(HEAD) as any);

    const after = client.items[0];
    expect(after.type, "the collapse keeps the review lane while the guard is unarmed").toBe("REVIEW_FEEDBACK");
    expect(after.conflictState).toBe("CONFLICTING");
  });

  it("the capped refusal park is recovered by the next CONFLICTING observation (#1953 review)", async () => {
    const client = makeClient();
    // One unit short of the cap: the refusal settles by PARKING the row.
    seedDispatchedReviewRow(client, { stagnationCount: maxPrFixStagnation() - 1 });
    seedReviewEvidence(client, { kind: "review", actionable: true });
    githubPrsMocks.fetchPullRequestHeadSha.mockResolvedValue(HEAD);
    githubPrsMocks.fetchPullRequestReviews.mockResolvedValue([liveReview()]);

    const settled = await transferRebaseEpisodeToFix(client as any, {
      itemId: "item-review",
      generation: 1,
      agentName: AGENT,
      handoutToken: TOKEN,
      refusal: REFUSAL,
    });
    expect(settled.action).toBe("parked");
    // The PRODUCTION park shape: the settlement clears the hand-out records
    // but parks WITHOUT bumping the generation or clearing the dispatch
    // stamp, so the stamp naming the consumed generation is residue.
    expect(client.items[0].status).toBe("PARKED");
    expect(client.items[0].dispatchedGeneration, "the park leaves the stamp as residue").toBe(1);
    expect(client.items[0].handoutReceipts).toEqual([]);
    expect(client.items[0].agentHandouts).toEqual([]);

    // The next verified CONFLICTING observation recovers the parked row:
    // the stamp alone is settled-attempt residue, so the routing arms.
    await enqueuePrFixItem(client, conflictEnqueueInput("b".repeat(40)) as any);

    const after = client.items[0];
    expect(after.type, "the stranded row leaves for the mechanical lane").toBe("REBASE");
    expect(after.status).toBe("QUEUED");
    expect(after.generation, "the routing mints a fresh attempt").toBe(2);
    expect(after.dispatchedGeneration, "the fresh attempt clears the residue stamp").toBeNull();
    expect(after.stagnationCount, "the mechanical lane starts a fresh bounded budget").toBe(0);
    expect(after.conflictState).toBe("CONFLICTING");
    expect(after.conflictHeadSha).toBe("b".repeat(40));
    expect(after.reason, "the review work's reason is preserved").toBe("Review feedback needs fixes");
    expect(after.feedback, "the review feedback is preserved").toEqual(["rename the helper"]);
  });
});
