import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  aiFindingsAdvisoryProof,
  approvedAdvisoryMode,
  approvedAdvisoryProofFromBody,
  approvedAdvisoryProofFromBodies,
  approvedAdvisoryProofFromPublishedBodies,
  decideApprovedAdvisoryHold,
  deriveAdvisoryApproval,
  handoffAdvisoryProof,
  type AdvisoryApprovalFacts,
} from "./pr-fix-queue/approved-advisory";
import type { ReviewerHandoffSummary } from "./reviewer-observation";

const HEAD = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const OTHER_HEAD = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

function envCleanup() {
  const saved = process.env.DISPATCH_APPROVED_ADVISORY_MODE;
  afterEach(() => {
    if (saved === undefined) delete process.env.DISPATCH_APPROVED_ADVISORY_MODE;
    else process.env.DISPATCH_APPROVED_ADVISORY_MODE = saved;
  });
}

function summary(overrides: Partial<ReviewerHandoffSummary> = {}): ReviewerHandoffSummary {
  return {
    head_sha: HEAD,
    verdict: "approve",
    review_result: "findings",
    required_checks: "complete",
    items: 1,
    itemsTotal: 1,
    itemSeverities: ["info"],
    obligations: 0,
    obligationsTotal: 0,
    unresolvedRequirementIds: false,
    unresolvedRequiredChecks: false,
    ...overrides,
  };
}

describe("approvedAdvisoryMode", () => {
  envCleanup();

  it("defaults to work when unset", () => {
    delete process.env.DISPATCH_APPROVED_ADVISORY_MODE;
    expect(approvedAdvisoryMode()).toBe("work");
  });

  it("reads hold case-insensitively with trimming", () => {
    process.env.DISPATCH_APPROVED_ADVISORY_MODE = "  HOLD  ";
    expect(approvedAdvisoryMode()).toBe("hold");
    process.env.DISPATCH_APPROVED_ADVISORY_MODE = "hold";
    expect(approvedAdvisoryMode()).toBe("hold");
  });

  it("reads work explicitly and keeps the default for unrecognized values", () => {
    process.env.DISPATCH_APPROVED_ADVISORY_MODE = "work";
    expect(approvedAdvisoryMode()).toBe("work");
    // An unrecognized value is not an opt-in to hold: the documented default
    // (current behavior) runs instead of silently suppressing work.
    process.env.DISPATCH_APPROVED_ADVISORY_MODE = "suppres";
    expect(approvedAdvisoryMode()).toBe("work");
    process.env.DISPATCH_APPROVED_ADVISORY_MODE = "";
    expect(approvedAdvisoryMode()).toBe("work");
  });
});

