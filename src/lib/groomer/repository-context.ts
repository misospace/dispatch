import type {
  GitHubCodeSearchResult,
  GitHubRepoMetadata,
} from "@/lib/github";
import type { PinnedRead } from "./close-grounding";
import { fetchRepositoryMetadata as defaultFetchRepo } from "@/lib/github";
import { searchRepositoryCode as defaultSearchCode } from "@/lib/github";
import { fetchRepositoryFileText as defaultFetchFile } from "@/lib/github";
import { errorMessage, sanitizeModelText } from "./sanitize";

export interface RepositoryContextInput {
  repoFullName: string;
  issueTitle: string;
  issueBody: string | null;
  /** The snapshot-pinned revision to read files at; when set it overrides
   *  the moving default branch for file reads. */
  ref?: string;
}

export interface RepositoryContextConfig {
  enabled: boolean;
  maxSearches: number;
  maxFiles: number;
  maxFileBytes: number;
  maxTotalBytes: number;
}

export interface RepositoryContextResult {
  text: string;
  sources: string[];
  warnings: string[];
  bytes: number;
  queries: string[];
  /**
   * The content of each file in `text`, with the ref it was read at (null
   * for the default branch), for close-excerpt checks (dispatch#1099).
   */
  files?: PinnedRead[];
  /**
   * The queries in `queries` whose code search completed successfully with
   * zero results — repo-wide negative evidence a freshness baseline can
   * recheck (dispatch#1115). Searches that failed are excluded (their
   * emptiness is undetermined), as are queries that were never run.
   */
  emptyQueries: string[];
}

/** Default extensions considered text-like for repository context. */
const TEXT_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".md",
  ".json",
  ".yml",
  ".yaml",
  ".prisma",
  ".css",
]);

/** Common English stop words to filter from search terms. */
const STOP_WORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "but", "by",
  "for", "from", "had", "has", "have", "her", "his", "how",
  "i", "if", "in", "into", "is", "it", "its", "let",
  "may", "must", "need", "no", "not", "of", "on", "or",
  "our", "out", "re", "she", "so", "some", "than", "that",
  "the", "their", "them", "then", "there", "these", "they",
  "this", "to", "up", "us", "ve", "was", "we", "were",
  "what", "when", "which", "who", "will", "with", "you",
  "your",
]);

function isTextLike(path: string): boolean {
  const dotIdx = path.lastIndexOf(".");
  if (dotIdx === -1) return false;
  const ext = path.slice(dotIdx).toLowerCase();
  return TEXT_EXTENSIONS.has(ext);
}

/** Line count with the same trailing-newline semantics as the read_file tool. */
function lineCount(text: string): number {
  return (text.endsWith("\n") ? text.slice(0, -1) : text).split("\n").length;
}

/**
 * Derive unique search terms from issue title and body.
 * Returns lowercase words >= 4 chars, filtered of stop words.
 */
function deriveSearchQueries(title: string, body: string | null, maxSearches: number): string[] {
  const combined = `${title} ${body ?? ""}`;
  const words = combined.toLowerCase().match(/[a-z]{4,}/g) ?? [];
  const unique = [...new Set(words)].filter((w) => !STOP_WORDS.has(w));
  return unique.slice(0, maxSearches);
}

export interface RepositoryContextDeps {
  fetchRepo: (repoFullName: string) => Promise<GitHubRepoMetadata>;
  searchCode: (repoFullName: string, query: string, limit: number) => Promise<GitHubCodeSearchResult[]>;
  fetchFile: (repoFullName: string, path: string, ref?: string) => Promise<string>;
}

const defaultDeps: RepositoryContextDeps = {
  fetchRepo: defaultFetchRepo,
  searchCode: defaultSearchCode,
  fetchFile: defaultFetchFile,
};

/**
 * Build bounded repository context for grooming an issue.
 *
 * Fetches repo metadata and searches relevant code files based on the
 * issue title/body, enforcing byte and file count limits.
 */
