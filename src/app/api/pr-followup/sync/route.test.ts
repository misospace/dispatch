import { describe, expect, it, vi, beforeEach } from "vitest";
import { TEST_AGENT_TOKEN as mockToken, makeDispatchEnvMock, authedRequest } from "@/test/route-helpers";

process.env.DISPATCH_AGENT_TOKEN = mockToken;

vi.mock("@/lib/dispatch-env", () => makeDispatchEnvMock());

const { mocks } = vi.hoisted(() => ({
  mocks: {
    acquireLock: vi.fn().mockResolvedValue({ locked: true, runId: "test-run" }),
    releaseLock: vi.fn().mockResolvedValue(undefined),
    prFixQueueClient: vi.fn(),
    processPrFollowupEvents: vi.fn().mockResolvedValue({ enqueued: 0, skipped: 0 }),
    ingestMergeConflict: vi.fn().mockResolvedValue(null),
    clearResolvedConflictItems: vi.fn().mockResolvedValue(undefined),
    getTrackedRepos: vi.fn().mockResolvedValue([]),
    isAllowedBotAuthor: vi.fn(() => false),
    reconcileStalePrFixItems: vi.fn().mockResolvedValue({ checked: 0, markedStale: 0, errored: 0 }),
    reconcileArchivedRepoPrFixItems: vi.fn().mockResolvedValue({ checked: 0, markedStale: 0, errored: 0 }),
    reconcileForkPrFixItems: vi.fn().mockResolvedValue({ checked: 0, markedStale: 0, unverifiable: 0, errored: 0 }),
    reconcileDeletedPrFixItems: vi.fn().mockResolvedValue({ checked: 0, markedStale: 0, errored: 0 }),
  },
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {},
  asPrFixQueueClient: mocks.prFixQueueClient,
}));

vi.mock("@/lib/sync-lock", () => ({
  acquireLock: mocks.acquireLock,
  releaseLock: mocks.releaseLock,
}));

vi.mock("@/lib/pr-followup-ingestion", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/pr-followup-ingestion")>()),
  processPrFollowupEvents: mocks.processPrFollowupEvents,
  isAllowedBotAuthor: mocks.isAllowedBotAuthor,
  ingestMergeConflict: mocks.ingestMergeConflict,
  clearResolvedConflictItems: mocks.clearResolvedConflictItems,
}));

vi.mock("@/lib/config", () => ({
  getTrackedRepos: mocks.getTrackedRepos,
}));

vi.mock("@/lib/pr-fix-queue", () => ({
  reconcileStalePrFixItems: mocks.reconcileStalePrFixItems,
  reconcileArchivedRepoPrFixItems: mocks.reconcileArchivedRepoPrFixItems,
  reconcileForkPrFixItems: mocks.reconcileForkPrFixItems,
  reconcileDeletedPrFixItems: mocks.reconcileDeletedPrFixItems,
}));

import { POST } from "./route";
import { resetAuthCaches } from "@/lib/auth";
import { resetRateLimits } from "@/lib/rate-limit";

// Cast Request as NextRequest for type compatibility in tests
function asNextRequest(r: Request): any { return r; }

function postRequest(includeAuth = true) {
  return POST(asNextRequest(authedRequest("http://localhost/api/pr-followup/sync", { method: "POST", includeAuth })));
}

