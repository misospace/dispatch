import { describe, expect, it, vi, beforeEach } from "vitest";
import {
  resolveIssueHandler,
  claimIssueHandler,
  unclaimIssueHandler,
  getQueueHandler,
  listIssuesHandler,
  listPrFixesHandler,
  markPrFixHandler,
  ackPrFixHandler,
  requeuePrFixHandler,
  runGroomerHandler,
  setIssueStatusHandler,
  claimWorkHandler,
  refreshIssueHandler,
  syncRepoHandler,
  createServer,
  warnIfAgentNameUnset,
} from "./server";
import { DispatchClientError } from "../lib/mc-client.js";

const mockToken = "test-agent-token";
const mockBaseUrl = "http://localhost:3000";

process.env.DISPATCH_URL = mockBaseUrl;
process.env.DISPATCH_AGENT_TOKEN = mockToken;

const ackPrFixMock = vi.hoisted(() => vi.fn());
vi.mock("../lib/mc-client.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/mc-client.js")>();
  return { ...actual, ackPrFix: ackPrFixMock };
});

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

const mockResolvedIssue = {
  issueId: "issue-cuid-1",
  repoFullName: "org/repo",
  issueNumber: 42,
  title: "Fix the thing",
  url: "https://github.com/org/repo/issues/42",
  labels: ["priority/p1", "status/backlog"],
  status: "status/backlog",
  lane: "local",
};

function makeArgs(args: Record<string, unknown>) {
  return args;
}

describe("resolveIssueHandler", () => {
  beforeEach(() => { vi.restoreAllMocks(); });

  it("returns resolved issue as JSON text", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      jsonResponse([
        {
          id: "issue-cuid-1",
          number: 42,
          title: "Fix the thing",
          body: null,
          state: "open",
          url: "https://github.com/org/repo/issues/42",
          labels: ["priority/p1", "status/backlog"],
          assignees: [],
          commentsCount: 0,
          createdAt: new Date(),
          updatedAt: new Date(),
          closedAt: null,
          lastSyncedAt: new Date(),
          currentLane: "local",
          repository: { fullName: "org/repo" },
        },
      ]),
    );

    const result = await resolveIssueHandler(makeArgs({ repoFullName: "org/repo", issueNumber: 42 }));

    expect(result.isError).toBeUndefined();
    expect(result.content).toHaveLength(1);
    expect(result.content[0].type).toBe("text");
    const parsed = JSON.parse(result.content[0].text as string);
    expect(parsed.issueId).toBe("issue-cuid-1");
    expect(parsed.title).toBe("Fix the thing");
    expect(fetchMock).toHaveBeenCalled();
  });

  it("returns error when issue not found", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(jsonResponse([]));

    const result = await resolveIssueHandler(makeArgs({ repoFullName: "org/repo", issueNumber: 99 }));

    expect(result.isError).toBe(true);
    expect(result.content).toHaveLength(1);
    expect(result.content[0].type).toBe("text");
    expect(result.content[0].text).toContain("Error:");
    expect(result.content[0].text).toContain("not found");
  });
});

