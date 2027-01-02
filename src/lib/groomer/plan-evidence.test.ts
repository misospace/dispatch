import { describe, expect, it } from "vitest";
import type { GroomingEvidenceSnapshot } from "./evidence-snapshot";
import {
  buildEvidenceCatalog,
  buildStepGrounding,
  catalogConfirmedSources,
  catalogIds,
  criterionCommandConfirmed,
  renderEvidenceCatalog,
  stepCommandConfirmed,
  stepEvidenceConfirmed,
  typedVerdictDependencyKeys,
} from "./plan-evidence";
import { collectPinnedReadContent } from "./close-grounding";
import { isUngroundedStep } from "./plan";
import { MAX_BASELINE_DEPENDENCIES } from "./freshness";
import type { GroomingPlan } from "./plan";

const base: GroomingEvidenceSnapshot = {
  capturedAt: "2026-09-26T00:00:00.000Z",
  repoFullName: "org/repo",
  defaultBranch: "main",
  headSha: "abc123def4567890",
  pinnedRef: "abc123def4567890",
  issue: { number: 42, title: "t", body: null, labels: [], state: "open", updatedAt: "", url: "" },
  issueFingerprint: "fp",
  comments: [
    { id: "1", author: "alice", createdAt: "2026-09-25T00:00:00Z", body: "b", provenance: "human_comment", authoritative: true },
    { id: "2", author: "itsmiso-ai", createdAt: "", body: "b", provenance: "automation_comment", authoritative: false },
  ],
  evidenceDigest: "digest",
  warnings: [],
  sources: [
    { path: "src/a.ts", provenance: "repository", via: "read", ref: "abc123def4567890" },
    { path: "src/a.ts", provenance: "repository", via: "read", ref: "abc123def4567890" },
    { key: "github:issue:org/repo#7", provenance: "github_issue", state: "open", url: null, via: "search", observedAt: "", ref: null },
  ],
};

describe("buildEvidenceCatalog", () => {
  it("lists the issue, comments and sources with their provenance, in snapshot order", () => {
    const catalog = buildEvidenceCatalog(base);
    expect(catalog.entries.map((e) => [e.id, e.subject, e.provenance, e.authoritative, e.pinned, e.state])).toEqual([
      ["issue", "issue", "github_issue", true, false, null],
      ["comment:1", "comment", "human_comment", true, false, null],
      ["comment:2", "comment", "automation_comment", false, false, null],
      ["repo:src/a.ts", "repository", "repository", true, true, null],
      ["github:issue:org/repo#7", "related_work", "github_issue", true, false, "open"],
    ]);
    expect(catalog.binding).toMatchObject({ evidenceDigest: "digest", headSha: "abc123def4567890", issueFingerprint: "fp" });
  });

  it("marks repository sources unpinned when the snapshot has no head SHA", () => {
    const catalog = buildEvidenceCatalog({
      ...base,
      headSha: null,
      pinnedRef: null,
      sources: [{ path: "src/a.ts", provenance: "repository", via: "read", ref: null }],
    });
    expect(catalog.entries.find((e) => e.id === "repo:src/a.ts")?.pinned).toBe(false);
  });

  it("never pins a surfaced search hit, even with a head SHA", () => {
    const catalog = buildEvidenceCatalog({
      ...base,
      sources: [{ path: "src/hit.ts", provenance: "repository", via: "surfaced", ref: "abc123def4567890" }],
    });
    const entry = catalog.entries.find((e) => e.id === "repo:src/hit.ts");
    expect(entry?.pinned).toBe(false);
    expect(entry?.label).toContain("not read");
  });

  it("filters ids by subject", () => {
    const catalog = buildEvidenceCatalog(base);
    expect(catalogIds(catalog, "repository")).toEqual(["repo:src/a.ts"]);
    expect(catalogIds(catalog, "related_work")).toEqual(["github:issue:org/repo#7"]);
  });
});

