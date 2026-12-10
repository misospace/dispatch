#!/usr/bin/env node
// Release provenance writer and binding gate for dispatch#1724 (PR #1800).
//
// Two jobs live here, both pure enough to unit-test and thin enough that the
// workflow stays an orchestrator:
//
//   1. buildProvenanceRecord — assembles the `dispatch-provenance-<version>.json`
//      record and refuses to emit one with a hole or a malformed digest in it.
//   2. the binding predicates — observationsComplete, assetDisposition and
//      bindingsMatch — that decide, respectively, whether every registry digest
//      was observed, whether an already-attached asset matches or conflicts with
//      what this run would publish, and whether two provenance records bind the
//      same release.
//
// The record is deliberately narrow. It states two things and no more:
//
//   * the source archive and the commit it was built from — a real binding,
//     because the archive is `git archive` of that exact commit;
//   * the image, MCP-image and chart digests — timestamped observations of the
//     registry's *mutable* version tags at generatedAt.
//
// It does not claim the registry artifacts were built from that commit. A version
// tag can be repointed after the fact, so reading a digest off `:0.5.77` proves
// only what that tag resolved to when it was read, not which revision produced
// it. The registryObservations.note in every record says so, and an existing
// conflicting binding is never silently replaced.
//
// Node builtins only, deliberately: the Publish Source job checks the repository
// out and never runs `npm ci`, so one stray `import` would turn the gate into a
// crash instead of a verdict.
//
// Every check fails closed: a missing field, an unparseable digest, or a
// conflicting binding is an error, never a silent skip or overwrite.

import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const PROVENANCE_SCHEMA = "dispatch.dev/release-provenance@v2";

// A bare sha256 hex digest (the source archive) and a registry digest
// (`sha256:` prefix plus 64 hex chars). Both are validated before use so a
// truncated or unexpected value never reaches a published record.
export const SHA256_PATTERN = /^[0-9a-f]{64}$/;
export const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;

export class ProvenanceError extends Error {
  constructor(message) {
    super(message);
    this.name = "ProvenanceError";
  }
}

function requireString(input, field) {
  const value = input[field];
  if (typeof value !== "string" || value.trim() === "") {
    throw new ProvenanceError(`missing required field: ${field}`);
  }
  return value;
}

/**
 * Builds the narrowed provenance record. Throws ProvenanceError when any
 * required field is missing or any digest is malformed, so a partially observed
 * run can never emit a record with a hole in it. `generatedAt` defaults to now
 * (second precision) when not supplied, which keeps unit tests deterministic.
 */
export function buildProvenanceRecord(input) {
  const repository = requireString(input, "repository");
  const version = requireString(input, "version");
  const tag = requireString(input, "tag");
  const commit = requireString(input, "commit");
  const sourceName = requireString(input, "sourceName");
  const sourceSha256 = requireString(input, "sourceSha256");
  const imageRef = requireString(input, "imageRef");
  const imageDigest = requireString(input, "imageDigest");
  const mcpRef = requireString(input, "mcpRef");
  const mcpDigest = requireString(input, "mcpDigest");
  const chartRef = requireString(input, "chartRef");
  const chartDigest = requireString(input, "chartDigest");
  const releaseUrl = requireString(input, "releaseUrl");
  const observedBy = requireString(input, "observedBy");

  if (!SHA256_PATTERN.test(sourceSha256)) {
    throw new ProvenanceError(`source sha256 is not 64 hex chars: ${sourceSha256}`);
  }
  // The same completeness predicate the guards test: a missing or malformed digest
  // (the missing-chart case) refuses the record rather than emitting a claim with a
  // hole in it.
  const registryDigests = { image: imageDigest, mcpImage: mcpDigest, chart: chartDigest };
  if (!observationsComplete(registryDigests)) {
    const bad = Object.entries(registryDigests)
      .filter(([, digest]) => typeof digest !== "string" || !DIGEST_PATTERN.test(digest))
      .map(([name]) => name);
    throw new ProvenanceError(
      `registry observations incomplete or malformed (bad: ${bad.join(", ")}); every digest must resolve`,
    );
  }

  const generatedAt =
    typeof input.generatedAt === "string" && input.generatedAt !== ""
      ? input.generatedAt
      : new Date().toISOString().replace(/\.\d{3}Z$/, "Z");

  return {
    schema: PROVENANCE_SCHEMA,
    repository,
    version,
    tag,
    generatedAt,
    releaseUrl,
    observedBy,
    source: {
      commit,
      name: sourceName,
      format: "tar.gz",
      prefix: `dispatch-${version}/`,
      sha256: sourceSha256,
      ownership:
        "uid 0, gid 0, numeric; entry mtimes are the tagged commit time; gzip header carries no timestamp",
    },
    registryObservations: {
      note:
        "Digests read from the registry's mutable version tags at generatedAt by the run in observedBy. " +
        "A version tag can be repointed to a different artifact, so this records what those tags resolved " +
        "to when read; it does not verify that these artifacts were built from source.commit.",
      image: { reference: imageRef, digest: imageDigest },
      mcpImage: { reference: mcpRef, digest: mcpDigest },
      chart: { reference: chartRef, digest: chartDigest },
    },
  };
}

