import { describe, expect, it, vi } from "vitest";
import type { GroomingEvidenceSnapshot } from "./evidence-snapshot";
import { buildEvidenceCatalog } from "./plan-evidence";
import { collectPinnedReadContent } from "./close-grounding";
import { validateGroomingPlan, type ChildBrief, type GroomingPlan, type GroomingPlanDraft } from "./plan";
import {
  childBriefCompletenessGaps,
  evaluateClosePolicy,
  evaluateDecompositionPolicy,
  evaluateReadyPolicy,
  validateApplyPreconditions,
  type LiveComment,
  type PreconditionInput,
  type PreconditionReader,
} from "./mutation-validator";

const HEAD = "aaaa1111bbbb2222";
const NEW_HEAD = "cccc3333dddd4444";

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
      body: "Login fails after password reset.",
      labels: ["priority/p1", "status/backlog"],
      state: "open",
      stateReason: null,
      updatedAt: "2026-09-25T00:00:00.000Z",
      url: "https://github.com/org/repo/issues/42",
    },
    issueFingerprint: "fp",
    comments: [
      { id: "101", author: "alice", createdAt: "2026-09-24T00:00:00Z", body: "Repro.", provenance: "human_comment", authoritative: true },
    ],
    evidenceDigest: "digest",
    warnings: [],
    sources: [
      { path: "src/auth/login.ts", provenance: "repository", via: "read", ref: HEAD },
      {
        key: "github:pr:org/repo#12",
        provenance: "github_pull_request",
        state: "merged",
        url: null,
        via: "read",
        observedAt: "2026-09-26T00:00:01.000Z",
        ref: null,
      },
    ],
    ...overrides,
  };
}

const LOGIN_TS = "export function redirectAfterLogin(session: Session) {\n  return session.returnTo ?? \"/\";\n}\n";

/** The run's catalog, with login.ts as read at the pinned head (dispatch#1099). */
function catalogFor(snap: GroomingEvidenceSnapshot) {
  return buildEvidenceCatalog(snap, collectPinnedReadContent(HEAD, [{ path: "src/auth/login.ts", ref: HEAD, content: LOGIN_TS }]));
}

function readyDraft(): GroomingPlanDraft {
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
      acceptanceCriteria: [{ criterion: "reset-then-login test passes", verification: "automated_test" }],
      tests: [],
      setupStatus: "not_needed",
      steps: [{ kind: "verify", text: "Inspect the redirect", manual: true, proves: "the saved return URL is honoured", evidence: ["repo:src/auth/login.ts"] }],
    },
    mutations: { labelsToAdd: [], labelsToRemove: [], proposedTitle: null, proposedBody: null, githubComment: null, close: null },
    decomposition: { required: false, reason: null, childBriefs: [] },
    relatedWork: [],
  };
}

function alreadyDoneDraft(evidenceRefs: string[] = ["repo:src/auth/login.ts"]): GroomingPlanDraft {
  return {
    ...readyDraft(),
    verdict: {
      ...readyDraft().verdict,
      actionability: "already_done",
      lane: { id: "backlog", confidence: "high", reason: "done" },
    },
    implementationBrief: null,
    mutations: {
      ...readyDraft().mutations,
      close: {
        reason: "already_done",
        rationale: "login.ts already keeps returnTo",
        evidenceRefs,
        criteria: [
          { criterion: "login redirects to the saved return URL", evidenceRef: "repo:src/auth/login.ts", excerpt: 'return session.returnTo ?? "/";' },
        ],
      },
    },
  };
}

/** A plan that splits the issue into one bounded child (dispatch#1066). */
function decomposeDraft(): GroomingPlanDraft {
  return {
    ...readyDraft(),
    // A ready `implementation` plan may not decompose, so the split lands as
    // a non-ready (backlog) verdict.
    verdict: { ...readyDraft().verdict, actionability: "backlog", lane: { id: "backlog", confidence: "high", reason: "bounded" } },
    implementationBrief: null,
    decomposition: {
      required: true,
      reason: "splits into two bounded children",
      childBriefs: [
        {
          title: "Child issue A",
          problem: "Child A problem",
          designDecision: "No design choice; follow the existing returnTo handling",
          verifiedCurrentBehavior: "redirectAfterLogin drops session.returnTo",
          relevantPaths: ["src/auth/login.ts"],
          inScope: ["A"],
          outOfScope: ["B"],
          dependencies: ["child B: the migration"],
          acceptanceCriteria: ["A works"],
          tests: ["reset-then-login test"],
          setupStatus: "not_needed",
          steps: [{ kind: "verify", text: "Inspect child A", manual: true, proves: "A works", evidence: ["repo:src/auth/login.ts"] }],
        },
      ],
    },
  };
}

