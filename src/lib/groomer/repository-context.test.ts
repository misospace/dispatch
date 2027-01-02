import type { GitHubCodeSearchResult, GitHubRepoMetadata } from "@/lib/github";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildRepositoryContext,
  type RepositoryContextConfig,
  type RepositoryContextDeps,
  type RepositoryContextInput,
} from "./repository-context";

const defaultConfig: RepositoryContextConfig = {
  enabled: true,
  maxSearches: 5,
  maxFiles: 10,
  maxFileBytes: 4096,
  maxTotalBytes: 32768,
};

const defaultInput: RepositoryContextInput = {
  repoFullName: "org/repo",
  issueTitle: "Fix authentication timeout handling",
  issueBody: "Users get a 504 when the auth service is slow to respond.",
};

function makeDeps(): RepositoryContextDeps & {
  fetchRepo: ReturnType<typeof vi.fn<(repoFullName: string) => Promise<GitHubRepoMetadata>>>;
  searchCode: ReturnType<typeof vi.fn<(repoFullName: string, query: string, limit: number) => Promise<GitHubCodeSearchResult[]>>>;
  fetchFile: ReturnType<typeof vi.fn<(repoFullName: string, path: string, ref?: string) => Promise<string>>>;
} {
  return {
    fetchRepo: vi.fn<(repoFullName: string) => Promise<GitHubRepoMetadata>>(),
    searchCode: vi.fn<(repoFullName: string, query: string, limit: number) => Promise<GitHubCodeSearchResult[]>>(),
    fetchFile: vi.fn<(repoFullName: string, path: string, ref?: string) => Promise<string>>(),
  };
}

