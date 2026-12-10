// @vitest-environment node
import { describe, expect, it } from "vitest";
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import {
  PROVENANCE_SCHEMA,
  buildProvenanceRecord,
  observationsComplete,
  assetDisposition,
  provenanceBinding,
  bindingsMatch,
} from "./scripts/release-provenance.mjs";

// Release conveyance (#1724): every published release carries its own source plus
// a provenance file, the source is attached before any digest is resolved, and the
// provenance is a timestamped observation of the mutable version tags rather than a
// verified commit-to-artifact binding. These guards pin the record builder and the
// binding predicates as units, the workflow and docs as static contracts, and the
// missing-chart and conflicting-binding cases as executable behavior.

const read = (...segments: string[]) => readFileSync(join(process.cwd(), ...segments), "utf8");

const publishSource = read(".github/workflows/publish-source.yml");
const publishRelease = read(".github/workflows/publish-release.yml");
const publishChart = read(".github/workflows/publish-chart.yaml");
const imageWorkflow = read(".github/workflows/image.yaml");
const operations = read("docs/operations.md");
const licensing = read("docs/licensing.md");
const notice = read("NOTICE");

const SCRIPT = join(process.cwd(), "scripts", "release-provenance.mjs");

const HEX64 = (c: string) => c.repeat(64);
const COMMIT = "d3b76591c4e09f88b9d0e556da8382e4595776ed";

function validInput(overrides: Record<string, string> = {}): Record<string, string> {
  return {
    repository: "misospace/dispatch",
    version: "0.5.77",
    tag: "v0.5.77",
    commit: COMMIT,
    sourceName: "dispatch-source-0.5.77.tar.gz",
    sourceSha256: HEX64("a"),
    imageRef: "ghcr.io/misospace/dispatch:0.5.77",
    imageDigest: `sha256:${HEX64("b")}`,
    mcpRef: "ghcr.io/misospace/dispatch-mcp:0.5.77",
    mcpDigest: `sha256:${HEX64("c")}`,
    chartRef: "oci://ghcr.io/misospace/charts/dispatch:0.5.77",
    chartDigest: `sha256:${HEX64("d")}`,
    releaseUrl: "https://github.com/misospace/dispatch/releases/tag/v0.5.77",
    observedBy: "https://github.com/misospace/dispatch/actions/runs/1",
    generatedAt: "2026-12-10T00:00:00Z",
    ...overrides,
  };
}

// --- record builder --------------------------------------------------------

describe("release provenance record builder (#1724)", () => {
  it("emits the narrowed schema with the commit bound to the source", () => {
    const record = buildProvenanceRecord(validInput());
    expect(record.schema).toBe(PROVENANCE_SCHEMA);
    expect(record.version).toBe("0.5.77");
    expect(record.tag).toBe("v0.5.77");
    // The commit lives under source: the archive is git archive of that commit, so
    // this is the one real commit binding the record makes.
    expect(record.source.commit).toBe(COMMIT);
    expect(record.source.sha256).toBe(HEX64("a"));
    expect(record.source.prefix).toBe("dispatch-0.5.77/");
  });

  it("scopes the registry digests as observations, not a verified binding", () => {
    const record = buildProvenanceRecord(validInput());
    expect(record.registryObservations).toBeDefined();
    expect(record.registryObservations.image).toEqual({
      reference: "ghcr.io/misospace/dispatch:0.5.77",
      digest: `sha256:${HEX64("b")}`,
    });
    expect(record.registryObservations.chart).toEqual({
      reference: "oci://ghcr.io/misospace/charts/dispatch:0.5.77",
      digest: `sha256:${HEX64("d")}`,
    });
    // The note is what stops the file from over-claiming: a version tag is mutable,
    // so the digests are an observation, not proof the commit built them.
    expect(record.registryObservations.note).toMatch(/mutable version tags/);
    expect(record.registryObservations.note).toMatch(/does not verify/);
  });

  it("refuses to emit a record when a required field is missing", () => {
    for (const field of ["version", "tag", "commit", "sourceSha256", "chartDigest"]) {
      const input = validInput();
      delete input[field];
      expect(() => buildProvenanceRecord(input)).toThrow(/missing required field/);
    }
  });

  it("refuses a malformed source sha256 or registry digest", () => {
    expect(() => buildProvenanceRecord(validInput({ sourceSha256: "nothex" }))).toThrow(
      /source sha256 is not 64 hex/,
    );
    expect(() => buildProvenanceRecord(validInput({ chartDigest: "sha256:short" }))).toThrow(
      /registry observations incomplete or malformed.*chart/,
    );
    // An empty digest is the missing-chart case at the record level: it never builds.
    expect(() => buildProvenanceRecord(validInput({ chartDigest: "" }))).toThrow();
  });
});

