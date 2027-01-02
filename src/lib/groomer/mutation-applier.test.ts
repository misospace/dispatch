import { describe, expect, it, vi } from "vitest";
import { createHash } from "crypto";
import { childBriefKey, renderChildIssueBody, type ChildIssueTarget } from "@/lib/decomposition";
import type { GroomingEvidenceSnapshot } from "./evidence-snapshot";
import { buildEvidenceCatalog, buildStepGrounding } from "./plan-evidence";
import { collectPinnedReadContent, type PinnedRead } from "./close-grounding";
import { renderImplementationStepsSection, validateGroomingPlan, type ChildBrief, type GroomingPlan, type GroomingPlanDraft, type ReleaseSignal } from "./plan";
import type { InfoGap } from "./investigation-gap";
import type { LiveComment, LiveIssueState } from "./mutation-validator";
import {
  ACTIVE_CLAIM_MS,
  APPLICATION_KEY_VERSION,
  DECOMPOSITION_BODY_END,
  DECOMPOSITION_BODY_START,
  IMPLEMENTATION_STEPS_BODY_END,
  IMPLEMENTATION_STEPS_BODY_START,
  MANAGED_BODY_END,
  MANAGED_BODY_START,
  applyGroomingMutations,
  buildUndoSnapshots,
  parseDecompositionBody,
  parseImplementationStepsBody,
  renderDecompositionBody,
  renderDecompositionSection,
  renderImplementationStepsBody,
  commentMarker,
  commentMarkerKey,
  computeApplicationKey,
  groomerCommentKey,
  computeMutationDiff,
  makePrismaApplicationStore,
  MAX_GITHUB_BODY_CHARS,
  nextLandingStamp,
  parseManagedBody,
  removeManagedSection,
  renderManagedBody,
  shouldEnrichBody,
  resolveLatestLandingRunId,
  undoSnapshotAfterData,
  undoSnapshotCoalesces,
  undoSnapshotIsConsumable,
  undoneApplicationSteps,
  type ApplicationRecord,
  type ApplicationStore,
  type ApplierGitHub,
  type ApplyInput,
  type ApplySteps,
  type ChildClaimRecord,
  type GroomingMutationDiff,
  type UndoSnapshotRecord,
} from "./mutation-applier";

const HEAD = "aaaa1111bbbb2222";
const KEY = "a".repeat(64);

function snapshot(overrides: Partial<GroomingEvidenceSnapshot> = {}): GroomingEvidenceSnapshot {
  return {
    capturedAt: "2026-09-26T00:00:00.000Z",
    repoFullName: "org/repo",
    defaultBranch: "main",
    headSha: HEAD,
    pinnedRef: HEAD,
    issue: {
      number: 42,
      title: "Fix login redirect after password reset",
      body: "Broken.",
      labels: ["priority/p1", "status/backlog"],
      state: "open",
      stateReason: null,
      updatedAt: "2026-09-25T00:00:00.000Z",
      url: "https://github.com/org/repo/issues/42",
    },
    issueFingerprint: "fp",
    comments: [],
    evidenceDigest: "digest",
    warnings: [],
    sources: [{ path: "src/auth/login.ts", provenance: "repository", via: "read", ref: HEAD }],
    ...overrides,
  };
}

const LOGIN_TS = "export function redirectAfterLogin(session: Session) {\n  return session.returnTo ?? \"/\";\n}\n";

/** The run's catalog, with login.ts as read at the pinned head (dispatch#1099). */
function catalogFor(snap: GroomingEvidenceSnapshot, extraReads: PinnedRead[] = []) {
  return buildEvidenceCatalog(
    snap,
    collectPinnedReadContent(HEAD, [{ path: "src/auth/login.ts", ref: HEAD, content: LOGIN_TS }, ...extraReads]),
  );
}

function draft(patch: Partial<GroomingPlanDraft["verdict"]> = {}, mutations: Partial<GroomingPlanDraft["mutations"]> = {}): GroomingPlanDraft {
  return {
    verdict: {
      actionability: "ready",
      workType: "implementation",
      confidence: "high",
      lane: { id: "local", confidence: "high", reason: "bounded" },
      summary: "Ready.",
      rationale: "login.ts drops the return URL.",
      evidenceRefs: ["repo:src/auth/login.ts"],
      uncertainties: [],
      ...patch,
    },
    implementationBrief: {
      problem: "Redirect drops the return URL.",
      verifiedCurrentBehavior: { statement: "redirect ignores returnTo", evidenceRefs: ["repo:src/auth/login.ts"] },
      relevantPaths: [{ ref: "repo:src/auth/login.ts", change: "modify" }],
      filesToCreate: [],
      invariants: [],
      inScope: ["read returnTo"],
      outOfScope: [],
      dependencies: [],
      acceptanceCriteria: [{ criterion: "test passes", verification: "automated_test" }],
      tests: [],
      setupStatus: "not_needed",
      steps: [{ kind: "verify", text: "Inspect the redirect", manual: true, proves: "the saved return URL is honoured", evidence: ["repo:src/auth/login.ts"] }],
    },
    mutations: {
      labelsToAdd: ["type/bug"],
      labelsToRemove: [],
      proposedTitle: null,
      proposedBody: null,
      githubComment: null,
      close: null,
      ...mutations,
    },
    decomposition: { required: false, reason: null, childBriefs: [] },
    relatedWork: [],
  };
}

/** A non-ready draft whose implementation brief predates the #1992 fields (no setupStatus/steps). */
function historicalBriefDraft(mutations: Partial<GroomingPlanDraft["mutations"]> = {}): GroomingPlanDraft {
  const d = draft({ actionability: "backlog", lane: { id: "backlog", confidence: "high", reason: "bounded" } }, mutations);
  if (d.implementationBrief) {
    d.implementationBrief = { ...d.implementationBrief, setupStatus: undefined, steps: undefined };
  }
  return d;
}

function alreadyDone(mutations: Partial<GroomingPlanDraft["mutations"]> = {}): GroomingPlanDraft {
  return {
    ...draft({ actionability: "already_done", lane: { id: "backlog", confidence: "high", reason: "done" } }),
    implementationBrief: null,
    mutations: {
      labelsToAdd: [],
      labelsToRemove: [],
      proposedTitle: null,
      proposedBody: null,
      githubComment: "Already fixed on main.",
      close: {
        reason: "already_done",
        rationale: "login.ts keeps returnTo",
        evidenceRefs: ["repo:src/auth/login.ts"],
        criteria: [
          { criterion: "login redirects to the saved return URL", evidenceRef: "repo:src/auth/login.ts", excerpt: 'return session.returnTo ?? "/";' },
        ],
      },
      ...mutations,
    },
  };
}

function planFor(d: GroomingPlanDraft, snap = snapshot(), extraReads: PinnedRead[] = []): GroomingPlan {
  const result = validateGroomingPlan(d, { catalog: catalogFor(snap, extraReads) });
  if (!result.valid) throw new Error(result.errors!.join("; "));
  return result.plan!;
}

/** A plan that splits the issue into `count` bounded children (dispatch#1066). */
function decomposeDraft(count = 2): GroomingPlanDraft {
  // A ready `implementation` plan may not decompose, so the split lands as a
  // non-ready (backlog) verdict.
  const letter = (n: number) => String.fromCharCode(64 + n);
  return {
    ...draft({ actionability: "backlog", lane: { id: "backlog", confidence: "high", reason: "bounded" } }),
    implementationBrief: null,
    decomposition: {
      required: true,
      reason: `splits into ${count} bounded children`,
      childBriefs: Array.from({ length: count }, (_, i) => {
        const l = letter(i + 1);
        // Every field the apply-time decomposition policy requires a complete
        // bounded brief to carry: an incomplete brief withholds the split.
        return {
          title: `Child issue ${l}`,
          problem: `Child ${l} problem`,
          designDecision: `Child ${l} follows the existing pattern; no design choice is left open.`,
          verifiedCurrentBehavior: `Child ${l} is not implemented yet; login.ts drops the return URL.`,
          relevantPaths: ["src/auth/login.ts"],
          inScope: [l],
          outOfScope: [`Child ${l} does not touch authentication`],
          dependencies: [],
          acceptanceCriteria: [`Child ${l} works`],
          tests: [`Child ${l} is covered by an automated test`],
          setupStatus: "not_needed" as const,
          steps: [{ kind: "verify" as const, text: `Inspect child ${l}`, manual: true, proves: `Child ${l} works`, evidence: ["repo:src/auth/login.ts"] }],
        };
      }),
    },
  };
}

function live(snap = snapshot()): LiveIssueState {
  return {
    title: snap.issue.title,
    body: snap.issue.body,
    labels: snap.issue.labels,
    state: snap.issue.state,
    stateReason: snap.issue.stateReason ?? null,
  };
}

function diffFor(d: GroomingPlanDraft, snap = snapshot()): GroomingMutationDiff {
  return computeMutationDiff({ plan: planFor(d, snap), live: live(snap), catalog: catalogFor(snap) });
}

describe("managed body section", () => {
  it("appends one managed section after the human text, which is kept byte for byte", () => {
    for (const [human, separator] of [
      ["Broken.  ", "\n\n"],
      ["Broken.\n", "\n"],
      ["Broken.\r\n\n", ""],
    ]) {
      const parsed = parseManagedBody(human);
      if (!parsed.ok) throw new Error("parse failed");
      const rendered = renderManagedBody(parsed, "## Context\nlogin.ts");
      expect(rendered).toBe(`${human}${separator}${MANAGED_BODY_START}\n## Context\nlogin.ts\n${MANAGED_BODY_END}`);
      expect(rendered.startsWith(human)).toBe(true);
    }
  });

  it("replaces an existing section in place and is a fixed point", () => {
    const body = `Intro.\n\n${MANAGED_BODY_START}\nold notes\n${MANAGED_BODY_END}\n\nA human added this below.`;
    const parsed = parseManagedBody(body);
    if (!parsed.ok) throw new Error("parse failed");
    expect(parsed.human).toBe("Intro.\n\nA human added this below.");
    const once = renderManagedBody(parsed, "new notes");
    expect(once).toBe(`Intro.\n\n${MANAGED_BODY_START}\nnew notes\n${MANAGED_BODY_END}\n\nA human added this below.`);
    const again = parseManagedBody(once);
    if (!again.ok) throw new Error("parse failed");
    expect(renderManagedBody(again, "new notes")).toBe(once);
  });

  it("refuses malformed markers rather than guessing", () => {
    expect(parseManagedBody(`x ${MANAGED_BODY_START} y`)).toMatchObject({ ok: false });
    expect(parseManagedBody(`${MANAGED_BODY_END} x ${MANAGED_BODY_START}`)).toMatchObject({ ok: false });
    expect(parseManagedBody(`${MANAGED_BODY_START}a${MANAGED_BODY_END}${MANAGED_BODY_START}b${MANAGED_BODY_END}`)).toMatchObject({
      ok: false,
    });
  });

  it("strips markers the model put inside its own content", () => {
    const parsed = parseManagedBody(null);
    if (!parsed.ok) throw new Error("parse failed");
    expect(renderManagedBody(parsed, `a ${MANAGED_BODY_END} b`)).toBe(`${MANAGED_BODY_START}\na  b\n${MANAGED_BODY_END}`);
  });
});

describe("parseDecompositionBody", () => {
  it("refuses a section whose end marker precedes its start", () => {
    expect(parseDecompositionBody(`${DECOMPOSITION_BODY_END}\nx\n${DECOMPOSITION_BODY_START}`)).toMatchObject({
      ok: false,
      reason: "the decomposition section end marker precedes its start",
    });
  });
});

describe("shouldEnrichBody", () => {
  const four = [
    "Ask: Fix the redirect in src/auth/login.ts.",
    "Expected files: src/auth/login.ts",
    "Build: Preserve the session.",
    "Verify: run the login test.",
  ].join("\n");

  it("enriches a missing or empty body", () => {
    expect(shouldEnrichBody(null)).toBe(true);
    expect(shouldEnrichBody("   ")).toBe(true);
  });

  it("skips a body that carries all four instruction sections", () => {
    expect(shouldEnrichBody(four)).toBe(false);
  });

  it("enriches a body missing any one of the four sections", () => {
    for (const body of [
      "Fix the redirect in src/auth/login.ts.\n\nVerify: run the login test.",
      four.replace("Ask: Fix the redirect in src/auth/login.ts.", "Do the redirect fix."),
      four.replace("Expected files: src/auth/login.ts", "See the login flow."),
      four.replace("Build: Preserve the session.", "No setup needed."),
      four.replace("Verify: run the login test.", "See above."),
    ]) {
      expect(shouldEnrichBody(body), body).toBe(true);
    }
  });

  it("does not count near-miss keywords as signals", () => {
    for (const body of [
      four.replace("Verify: run the login test.", "## Verified current behavior\nThe redirect drops the URL."),
      four.replace("Build: Preserve the session.", "Building the app takes a while."),
      four.replace("Ask: Fix the redirect in src/auth/login.ts.", "Asked @user for input."),
      four.replace("Ask: Fix the redirect in src/auth/login.ts.", "Asking the maintainer to choose."),
      four.replace("Verify: run the login test.", "How to acceptance criteria are unclear."),
    ]) {
      expect(shouldEnrichBody(body), body).toBe(true);
    }
  });

  it("tolerates extra whitespace inside multi-word signals", () => {
    expect(shouldEnrichBody(four.replace("Expected files:", "Expected  files:"))).toBe(false);
  });

  it("does not count an Acceptance criteria section as the Verify signal", () => {
    expect(
      shouldEnrichBody(four.replace("Verify: run the login test.", "## Acceptance   criteria\n- [ ] the login test passes.")),
    ).toBe(true);
  });

  it("sees the managed section's content once HTML comment markers are stripped", () => {
    expect(shouldEnrichBody(`Broken.\n\n${MANAGED_BODY_START}\n${four}\n${MANAGED_BODY_END}`)).toBe(false);
  });

  it("does not count an empty heading section", () => {
    const emptyAsk = ["## Ask", "", "## Expected files", "- src/auth/login.ts", "", "## Build", "- Preserve the session.", "", "## Verify", "- Run the login test."].join(
      "\n",
    );
    expect(shouldEnrichBody(emptyAsk)).toBe(true);
    expect(shouldEnrichBody(four.replace("Ask: Fix the redirect in src/auth/login.ts.", "## Ask"))).toBe(true);
  });

  it("does not count a label line with no content after the colon", () => {
    expect(shouldEnrichBody(four.replace("Ask: Fix the redirect in src/auth/login.ts.", "Ask:").concat("\n"))).toBe(true);
    expect(shouldEnrichBody(four.replace("Expected files: src/auth/login.ts", "Expected files:"))).toBe(true);
    expect(shouldEnrichBody(four.replace("Build: Preserve the session.", "Build:").concat("\n"))).toBe(true);
  });

  it("counts a label with content on the following lines", () => {
    const body = ["Ask:", "Fix the redirect.", "Expected files:", "src/auth/login.ts", "Build:", "Preserve the session.", "Verify:", "Run the login test."].join(
      "\n",
    );
    expect(shouldEnrichBody(body)).toBe(false);
  });

  it("enriches the reviewer's example: keywords present but the verification section has no checks", () => {
    const body = [
      "Ask: fix login",
      "Expected files: src/login.ts",
      "Build: use existing setup",
      "## Acceptance criteria",
      "Some result but no verification checks",
    ].join("\n");
    expect(shouldEnrichBody(body)).toBe(true);
  });

  it("skips a fully populated heading-form body", () => {
    const body = [
      "## Ask",
      "Fix the redirect in src/auth/login.ts.",
      "",
      "## Expected files",
      "- src/auth/login.ts",
      "",
      "## Build",
      "- Preserve the session.",
      "",
      "## Verify",
      "- Run the login test and confirm the return URL is kept.",
    ].join("\n");
    expect(shouldEnrichBody(body)).toBe(false);
  });

  it("does not count placeholder-only content as a populated section, heading or label form", () => {
    for (const body of [
      four.replace("Verify: run the login test.", "Verify: TBD"),
      four.replace("Verify: run the login test.", "Verify: TODO"),
      four.replace("Verify: run the login test.", "Verify: to be determined"),
      four.replace("Verify: run the login test.", "Verify: unknown"),
      four.replace("Verify: run the login test.", "Verify: TBA"),
      four.replace("Verify: run the login test.", "Verify: **TBD**"),
      four.replace("Verify: run the login test.", "Verify: to be determined:"),
      ["Ask: Fix the redirect.", "Expected files: src/auth/login.ts", "Build: Preserve the session.", "Verify:", "TBD"].join(
        "\n",
      ),
      four.replace("Ask: Fix the redirect in src/auth/login.ts.", "Ask: TBD"),
      four.replace("Expected files: src/auth/login.ts", "Expected files: to be determined"),
      four.replace("Build: Preserve the session.", "Build: TODO"),
      ["Ask: Fix the redirect.", "Expected files: src/auth/login.ts", "Build: Preserve the session.", "## Verify", "TBD"].join("\n"),
      ["Ask: Fix the redirect.", "Expected files: src/auth/login.ts", "Build: Preserve the session.", "## Verify", "## Build"].join("\n"),
    ]) {
      expect(shouldEnrichBody(body), body).toBe(true);
    }
  });

  it("does not count prose after a horizontal rule as heading-form section content", () => {
    // The reviewer's example: a placeholder Verify followed by a separator
    // and an ordinary footer. The footer is not a check.
    const body = [
      "## Ask",
      "Fix the redirect in src/auth/login.ts.",
      "",
      "## Expected files",
      "- src/auth/login.ts",
      "",
      "## Build",
      "- Preserve the session.",
      "",
      "## Verify",
      "TBD",
      "",
      "---",
      "",
      "Created by the Dispatch hosted groomer. This child needs its own grooming pass.",
    ].join("\n");
    expect(shouldEnrichBody(body)).toBe(true);
    expect(
      shouldEnrichBody(["Ask: Fix the redirect.", "Expected files: src/auth/login.ts", "Build: Preserve the session.", "Verify:", "TBD", "", "---", "", "Some ordinary footer prose."].join("\n")),
    ).toBe(true);
    for (const rule of ["***", "___", "* * *"]) {
      expect(
        shouldEnrichBody(["## Ask", "Fix the redirect.", "## Expected files", "- src/auth/login.ts", "## Build", "- Preserve the session.", "## Verify", "TBD", "", rule, "", "Some ordinary footer prose."].join("\n")),
      ).toBe(true);
    }
  });

  it("counts a real check before a horizontal rule, not the footer after it", () => {
    const body = [
      "## Ask",
      "Fix the redirect.",
      "",
      "## Expected files",
      "- src/auth/login.ts",
      "",
      "## Build",
      "- Preserve the session.",
      "",
      "## Verify",
      "- Run the login test and confirm the return URL is kept.",
      "",
      "---",
      "",
      "Some ordinary footer prose.",
    ].join("\n");
    expect(shouldEnrichBody(body)).toBe(false);
  });

  it("does not count prose under a following label line as heading-form section content", () => {
    const body = [
      "## Ask",
      "Fix the redirect.",
      "",
      "## Expected files",
      "- src/auth/login.ts",
      "",
      "## Build",
      "- Preserve the session.",
      "",
      "## Verify",
      "TBD",
      "Notes: an ordinary remark, not a check.",
    ].join("\n");
    expect(shouldEnrichBody(body)).toBe(true);
  });

  it("counts a real check after a placeholder line in a heading-form section", () => {
    const body = [
      "## Ask",
      "Fix the redirect.",
      "",
      "## Expected files",
      "- src/auth/login.ts",
      "",
      "## Build",
      "- Preserve the session.",
      "",
      "## Verify",
      "TBD",
      "- Run the login test and confirm the return URL is kept.",
    ].join("\n");
    expect(shouldEnrichBody(body)).toBe(false);
  });

  it("does not count an ignorance admission or generic prose as a populated Verify section", () => {
    for (const verify of [
      "Verify: I don't know how to test this",
      "Verify: Not sure how to verify this",
      "Verify: No idea how to test this",
      "Verify: check it works",
      "## Verify\nI don't know how to test this",
      "## Verify\nCheck it works.",
      // A bare `test`/`tests` token is not a check: no specific check or
      // expected result, only a deferral or generic suite language.
      "Verify: Tests need to be determined",
      "Verify: Tests to be determined",
      "Verify: Run the tests",
      "Verify: Check the tests",
      "Verify: Tests pass",
      "Verify: Tests TBD",
      "Verify: Tests passed",
      "Verify: Confirm all tests pass",
      "Verify: Run tests and check they pass",
      "## Verify\nTests need to be determined",
      // Generic process prose states no procedure, object, or expected
      // result, however many content words it carries. No action verb
      // (or only a generic object after one) fails closed.
      "Verify: Manual testing is required",
      "Verify: Manual testing is required before release",
      "Verify: Manual testing is required before release and deployment",
      "Verify: Testing is required before release",
      "Verify: Tests are required before release",
      "Verify: Manual checks are required before release",
      "Verify: The page loads before release",
      "Verify: Manual testing shows no problems before release",
      "Verify: Testing should be done carefully",
      "Verify: Verify manually",
      "Verify: Run the manual tests",
      "Verify: Check the results",
      "Verify: npm",
      "Verify: src/auth/login.ts",
      // A concrete anchor mentioned, not invoked, states no check.
      "Verify: npm is unavailable",
      "Verify: `npm` is unavailable",
      "Verify: npm is missing",
      "Verify: pytest is unavailable",
      "Verify: src/auth/login.ts is mentioned",
      "Verify: `login` is mentioned",
      "Verify: src/auth/login.test.ts is present",
      "## Verify\nnpm is unavailable",
      "Verify: npm test is unavailable",
      "Verify: pytest tests/login.py is unavailable",
      "Verify: src/auth/login.test.ts should not pass",
      "Verify: npm 8.0 is unavailable",
      "Verify: npm install",
      "Verify: npm run",
      "Verify: npm src/auth/login.ts is mentioned",
      "## Verify\nManual testing is required",
    ]) {
      expect(shouldEnrichBody(four.replace("Verify: run the login test.", verify)), verify).toBe(true);
    }
    // A specific check after an ignorance line still counts.
    expect(
      shouldEnrichBody(["Ask: Fix the redirect.", "Expected files: src/auth/login.ts", "Build: Preserve the session.", "## Verify", "I don't know how to test this", "- Run the login test and confirm the return URL is kept."].join("\n")),
    ).toBe(false);
    // Specific checks keep counting.
    expect(shouldEnrichBody(four.replace("Verify: run the login test.", "Verify: Open the header and confirm the icon sits beside the title."))).toBe(false);
    expect(shouldEnrichBody(four.replace("Verify: run the login test.", "Verify: Run `npm test`."))).toBe(false);
    expect(shouldEnrichBody(four.replace("Verify: run the login test.", "Verify: Run the unit tests."))).toBe(false);
    // A bare command invocation or a test file with an outcome is a check.
    for (const verify of [
      "Verify: `npm test`",
      "Verify: pytest tests/login.py",
      "Verify: npm run lint",
      "Verify: cargo test",
      "Verify: src/auth/login.test.ts passes",
      "Verify: `npx jest`",
      "Verify: python -m pytest",
      "Verify: pytest -k login",
      "Verify: go test ./...",
      "Verify: make test",
      "Verify: vitest run",
      "Verify: kubectl apply -f deploy.yaml",
    ]) {
      expect(shouldEnrichBody(four.replace("Verify: run the login test.", verify)), verify).toBe(false);
    }
    // A bullet is not a word: heading-form lone anchors fail closed too.
    for (const verify of ["- src/auth/login.ts", "- npm", "- `npm`"]) {
      expect(
        shouldEnrichBody(["Ask: Fix the redirect.", "Expected files: src/auth/login.ts", "Build: Preserve the session.", "## Verify", verify].join("\n")),
        verify,
      ).toBe(true);
    }
    // A named check with a stated outcome counts, generic wording does not.
    expect(shouldEnrichBody(four.replace("Verify: run the login test.", "Verify: The login test passes."))).toBe(false);
    expect(shouldEnrichBody(four.replace("Verify: run the login test.", "Verify: The tests pass."))).toBe(true);
    // A declarative expected result (verb + concrete object) still counts;
    // process prose with extra content words does not.
    expect(shouldEnrichBody(four.replace("Verify: run the login test.", "Verify: Exporting the current filter downloads a CSV with the visible columns."))).toBe(false);
    // Past-tense and passive expected results still count.
    for (const verify of [
      "Verify: The form saved the entry.",
      "Verify: The export downloaded a CSV.",
      "Verify: The session is preserved after reset.",
      "Verify: The page displayed the login form.",
    ]) {
      expect(shouldEnrichBody(four.replace("Verify: run the login test.", verify)), verify).toBe(false);
    }
  });

  it("enriches a rendered child body: dependencies are not Build steps", () => {
    const parent: ChildIssueTarget = {
      repoFullName: "acme/storefront",
      number: 260,
      url: "https://github.com/acme/storefront/issues/260",
    };
    const child = {
      title: "Add order search",
      problem: "Add order search to the admin dashboard.",
      designDecision: null,
      verifiedCurrentBehavior: "Dashboard.tsx renders four unrelated legacy widgets.",
      relevantPaths: ["src/admin/Dashboard.tsx"],
      inScope: ["the order search query"],
      outOfScope: ["moving the dashboard"],
      dependencies: ["the refund approval queue child"],
      acceptanceCriteria: ["an admin can search orders by id and see the match"],
      tests: ["src/admin/orders-search.test.ts"],
    };
    const body = renderChildIssueBody({ brief: child, parent, decompositionReason: null, childKey: "k" });
    expect(body).toContain("## Dependencies");
    expect(body).not.toContain("## Build");
    // The child carries Ask/Expected files/Verify but no setup steps, so its
    // own grooming pass must stay eligible to enrich it.
    expect(shouldEnrichBody(body)).toBe(true);
  });

  it("does not count an inline Acceptance criteria label as the Verify signal, list item or not", () => {
    const others = ["Ask: fix login", "Expected files: src/login.ts", "Build: use existing setup"].join("\n");
    expect(shouldEnrichBody(`${others}\nAcceptance criteria: Some result but no checks`)).toBe(true);
    expect(shouldEnrichBody(`${others}\nAcceptance criteria: - [ ]`)).toBe(true);
    expect(shouldEnrichBody(`${others}\nAcceptance criteria: - [ ] the login test passes`)).toBe(true);
    expect(shouldEnrichBody(`${others}\nAcceptance criteria: - the login test passes`)).toBe(true);
  });
});

