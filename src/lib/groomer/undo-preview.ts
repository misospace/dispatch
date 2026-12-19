/**
 * Read-only preview of what an undo of one landed groomer mutation would
 * change (dispatch#1737).
 *
 * Pure: no Prisma, no fetch, no env reads. The caller feeds it the recorded
 * pre/post state and the live state; the planner decides whether an undo is
 * safe to run and, when it is, what the inverse diff is.
 *
 * The live state is compared strictly against the recorded post-state: an
 * unrelated label added after the landing is drift, because an undo that
 * overwrites an intervening human decision is worse than no undo at all.
 *
 * A claimed application and a claimed issue are refused as `in_progress`.
 * Both can still move the issue, so a preview of them describes a state that
 * is not final.
 */

import { AGENT_PREFIX } from "@/types";

import { resolveLatestLandingRunId, undoSnapshotIsConsumable } from "./mutation-applier";
import { stepsLandedStructuralWork } from "./structural-steps";

export type UndoPreviewRefusalReason =
  | "unknown_application"
  | "not_undoable"
  | "unsupported_mutation_class"
  | "in_progress"
  | "stale"
  | "already_undone"
  | "unavailable";

export type UndoPreviewDimensionState = "at-source" | "at-target" | "drift";

/** One stored undo snapshot row, as the preview reads it. */
export interface UndoPreviewSnapshotRow {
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

/** The application row the preview reads. */
export interface UndoPreviewApplication {
  applicationKey: string;
  repoFullName: string;
  issueNumber: number;
  /** The applier's claim state: `in_progress` while the key is still claimed. */
  status: string;
  /** The applier's recorded step results, as stored on the row. */
  steps?: unknown;
}

/** One landing receipt for an application key, newest `undoLandedAt` first. */
export interface UndoPreviewRun {
  id: string;
  mode: string | null;
  dryRun: boolean;
  applyOutcome: string | null;
  undoLandedAt: Date | null;
}

/** The live local state of the issue the application targeted. */
export interface UndoPreviewIssueState {
  currentLane: string | null;
  needsInfoReason: string | null;
  blockedReason: string | null;
  notReadyReason: string | null;
}

/**
 * One field of the inverse diff.
 *
 * - `at-source`: the live value still carries the mutation, so an undo would
 *   change it (the label removals/additions, or the value it would restore).
 * - `at-target`: the live value already carries the recorded pre-state.
 * - `drift`: the live value matches neither the pre-state nor the post-state.
 */
export interface UndoPreviewDimension {
  stepName: string;
  field: string;
  state: UndoPreviewDimensionState;
  current: string[] | string | null;
  removals: string[];
  additions: string[];
  restore: string | null;
}

export interface UndoPreview {
  undoable: boolean;
  reason: UndoPreviewRefusalReason | null;
  message: string | null;
  dimensions: UndoPreviewDimension[];
}

/**
 * The application outcomes that mean the mutation landed.
 *
 * The run's `applyOutcome` and a snapshot row's `outcome` are written from the
 * same application outcome, so one set names both. A `noop` application is a
 * landed local-only move: the applier had no GitHub write to make, but the
 * lane or reason write landed and recorded its pre-state (#1846 review).
 */
const LANDED_OUTCOMES = new Set(["applied", "partial", "noop"]);

/** The snapshot dimensions this preview can invert. */
const KNOWN_STEP_NAMES = new Set([
  "labels",
  "lane",
  "reason:needsInfoReason",
  "reason:blockedReason",
  "reason:notReadyReason",
]);

/** The value-carrying dimensions, in the order the preview reports them. */
const VALUE_DIMENSIONS: { stepName: string; field: keyof UndoPreviewIssueState }[] = [
  { stepName: "lane", field: "currentLane" },
  { stepName: "reason:needsInfoReason", field: "needsInfoReason" },
  { stepName: "reason:blockedReason", field: "blockedReason" },
  { stepName: "reason:notReadyReason", field: "notReadyReason" },
];

function refuse(reason: UndoPreviewRefusalReason, message: string): UndoPreview {
  return { undoable: false, reason, message, dimensions: [] };
}

function sameSet(a: Set<string>, b: Set<string>): boolean {
  if (a.size !== b.size) return false;
  for (const value of a) {
    if (!b.has(value)) return false;
  }
  return true;
}

/** The agent that claims the issue, if the live labels name one. */
function claimingAgent(liveLabels: string[]): string | null {
  for (const label of liveLabels) {
    if (label.startsWith(AGENT_PREFIX)) return label.slice(AGENT_PREFIX.length);
  }
  return null;
}

function labelDimension(row: UndoPreviewSnapshotRow, liveLabels: string[]): UndoPreviewDimension {
  const before = new Set(row.labelsBefore);
  const after = new Set(row.labelsAfter);
  const live = new Set(liveLabels);
  const dimension: UndoPreviewDimension = {
    stepName: "labels",
    field: "labels",
    state: "at-target",
    current: liveLabels,
    removals: [],
    additions: [],
    restore: null,
  };
  if (sameSet(before, after)) return dimension;
  if (sameSet(live, after)) {
    return {
      ...dimension,
      state: "at-source",
      removals: [...after].filter((label) => !before.has(label)).sort(),
      additions: [...before].filter((label) => !after.has(label)).sort(),
    };
  }
  if (sameSet(live, before)) return dimension;
  return { ...dimension, state: "drift" };
}

function valueDimension(
  row: UndoPreviewSnapshotRow,
  stepName: string,
  field: keyof UndoPreviewIssueState,
  live: string | null,
): UndoPreviewDimension {
  const isLane = stepName === "lane";
  const before = isLane ? row.laneBefore : row.reasonBefore;
  const after = isLane ? row.laneAfter : row.reasonAfter;
  const state: UndoPreviewDimensionState =
    before === after ? "at-target" : live === after ? "at-source" : live === before ? "at-target" : "drift";
  return { stepName, field, state, current: live, removals: [], additions: [], restore: before };
}

/** The part of a preview the stored rows alone decide. */
export interface UndoPreviewLocalState {
  refusal: { reason: UndoPreviewRefusalReason; message: string } | null;
  consumable: UndoPreviewSnapshotRow[];
}

/**
 * The half of the preview that needs no live read.
 *
 * An unknown key, a claimed application, a landed decomposition or closure, a
 * landing that never happened, an observe-mode or failed application, and a
 * missing, superseded or unsupported pre-state are all decidable from the
 * stored rows, so a caller can refuse a hopeless preview without spending a
 * GitHub read on it.
 */
export function resolveUndoPreviewLocalState(input: {
  application: UndoPreviewApplication | null;
  runs: UndoPreviewRun[];
  snapshots: UndoPreviewSnapshotRow[];
}): UndoPreviewLocalState {
  const { application, runs, snapshots } = input;

  if (application === null) {
    return {
      refusal: { reason: "unknown_application", message: "No grooming application found for that key" },
      consumable: [],
    };
  }

  // A claimed application can still land, so it is refused before the landing
  // gate reads its missing receipt as "never landed" (#1846 review).
  if (application.status === "in_progress") {
    return {
      refusal: {
        reason: "in_progress",
        message: "this grooming application is still claimed and can still land",
      },
      consumable: [],
    };
  }

  // Same gate, same wording as the undo service: a preview must never describe
  // an undo of a landed decomposition or closure the service will refuse.
  if (stepsLandedStructuralWork(application.steps)) {
    return {
      refusal: {
        reason: "unsupported_mutation_class",
        message: "This application landed decomposition or closure; its structural effects are not undoable",
      },
      consumable: [],
    };
  }

  const latestLandingRunId = resolveLatestLandingRunId(runs.filter((run) => run.undoLandedAt !== null));
  if (latestLandingRunId === null) {
    return {
      refusal: { reason: "not_undoable", message: "no landed mutation is recorded for this application key" },
      consumable: [],
    };
  }

  const landingRun = runs.find((run) => run.id === latestLandingRunId);
  if (!landingRun) {
    return {
      refusal: { reason: "not_undoable", message: "the landing receipt for this application key is unknown" },
      consumable: [],
    };
  }
  if (landingRun.mode === "observe" || landingRun.dryRun) {
    return {
      refusal: { reason: "not_undoable", message: "observe-mode and dry-run applications are not undoable" },
      consumable: [],
    };
  }
  if (
    landingRun.applyOutcome !== null &&
    landingRun.applyOutcome !== undefined &&
    !LANDED_OUTCOMES.has(landingRun.applyOutcome)
  ) {
    return {
      refusal: { reason: "not_undoable", message: "the application did not land, so there is nothing to undo" },
      consumable: [],
    };
  }

  const consumable = snapshots.filter((row) => undoSnapshotIsConsumable(row, latestLandingRunId));
  if (snapshots.length === 0) {
    return {
      refusal: { reason: "not_undoable", message: "no pre-state was recorded for this application" },
      consumable: [],
    };
  }
  if (consumable.length === 0) {
    return {
      refusal: { reason: "not_undoable", message: "the recorded pre-state was invalidated or superseded" },
      consumable: [],
    };
  }
  if (consumable.some((row) => !LANDED_OUTCOMES.has(row.outcome))) {
    return {
      refusal: { reason: "not_undoable", message: "the recorded mutation did not land" },
      consumable: [],
    };
  }
  if (consumable.some((row) => !KNOWN_STEP_NAMES.has(row.stepName))) {
    return {
      refusal: {
        reason: "not_undoable",
        message: "the recorded mutation touched state this preview cannot invert",
      },
      consumable: [],
    };
  }

  return { refusal: null, consumable };
}

/**
 * Plan the undo of one applied groomer mutation, or explain why it cannot be
 * planned.
 *
 * The refusal order is fixed: an unknown key, a claimed application, a landed
 * decomposition or closure, an application that never landed, a landing that is
 * not undoable, a missing or superseded pre-state, an unreadable live state, a
 * claimed issue, drift, and finally an undo that is already in place.
 */
export function planUndoPreview(input: {
  application: UndoPreviewApplication | null;
  runs: UndoPreviewRun[];
  snapshots: UndoPreviewSnapshotRow[];
  liveLabels: string[] | null;
  liveIssue: UndoPreviewIssueState | null;
}): UndoPreview {
  const { application, runs, snapshots, liveLabels, liveIssue } = input;

  const local = resolveUndoPreviewLocalState({ application, runs, snapshots });
  if (local.refusal) return refuse(local.refusal.reason, local.refusal.message);
  const consumable = local.consumable;

  if (liveLabels === null) {
    return refuse("unavailable", "the live labels could not be read");
  }
  if (liveIssue === null) {
    return refuse("unavailable", "the issue this application targeted is no longer known to Dispatch");
  }

  const byStep = new Map<string, UndoPreviewSnapshotRow>();
  for (const row of consumable) {
    if (!byStep.has(row.stepName)) byStep.set(row.stepName, row);
  }

  const dimensions: UndoPreviewDimension[] = [];
  const labelsRow = byStep.get("labels");
  if (labelsRow) dimensions.push(labelDimension(labelsRow, liveLabels));
  for (const dimension of VALUE_DIMENSIONS) {
    const row = byStep.get(dimension.stepName);
    if (!row) continue;
    dimensions.push(valueDimension(row, dimension.stepName, dimension.field, liveIssue[dimension.field]));
  }

  if (dimensions.length === 0) {
    return refuse("not_undoable", "the recorded pre-state names no undoable dimension");
  }
  // The claim check precedes drift: a claim added after the landing would
  // otherwise read as drift, but a claimed issue is in progress either way
  // (#1846 review). Claims that predate the landing are refused too.
  const claim = claimingAgent(liveLabels);
  if (claim !== null) {
    return refuse("in_progress", `the issue is claimed by ${claim} and work is in progress`);
  }
  if (dimensions.some((dimension) => dimension.state === "drift")) {
    return {
      undoable: false,
      reason: "stale",
      message: "the live state no longer matches the recorded post-state",
      dimensions,
    };
  }
  if (dimensions.every((dimension) => dimension.state === "at-target")) {
    return {
      undoable: false,
      reason: "already_undone",
      message: "the recorded pre-state is already in place",
      dimensions,
    };
  }
  return { undoable: true, reason: null, message: null, dimensions };
}
