import { describe, expect, it, vi, beforeEach } from "vitest";
import { TEST_AGENT_TOKEN as mockToken, makeDispatchEnvMock, authedRequest } from "@/test/route-helpers";

process.env.DISPATCH_AGENT_TOKEN = mockToken;

vi.mock("@/lib/dispatch-env", () => makeDispatchEnvMock());

const { mocks } = vi.hoisted(() => ({
  mocks: {
    parseRequeuePrFixInput: vi.fn(),
    requeuePrFixItem: vi.fn().mockResolvedValue({ id: "fix-1" }),
    isPrFixRepoArchived: vi.fn().mockResolvedValue(false),
  },
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {},
}));

vi.mock("@/lib/pr-fix-queue", () => {
  // Stands in for the lib's confirmation-refusal class so the route's
  // instanceof check exercises the real error contract.
  class PrFixRequeueConfirmationRequiredError extends Error {
    readonly snapshotToken: string;
    constructor(message: string, snapshotToken: string) {
      super(message);
      this.name = "PrFixRequeueConfirmationRequiredError";
      this.snapshotToken = snapshotToken;
    }
  }
  return {
    parseRequeuePrFixInput: mocks.parseRequeuePrFixInput,
    requeuePrFixItem: mocks.requeuePrFixItem,
    isPrFixRepoArchived: mocks.isPrFixRepoArchived,
    PrFixRequeueConfirmationRequiredError,
  };
});

import { POST } from "./route";
import { PrFixRequeueConfirmationRequiredError } from "@/lib/pr-fix-queue";
import { resetAuthCaches } from "@/lib/auth";

// Cast Request as NextRequest for type compatibility in tests
function asNextRequest(r: Request): any { return r; }

function postRequest(body: unknown, includeAuth = true) {
  return POST(asNextRequest(authedRequest("http://localhost/api/pr-fix-queue/requeue", { method: "POST", body, includeAuth })));
}

