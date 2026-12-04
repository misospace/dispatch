/**
 * Mechanical rebase lane (#1327).
 *
 * A bot-authored PR that goes DIRTY (merge conflict) cannot be repaired by a
 * code-fix attempt: the conflict has to be rebased away first, and only
 * mechanically. The lane's worker contract lives in this module so every
 * producer of a rebase work item — the PR follow-up ingestion path AND the
 * linked-PR health materialization in the agent queue — writes the SAME
 * instruction wall.
 */

import { REBASE_MODEL_EXECUTOR_CAPABILITY, REBASE_MODEL_EXECUTOR_CAPABILITY_VERSION } from "@/lib/rebase-intake";

/**
 * Worker-facing contract for the mechanical rebase lane (#1327). Every
 * conflict call-site shares it — the merge_state event descriptor, the
 * mergeable=CONFLICTING ingestion, and the linked-PR health materialization:
 * the item's reasons ARE the instruction wall, since a rebase hand-off is a
 * followup-pr task and the queue carries no separate instruction channel.
 */
export function rebaseWorkItem(stateLabel: string): {
  lane: "NORMAL";
  type: "REBASE";
  reason: string;
  feedback: string;
} {
  return {
    lane: "NORMAL",
    type: "REBASE",
    reason: `Mechanical rebase: PR ${stateLabel} against base (#1327)`,
    feedback: [
      `Mechanical rebase required: this PR is ${stateLabel} against its base branch (#1327).`,
      "Rebase the PR branch onto the base and resolve conflicts MECHANICALLY ONLY:",
      "lockfiles, version strings, import order, doc indexes, adjacent",
      "non-overlapping hunks, and comment-only overlaps where one side is a",
      "strict subset. Never edit the same logic on both sides; never merge;",
      "never open a new PR. Push with --force-with-lease, then run the repo's",
      "bounded typecheck; an unfixable error in a file this PR touches says the",
      "rebase is not mechanical. On ANY semantic conflict, report outcome",
      '"blocked" with blockReason "human_decision", the conflicting files, and',
      "why the conflict is not mechanical — do NOT resolve it yourself. One",
      "attempt per DIRTY episode; do not retry.",
    ].join("\n"),
  };
}

// ─── Model-assisted rebase contract (#1674) ──────────────────────────────────

/**
 * The negotiated `rebase-model-executor:1` capability changes what the lane's
 * instruction wall says about semantic conflicts: a deterministic-only
 * consumer must stop for a human on any conflict outside the mechanical
 * rules, while a model-assisted consumer runs ONE bounded model-assisted
 * resolution attempt on the lane's configured coordinator. The row's
 * persisted wall (written at enqueue by `rebaseWorkItem`) stays the
 * deterministic contract; the model contract is composed at HAND-OUT time,
 * per poll, so one row can be offered to either consumer class without
 * mutating the row.
 */

/**
 * The bounded semantic-conflict context the model-assisted capability
 * transports (#1674). Shape mirrors the mechanical attempt's structured
 * non-mechanical-conflict refusal (courier#732 `ConflictReport`): the base
 * ref the rebase stopped on, the conflicted paths that are not mechanically
 * resolvable, and a bounded reason.
 *
 * Dispatch does not detect conflicts itself. The mechanical executor's accepted
 * refusal is the producer (#1676): the episode writer persists this context on
 * the row (`semanticConflict`), which is what marks the row MODEL-REQUIRED and
 * grants the model wall on its offer. A row without one is a mechanical offer:
 * it carries no `rebaseModel` block at all.
 */
export interface RebaseSemanticConflictContext {
  /** The base ref the mechanical rebase stopped on. */
  base?: string;
  /** The conflicted paths that are not mechanically resolvable. */
  files?: string[];
  /** A bounded human-readable summary of why the conflict is not mechanical. */
  reason?: string;
}

/** Bounds on the transported context. Anything beyond them is dropped. */
const SEMANTIC_CONFLICT_MAX_BASE_LENGTH = 256;
const SEMANTIC_CONFLICT_MAX_FILES = 32;
const SEMANTIC_CONFLICT_MAX_PATH_LENGTH = 256;
const SEMANTIC_CONFLICT_MAX_REASON_LENGTH = 512;

/**
 * Read the bounded semantic-conflict context off a queue row, defensively:
 * a row without one, a non-object value, or a value whose every field is
 * malformed or empty reads as `null`, and the row behaves as an ordinary
 * mechanical REBASE item. Valid fields are kept — over-long strings
 * truncated, over-many paths capped, non-string paths dropped. The context
 * is transport evidence for the model worker, never an authorization:
 * authorization is the negotiated capability plus the operator pool.
 */
