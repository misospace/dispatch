import { describe, expect, it } from "vitest";
import { setLaneConfig } from "@/lib/lane-config";
import type { GroomingEvidenceSnapshot } from "./evidence-snapshot";
import { buildEvidenceCatalog, buildStepGrounding, type EvidenceCatalog } from "./plan-evidence";
import { collectPinnedReadContent } from "./close-grounding";
import {
  GROOMING_PLAN_SCHEMA_VERSION,
  PLAN_LIMITS,
  RELEASE_SIGNAL_KIND_VALUES,
  clearedReleaseSignalProjection,
  evaluateReadiness,
  formatPlanStep,
  isClearedReleaseSignalProjection,
  renderImplementationStepsSection,
  setupVerificationSections,
  normalizeStoredReleaseSignal,
  toGroomerOutput,
  validateGroomingPlan,
  withNormalizedReleaseSignal,
  type GroomingPlan,
  type GroomingPlanDraft,
  type ReleaseSignal,
} from "./plan";

function snapshot(overrides: Partial<GroomingEvidenceSnapshot> = {}): GroomingEvidenceSnapshot {
  return {
    capturedAt: "2026-09-26T00:00:00.000Z",
    repoFullName: "org/repo",
    defaultBranch: "main",
    headSha: "abc123def4567890",
    pinnedRef: "abc123def4567890",
    issue: {
      number: 42,
      title: "Fix login redirect after password reset",
      body: "Login fails after password reset.",
      labels: ["priority/p1"],
      state: "open",
      updatedAt: "2026-09-25T00:00:00.000Z",
      url: "https://github.com/org/repo/issues/42",
    },
    issueFingerprint: "fp-1",
    comments: [
      { id: "101", author: "alice", createdAt: "2026-09-24T00:00:00Z", body: "Repro: reset then log in.", provenance: "human_comment", authoritative: true },
      { id: "102", author: "itsmiso-ai", createdAt: "2026-09-24T01:00:00Z", body: "Grooming: backlog.", provenance: "automation_comment", authoritative: false },
    ],
    evidenceDigest: "digest-1",
    warnings: [],
    sources: [
      { path: "src/auth/login.ts", provenance: "repository", via: "read", ref: "abc123def4567890" },
      { path: "src/auth/session.ts", provenance: "repository", via: "read", ref: "abc123def4567890" },
      {
        key: "github:pr:org/repo#12",
        provenance: "github_pull_request",
        state: "merged",
        url: "https://github.com/org/repo/pull/12",
        via: "read",
        observedAt: "2026-09-26T00:00:01.000Z",
        ref: null,
      },
      {
        key: "github:issue:org/repo#7",
        provenance: "github_issue",
        state: "open",
        url: "https://github.com/org/repo/issues/7",
        via: "read",
        observedAt: "2026-09-26T00:00:02.000Z",
        ref: null,
      },
    ],
    ...overrides,
  };
}

const catalog = (overrides: Partial<GroomingEvidenceSnapshot> = {}): EvidenceCatalog => {
  const snap = snapshot(overrides);
  if (!snap.headSha) return buildEvidenceCatalog(snap);
  const hasPackageJson = snap.sources.some((source) => "path" in source && source.path === "package.json");
  const snapWithPackageJson = hasPackageJson
    ? snap
    : { ...snap, sources: [...snap.sources, { path: "package.json", provenance: "repository" as const, via: "read" as const, ref: snap.headSha }] };
  return buildEvidenceCatalog(
    snapWithPackageJson,
    collectPinnedReadContent(snap.headSha, [
      { path: "package.json", ref: snap.headSha, content: '{"scripts": {"test": "vitest run", "setup": "npm ci"}}', startLine: 1, endLine: 1 },
    ]),
  );
};

const LOGIN_TS = "export function redirectAfterLogin(session: Session) {\n  return session.returnTo ?? \"/\";\n}\n";
const GROUNDED = [
  { criterion: "login redirects to the saved return URL", evidenceRef: "repo:src/auth/login.ts", excerpt: 'return session.returnTo ?? "/";' },
];

/** A catalog carrying login.ts as read at the pinned head, for close grounding (dispatch#1099). */
const groundedCatalog = (overrides: Partial<GroomingEvidenceSnapshot> = {}): EvidenceCatalog => {
  const snap = snapshot(overrides);
  return buildEvidenceCatalog(snap, collectPinnedReadContent(snap.headSha, [{ path: "src/auth/login.ts", ref: snap.headSha, content: LOGIN_TS }]));
};

function readyDraft(): GroomingPlanDraft {
  return {
    verdict: {
      actionability: "ready",
      workType: "implementation",
      confidence: "high",
      lane: { id: "local", confidence: "high", reason: "bounded bug fix" },
      summary: "Ready: the redirect drops the return URL after a reset.",
      rationale: "login.ts builds the redirect without the saved return URL; the fix is local to it.",
      evidenceRefs: ["repo:src/auth/login.ts", "comment:101"],
      uncertainties: [],
    },
    implementationBrief: {
      problem: "After a password reset, login redirects to / instead of the saved return URL.",
      verifiedCurrentBehavior: {
        statement: "redirectAfterLogin ignores session.returnTo.",
        evidenceRefs: ["repo:src/auth/login.ts"],
      },
      relevantPaths: [
        { ref: "repo:src/auth/login.ts", change: "modify" },
        { ref: "repo:src/auth/session.ts", change: "reference" },
      ],
      filesToCreate: [],
      invariants: ["normal login without a reset still redirects to returnTo"],
      inScope: ["read session.returnTo in redirectAfterLogin"],
      outOfScope: ["changing the reset email flow"],
      dependencies: [],
      acceptanceCriteria: [
        { criterion: "a reset-then-login test lands on the return URL", verification: "automated_test" },
      ],
      tests: ["src/auth/login.test.ts: reset then login"],
      setupStatus: "needed",
      steps: [
        { kind: "setup", text: "Install dependencies", command: "npm run setup", cwd: ".", origin: "found", evidence: ["package.json:scripts.setup"] },
        { kind: "verify", text: "Run login tests", command: "npm test -- login", cwd: ".", origin: "found", proves: "a reset-then-login lands on the return URL", evidence: ["package.json:scripts.test"] },
      ],
    },
    mutations: {
      labelsToAdd: ["type/bug"],
      labelsToRemove: [],
      proposedTitle: null,
      proposedBody: null,
      githubComment: null,
      close: null,
    },
    decomposition: { required: false, reason: null, childBriefs: [] },
    relatedWork: [],
  };
}

type DraftPatch = {
  verdict?: Partial<GroomingPlanDraft["verdict"]>;
  implementationBrief?: Partial<NonNullable<GroomingPlanDraft["implementationBrief"]>> | null;
  mutations?: Partial<GroomingPlanDraft["mutations"]>;
  decomposition?: Partial<GroomingPlanDraft["decomposition"]>;
  relatedWork?: GroomingPlanDraft["relatedWork"];
  releaseSignal?: GroomingPlanDraft["releaseSignal"];
};

function draft(patch: DraftPatch = {}): GroomingPlanDraft {
  const base = readyDraft();
  return {
    verdict: { ...base.verdict, ...patch.verdict },
    implementationBrief:
      patch.implementationBrief === null ? null : { ...base.implementationBrief!, ...patch.implementationBrief },
    mutations: { ...base.mutations, ...patch.mutations },
    decomposition: { ...base.decomposition, ...patch.decomposition },
    relatedWork: patch.relatedWork ?? base.relatedWork,
    releaseSignal: patch.releaseSignal,
  };
}

function notReady(actionability: "needs_info" | "blocked" | "backlog", patch: DraftPatch = {}): GroomingPlanDraft {
  return draft({
    ...patch,
    verdict: {
      actionability,
      lane: { id: "backlog", confidence: "medium", reason: "not ready" },
      // #1452: a needs_info verdict must carry its gap; helpers state the
      // ordinary human-question case so gap-specific tests patch over it.
      ...(actionability === "needs_info"
        ? {
            infoGap: {
              kind: "product_decision" as const,
              question: "Which tenant scope applies?",
              whyToolsCannotAnswer: "The repository records no product-scope decision.",
            },
          }
        : {}),
      ...patch.verdict,
    },
    implementationBrief: patch.implementationBrief === undefined ? null : patch.implementationBrief,
  });
}

function validate(data: unknown, cat: EvidenceCatalog = catalog()) {
  return validateGroomingPlan(data, { catalog: cat });
}

function expectInvalid(data: unknown, fragment: string, cat?: EvidenceCatalog): string[] {
  const result = validate(data, cat);
  expect(result.valid).toBe(false);
  expect(result.errors?.some((e) => e.includes(fragment)), `errors: ${JSON.stringify(result.errors)}`).toBe(true);
  return result.errors ?? [];
}

function validPlan(data: unknown, cat?: EvidenceCatalog): GroomingPlan {
  const result = validate(data, cat);
  expect(result.errors).toBeUndefined();
  expect(result.valid).toBe(true);
  return result.plan!;
}

