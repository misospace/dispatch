// @vitest-environment node
import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// #1809 review: the manual release stamps charts/dispatch/Chart.yaml with a
// line-scoped sed edit instead of a YAML re-serializer, and the stamp logic
// lives in scripts/stamp-chart-version.sh so CI exercises it. These tests run
// the real script against a copy of the real Chart.yaml, so a future change
// to the chart's top-level version shape fails here instead of at the first
// manual release.

const SCRIPT_PATH = join(process.cwd(), "scripts", "stamp-chart-version.sh");
const STAMPED_VERSION = "9.9.9";

function readRepoFile(...segments: string[]): string {
  return readFileSync(join(process.cwd(), ...segments), "utf8");
}

function runStamp(version: string, chartPath: string, cwd?: string, env?: NodeJS.ProcessEnv) {
  const result = spawnSync("bash", [SCRIPT_PATH, version, chartPath], {
    cwd,
    encoding: "utf8",
    env,
  });
  return {
    status: result.status,
    output: `${result.stdout ?? ""}${result.stderr ?? ""}`,
  };
}

function tempChart(contents: string): { dir: string; chart: string } {
  const dir = mkdtempSync(join(tmpdir(), "dispatch-chart-stamp-"));
  const chart = join(dir, "Chart.yaml");
  writeFileSync(chart, contents);
  return { dir, chart };
}

