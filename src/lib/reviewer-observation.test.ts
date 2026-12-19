import { afterEach, describe, expect, it } from "vitest";
import {
  classifyReviewerObservation,
  classifyReviewCheckFailure,
  isReviewerCheckName,
  isReviewerIdentity,
  parseReviewerHandoff,
  parseReviewerHandoffBlock,
  reviewerIntakeVersionToken,
} from "./reviewer-observation";

const HEAD = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const OTHER_HEAD = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

function envCleanup() {
  const saved = {
    reviewers: process.env.PR_REVIEWER_IDENTITIES,
    checks: process.env.PR_REVIEW_CHECK_NAMES,
  };
  afterEach(() => {
    if (saved.reviewers === undefined) delete process.env.PR_REVIEWER_IDENTITIES;
    else process.env.PR_REVIEWER_IDENTITIES = saved.reviewers;
    if (saved.checks === undefined) delete process.env.PR_REVIEW_CHECK_NAMES;
    else process.env.PR_REVIEW_CHECK_NAMES = saved.checks;
  });
}

function configure(reviewers = "saffron[bot]", checks = "ai pr review,review") {
  process.env.PR_REVIEWER_IDENTITIES = reviewers;
  process.env.PR_REVIEW_CHECK_NAMES = checks;
}

/** Render the container exactly as the producer does: anchor line, fence, one-line payload, closer. */
function handoffBlock(doc: Record<string, unknown>): string {
  return `<!-- ai-pr-reviewer-handoff:v1 -->\n\`\`\`json\n${JSON.stringify(doc)}\n\`\`\``;
}

function handoffDoc(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: "review-handoff/v1",
    review_id: "9f3c2a1b7d04e5c6",
    head_sha: HEAD,
    verdict: "request_changes",
    review_result: "issues",
    required_checks: "complete",
    items: [
      {
        id: "3f2a".padEnd(64, "0"),
        severity: "major",
        category: "bug",
        path: "src/a.ts",
        line: 42,
        message: "swallows the parse error",
      },
    ],
    items_total: 1,
    items_truncated: false,
    unresolved_requirement_ids: [],
    unresolved_requirement_ids_total: 0,
    unresolved_requirement_ids_truncated: false,
    unresolved_required_checks: [],
    unresolved_required_checks_total: 0,
    unresolved_required_checks_truncated: false,
    unresolved_review_obligations: [],
    unresolved_review_obligations_total: 0,
    unresolved_review_obligations_truncated: false,
    derived_obligation_state: "complete",
    ...overrides,
  };
}

/**
 * The published #1823 zero-item unavailable shape (review at f5cdedf):
 * misleading request_changes verdict over an empty handoff, degraded
 * no-evidence run. Native state was COMMENTED; the handoff is the authority.
 */
function unavailableZeroItemBody(): string {
  const prose =
    "**Review unavailable**\n\n" +
    "The analysis engine could not run (request-error; fallback model failed). " +
    "No review verdict was produced — this is a coverage gap, not a PR defect.";
  const doc = handoffDoc({
    verdict: "request_changes",
    review_result: "partial",
    required_checks: "incomplete",
    items: [],
    items_total: 0,
    items_truncated: false,
    derived_obligation_state: "unavailable",
  });
  return `${prose}\n\n${handoffBlock(doc)}`;
}

describe("parseReviewerHandoffBlock", () => {
  it("reads the first anchored block with the exact fence grammar", () => {
    const body = `preamble\n${handoffBlock(handoffDoc())}\ntail`;
    const located = parseReviewerHandoffBlock(body);
    expect(located.status).toBe("ok");
    if (located.status === "ok") {
      expect(JSON.parse(located.payload).schema).toBe("review-handoff/v1");
    }
  });

  it("reads an anchor whose line carries trailing content as absent", () => {
    const body = `<!-- ai-pr-reviewer-handoff:v1 --> trailing\n\`\`\`json\n{}\n\`\`\``;
    expect(parseReviewerHandoffBlock(body).status).toBe("absent");
  });

  it("refuses a mismatched fence closer as a malformed anchored block", () => {
    const body = `<!-- ai-pr-reviewer-handoff:v1 -->\n\`\`\`json\n{"a":1}\n\`\`\`\``;
    // FOUR backticks closer — must not match the three-backtick opener.
    expect(parseReviewerHandoffBlock(body).status).toBe("malformed_fence");
  });

  it("refuses a non-json fence after the anchor as malformed", () => {
    const body = `<!-- ai-pr-reviewer-handoff:v1 -->\n\`\`\`\n{"a":1}\n\`\`\``;
    expect(parseReviewerHandoffBlock(body).status).toBe("malformed_fence");
  });
});