function planFor(draft: GroomingPlanDraft, snap = snapshot()): GroomingPlan {
  const result = validateGroomingPlan(draft, { catalog: catalogFor(snap) });
  if (!result.valid) throw new Error(result.errors!.join("; "));
  return result.plan!;
}

/** The plan with its first child brief overridden, built as if valid. */
function withChildBrief(base: GroomingPlan, brief: Partial<ChildBrief>): GroomingPlan {
  return {
    ...base,
    decomposition: {
      ...base.decomposition,
      childBriefs: base.decomposition.childBriefs.map((b, i) => (i === 0 ? { ...b, ...brief } : b)),
    },
  };
}

const WINDOW_START = new Date("2026-09-26T00:00:00.000Z");
// Fixed clock for the search-index grace window tests (#1116).
const NOW = new Date("2026-09-26T02:00:00.000Z");
// 2h before NOW: older than the 30m index grace, so a recheck may run.
const OLD_HEAD_DATE = "2026-09-26T00:00:00.000Z";
// 15m before NOW: inside the 30m index grace, so the recheck defers.
const YOUNG_HEAD_DATE = "2026-09-26T01:45:00.000Z";

function input(overrides: Partial<PreconditionInput> = {}): PreconditionInput {
  return {
    repoFullName: "org/repo",
    issueNumber: 42,
    evidence: snapshot(),
    evidenceWindowStart: WINDOW_START,
    plan: planFor(readyDraft()),
    repositoryQueries: [],
    explorationRan: true,
    explorationToolCalls: [],
    ...overrides,
  };
}

function reader(overrides: Partial<PreconditionReader> & { fresh?: Partial<GroomingEvidenceSnapshot> } = {}): PreconditionReader {
  const { fresh, ...rest } = overrides;
  return {
    recapture: vi.fn(async () => snapshot(fresh)),
    fetchRecentComments: vi.fn(async (): Promise<LiveComment[]> => []),
    compareCommits: vi.fn(async () => ({ ok: true as const, status: "ahead", files: ["README.md"], truncated: false })),
    ...rest,
  };
}

function check(result: Awaited<ReturnType<typeof validateApplyPreconditions>>, name: string) {
  return result.checks.find((c) => c.name === name)!;
}

