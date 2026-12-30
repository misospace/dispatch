import { afterEach, describe, expect, it, vi, beforeEach } from "vitest";
import { selectGroomingCandidate } from "./selector";
import { computeGroomingIssueFingerprint } from "./freshness";
import { resetLaneConfig, setLaneConfig } from "@/lib/lane-config";

const mockToken = "test-agent-token";
process.env.DISPATCH_AGENT_TOKEN = mockToken;

vi.mock("@/lib/dispatch-env", () => ({
  isAuthorizedAgentToken: vi.fn((token) => token === mockToken),
  isAuthorizedBearerToken: vi.fn((token) => token === mockToken),
  getAcceptedAgentTokens: vi.fn(() => [mockToken]),
  resetCaches: vi.fn(),
}));

const { mocks } = vi.hoisted(() => ({
  mocks: {
    issueFindMany: vi.fn(),
    groomingRunFindMany: vi.fn(),
    laneConsumerSignalFindMany: vi.fn(),
    leaseFindMany: vi.fn(),
    agentWorkFindMany: vi.fn(),
  },
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    issue: { findMany: mocks.issueFindMany },
    groomingRun: { findMany: mocks.groomingRunFindMany },
    laneConsumerSignal: { findMany: mocks.laneConsumerSignalFindMany },
    lease: { findMany: mocks.leaseFindMany },
    agentWork: { findMany: mocks.agentWorkFindMany },
  },
}));