export function readRebaseSemanticConflict(row: unknown): RebaseSemanticConflictContext | null {
  if (typeof row !== "object" || row === null || Array.isArray(row)) return null;
  const raw = (row as Record<string, unknown>).semanticConflict;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;

  const base =
    typeof record.base === "string" && record.base.trim() !== ""
      ? record.base.slice(0, SEMANTIC_CONFLICT_MAX_BASE_LENGTH)
      : undefined;
  const files = Array.isArray(record.files)
    ? record.files
        .filter((path): path is string => typeof path === "string" && path.trim() !== "")
        .slice(0, SEMANTIC_CONFLICT_MAX_FILES)
        .map((path) => path.slice(0, SEMANTIC_CONFLICT_MAX_PATH_LENGTH))
    : undefined;
  const reason =
    typeof record.reason === "string" && record.reason.trim() !== ""
      ? record.reason.slice(0, SEMANTIC_CONFLICT_MAX_REASON_LENGTH)
      : undefined;

  if (base === undefined && (files === undefined || files.length === 0) && reason === undefined) {
    return null;
  }
  return {
    ...(base !== undefined ? { base } : {}),
    ...(files !== undefined && files.length > 0 ? { files } : {}),
    ...(reason !== undefined ? { reason } : {}),
  };
}

/**
 * Whether a queue row is model-REQUIRED: it carries a bounded
 * semantic-conflict context, so only a consumer authorized for model-assisted
 * resolution may receive it. A deterministic-only consumer must never be
 * offered this item (#1674).
 */
export function isRebaseModelRequired(row: { semanticConflict?: RebaseSemanticConflictContext | null }): boolean {
  return row.semanticConflict != null;
}

/**
 * The poll-side half of the model-assist rule: this row is MODEL-REQUIRED and
 * this poll clears the two identity gates (the granted negotiation + the
 * operator pool). The parent classification is deliberately NOT part of it,
 * because the read that decides it runs under the issuance share lock AFTER
 * this test; the third gate composes in `rebaseModelHandoutBlock`.
 */
export function rebaseModelOfferEligible(
  row: { semanticConflict?: RebaseSemanticConflictContext | null },
  gates: { capabilityGranted: boolean; inModelPool: boolean },
): boolean {
  return isRebaseModelRequired(row) && gates.capabilityGranted && gates.inModelPool;
}

/**
 * The ONE rule that authorizes a model-assisted REBASE hand-out (#1676 review):
 * it returns the versioned transport block a granted offer ships, or `null`
 * when the offer stays mechanical-only.
 *
 * The model wall and the `rebaseModel` transport block ship only on a
 * MODEL-REQUIRED offer — a row whose persisted context still describes its
 * CURRENT episode. The marker is written solely by the model-phase settlement
 * (`pr-fix-queue/rebase-transfer.ts`), so it doubles as the episode's whole
 * model budget: while it is absent the episode has no authorized model attempt
 * and its REBASE offer is mechanical-only even for a poll the operator named in
 * `DISPATCH_REBASE_MODEL_AGENTS`; while it is present the offer IS the episode's
 * single model-authorized attempt, and the refusal that consumes it is what the
 * router reads as "model authorization spent". Granting the wall on a
 * marker-free offer instead lets that first attempt burn the budget while the
 * router still classifies the episode as mechanical, minting a second
 * authorized model attempt and breaking #1676's one-model-attempt-per-episode.
 *
 * All three #1674 gates stay required: the granted negotiation, the operator
 * pool, and the parent classification. `parentClass` must be the LOCKED read
 * (`SELECT ... FOR SHARE` at issuance), never the fail-fast pre-lookup, so the
 * frontier boundary the mechanical REBASE exception opens stays closed for
 * model work. Keeping it a caller-supplied fact is what makes this a pure
 * predicate testable on both sides of the hand-out.
 */
export function rebaseModelHandoutBlock(
  row: { semanticConflict?: RebaseSemanticConflictContext | null },
  gates: {
    capabilityGranted: boolean;
    inModelPool: boolean;
    parentClass: "NOT_ESCALATED" | "ESCALATED" | "UNKNOWN" | null;
  },
): RebaseModelAssist | null {
  const semanticConflict = row.semanticConflict;
  if (!rebaseModelOfferEligible(row, gates) || gates.parentClass !== "NOT_ESCALATED") return null;
  if (semanticConflict == null) return null;
  return {
    capability: REBASE_MODEL_EXECUTOR_CAPABILITY,
    version: REBASE_MODEL_EXECUTOR_CAPABILITY_VERSION,
    semanticConflict,
  };
}

