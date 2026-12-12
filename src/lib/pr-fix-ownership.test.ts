/**
 * #1569: PR-fix ownership evidence contract.
 *
 * Unit coverage for the claimant resolution ladder (lease > agent-label >
 * owner-label > work-record durable fallback > pr-author), its failure
 * states (missing / ambiguous / legacy), the versioned evidence derivation,
 * and the fail-closed hand-out predicate.
 */
import { describe, expect, it } from "vitest";
import {
  claimantSourceValue,
  type ClaimantFactsClient,
  ingestionClaimantPatch,
  ownershipAuthorizesHandout,
  PR_FIX_OWNERSHIP_CONTRACT_VERSION,
  prFixOwnershipEvidence,
  resolveClaimantFromIssueFacts,
  resolveIngestionClaimant,
  resolvePrFixClaimantFacts,
  splitClaimantLabels,
} from "./pr-fix-ownership";

function fakeFactsClient(opts: {
  issue?: { id: string; labels: string[] } | null;
  lease?: { agentName: string } | null;
  /** Durable lease work records (any lease state) for the PR-correlated fallback. */
  leaseRecords?: { agentName: string | null; prUrl: string | null }[];
  /** Durable AgentWork run/report records for the PR-correlated fallback. */
  agentWorkRecords?: { agentName: string | null; prUrl: string | null }[];
  /** AgentExecution execution observations for the PR-correlated fallback. */
  executionRecords?: { agentName: string | null; workRefUrl: string | null }[];
  /** Issue claim history — the resolver must NEVER consult it (#1844). */
  claimHistory?: { agentName: string | null }[];
  throw?: string;
  throwWorkRecords?: string;
  throwExecutions?: string;
}): {
  client: ClaimantFactsClient;
  leaseWhere: { issueId: string | null; expiredAt: { gt: Date } | null };
  workRecords: { reads: number };
  executionReads: { reads: number; wheres: unknown[] };
} {
  const leaseWhere: { issueId: string | null; expiredAt: { gt: Date } | null } = { issueId: null, expiredAt: null };
  const workRecords = { reads: 0 };
  const executionReads = { reads: 0, wheres: [] as unknown[] };
  if (opts.throw !== undefined) {
    const fail = () => {
      throw new Error(opts.throw);
    };
    return { client: { issue: { findFirst: fail }, lease: { findFirst: fail } }, leaseWhere, workRecords, executionReads };
  }
  const client: ClaimantFactsClient = {};
  if (opts.issue !== undefined) {
    client.issue = { findFirst: async () => opts.issue };
  }
  if (opts.lease !== undefined || opts.leaseRecords !== undefined) {
    client.lease = {
      findFirst: (query: { where: { issueId: string; expiredAt: { gt: Date } } }) => {
        leaseWhere.issueId = query.where.issueId;
        leaseWhere.expiredAt = query.where.expiredAt;
        return Promise.resolve(opts.lease);
      },
      findMany: () => {
        workRecords.reads += 1;
        if (opts.throwWorkRecords !== undefined) throw new Error(opts.throwWorkRecords);
        return Promise.resolve(opts.leaseRecords ?? []);
      },
    };
  }
  if (opts.agentWorkRecords !== undefined || opts.throwWorkRecords !== undefined) {
    client.agentWork = {
      findMany: () => {
        workRecords.reads += 1;
        if (opts.throwWorkRecords !== undefined) throw new Error(opts.throwWorkRecords);
        return Promise.resolve(opts.agentWorkRecords ?? []);
      },
    };
  }
  if (opts.executionRecords !== undefined || opts.throwExecutions !== undefined) {
    client.agentExecution = {
      findMany: (query: { where?: unknown }) => {
        executionReads.reads += 1;
        executionReads.wheres.push(query.where);
        if (opts.throwExecutions !== undefined) throw new Error(opts.throwExecutions);
        return Promise.resolve(opts.executionRecords ?? []);
      },
    };
  }
  if (opts.claimHistory !== undefined) {
    // The resolver has no claim-history surface (#1844); the fake carries one
    // anyway so a regression that consults it is observable. Typed loosely
    // because the interface deliberately does not include it.
    (client as any).issueLifecycleEvent = {
      findFirst: async () => {
        const named = (opts.claimHistory ?? []).filter((claim) => claim.agentName !== null);
        return named[0] ? { agentName: named[0].agentName } : null;
      },
    };
  }
  return { client, leaseWhere, workRecords, executionReads };
}

