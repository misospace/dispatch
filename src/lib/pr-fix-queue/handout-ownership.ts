import { ownershipAuthorizesHandout, prFixOwnershipEvidence, claimantIsHumanOwned, type PrFixOwnershipEvidence, resolveIngestionClaimant } from "../pr-fix-ownership";
import { parseStoredExternalWait } from "../pr-fix-external-wait";
import { normalizePrFixType } from "@/types";
import { rebaseExecutorAgentNames, rebaseExecutorClaimantExclusion } from "./lane-admission";
import { type PrFixQueueClient } from "./client";
import { normalizeQueueRepo } from "./shared";
import { freshAttemptGeneration, parseAgentHandoutToken, parseHandoutReceipt } from "./handout";
import { wakeCooldownWaitAfterClaimantChange } from "./external-wait";

// ─── PR-fix ownership enforcement (#1569) ──────────────────────────────────
/**
 * Rollout mode for the #1569 ownership gate at issuance.
 *
 * The AUTHORIZATION is mode-independent: a row whose ownership is unresolved
 * ("missing", "ambiguous", or a legacy row with no recorded claimant) is
 * REFUSED to every automatic hand-out path (next-task, including unfiltered
 * and REBASE dispatches) in EVERY mode. The issue's rule is absolute —
 * missing or ambiguous ownership never authorizes an automatic hand-out — so
 * no rollout mode may hand an unresolved row out. The mode selects the
 * side effects around that refusal, never the refusal itself:
 * - "enforce" (DEFAULT): refuse; the issuance-side lazy backfill runs (a
 *   resolved claimant is written back, so legacy rows self-heal on first
 *   contact); the refusal is logged.
 * - "audit": refuse exactly like "enforce"; the refusal is logged with an
 *   AUDIT marker so an operator can enumerate the rows that still need a
 *   claimant. Migration window for operators — it observes the unresolved
 *   population, it does not dispatch it.
  * - "off": refuse exactly like "enforce"; the issuance-side lazy backfill
  *   does NOT run, so Dispatch performs no issuance-side write on the row.
  *   Recovery is then entirely operator-driven (re-ingestion, operator
  *   requeue, or `POST /api/pr-fix-queue/claimant` stamp/clear/transfer).
  *   Ingestion-side capture — the claimant columns and the provenance they
  *   record — keeps running, and a negotiated poll still receives the evidence
  *   object.
 *
 * Unresolved rows are NOT silently stranded: outside "off", the gate first
 * attempts a lazy re-resolution from the authoritative records (live Lease,
 * issue agent/owner labels, PR author) and backfills a resolved claimant
 * before deciding — that lazy pass is the bulk recovery path for rows
 * created before this contract. Operator recovery for the rest:
 * `POST /api/pr-fix-queue/claimant` or an operator requeue (which
 * re-resolves). Invalid values run "enforce" (fail closed).
 */
export type PrFixOwnershipMode = "off" | "audit" | "enforce";

export function prFixOwnershipMode(env: NodeJS.ProcessEnv = process.env): PrFixOwnershipMode {
  const raw = (env.DISPATCH_PR_FIX_OWNERSHIP_MODE ?? "").trim().toLowerCase();
  if (raw === "off" || raw === "audit") return raw;
  return "enforce";
}

/**
 * #1615: the operator-declared PR-fix worker identity space — the agent
 * names a PR-fix claimant may carry for the row to remain auto-offerable.
 * Comma or whitespace separated, case-insensitive, duplicates collapse.
 *
 * Fail-open by design (deliberately unlike the rebase lane's pool): an
 * unset or empty value leaves the set empty, classification is unavailable,
 * and NO claimant is ever refused for being outside it — the pre-#1615
 * behavior. Declaring the space is the operator's opt-in to the #1615
 * withholds, because an incomplete list would silently strand items whose
 * claimant is a real connector missing from it.
 */
export function prFixWorkerAgentIdentitySet(
  env: NodeJS.ProcessEnv = process.env,
): ReadonlySet<string> {
  const raw = env.DISPATCH_PR_FIX_AGENTS ?? "";
  return new Set(
    raw
      .split(/[\s,]+/)
      .map((name) => name.trim().toLowerCase())
      .filter(Boolean),
  );
}

/** The row fields the ownership gate reads (subset of a queue row). */
export type PrFixOwnershipRow = {
  id?: string;
  repo: string;
  pr: number;
  generation?: number;
  lane?: string | null;
  issue?: number | null;
  author?: string | null;
  claimant?: string | null;
  claimantSource?: string | null;
  /**
   * #1615: the row's DISPATCHED lane (`attemptType`, falling back to `type`
   * — the same derivation the rebase gate and settlement key on). The
   * rebase-executor claimant arm applies only to a known non-REBASE value;
   * an absent value skips the arm (fail-open for a legacy row shape).
   */
  fixType?: string | null;
};

/**
 * The refusal classes of the ownership gate. `null` on an eligible row;
 * otherwise the arm that refused:
 * - "unresolved" — missing/ambiguous/legacy ownership (#1569);
 * - "human-owned" — a label/author-sourced claimant outside the declared
 *   PR-fix worker identity space (#1615 Part A);
 * - "rebase-executor-claimant" — a rebase-executor claimant on a non-REBASE
 *   item (#1615 Part B): the rebase executor is not a fix-work owner.
 */
export type PrFixOwnershipRefusal = "unresolved" | "human-owned" | "rebase-executor-claimant" | null;

/**
 * The ownership arm of the hand-out gate (#1569). Applies to EVERY
 * dispatchable candidate — NORMAL, ESCALATED, unfiltered, and REBASE alike:
 * the REBASE exemption (#1327) exempts the LANE-classification column, never
 * the ownership evidence. Returns the versioned evidence regardless of
 * decision so the caller can ship it on a granted hand-out and log it on a
 * refusal.
 *
 * Fail closed: unresolved ownership ("missing"/"ambiguous"/"legacy") never
 * authorizes an automatic hand-out, in ANY rollout mode (#1569's rule is
 * absolute). The mode selects the side effects around the refusal — the
 * "audit" log marker and the issuance-side lazy backfill that "off"
 * disables — never the decision itself. The unfiltered operator poll (#1046)
 * is NOT an exemption for ownership: it is still an automatic hand-out, and
 * an operator who means to dispatch an unresolved row stamps it explicitly
 * (recovery endpoint), which is the auditable act.
 *
 * #1615 adds two REFUSAL arms for RESOLVED claimants that no connector can
 * own, both operator-config-derived (Dispatch never invents identity lists):
 * - "human-owned" — a label/PR-author-sourced claimant outside the declared
 *   PR-fix worker identity space (`DISPATCH_PR_FIX_AGENTS`; the arm is inert
 *   while that space is undeclared). The item stays QUEUED as the human's
 *   queue entry instead of being offered, declined, and park-looped.
 * - "rebase-executor-claimant" — a claimant in the rebase-executor pool
 *   (`DISPATCH_REBASE_AGENTS`) on an item whose non-empty dispatched lane
 *   does not normalize to REBASE (any other value, known type or not).
 *   Resolution keeps the pool off new rows (see `ClaimantResolutionOptions`);
 *   this arm stops an already-recorded poison claimant from re-entering the
 *   decline loop. #1701: a dual-role pool member (`DISPATCH_REBASE_DUAL_ROLE_AGENTS`)
 *   is not a dedicated executor — `rebaseExecutorAgentNames` subtracts it, so
 *   its recorded claimant is ownable here and at resolution.
 * Both arms refuse in EVERY rollout mode, exactly like the unresolved arm.
 */
