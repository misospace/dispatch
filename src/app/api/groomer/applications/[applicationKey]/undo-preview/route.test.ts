import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  TEST_AGENT_TOKEN as mockToken,
  authedRequest,
  makeDispatchEnvMockWithSafeEqual,
} from "@/test/route-helpers";

const { mocks, WORKER_TOKEN } = vi.hoisted(() => ({
  WORKER_TOKEN: "worker-token",
  mocks: {
    findApplication: vi.fn(),
    listLandingRuns: vi.fn(),
    listSnapshots: vi.fn(),
    readIssue: vi.fn(),
    fetchLabels: vi.fn(),
  },
}));

vi.mock("@/lib/dispatch-env", () =>
  makeDispatchEnvMockWithSafeEqual(mockToken, { [WORKER_TOKEN]: "worker" }),
);

vi.mock("@/lib/prisma", () => ({
  prisma: { auditLog: { create: vi.fn(async () => ({})) } },
}));

vi.mock("@/lib/groomer/undo-preview-store", () => ({
  undoPreviewStore: {
    findApplication: mocks.findApplication,
    listLandingRuns: mocks.listLandingRuns,
    listSnapshots: mocks.listSnapshots,
    readIssue: mocks.readIssue,
  },
  undoPreviewGitHub: { fetchLabels: mocks.fetchLabels },
}));

import { GET } from "./route";
import { resetRateLimits } from "@/lib/rate-limit";

const FORBIDDEN_MESSAGE =
  "Forbidden: this endpoint requires a maintainer token (DISPATCH_AGENT_TOKEN); worker tokens (DISPATCH_WORKER_TOKEN) are restricted";

function request(options: { token?: string; includeAuth?: boolean } = {}) {
  return authedRequest("http://localhost/api/groomer/applications/key-1/undo-preview", {
    token: options.token ?? mockToken,
    includeAuth: options.includeAuth ?? true,
  });
}

function params(applicationKey = "key-1") {
  return Promise.resolve({ applicationKey });
}

