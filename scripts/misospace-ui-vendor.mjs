#!/usr/bin/env node
// #1820: vendor lifecycle for the shared Misospace design system (misospace/ui).
//
// Contract (upstream docs/integration.md, pinned in vendor/misospace-ui/PIN.json):
//   - The consumer pins version AND SHA-256 together; every download is verified
//     against the CONSUMER-PINNED digest, never against the release's own
//     .sha256 asset (an attacker who can swap the tarball can swap that too).
//   - Inside the verified tarball, manifest.json maps every shipped file to its
//     SHA-256, SRI string, and byte size; each extracted file is checked against
//     it before anything is written.
//   - A mismatch always fails the operation. There is no fallback path.
//
// Modes:
//   node scripts/misospace-ui-vendor.mjs verify
//       Check the checked-in tree against PIN.json + manifest.json (offline).
//       Runs as `prebuild`, so the Next build refuses a drifted payload.
//       Offline proof is internal agreement only — a manifest and payload
//       edited TOGETHER pass it. `reanchor` is the network gate against that.
//   node scripts/misospace-ui-vendor.mjs reanchor
//       Download the pinned release, verify it against PIN.json's consumer-
//       pinned digest, and require the checked-in tree to be byte-identical
//       to the bytes inside the tarball. Run it when auditing a suspicious pin.
//   node scripts/misospace-ui-vendor.mjs update --version X.Y.Z --digest <64hex>
//       Download the release, verify, and rewrite the vendored tree. The digest
//       must be the release's published .sha256 value, recorded deliberately in
//       the same PR that bumps the version.
//
// Node builtins only, like license-verify.mjs. tar extraction shells out to the
// system `tar` after the archive bytes are already trusted (digest-verified).

import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const VENDOR_DIR = "vendor/misospace-ui";
export const PIN_FILE = `${VENDOR_DIR}/PIN.json`;
export const MANIFEST_FILE = `${VENDOR_DIR}/manifest.json`;
// The controller must be a same-origin static file (CSP script-src 'self',
// render-blocking in <head>), so it is mirrored out of public/.
export const PUBLIC_THEME_FILE = "public/vendor/misospace-ui/theme.js";
export const RELEASE_URL_BASE = "https://github.com/misospace/ui/releases/download";

const DIGEST_RE = /^[0-9a-f]{64}$/;
const VERSION_RE = /^\d+\.\d+\.\d+$/;

