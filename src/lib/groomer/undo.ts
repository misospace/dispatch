/**
 * Operator-facing undo of a landed groomer mutation (dispatch#1738).
 *
 * The hosted groomer mutates two places: labels on GitHub and the lane/reason
 * columns of Dispatch's `Issue` row. Since #1736 every landed step carries a
 * typed before/after snapshot, so the inverse of a landed mutation is computed
 * from the snapshot plus the live state — and refused when the live state
 * drifted away from it.
 *
 * The undo serializes against every other writer of the issue: it runs under
 * the issue's mutation guard (the coordination claims, lease writes and
 * assignments take), the GitHub label writes run inside the guard's fenced
 * remote-write region so the guard row's lock is held across them and a
 * taken-over anchor is detected, the local restore writes behind a row lock
 * that revalidates the touched columns and the landing receipt, and the
 * application key's lock release is fenced to the undo's own attempt version
 * (#1738 review). No database transaction other than the fenced region is
 * held across a GitHub call.
 *
 * This module is pure: the ports below are its only way out, so the plan and
 * the execution are testable without a database or a network.
 */

import {
  ACTIVE_CLAIM_MS,
  readSteps,
  undoSnapshotIsConsumable,
  undoneApplicationSteps,
  UNDONE_APPLICATION_STATUS,
  type ApplicationStore,
  type UndoApplicationRelease,
  type UndoReasonField,
  type UndoStepName,
} from "./mutation-applier";
import { errorMessage } from "./sanitize";

/** The application row an undo targets, as the undo reads it. */
export interface UndoApplicationRecord {
  applicationKey: string;
  issueId: string;
  repoFullName: string;
  issueNumber: number;
  status: string;
  /** The applier's recorded step results, as stored on the row. */
  steps: unknown;
  attempts: number;
  updatedAt: Date | string | null;
}

/** One stored undo snapshot row, as the undo reads it. */
export interface UndoSnapshotRow {
  stepName: string;
  outcome: string;
  labelsBefore: string[];
  labelsAfter: string[];
  laneBefore: string | null;
  laneAfter: string | null;
  reasonBefore: string | null;
  reasonAfter: string | null;
  invalidated: boolean;
  groomingRunId: string | null;
}

/** The local `Issue` columns an undo can restore. */
export interface UndoIssueState {
  currentLane: string | null;
  needsInfoReason: string | null;
  blockedReason: string | null;
  notReadyReason: string | null;
}

/** The GitHub writes an undo needs: one label call per label. */
export interface UndoGitHub {
  fetchLabels(repoFullName: string, issueNumber: number): Promise<string[] | null>;
  addLabel(repoFullName: string, issueNumber: number, label: string): Promise<void>;
  removeLabel(repoFullName: string, issueNumber: number, label: string): Promise<void>;
}

/** The audit row an executed undo writes. */
export interface UndoAuditEntry {
  actor: string;
  action: "groomer_undo";
  repoFullName: string;
  issueNumber: number;
  issueId: string;
  beforeLabels: string[];
  afterLabels: string[];
  success: boolean;
  errorMessage: string | null;
  notes: string;
}

/** One local column an undo restores, with the value it must still hold. */
export interface UndoIssueRestoreColumn {
  /** The `Issue` column: `currentLane` or one of the reason fields. */
  column: string;
  /** The snapshot's pre-state: what the restore writes. */
  restore: string | null;
  /**
   * The snapshot's after side: the value the column must still hold at the
   * locked write. A column that moved away from it was written by somebody
   * else in the meantime — the restore refuses instead of clobbering.
   */
  expectedSource: string | null;
}

/**
 * The local restore the undo applies behind the Issue row lock (#1738
 * review): the pre-state is read under that same lock and revalidated
 * against the plan, so a concurrent writer serializes behind the transaction
 * and its decision is never silently overwritten.
 */
export interface UndoIssueRestore {
  issueId: string;
  applicationKey: string;
  columns: UndoIssueRestoreColumn[];
  /**
   * The landing receipt run the consumed snapshots were selected against.
   * A newer landing for the key would mean the snapshots describe a pre-state
   * an intervening write already replaced — the restore refuses.
   */
  landingRunId: string | null;
}

export type UndoIssueRestoreResult =
  | { status: "written" }
  | { status: "refused"; reason: "drift" | "stale_receipt" | "issue_missing" };