describe("claimIssueHandler", () => {
  beforeEach(() => { vi.restoreAllMocks(); });

  it("returns claim result as JSON text", async () => {
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        jsonResponse([
          {
            id: "issue-cuid-1",
            number: 42,
            title: "Fix the thing",
            body: null,
            state: "open",
            url: "https://github.com/org/repo/issues/42",
            labels: ["priority/p1"],
            assignees: [],
            commentsCount: 0,
            createdAt: new Date(),
            updatedAt: new Date(),
            closedAt: null,
            lastSyncedAt: new Date(),
            currentLane: "local",
            repository: { fullName: "org/repo" },
          },
        ]),
      )
      .mockResolvedValueOnce(
        jsonResponse({ success: true, labels: ["agent/test-agent", "priority/p1"] }),
      );

    const result = await claimIssueHandler(makeArgs({ repoFullName: "org/repo", issueNumber: 42, agentName: "test-agent" }));

    expect(result.isError).toBeUndefined();
    expect(result.content).toHaveLength(1);
    const parsed = JSON.parse(result.content[0].text as string);
    expect(parsed.success).toBe(true);
  });

  it("returns error on claim failure", async () => {
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        jsonResponse([
          {
            id: "issue-cuid-1",
            number: 42,
            title: "Fix the thing",
            body: null,
            state: "open",
            url: "https://github.com/org/repo/issues/42",
            labels: [],
            assignees: [],
            commentsCount: 0,
            createdAt: new Date(),
            updatedAt: new Date(),
            closedAt: null,
            lastSyncedAt: new Date(),
            currentLane: "local",
            repository: { fullName: "org/repo" },
          },
        ]),
      )
      .mockResolvedValueOnce(errorResponse("Conflict", 409));

    const result = await claimIssueHandler(makeArgs({ repoFullName: "org/repo", issueNumber: 42, agentName: "test-agent" }));

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Error:");
  });

  it("uses DISPATCH_AGENT_NAME when agentName is omitted", async () => {
    process.env.DISPATCH_AGENT_NAME = "env-agent";
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        jsonResponse([
          {
            id: "issue-cuid-1",
            number: 42,
            title: "Fix the thing",
            body: null,
            state: "open",
            url: "https://github.com/org/repo/issues/42",
            labels: [],
            assignees: [],
            commentsCount: 0,
            createdAt: new Date(),
            updatedAt: new Date(),
            closedAt: null,
            lastSyncedAt: new Date(),
            currentLane: "local",
            repository: { fullName: "org/repo" },
          },
        ]),
      )
      .mockResolvedValueOnce(
        jsonResponse({ success: true, labels: ["agent/env-agent"] }),
      );

    const result = await claimIssueHandler(makeArgs({ repoFullName: "org/repo", issueNumber: 42 }));

    expect(result.isError).toBeUndefined();
    const parsed = JSON.parse(result.content[0].text as string);
    expect(parsed.success).toBe(true);
    // Verify the claim request used env-agent
    const call = vi.mocked(fetch).mock.calls[1] as [string, RequestInit];
    const body = JSON.parse(call[1].body as string);
    expect(body.agentName).toBe("env-agent");
    delete process.env.DISPATCH_AGENT_NAME;
  });

  it("prefers explicit agentName over DISPATCH_AGENT_NAME", async () => {
    process.env.DISPATCH_AGENT_NAME = "env-agent";
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        jsonResponse([
          {
            id: "issue-cuid-1",
            number: 42,
            title: "Fix the thing",
            body: null,
            state: "open",
            url: "https://github.com/org/repo/issues/42",
            labels: [],
            assignees: [],
            commentsCount: 0,
            createdAt: new Date(),
            updatedAt: new Date(),
            closedAt: null,
            lastSyncedAt: new Date(),
            currentLane: "local",
            repository: { fullName: "org/repo" },
          },
        ]),
      )
      .mockResolvedValueOnce(
        jsonResponse({ success: true, labels: ["agent/explicit-agent"] }),
      );

    const result = await claimIssueHandler(makeArgs({ repoFullName: "org/repo", issueNumber: 42, agentName: "explicit-agent" }));

    expect(result.isError).toBeUndefined();
    const call = vi.mocked(fetch).mock.calls[1] as [string, RequestInit];
    const body = JSON.parse(call[1].body as string);
    expect(body.agentName).toBe("explicit-agent");
    delete process.env.DISPATCH_AGENT_NAME;
  });

  it("returns error when both agentName and DISPATCH_AGENT_NAME are missing", async () => {
    delete process.env.DISPATCH_AGENT_NAME;
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      jsonResponse([
        {
          id: "issue-cuid-1",
          number: 42,
          title: "Fix the thing",
          body: null,
          state: "open",
          url: "https://github.com/org/repo/issues/42",
          labels: [],
          assignees: [],
          commentsCount: 0,
          createdAt: new Date(),
          updatedAt: new Date(),
          closedAt: null,
          lastSyncedAt: new Date(),
          currentLane: "local",
          repository: { fullName: "org/repo" },
        },
      ]),
    );

    const result = await claimIssueHandler(makeArgs({ repoFullName: "org/repo", issueNumber: 42 }));

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("agentName is required");
    expect(result.content[0].text).toContain("DISPATCH_AGENT_NAME");
  });
});