export async function buildRepositoryContext(
  input: RepositoryContextInput,
  config: RepositoryContextConfig,
  deps: RepositoryContextDeps = defaultDeps,
): Promise<RepositoryContextResult> {
  const empty: RepositoryContextResult = {
    text: "",
    sources: [],
    warnings: [],
    bytes: 0,
    queries: [],
    emptyQueries: [],
  };

  if (!config.enabled) {
    return empty;
  }

  const lines: string[] = [];
  const sources: string[] = [];
  const warnings: string[] = [];
  let totalBytes = 0;

  // Fetch repo metadata (soft-fail)
  let metadata: GitHubRepoMetadata | null = null;
  try {
    metadata = await deps.fetchRepo(input.repoFullName);
  } catch (err) {
    warnings.push(`Failed to fetch repo metadata: ${errorMessage(err)}`);
  }

  if (metadata) {
    lines.push("Repository context:");
    lines.push(`- repo: ${metadata.fullName}`);
    lines.push(`- default branch: ${metadata.defaultBranch}`);
    if (input.ref) {
      lines.push(`- pinned revision: ${input.ref}`);
    }
    if (metadata.description) {
      lines.push(`- description: ${metadata.description}`);
    }
  }

  // Derive search queries
  const queries = deriveSearchQueries(input.issueTitle, input.issueBody, config.maxSearches);
  if (queries.length === 0 && metadata) {
    return {
      text: lines.join("\n"),
      sources,
      warnings,
      bytes: Buffer.byteLength(lines.join("\n"), "utf8"),
      queries,
      emptyQueries: [],
    };
  }

  const fetchedPaths = new Set<string>();
  const fileLines: string[] = [];
  const files: PinnedRead[] = [];
  const emptyQueries: string[] = [];

  for (const query of queries) {
    if (fetchedPaths.size >= config.maxFiles) break;

    let results: GitHubCodeSearchResult[] = [];
    try {
      results = await deps.searchCode(input.repoFullName, query, config.maxFiles);
    } catch (err) {
      warnings.push(`Code search failed for "${query}": ${errorMessage(err)}`);
      continue;
    }

    if (results.length === 0) {
      emptyQueries.push(query);
    }

    for (const result of results) {
      if (fetchedPaths.size >= config.maxFiles) break;
      if (fetchedPaths.has(result.path)) continue;
      if (!isTextLike(result.path)) continue;

      fetchedPaths.add(result.path);

      let content: string = "";
      try {
        content = await deps.fetchFile(input.repoFullName, result.path, input.ref ?? metadata?.defaultBranch);
      } catch (err) {
        warnings.push(`Failed to fetch ${sanitizeModelText(result.path)}: ${errorMessage(err)}`);
        continue;
      }

      if (!content) continue;

      // Enforce per-file byte limit
      let shown = content;
      let wasTruncated = false;
      const contentBytes = Buffer.byteLength(content, "utf8");
      if (contentBytes > config.maxFileBytes) {
        // Truncate to roughly the byte limit
        let truncated = content;
        while (Buffer.byteLength(truncated, "utf8") > config.maxFileBytes && truncated.length > 0) {
          truncated = truncated.slice(0, -100);
        }
        shown = truncated;
        content = truncated + "\n...[truncated]";
        wasTruncated = true;
      }

      // Enforce total byte limit
      const fileText = `File: ${result.path}\n${content}\n`;
      const fileBytes = Buffer.byteLength(fileText, "utf8");
      if (totalBytes + fileBytes > config.maxTotalBytes && totalBytes > 0) {
        continue;
      }

      fileLines.push(fileText);
      // A whole-file fetch starts at line 1; a byte-truncated one may cut a
      // line, so it carries no coordinates (no adjacent merge may bridge it).
      files.push({
        path: result.path,
        ref: input.ref ?? null,
        content: shown,
        ...(wasTruncated ? {} : { startLine: 1, endLine: lineCount(shown) }),
      });
      sources.push(result.path);
      totalBytes += fileBytes;
    }
  }

  const allLines = [...lines, ...fileLines];
  const text = allLines.join("\n");
  return {
    text,
    sources,
    warnings,
    bytes: Buffer.byteLength(text, "utf8"),
    queries,
    files,
    emptyQueries,
  };
}