export function sha256Hex(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

/** The one canonical download URL for a version; nothing else is ever fetched. */
export function releaseUrlFor(version) {
  if (typeof version !== "string" || !VERSION_RE.test(version)) {
    throw new Error("version must be X.Y.Z");
  }
  const url = `${RELEASE_URL_BASE}/v${version}/misospace-ui-${version}.tar.gz`;
  const expected =
    `https://github.com/misospace/ui/releases/download/v${version}/misospace-ui-${version}.tar.gz`;
  if (url !== expected) throw new Error("internal: unexpected release URL");
  return url;
}

/**
 * Verify archive bytes against the CONSUMER-PINNED digest. `expected` must come
 * from the repository's pin, never from the download. Throws on any mismatch;
 * this is the fail-closed core the wrong-digest test pins.
 */
export function verifyPinnedDigest(buffer, expected) {
  if (typeof expected !== "string" || !DIGEST_RE.test(expected)) {
    throw new Error("pinned digest must be 64 lowercase hex chars; refusing to verify");
  }
  const actual = sha256Hex(buffer);
  if (actual !== expected) {
    throw new Error(
      `misospace/ui tarball digest mismatch: pinned ${expected}, download ${actual}. ` +
        "Refusing to vendor; never fall back to the release's own .sha256 asset.",
    );
  }
  return true;
}

/** Verify one extracted payload file against its manifest.json entry. */
export function verifyManifestEntry(buffer, entry, label) {
  if (!entry || typeof entry.sha256 !== "string" || !DIGEST_RE.test(entry.sha256)) {
    throw new Error(`manifest entry for ${label} is missing a valid sha256`);
  }
  if (typeof entry.size !== "number" || buffer.length !== entry.size) {
    throw new Error(
      `manifest size mismatch for ${label}: manifest ${entry.size}, file ${buffer.length}`,
    );
  }
  const actual = sha256Hex(buffer);
  if (actual !== entry.sha256) {
    throw new Error(`manifest digest mismatch for ${label}: manifest ${entry.sha256}, file ${actual}`);
  }
  return true;
}

/** Reject manifest keys or tar listings that could escape the vendor directory. */
export function assertSafeRelativePath(p, label) {
  const norm = path.posix.normalize(p);
  if (
    p.length === 0 ||
    p.startsWith("/") ||
    p.includes("\\") ||
    norm.startsWith("../") ||
    norm === ".." ||
    /^[A-Za-z]:/.test(p)
  ) {
    throw new Error(`unsafe ${label}: ${p}`);
  }
  return norm;
}

/**
 * Reject archive members that are not regular files or directories, from
 * `tar -tv` output (first char = type). Symlink/hardlink members can pass the
 * name check while making later paths resolve outside the temporary
 * directory, so this runs before anything is extracted.
 */
export function assertSafeTarMemberTypes(verboseListing) {
  for (const line of verboseListing.trim().split("\n").filter(Boolean)) {
    if (line[0] !== "-" && line[0] !== "d") {
      throw new Error(`unsafe tar member type "${line[0]}" in: ${line}`);
    }
  }
}

/** Parse + shape-check manifest.json; returns the files map. */
export function parseManifest(text) {
  const manifest = JSON.parse(text);
  if (!manifest || typeof manifest !== "object" || !manifest.files || typeof manifest.files !== "object") {
    throw new Error("manifest.json must be an object with a files map");
  }
  for (const key of Object.keys(manifest.files)) {
    assertSafeRelativePath(key, "manifest path");
  }
  return manifest;
}

/** Parse + shape-check PIN.json. */
export function parsePin(text) {
  const pin = JSON.parse(text);
  if (!pin || typeof pin !== "object") throw new Error("PIN.json must be an object");
  if (typeof pin.version !== "string" || !VERSION_RE.test(pin.version)) {
    throw new Error(`PIN.json version must be X.Y.Z, got ${JSON.stringify(pin.version)}`);
  }
  if (typeof pin.sha256 !== "string" || !DIGEST_RE.test(pin.sha256)) {
    throw new Error("PIN.json sha256 must be 64 lowercase hex chars");
  }
  if (typeof pin.url !== "string" || !pin.url.startsWith("https://")) {
    throw new Error("PIN.json url must be an https URL");
  }
  return pin;
}

/** Relative paths of every regular file under a directory, recursively. */
function listFilesRecursive(dir, prefix = "") {
  const found = [];
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
    if (ent.isDirectory()) found.push(...listFilesRecursive(path.join(dir, ent.name), rel));
    else found.push(rel);
  }
  return found;
}

/**
 * Offline gate: the checked-in tree must agree with PIN.json and manifest.json,
 * and the public/ mirror of the controller must be byte-identical to the
 * vendored original. Returns a list of check names; throws on the first failure.
 * This proves internal agreement only — run `reanchor` to re-bind the tree to
 * the pinned tarball digest.
 */
export function verifyCheckedInTree(root = REPO_ROOT) {
  const pin = parsePin(readFileSync(path.join(root, PIN_FILE), "utf8"));
  const manifest = parseManifest(readFileSync(path.join(root, MANIFEST_FILE), "utf8"));
  if (manifest.version !== pin.version) {
    throw new Error(`manifest version ${manifest.version} disagrees with pin ${pin.version}`);
  }
  const checks = [];
  for (const [rel, entry] of Object.entries(manifest.files)) {
    const file = path.join(root, VENDOR_DIR, rel);
    if (!existsSync(file)) throw new Error(`vendored file missing: ${VENDOR_DIR}/${rel}`);
    verifyManifestEntry(readFileSync(file), entry, rel);
    checks.push(rel);
  }
  for (const tracked of ["design/tokens.css", "design/primitives.css", "design/theme.js"]) {
    if (!manifest.files[tracked]) throw new Error(`manifest no longer ships ${tracked}`);
  }
  // Nothing may ride along unverified next to the manifest-tracked files.
  const expected = new Set(["manifest.json", "PIN.json", ...Object.keys(manifest.files)]);
  for (const rel of listFilesRecursive(path.join(root, VENDOR_DIR))) {
    if (!expected.has(rel)) {
      throw new Error(`unverified file riding along under ${VENDOR_DIR}: ${rel}`);
    }
  }
  const publicName = path.basename(PUBLIC_THEME_FILE);
  for (const rel of listFilesRecursive(path.dirname(path.join(root, PUBLIC_THEME_FILE)))) {
    if (rel !== publicName) {
      throw new Error(`unverified file riding along next to ${PUBLIC_THEME_FILE}: ${rel}`);
    }
  }
  const publicCopy = readFileSync(path.join(root, PUBLIC_THEME_FILE));
  const original = readFileSync(path.join(root, VENDOR_DIR, "design/theme.js"));
  if (!publicCopy.equals(original)) {
    throw new Error(`${PUBLIC_THEME_FILE} has drifted from the vendored design/theme.js`);
  }
  checks.push(PUBLIC_THEME_FILE);
  return checks;
}