describe("validateApplyPreconditions", () => {
  it("passes when the live issue, comments and head all match the snapshot", async () => {
    const result = await validateApplyPreconditions(input(), reader());
    expect(result.ok).toBe(true);
    expect(result.failures).toEqual([]);
    expect(result.checks.map((c) => [c.name, c.status])).toEqual([
      ["issue", "passed"],
      ["comments", "passed"],
      ["head", "passed"],
    ]);
    expect(result.live).toMatchObject({ title: snapshot().issue.title, labels: ["priority/p1", "status/backlog"] });
  });

  describe("issue", () => {
    it.each([
      ["title", { title: "Edited title" }, /title/],
      ["body", { body: "Edited body." }, /body/],
      ["labels", { labels: ["priority/p1", "status/in-progress", "agent/coder"] }, /labels \(\+agent\/coder \+status\/in-progress -status\/backlog\)/],
      ["state", { state: "closed" }, /state \(open -> closed\)/],
      ["state reason", { stateReason: "reopened" }, /state reason \(none -> reopened\)/],
    ])("fails when the %s changed after the snapshot", async (_field, patch, detail) => {
      const result = await validateApplyPreconditions(
        input(),
        reader({ fresh: { issue: { ...snapshot().issue, ...patch } } }),
      );
      expect(result.ok).toBe(false);
      expect(check(result, "issue").status).toBe("changed");
      expect(check(result, "issue").detail).toMatch(detail);
      expect(result.failures[0]).toMatch(/^issue: /);
    });

    it("ignores label order", async () => {
      const result = await validateApplyPreconditions(
        input(),
        reader({ fresh: { issue: { ...snapshot().issue, labels: ["status/backlog", "priority/p1"] } } }),
      );
      expect(check(result, "issue").status).toBe("passed");
    });

    it("fails when the issue is no longer open, even if the snapshot saw it closed", async () => {
      const closed = { ...snapshot().issue, state: "closed" };
      const result = await validateApplyPreconditions(input({ evidence: snapshot({ issue: closed }) }), reader({ fresh: { issue: closed } }));
      expect(check(result, "issue")).toMatchObject({ status: "changed", detail: "issue is closed, not open" });
    });

    it("is unverifiable when the live issue cannot be re-read", async () => {
      const result = await validateApplyPreconditions(
        input(),
        reader({ fresh: { issue: { ...snapshot().issue, state: "unknown" }, warnings: ["evidence: failed to fetch live issue state: 502"] } }),
      );
      expect(check(result, "issue")).toMatchObject({ status: "unverifiable", detail: expect.stringContaining("502") });
      expect(result.ok).toBe(false);
    });

    it("fails closed when the snapshot captured state_reason=null but the fresh read did not capture state_reason (dispatch#1113)", async () => {
      // Repro of the blocker-2 bypass: an open issue with state_reason=null at
      // planning time, where the apply-time re-read omits the field. The
      // captured safety signal must not be silently treated as re-validated.
      const captured = snapshot({ issue: { ...snapshot().issue, stateReason: null } });
      const freshWithoutReason = { ...snapshot().issue, stateReason: undefined };
      const result = await validateApplyPreconditions(
        input({ evidence: captured }),
        reader({ fresh: { issue: freshWithoutReason } }),
      );
      expect(check(result, "issue")).toMatchObject({
        status: "unverifiable",
        detail: expect.stringContaining("the live state_reason was not captured"),
      });
      expect(check(result, "issue").detail).toMatch(/fail closed/);
      expect(result.ok).toBe(false);
    });

    it("fails closed when the snapshot captured state_reason=reopened but the fresh read did not capture state_reason (dispatch#1113)", async () => {
      const captured = snapshot({ issue: { ...snapshot().issue, stateReason: "reopened" } });
      const freshWithoutReason = { ...snapshot().issue, stateReason: undefined };
      const result = await validateApplyPreconditions(
        input({ evidence: captured }),
        reader({ fresh: { issue: freshWithoutReason } }),
      );
      expect(check(result, "issue")).toMatchObject({
        status: "unverifiable",
        detail: expect.stringContaining("the live state_reason was not captured"),
      });
      expect(check(result, "issue").detail).toContain("reopened");
      expect(result.ok).toBe(false);
    });

    it("passes when both the snapshot and the fresh read capture state_reason=null", async () => {
      // The fail-closed branch must not change ordinary same-state comparisons.
      const result = await validateApplyPreconditions(input(), reader());
      expect(check(result, "issue").status).toBe("passed");
      expect(result.ok).toBe(true);
    });

    it("is unverifiable when the snapshot never captured the issue", async () => {
      const shell = snapshot({ issue: { ...snapshot().issue, state: "unknown", title: "", body: null, labels: [] }, issueFingerprint: "" });
      const result = await validateApplyPreconditions(input({ evidence: shell, plan: planFor(alreadyDoneDraft(), snapshot()) }), reader());
      expect(check(result, "issue").status).toBe("unverifiable");
    });

    it("fails every live check when the re-capture itself throws", async () => {
      const result = await validateApplyPreconditions(
        input(),
        reader({ recapture: vi.fn(async () => Promise.reject(new Error("boom"))) }),
      );
      expect(check(result, "issue").status).toBe("unverifiable");
      expect(check(result, "head").status).toBe("unverifiable");
    });
  });

  describe("comments", () => {
    const comment = (author: string, createdAt: string): LiveComment => ({ id: 1, author, createdAt, body: "x", url: null });

    it("fails on a human comment after the evidence window opened", async () => {
      const result = await validateApplyPreconditions(
        input(),
        reader({ fetchRecentComments: vi.fn(async () => [comment("bob", "2026-09-26T00:00:05Z")]) }),
      );
      expect(check(result, "comments")).toMatchObject({ status: "changed", detail: expect.stringContaining("bob") });
    });

    it("ignores new automation comments and older human ones", async () => {
      const result = await validateApplyPreconditions(
        input(),
        reader({
          fetchRecentComments: vi.fn(async () => [comment("itsmiso-ai", "2026-09-26T00:00:05Z"), comment("alice", "2026-09-24T00:00:00Z")]),
        }),
      );
      expect(check(result, "comments").status).toBe("passed");
    });

    it("is unverifiable when a full window is all new comments", async () => {
      const many = Array.from({ length: 30 }, () => comment("dependabot[bot]", "2026-09-26T00:00:05Z"));
      const result = await validateApplyPreconditions(input(), reader({ fetchRecentComments: vi.fn(async () => many) }));
      expect(check(result, "comments").status).toBe("unverifiable");
    });

    it("is unverifiable when comments cannot be read", async () => {
      const result = await validateApplyPreconditions(
        input(),
        reader({ fetchRecentComments: vi.fn(async () => Promise.reject(new Error("504"))) }),
      );
      expect(check(result, "comments")).toMatchObject({ status: "unverifiable", detail: expect.stringContaining("504") });
    });

    it("sanitizes control characters out of a comment-read failure detail (dispatch#1164)", async () => {
      const message = "GitHub API error reading comments: 502\u0000 bad\u0007\u001B\u001F\nkept line\tkept tab";
      const result = await validateApplyPreconditions(
        input(),
        reader({ fetchRecentComments: vi.fn(async () => Promise.reject(new Error(message))) }),
      );
      const comments = check(result, "comments");
      expect(comments.status).toBe("unverifiable");
      expect(comments.detail).not.toMatch(/[\u0000-\u0008\u000B-\u001F]/);
      expect(comments.detail).toContain("GitHub API error reading comments: 502");
      expect(comments.detail).toContain("\n");
      expect(comments.detail).toContain("\t");
      expect(result.failures.join("\n")).not.toMatch(/[\u0000-\u0008\u000B-\u001F]/);
      expect(result.failures.join("\n")).toContain("comments");
    });
  });

  describe("head", () => {
    it("is skipped when the snapshot was never pinned", async () => {
      const unpinned = snapshot({ headSha: null, pinnedRef: null, defaultBranch: null });
      const result = await validateApplyPreconditions(input({ evidence: unpinned }), reader({ fresh: { headSha: null, pinnedRef: null } }));
      expect(check(result, "head").status).toBe("skipped");
    });

    it("is unverifiable when the live head cannot be resolved", async () => {
      const result = await validateApplyPreconditions(
        input(),
        reader({ fresh: { headSha: null, pinnedRef: null, warnings: ["evidence: failed to resolve default-branch head SHA: 500"] } }),
      );
      expect(check(result, "head")).toMatchObject({ status: "unverifiable", detail: expect.stringContaining("500") });
    });

    it("fails when the default branch changed", async () => {
      const result = await validateApplyPreconditions(input(), reader({ fresh: { defaultBranch: "trunk" } }));
      expect(check(result, "head")).toMatchObject({ status: "changed", detail: "default branch changed: main -> trunk" });
    });

    it("fails when the head moved and touched a path the plan relies on", async () => {
      const compareCommits = vi.fn(async () => ({ ok: true as const, status: "ahead", files: ["src/auth/login.ts"], truncated: false }));
      const result = await validateApplyPreconditions(input(), reader({ fresh: { headSha: NEW_HEAD }, compareCommits }));
      expect(compareCommits).toHaveBeenCalledWith(HEAD, NEW_HEAD);
      expect(check(result, "head")).toMatchObject({ status: "changed", detail: expect.stringContaining("touched src/auth/login.ts") });
      expect(result.liveHeadSha).toBe(NEW_HEAD);
    });

    it("passes when the head moved without touching the plan's evidence", async () => {
      const result = await validateApplyPreconditions(input(), reader({ fresh: { headSha: NEW_HEAD } }));
      expect(check(result, "head")).toMatchObject({ status: "passed", detail: expect.stringContaining("without touching") });
    });

    it("fails on any move when the plan relies on repo-wide evidence", async () => {
      const compareCommits = vi.fn();
      const result = await validateApplyPreconditions(
        input({ explorationToolCalls: [{ name: "search_code", ok: true, bytes: 0 }] }),
        reader({ fresh: { headSha: NEW_HEAD }, compareCommits }),
      );
      expect(check(result, "head")).toMatchObject({ status: "changed", detail: expect.stringContaining("repo-wide") });
      expect(compareCommits).not.toHaveBeenCalled();
    });

    // #1116: a global result whose negatives are saved can be re-verified
    // against the moved head, agreeing with the freshness pass's recheck.
    // The default snapshot reads src/auth/login.ts and the ready draft cites
    // repo:src/auth/login.ts, so the evidence scope is "global" (the empty
    // search) with a non-empty saved-query set and a consistent repository basis.
    const globalSavedInput = () =>
      input({
        explorationToolCalls: [{ name: "search_code", ok: true, bytes: 0, arguments: { query: "nonexistent symbol" } }],
        repositoryEmptyQueries: [],
        now: () => NOW,
      });

    it("re-apply succeeds after the freshness pass advanced a saved empty search", async () => {
      const compareCommits = vi.fn(async () => ({ ok: true as const, status: "ahead", files: ["README.md"], truncated: false }));
      const result = await validateApplyPreconditions(
        globalSavedInput(),
        reader({
          fresh: { headSha: NEW_HEAD },
          compareCommits,
          searchCode: vi.fn(async (): Promise<unknown[]> => []),
          fetchCommitDate: vi.fn(async (): Promise<string | null> => OLD_HEAD_DATE),
        }),
      );
      expect(check(result, "head").status).toBe("passed");
      expect(check(result, "head").detail).toContain("re-checked saved empty searches");
      expect(result.ok).toBe(true);
      expect(compareCommits).toHaveBeenCalledWith(HEAD, NEW_HEAD);
    });

    it("head moved within the grace window then re-apply is stale", async () => {
      const compareCommits = vi.fn(async () => ({ ok: true as const, status: "ahead", files: ["README.md"], truncated: false }));
      const result = await validateApplyPreconditions(
        globalSavedInput(),
        reader({
          fresh: { headSha: NEW_HEAD },
          compareCommits,
          searchCode: vi.fn(async (): Promise<unknown[]> => []),
          fetchCommitDate: vi.fn(async (): Promise<string | null> => YOUNG_HEAD_DATE),
        }),
      );
      expect(check(result, "head").status).toBe("changed");
      expect(check(result, "head").detail).toContain("grace window");
      expect(result.ok).toBe(false);
      expect(compareCommits).toHaveBeenCalledWith(HEAD, NEW_HEAD);
    });

    it("goes stale when a move touches a relied-on read path even if saved searches stay empty", async () => {
      const compareCommits = vi.fn(async () => ({ ok: true as const, status: "ahead", files: ["src/auth/login.ts"], truncated: false }));
      const result = await validateApplyPreconditions(
        globalSavedInput(),
        reader({
          fresh: { headSha: NEW_HEAD },
          compareCommits,
          searchCode: vi.fn(async (): Promise<unknown[]> => []),
          fetchCommitDate: vi.fn(async (): Promise<string | null> => OLD_HEAD_DATE),
        }),
      );
      expect(check(result, "head").status).toBe("changed");
      expect(check(result, "head").detail).toContain("touched src/auth/login.ts");
      expect(result.ok).toBe(false);
    });

    it("a saved empty search that now matches makes re-apply stale", async () => {
      const compareCommits = vi.fn(async () => ({ ok: true as const, status: "ahead", files: ["README.md"], truncated: false }));
      const result = await validateApplyPreconditions(
        globalSavedInput(),
        reader({
          fresh: { headSha: NEW_HEAD },
          compareCommits,
          searchCode: vi.fn(async (): Promise<unknown[]> => [{ path: "src/new.ts" }]),
          fetchCommitDate: vi.fn(async (): Promise<string | null> => OLD_HEAD_DATE),
        }),
      );
      expect(check(result, "head").status).toBe("changed");
      expect(check(result, "head").detail).toContain("nonexistent symbol");
      expect(result.ok).toBe(false);
    });

    it("passes a move when the plan used no repository evidence", async () => {
      const noRepo = snapshot({ sources: [] });
      const plan = planFor(
        { ...readyDraft(), verdict: { ...readyDraft().verdict, actionability: "backlog", lane: { id: "backlog", confidence: "low", reason: "r" }, evidenceRefs: [] }, implementationBrief: null },
        noRepo,
      );
      const result = await validateApplyPreconditions(
        input({ evidence: noRepo, plan, explorationRan: false }),
        reader({ fresh: { headSha: NEW_HEAD } }),
      );
      expect(check(result, "head").status).toBe("passed");
    });

    it.each([
      ["diverged history", { ok: true as const, status: "diverged", files: [], truncated: false }, "changed"],
      ["a truncated file list", { ok: true as const, status: "ahead", files: [], truncated: true }, "changed"],
      ["a definitive compare failure", { ok: false as const, httpStatus: 404, definitive: true, message: "404" }, "changed"],
      ["a transient compare failure", { ok: false as const, httpStatus: 502, definitive: false, message: "502" }, "unverifiable"],
    ])("fails closed on %s", async (_why, comparison, status) => {
      const result = await validateApplyPreconditions(
        input(),
        reader({ fresh: { headSha: NEW_HEAD }, compareCommits: vi.fn(async () => comparison) }),
      );
      expect(check(result, "head").status).toBe(status);
      expect(result.ok).toBe(false);
    });
  });

  it("records every failed precondition, in check order", async () => {
    const result = await validateApplyPreconditions(
      input(),
      reader({
        fresh: { headSha: NEW_HEAD, issue: { ...snapshot().issue, body: "edited" } },
        fetchRecentComments: vi.fn(async () => [{ id: 2, author: "bob", createdAt: "2026-09-26T00:01:00Z", body: "wait", url: null }]),
        compareCommits: vi.fn(async () => ({ ok: true as const, status: "ahead", files: ["src/auth/login.ts"], truncated: false })),
      }),
    );
    expect(result.failures.map((f) => f.split(":")[0])).toEqual(["issue", "comments", "head"]);
  });
});

