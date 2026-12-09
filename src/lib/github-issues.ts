import { GitHubIssue } from "@/types";
import { GITHUB_API, getHeadersAsync, getNextLink, fetchPaginated, fetchWithRetry } from "./github-auth";
import { dependencyKey } from "./issue-dependencies";

interface BlockedByItem {
  number?: number;
  repository_url?: string;
  html_url?: string;
  pull_request?: { url?: string };
}

function repoFromBlockedByItem(item: BlockedByItem): string | null {
  // Prefer html_url — always slug form: https://github.com/{owner}/{repo}/issues/{n}.
  const html = /github\.com\/([^/]+\/[^/]+)\/issues\/\d+/i.exec(item.html_url ?? "");
  if (html) return html[1];
  // Fallback: slug-form repository_url. Many payloads use the id form
  // (https://api.github.com/repositories/{id}) which has no slug here (#1086).
  const repo = /\/repos\/([^/]+\/[^/]+)/.exec(item.repository_url ?? "");
  return repo ? repo[1] : null;
}

export async function fetchIssues(
  repoFullName: string,
  options?: {
    includeClosed?: boolean;
    state?: "open" | "closed" | "all";
    since?: Date;
    includeNativeBlockers?: boolean;
  },
): Promise<GitHubIssue[]> {
  const [owner, repo] = repoFullName.split("/");
  // `state` wins when given (lets callers fetch only the closed tail);
  // otherwise the legacy includeClosed flag maps to all/open.
  const state = options?.state ?? (options?.includeClosed ? "all" : "open");
  let url = `${GITHUB_API}/repos/${owner}/${repo}/issues?state=${state}&per_page=100`;
  if (options?.since) {
    url += `&since=${options.since.toISOString()}`;
  }

  const all = await fetchPaginated<GitHubIssue>(url);
  const issues = all.filter((issue: GitHubIssue) => !issue.pull_request);
  return options?.includeNativeBlockers ? enrichNativeBlockers(repoFullName, issues) : issues;
}

async function enrichNativeBlockers(repoFullName: string, issues: GitHubIssue[]): Promise<GitHubIssue[]> {
  const out: GitHubIssue[] = [];
  for (const issue of issues) {
    // Absent/null issue_dependencies_summary means the count is unknown, not
    // zero: leave nativeBlockedBy unset (no fetch) so sync preserves
    // last-known keys (#1086).
    const summary = issue.issue_dependencies_summary;
    if (summary === null || summary === undefined) {
      out.push(issue);
      continue;
    }
    const blocked = summary.blocked_by ?? 0;
    if (blocked <= 0) {
      out.push({ ...issue, nativeBlockedBy: [] });
      continue;
    }
    const fetched = await fetchIssueNativeBlockers(repoFullName, issue.number);
    // null (fetch failed) → leave nativeBlockedBy unset so sync preserves last-known keys (#1086).
    out.push(fetched === null ? issue : { ...issue, nativeBlockedBy: fetched });
  }
  return out;
}

export async function fetchIssue(
  repoFullName: string,
  issueNumber: number,
  options?: { includeNativeBlockedBy?: boolean },
): Promise<GitHubIssue> {
  const [owner, repo] = repoFullName.split("/");
  const url = `${GITHUB_API}/repos/${owner}/${repo}/issues/${issueNumber}`;
  const response = await fetchWithRetry(url, { headers: await getHeadersAsync() });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`GitHub API error for ${repoFullName}#${issueNumber}: ${response.status} ${text}`);
  }

  const data: GitHubIssue = await response.json();

  if (data.pull_request) {
    throw new Error(`#${issueNumber} is a pull request, not an issue`);
  }

  if (options?.includeNativeBlockedBy) {
    const fetched = await fetchIssueNativeBlockers(repoFullName, issueNumber);
    return fetched === null ? data : { ...data, nativeBlockedBy: fetched };
  }
  return data;
}

// Bounded read for the reopen confirmation below: events AFTER the merge are
// what matters, and an issue that busy is parked for the operator, not
// paged through without end.
const REOPEN_TIMELINE_MAX_PAGES = 5;

// The timeline route documents `exclude`: a comma-separated list of timeline
// event names to drop. Live-verified against api.github.com (#1734): the
// vocabulary is the payload event names — `commented`, `labeled`, … — and a
// name outside it (e.g. `comment`) answers 400, which would fail every close,
// so extend this only with names re-checked against the live API. `reopened`
// entries survive the trim unchanged on every timeline sampled.
const REOPEN_TIMELINE_EXCLUDE =
  "commented,cross-referenced,subscribed,mentioned,unsubscribed,labeled,unlabeled";

