/**
 * Pure parsers for delimited environment configuration values.
 *
 * Split out of src/lib/config.ts (which re-exports them for existing
 * callers) because config.ts owns database access via `@/lib/prisma`, and
 * modules reachable from the client bundle — e.g. `@/lib/issue-filters`
 * through the `"use client"` filter bar — must stay Prisma-free so pg and
 * Node builtins (`fs`, `net`, `tls`, …) never enter the browser graph.
 * This module must never import anything with database or Node-only
 * dependencies.
 */

/**
 * True when the text contains a control character (newlines and DEL
 * included). Single source of truth for the single-line wire-field rule:
 * the external-contribution submission validator (`external-contribution
 * .ts`) and the operator form that mirrors it (`contributions-client.tsx`,
 * #1539) enforce the SAME check from this one implementation, so the UI can
 * never promise a field value the server then rejects. Lives here (not in
 * `external-contribution.ts`) because that module is server-only (Prisma)
 * and the client bundle must stay free of it.
 */
export function hasControlChars(text: string): boolean {
  return /[\u0000-\u001f\u007f]/.test(text);
}

/**
 * Parse a comma/newline-delimited list into trimmed, deduped entries
 * (order preserved). Shared by the agent, excluded-label, repo, and Courier
 * admission-namespace parsers (#1537).
 */
export function parseDelimitedList(input: string | undefined): string[] {
  if (!input) return [];

  const seen = new Set<string>();
  const result: string[] = [];

  const parts = input.split(/[,\n]/);
  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }

  return result;
}

export function parseRepoList(input: string | undefined): string[] {
  return parseDelimitedList(input).filter(isValidRepoName);
}

export function parseAgentList(input: string | undefined): string[] {
  return parseDelimitedList(input);
}

export function isValidRepoName(fullName: string): boolean {
  const parts = fullName.split("/");
  if (parts.length !== 2) return false;
  const [owner, repo] = parts;
  return Boolean(owner && repo && !owner.includes(" ") && !repo.includes(" "));
}

export function parseExcludedLabels(input: string | undefined): string[] {
  return parseDelimitedList(input);
}

/** `AbortSignal.timeout` accepts only integers in [0, 2^31 - 1]: fractional or >= 2^32 values throw RangeError, and values >= 2^31 overflow the 32-bit timer down to 1ms (#1902). */
export const TIMEOUT_MAX_MS = 2_147_483_647;

const TIMEOUT_FLOOR_MS = 1_000;

/**
 * Parse a bounded millisecond configuration value (#1902): null when absent,
 * malformed, or non-positive; otherwise the value floored at 1s and capped at
 * `TIMEOUT_MAX_MS`, normalized to an integer. Shared by the GitHub fetch,
 * Courier admission, MCP-client, and groomer timeout parsers.
 */
export function parseBoundedTimeoutMs(raw: number): number | null {
  if (!Number.isFinite(raw) || raw <= 0) return null;
  return Math.min(Math.max(Math.floor(raw), TIMEOUT_FLOOR_MS), TIMEOUT_MAX_MS);
}

/**
 * One operator-configured follow-up identity scope (#1665).
 *
 * A shared automation identity can open PRs for several unrelated workflows,
 * so an operator may narrow automatic PR follow-up for THAT login to PRs whose
 * head branch starts with one of these prefixes (and whose head repository is
 * the base repository — enforced by the ingestion gate). The login and the
 * prefixes are operator configuration; Dispatch never assumes which agent or
 * tool created a PR, and ships no default scopes.
 */
export interface FollowupIdentityScope {
  /** The GitHub login the scope narrows (compared as configured). */
  login: string;
  /** Head-branch prefixes that qualify a PR for automatic follow-up. */
  branchPrefixes: string[];
}

/**
 * Parse `PR_FOLLOWUP_BOT_IDENTITY_SCOPES` (#1665): a JSON object mapping a
 * GitHub login to its head-branch prefixes, e.g.
 * `{"renovate[bot]": ["renovate/"]}`. A bare string prefix is tolerated as a
 * one-element list. Entries are trimmed, empty prefixes dropped, prefix
 * duplicates removed (order preserved); the first entry for a login wins.
 *
 * Fail closed: an unparsable or non-object value yields no scopes at all, so
 * a login configured ONLY here is simply unconfigured (no automatic
 * follow-up for it) rather than silently unscoped. An entry whose prefixes
 * all end up empty is kept as a match-nothing scope — the literal reading of
 * "no branch qualifies", never a silent widening back to unscoped.
 */
export function parseFollowupIdentityScopes(input: string | undefined): FollowupIdentityScope[] {
  if (!input || !input.trim()) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(input);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];

  const scopes: FollowupIdentityScope[] = [];
  const seenLogins = new Set<string>();
  for (const [rawLogin, rawPrefixes] of Object.entries(parsed as Record<string, unknown>)) {
    const login = rawLogin.trim();
    if (!login || seenLogins.has(login)) continue;
    const candidates = Array.isArray(rawPrefixes) ? rawPrefixes : [rawPrefixes];
    const prefixes: string[] = [];
    for (const candidate of candidates) {
      if (typeof candidate !== "string") continue;
      const prefix = candidate.trim();
      if (prefix && !prefixes.includes(prefix)) prefixes.push(prefix);
    }
    seenLogins.add(login);
    scopes.push({ login, branchPrefixes: prefixes });
  }
  return scopes;
}
