import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import {
  DispatchClientError,
} from "./mc-client";

const mockToken = "test-agent-token";
const mockBaseUrl = "http://localhost:3000";

function setEnv() {
  process.env.DISPATCH_URL = mockBaseUrl;
  process.env.DISPATCH_AGENT_TOKEN = mockToken;
}

function clearEnv() {
  delete process.env.DISPATCH_URL;
  delete process.env.DISPATCH_AGENT_TOKEN;
  delete process.env.DISPATCH_AGENT_NAME;
}

const mockIssue = {
  id: "issue-cuid-1",
  number: 42,
  title: "Fix the thing",
  body: "This is the body",
  state: "open",
  url: "https://github.com/org/repo/issues/42",
  labels: ["priority/p1", "status/backlog"],
  assignees: [],
  commentsCount: 3,
  createdAt: new Date("2025-01-01"),
  updatedAt: new Date("2025-01-02"),
  closedAt: null,
  lastSyncedAt: new Date("2025-01-02"),
  currentLane: "local",
  repository: { fullName: "org/repo" },
};

function jsonResponse(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function errorResponse(message: string, status = 500) {
  return new Response(JSON.stringify({ error: message }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

// A fetch that never settles until its signal aborts — models a stalled server.
function stalledFetch(): typeof fetch {
  return (_input, init) =>
    new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      if (!signal) {
        reject(new Error("fetch called without a signal"));
        return;
      }
      signal.addEventListener("abort", () => reject(signal.reason));
    });
}

// Headers arrive, then the body stalls: fetch resolves, but `text()` stays
// pending until the signal aborts (#1876 body-read finding).
function stalledBodyFetch(): typeof fetch {
  return (_input, init) => {
    const signal = init?.signal;
    if (!signal) {
      return Promise.reject(new Error("fetch called without a signal"));
    }
    const response = {
      ok: true,
      status: 200,
      headers: new Headers(),
      text: () =>
        new Promise<string>((_resolve, reject) => {
          if (signal.aborted) {
            reject(signal.reason);
            return;
          }
          signal.addEventListener("abort", () => reject(signal.reason));
        }),
    };
    return Promise.resolve(response as unknown as Response);
  };
}

describe("getDispatchConfig", () => {
  beforeEach(async () => {
    clearEnv();
    vi.resetModules();
    await import("./mc-client");
  });

  it("returns baseUrl and token when both are set", async () => {
    const { getDispatchConfig } = await import("./mc-client");
    process.env.DISPATCH_URL = mockBaseUrl;
    process.env.DISPATCH_AGENT_TOKEN = mockToken;
    const config = getDispatchConfig();
    expect(config.baseUrl).toBe(mockBaseUrl);
    expect(config.token).toBe(mockToken);
  });

  it("strips trailing slashes from baseUrl", async () => {
    const { getDispatchConfig } = await import("./mc-client");
    process.env.DISPATCH_URL = "http://localhost:3000/";
    process.env.DISPATCH_AGENT_TOKEN = mockToken;
    const config = getDispatchConfig();
    expect(config.baseUrl).toBe("http://localhost:3000");
  });

  it("throws when DISPATCH_URL is missing", async () => {
    const { getDispatchConfig } = await import("./mc-client");
    clearEnv();
    expect(() => getDispatchConfig()).toThrow(/DISPATCH_URL/);
  });

  it("throws when DISPATCH_AGENT_TOKEN is missing", async () => {
    const { getDispatchConfig } = await import("./mc-client");
    clearEnv();
    process.env.DISPATCH_URL = mockBaseUrl;
    expect(() => getDispatchConfig()).toThrow(/DISPATCH_AGENT_TOKEN/);
  });

  it("throws when both are missing", async () => {
    const { getDispatchConfig } = await import("./mc-client");
    clearEnv();
    expect(() => getDispatchConfig()).toThrow(/DISPATCH_URL/);
  });

  it("does not accept MISSION_CONTROL_URL as fallback", async () => {
    const { getDispatchConfig } = await import("./mc-client");
    clearEnv();
    process.env.MISSION_CONTROL_URL = "http://legacy-localhost:3000";
    process.env.MISSION_CONTROL_AGENT_TOKEN = "legacy-agent-token";
    expect(() => getDispatchConfig()).toThrow(/DISPATCH_URL/);
  });

  it("does not include legacy fallback hint in error message", async () => {
    const { getDispatchConfig } = await import("./mc-client");
    clearEnv();
    process.env.DISPATCH_AGENT_TOKEN = mockToken;
    try {
      getDispatchConfig();
      expect.fail("should have thrown");
    } catch (err: unknown) {
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).not.toMatch(/deprecated/i);
      expect((err as Error).message).toMatch(/DISPATCH_URL/);
    }
  });
});

describe("resolveAgentName", () => {
  beforeEach(async () => {
    clearEnv();
    vi.resetModules();
    await import("./mc-client");
  });

  it("returns explicit agentName when provided", async () => {
    const { resolveAgentName } = await import("./mc-client");
    expect(resolveAgentName("my-agent")).toBe("my-agent");
  });

  it("trims whitespace from explicit agentName", async () => {
    const { resolveAgentName } = await import("./mc-client");
    expect(resolveAgentName("  my-agent  ")).toBe("my-agent");
  });

  it("falls back to DISPATCH_AGENT_NAME when agentName is omitted", async () => {
    const { resolveAgentName } = await import("./mc-client");
    process.env.DISPATCH_AGENT_NAME = "env-agent";
    expect(resolveAgentName(undefined)).toBe("env-agent");
  });

  it("prefers explicit agentName over DISPATCH_AGENT_NAME", async () => {
    const { resolveAgentName } = await import("./mc-client");
    process.env.DISPATCH_AGENT_NAME = "env-agent";
    expect(resolveAgentName("explicit-agent")).toBe("explicit-agent");
  });

  it("returns undefined when both are missing", async () => {
    const { resolveAgentName } = await import("./mc-client");
    delete process.env.DISPATCH_AGENT_NAME;
    expect(resolveAgentName(undefined)).toBeUndefined();
  });

  it("returns undefined when agentName is empty string", async () => {
    const { resolveAgentName } = await import("./mc-client");
    expect(resolveAgentName("")).toBeUndefined();
  });

  it("returns undefined when agentName is whitespace only", async () => {
    const { resolveAgentName } = await import("./mc-client");
    expect(resolveAgentName("   ")).toBeUndefined();
  });

  it("uses DISPATCH_AGENT_NAME when explicit agentName is empty", async () => {
    const { resolveAgentName } = await import("./mc-client");
    process.env.DISPATCH_AGENT_NAME = "env-agent";
    expect(resolveAgentName("")).toBe("env-agent");
  });

  it("trims whitespace from DISPATCH_AGENT_NAME", async () => {
    const { resolveAgentName } = await import("./mc-client");
    process.env.DISPATCH_AGENT_NAME = "  env-agent  ";
    expect(resolveAgentName(undefined)).toBe("env-agent");
  });
});

describe("resolveIssue", () => {
  beforeEach(async () => {
    clearEnv();
    setEnv();
    vi.resetModules();
    await import("./mc-client");
    vi.restoreAllMocks();
  });

  it("returns issue data when found", async () => {
    const { resolveIssue } = await import("./mc-client");
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      jsonResponse([mockIssue]),
    );

    const result = await resolveIssue("org/repo", 42);

    expect(result.issueId).toBe("issue-cuid-1");
    expect(result.repoFullName).toBe("org/repo");
    expect(result.issueNumber).toBe(42);
    expect(result.title).toBe("Fix the thing");
    expect(result.url).toBe("https://github.com/org/repo/issues/42");
    expect(result.labels).toEqual(["priority/p1", "status/backlog"]);
    expect(result.status).toBe("status/backlog");
    expect(result.lane).toBe("local");
  });

  it("returns null status when no status label exists", async () => {
    const { resolveIssue } = await import("./mc-client");
    const issueNoStatus = { ...mockIssue, labels: ["priority/p1"] };
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      jsonResponse([issueNoStatus]),
    );

    const result = await resolveIssue("org/repo", 42);
    expect(result.status).toBeNull();
  });

  it("returns null lane when currentLane is undefined", async () => {
    const { resolveIssue } = await import("./mc-client");
    const issueNoLane = { ...mockIssue, currentLane: undefined };
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      jsonResponse([issueNoLane]),
    );

    const result = await resolveIssue("org/repo", 42);
    expect(result.lane).toBeNull();
  });

  it("throws 404 when issue not found in repo", async () => {
    const { resolveIssue } = await import("./mc-client");
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      jsonResponse([]),
    );

    await expect(resolveIssue("org/repo", 99)).rejects.toThrow(/not found/);
  });

  it("throws 404 with correct message when issue not found", async () => {
    const { resolveIssue } = await import("./mc-client");
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      jsonResponse([]),
    );

    await expect(resolveIssue("org/repo", 99)).rejects.toThrow("not found");
  });

  it("throws when API returns error", async () => {
    const { resolveIssue } = await import("./mc-client");
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      errorResponse("Internal server error", 500),
    );

    await expect(resolveIssue("org/repo", 42)).rejects.toThrow(/Internal server error/);
  });

  it("passes repo filter in query params", async () => {
    const { resolveIssue } = await import("./mc-client");
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      jsonResponse([mockIssue]),
    );

    await resolveIssue("my-org/my-repo", 42);

    expect(fetch).toHaveBeenCalledWith(
      expect.stringContaining("repo=my-org%2Fmy-repo"),
      expect.any(Object),
    );
  });
});