/**
 * The bounded read could not answer the reopen question, and retrying cannot
 * (#1727). Terminal for the reconciler: the close parks for operator action
 * (an operator close on GitHub settles the candidate; the next pass sees it
 * closed upstream). Distinct from a plain transport failure, which the next
 * pass may well resolve.
 */
export class ReopenTimelineTerminalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReopenTimelineTerminalError";
  }
}

/** The timeline outgrew the bounded page window (#1727). */
export class ReopenTimelineUnboundedError extends ReopenTimelineTerminalError {
  constructor(message: string) {
    super(message);
    this.name = "ReopenTimelineUnboundedError";
  }
}

/**
 * The timeline carries a `reopened` event with no usable `created_at` (#1730
 * review). The entry cannot be placed against the merge and cannot be
 * dismissed: the request's `since` hint is not a documented filter on this
 * route, so it is no proof the reopen predates the merge. The reopen history is
 * unreadable rather than transiently unreachable, and a retry re-reads the same
 * unplaceable entry.
 */
export class ReopenTimelineUnreadableError extends ReopenTimelineTerminalError {
  constructor(message: string) {
    super(message);
    this.name = "ReopenTimelineUnreadableError";
  }
}

/**
 * Confirm a reopen against the issue timeline: the latest `reopened` activity
 * strictly after `since`, or null when the bounded read holds none (#1727).
 * A sync-recorded `issue_reopened` event stamps `occurredAt` with the issue's
 * `updated_at` at observation — an upper bound a comment can inflate past a
 * merge — so the timeline is the authoritative reopen time the reconciler
 * checks before withholding a close. Throws when the timeline cannot answer: a
 * transport failure (retryable by the next pass), or a terminal park as
 * `ReopenTimelineTerminalError` — more pages than the bound
 * (`ReopenTimelineUnboundedError`), or a `reopened` event with no usable
 * `created_at` (`ReopenTimelineUnreadableError`). Neither proves "no reopen",
 * and neither gets better on retry, so the caller parks the close for the
 * operator instead of re-asking every pass.
 */
export async function fetchReopenAfter(
  repoFullName: string,
  issueNumber: number,
  since: Date,
): Promise<Date | null> {
  const [owner, repo] = repoFullName.split("/");
  // The "List timeline events for an issue" route: its `reopened` event type is
  // documented as available to the timeline endpoint (see
  // docs.github.com/rest/using-the-rest-api/issue-event-types), not only to the
  // deprecated `/events` route. The documented `exclude` list trims
  // high-volume, low-signal events so the bounded page window covers lifecycle
  // events on long-lived issues (#1734). `since` is not a documented parameter
  // there, so the strictly-after compare below is the bound that counts; it is
  // kept as a server-side hint only, and `exclude` changes neither authority.
  let url: string | null =
    `${GITHUB_API}/repos/${owner}/${repo}/issues/${issueNumber}/timeline?since=${since.toISOString()}&per_page=100&exclude=${REOPEN_TIMELINE_EXCLUDE}`;
  let latest: Date | null = null;
  for (let page = 0; page < REOPEN_TIMELINE_MAX_PAGES && url !== null; page++) {
    const response = await fetchWithRetry(url, { headers: await getHeadersAsync() });
    if (!response.ok) {
      throw new Error(`GitHub timeline error for ${repoFullName}#${issueNumber}: ${response.status}`);
    }
    const events: Array<{ event?: string; created_at?: string }> = await response.json();
    for (const event of events) {
      if (event.event !== "reopened") continue;
      const at = event.created_at ? new Date(event.created_at) : null;
      // A reopen with no usable `created_at` cannot be placed relative to the
      // merge, and the query's `since` hint is not proof it predates it.
      // Skipping it would refute a real reopen, so the read is terminal: the
      // caller parks the close for the operator instead of re-reading the same
      // unplaceable entry every pass. The alternative is re-closing over a
      // maintainer.
      if (!at || Number.isNaN(at.getTime())) {
        throw new ReopenTimelineUnreadableError(
          `GitHub timeline for ${repoFullName}#${issueNumber} carries a reopen without a usable created_at`,
        );
      }
      if (at.getTime() <= since.getTime()) continue;
      if (!latest || at > latest) latest = at;
    }
    url = getNextLink(response);
  }
  if (url !== null) {
    throw new ReopenTimelineUnboundedError(
      `GitHub timeline for ${repoFullName}#${issueNumber} exceeded the bounded reopen-confirmation window`,
    );
  }
  return latest;
}