describe("selectGroomingCandidate", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.DISPATCH_EXCLUDED_LABELS;
    mocks.issueFindMany.mockResolvedValue([]);
    mocks.laneConsumerSignalFindMany.mockResolvedValue([]);
    mocks.leaseFindMany.mockResolvedValue([]);
    mocks.agentWorkFindMany.mockResolvedValue([]);
  });

  it("returns null when no issues exist", async () => {
    mocks.issueFindMany.mockResolvedValue([]);
    const result = await selectGroomingCandidate();
    expect(result).toBeNull();
  });

  it("returns null when all issues are fully labeled and fresh (or not backfilled)", async () => {
    mocks.issueFindMany.mockResolvedValue([
      {
        number: 10,
        title: "Fully labeled",
        url: "https://github.com/org/repo/issues/10",
        labels: ["status/ready", "priority/p0", "agent/alice"],
        currentLane: "local",
        blockedReason: null,
        groomedIssueFingerprint: "fp",
        groomingStaleAt: null,
        repository: { fullName: "org/repo" },
      },
    ]);
    const result = await selectGroomingCandidate();
    expect(result).toBeNull();
  });

  it("returns unlabeled issue as highest priority", async () => {
    mocks.issueFindMany.mockResolvedValue([
      {
        number: 20,
        title: "Missing status",
        url: "https://github.com/org/repo/issues/20",
        labels: ["priority/p1"],
        currentLane: "local",
        repository: { fullName: "org/repo" },
      },
      {
        number: 10,
        title: "Unlabeled issue",
        url: "https://github.com/org/repo/issues/10",
        labels: [],
        currentLane: null,
        repository: { fullName: "org/repo" },
      },
    ]);
    const result = await selectGroomingCandidate();
    expect(result).not.toBeNull();
    expect(result!.number).toBe(10);
  });

  it("prefers missing status over missing priority", async () => {
    mocks.issueFindMany.mockResolvedValue([
      {
        number: 30,
        title: "Missing priority",
        url: "https://github.com/org/repo/issues/30",
        labels: ["status/ready"],
        currentLane: "local",
        repository: { fullName: "org/repo" },
      },
      {
        number: 20,
        title: "Missing status",
        url: "https://github.com/org/repo/issues/20",
        labels: ["priority/p1"],
        currentLane: "local",
        repository: { fullName: "org/repo" },
      },
    ]);
    const result = await selectGroomingCandidate();
    expect(result!.number).toBe(20);
  });

  it("prefers lowest issue number as tie breaker", async () => {
    mocks.issueFindMany.mockResolvedValue([
      {
        number: 30,
        title: "Also unlabeled",
        url: "https://github.com/org/repo/issues/30",
        labels: [],
        currentLane: null,
        repository: { fullName: "org/repo" },
      },
      {
        number: 10,
        title: "Unlabeled issue",
        url: "https://github.com/org/repo/issues/10",
        labels: [],
        currentLane: null,
        repository: { fullName: "org/repo" },
      },
    ]);
    const result = await selectGroomingCandidate();
    expect(result!.number).toBe(10);
  });

  it("returns candidate with expected shape", async () => {
    mocks.issueFindMany.mockResolvedValue([
      {
        id: "issue-10",
        number: 10,
        title: "Unlabeled issue",
        body: "Needs details",
        url: "https://github.com/org/repo/issues/10",
        labels: [],
        currentLane: null,
        repository: { fullName: "org/repo" },
      },
    ]);
    const result = await selectGroomingCandidate();
    expect(result).toMatchObject({
      id: "issue-10",
      number: 10,
      title: "Unlabeled issue",
      body: "Needs details",
      url: "https://github.com/org/repo/issues/10",
      repoFullName: "org/repo",
      labels: [],
    });
    expect(result!.currentLane).toBe("backlog");
  });

  it("can target a specific repository and issue number", async () => {
    mocks.issueFindMany.mockResolvedValue([]);

    await selectGroomingCandidate({ repoFullName: "org/repo", issueNumber: 42 });

    expect(mocks.issueFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          number: 42,
          repository: { enabled: true, fullName: "org/repo" },
        }),
      }),
    );
  });

  it("excludes closed issues", async () => {
    mocks.issueFindMany.mockResolvedValue([]);
    await selectGroomingCandidate();
    expect(mocks.issueFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ state: "open" }),
      }),
    );
  });

  it("excludes disabled repo issues", async () => {
    mocks.issueFindMany.mockResolvedValue([]);
    await selectGroomingCandidate();
    expect(mocks.issueFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ repository: { enabled: true } }),
      }),
    );
  });

  it("returns backlog lane issue as eligible", async () => {
    mocks.issueFindMany.mockResolvedValue([
      {
        number: 40,
        title: "Backlog issue",
        url: "https://github.com/org/repo/issues/40",
        labels: ["status/backlog", "priority/p2"],
        currentLane: "backlog",
        repository: { fullName: "org/repo" },
      },
    ]);
    const result = await selectGroomingCandidate();
    expect(result!.number).toBe(40);
    // Already sitting on the backlog lane is not a lane-availability routing
    // hold (#1955): no unavailable source lane, so the groom may reclassify.
    expect(result!.laneRoutedToBacklog).toBeFalsy();
  });

  it("selects a blocked issue with no reason for routine grooming", async () => {
    mocks.issueFindMany.mockResolvedValue([
      {
        number: 35,
        title: "Unexplained blocked issue",
        url: "https://github.com/org/repo/issues/35",
        labels: ["status/blocked", "priority/p1", "agent/alice"],
        currentLane: "local",
        blockedReason: null,
        repository: { fullName: "org/repo" },
      },
    ]);
    const result = await selectGroomingCandidate();
    expect(result).not.toBeNull();
    expect(result!.number).toBe(35);
  });

  it("keeps a blocked issue with a reason excluded from routine grooming", async () => {
    mocks.issueFindMany.mockResolvedValue([
      {
        number: 36,
        title: "Explained blocked issue",
        url: "https://github.com/org/repo/issues/36",
        labels: ["status/blocked", "priority/p1", "agent/alice"],
        currentLane: "local",
        blockedReason: "Waiting on an external dependency",
        repository: { fullName: "org/repo" },
      },
    ]);
    const result = await selectGroomingCandidate();
    expect(result).toBeNull();
  });

  it("returns missing priority issue as eligible", async () => {
    mocks.issueFindMany.mockResolvedValue([
      {
        number: 30,
        title: "Missing priority",
        url: "https://github.com/org/repo/issues/30",
        labels: ["status/ready"],
        currentLane: "local",
        repository: { fullName: "org/repo" },
      },
    ]);
    const result = await selectGroomingCandidate();
    expect(result!.number).toBe(30);
  });

  // Eligible because it carries no freshness baseline at all. The same issue
  // with a current, applied, ready baseline is left alone (#1771) — the claim is
  // not what makes this one a candidate.
  it("returns missing agent label issue as eligible", async () => {
    mocks.issueFindMany.mockResolvedValue([
      {
        number: 50,
        title: "Missing agent",
        url: "https://github.com/org/repo/issues/50",
        labels: ["status/ready", "priority/p1"],
        currentLane: "local",
        repository: { fullName: "org/repo" },
      },
    ]);
    const result = await selectGroomingCandidate();
    expect(result!.number).toBe(50);
  });

  it("selects fully classified issue with status/backlog label even when currentLane is claimable", async () => {
    mocks.issueFindMany.mockResolvedValue([
      {
        number: 70,
        title: "Backlog-labeled but frontier lane",
        url: "https://github.com/org/repo/issues/70",
        labels: ["status/backlog", "priority/p1", "agent/alice"],
        currentLane: "frontier",
        repository: { fullName: "org/repo" },
      },
    ]);
    const result = await selectGroomingCandidate();
    expect(result).not.toBeNull();
    expect(result!.number).toBe(70);
    expect(result!.currentLane).toBe("frontier");
  });

  it("returns missing lane issue as eligible", async () => {
    mocks.issueFindMany.mockResolvedValue([
      {
        number: 60,
        title: "Missing lane",
        url: "https://github.com/org/repo/issues/60",
        labels: ["status/ready", "priority/p1", "agent/alice"],
        currentLane: null,
        repository: { fullName: "org/repo" },
      },
    ]);
    const result = await selectGroomingCandidate();
    expect(result!.number).toBe(60);
  });

  // Regression for #793/#862: a parked or fully classified issue must remain
  // reachable by a targeted re-groom. Without both bypasses, the exclusion was
  // applied after the issueNumber filter and the eligibility check rejected
  // fully classified issues — a one-way door.
  it("targeted issueNumber bypasses eligibility and the blocked/not-ready grooming-state exclusion", async () => {
    mocks.issueFindMany.mockResolvedValue([
      {
        number: 36,
        title: "Alert triage parking deadlock",
        url: "https://github.com/alert-triage/repo/issues/36",
        labels: ["status/blocked", "priority/p1", "agent/alice"],
        currentLane: "local",
        blockedReason: "Blocked by unresolved dependencies and validation gate ...",
        notReadyReason: null,
        groomedAt: new Date("2026-08-13T05:58:37Z"),
        repository: { fullName: "alert-triage/repo" },
      },
    ]);
    const result = await selectGroomingCandidate({ issueNumber: 36 });
    expect(result).not.toBeNull();
    expect(result!.number).toBe(36);

    // Verify the exclusions were actually skipped — the findMany call must NOT
    // contain the { blockedReason: null } / { notReadyReason: null } predicates
    // when issueNumber is supplied.
    const callArgs = mocks.issueFindMany.mock.calls[0][0];
    const serialized = JSON.stringify(callArgs);
    expect(serialized).not.toContain('"blockedReason":null');
    expect(serialized).not.toContain('"notReadyReason":null');
  });

  it("without issueNumber, blocked issues are still excluded from the candidate pool", async () => {
    mocks.issueFindMany.mockResolvedValue([]);
    await selectGroomingCandidate();
    const callArgs = mocks.issueFindMany.mock.calls[0][0];
    const serialized = JSON.stringify(callArgs);
    // The default pool run still applies the exclusion — the bypass is targeted only.
    expect(serialized).toContain('"blockedReason":null');
    expect(serialized).toContain('"notReadyReason":null');
  });

  describe("grooming freshness (#1064)", () => {
    const fullyClassified = {
      title: "Ready issue",
      url: "https://github.com/org/repo/issues/1",
      labels: ["status/ready", "priority/p1", "agent/alice"],
      currentLane: "local",
      blockedReason: null,
      groomedIssueFingerprint: "fp",
      groomingStaleAt: null,
      groomingStaleReasons: [],
      commentsCount: 3,
      repository: { fullName: "org/repo" },
    };

    it("selects a stale fully classified ready issue and says why", async () => {
      mocks.issueFindMany.mockResolvedValue([
        { ...fullyClassified, number: 1 },
        {
          ...fullyClassified,
          number: 2,
          groomingStaleAt: new Date(),
          groomingStaleReasons: ["evidence_path_changed"],
        },
      ]);
      const result = await selectGroomingCandidate();
      expect(result).toMatchObject({
        number: 2,
        selectionReason: "stale",
        staleReasons: ["evidence_path_changed"],
        commentsCount: 3,
      });
    });

    it("selects a stale blocked deferral whose blocker changed", async () => {
      mocks.issueFindMany.mockResolvedValue([
        {
          ...fullyClassified,
          number: 3,
          labels: ["status/blocked", "priority/p1", "agent/alice"],
          blockedReason: "Blocked by open #5",
          groomingStaleAt: new Date(),
          groomingStaleReasons: ["dependency_changed"],
        },
      ]);
      const result = await selectGroomingCandidate();
      expect(result).toMatchObject({ number: 3, selectionReason: "stale" });
    });

    it("never re-grooms a stale issue a worker owns", async () => {
      mocks.issueFindMany.mockResolvedValue([
        {
          ...fullyClassified,
          number: 4,
          labels: ["status/in-progress", "priority/p1", "agent/alice"],
          groomingStaleAt: new Date(),
          groomingStaleReasons: ["human_comment"],
        },
      ]);
      expect(await selectGroomingCandidate()).toBeNull();
    });

    it("ranks stale below missing classification", async () => {
      mocks.issueFindMany.mockResolvedValue([
        { ...fullyClassified, number: 5, groomingStaleAt: new Date() },
        { ...fullyClassified, number: 6, labels: ["status/ready", "agent/alice"] },
      ]);
      const result = await selectGroomingCandidate();
      expect(result).toMatchObject({ number: 6, selectionReason: "classification" });
    });

    it("backfills a baseline-less fully classified issue only when asked and nothing else is eligible", async () => {
      const backfill = { freshnessBackfill: true };
      const unknown = { ...fullyClassified, number: 7, groomedIssueFingerprint: null };
      mocks.issueFindMany.mockResolvedValue([unknown, { ...fullyClassified, number: 8, groomingStaleAt: new Date() }]);
      expect((await selectGroomingCandidate(backfill))!.number).toBe(8);

      mocks.issueFindMany.mockResolvedValue([unknown]);
      expect(await selectGroomingCandidate(backfill)).toMatchObject({ number: 7, selectionReason: "freshness_unknown" });
      // External groomers (next-task) never get backfill work.
      expect(await selectGroomingCandidate()).toBeNull();

      // A deliberately blocked issue without a baseline stays parked.
      mocks.issueFindMany.mockResolvedValue([
        { ...unknown, labels: ["status/blocked", "priority/p1", "agent/alice"], blockedReason: "External" },
      ]);
      expect(await selectGroomingCandidate(backfill)).toBeNull();
    });

    it("lets stale issues bypass the cooldown and parking, behind a short floor", async () => {
      mocks.issueFindMany.mockResolvedValue([]);
      await selectGroomingCandidate();
      const where = mocks.issueFindMany.mock.calls[0][0].where;
      const clause = where.AND.find((c: Record<string, unknown>) => Array.isArray(c.OR) && (c.OR as unknown[]).length === 2);
      expect(clause).toBeDefined();
      const [parked, stale] = clause.OR;
      expect(JSON.stringify(parked)).toContain('"blockedReason":null');
      expect(stale.groomingStaleAt).toEqual({ not: null });
      const floor = stale.OR[1].groomedAt.lt as Date;
      expect(Date.now() - floor.getTime()).toBeGreaterThanOrEqual(29 * 60 * 1000);
    });

    it("targeted runs report the targeted reason", async () => {
      mocks.issueFindMany.mockResolvedValue([{ ...fullyClassified, number: 9 }]);
      expect(await selectGroomingCandidate({ issueNumber: 9 })).toMatchObject({ selectionReason: "targeted" });
    });
  });

  describe("backoff after unreadable GitHub state (dispatch#1063)", () => {
    const backoffClause = (where: { AND?: Array<Record<string, unknown>> }) =>
      where.AND?.find((c) => JSON.stringify(c).includes("groomingRetryAfter"));

    /** findMany that applies only the backoff predicate, so the next tick can be simulated. */
    function withBackoffApplied(rows: Array<Record<string, unknown>>) {
      mocks.issueFindMany.mockImplementation(async ({ where }: { where: { AND?: Array<Record<string, unknown>> } }) => {
        const clause = backoffClause(where) as { OR: [unknown, { groomingRetryAfter: { lte: Date } }] } | undefined;
        if (!clause) return rows;
        const now = clause.OR[1].groomingRetryAfter.lte.getTime();
        return rows.filter((row) => row.groomingRetryAfter == null || (row.groomingRetryAfter as Date).getTime() <= now);
      });
    }

    const unlabeled = (number: number, extra: Record<string, unknown> = {}) => ({
      number,
      title: `Issue ${number}`,
      url: `https://github.com/org/repo/issues/${number}`,
      labels: [],
      currentLane: null,
      blockedReason: null,
      groomingRetryAfter: null,
      repository: { fullName: "org/repo" },
      ...extra,
    });

    it("an unverifiable abort is not re-selected on the next tick; a stale abort still is", async () => {
      // #5 outranks #7 on number alone. #5's last run was unverifiable (backed
      // off an hour); #7's was a stale abort, which writes no backoff.
      withBackoffApplied([
        unlabeled(5, { groomingRetryAfter: new Date(Date.now() + 60 * 60 * 1000) }),
        unlabeled(7),
      ]);
      expect((await selectGroomingCandidate())!.number).toBe(7);
    });

    it("re-selects a backed-off issue once its backoff has passed", async () => {
      withBackoffApplied([unlabeled(5, { groomingRetryAfter: new Date(Date.now() - 1000) }), unlabeled(7)]);
      expect((await selectGroomingCandidate())!.number).toBe(5);
    });

    it("skips an issue backed off after a failed run until the backoff expires (dispatch#1125)", async () => {
      // The first failed run backs off 30 minutes (run.ts).
      const failed = unlabeled(5, { groomingRetryAfter: new Date(Date.now() + 30 * 60 * 1000) });
      withBackoffApplied([failed, unlabeled(7)]);
      expect((await selectGroomingCandidate())!.number).toBe(7);

      vi.useFakeTimers({ now: Date.now() + 31 * 60 * 1000 });
      try {
        expect((await selectGroomingCandidate())!.number).toBe(5);
      } finally {
        vi.useRealTimers();
      }
    });

    it("applies the backoff to the stale path too, but not to targeted runs", async () => {
      mocks.issueFindMany.mockResolvedValue([]);
      await selectGroomingCandidate();
      const clause = backoffClause(mocks.issueFindMany.mock.calls[0][0].where);
      expect(clause).toEqual({ OR: [{ groomingRetryAfter: null }, { groomingRetryAfter: { lte: expect.any(Date) } }] });

      mocks.issueFindMany.mockClear();
      await selectGroomingCandidate({ issueNumber: 5 });
      expect(JSON.stringify(mocks.issueFindMany.mock.calls[0][0].where)).not.toContain("groomingRetryAfter");
    });
  });

  describe("admission-withheld work stays groomable (#1065)", () => {
    const fingerprint = computeGroomingIssueFingerprint({
      title: "Ready issue",
      body: "Body",
      state: "open",
      labels: ["status/ready", "priority/p1", "agent/alice"],
    });
    const fresh = {
      title: "Ready issue",
      body: "Body",
      state: "open",
      url: "https://github.com/org/repo/issues/1",
      labels: ["status/ready", "priority/p1", "agent/alice"],
      currentLane: "local",
      blockedReason: null,
      groomedRunId: "run-1",
      groomedIssueFingerprint: fingerprint,
      groomedEvidenceDigest: "d",
      groomedEvidenceScope: "paths",
      groomingStaleAt: null,
      groomingStaleReasons: [],
      groomingVerifiedSha: "a".repeat(40),
      admissionOverrideId: null,
      commentsCount: 0,
      repository: { fullName: "org/repo" },
    };
    const readyRun = (over: Record<string, unknown> = {}) => ({
      id: "run-1",
      status: "completed",
      stage: "applied",
      dryRun: false,
      validatedOutput: { readiness: { ready: true, admission: "implementation", lane: "local", evidenceDigest: "d", reasons: [] } },
      ...over,
    });
    const hosted = { freshnessBackfill: true, admissionRegroom: true };

    afterEach(() => {
      delete process.env.DISPATCH_QUEUE_ADMISSION_MODE;
    });

    it("off: a fresh fully classified ready issue is not re-selected, and no admission query runs", async () => {
      mocks.issueFindMany.mockResolvedValue([{ ...fresh, id: "i1", number: 1 }]);
      mocks.groomingRunFindMany.mockResolvedValue([readyRun({ status: "partial" })]);
      expect(await selectGroomingCandidate(hosted)).toBeNull();
      // The freshness/admission columns are read in every mode (#1771), because
      // a disabled gate proves nothing about an issue's own readiness. What stays
      // off is the extra GroomingRun lookup: a claimed issue needs no probe.
      expect(mocks.issueFindMany.mock.calls[0][0].select).toHaveProperty("admissionOverrideId", true);
      expect(mocks.groomingRunFindMany).not.toHaveBeenCalled();
    });

    it("re-selects a fresh result the gate withholds", async () => {
      process.env.DISPATCH_QUEUE_ADMISSION_MODE = "enforce";
      mocks.issueFindMany.mockResolvedValue([{ ...fresh, id: "i1", number: 1 }]);
      mocks.groomingRunFindMany.mockResolvedValue([readyRun({ status: "partial" })]);
      expect(await selectGroomingCandidate(hosted)).toMatchObject({ number: 1, selectionReason: "admission_withheld" });
    });

    it("leaves an admitted fresh result alone", async () => {
      process.env.DISPATCH_QUEUE_ADMISSION_MODE = "audit";
      mocks.issueFindMany.mockResolvedValue([{ ...fresh, id: "i1", number: 1 }]);
      mocks.groomingRunFindMany.mockResolvedValue([readyRun()]);
      expect(await selectGroomingCandidate(hosted)).toBeNull();
    });

    it("only for the hosted groomer (an external groomer records no baseline)", async () => {
      process.env.DISPATCH_QUEUE_ADMISSION_MODE = "enforce";
      mocks.issueFindMany.mockResolvedValue([{ ...fresh, id: "i1", number: 1 }]);
      mocks.groomingRunFindMany.mockResolvedValue([readyRun({ status: "partial" })]);
      expect(await selectGroomingCandidate()).toBeNull();
    });

    it("backfills a baseline-less ready issue ahead of routine backlog work", async () => {
      process.env.DISPATCH_QUEUE_ADMISSION_MODE = "enforce";
      mocks.issueFindMany.mockResolvedValue([
        { ...fresh, id: "i2", number: 2, labels: ["status/backlog", "priority/p1", "agent/alice"], groomedIssueFingerprint: "x" },
        { ...fresh, id: "i3", number: 3, groomedRunId: null, groomedIssueFingerprint: null },
      ]);
      mocks.groomingRunFindMany.mockResolvedValue([]);
      expect(await selectGroomingCandidate(hosted)).toMatchObject({ number: 3, selectionReason: "freshness_unknown" });
    });
  });

  describe("sole missing lane gap (#1982)", () => {
    const soleLabels = ["status/ready", "priority/p1"];
    const fingerprint = computeGroomingIssueFingerprint({
      title: "Ready issue",
      body: "Body",
      state: "open",
      labels: soleLabels,
    });
    const soleGap = {
      id: "i1",
      number: 1,
      title: "Ready issue",
      body: "Body",
      state: "open",
      url: "https://github.com/org/repo/issues/1",
      labels: soleLabels,
      currentLane: null,
      blockedReason: null,
      groomedRunId: "run-1",
      groomedIssueFingerprint: fingerprint,
      groomedEvidenceDigest: "d",
      groomedEvidenceScope: "none",
      groomingStaleAt: null,
      groomingStaleReasons: [],
      groomingVerifiedSha: null,
      admissionOverrideId: null,
      commentsCount: 0,
      repository: { fullName: "org/repo" },
    };
    const readyRun = (over: Record<string, unknown> = {}) => ({
      id: "run-1",
      status: "completed",
      stage: "applied",
      dryRun: false,
      validatedOutput: {
        readiness: { ready: true, admission: "implementation", lane: "local", evidenceDigest: "d", reasons: [] },
        verdict: { lane: { id: "local" } },
      },
      ...over,
    });

    beforeEach(() => {
      setLaneConfig({
        lanes: [
          { id: "local", title: "Local", claimable: true, role: "default" },
          { id: "backlog", title: "Backlog", claimable: false },
        ],
      });
    });

    afterEach(() => {
      delete process.env.DISPATCH_QUEUE_ADMISSION_MODE;
      resetLaneConfig();
    });

    it("attaches laneFill from the baseline run's stored verdict", async () => {
      mocks.issueFindMany.mockResolvedValue([soleGap]);
      mocks.groomingRunFindMany.mockResolvedValue([readyRun()]);
      expect(await selectGroomingCandidate()).toMatchObject({ number: 1, laneFill: { lane: "local", runId: "run-1" } });
    });

    it("attaches no laneFill when the baseline run is partial", async () => {
      mocks.issueFindMany.mockResolvedValue([soleGap]);
      mocks.groomingRunFindMany.mockResolvedValue([readyRun({ status: "partial" })]);
      const result = await selectGroomingCandidate();
      expect(result).toMatchObject({ number: 1, selectionReason: "classification" });
      expect(result!.laneFill).toBeUndefined();
    });

    it("attaches no laneFill when priority is also missing", async () => {
      mocks.issueFindMany.mockResolvedValue([{ ...soleGap, labels: ["status/ready"] }]);
      mocks.groomingRunFindMany.mockResolvedValue([readyRun()]);
      const result = await selectGroomingCandidate();
      expect(result).toMatchObject({ number: 1 });
      expect(result!.laneFill).toBeUndefined();
    });

    it("attaches no laneFill when admission withholds the not-ready baseline", async () => {
      process.env.DISPATCH_QUEUE_ADMISSION_MODE = "enforce";
      mocks.issueFindMany.mockResolvedValue([soleGap]);
      mocks.groomingRunFindMany.mockResolvedValue([
        readyRun({
          validatedOutput: {
            readiness: { ready: false, admission: null, lane: null, evidenceDigest: "d", reasons: ["not ready"] },
            verdict: { lane: { id: "local" } },
          },
        }),
      ]);
      const result = await selectGroomingCandidate({ freshnessBackfill: true, admissionRegroom: true });
      expect(result).toMatchObject({ number: 1 });
      expect(result!.laneFill).toBeUndefined();
    });

    it("attaches no laneFill for a targeted selection", async () => {
      mocks.issueFindMany.mockResolvedValue([soleGap]);
      mocks.groomingRunFindMany.mockResolvedValue([readyRun()]);
      const result = await selectGroomingCandidate({ issueNumber: 1 });
      expect(result).toMatchObject({ number: 1, selectionReason: "targeted" });
      expect(result!.laneFill).toBeUndefined();
    });
  });

  describe("a missing agent claim is not a grooming trigger (#1771)", () => {
    const labels = ["status/ready", "priority/p1"];
    const fingerprint = computeGroomingIssueFingerprint({ title: "Ready issue", body: "Body", state: "open", labels });
    /** Fully triaged, ready, unclaimed, with a freshness baseline. */
    const unclaimed = {
      title: "Ready issue",
      body: "Body",
      state: "open",
      url: "https://github.com/org/repo/issues/1",
      labels,
      currentLane: "local",
      blockedReason: null,
      groomedRunId: "run-1",
      groomedIssueFingerprint: fingerprint,
      groomedEvidenceDigest: "d",
      groomedEvidenceScope: "paths",
      groomingStaleAt: null,
      groomingStaleReasons: [],
      groomingVerifiedSha: "a".repeat(40),
      admissionOverrideId: null,
      commentsCount: 0,
      repository: { fullName: "org/repo" },
    };
    const readyRun = (over: Record<string, unknown> = {}) => ({
      id: "run-1",
      status: "completed",
      stage: "applied",
      dryRun: false,
      validatedOutput: { readiness: { ready: true, admission: "implementation", lane: "local", evidenceDigest: "d", reasons: [] } },
      ...over,
    });
    const hosted = { freshnessBackfill: true, admissionRegroom: true };

    beforeEach(() => {
      mocks.groomingRunFindMany.mockResolvedValue([]);
      // The exemption requires a configured, claimable lane, so the fixture's
      // "local" lane must exist; the others cover the fail-closed shapes.
      setLaneConfig({
        lanes: [
          { id: "local", title: "Local", claimable: true, role: "default" },
          { id: "frontier", title: "Frontier", claimable: true, role: "escalation" },
          { id: "backlog", title: "Backlog", claimable: false },
          { id: "review-hold", title: "Review Hold", claimable: false },
        ],
        laneAliases: { normal: "local", parked: "backlog" },
      });
    });

    afterEach(() => {
      delete process.env.DISPATCH_QUEUE_ADMISSION_MODE;
      resetLaneConfig();
    });

    it("leaves a prepared ready issue alone in every admission mode, for being unclaimed is not a gap", async () => {
      // The admission mode must not decide this: `off` and `audit` withhold
      // nothing, so they cannot be the reason a result counts as current.
      for (const mode of ["off", "audit", "enforce"]) {
        process.env.DISPATCH_QUEUE_ADMISSION_MODE = mode;
        mocks.issueFindMany.mockResolvedValue([{ ...unclaimed, id: "i1", number: 1 }]);
        mocks.groomingRunFindMany.mockResolvedValue([readyRun()]);
        expect(await selectGroomingCandidate(hosted)).toBeNull();
      }
    });

    it("also applies to a caller that opts out of admission re-grooming", async () => {
      mocks.issueFindMany.mockResolvedValue([{ ...unclaimed, id: "i1", number: 1 }]);
      mocks.groomingRunFindMany.mockResolvedValue([readyRun()]);
      expect(await selectGroomingCandidate()).toBeNull();
    });

    it("does not spend more than one run lookup on the exemption", async () => {
      mocks.issueFindMany.mockResolvedValue([
        { ...unclaimed, id: "i1", number: 1 },
        { ...unclaimed, id: "i2", number: 2, groomedRunId: "run-2" },
        // Claimed and fresh: nothing about it needs proving, so with the gate
        // off its run row is not part of the batch.
        { ...unclaimed, id: "i3", number: 3, labels: [...labels, "agent/bob"], groomedRunId: "run-3" },
      ]);
      mocks.groomingRunFindMany.mockResolvedValue([readyRun(), readyRun({ id: "run-2" })]);
      expect(await selectGroomingCandidate(hosted)).toBeNull();
      expect(mocks.groomingRunFindMany).toHaveBeenCalledTimes(1);
      expect(mocks.groomingRunFindMany.mock.calls[0][0]).toMatchObject({ where: { id: { in: ["run-1", "run-2"] } } });
    });

    it("gives the tick to real work instead of an unclaimed fully prepared issue", async () => {
      mocks.issueFindMany.mockResolvedValue([
        { ...unclaimed, id: "i1", number: 1 },
        { ...unclaimed, id: "i2", number: 2, labels: ["status/ready"] },
      ]);
      mocks.groomingRunFindMany.mockResolvedValue([readyRun()]);
      expect(await selectGroomingCandidate(hosted)).toMatchObject({ number: 2, selectionReason: "classification" });
    });

    it("still grooms a baseline-less unclaimed issue, without a run lookup", async () => {
      mocks.issueFindMany.mockResolvedValue([
        { ...unclaimed, id: "i1", number: 1, groomedRunId: null, groomedIssueFingerprint: null },
      ]);
      expect(await selectGroomingCandidate(hosted)).toMatchObject({ number: 1, selectionReason: "classification" });
      expect(mocks.groomingRunFindMany).not.toHaveBeenCalled();
    });

    it("still grooms an unclaimed issue the freshness pass marked stale", async () => {
      mocks.issueFindMany.mockResolvedValue([
        { ...unclaimed, id: "i1", number: 1, groomingStaleAt: new Date(), groomingStaleReasons: ["human_comment"] },
      ]);
      expect(await selectGroomingCandidate(hosted)).toMatchObject({ number: 1, selectionReason: "stale" });
    });

    it("still grooms an unclaimed issue the admission gate withholds, and says why", async () => {
      process.env.DISPATCH_QUEUE_ADMISSION_MODE = "enforce";
      mocks.issueFindMany.mockResolvedValue([{ ...unclaimed, id: "i1", number: 1 }]);
      mocks.groomingRunFindMany.mockResolvedValue([readyRun({ status: "partial" })]);
      expect(await selectGroomingCandidate(hosted)).toMatchObject({ number: 1, selectionReason: "admission_withheld" });
    });

    it("still grooms an unclaimed issue whose cached state no longer matches its baseline", async () => {
      // An edit the freshness pass has not recorded yet: the fingerprint check is
      // what keeps an issue a claim cannot prove current inside the cooldown.
      mocks.issueFindMany.mockResolvedValue([{ ...unclaimed, id: "i1", number: 1, body: "Edited by a human." }]);
      mocks.groomingRunFindMany.mockResolvedValue([readyRun()]);
      expect(await selectGroomingCandidate(hosted)).toMatchObject({ number: 1, selectionReason: "classification" });
    });

    it("still grooms an unpinned result, a dry-run/partial/failed receipt, and an unreadiness", async () => {
      // The gate is off here on purpose: the receipts, not the mode, are the evidence.
      process.env.DISPATCH_QUEUE_ADMISSION_MODE = "off";
      const notCurrent: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
        ["unpinned result", { groomingVerifiedSha: null }, {}],
        ["dry run", {}, { dryRun: true }],
        ["partial apply", {}, { status: "partial" }],
        ["failed run", {}, { status: "failed" }],
        ["unapplied stage", {}, { stage: "evidence" }],
        ["missing readiness", {}, { validatedOutput: null }],
        ["not-ready plan", {}, { validatedOutput: { readiness: { ready: false, admission: null, lane: null, evidenceDigest: "d", reasons: ["needs info"] } } }],
        ["evidence mismatch", {}, { validatedOutput: { readiness: { ready: true, admission: "implementation", lane: "local", evidenceDigest: "other", reasons: [] } } }],
      ];
      for (const [label, rowOver, runOver] of notCurrent) {
        mocks.issueFindMany.mockResolvedValue([{ ...unclaimed, ...rowOver, id: "i1", number: 1 }]);
        mocks.groomingRunFindMany.mockResolvedValue([readyRun(runOver)]);
        expect(await selectGroomingCandidate(hosted), label).toMatchObject({ number: 1, selectionReason: "classification" });
      }
    });

    it("still grooms an unclaimed issue whose baseline run row is gone", async () => {
      mocks.issueFindMany.mockResolvedValue([{ ...unclaimed, id: "i1", number: 1 }]);
      mocks.groomingRunFindMany.mockResolvedValue([]);
      expect(await selectGroomingCandidate(hosted)).toMatchObject({ number: 1, selectionReason: "classification" });
    });

    it("still grooms an escalation-only result that is not on the escalation lane", async () => {
      mocks.issueFindMany.mockResolvedValue([{ ...unclaimed, id: "i1", number: 1 }]);
      mocks.groomingRunFindMany.mockResolvedValue([
        readyRun({ validatedOutput: { readiness: { ready: true, admission: "escalation", lane: "local", evidenceDigest: "d", reasons: [] } } }),
      ]);
      expect(await selectGroomingCandidate(hosted)).toMatchObject({ number: 1, selectionReason: "classification" });
    });

    it("leaves an unclaimed issue admitted by a current operator override alone", async () => {
      const overrideId = "override-1";
      mocks.issueFindMany.mockResolvedValue([
        { ...unclaimed, id: "i1", number: 1, groomedRunId: overrideId, admissionOverrideId: overrideId, groomedEvidenceScope: "global" },
      ]);
      // No GroomingRun: an override IS the baseline, and it vouches for the row.
      expect(await selectGroomingCandidate(hosted)).toBeNull();
      expect(mocks.groomingRunFindMany).not.toHaveBeenCalled();
    });

    it("still grooms an unclaimed issue that is also missing a lane", async () => {
      mocks.issueFindMany.mockResolvedValue([
        { ...unclaimed, id: "i1", number: 1, currentLane: null },
      ]);
      mocks.groomingRunFindMany.mockResolvedValue([readyRun()]);
      expect(await selectGroomingCandidate(hosted)).toMatchObject({ number: 1, selectionReason: "classification" });
    });

    it("still grooms an unclaimed issue on a retired, unknown or non-claimable lane", async () => {
      // Admission returns `admitted` for an implementation-ready plan whatever
      // the lane, and the fingerprint ignores currentLane — so without the
      // configured-claimable-lane condition these unroutable rows would be
      // exempted and never groomed back onto a real lane.
      process.env.DISPATCH_QUEUE_ADMISSION_MODE = "off";
      const unroutable = [
        ["retired unmapped lane id", "legacy"],
        ["unknown lane id", "quantum"],
        ["configured non-claimable lane", "review-hold"],
        ["alias to the backlog lane", "parked"],
      ] as const;
      for (const [label, lane] of unroutable) {
        mocks.issueFindMany.mockResolvedValue([{ ...unclaimed, id: "i1", number: 1, currentLane: lane }]);
        mocks.groomingRunFindMany.mockResolvedValue([readyRun()]);
        expect(await selectGroomingCandidate(hosted), label).toMatchObject({ number: 1, selectionReason: "classification" });
      }
      // An unroutable lane can never win the exemption, so no run lookup either.
      expect(mocks.groomingRunFindMany).not.toHaveBeenCalled();
    });

    it("exempts an unclaimed issue whose lane is a valid alias of a claimable lane", async () => {
      mocks.issueFindMany.mockResolvedValue([
        { ...unclaimed, id: "i1", number: 1, currentLane: "normal" },
      ]);
      mocks.groomingRunFindMany.mockResolvedValue([readyRun()]);
      expect(await selectGroomingCandidate(hosted)).toBeNull();
    });

    it("keeps a targeted run eligible for a prepared issue on a retired lane", async () => {
      mocks.issueFindMany.mockResolvedValue([
        { ...unclaimed, id: "i1", number: 1, currentLane: "legacy" },
      ]);
      mocks.groomingRunFindMany.mockResolvedValue([readyRun()]);
      expect(await selectGroomingCandidate({ issueNumber: 1 })).toMatchObject({ number: 1, selectionReason: "targeted" });
    });
  });

  describe("excluded-label filter (#1604)", () => {
    afterEach(() => {
      delete process.env.DISPATCH_EXCLUDED_LABELS;
    });

    it("keeps DISPATCH_EXCLUDED_LABELS issues out of the candidate query", async () => {
      process.env.DISPATCH_EXCLUDED_LABELS = "wontfix, duplicate";
      await selectGroomingCandidate();
      const where = mocks.issueFindMany.mock.calls[0][0].where;
      const andClauses: unknown[] = Array.isArray(where.AND) ? where.AND : where.AND ? [where.AND] : [];
      expect(andClauses).toEqual(
        expect.arrayContaining([{ NOT: { labels: { hasSome: ["wontfix", "duplicate"] } } }]),
      );
    });

    it("adds no excluded-label clause when DISPATCH_EXCLUDED_LABELS is unset", async () => {
      await selectGroomingCandidate();
      const where = mocks.issueFindMany.mock.calls[0][0].where;
      const andClauses: unknown[] = Array.isArray(where.AND) ? where.AND : where.AND ? [where.AND] : [];
      // The Renovate and umbrella exclusions nest under NOT.OR; only the
      // excluded-label filter puts labels.hasSome directly inside a NOT.
      const labelExclusions = andClauses.filter(
        (clause) => (clause as { NOT?: { labels?: { hasSome?: unknown } } }).NOT?.labels?.hasSome,
      );
      expect(labelExclusions).toHaveLength(0);
    });

    it("does not exempt a targeted groom from the exclusion", async () => {
      process.env.DISPATCH_EXCLUDED_LABELS = "wontfix";
      await selectGroomingCandidate({ issueNumber: 9 });
      const where = mocks.issueFindMany.mock.calls[0][0].where;
      expect(where.AND).toEqual(
        expect.arrayContaining([{ NOT: { labels: { hasSome: ["wontfix"] } } }]),
      );
    });

    it("never selects an excluded-label issue as the grooming candidate", async () => {
      process.env.DISPATCH_EXCLUDED_LABELS = "wontfix";
      const rows = [
        {
          number: 10,
          title: "Excluded issue",
          url: "https://github.com/org/repo/issues/10",
          labels: ["wontfix"],
          currentLane: null,
          repository: { fullName: "org/repo" },
        },
        {
          number: 20,
          title: "Comparable issue",
          url: "https://github.com/org/repo/issues/20",
          labels: ["chore"],
          currentLane: null,
          repository: { fullName: "org/repo" },
        },
      ];
      // Both rows score the same, so the lowest issue number wins when both
      // are candidates — the excluded row would be selected without the
      // filter. The fake honours the clause the query actually carries, so
      // the excluded row drops out because of the filter, not the fixture.
      mocks.issueFindMany.mockImplementation(async (args: { where?: Record<string, unknown> }) => {
        const and = args.where?.AND;
        const clauses: unknown[] = Array.isArray(and) ? and : and ? [and] : [];
        const excluded = clauses
          .map((clause) => (clause as { NOT?: { labels?: { hasSome?: unknown } } }).NOT?.labels?.hasSome)
          .filter((hasSome): hasSome is string[] => Array.isArray(hasSome));
        return rows.filter((row) => !excluded.some((set) => row.labels.some((label) => set.includes(label))));
      });

      const result = await selectGroomingCandidate();

      expect(result?.number).toBe(20);
    });
  });

  describe("lane-availability backlog routing (#1955)", () => {
    beforeEach(() => {
      setLaneConfig({
        lanes: [
          { id: "local", title: "Local", claimable: true, role: "default" },
          {
            id: "frontier",
            title: "Frontier",
            claimable: true,
            availability: "disabled",
            fallbackPolicy: "backlog",
          },
          { id: "backlog", title: "Backlog", claimable: false },
        ],
      });
    });

    afterEach(() => {
      resetLaneConfig();
    });

    it("treats a fully classified ready issue on a backlog-policy lane as a backlog candidate", async () => {
      mocks.issueFindMany.mockResolvedValue([
        {
          id: "issue-1",
          number: 1,
          title: "Ready on disabled lane",
          url: "https://github.com/org/repo/issues/1",
          labels: ["status/ready", "priority/p1"],
          currentLane: "frontier",
          blockedReason: null,
          groomedIssueFingerprint: "fp",
          groomingStaleAt: null,
          repository: { fullName: "org/repo" },
        },
      ]);

      const result = await selectGroomingCandidate();

      expect(result).not.toBeNull();
      expect(result!.number).toBe(1);
      expect(result!.selectionReason).toBe("classification");
      // The run pins the lane write to this stored lane (#1955 backlog hold).
      expect(result!.laneRoutedToBacklog).toBe(true);
    });

    it("does not treat a wait-policy held issue as a backlog candidate", async () => {
      setLaneConfig({
        lanes: [
          { id: "local", title: "Local", claimable: true, role: "default" },
          {
            id: "frontier",
            title: "Frontier",
            claimable: true,
            availability: "disabled",
            fallbackPolicy: "wait",
          },
          { id: "backlog", title: "Backlog", claimable: false },
        ],
      });
      mocks.issueFindMany.mockResolvedValue([
        {
          id: "issue-1",
          number: 1,
          title: "Ready on disabled lane",
          url: "https://github.com/org/repo/issues/1",
          labels: ["status/ready", "priority/p1", "agent/alice"],
          currentLane: "frontier",
          blockedReason: null,
          groomedIssueFingerprint: "fp",
          groomingStaleAt: null,
          repository: { fullName: "org/repo" },
        },
      ]);

      const result = await selectGroomingCandidate();

      // A fully classified, fresh, claimed issue on a wait-held lane is
      // preserved on its configured lane: it is not backlog-routed and has no
      // grooming trigger.
      expect(result).toBeNull();
    });

    it("preserves a claimed issue on a backlog-policy lane instead of routing it to backlog", async () => {
      // The availability policies apply to unclaimed work: an issue carrying
      // an agent/* claim keeps its assignment and configured lane, and is not
      // a backlog grooming candidate (#1955 review).
      mocks.issueFindMany.mockResolvedValue([
        {
          id: "issue-1",
          number: 1,
          title: "Claimed on disabled lane",
          url: "https://github.com/org/repo/issues/1",
          labels: ["status/ready", "priority/p1", "agent/alice"],
          currentLane: "frontier",
          blockedReason: null,
          groomedIssueFingerprint: "fp",
          groomingStaleAt: null,
          repository: { fullName: "org/repo" },
        },
      ]);

      const result = await selectGroomingCandidate();

      expect(result).toBeNull();
    });

    it("treats a fallback-chain issue held on the backlog lane as a backlog candidate", async () => {
      // A "fallback" lane falls back to an unavailable "backlog"-policy lane:
      // the decision carries the origin lane's policy, but the terminal
      // outcome is work held on the backlog lane.
      setLaneConfig({
        lanes: [
          { id: "local", title: "Local", claimable: true, role: "default" },
          {
            id: "work",
            title: "Work",
            claimable: true,
            availability: "disabled",
            fallbackPolicy: "fallback",
            fallbackLane: "review",
          },
          {
            id: "review",
            title: "Review",
            claimable: true,
            availability: "disabled",
            fallbackPolicy: "backlog",
          },
          { id: "backlog", title: "Backlog", claimable: false },
        ],
      });
      mocks.issueFindMany.mockResolvedValue([
        {
          id: "issue-1",
          number: 1,
          title: "Ready behind an unavailable chain",
          url: "https://github.com/org/repo/issues/1",
          labels: ["status/ready", "priority/p1"],
          currentLane: "work",
          blockedReason: null,
          groomedIssueFingerprint: "fp",
          groomingStaleAt: null,
          repository: { fullName: "org/repo" },
        },
      ]);

      const result = await selectGroomingCandidate();

      expect(result).not.toBeNull();
      expect(result!.number).toBe(1);
      expect(result!.selectionReason).toBe("classification");
      // Terminal outcome is a hold on the backlog lane even though the decision
      // carries the origin lane's policy; the stored lane ("work") is preserved.
      expect(result!.laneRoutedToBacklog).toBe(true);
    });

    it("does not treat a chain issue held on a wait lane as a backlog candidate", async () => {
      setLaneConfig({
        lanes: [
          { id: "local", title: "Local", claimable: true, role: "default" },
          {
            id: "work",
            title: "Work",
            claimable: true,
            availability: "disabled",
            fallbackPolicy: "fallback",
            fallbackLane: "review",
          },
          {
            id: "review",
            title: "Review",
            claimable: true,
            availability: "disabled",
            fallbackPolicy: "wait",
          },
          { id: "backlog", title: "Backlog", claimable: false },
        ],
      });
      mocks.issueFindMany.mockResolvedValue([
        {
          id: "issue-1",
          number: 1,
          title: "Ready behind an unavailable chain",
          url: "https://github.com/org/repo/issues/1",
          labels: ["status/ready", "priority/p1"],
          currentLane: "work",
          blockedReason: null,
          groomedIssueFingerprint: "fp",
          groomingStaleAt: null,
          repository: { fullName: "org/repo" },
        },
      ]);

      const result = await selectGroomingCandidate();

      // The chain ends held on "review", not on the backlog lane: no backlog
      // transition happened. The unclaimed issue is still selected as a
      // claim-gap candidate, but never as a backlog-routed one.
      expect(result).not.toBeNull();
      expect(result!.laneRoutedToBacklog).toBe(false);
    });
  });
});