/**
 * The stable conflict-episode identity: a pure function of the AUTHORITATIVE
 * PR/base/head/ref state Dispatch itself holds. `branch` is the head ref,
 * `headSha` the conflicting head. Null branches/heads fold to a literal
 * "unknown" segment so a partially-observed episode still derives ONE
 * deterministic identity, and every side of the comparison (the episode writer,
 * the enqueue-side no-bounce gate, and the dispatch-side context scoping below)
 * folds the same way. Poll timestamps and worker text are deliberately absent:
 * a resync ten seconds later and a restart tomorrow derive the SAME identity
 * for the SAME conflict, and a new push (new head) derives a DIFFERENT one.
 */
export function rebaseEpisodeIdentity(
  repo: string,
  pr: number,
  branch: string | null | undefined,
  headSha: string | null | undefined,
): string {
  const ref = (branch ?? "").trim() || "unknown";
  // Commit SHAs are case-insensitive hex; the dispatch-side read (`headSha`)
  // and the settlement-side identity (`attemptHeadSha`) can differ in case
  // alone, and an unnormalized id would silently drop the model-phase marker.
  const head = (headSha ?? "").trim().toLowerCase() || "unknown";
  return `rebase-episode:${repo}#${pr}:${ref}:${head}`;
}

/**
 * The persisted context ONLY while it still describes the row's current
 * conflict (#1676). The episode writer persists the context together with the
 * `rebaseEpisodeId` it derived from the head it verified, so a context whose id
 * no longer matches the row's freshest head knowledge belongs to a superseded
 * conflict (a new push is a new episode) and must neither mark the row
 * model-required nor be transported as current evidence. Without that scoping a
 * later mechanical conflict would inherit the previous episode's
 * model-required gate and starve the concurrency-1 rebase lane, or ship a stale
 * file list to the model worker. `headSha` leads because ingestion refreshes it
 * on every observation; `attemptHeadSha` is the fallback the episode writer
 * itself verified against. The episode settlement derives its own identity from
 * the ATTEMPT baseline (that is the head its refusal describes and the head the
 * transfer verifies the remote against), and both of its writes pin the two
 * columns to the same verified head, so the two orders agree in every state
 * they create.
 *
 * This scoped read is also the proof the phase router keys on (#1676): present
 * means the episode's one model-authorized attempt was issued and is reporting;
 * absent means it has not been issued yet. It proves AUTHORIZATION, never that
 * a model call happened. See `rebaseModelHandoutBlock`.
  */
export function scopedRebaseSemanticConflict(row: {
  repo?: string | null;
  pr?: number | null;
  branch?: string | null;
  headSha?: string | null;
  attemptHeadSha?: string | null;
  rebaseEpisodeId?: string | null;
  semanticConflict?: unknown;
}): RebaseSemanticConflictContext | null {
  const context = readRebaseSemanticConflict(row);
  if (context === null) return null;
  if (typeof row.repo !== "string" || typeof row.pr !== "number") return null;
  const episodeId = rebaseEpisodeIdentity(
    row.repo,
    row.pr,
    row.branch ?? null,
    row.headSha ?? row.attemptHeadSha ?? null,
  );
  return row.rebaseEpisodeId === episodeId ? context : null;
}

/**
 * The bounded refusal evidence the mechanical executor reports (#1675), narrowed
 * to what the model transport needs.
 */
export type RebaseRefusalEvidence = {
  baseRef: string | null;
  conflictingFiles: string[];
  explanation: string | null;
};

/**
 * Map the mechanical executor's refusal evidence onto the transport context
 * (#1676). Anchored here so the persisted context can never exceed the bounds
 * `readRebaseSemanticConflict` re-applies on the read side: a refusal that
 * reports nothing usable yields `null`, which keeps the row an ordinary
 * mechanical item rather than a model-required row no context accompanies.
 */
export function semanticConflictFromRefusal(evidence: RebaseRefusalEvidence): RebaseSemanticConflictContext | null {
  return readRebaseSemanticConflict({
    semanticConflict: {
      base: evidence.baseRef ?? undefined,
      files: evidence.conflictingFiles,
      reason: evidence.explanation ?? undefined,
    },
  });
}

/**
 * The model-assist instruction wall handed out INSTEAD of the mechanical
 * refusal wall to a poll granted `rebase-model-executor:1` whose agent is in
 * the operator-declared model-worker pool. The mechanical rules stay the
 * fast path; a conflict outside them runs ONE bounded model-assisted
 * resolution attempt on the lane's configured coordinator — exactly one
 * model, concurrency one, no delegation, no silent cloud substitution — and
 * only an attempt that cannot complete or needs an unresolved product
 * decision stops for a human.
 *
 * This wall is what makes a real model call possible for a semantic case:
 * the deterministic wall's "do NOT resolve it yourself" refusal is absent
 * here, deliberately.
 */