describe("claimIssue", () => {
  beforeEach(async () => {
    clearEnv();
    setEnv();
    vi.resetModules();
    await import("./mc-client");
    vi.restoreAllMocks();
  });

  it("calls resolve then POST /api/issues/claim", async () => {
    const { claimIssue } = await import("./mc-client");
    const fetchMock = vi.spyOn(globalThis, "fetch");
    fetchMock
      .mockResolvedValueOnce(jsonResponse([mockIssue])) // resolve
      .mockResolvedValueOnce(jsonResponse({ success: true, labels: ["agent/test-agent", "priority/p1", "status/backlog"] })); // claim

    const result = await claimIssue("org/repo", 42, "test-agent");

    expect(result.success).toBe(true);
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining("/api/issues/claim"),
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          issueId: "issue-cuid-1",
          repoFullName: "org/repo",
          issueNumber: 42,
          agentName: "test-agent",
          force: false,
        }),
      }),
    );
  });

  it("passes force=true when specified", async () => {
    const { claimIssue } = await import("./mc-client");
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(jsonResponse([mockIssue]))
      .mockResolvedValueOnce(jsonResponse({ success: true, labels: [] }));

    await claimIssue("org/repo", 42, "test-agent", true);

    const call = vi.mocked(fetch).mock.calls[1] as [string, RequestInit];
    const body = JSON.parse(call[1].body as string);
    expect(body.force).toBe(true);
  });

  it("throws when resolve fails", async () => {
    const { claimIssue } = await import("./mc-client");
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(jsonResponse([]));

    await expect(claimIssue("org/repo", 99, "test-agent")).rejects.toThrow(/not found/);
  });

  it("throws when claim API returns error", async () => {
    const { claimIssue } = await import("./mc-client");
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(jsonResponse([mockIssue]))
      .mockResolvedValueOnce(errorResponse("Conflict", 409));

    await expect(claimIssue("org/repo", 42, "test-agent")).rejects.toThrow(/Conflict/);
  });
});

describe("setIssueStatus", () => {
  beforeEach(async () => {
    clearEnv();
    setEnv();
    vi.resetModules();
    await import("./mc-client");
    vi.restoreAllMocks();
  });

  it("calls resolve then POST /api/issues/status", async () => {
    const { setIssueStatus } = await import("./mc-client");
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(jsonResponse([mockIssue]))
      .mockResolvedValueOnce(
        jsonResponse({ success: true, status: "status/in-progress", labels: ["agent/test-agent", "status/in-progress"] }),
      );

    const result = await setIssueStatus("org/repo", 42, "in-progress", "test-agent");

    expect(result.success).toBe(true);
    expect(result.status).toBe("status/in-progress");
  });

  it("includes agentName in request when provided", async () => {
    const { setIssueStatus } = await import("./mc-client");
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(jsonResponse([mockIssue]))
      .mockResolvedValueOnce(jsonResponse({ success: true, status: "", labels: [] }));

    await setIssueStatus("org/repo", 42, "done", "worker-1");

    const call = vi.mocked(fetch).mock.calls[1] as [string, RequestInit];
    const body = JSON.parse(call[1].body as string);
    expect(body.agentName).toBe("worker-1");
  });

  it("omits agentName when not provided", async () => {
    const { setIssueStatus } = await import("./mc-client");
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(jsonResponse([mockIssue]))
      .mockResolvedValueOnce(jsonResponse({ success: true, status: "", labels: [] }));

    await setIssueStatus("org/repo", 42, "done");

    const body = JSON.parse(
      (vi.mocked(fetch).mock.calls[1] as [string, RequestInit])[1].body as string,
    );
    expect(body.agentName).toBeUndefined();
  });

  it("includes blockedReason when setting blocked status", async () => {
    const { setIssueStatus } = await import("./mc-client");
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(jsonResponse([mockIssue]))
      .mockResolvedValueOnce(jsonResponse({ success: true, status: "status/blocked", labels: [] }));

    await setIssueStatus("org/repo", 42, "blocked", "worker-1", "Waiting on API team");

    const body = JSON.parse(
      (vi.mocked(fetch).mock.calls[1] as [string, RequestInit])[1].body as string,
    );
    expect(body.blockedReason).toBe("Waiting on API team");
  });
});