describe("computeMutationDiff", () => {
  it("diffs labels from the live issue and leaves the derived status as the only status", () => {
    const snap = snapshot({ issue: { ...snapshot().issue, labels: ["priority/p1", "status/backlog", "status/needs-review"] } });
    const diff = diffFor(draft(), snap);
    expect(diff.labelsBefore).toEqual(["priority/p1", "status/backlog", "status/needs-review"]);
    expect(diff.labelsAfter.filter((l) => l.startsWith("status/"))).toEqual(["status/ready"]);
    expect(diff.labelsAfter).toContain("type/bug");
    expect(diff.labelsStep).toEqual(diff.labelsAfter);
  });

  it("carries the parent brief's steps as the decomposition intent's parentSteps (#1992)", () => {
    const steps = [{ kind: "setup" as const, text: "npm ci", evidence: ["package.json:scripts.test"] }];
    const d = { ...decomposeDraft(1), implementationBrief: { ...draft().implementationBrief!, steps } };
    expect(diffFor(d).children?.parentSteps).toEqual(steps);
    expect(diffFor(decomposeDraft(1)).children?.parentSteps).toBeUndefined();
  });

  it("defers status/done to after the close", () => {
    const diff = diffFor(alreadyDone());
    expect(diff.close).toBe(true);
    expect(diff.labelsAfter).toEqual(["priority/p1", "status/done"]);
    expect(diff.labelsStep).toEqual(["priority/p1", "status/backlog"]);
  });

  it("collapses several live statuses to status/backlog before a close, so a failed close leaves exactly one", () => {
    const snap = snapshot({ issue: { ...snapshot().issue, labels: ["priority/p1", "status/backlog", "status/needs-review"] } });
    const diff = diffFor(alreadyDone(), snap);
    expect(diff.labelsStep.filter((l) => l.startsWith("status/"))).toEqual(["status/backlog"]);
    expect(diff.labelsAfter.filter((l) => l.startsWith("status/"))).toEqual(["status/done"]);
  });

  it("keeps a non-status label in the labels step on the done (close) branch", () => {
    // The umbrella is a non-status label; `umbrella` itself is not a model-usable
    // label, so a representative allowed non-status label (type/bug) proves the
    // done branch preserves non-status labels — the same derivation that keeps
    // the umbrella once the decomposition adds it to labelsAfter.
    const diff = diffFor(alreadyDone({ labelsToAdd: ["type/bug"] }));
    expect(diff.close).toBe(true);
    expect(diff.labelsAfter).toContain("type/bug");
    expect(diff.labelsStep).toContain("type/bug");
  });

  it("neutralizes @-mentions in a rewritten title and in the managed body section", () => {
    const snap = snapshot({ issue: { ...snapshot().issue, title: "P0" } });
    const diff = diffFor(draft({}, { proposedTitle: "Ask @alice about the redirect", proposedBody: "cc @bob" }), snap);
    expect(diff.title).toBe("Ask `@alice` about the redirect");
    expect(diff.body).toContain("cc `@bob`");
  });

  it("enriches a long body that names paths and states verification but lacks the other signals, and keeps a good title", () => {
    const long =
      "Fix the redirect in src/auth/login.ts after a password reset. The return URL is dropped when the session expires and the user signs in again.\n\nVerify: run the login test and confirm the return URL is kept.";
    expect(long.length).toBeGreaterThanOrEqual(100);
    const proposedBody = "Ask: Fix the redirect.\nExpected files: src/auth/login.ts\nBuild: Preserve the session.\nVerify: Run the login test.";
    const snap = snapshot({ issue: { ...snapshot().issue, body: long } });
    const diff = diffFor(draft({}, { proposedTitle: "A better title for this", proposedBody }), snap);
    expect(diff.title).toBeNull();
    expect(diff.body).not.toBeNull();
    expect(diff.body).toContain(long);
    expect(diff.body).toContain(proposedBody);
    const start = diff.body!.indexOf(MANAGED_BODY_START);
    const end = diff.body!.indexOf(MANAGED_BODY_END);
    expect(start).toBeGreaterThan(-1);
    expect(diff.body!.indexOf(proposedBody)).toBeGreaterThan(start);
    expect(diff.body!.indexOf(proposedBody)).toBeLessThan(end);
    expect(diff.bodySkippedReason).toBeNull();
  });

  it("skips enrichment when the body already carries all four implementation-instruction sections", () => {
    const body = [
      "Ask: Fix the redirect in src/auth/login.ts after a password reset.",
      "Expected files: src/auth/login.ts",
      "Build: Preserve the session so the return URL survives.",
      "Verify: run the login test and confirm the return URL is kept.",
    ].join("\n");
    const snap = snapshot({ issue: { ...snapshot().issue, body } });
    const diff = diffFor(historicalBriefDraft({ proposedBody: "Notes." }), snap);
    expect(diff.body).toBeNull();
    expect(diff.bodySkippedReason).toBe("the body already carries all four implementation-instruction sections");
  });

  it("enriches when the Verify section admits it does not know how to test", () => {
    const body = [
      "Ask: Fix the redirect in src/auth/login.ts.",
      "Expected files: src/auth/login.ts",
      "Build: Preserve the session.",
      "Verify: I don't know how to test this",
    ].join("\n");
    const proposedBody = "Ask: Fix the redirect.\nExpected files: src/auth/login.ts\nBuild: Preserve the session.\nVerify: Run the login test.";
    const snap = snapshot({ issue: { ...snapshot().issue, body } });
    const diff = diffFor(draft({}, { proposedBody }), snap);
    expect(diff.body).not.toBeNull();
    expect(diff.body).toContain(proposedBody);
    expect(diff.bodySkippedReason).toBeNull();
  });

  it("enriches when the Verify section only defers the tests to be determined", () => {
    const body = [
      "Ask: Fix the redirect in src/auth/login.ts.",
      "Expected files: src/auth/login.ts",
      "Build: Preserve the session.",
      "Verify: Tests need to be determined",
    ].join("\n");
    const proposedBody = "Ask: Fix the redirect.\nExpected files: src/auth/login.ts\nBuild: Preserve the session.\nVerify: Run the login test.";
    const snap = snapshot({ issue: { ...snapshot().issue, body } });
    const diff = diffFor(draft({}, { proposedBody }), snap);
    expect(diff.body).not.toBeNull();
    expect(diff.body).toContain(proposedBody);
    expect(diff.bodySkippedReason).toBeNull();
  });

  it("enriches when the Verify section only says manual testing is required", () => {
    const body = [
      "Ask: Fix the redirect in src/auth/login.ts.",
      "Expected files: src/auth/login.ts",
      "Build: Preserve the session.",
      "Verify: Manual testing is required",
    ].join("\n");
    const proposedBody = "Ask: Fix the redirect.\nExpected files: src/auth/login.ts\nBuild: Preserve the session.\nVerify: Run the login test.";
    const snap = snapshot({ issue: { ...snapshot().issue, body } });
    const diff = diffFor(draft({}, { proposedBody }), snap);
    expect(diff.body).not.toBeNull();
    expect(diff.body).toContain(proposedBody);
    expect(diff.bodySkippedReason).toBeNull();
  });

  it("enriches when the Verify section only says manual testing is required before release", () => {
    const body = [
      "Ask: Fix the redirect in src/auth/login.ts.",
      "Expected files: src/auth/login.ts",
      "Build: Preserve the session.",
      "Verify: Manual testing is required before release",
    ].join("\n");
    const proposedBody = "Ask: Fix the redirect.\nExpected files: src/auth/login.ts\nBuild: Preserve the session.\nVerify: Run the login test.";
    const snap = snapshot({ issue: { ...snapshot().issue, body } });
    const diff = diffFor(draft({}, { proposedBody }), snap);
    expect(diff.body).not.toBeNull();
    expect(diff.body).toContain(proposedBody);
    expect(diff.bodySkippedReason).toBeNull();
  });

  it("removes a stale managed section when the human text becomes complete", () => {
    const human = [
      "Ask: Fix the redirect in src/auth/login.ts after a password reset.",
      "Expected files: src/auth/login.ts",
      "Build: Preserve the session so the return URL survives.",
      "Verify: run the login test and confirm the return URL is kept.",
    ].join("\n");
    const body = `${human}\n\n${MANAGED_BODY_START}\nAsk: Fix the redirect.\nExpected files: src/old/login.ts\nBuild: Keep the old flow.\nVerify: Run the old test.\n${MANAGED_BODY_END}\n\nA human follow-up.`;
    const snap = snapshot({ issue: { ...snapshot().issue, body } });
    for (const mutations of [{ proposedBody: "Notes." }, { proposedBody: null }]) {
      const diff = diffFor(historicalBriefDraft(mutations), snap);
      expect(diff.body).toBe(`${human}\n\n\n\nA human follow-up.`);
      expect(diff.body).not.toContain(MANAGED_BODY_START);
      expect(diff.body).not.toContain("src/old/login.ts");
      expect(diff.bodySkippedReason).toBeNull();
    }
    const bareSnap = snapshot({ issue: { ...snapshot().issue, body: human } });
    expect(diffFor(historicalBriefDraft({ proposedBody: null }), bareSnap).body).toBeNull();
  });

  it("removes a stale managed section preserving bytes outside the markers", () => {
    const human = [
      "Ask: Fix the redirect in src/auth/login.ts after a password reset.",
      "Expected files: src/auth/login.ts",
      "Build: Preserve the session so the return URL survives.",
      "Verify: run the login test and confirm the return URL is kept.",
    ].join("\n");
    // Leading/trailing whitespace and a single-newline junction: the trimmed
    // `human` view would drop the leading and trailing blank lines.
    const body = `\n\n${human}\n${MANAGED_BODY_START}\nAsk: Fix the redirect.\n${MANAGED_BODY_END}\nA human follow-up.\n\n`;
    const snap = snapshot({ issue: { ...snapshot().issue, body } });
    const diff = diffFor(historicalBriefDraft({ proposedBody: null }), snap);
    expect(diff.body).toBe(`\n\n${human}\n\nA human follow-up.\n\n`);
    // Unit-level: every byte outside the markers is kept, including a
    // newline run straddling the junction (3 before + 1 after stays 4).
    const parsed = parseManagedBody(`${human}\n\n${MANAGED_BODY_START}\nx\n${MANAGED_BODY_END}\n\nFollow-up.`);
    expect(parsed.ok && removeManagedSection(parsed)).toBe(`${human}\n\n\n\nFollow-up.`);
    const asymmetric = parseManagedBody(`${human}\n\n\n${MANAGED_BODY_START}\nx\n${MANAGED_BODY_END}\nFollow-up.`);
    expect(asymmetric.ok && removeManagedSection(asymmetric)).toBe(`${human}\n\n\n\nFollow-up.`);
  });

  it("replaces a complete managed section when the human text has changed", () => {
    const body = `Fix the redirect on the new login page.\n\n${MANAGED_BODY_START}\nAsk: Fix the redirect.\nExpected files: src/auth/login.ts\nBuild: Preserve the session.\nVerify: Run the login test.\n${MANAGED_BODY_END}`;
    const proposedBody = "Ask: Fix the redirect on the new login page.\nExpected files: src/auth/login.ts\nBuild: Preserve the session.\nVerify: Run the new login test.";
    const snap = snapshot({ issue: { ...snapshot().issue, body } });
    const diff = diffFor(draft({}, { proposedBody }), snap);
    expect(diff.body).not.toBeNull();
    expect(diff.body).toContain(proposedBody);
    expect(diff.body).not.toContain("Ask: Fix the redirect.\n");
    expect(diff.bodySkippedReason).toBeNull();
  });

  it("enriches a terse body with the four sections in the managed section, preserving the human text first", () => {
    const human = "Put the app icon beside the title (src/components/Header.tsx renders the current header)";
    const proposedBody = [
      "Ask: Put the app icon beside the title.",
      "Expected files: src/components/Header.tsx",
      "Build: Reuse the existing icon asset.",
      "Verify: Open the header and confirm the icon sits beside the title.",
    ].join("\n");
    const snap = snapshot({ issue: { ...snapshot().issue, body: human } });
    const diff = diffFor(draft({}, { proposedBody }), snap);
    expect(diff.body).not.toBeNull();
    expect(diff.body!.startsWith(human)).toBe(true);
    const start = diff.body!.indexOf(MANAGED_BODY_START);
    const end = diff.body!.indexOf(MANAGED_BODY_END);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    for (const section of ["Ask:", "Expected files:", "Build:", "Verify:"]) {
      expect(diff.body!.indexOf(section)).toBeGreaterThan(start);
      expect(diff.body!.indexOf(section)).toBeLessThan(end);
    }
    expect(diff.body).toContain(proposedBody);
  });

  it("counts verify signal variants when the other three signals are present", () => {
    const others = [
      "Ask: Fix the redirect in src/auth/login.ts.",
      "Expected files: src/auth/login.ts",
      "Build: Preserve the session.",
    ].join("\n");
    for (const verifyForm of [
      "- Verify: run the login test and confirm the return URL is kept.",
      "## How to verify the change\n- Run the login test.",
    ]) {
      const body = `${others}\n${verifyForm}`;
      const snap = snapshot({ issue: { ...snapshot().issue, body } });
      const diff = diffFor(historicalBriefDraft({ proposedBody: "Notes." }), snap);
      expect(diff.body, verifyForm).toBeNull();
      expect(diff.bodySkippedReason).toBe("the body already carries all four implementation-instruction sections");
    }
    // Acceptance criteria state outcomes; they are not a Verify section.
    const acceptanceBody = `${others}\n## Acceptance criteria\n- [ ] The login test passes and the return URL is kept.`;
    const acceptanceSnap = snapshot({ issue: { ...snapshot().issue, body: acceptanceBody } });
    expect(diffFor(historicalBriefDraft({ proposedBody: "Notes." }), acceptanceSnap).body).not.toBeNull();
  });

  it("withholds the model enrichment on a complete body but still lands the plan's steps section", () => {
    const complete = [
      "Ask: Fix the redirect in src/auth/login.ts after a password reset.",
      "Expected files: src/auth/login.ts",
      "Build: Preserve the session so the return URL survives.",
      "Verify: run the login test and confirm the return URL is kept.",
    ].join("\n");
    const snap = snapshot({ issue: { ...snapshot().issue, body: complete } });
    const diff = diffFor(draft({}, { proposedBody: "Notes." }), snap);
    expect(diff.body).not.toBeNull();
    expect(diff.body!.startsWith(complete)).toBe(true);
    expect(diff.body).not.toContain("Notes.");
    expect(diff.bodySkippedReason).toBe("the body already carries all four implementation-instruction sections");
    expect(diff.body).toContain(IMPLEMENTATION_STEPS_BODY_START);
    expect(diff.body).toContain("## Acceptance criteria");
    expect(diff.body).toContain("## Verification");
  });

  it("does not rewrite the managed section when it already holds the proposed content", () => {
    const body = `Broken.\n\n${MANAGED_BODY_START}\nNotes.\n${MANAGED_BODY_END}`;
    const snap = snapshot({ issue: { ...snapshot().issue, body } });
    const diff = diffFor(historicalBriefDraft({ proposedBody: "Notes." }), snap);
    expect(diff.body).toBeNull();
    expect(diff.bodySkippedReason).toBe("the managed section already holds this content");
  });

  it("adds the steps section next to an existing managed section without rewriting either", () => {
    const body = `Broken.\n\n${MANAGED_BODY_START}\nNotes.\n${MANAGED_BODY_END}`;
    const snap = snapshot({ issue: { ...snapshot().issue, body } });
    const diff = diffFor(draft({}, { proposedBody: "Notes." }), snap);
    expect(diff.body).not.toBeNull();
    expect(diff.body).toContain(`${MANAGED_BODY_START}\nNotes.\n${MANAGED_BODY_END}`);
    expect(diff.body).toContain(IMPLEMENTATION_STEPS_BODY_START);
  });

  it("renders the brief's acceptance criteria with commands and its steps, confirmed against pinned content", () => {
    const PKG = '{"name":"repo","scripts":{"test":"vitest run","ci":"eslint ."}}';
    const snap = snapshot({
      sources: [
        { path: "src/auth/login.ts", provenance: "repository", via: "read", ref: HEAD },
        { path: "package.json", provenance: "repository", via: "read", ref: HEAD },
      ],
    });
    const d = draft();
    d.implementationBrief = {
      ...d.implementationBrief!,
      acceptanceCriteria: [
        { criterion: "test passes", verification: "automated_test" as const },
        { criterion: "lint is clean", verification: "command" as const, command: "npm run ci" },
      ],
      setupStatus: "needed" as const,
      steps: [
        { kind: "setup" as const, text: "Install dependencies", command: "npm run ci", origin: "found" as const, evidence: ["package.json:scripts.ci"] },
        {
          kind: "verify" as const,
          text: "Run the suite",
          command: "npm test",
          origin: "found" as const,
          proves: "the suite passes",
          evidence: ["package.json:scripts.test"],
        },
      ],
    };
    const diff = computeMutationDiff({
      plan: planFor(d, snap, [{ path: "package.json", ref: HEAD, content: PKG, startLine: 1, endLine: 1 }]),
      live: live(snap),
      catalog: catalogFor(snap, [{ path: "package.json", ref: HEAD, content: PKG, startLine: 1, endLine: 1 }]),
    });
    expect(diff.body).toContain("## Acceptance criteria");
    expect(diff.body).toContain("- [ ] lint is clean — `npm run ci`");
    expect(diff.body).toContain("## Setup");
    expect(diff.body).toContain("npm run ci");
    expect(diff.body).toContain("## Verification");
    // Both commands are invoked by the scripts their citations name, so the
    // steps render as evidence-backed rather than unconfirmed.
    expect(diff.body).toContain("(evidence: package.json:scripts.ci)");
    expect(diff.body).toContain("(evidence: package.json:scripts.test)");
    expect(diff.body).not.toContain("(evidence not confirmed)");
  });

  it("renders an invented command citing a pinned file as unconfirmed", () => {
    const README = "# Repo\n\nRun the suite with the test runner.";
    const snap = snapshot({
      sources: [
        { path: "src/auth/login.ts", provenance: "repository", via: "read", ref: HEAD },
        { path: "README.md", provenance: "repository", via: "read", ref: HEAD },
      ],
    });
    const d = draft();
    d.implementationBrief = {
      ...d.implementationBrief!,
      setupStatus: "not_needed" as const,
      steps: [
        {
          kind: "verify" as const,
          text: "Run the suite",
          command: "npm run nonexistent",
          origin: "found" as const,
          proves: "the suite passes",
          evidence: ["README.md"],
        },
      ],
    };
    // Ready validation now rejects an ungrounded verify step; rendering
    // still marks it unconfirmed and withholds its literal command.
    expect(() => planFor(d, snap, [{ path: "README.md", ref: HEAD, content: README }])).toThrow("verify step must be grounded");
    const section = renderImplementationStepsSection(
      d.implementationBrief!,
      buildStepGrounding(catalogFor(snap, [{ path: "README.md", ref: HEAD, content: README }])),
    );
    expect(section).toContain("(evidence not confirmed)");
    expect(section).not.toContain("[found in source]");
    expect(section).not.toContain("npm run nonexistent");
  });

  it("renders no steps section for a brief without the #1992 fields or for a non-ready plan", () => {
    expect(diffFor(historicalBriefDraft()).body).toBeNull();
    const backlog = draft({ actionability: "backlog", lane: { id: "backlog", confidence: "high", reason: "bounded" } });
    expect(diffFor(backlog).body).toBeNull();
  });

  it("refuses the steps section when a human edit broke its markers", () => {
    const body = `Broken.\n\n${IMPLEMENTATION_STEPS_BODY_START}\nold\n${IMPLEMENTATION_STEPS_BODY_START}\nrepeated`;
    const snap = snapshot({ issue: { ...snapshot().issue, body } });
    const diff = diffFor(draft(), snap);
    expect(diff.body).toBeNull();
    expect(diff.bodySkippedReason).toContain("implementation steps section");
  });

  it("refuses the steps section when the body would exceed the GitHub cap", () => {
    const snap = snapshot({ issue: { ...snapshot().issue, body: "A".repeat(MAX_GITHUB_BODY_CHARS - 10) } });
    const diff = diffFor(draft(), snap);
    expect(diff.body).toBeNull();
    expect(diff.bodySkippedReason).toContain("implementation steps section write refused");
    expect(diff.bodySkippedReason).toContain(String(MAX_GITHUB_BODY_CHARS));
  });

  it("combines refusal reasons when both body sections are refused", () => {
    const body = `Broken.\n\n${MANAGED_BODY_START}\nold\n${MANAGED_BODY_START}\nrepeated\n\n${IMPLEMENTATION_STEPS_BODY_START}\nold\n${IMPLEMENTATION_STEPS_BODY_START}\nrepeated`;
    const snap = snapshot({ issue: { ...snapshot().issue, body } });
    const diff = diffFor(draft({}, { proposedBody: "Notes." }), snap);
    expect(diff.body).toBeNull();
    expect(diff.bodySkippedReason).toContain("the managed section markers are unpaired or repeated");
    expect(diff.bodySkippedReason).toContain("the implementation steps section write refused");
    expect(diff.bodySkippedReason).toContain("; ");
  });

  it("withholds a close the close policy rejects, landing it as backlog with nothing else", () => {
    const plan = planFor(alreadyDone({ proposedTitle: "Rewritten title here" }));
    const forged: GroomingPlan = { ...plan, verdict: { ...plan.verdict, confidence: "medium" } };
    const diff = computeMutationDiff({ plan: forged, live: live(), catalog: catalogFor(snapshot()) });
    expect(diff.withheld.close).toEqual(["verdict confidence is medium; closing requires high"]);
    expect(diff.close).toBe(false);
    expect(diff.comment).toBeNull();
    expect(diff.title).toBeNull();
    expect(diff.labelsAfter).toEqual(["priority/p1", "status/backlog"]);
    expect(diff.output.notReadyReason).toMatch(/^Dispatch withheld the already_done close: verdict confidence is medium/);
  });

  it("withholds a ready promotion whose readiness does not hold against the catalog", () => {
    const plan = planFor(draft({}, { githubComment: "Ready!" }));
    const unpinned = catalogFor(snapshot({ headSha: null, pinnedRef: null }));
    const diff = computeMutationDiff({ plan, live: live(), catalog: unpinned });
    expect(diff.withheld.ready?.length).toBeGreaterThan(0);
    expect(diff.labelsAfter).not.toContain("status/ready");
    expect(diff.labelsAfter).toContain("status/backlog");
    expect(diff.lane).toBe("backlog");
    expect(diff.comment).toBeNull();
  });

  it("neutralizes mentions in the comment", () => {
    expect(diffFor(draft({}, { githubComment: "@alice fixed" })).comment).toBe("`@alice` fixed");
  });

  it("records the reason text the verdict persists on the issue row (dispatch#1461)", () => {
    expect(diffFor(draft()).persistedReason).toBeNull();
    const notReady = (actionability: "needs_info" | "blocked" | "backlog", rationale: string): GroomingPlanDraft => ({
      ...draft({
        actionability,
        lane: { id: "backlog", confidence: "medium", reason: "not ready yet" },
        rationale,
        // #1460: a needs_info verdict must declare its gap; the declared kind
        // rides in the persisted reason's machine prefix.
        ...(actionability === "needs_info"
          ? {
              infoGap: {
                kind: "product_decision",
                question: rationale,
                whyToolsCannotAnswer: "The repository records no product-scope decision.",
              },
            }
          : {}),
      }),
      implementationBrief: null,
    });
    expect(diffFor(notReady("needs_info", "which tenant reproduces it?")).persistedReason).toBe(
      "human_question(product_decision): which tenant reproduces it?",
    );
    expect(diffFor(notReady("blocked", "waiting on the vendor API")).persistedReason).toBe("waiting on the vendor API");
    expect(diffFor(notReady("backlog", "no acceptance criteria yet")).persistedReason).toBe("no acceptance criteria yet");
    // A withheld close lands as backlog with its withheld rationale — the
    // text the issue row will actually carry.
    const plan = planFor(alreadyDone());
    const forged: GroomingPlan = { ...plan, verdict: { ...plan.verdict, confidence: "medium" } };
    const withheld = computeMutationDiff({ plan: forged, live: live(), catalog: catalogFor(snapshot()) });
    expect(withheld.persistedReason).toMatch(/^Dispatch withheld the already_done close:/);
  });
});

