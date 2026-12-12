import { fetchPullRequestState } from "../github-prs";
import { type PrFixQueueClient } from "./client";
import { hasActionablePostDispatchEvidence, listDurablePostDispatchEntries } from "./evidence";
import { attemptHeadAdvanced, maxPrFixStagnation } from "./external-wait";
import { freshAttemptGeneration, parseAgentHandoutToken } from "./handout";
import { classifyPrFixAttemptWriter, type PrFixAttemptWriterEvidence } from "./attempt-writer";

/**
 * Bounded scan size for the settled-generation recovery (#1840). The scan is
 * item-driven (it reads queue rows, not a repo list), so it is bounded by
 * rows read per page and pages per pass.
 */
const DEFAULT_RECOVERY_BATCH_SIZE = 50;
const DEFAULT_RECOVERY_MAX_PAGES = 20;

export interface SettledRecoveryOptions {
  now?: Date;
  batchSize?: number;
  maxPages?: number;
  /**
   * PR-state probe: true when the PR is merged or closed, false when it is
   * open, null when the state cannot be determined. A null defers the row.
   */
  isPrMergedOrClosed?: (repo: string, pr: number) => Promise<boolean | null>;
  /** Actionability decision over the recorded post-dispatch evidence. */
  hasActionableEvidence?: (entries: string[], repo: string, pr: number) => Promise<boolean>;
  /** Writer classification (attempt-scoped evidence). */
  classifyWriter?: (item: any) => Promise<PrFixAttemptWriterEvidence>;
}

export interface SettledRecoveryReport {
  /** Rows read by the bounded scan. */
  examined: number;
  /** Generations reopened as a fresh attempt. */
  recovered: number;
  /** Rows whose attempt still has a live writer. */
  skippedLiveWriter: number;
  /** Rows whose attempt reported but whose settlement may still be resolving. */
  skippedSettling: number;
  /** Rows whose attempt state could not be established (fail closed). */
  skippedUnknownWriter: number;
  /** Rows with no new actionable evidence since the hand-out. */
  skippedNoActionableEvidence: number;
  /** Rows whose PR is merged/closed (or whose state is unknown). */
  skippedClosed: number;
  /** Rows that are not in the stale acknowledged hand-out shape. */
  skippedNotAcknowledged: number;
  /** Rows whose pinned write missed because the row moved in the gap. */
  skippedContended: number;
  errors: Array<{ itemId: string; error: string }>;
}

/**
 * Best-effort PR-state probe: true when the PR is merged or closed, false
 * when it is open, null when the state cannot be determined (fetch error or
 * unknown shape). A null defers the row — a possibly-closed PR is never
 * reopened.
 */
async function defaultIsPrMergedOrClosed(repo: string, pr: number): Promise<boolean | null> {
  try {
    const state = await fetchPullRequestState(repo, pr);
    if (state.mergedAt != null) return true;
    if (state.state === "closed") return true;
    if (state.state === "open") return false;
    return null;
  } catch (error) {
    console.warn(`[pr-fix-queue] PR state check failed for ${repo}#${pr}:`, error instanceof Error ? error.message : error);
    return null;
  }
}

/**
 * Recover PR-fix generations that are SETTLED but still held by a stale
 * acknowledged hand-out (#1840).
 *
 * The incident: a worker acknowledged the hand-out it was issued, published
 * its work, and its attempt ended — but the queue row stayed `QUEUED` at that
 * generation with the acknowledgement pinned on it. The acknowledgement keeps
 * the generation authoritative, the worker that holds it is skipped for
 * re-hand (`agentAlreadyHanded`), and the reclaim ladder refuses the row
 * because the acknowledging agent is busy elsewhere. The item is stranded:
 * new actionable evidence (a moved head, a new review) is recorded on the row
 * and never addressed, and no worker ever picks the item up again.
 *
 * The recovery opens ONE fresh generation for such a row, which makes it
 * dispatchable to an eligible worker again. It is deliberately narrow:
 *
 * - the row must be `QUEUED` with its CURRENT generation handed out and
 *   acknowledged (the stale acknowledged hand-out shape);
 * - the attempt must be SETTLED by ATTEMPT-SPECIFIC evidence (a finished run
 *   row stamped with the attempt identity, past the settlement grace). A live
 *   writer, a report still settling, or an unknown writer is never reclaimed —
 *   the busy agent's unrelated activity is not evidence about this attempt
 *   either way;
 * - the PR must still be open (a merged/closed PR is the terminal reap's
 *   job);
 * - NEW actionable evidence must justify the reopen. Without it there is
 *   nothing to re-run, and the row is left exactly as it is.
 *
 * The write is a compare-and-swap pinned on the row's generation, status and
 * hand-out state, so a concurrent settlement, hand-out, ack or reclaim that
 * lands in the read→write gap no-ops the reopen instead of clobbering it.
 */