describe("POST /api/pr-followup/sync", () => {
  beforeEach(() => {
    delete process.env.DISPATCH_AUTH_MODE;
    resetAuthCaches();
    resetRateLimits();
    vi.clearAllMocks();
    mocks.acquireLock.mockResolvedValue({ locked: true, runId: "test-run" });
    mocks.releaseLock.mockResolvedValue(undefined);
    mocks.prFixQueueClient.mockReturnValue({});
    mocks.getTrackedRepos.mockResolvedValue([]);
    mocks.reconcileStalePrFixItems.mockResolvedValue({ checked: 0, markedStale: 0, errored: 0 });
    mocks.reconcileArchivedRepoPrFixItems.mockResolvedValue({ checked: 0, markedStale: 0, errored: 0 });
    mocks.reconcileForkPrFixItems.mockResolvedValue({ checked: 0, markedStale: 0, unverifiable: 0, errored: 0 });
    mocks.reconcileDeletedPrFixItems.mockResolvedValue({ checked: 0, markedStale: 0, errored: 0 });
  });

  it("returns 401 when no auth header is present", async () => {
    const res = await postRequest(false);

    expect(res.status).toBe(401);
    const body = await res.json();
    expect(body.error).toBe("Unauthorized");
  });

  it("returns 401 for bad bearer token", async () => {
    const headers: Record<string, string> = { Authorization: "Bearer wrong-token" };
    const res = await POST(asNextRequest(new Request("http://localhost/api/pr-followup/sync", { method: "POST", headers })));

    expect(res.status).toBe(401);
  });

  it("returns 500 when GITHUB_TOKEN is not configured", async () => {
    delete process.env.GITHUB_TOKEN;

    const res = await postRequest(true);

    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.error).toBe("GITHUB_TOKEN not configured");
  });

  it("returns success when no tracked repos", async () => {
    process.env.GITHUB_TOKEN = "gh_fake_token";
    mocks.getTrackedRepos.mockResolvedValue([]);

    const res = await postRequest(true);

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.message).toBe("No tracked repos configured");
  });

  it("runs the deleted-PR reap even with no tracked repos (#1651)", async () => {
    // The reap is item-driven: it names each row's own repository directly,
    // so the no-tracked-repos early return must not skip it — a row whose PR
    // was deleted upstream stays dispatchable forever if it does.
    process.env.GITHUB_TOKEN = "gh_fake_token";
    mocks.getTrackedRepos.mockResolvedValue([]);
    mocks.reconcileDeletedPrFixItems.mockResolvedValue({ checked: 3, markedStale: 1, errored: 0 });
    const fetchMock = vi.fn(async () => {
      throw new Error("no GitHub scan expected with an empty tracked-repo list");
    });
    vi.stubGlobal("fetch", fetchMock);

    const res = await postRequest(true);

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.message).toBe("No tracked repos configured");
    expect(mocks.reconcileDeletedPrFixItems).toHaveBeenCalledTimes(1);
    expect(body.deletedReapChecked).toBe(3);
    expect(body.deletedReaped).toBe(1);
    expect(body.deletedReapErrored).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
    // The repo-list-driven reaps stay skipped on this path.
    expect(mocks.reconcileStalePrFixItems).not.toHaveBeenCalled();
    expect(mocks.reconcileArchivedRepoPrFixItems).not.toHaveBeenCalled();

    vi.unstubAllGlobals();
  });

  it("reports a failed deleted-PR reap on the no-tracked-repos path without failing the sync (#1651)", async () => {
    process.env.GITHUB_TOKEN = "gh_fake_token";
    mocks.getTrackedRepos.mockResolvedValue([]);
    mocks.reconcileDeletedPrFixItems.mockRejectedValueOnce(new Error("db down"));

    const res = await postRequest(true);

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.message).toBe("No tracked repos configured");
    expect(mocks.reconcileDeletedPrFixItems).toHaveBeenCalledTimes(1);
    expect(body.deletedReapChecked).toBe(0);
    expect(body.deletedReaped).toBe(0);
    expect(body.deletedReapErrored).toBe(1);
  });

  it("returns 409 when another pr-followup sync holds the lock", async () => {
    mocks.acquireLock.mockResolvedValue({ locked: false });

    const res = await postRequest(true);

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ locked: true });
    expect(mocks.acquireLock).toHaveBeenCalledWith("pr-followup");
    expect(mocks.getTrackedRepos).not.toHaveBeenCalled();
    expect(mocks.releaseLock).not.toHaveBeenCalled();
  });

  it("unauthorized request does not call getTrackedRepos", async () => {
    await postRequest(false);

    expect(mocks.getTrackedRepos).not.toHaveBeenCalled();
  });

  it("queries check-runs with status=completed and enqueues a failing check as an event", async () => {
    process.env.GITHUB_TOKEN = "gh_fake_token";
    mocks.getTrackedRepos.mockResolvedValue(["misospace/KubeTix"]);
    mocks.isAllowedBotAuthor.mockReturnValue(true);

    const jsonRes = (data: unknown) => ({ ok: true, headers: new Headers(), json: async () => data, text: async () => "" });
    let checksUrl = "";
    const fetchMock = vi.fn(async (url: string) => {
      const u = String(url);
      if (u.includes("/pulls?state=open")) {
        return jsonRes([{
          id: 1, number: 207, url: "https://gh/pr/207", title: "fix (#165)", body: "Fixes #165",
          state: "open", user: { login: "itsmiso-ai" }, head: { ref: "foreman/x/issue-165" },
          base: { ref: "main" }, merged_at: null, draft: false, mergeable_state: "clean",
        }]);
      }
      if (u.includes("/comments")) return jsonRes([]);
      if (u.includes("/reviews")) return jsonRes([]);
      if (u.includes("/check-runs")) {
        checksUrl = u;
        return jsonRes({ check_runs: [{ id: 99, name: "test", conclusion: "failure", html_url: "https://gh/run/99", output: { summary: "boom" } }] });
      }
      return jsonRes([]);
    });
    vi.stubGlobal("fetch", fetchMock);

    const res = await postRequest(true);
    expect(res.status).toBe(200);

    // The bug: status=end returns zero check-runs, so failing CI is never seen.
    expect(checksUrl).toContain("status=completed");
    expect(checksUrl).not.toContain("status=end");

    // The failing check must reach the ingestion pipeline as a check_run event.
    const events = mocks.processPrFollowupEvents.mock.calls.at(-1)?.[1] ?? [];
    expect(events.some((e: { eventType?: string }) => e.eventType === "check_run")).toBe(true);

    vi.unstubAllGlobals();
  });

  it("captures the PR head SHA from the list endpoint and threads it into events (#940)", async () => {
    process.env.GITHUB_TOKEN = "gh_fake_token";
    mocks.getTrackedRepos.mockResolvedValue(["misospace/KubeTix"]);
    mocks.isAllowedBotAuthor.mockReturnValue(true);

    const jsonRes = (data: unknown) => ({ ok: true, headers: new Headers(), json: async () => data, text: async () => "" });
    const fetchMock = vi.fn(async (url: string) => {
      const u = String(url);
      if (u.includes("/pulls?state=open")) {
        return jsonRes([{
          id: 1, number: 467, url: "https://gh/pr/467", title: "fix", body: "Fixes #1",
          state: "open", user: { login: "itsmiso-ai" },
          // The list endpoint returns head.sha; the sync captures it so a
          // later FIXED transition can verify the workload pushed a fix.
          head: { ref: "fix/x", sha: "efc36e3ddeadbeef" },
          base: { ref: "main" }, merged_at: null, draft: false, mergeable_state: "clean",
        }]);
      }
      if (u.includes("/comments")) {
        return jsonRes([{
          id: 11, body: "Test failed: expected 200", user: { login: "reviewer" },
          created_at: "2026-09-04T11:00:00Z", updated_at: "2026-09-04T11:00:00Z",
        }]);
      }
      if (u.includes("/pulls/467/reviews")) {
        return jsonRes([{
          id: 22, body: "Use the right path", state: "CHANGES_REQUESTED",
          user: { login: "reviewer" }, submitted_at: "2026-09-04T11:04:17Z",
        }]);
      }
      if (u.includes("/pulls/467/comments")) return jsonRes([]);
      if (u.includes("/check-runs")) return jsonRes({ check_runs: [] });
      return jsonRes([]);
    });
    vi.stubGlobal("fetch", fetchMock);

    const res = await postRequest(true);
    expect(res.status).toBe(200);

    const events = mocks.processPrFollowupEvents.mock.calls.at(-1)?.[1] ?? [];
    // Every event for that PR carries the head SHA captured at sync time.
    expect(events.length).toBeGreaterThan(0);
    for (const event of events) {
      expect(event.headSha).toBe("efc36e3ddeadbeef");
    }

    vi.unstubAllGlobals();
  });

  it("resolves the corroborated branch convention over an incidental body reference (#1070 shape)", async () => {
    process.env.GITHUB_TOKEN = "gh_fake_token";
    mocks.getTrackedRepos.mockResolvedValue(["misospace/courier"]);
    mocks.isAllowedBotAuthor.mockReturnValue(true);

    const jsonRes = (data: unknown) => ({ ok: true, headers: new Headers(), json: async () => data, text: async () => "" });
    const fetchMock = vi.fn(async (url: string) => {
      const u = String(url);
      if (u.includes("/pulls?state=open")) {
        return jsonRes([{
          id: 1, number: 1070, url: "https://gh/pr/1070", title: "fix: carry forward",
          // The incident shape: the body quotes a DIFFERENT issue while the
          // repo-scoped work branch names the real parent.
          body: "That work is issue #996 and stays out of this change.",
          state: "open", user: { login: "itsmiso-ai" },
          head: { ref: "courier/misospace/courier/issue-994", sha: "abc123" },
          base: { ref: "main" }, merged_at: null, draft: false, mergeable_state: "clean",
        }]);
      }
      if (u.includes("/comments")) return jsonRes([{
        id: 11, body: "Test failed: expected 200", user: { login: "reviewer" },
        created_at: "2026-12-01T11:00:00Z", updated_at: "2026-12-01T11:00:00Z",
      }]);
      if (u.includes("/reviews")) return jsonRes([]);
      if (u.includes("/check-runs")) return jsonRes({ check_runs: [] });
      return jsonRes([]);
    });
    vi.stubGlobal("fetch", fetchMock);

    const res = await postRequest(true);
    expect(res.status).toBe(200);

    const events = mocks.processPrFollowupEvents.mock.calls.at(-1)?.[1] ?? [];
    expect(events.length).toBeGreaterThan(0);
    for (const event of events) {
      expect(event.linkedIssue).toBe(994);
    }
    // The corroborated convention resolves in the first pass: the PR commits
    // endpoint is not consulted for a PR that already names its parent.
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/pulls/1070/commits"))).toBe(false);

    vi.unstubAllGlobals();
  });

  it("consults commit messages when the title/body name several issues", async () => {
    process.env.GITHUB_TOKEN = "gh_fake_token";
    mocks.getTrackedRepos.mockResolvedValue(["misospace/courier"]);
    mocks.isAllowedBotAuthor.mockReturnValue(true);

    const jsonRes = (data: unknown) => ({ ok: true, headers: new Headers(), json: async () => data, text: async () => "" });
    const fetchMock = vi.fn(async (url: string) => {
      const u = String(url);
      if (u.includes("/pulls?state=open")) {
        return jsonRes([{
          id: 1, number: 500, url: "https://gh/pr/500", title: "fix: thing",
          // An ambiguous body: several issue numbers, so the bare-reference
          // scan alone cannot decide the parent.
          body: "note #7 and also #8",
          state: "open", user: { login: "itsmiso-ai" }, head: { ref: "fix/thing", sha: "def456" },
          base: { ref: "main" }, merged_at: null, draft: false, mergeable_state: "clean",
        }]);
      }
      if (u.includes("/pulls/500/commits")) {
        return jsonRes([{ commit: { message: "fix: thing\n\nFixes #42\n" } }]);
      }
      if (u.includes("/comments")) return jsonRes([{
        id: 12, body: "Test failed: expected 200", user: { login: "reviewer" },
        created_at: "2026-12-01T11:00:00Z", updated_at: "2026-12-01T11:00:00Z",
      }]);
      if (u.includes("/reviews")) return jsonRes([]);
      if (u.includes("/check-runs")) return jsonRes({ check_runs: [] });
      return jsonRes([]);
    });
    vi.stubGlobal("fetch", fetchMock);

    const res = await postRequest(true);
    expect(res.status).toBe(200);

    // An ambiguous body defers on its own, so the commits are consulted and
    // the commit's closing declaration resolves the parent.
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/pulls/500/commits"))).toBe(true);
    const events = mocks.processPrFollowupEvents.mock.calls.at(-1)?.[1] ?? [];
    expect(events.length).toBeGreaterThan(0);
    for (const event of events) {
      expect(event.linkedIssue).toBe(42);
    }

    vi.unstubAllGlobals();
  });

  it("does not consult commit messages when the title/body name exactly one issue (#1844 review)", async () => {
    process.env.GITHUB_TOKEN = "gh_fake_token";
    mocks.getTrackedRepos.mockResolvedValue(["misospace/courier"]);
    mocks.isAllowedBotAuthor.mockReturnValue(true);

    const jsonRes = (data: unknown) => ({ ok: true, headers: new Headers(), json: async () => data, text: async () => "" });
    const fetchMock = vi.fn(async (url: string) => {
      const u = String(url);
      if (u.includes("/pulls?state=open")) {
        return jsonRes([{
          id: 1, number: 501, url: "https://gh/pr/501", title: "fix: thing",
          body: "note #7",
          state: "open", user: { login: "itsmiso-ai" }, head: { ref: "fix/thing", sha: "def456" },
          base: { ref: "main" }, merged_at: null, draft: false, mergeable_state: "clean",
        }]);
      }
      if (u.includes("/pulls/501/commits")) {
        return jsonRes([{ commit: { message: "fix: thing\n\nFixes #42\n" } }]);
      }
      if (u.includes("/comments")) return jsonRes([{
        id: 13, body: "Test failed: expected 200", user: { login: "reviewer" },
        created_at: "2026-12-01T11:00:00Z", updated_at: "2026-12-01T11:00:00Z",
      }]);
      if (u.includes("/reviews")) return jsonRes([]);
      if (u.includes("/check-runs")) return jsonRes({ check_runs: [] });
      return jsonRes([]);
    });
    vi.stubGlobal("fetch", fetchMock);

    const res = await postRequest(true);
    expect(res.status).toBe(200);

    // A body that names exactly one issue is taken as it stands: the commits
    // cannot change the answer, so the extra GitHub call per PR per cycle is
    // not spent.
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/pulls/501/commits"))).toBe(false);
    const events = mocks.processPrFollowupEvents.mock.calls.at(-1)?.[1] ?? [];
    expect(events.length).toBeGreaterThan(0);
    for (const event of events) {
      expect(event.linkedIssue).toBe(7);
    }

    vi.unstubAllGlobals();
  });

  it("detects a merge conflict via the per-PR detail fetch (list endpoint omits mergeability)", async () => {
    process.env.GITHUB_TOKEN = "gh_fake_token";
    mocks.getTrackedRepos.mockResolvedValue(["misospace/windowstead"]);
    mocks.isAllowedBotAuthor.mockReturnValue(true);

    const jsonRes = (data: unknown) => ({ ok: true, headers: new Headers(), json: async () => data, text: async () => "" });
    const fetchMock = vi.fn(async (url: string) => {
      const u = String(url);
      // List endpoint: NO mergeable/mergeable_state (as GitHub actually behaves).
      if (u.includes("/pulls?state=open")) {
        return jsonRes([{
          id: 1, number: 263, url: "https://gh/pr/263", title: "dedup worker cap", body: "Fixes #229",
          state: "open", user: { login: "itsmiso-ai" },
          head: { ref: "foreman/x/issue-229", repo: { full_name: "misospace/windowstead" } },
          base: { ref: "main" }, merged_at: null, draft: false,
        }]);
      }
      // Per-PR detail GET: carries mergeable_state=dirty (the conflict signal).
      if (/\/pulls\/\d+$/.test(u)) return jsonRes({ mergeable_state: "dirty", mergeable: false });
      return jsonRes([]);
    });
    vi.stubGlobal("fetch", fetchMock);

    const res = await postRequest(true);
    expect(res.status).toBe(200);

    // The gap this closes: a conflicting PR now reaches ingestMergeConflict.
    expect(mocks.ingestMergeConflict).toHaveBeenCalledTimes(1);
    expect(mocks.ingestMergeConflict.mock.calls[0][1]).toMatchObject({
      prNumber: 263,
      mergeable: "CONFLICTING",
      // #1637: the REBASE lane carries the head-repo proof the gate needs.
      headRepoFullName: "misospace/windowstead",
    });
    expect(mocks.clearResolvedConflictItems).not.toHaveBeenCalled();

    vi.unstubAllGlobals();
  });

  it("does not enqueue or clear when mergeability is still 'unknown' (GitHub computing)", async () => {
    process.env.GITHUB_TOKEN = "gh_fake_token";
    mocks.getTrackedRepos.mockResolvedValue(["misospace/windowstead"]);
    mocks.isAllowedBotAuthor.mockReturnValue(true);

    const jsonRes = (data: unknown) => ({ ok: true, headers: new Headers(), json: async () => data, text: async () => "" });
    const fetchMock = vi.fn(async (url: string) => {
      const u = String(url);
      if (u.includes("/pulls?state=open")) {
        return jsonRes([{
          id: 1, number: 264, url: "https://gh/pr/264", title: "wip", body: "Fixes #254",
          state: "open", user: { login: "itsmiso-ai" }, head: { ref: "foreman/x/issue-254" },
          base: { ref: "main" }, merged_at: null, draft: false,
        }]);
      }
      if (/\/pulls\/\d+$/.test(u)) return jsonRes({ mergeable_state: "unknown", mergeable: null });
      return jsonRes([]);
    });
    vi.stubGlobal("fetch", fetchMock);

    const res = await postRequest(true);
    expect(res.status).toBe(200);
    expect(mocks.ingestMergeConflict).not.toHaveBeenCalled();
    expect(mocks.clearResolvedConflictItems).not.toHaveBeenCalled();

    vi.unstubAllGlobals();
  });

  // #1276 review: the sync is the only timer-driven producer of merge_state
  // observations, and it used to drop `clean` before ingestion. The durable
  // `merge_state:<repo>#<pr>` baseline could therefore never be retired by a
  // clearing, because the clearing never arrived. The per-PR mergeability read
  // is also what carries the head the cleared `merge_conflict` baseline names.
  it("forwards a clean merge state and the head that a cleared conflict baseline records", async () => {
    process.env.GITHUB_TOKEN = "gh_fake_token";
    mocks.getTrackedRepos.mockResolvedValue(["misospace/windowstead"]);
    mocks.isAllowedBotAuthor.mockReturnValue(true);

    const jsonRes = (data: unknown) => ({ ok: true, headers: new Headers(), json: async () => data, text: async () => "" });
    const fetchMock = vi.fn(async (url: string) => {
      const u = String(url);
      if (u.includes("/pulls?state=open")) {
        return jsonRes([{
          id: 1, number: 265, url: "https://gh/pr/265", title: "fix", body: "Fixes #255",
          state: "open", user: { login: "itsmiso-ai" },
          head: { ref: "foreman/x/issue-255", sha: "head-265" },
          base: { ref: "main" }, merged_at: null, draft: false, mergeable_state: "clean",
        }]);
      }
      // Behind, not conflicting: the item is cleared, and the cleared ledger
      // version names the head it was observed at.
      if (/\/pulls\/\d+$/.test(u)) return jsonRes({ mergeable_state: "behind", mergeable: true });
      return jsonRes([]);
    });
    vi.stubGlobal("fetch", fetchMock);

    const res = await postRequest(true);
    expect(res.status).toBe(200);

    const events = mocks.processPrFollowupEvents.mock.calls.at(-1)?.[1] ?? [];
    expect(
      events.some((e: { eventType: string; mergeStateStatus?: string }) =>
        e.eventType === "merge_state" && e.mergeStateStatus === "clean"),
      "a clean merge state must reach ingestion so the record-only baseline path is reachable from the sync",
    ).toBe(true);

    expect(mocks.clearResolvedConflictItems).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ repoFullName: "misospace/windowstead", prNumber: 265, headSha: "head-265" }),
    );

    vi.unstubAllGlobals();
  });

  // #1817 review: GitHub returns reviews oldest-first, so a record cap on the
  // sweep's reviews read truncates the NEWEST reviews — exactly the ones the
  // restore-time reconciliation needs to find a superseding approval. The read
  // paginates to the end (the reason the adapter paginates fully), and the
  // complete set rides into the clear call.
  it("hands the clear call the COMPLETE review set across pages (#1817 review)", async () => {
    process.env.GITHUB_TOKEN = "gh_fake_token";
    mocks.getTrackedRepos.mockResolvedValue(["misospace/windowstead"]);
    mocks.isAllowedBotAuthor.mockReturnValue(true);

    const pageOne = Array.from({ length: 100 }, (_, i) => ({
      id: i + 1,
      state: "COMMENTED",
      user: { login: "reviewer" },
      submitted_at: `2026-11-15T10:00:${String(i).padStart(2, "0")}Z`,
      commit_id: "head-266",
    }));
    const pageTwo = [
      {
        id: 101,
        state: "APPROVED",
        user: { login: "reviewer" },
        submitted_at: "2026-11-15T12:00:00Z",
        commit_id: "head-266",
      },
    ];
    const res2 = (data: unknown, headers?: Headers) => ({
      ok: true,
      headers: headers ?? new Headers(),
      json: async () => data,
      text: async () => "",
    });
    const fetchMock = vi.fn(async (url: string) => {
      const u = String(url);
      if (u.includes("/pulls?state=open")) {
        return res2([{
          id: 1, number: 266, url: "https://gh/pr/266", title: "fix", body: "Fixes #256",
          state: "open", user: { login: "itsmiso-ai" },
          head: { ref: "foreman/x/issue-256", sha: "head-266" },
          base: { ref: "main" }, merged_at: null, draft: false,
        }]);
      }
      if (/\/pulls\/\d+$/.test(u)) return res2({ mergeable_state: "clean", mergeable: true });
      if (u.includes("/pulls/266/reviews")) {
        if (u.includes("page=2")) return res2(pageTwo);
        const headers = new Headers();
        headers.set(
          "Link",
          `<https://api.github.com/repos/misospace/windowstead/pulls/266/reviews?per_page=100&page=2>; rel="next"`,
        );
        return res2(pageOne, headers);
      }
      return res2([]);
    });
    vi.stubGlobal("fetch", fetchMock);

    const res = await postRequest(true);
    expect(res.status).toBe(200);

    expect(mocks.clearResolvedConflictItems).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        repoFullName: "misospace/windowstead",
        prNumber: 266,
        liveReviews: expect.arrayContaining([
          expect.objectContaining({ id: "101", state: "APPROVED" }),
        ]),
      }),
    );

    vi.unstubAllGlobals();
  });

  // #1637: the ingestion gate refuses queue work whose head repo is not the
  // base repo, so the sync scan must project the list endpoint's
  // head.repo.full_name into every event it produces — the route is a pure
  // projector here; the refusal itself is pinned in the ingestion lib tests.
  it("projects the PR head repository full name into every event (#1637)", async () => {
    process.env.GITHUB_TOKEN = "gh_fake_token";
    mocks.getTrackedRepos.mockResolvedValue(["misospace/KubeTix"]);
    mocks.isAllowedBotAuthor.mockReturnValue(true);

    const jsonRes = (data: unknown) => ({ ok: true, headers: new Headers(), json: async () => data, text: async () => "" });
    const fetchMock = vi.fn(async (url: string) => {
      const u = String(url);
      if (u.includes("/pulls?state=open")) {
        return jsonRes([{
          id: 1, number: 470, url: "https://gh/pr/470", title: "fix", body: "Fixes #1",
          state: "open", user: { login: "itsmiso-ai" },
          head: { ref: "fix/x", sha: "sha-470", repo: { full_name: "misospace/KubeTix" } },
          base: { ref: "main" }, merged_at: null, draft: false, mergeable_state: "clean",
        }, {
          // Fork PR on the same tracked base repo: the sync must carry the FORK
          // identity so ingestion can see the mismatch and refuse fail-closed.
          id: 2, number: 471, url: "https://gh/pr/471", title: "fork fix", body: "Fixes #1",
          state: "open", user: { login: "itsmiso-ai" },
          head: { ref: "contrib/fix", sha: "sha-471", repo: { full_name: "contributor/KubeTix" } },
          base: { ref: "main" }, merged_at: null, draft: false, mergeable_state: "clean",
        }]);
      }
      if (u.includes("/issues/470/comments")) {
        return jsonRes([{
          id: 11, body: "Test failed: expected 200", user: { login: "reviewer" },
          created_at: "2026-11-15T11:00:00Z", updated_at: "2026-11-15T11:00:00Z",
        }]);
      }
      if (u.includes("/issues/471/comments")) {
        return jsonRes([{
          id: 12, body: "Test failed: expected 200", user: { login: "reviewer" },
          created_at: "2026-11-15T11:00:00Z", updated_at: "2026-11-15T11:00:00Z",
        }]);
      }
      if (u.includes("/pulls/470/reviews")) {
        return jsonRes([{
          id: 21, body: "Use the right path", state: "CHANGES_REQUESTED",
          user: { login: "reviewer" }, submitted_at: "2026-11-15T11:04:00Z", commit_id: "sha-470",
        }]);
      }
      if (u.includes("/pulls/470/comments")) {
        return jsonRes([{
          id: 31, body: "nit: rename this", user: { login: "reviewer" },
          path: "src/a.ts", line: 3, updated_at: "2026-11-15T11:05:00Z", commit_id: "sha-470",
        }]);
      }
      if (u.includes("/check-runs")) {
        return jsonRes({ check_runs: [{ id: 99, name: "lint", conclusion: "failure", html_url: "https://github.com/misospace/KubeTix/actions/runs/1/job/99", output: { summary: "boom" } }] });
      }
      return jsonRes([]);
    });
    vi.stubGlobal("fetch", fetchMock);

    const res = await postRequest(true);
    expect(res.status).toBe(200);

    const events = mocks.processPrFollowupEvents.mock.calls.at(-1)?.[1] ?? [];
    const baseEvents = events.filter((e: { prNumber: number }) => e.prNumber === 470);
    const forkEvents = events.filter((e: { prNumber: number }) => e.prNumber === 471);
    // Every event type the scan produces must carry the proof, not just
    // comments: review, review_comment, check_run and merge_state ride the
    // same gate.
    expect(new Set(baseEvents.map((e: { eventType: string }) => e.eventType))).toEqual(
      new Set(["comment", "review_comment", "review", "check_run", "merge_state"]),
    );
    expect(forkEvents.length).toBeGreaterThan(0);
    for (const event of baseEvents) {
      expect(event.headRepoFullName).toBe("misospace/KubeTix");
    }
    // The fork's head repo is projected as-is — it must NOT be silently
    // replaced with the tracked base repo, or the gate would never fire.
    for (const event of forkEvents) {
      expect(event.headRepoFullName).toBe("contributor/KubeTix");
    }

    vi.unstubAllGlobals();
  });

  it("calls reconcileStalePrFixItems during sync to reap stale queue items", async () => {
    process.env.GITHUB_TOKEN = "gh_fake_token";
    mocks.getTrackedRepos.mockResolvedValue(["misospace/windowstead"]);
    mocks.isAllowedBotAuthor.mockReturnValue(true);
    mocks.reconcileStalePrFixItems.mockResolvedValue({ checked: 5, markedStale: 3, errored: 0 });
    mocks.reconcileArchivedRepoPrFixItems.mockResolvedValue({ checked: 2, markedStale: 2, errored: 0 });
    mocks.reconcileForkPrFixItems.mockResolvedValue({ checked: 3, markedStale: 1, unverifiable: 1, errored: 0 });
    mocks.reconcileDeletedPrFixItems.mockResolvedValue({ checked: 1, markedStale: 1, errored: 0 });

    const jsonRes = (data: unknown) => ({ ok: true, headers: new Headers(), json: async () => data, text: async () => "" });
    const fetchMock = vi.fn(async (url: string) => {
      const u = String(url);
      if (u.includes("/pulls?state=open")) {
        return jsonRes([]);
      }
      return jsonRes([]);
    });
    vi.stubGlobal("fetch", fetchMock);

    const res = await postRequest(true);
    expect(res.status).toBe(200);

    const body = await res.json();
    expect(body.staleReaped).toBe(3);
    expect(mocks.reconcileStalePrFixItems).toHaveBeenCalled();
    expect(body.archivedReaped).toBe(2);
    expect(mocks.reconcileArchivedRepoPrFixItems).toHaveBeenCalled();
    // #1638: the sync cycle also drains legacy fork rows to STALE.
    expect(body.forkReaped).toBe(1);
    expect(mocks.reconcileForkPrFixItems).toHaveBeenCalled();
    expect(body.deletedReaped).toBe(1);
    expect(body.deletedReapChecked).toBe(1);
    expect(mocks.reconcileDeletedPrFixItems).toHaveBeenCalled();

    vi.unstubAllGlobals();
  });

  it("reports a failed deleted-PR reap pass as errored without failing the sync (#1641 review)", async () => {
    process.env.GITHUB_TOKEN = "gh_fake_token";
    mocks.getTrackedRepos.mockResolvedValue(["misospace/windowstead"]);
    mocks.isAllowedBotAuthor.mockReturnValue(true);
    mocks.reconcileDeletedPrFixItems.mockRejectedValueOnce(new Error("db down"));

    const jsonRes = (data: unknown) => ({ ok: true, headers: new Headers(), json: async () => data, text: async () => "" });
    const fetchMock = vi.fn(async () => jsonRes([]));
    vi.stubGlobal("fetch", fetchMock);

    const res = await postRequest(true);
    // A failed pass never fails the sync — but it IS a failed pass, so the
    // response must say so instead of reporting a clean zero.
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.deletedReapErrored).toBe(1);
    expect(body.deletedReaped).toBe(0);

    vi.unstubAllGlobals();
  });

  it("includes reposFailed in response when a repo fetch fails (non-rate-limit)", async () => {
    process.env.GITHUB_TOKEN = "gh_fake_token";
    mocks.getTrackedRepos.mockResolvedValue(["misospace/KubeTix", "misospace/windowstead"]);
    mocks.isAllowedBotAuthor.mockReturnValue(true);

    const jsonRes = (data: unknown) => ({ ok: true, headers: new Headers(), json: async () => data, text: async () => "" });
    const fetchMock = vi.fn(async (url: string) => {
      const u = String(url);
      if (u.includes("/pulls?state=open")) {
        // First repo fails with a generic error
        if (u.includes("KubeTix")) throw new Error("network error");
        return jsonRes([]);
      }
      return jsonRes([]);
    });
    vi.stubGlobal("fetch", fetchMock);

    const res = await postRequest(true);
    expect(res.status).toBe(200);

    const body = await res.json();
    expect(body.reposFailed).toBe(1);
    expect(body.reposScanned).toBe(1);
    expect(body.rateLimited).toBe(false);

    vi.unstubAllGlobals();
  });

  it("stops fetching remaining repos on rate limit and sets rateLimited flag", async () => {
    process.env.GITHUB_TOKEN = "gh_fake_token";
    mocks.getTrackedRepos.mockResolvedValue(["misospace/KubeTix", "misospace/windowstead", "misospace/other"]);
    mocks.isAllowedBotAuthor.mockReturnValue(true);

    const jsonRes = (data: unknown) => ({ ok: true, headers: new Headers(), json: async () => data, text: async () => "" });
    const fetchMock = vi.fn(async (url: string) => {
      const u = String(url);
      if (u.includes("/pulls?state=open")) {
        // First repo succeeds, second hits rate limit
        if (u.includes("KubeTix")) return jsonRes([]);
        if (u.includes("windowstead")) {
          const err: any = new Error("Rate limit exceeded");
          err.response = { status: 403 };
          throw err;
        }
        // This should never be called because we break on rate limit
        return jsonRes([]);
      }
      return jsonRes([]);
    });
    vi.stubGlobal("fetch", fetchMock);

    const res = await postRequest(true);
    expect(res.status).toBe(200);

    const body = await res.json();
    expect(body.reposFailed).toBe(1);
    expect(body.rateLimited).toBe(true);

    // "other" should never have been fetched
    expect(fetchMock.mock.calls.some((call: [string]) => call[0].includes("other"))).toBe(false);
    // #1641: a rate-limited pass must not add per-item existence probes.
    expect(mocks.reconcileDeletedPrFixItems).not.toHaveBeenCalled();

    vi.unstubAllGlobals();
  });

  it("stops fetching remaining repos on rate limit detected via error message", async () => {
    process.env.GITHUB_TOKEN = "gh_fake_token";
    mocks.getTrackedRepos.mockResolvedValue(["misospace/KubeTix", "misospace/windowstead"]);
    mocks.isAllowedBotAuthor.mockReturnValue(true);

    const jsonRes = (data: unknown) => ({ ok: true, headers: new Headers(), json: async () => data, text: async () => "" });
    const fetchMock = vi.fn(async (url: string) => {
      const u = String(url);
      if (u.includes("/pulls?state=open")) {
        if (u.includes("KubeTix")) return jsonRes([]);
        throw new Error("Rate limit exceeded for installation");
      }
      return jsonRes([]);
    });
    vi.stubGlobal("fetch", fetchMock);

    const res = await postRequest(true);
    expect(res.status).toBe(200);

    const body = await res.json();
    expect(body.reposFailed).toBe(1);
    expect(body.rateLimited).toBe(true);
    // #1641: same skip for the deleted-PR reap when rate-limited.
    expect(mocks.reconcileDeletedPrFixItems).not.toHaveBeenCalled();
    expect(body.deletedReaped).toBe(0);
    expect(body.deletedReapErrored).toBe(0);

    vi.unstubAllGlobals();
  });

  it("reports reposFailed=0 and rateLimited=false on successful sync", async () => {
    process.env.GITHUB_TOKEN = "gh_fake_token";
    mocks.getTrackedRepos.mockResolvedValue(["misospace/KubeTix"]);
    mocks.isAllowedBotAuthor.mockReturnValue(true);

    const jsonRes = (data: unknown) => ({ ok: true, headers: new Headers(), json: async () => data, text: async () => "" });
    const fetchMock = vi.fn(async (url: string) => {
      return jsonRes([]);
    });
    vi.stubGlobal("fetch", fetchMock);

    const res = await postRequest(true);
    expect(res.status).toBe(200);

    const body = await res.json();
    expect(body.reposFailed).toBe(0);
    expect(body.rateLimited).toBe(false);
    expect(body.reposScanned).toBe(1);

    vi.unstubAllGlobals();
  });
});
