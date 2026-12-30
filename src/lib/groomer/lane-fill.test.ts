import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetLaneConfig, setLaneConfig } from "@/lib/lane-config";
import { computeGroomingIssueFingerprint } from "./freshness";
import { isSoleMissingLaneGap, storedVerdictLaneForFill, type LaneFillIssueState, type LaneFillRunState } from "./lane-fill";

const labels = ["status/ready", "priority/p1"];
const issueBase: LaneFillIssueState = {
  title: "Fix thing",
  body: "Body",
  state: "open",
  labels,
  groomedIssueFingerprint: computeGroomingIssueFingerprint({ title: "Fix thing", body: "Body", state: "open", labels }),
  groomedEvidenceDigest: "d",
  groomedEvidenceScope: "none",
  groomingStaleAt: null,
  groomingVerifiedSha: null,
  currentLane: null,
};
const runBase: LaneFillRunState = {
  id: "run-1",
  status: "completed",
  stage: "applied",
  dryRun: false,
  validatedOutput: {
    readiness: { ready: false, admission: null, lane: null, evidenceDigest: "d", reasons: ["not ready"] },
    verdict: { lane: { id: "local" } },
  },
};

describe("storedVerdictLaneForFill", () => {
  beforeEach(() => {
    setLaneConfig({
      lanes: [
        { id: "local", title: "Local", claimable: true, role: "default" },
        { id: "backlog", title: "Backlog", claimable: false },
      ],
      laneAliases: { normal: "local" },
    });
  });
  afterEach(() => resetLaneConfig());

  it("returns the resolved lane for an applied, evidence-bound verdict", () => {
    expect(storedVerdictLaneForFill(issueBase, runBase)).toBe("local");
  });

  it("resolves aliases and accepts non-ready verdicts", () => {
    const run = { ...runBase, validatedOutput: { readiness: { ready: false, admission: null, lane: null, evidenceDigest: "d", reasons: ["not ready"] }, verdict: { lane: { id: "normal" } } } };
    expect(storedVerdictLaneForFill(issueBase, run)).toBe("local");
  });

  it.each([
    ["partial status", { status: "partial" }],
    ["failed status", { status: "failed" }],
    ["wrong stage", { stage: "planned" }],
    ["dry run", { dryRun: true }],
  ])("rejects %s", (_name, over) => {
    expect(storedVerdictLaneForFill(issueBase, { ...runBase, ...over })).toBeNull();
  });

  it("rejects stale, fingerprint-mismatched, and already-laned issues", () => {
    expect(storedVerdictLaneForFill({ ...issueBase, groomingStaleAt: new Date() }, runBase)).toBeNull();
    expect(storedVerdictLaneForFill({ ...issueBase, body: "Edited" }, runBase)).toBeNull();
    expect(storedVerdictLaneForFill({ ...issueBase, currentLane: "local" }, runBase)).toBeNull();
  });

  it("rejects a baseline pointing at a different run and a null evidence scope", () => {
    expect(storedVerdictLaneForFill({ ...issueBase, groomedRunId: "run-other" }, runBase)).toBeNull();
    expect(storedVerdictLaneForFill({ ...issueBase, groomedEvidenceScope: null }, runBase)).toBeNull();
    expect(storedVerdictLaneForFill({ ...issueBase, groomedEvidenceScope: null, groomingVerifiedSha: "a".repeat(40) }, runBase)).toBe("local");
  });

  it("rejects evidence-digest mismatch and missing digest", () => {
    expect(storedVerdictLaneForFill({ ...issueBase, groomedEvidenceDigest: "other" }, runBase)).toBeNull();
    const run = { ...runBase, validatedOutput: { readiness: { ready: true, evidenceDigest: "", reasons: [] }, verdict: { lane: { id: "local" } } } };
    expect(storedVerdictLaneForFill(issueBase, run)).toBeNull();
  });

  it("rejects unverified non-none scope, accepts verified", () => {
    expect(storedVerdictLaneForFill({ ...issueBase, groomedEvidenceScope: "paths", groomingVerifiedSha: null }, runBase)).toBeNull();
    expect(storedVerdictLaneForFill({ ...issueBase, groomedEvidenceScope: "paths", groomingVerifiedSha: "a".repeat(40) }, runBase)).toBe("local");
  });

  it("rejects unknown and backlog lanes", () => {
    const withLane = (id: unknown) => ({
      ...runBase,
      validatedOutput: { readiness: { ready: true, evidenceDigest: "d", reasons: [] }, verdict: { lane: { id } } },
    });
    expect(storedVerdictLaneForFill(issueBase, withLane("quantum"))).toBeNull();
    expect(storedVerdictLaneForFill(issueBase, withLane("backlog"))).toBeNull();
    expect(storedVerdictLaneForFill(issueBase, withLane(""))).toBeNull();
  });

  it("handles malformed validatedOutput without throwing", () => {
    for (const validatedOutput of [null, undefined, "nope", {}, { verdict: null }, { verdict: { lane: {} } }, { readiness: { ready: true, evidenceDigest: "d" } }]) {
      expect(storedVerdictLaneForFill(issueBase, { ...runBase, validatedOutput })).toBeNull();
    }
    expect(storedVerdictLaneForFill(null, runBase)).toBeNull();
    expect(storedVerdictLaneForFill(issueBase, null)).toBeNull();
  });
});

describe("isSoleMissingLaneGap", () => {
  const base = {
    targeted: false,
    hasLane: false,
    hasStatus: true,
    hasPriority: true,
    isUnlabeled: false,
    isUnexplainedBlocked: false,
    isBacklog: false,
    groomable: true,
    groomedIssueFingerprint: "fp",
    groomingStaleAt: null,
    groomedRunId: "run-1",
    admissionOverrideId: null,
  };

  it("is true when only the lane is missing", () => {
    expect(isSoleMissingLaneGap(base)).toBe(true);
  });

  it.each([
    ["targeted", { targeted: true }],
    ["has lane", { hasLane: true }],
    ["missing status", { hasStatus: false }],
    ["missing priority", { hasPriority: false }],
    ["unlabeled", { isUnlabeled: true }],
    ["unexplained blocked", { isUnexplainedBlocked: true }],
    ["backlog", { isBacklog: true }],
    ["not groomable", { groomable: false }],
    ["no fingerprint", { groomedIssueFingerprint: null }],
    ["stale", { groomingStaleAt: new Date() }],
    ["no run id", { groomedRunId: null }],
    ["override baseline", { admissionOverrideId: "run-1" }],
  ])("is false when %s", (_name, over) => {
    expect(isSoleMissingLaneGap({ ...base, ...over })).toBe(false);
  });
});
