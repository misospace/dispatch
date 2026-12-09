// @vitest-environment node
import { describe, expect, it, vi, beforeEach } from "vitest";
import { TEST_AGENT_TOKEN as mockToken, makeDispatchEnvMock, authedRequest } from "@/test/route-helpers";

process.env.DISPATCH_AGENT_TOKEN = mockToken;

vi.mock("@/lib/dispatch-env", () => makeDispatchEnvMock());

const { mocks } = vi.hoisted(() => ({
  mocks: {
    repoFindUnique: vi.fn(),
    issueFindUnique: vi.fn(),
    issueUpdateMany: vi.fn(),
    createLifecycleEvent: vi.fn(),
    upsertLifecycleEvent: vi.fn(),
    invalidateGroomingForComment: vi.fn(),
    invalidateStaleAgentLabelClaimants: vi.fn(),
  },
}));

vi.mock("@/lib/groomer/freshness-invalidation", () => ({
  invalidateGroomingForComment: mocks.invalidateGroomingForComment,
}));

vi.mock("@/lib/pr-fix-queue/claimant-invalidation", () => ({
  invalidateStaleAgentLabelClaimants: mocks.invalidateStaleAgentLabelClaimants,
}));

vi.mock("@/lib/pr-fix-queue", () => ({
  normalizeQueueRepo: (repo: string) => repo.trim().toLowerCase(),
}));

vi.mock("@/lib/prisma", () => ({
  asPrFixQueueClient: (client: unknown) => client,
  prisma: {
    repository: { findUnique: mocks.repoFindUnique },
    issue: {
      findUnique: mocks.issueFindUnique,
      updateMany: mocks.issueUpdateMany,
    },
    issueLifecycleEvent: {
      create: mocks.createLifecycleEvent,
      upsert: mocks.upsertLifecycleEvent,
    },
  },
}));

import { POST } from "./route";
import { resetAuthCaches } from "@/lib/auth";
import { resetRateLimits } from "@/lib/rate-limit";
import crypto from "node:crypto";

const WEBHOOK_SECRET = "test-secret";

function makeIssuesEvent(overrides: Record<string, any> = {}) {
  return {
    action: "labeled",
    repository: { full_name: "org/repo" },
    issue: { number: 42 },
    label: { name: "type/bug" },
    ...overrides,
  };
}

function postRequest(body: unknown, headers: Record<string, string> = {}) {
  return POST(
    authedRequest("http://localhost/api/issues/webhook", {
      method: "POST",
      body,
      includeAuth: false,
      headers,
    }),
  );
}

/**
 * Builds a Request whose body bytes are exactly what the HMAC was computed
 * over, plus a valid x-hub-signature-256 header.
 */
function signedRequest(body: unknown, rawBody?: string, extraHeaders: Record<string, string> = {}) {
  const bodyStr = rawBody ?? JSON.stringify(body);
  const sig =
    "sha256=" + crypto.createHmac("sha256", WEBHOOK_SECRET).update(bodyStr).digest("hex");

  return new Request("http://localhost/api/issues/webhook", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-github-event": "issues",
      "x-hub-signature-256": sig,
      ...extraHeaders,
    },
    body: bodyStr,
  });
}

