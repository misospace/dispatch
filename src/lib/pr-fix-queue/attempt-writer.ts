import { type PrFixQueueClient } from "./client";
import { attemptHeadAdvanced } from "./external-wait";
import { githubCallBudgetMs } from "../github-auth";

/**
 * Writer state of ONE queue attempt, derived from ATTEMPT-SPECIFIC evidence
 * only (#1840). This is generation-level telemetry: it answers what the
 * latest run stamped with `(item, generation)` did, NOT which receipt that
 * run belonged to — `tasks/report` verifies the stamped pair's repo/PR and
 * generation range, never the agent or hand-out token. It is therefore
 * ADVISORY: it gates the operator release against observed-live and
 * observed-settling attempts, and it must never authorize clearing a
 * hand-out automatically. Automatic release of an acknowledged hand-out
 * waits on settlement evidence tied to the CURRENT receipt (#1840).
 *
 * - `settled` — the attempt's execution ended AND its queue settlement is no
 *   longer expected to land from that request: a run row stamped with the
 *   attempt identity `(item, generation)` exists, is finished, and finished
 *   past the settlement grace. The latest stamped run reported; its request
 *   has left its bounded settlement window.
 * - `settling` — a run row stamped with the attempt identity exists and is
 *   finished, but the run is inside the settlement grace: `tasks/report`
 *   persists the run BEFORE it settles the queue row, so the report's
 *   terminal outcome may still be resolving. Releasing the hand-out inside
 *   that window would fence the in-flight settlement out as stale, so a
 *   settling attempt keeps its generation.
 * - `live` — a run row for the same attempt identity exists and is NOT
 *   finished: a writer is still executing on that attempt. Defensive floor
 *   only: `tasks/report` stamps the attempt identity on the run row it creates
 *   at report time (already finished), so no current writer produces an
 *   unfinished stamped row and a worker still executing reads as `unknown`.
 * - `unknown` — no attempt-scoped run evidence: the attempt's state cannot be
 *   established (the writer may still be running without having reported yet,
 *   or its run rows may have been pruned). Fail CLOSED: an unknown writer is
 *   never treated as settled; only the operator's explicit dead-writer
 *   confirmation releases it (#1840).
 *
 * The AGENT-WIDE activity probe (#1419) is deliberately NOT consulted here:
 * "this agent worked on something else recently" says nothing about whether
 * THIS attempt ended, and using it as proof of attempt liveness let a busy
 * worker pin a settled generation forever (#1840).
 */
export type PrFixAttemptWriterState = "settled" | "settling" | "live" | "unknown";

/**
 * #1840 review: the settlement grace. The worst-case forge chain of
 * `resolvePrFixFromAgentReport` (merge-state check + bounded re-decision head
 * fetches + surface writes + transfer head re-checks) is six budgeted calls;
 * eight keeps the grace above the bound as the chain grows. Derived from
 * `githubCallBudgetMs()` so it tracks `DISPATCH_GITHUB_TIMEOUT_MS` like the
 * other bounded-silence premises (#1347).
 */
export const SETTLEMENT_GRACE_FORGE_CALLS = 8;

export function prFixSettlementGraceMs(): number {
  return SETTLEMENT_GRACE_FORGE_CALLS * githubCallBudgetMs();
}

export interface PrFixAttemptWriterEvidence {
  state: PrFixAttemptWriterState;
  /**
   * True only when `unknown` came from an UNREADABLE ledger rather than absent
   * evidence. Both never authorize the automatic recovery, but an operator
   * release distinguishes them: absent evidence is the escape hatch (the
   * operator knows the worker is dead), a transient read error is retryable
   * and must not release a possibly-live attempt.
   */
  readError?: boolean;
  /** The attempt-scoped run row that decided the state (audit only). */
  runId: string | null;
  /** When the attempt's execution ended (`settled`/`settling`). */
  finishedAt: Date | null;
  /**
   * Whether the attempt's PUBLICATION landed: the observed head advanced past
   * the attempt's immutable baseline (`attemptHeadSha`). Audit context only —
   * a moved head proves that SOMETHING was published, never that this
   * attempt is finished, so it never decides the state on its own.
   */
  published: boolean;
}

/**
 * Classify the writer state of one attempt from the durable run ledger.
 *
 * The ledger rows are the ones `tasks/report` stamps with the attempt token
 * it was issued (`prFixQueueItemId` + `prFixGeneration`, #1183) — the
 * existing lifecycle contract, so no new table and no new writer is needed.
 *
 * Fail CLOSED: an absent run surface or an unreadable ledger yields `unknown`,
 * and an unfinished stamped row yields `live` — every caller treats both as
 * "a writer may still be running" and therefore never reclaims. A finished
 * run inside the settlement grace yields `settling` for the same reason: its
 * report's queue settlement may still be resolving.
 */
export async function classifyPrFixAttemptWriter(
  client: PrFixQueueClient,
  params: {
    itemId: string;
    generation: number;
    headSha?: string | null;
    attemptHeadSha?: string | null;
    /** Evaluation instant for the settlement grace (default: now). */
    now?: Date;
  },
): Promise<PrFixAttemptWriterEvidence> {
  const now = params.now ?? new Date();
  const published = attemptHeadAdvanced(params.headSha ?? null, params.attemptHeadSha ?? null);
  const unknown: PrFixAttemptWriterEvidence = { state: "unknown", runId: null, finishedAt: null, published };
  // An absent surface (legacy/test client) proves nothing: fail closed.
  if (typeof client.agentRun?.findFirst !== "function") return unknown;
  try {
    // A run that has not finished is a live writer, whatever else the ledger
    // holds for this attempt.
    const live = await client.agentRun.findFirst({
      where: {
        prFixQueueItemId: params.itemId,
        prFixGeneration: params.generation,
        finishedAt: null,
      },
      select: { id: true, finishedAt: true },
    });
    if (live) {
      return { state: "live", runId: live.id ?? null, finishedAt: null, published };
    }
    // The LATEST finished run governs the grace: a retry's settlement is the
    // authoritative one, and an aged earlier report must not hide a later one
    // that is still resolving.
    const finished = await client.agentRun.findFirst({
      where: { prFixQueueItemId: params.itemId, prFixGeneration: params.generation },
      orderBy: { finishedAt: "desc" },
      select: { id: true, finishedAt: true },
    });
    if (finished && finished.finishedAt != null) {
      const finishedAt = new Date(finished.finishedAt);
      if (now.getTime() < finishedAt.getTime() + prFixSettlementGraceMs()) {
        return { state: "settling", runId: finished.id ?? null, finishedAt, published };
      }
      return {
        state: "settled",
        runId: finished.id ?? null,
        finishedAt,
        published,
      };
    }
    return unknown;
  } catch (error) {
    console.warn(
      `[pr-fix-queue] attempt writer classification failed for ${params.itemId} generation ${params.generation}; treating the attempt as unknown:`,
      error instanceof Error ? error.message : error,
    );
    return { ...unknown, readError: true };
  }
}
