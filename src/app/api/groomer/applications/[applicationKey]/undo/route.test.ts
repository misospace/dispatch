import { beforeEach, describe, expect, it, vi } from "vitest";

const { mocks } = vi.hoisted(() => ({
  mocks: {
    authorizeRequest: vi.fn(),
    undoGroomingApplication: vi.fn(),
    enforceRateLimit: vi.fn(),
  },
}));

vi.mock("@/lib/auth", () => ({
  authorizeRequest: mocks.authorizeRequest,
  authErrorResponse: vi.fn((auth: { forbidden?: boolean }) =>
    new Response(JSON.stringify({ error: auth.forbidden ? "Forbidden" : "Unauthorized" }), {
      status: auth.forbidden ? 403 : 401,
      headers: { "content-type": "application/json" },
    }),
  ),
}));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/rate-limit", () => ({ enforceRateLimit: mocks.enforceRateLimit }));
vi.mock("@/lib/groomer/undo", () => ({ undoGroomingApplication: mocks.undoGroomingApplication }));

import { POST } from "./route";

const context = { params: Promise.resolve({ applicationKey: "abc123" }) };

function request(body?: unknown) {
  return new Request("http://localhost/api/groomer/applications/abc123/undo", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function completed(outcome: "complete" | "partial" | "failed" | "already_undone") {
  return {
    status: "completed",
    outcome,
    steps: [{ step: "labels", status: "applied" }],
    auditLogId: "audit-1",
    applicationKey: "abc123",
    repoFullName: "org/repo",
    issueNumber: 42,
  };
}

describe("POST /api/groomer/applications/[applicationKey]/undo", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.authorizeRequest.mockResolvedValue({
      authorized: true,
      type: "basic",
      actor: "operator",
      throttleKey: "basic:operator",
    });
    mocks.enforceRateLimit.mockReturnValue(null);
    mocks.undoGroomingApplication.mockResolvedValue(completed("complete"));
  });

  it("rejects a worker-tier token", async () => {
    mocks.authorizeRequest.mockResolvedValue({ authorized: false, forbidden: true, requiredTier: "maintainer" });
    const response = await POST(request(), context);
    expect(response.status).toBe(403);
    expect(mocks.undoGroomingApplication).not.toHaveBeenCalled();
  });

  it("rejects an anonymous caller", async () => {
    mocks.authorizeRequest.mockResolvedValue({ authorized: false });
    const response = await POST(request(), context);
    expect(response.status).toBe(401);
    expect(mocks.undoGroomingApplication).not.toHaveBeenCalled();
  });

  it("returns the rate limiter response without undoing anything", async () => {
    const limited = new Response(JSON.stringify({ error: "Rate limit exceeded" }), { status: 429 });
    mocks.enforceRateLimit.mockReturnValue(limited);
    const response = await POST(request(), context);
    expect(response.status).toBe(429);
    expect(await response.json()).toEqual({ error: "Rate limit exceeded" });
    expect(mocks.undoGroomingApplication).not.toHaveBeenCalled();
  });

  it("rejects an invalid application key", async () => {
    const response = await POST(request(), { params: Promise.resolve({ applicationKey: "not a key!" }) });
    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe("Invalid application key");
    expect(mocks.undoGroomingApplication).not.toHaveBeenCalled();
  });

  it("rejects an over-long application key", async () => {
    const response = await POST(request(), { params: Promise.resolve({ applicationKey: "a".repeat(129) }) });
    expect(response.status).toBe(400);
    expect(mocks.undoGroomingApplication).not.toHaveBeenCalled();
  });

  it.each([
    ["unknown_application", 404],
    ["issue_missing", 404],
    ["busy", 409],
    ["issue_claimed", 409],
    ["no_inverse", 409],
    ["unsupported_mutation_class", 409],
    ["drift", 409],
    ["labels_unavailable", 503],
  ] as const)("maps the %s refusal to HTTP %i", async (reason, status) => {
    mocks.undoGroomingApplication.mockResolvedValue({
      status: "refused",
      reason,
      message: "refused",
      application: null,
    });
    const response = await POST(request(), context);
    expect(response.status).toBe(status);
    const body = await response.json();
    expect(body.error).toBe("refused");
    expect(body.outcome).toBe("refused");
    expect(body.reason).toBe(reason);
    expect(body.applicationKey).toBe("abc123");
    expect(body.repoFullName).toBeNull();
    expect(body.issueNumber).toBeNull();
  });

  it("names the refused application's repo and issue (#1738 review)", async () => {
    mocks.undoGroomingApplication.mockResolvedValue({
      status: "refused",
      reason: "drift",
      message: "refused",
      application: { repoFullName: "org/repo", issueNumber: 42 },
    });
    const response = await POST(request(), context);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: "refused",
      outcome: "refused",
      reason: "drift",
      applicationKey: "abc123",
      repoFullName: "org/repo",
      issueNumber: 42,
    });
  });

  it("returns the undo result on success", async () => {
    const response = await POST(request({ note: "operator asked" }), context);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      applicationKey: "abc123",
      outcome: "complete",
      repoFullName: "org/repo",
      issueNumber: 42,
      steps: [{ step: "labels", status: "applied" }],
      auditLogId: "audit-1",
    });
    expect(mocks.undoGroomingApplication).toHaveBeenCalledWith(
      expect.objectContaining({
        store: expect.anything(),
        github: expect.anything(),
        applicationStore: expect.anything(),
      }),
      { applicationKey: "abc123", actor: "operator", note: "operator asked" },
    );
  });

  it("returns 200 for an already-undone application", async () => {
    mocks.undoGroomingApplication.mockResolvedValue(completed("already_undone"));
    const response = await POST(request(), context);
    expect(response.status).toBe(200);
    expect((await response.json()).outcome).toBe("already_undone");
  });

  it("returns 409 for a partial undo, not a retryable 500 (#1738 review)", async () => {
    mocks.undoGroomingApplication.mockResolvedValue(completed("partial"));
    const response = await POST(request(), context);
    expect(response.status).toBe(409);
    const body = await response.json();
    expect(body.error).toBe("Undo partially applied");
    expect(body.outcome).toBe("partial");
    expect(body.applicationKey).toBe("abc123");
  });

  it("returns 500 for a nothing-landed failed undo", async () => {
    mocks.undoGroomingApplication.mockResolvedValue(completed("failed"));
    const response = await POST(request(), context);
    expect(response.status).toBe(500);
    const body = await response.json();
    expect(body.error).toBe("Undo did not complete");
    expect(body.outcome).toBe("failed");
    expect(body.applicationKey).toBe("abc123");
  });

  it("ignores an unreadable body and still undoes", async () => {
    const response = await POST(
      new Request("http://localhost/api/groomer/applications/abc123/undo", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "not json",
      }),
      context,
    );
    expect(response.status).toBe(200);
    expect(mocks.undoGroomingApplication).toHaveBeenCalledWith(expect.anything(), {
      applicationKey: "abc123",
      actor: "operator",
      note: undefined,
    });
  });

  it("returns 500 when the undo throws", async () => {
    mocks.undoGroomingApplication.mockRejectedValue(new Error("boom"));
    const response = await POST(request(), context);
    expect(response.status).toBe(500);
    expect((await response.json()).error).toBe("Failed to undo groomer application");
  });
});
