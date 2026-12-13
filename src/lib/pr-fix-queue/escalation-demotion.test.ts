import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetLaneConfig, setLaneConfig } from "../lane-config";
import { demoteEscalatedIssueForOpenPr, escalationDemotionAuditNote, type EscalationDemotionInput } from "./escalation-demotion";
import { enqueuePrFixItem } from "./enqueue";
import { evaluatePrFixHandoutOwnership, prFixWorkerAgentIdentitySet } from "./handout-ownership";

// A small working-copy fake client with rollback semantics: reads and CAS
// writes run against a per-transaction working copy; a committed transaction
// copies it back to the store, a throwing transaction (our lost-CAS path)
// discards it. This lets each test assert that a rolled-back demotion changes
// NOTHING — the property #1713 depends on.

interface DemoIssue {
  id: string;
  number: number;
  fullName: string;
  currentLane: string | null;
  labels: string[];
}
interface DemoItem {
  id: string;
  repo: string;
  pr: number;
  issue: number | null;
  lane: string;
  status: string;
  type: string;
  generation: number;
  dispatchedGeneration: number | null;
  agentHandouts: string[];
  claimant: string | null;
  claimantSource: string | null;
  /** #1797 deferral marker; absent until a deferral stamps it. */
  demotionDeferredReason?: string | null;
  demotionDeferredAt?: Date | null;
  /** #1797: the issue the deferral was holding. */
  demotionDeferredIssue?: number | null;
}
interface DemoStore {
  issue: DemoIssue | null;
  items: DemoItem[];
  leaseAgent: string | null;
  issueLanes: Record<string, unknown>[];
  history: Record<string, unknown>[];
}

interface DemoOptions {
  issueLane?: string | null;
  issueLabels?: string[];
  leaseAgent?: string | null;
  /** The linked issue's number (the fixture's default is 5). */
  issueNumber?: number;
  existingRow?: Partial<DemoItem> | null;
  /** Force the issue-lane CAS to lose (simulates a concurrent operator write). */
  forceIssueCasMiss?: boolean;
  /** Force the row CAS to lose (simulates a concurrent handout/claimant change). */
  forceRowCasMiss?: boolean;
  /** Make the #1713 demotion-audit history write throw (other history writes succeed). */
  failHistoryCreate?: boolean;
  /** Omit `issue.lockForUpdate` from the transaction surface (legacy client). */
  omitIssueLock?: boolean;
  /** Additional linked rows (siblings) seeded alongside the observed `existingRow`. */
  extraRows?: Partial<DemoItem>[];
}

function scalarEq(whereVal: unknown, actual: unknown): boolean {
  if (whereVal && typeof whereVal === "object" && "equals" in (whereVal as Record<string, unknown>)) {
    return (whereVal as { equals: unknown }).equals === actual;
  }
  return whereVal === actual;
}

// Minimal predicate evaluator for exactly the CAS `where` shapes the demotion
// module emits (scalar equality, `{equals:[]}`, `{not:x}`, and `OR`).
function matchesItemWhere(item: Record<string, unknown>, where: Record<string, unknown>): boolean {
  for (const [key, cond] of Object.entries(where)) {
    if (key === "OR") {
      const branches = cond as Record<string, unknown>[];
      const ok = branches.some((b) => matchesItemWhere(item, b));
      if (!ok) return false;
      continue;
    }
    if (cond && typeof cond === "object" && "not" in (cond as Record<string, unknown>)) {
      const notVal = (cond as { not: unknown }).not;
      if (item[key] === notVal) return false;
      continue;
    }
    if (key === "agentHandouts" && cond && typeof cond === "object" && "equals" in (cond as Record<string, unknown>)) {
      const arr = (item[key] as string[]) ?? [];
      if (arr.length !== 0) return false;
      continue;
    }
    if (!scalarEq(cond, item[key])) return false;
  }
  return true;
}

function makeDemoClient(opts: DemoOptions = {}) {
  const repo = "org/repo";
  // Observes lock/write order: the demotion must lock the Issue row before it
  // CASes the queue row (#1503 fence order).
  const calls: string[] = [];
  const store: DemoStore = {
    issue: {
      id: "iss-1",
      number: opts.issueNumber ?? 5,
      fullName: repo,
      currentLane: opts.issueLane === undefined ? "frontier" : opts.issueLane,
      labels: opts.issueLabels ?? [],
    },
    items: [
      ...(opts.existingRow
        ? [
            {
              id: "row-1",
              repo,
              pr: 42,
              issue: 5,
              lane: "ESCALATED",
              status: "QUEUED",
              type: "REVIEW_FEEDBACK",
              generation: 1,
              dispatchedGeneration: null,
              agentHandouts: [],
              claimant: "esc-agent",
              claimantSource: "agent-label",
              ...opts.existingRow,
            },
          ]
        : []),
      ...(opts.extraRows ?? []).map((row, i) => ({
        id: `row-sibling-${i + 1}`,
        repo,
        pr: 43 + i,
        issue: 5,
        lane: "ESCALATED",
        status: "QUEUED",
        type: "REVIEW_FEEDBACK",
        generation: 1,
        dispatchedGeneration: null,
        agentHandouts: [],
        claimant: "esc-agent",
        claimantSource: "agent-label",
        ...row,
      })),
    ],
    leaseAgent: opts.leaseAgent ?? null,
    issueLanes: [],
    history: [],
  };

  function findItem(target: DemoStore, where: Record<string, unknown>): DemoItem | null {
    const key = (where?.repo_pr ?? where) as { repo?: string; pr?: number };
    const id = where?.id as string | undefined;
    const found = target.items.find(
      (it) =>
        (id === undefined || it.id === id) &&
        (key.repo === undefined || it.repo === String(key.repo).toLowerCase()) &&
        (key.pr === undefined || it.pr === key.pr),
    );
    return found ?? null;
  }

  function issueMatches(target: DemoStore, where: Record<string, unknown>): boolean {
    if (!target.issue) return false;
    if (where.id !== undefined && target.issue.id !== where.id) return false;
    if (where.currentLane !== undefined && target.issue.currentLane !== where.currentLane) return false;
    return true;
  }

  function makeDelegates(target: DemoStore, tx: boolean) {
    return {
      issue: {
        findFirst: async ({ where }: any) => {
          if (!target.issue) return null;
          if (where?.number != null && target.issue.number !== where.number) return null;
          // Repo match is case-insensitive in production; the fixture uses one repo.
          return { id: target.issue.id, currentLane: target.issue.currentLane, labels: target.issue.labels };
        },
        ...(opts.omitIssueLock
          ? {}
          : {
              lockForUpdate: async (_repo: string, issueNumber: number) => {
                calls.push("lock-issue");
                if (!target.issue || target.issue.number !== issueNumber) return null;
                return { id: target.issue.id, currentLane: target.issue.currentLane };
              },
            }),
        updateMany: async (args: any) => {
          if (!issueMatches(target, args.where)) return { count: 0 };
          if (opts.forceIssueCasMiss) return { count: 0 };
          target.issue!.currentLane = args.data.currentLane;
          return { count: 1 };
        },
      },
      issueLane: {
        create: async ({ data }: any) => {
          target.issueLanes.push(data);
          return data;
        },
      },
      lease: {
        findFirst: async () => (target.leaseAgent ? { agentName: target.leaseAgent } : null),
      },
      prFixQueueItem: {
        findUnique: async ({ where }: any) => findItem(target, where),
        findMany: async ({ where }: any) => {
          const r = where?.repo as string | undefined;
          const iss = where?.issue as number | undefined;
          return target.items.filter(
            (it) =>
              (r === undefined || String(it.repo).toLowerCase() === String(r).toLowerCase()) &&
              (iss === undefined || it.issue === iss),
          );
        },
        updateMany: async (args: any) => {
          calls.push("queue-cas");
          const item = findItem(target, args.where);
          if (!item) return { count: 0 };
          if (opts.forceRowCasMiss) return { count: 0 };
          // Evaluate the full pin set (lane/status/generation/handouts/claimant
          // pair) against the item so a mismatched pin is a genuine miss.
          const w: Record<string, unknown> = { ...args.where };
          delete w.repo_pr;
          if (!matchesItemWhere(item as unknown as Record<string, unknown>, w)) return { count: 0 };
          Object.assign(item, args.data);
          return { count: 1 };
        },
        create: async ({ data }: any) => {
          const created = { id: `item-${target.items.length + 1}`, ...data };
          target.items.push(created);
          return created;
        },
        update: async ({ where, data }: any) => {
          const item = target.items.find((it) => it.id === where?.id);
          if (item) Object.assign(item, data);
          return item;
        },
      },
      prFixHistory: {
        create: async ({ data }: any) => {
          if (opts.failHistoryCreate && String(data?.note ?? "").includes("#1713 demotion")) {
            throw new Error("audit write failed");
          }
          target.history.push(data);
          return data;
        },
      },
      prFixEvidence: {
        findFirst: async () => null,
        findMany: async () => [],
        upsert: async ({ create }: any) => create,
      },
      // (unused by the demotion; present so the client shape stays complete)
      _tx: tx,
    };
  }

  const top = makeDelegates(store, false);

  return {
    store,
    calls,
    ...top,
    $transaction: async (fn: any) => {
      const working: DemoStore = structuredClone(store);
      const tx = makeDelegates(working, true);
      try {
        const result = await fn(tx);
        // Commit: copy the working state back onto the live store.
        store.issue = working.issue;
        store.items = working.items;
        store.leaseAgent = working.leaseAgent;
        store.issueLanes = working.issueLanes;
        store.history = working.history;
        return result;
      } catch {
        // Rollback: discard the working copy; the live store is untouched.
        throw new Error("transaction rolled back");
      }
    },
  } as any;
}