describe("parseReviewerHandoff", () => {
  envCleanup();

  it("accepts the canonical zero-item document and reports honest counts", () => {
    const parsed = parseReviewerHandoff(JSON.stringify(handoffDoc({ items: [], items_total: 0 })));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.doc.items).toBe(0);
      expect(parsed.doc.itemsTotal).toBe(0);
      expect(parsed.doc.itemSeverities).toEqual([]);
    }
  });

  it("collects the severity of every listed item (#1901)", () => {
    const parsed = parseReviewerHandoff(
      JSON.stringify(
        handoffDoc({
          items: [
            { id: null, severity: "info", message: "naming nit" },
            { id: null, severity: "minor", message: "style nit" },
          ],
          items_total: 2,
          items_truncated: false,
        }),
      ),
    );
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.doc.items).toBe(2);
      expect(parsed.doc.itemSeverities).toEqual(["info", "minor"]);
    }
  });

  it("refuses a foreign or misspelled schema", () => {
    expect(parseReviewerHandoff(JSON.stringify(handoffDoc({ schema: "review-handoff/v2" }))).ok).toBe(false);
    expect(parseReviewerHandoff(JSON.stringify(handoffDoc({ schema: "review-handoff/v1 " }))).ok).toBe(false);
  });

  it("refuses an empty review_id", () => {
    expect(parseReviewerHandoff(JSON.stringify(handoffDoc({ review_id: "  " }))).ok).toBe(false);
  });

  it("refuses the three counter contradictions", () => {
    // total below listed length
    expect(parseReviewerHandoff(JSON.stringify(handoffDoc({ items_total: 0 }))).ok).toBe(false);
    // claims no truncation while total disagrees with the list
    expect(
      parseReviewerHandoff(JSON.stringify(handoffDoc({ items_total: 3, items_truncated: false }))).ok,
    ).toBe(false);
    // claims truncation whose total matches the list exactly
    expect(
      parseReviewerHandoff(JSON.stringify(handoffDoc({ items_total: 1, items_truncated: true }))).ok,
    ).toBe(false);
  });

  it("treats a null counter as unknown, never a contradiction and never zero-certainty", () => {
    const parsed = parseReviewerHandoff(
      JSON.stringify(handoffDoc({ items_total: undefined, items_truncated: null })),
    );
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.doc.itemsTotal).toBeNull();
  });

  it("refuses obligation rows outside the published vocabulary", () => {
    for (const row of [
      { id: "x", source: "derived", status: "unmet", cause: null, text: "t" },
      { id: "x", source: "must_check", status: "satisfied", cause: null, text: "t" },
      { id: "x", source: "must_check", status: "unresolved", cause: null, text: "t" },
      { id: "x", source: "must_check", status: "unmet", cause: "because", text: "t" },
    ]) {
      const parsed = parseReviewerHandoff(
        JSON.stringify(
          handoffDoc({
            items: [],
            items_total: 0,
            unresolved_review_obligations: [row],
            unresolved_review_obligations_total: 1,
          }),
        ),
      );
      expect(parsed.ok, JSON.stringify(row)).toBe(false);
    }
  });

  it("accepts a proven-unmet blocking obligation row", () => {
    const parsed = parseReviewerHandoff(
      JSON.stringify(
        handoffDoc({
          items: [],
          items_total: 0,
          unresolved_review_obligations: [
            {
              id: "must-check-1",
              source: "must_check",
              status: "unmet",
              cause: "missing-source-evidence",
              text: "verify the changelog entry",
            },
          ],
          unresolved_review_obligations_total: 1,
        }),
      ),
    );
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.doc.obligations).toBe(1);
  });

  it("ignores unknown keys: a newer producer cannot turn genuine envelopes into noise", () => {
    const parsed = parseReviewerHandoff(JSON.stringify(handoffDoc({ future_field: { a: 1 } })));
    expect(parsed.ok).toBe(true);
  });

  it("refuses an oversized payload", () => {
    const parsed = parseReviewerHandoff(JSON.stringify(handoffDoc({ pad: "x".repeat(9000) })));
    expect(parsed.ok).toBe(false);
  });
});

