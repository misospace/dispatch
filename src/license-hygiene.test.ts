import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

// Build-time license guards (#1723): elkjs 0.11.1 (EPL-2.0) reaches the
// published images only through prisma -> @prisma/studio-core. The Dockerfile
// dependency stages stub Studio and delete elkjs so the shipped filesystems
// carry no EPL-2.0 code; these tests pin that contract statically, while the
// image workflow enforces it against the built filesystems.

function repoRoot(): string {
  let dir = path.resolve(import.meta.dirname, "..");
  while (!existsSync(path.join(dir, "Dockerfile")) && dir !== path.dirname(dir)) {
    dir = path.dirname(dir);
  }
  return dir;
}

const ROOT = repoRoot();
const dockerfile = readFileSync(path.join(ROOT, "Dockerfile"), "utf8");
const workflow = readFileSync(path.join(ROOT, ".github/workflows/image.yaml"), "utf8");
type LockEntry = {
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
};
const lock = JSON.parse(readFileSync(path.join(ROOT, "package-lock.json"), "utf8")) as {
  packages?: Record<string, LockEntry>;
};
const packages = lock.packages ?? {};
const lockHasElkjs = Boolean(packages["node_modules/elkjs"]);

/** Body of a Dockerfile stage: from its FROM header to the next FROM. */
function stageBody(name: string): string {
  const header = new RegExp(`^FROM [^\\n]* AS ${name}$`, "m");
  const match = header.exec(dockerfile);
  if (!match) throw new Error(`Dockerfile stage "${name}" is missing`);
  const rest = dockerfile.slice(match.index + match[0].length);
  const next = /^FROM /m.exec(rest);
  return next ? rest.slice(0, next.index) : rest;
}

function hasRemovalLayer(stage: string): boolean {
  const deletes = stage.includes("rm -rf node_modules/@prisma/studio-core node_modules/elkjs");
  const stubDir = stage.includes("node_modules/@prisma/studio-core/data");
  // The Dockerfile writes the four eager-require subpaths in one loop; the
  // generated files are "<subpath>.js", so a bare ".js" match is meaningless.
  const stubbed = stage.includes("for s in bff mysql2 node-sqlite postgresjs") &&
    stage.includes("$s.js");
  return deletes && stubDir && stubbed;
}

function dependentsOf(depName: string): string[] {
  return Object.entries(packages)
    .filter(([, entry]) =>
      [entry.dependencies, entry.optionalDependencies, entry.devDependencies].some(
        (map) => map && depName in map,
      ),
    )
    .map(([pkgPath]) => pkgPath);
}

describe("shipped-image license hygiene (#1723)", () => {
  // Once no locked package ships elkjs (a future Prisma stable drops
  // studio-core), the removal layer is a no-op and this guard retires; the
  // image-workflow asserts stay either way.
  it.skipIf(!lockHasElkjs)(
    "stub Studio and delete elkjs in both shipped dependency stages",
    () => {
      expect(hasRemovalLayer(stageBody("prod-deps"))).toBe(true);
      expect(hasRemovalLayer(stageBody("mcp-deps"))).toBe(true);
    },
  );

  it.skipIf(!lockHasElkjs)(
    "run the elkjs removal after the mcp-deps tsx install, which reifies studio-core again",
    () => {
      const mcp = stageBody("mcp-deps");
      expect(mcp.indexOf("npm install --no-save")).toBeGreaterThan(-1);
      expect(mcp.indexOf("rm -rf node_modules/@prisma/studio-core")).toBeGreaterThan(
        mcp.indexOf("npm install --no-save"),
      );
    },
  );

  it("assert elkjs absence against both built image filesystems", () => {
    expect(workflow).toContain("Assert runner image ships no elkjs");
    expect(workflow).toContain("Assert MCP image ships no elkjs");
  });

  it("keeps elkjs reachable only through the stubbed Studio chain", () => {
    // A new consumer of elkjs or @prisma/studio-core would slip past the
    // Studio stub; re-audit the shipped images if this fails.
    expect(dependentsOf("elkjs")).toEqual(["node_modules/@prisma/studio-core"]);
    expect(dependentsOf("@prisma/studio-core")).toEqual(["node_modules/prisma"]);
  });
});