describe("claimWork", () => {
  beforeEach(async () => {
    clearEnv();
    setEnv();
    vi.resetModules();
    await import("./mc-client");
    vi.restoreAllMocks();
  });

  it("resolves, claims, and sets status in sequence", async () => {
    const { claimWork } = await import("./mc-client");
    // claimWork refreshes best-effort (#1037) then calls resolveIssue 2 times
    // (once directly + once inside setIssueStatus)
    // plus one POST to /api/issues/claim and one POST to /api/issues/status
    // = 5 fetch calls total
    const fetchMock = vi.spyOn(globalThis, "fetch");
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ success: true, repo: "org/repo", issueNumber: 42, action: "updated", error: null })) // refresh (best-effort)
      .mockResolvedValueOnce(jsonResponse([mockIssue]))  // resolve (claimWork)
      .mockResolvedValueOnce(jsonResponse({ success: true, labels: [] }))         // POST /api/issues/claim
      .mockResolvedValueOnce(jsonResponse([mockIssue])); // resolve (setIssueStatus -> resolveIssue)
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        success: true,
        status: "status/in-progress",
        labels: ["priority/p1", "agent/test-agent", "status/in-progress"],
      }),
    ); // POST /api/issues/status

    const result = await claimWork("org/repo", 42, "test-agent");

    expect(result.issueId).toBe("issue-cuid-1");
    expect(result.repoFullName).toBe("org/repo");
    expect(result.issueNumber).toBe(42);
    expect(result.title).toBe("Fix the thing");
    expect(result.url).toBe("https://github.com/org/repo/issues/42");
    // #1875: post-transition labels from the status call, not the pre-claim snapshot
    expect(result.labels).toEqual(["priority/p1", "agent/test-agent", "status/in-progress"]);
    expect(result.lane).toBe("local");
    expect(result.status).toBe("in-progress");
    expect(result.taskContract).toContain("[Task Contract]");
    expect(result.taskContract).toContain("#42");
    expect(result.taskContract).toContain("org/repo");
    // #1875: the contract prints the post-transition labels, same as result.labels
    expect(result.taskContract).toContain("Labels: priority/p1, agent/test-agent, status/in-progress");
    expect(result.taskContract).not.toContain("status/backlog");
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it("uses custom status when provided", async () => {
    const { claimWork } = await import("./mc-client");
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    fetchSpy
      .mockResolvedValueOnce(jsonResponse({ success: true, repo: "org/repo", issueNumber: 42, action: "updated", error: null })) // refresh (best-effort)
      .mockResolvedValueOnce(jsonResponse([mockIssue]))  // resolve
      .mockResolvedValueOnce(jsonResponse({ success: true, labels: [] }))         // claim
      .mockResolvedValueOnce(jsonResponse([mockIssue])); // resolve (inside setIssueStatus)
    fetchSpy.mockResolvedValueOnce(
      jsonResponse({ success: true, status: "status/in-review", labels: [] }),
    ); // set status

    const result = await claimWork("org/repo", 42, "test-agent", { status: "in-review" });

    expect(result.status).toBe("in-review");
    const call = vi.mocked(fetch).mock.calls[4] as [string, RequestInit];
    const body = JSON.parse(call[1].body as string);
    expect(body.status).toBe("in-review");
  });

  it("passes force to claimIssue", async () => {
    const { claimWork } = await import("./mc-client");
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    fetchSpy
      .mockResolvedValueOnce(jsonResponse({ success: true, repo: "org/repo", issueNumber: 42, action: "updated", error: null })) // refresh (best-effort)
      .mockResolvedValueOnce(jsonResponse([mockIssue]))  // resolve
      .mockResolvedValueOnce(jsonResponse({ success: true, labels: [] }))         // claim
      .mockResolvedValueOnce(jsonResponse([mockIssue])); // resolve (inside setIssueStatus)
    fetchSpy.mockResolvedValueOnce(jsonResponse({ success: true, status: "", labels: [] })); // set status

    await claimWork("org/repo", 42, "test-agent", { force: true });

    const call = vi.mocked(fetch).mock.calls[2] as [string, RequestInit];
    const body = JSON.parse(call[1].body as string);
    expect(body.force).toBe(true);
  });

  it("includes lane in task contract", async () => {
    const { claimWork } = await import("./mc-client");
    const escalatedIssue = { ...mockIssue, currentLane: "frontier" };
    // claimWork refreshes (best-effort) + calls resolveIssue 2 times + POST claim + POST status = 5 fetch calls
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    fetchSpy
      .mockResolvedValueOnce(jsonResponse({ success: true, repo: "org/repo", issueNumber: 42, action: "updated", error: null })) // refresh (best-effort)
      .mockResolvedValueOnce(jsonResponse([escalatedIssue]))  // resolve
    fetchSpy.mockResolvedValueOnce(jsonResponse({ success: true, labels: [] })); // claim
    fetchSpy.mockResolvedValueOnce(jsonResponse([escalatedIssue])); // resolve (inside setIssueStatus)
    fetchSpy.mockResolvedValueOnce(jsonResponse({ success: true, status: "", labels: [] })); // set status

    const result = await claimWork("org/repo", 42, "test-agent");
    expect(result.taskContract).toContain("frontier");
  });

  it("includes resolvedAgentName in result", async () => {
    const { claimWork } = await import("./mc-client");
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    fetchSpy
      .mockResolvedValueOnce(jsonResponse({ success: true, repo: "org/repo", issueNumber: 42, action: "updated", error: null })) // refresh (best-effort)
      .mockResolvedValueOnce(jsonResponse([mockIssue]))  // resolve
      .mockResolvedValueOnce(jsonResponse({ success: true, labels: [] }))         // claim
      .mockResolvedValueOnce(jsonResponse([mockIssue])); // resolve (inside setIssueStatus)
    fetchSpy.mockResolvedValueOnce(jsonResponse({ success: true, status: "", labels: [] })); // set status

    const result = await claimWork("org/repo", 42, "test-agent");
    expect(result.resolvedAgentName).toBe("test-agent");
  });

  it("includes resolved agent name in task contract", async () => {
    const { claimWork } = await import("./mc-client");
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    fetchSpy
      .mockResolvedValueOnce(jsonResponse({ success: true, repo: "org/repo", issueNumber: 42, action: "updated", error: null })) // refresh (best-effort)
      .mockResolvedValueOnce(jsonResponse([mockIssue]))
      .mockResolvedValueOnce(jsonResponse({ success: true, labels: [] }))
      .mockResolvedValueOnce(jsonResponse([mockIssue]));
    fetchSpy.mockResolvedValueOnce(jsonResponse({ success: true, status: "", labels: [] }));

    const result = await claimWork("org/repo", 42, "test-agent");
    expect(result.taskContract).toContain("Agent: test-agent");
  });

  it("fails when no agentName and DISPATCH_AGENT_NAME not set", async () => {
    const { claimWork } = await import("./mc-client");
    clearEnv();
    process.env.DISPATCH_URL = mockBaseUrl;
    process.env.DISPATCH_AGENT_TOKEN = mockToken;
    delete process.env.DISPATCH_AGENT_NAME;

    await expect(claimWork("org/repo", 42, undefined)).rejects.toThrow(/agentName is required/);
    await expect(claimWork("org/repo", 42, undefined)).rejects.toThrow(/DISPATCH_AGENT_NAME/);
    await expect(claimWork("org/repo", 42, undefined)).rejects.toThrow(/Dispatch MCP/i);
  });

  it("uses DISPATCH_AGENT_NAME when agentName is omitted", async () => {
    const { claimWork } = await import("./mc-client");
    process.env.DISPATCH_AGENT_NAME = "env-agent";
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    fetchSpy
      .mockResolvedValueOnce(jsonResponse({ success: true, repo: "org/repo", issueNumber: 42, action: "updated", error: null })) // refresh (best-effort)
      .mockResolvedValueOnce(jsonResponse([mockIssue]))  // resolve
      .mockResolvedValueOnce(jsonResponse({ success: true, labels: [] }))         // claim
      .mockResolvedValueOnce(jsonResponse([mockIssue])); // resolve (inside setIssueStatus)
    fetchSpy.mockResolvedValueOnce(jsonResponse({ success: true, status: "", labels: [] })); // set status

    const result = await claimWork("org/repo", 42, undefined);

    expect(result.resolvedAgentName).toBe("env-agent");
    expect(result.taskContract).toContain("Agent: env-agent");
    // Verify the claim request used the env agent name
    const call = vi.mocked(fetch).mock.calls[2] as [string, RequestInit];
    const body = JSON.parse(call[1].body as string);
    expect(body.agentName).toBe("env-agent");
  });

  it("reports a possibly-committed claim when the claim POST response is lost", async () => {
    const { claimWork, DispatchClientError: ClaimWorkClientError } = await import("./mc-client");
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    fetchSpy
      .mockResolvedValueOnce(jsonResponse({ success: true, repo: "org/repo", issueNumber: 42, action: "updated", error: null })) // refresh (best-effort)
      .mockResolvedValueOnce(jsonResponse([mockIssue]))  // resolve
      .mockRejectedValueOnce(new Error("socket hang up")); // claim POST sent, response lost

    const error = await claimWork("org/repo", 42, "test-agent").catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ClaimWorkClientError);
    const message = (error as Error).message;
    expect(message).toContain("socket hang up");
    expect(message).toContain("cannot prove");
    expect(message).toContain("may remain claimed by test-agent");
    expect(message).toContain("claim_work");
    expect(message).toContain("unclaim_issue");
    // The status update must not run when the claim outcome is unconfirmed.
    expect(fetchSpy).toHaveBeenCalledTimes(3);
    expect(fetchSpy.mock.calls.some((c) => String(c[0]).includes("/api/issues/status"))).toBe(false);
  });

  it("frames a forced retry as a takeover decision, not a safe replay", async () => {
    const { claimWork, DispatchClientError: ClaimWorkClientError } = await import("./mc-client");
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    fetchSpy
      .mockResolvedValueOnce(jsonResponse({ success: true, repo: "org/repo", issueNumber: 42, action: "updated", error: null })) // refresh (best-effort)
      .mockResolvedValueOnce(jsonResponse([mockIssue]))  // resolve
      .mockRejectedValueOnce(new Error("socket hang up")); // claim POST sent, response lost

    const error = await claimWork("org/repo", 42, "test-agent", { force: true }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ClaimWorkClientError);
    const message = (error as Error).message;
    expect(message).toContain("takeover decision");
    expect(message).toContain("removes the previous owner");
    expect(message).toContain("lease");
    // The shared tail must separate retry blockers from release blockers.
    expect(message).toContain("park");
    expect(message).toContain("operator");
    // The unclaim caveat must not present unclaim_issue as unconditionally available.
    expect(message).toContain("claim guard");
    expect(message).toContain("stale local mirror");
  });

  it("reports a possibly-committed claim and keeps the status code when the claim POST fails with a 5xx", async () => {
    const { claimWork, DispatchClientError: ClaimWorkClientError } = await import("./mc-client");
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    fetchSpy
      .mockResolvedValueOnce(jsonResponse({ success: true, repo: "org/repo", issueNumber: 42, action: "updated", error: null })) // refresh (best-effort)
      .mockResolvedValueOnce(jsonResponse([mockIssue]))  // resolve
      .mockResolvedValueOnce(errorResponse("Failed to claim issue", 500)); // claim POST failed server-side

    const error = await claimWork("org/repo", 42, "test-agent").catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ClaimWorkClientError);
    expect((error as InstanceType<typeof ClaimWorkClientError>).statusCode).toBe(500);
    const message = (error as Error).message;
    expect(message).toContain("Failed to claim issue");
    expect(message).toContain("cannot prove");
    expect(message).toContain("may remain claimed by test-agent");
    expect(message).toContain("unclaim_issue");
    expect(fetchSpy).toHaveBeenCalledTimes(3);
    expect(fetchSpy.mock.calls.some((c) => String(c[0]).includes("/api/issues/status"))).toBe(false);
  });

  it("passes a definite 4xx claim rejection through unchanged", async () => {
    const { claimWork, DispatchClientError: ClaimWorkClientError } = await import("./mc-client");
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    fetchSpy
      .mockResolvedValueOnce(jsonResponse({ success: true, repo: "org/repo", issueNumber: 42, action: "updated", error: null })) // refresh (best-effort)
      .mockResolvedValueOnce(jsonResponse([mockIssue]))  // resolve
      .mockResolvedValueOnce(errorResponse("Conflict: issue already claimed by another agent", 409)); // claim POST rejected

    const error = await claimWork("org/repo", 42, "test-agent").catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ClaimWorkClientError);
    expect((error as InstanceType<typeof ClaimWorkClientError>).statusCode).toBe(409);
    const message = (error as Error).message;
    expect(message).toContain("Conflict: issue already claimed by another agent");
    // A definite rejection did not commit the claim: no possibly-committed
    // wording, and no unclaim steer (a same-agent unclaim of another agent's
    // claim would 400).
    expect(message).not.toContain("cannot prove");
    expect(message).not.toContain("may remain claimed");
    expect(fetchSpy).toHaveBeenCalledTimes(3);
    expect(fetchSpy.mock.calls.some((c) => String(c[0]).includes("/api/issues/status"))).toBe(false);
  });
});