/**
 * True only when all three registry observations carry a well-formed sha256
 * digest. This is the predicate behind "publish provenance only after complete
 * observations": a missing chart digest makes it false, so no provenance claim
 * is emitted even though the source archive may already be attached.
 */
export function observationsComplete(digests) {
  if (digests === null || typeof digests !== "object") return false;
  return ["image", "mcpImage", "chart"].every(
    (key) => typeof digests[key] === "string" && DIGEST_PATTERN.test(digests[key]),
  );
}

/**
 * Decides what to do with an asset whose same-name version may already be on the
 * release. `existingSha256` is null when no such asset exists. Returns "absent"
 * (upload it), "match" (keep the existing one, do not re-upload), or "conflict"
 * (the bytes differ — never blindly replace, fail for a human to resolve).
 */
export function assetDisposition(existingSha256, computedSha256) {
  if (existingSha256 === null || existingSha256 === undefined || existingSha256 === "") {
    return "absent";
  }
  if (typeof computedSha256 !== "string" || computedSha256 === "") {
    throw new ProvenanceError("computed digest is required to classify an existing asset");
  }
  return existingSha256 === computedSha256 ? "match" : "conflict";
}

/**
 * Extracts the release-to-artifact binding from a provenance record: everything
 * that must agree for two records to describe the same release, minus the
 * per-run generatedAt/observedBy. Two records whose bindings are equal are the
 * same claim; a difference is a conflict and must not be silently overwritten.
 */
export function provenanceBinding(record) {
  if (record === null || typeof record !== "object") {
    throw new ProvenanceError("record must be an object");
  }
  const source = record.source ?? {};
  const registry = record.registryObservations ?? {};
  // The binding is built explicitly from the release-to-artifact fields, so the
  // per-run generatedAt/observedBy are never part of it and a re-run of the same
  // release is not read as a conflict.
  return {
    schema: record.schema,
    repository: record.repository,
    version: record.version,
    tag: record.tag,
    source: { name: source.name, commit: source.commit, sha256: source.sha256 },
    registry: {
      image: registry.image ?? null,
      mcpImage: registry.mcpImage ?? null,
      chart: registry.chart ?? null,
    },
  };
}

/**
 * True when two provenance records bind the same release. Comparison is on the
 * normalized binding, so differing generatedAt/observedBy do not count as a
 * conflict while a changed digest, commit, or reference does.
 */
export function bindingsMatch(a, b) {
  return (
    JSON.stringify(provenanceBinding(a)) === JSON.stringify(provenanceBinding(b))
  );
}

// --- CLI -------------------------------------------------------------------

const USAGE = `usage: release-provenance.mjs <build|disposition|check-binding> [options]

  build           assemble the provenance record from the environment and write it
  disposition     print absent|match|conflict for an existing-vs-computed asset
  check-binding   compare an existing record against a candidate record

  build reads: REGISTRY_HOST IMAGE_PATH MCP_IMAGE_PATH CHART_PATH VERSION TAG
    COMMIT SOURCE_NAME SOURCE_SHA256 IMAGE_DIGEST MCP_DIGEST CHART_DIGEST
    GITHUB_REPOSITORY GITHUB_SERVER_URL GITHUB_RUN_ID
  build options:
    --out <file>  where to write the record (default: stdout)
  disposition options:
    --existing <sha256|empty>  the already-attached asset's sha256, or empty
    --computed <sha256>        the sha256 this run would publish
  check-binding options:
    --existing <file>   the already-attached provenance record
    --candidate <file>  the record this run would publish`;

