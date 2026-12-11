import { type PrFixQueueClient } from "./client";
import { attemptHeadAdvanced } from "./external-wait";

/**
 * Writer state of ONE queue attempt, derived from ATTEMPT-SPECIFIC evidence
 * only (#1840).
 *
 * - `settled` — the attempt's execution ended: a run row stamped with the
 *   attempt identity `(item, generation)` exists and is finished. The attempt
 *   reported; it is not writing to the PR any more.
 * - `live` — a run row for the same attempt identity exists and is NOT
 *   finished: a writer is still executing on that attempt.
 * - `unknown` — no attempt-scoped run evidence: the attempt's state cannot be
 *   established (it may still be running, or its run rows may have been
 *   pruned). Fail CLOSED: an unknown writer is never treated as settled.
 *
 * The AGENT-WIDE activity probe (#1419) is deliberately NOT consulted here:
 * "this agent worked on something else recently" says nothing about whether
 * THIS attempt ended, and using it as proof of attempt liveness let a busy
 * worker pin a settled generation forever (#1840).
 */
export type PrFixAttemptWriterState = "settled" | "live" | "unknown";

export interface PrFixAttemptWriterEvidence {
  state: PrFixAttemptWriterState;
  /** The attempt-scoped run row that decided the state (audit only). */
  runId: string | null;
  /** When the attempt's execution ended (`settled` only). */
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
 * Fail CLOSED: an absent run surface, an unreadable ledger, or a row without
 * a finish stamp yields `unknown`, which every caller treats as "a writer may
 * still be running" and therefore never reclaims.
 */
export async function classifyPrFixAttemptWriter(
  client: PrFixQueueClient,
  params: {
    itemId: string;
    generation: number;
    headSha?: string | null;
    attemptHeadSha?: string | null;
  },
): Promise<PrFixAttemptWriterEvidence> {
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
    const finished = await client.agentRun.findFirst({
      where: { prFixQueueItemId: params.itemId, prFixGeneration: params.generation },
      select: { id: true, finishedAt: true },
    });
    if (finished && finished.finishedAt != null) {
      return {
        state: "settled",
        runId: finished.id ?? null,
        finishedAt: new Date(finished.finishedAt),
        published,
      };
    }
    return unknown;
  } catch (error) {
    console.warn(
      `[pr-fix-queue] attempt writer classification failed for ${params.itemId} generation ${params.generation}; treating the attempt as unknown:`,
      error instanceof Error ? error.message : error,
    );
    return unknown;
  }
}
