import { describe, expect, it } from "vitest";
import { getLaneIds, setLaneConfig } from "@/lib/lane-config";
import type { GroomingEvidenceSnapshot } from "./evidence-snapshot";
import { buildEvidenceCatalog } from "./plan-evidence";
import { buildGroomingPlanResponseSchema } from "./plan-schema";
import { PLAN_LABELS } from "./plan";

const snapshot: GroomingEvidenceSnapshot = {
  capturedAt: "2026-09-26T00:00:00.000Z",
  repoFullName: "org/repo",
  defaultBranch: "main",
  headSha: "abc123",
  pinnedRef: "abc123",
  issue: { number: 1, title: "t", body: null, labels: [], state: "open", updatedAt: "", url: "" },
  issueFingerprint: "fp",
  comments: [{ id: "5", author: "alice", createdAt: "", body: "b", provenance: "human_comment", authoritative: true }],
  evidenceDigest: "d",
  warnings: [],
  sources: [
    { path: "src/a.ts", provenance: "repository", via: "read", ref: "abc123" },
    { key: "github:pr:org/repo#2", provenance: "github_pull_request", state: "merged", url: null, via: "read", observedAt: "", ref: null },
  ],
};

type Node = Record<string, any>;

function walk(node: unknown, visit: (n: Node, path: string) => void, path = "$"): void {
  if (!node || typeof node !== "object") return;
  const n = node as Node;
  visit(n, path);
  if (n.properties) for (const [k, v] of Object.entries(n.properties)) walk(v, visit, `${path}.${k}`);
  if (n.items) walk(n.items, visit, `${path}[]`);
  if (Array.isArray(n.anyOf)) n.anyOf.forEach((v: unknown, i: number) => walk(v, visit, `${path}|${i}`));
}

