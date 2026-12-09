// @vitest-environment node
import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CHART_LICENSE_ANNOTATION,
  EXPECTED_LICENSE,
  IMAGE_DOC_DIR,
  OCI_LICENSE_LABEL,
  REQUIRED_DOC_FILES,
  SHIPPED_STAGES,
  THIRD_PARTY_CHART,
  dockerfileStageBody,
  evaluateChartMetadata,
  evaluateDockerfileConveyance,
  evaluateLicenseBundle,
} from "./scripts/license-verify.mjs";

// #1722: the artifact-level license gate. AGPL conveyance depends on the
// published images carrying LICENSE + NOTICE under /usr/share/doc/dispatch and
// on the chart advertising the license it ships under. These guards pin the
// script's pure evaluators, the real repository state, and the CI wiring in
// .github/workflows/image.yaml.

type Check = { name: string; ok: boolean; note?: string };
type Verdict = { ok: boolean; checks: Check[] };

function failedNames(result: Verdict): string[] {
  return result.checks.filter((c) => !c.ok).map((c) => c.name);
}

const GATE_SCRIPT_PATH = join(process.cwd(), "scripts", "license-verify.mjs");
const WORKFLOW_PATH = join(process.cwd(), ".github", "workflows", "image.yaml");

function readRepoFile(...segments: string[]): string {
  return readFileSync(join(process.cwd(), ...segments), "utf8");
}

describe("license gate exported constants (#1722)", () => {
  it("pins the identifiers every artifact must carry", () => {
    expect(EXPECTED_LICENSE).toBe("AGPL-3.0-only");
    expect(IMAGE_DOC_DIR).toBe("/usr/share/doc/dispatch");
    expect(OCI_LICENSE_LABEL).toBe("org.opencontainers.image.licenses");
    expect(CHART_LICENSE_ANNOTATION).toBe("artifacthub.io/license");
    expect(THIRD_PARTY_CHART).toEqual({
      name: "common",
      repository: "https://bjw-s-labs.github.io/helm-charts",
    });
    expect([...REQUIRED_DOC_FILES]).toEqual(["LICENSE", "NOTICE"]);
    expect([...SHIPPED_STAGES]).toEqual(["runner", "mcp"]);
  });
});

// --- license bundle -------------------------------------------------------

const AGPL_HEADER = "GNU AFFERO GENERAL PUBLIC LICENSE\nVersion 3, 19 November 2007\n\n";

function licenseText(bodyChars = 20000): string {
  return AGPL_HEADER + "x".repeat(bodyChars);
}

const GOOD_NOTICE =
  "Copyright 2026 The Dispatch contributors.\n" +
  "Dispatch is distributed under AGPL-3.0-only. Independently licensed " +
  "third-party components retain their respective terms.\n";

function bundle(
  files: Record<"LICENSE" | "NOTICE", string | null>,
  ociLicense?: string,
): Verdict {
  return evaluateLicenseBundle({ where: "fixture", files, ociLicense });
}

function goodFiles(): Record<"LICENSE" | "NOTICE", string | null> {
  return { LICENSE: licenseText(), NOTICE: GOOD_NOTICE };
}

describe("evaluateLicenseBundle: current repository state (#1722)", () => {
  it("passes against the real root LICENSE + NOTICE", () => {
    const result = bundle({
      LICENSE: readRepoFile("LICENSE"),
      NOTICE: readRepoFile("NOTICE"),
    });
    expect(failedNames(result)).toEqual([]);
    expect(result.ok).toBe(true);
  });
});