/** The persistence an undo needs: the application, its snapshots, the issue. */
export interface UndoStore {
  findApplication(applicationKey: string): Promise<UndoApplicationRecord | null>;
  listSnapshots(applicationKey: string): Promise<UndoSnapshotRow[]>;
  latestLandingRunId(applicationKey: string): Promise<string | null>;
  readIssue(issueId: string): Promise<UndoIssueState | null>;
  restoreIssue(restore: UndoIssueRestore): Promise<UndoIssueRestoreResult>;
  createAuditLog(entry: UndoAuditEntry): Promise<string>;
  /**
   * The notes of the issue's `groomer_undo` audit rows that carry a settled
   * receipt for this application key, newest first. The store filters to the
   * exact receipt prefix (never a recency window or an any-row page a pile of
   * failed attempts could crowd out), so a repeat undo finds the receipt and
   * writes nothing; anything unreadable fails closed (#1738 review).
   */
  listUndoAuditNotes(issueId: string, applicationKey: string): Promise<Array<string | null>>;
  findActiveLeases(issueId: string): Promise<Array<{ agentName?: string | null }>>;
}

/**
 * The outcome of a fenced remote write: the writes happened while the guard
 * row's lock was held, or the guard was lost and the forge function was never
 * called.
 */
export type UndoFenceResult<T> = { status: "written"; value: T } | { status: "guard-lost" };

/**
 * The guard's fenced remote write, as the undo needs it (#1738 review): the
 * undo's GitHub label writes run inside it, so the guard row's lock is held
 * across the calls and an anchor taken over mid-write is detected — when the
 * guard is gone the forge function is never called. `callCount` is the number
 * of mutating forge calls the region carries, so the implementation can size
 * the transaction budget to dominate them.
 */
export interface UndoFence {
  run<T>(fn: () => Promise<T>, callCount: number): Promise<UndoFenceResult<T>>;
}

/**
 * The issue mutation guard, as the undo needs it (#1738 review): the existing
 * issue-level coordination point that claims, lease writes, assignments and
 * releases all take. `withGuard` runs `fn` while the undo holds the issue's
 * guard, handing it the fenced remote write the guard's label writes must
 * run through; `busy` means another mutation writer holds it, and the undo
 * refuses rather than racing.
 */
export interface UndoMutationGuard {
  withGuard<T>(
    issueId: string,
    operation: string,
    fn: (fence: UndoFence) => Promise<T>,
  ): Promise<{ status: "completed"; value: T } | { status: "busy" }>;
}

/**
 * Where a dimension stands relative to the applied mutation:
 * - at-source: the mutation is still in effect; the undo has work to do.
 * - at-target: the mutation is already reversed; the undo has nothing to do.
 * - partial: a previous attempt did part of the work; the rest is left.
 * - drift: the live state no longer matches either side; undo is refused.
 */
export type UndoDimensionState = "at-source" | "at-target" | "partial" | "drift";

export interface UndoDimensionPlan {
  stepName: UndoStepName;
  state: UndoDimensionState;
  /** Labels to remove (the mutation added them). */
  removals: string[];
  /** Labels to restore (the mutation removed them). */
  additions: string[];
}

export type UndoRefusalReason =
  | "unknown_application"
  | "busy"
  | "issue_claimed"
  | "no_inverse"
  | "unsupported_mutation_class"
  | "drift"
  | "labels_unavailable"
  | "issue_missing";

export interface UndoPlan {
  state: "ready" | "already-undone" | "drift" | "unsupported" | "unavailable";
  reason?: UndoRefusalReason;
  dimensions: UndoDimensionPlan[];
}

export type UndoStepStatus = "applied" | "noop" | "failed";

export interface UndoStepResult {
  step: string;
  status: UndoStepStatus;
  detail?: string;
}

export type UndoOutcome = "complete" | "partial" | "failed";

export interface UndoExecution {
  outcome: UndoOutcome;
  steps: UndoStepResult[];
  auditLogId: string | null;
  /**
   * Whether the mutation is still (fully) in effect. It goes false as soon as
   * the undo reversed any part of it — the labels or the local columns — so the
   * application row must stop claiming a mutation in effect that no longer is
   * (dispatch#1738 review). It is independent of the audit row's fate: a failed
   * audit write downgrades the reported outcome, but the mutation is still
   * reversed.
   */
  mutationInEffect: boolean;
  /**
   * Whether the application's recorded label write is still in effect. It goes
   * false when the labels were reversed, and also when a failed label write's
   * landing could not be confirmed — an unproven write is not a proven landed
   * one, and the applier must write the labels again rather than replay a
   * write that may no longer stand.
   */
  labelWriteInEffect: boolean;
}

export type UndoServiceResult =
  | {
      status: "completed";
      outcome: "complete" | "partial" | "failed" | "already_undone";
      steps: UndoStepResult[];
      auditLogId: string | null;
      applicationKey: string;
      repoFullName: string;
      issueNumber: number;
    }
  | {
      status: "refused";
      reason: UndoRefusalReason;
      message: string;
      /**
       * The application the key resolved to, so an operator told about a
       * refusal can see which repo and issue it concerns (the same shape the
       * preview route answers with). Null when the key matched no row.
       */
      application: { repoFullName: string; issueNumber: number } | null;
    };

/** The persisted reason columns, in the order the undo restores them. */
const REASON_FIELDS: readonly UndoReasonField[] = ["needsInfoReason", "blockedReason", "notReadyReason"];