describe("deriveAdvisoryApproval", () => {
  it("fails open on an unreadable review list or an unbound head", () => {
    expect(deriveAdvisoryApproval(null, HEAD)).toBeNull();
    expect(deriveAdvisoryApproval([], "")).toBeNull();
    expect(deriveAdvisoryApproval([], null)).toBeNull();
  });

  it("binds an approval only to the exact head it was submitted against", () => {
    const reviews = [
      { id: "1", actorLogin: "human", state: "APPROVED", commitId: HEAD, submittedAt: "2026-12-19T00:00:00Z" },
    ];
    expect(deriveAdvisoryApproval(reviews, HEAD)).toEqual({
      approvedOnCurrentHead: true,
      standingChangesRequested: false,
    });
    // The approval names an older head: a push to a new head invalidates it.
    expect(deriveAdvisoryApproval(reviews, OTHER_HEAD)?.approvedOnCurrentHead).toBe(false);
    // A null commit_id binds to nothing.
    expect(deriveAdvisoryApproval([{ ...reviews[0], commitId: null }], HEAD)?.approvedOnCurrentHead).toBe(false);
  });

  it("treats SHA casing as equivalent", () => {
    const reviews = [
      { id: "1", actorLogin: "human", state: "APPROVED", commitId: HEAD.toUpperCase(), submittedAt: null },
    ];
    expect(deriveAdvisoryApproval(reviews, HEAD)?.approvedOnCurrentHead).toBe(true);
  });

  it("reads the latest AFFIRMATIVE review per user; other states are not dispositions", () => {
    // A COMMENTED re-review does not withdraw an earlier changes request.
    const reviews = [
      { id: "1", actorLogin: "bot", state: "CHANGES_REQUESTED", commitId: OTHER_HEAD, submittedAt: "2026-12-19T00:00:00Z" },
      { id: "2", actorLogin: "bot", state: "COMMENTED", commitId: HEAD, submittedAt: "2026-12-19T01:00:00Z" },
    ];
    expect(deriveAdvisoryApproval(reviews, HEAD)).toEqual({
      approvedOnCurrentHead: false,
      standingChangesRequested: true,
    });
    // The reviewer's own later approval at the current head withdraws it.
    const withdrawn = [
      ...reviews,
      { id: "3", actorLogin: "bot", state: "APPROVED", commitId: HEAD, submittedAt: "2026-12-19T02:00:00Z" },
    ];
    expect(deriveAdvisoryApproval(withdrawn, HEAD)).toEqual({
      approvedOnCurrentHead: true,
      standingChangesRequested: false,
    });
  });

  it("orders same-timestamp reviews by id so the newest wins deterministically", () => {
    const at = "2026-12-19T00:00:00Z";
    const reviews = [
      { id: "9", actorLogin: "bot", state: "APPROVED", commitId: HEAD, submittedAt: at },
      { id: "2", actorLogin: "bot", state: "CHANGES_REQUESTED", commitId: HEAD, submittedAt: at },
    ];
    // id 9 > id 2: the approval is the latest affirmative review.
    expect(deriveAdvisoryApproval(reviews, HEAD)).toEqual({
      approvedOnCurrentHead: true,
      standingChangesRequested: false,
    });
  });

  it("lets one reviewer's approval stand beside another's standing request", () => {
    const reviews = [
      { id: "1", actorLogin: "human", state: "APPROVED", commitId: HEAD, submittedAt: "2026-12-19T00:00:00Z" },
      { id: "2", actorLogin: "bot", state: "CHANGES_REQUESTED", commitId: HEAD, submittedAt: "2026-12-19T01:00:00Z" },
    ];
    // Suppression never crosses reviewers: the standing request blocks hold.
    expect(deriveAdvisoryApproval(reviews, HEAD)).toEqual({
      approvedOnCurrentHead: true,
      standingChangesRequested: true,
    });
  });

  it("ignores reviews without an actor", () => {
    const reviews = [{ id: "1", actorLogin: null, state: "APPROVED", commitId: HEAD, submittedAt: null }];
    expect(deriveAdvisoryApproval(reviews, HEAD)).toEqual({
      approvedOnCurrentHead: false,
      standingChangesRequested: false,
    });
  });
});

describe("handoffAdvisoryProof", () => {
  it("fails open on a missing summary", () => {
    expect(handoffAdvisoryProof(null)).toEqual({ proven: false, advisory: false });
  });

  it("proves advisory-only for informational items with zero obligations", () => {
    expect(handoffAdvisoryProof(summary({ itemSeverities: ["info"] }))).toEqual({ proven: true, advisory: true });
    expect(handoffAdvisoryProof(summary({ itemSeverities: ["minor", "info"] }))).toEqual({ proven: true, advisory: true });
    expect(handoffAdvisoryProof(summary({ items: 0, itemsTotal: 0, itemSeverities: [] }))).toEqual({
      proven: true,
      advisory: true,
    });
  });

  it("never proves advisory for mandatory severities", () => {
    expect(handoffAdvisoryProof(summary({ itemSeverities: ["major"] }))).toEqual({ proven: true, advisory: false });
    expect(handoffAdvisoryProof(summary({ itemSeverities: ["blocker"] }))).toEqual({ proven: true, advisory: false });
    expect(handoffAdvisoryProof(summary({ itemSeverities: ["info", "major"] }))).toEqual({ proven: true, advisory: false });
  });

  it("keeps unmet obligations and unresolved checks/requirements mandatory", () => {
    expect(handoffAdvisoryProof(summary({ obligations: 1, obligationsTotal: 1 }))).toEqual({ proven: true, advisory: false });
    expect(handoffAdvisoryProof(summary({ unresolvedRequiredChecks: true }))).toEqual({ proven: true, advisory: false });
    expect(handoffAdvisoryProof(summary({ unresolvedRequirementIds: true }))).toEqual({ proven: true, advisory: false });
  });

  it("fails open on truncated lists and a blocking verdict", () => {
    // The honest total hides an unlisted item whose severity is unknown.
    expect(handoffAdvisoryProof(summary({ items: 1, itemsTotal: 3 }))).toEqual({ proven: false, advisory: false });
    expect(
      handoffAdvisoryProof(summary({ obligations: 0, obligationsTotal: 2 })),
    ).toEqual({ proven: false, advisory: false });
    expect(handoffAdvisoryProof(summary({ verdict: "request_changes" }))).toEqual({ proven: true, advisory: false });
  });
});

