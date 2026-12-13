import { describe, expect, it } from "vitest";

import {
  applyUndo,
  hasLandedStructuralStep,
  planUndo,
  selectConsumableSnapshots,
  undoAuditReceiptExists,
  undoGroomingApplication,
  type UndoApplicationRecord,
  type UndoAuditEntry,
  type UndoFence,
  type UndoFenceResult,
  type UndoGitHub,
  type UndoIssueRestoreResult,
  type UndoIssueState,
  type UndoMutationGuard,
  type UndoSnapshotRow,
  type UndoStore,
} from "./undo";
import type { ApplicationStore, ApplySteps } from "./mutation-applier";

const KEY = "app-key-1";
const RUN_ID = "run-1";

function snapshot(overrides: Partial<UndoSnapshotRow> = {}): UndoSnapshotRow {
  return {
    stepName: "labels",
    outcome: "applied",
    labelsBefore: [],
    labelsAfter: [],
    laneBefore: null,
    laneAfter: null,
    reasonBefore: null,
    reasonAfter: null,
    invalidated: false,
    groomingRunId: RUN_ID,
    ...overrides,
  };
}

const LABELS_ROW = snapshot({
  stepName: "labels",
  labelsBefore: ["status/backlog"],
  labelsAfter: ["status/ready"],
});
const LANE_ROW = snapshot({ stepName: "lane", laneBefore: "backlog", laneAfter: "normal" });
const REASON_ROW = snapshot({
  stepName: "reason:needsInfoReason",
  reasonBefore: null,
  reasonAfter: "needs the acceptance criteria",
});

const LIVE_ISSUE: UndoIssueState = {
  currentLane: "normal",
  needsInfoReason: "needs the acceptance criteria",
  blockedReason: null,
  notReadyReason: null,
};

function defaultRecord(overrides: Partial<UndoApplicationRecord> = {}): UndoApplicationRecord {
  return {
    applicationKey: KEY,
    issueId: "issue-1",
    repoFullName: "org/repo",
    issueNumber: 42,
    status: "applied",
    steps: {},
    attempts: 1,
    updatedAt: new Date("2026-09-25T00:00:00Z"),
    ...overrides,
  };
}

interface FakeStore {
  store: UndoStore;
  audits: UndoAuditEntry[];
  restores: Array<{ issueId: string; columns: Array<{ column: string; restore: string | null; expectedSource: string | null }> }>;
}

function fakeStore(options: {
  record?: UndoApplicationRecord | null;
  snapshots?: UndoSnapshotRow[];
  landingRunId?: string | null;
  issue?: UndoIssueState | null;
  leases?: Array<{ agentName?: string | null }>;
  auditFails?: boolean;
  restoreResult?: UndoIssueRestoreResult;
  auditNotes?: Array<string | null>;
} = {}): FakeStore {
  const audits: UndoAuditEntry[] = [];
  const restores: FakeStore["restores"] = [];
  const record: UndoApplicationRecord | null =
    "record" in options ? options.record ?? null : defaultRecord();
  const store: UndoStore = {
    findApplication: async () => record,
    listSnapshots: async () => options.snapshots ?? [LABELS_ROW, LANE_ROW, REASON_ROW],
    latestLandingRunId: async () => (options.landingRunId === undefined ? RUN_ID : options.landingRunId),
    readIssue: async () => (options.issue === undefined ? LIVE_ISSUE : options.issue),
    restoreIssue: async (restore) => {
      restores.push({
        issueId: restore.issueId,
        columns: restore.columns.map((column) => ({ ...column })),
      });
      return options.restoreResult ?? { status: "written" };
    },
    createAuditLog: async (entry) => {
      if (options.auditFails) throw new Error("audit write failed");
      audits.push(entry);
      return "audit-1";
    },
    listUndoAuditNotes: async () => options.auditNotes ?? [],
    findActiveLeases: async () => options.leases ?? [],
  };
  return { store, audits, restores };
}

interface FakeGitHub {
  github: UndoGitHub;
  calls: string[];
}

function fakeGitHub(options: {
  labels?: string[] | null;
  failOnCall?: number;
  /** The confirmation re-read after a write fails: the post-state stays unknown. */
  failFetchAfterWrite?: boolean;
  /** The set the confirmation re-read after a write observes. */
  postWriteLabels?: string[] | null;
} = {}): FakeGitHub {
  const calls: string[] = [];
  let writes = 0;
  const github: UndoGitHub = {
    fetchLabels: async () => {
      // After a label write the confirmation re-read answers with the
      // post-write set — or fails, for the unknown-post-state case.
      if (writes > 0) {
        if (options.failFetchAfterWrite) throw new Error("GitHub API error: 503");
        return options.postWriteLabels === undefined ? null : options.postWriteLabels;
      }
      return options.labels === undefined ? ["status/ready"] : options.labels;
    },
    removeLabel: async (_repo, _number, label) => {
      writes += 1;
      calls.push(`remove:${label}`);
      if (options.failOnCall === writes) throw new Error("GitHub API error: 500");
    },
    addLabel: async (_repo, _number, label) => {
      writes += 1;
      calls.push(`add:${label}`);
      if (options.failOnCall === writes) throw new Error("GitHub API error: 500");
    },
  };
  return { github, calls };
}

function fakeApplicationStore(initial: { status: string; attempts: number }, options: { releaseFails?: boolean } = {}) {
  const state: { status: string; attempts: number; steps?: ApplySteps } = {
    status: initial.status,
    attempts: initial.attempts,
  };
  const released: string[] = [];
  const missed: string[] = [];
  let claimable = true;
  const store: ApplicationStore = {
    find: async () => null,
    claim: async () => ({ existing: null }),
    save: async () => {},
    resume: async () => false,
    claimUndo: async (_key, seen) => {
      if (!claimable) return false;
      if (state.status !== seen.status || state.attempts !== seen.attempts) return false;
      state.status = "in_progress";
      state.attempts += 1;
      return true;
    },
    releaseUndo: async (_key, release, heldAttempts) => {
      if (options.releaseFails) throw new Error("release write failed");
      // The fenced release: it lands only while the key still carries the
      // attempt version this undo's claim took.
      if (state.status !== "in_progress" || state.attempts !== heldAttempts) {
        missed.push(release.status);
        return;
      }
      released.push(release.status);
      state.status = release.status;
      if (release.steps) state.steps = release.steps;
    },
    hasRecentComment: async () => false,
    claimChild: async () => ({ existing: null }),
    saveChild: async () => {},
    setDecompositionState: async () => {},
    recordUndoSnapshots: async () => {},
  };
  return {
    store,
    state,
    released,
    missed,
    refuse: () => {
      claimable = false;
    },
    /** A successor claims the key mid-undo: its CAS bumps the attempt version. */
    bumpAttempts: () => {
      state.attempts += 1;
    },
  };
}