describe("claimWork status validation and partial-failure reporting (#1875)", () => {
  beforeEach(async () => {
    clearEnv();
    setEnv();
    vi.resetModules();
    await import("./mc-client");
    vi.restoreAllMocks();
  });

  it("rejects an invalid status before any network call", async () => {
    const { claimWork } = await import("./mc-client");
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    await expect(
      claimWork("org/repo", 42, "test-agent", { status: "in_progress" }),
    ).rejects.toThrow(/Invalid status 'in_progress'\. Allowed: backlog, ready, in-progress, in-review, blocked, done\./);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("rejects the prefixed status form before any network call", async () => {
    const { claimWork } = await import("./mc-client");
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    await expect(
      claimWork("org/repo", 42, "test-agent", { status: "status/in-progress" }),
    ).rejects.toThrow(/Invalid status/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("rejects blocked without a non-empty blockedReason before any network call", async () => {
    const { claimWork } = await import("./mc-client");
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    await expect(
      claimWork("org/repo", 42, "test-agent", { status: "blocked" }),
    ).rejects.toThrow(/blockedReason/);
    await expect(
      claimWork("org/repo", 42, "test-agent", { status: "blocked", blockedReason: "   " }),
    ).rejects.toThrow(/blockedReason/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("forwards blockedReason to the status call", async () => {
    const { claimWork } = await import("./mc-client");
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    fetchSpy
      .mockResolvedValueOnce(jsonResponse({ success: true, repo: "org/repo", issueNumber: 42, action: "updated", error: null })) // refresh (best-effort)
      .mockResolvedValueOnce(jsonResponse([mockIssue])) // resolve
      .mockResolvedValueOnce(jsonResponse({ success: true, labels: [] })) // claim
      .mockResolvedValueOnce(jsonResponse([mockIssue])); // resolve (inside setIssueStatus)
    fetchSpy.mockResolvedValueOnce(
      jsonResponse({ success: true, status: "status/blocked", labels: ["status/blocked"] }),
    ); // set status

    await claimWork("org/repo", 42, "test-agent", { status: "blocked", blockedReason: "Waiting on API team" });

    const body = JSON.parse((vi.mocked(fetch).mock.calls[4] as [string, RequestInit])[1].body as string);
    expect(body.status).toBe("blocked");
    expect(body.blockedReason).toBe("Waiting on API team");
  });

  it("reports the committed claim when the status update fails and issues no unclaim (#1875)", async () => {
    const { claimWork } = await import("./mc-client");
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    fetchSpy
      .mockResolvedValueOnce(jsonResponse({ success: true, repo: "org/repo", issueNumber: 42, action: "updated", error: null })) // refresh (best-effort)
      .mockResolvedValueOnce(jsonResponse([mockIssue])) // resolve
      .mockResolvedValueOnce(jsonResponse({ success: true, labels: [] })) // claim
      .mockResolvedValueOnce(jsonResponse([mockIssue])) // resolve (inside setIssueStatus)
      .mockResolvedValueOnce(errorResponse("Could not verify live GitHub labels", 503)); // status fails

    await expect(
      claimWork("org/repo", 42, "test-agent", { status: "in-review" }),
    ).rejects.toThrow(/Could not verify live GitHub labels.*remains claimed by test-agent/s);

    // The client cannot prove this call minted the claim, so it must never
    // issue a compensating unclaim (review: unfenced release risk).
    const unclaimCalls = vi.mocked(fetch).mock.calls.filter((call) =>
      (call[0] as string).includes("/api/issues/unclaim"),
    );
    expect(unclaimCalls).toHaveLength(0);
  });

  it("never compensates a renewal claim either (agent already owned the issue)", async () => {
    const { claimWork } = await import("./mc-client");
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const ownedIssue = {
      ...mockIssue,
      labels: ["priority/p1", "status/in-progress", "agent/test-agent"],
    };
    fetchSpy
      .mockResolvedValueOnce(jsonResponse({ success: true, repo: "org/repo", issueNumber: 42, action: "updated", error: null })) // refresh (best-effort)
      .mockResolvedValueOnce(jsonResponse([ownedIssue])) // resolve (agent already owns)
      .mockResolvedValueOnce(jsonResponse({ success: true, labels: [] })) // claim (renewal)
      .mockResolvedValueOnce(jsonResponse([ownedIssue])) // resolve (inside setIssueStatus)
      .mockResolvedValueOnce(errorResponse("Could not verify live GitHub labels", 503)); // status fails

    await expect(
      claimWork("org/repo", 42, "test-agent", { status: "in-review" }),
    ).rejects.toThrow(/remains claimed by test-agent/);

    const unclaimCalls = vi.mocked(fetch).mock.calls.filter((call) =>
      (call[0] as string).includes("/api/issues/unclaim"),
    );
    expect(unclaimCalls).toHaveLength(0);
  });
});

describe("claimWork with refreshBeforeClaim", () => {
  beforeEach(async () => {
    clearEnv();
    setEnv();
    vi.resetModules();
    await import("./mc-client");
    vi.restoreAllMocks();
  });

  it("refreshes issue when not found and refreshBeforeClaim is true (default)", async () => {
    const { claimWork } = await import("./mc-client");
    const fetchMock = vi.spyOn(globalThis, "fetch");

    // Best-effort pre-claim refresh (#1037)
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ success: true, repo: "org/repo", issueNumber: 42, action: "created", error: null }),
    );
    // First resolve fails (issue not in cache)
    fetchMock.mockResolvedValueOnce(jsonResponse([]));
    // Second-chance refresh succeeds
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ success: true, repo: "org/repo", issueNumber: 42, action: "created", error: null }),
    );
    // Resolve after refresh succeeds
    fetchMock.mockResolvedValueOnce(jsonResponse([mockIssue]));
    // Claim POST
    fetchMock.mockResolvedValueOnce(jsonResponse({ success: true, labels: [] }));
    // Resolve inside setIssueStatus
    fetchMock.mockResolvedValueOnce(jsonResponse([mockIssue]));
    // Set status POST
    fetchMock.mockResolvedValueOnce(jsonResponse({ success: true, status: "status/in-progress", labels: [] }));

    const result = await claimWork("org/repo", 42, "test-agent");

    expect(result.issueId).toBe("issue-cuid-1");
    expect(result.taskContract).toContain("was refreshed from GitHub");
  });

  it("does not refresh when refreshBeforeClaim is false", async () => {
    const { claimWork } = await import("./mc-client");
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(jsonResponse([]));

    await expect(claimWork("org/repo", 42, "test-agent", { refreshBeforeClaim: false })).rejects.toThrow(/not found/);

    // No pre-claim refresh: the only call is the resolve itself
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("throws clear error when refresh also fails", async () => {
    const { claimWork } = await import("./mc-client");
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(errorResponse("Issue not found on GitHub", 404)) // best-effort pre-claim refresh fails (swallowed)
      .mockResolvedValueOnce(jsonResponse([])) // resolve fails
      .mockResolvedValueOnce(errorResponse("Issue not found on GitHub", 404)); // second-chance refresh fails

    await expect(claimWork("org/repo", 42, "test-agent")).rejects.toThrow(/not found in.*after refresh/);
  });

  it("includes refresh note in task contract when issue was refreshed", async () => {
    const { claimWork } = await import("./mc-client");
    const fetchMock = vi.spyOn(globalThis, "fetch");
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({ success: true, repo: "org/repo", issueNumber: 42, action: "created", error: null }),
      ); // best-effort pre-claim refresh
    fetchMock.mockResolvedValueOnce(jsonResponse([])); // resolve fails
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ success: true, repo: "org/repo", issueNumber: 42, action: "created", error: null }),
    ); // second-chance refresh succeeds
    fetchMock.mockResolvedValueOnce(jsonResponse([mockIssue])); // resolve after refresh
    fetchMock.mockResolvedValueOnce(jsonResponse({ success: true, labels: [] })); // claim
    fetchMock.mockResolvedValueOnce(jsonResponse([mockIssue])); // resolve inside setIssueStatus
    fetchMock.mockResolvedValueOnce(jsonResponse({ success: true, status: "", labels: [] })); // set status

    const result = await claimWork("org/repo", 42, "test-agent");
    expect(result.taskContract).toContain("was refreshed from GitHub");
  });

  it("refreshes the issue before resolving, even when the issue is already cached", async () => {
    const { claimWork } = await import("./mc-client");
    const fetchMock = vi.spyOn(globalThis, "fetch");
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ success: true, repo: "org/repo", issueNumber: 42, action: "updated", error: null })) // refresh (first call)
      .mockResolvedValueOnce(jsonResponse([mockIssue])); // resolve
    fetchMock.mockResolvedValueOnce(jsonResponse({ success: true, labels: [] })); // claim
    fetchMock.mockResolvedValueOnce(jsonResponse([mockIssue])); // resolve (inside setIssueStatus)
    fetchMock.mockResolvedValueOnce(jsonResponse({ success: true, status: "", labels: [] })); // set status

    const result = await claimWork("org/repo", 42, "test-agent");

    expect(fetchMock.mock.calls[0][0]).toContain("/api/issues/refresh");
    expect(fetchMock.mock.calls[1][0]).toContain("/api/issues?repo=org%2Frepo");
    expect(result.issueId).toBe("issue-cuid-1");
    // No refresh note: the issue was in the cache and no retry happened
    expect(result.taskContract).not.toContain("was refreshed from GitHub");
  });

  it("still attempts to claim when the pre-claim refresh fails", async () => {
    const { claimWork } = await import("./mc-client");
    const fetchMock = vi.spyOn(globalThis, "fetch");
    fetchMock
      .mockResolvedValueOnce(errorResponse("GitHub unavailable", 500)) // refresh fails — swallowed
      .mockResolvedValueOnce(jsonResponse([mockIssue])); // resolve
    fetchMock.mockResolvedValueOnce(jsonResponse({ success: true, labels: [] })); // claim
    fetchMock.mockResolvedValueOnce(jsonResponse([mockIssue])); // resolve (inside setIssueStatus)
    fetchMock.mockResolvedValueOnce(jsonResponse({ success: true, status: "", labels: [] })); // set status

    const result = await claimWork("org/repo", 42, "test-agent");
    expect(result.issueId).toBe("issue-cuid-1");
  });

  it("gives a transient 500 from the first resolve one refresh-and-retry (#1876)", async () => {
    const { claimWork } = await import("./mc-client");
    const fetchMock = vi.spyOn(globalThis, "fetch");
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ success: true, repo: "org/repo", issueNumber: 42, action: "updated", error: null })) // pre-claim refresh
      .mockResolvedValueOnce(errorResponse("server error", 500)) // first resolve: transient 500
      .mockResolvedValueOnce(jsonResponse({ success: true, repo: "org/repo", issueNumber: 42, action: "updated", error: null })) // retry refresh
      .mockResolvedValueOnce(jsonResponse([mockIssue])) // retry resolve
      .mockResolvedValueOnce(jsonResponse({ success: true, labels: [] })); // claim
    fetchMock.mockResolvedValueOnce(jsonResponse([mockIssue])); // resolve (inside setIssueStatus)
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ success: true, status: "status/in-progress", labels: [] }),
    ); // set status

    const result = await claimWork("org/repo", 42, "test-agent");

    expect(result.issueId).toBe("issue-cuid-1");
    expect(fetchMock).toHaveBeenCalledTimes(7);
  });

  it("surfaces a persistent 500 as itself, not a 'not found after refresh' 404 (#1876)", async () => {
    const { claimWork } = await import("./mc-client");
    const fetchMock = vi.spyOn(globalThis, "fetch");
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ success: true, repo: "org/repo", issueNumber: 42, action: "updated", error: null })) // pre-claim refresh
      .mockResolvedValueOnce(errorResponse("server error", 500)) // first resolve: 500
      .mockResolvedValueOnce(jsonResponse({ success: true, repo: "org/repo", issueNumber: 42, action: "updated", error: null })) // retry refresh
      .mockResolvedValueOnce(errorResponse("server error", 500)); // retry resolve: still 500

    const error = (await claimWork("org/repo", 42, "test-agent").catch((e: unknown) => e)) as {
      message?: string;
      statusCode?: number | null;
    };

    expect(error.message).toMatch(/server error/);
    expect(error.message).not.toMatch(/after refresh/);
    expect(error.statusCode).toBe(500);
  });
});