/** The dimensions, in the order the undo applies them. */
const STEP_ORDER: readonly UndoStepName[] = [
  "labels",
  "lane",
  "reason:needsInfoReason",
  "reason:blockedReason",
  "reason:notReadyReason",
];

function isSupportedStep(stepName: string): stepName is UndoStepName {
  if (stepName === "labels" || stepName === "lane") return true;
  return REASON_FIELDS.some((field) => stepName === `reason:${field}`);
}

function sameSet(left: string[], right: string[]): boolean {
  if (left.length !== right.length) return false;
  const sorted = [...right].sort();
  return [...left].sort().every((label, index) => label === sorted[index]);
}

function difference(left: string[], right: string[]): string[] {
  const other = new Set(right);
  return left.filter((label) => !other.has(label));
}

/**
 * Whether the live label set shows the inverse already making progress: a
 * label the undo removes is gone, or one it restores is present. Used only to
 * read evidence from the confirmation re-read after a write region failed —
 * never to decide the plan (#1738 review).
 */
function inverseProgressObserved(removals: string[], additions: string[], observed: string[]): boolean {
  const set = new Set(observed);
  for (const label of removals) if (!set.has(label)) return true;
  for (const label of additions) if (set.has(label)) return true;
  return false;
}

/**
 * The snapshot rows an undo may consume: a tombstoned row, or one whose
 * landing run is no longer the key's latest, describes a pre-state an
 * intervening write already replaced — its inverse would skip that decision.
 */
export function selectConsumableSnapshots(
  rows: UndoSnapshotRow[],
  latestLandingRunId: string | null,
): UndoSnapshotRow[] {
  return rows.filter((row) => undoSnapshotIsConsumable(row, latestLandingRunId));
}

/**
 * Whether the application's recorded steps landed structural work the label
 * inverse cannot represent (#1738 review): a decomposition (`children`) or a
 * closure (`close`). The applier's `labels` snapshot folds the umbrella label
 * in after a landed children step and the done-status after a landed close,
 * so an inverse computed from the labels alone would remove the umbrella or
 * revert the done-status while the children or the closure stand. The refusal
 * is decided from the application's own recorded steps — never from the label
 * diff, which cannot tell a groomer's structural landing from an operator's
 * label edit. A failed children step still counts when it carries children
 * that landed before the failure (the applier's partial-step carry).
 */
export function hasLandedStructuralStep(steps: unknown): boolean {
  const recorded = readSteps(steps);
  for (const stepName of ["children", "close"] as const) {
    const result = recorded[stepName];
    if (!result) continue;
    if (result.status === "applied" || result.status === "replayed") return true;
    const children = result.children;
    if (children && (children.created.length > 0 || children.reused.length > 0)) return true;
  }
  return false;
}

/**
 * Whether any of the issue's `groomer_undo` audit rows naming this
 * application key carries its receipt — a settled undo's durable record.
 * Only a settled outcome counts (dispatch#1738 review): a failed or partial
 * attempt wrote a row too, and it proves nothing about the state, so it must
 * never stand in for the receipt and suppress the durable reconciliation of an
 * already-undone state. The store's scan is keyed to the application (never a
 * recency window), the notes column is free text, so each row's JSON is
 * parsed and anything unreadable fails closed (it never counts as a receipt).
 */
export function undoAuditReceiptExists(notes: Array<string | null>, applicationKey: string): boolean {
  return notes.some((entry) => {
    if (!entry) return false;
    try {
      const parsed = JSON.parse(entry) as { applicationKey?: unknown; outcome?: unknown };
      if (parsed === null || typeof parsed !== "object") return false;
      if (parsed.applicationKey !== applicationKey) return false;
      return parsed.outcome === "complete" || parsed.outcome === "already_undone";
    } catch {
      return false;
    }
  });
}

/**
 * The label dimension. The mutation's after set is what it landed, its before
 * set is what the undo restores; the live set is what GitHub holds now.
 */
function planLabelsDimension(row: UndoSnapshotRow, liveLabels: string[]): UndoDimensionPlan {
  const after = new Set(row.labelsAfter);
  const before = new Set(row.labelsBefore);
  const live = new Set(liveLabels);
  const added = difference(row.labelsAfter, row.labelsBefore);
  const removed = difference(row.labelsBefore, row.labelsAfter);
  const untouched = row.labelsAfter.filter((label) => before.has(label));
  // A label nobody in this mutation accounts for, or an untouched label that
  // vanished: the live state is not the mutation's state, so the inverse
  // would overwrite somebody else's decision.
  const foreign = liveLabels.filter((label) => !after.has(label) && !removed.includes(label));
  const lost = untouched.filter((label) => !live.has(label));
  if (foreign.length > 0 || lost.length > 0) {
    return { stepName: "labels", state: "drift", removals: [], additions: [] };
  }
  const removals = added.filter((label) => live.has(label)).sort();
  const additions = removed.filter((label) => !live.has(label)).sort();
  if (removals.length === 0 && additions.length === 0) {
    return { stepName: "labels", state: "at-target", removals, additions };
  }
  const atSource = sameSet(removals, added) && sameSet(additions, removed);
  return { stepName: "labels", state: atSource ? "at-source" : "partial", removals, additions };
}