describe("resolveClaimantFromIssueFacts", () => {
  it("resolves the lease holder when the live lease and a single agent label agree", () => {
    expect(
      resolveClaimantFromIssueFacts({ leaseAgent: "alpha", agentLabelNames: ["alpha"], ownerLabelNames: [] }),
    ).toEqual({ state: "resolved", claimant: "alpha", source: "lease" });
  });

  it("parks as ambiguous when the live lease names a different agent than the label", () => {
    expect(
      resolveClaimantFromIssueFacts({ leaseAgent: "alpha", agentLabelNames: ["beta"], ownerLabelNames: [] }),
    ).toEqual({ state: "ambiguous" });
  });

  it("does not create ambiguity from duplicate labels naming the same agent", () => {
    expect(
      resolveClaimantFromIssueFacts({ leaseAgent: "alpha", agentLabelNames: ["alpha", "alpha"], ownerLabelNames: [] }),
    ).toEqual({ state: "resolved", claimant: "alpha", source: "lease" });
  });

  it("resolves a live lease alone with no labels", () => {
    expect(
      resolveClaimantFromIssueFacts({ leaseAgent: "alpha", agentLabelNames: [], ownerLabelNames: [] }),
    ).toEqual({ state: "resolved", claimant: "alpha", source: "lease" });
  });

  it("resolves a single distinct agent label without a lease", () => {
    expect(
      resolveClaimantFromIssueFacts({ leaseAgent: null, agentLabelNames: ["alpha", "alpha"], ownerLabelNames: [] }),
    ).toEqual({ state: "resolved", claimant: "alpha", source: "agent-label" });
  });

  it("parks as ambiguous for two distinct agent labels", () => {
    expect(
      resolveClaimantFromIssueFacts({ leaseAgent: null, agentLabelNames: ["alpha", "beta"], ownerLabelNames: [] }),
    ).toEqual({ state: "ambiguous" });
  });

  it("resolves a single distinct owner label when no lease or agent label exists", () => {
    expect(
      resolveClaimantFromIssueFacts({ leaseAgent: null, agentLabelNames: [], ownerLabelNames: ["alice"] }),
    ).toEqual({ state: "resolved", claimant: "alice", source: "owner-label" });
  });

  it("parks as ambiguous for two distinct owner labels", () => {
    expect(
      resolveClaimantFromIssueFacts({ leaseAgent: null, agentLabelNames: [], ownerLabelNames: ["alice", "bob"] }),
    ).toEqual({ state: "ambiguous" });
  });

  it("parks as ambiguous for conflicting owner labels even with a live lease", () => {
    expect(
      resolveClaimantFromIssueFacts({ leaseAgent: "alpha", agentLabelNames: [], ownerLabelNames: ["alice", "bob"] }),
    ).toEqual({ state: "ambiguous" });
  });

  it("parks as ambiguous for conflicting owner labels even with a single agent label", () => {
    expect(
      resolveClaimantFromIssueFacts({ leaseAgent: null, agentLabelNames: ["alpha"], ownerLabelNames: ["alice", "bob"] }),
    ).toEqual({ state: "ambiguous" });
  });

  it("resolves the lease with a lease and a single distinct owner label coexisting", () => {
    expect(
      resolveClaimantFromIssueFacts({ leaseAgent: "alpha", agentLabelNames: [], ownerLabelNames: ["alice"] }),
    ).toEqual({ state: "resolved", claimant: "alpha", source: "lease" });
  });

  it("returns missing when no source is present", () => {
    expect(
      resolveClaimantFromIssueFacts({ leaseAgent: null, agentLabelNames: [], ownerLabelNames: [] }),
    ).toEqual({ state: "missing" });
  });

  describe("#1615: excluded claimant names (rebase-executor pool)", () => {
    const excluded = new Set(["courier-rebase"]);

    it("skips an excluded agent label and falls through to missing", () => {
      expect(
        resolveClaimantFromIssueFacts(
          { leaseAgent: null, agentLabelNames: ["courier-rebase"], ownerLabelNames: [] },
          { excludeClaimantNames: excluded },
        ),
      ).toEqual({ state: "missing" });
    });

    it("skips an excluded name case-insensitively", () => {
      expect(
        resolveClaimantFromIssueFacts(
          { leaseAgent: null, agentLabelNames: ["Courier-Rebase"], ownerLabelNames: [] },
          { excludeClaimantNames: excluded },
        ),
      ).toEqual({ state: "missing" });
    });

    it("an excluded name falls through to a single owner label", () => {
      expect(
        resolveClaimantFromIssueFacts(
          { leaseAgent: null, agentLabelNames: ["courier-rebase"], ownerLabelNames: ["alice"] },
          { excludeClaimantNames: excluded },
        ),
      ).toEqual({ state: "resolved", claimant: "alice", source: "owner-label" });
    });

    it("an excluded agent label neither resolves nor manufactures ambiguity against the lease", () => {
      // Without the exclusion this is "ambiguous" (lease vs disagreeing
      // label); the excluded label is not ownership evidence, so the live
      // lease resolves alone.
      expect(
        resolveClaimantFromIssueFacts(
          { leaseAgent: "courier-local", agentLabelNames: ["courier-rebase"], ownerLabelNames: [] },
          { excludeClaimantNames: excluded },
        ),
      ).toEqual({ state: "resolved", claimant: "courier-local", source: "lease" });
    });

    it("a live lease HELD by an excluded name is treated as absent", () => {
      // The rebase executor is not a fix-work owner from ANY source: a lease
      // it holds on a non-REBASE item's issue must not resolve as the
      // claimant, because a recorded lease-provenance poison claimant has no
      // recovery path (the operator stamp pins on claimant IS NULL). The
      // exclusion keeps the row in the operator-recoverable "missing" state.
      expect(
        resolveClaimantFromIssueFacts(
          { leaseAgent: "courier-rebase", agentLabelNames: [], ownerLabelNames: [] },
          { excludeClaimantNames: excluded },
        ),
      ).toEqual({ state: "missing" });
      // And it falls through to the owner label when one exists.
      expect(
        resolveClaimantFromIssueFacts(
          { leaseAgent: "courier-rebase", agentLabelNames: [], ownerLabelNames: ["alice"] },
          { excludeClaimantNames: excluded },
        ),
      ).toEqual({ state: "resolved", claimant: "alice", source: "owner-label" });
    });

    it("leaves ordinary resolution untouched when no names are excluded", () => {
      expect(
        resolveClaimantFromIssueFacts(
          { leaseAgent: null, agentLabelNames: ["alpha"], ownerLabelNames: [] },
          { excludeClaimantNames: new Set() },
        ),
      ).toEqual({ state: "resolved", claimant: "alpha", source: "agent-label" });
      expect(
        resolveClaimantFromIssueFacts(
          { leaseAgent: null, agentLabelNames: ["alpha"], ownerLabelNames: [] },
          undefined,
        ),
      ).toEqual({ state: "resolved", claimant: "alpha", source: "agent-label" });
    });
  });

  it("treats a whitespace-only lease agent as absent", () => {
    expect(
      resolveClaimantFromIssueFacts({ leaseAgent: "   ", agentLabelNames: [], ownerLabelNames: ["alice"] }),
    ).toEqual({ state: "resolved", claimant: "alice", source: "owner-label" });
  });
});

