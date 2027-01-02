import { describe, expect, it } from "vitest";
import { buildGroomerSystemPrompt } from "./system-prompt";

describe("buildGroomerSystemPrompt", () => {
  const baseParams = {
    laneIds: "local|cloud|frontier|backlog",
    claimableIds: "local|cloud|frontier",
    backlogLaneId: "backlog",
    laneGuide: '  - "local" (default): Local development work\n  - "cloud" (escalation): Cloud infrastructure',
    defaultLaneId: "local",
    escalationLaneId: "cloud",
    statusLabels: "status/ready, status/in-progress, status/backlog",
    priorityLabels: "priority/p0, priority/p1, priority/p2, priority/p3",
    typeLabels: "type/bug, type/feature, type/chore, type/research, type/security",
  };

  it("interpolates lane ids into the prompt", () => {
    const prompt = buildGroomerSystemPrompt(baseParams);
    expect(prompt).toContain("local|cloud|frontier|backlog");
  });

  it("interpolates claimable lane ids", () => {
    const prompt = buildGroomerSystemPrompt(baseParams);
    expect(prompt).toContain("local|cloud|frontier");
  });

  it("includes backlog lane exclusion when backlogLaneId is set", () => {
    const prompt = buildGroomerSystemPrompt(baseParams);
    expect(prompt).toContain('NEVER "backlog"');
  });

  it("omits backlog lane exclusion when backlogLaneId is empty", () => {
    const prompt = buildGroomerSystemPrompt({ ...baseParams, backlogLaneId: "" });
    expect(prompt).not.toContain('NEVER "backlog"');
  });

  it("includes escalation guidance when escalationLaneId is set", () => {
    const prompt = buildGroomerSystemPrompt(baseParams);
    expect(prompt).toContain('Choose "cloud" when the work requires deciding between alternatives');
    expect(prompt).toContain("Judgement, not size, is the test");
  });

  it("omits escalation guidance when escalationLaneId is empty", () => {
    const prompt = buildGroomerSystemPrompt({ ...baseParams, escalationLaneId: "" });
    expect(prompt).not.toContain("ONLY for genuinely hard work");
  });

  it("includes the lane guide in the prompt", () => {
    const prompt = buildGroomerSystemPrompt(baseParams);
    expect(prompt).toContain('Claimable lanes:');
    expect(prompt).toContain('"local" (default)');
  });

  it("interpolates status labels", () => {
    const prompt = buildGroomerSystemPrompt(baseParams);
    expect(prompt).toContain("status/ready, status/in-progress, status/backlog");
  });

  it("interpolates priority labels", () => {
    const prompt = buildGroomerSystemPrompt(baseParams);
    expect(prompt).toContain("priority/p0, priority/p1, priority/p2, priority/p3");
  });

  it("interpolates type labels", () => {
    const prompt = buildGroomerSystemPrompt(baseParams);
    expect(prompt).toContain("type/bug, type/feature, type/chore, type/research, type/security");
  });

  it("includes title rewriting rules", () => {
    const prompt = buildGroomerSystemPrompt(baseParams);
    expect(prompt).toContain("Title rewriting rules:");
    expect(prompt).toContain("length < 10 chars");
  });

  it("includes body enrichment rules", () => {
    const prompt = buildGroomerSystemPrompt(baseParams);
    expect(prompt).toContain("Body enrichment rules:");
    expect(prompt).toContain("does not orient a worker in");
  });

  it("gates enrichment on repo orientation, not on body length", () => {
    // A detailed report from someone who does not know the codebase is long
    // and still needs enrichment. Gating on length skipped exactly those.
    const prompt = buildGroomerSystemPrompt(baseParams);
    expect(prompt).not.toContain("< 100 characters");
    expect(prompt).toContain("Length is NOT the test");
  });

  it("requires naming real files and forbids guessing paths", () => {
    const prompt = buildGroomerSystemPrompt(baseParams);
    expect(prompt).toContain("name the specific files a worker will need to change");
    expect(prompt).toContain("never guess a path");
  });

  it("forbids cross-repository blockers between Dispatch and Courier", () => {
    const prompt = buildGroomerSystemPrompt(baseParams);
    expect(prompt).toContain("independently mergeable, releasable, and deployable");
    expect(prompt).toContain("A sibling change that has not shipped in the other repository is NEVER a blocker");
  });

  it("keeps the rule against clobbering an existing body", () => {
    const prompt = buildGroomerSystemPrompt(baseParams);
    expect(prompt).toContain("Do NOT clobber existing body content");
  });

  it("judges enrichment from human text outside the managed section, not from earlier enrichment", () => {
    const prompt = buildGroomerSystemPrompt(baseParams);
    expect(prompt).toContain("<!-- dispatch-groomer:managed:start -->");
    expect(prompt).toContain("<!-- dispatch-groomer:managed:end -->");
    expect(prompt).toContain("outside any Dispatch-managed section");
    expect(prompt).toContain("never count its four parts");
    expect(prompt).toContain("propose a fresh proposedBody for the current human text even when the managed section still looks complete");
    expect(prompt).toContain("Dispatch then removes any stale managed section itself");
  });

  it("does not count acceptance criteria alone as verification", () => {
    const prompt = buildGroomerSystemPrompt(baseParams);
    expect(prompt).toContain("Acceptance criteria alone are not verification steps");
  });

  it("structures enrichment as plain-English Ask, Expected files, Build and Verify sections", () => {
    const prompt = buildGroomerSystemPrompt(baseParams);
    expect(prompt).toContain("plain-English");
    expect(prompt).toContain('"Ask:"');
    expect(prompt).toContain('"Expected files:"');
    expect(prompt).toContain('"Build:"');
    expect(prompt).toContain('"Verify:"');
    expect(prompt).toContain("one imperative ask");
    expect(prompt).toContain("verification steps with expected results");
  });

  it("asks one specific question when two targets are equally plausible", () => {
    const prompt = buildGroomerSystemPrompt(baseParams);
    expect(prompt).toContain("equally plausible");
    expect(prompt).toContain("ask one specific question");
    const bullet = prompt.split("\n").find((line) => line.includes("equally plausible"));
    expect(bullet).toContain("needs_info");
    expect(bullet).toContain("infoGap");
    expect(bullet).toContain("product_decision");
    expect(bullet).toContain("ask one specific question");
  });

  it("never presents a check that was not run as a successful verification", () => {
    const prompt = buildGroomerSystemPrompt(baseParams);
    expect(prompt).toContain("Never present a check you did not run");
  });

  it("maps child brief fields onto the rendered child body sections", () => {
    const prompt = buildGroomerSystemPrompt(baseParams);
    expect(prompt).toContain("`problem` as the Ask");
    expect(prompt).toContain("leading with one imperative sentence");
    expect(prompt).toContain("`relevantPaths` as Expected files");
    expect(prompt).toContain("`dependencies` as a separate Dependencies section");
    expect(prompt).toContain("never build or setup steps");
    expect(prompt).toContain("no Build section until its own grooming pass");
    expect(prompt).toContain("`acceptanceCriteria` as a separate Acceptance criteria section");
    expect(prompt).toContain("`tests` as the Verify checks");
  });

  it("does not present implementationBrief dependencies as Build setup steps", () => {
    const prompt = buildGroomerSystemPrompt(baseParams);
    expect(prompt).toContain("implementationBrief dependencies are blockers to name, not Build setup steps");
    expect(prompt).toContain("a dependency is never presented as a setup step");
  });

  it("includes comment rules about @mentions", () => {
    const prompt = buildGroomerSystemPrompt(baseParams);
    expect(prompt).toContain("Comment rules:");
    expect(prompt).toContain("NEVER include @username mentions in githubComment");
  });

  it("asks for the GroomingPlan shape, analysis separate from mutations", () => {
    const prompt = buildGroomerSystemPrompt(baseParams);
    expect(prompt).toContain('"actionability": "ready|needs_info|blocked|backlog|already_done"');
    expect(prompt).toContain('"workType": "implementation|design"');
    for (const section of ['"verdict"', '"implementationBrief"', '"mutations"', '"decomposition"', '"relatedWork"']) {
      expect(prompt).toContain(section);
    }
    expect(prompt).toContain('"verification": "automated_test|command|code_inspection|subjective"');
    // Status is derived from the verdict, never a label the model picks.
    expect(prompt).not.toContain('"labelsToAdd": ["status/ready"');
    expect(prompt).toContain("Never put status/* in labelsToAdd or labelsToRemove");
  });

  describe("evidence and readiness (dispatch#1062)", () => {
    it("restricts citations to the run's evidence catalog", () => {
      const prompt = buildGroomerSystemPrompt(baseParams);
      expect(prompt).toContain("Evidence you can cite");
      expect(prompt).toContain("Never invent an id");
    });

    it("treats automation comments as context, never support", () => {
      const prompt = buildGroomerSystemPrompt(baseParams);
      expect(prompt).toContain("it never counts as support for any decision");
    });

    it("states the readiness invariant the validator enforces", () => {
      const prompt = buildGroomerSystemPrompt(baseParams);
      expect(prompt).toContain("Readiness rules (Dispatch rejects a \"ready\" plan that breaks any of these)");
      expect(prompt).toContain("No material uncertainty remains.");
      expect(prompt).toContain("every acceptance criterion is deterministic");
      expect(prompt).toContain("decomposition.required is false");
    });

    it("describes the full child brief shape and when children may be emitted (dispatch#1066)", () => {
      const prompt = buildGroomerSystemPrompt(baseParams);
      for (const field of [
        "designDecision",
        "verifiedCurrentBehavior",
        "relevantPaths",
        "inScope",
        "outOfScope",
        "dependencies",
        "acceptanceCriteria",
        "tests",
      ]) {
        expect(prompt, field).toContain(field);
      }
      expect(prompt).toContain("complete bounded implementation brief");
      expect(prompt).toContain("never emit child briefs while a material design question remains unresolved");
      expect(prompt).toContain("that work goes to the escalation lane instead");
      expect(prompt).toContain("start as `status/backlog`");
    });

    it("makes every child brief field required, matching the apply-time completeness gate (dispatch#1066)", () => {
      const prompt = buildGroomerSystemPrompt(baseParams);
      expect(prompt).toContain("every field is required and non-blank");
      expect(prompt).toContain("every list except dependencies and steps must hold at least one entry");
      expect(prompt).toContain("dependencies and steps are the only ones that may be empty");
      expect(prompt).toContain("designDecision and verifiedCurrentBehavior must not be null");
      expect(prompt).toContain("no design choice; follow the existing pattern");
      expect(prompt).toContain("withholds the whole split");
    });

    it("asks for grounded, advisory setup/verify steps (#1992)", () => {
      const prompt = buildGroomerSystemPrompt(baseParams);
      expect(prompt).toContain("Setup/verification steps:");
      expect(prompt).toContain("at most 5 setup and 5 verify");
      expect(prompt).toContain("Never invent a command");
      expect(prompt).toContain("inherits the parent brief's steps");
    });

    it("requires setupStatus, literal commands, proves and found-only origin", () => {
      const prompt = buildGroomerSystemPrompt(baseParams);
      expect(prompt).toContain('"setupStatus": "needed|not_needed|unknown"');
      expect(prompt).toContain('origin: "found"');
      expect(prompt).toContain("never executes commands");
      expect(prompt).toContain("`manual: true`");
      expect(prompt).toContain("readiness does not inherit");
      expect(prompt).toContain('never a generic phrase like "tests pass"');
    });

    it("lets unknowns be recorded instead of guessed", () => {
      const prompt = buildGroomerSystemPrompt(baseParams);
      expect(prompt).toContain("Unknown is an answer.");
    });

    it("keeps design work out of the default lane and routes it to escalation", () => {
      const prompt = buildGroomerSystemPrompt(baseParams);
      expect(prompt).toContain('Design work never goes in the "local" lane.');
      expect(prompt).toContain('Design work may be ready only in the "cloud" lane');
      expect(prompt).toContain("Do not invent an implementation approach");
    });

    it("says design work is not ready when no escalation lane exists", () => {
      const prompt = buildGroomerSystemPrompt({ ...baseParams, escalationLaneId: "" });
      expect(prompt).toContain("No escalation lane is configured, so design work is not ready");
    });

    it("leaves dependency gating to Dispatch's depends-on gate", () => {
      const prompt = buildGroomerSystemPrompt(baseParams);
      expect(prompt).toContain('a declared blocker alone is not a reason to mark blocked');
    });
  });

  describe("info gap (dispatch#1452)", () => {
    it("carries infoGap in the verdict shape, null by default", () => {
      const prompt = buildGroomerSystemPrompt(baseParams);
      expect(prompt).toContain('"infoGap": null');
    });

    it("explains all four gap kinds, three of them human questions", () => {
      const prompt = buildGroomerSystemPrompt(baseParams);
      expect(prompt).toContain("product_decision");
      expect(prompt).toContain("external_fact");
      expect(prompt).toContain("runtime_reproduction");
      expect(prompt).toContain("investigation_incomplete");
    });

    it("keeps a failed tool or unread evidence out of the human-question lane", () => {
      const prompt = buildGroomerSystemPrompt(baseParams);
      expect(prompt).toContain("An unfinished investigation is NOT a human question");
      expect(prompt).toContain("failed or timed out");
      expect(prompt).toContain("do not launder a broken search into a maintainer question");
    });

    it("asks for no comment on an incomplete investigation (dispatch#1557)", () => {
      const prompt = buildGroomerSystemPrompt(baseParams);
      expect(prompt).toContain("An investigation_incomplete gap is a question for nobody");
      expect(prompt).toContain("leave githubComment null for it");
    });

    it("requires the one concrete question and the tools-cannot-answer reason", () => {
      const prompt = buildGroomerSystemPrompt(baseParams);
      expect(prompt).toContain("ONE concrete unanswered question");
      expect(prompt).toContain("whyToolsCannotAnswer");
      expect(prompt).toContain("a worker reading code is not needs_info");
    });
  });

  it("includes default lane guidance", () => {
    const prompt = buildGroomerSystemPrompt(baseParams);
    expect(prompt).toContain('Most ready work belongs in "local"');
  });

  describe("release signal (dispatch#1481)", () => {
    it("carries releaseSignal in the plan shape, null by default", () => {
      const prompt = buildGroomerSystemPrompt(baseParams);
      expect(prompt).toContain('"releaseSignal": null');
    });

    it("describes the field shape with every kind and significance", () => {
      const prompt = buildGroomerSystemPrompt(baseParams);
      expect(prompt).toContain('"kind": "feature|fix|architecture|internal"');
      expect(prompt).toContain('"significance": "routine|notable|major"');
      expect(prompt).toContain("evidenceRefs");
    });

    it("states the authority boundary: semantic-only, never shipped or done", () => {
      const prompt = buildGroomerSystemPrompt(baseParams);
      expect(prompt).toContain("it NEVER means the work is shipped or done");
      expect(prompt).toContain("Delivery stays authoritative to GitHub state");
      expect(prompt).toContain("an already_done verdict may carry semantic context but that alone can never become a shipped highlight");
      expect(prompt).toContain("no lane, priority, readiness or pickup change");
    });

    it("bounds the headline and ties evidenceRefs to the evidence list", () => {
      const prompt = buildGroomerSystemPrompt(baseParams);
      expect(prompt).toContain("≤120 chars");
      expect(prompt).toContain("every evidenceRefs entry must cite an id from the evidence list");
    });

    it("says when the field is null", () => {
      const prompt = buildGroomerSystemPrompt(baseParams);
      // The grammar requires the key (nullable), so the prompt says it is
      // always present rather than optional.
      expect(prompt).toContain("The key is always present in the response");
      expect(prompt).toContain("null when the work has no release-facing meaning");
      expect(prompt).not.toContain("releaseSignal is optional");
    });
  });

  describe("lane selection", () => {
    it("lets the groomer assign the escalation lane directly", () => {
      const prompt = buildGroomerSystemPrompt(baseParams);
      expect(prompt).toContain("Assign it directly when the issue calls for it");
      expect(prompt).not.toContain("you never need to pre-escalate");
      expect(prompt).not.toContain("the bridge automatically escalates");
    });

    it("keeps size out of the escalation test", () => {
      const prompt = buildGroomerSystemPrompt(baseParams);
      expect(prompt).toContain("do NOT escalate merely because an issue touches many files");
      expect(prompt).toContain("Judgement, not size, is the test");
    });

    it("makes no claim about what model any lane runs", () => {
      const prompt = buildGroomerSystemPrompt(baseParams);
      // Lane capability comes from the operator's lane descriptions, not from
      // assumptions baked into the prompt about local vs hosted models.
      expect(prompt).not.toContain("The local model is a capable coding model");
    });

    it("omits escalation guidance entirely when no escalation lane is configured", () => {
      const prompt = buildGroomerSystemPrompt({ ...baseParams, escalationLaneId: "" });
      expect(prompt).not.toContain("Judgement, not size, is the test");
      expect(prompt).toContain('Most ready work belongs in "local"');
    });
  
    describe("dispatch#957", () => {
      it("instructs the groomer to verify the issue's premise against the current base branch before choosing ready", () => {
        const prompt = buildGroomerSystemPrompt(baseParams);
        expect(prompt).toContain("VERIFY THE ISSUE'S PREMISE AGAINST THE CURRENT BASE BRANCH");
        expect(prompt).toContain("default branch");
        expect(prompt).toContain("read_file");
      });
  
      it("describes what already_done means and how the model should signal it", () => {
        const prompt = buildGroomerSystemPrompt(baseParams);
        expect(prompt).toContain('"already_done"');
        expect(prompt).toContain("status/done");
        expect(prompt).toContain('Set mutations.close to reason "already_done"');
        // The model does not need to call close — the runner handles it.
        expect(prompt).toContain("closes the issue on");
      });
  
      it("forbids hedging with ready when the premise cannot be verified", () => {
        const prompt = buildGroomerSystemPrompt(baseParams);
        expect(prompt).toContain('NOT choose "ready" as a hedge');
      });
    });
  });
});
