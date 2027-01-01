import { describe, expect, it } from "vitest";
import type { GroomingEvidenceSnapshot } from "./evidence-snapshot";
import {
  asRepoFilePath,
  collectPinnedReadContent,
  evaluateCloseGrounding,
  isExplicitRegressionReport,
  normalizeCriterion,
  normalizeWhitespace,
  parseAcceptanceCriteria,
  parseExpectedFiles,
  reopenRegressionReasons,
  trivialExcerptReason,
} from "./close-grounding";
import { buildEvidenceCatalog } from "./plan-evidence";
import { renderChildIssueBody, type ChildIssueTarget } from "../decomposition";
import type { ChildBrief } from "./plan";

const HEAD = "abc123def4567890";

describe("parseExpectedFiles", () => {
  it("reads the backticked paths of an Expected files heading section (the #583 body)", () => {
    const body = [
      "## Context",
      "",
      "Relevant existing seams:",
      "- `pr_reviewer/platform.py`",
      "- `action.yml`",
      "",
      "## Expected files",
      "",
      "`pr_reviewer/platform.py`",
      "`scripts/platform_api.sh`",
      "`tests/test_platform.py`",
      "`tests/test_platform_api.sh`",
      "",
      "If a dedicated context module is warranted, add:",
      "`pr_reviewer/tangled_context.py`",
      "",
      "## Implementation notes",
      "",
      "- Accept explicit `PLATFORM=tangled` and keep `resolve_platform()` stable; see `docs/platforms.md`.",
    ].join("\n");
    expect(parseExpectedFiles(body)).toEqual([
      "pr_reviewer/platform.py",
      "scripts/platform_api.sh",
      "tests/test_platform.py",
      "tests/test_platform_api.sh",
      "pr_reviewer/tangled_context.py",
    ]);
  });

  it("reads a label-form section, inline or as a list, and stops at the next label or blank line", () => {
    expect(parseExpectedFiles("Expected files: `src/a.ts`, `src/b.ts`\n\nSee `src/c.ts` too.")).toEqual(["src/a.ts", "src/b.ts"]);
    expect(parseExpectedFiles("**Expected files:**\n- `src/a.ts` (modify)\n- src/b.test.ts — new\nTests:\n- `src/c.ts`")).toEqual([
      "src/a.ts",
      "src/b.test.ts",
    ]);
    expect(parseExpectedFiles("### Expected Files\n\n1. `./src/a.ts:12`\n2. `src/b.ts#L3-L9`")).toEqual(["src/a.ts", "src/b.ts"]);
  });

  it("falls back to explicit backticked repository paths when there is no section", () => {
    const body = "The bug is in `src/lib/prisma.ts`; `DATABASE_URL` and `config.enabled` are fine, `resolve()` too. Also `Dockerfile` and `package.json`.";
    expect(parseExpectedFiles(body)).toEqual(["src/lib/prisma.ts", "Dockerfile", "package.json"]);
  });

  it("ignores things that are not repository file paths", () => {
    for (const token of [
      "owner/repo",
      "misospace/dispatch#1099",
      "https://example.com/a.ts",
      "/etc/passwd.conf",
      "../up.ts",
      "src/lib/",
      "src/lib/groomer",
      "mutations.close",
      "v1.2.3",
      "a b.ts",
      "text/plain",
    ]) {
      expect(asRepoFilePath(token), token).toBeNull();
    }
    expect(parseExpectedFiles(null)).toEqual([]);
    expect(parseExpectedFiles("No paths here at all.")).toEqual([]);
  });
});