/**
 * Fetch native `blocked_by` links for one issue as canonical `owner/repo#N`
 * keys (repo lowercased via dependencyKey). Returns `string[] | null`: null =
 * fetch failed (caller must preserve last-known keys); [] = authoritatively
 * known-none. Best-effort, never throws; pull-request blockers (GitHub allows
 * PR dependencies) are skipped, and items whose repo cannot be derived are
 * skipped rather than mis-attributed to the caller's repo. Results are
 * deduped.
 */
export async function fetchIssueNativeBlockers(
  repoFullName: string,
  issueNumber: number,
): Promise<string[] | null> {
  const [owner, repo] = repoFullName.split("/");
  const url = `${GITHUB_API}/repos/${owner}/${repo}/issues/${issueNumber}/dependencies/blocked_by?per_page=100`;
  try {
    const response = await fetchWithRetry(url, { headers: await getHeadersAsync() });
    if (!response.ok) {
      console.warn(`[dispatch] native blocked_by fetch failed for ${repoFullName}#${issueNumber}: HTTP ${response.status}`);
      return null;
    }
    const data = await response.json();
    if (!Array.isArray(data)) {
      console.warn(`[dispatch] native blocked_by unexpected payload for ${repoFullName}#${issueNumber}`);
      return null;
    }
    const keys = new Set<string>();
    for (const item of data as BlockedByItem[]) {
      if (!item || typeof item.number !== "number" || item.number <= 0 || item.pull_request) continue;
      const depRepo = repoFromBlockedByItem(item);
      if (!depRepo) {
        console.warn(`[dispatch] native blocked_by item with unparseable repo for ${repoFullName}#${issueNumber}`);
        continue;
      }
      keys.add(dependencyKey(depRepo, item.number));
    }
    return Array.from(keys);
  } catch (error) {
    console.warn(
      `[dispatch] native blocked_by fetch errored for ${repoFullName}#${issueNumber}:`,
      error instanceof Error ? error.message : String(error),
    );
    return null;
  }
}

export async function updateIssueLabels(
  repoFullName: string,
  issueNumber: number,
  labels: string[]
): Promise<void> {
  const [owner, repo] = repoFullName.split("/");
  const url = `${GITHUB_API}/repos/${owner}/${repo}/issues/${issueNumber}/labels`;

  const response = await fetchWithRetry(url, {
    method: "PUT",
    headers: await getHeadersAsync(),
    body: JSON.stringify({ labels }),
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`GitHub API error: ${response.status} ${text}`);
  }
}

export interface GitHubIssueComment {
  id?: number;
  user?: { login?: string };
  author_association?: string | null;
  body?: string | null;
  created_at?: string;
  html_url?: string;
}

export type CollaboratorPermission = "admin" | "maintain" | "write" | "triage" | "read" | "none";
export type CollaboratorPermissionResult =
  | { status: "ok"; permission: CollaboratorPermission }
  | { status: "not_found" }
  | { status: "error"; message: string };

const COLLABORATOR_PERMISSIONS = new Set<CollaboratorPermission>([
  "admin",
  "maintain",
  "write",
  "triage",
  "read",
  "none",
]);

