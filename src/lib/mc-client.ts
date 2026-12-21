export interface McIssue {
  id: string;
  number: number;
  title: string;
  body: string | null;
  state: string;
  url: string;
  labels: string[];
  assignees: string[];
  commentsCount: number;
  createdAt: Date;
  updatedAt: Date;
  closedAt: Date | null;
  lastSyncedAt: Date;
  currentLane: string | null;
  repository: {
    fullName: string;
  };
}

export interface ResolveIssueResult {
  issueId: string;
  repoFullName: string;
  issueNumber: number;
  title: string;
  url: string;
  labels: string[];
  status: string | null;
  lane: string | null;
}

export interface ClaimIssueResult {
  success: boolean;
  labels: string[];
  /**
   * #1256: opaque claim token fencing a later capacity-handoff release
   * (`POST /api/issues/capacity-handoff`) to this exact claim. Null for
   * legacy token-less leases.
   */
  claimToken?: string | null;
}

export interface UnclaimIssueResult {
  success: boolean;
  labels: string[];
}

export interface SetStatusResult {
  success: boolean;
  status: string;
  labels: string[];
}

export interface ClaimWorkResult {
  issueId: string;
  repoFullName: string;
  issueNumber: number;
  title: string;
  url: string;
  labels: string[];
  lane: string | null;
  status: string;
  taskContract: string;
  resolvedAgentName: string;
}

export interface RefreshIssueResult {
  success: boolean;
  repo: string;
  issueNumber: number;
  action: "created" | "updated";
  error: string | null;
}

export interface SyncRepoResult {
  success: boolean;
  repos: number;
  syncedCount: number;
  results: { repo: string; synced: number; error: string | null }[];
}

/**
 * Shared validation error for a missing agent identity — returned verbatim to
 * MCP/API callers, so the wording is part of the agent-facing contract.
 */
export const AGENT_NAME_REQUIRED_ERROR =
  "agentName is required. Either pass an explicit agentName argument or set the DISPATCH_AGENT_NAME environment variable. Do not use generic identities like 'Dispatch MCP'.";

export class DispatchClientError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number | null = null,
    /**
     * #1840: the writer-death refusal's opaque snapshot fingerprint. The
     * operator echoes it back as `snapshotToken` on the confirmed retry.
     */
    public readonly confirmSnapshot: string | null = null,
  ) {
    super(message);
    this.name = "DispatchClientError";
  }
}

import { getDispatchUrl, getDispatchAgentToken, getDispatchAgentName } from "./dispatch-env";
import { getClaimableLanes } from "./lane-config";
import { STATUS_LABELS } from "@/types";