export function evaluatePrFixHandoutOwnership(
  row: PrFixOwnershipRow,
  mode: PrFixOwnershipMode = prFixOwnershipMode(),
  /**
   * #1615: the declared PR-fix worker identity space. Defaults from
   * `DISPATCH_PR_FIX_AGENTS`; an empty set disables the human-owned arm.
   */
  workerAgents: ReadonlySet<string> = prFixWorkerAgentIdentitySet(),
  /**
   * #1980: internal re-evaluations (the claimant-write fence check) pass
   * `quiet` so the expected previous-pair refusal does not emit a
   * next-task refusal log (or an AUDIT marker) from an unrelated route.
   */
  options: { quiet?: boolean } = {},
): { decision: "eligible" | "refuse"; evidence: PrFixOwnershipEvidence; refusal: PrFixOwnershipRefusal } {
  const logInfo = options.quiet ? () => undefined : console.info;
  const evidence = prFixOwnershipEvidence(row);
  if (ownershipAuthorizesHandout(evidence)) {
    // #1615 Part A: a RESOLVED claimant can still be un-ownable — a human's
    // board claim (agent/owner label) or PR authorship that names nobody in
    // the declared worker identity space. The row belongs to that human;
    // offering it only burns attempt budget on offers no connector may
    // accept. Refused like an unresolved row: no stamp, no hand-out, no
    // attempt.
    if (claimantIsHumanOwned(evidence, workerAgents)) {
      const logFields = {
        repoFullName: row.repo,
        pullRequestNumber: row.pr,
        generation: row.generation ?? null,
        claimant: evidence.originalClaimant,
        ownershipProvenance: evidence.provenance,
      };
      if (mode === "audit") {
        logInfo("[next-task-pr-fix] AUDIT: refusing PR-fix hand-out with HUMAN-OWNED claimant (#1615)", logFields);
      } else {
        logInfo("[next-task-pr-fix] refusing PR-fix hand-out with HUMAN-OWNED claimant (#1615)", logFields);
      }
      return { decision: "refuse", evidence, refusal: "human-owned" };
    }
    // #1615 Part B (recorded rows): a rebase-executor claimant on a
    // non-REBASE item is structurally un-routable — every fix connector
    // declines the lane-mismatched identity. Resolution keeps the pool off
    // new rows; this arm stops an already-recorded poison claimant from
    // re-entering the decline loop.
    if (
      typeof row.fixType === "string" &&
      row.fixType.trim() !== "" &&
      normalizePrFixType(row.fixType) !== "REBASE" &&
      rebaseExecutorAgentNames().has((evidence.originalClaimant ?? "").trim().toLowerCase())
    ) {
      const logFields = {
        repoFullName: row.repo,
        pullRequestNumber: row.pr,
        generation: row.generation ?? null,
        claimant: evidence.originalClaimant,
        ownershipProvenance: evidence.provenance,
        dispatchedLane: normalizePrFixType(row.fixType),
      };
      if (mode === "audit") {
        logInfo("[next-task-pr-fix] AUDIT: refusing PR-fix hand-out with a REBASE-EXECUTOR claimant on a non-REBASE item (#1615)", logFields);
      } else {
        logInfo("[next-task-pr-fix] refusing PR-fix hand-out with a REBASE-EXECUTOR claimant on a non-REBASE item (#1615)", logFields);
      }
      return { decision: "refuse", evidence, refusal: "rebase-executor-claimant" };
    }
    return { decision: "eligible", evidence, refusal: null };
  }
  // #1569: NO mode hands an unresolved row out. "audit" keeps its
  // migration-window observability (a distinguishable log marker), "off"
  // keeps its no-issuance-write posture — both still refuse.
  const logFields = {
    repoFullName: row.repo,
    pullRequestNumber: row.pr,
    generation: row.generation ?? null,
    ownershipProvenance: evidence.provenance,
  };
  if (mode === "audit") {
    logInfo("[next-task-pr-fix] AUDIT: refusing PR-fix hand-out with UNRESOLVED ownership (#1569)", logFields);
  } else {
    logInfo("[next-task-pr-fix] refusing PR-fix hand-out with UNRESOLVED ownership (#1569)", logFields);
  }
  return { decision: "refuse", evidence, refusal: "unresolved" };
}

/**
 * Lazy claimant resolution at the issuance boundary (#1569): a row whose
 * claimant is unresolved is re-resolved from the authoritative records
 * (live Lease / single agent label / single owner label / PR author). A
 * resolved value is backfilled with a conditional write pinned on
 * `claimant IS NULL` — it can never overwrite a recorded claimant, and a
 * concurrent backfill is idempotent (same conditional shape). An
 * unresolved row records NOTHING here (repeated issuance polls must not
 * churn writes); the failure state is persisted by ingestion.
 * Returns the row's effective claimant pair after the attempt (the input
 * value when one was already recorded, else the freshly resolved one).
 * When the conditional write loses a concurrent race (a sibling backfill or
 * the operator stamp persisted first), the persisted claimant is re-read and
 * echoed — a rejected local resolution is never reported as effective — and
 * a failed re-read resolves to nothing (fail closed).
 */
