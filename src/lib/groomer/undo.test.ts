import { describe, expect, it } from "vitest";

import {
  applyUndo,
  planUndo,
  selectConsumableSnapshots,
  undoGroomingApplication,
  type UndoApplicationRecord,
  type UndoAuditEntry,
  type UndoGitHub,
  type UndoIssueState,
  type UndoSnapshotRow,
  type UndoStore,
} from "./undo";
import type { ApplicationStore } from "./mutation-applier";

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

interface FakeStore {
  store: UndoStore;
  audits: UndoAuditEntry[];
  writes: Array<{ issueId: string; data: Record<string, unknown> }>;
}

function fakeStore(options: {
  record?: UndoApplicationRecord | null;
  snapshots?: UndoSnapshotRow[];
  landingRunId?: string | null;
  issue?: UndoIssueState | null;
  leases?: Array<{ agentName?: string | null }>;
  auditFails?: boolean;
} = {}): FakeStore {
  const audits: UndoAuditEntry[] = [];
  const writes: Array<{ issueId: string; data: Record<string, unknown> }> = [];
  const record: UndoApplicationRecord | null =
    "record" in options
      ? options.record ?? null
      : {
          applicationKey: KEY,
          issueId: "issue-1",
          repoFullName: "org/repo",
          issueNumber: 42,
          status: "applied",
          attempts: 1,
          updatedAt: new Date("2026-09-25T00:00:00Z"),
        };
  const store: UndoStore = {
    findApplication: async () => record,
    listSnapshots: async () => options.snapshots ?? [LABELS_ROW, LANE_ROW, REASON_ROW],
    latestLandingRunId: async () => (options.landingRunId === undefined ? RUN_ID : options.landingRunId),
    readIssue: async () => (options.issue === undefined ? LIVE_ISSUE : options.issue),
    writeIssue: async (issueId, data) => {
      writes.push({ issueId, data });
    },
    createAuditLog: async (entry) => {
      if (options.auditFails) throw new Error("audit write failed");
      audits.push(entry);
      return "audit-1";
    },
    findActiveLeases: async () => options.leases ?? [],
  };
  return { store, audits, writes };
}

interface FakeGitHub {
  github: UndoGitHub;
  calls: string[];
}

function fakeGitHub(options: { labels?: string[] | null; failOnCall?: number } = {}): FakeGitHub {
  const calls: string[] = [];
  let writes = 0;
  const github: UndoGitHub = {
    fetchLabels: async () => (options.labels === undefined ? ["status/ready"] : options.labels),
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

function fakeApplicationStore(initial: { status: string; attempts: number }) {
  const state = { status: initial.status, attempts: initial.attempts };
  const released: string[] = [];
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
    releaseUndo: async (_key, status) => {
      released.push(status);
      state.status = status;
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
    refuse: () => {
      claimable = false;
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
  it("removes and restores the labels and writes the local columns in one statement", async () => {
    const { store, audits, writes } = fakeStore();
    const { github, calls } = fakeGitHub();
    const plan = planUndo({
      snapshots: [LABELS_ROW, LANE_ROW, REASON_ROW],
      liveLabels: ["status/ready"],
      liveIssue: LIVE_ISSUE,
    });

    const execution = await applyUndo({
      plan,
      github,
      store,
      applicationKey: KEY,
      repoFullName: "org/repo",
      issueNumber: 42,
      issueId: "issue-1",
      actor: "operator@example.com",
      note: "operator asked for it",
      snapshots: [LABELS_ROW, LANE_ROW, REASON_ROW],
    });

    expect(execution.outcome).toBe("complete");
    expect(calls).toEqual(["remove:status/ready", "add:status/backlog"]);
    expect(writes).toEqual([
      { issueId: "issue-1", data: { currentLane: "backlog", needsInfoReason: null } },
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
    expect(audit.beforeLabels).toEqual(["status/ready"]);
    expect(audit.afterLabels).toEqual(["status/backlog"]);
    const notes = JSON.parse(audit.notes) as { applicationKey: string; outcome: string; note: string };
    expect(notes.applicationKey).toBe(KEY);
    expect(notes.outcome).toBe("complete");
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
      applicationKey: KEY,
      repoFullName: "org/repo",
      issueNumber: 42,
      issueId: "issue-1",
      actor: "operator",
      snapshots: [LABELS_ROW, LANE_ROW],
    });

    expect(execution.outcome).toBe("complete");
    expect(calls).toEqual([]);
    expect(execution.steps.map((step) => [step.step, step.status])).toEqual([
      ["labels", "noop"],
      ["lane", "noop"],
    ]);
  });

  it("reports a partial outcome when a label write fails mid-flight", async () => {
    const { store, audits, writes } = fakeStore();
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
      applicationKey: KEY,
      repoFullName: "org/repo",
      issueNumber: 42,
      issueId: "issue-1",
      actor: "operator",
      snapshots: [LABELS_ROW, LANE_ROW],
    });

    expect(execution.outcome).toBe("partial");
    expect(execution.steps).toHaveLength(1);
    expect(execution.steps[0].step).toBe("labels");
    expect(execution.steps[0].status).toBe("failed");
    expect(execution.steps[0].detail).toContain("GitHub API error");
    // The later steps were not attempted.
    expect(writes).toEqual([]);

    const notes = JSON.parse(audits[0].notes) as { outcome: string; steps: Array<{ step: string; status: string }> };
    expect(notes.outcome).toBe("partial");
    expect(notes.steps[0].status).toBe("failed");
    expect(audits[0].success).toBe(false);
    expect(audits[0].errorMessage).toContain("GitHub API error");
  });

  it("fails when the first attempted write fails", async () => {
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
      applicationKey: KEY,
      repoFullName: "org/repo",
      issueNumber: 42,
      issueId: "issue-1",
      actor: "operator",
      snapshots: [LABELS_ROW],
    });

    expect(execution.outcome).toBe("failed");
    expect(audits[0].success).toBe(false);
  });

  it("does not report a plain success when the audit write fails", async () => {
    const { store } = fakeStore({ auditFails: true });
    const { github } = fakeGitHub();
    const plan = planUndo({
      snapshots: [LABELS_ROW],
      liveLabels: ["status/ready"],
      liveIssue: LIVE_ISSUE,
    });

    const execution = await applyUndo({
      plan,
      github,
      store,
      applicationKey: KEY,
      repoFullName: "org/repo",
      issueNumber: 42,
      issueId: "issue-1",
      actor: "operator",
      snapshots: [LABELS_ROW],
    });

    expect(execution.outcome).toBe("partial");
    expect(execution.auditLogId).toBeNull();
  });
});