describe("refreshIssue", () => {
  beforeEach(async () => {
    clearEnv();
    setEnv();
    vi.resetModules();
    await import("./mc-client");
    vi.restoreAllMocks();
  });

  it("calls POST /api/issues/refresh with correct body", async () => {
    const { refreshIssue } = await import("./mc-client");
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      jsonResponse({ success: true, repo: "org/repo", issueNumber: 42, action: "created", error: null }),
    );

    const result = await refreshIssue("org/repo", 42);

    expect(result.success).toBe(true);
    expect(result.action).toBe("created");
    expect(result.repo).toBe("org/repo");
    expect(result.issueNumber).toBe(42);
    expect(result.error).toBeNull();

    const call = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    expect(call[0]).toContain("/api/issues/refresh");
    expect(call[1].method).toBe("POST");
    const body = JSON.parse(call[1].body as string);
    expect(body.repoFullName).toBe("org/repo");
    expect(body.issueNumber).toBe(42);
  });

  it("throws when refresh API returns error", async () => {
    const { refreshIssue } = await import("./mc-client");
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      errorResponse("Issue not found on GitHub", 404),
    );

    await expect(refreshIssue("org/repo", 99)).rejects.toThrow(/not found/);
  });
});

describe("syncRepo", () => {
  beforeEach(async () => {
    clearEnv();
    setEnv();
    vi.resetModules();
    await import("./mc-client");
    vi.restoreAllMocks();
  });

  it("calls POST /api/sync with repoFullName body", async () => {
    const { syncRepo } = await import("./mc-client");
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      jsonResponse({
        success: true,
        repos: 1,
        syncedCount: 5,
        results: [{ repo: "org/repo", synced: 5, error: null }],
      }),
    );

    const result = await syncRepo("org/repo");

    expect(result.success).toBe(true);
    expect(result.repos).toBe(1);
    expect(result.syncedCount).toBe(5);

    const call = vi.mocked(fetch).mock.calls[0] as [string, RequestInit];
    expect(call[0]).toContain("/api/sync");
    expect(call[1].method).toBe("POST");
    const body = JSON.parse(call[1].body as string);
    expect(body.repoFullName).toBe("org/repo");
  });

  it("throws when sync API returns error", async () => {
    const { syncRepo } = await import("./mc-client");
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      errorResponse("Repo not tracked", 404),
    );

    await expect(syncRepo("unknown/repo")).rejects.toThrow(/not tracked/);
  });
});