describe("splitClaimantLabels", () => {
  it("extracts agent and owner names and ignores unrelated labels", () => {
    expect(
      splitClaimantLabels(["agent/alpha", "status/ready", "owner/alice", "priority/p1", "agent/ beta "]),
    ).toEqual({ agentLabelNames: ["alpha", "beta"], ownerLabelNames: ["alice"] });
  });

  it("drops agent/owner labels with empty names", () => {
    expect(splitClaimantLabels(["agent/", "agent/  ", "owner/"])).toEqual({
      agentLabelNames: [],
      ownerLabelNames: [],
    });
  });

  it("treats null and undefined as no labels", () => {
    expect(splitClaimantLabels(null)).toEqual({ agentLabelNames: [], ownerLabelNames: [] });
    expect(splitClaimantLabels(undefined)).toEqual({ agentLabelNames: [], ownerLabelNames: [] });
  });
});

describe("resolvePrFixClaimantFacts", () => {
  it("returns the definitive missing state when the issue row does not exist", async () => {
    const { client } = fakeFactsClient({ issue: null, lease: { agentName: "alpha" } });

    await expect(resolvePrFixClaimantFacts(client, "org/repo", 42)).resolves.toEqual({ state: "missing" });
  });

  it("combines the live lease with the issue's labels", async () => {
    const now = new Date("2026-01-01T00:00:00Z");
    const { client, leaseWhere } = fakeFactsClient({
      issue: { id: "row-1", labels: ["agent/alpha", "status/ready"] },
      lease: { agentName: "alpha" },
    });

    await expect(resolvePrFixClaimantFacts(client, "org/repo", 42, now)).resolves.toEqual({
      state: "resolved",
      claimant: "alpha",
      source: "lease",
    });
    expect(leaseWhere.issueId).toBe("row-1");
    expect(leaseWhere.expiredAt).toEqual({ gt: now });
  });

  it("falls through to the agent label when no live lease is recorded", async () => {
    const { client } = fakeFactsClient({
      issue: { id: "row-1", labels: ["agent/alpha", "owner/alice"] },
      lease: null,
    });

    await expect(resolvePrFixClaimantFacts(client, "org/repo", 42)).resolves.toEqual({
      state: "resolved",
      claimant: "alpha",
      source: "agent-label",
    });
  });

  it("returns null on a read failure rather than a confident state", async () => {
    const { client } = fakeFactsClient({ throw: "db down" });

    await expect(resolvePrFixClaimantFacts(client, "org/repo", 42)).resolves.toBeNull();
  });

  it("does not fabricate a lease when the lease surface is absent", async () => {
    const { client } = fakeFactsClient({
      issue: { id: "row-1", labels: ["owner/alice"] },
    });

    await expect(resolvePrFixClaimantFacts(client, "org/repo", 42)).resolves.toEqual({
      state: "resolved",
      claimant: "alice",
      source: "owner-label",
    });
  });
});