describe("aiFindingsAdvisoryProof", () => {
  it("fails open on a missing payload or unknown findings shape", () => {
    expect(aiFindingsAdvisoryProof(null)).toEqual({ proven: false, advisory: false });
    expect(aiFindingsAdvisoryProof({ review_result: "findings" })).toEqual({ proven: false, advisory: false });
  });

  it("proves advisory-only for informational findings", () => {
    expect(aiFindingsAdvisoryProof({ open_findings: [] })).toEqual({ proven: true, advisory: true });
    expect(aiFindingsAdvisoryProof({ open_findings: [{ severity: "info" }, { severity: "minor" }] })).toEqual({
      proven: true,
      advisory: true,
    });
  });

  it("never proves advisory for mandatory or unweighted findings", () => {
    expect(aiFindingsAdvisoryProof({ open_findings: [{ severity: "major" }] })).toEqual({ proven: true, advisory: false });
    // A finding without a severity is never weighted as advisory (#1833).
    expect(aiFindingsAdvisoryProof({ open_findings: [{ message: "looks off" }] })).toEqual({
      proven: false,
      advisory: false,
    });
  });
});

describe("approvedAdvisoryProofFromBody / FromBodies", () => {
  const handoffBody = (doc: Record<string, unknown>) =>
    `<!-- ai-pr-reviewer-handoff:v1 -->\n\`\`\`json\n${JSON.stringify(doc)}\n\`\`\``;

  const baseDoc = {
    schema: "review-handoff/v1",
    review_id: "abc123",
    head_sha: HEAD,
    verdict: "approve",
    review_result: "findings",
    required_checks: "complete",
    items: [{ id: null, severity: "info", message: "naming nit" }],
    items_total: 1,
    items_truncated: false,
    unresolved_review_obligations: [],
    unresolved_review_obligations_total: 0,
    unresolved_review_obligations_truncated: false,
  };

  it("decides from the handoff envelope when present", () => {
    expect(approvedAdvisoryProofFromBody(handoffBody(baseDoc))).toEqual({ proven: true, advisory: true });
    expect(
      approvedAdvisoryProofFromBody(
        handoffBody({ ...baseDoc, items: [{ id: null, severity: "major", message: "real bug" }], items_total: 1 }),
      ),
    ).toEqual({ proven: true, advisory: false });
  });

  it("fails open on a malformed or refused envelope without deferring to other surfaces", () => {
    const malformed = `<!-- ai-pr-reviewer-handoff:v1 -->\n\`\`\`json\n{}\n\`\`\`\`\``;
    expect(approvedAdvisoryProofFromBody(malformed)).toEqual({ proven: false, advisory: false });
    // A refused document (wrong schema) proves nothing either.
    expect(approvedAdvisoryProofFromBody(handoffBody({ ...baseDoc, schema: "review-handoff/v0" }))).toEqual({
      proven: false,
      advisory: false,
    });
  });

  it("falls back to the ai-pr-reviewer payload and is unproven with no machine surface", () => {
    const aiBody = 'prose\n<!-- ai-pr-reviewer:{"review_result":"findings","open_findings":[{"severity":"info"}]} -->';
    expect(approvedAdvisoryProofFromBody(aiBody)).toEqual({ proven: true, advisory: true });
    expect(approvedAdvisoryProofFromBody("plain prose finding")).toEqual({ proven: false, advisory: false });
    expect(approvedAdvisoryProofFromBody(null)).toEqual({ proven: false, advisory: false });
  });

  it("binds a handoff envelope to the observed head", () => {
    // An envelope naming another head proves nothing about the observed head:
    // a push to a new head invalidates the suppression.
    expect(approvedAdvisoryProofFromBody(handoffBody(baseDoc), OTHER_HEAD)).toEqual({ proven: false, advisory: false });
    expect(approvedAdvisoryProofFromBody(handoffBody(baseDoc), HEAD)).toEqual({ proven: true, advisory: true });
    // SHA casing is equivalent.
    expect(approvedAdvisoryProofFromBody(handoffBody(baseDoc), HEAD.toUpperCase())).toEqual({
      proven: true,
      advisory: true,
    });
  });

  it("combines stored feedback bodies: any unproven or mandatory body blocks suppression", () => {
    const aiInfo = '<!-- ai-pr-reviewer:{"open_findings":[{"severity":"info"}]} -->';
    const aiMajor = '<!-- ai-pr-reviewer:{"open_findings":[{"severity":"major"}]} -->';
    // Empty entries contribute nothing; the payload alone proves advisory.
    expect(approvedAdvisoryProofFromBodies([null, "", aiInfo])).toEqual({ proven: true, advisory: true });
    expect(approvedAdvisoryProofFromBodies([aiInfo, aiMajor])).toEqual({ proven: true, advisory: false });
    // A prose body carries findings no machine surface can weight: unproven.
    expect(approvedAdvisoryProofFromBodies([aiInfo, "unweighted prose"])).toEqual({ proven: false, advisory: false });
    expect(approvedAdvisoryProofFromBodies(["path/a.ts:1 — prose", aiInfo])).toEqual({ proven: false, advisory: false });
    expect(approvedAdvisoryProofFromBodies([])).toEqual({ proven: false, advisory: false });
    // EVERY body contributes (#1901 review): a handoff envelope does not end
    // the scan — the row's feedback array accumulates one body per observation,
    // so a later mandatory payload or unweighted prose still blocks hold.
    expect(approvedAdvisoryProofFromBodies([handoffBody(baseDoc), aiMajor])).toEqual({ proven: true, advisory: false });
    expect(approvedAdvisoryProofFromBodies([handoffBody(baseDoc), "unweighted prose"])).toEqual({ proven: false, advisory: false });
    // Two envelopes: advisory only when every bound envelope proves advisory.
    expect(
      approvedAdvisoryProofFromBodies([
        handoffBody(baseDoc),
        handoffBody({ ...baseDoc, review_id: "def456", items: [{ id: null, severity: "blocker", message: "real bug" }], items_total: 1 }),
      ]),
    ).toEqual({ proven: true, advisory: false });
    // An envelope bound to another head decides nothing: the bound envelope
    // still proves the set advisory.
    expect(
      approvedAdvisoryProofFromBodies([handoffBody(baseDoc), handoffBody({ ...baseDoc, head_sha: OTHER_HEAD })], HEAD),
    ).toEqual({ proven: true, advisory: true });
  });
});

