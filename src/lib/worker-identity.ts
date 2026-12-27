import { NextResponse } from "next/server";
import type { AuthorizedRequest } from "./auth";
import { errorResponse } from "./api-errors";

const UNBOUND_WORKER_MESSAGE =
  'Worker token is not bound to an agent; configure DISPATCH_WORKER_TOKENS as "agent:token" pairs';

/**
 * Best-effort audit row when a worker-tier credential is denied by an
 * identity gate. Throttled per actor so a probing worker cannot
 * write-amplify the audit table, and fully wrapped so a limiter or DB failure
 * can never change the denial. Token values are never recorded.
 */
async function recordWorkerDenial(
  auth: AuthorizedRequest,
  action: string,
  message: string,
): Promise<void> {
  try {
    const actor =
      auth.authorized && auth.type === "bearer" && auth.agentName
        ? auth.agentName
        : "unbound-worker";
    // Throttle on the credential-derived identity (#1322), not the row actor,
    // so every bucket key for this stream follows the same rule as routes.
    const throttleKey = auth.authorized ? auth.throttleKey : "unknown";
    const { checkRateLimit } = await import("./rate-limit");
    if (!checkRateLimit(`${action}:${throttleKey}`, { limit: 10, windowMs: 60_000 }).allowed) {
      return;
    }
    const { prisma } = await import("./prisma");
    await prisma.auditLog.create({
      data: {
        actor,
        action,
        repoFullName: "unknown",
        success: false,
        errorMessage: message,
        beforeLabels: [],
        afterLabels: [],
      },
    });
  } catch {
    // Best-effort audit only — never let a limiter or DB failure affect the
    // scope decision.
  }
}

async function recordWorkerScopeDenial(
  auth: AuthorizedRequest,
  targetAgent: string,
): Promise<void> {
  const bound =
    auth.authorized && auth.type === "bearer" && auth.agentName ? auth.agentName : "no agent";
  await recordWorkerDenial(
    auth,
    "worker_scope_denied",
    `worker token bound to ${bound} denied acting for "${targetAgent}"`,
  );
}

/**
 * Best-effort audit row when a bound worker credential is denied lane
 * membership for an availability report (#1955). Same throttled,
 * best-effort contract as the scope-denial recorder.
 */
export async function recordLaneMembershipDenial(
  auth: AuthorizedRequest,
  agentName: string,
  lane: string,
): Promise<void> {
  await recordWorkerDenial(
    auth,
    "lane_membership_denied",
    `bound worker "${agentName}" is not a declared consumer of lane "${lane}" and may not report its availability`,
  );
}

/**
 * Enforce that a worker-tier bearer caller has a bound agent identity.
 *
 * - non-bearer / maintainer-tier callers (OIDC, basic, disabled, maintainer
 *   bearer) are unconstrained and pass;
 * - a bound worker credential passes;
 * - an unbound legacy `DISPATCH_WORKER_TOKEN` is refused with a 403.
 *
 * Returns an error `NextResponse` when denied, or `null` when allowed. Use this
 * on identity-scoped routes that look the agent up separately (e.g. from the
 * issue assignment) rather than from the request.
 */
export async function enforceWorkerBound(
  auth: AuthorizedRequest,
): Promise<NextResponse<{ error: string }> | null> {
  if (!auth.authorized) return null;
  if (auth.type !== "bearer" || auth.tier !== "worker") return null;
  if (auth.agentName) return null;
  await recordWorkerScopeDenial(auth, "");
  return errorResponse(UNBOUND_WORKER_MESSAGE, 403);
}

/**
 * Enforce that a worker-tier bearer caller may act on behalf of `targetAgent`.
 *
 * Worker credentials issued through `DISPATCH_WORKER_TOKENS` are bound to an
 * immutable agent name resolved from the token itself. This helper is the
 * single gate routes use to keep a bound credential scoped to its own agent:
 *
 * - non-bearer / maintainer-tier callers (OIDC, basic, disabled, maintainer
 *   bearer) are unconstrained — operators may act for any agent;
 * - a bound worker token is allowed only when its bound agent equals
 *   `targetAgent`;
 * - an unbound legacy `DISPATCH_WORKER_TOKEN` is refused (hard cutover): the
 *   shared token carries no identity, so it must not stand in for one.
 *
 * The "maintainer may act for any agent" arm is load-bearing for routes whose
 * body names the agent to act FOR (the CI park lifecycle routes
 * `cipark` / `cireserve` / `cirepair`): the requested agent is authorized by
 * the QUEUE binding — the row's hand-out marker `<agentName>@<generation>`
 * that next-task wrote — not by comparing the body against the actor. A
 * maintainer bearer that sends no `x-agent-name` header resolves its actor to
 * the literal placeholder "agent", so a body/actor comparison would reject
 * every well-formed request from a maintainer acting for a named agent.
 *
 * A bound worker credential keeps STRICT equality: it may act only for its
 * own agent, and a spoof is refused here (403); the semantics are pinned in
 * `src/lib/auth.test.ts`. Note that the three CI park routes are
 * MAINTAINER-tier (they are absent from `WORKER_ALLOWLIST`), so a worker-tier
 * credential is refused by the route tier before this gate runs — there this
 * helper is defense in depth, not the reachable gate.
 *
 * Returns an error `NextResponse` when denied, or `null` when allowed. Token
 * values are never included in the response.
 */
export async function enforceWorkerAgentScope(
  auth: AuthorizedRequest,
  targetAgent: string,
): Promise<NextResponse<{ error: string }> | null> {
  if (!auth.authorized) return null;
  if (auth.type !== "bearer" || auth.tier !== "worker") return null;

  const bound = auth.agentName;
  if (!bound) {
    await recordWorkerScopeDenial(auth, targetAgent);
    return errorResponse(UNBOUND_WORKER_MESSAGE, 403);
  }
  if (bound !== targetAgent) {
    await recordWorkerScopeDenial(auth, targetAgent);
    return errorResponse(
      `Worker token is bound to agent "${bound}" and may not act for "${targetAgent}"`,
      403,
    );
  }
  return null;
}