describe("setIssueStatusHandler", () => {
  beforeEach(() => { vi.restoreAllMocks(); });

  it("passes blockedReason to the status client", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    fetchSpy
      .mockResolvedValueOnce(jsonResponse([
        {
          id: "issue-cuid-1",
          number: 42,
          title: "Fix the thing",
          body: null,
          state: "open",
          url: "https://github.com/org/repo/issues/42",
          labels: ["agent/test-agent"],
          assignees: [],
          commentsCount: 0,
          createdAt: new Date(),
          updatedAt: new Date(),
          closedAt: null,
          lastSyncedAt: new Date(),
          currentLane: "local",
          repository: { fullName: "org/repo" },
        },
      ]))
      .mockResolvedValueOnce(jsonResponse({ success: true, status: "status/blocked", labels: [] }));

    const result = await setIssueStatusHandler(makeArgs({
      repoFullName: "org/repo",
      issueNumber: 42,
      status: "blocked",
      blockedReason: "Waiting on API team",
    }));

    expect(result.isError).toBeUndefined();
    const call = fetchSpy.mock.calls[1] as [string, RequestInit];
    expect(JSON.parse(call[1].body as string).blockedReason).toBe("Waiting on API team");
  });

  it("returns status update result as JSON text", async () => {
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        jsonResponse([
          {
            id: "issue-cuid-1",
            number: 42,
            title: "Fix the thing",
            body: null,
            state: "open",
            url: "https://github.com/org/repo/issues/42",
            labels: ["agent/test-agent"],
            assignees: [],
            commentsCount: 0,
            createdAt: new Date(),
            updatedAt: new Date(),
            closedAt: null,
            lastSyncedAt: new Date(),
            currentLane: "local",
            repository: { fullName: "org/repo" },
          },
        ]),
      )
      .mockResolvedValueOnce(
        jsonResponse({ success: true, status: "status/in-progress", labels: ["agent/test-agent", "status/in-progress"] }),
      );

    const result = await setIssueStatusHandler(makeArgs({ repoFullName: "org/repo", issueNumber: 42, status: "in-progress" }));

    expect(result.isError).toBeUndefined();
    expect(result.content).toHaveLength(1);
    const parsed = JSON.parse(result.content[0].text as string);
    expect(parsed.success).toBe(true);
    expect(parsed.status).toBe("status/in-progress");
  });
});

