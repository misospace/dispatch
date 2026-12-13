// @vitest-environment node
// #1864: a completed, acknowledged REBASE attempt whose success report defers
// on the merge-state gate must retire its OWN hand-out. GitHub computes
// mergeability asynchronously after a force-push, so the rebase-success report
// lands while `mergeable` is still null; before the fix the deferral released
// nothing, and the QUEUED row then carried current-generation dispatch
// evidence every recovery owner correctly defers on — the #1817 restore gate
// (a QUEUED row restores only verified-undispatched, #1842), the REBASE lane's
// concurrency-1 self-gate, and the enqueue routing arms — while #1419 never
// ages out an acked hand-out of a still-heartbeating agent. Live incident
// (misospace/courier#1070): acked stamp from 04:03, still QUEUED at 16:53,
// zero dispatches, the #1840 operator release the only escape.
//
// Fake-client based (mirrors pr-fix-queue-rebase-transfer.test.ts), driving
// the real `resolvePrFixFromAgentReport` → release → `clearResolvedConflictItems`
// → restore chain, and finally running the REAL next-task first-hand-out
// stamp CAS to prove the restored row is hand-out eligible.
import { describe, it, expect, vi, beforeEach } from "vitest";

const { surfacingMocks, githubPrsMocks } = vi.hoisted(() => ({
  surfacingMocks: {
    surfacePrFixBlocked: vi.fn(async () => ({ labelApplied: false, commentPosted: false, errors: [] })),
    surfacePrFixParked: vi.fn(async () => ({
      commentPosted: false,
      commentUpdated: false,
      skippedTerminal: false,
      errors: [],
    })),
    surfacePrFixRequeued: vi.fn(async () => ({ labelRemoved: false, commentUpdated: false, errors: [] })),
    surfacePrFixUnblocked: vi.fn(async () => ({ labelRemoved: false, commentUpdated: false, errors: [] })),
    extractUrlsFromText: vi.fn(() => [] as string[]),
  },
  githubPrsMocks: {
    fetchPullRequestMergeState: vi.fn(async () => ({ mergeableState: null, mergeable: null })),
    fetchPullRequestHeadSha: vi.fn(async () => null as string | null),
    fetchPullRequestState: vi.fn(async () => ({ state: null, mergedAt: null })),
  },
}));

vi.mock("./pr-fix-surfacing", () => ({
  surfacePrFixBlocked: surfacingMocks.surfacePrFixBlocked,
  surfacePrFixParked: surfacingMocks.surfacePrFixParked,
  surfacePrFixRequeued: surfacingMocks.surfacePrFixRequeued,
  surfacePrFixUnblocked: surfacingMocks.surfacePrFixUnblocked,
  extractUrlsFromText: surfacingMocks.extractUrlsFromText,
  NEEDS_HUMAN_LABEL: "needs-human",
  NEEDS_HUMAN_COMMENT_MARKER: "<!-- dispatch-pr-fix-blocked -->",
  PARKED_COMMENT_MARKER: "<!-- dispatch-pr-fix-parked -->",
  DISPATCH_FIX_REPLY_MARKER: "<!-- dispatch-fix-reply -->",
}));

vi.mock("./github-prs", () => ({
  fetchPullRequestMergeState: githubPrsMocks.fetchPullRequestMergeState,
  fetchPullRequestHeadSha: githubPrsMocks.fetchPullRequestHeadSha,
  fetchPullRequestState: githubPrsMocks.fetchPullRequestState,
}));

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import { clearResolvedConflictItems } from "./pr-followup-ingestion";
import { resolvePrFixFromAgentReport } from "./pr-fix-queue/report-resolution";
import { agentHandoutToken, handoutReceipt } from "./pr-fix-queue/handout";
import { maxPrFixStagnation } from "./pr-fix-queue/external-wait";
import { type PrFixQueueClient } from "./pr-fix-queue/client";

// ─── Fake client ─────────────────────────────────────────────────────────────

