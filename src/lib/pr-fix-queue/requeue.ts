import { createHash } from "node:crypto";
import { PrFixLane } from "@/types";
import { surfacePrFixRequeued } from "../pr-fix-surfacing";
import { resolveIngestionClaimant } from "../pr-fix-ownership";
import { type PrFixQueueClient } from "./client";
import { normalizeQueueRepo, prFixHandedOutAtCurrentGeneration } from "./shared";
import { rebaseExecutorClaimantExclusion } from "./lane-admission";
import { type RequeuePrFixInput } from "./inputs";
import { linkedIssueEscalationClassified, releaseLaneFromParentClass } from "./escalation-lane";
import { freshAttemptGeneration } from "./handout";
import { classifyPrFixAttemptWriter } from "./attempt-writer";

/**
 * Opaque fingerprint of the hand-out state a writer-death confirmation refusal
 * named: generation, dispatch stamp, and the exact hand-out/receipt/ack arrays.
 * The confirm-then-retry echoes it, so a release can only ever act on the state
 * the operator actually saw. Digest only — raw receipt tokens are never exposed.
 */
export function prFixHandoutSnapshotToken(row: {
  generation: number;
  dispatchedGeneration: number | null;
  handoutReceipts: string[];
  agentHandouts: string[];
  handoutAcks: string[];
  handoutAckTimes: string[];
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        generation: row.generation,
        dispatchedGeneration: row.dispatchedGeneration,
        handoutReceipts: row.handoutReceipts,
        agentHandouts: row.agentHandouts,
        handoutAcks: row.handoutAcks,
        handoutAckTimes: row.handoutAckTimes,
      }),
    )
    .digest("hex");
}

/**
 * The writer-death confirmation refusal; carries the snapshot fingerprint the
 * confirm retry must echo. The requeue route surfaces it as the structured
 * `confirmSnapshot` response field.
 */
export class PrFixRequeueConfirmationRequiredError extends Error {
  readonly snapshotToken: string;

  constructor(message: string, snapshotToken: string) {
    super(message);
    this.name = "PrFixRequeueConfirmationRequiredError";
    this.snapshotToken = snapshotToken;
  }
}

/**
 * Return a BLOCKED pr-fix item to QUEUED with its attempt counter reset, so
 * the loop works it again without needing a hand-pushed commit to retrigger.
 *
 * Accepts `FIXED` items too — the FIXED tombstone is untrusted when the PR
 * head didn't move, and the previously-recommended `mark_pr_fix status=blocked
 * → requeue_pr_fix` two-call recovery required lying about the state. A single
 * honest requeue is preferable (#940).
 *
 * Refuses if the upstream PR is already merged or closed — consistent with
 * `classify_pr_lifecycle` treating those as nothing-left-to-fix. The caller
 * passes `isPrMergedOrClosed` (computed upstream) so this stays a pure db op.
 */