describe("renderEvidenceCatalog", () => {
  it("lists every id and marks automation comments as context only", () => {
    const text = renderEvidenceCatalog(buildEvidenceCatalog(base));
    expect(text).toContain("## Evidence you can cite");
    expect(text).toContain("- comment:2 — comment by itsmiso-ai (automation: context only, never authority)");
    expect(text).toContain("- repo:src/a.ts — repository path at abc123def456");
    expect(text).toContain("pinned to abc123def456 on main");
  });

  it("tells the model the issue's expected files and acceptance criteria (dispatch#1099)", () => {
    const body = "## Expected files\n\n- `src/a.ts`\n\n## Acceptance criteria\n\n- [ ] a() returns 1.";
    const text = renderEvidenceCatalog(buildEvidenceCatalog({ ...base, issue: { ...base.issue, body } }));
    expect(text).toContain("This issue names expected files: src/a.ts.");
    expect(text).toContain("an already_done close must ground one by one:\n- a() returns 1.");
    expect(renderEvidenceCatalog(buildEvidenceCatalog(base))).not.toContain("expected files");
  });

  it("says when repository reads are unpinned", () => {
    const text = renderEvidenceCatalog(buildEvidenceCatalog({ ...base, headSha: null, pinnedRef: null }));
    expect(text).toContain("NOT pinned");
  });
});

