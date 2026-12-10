// @vitest-environment node
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { __resetGitHubAppState } from "./github-auth";
import {
  extractLogExcerpt,
  fetchCompare,
  fetchFailedJobLogExcerpt,
  fetchPackages,
  fetchRunJobs,
  fetchStableBaselineRelease,
  fetchWorkflows,
  jobIdFromCheckRunUrl,
} from "./github-ci";

// #1784: co-located coverage for the github-ci helpers and fetchers. Token-mode
// bearer auth (github-prs-head-repo pattern): the real getHeadersAsync()/
// fetchWithRetry()/fetchPaginated() run; only global fetch is stubbed.
process.env.GITHUB_TOKEN = "test-token-for-github-ci-tests";

const fetchMock = vi.fn();

const T1 = "2026-01-01T00:00:00Z";

function jsonResponse(status: number, value: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    json: async () => value,
    text: async () => JSON.stringify(value),
  } as unknown as Response;
}

function textResponse(status: number, text: string) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    text: async () => text,
  } as unknown as Response;
}

function redirectResponse(status: number, location: string) {
  const headers = new Map<string, string>([["location", location]]);
  return {
    ok: false,
    status,
    headers: { get: (name: string) => headers.get(name.toLowerCase()) ?? null },
    text: async () => "",
  } as unknown as Response;
}

beforeAll(() => {
  vi.stubGlobal("fetch", fetchMock);
});

beforeEach(() => {
  __resetGitHubAppState();
  delete process.env.GITHUB_APP_ID;
  delete process.env.GITHUB_APP_INSTALLATION_ID;
  delete process.env.GITHUB_APP_PRIVATE_KEY;
  process.env.GITHUB_TOKEN = "test-token-for-github-ci-tests";
  fetchMock.mockReset();
});

afterEach(() => {
  delete process.env.GITHUB_TOKEN;
});

afterAll(() => {
  vi.unstubAllGlobals();
});

describe("jobIdFromCheckRunUrl (#1784)", () => {
  it("extracts the job id from a check-run URL", () => {
    expect(jobIdFromCheckRunUrl("https://github.com/o/r/actions/runs/5/job/42")).toBe("42");
  });

  it("returns null when the URL carries no job id", () => {
    expect(jobIdFromCheckRunUrl("https://github.com/o/r/actions/run/99")).toBeNull();
  });

  it("returns null for undefined or null input", () => {
    expect(jobIdFromCheckRunUrl(undefined)).toBeNull();
    expect(jobIdFromCheckRunUrl(null)).toBeNull();
  });
});

