#!/usr/bin/env node
// #1722: artifact-level license gate for the published images and the Helm chart.
//
// AGPL-3.0 conveyance depends on the artifacts themselves: each published image
// carries the license text and the notice under /usr/share/doc/dispatch, and the
// chart advertises the license it ships under. Before this gate both were only
// declared (Dockerfile `COPY` + OCI label, Chart.yaml annotation) and never read
// back, so a build that dropped or truncated them published unnoticed.
//
// Modes, so one script serves a checkout and the image-build jobs:
//   node scripts/license-verify.mjs                     # everything a checkout proves
//   node scripts/license-verify.mjs chart
//   node scripts/license-verify.mjs image --label runner \
//     --doc-dir <dir extracted from /usr/share/doc/dispatch> --oci-license <spdx>
//
// Image mode also holds the extracted copies byte-for-byte against the tracked
// LICENSE/NOTICE at the repository root, so a truncated or drifted copy fails.
//
// Node builtins only, deliberately: the image-build jobs in
// .github/workflows/image.yaml check the repository out and never run `npm ci`,
// so one `import yaml` would turn the gate into a crash instead of a verdict.
// Chart metadata is read with narrow parsing of the exact keys listed below.
//
// Every check fails closed: a missing file, an unparseable block, or an
// unexpected value is a FAIL and never a silent skip. The one skip is
// `--oci-license` when the flag is absent, because that value only exists once
// an image has been built.

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const EXPECTED_LICENSE = "AGPL-3.0-only";
export const IMAGE_DOC_DIR = "/usr/share/doc/dispatch";
export const OCI_LICENSE_LABEL = "org.opencontainers.image.licenses";
export const CHART_LICENSE_ANNOTATION = "artifacthub.io/license";

// The bundled library chart whose terms the chart gate tracks. The gate proves
// declaration and pinning offline, not the dependency's own terms: helm's lock
// digest hashes the dependency request, not the artifact bytes, so lock parity
// says nothing about what upstream serves today. The dependency's terms are a
// reviewed fact about the pinned version, re-checked on every bump: common
// 5.3.0's own Chart.yaml declares no license field, its package carries the
// upstream Apache-2.0 LICENSE, and bjw-s-labs/helm-charts is Apache-2.0 by its
// repository license (all verified 2026-12-09 against the served
// library/common-5.3.0.tgz).
export const THIRD_PARTY_CHART = Object.freeze({
  name: "common",
  repository: "https://bjw-s-labs.github.io/helm-charts",
});

export const REQUIRED_DOC_FILES = Object.freeze(["LICENSE", "NOTICE"]);
export const SHIPPED_STAGES = Object.freeze(["runner", "mcp"]);

// The AGPL text is ~34 KB; this floor catches a truncated copy with room left
// for a reformat of the same text.
const MIN_LICENSE_TEXT = 20000;
const LICENSE_IDENTITY = /GNU AFFERO GENERAL PUBLIC LICENSE\s+Version 3/i;
const EXACT_PIN = /^\d+\.\d+\.\d+([-+][0-9A-Za-z.-]+)?$/;
// Docker's --format prints this literal for a missing map key.
const DOCKER_NO_VALUE = "<no value>";

function pass(name, note) {
  return { name, ok: true, note };
}

function fail(name, note) {
  return { name, ok: false, note };
}

function verdict(checks) {
  return { ok: checks.every((check) => check.ok), checks };
}

/**
 * Verifies a license bundle: the required files, their content, and the OCI
 * license label when one was supplied. `files` maps a required file name to its
 * text, or to null when the file is absent. `where` names the artifact in the
 * diagnostics. `trackedFiles`, when supplied, maps each required file name to
 * the repository's tracked copy; the artifact copy must then be byte-identical
 * to it, which catches a silently truncated or drifted copy that a length
 * threshold alone would pass.
 *
 * @param {object} options
 * @param {string} options.where
 * @param {Record<string, string | null>} options.files
 * @param {string} [options.ociLicense]
 * @param {Record<string, string | null>} [options.trackedFiles]
 */