function fakeFence(options: { guardLost?: boolean } = {}): UndoFence & { regions: number } {
  const fence = {
    regions: 0,
    run: async <T>(fn: () => Promise<T>, _callCount: number): Promise<UndoFenceResult<T>> => {
      // The real fence never calls the forge function when the guard is lost.
      if (options.guardLost) return { status: "guard-lost" };
      fence.regions += 1;
      return { status: "written", value: await fn() };
    },
  };
  return fence;
}

function fakeMutationGuard(
  options: { busy?: boolean; guardLost?: boolean; throwAfterComplete?: boolean } = {},
): UndoMutationGuard & {
  operations: string[];
  fence: UndoFence & { regions: number };
} {
  const operations: string[] = [];
  const fence = fakeFence({ guardLost: options.guardLost });
  return {
    operations,
    fence,
    withGuard: async (_issueId, operation, fn) => {
      operations.push(operation);
      if (options.busy) return { status: "busy" };
      const value = await fn(fence);
      // The guard's own post-callback cleanup failing after the undo's work
      // completed (#1738 review): the throw escapes with the value lost.
      if (options.throwAfterComplete) throw new Error("guard cleanup failed");
      return { status: "completed", value };
    },
  };
}

describe("planUndo", () => {
  it("classifies every dimension at-source while the mutation is in effect", () => {
    const plan = planUndo({
      snapshots: [LABELS_ROW, LANE_ROW, REASON_ROW],
      liveLabels: ["status/ready"],
      liveIssue: LIVE_ISSUE,
    });
    expect(plan.state).toBe("ready");
    expect(plan.dimensions.map((dimension) => [dimension.stepName, dimension.state])).toEqual([
      ["labels", "at-source"],
      ["lane", "at-source"],
      ["reason:needsInfoReason", "at-source"],
    ]);
    const labels = plan.dimensions[0];
    expect(labels.removals).toEqual(["status/ready"]);
    expect(labels.additions).toEqual(["status/backlog"]);
  });

  it("reports already-undone when every dimension sits at its target", () => {
    const plan = planUndo({
      snapshots: [LABELS_ROW, LANE_ROW, REASON_ROW],
      liveLabels: ["status/backlog"],
      liveIssue: { currentLane: "backlog", needsInfoReason: null, blockedReason: null, notReadyReason: null },
    });
    expect(plan.state).toBe("already-undone");
    expect(plan.dimensions.every((dimension) => dimension.state === "at-target")).toBe(true);
  });

  it("refuses on drift when a foreign label appeared", () => {
    const plan = planUndo({
      snapshots: [LABELS_ROW],
      liveLabels: ["status/ready", "owner/alice"],
      liveIssue: LIVE_ISSUE,
    });
    expect(plan.state).toBe("drift");
    expect(plan.reason).toBe("drift");
  });

  it("refuses on drift when an untouched label was removed", () => {
    const row = snapshot({
      stepName: "labels",
      labelsBefore: ["status/backlog", "type/bug"],
      labelsAfter: ["status/ready", "type/bug"],
    });
    const plan = planUndo({ snapshots: [row], liveLabels: ["status/ready"], liveIssue: LIVE_ISSUE });
    expect(plan.state).toBe("drift");
    expect(plan.reason).toBe("drift");
  });

  it("refuses on drift when a local column moved away from both sides", () => {
    const plan = planUndo({
      snapshots: [LANE_ROW],
      liveLabels: ["status/ready"],
      liveIssue: { ...LIVE_ISSUE, currentLane: "escalated" },
    });
    expect(plan.state).toBe("drift");
  });

  it("refuses an unsupported mutation class", () => {
    const plan = planUndo({
      snapshots: [snapshot({ stepName: "title" })],
      liveLabels: ["status/ready"],
      liveIssue: LIVE_ISSUE,
    });
    expect(plan.state).toBe("unsupported");
    expect(plan.reason).toBe("unsupported_mutation_class");
  });

  it("refuses when the live labels are unreadable", () => {
    const plan = planUndo({ snapshots: [LABELS_ROW], liveLabels: null, liveIssue: LIVE_ISSUE });
    expect(plan.state).toBe("unavailable");
    expect(plan.reason).toBe("labels_unavailable");
  });

  it("refuses when there is no snapshot at all", () => {
    const plan = planUndo({ snapshots: [], liveLabels: ["status/ready"], liveIssue: LIVE_ISSUE });
    expect(plan.state).toBe("unavailable");
    expect(plan.reason).toBe("no_inverse");
  });

  it("keeps only the rows the latest landing receipt covers", () => {
    const rows = [
      LABELS_ROW,
      snapshot({ stepName: "lane", laneBefore: "backlog", laneAfter: "normal", groomingRunId: "run-0" }),
      snapshot({ stepName: "reason:blockedReason", invalidated: true, groomingRunId: RUN_ID }),
    ];
    expect(selectConsumableSnapshots(rows, RUN_ID).map((row) => row.stepName)).toEqual(["labels"]);
    expect(selectConsumableSnapshots(rows, null)).toEqual([]);
  });

  it("computes only the remaining work after a partially applied undo", () => {
    const row = snapshot({
      stepName: "labels",
      labelsBefore: ["status/backlog", "type/bug"],
      labelsAfter: ["status/ready", "type/bug"],
    });
    // The undo already removed "status/ready" but has not restored "status/backlog".
    const plan = planUndo({ snapshots: [row], liveLabels: ["type/bug"], liveIssue: LIVE_ISSUE });
    const labels = plan.dimensions[0];
    expect(labels.state).toBe("partial");
    expect(labels.removals).toEqual([]);
    expect(labels.additions).toEqual(["status/backlog"]);
  });
});