describe("GroomingPlan contract", () => {
  it("validates a ready implementation plan and stamps it with the snapshot it came from", () => {
    const plan = validPlan(readyDraft());

    expect(plan.schemaVersion).toBe(GROOMING_PLAN_SCHEMA_VERSION);
    expect(plan.evidence).toEqual({
      evidenceDigest: "digest-1",
      issueFingerprint: "fp-1",
      headSha: "abc123def4567890",
      pinnedRef: "abc123def4567890",
      defaultBranch: "main",
      capturedAt: "2026-09-26T00:00:00.000Z",
    });
    expect(plan.readiness).toEqual({
      ready: true,
      admission: "implementation",
      lane: "local",
      evidenceDigest: "digest-1",
      reasons: [],
      gapClass: null,
    });
    expect(plan.mutations.status).toBe("status/ready");
  });

  it("resolves every citation with the provenance the snapshot distinguishes", () => {
    const plan = validPlan(
      draft({ verdict: { evidenceRefs: ["repo:src/auth/login.ts", "comment:101", "comment:102", "github:pr:org/repo#12", "issue"] } }),
    );
    const byId = Object.fromEntries(plan.citations.map((c) => [c.id, c]));

    expect(byId["repo:src/auth/login.ts"]).toMatchObject({ subject: "repository", provenance: "repository", pinned: true, authoritative: true });
    expect(byId["comment:101"]).toMatchObject({ provenance: "human_comment", authoritative: true });
    expect(byId["comment:102"]).toMatchObject({ provenance: "automation_comment", authoritative: false });
    expect(byId["github:pr:org/repo#12"]).toMatchObject({ provenance: "github_pull_request", state: "merged", pinned: false });
    expect(byId.issue).toMatchObject({ subject: "issue", provenance: "github_issue" });
  });

  it("canonicalizes omitted optional sections, nulls and whitespace", () => {
    const raw: Record<string, unknown> = {
      verdict: { ...readyDraft().verdict, summary: "  Ready.  ", actionability: "backlog", lane: { id: "backlog", confidence: "low", reason: " parked " } },
      mutations: { labelsToAdd: ["priority/p3"], githubComment: "   ", proposedTitle: null },
    };
    const plan = validPlan(raw);

    expect(plan.verdict.summary).toBe("Ready.");
    expect(plan.verdict.lane.reason).toBe("parked");
    expect(plan.implementationBrief).toBeNull();
    expect(plan.decomposition).toEqual({ required: false, reason: null, childBriefs: [] });
    expect(plan.relatedWork).toEqual([]);
    expect(plan.mutations).toMatchObject({ labelsToRemove: [], githubComment: null, proposedTitle: null, proposedBody: null, close: null, status: "status/backlog" });
  });

  it("resolves configured lane aliases and records the resolution", () => {
    const result = validate(draft({ verdict: { lane: { id: "normal", confidence: "high", reason: "r" } } }));
    expect(result.valid).toBe(true);
    expect(result.plan!.verdict.lane.id).toBe("local");
    expect(result.resolutions).toContainEqual({ field: "verdict.lane.id", rawValue: "normal", resolvedValue: "local", source: "alias" });
  });

  it("represents unknowns instead of forcing a confident answer", () => {
    const plan = validPlan(
      notReady("needs_info", {
        verdict: {
          confidence: "low",
          evidenceRefs: [],
          uncertainties: [{ kind: "missing_information", question: "Which login flow is affected?", material: true }],
        },
      }),
    );
    expect(plan.readiness).toMatchObject({
      ready: false,
      admission: null,
      lane: null,
      gapClass: "human_question",
      reasons: ["verdict is needs_info", "awaiting human (product_decision): Which tenant scope applies?"],
    });
    expect(plan.verdict.uncertainties[0].material).toBe(true);
  });

  it("derives status from the verdict", () => {
    expect(validPlan(notReady("blocked")).mutations.status).toBe("status/blocked");
    expect(validPlan(notReady("needs_info")).mutations.status).toBe("status/backlog");
    expect(validPlan(notReady("backlog")).mutations.status).toBe("status/backlog");
  });

  it("is deterministic: the same input yields the same errors in the same order", () => {
    const bad = draft({ verdict: { evidenceRefs: ["repo:nope.ts"], confidence: "certain" as never } });
    expect(validate(bad).errors).toEqual(validate(bad).errors);
    expect(validate(bad).errors!.length).toBeGreaterThan(1);
  });
});

describe("GroomingPlan readiness invariant", () => {
  it("rejects a ready verdict with no evidence references", () => {
    expectInvalid(draft({ verdict: { evidenceRefs: [] } }), "readiness: verdict.evidenceRefs must cite at least one repository source");
  });

  it("rejects ready backed only by the issue itself and comments", () => {
    expectInvalid(draft({ verdict: { evidenceRefs: ["issue", "comment:101"] } }), "readiness: verdict.evidenceRefs");
  });

  it("does not count automation comments as support", () => {
    expectInvalid(draft({ verdict: { evidenceRefs: ["comment:102"] } }), "readiness: verdict.evidenceRefs");
  });

  it("rejects ready when the snapshot is not pinned to a head SHA", () => {
    const errors = expectInvalid(readyDraft(), "not pinned to a default-branch head SHA", catalog({ headSha: null, pinnedRef: null }));
    // Repository reads without a pin are not current evidence either.
    expect(errors.some((e) => e.includes("verdict.evidenceRefs"))).toBe(true);
  });

  it("does not accept a code-search hit as pinned repository evidence", () => {
    const hitOnly = catalog({
      sources: [{ path: "src/auth/login.ts", provenance: "repository", via: "surfaced", ref: null }],
    });
    const cited = draft({ implementationBrief: { relevantPaths: [{ ref: "repo:src/auth/login.ts", change: "modify" }] } });
    const errors = expectInvalid(cited, "readiness: verdict.evidenceRefs must cite at least one repository source read at the pinned head SHA", hitOnly);
    expect(errors.some((e) => e.includes("verifiedCurrentBehavior.evidenceRefs must cite repository evidence"))).toBe(true);
  });

  it("rejects ready when the snapshot was never captured", () => {
    expectInvalid(readyDraft(), "evidence snapshot was not captured", catalog({ evidenceDigest: "" }));
  });

  it("rejects ready while a material uncertainty remains", () => {
    expectInvalid(
      draft({ verdict: { uncertainties: [{ kind: "scope", question: "Also fix SSO?", material: true }] } }),
      "readiness: material uncertainty remains (verdict.uncertainties[0]): Also fix SSO?",
    );
  });

  it("accepts ready with only non-material uncertainties", () => {
    const plan = validPlan(draft({ verdict: { uncertainties: [{ kind: "other", question: "Copy tweak?", material: false }] } }));
    expect(plan.readiness.ready).toBe(true);
  });

  it("rejects ready at low confidence", () => {
    expectInvalid(draft({ verdict: { confidence: "low" } }), "readiness: verdict.confidence is low");
  });

  it("requires a bounded implementation brief", () => {
    expectInvalid(draft({ implementationBrief: null }), "readiness: implementationBrief is required");
    expectInvalid(
      draft({ implementationBrief: { verifiedCurrentBehavior: { statement: "s", evidenceRefs: ["comment:101"] } } }),
      "verifiedCurrentBehavior.evidenceRefs must cite repository evidence",
    );
    expectInvalid(draft({ implementationBrief: { relevantPaths: [], filesToCreate: [] } }), "at least one relevant path or file to create");
    expectInvalid(draft({ implementationBrief: { inScope: [] } }), "implementationBrief.inScope must not be empty");
    expectInvalid(draft({ implementationBrief: { acceptanceCriteria: [] } }), "acceptanceCriteria must not be empty");
  });

  it("accepts a brief whose only path is a file to create", () => {
    const plan = validPlan(draft({ implementationBrief: { relevantPaths: [], filesToCreate: ["src/auth/redirect.ts"] } }));
    expect(plan.readiness.ready).toBe(true);
  });

  it("rejects non-deterministic acceptance criteria", () => {
    expectInvalid(
      draft({ implementationBrief: { acceptanceCriteria: [{ criterion: "login feels right", verification: "subjective" }] } }),
      "readiness: implementationBrief.acceptanceCriteria[0] is not deterministic",
    );
  });

  it("rejects implementation-ready work that needs decomposition", () => {
    expectInvalid(
      draft({
        decomposition: {
          required: true,
          reason: "two changes",
          childBriefs: [
            {
              title: "Fix redirect after reset",
              problem: "p",
              designDecision: null,
              verifiedCurrentBehavior: null,
              relevantPaths: [],
              inScope: [],
              outOfScope: [],
              dependencies: [],
              acceptanceCriteria: [],
              tests: [],
              setupStatus: "not_needed",
              steps: [{ kind: "verify", text: "Inspect the redirect", manual: true, proves: "the saved return URL is honoured", evidence: ["package.json:scripts.test"] }],
            },
          ],
        },
      }),
      "readiness: decomposition.required is true",
    );
  });

  it("rejects ready with a close recommendation", () => {
    expectInvalid(
      draft({
        mutations: { close: { reason: "duplicate", rationale: "dup", evidenceRefs: ["github:issue:org/repo#7"] } },
        relatedWork: [{ ref: "github:issue:org/repo#7", relation: "duplicate_of", note: "same bug" }],
      }),
      "readiness: a close is recommended",
    );
  });

  it("moves a ready implementation verdict out of the non-claimable lane (dispatch#492)", () => {
    const result = validate(draft({ verdict: { lane: { id: "backlog", confidence: "high", reason: "r" } } }));
    expect(result.valid).toBe(true);
    expect(result.plan!.verdict.lane.id).toBe("local");
    expect(result.plan!.readiness.lane).toBe("local");
    expect(result.resolutions).toContainEqual({ field: "verdict.lane.id", rawValue: "backlog", resolvedValue: "local", source: "invariant" });
  });

  it("allows implementation-ready work in other claimable lanes", () => {
    expect(validPlan(draft({ verdict: { lane: { id: "frontier", confidence: "high", reason: "hard" } } })).readiness).toMatchObject({
      ready: true,
      admission: "implementation",
      lane: "frontier",
    });
  });

  describe("design work", () => {
    const design = (lane: string, uncertainties: GroomingPlanDraft["verdict"]["uncertainties"] = []) =>
      draft({
        verdict: { workType: "design", lane: { id: lane, confidence: "high", reason: "needs a decision" }, uncertainties },
        implementationBrief: null,
      });

    it("never validates into the default implementation lane", () => {
      expectInvalid(design("local"), 'readiness: design work must route to the escalation lane "frontier", not "local"');
    });

    it("never validates into a non-escalation claimable lane", () => {
      expectInvalid(design("cloud"), 'must route to the escalation lane "frontier", not "cloud"');
    });

    it("is ready only for escalation, where design choices are the work", () => {
      const plan = validPlan(design("frontier", [{ kind: "design_choice", question: "Token or session store?", material: true }]));
      expect(plan.readiness).toMatchObject({ ready: true, admission: "escalation", lane: "frontier" });
    });

    it("is still blocked by material uncertainty that is not a design choice", () => {
      expectInvalid(
        design("frontier", [{ kind: "missing_information", question: "Which tenants?", material: true }]),
        "readiness: material uncertainty remains",
      );
    });

    it("moves a ready design verdict from the backlog lane to the escalation lane", () => {
      const plan = validPlan(design("backlog"));
      expect(plan.verdict.lane.id).toBe("frontier");
      expect(plan.readiness.admission).toBe("escalation");
    });

    it("parks non-ready design work in the backlog lane, never the default lane", () => {
      const plan = validPlan(draft({ verdict: { actionability: "backlog", workType: "design" }, implementationBrief: null }));
      expect(plan.verdict.lane.id).toBe("backlog");
      expect(plan.readiness.ready).toBe(false);
    });

    it("cannot be ready when no escalation lane is configured", () => {
      setLaneConfig({
        lanes: [
          { id: "default", title: "Default", claimable: true, role: "default" },
          { id: "backlog", title: "Backlog", claimable: false },
        ],
      });
      expectInvalid(
        draft({ verdict: { workType: "design", lane: { id: "backlog", confidence: "high", reason: "r" } }, implementationBrief: null }),
        "design work cannot be ready: no escalation lane is configured",
      );
    });
  });

  it("moves a non-ready verdict out of a claimable lane so the lane cannot imply readiness", () => {
    const result = validate(notReady("blocked", { verdict: { lane: { id: "local", confidence: "high", reason: "r" } } }));
    expect(result.valid).toBe(true);
    expect(result.plan!.verdict.lane.id).toBe("backlog");
    expect(result.plan!.readiness.ready).toBe(false);
    expect(result.resolutions).toContainEqual({ field: "verdict.lane.id", rawValue: "local", resolvedValue: "backlog", source: "invariant" });
  });

  it("re-evaluates a stored plan against a fresh catalog", () => {
    const plan = validPlan(readyDraft());
    expect(evaluateReadiness(plan, catalog())).toEqual([]);
    const fresh = catalog({ sources: [] });
    expect(evaluateReadiness(plan, fresh)).toContain(
      "verdict.evidenceRefs must cite at least one repository source read at the pinned head SHA",
    );
  });
});