function settledInput(over: Partial<EscalationDemotionInput> = {}): EscalationDemotionInput {
  return {
    repoFullName: "Org/Repo",
    prNumber: 42,
    linkedIssue: 5,
    prState: "open",
    prMergedAt: null,
    prIsDraft: false,
    headSha: "abc123",
    ...over,
  };
}

const LANE_CONFIG = {
  lanes: [
    { id: "default", title: "Default", claimable: true, role: "default" as const },
    { id: "frontier", title: "Frontier", claimable: true, role: "escalation" as const },
    { id: "backlog", title: "Backlog", claimable: false },
  ],
};

const savedWorkerEnv = process.env.DISPATCH_PR_FIX_AGENTS;
const savedRebaseEnv = process.env.DISPATCH_REBASE_AGENTS;

beforeEach(() => {
  setLaneConfig(LANE_CONFIG);
  delete process.env.DISPATCH_PR_FIX_AGENTS;
  delete process.env.DISPATCH_REBASE_AGENTS;
});

afterEach(() => {
  resetLaneConfig();
  if (savedWorkerEnv === undefined) delete process.env.DISPATCH_PR_FIX_AGENTS;
  else process.env.DISPATCH_PR_FIX_AGENTS = savedWorkerEnv;
  if (savedRebaseEnv === undefined) delete process.env.DISPATCH_REBASE_AGENTS;
  else process.env.DISPATCH_REBASE_AGENTS = savedRebaseEnv;
});