describe("extractLogExcerpt (#1784)", () => {
  it("returns an empty string for empty or whitespace-only input", () => {
    expect(extractLogExcerpt("")).toBe("");
    expect(extractLogExcerpt("   \n  \n")).toBe("");
  });

  it("anchors on a test failure line and strips leading timestamps", () => {
    const log = [
      "2026-07-08T21:00:00.0Z building image",
      "2026-07-08T21:00:01.0Z FAILED tests/e2e/test_api.py::test_login - assert 429 == 401",
      "2026-07-08T21:00:02.0Z ##[endgroup]",
    ].join("\n");

    const out = extractLogExcerpt(log);

    expect(out).toContain("FAILED tests/e2e/test_api.py::test_login");
    expect(out).not.toContain("2026-07-08T21:00:01");
  });

  it("cuts the anchored window short at a ##[group] line", () => {
    const log = [
      "starting step",
      "--- FAIL: TestThing (0.01s)",
      "    thing_test.go:42: expected 7, got 9",
      "##[group]Run diagnostics",
      "diagnostic output that must not survive",
    ].join("\n");

    const out = extractLogExcerpt(log);

    expect(out).toContain("--- FAIL: TestThing");
    expect(out).toContain("expected 7, got 9");
    expect(out).not.toContain("Run diagnostics");
    expect(out).not.toContain("diagnostic output");
  });

  it("anchors on an error-regex line when no test failure marker exists", () => {
    const log = [
      "installing dependencies",
      "##[error]Permission denied (publickey)",
      "Cleaning up",
    ].join("\n");

    const out = extractLogExcerpt(log);

    expect(out).toContain("##[error]Permission denied");
  });

  it("keeps a noise-trimmed tail when no error anchor exists", () => {
    const log = [
      "step one output",
      "step two output",
      "Post Run actions/checkout@v4",
      "Cleaning up orphan processes",
      "",
    ].join("\n");

    expect(extractLogExcerpt(log)).toBe("step one output\nstep two output");
  });

  it("truncates a test-anchored excerpt keeping head and tail around an ellipsis", () => {
    const log = [
      "--- FAIL: TestBig (0.01s)",
      ...Array.from({ length: 300 }, (_, i) => `context line ${i} ${"x".repeat(20)}`),
      "FAIL\texample/pkg\t0.05s",
    ].join("\n");

    const out = extractLogExcerpt(log, 200);

    expect(out).toContain("--- FAIL: TestBig");
    expect(out).toContain("…");
    expect(out.length).toBeLessThanOrEqual(203);
  });

  it("truncates an unanchored excerpt to the tail with a leading ellipsis", () => {
    const log = Array.from({ length: 300 }, (_, i) => `benign line ${i}`).join("\n");

    const out = extractLogExcerpt(log, 200);

    expect(out.startsWith("…\n")).toBe(true);
    expect(out.length).toBeLessThanOrEqual(202);
    expect(out).toContain("benign line 299");
  });

  it("passes redaction through so echoed credentials become [redacted]", () => {
    const log = [
      "exporting environment",
      "GH_TOKEN=ghp_a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8",
      "##[error]push rejected",
    ].join("\n");

    const out = extractLogExcerpt(log);

    expect(out).toContain("##[error]push rejected");
    expect(out).toContain("[redacted]");
    expect(out).not.toContain("ghp_a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8");
  });
});

describe("fetchWorkflows (#1784)", () => {
  it("returns the workflows array on a 2xx response", async () => {
    const workflows = [
      { id: 1, name: "CI", path: ".github/workflows/ci.yaml", state: "active", created_at: T1, updated_at: T1 },
    ];
    fetchMock.mockResolvedValue(jsonResponse(200, { workflows }));

    await expect(fetchWorkflows("org/repo")).resolves.toEqual(workflows);
  });

  it("throws with the status and body text on a non-2xx response", async () => {
    fetchMock.mockResolvedValue(jsonResponse(403, { message: "forbidden" }));

    await expect(fetchWorkflows("org/repo")).rejects.toThrow("Failed to fetch workflows for org/repo: 403");
  });
});

describe("fetchRunJobs (#1784)", () => {
  it("throws with the run id and status on a non-2xx response", async () => {
    fetchMock.mockResolvedValue(jsonResponse(404, { message: "Not Found" }));

    await expect(fetchRunJobs("org/repo", 9)).rejects.toThrow("Failed to fetch jobs for run 9: 404");
  });
});

describe("fetchStableBaselineRelease (#1784)", () => {
  it("returns null on a 404 response", async () => {
    fetchMock.mockResolvedValue(jsonResponse(404, { message: "Not Found" }));

    await expect(fetchStableBaselineRelease("org/repo")).resolves.toBeNull();
  });

  it("throws when the latest release is a draft", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(200, {
        id: 1,
        tag_name: "v1.2.3",
        name: null,
        draft: true,
        prerelease: false,
        target_commitish: "main",
        html_url: "https://github.com/org/repo/releases/tag/v1.2.3",
        published_at: T1,
      }),
    );

    await expect(fetchStableBaselineRelease("org/repo")).rejects.toThrow("not a stable published release");
  });

  it("throws when the payload lacks published_at", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(200, { id: 1, tag_name: "v1.2.3", draft: false, prerelease: false }),
    );

    await expect(fetchStableBaselineRelease("org/repo")).rejects.toThrow("not a stable published release");
  });

  it("returns the payload for a published stable release", async () => {
    const release = {
      id: 1,
      tag_name: "v1.2.3",
      name: null,
      draft: false,
      prerelease: false,
      target_commitish: "main",
      html_url: "https://github.com/org/repo/releases/tag/v1.2.3",
      published_at: T1,
    };
    fetchMock.mockResolvedValue(jsonResponse(200, release));

    await expect(fetchStableBaselineRelease("org/repo")).resolves.toEqual(release);
  });
});