describe("DispatchClientError", () => {
  it("stores message and statusCode", () => {
    const err = new DispatchClientError("something failed", 500);
    expect(err.message).toBe("something failed");
    expect(err.statusCode).toBe(500);
    expect(err.name).toBe("DispatchClientError");
  });

  it("defaults statusCode to null", () => {
    const err = new DispatchClientError("oops");
    expect(err.statusCode).toBeNull();
  });
});

describe("mcFetch timeout (#1876)", () => {
  beforeEach(async () => {
    clearEnv();
    setEnv();
    vi.resetModules();
    await import("./mc-client");
    vi.restoreAllMocks();
  });

  afterEach(() => {
    delete process.env.DISPATCH_MCP_TIMEOUT_MS;
  });

  it("mcFetchTimeoutMs defaults to 30000 and is floored at 1000", async () => {
    const { mcFetchTimeoutMs } = await import("./mc-client");
    expect(mcFetchTimeoutMs()).toBe(30_000);
    process.env.DISPATCH_MCP_TIMEOUT_MS = "10";
    expect(mcFetchTimeoutMs()).toBe(1_000);
    process.env.DISPATCH_MCP_TIMEOUT_MS = "45000";
    expect(mcFetchTimeoutMs()).toBe(45_000);
    process.env.DISPATCH_MCP_TIMEOUT_MS = "not-a-number";
    expect(mcFetchTimeoutMs()).toBe(30_000);
    process.env.DISPATCH_MCP_TIMEOUT_MS = "0";
    expect(mcFetchTimeoutMs()).toBe(30_000);
  });

  it("normalizes fractional and oversized values into the supported integer range", async () => {
    const { mcFetchTimeoutMs } = await import("./mc-client");
    // AbortSignal.timeout rejects a fractional delay with a RangeError.
    process.env.DISPATCH_MCP_TIMEOUT_MS = "1000.5";
    expect(mcFetchTimeoutMs()).toBe(1_000);
    expect(() => AbortSignal.timeout(mcFetchTimeoutMs())).not.toThrow();
    process.env.DISPATCH_MCP_TIMEOUT_MS = "45000.75";
    expect(mcFetchTimeoutMs()).toBe(45_000);
    // >= 2^31 overflows the 32-bit timer down to 1ms; >= 2^32 throws RangeError.
    process.env.DISPATCH_MCP_TIMEOUT_MS = "2147483648";
    expect(mcFetchTimeoutMs()).toBe(2_147_483_647);
    process.env.DISPATCH_MCP_TIMEOUT_MS = "4294967296";
    expect(mcFetchTimeoutMs()).toBe(2_147_483_647);
    expect(() => AbortSignal.timeout(mcFetchTimeoutMs())).not.toThrow();
  });

  it("passes an AbortSignal on every outgoing request", async () => {
    const { listIssues } = await import("./mc-client");
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(jsonResponse([]));

    await listIssues();

    const init = vi.mocked(fetch).mock.calls[0][1] as RequestInit;
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("rejects a stalled request with a clear timeout error at the configured bound", async () => {
    const { listIssues } = await import("./mc-client");
    process.env.DISPATCH_MCP_TIMEOUT_MS = "10"; // floored to 1000ms

    vi.spyOn(globalThis, "fetch").mockImplementation(stalledFetch());

    await expect(listIssues()).rejects.toThrow(
      /timed out after 1000ms.*DISPATCH_MCP_TIMEOUT_MS/,
    );
  });

  it("composes a caller-supplied signal with the timeout instead of dropping it", async () => {
    const { mcFetch } = await import("./mc-client");
    vi.spyOn(globalThis, "fetch").mockResolvedValue(jsonResponse([]));
    const controller = new AbortController();

    await mcFetch("/api/issues", { method: "GET", signal: controller.signal });

    const init = vi.mocked(fetch).mock.calls[0][1] as RequestInit;
    expect(init.signal).toBeInstanceOf(AbortSignal);
    // Composed via AbortSignal.any, not a pass-through of the caller's signal.
    expect(init.signal).not.toBe(controller.signal);
    // The caller's cancellation is wired into the composed signal, not dropped.
    controller.abort();
    expect(init.signal?.aborted).toBe(true);
  });

  it("still enforces the timeout bound when a caller signal is supplied", async () => {
    const { mcFetch } = await import("./mc-client");
    process.env.DISPATCH_MCP_TIMEOUT_MS = "10"; // floored to 1000ms
    const controller = new AbortController();

    vi.spyOn(globalThis, "fetch").mockImplementation(stalledFetch());

    await expect(
      mcFetch("/api/issues", { method: "GET", signal: controller.signal }),
    ).rejects.toThrow(/timed out after 1000ms.*DISPATCH_MCP_TIMEOUT_MS/);
  });

  it("rejects a headers-then-stall body with the same clear timeout error", async () => {
    const { listIssues } = await import("./mc-client");
    process.env.DISPATCH_MCP_TIMEOUT_MS = "10"; // floored to 1000ms

    vi.spyOn(globalThis, "fetch").mockImplementation(stalledBodyFetch());

    await expect(listIssues()).rejects.toThrow(
      /timed out after 1000ms.*DISPATCH_MCP_TIMEOUT_MS/,
    );
  });

  it("rethrows a non-timeout body failure unchanged", async () => {
    const { listIssues } = await import("./mc-client");

    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      ({
        ok: true,
        status: 200,
        headers: new Headers(),
        text: () => Promise.reject(new TypeError("terminated")),
      }) as unknown as Response,
    );

    await expect(listIssues()).rejects.toThrow(/terminated/);
  });

  it("rethrows a caller abort that beats the bound instead of reporting a timeout", async () => {
    const { mcFetch } = await import("./mc-client");
    process.env.DISPATCH_MCP_TIMEOUT_MS = "10"; // floored to 1000ms
    const controller = new AbortController();

    vi.spyOn(globalThis, "fetch").mockImplementation(stalledFetch());

    const promise = mcFetch("/api/issues", { method: "GET", signal: controller.signal });
    setTimeout(() => controller.abort(), 50); // well before the bound fires

    const error = (await promise.catch((e: unknown) => e)) as { name?: string; message?: string };
    expect(error.name).not.toBe("DispatchClientError");
    expect(error.message ?? "").not.toMatch(/timed out/);
  });

  it("rethrows an unrelated failure that lands after the bound fired", async () => {
    const { listIssues } = await import("./mc-client");
    process.env.DISPATCH_MCP_TIMEOUT_MS = "10"; // floored to 1000ms

    // The bound fires at 1000ms, but the request fails with a network error at
    // 1100ms: the failure is not the bound's abort, so it is not a timeout.
    vi.spyOn(globalThis, "fetch").mockImplementation(
      () =>
        new Promise<Response>((_resolve, reject) => {
          setTimeout(() => reject(new TypeError("connection reset")), 1_100);
        }),
    );

    await expect(listIssues()).rejects.toThrow(/connection reset/);
  });

  it("normalizes a bound timeout during body read even when the caller aborts after the bound won", async () => {
    const { mcJson } = await import("./mc-client");
    process.env.DISPATCH_MCP_TIMEOUT_MS = "10"; // floored to 1000ms
    const controller = new AbortController();

    // Headers arrive; the body stalls. The bound fires at 1000ms and the body
    // read settles 100ms later — after the caller aborts at 1050ms. The first
    // cause is still the bound's, so the clear timeout error must win over the
    // caller's later abort.
    vi.spyOn(globalThis, "fetch").mockImplementation((_input, init) => {
      const signal = init?.signal;
      if (!signal) {
        return Promise.reject(new Error("fetch called without a signal"));
      }
      const response = {
        ok: true,
        status: 200,
        headers: new Headers(),
        text: () =>
          new Promise<string>((_resolve, reject) => {
            if (signal.aborted) {
              reject(signal.reason);
              return;
            }
            signal.addEventListener("abort", () => {
              setTimeout(() => reject(signal.reason), 100);
            });
          }),
      };
      return Promise.resolve(response as unknown as Response);
    });

    setTimeout(() => controller.abort(), 1_050);

    await expect(
      mcJson<unknown>("/api/issues", { method: "GET", signal: controller.signal }),
    ).rejects.toThrow(/timed out after 1000ms.*DISPATCH_MCP_TIMEOUT_MS/);
  });

  it("propagates a resolve timeout as a timeout, not a 'not found after refresh' 404", async () => {
    const { claimWork } = await import("./mc-client");
    process.env.DISPATCH_MCP_TIMEOUT_MS = "10"; // floored to 1000ms

    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(stalledFetch());

    await expect(claimWork("org/repo", 42, "test-agent")).rejects.toThrow(
      /timed out after 1000ms.*DISPATCH_MCP_TIMEOUT_MS/,
    );
    // A timeout does not earn the refresh-and-retry: the best-effort pre-claim
    // refresh plus the first resolve only, no second round.
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("propagates a timeout in the retry's second resolve, not a 'not found after refresh' 404", async () => {
    const { claimWork } = await import("./mc-client");
    process.env.DISPATCH_MCP_TIMEOUT_MS = "10"; // floored to 1000ms

    const fetchMock = vi.spyOn(globalThis, "fetch");
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ success: true, repo: "org/repo", issueNumber: 42, action: "created", error: null }),
    ); // best-effort pre-claim refresh
    fetchMock.mockResolvedValueOnce(jsonResponse([])); // first resolve: cache miss (404)
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ success: true, repo: "org/repo", issueNumber: 42, action: "created", error: null }),
    ); // second-chance refresh
    fetchMock.mockImplementation(stalledFetch()); // second resolve stalls

    await expect(claimWork("org/repo", 42, "test-agent")).rejects.toThrow(
      /timed out after 1000ms.*DISPATCH_MCP_TIMEOUT_MS/,
    );
  });

  it("propagates a timeout in the retry's second-chance refresh, not a 'not found after refresh' 404", async () => {
    const { claimWork } = await import("./mc-client");
    process.env.DISPATCH_MCP_TIMEOUT_MS = "10"; // floored to 1000ms

    const fetchMock = vi.spyOn(globalThis, "fetch");
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ success: true, repo: "org/repo", issueNumber: 42, action: "created", error: null }),
    ); // best-effort pre-claim refresh
    fetchMock.mockResolvedValueOnce(jsonResponse([])); // first resolve: cache miss (404)
    fetchMock.mockImplementation(stalledFetch()); // second-chance refresh stalls

    await expect(claimWork("org/repo", 42, "test-agent")).rejects.toThrow(
      /timed out after 1000ms.*DISPATCH_MCP_TIMEOUT_MS/,
    );
  });
});