describe("demoteEscalatedIssueForOpenPr", () => {
  it("demotes the issue lane and records a lane-history audit row on first settled follow-up", async () => {
    const client = makeDemoClient({ issueLane: "frontier", issueLabels: ["owner/default-owner"] });
    const result = await demoteEscalatedIssueForOpenPr(client, settledInput());

    // No queue row existed yet, so the demotion could only audit the issue:
    // `rowPresent: false` is the caller's signal to audit the item it enqueues.
    expect(result).toEqual({ demoted: true, rowPresent: false, reason: "demoted" });
    expect(client.store.issue?.currentLane).toBe("default");
    expect(client.store.issueLanes).toHaveLength(1);
    expect(client.store.issueLanes[0]).toMatchObject({ issueId: "iss-1", lane: "default", confidence: "high" });
    expect(String(client.store.issueLanes[0].reason)).toContain("#1713 demotion");
    expect(client.store.history).toHaveLength(0);
  });

  it("flips an escalation row to the default lane and re-resolves the claimant (#1695 transfer)", async () => {
    const client = makeDemoClient({
      issueLane: "frontier",
      // The escalation run released the issue: no agent/esc-agent label remains;
      // the default owner now owns it. No live lease.
      issueLabels: ["owner/default-owner"],
      existingRow: { claimant: "esc-agent", claimantSource: "agent-label" },
    });
    const result = await demoteEscalatedIssueForOpenPr(client, settledInput());

    expect(result).toMatchObject({ demoted: true, rowPresent: true });
    const row = client.store.items[0];
    expect(row.lane).toBe("NORMAL");
    expect(row.claimant).toBe("default-owner");
    expect(row.claimantSource).toBe("owner-label");
    // Audit note on the queue item.
    expect(client.store.history).toHaveLength(1);
    expect(String(client.store.history[0].note)).toContain("#1713 demotion");
    expect(String(client.store.history[0].note)).toContain("esc-agent");
    expect(String(client.store.history[0].note)).toContain("default-owner");
    expect(client.store.history[0]).toMatchObject({ itemId: "row-1", lane: "NORMAL", status: "QUEUED" });
  });

  it("demotes even when the escalation row is not QUEUED — status is not a CAS pin (#1713 review)", async () => {
    // Every non-QUEUED PrFixStatus is non-active (live attempts are pinned by
    // generation/handouts/dispatch-stamp), so a PARKED row must not roll the
    // whole demotion back and strand the issue escalation-classified.
    const client = makeDemoClient({
      issueLane: "frontier",
      issueLabels: ["owner/default-owner"],
      existingRow: { status: "PARKED", claimant: "esc-agent", claimantSource: "agent-label" },
    });
    const result = await demoteEscalatedIssueForOpenPr(client, settledInput());

    expect(result).toMatchObject({ demoted: true, rowPresent: true });
    expect(client.store.issue?.currentLane).toBe("default");
    const row = client.store.items[0];
    expect(row.lane).toBe("NORMAL");
    expect(row.status).toBe("PARKED");
    expect(client.store.history).toHaveLength(1);
    expect(client.store.history[0]).toMatchObject({ status: "PARKED", lane: "NORMAL" });
  });

  it("audits a row already on the default lane without transferring it (#1713 review)", async () => {
    // The issue was escalation-classified AFTER this row landed on the default
    // lane. The demotion still re-classifies the issue, and the existing row
    // must carry the queue-item audit trail even though no row write happens.
    const client = makeDemoClient({
      issueLane: "frontier",
      existingRow: { lane: "NORMAL", claimant: "default-owner", claimantSource: "owner-label" },
    });
    const result = await demoteEscalatedIssueForOpenPr(client, settledInput());

    expect(result).toMatchObject({ demoted: true, rowPresent: true });
    expect(client.store.issue?.currentLane).toBe("default");
    const row = client.store.items[0];
    expect(row.lane).toBe("NORMAL");
    // No re-resolution runs on a row this demotion does not transfer.
    expect(row.claimant).toBe("default-owner");
    expect(client.calls).not.toContain("queue-cas");
    expect(client.store.history).toHaveLength(1);
    expect(String(client.store.history[0].note)).toContain("#1713 demotion");
    expect(String(client.store.history[0].note)).toContain("already on the default lane");
    expect(client.store.history[0]).toMatchObject({ itemId: "row-1", lane: "NORMAL", status: "QUEUED" });
  });

  it("audits a REBASE row without moving it off its lane (#1713 review)", async () => {
    // Mechanical rebase work keeps its own admission path; the demotion never
    // flips its lane or transfers its claimant — but the row must still record
    // the routing change.
    const client = makeDemoClient({
      issueLane: "frontier",
      issueLabels: ["agent/esc-agent"],
      existingRow: { lane: "ESCALATED", type: "REBASE", claimant: "reb-agent", claimantSource: "agent-label" },
    });
    const result = await demoteEscalatedIssueForOpenPr(client, settledInput());

    expect(result).toMatchObject({ demoted: true, rowPresent: true });
    expect(client.store.issue?.currentLane).toBe("default");
    const row = client.store.items[0];
    expect(row.lane).toBe("ESCALATED");
    expect(row.claimant).toBe("reb-agent");
    expect(client.calls).not.toContain("queue-cas");
    expect(client.store.history).toHaveLength(1);
    expect(String(client.store.history[0].note)).toContain("#1713 demotion");
    expect(String(client.store.history[0].note)).toContain("REBASE");
    expect(client.store.history[0]).toMatchObject({ itemId: "row-1", lane: "ESCALATED", status: "QUEUED" });
  });

  it("audits a human-lane row that is never transferred with its true stored lane (#1713 review)", async () => {
    // A NEEDS_HUMAN hold keeps its human lane; the audit note must state the
    // stored lane honestly instead of claiming a default-lane transfer.
    const client = makeDemoClient({
      issueLane: "frontier",
      existingRow: { lane: "NEEDS_HUMAN", claimant: "default-owner", claimantSource: "owner-label" },
    });
    const result = await demoteEscalatedIssueForOpenPr(client, settledInput());

    expect(result).toMatchObject({ demoted: true, rowPresent: true });
    expect(client.store.issue?.currentLane).toBe("default");
    expect(client.store.items[0].lane).toBe("NEEDS_HUMAN");
    expect(client.store.history).toHaveLength(1);
    expect(String(client.store.history[0].note)).toContain("NEEDS_HUMAN");
    expect(client.store.history[0]).toMatchObject({ lane: "NEEDS_HUMAN" });
  });

  it("is inert when no explicit escalation lane is configured (single-lane deployment)", async () => {
    setLaneConfig({ lanes: [{ id: "default", title: "Default", claimable: true, role: "default" }] });
    const client = makeDemoClient({ issueLane: "default" });
    const result = await demoteEscalatedIssueForOpenPr(client, settledInput());

    expect(result).toEqual({ demoted: false, rowPresent: false, reason: "no-escalation-lane" });
    expect(client.store.issueLanes).toHaveLength(0);
  });

  it("does not demote a non-escalation issue", async () => {
    const client = makeDemoClient({ issueLane: "default" });
    const result = await demoteEscalatedIssueForOpenPr(client, settledInput());

    expect(result).toEqual({ demoted: false, rowPresent: false, reason: "issue-not-escalation" });
    expect(client.store.issueLanes).toHaveLength(0);
  });

  it("does not demote while the PR is still a draft (design not proven settled)", async () => {
    const client = makeDemoClient({ issueLane: "frontier", issueLabels: ["owner/default-owner"] });
    const result = await demoteEscalatedIssueForOpenPr(client, settledInput({ prIsDraft: true }));

    expect(result).toEqual({ demoted: false, rowPresent: false, reason: "pr-draft-or-unknown" });
    expect(client.store.issue?.currentLane).toBe("frontier");
  });

  it("does not demote on an unknown draft flag (fails closed)", async () => {
    const client = makeDemoClient({ issueLane: "frontier" });
    const result = await demoteEscalatedIssueForOpenPr(client, settledInput({ prIsDraft: undefined }));
    expect(result).toEqual({ demoted: false, rowPresent: false, reason: "pr-draft-or-unknown" });
  });

  it("does not demote a merged or closed PR", async () => {
    const merged = await demoteEscalatedIssueForOpenPr(makeDemoClient(), settledInput({ prMergedAt: "2026-01-01" }));
    expect(merged).toEqual({ demoted: false, rowPresent: false, reason: "pr-merged" });

    const closed = await demoteEscalatedIssueForOpenPr(makeDemoClient(), settledInput({ prState: "closed" }));
    expect(closed).toEqual({ demoted: false, rowPresent: false, reason: "pr-not-open" });
  });

  it("does not demote with no published head", async () => {
    const client = makeDemoClient();
    const result = await demoteEscalatedIssueForOpenPr(client, settledInput({ headSha: null }));
    expect(result).toEqual({ demoted: false, rowPresent: false, reason: "no-published-head" });
  });

  it("refuses to demote under a live lease (run in flight)", async () => {
    const client = makeDemoClient({ issueLane: "frontier", issueLabels: ["owner/default-owner"], leaseAgent: "esc-agent" });
    const result = await demoteEscalatedIssueForOpenPr(client, settledInput());

    expect(result).toEqual({ demoted: false, rowPresent: false, reason: "run-in-flight" });
    expect(client.store.issue?.currentLane).toBe("frontier");
    expect(client.store.issueLanes).toHaveLength(0);
  });

  it("refuses to demote a row with a live hand-out at the current generation", async () => {
    const client = makeDemoClient({
      issueLane: "frontier",
      existingRow: { agentHandouts: ["esc-agent@1"] },
    });
    const result = await demoteEscalatedIssueForOpenPr(client, settledInput());

    expect(result).toEqual({ demoted: false, rowPresent: false, reason: "live-handout-in-flight" });
    expect(client.store.items[0].lane).toBe("ESCALATED");
  });

  it("refuses to demote when the dispatch stamp is at the current generation", async () => {
    const client = makeDemoClient({
      issueLane: "frontier",
      existingRow: { dispatchedGeneration: 1 },
    });
    const result = await demoteEscalatedIssueForOpenPr(client, settledInput());
    expect(result).toEqual({ demoted: false, rowPresent: false, reason: "live-handout-in-flight" });
  });

  it("never transfers an operator-sourced claimant (#1695 permanence)", async () => {
    const client = makeDemoClient({
      issueLane: "frontier",
      issueLabels: ["owner/default-owner"],
      existingRow: { claimant: "operator-bot", claimantSource: "operator" },
    });
    const result = await demoteEscalatedIssueForOpenPr(client, settledInput());

    expect(result).toEqual({ demoted: false, rowPresent: false, reason: "operator-claimant" });
    expect(client.store.items[0].lane).toBe("ESCALATED");
    expect(client.store.items[0].claimant).toBe("operator-bot");
    expect(client.store.issue?.currentLane).toBe("frontier");
  });

  it("never transfers a human-sourced claimant (outside the worker space)", async () => {
    process.env.DISPATCH_PR_FIX_AGENTS = "default-bot";
    const client = makeDemoClient({
      issueLane: "frontier",
      // A board label names a non-worker identity: human-owned under #1615.
      issueLabels: ["agent/human-alice"],
      existingRow: { claimant: "human-alice", claimantSource: "agent-label" },
    });
    const result = await demoteEscalatedIssueForOpenPr(client, settledInput());

    expect(result).toEqual({ demoted: false, rowPresent: false, reason: "human-claimant" });
    expect(client.store.items[0].lane).toBe("ESCALATED");
    expect(client.store.issue?.currentLane).toBe("frontier");
  });

  it("transfers a lease-backed escalation claimant once the design run released the issue", async () => {
    // The row's recorded claimant is the design run's lease holder; the lease has
    // expired (none live) and the issue is now owned by the default owner.
    const client = makeDemoClient({
      issueLane: "frontier",
      issueLabels: ["owner/default-owner"],
      leaseAgent: null,
      existingRow: { claimant: "esc-runner", claimantSource: "lease" },
    });
    const result = await demoteEscalatedIssueForOpenPr(client, settledInput());

    expect(result.demoted).toBe(true);
    expect(client.store.items[0].lane).toBe("NORMAL");
    expect(client.store.items[0].claimant).toBe("default-owner");
    expect(client.store.items[0].claimantSource).toBe("owner-label");
  });

  it("keeps the recorded claimant when re-resolution comes back missing (#1569 stranding)", async () => {
    // The escalation run released the issue and no ownership record survives,
    // so re-resolution answers "missing". Nulling the row's recorded claimant
    // would strand the demoted follow-up: the hand-out gate refuses an
    // unresolved claimant in every mode and no automated writer re-clears or
    // re-resolves a recorded one (the contract backfills only NULL claimants).
    const client = makeDemoClient({
      issueLane: "frontier",
      issueLabels: [],
      existingRow: { claimant: "esc-agent", claimantSource: "agent-label" },
    });
    const result = await demoteEscalatedIssueForOpenPr(client, settledInput());

    expect(result).toMatchObject({ demoted: true, rowPresent: true });
    const row = client.store.items[0];
    expect(row.lane).toBe("NORMAL");
    expect(row.claimant).toBe("esc-agent");
    expect(row.claimantSource).toBe("agent-label");
    expect(client.store.history).toHaveLength(1);
    expect(String(client.store.history[0].note)).toContain("claimant re-resolution missing");
    expect(String(client.store.history[0].note)).toContain("kept recorded claimant");
  });

  it("keeps the recorded claimant when re-resolution is ambiguous", async () => {
    const client = makeDemoClient({
      issueLane: "frontier",
      issueLabels: ["agent/one", "agent/two"],
      existingRow: { claimant: "esc-agent", claimantSource: "agent-label" },
    });
    const result = await demoteEscalatedIssueForOpenPr(client, settledInput());

    expect(result).toMatchObject({ demoted: true, rowPresent: true });
    expect(client.store.items[0].lane).toBe("NORMAL");
    expect(client.store.items[0].claimant).toBe("esc-agent");
    expect(String(client.store.history[0].note)).toContain("claimant re-resolution ambiguous");
  });

  it("excludes the rebase-executor pool from demotion claimant resolution (#1615)", async () => {
    process.env.DISPATCH_REBASE_AGENTS = "courier-rebase";
    // The only surviving agent label names a rebase executor: not fix-work
    // ownership, so the non-REBASE row must not transfer to it. With the
    // exclusion the name falls through to "missing", which keeps the recorded
    // claimant instead.
    const client = makeDemoClient({
      issueLane: "frontier",
      issueLabels: ["agent/courier-rebase"],
      existingRow: { claimant: "esc-agent", claimantSource: "agent-label" },
    });
    const result = await demoteEscalatedIssueForOpenPr(client, settledInput());

    expect(result).toMatchObject({ demoted: true, rowPresent: true });
    expect(client.store.items[0].lane).toBe("NORMAL");
    expect(client.store.items[0].claimant).toBe("esc-agent");
    expect(String(client.store.history[0].note)).not.toContain("-> courier-rebase");
  });

  it("never transfers to a human-owned re-resolution outside the worker space (#1615 review)", async () => {
    // The recorded claimant is a lease-authenticated worker (never human-owned),
    // so the recorded-claimant skip does not fire. Re-resolution now names a
    // non-worker through an unauthenticated source: writing it would make the
    // row permanently human-owned, which the hand-out gate refuses in every
    // mode with no automated path back. The lane still demotes; the claimant
    // stays.
    process.env.DISPATCH_PR_FIX_AGENTS = "esc-runner,fix-bot";
    const client = makeDemoClient({
      issueLane: "frontier",
      issueLabels: ["owner/human-alice"],
      existingRow: { claimant: "esc-runner", claimantSource: "lease" },
    });
    const result = await demoteEscalatedIssueForOpenPr(client, settledInput());

    expect(result).toMatchObject({ demoted: true, rowPresent: true });
    const row = client.store.items[0];
    expect(row.lane).toBe("NORMAL");
    expect(row.claimant).toBe("esc-runner");
    expect(row.claimantSource).toBe("lease");
    expect(String(client.store.history[0].note)).toContain("human-owned");
    expect(String(client.store.history[0].note)).toContain("kept recorded claimant");
  });

  it("transfers to a re-resolved claimant inside the declared worker space", async () => {
    // Declaring the space must not disable the transfer itself: a resolution
    // naming a declared worker is written exactly as before.
    process.env.DISPATCH_PR_FIX_AGENTS = "esc-runner,default-bot";
    const client = makeDemoClient({
      issueLane: "frontier",
      issueLabels: ["agent/default-bot"],
      existingRow: { claimant: "esc-runner", claimantSource: "lease" },
    });
    const result = await demoteEscalatedIssueForOpenPr(client, settledInput());

    expect(result).toMatchObject({ demoted: true, rowPresent: true });
    expect(client.store.items[0].lane).toBe("NORMAL");
    expect(client.store.items[0].claimant).toBe("default-bot");
    expect(client.store.items[0].claimantSource).toBe("agent-label");
  });

  it("locks the Issue row before the queue row, matching the #1503 fence order", async () => {
    const client = makeDemoClient({
      issueLane: "frontier",
      issueLabels: ["owner/default-owner"],
      existingRow: { claimant: "esc-agent", claimantSource: "agent-label" },
    });
    const result = await demoteEscalatedIssueForOpenPr(client, settledInput());

    expect(result.demoted).toBe(true);
    const lockAt = client.calls.indexOf("lock-issue");
    const casAt = client.calls.indexOf("queue-cas");
    expect(lockAt).toBeGreaterThanOrEqual(0);
    expect(casAt).toBeGreaterThan(lockAt);
  });

  it("defers with zero writes when the transaction lacks the issue lock surface", async () => {
    const client = makeDemoClient({
      issueLane: "frontier",
      issueLabels: ["owner/default-owner"],
      existingRow: { claimant: "esc-agent", claimantSource: "agent-label" },
      omitIssueLock: true,
    });
    const result = await demoteEscalatedIssueForOpenPr(client, settledInput());

    expect(result).toEqual({ demoted: false, rowPresent: false, reason: "rolled-back" });
    expect(client.store.issue?.currentLane).toBe("frontier");
    expect(client.store.items[0].lane).toBe("ESCALATED");
    expect(client.store.history).toHaveLength(0);
  });

  it("rolls back and changes nothing when the issue-lane CAS loses the race", async () => {
    const client = makeDemoClient({
      issueLane: "frontier",
      issueLabels: ["owner/default-owner"],
      existingRow: { claimant: "esc-agent", claimantSource: "agent-label" },
      forceIssueCasMiss: true,
    });
    const result = await demoteEscalatedIssueForOpenPr(client, settledInput());

    expect(result.demoted).toBe(false);
    // Nothing committed: issue lane untouched, row not flipped, no audit rows.
    expect(client.store.issue?.currentLane).toBe("frontier");
    expect(client.store.items[0].lane).toBe("ESCALATED");
    expect(client.store.issueLanes).toHaveLength(0);
    expect(client.store.history).toHaveLength(0);
  });

  it("rolls back and changes nothing when the row CAS loses the race", async () => {
    const client = makeDemoClient({
      issueLane: "frontier",
      issueLabels: ["owner/default-owner"],
      existingRow: { claimant: "esc-agent", claimantSource: "agent-label" },
      forceRowCasMiss: true,
    });
    const result = await demoteEscalatedIssueForOpenPr(client, settledInput());

    expect(result.demoted).toBe(false);
    expect(client.store.issue?.currentLane).toBe("frontier");
    expect(client.store.items[0].lane).toBe("ESCALATED");
    expect(client.store.issueLanes).toHaveLength(0);
  });

  it("is a no-op when the client has no conditional-write surface", async () => {
    const client = makeDemoClient({ issueLane: "frontier" });
    delete client.issue.updateMany;
    delete client.issueLane;
    const result = await demoteEscalatedIssueForOpenPr(client, settledInput());
    expect(result).toEqual({ demoted: false, rowPresent: false, reason: "surface-unavailable" });
  });
});

