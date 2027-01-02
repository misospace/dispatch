/**
 * #1569: PR-fix ORIGINAL CLAIMANT capture, backfill, recovery, and the
 * issuance ownership gate, against a minimal fake queue client. The pure
 * resolution rules live in src/lib/pr-fix-ownership.test.ts; the route-level
 * hand-out paths are covered in the next-task route suite's #1569 describe.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ackPrFixHandout,
  agentHandoutToken,
  backfillPrFixClaimant,
  createLinkedPrFixItem,
  enqueuePrFixItem,
  evaluatePrFixHandoutOwnership,
  invalidateStaleAgentLabelClaimants,
  isRebaseLaneAgent,
  listQueuedPrFixItems,
  parseRebaseDualRoleAgentPool,
  prFixOwnershipMode,
  prFixWorkerAgentIdentitySet,
  rebaseExecutorAgentNames,
  rebaseExecutorClaimantExclusion,
  requeuePrFixItem,
  setPrFixClaimant,
  toAgentQueuePrFixItem,
  type PrFixQueueClient,
} from "@/lib/pr-fix-queue";

function makeQueueRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "item-1",
    repo: "org/repo",
    pr: 42,
    issue: null,
    lane: "NORMAL",
    type: "OTHER",
    status: "QUEUED",
    reason: "PR review: CHANGES_REQUESTED",
    feedback: [],
    evidenceKeys: [],
    generation: 1,
    agentHandouts: [],
    handoutAcks: [],
    handoutAckTimes: [],
    handoutReceipts: [],
    externalWaitBy: null,
    claimant: null,
    claimantSource: null,
    author: "bot",
    headSha: null,
    attemptHeadSha: null,
    outcome: null,
    decisionDetail: null,
    stagnationCount: 0,
    fixAttempts: 1,
    handoutReclaims: 0,
    staleDisposition: false,
    disposedAt: null,
    disposedEvidence: null,
    recoveryAppliedAt: null,
    dispatchedGeneration: null,
    dispatchedAt: null,
    postDispatchEvidenceKeys: [],
    evidenceSequence: 0,
    attemptEvidenceWatermark: null,
    ciParkState: null,
    url: null,
    title: null,
    branch: null,
    queuedAt: new Date("2026-01-01T00:00:00Z"),
    updatedAt: new Date("2026-01-01T00:00:00Z"),
    ...overrides,
  };
}

/**
 * Minimal PrFixQueueClient surface: queue row store, history rows, plus the
 * #1569 claimant-fact surfaces (issue.findFirst / lease.findFirst) driven by
 * plain fixtures.
 */
function makeClient(
  row: ReturnType<typeof makeQueueRow> | null,
  facts: {
    issueRow?: { id: string; labels: string[] } | null;
    leaseAgent?: string | null;
    issueThrows?: boolean;
    /** Durable lease work records (any lease state) for the PR-correlated fallback. */
    leaseRecords?: { agentName: string | null; prUrl: string | null }[];
    /** Durable AgentWork run/report records for the PR-correlated fallback. */
    agentWorkRecords?: { agentName: string | null; prUrl: string | null }[];
    /** AgentExecution execution observations — an inert observable: the resolver
     *  must never consult them (#1844 re-review). */
    executionRecords?: { agentName: string | null; workRefUrl: string | null }[];
    /** Issue claim history — an inert observable: the resolver must never read it (#1844). */
    claimHistory?: { agentName: string | null }[];
  } = {},
) {
  const history: any[] = [];
  const client: any = {
    row,
    history,
    prFixQueueItem: {
      findUnique: async ({ where }: any) => {
        if (where.id !== undefined) return client.row && client.row.id === where.id ? client.row : null;
        if (where.repo_pr) return client.row && client.row.repo === where.repo_pr.repo && client.row.pr === where.repo_pr.pr ? client.row : null;
        return null;
      },
      create: async ({ data }: any) => {
        client.row = { ...makeQueueRow(), id: "item-new", ...data };
        return client.row;
      },
      update: async ({ where, data }: any) => {
        client.row = { ...client.row, ...data };
        return client.row;
      },
      updateMany: async ({ where, data }: any) => {
        if (!client.row) return { count: 0 };
        const matchesId = where.id === undefined || where.id === client.row.id;
        const matchesClaimantNull = where.claimant === undefined || where.claimant === client.row.claimant;
        const matchesClaimantSource =
          where.claimantSource === undefined || where.claimantSource === client.row.claimantSource;
        if (matchesId && matchesClaimantNull && matchesClaimantSource) {
          client.row = { ...client.row, ...data };
          return { count: 1 };
        }
        return { count: 0 };
      },
    },
    prFixHistory: { create: async ({ data }: any) => history.push(data) },
    issue: {
      findFirst: async () => {
        if (facts.issueThrows) throw new Error("db down");
        return facts.issueRow === undefined ? null : facts.issueRow;
      },
    },
    lease: {
      findFirst: async () => (facts.leaseAgent ? { agentName: facts.leaseAgent } : null),
      // #1838/#1844: durable work-record read for the PR-correlated fallback.
      findMany: async () => facts.leaseRecords ?? [],
    },
    // #1838/#1844: AgentWork run/report records — same evidence family.
    agentWork: {
      findMany: async () => facts.agentWorkRecords ?? [],
    },
    // #1838/#1844: AgentExecution execution observations — an inert
    // observable: the resolver must never consult them (#1844 re-review), so
    // the fake carries the surface and a regression that reads it is
    // observable (the expectations then fail).
    agentExecution: {
      findMany: async () => facts.executionRecords ?? [],
    },
    $transaction: async (fn: any) => fn(client),
  };
  // #1844: the resolver has no claim-history surface; the fake carries one
  // when the fixture declares claim history so a regression that consults it
  // is observable (the expectations then fail).
  if (facts.claimHistory !== undefined) {
    client.issueLifecycleEvent = {
      findFirst: async () => {
        const named = (facts.claimHistory ?? []).filter((event) => event.agentName !== null);
        return named[0] ? { agentName: named[0].agentName } : null;
      },
    };
  }
  return client as PrFixQueueClient & { row: any; history: any[] };
}

/** Adds the findMany surface listQueuedPrFixItems needs (reactivation scan + list read). */
function withListSurface(client: any) {
  client.prFixQueueItem.findMany = async ({ where }: any) =>
    where?.status === "WAITING_EXTERNAL" ? [] : client.row ? [client.row] : [];
  return client;
}

/** Adds the row scan invalidateStaleAgentLabelClaimants needs, filtered the way
 * Prisma filters (repo, issue, claimantSource, non-null claimant) so a
 * work-record-provenance row is provably outside the agent-label sweep. */
function withClaimantScanSurface(client: any) {
  client.prFixQueueItem.findMany = async ({ where }: any) => {
    const row = client.row;
    if (!row) return [];
    if (where?.repo !== undefined && row.repo !== where.repo) return [];
    if (where?.issue !== undefined && row.issue !== where.issue) return [];
    if (where?.claimantSource !== undefined && row.claimantSource !== where.claimantSource) return [];
    if (where?.claimant?.not === null && row.claimant === null) return [];
    return [row];
  };
  return client;
}

const ENQUEUE_INPUT = {
  repo: "org/repo",
  pr: 42,
  reason: "PR review: CHANGES_REQUESTED",
  feedback: "fix it",
  evidenceKey: "review:org/repo#42:1",
};

afterEach(() => {
  delete process.env.DISPATCH_PR_FIX_OWNERSHIP_MODE;
  delete process.env.DISPATCH_REBASE_AGENTS;
  delete process.env.DISPATCH_REBASE_DUAL_ROLE_AGENTS;
  delete process.env.DISPATCH_PR_FIX_AGENTS;
});

