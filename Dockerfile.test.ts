// @vitest-environment node
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import ts from "typescript";

// Vitest runs tests from the project root, so `process.cwd()` is the
// repository root regardless of where the test file lives.
const dockerfilePath = join(process.cwd(), "Dockerfile");

function readDockerfile() {
  return readFileSync(dockerfilePath, "utf8");
}

/**
 * Split the Dockerfile into per-stage sections keyed by the stage name
 * declared after each `FROM ... AS <name>` directive.
 *
 * A `FROM` instruction may carry leading flags (e.g. `--platform=linux/amd64`)
 * before the image reference, and a stage name only ever follows an explicit
 * `AS <name>` clause. Capture the image separately from the optional name so a
 * `FROM --platform=... base AS builder` line registers stage `builder`, not
 * `--platform=...` or the base image (issue #1178). An unnamed `FROM` still
 * starts a fresh section (so its body is not mis-attributed to the previous
 * stage) but is not itself keyed.
 */
function splitIntoStages(dockerfile: string): Map<string, string> {
  const stages = new Map<string, string>();
  const lines = dockerfile.split("\n");
  let currentName: string | null = null;
  let buffer: string[] = [];
  const fromRe = /^\s*FROM\s+(?:--\S+\s+)*(\S+)(?:\s+AS\s+(\S+))?/i;
  const flush = () => {
    if (currentName !== null) {
      stages.set(currentName, buffer.join("\n"));
    }
  };
  for (const line of lines) {
    const match = line.match(fromRe);
    if (match) {
      flush();
      currentName = match[2] ?? null;
      buffer = [];
    } else if (currentName !== null) {
      buffer.push(line);
    }
  }
  flush();
  return stages;
}

/**
 * Regression tests for issue #533: the builder stage used to hardcode
 * `ENV DATABASE_URL=postgresql://localhost:5432/dispatch`, which silently
 * overrode any `--build-arg DATABASE_URL=...` and could mislead Prisma's
 * client generation. The builder must instead inherit from the ARG.
 */
describe("Dockerfile builder stage DATABASE_URL", () => {
  it("declares DATABASE_URL as a build ARG with a placeholder default", () => {
    const dockerfile = readDockerfile();
    const argMatch = dockerfile.match(/^ARG\s+DATABASE_URL\s*=\s*(\S+)/m);
    expect(argMatch, "expected an ARG DATABASE_URL declaration in the Dockerfile").not.toBeNull();
    expect(argMatch![1]).toBe("postgresql://localhost:5432/dispatch");
  });

  it("makes the ENV DATABASE_URL inherit from the ARG instead of hardcoding a value", () => {
    const dockerfile = readDockerfile();
    // Find the ENV DATABASE_URL line and make sure it is referencing the ARG,
    // not a literal placeholder that would clobber --build-arg overrides.
    const envLineMatch = dockerfile.match(/^ENV\s+DATABASE_URL\s*=\s*(.+)$/m);
    expect(envLineMatch, "expected an ENV DATABASE_URL declaration in the Dockerfile").not.toBeNull();
    const envValue = envLineMatch![1].trim();
    expect(envValue).toBe("${DATABASE_URL}");
    expect(envValue).not.toBe("postgresql://localhost:5432/dispatch");
  });

  it("keeps ENV DATABASE_URL strictly inside the builder stage", () => {
    const dockerfile = readDockerfile();
    const stages = splitIntoStages(dockerfile);
    const builder = stages.get("builder");
    expect(builder, "expected a `builder` stage in the Dockerfile").toBeDefined();
    expect(builder!).toContain("ENV DATABASE_URL");

    for (const [name, body] of stages) {
      if (name === "builder") continue;
      expect(
        body,
        `non-builder stage "${name}" must not set ENV DATABASE_URL (issue #533)`,
      ).not.toMatch(/^ENV\s+DATABASE_URL\b/m);
    }
  });
});

/**
 * Regression tests for issue #1173: the MCP image must be assembled from the
 * production-only mcp-deps tree, never from the dev-inclusive `deps` stage,
 * and mcp-deps itself must stay a production-only install.
 */