describe("evaluateClosePolicy", () => {
  const catalog = catalogFor(snapshot());

  it("allows a high-confidence already_done close on pinned repository evidence", () => {
    expect(evaluateClosePolicy(planFor(alreadyDoneDraft()), catalog)).toEqual([]);
  });

  it("refuses a close without pinned repository evidence", () => {
    // Built as if valid, to exercise the apply-time backstop directly.
    const plan = planFor(alreadyDoneDraft());
    const forged: GroomingPlan = { ...plan, mutations: { ...plan.mutations, close: { ...plan.mutations.close!, evidenceRefs: ["github:pr:org/repo#12"] } } };
    expect(evaluateClosePolicy(forged, catalog)).toEqual(["the close cites no repository content read at the pinned head SHA"]);
  });

  it("refuses a close below high confidence or with a material uncertainty", () => {
    const plan = planFor(alreadyDoneDraft());
    const forged: GroomingPlan = {
      ...plan,
      verdict: { ...plan.verdict, confidence: "medium", uncertainties: [{ kind: "scope", question: "Is it deployed?", material: true }] },
    };
    expect(evaluateClosePolicy(forged, catalog)).toEqual([
      "verdict confidence is medium; closing requires high",
      "material uncertainty remains (verdict.uncertainties[0]): Is it deployed?",
    ]);
  });

  it("never applies duplicate or superseded closes", () => {
    const plan = planFor(alreadyDoneDraft());
    const forged: GroomingPlan = { ...plan, mutations: { ...plan.mutations, close: { ...plan.mutations.close!, reason: "duplicate" } } };
    expect(evaluateClosePolicy(forged, catalog)).toEqual(["only an already_done verdict with an already_done close is ever applied"]);
  });

  it("re-checks close grounding at apply time (dispatch#1099)", () => {
    const plan = planFor(alreadyDoneDraft());
    const paraphrased: GroomingPlan = {
      ...plan,
      mutations: {
        ...plan.mutations,
        close: {
          ...plan.mutations.close!,
          criteria: [{ criterion: "login keeps returnTo", evidenceRef: "repo:src/auth/login.ts", excerpt: "returns session.returnTo or the root" }],
        },
      },
    };
    expect(evaluateClosePolicy(paraphrased, catalog)).toEqual([
      expect.stringMatching(/^mutations\.close\.criteria\[0\]\.excerpt: not found verbatim in src\/auth\/login\.ts/),
    ]);
    const ungrounded: GroomingPlan = { ...plan, mutations: { ...plan.mutations, close: { ...plan.mutations.close!, criteria: [] } } };
    expect(evaluateClosePolicy(ungrounded, catalog)).toEqual([expect.stringContaining("already_done must ground every acceptance criterion")]);
    // Without the pinned content (a catalog built without the run's reads) nothing can be checked.
    expect(evaluateClosePolicy(plan, buildEvidenceCatalog(snapshot()))).toEqual([
      expect.stringContaining("the content of src/auth/login.ts as read at the pinned head is not available"),
    ]);
  });

  it("refuses a close when the catalog is not pinned", () => {
    const plan = planFor(alreadyDoneDraft());
    const unpinned = catalogFor(snapshot({ headSha: null, pinnedRef: null }));
    expect(evaluateClosePolicy(plan, unpinned)).toContain("the close cites no repository content read at the pinned head SHA");
  });

  it("withholds a reopened issue despite grounded excerpts (dispatch#1113)", () => {
    const plan = planFor(alreadyDoneDraft());
    const reopened = catalogFor(snapshot({ issue: { ...snapshot().issue, stateReason: "reopened" } }));
    expect(evaluateClosePolicy(plan, reopened)).toEqual([
      "the issue was reopened after it was closed; an already_done close needs human review",
    ]);
  });

  it("withholds an issue with an explicit regression report despite grounded excerpts (dispatch#1113)", () => {
    const plan = planFor(alreadyDoneDraft());
    const reported = catalogFor(
      snapshot({
        comments: [
          {
            id: "7001",
            author: "maintainer",
            createdAt: "2026-09-25T00:00:00Z",
            body: "This regressed on main; the redirect still drops the return URL.",
            provenance: "human_comment",
            authoritative: true,
          },
        ],
      }),
    );
    expect(evaluateClosePolicy(plan, reported)).toEqual([
      "authoritative comments report the issue still reproduces (comment:7001 by maintainer); an already_done close needs human review",
    ]);
  });

  it("fails closed when reopen history was not captured (dispatch#1113)", () => {
    const plan = planFor(alreadyDoneDraft());
    const unknown = catalogFor(snapshot({ issue: { ...snapshot().issue, stateReason: undefined } }));
    expect(evaluateClosePolicy(plan, unknown)).toEqual([
      "the issue's reopen history was not captured, so it cannot be established that this open issue was not reopened (fail closed)",
    ]);
  });

  it("does not let an automation regression claim withhold a close (dispatch#1113)", () => {
    const plan = planFor(alreadyDoneDraft());
    const automated = catalogFor(
      snapshot({
        comments: [
          {
            id: "7002",
            author: "itsmiso-ai",
            createdAt: "2026-09-25T00:00:00Z",
            body: "This regressed on main.",
            provenance: "automation_comment",
            authoritative: false,
          },
        ],
      }),
    );
    expect(evaluateClosePolicy(plan, automated)).toEqual([]);
  });
});

