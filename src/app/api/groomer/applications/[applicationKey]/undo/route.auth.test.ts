/**
 * Auth regression for the undo route (#1738 review): the real
 * `authorizeRequest` path, not a mocked authorization result. The undo is an
 * operator endpoint, so the dedicated groomer credential
 * (DISPATCH_GROOMER_TOKEN) is not accepted here even though the groomer
 * routes take it: a maintainer credential passes, a worker token is refused
 * 403 by the tier table, the groomer credential and an anonymous caller get
 * 401, and Basic-mode operator credentials pass.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { mocks } = vi.hoisted(() => ({
  mocks: {
    undoGroomingApplication: vi.fn(),
    enforceRateLimit: vi.fn(),
    checkRateLimit: vi.fn(),
  },
}));

vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/rate-limit", () => ({
  enforceRateLimit: mocks.enforceRateLimit,
  checkRateLimit: mocks.checkRateLimit,
}));
vi.mock("@/lib/groomer/undo", () => ({ undoGroomingApplication: mocks.undoGroomingApplication }));
vi.mock("@/lib/groomer/undo-store", () => ({
  undoStore: {},
  undoGitHub: {},
  undoApplicationStore: {},
  undoMutationGuard: {},
}));

import { resetAuthCaches } from "@/lib/auth";
import { POST } from "./route";

const MAINTAINER_TOKEN = "maint-token-1";
const WORKER_TOKEN = "work-token-1";
const GROOMER_TOKEN = "groom-token-1";

const context = { params: Promise.resolve({ applicationKey: "abc123" }) };

function request(headers: Record<string, string> = {}) {
  return new Request("http://localhost/api/groomer/applications/abc123/undo", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
  });
}

function completed() {
  return {
    status: "completed",
    outcome: "complete",
    steps: [],
    auditLogId: "audit-1",
    applicationKey: "abc123",
    repoFullName: "org/repo",
    issueNumber: 42,
  };
}

const TOKEN_ENV = [
  "DISPATCH_AGENT_TOKEN",
  "DISPATCH_MAINTAINER_TOKEN",
  "DISPATCH_WORKER_TOKEN",
  "DISPATCH_WORKER_TOKENS",
  "DISPATCH_GROOMER_TOKEN",
  "DISPATCH_AUTH_MODE",
  "DISPATCH_AUTH_USERNAME",
  "DISPATCH_AUTH_PASSWORD",
] as const;

describe("POST /api/groomer/applications/[applicationKey]/undo auth (#1738 review)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    for (const key of TOKEN_ENV) delete process.env[key];
    process.env.DISPATCH_AGENT_TOKEN = MAINTAINER_TOKEN;
    process.env.DISPATCH_WORKER_TOKEN = WORKER_TOKEN;
    process.env.DISPATCH_GROOMER_TOKEN = GROOMER_TOKEN;
    resetAuthCaches();
    mocks.enforceRateLimit.mockReturnValue(null);
    mocks.checkRateLimit.mockReturnValue({ allowed: true });
    mocks.undoGroomingApplication.mockResolvedValue(completed());
  });

  afterEach(() => {
    for (const key of TOKEN_ENV) delete process.env[key];
    resetAuthCaches();
  });

  it("admits the maintainer token and undoes", async () => {
    const response = await POST(request({ Authorization: `Bearer ${MAINTAINER_TOKEN}` }), context);
    expect(response.status).toBe(200);
    expect(mocks.undoGroomingApplication).toHaveBeenCalledTimes(1);
  });

  it("refuses a worker token with 403 and undoes nothing", async () => {
    const response = await POST(request({ Authorization: `Bearer ${WORKER_TOKEN}` }), context);
    expect(response.status).toBe(403);
    expect(mocks.undoGroomingApplication).not.toHaveBeenCalled();
  });

  it("refuses the dedicated groomer credential with 401 — the operator endpoint does not take scheduler credentials", async () => {
    const response = await POST(request({ Authorization: `Bearer ${GROOMER_TOKEN}` }), context);
    expect(response.status).toBe(401);
    expect(mocks.undoGroomingApplication).not.toHaveBeenCalled();
  });

  it("refuses an anonymous caller with 401", async () => {
    const response = await POST(request(), context);
    expect(response.status).toBe(401);
    expect(mocks.undoGroomingApplication).not.toHaveBeenCalled();
  });

  it("refuses an unknown bearer with 401", async () => {
    const response = await POST(request({ Authorization: "Bearer not-a-configured-token" }), context);
    expect(response.status).toBe(401);
    expect(mocks.undoGroomingApplication).not.toHaveBeenCalled();
  });

  it("admits Basic-mode operator credentials and refuses invalid ones there", async () => {
    process.env.DISPATCH_AUTH_MODE = "basic";
    process.env.DISPATCH_AUTH_USERNAME = "operator";
    process.env.DISPATCH_AUTH_PASSWORD = "passw0rd";
    resetAuthCaches();

    const basic = Buffer.from("operator:passw0rd").toString("base64");
    const admitted = await POST(request({ Authorization: `Basic ${basic}` }), context);
    expect(admitted.status).toBe(200);
    expect(mocks.undoGroomingApplication).toHaveBeenCalledTimes(1);

    mocks.undoGroomingApplication.mockClear();
    const invalid = Buffer.from("operator:wrong").toString("base64");
    const refused = await POST(request({ Authorization: `Basic ${invalid}` }), context);
    expect(refused.status).toBe(401);
    expect(mocks.undoGroomingApplication).not.toHaveBeenCalled();
  });
});