/** The lane and reason dimensions: one before/after pair against one column. */
function planValueDimension(
  stepName: UndoStepName,
  live: string | null,
  before: string | null,
  after: string | null,
): UndoDimensionPlan {
  const state: UndoDimensionState = live === after ? "at-source" : live === before ? "at-target" : "drift";
  return { stepName, state, removals: [], additions: [] };
}

export interface UndoPlanInput {
  snapshots: UndoSnapshotRow[];
  liveLabels: string[] | null;
  liveIssue: UndoIssueState;
}

/**
 * The inverse of the applied mutation, computed from the consumable snapshots
 * and the live state. A plan is refused rather than guessed: an unreadable
 * label set, an unsupported mutation class and a drifted live state all yield
 * no plan to execute.
 */
export function planUndo(input: UndoPlanInput): UndoPlan {
  const { snapshots, liveLabels, liveIssue } = input;
  if (snapshots.length === 0) return { state: "unavailable", reason: "no_inverse", dimensions: [] };
  if (snapshots.some((row) => !isSupportedStep(row.stepName))) {
    return { state: "unsupported", reason: "unsupported_mutation_class", dimensions: [] };
  }
  // An unreadable label set is not an empty label set: without it the labels
  // dimension cannot be classified at all.
  if (liveLabels === null) return { state: "unavailable", reason: "labels_unavailable", dimensions: [] };

  const dimensions: UndoDimensionPlan[] = [];
  for (const stepName of STEP_ORDER) {
    const row = snapshots.find((candidate) => candidate.stepName === stepName);
    if (!row) continue;
    if (stepName === "labels") {
      dimensions.push(planLabelsDimension(row, liveLabels));
      continue;
    }
    if (stepName === "lane") {
      dimensions.push(planValueDimension(stepName, liveIssue.currentLane, row.laneBefore, row.laneAfter));
      continue;
    }
    const field = stepName.slice("reason:".length) as UndoReasonField;
    dimensions.push(planValueDimension(stepName, liveIssue[field], row.reasonBefore, row.reasonAfter));
  }

  if (dimensions.some((dimension) => dimension.state === "drift")) {
    return { state: "drift", reason: "drift", dimensions };
  }
  if (dimensions.length > 0 && dimensions.every((dimension) => dimension.state === "at-target")) {
    return { state: "already-undone", dimensions };
  }
  return { state: "ready", dimensions };
}

export interface UndoExecutionInput {
  plan: UndoPlan;
  github: UndoGitHub;
  store: UndoStore;
  /** The guard's fenced remote write the GitHub label writes run through (#1738 review). */
  fence: UndoFence;
  applicationKey: string;
  repoFullName: string;
  issueNumber: number;
  issueId: string;
  actor: string;
  note?: string | null;
  /** The consumable snapshots: the plan classifies them, the restore targets live in them. */
  snapshots: UndoSnapshotRow[];
  /**
   * The live label set the plan classified — the audit's observed pre-state.
   * The audit records what was actually observed, never the snapshot's
   * endpoint sets (#1738 review).
   */
  observedLabelsBefore: string[];
  /**
   * The key's latest landing receipt the consumable snapshots were selected
   * against; the locked restore revalidates it at the write.
   */
  landingRunId: string | null;
}

/**
 * Apply the plan: labels on GitHub first — inside the guard's fenced remote
 * write, so the guard row's lock is held across the calls and an anchor taken
 * over mid-write is detected (the forge function is never called when the
 * guard is gone) — then the local lane/reason columns behind the Issue row
 * lock. The first failing step stops the rest, and the outcome says exactly
 * how far the undo got — GitHub and Postgres are not in one transaction, and
 * no database transaction other than the fenced region is held across a
 * network call, so a partial undo is reported, never claimed as complete.
 * When the locked restore refuses after GitHub writes already landed (a
 * concurrent writer moved a restored column, or the landing receipt advanced),
 * the outcome is partial: the label state stands, the local columns do not.
 * A failed write region is likewise partial, not a nothing-landed failure, when
 * the confirmation re-read shows inverse progress or cannot confirm the
 * post-state; only a guard-lost region or a re-read proving no movement fails.
 * The result also says whether the mutation is still in effect and whether the
 * recorded label write still stands, so the application row's claim follows
 * what actually landed — a partial undo that reversed the labels leaves the
 * row claiming neither (#1738 review).
 */