export function evaluateLicenseBundle({ where, files, ociLicense, trackedFiles }) {
  const checks = [];

  for (const name of REQUIRED_DOC_FILES) {
    const content = files ? files[name] : null;
    if (content === undefined || content === null) {
      checks.push(fail(name, `${where}/${name} is missing`));
    } else if (content.trim().length === 0) {
      checks.push(fail(name, `${where}/${name} is empty`));
    } else {
      checks.push(pass(name, `${content.length} bytes`));
    }
  }

  const license = files ? files.LICENSE : null;
  if (license && license.trim().length > 0) {
    if (!LICENSE_IDENTITY.test(license.slice(0, 400))) {
      checks.push(
        fail(
          "LICENSE is AGPL-3.0",
          "the text does not open with the GNU Affero General Public License Version 3 header",
        ),
      );
    } else if (license.length < MIN_LICENSE_TEXT) {
      checks.push(
        fail(
          "LICENSE is AGPL-3.0",
          `truncated: ${license.length} bytes, expected at least ${MIN_LICENSE_TEXT}`,
        ),
      );
    } else {
      checks.push(pass("LICENSE is AGPL-3.0", "header and full text present"));
    }
  }

  const notice = files ? files.NOTICE : null;
  if (notice && notice.trim().length > 0) {
    if (!notice.includes(EXPECTED_LICENSE)) {
      checks.push(
        fail("NOTICE names the license", `expected the string ${EXPECTED_LICENSE}`),
      );
    } else {
      checks.push(pass("NOTICE names the license", EXPECTED_LICENSE));
    }
    if (/Copyright\s+/i.test(notice)) {
      checks.push(pass("NOTICE carries attribution", "copyright line present"));
    } else {
      checks.push(fail("NOTICE carries attribution", "no copyright line"));
    }
    if (/third[-\s]party/i.test(notice) && /retain|respective/i.test(notice)) {
      checks.push(
        pass("NOTICE preserves third-party terms", "third-party terms statement present"),
      );
    } else {
      checks.push(
        fail(
          "NOTICE preserves third-party terms",
          "no statement that independently licensed third-party components retain their own terms",
        ),
      );
    }
  }

  if (trackedFiles !== undefined) {
    for (const name of REQUIRED_DOC_FILES) {
      const extracted = files ? files[name] : null;
      // A missing file already failed the required-file check above; comparing
      // nothing would only add noise.
      if (extracted === null || extracted === undefined) continue;
      const tracked = trackedFiles[name];
      if (tracked === null || tracked === undefined) {
        checks.push(
          fail(
            `${name} matches tracked source`,
            `the tracked ${name} is unreadable at the repository root, so the copy cannot be compared`,
          ),
        );
      } else if (extracted !== tracked) {
        checks.push(
          fail(
            `${name} matches tracked source`,
            `the copy is not byte-identical to the tracked ${name} (silent truncation or drift)`,
          ),
        );
      } else {
        checks.push(
          pass(`${name} matches tracked source`, `byte-identical to the tracked ${name} (${tracked.length} bytes)`),
        );
      }
    }
  }

  if (ociLicense === undefined) {
    checks.push(pass("OCI license label", "not supplied, skipped"));
  } else {
    const value = String(ociLicense).trim();
    if (value.length === 0 || value === DOCKER_NO_VALUE) {
      checks.push(fail("OCI license label", `${OCI_LICENSE_LABEL} is absent`));
    } else if (value !== EXPECTED_LICENSE) {
      checks.push(
        fail(
          "OCI license label",
          `${OCI_LICENSE_LABEL} is "${value}", expected ${EXPECTED_LICENSE}`,
        ),
      );
    } else {
      checks.push(pass("OCI license label", EXPECTED_LICENSE));
    }
  }

  return verdict(checks);
}

/** Body of a Dockerfile stage: from its FROM header to the next FROM, or null. */
export function dockerfileStageBody(dockerfile, stage) {
  const header = new RegExp(`^FROM [^\\n]* AS ${stage}$`, "m").exec(dockerfile);
  if (!header) return null;
  const rest = dockerfile.slice(header.index + header[0].length);
  const next = /^FROM /m.exec(rest);
  return next ? rest.slice(0, next.index) : rest;
}