describe("GroomingPlan validation failures", () => {
  it("rejects non-objects", () => {
    expect(validate(null).errors).toEqual(["plan must be a JSON object"]);
    expect(validate([]).errors).toEqual(["plan must be a JSON object"]);
  });

  it("fails closed on the legacy GroomerOutput shape with a clear reason", () => {
    const result = validate({
      labelsToAdd: ["status/ready"],
      labelsToRemove: [],
      lane: { id: "local", confidence: "high", reason: "r" },
    });
    expect(result.valid).toBe(false);
    expect(result.errors).toHaveLength(1);
    expect(result.errors![0]).toContain("legacy GroomerOutput shape");
    expect(result.errors![0]).toContain(`GroomingPlan v${GROOMING_PLAN_SCHEMA_VERSION}`);
  });

  it("reports missing required sections", () => {
    const errors = expectInvalid({}, "verdict: is required");
    expect(errors).toContain("mutations: is required");
  });

  it("rejects out-of-enum values with the field path", () => {
    expectInvalid(draft({ verdict: { actionability: "maybe" as never } }), "verdict.actionability: must be one of");
    expectInvalid(draft({ verdict: { workType: "refactor" as never } }), "verdict.workType: must be one of");
    expectInvalid(draft({ verdict: { lane: { id: "gpu", confidence: "high", reason: "r" } } }), 'verdict.lane.id: must be a configured lane');
    expectInvalid(
      draft({ implementationBrief: { acceptanceCriteria: [{ criterion: "c", verification: "vibes" as never }] } }),
      "implementationBrief.acceptanceCriteria[0].verification: must be one of",
    );
  });

  it("rejects empty required text", () => {
    expectInvalid(draft({ verdict: { rationale: "   " } }), "verdict.rationale: must not be empty");
    expectInvalid(draft({ verdict: { lane: { id: "", confidence: "high", reason: "r" } } }), "verdict.lane.id: must not be empty");
  });

  it("enforces string and array bounds", () => {
    expectInvalid(draft({ verdict: { summary: "x".repeat(PLAN_LIMITS.summary + 1) } }), "verdict.summary: must be at most 500 characters");
    expectInvalid(
      draft({ implementationBrief: { inScope: Array.from({ length: PLAN_LIMITS.listItems + 1 }, (_, i) => `item ${i}`) } }),
      `implementationBrief.inScope: must have at most ${PLAN_LIMITS.listItems} items`,
    );
    expectInvalid(draft({ mutations: { proposedTitle: "short" } }), "mutations.proposedTitle: must be at least 10 characters");
    expectInvalid(draft({ mutations: { proposedBody: "b".repeat(PLAN_LIMITS.body + 1) } }), "mutations.proposedBody: must be at most");
  });

  it("rejects unknown evidence references wherever they are cited", () => {
    expectInvalid(draft({ verdict: { evidenceRefs: ["repo:src/invented.ts"] } }), 'verdict.evidenceRefs[0]: unknown evidence reference "repo:src/invented.ts"');
    expectInvalid(
      draft({ implementationBrief: { verifiedCurrentBehavior: { statement: "s", evidenceRefs: ["comment:999"] } } }),
      'implementationBrief.verifiedCurrentBehavior.evidenceRefs[0]: unknown evidence reference "comment:999"',
    );
    expectInvalid(
      draft({ implementationBrief: { relevantPaths: [{ ref: "repo:src/guess.ts", change: "modify" }] } }),
      "implementationBrief.relevantPaths[0].ref: unknown evidence reference",
    );
    expectInvalid(
      notReady("backlog", { mutations: { close: { reason: "superseded", rationale: "r", evidenceRefs: ["github:pr:org/repo#99"] } } }),
      "mutations.close.evidenceRefs[0]: unknown evidence reference",
    );
  });

  it("requires the right kind of evidence in typed positions", () => {
    expectInvalid(
      draft({ implementationBrief: { relevantPaths: [{ ref: "comment:101", change: "modify" }] } }),
      'implementationBrief.relevantPaths[0].ref: "comment:101" must be a repository evidence reference',
    );
    expectInvalid(
      notReady("backlog", { relatedWork: [{ ref: "repo:src/auth/login.ts", relation: "related", note: "n" }] }),
      'relatedWork[0].ref: "repo:src/auth/login.ts" must be a related-work evidence reference',
    );
    expectInvalid(
      draft({ implementationBrief: { dependencies: [{ ref: "#7", state: "open", evidenceRef: "comment:101" }] } }),
      'implementationBrief.dependencies[0].evidenceRef: "comment:101" must be a related-work evidence reference',
    );
  });

  it("keeps the label allowlist and leaves status to the verdict", () => {
    expect(validPlan(draft({ mutations: { labelsToAdd: ["priority/p2", "type/feature"], labelsToRemove: ["priority/p1"] } })).mutations.labelsToAdd).toEqual([
      "priority/p2",
      "type/feature",
    ]);
    expectInvalid(draft({ mutations: { labelsToAdd: ["status/ready"] } }), "mutations.labelsToAdd[0]: status is derived from verdict.actionability");
    expectInvalid(draft({ mutations: { labelsToRemove: ["agent/bob"] } }), "must not contain agent/* labels");
    expectInvalid(draft({ mutations: { labelsToAdd: ["type/refactor"] } }), "mutations.labelsToAdd[0]: disallowed label: type/refactor");
  });

  it("rejects a dependency state that contradicts the cited GitHub state", () => {
    expectInvalid(
      draft({ implementationBrief: { dependencies: [{ ref: "#7", state: "closed", evidenceRef: "github:issue:org/repo#7" }] } }),
      '"closed" contradicts the cited evidence (github:issue:org/repo#7 is open)',
    );
    // "unknown" never contradicts; an open dependency does not block readiness
    // (the depends-on gate owns that).
    const plan = validPlan(
      draft({ implementationBrief: { dependencies: [{ ref: "#7", state: "open", evidenceRef: "github:issue:org/repo#7" }, { ref: "#8", state: "unknown", evidenceRef: null }] } }),
    );
    expect(plan.readiness.ready).toBe(true);
  });

  it("requires children when decomposition is required", () => {
    expectInvalid(notReady("backlog", { decomposition: { required: true, reason: "umbrella", childBriefs: [] } }), "decomposition.childBriefs");
  });

  describe("child briefs (dispatch#1066)", () => {
    const fullChild = {
      title: "Add order search to the admin dashboard",
      problem: "Admins cannot search orders from the dashboard.",
      designDecision: "Search lives in a dedicated admin sub-route, not a dashboard widget.",
      verifiedCurrentBehavior: "Dashboard.tsx renders four unrelated legacy widgets; routes.ts has no admin sub-routes.",
      relevantPaths: ["src/admin/Dashboard.tsx", "src/admin/routes.ts"],
      inScope: ["the order search query and results list"],
      outOfScope: ["moving the dashboard to the new design system"],
      dependencies: ["the refund approval queue child"],
      acceptanceCriteria: ["an admin can search orders by id and see the match"],
      tests: ["src/admin/orders-search.test.ts"],
      setupStatus: "needed" as const,
      steps: [
        { kind: "setup" as const, text: "Install dependencies", command: "npm run setup", cwd: ".", origin: "found" as const, evidence: ["package.json:scripts.setup"] },
        { kind: "verify" as const, text: "Run order search tests", command: "npm test -- orders-search", cwd: ".", origin: "found" as const, proves: "an admin can search orders by id", evidence: ["package.json:scripts.test"] },
      ],
    };

    it("round-trips every field of a full child brief", () => {
      const plan = validPlan(
        notReady("backlog", { decomposition: { required: true, reason: "umbrella", childBriefs: [fullChild] } }),
      );
      expect(plan.decomposition.childBriefs).toEqual([fullChild]);
    });

    it("parses an old three-field brief with the new fields defaulted to null/empty", () => {
      // Non-required decomposition: old briefs without setupStatus/steps parse
      // (child readiness applies only when decomposition is required).
      const old = {
        ...notReady("backlog"),
        decomposition: {
          required: false,
          reason: "umbrella",
          childBriefs: [{ title: "Fix redirect after reset", problem: "p", acceptanceCriteria: ["a reset-then-login test passes"] }],
        },
      } as unknown as Record<string, unknown>;
      const plan = validPlan(old);
      expect(plan.decomposition.childBriefs).toEqual([
        {
          title: "Fix redirect after reset",
          problem: "p",
          designDecision: null,
          verifiedCurrentBehavior: null,
          relevantPaths: [],
          inScope: [],
          outOfScope: [],
          dependencies: [],
          acceptanceCriteria: ["a reset-then-login test passes"],
          tests: [],
        },
      ]);
    });

    it("bounds child brief fields with the field path", () => {
      const overList = { ...fullChild, relevantPaths: Array.from({ length: PLAN_LIMITS.listItems + 1 }, (_, i) => `path/${i}.ts`) };
      expectInvalid(
        notReady("backlog", { decomposition: { required: true, reason: "umbrella", childBriefs: [overList] } }),
        `decomposition.childBriefs[0].relevantPaths: must have at most ${PLAN_LIMITS.listItems} items`,
      );
      const overText = { ...fullChild, designDecision: "x".repeat(PLAN_LIMITS.text + 1) };
      expectInvalid(
        notReady("backlog", { decomposition: { required: true, reason: "umbrella", childBriefs: [overText] } }),
        `decomposition.childBriefs[0].designDecision: must be at most ${PLAN_LIMITS.text} characters`,
      );
    });
  });

  describe("setup/verify steps (#1992)", () => {
    const steps = [
      { kind: "setup" as const, text: "Install dependencies", command: "npm run setup", cwd: ".", origin: "found" as const, evidence: ["package.json:scripts.setup"] },
      { kind: "setup" as const, text: "Copy .env.example to .env", manual: true, proves: "the environment is configured from the example file", evidence: ["repo:src/auth/login.ts"] },
      { kind: "verify" as const, text: "Run login tests", command: "npm test -- login", cwd: ".", origin: "found" as const, proves: "a reset-then-login lands on the return URL", evidence: ["package.json:scripts.test"] },
    ];
    const verifyOnly = [
      { kind: "verify" as const, text: "Run login tests", command: "npm test -- login", cwd: ".", origin: "found" as const, proves: "a reset-then-login lands on the return URL" },
    ];

    it("preserves grounded setup/verify steps in order", () => {
      const plan = validPlan(draft({ implementationBrief: { steps } }));
      expect(plan.implementationBrief?.steps).toEqual(steps);
      expect(plan.readiness.ready).toBe(true);
      expect(formatPlanStep(steps[0], 0)).toContain("npm run setup (in .)");
      expect(formatPlanStep(steps[0], 0)).toContain("[found in source]");
      expect(formatPlanStep(steps[2], 2)).toContain("(proves: a reset-then-login lands on the return URL)");
    });

    it("parses old step shapes on non-ready plans", () => {
      const plan = validPlan(
        notReady("backlog", {
          implementationBrief: {
            steps: [
              { kind: "setup" as const, text: "npm ci", evidence: ["package.json:scripts.test"] },
              { kind: "verify" as const, text: "npm test -- login", evidence: ["package.json:scripts.test"] },
            ],
          },
        }),
      );
      expect(plan.readiness.ready).toBe(false);
      expect(plan.implementationBrief?.steps).toHaveLength(2);
    });

    it("rejects a ready verify step with no evidence, but still renders it as unconfirmed without grounding", () => {
      const ungrounded = [{ kind: "verify" as const, text: "Run login tests", manual: true, proves: "the redirect honours the saved return URL" }];
      expectInvalid(draft({ implementationBrief: { setupStatus: "not_needed", steps: ungrounded } }), "implementationBrief.steps[0].evidence: a step must cite evidence");
      expect(setupVerificationSections(ungrounded)).toEqual([
        { heading: "Verification", lines: ["1. Run login tests — manual procedure (proves: the redirect honours the saved return URL) (evidence not confirmed)"] },
      ]);
      expect(formatPlanStep(steps[0], 0)).toContain("(evidence: package.json:scripts.setup)");
    });

    it("rejects a ready verify step whose command is not grounded in its pinned citation", () => {
      const invented = [
        { kind: "setup" as const, text: "Install dependencies", command: "npm run setup", cwd: ".", origin: "found" as const, evidence: ["package.json:scripts.setup"] },
        { kind: "verify" as const, text: "Run invented tests", command: "npm run nonexistent", cwd: ".", origin: "found" as const, proves: "the redirect honours the saved return URL", evidence: ["package.json:scripts.test"] },
      ];
      expectInvalid(draft({ implementationBrief: { steps: invented } }), "implementationBrief.steps[1].evidence: a verify step must be grounded");
    });

    it("rejects a ready setup step with no evidence", () => {
      const noEvidenceSetup = [
        { kind: "setup" as const, text: "Install dependencies", command: "npm ci", cwd: ".", origin: "found" as const },
        { kind: "verify" as const, text: "Run login tests", command: "npm test -- login", cwd: ".", origin: "found" as const, proves: "a reset-then-login lands on the return URL", evidence: ["package.json:scripts.test"] },
      ];
      expectInvalid(draft({ implementationBrief: { steps: noEvidenceSetup } }), "implementationBrief.steps[0].evidence: a step must cite evidence");
    });

    it("applies child grounding for a non-ready decomposition, not just ready plans", () => {
      const child = {
        title: "Fix redirect after reset",
        problem: "p",
        designDecision: "Search lives in a dedicated admin sub-route.",
        verifiedCurrentBehavior: "Dashboard.tsx renders four legacy widgets.",
        relevantPaths: ["src/admin/Dashboard.tsx"],
        inScope: ["the order search query"],
        outOfScope: ["moving the dashboard"],
        dependencies: [],
        acceptanceCriteria: ["an admin can search orders by id"],
        tests: ["src/admin/orders-search.test.ts"],
        setupStatus: "not_needed" as const,
        steps: [{ kind: "verify" as const, text: "Run login tests", manual: true, proves: "the redirect honours the saved return URL" }],
      };
      expectInvalid(
        notReady("needs_info", { decomposition: { required: true, reason: "umbrella", childBriefs: [child] } }),
        "decomposition.childBriefs[0].steps[0].evidence: a step must cite evidence",
      );
      const groundedChild = {
        ...child,
        steps: [
          {
            kind: "verify" as const,
            text: "Run login tests",
            command: "npm run nonexistent",
            origin: "found" as const,
            proves: "the redirect honours the saved return URL",
            evidence: ["package.json:scripts.test"],
          },
        ],
      };
      expectInvalid(
        notReady("backlog", { decomposition: { required: true, reason: "umbrella", childBriefs: [groundedChild] } }),
        "decomposition.childBriefs[0].steps[0].evidence: a verify step must be grounded",
      );
    });

    it("rejects a ready setup step citing unconfirmed evidence, and an ungrounded setup command even with confirmed evidence", () => {
      const setup = (evidence: string[], command = "npm ci") => [
        { kind: "setup" as const, text: "Install dependencies", command, cwd: ".", origin: "found" as const, evidence },
        { kind: "verify" as const, text: "Run login tests", command: "npm test -- login", cwd: ".", origin: "found" as const, proves: "a reset-then-login lands on the return URL", evidence: ["package.json:scripts.test"] },
      ];
      expectInvalid(draft({ implementationBrief: { steps: setup(["repo:does-not-exist"]) } }), "implementationBrief.steps[0].evidence: every cited evidence entry must be confirmed");
      expectInvalid(draft({ implementationBrief: { steps: setup(["package.json:scripts.missing"]) } }), "implementationBrief.steps[0].evidence: every cited evidence entry must be confirmed");
      // A confirmed citation that does not support the command no longer
      // satisfies readiness: `npm ci` is a runner builtin, never a script
      // invocation, so `package.json:scripts.test` cannot ground it — the
      // renderer would withhold the command from a brief marked ready.
      expectInvalid(draft({ implementationBrief: { steps: setup(["package.json:scripts.test"]) } }), "implementationBrief.steps[0].evidence: a setup step must be grounded");
      // A setup command a cited script actually invokes stays ready.
      expect(validPlan(draft({ implementationBrief: { steps: setup(["package.json:scripts.setup"], "npm run setup") } })).readiness.ready).toBe(true);
    });

    it("renders the implementation steps section with criteria, status line and steps", () => {
      const brief = {
        problem: "p",
        verifiedCurrentBehavior: { statement: "s", evidenceRefs: [] },
        relevantPaths: [],
        filesToCreate: [],
        invariants: [],
        inScope: ["x"],
        outOfScope: [],
        dependencies: [],
        acceptanceCriteria: [
          { criterion: "tests pass", verification: "automated_test" as const },
          { criterion: "lint is clean", verification: "command" as const, command: "npm run lint", cwd: "apps/web" },
        ],
        tests: [],
        setupStatus: "needed" as const,
        steps: [
          { kind: "setup" as const, text: "Install dependencies", command: "npm ci", origin: "found" as const },
          { kind: "verify" as const, text: "Run the suite", manual: true, proves: "the suite passes" },
        ],
      };
      const section = renderImplementationStepsSection(brief);
      expect(section).toContain("## Acceptance criteria");
      expect(section).toContain("- [ ] tests pass");
      // Without a grounding index the criterion command is withheld, not
      // presented as a verification instruction.
      expect(section).toContain("- [ ] lint is clean (evidence not confirmed)");
      expect(section).not.toContain("`npm run lint`");
      expect(section).toContain("## Setup");
      // The setup step carries a command but no evidence, so it is
      // unconfirmed: like a command criterion, its literal command is
      // withheld rather than published as a runnable instruction.
      expect(section).not.toContain("npm ci");
      expect(section).toContain("Install dependencies");
      expect(section).toContain("(evidence not confirmed)");
      expect(section).toContain("## Verification");
      expect(section).toContain("manual procedure");
      // "needed" carries no status line; not_needed and unknown do.
      expect(section).not.toContain("## Setup status");
      expect(renderImplementationStepsSection({ ...brief, setupStatus: "not_needed" })).toContain("No setup required.");
      expect(renderImplementationStepsSection({ ...brief, setupStatus: "unknown" })).toContain("Setup unknown");
      // A brief without any #1992 field renders nothing (historical plans).
      expect(renderImplementationStepsSection({ ...brief, setupStatus: undefined, steps: undefined })).toBe("");
    });

    it("renders a criterion command only when a grounding index confirms it", () => {
      const brief = {
        problem: "p",
        verifiedCurrentBehavior: { statement: "s", evidenceRefs: [] },
        relevantPaths: [],
        filesToCreate: [],
        invariants: [],
        inScope: ["x"],
        outOfScope: [],
        dependencies: [],
        acceptanceCriteria: [
          { criterion: "lint is clean", verification: "command" as const, command: "npm run lint", cwd: "apps/web" },
          { criterion: "invented check passes", verification: "command" as const, command: "npm run nonexistent" },
        ],
        tests: [],
        setupStatus: "needed" as const,
        steps: [{ kind: "verify" as const, text: "Run the suite", manual: true, proves: "the suite passes" }],
      };
      const catalog = buildEvidenceCatalog(
        snapshot({
          sources: [{ path: "package.json", provenance: "repository", via: "read", ref: "abc123def4567890" }],
        }),
        collectPinnedReadContent("abc123def4567890", [
          { path: "package.json", ref: "abc123def4567890", content: '{"scripts": {"lint": "eslint ."}}', startLine: 1, endLine: 1 },
        ]),
      );
      const section = renderImplementationStepsSection(brief, buildStepGrounding(catalog));
      expect(section).toContain("- [ ] lint is clean — `npm run lint` (in `apps/web`)");
      expect(section).toContain("- [ ] invented check passes (evidence not confirmed)");
      expect(section).not.toContain("`npm run nonexistent`");
    });

    it("withholds the command and the origin tag on an unconfirmed step", () => {
      const step = {
        kind: "verify" as const,
        text: "Run the suite",
        command: "npm run nonexistent",
        origin: "found" as const,
        proves: "the suite passes",
        evidence: ["README.md"],
      };
      const unconfirmed = formatPlanStep(step, 0, new Set(["package.json"]));
      expect(unconfirmed).toContain("(evidence not confirmed)");
      expect(unconfirmed).not.toContain("[found in source]");
      expect(unconfirmed).not.toContain("npm run nonexistent");
      const confirmed = formatPlanStep({ ...step, evidence: ["package.json"] }, 0, new Set(["package.json"]));
      expect(confirmed).toContain("[found in source]");
      expect(confirmed).toContain("npm run nonexistent");
      // Without any grounding at all, a command-backed step with no evidence
      // is unconfirmed too: its command stays withheld.
      const noEvidence = formatPlanStep({ ...step, evidence: [] }, 0);
      expect(noEvidence).toContain("(evidence not confirmed)");
      expect(noEvidence).not.toContain("npm run nonexistent");
    });

    it("does not let an unconfirmed command ride along in step text or proves", () => {
      const step = {
        kind: "verify" as const,
        text: "npm run nonexistent",
        command: "npm run nonexistent",
        origin: "found" as const,
        proves: "run `npm run nonexistent` to prove it",
        evidence: ["README.md"],
      };
      const unconfirmed = formatPlanStep(step, 0, new Set(["package.json"]));
      expect(unconfirmed).toContain("(evidence not confirmed)");
      expect(unconfirmed).not.toContain("npm run nonexistent");
      expect(unconfirmed).toContain("Unconfirmed step");
      const embedded = formatPlanStep({ ...step, text: "Run npm run nonexistent first" }, 0, new Set(["package.json"]));
      expect(embedded).not.toContain("npm run nonexistent");
      expect(embedded).toContain("Run first");
      const otherCommand = formatPlanStep(
        { ...step, text: "Run npm run other", command: "npm test", evidence: ["README.md"] },
        0,
        new Set(["package.json"]),
      );
      expect(otherCommand).not.toContain("npm run other");
      expect(otherCommand).toContain("Unconfirmed step");
      const substituted = formatPlanStep(
        { ...step, text: "npm test $(rm -rf build)", command: "npm test", proves: "rm -rf build", evidence: ["README.md"] },
        0,
        new Set(["package.json"]),
      );
      expect(substituted).not.toContain("rm -rf build");
      expect(substituted).toContain("Unconfirmed step");
      expect(substituted).not.toContain("(proves:");
      const verbLed = formatPlanStep(
        { ...step, text: "Run rm -rf build", command: "npm test", proves: "Run rm -rf build", evidence: ["README.md"] },
        0,
        new Set(["package.json"]),
      );
      expect(verbLed).not.toContain("rm -rf build");
      expect(verbLed).toContain("Unconfirmed step");
    });

    it("withholds the origin tag on a \"run\" step: citation evidence never claims an execution", () => {
      const step = {
        kind: "verify" as const,
        text: "Run the suite",
        command: "npm test",
        origin: "run" as const,
        proves: "the suite passes",
        evidence: ["package.json"],
      };
      const rendered = formatPlanStep(step, 0, new Set(["package.json"]));
      expect(rendered).toContain("(evidence: package.json)");
      expect(rendered).not.toContain("[run]");
      expect(rendered).not.toContain("[found in source]");
    });

    it("rejects a ready plan without steps, and a setupStatus/steps mismatch", () => {
      expectInvalid(draft({ implementationBrief: { steps: undefined, setupStatus: "needed" } }), "implementationBrief.steps: at least one verify step is required");
      expectInvalid(draft({ implementationBrief: { steps: verifyOnly, setupStatus: "needed" } }), 'setupStatus "needed" requires at least one setup step');
      expectInvalid(draft({ implementationBrief: { steps, setupStatus: "not_needed" } }), 'setupStatus "not_needed" forbids setup steps');
      expectInvalid(draft({ implementationBrief: { steps, setupStatus: "unknown" } }), 'setupStatus "unknown" forbids setup steps');
    });

    it("rejects command verify steps without origin/proves and text-only verify steps", () => {
      expectInvalid(draft({ implementationBrief: { steps: [{ kind: "verify", text: "tests pass" }] } }), "implementationBrief.steps[0].command");
      expectInvalid(draft({ implementationBrief: { steps: [{ kind: "verify", text: "Run tests", command: "npm test" }] } }), "implementationBrief.steps[0].proves");
      expectInvalid(draft({ implementationBrief: { steps: [{ kind: "verify", text: "Run tests", command: "npm test", proves: "login works" }] } }), "implementationBrief.steps[0].origin");
      expectInvalid(draft({ implementationBrief: { steps: [{ kind: "verify", text: "Run tests", command: "tests pass", proves: "login works", origin: "found" }] } }), "is generic, not a literal command");
    });

    it("rejects text-only setup steps, even with setupStatus needed and a valid verify", () => {
      const textOnly = { kind: "setup" as const, text: "Copy .env.example to .env", evidence: [".env.example"] };
      expectInvalid(draft({ implementationBrief: { steps: [textOnly] } }), "implementationBrief.steps[0].command: a setup step must carry a literal command or be manual with proves");
      expectInvalid(draft({ implementationBrief: { steps: [textOnly, ...verifyOnly], setupStatus: "needed" } }), "implementationBrief.steps[0].command: a setup step must carry a literal command or be manual with proves");
    });

    it("rejects manual setup without proves, command setup without origin, and generic-command setup", () => {
      expectInvalid(draft({ implementationBrief: { steps: [{ kind: "setup", text: "Copy .env.example to .env", manual: true }, ...verifyOnly] } }), "implementationBrief.steps[0].proves");
      expectInvalid(draft({ implementationBrief: { steps: [{ kind: "setup", text: "Install dependencies", command: "npm ci" }, ...verifyOnly] } }), "implementationBrief.steps[0].origin");
      expectInvalid(draft({ implementationBrief: { steps: [{ kind: "setup", text: "Run tests", command: "tests pass", origin: "found" }, ...verifyOnly] } }), "is generic, not a literal command");
    });

    it("requires a literal command on command criteria and rejects generic phrases", () => {
      expectInvalid(draft({ implementationBrief: { acceptanceCriteria: [{ criterion: "login works", verification: "command" }] } }), "acceptanceCriteria[0].command: a command verification must carry a literal command");
      expectInvalid(draft({ implementationBrief: { acceptanceCriteria: [{ criterion: "login works", verification: "command", command: "tests pass" }] } }), "is generic, not a literal command");
      expect(
        validPlan(draft({ implementationBrief: { acceptanceCriteria: [{ criterion: "login works", verification: "command", command: "npm test", cwd: "." }] } })).readiness.ready,
      ).toBe(true);
    });

    it("rejects a ready command criterion whose command is not confirmed against pinned content", () => {
      // The default catalog pins only package.json's `test` script.
      expectInvalid(
        draft({ implementationBrief: { acceptanceCriteria: [{ criterion: "lint is clean", verification: "command", command: "npm run nonexistent" }] } }),
        "acceptanceCriteria[0].command: \"npm run nonexistent\" is not confirmed against pinned repository content",
      );
      expectInvalid(
        draft({ implementationBrief: { acceptanceCriteria: [{ criterion: "tests and cleanup", verification: "command", command: "npm test && rm -rf build" }] } }),
        "acceptanceCriteria[0].command: \"npm test && rm -rf build\" is not confirmed against pinned repository content",
      );
      expect(
        validPlan(draft({ implementationBrief: { acceptanceCriteria: [{ criterion: "tests pass", verification: "command", command: "npm test" }] } })).readiness.ready,
      ).toBe(true);
    });

    it("rejects absolute or escaping cwd values", () => {
      expectInvalid(draft({ implementationBrief: { steps: [{ ...verifyOnly[0], cwd: "/abs" }] } }), "must be a non-empty relative path");
      expectInvalid(draft({ implementationBrief: { steps: [{ ...verifyOnly[0], cwd: "../escape" }] } }), "must be a non-empty relative path");
    });

    it("rejects empty text, bad kinds and non-string evidence", () => {
      expectInvalid(draft({ implementationBrief: { steps: [{ kind: "setup", text: "  " }] } }), "implementationBrief.steps[0].text: must not be empty");
      expectInvalid(draft({ implementationBrief: { steps: [{ kind: "run", text: "npm test" }] as never } }), "implementationBrief.steps[0].kind: must be one of setup|verify");
      expectInvalid(draft({ implementationBrief: { steps: [{ kind: "setup", text: "npm ci", evidence: [42] }] as never } }), "implementationBrief.steps[0].evidence[0]: must be a string");
    });

    it("bounds steps at five per kind", () => {
      const tooManySetup = Array.from({ length: 6 }, (_, i) => ({ kind: "setup" as const, text: `setup ${i}` }));
      expectInvalid(draft({ implementationBrief: { steps: tooManySetup } }), "at most 5 setup steps");
      const tooManyVerify = Array.from({ length: 6 }, (_, i) => ({ kind: "verify" as const, text: `verify ${i}` }));
      expectInvalid(draft({ implementationBrief: { steps: tooManyVerify } }), "at most 5 verify steps");
    });

    it("parses child brief steps and defaults them to undefined", () => {
      const child = {
        title: "Add order search to the admin dashboard",
        problem: "Admins cannot search orders from the dashboard.",
        designDecision: "Search lives in a dedicated admin sub-route.",
        verifiedCurrentBehavior: "Dashboard.tsx renders four legacy widgets.",
        relevantPaths: ["src/admin/Dashboard.tsx"],
        inScope: ["the order search query"],
        outOfScope: ["moving the dashboard"],
        dependencies: [],
        acceptanceCriteria: ["an admin can search orders by id"],
        tests: ["src/admin/orders-search.test.ts"],
        setupStatus: "needed" as const,
        steps,
      };
      const plan = validPlan(notReady("backlog", { decomposition: { required: true, reason: "umbrella", childBriefs: [child] } }));
      expect(plan.decomposition.childBriefs[0].setupStatus).toBe("needed");
      expect(plan.decomposition.childBriefs[0].steps).toEqual(steps);
    });

    it("rejects a required child without its own setupStatus/steps", () => {
      const child = {
        title: "Add order search to the admin dashboard",
        problem: "Admins cannot search orders from the dashboard.",
        designDecision: "Search lives in a dedicated admin sub-route.",
        verifiedCurrentBehavior: "Dashboard.tsx renders four legacy widgets.",
        relevantPaths: ["src/admin/Dashboard.tsx"],
        inScope: ["the order search query"],
        outOfScope: ["moving the dashboard"],
        dependencies: [],
        acceptanceCriteria: ["an admin can search orders by id"],
        tests: ["src/admin/orders-search.test.ts"],
      };
      expectInvalid(
        notReady("backlog", { decomposition: { required: true, reason: "umbrella", childBriefs: [child] } }),
        "decomposition.childBriefs[0].setupStatus",
      );
      expectInvalid(
        notReady("backlog", { decomposition: { required: true, reason: "umbrella", childBriefs: [{ ...child, setupStatus: "not_needed" }] } }),
        "decomposition.childBriefs[0].steps: at least one verify step is required",
      );
    });

    it("rejects a required child whose setup step is text-only", () => {
      const child = {
        title: "Add order search to the admin dashboard",
        problem: "Admins cannot search orders from the dashboard.",
        designDecision: "Search lives in a dedicated admin sub-route.",
        verifiedCurrentBehavior: "Dashboard.tsx renders four legacy widgets.",
        relevantPaths: ["src/admin/Dashboard.tsx"],
        inScope: ["the order search query"],
        outOfScope: ["moving the dashboard"],
        dependencies: [],
        acceptanceCriteria: ["an admin can search orders by id"],
        tests: ["src/admin/orders-search.test.ts"],
        setupStatus: "needed" as const,
        steps: [
          { kind: "setup" as const, text: "Install dependencies", evidence: ["package.json:scripts.test"] },
          { kind: "verify" as const, text: "Run order search tests", command: "npm test -- orders-search", origin: "found" as const, proves: "an admin can search orders by id" },
        ],
      };
      expectInvalid(
        notReady("backlog", { decomposition: { required: true, reason: "umbrella", childBriefs: [child] } }),
        "decomposition.childBriefs[0].steps[0].command: a setup step must carry a literal command or be manual with proves",
      );
    });
  });

  describe("close decisions", () => {
    const done = (patch: DraftPatch = {}) =>
      draft({
        ...patch,
        verdict: { actionability: "already_done", lane: { id: "backlog", confidence: "high", reason: "done" }, ...patch.verdict },
        implementationBrief: null,
      });

    it("requires already_done to carry an already_done close", () => {
      expectInvalid(done(), 'an already_done verdict requires a close with reason "already_done"');
    });

    it("accepts already_done backed by pinned repository evidence, with related work as corroboration", () => {
      for (const refs of [["repo:src/auth/login.ts"], ["repo:src/auth/login.ts", "github:pr:org/repo#12", "comment:101"]]) {
        const plan = validPlan(
          done({ mutations: { close: { reason: "already_done", rationale: "fixed by #12", evidenceRefs: refs, criteria: GROUNDED } } }),
          groundedCatalog(),
        );
        expect(plan.mutations.status).toBe("status/done");
        expect(plan.readiness.ready).toBe(false);
        expect(plan.mutations.close?.criteria).toEqual(GROUNDED);
        expect(plan.citations.map((c) => c.id)).toContain("repo:src/auth/login.ts");
      }
    });

    describe("grounding in this issue's acceptance (dispatch#1099)", () => {
      const close = (criteria: typeof GROUNDED, evidenceRefs = ["repo:src/auth/login.ts"]) =>
        done({ mutations: { close: { reason: "already_done", rationale: "r", evidenceRefs, criteria } } });

      it("rejects a close that grounds no criterion, even on pinned repository evidence", () => {
        expectInvalid(close([]), "already_done must ground every acceptance criterion", groundedCatalog());
      });

      it("rejects an excerpt that is not verbatim in the file as read", () => {
        expectInvalid(
          close([{ ...GROUNDED[0], excerpt: "redirect keeps the returnTo URL" }]),
          "mutations.close.criteria[0].excerpt: not found verbatim in src/auth/login.ts",
          groundedCatalog(),
        );
      });

      it("accepts an excerpt re-wrapped across lines: whitespace is normalised, nothing else", () => {
        validPlan(close([{ ...GROUNDED[0], excerpt: "redirectAfterLogin(session: Session) {\n    return session.returnTo" }]), groundedCatalog());
        expectInvalid(close([{ ...GROUNDED[0], excerpt: 'RETURN session.returnTo ?? "/";' }]), "not found verbatim", groundedCatalog());
      });

      it("rejects criteria cited on a path whose content was not captured at the pinned head", () => {
        expectInvalid(close(GROUNDED), "is not available to check the excerpt against", catalog());
        expectInvalid(
          close([{ ...GROUNDED[0], evidenceRef: "repo:src/auth/session.ts" }]),
          "the content of src/auth/session.ts as read at the pinned head is not available",
          groundedCatalog(),
        );
      });

      it("rejects a criterion evidenced by a non-repository citation", () => {
        expectInvalid(close([{ ...GROUNDED[0], evidenceRef: "github:pr:org/repo#12" }]), 'must be a repository evidence reference', groundedCatalog());
      });

      it("requires every acceptance criterion the issue lists", () => {
        const body = "## Acceptance criteria\n\n- [ ] Login redirects to the saved return URL.\n- [ ] A reset-then-login test covers it.";
        const cat = groundedCatalog({ issue: { ...snapshot().issue, body } });
        const errors = expectInvalid(close(GROUNDED), 'not grounded: "A reset-then-login test covers it."', cat);
        expect(errors.join("\n")).not.toContain("Login redirects to the saved return URL");
      });

      it("requires one grounded citation among the issue's expected files", () => {
        const body = "## Expected files\n\n`src/auth/session.ts`\n`src/auth/login.test.ts`";
        expectInvalid(
          close(GROUNDED),
          "the issue names expected files (src/auth/session.ts, src/auth/login.test.ts); at least one grounded citation must be one of them",
          groundedCatalog({ issue: { ...snapshot().issue, body } }),
        );
        const named = "## Expected files\n\n`src/auth/login.ts`";
        validPlan(close(GROUNDED), groundedCatalog({ issue: { ...snapshot().issue, body: named } }));
      });
    });

    it("refuses to close on the issue itself or automation comments", () => {
      expectInvalid(
        done({ mutations: { close: { reason: "already_done", rationale: "r", evidenceRefs: ["issue", "comment:102"] } } }),
        "already_done must cite pinned repository evidence",
      );
    });

    it("refuses to close on merged work or a human comment without current-revision evidence (dispatch#1063)", () => {
      for (const ref of ["github:pr:org/repo#12", "comment:101"]) {
        expectInvalid(
          done({ mutations: { close: { reason: "already_done", rationale: "fixed by #12", evidenceRefs: [ref] } } }),
          "related work or a human comment may corroborate but cannot close an issue alone",
        );
      }
    });

    it("refuses to close below high confidence (dispatch#1063)", () => {
      for (const confidence of ["medium", "low"] as const) {
        expectInvalid(
          done({
            verdict: { confidence },
            mutations: { close: { reason: "already_done", rationale: "r", evidenceRefs: ["repo:src/auth/login.ts"] } },
          }),
          "requires high confidence",
        );
      }
    });

    it("refuses to close on unpinned repository reads", () => {
      expectInvalid(
        done({ mutations: { close: { reason: "already_done", rationale: "r", evidenceRefs: ["repo:src/auth/login.ts"] } } }),
        "already_done must cite",
        catalog({ headSha: null, pinnedRef: null }),
      );
    });

    it("refuses already_done with a material uncertainty", () => {
      expectInvalid(
        done({
          verdict: { uncertainties: [{ kind: "unverified_premise", question: "Is #12 deployed?", material: true }] },
          mutations: { close: { reason: "already_done", rationale: "r", evidenceRefs: ["repo:src/auth/login.ts", "github:pr:org/repo#12"] } },
        }),
        "already_done cannot carry a material uncertainty",
      );
    });

    it("keeps already_done close reasons tied to the already_done verdict", () => {
      expectInvalid(
        notReady("backlog", { mutations: { close: { reason: "already_done", rationale: "r", evidenceRefs: ["github:pr:org/repo#12"] } } }),
        'requires verdict.actionability "already_done"',
      );
    });

    it("records duplicate/superseded as a recommendation tied to related work", () => {
      expectInvalid(
        notReady("backlog", { mutations: { close: { reason: "duplicate", rationale: "r", evidenceRefs: ["github:issue:org/repo#7"] } } }),
        'must cite a relatedWork entry with relation "duplicate_of"',
      );
      const plan = validPlan(
        notReady("backlog", {
          mutations: { close: { reason: "duplicate", rationale: "same as #7", evidenceRefs: ["github:issue:org/repo#7"] } },
          relatedWork: [{ ref: "github:issue:org/repo#7", relation: "duplicate_of", note: "same bug" }],
        }),
      );
      expect(plan.mutations.close?.reason).toBe("duplicate");
      expect(plan.mutations.status).toBe("status/backlog");
    });
  });
});