describe("prFixWorkerAgentIdentitySet (#1615)", () => {
  it("parses a comma/whitespace separated, case-insensitive, deduplicated list", () => {
    const envWith = (value?: string) =>
      ({ NODE_ENV: "test", ...(value === undefined ? {} : { DISPATCH_PR_FIX_AGENTS: value }) }) as NodeJS.ProcessEnv;
    expect(prFixWorkerAgentIdentitySet(envWith())).toEqual(new Set());
    expect(prFixWorkerAgentIdentitySet(envWith(""))).toEqual(new Set());
    expect(prFixWorkerAgentIdentitySet(envWith("  "))).toEqual(new Set());
    expect(prFixWorkerAgentIdentitySet(envWith("Courier-Local,\ncourier-cloud , COURIER-LOCAL"))).toEqual(
      new Set(["courier-local", "courier-cloud"]),
    );
    // Whitespace-separated values parse like the rebase pool does — a space
    // must never split into a bogus two-word name.
    expect(prFixWorkerAgentIdentitySet(envWith("courier-local courier-cloud"))).toEqual(
      new Set(["courier-local", "courier-cloud"]),
    );
  });
});

describe("rebaseExecutorAgentNames / rebaseExecutorClaimantExclusion (#1615)", () => {
  it("parses the pool lowercase and treats the * wildcard as NO declared executor names", () => {
    process.env.DISPATCH_REBASE_AGENTS = "Courier-Rebase, other";
    try {
      expect(rebaseExecutorAgentNames()).toEqual(new Set(["courier-rebase", "other"]));
    } finally {
      delete process.env.DISPATCH_REBASE_AGENTS;
    }
    process.env.DISPATCH_REBASE_AGENTS = "*";
    try {
      // A wildcard is a lane-ELIGIBILITY opt-in, not a declaration that
      // every agent name is a rebase executor: nothing is excluded.
      expect(rebaseExecutorAgentNames().size).toBe(0);
      expect(rebaseExecutorClaimantExclusion("OTHER")).toBeUndefined();
    } finally {
      delete process.env.DISPATCH_REBASE_AGENTS;
    }
  });

  it("excludes only on a known non-REBASE dispatched lane", () => {
    process.env.DISPATCH_REBASE_AGENTS = "courier-rebase";
    try {
      expect(rebaseExecutorClaimantExclusion("OTHER")?.excludeClaimantNames).toEqual(new Set(["courier-rebase"]));
      expect(rebaseExecutorClaimantExclusion("review_feedback")?.excludeClaimantNames).toEqual(new Set(["courier-rebase"]));
      expect(rebaseExecutorClaimantExclusion("REBASE")).toBeUndefined();
      expect(rebaseExecutorClaimantExclusion(null)).toBeUndefined();
      expect(rebaseExecutorClaimantExclusion(undefined)).toBeUndefined();
      expect(rebaseExecutorClaimantExclusion("  ")).toBeUndefined();
    } finally {
      delete process.env.DISPATCH_REBASE_AGENTS;
    }
  });
});

describe("#1701: dual-role pool (DISPATCH_REBASE_DUAL_ROLE_AGENTS)", () => {
  it("parses like the executor pool; a bare * is the unrestricted opt-in", () => {
    expect(parseRebaseDualRoleAgentPool(undefined)).toEqual(new Set());
    expect(parseRebaseDualRoleAgentPool("  ")).toEqual(new Set());
    expect(parseRebaseDualRoleAgentPool("Courier-Dual, other\nthird")).toEqual(
      new Set(["courier-dual", "other", "third"]),
    );
    expect(parseRebaseDualRoleAgentPool("*")).toBeNull();
  });

  it("an unset dual-role pool leaves the executor set byte-for-byte unchanged", () => {
    process.env.DISPATCH_REBASE_AGENTS = "courier-rebase, other";
    try {
      expect(rebaseExecutorAgentNames()).toEqual(new Set(["courier-rebase", "other"]));
      expect(rebaseExecutorClaimantExclusion("OTHER")?.excludeClaimantNames).toEqual(
        new Set(["courier-rebase", "other"]),
      );
    } finally {
      delete process.env.DISPATCH_REBASE_AGENTS;
    }
  });

  it("subtracts dual-role names from the executor set and the non-REBASE exclusion", () => {
    process.env.DISPATCH_REBASE_AGENTS = "courier-rebase, courier-dual";
    process.env.DISPATCH_REBASE_DUAL_ROLE_AGENTS = "Courier-Dual";
    try {
      expect(rebaseExecutorAgentNames()).toEqual(new Set(["courier-rebase"]));
      expect(rebaseExecutorClaimantExclusion("OTHER")?.excludeClaimantNames).toEqual(new Set(["courier-rebase"]));
      // The REBASE lane and absent lanes never exclude, marked or not.
      expect(rebaseExecutorClaimantExclusion("REBASE")).toBeUndefined();
      expect(rebaseExecutorClaimantExclusion(null)).toBeUndefined();
    } finally {
      delete process.env.DISPATCH_REBASE_AGENTS;
      delete process.env.DISPATCH_REBASE_DUAL_ROLE_AGENTS;
    }
  });

  it("a bare * dual-role pool declares no dedicated executor at all", () => {
    process.env.DISPATCH_REBASE_AGENTS = "courier-rebase";
    process.env.DISPATCH_REBASE_DUAL_ROLE_AGENTS = "*";
    try {
      expect(rebaseExecutorAgentNames().size).toBe(0);
      expect(rebaseExecutorClaimantExclusion("OTHER")).toBeUndefined();
    } finally {
      delete process.env.DISPATCH_REBASE_AGENTS;
      delete process.env.DISPATCH_REBASE_DUAL_ROLE_AGENTS;
    }
  });

  it("grants REBASE lane eligibility to a dual-role name outside the executor pool", () => {
    process.env.DISPATCH_REBASE_AGENTS = "courier-rebase";
    process.env.DISPATCH_REBASE_DUAL_ROLE_AGENTS = "courier-dual";
    try {
      expect(isRebaseLaneAgent("courier-dual")).toBe(true);
      expect(isRebaseLaneAgent("courier-rebase")).toBe(true);
      // Fail-closed still holds for a name in neither pool.
      expect(isRebaseLaneAgent("stranger")).toBe(false);
    } finally {
      delete process.env.DISPATCH_REBASE_AGENTS;
      delete process.env.DISPATCH_REBASE_DUAL_ROLE_AGENTS;
    }
  });

  it("hands out a dual-role claimant on a non-REBASE item in EVERY mode", () => {
    process.env.DISPATCH_REBASE_AGENTS = "courier-rebase";
    process.env.DISPATCH_REBASE_DUAL_ROLE_AGENTS = "courier-dual";
    try {
      const dualRole = {
        repo: "org/repo", pr: 1, claimant: "courier-dual", claimantSource: "agent-label",
        lane: "NORMAL", fixType: "REVIEW_FEEDBACK",
      };
      for (const mode of ["enforce", "audit", "off"] as const) {
        expect(evaluatePrFixHandoutOwnership(dualRole, mode, new Set())).toEqual(
          expect.objectContaining({ decision: "eligible", refusal: null }),
        );
      }
      // The unmarked pool member on the same row is still refused.
      const dedicated = { ...dualRole, claimant: "courier-rebase" };
      expect(evaluatePrFixHandoutOwnership(dedicated, "enforce", new Set())).toEqual(
        expect.objectContaining({ decision: "refuse", refusal: "rebase-executor-claimant" }),
      );
    } finally {
      delete process.env.DISPATCH_REBASE_AGENTS;
      delete process.env.DISPATCH_REBASE_DUAL_ROLE_AGENTS;
    }
  });

  it("enqueue resolves a dual-role agent label as claimant on a non-REBASE item", async () => {
    process.env.DISPATCH_REBASE_AGENTS = "courier-rebase";
    process.env.DISPATCH_REBASE_DUAL_ROLE_AGENTS = "courier-dual";
    try {
      const client = makeClient(null, { issueRow: { id: "iss-1", labels: ["agent/courier-dual"] } });
      await enqueuePrFixItem(client, { ...ENQUEUE_INPUT, issue: 7 });
      // The dual-role name is ownership evidence: it resolves instead of
      // falling through to "missing" the way an unmarked executor label does.
      expect(client.row.claimant).toBe("courier-dual");
      expect(client.row.claimantSource).toBe("agent-label");
    } finally {
      delete process.env.DISPATCH_REBASE_AGENTS;
      delete process.env.DISPATCH_REBASE_DUAL_ROLE_AGENTS;
    }
  });

  it("backfill resolves a dual-role agent label on a non-REBASE row", async () => {
    process.env.DISPATCH_REBASE_AGENTS = "courier-rebase";
    process.env.DISPATCH_REBASE_DUAL_ROLE_AGENTS = "courier-dual";
    try {
      const row = makeQueueRow({ claimant: null, claimantSource: null });
      const client = makeClient(row, { issueRow: { id: "iss-1", labels: ["agent/courier-dual"] } });
      const result = await backfillPrFixClaimant(client, {
        id: "item-1", repo: "org/repo", issue: 7, author: "bot", claimant: null, fixType: "OTHER",
      });
      expect(result).toEqual({ claimant: "courier-dual", claimantSource: "agent-label" });
      expect(client.row.claimant).toBe("courier-dual");
    } finally {
      delete process.env.DISPATCH_REBASE_AGENTS;
      delete process.env.DISPATCH_REBASE_DUAL_ROLE_AGENTS;
    }
  });

  it("materialization and operator requeue keep a dual-role claimant on non-REBASE rows", async () => {
    process.env.DISPATCH_REBASE_AGENTS = "courier-rebase";
    process.env.DISPATCH_REBASE_DUAL_ROLE_AGENTS = "courier-dual";
    try {
      const { item } = await createLinkedPrFixItem(makeClient(null, { issueRow: { id: "iss-1", labels: ["agent/courier-dual"] } }), {
        repo: "org/repo",
        pr: 99,
        issue: 7,
        lane: "NORMAL",
        reason: "linked follow-up",
        feedback: ["r"],
        evidenceKey: "linked-health:7:x",
      });
      expect(item.claimant).toBe("courier-dual");
      expect(item.claimantSource).toBe("agent-label");

      const row = makeQueueRow({ status: "BLOCKED", lane: "NEEDS_HUMAN", issue: 7, claimant: null, claimantSource: "missing" });
      const client = makeClient(row, { issueRow: { id: "iss-1", labels: ["agent/courier-dual"] } });
      await requeuePrFixItem(client, { repo: "org/repo", pr: 42 });
      expect(client.row.claimant).toBe("courier-dual");
      expect(client.row.claimantSource).toBe("agent-label");
    } finally {
      delete process.env.DISPATCH_REBASE_AGENTS;
      delete process.env.DISPATCH_REBASE_DUAL_ROLE_AGENTS;
    }
  });
});