describe("evaluateLicenseBundle negatives (#1722)", () => {
  it("fails on a missing LICENSE", () => {
    const files = goodFiles();
    files.LICENSE = null;
    const result = bundle(files);
    expect(result.ok).toBe(false);
    expect(failedNames(result)).toEqual(["LICENSE"]);
  });

  it("fails on a missing NOTICE", () => {
    const files = goodFiles();
    files.NOTICE = null;
    const result = bundle(files);
    expect(result.ok).toBe(false);
    expect(failedNames(result)).toEqual(["NOTICE"]);
  });

  it("fails on a blank (whitespace-only) file", () => {
    const files = goodFiles();
    files.LICENSE = "   \n\t  \n";
    const result = bundle(files);
    expect(result.ok).toBe(false);
    expect(failedNames(result)).toEqual(["LICENSE"]);
  });

  it("fails on a LICENSE that does not open with the AGPL header", () => {
    const files = goodFiles();
    files.LICENSE =
      "MIT License\n\nPermission is hereby granted, free of charge...\n" +
      "x".repeat(20000);
    const result = bundle(files);
    expect(result.ok).toBe(false);
    expect(failedNames(result)).toContain("LICENSE is AGPL-3.0");
  });

  it("fails on a LICENSE truncated below the full-text floor", () => {
    const files = goodFiles();
    files.LICENSE = licenseText(100);
    const result = bundle(files);
    expect(result.ok).toBe(false);
    expect(failedNames(result)).toEqual(["LICENSE is AGPL-3.0"]);
  });

  it("fails on a NOTICE that does not name the license id", () => {
    const files = goodFiles();
    files.NOTICE =
      "Copyright 2026 The Dispatch contributors.\n" +
      "Third-party components retain their respective terms.\n";
    const result = bundle(files);
    expect(result.ok).toBe(false);
    expect(failedNames(result)).toEqual(["NOTICE names the license"]);
  });

  it("fails on a NOTICE without a copyright line", () => {
    const files = goodFiles();
    files.NOTICE =
      "Dispatch is distributed under AGPL-3.0-only. Independently licensed " +
      "third-party components retain their respective terms.\n";
    const result = bundle(files);
    expect(result.ok).toBe(false);
    expect(failedNames(result)).toEqual(["NOTICE carries attribution"]);
  });

  it("fails on a NOTICE without the third-party terms statement", () => {
    const files = goodFiles();
    files.NOTICE =
      "Copyright 2026 The Dispatch contributors.\n" +
      "Dispatch is distributed under AGPL-3.0-only.\n";
    const result = bundle(files);
    expect(result.ok).toBe(false);
    expect(failedNames(result)).toEqual([
      "NOTICE preserves third-party terms",
    ]);
  });

  it("fails on an empty OCI license label", () => {
    const result = bundle(goodFiles(), "");
    expect(result.ok).toBe(false);
    expect(failedNames(result)).toEqual(["OCI license label"]);
  });

  it('fails on the Docker "<no value>" OCI license label', () => {
    const result = bundle(goodFiles(), "<no value>");
    expect(result.ok).toBe(false);
    expect(failedNames(result)).toEqual(["OCI license label"]);
  });

  it("fails on an OCI license label other than AGPL-3.0-only", () => {
    const result = bundle(goodFiles(), "MIT");
    expect(result.ok).toBe(false);
    expect(failedNames(result)).toEqual(["OCI license label"]);
  });

  it("skips the OCI license label when none was supplied", () => {
    const result = evaluateLicenseBundle({
      where: "fixture",
      files: goodFiles(),
      ociLicense: undefined,
    });
    expect(failedNames(result)).toEqual([]);
    expect(result.ok).toBe(true);
  });
});

