import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ auth: vi.fn() }));

vi.mock("@/lib/auth-next", () => ({ auth: mocks.auth }));

const { getSession } = await import("./session");

const session = {
  user: { name: "Alice", email: "alice@example.com", id: "subject-1" },
  expires: "2026-12-01T00:00:00.000Z",
};

describe("session helpers", () => {
  it("getSession returns the current session", async () => {
    mocks.auth.mockResolvedValue(session);
    expect(await getSession()).toBe(session);
  });

  it("getSession returns null when there is no session", async () => {
    mocks.auth.mockResolvedValue(null);
    expect(await getSession()).toBeNull();
  });
});