describe("Dockerfile MCP image wiring", () => {
  it("ships the MCP image from the production-only mcp-deps tree", () => {
    const stages = splitIntoStages(readDockerfile());
    const mcp = stages.get("mcp");
    expect(mcp, "expected a `mcp` stage in the Dockerfile").toBeDefined();
    expect(mcp).toContain("COPY --from=mcp-deps /app/node_modules ./node_modules");
    expect(mcp).toContain("COPY --from=mcp-deps /app/package.json ./package.json");
    expect(
      mcp,
      "mcp stage must not copy from the dev-inclusive deps stage",
    ).not.toContain("COPY --from=deps ");
  });

  it("installs mcp-deps without dev dependencies", () => {
    const stages = splitIntoStages(readDockerfile());
    const mcpDeps = stages.get("mcp-deps");
    expect(mcpDeps, "expected an `mcp-deps` stage in the Dockerfile").toBeDefined();
    expect(mcpDeps).toContain("npm ci --omit=dev");
    expect(
      mcpDeps,
      "mcp-deps must add tsx via the layer-local manifest rewrite (reads the range from devDependencies)",
    ).toContain("devDependencies.tsx");
    expect(
      mcpDeps,
      "mcp-deps must install the tsx layer with --no-save (no manifest/lock writes)",
    ).toContain("npm install --no-save");
    expect(
      mcpDeps,
      "mcp-deps stage must not set ENV DATABASE_URL (belt for issue #533)",
    ).not.toMatch(/^ENV\s+DATABASE_URL\b/m);
  });
});

/**
 * Regression tests for issue #1875: the MCP image ships only the server's
 * import closure, copied file by file. When `mc-client.ts` gained an
 * `@/types` import the build broke because `src/types/index.ts` was not in
 * the COPY set. These tests statically resolve every local import of the
 * copied files and require each to resolve to a file in the same set, so a
 * new import outside the closure fails here instead of in the image build.
 */
describe("Dockerfile MCP image import closure (#1875)", () => {
  /** Repo-relative source paths of context-copied TypeScript files in a stage. */
  function copiedTsSources(stageBody: string): string[] {
    const sources: string[] = [];
    for (const line of stageBody.split("\n")) {
      const match = line.match(/^\s*COPY\s+(--\S+\s+)?(.+)$/);
      if (!match || match[1]) continue; // skip FROM-flag lines (--from=...)
      const tokens = match[2].trim().split(/\s+/);
      if (tokens.length < 2) continue;
      for (const src of tokens.slice(0, -1)) {
        if (/\.(ts|tsx)$/.test(src)) sources.push(src);
      }
    }
    return sources;
  }

  /**
   * Local (non-package) import specifiers of a source file's text. Parsed as
   * TypeScript so only real code counts: a specifier inside a comment or a
   * string literal (e.g. a commented-out import) is not an import and must not
   * become a phantom COPY requirement.
   */
  function localImportsIn(fileName: string, body: string): string[] {
    const sourceFile = ts.createSourceFile(
      fileName,
      body,
      ts.ScriptTarget.Latest,
      true,
      fileName.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    );
    const specifiers: string[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isStringLiteral(node)) {
        const parent = node.parent;
        const isModuleSpecifier =
          (ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent)) &&
          parent.moduleSpecifier === node;
        const isDynamicImport =
          ts.isCallExpression(parent) &&
          parent.expression.kind === ts.SyntaxKind.ImportKeyword &&
          parent.arguments[0] === node;
        const isImportTypeArgument =
          ts.isLiteralTypeNode(parent) &&
          ts.isImportTypeNode(parent.parent) &&
          parent.parent.argument === parent;
        if (isModuleSpecifier || isDynamicImport || isImportTypeArgument) {
          specifiers.push(node.text);
        }
      }
      ts.forEachChild(node, visit);
    };
    ts.forEachChild(sourceFile, visit);
    return specifiers.filter(
      (spec) => spec.startsWith("@/") || spec.startsWith("./") || spec.startsWith("../"),
    );
  }

  /** Local (non-package) import specifiers of a source file on disk. */
  function localImports(file: string): string[] {
    return localImportsIn(file, readFileSync(file, "utf8"));
  }

  /** Candidate repo-relative paths a specifier could resolve to, if the file existed. */
  function resolveCandidates(fromFile: string, specifier: string): string[] {
    const base = specifier.startsWith("@/")
      ? `src/${specifier.slice(2)}`
      : join(dirname(fromFile), specifier);
    const normalized = base.replace(/\.js$/, "");
    return [base, `${normalized}.ts`, `${normalized}.tsx`, `${normalized}/index.ts`];
  }

  it("copies every file the MCP image's local imports resolve to", () => {
    const stages = splitIntoStages(readDockerfile());
    const mcp = stages.get("mcp");
    expect(mcp, "expected a `mcp` stage in the Dockerfile").toBeDefined();

    const copied = new Set(copiedTsSources(mcp!));
    expect(copied.size).toBeGreaterThan(0);

    const missing: string[] = [];
    for (const src of copied) {
      for (const spec of localImports(src)) {
        const candidates = resolveCandidates(src, spec);
        if (!candidates.some((candidate) => copied.has(candidate))) {
          missing.push(`${src} imports '${spec}' -> ${candidates[0]} (not in the mcp COPY set)`);
        }
      }
    }
    expect(missing, "MCP image import closure must be complete").toEqual([]);
  });

  it("ignores specifiers that appear only in comments or string literals", () => {
    const body = [
      '// import { STATUS_LABELS } from "@/ghost";',
      '/* export { x } from "@/also-ghost"; */',
      'const doc = "call isValidLane() from \\"@/lib/lane-config\\" today";',
      'import { getClaimableLanes } from "./lane-config";',
      'const mod = import("./dynamic-target");',
      'type Repo = import("./repo-types").Repo;',
      'import { z } from "zod";',
    ].join("\n");
    expect(localImportsIn("fixture.ts", body)).toEqual([
      "./lane-config",
      "./dynamic-target",
      "./repo-types",
    ]);
  });
});