/**
 * Pure re-anchor comparison: the checked-in tree must be byte-identical to a
 * release payload the caller already verified against the consumer-pinned
 * digest. A manifest and payload edited together still pass the offline gate;
 * they cannot pass this, because the published bytes are the reference.
 * `manifestText` is the manifest as shipped inside the tarball; `files` maps
 * release-relative paths to their verified bytes.
 */
export function compareTreeToRelease({ manifestText, files, root = REPO_ROOT }) {
  const checkedManifestText = readFileSync(path.join(root, MANIFEST_FILE), "utf8");
  if (manifestText !== checkedManifestText) {
    throw new Error(
      "checked-in manifest.json differs from the manifest inside the pinned tarball",
    );
  }
  const manifest = parseManifest(manifestText);
  for (const [rel, entry] of Object.entries(manifest.files)) {
    const fresh = files.get(rel);
    if (!fresh) throw new Error(`release is missing ${rel}`);
    verifyManifestEntry(fresh, entry, rel);
    const checkedPath = path.join(root, VENDOR_DIR, rel);
    if (!existsSync(checkedPath)) throw new Error(`vendored file missing: ${VENDOR_DIR}/${rel}`);
    if (!readFileSync(checkedPath).equals(fresh)) {
      throw new Error(`vendored ${rel} differs from the bytes inside the pinned tarball`);
    }
  }
  const theme = files.get("design/theme.js");
  if (!theme || !readFileSync(path.join(root, PUBLIC_THEME_FILE)).equals(theme)) {
    throw new Error(`${PUBLIC_THEME_FILE} differs from the design/theme.js inside the pinned tarball`);
  }
  return Object.keys(manifest.files);
}

function runTar(args, cwd) {
  const res = spawnSync("tar", args, { cwd, encoding: "utf8" });
  if (res.status !== 0) {
    throw new Error(`tar ${args.join(" ")} failed: ${res.stderr || res.error || "exit " + res.status}`);
  }
  return res.stdout;
}

/** Name + member-type gate for an archive, run before anything is extracted. */
function assertSafeTarArchive(asset, cwd) {
  const listing = runTar(["-tzf", asset], cwd).trim().split("\n").filter(Boolean);
  for (const entry of listing) assertSafeRelativePath(entry, "tar entry");
  assertSafeTarMemberTypes(runTar(["-tzvf", asset], cwd));
}