describe("claimWorkHandler", () => {
  beforeEach(() => { vi.restoreAllMocks(); });

  it("returns claim work result with task contract", async () => {
    const issue = {
      id: "issue-cuid-1",
      number: 42,
      title: "Fix the thing",
      body: null,
      state: "open",
      url: "https://github.com/org/repo/issues/42",
      labels: ["priority/p1", "status/backlog"],
      assignees: [],
      commentsCount: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
      closedAt: null,
      lastSyncedAt: new Date(),
      currentLane: "local",
      repository: { fullName: "org/repo" },
    };

    // claimWork: pre-claim refresh + resolveIssue 3 times + POST claim + POST status = 6 fetch calls
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    fetchSpy
      .mockResolvedValueOnce(jsonResponse({ success: true, repo: "org/repo", issueNumber: 42, action: "updated", error: null })) // refresh (pre-claim, #1037)
      .mockResolvedValueOnce(jsonResponse([issue])) // resolve (claimWork)
      .mockResolvedValueOnce(jsonResponse([issue])) // resolve (claimIssue -> resolveIssue)
      .mockResolvedValueOnce(jsonResponse({ success: true, labels: [] }))       // POST claim
      .mockResolvedValueOnce(jsonResponse([issue])); // resolve (setIssueStatus)
    fetchSpy.mockResolvedValueOnce(
      jsonResponse({
        success: true,
        status: "status/in-progress",
        labels: ["priority/p1", "agent/test-agent", "status/in-progress"],
      }),
    ); // POST status

    const result = await claimWorkHandler(makeArgs({ repoFullName: "org/repo", issueNumber: 42, agentName: "test-agent" }));

    expect(result.isError).toBeUndefined();
    expect(result.content).toHaveLength(1);
    const parsed = JSON.parse(result.content[0].text as string);
    expect(parsed.issueId).toBe("issue-cuid-1");
    expect(parsed.repoFullName).toBe("org/repo");
    expect(parsed.issueNumber).toBe(42);
    expect(parsed.title).toBe("Fix the thing");
    expect(parsed.status).toBe("in-progress");
    // #1875: post-transition labels from the status call, not the pre-claim snapshot
    expect(parsed.labels).toEqual(["priority/p1", "agent/test-agent", "status/in-progress"]);
    expect(parsed.taskContract).toContain("[Task Contract]");
    expect(parsed.taskContract).toContain("#42");
  });

  it("uses custom status when provided", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    fetchSpy
      .mockResolvedValueOnce(jsonResponse({ success: true, repo: "org/repo", issueNumber: 42, action: "updated", error: null })) // refresh (pre-claim, #1037)
      .mockResolvedValueOnce(
        jsonResponse([
          {
            id: "issue-cuid-1",
            number: 42,
            title: "Fix the thing",
            body: null,
            state: "open",
            url: "https://github.com/org/repo/issues/42",
            labels: [],
            assignees: [],
            commentsCount: 0,
            createdAt: new Date(),
            updatedAt: new Date(),
            closedAt: null,
            lastSyncedAt: new Date(),
            currentLane: "local",
            repository: { fullName: "org/repo" },
          },
        ]),
      )
      .mockResolvedValueOnce(
        jsonResponse([
          {
            id: "issue-cuid-1",
            number: 42,
            title: "Fix the thing",
            body: null,
            state: "open",
            url: "https://github.com/org/repo/issues/42",
            labels: [],
            assignees: [],
            commentsCount: 0,
            createdAt: new Date(),
            updatedAt: new Date(),
            closedAt: null,
            lastSyncedAt: new Date(),
            currentLane: "local",
            repository: { fullName: "org/repo" },
          },
        ]),
      )
      .mockResolvedValueOnce(jsonResponse({ success: true, labels: [] }))
      .mockResolvedValueOnce(
        jsonResponse([
          {
            id: "issue-cuid-1",
            number: 42,
            title: "Fix the thing",
            body: null,
            state: "open",
            url: "https://github.com/org/repo/issues/42",
            labels: [],
            assignees: [],
            commentsCount: 0,
            createdAt: new Date(),
            updatedAt: new Date(),
            closedAt: null,
            lastSyncedAt: new Date(),
            currentLane: "local",
            repository: { fullName: "org/repo" },
          },
        ]),
      );
    fetchSpy.mockResolvedValueOnce(
      jsonResponse({ success: true, status: "status/in-review", labels: [] }),
    );

    const result = await claimWorkHandler(makeArgs({ repoFullName: "org/repo", issueNumber: 42, agentName: "test-agent", status: "in-review" }));

    const parsed = JSON.parse(result.content[0].text as string);
    expect(parsed.status).toBe("in-review");
  });

  it("passes force flag through", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    fetchSpy
      .mockResolvedValueOnce(jsonResponse({ success: true, repo: "org/repo", issueNumber: 42, action: "updated", error: null })) // refresh (pre-claim, #1037)
      .mockResolvedValueOnce(
        jsonResponse([
          {
            id: "issue-cuid-1",
            number: 42,
            title: "Fix the thing",
            body: null,
            state: "open",
            url: "https://github.com/org/repo/issues/42",
            labels: [],
            assignees: [],
            commentsCount: 0,
            createdAt: new Date(),
            updatedAt: new Date(),
            closedAt: null,
            lastSyncedAt: new Date(),
            currentLane: "local",
            repository: { fullName: "org/repo" },
          },
        ]),
      )
      .mockResolvedValueOnce(
        jsonResponse([
          {
            id: "issue-cuid-1",
            number: 42,
            title: "Fix the thing",
            body: null,
            state: "open",
            url: "https://github.com/org/repo/issues/42",
            labels: [],
            assignees: [],
            commentsCount: 0,
            createdAt: new Date(),
            updatedAt: new Date(),
            closedAt: null,
            lastSyncedAt: new Date(),
            currentLane: "local",
            repository: { fullName: "org/repo" },
          },
        ]),
      )
      .mockResolvedValueOnce(jsonResponse({ success: true, labels: [] }))
      .mockResolvedValueOnce(
        jsonResponse([
          {
            id: "issue-cuid-1",
            number: 42,
            title: "Fix the thing",
            body: null,
            state: "open",
            url: "https://github.com/org/repo/issues/42",
            labels: [],
            assignees: [],
            commentsCount: 0,
            createdAt: new Date(),
            updatedAt: new Date(),
            closedAt: null,
            lastSyncedAt: new Date(),
            currentLane: "local",
            repository: { fullName: "org/repo" },
          },
        ]),
      );
    fetchSpy.mockResolvedValueOnce(jsonResponse({ success: true, status: "", labels: [] }));

    await claimWorkHandler(makeArgs({ repoFullName: "org/repo", issueNumber: 42, agentName: "test-agent", force: true }));

    const call = (vi.mocked(fetch).mock.calls[3] as [string, RequestInit])[1];
    const body = JSON.parse(call.body as string) as Record<string, unknown>;
    expect(body.force).toBe(true);
  });

  it("passes refreshBeforeClaim through to client", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    fetchSpy
      .mockResolvedValueOnce(
        jsonResponse([
          {
            id: "issue-cuid-1",
            number: 42,
            title: "Fix the thing",
            body: null,
            state: "open",
            url: "https://github.com/org/repo/issues/42",
            labels: [],
            assignees: [],
            commentsCount: 0,
            createdAt: new Date(),
            updatedAt: new Date(),
            closedAt: null,
            lastSyncedAt: new Date(),
            currentLane: "local",
            repository: { fullName: "org/repo" },
          },
        ]),
      )
      .mockResolvedValueOnce(
        jsonResponse([
          {
            id: "issue-cuid-1",
            number: 42,
            title: "Fix the thing",
            body: null,
            state: "open",
            url: "https://github.com/org/repo/issues/42",
            labels: [],
            assignees: [],
            commentsCount: 0,
            createdAt: new Date(),
            updatedAt: new Date(),
            closedAt: null,
            lastSyncedAt: new Date(),
            currentLane: "local",
            repository: { fullName: "org/repo" },
          },
        ]),
      )
      .mockResolvedValueOnce(jsonResponse({ success: true, labels: [] }))
      .mockResolvedValueOnce(
        jsonResponse([
          {
            id: "issue-cuid-1",
            number: 42,
            title: "Fix the thing",
            body: null,
            state: "open",
            url: "https://github.com/org/repo/issues/42",
            labels: [],
            assignees: [],
            commentsCount: 0,
            createdAt: new Date(),
            updatedAt: new Date(),
            closedAt: null,
            lastSyncedAt: new Date(),
            currentLane: "local",
            repository: { fullName: "org/repo" },
          },
        ]),
      );
    fetchSpy.mockResolvedValueOnce(jsonResponse({ success: true, status: "", labels: [] }));

    await claimWorkHandler(makeArgs({ repoFullName: "org/repo", issueNumber: 42, agentName: "test-agent", refreshBeforeClaim: false }));

    // With refreshBeforeClaim: false and issue already found, should complete without refresh calls
    // Total calls: resolve + resolve(inside claim) + claim POST + resolve(inside setStatus) + status POST = 5
    expect(fetchSpy).toHaveBeenCalledTimes(5);
  });

  it("returns error when agentName is missing and DISPATCH_AGENT_NAME not set", async () => {
    delete process.env.DISPATCH_AGENT_NAME;
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      jsonResponse([
        {
          id: "issue-cuid-1",
          number: 42,
          title: "Fix the thing",
          body: null,
          state: "open",
          url: "https://github.com/org/repo/issues/42",
          labels: [],
          assignees: [],
          commentsCount: 0,
          createdAt: new Date(),
          updatedAt: new Date(),
          closedAt: null,
          lastSyncedAt: new Date(),
          currentLane: "local",
          repository: { fullName: "org/repo" },
        },
      ]),
    );

    const result = await claimWorkHandler(makeArgs({ repoFullName: "org/repo", issueNumber: 42 }));

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("agentName is required");
    expect(result.content[0].text).toContain("DISPATCH_AGENT_NAME");
  });

  it("uses DISPATCH_AGENT_NAME when agentName is omitted", async () => {
    process.env.DISPATCH_AGENT_NAME = "env-agent";
    const issue = {
      id: "issue-cuid-1",
      number: 42,
      title: "Fix the thing",
      body: null,
      state: "open",
      url: "https://github.com/org/repo/issues/42",
      labels: ["priority/p1"],
      assignees: [],
      commentsCount: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
      closedAt: null,
      lastSyncedAt: new Date(),
      currentLane: "local",
      repository: { fullName: "org/repo" },
    };

    const fetchSpy = vi.spyOn(globalThis, "fetch");
    fetchSpy
      .mockResolvedValueOnce(jsonResponse({ success: true, repo: "org/repo", issueNumber: 42, action: "updated", error: null })) // refresh (pre-claim, #1037)
      .mockResolvedValueOnce(jsonResponse([issue])) // resolve (claimWork)
      .mockResolvedValueOnce(jsonResponse([issue])) // resolve (claimIssue -> resolveIssue)
      .mockResolvedValueOnce(jsonResponse({ success: true, labels: [] }))       // POST claim
      .mockResolvedValueOnce(jsonResponse([issue])); // resolve (setIssueStatus)
    fetchSpy.mockResolvedValueOnce(
      jsonResponse({ success: true, status: "status/in-progress", labels: [] }),
    ); // POST status

    const result = await claimWorkHandler(makeArgs({ repoFullName: "org/repo", issueNumber: 42 }));

    expect(result.isError).toBeUndefined();
    const parsed = JSON.parse(result.content[0].text as string);
    expect(parsed.resolvedAgentName).toBe("env-agent");
    expect(parsed.taskContract).toContain("Agent: env-agent");
    // Verify the claim request used env-agent (call 3: refresh, resolve, resolve, POST claim)
    const call = vi.mocked(fetch).mock.calls[3] as [string, RequestInit];
    const body = JSON.parse(call[1].body as string);
    expect(body.agentName).toBe("env-agent");
    delete process.env.DISPATCH_AGENT_NAME;
  });

  it("rejects an invalid status before any network call (#1875)", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    const result = await claimWorkHandler(makeArgs({ repoFullName: "org/repo", issueNumber: 42, agentName: "test-agent", status: "in_progress" }));

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Invalid status");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("rejects blocked without a blockedReason before any network call (#1875)", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    const result = await claimWorkHandler(makeArgs({ repoFullName: "org/repo", issueNumber: 42, agentName: "test-agent", status: "blocked" }));

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("blockedReason");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("forwards blockedReason to the status call (#1875)", async () => {
    const issue = {
      id: "issue-cuid-1",
      number: 42,
      title: "Fix the thing",
      body: null,
      state: "open",
      url: "https://github.com/org/repo/issues/42",
      labels: ["priority/p1"],
      assignees: [],
      commentsCount: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
      closedAt: null,
      lastSyncedAt: new Date(),
      currentLane: "local",
      repository: { fullName: "org/repo" },
    };
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    fetchSpy
      .mockResolvedValueOnce(jsonResponse({ success: true, repo: "org/repo", issueNumber: 42, action: "updated", error: null })) // refresh (pre-claim, #1037)
      .mockResolvedValueOnce(jsonResponse([issue])) // resolve (claimWork)
      .mockResolvedValueOnce(jsonResponse([issue])) // resolve (claimIssue -> resolveIssue)
      .mockResolvedValueOnce(jsonResponse({ success: true, labels: [] }))       // POST claim
      .mockResolvedValueOnce(jsonResponse([issue])); // resolve (setIssueStatus)
    fetchSpy.mockResolvedValueOnce(
      jsonResponse({ success: true, status: "status/blocked", labels: ["status/blocked"] }),
    ); // POST status

    const result = await claimWorkHandler(makeArgs({ repoFullName: "org/repo", issueNumber: 42, agentName: "test-agent", status: "blocked", blockedReason: "Waiting on API team" }));

    expect(result.isError).toBeUndefined();
    const body = JSON.parse((vi.mocked(fetch).mock.calls[5] as [string, RequestInit])[1].body as string);
    expect(body.status).toBe("blocked");
    expect(body.blockedReason).toBe("Waiting on API team");
  });

  it("reports the committed claim when the status update fails (#1875)", async () => {
    const issue = {
      id: "issue-cuid-1",
      number: 42,
      title: "Fix the thing",
      body: null,
      state: "open",
      url: "https://github.com/org/repo/issues/42",
      labels: ["priority/p1"],
      assignees: [],
      commentsCount: 0,
      createdAt: new Date(),
      updatedAt: new Date(),
      closedAt: null,
      lastSyncedAt: new Date(),
      currentLane: "local",
      repository: { fullName: "org/repo" },
    };
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    fetchSpy
      .mockResolvedValueOnce(jsonResponse({ success: true, repo: "org/repo", issueNumber: 42, action: "updated", error: null })) // refresh (pre-claim, #1037)
      .mockResolvedValueOnce(jsonResponse([issue])) // resolve (claimWork)
      .mockResolvedValueOnce(jsonResponse([issue])) // resolve (claimIssue -> resolveIssue)
      .mockResolvedValueOnce(jsonResponse({ success: true, labels: [] }))       // POST claim
      .mockResolvedValueOnce(jsonResponse([issue])) // resolve (setIssueStatus)
      .mockResolvedValueOnce(errorResponse("Could not verify live GitHub labels", 503)); // POST status fails

    const result = await claimWorkHandler(makeArgs({ repoFullName: "org/repo", issueNumber: 42, agentName: "test-agent" }));

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("remains claimed by test-agent");

    const unclaimCalls = vi.mocked(fetch).mock.calls.filter((call) =>
      (call[0] as string).includes("/api/issues/unclaim"),
    );
    expect(unclaimCalls).toHaveLength(0);
  });
});