// Bare status values claimWork forwards to /api/issues/status (#1875); the MCP claim_work status enum derives from this.
export const CLAIM_WORK_STATUSES = STATUS_LABELS.map((label) => label.replace(/^status\//, ""));

export function getDispatchConfig(): { baseUrl: string; token: string } {
  const baseUrl = getDispatchUrl();
  const token = getDispatchAgentToken();

  if (!baseUrl) {
    throw new DispatchClientError(
      "DISPATCH_URL is not set. Set it to your Dispatch instance URL.",
    );
  }

  if (!token) {
    throw new DispatchClientError(
      "DISPATCH_AGENT_TOKEN is not set. Set it to your agent bearer token.",
    );
  }

  return {
    baseUrl,
    token,
  };
}

const DEFAULT_MCP_FETCH_TIMEOUT_MS = 30_000;
const MCP_FETCH_TIMEOUT_FLOOR_MS = 1_000;
// AbortSignal.timeout accepts only integers in [0, 2^31 - 1]: fractional or
// >= 2^32 values throw RangeError, and values >= 2^31 overflow the 32-bit
// timer down to 1ms. Clamp the env value into that supported range.
const MCP_FETCH_TIMEOUT_MAX_MS = 2_147_483_647;

function normalizeMcTimeoutMs(raw: number): number {
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_MCP_FETCH_TIMEOUT_MS;
  return Math.min(Math.max(Math.floor(raw), MCP_FETCH_TIMEOUT_FLOOR_MS), MCP_FETCH_TIMEOUT_MAX_MS);
}

/** #1876: per-request bound on every Dispatch HTTP call, configurable via `DISPATCH_MCP_TIMEOUT_MS` (floored at 1s, capped at the AbortSignal.timeout maximum, normalized to an integer). */
export function mcFetchTimeoutMs(): number {
  return normalizeMcTimeoutMs(Number(process.env.DISPATCH_MCP_TIMEOUT_MS));
}

/**
 * #1903: #1876's global bound is all-or-nothing, so a long-running endpoint
 * (e.g. `POST /api/groomer/run`) could only escape the 30s default by raising
 * the bound for every call. A call may carry its own `timeoutMs`, which can
 * only extend (never shrink) the global bound — an invalid or shorter
 * override is ignored, so ordinary calls keep exactly the #1876 behavior.
 */
export interface McRequestOptions extends RequestInit {
  /** Long-running per-call bound in ms; extends the global bound, never shrinks it. */
  timeoutMs?: number;
  /** Display label naming the bound's source in the timeout error message; never read as an env var. */
  timeoutSource?: string;
}

/**
 * #1876: read `name` off a thrown value without `instanceof Error` — abort
 * failures arrive as `DOMException` (`TimeoutError`, `AbortError`), which does
 * not subclass `Error` in every runtime (jsdom included).
 */
function thrownName(error: unknown): string {
  const name = (error as { name?: unknown } | null | undefined)?.name;
  return typeof name === "string" ? name : "";
}

interface McFetchBound {
  timeoutMs: number;
  envName: string;
  timeoutSignal: AbortSignal;
  signal: AbortSignal;
}

function resolveMcFetchTimeout(options: McRequestOptions): { timeoutMs: number; envName: string } {
  const globalMs = mcFetchTimeoutMs();
  const raw = options.timeoutMs;
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    const overrideMs = normalizeMcTimeoutMs(raw);
    if (overrideMs > globalMs) {
      return { timeoutMs: overrideMs, envName: options.timeoutSource || "per-call timeout override" };
    }
  }
  return { timeoutMs: globalMs, envName: "DISPATCH_MCP_TIMEOUT_MS" };
}

/**
 * #1876: one bound per request, captured once so the same timeout and composed
 * signal cover the fetch and the response-body read. A caller-supplied signal
 * is composed, never replaced; `AbortSignal.any` propagates whichever abort
 * happens first as the composed signal's reason.
 */
function createMcFetchBound(options: McRequestOptions): McFetchBound {
  const { timeoutMs, envName } = resolveMcFetchTimeout(options);
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = options.signal
    ? AbortSignal.any([options.signal, timeoutSignal])
    : timeoutSignal;
  return { timeoutMs, envName, timeoutSignal, signal };
}

/**
 * #1876: normalize only when the bound won the race and the failure is that
 * abort — the composed signal's first reason is the timeout's, and the thrown
 * failure is that reason. A caller abort that fired first, or an unrelated
 * failure that merely lands after the bound fired, propagates unchanged.
 */
function isBoundTimeoutFailure(error: unknown, bound: McFetchBound): boolean {
  if (!bound.timeoutSignal.aborted) return false;
  if (bound.signal.reason !== bound.timeoutSignal.reason) return false;
  return error === bound.signal.reason || thrownName(error) === "TimeoutError";
}

function mcTimeoutError(path: string, bound: McFetchBound): DispatchClientError {
  return new DispatchClientError(
    `Dispatch request ${path} timed out after ${bound.timeoutMs}ms (${bound.envName}).`,
  );
}

async function mcFetchWithBound(
  path: string,
  options: McRequestOptions,
  bound: McFetchBound,
): Promise<Response> {
  const { baseUrl, token } = getDispatchConfig();
  const url = `${baseUrl}${path}`;

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(options.headers as Record<string, string> || {}),
  };

  // Bearer auth — never log the token
  if (!headers.Authorization) {
    headers.Authorization = `Bearer ${token}`;
  }

  // #1876: bound every request so a stalled Dispatch connection cannot hang the
  // MCP server; composed with any caller-supplied signal.
  // #1903: timeoutMs/timeoutSource are client-only; never leak them into the fetch init.
  const { timeoutMs, timeoutSource, ...fetchInit } = options;
  try {
    return await fetch(url, {
      ...fetchInit,
      headers,
      signal: bound.signal,
    });
  } catch (error) {
    if (isBoundTimeoutFailure(error, bound)) {
      throw mcTimeoutError(path, bound);
    }
    throw error;
  }
}