// --- binding predicates ----------------------------------------------------

describe("release provenance predicates (#1724)", () => {
  it("treats observations as complete only when all three digests resolve", () => {
    const complete = {
      image: `sha256:${HEX64("b")}`,
      mcpImage: `sha256:${HEX64("c")}`,
      chart: `sha256:${HEX64("d")}`,
    };
    expect(observationsComplete(complete)).toBe(true);
    // The missing-chart case: source can be attached, but provenance is incomplete
    // so no claim is made.
    expect(observationsComplete({ ...complete, chart: "" })).toBe(false);
    expect(observationsComplete({ ...complete, image: undefined })).toBe(false);
    expect(observationsComplete({ ...complete, mcpImage: "not-a-digest" })).toBe(false);
    expect(observationsComplete(null)).toBe(false);
  });

  it("classifies an existing asset as absent, match, or conflict", () => {
    expect(assetDisposition(null, HEX64("a"))).toBe("absent");
    expect(assetDisposition("", HEX64("a"))).toBe("absent");
    expect(assetDisposition(HEX64("a"), HEX64("a"))).toBe("match");
    // A differing archive for the same name is never blindly replaced.
    expect(assetDisposition(HEX64("a"), HEX64("e"))).toBe("conflict");
  });

  it("matches bindings on the release, ignoring per-run fields", () => {
    const a = buildProvenanceRecord(validInput());
    const b = buildProvenanceRecord(
      validInput({ generatedAt: "2030-01-01T00:00:00Z", observedBy: "another-run" }),
    );
    expect(bindingsMatch(a, b)).toBe(true);
    expect(provenanceBinding(a)).toEqual(provenanceBinding(b));
  });

  it("reads a changed digest, commit, or reference as a conflicting binding", () => {
    const a = buildProvenanceRecord(validInput());
    const movedChart = buildProvenanceRecord(validInput({ chartDigest: `sha256:${HEX64("e")}` }));
    const movedCommit = buildProvenanceRecord(validInput({ commit: "f".repeat(40) }));
    expect(bindingsMatch(a, movedChart)).toBe(false);
    expect(bindingsMatch(a, movedCommit)).toBe(false);
  });
});

// --- CLI (the code path the workflow runs) ---------------------------------

function runScript(args: string[], extraEnv: Record<string, string> = {}) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: "utf8",
    // Spread the ambient env so the augmented ProcessEnv (NODE_ENV required) is
    // satisfied, then layer the script's inputs on top.
    env: { ...process.env, ...extraEnv },
  });
}

const buildEnv = (overrides: Record<string, string> = {}) => ({
  REGISTRY_HOST: "ghcr.io",
  IMAGE_PATH: "misospace/dispatch",
  MCP_IMAGE_PATH: "misospace/dispatch-mcp",
  CHART_PATH: "misospace/charts/dispatch",
  VERSION: "0.5.77",
  TAG: "v0.5.77",
  COMMIT,
  SOURCE_NAME: "dispatch-source-0.5.77.tar.gz",
  SOURCE_SHA256: HEX64("a"),
  IMAGE_DIGEST: `sha256:${HEX64("b")}`,
  MCP_DIGEST: `sha256:${HEX64("c")}`,
  CHART_DIGEST: `sha256:${HEX64("d")}`,
  GITHUB_REPOSITORY: "misospace/dispatch",
  GITHUB_SERVER_URL: "https://github.com",
  GITHUB_RUN_ID: "123",
  ...overrides,
});