describe("refreshIssueHandler", () => {
  beforeEach(() => { vi.restoreAllMocks(); });

  it("returns refresh result as JSON text", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      jsonResponse({ success: true, repo: "org/repo", issueNumber: 42, action: "created", error: null }),
    );

    const result = await refreshIssueHandler(makeArgs({ repoFullName: "org/repo", issueNumber: 42 }));

    expect(result.isError).toBeUndefined();
    expect(result.content).toHaveLength(1);
    const parsed = JSON.parse(result.content[0].text as string);
    expect(parsed.success).toBe(true);
    expect(parsed.action).toBe("created");
    expect(parsed.repo).toBe("org/repo");
    expect(parsed.issueNumber).toBe(42);
  });

  it("returns error when refresh fails", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      errorResponse("Issue not found on GitHub", 404),
    );

    const result = await refreshIssueHandler(makeArgs({ repoFullName: "org/repo", issueNumber: 99 }));

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Error:");
    expect(result.content[0].text).toContain("not found");
  });
});

describe("syncRepoHandler", () => {
  beforeEach(() => { vi.restoreAllMocks(); });

  it("returns sync result as JSON text", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      jsonResponse({
        success: true,
        repos: 1,
        syncedCount: 5,
        results: [{ repo: "org/repo", synced: 5, error: null }],
      }),
    );

    const result = await syncRepoHandler(makeArgs({ repoFullName: "org/repo" }));

    expect(result.isError).toBeUndefined();
    expect(result.content).toHaveLength(1);
    const parsed = JSON.parse(result.content[0].text as string);
    expect(parsed.success).toBe(true);
    expect(parsed.repos).toBe(1);
    expect(parsed.syncedCount).toBe(5);
  });

  it("returns error when repo is not tracked", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      errorResponse("Repo not tracked", 404),
    );

    const result = await syncRepoHandler(makeArgs({ repoFullName: "unknown/repo" }));

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("Error:");
    expect(result.content[0].text).toContain("not tracked");
  });
});