export async function applyUndo(input: UndoExecutionInput): Promise<UndoExecution> {
  const { plan, github, store } = input;
  const results = new Map<string, UndoStepResult>();
  let wroteAnything = false;
  // Whether the fenced region actually entered the forge calls (false when the
  // guard was lost before any call) — the line between an attempted write and
  // a proven no-write (#1738 review).
  let labelWriteAttempted = false;
  // Whether the application's recorded label write still stands: the labels
  // are reversed, or a failed write's landing is unproven (#1738 review).
  let labelWriteInEffect = true;
  // Whether the local columns (lane, reasons) were restored.
  let restoredLocal = false;
  let failed = false;
  let firstError: string | null = null;
  // The audit's post-state: the observed pre set is the floor, and only a
  // confirmed re-read of the live labels may replace it.
  let labelsAfter: string[] = input.observedLabelsBefore;
  let labelsPostState: "observed" | "unchanged" | "unknown" = "unchanged";

  const labels = plan.dimensions.find((dimension) => dimension.stepName === "labels");
  if (labels) {
    if (labels.state === "at-target") {
      // The labels already sit at the mutation's pre-state, so the recorded
      // label write is not in effect (#1738 review).
      labelWriteInEffect = false;
      results.set("labels", { step: "labels", status: "noop", detail: "labels already restored" });
    } else {
      // The label writes run inside the guard's fenced region (#1738 review):
      // the guard row's lock is held across the GitHub calls, so an anchor
      // taken over mid-write is detected — when the guard is gone the forge
      // function never runs and no label is written. The budget covers every
      // call the region carries.
      try {
        const written = await input.fence.run(async () => {
          labelWriteAttempted = true;
          for (const label of labels.removals) {
            await github.removeLabel(input.repoFullName, input.issueNumber, label);
            wroteAnything = true;
          }
          for (const label of labels.additions) {
            await github.addLabel(input.repoFullName, input.issueNumber, label);
            wroteAnything = true;
          }
        }, labels.removals.length + labels.additions.length);
        if (written.status === "guard-lost") {
          // The anchor moved on before the writes could start: nothing landed,
          // and the local restore must not follow an undo the issue no longer
          // belongs to.
          failed = true;
          firstError = "the issue anchor was taken over before the label writes";
          results.set("labels", { step: "labels", status: "failed", detail: firstError });
        } else {
          // The inverse landed: the recorded label write is no longer in
          // effect, whatever the local restore does next (#1738 review).
          labelWriteInEffect = false;
          results.set("labels", {
            step: "labels",
            status: "applied",
            detail: `removed ${labels.removals.length}, restored ${labels.additions.length}`,
          });
        }
      } catch (error) {
        failed = true;
        firstError = errorMessage(error);
        results.set("labels", { step: "labels", status: "failed", detail: firstError });
      }
      // Confirm the post-state with a live re-read: a failed call may still
      // have landed server-side, so the audit records what GitHub holds now,
      // not the plan's target. An unreadable post-state stays explicitly
      // unknown — never silently recorded as the pre set or the target.
      try {
        const observed = await github.fetchLabels(input.repoFullName, input.issueNumber);
        if (observed === null) throw new Error("label re-read returned no set");
        labelsAfter = observed;
        labelsPostState = "observed";
      } catch {
        labelsPostState = "unknown";
      }
      // A failed write region is not proof that nothing landed: the response of
      // a committed call can be lost. Read the outcome back (#1738 review) so a
      // real partial is not reported as a nothing-landed failure. An attempted
      // write whose post-state could not be confirmed stays a conservative
      // partial (unknown evidence); only a re-read that shows no inverse
      // movement, or a guard-lost region that never called the forge, is a
      // proven no-write.
      if (failed && labelWriteAttempted) {
        if (
          labelsPostState === "unknown" ||
          (labelsPostState === "observed" &&
            inverseProgressObserved(labels.removals, labels.additions, labelsAfter))
        ) {
          wroteAnything = true;
          // The labels moved, or their post-state could not be confirmed: the
          // recorded label write is no longer proven to be in effect, so the
          // applier must write the labels again instead of replaying a write
          // that may no longer stand (#1738 review).
          labelWriteInEffect = false;
        }
      }
    }
  }

  const local = plan.dimensions.filter(
    (dimension) => dimension.stepName !== "labels" && (dimension.state === "at-source" || dimension.state === "partial"),
  );
  const settled = plan.dimensions.filter(
    (dimension) => dimension.stepName !== "labels" && dimension.state === "at-target",
  );
  if (!failed && local.length > 0) {
    const columns: UndoIssueRestoreColumn[] = [];
    const restoredSteps = new Set<string>();
    for (const dimension of local) {
      const row = input.snapshots.find((candidate) => candidate.stepName === dimension.stepName);
      if (!row) continue;
      restoredSteps.add(dimension.stepName);
      if (dimension.stepName === "lane") {
        columns.push({ column: "currentLane", restore: row.laneBefore ?? null, expectedSource: row.laneAfter ?? null });
      } else {
        columns.push({
          column: reasonField(dimension.stepName),
          restore: row.reasonBefore ?? null,
          expectedSource: row.reasonAfter ?? null,
        });
      }
    }
    try {
      const restore = await store.restoreIssue({
        issueId: input.issueId,
        applicationKey: input.applicationKey,
        columns,
        landingRunId: input.landingRunId,
      });
      if (restore.status === "written") {
        wroteAnything = true;
        restoredLocal = true;
        for (const stepName of restoredSteps) {
          results.set(stepName, { step: stepName, status: "applied", detail: "restored" });
        }
      } else {
        // The locked fence refused: the touched columns moved (drift), the
        // key's landing receipt advanced past the snapshots, or the issue row
        // is gone. The plan's read predates the write; the write never
        // happened, and whatever GitHub already holds stands.
        failed = true;
        firstError =
          restore.reason === "drift"
            ? "the live state drifted from the undo plan"
            : restore.reason === "stale_receipt"
              ? "the key's landing receipt advanced past the undo snapshots"
              : "the issue row is gone";
        for (const stepName of restoredSteps) {
          results.set(stepName, { step: stepName, status: "failed", detail: firstError });
        }
      }
    } catch (error) {
      failed = true;
      firstError = errorMessage(error);
      for (const stepName of restoredSteps) {
        results.set(stepName, { step: stepName, status: "failed", detail: firstError });
      }
    }
  }
  if (!failed) {
    for (const dimension of settled) {
      results.set(dimension.stepName, { step: dimension.stepName, status: "noop", detail: "already restored" });
    }
  }

  const steps = STEP_ORDER.filter((stepName) => results.has(stepName)).map((stepName) => results.get(stepName)!);
  const outcome: UndoOutcome = failed ? (wroteAnything ? "partial" : "failed") : "complete";
  // The mutation is no longer (fully) in effect once the undo reversed any
  // part of it — the labels or the local columns. A partial undo that
  // reversed the labels counts: the application row must not claim a mutation
  // in effect that no longer is, or a later same-key application takes the
  // replay path and skips re-applying the reversed labels (#1738 review).
  const mutationInEffect = labelWriteInEffect && !restoredLocal;

  const auditEntry: UndoAuditEntry = {
    actor: input.actor,
    action: "groomer_undo",
    repoFullName: input.repoFullName,
    issueNumber: input.issueNumber,
    issueId: input.issueId,
    // Observed live state on both sides (#1738 review): the pre set is what
    // the plan read, the post set is what a confirmed re-read holds — or the
    // unchanged pre set when the undo touched no labels, flagged unknown when
    // a written post-state could not be confirmed.
    beforeLabels: input.observedLabelsBefore,
    afterLabels: labelsAfter,
    success: outcome === "complete",
    errorMessage: firstError,
    notes: JSON.stringify({
      applicationKey: input.applicationKey,
      outcome,
      labelsPostState,
      steps,
      note: input.note ?? null,
    }),
  };

  let auditLogId: string | null = null;
  try {
    auditLogId = await store.createAuditLog(auditEntry);
  } catch (error) {
    // The undo already happened; the missing audit row makes it unproven, so
    // the result must not report a plain success. A retry that finds the state
    // at target reconciles the missing receipt durably (see the service).
    console.error("Groomer undo audit write failed:", error);
    steps.push({ step: "audit", status: "failed", detail: errorMessage(error) });
    return {
      outcome: outcome === "complete" ? "partial" : outcome,
      steps,
      auditLogId: null,
      mutationInEffect,
      labelWriteInEffect,
    };
  }

  return { outcome, steps, auditLogId, mutationInEffect, labelWriteInEffect };
}