function sameValue(a: unknown, b: unknown): boolean {
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

// Prisma-shaped matcher: `equals`/`in`/`not` operators, AND/OR combinators,
// and SQL-`<>` semantics for `not` (a NULL never satisfies `{ not: value }` —
// the null case is an explicit OR branch in the next-task stamp pin).
function matchesWhere(row: any, where: any): boolean {
  for (const [key, cond] of Object.entries(where ?? {})) {
    if (key === "AND") {
      if (!(cond as any[]).every((clause) => matchesWhere(row, clause))) return false;
      continue;
    }
    if (key === "OR") {
      if (!(cond as any[]).some((clause) => matchesWhere(row, clause))) return false;
      continue;
    }
    const value = row[key];
    if (cond !== null && typeof cond === "object" && !(cond instanceof Date) && !Array.isArray(cond)) {
      for (const [op, operand] of Object.entries(cond as Record<string, unknown>)) {
        if (op === "equals") {
          if (!sameValue(value, operand)) return false;
        } else if (op === "in") {
          if (!(operand as unknown[]).includes(value)) return false;
        } else if (op === "not") {
          if (value === null || value === undefined) return false;
          if (sameValue(value, operand)) return false;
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

function makeClient(): PrFixQueueClient & { items: any[]; ledger: any[]; history: any[]; runs: any[] } {
  const items: any[] = [];
  const ledger: any[] = [];
  const history: any[] = [];
  const runs: any[] = [];
  const client: any = {
    items,
    ledger,
    history,
    runs,
    // #1840 attempt-writer ledger: seeded per test with the attempt identity
    // `tasks/report` stamps. A finished run past the settlement grace
    // classifies `settled`; an EMPTY surface classifies `unknown` (fail
    // closed) — neither authorizes nor blocks the receipt-fenced release.
    agentRun: {
      findFirst: async ({ where }: any) => {
        const hits = runs.filter(
          (run) =>
            run.prFixQueueItemId === where.prFixQueueItemId &&
            run.prFixGeneration === where.prFixGeneration &&
            (where.finishedAt === undefined ||
              (where.finishedAt === null ? run.finishedAt == null : run.finishedAt === where.finishedAt)),
        );
        if (where.orderBy?.finishedAt === "desc") {
          return (
            [...hits].sort((a, b) => (b.finishedAt?.getTime?.() ?? 0) - (a.finishedAt?.getTime?.() ?? 0))[0] ?? null
          );
        }
        return hits[0] ?? null;
      },
    },
    issue: { findFirst: async () => null },
    prFixQueueItem: {
      findUnique: async ({ where }: any) =>
        where.repo_pr
          ? items.find((r) => r.repo === where.repo_pr.repo && r.pr === where.repo_pr.pr) ?? null
          : items.find((r) => r.id === where.id) ?? null,
      findMany: async ({ where }: any) => items.filter((r) => matchesWhere(r, where ?? {})),
      updateMany: async ({ where, data }: any) => {
        const hits = items.filter((r) => matchesWhere(r, where));
        for (const row of hits) applyData(row, data);
        return { count: hits.length };
      },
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
            r.itemId === where.itemId &&
            (where.contentSignature === undefined || r.contentSignature === where.contentSignature),
        ),
      upsert: async ({ where, create, update }: any) => {
        const { itemId, identity } = where.itemId_identity;
        const existing = ledger.find((r) => r.itemId === itemId && r.identity === identity);
        if (existing) {
          Object.assign(existing, update);
          return existing;
        }
        const row = { ...create };
        ledger.push(row);
        return row;
      },
    },
    $transaction: async (fn: any) => fn(client),
  };
  return client;
}

// ─── Fixtures (the live incident shape) ──────────────────────────────────────

const REPO = "misospace/courier";
const PR = 1070;
const ITEM_ID = "item-1070";
const GENERATION = 4;
const AGENT = "rebot";
const TOKEN = "hnd_deadbeefcafe1234";
// The head the rebase attempt was baselined on, and the head the successful
// rebase force-pushed (publication landed; the deferral is only about the
// mergeability VERIFICATION, never about whether the work ran).
const HEAD_BEFORE = "aaaabbbbccccdddd";
const HEAD_AFTER = "1111222233334444";
// The stamp from 04:03 — the incident's last queue movement.
const STAMPED_AT = new Date(Date.UTC(2026, 11, 13, 4, 3, 0));

/**
 * Seed the incident row: the #1817 prerequisite REBASE row with STANDING
 * review work, currently stamped at GENERATION with the rebase executor's
 * acked live receipt, the rebase PUBLISHED (head moved past the attempt
 * baseline), and the executor's finished run stamped on the ledger.
 */
function seedIncidentRow(client: ReturnType<typeof makeClient>, overrides: Record<string, unknown> = {}) {
  const row = {
    id: ITEM_ID,
    repo: REPO,
    pr: PR,
    type: "REBASE",
    attemptType: "REBASE",
    lane: "NORMAL",
    status: "QUEUED",
    outcome: null,
    issue: null,
    branch: "courier/misospace/courier/issue-994",
    url: `https://github.com/${REPO}/pull/${PR}`,
    title: "feat(ci): add per-digest image package inventory",
    author: "itsmiso-ai",
    claimant: "itsmiso-ai",
    claimantSource: "pr-author",
    reason: "Review feedback needs fixes",
    feedback: ["guard the inventory when the source field is missing"],
    conflictState: "CONFLICTING",
    conflictHeadSha: HEAD_BEFORE,
    conflictFlaggedAt: new Date(Date.UTC(2026, 11, 12, 22, 0, 0)),
    generation: GENERATION,
    fixAttempts: 2,
    stagnationCount: 1,
    handoutReclaims: 0,
    queuedAt: new Date(Date.UTC(2026, 11, 11, 7, 47, 0)),
    updatedAt: STAMPED_AT,
    evidenceSequence: 1,
    attemptEvidenceWatermark: 1,
    postDispatchEvidenceKeys: [],
    headSha: HEAD_AFTER,
    attemptHeadSha: HEAD_BEFORE,
    // Current-generation stamp + acked live hand-out — the pinned state.
    dispatchedGeneration: GENERATION,
    dispatchedAt: STAMPED_AT,
    agentHandouts: [agentHandoutToken(AGENT, GENERATION)],
    handoutReceipts: [handoutReceipt(TOKEN, AGENT, GENERATION)],
    handoutAcks: [agentHandoutToken(AGENT, GENERATION)],
    handoutAckTimes: ["2026-12-13T04:05:00.000Z"],
    staleDisposition: false,
    disposedAt: null,
    disposedEvidence: null,
    rebaseEpisodeTransferred: false,
    ...overrides,
  };
  client.items.push(row);
  // Standing review finding in the durable ledger: the fix work survives the
  // rebase prerequisite (#1817).
  client.ledger.push({
    itemId: ITEM_ID,
    identity: `review:${REPO}#${PR}:r1`,
    kind: "review",
    version: "state=changes_requested|commit=abc123",
    sequence: 1,
    actionable: true,
  });
  // The executor's finished run, stamped with the attempt identity and well
  // past the settlement grace: the attempt-writer classifies `settled`.
  client.runs.push({
    id: "run-rebase",
    prFixQueueItemId: ITEM_ID,
    prFixGeneration: GENERATION,
    finishedAt: new Date(Date.UTC(2026, 11, 13, 5, 0, 0)),
  });
  return row;
}

function rebaseSuccessReport(
  client: ReturnType<typeof makeClient>,
  attemptOverrides: Record<string, unknown> = {},
) {
  return {
    client,
    repoFullName: REPO,
    pullRequestNumber: PR,
    outcome: "pr_updated" as const,
    summary: "rebased onto main",
    agentName: AGENT,
    attempt: { itemId: ITEM_ID, generation: GENERATION, handoutToken: TOKEN, ...attemptOverrides },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  // The rebase push landed; GitHub is still computing mergeability — the
  // exact async-lag window the live incident died in.
  githubPrsMocks.fetchPullRequestMergeState.mockResolvedValue({ mergeable: null, mergeableState: null });
});

describe("#1864 deferred done-like settlement retires the reporting hand-out", () => {
  it("a completed acked rebase whose success report defers releases its hand-out, restores the standing review work, and is next-task eligible without an operator requeue", async () => {
    const client = makeClient();
    const row = seedIncidentRow(client);

    // Stage 1 — the rebase executor's success report defers (mergeability
    // still computing). The deferral settles nothing, but the attempt is
    // over: the reporting agent's receipt-fenced records must retire.
    const report = await resolvePrFixFromAgentReport(rebaseSuccessReport(client));
    expect(report.action).toBe("deferred");
    expect(report.reason).toContain("not mergeable");
    expect(row.status, "the deferred settlement leaves the row QUEUED").toBe("QUEUED");
    expect(row.generation, "the deferral does not mint an attempt").toBe(GENERATION);
    expect(row.dispatchedGeneration, "the acked stamp died with the finished hand-out").toBeNull();
    expect(row.dispatchedAt).toBeNull();
    expect(row.agentHandouts, "the reporting hand-out records retired").toEqual([]);
    expect(row.handoutReceipts).toEqual([]);
    expect(row.handoutAcks).toEqual([]);
    expect(row.handoutAckTimes).toEqual([]);
    expect(row.attemptEvidenceWatermark, "the released generation re-stamps on re-hand-out").toBeNull();
    expect(row.conflictState, "a deferred report clears no conflict marker").toBe("CONFLICTING");

    // Stage 2 — GitHub computes MERGEABLE; the conflict-clearing sweep runs
    // the #1817 restore. Before the fix the writer gate refused it here
    // forever (current dispatch evidence); now the row is undispatched and
    // the standing review work restores onto the review lane.
    const cleared = await clearResolvedConflictItems(client, {
      repoFullName: REPO,
      prNumber: PR,
      mergeable: "MERGEABLE",
      headSha: HEAD_AFTER,
    });
    expect(cleared, "the restore writer gate now passes").toBe(true);
    expect(row.type, "the remaining fix work is eligible again").toBe("REVIEW_FEEDBACK");
    expect(row.status).toBe("QUEUED");
    expect(row.generation, "a fresh attempt").toBe(GENERATION + 1);
    expect(row.dispatchedGeneration ?? null).toBeNull();
    expect(row.agentHandouts).toEqual([]);
    expect(row.conflictState ?? null).toBeNull();
    expect(row.claimant, "the original ownership is preserved").toBe("itsmiso-ai");
    expect(row.feedback).toEqual(["guard the inventory when the source field is missing"]);

    // Stage 3 — the REAL next-task first-hand-out stamp CAS (#1211 pin)
    // matches the restored row: the generation is undispatched, so the
    // hand-out (and only the hand-out) stamps it. No operator requeue
    // anywhere in this chain.
    const stamp = await client.prFixQueueItem.updateMany({
      where: {
        id: ITEM_ID,
        generation: GENERATION + 1,
        status: "QUEUED",
        AND: [
          {
            OR: [
              { dispatchedGeneration: null },
              { dispatchedGeneration: { not: GENERATION + 1 } },
            ],
          },
          {
            OR: [{ ciParkState: null }, { ciParkState: { not: "active" } }],
          },
        ],
      },
      data: {
        dispatchedAt: new Date(Date.UTC(2026, 11, 13, 17, 0, 0)),
        dispatchedGeneration: GENERATION + 1,
        postDispatchEvidenceKeys: [],
      },
    });
    expect(stamp.count, "the restored row is hand-out eligible").toBe(1);
    expect(row.dispatchedGeneration).toBe(GENERATION + 1);
  });

  it("keeps another agent's live hand-out (and the stamps) when the reporting agent defers — the #1842 ownership fence stays closed", async () => {
    const client = makeClient();
    const row = seedIncidentRow(client, {
      agentHandouts: [agentHandoutToken(AGENT, GENERATION), agentHandoutToken("ally", GENERATION)],
      handoutReceipts: [
        handoutReceipt(TOKEN, AGENT, GENERATION),
        handoutReceipt("hnd_ffff0000aaaa1111", "ally", GENERATION),
      ],
    });

    const report = await resolvePrFixFromAgentReport(rebaseSuccessReport(client));
    expect(report.action).toBe("deferred");
    // Only the reporting agent's entries retire; the other live hand-out
    // keeps the dispatch stamps (the generation still has a writer).
    expect(row.agentHandouts).toEqual([agentHandoutToken("ally", GENERATION)]);
    expect(row.handoutReceipts).toEqual([handoutReceipt("hnd_ffff0000aaaa1111", "ally", GENERATION)]);
    expect(row.handoutAcks, "the reporting agent's ack retires with its hand-out").toEqual([]);
    expect(row.handoutAckTimes).toEqual([]);
    expect(row.dispatchedGeneration, "stamps survive while any hand-out is live").toBe(GENERATION);

    // The restore gate still defers: current dispatch evidence remains, and
    // clearing a live hand-out is nobody's automatic authority (#1842).
    const cleared = await clearResolvedConflictItems(client, {
      repoFullName: REPO,
      prNumber: PR,
      mergeable: "MERGEABLE",
      headSha: HEAD_AFTER,
    });
    expect(cleared, "the restore defers while a live writer exists").toBe(false);
    expect(row.type).toBe("REBASE");
    expect(row.generation).toBe(GENERATION);
  });

  it("releases nothing for a stale (rotated) handoutToken on the deferred report — fail closed", async () => {
    const client = makeClient();
    const row = seedIncidentRow(client);

    const report = await resolvePrFixFromAgentReport(rebaseSuccessReport(client, { handoutToken: "hnd_wrongtoken000000" }));
    expect(report.action).toBe("deferred");
    expect(row.dispatchedGeneration, "a rotated receipt authorizes no release").toBe(GENERATION);
    expect(row.handoutReceipts).toEqual([handoutReceipt(TOKEN, AGENT, GENERATION)]);
    expect(row.agentHandouts).toEqual([agentHandoutToken(AGENT, GENERATION)]);
  });

  it("releases nothing for a token-less report even on the deferred path — fail closed", async () => {
    const client = makeClient();
    const row = seedIncidentRow(client);
    const attempt = { ...(rebaseSuccessReport(client).attempt as Record<string, unknown>) };
    delete attempt.handoutToken;

    const report = await resolvePrFixFromAgentReport({
      ...rebaseSuccessReport(client),
      attempt: attempt as never,
    });
    expect(report.action).toBe("deferred");
    expect(row.dispatchedGeneration).toBe(GENERATION);
    expect(row.handoutReceipts).toEqual([handoutReceipt(TOKEN, AGENT, GENERATION)]);
  });

  it("releases the reporting hand-out when the merge-state read itself fails (the other deferral)", async () => {
    const client = makeClient();
    const row = seedIncidentRow(client);
    githubPrsMocks.fetchPullRequestMergeState.mockRejectedValue(new Error("network timeout"));

    const report = await resolvePrFixFromAgentReport(rebaseSuccessReport(client));
    expect(report.action).toBe("deferred");
    expect(report.reason).toContain("merge state check failed");
    expect(row.dispatchedGeneration).toBeNull();
    expect(row.agentHandouts).toEqual([]);
    expect(row.handoutReceipts).toEqual([]);
  });

  it("applies the same retire to an ordinary fix-lane report that defers (uniform #1340 semantics)", async () => {
    const client = makeClient();
    const row = seedIncidentRow(client, {
      type: "REVIEW_FEEDBACK",
      attemptType: "REVIEW_FEEDBACK",
      conflictState: null,
      conflictHeadSha: null,
      conflictFlaggedAt: null,
    });

    const report = await resolvePrFixFromAgentReport(rebaseSuccessReport(client));
    expect(report.action).toBe("deferred");
    expect(row.dispatchedGeneration, "the finished report cannot pin the row").toBeNull();
    expect(row.agentHandouts).toEqual([]);
    expect(row.handoutReceipts).toEqual([]);
    expect(row.status).toBe("QUEUED");
  });
});

// #1866 review: the released row is dispatchable again, so the deferred
// settlement must be bounded — otherwise a PR whose merge state never
// verifies is re-dispatched at the same generation round after round, burning
// one worker attempt each time.
describe("#1866 review: the deferred settlement is bounded", () => {
  it("consumes one unit of the row's no-progress budget and stays dispatchable", async () => {
    const client = makeClient();
    const row = seedIncidentRow(client);

    const report = await resolvePrFixFromAgentReport(rebaseSuccessReport(client));
    expect(report.action).toBe("deferred");
    expect(row.stagnationCount, "the unverified settlement consumes the budget").toBe(2);
    expect(row.status, "the row stays dispatchable while the budget lasts").toBe("QUEUED");
    expect(row.dispatchedGeneration).toBeNull();
  });

  it("parks the row instead of re-dispatching it once the budget is exhausted", async () => {
    const client = makeClient();
    const row = seedIncidentRow(client, { stagnationCount: maxPrFixStagnation() - 1 });

    const report = await resolvePrFixFromAgentReport(rebaseSuccessReport(client));
    expect(report.action).toBe("parked");
    expect(report.reason).toContain("no-progress budget is exhausted");
    expect(row.status).toBe("PARKED");
    expect(row.outcome).toBe("no_progress");
    expect(row.stagnationCount).toBe(maxPrFixStagnation());
    expect(surfacingMocks.surfacePrFixParked, "the park is operator-visible").toHaveBeenCalled();
    const history = client.history.find((entry) => entry.status === "PARKED");
    expect(history?.note).toContain("merge state could not be verified");
  });

  it("consumes no budget while another live hand-out keeps the row pinned", async () => {
    const client = makeClient();
    const row = seedIncidentRow(client, {
      agentHandouts: [agentHandoutToken(AGENT, GENERATION), agentHandoutToken("ally", GENERATION)],
      handoutReceipts: [
        handoutReceipt(TOKEN, AGENT, GENERATION),
        handoutReceipt("hnd_ffff0000aaaa1111", "ally", GENERATION),
      ],
    });

    const report = await resolvePrFixFromAgentReport(rebaseSuccessReport(client));
    expect(report.action).toBe("deferred");
    expect(row.stagnationCount, "a pinned row cannot be re-dispatched, so nothing is consumed").toBe(1);
    expect(row.dispatchedGeneration).toBe(GENERATION);
  });

  it("a replayed deferred report ends no live attempt and consumes no budget", async () => {
    const client = makeClient();
    const row = seedIncidentRow(client);

    const first = await resolvePrFixFromAgentReport(rebaseSuccessReport(client));
    expect(first.action).toBe("deferred");
    expect(row.stagnationCount).toBe(2);

    const replay = await resolvePrFixFromAgentReport(rebaseSuccessReport(client));
    expect(replay.action).toBe("deferred");
    expect(row.stagnationCount, "the replay spends no budget").toBe(2);
  });
});