describe("#1838/#1844: durable PR-correlated work-record fallback", () => {
  const PR = { repo: "org/repo", number: 1070 };
  const prUrl = "https://github.com/org/repo/pull/1070";

  it("resolves the work record tied to this PR when no live assignment evidence remains", async () => {
    const { client, workRecords } = fakeFactsClient({
      issue: { id: "row-1", labels: ["status/in-review"] },
      lease: null,
      leaseRecords: [{ agentName: "courier-x", prUrl }],
    });

    await expect(resolvePrFixClaimantFacts(client, "org/repo", 42, undefined, undefined, PR)).resolves.toEqual({
      state: "resolved",
      claimant: "courier-x",
      source: "work-record",
    });
    expect(workRecords.reads).toBeGreaterThan(0);
  });

  it("does not consult the fallback when live evidence resolves", async () => {
    const { client, workRecords } = fakeFactsClient({
      issue: { id: "row-1", labels: ["agent/courier-y"] },
      lease: null,
      leaseRecords: [{ agentName: "courier-x", prUrl }],
    });

    await expect(resolvePrFixClaimantFacts(client, "org/repo", 42, undefined, undefined, PR)).resolves.toEqual({
      state: "resolved",
      claimant: "courier-y",
      source: "agent-label",
    });
    expect(workRecords.reads).toBe(0);
  });

  it("does not let the fallback out-vote conflicting live evidence", async () => {
    const { client, workRecords } = fakeFactsClient({
      issue: { id: "row-1", labels: ["owner/alice", "owner/bob"] },
      lease: null,
      leaseRecords: [{ agentName: "courier-x", prUrl }],
    });

    await expect(
      resolvePrFixClaimantFacts(client, "org/repo", 42, undefined, undefined, PR),
    ).resolves.toEqual({ state: "ambiguous" });
    expect(workRecords.reads).toBe(0);
  });

  it("keeps an excluded rebase-executor name out of the durable fallback", async () => {
    const { client } = fakeFactsClient({
      issue: { id: "row-1", labels: [] },
      lease: null,
      leaseRecords: [{ agentName: "courier-rebase", prUrl }],
    });

    await expect(
      resolvePrFixClaimantFacts(
        client,
        "org/repo",
        42,
        new Date("2026-01-03T00:00:00Z"),
        { excludeClaimantNames: new Set(["courier-rebase"]) },
        PR,
      ),
    ).resolves.toEqual({ state: "missing" });
  });

  it("ignores a work record tied to a different PR", async () => {
    const { client } = fakeFactsClient({
      issue: { id: "row-1", labels: [] },
      lease: null,
      leaseRecords: [{ agentName: "courier-x", prUrl: "https://github.com/org/repo/pull/996" }],
    });

    await expect(resolvePrFixClaimantFacts(client, "org/repo", 42, undefined, undefined, PR)).resolves.toEqual({
      state: "missing",
    });
  });

  it("ignores a work record for another repository's PR", async () => {
    const { client } = fakeFactsClient({
      issue: { id: "row-1", labels: [] },
      lease: null,
      leaseRecords: [{ agentName: "courier-x", prUrl: "https://github.com/other/repo/pull/1070" }],
    });

    await expect(resolvePrFixClaimantFacts(client, "org/repo", 42, undefined, undefined, PR)).resolves.toEqual({
      state: "missing",
    });
  });

  it("matches the repository casing-insensitively (#1145)", async () => {
    const { client } = fakeFactsClient({
      issue: { id: "row-1", labels: [] },
      lease: null,
      leaseRecords: [{ agentName: "courier-x", prUrl: "https://github.com/ORG/REPO/pull/1070" }],
    });

    await expect(resolvePrFixClaimantFacts(client, "org/repo", 42, undefined, undefined, PR)).resolves.toEqual({
      state: "resolved",
      claimant: "courier-x",
      source: "work-record",
    });
  });

  it("reads AgentWork run/report records as the same evidence family", async () => {
    const { client } = fakeFactsClient({
      issue: { id: "row-1", labels: [] },
      lease: null,
      agentWorkRecords: [{ agentName: "courier-x", prUrl }],
    });

    await expect(resolvePrFixClaimantFacts(client, "org/repo", 42, undefined, undefined, PR)).resolves.toEqual({
      state: "resolved",
      claimant: "courier-x",
      source: "work-record",
    });
  });

  it("reads AgentExecution observations as the same evidence family (#1844 review)", async () => {
    // The production shape of the #1838 stranding: Lease.prUrl is only stamped
    // by the operator-reassign carry-over and AgentWork.prUrl is never
    // written, so the execution observation — the record production that
    // carries the PR tie (workRefUrl / pullRequestNumber) — is the durable
    // evidence. The read is PR-scoped (no issue FK) and accepts either
    // correlation: the wire contract carries the PR URL and the PR number as
    // INDEPENDENT optional fields, so an observation that reports only the
    // URL must be read too (#1844 review).
    const { client, executionReads } = fakeFactsClient({
      issue: { id: "row-1", labels: [] },
      lease: null,
      executionRecords: [{ agentName: "courier-x", workRefUrl: prUrl }],
    });

    await expect(resolvePrFixClaimantFacts(client, "org/repo", 42, undefined, undefined, PR)).resolves.toEqual({
      state: "resolved",
      claimant: "courier-x",
      source: "work-record",
    });
    // The number correlation is index-backed (#1844 review); the URL
    // contains scan stays for the legacy rows that carry no number.
    expect(executionReads.wheres).toEqual([
      { workRefUrl: { not: null }, pullRequestNumber: PR.number },
      {
        workRefUrl: { not: null },
        pullRequestNumber: null,
        OR: [
          { workRefUrl: { contains: `${PR.repo}/pull/${PR.number}`, mode: "insensitive" } },
          { workRefUrl: { contains: `${PR.repo}/pulls/${PR.number}`, mode: "insensitive" } },
        ],
      },
    ]);
  });

  it("resolves from an execution observation that carries only the PR URL", async () => {
    // No pullRequestNumber at all: the source reported the PR URL and the
    // number independently, so the number filter alone would drop the row.
    const { client } = fakeFactsClient({
      issue: { id: "row-1", labels: [] },
      lease: null,
      executionRecords: [{ agentName: "courier-x", workRefUrl: prUrl }],
    });

    await expect(resolvePrFixClaimantFacts(client, "org/repo", 42, undefined, undefined, PR)).resolves.toEqual({
      state: "resolved",
      claimant: "courier-x",
      source: "work-record",
    });
  });

  it("accepts the API URL form of the PR reference", async () => {
    const { client } = fakeFactsClient({
      issue: { id: "row-1", labels: [] },
      lease: null,
      executionRecords: [{ agentName: "courier-x", workRefUrl: "https://api.github.com/repos/org/repo/pulls/1070" }],
    });

    await expect(resolvePrFixClaimantFacts(client, "org/repo", 42, undefined, undefined, PR)).resolves.toEqual({
      state: "resolved",
      claimant: "courier-x",
      source: "work-record",
    });
  });

  it("ignores an execution observation whose URL is on another host (#1844 review)", async () => {
    // The host is part of the tie: a URL that merely LOOKS like this repo's
    // PR path on a foreign host is not evidence for this repo's PR.
    const { client } = fakeFactsClient({
      issue: { id: "row-1", labels: [] },
      lease: null,
      executionRecords: [{ agentName: "courier-x", workRefUrl: "https://evil.example.com/org/repo/pull/1070" }],
    });

    await expect(resolvePrFixClaimantFacts(client, "org/repo", 42, undefined, undefined, PR)).resolves.toEqual({
      state: "missing",
    });
  });

  it("ignores an execution observation tied to a different PR", async () => {
    const { client } = fakeFactsClient({
      issue: { id: "row-1", labels: [] },
      lease: null,
      executionRecords: [{ agentName: "courier-x", workRefUrl: "https://github.com/org/repo/pull/996" }],
    });

    await expect(resolvePrFixClaimantFacts(client, "org/repo", 42, undefined, undefined, PR)).resolves.toEqual({
      state: "missing",
    });
  });

  it("ignores an execution observation for another repository's PR", async () => {
    const { client } = fakeFactsClient({
      issue: { id: "row-1", labels: [] },
      lease: null,
      executionRecords: [{ agentName: "courier-x", workRefUrl: "https://github.com/other/repo/pull/1070" }],
    });

    await expect(resolvePrFixClaimantFacts(client, "org/repo", 42, undefined, undefined, PR)).resolves.toEqual({
      state: "missing",
    });
  });

  it("does not consult the execution fallback when live evidence resolves", async () => {
    const { client, executionReads } = fakeFactsClient({
      issue: { id: "row-1", labels: ["agent/courier-y"] },
      lease: null,
      executionRecords: [{ agentName: "courier-x", workRefUrl: prUrl }],
    });

    await expect(resolvePrFixClaimantFacts(client, "org/repo", 42, undefined, undefined, PR)).resolves.toEqual({
      state: "resolved",
      claimant: "courier-y",
      source: "agent-label",
    });
    expect(executionReads.reads).toBe(0);
  });

  it("parks as ambiguous when two distinct execution agents are tied to the same PR", async () => {
    const { client } = fakeFactsClient({
      issue: { id: "row-1", labels: [] },
      lease: null,
      executionRecords: [
        { agentName: "courier-x", workRefUrl: prUrl },
        { agentName: "courier-y", workRefUrl: prUrl },
      ],
    });

    await expect(
      resolvePrFixClaimantFacts(client, "org/repo", 42, undefined, undefined, PR),
    ).resolves.toEqual({ state: "ambiguous" });
  });

  it("keeps an excluded rebase-executor name out of the execution evidence", async () => {
    const { client } = fakeFactsClient({
      issue: { id: "row-1", labels: [] },
      lease: null,
      executionRecords: [{ agentName: "courier-rebase", workRefUrl: prUrl }],
    });

    await expect(
      resolvePrFixClaimantFacts(
        client,
        "org/repo",
        42,
        new Date("2026-01-03T00:00:00Z"),
        { excludeClaimantNames: new Set(["courier-rebase"]) },
        PR,
      ),
    ).resolves.toEqual({ state: "missing" });
  });

  it("reports unavailable when the execution read fails, recording nothing", async () => {
    const { client } = fakeFactsClient({
      issue: { id: "row-1", labels: [] },
      throwExecutions: "db down",
    });

    await expect(resolvePrFixClaimantFacts(client, "org/repo", 42, undefined, undefined, PR)).resolves.toBeNull();
  });

  it("parks as ambiguous when two distinct agents are tied to the same PR", async () => {
    const { client } = fakeFactsClient({
      issue: { id: "row-1", labels: [] },
      lease: null,
      leaseRecords: [{ agentName: "courier-x", prUrl }],
      agentWorkRecords: [{ agentName: "courier-y", prUrl }],
    });

    await expect(
      resolvePrFixClaimantFacts(client, "org/repo", 42, undefined, undefined, PR),
    ).resolves.toEqual({ state: "ambiguous" });
  });

  it("trims the work-record identity", async () => {
    const { client } = fakeFactsClient({
      issue: { id: "row-1", labels: [] },
      lease: null,
      leaseRecords: [{ agentName: "  courier-x  ", prUrl }],
    });

    await expect(resolvePrFixClaimantFacts(client, "org/repo", 42, undefined, undefined, PR)).resolves.toEqual({
      state: "resolved",
      claimant: "courier-x",
      source: "work-record",
    });
  });

  it("reports unavailable when the work-record read fails, recording nothing", async () => {
    const { client } = fakeFactsClient({
      issue: { id: "row-1", labels: [] },
      lease: null,
      leaseRecords: [],
      throwWorkRecords: "db down",
    });

    await expect(resolvePrFixClaimantFacts(client, "org/repo", 42, undefined, undefined, PR)).resolves.toBeNull();
  });

  it("does not fabricate ownership when the work-record surfaces are absent", async () => {
    const { client } = fakeFactsClient({
      issue: { id: "row-1", labels: [] },
      lease: null,
    });

    await expect(resolvePrFixClaimantFacts(client, "org/repo", 42, undefined, undefined, PR)).resolves.toEqual({
      state: "missing",
    });
  });

  it("never resolves from uncorrelated issue claim history (#1844)", async () => {
    // The incident shape: A claimed and published the PR, B claimed the issue
    // afterwards for other work. The claim events name whoever claimed the
    // ISSUE — with no work record tying anyone to THIS PR, ownership stays
    // missing instead of being fabricated from the latest claim.
    const { client } = fakeFactsClient({
      issue: { id: "row-1", labels: [] },
      lease: null,
      claimHistory: [{ agentName: "courier-a" }, { agentName: "courier-b" }],
    });

    await expect(resolvePrFixClaimantFacts(client, "org/repo", 42, undefined, undefined, PR)).resolves.toEqual({
      state: "missing",
    });
  });

  it("keeps the PR's own claimant when a later unrelated claim exists (#1844)", async () => {
    const { client } = fakeFactsClient({
      issue: { id: "row-1", labels: [] },
      lease: null,
      leaseRecords: [{ agentName: "courier-a", prUrl }],
      claimHistory: [{ agentName: "courier-b" }],
    });

    await expect(resolvePrFixClaimantFacts(client, "org/repo", 42, undefined, undefined, PR)).resolves.toEqual({
      state: "resolved",
      claimant: "courier-a",
      source: "work-record",
    });
  });

  it("stays missing without a PR reference to correlate to", async () => {
    const { client } = fakeFactsClient({
      issue: { id: "row-1", labels: [] },
      lease: null,
      leaseRecords: [{ agentName: "courier-x", prUrl }],
    });

    await expect(resolvePrFixClaimantFacts(client, "org/repo", 42)).resolves.toEqual({ state: "missing" });
  });

  it("resolves a pruned-issue row from its PR-scoped execution observation (#1844 review)", async () => {
    // The execution observation carries no issue FK, so a row whose linked
    // Issue was pruned still has durable, PR-correlated evidence.
    const { client } = fakeFactsClient({
      issue: null,
      executionRecords: [{ agentName: "courier-x", workRefUrl: prUrl }],
    });

    await expect(resolvePrFixClaimantFacts(client, "org/repo", 42, undefined, undefined, PR)).resolves.toEqual({
      state: "resolved",
      claimant: "courier-x",
      source: "work-record",
    });
  });

  it("parks a pruned-issue row as ambiguous when two execution agents are tied to the PR", async () => {
    const { client } = fakeFactsClient({
      issue: null,
      executionRecords: [
        { agentName: "courier-x", workRefUrl: prUrl },
        { agentName: "courier-y", workRefUrl: prUrl },
      ],
    });

    await expect(
      resolvePrFixClaimantFacts(client, "org/repo", 42, undefined, undefined, PR),
    ).resolves.toEqual({ state: "ambiguous" });
  });

  it("keeps an excluded name out of the pruned-issue execution fallback", async () => {
    const { client } = fakeFactsClient({
      issue: null,
      executionRecords: [{ agentName: "courier-rebase", workRefUrl: prUrl }],
    });

    await expect(
      resolvePrFixClaimantFacts(
        client,
        "org/repo",
        42,
        undefined,
        { excludeClaimantNames: new Set(["courier-rebase"]) },
        PR,
      ),
    ).resolves.toEqual({ state: "missing" });
  });

  it("ignores a pruned-issue execution observation whose URL is not this PR", async () => {
    const { client } = fakeFactsClient({
      issue: null,
      executionRecords: [{ agentName: "courier-x", workRefUrl: "https://github.com/other/repo/pull/1070" }],
    });

    await expect(
      resolvePrFixClaimantFacts(client, "org/repo", 42, undefined, undefined, PR),
    ).resolves.toEqual({ state: "missing" });
  });

  it("reports unavailable when the pruned-issue execution read fails", async () => {
    const { client } = fakeFactsClient({
      issue: null,
      throwExecutions: "db down",
    });

    await expect(
      resolvePrFixClaimantFacts(client, "org/repo", 42, undefined, undefined, PR),
    ).resolves.toBeNull();
  });
});