/** Best-effort permission lookup; callers must treat every failure as untrusted. */
export async function fetchCollaboratorPermission(
  repoFullName: string,
  login: string,
): Promise<CollaboratorPermissionResult> {
  try {
    const [owner, repo] = repoFullName.split("/");
    const url = `${GITHUB_API}/repos/${owner}/${repo}/collaborators/${encodeURIComponent(login)}/permission`;
    const response = await fetchWithRetry(url, { headers: await getHeadersAsync() });
    if (response.status === 404) return { status: "not_found" };
    if (!response.ok) {
      const text = await response.text();
      return { status: "error", message: `GitHub API error: ${response.status} ${text}` };
    }

    const data: unknown = await response.json();
    const payload = (data && typeof data === "object" ? data : {}) as {
      permission?: unknown;
      role_name?: unknown;
      user?: unknown;
    };
    // The legacy `permission` field reports the maintain role as "write" in
    // common API responses; `role_name` carries the assigned role, and the
    // `user.permissions` booleans are authoritative even under custom role
    // names (review round 4, M2). Prefer the booleans, then a recognized
    // role_name, then the legacy permission field. Everything unrecognized
    // is an error — fail closed.
    const userPermissions = (
      payload.user && typeof payload.user === "object" && "permissions" in payload.user
        ? (payload.user as { permissions?: unknown }).permissions
        : undefined
    ) as { admin?: unknown; maintain?: unknown } | undefined;
    const roleName =
      typeof payload.role_name === "string" &&
      COLLABORATOR_PERMISSIONS.has(payload.role_name as CollaboratorPermission)
        ? (payload.role_name as CollaboratorPermission)
        : undefined;
    const permission =
      typeof payload.permission === "string" &&
      COLLABORATOR_PERMISSIONS.has(payload.permission as CollaboratorPermission)
        ? (payload.permission as CollaboratorPermission)
        : undefined;
    const resolved: CollaboratorPermission | undefined =
      userPermissions?.admin === true
        ? "admin"
        : userPermissions?.maintain === true
          ? "maintain"
          : (roleName ?? permission);
    if (resolved) {
      return { status: "ok", permission: resolved };
    }
    return { status: "error", message: "GitHub API returned an invalid collaborator permission" };
  } catch (error) {
    return {
      status: "error",
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

export async function fetchIssueComments(
  repoFullName: string,
  issueNumber: number,
  maxComments = 5,
  direction: "asc" | "desc" = "asc",
): Promise<GitHubIssueComment[]> {
  const [owner, repo] = repoFullName.split("/");
  const perPage = Math.max(1, Math.min(maxComments, 100));
  const url = `${GITHUB_API}/repos/${owner}/${repo}/issues/${issueNumber}/comments?per_page=${perPage}&sort=created&direction=${direction}`;

  const response = await fetchWithRetry(url, { headers: await getHeadersAsync() });
  if (!response.ok) {
    const text = await response.text();
    throw new Error(`GitHub API error for ${repoFullName}#${issueNumber} comments: ${response.status} ${text}`);
  }

  const data = await response.json();
  if (!Array.isArray(data)) {
    throw new Error(`GitHub API error: expected comments array for ${repoFullName}#${issueNumber}`);
  }

  return data.slice(0, maxComments) as GitHubIssueComment[];
}

export async function addIssueComment(
  repoFullName: string,
  issueNumber: number,
  body: string,
): Promise<{ url: string | null }> {
  const [owner, repo] = repoFullName.split("/");
  const apiPath = `${GITHUB_API}/repos/${owner}/${repo}/issues/${issueNumber}/comments`;

  const response = await fetchWithRetry(apiPath, {
    method: "POST",
    headers: await getHeadersAsync(),
    body: JSON.stringify({ body }),
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`GitHub API error adding comment: ${response.status} ${text}`);
  }

  try {
    const data = (await response.json()) as { html_url?: string };
    return { url: data.html_url ?? null };
  } catch {
    return { url: null };
  }
}

export async function updateIssueComment(
  repoFullName: string,
  commentId: number,
  body: string,
): Promise<void> {
  const [owner, repo] = repoFullName.split("/");
  const url = `${GITHUB_API}/repos/${owner}/${repo}/issues/comments/${commentId}`;

  const response = await fetchWithRetry(url, {
    method: "PATCH",
    headers: await getHeadersAsync(),
    body: JSON.stringify({ body }),
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`GitHub API error updating comment ${commentId}: ${response.status} ${text}`);
  }
}

/**
 * Read an issue's (or PR's — the issues endpoint serves both) current
 * labels from GitHub. Null means GitHub state was unavailable, so callers
 * must treat every failure as untrusted rather than "no labels".
 */
export async function fetchIssueLabels(
  repoFullName: string,
  issueNumber: number,
): Promise<string[] | null> {
  try {
    const [owner, repo] = repoFullName.split("/");
    const url = `${GITHUB_API}/repos/${owner}/${repo}/issues/${issueNumber}/labels?per_page=100`;
    // Paginate to the end: a first-100 read could miss the single agent label
    // on a heavily labeled issue and break the enforced invariant (review
    // round 4, M3). A non-OK page throws into the catch below → null.
    const data = await fetchPaginated<{ name?: string }>(url);
    return data.flatMap((label: { name?: string }) => typeof label.name === "string" ? [label.name] : []);
  } catch (error) {
    console.warn(`[github-issues] labels unavailable for ${repoFullName}#${issueNumber}:`, error instanceof Error ? error.message : error);
    return null;
  }
}

export async function addIssueLabel(
  repoFullName: string,
  issueNumber: number,
  label: string
): Promise<void> {
  const [owner, repo] = repoFullName.split("/");
  const url = `${GITHUB_API}/repos/${owner}/${repo}/issues/${issueNumber}/labels`;

  const response = await fetchWithRetry(url, {
    method: "POST",
    headers: await getHeadersAsync(),
    body: JSON.stringify({ labels: [label] }),
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`GitHub API error: ${response.status} ${text}`);
  }
}

export interface UpdateIssueFields {
  title?: string;
  body?: string | null;
}

export async function updateIssueTitleAndBody(
  repoFullName: string,
  issueNumber: number,
  fields: UpdateIssueFields,
): Promise<void> {
  const [owner, repo] = repoFullName.split("/");
  const url = `${GITHUB_API}/repos/${owner}/${repo}/issues/${issueNumber}`;

  const response = await fetchWithRetry(url, {
    method: "PATCH",
    headers: await getHeadersAsync(),
    body: JSON.stringify(fields),
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`GitHub API error updating issue #${issueNumber}: ${response.status} ${text}`);
  }
}

export async function removeIssueLabel(
  repoFullName: string,
  issueNumber: number,
  label: string
): Promise<void> {
  const [owner, repo] = repoFullName.split("/");
  const url = `${GITHUB_API}/repos/${owner}/${repo}/issues/${issueNumber}/labels/${encodeURIComponent(label)}`;

  const response = await fetchWithRetry(url, {
    method: "DELETE",
    headers: await getHeadersAsync(),
  });

  if (!response.ok && response.status !== 404) {
    const text = await response.text();
    throw new Error(`GitHub API error: ${response.status} ${text}`);
  }
}

/**
 * Whether a repository-level label exists. `null` means the check could not
 * be read (network/API failure) — callers must treat that as unavailable,
 * not as "missing": a false refusal and a false confirmation are both wrong.
 */
export async function repoLabelExists(
  repoFullName: string,
  label: string
): Promise<boolean | null> {
  try {
    const [owner, repo] = repoFullName.split("/");
    const url = `${GITHUB_API}/repos/${owner}/${repo}/labels/${encodeURIComponent(label)}`;
    const response = await fetchWithRetry(url, { headers: await getHeadersAsync() });
    if (response.status === 404) return false;
    if (!response.ok) {
      const text = await response.text();
      throw new Error(`GitHub API error: ${response.status} ${text}`);
    }
    return true;
  } catch (error) {
    console.warn(`[github-issues] label check unavailable for ${repoFullName} (${label}):`, error instanceof Error ? error.message : error);
    return null;
  }
}

export async function syncStatusLabels(
  repoFullName: string,
  issueNumber: number,
  add: string[],
  remove: string[],
): Promise<void> {
  for (const label of remove) {
    await removeIssueLabel(repoFullName, issueNumber, label);
  }
  for (const label of add) {
    await addIssueLabel(repoFullName, issueNumber, label);
  }
}

export interface CloseIssueOptions {
  /**
   * One HTTP attempt only: no internal 429/5xx retry. For guarded closes
   * whose caller re-verifies before every write — an internal retry would
   * re-apply an ambiguous PATCH after a reopen it never saw (#1730 review).
   */
  singleAttempt?: boolean;
}

export async function closeIssue(
  repoFullName: string,
  issueNumber: number,
  options?: CloseIssueOptions
): Promise<void> {
  const [owner, repo] = repoFullName.split("/");
  const url = `${GITHUB_API}/repos/${owner}/${repo}/issues/${issueNumber}`;

  const response = await fetchWithRetry(
    url,
    {
      method: "PATCH",
      headers: await getHeadersAsync(),
      body: JSON.stringify({ state: "closed" }),
    },
    // A PATCH timeout is never retried either (fetchWithRetry retries
    // timeouts only for reads), so maxAttempts:1 makes this one request.
    options?.singleAttempt ? { maxAttempts: 1 } : {},
  );

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`GitHub API error: ${response.status} ${text}`);
  }
}

/**
 * Open a new issue. Used by the CI-failure ingester and the hosted groomer's
 * decomposition children (dispatch#1066); every other issue in Dispatch arrives
 * from GitHub rather than being created by it.
 */
export async function createIssue(
  repoFullName: string,
  input: { title: string; body: string; labels?: string[] },
): Promise<{ number: number; html_url: string }> {
  const response = await fetchWithRetry(`${GITHUB_API}/repos/${repoFullName}/issues`, {
    method: "POST",
    headers: { ...(await getHeadersAsync()), "Content-Type": "application/json" },
    body: JSON.stringify({
      title: input.title,
      body: input.body,
      ...(input.labels?.length ? { labels: input.labels } : {}),
    }),
  });
  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Failed to create issue in ${repoFullName}: ${response.status} ${text}`);
  }
  const data = await response.json();
  return { number: data.number, html_url: data.html_url };
}