describe("undoGroomingApplication", () => {
  it("undoes an applied mutation and records the audit entry", async () => {
    const { store, audits, writes } = fakeStore();
    const { github, calls } = fakeGitHub();
    const application = fakeApplicationStore({ status: "applied", attempts: 1 });

    const result = await undoGroomingApplication(
      { store: store, github: github, applicationStore: application.store },
      { applicationKey: KEY, actor: "operator@example.com", note: "wrong lane" },
    );

    expect(result.status).toBe("completed");
    if (result.status !== "completed") return;
    expect(result.outcome).toBe("complete");
    expect(result.applicationKey).toBe(KEY);
    expect(result.repoFullName).toBe("org/repo");
    expect(result.issueNumber).toBe(42);
    expect(result.auditLogId).toBe("audit-1");
    expect(calls).toEqual(["remove:status/ready", "add:status/backlog"]);
    expect(writes).toEqual([{ issueId: "issue-1", data: { currentLane: "backlog", needsInfoReason: null } }]);
    expect(audits[0].action).toBe("groomer_undo");
    expect(audits[0].actor).toBe("operator@example.com");
    expect(audits[0].success).toBe(true);
    const notes = JSON.parse(audits[0].notes) as { applicationKey: string; outcome: string };
    expect(notes.applicationKey).toBe(KEY);
    expect(notes.outcome).toBe("complete");
  });

  it("is idempotent: a repeated undo writes nothing and records nothing", async () => {
    const { store, audits, writes } = fakeStore({
      issue: { currentLane: "backlog", needsInfoReason: null, blockedReason: null, notReadyReason: null },
    });
    const { github, calls } = fakeGitHub({ labels: ["status/backlog"] });
    const application = fakeApplicationStore({ status: "applied", attempts: 1 });

    const result = await undoGroomingApplication(
      { store: store, github: github, applicationStore: application.store },
      { applicationKey: KEY, actor: "operator" },
    );

    expect(result.status).toBe("completed");
    if (result.status !== "completed") return;
    expect(result.outcome).toBe("already_undone");
    expect(result.auditLogId).toBeNull();
    expect(calls).toEqual([]);
    expect(writes).toEqual([]);
    expect(audits).toEqual([]);
  });

  it("refuses on drift without writing anything", async () => {
    const { store, audits, writes } = fakeStore();
    const { github, calls } = fakeGitHub({ labels: ["status/ready", "owner/alice"] });
    const application = fakeApplicationStore({ status: "applied", attempts: 1 });

    const result = await undoGroomingApplication(
      { store: store, github: github, applicationStore: application.store },
      { applicationKey: KEY, actor: "operator" },
    );

    expect(result.status).toBe("refused");
    if (result.status !== "refused") return;
    expect(result.reason).toBe("drift");
    expect(calls).toEqual([]);
    expect(writes).toEqual([]);
    expect(audits).toEqual([]);
  });

  it("refuses when no consumable snapshot exists", async () => {
    const { store, audits } = fakeStore({ landingRunId: null });
    const { github, calls } = fakeGitHub();
    const application = fakeApplicationStore({ status: "applied", attempts: 1 });

    const result = await undoGroomingApplication(
      { store: store, github: github, applicationStore: application.store },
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
      { store: store, github: github, applicationStore: application.store },
      { applicationKey: KEY, actor: "operator" },
    );

    expect(result.status).toBe("refused");
    if (result.status !== "refused") return;
    expect(result.reason).toBe("unknown_application");
  });

  it("refuses while another worker holds the issue", async () => {
    const { store } = fakeStore({ leases: [{ agentName: "alpha" }] });
    const { github, calls } = fakeGitHub();
    const application = fakeApplicationStore({ status: "applied", attempts: 1 });

    const result = await undoGroomingApplication(
      { store: store, github: github, applicationStore: application.store },
      { applicationKey: KEY, actor: "operator" },
    );

    expect(result.status).toBe("refused");
    if (result.status !== "refused") return;
    expect(result.reason).toBe("issue_claimed");
    expect(calls).toEqual([]);
  });

  it("ignores the groomer's own lease", async () => {
    const { store } = fakeStore({ leases: [{ agentName: "hosted-groomer" }] });
    const { github } = fakeGitHub();
    const application = fakeApplicationStore({ status: "applied", attempts: 1 });

    const result = await undoGroomingApplication(
      { store: store, github: github, applicationStore: application.store },
      { applicationKey: KEY, actor: "operator" },
    );

    expect(result.status).toBe("completed");
  });

  it("refuses when the key is held by a fresh application attempt", async () => {
    const { store } = fakeStore({
      record: {
        applicationKey: KEY,
        issueId: "issue-1",
        repoFullName: "org/repo",
        issueNumber: 42,
        status: "in_progress",
        attempts: 2,
        updatedAt: new Date(),
      },
    });
    const { github } = fakeGitHub();
    const application = fakeApplicationStore({ status: "in_progress", attempts: 2 });

    const result = await undoGroomingApplication(
      { store: store, github: github, applicationStore: application.store },
      { applicationKey: KEY, actor: "operator" },
    );

    expect(result.status).toBe("refused");
    if (result.status !== "refused") return;
    expect(result.reason).toBe("busy");
  });

  it("refuses when the undo lock cannot be taken", async () => {
    const { store } = fakeStore();
    const { github, calls } = fakeGitHub();
    const application = fakeApplicationStore({ status: "applied", attempts: 1 });
    application.refuse();

    const result = await undoGroomingApplication(
      { store: store, github: github, applicationStore: application.store },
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
      { store, github, applicationStore: application.store },
      { applicationKey: KEY, actor: "operator" },
    );

    // `in_progress` is the state an application attempt reads as busy.
    expect(statusDuringWrite).toEqual(["in_progress", "in_progress"]);
    expect(application.state.status).toBe("applied");
  });

  it("releases the lock with the pre-undo status", async () => {
    const { store } = fakeStore();
    const { github } = fakeGitHub();
    const application = fakeApplicationStore({ status: "applied", attempts: 1 });

    await undoGroomingApplication(
      { store: store, github: github, applicationStore: application.store },
      { applicationKey: KEY, actor: "operator" },
    );

    expect(application.released).toEqual(["applied"]);
    expect(application.state.status).toBe("applied");
  });

  it("reports a partial outcome when a label write fails", async () => {
    const { store, audits, writes } = fakeStore();
    const { github } = fakeGitHub({ failOnCall: 2 });
    const application = fakeApplicationStore({ status: "applied", attempts: 1 });

    const result = await undoGroomingApplication(
      { store: store, github: github, applicationStore: application.store },
      { applicationKey: KEY, actor: "operator" },
    );

    expect(result.status).toBe("completed");
    if (result.status !== "completed") return;
    expect(result.outcome).toBe("partial");
    expect(result.auditLogId).toBe("audit-1");
    expect(writes).toEqual([]);
    expect(audits[0].success).toBe(false);
    const notes = JSON.parse(audits[0].notes) as { outcome: string };
    expect(notes.outcome).toBe("partial");
  });

  it("never reaches GitHub when the issue row is gone", async () => {
    const { store } = fakeStore({ issue: null });
    const { github, calls } = fakeGitHub();
    const application = fakeApplicationStore({ status: "applied", attempts: 1 });

    const result = await undoGroomingApplication(
      { store: store, github: github, applicationStore: application.store },
      { applicationKey: KEY, actor: "operator" },
    );

    expect(result.status).toBe("refused");
    if (result.status !== "refused") return;
    expect(result.reason).toBe("issue_missing");
    expect(calls).toEqual([]);
  });
});