export async function backfillPrFixClaimant(
  client: PrFixQueueClient,
  row: {
    id: string;
    repo: string;
    /**
     * #1844: the row's PR number, when the caller has it — the durable
     * work-record fallback correlates its evidence to THIS PR, so the
     * issuance-side backfill passes the candidate's real identity.
     */
    pr?: number | null;
    issue?: number | null;
    author?: string | null;
    claimant?: string | null;
    claimantSource?: string | null;
    /**
     * #1615: the row's dispatched lane (`attemptType ?? type`). On a known
     * non-REBASE value, the rebase-executor pool is excluded as claimant
     * evidence — a rebase executor is not a fix-work owner, so its name
     * (agent label or a live lease) falls through to the next source
     * instead of propagating an un-routable claimant onto the row.
     */
    fixType?: string | null;
  },
): Promise<{ claimant: string | null; claimantSource: string | null }> {
  if (typeof row.claimant === "string" && row.claimant.trim() !== "") {
    // Already recorded: no facts read, no write. The row's OWN provenance is
    // echoed, so a caller deriving evidence from this return value can never
    // report a recorded lease/operator/agent claimant as "legacy".
    return { claimant: row.claimant, claimantSource: row.claimantSource ?? null };
  }
  // #1615: on a known non-REBASE item the rebase-executor pool is not
  // claimant evidence. An unknown/absent lane value skips the exclusion
  // (fail-open for a legacy row shape — the gate re-decides at issuance).
  const resolution = await resolveIngestionClaimant(
    client,
    row.repo,
    row.issue ?? null,
    row.author,
    new Date(),
    rebaseExecutorClaimantExclusion(row.fixType),
    // #1844: correlate the durable work-record fallback to this row's PR.
    typeof row.pr === "number" ? { repo: row.repo, number: row.pr } : null,
  );
  if (resolution.state !== "resolved") return { claimant: null, claimantSource: null };
  try {
    // The audit entry is written in the same transaction as the claimant
    // change: an unaudited backfill would be invisible to every
    // history-based proof (the legacy-wait fence included), so a
    // claimant set here must never land without its witness. A caller
    // already inside a transaction passes a tx client, which has no
    // `$transaction` of its own — write on it directly so the outer
    // transaction still groups the two writes atomically.
    const writeBackfill = async (tx: PrFixQueueClient) => {
      const result = await tx.prFixQueueItem.updateMany({
        where: { id: row.id, claimant: null },
        data: { claimant: resolution.claimant, claimantSource: resolution.source },
      });
      if (result.count === 1) {
        await tx.prFixHistory.create({
          data: {
            itemId: row.id,
            action: "mark",
            note: `#1569 claimant backfill: (unset) -> ${resolution.claimant} (provenance "${resolution.source}").`,
          },
        });
      }
      return result;
    };
    const { count } = typeof client.$transaction === "function" ? await client.$transaction(writeBackfill) : await writeBackfill(client);
    if (count === 1) {
      console.info(`[pr-fix-queue] backfilled PR-fix claimant ${resolution.claimant} via ${resolution.source} (${row.repo} ${row.id}) (#1569)`);
      return { claimant: resolution.claimant, claimantSource: resolution.source };
    }
    // Lost the write race: a concurrent writer (operator stamp, sibling
    // backfill) recorded a claimant between this read and the conditional
    // write. The locally resolved identity was REJECTED — it is not persisted,
    // so it must never be returned as the row's effective claimant (the caller
    // would authorize and transport an identity the row does not carry).
    console.info(`[pr-fix-queue] claimant backfill lost the write race for ${row.repo}/${row.id} (#1569); echoing the persisted claimant`);
  } catch (error) {
    // Best-effort: a failed backfill leaves the row unresolved for THIS
    // poll (the gate refuses); the next poll or ingestion retries.
    console.warn(
      `[pr-fix-queue] claimant backfill failed for ${row.repo}/${row.id} (#1569):`,
      error instanceof Error ? error.message : error,
    );
  }
  // Either the write lost the race or failed outright: the only claimant this
  // caller may report is one actually persisted on the row. A failed re-read
  // resolves to nothing — fail closed, the gate refuses an unresolved row.
  try {
    const persisted = await client.prFixQueueItem.findUnique({
      where: { id: row.id },
      select: { claimant: true, claimantSource: true },
    });
    return {
      claimant: persisted?.claimant ?? null,
      claimantSource: persisted?.claimantSource ?? null,
    };
  } catch (error) {
    console.warn(
      `[pr-fix-queue] claimant re-read failed for ${row.repo}/${row.id} (#1569):`,
      error instanceof Error ? error.message : error,
    );
    return { claimant: null, claimantSource: null };
  }
}

/** A live dispatch at the row's current generation: a hand-out, receipt, or
 * ack naming this generation, or a dispatch stamp on it. Stale-generation
 * entries are inert and never make a row live. */
function hasLiveDispatch(row: any): boolean {
  if (typeof row.dispatchedGeneration === "number" && row.dispatchedGeneration === row.generation) return true;
  const entries = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
  if (entries(row.agentHandouts).some((entry) => parseAgentHandoutToken(entry)?.generation === row.generation)) return true;
  if (entries(row.handoutAcks).some((entry) => parseAgentHandoutToken(entry)?.generation === row.generation)) return true;
  if (entries(row.handoutReceipts).some((entry) => parseHandoutReceipt(entry)?.generation === row.generation)) return true;
  return false;
}

/** The claimant pair a claimant-write audit note overrode, parsed from the
 * exact notes `setPrFixClaimant` / `mutatePrFixClaimant` write. A stamp
 * lands only on a NULL claimant, so its previous pair is always NULL. */