describe("createServer", () => {
  beforeEach(() => { vi.restoreAllMocks(); });

  it("creates a server without throwing (tool registration)", () => {
    expect(() => createServer()).not.toThrow();
  });

  it("returns an McpServer instance", () => {
    const server = createServer();
    expect(server).toBeDefined();
    // McpServer has a `server` property that is the underlying Server
    expect((server as unknown as { server: unknown }).server).toBeDefined();
  });

  it("registers claim_work with an inputSchema that refuses statuses outside the board status set", () => {
    const server = createServer() as unknown as {
      _registeredTools: Record<string, { inputSchema: { safeParse(value: unknown): { success: boolean } } }>;
    };
    const schema = server._registeredTools["claim_work"]?.inputSchema;
    expect(schema).toBeDefined();
    const base = { repoFullName: "org/repo", issueNumber: 1 };
    const parse = (value: unknown) => schema?.safeParse(value).success;
    expect(parse({ ...base, status: "in-progress" })).toBe(true);
    expect(parse({ ...base, status: "blocked" })).toBe(true);
    expect(parse(base)).toBe(true);
    expect(parse({ ...base, status: "nope" })).toBe(false);
    expect(parse({ ...base, status: "in_progress" })).toBe(false);
  });
});

describe("startup DISPATCH_AGENT_NAME warning", () => {
  beforeEach(() => { vi.restoreAllMocks(); });

  it("emits warning when DISPATCH_AGENT_NAME is unset", () => {
    delete process.env.DISPATCH_AGENT_NAME;
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    warnIfAgentNameUnset();

    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("DISPATCH_AGENT_NAME is not set"),
    );
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("agentName argument"),
    );
  });

  it("does NOT emit warning when DISPATCH_AGENT_NAME is set", () => {
    process.env.DISPATCH_AGENT_NAME = "test-agent";
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    warnIfAgentNameUnset();

    expect(warnSpy).not.toHaveBeenCalledWith(
      expect.stringContaining("DISPATCH_AGENT_NAME is not set"),
    );
    delete process.env.DISPATCH_AGENT_NAME;
  });
});

