import { describe, expect, it } from "vitest";

import {
  planUndoPreview,
  type UndoPreviewIssueState,
  type UndoPreviewRun,
  type UndoPreviewSnapshotRow,
} from "./undo-preview";

const APPLICATION = { applicationKey: "key-1", repoFullName: "org/repo", issueNumber: 42, status: "applied" };

const NEWEST_RUN: UndoPreviewRun = {
  id: "run-2",
  mode: "auto",
  dryRun: false,
  applyOutcome: "applied",
  undoLandedAt: new Date("2026-02-02T00:00:00.000Z"),
};

const PREVIOUS_RUN: UndoPreviewRun = {
  id: "run-1",
  mode: "auto",
  dryRun: false,
  applyOutcome: "applied",
  undoLandedAt: new Date("2026-02-01T00:00:00.000Z"),
};

const LANDING_RUNS: UndoPreviewRun[] = [NEWEST_RUN, PREVIOUS_RUN];

const LABELS_SNAPSHOT: UndoPreviewSnapshotRow = {
  stepName: "labels",
  outcome: "applied",
  labelsBefore: ["priority/p2", "status/backlog"],
  labelsAfter: ["priority/p2", "status/ready"],
  laneBefore: null,
  laneAfter: null,
  reasonBefore: null,
  reasonAfter: null,
  invalidated: false,
  groomingRunId: "run-2",
};

const LANE_SNAPSHOT: UndoPreviewSnapshotRow = {
  stepName: "lane",
  outcome: "applied",
  labelsBefore: [],
  labelsAfter: [],
  laneBefore: "backlog",
  laneAfter: "local",
  reasonBefore: null,
  reasonAfter: null,
  invalidated: false,
  groomingRunId: "run-2",
};

const LIVE_ISSUE: UndoPreviewIssueState = {
  currentLane: "local",
  needsInfoReason: null,
  blockedReason: null,
  notReadyReason: null,
};