function reasonField(stepName: UndoStepName): UndoReasonField {
  return stepName.slice("reason:".length) as UndoReasonField;
}

export interface UndoServiceDeps {
  store: UndoStore;
  github: UndoGitHub;
  applicationStore: ApplicationStore;
  mutationGuard: UndoMutationGuard;
  now?: () => Date;
}

export interface UndoServiceInput {
  applicationKey: string;
  actor: string;
  note?: string | null;
}

function refused(
  reason: UndoRefusalReason,
  message: string,
  application: { repoFullName: string; issueNumber: number } | null,
): UndoServiceResult {
  return { status: "refused", reason, message, application };
}

function applicationOf(record: UndoApplicationRecord): { repoFullName: string; issueNumber: number } {
  return { repoFullName: record.repoFullName, issueNumber: record.issueNumber };
}

/**
 * Reverse one applied grooming mutation.
 *
 * The undo runs under the issue's mutation guard — the same coordination
 * claims, lease writes, assignments and releases take — so a concurrent issue
 * mutation either holds the guard (the undo refuses) or waits behind it, its
 * GitHub label writes run inside the guard's fenced remote-write region (an
 * anchor taken over mid-write is detected, and no label is written after the
 * takeover), and the locked restore revalidates the touched columns and the
 * landing receipt at the write itself. The application key's own
 * compare-and-swap is taken on top of that: the key is held `in_progress`
 * while the undo writes, so a concurrent grooming attempt on the same key
 * reads it as busy and refuses. The lock is always released fenced to the
 * attempt version this undo took. An undo that reversed any part of the
 * mutation releases the key as `undone`: the row must not claim a mutation in
 * effect that no longer is, or a later same-key application would take the
 * replay path and skip re-applying it (dispatch#1738 review). That holds for a
 * partial undo too — an undo whose labels landed but whose local restore was
 * refused reversed the labels, so the recorded label write is no longer landed
 * and the applier must write the labels again. An undo that landed nothing
 * releases the key with its pre-undo status, and the application keeps its
 * replay semantics.
 */