describe("buildGroomingPlanResponseSchema", () => {
  const schema = buildGroomingPlanResponseSchema(buildEvidenceCatalog(snapshot)) as Node;

  it("requires every section and forbids extra properties on every object", () => {
    expect(schema.required).toEqual(["verdict", "implementationBrief", "mutations", "decomposition", "relatedWork", "releaseSignal"]);
    walk(schema, (n, path) => {
      if (n.type === "object" && n.properties) {
        expect(n.additionalProperties, path).toBe(false);
        expect(n.required, path).toEqual(Object.keys(n.properties));
      }
    });
  });

  it("bounds every string and array", () => {
    walk(schema, (n, path) => {
      if (n.type === "string" && !n.enum) expect(typeof n.maxLength, path).toBe("number");
      if (n.type === "array") expect(typeof n.maxItems, path).toBe("number");
    });
  });

  it("derives the lane enum from configured lanes", () => {
    expect(schema.properties.verdict.properties.lane.properties.id.enum).toEqual(getLaneIds());
    setLaneConfig({ lanes: [{ id: "only", title: "Only", claimable: true, role: "default" }] });
    const custom = buildGroomingPlanResponseSchema() as Node;
    expect(custom.properties.verdict.properties.lane.properties.id.enum).toEqual(["only"]);
  });

  it("constrains labels to the priority/type allowlist, never status", () => {
    const labels = schema.properties.mutations.properties.labelsToAdd.items.enum as string[];
    expect(labels).toEqual([...PLAN_LABELS]);
    expect(labels.some((l) => l.startsWith("status/"))).toBe(false);
  });

  it("constrains evidence ids to this run's catalog, by kind", () => {
    const verdictRefs = schema.properties.verdict.properties.evidenceRefs.items.enum;
    expect(verdictRefs).toEqual(["issue", "comment:5", "repo:src/a.ts", "github:pr:org/repo#2"]);
    const brief = schema.properties.implementationBrief.anyOf[1];
    expect(brief.properties.relevantPaths.items.properties.ref.enum).toEqual(["repo:src/a.ts"]);
    expect(schema.properties.relatedWork.items.properties.ref.enum).toEqual(["github:pr:org/repo#2"]);
  });

  it("bounds already_done close criteria and constrains their evidence to repository ids (dispatch#1099)", () => {
    const close = schema.properties.mutations.properties.close.anyOf[1];
    const criteria = close.properties.criteria;
    expect(close.required).toContain("criteria");
    expect(criteria.maxItems).toBe(12);
    expect(criteria.items.properties.evidenceRef.enum).toEqual(["repo:src/a.ts"]);
    expect(criteria.items.properties.excerpt).toMatchObject({ type: "string", minLength: 24, maxLength: 300 });
  });

  it("describes the full child brief shape (dispatch#1066)", () => {
    const childBriefs = schema.properties.decomposition.properties.childBriefs;
    expect(childBriefs.maxItems).toBe(8);
    expect(childBriefs.items.required).toEqual([
      "title",
      "problem",
      "designDecision",
      "verifiedCurrentBehavior",
      "relevantPaths",
      "inScope",
      "outOfScope",
      "dependencies",
      "acceptanceCriteria",
      "tests",
      "setupStatus",
      "steps",
    ]);
    const props = childBriefs.items.properties;
    expect(props.title).toMatchObject({ type: "string", minLength: 10, maxLength: 200 });
    expect(props.problem).toMatchObject({ type: "string", maxLength: 1000 });
    expect(props.designDecision).toMatchObject({ anyOf: [{ type: "null" }, { type: "string", maxLength: 1000 }] });
    expect(props.verifiedCurrentBehavior).toMatchObject({ anyOf: [{ type: "null" }, { type: "string", maxLength: 1000 }] });
    for (const key of ["relevantPaths", "inScope", "outOfScope", "dependencies", "tests"]) {
      expect(props[key], key).toMatchObject({ type: "array", maxItems: 12, items: { type: "string", maxLength: 300 } });
    }
    expect(props.acceptanceCriteria).toMatchObject({ type: "array", maxItems: 8, items: { type: "string", maxLength: 300 } });
    expect(props.setupStatus).toMatchObject({ anyOf: [{ type: "null" }, { type: "string", enum: ["needed", "not_needed", "unknown"] }] });
    expect(props.steps).toMatchObject({ type: "array", maxItems: 10 });
    expect(props.steps.items.properties.kind.enum).toEqual(["setup", "verify"]);
    expect(props.steps.items.properties.evidence.maxItems).toBe(4);
    expect(props.steps.items.properties.command).toMatchObject({ anyOf: [{ type: "null" }, { type: "string", maxLength: 300 }] });
    expect(props.steps.items.properties.cwd).toMatchObject({ anyOf: [{ type: "null" }, { type: "string", maxLength: 300 }] });
    expect(props.steps.items.properties.origin).toMatchObject({ anyOf: [{ type: "null" }, { type: "string", enum: ["found", "run"] }] });
    expect(props.steps.items.properties.proves).toMatchObject({ anyOf: [{ type: "null" }, { type: "string", maxLength: 300 }] });
    expect(props.steps.items.properties.manual).toMatchObject({ anyOf: [{ type: "null" }, { type: "boolean" }] });
    const brief = schema.properties.implementationBrief.anyOf[1];
    expect(brief.required).toContain("steps");
    expect(brief.required).toContain("setupStatus");
    expect(brief.properties.setupStatus).toMatchObject({ anyOf: [{ type: "null" }, { type: "string", enum: ["needed", "not_needed", "unknown"] }] });
    expect(brief.properties.steps.maxItems).toBe(10);
    expect(brief.properties.acceptanceCriteria.items.properties.command).toMatchObject({ anyOf: [{ type: "null" }, { type: "string", maxLength: 300 }] });
    expect(brief.properties.acceptanceCriteria.items.properties.cwd).toMatchObject({ anyOf: [{ type: "null" }, { type: "string", maxLength: 300 }] });
  });

  it("forces arrays empty when the catalog has no ids of the needed kind", () => {
    const bare = buildGroomingPlanResponseSchema(buildEvidenceCatalog({ ...snapshot, sources: [] })) as Node;
    expect(bare.properties.relatedWork.maxItems).toBe(0);
    expect(bare.properties.implementationBrief.anyOf[1].properties.relevantPaths.maxItems).toBe(0);
    expect(bare.properties.mutations.properties.close.anyOf[1].properties.criteria.maxItems).toBe(0);
  });

  it("carries the needs_info info gap as a required nullable object (dispatch#1452)", () => {
    const verdict = schema.properties.verdict;
    expect(verdict.required).toContain("infoGap");
    const infoGap = verdict.properties.infoGap;
    expect(infoGap.anyOf[0]).toEqual({ type: "null" });
    const filled = infoGap.anyOf[1];
    expect(filled.required).toEqual(["kind", "question", "whyToolsCannotAnswer"]);
    expect(filled.properties.kind.enum).toEqual([
      "product_decision",
      "external_fact",
      "runtime_reproduction",
      "investigation_incomplete",
    ]);
    expect(filled.properties.question).toMatchObject({ type: "string", maxLength: 1000 });
    expect(filled.properties.whyToolsCannotAnswer).toMatchObject({ type: "string", maxLength: 1000 });
  });

  it("falls back to bounded strings without a catalog", () => {
    const plain = buildGroomingPlanResponseSchema() as Node;
    expect(plain.properties.verdict.properties.evidenceRefs.items).toMatchObject({ type: "string", maxLength: 300 });
  });

  it("carries the release signal as a required nullable object (dispatch#1481)", () => {
    const releaseSignal = schema.properties.releaseSignal;
    expect(releaseSignal.anyOf[0]).toEqual({ type: "null" });
    const filled = releaseSignal.anyOf[1];
    expect(filled.required).toEqual(["kind", "headline", "significance", "evidenceRefs"]);
    expect(filled.properties.kind.enum).toEqual(["feature", "fix", "architecture", "internal"]);
    expect(filled.properties.significance.enum).toEqual(["routine", "notable", "major"]);
    expect(filled.properties.headline).toMatchObject({ type: "string", maxLength: 120 });
    expect(filled.properties.evidenceRefs.items.enum).toEqual(["issue", "comment:5", "repo:src/a.ts", "github:pr:org/repo#2"]);
  });

  it("grammar-rejects an out-of-vocabulary release signal kind (dispatch#1481)", () => {
    const kind = schema.properties.releaseSignal.anyOf[1].properties.kind;
    expect(kind.type).toBe("string");
    expect(kind.enum).not.toContain("shipped");
    expect(kind.enum).not.toContain("delivered");
  });

  it("contains no provider or model names", () => {
    const text = JSON.stringify(schema).toLowerCase();
    for (const name of ["openai", "anthropic", "claude", "gpt", "gemini", "llama", "qwen", "gemma", "mistral", "deepseek"]) {
      expect(text).not.toContain(name);
    }
  });
});