describe("planUndoPreview", () => {
  it("plans the inverse diff of an applied mutation", () => {
    const preview = planUndoPreview({
      application: APPLICATION,
      runs: LANDING_RUNS,
      snapshots: [LABELS_SNAPSHOT, LANE_SNAPSHOT],
      liveLabels: ["priority/p2", "status/ready"],
      liveIssue: LIVE_ISSUE,
    });

    expect(preview.undoable).toBe(true);
    expect(preview.reason).toBeNull();
    expect(preview.message).toBeNull();
    expect(preview.dimensions).toHaveLength(2);
    expect(preview.dimensions[0]).toEqual({
      stepName: "labels",
      field: "labels",
      state: "at-source",
      current: ["priority/p2", "status/ready"],
      removals: ["status/ready"],
      additions: ["status/backlog"],
      restore: null,
    });
    expect(preview.dimensions[1]).toEqual({
      stepName: "lane",
      field: "currentLane",
      state: "at-source",
      current: "local",
      removals: [],
      additions: [],
      restore: "backlog",
    });
  });

  it("reports the reason columns as restoreable values", () => {
    const preview = planUndoPreview({
      application: APPLICATION,
      runs: LANDING_RUNS,
      snapshots: [
        {
          ...LABELS_SNAPSHOT,
          stepName: "reason:needsInfoReason",
          reasonBefore: "waiting for the provider logs",
          reasonAfter: "which provider failed?",
          labelsBefore: [],
          labelsAfter: [],
        },
      ],
      liveLabels: ["priority/p2", "status/ready"],
      liveIssue: { ...LIVE_ISSUE, needsInfoReason: "which provider failed?" },
    });

    expect(preview.undoable).toBe(true);
    expect(preview.dimensions).toHaveLength(1);
    expect(preview.dimensions[0]).toEqual({
      stepName: "reason:needsInfoReason",
      field: "needsInfoReason",
      state: "at-source",
      current: "which provider failed?",
      removals: [],
      additions: [],
      restore: "waiting for the provider logs",
    });
  });

  it("refuses as stale when the live labels no longer match the recorded post-state", () => {
    const preview = planUndoPreview({
      application: APPLICATION,
      runs: LANDING_RUNS,
      snapshots: [LABELS_SNAPSHOT],
      liveLabels: ["priority/p2", "status/ready", "type/bug"],
      liveIssue: LIVE_ISSUE,
    });

    expect(preview.undoable).toBe(false);
    expect(preview.reason).toBe("stale");
    expect(preview.message).toBe("the live state no longer matches the recorded post-state");
    expect(preview.dimensions).toHaveLength(1);
    expect(preview.dimensions[0]?.state).toBe("drift");
  });

  it("refuses as stale when the live lane drifted", () => {
    const preview = planUndoPreview({
      application: APPLICATION,
      runs: LANDING_RUNS,
      snapshots: [LANE_SNAPSHOT],
      liveLabels: ["priority/p2", "status/ready"],
      liveIssue: { ...LIVE_ISSUE, currentLane: "frontier" },
    });

    expect(preview.undoable).toBe(false);
    expect(preview.reason).toBe("stale");
    expect(preview.dimensions[0]?.state).toBe("drift");
  });

  it("plans the inverse diff of a landed local-only mutation", () => {
    // A lane or reason move lands without a GitHub write, so the application
    // outcome is `noop` while the recorded pre-state is still a real inverse.
    const preview = planUndoPreview({
      application: APPLICATION,
      runs: [{ ...NEWEST_RUN, applyOutcome: "noop" }, PREVIOUS_RUN],
      snapshots: [{ ...LANE_SNAPSHOT, outcome: "noop" }],
      liveLabels: ["priority/p2", "status/ready"],
      liveIssue: LIVE_ISSUE,
    });

    expect(preview.undoable).toBe(true);
    expect(preview.reason).toBeNull();
    expect(preview.dimensions).toEqual([
      {
        stepName: "lane",
        field: "currentLane",
        state: "at-source",
        current: "local",
        removals: [],
        additions: [],
        restore: "backlog",
      },
    ]);
  });

  it("refuses an application that is still claimed", () => {
    const preview = planUndoPreview({
      application: { ...APPLICATION, status: "in_progress" },
      runs: LANDING_RUNS,
      snapshots: [LABELS_SNAPSHOT],
      liveLabels: ["priority/p2", "status/ready"],
      liveIssue: LIVE_ISSUE,
    });

    expect(preview.undoable).toBe(false);
    expect(preview.reason).toBe("in_progress");
    expect(preview.message).toBe("this grooming application is still claimed and can still land");
  });

  it("refuses a claimed issue", () => {
    // A lane-only landing records no label post-state, so the claim is the
    // only evidence that the issue is still in progress.
    const preview = planUndoPreview({
      application: APPLICATION,
      runs: LANDING_RUNS,
      snapshots: [LANE_SNAPSHOT],
      liveLabels: ["priority/p2", "status/ready", "agent/worker"],
      liveIssue: LIVE_ISSUE,
    });

    expect(preview.undoable).toBe(false);
    expect(preview.reason).toBe("in_progress");
    expect(preview.message).toBe("the issue is claimed by worker and work is in progress");
  });

  it("refuses a claimed issue as in_progress when the claim landed after the mutation", () => {
    // The claim adds a label the post-state never recorded, so the live labels
    // drift; the claim check still precedes drift (#1846 review).
    const preview = planUndoPreview({
      application: APPLICATION,
      runs: LANDING_RUNS,
      snapshots: [LABELS_SNAPSHOT],
      liveLabels: ["priority/p2", "status/ready", "agent/worker"],
      liveIssue: LIVE_ISSUE,
    });

    expect(preview.undoable).toBe(false);
    expect(preview.reason).toBe("in_progress");
    expect(preview.message).toBe("the issue is claimed by worker and work is in progress");
  });

  it("refuses an observe-mode application", () => {
    const preview = planUndoPreview({
      application: APPLICATION,
      runs: [{ ...NEWEST_RUN, mode: "observe" }, PREVIOUS_RUN],
      snapshots: [LABELS_SNAPSHOT],
      liveLabels: ["priority/p2", "status/ready"],
      liveIssue: LIVE_ISSUE,
    });

    expect(preview.undoable).toBe(false);
    expect(preview.reason).toBe("not_undoable");
    expect(preview.message).toBe("observe-mode and dry-run applications are not undoable");
  });

  it("refuses a dry-run application", () => {
    const preview = planUndoPreview({
      application: APPLICATION,
      runs: [{ ...NEWEST_RUN, dryRun: true }, PREVIOUS_RUN],
      snapshots: [LABELS_SNAPSHOT],
      liveLabels: ["priority/p2", "status/ready"],
      liveIssue: LIVE_ISSUE,
    });

    expect(preview.undoable).toBe(false);
    expect(preview.reason).toBe("not_undoable");
    expect(preview.message).toBe("observe-mode and dry-run applications are not undoable");
  });

  it("refuses an application that did not land", () => {
    const preview = planUndoPreview({
      application: APPLICATION,
      runs: [{ ...NEWEST_RUN, applyOutcome: "failed" }, PREVIOUS_RUN],
      snapshots: [LABELS_SNAPSHOT],
      liveLabels: ["priority/p2", "status/ready"],
      liveIssue: LIVE_ISSUE,
    });

    expect(preview.undoable).toBe(false);
    expect(preview.reason).toBe("not_undoable");
    expect(preview.message).toBe("the application did not land, so there is nothing to undo");
  });

  it("refuses when no landing receipt exists", () => {
    const preview = planUndoPreview({
      application: APPLICATION,
      runs: [],
      snapshots: [LABELS_SNAPSHOT],
      liveLabels: ["priority/p2", "status/ready"],
      liveIssue: LIVE_ISSUE,
    });

    expect(preview.undoable).toBe(false);
    expect(preview.reason).toBe("not_undoable");
    expect(preview.message).toBe("no landed mutation is recorded for this application key");
  });

  it("refuses when no pre-state was recorded", () => {
    const preview = planUndoPreview({
      application: APPLICATION,
      runs: LANDING_RUNS,
      snapshots: [],
      liveLabels: ["priority/p2", "status/ready"],
      liveIssue: LIVE_ISSUE,
    });

    expect(preview.undoable).toBe(false);
    expect(preview.reason).toBe("not_undoable");
    expect(preview.message).toBe("no pre-state was recorded for this application");
  });

  it("refuses a tombstoned pre-state", () => {
    const preview = planUndoPreview({
      application: APPLICATION,
      runs: LANDING_RUNS,
      snapshots: [{ ...LABELS_SNAPSHOT, invalidated: true }],
      liveLabels: ["priority/p2", "status/ready"],
      liveIssue: LIVE_ISSUE,
    });

    expect(preview.undoable).toBe(false);
    expect(preview.reason).toBe("not_undoable");
    expect(preview.message).toBe("the recorded pre-state was invalidated or superseded");
  });

  it("refuses a pre-state superseded by a later landing", () => {
    const preview = planUndoPreview({
      application: APPLICATION,
      runs: LANDING_RUNS,
      snapshots: [{ ...LABELS_SNAPSHOT, groomingRunId: "run-1" }],
      liveLabels: ["priority/p2", "status/ready"],
      liveIssue: LIVE_ISSUE,
    });

    expect(preview.undoable).toBe(false);
    expect(preview.reason).toBe("not_undoable");
    expect(preview.message).toBe("the recorded pre-state was invalidated or superseded");
  });

  it("refuses when the recorded mutation did not land", () => {
    const preview = planUndoPreview({
      application: APPLICATION,
      runs: LANDING_RUNS,
      snapshots: [{ ...LABELS_SNAPSHOT, outcome: "failed" }],
      liveLabels: ["priority/p2", "status/ready"],
      liveIssue: LIVE_ISSUE,
    });

    expect(preview.undoable).toBe(false);
    expect(preview.reason).toBe("not_undoable");
    expect(preview.message).toBe("the recorded mutation did not land");
  });

  it("refuses a mutation class it cannot invert", () => {
    const preview = planUndoPreview({
      application: APPLICATION,
      runs: LANDING_RUNS,
      snapshots: [{ ...LABELS_SNAPSHOT, stepName: "comment" }],
      liveLabels: ["priority/p2", "status/ready"],
      liveIssue: LIVE_ISSUE,
    });

    expect(preview.undoable).toBe(false);
    expect(preview.reason).toBe("not_undoable");
    expect(preview.message).toBe("the recorded mutation touched state this preview cannot invert");
  });

  it("refuses an application that landed a decomposition", () => {
    const preview = planUndoPreview({
      application: { ...APPLICATION, steps: { children: { status: "applied" }, labels: { status: "applied" } } },
      runs: LANDING_RUNS,
      snapshots: [LABELS_SNAPSHOT],
      liveLabels: ["priority/p2", "status/ready"],
      liveIssue: LIVE_ISSUE,
    });

    expect(preview.undoable).toBe(false);
    expect(preview.reason).toBe("unsupported_mutation_class");
    expect(preview.message).toBe(
      "This application landed decomposition or closure; its structural effects are not undoable",
    );
    expect(preview.dimensions).toEqual([]);
  });

  it("refuses an application that landed a closure", () => {
    const preview = planUndoPreview({
      application: { ...APPLICATION, steps: { close: { status: "applied" } } },
      runs: LANDING_RUNS,
      snapshots: [LABELS_SNAPSHOT],
      liveLabels: ["priority/p2", "status/ready"],
      liveIssue: LIVE_ISSUE,
    });

    expect(preview.undoable).toBe(false);
    expect(preview.reason).toBe("unsupported_mutation_class");
  });

  it("refuses a failed children step whose children landed before the failure", () => {
    const preview = planUndoPreview({
      application: {
        ...APPLICATION,
        steps: { children: { status: "failed", children: { created: [{ number: 7 }], reused: [] } } },
      },
      runs: LANDING_RUNS,
      snapshots: [LABELS_SNAPSHOT],
      liveLabels: ["priority/p2", "status/ready"],
      liveIssue: LIVE_ISSUE,
    });

    expect(preview.reason).toBe("unsupported_mutation_class");
  });

  it("still previews a run whose structural step landed nothing", () => {
    const preview = planUndoPreview({
      application: {
        ...APPLICATION,
        steps: { children: { status: "failed", children: { created: [], reused: [] } }, close: { status: "noop" } },
      },
      runs: LANDING_RUNS,
      snapshots: [LABELS_SNAPSHOT],
      liveLabels: ["priority/p2", "status/ready"],
      liveIssue: LIVE_ISSUE,
    });

    expect(preview.undoable).toBe(true);
  });

  it("refuses when the live labels cannot be read", () => {
    const preview = planUndoPreview({
      application: APPLICATION,
      runs: LANDING_RUNS,
      snapshots: [LABELS_SNAPSHOT],
      liveLabels: null,
      liveIssue: LIVE_ISSUE,
    });

    expect(preview.undoable).toBe(false);
    expect(preview.reason).toBe("unavailable");
    expect(preview.message).toBe("the live labels could not be read");
  });

  it("refuses when the issue is unknown to Dispatch", () => {
    const preview = planUndoPreview({
      application: APPLICATION,
      runs: LANDING_RUNS,
      snapshots: [LABELS_SNAPSHOT],
      liveLabels: ["priority/p2", "status/ready"],
      liveIssue: null,
    });

    expect(preview.undoable).toBe(false);
    expect(preview.reason).toBe("unavailable");
    expect(preview.message).toBe("the issue this application targeted is no longer known to Dispatch");
  });

  it("refuses when the recorded pre-state is already in place", () => {
    const preview = planUndoPreview({
      application: APPLICATION,
      runs: LANDING_RUNS,
      snapshots: [LABELS_SNAPSHOT, LANE_SNAPSHOT],
      liveLabels: ["priority/p2", "status/backlog"],
      liveIssue: { ...LIVE_ISSUE, currentLane: "backlog" },
    });

    expect(preview.undoable).toBe(false);
    expect(preview.reason).toBe("already_undone");
    expect(preview.message).toBe("the recorded pre-state is already in place");
    expect(preview.dimensions).toHaveLength(2);
    expect(preview.dimensions.every((dimension) => dimension.state === "at-target")).toBe(true);
  });

  it("refuses an unknown application key", () => {
    const preview = planUndoPreview({
      application: null,
      runs: LANDING_RUNS,
      snapshots: [LABELS_SNAPSHOT],
      liveLabels: ["priority/p2", "status/ready"],
      liveIssue: LIVE_ISSUE,
    });

    expect(preview.undoable).toBe(false);
    expect(preview.reason).toBe("unknown_application");
    expect(preview.message).toBe("No grooming application found for that key");
    expect(preview.dimensions).toEqual([]);
  });

  it("fails closed when the two newest landing stamps tie", () => {
    const preview = planUndoPreview({
      application: APPLICATION,
      runs: [
        { ...NEWEST_RUN },
        { ...PREVIOUS_RUN, undoLandedAt: new Date("2026-02-02T00:00:00.000Z") },
      ],
      snapshots: [LABELS_SNAPSHOT],
      liveLabels: ["priority/p2", "status/ready"],
      liveIssue: LIVE_ISSUE,
    });

    expect(preview.undoable).toBe(false);
    expect(preview.reason).toBe("not_undoable");
    expect(preview.message).toBe("no landed mutation is recorded for this application key");
  });
});