describe("parseAcceptanceCriteria", () => {
  it("reads checkbox and bullet items of an Acceptance criteria section", () => {
    const body = [
      "## Acceptance criteria",
      "",
      "- [ ] `resolve_platform()` accepts explicit `tangled`.",
      "- [x] Existing GitHub auto-resolution behavior remains unchanged.",
      "* Shell and Python resolvers agree.",
      "1. No network calls are introduced.",
      "",
      "## Dependencies",
      "",
      "- none",
    ].join("\n");
    expect(parseAcceptanceCriteria(body)).toEqual([
      "`resolve_platform()` accepts explicit `tangled`.",
      "Existing GitHub auto-resolution behavior remains unchanged.",
      "Shell and Python resolvers agree.",
      "No network calls are introduced.",
    ]);
  });

  it("is empty when the issue states no enumerable criteria", () => {
    expect(parseAcceptanceCriteria("Login is broken.")).toEqual([]);
    expect(parseAcceptanceCriteria("## Acceptance criteria\n\nIt should just work.")).toEqual([]);
  });

  it("reads acceptance criteria from renderChildIssueBody's separate Acceptance criteria section, not its Verify test bullets", () => {
    const parent: ChildIssueTarget = {
      repoFullName: "acme/storefront",
      number: 260,
      url: "https://github.com/acme/storefront/issues/260",
    };
    const brief: ChildBrief = {
      title: "Add order search",
      problem: "Add order search to the admin dashboard.",
      designDecision: null,
      verifiedCurrentBehavior: "Dashboard.tsx renders four unrelated legacy widgets.",
      relevantPaths: ["src/admin/Dashboard.tsx"],
      inScope: ["the order search query"],
      outOfScope: ["moving the dashboard"],
      dependencies: [],
      acceptanceCriteria: ["an admin can search orders by id and see the match", "the search returns no results for an unknown id"],
      tests: ["src/admin/orders-search.test.ts"],
    };
    const body = renderChildIssueBody({ brief, parent, decompositionReason: null, childKey: "k" });
    expect(body).toContain("## Acceptance criteria");
    expect(body).toContain("## Verify\n- src/admin/orders-search.test.ts");
    expect(parseAcceptanceCriteria(body)).toEqual([
      "an admin can search orders by id and see the match",
      "the search returns no results for an unknown id",
    ]);
  });

  it("does not parse plain bullets or prose under Verify-style headings as criteria", () => {
    for (const heading of ["## Verify", "## How to verify", "## Verification"]) {
      expect(
        parseAcceptanceCriteria(
          `${heading}\n- src/login.test.ts\n- Run the login test.\nSome prose line.\n- [x] the login test passes.`,
        ),
      ).toEqual(["the login test passes."]);
    }
    expect(parseAcceptanceCriteria("## Verify\n\n- src/login.test.ts")).toEqual([]);
  });

  it("does not match Verified current behavior as a Verify section", () => {
    const body = [
      "## Verified current behavior",
      "",
      "- [ ] Dashboard.tsx renders four unrelated legacy widgets.",
      "",
      "## Verify",
      "",
      "- [ ] an admin can search orders by id and see the match",
    ].join("\n");
    expect(parseAcceptanceCriteria(body)).toEqual(["an admin can search orders by id and see the match"]);
  });

  it("compares criteria ignoring case, emphasis, spacing and a trailing stop", () => {
    expect(normalizeCriterion("`resolve_platform()` accepts  explicit **tangled**.")).toBe(
      normalizeCriterion("resolve_platform() accepts explicit tangled"),
    );
    expect(normalizeCriterion("A test covers it")).not.toBe(normalizeCriterion("A test covers dry-run"));
  });
});