/**
 * Regression tests for issue #1178: `splitIntoStages` captured the first token
 * after `FROM` as the base image and made the `AS` keyword optional, so a
 * `FROM --platform=... base AS name` line was registered under the wrong key
 * (the platform flag, or the base image) instead of its real stage name. Any
 * stage-scoped assertion then silently read the wrong section.
 */
describe("Dockerfile stage splitting with FROM flags", () => {
  it("keys a --platform stage by its AS name, not the flag or base image", () => {
    const dockerfile = [
      "FROM --platform=linux/amd64 node:24 AS foo",
      "WORKDIR /app",
      "RUN echo foo",
    ].join("\n");
    const stages = splitIntoStages(dockerfile);

    expect(stages.has("foo"), "stage must be keyed by its AS name").toBe(true);
    expect(stages.get("foo")).toContain("WORKDIR /app");
    expect(stages.get("foo")).toContain("RUN echo foo");
    expect(stages.has("--platform=linux/amd64")).toBe(false);
    expect(stages.has("node:24")).toBe(false);
  });

  it("resolves a downstream stage that builds on a --platform stage", () => {
    const dockerfile = [
      "FROM --platform=$BUILDPLATFORM node:24-bookworm-slim AS builder",
      "ENV BUILDER=1",
      "FROM builder AS runner",
      "ENV RUNNER=1",
    ].join("\n");
    const stages = splitIntoStages(dockerfile);

    expect(stages.get("builder")).toContain("ENV BUILDER=1");
    expect(stages.get("builder")).not.toContain("ENV RUNNER=1");
    expect(stages.get("runner")).toContain("ENV RUNNER=1");
    expect(stages.get("runner")).not.toContain("ENV BUILDER=1");
    expect(stages.has("--platform=$BUILDPLATFORM")).toBe(false);
  });

  it("still parses plain named stages without a flag", () => {
    const stages = splitIntoStages(readDockerfile());
    for (const name of ["base", "deps", "prod-deps", "mcp-deps", "builder", "runner", "mcp"]) {
      expect(stages.has(name), `expected a \`${name}\` stage`).toBe(true);
    }
  });
});