export async function mcFetch(path: string, options: McRequestOptions): Promise<Response> {
  return mcFetchWithBound(path, options, createMcFetchBound(options));
}

// Exported for the #1876 body-guard classification tests: the bound must stay
// armed through body consumption under the same composed signal as the fetch.
export async function mcJson<T>(path: string, options: McRequestOptions): Promise<T> {
  const bound = createMcFetchBound(options);
  const response = await mcFetchWithBound(path, options, bound);

  // #1876: fetch resolves when headers arrive, so the shared bound classifies
  // a body-read abort the same way it classifies a fetch abort.
  let text: string;
  try {
    text = await response.text();
  } catch (error) {
    if (isBoundTimeoutFailure(error, bound)) {
      throw mcTimeoutError(path, bound);
    }
    throw error;
  }

  if (!response.ok) {
    let errorMessage: string;
    let confirmSnapshot: string | null = null;
    try {
      const body = JSON.parse(text) as { error?: string; confirmSnapshot?: string };
      errorMessage = body.error || text;
      // #1840: a writer-death refusal ships the snapshot fingerprint beside the message.
      if (typeof body.confirmSnapshot === "string" && body.confirmSnapshot !== "") {
        confirmSnapshot = body.confirmSnapshot;
      }
    } catch {
      errorMessage = text || `HTTP ${response.status}`;
    }
    throw new DispatchClientError(errorMessage, response.status, confirmSnapshot);
  }

  if (!text) {
    return {} as T;
  }

  return JSON.parse(text) as T;
}

/**
 * Resolve the effective agent name for a claim operation.
 *
 * Resolution order:
 * 1. Explicit `agentName` argument (if provided and non-empty)
 * 2. `DISPATCH_AGENT_NAME` environment variable
 *
 * Returns undefined when neither is available — callers should treat this as
 * a validation error rather than silently using a default like "Dispatch MCP".
 */
export function resolveAgentName(agentName: string | undefined): string | undefined {
  if (agentName && agentName.trim().length > 0) {
    return agentName.trim();
  }

  const envName = getDispatchAgentName();
  if (envName && envName.trim().length > 0) {
    return envName.trim();
  }

  return undefined;
}

export async function resolveIssue(
  repoFullName: string,
  issueNumber: number,
): Promise<ResolveIssueResult> {
  const issues = await mcJson<McIssue[]>(`/api/issues?repo=${encodeURIComponent(repoFullName)}`, {
    method: "GET",
  });

  const issue = issues.find((i) => i.number === issueNumber);

  if (!issue) {
    throw new DispatchClientError(
      `Issue #${issueNumber} not found in ${repoFullName}. Sync the repo first or verify the issue number.`,
      404,
    );
  }

  const status = issue.labels.find((l) => l.startsWith("status/")) ?? null;

  return {
    issueId: issue.id,
    repoFullName: issue.repository.fullName,
    issueNumber: issue.number,
    title: issue.title,
    url: issue.url,
    labels: issue.labels,
    status,
    lane: issue.currentLane ?? null,
  };
}

async function postClaimIssue(
  repoFullName: string,
  issueNumber: number,
  issueId: string,
  agentName: string | undefined,
  force: boolean | undefined,
): Promise<ClaimIssueResult> {
  return mcJson<ClaimIssueResult>("/api/issues/claim", {
    method: "POST",
    body: JSON.stringify({
      issueId,
      repoFullName,
      issueNumber,
      agentName,
      force: force ?? false,
    }),
  });
}

export async function claimIssue(
  repoFullName: string,
  issueNumber: number,
  agentName: string | undefined,
  force?: boolean,
): Promise<ClaimIssueResult> {
  const resolved = await resolveIssue(repoFullName, issueNumber);

  return postClaimIssue(repoFullName, issueNumber, resolved.issueId, agentName, force);
}

export async function unclaimIssue(
  repoFullName: string,
  issueNumber: number,
  agentName: string,
): Promise<UnclaimIssueResult> {
  const resolved = await resolveIssue(repoFullName, issueNumber);

  return mcJson<UnclaimIssueResult>("/api/issues/unclaim", {
    method: "POST",
    body: JSON.stringify({
      issueId: resolved.issueId,
      repoFullName,
      issueNumber,
      agentName,
    }),
  });
}