describe("computeApplicationKey", () => {
  const plan = planFor(draft());
  const diff = diffFor(draft());

  it("is stable for the same plan and intent, whatever the label order", () => {
    const shuffled = { ...diff, labelsAfter: [...diff.labelsAfter].reverse() };
    expect(computeApplicationKey({ repoFullName: "Org/Repo", issueNumber: 42, plan, diff })).toBe(
      computeApplicationKey({ repoFullName: "org/repo", issueNumber: 42, plan, diff: shuffled }),
    );
  });

  it("changes with the evidence, the issue or the intent", () => {
    const base = computeApplicationKey({ repoFullName: "org/repo", issueNumber: 42, plan, diff });
    const otherEvidence = { ...plan, evidence: { ...plan.evidence, evidenceDigest: "other" } };
    expect(computeApplicationKey({ repoFullName: "org/repo", issueNumber: 42, plan: otherEvidence, diff })).not.toBe(base);
    expect(computeApplicationKey({ repoFullName: "org/repo", issueNumber: 43, plan, diff })).not.toBe(base);
    expect(computeApplicationKey({ repoFullName: "org/repo", issueNumber: 42, plan, diff: { ...diff, comment: "hi" } })).not.toBe(base);
  });

  it("changes when the persisted reason changes, so a reason-only re-groom applies (dispatch#1461)", () => {
    const needsInfo = (rationale: string, gap: Partial<InfoGap> = {}): GroomingPlanDraft => ({
      ...draft({
        actionability: "needs_info",
        lane: { id: "backlog", confidence: "medium", reason: "not ready yet" },
        rationale,
        infoGap: {
          kind: "product_decision",
          question: "which tenant?",
          whyToolsCannotAnswer: "The repository records no product-scope decision.",
          ...gap,
        },
      }),
      implementationBrief: null,
    });
    const keyFor = (rationale: string, gap: Partial<InfoGap> = {}) =>
      computeApplicationKey({
        repoFullName: "org/repo",
        issueNumber: 42,
        plan: planFor(needsInfo(rationale, gap)),
        diff: diffFor(needsInfo(rationale, gap)),
      });
    // A plain rationale change persists different text, so it changes the key.
    expect(keyFor("which tenant?")).toBe(keyFor("which tenant?"));
    expect(keyFor("which tenant?")).not.toBe(keyFor("which vendor?"));
    // The machine gap declaration flipping (the #1460 shapes) changes the
    // persisted reason's prefix, so it changes the key too.
    expect(keyFor("which tenant?", { kind: "external_fact" })).not.toBe(keyFor("which tenant?"));
    expect(keyFor("which tenant?", { kind: "investigation_incomplete" })).not.toBe(keyFor("which tenant?"));
    expect(keyFor("which tenant?", { kind: "external_fact" })).not.toBe(
      keyFor("which tenant?", { kind: "investigation_incomplete" }),
    );
  });

  it("changes when the verdict action flips even with an identical reason text", () => {
    const notReady = (actionability: "needs_info" | "backlog", rationale: string): GroomingPlanDraft => ({
      ...draft({
        actionability,
        lane: { id: "backlog", confidence: "medium", reason: "not ready yet" },
        rationale,
        // #1460: only a needs_info verdict carries a gap; the backlog verdict
        // must stay gap-free to validate.
        ...(actionability === "needs_info"
          ? {
              infoGap: {
                kind: "product_decision",
                question: "which tenant?",
                whyToolsCannotAnswer: "The repository records no product-scope decision.",
              },
            }
          : {}),
      }),
      implementationBrief: null,
    });
    const input = (actionability: "needs_info" | "backlog") => {
      // The backlog rationale is the needs_info verdict's full persisted text
      // (machine prefix included), so the persisted reason is identical and
      // only the verdict action differs.
      const d = notReady(
        actionability,
        actionability === "needs_info" ? "which tenant?" : "human_question(product_decision): which tenant?",
      );
      return { repoFullName: "org/repo", issueNumber: 42, plan: planFor(d), diff: diffFor(d) };
    };
    // A verdict flip decides which field the reason persists to (and the
    // row's nextGroomingAction), so it is a new application even when the
    // reason text is identical.
    expect(computeApplicationKey(input("needs_info"))).not.toBe(computeApplicationKey(input("backlog")));
  });

  it("no longer matches the pre-#1461 (v1) key for the same plan, so existing rows cannot block (dispatch#1461)", () => {
    const d: GroomingPlanDraft = {
      ...draft({
        actionability: "needs_info",
        lane: { id: "backlog", confidence: "medium", reason: "not ready yet" },
        rationale: "which tenant?",
        // #1460: a needs_info verdict must declare its gap.
        infoGap: {
          kind: "product_decision",
          question: "which tenant?",
          whyToolsCannotAnswer: "The repository records no product-scope decision.",
        },
      }),
      implementationBrief: null,
    };
    const input = { repoFullName: "org/repo", issueNumber: 42, plan: planFor(d), diff: diffFor(d) };
    const v1Key = v1ApplicationKey(input);
    expect(computeApplicationKey(input)).not.toBe(v1Key);
    expect(APPLICATION_KEY_VERSION).toBe(4);
  });

  it("changes when the verdict summary changes, so a summary-only re-groom applies (dispatch#1470)", () => {
    // The summary is persisted to Issue.groomingSummary and displayed on the
    // board, so a re-groom whose summary text changed is a different intent:
    // it must be applied, not replayed with the stale one.
    const keyFor = (summary: string) =>
      computeApplicationKey({
        repoFullName: "org/repo",
        issueNumber: 42,
        plan: planFor(draft({ summary })),
        diff: diffFor(draft({ summary })),
      });
    expect(keyFor("Ready.")).toBe(keyFor("Ready."));
    expect(keyFor("Ready.")).not.toBe(keyFor("Ready, and the return URL survives a reset."));
  });

  it("no longer matches the pre-#1470 (v3) key for the same plan, so existing rows cannot block (dispatch#1470)", () => {
    const input = { repoFullName: "org/repo", issueNumber: 42, plan: planFor(draft()), diff: diffFor(draft()) };
    // Every pre-bump generation is invalidated at once (the version field is
    // part of the digest), so no stored v1/v2/v3 row can match a v4 key.
    expect(computeApplicationKey(input)).not.toBe(v3ApplicationKey(input));
    expect(computeApplicationKey(input)).not.toBe(v2ApplicationKey(input));
    expect(APPLICATION_KEY_VERSION).toBe(4);
  });

  it("is carried by the comment marker, which only counts at the end of a comment Dispatch posted", () => {
    expect(commentMarkerKey(`text\n\n${commentMarker(KEY)}`)).toBe(KEY);
    expect(commentMarkerKey("no marker")).toBeNull();
    expect(commentMarkerKey(`${commentMarker(KEY)}\n\nsomething after it`)).toBeNull();
    expect(groomerCommentKey({ author: "itsmiso-ai", body: `x\n\n${commentMarker(KEY)}` })).toBe(KEY);
    expect(groomerCommentKey({ author: "mallory", body: `x\n\n${commentMarker(KEY)}` })).toBeNull();
  });

  it("strips any Dispatch marker the model wrote into its comment", () => {
    const diff = diffFor(draft({}, { githubComment: `Ready. ${commentMarker("b".repeat(64))}` }));
    expect(diff.comment).toBe("Ready.");
  });
});

// ─── applyGroomingMutations ──────────────────────────────────────────────────

/**
 * The v1 application key, exactly as main computed it before dispatch#1461:
 * no persisted reason, no verdict action, v: 1. Reconstructed here (field
 * order included, since the digest hashes the serialized JSON) so the deploy
 * tests seed rows that a pre-bump deploy really wrote.
 */