describe("prFixOwnershipMode (#1569)", () => {
  it("defaults to enforce and only opts out on exact off/audit", () => {
    const envWith = (value?: string) =>
      ({ NODE_ENV: "test", ...(value === undefined ? {} : { DISPATCH_PR_FIX_OWNERSHIP_MODE: value }) }) as NodeJS.ProcessEnv;
    expect(prFixOwnershipMode(envWith())).toBe("enforce");
    expect(prFixOwnershipMode(envWith("audit"))).toBe("audit");
    expect(prFixOwnershipMode(envWith(" OFF "))).toBe("off");
    // Unrecognized values fail closed to enforce.
    expect(prFixOwnershipMode(envWith("nope"))).toBe("enforce");
  });
});

describe("evaluatePrFixHandoutOwnership (#1569)", () => {
  const resolved = { repo: "org/repo", pr: 1, claimant: "courier-x", claimantSource: "agent-label", lane: "NORMAL" };
  const unresolved = { repo: "org/repo", pr: 1, claimant: null, claimantSource: null, lane: "NORMAL" };

  it("enforce: resolved passes, unresolved refuses; evidence ships either way", () => {
    expect(evaluatePrFixHandoutOwnership(resolved, "enforce")).toMatchObject({
      decision: "eligible",
      evidence: { contract: 1, originalClaimant: "courier-x", provenance: "agent-label", owningLane: "NORMAL" },
    });
    expect(evaluatePrFixHandoutOwnership(unresolved, "enforce")).toMatchObject({
      decision: "refuse",
      evidence: { originalClaimant: null, provenance: "legacy" },
    });
    expect(evaluatePrFixHandoutOwnership({ ...unresolved, claimantSource: "ambiguous" }, "enforce")).toMatchObject({
      decision: "refuse",
      evidence: { provenance: "ambiguous" },
    });
  });

  it("refuses an unresolved row in EVERY mode — no rollout mode authorizes a hand-out", () => {
    // #1569's rule is absolute: missing or ambiguous ownership never
    // authorizes an automatic hand-out. The rollout mode selects the side
    // effects around the refusal (the "audit" log marker, the "off"
    // no-write posture), never the decision itself.
    expect(evaluatePrFixHandoutOwnership(unresolved, "enforce").decision).toBe("refuse");
    expect(evaluatePrFixHandoutOwnership(unresolved, "audit").decision).toBe("refuse");
    expect(evaluatePrFixHandoutOwnership(unresolved, "off").decision).toBe("refuse");
    // An AMBIGUOUS row (contradictory owner evidence) refuses in every mode
    // too — ambiguity is not a weaker kind of unresolved.
    const ambiguous = { ...unresolved, claimantSource: "ambiguous" };
    expect(evaluatePrFixHandoutOwnership(ambiguous, "enforce").decision).toBe("refuse");
    expect(evaluatePrFixHandoutOwnership(ambiguous, "audit").decision).toBe("refuse");
    expect(evaluatePrFixHandoutOwnership(ambiguous, "off").decision).toBe("refuse");
    // A RESOLVED row still dispatches in every mode.
    expect(evaluatePrFixHandoutOwnership(resolved, "enforce").decision).toBe("eligible");
    expect(evaluatePrFixHandoutOwnership(resolved, "audit").decision).toBe("eligible");
    expect(evaluatePrFixHandoutOwnership(resolved, "off").decision).toBe("eligible");
  });

  it("keeps the audit marker observable while refusing the hand-out", () => {
    const infos: unknown[][] = [];
    const spy = vi.spyOn(console, "info").mockImplementation((...args: unknown[]) => {
      infos.push(args);
    });
    try {
      expect(evaluatePrFixHandoutOwnership(unresolved, "audit").decision).toBe("refuse");
      expect(infos.some(([message]) => String(message).includes("AUDIT"))).toBe(true);
      infos.length = 0;
      expect(evaluatePrFixHandoutOwnership(unresolved, "enforce").decision).toBe("refuse");
      expect(infos.some(([message]) => String(message).includes("AUDIT"))).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("evaluatePrFixHandoutOwnership #1615 arms", () => {
  const workers = new Set(["courier-x"]);

  it("refuses a HUMAN-OWNED label/author claimant outside the declared worker identity space", () => {
    const human = { repo: "org/repo", pr: 1, claimant: "smurf", claimantSource: "agent-label", lane: "NORMAL" };
    expect(evaluatePrFixHandoutOwnership(human, "enforce", workers)).toEqual(
      expect.objectContaining({ decision: "refuse", refusal: "human-owned" }),
    );
    // Every unauthenticated provenance classifies: owner labels and PR
    // authorship too.
    expect(
      evaluatePrFixHandoutOwnership({ ...human, claimantSource: "owner-label" }, "enforce", workers).refusal,
    ).toBe("human-owned");
    expect(
      evaluatePrFixHandoutOwnership({ ...human, claimantSource: "pr-author" }, "enforce", workers).refusal,
    ).toBe("human-owned");
  });

  it("never classifies authenticated provenance (lease, operator) as human-owned", () => {
    const row = { repo: "org/repo", pr: 1, claimant: "smurf", lane: "NORMAL" };
    expect(
      evaluatePrFixHandoutOwnership({ ...row, claimantSource: "lease" }, "enforce", workers).decision,
    ).toBe("eligible");
    expect(
      evaluatePrFixHandoutOwnership({ ...row, claimantSource: "operator" }, "enforce", workers).decision,
    ).toBe("eligible");
  });

  it("is fail-open: an undeclared worker identity space classifies nobody", () => {
    const human = { repo: "org/repo", pr: 1, claimant: "smurf", claimantSource: "agent-label", lane: "NORMAL" };
    expect(evaluatePrFixHandoutOwnership(human, "enforce", new Set()).decision).toBe("eligible");
  });

  it("keeps a claimant inside the declared worker space offerable", () => {
    const worker = { repo: "org/repo", pr: 1, claimant: "Courier-X", claimantSource: "agent-label", lane: "NORMAL" };
    expect(evaluatePrFixHandoutOwnership(worker, "enforce", workers)).toEqual(
      expect.objectContaining({ decision: "eligible", refusal: null }),
    );
  });

  it("refuses a rebase-executor claimant on a non-REBASE item in EVERY mode", () => {
    process.env.DISPATCH_REBASE_AGENTS = "courier-rebase";
    try {
      const poisoned = {
        repo: "org/repo", pr: 1, claimant: "courier-rebase", claimantSource: "agent-label",
        lane: "NORMAL", fixType: "REVIEW_FEEDBACK",
      };
      for (const mode of ["enforce", "audit", "off"] as const) {
        expect(evaluatePrFixHandoutOwnership(poisoned, mode, new Set())).toEqual(
          expect.objectContaining({ decision: "refuse", refusal: "rebase-executor-claimant" }),
        );
      }
    } finally {
      delete process.env.DISPATCH_REBASE_AGENTS;
    }
  });

  it("never applies the rebase-executor arm to a REBASE item or an unknown lane value", () => {
    process.env.DISPATCH_REBASE_AGENTS = "courier-rebase";
    try {
      const legitimate = {
        repo: "org/repo", pr: 1, claimant: "courier-rebase", claimantSource: "agent-label",
        lane: "NORMAL", fixType: "REBASE",
      };
      expect(evaluatePrFixHandoutOwnership(legitimate, "enforce", new Set()).decision).toBe("eligible");
      // Absent/empty fixType: fail-open for a legacy row shape.
      expect(
        evaluatePrFixHandoutOwnership({ ...legitimate, fixType: null }, "enforce", new Set()).decision,
      ).toBe("eligible");
      // An undeclared rebase pool refuses nobody on this arm.
      delete process.env.DISPATCH_REBASE_AGENTS;
      expect(
        evaluatePrFixHandoutOwnership({ ...legitimate, fixType: "OTHER" }, "enforce", new Set()).decision,
      ).toBe("eligible");
    } finally {
      delete process.env.DISPATCH_REBASE_AGENTS;
    }
  });

  it("refuses a recorded lease-provenance rebase-executor claimant on a non-REBASE item", () => {
    // The recorded-poison arm is provenance-blind: a lease-provenance
    // courier-rebase claimant (recorded by a pre-#1615 row) is just as
    // un-routable on a non-REBASE item as an agent-label one.
    process.env.DISPATCH_REBASE_AGENTS = "courier-rebase";
    try {
      const poisoned = {
        repo: "org/repo", pr: 1, claimant: "courier-rebase", claimantSource: "lease",
        lane: "NORMAL", fixType: "CI_FAILURE",
      };
      expect(evaluatePrFixHandoutOwnership(poisoned, "enforce", new Set()).refusal).toBe("rebase-executor-claimant");
    } finally {
      delete process.env.DISPATCH_REBASE_AGENTS;
    }
  });
});

describe("#1615 offer-policy integration", () => {
  it("enqueue skips a rebase-executor agent label on a non-REBASE item and records the fall-through", async () => {
    process.env.DISPATCH_REBASE_AGENTS = "courier-rebase";
    try {
      const client = makeClient(null, { issueRow: { id: "iss-1", labels: ["agent/courier-rebase"] } });
      await enqueuePrFixItem(client, { ...ENQUEUE_INPUT, issue: 7 });
      // The excluded label is not ownership evidence: no owner label exists,
      // so the row records the honest "missing" state instead of a claimant
      // no fix connector can own.
      expect(client.row.claimant).toBeNull();
      expect(client.row.claimantSource).toBe("missing");

      // A REBASE-typed enqueue keeps the rebase executor as its claimant.
      const rebaseClient = makeClient(null, { issueRow: { id: "iss-2", labels: ["agent/courier-rebase"] } });
      await enqueuePrFixItem(rebaseClient, { ...ENQUEUE_INPUT, issue: 8, type: "REBASE" });
      expect(rebaseClient.row.claimant).toBe("courier-rebase");
      expect(rebaseClient.row.claimantSource).toBe("agent-label");
    } finally {
      delete process.env.DISPATCH_REBASE_AGENTS;
    }
  });

  it("backfill skips a rebase-executor agent label on a non-REBASE row", async () => {
    process.env.DISPATCH_REBASE_AGENTS = "courier-rebase";
    try {
      const row = makeQueueRow({ claimant: null, claimantSource: null });
      const client = makeClient(row, { issueRow: { id: "iss-1", labels: ["agent/courier-rebase"] } });
      const result = await backfillPrFixClaimant(client, {
        id: "item-1", repo: "org/repo", issue: 7, author: "bot", claimant: null, fixType: "OTHER",
      });
      expect(result).toEqual({ claimant: null, claimantSource: null });
      expect(client.row.claimant).toBeNull();
    } finally {
      delete process.env.DISPATCH_REBASE_AGENTS;
    }
  });

  it("materialization and operator requeue also skip a rebase-executor claimant on non-REBASE rows", async () => {
    process.env.DISPATCH_REBASE_AGENTS = "courier-rebase";
    try {
      const { item } = await createLinkedPrFixItem(makeClient(null, { issueRow: { id: "iss-1", labels: ["agent/courier-rebase"] } }), {
        repo: "org/repo",
        pr: 99,
        issue: 7,
        lane: "NORMAL",
        reason: "linked follow-up",
        feedback: ["r"],
        evidenceKey: "linked-health:7:x",
      });
      expect(item.claimant).toBeNull();
      expect(item.claimantSource).toBe("missing");

      const row = makeQueueRow({ status: "BLOCKED", lane: "NEEDS_HUMAN", issue: 7, claimant: null, claimantSource: "missing" });
      const client = makeClient(row, { issueRow: { id: "iss-1", labels: ["agent/courier-rebase"] } });
      await requeuePrFixItem(client, { repo: "org/repo", pr: 42 });
      expect(client.row.claimant).toBeNull();
      // The excluded observation is unresolved: requeue writes nothing, so
      // the row's failure state stays exactly as it was (no churn write).
      expect(client.row.claimantSource).toBe("missing");
    } finally {
      delete process.env.DISPATCH_REBASE_AGENTS;
    }
  });

  it("lists a human-owned row with humanOwned=true for the operator queue", async () => {
    process.env.DISPATCH_PR_FIX_AGENTS = "courier-x";
    try {
      const human = makeQueueRow({ claimant: "smurf", claimantSource: "agent-label" });
      const client = withListSurface(makeClient(human));
      const [listed] = await listQueuedPrFixItems(client, {});
      expect(listed.humanOwned).toBe(true);

      const worker = makeQueueRow({ claimant: "courier-x", claimantSource: "agent-label" });
      const workerClient = withListSurface(makeClient(worker));
      const [workerListed] = await listQueuedPrFixItems(workerClient, {});
      expect(workerListed.humanOwned).toBe(false);

      // The owner-label and pr-author provenance classes classify too.
      const owner = makeQueueRow({ claimant: "smurf", claimantSource: "owner-label" });
      const [ownerListed] = await listQueuedPrFixItems(withListSurface(makeClient(owner)), {});
      expect(ownerListed.humanOwned).toBe(true);
      const author = makeQueueRow({ claimant: "smurf", claimantSource: "pr-author" });
      const [authorListed] = await listQueuedPrFixItems(withListSurface(makeClient(author)), {});
      expect(authorListed.humanOwned).toBe(true);
      // A lease-provenance identity is authenticated — never human-owned.
      const lease = makeQueueRow({ claimant: "not-a-declared-worker", claimantSource: "lease" });
      const [leaseListed] = await listQueuedPrFixItems(withListSurface(makeClient(lease)), {});
      expect(leaseListed.humanOwned).toBe(false);
    } finally {
      delete process.env.DISPATCH_PR_FIX_AGENTS;
    }
  });

  it("surfaces humanOwned=false for every row while the worker identity space is undeclared", async () => {
    const human = makeQueueRow({ claimant: "smurf", claimantSource: "agent-label" });
    const client = withListSurface(makeClient(human));
    const [listed] = await listQueuedPrFixItems(client, {});
    expect(listed.humanOwned).toBe(false);
  });

  it("lists a persisted-ambiguous row with claimantAmbiguous=true (#1623)", async () => {
    const ambiguous = makeQueueRow({ claimant: null, claimantSource: "ambiguous" });
    const [listedAmbiguous] = await listQueuedPrFixItems(withListSurface(makeClient(ambiguous)), {});
    expect(listedAmbiguous.claimantAmbiguous).toBe(true);

    // Resolved, missing, and legacy failure states are never flagged: only
    // the ambiguous provenance the gate refuses without a recoverable reason.
    const resolved = makeQueueRow({ claimant: "courier-x", claimantSource: "lease" });
    const [listedResolved] = await listQueuedPrFixItems(withListSurface(makeClient(resolved)), {});
    expect(listedResolved.claimantAmbiguous).toBe(false);

    const missing = makeQueueRow({ claimant: null, claimantSource: "missing" });
    const [listedMissing] = await listQueuedPrFixItems(withListSurface(makeClient(missing)), {});
    expect(listedMissing.claimantAmbiguous).toBe(false);

    const legacy = makeQueueRow({ claimant: null, claimantSource: null });
    const [listedLegacy] = await listQueuedPrFixItems(withListSurface(makeClient(legacy)), {});
    expect(listedLegacy.claimantAmbiguous).toBe(false);
  });
});

describe("enqueuePrFixItem claimant capture (#1569)", () => {
  it("records the live lease holder on a brand-new row", async () => {
    const client = makeClient(null, { issueRow: { id: "iss-1", labels: [] }, leaseAgent: "courier-x" });
    await enqueuePrFixItem(client, { ...ENQUEUE_INPUT, issue: 7 });
    expect(client.row.claimant).toBe("courier-x");
    expect(client.row.claimantSource).toBe("lease");
  });

  it("records the single agent label, and the failure states on conflict or absence", async () => {
    const labeled = makeClient(null, { issueRow: { id: "iss-1", labels: ["agent/courier-x", "status/ready"] } });
    await enqueuePrFixItem(labeled, { ...ENQUEUE_INPUT, issue: 7 });
    expect(labeled.row.claimant).toBe("courier-x");
    expect(labeled.row.claimantSource).toBe("agent-label");

    const conflicting = makeClient(null, { issueRow: { id: "iss-1", labels: ["agent/one", "agent/two"] } });
    await enqueuePrFixItem(conflicting, { ...ENQUEUE_INPUT, issue: 7 });
    expect(conflicting.row.claimant).toBeNull();
    expect(conflicting.row.claimantSource).toBe("ambiguous");

    const bare = makeClient(null, { issueRow: { id: "iss-1", labels: ["status/ready"] } });
    await enqueuePrFixItem(bare, { ...ENQUEUE_INPUT, issue: 7 });
    expect(bare.row.claimantSource).toBe("missing");
  });

  it("falls back to the PR author only when no linked issue is present", async () => {
    const client = makeClient(null);
    await enqueuePrFixItem(client, { ...ENQUEUE_INPUT, author: "octocat" });
    expect(client.row.claimant).toBe("octocat");
    expect(client.row.claimantSource).toBe("pr-author");
  });

  it("backfills a legacy row on re-ingestion while the claimant is still NULL", async () => {
    const legacy = makeQueueRow({ claimant: null, claimantSource: null });
    const backfillClient = makeClient(legacy, { issueRow: { id: "iss-1", labels: ["agent/courier-x"] } });
    await enqueuePrFixItem(backfillClient, { ...ENQUEUE_INPUT, issue: 7 });
    expect(backfillClient.row.claimant).toBe("courier-x");
    expect(backfillClient.row.claimantSource).toBe("agent-label");
  });

  it("never clears or transfers a recorded claimant, even on a conflicting or failed re-observation", async () => {
    // The recovery race this guards: the periodic re-ingestion loop reads the
    // row while claimant is NULL, an operator stamp commits in the gap, and
    // the ingestion write lands with a DIFFERENT (or failure-state) value.
    const stamped = makeQueueRow({ claimant: "operator-owner", claimantSource: "operator" });
    const conflicting = makeClient(stamped, { issueRow: { id: "iss-1", labels: ["agent/someone-else"] } });
    await enqueuePrFixItem(conflicting, { ...ENQUEUE_INPUT, issue: 7 });
    expect(conflicting.row.claimant).toBe("operator-owner");
    expect(conflicting.row.claimantSource).toBe("operator");

    const failureState = makeClient(makeQueueRow({ claimant: "operator-owner", claimantSource: "operator" }), {
      issueRow: { id: "iss-1", labels: [] },
    });
    await enqueuePrFixItem(failureState, { ...ENQUEUE_INPUT, issue: 7 });
    expect(failureState.row.claimant).toBe("operator-owner");
    expect(failureState.row.claimantSource).toBe("operator");
  });

  it("leaves an existing unresolved row untouched on an unresolved observation (no churn, no stored failure state)", async () => {
    const legacy = makeQueueRow({ claimant: null, claimantSource: null });
    const client = makeClient(legacy, { issueRow: { id: "iss-1", labels: [] } });
    await enqueuePrFixItem(client, { ...ENQUEUE_INPUT, issue: 7 });
    expect(client.row.claimant).toBeNull();
    expect(client.row.claimantSource).toBeNull();
  });
});

describe("createLinkedPrFixItem claimant capture (#1569)", () => {
  it("resolves the linked issue's claimant at materialization", async () => {
    const client = makeClient(null, { issueRow: { id: "iss-1", labels: ["agent/courier-x"] } });
    const { item, created } = await createLinkedPrFixItem(client, {
      repo: "Org/Repo",
      pr: 99,
      issue: 7,
      lane: "NORMAL",
      reason: "linked follow-up",
      feedback: ["r"],
      evidenceKey: "linked-health:7:x",
    });
    expect(created).toBe(true);
    expect(item.claimant).toBe("courier-x");
    expect(item.claimantSource).toBe("agent-label");
  });

  it("records the failure state when the parent has no ownership evidence", async () => {
    const client = makeClient(null, { issueRow: { id: "iss-1", labels: [] } });
    const { item } = await createLinkedPrFixItem(client, {
      repo: "org/repo",
      pr: 99,
      issue: 7,
      lane: "NORMAL",
      reason: "linked follow-up",
      feedback: ["r"],
      evidenceKey: "linked-health:7:x",
    });
    expect(item.claimant).toBeNull();
    expect(item.claimantSource).toBe("missing");
  });

  it("records nothing when the claimant read fails, leaving the row legacy rather than storing a guess", async () => {
    const client = makeClient(null, { issueThrows: true });
    const { item } = await createLinkedPrFixItem(client, {
      repo: "org/repo",
      pr: 99,
      issue: 7,
      lane: "NORMAL",
      reason: "linked follow-up",
      feedback: ["r"],
      evidenceKey: "linked-health:7:x",
    });
    expect(item.claimant).toBeNull();
    expect(item.claimantSource).toBeNull();
  });
});

describe("requeuePrFixItem claimant recovery (#1569)", () => {
  it("re-resolves an unresolved claimant on operator requeue", async () => {
    const row = makeQueueRow({ status: "BLOCKED", lane: "NEEDS_HUMAN", issue: 7, claimant: null, claimantSource: "missing" });
    const client = makeClient(row, { issueRow: { id: "iss-1", labels: ["agent/courier-x"] } });
    await requeuePrFixItem(client, { repo: "org/repo", pr: 42 });
    expect(client.row.claimant).toBe("courier-x");
    expect(client.row.claimantSource).toBe("agent-label");
  });

  it("never re-derives or transfers a recorded claimant", async () => {
    const row = makeQueueRow({ status: "BLOCKED", lane: "NEEDS_HUMAN", claimant: "original-owner", claimantSource: "agent-label" });
    const client = makeClient(row, { leaseAgent: "someone-else" });
    await requeuePrFixItem(client, { repo: "org/repo", pr: 42 });
    expect(client.row.claimant).toBe("original-owner");
    expect(client.row.claimantSource).toBe("agent-label");
  });
});

describe("backfillPrFixClaimant (#1569)", () => {
  it("writes only when the claimant resolved, pinned on claimant IS NULL", async () => {
    const row = makeQueueRow({ claimant: null });
    const client = makeClient(row, { issueRow: { id: "iss-1", labels: ["agent/courier-x"] } });
    const result = await backfillPrFixClaimant(client, { id: "item-1", repo: "org/repo", issue: 7, author: "bot", claimant: null });
    expect(result).toEqual({ claimant: "courier-x", claimantSource: "agent-label" });
    expect(client.row.claimant).toBe("courier-x");

    const unresolvedClient = makeClient(makeQueueRow({ claimant: null }), { issueRow: { id: "iss-1", labels: [] } });
    const unresolved = await backfillPrFixClaimant(unresolvedClient, { id: "item-1", repo: "org/repo", issue: 7, author: null, claimant: null });
    expect(unresolved.claimant).toBeNull();
    expect(unresolvedClient.row.claimantSource).toBeNull(); // no churn write
  });

  it("audits a successful backfill with a parseable claimant-write entry", async () => {
    const { parseClaimantWriteNote, parseClaimantWriteNextPair } = await import("./pr-fix-queue/handout-ownership");
    const row = makeQueueRow({ claimant: null });
    const client = makeClient(row, { issueRow: { id: "iss-1", labels: ["agent/courier-x"] } });
    const result = await backfillPrFixClaimant(client, { id: "item-1", repo: "org/repo", issue: 7, author: "bot", claimant: null });
    expect(result).toEqual({ claimant: "courier-x", claimantSource: "agent-label" });
    expect(client.history).toHaveLength(1);
    expect(parseClaimantWriteNote(client.history[0].note)).toEqual({ previousClaimant: null, previousSource: null });
    expect(parseClaimantWriteNextPair(client.history[0].note)).toEqual({ claimant: "courier-x", claimantSource: "agent-label" });
  });

  it("writes on a tx client without $transaction (in-transaction hand-out call)", async () => {
    const row = makeQueueRow({ claimant: null });
    const client = makeClient(row, { issueRow: { id: "iss-1", labels: ["agent/courier-x"] } });
    delete (client as any).$transaction;
    const result = await backfillPrFixClaimant(client, { id: "item-1", repo: "org/repo", issue: 7, author: "bot", claimant: null });
    expect(result).toEqual({ claimant: "courier-x", claimantSource: "agent-label" });
    expect(client.row.claimant).toBe("courier-x");
    expect(client.history).toHaveLength(1);
  });

  it("a recorded claimant short-circuits: no facts read, no write", async () => {
    const row = makeQueueRow({ claimant: "original-owner", claimantSource: "agent-label" });
    const client = makeClient(row, { issueThrows: true });
    const result = await backfillPrFixClaimant(client, { id: "item-1", repo: "org/repo", issue: 7, author: null, claimant: "original-owner" });
    expect(result.claimant).toBe("original-owner");
    expect(client.row).toEqual(row);
  });

  it("echoes the persisted claimant when the pinned write loses a concurrent race (#1569 review)", async () => {
    const row = makeQueueRow({ claimant: null });
    const client = makeClient(row, { issueRow: { id: "iss-1", labels: ["agent/courier-x"] } });
    // A concurrent operator stamp commits while the facts read runs, so the
    // subsequent `claimant IS NULL` write matches zero rows.
    const originalFindFirst = client.issue.findFirst;
    client.issue.findFirst = async (args: any) => {
      client.row.claimant = "operator-stamp";
      client.row.claimantSource = "operator";
      return originalFindFirst(args);
    };
    const result = await backfillPrFixClaimant(client, { id: "item-1", repo: "org/repo", issue: 7, author: "bot", claimant: null });
    expect(result).toEqual({ claimant: "operator-stamp", claimantSource: "operator" });
    expect(client.row.claimant).toBe("operator-stamp");
  });

  it("fails closed on a failed write: an unpersisted resolution is never reported", async () => {
    const row = makeQueueRow({ claimant: null });
    const client = makeClient(row, { issueRow: { id: "iss-1", labels: ["agent/courier-x"] } });
    client.prFixQueueItem.updateMany = async () => {
      throw new Error("db down");
    };
    const result = await backfillPrFixClaimant(client, { id: "item-1", repo: "org/repo", issue: 7, author: "bot", claimant: null });
    expect(result).toEqual({ claimant: null, claimantSource: null });
    expect(client.row.claimant).toBeNull();
  });
});

describe("#1838/#1844: durable ownership survives claim release", () => {
  const prUrl42 = "https://github.com/org/repo/pull/42";

  it("records the work-record claimant at ingestion when live assignment evidence is gone", async () => {
    // The incident shape: Courier published a PR, the issue claim was
    // released (labels gone, lease gone), and the follow-up row is ingested
    // afterwards. The durable work record still ties the publisher to THIS PR.
    const client = makeClient(null, {
      issueRow: { id: "iss-1", labels: ["status/in-review"] },
      leaseAgent: null,
      leaseRecords: [{ agentName: "courier-x", prUrl: prUrl42 }],
    });
    await enqueuePrFixItem(client, { ...ENQUEUE_INPUT, issue: 7 });
    expect(client.row.claimant).toBe("courier-x");
    expect(client.row.claimantSource).toBe("work-record");
  });

  it("records an honest missing for an observation-only row at ingestion (#1844 re-review)", async () => {
    // The production shape of the #1838 stranding: no lease or AgentWork row
    // carries the PR association (Lease.prUrl is only stamped by the
    // operator-reassign carry-over, AgentWork.prUrl is never written), so an
    // execution observation is the only record carrying the PR tie. But
    // observations are telemetry without ownership authority, so the row
    // records the honest missing state and the operator assignment is the
    // recovery path — not a fabricated claimant.
    const client = makeClient(null, {
      issueRow: { id: "iss-1", labels: ["status/in-review"] },
      leaseAgent: null,
      executionRecords: [{ agentName: "courier-x", workRefUrl: prUrl42 }],
    });
    await enqueuePrFixItem(client, { ...ENQUEUE_INPUT, issue: 7 });
    expect(client.row.claimant).toBeNull();
    expect(client.row.claimantSource).toBe("missing");
  });

  it("keeps live evidence ahead of the durable fallback at ingestion", async () => {
    const client = makeClient(null, {
      issueRow: { id: "iss-1", labels: ["agent/courier-y"] },
      leaseAgent: null,
      leaseRecords: [{ agentName: "courier-x", prUrl: prUrl42 }],
    });
    await enqueuePrFixItem(client, { ...ENQUEUE_INPUT, issue: 7 });
    expect(client.row.claimant).toBe("courier-y");
    expect(client.row.claimantSource).toBe("agent-label");
  });

  it("never fabricates ownership from uncorrelated claim history (#1844)", async () => {
    // A later unrelated claim (or a human board claim) names whoever claimed
    // the ISSUE — with no work record tied to THIS PR the row records the
    // honest missing state instead of an invented historical claimant.
    const client = makeClient(null, {
      issueRow: { id: "iss-1", labels: [] },
      leaseAgent: null,
      claimHistory: [{ agentName: "courier-a" }, { agentName: "human-board-claim" }],
    });
    await enqueuePrFixItem(client, { ...ENQUEUE_INPUT, issue: 7 });
    expect(client.row.claimant).toBeNull();
    expect(client.row.claimantSource).toBe("missing");
  });

  it("ignores a work record tied to a different PR at ingestion (#1844)", async () => {
    const client = makeClient(null, {
      issueRow: { id: "iss-1", labels: [] },
      leaseAgent: null,
      leaseRecords: [{ agentName: "courier-x", prUrl: "https://github.com/org/repo/pull/996" }],
    });
    await enqueuePrFixItem(client, { ...ENQUEUE_INPUT, issue: 7 });
    expect(client.row.claimant).toBeNull();
    expect(client.row.claimantSource).toBe("missing");
  });

  it("recovers an orphaned row from its PR's work record on first issuance contact", async () => {
    const row = makeQueueRow({ issue: 7, claimant: null, claimantSource: "missing" });
    const client = makeClient(row, {
      issueRow: { id: "iss-1", labels: [] },
      leaseAgent: null,
      leaseRecords: [{ agentName: "courier-x", prUrl: prUrl42 }],
    });
    const result = await backfillPrFixClaimant(client, {
      id: "item-1", repo: "org/repo", pr: 42, issue: 7, author: "bot", claimant: null, claimantSource: "missing",
    });
    expect(result).toEqual({ claimant: "courier-x", claimantSource: "work-record" });
    expect(client.row.claimant).toBe("courier-x");
    expect(client.row.claimantSource).toBe("work-record");
    // The recovered row authorizes the hand-out in every mode.
    for (const mode of ["enforce", "audit", "off"] as const) {
      expect(
        evaluatePrFixHandoutOwnership(
          { repo: "org/repo", pr: 42, claimant: "courier-x", claimantSource: "work-record", lane: "NORMAL" },
          mode,
          new Set(),
        ).decision,
      ).toBe("eligible");
    }
  });

  it("does not backfill an orphaned row from an execution observation (#1844 re-review)", async () => {
    // The orphan's only PR-tied evidence is an execution observation —
    // telemetry, not ownership authority. The backfill resolves nothing, the
    // row stays unresolved, and the issuance gate still refuses: the explicit
    // operator assignment is the recovery path.
    const row = makeQueueRow({ issue: 7, claimant: null, claimantSource: "missing" });
    const client = makeClient(row, {
      issueRow: { id: "iss-1", labels: [] },
      leaseAgent: null,
      executionRecords: [{ agentName: "courier-x", workRefUrl: prUrl42 }],
    });
    const result = await backfillPrFixClaimant(client, {
      id: "item-1", repo: "org/repo", pr: 42, issue: 7, author: "bot", claimant: null, claimantSource: "missing",
    });
    expect(result).toEqual({ claimant: null, claimantSource: null });
    expect(client.row.claimant).toBeNull();
    expect(client.row.claimantSource).toBe("missing");
    // The unresolved row authorizes no hand-out in any mode.
    for (const mode of ["enforce", "audit", "off"] as const) {
      expect(
        evaluatePrFixHandoutOwnership(
          { repo: "org/repo", pr: 42, claimant: null, claimantSource: "missing", lane: "NORMAL" },
          mode,
          new Set(),
        ).decision,
      ).toBe("refuse");
    }
  });

  it("re-resolves an unresolved claimant from its PR's work record on operator requeue", async () => {
    const row = makeQueueRow({ status: "BLOCKED", lane: "NEEDS_HUMAN", issue: 7, claimant: null, claimantSource: "missing" });
    const client = makeClient(row, {
      issueRow: { id: "iss-1", labels: [] },
      leaseAgent: null,
      leaseRecords: [{ agentName: "courier-x", prUrl: prUrl42 }],
    });
    await requeuePrFixItem(client, { repo: "org/repo", pr: 42 });
    expect(client.row.claimant).toBe("courier-x");
    expect(client.row.claimantSource).toBe("work-record");
  });

  it("never re-derives a recorded work-record claimant on requeue", async () => {
    const row = makeQueueRow({
      status: "BLOCKED", lane: "NEEDS_HUMAN", issue: 7,
      claimant: "courier-x", claimantSource: "work-record",
    });
    const client = makeClient(row, {
      issueRow: { id: "iss-1", labels: [] },
      leaseAgent: null,
      leaseRecords: [{ agentName: "someone-else", prUrl: prUrl42 }],
    });
    await requeuePrFixItem(client, { repo: "org/repo", pr: 42 });
    expect(client.row.claimant).toBe("courier-x");
    expect(client.row.claimantSource).toBe("work-record");
  });

  it("classifies a work-record identity as an authenticated worker, never human-owned (#1615 arms)", () => {
    // The work record is written by an authenticated claim/start act, so it
    // is a worker identity by construction: even outside the declared worker
    // space it never takes the human-owned classification.
    const workers = new Set(["courier-x"]);
    const outside = { repo: "org/repo", pr: 1, claimant: "smurf", claimantSource: "work-record", lane: "NORMAL" };
    expect(evaluatePrFixHandoutOwnership(outside, "enforce", workers)).toEqual(
      expect.objectContaining({ decision: "eligible", refusal: null }),
    );
  });

  it("lists a work-record row as not human-owned even for an identity outside the worker space", async () => {
    process.env.DISPATCH_PR_FIX_AGENTS = "courier-x";
    try {
      const row = makeQueueRow({ claimant: "smurf", claimantSource: "work-record" });
      const [listed] = await listQueuedPrFixItems(withListSurface(makeClient(row)), {});
      expect(listed.humanOwned).toBe(false);
    } finally {
      delete process.env.DISPATCH_PR_FIX_AGENTS;
    }
  });

  it("drives the #1838 lifecycle: publication, invalidation, repeated sync, hand-out, and ack (#1844 re-review)", async () => {
    // Courier published PR 42 on issue #7: the durable evidence is the Lease
    // work record (the operator-reassign carry-over stamp tying courier-x to
    // THIS PR). The queue-side claim was label-derived and the lease already
    // expired by publication time. An execution observation from a DIFFERENT
    // identity (courier-z) is present in the store and must be ignored — it is
    // telemetry, not ownership authority, and must not contaminate the
    // evidence set into ambiguity.
    const facts = {
      issueRow: { id: "iss-7", labels: ["status/in-review", "agent/courier-x"] },
      leaseAgent: null as string | null,
      leaseRecords: [{ agentName: "courier-x", prUrl: prUrl42 }],
      executionRecords: [{ agentName: "courier-z", workRefUrl: prUrl42 }],
    };
    const client = withClaimantScanSurface(makeClient(null, facts));

    // Sync pass 1 — the followup-pr row is ingested with live label evidence.
    await enqueuePrFixItem(client, { ...ENQUEUE_INPUT, issue: 7 });
    expect(client.row.claimant).toBe("courier-x");
    expect(client.row.claimantSource).toBe("agent-label");

    // The incident: the claim was released and the webhook drops agent/courier-x.
    facts.issueRow.labels = ["status/in-review"];

    // #1695 invalidation clears the agent-label-derived claimant — the exact
    // stranding the durable work-record fallback exists to heal.
    const invalidated = await invalidateStaleAgentLabelClaimants(client, {
      repo: "org/repo",
      issue: 7,
      labelsAfter: ["status/in-review"],
    });
    expect(invalidated.invalidated).toBe(1);
    expect(client.row.claimant).toBeNull();
    expect(client.row.claimantSource).toBeNull();
    expect(client.row.status).toBe("QUEUED");

    // Issuance contact — the hand-out backfill re-resolves from the PR's
    // durable work record (the execution observation is ignored).
    const recovered = await backfillPrFixClaimant(client, {
      id: client.row.id, repo: "org/repo", pr: 42, issue: 7, author: "bot",
      claimant: null, claimantSource: null,
    });
    expect(recovered).toEqual({ claimant: "courier-x", claimantSource: "work-record" });

    // Repeated sync/reconcile passes stay inert: re-ingestion, the agent-label
    // sweep (work-record provenance is outside its scope), and a short-
    // circuiting backfill — the identity never churns and the row never re-strands.
    for (let pass = 0; pass < 2; pass += 1) {
      await enqueuePrFixItem(client, { ...ENQUEUE_INPUT, issue: 7 });
      expect(
        (await invalidateStaleAgentLabelClaimants(client, {
          repo: "org/repo",
          issue: 7,
          labelsAfter: ["status/in-review"],
        })).invalidated,
      ).toBe(0);
      expect(
        await backfillPrFixClaimant(client, {
          id: client.row.id, repo: "org/repo", pr: 42, issue: 7, author: "bot",
          claimant: client.row.claimant, claimantSource: client.row.claimantSource,
        }),
      ).toEqual({ claimant: "courier-x", claimantSource: "work-record" });
      expect(client.row.status).toBe("QUEUED");
    }

    // Hand-out — the recovered row authorizes the gate in every mode, and the
    // queue projection carries the versioned evidence the executor consumes.
    for (const mode of ["enforce", "audit", "off"] as const) {
      expect(evaluatePrFixHandoutOwnership(client.row, mode, new Set(["courier-x"])).decision).toBe("eligible");
    }
    const handedOut = toAgentQueuePrFixItem(client.row);
    expect(handedOut.claimant).toBe("courier-x");
    expect(handedOut.ownership).toMatchObject({
      contract: 1,
      originalClaimant: "courier-x",
      provenance: "work-record",
    });

    // Acknowledgment — the next-task route's stamp (dispatchedGeneration/
    // dispatchedAt + the agent's hand-out token) lets the executor's ack land
    // and pin the generation (#1211). This ack is the Dispatch-side gate the
    // upstream executor.start (Courier CoderRun) waits on.
    const generation = client.row.generation;
    client.row = {
      ...client.row,
      dispatchedGeneration: generation,
      dispatchedAt: new Date().toISOString(),
      agentHandouts: [agentHandoutToken("courier-x", generation)],
    };
    expect(
      await ackPrFixHandout(client, { repo: "org/repo", pr: 42, agentName: "courier-x", generation }),
    ).toMatchObject({ acknowledged: true });
    expect(client.row.handoutAcks).toContain(agentHandoutToken("courier-x", generation));
    expect(
      await ackPrFixHandout(client, { repo: "org/repo", pr: 42, agentName: "courier-x", generation }),
    ).toMatchObject({ acknowledged: false, reason: "already-acknowledged" });

    // A later unrelated claim can never transfer the recorded ownership.
    facts.leaseAgent = "courier-z";
    facts.issueRow.labels = ["status/in-review", "agent/courier-z"];
    await enqueuePrFixItem(client, { ...ENQUEUE_INPUT, issue: 7, evidenceKey: "review:org/repo#42:2" });
    expect(client.row.claimant).toBe("courier-x");
    expect(client.row.claimantSource).toBe("work-record");
  });
});

describe("#1844: wrong-parent repair on re-ingestion", () => {
  it("corrects a demonstrated wrong parent and backfills the claimant from the corrected issue", async () => {
    // The incident shape: the row was ingested against the wrong parent
    // (Courier #1070 recorded 996); the corrected extraction now demonstrates
    // 994. Re-ingestion repairs the issue column and — the claimant still
    // NULL — backfills from the CORRECTED issue's evidence, not the wrong one.
    const row = makeQueueRow({ issue: 996, claimant: null, claimantSource: "missing" });
    const client = makeClient(row, {
      issueRow: { id: "iss-994", labels: ["agent/courier-x"] },
      leaseAgent: null,
    });
    await enqueuePrFixItem(client, { ...ENQUEUE_INPUT, issue: 994 });
    expect(client.row.issue).toBe(994);
    expect(client.row.claimant).toBe("courier-x");
    expect(client.row.claimantSource).toBe("agent-label");
  });

  it("keeps a recorded claimant when the parent is corrected — no blind clears (#1569 fence)", async () => {
    const row = makeQueueRow({ issue: 996, claimant: "courier-old", claimantSource: "agent-label" });
    const client = makeClient(row, {
      issueRow: { id: "iss-994", labels: ["agent/courier-new"] },
      leaseAgent: null,
    });
    await enqueuePrFixItem(client, { ...ENQUEUE_INPUT, issue: 994 });
    expect(client.row.issue).toBe(994);
    expect(client.row.claimant).toBe("courier-old");
    expect(client.row.claimantSource).toBe("agent-label");
  });

  it("does not clear or invent a parent when the corrected extraction is null (standalone shape)", async () => {
    // A standalone maintenance PR (Renovate shape) has no authoritative
    // parent: re-ingestion with issue null must neither invent one nor
    // blind-clear a recorded association — the operator's explicit
    // requeue/stamp is the recovery path.
    const row = makeQueueRow({ issue: 751, claimant: null, claimantSource: "missing" });
    const client = makeClient(row, {});
    await enqueuePrFixItem(client, { ...ENQUEUE_INPUT, issue: null });
    expect(client.row.issue).toBe(751);
  });
});

describe("setPrFixClaimant (#1569)", () => {
  it("stamps the operator provenance and records history", async () => {
    const client = makeClient(makeQueueRow({ claimant: null, claimantSource: "ambiguous" }));
    const result = await setPrFixClaimant(client, { repo: "Org/Repo", pr: 42, claimant: " external-claimant " });
    expect(result.updated).toBe(true);
    expect(client.row.claimant).toBe("external-claimant");
    expect(client.row.claimantSource).toBe("operator");
    expect(client.history.some((h: any) => String(h.note).includes("#1569 operator claimant stamp"))).toBe(true);
  });

  it("returns updated=false for an unknown row without writing", async () => {
    const client = makeClient(null);
    const result = await setPrFixClaimant(client, { repo: "org/repo", pr: 42, claimant: "x" });
    expect(result.updated).toBe(false);
    expect(result.reason).toBe("not_found");
    expect(client.history).toHaveLength(0);
  });

  it("refuses to transfer an already-recorded claimant and writes nothing (#1569)", async () => {
    const client = makeClient(makeQueueRow({ claimant: "original-owner", claimantSource: "lease" }));
    const result = await setPrFixClaimant(client, { repo: "org/repo", pr: 42, claimant: "usurper" });
    expect(result).toEqual({ updated: false, reason: "already_set" });
    expect(client.row.claimant).toBe("original-owner");
    expect(client.row.claimantSource).toBe("lease");
    expect(client.history).toHaveLength(0);
  });
});

describe("toAgentQueuePrFixItem ownership exposure (#1569)", () => {
  it("carries claimant, claimantSource, and the derived evidence additively", () => {
    const projected = toAgentQueuePrFixItem(makeQueueRow({ claimant: "courier-x", claimantSource: "lease", author: "bot", lane: "ESCALATED" }));
    expect(projected.claimant).toBe("courier-x");
    expect(projected.claimantSource).toBe("lease");
    expect(projected.ownership).toEqual({
      contract: 1,
      owningLane: "ESCALATED",
      originalClaimant: "courier-x",
      provenance: "lease",
      prAuthor: "bot",
    });
  });

  it("legacy rows expose null claimant with legacy provenance", () => {
    const projected = toAgentQueuePrFixItem(makeQueueRow({ author: null }));
    expect(projected.claimant).toBeNull();
    expect(projected.ownership.provenance).toBe("legacy");
  });
});