describe("evaluateLicenseBundle tracked-source comparison (#1722)", () => {
  const full = licenseText(30000);

  it("passes when the copies are byte-identical to the tracked files", () => {
    const files = goodFiles();
    const result = evaluateLicenseBundle({
      where: "fixture",
      files,
      trackedFiles: { LICENSE: files.LICENSE, NOTICE: files.NOTICE },
    });
    expect(failedNames(result)).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it("fails when the image LICENSE copy is truncated above the length threshold", () => {
    // 25000 chars clears the 20000-char floor, so only the byte comparison
    // can catch this silent truncation.
    const result = evaluateLicenseBundle({
      where: "fixture",
      files: { LICENSE: full.slice(0, 25000), NOTICE: GOOD_NOTICE },
      trackedFiles: { LICENSE: full, NOTICE: GOOD_NOTICE },
    });
    expect(failedNames(result)).toEqual(["LICENSE matches tracked source"]);
  });

  it("fails when a tracked file is unreadable", () => {
    const files = goodFiles();
    const result = evaluateLicenseBundle({
      where: "fixture",
      files,
      trackedFiles: { LICENSE: null, NOTICE: files.NOTICE },
    });
    expect(failedNames(result)).toEqual(["LICENSE matches tracked source"]);
  });

  it("adds no comparison checks when trackedFiles is absent", () => {
    const result = bundle(goodFiles());
    expect(
      result.checks.some((check) => check.name.includes("matches tracked source")),
    ).toBe(false);
  });

  it("does not double-report a missing file", () => {
    const files = goodFiles();
    files.LICENSE = null;
    const result = evaluateLicenseBundle({
      where: "fixture",
      files,
      trackedFiles: { LICENSE: full, NOTICE: files.NOTICE },
    });
    expect(failedNames(result)).toEqual(["LICENSE"]);
  });
});

// --- Dockerfile conveyance ------------------------------------------------

describe("evaluateDockerfileConveyance (#1722)", () => {
  it("passes against the real Dockerfile", () => {
    const result = evaluateDockerfileConveyance({
      dockerfile: readRepoFile("Dockerfile"),
    });
    expect(failedNames(result)).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it("extracts a stage body only up to the next FROM", () => {
    const dockerfile = [
      "FROM base AS deps",
      "RUN a",
      "FROM deps AS runner",
      "RUN b",
      "FROM other AS mcp",
      "RUN c",
    ].join("\n");
    expect(dockerfileStageBody(dockerfile, "runner")).toBe("\nRUN b\n");
    expect(dockerfileStageBody(dockerfile, "mcp")).toBe("\nRUN c");
    expect(dockerfileStageBody(dockerfile, "absent")).toBeNull();
  });

  it("fails when a shipped stage drops the license COPY or the OCI label", () => {
    const dockerfile = readRepoFile("Dockerfile");
    const withoutCopy = dockerfile.replace(
      `COPY LICENSE NOTICE ${IMAGE_DOC_DIR}/`,
      "COPY README.md /tmp/",
    );
    const copyResult = evaluateDockerfileConveyance({ dockerfile: withoutCopy });
    expect(copyResult.ok).toBe(false);
    expect(failedNames(copyResult)).toContain(
      `Dockerfile stage runner: license bundle copied`,
    );

    const withoutLabel = dockerfile.replace(
      `${OCI_LICENSE_LABEL}="${EXPECTED_LICENSE}"`,
      `${OCI_LICENSE_LABEL}="MIT"`,
    );
    const labelResult = evaluateDockerfileConveyance({ dockerfile: withoutLabel });
    expect(labelResult.ok).toBe(false);
    expect(failedNames(labelResult)).toContain(
      `Dockerfile stage runner: OCI license label`,
    );
  });
});

// --- chart metadata -------------------------------------------------------

function chartYaml(opts: {
  license?: string | null;
  annotation?: string | null;
  deps?: string;
}): string {
  const lines = ["apiVersion: v2", "name: dispatch"];
  if (opts.license !== null) {
    lines.push(`license: ${opts.license ?? EXPECTED_LICENSE}`);
  }
  if (opts.annotation !== null) {
    lines.push("annotations:");
    lines.push(
      `  ${CHART_LICENSE_ANNOTATION}: ${opts.annotation ?? EXPECTED_LICENSE}`,
    );
  }
  lines.push("dependencies:");
  lines.push(opts.deps ?? indentDep("  "));
  return lines.join("\n") + "\n";
}

function indentDep(indent: string, version = "5.3.0"): string {
  return (
    `${indent}- name: ${THIRD_PARTY_CHART.name}\n` +
    `${indent}  repository: ${THIRD_PARTY_CHART.repository}\n` +
    `${indent}  version: ${version}`
  );
}

const GOOD_LOCK =
  "dependencies:\n" +
  indentDep("", "5.3.0") +
  "\ndigest: sha256:33abae96210356a5410daa3fa30caa0efffb1ad87de86d809c909279e7017b53\n" +
  'generated: "2026-10-10T12:21:36.050663031Z"\n';

function chart(chartOverrides: Parameters<typeof chartYaml>[0], lockYaml: string | null = GOOD_LOCK): Verdict {
  return evaluateChartMetadata({ chartYaml: chartYaml(chartOverrides), lockYaml });
}

describe("evaluateChartMetadata: current repository state (#1722)", () => {
  it("passes against the real Chart.yaml + Chart.lock", () => {
    const result = evaluateChartMetadata({
      chartYaml: readRepoFile("charts", "dispatch", "Chart.yaml"),
      lockYaml: readRepoFile("charts", "dispatch", "Chart.lock"),
    });
    expect(failedNames(result)).toEqual([]);
    expect(result.ok).toBe(true);
  });
});

describe("cross-file license id consistency (#1722)", () => {
  it("Chart.yaml license equals EXPECTED_LICENSE, package.json license, and appears in NOTICE", () => {
    const chartLicense = /^license:[ \t]*(.+)$/m.exec(
      readRepoFile("charts", "dispatch", "Chart.yaml"),
    );
    expect(chartLicense, "Chart.yaml must declare a top-level license").not.toBeNull();
    const packageLicense = JSON.parse(readRepoFile("package.json")).license;
    expect(chartLicense![1].trim()).toBe(EXPECTED_LICENSE);
    expect(packageLicense).toBe(EXPECTED_LICENSE);
    expect(readRepoFile("NOTICE")).toContain(EXPECTED_LICENSE);
  });
});

describe("evaluateChartMetadata negatives (#1722)", () => {
  const annotationCheck = `Chart.yaml ${CHART_LICENSE_ANNOTATION}`;
  const dependencyCheck = `Chart.yaml ${THIRD_PARTY_CHART.name} dependency`;

  it("fails on a Chart.yaml with no license field", () => {
    const result = chart({ license: null });
    expect(result.ok).toBe(false);
    expect(failedNames(result)).toEqual(["Chart.yaml license"]);
  });

  it("fails on a Chart.yaml declaring MIT", () => {
    const result = chart({ license: "MIT" });
    expect(result.ok).toBe(false);
    expect(failedNames(result)).toEqual(["Chart.yaml license"]);
  });

  it("fails when the annotations block is missing", () => {
    const result = chart({ annotation: null });
    expect(result.ok).toBe(false);
    expect(failedNames(result)).toEqual([annotationCheck]);
  });

  it("fails when the annotation is MIT while the license field is AGPL", () => {
    const result = chart({ annotation: "MIT" });
    expect(result.ok).toBe(false);
    expect(failedNames(result)).toEqual([annotationCheck]);
  });

  it("fails when the common dependency is absent", () => {
    const result = chart({
      deps: "  - name: other\n    repository: https://example.invalid/charts\n    version: 1.0.0",
    });
    expect(result.ok).toBe(false);
    expect(failedNames(result)).toEqual([dependencyCheck]);
  });

  it("fails when two common entries are declared", () => {
    const result = chart({ deps: `${indentDep("  ")}\n${indentDep("  ")}` });
    expect(result.ok).toBe(false);
    expect(failedNames(result)).toEqual([dependencyCheck]);
  });

  it("fails when the common repository is swapped to another URL", () => {
    // The lock mirrors the swapped declaration, so only the repository check fails.
    const swappedDeps = `  - name: ${THIRD_PARTY_CHART.name}\n    repository: https://other.example.com/helm-charts\n    version: 5.3.0`;
    const swappedLock =
      "dependencies:\n" +
      `- name: ${THIRD_PARTY_CHART.name}\n` +
      "  repository: https://other.example.com/helm-charts\n" +
      "  version: 5.3.0\n" +
      "digest: sha256:whatever\n";
    const result = chart({ deps: swappedDeps }, swappedLock);
    expect(result.ok).toBe(false);
    expect(failedNames(result)).toEqual([
      `Chart.yaml ${THIRD_PARTY_CHART.name} repository`,
    ]);
  });

  it("fails on a range version instead of an exact pin", () => {
    // The lock mirrors the range, so only the exact-pin check fails.
    const rangeLock =
      "dependencies:\n" +
      indentDep("", "5.x") +
      "\ndigest: sha256:whatever\n";
    const result = chart({ deps: indentDep("  ", "5.x") }, rangeLock);
    expect(result.ok).toBe(false);
    expect(failedNames(result)).toEqual([
      `Chart.yaml ${THIRD_PARTY_CHART.name} version`,
    ]);
  });

  it("fails when Chart.lock is unreadable", () => {
    const result = chart({}, null);
    expect(result.ok).toBe(false);
    expect(failedNames(result)).toEqual(["Chart.lock"]);
  });

  it("fails when Chart.lock pins a different common version", () => {
    const driftedLock =
      "dependencies:\n" +
      indentDep("", "5.2.0") +
      "\ndigest: sha256:whatever\n";
    const result = chart({}, driftedLock);
    expect(result.ok).toBe(false);
    expect(failedNames(result)).toEqual(["Chart.lock"]);
  });

  it("fails when Chart.lock holds an entry Chart.yaml does not declare", () => {
    const extraLock =
      "dependencies:\n" +
      indentDep("", "5.3.0") +
      "\n" +
      indentDep("", "2.0.0").replace(THIRD_PARTY_CHART.name, "extra") +
      "\ndigest: sha256:whatever\n";
    const result = chart({}, extraLock);
    expect(result.ok).toBe(false);
    expect(failedNames(result)).toEqual(["Chart.lock"]);
  });

  it("parses both indentation styles and a trailing top-level digest key", () => {
    // Chart.yaml indents the dash; Chart.lock writes the sequence unindented
    // and follows it with `digest:` at column zero, which must not be
    // swallowed into the last dependency mapping.
    const result = chart({ deps: indentDep("  ", "5.3.0") }, GOOD_LOCK);
    expect(failedNames(result)).toEqual([]);
    expect(result.ok).toBe(true);
    const versionCheck = result.checks.find(
      (c) => c.name === `Chart.yaml ${THIRD_PARTY_CHART.name} version`,
    );
    expect(versionCheck?.ok).toBe(true);
    expect(versionCheck?.note).toBe("5.3.0");
    const lockCheck = result.checks.find((c) => c.name === "Chart.lock");
    expect(lockCheck?.ok).toBe(true);
  });
});

// --- CI wiring in .github/workflows/image.yaml ----------------------------

type WorkflowStep = { name: string; body: string };

function readWorkflowSteps(): WorkflowStep[] {
  const lines = readRepoFile(".github", "workflows", "image.yaml").split("\n");
  const steps: WorkflowStep[] = [];
  let name: string | null = null;
  let body: string[] = [];
  const flush = () => {
    if (name !== null) steps.push({ name, body: body.join("\n") });
  };
  for (const line of lines) {
    const named = /^\s*-\s+name:\s*(.*)$/.exec(line);
    if (named) {
      flush();
      name = named[1].trim();
      body = [line];
    } else if (/^\s*-\s+(uses|run):/.test(line)) {
      flush();
      name = "";
      body = [line];
    } else if (name !== null) {
      body.push(line);
    }
  }
  flush();
  return steps;
}

function imageGateSteps(label: string): WorkflowStep[] {
  return readWorkflowSteps().filter(
    (step) =>
      step.body.includes("scripts/license-verify.mjs image") &&
      step.body.includes(`--label ${label}`),
  );
}

describe("image workflow license gate wiring (#1722)", () => {
  it("names the runner and mcp license verification steps", () => {
    const names = readWorkflowSteps().map((step) => step.name);
    expect(names).toContain("Verify runner image license artifacts");
    expect(names).toContain("Verify MCP image license artifacts");
  });

  for (const label of ["runner", "mcp"]) {
    describe(`${label} image gate`, () => {
      it("runs the gate script in image mode for that label", () => {
        expect(imageGateSteps(label).length).toBeGreaterThan(0);
      });

      it("passes the extracted doc dir and the OCI license label", () => {
        for (const step of imageGateSteps(label)) {
          expect(step.body).toContain("--doc-dir");
          expect(step.body).toContain("--oci-license");
        }
      });
    });
  }

  it("extracts /usr/share/doc/dispatch from the built image with docker cp", () => {
    const workflow = readRepoFile(".github", "workflows", "image.yaml");
    expect(workflow).toContain("docker cp");
    expect(workflow).toContain(IMAGE_DOC_DIR);
  });

  it("runs the chart gate", () => {
    expect(
      readRepoFile(".github", "workflows", "image.yaml"),
    ).toContain("node scripts/license-verify.mjs chart");
  });

  it("pins the canonical OCI license id in both metadata steps", () => {
    // metadata-action copies GitHub's detected license id (AGPL-3.0) into the
    // label and build-push-action --label overrides the Dockerfile LABEL, so
    // both metadata steps must pin the canonical id or the gate goes red.
    const metaSteps = readWorkflowSteps().filter((step) =>
      step.body.includes("docker/metadata-action"),
    );
    expect(metaSteps.length).toBe(2);
    for (const step of metaSteps) {
      expect(step.body).toContain(`${OCI_LICENSE_LABEL}=${EXPECTED_LICENSE}`);
    }
  });
});

// --- CLI path handling (#1722, review minor) ---------------------------------

describe("license gate CLI path handling (#1722)", () => {
  function runGate(...args: string[]): { status: number | null; output: string } {
    const result = spawnSync(process.execPath, [GATE_SCRIPT_PATH, ...args], {
      encoding: "utf8",
    });
    return { status: result.status, output: `${result.stdout ?? ""}${result.stderr ?? ""}` };
  }

  function linkedDocDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "dispatch-license-docs-"));
    // Symlinks keep the fixture copies byte-identical to the tracked files and
    // exercise the same readFileSync path a docker-cp directory takes.
    for (const name of REQUIRED_DOC_FILES) {
      symlinkSync(join(process.cwd(), name), join(dir, name));
    }
    return dir;
  }

  it("passes image mode when the doc dir copies match the tracked files", () => {
    const dir = linkedDocDir();
    try {
      const run = runGate(
        "image",
        "--label",
        "runner",
        "--doc-dir",
        dir,
        "--oci-license",
        EXPECTED_LICENSE,
      );
      expect(run.status).toBe(0);
      expect(run.output).toContain("license gate [runner]: PASS");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails closed when the doc dir does not exist", () => {
    const run = runGate(
      "image",
      "--label",
      "runner",
      "--doc-dir",
      join(process.cwd(), "no-such-license-docs"),
      "--oci-license",
      EXPECTED_LICENSE,
    );
    expect(run.status).toBe(1);
    expect(run.output).toContain("FAIL");
  });

  it("fails closed when the doc dir path is a regular file", () => {
    const run = runGate(
      "image",
      "--label",
      "runner",
      "--doc-dir",
      join(process.cwd(), "NOTICE"),
      "--oci-license",
      EXPECTED_LICENSE,
    );
    expect(run.status).toBe(1);
    expect(run.output).toContain("FAIL");
  });

  it("fails closed when the chart dir does not exist", () => {
    const run = runGate("chart", "--chart-dir", join(process.cwd(), "no-such-chart-dir"));
    expect(run.status).toBe(1);
    expect(run.output).toContain("FAIL");
  });

  it("exits 2 with usage on missing required flags or unknown options", () => {
    expect(runGate("image").status).toBe(2);
    expect(
      runGate("image", "--label", "runner", "--doc-dir", process.cwd(), "--bogus").status,
    ).toBe(2);
  });
});

// --- portability invariant -------------------------------------------------

describe("license gate script portability (#1722)", () => {
  it("imports only node: builtins, so image-build jobs never need npm ci", () => {
    const script = readFileSync(GATE_SCRIPT_PATH, "utf8");
    const importLines = script
      .split("\n")
      .filter((line) => /^\s*import\b/.test(line));
    expect(importLines.length).toBeGreaterThan(0);
    for (const line of importLines) {
      const specifier = /from\s+"([^"]+)"/.exec(line);
      expect(specifier, line).not.toBeNull();
      expect(specifier![1].startsWith("node:")).toBe(true);
    }
  });
});