describe("toGroomerOutput (legacy compatibility view)", () => {
  it("maps a ready plan and clears every stale status label", () => {
    const output = toGroomerOutput(validPlan(readyDraft()), ["status/backlog", "status/blocked", "priority/p1"]);
    expect(output).toMatchObject({
      actionability: "ready",
      confidence: "high",
      labelsToAdd: ["type/bug", "status/ready"],
      labelsToRemove: ["status/backlog", "status/blocked"],
      lane: { id: "local", confidence: "high", reason: "bounded bug fix" },
      nextGroomingAction: "promote_to_ready",
    });
  });

  it("carries the rationale into the reason field for each non-ready verdict", () => {
    expect(toGroomerOutput(validPlan(notReady("blocked")), [])).toMatchObject({
      blockedReason: readyDraft().verdict.rationale,
      nextGroomingAction: "mark_blocked",
      labelsToAdd: ["type/bug", "status/blocked"],
    });
    expect(toGroomerOutput(validPlan(notReady("needs_info")), [])).toMatchObject({
      needsInfoReason: `human_question(product_decision): ${readyDraft().verdict.rationale}`,
      nextGroomingAction: "mark_needs_info",
    });
    expect(toGroomerOutput(validPlan(notReady("backlog")), [])).toMatchObject({ notReadyReason: expect.any(String), nextGroomingAction: "mark_not_ready" });
  });

  it("maps escalation readiness to the escalate action", () => {
    const plan = validPlan(
      draft({ verdict: { workType: "design", lane: { id: "frontier", confidence: "high", reason: "r" } }, implementationBrief: null }),
    );
    expect(toGroomerOutput(plan, []).nextGroomingAction).toBe("escalate");
  });

  it("never touches in-progress or in-review status labels", () => {
    for (const status of ["status/in-progress", "status/in-review"]) {
      const output = toGroomerOutput(validPlan(notReady("blocked")), [status, "priority/p1"]);
      expect(output.labelsToAdd).toEqual(["type/bug"]);
      expect(output.labelsToRemove).toEqual([]);
    }
  });

  it("only removes grooming-owned statuses", () => {
    const output = toGroomerOutput(validPlan(readyDraft()), ["status/backlog", "status/done"]);
    expect(output.labelsToRemove).toEqual(["status/backlog", "status/done"]);
  });

  it("omits null text mutations", () => {
    const output = toGroomerOutput(validPlan(readyDraft()), []);
    expect(output).not.toHaveProperty("githubComment");
    expect(output).not.toHaveProperty("proposedTitle");
    expect(output).not.toHaveProperty("proposedBody");
  });
});