describe("resolveIngestionClaimant", () => {
  it("delegates to the issue facts when a linked issue is present", async () => {
    const { client } = fakeFactsClient({
      issue: { id: "row-1", labels: ["agent/alpha"] },
      lease: { agentName: "alpha" },
    });

    await expect(resolveIngestionClaimant(client, "org/repo", 7, "someone")).resolves.toEqual({
      state: "resolved",
      claimant: "alpha",
      source: "lease",
    });
  });

  it("falls back to the PR author when no issue is linked", async () => {
    const { client } = fakeFactsClient({ issue: null });

    await expect(resolveIngestionClaimant(client, "org/repo", null, "bot")).resolves.toEqual({
      state: "resolved",
      claimant: "bot",
      source: "pr-author",
    });
  });

  it("returns missing when no issue is linked and no author is known", async () => {
    const { client } = fakeFactsClient({ issue: null });

    await expect(resolveIngestionClaimant(client, "org/repo", null, null)).resolves.toEqual({
      state: "missing",
    });
    await expect(resolveIngestionClaimant(client, "org/repo", undefined, "  ")).resolves.toEqual({
      state: "missing",
    });
  });

  it("reports unavailable, never a stored failure state, when the facts cannot be read", async () => {
    const { client } = fakeFactsClient({ throw: "db down" });

    await expect(resolveIngestionClaimant(client, "org/repo", 7, "someone")).resolves.toEqual({
      state: "unavailable",
    });
    // A read failure must not become a durable provenance.
    expect(ingestionClaimantPatch({ state: "unavailable" })).toBeNull();
    expect(claimantSourceValue({ state: "unavailable" })).toBeNull();
  });

  it("applies the durable work-record fallback through the ingestion entry point", async () => {
    // The linked issue's live evidence is gone (claim released), but the
    // durable work record ties the owner to THIS PR — the PR author does NOT
    // win: issue-derived evidence outranks authorship.
    const { client } = fakeFactsClient({
      issue: { id: "row-1", labels: [] },
      lease: null,
      leaseRecords: [{ agentName: "courier-x", prUrl: "https://github.com/org/repo/pull/7" }],
    });

    await expect(
      resolveIngestionClaimant(client, "org/repo", 7, "bot", undefined, undefined, {
        repo: "org/repo",
        number: 7,
      }),
    ).resolves.toEqual({
      state: "resolved",
      claimant: "courier-x",
      source: "work-record",
    });
  });

  it("applies the execution-observation fallback through the ingestion entry point", async () => {
    const { client } = fakeFactsClient({
      issue: { id: "row-1", labels: [] },
      executionRecords: [{ agentName: "courier-x", workRefUrl: "https://github.com/org/repo/pull/7" }],
    });

    await expect(
      resolveIngestionClaimant(client, "org/repo", 7, "bot", undefined, undefined, {
        repo: "org/repo",
        number: 7,
      }),
    ).resolves.toEqual({
      state: "resolved",
      claimant: "courier-x",
      source: "work-record",
    });
  });
});