describe("approvedAdvisoryProofFromPublishedBodies (#1901 recovery gate)", () => {
  const REVIEWER = "saffron[bot]";
  let savedIdentities: string | undefined;

  beforeEach(() => {
    savedIdentities = process.env.PR_REVIEWER_IDENTITIES;
    process.env.PR_REVIEWER_IDENTITIES = REVIEWER;
  });
  afterEach(() => {
    if (savedIdentities === undefined) delete process.env.PR_REVIEWER_IDENTITIES;
    else process.env.PR_REVIEWER_IDENTITIES = savedIdentities;
  });

  const handoffBody = (doc: Record<string, unknown>) =>
    `<!-- ai-pr-reviewer-handoff:v1 -->\n\`\`\`json\n${JSON.stringify(doc)}\n\`\`\``;

  const baseDoc = {
    schema: "review-handoff/v1",
    review_id: "abc123",
    head_sha: HEAD,
    verdict: "approve",
    review_result: "findings",
    required_checks: "complete",
    items: [{ id: null, severity: "info", message: "naming nit" }],
    items_total: 1,
    items_truncated: false,
    unresolved_review_obligations: [],
    unresolved_review_obligations_total: 0,
    unresolved_review_obligations_truncated: false,
  };

  it("proves advisory when every body is published by a configured reviewer", () => {
    const aiInfo = '<!-- ai-pr-reviewer:{"open_findings":[{"severity":"info"}]} -->';
    expect(
      approvedAdvisoryProofFromPublishedBodies([handoffBody(baseDoc), aiInfo], [REVIEWER, REVIEWER], HEAD),
    ).toEqual({ proven: true, advisory: true });
  });

  it("fails open when any body was published by a foreign publisher", () => {
    const aiInfo = '<!-- ai-pr-reviewer:{"open_findings":[{"severity":"info"}]} -->';
    // The look-alike attack (#1901 review): an advisory machine surface that
    // anyone else posted is no suppression authority — the set is unprovable
    // and the row dispatches exactly as before.
    expect(
      approvedAdvisoryProofFromPublishedBodies([handoffBody(baseDoc), aiInfo], [REVIEWER, "someone-else"], HEAD),
    ).toEqual({ proven: false, advisory: false });
    expect(approvedAdvisoryProofFromPublishedBodies([aiInfo], ["someone-else"], HEAD)).toEqual({
      proven: false,
      advisory: false,
    });
    // Publisher matching is case-insensitive, like the identity config.
    expect(
      approvedAdvisoryProofFromPublishedBodies([aiInfo], [REVIEWER.toUpperCase()], HEAD),
    ).toEqual({ proven: true, advisory: true });
  });

  it("fails open when the publisher provenance is unrecorded (legacy row)", () => {
    const aiInfo = '<!-- ai-pr-reviewer:{"open_findings":[{"severity":"info"}]} -->';
    expect(approvedAdvisoryProofFromPublishedBodies([aiInfo], [], HEAD)).toEqual({ proven: false, advisory: false });
    expect(approvedAdvisoryProofFromPublishedBodies([aiInfo], [""], HEAD)).toEqual({ proven: false, advisory: false });
    expect(approvedAdvisoryProofFromPublishedBodies([aiInfo], [null], HEAD)).toEqual({ proven: false, advisory: false });
  });

  it("never holds while no reviewer identity is configured", () => {
    delete process.env.PR_REVIEWER_IDENTITIES;
    const aiInfo = '<!-- ai-pr-reviewer:{"open_findings":[{"severity":"info"}]} -->';
    // Without a configured publisher, no stored body can be authoritative —
    // the same fail-open shape as the admission gate (#1833).
    expect(approvedAdvisoryProofFromPublishedBodies([aiInfo], [REVIEWER], HEAD)).toEqual({
      proven: false,
      advisory: false,
    });
  });

  it("applies the per-body machine-surface rules to trusted bodies only", () => {
    const aiMajor = '<!-- ai-pr-reviewer:{"open_findings":[{"severity":"major"}]} -->';
    // A trusted mandatory body still vetoes.
    expect(
      approvedAdvisoryProofFromPublishedBodies([handoffBody(baseDoc), aiMajor], [REVIEWER, REVIEWER], HEAD),
    ).toEqual({ proven: true, advisory: false });
    // A trusted prose body carries unweighted findings: unproven.
    expect(
      approvedAdvisoryProofFromPublishedBodies([handoffBody(baseDoc), "unweighted prose"], [REVIEWER, REVIEWER], HEAD),
    ).toEqual({ proven: false, advisory: false });
    // Empty bodies contribute nothing regardless of publisher.
    expect(
      approvedAdvisoryProofFromPublishedBodies([null, "", handoffBody(baseDoc)], ["", "", REVIEWER], HEAD),
    ).toEqual({ proven: true, advisory: true });
    // An envelope bound to another head decides nothing (skip), provenance
    // still required for the bodies that do contribute.
    expect(
      approvedAdvisoryProofFromPublishedBodies(
        [handoffBody({ ...baseDoc, head_sha: OTHER_HEAD }), handoffBody(baseDoc)],
        [REVIEWER, REVIEWER],
        HEAD,
      ),
    ).toEqual({ proven: true, advisory: true });
  });
});