describe("needs_info gap classification (dispatch#1452)", () => {
  const HUMAN_GAP = {
    kind: "product_decision" as const,
    question: "Where should the documentation link live?",
    whyToolsCannotAnswer: "No destination exists in the repository; it is a maintainer choice.",
  };

  function gapFacts(patch: Partial<import("./investigation-gap").InvestigationGapFacts> = {}) {
    return {
      explorationRan: true,
      toolFailures: [] as string[],
      truncatedReads: [] as string[],
      budgetExhausted: false,
      roundsExhausted: false,
      aborted: false,
      unavailable: false,
      ...patch,
    };
  }

  it("rejects a needs_info verdict with no info gap", () => {
    expectInvalid(notReady("needs_info", { verdict: { infoGap: null } }), "verdict.infoGap");
  });

  it("rejects an info gap on a verdict that is not needs_info", () => {
    expectInvalid(notReady("backlog", { verdict: { infoGap: HUMAN_GAP } }), "only a needs_info verdict carries an info gap");
    expectInvalid(draft({ verdict: { infoGap: HUMAN_GAP } }), "only a needs_info verdict carries an info gap");
  });

  it("keeps a concrete human question a human question when the exploration was clean", () => {
    const plan = validateGroomingPlan(notReady("needs_info", { verdict: { infoGap: HUMAN_GAP } }), {
      catalog: catalog(),
      investigation: gapFacts(),
    }).plan!;
    expect(plan.readiness.gapClass).toBe("human_question");
    expect(plan.readiness.reasons).toEqual([
      "verdict is needs_info",
      "awaiting human (product_decision): Where should the documentation link live?",
    ]);
  });

  it("overrides a human question when the run's tool calls failed", () => {
    const plan = validateGroomingPlan(notReady("needs_info", { verdict: { infoGap: HUMAN_GAP } }), {
      catalog: catalog(),
      investigation: gapFacts({ toolFailures: ["search_code"], truncatedReads: ["src/auth/login.ts"] }),
    }).plan!;
    expect(plan.readiness.gapClass).toBe("investigation_incomplete");
    expect(plan.readiness.reasons[1]).toContain("investigation incomplete");
    expect(plan.readiness.reasons[1]).toContain("tool_failure:search_code");
    expect(plan.readiness.reasons[1]).toContain("truncated_read:src/auth/login.ts");
  });

  it("keeps the model's own investigation_incomplete even with clean facts", () => {
    const plan = validateGroomingPlan(
      notReady("needs_info", {
        verdict: {
          infoGap: {
            kind: "investigation_incomplete",
            question: "Which code path raises the timeout?",
            whyToolsCannotAnswer: "The read of the worker entry point was cut off before the call site.",
          },
        },
      }),
      { catalog: catalog(), investigation: gapFacts() },
    ).plan!;
    expect(plan.readiness.gapClass).toBe("investigation_incomplete");
  });

  it("persists the declared gap on the plan, not just the resolution", () => {
    const plan = validateGroomingPlan(notReady("needs_info", { verdict: { infoGap: HUMAN_GAP } }), {
      catalog: catalog(),
    }).plan!;
    expect(plan.verdict.infoGap).toEqual(HUMAN_GAP);
  });

  it("maps an incomplete investigation to mark_not_ready with a machine-prefixed notReadyReason (#1557)", () => {
    for (const facts of [
      gapFacts({ truncatedReads: ["src/auth/login.ts"], budgetExhausted: true }),
      gapFacts({ toolFailures: ["search_code"] }),
    ]) {
      const incomplete = validateGroomingPlan(notReady("needs_info", { verdict: { infoGap: HUMAN_GAP } }), {
        catalog: catalog(),
        investigation: facts,
      }).plan!;
      const output = toGroomerOutput(incomplete, []);
      expect(output.nextGroomingAction).toBe("mark_not_ready");
      expect(output.notReadyReason).toBe(`investigation_incomplete: ${readyDraft().verdict.rationale}`);
      expect(output.needsInfoReason).toBeUndefined();
      // #1557: the output never presents an incomplete investigation as a
      // needs-info question — the disposition is the not-ready backlog one.
      expect(output.actionability).toBe("backlog");
    }
  });

  it("posts no comment for an incomplete investigation and keeps the human question's (#1557)", () => {
    // A comment on an incomplete investigation would ask a human to do the
    // investigation Dispatch owes itself, so the run carries none for it.
    const incomplete = validateGroomingPlan(
      notReady("needs_info", {
        verdict: { infoGap: HUMAN_GAP },
        mutations: { githubComment: "Which page should this link to?" },
      }),
      { catalog: catalog(), investigation: gapFacts({ toolFailures: ["search_code"] }) },
    ).plan!;
    const incompleteOutput = toGroomerOutput(incomplete, []);
    expect(incompleteOutput.githubComment).toBeUndefined();

    const human = validateGroomingPlan(
      notReady("needs_info", {
        verdict: { infoGap: HUMAN_GAP },
        mutations: { githubComment: "Which page should this link to?" },
      }),
      { catalog: catalog(), investigation: gapFacts() },
    ).plan!;
    const humanOutput = toGroomerOutput(human, []);
    expect(humanOutput.actionability).toBe("needs_info");
    expect(humanOutput.githubComment).toBe("Which page should this link to?");
  });

  it("maps a human question to mark_needs_info with a machine-prefixed needsInfoReason", () => {
    const human = validateGroomingPlan(notReady("needs_info", { verdict: { infoGap: HUMAN_GAP } }), {
      catalog: catalog(),
    }).plan!;
    const output = toGroomerOutput(human, []);
    expect(output.nextGroomingAction).toBe("mark_needs_info");
    expect(output.needsInfoReason).toBe(`human_question(product_decision): ${readyDraft().verdict.rationale}`);
    expect(output.notReadyReason).toBeUndefined();
  });

  it("an incomplete investigation stays non-claimable and never becomes ready", () => {
    const plan = validateGroomingPlan(
      notReady("needs_info", {
        verdict: { infoGap: HUMAN_GAP, lane: { id: "local", confidence: "high", reason: "looks ready" } },
      }),
      { catalog: catalog(), investigation: gapFacts({ budgetExhausted: true }) },
    ).plan!;
    // The invariant still forces a non-ready verdict out of the claimable lane.
    expect(plan.readiness.ready).toBe(false);
    expect(plan.verdict.lane.id).toBe("backlog");
    expect(plan.mutations.status).toBe("status/backlog");
    expect(plan.readiness.gapClass).toBe("investigation_incomplete");
  });
});