describe("stamp-chart-version.sh against the real Chart.yaml", () => {
  it("stamps version and appVersion and leaves every other byte untouched", () => {
    const original = readRepoFile("charts", "dispatch", "Chart.yaml");
    const { dir, chart } = tempChart(original);
    try {
      const run = runStamp(STAMPED_VERSION, chart);
      expect(run.status).toBe(0);

      const stamped = readFileSync(chart, "utf8");
      const before = original.split("\n");
      const after = stamped.split("\n");
      expect(after).toHaveLength(before.length);

      const changed: Array<{ index: number; from: string; to: string }> = [];
      before.forEach((line, i) => {
        if (line !== after[i]) changed.push({ index: i, from: line, to: after[i] });
      });
      // Only the two column-0 version keys move; the folded description block
      // and every other line stay byte-identical.
      expect(changed.map((c) => c.to).sort()).toEqual([
        `appVersion: ${STAMPED_VERSION}`,
        `version: ${STAMPED_VERSION}`,
      ]);
      for (const c of changed) {
        expect(c.from).toMatch(/^(appVersion|version): \S/);
      }

      // The indented dependency version must not be among the changed lines.
      const depLine = before.find((l) => /^\s+version: /.test(l));
      expect(depLine, "the real Chart.yaml must carry an indented dependency version").toBeDefined();
      expect(changed.some((c) => c.from === depLine)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("resolves charts/dispatch/Chart.yaml relative to the working directory when called with only a version", () => {
    // The workflow invokes the script with a single argument from the repo
    // root, so the default path must resolve the same way here.
    const dir = mkdtempSync(join(tmpdir(), "dispatch-chart-stamp-"));
    mkdirSync(join(dir, "charts", "dispatch"), { recursive: true });
    const chart = join(dir, "charts", "dispatch", "Chart.yaml");
    writeFileSync(chart, readRepoFile("charts", "dispatch", "Chart.yaml"));
    try {
      const result = spawnSync("bash", [SCRIPT_PATH, STAMPED_VERSION], {
        cwd: dir,
        encoding: "utf8",
      });
      expect(result.status).toBe(0);
      expect(readFileSync(chart, "utf8")).toContain(`version: ${STAMPED_VERSION}\n`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("stamp-chart-version.sh on a drifted chart shape", () => {
  it("fails when the top-level version keys are indented instead of at column 0", () => {
    const { dir, chart } = tempChart(
      [
        "apiVersion: v2",
        "name: dispatch",
        "release:",
        "  version: 1.0.0",
        "  appVersion: 1.0.0",
        "",
      ].join("\n"),
    );
    try {
      const run = runStamp(STAMPED_VERSION, chart);
      expect(run.status).toBe(1);
      expect(run.output).toContain(`did not apply version ${STAMPED_VERSION}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails when the top-level version keys are missing", () => {
    const { dir, chart } = tempChart(
      ["apiVersion: v2", "name: dispatch", "license: AGPL-3.0-only", ""].join("\n"),
    );
    try {
      const run = runStamp(STAMPED_VERSION, chart);
      expect(run.status).toBe(1);
      expect(run.output).toContain(`did not apply version ${STAMPED_VERSION}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("stamp-chart-version.sh portability", () => {
  it("leaves no stray file next to the chart", () => {
    // The stamp must not depend on sed's in-place flag, whose GNU and BSD
    // forms differ; a stray backup file beside the chart would ship in the
    // release commit.
    const { dir, chart } = tempChart(readRepoFile("charts", "dispatch", "Chart.yaml"));
    try {
      const run = runStamp(STAMPED_VERSION, chart);
      expect(run.status).toBe(0);
      expect(readdirSync(dir)).toEqual(["Chart.yaml"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps the chart's permissions", () => {
    const { dir, chart } = tempChart(readRepoFile("charts", "dispatch", "Chart.yaml"));
    try {
      chmodSync(chart, 0o640);
      const run = runStamp(STAMPED_VERSION, chart);
      expect(run.status).toBe(0);
      expect(statSync(chart).mode & 0o777).toBe(0o640);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("stamps the chart when sed refuses a bare in-place flag", () => {
    // BSD sed rejects an in-place flag with no backup suffix, where GNU sed
    // accepts it, so the script must not use the flag at all.
    const dir = mkdtempSync(join(tmpdir(), "dispatch-chart-stamp-"));
    const shimDir = join(dir, "bin");
    mkdirSync(shimDir, { recursive: true });
    const shim = join(shimDir, "sed");
    writeFileSync(
      shim,
      [
        "#!/usr/bin/env bash",
        'for arg in "$@"; do',
        '  if [ "$arg" = "-i" ]; then',
        '    echo "sed: -i option requires an argument" >&2',
        "    exit 1",
        "  fi",
        "done",
        `exec env PATH="${process.env.PATH ?? ""}" sed "$@"`,
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    const chart = join(dir, "Chart.yaml");
    writeFileSync(chart, readRepoFile("charts", "dispatch", "Chart.yaml"));
    try {
      const run = runStamp(STAMPED_VERSION, chart, undefined, {
        ...process.env,
        PATH: `${shimDir}:${process.env.PATH ?? ""}`,
      });
      expect(run.output).not.toContain("option requires an argument");
      expect(run.status).toBe(0);
      expect(readFileSync(chart, "utf8")).toContain(`version: ${STAMPED_VERSION}\n`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("stamp-chart-version.sh version validation", () => {
  it("rejects a version carrying sed or grep metacharacters without touching the chart", () => {
    const original = readRepoFile("charts", "dispatch", "Chart.yaml");
    const { dir, chart } = tempChart(original);
    try {
      // The script validates the version itself, so no caller can smuggle a
      // replacement metacharacter (&, backslash) or a path separator into the
      // sed or grep argument.
      const rejected = ["1.2.3&evil", "1.2.3\\1", "1.2.3/../evil", "v1.2.3", "1.2"];
      for (const version of rejected) {
        const run = runStamp(version, chart);
        expect(run.status, `version ${version} must be rejected`).not.toBe(0);
        expect(run.output).toMatch(/Invalid version|usage:/);
      }
      expect(readFileSync(chart, "utf8")).toBe(original);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("accepts the semver pre-release shape the release workflows accept", () => {
    const { dir, chart } = tempChart(readRepoFile("charts", "dispatch", "Chart.yaml"));
    try {
      const run = runStamp("1.2.3-rc.1", chart);
      expect(run.status).toBe(0);
      const stamped = readFileSync(chart, "utf8");
      expect(stamped).toContain("version: 1.2.3-rc.1\n");
      expect(stamped).toContain("appVersion: 1.2.3-rc.1\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("manual-release.yml bump-step wiring", () => {
  const workflow = readRepoFile(".github", "workflows", "manual-release.yml");

  it("stamps the chart through the tested script after npm version", () => {
    const bumpIdx = workflow.indexOf('npm version "$VERSION" --no-git-tag-version');
    const stampIdx = workflow.indexOf('scripts/stamp-chart-version.sh "$VERSION"');
    expect(bumpIdx).toBeGreaterThan(-1);
    expect(stampIdx).toBeGreaterThan(bumpIdx);
  });

  it("still validates the version before it reaches the stamp script", () => {
    expect(workflow).toContain('VERSION="${RAW_VERSION#v}"');
    expect(workflow).toContain("^[0-9]+\\.[0-9]+\\.[0-9]+");
  });

  it("leaves no inline Chart.yaml rewrite in the workflow", () => {
    expect(workflow).not.toMatch(/sed\b[^\n]*Chart\.yaml/);
    expect(workflow).not.toMatch(/yq[^\n]*Chart\.yaml/);
  });
});