export function parseClaimantWriteNote(note: unknown): { previousClaimant: string | null; previousSource: string | null } | null {
  if (typeof note !== "string") return null;
  if (/^#1569 (?:operator claimant stamp|claimant backfill): \(unset\) ->/.test(note)) return { previousClaimant: null, previousSource: null };
  const match = /^#1695 operator claimant (?:transfer|clear): (.+) \(provenance "([^"]*)"\) ->/.exec(note);
  if (!match) return null;
  return {
    previousClaimant: match[1] === "(unset)" ? null : match[1],
    previousSource: match[2] === "none" ? null : match[2],
  };
}

/** The claimant pair a claimant-write audit note established, parsed from
 * the exact notes `setPrFixClaimant` / `mutatePrFixClaimant` write. A clear
 * establishes NULL; a claimant invalidation establishes NULL (it clears
 * only an `agent-label` pair). */
export function parseClaimantWriteNextPair(note: unknown): { claimant: string | null; claimantSource: string | null } | null {
  if (typeof note !== "string") return null;
  const stamp = /^#1569 (?:operator claimant stamp|claimant backfill): \(unset\) -> (.+) \(provenance "([^"]*)"\)\./.exec(note);
  if (stamp) return { claimant: stamp[1], claimantSource: stamp[2] === "none" ? null : stamp[2] };
  if (/^#1695 claimant invalidated:/.test(note)) return { claimant: null, claimantSource: null };
  if (/^#1695 operator claimant clear: (.+?) \(provenance "([^"]*)"\) -> \(unset\)\./.test(note)) return { claimant: null, claimantSource: null };
  const move = /^#1695 operator claimant transfer: (.+?) \(provenance "([^"]*)"\) -> (.+?) \(provenance "([^"]*)"\)\./.exec(note);
  if (!move) return null;
  return { claimant: move[3], claimantSource: move[4] !== "none" ? move[4] : null };
}

/** Whether a history note belongs to the claimant-write family whose
 * previous/next pairs the parsers above recover exactly. */
function isClaimantWriteNote(note: unknown): boolean {
  return typeof note === "string" &&
    (/^#1569 (?:operator claimant stamp|claimant backfill):/.test(note) || /^#1695 operator claimant (?:transfer|clear):/.test(note) || /^#1695 claimant invalidated:/.test(note));
}

/** Whether a history note audits a claimant-pair change in prose rather
 * than in the claimant-write family whose pairs the parsers above recover
 * exactly (rebase-transfer `Claimant transition:` notes and escalation
 * demotion `; claimant … -> …` tails). Such a note changes the pair the
 * history proof must account for, but its pairs are not parsed here. */
function isUnaccountedPairChangeNote(note: unknown): boolean {
  return typeof note === "string" &&
    (/Claimant transition:/.test(note) || /; claimant .* -> /.test(note));
}

/** Previous pair of a claimant-invalidation note (mirrors settlement.ts). */
function parseClaimantInvalidationPrevious(note: unknown): { claimant: string | null; claimantSource: string | null } | null {
  if (typeof note !== "string") return null;
  const match = /^#1695 claimant invalidated: agent\/(.+) is no longer on the issue's reconciled labels/.exec(note);
  return match ? { claimant: match[1], claimantSource: "agent-label" } : null;
}

/**
 * #1980 legacy recovery: waits written before the `ownershipRefusal` /
 * `staleDispatchRefusal` stamps existed carry neither marker, so
 * `wakeCooldownWaitAfterClaimantChange` alone would hold them until
 * `retryAt` even after a verified transfer. Reconstruct the claimant pair
 * in effect when the wait was written (`disposedAt`, stamped atomically
 * with the wait) from the durable claimant-write audit history: the next
 * pair of the last claimant write at or before that instant, or — when
 * none precedes it — the previous pair of the first claimant write after
 * it (no write intervened between the wait and that entry, so its
 * previous pair was in effect at the wait). Returns the refusal arm when
 * that pair refused the gate AND every pair the recorded history puts in
 * effect at or before the wait refused too — an eligible intervening pair
 * means a dispatch could have occurred during it and the wait may be a
 * genuine cooldown from that dispatch, so the proof fails closed. Any
 * unrecoverable claimant-write note, unreadable history surface, or
 * missing wait instant fails closed. Pair-changing prose notes from
 * writers outside the claimant-write family (rebase-transfer, escalation
 * demotion) are likewise unaccounted: one at or before the wait, or
 * intervening before the first post-wait claimant write when no pre-wait
 * anchor exists, fails the proof closed. The fence presents the earned marker
 * for forge-checkable kinds, whose wake re-verifies the live predicate,
 * and for `external_service` only when `requirePreWaitAnchor` holds the
 * proof on a claimant write at or before the wait — a proof resting
 * only on the first post-wait entry's previous pair is a witness, not a
 * record (see `fenceStaleRefusalsAfterClaimantWrite`).
 *
 * The first-witness fallback (`allowFirstWitness`, `external_service`
 * only) earns the marker when the anchored proof fails but the earliest
 * claimant-write entry in the complete history is the first entry after
 * the wait, no claimant write precedes the wait, its previous pair
 * refused, and the row carries no dispatch evidence at its current
 * generation at fence time. A hand-out requires an eligible pair, so a
 * pair refused since ingestion with no intervening claimant write could
 * not have dispatched; any eligible window leaves a pre-wait entry or
 * dispatch evidence, both of which fail this proof.
 */
export async function legacyWaitTimeRefusal(
  client: PrFixQueueClient,
  row: any,
  options: { includeTriggeringEntry?: boolean; requirePreWaitAnchor?: boolean; allowFirstWitness?: boolean; triggeringEntry?: { previousClaimant: string | null; previousSource: string | null } } = {},
): Promise<PrFixOwnershipRefusal> {
  if (!client.prFixHistory?.findMany) return null;
  if (row.disposedAt == null) return null;
  const waitMs = new Date(row.disposedAt).getTime();
  if (Number.isNaN(waitMs)) return null;
  const gateRow = (claimant: string | null, claimantSource: string | null): PrFixOwnershipRow => ({
    id: row.id, repo: row.repo, pr: row.pr, generation: row.generation, lane: row.lane ?? null,
    issue: row.issue ?? null, author: row.author ?? null, claimant, claimantSource,
    fixType: row.attemptType ?? row.type ?? null,
  });
  try {
    // The proof needs EVERY claimant pair the history puts in effect at or
    // before the wait: a bound can cut off an eligible dispatch window on
    // an old, busy row and wrongly wake a genuine cooldown, or push the
    // first post-wait write past the scan and strand a real recovery. The
    // read is therefore unbounded — a single item's history, as in
    // evidence.ts — and any unrecoverable entry fails closed.
    const entries = await client.prFixHistory.findMany({
      where: { itemId: row.id },
      orderBy: [{ at: "asc" }, { id: "asc" }],
    });
    if (!Array.isArray(entries)) return null;
    // First-witness fallback: the earliest claimant-write entry in the
    // complete history is itself the first post-wait witness, and no
    // dispatch evidence survives at the current generation. An unparseable
    // claimant-write note anywhere fails the fallback closed here; the
    // normal proof below fails closed on the same history.
    if (options.allowFirstWitness) {
      // `at` defaults to `now()` and `id` is a cuid, so two entries in the
      // same millisecond order ambiguously under (at, id): a prose
      // transition sharing the first claimant write's timestamp must fail
      // the fallback closed even when it sorts after that write.
      let firstClaimantWriteAt: number | null = null;
      for (const entry of entries) {
        const atMs = new Date(entry?.at).getTime();
        if (!Number.isNaN(atMs) && isClaimantWriteNote(entry?.note)) { firstClaimantWriteAt = atMs; break; }
      }
      let firstClaimantWrite: { atMs: number; previousPair: { claimant: string | null; claimantSource: string | null } } | null = null;
      let preWaitClaimantWrites = 0;
      let firstWitnessFailed = false;
      for (const entry of entries) {
        const atMs = new Date(entry?.at).getTime();
        if (Number.isNaN(atMs)) { firstWitnessFailed = true; break; }
        // Pair-changing writers outside the claimant-write family
        // (rebase-transfer, escalation demotion) audit their change in
        // prose notes, not parseable claimant-write notes: any such entry
        // before the witness means the pair history is not fully recorded
        // here, so the fallback fails closed instead of assuming refusal.
        if ((!firstClaimantWrite || atMs === firstClaimantWriteAt) && isUnaccountedPairChangeNote(entry?.note)) {
          firstWitnessFailed = true;
          break;
        }
        if (!isClaimantWriteNote(entry?.note)) continue;
        const previousNote = parseClaimantWriteNote(entry.note);
        const invalidatedNote = previousNote ? null : parseClaimantInvalidationPrevious(entry.note);
        if (!previousNote && !invalidatedNote) { firstWitnessFailed = true; break; }
        if (!firstClaimantWrite) {
          // The witness note must record BOTH pairs exactly: a previous
          // pair with an unrecoverable next pair is not a witness.
          if (!parseClaimantWriteNextPair(entry.note)) { firstWitnessFailed = true; break; }
          firstClaimantWrite = {
            atMs,
            previousPair: previousNote
              ? { claimant: previousNote.previousClaimant, claimantSource: previousNote.previousSource }
              : { claimant: invalidatedNote!.claimant, claimantSource: invalidatedNote!.claimantSource },
          };
        }
        if (atMs <= waitMs) preWaitClaimantWrites += 1;
      }
      if (!firstWitnessFailed && firstClaimantWrite && preWaitClaimantWrites === 0 && firstClaimantWrite.atMs > waitMs && !hasLiveDispatch(row)) {
        const decision = evaluatePrFixHandoutOwnership(gateRow(firstClaimantWrite.previousPair.claimant, firstClaimantWrite.previousPair.claimantSource), undefined, undefined, { quiet: true });
        if (decision.decision === "refuse") return decision.refusal;
      }
    }
    // The fence runs after the claimant write commits, so that write's own
    // audit entry is in the history. Its previous pair is the pre-write
    // pair, not proof of the wait-time pair (the wait may predate several
    // writes), so by default exclude exactly one entry matching the
    // write's previous pair and the row's current (next) pair — the latest
    // such entry, which is this write; an earlier identical write still
    // witnesses. The forge-checkable fallback passes
    // `includeTriggeringEntry` instead: for those kinds the wake
    // re-verifies the live predicate, so the triggering entry may serve
    // as the first post-wait witness when it is the only one.
    let excludedIndex = -1;
    if (!options.includeTriggeringEntry && options.triggeringEntry) {
      for (let i = entries.length - 1; i >= 0; i--) {
        // Only a post-wait entry is the triggering write's own audit row;
        // a pre-wait entry with the same pairs is a genuine witness that
        // its next pair was in effect at the wait and must not be dropped.
        if (!(entries[i]?.at instanceof Date) || entries[i].at.getTime() <= waitMs) continue;
        const prev = parseClaimantWriteNote(entries[i]?.note);
        const next = parseClaimantWriteNextPair(entries[i]?.note);
        if (prev && next && prev.previousClaimant === options.triggeringEntry.previousClaimant && prev.previousSource === options.triggeringEntry.previousSource &&
            next.claimant === (row.claimant ?? null) && next.claimantSource === (row.claimantSource ?? null)) {
          excludedIndex = i;
          break;
        }
      }
    }
    const preWaitPairs: Array<{ claimant: string | null; claimantSource: string | null }> = [];
    let preWaitNext: { claimant: string | null; claimantSource: string | null } | null = null;
    let postWaitPrevious: { claimant: string | null; claimantSource: string | null } | null = null;
    // Same-millisecond tie guard: a prose transition sharing the first
    // post-wait claimant write's `at` orders ambiguously against it, so
    // the witness cannot be trusted to precede the transition.
    let firstPostWaitClaimantWriteAt: number | null = null;
    for (let i = 0; i < entries.length; i++) {
      if (i === excludedIndex) continue;
      const atMs = new Date(entries[i]?.at).getTime();
      if (!Number.isNaN(atMs) && atMs > waitMs && isClaimantWriteNote(entries[i]?.note)) { firstPostWaitClaimantWriteAt = atMs; break; }
    }
    for (let index = 0; index < entries.length; index++) {
      if (index === excludedIndex) continue;
      const entry = entries[index];
      const atMs = new Date(entry?.at).getTime();
      if (Number.isNaN(atMs)) return null;
      // A pair-changing prose note (rebase-transfer, escalation demotion)
      // is unaccounted by the claimant-write parsers: at or before the
      // wait it may have put an eligible pair in effect that the recorded
      // pairs miss, and before the first post-wait claimant write it may
      // have changed the pair that write's previous pair reports. Fail
      // closed on either; a prose change after the witness is established
      // (or after a pre-wait anchor) cannot affect the wait-time proof.
      if (isUnaccountedPairChangeNote(entry?.note) && (atMs <= waitMs || (preWaitPairs.length === 0 && (postWaitPrevious === null || atMs === firstPostWaitClaimantWriteAt)))) return null;
      if (!isClaimantWriteNote(entry?.note)) continue;
      const previousNote = parseClaimantWriteNote(entry.note);
      const invalidatedNote = previousNote ? null : parseClaimantInvalidationPrevious(entry.note);
      if (!previousNote && !invalidatedNote) return null;
      const previousPair = previousNote
        ? { claimant: previousNote.previousClaimant, claimantSource: previousNote.previousSource }
        : { claimant: invalidatedNote!.claimant, claimantSource: invalidatedNote!.claimantSource };
      if (atMs <= waitMs) {
        const next = parseClaimantWriteNextPair(entry.note);
        if (!next) return null;
        preWaitPairs.push(previousPair, next);
        preWaitNext = next;
      } else if (!postWaitPrevious) {
        postWaitPrevious = previousPair;
      }
    }
    const pair = preWaitNext ?? postWaitPrevious;
    if (!pair) return null;
    // Wait-time refusal alone proves nothing: an eligible dispatch whose
    // pair was later replaced by a refused one records the same wait-time
    // pair as a mismatch wait. Require every pair the recorded history
    // puts in effect at or before the wait to refuse — an eligible
    // intervening pair means a dispatch could have occurred during it and
    // the wait may be a genuine cooldown from that dispatch. When no write
    // precedes the wait, the first post-wait entry's previous pair is the
    // wait-time pair and the only pair the history proves. Anything else
    // fails closed to `retryAt`.
    // `requirePreWaitAnchor` demands a claimant write at or before the
    // wait as the proof's anchor: a proof resting only on the first
    // post-wait entry's previous pair is a witness, not a record of what
    // was in effect when the wait was written. `external_service` uses
    // this form, because it has no live predicate to re-verify at wake.
    if (options.requirePreWaitAnchor && preWaitPairs.length === 0) return null;
    const proofPairs = preWaitPairs.length > 0 ? preWaitPairs : [pair];
    for (const proof of proofPairs) {
      const proofDecision = evaluatePrFixHandoutOwnership(gateRow(proof.claimant, proof.claimantSource), undefined, undefined, { quiet: true });
      if (proofDecision.decision !== "refuse") return null;
    }
    const decision = evaluatePrFixHandoutOwnership(gateRow(pair.claimant, pair.claimantSource), undefined, undefined, { quiet: true });
    return decision.decision === "refuse" ? decision.refusal : null;
  } catch {
    return null;
  }
}

const FENCE_HISTORY_MARKER = "fencing stale refusals from the previous generation";
const WAKE_HISTORY_MARKER = "waking the cooldown wait";

/** Wait kinds whose wake independently proves the dependency through a live
 * forge predicate (merged / closed / check_success). Only these kinds may
 * earn a synthesized `ownershipRefusal` marker from the legacy history
 * proof: the predicate is the authoritative check at wake, so the proof's
 * strength no longer decides whether a genuine cooldown is discarded. */
const FORGE_CHECKABLE_WAIT_KINDS: ReadonlySet<string> = new Set(["upstream_pr", "upstream_issue", "ci_check"]);

/** Whether a refuse→eligible claimant write is still waiting on a fence
 * that never landed (e.g. a transient fence-write failure after the
 * claimant commit). Durable: `PrFixHistory` is the witness, so a later
 * eligible→eligible transfer — which establishes no new flip — can still
 * complete the pending fence instead of reporting success and stranding
 * the row. Returns false when the surface is absent (no pending proof can
 * exist) or a landed fence/wake note bounds the scan; throws when a
 * present surface is unreadable, so the caller retries and reports a
 * retryable `fenceFailed` instead of masking an unrecovered fence. */
async function hasPendingFence(client: PrFixQueueClient, row: any): Promise<boolean> {
  if (!client.prFixHistory?.findMany) return false;
  const entries = await client.prFixHistory.findMany({ where: { itemId: row.id }, orderBy: { at: "desc" }, take: 50 });
  if (!Array.isArray(entries)) throw new Error("prFixHistory.findMany returned a non-array");
  const gateRow = (claimant: string | null, claimantSource: string | null): PrFixOwnershipRow => ({
    id: row.id, repo: row.repo, pr: row.pr, generation: row.generation, lane: row.lane ?? null,
    issue: row.issue ?? null, author: row.author ?? null, claimant, claimantSource,
    fixType: row.attemptType ?? row.type ?? null,
  });
  for (const entry of entries) {
    if (typeof entry?.note === "string" && (entry.note.includes(FENCE_HISTORY_MARKER) || entry.note.includes(WAKE_HISTORY_MARKER))) return false;
    const previous = parseClaimantWriteNote(entry?.note);
    if (previous && evaluatePrFixHandoutOwnership(gateRow(previous.previousClaimant, previous.previousSource), undefined, undefined, { quiet: true }).decision === "refuse") return true;
  }
  return false;
}

/**
 * #1980: after a successful operator claimant write, resolve a lane
 * mismatch the write removed, judged solely on the row's recorded claimant
 * pair (previous pair vs. re-read pair) through
 * `evaluatePrFixHandoutOwnership`.
 *
 * QUEUED row: a fresh attempt generation, pinned on status, generation,
 * the re-read claimant pair, and the exact dispatch arrays — so an
 * in-flight refusal carrying the old generation (including one that writes
 * after the claimant commit but before any wait existed) fails the
 * generation pin in `markPrFixItem` instead of stranding the now-eligible
 * claimant in a wait. A row with a LIVE dispatch at its current generation
 * is never fenced: the fence would clear the live worker's hand-out and
 * stamp and allow a successor while the original worker still runs; that
 * worker's settlement at the current generation is legitimate work, not a
 * stale refusal. A second claimant write landing between the evaluation
 * and the fence write misses the claimant-pair pin and no-ops. A fence
 * that failed after an earlier claimant write is recovered from the
 * durable claimant-write audit history (`hasPendingFence`), so a retry
 * completes it even when it establishes no new refuse→eligible flip.
 *
 * WAITING_EXTERNAL row: woken only through
 * `wakeCooldownWaitAfterClaimantChange`, which requires the wait to carry
 * the `ownershipRefusal` marker stamped at wait time (or the
 * `staleDispatchRefusal` marker for a claimant write that landed after the
 * wait's dispatch) and a `cooldown_recheck` trigger. A legacy wait written
 * before the stamps existed carries neither: for forge-checkable kinds the
 * fence reconstructs its wait-time claimant pair from the durable
 * claimant-write history (`legacyWaitTimeRefusal`) and wakes it only when
 * that pair refused the gate — an eligible wait-time pair, or an
 * unrecoverable history, is preserved exactly like a marked eligible
 * wait. The wake then re-verifies the live predicate (merged / closed /
 * check_success) before landing, so the history proof is safe there.
 * `external_service` names no forge-checkable dependency, so it earns
 * the synthesized marker only from an anchored proof: a claimant write
 * at or before the wait durably records every pair in effect then as
 * refused, which means no dispatch was possible and the wait is a
 * refusal artifact. When no such anchor exists, a first-witness proof
 * earns it instead: the earliest claimant-write entry is the first
 * entry after the wait, its previous pair refused, and no dispatch
 * evidence survives at the current generation — a pair refused since
 * ingestion with no intervening claimant write could not have
 * dispatched. A proof resting only on a later post-wait entry, or
 * carrying dispatch evidence, stays held until
 * `reactivateDueExternalWaits` at `retryAt`. The wake is keyed
 * on the marker and the current pair, not on this write's flip, so a
 * retry after a failed wake completes it. Every other wait — recorded
 * while the gate authorized the claimant pair, live-predicate,
 * `service_ready`, or legacy `external_service` failing both proofs —
 * is preserved until `retryAt`.
 * A superseding eligible→eligible write that no-ops the wake pin is
 * retried against the fresh pair, as on the QUEUED branch.
 * Only operator stamp/transfer writes run this fence; ingestion backfill
 * and escalation demotion re-resolve claimants on their own pinned paths
 * and leave a wait held until `retryAt`, where reactivation re-checks
 * eligibility at hand-out.
 * A failure here never rolls back the committed claimant mutation, but
 * the caller learns about it: `maybeFenceStaleRefusalsAfterClaimantWrite`
 * retries the fence on transient errors and reports `fenceFailed` when
 * the fence could not be completed, so the claimant route answers 503
 * and a retry can actually complete the pending fence.
 */
async function fenceStaleRefusalsAfterClaimantWrite(
  client: PrFixQueueClient,
  input: { repo: string; pr: number; previousClaimant: string | null; previousSource: string | null },
): Promise<void> {
    const repo = normalizeQueueRepo(input.repo);
    const readRow = () =>
      client.prFixQueueItem.findUnique({ where: { repo_pr: { repo, pr: input.pr } } });
    const initial = await readRow();
    if (!initial) return;
    if (initial.status === "WAITING_EXTERNAL") {
      const gateRow = (row: any, claimant: string | null, claimantSource: string | null): PrFixOwnershipRow => ({
        id: row.id,
        repo: row.repo,
        pr: row.pr,
        generation: row.generation,
        lane: row.lane ?? null,
        issue: row.issue ?? null,
        author: row.author ?? null,
        claimant,
        claimantSource,
        fixType: row.attemptType ?? row.type ?? null,
      });
      // Keyed on the current pair, not this write's flip: the wait's
      // marker is the provenance, and a retry after a failed wake (or a
      // flip completed by an earlier write) must be able to complete it.
      // Bounded retry, mirroring the QUEUED branch: a superseding
      // eligible→eligible write between the evaluation and the wake pin
      // no-ops the wake, but the current eligibility still stands. Retry
      // only when the claimant pair moved and the wait itself did not; an
      // unsatisfied live predicate or a preservation decision leaves the
      // pair unchanged and stops here.
      const baselineGeneration = initial.generation;
      const sameWaitState = (a: any, b: any): boolean =>
        JSON.stringify(a.externalWait ?? null) === JSON.stringify(b.externalWait ?? null) &&
        JSON.stringify(a.agentHandouts ?? []) === JSON.stringify(b.agentHandouts ?? []) &&
        JSON.stringify(a.handoutReceipts ?? []) === JSON.stringify(b.handoutReceipts ?? []) &&
        JSON.stringify(a.handoutAcks ?? []) === JSON.stringify(b.handoutAcks ?? []) &&
        JSON.stringify(a.handoutAckTimes ?? []) === JSON.stringify(b.handoutAckTimes ?? []) &&
        JSON.stringify(a.postDispatchEvidenceKeys ?? []) === JSON.stringify(b.postDispatchEvidenceKeys ?? []) &&
        (a.dispatchedGeneration ?? null) === (b.dispatchedGeneration ?? null) &&
        (a.dispatchedAt ?? null)?.toISOString?.() === (b.dispatchedAt ?? null)?.toISOString?.() &&
        (a.retryAt ?? null)?.toISOString?.() === (b.retryAt ?? null)?.toISOString?.();
      let row: any = initial;
      for (let attempt = 0; attempt < 3; attempt++) {
        if (row.status !== "WAITING_EXTERNAL" || row.generation !== baselineGeneration) return;
        if (evaluatePrFixHandoutOwnership(gateRow(row, row.claimant ?? null, row.claimantSource ?? null), undefined, undefined, { quiet: true }).decision !== "eligible") return;
        // Legacy waits predate the refusal stamps: reconstruct the
        // wait-time pair from claimant-write history and, when it
        // refused, present the wake with the marker that proof earns.
        // For forge-checkable kinds the wake's live predicate then
        // independently proves the dependency, so the history proof —
        // including the triggering write as first post-wait witness —
        // is safe, and the wake's pins still guard the write.
        // `external_service` has no live predicate to re-verify, so it
        // earns the marker only from an anchored proof: a claimant
        // write at or before the wait durably records every pair in
        // effect then as refused, which means no dispatch was possible
        // and the wait is a refusal artifact, not a service report from
        // a live dispatch. Failing that, the first-witness proof earns
        // it when the earliest claimant-write entry is the first entry
        // after the wait, its previous pair refused, and no dispatch
        // evidence survives at the current generation.
        let wakeRow: any = row;
        const storedWait = parseStoredExternalWait(row.externalWait);
        const isExternalService = storedWait?.kind === "external_service";
        if (storedWait && storedWait.trigger.kind === "cooldown_recheck" && !storedWait.ownershipRefusal && !storedWait.staleDispatchRefusal && (FORGE_CHECKABLE_WAIT_KINDS.has(storedWait.kind) || isExternalService)) {
          const triggeringEntry = { previousClaimant: input.previousClaimant, previousSource: input.previousSource };
          let legacyRefusal = await legacyWaitTimeRefusal(client, row, {
            triggeringEntry,
            ...(isExternalService ? { requirePreWaitAnchor: true } : {}),
          });
          // First-witness recovery for `external_service`: the witness
          // is found from the complete history, never the triggering
          // entry alone, and `includeTriggeringEntry` is never used for
          // this kind.
          if (!legacyRefusal && isExternalService) {
            legacyRefusal = await legacyWaitTimeRefusal(client, row, { triggeringEntry, requirePreWaitAnchor: true, allowFirstWitness: true });
          }
          // The triggering write may serve as the first post-wait witness
          // when it is the only one: the live predicate re-verifies the
          // dependency at wake. `external_service` never uses this
          // fallback, because it has no predicate to re-verify.
          if (!legacyRefusal && !isExternalService) {
            legacyRefusal = await legacyWaitTimeRefusal(client, row, { triggeringEntry, includeTriggeringEntry: true });
          }
          if (legacyRefusal) wakeRow = { ...row, externalWait: { ...storedWait, ownershipRefusal: legacyRefusal } };
        }
        if (await wakeCooldownWaitAfterClaimantChange(client, wakeRow)) return;
        const fresh = await readRow();
        if (!fresh || fresh.status !== "WAITING_EXTERNAL" || fresh.generation !== baselineGeneration || !sameWaitState(row, fresh)) return;
        if (fresh.claimant === row.claimant && fresh.claimantSource === row.claimantSource) return;
        row = fresh;
      }
      return;
    }
    if (initial.status !== "QUEUED" || hasLiveDispatch(initial)) return;
    // Direct flip for this write, or a fence left pending by an earlier
    // write whose fence failed — the latter is what makes a retry
    // (eligible→eligible) actually complete the recovery.
    const gateRowForDecision = (row: any, claimant: string | null, claimantSource: string | null): PrFixOwnershipRow => ({
      id: row.id, repo: row.repo, pr: row.pr, generation: row.generation, lane: row.lane ?? null,
      issue: row.issue ?? null, author: row.author ?? null, claimant, claimantSource,
      fixType: row.attemptType ?? row.type ?? null,
    });
    const directFlip =
      evaluatePrFixHandoutOwnership(gateRowForDecision(initial, input.previousClaimant, input.previousSource), undefined, undefined, { quiet: true }).decision === "refuse" &&
      evaluatePrFixHandoutOwnership(gateRowForDecision(initial, initial.claimant ?? null, initial.claimantSource ?? null), undefined, undefined, { quiet: true }).decision === "eligible";
    if (!directFlip && !(await hasPendingFence(client, initial))) return;
    // The fence targets the attempt generation the claimant write landed on:
    // a generation change means another writer already fenced this row.
    const baselineGeneration = initial.generation;
    const gateRow = (row: any, claimant: string | null, claimantSource: string | null): PrFixOwnershipRow => ({
      id: row.id,
      repo: row.repo,
      pr: row.pr,
      generation: row.generation,
      lane: row.lane ?? null,
      issue: row.issue ?? null,
      author: row.author ?? null,
      claimant,
      claimantSource,
      fixType: row.attemptType ?? row.type ?? null,
    });
    const sameDispatchState = (a: any, b: any): boolean =>
      JSON.stringify(a.agentHandouts ?? []) === JSON.stringify(b.agentHandouts ?? []) &&
      JSON.stringify(a.handoutReceipts ?? []) === JSON.stringify(b.handoutReceipts ?? []) &&
      JSON.stringify(a.handoutAcks ?? []) === JSON.stringify(b.handoutAcks ?? []) &&
      JSON.stringify(a.handoutAckTimes ?? []) === JSON.stringify(b.handoutAckTimes ?? []) &&
      JSON.stringify(a.postDispatchEvidenceKeys ?? []) === JSON.stringify(b.postDispatchEvidenceKeys ?? []) &&
      (a.dispatchedGeneration ?? null) === (b.dispatchedGeneration ?? null) &&
      (a.dispatchedAt ?? null)?.toISOString?.() === (b.dispatchedAt ?? null)?.toISOString?.();
    let row: any = initial;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (row.status !== "QUEUED" || row.generation !== baselineGeneration || hasLiveDispatch(row)) return;
      // A pending-fence recovery re-decides on current eligibility alone;
      // only a direct flip pins the decision on this write's previous pair.
      if (directFlip && evaluatePrFixHandoutOwnership(gateRow(row, input.previousClaimant, input.previousSource), undefined, undefined, { quiet: true }).decision !== "refuse") return;
      if (evaluatePrFixHandoutOwnership(gateRow(row, row.claimant ?? null, row.claimantSource ?? null), undefined, undefined, { quiet: true }).decision !== "eligible") return;
      let landed = false;
      await client.$transaction(async (tx) => {
        const { count } = await tx.prFixQueueItem.updateMany({
          where: {
            id: row.id,
            status: "QUEUED",
            generation: row.generation,
            claimant: row.claimant ?? null,
            claimantSource: row.claimantSource ?? null,
            agentHandouts: { equals: row.agentHandouts ?? [] },
            handoutReceipts: { equals: row.handoutReceipts ?? [] },
            handoutAcks: { equals: row.handoutAcks ?? [] },
            handoutAckTimes: { equals: row.handoutAckTimes ?? [] },
            postDispatchEvidenceKeys: { equals: row.postDispatchEvidenceKeys ?? [] },
            dispatchedGeneration: row.dispatchedGeneration ?? null,
            dispatchedAt: row.dispatchedAt ?? null,
          },
          data: { ...freshAttemptGeneration(), postDispatchEvidenceKeys: [], agentHandouts: [], handoutAcks: [], handoutAckTimes: [], handoutReceipts: [], attemptHeadSha: row.headSha ?? row.attemptHeadSha ?? null, outcome: null, decisionDetail: null },
        });
        if (count === 1) {
          await tx.prFixHistory.create({
            data: { itemId: row.id, action: "mark", status: "QUEUED", lane: row.lane ?? null, note: "Claimant write resolved the ownership lane mismatch; fencing stale refusals from the previous generation (#1980)." },
          });
          landed = true;
        }
      });
      if (landed) return;
      // Pin missed. Re-decide against the ORIGINAL previous pair only when
      // the claimant pair moved but dispatch state did not: a superseding
      // eligible→eligible transfer must not cancel the fence, but a hand-out
      // landing in the gap is live work and must not be wiped by a retry.
      const fresh = await readRow();
      if (!fresh || fresh.generation !== baselineGeneration || hasLiveDispatch(fresh) || !sameDispatchState(row, fresh)) return;
      if (fresh.claimant === row.claimant && fresh.claimantSource === row.claimantSource) return;
      row = fresh;
    }
}

/** Runs the fence, retrying transient failures. Returns whether a needed
 * fence/wake still could not be completed after the retries — the
 * claimant mutation stays committed, but the caller must report a
 * retryable failure instead of success. */
async function maybeFenceStaleRefusalsAfterClaimantWrite(
  client: PrFixQueueClient,
  input: { repo: string; pr: number; previousClaimant: string | null; previousSource: string | null },
): Promise<boolean> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await fenceStaleRefusalsAfterClaimantWrite(client, input);
      return false;
    } catch (error) {
      console.warn(
        `[pr-fix-queue] #1980 stale-refusal fence failed for ${input.repo} #${input.pr}:`,
        error instanceof Error ? error.message : error,
      );
      if (attempt === 2) return true;
    }
  }
  return true;
}