function readEnv(name) {
  const value = process.env[name];
  if (typeof value !== "string" || value.trim() === "") {
    throw new ProvenanceError(`environment variable ${name} is required and missing`);
  }
  return value;
}

function parseFlags(args) {
  const flags = {};
  const rest = [];
  let i = 0;
  while (i < args.length) {
    const arg = args[i];
    if (arg.startsWith("--")) {
      const value = args[i + 1];
      if (value === undefined) throw new ProvenanceError(`${arg} needs a value`);
      flags[arg.slice(2)] = value;
      i += 2;
    } else {
      rest.push(arg);
      i += 1;
    }
  }
  return { flags, rest };
}

function runBuild(flags) {
  const registryHost = readEnv("REGISTRY_HOST");
  const version = readEnv("VERSION");
  const record = buildProvenanceRecord({
    repository: readEnv("GITHUB_REPOSITORY"),
    version,
    tag: readEnv("TAG"),
    commit: readEnv("COMMIT"),
    sourceName: readEnv("SOURCE_NAME"),
    sourceSha256: readEnv("SOURCE_SHA256"),
    imageRef: `${registryHost}/${readEnv("IMAGE_PATH")}:${version}`,
    imageDigest: readEnv("IMAGE_DIGEST"),
    mcpRef: `${registryHost}/${readEnv("MCP_IMAGE_PATH")}:${version}`,
    mcpDigest: readEnv("MCP_DIGEST"),
    chartRef: `oci://${registryHost}/${readEnv("CHART_PATH")}:${version}`,
    chartDigest: readEnv("CHART_DIGEST"),
    releaseUrl: `${readEnv("GITHUB_SERVER_URL")}/${readEnv("GITHUB_REPOSITORY")}/releases/tag/${readEnv("TAG")}`,
    observedBy: `${readEnv("GITHUB_SERVER_URL")}/${readEnv("GITHUB_REPOSITORY")}/actions/runs/${readEnv("GITHUB_RUN_ID")}`,
  });
  const json = `${JSON.stringify(record, null, 2)}\n`;
  if (flags.out) {
    writeFileSync(flags.out, json);
  } else {
    process.stdout.write(json);
  }
  return 0;
}

function runDisposition(flags) {
  const existing = flags.existing ?? "";
  const computed = flags.computed ?? "";
  // The disposition word on stdout is the result; the caller branches on it. A
  // successful query always exits 0 (even for "conflict", which is a verdict the
  // caller acts on, not a tool error), so `set -e` callers can capture it
  // without aborting before they print their own diagnostic.
  const disposition = assetDisposition(existing, computed);
  process.stdout.write(`${disposition}\n`);
  return 0;
}

function runCheckBinding(flags) {
  if (!flags.existing || !flags.candidate) {
    throw new ProvenanceError("check-binding needs --existing and --candidate");
  }
  let existing;
  let candidate;
  try {
    existing = JSON.parse(readFileSync(flags.existing, "utf8"));
  } catch (error) {
    console.error(`provenance: existing record is not valid JSON: ${error.message}`);
    return 2;
  }
  try {
    candidate = JSON.parse(readFileSync(flags.candidate, "utf8"));
  } catch (error) {
    console.error(`provenance: candidate record is not valid JSON: ${error.message}`);
    return 2;
  }
  if (bindingsMatch(existing, candidate)) {
    process.stdout.write("match\n");
    return 0;
  }
  console.error(
    `provenance: existing record binds a different release than the candidate; ` +
      `not replacing it. existing=${JSON.stringify(provenanceBinding(existing))} ` +
      `candidate=${JSON.stringify(provenanceBinding(candidate))}`,
  );
  return 1;
}

function main(argv) {
  const { flags, rest } = parseFlags(argv);
  const mode = rest[0];
  try {
    if (mode === "build") return runBuild(flags);
    if (mode === "disposition") return runDisposition(flags);
    if (mode === "check-binding") return runCheckBinding(flags);
    console.error(`provenance: unknown mode "${mode ?? ""}"\n${USAGE}`);
    return 2;
  } catch (error) {
    if (error instanceof ProvenanceError) {
      console.error(`provenance: ${error.message}`);
      return 1;
    }
    throw error;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv.slice(2)));
}