describe("GET /api/groomer/applications/[applicationKey]/undo-preview", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetRateLimits();
    process.env.DISPATCH_AGENT_TOKEN = mockToken;
    mocks.findApplication.mockResolvedValue({
      applicationKey: "key-1",
      issueId: "issue-1",
      repoFullName: "org/repo",
      issueNumber: 42,
      status: "applied",
      groomingRunId: "run-2",
    });
    mocks.listLandingRuns.mockResolvedValue([
      {
        id: "run-2",
        mode: "auto",
        dryRun: false,
        applyOutcome: "applied",
        undoLandedAt: new Date("2026-02-02T00:00:00.000Z"),
      },
    ]);
    mocks.listSnapshots.mockResolvedValue([
      {
        stepName: "labels",
        outcome: "applied",
        labelsBefore: ["status/backlog"],
        labelsAfter: ["status/ready"],
        laneBefore: null,
        laneAfter: null,
        reasonBefore: null,
        reasonAfter: null,
        invalidated: false,
        groomingRunId: "run-2",
      },
    ]);
    mocks.readIssue.mockResolvedValue({
      currentLane: "backlog",
      needsInfoReason: null,
      blockedReason: null,
      notReadyReason: null,
    });
    mocks.fetchLabels.mockResolvedValue(["status/ready"]);
  });

  it("refuses a worker-tier token", async () => {
    const res = await GET(request({ token: WORKER_TOKEN }), { params: params() });

    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe(FORBIDDEN_MESSAGE);
    expect(mocks.findApplication).not.toHaveBeenCalled();
  });

  it("refuses an anonymous caller", async () => {
    const res = await GET(request({ includeAuth: false }), { params: params() });

    expect(res.status).toBe(401);
    expect((await res.json()).error).toBe("Unauthorized");
    expect(mocks.findApplication).not.toHaveBeenCalled();
  });

  it("refuses an invalid credential", async () => {
    const res = await GET(request({ token: "not-a-valid-token" }), { params: params() });

    expect(res.status).toBe(401);
    expect((await res.json()).error).toBe("Unauthorized");
    expect(mocks.findApplication).not.toHaveBeenCalled();
  });

  it("returns the inverse diff for an undoable application", async () => {
    const res = await GET(request(), { params: params() });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.applicationKey).toBe("key-1");
    expect(body.repoFullName).toBe("org/repo");
    expect(body.issueNumber).toBe(42);
    expect(body.undoable).toBe(true);
    expect(body.reason).toBeNull();
    expect(body.message).toBeNull();
    expect(body.dimensions).toHaveLength(1);
    expect(body.dimensions[0]).toMatchObject({
      stepName: "labels",
      field: "labels",
      state: "at-source",
      removals: ["status/ready"],
      additions: ["status/backlog"],
    });
  });

  it("returns 409 with the stale reason when the live state drifted", async () => {
    mocks.fetchLabels.mockResolvedValue(["status/ready", "type/bug"]);

    const res = await GET(request(), { params: params() });

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.outcome).toBe("refused");
    expect(body.undoable).toBe(false);
    expect(body.reason).toBe("stale");
    expect(body.error).toBe("the live state no longer matches the recorded post-state");
    expect(body.dimensions[0].state).toBe("drift");
  });

  it("returns 409 without a live read for an application that never landed", async () => {
    mocks.listLandingRuns.mockResolvedValue([]);

    const res = await GET(request(), { params: params() });

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.reason).toBe("not_undoable");
    expect(body.error).toBe("no landed mutation is recorded for this application key");
    expect(mocks.fetchLabels).not.toHaveBeenCalled();
  });

  it("returns 409 without a live read for a landed decomposition or closure", async () => {
    mocks.findApplication.mockResolvedValue({
      applicationKey: "key-1",
      issueId: "issue-1",
      repoFullName: "org/repo",
      issueNumber: 42,
      status: "applied",
      steps: { children: { status: "applied", children: { created: [{ number: 7 }], reused: [] } } },
      groomingRunId: "run-2",
    });

    const res = await GET(request(), { params: params() });

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.reason).toBe("unsupported_mutation_class");
    expect(body.undoable).toBe(false);
    expect(mocks.fetchLabels).not.toHaveBeenCalled();
    expect(mocks.readIssue).not.toHaveBeenCalled();
  });

  it("returns 409 with the in-progress reason for a claimed application", async () => {
    mocks.findApplication.mockResolvedValue({
      applicationKey: "key-1",
      issueId: "issue-1",
      repoFullName: "org/repo",
      issueNumber: 42,
      status: "in_progress",
      groomingRunId: "run-2",
    });

    const res = await GET(request(), { params: params() });

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.reason).toBe("in_progress");
    expect(body.error).toBe("this grooming application is still claimed and can still land");
    expect(mocks.fetchLabels).not.toHaveBeenCalled();
  });

  it("returns 409 with the in-progress reason for a claimed issue", async () => {
    mocks.listSnapshots.mockResolvedValue([
      {
        stepName: "lane",
        outcome: "applied",
        labelsBefore: [],
        labelsAfter: [],
        laneBefore: "backlog",
        laneAfter: "local",
        reasonBefore: null,
        reasonAfter: null,
        invalidated: false,
        groomingRunId: "run-2",
      },
    ]);
    mocks.fetchLabels.mockResolvedValue(["status/ready", "agent/worker"]);

    const res = await GET(request(), { params: params() });

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.reason).toBe("in_progress");
    expect(body.error).toBe("the issue is claimed by worker and work is in progress");
  });

  it("returns 409 with the in-progress reason when the claim landed after a label mutation", async () => {
    // The default snapshot is a label move; the claim adds a label the
    // post-state never recorded, so it reads as drift but is refused first
    // (#1846 review).
    mocks.fetchLabels.mockResolvedValue(["status/ready", "agent/worker"]);

    const res = await GET(request(), { params: params() });

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.reason).toBe("in_progress");
    expect(body.error).toBe("the issue is claimed by worker and work is in progress");
  });

  it("returns the inverse diff of a landed local-only mutation", async () => {
    mocks.listLandingRuns.mockResolvedValue([
      {
        id: "run-2",
        mode: "auto",
        dryRun: false,
        applyOutcome: "noop",
        undoLandedAt: new Date("2026-02-02T00:00:00.000Z"),
      },
    ]);
    mocks.listSnapshots.mockResolvedValue([
      {
        stepName: "lane",
        outcome: "noop",
        labelsBefore: [],
        labelsAfter: [],
        laneBefore: "backlog",
        laneAfter: "local",
        reasonBefore: null,
        reasonAfter: null,
        invalidated: false,
        groomingRunId: "run-2",
      },
    ]);
    mocks.readIssue.mockResolvedValue({
      currentLane: "local",
      needsInfoReason: null,
      blockedReason: null,
      notReadyReason: null,
    });

    const res = await GET(request(), { params: params() });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.undoable).toBe(true);
    expect(body.dimensions).toHaveLength(1);
    expect(body.dimensions[0]).toMatchObject({
      stepName: "lane",
      field: "currentLane",
      state: "at-source",
      restore: "backlog",
    });
  });

  it("returns 404 for an unknown application key", async () => {
    mocks.findApplication.mockResolvedValue(null);

    const res = await GET(request(), { params: params() });

    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.reason).toBe("unknown_application");
    expect(body.error).toBe("No grooming application found for that key");
    expect(mocks.fetchLabels).not.toHaveBeenCalled();
  });

  it("returns 400 for a malformed application key", async () => {
    const res = await GET(request(), { params: params("bad key!") });

    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("Invalid application key");
    expect(mocks.findApplication).not.toHaveBeenCalled();
  });
});