/**
 * Operator recovery (#1569): explicitly stamp the ORIGINAL CLAIMANT of a
 * PR-fix row. This is the auditable act that resolves "missing" and
 * "ambiguous" rows; provenance becomes "operator" and no ingestion path may
 * overwrite it. The claimant is a plain identity string (agent name or
 * login) — Dispatch never maps it to lanes or tiers.
 *
 * Preservation rule: an already-recorded claimant is NEVER transferred. The
 * write is a `claimant IS NULL` conditional update, and the successful stamp
 * plus its PrFixHistory note commit in ONE transaction — there is no window
 * where a stamped row exists without its audit row, and a concurrent
 * resolution can never be clobbered. A stamp that finds an existing
 * claimant is refused (`reason: "already_set"`), not silently applied.
 */
export async function setPrFixClaimant(
  client: PrFixQueueClient,
  input: { repo: string; pr: number; claimant: string },
): Promise<{ updated: boolean; reason?: "not_found" | "already_set"; fenceFailed?: boolean }> {
  const repo = normalizeQueueRepo(input.repo);
  const claimant = input.claimant.trim();
  if (claimant === "") return { updated: false, reason: "not_found" };
  const result = await client.$transaction(async (tx) => {
    const existing = await tx.prFixQueueItem.findUnique({
      where: { repo_pr: { repo, pr: input.pr } },
      select: { id: true },
    });
    if (!existing) return { updated: false, reason: "not_found" } as const;
    const { count } = await tx.prFixQueueItem.updateMany({
      where: { id: existing.id, claimant: null },
      data: { claimant, claimantSource: "operator" },
    });
    if (count !== 1) return { updated: false, reason: "already_set" } as const;
    await tx.prFixHistory.create({
      data: {
        itemId: existing.id,
        action: "mark",
        note: `#1569 operator claimant stamp: (unset) -> ${claimant} (provenance "operator").`,
      },
    });
    return { updated: true } as const;
  });
  if (result.updated) {
    // A stamp only lands on a NULL claimant, so the pre-write gate decision
    // is always refuse (unresolved); the fence fires only if the new
    // operator-sourced claimant is eligible (#1980).
    const fenceFailed = await maybeFenceStaleRefusalsAfterClaimantWrite(client, { ...input, previousClaimant: null, previousSource: null });
    if (fenceFailed) return { updated: true, fenceFailed: true };
  }
  return result;
}