describe("collectPinnedReadContent", () => {
  it("keeps only reads at the pinned head, normalised, folding contained repeats of a path", () => {
    const store = collectPinnedReadContent(HEAD, [
      { path: "a.ts", ref: HEAD, content: "one\n  two" },
      { path: "a.ts", ref: HEAD, content: "one\n  two\nthree" },
      { path: "a.ts", ref: HEAD, content: "one" },
      { path: "b.ts", ref: "main", content: "default branch read" },
      { path: "c.ts", ref: null, content: "unpinned" },
    ]);
    expect([...store.files.entries()]).toEqual([["a.ts", ["one two three"]]]);
    expect(collectPinnedReadContent(null, [{ path: "a.ts", ref: null, content: "x" }]).files.size).toBe(0);
  });

  it("keeps disjoint head/tail range segments of one path (dispatch#1451)", () => {
    const store = collectPinnedReadContent(HEAD, [
      { path: "a.ts", ref: HEAD, content: "head segment" },
      { path: "a.ts", ref: HEAD, content: "tail segment" },
    ]);
    expect(store.files.get("a.ts")).toEqual(["head segment", "tail segment"]);
  });

  it("merges coordinate-adjacent segments so a seam-spanning excerpt grounds (dispatch#1465)", () => {
    const store = collectPinnedReadContent(HEAD, [
      { path: "a.ts", ref: HEAD, content: "lines 1 through 10", startLine: 1, endLine: 10 },
      { path: "a.ts", ref: HEAD, content: "lines 11 through 20", startLine: 11, endLine: 20 },
    ]);
    expect(store.files.get("a.ts")).toEqual(["lines 1 through 10 lines 11 through 20"]);
  });

  it("merges adjacent segments regardless of arrival order", () => {
    const store = collectPinnedReadContent(HEAD, [
      { path: "a.ts", ref: HEAD, content: "second", startLine: 11, endLine: 20 },
      { path: "a.ts", ref: HEAD, content: "first", startLine: 1, endLine: 10 },
    ]);
    expect(store.files.get("a.ts")).toEqual(["first second"]);
  });

  it("a bridging read joins the segments on both sides of the seam", () => {
    const store = collectPinnedReadContent(HEAD, [
      { path: "a.ts", ref: HEAD, content: "head", startLine: 1, endLine: 10 },
      { path: "a.ts", ref: HEAD, content: "tail", startLine: 21, endLine: 30 },
      { path: "a.ts", ref: HEAD, content: "middle", startLine: 11, endLine: 20 },
    ]);
    expect(store.files.get("a.ts")).toEqual(["head middle tail"]);
  });

  it("keeps segments with a coordinate gap separate", () => {
    const store = collectPinnedReadContent(HEAD, [
      { path: "a.ts", ref: HEAD, content: "first", startLine: 1, endLine: 10 },
      { path: "a.ts", ref: HEAD, content: "third", startLine: 12, endLine: 20 },
    ]);
    expect(store.files.get("a.ts")).toEqual(["first", "third"]);
  });

  it("keeps overlapping, partial-coordinate and uncoordinated segments separate", () => {
    const store = collectPinnedReadContent(HEAD, [
      { path: "a.ts", ref: HEAD, content: "first", startLine: 1, endLine: 10 },
      { path: "a.ts", ref: HEAD, content: "overlap", startLine: 8, endLine: 15 },
      { path: "a.ts", ref: HEAD, content: "plain" },
      { path: "b.ts", ref: HEAD, content: "half-coordinated", startLine: 1 },
      { path: "b.ts", ref: HEAD, content: "next", startLine: 2, endLine: 3 },
    ]);
    expect(store.files.get("a.ts")).toEqual(["first", "overlap", "plain"]);
    expect(store.files.get("b.ts")).toEqual(["half-coordinated", "next"]);
  });

  it("is bounded", () => {
    const reads = Array.from({ length: 5 }, (_, i) => ({ path: `f${i}.ts`, ref: HEAD, content: "x".repeat(40) }));
    expect(collectPinnedReadContent(HEAD, reads, 100).files.size).toBe(2);
  });

  it("a subsuming read releases the budget its folded segments held", () => {
    const a = "A".repeat(40);
    const b = "B".repeat(40);
    const c = "C".repeat(40); // does not fit while a+b hold 80 of the 100 cap
    const fold = `${a} ${b}`; // subsumes both, costs 81
    const d = "D".repeat(19); // fits only because the fold refunded a+b
    const store = collectPinnedReadContent(
      HEAD,
      [a, b, c, fold, d].map((content) => ({ path: "a.ts", ref: HEAD, content })),
      100,
    );
    expect(store.files.get("a.ts")).toEqual([fold, d]);
  });

  it("normalises whitespace only", () => {
    expect(normalizeWhitespace("  a\n\t b  c ")).toBe("a b c");
  });

  it("roots keeps only the segments that include the file's first line", () => {
    const store = collectPinnedReadContent(HEAD, [
      { path: "a.ts", ref: HEAD, content: "head", startLine: 1, endLine: 10 },
      { path: "a.ts", ref: HEAD, content: "tail", startLine: 21, endLine: 30 },
      { path: "a.ts", ref: HEAD, content: "uncoordinated" },
      { path: "b.ts", ref: HEAD, content: "whole file" },
    ]);
    expect([...store.roots.entries()]).toEqual([["a.ts", ["head"]]]);
    // A merged segment that starts at line 1 stays root.
    const merged = collectPinnedReadContent(HEAD, [
      { path: "a.ts", ref: HEAD, content: "head", startLine: 1, endLine: 10 },
      { path: "a.ts", ref: HEAD, content: "next", startLine: 11, endLine: 20 },
    ]);
    expect([...merged.roots.entries()]).toEqual([["a.ts", ["head next"]]]);
    expect(collectPinnedReadContent(null, [{ path: "a.ts", ref: null, content: "x" }]).roots.size).toBe(0);
  });
});