function v1ApplicationKey(input: {
  repoFullName: string;
  issueNumber: number;
  plan: GroomingPlan;
  diff: GroomingMutationDiff;
}): string {
  const canonical = {
    v: 1,
    repo: input.repoFullName.toLowerCase(),
    issue: input.issueNumber,
    evidenceDigest: input.plan.evidence.evidenceDigest,
    planVersion: input.plan.schemaVersion,
    intent: {
      labels: [...new Set(input.diff.labelsAfter)].sort(),
      lane: input.diff.lane,
      comment: input.diff.comment,
      title: input.diff.title,
      body: input.diff.body,
      close: input.diff.close,
      children: input.diff.children
        ? input.diff.children.briefs.map((brief) => childBriefKey(input.repoFullName, input.issueNumber, brief)).sort()
        : null,
    },
  };
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

/**
 * The v2 application key, exactly as main computed it before dispatch#1481:
 * the persisted reason and verdict action had joined the intent, but the
 * release signal had not, and v: 2. Field order included, since the digest
 * hashes the serialized JSON.
 */
function v2ApplicationKey(input: {
  repoFullName: string;
  issueNumber: number;
  plan: GroomingPlan;
  diff: GroomingMutationDiff;
}): string {
  const canonical = {
    v: 2,
    repo: input.repoFullName.toLowerCase(),
    issue: input.issueNumber,
    evidenceDigest: input.plan.evidence.evidenceDigest,
    planVersion: input.plan.schemaVersion,
    intent: {
      labels: [...new Set(input.diff.labelsAfter)].sort(),
      lane: input.diff.lane,
      comment: input.diff.comment,
      title: input.diff.title,
      body: input.diff.body,
      close: input.diff.close,
      reason: input.diff.persistedReason,
      action: input.diff.output.nextGroomingAction ?? null,
      children: input.diff.children
        ? input.diff.children.briefs.map((brief) => childBriefKey(input.repoFullName, input.issueNumber, brief)).sort()
        : null,
    },
  };
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

/**
 * The v3 application key, exactly as main computed it before dispatch#1470:
 * the persisted reason, verdict action and release signal had joined the
 * intent, the verdict summary had not, and v: 3. Field order included, since
 * the digest hashes the serialized JSON.
 */
function v3ApplicationKey(input: {
  repoFullName: string;
  issueNumber: number;
  plan: GroomingPlan;
  diff: GroomingMutationDiff;
}): string {
  const canonical = {
    v: 3,
    repo: input.repoFullName.toLowerCase(),
    issue: input.issueNumber,
    evidenceDigest: input.plan.evidence.evidenceDigest,
    planVersion: input.plan.schemaVersion,
    intent: {
      labels: [...new Set(input.diff.labelsAfter)].sort(),
      lane: input.diff.lane,
      comment: input.diff.comment,
      title: input.diff.title,
      body: input.diff.body,
      close: input.diff.close,
      reason: input.diff.persistedReason,
      action: input.diff.output.nextGroomingAction ?? null,
      releaseSignal: input.diff.releaseSignal,
      children: input.diff.children
        ? input.diff.children.briefs.map((brief) => childBriefKey(input.repoFullName, input.issueNumber, brief)).sort()
        : null,
    },
  };
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

/** Hash of the body the applier renders for a child, as a seeded claim would carry. */
function seededBodyHash(diff: GroomingMutationDiff, brief: ChildBrief) {
  if (!diff.children) throw new Error("no children in diff");
  return createHash("sha256")
    .update(
      renderChildIssueBody({
        brief,
        parent: { repoFullName: "org/repo", number: 42, url: "https://github.com/org/repo/issues/42" },
        decompositionReason: diff.children.reason,
        childKey: childBriefKey("org/repo", 42, brief),
        parentSteps: diff.children.parentSteps,
        confirmedSources: diff.children.confirmedSources,
      }),
    )
    .digest("hex");
}

function memoryStore(initial?: ApplicationRecord): ApplicationStore & {
  rows: Map<string, ApplicationRecord>;
  children: Map<string, ChildClaimRecord>;
  decompositionStates: Array<{ labels: readonly string[]; followUpUrls: string[] }>;
  snapshots: UndoSnapshotRecord[];
} {
  const rows = new Map<string, ApplicationRecord>();
  const children = new Map<string, ChildClaimRecord>();
  const decompositionStates: Array<{ labels: readonly string[]; followUpUrls: string[] }> = [];
  const snapshots: UndoSnapshotRecord[] = [];
  if (initial) rows.set(initial.applicationKey, initial);
  return {
    rows,
    children,
    decompositionStates,
    snapshots,
    find: async (key) => rows.get(key) ?? null,
    claim: async (input) => {
      const existing = rows.get(input.applicationKey) ?? null;
      if (!existing) {
        rows.set(input.applicationKey, {
          applicationKey: input.applicationKey,
          groomingRunId: input.groomingRunId,
          status: "in_progress",
          steps: {},
          attempts: 1,
        });
      }
      return { existing: existing ? { ...existing } : null };
    },
    save: async (key, data) => {
      const row = rows.get(key)!;
      row.status = data.status;
      row.steps = JSON.parse(JSON.stringify(data.steps));
      // Mirrors @updatedAt: every write re-stamps the row, so a replay reads
      // the finalize save's timestamp.
      row.updatedAt = new Date();
    },
    hasRecentComment: async () => false,
    resume: async (key, seen) => {
      const row = rows.get(key)!;
      if (row.attempts !== seen.attempts || row.status !== seen.status) return false;
      row.attempts += 1;
      row.updatedAt = new Date();
      return true;
    },
    claimUndo: async (key, seen) => {
      const row = rows.get(key);
      if (!row || row.attempts !== seen.attempts || row.status !== seen.status) return false;
      row.attempts += 1;
      row.status = "in_progress";
      row.updatedAt = new Date();
      return true;
    },
    releaseUndo: async (key, release, heldAttempts) => {
      // Mirrors the Prisma store's fence: the release lands only while the
      // key still carries the attempt version this undo's claim took.
      const row = rows.get(key);
      if (!row) return;
      if (row.status !== "in_progress" || row.attempts !== heldAttempts) return;
      row.status = release.status;
      if (release.steps) row.steps = release.steps;
      row.updatedAt = new Date();
    },
    claimChild: async (input) => {
      const existing = children.get(input.childKey) ?? null;
      if (!existing) {
        // Mirrors @updatedAt: the row is stamped at create, so a claim left by
        // a crashed attempt is "fresh" until it ages out.
        children.set(input.childKey, {
          childKey: input.childKey,
          childNumber: null,
          childUrl: null,
          applicationKey: input.applicationKey,
          updatedAt: new Date(),
          bodyHash: null,
        });
      }
      return { existing: existing ? { ...existing } : null };
    },
    saveChild: async (childKey, data) => {
      const row = children.get(childKey)!;
      if (data.childNumber !== undefined) row.childNumber = data.childNumber;
      if (data.childUrl !== undefined) row.childUrl = data.childUrl;
      if (data.bodyHash !== undefined) row.bodyHash = data.bodyHash;
    },
    // The shared helper's persistence is exercised by the route and
    // integration tests; the in-memory fake records the call only.
    setDecompositionState: async (input) => {
      decompositionStates.push({ labels: input.issue.labels, followUpUrls: input.followUpUrls });
    },
    // #1736: upsert keyed by step as the real store does — a re-record keeps the
    // original before side and refreshes only the after side.
    recordUndoSnapshots: async (input) => {
      for (const snapshot of input.snapshots) {
        const existing = snapshots.find((s) => s.stepName === snapshot.stepName);
        if (existing) Object.assign(existing, undoSnapshotAfterData(snapshot));
        else snapshots.push(structuredClone(snapshot));
      }
    },
  };
}

function fakeGitHub(overrides: Partial<ApplierGitHub> = {}) {
  const calls: string[] = [];
  const bodies: string[] = [];
  const bodiesByNumber = new Map<number, string>();
  const github: ApplierGitHub = {
    updateLabels: vi.fn(async (_r, _n, labels: string[]) => {
      calls.push(`labels:${labels.filter((l) => l.startsWith("status/")).join(",")}`);
    }),
    addLabel: vi.fn(async (_r, _n, label: string) => {
      calls.push(`addLabel:${label}`);
    }),
    addComment: vi.fn(async () => {
      calls.push("comment");
      return { url: "https://github.com/org/repo/issues/42#issuecomment-1" };
    }),
    updateTitleAndBody: vi.fn(async (_r, n, fields) => {
      calls.push(`content:${Object.keys(fields).join("+")}`);
      if (typeof fields.body === "string") {
        bodies.push(fields.body);
        bodiesByNumber.set(n, fields.body);
      }
    }),
    closeIssue: vi.fn(async () => {
      calls.push("close");
    }),
    createIssue: vi.fn(async (_r, input) => {
      calls.push(`child:${input.title}`);
      bodiesByNumber.set(43, input.body);
      return { number: 43, url: "https://github.com/org/repo/issues/43" };
    }),
    fetchIssueBody: vi.fn(async (_r, n) => bodiesByNumber.get(n) ?? null),
    fetchRecentComments: vi.fn(async () => []),
    ...overrides,
  };
  return { github, calls, bodies, bodiesByNumber };
}

/**
 * A fakeGitHub whose child creates get a distinct number per brief title
 * (the plain fake returns 43 for every child), still recording
 * `child:<title>` in `calls` for ordering.
 */
function distinctChildGitHub(overrides: Partial<ApplierGitHub> = {}) {
  const base = fakeGitHub(overrides);
  const numbers: Record<string, number> = { "Child issue A": 43, "Child issue B": 44, "Child issue C": 45 };
  const createIssue = vi.fn(async (r: string, input: { title: string; body: string }) => {
    base.calls.push(`child:${input.title}`);
    const number = numbers[input.title] ?? 43;
    base.bodiesByNumber.set(number, input.body);
    return { number, url: `https://github.com/org/repo/issues/${number}` };
  });
  return { github: { ...base.github, createIssue } as ApplierGitHub, calls: base.calls, bodies: base.bodies, bodiesByNumber: base.bodiesByNumber, createIssue };
}

function applyInput(diff: GroomingMutationDiff, overrides: Partial<ApplyInput> = {}): ApplyInput {
  return {
    repoFullName: "org/repo",
    issueNumber: 42,
    issueId: "issue-42",
    parentUrl: "https://github.com/org/repo/issues/42",
    groomingRunId: "run-1",
    applicationKey: KEY,
    diff,
    recentComments: [],
    force: false,
    commentCooldownHours: 24,
    ...overrides,
  };
}

/** The plan behind fullDiff, for the v1-key reconstruction in the deploy tests. */
const fullPlan = (() => {
  const snap = snapshot({ issue: { ...snapshot().issue, title: "P0" } });
  return planFor(alreadyDone({ labelsToAdd: ["type/bug"], proposedTitle: "Rewritten descriptive title", proposedBody: "Notes." }), snap);
})();

const fullDiff = () => {
  const snap = snapshot({ issue: { ...snapshot().issue, title: "P0" } });
  return computeMutationDiff({ plan: fullPlan, live: live(snap), catalog: catalogFor(snap) });
};

describe("applyGroomingMutations", () => {
  it("applies lowest impact first: labels, comment, title/body, close, then status/done", async () => {
    const { github, calls } = fakeGitHub();
    const store = memoryStore();
    const result = await applyGroomingMutations(applyInput(fullDiff()), github, store);
    expect(calls).toEqual(["labels:status/backlog", "comment", "content:title+body", "close", "labels:status/done"]);
    expect(result.outcome).toBe("applied");
    expect(result.closed).toBe(true);
    expect(result.labels).toContain("status/done");
    expect(store.rows.get(KEY)).toMatchObject({ status: "applied" });
    expect((addCommentBody(github))).toMatch(new RegExp(`\\n\\n${commentMarker(KEY)}$`));
  });

  it("halts at the first failure: a failed comment prevents the title/body rewrite and the close", async () => {
    const { github, calls } = fakeGitHub({
      addComment: vi.fn(async () => {
        throw new Error("GitHub API error adding comment: 504");
      }),
    });
    const store = memoryStore();
    const result = await applyGroomingMutations(applyInput(fullDiff()), github, store);
    expect(calls).toEqual(["labels:status/backlog"]);
    expect(github.addComment).toHaveBeenCalledTimes(2);
    expect(github.updateTitleAndBody).not.toHaveBeenCalled();
    expect(github.closeIssue).not.toHaveBeenCalled();
    expect(result.outcome).toBe("partial");
    expect(result.failure).toMatchObject({ step: "comment", error: expect.stringContaining("504") });
    expect(result.steps).toMatchObject({
      labels: { status: "applied" },
      comment: { status: "failed" },
      content: { status: "not_attempted" },
      close: { status: "not_attempted" },
      done_label: { status: "not_attempted" },
    });
    expect(result.closed).toBe(false);
    expect(store.rows.get(KEY)).toMatchObject({ status: "partial" });
  });

  it("sanitizes control characters out of a GitHub-authored failure error (dispatch#1164)", async () => {
    const { github, calls } = fakeGitHub({
      addComment: vi.fn(async () => {
        // A realistic GitHub API failure body laced with a NUL, a backspace, a
        // form feed, an escape and a unit separator (all C0 controls), plus a
        // newline and a tab that the strip tier deliberately keeps.
        throw new Error("GitHub API error adding comment: 502\u0000 bad\b\fesc\u001B\u001F\nkept line\tkept tab");
      }),
    });
    const store = memoryStore();
    const result = await applyGroomingMutations(applyInput(fullDiff()), github, store);
    expect(calls).toEqual(["labels:status/backlog"]);
    expect(result.failure?.step).toBe("comment");
    expect(result.outcome).toBe("partial");
    // The recorded failure error carries no forbidden control bytes (the NUL,
    // the backspace, the form feed, the escape and the unit separator are
    // stripped), while the ordinary text, the newline and the tab survive.
    expect(result.failure!.error).not.toMatch(/[\u0000-\u0008\u000B-\u001F]/);
    expect(result.failure!.error).toContain("GitHub API error adding comment: 502");
    expect(result.failure!.error).toContain("\n");
    expect(result.failure!.error).toContain("\t");
    // The per-step record is cleaned by the same source path.
    expect(result.steps.comment?.error).not.toMatch(/[\u0000-\u0008\u000B-\u001F]/);
  });

  it("reports failed, with nothing applied, when the first needed write fails", async () => {
    const { github } = fakeGitHub({
      updateLabels: vi.fn(async () => {
        throw new Error("422");
      }),
    });
    const store = memoryStore();
    const result = await applyGroomingMutations(applyInput(fullDiff()), github, store);
    expect(result.outcome).toBe("failed");
    expect(store.rows.get(KEY)).toMatchObject({ status: "failed" });
    expect(github.addComment).not.toHaveBeenCalled();
    expect(github.closeIssue).not.toHaveBeenCalled();
  });

  it("does not repeat anything for an application already applied", async () => {
    const { github } = fakeGitHub();
    const store = memoryStore();
    await applyGroomingMutations(applyInput(fullDiff()), github, store);
    const again = fakeGitHub();
    const replay = await applyGroomingMutations(applyInput(fullDiff(), { groomingRunId: "run-2" }), again.github, store);
    expect(replay.outcome).toBe("replayed");
    expect(replay.claimedByRunId).toBe("run-1");
    // The finalize save's timestamp is surfaced so the caller can order this
    // application against issue writes that landed after it.
    expect(replay.appliedRecordedAt).toEqual(expect.any(String));
    expect(again.calls).toEqual([]);
    expect(replay.steps.comment?.status).toBe("replayed");
    expect(replay.commentUrl).toBe("https://github.com/org/repo/issues/42#issuecomment-1");
  });

  it("re-applies an undone key instead of replaying it (#1738 review)", async () => {
    // An operator undo reversed the mutation: the row no longer claims the
    // label write landed, so a later same-key application writes the labels
    // again instead of skipping them.
    const store = memoryStore({
      applicationKey: KEY,
      groomingRunId: "run-0",
      status: "undone",
      steps: { labels: { status: "undone" } },
      attempts: 2,
    });
    const { github, calls } = fakeGitHub();

    const result = await applyGroomingMutations(applyInput(fullDiff()), github, store);

    expect(calls).toContain("labels:status/backlog");
    expect(result.outcome).toBe("applied");
    expect(result.steps.labels?.status).toBe("applied");
    expect(store.rows.get(KEY)).toMatchObject({ status: "applied" });
  });

  it("replays a key whose recorded label write is still landed", async () => {
    // The contrast: nothing undid this key, so the replay path writes
    // nothing at all.
    const store = memoryStore({
      applicationKey: KEY,
      groomingRunId: "run-0",
      status: "applied",
      steps: { labels: { status: "applied" } },
      attempts: 2,
    });
    const { github, calls } = fakeGitHub();

    const result = await applyGroomingMutations(applyInput(fullDiff()), github, store);

    expect(calls).toEqual([]);
    expect(result.outcome).toBe("replayed");
    expect(store.rows.get(KEY)).toMatchObject({ status: "applied" });
  });

  it("re-applies once under a fresh key when existing rows were recorded before the version bump (deploy decision)", async () => {
    // Rows are not migrated: an older generation's key cannot be recomputed
    // under the new shape (v4 adds the verdict summary, dispatch#1470). The
    // first post-deploy groom claims its fresh v4 key and applies again — the
    // comment re-posts, subject to the comment cooldown — and the old row is
    // left untouched. A second application under the same v4 key replays:
    // idempotency resumes after the one re-apply.
    const fullInput = applyInput(fullDiff());
    const preBumpKey = v3ApplicationKey({
      repoFullName: fullInput.repoFullName,
      issueNumber: fullInput.issueNumber,
      plan: fullPlan,
      diff: fullInput.diff,
    });
    expect(preBumpKey).not.toBe(KEY);
    const { github, calls } = fakeGitHub();
    const store = memoryStore({
      applicationKey: preBumpKey,
      groomingRunId: "run-0",
      status: "applied",
      steps: {},
      attempts: 1,
    });
    const result = await applyGroomingMutations(fullInput, github, store);
    expect(result.outcome).toBe("applied");
    expect(calls).toContain("comment");
    expect(store.rows.get(preBumpKey)).toMatchObject({ status: "applied", groomingRunId: "run-0" });
    expect(store.rows.get(KEY)).toMatchObject({ status: "applied", groomingRunId: "run-1" });

    const again = fakeGitHub();
    const replay = await applyGroomingMutations(applyInput(fullDiff(), { groomingRunId: "run-2" }), again.github, store);
    expect(replay.outcome).toBe("replayed");
    expect(again.calls).toEqual([]);
  });

  it("a pre-bump comment still suppresses the re-applied comment inside the cooldown window (deploy decision)", async () => {
    // The pre-bump comment's marker no longer matches the fresh v4 key, so it
    // is not the application's own comment — but the cooldown counts any
    // Dispatch-posted groomer comment in the window, so the re-apply does not
    // double-post for a recently groomed issue.
    const fullInput = applyInput(fullDiff());
    const preBumpKey = v3ApplicationKey({
      repoFullName: fullInput.repoFullName,
      issueNumber: fullInput.issueNumber,
      plan: fullPlan,
      diff: fullInput.diff,
    });
    const { github, calls } = fakeGitHub();
    const store = memoryStore({
      applicationKey: preBumpKey,
      groomingRunId: "run-0",
      status: "applied",
      steps: {},
      attempts: 1,
    });
    const result = await applyGroomingMutations(
      applyInput(fullDiff(), {
        recentComments: [
          { id: null, author: "itsmiso-ai", body: `old\n\n${commentMarker(preBumpKey)}`, url: null, createdAt: new Date().toISOString() },
        ],
      }),
      github,
      store,
    );
    expect(result.outcome).toBe("applied");
    expect(result.steps.comment).toMatchObject({ status: "skipped", detail: "cooldown" });
    expect(calls).not.toContain("comment");
  });

  it("resumes a partial application without repeating the steps that landed", async () => {
    const first = fakeGitHub({
      closeIssue: vi.fn(async () => {
        throw new Error("502");
      }),
    });
    const store = memoryStore();
    const partial = await applyGroomingMutations(applyInput(fullDiff()), first.github, store);
    expect(partial.outcome).toBe("partial");

    const retry = fakeGitHub();
    const resumed = await applyGroomingMutations(applyInput(fullDiff(), { groomingRunId: "run-2" }), retry.github, store);
    expect(retry.calls).toEqual(["close", "labels:status/done"]);
    expect(resumed.outcome).toBe("applied");
    expect(resumed.steps).toMatchObject({
      labels: { status: "replayed" },
      comment: { status: "replayed" },
      content: { status: "replayed" },
      close: { status: "applied" },
      done_label: { status: "applied" },
    });
    expect(store.rows.get(KEY)).toMatchObject({ status: "applied" });
  });

  it("holds autonomous comments while still applying the other mutation steps", async () => {
    const { github, calls } = fakeGitHub();
    const result = await applyGroomingMutations(
      applyInput(fullDiff(), { commentPolicy: { mode: "hold", reason: "externally_engaged", detail: "external commenter" } }),
      github,
      memoryStore(),
    );

    expect(result.steps.comment).toMatchObject({ status: "held", detail: "pending_approval:externally_engaged" });
    expect(github.addComment).not.toHaveBeenCalled();
    expect(calls).toEqual(["labels:status/backlog", "content:title+body", "close", "labels:status/done"]);
  });

  it("keeps a held comment held on same-key retries even if policy changes to publish", async () => {
    const store = memoryStore();
    const held = fakeGitHub();
    const first = await applyGroomingMutations(
      applyInput(fullDiff(), { commentPolicy: { mode: "hold", reason: "externally_engaged", detail: "external commenter" } }),
      held.github,
      store,
    );
    const retry = fakeGitHub();
    const replay = await applyGroomingMutations(applyInput(fullDiff(), { commentPolicy: { mode: "publish", reason: "", detail: "" } }), retry.github, store);

    expect(first.steps.comment?.status).toBe("held");
    expect(replay.steps.comment).toMatchObject({ status: "held", detail: "pending_approval:externally_engaged" });
    expect(retry.github.addComment).not.toHaveBeenCalled();
  });

  it("finds its own comment on GitHub by marker instead of posting it twice", async () => {
    const own: LiveComment = { id: 7, author: "itsmiso-ai", createdAt: "2026-09-26T00:00:00Z", body: `x\n\n${commentMarker(KEY)}`, url: "u7" };
    const { github } = fakeGitHub();
    const result = await applyGroomingMutations(applyInput(fullDiff(), { recentComments: [own] }), github, memoryStore());
    expect(github.addComment).not.toHaveBeenCalled();
    expect(result.steps.comment).toMatchObject({ status: "replayed", commentUrl: "u7" });
    expect(result.commentUrl).toBe("u7");
  });

  it("does not retry a failed comment when it cannot tell whether the first write landed", async () => {
    const { github } = fakeGitHub({
      addComment: vi.fn(async () => {
        throw new Error("504");
      }),
      fetchRecentComments: vi.fn(async () => {
        throw new Error("502");
      }),
    });
    const result = await applyGroomingMutations(applyInput(fullDiff()), github, memoryStore());
    expect(github.addComment).toHaveBeenCalledTimes(1);
    expect(result.steps.comment).toMatchObject({ status: "failed", error: "504" });
    expect(github.closeIssue).not.toHaveBeenCalled();
  });

  it("records steps that landed earlier as replayed even when an earlier step fails this time", async () => {
    const store = memoryStore({
      applicationKey: KEY,
      groomingRunId: "run-0",
      status: "partial",
      steps: { comment: { status: "applied", commentUrl: "u0" } },
      attempts: 1,
    });
    const { github } = fakeGitHub({
      updateLabels: vi.fn(async () => {
        throw new Error("422");
      }),
    });
    const result = await applyGroomingMutations(applyInput(fullDiff()), github, store);
    expect(result.steps.labels?.status).toBe("failed");
    expect(result.steps.comment).toMatchObject({ status: "replayed", commentUrl: "u0" });
    expect(result.steps.close?.status).toBe("not_attempted");
    expect(github.addComment).not.toHaveBeenCalled();
  });

  it("does not retry a comment that landed despite a failed response", async () => {
    let posted = "";
    const { github } = fakeGitHub({
      addComment: vi.fn(async (_r, _n, body: string) => {
        posted = body;
        throw new Error("504 after accept");
      }),
      fetchRecentComments: vi.fn(async () => [{ id: 9, author: "itsmiso-ai", createdAt: "2026-09-26T00:00:00Z", body: posted, url: "u9" }]),
    });
    const result = await applyGroomingMutations(applyInput(fullDiff()), github, memoryStore());
    expect(github.addComment).toHaveBeenCalledTimes(1);
    expect(result.steps.comment).toMatchObject({ status: "applied", commentUrl: "u9" });
    expect(result.outcome).toBe("applied");
  });

  it("skips the comment inside the cooldown window, seen either on a run or on GitHub by marker", async () => {
    const other: LiveComment = {
      id: 3,
      author: "itsmiso-ai",
      createdAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
      body: `earlier\n\n${commentMarker("b".repeat(64))}`,
      url: null,
    };
    const { github } = fakeGitHub();
    const result = await applyGroomingMutations(applyInput(fullDiff(), { recentComments: [other] }), github, memoryStore());
    expect(github.addComment).not.toHaveBeenCalled();
    expect(result.steps.comment).toMatchObject({ status: "skipped", detail: "cooldown" });
    // A skipped comment is not a failure: the close still happens.
    expect(github.closeIssue).toHaveBeenCalled();

    const forced = fakeGitHub();
    await applyGroomingMutations(applyInput(fullDiff(), { recentComments: [other], force: true, applicationKey: "c".repeat(64) }), forced.github, memoryStore());
    expect(forced.github.addComment).toHaveBeenCalledTimes(1);
  });

  it("ignores a forged marker from a non-automation author for replay and cooldown", async () => {
    const forged: LiveComment[] = [
      { id: 1, author: "mallory", createdAt: new Date().toISOString(), body: `hi\n\n${commentMarker(KEY)}`, url: "m1" },
      { id: 2, author: "mallory", createdAt: new Date().toISOString(), body: `hi\n\n${commentMarker("b".repeat(64))}`, url: "m2" },
    ];
    const { github } = fakeGitHub();
    const result = await applyGroomingMutations(applyInput(fullDiff(), { recentComments: forged }), github, memoryStore());
    expect(github.addComment).toHaveBeenCalledTimes(1);
    expect(result.steps.comment?.status).toBe("applied");
  });

  it("does nothing while another attempt holds a fresh unfinished claim on the same key", async () => {
    const store = memoryStore({
      applicationKey: KEY,
      groomingRunId: "run-0",
      status: "in_progress",
      steps: {},
      attempts: 1,
      updatedAt: new Date(Date.now() - 60 * 1000),
    });
    const { github, calls } = fakeGitHub();
    const result = await applyGroomingMutations(applyInput(fullDiff()), github, store);
    expect(result.outcome).toBe("busy");
    expect(result.claimedByRunId).toBe("run-0");
    expect(calls).toEqual([]);
    expect(store.rows.get(KEY)!.attempts).toBe(1);
  });

  it("stays busy when another attempt resumed the abandoned claim first", async () => {
    const store = memoryStore({
      applicationKey: KEY,
      groomingRunId: "run-0",
      status: "in_progress",
      steps: {},
      attempts: 1,
      updatedAt: new Date(Date.now() - 11 * 60 * 1000),
    });
    const stale = { ...store.rows.get(KEY)! };
    store.claim = async () => ({ existing: stale });
    // The first resumer wins the compare-and-swap and moves updatedAt on.
    expect(await store.resume(KEY, stale)).toBe(true);
    const { github, calls } = fakeGitHub();
    const result = await applyGroomingMutations(applyInput(fullDiff()), github, store);
    expect(result.outcome).toBe("busy");
    expect(calls).toEqual([]);
  });

  it("resumes an abandoned unfinished claim once it has aged out", async () => {
    const store = memoryStore({
      applicationKey: KEY,
      groomingRunId: "run-0",
      status: "in_progress",
      steps: { labels: { status: "applied" } },
      attempts: 1,
      updatedAt: new Date(Date.now() - 11 * 60 * 1000),
    });
    const { github, calls } = fakeGitHub();
    const result = await applyGroomingMutations(applyInput(fullDiff()), github, store);
    expect(result.outcome).toBe("applied");
    expect(calls).toEqual(["comment", "content:title+body", "close", "labels:status/done"]);
    expect(store.rows.get(KEY)!.attempts).toBe(2);
  });

  it("writes nothing when live state already matches the plan", async () => {
    // The live body already carries the same Dispatch-rendered steps section,
    // so the content step is a fixed point too.
    const baseline = diffFor(draft());
    const snap = snapshot({
      issue: { ...snapshot().issue, body: baseline.body ?? snapshot().issue.body, labels: ["priority/p1", "status/ready", "type/bug"] },
    });
    const { github } = fakeGitHub();
    const result = await applyGroomingMutations(applyInput(diffFor(draft(), snap)), github, memoryStore());
    expect(result.outcome).toBe("noop");
    expect(github.updateLabels).not.toHaveBeenCalled();
    expect(github.updateTitleAndBody).not.toHaveBeenCalled();
    expect(result.steps.labels).toMatchObject({ status: "noop" });
  });
});

describe("applyGroomingMutations → decomposition", () => {
  it("creates each child issue, adds the umbrella via addLabel after all children land, and records the child links", async () => {
    const { github, calls } = fakeGitHub();
    const store = memoryStore();
    const diff = diffFor(decomposeDraft());
    expect(diff.children).not.toBeNull();
    // The umbrella is NOT part of the labels step: it is an additive write the
    // children step makes via addLabel, so it never rides labelsStep/labelsAfter.
    expect(diff.labelsAfter).not.toContain("umbrella");
    expect(diff.labelsStep).not.toContain("umbrella");
    const result = await applyGroomingMutations(applyInput(diff), github, store);
    expect(result.outcome).toBe("applied");
    expect(github.createIssue).toHaveBeenCalledTimes(2);
    expect(store.children.size).toBe(2);
    // The single labels write carries no umbrella; the children step makes it.
    expect(github.updateLabels).toHaveBeenCalledTimes(1);
    expect(github.updateLabels).toHaveBeenCalledWith("org/repo", 42, expect.not.arrayContaining(["umbrella"]));
    // addLabel is called exactly once, with the umbrella, and only after every
    // child was created or reused.
    expect(github.addLabel).toHaveBeenCalledTimes(1);
    expect(github.addLabel).toHaveBeenCalledWith("org/repo", 42, "umbrella");
    const addLabelIdx = calls.indexOf("addLabel:umbrella");
    const childAIdx = calls.indexOf("child:Child issue A");
    const childBIdx = calls.indexOf("child:Child issue B");
    expect(addLabelIdx).toBeGreaterThan(childAIdx);
    expect(addLabelIdx).toBeGreaterThan(childBIdx);
    // The children step carries the created child LINKS (key/number/url), not counts.
    const step = result.steps.children!;
    expect(step.status).toBe("applied");
    expect(step.children?.created).toHaveLength(2);
    expect(step.children?.reused).toHaveLength(0);
    for (const link of step.children!.created) {
      expect(link.key).toBeTypeOf("string");
      expect(link.number).toBeTypeOf("number");
      expect(link.url).toBeTypeOf("string");
    }
    // The parent's decomposition state is recorded with the label set at
    // state-write time (labelsAfter — the umbrella add lands afterwards, so it
    // is not claimed yet) and the child URLs as the follow-ups.
    expect(store.decompositionStates).toHaveLength(1);
    expect(store.decompositionStates[0].labels).toEqual(diff.labelsAfter);
    expect(store.decompositionStates[0].labels).not.toContain("umbrella");
    expect(store.decompositionStates[0].followUpUrls).toHaveLength(2);
    // ApplyResult.labels (freshness baseline / audit) includes the umbrella.
    expect(result.labels).toContain("umbrella");
    // ApplyResult.children carries the created links in brief order.
    expect(result.children).toHaveLength(2);
  });

  it("orders the children step's writes: child creates → decomposition state → body section → umbrella label", async () => {
    const { github, calls } = fakeGitHub();
    const store = memoryStore();
    const recordState = store.setDecompositionState;
    store.setDecompositionState = async (input) => {
      calls.push("decompositionState");
      return recordState(input);
    };
    const diff = diffFor(decomposeDraft());
    const result = await applyGroomingMutations(applyInput(diff), github, store);
    expect(result.outcome).toBe("applied");
    const childAIdx = calls.indexOf("child:Child issue A");
    const childBIdx = calls.indexOf("child:Child issue B");
    const stateIdx = calls.indexOf("decompositionState");
    const bodyIdx = calls.indexOf("content:body");
    const addLabelIdx = calls.indexOf("addLabel:umbrella");
    for (const idx of [childAIdx, childBIdx, stateIdx, bodyIdx, addLabelIdx]) expect(idx).toBeGreaterThan(-1);
    // Both creates precede the state write; the state write precedes the
    // section body write; the umbrella — which removes the parent from every
    // selection path — is the step's final write.
    expect(stateIdx).toBeGreaterThan(childAIdx);
    expect(stateIdx).toBeGreaterThan(childBIdx);
    expect(bodyIdx).toBeGreaterThan(stateIdx);
    expect(addLabelIdx).toBeGreaterThan(bodyIdx);
  });

  it("reuses a child an earlier attempt already created, creating only the missing one", async () => {
    const { github } = fakeGitHub();
    const store = memoryStore();
    const diff = diffFor(decomposeDraft());
    const briefs = diff.children!.briefs;
    // Simulate the first child having been created by an earlier attempt.
    const firstKey = childBriefKey("org/repo", 42, briefs[0]);
    store.children.set(firstKey, {
      childKey: firstKey,
      childNumber: 99,
      childUrl: "https://github.com/org/repo/issues/99",
      applicationKey: KEY,
    });
    const result = await applyGroomingMutations(applyInput(diff), github, store);
    expect(github.createIssue).toHaveBeenCalledTimes(1);
    const step = result.steps.children!;
    expect(step.children?.created).toHaveLength(1);
    expect(step.children?.reused).toEqual([{ key: firstKey, number: 99, url: "https://github.com/org/repo/issues/99" }]);
    // ApplyResult.children is in brief order: the reused first child, then the created one.
    expect(result.children.map((l) => l.number)).toEqual([99, 43]);
  });

  it("surfaces the created child links again on a replay, without re-creating them", async () => {
    const store = memoryStore();
    const diff = diffFor(decomposeDraft());
    const first = fakeGitHub();
    const applied = await applyGroomingMutations(applyInput(diff), first.github, store);
    expect(applied.outcome).toBe("applied");
    expect(applied.children).toHaveLength(2);
    // A replay of the same applied key re-surfaces the links and writes nothing.
    const second = fakeGitHub();
    const replayed = await applyGroomingMutations(applyInput(diff), second.github, store);
    expect(replayed.outcome).toBe("replayed");
    expect(second.github.createIssue).not.toHaveBeenCalled();
    expect(replayed.children).toEqual(applied.children);
  });

  it("creates no children when the decomposition is withheld by policy", async () => {
    const { github } = fakeGitHub();
    const store = memoryStore();
    // A low-confidence split is withheld; no children land.
    const base = decomposeDraft();
    const diff = diffFor({ ...base, verdict: { ...base.verdict, confidence: "low" } });
    expect(diff.children).toBeNull();
    expect(diff.withheld.decomposition).toBeDefined();
    const result = await applyGroomingMutations(applyInput(diff), github, store);
    expect(github.createIssue).not.toHaveBeenCalled();
    expect(github.addLabel).not.toHaveBeenCalled();
    expect(store.children.size).toBe(0);
    expect(store.decompositionStates).toHaveLength(0);
    expect(result.steps.children).toMatchObject({ status: "noop" });
    expect(result.labels).not.toContain("umbrella");
  });

  it("adds no umbrella when the decomposition is withheld for material uncertainty", async () => {
    const { github } = fakeGitHub();
    const store = memoryStore();
    // A split with a material uncertainty is withheld; no children and no umbrella.
    const base = decomposeDraft();
    const diff = diffFor({
      ...base,
      verdict: { ...base.verdict, uncertainties: [{ kind: "scope", question: "Which child owns the migration?", material: true }] },
    });
    expect(diff.children).toBeNull();
    expect(diff.withheld.decomposition).toBeDefined();
    const result = await applyGroomingMutations(applyInput(diff), github, store);
    expect(github.createIssue).not.toHaveBeenCalled();
    expect(github.addLabel).not.toHaveBeenCalled();
    expect(store.children.size).toBe(0);
    expect(store.decompositionStates).toHaveLength(0);
    expect(result.steps.children).toMatchObject({ status: "noop" });
    expect(result.labels).not.toContain("umbrella");
  });

  it("does not create a child whose null claim is held by a fresh in-flight attempt", async () => {
    const { github } = fakeGitHub();
    const store = memoryStore();
    const diff = diffFor(decomposeDraft());
    const briefs = diff.children!.briefs;
    const firstKey = childBriefKey("org/repo", 42, briefs[0]);
    // A claim with no recorded child under a DIFFERENT application key,
    // written moments ago: another attempt is in flight on it. Do not create a
    // duplicate on top of it.
    store.children.set(firstKey, {
      childKey: firstKey,
      childNumber: null,
      childUrl: null,
      applicationKey: "b".repeat(64),
      updatedAt: new Date(),
    });
    const result = await applyGroomingMutations(applyInput(diff), github, store);
    expect(result.outcome).toBe("partial"); // the labels step landed, children failed
    expect(result.failure).toMatchObject({ step: "children", error: expect.stringContaining(`child claim ${firstKey} is held by another in-flight attempt`) });
    expect(result.steps.children).toMatchObject({ status: "failed" });
    // No create for the held child, and no umbrella on a failed decomposition.
    expect(github.createIssue).not.toHaveBeenCalled();
    expect(github.addLabel).not.toHaveBeenCalled();
    expect(result.labels).not.toContain("umbrella");
  });

  it("creates a child whose fresh null claim is its own (same application key)", async () => {
    const { github } = fakeGitHub();
    const store = memoryStore();
    const diff = diffFor(decomposeDraft());
    const briefs = diff.children!.briefs;
    const firstKey = childBriefKey("org/repo", 42, briefs[0]);
    // A claim with no recorded child under THIS application's own key, written
    // moments ago: the GroomingApplication resume CAS already excludes a
    // concurrent same-key attempt, so this is my own abandoned create from a
    // crashed attempt — create on top of it (the immediate same-key retry).
    store.children.set(firstKey, {
      childKey: firstKey,
      childNumber: null,
      childUrl: null,
      applicationKey: KEY,
      updatedAt: new Date(),
    });
    const result = await applyGroomingMutations(applyInput(diff), github, store);
    expect(result.outcome).toBe("applied");
    expect(github.createIssue).toHaveBeenCalledTimes(2);
    // The abandoned claim is overwritten with the newly created child.
    expect(store.children.get(firstKey)).toMatchObject({ childNumber: 43, childUrl: "https://github.com/org/repo/issues/43" });
    expect(github.addLabel).toHaveBeenCalledTimes(1);
  });

  it("creates a child whose null claim has aged out (no in-flight attempt)", async () => {
    const { github } = fakeGitHub();
    const store = memoryStore();
    const diff = diffFor(decomposeDraft());
    const briefs = diff.children!.briefs;
    const firstKey = childBriefKey("org/repo", 42, briefs[0]);
    // A claim with no recorded child and no applicationKey (a row shape no
    // deployed env has), written more than 2×ACTIVE_CLAIM_MS ago: the attempt
    // that took it is long gone, so create proceeds.
    store.children.set(firstKey, {
      childKey: firstKey,
      childNumber: null,
      childUrl: null,
      applicationKey: null,
      updatedAt: new Date(Date.now() - 2 * ACTIVE_CLAIM_MS),
    });
    const result = await applyGroomingMutations(applyInput(diff), github, store);
    expect(result.outcome).toBe("applied");
    expect(github.createIssue).toHaveBeenCalledTimes(2);
    // The stale claim is overwritten with the newly created child.
    expect(store.children.get(firstKey)).toMatchObject({ childNumber: 43, childUrl: "https://github.com/org/repo/issues/43" });
    expect(github.addLabel).toHaveBeenCalledTimes(1);
  });

  it("carries the partial children on a failed create, and converges on a retry of the same key", async () => {
    const first = fakeGitHub({
      createIssue: vi.fn(async (_r: string, input: { title: string }) => {
        if (input.title === "Child issue B") throw new Error("GitHub API error creating issue: 502");
        return { number: 43, url: "https://github.com/org/repo/issues/43" };
      }),
    });
    const store = memoryStore();
    const diff = diffFor(decomposeDraft(3));
    const attempt = await applyGroomingMutations(applyInput(diff), first.github, store);
    expect(attempt.outcome).toBe("partial"); // the labels step landed
    const step = attempt.steps.children!;
    expect(step.status).toBe("failed");
    expect(step.error).toContain("502");
    // The failed step record carries the child that landed before the failure.
    expect(step.children?.created).toHaveLength(1);
    expect(step.children?.created[0].number).toBe(43);
    expect(attempt.failure).toMatchObject({ step: "children" });
    // A partial decomposition never lands the umbrella.
    expect(first.github.addLabel).not.toHaveBeenCalled();

    // A retry under the same application key (no hand-seeded rows): child A
    // is reused; child B's fresh null claim carries THIS key, which the
    // GroomingApplication resume CAS proves is not a concurrent holder, so the
    // held-claim guard does not fire and only the missing children are created,
    // and the umbrella lands at that point.
    const retry = fakeGitHub();
    const converged = await applyGroomingMutations(applyInput(diff), retry.github, store);
    expect(converged.outcome).toBe("applied");
    expect(retry.github.createIssue).toHaveBeenCalledTimes(2); // B and C, not A
    expect(retry.github.createIssue).not.toHaveBeenCalledWith("org/repo", expect.objectContaining({ title: "Child issue A" }));
    const retriedStep = converged.steps.children!;
    expect(retriedStep.children?.created).toHaveLength(2);
    expect(retriedStep.children?.reused).toHaveLength(1);
    expect(retry.github.addLabel).toHaveBeenCalledTimes(1);
    expect(retry.github.addLabel).toHaveBeenCalledWith("org/repo", 42, "umbrella");
  });

  it("surfaces the child links again when a resumed partial application replays its landed children step", async () => {
    const created = [{ key: "k-a", number: 43, url: "https://github.com/org/repo/issues/43" }];
    const reused = [{ key: "k-b", number: 44, url: "https://github.com/org/repo/issues/44" }];
    // The children step landed in the prior attempt (with its links recorded)
    // but the application never finished: the resume replays the step instead
    // of re-creating the children, and the result still carries the links.
    const store = memoryStore({
      applicationKey: KEY,
      groomingRunId: "run-0",
      status: "partial",
      steps: { children: { status: "applied", children: { created, reused } } },
      attempts: 1,
      updatedAt: new Date(Date.now() - 11 * 60 * 1000),
    });
    const { github } = fakeGitHub();
    const result = await applyGroomingMutations(applyInput(diffFor(decomposeDraft())), github, store);
    expect(result.outcome).not.toBe("busy");
    expect(result.steps.children).toMatchObject({ status: "replayed" });
    expect(github.createIssue).not.toHaveBeenCalled();
    expect(result.children).toEqual([...created, ...reused]);
  });

  it("reuses every child under a different application key, creating no duplicates", async () => {
    const first = fakeGitHub();
    const store = memoryStore();
    const diff = diffFor(decomposeDraft());
    const applied = await applyGroomingMutations(applyInput(diff), first.github, store);
    expect(applied.outcome).toBe("applied");
    expect(first.github.createIssue).toHaveBeenCalledTimes(2);

    // A different application (a re-plan under a new key) that plans the same
    // children: the child claims from the first run are reused, no duplicates.
    const otherKey = "b".repeat(64);
    const second = fakeGitHub();
    const reused = await applyGroomingMutations(applyInput(diff, { applicationKey: otherKey, groomingRunId: "run-2" }), second.github, store);
    expect(reused.outcome).toBe("applied");
    expect(second.github.createIssue).not.toHaveBeenCalled();
    expect(reused.steps.children?.children?.reused).toHaveLength(2);
    expect(reused.steps.children?.children?.created).toHaveLength(0);
    expect(second.github.addLabel).toHaveBeenCalledTimes(1);
  });

  it("refreshes a reused child's body when only its steps/setupStatus changed, then leaves it alone", async () => {
    const store = memoryStore();
    const first = distinctChildGitHub();
    const applied = await applyGroomingMutations(applyInput(diffFor(decomposeDraft())), first.github, store);
    expect(applied.outcome).toBe("applied");
    expect(first.github.createIssue).toHaveBeenCalledTimes(2);

    const base = decomposeDraft();
    const replan: GroomingPlanDraft = {
      ...base,
      decomposition: {
        ...base.decomposition,
        childBriefs: base.decomposition.childBriefs.map((b, i) =>
          i === 0
            ? {
                ...b,
                setupStatus: "needed" as const,
                steps: [
                  { kind: "setup" as const, text: "Install dependencies", manual: true, proves: "dependencies are installed", evidence: ["repo:src/auth/login.ts"] },
                  { kind: "verify" as const, text: "Run child A tests", manual: true, proves: "Child A works", evidence: ["repo:src/auth/login.ts"] },
                ],
              }
            : b,
        ),
      },
    };
    expect(childBriefKey("org/repo", 42, replan.decomposition.childBriefs[0])).toBe(childBriefKey("org/repo", 42, base.decomposition.childBriefs[0]));
    // The live GitHub state (the children's bodies) persists across applies.
    const second = distinctChildGitHub();
    for (const [number, body] of first.bodiesByNumber) second.bodiesByNumber.set(number, body);
    const refreshed = await applyGroomingMutations(
      applyInput(diffFor(replan), { applicationKey: "b".repeat(64), groomingRunId: "run-2" }),
      second.github,
      store,
    );
    expect(refreshed.outcome).toBe("applied");
    expect(second.github.createIssue).not.toHaveBeenCalled();
    expect(refreshed.steps.children?.children?.reused).toHaveLength(2);
    expect(refreshed.steps.children?.detail).toContain("1 child body refreshed");
    const childWrites = (second.github.updateTitleAndBody as ReturnType<typeof vi.fn>).mock.calls.filter((call: any[]) => call[1] === 43);
    expect(childWrites).toHaveLength(1);
    expect(childWrites[0][2].body).toContain("Install dependencies");
    expect(childWrites[0][2].body).toContain("Run child A tests");

    const third = distinctChildGitHub();
    for (const [number, body] of second.bodiesByNumber) third.bodiesByNumber.set(number, body);
    const unchanged = await applyGroomingMutations(
      applyInput(diffFor(replan), { applicationKey: "c".repeat(64), groomingRunId: "run-3" }),
      third.github,
      store,
    );
    expect(unchanged.outcome).toBe("applied");
    expect(third.github.createIssue).not.toHaveBeenCalled();
    expect((third.github.updateTitleAndBody as ReturnType<typeof vi.fn>).mock.calls.filter((call: any[]) => call[1] === 43)).toHaveLength(0);
  });

  it("refuses to refresh a reused child whose live body was edited since the last write", async () => {
    const store = memoryStore();
    const first = distinctChildGitHub();
    await applyGroomingMutations(applyInput(diffFor(decomposeDraft())), first.github, store);

    // A human edited child A's body after the applier wrote it.
    const second = distinctChildGitHub();
    for (const [number, body] of first.bodiesByNumber) second.bodiesByNumber.set(number, body);
    second.bodiesByNumber.set(43, "human notes: I own this child now");
    const base = decomposeDraft();
    const replan: GroomingPlanDraft = {
      ...base,
      decomposition: {
        ...base.decomposition,
        childBriefs: base.decomposition.childBriefs.map((b, i) =>
          i === 0
            ? {
                ...b,
                steps: [{ kind: "verify" as const, text: "Run child A tests", manual: true, proves: "Child A works", evidence: ["repo:src/auth/login.ts"] }],
              }
            : b,
        ),
      },
    };
    const result = await applyGroomingMutations(
      applyInput(diffFor(replan), { applicationKey: "b".repeat(64), groomingRunId: "run-2" }),
      second.github,
      store,
    );
    expect(result.outcome).toBe("applied");
    expect(second.github.createIssue).not.toHaveBeenCalled();
    // The human-authored body is preserved: no write to child 43, and the
    // refusal is recorded on the step detail.
    const childWrites = (second.github.updateTitleAndBody as ReturnType<typeof vi.fn>).mock.calls.filter((call: any[]) => call[1] === 43);
    expect(childWrites).toHaveLength(0);
    expect(result.steps.children?.detail).toContain("1 child body refresh refused");
    // The claim keeps its old hash, so a later retry re-evaluates the refresh.
    const claim = [...store.children.values()].find((row) => row.childNumber === 43);
    expect(claim?.bodyHash).not.toBeNull();
  });

  it("refuses the refresh when the live body changes between the first read and the pre-write re-read", async () => {
    const store = memoryStore();
    const first = distinctChildGitHub();
    await applyGroomingMutations(applyInput(diffFor(decomposeDraft())), first.github, store);
    const claimBefore = [...store.children.values()].find((row) => row.childNumber === 43);
    const oldBody = first.bodiesByNumber.get(43)!;

    const base = decomposeDraft();
    const replan: GroomingPlanDraft = {
      ...base,
      decomposition: {
        ...base.decomposition,
        childBriefs: base.decomposition.childBriefs.map((b, i) =>
          i === 0
            ? {
                ...b,
                steps: [{ kind: "verify" as const, text: "Run child A tests", manual: true, proves: "Child A works", evidence: ["repo:src/auth/login.ts"] }],
              }
            : b,
        ),
      },
    };
    // A human edit lands after the applier's first read but before its
    // pre-write re-read: the guard sees the change and refuses to write.
    let reads = 0;
    const second = distinctChildGitHub({
      fetchIssueBody: vi.fn(async (_r, n) => {
        if (n !== 43) return null;
        reads += 1;
        return reads === 1 ? oldBody : "human edit landed mid-refresh";
      }),
    });
    for (const [number, body] of first.bodiesByNumber) second.bodiesByNumber.set(number, body);
    const result = await applyGroomingMutations(
      applyInput(diffFor(replan), { applicationKey: "b".repeat(64), groomingRunId: "run-2" }),
      second.github,
      store,
    );
    expect(result.outcome).toBe("applied");
    const childWrites = (second.github.updateTitleAndBody as ReturnType<typeof vi.fn>).mock.calls.filter((call: any[]) => call[1] === 43);
    expect(childWrites).toHaveLength(0);
    expect(result.steps.children?.detail).toContain("1 child body refresh refused");
    const claimAfter = [...store.children.values()].find((row) => row.childNumber === 43);
    expect(claimAfter?.bodyHash).toBe(claimBefore?.bodyHash);
  });

  it("does not record a new hash when another write lands on top of the applier's refresh write", async () => {
    const store = memoryStore();
    const first = distinctChildGitHub();
    await applyGroomingMutations(applyInput(diffFor(decomposeDraft())), first.github, store);
    const claimBefore = [...store.children.values()].find((row) => row.childNumber === 43);

    const base = decomposeDraft();
    const replan: GroomingPlanDraft = {
      ...base,
      decomposition: {
        ...base.decomposition,
        childBriefs: base.decomposition.childBriefs.map((b, i) =>
          i === 0
            ? {
                ...b,
                steps: [{ kind: "verify" as const, text: "Run child A tests", manual: true, proves: "Child A works", evidence: ["repo:src/auth/login.ts"] }],
              }
            : b,
        ),
      },
    };
    const second = distinctChildGitHub();
    for (const [number, body] of first.bodiesByNumber) second.bodiesByNumber.set(number, body);
    // The applier's PATCH lands, then a concurrent human edit lands on top:
    // the post-write verification sees a body that is not the applier's, so
    // the refresh is refused and the new hash is not recorded (fail closed).
    const defaultUpdate = second.github.updateTitleAndBody;
    second.github.updateTitleAndBody = vi.fn(async (r, n, fields) => {
      await defaultUpdate(r, n, fields);
      if (n === 43 && typeof fields.body === "string") second.bodiesByNumber.set(43, "human edit after our write");
    });
    const result = await applyGroomingMutations(
      applyInput(diffFor(replan), { applicationKey: "b".repeat(64), groomingRunId: "run-2" }),
      second.github,
      store,
    );
    expect(result.outcome).toBe("applied");
    const childWrites = (second.github.updateTitleAndBody as ReturnType<typeof vi.fn>).mock.calls.filter((call: any[]) => call[1] === 43);
    expect(childWrites).toHaveLength(1);
    expect(result.steps.children?.detail).toContain("1 child body refresh refused");
    expect(result.steps.children?.detail).not.toContain("child body refreshed");
    const claimAfter = [...store.children.values()].find((row) => row.childNumber === 43);
    expect(claimAfter?.bodyHash).toBe(claimBefore?.bodyHash);
  });

  it("fails the children step, before decomposition state or umbrella, when the live body read throws", async () => {
    const store = memoryStore();
    const first = distinctChildGitHub();
    await applyGroomingMutations(applyInput(diffFor(decomposeDraft())), first.github, store);
    const statesBefore = [...store.decompositionStates];

    const base = decomposeDraft();
    const replan: GroomingPlanDraft = {
      ...base,
      decomposition: {
        ...base.decomposition,
        childBriefs: base.decomposition.childBriefs.map((b, i) =>
          i === 0
            ? {
                ...b,
                steps: [{ kind: "verify" as const, text: "Run child A tests", manual: true, proves: "Child A works", evidence: ["repo:src/auth/login.ts"] }],
              }
            : b,
        ),
      },
    };
    const second = distinctChildGitHub({
      fetchIssueBody: vi.fn(async () => {
        throw new Error("GitHub read failed");
      }),
    });
    const result = await applyGroomingMutations(
      applyInput(diffFor(replan), { applicationKey: "b".repeat(64), groomingRunId: "run-2" }),
      second.github,
      store,
    );
    expect(result.outcome).not.toBe("applied");
    expect(result.steps.children?.status).toBe("failed");
    expect(result.steps.children?.error).toContain("GitHub read failed");
    // A transient read failure is retryable: no refresh write, no new
    // decomposition state, and no umbrella on a stale child.
    const childWrites = (second.github.updateTitleAndBody as ReturnType<typeof vi.fn>).mock.calls.filter((call: any[]) => call[1] === 43);
    expect(childWrites).toHaveLength(0);
    expect(second.github.addLabel).not.toHaveBeenCalled();
    expect(store.decompositionStates).toEqual(statesBefore);
  });

  it("refuses to refresh a reused child when the live body read returns nothing", async () => {
    const store = memoryStore();
    const first = distinctChildGitHub();
    await applyGroomingMutations(applyInput(diffFor(decomposeDraft())), first.github, store);

    const base = decomposeDraft();
    const replan: GroomingPlanDraft = {
      ...base,
      decomposition: {
        ...base.decomposition,
        childBriefs: base.decomposition.childBriefs.map((b, i) =>
          i === 0
            ? {
                ...b,
                steps: [{ kind: "verify" as const, text: "Run child A tests", manual: true, proves: "Child A works", evidence: ["repo:src/auth/login.ts"] }],
              }
            : b,
        ),
      },
    };
    const second = distinctChildGitHub({ fetchIssueBody: vi.fn(async () => null) });
    const result = await applyGroomingMutations(
      applyInput(diffFor(replan), { applicationKey: "b".repeat(64), groomingRunId: "run-2" }),
      second.github,
      store,
    );
    expect(result.outcome).toBe("applied");
    const childWrites = (second.github.updateTitleAndBody as ReturnType<typeof vi.fn>).mock.calls.filter((call: any[]) => call[1] === 43);
    expect(childWrites).toHaveLength(0);
    expect(result.steps.children?.detail).toContain("1 child body refresh refused");
  });

  it("computes an identical application key for the same children in a different brief order", () => {
    const base = decomposeDraft();
    const keyA = computeApplicationKey({
      repoFullName: "org/repo",
      issueNumber: 42,
      plan: planFor(base),
      diff: diffFor(base),
    });
    // The same set of children, reordered: the application key is stable.
    const reordered: GroomingPlanDraft = { ...base, decomposition: { ...base.decomposition, childBriefs: [...base.decomposition.childBriefs].reverse() } };
    const keyB = computeApplicationKey({
      repoFullName: "org/repo",
      issueNumber: 42,
      plan: planFor(reordered),
      diff: diffFor(reordered),
    });
    expect(keyB).toBe(keyA);
    // A changed brief (a new title) is a different application.
    const changed: GroomingPlanDraft = {
      ...base,
      decomposition: { ...base.decomposition, childBriefs: base.decomposition.childBriefs.map((b, i) => (i === 0 ? { ...b, title: "A renamed child" } : b)) },
    };
    const keyC = computeApplicationKey({
      repoFullName: "org/repo",
      issueNumber: 42,
      plan: planFor(changed),
      diff: diffFor(changed),
    });
    expect(keyC).not.toBe(keyA);
  });
});

describe("applyGroomingMutations → decomposition body section", () => {
  it("writes one parent body whose section lists every child, keeping the human text byte for byte", async () => {
    const { github, bodies } = distinctChildGitHub();
    const store = memoryStore();
    const diff = diffFor(decomposeDraft());
    const result = await applyGroomingMutations(applyInput(diff), github, store);
    expect(result.outcome).toBe("applied");
    // One parent body write for the whole application: the children step's section.
    expect(bodies).toHaveLength(1);
    expect(github.updateTitleAndBody).toHaveBeenCalledTimes(1);
    const body = bodies[0];
    // One managed section: the parse succeeding means exactly one of each marker.
    const parsed = parseDecompositionBody(body);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) throw new Error("unreachable");
    expect(parsed.decomposition).toContain("## Decomposition");
    // One "- #<n>: <url>" line per child, in brief order.
    expect(body).toContain("- #43: https://github.com/org/repo/issues/43");
    expect(body).toContain("- #44: https://github.com/org/repo/issues/44");
    for (const child of result.children) expect(body).toContain(`- #${child.number}: ${child.url}`);
    // The original human text is preserved byte for byte before the appended section.
    expect(body.startsWith("Broken.\n\n")).toBe(true);
    expect(parsed.human).toBe("Broken.");
    // Re-rendering the same children is a fixed point.
    expect(renderDecompositionBody(parsed, renderDecompositionSection(result.children))).toBe(body);
    // The step's detail records the counts and the section outcome; the result
    // reports the real post-apply body.
    expect(result.steps.children?.detail).toBe("2 created, 0 reused; decomposition section written");
    expect(result.body).toBe(body);
  });

  it("coexists with the managed enrichment section: the children step renders into the post-content body", async () => {
    const base = decomposeDraft();
    const diff = diffFor({ ...base, mutations: { ...base.mutations, proposedBody: "Notes." } });
    expect(diff.body).not.toBeNull();
    const { github, calls, bodies } = distinctChildGitHub();
    const result = await applyGroomingMutations(applyInput(diff), github, memoryStore());
    expect(result.outcome).toBe("applied");
    // Two parent body writes: the content step's enrichment, then the children
    // step's section rendered into the body as it stands after that write.
    expect(bodies).toHaveLength(2);
    const firstBodyIdx = calls.indexOf("content:body");
    const lastBodyIdx = calls.lastIndexOf("content:body");
    expect(lastBodyIdx).toBeGreaterThan(firstBodyIdx);
    expect(calls.indexOf("addLabel:umbrella")).toBeGreaterThan(lastBodyIdx);
    // The first is the managed enrichment section alone.
    expect(bodies[0]).toBe(`Broken.\n\n${MANAGED_BODY_START}\nNotes.\n${MANAGED_BODY_END}`);
    expect(bodies[0]).not.toContain(DECOMPOSITION_BODY_START);
    // The last is both sections: the enrichment section kept, the decomposition
    // section appended after it.
    const section =
      "## Decomposition\n\n" +
      "Created from this parent's grooming decomposition plan. Each child starts `status/backlog` and needs its own grooming pass before pickup.\n\n" +
      "- #43: https://github.com/org/repo/issues/43\n" +
      "- #44: https://github.com/org/repo/issues/44";
    const expected = `${bodies[0]}\n\n${DECOMPOSITION_BODY_START}\n${section}\n${DECOMPOSITION_BODY_END}`;
    expect(bodies[bodies.length - 1]).toBe(expected);
    // The human text survives both managed sections.
    const managed = parseManagedBody(bodies[bodies.length - 1]);
    expect(managed.ok).toBe(true);
    if (!managed.ok) throw new Error("unreachable");
    expect(managed.managed).toBe("Notes.");
    const decomp = parseDecompositionBody(managed.human);
    expect(decomp.ok).toBe(true);
    if (!decomp.ok) throw new Error("unreachable");
    expect(decomp.human).toBe("Broken.");
    expect(result.body).toBe(bodies[bodies.length - 1]);
    expect(result.steps.children?.detail).toBe("2 created, 0 reused; decomposition section written");
  });

  it("writes no body when the section already lists the same children (a fixed point), and still lands the umbrella", async () => {
    const { github, bodies } = distinctChildGitHub();
    const store = memoryStore();
    const briefs = decomposeDraft().decomposition.childBriefs;
    // Every child was already created by an earlier application.
    const links = [
      { key: childBriefKey("org/repo", 42, briefs[0]), number: 99, url: "https://github.com/org/repo/issues/99" },
      { key: childBriefKey("org/repo", 42, briefs[1]), number: 100, url: "https://github.com/org/repo/issues/100" },
    ];
    // The live body already carries the section rendered from those same links.
    const parsed = parseDecompositionBody("Broken.");
    if (!parsed.ok) throw new Error("unreachable");
    const liveBody = renderDecompositionBody(parsed, renderDecompositionSection(links));
    const diff = diffFor(decomposeDraft(), snapshot({ issue: { ...snapshot().issue, body: liveBody } }));
    for (const [index, link] of links.entries()) {
      store.children.set(link.key, {
        childKey: link.key,
        childNumber: link.number,
        childUrl: link.url,
        applicationKey: KEY,
        bodyHash: seededBodyHash(diff, briefs[index]),
      });
    }
    const result = await applyGroomingMutations(applyInput(diff), github, store);
    expect(result.outcome).toBe("applied");
    // Re-rendering the same section is a fixed point: no body write at all.
    expect(bodies).toHaveLength(0);
    expect(github.updateTitleAndBody).not.toHaveBeenCalled();
    // The post-apply body is the (unchanged) live body.
    expect(result.body).toBe(liveBody);
    // The children are reused, the state is recorded, and the umbrella still lands.
    expect(result.steps.children?.detail).toBe("0 created, 2 reused; decomposition section unchanged");
    expect(result.children.map((l) => l.number)).toEqual([99, 100]);
    expect(store.decompositionStates).toHaveLength(1);
    expect(store.decompositionStates[0].followUpUrls).toEqual(["https://github.com/org/repo/issues/99", "https://github.com/org/repo/issues/100"]);
    expect(github.addLabel).toHaveBeenCalledWith("org/repo", 42, "umbrella");
  });

  it("refuses to refresh reused children whose claim predates bodyHash (null hash, live body unproven)", async () => {
    const store = memoryStore();
    const briefs = decomposeDraft().decomposition.childBriefs;
    const links = [
      { key: childBriefKey("org/repo", 42, briefs[0]), number: 99, url: "https://github.com/org/repo/issues/99" },
      { key: childBriefKey("org/repo", 42, briefs[1]), number: 100, url: "https://github.com/org/repo/issues/100" },
    ];
    const parsed = parseDecompositionBody("Broken.");
    if (!parsed.ok) throw new Error("unreachable");
    const liveBody = renderDecompositionBody(parsed, renderDecompositionSection(links));
    const diff = diffFor(decomposeDraft(), snapshot({ issue: { ...snapshot().issue, body: liveBody } }));
    for (const link of links) {
      store.children.set(link.key, {
        childKey: link.key,
        childNumber: link.number,
        childUrl: link.url,
        applicationKey: KEY,
        bodyHash: null,
      });
    }
    const first = distinctChildGitHub();
    const result = await applyGroomingMutations(applyInput(diff), first.github, store);
    expect(result.outcome).toBe("applied");
    expect(first.github.createIssue).not.toHaveBeenCalled();
    // A legacy claim records no hash, so the applier cannot prove the live
    // body is its own: the refresh is refused rather than guessed at.
    expect(result.steps.children?.detail).toContain("2 child body refresh refused");
    const childWrites = (first.github.updateTitleAndBody as ReturnType<typeof vi.fn>).mock.calls.filter(
      (call: unknown[]) => call[1] === 99 || call[1] === 100,
    );
    expect(childWrites).toHaveLength(0);
  });

  it("heals a legacy null bodyHash without a write when the live body already matches the rendered body", async () => {
    const store = memoryStore();
    const first = distinctChildGitHub();
    await applyGroomingMutations(applyInput(diffFor(decomposeDraft())), first.github, store);
    // Simulate a legacy claim row: the child exists with the applier's body,
    // but the row predates the bodyHash column.
    for (const row of store.children.values()) row.bodyHash = null;

    const second = distinctChildGitHub();
    for (const [number, body] of first.bodiesByNumber) second.bodiesByNumber.set(number, body);
    const result = await applyGroomingMutations(
      applyInput(diffFor(decomposeDraft()), { applicationKey: "b".repeat(64), groomingRunId: "run-2" }),
      second.github,
      store,
    );
    expect(result.outcome).toBe("applied");
    // No child write: the live body already is the rendered body; the hash is
    // recorded so later comparisons can prove it.
    const childWrites = (second.github.updateTitleAndBody as ReturnType<typeof vi.fn>).mock.calls.filter(
      (call: unknown[]) => call[1] === 43 || call[1] === 44,
    );
    expect(childWrites).toHaveLength(0);
    expect(result.steps.children?.detail).not.toContain("refused");
    for (const row of store.children.values()) expect(row.bodyHash).toBeTruthy();
  });

  it("refuses a malformed section (two start markers): no body write, the umbrella still lands, and the detail says so", async () => {
    const { github, bodies } = distinctChildGitHub();
    const store = memoryStore();
    // A human edit broke the section markers: two starts, one end.
    const liveBody =
      `Broken.\n\n` +
      `${DECOMPOSITION_BODY_START}\n- #99: https://github.com/org/repo/issues/99\n${DECOMPOSITION_BODY_END}\n\n` +
      `${DECOMPOSITION_BODY_START}\n- #100: https://github.com/org/repo/issues/100`;
    const snap = snapshot({ issue: { ...snapshot().issue, body: liveBody } });
    const diff = diffFor(decomposeDraft(), snap);
    const result = await applyGroomingMutations(applyInput(diff), github, store);
    expect(result.outcome).toBe("applied");
    // The section write is refused, not guessed at: the body is untouched.
    expect(bodies).toHaveLength(0);
    expect(github.updateTitleAndBody).not.toHaveBeenCalled();
    expect(result.body).toBe(liveBody);
    // The children, the state and the umbrella still land.
    expect(github.createIssue).toHaveBeenCalledTimes(2);
    expect(store.decompositionStates).toHaveLength(1);
    expect(github.addLabel).toHaveBeenCalledWith("org/repo", 42, "umbrella");
    expect(result.steps.children).toMatchObject({ status: "applied" });
    expect(result.steps.children?.detail).toBe(
      "2 created, 0 reused; decomposition section write refused: the decomposition section markers are unpaired or repeated",
    );
  });

  it("records the created/reused counts and the section outcome on the step detail in all three outcomes", async () => {
    // Written.
    const written = await applyGroomingMutations(
      applyInput(diffFor(decomposeDraft())),
      distinctChildGitHub().github,
      memoryStore(),
    );
    expect(written.steps.children?.detail).toBe("2 created, 0 reused; decomposition section written");
    // Unchanged: every child reused, section already current.
    const briefs = decomposeDraft().decomposition.childBriefs;
    const store = memoryStore();
    const links = [
      { key: childBriefKey("org/repo", 42, briefs[0]), number: 99, url: "https://github.com/org/repo/issues/99" },
      { key: childBriefKey("org/repo", 42, briefs[1]), number: 100, url: "https://github.com/org/repo/issues/100" },
    ];
    const parsed = parseDecompositionBody("Broken.");
    if (!parsed.ok) throw new Error("unreachable");
    const liveBody = renderDecompositionBody(parsed, renderDecompositionSection(links));
    const snap = snapshot({ issue: { ...snapshot().issue, body: liveBody } });
    const diff = diffFor(decomposeDraft(), snap);
    for (const [index, link] of links.entries()) {
      store.children.set(link.key, {
        childKey: link.key,
        childNumber: link.number,
        childUrl: link.url,
        applicationKey: KEY,
        bodyHash: seededBodyHash(diff, briefs[index]),
      });
    }
    const unchanged = await applyGroomingMutations(applyInput(diff), distinctChildGitHub().github, store);
    expect(unchanged.steps.children?.detail).toBe("0 created, 2 reused; decomposition section unchanged");
    // Refused: malformed markers in the live body.
    const broken = `${DECOMPOSITION_BODY_START}\nx\n${DECOMPOSITION_BODY_START}\ny`;
    const refused = await applyGroomingMutations(
      applyInput(diffFor(decomposeDraft(), snapshot({ issue: { ...snapshot().issue, body: broken } }))),
      distinctChildGitHub().github,
      memoryStore(),
    );
    expect(refused.steps.children?.detail).toBe(
      "2 created, 0 reused; decomposition section write refused: the decomposition section markers are unpaired or repeated",
    );
  });

  it("strips decomposition markers the model embedded in its enrichment, so the children section lands exactly once", async () => {
    // A full marker pair the model embedded in its enrichment, and an
    // unpaired start marker: without stripping, the pair would be parsed as
    // the children step's own section (its model text between the markers
    // replaced) and the unpaired one would poison the body into a refusal.
    const variants: Array<[proposedBody: string, modelText: string]> = [
      [`Before ${DECOMPOSITION_BODY_START}\nnested model text\n${DECOMPOSITION_BODY_END} After`, "nested model text"],
      [`Before ${DECOMPOSITION_BODY_START} orphan marker text After`, "orphan marker text"],
    ];
    for (const [proposedBody, modelText] of variants) {
      const base = decomposeDraft();
      const diff = diffFor({ ...base, mutations: { ...base.mutations, proposedBody } });
      const { github, bodies } = distinctChildGitHub();
      const result = await applyGroomingMutations(applyInput(diff), github, memoryStore());
      expect(result.outcome).toBe("applied");
      // The content step's enrichment write carries no decomposition marker:
      // the model's text survives, the markers do not.
      expect(bodies).toHaveLength(2);
      expect(bodies[0]).not.toContain(DECOMPOSITION_BODY_START);
      expect(bodies[0]).not.toContain(DECOMPOSITION_BODY_END);
      expect(bodies[0]).toContain(modelText);
      // The children step's section lands exactly once, at the top level.
      const finalBody = bodies[bodies.length - 1];
      expect(finalBody.split(DECOMPOSITION_BODY_START).length - 1).toBe(1);
      expect(finalBody.split(DECOMPOSITION_BODY_END).length - 1).toBe(1);
      const managed = parseManagedBody(finalBody);
      expect(managed.ok).toBe(true);
      if (!managed.ok) throw new Error("unreachable");
      expect(managed.managed).toContain(modelText);
      expect(managed.managed).not.toContain(DECOMPOSITION_BODY_START);
      expect(managed.managed).not.toContain(DECOMPOSITION_BODY_END);
      const decomp = parseDecompositionBody(finalBody);
      expect(decomp.ok).toBe(true);
      if (!decomp.ok) throw new Error("unreachable");
      expect(decomp.decomposition).toContain("## Decomposition");
      // The section is not nested inside the managed one.
      expect(decomp.decomposition).not.toContain(MANAGED_BODY_START);
      // The human text is intact.
      expect(decomp.human).toContain("Broken.");
      expect(result.steps.children?.detail).toBe("2 created, 0 reused; decomposition section written");
    }
  });

  it("refuses a section write that would exceed GitHub's body cap, and still lands the umbrella", async () => {
    const { github, bodies } = distinctChildGitHub();
    const store = memoryStore();
    // A body at the cap: appending the section would exceed it, so the write
    // is refused rather than failing on every retry.
    const huge = "A".repeat(MAX_GITHUB_BODY_CHARS);
    const snap = snapshot({ issue: { ...snapshot().issue, body: huge } });
    const diff = diffFor(decomposeDraft(), snap);
    const result = await applyGroomingMutations(applyInput(diff), github, store);
    expect(result.outcome).toBe("applied");
    // No body write at all: the body is left exactly as it was.
    expect(bodies).toHaveLength(0);
    expect(github.updateTitleAndBody).not.toHaveBeenCalled();
    expect(result.body).toBe(huge);
    // The children, the state and the umbrella still land.
    expect(github.createIssue).toHaveBeenCalledTimes(2);
    expect(store.decompositionStates).toHaveLength(1);
    expect(github.addLabel).toHaveBeenCalledWith("org/repo", 42, "umbrella");
    expect(result.steps.children).toMatchObject({ status: "applied" });
    expect(result.steps.children?.detail).toBe(
      `2 created, 0 reused; decomposition section write refused: body would exceed ${MAX_GITHUB_BODY_CHARS} characters`,
    );
  });

  it("keeps an existing decomposition section byte for byte when the content step replaces the managed section", async () => {
    // Cross-application: the parent was enriched by one application and
    // decomposed by another; the body carries both managed sections. A fresh
    // plan that enriches again must replace only the managed section.
    const origDecomp = `${DECOMPOSITION_BODY_START}\n- #99: https://github.com/org/repo/issues/99\n${DECOMPOSITION_BODY_END}`;
    const baseBody = `Broken.\n\n${MANAGED_BODY_START}\nold enrichment\n${MANAGED_BODY_END}\n\n${origDecomp}`;
    const snap = snapshot({ issue: { ...snapshot().issue, body: baseBody } });
    const base = decomposeDraft();
    const diff = diffFor({ ...base, mutations: { ...base.mutations, proposedBody: "Notes." } }, snap);
    const { github, bodies } = distinctChildGitHub();
    const result = await applyGroomingMutations(applyInput(diff), github, memoryStore());
    expect(result.outcome).toBe("applied");
    expect(bodies).toHaveLength(2);
    // The content step replaces only the managed section: the pre-existing
    // decomposition section survives the enrichment write byte for byte.
    expect(bodies[0]).toBe(`Broken.\n\n${MANAGED_BODY_START}\nNotes.\n${MANAGED_BODY_END}\n\n${origDecomp}`);
    // The children step then re-renders the decomposition section in place:
    // the old child lines are replaced, and both managed sections coexist in
    // the final body, each holding its own.
    const section =
      "## Decomposition\n\n" +
      "Created from this parent's grooming decomposition plan. Each child starts `status/backlog` and needs its own grooming pass before pickup.\n\n" +
      "- #43: https://github.com/org/repo/issues/43\n" +
      "- #44: https://github.com/org/repo/issues/44";
    const finalBody = `Broken.\n\n${MANAGED_BODY_START}\nNotes.\n${MANAGED_BODY_END}\n\n${DECOMPOSITION_BODY_START}\n${section}\n${DECOMPOSITION_BODY_END}`;
    expect(bodies[bodies.length - 1]).toBe(finalBody);
    const managed = parseManagedBody(bodies[bodies.length - 1]);
    expect(managed.ok).toBe(true);
    if (!managed.ok) throw new Error("unreachable");
    expect(managed.managed).toBe("Notes.");
    const decomp = parseDecompositionBody(bodies[bodies.length - 1]);
    expect(decomp.ok).toBe(true);
    if (!decomp.ok) throw new Error("unreachable");
    expect(decomp.decomposition).toBe(section);
    expect(decomp.human).toContain("Broken.");
    expect(result.body).toBe(bodies[bodies.length - 1]);
  });
});

describe("applyGroomingMutations → ApplyResult.body", () => {
  it("is the newly written section body when the children step wrote the section", async () => {
    const { github, bodies } = distinctChildGitHub();
    const result = await applyGroomingMutations(applyInput(diffFor(decomposeDraft())), github, memoryStore());
    expect(result.outcome).toBe("applied");
    expect(result.body).not.toBeNull();
    expect(result.body).toBe(bodies[bodies.length - 1]);
    expect(result.body).toContain(DECOMPOSITION_BODY_START);
    expect(result.body).toContain(DECOMPOSITION_BODY_END);
  });

  it("is the content step's body when the content step wrote and the plan does not decompose", async () => {
    const { github, bodies } = fakeGitHub();
    const diff = diffFor(draft({}, { proposedBody: "Notes." }));
    const result = await applyGroomingMutations(applyInput(diff), github, memoryStore());
    expect(result.outcome).toBe("applied");
    expect(result.steps.content).toMatchObject({ status: "applied" });
    expect(result.steps.children).toMatchObject({ status: "noop" });
    expect(bodies).toHaveLength(1);
    expect(result.body).toBe(diff.body);
    expect(result.body).toContain(MANAGED_BODY_START);
    expect(result.body).not.toContain(DECOMPOSITION_BODY_START);
  });

  it("is null when neither the content nor the children step wrote a body", async () => {
    // The live body already carries the same Dispatch-rendered steps section.
    const baseline = diffFor(draft());
    const snap = snapshot({
      issue: { ...snapshot().issue, body: baseline.body ?? snapshot().issue.body, labels: ["priority/p1", "status/ready", "type/bug"] },
    });
    const { github, bodies } = fakeGitHub();
    const result = await applyGroomingMutations(applyInput(diffFor(draft(), snap)), github, memoryStore());
    expect(result.outcome).toBe("noop");
    expect(bodies).toHaveLength(0);
    expect(result.body).toBeNull();
  });
});

function addCommentBody(github: ApplierGitHub): string {
  return (github.addComment as ReturnType<typeof vi.fn>).mock.calls[0][2] as string;
}

describe("undo snapshots (dispatch#1736)", () => {
  // A diff with nothing to write: live labels already match, and there is no
  // comment, title/body, close, or decomposition. Every step is a noop.
  function noopDiff(): GroomingMutationDiff {
    const base = fullDiff();
    return {
      ...base,
      labelsStep: base.labelsBefore,
      labelsAfter: base.labelsBefore,
      comment: null,
      title: null,
      body: null,
      close: false,
      children: null,
    };
  }

  it("records a typed label snapshot for a landed application", async () => {
    const { github } = fakeGitHub();
    const store = memoryStore();
    const result = await applyGroomingMutations(applyInput(fullDiff()), github, store);
    expect(result.outcome).toBe("applied");
    const labels = store.snapshots.find((s) => s.stepName === "labels");
    expect(labels).toBeDefined();
    expect(labels?.outcome).toBe("applied");
    expect(labels?.labelsBefore).toEqual(expect.arrayContaining(["status/backlog"]));
    expect(labels?.labelsAfter).toEqual(expect.arrayContaining(["status/done", "type/bug"]));
    // The applier records only its own label write; lane and reason rows are
    // run.ts's, recorded atomically with the local Issue update.
    expect(store.snapshots.map((s) => s.stepName)).toEqual(["labels"]);
  });

  it("records nothing on a noop", async () => {
    const { github } = fakeGitHub();
    const store = memoryStore();
    const result = await applyGroomingMutations(applyInput(noopDiff()), github, store);
    expect(result.outcome).toBe("noop");
    expect(store.snapshots).toEqual([]);
  });

  it("records nothing when the first needed write fails", async () => {
    const { github } = fakeGitHub({
      updateLabels: vi.fn(async () => {
        throw new Error("422");
      }),
    });
    const store = memoryStore();
    const result = await applyGroomingMutations(applyInput(fullDiff()), github, store);
    expect(result.outcome).toBe("failed");
    expect(store.snapshots).toEqual([]);
  });

  it("records only the label snapshot on a partial application", async () => {
    const { github } = fakeGitHub({
      addComment: vi.fn(async () => {
        throw new Error("504");
      }),
    });
    const store = memoryStore();
    const result = await applyGroomingMutations(applyInput(fullDiff()), github, store);
    expect(result.outcome).toBe("partial");
    expect(store.snapshots.map((s) => s.stepName)).toEqual(["labels"]);
    // The persisted outcome is the application outcome, not a hardcoded
    // "applied": a partial application never overstates its landing.
    expect(store.snapshots.find((s) => s.stepName === "labels")?.outcome).toBe("partial");
    expect(store.snapshots.find((s) => s.stepName === "labels")?.labelsAfter).toEqual(expect.arrayContaining(["type/bug"]));
  });

  it("records nothing on a replay of an already-applied application", async () => {
    const { github } = fakeGitHub();
    const store = memoryStore();
    await applyGroomingMutations(applyInput(fullDiff()), github, store);
    expect(store.snapshots.length).toBeGreaterThan(0);
    // Instrument the store so a replayed application proves it never re-records,
    // independent of the fake's own de-duplication.
    let recordCalls = 0;
    const inner = store.recordUndoSnapshots.bind(store);
    store.recordUndoSnapshots = async (input) => {
      recordCalls += 1;
      await inner(input);
    };
    const replay = await applyGroomingMutations(applyInput(fullDiff(), { groomingRunId: "run-2" }), github, store);
    expect(replay.outcome).toBe("replayed");
    expect(recordCalls).toBe(0);
  });

  it("buildUndoSnapshots emits a labels row only when the landed set differs from the read set", () => {
    const base = fullDiff();
    expect(buildUndoSnapshots(base, base.labelsBefore, "applied")).toEqual([]);
    const landed = [...base.labelsBefore, "type/bug"];
    expect(buildUndoSnapshots(base, landed, "applied")).toEqual([
      { stepName: "labels", outcome: "applied", labelsBefore: base.labelsBefore, labelsAfter: landed },
    ]);
    // The row carries the application outcome, so a partial application never
    // persists an "applied" claim it did not earn.
    expect(buildUndoSnapshots(base, landed, "partial")).toEqual([
      { stepName: "labels", outcome: "partial", labelsBefore: base.labelsBefore, labelsAfter: landed },
    ]);
  });

  it("a retry of a partial refreshes only the after side of the recorded label snapshot", async () => {
    // A close-branch diff with nothing else to write, so the only landings are
    // the labels step (attempt 1) and the close + done_label (attempt 2).
    const diff: GroomingMutationDiff = { ...fullDiff(), comment: null, title: null, body: null };
    const store = memoryStore();
    const first = fakeGitHub({
      closeIssue: vi.fn(async () => {
        throw new Error("502");
      }),
    });
    const partial = await applyGroomingMutations(applyInput(diff), first.github, store);
    expect(partial.outcome).toBe("partial");
    const labelsRow = () => store.snapshots.find((s) => s.stepName === "labels");
    expect(labelsRow()?.labelsBefore).toEqual(diff.labelsBefore);
    expect(labelsRow()?.labelsAfter).toEqual(diff.labelsStep);

    const retry = fakeGitHub();
    const resumed = await applyGroomingMutations(applyInput(diff, { groomingRunId: "run-2" }), retry.github, store);
    expect(resumed.outcome).toBe("applied");
    expect(retry.calls).toEqual(["close", "labels:status/done"]);
    // The undo target stays the original pre-state; the after side follows the
    // close step's final label set, and the outcome follows the landing that
    // completed the application instead of freezing at `partial` (#1770).
    expect(labelsRow()?.labelsBefore).toEqual(diff.labelsBefore);
    expect(labelsRow()?.labelsAfter).toEqual(diff.labelsAfter);
    expect(labelsRow()?.outcome).toBe("applied");
  });
});

describe("makePrismaApplicationStore", () => {
  function client() {
    const rows = new Map<string, ApplicationRecord>();
    return {
      rows,
      groomingApplication: {
        findUnique: vi.fn(async ({ where }: { where: { applicationKey: string } }): Promise<ApplicationRecord | null> =>
          rows.get(where.applicationKey) ?? null,
        ),
        create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
          rows.set(String(data.applicationKey), {
            applicationKey: String(data.applicationKey),
            groomingRunId: (data.groomingRunId as string) ?? null,
            status: String(data.status),
            steps: data.steps,
            attempts: 1,
          });
          return data;
        }),
        update: vi.fn(async () => ({})),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
      groomingRun: { findFirst: vi.fn(async () => null) },
      groomingChildClaim: {
        findUnique: vi.fn(async (): Promise<ChildClaimRecord | null> => null),
        create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => data),
        update: vi.fn(async () => ({})),
      },
      groomingUndoSnapshot: {
        upsert: vi.fn(
          async (args: {
            where: { applicationKey_stepName: { applicationKey: string; stepName: string } };
            create: Record<string, unknown>;
            update: Record<string, unknown>;
          }) => args.create,
        ),
      },
      issue: { update: vi.fn(async () => ({})) },
      auditLog: { create: vi.fn(async () => ({})) },
    };
  }

  it("claims a new key, and returns the existing record on a repeat claim", async () => {
    const c = client();
    const store = makePrismaApplicationStore(c);
    const input = { applicationKey: KEY, issueId: "i", groomingRunId: "r1", repoFullName: "org/repo", issueNumber: 42 };
    expect(await store.claim(input)).toEqual({ existing: null });
    expect(c.groomingApplication.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ applicationKey: KEY, status: "in_progress", steps: {} }),
    });
    const second = await store.claim({ ...input, groomingRunId: "r2" });
    expect(second.existing).toMatchObject({ applicationKey: KEY, groomingRunId: "r1" });
    // A repeat claim only reads; resuming it is what counts an attempt.
    expect(c.groomingApplication.update).not.toHaveBeenCalled();
    const seen = second.existing!;
    expect(await store.resume(KEY, seen)).toBe(true);
    expect(c.groomingApplication.updateMany).toHaveBeenCalledWith({
      where: { applicationKey: KEY, status: seen.status, attempts: 1 },
      data: { attempts: { increment: 1 } },
    });
  });

  it("lets only one of two resumers take over an abandoned claim", async () => {
    const c = client();
    c.groomingApplication.updateMany.mockResolvedValueOnce({ count: 0 });
    const store = makePrismaApplicationStore(c);
    const seen = { applicationKey: KEY, groomingRunId: "r0", status: "in_progress", steps: {}, attempts: 1, updatedAt: new Date(0) };
    expect(await store.resume(KEY, seen)).toBe(false);
  });

  it("fences the undo release to the attempt version the undo's claim took (#1738 review)", async () => {
    const c = client();
    const store = makePrismaApplicationStore(c);
    await store.releaseUndo(KEY, { status: "applied" }, 3);
    // The release is a CAS on the held attempt version: a successor that
    // claimed the key in the meantime matches no row, so its state survives.
    expect(c.groomingApplication.updateMany).toHaveBeenCalledWith({
      where: { applicationKey: KEY, status: "in_progress", attempts: 3 },
      data: { status: "applied" },
    });
    // Never the unconditional `update` that would overwrite a successor.
    expect(c.groomingApplication.update).not.toHaveBeenCalled();
  });

  it("records the reversed steps when the undo releases the key as undone (#1738 review)", async () => {
    const c = client();
    const store = makePrismaApplicationStore(c);
    await store.releaseUndo(KEY, { status: "undone", steps: { labels: { status: "undone" } } }, 3);
    // The row must stop claiming the mutation is in effect: the status says so
    // and the recorded label write is no longer landed.
    expect(c.groomingApplication.updateMany).toHaveBeenCalledWith({
      where: { applicationKey: KEY, status: "in_progress", attempts: 3 },
      data: { status: "undone", steps: { labels: { status: "undone" } } },
    });
  });

  it("looks for a recorded hosted-groomer comment on this issue inside the window", async () => {
    const c = client();
    const since = new Date("2026-09-25T00:00:00Z");
    const store = makePrismaApplicationStore(c);
    expect(await store.hasRecentComment("issue-42", since)).toBe(false);
    expect(c.groomingRun.findFirst).toHaveBeenCalledWith({
      where: { issueId: "issue-42", commentUrl: { not: null }, updatedAt: { gte: since } },
    });
    c.groomingRun.findFirst.mockResolvedValueOnce({ id: "gr-0" } as never);
    expect(await store.hasRecentComment("issue-42", since)).toBe(true);
  });

  it("reads the winner when it loses a concurrent claim (P2002)", async () => {
    const c = client();
    const winner = { applicationKey: KEY, groomingRunId: "r0", status: "applied", steps: {} as ApplySteps, attempts: 1 };
    c.groomingApplication.findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce(winner);
    c.groomingApplication.create.mockRejectedValueOnce(Object.assign(new Error("Unique constraint failed"), { code: "P2002" }));
    const store = makePrismaApplicationStore(c);
    const claimed = await store.claim({ applicationKey: KEY, issueId: "i", groomingRunId: "r1", repoFullName: "org/repo", issueNumber: 42 });
    expect(claimed.existing).toEqual(winner);
  });

  it("reads the winner when it loses a concurrent child claim (P2002)", async () => {
    const c = client();
    const winner: ChildClaimRecord = {
      childKey: "child-key",
      childNumber: 43,
      childUrl: "https://github.com/org/repo/issues/43",
      applicationKey: KEY,
    };
    c.groomingChildClaim.findUnique.mockResolvedValueOnce(null).mockResolvedValueOnce(winner);
    c.groomingChildClaim.create.mockRejectedValueOnce(Object.assign(new Error("Unique constraint failed"), { code: "P2002" }));
    const store = makePrismaApplicationStore(c);
    const claimed = await store.claimChild({
      childKey: "child-key",
      parentIssueId: "issue-42",
      repoFullName: "org/repo",
      parentNumber: 42,
      title: "Child issue A",
      applicationKey: KEY,
    });
    expect(claimed.existing).toEqual(winner);
  });

  it("upserts each undo snapshot keyed by application and step, refreshing only the after side", async () => {
    const c = client();
    const store = makePrismaApplicationStore(c);
    await store.recordUndoSnapshots({
      applicationKey: KEY,
      groomingRunId: "run-1",
      repoFullName: "org/repo",
      issueNumber: 42,
      issueId: "issue-42",
      provenance: "hosted-groomer",
      snapshots: [
        { stepName: "labels", outcome: "applied", labelsBefore: ["status/backlog"], labelsAfter: ["status/done"] },
        { stepName: "lane", outcome: "applied", laneBefore: "backlog", laneAfter: "normal" },
      ],
    });
    expect(c.groomingUndoSnapshot.upsert).toHaveBeenCalledTimes(2);
    const upserts = c.groomingUndoSnapshot.upsert.mock.calls.map(([args]) => args);
    expect(upserts[0].where).toEqual({ applicationKey_stepName: { applicationKey: KEY, stepName: "labels" } });
    expect(upserts[0].create).toMatchObject({
      applicationKey: KEY,
      groomingRunId: "run-1",
      issueId: "issue-42",
      provenance: "hosted-groomer",
      stepName: "labels",
      outcome: "applied",
      labelsBefore: ["status/backlog"],
      labelsAfter: ["status/done"],
      laneBefore: null,
      laneAfter: null,
    });
    expect(upserts[1].where).toEqual({ applicationKey_stepName: { applicationKey: KEY, stepName: "lane" } });
    expect(upserts[1].create).toMatchObject({
      stepName: "lane",
      laneBefore: "backlog",
      laneAfter: "normal",
      labelsBefore: [],
    });
    // A re-record never rewrites `before`: the update carries the run, that
    // step's after column, and the current outcome — so a step recorded
    // `partial` by an earlier attempt is promoted once a later one of the same
    // key lands it fully (#1770 review).
    expect(upserts[0].update).toEqual({ groomingRunId: "run-1", outcome: "applied", labelsAfter: ["status/done"] });
    expect(upserts[1].update).toEqual({ groomingRunId: "run-1", outcome: "applied", laneAfter: "normal" });
  });

  it("promotes a step recorded `partial` to the outcome of the landing that completed it", async () => {
    const c = client();
    const store = makePrismaApplicationStore(c);
    const base = {
      applicationKey: KEY,
      groomingRunId: "run-1",
      repoFullName: "org/repo",
      issueNumber: 42,
      issueId: "issue-42",
      provenance: "hosted-groomer",
    };
    await store.recordUndoSnapshots({
      ...base,
      snapshots: [{ stepName: "labels", outcome: "partial", labelsBefore: ["status/backlog"], labelsAfter: ["status/ready"] }],
    });
    await store.recordUndoSnapshots({
      ...base,
      groomingRunId: "run-2",
      snapshots: [{ stepName: "labels", outcome: "applied", labelsBefore: ["status/backlog"], labelsAfter: ["status/done"] }],
    });
    const [first, second] = c.groomingUndoSnapshot.upsert.mock.calls.map(([args]) => args);
    expect(first.create).toMatchObject({ outcome: "partial" });
    expect(second.update).toMatchObject({ outcome: "applied", labelsAfter: ["status/done"] });
    expect(second.update).not.toHaveProperty("labelsBefore");
  });

  describe("undoSnapshotCoalesces", () => {
    const stored = (overrides: Record<string, unknown> = {}) => ({
      provenance: "hosted-groomer",
      laneAfter: null,
      reasonAfter: null,
      invalidated: false,
      groomingRunId: "run-1",
      ...overrides,
    });

    it("coalesces only when the stored after side equals the value the new write replaces", () => {
      expect(
        undoSnapshotCoalesces(stored({ laneAfter: "normal" }), { stepName: "lane", outcome: "applied", laneBefore: "normal", laneAfter: "local" }, "hosted-groomer", "run-1"),
      ).toBe(true);
      // An intervening local write moved the column: stored after no longer
      // equals this write's actual before, so the stored row cannot absorb it.
      expect(
        undoSnapshotCoalesces(stored({ laneAfter: "normal" }), { stepName: "lane", outcome: "applied", laneBefore: "escalated", laneAfter: "local" }, "hosted-groomer", "run-1"),
      ).toBe(false);
    });

    it("applies the same continuity rule to reason fields and refuses a provenance mismatch", () => {
      expect(
        undoSnapshotCoalesces(stored({ reasonAfter: "old text" }), { stepName: "reason:needsInfoReason", outcome: "applied", reasonBefore: "old text", reasonAfter: "new text" }, "hosted-groomer", "run-1"),
      ).toBe(true);
      expect(
        undoSnapshotCoalesces(stored({ reasonAfter: "old text" }), { stepName: "reason:needsInfoReason", outcome: "applied", reasonBefore: "operator text", reasonAfter: "new text" }, "hosted-groomer", "run-1"),
      ).toBe(false);
      expect(
        undoSnapshotCoalesces(stored({ laneAfter: "normal", provenance: "operator" }), { stepName: "lane", outcome: "applied", laneBefore: "normal", laneAfter: "local" }, "hosted-groomer", "run-1"),
      ).toBe(false);
    });

    it("refuses a tombstone and a row that is not the key's latest landing (#1770 review)", () => {
      const continuous = { stepName: "lane", outcome: "applied", laneBefore: "normal", laneAfter: "local" } as const;
      expect(
        undoSnapshotCoalesces(stored({ laneAfter: "normal", invalidated: true }), continuous, "hosted-groomer", "run-1"),
      ).toBe(false);
      // A retained row whose invalidation write failed: continuity would
      // pass, but a newer run is the key's receipt — the row must not absorb.
      expect(
        undoSnapshotCoalesces(stored({ laneAfter: "normal", groomingRunId: "run-1" }), continuous, "hosted-groomer", "run-2"),
      ).toBe(false);
      // A tied landing stamp resolves to a null receipt (#1770 review): fail
      // closed, never absorb a row whose run is not provably the latest.
      expect(
        undoSnapshotCoalesces(stored({ laneAfter: "normal" }), continuous, "hosted-groomer", null),
      ).toBe(false);
    });
  });

  describe("undoSnapshotIsConsumable", () => {
    it("consumes only an un-tombstoned row naming the key's latest landing", () => {
      expect(undoSnapshotIsConsumable({ invalidated: false, groomingRunId: "run-2" }, "run-2")).toBe(true);
      expect(undoSnapshotIsConsumable({ invalidated: true, groomingRunId: "run-2" }, "run-2")).toBe(false);
      // The reviewer's counterexample: the retained A/B row still names
      // run-1 while run-2 landed — unconsumable even though the live value
      // matches the row's after side again.
      expect(undoSnapshotIsConsumable({ invalidated: false, groomingRunId: "run-1" }, "run-2")).toBe(false);
      // A tied landing stamp resolves to a null receipt (#1770 review): the row
      // stays unavailable rather than risk an inverse that skips a decision.
      expect(undoSnapshotIsConsumable({ invalidated: false, groomingRunId: null }, null)).toBe(false);
    });
  });

  it("propagates other database errors, so nothing is applied unclaimed", async () => {
    const c = client();
    c.groomingApplication.create.mockRejectedValueOnce(new Error("connection refused"));
    const store = makePrismaApplicationStore(c);
    await expect(
      store.claim({ applicationKey: KEY, issueId: "i", groomingRunId: "r1", repoFullName: "org/repo", issueNumber: 42 }),
    ).rejects.toThrow("connection refused");
  });

  it("propagates other database errors from a child-claim create, so nothing is claimed unrecorded", async () => {
    const c = client();
    c.groomingChildClaim.findUnique.mockResolvedValueOnce(null);
    c.groomingChildClaim.create.mockRejectedValueOnce(new Error("connection refused"));
    const store = makePrismaApplicationStore(c);
    await expect(
      store.claimChild({
        childKey: "child-key",
        parentIssueId: "issue-42",
        repoFullName: "org/repo",
        parentNumber: 42,
        title: "Child issue A",
        applicationKey: KEY,
      }),
    ).rejects.toThrow("connection refused");
  });
});