describe("ingestionClaimantPatch", () => {
  it("persists a resolved identity with its source", () => {
    expect(ingestionClaimantPatch({ state: "resolved", claimant: "alpha", source: "lease" })).toEqual({
      claimant: "alpha",
      claimantSource: "lease",
    });
  });

  it("persists an honest failure state as a NULL claimant", () => {
    expect(ingestionClaimantPatch({ state: "missing" })).toEqual({ claimant: null, claimantSource: "missing" });
    expect(ingestionClaimantPatch({ state: "ambiguous" })).toEqual({ claimant: null, claimantSource: "ambiguous" });
  });

  it("writes nothing on a failed fact read", () => {
    expect(ingestionClaimantPatch({ state: "unavailable" })).toBeNull();
  });
});

describe("prFixOwnershipEvidence", () => {
  it("derives the lease provenance and carries the owning lane for a resolved claimant", () => {
    expect(prFixOwnershipEvidence({ lane: "REBASE", claimant: "alpha", claimantSource: "lease" })).toEqual({
      contract: PR_FIX_OWNERSHIP_CONTRACT_VERSION,
      owningLane: "REBASE",
      originalClaimant: "alpha",
      provenance: "lease",
    });
  });

  it("defaults a null lane to NORMAL", () => {
    const evidence = prFixOwnershipEvidence({ lane: null, claimant: "alpha", claimantSource: "lease" });

    expect(evidence.owningLane).toBe("NORMAL");
    expect(evidence.provenance).toBe("lease");
  });

  it("treats a claimant with an unknown or absent source as legacy", () => {
    expect(prFixOwnershipEvidence({ lane: "NORMAL", claimant: "alpha", claimantSource: null }).provenance).toBe(
      "legacy",
    );
    expect(
      prFixOwnershipEvidence({ lane: "NORMAL", claimant: "alpha", claimantSource: "future-source" }).provenance,
    ).toBe("legacy");
  });

  it("derives the work-record provenance for a fallback-resolved claimant (#1838/#1844)", () => {
    expect(
      prFixOwnershipEvidence({ lane: "NORMAL", claimant: "courier-x", claimantSource: "work-record" }).provenance,
    ).toBe("work-record");
  });

  it("preserves a recorded failure state when no claimant was resolved", () => {
    expect(
      prFixOwnershipEvidence({ lane: "NORMAL", claimant: null, claimantSource: "ambiguous" }).provenance,
    ).toBe("ambiguous");
    expect(
      prFixOwnershipEvidence({ lane: "NORMAL", claimant: null, claimantSource: "missing" }).provenance,
    ).toBe("missing");
  });

  it("treats a claimantless row with no recorded source as legacy", () => {
    expect(prFixOwnershipEvidence({ lane: "NORMAL", claimant: null, claimantSource: null }).provenance).toBe(
      "legacy",
    );
    expect(prFixOwnershipEvidence({ lane: "NORMAL" }).provenance).toBe("legacy");
  });

  it("rides the PR author along when the row carries an author field", () => {
    expect(
      prFixOwnershipEvidence({ lane: "NORMAL", claimant: "alpha", claimantSource: "lease", author: "carol" }),
    ).toEqual({
      contract: PR_FIX_OWNERSHIP_CONTRACT_VERSION,
      owningLane: "NORMAL",
      originalClaimant: "alpha",
      provenance: "lease",
      prAuthor: "carol",
    });
    expect(
      prFixOwnershipEvidence({ lane: "NORMAL", claimant: "alpha", claimantSource: "lease" }).prAuthor,
    ).toBeUndefined();
  });
});