function snapshot(overrides: Partial<GroomingEvidenceSnapshot> = {}): GroomingEvidenceSnapshot {
  return {
    capturedAt: "2026-09-27T00:00:00.000Z",
    repoFullName: "org/repo",
    defaultBranch: "main",
    headSha: HEAD,
    pinnedRef: HEAD,
    issue: {
      number: 42,
      title: "Add dry-run",
      body: "## Expected files\n\n- `src/sync.ts`\n",
      labels: [],
      state: "open",
      updatedAt: "2026-09-26T00:00:00.000Z",
      url: "https://github.com/org/repo/issues/42",
    },
    issueFingerprint: "fp",
    comments: [],
    evidenceDigest: "digest",
    warnings: [],
    sources: [
      { path: "src/sync.ts", provenance: "repository", via: "read", ref: HEAD },
      {
        key: "github:pr:org/repo#50",
        provenance: "github_pull_request",
        state: "merged",
        url: null,
        via: "read",
        observedAt: "2026-09-27T00:00:01.000Z",
        ref: null,
        closes: ["org/repo#42"],
        baseRef: "main",
      },
      {
        key: "github:pr:org/repo#51",
        provenance: "github_pull_request",
        state: "open",
        url: null,
        via: "read",
        observedAt: "2026-09-27T00:00:01.000Z",
        ref: null,
        closes: ["org/repo#42"],
        baseRef: "main",
      },
      {
        key: "github:pr:org/repo#52",
        provenance: "github_pull_request",
        state: "merged",
        url: null,
        via: "search",
        observedAt: "2026-09-27T00:00:01.000Z",
        ref: null,
      },
    ],
    ...overrides,
  };
}

const SYNC = "if (opts.dryRun) {\n  printPlan(plan); // see #42\n  return; // unlike #41\n}";
const catalog = (overrides: Partial<GroomingEvidenceSnapshot> = {}) =>
  buildEvidenceCatalog(snapshot(overrides), collectPinnedReadContent(HEAD, [{ path: "src/sync.ts", ref: HEAD, content: SYNC }]));