describe("fetchCompare (#1784)", () => {
  it("returns null on a 404 response", async () => {
    fetchMock.mockResolvedValue(jsonResponse(404, { message: "Not Found" }));

    await expect(fetchCompare("org/repo", "main", "feature")).resolves.toBeNull();
  });

  it("returns null on a 204 No Content response", async () => {
    fetchMock.mockResolvedValue(jsonResponse(204, {}));

    await expect(fetchCompare("org/repo", "main", "feature")).resolves.toBeNull();
  });

  it("maps a valid comparison payload", async () => {
    fetchMock.mockResolvedValue(
      jsonResponse(200, { status: "ahead", ahead_by: 3, behind_by: 1, merge_base_commit: { sha: "abc123" } }),
    );

    await expect(fetchCompare("org/repo", "main", "feature")).resolves.toEqual({
      status: "ahead",
      aheadBy: 3,
      behindBy: 1,
      mergeBaseCommitSha: "abc123",
    });
  });

  it("returns null for an unrecognized status", async () => {
    fetchMock.mockResolvedValue(jsonResponse(200, { status: "weird", ahead_by: 1, behind_by: 0 }));

    await expect(fetchCompare("org/repo", "main", "feature")).resolves.toBeNull();
  });
});

describe("fetchPackages (#1784, #1810)", () => {
  it("returns the package list on a 2xx response", async () => {
    const packages = [
      {
        name: "app",
        package_type: "container",
        visibility: "private",
        html_url: "https://github.com/org/repo/packages/container/app",
        updated_at: T1,
      },
    ];
    fetchMock.mockResolvedValue(jsonResponse(200, packages));

    await expect(fetchPackages("org/repo")).resolves.toEqual(packages);
  });

  it("maps a 404 (packages disabled or inaccessible) to an empty list", async () => {
    fetchMock.mockResolvedValue(jsonResponse(404, { message: "Not Found" }));

    await expect(fetchPackages("org/repo")).resolves.toEqual([]);
  });

  it("rethrows non-404 failures", async () => {
    fetchMock.mockResolvedValue(jsonResponse(403, { message: "forbidden" }));

    await expect(fetchPackages("org/repo")).rejects.toThrow("GitHub API error: 403");
  });

  it("rethrows a non-404 failure whose message contains 404 (repo name bait)", async () => {
    // A 200 non-array body triggers fetchPaginated's "expected array response" throw,
    // whose message embeds the URL — and the repo name carries "404".
    fetchMock.mockResolvedValue(jsonResponse(200, { message: "not an array" }));

    await expect(fetchPackages("org/repo-404")).rejects.toThrow("expected array response");
  });
});

describe("fetchFailedJobLogExcerpt (#1784)", () => {
  it("returns the excerpt of a direct 200 log body", async () => {
    fetchMock.mockResolvedValue(textResponse(200, "all good\n##[error]boom\n"));

    const out = await fetchFailedJobLogExcerpt("org/repo", "42");

    expect(out).toContain("boom");
  });

  it("follows a 302 location without auth headers on the second call", async () => {
    fetchMock
      .mockResolvedValueOnce(redirectResponse(302, "https://blob.example/job-42.log"))
      .mockResolvedValueOnce(textResponse(200, "##[error]blob boom\n"));

    const out = await fetchFailedJobLogExcerpt("org/repo", "42");

    expect(out).toContain("blob boom");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [secondUrl, secondInit] = fetchMock.mock.calls[1]! as [string, RequestInit];
    expect(secondUrl).toBe("https://blob.example/job-42.log");
    expect(secondInit.headers).toBeUndefined();
  });

  it("returns an empty string when the fetch rejects", async () => {
    fetchMock.mockRejectedValue(new Error("network down"));

    await expect(fetchFailedJobLogExcerpt("org/repo", "42")).resolves.toBe("");
  });
});