describe("ownershipAuthorizesHandout", () => {
  it("authorizes only when a claimant is recorded", () => {
    expect(
      ownershipAuthorizesHandout({
        contract: PR_FIX_OWNERSHIP_CONTRACT_VERSION,
        owningLane: "NORMAL",
        originalClaimant: "alpha",
        provenance: "lease",
      }),
    ).toBe(true);
    expect(
      ownershipAuthorizesHandout({
        contract: PR_FIX_OWNERSHIP_CONTRACT_VERSION,
        owningLane: "NORMAL",
        originalClaimant: null,
        provenance: "missing",
      }),
    ).toBe(false);
    expect(
      ownershipAuthorizesHandout({
        contract: PR_FIX_OWNERSHIP_CONTRACT_VERSION,
        owningLane: "NORMAL",
        originalClaimant: null,
        provenance: "ambiguous",
      }),
    ).toBe(false);
    expect(
      ownershipAuthorizesHandout({
        contract: PR_FIX_OWNERSHIP_CONTRACT_VERSION,
        owningLane: "NORMAL",
        originalClaimant: null,
        provenance: "legacy",
      }),
    ).toBe(false);
  });

  it("decides on the claimant, never on the provenance string (#1844 review)", () => {
    // The provenance value set is descriptive and open: a peer that meets a
    // value it does not know (the `work-record` value is newer than the first
    // peers that negotiated this capability) must read the same decision —
    // the claimant authorizes, its absence refuses — so an unrecognized
    // provenance can neither unlock a hand-out nor revoke one.
    expect(
      ownershipAuthorizesHandout({
        contract: PR_FIX_OWNERSHIP_CONTRACT_VERSION,
        owningLane: "NORMAL",
        originalClaimant: "alpha",
        provenance: "some-future-source" as never,
      }),
    ).toBe(true);
    expect(
      ownershipAuthorizesHandout({
        contract: PR_FIX_OWNERSHIP_CONTRACT_VERSION,
        owningLane: "NORMAL",
        originalClaimant: null,
        provenance: "some-future-source" as never,
      }),
    ).toBe(false);
  });
});

describe("claimantSourceValue", () => {
  it("persists the source for a resolved claimant", () => {
    expect(claimantSourceValue({ state: "resolved", claimant: "alpha", source: "lease" })).toBe("lease");
    expect(claimantSourceValue({ state: "resolved", claimant: "alice", source: "owner-label" })).toBe("owner-label");
  });

  it("persists the failure state itself for unresolved resolutions", () => {
    expect(claimantSourceValue({ state: "missing" })).toBe("missing");
    expect(claimantSourceValue({ state: "ambiguous" })).toBe("ambiguous");
  });
});