describe("POST /api/pr-fix-queue/requeue", () => {
  beforeEach(() => {
    delete process.env.DISPATCH_AUTH_MODE;
    resetAuthCaches();
    vi.clearAllMocks();
    mocks.parseRequeuePrFixInput.mockReturnValue({ repo: "org/repo", pr: 42, note: null, isPrMergedOrClosed: false });
    mocks.requeuePrFixItem.mockResolvedValue({ id: "fix-1", status: "QUEUED", lane: "NORMAL" });
    mocks.isPrFixRepoArchived.mockResolvedValue(false);
  });

  it("returns 401 when no auth header is present", async () => {
    const res = await postRequest({ repo: "org/repo", pr: 42 }, false);

    expect(res.status).toBe(401);
    const body = await res.json();
    expect(body.error).toBe("Unauthorized");
  });

  it("returns 401 for bad bearer token", async () => {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Authorization: "Bearer wrong-token",
    };
    const res = await POST(
      asNextRequest(new Request("http://localhost/api/pr-fix-queue/requeue", {
        method: "POST",
        headers,
        body: JSON.stringify({ repo: "org/repo", pr: 42 }),
      })),
    );

    expect(res.status).toBe(401);
  });

  it("returns 400 on malformed JSON", async () => {
    const res = await POST(
      asNextRequest(new Request("http://localhost/api/pr-fix-queue/requeue", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${mockToken}`,
        },
        body: "not-json",
      })),
    );

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe("Invalid JSON");
  });

  it("delegates validation errors from parseRequeuePrFixInput", async () => {
    mocks.parseRequeuePrFixInput.mockReturnValue({ error: "Missing required field: repo" });

    const res = await postRequest({ pr: 42 });

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe("Missing required field: repo");
    expect(mocks.requeuePrFixItem).not.toHaveBeenCalled();
  });

  it("requeues the item and returns it on success", async () => {
    mocks.requeuePrFixItem.mockResolvedValue({ id: "fix-1", status: "QUEUED", lane: "NORMAL" });

    const res = await postRequest({ repo: "org/repo", pr: 42, note: "retry after infra fix" });

    expect(res.status).toBe(200);
    expect(mocks.requeuePrFixItem).toHaveBeenCalled();
    const body = await res.json();
    expect(body.item).toMatchObject({ id: "fix-1", status: "QUEUED", lane: "NORMAL" });
  });

  it("returns 404 when item not found", async () => {
    mocks.requeuePrFixItem.mockResolvedValue(null);

    const res = await postRequest({ repo: "org/repo", pr: 42 });

    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.error).toBe("pr-fix item not found");
  });

  it("delegates a QUEUED item to the lib instead of refusing it up front (#1840)", async () => {
    // #1840: the route does not pre-filter on status — the lib owns the state
    // decision, and it accepts a QUEUED row whose current generation was
    // handed out (the stale acknowledged hand-out shape) once the operator
    // explicitly confirms the writer is dead.
    mocks.parseRequeuePrFixInput.mockReturnValue({
      repo: "org/repo",
      pr: 42,
      note: null,
      isPrMergedOrClosed: false,
      confirmWriterDead: true,
    });
    mocks.requeuePrFixItem.mockResolvedValue({ id: "fix-1", status: "QUEUED", lane: "NORMAL", generation: 4 });

    const res = await postRequest({ repo: "org/repo", pr: 42, confirmWriterDead: true });

    expect(res.status).toBe(200);
    expect(mocks.requeuePrFixItem).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ confirmWriterDead: true }),
    );
    const body = await res.json();
    expect(body.item).toMatchObject({ status: "QUEUED", generation: 4 });
  });

  it("returns 400 with the confirmation contract when a handed-out release lacks confirmWriterDead (#1840)", async () => {
    // The lib owns the confirmation gate; the route surfaces its refusal.
    mocks.requeuePrFixItem.mockRejectedValue(
      new Error(
        "Cannot requeue: generation 3 was handed out held by worker@3; releasing a handed-out generation requires explicit confirmation that its writer is dead — send confirmWriterDead: true",
      ),
    );

    const res = await postRequest({ repo: "org/repo", pr: 42 });

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain("requires explicit confirmation that its writer is dead");
    expect(body.error).toContain("confirmWriterDead: true");
    expect(body).not.toHaveProperty("confirmSnapshot");
  });

  it("surfaces the confirmation refusal's snapshot fingerprint as a structured field (#1849)", async () => {
    const snapshot = "0123456789abcdef".repeat(4);
    mocks.requeuePrFixItem.mockRejectedValue(
      new PrFixRequeueConfirmationRequiredError(
        "Cannot requeue: generation 3 was handed out held by worker@3; releasing a handed-out generation requires explicit confirmation that its writer is dead — send confirmWriterDead: true",
        snapshot,
      ),
    );

    const res = await postRequest({ repo: "org/repo", pr: 42 });

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain("requires explicit confirmation that its writer is dead");
    expect(body.confirmSnapshot).toBe(snapshot);
  });

  it("does not surface confirmSnapshot for an unrelated error carrying a snapshotToken property (#1849)", async () => {
    // Only the lib's confirmation-refusal class earns the structured field; a
    // lookalike property on any other error must not fake a confirmation refusal.
    mocks.requeuePrFixItem.mockRejectedValue(
      Object.assign(new Error("Cannot requeue: upstream PR is merged or closed"), {
        snapshotToken: "0123456789abcdef".repeat(4),
      }),
    );

    const res = await postRequest({ repo: "org/repo", pr: 42 });

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe("Cannot requeue: upstream PR is merged or closed");
    expect(body).not.toHaveProperty("confirmSnapshot");
  });

  it("passes an echoed snapshotToken through to the lib (#1849)", async () => {
    const snapshot = "fedcba9876543210".repeat(4);
    mocks.parseRequeuePrFixInput.mockReturnValue({
      repo: "org/repo",
      pr: 42,
      note: null,
      isPrMergedOrClosed: false,
      confirmWriterDead: true,
      snapshotToken: snapshot,
    });
    mocks.requeuePrFixItem.mockResolvedValue({ id: "fix-1", status: "QUEUED", lane: "NORMAL", generation: 4 });

    const res = await postRequest({ repo: "org/repo", pr: 42, confirmWriterDead: true, snapshotToken: snapshot });

    expect(res.status).toBe(200);
    expect(mocks.requeuePrFixItem).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ confirmWriterDead: true, snapshotToken: snapshot }),
    );
  });

  it("returns 400 when requeue is refused (e.g. upstream PR merged)", async () => {
    mocks.requeuePrFixItem.mockRejectedValue(new Error("Cannot requeue: upstream PR is merged or closed"));

    const res = await postRequest({ repo: "org/repo", pr: 42 });

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe("Cannot requeue: upstream PR is merged or closed");
  });

  it("unauthorized request does not call requeuePrFixItem", async () => {
    await postRequest({ repo: "org/repo", pr: 42 }, false);

    expect(mocks.requeuePrFixItem).not.toHaveBeenCalled();
  });

  it("passes the repo's archived state to the requeue guard (#1106)", async () => {
    mocks.isPrFixRepoArchived.mockResolvedValue(true);
    mocks.requeuePrFixItem.mockRejectedValue(new Error("Cannot requeue: repository is archived"));

    const res = await postRequest({ repo: "org/repo", pr: 42 });

    expect(mocks.isPrFixRepoArchived).toHaveBeenCalledWith("org/repo");
    expect(mocks.requeuePrFixItem).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ isRepoArchived: true }));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("Cannot requeue: repository is archived");
  });
});
