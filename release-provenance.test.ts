// @vitest-environment node
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Release conveyance (#1724): every published release has to carry its own
// source plus a provenance file naming the image and chart digests, and the
// operator docs have to say how to check both. These guards pin that contract
// statically; the workflow itself is exercised by the Publish Source run.

const read = (...segments: string[]) => readFileSync(join(process.cwd(), ...segments), "utf8");

const publishSource = read(".github/workflows/publish-source.yml");
const publishRelease = read(".github/workflows/publish-release.yml");
const publishChart = read(".github/workflows/publish-chart.yaml");
const imageWorkflow = read(".github/workflows/image.yaml");
const operations = read("docs/operations.md");
const licensing = read("docs/licensing.md");
const notice = read("NOTICE");

describe("release source archive and provenance (#1724)", () => {
  it("runs for every published release and stays re-runnable", () => {
    // release-please and publish-release.yml both publish with an App token, so
    // the release event is the one trigger that covers both paths.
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
    // LFS-tracked files would archive as pointers, not as corresponding source.
    expect(publishSource).toContain("filter=lfs");
  });

  it("names the version, tag, commit and every artifact digest in the file", () => {
    expect(publishSource).toContain("dispatch-provenance-${VERSION}.json");
    for (const arg of ["version", "tag", "commit", "sourceSha256", "imageDigest", "mcpDigest", "chartDigest"]) {
      expect(publishSource).toContain(`--arg ${arg}`);
    }
    // The gate is what keeps a partially resolved run from publishing a file
    // with a hole in it.
    expect(publishSource).toMatch(/\.source\.sha256 \| test\("\^\[0-9a-f\]\{64\}\$"\)/);
    expect(publishSource).toMatch(/\.image\.digest \| test\("\^sha256:\[0-9a-f\]\{64\}\$"\)/);
    expect(publishSource).toMatch(/\.mcpImage\.digest \| test\("\^sha256:\[0-9a-f\]\{64\}\$"\)/);
    expect(publishSource).toMatch(/\.chart\.digest \| test\("\^sha256:\[0-9a-f\]\{64\}\$"\)/);
  });

  it("reads registry digests instead of assuming them, and pushes nothing", () => {
    expect(publishSource).toContain("docker-content-digest:");
    expect(publishSource).toMatch(/\/manifests\/\$\{reference\}/);
    // A pull scope the Actions token is not granted has to fall back to an
    // anonymous token rather than stall until the wait expires.
    expect(publishSource).toContain('manifest_headers "$path" "$reference" no');
    // A run that cannot observe every digest publishes no provenance at all:
    // the wait ends in a non-zero exit before any asset is uploaded.
    expect(publishSource).toMatch(/while :; do/);
    expect(publishSource).toMatch(/No digest after[\s\S]{0,400}exit 1\s*\n\s*fi\s*\n\s*sleep 30/);
    expect(publishSource).not.toMatch(/helm push|docker push|build-push-action/);
  });

  it("attaches both assets idempotently", () => {
    expect(publishSource).toMatch(/gh release upload "\$TAG"[\s\S]*--clobber/);
  });

  it("points at the same artifact references the publishing workflows use", () => {
    expect(imageWorkflow).toMatch(/IMAGE_NAME:\s*ghcr\.io\/\$\{\{\s*github\.repository\s*\}\}/);
    expect(imageWorkflow).toMatch(/images:\s*\$\{\{\s*env\.IMAGE_NAME\s*\}\}-mcp/);
    // helm appends the chart name to the push target, so the published chart is
    // oci://ghcr.io/misospace/charts/dispatch:<version>.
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

describe("operator-facing release documentation (#1724)", () => {
  it("names the downloaded artifacts and the digest checks", () => {
    expect(operations).toContain("dispatch-source-<version>.tar.gz");
    expect(operations).toContain("dispatch-provenance-<version>.json");
    expect(operations).toContain("sha256sum --check");
    expect(operations).toContain("docker-content-digest");
    expect(operations).toContain("jq -r .commit");
  });

  it("states the operator responsibilities for accepting a release", () => {
    expect(operations).toContain("Accepting an upstream release");
    expect(operations).toContain("Deploy by digest");
    expect(operations).toContain("Record the accepted digests");
    expect(operations).toContain("do not deploy");
  });

  it("keeps licensing.md and NOTICE pointing at the per-release source", () => {
    expect(licensing).toContain("dispatch-source-<version>.tar.gz");
    expect(licensing).toContain("operations.md");
    expect(notice).toContain("dispatch-source-<version>.tar.gz");
    expect(notice).toContain("dispatch-provenance-<version>.json");
  });
});