describe("unclaimIssue", () => {
  beforeEach(async () => {
    clearEnv();
    setEnv();
    vi.resetModules();
    await import("./mc-client");
    vi.restoreAllMocks();
  });

  it("calls resolve then POST /api/issues/unclaim", async () => {
    const { unclaimIssue } = await import("./mc-client");
    const fetchMock = vi.spyOn(globalThis, "fetch");
    fetchMock
      .mockResolvedValueOnce(jsonResponse([mockIssue])) // resolve
      .mockResolvedValueOnce(jsonResponse({ success: true, labels: ["priority/p1", "status/ready"] })); // unclaim

    const result = await unclaimIssue("org/repo", 42, "test-agent");

    expect(result.success).toBe(true);
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining("/api/issues/unclaim"),
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          issueId: "issue-cuid-1",
          repoFullName: "org/repo",
          issueNumber: 42,
          agentName: "test-agent",
        }),
      }),
    );
  });

  it("throws when the issue is not found", async () => {
    const { unclaimIssue } = await import("./mc-client");
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(jsonResponse([]));
    await expect(unclaimIssue("org/repo", 99, "test-agent")).rejects.toThrow(/not found/);
  });
});

describe("queue, issues, pr-fix, groomer clients", () => {
  beforeEach(async () => {
    clearEnv();
    setEnv();
    vi.resetModules();
    await import("./mc-client");
    vi.restoreAllMocks();
  });

  it("getQueue hits the agent queue with lane + flags", async () => {
    const { getQueue } = await import("./mc-client");
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(jsonResponse([]));
    await getQueue("test-agent", { lane: "local", includeClaimed: true });
    const url = String(fetchMock.mock.calls[0][0]);
    expect(url).toContain("/api/agents/test-agent/queue");
    expect(url).toContain("lane=local");
    expect(url).toContain("includeClaimed=true");
    expect(url).not.toContain("includeWithheld");
  });

  it("getQueue asks for withheld admission diagnostics only when requested", async () => {
    const { getQueue } = await import("./mc-client");
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(jsonResponse([]));
    await getQueue("test-agent", { includeWithheld: true });
    expect(String(fetchMock.mock.calls[0][0])).toContain("includeWithheld=true");
  });

  it("listIssues builds the filter query", async () => {
    const { listIssues } = await import("./mc-client");
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(jsonResponse([]));
    await listIssues({ repo: "org/repo", status: "ready", lane: "local" });
    const url = String(fetchMock.mock.calls[0][0]);
    expect(url).toContain("/api/issues?");
    expect(url).toContain("repo=org%2Frepo");
    expect(url).toContain("status=ready");
    expect(url).toContain("lane=local");
  });

  it("listPrFixes passes lane and include_blocked", async () => {
    const { listPrFixes } = await import("./mc-client");
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(jsonResponse([]));
    await listPrFixes({ lane: "NORMAL", includeBlocked: true });
    const url = String(fetchMock.mock.calls[0][0]);
    expect(url).toContain("/api/pr-fix-queue/queued");
    expect(url).toContain("lane=NORMAL");
    expect(url).toContain("include_blocked=true");
  });

  it("markPrFix forwards the settled generation", async () => {
    const { markPrFix } = await import("./mc-client");
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(jsonResponse({ status: "BLOCKED" }));
    await markPrFix({ repo: "org/repo", pr: 7, status: "blocked", generation: 3 });
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining("/api/pr-fix-queue/mark"),
      expect.objectContaining({
        body: JSON.stringify({ repo: "org/repo", pr: 7, status: "blocked", generation: 3 }),
      }),
    );
  });

  it("markPrFix POSTs the mark body", async () => {
    const { markPrFix } = await import("./mc-client");
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(jsonResponse({ status: "FIXED" }));
    await markPrFix({ repo: "org/repo", pr: 7, status: "fixed", note: "done" });
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining("/api/pr-fix-queue/mark"),
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ repo: "org/repo", pr: 7, status: "fixed", note: "done" }),
      }),
    );
  });

  it("runGroomer POSTs an empty body by default and a target when given", async () => {
    const { runGroomer } = await import("./mc-client");
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(jsonResponse({ candidateNumber: 12 }))
      .mockResolvedValueOnce(jsonResponse({ candidateNumber: 43 }));
    await runGroomer();
    await runGroomer({ repoFullName: "org/repo", issueNumber: 43 });
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ method: "POST", body: JSON.stringify({}) });
    expect(fetchMock.mock.calls[1][1]).toMatchObject({
      method: "POST",
      body: JSON.stringify({ repoFullName: "org/repo", issueNumber: 43 }),
    });
  });

  it("requeuePrFix forwards the writer-death confirmation snapshot", async () => {
    const { requeuePrFix } = await import("./mc-client");
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(jsonResponse({ item: { id: "x" } }));
    await requeuePrFix({
      repo: "org/repo",
      pr: 7,
      confirmWriterDead: true,
      snapshotToken: "fingerprint-1",
    });
    const body = JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string);
    expect(body.confirmWriterDead).toBe(true);
    expect(body.snapshotToken).toBe("fingerprint-1");
  });

  it("requeuePrFix omits the snapshot when the caller sends none", async () => {
    const { requeuePrFix } = await import("./mc-client");
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(jsonResponse({ item: { id: "x" } }));
    await requeuePrFix({ repo: "org/repo", pr: 7, confirmWriterDead: true });
    const body = JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string);
    expect(body.snapshotToken).toBeUndefined();
  });

  it("requeuePrFix surfaces the refusal snapshot fingerprint on the error", async () => {
    const { requeuePrFix, DispatchClientError } = await import("./mc-client");
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          error: "Cannot requeue: generation 4 was handed out",
          confirmSnapshot: "fingerprint-1",
        }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      ),
    );
    const error = await requeuePrFix({ repo: "org/repo", pr: 7, confirmWriterDead: true }).catch(
      (err: unknown) => err,
    );
    expect(error).toBeInstanceOf(DispatchClientError);
    expect((error as InstanceType<typeof DispatchClientError>).confirmSnapshot).toBe("fingerprint-1");
  });
});