// The first settled follow-up demotes the issue while no queue row exists yet,
// so the audit note belongs on the row the caller's enqueue then creates — and
// it must be written IN that transaction, so an item never commits without it.
// joryirving independent review (CHANGES_REQUESTED @ d9b2664) + the bot's same-
// root minor: an issue can carry several linked PRs, each with its own escalation
// row. Demotion must be a bounded ISSUE-level policy: account for every affected
// linked row under the Issue lock — defer the WHOLE demotion if a live attempt or
// protected ownership on a SIBLING would be affected, else transfer every eligible
// non-REBASE sibling alongside the observed row — never a partial demotion that
// strands a sibling escalation row forever.
describe("demoteEscalatedIssueForOpenPr — sibling linked PRs (#1713 review)", () => {
  it("transfers an eligible sibling escalation row alongside the observed row", async () => {
    const client = makeDemoClient({
      issueLane: "frontier",
      issueLabels: ["owner/default-owner"],
      existingRow: { pr: 42, claimant: "esc-agent", claimantSource: "agent-label" },
      extraRows: [{ pr: 43, id: "row-sibling-1", claimant: "esc-agent", claimantSource: "agent-label" }],
    });
    const result = await demoteEscalatedIssueForOpenPr(client, settledInput());

    expect(result).toMatchObject({ demoted: true, rowPresent: true });
    expect(client.store.issue?.currentLane).toBe("default");
    // BOTH linked escalation rows follow the demoted issue to the default lane.
    expect(client.store.items).toHaveLength(2);
    for (const row of client.store.items) {
      expect(row.lane).toBe("NORMAL");
      expect(row.claimant).toBe("default-owner");
      expect(row.claimantSource).toBe("owner-label");
    }
    // Each transferred row carries its own queue-item audit trail.
    const demotionMarks = client.store.history.filter((h: Record<string, unknown>) =>
      String(h.note ?? "").includes("#1713 demotion"),
    );
    expect(demotionMarks).toHaveLength(2);
    expect(new Set(demotionMarks.map((h: Record<string, unknown>) => h.itemId))).toEqual(new Set(["row-1", "row-sibling-1"]));
    for (const mark of demotionMarks) {
      expect(mark).toMatchObject({ action: "mark", lane: "NORMAL", status: "QUEUED" });
    }
  });

  it("defers the WHOLE demotion when a sibling has a live attempt (atomic, zero writes)", async () => {
    const client = makeDemoClient({
      issueLane: "frontier",
      issueLabels: ["owner/default-owner"],
      existingRow: { pr: 42, claimant: "esc-agent", claimantSource: "agent-label" },
      // The observed row is clean; the sibling is mid-flight at its generation.
      extraRows: [{ pr: 43, id: "row-sibling-1", agentHandouts: ["runner@1"] }],
    });
    const result = await demoteEscalatedIssueForOpenPr(client, settledInput());

    expect(result).toEqual({ demoted: false, rowPresent: false, reason: "live-handout-in-flight" });
    expect(client.calls).not.toContain("queue-cas");
    expect(client.store.issue?.currentLane).toBe("frontier");
    expect(client.store.items.map((r: DemoItem) => r.lane)).toEqual(["ESCALATED", "ESCALATED"]);
    expect(client.store.issueLanes).toHaveLength(0);
    expect(client.store.history).toHaveLength(0);
  });

  it("defers the WHOLE demotion when a sibling carries an operator claimant (#1695 permanence)", async () => {
    const client = makeDemoClient({
      issueLane: "frontier",
      issueLabels: ["owner/default-owner"],
      existingRow: { pr: 42, claimant: "esc-agent", claimantSource: "agent-label" },
      extraRows: [{ pr: 43, id: "row-sibling-1", claimant: "operator-bot", claimantSource: "operator" }],
    });
    const result = await demoteEscalatedIssueForOpenPr(client, settledInput());

    expect(result).toEqual({ demoted: false, rowPresent: false, reason: "operator-claimant" });
    expect(client.store.issue?.currentLane).toBe("frontier");
    expect(client.store.items.find((r: DemoItem) => r.pr === 43)?.lane).toBe("ESCALATED");
    expect(client.calls).not.toContain("queue-cas");
  });

  it("defers the WHOLE demotion when a sibling is human-owned under the declared worker space (#1615)", async () => {
    process.env.DISPATCH_PR_FIX_AGENTS = "default-bot";
    const client = makeDemoClient({
      issueLane: "frontier",
      issueLabels: ["owner/default-owner"],
      existingRow: { pr: 42, claimant: "esc-agent", claimantSource: "lease" },
      extraRows: [{ pr: 43, id: "row-sibling-1", claimant: "human-alice", claimantSource: "agent-label" }],
    });
    const result = await demoteEscalatedIssueForOpenPr(client, settledInput());

    expect(result).toEqual({ demoted: false, rowPresent: false, reason: "human-claimant" });
    expect(client.store.issue?.currentLane).toBe("frontier");
    expect(client.calls).not.toContain("queue-cas");
  });

  it("demotes everything on a later observation once the sibling is clear (durable eligibility path)", async () => {
    const client = makeDemoClient({
      issueLane: "frontier",
      issueLabels: ["owner/default-owner"],
      existingRow: { pr: 42, claimant: "esc-agent", claimantSource: "lease" },
      extraRows: [{ pr: 43, id: "row-sibling-1", claimant: "esc-agent", claimantSource: "lease", agentHandouts: ["runner@1"] }],
    });

    // First settled follow-up: the live sibling defers the whole thing, and the
    // issue stays escalation-classified — that durable state is the eligibility
    // marker a later follow-up acts on.
    const deferred = await demoteEscalatedIssueForOpenPr(client, settledInput());
    expect(deferred.reason).toBe("live-handout-in-flight");
    expect(client.store.issue?.currentLane).toBe("frontier");

    // The sibling's run settles (hand-out cleared). A later observation demotes
    // the issue AND both linked rows atomically — no sibling left stranded.
    const sibling = client.store.items.find((r: DemoItem) => r.pr === 43)!;
    sibling.agentHandouts = [];
    const demoted = await demoteEscalatedIssueForOpenPr(client, settledInput());
    expect(demoted).toMatchObject({ demoted: true, rowPresent: true });
    expect(client.store.issue?.currentLane).toBe("default");
    expect(client.store.items.map((r: DemoItem) => r.lane)).toEqual(["NORMAL", "NORMAL"]);
  });

  it("moves only escalation rows and leaves a NORMAL / REBASE sibling untouched (distinct lane identities)", async () => {
    const client = makeDemoClient({
      issueLane: "frontier",
      issueLabels: ["owner/default-owner"],
      existingRow: { pr: 42, lane: "ESCALATED", claimant: "esc-agent", claimantSource: "lease" },
      extraRows: [
        { pr: 43, id: "row-normal-sibling", lane: "NORMAL", claimant: "default-owner", claimantSource: "owner-label" },
        { pr: 44, id: "row-rebase-sibling", lane: "ESCALATED", type: "REBASE", claimant: "reb-agent", claimantSource: "agent-label" },
      ],
    });
    const result = await demoteEscalatedIssueForOpenPr(client, settledInput());

    expect(result).toMatchObject({ demoted: true, rowPresent: true });
    expect(client.store.issue?.currentLane).toBe("default");
    const rowFor = (pr: number): DemoItem => client.store.items.find((r: DemoItem) => r.pr === pr)!;
    expect(rowFor(42).lane).toBe("NORMAL"); // observed escalation row → default
    expect(rowFor(43).lane).toBe("NORMAL"); // already default, untouched
    expect(rowFor(43).claimant).toBe("default-owner"); // not re-resolved
    expect(rowFor(44).lane).toBe("ESCALATED"); // REBASE keeps its mechanical lane (#1327)
    expect(rowFor(44).claimant).toBe("reb-agent");
    // Only the escalation row this demotion actually moved is audited; the
    // untouched siblings are outside the affected set.
    const demotionMarks = client.store.history.filter((h: Record<string, unknown>) =>
      String(h.note ?? "").includes("#1713 demotion"),
    );
    expect(demotionMarks).toHaveLength(1);
    expect(demotionMarks[0]).toMatchObject({ itemId: "row-1", lane: "NORMAL" });
  });

  it("transfers a sibling to the default lane with a claimant that still passes the consumer ownership gate (#1569/#1615)", async () => {
    // Declared worker space; the escalation row's recorded claimant is a lease
    // worker (never human-owned), and re-resolution names a declared worker.
    process.env.DISPATCH_PR_FIX_AGENTS = "esc-runner,default-owner";
    const client = makeDemoClient({
      issueLane: "frontier",
      issueLabels: ["owner/default-owner"],
      existingRow: { pr: 42, claimant: "esc-runner", claimantSource: "lease" },
      extraRows: [{ pr: 43, id: "row-sibling-1", claimant: "esc-runner", claimantSource: "lease" }],
    });
    const result = await demoteEscalatedIssueForOpenPr(client, settledInput());
    expect(result).toMatchObject({ demoted: true, rowPresent: true });

    const workerAgents = prFixWorkerAgentIdentitySet();
    for (const row of client.store.items) {
      expect(row.lane).toBe("NORMAL");
      // A default-lane row whose claimant the NORMAL consumer gate would refuse
      // is a strand the demotion must never create.
      expect(row.claimant).toBe("default-owner");
      const gate = evaluatePrFixHandoutOwnership(
        { repo: "org/repo", pr: row.pr, lane: row.lane, claimant: row.claimant, claimantSource: row.claimantSource, fixType: row.type },
        "enforce",
        workerAgents,
      );
      expect(gate).toMatchObject({ decision: "eligible", refusal: null });
    }
  });

  it("keeps the escalation run's lease claimant when re-resolution names a human, and that claimant still passes the gate", async () => {
    // The escalation run's lease holder is a worker (never human-owned). The issue
    // now carries an `owner/human-alice` label OUTSIDE the declared space, so
    // re-resolution is human-owned and the recorded lease claimant is kept. The
    // retained claimant must still be offerable on the default lane — the very
    // "retained escalation-only claimant passes the normal consumer ownership gate"
    // check the review asked for.
    process.env.DISPATCH_PR_FIX_AGENTS = "esc-runner,fix-bot";
    const client = makeDemoClient({
      issueLane: "frontier",
      issueLabels: ["owner/human-alice"],
      existingRow: { pr: 42, claimant: "esc-runner", claimantSource: "lease" },
      extraRows: [{ pr: 43, id: "row-sibling-1", claimant: "esc-runner", claimantSource: "lease" }],
    });
    const result = await demoteEscalatedIssueForOpenPr(client, settledInput());
    expect(result).toMatchObject({ demoted: true, rowPresent: true });

    const workerAgents = prFixWorkerAgentIdentitySet();
    for (const row of client.store.items) {
      expect(row.lane).toBe("NORMAL");
      expect(row.claimant).toBe("esc-runner");
      expect(row.claimantSource).toBe("lease");
      const gate = evaluatePrFixHandoutOwnership(
        { repo: "org/repo", pr: row.pr, lane: row.lane, claimant: row.claimant, claimantSource: row.claimantSource, fixType: row.type },
        "enforce",
        workerAgents,
      );
      expect(gate).toMatchObject({ decision: "eligible", refusal: null });
    }
  });

  it("defers the whole demotion when an affected row has no claimant at all (#1713 review)", async () => {
    // The escalation row was ingested as "missing" (no claimant, no lease, no
    // label). Transferring it would put a claimant-less row on the default lane,
    // which the ownership gate refuses in EVERY mode and which no later demotion
    // would revisit (the issue would already be default). So the demotion defers.
    const client = makeDemoClient({
      issueLane: "frontier",
      issueLabels: [],
      existingRow: { pr: 42, claimant: null, claimantSource: "missing" },
    });
    const result = await demoteEscalatedIssueForOpenPr(client, settledInput());

    expect(result).toEqual({ demoted: false, rowPresent: false, reason: "claimant-unresolved" });
    const row = client.store.items[0];
    expect(row.lane).toBe("ESCALATED");
    expect(client.store.issue?.currentLane).toBe("frontier");
    expect(client.store.issueLanes).toHaveLength(0);
    expect(client.store.history).toHaveLength(0);

    // The deferral is what the ownership gate requires: the row this demotion
    // WOULD have written is refused as unresolved, in every rollout mode.
    for (const mode of ["enforce", "audit", "off"] as const) {
      const gate = evaluatePrFixHandoutOwnership(
        { repo: "org/repo", pr: row.pr, lane: "NORMAL", claimant: row.claimant, claimantSource: row.claimantSource, fixType: row.type },
        mode,
        prFixWorkerAgentIdentitySet(),
      );
      expect(gate).toMatchObject({ decision: "refuse", refusal: "unresolved" });
    }
  });

  it("stamps the row that holds the demotion, for the operator-facing signal (#1797)", async () => {
    const client = makeDemoClient({
      issueLane: "frontier",
      issueLabels: [],
      existingRow: { pr: 42, claimant: null, claimantSource: "missing" },
    });
    expect((await demoteEscalatedIssueForOpenPr(client, settledInput())).reason).toBe("claimant-unresolved");

    const row = client.store.items[0];
    expect(row.demotionDeferredReason).toBe("claimant-unresolved");
    expect(row.demotionDeferredAt).toBeInstanceOf(Date);
    // The stamp names the issue the demotion was holding, so the projection can
    // join the stall to it even when the row's stored `issue` is null.
    expect(row.demotionDeferredIssue).toBe(5);
    // First stamp wins: a later follow-up must not reset the age of a stall that
    // has been holding the whole time.
    const firstStamp = row.demotionDeferredAt;
    expect((await demoteEscalatedIssueForOpenPr(client, settledInput())).reason).toBe("claimant-unresolved");
    expect(client.store.items[0].demotionDeferredAt?.getTime()).toBe(firstStamp?.getTime());
    // Stamping is observation only: the deferral still writes no lane change and
    // no audit trail, and the issue keeps its escalation classification.
    expect(row.lane).toBe("ESCALATED");
    expect(client.store.issue?.currentLane).toBe("frontier");
    expect(client.store.history).toHaveLength(0);
    expect(client.store.issueLanes).toHaveLength(0);
  });

  it("re-stamps the row when the held issue changes, so a re-pointed row cannot keep surfacing the earlier issue (#1797 review)", async () => {
    // A queued row's linked issue CAN be re-pointed: the enqueue refreshes
    // `issue` from the PR's currently extracted linked issue, which the PR
    // title/body (or a commit message) can change. The row carries a stamp for
    // issue 5; the next settled follow-up holds issue 6 instead.
    const earlierStamp = new Date("2020-01-01T00:00:00.000Z");
    const client = makeDemoClient({
      issueLane: "frontier",
      issueLabels: [],
      issueNumber: 6,
      existingRow: {
        pr: 42,
        issue: 5,
        claimant: null,
        claimantSource: "missing",
        demotionDeferredReason: "claimant-unresolved",
        demotionDeferredAt: earlierStamp,
        demotionDeferredIssue: 5,
      },
    });
    expect((await demoteEscalatedIssueForOpenPr(client, settledInput({ linkedIssue: 6 }))).reason).toBe(
      "claimant-unresolved",
    );

    const row = client.store.items[0];
    // The stamp follows the held issue: left naming issue 5, it would keep
    // surfacing the earlier issue and hide the newly held one.
    expect(row.demotionDeferredIssue).toBe(6);
    // A different held issue is a different stall, so its age starts now.
    expect(row.demotionDeferredAt!.getTime()).toBeGreaterThan(earlierStamp.getTime());
    // Stamping is still observation only.
    expect(row.lane).toBe("ESCALATED");
    expect(client.store.issue?.currentLane).toBe("frontier");
    expect(client.store.history).toHaveLength(0);
    expect(client.store.issueLanes).toHaveLength(0);
  });

  it("stamps only the row that lacks a claimant, not its sibling (#1797)", async () => {
    const client = makeDemoClient({
      issueLane: "frontier",
      issueLabels: [],
      existingRow: { pr: 42, claimant: "esc-agent", claimantSource: "agent-label" },
      extraRows: [{ pr: 43, id: "row-sibling-1", claimant: null, claimantSource: "missing" }],
    });
    expect((await demoteEscalatedIssueForOpenPr(client, settledInput())).reason).toBe("claimant-unresolved");

    const [observed, sibling] = client.store.items;
    expect(observed.demotionDeferredReason).toBeUndefined();
    expect(sibling.demotionDeferredReason).toBe("claimant-unresolved");
  });

  it("clears the deferral stamp when the retry transfers the row (#1797)", async () => {
    const client = makeDemoClient({
      issueLane: "frontier",
      issueLabels: [],
      existingRow: { pr: 42, claimant: null, claimantSource: "missing" },
    });
    expect((await demoteEscalatedIssueForOpenPr(client, settledInput())).reason).toBe("claimant-unresolved");
    expect(client.store.items[0].demotionDeferredReason).toBe("claimant-unresolved");
    expect(client.store.items[0].demotionDeferredIssue).toBe(5);

    // Ownership resolves, the demotion lands, and the stale stamp goes with it —
    // otherwise the Needs Attention view would keep reporting a settled stall.
    client.store.issue!.labels = ["owner/default-owner"];
    expect((await demoteEscalatedIssueForOpenPr(client, settledInput())).demoted).toBe(true);
    expect(client.store.items[0].lane).toBe("NORMAL");
    expect(client.store.items[0].demotionDeferredReason).toBeNull();
    expect(client.store.items[0].demotionDeferredAt).toBeNull();
    expect(client.store.items[0].demotionDeferredIssue).toBeNull();
  });

  it("defers the whole demotion when only a SIBLING row lacks a claimant (atomic, stamp only)", async () => {
    const client = makeDemoClient({
      issueLane: "frontier",
      issueLabels: [],
      existingRow: { pr: 42, claimant: "esc-agent", claimantSource: "agent-label" },
      extraRows: [{ pr: 43, id: "row-sibling-1", claimant: null, claimantSource: null }],
    });
    const result = await demoteEscalatedIssueForOpenPr(client, settledInput());

    expect(result).toEqual({ demoted: false, rowPresent: false, reason: "claimant-unresolved" });
    // The decision pass writes no routing change, so the observed row is untouched
    // too: no half-applied lane split, and no audit trail for a demotion that did
    // not run.
    expect(client.store.items.map((row: { lane: string }) => row.lane)).toEqual(["ESCALATED", "ESCALATED"]);
    expect(client.store.issue?.currentLane).toBe("frontier");
    expect(client.store.history).toHaveLength(0);
    // The only write is the observation stamp, and it lands on the claimant-less
    // sibling (the row that holds the demotion), not on the observed row.
    const [observed, sibling] = client.store.items;
    expect(observed.demotionDeferredReason).toBeUndefined();
    expect(observed.demotionDeferredIssue).toBeUndefined();
    expect(sibling.demotionDeferredReason).toBe("claimant-unresolved");
    expect(sibling.demotionDeferredIssue).toBe(5);
  });

  it("transfers a claimant-less row once the records resolve, and the later retry demotes everything", async () => {
    // First observation: a sibling is unresolved (null claimant) → deferral.
    const client = makeDemoClient({
      issueLane: "frontier",
      issueLabels: [],
      existingRow: { pr: 42, claimant: "esc-agent", claimantSource: "agent-label" },
      extraRows: [{ pr: 43, id: "row-sibling-1", claimant: null, claimantSource: null }],
    });
    expect((await demoteEscalatedIssueForOpenPr(client, settledInput())).reason).toBe("claimant-unresolved");

    // The durable eligibility marker held: the issue is still escalation-classified.
    // An operator labels the issue, so re-resolution now resolves for every row.
    client.store.issue!.labels = ["owner/default-owner"];
    const result = await demoteEscalatedIssueForOpenPr(client, settledInput());
    expect(result).toMatchObject({ demoted: true, rowPresent: true });

    const workerAgents = prFixWorkerAgentIdentitySet();
    for (const row of client.store.items) {
      expect(row.lane).toBe("NORMAL");
      expect(row.claimant).toBe("default-owner");
      expect(row.claimantSource).toBe("owner-label");
      expect(
        evaluatePrFixHandoutOwnership(
          { repo: "org/repo", pr: row.pr, lane: row.lane, claimant: row.claimant, claimantSource: row.claimantSource, fixType: row.type },
          "enforce",
          workerAgents,
        ),
      ).toMatchObject({ decision: "eligible" });
    }
    expect(client.store.issue?.currentLane).toBe("default");
  });

  it("transfers an unrecorded claimant when re-resolution names one (the deferral is only for a truly ownerless row)", async () => {
    const client = makeDemoClient({
      issueLane: "frontier",
      issueLabels: ["owner/default-owner"],
      existingRow: { pr: 42, claimant: null, claimantSource: null },
    });
    const result = await demoteEscalatedIssueForOpenPr(client, settledInput());

    expect(result).toMatchObject({ demoted: true, rowPresent: true });
    expect(client.store.items[0].lane).toBe("NORMAL");
    expect(client.store.items[0].claimant).toBe("default-owner");
    expect(String(client.store.history[0].note)).toContain("claimant (unset) (provenance \"none\") -> default-owner");
  });
});