describe("release signal (dispatch#1481)", () => {
  const signal = (patch: Partial<ReleaseSignal> = {}): ReleaseSignal => ({
    kind: "feature",
    headline: "Adds a tenant-scoped login redirect to the dashboard",
    significance: "notable",
    evidenceRefs: ["repo:src/auth/login.ts"],
    ...patch,
  });

  it("carries a valid signal of every kind and leaves readiness untouched", () => {
    for (const kind of RELEASE_SIGNAL_KIND_VALUES) {
      const plan = validPlan(draft({ releaseSignal: signal({ kind }) }));
      expect(plan.releaseSignal).toEqual(signal({ kind }));
      expect(plan.readiness.ready).toBe(true);
    }
    for (const significance of ["routine", "notable", "major"] as const) {
      expect(validPlan(draft({ releaseSignal: signal({ significance }) })).releaseSignal?.significance).toBe(significance);
    }
  });

  it("canonicalizes absent and explicitly null to null; the legacy shape still validates", () => {
    // parseDraft always emits the key, so a validated plan canonicalizes an
    // absent or null field to null.
    expect(validPlan(readyDraft()).releaseSignal).toBeNull();
    expect(validPlan(draft({ releaseSignal: null })).releaseSignal).toBeNull();
    // A raw plan built before the field existed carries no releaseSignal key
    // and still validates.
    const legacy: Record<string, unknown> = { ...readyDraft() };
    expect("releaseSignal" in legacy).toBe(false);
    expect(validPlan(legacy).releaseSignal).toBeNull();
  });

  it("rejects an out-of-vocabulary kind or significance on the releaseSignal path", () => {
    const kindErrors = expectInvalid(draft({ releaseSignal: signal({ kind: "shipped" as never }) }), "releaseSignal.kind: must be one of");
    expect(kindErrors.some((e) => e.startsWith("releaseSignal.kind"))).toBe(true);
    const significanceErrors = expectInvalid(
      draft({ releaseSignal: signal({ significance: "huge" as never }) }),
      "releaseSignal.significance: must be one of",
    );
    expect(significanceErrors.some((e) => e.startsWith("releaseSignal.significance"))).toBe(true);
  });

  it("rejects a headline over the bounded length", () => {
    expectInvalid(
      draft({ releaseSignal: signal({ headline: "x".repeat(PLAN_LIMITS.releaseHeadline + 1) }) }),
      `releaseSignal.headline: must be at most ${PLAN_LIMITS.releaseHeadline} characters`,
    );
  });

  it("rejects an unknown evidence reference in the signal", () => {
    expectInvalid(
      draft({ releaseSignal: signal({ evidenceRefs: ["repo:src/invented.ts"] }) }),
      'releaseSignal.evidenceRefs[0]: unknown evidence reference "repo:src/invented.ts"',
    );
  });

  it("validates signal refs against the catalog but never relies on them (semantic-only)", () => {
    // Any evidence id is acceptable — issue, comment, repo or related work —
    // with no required subject.
    const plan = validPlan(
      draft({ releaseSignal: signal({ evidenceRefs: ["issue", "github:pr:org/repo#12"] }) }),
    );
    expect(plan.releaseSignal?.evidenceRefs).toEqual(["issue", "github:pr:org/repo#12"]);
    // The signal's refs never feed plan.citations, so they cannot drive
    // deriveEvidenceReliance or the freshness baseline and make the signal
    // operational. The verdict's own citations are unaffected.
    const cited = plan.citations.map((c) => c.id);
    expect(cited).not.toContain("issue");
    expect(cited).not.toContain("github:pr:org/repo#12");
    expect(cited).toEqual(["repo:src/auth/login.ts", "comment:101", "repo:src/auth/session.ts"]);
  });
});