export function rebaseModelAssistFeedback(): string[] {
  return [
    "Rebase the PR branch onto its base branch (#1327). Resolve conflicts",
    "MECHANICALLY FIRST where the rules allow: lockfiles, version strings,",
    "import order, doc indexes, adjacent non-overlapping hunks, and",
    "comment-only overlaps where one side is a strict subset. Never edit the",
    "same logic on both sides; never merge; never open a new PR.",
    "A conflict outside the mechanical rules is resolved with the lane's",
    "CONFIGURED MODEL COORDINATOR: exactly the one configured model, one",
    "bounded model-assisted attempt per episode, no delegation, and no",
    "silent substitution of another provider or model. Give the model the",
    "goal, the PR changes, the relevant base changes, and the conflicting",
    "files; preserve the intent of both sides; permit the repository's own",
    "lockfile/version tooling where appropriate.",
    "Publication is unchanged: push with --force-with-lease to the existing",
    "approved PR branch only, then run the repo's bounded checks and report",
    "failures honestly. Model confidence or a clean conflict-marker scan is",
    "never sufficient publication evidence.",
    "Stop for a human (report outcome \"blocked\" with blockReason",
    "\"human_decision\" and why) only when the bounded model-assisted attempt",
    "cannot complete, the resolution requires an unresolved product/design",
    "decision, or validation fails. One attempt per DIRTY episode; do not",
    "retry, and never count a deterministic refusal as a model-assisted",
    "attempt.",
  ];
}

/**
 * The versioned transport block shipped on a MODEL-REQUIRED REBASE hand-out
 * that cleared all three gates. It carries the granted capability identity and
 * the episode's bounded semantic-conflict context, so the consumer can execute
 * the model-assisted contract on this exact episode. Absent from every other
 * hand-out: a deterministic-only consumer's task, and every mechanical-only
 * offer to a model-capable poll, stay byte-identical to the pre-#1674 shape.
 */
export interface RebaseModelAssist {
  capability: typeof REBASE_MODEL_EXECUTOR_CAPABILITY;
  version: typeof REBASE_MODEL_EXECUTOR_CAPABILITY_VERSION;
  /**
   * The episode's bounded semantic-conflict context. Never null: the block
   * exists only for a MODEL-REQUIRED offer, so a consumer never has to guess
   * whether a granted hand-out actually carries a case for its model
   * (#1676 review).
   */
  semanticConflict: RebaseSemanticConflictContext;
}

/**
 * Whether a stored feedback entry carries the mechanical rebase instruction
 * wall above (#1327). The wall is the mechanical-only lane's worker contract,
 * so the #1675 REBASE→fix transfer drops entries matching this from the
 * transferred repair attempt's retained feedback: a transferred row is an
 * ordinary model-assisted repair attempt, and carrying the wall would hand
 * its worker contradictory mechanical-only instructions. Anchored here (the
 * wall's single producer) so the marker cannot drift from the text workers
 * actually receive.
 */
export function isMechanicalRebaseInstruction(entry: unknown): boolean {
  if (typeof entry !== "string") return false;
  const trimmed = entry.trim();
  return (
    trimmed.startsWith("Mechanical rebase required:") ||
    trimmed.includes("resolve conflicts MECHANICALLY ONLY")
  );
}

/**
 * #1689: the short rebase instruction composed at HAND-OUT time for a
 * REVIEW_FEEDBACK hand-out whose row carries the merge-conflict marker (a
 * CONFLICTING observation collapsed into the live review row instead of
 * flipping it onto the mechanical lane). The row stores only the structured
 * flag; this text ships with the review feedback so the worker rebases onto
 * the live base BEFORE applying review fixes, instead of discovering the
 * dirty base by failing.
 */
export function reviewFeedbackRebaseInstruction(observedHeadSha: string | null): string {
  const head =
    typeof observedHeadSha === "string" && observedHeadSha.trim() !== ""
      ? observedHeadSha.trim().slice(0, 40)
      : "unknown";
  return [
    `Merge conflict flag: this PR is CONFLICTING against its base branch (observed at head ${head}).`,
    "Before applying the review fixes: rebase the PR branch onto the live base branch,",
    "resolve the conflicts, and push with --force-with-lease. Then address the review",
    "feedback on the rebased branch; never apply the fixes onto the stale base.",
  ].join("\n");
}