describe("unclaimIssueHandler", () => {
  beforeEach(() => { vi.restoreAllMocks(); });

  it("resolves then POSTs /api/issues/unclaim and returns the result", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        jsonResponse([
          {
            id: "issue-cuid-1",
            number: 42,
            title: "Fix the thing",
            body: null,
            state: "open",
            url: "https://github.com/org/repo/issues/42",
            labels: ["agent/test-agent", "priority/p1", "status/in-progress"],
            assignees: [],
            commentsCount: 0,
            createdAt: new Date(),
            updatedAt: new Date(),
            closedAt: null,
            lastSyncedAt: new Date(),
            currentLane: "local",
            repository: { fullName: "org/repo" },
          },
        ]),
      )
      .mockResolvedValueOnce(
        jsonResponse({ success: true, labels: ["priority/p1", "status/ready"] }),
      );

    const result = await unclaimIssueHandler(makeArgs({ repoFullName: "org/repo", issueNumber: 42, agentName: "test-agent" }));

    expect(result.isError).toBeUndefined();
    const parsed = JSON.parse(result.content[0].text as string);
    expect(parsed.success).toBe(true);
    expect(parsed.labels).toContain("status/ready");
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

  it("errors when agentName is missing and DISPATCH_AGENT_NAME is unset", async () => {
    const saved = process.env.DISPATCH_AGENT_NAME;
    delete process.env.DISPATCH_AGENT_NAME;
    try {
      const result = await unclaimIssueHandler(makeArgs({ repoFullName: "org/repo", issueNumber: 42 }));
      expect(result.isError).toBe(true);
      const parsed = JSON.parse(result.content[0].text as string);
      expect(parsed.error).toMatch(/agentName is required/);
    } finally {
      if (saved !== undefined) process.env.DISPATCH_AGENT_NAME = saved;
    }
  });

  it("returns error when the unclaim API rejects", async () => {
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        jsonResponse([
          {
            id: "issue-cuid-1",
            number: 42,
            title: "Fix the thing",
            body: null,
            state: "open",
            url: "https://github.com/org/repo/issues/42",
            labels: ["priority/p1", "status/ready"],
            assignees: [],
            commentsCount: 0,
            createdAt: new Date(),
            updatedAt: new Date(),
            closedAt: null,
            lastSyncedAt: new Date(),
            currentLane: "local",
            repository: { fullName: "org/repo" },
          },
        ]),
      )
      .mockResolvedValueOnce(errorResponse("Issue is not assigned to test-agent", 400));

    const result = await unclaimIssueHandler(makeArgs({ repoFullName: "org/repo", issueNumber: 42, agentName: "test-agent" }));
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/not assigned/);
  });
});