export async function getQueue(
  agentName: string,
  options?: {
    lane?: string;
    excludeDecomposed?: boolean;
    includeClaimed?: boolean;
    includeRenovate?: boolean;
    includeWithheld?: boolean;
  },
): Promise<unknown[]> {
  const params = new URLSearchParams();
  if (options?.lane) params.set("lane", options.lane);
  if (options?.excludeDecomposed) params.set("exclude_decomposed", "true");
  if (options?.includeClaimed) params.set("includeClaimed", "true");
  if (options?.includeRenovate) params.set("includeRenovate", "true");
  if (options?.includeWithheld) params.set("includeWithheld", "true");
  const qs = params.toString();

  return mcJson<unknown[]>(
    `/api/agents/${encodeURIComponent(agentName)}/queue${qs ? `?${qs}` : ""}`,
    { method: "GET" },
  );
}

export async function listIssues(filters?: {
  repo?: string;
  status?: string;
  lane?: string;
  agent?: string;
  priority?: string;
  includeClosed?: boolean;
}): Promise<unknown[]> {
  const params = new URLSearchParams();
  if (filters?.repo) params.set("repo", filters.repo);
  if (filters?.status) params.set("status", filters.status);
  if (filters?.lane) params.set("lane", filters.lane);
  if (filters?.agent) params.set("agent", filters.agent);
  if (filters?.priority) params.set("priority", filters.priority);
  if (filters?.includeClosed) params.set("includeClosed", "true");
  const qs = params.toString();

  return mcJson<unknown[]>(`/api/issues${qs ? `?${qs}` : ""}`, { method: "GET" });
}

export async function listPrFixes(options?: {
  lane?: string;
  includeBlocked?: boolean;
}): Promise<unknown[]> {
  const params = new URLSearchParams();
  if (options?.lane) params.set("lane", options.lane);
  if (options?.includeBlocked) params.set("include_blocked", "true");
  const qs = params.toString();

  return mcJson<unknown[]>(`/api/pr-fix-queue/queued${qs ? `?${qs}` : ""}`, {
    method: "GET",
  });
}