export async function recoverSettledAcknowledgedPrFixGenerations(
  client: PrFixQueueClient,
  options: SettledRecoveryOptions = {},
): Promise<SettledRecoveryReport> {
  const now = options.now ?? new Date();
  const batchSize = options.batchSize ?? DEFAULT_RECOVERY_BATCH_SIZE;
  const maxPages = options.maxPages ?? DEFAULT_RECOVERY_MAX_PAGES;
  const probe = options.isPrMergedOrClosed ?? defaultIsPrMergedOrClosed;
  const actionable = options.hasActionableEvidence ?? hasActionablePostDispatchEvidence;
  const classify =
    options.classifyWriter ??
    ((item: any) =>
      classifyPrFixAttemptWriter(client, {
        itemId: item.id,
        generation: item.generation,
        headSha: item.headSha ?? null,
        attemptHeadSha: item.attemptHeadSha ?? null,
        now,
      }));

  const report: SettledRecoveryReport = {
    examined: 0,
    recovered: 0,
    skippedLiveWriter: 0,
    skippedSettling: 0,
    skippedUnknownWriter: 0,
    skippedNoActionableEvidence: 0,
    skippedClosed: 0,
    skippedNotAcknowledged: 0,
    skippedContended: 0,
    errors: [],
  };

  let cursorId: string | undefined = undefined;
  for (let page = 0; page < maxPages; page++) {
    const candidates = await client.prFixQueueItem.findMany({
      where: { status: "QUEUED", dispatchedGeneration: { not: null } },
      take: batchSize,
      orderBy: { dispatchedAt: "asc" },
      ...(cursorId ? { cursor: { id: cursorId }, skip: 1 } : {}),
    });
    if (candidates.length === 0) break;
    report.examined += candidates.length;

    for (const item of candidates) {
      try {
        const generation = item.generation;
        // The stale acknowledged hand-out shape: the CURRENT generation is
        // handed out and acknowledged. A row stamped for an older generation
        // is not this shape (its stamp died with its generation).
        if (typeof generation !== "number" || item.dispatchedGeneration !== generation) {
          report.skippedNotAcknowledged++;
          continue;
        }
        const acks: string[] = Array.isArray(item.handoutAcks) ? item.handoutAcks : [];
        const ackedHere = acks.some((entry) => {
          const parsed = parseAgentHandoutToken(entry);
          return parsed !== null && parsed.generation === generation;
        });
        if (!ackedHere) {
          report.skippedNotAcknowledged++;
          continue;
        }

        // Attempt-scoped writer state. A live writer keeps the generation; an
        // unknown writer keeps it too (fail closed). A settling attempt keeps
        // it as well: its report may still be resolving, and reopening now
        // would fence that settlement out as stale.
        const writer = await classify(item);
        if (writer.state === "live") {
          report.skippedLiveWriter++;
          continue;
        }
        if (writer.state === "settling") {
          report.skippedSettling++;
          continue;
        }
        if (writer.state !== "settled") {
          report.skippedUnknownWriter++;
          continue;
        }

        // A merged/closed PR is terminal; the stale reap owns that transition.
        const merged = await probe(item.repo, item.pr);
        if (merged !== false) {
          report.skippedClosed++;
          continue;
        }

        // New actionable evidence must justify the reopen: without it the
        // attempt has nothing left to do and the row stays as it is.
        const durable = await listDurablePostDispatchEntries(client, item);
        const entries = Array.from(new Set([...(item.postDispatchEvidenceKeys ?? []), ...durable]));
        if (entries.length === 0 || !(await actionable(entries, item.repo, item.pr))) {
          report.skippedNoActionableEvidence++;
          continue;
        }

        const reopened = await reopenAsFreshGeneration(client, item, generation, now);
        if (reopened) report.recovered++;
        else report.skippedContended++;
      } catch (error) {
        report.errors.push({
          itemId: item?.id ?? "unknown",
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    cursorId = candidates[candidates.length - 1].id;
    if (candidates.length < batchSize) break;
  }

  return report;
}

/**
 * The reopen write: one fresh generation, with the stale hand-out state
 * released. Compare-and-swap pinned on the generation, status and the exact
 * hand-out arrays the decision was made on, so a concurrent hand-out, ack,
 * settlement or reclaim that lands in the read→write gap no-ops this write.
 */
async function reopenAsFreshGeneration(
  client: PrFixQueueClient,
  item: any,
  generation: number,
  now: Date,
): Promise<boolean> {
  const acks: string[] = Array.isArray(item.handoutAcks) ? item.handoutAcks : [];
  const ackTimes: string[] = Array.isArray(item.handoutAckTimes) ? item.handoutAckTimes : [];
  const receipts: string[] = Array.isArray(item.handoutReceipts) ? item.handoutReceipts : [];
  const handouts: string[] = Array.isArray(item.agentHandouts) ? item.agentHandouts : [];
  // The consumed attempt proved progress only when the observed head advanced
  // past its immutable baseline (#1543); otherwise it consumes one unit of the
  // consecutive-stagnation budget, and an exhausted budget parks instead of
  // re-running a worker that keeps pushing nothing (#1218).
  const progressed = attemptHeadAdvanced(item.headSha, item.attemptHeadSha ?? item.headSha);
  const nextStagnation = progressed ? 0 : (item.stagnationCount ?? 0) + 1;
  const capped = nextStagnation >= maxPrFixStagnation();
  const data: Record<string, unknown> = capped
    ? {
        status: "PARKED",
        outcome: "no_progress",
        decisionDetail: null,
        stagnationCount: nextStagnation,
        disposedAt: now,
        disposedEvidence: null,
        staleDisposition: true,
        postDispatchEvidenceKeys: [],
        agentHandouts: [],
        externalWaitBy: null,
        handoutAcks: [],
        handoutAckTimes: [],
        handoutReceipts: [],
        dispatchedGeneration: null,
        dispatchedAt: null,
        attemptEvidenceWatermark: null,
      }
    : {
        status: "QUEUED",
        outcome: null,
        decisionDetail: null,
        ...freshAttemptGeneration(),
        fixAttempts: { increment: 1 },
        stagnationCount: nextStagnation,
        // The fresh attempt is baselined at the head observed NOW, so the
        // next attempt's progress is measured against it (#1074, #1104).
        attemptHeadSha: item.headSha ?? item.attemptHeadSha ?? null,
        staleDisposition: false,
        disposedAt: null,
        disposedEvidence: null,
        postDispatchEvidenceKeys: [],
        agentHandouts: [],
        externalWaitBy: null,
        handoutAcks: [],
        handoutAckTimes: [],
        handoutReceipts: [],
        dispatchedGeneration: null,
        dispatchedAt: null,
      };

  const { count } = await client.$transaction(async (tx) => {
    const result = await tx.prFixQueueItem.updateMany({
      where: {
        id: item.id,
        generation,
        status: "QUEUED",
        dispatchedGeneration: generation,
        handoutAcks: { equals: acks },
        handoutAckTimes: { equals: ackTimes },
        handoutReceipts: { equals: receipts },
        agentHandouts: { equals: handouts },
      },
      data,
    });
    if (result.count === 1) {
      await tx.prFixHistory.create({
        data: {
          itemId: item.id,
          action: "reclaim",
          status: data.status,
          lane: item.lane,
          outcome: capped ? "no_progress" : null,
          note: capped
            ? `Settled acknowledged generation ${generation} had new actionable evidence, but the stagnation budget is exhausted at ${nextStagnation} consecutive attempts with no head advancement (PR_FIX_MAX_STAGNATION=${maxPrFixStagnation()}); parked (#1840, #1543).`
            : `Settled acknowledged generation ${generation} recovered: the attempt ended and new actionable evidence arrived; reopened as generation ${generation + 1} (#1840).`,
        },
      });
    }
    return result;
  });
  return count === 1;
}