export async function undoGroomingApplication(
  deps: UndoServiceDeps,
  input: UndoServiceInput,
): Promise<UndoServiceResult> {
  const now = deps.now ?? (() => new Date());
  const record = await deps.store.findApplication(input.applicationKey);
  if (!record) return refused("unknown_application", "No grooming application found for that key", null);

  if (record.status === "in_progress") {
    const updatedAt = record.updatedAt ? new Date(record.updatedAt).getTime() : NaN;
    if (Number.isFinite(updatedAt) && now().getTime() - updatedAt < ACTIVE_CLAIM_MS) {
      return refused("busy", "Another attempt holds this application key", applicationOf(record));
    }
  }

  // A landed decomposition or closure is structural work the label inverse
  // cannot represent: undoing its labels would drop the umbrella or revert
  // the done-status while the children or the closure stand. Refuse from the
  // application's own recorded steps, never from the label diff.
  if (hasLandedStructuralStep(record.steps)) {
    return refused(
      "unsupported_mutation_class",
      "This application landed decomposition or closure; its structural effects are not undoable",
      applicationOf(record),
    );
  }

  // The computed outcome must survive a throw from the guard's own
  // post-callback cleanup (#1738 review): the guard deletes its anchor on a
  // leaked throw, but a cleanup failure there must not discard the truth the
  // service already computed and audited into a bare 500.
  let completed: UndoServiceResult | null = null;
  let guarded: { status: "completed"; value: UndoServiceResult } | { status: "busy" };
  try {
    guarded = await deps.mutationGuard.withGuard(record.issueId, "groom-undo", (fence) =>
      undoUnderGuard(deps, record, input, fence).then((result) => {
        completed = result;
        return result;
      }),
    );
  } catch (error) {
    const landed: UndoServiceResult | null = completed;
    if (!landed) throw error;
    console.error("Groomer undo guard cleanup failed after the undo completed:", error);
    guarded = { status: "completed", value: landed };
  }
  if (guarded.status === "busy") {
    return refused("busy", "Another issue mutation holds this issue", applicationOf(record));
  }
  return guarded.value;
}