describe("buildRepositoryContext", () => {
  let deps: ReturnType<typeof makeDeps>;

  beforeEach(() => {
    deps = makeDeps();
  });

  describe("disabled config", () => {
    it("returns empty result and makes no GitHub calls", async () => {
      const result = await buildRepositoryContext(
        defaultInput,
        { ...defaultConfig, enabled: false },
        deps,
      );

      expect(result.text).toBe("");
      expect(result.sources).toEqual([]);
      expect(result.warnings).toEqual([]);
      expect(result.bytes).toBe(0);
      expect(result.queries).toEqual([]);
      expect(deps.fetchRepo).not.toHaveBeenCalled();
      expect(deps.searchCode).not.toHaveBeenCalled();
      expect(deps.fetchFile).not.toHaveBeenCalled();
    });
  });

  describe("enabled config", () => {
    it("fetches repo metadata and includes it in text", async () => {
      deps.fetchRepo.mockResolvedValue({
        fullName: "org/repo",
        defaultBranch: "main",
        description: "A test repository",
      });
      deps.searchCode.mockResolvedValue([]);

      const result = await buildRepositoryContext(defaultInput, defaultConfig, deps);

      expect(result.text).toContain("Repository context:");
      expect(result.text).toContain("- repo: org/repo");
      expect(result.text).toContain("- default branch: main");
      expect(result.text).toContain("- description: A test repository");
      expect(deps.fetchRepo).toHaveBeenCalledWith("org/repo");
    });

    it("includes repo metadata without description when null", async () => {
      deps.fetchRepo.mockResolvedValue({
        fullName: "org/repo",
        defaultBranch: "main",
        description: null,
      });
      deps.searchCode.mockResolvedValue([]);

      const result = await buildRepositoryContext(defaultInput, defaultConfig, deps);

      expect(result.text).toContain("- repo: org/repo");
      expect(result.text).not.toContain("description:");
    });

    it("derives search queries from title and body", async () => {
      deps.fetchRepo.mockResolvedValue({
        fullName: "org/repo",
        defaultBranch: "main",
        description: null,
      });
      deps.searchCode.mockResolvedValue([]);

      const result = await buildRepositoryContext(defaultInput, defaultConfig, deps);

      expect(result.queries).toContain("authentication");
      expect(result.queries).toContain("timeout");
      expect(result.queries).toContain("handling");
      // Stop words should be filtered
      expect(result.queries).not.toContain("the");
      expect(result.queries).not.toContain("when");
    });

    it("respects maxSearches limit on queries", async () => {
      deps.fetchRepo.mockResolvedValue({
        fullName: "org/repo",
        defaultBranch: "main",
        description: null,
      });
      deps.searchCode.mockResolvedValue([]);

      const result = await buildRepositoryContext(
        defaultInput,
        { ...defaultConfig, maxSearches: 2 },
        deps,
      );

      expect(result.queries.length).toBeLessThanOrEqual(2);
    });

    it("searches code for each query and fetches files", async () => {
      deps.fetchRepo.mockResolvedValue({
        fullName: "org/repo",
        defaultBranch: "main",
        description: null,
      });
      deps.searchCode.mockResolvedValue([
        { path: "src/auth.ts", url: "https://github.com/org/repo/blob/main/src/auth.ts" },
      ]);
      deps.fetchFile.mockResolvedValue("export const auth = true;");

      const result = await buildRepositoryContext(defaultInput, defaultConfig, deps);

      expect(result.text).toContain("File: src/auth.ts");
      expect(result.text).toContain("export const auth = true;");
      expect(result.sources).toContain("src/auth.ts");
    });

    it("respects maxFiles limit", async () => {
      deps.fetchRepo.mockResolvedValue({
        fullName: "org/repo",
        defaultBranch: "main",
        description: null,
      });
      deps.searchCode.mockResolvedValue([
        { path: "a.ts", url: "1" },
        { path: "b.ts", url: "2" },
        { path: "c.ts", url: "3" },
      ]);
      deps.fetchFile.mockResolvedValue("content");

      const result = await buildRepositoryContext(
        defaultInput,
        { ...defaultConfig, maxFiles: 2 },
        deps,
      );

      expect(result.sources.length).toBeLessThanOrEqual(2);
    });

    it("respects maxFileBytes per file", async () => {
      const largeContent = "x".repeat(5000);
      deps.fetchRepo.mockResolvedValue({
        fullName: "org/repo",
        defaultBranch: "main",
        description: null,
      });
      deps.searchCode.mockResolvedValue([
        { path: "big.ts", url: "1" },
      ]);
      deps.fetchFile.mockResolvedValue(largeContent);

      const result = await buildRepositoryContext(
        defaultInput,
        { ...defaultConfig, maxFileBytes: 1024 },
        deps,
      );

      expect(result.text).toContain("[truncated]");
      expect(result.sources).toContain("big.ts");
      // The recorded content is what was shown, without the truncation marker (dispatch#1099).
      expect(result.files).toEqual([{ path: "big.ts", ref: null, content: "x".repeat(1000) }]);
    });

    it("respects maxTotalBytes across all files", async () => {
      deps.fetchRepo.mockResolvedValue({
        fullName: "org/repo",
        defaultBranch: "main",
        description: null,
      });
      deps.searchCode.mockResolvedValue([
        { path: "a.ts", url: "1" },
        { path: "b.ts", url: "2" },
        { path: "c.ts", url: "3" },
      ]);
      deps.fetchFile.mockResolvedValue("x".repeat(500));

      const result = await buildRepositoryContext(
        defaultInput,
        { ...defaultConfig, maxTotalBytes: 1200 },
        deps,
      );

      // With ~514 bytes per file entry (including "File: path\n...\n"),
      // maxTotalBytes=1200 should allow at most 2 files
      expect(result.sources.length).toBeLessThanOrEqual(2);
    });

    it("skips non-text-like extensions", async () => {
      deps.fetchRepo.mockResolvedValue({
        fullName: "org/repo",
        defaultBranch: "main",
        description: null,
      });
      deps.searchCode.mockResolvedValue([
        { path: "image.png", url: "1" },
        { path: "data.bin", url: "2" },
        { path: "valid.ts", url: "3" },
      ]);
      deps.fetchFile.mockResolvedValue("text content");

      const result = await buildRepositoryContext(defaultInput, defaultConfig, deps);

      expect(result.sources).not.toContain("image.png");
      expect(result.sources).not.toContain("data.bin");
      expect(result.sources).toContain("valid.ts");
      // fetchFile should only be called for text-like paths
      expect(deps.fetchFile).toHaveBeenCalledWith("org/repo", "valid.ts", "main");
      expect(deps.fetchFile).not.toHaveBeenCalledWith("org/repo", "image.png", expect.anything());
    });

    it("skips files without extension", async () => {
      deps.fetchRepo.mockResolvedValue({
        fullName: "org/repo",
        defaultBranch: "main",
        description: null,
      });
      deps.searchCode.mockResolvedValue([
        { path: "Dockerfile", url: "1" },
        { path: "src/app.ts", url: "2" },
      ]);
      deps.fetchFile.mockResolvedValue("content");

      const result = await buildRepositoryContext(defaultInput, defaultConfig, deps);

      expect(result.sources).not.toContain("Dockerfile");
      expect(result.sources).toContain("src/app.ts");
    });

    it("tracks bytes correctly", async () => {
      deps.fetchRepo.mockResolvedValue({
        fullName: "org/repo",
        defaultBranch: "main",
        description: null,
      });
      deps.searchCode.mockResolvedValue([
        { path: "a.ts", url: "1" },
      ]);
      deps.fetchFile.mockResolvedValue("hello world");

      const result = await buildRepositoryContext(defaultInput, defaultConfig, deps);

      expect(result.bytes).toBeGreaterThan(0);
    });
  });

  describe("pinned ref (evidence snapshot)", () => {
    it("reads files at the pinned ref and renders it in the metadata block", async () => {
      deps.fetchRepo.mockResolvedValue({
        fullName: "org/repo",
        defaultBranch: "main",
        description: null,
      });
      deps.searchCode.mockResolvedValue([
        { path: "src/auth.ts", url: "https://github.com/org/repo/blob/main/src/auth.ts" },
      ]);
      deps.fetchFile.mockResolvedValue("export const auth = true;");

      const result = await buildRepositoryContext(
        { ...defaultInput, ref: "abc123" },
        defaultConfig,
        deps,
      );

      // File reads are pinned to the snapshot SHA, not the moving default branch.
      expect(deps.fetchFile).toHaveBeenCalledWith("org/repo", "src/auth.ts", "abc123");
      expect(result.text).toContain("- default branch: main");
      expect(result.text).toContain("- pinned revision: abc123");
      expect(result.files).toEqual([{ path: "src/auth.ts", ref: "abc123", content: "export const auth = true;", startLine: 1, endLine: 1 }]);
    });

    it("reads files at the default branch and renders no pinned line when no ref is provided", async () => {
      deps.fetchRepo.mockResolvedValue({
        fullName: "org/repo",
        defaultBranch: "main",
        description: null,
      });
      deps.searchCode.mockResolvedValue([
        { path: "src/auth.ts", url: "https://github.com/org/repo/blob/main/src/auth.ts" },
      ]);
      deps.fetchFile.mockResolvedValue("export const auth = true;");

      const result = await buildRepositoryContext(defaultInput, defaultConfig, deps);

      expect(deps.fetchFile).toHaveBeenCalledWith("org/repo", "src/auth.ts", "main");
      expect(result.text).toContain("- default branch: main");
      expect(result.text).not.toContain("pinned revision");
    });
  });

  describe("soft failures", () => {
    it("records warning on fetchRepo failure and continues without metadata", async () => {
      deps.fetchRepo.mockRejectedValue(new Error("repo not found"));
      deps.searchCode.mockResolvedValue([]);

      const result = await buildRepositoryContext(defaultInput, defaultConfig, deps);

      expect(result.warnings).toHaveLength(1);
      expect(result.warnings[0]).toContain("Failed to fetch repo metadata");
      // Should still return a result, not throw
      expect(result.text).toBe("");
    });

    it("records warning on searchCode failure and continues", async () => {
      deps.fetchRepo.mockResolvedValue({
        fullName: "org/repo",
        defaultBranch: "main",
        description: null,
      });
      deps.searchCode.mockRejectedValue(new Error("rate limited"));

      const result = await buildRepositoryContext(defaultInput, defaultConfig, deps);

      expect(result.warnings.some((w) => w.includes("Code search failed"))).toBe(true);
      // Repo metadata should still be in the text
      expect(result.text).toContain("- repo: org/repo");
    });

    it("records warning on fetchFile failure and continues to next file", async () => {
      deps.fetchRepo.mockResolvedValue({
        fullName: "org/repo",
        defaultBranch: "main",
        description: null,
      });
      deps.searchCode.mockResolvedValue([
        { path: "bad.ts", url: "1" },
        { path: "good.ts", url: "2" },
      ]);
      deps.fetchFile
        .mockRejectedValueOnce(new Error("not found"))
        .mockResolvedValueOnce("works");

      const result = await buildRepositoryContext(defaultInput, defaultConfig, deps);

      expect(result.warnings.some((w) => w.includes("Failed to fetch bad.ts"))).toBe(true);
      expect(result.sources).toContain("good.ts");
      expect(result.sources).not.toContain("bad.ts");
    });
  });

  describe("warning sanitization (dispatch#1297)", () => {
    // Everything except \t, \n, printable ASCII, and above-C1 code points.
    const CONTROL_FREE = /^[\x09\x0A\x20-\x7E\xA0-\uFFFF]*$/;

    it("strips NUL and C0 controls from fetchRepo failure text, keeping newlines and tabs", async () => {
      deps.fetchRepo.mockRejectedValue(
        new Error("boom\u0000\u0001\u001BAt \u0002source\r\n\tframe"),
      );
      deps.searchCode.mockResolvedValue([]);

      const result = await buildRepositoryContext(defaultInput, defaultConfig, deps);

      expect(result.warnings).toHaveLength(1);
      expect(result.warnings[0]).toBe("Failed to fetch repo metadata: boomAt source\n\tframe");
      for (const warning of result.warnings) expect(warning).toMatch(CONTROL_FREE);
    });

    it("strips control bytes from searchCode failure text", async () => {
      deps.fetchRepo.mockResolvedValue({
        fullName: "org/repo",
        defaultBranch: "main",
        description: null,
      });
      deps.searchCode.mockRejectedValue(
        new Error("rate limited \u0000 on \u001B[31merrors\r"),
      );

      const result = await buildRepositoryContext(defaultInput, defaultConfig, deps);

      expect(result.warnings.some((w) => w.includes("Code search failed"))).toBe(true);
      for (const warning of result.warnings) {
        expect(warning).toMatch(CONTROL_FREE);
        expect(warning).not.toContain("\u0000");
      }
    });

    it("strips control bytes from fetchFile failure text and GitHub-provided path", async () => {
      deps.fetchRepo.mockResolvedValue({
        fullName: "org/repo",
        defaultBranch: "main",
        description: null,
      });
      deps.searchCode.mockResolvedValue([{ path: "bad\u0000.ts", url: "1" }]);
      deps.fetchFile.mockRejectedValue(new Error("not found\u0007"));

      const result = await buildRepositoryContext(defaultInput, defaultConfig, deps);

      expect(result.warnings).toContain("Failed to fetch bad.ts: not found");
      for (const warning of result.warnings) expect(warning).toMatch(CONTROL_FREE);
    });

    it("sanitizes non-Error thrown values", async () => {
      deps.fetchRepo.mockRejectedValue({ toString: () => "weird\u0000\u0007value" });
      deps.searchCode.mockResolvedValue([]);

      const result = await buildRepositoryContext(defaultInput, defaultConfig, deps);

      expect(result.warnings).toEqual(["Failed to fetch repo metadata: weirdvalue"]);
    });
  });

  describe("duplicate paths", () => {
    it("does not fetch the same path twice across queries", async () => {
      deps.fetchRepo.mockResolvedValue({
        fullName: "org/repo",
        defaultBranch: "main",
        description: null,
      });
      deps.searchCode.mockResolvedValue([
        { path: "shared.ts", url: "1" },
      ]);
      deps.fetchFile.mockResolvedValue("content");

      const result = await buildRepositoryContext(defaultInput, defaultConfig, deps);

      expect(deps.fetchFile).toHaveBeenCalledTimes(1);
      expect(result.sources).toEqual(["shared.ts"]);
    });

    it("does not fetch the same path returned by multiple search results", async () => {
      deps.fetchRepo.mockResolvedValue({
        fullName: "org/repo",
        defaultBranch: "main",
        description: null,
      });
      deps.searchCode.mockResolvedValue([
        { path: "dup.ts", url: "1" },
        { path: "dup.ts", url: "2" },
        { path: "unique.ts", url: "3" },
      ]);
      deps.fetchFile.mockResolvedValue("content");

      const result = await buildRepositoryContext(defaultInput, defaultConfig, deps);

      expect(deps.fetchFile).toHaveBeenCalledTimes(2);
      expect(result.sources).toContain("dup.ts");
      expect(result.sources).toContain("unique.ts");
    });
  });

  describe("edge cases", () => {
    it("handles empty issue title and body", async () => {
      deps.fetchRepo.mockResolvedValue({
        fullName: "org/repo",
        defaultBranch: "main",
        description: null,
      });

      const result = await buildRepositoryContext(
        { ...defaultInput, issueTitle: "", issueBody: null },
        defaultConfig,
        deps,
      );

      expect(result.queries).toEqual([]);
      expect(deps.searchCode).not.toHaveBeenCalled();
      // Should still have repo metadata
      expect(result.text).toContain("- repo: org/repo");
    });

    it("handles empty search results gracefully", async () => {
      deps.fetchRepo.mockResolvedValue({
        fullName: "org/repo",
        defaultBranch: "main",
        description: null,
      });
      deps.searchCode.mockResolvedValue([]);

      const result = await buildRepositoryContext(defaultInput, defaultConfig, deps);

      expect(result.sources).toEqual([]);
      expect(result.text).toContain("- repo: org/repo");
    });

    it("handles empty file content gracefully", async () => {
      deps.fetchRepo.mockResolvedValue({
        fullName: "org/repo",
        defaultBranch: "main",
        description: null,
      });
      deps.searchCode.mockResolvedValue([
        { path: "empty.ts", url: "1" },
      ]);
      deps.fetchFile.mockResolvedValue("");

      const result = await buildRepositoryContext(defaultInput, defaultConfig, deps);

      expect(result.sources).not.toContain("empty.ts");
    });
  });

  describe("emptyQueries (repo-wide negative evidence, dispatch#1115)", () => {
    it("records every derived query when all searches return zero results", async () => {
      deps.fetchRepo.mockResolvedValue({
        fullName: "org/repo",
        defaultBranch: "main",
        description: null,
      });
      deps.searchCode.mockResolvedValue([]);

      const result = await buildRepositoryContext(defaultInput, defaultConfig, deps);

      expect(result.queries).not.toHaveLength(0);
      expect(result.emptyQueries).toEqual(result.queries);
    });

    it("records only the zero-result query, in derived-query order", async () => {
      deps.fetchRepo.mockResolvedValue({
        fullName: "org/repo",
        defaultBranch: "main",
        description: null,
      });
      deps.searchCode.mockImplementation(async (_repo, query) =>
        query === "authentication"
          ? [{ path: "src/auth.ts", url: "1" }]
          : [],
      );
      deps.fetchFile.mockResolvedValue("export const auth = true;");

      const result = await buildRepositoryContext(defaultInput, defaultConfig, deps);

      expect(result.sources).toContain("src/auth.ts");
      // The hit-bearing query is excluded; the rest are recorded in order
      expect(result.emptyQueries).toEqual(["timeout", "handling", "users", "auth"]);
      expect(result.emptyQueries).toEqual(result.queries.filter((q) => q !== "authentication"));
    });

    it("does not record a failing search, still pushes a warning, and records the other zero-result queries", async () => {
      deps.fetchRepo.mockResolvedValue({
        fullName: "org/repo",
        defaultBranch: "main",
        description: null,
      });
      deps.searchCode.mockImplementation(async (_repo, query) => {
        if (query === "timeout") throw new Error("rate limited");
        return [];
      });

      const result = await buildRepositoryContext(defaultInput, defaultConfig, deps);

      expect(result.warnings.some((w) => w.includes('Code search failed for "timeout"'))).toBe(true);
      expect(result.emptyQueries).not.toContain("timeout");
      // The zero-result queries alongside the failing one are recorded
      expect(result.emptyQueries).toEqual(["authentication", "handling", "users", "auth"]);
    });

    it("records no emptyQueries for queries never run once maxFiles is reached", async () => {
      deps.fetchRepo.mockResolvedValue({
        fullName: "org/repo",
        defaultBranch: "main",
        description: null,
      });
      deps.searchCode.mockImplementation(async (_repo, query) =>
        query === "authentication"
          ? [
              { path: "src/auth.ts", url: "1" },
              ...Array.from({ length: 9 }, (_, i) => ({ path: `src/extra-${i}.ts`, url: "2" })),
            ]
          : [],
      );
      deps.fetchFile.mockResolvedValue("export const auth = true;");

      const result = await buildRepositoryContext(defaultInput, defaultConfig, deps);

      expect(result.sources).toContain("src/auth.ts");
      // The loop breaks once the file budget is full, so the later zero-result
      // queries were never searched and their emptiness is unknown.
      expect(result.emptyQueries).toEqual([]);
      expect(result.queries).toEqual(["authentication", "timeout", "handling", "users", "auth"]);
      expect(deps.searchCode).toHaveBeenCalledTimes(1);
    });

    it("returns an empty emptyQueries when the feature is disabled", async () => {
      const result = await buildRepositoryContext(
        defaultInput,
        { ...defaultConfig, enabled: false },
        deps,
      );

      expect(result.emptyQueries).toEqual([]);
    });

    it("returns an empty emptyQueries on the metadata-only early return", async () => {
      deps.fetchRepo.mockResolvedValue({
        fullName: "org/repo",
        defaultBranch: "main",
        description: null,
      });

      const result = await buildRepositoryContext(
        { ...defaultInput, issueTitle: "A it", issueBody: "is the and we" },
        defaultConfig,
        deps,
      );

      expect(result.queries).toEqual([]);
      expect(result.emptyQueries).toEqual([]);
      expect(deps.searchCode).not.toHaveBeenCalled();
    });
  });
});
