/**
 * Fixture repository tools for the live strategy evaluation (dispatch#1791).
 * They satisfy the real `GroomerToolDeps` shape from the case's own fixture
 * data and never reach the network or a credential.
 */
import {
  RelatedWorkNotFoundError,
  type PullRequestClosingIssues,
  type RelatedWorkComment,
  type RelatedWorkCommit,
  type RelatedWorkIssue,
  type RelatedWorkPullRequest,
  type RelatedWorkSearchHit,
} from "@/lib/github-related-work";
import type { GroomerToolDeps } from "../../tools";
import type { GroomingCase } from "../types";

/** Every repository path the fixture knows about, in a stable order. */
function fixturePaths(c: GroomingCase): string[] {
  const paths = new Set<string>();
  for (const path of Object.keys(c.repository.contents ?? {})) paths.add(path);
  for (const path of c.repository.read ?? []) paths.add(path);
  for (const path of c.repository.surfaced ?? []) paths.add(path);
  return [...paths].sort();
}

/** The content of a fixture path, when the fixture carries it. */
function fixtureContent(c: GroomingCase, path: string): string | undefined {
  return c.repository.contents?.[path];
}

/**
 * The case-insensitive tokens of a query. A query with no searchable
 * character matches nothing rather than everything.
 */
function queryTokens(query: string): string[] {
  return query
    .toLowerCase()
    .split(/[^a-z0-9_./-]+/)
    .map((token) => token.trim())
    .filter((token) => token.length > 0);
}

function matches(content: string | undefined, path: string, tokens: string[]): boolean {
  const haystack = `${path}\n${content ?? ""}`.toLowerCase();
  return tokens.some((token) => haystack.includes(token));
}

/** One related-work entry of a fixture, parsed from its evidence key. */
interface FixtureRelatedWork {
  kind: "issue" | "pull_request" | "commit";
  key: string;
  title: string;
  repoFullName: string;
  /** The issue/PR number, or the commit sha for a commit. */
  ref: string;
  state: "open" | "closed" | "merged" | null;
  closes?: string[];
  baseRef?: string;
}

/**
 * The evidence key of a related-work entry: `github:issue|pr:owner/repo#N`
 * for issues and pull requests, `github:commit:owner/repo@sha` for commits.
 */