describe("evaluateCloseGrounding", () => {
  const criterion = (excerpt: string, evidenceRef = "repo:src/sync.ts") => ({ criterion: "dry-run prints the plan", evidenceRef, excerpt });

  it("accepts a verbatim, whitespace-normalised excerpt of an expected file", () => {
    expect(evaluateCloseGrounding({ evidenceRefs: [], criteria: [criterion("if (opts.dryRun) { printPlan(plan);")] }, catalog())).toEqual({
      errors: [],
      closingPullRequest: null,
    });
  });

  it("grounds an excerpt taken from a bounded tail read, not just the head read (dispatch#1451)", () => {
    const headRead = "function alpha() {\n  return alphaConfig.enabled && verbose;";
    const tailRead = "function omega() {\n  return omegaFallback.active || legacyMode;\n}";
    const segmented = buildEvidenceCatalog(
      snapshot(),
      collectPinnedReadContent(HEAD, [
        { path: "src/sync.ts", ref: HEAD, content: headRead },
        { path: "src/sync.ts", ref: HEAD, content: tailRead },
      ]),
    );
    expect(
      evaluateCloseGrounding({ evidenceRefs: [], criteria: [criterion("omegaFallback.active || legacyMode")] }, segmented).errors,
    ).toEqual([]);
    // An excerpt crossing the unseen gap between two segments matches nothing.
    expect(
      evaluateCloseGrounding({ evidenceRefs: [], criteria: [criterion("verbose; function omega()")] }, segmented).errors[0],
    ).toContain("not found verbatim in src/sync.ts");
  });

  it("grounds an excerpt spanning the seam of two coordinate-adjacent reads (dispatch#1465)", () => {
    const headRead = {
      path: "src/sync.ts",
      ref: HEAD,
      content: "function alpha() {\n  return alphaConfig.enabled && verbose;",
      startLine: 1,
      endLine: 2,
    };
    const tailRead = {
      path: "src/sync.ts",
      ref: HEAD,
      content: "function omega() {\n  return omegaFallback.active || legacyMode;\n}",
      startLine: 3,
      endLine: 5,
    };
    const merged = buildEvidenceCatalog(snapshot(), collectPinnedReadContent(HEAD, [headRead, tailRead]));
    expect(
      evaluateCloseGrounding({ evidenceRefs: [], criteria: [criterion("verbose; function omega()")] }, merged).errors,
    ).toEqual([]);
    // The same reads with a line gap never merge, and the seam stays unfound.
    const gapped = buildEvidenceCatalog(
      snapshot(),
      collectPinnedReadContent(HEAD, [headRead, { ...tailRead, startLine: 4, endLine: 6 }]),
    );
    expect(
      evaluateCloseGrounding({ evidenceRefs: [], criteria: [criterion("verbose; function omega()")] }, gapped).errors[0],
    ).toContain("not found verbatim in src/sync.ts");
  });

  it("rejects an excerpt that refers to another issue, but not one naming this issue", () => {
    expect(evaluateCloseGrounding({ evidenceRefs: [], criteria: [criterion("{ printPlan(plan); // see #42")] }, catalog()).errors).toEqual([]);
    expect(evaluateCloseGrounding({ evidenceRefs: [], criteria: [criterion("see #42 return; // unlike #41")] }, catalog()).errors[0]).toBe(
      "mutations.close.criteria[0].excerpt: refers to #41; evidence about other issues can corroborate but cannot ground this issue's criteria",
    );
  });

  it("records a merged PR into the default branch that closes this issue, but never lets it satisfy the close alone", () => {
    const alone = evaluateCloseGrounding({ evidenceRefs: ["github:pr:org/repo#50"], criteria: [] }, catalog());
    expect(alone.closingPullRequest).toBe("github:pr:org/repo#50");
    expect(alone.errors).toEqual([
      "mutations.close.criteria: already_done must ground every acceptance criterion of this issue in a file read at the pinned head, with a verbatim excerpt; related work, including a merged PR that closes this issue, only corroborates",
    ]);
    const grounded = evaluateCloseGrounding(
      { evidenceRefs: ["github:pr:org/repo#50"], criteria: [criterion("if (opts.dryRun) { printPlan(plan);")] },
      catalog(),
    );
    expect(grounded).toEqual({ errors: [], closingPullRequest: "github:pr:org/repo#50" });
  });

  it("does not record an unmerged PR, a search hit, or a PR merged elsewhere as a closing PR", () => {
    const closingPr = (refs: string[], overrides: Partial<GroomingEvidenceSnapshot> = {}) =>
      evaluateCloseGrounding({ evidenceRefs: refs, criteria: [] }, catalog(overrides)).closingPullRequest;
    expect(closingPr(["github:pr:org/repo#51"])).toBeNull();
    expect(closingPr(["github:pr:org/repo#52"])).toBeNull();
    expect(closingPr(["github:pr:org/repo#50"], { defaultBranch: "trunk" })).toBeNull();
  });

  it("rejects a fabricated excerpt beside a closing PR", () => {
    const result = evaluateCloseGrounding(
      { evidenceRefs: ["github:pr:org/repo#50"], criteria: [criterion("opts.dryRun === true && printPlan(plan)")] },
      catalog(),
    );
    expect(result.closingPullRequest).toBe("github:pr:org/repo#50");
    expect(result.errors[0]).toContain("not found verbatim in src/sync.ts");
  });

  it("rejects reads that are not pinned and content that was not captured", () => {
    const unpinned = buildEvidenceCatalog(
      snapshot({ sources: [{ path: "src/sync.ts", provenance: "repository", via: "surfaced", ref: null }] }),
      collectPinnedReadContent(HEAD, [{ path: "src/sync.ts", ref: HEAD, content: SYNC }]),
    );
    const excerpt = "if (opts.dryRun) { printPlan(plan);";
    expect(evaluateCloseGrounding({ evidenceRefs: [], criteria: [criterion(excerpt)] }, unpinned).errors[0]).toBe(
      "mutations.close.criteria[0].evidenceRef: src/sync.ts was not read at the pinned head SHA",
    );
    const otherHead = buildEvidenceCatalog(snapshot(), collectPinnedReadContent("f00", [{ path: "src/sync.ts", ref: "f00", content: SYNC }]));
    expect(evaluateCloseGrounding({ evidenceRefs: [], criteria: [criterion(excerpt)] }, otherHead).errors[0]).toBe(
      "mutations.close.criteria[0].evidenceRef: the content of src/sync.ts as read at the pinned head is not available to check the excerpt against",
    );
  });

  it("rejects a generic excerpt even when it is verbatim in the file", () => {
    const content = "import {\n  foo,\n} from './foo';\nreturn nil\n} } } ) ) ; ; ; ] ] ] 1 2 3 4 5\nif err != nil { return nil, err }\nexport default function handler() {}";
    const cat = buildEvidenceCatalog(snapshot(), collectPinnedReadContent(HEAD, [{ path: "src/sync.ts", ref: HEAD, content }]));
    const reason = (excerpt: string) => evaluateCloseGrounding({ evidenceRefs: [], criteria: [criterion(excerpt)] }, cat).errors[0] ?? "";
    expect(reason("import {")).toContain("is 8 characters after collapsing whitespace; quote at least 24");
    expect(reason("return nil")).toContain("quote at least 24");
    expect(reason("} } } ) ) ; ; ; ] ] ] 1 2 3 4 5")).toContain("is only punctuation, brackets, numbers or common keywords");
    expect(reason("if err != nil { return nil, err }")).toContain("is only punctuation, brackets, numbers or common keywords");
    expect(reason("export default function handler() {}")).toBe("");
  });
});