describe("evaluateReadyPolicy", () => {
  it("accepts a plan whose readiness holds against the catalog", () => {
    expect(evaluateReadyPolicy(planFor(readyDraft()), catalogFor(snapshot()))).toEqual([]);
  });

  it("refuses a ready plan bound to a different snapshot or whose invariants fail", () => {
    const plan = planFor(readyDraft());
    const other = catalogFor(snapshot({ evidenceDigest: "other", headSha: null, pinnedRef: null }));
    const reasons = evaluateReadyPolicy(plan, other);
    expect(reasons).toContain("the plan's readiness is bound to a different evidence snapshot");
    expect(reasons).toContain("the evidence snapshot is not pinned to a default-branch head SHA");
  });

  it("refuses a plan whose derived readiness is not ready", () => {
    const plan = planFor(readyDraft());
    const forged: GroomingPlan = { ...plan, readiness: { ...plan.readiness, ready: false } };
    expect(evaluateReadyPolicy(forged, catalogFor(snapshot()))).toContain("the plan's derived readiness is not ready");
  });
});

describe("evaluateDecompositionPolicy", () => {
  const plan = planFor(decomposeDraft());

  it("allows a complete bounded child brief with no close and no material uncertainty", () => {
    expect(evaluateDecompositionPolicy(plan)).toEqual([]);
  });

  it("rejects an ungrounded new-contract child only when a catalog is supplied", () => {
    const catalog = buildEvidenceCatalog(
      snapshot({ sources: [{ path: "package.json", provenance: "repository", via: "read", ref: HEAD }] }),
      collectPinnedReadContent(HEAD, [
        { path: "package.json", ref: HEAD, content: '{"scripts": {"test": "vitest run"}}', startLine: 1, endLine: 1 },
      ]),
    );
    const invented = withChildBrief(plan, {
      steps: [
        {
          kind: "verify",
          text: "Run invented tests",
          command: "npm run nonexistent",
          origin: "found",
          proves: "child works",
          evidence: ["package.json:scripts.test"],
        },
      ],
    });
    expect(evaluateDecompositionPolicy(invented)).toEqual([]);
    expect(evaluateDecompositionPolicy(invented, catalog)).toContain(
      "decomposition.childBriefs[0].steps[0].evidence: a verify step must be grounded against pinned content (every cited identifier confirmed and its command supported)",
    );
    const unconfirmed = withChildBrief(plan, {
      steps: [
        {
          kind: "verify",
          text: "Run child tests",
          command: "npm test",
          origin: "found",
          proves: "child works",
          evidence: ["package.json:scripts.missing"],
        },
      ],
    });
    expect(evaluateDecompositionPolicy(unconfirmed)).toEqual([]);
    expect(evaluateDecompositionPolicy(unconfirmed, catalog)).toContain(
      "decomposition.childBriefs[0].steps[0].evidence: every cited evidence entry must be confirmed against pinned content",
    );
  });

  it("refuses a decomposition the plan also recommends closing for", () => {
    const forged: GroomingPlan = {
      ...plan,
      mutations: {
        ...plan.mutations,
        close: { reason: "already_done", rationale: "done", evidenceRefs: ["repo:src/auth/login.ts"] },
      },
    };
    expect(evaluateDecompositionPolicy(forged)).toContain(
      "the plan recommends closing the issue; a decomposed parent is not closed",
    );
  });

  it("refuses a decomposition whose confidence is low", () => {
    const forged: GroomingPlan = { ...plan, verdict: { ...plan.verdict, confidence: "low" } };
    expect(evaluateDecompositionPolicy(forged)).toContain(
      "verdict confidence is low; decomposition requires at least medium confidence",
    );
  });

  it("refuses a decomposition with a material uncertainty", () => {
    const forged: GroomingPlan = {
      ...plan,
      verdict: { ...plan.verdict, uncertainties: [{ kind: "scope", question: "Which child owns the migration?", material: true }] },
    };
    expect(evaluateDecompositionPolicy(forged)).toContain(
      "material uncertainty remains (verdict.uncertainties[0]): Which child owns the migration?",
    );
  });

  it("ignores a non-material uncertainty", () => {
    const forged: GroomingPlan = {
      ...plan,
      verdict: { ...plan.verdict, uncertainties: [{ kind: "scope", question: "Nice to know", material: false }] },
    };
    expect(evaluateDecompositionPolicy(forged)).toEqual([]);
  });

  const fieldCases: Array<[string, Partial<ChildBrief>, string]> = [
    ["problem", { problem: "   " }, "problem"],
    ["designDecision", { designDecision: null }, "designDecision"],
    ["verifiedCurrentBehavior", { verifiedCurrentBehavior: null }, "verifiedCurrentBehavior"],
    ["relevantPaths", { relevantPaths: [] }, "relevantPaths"],
    ["inScope", { inScope: [] }, "inScope"],
    ["outOfScope", { outOfScope: [] }, "outOfScope"],
    ["acceptanceCriteria", { acceptanceCriteria: [] }, "acceptanceCriteria"],
    ["tests", { tests: [] }, "tests"],
  ];

  it.each(fieldCases)("rejects a child brief missing %s", (_field, patch, missing) => {
    const forged = withChildBrief(plan, patch);
    expect(evaluateDecompositionPolicy(forged)).toEqual([
      `child brief[0] is not a complete bounded implementation brief (missing: ${missing})`,
    ]);
  });

  it("does not treat empty dependencies as a gap", () => {
    const forged = withChildBrief(plan, { dependencies: [] });
    expect(evaluateDecompositionPolicy(forged)).toEqual([]);
  });

  it("applies a pre-#1992 child carrying neither setupStatus nor steps", () => {
    const forged = withChildBrief(plan, { setupStatus: undefined, steps: undefined });
    expect(evaluateDecompositionPolicy(forged)).toEqual([]);
  });

  it("refuses a new-contract child with no setupStatus when a sibling carries the new fields", () => {
    const full = plan.decomposition.childBriefs[0];
    const forged: GroomingPlan = {
      ...plan,
      decomposition: {
        ...plan.decomposition,
        childBriefs: [full, { ...full, title: "Child issue B", setupStatus: undefined, steps: undefined }],
      },
    };
    expect(evaluateDecompositionPolicy(forged)).toContain(
      "decomposition.childBriefs[1].setupStatus: a ready brief must declare setupStatus (\"needed\", \"not_needed\" or \"unknown\")",
    );
  });

  it("treats whitespace-only entries as absent", () => {
    const forged = withChildBrief(plan, {
      designDecision: "   ",
      verifiedCurrentBehavior: "  ",
      relevantPaths: ["\t"],
      inScope: ["  "],
      outOfScope: ["\n"],
      acceptanceCriteria: ["  "],
      tests: ["   "],
    });
    expect(evaluateDecompositionPolicy(forged)).toEqual([
      "child brief[0] is not a complete bounded implementation brief (missing: designDecision, verifiedCurrentBehavior, relevantPaths, inScope, outOfScope, acceptanceCriteria, tests)",
    ]);
  });

  it("reports every incomplete child in its own reason, in brief order", () => {
    const full = plan.decomposition.childBriefs[0];
    const forged: GroomingPlan = {
      ...plan,
      decomposition: {
        ...plan.decomposition,
        childBriefs: [
          { ...full, designDecision: null, tests: [] },
          { ...full, verifiedCurrentBehavior: null, outOfScope: [] },
        ],
      },
    };
    expect(evaluateDecompositionPolicy(forged)).toEqual([
      "child brief[0] is not a complete bounded implementation brief (missing: designDecision, tests)",
      "child brief[1] is not a complete bounded implementation brief (missing: verifiedCurrentBehavior, outOfScope)",
    ]);
  });
});

describe("childBriefCompletenessGaps", () => {
  const full: ChildBrief = {
    title: "Child",
    problem: "Child problem",
    designDecision: "follow the existing pattern",
    verifiedCurrentBehavior: "redirectAfterLogin drops session.returnTo",
    relevantPaths: ["src/auth/login.ts"],
    inScope: ["A"],
    outOfScope: ["B"],
    dependencies: [],
    acceptanceCriteria: ["A works"],
    tests: ["reset-then-login test"],
  };

  it("lists no gaps for a complete brief, whatever its dependencies are", () => {
    expect(childBriefCompletenessGaps(full)).toEqual([]);
  });

  it("lists the missing fields in field order and never reports dependencies", () => {
    const brief: ChildBrief = {
      ...full,
      problem: "   ",
      designDecision: null,
      verifiedCurrentBehavior: null,
      relevantPaths: [],
      inScope: [],
      outOfScope: [],
      dependencies: [],
      acceptanceCriteria: [],
      tests: [],
    };
    expect(childBriefCompletenessGaps(brief)).toEqual([
      "problem",
      "designDecision",
      "verifiedCurrentBehavior",
      "relevantPaths",
      "inScope",
      "outOfScope",
      "acceptanceCriteria",
      "tests",
    ]);
  });
});