export async function markPrFix(input: {
  repo: string;
  pr: number;
  status: string;
  note?: string;
  generation?: number;
}): Promise<unknown> {
  return mcJson<unknown>("/api/pr-fix-queue/mark", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function ackPrFix(input: {
  repo: string;
  pr: number;
  generation: number;
  agentName?: string;
}): Promise<unknown> {
  return mcJson<unknown>("/api/pr-fix-queue/ack", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function requeuePrFix(input: {
  repo: string;
  pr: number;
  isPrMergedOrClosed?: boolean;
  note?: string | null;
  confirmWriterDead?: boolean;
  /**
   * #1840: the opaque snapshot fingerprint from the writer-death refusal. The
   * confirmed retry echoes it, so the release acts on the named hand-out state.
   */
  snapshotToken?: string;
}): Promise<unknown> {
  return mcJson<unknown>("/api/pr-fix-queue/requeue", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

// #1903: per-endpoint bound for the synchronous run_groomer call. The shipped
// default covers the default stage-budget sum; size it from your configured
// server budgets per the tuning rule in .env.example / AGENTS.md.
const DEFAULT_MCP_GROOMER_RUN_TIMEOUT_MS = 390_000;
const MCP_GROOMER_RUN_TIMEOUT_ENV = "DISPATCH_MCP_GROOMER_TIMEOUT_MS";
const MCP_GROOMER_DEFAULT_SOURCE =
  "built-in default; set DISPATCH_MCP_GROOMER_TIMEOUT_MS to override";

/**
 * #1903: effective endpoint-local bound for `POST /api/groomer/run`, overridable
 * via `DISPATCH_MCP_GROOMER_TIMEOUT_MS` (floored at 1s, capped at the
 * AbortSignal.timeout maximum, normalized to an integer). `source` names where
 * the bound came from so the timeout error does not blame the env var when the
 * built-in default is in force.
 */
export function mcGroomerRunTimeout(): { timeoutMs: number; source: string } {
  const raw = Number(process.env[MCP_GROOMER_RUN_TIMEOUT_ENV]);
  const configured = Number.isFinite(raw) && raw > 0;
  return {
    timeoutMs: configured
      ? normalizeMcTimeoutMs(raw)
      : DEFAULT_MCP_GROOMER_RUN_TIMEOUT_MS,
    source: configured ? MCP_GROOMER_RUN_TIMEOUT_ENV : MCP_GROOMER_DEFAULT_SOURCE,
  };
}

/**
 * #1903: endpoint-local bound configured for `POST /api/groomer/run` in ms. A
 * request applies the larger of this and the global `DISPATCH_MCP_TIMEOUT_MS`
 * bound (the override only extends, never shrinks).
 */
export function mcGroomerRunTimeoutMs(): number {
  return mcGroomerRunTimeout().timeoutMs;
}

export async function runGroomer(target?: {
  repoFullName?: string;
  issueNumber?: number;
}): Promise<unknown> {
  const { timeoutMs, source } = mcGroomerRunTimeout();
  return mcJson<unknown>("/api/groomer/run", {
    method: "POST",
    body: JSON.stringify(target ?? {}),
    timeoutMs,
    timeoutSource: source,
  });
}

export async function setIssueStatus(
  repoFullName: string,
  issueNumber: number,
  status: string,
  agentName?: string,
  blockedReason?: string,
): Promise<SetStatusResult> {
  const resolved = await resolveIssue(repoFullName, issueNumber);

  return mcJson<SetStatusResult>("/api/issues/status", {
    method: "POST",
    body: JSON.stringify({
      issueId: resolved.issueId,
      repoFullName,
      issueNumber,
      status,
      agentName,
      ...(blockedReason !== undefined ? { blockedReason } : {}),
    }),
  });
}

export async function claimWork(
  repoFullName: string,
  issueNumber: number,
  agentName: string | undefined,
  options?: { status?: string; force?: boolean; refreshBeforeClaim?: boolean; blockedReason?: string },
): Promise<ClaimWorkResult> {
  const resolvedAgent = resolveAgentName(agentName);
  if (!resolvedAgent) {
    throw new DispatchClientError(AGENT_NAME_REQUIRED_ERROR);
  }

  const refreshEnabled = options?.refreshBeforeClaim ?? true;
  const status = options?.status ?? "in-progress";

  // #1875: validate before any network call so a rejected status never leaves a live claim behind.
  if (!CLAIM_WORK_STATUSES.includes(status)) {
    throw new DispatchClientError(
      `Invalid status '${status}'. Allowed: ${CLAIM_WORK_STATUSES.join(", ")}.`,
      400,
    );
  }
  if (status === "blocked" && !options?.blockedReason?.trim()) {
    throw new DispatchClientError(
      "status 'blocked' requires a non-empty blockedReason.",
      400,
    );
  }

  let resolved: ResolveIssueResult;
  let refreshSucceeded = false;

  // #1037: refresh the cache up front, best-effort, before resolving — the
  // server-side claim gate re-reads live GitHub labels before deciding, and a
  // fresh refresh keeps the cached issue/labels as close to GitHub as
  // possible. Refresh failures are swallowed on purpose: the server-side
  // gate is the enforcement layer, and a refresh hiccup must not block a
  // claim that would otherwise succeed.
  if (refreshEnabled) {
    try {
      await refreshIssue(repoFullName, issueNumber);
    } catch {
      // best-effort: proceed to resolve
    }
  }

  try {
    resolved = await resolveIssue(repoFullName, issueNumber);
  } catch (error) {
    // #1876: a server-reported error (404 cache miss, transient 5xx) earns one
    // refresh-and-retry; a timeout (statusCode null) or a non-client error
    // propagates unchanged instead of tripling the wait on a stalled server.
    if (!refreshEnabled || !(error instanceof DispatchClientError) || error.statusCode === null) {
      throw error;
    }

    try {
      await refreshIssue(repoFullName, issueNumber);
      refreshSucceeded = true;
      resolved = await resolveIssue(repoFullName, issueNumber);
    } catch (error) {
      // #1876: only a second genuine 404 earns the "not found after refresh"
      // message; a timeout (statusCode null) or other error propagates.
      if (!(error instanceof DispatchClientError) || error.statusCode !== 404) {
        throw error;
      }
      throw new DispatchClientError(
        `Issue #${issueNumber} not found in ${repoFullName} after refresh. The issue may not exist or the repo may not be tracked.`,
        404,
      );
    }
  }

  // #1881: only the claim POST can leave the commit state unproven — a lost
  // response may still have committed server-side. Definite 4xx rejections
  // prove the claim did not commit, so they pass through with the server's
  // own (accurate) message; transport failures and 5xx get the hedged report.
  try {
    await postClaimIssue(repoFullName, issueNumber, resolved.issueId, resolvedAgent, options?.force);
  } catch (error) {
    if (error instanceof DispatchClientError && error.statusCode !== null && error.statusCode < 500) {
      throw error;
    }
    const reason = error instanceof Error ? error.message : String(error);
    // #1881 review: a forced retry strips the current owner's label, not their
    // lease, so retry guidance branches on force.
    const retryGuidance = options?.force
      ? `Verify who holds the claim, then retry claim_work without force: when this attempt committed, the retry is an idempotent refresh for the same agent. Re-running with force is a new takeover decision, not a safe replay. It removes the previous owner's ownership label but can leave their lease active, and that active lease refuses a later non-force retry with 409. If that happens, the server's refusal names the blocker. Weigh it before any further forced attempt.`
      : `Retry claim_work without force: the retry is an idempotent refresh for the same agent when this attempt committed. If that retry is refused, the server's response names the blocker and the remedy.`;
    throw new DispatchClientError(
      `Claim attempt for issue #${issueNumber} in ${repoFullName} failed: ${reason}. The client cannot prove the claim request did not commit server-side, so the issue may remain claimed by ${resolvedAgent}. ${retryGuidance} To release the claim, call unclaim_issue. After a failure that followed the ownership write, it may answer 409 (retained claim guard) or 400 (stale local mirror) until a claim_work retry for the same agent finishes. A live park refuses that retry, not the release: unclaim does not consult the park, and the park refusal names the operator clear endpoint.`,
      error instanceof DispatchClientError ? error.statusCode : null,
    );
  }

  // #1875: a failed status update leaves the claim committed — report it
  // explicitly instead of assuming nothing changed. Deliberately no
  // compensating unclaim: the client cannot prove this call minted the claim
  // (a stale cache or a same-agent renewal is indistinguishable), and the
  // unclaim route fences on agent identity, not attempt token, so an unfenced
  // release could strip a live worker's ownership.
  let statusResult: SetStatusResult;
  try {
    statusResult = await setIssueStatus(
      repoFullName,
      issueNumber,
      status,
      resolvedAgent,
      options?.blockedReason,
    );
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new DispatchClientError(
      `Claimed issue #${issueNumber} in ${repoFullName}, but setting status '${status}' failed: ${reason}. The claim was committed — the issue remains claimed by ${resolvedAgent}. Retry claim_work (an idempotent renewal) to apply the status, or unclaim_issue to release it.`,
      error instanceof DispatchClientError ? error.statusCode : null,
    );
  }

  const taskContract = `[Task Contract] Work on issue #${issueNumber} in ${repoFullName}.

Issue: ${resolved.title}
URL: ${resolved.url}
Lane: ${resolved.lane || getClaimableLanes()[0]?.id || "local"}
Status: ${status}
Labels: ${statusResult.labels.join(", ") || "none"}
Agent: ${resolvedAgent}
${refreshSucceeded ? "\nNote: Issue was refreshed from GitHub before claiming.\n" : ""}

Scope of work:
- Only work on this specific issue. Do not pick up other issues.
- Update the issue status as you progress (backlog -> ready -> in-progress -> in-review -> done).
- Push commits and PRs referencing the issue number (${issueNumber}).
- When complete, set status to done.`;

  return {
    issueId: resolved.issueId,
    repoFullName: resolved.repoFullName,
    issueNumber: resolved.issueNumber,
    title: resolved.title,
    url: resolved.url,
    // #1875: post-transition labels from the status call, not the pre-claim snapshot.
    labels: statusResult.labels,
    lane: resolved.lane,
    status,
    taskContract,
    resolvedAgentName: resolvedAgent,
  };
}

export async function refreshIssue(
  repoFullName: string,
  issueNumber: number,
): Promise<RefreshIssueResult> {
  return mcJson<RefreshIssueResult>("/api/issues/refresh", {
    method: "POST",
    body: JSON.stringify({ repoFullName, issueNumber }),
  });
}

export async function syncRepo(
  repoFullName: string,
): Promise<SyncRepoResult> {
  return mcJson<SyncRepoResult>("/api/sync", {
    method: "POST",
    body: JSON.stringify({ repoFullName }),
  });
}