/** The Dockerfile side of the same conveyance rule the image checks verify. */
export function evaluateDockerfileConveyance({ dockerfile }) {
  const checks = [];
  for (const stage of SHIPPED_STAGES) {
    const body = dockerfileStageBody(dockerfile, stage);
    if (body === null) {
      checks.push(fail(`Dockerfile stage ${stage}`, "stage is missing"));
      continue;
    }
    const copy = `COPY LICENSE NOTICE ${IMAGE_DOC_DIR}/`;
    checks.push(
      body.includes(copy)
        ? pass(`Dockerfile stage ${stage}: license bundle copied`, copy)
        : fail(`Dockerfile stage ${stage}: license bundle copied`, `missing "${copy}"`),
    );
    const label = `${OCI_LICENSE_LABEL}="${EXPECTED_LICENSE}"`;
    checks.push(
      body.includes(label)
        ? pass(`Dockerfile stage ${stage}: OCI license label`, EXPECTED_LICENSE)
        : fail(`Dockerfile stage ${stage}: OCI license label`, `missing ${label}`),
    );
  }
  return verdict(checks);
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function unquote(value) {
  const trimmed = value.trim();
  const quoted = /^"([^"]*)"$/.exec(trimmed) ?? /^'([^']*)'$/.exec(trimmed);
  return quoted ? quoted[1] : trimmed;
}

function topLevelScalar(text, key) {
  const match = new RegExp(`^${escapeRegExp(key)}:[ \\t]*(.*)$`, "m").exec(text);
  return match ? unquote(match[1]) : null;
}

function nestedScalar(text, parent, key) {
  const block = indentedBlock(text, parent);
  if (block === null) return null;
  const match = new RegExp(`^[ \\t]+${escapeRegExp(key)}:[ \\t]*(.*)$`, "m").exec(block);
  return match ? unquote(match[1]) : null;
}

/** Lines of an indented block under a top-level key, or null when the key is absent. */
function indentedBlock(text, key) {
  const header = new RegExp(`^${escapeRegExp(key)}:[ \\t]*$`, "m").exec(text);
  if (!header) return null;
  const rest = text.slice(header.index + header[0].length);
  // The block ends at the next top-level key. A dash at column zero stays
  // inside it: Chart.lock writes its sequence unindented, Chart.yaml indented.
  const stop = /^[^\s-]/m.exec(rest);
  return stop ? rest.slice(0, stop.index) : rest;
}

/**
 * A YAML block sequence of flat mappings, read from a `dependencies:` key. Both
 * indentation styles in this repository (Chart.yaml indents the dash,
 * Chart.lock does not) parse here. An unparseable entry yields no mapping, so
 * the caller fails closed instead of reading a partial dependency.
 */
function parseDependencyList(text, key) {
  const block = indentedBlock(text, key);
  if (block === null) return null;
  const items = [];
  let current = null;
  for (const line of block.split(/\r?\n/)) {
    const item = /^[ \t]*-[ \t]+([A-Za-z0-9_./-]+):[ \t]*(.*)$/.exec(line);
    if (item) {
      current = { [item[1]]: unquote(item[2]) };
      items.push(current);
      continue;
    }
    const field = /^[ \t]+([A-Za-z0-9_./-]+):[ \t]*(.*)$/.exec(line);
    if (field && current) current[field[1]] = unquote(field[2]);
  }
  return items;
}