describe("setup/verify grounding (#1992)", () => {
  const pinnedSnap: GroomingEvidenceSnapshot = {
    ...base,
    sources: [
      { path: "package.json", provenance: "repository", via: "read", ref: "abc123def4567890" },
      { path: ".github/workflows/ci.yml", provenance: "repository", via: "read", ref: "abc123def4567890" },
      { path: ".env.example", provenance: "repository", via: "read", ref: "abc123def4567890" },
      { path: "README.md", provenance: "repository", via: "surfaced", ref: null },
    ],
  };
  const pinnedContent = collectPinnedReadContent("abc123def4567890", [
    { path: "package.json", ref: "abc123def4567890", content: '{"scripts": {"test": "vitest run", "check": "tsc --noEmit"}}', startLine: 1, endLine: 1 },
    { path: ".github/workflows/ci.yml", ref: "abc123def4567890", content: "name: CI\non: push" },
    { path: ".env.example", ref: "abc123def4567890", content: "DISPATCH_URL=https://example.test" },
  ]);
  const groundedCatalog = buildEvidenceCatalog(pinnedSnap, pinnedContent);
  const index = buildStepGrounding(groundedCatalog);

  it("confirms only pinned repository paths, never issue/comment/surfaced entries", () => {
    expect(catalogConfirmedSources(groundedCatalog)).toEqual(new Set(["repo:package.json", "package.json", "repo:.github/workflows/ci.yml", ".github/workflows/ci.yml", "repo:.env.example", ".env.example"]));
    expect(stepEvidenceConfirmed(index, "package.json:scripts.test")).toBe(true);
    expect(stepEvidenceConfirmed(index, "package.json:scripts.check")).toBe(true);
    expect(stepEvidenceConfirmed(index, "repo:package.json:scripts.missing")).toBe(false);
    expect(stepEvidenceConfirmed(index, "README.md")).toBe(false);
    expect(stepEvidenceConfirmed(index, "issue")).toBe(false);
    expect(stepEvidenceConfirmed(index, "comment:1")).toBe(false);
    expect(stepEvidenceConfirmed(index, "repo:.github/workflows/ci.yml")).toBe(true);
    expect(stepEvidenceConfirmed(index, ".env.example:DISPATCH_URL")).toBe(true);
    expect(stepEvidenceConfirmed(index, ".env.example:UNSET_VAR")).toBe(false);
    expect(stepEvidenceConfirmed(index, ".github/workflows/ci.yml:CI")).toBe(true);
    expect(stepEvidenceConfirmed(index, ".github/workflows/ci.yml:nope")).toBe(false);
  });

  it("fails closed on a suffixed identifier with no pinned content", () => {
    const noContent = buildStepGrounding(buildEvidenceCatalog(pinnedSnap));
    expect(stepEvidenceConfirmed(noContent, "package.json:scripts.test")).toBe(false);
    expect(stepEvidenceConfirmed(noContent, "package.json")).toBe(true);
  });

  it("confirms a scripts citation only from the file's top-level scripts object", () => {
    const snap: GroomingEvidenceSnapshot = {
      ...base,
      sources: [{ path: "package.json", provenance: "repository", via: "read", ref: "abc123def4567890" }],
    };
    const content = collectPinnedReadContent("abc123def4567890", [
      {
        path: "package.json",
        ref: "abc123def4567890",
        content: '{"scripts": {"test": "vitest run"}, "dependencies": {"vitest": "^1.0.0"}, "config": {"scripts": {"vitest": "x"}}}',
        startLine: 1,
        endLine: 1,
      },
    ]);
    const index = buildStepGrounding(buildEvidenceCatalog(snap, content));
    expect(stepEvidenceConfirmed(index, "package.json:scripts.test")).toBe(true);
    // A dependency or a nested config key sharing the name does not confirm it.
    expect(stepEvidenceConfirmed(index, "package.json:scripts.vitest")).toBe(false);
    // A duplicate top-level `scripts` key is last-wins, as JSON.parse.
    const duplicate = collectPinnedReadContent("abc123def4567890", [
      {
        path: "package.json",
        ref: "abc123def4567890",
        content: '{"scripts": {"test": "vitest run"}, "scripts": {"check": "tsc --noEmit"}}',
        startLine: 1,
        endLine: 1,
      },
    ]);
    const duplicateIndex = buildStepGrounding(buildEvidenceCatalog(snap, duplicate));
    expect(stepEvidenceConfirmed(duplicateIndex, "package.json:scripts.check")).toBe(true);
    expect(stepEvidenceConfirmed(duplicateIndex, "package.json:scripts.test")).toBe(false);
  });

  it("fails closed on a scripts citation when a segment may start mid-file", () => {
    const snap: GroomingEvidenceSnapshot = {
      ...base,
      sources: [{ path: "package.json", provenance: "repository", via: "read", ref: "abc123def4567890" }],
    };
    // A ranged read from a later line that opens inside a nested object: its
    // depth is relative to the segment, so only root segments may confirm.
    const nested = collectPinnedReadContent("abc123def4567890", [
      { path: "package.json", ref: "abc123def4567890", content: '"config": { "scripts": { "vitest": "x" } } }', startLine: 5, endLine: 5 },
    ]);
    const nestedIndex = buildStepGrounding(buildEvidenceCatalog(snap, nested));
    expect(stepEvidenceConfirmed(nestedIndex, "package.json:scripts.vitest")).toBe(false);
    // A read with no coordinates is not proven to start at the file's first line.
    const uncoordinated = collectPinnedReadContent("abc123def4567890", [
      { path: "package.json", ref: "abc123def4567890", content: '{"scripts": {"test": "vitest run"}}' },
    ]);
    const uncoordinatedIndex = buildStepGrounding(buildEvidenceCatalog(snap, uncoordinated));
    expect(stepEvidenceConfirmed(uncoordinatedIndex, "package.json:scripts.test")).toBe(false);
    // A tail read without the file's opening brace confirms nothing either.
    const tailOnly = collectPinnedReadContent("abc123def4567890", [
      { path: "package.json", ref: "abc123def4567890", content: '"test": "vitest run" }', startLine: 4, endLine: 4 },
    ]);
    const tailIndex = buildStepGrounding(buildEvidenceCatalog(snap, tailOnly));
    expect(stepEvidenceConfirmed(tailIndex, "package.json:scripts.test")).toBe(false);
    // A head read that shows the whole scripts object still confirms it.
    const headRead = collectPinnedReadContent("abc123def4567890", [
      { path: "package.json", ref: "abc123def4567890", content: '{\n  "scripts": {\n    "test": "vitest run"\n  },\n  "name": "repo"\n}', startLine: 1, endLine: 5 },
    ]);
    const headIndex = buildStepGrounding(buildEvidenceCatalog(snap, headRead));
    expect(stepEvidenceConfirmed(headIndex, "package.json:scripts.test")).toBe(true);
  });

  it("grounds steps through the index, flags others and empty evidence", () => {
    expect(isUngroundedStep({ kind: "setup", text: "npm test", evidence: ["package.json:scripts.test"] }, index)).toBe(false);
    expect(isUngroundedStep({ kind: "setup", text: "npm test", evidence: ["package.json:scripts.missing"] }, index)).toBe(true);
    expect(isUngroundedStep({ kind: "verify", text: "CI passes", evidence: ["repo:.github/workflows/ci.yml"] }, index)).toBe(false);
    expect(isUngroundedStep({ kind: "setup", text: "npm test" }, index)).toBe(true);
    expect(isUngroundedStep({ kind: "setup", text: "npm test", evidence: [] }, index)).toBe(true);
    // Legacy Set form keeps path matching.
    expect(isUngroundedStep({ kind: "setup", text: "npm test", evidence: ["package.json:scripts.test"] }, new Set(["package.json"]))).toBe(false);
  });

  it("confirms a command only when a cited source supports it", () => {
    // A package.json script citation supports the matching runner invocation.
    expect(stepCommandConfirmed(index, { command: "npm test", evidence: ["package.json:scripts.test"] })).toBe(true);
    expect(stepCommandConfirmed(index, { command: "npm run check", evidence: ["repo:package.json:scripts.check"] })).toBe(true);
    expect(stepCommandConfirmed(index, { command: "pnpm test -- --watch", evidence: ["package.json:scripts.test"] })).toBe(true);
    // One supported segment never confirms a sibling: a segment that invokes
    // no script (`cd src`) is not supported by a scripts citation, so the
    // compound command is withheld even though `npm test` is confirmed.
    expect(stepCommandConfirmed(index, { command: "cd src && npm test", evidence: ["package.json:scripts.test"] })).toBe(false);
    expect(stepCommandConfirmed(index, { command: "npm test && rm -rf build", evidence: ["package.json:scripts.test"] })).toBe(false);
    // npm builtins shadow scripts in the implicit form: `npm ci` installs,
    // it never runs a `ci` script. The explicit run form always counts.
    expect(stepCommandConfirmed(index, { command: "npm ci", evidence: ["package.json:scripts.ci"] })).toBe(false);
    expect(stepCommandConfirmed(index, { command: "npm run ci", evidence: ["package.json:scripts.ci"] })).toBe(true);
    // Other runners' builtins count the same way; bun requires `bun run`.
    expect(stepCommandConfirmed(index, { command: "bun test", evidence: ["package.json:scripts.test"] })).toBe(false);
    expect(stepCommandConfirmed(index, { command: "pnpm add", evidence: ["package.json:scripts.add"] })).toBe(false);
    expect(stepCommandConfirmed(index, { command: "npm exec foo", evidence: ["package.json:scripts.exec"] })).toBe(false);
    // npx runs a package, not a package.json script; a mention inside another
    // command is not an invocation, even with quoted separators; non-IFS
    // whitespace is not a word boundary.
    expect(stepCommandConfirmed(index, { command: "npx test", evidence: ["package.json:scripts.test"] })).toBe(false);
    expect(stepCommandConfirmed(index, { command: "echo npm test", evidence: ["package.json:scripts.test"] })).toBe(false);
    expect(stepCommandConfirmed(index, { command: "echo 'x;npm test; y'", evidence: ["package.json:scripts.test"] })).toBe(false);
    expect(stepCommandConfirmed(index, { command: "npm\u00A0test", evidence: ["package.json:scripts.test"] })).toBe(false);
    // An invented command citing a pinned source it never appeared in is not supported.
    expect(stepCommandConfirmed(index, { command: "npm run nonexistent", evidence: ["package.json:scripts.test"] })).toBe(false);
    expect(stepCommandConfirmed(index, { command: "npm test", evidence: ["README.md"] })).toBe(false);
    // One supported segment never confirms the rest of the instruction: every
    // script the command invokes must itself be confirmed, by a cited
    // scripts citation or by pinned package.json content.
    expect(stepCommandConfirmed(index, { command: "npm test && npm run nonexistent", evidence: ["package.json:scripts.test"] })).toBe(false);
    expect(stepCommandConfirmed(index, { command: "npm test && npm run check", evidence: ["package.json:scripts.test", "package.json:scripts.check"] })).toBe(true);
    expect(stepCommandConfirmed(index, { command: "npm test && npm run check", evidence: ["package.json:scripts.test"] })).toBe(true);
    expect(stepCommandConfirmed(index, { command: "npm test && npm run nonexistent", evidence: ["package.json:scripts.test", "package.json:scripts.check"] })).toBe(false);
    // The same hole through a non-script suffix citation.
    expect(stepCommandConfirmed(index, { command: "echo $DISPATCH_URL && npm run nonexistent", evidence: [".env.example:DISPATCH_URL"] })).toBe(false);
    // Flags and builtins invoke no script, so a segment using them is not
    // supported by a scripts citation either; a quoted mention is not an
    // invocation.
    expect(stepCommandConfirmed(index, { command: "npm --version && npm test", evidence: ["package.json:scripts.test"] })).toBe(false);
    expect(stepCommandConfirmed(index, { command: "npm ci && npm test", evidence: ["package.json:scripts.test"] })).toBe(false);
    expect(stepCommandConfirmed(index, { command: "echo 'npm test && npm run nonexistent'", evidence: ["package.json:scripts.test"] })).toBe(false);
    // Another suffix must be referenced by every segment of the command.
    expect(stepCommandConfirmed(index, { command: "cat .env.example && echo $DISPATCH_URL", evidence: [".env.example:DISPATCH_URL"] })).toBe(false);
    expect(stepCommandConfirmed(index, { command: "echo $DISPATCH_URL && rm -rf build", evidence: [".env.example:DISPATCH_URL"] })).toBe(false);
    // A segment referencing the token but invoking an unconfirmed script is
    // still unsupported.
    expect(stepCommandConfirmed(index, { command: "echo $DISPATCH_URL && npm run nonexistent $DISPATCH_URL", evidence: [".env.example:DISPATCH_URL"] })).toBe(false);
    // A suffix proves the token exists, not the command: mentioning it with
    // any verb (`rm -rf $DISPATCH_URL`) is not support.
    expect(stepCommandConfirmed(index, { command: "echo $DISPATCH_URL", evidence: [".env.example:DISPATCH_URL"] })).toBe(false);
    expect(stepCommandConfirmed(index, { command: "rm -rf $DISPATCH_URL", evidence: [".env.example:DISPATCH_URL"] })).toBe(false);
    expect(stepCommandConfirmed(index, { command: "npm test", evidence: [".env.example:DISPATCH_URL"] })).toBe(false);
    // A segment invoking a proven script is supported by a suffix citation
    // whose own identifier is confirmed, and a segment appearing verbatim in
    // the cited file's pinned content is supported as well.
    expect(stepCommandConfirmed(index, { command: "npm run check $DISPATCH_URL", evidence: [".env.example:DISPATCH_URL", "package.json:scripts.check"] })).toBe(true);
    expect(stepCommandConfirmed(index, { command: "DISPATCH_URL=https://example.test", evidence: [".env.example:DISPATCH_URL"] })).toBe(true);
    // Each segment supported differently: one verbatim in the cited file,
    // one invoking a cited script — neither segment alone is token support.
    expect(stepCommandConfirmed(index, { command: "DISPATCH_URL=https://example.test && npm run check", evidence: [".env.example:DISPATCH_URL", "package.json:scripts.check"] })).toBe(true);
    // A bare pinned path supports the command only when the command text
    // appears in its pinned content: naming the file's basename is not
    // support, whatever verb names it.
    expect(stepCommandConfirmed(index, { command: "gh workflow run ci.yml", evidence: ["repo:.github/workflows/ci.yml"] })).toBe(false);
    expect(stepCommandConfirmed(index, { command: "rm README.md", evidence: ["README.md"] })).toBe(false);
    // A substitution or backtick body is its own segment: a destructive
    // command hidden inside one is not confirmed by a sibling script.
    expect(stepCommandConfirmed(index, { command: "npm test $(rm -rf build)", evidence: ["package.json:scripts.test"] })).toBe(false);
    expect(stepCommandConfirmed(index, { command: "npm test `rm -rf build`", evidence: ["package.json:scripts.test"] })).toBe(false);
    expect(stepCommandConfirmed(index, { command: "echo $DISPATCH_URL $(rm -rf build)", evidence: [".env.example:DISPATCH_URL"] })).toBe(false);
    expect(criterionCommandConfirmed(index, "npm test $(rm -rf build)")).toBe(false);
    // Double quotes do not shield a substitution from grounding.
    expect(stepCommandConfirmed(index, { command: 'npm test "$(rm -rf build)"', evidence: ["package.json:scripts.test"] })).toBe(false);
    expect(stepCommandConfirmed(index, { command: 'npm test "$(npm run test)"', evidence: ["package.json:scripts.test"] })).toBe(true);
    expect(stepCommandConfirmed(index, { command: 'npm test "$(npm run test && rm -rf build)"', evidence: ["package.json:scripts.test"] })).toBe(false);
    expect(criterionCommandConfirmed(index, 'npm test "$(npm run test && rm -rf build)"')).toBe(false);
    expect(stepCommandConfirmed(index, { command: 'npm test "$(npm run test; rm -rf build)"', evidence: ["package.json:scripts.test"] })).toBe(false);
    // An escaped parenthesis is an argument, not a subshell.
    expect(stepCommandConfirmed(index, { command: String.raw`npm test -- --grep=foo\(bar\)`, evidence: ["package.json:scripts.test"] })).toBe(true);
    // An unquoted redirection rewrites the invocation, so a script citation does not confirm it.
    expect(stepCommandConfirmed(index, { command: "npm test > important-file", evidence: ["package.json:scripts.test"] })).toBe(false);
    expect(stepCommandConfirmed(index, { command: "npm test >> log", evidence: ["package.json:scripts.test"] })).toBe(false);
    expect(stepCommandConfirmed(index, { command: "npm test 2>&1", evidence: ["package.json:scripts.test"] })).toBe(false);
    expect(stepCommandConfirmed(index, { command: "npm test < input", evidence: ["package.json:scripts.test"] })).toBe(false);
    expect(stepCommandConfirmed(index, { command: "npm run check > out", evidence: [".env.example:DISPATCH_URL", "package.json:scripts.check"] })).toBe(false);
    expect(stepCommandConfirmed(index, { command: "npm test 2>&1", evidence: [".env.example:DISPATCH_URL"] })).toBe(false);
    expect(criterionCommandConfirmed(index, "npm test > important-file")).toBe(false);
    // Quoted or escaped `>` is an argument, not a redirection.
    expect(stepCommandConfirmed(index, { command: 'npm test -- --grep="a > b"', evidence: ["package.json:scripts.test"] })).toBe(true);
    expect(stepCommandConfirmed(index, { command: String.raw`npm test -- --grep=a\>b`, evidence: ["package.json:scripts.test"] })).toBe(true);
    // No command: nothing to verify. A command with no evidence: unsupported.
    expect(stepCommandConfirmed(index, { command: null, evidence: [] })).toBe(true);
    expect(stepCommandConfirmed(index, { command: "npm test", evidence: [] })).toBe(false);
  });

  it("confirms a bare-path command only from its pinned content", () => {
    const snap: GroomingEvidenceSnapshot = {
      ...base,
      sources: [
        { path: "README.md", provenance: "repository", via: "read", ref: "abc123def4567890" },
        { path: ".github/workflows/ci.yml", provenance: "repository", via: "read", ref: "abc123def4567890" },
      ],
    };
    const bareIndex = buildStepGrounding(
      buildEvidenceCatalog(
        snap,
        collectPinnedReadContent("abc123def4567890", [
          { path: "README.md", ref: "abc123def4567890", content: "# Repo\n\nRun the suite with `npm test`.", startLine: 1, endLine: 3 },
          { path: ".github/workflows/ci.yml", ref: "abc123def4567890", content: "name: CI\n# trigger: gh workflow run ci.yml", startLine: 1, endLine: 2 },
        ]),
      ),
    );
    expect(stepCommandConfirmed(bareIndex, { command: "npm test", evidence: ["README.md"] })).toBe(true);
    expect(stepCommandConfirmed(bareIndex, { command: "gh workflow run ci.yml", evidence: ["repo:.github/workflows/ci.yml"] })).toBe(true);
    expect(stepCommandConfirmed(bareIndex, { command: "rm README.md", evidence: ["README.md"] })).toBe(false);
    expect(stepCommandConfirmed(bareIndex, { command: "npm test", evidence: [".github/workflows/ci.yml"] })).toBe(false);
    // A bare path confirms the command only when the whole command text is in
    // the pinned content, compound invocations included.
    expect(stepCommandConfirmed(bareIndex, { command: "npm test && npm run nonexistent", evidence: ["README.md"] })).toBe(false);
  });

  it("confirms a criterion command only from pinned content or a proven script", () => {
    expect(criterionCommandConfirmed(index, "npm test")).toBe(true);
    expect(criterionCommandConfirmed(index, "npm run check")).toBe(true);
    expect(criterionCommandConfirmed(index, "npm run nonexistent")).toBe(false);
    expect(criterionCommandConfirmed(index, "npm ci")).toBe(false);
    expect(criterionCommandConfirmed(index, "")).toBe(false);
    // Every script a compound command invokes must be proven, not just one,
    // and a segment that invokes no script (`rm -rf build`) is unsupported.
    expect(criterionCommandConfirmed(index, "npm test && npm run nonexistent")).toBe(false);
    expect(criterionCommandConfirmed(index, "npm test && npm run check")).toBe(true);
    expect(criterionCommandConfirmed(index, "npm test && rm -rf build")).toBe(false);
  });

  it("requires every cited source and command support, not just one confirmed entry", () => {
    // One confirmed identifier among several no longer confirms the step.
    expect(
      isUngroundedStep({ kind: "verify", text: "t", command: "npm test", origin: "found", evidence: ["package.json:scripts.test", "README.md"] }, index),
    ).toBe(true);
    // An invented command citing a pinned source is unconfirmed.
    expect(
      isUngroundedStep({ kind: "verify", text: "t", command: "npm run nonexistent", origin: "found", evidence: ["package.json:scripts.test"] }, index),
    ).toBe(true);
    // A compound command whose second script invocation is unsupported is
    // unconfirmed even though the first segment invokes the cited script.
    expect(
      isUngroundedStep({ kind: "verify", text: "t", command: "npm test && npm run nonexistent", origin: "found", evidence: ["package.json:scripts.test"] }, index),
    ).toBe(true);
    // The same for a second segment that invokes no script at all.
    expect(
      isUngroundedStep({ kind: "verify", text: "t", command: "npm test && rm -rf build", origin: "found", evidence: ["package.json:scripts.test"] }, index),
    ).toBe(true);
    // A supported command with all sources confirmed is grounded.
    expect(
      isUngroundedStep({ kind: "verify", text: "t", command: "npm test", origin: "found", evidence: ["package.json:scripts.test"] }, index),
    ).toBe(false);
    // A manual step (no command) needs only its sources confirmed.
    expect(isUngroundedStep({ kind: "verify", text: "t", manual: true, evidence: ["package.json:scripts.test"] }, index)).toBe(false);
  });
});