describe("applyUndo", () => {
  it("removes and restores the labels and writes the local columns behind the locked restore", async () => {
    const { store, audits, restores } = fakeStore();
    const { github, calls } = fakeGitHub({ postWriteLabels: ["status/backlog"] });
    const plan = planUndo({
      snapshots: [LABELS_ROW, LANE_ROW, REASON_ROW],
      liveLabels: ["status/ready"],
      liveIssue: LIVE_ISSUE,
    });

    const execution = await applyUndo({
      plan,
      github,
      store,
      fence: fakeFence(),
      applicationKey: KEY,
      repoFullName: "org/repo",
      issueNumber: 42,
      issueId: "issue-1",
      actor: "operator@example.com",
      note: "operator asked for it",
      snapshots: [LABELS_ROW, LANE_ROW, REASON_ROW],
      observedLabelsBefore: ["status/ready"],
      landingRunId: RUN_ID,
    });

    expect(execution.outcome).toBe("complete");
    expect(calls).toEqual(["remove:status/ready", "add:status/backlog"]);
    expect(restores).toEqual([
      {
        issueId: "issue-1",
        columns: [
          { column: "currentLane", restore: "backlog", expectedSource: "normal" },
          { column: "needsInfoReason", restore: null, expectedSource: "needs the acceptance criteria" },
        ],
      },
    ]);
    expect(execution.steps.map((step) => [step.step, step.status])).toEqual([
      ["labels", "applied"],
      ["lane", "applied"],
      ["reason:needsInfoReason", "applied"],
    ]);
    expect(execution.auditLogId).toBe("audit-1");

    expect(audits).toHaveLength(1);
    const audit = audits[0];
    expect(audit.action).toBe("groomer_undo");
    expect(audit.actor).toBe("operator@example.com");
    expect(audit.repoFullName).toBe("org/repo");
    expect(audit.issueNumber).toBe(42);
    expect(audit.issueId).toBe("issue-1");
    expect(audit.success).toBe(true);
    expect(audit.errorMessage).toBeNull();
    // The observed live state on both sides, not the snapshot endpoints.
    expect(audit.beforeLabels).toEqual(["status/ready"]);
    expect(audit.afterLabels).toEqual(["status/backlog"]);
    const notes = JSON.parse(audit.notes) as { applicationKey: string; outcome: string; labelsPostState: string; note: string };
    expect(notes.applicationKey).toBe(KEY);
    expect(notes.outcome).toBe("complete");
    expect(notes.labelsPostState).toBe("observed");
    expect(notes.note).toBe("operator asked for it");
  });

  it("records a noop for a dimension that is already restored", async () => {
    const { store } = fakeStore();
    const { github, calls } = fakeGitHub({ labels: ["status/backlog"] });
    const plan = planUndo({
      snapshots: [LABELS_ROW, LANE_ROW],
      liveLabels: ["status/backlog"],
      liveIssue: { ...LIVE_ISSUE, currentLane: "backlog" },
    });

    const execution = await applyUndo({
      plan,
      github,
      store,
      fence: fakeFence(),
      applicationKey: KEY,
      repoFullName: "org/repo",
      issueNumber: 42,
      issueId: "issue-1",
      actor: "operator",
      snapshots: [LABELS_ROW, LANE_ROW],
      observedLabelsBefore: ["status/backlog"],
      landingRunId: RUN_ID,
    });

    expect(execution.outcome).toBe("complete");
    expect(calls).toEqual([]);
    expect(execution.steps.map((step) => [step.step, step.status])).toEqual([
      ["labels", "noop"],
      ["lane", "noop"],
    ]);
  });

  it("reports a partial outcome when a label write fails mid-flight", async () => {
    const { store, audits, restores } = fakeStore();
    const { github } = fakeGitHub({ failOnCall: 2 });
    const plan = planUndo({
      snapshots: [LABELS_ROW, LANE_ROW],
      liveLabels: ["status/ready"],
      liveIssue: LIVE_ISSUE,
    });

    const execution = await applyUndo({
      plan,
      github,
      store,
      fence: fakeFence(),
      applicationKey: KEY,
      repoFullName: "org/repo",
      issueNumber: 42,
      issueId: "issue-1",
      actor: "operator",
      snapshots: [LABELS_ROW, LANE_ROW],
      observedLabelsBefore: ["status/ready"],
      landingRunId: RUN_ID,
    });

    expect(execution.outcome).toBe("partial");
    expect(execution.steps).toHaveLength(1);
    expect(execution.steps[0].step).toBe("labels");
    expect(execution.steps[0].status).toBe("failed");
    expect(execution.steps[0].detail).toContain("GitHub API error");
    // The later steps were not attempted.
    expect(restores).toEqual([]);

    const notes = JSON.parse(audits[0].notes) as { outcome: string; steps: Array<{ step: string; status: string }> };
    expect(notes.outcome).toBe("partial");
    expect(notes.steps[0].status).toBe("failed");
    expect(audits[0].success).toBe(false);
    expect(audits[0].errorMessage).toContain("GitHub API error");
  });

  it("reports a conservative partial when the first write fails and the post-state cannot be confirmed", async () => {
    const { store, audits } = fakeStore();
    const { github } = fakeGitHub({ failOnCall: 1 });
    const plan = planUndo({
      snapshots: [LABELS_ROW],
      liveLabels: ["status/ready"],
      liveIssue: LIVE_ISSUE,
    });

    const execution = await applyUndo({
      plan,
      github,
      store,
      fence: fakeFence(),
      applicationKey: KEY,
      repoFullName: "org/repo",
      issueNumber: 42,
      issueId: "issue-1",
      actor: "operator",
      snapshots: [LABELS_ROW],
      observedLabelsBefore: ["status/ready"],
      landingRunId: RUN_ID,
    });

    // The write was attempted and its post-state is unknown — a possible landed
    // write, never a proven nothing-landed failure (#1738 review).
    expect(execution.outcome).toBe("partial");
    const notes = JSON.parse(audits[0].notes) as { outcome: string; labelsPostState: string };
    expect(notes.outcome).toBe("partial");
    expect(notes.labelsPostState).toBe("unknown");
    expect(audits[0].success).toBe(false);
  });

  it("reports a partial when the first write commits but its response is lost (#1738 review)", async () => {
    const { store, audits } = fakeStore();
    // The removal committed on GitHub (status/ready gone) even though the call
    // threw; the confirmation re-read shows the inverse progress.
    const { github } = fakeGitHub({ failOnCall: 1, postWriteLabels: [] });
    const plan = planUndo({
      snapshots: [LABELS_ROW],
      liveLabels: ["status/ready"],
      liveIssue: LIVE_ISSUE,
    });

    const execution = await applyUndo({
      plan,
      github,
      store,
      fence: fakeFence(),
      applicationKey: KEY,
      repoFullName: "org/repo",
      issueNumber: 42,
      issueId: "issue-1",
      actor: "operator",
      snapshots: [LABELS_ROW],
      observedLabelsBefore: ["status/ready"],
      landingRunId: RUN_ID,
    });

    expect(execution.outcome).toBe("partial");
    expect(audits[0].afterLabels).toEqual([]);
    const notes = JSON.parse(audits[0].notes) as { outcome: string; labelsPostState: string };
    expect(notes.outcome).toBe("partial");
    expect(notes.labelsPostState).toBe("observed");
  });

  it("fails only for a proven no-write: the first write fails and the re-read shows no movement", async () => {
    const { store, audits } = fakeStore();
    // The write threw before landing anything, and the confirmation re-read
    // proves the labels are unchanged — nothing landed, so it is not partial.
    const { github } = fakeGitHub({ failOnCall: 1, postWriteLabels: ["status/ready"] });
    const plan = planUndo({
      snapshots: [LABELS_ROW],
      liveLabels: ["status/ready"],
      liveIssue: LIVE_ISSUE,
    });

    const execution = await applyUndo({
      plan,
      github,
      store,
      fence: fakeFence(),
      applicationKey: KEY,
      repoFullName: "org/repo",
      issueNumber: 42,
      issueId: "issue-1",
      actor: "operator",
      snapshots: [LABELS_ROW],
      observedLabelsBefore: ["status/ready"],
      landingRunId: RUN_ID,
    });

    expect(execution.outcome).toBe("failed");
    const notes = JSON.parse(audits[0].notes) as { outcome: string; labelsPostState: string };
    expect(notes.outcome).toBe("failed");
    expect(notes.labelsPostState).toBe("observed");
    expect(audits[0].success).toBe(false);
  });

  it("reports failed and writes nothing when the fence reports the guard lost (#1738 review)", async () => {
    const { store, audits, restores } = fakeStore();
    const { github, calls } = fakeGitHub({ postWriteLabels: ["status/backlog"] });
    const plan = planUndo({
      snapshots: [LABELS_ROW, LANE_ROW],
      liveLabels: ["status/ready"],
      liveIssue: LIVE_ISSUE,
    });

    const execution = await applyUndo({
      plan,
      github,
      store,
      fence: fakeFence({ guardLost: true }),
      applicationKey: KEY,
      repoFullName: "org/repo",
      issueNumber: 42,
      issueId: "issue-1",
      actor: "operator",
      snapshots: [LABELS_ROW, LANE_ROW],
      observedLabelsBefore: ["status/ready"],
      landingRunId: RUN_ID,
    });

    // The anchor moved on before the writes could start: the forge function
    // never ran, no label was written, and the local restore did not follow.
    expect(calls).toEqual([]);
    expect(execution.outcome).toBe("failed");
    expect(execution.steps.map((step) => [step.step, step.status])).toEqual([["labels", "failed"]]);
    expect(execution.steps[0].detail).toContain("taken over");
    expect(restores).toEqual([]);
    expect(audits).toHaveLength(1);
    expect(audits[0].success).toBe(false);
    expect(audits[0].errorMessage).toContain("taken over");
  });

  it("reports partial when the locked restore refuses after the labels landed", async () => {
    const { store, audits } = fakeStore({ restoreResult: { status: "refused", reason: "drift" } });
    const { github, calls } = fakeGitHub({ postWriteLabels: ["status/backlog"] });
    const plan = planUndo({
      snapshots: [LABELS_ROW, LANE_ROW],
      liveLabels: ["status/ready"],
      liveIssue: LIVE_ISSUE,
    });

    const execution = await applyUndo({
      plan,
      github,
      store,
      fence: fakeFence(),
      applicationKey: KEY,
      repoFullName: "org/repo",
      issueNumber: 42,
      issueId: "issue-1",
      actor: "operator",
      snapshots: [LABELS_ROW, LANE_ROW],
      observedLabelsBefore: ["status/ready"],
      landingRunId: RUN_ID,
    });

    // The GitHub writes stand; the local columns were refused by the fence.
    expect(execution.outcome).toBe("partial");
    expect(calls).toEqual(["remove:status/ready", "add:status/backlog"]);
    expect(execution.steps.map((step) => [step.step, step.status])).toEqual([
      ["labels", "applied"],
      ["lane", "failed"],
    ]);
    expect(execution.steps[1].detail).toContain("drifted");
    expect(audits[0].success).toBe(false);
  });

  it("reports failed when the locked restore refuses with nothing written", async () => {
    const { store, audits } = fakeStore({ restoreResult: { status: "refused", reason: "stale_receipt" } });
    const { github, calls } = fakeGitHub({ labels: ["status/backlog"] });
    const plan = planUndo({
      snapshots: [LABELS_ROW, LANE_ROW],
      liveLabels: ["status/backlog"],
      liveIssue: LIVE_ISSUE,
    });

    const execution = await applyUndo({
      plan,
      github,
      store,
      fence: fakeFence(),
      applicationKey: KEY,
      repoFullName: "org/repo",
      issueNumber: 42,
      issueId: "issue-1",
      actor: "operator",
      snapshots: [LABELS_ROW, LANE_ROW],
      observedLabelsBefore: ["status/backlog"],
      landingRunId: RUN_ID,
    });

    expect(execution.outcome).toBe("failed");
    expect(calls).toEqual([]);
    expect(execution.steps.map((step) => [step.step, step.status])).toEqual([
      ["labels", "noop"],
      ["lane", "failed"],
    ]);
    expect(execution.steps[1].detail).toContain("landing receipt");
    expect(audits[0].success).toBe(false);
  });

  it("records the observed live labels for a lane-only undo, never empty ones", async () => {
    const { store, audits } = fakeStore();
    const { github } = fakeGitHub({ labels: ["status/ready", "owner/alice"] });
    const plan = planUndo({
      snapshots: [LANE_ROW],
      liveLabels: ["status/ready", "owner/alice"],
      liveIssue: LIVE_ISSUE,
    });

    const execution = await applyUndo({
      plan,
      github,
      store,
      fence: fakeFence(),
      applicationKey: KEY,
      repoFullName: "org/repo",
      issueNumber: 42,
      issueId: "issue-1",
      actor: "operator",
      snapshots: [LANE_ROW],
      observedLabelsBefore: ["status/ready", "owner/alice"],
      landingRunId: RUN_ID,
    });

    expect(execution.outcome).toBe("complete");
    // The audit's label fields carry the observed live set on both sides:
    // the undo touched no labels, and it says so truthfully.
    expect(audits[0].beforeLabels).toEqual(["status/ready", "owner/alice"]);
    expect(audits[0].afterLabels).toEqual(["status/ready", "owner/alice"]);
    const notes = JSON.parse(audits[0].notes) as { labelsPostState: string };
    expect(notes.labelsPostState).toBe("unchanged");
  });

  it("keeps the post state explicitly unknown when the confirmation re-read fails", async () => {
    const { store, audits } = fakeStore();
    const { github } = fakeGitHub({ failFetchAfterWrite: true });
    const plan = planUndo({
      snapshots: [LABELS_ROW],
      liveLabels: ["status/ready"],
      liveIssue: LIVE_ISSUE,
    });

    const execution = await applyUndo({
      plan,
      github,
      store,
      fence: fakeFence(),
      applicationKey: KEY,
      repoFullName: "org/repo",
      issueNumber: 42,
      issueId: "issue-1",
      actor: "operator",
      snapshots: [LABELS_ROW],
      observedLabelsBefore: ["status/ready"],
      landingRunId: RUN_ID,
    });

    expect(execution.outcome).toBe("complete");
    // The written post state could not be confirmed: the audit keeps the last
    // observed set and flags the state unknown — never the plan's target.
    expect(audits[0].beforeLabels).toEqual(["status/ready"]);
    expect(audits[0].afterLabels).toEqual(["status/ready"]);
    const notes = JSON.parse(audits[0].notes) as { labelsPostState: string };
    expect(notes.labelsPostState).toBe("unknown");
  });

  it("does not report a plain success when the audit write fails", async () => {
    const { store } = fakeStore({ auditFails: true });
    const { github } = fakeGitHub({ postWriteLabels: ["status/backlog"] });
    const plan = planUndo({
      snapshots: [LABELS_ROW],
      liveLabels: ["status/ready"],
      liveIssue: LIVE_ISSUE,
    });

    const execution = await applyUndo({
      plan,
      github,
      store,
      fence: fakeFence(),
      applicationKey: KEY,
      repoFullName: "org/repo",
      issueNumber: 42,
      issueId: "issue-1",
      actor: "operator",
      snapshots: [LABELS_ROW],
      observedLabelsBefore: ["status/ready"],
      landingRunId: RUN_ID,
    });

    expect(execution.outcome).toBe("partial");
    expect(execution.auditLogId).toBeNull();
  });
});