describe("per-call timeout override (#1903)", () => {
  beforeEach(async () => {
    clearEnv();
    setEnv();
    vi.resetModules();
    await import("./mc-client");
    vi.restoreAllMocks();
  });

  afterEach(() => {
    delete process.env.DISPATCH_MCP_TIMEOUT_MS;
    delete process.env.DISPATCH_MCP_GROOMER_TIMEOUT_MS;
  });

  const nativeAbortTimeout = AbortSignal.timeout.bind(AbortSignal);

  function spyTimeoutDelays(): number[] {
    const delays: number[] = [];
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
      delays.push(ms);
      return nativeAbortTimeout(ms);
    });
    return delays;
  }

  it("mcGroomerRunTimeoutMs defaults to the summed stage budget and honors its env override", async () => {
    const { mcGroomerRunTimeoutMs } = await import("./mc-client");
    expect(mcGroomerRunTimeoutMs()).toBe(390_000);
    process.env.DISPATCH_MCP_GROOMER_TIMEOUT_MS = "120000";
    expect(mcGroomerRunTimeoutMs()).toBe(120_000);
    process.env.DISPATCH_MCP_GROOMER_TIMEOUT_MS = "0";
    expect(mcGroomerRunTimeoutMs()).toBe(390_000);
    process.env.DISPATCH_MCP_GROOMER_TIMEOUT_MS = "not-a-number";
    expect(mcGroomerRunTimeoutMs()).toBe(390_000);
  });

  it("mcGroomerRunTimeoutMs returns the clamped value the docs promise, not the raw env value", async () => {
    const { mcGroomerRunTimeoutMs } = await import("./mc-client");
    process.env.DISPATCH_MCP_GROOMER_TIMEOUT_MS = "2147483648";
    expect(mcGroomerRunTimeoutMs()).toBe(2_147_483_647);
    process.env.DISPATCH_MCP_GROOMER_TIMEOUT_MS = "0.5";
    expect(mcGroomerRunTimeoutMs()).toBe(1_000);
    process.env.DISPATCH_MCP_GROOMER_TIMEOUT_MS = "120000.7";
    expect(mcGroomerRunTimeoutMs()).toBe(120_000);
  });

  it("mcGroomerRunTimeout names the env var as the source only when one is set", async () => {
    const { mcGroomerRunTimeout } = await import("./mc-client");
    expect(mcGroomerRunTimeout()).toEqual({
      timeoutMs: 390_000,
      source: "built-in default; set DISPATCH_MCP_GROOMER_TIMEOUT_MS to override",
    });
    process.env.DISPATCH_MCP_GROOMER_TIMEOUT_MS = "120000";
    expect(mcGroomerRunTimeout()).toEqual({
      timeoutMs: 120_000,
      source: "DISPATCH_MCP_GROOMER_TIMEOUT_MS",
    });
    // An unusable value falls back to the default, so the source must not blame the env var.
    process.env.DISPATCH_MCP_GROOMER_TIMEOUT_MS = "not-a-number";
    expect(mcGroomerRunTimeout()).toEqual({
      timeoutMs: 390_000,
      source: "built-in default; set DISPATCH_MCP_GROOMER_TIMEOUT_MS to override",
    });
  });

  it("run_groomer runs under the longer endpoint bound, not the 30s global", async () => {
    const { runGroomer } = await import("./mc-client");
    const delays = spyTimeoutDelays();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(jsonResponse({}));

    await runGroomer();

    expect(delays).toEqual([390_000]);
  });

  it("client-only timeout keys never reach the fetch init", async () => {
    const { runGroomer } = await import("./mc-client");
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(jsonResponse({}));

    await runGroomer();

    const init = fetchSpy.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(init).not.toHaveProperty("timeoutMs");
    expect(init).not.toHaveProperty("timeoutSource");
  });

  it("the groomer override does not apply to ordinary calls", async () => {
    const { listIssues, syncRepo } = await import("./mc-client");
    const delays = spyTimeoutDelays();
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => jsonResponse([]));

    await listIssues();
    await syncRepo("org/repo");

    expect(delays).toEqual([30_000, 30_000]);
  });

  it("the override only extends the global bound and never shrinks it", async () => {
    const { runGroomer, mcFetch } = await import("./mc-client");
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => jsonResponse({}));

    process.env.DISPATCH_MCP_TIMEOUT_MS = "400000";
    let delays = spyTimeoutDelays();
    await runGroomer();
    expect(delays).toEqual([400_000]);

    // A shorter endpoint bound than the global changes nothing.
    process.env.DISPATCH_MCP_TIMEOUT_MS = "45000";
    process.env.DISPATCH_MCP_GROOMER_TIMEOUT_MS = "5000";
    delays = spyTimeoutDelays();
    await mcFetch("/api/issues", {
      method: "GET",
      timeoutMs: 5_000,
      timeoutSource: "DISPATCH_MCP_GROOMER_TIMEOUT_MS",
    });
    expect(delays).toEqual([45_000]);
  });

  it("times the groomer call out at its own bound and names its env var", async () => {
    const { runGroomer } = await import("./mc-client");
    process.env.DISPATCH_MCP_TIMEOUT_MS = "10"; // global floors to 1000ms
    process.env.DISPATCH_MCP_GROOMER_TIMEOUT_MS = "1500"; // extends past the global

    vi.spyOn(globalThis, "fetch").mockImplementation(stalledFetch());

    await expect(runGroomer()).rejects.toThrow(
      /timed out after 1500ms.*DISPATCH_MCP_GROOMER_TIMEOUT_MS/,
    );
  });
});