export async function requeuePrFixItem(client: PrFixQueueClient, rawInput: RequeuePrFixInput) {
  const input: RequeuePrFixInput = { ...rawInput, repo: normalizeQueueRepo(rawInput.repo) };
  if (input.isPrMergedOrClosed) {
    throw new Error("Cannot requeue: upstream PR is merged or closed");
  }
  if (input.isRepoArchived) {
    throw new Error("Cannot requeue: repository is archived");
  }

  const item = await client.$transaction(async (tx) => {
    const existing = await tx.prFixQueueItem.findUnique({ where: { repo_pr: { repo: input.repo, pr: input.pr } } });
    if (!existing) return null;
    // Requeue acts on BLOCKED (a human decision), PARKED (bounded exhaustion
    // or an operational failure, #1218) and FIXED (recovery from a no-progress
    // tombstone, #940). STALE is rejected because the upstream PR is gone.
    //
    // #1840: a QUEUED row whose CURRENT generation was handed out and never
    // settled — the stale acknowledged hand-out shape — is operator-releasable
    // too: the release mints a FRESH generation, so the item becomes
    // dispatchable to an eligible worker again instead of waiting on an
    // acknowledgement that never settles. A QUEUED row that was never handed
    // out stays refused (it needs no release, and releasing it would consume
    // an attempt for work that was never dispatched), and so does one whose
    // stamp names an OLDER generation — that stamp died with its generation.
    const handedOutAtCurrentGeneration = prFixHandedOutAtCurrentGeneration(existing);
    if (
      existing.status !== "BLOCKED" &&
      existing.status !== "PARKED" &&
      existing.status !== "FIXED" &&
      !handedOutAtCurrentGeneration
    ) {
      throw new Error(
        existing.status === "QUEUED"
          ? existing.dispatchedGeneration == null
            ? "Cannot requeue: item is QUEUED and was never handed out; it needs no release"
            : `Cannot requeue: item is QUEUED and its dispatch stamp names generation ${existing.dispatchedGeneration}, not the current ${existing.generation}; the stamp died with its generation and needs no release`
          : `Cannot requeue: item is ${existing.status}, not BLOCKED, PARKED, or FIXED`,
      );
    }
    // The hand-out records the release will clear, read once and pinned into
    // the CAS below (#1840 review round 3).
    const handoutReceipts: string[] = Array.isArray(existing.handoutReceipts) ? existing.handoutReceipts : [];
    const agentHandouts: string[] = Array.isArray(existing.agentHandouts) ? existing.agentHandouts : [];
    const handoutAcks: string[] = Array.isArray(existing.handoutAcks) ? existing.handoutAcks : [];
    const handoutAckTimes: string[] = Array.isArray(existing.handoutAckTimes) ? existing.handoutAckTimes : [];
    // #1840 review round 3: releasing a handed-out generation is an operator
    // escape hatch, not a proven-safe transition. Dispatch cannot establish the
    // CURRENT receipt writer's settlement from the run ledger: `tasks/report`
    // stamps a run with the attempt identity `(item, generation)` after
    // checking only repo/PR and the issued generation range — never the agent,
    // the hand-out token, or a successful settlement — and a same-generation
    // release/reclaim (#1256, #1340) rotates in a fresh receipt on that same
    // generation. So an aged report from a former holder reads as evidence
    // about a generation, not about the writer holding the acknowledgement
    // right now. The release therefore requires the operator's explicit
    // confirmation that the hand-out's writer is gone; without it the call
    // changes nothing.
    const handoutSnapshot = {
      generation: existing.generation,
      dispatchedGeneration: existing.dispatchedGeneration,
      handoutReceipts,
      agentHandouts,
      handoutAcks,
      handoutAckTimes,
    };
    if (handedOutAtCurrentGeneration && !input.confirmWriterDead) {
      const holders = agentHandouts.length > 0 ? ` held by ${agentHandouts.join(", ")}` : "";
      throw new PrFixRequeueConfirmationRequiredError(
        `Cannot requeue: generation ${existing.generation} was handed out${holders}; releasing a handed-out generation requires explicit confirmation that its writer is dead — send confirmWriterDead: true`,
        prFixHandoutSnapshotToken(handoutSnapshot),
      );
    }
    // The CAS below pins only the arrays THIS request read; the echoed snapshot
    // binds the release to the hand-out state the operator confirmed, so a prompt
    // that outlived a receipt rotation can never release the new holder.
    if (handedOutAtCurrentGeneration && input.snapshotToken) {
      const current = prFixHandoutSnapshotToken(handoutSnapshot);
      if (input.snapshotToken !== current) {
        throw new PrFixRequeueConfirmationRequiredError(
          `Cannot requeue: the item's hand-out changed since the confirmation prompt named it; confirm the current holders again to release generation ${existing.generation}`,
          current,
        );
      }
    }
    // The attempt-scoped classifier stays as an ADVISORY floor under the
    // confirmation: a `live` attempt (a stamped run with no finish stamp) has
    // a writer still executing, and a `settling` attempt's terminal report may
    // still be resolving (`tasks/report` persists the run before it settles
    // the row) — either would have its later report fenced out as a stale
    // generation, losing a real outcome. Both are refused even with
    // confirmation, because confirmation about a dead writer cannot make an
    // observed live/settling run dead. A `readError` unknown is refused too —
    // an unreadable ledger is retryable, not evidence.
    if (handedOutAtCurrentGeneration) {
      const writer = await classifyPrFixAttemptWriter(tx, {
        itemId: existing.id,
        generation: existing.generation,
        headSha: existing.headSha ?? null,
        attemptHeadSha: existing.attemptHeadSha ?? null,
      });
      if (writer.readError) {
        throw new Error(
          `Cannot requeue: generation ${existing.generation}'s run ledger could not be read; retry the release`,
        );
      }
      if (writer.state === "live") {
        throw new Error(
          `Cannot requeue: generation ${existing.generation} has a live writer${
            writer.runId ? ` (run ${writer.runId})` : ""
          }; releasing now would fence that worker's report out as a stale generation`,
        );
      }
      if (writer.state === "settling") {
        throw new Error(
          `Cannot requeue: generation ${existing.generation}'s report may still be settling${
            writer.runId ? ` (run ${writer.runId} finished inside the settlement grace)` : ""
          }; retry after the settlement grace elapses`,
        );
      }
    }
    const reopenedFrom = existing.status;
    // #1503: an operator requeue returns the work to the dispatchable loop,
    // never to a lane the authoritative classification excludes. A row whose
    // linked issue is escalation-classified (including one parked/BLOCKED as
    // NEEDS_HUMAN — the human decision is done, the lane is not) re-enters at
    // ESCALATED; an ESCALATED row keeps its lane; everything else resets to
    // NORMAL exactly as before.
    // #1503 review, tri-state: an "UNKNOWN" parent (lookup failed) keeps the
    // row's EXISTING lane — no silent demotion to NORMAL on an unreadable
    // parent, and no unverified raise either; the hand-out gate re-reads at
    // issuance.
    const requeueEscalation = await linkedIssueEscalationClassified(tx, input.repo, existing.issue);
    const requeueLane: PrFixLane = releaseLaneFromParentClass(requeueEscalation, existing.lane);
    // #1569: requeue recovery for a row whose ORIGINAL CLAIMANT never
    // resolved — re-resolve from the authoritative records inside the same
    // transaction. Only computed while the claimant is still NULL; a
    // recorded claimant is never re-derived, refreshed, or transferred.
    // #1615: on a non-REBASE item the rebase-executor pool is not claimant
    // evidence (same rule as enqueue), so a requeue of a poison-free row
    // cannot re-propagate a rebase-executor claimant onto it.
    const requeueClaimantPatch =
      existing.claimant == null
        ? await resolveIngestionClaimant(
            tx,
            input.repo,
            existing.issue,
            existing.author,
            undefined,
            rebaseExecutorClaimantExclusion(existing.type),
            // #1844: correlate the durable work-record fallback to this row's PR.
            { repo: input.repo, number: input.pr },
          )
        : null;
    // #1569: the re-resolved claimant rides its OWN write, pinned on
    // `claimant IS NULL`, not the requeue payload — so a concurrent operator
    // stamp or issuance backfill in the gap cannot be overwritten or cleared
    // here, and only a RESOLVED value is ever recorded (an unresolved
    // observation leaves the source NULL rather than churning the row).
    if (requeueClaimantPatch !== null && requeueClaimantPatch.state === "resolved") {
      await tx.prFixQueueItem.updateMany({
        where: { id: existing.id, claimant: null },
        data: { claimant: requeueClaimantPatch.claimant, claimantSource: requeueClaimantPatch.source },
      });
    }
    // Requeue hands the PR back to the worker loop as a fresh attempt —
    // bump the generation in the same update so consumers see a new work
    // identity rather than one they may already have deduplicated (#1044).
    // It is an operator reset, so the attempt count starts over (#1103).
    // Baseline the attempt from the last observed head: a null baseline
    // made the guard fall back to the mutable headSha, which the next sync
    // overwrites with the worker's own push (#1074, #1104).
    const reviewConflictRouting =
      existing.type === "REVIEW_FEEDBACK" && existing.conflictState === "CONFLICTING";
    const releaseData = {
      status: "QUEUED",
      lane: requeueLane,
      // The operator release clears the BLOCKED/PARKED classification (#1218).
      outcome: null,
      decisionDetail: null,
      // #1253: the operator reset also clears the recovery bookkeeping —
      // the stale-disposition flag, the disposition audit stamp, and the
      // reactivation cooldown.
      staleDisposition: false,
      disposedAt: null,
      disposedEvidence: null,
      recoveryAppliedAt: null,
      // #1900: the operator reset releases the hold; its origin record
      // dies with it.
      blockedOrigin: null,
      ...freshAttemptGeneration(),
      fixAttempts: 1,
      // Operator reset: the consecutive-stagnation budget restarts too (#1543).
      stagnationCount: 0,
      attemptHeadSha: existing.headSha ?? null,
      // A fresh operator requeue must not carry post-dispatch evidence
      // recorded for a prior attempt (#1119), nor hand-out records that
      // would suppress the item's re-dispatch (#1133). The operator reset
      // also clears the stale-hand-out reclaim budget (#1211) — unlike an
      // automatic reclaim, which deliberately counts toward it.
      postDispatchEvidenceKeys: [],
      agentHandouts: [],
      externalWaitBy: null, // #1430: the wait this generation recorded died with these hand-out records
      handoutAcks: [],
      handoutAckTimes: [],
      handoutReceipts: [],
      handoutReclaims: 0,
      // #1840: releasing a handed-out generation ends that hand-out; the
      // dispatch stamp is released with it by `freshAttemptGeneration()`
      // (#1864), so the fresh generation is undispatched until a worker picks
      // it up.
      // #1953: a review row under a live conflict marker is requeued onto the
      // mechanical REBASE lane in the SAME write — keeping it REVIEW_FEEDBACK
      // let a fast poll re-dispatch review work on the same conflicting head
      // (recovery row 9 holds budget-exhausted parks, and this requeue was
      // the only previous escape). The marker columns stay exactly as the
      // last verified conflict observation recorded them — the requeue does
      // not verify the remote head — and the operator reset above already
      // zeroes stagnationCount, giving the mechanical lane a fresh bounded
      // budget. reason/feedback/claimant are never written here, so the
      // review work stays on the row. The stale transferred-episode marker
      // dies with the routing: a superseded episode's marker must not
      // swallow the routed row's OWN rebase refusal via the duplicate gate
      // (rebase-transfer.ts), the same rationale as the #1865 settlement
      // write.
      ...(reviewConflictRouting
        ? {
            type: "REBASE" as const,
            rebaseEpisodeTransferred: false,
            rebaseEpisodeTransferredAt: null,
          }
        : {}),
    };
    // #1840: the release of a QUEUED handed-out row is pinned on the
    // generation, the dispatch stamp AND the exact hand-out arrays it read, so
    // a concurrent reclaim, settlement, hand-out or same-generation receipt
    // rotation that lands in the read→write gap no-ops the release instead of
    // clobbering the row it just moved. The array pins are what keep a freshly
    // rotated same-generation writer (a release/reclaim mints a new receipt on
    // the SAME generation, #1256) out of reach: the release can only clear the
    // hand-out records the operator confirmed dead. The other statuses keep the
    // historical unconditional write.
    const updated = handedOutAtCurrentGeneration
      ? await (async () => {
          const { count } = await tx.prFixQueueItem.updateMany({
            where: {
              id: existing.id,
              generation: existing.generation,
              status: "QUEUED",
              dispatchedGeneration: existing.generation,
              handoutReceipts: { equals: handoutReceipts },
              agentHandouts: { equals: agentHandouts },
              handoutAcks: { equals: handoutAcks },
              handoutAckTimes: { equals: handoutAckTimes },
            },
            data: releaseData,
          });
          if (count !== 1) return null;
          return tx.prFixQueueItem.findUnique({ where: { id: existing.id } });
        })()
      : await tx.prFixQueueItem.update({
          where: { id: existing.id },
          data: releaseData,
        });
    if (!updated) {
      throw new Error("Cannot requeue: the item changed while the release was in flight; retry");
    }
    await tx.prFixHistory.create({
      data: {
        itemId: updated.id,
        action: "requeue",
        status: "QUEUED",
        lane: updated.lane,
        note:
          (input.note ? `${input.note} (reopened from ${reopenedFrom})` : `operator requeue from ${reopenedFrom}`) +
          (reopenedFrom === "FIXED"
            ? " — #940 recovery"
            : reopenedFrom === "PARKED"
              ? " — operator release of a parked item"
              : reopenedFrom === "QUEUED"
                ? ` — operator release of the generation ${existing.generation} hand-out${
                    agentHandouts.length > 0 ? ` (${agentHandouts.join(", ")})` : ""
                  }, writer death explicitly confirmed (#1840)`
                : "") +
          (reviewConflictRouting
            ? " — routed onto the mechanical REBASE lane (live conflict marker, #1953)"
            : ""),
      },
    });
    return updated;
  });
  if (item) {
    // Best-effort cleanup: drop the needs-human label and fold the existing marker
    // comment into a concise requeued/active notice. Never blocks the requeue.
    await surfacePrFixRequeued(input.repo, input.pr, input.note ?? undefined).catch((error) => {
      console.error(`pr-fix-queue requeue cleanup error for ${input.repo}#${input.pr}:`, error);
    });
  }
  return item;
}