describe("undoGroomingApplication", () => {
  it("undoes an applied mutation under the issue guard and records the audit entry", async () => {
    const { store, audits, restores } = fakeStore();
    const { github, calls } = fakeGitHub({ postWriteLabels: ["status/backlog"] });
    const application = fakeApplicationStore({ status: "applied", attempts: 1 });
    const guard = fakeMutationGuard();

    const result = await undoGroomingApplication(
      { store: store, github: github, applicationStore: application.store, mutationGuard: guard },
      { applicationKey: KEY, actor: "operator@example.com", note: "wrong lane" },
    );

    expect(result.status).toBe("completed");
    if (result.status !== "completed") return;
    expect(result.outcome).toBe("complete");
    expect(result.applicationKey).toBe(KEY);
    expect(result.repoFullName).toBe("org/repo");
    expect(result.issueNumber).toBe(42);
    expect(result.auditLogId).toBe("audit-1");
    expect(guard.operations).toEqual(["groom-undo"]);
    expect(calls).toEqual(["remove:status/ready", "add:status/backlog"]);
    expect(restores).toHaveLength(1);
    expect(audits[0].action).toBe("groomer_undo");
    expect(audits[0].actor).toBe("operator@example.com");
    expect(audits[0].success).toBe(true);
    const notes = JSON.parse(audits[0].notes) as { applicationKey: string; outcome: string };
    expect(notes.applicationKey).toBe(KEY);
    expect(notes.outcome).toBe("complete");
  });

  it("refuses when another issue mutation holds the guard", async () => {
    const { store, audits } = fakeStore();
    const { github, calls } = fakeGitHub();
    const application = fakeApplicationStore({ status: "applied", attempts: 1 });
    const guard = fakeMutationGuard({ busy: true });

    const result = await undoGroomingApplication(
      { store: store, github: github, applicationStore: application.store, mutationGuard: guard },
      { applicationKey: KEY, actor: "operator" },
    );

    expect(result.status).toBe("refused");
    if (result.status !== "refused") return;
    expect(result.reason).toBe("busy");
    // The key was never claimed and nothing was written.
    expect(application.state.attempts).toBe(1);
    expect(calls).toEqual([]);
    expect(audits).toEqual([]);
  });

  it("is idempotent when the first undo left a receipt: a repeated undo writes nothing", async () => {
    const { store, audits, restores } = fakeStore({
      issue: { currentLane: "backlog", needsInfoReason: null, blockedReason: null, notReadyReason: null },
      auditNotes: [JSON.stringify({ applicationKey: KEY, outcome: "complete" })],
    });
    const { github, calls } = fakeGitHub({ labels: ["status/backlog"] });
    const application = fakeApplicationStore({ status: "applied", attempts: 1 });

    const result = await undoGroomingApplication(
      { store: store, github: github, applicationStore: application.store, mutationGuard: fakeMutationGuard() },
      { applicationKey: KEY, actor: "operator" },
    );

    expect(result.status).toBe("completed");
    if (result.status !== "completed") return;
    expect(result.outcome).toBe("already_undone");
    expect(result.auditLogId).toBeNull();
    expect(calls).toEqual([]);
    expect(restores).toEqual([]);
    expect(audits).toEqual([]);
  });

  it("reconciles durably when the state is at target but no undo receipt exists", async () => {
    const { store, audits } = fakeStore({
      issue: { currentLane: "backlog", needsInfoReason: null, blockedReason: null, notReadyReason: null },
      auditNotes: [],
    });
    const { github, calls } = fakeGitHub({ labels: ["status/backlog"] });
    const application = fakeApplicationStore({ status: "applied", attempts: 1 });

    const result = await undoGroomingApplication(
      { store: store, github: github, applicationStore: application.store, mutationGuard: fakeMutationGuard() },
      { applicationKey: KEY, actor: "operator" },
    );

    expect(result.status).toBe("completed");
    if (result.status !== "completed") return;
    expect(result.outcome).toBe("already_undone");
    // The missing receipt is reconciled with a durable, truthful audit row
    // instead of passing as a silent success.
    expect(result.auditLogId).toBe("audit-1");
    expect(calls).toEqual([]);
    expect(audits).toHaveLength(1);
    expect(audits[0].beforeLabels).toEqual(["status/backlog"]);
    expect(audits[0].afterLabels).toEqual(["status/backlog"]);
    expect(audits[0].success).toBe(true);
    const notes = JSON.parse(audits[0].notes) as { applicationKey: string; outcome: string; reconciled: boolean };
    expect(notes.applicationKey).toBe(KEY);
    expect(notes.outcome).toBe("already_undone");
    expect(notes.reconciled).toBe(true);
  });

  it("refuses on drift without writing anything", async () => {
    const { store, audits, restores } = fakeStore();
    const { github, calls } = fakeGitHub({ labels: ["status/ready", "owner/alice"] });
    const application = fakeApplicationStore({ status: "applied", attempts: 1 });

    const result = await undoGroomingApplication(
      { store: store, github: github, applicationStore: application.store, mutationGuard: fakeMutationGuard() },
      { applicationKey: KEY, actor: "operator" },
    );

    expect(result.status).toBe("refused");
    if (result.status !== "refused") return;
    expect(result.reason).toBe("drift");
    expect(calls).toEqual([]);
    expect(restores).toEqual([]);
    expect(audits).toEqual([]);
  });

  it("refuses when no consumable snapshot exists", async () => {
    const { store, audits } = fakeStore({ landingRunId: null });
    const { github, calls } = fakeGitHub();
    const application = fakeApplicationStore({ status: "applied", attempts: 1 });

    const result = await undoGroomingApplication(
      { store: store, github: github, applicationStore: application.store, mutationGuard: fakeMutationGuard() },
      { applicationKey: KEY, actor: "operator" },
    );

    expect(result.status).toBe("refused");
    if (result.status !== "refused") return;
    expect(result.reason).toBe("no_inverse");
    expect(calls).toEqual([]);
    expect(audits).toEqual([]);
  });

  it("refuses an unknown application", async () => {
    const { store } = fakeStore({ record: null });
    const { github } = fakeGitHub();
    const application = fakeApplicationStore({ status: "applied", attempts: 1 });

    const result = await undoGroomingApplication(
      { store: store, github: github, applicationStore: application.store, mutationGuard: fakeMutationGuard() },
      { applicationKey: KEY, actor: "operator" },
    );

    expect(result.status).toBe("refused");
    if (result.status !== "refused") return;
    expect(result.reason).toBe("unknown_application");
    // No row matched, so the refusal cannot name a repo or issue (#1738 review).
    expect(result.application).toBeNull();
  });

  it("refuses while another worker holds the issue", async () => {
    const { store } = fakeStore({ leases: [{ agentName: "alpha" }] });
    const { github, calls } = fakeGitHub();
    const application = fakeApplicationStore({ status: "applied", attempts: 1 });

    const result = await undoGroomingApplication(
      { store: store, github: github, applicationStore: application.store, mutationGuard: fakeMutationGuard() },
      { applicationKey: KEY, actor: "operator" },
    );

    expect(result.status).toBe("refused");
    if (result.status !== "refused") return;
    expect(result.reason).toBe("issue_claimed");
    expect(calls).toEqual([]);
  });

  it("refuses while a groomer run holds a fresh lease on the issue", async () => {
    // The groomer's own lease no longer slips past the undo (#1738 review):
    // a live holder may still write labels or local state underneath it.
    const { store } = fakeStore({ leases: [{ agentName: "hosted-groomer" }] });
    const { github } = fakeGitHub();
    const application = fakeApplicationStore({ status: "applied", attempts: 1 });

    const result = await undoGroomingApplication(
      { store: store, github: github, applicationStore: application.store, mutationGuard: fakeMutationGuard() },
      { applicationKey: KEY, actor: "operator" },
    );

    expect(result.status).toBe("refused");
    if (result.status !== "refused") return;
    expect(result.reason).toBe("issue_claimed");
    expect(application.state.attempts).toBe(1);
  });

  it("refuses an application that landed decomposition or closure", async () => {
    // The structural inverse is refused from the application's own recorded
    // steps: undoing the labels would drop the umbrella or the done-status
    // while the children or the closure stand.
    for (const steps of [
      { children: { status: "applied", children: { created: [{ key: "k", number: 2, url: "u" }], reused: [] } } },
      { close: { status: "applied" } },
      { close: { status: "replayed" } },
      { children: { status: "failed", children: { created: [{ key: "k", number: 2, url: "u" }], reused: [] } } },
    ]) {
      const { store, audits } = fakeStore({ record: defaultRecord({ steps }) });
      const { github, calls } = fakeGitHub();
      const application = fakeApplicationStore({ status: "applied", attempts: 1 });
      const guard = fakeMutationGuard();

      const result = await undoGroomingApplication(
        { store: store, github: github, applicationStore: application.store, mutationGuard: guard },
        { applicationKey: KEY, actor: "operator" },
      );

      expect(result.status).toBe("refused");
      if (result.status !== "refused") return;
      expect(result.reason).toBe("unsupported_mutation_class");
      expect(calls).toEqual([]);
      expect(audits).toEqual([]);
      expect(guard.operations).toEqual([]);
      expect(application.state.attempts).toBe(1);
    }
  });

  it("refuses when the key is held by a fresh application attempt", async () => {
    const { store } = fakeStore({
      record: defaultRecord({ status: "in_progress", attempts: 2, updatedAt: new Date() }),
    });
    const { github } = fakeGitHub();
    const application = fakeApplicationStore({ status: "in_progress", attempts: 2 });

    const result = await undoGroomingApplication(
      { store: store, github: github, applicationStore: application.store, mutationGuard: fakeMutationGuard() },
      { applicationKey: KEY, actor: "operator" },
    );

    expect(result.status).toBe("refused");
    if (result.status !== "refused") return;
    expect(result.reason).toBe("busy");
    // The refusal names the application it resolved, so the operator can see
    // which repo and issue it concerns (#1738 review).
    expect(result.application).toEqual({ repoFullName: "org/repo", issueNumber: 42 });
  });

  it("refuses when the undo lock cannot be taken", async () => {
    const { store } = fakeStore();
    const { github, calls } = fakeGitHub();
    const application = fakeApplicationStore({ status: "applied", attempts: 1 });
    application.refuse();

    const result = await undoGroomingApplication(
      { store: store, github: github, applicationStore: application.store, mutationGuard: fakeMutationGuard() },
      { applicationKey: KEY, actor: "operator" },
    );

    expect(result.status).toBe("refused");
    if (result.status !== "refused") return;
    expect(result.reason).toBe("busy");
    expect(calls).toEqual([]);
  });

  it("holds the key in_progress while it writes, so a grooming attempt reads it as busy", async () => {
    const { store } = fakeStore();
    const application = fakeApplicationStore({ status: "applied", attempts: 1 });
    const statusDuringWrite: string[] = [];
    const github: UndoGitHub = {
      fetchLabels: async () => ["status/ready"],
      removeLabel: async () => {
        statusDuringWrite.push(application.state.status);
      },
      addLabel: async () => {
        statusDuringWrite.push(application.state.status);
      },
    };

    await undoGroomingApplication(
      { store, github, applicationStore: application.store, mutationGuard: fakeMutationGuard() },
      { applicationKey: KEY, actor: "operator" },
    );

    // `in_progress` is the state an application attempt reads as busy.
    expect(statusDuringWrite).toEqual(["in_progress", "in_progress"]);
    // The undo reversed the mutation, so the row no longer claims it is in
    // effect: a later same-key application re-applies it instead of replaying
    // it (#1738 review).
    expect(application.state.status).toBe("undone");
  });

  it("releases the lock fenced to the undo's own attempt version", async () => {
    const { store } = fakeStore();
    const { github } = fakeGitHub({ postWriteLabels: ["status/backlog"] });
    const application = fakeApplicationStore({ status: "applied", attempts: 1 });

    await undoGroomingApplication(
      { store: store, github: github, applicationStore: application.store, mutationGuard: fakeMutationGuard() },
      { applicationKey: KEY, actor: "operator" },
    );

    expect(application.released).toEqual(["undone"]);
    expect(application.missed).toEqual([]);
    expect(application.state.status).toBe("undone");
    expect(application.state.attempts).toBe(2);
  });

  it("reports the computed outcome when the key release fails (#1738 review)", async () => {
    // The audit row already holds the durable truth: a failed release must
    // not discard the outcome into a bare 500. The key keeps the claim this
    // undo took — conservative until its window expires, when a retry
    // converges — so the release failure stays visible in the key's state.
    const { store, audits } = fakeStore();
    const { github } = fakeGitHub({ postWriteLabels: ["status/backlog"] });
    const application = fakeApplicationStore({ status: "applied", attempts: 1 }, { releaseFails: true });

    const result = await undoGroomingApplication(
      { store, github, applicationStore: application.store, mutationGuard: fakeMutationGuard() },
      { applicationKey: KEY, actor: "operator" },
    );

    expect(result.status).toBe("completed");
    if (result.status !== "completed") return;
    expect(result.outcome).toBe("complete");
    expect(result.auditLogId).toBe("audit-1");
    expect(audits).toHaveLength(1);
    expect(application.released).toEqual([]);
    expect(application.state.status).toBe("in_progress");
  });

  it("reports the computed outcome when the guard's cleanup fails after the undo completed (#1738 review)", async () => {
    // The guard deletes its anchor on a leaked throw, but its own cleanup
    // failing there must not discard the computed, audited truth.
    const { store, audits } = fakeStore();
    const { github } = fakeGitHub({ postWriteLabels: ["status/backlog"] });
    const application = fakeApplicationStore({ status: "applied", attempts: 1 });

    const result = await undoGroomingApplication(
      {
        store,
        github,
        applicationStore: application.store,
        mutationGuard: fakeMutationGuard({ throwAfterComplete: true }),
      },
      { applicationKey: KEY, actor: "operator" },
    );

    expect(result.status).toBe("completed");
    if (result.status !== "completed") return;
    expect(result.outcome).toBe("complete");
    expect(result.auditLogId).toBe("audit-1");
    expect(audits).toHaveLength(1);
    // The key release landed inside the undo, before the guard's cleanup ran.
    expect(application.released).toEqual(["undone"]);
  });

  it("propagates a guard failure that happened before the undo completed", async () => {
    // Nothing landed and no outcome was computed, so the route's catch-all
    // (a bare 500) is the honest answer: the capture must not swallow it.
    const { store, audits } = fakeStore();
    const { github } = fakeGitHub();
    const application = fakeApplicationStore({ status: "applied", attempts: 1 });
    const guard = fakeMutationGuard();
    guard.withGuard = async () => {
      throw new Error("guard acquisition failed");
    };

    await expect(
      undoGroomingApplication(
        { store, github, applicationStore: application.store, mutationGuard: guard },
        { applicationKey: KEY, actor: "operator" },
      ),
    ).rejects.toThrow("guard acquisition failed");
    expect(audits).toEqual([]);
  });

  it("does not overwrite a successor that claimed the key mid-undo", async () => {
    const { store } = fakeStore();
    const application = fakeApplicationStore({ status: "applied", attempts: 1 });
    // A successor resumes the key while the undo writes: its CAS bumps the
    // attempt version, so the undo's fenced release matches nothing.
    const github: UndoGitHub = {
      fetchLabels: async () => ["status/ready"],
      removeLabel: async () => {
        application.bumpAttempts();
      },
      addLabel: async () => {},
    };

    await undoGroomingApplication(
      { store, github, applicationStore: application.store, mutationGuard: fakeMutationGuard() },
      { applicationKey: KEY, actor: "operator" },
    );

    expect(application.released).toEqual([]);
    expect(application.missed).toEqual(["undone"]);
    expect(application.state.status).toBe("in_progress");
    expect(application.state.attempts).toBe(3);
  });

  it("leaves the application row claiming no mutation after a complete undo", async () => {
    // The row must stop claiming the mutation is in effect: its status says
    // so and its recorded label write is no longer landed, so a later
    // same-key application writes the labels again instead of replaying them.
    const { store } = fakeStore({ record: defaultRecord({ steps: { labels: { status: "applied" } } }) });
    const { github } = fakeGitHub({ postWriteLabels: ["status/backlog"] });
    const application = fakeApplicationStore({ status: "applied", attempts: 1 });

    const result = await undoGroomingApplication(
      { store, github, applicationStore: application.store, mutationGuard: fakeMutationGuard() },
      { applicationKey: KEY, actor: "operator" },
    );

    expect(result.status).toBe("completed");
    if (result.status !== "completed") return;
    expect(result.outcome).toBe("complete");
    expect(application.released).toEqual(["undone"]);
    expect(application.state.status).toBe("undone");
    expect(application.state.steps?.labels?.status).toBe("undone");
  });

  it("keeps the application row claiming the mutation after an undo that landed nothing", async () => {
    // Nothing landed: the mutation is still in effect, so the key keeps its
    // pre-undo status and its recorded steps stay as they were.
    const { store } = fakeStore({ record: defaultRecord({ steps: { labels: { status: "applied" } } }) });
    const { github } = fakeGitHub({ failOnCall: 1, postWriteLabels: ["status/ready"] });
    const application = fakeApplicationStore({ status: "applied", attempts: 1 });

    const result = await undoGroomingApplication(
      { store, github, applicationStore: application.store, mutationGuard: fakeMutationGuard() },
      { applicationKey: KEY, actor: "operator" },
    );

    expect(result.status).toBe("completed");
    if (result.status !== "completed") return;
    expect(result.outcome).toBe("failed");
    expect(application.released).toEqual(["applied"]);
    expect(application.state.status).toBe("applied");
    expect(application.state.steps).toBeUndefined();
  });

  it("stops the application row claiming the mutation after a partial undo that reversed the labels", async () => {
    // The label write landed but the local restore was refused: the mutation
    // is only half reversed, yet the labels are no longer in effect, so the
    // row must not claim the mutation stands and its recorded label write must
    // no longer claim to have landed — a later same-key application replays
    // the row as "applied" and would skip the reversed labels (#1738 review).
    const { store } = fakeStore({
      record: defaultRecord({ steps: { labels: { status: "applied" } } }),
      restoreResult: { status: "refused", reason: "drift" },
    });
    const { github } = fakeGitHub({ postWriteLabels: ["status/backlog"] });
    const application = fakeApplicationStore({ status: "applied", attempts: 1 });

    const result = await undoGroomingApplication(
      { store, github, applicationStore: application.store, mutationGuard: fakeMutationGuard() },
      { applicationKey: KEY, actor: "operator" },
    );

    expect(result.status).toBe("completed");
    if (result.status !== "completed") return;
    expect(result.outcome).toBe("partial");
    expect(application.released).toEqual(["undone"]);
    expect(application.state.status).toBe("undone");
    expect(application.state.steps?.labels?.status).toBe("undone");
  });

  it("stops the application row claiming the mutation when a failed label write is unproven", async () => {
    // The write was attempted and its post-state could not be confirmed: the
    // recorded label write is unproven, not proven landed, so the applier must
    // write the labels again rather than replay a write that may no longer
    // stand (#1738 review).
    const { store } = fakeStore({ record: defaultRecord({ steps: { labels: { status: "applied" } } }) });
    const { github } = fakeGitHub({ failOnCall: 1, failFetchAfterWrite: true });
    const application = fakeApplicationStore({ status: "applied", attempts: 1 });

    const result = await undoGroomingApplication(
      { store, github, applicationStore: application.store, mutationGuard: fakeMutationGuard() },
      { applicationKey: KEY, actor: "operator" },
    );

    expect(result.status).toBe("completed");
    if (result.status !== "completed") return;
    expect(result.outcome).toBe("partial");
    expect(application.released).toEqual(["undone"]);
    expect(application.state.status).toBe("undone");
    expect(application.state.steps?.labels?.status).toBe("undone");
  });

  it("releases the key as undone when the state was already undone", async () => {
    // The mutation is not in effect, so the row must not claim that it is —
    // whether or not the missing receipt had to be reconciled.
    const { store } = fakeStore({
      record: defaultRecord({ steps: { labels: { status: "applied" } } }),
      issue: { currentLane: "backlog", needsInfoReason: null, blockedReason: null, notReadyReason: null },
    });
    const { github } = fakeGitHub({ labels: ["status/backlog"] });
    const application = fakeApplicationStore({ status: "applied", attempts: 1 });

    const result = await undoGroomingApplication(
      { store, github, applicationStore: application.store, mutationGuard: fakeMutationGuard() },
      { applicationKey: KEY, actor: "operator" },
    );

    expect(result.status).toBe("completed");
    if (result.status !== "completed") return;
    expect(result.outcome).toBe("already_undone");
    expect(application.released).toEqual(["undone"]);
    expect(application.state.status).toBe("undone");
    expect(application.state.steps?.labels?.status).toBe("undone");
  });

  it("reports a partial outcome when a label write fails", async () => {
    const { store, audits, restores } = fakeStore();
    const { github } = fakeGitHub({ failOnCall: 2 });
    const application = fakeApplicationStore({ status: "applied", attempts: 1 });

    const result = await undoGroomingApplication(
      { store: store, github: github, applicationStore: application.store, mutationGuard: fakeMutationGuard() },
      { applicationKey: KEY, actor: "operator" },
    );

    expect(result.status).toBe("completed");
    if (result.status !== "completed") return;
    expect(result.outcome).toBe("partial");
    expect(result.auditLogId).toBe("audit-1");
    expect(restores).toEqual([]);
    expect(audits[0].success).toBe(false);
    const notes = JSON.parse(audits[0].notes) as { outcome: string };
    expect(notes.outcome).toBe("partial");
  });

  it("reports failed and releases the key when the anchor is taken over mid-undo (#1738 review)", async () => {
    const { store, audits, restores } = fakeStore();
    const { github, calls } = fakeGitHub({ postWriteLabels: ["status/backlog"] });
    const application = fakeApplicationStore({ status: "applied", attempts: 1 });
    const guard = fakeMutationGuard({ guardLost: true });

    const result = await undoGroomingApplication(
      { store: store, github: github, applicationStore: application.store, mutationGuard: guard },
      { applicationKey: KEY, actor: "operator" },
    );

    expect(result.status).toBe("completed");
    if (result.status !== "completed") return;
    // The fenced region never issued the label writes; the local restore did
    // not follow; the key lock was still released fenced to this attempt.
    expect(calls).toEqual([]);
    expect(guard.fence.regions).toBe(0);
    expect(result.outcome).toBe("failed");
    expect(restores).toEqual([]);
    expect(application.released).toEqual(["applied"]);
    expect(application.state.status).toBe("applied");
    expect(audits[0].success).toBe(false);
  });

  it("never reaches GitHub when the issue row is gone", async () => {
    const { store } = fakeStore({ issue: null });
    const { github, calls } = fakeGitHub();
    const application = fakeApplicationStore({ status: "applied", attempts: 1 });

    const result = await undoGroomingApplication(
      { store: store, github: github, applicationStore: application.store, mutationGuard: fakeMutationGuard() },
      { applicationKey: KEY, actor: "operator" },
    );

    expect(result.status).toBe("refused");
    if (result.status !== "refused") return;
    expect(result.reason).toBe("issue_missing");
    expect(calls).toEqual([]);
  });
});