describe("decideApprovedAdvisoryHold", () => {
  const approved: AdvisoryApprovalFacts = { approvedOnCurrentHead: true, standingChangesRequested: false };
  const advisory = { proven: true, advisory: true } as const;

  it("holds only under hold mode with every arm proven", () => {
    expect(decideApprovedAdvisoryHold({ mode: "hold", approval: approved, proof: advisory })).toEqual({
      hold: true,
      reason: "approved_advisory_hold",
    });
  });

  it("fails open on every unproven arm", () => {
    expect(decideApprovedAdvisoryHold({ mode: "work", approval: approved, proof: advisory })).toEqual({
      hold: false,
      reason: "mode_work",
    });
    expect(
      decideApprovedAdvisoryHold({ mode: "hold", approval: approved, proof: advisory, eventStandingChangesRequested: true }),
    ).toEqual({ hold: false, reason: "event_change_request" });
    expect(decideApprovedAdvisoryHold({ mode: "hold", approval: null, proof: advisory })).toEqual({
      hold: false,
      reason: "approval_unavailable",
    });
    expect(
      decideApprovedAdvisoryHold({
        mode: "hold",
        approval: { approvedOnCurrentHead: false, standingChangesRequested: false },
        proof: advisory,
      }),
    ).toEqual({ hold: false, reason: "no_current_head_approval" });
    expect(
      decideApprovedAdvisoryHold({
        mode: "hold",
        approval: { approvedOnCurrentHead: true, standingChangesRequested: true },
        proof: advisory,
      }),
    ).toEqual({ hold: false, reason: "standing_change_request" });
    expect(
      decideApprovedAdvisoryHold({ mode: "hold", approval: approved, proof: { proven: false, advisory: false } }),
    ).toEqual({ hold: false, reason: "advisory_unproven" });
    expect(
      decideApprovedAdvisoryHold({ mode: "hold", approval: approved, proof: { proven: true, advisory: false } }),
    ).toEqual({ hold: false, reason: "mandatory_work" });
  });
});