describe("trivialExcerptReason", () => {
  it("counts length after collapsing whitespace", () => {
    expect(trivialExcerptReason("   abc\n\n\n\n\n        def                ")).toContain("is 7 characters");
    expect(trivialExcerptReason("const retries = MAX_SYNC_RETRIES;")).toBeNull();
  });

  it("rejects excerpts made only of keywords, literals, punctuation and numbers, whatever their length", () => {
    for (const excerpt of ["} else { return null; } } } }", "import { } from export default const", "return true; return false; 1234567"]) {
      expect(trivialExcerptReason(excerpt), excerpt).toContain("common keywords");
    }
  });

  it("accepts anything carrying one identifier or word that is not a common keyword", () => {
    for (const excerpt of ['if (opts.dryRun) { return; } else {', 'return { ok: false, reason: "expired" };', "## 1.8.0 - sync gains a flag"]) {
      expect(trivialExcerptReason(excerpt), excerpt).toBeNull();
    }
  });
});

describe("catalog grounding context", () => {
  it("carries the issue's expected files and criteria on the catalog, and the PR's closing references on its entry", () => {
    const cat = catalog();
    expect(cat.grounding).toMatchObject({ issueKey: "org/repo#42", expectedFiles: ["src/sync.ts"], acceptanceCriteria: [] });
    const pr = cat.entries.find((e) => e.id === "github:pr:org/repo#50")!;
    expect(pr).toMatchObject({ closes: ["org/repo#42"], baseRef: "main" });
    expect(pr.label).toContain("closes org/repo#42");
  });
});

describe("isExplicitRegressionReport", () => {
  it("recognises explicit regression or still-reproduces language", () => {
    for (const body of [
      "This regressed on main after the merged fix.",
      "The bug is still present after the fix.",
      "sync --dry-run still fails.",
      "This is not fixed on main.",
      "The bug is back.",
      "The issue persists.",
      "I reopened this; it still fails.",
      "It recurred again today.",
    ]) {
      expect(isExplicitRegressionReport(body), body).toBe(true);
    }
  });

  it("does not treat ordinary prose or regression tests as a report", () => {
    for (const body of [
      "Thanks, this works now.",
      "We should add a regression test for this.",
      "The regression tests pass.",
      "Adding regression-testing coverage for the new path.",
      "The regression_test suite is green.",
      "Can you clarify the expected behavior?",
      "LGTM.",
    ]) {
      expect(isExplicitRegressionReport(body), body).toBe(false);
    }
  });
});

describe("reopenRegressionReasons", () => {
  it("is empty for an ordinary issue with known history and no reports", () => {
    expect(reopenRegressionReasons({ reopened: false, historyKnown: true, regressionReports: [] })).toEqual([]);
  });

  it("vetoes a reopened issue", () => {
    const reasons = reopenRegressionReasons({ reopened: true, historyKnown: true, regressionReports: [] });
    expect(reasons.some((reason) => reason.includes("reopened after it was closed"))).toBe(true);
  });

  it("vetoes an explicit regression report and names the comment", () => {
    const reasons = reopenRegressionReasons({
      reopened: false,
      historyKnown: true,
      regressionReports: ["comment:7001 by maintainer"],
    });
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toContain("comment:7001 by maintainer");
  });

  it("fails closed when reopen history was not captured", () => {
    const reasons = reopenRegressionReasons({ reopened: false, historyKnown: false, regressionReports: [] });
    expect(reasons.some((reason) => reason.includes("reopen history was not captured"))).toBe(true);
  });
});