describe("hasLandedStructuralStep", () => {
  it("reads structural landings from the recorded steps only", () => {
    expect(hasLandedStructuralStep({})).toBe(false);
    expect(hasLandedStructuralStep(null)).toBe(false);
    expect(hasLandedStructuralStep("nonsense")).toBe(false);
    expect(hasLandedStructuralStep({ labels: { status: "applied" } })).toBe(false);
    expect(hasLandedStructuralStep({ comment: { status: "applied" }, content: { status: "applied" } })).toBe(false);
    expect(hasLandedStructuralStep({ close: { status: "applied" } })).toBe(true);
    expect(hasLandedStructuralStep({ close: { status: "replayed" } })).toBe(true);
    expect(hasLandedStructuralStep({ children: { status: "applied" } })).toBe(true);
    expect(hasLandedStructuralStep({ children: { status: "replayed" } })).toBe(true);
    // A failed step carries no structural landing unless children landed.
    expect(hasLandedStructuralStep({ close: { status: "failed" } })).toBe(false);
    expect(hasLandedStructuralStep({ close: { status: "not_attempted" } })).toBe(false);
    expect(hasLandedStructuralStep({ children: { status: "failed" } })).toBe(false);
    // A failed children step still counts when it carried children that landed.
    expect(
      hasLandedStructuralStep({
        children: { status: "failed", children: { created: [{ key: "k", number: 2, url: "u" }], reused: [] } },
      }),
    ).toBe(true);
    expect(
      hasLandedStructuralStep({
        children: { status: "failed", children: { created: [], reused: [{ key: "k", number: 2, url: "u" }] } },
      }),
    ).toBe(true);
  });
});

