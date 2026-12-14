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
// stamp CAS — the production `stampPrFixDispatch` helper the route calls — plus
// the production dispatch gates (ownership/claimant, REBASE lane, per-agent
// skip) to prove the restored row is hand-out eligible (#1866 review).
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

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
    fetchPullRequestMergeState: vi.fn(async () => ({ mergeableState: null, mergeable: null, headSha: null as string | null })),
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
import { markPrFixItem } from "./pr-fix-queue/settlement";
import { agentAlreadyHanded, agentHandoutToken, handoutReceipt, stampPrFixDispatch } from "./pr-fix-queue/handout";
import { evaluatePrFixHandoutOwnership } from "./pr-fix-queue/handout-ownership";
import { hasInFlightRebaseHandout } from "./pr-fix-queue/queue-read";
import { isRebaseLaneAgent } from "./pr-fix-queue/lane-admission";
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
// The head a later attempt published — the movement a deferral observes as
// progress against the head the previous deferral recorded.
const HEAD_NEXT = "5555666677778888";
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
    // #1866: the deferred baseline — the head observed at the LAST deferred
    // settlement. Null until a deferral records one.
    deferredHeadSha: null as string | null,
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
  githubPrsMocks.fetchPullRequestMergeState.mockResolvedValue({ mergeable: null, mergeableState: null, headSha: null });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("#1864 deferred done-like settlement retires the reporting hand-out", () => {
  it("a completed acked rebase whose success report defers releases its hand-out, restores the standing review work, and is next-task eligible without an operator requeue", async () => {
    const client = makeClient();
    const row = seedIncidentRow(client);

    // Stage 1 — the rebase executor's success report defers (mergeability
    // still computing). The deferral settles nothing, but the attempt is
    // over: the reporting agent's receipt-fenced records must retire. The
    // mechanical rebase lane gets one attempt per DIRTY episode (#1327), so
    // the deferred rebase attempt parks the row instead of being re-dispatched
    // as another rebase of the same episode.
    const report = await resolvePrFixFromAgentReport(rebaseSuccessReport(client));
    expect(report.action).toBe("parked");
    expect(report.reason).toContain("not mergeable");
    expect(row.status, "the deferred rebase attempt parks the row").toBe("PARKED");
    expect(row.outcome, "the deferred park is fail-closed against PR evidence").toBe("infra_failure");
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
    // the standing review work restores onto the review lane. The deferred
    // park is released by the same sweep: the conflict clearing IS the
    // prerequisite's success, and a fail-closed park is never reopened by PR
    // evidence alone (#1866).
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
    // anywhere in this chain. The stamp is the PRODUCTION helper the
    // next-task route calls, not a copy of its predicate (#1866 review).
    const stamped = await stampPrFixDispatch(client, { id: ITEM_ID, generation: GENERATION + 1 });
    expect(stamped, "the restored row is hand-out eligible").toBe(true);
    expect(row.dispatchedGeneration).toBe(GENERATION + 1);
  });

  it("the restored row clears the PRODUCTION dispatch gates — ownership/claimant, REBASE lane, per-agent skip (#1866 review)", async () => {
    const client = makeClient();
    const row = seedIncidentRow(client);

    const report = await resolvePrFixFromAgentReport(rebaseSuccessReport(client));
    expect(report.action).toBe("parked");
    const cleared = await clearResolvedConflictItems(client, {
      repoFullName: REPO,
      prNumber: PR,
      mergeable: "MERGEABLE",
      headSha: HEAD_AFTER,
    });
    expect(cleared, "the restore writer gate passes").toBe(true);

    // The ownership/claimant gate the next-task route decides on (#1569/#1615).
    // With no declared PR-fix worker identity space the HUMAN-OWNED
    // classification is unavailable (fail-open), so the row is offerable.
    const ownershipRow = {
      id: row.id,
      repo: row.repo,
      pr: row.pr,
      generation: row.generation,
      lane: row.lane,
      issue: row.issue,
      author: row.author,
      claimant: row.claimant,
      claimantSource: row.claimantSource,
      fixType: row.attemptType ?? row.type,
    };
    expect(evaluatePrFixHandoutOwnership(ownershipRow, "enforce", new Set()).decision).toBe("eligible");
    // The same gate with a declared space that does not name the PR-author
    // claimant: the row is HUMAN-OWNED and every mode refuses it (#1615).
    const humanOwned = evaluatePrFixHandoutOwnership(ownershipRow, "enforce", new Set(["some-other-agent"]));
    expect(humanOwned.decision).toBe("refuse");
    expect(humanOwned.refusal).toBe("human-owned");
    // The claimant inside the declared space: offerable again.
    expect(evaluatePrFixHandoutOwnership(ownershipRow, "enforce", new Set(["itsmiso-ai"])).decision).toBe("eligible");

    // The per-agent skip (#1133): the released hand-out no longer suppresses
    // this agent at the restored generation.
    expect(agentAlreadyHanded({ agentHandouts: row.agentHandouts, generation: row.generation }, AGENT)).toBe(false);

    // The REBASE lane admission (#1327): the restored row is fix work again,
    // the lane holds no live rebase hand-out, and the rebase worker pool is
    // fail-closed — only a named agent may hold the mechanical lane.
    expect(row.type).toBe("REVIEW_FEEDBACK");
    expect(await hasInFlightRebaseHandout(client)).toBe(false);
    vi.stubEnv("DISPATCH_REBASE_AGENTS", "rebot");
    expect(isRebaseLaneAgent(AGENT)).toBe(true);
    expect(isRebaseLaneAgent("stranger")).toBe(false);

    // And the production dispatch stamp applies to the restored generation.
    expect(await stampPrFixDispatch(client, { id: row.id, generation: row.generation })).toBe(true);
    expect(row.dispatchedGeneration).toBe(row.generation);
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
    expect(report.action).toBe("parked");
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
// one worker attempt each time. The bound is the queue's consecutive-stagnation
// budget (#1543) and it follows the SAME progress rule every sibling consumer
// applies: a settlement that observed the head advancing past the baseline
// proves progress and RESETS the budget; one that observed no movement
// consumes a unit, and the cap parks the row.
//
// #1866 review: the baseline is the head observed at the LAST deferral
// (`deferredHeadSha`), NOT the attempt's own baseline: the deferred attempt is
// the one that produced the head, so the attempt baseline reads "advanced" on
// every deferral, the count is pinned at 0, and the row is re-dispatched at
// the same generation without bound — the very loop the budget exists to stop.
// The attempt's baseline cannot be re-based instead: it is the #1074
// head-moved guard's baseline, and moving it would refuse the fix the worker
// already published.
describe("#1866 review: the deferred settlement is bounded", () => {
  // The ordinary fix lane: the budget accounting is about the deferred
  // settlement itself, not the rebase lane's one-attempt-per-episode rule.
  function seedFixLaneRow(client: ReturnType<typeof makeClient>, overrides: Record<string, unknown> = {}) {
    return seedIncidentRow(client, {
      type: "REVIEW_FEEDBACK",
      attemptType: "REVIEW_FEEDBACK",
      conflictState: null,
      conflictHeadSha: null,
      conflictFlaggedAt: null,
      ...overrides,
    });
  }

  // The re-dispatch the release enables: the row is handed out again at the
  // same generation, with a fresh receipt.
  function rehandout(row: any, token: string) {
    row.agentHandouts = [agentHandoutToken(AGENT, GENERATION)];
    row.handoutReceipts = [handoutReceipt(token, AGENT, GENERATION)];
    row.dispatchedGeneration = GENERATION;
    row.dispatchedAt = new Date();
  }

  it("accumulates the no-progress budget across consecutive deferrals — the head did not move", async () => {
    const client = makeClient();
    const row = seedFixLaneRow(client, { headSha: HEAD_AFTER, stagnationCount: 0 });

    // The first deferral: the head advanced past the attempt's baseline (the
    // worker published), so it proves progress and resets the budget — and it
    // records the head it observed as the NEXT deferral's baseline.
    const first = await resolvePrFixFromAgentReport(rebaseSuccessReport(client));
    expect(first.action).toBe("deferred");
    expect(row.stagnationCount, "proven progress resets the budget").toBe(0);
    expect(row.deferredHeadSha, "the deferral records the head it observed").toBe(HEAD_AFTER);
    expect(row.status, "the row stays dispatchable while the budget lasts").toBe("QUEUED");

    // The row is re-dispatched (the release made it dispatchable again) and
    // the worker reports again without publishing anything: this deferral
    // observed NO movement since the last one, so it consumes a unit.
    rehandout(row, "hnd_aaaa0000000001");
    const second = await resolvePrFixFromAgentReport(
      rebaseSuccessReport(client, { handoutToken: "hnd_aaaa0000000001" }),
    );
    expect(second.action).toBe("deferred");
    expect(row.stagnationCount, "the second deferral consumes one unit").toBe(1);
    expect(row.status).toBe("QUEUED");

    // A third deferral, still without movement: the budget ACCUMULATES
    // instead of being pinned at 0 (the unbounded re-dispatch the #1866
    // review flagged — the attempt's own baseline reads "advanced" on every
    // deferral, so it can never count).
    rehandout(row, "hnd_bbbb0000000002");
    const third = await resolvePrFixFromAgentReport(
      rebaseSuccessReport(client, { handoutToken: "hnd_bbbb0000000002" }),
    );
    expect(third.action).toBe("deferred");
    expect(row.stagnationCount, "the budget accumulates across deferrals").toBe(2);
  });

  it("resets the budget when the head advanced since the last deferral", async () => {
    const client = makeClient();
    const row = seedFixLaneRow(client, { headSha: HEAD_AFTER, stagnationCount: 2 });

    // The worker published again: the live head moved past the head the last
    // deferral observed, so the deferral proves progress and resets the
    // budget exactly like every sibling consumer does.
    githubPrsMocks.fetchPullRequestMergeState.mockResolvedValue({
      mergeable: null,
      mergeableState: null,
      headSha: HEAD_NEXT,
    });
    row.headSha = HEAD_NEXT;
    row.deferredHeadSha = HEAD_AFTER;

    const report = await resolvePrFixFromAgentReport(rebaseSuccessReport(client));
    expect(report.action).toBe("deferred");
    expect(row.stagnationCount, "proven progress resets the budget").toBe(0);
    expect(row.deferredHeadSha, "the baseline moves with the deferral").toBe(HEAD_NEXT);
    expect(row.status, "a progressing row stays dispatchable").toBe("QUEUED");
    expect(row.outcome).toBeNull();
  });

  it("parks the row instead of re-dispatching it once the budget is exhausted", async () => {
    const client = makeClient();
    const row = seedFixLaneRow(client, {
      stagnationCount: maxPrFixStagnation() - 1,
      headSha: HEAD_AFTER,
      deferredHeadSha: HEAD_AFTER,
    });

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
    const row = seedFixLaneRow(client, {
      headSha: HEAD_AFTER,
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
    const row = seedFixLaneRow(client, { headSha: HEAD_AFTER });

    const first = await resolvePrFixFromAgentReport(rebaseSuccessReport(client));
    expect(first.action).toBe("deferred");
    expect(row.stagnationCount).toBe(0);
    expect(row.deferredHeadSha).toBe(HEAD_AFTER);

    const replay = await resolvePrFixFromAgentReport(rebaseSuccessReport(client));
    expect(replay.action).toBe("deferred");
    expect(row.stagnationCount, "the replay spends no budget").toBe(0);
    expect(row.deferredHeadSha, "the replay records no new observation").toBe(HEAD_AFTER);
  });
});

// #1866 review: the mechanical rebase lane gets ONE attempt per DIRTY
// episode (#1327), so a deferred REBASE attempt must not be re-dispatched as
// another mechanical rebase of the same episode. The deferral parks the row
// fail-closed (PR evidence never reopens a fail-closed park) and the
// conflict-clearing sweep releases it once the merge state verifies — the
// prerequisite's success is the release, so the standing review work is
// restored automatically (no operator requeue, which is the point of #1864).
describe("#1866 review: a deferred REBASE attempt ends the mechanical lane's episode", () => {
  it("parks the deferred rebase fail-closed instead of re-running the rebase on the same episode", async () => {
    const client = makeClient();
    const row = seedIncidentRow(client);

    const report = await resolvePrFixFromAgentReport(rebaseSuccessReport(client));
    expect(report.action).toBe("parked");
    expect(report.reason).toContain("one attempt per DIRTY episode");
    expect(row.status).toBe("PARKED");
    expect(row.outcome, "fail-closed: PR evidence never reopens it").toBe("infra_failure");
    expect(row.deferredHeadSha, "the deferral records the head it observed").toBe(HEAD_AFTER);
    expect(row.dispatchedGeneration).toBeNull();
    expect(row.agentHandouts).toEqual([]);

    // The row is NOT dispatchable again — a parked row is never handed out,
    // so the mechanical rebase cannot re-run on this episode.
    expect(await hasInFlightRebaseHandout(client)).toBe(false);
  });

  it("the conflict-clearing sweep restores the deferred park onto the review lane", async () => {
    const client = makeClient();
    const row = seedIncidentRow(client);

    const report = await resolvePrFixFromAgentReport(rebaseSuccessReport(client));
    expect(report.action).toBe("parked");
    expect(row.status).toBe("PARKED");

    const cleared = await clearResolvedConflictItems(client, {
      repoFullName: REPO,
      prNumber: PR,
      mergeable: "MERGEABLE",
      headSha: HEAD_AFTER,
    });
    expect(cleared, "the conflict clearing releases the deferred park").toBe(true);
    expect(row.status, "the row returns to the queue").toBe("QUEUED");
    expect(row.type, "the remaining fix work is eligible again").toBe("REVIEW_FEEDBACK");
    expect(row.generation, "a fresh attempt").toBe(GENERATION + 1);
    expect(row.outcome, "the park is released").toBeNull();
    expect(row.deferredHeadSha, "the fresh attempt has no deferred baseline").toBeNull();
    expect(row.conflictState ?? null).toBeNull();
    expect(row.feedback).toEqual(["guard the inventory when the source field is missing"]);
  });

  it("the conflict-clearing sweep settles the deferred park when no review work stands", async () => {
    const client = makeClient();
    // A pure rebase row: the ledger holds no review finding, so the conflict
    // clearing completes the episode instead of restoring review work.
    const row = seedIncidentRow(client);
    client.ledger.length = 0;

    const report = await resolvePrFixFromAgentReport(rebaseSuccessReport(client));
    expect(report.action).toBe("parked");

    const cleared = await clearResolvedConflictItems(client, {
      repoFullName: REPO,
      prNumber: PR,
      mergeable: "MERGEABLE",
      headSha: HEAD_AFTER,
    });
    expect(cleared).toBe(true);
    expect(row.status, "the rebase episode settled").toBe("FIXED");
    expect(row.conflictState ?? null).toBeNull();
  });

  it("records the sweep marker even when the deferral observed no head, and the sweep releases the park", async () => {
    const client = makeClient();
    // No observable head anywhere: the merge-state read at the deferral
    // carries none (the default mock) and the row itself never carried one.
    const row = seedIncidentRow(client, { headSha: null });

    const report = await resolvePrFixFromAgentReport(rebaseSuccessReport(client));
    expect(report.action).toBe("parked");
    expect(row.status).toBe("PARKED");
    expect(row.outcome).toBe("infra_failure");
    // #1866 review: the park marker is what `isDeferredPrFixPark` reads, so
    // an unobserved head must still record one — a NULL marker would leave
    // the fail-closed park unreleasable but for an operator requeue.
    expect(row.deferredHeadSha, "the park marker survives an unobserved head").not.toBeNull();

    const cleared = await clearResolvedConflictItems(client, {
      repoFullName: REPO,
      prNumber: PR,
      mergeable: "MERGEABLE",
      headSha: HEAD_AFTER,
    });
    expect(cleared, "the conflict clearing releases the deferred park").toBe(true);
    expect(row.status, "the row returns to the queue").toBe("QUEUED");
    expect(row.type, "the remaining fix work is eligible again").toBe("REVIEW_FEEDBACK");
    expect(row.deferredHeadSha, "the fresh attempt has no deferred baseline").toBeNull();
    expect(row.conflictState ?? null).toBeNull();
  });
});

// #1866 review: the deferred REBASE park fires on ANY REBASE-lane deferral
// (report-resolution keys it on `attemptType`), but a pure rebase row — the
// shape `ingestMergeConflict` and the merge_state event path create — never
// carries the #1689 conflict marker, and a review re-observation can retype
// the row mid-attempt. Gating the sweep's release on the prerequisite marker
// (type REBASE + conflictState CONFLICTING) stranded exactly those parks
// behind an operator requeue. The release keys on the park's identity
// (`isDeferredPrFixPark`), so every deferred park releases like any other.
describe("#1866 review: the deferred park releases without the prerequisite marker", () => {
  // The pure rebase row: the standalone dirty PR the reviewer flagged. The
  // merge-conflict ingestion path never stamps the conflict marker, so the
  // row is REBASE-typed with no marker at all.
  function seedPureRebaseRow(client: ReturnType<typeof makeClient>, overrides: Record<string, unknown> = {}) {
    return seedIncidentRow(client, {
      conflictState: null,
      conflictHeadSha: null,
      conflictFlaggedAt: null,
      ...overrides,
    });
  }

  it("the conflict-clearing sweep settles a marker-less pure rebase park when no review work stands", async () => {
    const client = makeClient();
    const row = seedPureRebaseRow(client);
    client.ledger.length = 0;

    const report = await resolvePrFixFromAgentReport(rebaseSuccessReport(client));
    expect(report.action).toBe("parked");
    expect(row.status).toBe("PARKED");
    expect(row.outcome, "fail-closed").toBe("infra_failure");
    expect(row.conflictState ?? null, "the pure row never carried a marker").toBeNull();

    const cleared = await clearResolvedConflictItems(client, {
      repoFullName: REPO,
      prNumber: PR,
      mergeable: "MERGEABLE",
      headSha: HEAD_AFTER,
    });
    expect(cleared, "the park releases without the marker").toBe(true);
    expect(row.status, "the rebase episode settled").toBe("FIXED");
    expect(row.outcome, "the disposition dies with the park").toBeNull();
    expect(row.conflictState ?? null).toBeNull();
  });

  it("the conflict-clearing sweep restores a marker-less park whose row was retyped mid-attempt", async () => {
    const client = makeClient();
    // The retype shape: dispatched as REBASE (attemptType), then a review
    // re-observation overwrote the mutable type. No marker, review work stands.
    const row = seedPureRebaseRow(client, { type: "REVIEW_FEEDBACK" });

    const report = await resolvePrFixFromAgentReport(rebaseSuccessReport(client));
    expect(report.action, "the park keys on the dispatched lane, not the mutable type").toBe("parked");
    expect(row.status).toBe("PARKED");
    expect(row.outcome).toBe("infra_failure");

    const cleared = await clearResolvedConflictItems(client, {
      repoFullName: REPO,
      prNumber: PR,
      mergeable: "MERGEABLE",
      headSha: HEAD_AFTER,
    });
    expect(cleared, "the park releases without the marker").toBe(true);
    expect(row.status, "the standing review work returns to the queue").toBe("QUEUED");
    expect(row.type, "the review lane keeps its type").toBe("REVIEW_FEEDBACK");
    expect(row.generation, "a fresh attempt").toBe(GENERATION + 1);
    expect(row.outcome, "the park is released").toBeNull();
    expect(row.deferredHeadSha, "the fresh attempt has no deferred baseline").toBeNull();
    expect(row.feedback).toEqual(["guard the inventory when the source field is missing"]);
  });

  it("an unverified merge state never releases a marker-less park — the fail-closed hold stands", async () => {
    const client = makeClient();
    const row = seedPureRebaseRow(client);
    client.ledger.length = 0;

    const report = await resolvePrFixFromAgentReport(rebaseSuccessReport(client));
    expect(report.action).toBe("parked");

    // CONFLICTING and UNKNOWN both prove nothing: only a verified MERGEABLE
    // observation is the prerequisite's success.
    for (const mergeable of ["CONFLICTING", "UNKNOWN"]) {
      const cleared = await clearResolvedConflictItems(client, {
        repoFullName: REPO,
        prNumber: PR,
        mergeable,
        headSha: HEAD_AFTER,
      });
      expect(cleared, `${mergeable} clears nothing`).toBe(false);
    }
    expect(row.status, "the fail-closed park stands").toBe("PARKED");
    expect(row.outcome).toBe("infra_failure");
  });
});

// #1866 review: the deferred-park identity (`isDeferredPrFixPark`) keys on
// PARKED + infra_failure + a recorded deferred head. A generic fail-closed park
// — an operator mark, or a blocked report whose blockReason is infra_failure —
// settles a row through `markPrFixItem`, NOT the deferred settlement, so it must
// not carry the deferred marker. Left behind, it would make the
// conflict-clearing sweep read this operational hold as a deferred park and
// auto-reopen it on a MERGEABLE observation — reopening a hold #1253 says PR
// evidence never reopens. The fix sheds the marker at the generic park.
describe("#1866 review: a generic fail-closed park is not a deferred park", () => {
  it("a generic infra_failure park on a deferred row sheds the marker and is never auto-reopened", async () => {
    const client = makeClient();
    // A fix-lane row (review feedback, no conflict marker) with standing review
    // work: the shape whose deferral records a deferred baseline while the row
    // stays dispatchable.
    const row = seedIncidentRow(client, {
      type: "REVIEW_FEEDBACK",
      attemptType: "REVIEW_FEEDBACK",
      conflictState: null,
      conflictHeadSha: null,
      conflictFlaggedAt: null,
      headSha: HEAD_AFTER,
      stagnationCount: 0,
    });

    // The worker's success report defers on the merge-state gate: the row stays
    // QUEUED and records the head it observed as the deferred baseline.
    const deferred = await resolvePrFixFromAgentReport(rebaseSuccessReport(client));
    expect(deferred.action).toBe("deferred");
    expect(row.status).toBe("QUEUED");
    expect(row.deferredHeadSha, "the deferral records its baseline").toBe(HEAD_AFTER);

    // A LATER generic fail-closed park — an operator mark, or a blocked report
    // carrying blockReason infra_failure — settles the row as PARKED/infra_failure.
    const marked = await markPrFixItem(client, {
      repo: REPO,
      pr: PR,
      status: "PARKED",
      outcome: "infra_failure",
    });
    expect(marked.mutated).toBe(true);
    expect(row.status).toBe("PARKED");
    expect(row.outcome).toBe("infra_failure");
    // The fix: the generic park sheds the deferred-park marker, so the row is
    // no longer shaped like a deferred park.
    expect(row.deferredHeadSha, "the generic park is not a deferred park").toBeNull();

    // A verified MERGEABLE observation must NOT auto-reopen this fail-closed
    // park: it carries no deferred marker, so the sweep leaves the hold.
    const cleared = await clearResolvedConflictItems(client, {
      repoFullName: REPO,
      prNumber: PR,
      mergeable: "MERGEABLE",
      headSha: HEAD_AFTER,
    });
    expect(cleared, "a generic fail-closed park is never auto-reopened").toBe(false);
    expect(row.status, "the operator hold stands").toBe("PARKED");
    expect(row.outcome, "the fail-closed disposition stands").toBe("infra_failure");
  });
});

// #1866 review (concurrency): the deferred budget accounting reads the row,
// then writes — and a next-task poll can stamp the row and append a fresh live
// hand-out at the SAME generation in that read→write gap. The accounting's
// writes are CAS pins against the full read set (undispatched stamp, the
// hand-out/ack/receipt/evidence arrays, and the budget baseline), so the lost
// race is a no-op: the deferral can never park a successor's live attempt or
// erase its hand-out records (#1842 exact-issuance fence). These regressions
// interleave a same-generation issuance and a concurrent budget change between
// the accounting's read and its write, and assert the successor survives.
describe("#1866 review: the deferred accounting never writes over a same-generation successor", () => {
  // The ordinary fix lane: the budget path, not the rebase lane's episode rule.
  function seedFixLaneRow(client: ReturnType<typeof makeClient>, overrides: Record<string, unknown> = {}) {
    return seedIncidentRow(client, {
      type: "REVIEW_FEEDBACK",
      attemptType: "REVIEW_FEEDBACK",
      conflictState: null,
      conflictHeadSha: null,
      conflictFlaggedAt: null,
      ...overrides,
    });
  }

  /**
   * Arms a one-shot concurrent write that lands in the deferred accounting's
   * read→write gap. The accounting's read (`findUnique`) and its CAS write
   * (`updateMany`) are separate statements; the hook fires on the FIRST
   * `updateMany` whose where carries `status: QUEUED` at GENERATION — the
   * accounting's own write (the hand-out release's where carries no `status`)
   * — applies `concurrent` to the row first, then lets the pin evaluate
   * against the mutated row. `concurrent` must REASSIGN arrays (never push) so
   * the snapshot the accounting read stays distinct from the mutated row, the
   * way a real snapshot read would.
   */
  function armInterleavedWrite(client: ReturnType<typeof makeClient>, concurrent: () => void): void {
    const delegate = client.prFixQueueItem as any;
    const original = delegate.updateMany.bind(delegate);
    let armed = true;
    delegate.updateMany = async (args: any) => {
      if (armed && args?.where?.status === "QUEUED" && args?.where?.generation === GENERATION) {
        armed = false;
        concurrent();
      }
      return original(args);
    };
  }

  // The net effect of a next-task re-dispatch landing after the release: the
  // stamp is re-applied and a fresh successor hand-out/receipt appended at the
  // same generation.
  function issueSuccessor(row: any, token: string, agent = "successor") {
    row.dispatchedGeneration = GENERATION;
    row.dispatchedAt = new Date();
    row.agentHandouts = [...row.agentHandouts, agentHandoutToken(agent, GENERATION)];
    row.handoutReceipts = [...row.handoutReceipts, handoutReceipt(token, agent, GENERATION)];
    row.postDispatchEvidenceKeys = [];
  }

  it("a same-generation re-issuance in the gap leaves the deferred REBASE park from erasing the successor's hand-out", async () => {
    const client = makeClient();
    const row = seedIncidentRow(client);
    const successorToken = "hnd_c0ffee00000001";

    armInterleavedWrite(client, () => issueSuccessor(row, successorToken));
    const report = await resolvePrFixFromAgentReport(rebaseSuccessReport(client));

    expect(report.action, "the lost pin defers instead of parking over the successor").toBe("deferred");
    expect(row.status, "the successor's live attempt is not parked").toBe("QUEUED");
    expect(row.outcome, "no fail-closed park landed on the successor").toBeNull();
    expect(row.dispatchedGeneration, "the successor's stamp survives").toBe(GENERATION);
    expect(row.agentHandouts, "the successor's hand-out is not erased").toContain(
      agentHandoutToken("successor", GENERATION),
    );
    expect(row.handoutReceipts, "the successor's receipt is not erased").toContain(
      handoutReceipt(successorToken, "successor", GENERATION),
    );
  });

  it("a same-generation re-issuance in the gap does not let the no-progress park park a newly issued live attempt", async () => {
    const client = makeClient();
    const row = seedFixLaneRow(client, {
      stagnationCount: maxPrFixStagnation() - 1,
      headSha: HEAD_AFTER,
      deferredHeadSha: HEAD_AFTER,
    });
    const successorToken = "hnd_c0ffee00000002";

    armInterleavedWrite(client, () => issueSuccessor(row, successorToken));
    const report = await resolvePrFixFromAgentReport(rebaseSuccessReport(client));

    expect(report.action, "the lost pin defers instead of parking the successor").toBe("deferred");
    expect(row.status, "the newly issued live attempt is not parked").toBe("QUEUED");
    expect(row.outcome, "no no-progress park landed on the successor").toBeNull();
    expect(row.agentHandouts, "the successor's hand-out survives").toContain(
      agentHandoutToken("successor", GENERATION),
    );
    expect(row.handoutReceipts, "the successor's receipt survives").toContain(
      handoutReceipt(successorToken, "successor", GENERATION),
    );
  });

  it("a concurrent budget change in the gap is preserved, not clobbered by the deferred write", async () => {
    const client = makeClient();
    const row = seedFixLaneRow(client, {
      headSha: HEAD_AFTER,
      stagnationCount: 0,
      deferredHeadSha: null,
    });

    // A concurrent deferral (or enqueue) moves the budget baseline between the
    // accounting's read and its write.
    armInterleavedWrite(client, () => {
      row.stagnationCount = 2;
      row.deferredHeadSha = HEAD_NEXT;
    });

    const report = await resolvePrFixFromAgentReport(rebaseSuccessReport(client));

    expect(report.action).toBe("deferred");
    expect(row.stagnationCount, "the concurrent budget change is preserved").toBe(2);
    expect(row.deferredHeadSha, "the concurrent baseline is preserved").toBe(HEAD_NEXT);
    expect(row.status, "the row stays dispatchable").toBe("QUEUED");
  });
});