describe("release provenance CLI (#1724)", () => {
  it("build writes a valid narrowed record to --out", () => {
    const dir = mkdtempSync(join(tmpdir(), "dispatch-prov-"));
    const out = join(dir, "provenance.json");
    try {
      const result = runScript(["build", "--out", out], buildEnv());
      expect(result.status).toBe(0);
      const record = JSON.parse(readFileSync(out, "utf8"));
      expect(record.schema).toBe(PROVENANCE_SCHEMA);
      expect(record.source.commit).toBe(COMMIT);
      expect(record.registryObservations.note).toMatch(/mutable version tags/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("build fails closed when the chart digest never resolved", () => {
    const dir = mkdtempSync(join(tmpdir(), "dispatch-prov-"));
    const out = join(dir, "provenance.json");
    try {
      const result = runScript(["build", "--out", out], buildEnv({ CHART_DIGEST: "" }));
      expect(result.status).not.toBe(0);
      // No record is written, so the release makes no provenance claim.
      expect(() => readFileSync(out, "utf8")).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("disposition prints the verdict for the workflow to branch on", () => {
    expect(runScript(["disposition", "--existing", "", "--computed", HEX64("a")]).stdout.trim()).toBe("absent");
    expect(runScript(["disposition", "--existing", HEX64("a"), "--computed", HEX64("a")]).stdout.trim()).toBe("match");
    const conflict = runScript(["disposition", "--existing", HEX64("a"), "--computed", HEX64("e")]);
    expect(conflict.stdout.trim()).toBe("conflict");
    // A successful query exits 0 even for a conflict so `set -e` callers can capture
    // it and print their own diagnostic; the word carries the verdict.
    expect(conflict.status).toBe(0);
  });

  it("check-binding keeps a matching record and flags a conflicting one", () => {
    const dir = mkdtempSync(join(tmpdir(), "dispatch-prov-"));
    try {
      const candidate = join(dir, "candidate.json");
      writeFileSync(candidate, `${JSON.stringify(buildProvenanceRecord(validInput()), null, 2)}\n`);
      const same = join(dir, "same.json");
      const sameRecord = buildProvenanceRecord(
        validInput({ generatedAt: "2030-01-01T00:00:00Z", observedBy: "x" }),
      );
      writeFileSync(same, `${JSON.stringify(sameRecord, null, 2)}\n`);
      expect(runScript(["check-binding", "--existing", same, "--candidate", candidate]).status).toBe(0);
      const conflict = join(dir, "conflict.json");
      const conflictRecord = buildProvenanceRecord(validInput({ chartDigest: `sha256:${HEX64("e")}` }));
      writeFileSync(conflict, `${JSON.stringify(conflictRecord, null, 2)}\n`);
      const result = runScript(["check-binding", "--existing", conflict, "--candidate", candidate]);
      expect(result.status).toBe(1);
      expect(result.stderr).toMatch(/not replacing it/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// --- Publish Source workflow contract --------------------------------------

describe("Publish Source workflow (#1724)", () => {
  it("runs for every published release and stays re-runnable", () => {
    expect(publishSource).toMatch(/^\s*release:\s*\n\s*types: \[published\]/m);
    expect(publishSource).toMatch(/^\s*workflow_dispatch:/m);
    expect(publishRelease).toContain("publish-source.yml");
  });

  it("holds the workflow read-only except for the release assets", () => {
    expect(publishSource).toMatch(/^permissions: \{\}$/m);
    expect(publishSource).toMatch(/contents: write\n\s*packages: read/);
  });

  it("packages the tagged commit with normalized ownership", () => {
    expect(publishSource).toContain('git archive --format=tar --prefix="dispatch-${VERSION}/"');
    expect(publishSource).toContain("gzip -cn");
    expect(publishSource).toContain("dispatch-source-${VERSION}.tar.gz");
  });

  it("proves the archive is the whole tagged tree and carries the license", () => {
    expect(publishSource).toContain("git ls-tree -r --name-only HEAD");
    expect(publishSource).toMatch(/for required in LICENSE NOTICE/);
    expect(publishSource).toContain("filter=lfs");
  });

  it("attaches the source before resolving any digest, and the provenance after", () => {
    const sourceAttach = publishSource.indexOf("- name: Attach the source archive");
    const digestResolve = publishSource.indexOf("- name: Resolve image and chart digests");
    const provenanceWrite = publishSource.indexOf("- name: Write the release provenance file");
    const provenanceAttach = publishSource.indexOf("- name: Attach the provenance file");
    expect(sourceAttach).toBeGreaterThan(-1);
    expect(digestResolve).toBeGreaterThan(-1);
    expect(provenanceWrite).toBeGreaterThan(-1);
    expect(provenanceAttach).toBeGreaterThan(-1);
    // Source is conveyed before the digests, so a missing sibling still leaves the
    // release with its source; only the provenance waits on the digests.
    expect(sourceAttach).toBeLessThan(digestResolve);
    expect(digestResolve).toBeLessThan(provenanceWrite);
    expect(provenanceWrite).toBeLessThan(provenanceAttach);
  });

  it("verifies an existing asset against what it would publish, never blindly replacing", () => {
    // The source archive is checked byte-for-byte via the disposition predicate and
    // a conflict fails the run instead of overwriting.
    expect(publishSource).toContain("release-provenance.mjs disposition");
    expect(publishSource).toMatch(/conflict\)[\s\S]{0,400}exit 1/);
    // The provenance record is checked for a conflicting binding before any upload.
    expect(publishSource).toContain("release-provenance.mjs check-binding");
    // No blind --clobber on either upload: an asset is only uploaded when absent.
    expect(publishSource).not.toContain("--clobber");
  });

  it("reads registry digests instead of assuming them, and pushes nothing", () => {
    expect(publishSource).toContain("docker-content-digest:");
    expect(publishSource).toMatch(/\/manifests\/\$\{reference\}/);
    expect(publishSource).toContain('manifest_headers "$path" "$reference" no');
    expect(publishSource).toMatch(/while :; do/);
    expect(publishSource).toMatch(/No digest after[\s\S]{0,600}exit 1\s*\n\s*fi\s*\n\s*sleep 30/);
    expect(publishSource).not.toMatch(/helm push|docker push|build-push-action/);
  });

  it("builds the provenance through the tested script, not inline jq", () => {
    expect(publishSource).toContain("release-provenance.mjs build");
    // The record shape and its validation live in the script; the workflow does not
    // assemble the JSON itself.
    expect(publishSource).not.toMatch(/jq -n[\s\S]{0,200}release-provenance/);
  });

  it("points at the same artifact references the publishing workflows use", () => {
    expect(imageWorkflow).toMatch(/IMAGE_NAME:\s*ghcr\.io\/\$\{\{\s*github\.repository\s*\}\}/);
    expect(imageWorkflow).toMatch(/images:\s*\$\{\{\s*env\.IMAGE_NAME\s*\}\}-mcp/);
    expect(publishChart).toMatch(/helm push\s+"\S+"\s+oci:\/\/ghcr\.io\/misospace\/charts\b/);
    expect(publishSource).toMatch(
      /CHART_PATH:\s*\$\{\{\s*github\.repository_owner\s*\}\}\/charts\/dispatch/,
    );
    for (const reference of [
      "ghcr.io/misospace/dispatch:<version>",
      "ghcr.io/misospace/dispatch-mcp:<version>",
      "oci://ghcr.io/misospace/charts/dispatch:<version>",
    ]) {
      expect(operations).toContain(reference);
    }
  });
});

// --- operator-facing documentation -----------------------------------------

describe("operator-facing release documentation (#1724)", () => {
  it("names the downloaded artifacts and the digest checks", () => {
    expect(operations).toContain("dispatch-source-<version>.tar.gz");
    expect(operations).toContain("dispatch-provenance-<version>.json");
    expect(operations).toContain("sha256sum --check");
    expect(operations).toContain("docker-content-digest");
    expect(operations).toContain("jq -r .source.commit");
  });

  it("separates source availability from provenance completeness", () => {
    // The source is attached before the digests; a release can carry the source and
    // still lack a provenance file.
    expect(operations).toMatch(/attaches the source archive as soon as it is packaged/i);
    expect(operations).toMatch(/keeps the source archive, and no provenance claim/i);
    expect(operations).toMatch(/Source availability and provenance completeness are therefore separate/i);
  });

  it("describes the provenance as a timestamped observation, not verified provenance", () => {
    expect(operations).toMatch(/timestamped observation, not a verified build provenance/i);
    expect(operations).toMatch(/registryObservations\.note/);
    expect(licensing).toMatch(/not a verified binding to that commit/i);
  });

  it("clarifies what the documented archive check verifies", () => {
    // The check proves the version stamp and the named commit; it does not re-derive
    // the archive from Git.
    expect(operations).toMatch(/does not re-derive the\s+archive from Git/i);
    expect(operations).toMatch(/stamped with the release version/i);
  });

  it("states the operator responsibilities for accepting a release", () => {
    expect(operations).toContain("Accepting an upstream release");
    expect(operations).toContain("Deploy by digest");
    expect(operations).toContain("Record the accepted digests");
    expect(operations).toContain("do not deploy");
  });

  it("keeps the accepting section from claiming a deployed-source identity", () => {
    // The archive names the tagged commit and the file records tag observations, so
    // neither states what a running installation executes. The operator instruction
    // must say that and send the reader to the pinned digest instead.
    expect(operations).not.toMatch(/state which source revision that installation runs/i);
    expect(operations).toMatch(/do not prove that a running installation executes that source/i);
    expect(operations).toMatch(/compare the digest you pinned in step 1/i);
  });

  it("keeps licensing.md and NOTICE pointing at the per-release source", () => {
    expect(licensing).toContain("dispatch-source-<version>.tar.gz");
    expect(licensing).toContain("operations.md");
    expect(notice).toContain("dispatch-source-<version>.tar.gz");
    expect(notice).toContain("dispatch-provenance-<version>.json");
  });
});