describe("queue / pr-fix / groomer handlers", () => {
  beforeEach(() => { vi.restoreAllMocks(); });

  it("getQueueHandler returns the queue and falls back to env agent name", async () => {
    process.env.DISPATCH_AGENT_NAME = "env-agent";
    try {
      const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(jsonResponse([{ number: 1 }]));
      const result = await getQueueHandler(makeArgs({ lane: "local" }));
      expect(result.isError).toBeUndefined();
      expect(String(fetchMock.mock.calls[0][0])).toContain("/api/agents/env-agent/queue");
    } finally {
      delete process.env.DISPATCH_AGENT_NAME;
    }
  });

  it("getQueueHandler forwards includeWithheld to the queue API", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(jsonResponse([]));
    const result = await getQueueHandler(makeArgs({ agentName: "a", includeWithheld: true }));
    expect(result.isError).toBeUndefined();
    expect(String(fetchMock.mock.calls[0][0])).toContain("includeWithheld=true");
  });

  it("getQueueHandler errors without an agent name", async () => {
    const saved = process.env.DISPATCH_AGENT_NAME;
    delete process.env.DISPATCH_AGENT_NAME;
    try {
      const result = await getQueueHandler(makeArgs({}));
      expect(result.isError).toBe(true);
    } finally {
      if (saved !== undefined) process.env.DISPATCH_AGENT_NAME = saved;
    }
  });

  it("listIssuesHandler returns issues as JSON text", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(jsonResponse([{ number: 42 }]));
    const result = await listIssuesHandler(makeArgs({ repo: "org/repo", status: "ready" }));
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.content[0].text as string)).toHaveLength(1);
  });

  it("listPrFixesHandler returns queue items", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(jsonResponse([{ pr: 7 }]));
    const result = await listPrFixesHandler(makeArgs({ includeBlocked: true }));
    expect(result.isError).toBeUndefined();
  });

  it("markPrFixHandler surfaces API errors", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(errorResponse("PR fix queue item not found", 404));
    const result = await markPrFixHandler(makeArgs({ repo: "org/repo", pr: 7, status: "fixed" }));
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/not found/);
  });

  it("ackPrFixHandler forwards repo/pr/generation/agentName to the client", async () => {
    ackPrFixMock.mockResolvedValueOnce({ acknowledged: true });
    const result = await ackPrFixHandler(makeArgs({ repo: "org/repo", pr: 7, generation: 3, agentName: "worker" }));
    expect(result.isError).toBeUndefined();
    expect(ackPrFixMock).toHaveBeenCalledWith({ repo: "org/repo", pr: 7, generation: 3, agentName: "worker" });
    expect(JSON.parse(result.content[0].text as string)).toEqual({ acknowledged: true });
  });

  it("ackPrFixHandler surfaces API errors", async () => {
    ackPrFixMock.mockRejectedValueOnce(new DispatchClientError("PR fix queue item not found", 404));
    const result = await ackPrFixHandler(makeArgs({ repo: "org/repo", pr: 7, generation: 3 }));
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/not found/);
  });

  it("runGroomerHandler returns the groom result", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(jsonResponse({ candidateNumber: 12 }));
    const result = await runGroomerHandler(makeArgs({}));
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.content[0].text as string).candidateNumber).toBe(12);
  });

  it("requeuePrFixHandler forwards the writer-death confirmation snapshot", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(jsonResponse({ item: { id: "x" } }));
    const result = await requeuePrFixHandler(
      makeArgs({ repo: "org/repo", pr: 7, confirmWriterDead: true, snapshotToken: "fingerprint-1" }),
    );
    expect(result.isError).toBeUndefined();
    const body = JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string);
    expect(body.confirmWriterDead).toBe(true);
    expect(body.snapshotToken).toBe("fingerprint-1");
  });

  it("requeuePrFixHandler surfaces the refusal snapshot fingerprint", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          error: "Cannot requeue: generation 4 was handed out",
          confirmSnapshot: "fingerprint-1",
        }),
        { status: 400, headers: { "Content-Type": "application/json" } },
      ),
    );
    const result = await requeuePrFixHandler(makeArgs({ repo: "org/repo", pr: 7 }));
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("confirmSnapshot: fingerprint-1");
  });
});
