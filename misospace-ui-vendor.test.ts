// @vitest-environment node
// #1820: the vendored Misospace design system is checked in AND integrity-gated.
// These tests pin the real repository state (pin ↔ manifest ↔ bytes), the
// fail-closed digest rule, and the globals.css wiring that maps the app's
// Tailwind theme onto the shared --ms-* tokens.
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import {
  MANIFEST_FILE,
  PIN_FILE,
  PUBLIC_THEME_FILE,
  VENDOR_DIR,
  assertSafeTarMemberTypes,
  compareTreeToRelease,
  parseManifest,
  parsePin,
  releaseUrlFor,
  sha256Hex,
  verifyCheckedInTree,
  verifyManifestEntry,
  verifyPinnedDigest,
} from "./scripts/misospace-ui-vendor.mjs";

const PINNED_SHA256 = "60750a10f8c28a197ac0a038c412ddee7c5aeafb0379a8cce577baa092c75347";

function readRepo(rel: string): Buffer {
  return readFileSync(path.resolve(process.cwd(), rel));
}

describe("misospace/ui pin (dispatch#1820)", () => {
  const pin = parsePin(readFileSync(path.resolve(process.cwd(), PIN_FILE), "utf8"));
  const manifest = parseManifest(readFileSync(path.resolve(process.cwd(), MANIFEST_FILE), "utf8"));

  it("pins version 0.1.0 together with the release digest", () => {
    expect(pin.version).toBe("0.1.0");
    expect(pin.sha256).toBe(PINNED_SHA256);
    expect(pin.url).toBe(
      "https://github.com/misospace/ui/releases/download/v0.1.0/misospace-ui-0.1.0.tar.gz",
    );
    expect(manifest.version).toBe(pin.version);
  });

  it("checks every vendored file against the manifest digest and size", () => {
    const checks = verifyCheckedInTree();
    expect(checks).toEqual(
      expect.arrayContaining([
        "design/primitives.css",
        "design/theme.js",
        "design/tokens.css",
        PUBLIC_THEME_FILE,
      ]),
    );
  });

  it("ships the three design files, nothing unverified alongside them", () => {
    expect(Object.keys(manifest.files).sort()).toEqual([
      "design/primitives.css",
      "design/theme.js",
      "design/tokens.css",
    ]);
    expect(VENDOR_DIR).toBe("vendor/misospace-ui");
  });

  it("mirrors the public theme script byte-for-byte from the verified vendor copy", () => {
    expect(readRepo(PUBLIC_THEME_FILE).equals(readRepo(`${VENDOR_DIR}/design/theme.js`))).toBe(true);
  });
});