async function undoUnderGuard(
  deps: UndoServiceDeps,
  record: UndoApplicationRecord,
  input: UndoServiceInput,
  fence: UndoFence,
): Promise<UndoServiceResult> {
  const leases = await deps.store.findActiveLeases(record.issueId);
  // Any active lease — a worker's or the groomer's own — excludes the undo:
  // a live holder may still write labels or local state underneath it, and a
  // holder that crashed within its lease window may resume.
  if (leases.length > 0) {
    return refused("issue_claimed", "The issue holds an active worker or groomer lease", applicationOf(record));
  }

  const claimed = await deps.applicationStore.claimUndo(input.applicationKey, {
    applicationKey: input.applicationKey,
    groomingRunId: null,
    status: record.status,
    steps: null,
    attempts: record.attempts,
    updatedAt: record.updatedAt,
  });
  if (!claimed) return refused("busy", "Another undo attempt holds this application key", applicationOf(record));

  // The attempt version this undo's claim took (`claimUndo` increments it),
  // which the release is fenced to.
  const heldAttempts = record.attempts + 1;
  // What the key returns to when the lock is released: its pre-undo status,
  // unless the undo reversed the mutation — then the row must stop claiming
  // the mutation is in effect (dispatch#1738 review).
  let release: UndoApplicationRelease = { status: record.status };
  try {
    const liveLabels = await deps.github.fetchLabels(record.repoFullName, record.issueNumber);
    const liveIssue = await deps.store.readIssue(record.issueId);
    if (!liveIssue) {
      return refused("issue_missing", "The issue this application targeted no longer exists", applicationOf(record));
    }

    const latestLandingRunId = await deps.store.latestLandingRunId(input.applicationKey);
    const rows = await deps.store.listSnapshots(input.applicationKey);
    const usable = selectConsumableSnapshots(rows, latestLandingRunId);
    if (usable.length === 0) {
      return refused("no_inverse", "No undo snapshot is available for this application key", applicationOf(record));
    }

    const plan = planUndo({ snapshots: usable, liveLabels, liveIssue });
    if (plan.state === "unsupported") {
      return refused("unsupported_mutation_class", "This mutation class cannot be undone", applicationOf(record));
    }
    if (plan.state === "unavailable") {
      return plan.reason === "labels_unavailable"
        ? refused("labels_unavailable", "The live labels could not be read", applicationOf(record))
        : refused("no_inverse", "No undo snapshot is available for this application key", applicationOf(record));
    }
    if (plan.state === "drift") {
      return refused("drift", "Live state drifted from the applied mutation; undo refused", applicationOf(record));
    }
    // Unreachable while planUndo's contract holds — an unreadable label set
    // is refused as `unavailable` above — so fail closed if it ever changes.
    if (liveLabels === null) {
      return refused("labels_unavailable", "The live labels could not be read", applicationOf(record));
    }
    if (plan.state === "already-undone") {
      // Every dimension with a snapshot is at its pre-state: the mutation is
      // not in effect, so the row must not claim that it is.
      release = undoneRelease(record, true);
      return await reconcileAlreadyUndone(deps, record, liveLabels, input);
    }

    const execution = await applyUndo({
      plan,
      github: deps.github,
      store: deps.store,
      fence,
      applicationKey: input.applicationKey,
      repoFullName: record.repoFullName,
      issueNumber: record.issueNumber,
      issueId: record.issueId,
      actor: input.actor,
      note: input.note ?? null,
      snapshots: usable,
      observedLabelsBefore: liveLabels,
      landingRunId: latestLandingRunId,
    });

    // The inverse landed — at least in part: the application row must stop
    // claiming the mutation is in effect, and its recorded label write must no
    // longer claim to have landed when the labels were reversed (#1738 review).
    if (!execution.mutationInEffect) release = undoneRelease(record, !execution.labelWriteInEffect);

    return {
      status: "completed",
      outcome: execution.outcome,
      steps: execution.steps,
      auditLogId: execution.auditLogId,
      applicationKey: input.applicationKey,
      repoFullName: record.repoFullName,
      issueNumber: record.issueNumber,
    };
  } finally {
    // Fenced to the attempt version this undo took: a successor that claimed
    // the key in the meantime keeps its own status. A failed release must not
    // discard the computed outcome into a bare 500 (#1738 review): the key
    // stays `in_progress` — conservative until its claim window expires, when
    // a retry converges — and the audit row already holds the durable truth.
    try {
      await deps.applicationStore.releaseUndo(input.applicationKey, release, heldAttempts);
    } catch (error) {
      console.error("Groomer undo key release failed:", error);
    }
  }
}

/**
 * The release an undo hands back when it reversed (part of) the mutation
 * (dispatch#1738 review): the key's status no longer claims the mutation is in
 * effect, so a later same-key application does not take the replay path and
 * skip it. The recorded label write is marked no longer landed only when the
 * labels were actually reversed — a write the undo never touched still stands,
 * and the applier must not write it again.
 */
function undoneRelease(record: UndoApplicationRecord, markLabelStep: boolean): UndoApplicationRelease {
  if (!markLabelStep) return { status: UNDONE_APPLICATION_STATUS };
  return { status: UNDONE_APPLICATION_STATUS, steps: undoneApplicationSteps(record.steps) };
}

/**
 * The already-undone answer, reconciled (#1738 review): a repeated undo whose
 * first completion left no audit receipt is an unproven mutation, so the
 * reconciliation is recorded durably instead of letting the missing receipt
 * pass as a silent success. A repeated undo whose receipt exists writes
 * nothing — the original contract.
 */
async function reconcileAlreadyUndone(
  deps: UndoServiceDeps,
  record: UndoApplicationRecord,
  liveLabels: string[],
  input: UndoServiceInput,
): Promise<UndoServiceResult> {
  const notes = await deps.store.listUndoAuditNotes(record.issueId, input.applicationKey);
  if (undoAuditReceiptExists(notes, input.applicationKey)) {
    return {
      status: "completed",
      outcome: "already_undone",
      steps: [],
      auditLogId: null,
      applicationKey: input.applicationKey,
      repoFullName: record.repoFullName,
      issueNumber: record.issueNumber,
    };
  }
  const auditLogId = await deps.store.createAuditLog({
    actor: input.actor,
    action: "groomer_undo",
    repoFullName: record.repoFullName,
    issueNumber: record.issueNumber,
    issueId: record.issueId,
    beforeLabels: liveLabels,
    afterLabels: liveLabels,
    success: true,
    errorMessage: null,
    notes: JSON.stringify({
      applicationKey: input.applicationKey,
      outcome: "already_undone",
      reconciled: true,
      steps: [],
      note: input.note ?? null,
    }),
  });
  return {
    status: "completed",
    outcome: "already_undone",
    steps: [],
    auditLogId,
    applicationKey: input.applicationKey,
    repoFullName: record.repoFullName,
    issueNumber: record.issueNumber,
  };
}