describe("escalationDemotionAuditNote (#1713 first-follow-up audit trail)", () => {
  it("builds the note naming the PR, the lane transfer, and the linked issue", () => {
    const note = escalationDemotionAuditNote(settledInput());
    expect(note).toContain("#1713 demotion");
    expect(note).toContain("org/repo#42");
    expect(note).toContain("frontier -> default");
    expect(note).toContain("#5");
  });

  it("is inert without an explicit escalation lane (single-lane deployment)", () => {
    setLaneConfig({ lanes: [{ id: "default", title: "Default", claimable: true, role: "default" }] });
    expect(escalationDemotionAuditNote(settledInput())).toBeNull();
  });
});

describe("#1713 demotion audit rides the enqueue transaction", () => {
  function enqueueInput(note: string | null) {
    return {
      repo: "org/repo",
      pr: 42,
      lane: "NORMAL",
      type: "REVIEW_FEEDBACK",
      reason: "review feedback",
      feedback: "fix the lint error",
      evidenceKey: "ek-1",
      issue: 5,
      demotionAuditNote: note,
    } as any;
  }

  it("commits the item and its audit note together", async () => {
    const client = makeDemoClient({ issueLane: "default", issueLabels: ["owner/default-owner"] });
    const note = escalationDemotionAuditNote(settledInput());

    const item = await enqueuePrFixItem(client, enqueueInput(note));

    expect(item.lane).toBe("NORMAL");
    expect(client.store.items).toHaveLength(1);
    const marks = client.store.history.filter((h: Record<string, unknown>) => String(h.note ?? "").includes("#1713 demotion"));
    expect(marks).toHaveLength(1);
    expect(marks[0]).toMatchObject({ itemId: item.id, action: "mark", lane: "NORMAL", status: "QUEUED" });
    expect(String(marks[0].note)).toContain("frontier -> default");
  });

  it("rolls the item back when the audit write fails (no item without its audit trail)", async () => {
    const client = makeDemoClient({ issueLane: "default", issueLabels: ["owner/default-owner"], failHistoryCreate: true });

    await expect(enqueuePrFixItem(client, enqueueInput(escalationDemotionAuditNote(settledInput())))).rejects.toThrow();

    // The swallowed best-effort write this replaces left the item committed and
    // the audit missing; now neither exists.
    expect(client.store.items).toHaveLength(0);
    expect(client.store.history).toHaveLength(0);
  });

  it("writes no note on an escalation-lane item (the note would be false)", async () => {
    // The linked issue is still escalation-classified, so the enqueue raises the
    // row to ESCALATED; a "default lane" audit note must not be attached to it.
    const client = makeDemoClient({ issueLane: "frontier", issueLabels: ["owner/default-owner"] });

    const item = await enqueuePrFixItem(client, enqueueInput(escalationDemotionAuditNote(settledInput())));

    expect(item.lane).toBe("ESCALATED");
    expect(client.store.history.filter((h: Record<string, unknown>) => String(h.note ?? "").includes("#1713 demotion"))).toHaveLength(0);
  });

  it("writes nothing when no demotion owed an audit", async () => {
    const client = makeDemoClient({ issueLane: "default", issueLabels: ["owner/default-owner"] });

    await enqueuePrFixItem(client, enqueueInput(null));

    expect(client.store.items).toHaveLength(1);
    expect(client.store.history.filter((h: Record<string, unknown>) => String(h.note ?? "").includes("#1713 demotion"))).toHaveLength(0);
  });
});