describe("POST /api/issues/webhook", () => {
  beforeEach(() => {
    delete process.env.DISPATCH_AUTH_MODE;
    delete process.env.WEBHOOK_SECRET;
    // Default to gateway mode so existing tests pass without signature headers.
    // Signature-specific tests below explicitly unset this.
    process.env.WEBHOOK_GATEWAY_MODE = "true";
    resetAuthCaches();
    resetRateLimits();
    vi.clearAllMocks();
    mocks.repoFindUnique.mockResolvedValue({ id: "repo-1", fullName: "org/repo" });
    mocks.issueFindUnique.mockResolvedValue({
      id: "issue-1",
      number: 42,
      repositoryId: "repo-1",
      labels: ["status/backlog"],
    });
    mocks.issueUpdateMany.mockResolvedValue({ count: 1 });
    mocks.createLifecycleEvent.mockResolvedValue({ id: "evt-1" });
    mocks.upsertLifecycleEvent.mockResolvedValue({ id: "evt-1" });
    mocks.invalidateStaleAgentLabelClaimants.mockResolvedValue({ invalidated: 0 });
  });

  describe("signature verification (fail-closed default)", () => {
    it("rejects with 503 when neither WEBHOOK_SECRET nor WEBHOOK_GATEWAY_MODE is configured", async () => {
      delete process.env.WEBHOOK_GATEWAY_MODE;

      const res = await postRequest(makeIssuesEvent(), {
        Authorization: `Bearer ${mockToken}`,
        "x-github-event": "issues",
      });

      expect(res.status).toBe(503);
      const body = await res.json();
      expect(body.error).toContain("not configured");
    });

    it("processes without signature when WEBHOOK_GATEWAY_MODE is true", async () => {
      // WEBHOOK_GATEWAY_MODE is already "true" from beforeEach
      delete process.env.WEBHOOK_SECRET;

      const res = await postRequest(makeIssuesEvent(), {
        Authorization: `Bearer ${mockToken}`,
        "x-github-event": "issues",
      });

      expect(res.status).toBe(200);
      expect(mocks.issueUpdateMany).toHaveBeenCalledTimes(1);
    });

    it("returns 401 when no auth header is present in gateway mode", async () => {
      const res = await postRequest(makeIssuesEvent(), { "x-github-event": "issues" });

      expect(res.status).toBe(401);
      const body = await res.json();
      expect(body.error).toBe("Unauthorized");
    });

    it("rejects with 401 when WEBHOOK_SECRET is set but no signature header", async () => {
      delete process.env.WEBHOOK_GATEWAY_MODE;
      process.env.WEBHOOK_SECRET = WEBHOOK_SECRET;

      const res = await postRequest(makeIssuesEvent(), { "x-github-event": "issues" });

      expect(res.status).toBe(401);
      const body = await res.json();
      expect(body.error).toContain("Missing x-hub-signature-256");
    });

    it("rejects with 401 when signature is invalid", async () => {
      delete process.env.WEBHOOK_GATEWAY_MODE;
      process.env.WEBHOOK_SECRET = WEBHOOK_SECRET;

      const res = await POST(
        new Request("http://localhost/api/issues/webhook", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-github-event": "issues",
            "x-hub-signature-256": "sha256=invalid",
          },
          body: JSON.stringify(makeIssuesEvent()),
        }),
      );

      expect(res.status).toBe(401);
      const body = await res.json();
      expect(body.error).toContain("Invalid webhook signature");
    });

    it("rejects with 401, not 500, for a non-ASCII signature of the expected string length (#1716)", async () => {
      delete process.env.WEBHOOK_GATEWAY_MODE;
      process.env.WEBHOOK_SECRET = WEBHOOK_SECRET;

      const res = await POST(
        new Request("http://localhost/api/issues/webhook", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-github-event": "issues",
            "x-hub-signature-256": `sha256=${"é".repeat(64)}`,
          },
          body: JSON.stringify(makeIssuesEvent()),
        }),
      );

      expect(res.status).toBe(401);
      const body = await res.json();
      expect(body.error).toContain("Invalid webhook signature");
    });
  });

  describe("label cache updates (valid signature)", () => {
    beforeEach(() => {
      delete process.env.WEBHOOK_GATEWAY_MODE;
      process.env.WEBHOOK_SECRET = WEBHOOK_SECRET;
    });

    it("adds the label and bumps lastSyncedAt on a valid HMAC labeled delivery", async () => {
      const res = await POST(signedRequest(makeIssuesEvent({ action: "labeled" })));

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.labels).toEqual(["status/backlog", "type/bug"]);
      expect(mocks.issueUpdateMany).toHaveBeenCalledWith({
        where: {
          repositoryId_number: { repositoryId: "repo-1", number: 42 },
          labels: { equals: ["status/backlog"] },
        },
        data: expect.objectContaining({
          labels: ["status/backlog", "type/bug"],
          lastSyncedAt: expect.any(Date),
        }),
      });
      expect(mocks.invalidateStaleAgentLabelClaimants).toHaveBeenCalledTimes(1);
      expect(mocks.invalidateStaleAgentLabelClaimants).toHaveBeenCalledWith(expect.anything(), {
        repo: "org/repo",
        issue: 42,
        labelsAfter: ["status/backlog", "type/bug"],
      });
    });

    it("keeps a committed label update successful when claimant invalidation fails", async () => {
      mocks.invalidateStaleAgentLabelClaimants.mockRejectedValueOnce(new Error("queue down"));
      const res = await POST(signedRequest(makeIssuesEvent({ action: "labeled" })));
      expect(res.status).toBe(200);
      expect(mocks.invalidateStaleAgentLabelClaimants).toHaveBeenCalledTimes(1);
    });

    it("removes the label on a valid HMAC unlabeled delivery", async () => {
      const res = await POST(
        signedRequest(
          makeIssuesEvent({ action: "unlabeled", label: { name: "status/backlog" } }),
        ),
      );

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.labels).toEqual([]);
      expect(mocks.issueUpdateMany).toHaveBeenCalledWith({
        where: {
          repositoryId_number: { repositoryId: "repo-1", number: 42 },
          labels: { equals: ["status/backlog"] },
        },
        data: expect.objectContaining({ labels: [] }),
      });
    });

    it("is a no-op when labeled with a label already present", async () => {
      const res = await POST(
        signedRequest(makeIssuesEvent({ action: "labeled", label: { name: "status/backlog" } })),
      );

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.labels).toEqual(["status/backlog"]);
      // Idempotent: the stored label set is written back unchanged.
      expect(mocks.issueUpdateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ labels: ["status/backlog"] }),
        }),
      );
    });

    it("ignores deliveries for untracked repos without touching the issue cache", async () => {
      mocks.repoFindUnique.mockResolvedValue(null);

      const res = await POST(signedRequest(makeIssuesEvent()));

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.message).toBe("Repo not tracked, ignored");
      expect(mocks.issueFindUnique).not.toHaveBeenCalled();
      expect(mocks.issueUpdateMany).not.toHaveBeenCalled();
    });

    it("ignores PR deliveries (issue.pull_request present) without touching the issue cache", async () => {
      const res = await POST(
        signedRequest(
          makeIssuesEvent({
            action: "labeled",
            issue: { number: 42, pull_request: { url: "https://github.com/org/repo/pull/42" } },
          }),
        ),
      );

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.message).toBe("Pull request event, ignored");
      expect(mocks.issueFindUnique).not.toHaveBeenCalled();
      expect(mocks.issueUpdateMany).not.toHaveBeenCalled();
    });

    it("ignores deliveries for unknown issue numbers without updating the cache", async () => {
      mocks.issueFindUnique.mockResolvedValue(null);

      const res = await POST(signedRequest(makeIssuesEvent()));

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.message).toBe("Issue not cached, ignored");
      expect(mocks.issueUpdateMany).not.toHaveBeenCalled();
    });
  });

  it("returns 400 when x-github-event header is missing", async () => {
    const res = await postRequest(makeIssuesEvent(), {
      Authorization: `Bearer ${mockToken}`,
    });

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe("Missing x-github-event header");
  });

  it("returns 400 for invalid JSON body", async () => {
    const res = await POST(
      new Request("http://localhost/api/issues/webhook", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${mockToken}`,
          "x-github-event": "issues",
        },
        body: "not-json",
      }),
    );

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe("Invalid JSON body");
  });

  it("returns 200 for unhandled event type", async () => {
    const res = await postRequest({ pull_request: { number: 42 } }, {
      Authorization: `Bearer ${mockToken}`,
      "x-github-event": "pull_request",
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.message).toContain("Unhandled event type");
    expect(mocks.repoFindUnique).not.toHaveBeenCalled();
  });

  it("ignores issues actions other than labeled/unlabeled", async () => {
    const res = await postRequest(makeIssuesEvent({ action: "opened" }), {
      Authorization: `Bearer ${mockToken}`,
      "x-github-event": "issues",
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.message).toContain("Only labeled/unlabeled");
    expect(mocks.repoFindUnique).not.toHaveBeenCalled();
    expect(mocks.issueUpdateMany).not.toHaveBeenCalled();
  });

  it("returns 500 on processing error without leaking internals", async () => {
    mocks.repoFindUnique.mockRejectedValue(new Error("db connection lost"));

    const res = await postRequest(makeIssuesEvent(), {
      Authorization: `Bearer ${mockToken}`,
      "x-github-event": "issues",
    });

    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.error).toBe("Webhook processing failed");
  });

  describe("issue_comment (grooming freshness, #1064)", () => {
    function commentEvent(overrides: Record<string, any> = {}) {
      return {
        action: "created",
        repository: { full_name: "org/repo" },
        issue: { number: 42 },
        comment: { user: { login: "joryirving" }, created_at: "2026-09-25T03:00:00Z" },
        ...overrides,
      };
    }
    const headers = { Authorization: `Bearer ${mockToken}`, "x-github-event": "issue_comment" };

    it("hands a new issue comment to the freshness invalidator", async () => {
      mocks.invalidateGroomingForComment.mockResolvedValue(true);
      const res = await postRequest(commentEvent(), headers);
      expect(res.status).toBe(200);
      expect((await res.json()).groomingStale).toBe(true);
      expect(mocks.invalidateGroomingForComment).toHaveBeenCalledWith({
        issueId: "issue-1",
        repoFullName: "org/repo",
        issueNumber: 42,
        author: "joryirving",
        createdAt: "2026-09-25T03:00:00Z",
      });
      expect(mocks.issueUpdateMany).not.toHaveBeenCalled();
    });

    it("ignores edits, PR comments and untracked issues", async () => {
      await postRequest(commentEvent({ action: "edited" }), headers);
      await postRequest(commentEvent({ issue: { number: 42, pull_request: {} } }), headers);
      mocks.issueFindUnique.mockResolvedValueOnce(null);
      const res = await postRequest(commentEvent(), headers);
      expect((await res.json()).message).toContain("not cached");
      expect(mocks.invalidateGroomingForComment).not.toHaveBeenCalled();
    });

    it("rejects a comment payload without an author", async () => {
      const res = await postRequest(commentEvent({ comment: { created_at: "2026-09-25T03:00:00Z" } }), headers);
      expect(res.status).toBe(400);
    });
  });
});

describe("POST /api/issues/webhook — lifecycle evidence (#1202)", () => {
  beforeEach(() => {
    delete process.env.DISPATCH_AUTH_MODE;
    delete process.env.WEBHOOK_GATEWAY_MODE;
    process.env.WEBHOOK_SECRET = WEBHOOK_SECRET;
    resetAuthCaches();
    resetRateLimits();
    vi.clearAllMocks();
    mocks.repoFindUnique.mockResolvedValue({ id: "repo-1", fullName: "org/repo" });
    mocks.issueFindUnique.mockResolvedValue({
      id: "issue-1",
      number: 42,
      repositoryId: "repo-1",
      labels: ["status/backlog"],
    });
    mocks.issueUpdateMany.mockResolvedValue({ count: 1 });
    mocks.createLifecycleEvent.mockResolvedValue({ id: "evt-1" });
    mocks.upsertLifecycleEvent.mockResolvedValue({ id: "evt-1" });
    mocks.invalidateStaleAgentLabelClaimants.mockResolvedValue({ invalidated: 0 });
  });

  const statusDelivery = makeIssuesEvent({
    action: "labeled",
    label: { name: "status/ready" },
    issue: { number: 42, updated_at: "2026-10-02T08:00:00Z" },
    sender: { login: "octocat" },
  });

  it("invalidates claimant evidence from the committed labels and swallows failures", async () => {
    mocks.invalidateStaleAgentLabelClaimants.mockRejectedValueOnce(new Error("queue down"));
    const res = await POST(signedRequest(statusDelivery));
    expect(res.status).toBe(200);
    expect(mocks.invalidateStaleAgentLabelClaimants).toHaveBeenCalledWith(expect.anything(), {
      repo: "org/repo",
      issue: 42,
      labelsAfter: ["status/backlog", "status/ready"],
    });
  });

  it("records a status label move with the delivery as its idempotency identity", async () => {
    const res = await POST(signedRequest(statusDelivery, undefined, { "x-github-delivery": "delivery-1" }));
    expect(res.status).toBe(200);

    expect(mocks.upsertLifecycleEvent).toHaveBeenCalledWith({
      where: { dedupeKey: "webhook|org/repo|42|delivery-1|status/ready" },
      create: expect.objectContaining({
        issueId: "issue-1",
        repoFullName: "org/repo",
        issueNumber: 42,
        kind: "status_changed",
        source: "webhook",
        actor: "octocat",
        fromStatus: "status/backlog",
        toStatus: "status/ready",
        sourceEventId: "delivery-1",
        // GitHub sends no per-label timestamp, so the issue's own updated_at
        // is the occurrence time — and the observation stays on the clock.
        occurredAt: new Date("2026-10-02T08:00:00Z"),
      }),
      update: {},
    });
    expect(mocks.createLifecycleEvent).not.toHaveBeenCalled();
  });

  it("upserts the same identity when GitHub redelivers", async () => {
    await POST(signedRequest(statusDelivery, undefined, { "x-github-delivery": "delivery-1" }));
    await POST(signedRequest(statusDelivery, undefined, { "x-github-delivery": "delivery-1" }));

    expect(mocks.upsertLifecycleEvent).toHaveBeenCalledTimes(2);
    const keys = mocks.upsertLifecycleEvent.mock.calls.map((call: any[]) => call[0].where.dedupeKey);
    expect(new Set(keys).size).toBe(1);
  });

  it("still records a move for a delivery that carries no delivery id", async () => {
    const res = await POST(signedRequest(statusDelivery));
    expect(res.status).toBe(200);

    // No source identity to key on, so the write is a plain insert and the
    // label-set check is what makes a repeat a no-op.
    expect(mocks.upsertLifecycleEvent).not.toHaveBeenCalled();
    expect(mocks.createLifecycleEvent).toHaveBeenCalledWith({
      data: expect.objectContaining({ kind: "status_changed", source: "webhook", sourceEventId: null }),
    });
  });

  it("records nothing for a non-status label", async () => {
    const res = await POST(signedRequest(makeIssuesEvent({ action: "labeled", label: { name: "type/bug" } })));
    expect(res.status).toBe(200);

    expect(mocks.issueUpdateMany).toHaveBeenCalled();
    expect(mocks.createLifecycleEvent).not.toHaveBeenCalled();
    expect(mocks.upsertLifecycleEvent).not.toHaveBeenCalled();
  });

  // `.filter()` returns a new array even when nothing was removed, so an
  // absent-label removal used to read as a phantom move on every redelivery —
  // unbounded, because such a hand-rolled delivery has no id to key on.
  it.each([
    ["with", { "x-github-delivery": "delivery-absent-label" }],
    ["without", {}],
  ])("records nothing when unlabeling a status label the cache does not carry (%s delivery id)", async (_label, headers) => {
    mocks.issueFindUnique.mockResolvedValue({
      id: "issue-1",
      number: 42,
      repositoryId: "repo-1",
      labels: ["status/ready", "type/bug"],
    });

    const res = await POST(
      signedRequest(
        makeIssuesEvent({ action: "unlabeled", label: { name: "status/in-review" } }),
        undefined,
        headers,
      ),
    );
    expect(res.status).toBe(200);

    // The cached label set is left exactly as it was.
    expect((await res.json()).labels).toEqual(["status/ready", "type/bug"]);
    expect(mocks.issueUpdateMany).toHaveBeenCalledWith({
      where: {
        repositoryId_number: { repositoryId: "repo-1", number: 42 },
        labels: { equals: ["status/ready", "type/bug"] },
      },
      data: expect.objectContaining({ labels: ["status/ready", "type/bug"] }),
    });
    expect(mocks.createLifecycleEvent).not.toHaveBeenCalled();
    expect(mocks.upsertLifecycleEvent).not.toHaveBeenCalled();
  });

  it("records exactly one event for a real status removal", async () => {
    const res = await POST(
      signedRequest(
        makeIssuesEvent({ action: "unlabeled", label: { name: "status/backlog" } }),
        undefined,
        { "x-github-delivery": "delivery-removal" },
      ),
    );
    expect(res.status).toBe(200);

    expect(mocks.upsertLifecycleEvent).toHaveBeenCalledTimes(1);
    expect(mocks.upsertLifecycleEvent).toHaveBeenCalledWith({
      where: { dedupeKey: "webhook|org/repo|42|delivery-removal|status/backlog" },
      create: expect.objectContaining({
        kind: "status_changed",
        source: "webhook",
        fromStatus: "status/backlog",
        toStatus: null,
      }),
      update: {},
    });
    expect(mocks.createLifecycleEvent).not.toHaveBeenCalled();
  });
});

describe("POST /api/issues/webhook — concurrent deliveries (#1220)", () => {
  beforeEach(() => {
    delete process.env.DISPATCH_AUTH_MODE;
    delete process.env.WEBHOOK_GATEWAY_MODE;
    process.env.WEBHOOK_SECRET = WEBHOOK_SECRET;
    resetAuthCaches();
    resetRateLimits();
    vi.clearAllMocks();
    mocks.repoFindUnique.mockResolvedValue({ id: "repo-1", fullName: "org/repo" });
    mocks.createLifecycleEvent.mockResolvedValue({ id: "evt-1" });
    mocks.upsertLifecycleEvent.mockResolvedValue({ id: "evt-1" });
    mocks.invalidateStaleAgentLabelClaimants.mockResolvedValue({ invalidated: 0 });
  });

  /**
   * In-memory label store with a real compare-and-swap, gating every write
   * until two reads have completed: both competing deliveries are forced to
   * compute their next label set from the original snapshot before either
   * writes — the exact stale-read interleaving a blind whole-array write
   * loses. The guarded update returns count 0 when the stored array no
   * longer equals the caller's snapshot, exercising the re-read/retry path.
   */
  function withContendedStore(initialLabels: string[]) {
    const store = { labels: [...initialLabels] };
    let reads = 0;
    let releaseWrites: () => void = () => {};
    const bothRead = new Promise<void>((resolve) => {
      releaseWrites = resolve;
    });

    mocks.issueFindUnique.mockImplementation(async () => {
      reads++;
      if (reads >= 2) releaseWrites();
      return {
        id: "issue-1",
        number: 42,
        repositoryId: "repo-1",
        labels: [...store.labels],
      };
    });

    mocks.issueUpdateMany.mockImplementation(async ({ where, data }: any) => {
      await bothRead;
      const expected = where?.labels?.equals as string[] | undefined;
      if (!expected || expected.join("\u0000") !== store.labels.join("\u0000")) {
        return { count: 0 };
      }
      store.labels = [...data.labels];
      return { count: 1 };
    });

    return { store, readsAfter: () => reads };
  }

  it("keeps both labels when two labeled deliveries read before either writes", async () => {
    const env = withContendedStore(["status/backlog"]);

    const [resA, resB] = await Promise.all([
      POST(signedRequest(makeIssuesEvent({ action: "labeled", label: { name: "type/bug" } }))),
      POST(
        signedRequest(makeIssuesEvent({ action: "labeled", label: { name: "priority/p2" } })),
      ),
    ]);

    expect(resA.status).toBe(200);
    expect(resB.status).toBe(200);
    // The losing delivery must have re-read and reapplied on the winner's state.
    expect(env.readsAfter()).toBeGreaterThanOrEqual(3);
    expect([...env.store.labels].sort()).toEqual(["priority/p2", "status/backlog", "type/bug"]);
  });

  it("keeps both changes when one delivery adds and the other removes a distinct label", async () => {
    const env = withContendedStore(["status/backlog", "priority/p2"]);

    const [resA, resB] = await Promise.all([
      POST(signedRequest(makeIssuesEvent({ action: "labeled", label: { name: "type/bug" } }))),
      POST(
        signedRequest(makeIssuesEvent({ action: "unlabeled", label: { name: "priority/p2" } })),
      ),
    ]);

    expect(resA.status).toBe(200);
    expect(resB.status).toBe(200);
    expect([...env.store.labels].sort()).toEqual(["status/backlog", "type/bug"]);
  });

  it("applies concurrent duplicate adds idempotently", async () => {
    const env = withContendedStore(["status/backlog"]);

    const [resA, resB] = await Promise.all([
      POST(signedRequest(makeIssuesEvent({ action: "labeled", label: { name: "type/bug" } }))),
      POST(signedRequest(makeIssuesEvent({ action: "labeled", label: { name: "type/bug" } }))),
    ]);

    expect(resA.status).toBe(200);
    expect(resB.status).toBe(200);
    expect(env.store.labels.filter((label) => label === "type/bug")).toHaveLength(1);
  });

  it("applies concurrent removal of an already-absent label idempotently", async () => {
    const env = withContendedStore(["status/backlog"]);

    const [resA, resB] = await Promise.all([
      POST(
        signedRequest(makeIssuesEvent({ action: "unlabeled", label: { name: "type/bug" } })),
      ),
      POST(
        signedRequest(makeIssuesEvent({ action: "unlabeled", label: { name: "priority/p2" } })),
      ),
    ]);

    expect(resA.status).toBe(200);
    expect(resB.status).toBe(200);
    expect([...env.store.labels].sort()).toEqual(["status/backlog"]);
  });

  it("returns 503 after exhausting bounded retries so GitHub redelivers", async () => {
    // A store that shifts under every read: each CAS misses, so the delivery
    // re-reads and recomputes until the attempt bound is spent.
    let reads = 0;
    mocks.issueFindUnique.mockImplementation(async () => {
      reads++;
      return {
        id: "issue-1",
        number: 42,
        repositoryId: "repo-1",
        labels: [`status/backlog`, `churn/${reads}`],
      };
    });
    mocks.issueUpdateMany.mockResolvedValue({ count: 0 });

    const res = await POST(
      signedRequest(makeIssuesEvent({ action: "labeled", label: { name: "type/bug" } })),
    );

    expect(res.status).toBe(503);
    expect(mocks.issueUpdateMany).toHaveBeenCalledTimes(5);
    // The initial read plus one re-read per failed attempt except the last.
    expect(mocks.issueFindUnique).toHaveBeenCalledTimes(5);
  });

  it("settles as uncached when the issue row is pruned during a retry", async () => {
    let reads = 0;
    mocks.issueFindUnique.mockImplementation(async () => {
      reads++;
      if (reads > 1) return null;
      return { id: "issue-1", number: 42, repositoryId: "repo-1", labels: ["status/backlog"] };
    });
    mocks.issueUpdateMany.mockResolvedValue({ count: 0 });

    const res = await POST(
      signedRequest(makeIssuesEvent({ action: "labeled", label: { name: "type/bug" } })),
    );

    expect(res.status).toBe(200);
    expect((await res.json()).message).toBe("Issue not cached, ignored");
    expect(mocks.issueUpdateMany).toHaveBeenCalledTimes(1);
  });
});