describe("release signal (dispatch#1481)", () => {
  const signal = (headline = "Adds a tenant-scoped login redirect"): ReleaseSignal => ({
    kind: "feature",
    headline,
    significance: "notable",
    evidenceRefs: ["repo:src/auth/login.ts"],
  });

  it("carries the plan's releaseSignal in the diff, and null when the plan has none", () => {
    expect(diffFor(draft()).releaseSignal).toBeNull();
    const withSignal: GroomingPlanDraft = { ...draft(), releaseSignal: signal() };
    expect(diffFor(withSignal).releaseSignal).toEqual(signal());
  });

  it("a withheld close or ready promotion still carries its signal in the diff", () => {
    const closePlan = planFor({ ...alreadyDone(), releaseSignal: signal() });
    const forged: GroomingPlan = { ...closePlan, verdict: { ...closePlan.verdict, confidence: "medium" } };
    const withheldClose = computeMutationDiff({ plan: forged, live: live(), catalog: catalogFor(snapshot()) });
    expect(withheldClose.withheld.close).toBeDefined();
    expect(withheldClose.releaseSignal).toEqual(signal());

    const readyPlan = planFor({ ...draft({}, { githubComment: "Ready!" }), releaseSignal: signal() });
    const unpinned = catalogFor(snapshot({ headSha: null, pinnedRef: null }));
    const withheldReady = computeMutationDiff({ plan: readyPlan, live: live(), catalog: unpinned });
    expect(withheldReady.withheld.ready?.length).toBeGreaterThan(0);
    expect(withheldReady.releaseSignal).toEqual(signal());
  });

  it("a signal-only change produces a new application key; an identical signal keeps the key (idempotent)", () => {
    const plain = draft();
    const withSignal: GroomingPlanDraft = { ...draft(), releaseSignal: signal() };
    const changed: GroomingPlanDraft = { ...draft(), releaseSignal: signal("Renames the login redirect flow") };
    const key = (d: GroomingPlanDraft) =>
      computeApplicationKey({ repoFullName: "org/repo", issueNumber: 42, plan: planFor(d), diff: diffFor(d) });
    expect(key(plain)).toBe(key(plain));
    expect(key(plain)).not.toBe(key(withSignal));
    expect(key(withSignal)).toBe(key(withSignal));
    expect(key(withSignal)).not.toBe(key(changed));
  });
});