/** Download a URL with no fallback; returns bytes. */
async function download(url) {
  const res = await fetch(url, { redirect: "follow" });
  if (!res.ok) throw new Error(`download failed: ${url} -> HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

/**
 * Update flow: download → verify against the operator-supplied pin digest →
 * extract → verify every file against the manifest → write the tree.
 */
export async function updateVendor({ version, digest, root = REPO_ROOT }) {
  if (typeof version !== "string" || !VERSION_RE.test(version)) {
    throw new Error("--version must be X.Y.Z");
  }
  // The digest comes from the operator (recorded from the release's .sha256
  // asset at pin time) — the script never fetches that asset as a fallback.
  if (typeof digest !== "string" || !DIGEST_RE.test(digest)) {
    throw new Error("--digest must be the 64-hex SHA-256 from the release notes");
  }
  const asset = `misospace-ui-${version}.tar.gz`;
  const url = releaseUrlFor(version);
  const tarball = await download(url);
  verifyPinnedDigest(tarball, digest);

  const tmp = mkdtempSync(path.join(tmpdir(), "msui-"));
  try {
    writeFileSync(path.join(tmp, asset), tarball);
    assertSafeTarArchive(asset, tmp);
    runTar(["-xzf", asset], tmp);

    const manifest = parseManifest(readFileSync(path.join(tmp, "manifest.json"), "utf8"));
    if (manifest.version !== version) {
      throw new Error(`manifest version ${manifest.version} disagrees with requested ${version}`);
    }
    const verified = new Map();
    for (const [rel, entry] of Object.entries(manifest.files)) {
      const file = path.join(tmp, rel);
      if (!existsSync(file)) throw new Error(`release tarball is missing ${rel}`);
      const buf = readFileSync(file);
      verifyManifestEntry(buf, entry, rel);
      verified.set(rel, buf);
    }
    if (!verified.has("design/theme.js")) {
      throw new Error("release no longer ships design/theme.js; update this script deliberately");
    }

    const vendorAbs = path.join(root, VENDOR_DIR);
    const publicAbs = path.join(root, PUBLIC_THEME_FILE);
    for (const [rel, buf] of verified) {
      const out = path.join(vendorAbs, rel);
      mkdirSync(path.dirname(out), { recursive: true });
      writeFileSync(out, buf);
    }
    writeFileSync(path.join(vendorAbs, "manifest.json"), readFileSync(path.join(tmp, "manifest.json")));
    writeFileSync(
      path.join(vendorAbs, "PIN.json"),
      JSON.stringify(
        {
          package: "misospace/ui",
          version,
          release: `https://github.com/misospace/ui/releases/tag/v${version}`,
          asset,
          url,
          sha256: digest,
        },
        null,
        2,
      ) + "\n",
    );
    mkdirSync(path.dirname(publicAbs), { recursive: true });
    writeFileSync(publicAbs, verified.get("design/theme.js"));
    return { version, digest, files: [...verified.keys()] };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * Online gate: download the pinned release, verify it against PIN.json's
 * consumer-pinned digest, and require the checked-in tree to be byte-identical
 * to the payload inside the tarball. Offline `verify` proves the tree agrees
 * with itself; this proves it still matches what was published.
 */
export async function reanchorVendor({ root = REPO_ROOT } = {}) {
  const pin = parsePin(readFileSync(path.join(root, PIN_FILE), "utf8"));
  const url = releaseUrlFor(pin.version);
  if (pin.url !== url) {
    throw new Error(`PIN.json url ${pin.url} disagrees with the canonical release url ${url}`);
  }
  verifyCheckedInTree(root);
  const tarball = await download(url);
  verifyPinnedDigest(tarball, pin.sha256);

  const tmp = mkdtempSync(path.join(tmpdir(), "msui-reanchor-"));
  try {
    const asset = url.slice(url.lastIndexOf("/") + 1);
    writeFileSync(path.join(tmp, asset), tarball);
    assertSafeTarArchive(asset, tmp);
    runTar(["-xzf", asset], tmp);

    const manifestText = readFileSync(path.join(tmp, "manifest.json"), "utf8");
    const manifest = parseManifest(manifestText);
    if (manifest.version !== pin.version) {
      throw new Error(
        `release manifest version ${manifest.version} disagrees with pin ${pin.version}`,
      );
    }
    const files = new Map();
    for (const rel of Object.keys(manifest.files)) {
      const file = path.join(tmp, rel);
      if (!existsSync(file)) throw new Error(`release tarball is missing ${rel}`);
      files.set(rel, readFileSync(file));
    }
    return compareTreeToRelease({ manifestText, files, root });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

// CLI entry only when executed directly (tests import the pure functions).
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [mode = "verify", ...rest] = process.argv.slice(2);
  try {
    if (mode === "verify") {
      const checks = verifyCheckedInTree();
      console.log(`misospace-ui vendor ok: ${checks.length} verified artifacts match the pin`);
    } else if (mode === "reanchor") {
      const checked = await reanchorVendor();
      console.log(
        `misospace-ui re-anchor ok: ${checked.length} checked-in files are byte-identical to the pinned tarball`,
      );
    } else if (mode === "update") {
      const args = Object.fromEntries(
        rest.reduce((acc, a, i) => (a.startsWith("--") ? acc.concat([[a.slice(2), rest[i + 1]]]) : acc), []),
      );
      const result = await updateVendor({ version: args.version, digest: args.digest });
      console.log(`vendored misospace/ui ${result.version} (${result.files.length} files, digest ${result.digest})`);
    } else {
      throw new Error(`unknown mode: ${mode} (expected verify|reanchor|update)`);
    }
  } catch (err) {
    console.error(`misospace-ui vendor FAILED: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}