describe("classifyReviewerObservation", () => {
  envCleanup();

  it("holds the published #1823 zero-item unavailable envelope with a misleading verdict", () => {
    configure();
    const obs = classifyReviewerObservation({
      actorLogin: "saffron[bot]",
      body: unavailableZeroItemBody(),
      currentHeadSha: HEAD,
    });
    expect(obs.authority).toBe("current");
    expect(obs.actionable).toBe(false);
    expect(obs.reason).toBe("zero_pr_owned_signals");
    expect(reviewerIntakeVersionToken(obs)).toBe("hold");
  });

  it("holds a partial approve that only carries reviewer-owned coverage gaps", () => {
    configure();
    const prose =
      "**Partial coverage** — CI check failed to run for the coverage probe; " +
      "tests were skipped by the runner (Error: coverage collector unavailable).";
    const doc = handoffDoc({
      verdict: "approve",
      review_result: "partial",
      required_checks: "incomplete",
      items: [],
      items_total: 0,
      unresolved_requirement_ids: ["REQ-7"],
      unresolved_requirement_ids_total: 1,
      unresolved_required_checks: ["tests cover the new path"],
      unresolved_required_checks_total: 1,
      derived_obligation_state: "unavailable",
    });
    const obs = classifyReviewerObservation({
      actorLogin: "saffron[bot]",
      body: `${prose}\n\n${handoffBlock(doc)}`,
      currentHeadSha: HEAD,
    });
    expect(obs.authority).toBe("current");
    expect(obs.actionable).toBe(false);
    expect(obs.reviewOwned.requirements).toBe(true);
    expect(obs.reviewOwned.requiredChecks).toBe(true);
  });

  it("delivers a mixed partial review that carries an actual code finding", () => {
    configure();
    const doc = handoffDoc({ review_result: "partial", required_checks: "incomplete" });
    const obs = classifyReviewerObservation({
      actorLogin: "saffron[bot]",
      body: handoffBlock(doc),
      currentHeadSha: HEAD,
    });
    expect(obs.authority).toBe("current");
    expect(obs.actionable).toBe(true);
    expect(obs.reason).toBe("handoff_items_present");
    expect(reviewerIntakeVersionToken(obs)).toBe("findings");
  });

  it("counts a truncated total above the listed items as genuine findings", () => {
    configure();
    const doc = handoffDoc({ items: [], items_total: 3, items_truncated: true });
    const obs = classifyReviewerObservation({
      actorLogin: "saffron[bot]",
      body: handoffBlock(doc),
      currentHeadSha: HEAD,
    });
    expect(obs.actionable).toBe(true);
  });

  it("delivers a proven PR-owned unmet obligation without model findings", () => {
    configure();
    const doc = handoffDoc({
      items: [],
      items_total: 0,
      unresolved_review_obligations: [
        { id: "must-check-1", source: "must_check", status: "unmet", cause: null, text: "ship the migration test" },
      ],
      unresolved_review_obligations_total: 1,
    });
    const obs = classifyReviewerObservation({
      actorLogin: "saffron[bot]",
      body: handoffBlock(doc),
      currentHeadSha: HEAD,
    });
    expect(obs.authority).toBe("current");
    expect(obs.actionable).toBe(true);
    expect(obs.reason).toBe("pr_owned_unmet_obligations");
  });

  it("refuses a stale envelope without suppressing (falls back to legacy intake)", () => {
    configure();
    const obs = classifyReviewerObservation({
      actorLogin: "saffron[bot]",
      body: unavailableZeroItemBody(),
      currentHeadSha: OTHER_HEAD,
    });
    expect(obs.authority).toBe("stale");
    expect(reviewerIntakeVersionToken(obs)).toBeNull();
  });

  it("refuses to decide without a head to bind against", () => {
    configure();
    const obs = classifyReviewerObservation({
      actorLogin: "saffron[bot]",
      body: unavailableZeroItemBody(),
      currentHeadSha: null,
    });
    expect(obs.authority).toBe("unbound");
  });

  it("treats a malformed envelope as absent metadata, never as a hold", () => {
    configure();
    const body = `body\n${handoffBlock(handoffDoc({ items_total: 99 }))}`; // contradicts itself
    const obs = classifyReviewerObservation({
      actorLogin: "saffron[bot]",
      body,
      currentHeadSha: HEAD,
    });
    expect(obs.authority).toBe("malformed");
    expect(obs.reason).toBe("document_refused_counters");
  });

  it("refuses a foreign publisher even with a perfectly valid envelope", () => {
    configure();
    const obs = classifyReviewerObservation({
      actorLogin: "random-contributor",
      body: unavailableZeroItemBody(),
      currentHeadSha: HEAD,
    });
    expect(obs.authority).toBe("not_reviewer");
    expect(reviewerIntakeVersionToken(obs)).toBeNull();
  });

  it("with no configured reviewer identities nothing is ever held", () => {
    configure("");
    const obs = classifyReviewerObservation({
      actorLogin: "saffron[bot]",
      body: unavailableZeroItemBody(),
      currentHeadSha: HEAD,
    });
    expect(obs.authority).toBe("not_reviewer");
  });

  it("matches publisher provenance case-insensitively", () => {
    configure("Saffron[BOT]");
    expect(isReviewerIdentity("saffron[bot]")).toBe(true);
    const obs = classifyReviewerObservation({
      actorLogin: "Saffron[Bot]",
      body: unavailableZeroItemBody(),
      currentHeadSha: HEAD,
    });
    expect(obs.authority).toBe("current");
  });

  it("keeps legacy telemetry compatibility in both directions", () => {
    configure();
    const findings = classifyReviewerObservation({
      actorLogin: "saffron[bot]",
      body: `review prose <!-- ai-pr-reviewer:${JSON.stringify({ version: 3, head_sha: HEAD, review_result: "issues" })} -->`,
      currentHeadSha: HEAD,
    });
    expect(findings.authority).toBe("current");
    expect(findings.actionable).toBe(true);
    expect(findings.source).toBe("legacy-telemetry");

    const partial = classifyReviewerObservation({
      actorLogin: "saffron[bot]",
      body: `review prose <!-- ai-pr-reviewer:${JSON.stringify({ version: 3, head_sha: HEAD, review_result: "partial" })} -->`,
      currentHeadSha: HEAD,
    });
    expect(partial.authority).toBe("current");
    expect(partial.actionable).toBe(false);

    const unknownVocabulary = classifyReviewerObservation({
      actorLogin: "saffron[bot]",
      body: `review prose <!-- ai-pr-reviewer:${JSON.stringify({ head_sha: HEAD, review_result: "definitely-new" })} -->`,
      currentHeadSha: HEAD,
    });
    expect(unknownVocabulary.authority).toBe("unavailable");
  });

  it("treats a stale legacy marker as no decision", () => {
    configure();
    const obs = classifyReviewerObservation({
      actorLogin: "saffron[bot]",
      body: `<!-- ai-pr-reviewer:${JSON.stringify({ head_sha: OTHER_HEAD, review_result: "partial" })} -->`,
      currentHeadSha: HEAD,
    });
    expect(obs.authority).toBe("stale");
  });

  it("binds a legacy marker only to a real matching head (#1833)", () => {
    configure();
    // Marker without a head: binds to nothing — it must not suppress
    // genuine feedback nor deliver work on an unbound marker.
    const markerWithoutHead = classifyReviewerObservation({
      actorLogin: "saffron[bot]",
      body: `<!-- ai-pr-reviewer:${JSON.stringify({ review_result: "partial" })} -->`,
      currentHeadSha: HEAD,
    });
    expect(markerWithoutHead.authority).toBe("unbound");
    expect(markerWithoutHead.reason).toBe("no_head_to_bind");
    expect(reviewerIntakeVersionToken(markerWithoutHead)).toBeNull();

    // No observed head to bind against: same unbound decision.
    const withoutObservedHead = classifyReviewerObservation({
      actorLogin: "saffron[bot]",
      body: `<!-- ai-pr-reviewer:${JSON.stringify({ head_sha: HEAD, review_result: "issues" })} -->`,
      currentHeadSha: null,
    });
    expect(withoutObservedHead.authority).toBe("unbound");
    expect(reviewerIntakeVersionToken(withoutObservedHead)).toBeNull();
  });

  it("refuses a malformed anchored fence instead of falling through to legacy authority (#1833)", () => {
    configure();
    // Anchor present, fence grammar broken, plus a legacy marker that would
    // decide on its own: the malformed block must not silently defer to it.
    const body =
      `<!-- ai-pr-reviewer-handoff:v1 -->\n\`\`\`json\n{"schema": "review-handoff/v1"}\n\`\`\`\`\n\n` +
      `<!-- ai-pr-reviewer:${JSON.stringify({ head_sha: HEAD, review_result: "partial" })} -->`;
    const obs = classifyReviewerObservation({
      actorLogin: "saffron[bot]",
      body,
      currentHeadSha: HEAD,
    });
    expect(obs.authority).toBe("malformed");
    expect(obs.reason).toBe("document_refused_fence");
    expect(obs.source).toBe("handoff");
  });

  it("reports a plain body as no machine surface", () => {
    configure();
    const obs = classifyReviewerObservation({
      actorLogin: "saffron[bot]",
      body: "Please rename `parseThing` to `parseHeader` for clarity.",
      currentHeadSha: HEAD,
    });
    expect(obs.authority).toBe("unavailable");
  });
});