describe("resolveLatestLandingRunId (#1770 review stamp-collision guard)", () => {
  const landed = (id: string, atMs: number) => ({ id, undoLandedAt: new Date(atMs) });

  it("returns the newest receipt and fails closed on equal-millisecond stamps", () => {
    expect(resolveLatestLandingRunId([])).toBeNull();
    expect(resolveLatestLandingRunId([landed("run-2", 200)])).toBe("run-2");
    expect(resolveLatestLandingRunId([landed("run-2", 200), landed("run-1", 100)])).toBe("run-2");
    // The collision the receipt ordering cannot resolve: two landings share a
    // stamp, so neither is provably the latest — the receipt is null and both
    // consumers fail closed.
    expect(resolveLatestLandingRunId([landed("run-1", 100), landed("run-2", 100)])).toBeNull();
    expect(resolveLatestLandingRunId([landed("run-2", 100), landed("run-1", 100), landed("run-3", 50)])).toBeNull();
  });
});

describe("nextLandingStamp (#1770 review monotonic receipt stamps)", () => {
  it("advances past an equal-or-newer stamp so a key's receipts never tie", () => {
    expect(nextLandingStamp(100, null)).toEqual(new Date(100));
    expect(nextLandingStamp(100, 50)).toEqual(new Date(100));
    // Same millisecond as the newest stamp: advance one millisecond past it.
    expect(nextLandingStamp(100, 100)).toEqual(new Date(101));
    // Clock ran backwards behind the newest stamp: still strictly later.
    expect(nextLandingStamp(100, 150)).toEqual(new Date(151));
  });
});

describe("undoneApplicationSteps (dispatch#1738 review)", () => {
  it("marks a landed label write undone and keeps every other recorded step", () => {
    const undone = undoneApplicationSteps({
      labels: { status: "applied", detail: "3 labels" },
      comment: { status: "applied" },
    });
    // The label write was reversed, so the row must not claim it landed: a
    // later same-key application writes the labels again instead of replaying
    // them.
    expect(undone.labels).toEqual({ status: "undone", detail: "3 labels" });
    // The undo reverses the labels only: the comment and the content
    // enrichment stay landed, so they are never written twice.
    expect(undone.comment).toEqual({ status: "applied" });
  });

  it("leaves a record without a landed label write unchanged", () => {
    expect(undoneApplicationSteps({ comment: { status: "applied" } })).toEqual({ comment: { status: "applied" } });
    // A label write that never landed has nothing to undo.
    expect(undoneApplicationSteps({ labels: { status: "failed" } })).toEqual({ labels: { status: "failed" } });
    expect(undoneApplicationSteps(null)).toEqual({});
  });
});