describe("undoAuditReceiptExists", () => {
  it("matches the application key in the audit notes and fails closed on unreadable rows", () => {
    expect(undoAuditReceiptExists([JSON.stringify({ applicationKey: KEY, outcome: "complete" })], KEY)).toBe(true);
    expect(undoAuditReceiptExists([JSON.stringify({ applicationKey: KEY, outcome: "already_undone" })], KEY)).toBe(true);
    expect(undoAuditReceiptExists([JSON.stringify({ applicationKey: "other", outcome: "complete" })], KEY)).toBe(false);
    expect(undoAuditReceiptExists([null, "not json", "{}"], KEY)).toBe(false);
    expect(undoAuditReceiptExists([], KEY)).toBe(false);
  });

  it("never counts an unsettled attempt as a receipt (#1738 review)", () => {
    // A failed or partial attempt wrote a row naming the key, but it proves
    // nothing about the state: it must never suppress the durable
    // reconciliation of an already-undone state.
    expect(undoAuditReceiptExists([JSON.stringify({ applicationKey: KEY, outcome: "failed" })], KEY)).toBe(false);
    expect(undoAuditReceiptExists([JSON.stringify({ applicationKey: KEY, outcome: "partial" })], KEY)).toBe(false);
    // A row without an outcome is not a settled undo either.
    expect(undoAuditReceiptExists([JSON.stringify({ applicationKey: KEY })], KEY)).toBe(false);
  });
});