describe("classifyReviewCheckFailure", () => {
  envCleanup();

  it("returns null for checks outside the configured reviewer job names", () => {
    configure();
    expect(classifyReviewCheckFailure("test", "provider failure")).toBeNull();
    expect(isReviewerCheckName("Test")).toBe(false);
  });

  it("classifies provider/tool/publication outages as operational", () => {
    configure();
    expect(isReviewerCheckName("AI PR Review")).toBe(true);
    expect(classifyReviewCheckFailure("review", "request-error: provider 503; fallback model failed")).toBe(
      "operational",
    );
    expect(classifyReviewCheckFailure("review", "rate limit exceeded, review unavailable")).toBe("operational");
    expect(classifyReviewCheckFailure("review", "publication failed: native_submission_failed")).toBe("operational");
  });

  it("classifies PR-caused workflow/config failures as pr_config", () => {
    configure();
    expect(
      classifyReviewCheckFailure("review", "Invalid workflow file: .github/workflows/ai-pr-review.yaml (line 12)"),
    ).toBe("pr_config");
    expect(classifyReviewCheckFailure("review", "Unexpected input: 'model-nam' is not a valid input")).toBe(
      "pr_config",
    );
  });

  it("defers without evidence rather than guessing", () => {
    configure();
    expect(classifyReviewCheckFailure("review", "job terminated with exit code 1")).toBe("indeterminate");
    expect(classifyReviewCheckFailure("review", "")).toBe("indeterminate");
  });

  it("no configured reviewer check names means every check keeps the generic gate", () => {
    configure("saffron[bot]", "");
    expect(classifyReviewCheckFailure("review", "provider failure")).toBeNull();
  });
});