export type PrFixClaimantMutationResult = {
  updated: boolean;
  previousClaimant: string | null;
  previousSource: string | null;
  reason?: "not_found" | "contended";
  /** The claimant write committed, but the #1980 stale-refusal fence
   * could not be completed after retries; a retry (transfer to the same
   * claimant, or a new transfer) recovers the pending fence from the
   * durable claimant-write history. */
  fenceFailed?: boolean;
};

async function mutatePrFixClaimant(
  client: PrFixQueueClient,
  input: { repo: string; pr: number; claimant: string | null },
): Promise<PrFixClaimantMutationResult> {
  const repo = normalizeQueueRepo(input.repo);
  const claimant = input.claimant?.trim() ?? null;
  return client.$transaction(async (tx) => {
    const existing = await tx.prFixQueueItem.findUnique({
      where: { repo_pr: { repo, pr: input.pr } },
      select: { id: true, claimant: true, claimantSource: true },
    });
    if (!existing) {
      return { updated: false, previousClaimant: null, previousSource: null, reason: "not_found" };
    }

    let observedClaimant: string | null = existing.claimant ?? null;
    let observedSource: string | null = existing.claimantSource ?? null;
    if (claimant === null && observedClaimant === null) {
      return { updated: true, previousClaimant: null, previousSource: observedSource };
    }
    for (let attempt = 0; attempt < 3; attempt++) {
      const { count } = await tx.prFixQueueItem.updateMany({
        // Pin the observed PAIR, not just the identity: a concurrent transfer
        // can keep the same claimant string while flipping provenance (e.g.
        // "agent-label" -> "operator"), and a predicate on the claimant alone
        // would clear that operator decision without ever taking the re-read
        // path — with an audit note claiming the stale provenance.
        where: { id: existing.id, claimant: observedClaimant, claimantSource: observedSource },
        data: claimant === null
          ? { claimant: null, claimantSource: null }
          : { claimant, claimantSource: "operator" },
      });
      if (count === 1) {
        if (claimant !== null || observedClaimant !== null) {
          const note = claimant === null
            ? `#1695 operator claimant clear: ${observedClaimant ?? "(unset)"} (provenance "${observedSource ?? "none"}") -> (unset).`
            : `#1695 operator claimant transfer: ${observedClaimant ?? "(unset)"} (provenance "${observedSource ?? "none"}") -> ${claimant} (provenance "operator").`;
          await tx.prFixHistory.create({ data: { itemId: existing.id, action: "mark", note } });
        }
        return { updated: true, previousClaimant: observedClaimant, previousSource: observedSource };
      }
      if (attempt < 2) {
        const fresh = await tx.prFixQueueItem.findUnique({
          where: { id: existing.id },
          select: { claimant: true, claimantSource: true },
        });
        if (!fresh) return { updated: false, previousClaimant: null, previousSource: null, reason: "not_found" };
        observedClaimant = fresh.claimant ?? null;
        observedSource = fresh.claimantSource ?? null;
      }
    }
    return { updated: false, previousClaimant: observedClaimant, previousSource: observedSource, reason: "contended" };
  });
}

/**
 * #1695: Operator clear/transfer re-observes after each lost conditional write.
 * A concurrent backfill only writes from NULL, and invalidation pins the stale
 * agent-label pair, so neither can overwrite an operator decision unseen. The
 * write is pinned on the observed claimant AND provenance pair — a concurrent
 * transfer that keeps the identity but changes provenance loses the pin and
 * forces the re-read — so each operator write re-observes before overriding a
 * concurrent change, and its audit note reports the provenance it overrode.
 */
export function clearPrFixClaimant(
  client: PrFixQueueClient,
  input: { repo: string; pr: number },
): Promise<PrFixClaimantMutationResult> {
  return mutatePrFixClaimant(client, { ...input, claimant: null });
}

export async function transferPrFixClaimant(
  client: PrFixQueueClient,
  input: { repo: string; pr: number; claimant: string },
): Promise<PrFixClaimantMutationResult> {
  const result = await mutatePrFixClaimant(client, input);
  if (result.updated) {
    const fenceFailed = await maybeFenceStaleRefusalsAfterClaimantWrite(client, {
      ...input,
      previousClaimant: result.previousClaimant,
      previousSource: result.previousSource,
    });
    if (fenceFailed) return { ...result, fenceFailed: true };
  }
  return result;
}