const RELATED_WORK_KEY = /^github:(issue|pr|pull_request|commit):([\w.-]+\/[\w.-]+)([#@])(.+)$/;

/** The related-work entries a case declares, parsed from their evidence keys. */
function fixtureRelatedWork(c: GroomingCase): FixtureRelatedWork[] {
  const refs: FixtureRelatedWork[] = [];
  for (const work of c.relatedWork ?? []) {
    const match = RELATED_WORK_KEY.exec(work.key);
    if (!match) continue;
    const kind =
      match[1] === "pr" || match[1] === "pull_request"
        ? "pull_request"
        : match[1] === "commit"
          ? "commit"
          : "issue";
    refs.push({
      kind,
      key: work.key,
      title: `Related work for: ${c.issue.title}`,
      repoFullName: match[2],
      ref: match[4],
      state: work.state ?? null,
      ...(work.closes ? { closes: [...work.closes] } : {}),
      ...(work.baseRef ? { baseRef: work.baseRef } : {}),
    });
  }
  return refs;
}

/** The evidence key the related-work tools use for an entry. */
function evidenceKeyOf(kind: FixtureRelatedWork["kind"], repoFullName: string, ref: string): string {
  if (kind === "pull_request") return `github:pr:${repoFullName}#${ref}`;
  if (kind === "commit") return `github:commit:${repoFullName}@${ref}`;
  return `github:issue:${repoFullName}#${ref}`;
}

const EMPTY_COMMENTS: RelatedWorkComment[] = [];

function relatedIssue(entry: FixtureRelatedWork): RelatedWorkIssue {
  return {
    kind: "issue",
    repoFullName: entry.repoFullName,
    number: Number(entry.ref),
    title: entry.title,
    state: entry.state === "closed" ? "closed" : "open",
    merged: false,
    labels: [],
    bodyExcerpt: "Fixture issue body.",
    htmlUrl: `https://github.com/${entry.repoFullName}/issues/${entry.ref}`,
    updatedAt: null,
    comments: EMPTY_COMMENTS,
    source: "github-issue",
    evidenceKey: evidenceKeyOf("issue", entry.repoFullName, entry.ref),
  };
}

function relatedPullRequest(entry: FixtureRelatedWork): RelatedWorkPullRequest {
  const merged = entry.state === "merged";
  return {
    kind: "pull_request",
    repoFullName: entry.repoFullName,
    number: Number(entry.ref),
    title: entry.title,
    state: merged ? "merged" : entry.state === "closed" ? "closed" : "open",
    merged,
    mergeCommitSha: null,
    mergedAt: null,
    baseRef: entry.baseRef ?? "main",
    headRef: `fixture-${entry.ref}`,
    headSha: null,
    bodyExcerpt: "Fixture pull request body.",
    htmlUrl: `https://github.com/${entry.repoFullName}/pull/${entry.ref}`,
    updatedAt: null,
    source: "github-pull-request",
    evidenceKey: evidenceKeyOf("pull_request", entry.repoFullName, entry.ref),
  };
}

function relatedCommit(entry: FixtureRelatedWork): RelatedWorkCommit {
  return {
    kind: "commit",
    repoFullName: entry.repoFullName,
    sha: entry.ref,
    message: `Fixture commit ${entry.ref}`,
    htmlUrl: `https://github.com/${entry.repoFullName}/commit/${entry.ref}`,
    author: null,
    committedAt: null,
    source: "github-commit",
    evidenceKey: evidenceKeyOf("commit", entry.repoFullName, entry.ref),
  };
}

/**
 * Build the tool dependencies for one case. The result satisfies the real
 * `GroomerToolDeps` type, so the real exploration loop drives it unchanged.
 */
export function buildFixtureToolDeps(c: GroomingCase): GroomerToolDeps {
  const paths = fixturePaths(c);
  const related = fixtureRelatedWork(c);

  const searchCode: GroomerToolDeps["searchCode"] = async (_repoFullName, query, limit) => {
    const tokens = queryTokens(query);
    if (tokens.length === 0) return [];
    const hits = paths.filter((path) => matches(fixtureContent(c, path), path, tokens));
    return hits.slice(0, Math.max(0, limit)).map((path) => ({ path }));
  };

  const readFile: GroomerToolDeps["readFile"] = async (_repoFullName, path) => {
    const content = fixtureContent(c, path);
    if (content === undefined) {
      throw new Error(`no fixture content for ${path}`);
    }
    return content;
  };

  const listDir: GroomerToolDeps["listDir"] = async (_repoFullName, path) => {
    const prefix = path === "" || path === "." ? "" : path.replace(/\/+$/, "") + "/";
    const entries = new Map<string, { path: string; type: "file" | "dir"; size: number | null }>();
    for (const known of paths) {
      if (!known.startsWith(prefix)) continue;
      const rest = known.slice(prefix.length);
      if (rest === "") continue;
      const slash = rest.indexOf("/");
      if (slash === -1) {
        const content = fixtureContent(c, known);
        entries.set(known, {
          path: known,
          type: "file",
          size: content === undefined ? null : content.length,
        });
      } else {
        const dir = `${prefix}${rest.slice(0, slash)}`;
        entries.set(dir, { path: dir, type: "dir", size: null });
      }
    }
    return [...entries.values()].sort((a, b) => a.path.localeCompare(b.path));
  };

  const fetchRelatedIssue: GroomerToolDeps["fetchRelatedIssue"] = async (repoFullName, number) => {
    const entry = related.find(
      (candidate) =>
        candidate.kind === "issue" &&
        candidate.repoFullName === repoFullName &&
        candidate.ref === String(number),
    );
    if (!entry) throw new RelatedWorkNotFoundError("issue", `${repoFullName}#${number}`);
    return relatedIssue(entry);
  };

  const fetchRelatedPullRequest: GroomerToolDeps["fetchRelatedPullRequest"] = async (
    repoFullName,
    number,
  ) => {
    const entry = related.find(
      (candidate) =>
        candidate.kind === "pull_request" &&
        candidate.repoFullName === repoFullName &&
        candidate.ref === String(number),
    );
    if (!entry) throw new RelatedWorkNotFoundError("pull_request", `${repoFullName}#${number}`);
    return relatedPullRequest(entry);
  };

  const fetchRelatedCommit: GroomerToolDeps["fetchRelatedCommit"] = async (repoFullName, ref) => {
    const entry = related.find(
      (candidate) =>
        candidate.kind === "commit" && candidate.repoFullName === repoFullName && candidate.ref === ref,
    );
    if (!entry) throw new RelatedWorkNotFoundError("commit", `${repoFullName}@${ref}`);
    return relatedCommit(entry);
  };

  const searchRelatedWork: GroomerToolDeps["searchRelatedWork"] = async (
    repoFullName,
    query,
    options,
  ) => {
    const tokens = queryTokens(query);
    const hits: RelatedWorkSearchHit[] = [];
    for (const entry of related) {
      if (entry.repoFullName !== repoFullName) continue;
      if (options?.type === "issue" && entry.kind !== "issue") continue;
      if (options?.type === "pr" && entry.kind !== "pull_request") continue;
      if (options?.state === "open" && entry.state !== "open") continue;
      if (options?.state === "closed" && entry.state !== "closed" && entry.state !== "merged") continue;
      const title = entry.title;
      if (tokens.length > 0 && !matches(title, title, tokens)) continue;
      hits.push({
        kind: entry.kind === "pull_request" ? "pull_request" : "issue",
        repoFullName: entry.repoFullName,
        number: Number(entry.ref),
        title,
        state: entry.state === "merged" ? "merged" : entry.state === "closed" ? "closed" : "open",
        htmlUrl:
          entry.kind === "pull_request"
            ? `https://github.com/${entry.repoFullName}/pull/${entry.ref}`
            : `https://github.com/${entry.repoFullName}/issues/${entry.ref}`,
        evidenceKey: evidenceKeyOf(entry.kind, entry.repoFullName, entry.ref),
      });
    }
    return hits.slice(0, Math.max(0, options?.maxResults ?? hits.length));
  };

  const fetchPullRequestClosingIssues: GroomerToolDeps["fetchPullRequestClosingIssues"] = async (
    repoFullName,
    prNumber,
  ): Promise<PullRequestClosingIssues> => {
    const entry = related.find(
      (candidate) =>
        candidate.kind === "pull_request" &&
        candidate.repoFullName === repoFullName &&
        candidate.ref === String(prNumber),
    );
    return { issues: entry?.closes ?? [], truncated: false };
  };

  return {
    searchCode,
    readFile,
    listDir,
    fetchRelatedIssue,
    fetchRelatedPullRequest,
    fetchRelatedCommit,
    searchRelatedWork,
    fetchPullRequestClosingIssues,
  };
}