describe("cleared-projection tombstone (dispatch#1487)", () => {
  const signal: ReleaseSignal = {
    kind: "feature",
    headline: "Adds a tenant-scoped login redirect",
    significance: "notable",
    evidenceRefs: ["repo:src/auth/login.ts"],
  };

  it("builds a tombstone carrying the clear's provenance", () => {
    const provenance = { groomingRunId: "gr-1", applicationKey: "key-1", appliedAt: "2026-10-28T00:00:00.000Z" };
    expect(clearedReleaseSignalProjection(provenance)).toEqual({ tombstone: true, provenance });
    expect(isClearedReleaseSignalProjection(clearedReleaseSignalProjection(provenance))).toBe(true);
  });

  it("recognizes only tombstone: true, not signals, null, or junk", () => {
    expect(isClearedReleaseSignalProjection(null)).toBe(false);
    expect(isClearedReleaseSignalProjection(undefined)).toBe(false);
    expect(isClearedReleaseSignalProjection(signal)).toBe(false);
    expect(isClearedReleaseSignalProjection({ ...signal, tombstone: false })).toBe(false);
    expect(isClearedReleaseSignalProjection("tombstone")).toBe(false);
    expect(isClearedReleaseSignalProjection([{ tombstone: true }])).toBe(false);
  });

  it("normalizes the column for consumers: tombstone and empty read as no signal, a set projection passes through", () => {
    expect(normalizeStoredReleaseSignal(null)).toBeNull();
    expect(normalizeStoredReleaseSignal(undefined)).toBeNull();
    expect(normalizeStoredReleaseSignal(clearedReleaseSignalProjection({ applicationKey: "key-1" }))).toBeNull();
    expect(normalizeStoredReleaseSignal({ ...signal, provenance: { applicationKey: "key-1" } })).toEqual({
      ...signal,
      provenance: { applicationKey: "key-1" },
    });
  });

  it("normalizes tombstoned rows immutably and returns other rows untouched", () => {
    const tombstoned = { id: "1", releaseSignal: clearedReleaseSignalProjection({ applicationKey: "key-1" }) };
    const set = { id: "2", releaseSignal: { ...signal, provenance: { applicationKey: "key-2" } } };
    const empty = { id: "3", releaseSignal: null };
    const normalized = [tombstoned, set, empty].map((row) => withNormalizedReleaseSignal(row));
    expect(normalized[0].releaseSignal).toBeNull();
    expect(normalized[0]).not.toBe(tombstoned);
    expect(normalized[1]).toBe(set);
    expect(normalized[2]).toBe(empty);
  });
});
