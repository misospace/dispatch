import { describe, expect, it, vi, beforeEach } from "vitest";
import { TEST_AGENT_TOKEN as mockToken, makeDispatchEnvMock } from "@/test/route-helpers";

process.env.DISPATCH_AGENT_TOKEN = mockToken;

vi.mock("@/lib/dispatch-env", () => makeDispatchEnvMock());

const { mocks } = vi.hoisted(() => ({
  mocks: {
    deleteMany: vi.fn().mockResolvedValue({ count: 5 }),
    count: vi.fn().mockResolvedValue(0),
    snapshotDeleteMany: vi.fn().mockResolvedValue({ count: 0 }),
  },
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    issue: { deleteMany: mocks.deleteMany, count: mocks.count },
    groomingUndoSnapshot: { deleteMany: mocks.snapshotDeleteMany },
  },
}));

import { POST } from "./route";

describe("POST /api/issues/prune-closed — auth", () => {
  it("returns 401 when no authorization header is provided", async () => {
    const res = await POST(new Request("http://localhost/api/issues/prune-closed", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
    }));
    expect(res.status).toBe(401);
  });

  it("returns 401 when token is incorrect", async () => {
    const res = await POST(new Request("http://localhost/api/issues/prune-closed", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer wrong-token" },
    }));
    expect(res.status).toBe(401);
  });
});

describe("POST /api/issues/prune-closed — business logic", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.deleteMany.mockResolvedValue({ count: 3 });
    mocks.count.mockResolvedValue(0);
    mocks.snapshotDeleteMany.mockResolvedValue({ count: 0 });
  });

  it("prunes closed issues and returns count", async () => {
    const res = await POST(new Request("http://localhost/api/issues/prune-closed", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${mockToken}` },
    }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.prunedCount).toBe(3);
    expect(body.skippedWithUndoSnapshots).toBe(0);
    // Undo snapshots are live undo state: the bulk prune must never cascade
    // them away, so issues that carry one are excluded from the delete.
    expect(mocks.deleteMany).toHaveBeenCalledWith({
      where: {
        state: "closed",
        closedAt: expect.any(Object),
        groomingUndoSnapshots: { none: {} },
      },
    });
  });

  it("expires undo snapshots older than the same cutoff, so held issues are eventually reclaimed", async () => {
    mocks.snapshotDeleteMany.mockResolvedValue({ count: 4 });

    const res = await POST(new Request("http://localhost/api/issues/prune-closed", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${mockToken}` },
    }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.expiredUndoSnapshots).toBe(4);
    // Only undo state on a closed issue that is itself past the cutoff is
    // expired: live undo state (recent snapshots, or an open issue) is never
    // cleared, and the issue delete still refuses anything that carries a
    // row. Expiry is counted, so the removal is visible, not silent.
    expect(mocks.snapshotDeleteMany).toHaveBeenCalledWith({
      where: {
        createdAt: expect.objectContaining({ lt: expect.any(Date) }),
        issue: { state: "closed", closedAt: expect.objectContaining({ lt: expect.any(Date) }) },
      },
    });
    expect(mocks.deleteMany).toHaveBeenCalledWith({
      where: {
        state: "closed",
        closedAt: expect.any(Object),
        groomingUndoSnapshots: { none: {} },
      },
    });
  });

  it("skips issues with undo snapshot dependents and reports the held count", async () => {
    mocks.count.mockResolvedValue(2);
    mocks.deleteMany.mockResolvedValue({ count: 1 });

    const res = await POST(new Request("http://localhost/api/issues/prune-closed", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${mockToken}` },
    }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.prunedCount).toBe(1);
    expect(body.skippedWithUndoSnapshots).toBe(2);
    expect(mocks.count).toHaveBeenCalledWith({
      where: {
        state: "closed",
        closedAt: expect.any(Object),
        groomingUndoSnapshots: { some: {} },
      },
    });
  });

  it("respects DISPATCH_CLOSED_ISSUE_RETENTION_DAYS env var", async () => {
    process.env.DISPATCH_CLOSED_ISSUE_RETENTION_DAYS = "7";
    const res = await POST(new Request("http://localhost/api/issues/prune-closed", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${mockToken}` },
    }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.retentionDays).toBe(7);
    delete process.env.DISPATCH_CLOSED_ISSUE_RETENTION_DAYS;
  });
});
