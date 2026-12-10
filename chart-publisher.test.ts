// @vitest-environment node
import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

// #1809 review: the Helm chart has exactly one publisher. publish-release.yml
// used to package and push the chart from its own runner copy, so a release
// could race two publishers onto one OCI ref. These guards fail CI if a
// second publisher reappears or if the sole publisher loses the parity gate
// that keeps a drifted chart out of the registry.

const WORKFLOWS_DIR = join(process.cwd(), ".github", "workflows");

function workflowFiles(): string[] {
  return readdirSync(WORKFLOWS_DIR)
    .filter((name) => /\.ya?ml$/.test(name))
    .sort();
}

function readWorkflow(name: string): string {
  return readFileSync(join(WORKFLOWS_DIR, name), "utf8");
}

function withoutComments(workflow: string): string {
  return workflow
    .split("\n")
    .filter((line) => !line.trim().startsWith("#"))
    .join("\n");
}

describe("chart publisher ownership", () => {
  it("pushes the chart from exactly one workflow", () => {
    const publishers = workflowFiles().filter((name) => {
      const code = withoutComments(readWorkflow(name));
      return /helm\s+push/i.test(code) || /oci:\/\/ghcr\.io\/misospace\/charts/i.test(code);
    });
    expect(publishers).toEqual(["publish-chart.yaml"]);
  });

  it("keeps helm tooling and package publishing out of publish-release.yml", () => {
    const code = withoutComments(readWorkflow("publish-release.yml"));
    expect(code).not.toMatch(/\bhelm\b/i);
    expect(code).not.toMatch(/packages:\s*write/);
    expect(code).not.toMatch(/yq\s+-i/);
  });

  it("keeps the parity gate and the registry permission in publish-chart.yaml", () => {
    const workflow = readWorkflow("publish-chart.yaml");
    expect(workflow).toMatch(/packages:\s*write/);
    expect(workflow).toContain("Verify Chart.yaml matches the release tag");
  });

  it("requires the release PR to carry the stamped chart", () => {
    const workflow = readWorkflow("publish-release.yml");
    const allowList = workflow
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line.startsWith("EXPECTED="));
    expect(allowList, "publish-release.yml must keep a release PR file allow-list").toBeDefined();
    expect(allowList).toContain("charts/dispatch/Chart.yaml");
  });

  it("keeps the fail-closed chart parity check ahead of tag creation", () => {
    const code = withoutComments(readWorkflow("publish-release.yml"));
    const validationStart = code.indexOf("- name: Resolve and validate release metadata");
    const tagStart = code.indexOf("- name: Create tag at merge commit");
    expect(validationStart, "publish-release.yml must keep its metadata validation step").toBeGreaterThan(-1);
    expect(tagStart, "publish-release.yml must keep its tag creation step").toBeGreaterThan(validationStart);
    const validationStep = code.slice(validationStart, tagStart);
    expect(validationStep).toContain("CHART_VERSION=$(yq -r .version charts/dispatch/Chart.yaml)");
    expect(validationStep).toContain("CHART_APPVERSION=$(yq -r .appVersion charts/dispatch/Chart.yaml)");
    expect(validationStep).toContain('[ "$CHART_VERSION" != "$VERSION" ] || [ "$CHART_APPVERSION" != "$VERSION" ]');
    expect(validationStep).toContain("exit 1");
  });
});