/** Chart metadata conveyance: the declared license and the bundled dependency. */
export function evaluateChartMetadata({ chartYaml, lockYaml }) {
  const checks = [];
  if (chartYaml === null) {
    return verdict([fail("Chart.yaml", "charts/dispatch/Chart.yaml is unreadable")]);
  }

  const license = topLevelScalar(chartYaml, "license");
  if (license === null || license.length === 0) {
    checks.push(
      fail("Chart.yaml license", `no top-level license field, expected ${EXPECTED_LICENSE}`),
    );
  } else if (license !== EXPECTED_LICENSE) {
    checks.push(
      fail("Chart.yaml license", `license is "${license}", expected ${EXPECTED_LICENSE}`),
    );
  } else {
    checks.push(pass("Chart.yaml license", EXPECTED_LICENSE));
  }

  const annotation = nestedScalar(chartYaml, "annotations", CHART_LICENSE_ANNOTATION);
  if (annotation === null || annotation.length === 0) {
    checks.push(
      fail(
        `Chart.yaml ${CHART_LICENSE_ANNOTATION}`,
        `no ${CHART_LICENSE_ANNOTATION} annotation, expected ${EXPECTED_LICENSE}`,
      ),
    );
  } else if (annotation !== EXPECTED_LICENSE) {
    checks.push(
      fail(
        `Chart.yaml ${CHART_LICENSE_ANNOTATION}`,
        `${CHART_LICENSE_ANNOTATION} is "${annotation}", expected ${EXPECTED_LICENSE}`,
      ),
    );
  } else {
    // The registry listing must not advertise a license other than the one the
    // chart declares above; both are compared to the same expected id so a
    // missing license field cannot be masked by a matching annotation.
    checks.push(pass(`Chart.yaml ${CHART_LICENSE_ANNOTATION}`, EXPECTED_LICENSE));
  }

  const declared = parseDependencyList(chartYaml, "dependencies");
  if (declared === null) {
    checks.push(
      fail(
        `Chart.yaml ${THIRD_PARTY_CHART.name} dependency`,
        `no dependencies block, expected ${THIRD_PARTY_CHART.name}`,
      ),
    );
    return verdict(checks);
  }

  const matches = declared.filter((entry) => entry.name === THIRD_PARTY_CHART.name);
  if (matches.length !== 1) {
    checks.push(
      fail(
        `Chart.yaml ${THIRD_PARTY_CHART.name} dependency`,
        `found ${matches.length} entries named ${THIRD_PARTY_CHART.name}, expected exactly 1`,
      ),
    );
    return verdict(checks);
  }

  const dependency = matches[0];
  if (dependency.repository !== THIRD_PARTY_CHART.repository) {
    checks.push(
      fail(
        `Chart.yaml ${THIRD_PARTY_CHART.name} repository`,
        `repository is ${JSON.stringify(dependency.repository)}, expected ${THIRD_PARTY_CHART.repository}`,
      ),
    );
  } else {
    checks.push(pass(`Chart.yaml ${THIRD_PARTY_CHART.name} repository`, THIRD_PARTY_CHART.repository));
  }

  if (!EXACT_PIN.test(String(dependency.version ?? ""))) {
    checks.push(
      fail(
        `Chart.yaml ${THIRD_PARTY_CHART.name} version`,
        `version ${JSON.stringify(dependency.version)} is not an exact pin, so the packaged chart is not reproducible`,
      ),
    );
  } else {
    checks.push(pass(`Chart.yaml ${THIRD_PARTY_CHART.name} version`, String(dependency.version)));
  }

  if (lockYaml === null) {
    checks.push(
      fail(
        "Chart.lock",
        "charts/dispatch/Chart.lock is unreadable, so the packaged chart has no pinned resolution",
      ),
    );
    return verdict(checks);
  }

  const locked = parseDependencyList(lockYaml, "dependencies");
  if (locked === null) {
    checks.push(fail("Chart.lock", "no dependencies block, expected one matching Chart.yaml"));
    return verdict(checks);
  }
  if (locked.length === 0) {
    checks.push(fail("Chart.lock", "no dependency entries parsed, so nothing pins the packaged chart"));
    return verdict(checks);
  }

  const lockedByName = new Map(locked.map((entry) => [entry.name, entry]));
  const declaredByName = new Map(declared.map((entry) => [entry.name, entry]));
  const drift = [];
  for (const [name, entry] of declaredByName) {
    const lockEntry = lockedByName.get(name);
    if (!lockEntry) {
      drift.push(`${name} is declared in Chart.yaml but not locked`);
    } else if (
      lockEntry.repository !== entry.repository ||
      lockEntry.version !== entry.version
    ) {
      drift.push(
        `${name} is ${entry.repository}@${entry.version} in Chart.yaml but ${lockEntry.repository}@${lockEntry.version} in Chart.lock`,
      );
    }
  }
  for (const name of lockedByName.keys()) {
    if (!declaredByName.has(name)) drift.push(`${name} is locked but not declared`);
  }
  if (drift.length > 0) {
    checks.push(
      fail(
        "Chart.lock",
        `Chart.yaml and Chart.lock disagree, so the published chart would bundle something other than the reviewed dependency: ${drift.join("; ")}. Commit the lock the chart resolves to.`,
      ),
    );
  } else {
    checks.push(
      pass(
        "Chart.lock",
        `${locked.length} locked ${locked.length === 1 ? "dependency" : "dependencies"}, all matching Chart.yaml`,
      ),
    );
  }

  return verdict(checks);
}