describe("typedVerdictDependencyKeys", () => {
  const sources = [
    { path: "src/a.ts", provenance: "repository" as const, via: "read" as const, ref: "abc123def4567890" },
    { key: "github:issue:org/repo#7", provenance: "github_issue" as const, state: "open" as const, url: null, via: "read" as const, observedAt: "", ref: null },
    { key: "github:issue:org/repo#8", provenance: "github_issue" as const, state: "closed" as const, url: null, via: "read" as const, observedAt: "", ref: null },
    { key: "github:issue:org/repo#42", provenance: "github_issue" as const, state: "open" as const, url: null, via: "read" as const, observedAt: "", ref: null },
    { key: "github:pr:org/repo#12", provenance: "github_pull_request" as const, state: "open" as const, url: null, via: "read" as const, observedAt: "", ref: null },
  ];
  const catalog = buildEvidenceCatalog({ ...base, sources });
  type Dep = NonNullable<NonNullable<GroomingPlan["implementationBrief"]>["dependencies"]>[number];

  function planWith(dependencies: Dep[]): GroomingPlan {
    return { implementationBrief: { dependencies } } as unknown as GroomingPlan;
  }

  it("includes open and unknown states, excludes closed and merged", () => {
    const keys = typedVerdictDependencyKeys(
      planWith([
        { ref: "org/repo#7", state: "open", evidenceRef: "github:issue:org/repo#7" },
        { ref: "org/repo#7", state: "unknown", evidenceRef: "github:issue:org/repo#7" },
        { ref: "org/repo#8", state: "closed", evidenceRef: "github:issue:org/repo#7" },
        { ref: "org/repo#8", state: "merged", evidenceRef: "github:issue:org/repo#7" },
      ]),
      catalog,
    );
    expect(keys).toEqual(["org/repo#7"]);
  });

  it("skips a dependency with no evidenceRef (the evidence stays incomplete)", () => {
    const keys = typedVerdictDependencyKeys(
      planWith([{ ref: "other/repo#7", state: "open", evidenceRef: null }]),
      catalog,
    );
    expect(keys).toEqual([]);
  });

  it("skips non-related-work, repository and unknown evidence refs", () => {
    const keys = typedVerdictDependencyKeys(
      planWith([
        { ref: "a", state: "open", evidenceRef: "repo:src/a.ts" },
        { ref: "b", state: "open", evidenceRef: "issue" },
        { ref: "c", state: "open", evidenceRef: "comment:1" },
        { ref: "d", state: "open", evidenceRef: "github:issue:nowhere/else#1" },
      ]),
      catalog,
    );
    expect(keys).toEqual([]);
  });

  it("skips pull-request evidence refs", () => {
    const keys = typedVerdictDependencyKeys(
      planWith([{ ref: "org/repo#12", state: "open", evidenceRef: "github:pr:org/repo#12" }]),
      catalog,
    );
    expect(keys).toEqual([]);
  });

  it("dedupes, excludes the issue's own key and enforces the cap", () => {
    const manySources = [
      ...Array.from({ length: MAX_BASELINE_DEPENDENCIES + 5 }, (_, i) => ({
        key: `github:issue:org/repo#${i + 1}`,
        provenance: "github_issue" as const,
        state: "open" as const,
        url: null,
        via: "read" as const,
        observedAt: "",
        ref: null as null,
      })),
      // The groomed issue itself (#42), cited twice below.
      { key: "github:issue:org/repo#42", provenance: "github_issue" as const, state: "open" as const, url: null, via: "read" as const, observedAt: "", ref: null },
    ];
    const manyCatalog = buildEvidenceCatalog({ ...base, sources: manySources });
    const deps: Dep[] = manySources.map((source) => ({
      ref: source.key,
      state: "open" as const,
      evidenceRef: source.key,
    }));
    deps.push({ ref: "dup", state: "unknown", evidenceRef: "github:issue:org/repo#42" });

    const keys = typedVerdictDependencyKeys(planWith(deps), manyCatalog);
    expect(keys).not.toContain("org/repo#42");
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys).toHaveLength(MAX_BASELINE_DEPENDENCIES);
  });
});