describe("digest verification is fail-closed (dispatch#1820)", () => {
  it("accepts bytes matching the pinned digest and rejects a wrong digest", () => {
    const payload = Buffer.from("misospace-ui tarball stand-in");
    const trueDigest = createHash("sha256").update(payload).digest("hex");
    expect(verifyPinnedDigest(payload, trueDigest)).toBe(true);
    expect(() => verifyPinnedDigest(payload, PINNED_SHA256)).toThrow(/digest mismatch/);
    expect(() => verifyPinnedDigest(Buffer.from("tampered"), trueDigest)).toThrow(/digest mismatch/);
  });

  it("refuses a malformed expected digest instead of skipping the check", () => {
    for (const bad of ["", "x".repeat(64), "0".repeat(63), undefined, null, 60750]) {
      expect(() => verifyPinnedDigest(Buffer.from("any"), bad as unknown as string)).toThrow(
        /64 lowercase hex/,
      );
    }
  });

  it("rejects tampered vendored content against the manifest entry", () => {
    const manifest = parseManifest(readFileSync(path.resolve(process.cwd(), MANIFEST_FILE), "utf8"));
    const entry = manifest.files["design/tokens.css"];
    const good = readRepo(`${VENDOR_DIR}/design/tokens.css`);
    expect(() => verifyManifestEntry(good, entry, "design/tokens.css")).not.toThrow();
    const tampered = Buffer.concat([good, Buffer.from("\n/* tampered */")]);
    expect(() => verifyManifestEntry(tampered, entry, "design/tokens.css")).toThrow(/size mismatch/);
    const sameSize = Buffer.from(good);
    sameSize[0] = sameSize[0] === 0x2f ? 0x2a : 0x2f;
    expect(() => verifyManifestEntry(sameSize, entry, "design/tokens.css")).toThrow(/digest mismatch/);
  });

  it("fails the tree gate when any vendored artifact drifts", () => {
    // Copy the vendor tree to a temp root, tamper one file, expect a throw —
    // the same check `prebuild` and CI run against the real checkout.
    const tmp = mkdtempSync(path.join(tmpdir(), "msui-drift-"));
    try {
      for (const rel of [
        PIN_FILE,
        MANIFEST_FILE,
        `${VENDOR_DIR}/design/tokens.css`,
        `${VENDOR_DIR}/design/primitives.css`,
        `${VENDOR_DIR}/design/theme.js`,
        PUBLIC_THEME_FILE,
      ]) {
        const dest = path.join(tmp, rel);
        mkdirSync(path.dirname(dest), { recursive: true });
        writeFileSync(dest, readRepo(rel));
      }
      expect(verifyCheckedInTree(tmp)).toBeTruthy();
      const tokenPath = path.join(tmp, `${VENDOR_DIR}/design/tokens.css`);
      writeFileSync(tokenPath, readFileSync(tokenPath).toString() + "\n/* drift */\n");
      expect(() => verifyCheckedInTree(tmp)).toThrow(/tokens.css/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("rejects unverified files riding along in the vendored tree", () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "msui-ride-"));
    try {
      for (const rel of [
        PIN_FILE,
        MANIFEST_FILE,
        `${VENDOR_DIR}/design/tokens.css`,
        `${VENDOR_DIR}/design/primitives.css`,
        `${VENDOR_DIR}/design/theme.js`,
        PUBLIC_THEME_FILE,
      ]) {
        const dest = path.join(tmp, rel);
        mkdirSync(path.dirname(dest), { recursive: true });
        writeFileSync(dest, readRepo(rel));
      }
      expect(verifyCheckedInTree(tmp)).toBeTruthy();

      const extra = path.join(tmp, `${VENDOR_DIR}/design/extra.css`);
      writeFileSync(extra, "html { filter: invert(1) }");
      expect(() => verifyCheckedInTree(tmp)).toThrow(/riding along/);
      rmSync(extra);

      writeFileSync(path.join(tmp, "public/vendor/misospace-ui/backdoor.js"), "alert(1)");
      expect(() => verifyCheckedInTree(tmp)).toThrow(/riding along/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("never falls back to the release's own .sha256 asset", () => {
    // The pinned digest is the only trust anchor: the script must not fetch or
    // read a digest asset, only the tarball named by the pin's version.
    const source = readFileSync(path.resolve(process.cwd(), "scripts/misospace-ui-vendor.mjs"), "utf8");
    expect(source).not.toMatch(/\.tar\.gz\.sha256/);
    expect(source).toMatch(/never fall back/i);
  });
});

describe("globals.css adopts the shared tokens (dispatch#1820)", () => {
  const css = readFileSync(path.resolve(process.cwd(), "src/app/globals.css"), "utf8");

  it("imports the shared tokens, and the primitives with their first user", () => {
    const tokensAt = css.indexOf('@import "../../vendor/misospace-ui/design/tokens.css"');
    const primitivesAt = css.indexOf('@import "../../vendor/misospace-ui/design/primitives.css"');
    expect(tokensAt).toBeGreaterThanOrEqual(0);
    // #1825 migrated src/components/ui onto the ms-* classes, so the stylesheet
    // now ships with them. Order still matters: primitives resolve --ms-* tokens.
    expect(primitivesAt).toBeGreaterThan(tokensAt);
    // An unlayered import beats every Tailwind layer regardless of specificity,
    // so a primitive would override a caller's utility (bg-green-100 on a Badge,
    // w-8 on a table head). The import must stay pinned to the components layer.
    expect(css.slice(primitivesAt, css.indexOf(";", primitivesAt))).toContain("layer(components)");
  });

  it("maps every semantic Tailwind color onto a shared --ms-* token", () => {
    expect(css).toMatch(/@theme inline\s*{/);
    for (const slot of [
      "background",
      "foreground",
      "card",
      "card-foreground",
      "popover",
      "popover-foreground",
      "primary",
      "primary-foreground",
      "secondary",
      "secondary-foreground",
      "muted",
      "muted-foreground",
      "accent",
      "accent-foreground",
      "destructive",
      "destructive-foreground",
      "border",
      "input",
      "ring",
    ]) {
      expect(css).toMatch(new RegExp(`--color-${slot}:\\s*var\\(--ms-${slot}\\)`));
    }
  });

  it("maps radii onto the shared radius scale", () => {
    expect(css).toMatch(/--radius-sm:\s*var\(--ms-radius-sm\)/);
    expect(css).toMatch(/--radius-md:\s*var\(--ms-radius-md\)/);
    expect(css).toMatch(/--radius-lg:\s*var\(--ms-radius-lg\)/);
    expect(css).toMatch(/--radius-xl:\s*var\(--ms-radius\)/);
  });

  it("has no local palette values or legacy hsl-triplet theme left behind", () => {
    expect(css).not.toMatch(/hsl\(var\(--/);
    // Real hex colors only; issue refs like "#1820" in comments must not trip it.
    expect(css).not.toMatch(/#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})\b/);
    // The dark selector is the shared one; nothing may still key off `.dark`.
    expect(css).not.toMatch(/\.dark[\s.,:]/);
    expect(css).toContain("@custom-variant dark (&:where(.ms-dark, .ms-dark *))");
  });

  it("derives the badge tint from the token, not from a hardcoded color", () => {
    expect(css).toMatch(
      /@supports[^{]*color-mix[^{]*\{[^}]*\.label-tint\s*\{[^}]*color-mix\(in srgb, var\(--label-color\) 12%, transparent\)/,
    );
    // Without @supports the bundler's fallback fills the badge in the text
    // color (invisible label). The plain rule may only set the text color.
    const plainRule = css.match(/\.label-tint\s*\{[^}]*\}/);
    expect(plainRule?.[0]).not.toContain("background-color");
  });
});

describe("vendored payload self-containment (upstream contract, re-verified here)", () => {
  it("contains no @import, url(), or network fetch in the design payload", () => {
    for (const rel of ["design/tokens.css", "design/primitives.css"]) {
      const text = readRepo(`${VENDOR_DIR}/${rel}`).toString("utf8");
      expect(text).not.toMatch(/@import/);
      expect(text).not.toMatch(/url\(/);
    }
    const themeJs = readRepo(`${VENDOR_DIR}/design/theme.js`).toString("utf8");
    expect(themeJs).not.toMatch(/fetch\(|XMLHttpRequest|WebSocket|importScripts/);
    expect(themeJs).toContain("misospace-ui-theme");
    expect(themeJs).toContain("ms-dark");
  });

  it("matches the manifest SRI strings", () => {
    const manifest = parseManifest(readFileSync(path.resolve(process.cwd(), MANIFEST_FILE), "utf8"));
    for (const [rel, entry] of Object.entries<{ sri: string }>(manifest.files)) {
      const digest = createHash("sha256").update(readRepo(`${VENDOR_DIR}/${rel}`)).digest("base64");
      expect(entry.sri).toBe(`sha256-${digest}`);
    }
  });
});

// Guard against the sha256Hex export drifting from node:crypto semantics.
describe("sha256Hex", () => {
  it("matches node:crypto", () => {
    expect(sha256Hex(Buffer.from("x"))).toBe(createHash("sha256").update("x").digest("hex"));
  });
});

describe("tar member-type gate rejects symlinks (#1823 review)", () => {
  function tarVerboseListing(src: string): string {
    // The archive lives outside the packed directory: writing it inside makes
    // tar exit 1 ("file changed as we read it"), not a real gate failure.
    const out = mkdtempSync(path.join(tmpdir(), "msui-tarout-"));
    try {
      const archive = path.join(out, "probe.tar.gz");
      const created = spawnSync("tar", ["-czf", archive, "."], { cwd: src, encoding: "utf8" });
      expect(created.status).toBe(0);
      const listed = spawnSync("tar", ["-tzvf", archive], { encoding: "utf8" });
      expect(listed.status).toBe(0);
      return listed.stdout;
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  }

  it("accepts a real archive of only regular files and directories", () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "msui-tartype-"));
    try {
      mkdirSync(path.join(tmp, "design"), { recursive: true });
      writeFileSync(path.join(tmp, "manifest.json"), "{}");
      writeFileSync(path.join(tmp, "design/tokens.css"), ":root{}");
      expect(() => assertSafeTarMemberTypes(tarVerboseListing(tmp))).not.toThrow();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("rejects an archive containing a symlink member, whose name alone is safe", () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "msui-tartype-"));
    try {
      mkdirSync(path.join(tmp, "design"), { recursive: true });
      writeFileSync(path.join(tmp, "manifest.json"), "{}");
      symlinkSync("/etc/passwd", path.join(tmp, "design/evil.css"));
      expect(() => assertSafeTarMemberTypes(tarVerboseListing(tmp))).toThrow(/member type "l"/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("rejects every non-regular, non-directory type in fabricated listings", () => {
    const stamp = "2026-01-01 00:00";
    expect(() =>
      assertSafeTarMemberTypes([
        `-rw-r--r-- user/group 0 ${stamp} design/tokens.css`,
        `hrw-r--r-- user/group 0 ${stamp} design/link tokens.css`,
      ].join("\n")),
    ).toThrow(/member type "h"/);
    expect(() =>
      assertSafeTarMemberTypes(`-rw-r--r-- user/group 0 ${stamp} design/tokens.css\n`),
    ).not.toThrow();
  });
});

describe("release URL is fixed, not attacker-shaped", () => {
  it("derives the canonical URL and rejects anything else", () => {
    expect(releaseUrlFor("0.1.0")).toBe(
      "https://github.com/misospace/ui/releases/download/v0.1.0/misospace-ui-0.1.0.tar.gz",
    );
    for (const bad of ["", "1.2", "v1.2.3", "1.2.3?x=", "../1.2.3", undefined]) {
      expect(() => releaseUrlFor(bad as unknown as string)).toThrow(/X\.Y\.Z/);
    }
  });
});

describe("re-anchor comparison binds the tree to the published bytes (#1823 review)", () => {
  const manifestText = readFileSync(path.resolve(process.cwd(), MANIFEST_FILE), "utf8");
  const manifest = parseManifest(manifestText);

  function releaseFiles(): Map<string, Buffer> {
    return new Map(
      Object.keys(manifest.files).map((rel) => [rel, readRepo(`${VENDOR_DIR}/${rel}`)] as const),
    );
  }

  function tmpCheckout(): string {
    const tmp = mkdtempSync(path.join(tmpdir(), "msui-reanchor-"));
    for (const rel of [
      PIN_FILE,
      MANIFEST_FILE,
      `${VENDOR_DIR}/design/tokens.css`,
      `${VENDOR_DIR}/design/primitives.css`,
      `${VENDOR_DIR}/design/theme.js`,
      PUBLIC_THEME_FILE,
    ]) {
      const dest = path.join(tmp, rel);
      mkdirSync(path.dirname(dest), { recursive: true });
      writeFileSync(dest, readRepo(rel));
    }
    return tmp;
  }

  it("passes when the checked-in tree is byte-identical to the release", () => {
    const root = tmpCheckout();
    try {
      expect(compareTreeToRelease({ manifestText, files: releaseFiles(), root })).toHaveLength(3);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("catches a manifest and payload edited together — the offline gate cannot", () => {
    const root = tmpCheckout();
    try {
      const tampered = Buffer.from(
        readRepo(`${VENDOR_DIR}/design/tokens.css`).toString("utf8") + "\n/* planted */\n",
      );
      const forged = JSON.parse(manifestText);
      forged.files["design/tokens.css"] = {
        sha256: createHash("sha256").update(tampered).digest("hex"),
        sri: `sha256-${createHash("sha256").update(tampered).digest("base64")}`,
        size: tampered.length,
      };
      writeFileSync(path.join(root, MANIFEST_FILE), JSON.stringify(forged, null, 2) + "\n");
      writeFileSync(path.join(root, `${VENDOR_DIR}/design/tokens.css`), tampered);
      // Self-referential agreement holds…
      expect(verifyCheckedInTree(root)).toBeTruthy();
      // …but the published bytes are the reference and they disagree.
      expect(() =>
        compareTreeToRelease({ manifestText, files: releaseFiles(), root }),
      ).toThrow(/manifest\.json differs/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("catches a vendored file that drifted from the release bytes", () => {
    const root = tmpCheckout();
    try {
      writeFileSync(path.join(root, `${VENDOR_DIR}/design/primitives.css`), "/* swapped */\n");
      expect(() =>
        compareTreeToRelease({ manifestText, files: releaseFiles(), root }),
      ).toThrow(/primitives\.css differs/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("catches a public mirror that drifted from the release theme.js", () => {
    const root = tmpCheckout();
    try {
      writeFileSync(path.join(root, PUBLIC_THEME_FILE), "/* planted */\n");
      expect(() =>
        compareTreeToRelease({ manifestText, files: releaseFiles(), root }),
      ).toThrow(/public\/vendor/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