function readOrNull(filePath) {
  try {
    return readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

function printVerdict(mode, result) {
  for (const check of result.checks) {
    if (check.ok) console.log(`license gate: ok [${mode}] ${check.name}: ${check.note}`);
    else console.error(`license gate: FAIL [${mode}] ${check.name}: ${check.note}`);
  }
  const failed = result.checks.filter((check) => !check.ok).length;
  if (failed > 0) {
    console.error(`license gate [${mode}]: FAIL (${failed} of ${result.checks.length} checks)`);
    return false;
  }
  console.log(`license gate [${mode}]: PASS (${result.checks.length} checks)`);
  return true;
}

const USAGE = `usage: license-verify.mjs [all|chart|image] [options]

  --repo-root <dir>   repository root (default: this script's repository)
  --chart-dir <dir>   chart directory (default: <repo-root>/charts/dispatch)
  --label <name>      image mode: the image being verified, for example runner or mcp
  --doc-dir <dir>     image mode: a directory extracted from ${IMAGE_DOC_DIR}
  --oci-license <id>  image mode: the ${OCI_LICENSE_LABEL} label of the built image`;

function main(argv) {
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const options = {
    mode: "all",
    repoRoot: path.resolve(scriptDir, ".."),
    chartDir: null,
    label: null,
    docDir: null,
    ociLicense: undefined,
  };

  const args = [...argv];
  if (args.length > 0 && !args[0].startsWith("--")) {
    const mode = args.shift();
    if (mode !== "all" && mode !== "chart" && mode !== "image") {
      console.error(`license gate: unknown mode "${mode}"\n${USAGE}`);
      return 2;
    }
    options.mode = mode;
  }
  while (args.length > 0) {
    const flag = args.shift();
    const value = args.shift();
    if (value === undefined) {
      console.error(`license gate: ${flag} needs a value\n${USAGE}`);
      return 2;
    }
    if (flag === "--repo-root") options.repoRoot = path.resolve(value);
    else if (flag === "--chart-dir") options.chartDir = path.resolve(value);
    else if (flag === "--label") options.label = value;
    else if (flag === "--doc-dir") options.docDir = path.resolve(value);
    else if (flag === "--oci-license") options.ociLicense = value;
    else {
      console.error(`license gate: unknown option ${flag}\n${USAGE}`);
      return 2;
    }
  }

  const chartDir = options.chartDir ?? path.join(options.repoRoot, "charts", "dispatch");
  const results = [];

  if (options.mode === "all") {
    results.push([
      "repository",
      evaluateLicenseBundle({
        where: "repository root",
        files: Object.fromEntries(
          REQUIRED_DOC_FILES.map((name) => [name, readOrNull(path.join(options.repoRoot, name))]),
        ),
      }),
    ]);
    results.push([
      "dockerfile",
      evaluateDockerfileConveyance({ dockerfile: readOrNull(path.join(options.repoRoot, "Dockerfile")) ?? "" }),
    ]);
  }

  if (options.mode === "all" || options.mode === "chart") {
    results.push([
      "chart",
      evaluateChartMetadata({
        chartYaml: readOrNull(path.join(chartDir, "Chart.yaml")),
        lockYaml: readOrNull(path.join(chartDir, "Chart.lock")),
      }),
    ]);
  }

  if (options.mode === "image") {
    if (!options.label || !options.docDir) {
      console.error(`license gate: image mode needs --label and --doc-dir\n${USAGE}`);
      return 2;
    }
    const files = Object.fromEntries(
      REQUIRED_DOC_FILES.map((name) => [name, readOrNull(path.join(options.docDir, name))]),
    );
    // The build job checks the repository out, so the image copies can be held
    // to the tracked files byte-for-byte instead of a length heuristic.
    const trackedFiles = Object.fromEntries(
      REQUIRED_DOC_FILES.map((name) => [name, readOrNull(path.join(options.repoRoot, name))]),
    );
    results.push([
      options.label,
      evaluateLicenseBundle({
        where: `${options.label} image ${IMAGE_DOC_DIR}`,
        files,
        ociLicense: options.ociLicense,
        trackedFiles,
      }),
    ]);
  }

  let ok = true;
  for (const [mode, result] of results) ok = printVerdict(mode, result) && ok;
  return ok ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv.slice(2)));
}
