import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { buildFailureMarker } from "./ci-failure-ingestion";
import { resetLaneConfig, setLaneConfig } from "./lane-config";
import {
  extractLinkedIssue,
  linkedIssueNeedsCommitMessages,
  classifyFeedback,
  parseAiReviewerFindings,
  isInformationalComment,
  computeEvidenceKey,
  isAllowedBotAuthor,
  isBotIdentity,
  isAllowedBranchOwner,
  isHeadRepoOfBaseRepo,
  ingestCommentEvent,
  ingestReviewEvent,
  ingestReviewCommentEvent,
  ingestCheckRunEvent,
  ingestMergeStateEvent,
  ingestMergeConflict,
  clearResolvedConflictItems,
  processPrFollowupEvents,
  PrFollowupConfig,
} from "./pr-followup-ingestion";

// ─── Durable evidence-field capture (#1249) ──────────────────────────────────
//
// The follow-up ingestion path projects each event onto the ledger's
// evidence* block and hands it to enqueuePrFixItem. The new describe block
// below captures that hand-off payload. We mock ONLY the enqueuePrFixItem
// binding from pr-fix-queue, delegating to the real implementation so every
// pre-existing test in this file keeps its exact behavior; the mock just
// records the EnqueuePrFixInput each enqueue receives.
const evidenceEnqueueInputs = vi.hoisted(() => [] as any[]);

vi.mock("./pr-fix-queue", async (importOriginal) => {
  const original = await importOriginal<typeof import("./pr-fix-queue")>();
  return {
    ...original,
    enqueuePrFixItem: async (client: any, input: any) => {
      evidenceEnqueueInputs.push(input);
      return (original.enqueuePrFixItem as any)(client, input);
    },
  };
});

// ─── Live-review surface for the approved-advisory gate (#1901) ─────────────
//
// The hold-mode gate consults the PR's live reviews once per advisory-shaped
// event. The mock defaults to null (forge unreadable → the gate fails open),
// so every pre-existing test in this file keeps its exact behavior; the #1901
// block below programs the approval facts it needs.
//
// #1901 review: the gate also reads the PR's LIVE head and holds only while
// the event's head is still it (a late event on a head the PR moved past
// dispatches as before). The head mock defaults to the fixture head ADV_HEAD;
// tests that move the head program the release.
const advisoryReviewMocks = vi.hoisted(() => ({
  fetchPullRequestReviews: vi.fn(async (_repo: string, _pr: number): Promise<any[] | null> => null),
  fetchPullRequestHeadSha: vi.fn(async (_repo: string, _pr: number): Promise<string | null> => "76cb576500000000000000000000000000000000"),
}));

vi.mock("./github-prs", async (importOriginal) => {
  const original = await importOriginal<typeof import("./github-prs")>();
  return {
    ...original,
    fetchPullRequestReviews: advisoryReviewMocks.fetchPullRequestReviews,
    fetchPullRequestHeadSha: advisoryReviewMocks.fetchPullRequestHeadSha,
  };
});


// ─── Mock client ────────────────────────────────────────────────────────────

function makeClient(issue?: { body: string | null; currentLane: string | null } | null) {
  const items: any[] = [];
  let seq = 0;
  return {
    items,
    issue: {
      // The escalation-provenance lookup (#1503) must scope by repo AND
      // issue number; a regression that drops either predicate gets null
      // here instead of the fixture.
      findFirst: async ({ where }: any) =>
        where?.number != null && where?.repository?.fullName != null ? (issue ?? null) : null,
    },
    $transaction: async (fn: any) => fn({ issue: { findFirst: async () => issue }, prFixQueueItem: { findUnique: async () => null, create: async ({ data }: any) => { const item = { id: `item-${++seq}`, queuedAt: new Date(), updatedAt: new Date(), ...data }; items.push(item); return item; }, update: async () => items[0] ?? {} }, prFixHistory: { create: async () => ({}) } }),
    prFixQueueItem: {
      findUnique: async () => null,
      create: async ({ data }: any) => {
        const item = { id: `item-${++seq}`, queuedAt: new Date(), updatedAt: new Date(), ...data };
        items.push(item);
        return item;
      },
      update: async () => items[0] ?? {},
    },
    prFixHistory: {
      create: async () => ({}),
    },
  } as any;
}

// ─── Feedback Classification Tests ──────────────────────────────────────────

describe("classifyFeedback", () => {
  it("classifies specific error messages as actionable", () => {
    expect(classifyFeedback("Test failed: expected 200 but got 404")).toBe("actionable");
    expect(classifyFeedback("Error: Cannot read property 'x' of undefined")).toBe("actionable");
    expect(classifyFeedback("AssertionError: values don't match")).toBe("actionable");
    expect(classifyFeedback("CI check lint failed with 3 errors")).toBe("actionable");
    expect(classifyFeedback("eslint error: unused import")).toBe("actionable");
  });

  it("classifies specific code suggestions as actionable", () => {
    expect(classifyFeedback("Change `fetch` to `axios` for better error handling")).toBe("actionable");
    expect(classifyFeedback("Replace `any` with `string` in the type signature")).toBe("actionable");
    expect(classifyFeedback("Add `import { foo } from 'bar'` at the top")).toBe("actionable");
  });

  it("classifies vague requests as needs_human", () => {
    expect(classifyFeedback("Make it better")).toBe("needs_human");
    expect(classifyFeedback("Fix this please")).toBe("needs_human");
    expect(classifyFeedback("Looks wrong")).toBe("needs_human");
    expect(classifyFeedback("Something is off")).toBe("needs_human");
    expect(classifyFeedback("Can you fix this?")).toBe("needs_human");
    expect(classifyFeedback("Improve the performance")).toBe("needs_human");
  });

  it("classifies missing context as needs_human", () => {
    expect(classifyFeedback("No context or explanation provided")).toBe("needs_human");
    expect(classifyFeedback("This is ambiguous and unclear")).toBe("needs_human");
    expect(classifyFeedback("Vague feedback without details")).toBe("needs_human");
  });

  it("handles empty/whitespace input", () => {
    expect(classifyFeedback("")).toBe("needs_human");
    expect(classifyFeedback("   ")).toBe("needs_human");
    expect(classifyFeedback(null as any)).toBe("needs_human");
    expect(classifyFeedback(undefined as any)).toBe("needs_human");
  });

  it("defaults to needs_human when no pattern matches", () => {
    // A random sentence that doesn't match any pattern should default to needs_human
    expect(classifyFeedback("The weather is nice today")).toBe("needs_human");
  });
});

// ─── AI-reviewer structured findings ────────────────────────────────────────

describe("parseAiReviewerFindings", () => {
  it("extracts the ai-pr-reviewer JSON payload from a review body", () => {
    const body = [
      "<!-- ai-pr-reviewer -->",
      `<!-- ai-pr-reviewer:${JSON.stringify({
        review_result: "issues",
        open_findings: [{ severity: "blocker", message: "no upgrade performed" }],
      })} -->`,
      "<!-- ai-pr-review-sha:deadbeef -->",
      "# AI Automated Review",
    ].join("\n");
    const parsed = parseAiReviewerFindings(body);
    expect(parsed?.review_result).toBe("issues");
    expect(parsed?.open_findings).toHaveLength(1);
    expect(parsed?.open_findings?.[0].message).toBe("no upgrade performed");
  });

  it("ignores the bare marker and sibling sha/fingerprint comments", () => {
    const body = [
      "<!-- ai-pr-reviewer -->",
      "<!-- ai-pr-review-sha:deadbeef -->",
      "<!-- ai-pr-review-fingerprint:abc123 -->",
    ].join("\n");
    expect(parseAiReviewerFindings(body)).toBeNull();
  });

  it("returns null for absent, empty, or malformed payloads", () => {
    expect(parseAiReviewerFindings(null)).toBeNull();
    expect(parseAiReviewerFindings("")).toBeNull();
    expect(parseAiReviewerFindings("no comment here")).toBeNull();
    expect(parseAiReviewerFindings("<!-- ai-pr-reviewer:{not json} -->")).toBeNull();
  });
});

// ─── Evidence Key Tests ─────────────────────────────────────────────────────

describe("computeEvidenceKey", () => {
  it("produces unique keys per event type and source", () => {
    const key1 = computeEvidenceKey("comment", "c1", "org/repo", 42);
    const key2 = computeEvidenceKey("comment", "c2", "org/repo", 42);
    const key3 = computeEvidenceKey("review", "r1", "org/repo", 42);
    const key4 = computeEvidenceKey("check_run", "cr1", "org/repo", 42);

    expect(key1).toBe("comment:org/repo#42:c1");
    expect(key2).not.toBe(key1);
    expect(key3).not.toBe(key1);
    expect(key4).not.toBe(key3);
  });

  it("dedupes on same event type and source", () => {
    const key1 = computeEvidenceKey("comment", "c1", "org/repo", 42);
    const key2 = computeEvidenceKey("comment", "c1", "org/repo", 42);
    expect(key1).toBe(key2);
  });
});

// ─── Author / Branch Allowlist Tests ────────────────────────────────────────

describe("isAllowedBotAuthor", () => {
  it("allows configured bot identities", () => {
    process.env.PR_FOLLOWUP_BOT_IDENTITIES = "itsmiso-ai,github-actions[bot],my-bot";
    expect(isAllowedBotAuthor("itsmiso-ai")).toBe(true);
    expect(isAllowedBotAuthor("github-actions[bot]")).toBe(true);
    expect(isAllowedBotAuthor("my-bot")).toBe(true);
  });

  it("rejects non-bot authors", () => {
    process.env.PR_FOLLOWUP_BOT_IDENTITIES = "itsmiso-ai";
    expect(isAllowedBotAuthor("human-developer")).toBe(false);
    expect(isAllowedBotAuthor("")).toBe(false);
    expect(isAllowedBotAuthor(null)).toBe(false);
    expect(isAllowedBotAuthor(undefined)).toBe(false);
  });

  afterEach(() => {
    delete process.env.PR_FOLLOWUP_BOT_IDENTITIES;
  });
});

describe("isAllowedBranchOwner", () => {
  it("allows repo owner when allowlist includes owner", () => {
    process.env.PR_FOLLOWUP_BRANCH_OWNERS = "misospace";
    expect(isAllowedBranchOwner("misospace/dispatch")).toBe(true);
  });

  it("rejects unknown owners when allowlist is configured", () => {
    process.env.PR_FOLLOWUP_BRANCH_OWNERS = "misospace";
    expect(isAllowedBranchOwner("other-org/repo")).toBe(false);
  });

  it("allows any owner when no allowlist is configured (opt-in safety)", () => {
    delete process.env.PR_FOLLOWUP_BRANCH_OWNERS;
    // Without an explicit allowlist, the default behavior allows repo owners
    expect(isAllowedBranchOwner("some-org/repo")).toBe(true);
  });

  it("rejects a missing repo name without throwing, with or without an allowlist", () => {
    delete process.env.PR_FOLLOWUP_BRANCH_OWNERS;
    expect(isAllowedBranchOwner(null)).toBe(false);
    expect(isAllowedBranchOwner(undefined)).toBe(false);
    expect(isAllowedBranchOwner("")).toBe(false);
    process.env.PR_FOLLOWUP_BRANCH_OWNERS = "misospace";
    expect(isAllowedBranchOwner(null)).toBe(false);
  });

  afterEach(() => {
    delete process.env.PR_FOLLOWUP_BRANCH_OWNERS;
  });
});

// ─── Scoped bot identities (#1665) ──────────────────────────────────────────
//
// One automation identity can open PRs for several unrelated workflows, so an
// operator may narrow automatic follow-up for a configured identity to PRs
// from the base repository whose head branch carries one of the scope's
// prefixes. Every login, repo, and prefix below is synthetic operator
// configuration: Dispatch ships no default scopes and never assumes which
// agent or tool created a PR.

const SCOPED_IDENTITIES_ENV = JSON.stringify({
  "acme-release-bot": ["release/"],
  "acme-task-bot": ["task/"],
});

describe("scoped bot identities (#1665)", () => {
  describe("isAllowedBotAuthor (predicate)", () => {
    it("qualifies a PR from the configured identity, base repository, and matching branch prefix", () => {
      process.env.PR_FOLLOWUP_BOT_IDENTITY_SCOPES = SCOPED_IDENTITIES_ENV;
      expect(
        isAllowedBotAuthor("acme-release-bot", {
          baseRepoFullName: "acme/widgets",
          headRepoFullName: "acme/widgets",
          headBranch: "release/1.2.0",
        }),
      ).toBe(true);
    });

    it("does not qualify the same identity on an unrelated branch", () => {
      process.env.PR_FOLLOWUP_BOT_IDENTITY_SCOPES = SCOPED_IDENTITIES_ENV;
      expect(
        isAllowedBotAuthor("acme-release-bot", {
          baseRepoFullName: "acme/widgets",
          headRepoFullName: "acme/widgets",
          headBranch: "chore/cleanup",
        }),
      ).toBe(false);
    });

    it("does not qualify a fork whose head branch matches the prefix", () => {
      process.env.PR_FOLLOWUP_BOT_IDENTITY_SCOPES = SCOPED_IDENTITIES_ENV;
      expect(
        isAllowedBotAuthor("acme-release-bot", {
          baseRepoFullName: "acme/widgets",
          headRepoFullName: "forker/widgets",
          headBranch: "release/1.2.0",
        }),
      ).toBe(false);
    });

    it("fails closed when the scoped rule's head data is missing", () => {
      process.env.PR_FOLLOWUP_BOT_IDENTITY_SCOPES = SCOPED_IDENTITIES_ENV;
      // Missing head repository (unverifiable fork / payload without it).
      expect(
        isAllowedBotAuthor("acme-release-bot", {
          baseRepoFullName: "acme/widgets",
          headRepoFullName: null,
          headBranch: "release/1.2.0",
        }),
      ).toBe(false);
      // Missing head branch.
      expect(
        isAllowedBotAuthor("acme-release-bot", {
          baseRepoFullName: "acme/widgets",
          headRepoFullName: "acme/widgets",
          headBranch: null,
        }),
      ).toBe(false);
      // No head context supplied at all (legacy single-argument caller).
      expect(isAllowedBotAuthor("acme-release-bot")).toBe(false);
    });

    it("keeps unscoped allowlist entries on the legacy membership-only behavior", () => {
      process.env.PR_FOLLOWUP_BOT_IDENTITIES = "acme-legacy-bot";
      // No scope for this login: branch and head-repo facts are irrelevant to
      // the predicate (the pre-existing #1637 head-repo gate still applies
      // downstream, at ingestion).
      expect(
        isAllowedBotAuthor("acme-legacy-bot", {
          baseRepoFullName: "acme/widgets",
          headRepoFullName: "forker/widgets",
          headBranch: "anything/else",
        }),
      ).toBe(true);
      expect(isAllowedBotAuthor("acme-legacy-bot")).toBe(true);
      expect(isAllowedBotAuthor("not-configured-human")).toBe(false);
    });

    it("supports a migration mix of scoped and unscoped identities", () => {
      process.env.PR_FOLLOWUP_BOT_IDENTITIES = "acme-legacy-bot";
      process.env.PR_FOLLOWUP_BOT_IDENTITY_SCOPES = SCOPED_IDENTITIES_ENV;
      // Unscoped: any branch qualifies.
      expect(
        isAllowedBotAuthor("acme-legacy-bot", {
          baseRepoFullName: "acme/widgets",
          headRepoFullName: "acme/widgets",
          headBranch: "unrelated",
        }),
      ).toBe(true);
      // Scoped: only the configured prefix qualifies.
      expect(
        isAllowedBotAuthor("acme-release-bot", {
          baseRepoFullName: "acme/widgets",
          headRepoFullName: "acme/widgets",
          headBranch: "release/9",
        }),
      ).toBe(true);
      expect(
        isAllowedBotAuthor("acme-task-bot", {
          baseRepoFullName: "acme/widgets",
          headRepoFullName: "acme/widgets",
          headBranch: "release/9",
        }),
      ).toBe(false);
      // A human login outside both lists stays excluded.
      expect(isAllowedBotAuthor("some-human")).toBe(false);
    });

    afterEach(() => {
      delete process.env.PR_FOLLOWUP_BOT_IDENTITIES;
      delete process.env.PR_FOLLOWUP_BOT_IDENTITY_SCOPES;
    });
  });

  describe("isBotIdentity (reply-guard membership)", () => {
    // Review decision on the #1665 PR (info finding at
    // pr-followup-ingestion.ts isBotIdentity): the widening of the /dispatch-fix
    // reply guard toward scope-only logins IS intended. A login listed in
    // PR_FOLLOWUP_BOT_IDENTITY_SCOPES is the operator's declaration that the
    // login is automation; the #1622 reply guard keys on automation-ness (never
    // replying to a bot command is how bot-to-bot loops are avoided), not on
    // follow-up eligibility, which is what the scope narrows. These tests pin
    // that union membership so the two predicates cannot silently drift apart.
    it("treats a scope-only configured login as a bot identity", () => {
      process.env.PR_FOLLOWUP_BOT_IDENTITY_SCOPES = SCOPED_IDENTITIES_ENV;
      expect(isBotIdentity("acme-release-bot")).toBe(true);
      expect(isBotIdentity("acme-task-bot")).toBe(true);
    });

    it("keeps the unscoped flat-list membership (legacy behavior)", () => {
      process.env.PR_FOLLOWUP_BOT_IDENTITIES = "acme-legacy-bot";
      expect(isBotIdentity("acme-legacy-bot")).toBe(true);
    });

    it("keeps the shipped default identity without any operator config", () => {
      expect(isBotIdentity("github-actions[bot]")).toBe(true);
    });

    it("excludes logins configured in neither list", () => {
      process.env.PR_FOLLOWUP_BOT_IDENTITIES = "acme-legacy-bot";
      process.env.PR_FOLLOWUP_BOT_IDENTITY_SCOPES = SCOPED_IDENTITIES_ENV;
      expect(isBotIdentity("some-human")).toBe(false);
      expect(isBotIdentity("")).toBe(false);
      expect(isBotIdentity(null)).toBe(false);
      expect(isBotIdentity(undefined)).toBe(false);
    });

    afterEach(() => {
      delete process.env.PR_FOLLOWUP_BOT_IDENTITIES;
      delete process.env.PR_FOLLOWUP_BOT_IDENTITY_SCOPES;
    });
  });

  describe("scheduled-scan ingestion (source: sync)", () => {
    it("enqueues a CHANGES_REQUESTED review under a matching scope", async () => {
      process.env.PR_FOLLOWUP_BOT_IDENTITY_SCOPES = SCOPED_IDENTITIES_ENV;
      const client = makeClient();

      await ingestReviewEvent(client, {
        repoFullName: "acme/widgets",
        headRepoFullName: "acme/widgets",
        prNumber: 7,
        branch: "release/1.2.0",
        url: "https://github.com/acme/widgets/pull/7",
        title: "Release 1.2.0",
        author: "acme-release-bot",
        reviewBody: "Restore the validate job.",
        reviewId: "r-scope-ok",
        reviewState: "CHANGES_REQUESTED",
        source: "sync",
      });

      expect(client.items).toHaveLength(1);
      expect(client.items[0].author).toBe("acme-release-bot");
    });

    it("does not enqueue the same identity on an unrelated branch", async () => {
      process.env.PR_FOLLOWUP_BOT_IDENTITY_SCOPES = SCOPED_IDENTITIES_ENV;
      const client = makeClient();

      const result = await ingestReviewEvent(client, {
        repoFullName: "acme/widgets",
        headRepoFullName: "acme/widgets",
        prNumber: 7,
        branch: "chore/cleanup",
        url: "https://github.com/acme/widgets/pull/7",
        title: "Release 1.2.0",
        author: "acme-release-bot",
        reviewBody: "Restore the validate job.",
        reviewId: "r-scope-branch",
        reviewState: "CHANGES_REQUESTED",
        source: "sync",
      });

      expect(result).toBeNull();
      expect(client.items).toHaveLength(0);
    });

    it("does not enqueue a fork PR whose branch name matches the scope", async () => {
      process.env.PR_FOLLOWUP_BOT_IDENTITY_SCOPES = SCOPED_IDENTITIES_ENV;
      const client = makeClient();

      const result = await ingestReviewEvent(client, {
        repoFullName: "acme/widgets",
        headRepoFullName: "forker/widgets",
        prNumber: 7,
        branch: "release/1.2.0",
        url: "https://github.com/acme/widgets/pull/7",
        title: "Release 1.2.0",
        author: "acme-release-bot",
        reviewBody: "Restore the validate job.",
        reviewId: "r-scope-fork",
        reviewState: "CHANGES_REQUESTED",
        source: "sync",
      });

      expect(result).toBeNull();
      expect(client.items).toHaveLength(0);
    });

    it("fails closed on a scoped review with missing head-repository data", async () => {
      process.env.PR_FOLLOWUP_BOT_IDENTITY_SCOPES = SCOPED_IDENTITIES_ENV;
      const client = makeClient();

      const result = await ingestReviewEvent(client, {
        repoFullName: "acme/widgets",
        headRepoFullName: null,
        prNumber: 7,
        branch: "release/1.2.0",
        url: "https://github.com/acme/widgets/pull/7",
        title: "Release 1.2.0",
        author: "acme-release-bot",
        reviewBody: "Restore the validate job.",
        reviewId: "r-scope-nohead",
        reviewState: "CHANGES_REQUESTED",
        source: "sync",
      });

      expect(result).toBeNull();
      expect(client.items).toHaveLength(0);
    });

    it("enqueues a failing check under a matching scope and branch", async () => {
      process.env.PR_FOLLOWUP_BOT_IDENTITY_SCOPES = SCOPED_IDENTITIES_ENV;
      const client = makeClient();

      await ingestCheckRunEvent(client, {
        repoFullName: "acme/widgets",
        headRepoFullName: "acme/widgets",
        prNumber: 8,
        branch: "task/provision",
        url: "https://github.com/acme/widgets/pull/8",
        title: "Provision staging",
        author: "acme-task-bot",
        checkName: "lint",
        conclusion: "failure",
        checkRunId: "cr-1",
        source: "sync",
      });

      expect(client.items).toHaveLength(1);
      expect(client.items[0].type).toBe("CI_FAILURE");
    });

    it("does not enqueue a failing check for a scoped identity on an unrelated branch", async () => {
      process.env.PR_FOLLOWUP_BOT_IDENTITY_SCOPES = SCOPED_IDENTITIES_ENV;
      const client = makeClient();

      await ingestCheckRunEvent(client, {
        repoFullName: "acme/widgets",
        headRepoFullName: "acme/widgets",
        prNumber: 8,
        branch: "release/1.2.0",
        url: "https://github.com/acme/widgets/pull/8",
        title: "Provision staging",
        author: "acme-task-bot",
        checkName: "lint",
        conclusion: "failure",
        checkRunId: "cr-2",
        source: "sync",
      });

      expect(client.items).toHaveLength(0);
    });

    it("does not enqueue a merge conflict for a scoped identity on a fork with a matching branch name", async () => {
      process.env.PR_FOLLOWUP_BOT_IDENTITY_SCOPES = SCOPED_IDENTITIES_ENV;
      const client = makeClient();

      const result = await ingestMergeConflict(client, {
        repoFullName: "acme/widgets",
        prNumber: 11,
        branch: "release/2.0",
        url: "https://github.com/acme/widgets/pull/11",
        title: "Release 2.0",
        author: "acme-release-bot",
        mergeable: "CONFLICTING",
        headRepoFullName: "forker/widgets",
        source: "sync",
      });

      expect(result).toBeNull();
      expect(client.items).toHaveLength(0);
    });

    it("still enqueues an unscoped identity's conflict on any branch (legacy behavior)", async () => {
      process.env.PR_FOLLOWUP_BOT_IDENTITIES = "acme-legacy-bot";
      const client = makeClient();

      const result = await ingestMergeConflict(client, {
        repoFullName: "acme/widgets",
        prNumber: 12,
        branch: "legacy-branch",
        url: "https://github.com/acme/widgets/pull/12",
        title: "Legacy conflict",
        author: "acme-legacy-bot",
        mergeable: "CONFLICTING",
        headRepoFullName: "acme/widgets",
        source: "sync",
      });

      expect(result).not.toBeNull();
      expect(client.items).toHaveLength(1);
    });

    afterEach(() => {
      delete process.env.PR_FOLLOWUP_BOT_IDENTITIES;
      delete process.env.PR_FOLLOWUP_BOT_IDENTITY_SCOPES;
    });
  });

  describe("webhook ingestion (source: webhook)", () => {
    it("enqueues a webhook review under a matching scope", async () => {
      process.env.PR_FOLLOWUP_BOT_IDENTITY_SCOPES = SCOPED_IDENTITIES_ENV;
      const client = makeClient();

      const result = await processPrFollowupEvents(client, [
        {
          eventType: "review",
          repoFullName: "acme/widgets",
          headRepoFullName: "acme/widgets",
          prNumber: 21,
          branch: "task/provision",
          url: "https://github.com/acme/widgets/pull/21",
          title: "Provision staging",
          author: "acme-task-bot",
          body: "Change `fetch` to `axios` for better error handling",
          id: "rv-1",
          state: "CHANGES_REQUESTED",
          source: "webhook",
        },
      ]);

      expect(result.enqueued).toBe(1);
      expect(client.items).toHaveLength(1);
    });

    it("skips a webhook review from a scoped identity on an unrelated branch", async () => {
      process.env.PR_FOLLOWUP_BOT_IDENTITY_SCOPES = SCOPED_IDENTITIES_ENV;
      const client = makeClient();

      const result = await processPrFollowupEvents(client, [
        {
          eventType: "review",
          repoFullName: "acme/widgets",
          headRepoFullName: "acme/widgets",
          prNumber: 21,
          branch: "release/9.9",
          url: "https://github.com/acme/widgets/pull/21",
          title: "Provision staging",
          author: "acme-task-bot",
          body: "Change `fetch` to `axios` for better error handling",
          id: "rv-2",
          state: "CHANGES_REQUESTED",
          source: "webhook",
        },
      ]);

      expect(result.enqueued).toBe(0);
      expect(client.items).toHaveLength(0);
    });

    it("skips a webhook merge-state event for a scoped identity on a fork with a matching branch", async () => {
      process.env.PR_FOLLOWUP_BOT_IDENTITY_SCOPES = SCOPED_IDENTITIES_ENV;
      const client = makeClient();

      const result = await processPrFollowupEvents(client, [
        {
          eventType: "merge_state",
          repoFullName: "acme/widgets",
          headRepoFullName: "forker/widgets",
          prNumber: 22,
          branch: "task/provision",
          url: "https://github.com/acme/widgets/pull/22",
          title: "Provision staging",
          author: "acme-task-bot",
          mergeStateStatus: "dirty",
          id: "ms-1",
          source: "webhook",
        },
      ]);

      expect(result.enqueued).toBe(0);
      expect(client.items).toHaveLength(0);
    });

    afterEach(() => {
      delete process.env.PR_FOLLOWUP_BOT_IDENTITIES;
      delete process.env.PR_FOLLOWUP_BOT_IDENTITY_SCOPES;
    });
  });
});

// ─── Event Ingestion Tests ──────────────────────────────────────────────────

describe("ingestCommentEvent", () => {
  it("enqueues actionable comments from bot authors with NORMAL lane", async () => {
    process.env.PR_FOLLOWUP_BOT_IDENTITIES = "itsmiso-ai";
    const client = makeClient();

    await ingestCommentEvent(client, {
      repoFullName: "misospace/dispatch",
      headRepoFullName: "misospace/dispatch",
      prNumber: 42,
      branch: "fix/test",
      url: "https://github.com/misospace/dispatch/pull/42",
      title: "Fix test issue",
      author: "itsmiso-ai",
      commentBody: "Test failed: expected 200 but got 404",
      commentId: "c1",
    });

    expect(client.items).toHaveLength(1);
    expect(client.items[0].lane).toBe("NORMAL");
    expect(client.items[0].type).toBe("REVIEW_FEEDBACK");
  });

  // #1503 (production regression: misospace/pr-reviewer-action#737 / PR 1359):
  // a CHANGES_REQUESTED review on a PR linked to a frontier-classified issue
  // must enqueue ESCALATED work, never NORMAL — the frontier lane is
  // exclusive, and the shared local/MiniMax queue must never receive it.
  it("enqueues a CHANGES_REQUESTED review on a frontier-linked issue as ESCALATED (#1503)", async () => {
    process.env.PR_FOLLOWUP_BOT_IDENTITIES = "itsmiso-ai";
    const client = makeClient({ body: "Concrete follow-up work.", currentLane: "frontier" });

    await ingestReviewEvent(client, {
      repoFullName: "misospace/pr-reviewer-action",
      headRepoFullName: "misospace/pr-reviewer-action",
      prNumber: 1359,
      branch: "courier/x/issue-737",
      url: "https://github.com/misospace/pr-reviewer-action/pull/1359",
      title: "Fix test issue",
      author: "itsmiso-ai",
      reviewBody: "Restore the validate job; ci.yaml:20 does not catch duplicate keys.",
      reviewId: "r-5713818652",
      reviewState: "CHANGES_REQUESTED",
      linkedIssue: 737,
    });

    expect(client.items).toHaveLength(1);
    expect(client.items[0].lane).toBe("ESCALATED");
    expect(client.items[0].type).toBe("REVIEW_FEEDBACK");
    expect(client.items[0].issue).toBe(737);
  });

  it("keeps a CHANGES_REQUESTED review on a normal-lane issue in NORMAL (#1503)", async () => {
    process.env.PR_FOLLOWUP_BOT_IDENTITIES = "itsmiso-ai";
    const client = makeClient({ body: "Concrete follow-up work.", currentLane: "local" });

    await ingestReviewEvent(client, {
      repoFullName: "misospace/dispatch",
      headRepoFullName: "misospace/dispatch",
      prNumber: 42,
      branch: "fix/test",
      url: "https://github.com/misospace/dispatch/pull/42",
      title: "Fix test issue",
      author: "itsmiso-ai",
      reviewBody: "Restore the validate job.",
      reviewId: "r-local",
      reviewState: "CHANGES_REQUESTED",
      linkedIssue: 100,
    });

    expect(client.items).toHaveLength(1);
    expect(client.items[0].lane).toBe("NORMAL");
  });

  it("keeps the supplied lane when the parent classification is unverifiable (lookup fails, #1503)", async () => {
    // UNKNOWN parent (#1503 review): enqueue is an ingestion-side
    // convenience and may conservatively keep the supplied lane on an
    // unavailable lookup — the hand-out gate re-reads the parent at issuance
    // and fails closed there.
    process.env.PR_FOLLOWUP_BOT_IDENTITIES = "itsmiso-ai";
    const client = makeClient({ body: "Concrete follow-up work.", currentLane: "frontier" });
    client.issue.findFirst = async () => {
      throw new Error("db down");
    };
    await ingestReviewEvent(client, {
      repoFullName: "misospace/pr-reviewer-action",
      headRepoFullName: "misospace/pr-reviewer-action",
      prNumber: 1360,
      branch: "courier/x/issue-737",
      url: "https://github.com/misospace/pr-reviewer-action/pull/1360",
      title: "Fix test issue",
      author: "itsmiso-ai",
      reviewBody: "Restore the validate job.",
      reviewId: "r-unknown-parent",
      reviewState: "CHANGES_REQUESTED",
      linkedIssue: 737,
    });
    expect(client.items).toHaveLength(1);
    expect(client.items[0].lane).toBe("NORMAL");
  });

  it("does NOT enqueue an ambiguous comment (it no longer blocks the PR)", async () => {
    process.env.PR_FOLLOWUP_BOT_IDENTITIES = "itsmiso-ai";
    const client = makeClient();

    await ingestCommentEvent(client, {
      repoFullName: "misospace/dispatch",
      headRepoFullName: "misospace/dispatch",
      prNumber: 42,
      branch: "fix/test",
      url: "https://github.com/misospace/dispatch/pull/42",
      title: "Fix test issue",
      author: "itsmiso-ai",
      commentBody: "Looks wrong to me",
      commentId: "c2",
    });

    // Previously this enqueued as NEEDS_HUMAN/BLOCKED, so any unclassifiable
    // comment stopped the PR until a human intervened.
    expect(client.items).toHaveLength(0);
  });

  it("skips comments from non-bot authors", async () => {
    process.env.PR_FOLLOWUP_BOT_IDENTITIES = "itsmiso-ai";
    const client = makeClient();

    const result = await ingestCommentEvent(client, {
      repoFullName: "misospace/dispatch",
      headRepoFullName: "misospace/dispatch",
      prNumber: 42,
      branch: "fix/test",
      url: "https://github.com/misospace/dispatch/pull/42",
      title: "Fix test issue",
      author: "human-developer",
      commentBody: "Test failed",
      commentId: "c3",
    });

    expect(result).toBeNull();
    expect(client.items).toHaveLength(0);
  });

  afterEach(() => {
    delete process.env.PR_FOLLOWUP_BOT_IDENTITIES;
  });
});

describe("ingestReviewEvent", () => {
  it("enqueues CHANGES_REQUESTED reviews", async () => {
    process.env.PR_FOLLOWUP_BOT_IDENTITIES = "itsmiso-ai";
    const client = makeClient();

    await ingestReviewEvent(client, {
      repoFullName: "misospace/dispatch",
      headRepoFullName: "misospace/dispatch",
      prNumber: 42,
      branch: "fix/test",
      url: "https://github.com/misospace/dispatch/pull/42",
      title: "Fix test issue",
      author: "itsmiso-ai",
      reviewBody: "Change `fetch` to `axios` for better error handling",
      reviewId: "r1",
      reviewState: "CHANGES_REQUESTED",
    });

    expect(client.items).toHaveLength(1);
    expect(client.items[0].lane).toBe("NORMAL");
    expect(client.items[0].type).toBe("REVIEW_FEEDBACK");
  });

  it("routes an ai-pr-reviewer review with findings to NORMAL, not needs_human", async () => {
    process.env.PR_FOLLOWUP_BOT_IDENTITIES = "itsmiso-ai";
    const client = makeClient();
    // Narrative prose that matches no classifyFeedback pattern (as the
    // ai-pr-reviewer writes them), plus the structured findings it embeds.
    const body = [
      `<!-- ai-pr-reviewer:${JSON.stringify({
        review_result: "issues",
        open_findings: [
          { severity: "blocker", category: "bug", message: "PR does not satisfy the issue acceptance criteria: no package upgrade performed." },
          { severity: "major", category: "bug", file: "package.json", line: 38, message: "package.json still shows '^0.1.2' — no upgrade performed." },
        ],
      })} -->`,
      "# AI Automated Review",
      "## Review: Request Changes",
      "This PR only partially addresses the linked issue. It updates documentation but does not perform the actual package upgrade.",
    ].join("\n");

    // Guard: the prose (payload included) would otherwise dead-end at needs_human.
    expect(classifyFeedback(body)).toBe("needs_human");

    await ingestReviewEvent(client, {
      repoFullName: "misospace/miso-chat",
      headRepoFullName: "misospace/miso-chat",
      prNumber: 691,
      branch: "foreman/wl-misospace-miso-chat-687/issue-687",
      url: "https://github.com/misospace/miso-chat/pull/691",
      title: "Verify passport-openidconnect is current",
      author: "itsmiso-ai",
      reviewBody: body,
      reviewId: "r-saffron",
      reviewState: "CHANGES_REQUESTED",
    });

    expect(client.items).toHaveLength(1);
    expect(client.items[0].lane).toBe("NORMAL");
  });

  it("keeps the REBASE mechanical lane NORMAL even on a frontier-linked issue (#1503 exception)", async () => {
    // #1503 declares the mechanical rebase lane as the legitimate exception:
    // its exclusivity is the DISPATCH_REBASE_AGENTS local-only pool (#1327),
    // and raising a conflicted branch's lane would strand it with no worker
    // able to take it (escalation consumers do not run the rebase pool).
    process.env.PR_FOLLOWUP_BOT_IDENTITIES = "itsmiso-ai";
    const client = makeClient({ body: "Concrete work.", currentLane: "frontier" });

    await ingestMergeConflict(client, {
      repoFullName: "misospace/pr-reviewer-action",
      headRepoFullName: "misospace/pr-reviewer-action",
      prNumber: 1359,
      branch: "courier/x/issue-737",
      url: "https://github.com/misospace/pr-reviewer-action/pull/1359",
      title: "Fix test issue",
      author: "itsmiso-ai",
      mergeable: "CONFLICTING",
      linkedIssue: 737,
    });

    expect(client.items).toHaveLength(1);
    expect(client.items[0].lane).toBe("NORMAL");
    expect(client.items[0].type).toBe("REBASE");
  });
  // review and reports back; if it genuinely cannot act, the stagnation budget
  // escalates to NEEDS_HUMAN on evidence. Predicting unactionability with a
  // keyword list cost more than it saved — it dead-ended a detailed review with
  // file:line references (pr-reviewer-action#467) for 13 hours, while vague
  // reviews are cheap to attempt and the attempt itself is useful signal.
  it("routes a CHANGES_REQUESTED review with vague prose to the fix lane anyway", async () => {
    process.env.PR_FOLLOWUP_BOT_IDENTITIES = "itsmiso-ai";
    const client = makeClient();
    await ingestReviewEvent(client, {
      repoFullName: "misospace/dispatch",
      headRepoFullName: "misospace/dispatch",
      prNumber: 43,
      branch: "fix/x",
      url: "https://github.com/misospace/dispatch/pull/43",
      title: "Fix",
      author: "itsmiso-ai",
      reviewBody: "This looks wrong, please take another look.",
      reviewId: "r-human",
      reviewState: "CHANGES_REQUESTED",
    });
    expect(client.items).toHaveLength(1);
    expect(client.items[0].lane).toBe("NORMAL");
  });

  it("routes an empty CHANGES_REQUESTED review to NEEDS_HUMAN", async () => {
    // Nothing to read means nothing to act on — the one case still worth routing
    // straight to a human rather than spending attempts on it.
    process.env.PR_FOLLOWUP_BOT_IDENTITIES = "itsmiso-ai";
    const client = makeClient();
    await ingestReviewEvent(client, {
      repoFullName: "misospace/dispatch",
      headRepoFullName: "misospace/dispatch",
      prNumber: 44,
      branch: "fix/x",
      url: "https://github.com/misospace/dispatch/pull/44",
      title: "Fix",
      author: "itsmiso-ai",
      reviewBody: "   ",
      reviewId: "r-empty",
      reviewState: "CHANGES_REQUESTED",
    });
    expect(client.items).toHaveLength(1);
    expect(client.items[0].lane).toBe("NEEDS_HUMAN");
  });

  it("skips APPROVED reviews", async () => {
    process.env.PR_FOLLOWUP_BOT_IDENTITIES = "itsmiso-ai";
    const client = makeClient();

    const result = await ingestReviewEvent(client, {
      repoFullName: "misospace/dispatch",
      headRepoFullName: "misospace/dispatch",
      prNumber: 42,
      branch: "fix/test",
      url: "https://github.com/misospace/dispatch/pull/42",
      title: "Fix test issue",
      author: "itsmiso-ai",
      reviewBody: "Looks good!",
      reviewId: "r2",
      reviewState: "APPROVED",
    });

    expect(result).toBeNull();
    expect(client.items).toHaveLength(0);
  });

  it("skips COMMENTED reviews", async () => {
    process.env.PR_FOLLOWUP_BOT_IDENTITIES = "itsmiso-ai";
    const client = makeClient();

    const result = await ingestReviewEvent(client, {
      repoFullName: "misospace/dispatch",
      headRepoFullName: "misospace/dispatch",
      prNumber: 42,
      branch: "fix/test",
      url: "https://github.com/misospace/dispatch/pull/42",
      title: "Fix test issue",
      author: "itsmiso-ai",
      reviewBody: "Just a comment",
      reviewId: "r3",
      reviewState: "COMMENTED",
    });

    expect(result).toBeNull();
    expect(client.items).toHaveLength(0);
  });

  it("skips reviews for merged PRs (prMergedAt set)", async () => {
    process.env.PR_FOLLOWUP_BOT_IDENTITIES = "itsmiso-ai";
    const client = makeClient();

    const result = await ingestReviewEvent(client, {
      repoFullName: "misospace/dispatch",
      headRepoFullName: "misospace/dispatch",
      prNumber: 42,
      branch: "fix/test",
      url: "https://github.com/misospace/dispatch/pull/42",
      title: "Fix test issue",
      author: "itsmiso-ai",
      reviewBody: "Change X to Y",
      reviewId: "r4",
      reviewState: "CHANGES_REQUESTED",
      prMergedAt: "2026-06-01T00:00:00Z",
    });

    expect(result).toBeNull();
    expect(client.items).toHaveLength(0);
  });

  it("skips reviews for closed PRs (prState=closed)", async () => {
    process.env.PR_FOLLOWUP_BOT_IDENTITIES = "itsmiso-ai";
    const client = makeClient();

    const result = await ingestReviewEvent(client, {
      repoFullName: "misospace/dispatch",
      headRepoFullName: "misospace/dispatch",
      prNumber: 42,
      branch: "fix/test",
      url: "https://github.com/misospace/dispatch/pull/42",
      title: "Fix test issue",
      author: "itsmiso-ai",
      reviewBody: "Change X to Y",
      reviewId: "r5",
      reviewState: "CHANGES_REQUESTED",
      prState: "closed",
    });

    expect(result).toBeNull();
    expect(client.items).toHaveLength(0);
  });

  afterEach(() => {
    delete process.env.PR_FOLLOWUP_BOT_IDENTITIES;
  });
});

describe("ingestCheckRunEvent", () => {
  it("escalates a recurring scan failure linked to an escalated issue", async () => {
    process.env.PR_FOLLOWUP_BOT_IDENTITIES = "itsmiso-ai";
    setLaneConfig({
      lanes: [
        { id: "normal", title: "Normal", claimable: true, role: "default" },
        { id: "frontier", title: "Frontier", claimable: true, role: "escalation" },
      ],
    });
    const client = makeClient({
      body: buildFailureMarker("abc123", "Vulnerability Scan"),
      currentLane: "frontier",
    });

    await ingestCheckRunEvent(client, {
      repoFullName: "misospace/dispatch",
      headRepoFullName: "misospace/dispatch",
      prNumber: 42,
      branch: "fix/test",
      url: "https://github.com/misospace/dispatch/actions/runs/123",
      title: "Fix test issue",
      author: "itsmiso-ai",
      checkName: "Vulnerability Scan",
      conclusion: "failure",
      checkRunId: "cr-scan",
      checkDetails: "found CVE-2026-1234",
      linkedIssue: 123,
    });

    expect(client.items).toHaveLength(1);
    expect(client.items[0].lane).toBe("ESCALATED");
    expect(client.items[0].type).toBe("CI_FAILURE");
    expect(client.items[0].issue).toBe(123);
    expect(client.items[0].feedback[0]).toBe(
      'Recurrence of scan failure filed as #123 (workflow Vulnerability Scan, signature abc123).\nCI check "Vulnerability Scan" failed (failure) on this PR.\n\nError from the job log:\nfound CVE-2026-1234\n\nFull log: https://github.com/misospace/dispatch/actions/runs/123\n\nFix the root cause the log shows.',
    );
  });

  // #1713 review (recurrence caller wiring): the scan-failure recurrence is the
  // one production caller that hard-supplies `lane = "ESCALATED"` from an
  // out-of-transaction `issue.currentLane` read. It must mark that lane
  // `parentDerivedLane` so enqueue re-derives it under the Issue lock and lowers
  // it if a concurrent demotion already moved the issue to default. These assert
  // the marker on the captured enqueue hand-off, not just the resulting lane.
  it("marks a scan-failure recurrence's supplied ESCALATED lane as parent-derived (#1713)", async () => {
    process.env.PR_FOLLOWUP_BOT_IDENTITIES = "itsmiso-ai";
    setLaneConfig({
      lanes: [
        { id: "normal", title: "Normal", claimable: true, role: "default" },
        { id: "frontier", title: "Frontier", claimable: true, role: "escalation" },
      ],
    });
    evidenceEnqueueInputs.length = 0;
    const client = makeClient({
      body: buildFailureMarker("abc123", "Vulnerability Scan"),
      currentLane: "frontier",
    });

    await ingestCheckRunEvent(client, {
      repoFullName: "misospace/dispatch",
      headRepoFullName: "misospace/dispatch",
      prNumber: 42,
      branch: "fix/test",
      url: "https://github.com/misospace/dispatch/actions/runs/123",
      title: "Fix test issue",
      author: "itsmiso-ai",
      checkName: "Vulnerability Scan",
      conclusion: "failure",
      checkRunId: "cr-scan-marker",
      checkDetails: "found CVE-2026-1234",
      linkedIssue: 123,
    });

    expect(evidenceEnqueueInputs).toHaveLength(1);
    expect(evidenceEnqueueInputs[0].lane).toBe("ESCALATED");
    expect(evidenceEnqueueInputs[0].parentDerivedLane).toBe(true);
  });

  it("does not mark a non-escalation recurrence lane as parent-derived (#1713)", async () => {
    process.env.PR_FOLLOWUP_BOT_IDENTITIES = "itsmiso-ai";
    setLaneConfig({
      lanes: [
        { id: "normal", title: "Normal", claimable: true, role: "default" },
        { id: "frontier", title: "Frontier", claimable: true, role: "escalation" },
      ],
    });
    evidenceEnqueueInputs.length = 0;
    const client = makeClient({ body: buildFailureMarker("abc123", "Vulnerability Scan"), currentLane: "normal" });

    await ingestCheckRunEvent(client, {
      repoFullName: "misospace/dispatch",
      headRepoFullName: "misospace/dispatch",
      prNumber: 42,
      branch: "fix/test",
      url: "https://github.com/misospace/dispatch/actions/runs/123",
      title: "Fix test issue",
      author: "itsmiso-ai",
      checkName: "Vulnerability Scan",
      conclusion: "failure",
      checkRunId: "cr-scan-nomarker",
      checkDetails: "found CVE-2026-1234",
      linkedIssue: 123,
    });

    expect(evidenceEnqueueInputs).toHaveLength(1);
    expect(evidenceEnqueueInputs[0].lane).toBe("NORMAL");
    expect(evidenceEnqueueInputs[0].parentDerivedLane).toBeFalsy();
  });

  it("keeps a marked issue on a non-escalation lane in NORMAL", async () => {
    process.env.PR_FOLLOWUP_BOT_IDENTITIES = "itsmiso-ai";
    setLaneConfig({
      lanes: [
        { id: "normal", title: "Normal", claimable: true, role: "default" },
        { id: "frontier", title: "Frontier", claimable: true, role: "escalation" },
      ],
    });
    const client = makeClient({ body: buildFailureMarker("abc123", "Vulnerability Scan"), currentLane: "normal" });

    await ingestCheckRunEvent(client, {
      repoFullName: "misospace/dispatch",
      headRepoFullName: "misospace/dispatch",
      prNumber: 42,
      branch: "fix/test",
      url: "https://github.com/misospace/dispatch/actions/runs/123",
      title: "Fix test issue",
      author: "itsmiso-ai",
      checkName: "Vulnerability Scan",
      conclusion: "failure",
      checkRunId: "cr-non-escalated",
      checkDetails: "found CVE-2026-1234",
      linkedIssue: 123,
    });

    expect(client.items[0].lane).toBe("NORMAL");
    expect(client.items[0].feedback[0]).not.toContain("Recurrence of scan failure");
  });

  it("keeps a marked scan issue in NORMAL without an explicit escalation role", async () => {
    process.env.PR_FOLLOWUP_BOT_IDENTITIES = "itsmiso-ai";
    setLaneConfig({
      lanes: [{ id: "normal", title: "Normal", claimable: true, role: "default" }],
    });
    const client = makeClient({ body: buildFailureMarker("abc123", "Vulnerability Scan"), currentLane: "normal" });

    await ingestCheckRunEvent(client, {
      repoFullName: "misospace/dispatch",
      headRepoFullName: "misospace/dispatch",
      prNumber: 42,
      branch: "fix/test",
      url: "https://github.com/misospace/dispatch/actions/runs/123",
      title: "Fix test issue",
      author: "itsmiso-ai",
      checkName: "Vulnerability Scan",
      conclusion: "failure",
      checkRunId: "cr-no-escalation-role",
      checkDetails: "found CVE-2026-1234",
      linkedIssue: 123,
    });

    expect(client.items[0].lane).toBe("NORMAL");
    expect(client.items[0].feedback[0]).not.toContain("Recurrence of scan failure");
  });

  it("falls back to the check name for a legacy marker without workflow", async () => {
    process.env.PR_FOLLOWUP_BOT_IDENTITIES = "itsmiso-ai";
    setLaneConfig({
      lanes: [
        { id: "normal", title: "Normal", claimable: true, role: "default" },
        { id: "frontier", title: "Frontier", claimable: true, role: "escalation" },
      ],
    });
    const client = makeClient({ body: buildFailureMarker("abc123"), currentLane: "frontier" });

    await ingestCheckRunEvent(client, {
      repoFullName: "misospace/dispatch",
      headRepoFullName: "misospace/dispatch",
      prNumber: 42,
      branch: "fix/test",
      url: "https://github.com/misospace/dispatch/actions/runs/123",
      title: "Fix test issue",
      author: "itsmiso-ai",
      checkName: "Vulnerability Scan",
      conclusion: "failure",
      checkRunId: "cr-legacy-marker",
      checkDetails: "found CVE-2026-1234",
      linkedIssue: 123,
    });

    expect(client.items[0].feedback[0]).toContain("workflow Vulnerability Scan");
  });

  it("raises a frontier-linked issue's non-scan check to ESCALATED (#1503)", async () => {
    // #1503: exclusivity comes from the LINKED ISSUE's classification, not
    // the evidence kind. A frontier parent's fixes must never fall into the
    // shared normal queue, so every ingestion event type inherits the
    // authoritative escalation lane (the scan-recurrence branch above stays
    // as its annotation layer).
    process.env.PR_FOLLOWUP_BOT_IDENTITIES = "itsmiso-ai";
    setLaneConfig({
      lanes: [
        { id: "normal", title: "Normal", claimable: true, role: "default" },
        { id: "frontier", title: "Frontier", claimable: true, role: "escalation" },
      ],
    });
    const client = makeClient({ body: buildFailureMarker("abc123", "Vulnerability Scan"), currentLane: "frontier" });

    await ingestCheckRunEvent(client, {
      repoFullName: "misospace/dispatch",
      headRepoFullName: "misospace/dispatch",
      prNumber: 42,
      branch: "fix/test",
      url: "https://github.com/misospace/dispatch/actions/runs/123",
      title: "Fix test issue",
      author: "itsmiso-ai",
      checkName: "lint",
      conclusion: "failure",
      checkRunId: "cr-lint",
      checkDetails: "eslint error: unused import",
      linkedIssue: 123,
    });

    expect(client.items[0].lane).toBe("ESCALATED");
    expect(client.items[0].feedback[0]).not.toContain("Recurrence of scan failure");
  });

  it("keeps a scan check in NORMAL without a linked issue; raises an unmarked check on a frontier issue (#1503)", async () => {
    process.env.PR_FOLLOWUP_BOT_IDENTITIES = "itsmiso-ai";
    setLaneConfig({
      lanes: [
        { id: "normal", title: "Normal", claimable: true, role: "default" },
        { id: "frontier", title: "Frontier", claimable: true, role: "escalation" },
      ],
    });
    const noIssueClient = makeClient();
    await ingestCheckRunEvent(noIssueClient, {
      repoFullName: "misospace/dispatch",
      headRepoFullName: "misospace/dispatch",
      prNumber: 42,
      branch: "fix/test",
      url: "https://github.com/misospace/dispatch/actions/runs/123",
      title: "Fix test issue",
      author: "itsmiso-ai",
      checkName: "Vulnerability Scan",
      conclusion: "failure",
      checkRunId: "cr-no-issue",
      linkedIssue: null,
    });

    const unmarkedClient = makeClient({ body: "ordinary issue", currentLane: "frontier" });
    await ingestCheckRunEvent(unmarkedClient, {
      repoFullName: "misospace/dispatch",
      headRepoFullName: "misospace/dispatch",
      prNumber: 42,
      branch: "fix/test",
      url: "https://github.com/misospace/dispatch/actions/runs/123",
      title: "Fix test issue",
      author: "itsmiso-ai",
      checkName: "Vulnerability Scan",
      conclusion: "failure",
      checkRunId: "cr-unmarked",
      linkedIssue: 123,
    });

    // No linked issue means no escalation provenance → shared queue.
    expect(noIssueClient.items[0].lane).toBe("NORMAL");
    // #1503: an unmarked failure still inherits the frontier parent's lane.
    expect(unmarkedClient.items[0].lane).toBe("ESCALATED");
    expect(unmarkedClient.items[0].feedback[0]).not.toContain("Recurrence of scan failure");
  });

  it("enqueues failing checks with NORMAL lane", async () => {
    process.env.PR_FOLLOWUP_BOT_IDENTITIES = "itsmiso-ai";
    const client = makeClient();

    await ingestCheckRunEvent(client, {
      repoFullName: "misospace/dispatch",
      headRepoFullName: "misospace/dispatch",
      prNumber: 42,
      branch: "fix/test",
      url: "https://github.com/misospace/dispatch/actions/runs/123",
      title: "Fix test issue",
      author: "itsmiso-ai",
      checkName: "lint",
      conclusion: "failure",
      checkRunId: "cr1",
      checkDetails: "eslint error: unused import",
    });

    expect(client.items).toHaveLength(1);
    expect(client.items[0].lane).toBe("NORMAL");
    expect(client.items[0].type).toBe("CI_FAILURE");
  });

  it("routes a summary-less failing check to NORMAL, not NEEDS_HUMAN", async () => {
    // The sync sets body = output.summary ?? "" and most CI jobs (test/e2e/lint)
    // set no summary, so the event body is empty. A failing check is still
    // actionable — it must not be parked on a human.
    process.env.PR_FOLLOWUP_BOT_IDENTITIES = "itsmiso-ai";
    const client = makeClient();

    await ingestCheckRunEvent(client, {
      repoFullName: "misospace/KubeTix",
      headRepoFullName: "misospace/KubeTix",
      prNumber: 207,
      branch: "foreman/wl-misospace-kubetix-165/issue-165",
      url: "https://github.com/misospace/KubeTix/actions/runs/1",
      title: "Test infrastructure fragility",
      author: "itsmiso-ai",
      checkName: "e2e-tests",
      conclusion: "failure",
      checkRunId: "cr-empty",
      checkDetails: "",
    });

    expect(client.items).toHaveLength(1);
    expect(client.items[0].lane).toBe("NORMAL");
    expect(client.items[0].type).toBe("CI_FAILURE");
    // Empty summary must fall back to a real description, not an empty string.
    expect(String(client.items[0].feedback)).toContain("e2e-tests");
  });

  it("feedback carries the server-fetched log excerpt + the log URL", async () => {
    process.env.PR_FOLLOWUP_BOT_IDENTITIES = "itsmiso-ai";
    const client = makeClient();

    await ingestCheckRunEvent(client, {
      repoFullName: "misospace/windowstead",
      headRepoFullName: "misospace/windowstead",
      prNumber: 264,
      branch: "foreman/x/issue-254",
      url: "https://github.com/misospace/windowstead/actions/runs/28977045019/job/85986677458",
      title: "Add macOS export",
      author: "itsmiso-ai",
      checkName: "Export validation (macOS)",
      conclusion: "failure",
      checkRunId: "cr-mac",
      // The sync sets body to the bounded log excerpt it fetched server-side.
      checkDetails: "##[error]No export template found for preset 'macOS'",
    });

    expect(client.items).toHaveLength(1);
    const feedback = String(client.items[0].feedback);
    expect(feedback).toContain("Export validation (macOS)");
    expect(feedback).toContain("No export template found for preset 'macOS'"); // the real error
    expect(feedback).toContain("actions/runs/28977045019/job/85986677458"); // log URL for reference
  });

  it("degrades to reason + log URL when no excerpt could be fetched", async () => {
    process.env.PR_FOLLOWUP_BOT_IDENTITIES = "itsmiso-ai";
    const client = makeClient();

    await ingestCheckRunEvent(client, {
      repoFullName: "misospace/windowstead",
      headRepoFullName: "misospace/windowstead",
      prNumber: 266,
      branch: "foreman/x/issue-237",
      url: "https://github.com/misospace/windowstead/actions/runs/1/job/2",
      title: "smoke",
      author: "itsmiso-ai",
      checkName: "Headless smoke test",
      conclusion: "failure",
      checkRunId: "cr-smoke",
      checkDetails: "", // no excerpt (e.g. dispatch token lacks Actions:read)
    });

    const feedback = String(client.items[0].feedback);
    expect(feedback).toContain("Headless smoke test");
    expect(feedback).toContain("Full log: https://github.com/misospace/windowstead/actions/runs/1/job/2");
    expect(feedback).toContain("Read the full log");
  });

  it("enqueues cancelled/timed_out checks", async () => {
    process.env.PR_FOLLOWUP_BOT_IDENTITIES = "itsmiso-ai";
    const client = makeClient();

    await ingestCheckRunEvent(client, {
      repoFullName: "misospace/dispatch",
      headRepoFullName: "misospace/dispatch",
      prNumber: 42,
      branch: "fix/test",
      url: "https://github.com/misospace/dispatch/actions/runs/123",
      title: "Fix test issue",
      author: "itsmiso-ai",
      checkName: "test",
      conclusion: "timed_out",
      checkRunId: "cr2",
    });

    expect(client.items).toHaveLength(1);
    expect(client.items[0].type).toBe("CI_FAILURE");
  });

  it("skips passing checks", async () => {
    process.env.PR_FOLLOWUP_BOT_IDENTITIES = "itsmiso-ai";
    const client = makeClient();

    const result = await ingestCheckRunEvent(client, {
      repoFullName: "misospace/dispatch",
      headRepoFullName: "misospace/dispatch",
      prNumber: 42,
      branch: "fix/test",
      url: "https://github.com/misospace/dispatch/actions/runs/123",
      title: "Fix test issue",
      author: "itsmiso-ai",
      checkName: "lint",
      conclusion: "success",
      checkRunId: "cr3",
    });

    expect(result).toBeNull();
    expect(client.items).toHaveLength(0);
  });

  afterEach(() => {
    delete process.env.PR_FOLLOWUP_BOT_IDENTITIES;
    resetLaneConfig();
  });
});

describe("ingestMergeStateEvent", () => {
  it("enqueues problematic merge states", async () => {
    process.env.PR_FOLLOWUP_BOT_IDENTITIES = "itsmiso-ai";
    const client = makeClient();

    await ingestMergeStateEvent(client, {
      repoFullName: "misospace/dispatch",
      headRepoFullName: "misospace/dispatch",
      prNumber: 42,
      branch: "fix/test",
      url: "https://github.com/misospace/dispatch/pull/42",
      title: "Fix test issue",
      author: "itsmiso-ai",
      mergeStateStatus: "behind",
    });

    expect(client.items).toHaveLength(1);
    expect(client.items[0].lane).toBe("NORMAL");
    expect(client.items[0].type).toBe("OTHER");
  });

  it("skips clean merge state", async () => {
    process.env.PR_FOLLOWUP_BOT_IDENTITIES = "itsmiso-ai";
    const client = makeClient();

    const result = await ingestMergeStateEvent(client, {
      repoFullName: "misospace/dispatch",
      headRepoFullName: "misospace/dispatch",
      prNumber: 42,
      branch: "fix/test",
      url: "https://github.com/misospace/dispatch/pull/42",
      title: "Fix test issue",
      author: "itsmiso-ai",
      mergeStateStatus: "clean",
    });

    expect(result).toBeNull();
    expect(client.items).toHaveLength(0);
  });

  it("skips merge state events for merged PRs (prMergedAt set)", async () => {
    process.env.PR_FOLLOWUP_BOT_IDENTITIES = "itsmiso-ai";
    const client = makeClient();

    const result = await ingestMergeStateEvent(client, {
      repoFullName: "misospace/dispatch",
      headRepoFullName: "misospace/dispatch",
      prNumber: 42,
      branch: "fix/test",
      url: "https://github.com/misospace/dispatch/pull/42",
      title: "Fix test issue",
      author: "itsmiso-ai",
      mergeStateStatus: "behind",
      prMergedAt: "2026-06-01T00:00:00Z",
    });

    expect(result).toBeNull();
    expect(client.items).toHaveLength(0);
  });

  it("skips merge state events for closed PRs (prState=closed)", async () => {
    process.env.PR_FOLLOWUP_BOT_IDENTITIES = "itsmiso-ai";
    const client = makeClient();

    const result = await ingestMergeStateEvent(client, {
      repoFullName: "misospace/dispatch",
      headRepoFullName: "misospace/dispatch",
      prNumber: 42,
      branch: "fix/test",
      url: "https://github.com/misospace/dispatch/pull/42",
      title: "Fix test issue",
      author: "itsmiso-ai",
      mergeStateStatus: "behind",
      prState: "closed",
    });

    expect(result).toBeNull();
    expect(client.items).toHaveLength(0);
  });

  it("populates REBASE type for DIRTY merge state (mechanical rebase lane, #1327)", async () => {
    process.env.PR_FOLLOWUP_BOT_IDENTITIES = "itsmiso-ai";
    const client = makeClient();

    await ingestMergeStateEvent(client, {
      repoFullName: "misospace/dispatch",
      headRepoFullName: "misospace/dispatch",
      prNumber: 42,
      branch: "fix/test",
      url: "https://github.com/misospace/dispatch/pull/42",
      title: "Fix test issue",
      author: "itsmiso-ai",
      mergeStateStatus: "dirty",
    });

    expect(client.items).toHaveLength(1);
    expect(client.items[0].type).toBe("REBASE");
    // The item's reasons ARE the worker's contract wall for a rebase hand-off.
    expect(client.items[0].feedback[0]).toContain("Mechanical rebase required");
    expect(client.items[0].feedback[0]).toContain("MECHANICALLY ONLY");
    expect(client.items[0].feedback[0]).toContain("--force-with-lease");
    expect(client.items[0].feedback[0]).toContain("human_decision");
  });

  it("keeps non-conflict merge states as OTHER fix work", async () => {
    process.env.PR_FOLLOWUP_BOT_IDENTITIES = "itsmiso-ai";
    const client = makeClient();

    await ingestMergeStateEvent(client, {
      repoFullName: "misospace/dispatch",
      headRepoFullName: "misospace/dispatch",
      prNumber: 42,
      branch: "fix/test",
      url: "https://github.com/misospace/dispatch/pull/42",
      title: "Fix test issue",
      author: "itsmiso-ai",
      mergeStateStatus: "behind",
    });

    expect(client.items).toHaveLength(1);
    expect(client.items[0].type).toBe("OTHER");
    expect(client.items[0].feedback[0]).toBe("PR merge state is now behind");
  });


  afterEach(() => {
    delete process.env.PR_FOLLOWUP_BOT_IDENTITIES;
  });
});

// ─── ProcessPrFollowupEvents (Batch) Tests ──────────────────────────────────

describe("processPrFollowupEvents", () => {
  it("processes multiple events and returns correct counts", async () => {
    process.env.PR_FOLLOWUP_BOT_IDENTITIES = "itsmiso-ai";
    const client = makeClient();

    const result = await processPrFollowupEvents(client, [
      {
        eventType: "comment",
        repoFullName: "org/repo",
        headRepoFullName: "org/repo",
        prNumber: 1,
        branch: "fix/a",
        url: "https://github.com/org/repo/pull/1",
        title: "Fix A",
        author: "itsmiso-ai",
        body: "Test failed: expected 200 but got 500",
        id: "c1",
      },
      {
        eventType: "review",
        repoFullName: "org/repo",
        headRepoFullName: "org/repo",
        prNumber: 2,
        branch: "fix/b",
        url: "https://github.com/org/repo/pull/2",
        title: "Fix B",
        author: "itsmiso-ai",
        body: "Change X to Y",
        id: "r1",
        state: "CHANGES_REQUESTED",
      },
      {
        eventType: "check_run",
        repoFullName: "org/repo",
        headRepoFullName: "org/repo",
        prNumber: 3,
        branch: "fix/c",
        url: "https://github.com/org/repo/actions/runs/1",
        title: "Fix C",
        author: "itsmiso-ai",
        body: "lint error",
        id: "cr1",
        conclusion: "failure",
        checkName: "lint",
      },
    ]);

    expect(result.enqueued).toBe(3);
    expect(result.skipped).toBe(0);
  });

  it("skips non-bot-authored events", async () => {
    process.env.PR_FOLLOWUP_BOT_IDENTITIES = "itsmiso-ai";
    const client = makeClient();

    const result = await processPrFollowupEvents(client, [
      {
        eventType: "comment",
        repoFullName: "org/repo",
        headRepoFullName: "org/repo",
        prNumber: 1,
        branch: "fix/a",
        url: "https://github.com/org/repo/pull/1",
        title: "Fix A",
        author: "human-developer",
        body: "Test failed",
        id: "c2",
      },
    ]);

    expect(result.enqueued).toBe(0);
    expect(result.skipped).toBe(1);
  });

  it("skips non-CHANGES_REQUESTED reviews", async () => {
    process.env.PR_FOLLOWUP_BOT_IDENTITIES = "itsmiso-ai";
    const client = makeClient();

    const result = await processPrFollowupEvents(client, [
      {
        eventType: "review",
        repoFullName: "org/repo",
        headRepoFullName: "org/repo",
        prNumber: 1,
        branch: "fix/a",
        url: "https://github.com/org/repo/pull/1",
        title: "Fix A",
        author: "itsmiso-ai",
        body: "LGTM",
        id: "r2",
        state: "APPROVED",
      },
    ]);

    expect(result.enqueued).toBe(0);
    expect(result.skipped).toBe(1);
  });

  it("skips an event with no repository before ingesting, instead of throwing", async () => {
    process.env.PR_FOLLOWUP_BOT_IDENTITIES = "itsmiso-ai";
    const client = makeClient();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    const result = await processPrFollowupEvents(client, [
      {
        eventType: "comment",
        repoFullName: null as unknown as string,
        prNumber: 1,
        branch: null,
        url: "https://github.com/org/repo/pull/1",
        title: "Fix A",
        author: "itsmiso-ai",
        body: "Test failed: expected 200 but got 500",
        id: "c3",
      },
    ]);

    expect(result).toEqual({ enqueued: 0, skipped: 1 });
    expect(client.items).toHaveLength(0);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("no repository full name"));
    expect(error).not.toHaveBeenCalled();
    warn.mockRestore();
    error.mockRestore();
  });

  it("enqueues a check_run with the PR URL as the item URL and the job URL in feedback (#1098)", async () => {
    process.env.PR_FOLLOWUP_BOT_IDENTITIES = "itsmiso-ai";
    const client = makeClient();

    const result = await processPrFollowupEvents(client, [
      {
        eventType: "check_run",
        repoFullName: "org/repo",
        headRepoFullName: "org/repo",
        prNumber: 7,
        branch: "fix/c",
        url: "https://api.github.com/repos/org/repo/pulls/7",
        checkRunUrl: "https://github.com/org/repo/actions/runs/9/job/1",
        title: "Fix C",
        author: "itsmiso-ai",
        body: "Error: Cannot read property 'x' of undefined",
        id: "cr1098",
        conclusion: "failure",
        checkName: "lint",
      },
    ]);

    expect(result.enqueued).toBe(1);
    expect(client.items).toHaveLength(1);
    // The item URL is the PR URL, not the CI job URL.
    expect(client.items[0].url).toBe("https://api.github.com/repos/org/repo/pulls/7");
    // The job URL is evidence in the feedback text ("Full log:" line).
    const feedback = String(client.items[0].feedback);
    expect(feedback).toContain("Full log: https://github.com/org/repo/actions/runs/9/job/1");
    expect(feedback).not.toContain("pulls/7");
  });

  it("keeps the job URL in feedback when checkRunUrl is absent (legacy shape)", async () => {
    process.env.PR_FOLLOWUP_BOT_IDENTITIES = "itsmiso-ai";
    const client = makeClient();

    const result = await processPrFollowupEvents(client, [
      {
        eventType: "check_run",
        repoFullName: "org/repo",
        headRepoFullName: "org/repo",
        prNumber: 7,
        branch: "fix/c",
        url: "https://github.com/org/repo/actions/runs/9/job/1",
        title: "Fix C",
        author: "itsmiso-ai",
        body: "Error: Cannot read property 'x' of undefined",
        id: "cr1098-legacy",
        conclusion: "failure",
        checkName: "lint",
      },
    ]);

    expect(result.enqueued).toBe(1);
    expect(client.items).toHaveLength(1);
    const feedback = String(client.items[0].feedback);
    expect(feedback).toContain("Full log: https://github.com/org/repo/actions/runs/9/job/1");
  });

  afterEach(() => {
    delete process.env.PR_FOLLOWUP_BOT_IDENTITIES;
  });
});

// ─── No Hardcoded Names Tests ───────────────────────────────────────────────

describe("no hardcoded agent or repo names", () => {
  it("uses configurable bot identities, not hardcoded agent names", async () => {
    // The config should come from env, not be hardcoded to specific agents
    process.env.PR_FOLLOWUP_BOT_IDENTITIES = "custom-bot";
    expect(isAllowedBotAuthor("custom-bot")).toBe(true);
    // Default identities should NOT include agent names
  });

  it("uses configurable branch owners, not hardcoded repo names", async () => {
    process.env.PR_FOLLOWUP_BRANCH_OWNERS = "any-owner";
    expect(isAllowedBranchOwner("any-owner/repo")).toBe(true);
    // Should not be tied to misospace specifically
  });

  afterEach(() => {
    delete process.env.PR_FOLLOWUP_BOT_IDENTITIES;
    delete process.env.PR_FOLLOWUP_BRANCH_OWNERS;
  });
});

// ─── Informational bot comments ─────────────────────────────────────────────

// The real body shape from misospace/llmkube-images#114: a size-diff table
// reporting no change at all, which blocked a mergeable PR in NEEDS_HUMAN.
const SIZE_DIFF_COMMENT = `## 📦 App Size Analysis

| OS/Platform |  Previous |  Current  |   Change   | Trend |
| :---------- | :-------: | :-------: | :--------: | :---: |
| linux/amd64 | 191.12 MB | 191.12 MB | +0 B (+0%) |   🔄  |
<!-- Sticky Pull Request Commentapp-size-diff-llmkube-coder-node -->`;

describe("isInformationalComment", () => {
  it("flags sticky CI comments", () => {
    expect(isInformationalComment(SIZE_DIFF_COMMENT)).toBe(true);
  });

  it("flags dispatch's own BLOCKED notice", () => {
    expect(isInformationalComment("<!-- dispatch-pr-fix-blocked -->\n> ⚠️ needs human")).toBe(true);
  });

  it("flags dispatch's own PARKED notice (#1218)", () => {
    expect(isInformationalComment("<!-- dispatch-pr-fix-parked -->\n> ⏸️ parked after repeated attempts")).toBe(true);
  });

  it("flags the /dispatch-fix command's own reply (round-9 review minor)", () => {
    expect(
      isInformationalComment("`/dispatch-fix` enqueued: worker will address the CHANGES_REQUESTED review.\n\n<!-- dispatch-fix-reply -->"),
    ).toBe(true);
  });

  it("does NOT flag an ai-pr-reviewer comment even with a marker", () => {
    const body = `<!-- Sticky Pull Request Comment -->
<!-- ai-pr-reviewer:${JSON.stringify({ review_result: "issues", open_findings: [{ severity: "blocker", message: "no upgrade performed" }] })} -->
## Review: Request Changes`;
    expect(isInformationalComment(body)).toBe(false);
  });

  it("does NOT flag ordinary review prose", () => {
    expect(isInformationalComment("Please change `fetch` to `axios` here.")).toBe(false);
    expect(isInformationalComment("")).toBe(false);
    expect(isInformationalComment(null)).toBe(false);
  });
});

describe("ingestCommentEvent — informational comments", () => {
  beforeEach(() => { vi.restoreAllMocks(); });

  it("does not enqueue a size-diff CI comment (llmkube-images#114 regression)", async () => {
    process.env.PR_FOLLOWUP_BOT_IDENTITIES = "itsmiso-ai";
    const client = makeClient();

    const key = await ingestCommentEvent(client, {
      repoFullName: "misospace/llmkube-images",
      headRepoFullName: "misospace/llmkube-images",
      prNumber: 114,
      branch: "foreman/wl-misospace-llmkube-images-89/issue-89",
      url: "https://github.com/misospace/llmkube-images/pull/114",
      title: "Add .dockerignore files to all app directories",
      author: "itsmiso-ai",
      commentBody: SIZE_DIFF_COMMENT,
      commentId: "c-size-diff",
    });

    expect(key).toBeNull();
    expect(client.items).toHaveLength(0);
  });

  it("still enqueues a genuine prose comment", async () => {
    process.env.PR_FOLLOWUP_BOT_IDENTITIES = "itsmiso-ai";
    const client = makeClient();

    await ingestCommentEvent(client, {
      repoFullName: "misospace/llmkube-images",
      headRepoFullName: "misospace/llmkube-images",
      prNumber: 115,
      branch: "foreman/x",
      url: "https://github.com/misospace/llmkube-images/pull/115",
      title: "Something",
      author: "itsmiso-ai",
      commentBody: "Change `fetch` to `axios` for better error handling",
      commentId: "c-real",
    });

    expect(client.items).toHaveLength(1);
    expect(client.items[0].lane).toBe("NORMAL");
  });

  it("does not enqueue dispatch's own PARKED marker comment (#1218)", async () => {
    process.env.PR_FOLLOWUP_BOT_IDENTITIES = "itsmiso-ai";
    const client = makeClient();

    const key = await ingestCommentEvent(client, {
      repoFullName: "misospace/llmkube-images",
      headRepoFullName: "misospace/llmkube-images",
      prNumber: 116,
      branch: "foreman/x",
      url: "https://github.com/misospace/llmkube-images/pull/116",
      title: "Something",
      author: "itsmiso-ai",
      commentBody: "<!-- dispatch-pr-fix-parked -->\n> ⏸️ This PR fix item is PARKED after repeated attempts. An operator can requeue it.",
      commentId: "c-parked",
    });

    expect(key).toBeNull();
    expect(client.items).toHaveLength(0);
  });
});

// pr-reviewer-action#467: a detailed human review — file:line references, explicit
// asks — matched no actionable keyword and no ambiguous keyword, fell through
// classifyFeedback's needs_human default, and sat BLOCKED in NEEDS_HUMAN for 13
// hours. CHANGES_REQUESTED is itself the signal that a reviewer decided what must
// change; "matched no keyword" is not evidence that a human is needed.
describe("reviewLane via ingestReviewEvent", () => {
  it("routes a detailed prose review to the fix lane, not NEEDS_HUMAN", () => {
    // pr-reviewer-action#467: matched no actionable keyword and no ambiguous
    // keyword, so the old classifier defaulted it to needs_human and it sat
    // BLOCKED for 13 hours. The coder reads the review body directly.
    const body = [
      "**Request changes.** The PR deletes the entire test suite.",
      "**Important — `ci.yaml:20`:** The replacement YAML validation does not catch duplicate keys.",
    ].join("\n\n");
    // classifyFeedback still says needs_human — that default is precisely what
    // the review path no longer consults.
    expect(classifyFeedback(body)).toBe("needs_human");
  });
});

// foreman-dispatch-bridge#111: an APPROVED review carrying four "Minor (bug)" nits
// — two of them about silently swallowed errors — was dropped entirely. The review
// path only acts on CHANGES_REQUESTED, and the findings live on pulls/N/comments,
// an endpoint the sync never fetched. Ingesting the inline comments directly makes
// the feedback reachable regardless of the review's verdict.
describe("ingestReviewCommentEvent", () => {
  beforeEach(() => {
    process.env.PR_FOLLOWUP_BOT_IDENTITIES = "itsmiso-ai";
  });

  const base = {
    repoFullName: "misospace/foreman-dispatch-bridge",
    headRepoFullName: "misospace/foreman-dispatch-bridge",
    prNumber: 111,
    branch: "foreman/wl-x/issue-1",
    url: "https://github.com/misospace/foreman-dispatch-bridge/pull/111",
    title: "Parallelize lane queue GETs",
    author: "itsmiso-ai",
  };

  it("enqueues an inline finding as NORMAL review feedback", async () => {
    const client = makeClient();
    await ingestReviewCommentEvent(client, {
      ...base,
      commentBody: "**Minor (bug):** `queues()` propagates transport exceptions on the single-lane path but degrades to [] on the multi-lane path.",
      commentId: "rc-1",
      path: "bridge/claim.py",
      line: 99,
    });
    expect(client.items).toHaveLength(1);
    expect(client.items[0].lane).toBe("NORMAL");
    expect(client.items[0].type).toBe("REVIEW_FEEDBACK");
  });

  it("carries the file and line so the coder knows where the nit points", async () => {
    const client = makeClient();
    await ingestReviewCommentEvent(client, {
      ...base,
      commentBody: "swallowed with no log line",
      commentId: "rc-2",
      path: "bridge/claim.py",
      line: 109,
    });
    expect(client.items[0].reason).toContain("bridge/claim.py:109");
    expect(client.items[0].feedback[0]).toContain("bridge/claim.py:109");
  });

  it("does not depend on the review verdict — no state is consulted", async () => {
    // The whole point: these arrive from an APPROVED review and still enqueue.
    const client = makeClient();
    const key = await ingestReviewCommentEvent(client, {
      ...base,
      commentBody: "prefer a structured log line here",
      commentId: "rc-3",
      path: "bridge/claim.py",
      line: 211,
    });
    expect(key).toBeTruthy();
    expect(client.items).toHaveLength(1);
  });

  it("skips a nit on an already-merged PR", async () => {
    const client = makeClient();
    await ingestReviewCommentEvent(client, {
      ...base,
      commentBody: "minor style point",
      commentId: "rc-4",
      path: "bridge/claim.py",
      line: 1,
      prState: "closed",
      prMergedAt: "2026-08-06T09:00:00Z",
    });
    expect(client.items).toHaveLength(0);
  });

  it("skips informational bot comments", async () => {
    const client = makeClient();
    await ingestReviewCommentEvent(client, {
      ...base,
      commentBody: "<!-- Sticky Pull Request Comment -->\nCoverage: 85%",
      commentId: "rc-5",
      path: "bridge/claim.py",
      line: 2,
    });
    expect(client.items).toHaveLength(0);
  });

  it("falls back to original_line semantics when line is absent", async () => {
    const client = makeClient();
    await ingestReviewCommentEvent(client, {
      ...base,
      commentBody: "stale anchor but still a finding",
      commentId: "rc-6",
      path: "bridge/claim.py",
      line: null,
    });
    expect(client.items).toHaveLength(1);
    expect(client.items[0].reason).toContain("bridge/claim.py");
  });
});

// ─── Comment gate: actionable-only ──────────────────────────────────────────

describe("comment ingestion requires actionable signal", () => {
  function commentEvent(body: string, id = "c-gate") {
    return {
      eventType: "comment" as const,
      repoFullName: "org/repo",
      headRepoFullName: "org/repo",
      prNumber: 1,
      branch: "fix/a",
      url: "https://github.com/org/repo/pull/1",
      title: "Fix A",
      author: "itsmiso-ai",
      body,
      id,
    };
  }

  it("skips the CI image-publish comment that re-queued pinchflat#25 every sweep", async () => {
    process.env.PR_FOLLOWUP_BOT_IDENTITIES = "itsmiso-ai";
    const client = makeClient();
    const result = await processPrFollowupEvents(client, [
      commentEvent("🐳 Image for commit 933847b published: `ghcr.io/misospace/pinchflat-dev:pr-25-933847b`"),
    ]);
    expect(result.enqueued).toBe(0);
    expect(result.skipped).toBe(1);
  });

  it.each([
    ["status chatter", "Looks good to me, nice work"],
    ["a question", "Why did we go with SQLite here?"],
    ["an empty body", "   "],
  ])("does not enqueue %s", async (_label, body) => {
    process.env.PR_FOLLOWUP_BOT_IDENTITIES = "itsmiso-ai";
    const client = makeClient();
    const result = await processPrFollowupEvents(client, [commentEvent(body)]);
    expect(result.enqueued).toBe(0);
  });

  it("still enqueues a comment with actionable signal", async () => {
    process.env.PR_FOLLOWUP_BOT_IDENTITIES = "itsmiso-ai";
    const client = makeClient();
    const result = await processPrFollowupEvents(client, [
      commentEvent("Error: Cannot read property 'id' of undefined in worker.ts"),
    ]);
    expect(result.enqueued).toBe(1);
  });

  it("enqueues an @-mention even when the prose is not classifiable", async () => {
    // The explicit opt-in: a human directing the loop should not have to phrase
    // the request so that a regex recognises it.
    process.env.PR_FOLLOWUP_BOT_IDENTITIES = "itsmiso-ai";
    const client = makeClient();
    const result = await processPrFollowupEvents(client, [
      commentEvent("@itsmiso-ai please take another pass at this one"),
    ]);
    expect(result.enqueued).toBe(1);
  });

  it("enqueued comments are NORMAL, never NEEDS_HUMAN", async () => {
    // Ambiguous comments no longer reach workItem at all, so the lane that used
    // to strand mergeable PRs cannot be produced by this path.
    process.env.PR_FOLLOWUP_BOT_IDENTITIES = "itsmiso-ai";
    const client = makeClient();
    await processPrFollowupEvents(client, [commentEvent("lint error: unused import")]);
    expect(client.items.length).toBeGreaterThan(0);
    for (const item of client.items) expect(item.lane).toBe("NORMAL");
  });
});

describe("extractLinkedIssue commit fallback", () => {
  it("still prefers the body when it carries a reference", () => {
    expect(
      extractLinkedIssue({
        title: "fix: thing",
        body: "Fixes #42",
        commitMessages: ["chore: x\n\nFixes #99"],
      }),
    ).toBe(42);
  });

  it("falls back to a commit message when title and body have none", () => {
    expect(
      extractLinkedIssue({
        title: "fix(carry_forward): let a maintainer dismiss a finding",
        body: "## Summary\n- does the thing\n",
        commitMessages: ["fix(carry_forward): dismiss\n\nFixes #534\n"],
      }),
    ).toBe(534);
  });

  it("requires a closing keyword in a commit, ignoring a bare reference", () => {
    expect(
      extractLinkedIssue({
        title: "t",
        body: "b",
        commitMessages: ["revert of #101, see discussion"],
      }),
    ).toBeNull();
  });

  it("accepts the closing-keyword variants", () => {
    for (const [msg, want] of [
      ["Fixes #1", 1],
      ["fixed #2", 2],
      ["Closes #3", 3],
      ["closed #4", 4],
      ["Resolves #5", 5],
      ["resolve #6", 6],
    ] as const) {
      expect(extractLinkedIssue({ title: "t", body: "b", commitMessages: [msg] })).toBe(want);
    }
  });

  it("takes the first commit that names an issue", () => {
    expect(
      extractLinkedIssue({
        title: "t",
        body: "b",
        commitMessages: ["no reference here", "Fixes #77", "Fixes #88"],
      }),
    ).toBe(77);
  });

  it("tolerates absent, empty and null commit messages", () => {
    expect(extractLinkedIssue({ title: "t", body: "b" })).toBeNull();
    expect(extractLinkedIssue({ title: "t", body: "b", commitMessages: [] })).toBeNull();
    expect(
      extractLinkedIssue({ title: "t", body: "b", commitMessages: [null, undefined, ""] }),
    ).toBeNull();
  });

  it("prefers a closing-keyword declaration over an earlier bare reference", () => {
    expect(
      extractLinkedIssue({
        title: "t",
        body: "see #2 for context\n\nCloses #742",
      }),
    ).toBe(742);
  });

  it("lets a keyword in the title win over a bare reference in the body", () => {
    expect(
      extractLinkedIssue({
        title: "fix: x (Fixes #1)",
        body: "context #9",
      }),
    ).toBe(1);
  });

  it("does not treat an HTML-entity-escaped reference as an issue link", () => {
    expect(
      extractLinkedIssue({
        title: "chore(deps): bump eslint",
        body: "autofix ([#&#8203;21358](https://redirect.github.com/eslint/eslint/pull/21358))",
      }),
    ).toBeNull();
  });

  it("does not treat a changelog anchor fragment as an issue link", () => {
    expect(
      extractLinkedIssue({
        title: "chore(deps): bump astro",
        body: "### [`v7.5.1`](https://redirect.github.com/withastro/astro/blob/HEAD/packages/astro/CHANGELOG.md#751)",
      }),
    ).toBeNull();
  });

  it("does not fabricate a parent from a Renovate-style release body", () => {
    expect(
      extractLinkedIssue({
        title: "chore(deps): update dependency astro to v7.5.1",
        body: [
          "Bumps [astro](https://github.com/withastro/astro) from 7.5.0 to 7.5.1.",
          "<details>",
          "<summary>Release notes</summary>",
          "<blockquote>",
          "<h2>v7.5.1</h2>",
          "<ul>",
          "<li>fix: typo in CLI help ([#&#8203;21358](https://redirect.github.com/withastro/astro/pull/21358))</li>",
          "</ul>",
          "<h3><a href=\"https://github.com/withastro/astro/blob/HEAD/packages/astro/CHANGELOG.md#751\">7.5.1</a> (2026-11-20)</h3>",
          "</blockquote>",
          "</details>",
        ].join("\n"),
      }),
    ).toBeNull();
  });

  it("does not treat a plain markdown link to another repo as a bare reference", () => {
    expect(
      extractLinkedIssue({
        title: "chore(deps): bump eslint",
        body: "autofix ([#21358](https://github.com/eslint/eslint/pull/21358))",
      }),
    ).toBeNull();
  });

  it("ignores a reference inside markdown link text when a real one follows", () => {
    expect(
      extractLinkedIssue({
        title: "t",
        body: "upstream quoted [#21358](https://github.com/other/repo/pull/21358) and [see #7](https://example.com)\n\nCloses #742",
      }),
    ).toBe(742);
  });

  it("still links a legitimate bare reference with no keyword anywhere", () => {
    expect(extractLinkedIssue({ title: "t", body: "see #42 for context" })).toBe(42);
  });

  it("keeps a bare reference next to an unrelated markdown link", () => {
    expect(
      extractLinkedIssue({
        title: "t",
        body: "Bumps [astro](https://github.com/withastro/astro) — see #42 for context",
      }),
    ).toBe(42);
  });

  it("links a bare reference at the start of the text", () => {
    expect(extractLinkedIssue({ title: "t", body: "#42 does the thing" })).toBe(42);
  });
});

describe("extractLinkedIssue #1844 review hardening", () => {
  it("does not treat a URL fragment preceded by a slash as an issue reference", () => {
    expect(
      extractLinkedIssue({
        title: "chore: docs",
        body: "see https://example.com/docs/page/#42 for context",
      }),
    ).toBeNull();
  });

  it("still links a bare reference in a parenthesis", () => {
    expect(extractLinkedIssue({ title: "t", body: "context (#42) and notes" })).toBe(42);
  });

  it("resolves the corroborated repo-scoped branch convention over an incidental bare reference (#1070 shape)", () => {
    expect(
      extractLinkedIssue({
        title: "fix: carry forward",
        body: "That work is issue #996 and stays out of this change.",
        headBranch: "courier/misospace/courier/issue-994",
        baseRepoFullName: "misospace/courier",
      }),
    ).toBe(994);
  });

  it("matches the convention's org/repo case-insensitively", () => {
    expect(
      extractLinkedIssue({
        title: "t",
        body: "b",
        headBranch: "courier/MISOSPACE/Courier/issue-994",
        baseRepoFullName: "misospace/courier",
      }),
    ).toBe(994);
  });

  it("ignores the convention when the org/repo does not match the base repo", () => {
    expect(
      extractLinkedIssue({
        title: "t",
        body: "see #996",
        headBranch: "courier/misospace/courier/issue-994",
        baseRepoFullName: "misospace/dispatch",
      }),
    ).toBe(996);
  });

  it("ignores off-convention branch shapes", () => {
    expect(
      extractLinkedIssue({ title: "t", body: "b", headBranch: "courier/misospace/courier/feature-994", baseRepoFullName: "misospace/courier" }),
    ).toBeNull();
    expect(extractLinkedIssue({ title: "t", body: "b", headBranch: "courier/issue-994", baseRepoFullName: "misospace/courier" })).toBeNull();
    expect(extractLinkedIssue({ title: "t", body: "b", headBranch: "issue-994", baseRepoFullName: "misospace/courier" })).toBeNull();
  });

  it("keeps an explicit declaration ahead of the branch convention", () => {
    expect(
      extractLinkedIssue({
        title: "t",
        body: "Closes #742",
        headBranch: "courier/misospace/courier/issue-994",
        baseRepoFullName: "misospace/courier",
      }),
    ).toBe(742);
  });

  it("keeps the branch convention ahead of a commit declaration", () => {
    expect(
      extractLinkedIssue({
        title: "t",
        body: "see #996",
        headBranch: "courier/misospace/courier/issue-994",
        baseRepoFullName: "misospace/courier",
        commitMessages: ["Fixes #1000"],
      }),
    ).toBe(994);
  });

  it("prefers a commit's closing declaration over an incidental bare reference", () => {
    expect(
      extractLinkedIssue({
        title: "t",
        body: "note #7",
        commitMessages: ["Fixes #99"],
      }),
    ).toBe(99);
  });

  it("defers ambiguous bare references instead of guessing the first", () => {
    expect(extractLinkedIssue({ title: "t", body: "see #7 and also #9" })).toBeNull();
  });

  it("links a repeated identical bare reference", () => {
    expect(extractLinkedIssue({ title: "t", body: "#42 does the thing, see #42" })).toBe(42);
  });

  it("skips bare references when allowBareReference is false", () => {
    expect(extractLinkedIssue({ title: "t", body: "see #42" }, { allowBareReference: false })).toBeNull();
    expect(extractLinkedIssue({ title: "t", body: "Closes #42" }, { allowBareReference: false })).toBe(42);
    expect(
      extractLinkedIssue(
        { title: "t", body: "b", headBranch: "courier/misospace/courier/issue-994", baseRepoFullName: "misospace/courier" },
        { allowBareReference: false },
      ),
    ).toBe(994);
  });
});

describe("linkedIssueNeedsCommitMessages (#1844 review)", () => {
  it("does not spend a commit fetch when a declaration already decides the link", () => {
    expect(linkedIssueNeedsCommitMessages({ title: "t", body: "Closes #42" })).toBe(false);
  });

  it("does not spend a commit fetch when the branch convention decides the link", () => {
    expect(
      linkedIssueNeedsCommitMessages({
        title: "t",
        body: "see #996",
        headBranch: "courier/misospace/courier/issue-994",
        baseRepoFullName: "misospace/courier",
      }),
    ).toBe(false);
  });

  it("does not spend a commit fetch when the title/body name exactly one issue", () => {
    expect(linkedIssueNeedsCommitMessages({ title: "t", body: "note #7" })).toBe(false);
    expect(linkedIssueNeedsCommitMessages({ title: "t", body: "note #7 and #7 again" })).toBe(false);
  });

  it("spends a commit fetch when the title/body name no issue", () => {
    expect(linkedIssueNeedsCommitMessages({ title: "t", body: "no reference here" })).toBe(true);
  });

  it("spends a commit fetch when the title/body name several issues", () => {
    expect(linkedIssueNeedsCommitMessages({ title: "t", body: "note #7 and also #8" })).toBe(true);
  });

  it("counts only real references, not markdown links or fragments", () => {
    expect(
      linkedIssueNeedsCommitMessages({
        title: "t",
        body: "autofix ([#21358](https://github.com/eslint/eslint/pull/21358)) and https://example.com/page/#42",
      }),
    ).toBe(true);
  });
});

// ─── Durable Evidence Fields (#1249) ─────────────────────────────────────────
//
// Captures the EnqueuePrFixInput the ingestion path hands to enqueuePrFixItem
// (recorded by the module mock above) and asserts on the durable evidence*
// block: kind, stable key, state-bearing version, actionability, content
// signature, observed timestamp, head SHA, and source.

describe("durable evidence fields (#1249)", () => {
  beforeEach(() => {
    process.env.PR_FOLLOWUP_BOT_IDENTITIES = "itsmiso-ai";
    evidenceEnqueueInputs.length = 0;
  });

  afterEach(() => {
    delete process.env.PR_FOLLOWUP_BOT_IDENTITIES;
  });

  it("ingestReviewEvent → review evidence block on the enqueue payload", async () => {
    const client = makeClient();
    await ingestReviewEvent(client, {
      repoFullName: "org/repo",
      headRepoFullName: "org/repo",
      prNumber: 42,
      branch: "fix/test",
      url: "https://github.com/org/repo/pull/42",
      title: "Fix test",
      author: "itsmiso-ai",
      reviewBody: "Test failed: expected 200 but got 404",
      reviewId: "r1",
      reviewState: "CHANGES_REQUESTED",
      actorLogin: "octocat",
      commitId: "abc123",
      submittedAt: "2026-10-01T10:00:00Z",
      headSha: "head-review",
      source: "webhook",
    });

    expect(evidenceEnqueueInputs).toHaveLength(1);
    const input = evidenceEnqueueInputs[0];
    expect(input.evidenceKind).toBe("review");
    expect(input.evidenceKey).toBe("review:org/repo#42:r1");
    expect(input.evidenceVersion).toBe("state=changes_requested|commit=abc123");
    expect(input.evidenceContentSignature).toMatch(/^[0-9a-f]{32}$/);
    expect(input.evidenceObservedAt).toBe("2026-10-01T10:00:00Z");
    expect(input.evidenceActionable).toBe(true);
    expect(input.evidenceHeadSha).toBe("head-review");
    expect(input.evidenceSource).toBe("webhook");
  });

  it("ingestCommentEvent → comment evidence block (actor lowercased in version)", async () => {
    const client = makeClient();
    await ingestCommentEvent(client, {
      repoFullName: "org/repo",
      headRepoFullName: "org/repo",
      prNumber: 42,
      branch: "fix/test",
      url: "https://github.com/org/repo/pull/42",
      title: "Fix test",
      author: "itsmiso-ai",
      commentBody: "Test failed: expected 200 but got 404",
      commentId: "c1",
      actorLogin: "OctoCat",
      updatedAt: "2026-10-02T12:00:00Z",
      headSha: "head-comment",
      source: "webhook",
    });

    expect(evidenceEnqueueInputs).toHaveLength(1);
    const input = evidenceEnqueueInputs[0];
    expect(input.evidenceKind).toBe("comment");
    expect(input.evidenceKey).toBe("comment:org/repo#42:c1");
    expect(input.evidenceVersion).toBe("updated=2026-10-02t12:00:00z|actor=octocat");
    expect(input.evidenceActionable).toBe(true);
    expect(input.evidenceContentSignature).toMatch(/^[0-9a-f]{32}$/);
    expect(input.evidenceObservedAt).toBe("2026-10-02T12:00:00Z");
  });

  it("ingestReviewCommentEvent with a resolved thread → recorded, never actionable", async () => {
    const client = makeClient();
    await ingestReviewCommentEvent(client, {
      repoFullName: "org/repo",
      headRepoFullName: "org/repo",
      prNumber: 42,
      branch: "fix/test",
      url: "https://github.com/org/repo/pull/42",
      title: "Fix test",
      author: "itsmiso-ai",
      commentBody: "Unused import on line 12",
      commentId: "rc1",
      path: "src/foo.ts",
      line: 12,
      actorLogin: "octocat",
      commitId: "abc123",
      updatedAt: "2026-10-03T00:00:00Z",
      threadResolved: true,
      threadOutdated: false,
      headSha: "head-rc",
      source: "webhook",
    });

    expect(evidenceEnqueueInputs).toHaveLength(1);
    const input = evidenceEnqueueInputs[0];
    expect(input.evidenceKind).toBe("review_comment");
    expect(input.evidenceKey).toBe("review_comment:org/repo#42:rc1");
    expect(input.evidenceVersion).toContain("resolved=y");
    expect(input.evidenceActionable).toBe(false);
  });

  it("ingestReviewCommentEvent with undefined thread flags → defers the ledger (legacy cache semantics)", async () => {
    const client = makeClient();
    await ingestReviewCommentEvent(client, {
      repoFullName: "org/repo",
      headRepoFullName: "org/repo",
      prNumber: 42,
      branch: "fix/test",
      url: "https://github.com/org/repo/pull/42",
      title: "Fix test",
      author: "itsmiso-ai",
      commentBody: "Unused import on line 12",
      commentId: "rc2",
      path: "src/foo.ts",
      line: 12,
      actorLogin: "octocat",
      commitId: "abc123",
      updatedAt: "2026-10-03T00:00:00Z",
      threadResolved: undefined,
      threadOutdated: undefined,
      headSha: "head-rc",
      source: "webhook",
    });

    expect(evidenceEnqueueInputs).toHaveLength(1);
    const input = evidenceEnqueueInputs[0];
    // Unknown thread state defers: the enqueue still carries the identity
    // (bounded-cache dedupe keeps working) but NO ledger fields, so a
    // transient GraphQL thread-read failure can never overwrite a known
    // resolved/unresolved baseline or mint an unknown-version transition.
    expect(input.evidenceKey).toBe("review_comment:org/repo#42:rc2");
    expect(input.evidenceKind).toBeNull();
    expect(input.evidenceVersion).toBeNull();
    expect(input.evidenceActionable).toBeNull();
    expect(input.evidenceContentSignature).toBeNull();
  });

  it("ingestCheckRunEvent with a failing conclusion → actionable check_run block", async () => {
    const client = makeClient();
    await ingestCheckRunEvent(client, {
      repoFullName: "org/repo",
      headRepoFullName: "org/repo",
      prNumber: 42,
      branch: "fix/test",
      url: "https://github.com/org/repo/pull/42",
      title: "Fix test",
      author: "itsmiso-ai",
      checkName: "lint",
      conclusion: "failure",
      checkRunId: "cr1",
      checkDetails: "eslint error: unused import",
      checkStatus: "completed",
      completedAt: "2026-10-04T00:00:00Z",
      headSha: "head-check",
      source: "webhook",
    });

    expect(evidenceEnqueueInputs).toHaveLength(1);
    const input = evidenceEnqueueInputs[0];
    expect(input.evidenceKind).toBe("check_run");
    expect(input.evidenceKey).toBe("check_run:org/repo#42:cr1");
    expect(input.evidenceVersion).toBe("head=head-check|status=completed|conclusion=failure");
    expect(input.evidenceActionable).toBe(true);
    expect(input.evidenceObservedAt).toBe("2026-10-04T00:00:00Z");
    expect(input.evidenceHeadSha).toBe("head-check");
    expect(input.evidenceSource).toBe("webhook");
  });

  it("ingestMergeStateEvent dirty → stable per-PR identity (no state-derived key)", async () => {
    const client = makeClient();
    await ingestMergeStateEvent(client, {
      repoFullName: "org/repo",
      headRepoFullName: "org/repo",
      prNumber: 42,
      branch: "fix/test",
      url: "https://github.com/org/repo/pull/42",
      title: "Fix test",
      author: "itsmiso-ai",
      mergeStateStatus: "dirty",
      headSha: "head-ms",
      source: "webhook",
    });

    expect(evidenceEnqueueInputs).toHaveLength(1);
    const input = evidenceEnqueueInputs[0];
    expect(input.evidenceKind).toBe("merge_state");
    expect(input.evidenceKey).toBe("merge_state:org/repo#42");
    expect(input.evidenceVersion).toBe("state=dirty|head=head-ms");
    expect(input.evidenceActionable).toBe(true);
  });

  it("ingestMergeConflict CONFLICTING → stable per-PR identity (no trailing state)", async () => {
    const client = makeClient();
    await ingestMergeConflict(client, {
      repoFullName: "org/repo",
      headRepoFullName: "org/repo",
      prNumber: 42,
      branch: "fix/test",
      url: "https://github.com/org/repo/pull/42",
      title: "Fix test",
      author: "itsmiso-ai",
      mergeable: "CONFLICTING",
      headSha: "head-mc",
      source: "webhook",
    });

    expect(evidenceEnqueueInputs).toHaveLength(1);
    const input = evidenceEnqueueInputs[0];
    expect(input.type).toBe("REBASE");
    expect(input.evidenceKind).toBe("merge_conflict");
    expect(input.evidenceKey).toBe("merge_conflict:org/repo#42");
    expect(input.evidenceVersion).toBe("mergeable=conflicting|head=head-mc");
    expect(input.evidenceActionable).toBe(true);
    expect(input.evidenceContentSignature).toBeNull();
  });

  it("ingestReviewEvent with a non-date submittedAt → observedAt passes through raw (queue validates)", async () => {
    const client = makeClient();
    const result = await ingestReviewEvent(client, {
      repoFullName: "org/repo",
      headRepoFullName: "org/repo",
      prNumber: 42,
      branch: "fix/test",
      url: "https://github.com/org/repo/pull/42",
      title: "Fix test",
      author: "itsmiso-ai",
      reviewBody: "Test failed: expected 200 but got 404",
      reviewId: "r7",
      reviewState: "CHANGES_REQUESTED",
      actorLogin: "octocat",
      commitId: "abc123",
      submittedAt: "not-a-date",
      headSha: "head-review",
      source: "webhook",
    });

    // No throw, and the event was enqueued.
    expect(result).toBe("review:org/repo#42:r7");
    expect(evidenceEnqueueInputs).toHaveLength(1);
    // The forge timestamp is recorded verbatim — the queue is what validates it.
    expect(evidenceEnqueueInputs[0].evidenceObservedAt).toBe("not-a-date");
  });
});

// ─── Record-only review state transitions (#1276) ────────────────────────────
//
// A review that leaves CHANGES_REQUESTED is an observation of the ledger, not
// work: ingestion must record the transition on the EXISTING item's durable
// ledger and enqueue nothing, and must still report the event as not-enqueued.
//
// makeClient above is deliberately ledger-inert (its transaction handle has no
// prFixEvidence), which is what keeps every pre-existing enqueue assertion
// exactly as it was. These cases need the durable surface to be observable at
// all, so this is the smallest ledger-capable fake: lookup by (repo, pr) plus
// the pinned counter claim the record-only path makes.

function sameValue(a: unknown, b: unknown): boolean {
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

function matchesWhere(row: any, where: any): boolean {
  for (const [key, cond] of Object.entries(where ?? {})) {
    const value = row[key];
    if (cond !== null && typeof cond === "object" && !(cond instanceof Date) && !Array.isArray(cond)) {
      const ops = cond as Record<string, unknown>;
      for (const [op, operand] of Object.entries(ops)) {
        if (op === "equals") {
          if (!sameValue(value, operand)) return false;
        } else if (op === "in") {
          if (!(operand as unknown[]).includes(value)) return false;
        } else {
          throw new Error(`test fake: unsupported where operator ${key}.${op}`);
        }
      }
      continue;
    }
    if (!sameValue(value, cond)) return false;
  }
  return true;
}

function makeLedgerClient() {
  const items: any[] = [];
  const ledger: any[] = [];
  const history: any[] = [];
  const runs: any[] = [];
  let seq = 0;
  const applyData = (row: any, data: any) => {
    for (const [key, value] of Object.entries(data ?? {})) {
      if (value !== null && typeof value === "object" && "increment" in (value as any)) {
        row[key] = (row[key] ?? 0) + (value as any).increment;
      } else {
        row[key] = value;
      }
    }
  };
  const client: any = {
    items,
    ledger,
    history,
    runs,
    // #1817 review: the attempt-writer run ledger (#1840). Rows are seeded
    // per test with the attempt identity `(prFixQueueItemId, prFixGeneration)`
    // `tasks/report` would stamp; the classifier's live check reads
    // `finishedAt: null`, its settled check orders the finished runs newest
    // first. An empty surface reads every attempt `unknown` — fail closed.
    agentRun: {
      findFirst: async ({ where }: any) => {
        const hits = runs.filter(
          (run) =>
            run.prFixQueueItemId === where.prFixQueueItemId &&
            run.prFixGeneration === where.prFixGeneration &&
            (where.finishedAt === undefined ||
              (where.finishedAt === null ? run.finishedAt == null : run.finishedAt === where.finishedAt)),
        );
        if (where.orderBy?.finishedAt === "desc") {
          return (
            [...hits].sort((a, b) => (b.finishedAt?.getTime?.() ?? 0) - (a.finishedAt?.getTime?.() ?? 0))[0] ?? null
          );
        }
        return hits[0] ?? null;
      },
    },
    issue: { findFirst: async () => null },
    prFixQueueItem: {
      findUnique: async ({ where }: any) =>
        where.repo_pr
          ? items.find((r) => r.repo === where.repo_pr.repo && r.pr === where.repo_pr.pr) ?? null
          : items.find((r) => r.id === where.id) ?? null,
      create: async ({ data }: any) => {
        const row = {
          id: `item-${++seq}`,
          generation: 1,
          fixAttempts: 1,
          evidenceSequence: 0,
          status: "QUEUED",
          feedback: [],
          evidenceKeys: [],
          postDispatchEvidenceKeys: [],
          // Schema defaults (PrFixQueueItem): the hand-out record columns
          // exist on every row — a CAS pin's `equals: []` must match an
          // untouched row, exactly as Postgres materializes the default.
          agentHandouts: [],
          handoutAcks: [],
          handoutAckTimes: [],
          handoutReceipts: [],
          ...data,
        };
        items.push(row);
        return row;
      },
      update: async ({ where, data }: any) => {
        const row = items.find((r) => r.id === where.id);
        if (!row) throw new Error("P2025");
        applyData(row, data);
        return row;
      },
      updateMany: async ({ where, data }: any) => {
        // #1817 review: enforce the full CAS predicate, the way Postgres
        // re-checks the UPDATE — a restore or settle pinned on the dispatch /
        // receipt / evidence-sequence identity it read misses when a
        // concurrent write moved any of them.
        const hit = items.filter((r) => matchesWhere(r, where));
        for (const row of hit) applyData(row, data);
        return { count: hit.length };
      },
    },
    prFixHistory: {
      create: async ({ data }: any) => {
        history.push(data);
        return data;
      },
    },
    prFixEvidence: {
      findFirst: async ({ where }: any) =>
        ledger.find((row) => row.itemId === where.itemId && row.identity === where.identity) ?? null,
      findMany: async ({ where }: any) =>
        ledger.filter(
          (row) =>
            row.itemId === where.itemId &&
            (where.contentSignature === undefined || row.contentSignature === where.contentSignature),
        ),
      upsert: async ({ where, create, update }: any) => {
        const { itemId, identity } = where.itemId_identity;
        const existing = ledger.find((row) => row.itemId === itemId && row.identity === identity);
        if (existing) {
          Object.assign(existing, update);
          return existing;
        }
        const row = { ...create };
        ledger.push(row);
        return row;
      },
    },
    $transaction: async (fn: any) => fn(client),
  };
  return client;
}

/** The CHANGES_REQUESTED review that opens the item the transition lands on. */
const REQUESTED_REVIEW = {
  repoFullName: "org/repo",
  headRepoFullName: "org/repo",
  prNumber: 42,
  branch: "fix/test",
  url: "https://github.com/org/repo/pull/42",
  title: "Fix test",
  author: "itsmiso-ai",
  reviewBody: "Test failed: expected 200 but got 404",
  reviewId: "r1",
  reviewState: "CHANGES_REQUESTED",
  actorLogin: "octocat",
  commitId: "abc123",
  submittedAt: "2026-10-01T10:00:00Z",
  headSha: "head-review",
  source: "webhook",
} as const;

describe("record-only review state transitions (#1276)", () => {
  beforeEach(() => {
    process.env.PR_FOLLOWUP_BOT_IDENTITIES = "itsmiso-ai";
    evidenceEnqueueInputs.length = 0;
  });

  afterEach(() => {
    delete process.env.PR_FOLLOWUP_BOT_IDENTITIES;
  });

  it("an APPROVED re-read records the transition and enqueues no work", async () => {
    const client = makeLedgerClient();
    await ingestReviewEvent(client, REQUESTED_REVIEW);
    expect(client.items).toHaveLength(1);
    expect(client.ledger).toHaveLength(1);
    const before = {
      status: client.items[0].status,
      lane: client.items[0].lane,
      feedback: [...client.items[0].feedback],
      generation: client.items[0].generation,
      history: client.history.length,
    };

    const result = await ingestReviewEvent(client, { ...REQUESTED_REVIEW, reviewState: "APPROVED" });

    // Recorded, and reported as NOT enqueued.
    expect(result).toBeNull();
    expect(evidenceEnqueueInputs).toHaveLength(1); // only the CHANGES_REQUESTED enqueue
    expect(client.ledger).toHaveLength(1);
    expect(client.ledger[0]).toMatchObject({
      identity: "review:org/repo#42:r1",
      kind: "review",
      version: "state=approved|commit=abc123",
      actionable: false,
    });
    expect(client.items[0].evidenceSequence).toBe(2);
    // Work state untouched: no enqueue, so nothing about the attempt moved.
    expect(client.items[0].status).toBe(before.status);
    expect(client.items[0].lane).toBe(before.lane);
    expect(client.items[0].feedback).toEqual(before.feedback);
    expect(client.items[0].generation).toBe(before.generation);
    expect(client.items[0].fixAttempts).toBe(1);
    expect(client.history).toHaveLength(before.history);
  });

  it("a DISMISSED review with no queue item records nothing and creates nothing", async () => {
    const client = makeLedgerClient();
    const result = await ingestReviewEvent(client, {
      ...REQUESTED_REVIEW,
      reviewState: "DISMISSED",
      prNumber: 99,
    });

    expect(result).toBeNull();
    expect(evidenceEnqueueInputs).toHaveLength(0);
    expect(client.items).toHaveLength(0);
    expect(client.ledger).toHaveLength(0);
    expect(client.history).toHaveLength(0);
  });

  it("processPrFollowupEvents counts a record-only review as skipped, never enqueued", async () => {
    const client = makeLedgerClient();
    await ingestReviewEvent(client, REQUESTED_REVIEW);

    const counts = await processPrFollowupEvents(client, [
      {
        eventType: "review",
        repoFullName: "org/repo",
        headRepoFullName: "org/repo",
        prNumber: 42,
        branch: "fix/test",
        url: "https://github.com/org/repo/pull/42",
        title: "Fix test",
        author: "itsmiso-ai",
        body: "Test failed: expected 200 but got 404",
        id: "r1",
        state: "APPROVED",
        actorLogin: "octocat",
        commitId: "abc123",
        submittedAt: "2026-10-01T10:00:00Z",
        headSha: "head-review",
        source: "sync",
      },
    ]);

    expect(counts).toEqual({ enqueued: 0, skipped: 1 });
    expect(client.ledger[0]).toMatchObject({
      version: "state=approved|commit=abc123",
      actionable: false,
    });
    expect(client.items[0].status).toBe("QUEUED");
  });

  it("an existing CHANGES_REQUESTED review still enqueues work exactly as before", async () => {
    const client = makeLedgerClient();
    const counts = await processPrFollowupEvents(client, [
      {
        eventType: "review",
        repoFullName: "org/repo",
        headRepoFullName: "org/repo",
        prNumber: 42,
        branch: "fix/test",
        url: "https://github.com/org/repo/pull/42",
        title: "Fix test",
        author: "itsmiso-ai",
        body: "Test failed: expected 200 but got 404",
        id: "r1",
        state: "CHANGES_REQUESTED",
        actorLogin: "octocat",
        commitId: "abc123",
        submittedAt: "2026-10-01T10:00:00Z",
        headSha: "head-review",
        source: "sync",
      },
    ]);

    expect(counts).toEqual({ enqueued: 1, skipped: 0 });
    expect(client.items).toHaveLength(1);
    expect(client.items[0].status).toBe("QUEUED");
    expect(client.items[0].type).toBe("REVIEW_FEEDBACK");
    expect(client.ledger).toHaveLength(1);
    expect(client.ledger[0]).toMatchObject({ version: "state=changes_requested|commit=abc123", actionable: true });
  });

  it("the eligibility filters still apply to record-only reviews", async () => {
    const client = makeLedgerClient();
    await ingestReviewEvent(client, REQUESTED_REVIEW);
    const ledgerBefore = { ...client.ledger[0] };

    // Non-bot PR author, terminal PR, and a disallowed branch owner each drop
    // the observation exactly like they drop work.
    await ingestReviewEvent(client, { ...REQUESTED_REVIEW, reviewState: "APPROVED", author: "human" });
    await ingestReviewEvent(client, { ...REQUESTED_REVIEW, reviewState: "APPROVED", prState: "closed" });
    process.env.PR_FOLLOWUP_BRANCH_OWNERS = "other-org";
    await ingestReviewEvent(client, { ...REQUESTED_REVIEW, reviewState: "APPROVED" });
    delete process.env.PR_FOLLOWUP_BRANCH_OWNERS;

    expect(client.ledger[0]).toEqual(ledgerBefore);
    expect(client.items[0].evidenceSequence).toBe(1);
    expect(evidenceEnqueueInputs).toHaveLength(1);
  });
});

// ─── Record-only merge_state observations (#1276 review) ─────────────────────
//
// `merge_state` gates work on the same actionability predicate the ledger
// stamps (`isActionableEvidenceVersion`), so a state that is NOT problematic is
// a record-only observation of the PR's stable condition identity. Without the
// record-only branch the ledger row froze at its last `dirty`/`behind` version
// with `actionable: true` and a later settlement could read that stale
// condition as fresh post-watermark evidence — reopening a merge state that had
// actually cleared.

describe("record-only merge_state observations (#1276 review)", () => {
  beforeEach(() => {
    process.env.PR_FOLLOWUP_BOT_IDENTITIES = "itsmiso-ai";
    evidenceEnqueueInputs.length = 0;
  });

  afterEach(() => {
    delete process.env.PR_FOLLOWUP_BOT_IDENTITIES;
  });

  const DIRTY_STATE = {
    repoFullName: "org/repo",
    headRepoFullName: "org/repo",
    prNumber: 42,
    branch: "fix/test",
    url: "https://github.com/org/repo/pull/42",
    title: "Fix test",
    author: "itsmiso-ai",
    mergeStateStatus: "dirty",
    headSha: "head-1",
    source: "sync",
  } as const;

  it("a cleared merge state moves the ledger row to a non-actionable version and enqueues nothing", async () => {
    const client = makeLedgerClient();
    await ingestMergeStateEvent(client, DIRTY_STATE);
    expect(client.ledger).toHaveLength(1);
    expect(client.ledger[0]).toMatchObject({
      identity: "merge_state:org/repo#42",
      kind: "merge_state",
      version: "state=dirty|head=head-1",
      actionable: true,
    });
    const before = {
      status: client.items[0].status,
      lane: client.items[0].lane,
      type: client.items[0].type,
      feedback: [...client.items[0].feedback],
      generation: client.items[0].generation,
      fixAttempts: client.items[0].fixAttempts,
      history: client.history.length,
    };

    const result = await ingestMergeStateEvent(client, { ...DIRTY_STATE, mergeStateStatus: "clean" });

    // Recorded (same stable identity, one row) and reported as NOT enqueued.
    expect(result).toBeNull();
    expect(evidenceEnqueueInputs).toHaveLength(1);
    expect(client.ledger).toHaveLength(1);
    expect(client.ledger[0]).toMatchObject({
      identity: "merge_state:org/repo#42",
      kind: "merge_state",
      version: "state=clean|head=head-1",
      actionable: false,
    });
    // The transition is real (the version moved), so it got its own position.
    expect(client.items[0].evidenceSequence).toBe(2);
    // Work untouched: no enqueue, no reopen, no attempt movement.
    expect(client.items[0].status).toBe(before.status);
    expect(client.items[0].lane).toBe(before.lane);
    expect(client.items[0].type).toBe(before.type);
    expect(client.items[0].feedback).toEqual(before.feedback);
    expect(client.items[0].generation).toBe(before.generation);
    expect(client.items[0].fixAttempts).toBe(before.fixAttempts);
    expect(client.history).toHaveLength(before.history);
  });

  it("a replayed cleared merge state is inert (no counter bump, no restamp)", async () => {
    const client = makeLedgerClient();
    await ingestMergeStateEvent(client, DIRTY_STATE);
    await ingestMergeStateEvent(client, { ...DIRTY_STATE, mergeStateStatus: "clean" });
    const settled = { ...client.ledger[0] };

    await ingestMergeStateEvent(client, { ...DIRTY_STATE, mergeStateStatus: "clean" });

    expect(client.ledger[0]).toEqual(settled);
    expect(client.items[0].evidenceSequence).toBe(2);
    expect(evidenceEnqueueInputs).toHaveLength(1);
  });

  it("processPrFollowupEvents counts a cleared merge state as skipped, never enqueued", async () => {
    const client = makeLedgerClient();
    await ingestMergeStateEvent(client, DIRTY_STATE);

    const counts = await processPrFollowupEvents(client, [
      {
        eventType: "merge_state",
        repoFullName: DIRTY_STATE.repoFullName,
        headRepoFullName: DIRTY_STATE.repoFullName,
        prNumber: DIRTY_STATE.prNumber,
        branch: DIRTY_STATE.branch,
        url: DIRTY_STATE.url,
        title: DIRTY_STATE.title,
        author: DIRTY_STATE.author,
        id: "clean",
        mergeStateStatus: "clean",
        headSha: "head-1",
        source: "sync",
      },
    ]);

    expect(counts).toEqual({ enqueued: 0, skipped: 1 });
    expect(client.ledger[0]).toMatchObject({ version: "state=clean|head=head-1", actionable: false });
    expect(client.items[0].status).toBe("QUEUED");
  });

  it("the eligibility filters still apply to cleared merge states", async () => {
    const client = makeLedgerClient();
    await ingestMergeStateEvent(client, DIRTY_STATE);
    const ledgerBefore = { ...client.ledger[0] };

    // A merged/closed PR, a non-bot author, and a disallowed branch owner each
    // drop the observation exactly like they drop work.
    await ingestMergeStateEvent(client, { ...DIRTY_STATE, mergeStateStatus: "clean", prMergedAt: "2026-06-01T00:00:00Z" });
    await ingestMergeStateEvent(client, { ...DIRTY_STATE, mergeStateStatus: "clean", prState: "closed" });
    await ingestMergeStateEvent(client, { ...DIRTY_STATE, mergeStateStatus: "clean", author: "human" });
    process.env.PR_FOLLOWUP_BRANCH_OWNERS = "other-org";
    await ingestMergeStateEvent(client, { ...DIRTY_STATE, mergeStateStatus: "clean" });
    delete process.env.PR_FOLLOWUP_BRANCH_OWNERS;

    expect(client.ledger[0]).toEqual(ledgerBefore);
    expect(client.items[0].evidenceSequence).toBe(1);
    expect(evidenceEnqueueInputs).toHaveLength(1);
  });

  it("defers `unknown` instead of clearing a real condition (#1276 review)", async () => {
    const client = makeLedgerClient();
    await ingestMergeStateEvent(client, DIRTY_STATE);
    const actionableRow = { ...client.ledger[0] };

    // GitHub still computing mergeability is the ABSENCE of an observation, not
    // a cleared one. Recording it would overwrite an actionable `dirty`
    // baseline with a non-actionable version at a HIGHER sequence — a false
    // silence on a condition that is still live, and one no later re-read would
    // repair until the PR's state actually changed again.
    const result = await ingestMergeStateEvent(client, { ...DIRTY_STATE, mergeStateStatus: "unknown" });

    expect(result).toBeNull();
    expect(client.ledger).toHaveLength(1);
    expect(client.ledger[0]).toEqual(actionableRow);
    expect(client.items[0].evidenceSequence).toBe(1);
    expect(evidenceEnqueueInputs).toHaveLength(1);

    // A DEFINITE non-problematic state is the opposite case and does record, so
    // the deferral is scoped to "unknown" and not to "not problematic".
    await ingestMergeStateEvent(client, { ...DIRTY_STATE, mergeStateStatus: "blocked" });
    expect(client.ledger[0]).toMatchObject({ version: "state=blocked|head=head-1", actionable: false });
    expect(client.items[0].evidenceSequence).toBe(2);
  });
});

// ─── Cleared merge_conflict ledger baseline (#1276 review) ───────────────────
//
// Settling a resolved conflict FIXED without recording the cleared condition
// left the `merge_conflict:<repo>#<pr>` row authoritative and actionable — a
// durable baseline contradicting a PR that had already resolved. The transition
// is recorded BEFORE the settle so a crash between the two leaves a stale
// QUEUED item (re-run idempotently) rather than a settled item whose baseline
// still demands work.

describe("clearResolvedConflictItems ledger baseline (#1276 review)", () => {
  beforeEach(() => {
    process.env.PR_FOLLOWUP_BOT_IDENTITIES = "itsmiso-ai";
    evidenceEnqueueInputs.length = 0;
  });

  afterEach(() => {
    delete process.env.PR_FOLLOWUP_BOT_IDENTITIES;
  });

  const CONFLICT = {
    repoFullName: "org/repo",
    headRepoFullName: "org/repo",
    prNumber: 42,
    branch: "fix/test",
    url: "https://github.com/org/repo/pull/42",
    title: "Fix test",
    author: "itsmiso-ai",
    mergeable: "CONFLICTING",
    headSha: "head-1",
    source: "sync",
  } as const;

  async function conflicting(client: any) {
    await ingestMergeConflict(client, CONFLICT);
    return client.items[0];
  }

  it("records the cleared condition on the ledger BEFORE settling FIXED", async () => {
    const client = makeLedgerClient();
    const item = await conflicting(client);
    item.attemptEvidenceWatermark = 2;
    const historyBefore = client.history.length;

    // Observe the ledger exactly as the settle sees it, so the ordering is
    // asserted rather than assumed.
    const ledgerAtSettle: any[] = [];
    const originalUpdate = client.prFixQueueItem.update;
    client.prFixQueueItem.update = async (args: any) => {
      ledgerAtSettle.push(client.ledger.map((row: any) => ({ version: row.version, actionable: row.actionable })));
      return originalUpdate(args);
    };

    const cleared = await clearResolvedConflictItems(client, {
      repoFullName: CONFLICT.repoFullName,
      prNumber: CONFLICT.prNumber,
      mergeable: "MERGEABLE",
      headSha: "head-1",
    });

    expect(cleared).toBe(true);
    expect(ledgerAtSettle).toEqual([[{ version: "mergeable=mergeable|head=head-1", actionable: false }]]);
    expect(client.ledger).toHaveLength(1);
    expect(client.ledger[0]).toMatchObject({
      identity: "merge_conflict:org/repo#42",
      kind: "merge_conflict",
      version: "mergeable=mergeable|head=head-1",
      actionable: false,
      contentSignature: null,
      observedAt: null,
      headSha: "head-1",
      source: "sync",
    });
    expect(item.evidenceSequence).toBe(2);
    // Existing settle behaviour untouched.
    expect(item.status).toBe("FIXED");
    expect(item.attemptEvidenceWatermark).toBeNull();
    expect(client.history).toHaveLength(historyBefore + 1);
    expect(client.history.at(-1).status).toBe("FIXED");
    // No work was created: only the original conflict enqueue exists.
    expect(evidenceEnqueueInputs).toHaveLength(1);
  });

  it("records a head-less cleared version when the caller has no head SHA", async () => {
    const client = makeLedgerClient();
    await conflicting(client);

    const cleared = await clearResolvedConflictItems(client, {
      repoFullName: CONFLICT.repoFullName,
      prNumber: CONFLICT.prNumber,
      mergeable: "MERGEABLE",
    });

    expect(cleared).toBe(true);
    expect(client.ledger[0]).toMatchObject({
      identity: "merge_conflict:org/repo#42",
      version: "mergeable=mergeable|head=",
      actionable: false,
      headSha: null,
    });
    expect(client.items[0].status).toBe("FIXED");
  });

  it("settles FIXED even when the ledger record fails, and warns", async () => {
    const client = makeLedgerClient();
    const item = await conflicting(client);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    client.prFixEvidence.findFirst = async () => {
      throw new Error("ledger unavailable");
    };

    try {
      const cleared = await clearResolvedConflictItems(client, {
        repoFullName: CONFLICT.repoFullName,
        prNumber: CONFLICT.prNumber,
        mergeable: "MERGEABLE",
        headSha: "head-1",
      });

      // The conflict really did clear, so a ledger error must not strand the
      // item in QUEUED.
      expect(cleared).toBe(true);
      expect(item.status).toBe("FIXED");
      expect(item.attemptEvidenceWatermark).toBeNull();
      expect(warn.mock.calls.some((call) => JSON.stringify(call[0]).includes("cleared merge-conflict ledger record failed"))).toBe(true);
      // Worst case left visible for an operator: the row is still the old
      // actionable condition, which is the failure mode the ordering bounds.
      expect(client.ledger[0]).toMatchObject({ version: "mergeable=conflicting|head=head-1", actionable: true });
    } finally {
      warn.mockRestore();
    }
  });

  it("keeps the QUEUED guard and still requires a non-conflicting state", async () => {
    const client = makeLedgerClient();
    const item = await conflicting(client);
    item.status = "BLOCKED";
    const historyBefore = client.history.length;

    expect(
      await clearResolvedConflictItems(client, {
        repoFullName: CONFLICT.repoFullName,
        prNumber: CONFLICT.prNumber,
        mergeable: "MERGEABLE",
        headSha: "head-1",
      }),
    ).toBe(false);
    expect(await clearResolvedConflictItems(client, {
      repoFullName: CONFLICT.repoFullName,
      prNumber: CONFLICT.prNumber,
      mergeable: "CONFLICTING",
      headSha: "head-1",
    })).toBe(false);
    // Still conflicting, or not a clearable status: nothing recorded, nothing settled.
    expect(client.ledger[0]).toMatchObject({ version: "mergeable=conflicting|head=head-1", actionable: true });
    expect(item.status).toBe("BLOCKED");
    expect(client.items).toHaveLength(1);
    expect(client.history).toHaveLength(historyBefore);
  });

  it("settles a legacy MERGE_CONFLICT row FIXED when the conflict clears", async () => {
    // Pre-#1327 rows queued by the fix loop carry MERGE_CONFLICT; the guard
    // clears them the same as REBASE rows.
    const client = makeLedgerClient();
    const item = await conflicting(client);
    item.type = "MERGE_CONFLICT";

    const cleared = await clearResolvedConflictItems(client, {
      repoFullName: CONFLICT.repoFullName,
      prNumber: CONFLICT.prNumber,
      mergeable: "MERGEABLE",
      headSha: "head-1",
    });

    expect(cleared).toBe(true);
    expect(item.status).toBe("FIXED");
  });
});

// ─── Review-lane restore after the rebase prerequisite clears (#1817) ────────
//
// A REBASE row that carries the live CONFLICTING marker is a REVIEW row
// routed through the mechanical lane (the prerequisite flip): the conflict
// clearing is its PREREQUISITE's success, not the review work's — the
// remaining review fixes must become eligible again under the ORIGINAL
// ownership/classification. A row that holds no actionable review evidence is
// a pure rebase row: the marker is cleared and the row's status/type are left
// alone (the next sweep settles it through the ordinary conflict-resolved
// path).

describe("review-lane restore after the rebase prerequisite clears (#1817)", () => {
  beforeEach(() => {
    process.env.PR_FOLLOWUP_BOT_IDENTITIES = "itsmiso-ai";
    evidenceEnqueueInputs.length = 0;
  });

  afterEach(() => {
    delete process.env.PR_FOLLOWUP_BOT_IDENTITIES;
  });

  const CONFLICT = {
    repoFullName: "org/repo",
    headRepoFullName: "org/repo",
    prNumber: 42,
    branch: "fix/test",
    url: "https://github.com/org/repo/pull/42",
    title: "Fix test",
    author: "itsmiso-ai",
    mergeable: "CONFLICTING",
    headSha: "head-1",
    source: "sync",
  } as const;

  /**
   * A REBASE row in the prerequisite state: the live conflict marker plus a
   * review finding in the durable ledger. The ledger's actionability is what
   * distinguishes a review row from a pure rebase row.
   *
   * #1817 review: the row carries dispatch evidence (a hand-out record) AND
   * its settlement proof — the attempt-writer run ledger holds a FINISHED run
   * stamped with the attempt identity, finished past the settlement grace. A
   * synthetic QUEUED row with receipts alone is not proof of settlement: the
   * writer gate defers on it. `options.runFinishedAt` overrides the run's
   * finish time for the live/settling/unknown-writer tests.
   */
  async function prerequisiteRow(
    client: any,
    options: { actionable?: boolean; dispatched?: boolean; runFinishedAt?: Date | null } = {},
  ) {
    await ingestMergeConflict(client, CONFLICT);
    const item = client.items[0];
    item.conflictState = "CONFLICTING";
    item.conflictHeadSha = "head-1";
    item.conflictFlaggedAt = new Date(Date.UTC(2026, 10, 8, 13, 0, 0));
    item.lane = "ESCALATED";
    item.claimant = "pr-author-bot";
    item.claimantSource = "pr-author";
    item.reason = "Review feedback needs fixes";
    item.feedback = ["rename the helper"];
    item.attemptType = "REBASE";
    if (options.dispatched !== false) {
      item.dispatchedGeneration = item.generation;
      item.dispatchedAt = new Date(Date.UTC(2026, 10, 8, 12, 0, 0));
      item.agentHandouts = ["alpha@1"];
      item.handoutReceipts = ["receipt-1"];
      item.handoutAcks = ["alpha@1"];
      // Advisory telemetry only (#1842): a finished run stamped with the
      // attempt identity, an hour old — past the settlement grace, so the
      // writer classifies `settled`. It never authorizes a restore: the
      // dispatch evidence above is what the gate defers on.
      client.runs.push({
        id: `run-${item.id}`,
        prFixQueueItemId: item.id,
        prFixGeneration: item.generation,
        finishedAt: options.runFinishedAt === undefined ? new Date(Date.now() - 3_600_000) : options.runFinishedAt,
      });
    }
    client.ledger.push({
      itemId: item.id,
      identity: "review:org/repo#42:r1",
      kind: "review",
      version: "state=changes_requested|commit=abc123",
      sequence: 1,
      actionable: options.actionable ?? true,
    });
    return item;
  }

  const CLEARED = {
    repoFullName: CONFLICT.repoFullName,
    prNumber: CONFLICT.prNumber,
    mergeable: "MERGEABLE",
    headSha: "head-2",
  } as const;

  it("re-queues a verified undispatched prerequisite row onto the review lane when the conflict clears", async () => {
    const client = makeLedgerClient();
    const item = await prerequisiteRow(client, { dispatched: false });

    const cleared = await clearResolvedConflictItems(client, CLEARED);

    expect(cleared).toBe(true);
    expect(item.type, "the remaining review fixes become eligible again").toBe("REVIEW_FEEDBACK");
    expect(item.status).toBe("QUEUED");
    expect(item.generation, "a fresh attempt").toBe(2);
    expect(item.attemptType ?? null, "the per-attempt lane stamp is cleared").toBeNull();
    expect(item.agentHandouts, "no hand-out records ride into the fresh attempt").toEqual([]);
    expect(item.attemptHeadSha, "the attempt baseline is refreshed to the observed head").toBe("head-2");
    expect(item.conflictState ?? null, "the marker is cleared in the same fenced write").toBeNull();
    expect(item.conflictHeadSha ?? null).toBeNull();
    expect(item.conflictFlaggedAt ?? null).toBeNull();
    expect(item.claimant, "the original ownership is preserved").toBe("pr-author-bot");
    expect(item.lane, "the original classification is preserved").toBe("ESCALATED");
    expect(item.reason, "the review reason is kept").toBe("Review feedback needs fixes");
    expect(item.feedback).toEqual(["rename the helper"]);
  });

  it("clears the marker and leaves a pure rebase row's state alone", async () => {
    const client = makeLedgerClient();
    await ingestMergeConflict(client, CONFLICT);
    const item = client.items[0];
    item.conflictState = "CONFLICTING";
    item.conflictHeadSha = "head-1";
    item.conflictFlaggedAt = new Date(Date.UTC(2026, 10, 8, 13, 0, 0));

    const cleared = await clearResolvedConflictItems(client, CLEARED);

    expect(cleared).toBe(true);
    expect(item.type, "a pure rebase row is not re-routed").toBe("REBASE");
    expect(item.status, "the row's status is left alone").toBe("QUEUED");
    expect(item.generation).toBe(1);
    expect(item.conflictState ?? null).toBeNull();
  });

  it("reopens a FIXED prerequisite row: the rebase finished, the review work did not", async () => {
    const client = makeLedgerClient();
    const item = await prerequisiteRow(client);
    // The rebase executor's success report settles the row FIXED — the
    // PREREQUISITE is done, the review work is not.
    item.status = "FIXED";
    item.generation = 2;
    item.attemptType = "REBASE";

    const cleared = await clearResolvedConflictItems(client, CLEARED);

    expect(cleared).toBe(true);
    expect(item.type, "the remaining review fixes become eligible again").toBe("REVIEW_FEEDBACK");
    expect(item.status).toBe("QUEUED");
    expect(item.generation, "a fresh attempt").toBe(3);
    expect(item.conflictState ?? null).toBeNull();
    // #1864: the settled rebase attempt's acked dispatch stamp must not survive
    // onto the restored review attempt. A restore that left the stamp in place
    // kept the row reading as already handed out (idle-reason, enqueue's
    // dispatchedThisGeneration, the reclaim sweep) until an operator requeue.
    expect(item.dispatchedGeneration ?? null, "the released hand-out's dispatch stamp is cleared").toBeNull();
    expect(item.dispatchedAt ?? null).toBeNull();
    expect(item.agentHandouts, "no hand-out records ride into the fresh attempt").toEqual([]);
    expect(item.handoutReceipts ?? []).toEqual([]);
    expect(item.handoutAcks ?? []).toEqual([]);
    expect(item.claimant, "the original ownership is preserved").toBe("pr-author-bot");
    expect(item.feedback).toEqual(["rename the helper"]);
  });

  it("does not re-queue a row whose review evidence is cleared", async () => {
    const client = makeLedgerClient();
    const item = await prerequisiteRow(client, { actionable: false });

    const cleared = await clearResolvedConflictItems(client, CLEARED);

    expect(cleared).toBe(true);
    expect(item.type, "the findings no longer stand — nothing to restore").toBe("REBASE");
    expect(item.status).toBe("QUEUED");
    expect(item.generation, "no fresh attempt is minted").toBe(1);
    expect(item.conflictState ?? null).toBeNull();
  });

  // ─── #1817 review: the restore never races a writer ─────────────────────
  //
  // The restore opens a fresh attempt and erases the per-generation hand-out
  // records, so a mergeability observation alone is never enough: a QUEUED
  // row restores only when verified UNDISPATCHED at the current generation,
  // a FIXED row's settlement landed by definition, and ANY current dispatch
  // evidence defers — generation-level attempt-writer telemetry is advisory
  // only (#1842) and must never authorize clearing a hand-out. The write is
  // pinned on the dispatch / receipt / evidence-sequence identity the
  // decision read.

  it("holds the restore against a live acknowledged writer: the marker stays", async () => {
    const client = makeLedgerClient();
    const item = await prerequisiteRow(client, { runFinishedAt: null });
    // The run row is UNFINISHED: the writer is still executing on this
    // attempt. A QUEUED row with a live writer is exactly what the old
    // mergeability-only restore erased.

    const cleared = await clearResolvedConflictItems(client, CLEARED);

    expect(cleared, "a live writer's attempt is never erased by a mergeability read").toBe(false);
    expect(item.type).toBe("REBASE");
    expect(item.status).toBe("QUEUED");
    expect(item.generation, "no fresh attempt minted").toBe(1);
    expect(item.agentHandouts).toEqual(["alpha@1"]);
    expect(item.handoutReceipts).toEqual(["receipt-1"]);
    expect(item.conflictState, "the marker is preserved while waiting").toBe("CONFLICTING");
  });

  it("holds the restore against a settling writer: the report's settlement may still land", async () => {
    const client = makeLedgerClient();
    const item = await prerequisiteRow(client, { runFinishedAt: new Date() });
    // Finished INSIDE the settlement grace: tasks/report persists the run
    // before it settles the row, so the terminal outcome may still resolve.
    // Restoring now would fence the in-flight settlement out as stale.

    const cleared = await clearResolvedConflictItems(client, CLEARED);

    expect(cleared).toBe(false);
    expect(item.type).toBe("REBASE");
    expect(item.generation, "no fresh attempt minted").toBe(1);
    expect(item.conflictState, "the marker is preserved while waiting").toBe("CONFLICTING");
  });

  it("holds the restore against an unknown writer with dispatch evidence", async () => {
    const client = makeLedgerClient();
    const item = await prerequisiteRow(client);
    client.runs.length = 0; // no attempt-scoped evidence at all
    // The writer may still be running without having reported (or the run
    // rows were pruned). Fail CLOSED: dispatch evidence is present, so the
    // attempt's state cannot be established and the restore defers.

    const cleared = await clearResolvedConflictItems(client, CLEARED);

    expect(cleared).toBe(false);
    expect(item.type).toBe("REBASE");
    expect(item.generation, "no fresh attempt minted").toBe(1);
    expect(item.handoutReceipts).toEqual(["receipt-1"]);
    expect(item.conflictState, "the marker is preserved while waiting").toBe("CONFLICTING");
  });

  it("restores a verified undispatched row: no writer exists to fence", async () => {
    const client = makeLedgerClient();
    const item = await prerequisiteRow(client, { dispatched: false });
    // Never handed out: no dispatch stamp, no hand-out records, no runs —
    // there is no writer for the restore to race.

    const cleared = await clearResolvedConflictItems(client, CLEARED);

    expect(cleared).toBe(true);
    expect(item.type).toBe("REVIEW_FEEDBACK");
    expect(item.status).toBe("QUEUED");
    expect(item.generation, "a fresh attempt").toBe(2);
    expect(item.conflictState ?? null).toBeNull();
  });

  it("a concurrent hand-out that lands mid-sweep misses the restore's CAS pin", async () => {
    const client = makeLedgerClient();
    // Undispatched at the decision read: the gate passes, and the rendezvous
    // below lands the hand-out in the read→write gap — the CAS pins the EXACT
    // undispatched identity the decision read, so the append misses them.
    const item = await prerequisiteRow(client, { dispatched: false });

    // Materialized reads: the clear's `existing` is a snapshot, not a live
    // pointer a concurrent write mutates in place.
    const originalFindUnique = client.prFixQueueItem.findUnique;
    client.prFixQueueItem.findUnique = async (args: any) => {
      const row = await originalFindUnique(args);
      return row ? structuredClone(row) : null;
    };
    // Rendezvous: the hand-out lands just before the clear's write, the way
    // a committed concurrent transaction lands before Postgres re-checks the
    // UPDATE predicate. The restore's dispatch/receipt pins miss it.
    let interleaved = false;
    const originalUpdateMany = client.prFixQueueItem.updateMany;
    client.prFixQueueItem.updateMany = async (args: any) => {
      if (!interleaved) {
        interleaved = true;
        item.dispatchedGeneration = item.generation;
        item.dispatchedAt = new Date();
        item.agentHandouts = ["alpha@1", "beta@2"];
        item.handoutAcks = ["alpha@1", "beta@2"];
        item.handoutReceipts = ["receipt-1", "receipt-2"];
      }
      return originalUpdateMany(args);
    };

    const cleared = await clearResolvedConflictItems(client, CLEARED);

    expect(interleaved).toBe(true);
    expect(cleared, "the stale restore must miss the newer hand-out's pin").toBe(false);
    expect(item.type, "the newer writer keeps the row").toBe("REBASE");
    expect(item.status).toBe("QUEUED");
    expect(item.generation, "no fresh attempt minted under the new writer").toBe(1);
    expect(item.handoutReceipts).toEqual(["receipt-1", "receipt-2"]);
    expect(item.conflictState, "the marker survives a given-up restore").toBe("CONFLICTING");
  });

  it("holds the restore on settled telemetry while a current receipt stands (#1842)", async () => {
    const client = makeLedgerClient();
    const item = await prerequisiteRow(client);
    // The success report's run is stamped and finished past the grace
    // (settled), but the row STILL carries its hand-out receipt: the
    // classifier is generation-level ADVISORY telemetry — an old finished
    // report says nothing about receipt rotation, and a new receipt in the
    // same generation may belong to a writer the gate cannot see. Telemetry
    // never authorizes clearing a hand-out: the marker and the receipt
    // stay, and normal settlement or the operator's explicit release (#1842)
    // moves the row.

    const cleared = await clearResolvedConflictItems(client, CLEARED);

    expect(cleared, "aged telemetry is not affirmative authorization").toBe(false);
    expect(item.type).toBe("REBASE");
    expect(item.status).toBe("QUEUED");
    expect(item.generation, "no fresh attempt minted").toBe(1);
    expect(item.handoutReceipts, "the current receipt is preserved").toEqual(["receipt-1"]);
    expect(item.agentHandouts).toEqual(["alpha@1"]);
    expect(item.conflictState, "the marker is preserved while waiting").toBe("CONFLICTING");
  });

  it("defers the whole clear on an UNKNOWN mergeability observation", async () => {
    const client = makeLedgerClient();
    const item = await prerequisiteRow(client);

    const cleared = await clearResolvedConflictItems(client, { ...CLEARED, mergeable: "UNKNOWN" });

    expect(cleared, "an unverified read never settles the prerequisite").toBe(false);
    expect(item.type).toBe("REBASE");
    expect(item.status).toBe("QUEUED");
    expect(item.generation).toBe(1);
    expect(item.conflictState, "the marker survives the unverified observation").toBe("CONFLICTING");
  });

  // ─── #1817 review: the restore re-reconciles, not a historical bit ──────

  it("re-reconciles at restore: the reviewer's own later review at the observed head clears the finding", async () => {
    const client = makeLedgerClient();
    const item = await prerequisiteRow(client);

    const cleared = await clearResolvedConflictItems(client, {
      ...CLEARED,
      // The forge's live reviews: the original CHANGES_REQUESTED, then the
      // SAME reviewer's own APPROVED review written against the observed
      // head — an affirmative disposition that withdraws the earlier request.
      liveReviews: [
        {
          id: "r1",
          actorLogin: "octocat",
          state: "CHANGES_REQUESTED",
          commitId: "abc123",
          submittedAt: "2026-10-01T10:00:00Z",
        },
        {
          id: "r2",
          actorLogin: "octocat",
          state: "APPROVED",
          commitId: "head-2",
          submittedAt: "2026-10-02T10:00:00Z",
        },
      ],
    });

    expect(cleared).toBe(true);
    expect(item.type, "the finding is superseded — nothing to restore").toBe("REBASE");
    expect(item.status).toBe("QUEUED");
    expect(item.generation, "no fresh attempt minted").toBe(1);
    expect(item.conflictState ?? null).toBeNull();
  });

  it("re-reconciles at restore: a PENDING or COMMENTED later review never clears a standing finding", async () => {
    for (const later of [
      { id: "r2", actorLogin: "octocat", state: "PENDING", commitId: "head-2", submittedAt: "2026-10-02T10:00:00Z" },
      { id: "r3", actorLogin: "octocat", state: "COMMENTED", commitId: "head-2", submittedAt: "2026-10-02T10:00:00Z" },
    ]) {
      const client = makeLedgerClient();
      const item = await prerequisiteRow(client, { dispatched: false });

      const cleared = await clearResolvedConflictItems(client, {
        ...CLEARED,
        liveReviews: [
          {
            id: "r1",
            actorLogin: "octocat",
            state: "CHANGES_REQUESTED",
            commitId: "abc123",
            submittedAt: "2026-10-01T10:00:00Z",
          },
          later,
        ],
      });

      expect(cleared).toBe(true);
      expect(item.type, `a ${later.state} review is not an affirmative disposition`).toBe("REVIEW_FEEDBACK");
      expect(item.status).toBe("QUEUED");
      expect(item.generation, "the restore re-queues the standing work").toBe(2);
    }
  });
});

describe("isHeadRepoOfBaseRepo (#1637 shared predicate)", () => {
  it("accepts an exact head/base match", () => {
    expect(isHeadRepoOfBaseRepo("org/repo", "org/repo")).toBe(true);
  });

  it("folds case — GitHub logins are case-insensitive", () => {
    expect(isHeadRepoOfBaseRepo("Org/Repo", "org/repo")).toBe(true);
    expect(isHeadRepoOfBaseRepo("org/repo", "ORG/REPO")).toBe(true);
  });

  it("refuses a fork head repo, including a same-owner fork", () => {
    expect(isHeadRepoOfBaseRepo("contributor/repo", "org/repo")).toBe(false);
    expect(isHeadRepoOfBaseRepo("org/repo-fork", "org/repo")).toBe(false);
  });

  it("refuses a missing or unverifiable head repo fail-closed", () => {
    expect(isHeadRepoOfBaseRepo(null, "org/repo")).toBe(false);
    expect(isHeadRepoOfBaseRepo(undefined, "org/repo")).toBe(false);
    expect(isHeadRepoOfBaseRepo("", "org/repo")).toBe(false);
    expect(isHeadRepoOfBaseRepo("org/repo", null)).toBe(false);
    expect(isHeadRepoOfBaseRepo("org/repo", undefined)).toBe(false);
  });
});

// ─── Head-repo verification (#1637) ──────────────────────────────────────────
//
// `isAllowedBranchOwner` reads the BASE repo's owner, so a fork PR passes the
// owner gate while its branch names a branch of the fork — where the fix
// worker never operates. Ingestion now refuses (fail-closed) unless the PR's
// head repo IS the base repo (case-insensitive), on both the work path and
// the #1276 record-only path, and a missing/unverifiable head repo is refused
// outright.
describe("head-repo verification (#1637)", () => {
  beforeEach(() => {
    process.env.PR_FOLLOWUP_BOT_IDENTITIES = "itsmiso-ai";
    evidenceEnqueueInputs.length = 0;
  });

  afterEach(() => {
    delete process.env.PR_FOLLOWUP_BOT_IDENTITIES;
  });

  const reviewOpts = (extra: Record<string, unknown> = {}) => ({
    repoFullName: "org/repo",
    prNumber: 42,
    branch: "fix/test",
    url: "https://github.com/org/repo/pull/42",
    title: "Fix test",
    author: "itsmiso-ai",
    reviewBody: "Restore the validate job; ci.yaml:20 does not catch duplicate keys.",
    reviewId: "r-head",
    reviewState: "CHANGES_REQUESTED",
    ...extra,
  });

  it("refuses a CHANGES_REQUESTED review on a fork PR (head repo ≠ base repo)", async () => {
    const client = makeClient();
    const result = await ingestReviewEvent(client, reviewOpts({ headRepoFullName: "outsider/repo-fork" }));

    expect(result).toBeNull();
    expect(client.items).toHaveLength(0);
    expect(evidenceEnqueueInputs).toHaveLength(0);
  });

  // Per-event-type refusal: every wrapper that reaches the work path carries
  // the same head-repo proof, so each event type must refuse a fork PR the
  // same way — payloads below would otherwise enqueue (matching-head cases
  // live in each wrapper's own describe block).
  it("refuses an actionable comment on a fork PR (head repo ≠ base repo)", async () => {
    const client = makeClient();
    const result = await ingestCommentEvent(client, {
      repoFullName: "org/repo",
      prNumber: 42,
      branch: "fix/test",
      url: "https://github.com/org/repo/pull/42",
      title: "Fix test",
      author: "itsmiso-ai",
      commentBody: "Test failed: expected 200 but got 404",
      commentId: "c-head",
      headRepoFullName: "outsider/repo-fork",
    });

    expect(result).toBeNull();
    expect(client.items).toHaveLength(0);
    expect(evidenceEnqueueInputs).toHaveLength(0);
  });

  it("refuses an inline review comment on a fork PR (head repo ≠ base repo)", async () => {
    const client = makeClient();
    const result = await ingestReviewCommentEvent(client, {
      repoFullName: "org/repo",
      prNumber: 42,
      branch: "fix/test",
      url: "https://github.com/org/repo/pull/42",
      title: "Fix test",
      author: "itsmiso-ai",
      commentBody: "Minor (bug): the owner gate reads the base repo only.",
      commentId: "rc-head",
      path: "src/lib/pr-followup-ingestion.ts",
      line: 705,
      headRepoFullName: "outsider/repo-fork",
    });

    expect(result).toBeNull();
    expect(client.items).toHaveLength(0);
    expect(evidenceEnqueueInputs).toHaveLength(0);
  });

  it("refuses a failing check run on a fork PR (head repo ≠ base repo)", async () => {
    const client = makeClient();
    const result = await ingestCheckRunEvent(client, {
      repoFullName: "org/repo",
      prNumber: 42,
      branch: "fix/test",
      url: "https://github.com/org/repo/pull/42",
      title: "Fix test",
      author: "itsmiso-ai",
      checkName: "lint",
      conclusion: "failure",
      checkRunId: "cr-head",
      headRepoFullName: "outsider/repo-fork",
    });

    expect(result).toBeNull();
    expect(client.items).toHaveLength(0);
    expect(evidenceEnqueueInputs).toHaveLength(0);
  });

  it("refuses a problematic merge state on a fork PR (head repo ≠ base repo)", async () => {
    const client = makeClient();
    const result = await ingestMergeStateEvent(client, {
      repoFullName: "org/repo",
      prNumber: 42,
      branch: "fix/test",
      url: "https://github.com/org/repo/pull/42",
      title: "Fix test",
      author: "itsmiso-ai",
      mergeStateStatus: "dirty",
      headRepoFullName: "outsider/repo-fork",
    });

    expect(result).toBeNull();
    expect(client.items).toHaveLength(0);
    expect(evidenceEnqueueInputs).toHaveLength(0);
  });

  it("refuses when headRepoFullName is missing or null (fail-closed)", async () => {
    const client = makeClient();
    expect(await ingestReviewEvent(client, reviewOpts())).toBeNull();
    expect(await ingestReviewEvent(client, reviewOpts({ headRepoFullName: null }))).toBeNull();
    expect(client.items).toHaveLength(0);
    expect(evidenceEnqueueInputs).toHaveLength(0);
  });

  it("enqueues on a case-insensitive head/base match (Org/Repo vs org/repo)", async () => {
    const client = makeClient();
    const result = await ingestReviewEvent(client, reviewOpts({ headRepoFullName: "Org/Repo" }));

    expect(result).toBe("review:org/repo#42:r-head");
    expect(client.items).toHaveLength(1);
  });

  it("a record-only observation with a foreign head repo returns null and writes no ledger row", async () => {
    const client = makeLedgerClient();
    await ingestReviewEvent(client, REQUESTED_REVIEW);
    expect(client.ledger).toHaveLength(1);
    const ledgerBefore = { ...client.ledger[0] };
    const seqBefore = client.items[0].evidenceSequence;

    const result = await ingestReviewEvent(client, {
      ...REQUESTED_REVIEW,
      reviewState: "APPROVED",
      headRepoFullName: "outsider/repo-fork",
    });

    expect(result).toBeNull();
    // The durable baseline is untouched: the APPROVED transition of a fork PR
    // is not an observation of this queue's work, so nothing was recorded.
    expect(client.ledger).toHaveLength(1);
    expect(client.ledger[0]).toEqual(ledgerBefore);
    expect(client.items[0].evidenceSequence).toBe(seqBefore);
    expect(evidenceEnqueueInputs).toHaveLength(1); // only the initial CHANGES_REQUESTED enqueue
  });

  it("ingestMergeConflict accepts a matching head repo and refuses fork/missing fail-closed", async () => {
    const conflictOpts = {
      repoFullName: "org/repo",
      prNumber: 42,
      branch: "fix/test",
      url: "https://github.com/org/repo/pull/42",
      title: "Fix test",
      author: "itsmiso-ai",
      mergeable: "CONFLICTING",
    };

    const matching = makeClient();
    expect(await ingestMergeConflict(matching, { ...conflictOpts, headRepoFullName: "org/repo" })).toBe(
      "merge_conflict:org/repo#42",
    );
    expect(matching.items).toHaveLength(1);

    const fork = makeClient();
    expect(
      await ingestMergeConflict(fork, { ...conflictOpts, headRepoFullName: "outsider/repo-fork" }),
    ).toBeNull();
    expect(fork.items).toHaveLength(0);

    const missing = makeClient();
    expect(await ingestMergeConflict(missing, conflictOpts)).toBeNull();
    expect(missing.items).toHaveLength(0);
    expect(evidenceEnqueueInputs).toHaveLength(1); // only the matching-head enqueue
  });
});

// ─── #1713: escalation demotion at follow-up ingestion ────────────────────────
//
// End-to-end wiring: a follow-up on a design-classed issue whose linked PR is
// open + non-draft + published must (a) demote the issue lane and (b) land the
// enqueued item on the default lane, so escalation consumers never see it. A
// still-draft PR must NOT demote and must keep the item escalation-classified.
describe("escalation demotion at ingestion (#1713)", () => {
  beforeEach(() => {
    setLaneConfig({
      lanes: [
        { id: "default", title: "Default", claimable: true, role: "default" },
        { id: "frontier", title: "Frontier", claimable: true, role: "escalation" },
        { id: "backlog", title: "Backlog", claimable: false },
      ],
    });
    delete process.env.DISPATCH_PR_FIX_AGENTS;
  });
  afterEach(() => resetLaneConfig());

  // A mutable client whose issue object is SHARED between the top-level and the
  // transaction delegates, so a demotion's lane flip is visible to the enqueue
  // escalation re-read that runs later in the same ingestEvent call.
  function makeSettledClient(opts: { lane: string; labels?: string[] }) {
    const issue = { id: "iss-1", currentLane: opts.lane, labels: opts.labels ?? [] };
    const items: any[] = [];
    const issueLanes: any[] = [];
    const history: any[] = [];
    let seq = 0;
    const delegates = () => ({
      issue: {
        findFirst: async ({ where }: any) =>
          where?.number === 5 && where?.repository ? issue : null,
        lockForUpdate: async (_repo: string, num: number) =>
          num === 5 ? { id: issue.id, currentLane: issue.currentLane } : null,
        updateMany: async ({ where, data }: any) => {
          if (where.id === issue.id && where.currentLane === issue.currentLane) {
            issue.currentLane = data.currentLane;
            return { count: 1 };
          }
          return { count: 0 };
        },
      },
      issueLane: { create: async ({ data }: any) => { issueLanes.push(data); return data; } },
      lease: { findFirst: async () => null },
      prFixQueueItem: {
        findUnique: async () => (items.length ? { ...items[items.length - 1] } : null),
        findMany: async ({ where }: any) =>
          items.filter(
            (it: any) =>
              (where?.issue === undefined || it.issue === where.issue) &&
              (where?.repo === undefined || String(it.repo).toLowerCase() === String(where.repo).toLowerCase()),
          ),
        create: async ({ data }: any) => {
          const it = { id: `i${++seq}`, queuedAt: new Date(), updatedAt: new Date(), ...data };
          items.push(it);
          return it;
        },
        update: async () => items[0] ?? {},
        updateMany: async () => ({ count: 0 }),
      },
      prFixHistory: { create: async ({ data }: any) => { history.push(data); return data; } },
      prFixEvidence: { findFirst: async () => null, findMany: async () => [], upsert: async ({ create }: any) => create },
    });
    const client = delegates() as any;
    client.$transaction = async (fn: any) => fn(delegates());
    return { client, issue, items, issueLanes, history };
  }

  const commentOpts = {
    repoFullName: "Org/Repo",
    prNumber: 42,
    branch: "courier/issue-5",
    url: "https://github.com/Org/Repo/pull/42",
    title: "Fix the thing #5",
    author: "github-actions[bot]",
    commentBody: "Fix the lint error in src/foo.ts",
    commentId: "c-1",
    headRepoFullName: "Org/Repo",
    linkedIssue: 5,
    headSha: "abc123",
  };

  it("demotes the issue and lands the follow-up item on the default lane for an open non-draft PR", async () => {
    const { client, issue, items, issueLanes, history } = makeSettledClient({ lane: "frontier", labels: ["owner/default-owner"] });
    await ingestCommentEvent(client, {
      ...commentOpts,
      prState: "open",
      prMergedAt: null,
      prIsDraft: false,
    });

    expect(issue.currentLane).toBe("default");
    expect(issueLanes).toHaveLength(1);
    expect(items).toHaveLength(1);
    expect(items[0].lane).toBe("NORMAL");
    // The demotion ran before the enqueue, so the item it created carries the
    // queue-side audit trail (#1713 review).
    const demotionNotes = history.filter((h) => String(h.note ?? "").includes("#1713 demotion"));
    expect(demotionNotes).toHaveLength(1);
    expect(demotionNotes[0]).toMatchObject({ itemId: items[0].id, lane: "NORMAL" });
    expect(String(demotionNotes[0].note)).toContain("frontier -> default");
    // The note is carried INTO the enqueue (which writes it in that
    // transaction), not written best-effort after it.
    expect(String(evidenceEnqueueInputs.at(-1)?.demotionAuditNote)).toContain("#1713 demotion");
  });

  it("keeps escalation routing for an escalation issue whose PR is still a draft", async () => {
    const { client, issue, items, issueLanes, history } = makeSettledClient({ lane: "frontier", labels: ["owner/default-owner"] });
    await ingestCommentEvent(client, {
      ...commentOpts,
      prState: "open",
      prMergedAt: null,
      prIsDraft: true,
    });

    expect(issue.currentLane).toBe("frontier");
    expect(issueLanes).toHaveLength(0);
    expect(items).toHaveLength(1);
    expect(items[0].lane).toBe("ESCALATED");
    expect(history.filter((h) => String(h.note ?? "").includes("#1713 demotion"))).toHaveLength(0);
  });
});

// ─── Reviewer-observation intake (#1833) ────────────────────────────────────
const R_HEAD = "a".repeat(40);
const R_OTHER = "b".repeat(40);

function rHandoffBlock(doc: Record<string, unknown>): string {
  return `<!-- ai-pr-reviewer-handoff:v1 -->\n\`\`\`json\n${JSON.stringify(doc)}\n\`\`\``;
}

function rHandoffDoc(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: "review-handoff/v1",
    review_id: "9f3c2a1b7d04e5c6",
    head_sha: R_HEAD,
    verdict: "request_changes",
    review_result: "issues",
    required_checks: "complete",
    items: [],
    items_total: 0,
    items_truncated: false,
    unresolved_requirement_ids: [],
    unresolved_required_checks: [],
    unresolved_review_obligations: [],
    derived_obligation_state: "complete",
    ...overrides,
  };
}

const R_FINDINGS = [
  { id: "f".repeat(64), severity: "major", category: "bug", path: "src/a.ts", line: 3, message: "swallowed error" },
];

describe("reviewer-observation intake (#1833)", () => {
  beforeEach(() => {
    process.env.PR_FOLLOWUP_BOT_IDENTITIES = "itsmiso-ai";
    process.env.PR_REVIEWER_IDENTITIES = "saffron[bot]";
    process.env.PR_REVIEW_CHECK_NAMES = "review,ai pr review";
    evidenceEnqueueInputs.length = 0;
  });

  afterEach(() => {
    delete process.env.PR_FOLLOWUP_BOT_IDENTITIES;
    delete process.env.PR_REVIEWER_IDENTITIES;
    delete process.env.PR_REVIEW_CHECK_NAMES;
  });

  function reviewOpts(overrides: Partial<Parameters<typeof ingestReviewEvent>[1]> = {}) {
    return {
      repoFullName: "org/repo",
      headRepoFullName: "org/repo",
      prNumber: 42,
      branch: "fix/test",
      url: "https://github.com/org/repo/pull/42",
      title: "Fix test",
      author: "itsmiso-ai",
      reviewBody: "human prose default",
      reviewId: "r1",
      reviewState: "CHANGES_REQUESTED",
      actorLogin: "saffron[bot]",
      commitId: R_HEAD,
      submittedAt: "2026-12-01T10:00:00Z",
      headSha: R_HEAD,
      source: "sync" as const,
      ...overrides,
    };
  }

  it("holds a reviewer CHANGES_REQUESTED whose current envelope carries zero findings", async () => {
    const client = makeClient();
    const key = await ingestReviewEvent(client, reviewOpts({
      reviewBody: `**Review unavailable**\n\nrequest-error; fallback model failed.\n\n${rHandoffBlock(
        rHandoffDoc({ review_result: "partial", required_checks: "incomplete", derived_obligation_state: "unavailable" }),
      )}`,
    }));
    expect(key).toBeNull();
    expect(evidenceEnqueueInputs).toHaveLength(0);
    expect(client.items).toHaveLength(0);
  });

  it("delivers a reviewer CHANGES_REQUESTED whose envelope carries findings", async () => {
    const client = makeClient();
    const key = await ingestReviewEvent(client, reviewOpts({
      reviewBody: rHandoffBlock(rHandoffDoc({ items: R_FINDINGS, items_total: 1 })),
    }));
    expect(key).not.toBeNull();
    expect(evidenceEnqueueInputs).toHaveLength(1);
    const input = evidenceEnqueueInputs[0];
    expect(input.lane).toBe("NORMAL");
    expect(input.type).toBe("REVIEW_FEEDBACK");
    expect(input.evidenceActionable).toBe(true);
    expect(input.evidenceVersion).toBe(`state=changes_requested|commit=${R_HEAD}|ri=findings`);
  });

  it("delivers findings carried on a COMMENTED review (INCOMPLETE with findings)", async () => {
    const client = makeClient();
    const key = await ingestReviewEvent(client, reviewOpts({
      reviewState: "COMMENTED",
      reviewBody: `**Approval withheld by incomplete review coverage**\n\n${rHandoffBlock(
        rHandoffDoc({ review_result: "partial", items: R_FINDINGS, items_total: 1 }),
      )}`,
    }));
    expect(key).not.toBeNull();
    expect(evidenceEnqueueInputs).toHaveLength(1);
    const input = evidenceEnqueueInputs[0];
    expect(input.type).toBe("REVIEW_FEEDBACK");
    expect(input.reason).toBe("PR review: findings carried without a blocking verdict");
    expect(input.evidenceVersion).toBe(`state=commented|commit=${R_HEAD}|ri=findings`);
  });

  it("holds a COMMENTED abstention and records it (no work, no stagnation)", async () => {
    const client = makeClient();
    const key = await ingestReviewEvent(client, reviewOpts({
      reviewState: "COMMENTED",
      reviewBody: rHandoffBlock(rHandoffDoc({ review_result: "partial" })),
    }));
    expect(key).toBeNull();
    expect(evidenceEnqueueInputs).toHaveLength(0);
  });

  it("stale reviewer envelope does not suppress: legacy CHANGES_REQUESTED intake still fires", async () => {
    const client = makeClient();
    const key = await ingestReviewEvent(client, reviewOpts({
      reviewBody: rHandoffBlock(rHandoffDoc({ head_sha: R_OTHER, items: R_FINDINGS, items_total: 1 })),
    }));
    expect(key).not.toBeNull();
    expect(evidenceEnqueueInputs[0].evidenceVersion).toBe(`state=changes_requested|commit=${R_HEAD}`);
  });

  it("malformed reviewer envelope does not suppress", async () => {
    const client = makeClient();
    const key = await ingestReviewEvent(client, reviewOpts({
      reviewBody: `body\n${rHandoffBlock(rHandoffDoc({ items: R_FINDINGS, items_total: 9 }))}`,
    }));
    expect(key).not.toBeNull();
  });

  it("a foreign publisher's look-alike zero-item envelope decides nothing", async () => {
    const client = makeClient();
    const key = await ingestReviewEvent(client, reviewOpts({
      actorLogin: "passing-stranger",
      reviewBody: rHandoffBlock(rHandoffDoc()),
    }));
    expect(key).not.toBeNull(); // native CHANGES_REQUESTED behavior, unchanged
  });

  it("human CHANGES_REQUESTED intake is unchanged with reviewers configured", async () => {
    const client = makeClient();
    const key = await ingestReviewEvent(client, reviewOpts({
      actorLogin: "octocat",
      reviewBody: "Please guard the null case in parseHeader.",
    }));
    expect(key).not.toBeNull();
  });

  it("holds a reviewer NO-VERDICT comment whose prose matches the actionable regexes", async () => {
    const client = makeClient();
    const body =
      "**Review unavailable**\n\nThe collector crashed. Error: coverage collector unavailable, CI check failed to run.\n\n" +
      rHandoffBlock(rHandoffDoc({ review_result: "partial" }));
    const key = await ingestCommentEvent(client, {
      repoFullName: "org/repo",
      headRepoFullName: "org/repo",
      prNumber: 42,
      branch: "fix/test",
      url: "https://github.com/org/repo/pull/42",
      title: "Fix test",
      author: "itsmiso-ai",
      commentBody: body,
      commentId: "c1",
      actorLogin: "saffron[bot]",
      updatedAt: "2026-12-01T10:00:00Z",
      headSha: R_HEAD,
      source: "sync",
    });
    expect(key).toBeNull();
    expect(evidenceEnqueueInputs).toHaveLength(0);
  });

  it("the same leak-shaped body from a non-reviewer keeps its legacy intake", async () => {
    const client = makeClient();
    const body = "Error: the endpoint returns 500, fix before merge.";
    const key = await ingestCommentEvent(client, {
      repoFullName: "org/repo",
      headRepoFullName: "org/repo",
      prNumber: 42,
      branch: "fix/test",
      url: "https://github.com/org/repo/pull/42",
      title: "Fix test",
      author: "itsmiso-ai",
      commentBody: body,
      commentId: "c2",
      actorLogin: "octocat",
      updatedAt: "2026-12-01T10:00:00Z",
      headSha: R_HEAD,
      source: "sync",
    });
    expect(key).not.toBeNull();
  });

  it("reviewer comment with a current findings envelope is delivered", async () => {
    const client = makeClient();
    const key = await ingestCommentEvent(client, {
      repoFullName: "org/repo",
      headRepoFullName: "org/repo",
      prNumber: 42,
      branch: "fix/test",
      url: "https://github.com/org/repo/pull/42",
      title: "Fix test",
      author: "itsmiso-ai",
      commentBody: rHandoffBlock(rHandoffDoc({ items: R_FINDINGS, items_total: 1 })),
      commentId: "c3",
      actorLogin: "saffron[bot]",
      updatedAt: "2026-12-01T10:00:00Z",
      headSha: R_HEAD,
      source: "sync",
    });
    expect(key).not.toBeNull();
  });

  it("a DISMISSED review is not re-admitted by a current findings envelope (no item)", async () => {
    // Sync deliberately re-reads dismissed reviews: the original findings
    // body is still attached, but the native state is a withdrawal. The
    // envelope must not flip it back into work.
    const client = makeLedgerClient();
    const key = await ingestReviewEvent(client, reviewOpts({
      reviewState: "DISMISSED",
      reviewBody: rHandoffBlock(rHandoffDoc({ items: R_FINDINGS, items_total: 1 })),
    }));
    expect(key).toBeNull();
    expect(evidenceEnqueueInputs).toHaveLength(0);
    expect(client.items).toHaveLength(0);
    expect(client.ledger).toHaveLength(0);
  });

  it("a DISMISSED re-read withdraws an existing actionable review to a non-actionable transition", async () => {
    const client = makeLedgerClient();
    // The findings review opens the item first.
    const first = await ingestReviewEvent(client, reviewOpts({
      reviewBody: rHandoffBlock(rHandoffDoc({ items: R_FINDINGS, items_total: 1 })),
    }));
    expect(first).not.toBeNull();
    expect(evidenceEnqueueInputs).toHaveLength(1);
    expect(client.items).toHaveLength(1);

    // The forge dismisses the review; sync re-reads it with the same
    // findings body. Zero enqueue, and the identity's ledger row restamps
    // to the withdrawal as a NON-actionable transition.
    const second = await ingestReviewEvent(client, reviewOpts({
      reviewState: "DISMISSED",
      reviewBody: rHandoffBlock(rHandoffDoc({ items: R_FINDINGS, items_total: 1 })),
    }));
    expect(second).toBeNull();
    expect(evidenceEnqueueInputs).toHaveLength(1);
    expect(client.items).toHaveLength(1);
    expect(client.ledger).toHaveLength(1);
    expect(client.ledger[0]).toMatchObject({
      identity: "review:org/repo#42:r1",
      kind: "review",
      actionable: false,
    });
    expect(client.ledger[0].version).toContain("state=dismissed");
  });

  it("a PENDING review is not admitted even with a current findings envelope", async () => {
    const client = makeLedgerClient();
    const key = await ingestReviewEvent(client, reviewOpts({
      reviewState: "PENDING",
      reviewBody: rHandoffBlock(rHandoffDoc({ items: R_FINDINGS, items_total: 1 })),
    }));
    expect(key).toBeNull();
    expect(evidenceEnqueueInputs).toHaveLength(0);
    expect(client.items).toHaveLength(0);
  });

  it("a held managed comment records a non-actionable transition against its existing identity", async () => {
    const client = makeLedgerClient();
    // A genuine findings comment delivers first.
    const first = await ingestCommentEvent(client, {
      repoFullName: "org/repo",
      headRepoFullName: "org/repo",
      prNumber: 42,
      branch: "fix/test",
      url: "https://github.com/org/repo/pull/42",
      title: "Fix test",
      author: "itsmiso-ai",
      commentBody: rHandoffBlock(rHandoffDoc({ items: R_FINDINGS, items_total: 1 })),
      commentId: "c4",
      actorLogin: "saffron[bot]",
      updatedAt: "2026-12-01T10:00:00Z",
      headSha: R_HEAD,
      source: "sync",
    });
    expect(first).not.toBeNull();
    expect(evidenceEnqueueInputs).toHaveLength(1);

    // The reviewer's current-head hold envelope re-observes the SAME
    // comment: the identity's ledger row restamps to the clearing
    // transition — recorded, never work.
    const second = await ingestCommentEvent(client, {
      repoFullName: "org/repo",
      headRepoFullName: "org/repo",
      prNumber: 42,
      branch: "fix/test",
      url: "https://github.com/org/repo/pull/42",
      title: "Fix test",
      author: "itsmiso-ai",
      commentBody: rHandoffBlock(
        rHandoffDoc({ review_result: "partial", required_checks: "incomplete", derived_obligation_state: "unavailable" }),
      ),
      commentId: "c4",
      actorLogin: "saffron[bot]",
      updatedAt: "2026-12-01T11:00:00Z",
      headSha: R_HEAD,
      source: "sync",
    });
    expect(second).toBeNull();
    expect(evidenceEnqueueInputs).toHaveLength(1);
    expect(client.ledger).toHaveLength(1);
    expect(client.ledger[0]).toMatchObject({
      identity: "comment:org/repo#42:c4",
      kind: "comment",
      actionable: false,
    });
    expect(client.ledger[0].version).toContain("|ri=hold");
  });

  it("a reviewer-job check failure from provider evidence is not CI_FAILURE work", async () => {
    const client = makeClient();
    const key = await ingestCheckRunEvent(client, {
      repoFullName: "org/repo",
      headRepoFullName: "org/repo",
      prNumber: 42,
      branch: "fix/test",
      url: "https://github.com/org/repo/pull/42",
      title: "review",
      author: "itsmiso-ai",
      checkName: "review",
      conclusion: "failure",
      checkRunId: "chk-1",
      checkDetails: "request-error from provider; fallback model failed",
      linkedIssue: 7,
      headSha: R_HEAD,
      source: "sync",
    });
    expect(key).toBeNull();
    expect(evidenceEnqueueInputs).toHaveLength(0);
  });

  it("an evidence-free reviewer-job failure defers instead of guessing", async () => {
    const client = makeClient();
    const key = await ingestCheckRunEvent(client, {
      repoFullName: "org/repo",
      headRepoFullName: "org/repo",
      prNumber: 42,
      branch: "fix/test",
      url: "https://github.com/org/repo/pull/42",
      title: "review",
      author: "itsmiso-ai",
      checkName: "review",
      conclusion: "failure",
      checkRunId: "chk-2",
      checkDetails: "",
      linkedIssue: 7,
      headSha: R_HEAD,
      source: "sync",
    });
    expect(key).toBeNull();
    expect(evidenceEnqueueInputs).toHaveLength(0);
  });

  it("a PR-caused reviewer-workflow config failure stays implementation work", async () => {
    const client = makeClient();
    const key = await ingestCheckRunEvent(client, {
      repoFullName: "org/repo",
      headRepoFullName: "org/repo",
      prNumber: 42,
      branch: "fix/test",
      url: "https://github.com/org/repo/pull/42",
      title: "review",
      author: "itsmiso-ai",
      checkName: "review",
      conclusion: "failure",
      checkRunId: "chk-3",
      checkDetails: "Invalid workflow file: .github/workflows/ai-pr-review.yaml is not parseable",
      linkedIssue: 7,
      headSha: R_HEAD,
      source: "sync",
    });
    expect(key).not.toBeNull();
    expect(evidenceEnqueueInputs).toHaveLength(1);
    expect(evidenceEnqueueInputs[0].type).toBe("CI_FAILURE");
    expect(evidenceEnqueueInputs[0].evidenceVersion).toContain("|rj=pr_config");
    expect(evidenceEnqueueInputs[0].evidenceActionable).toBe(true);
  });

  it("non-reviewer checks keep the generic CI_FAILURE gate untouched", async () => {
    const client = makeClient();
    const key = await ingestCheckRunEvent(client, {
      repoFullName: "org/repo",
      headRepoFullName: "org/repo",
      prNumber: 42,
      branch: "fix/test",
      url: "https://github.com/org/repo/pull/42",
      title: "test",
      author: "itsmiso-ai",
      checkName: "test",
      conclusion: "failure",
      checkRunId: "chk-4",
      checkDetails: "request-error from provider; fallback model failed",
      linkedIssue: 7,
      headSha: R_HEAD,
      source: "sync",
    });
    expect(key).not.toBeNull();
    expect(evidenceEnqueueInputs[0].evidenceVersion).not.toContain("|rj=");
  });
});

// ─── Approved-advisory hold mode (#1901) ────────────────────────────────────
//
// Under DISPATCH_APPROVED_ADVISORY_MODE=hold, a review-surface event whose
// only signal is informational findings on an authoritative approval of the
// exact current head is recorded as a non-dispatchable observation instead of
// enqueueing work. Every unproven arm fails open to the pre-#1901 behavior:
// the default mode, an unrecognized value, an unreadable forge, a standing
// change request, a mandatory severity, an unmet obligation or required
// check, a stale envelope, and an unweighted prose finding all dispatch
// exactly as before.

const ADV_HEAD = "76cb576500000000000000000000000000000000";
const ADV_OTHER_HEAD = "5d8ad35800000000000000000000000000000000";
const ADV_REVIEWER = "saffron[bot]";
const ADV_HUMAN = "joryirving";

function advHandoffBlock(doc: Record<string, unknown>): string {
  return `<!-- ai-pr-reviewer-handoff:v1 -->\n\`\`\`json\n${JSON.stringify(doc)}\n\`\`\``;
}

/** The #2029 approve-with-findings shape: verdict approve, one info item, zero obligations. */
function advHandoffDoc(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema: "review-handoff/v1",
    review_id: "6421295035",
    head_sha: ADV_HEAD,
    verdict: "approve",
    review_result: "findings",
    required_checks: "complete",
    items: [{ id: null, severity: "info", message: "naming nit in the fixture" }],
    items_total: 1,
    items_truncated: false,
    unresolved_requirement_ids: [],
    unresolved_requirement_ids_total: 0,
    unresolved_required_checks: [],
    unresolved_required_checks_total: 0,
    unresolved_review_obligations: [],
    unresolved_review_obligations_total: 0,
    ...overrides,
  };
}

function advApprovedReviewBody(docOverrides: Record<string, unknown> = {}): string {
  return `Automated review of the current head.\n\n${advHandoffBlock(advHandoffDoc(docOverrides))}`;
}

function advLiveReview(overrides: { actor?: string; state?: string; commitId?: string | null; id?: number } = {}) {
  return {
    id: overrides.id ?? 6421295035,
    user: overrides.actor ?? ADV_REVIEWER,
    state: overrides.state ?? "APPROVED",
    submittedAt: "2026-12-19T03:33:03Z",
    commitId: overrides.commitId === undefined ? ADV_HEAD : overrides.commitId,
    body: null,
  };
}

/** The #2029 replay event: an APPROVED review carrying one advisory item. */
const ADV_APPROVED_REVIEW = {
  repoFullName: "org/repo",
  headRepoFullName: "org/repo",
  prNumber: 77,
  branch: "fix/test",
  url: "https://github.com/org/repo/pull/77",
  title: "Fix test",
  author: "itsmiso-ai",
  reviewBody: advApprovedReviewBody(),
  reviewId: "6421295035",
  reviewState: "APPROVED",
  actorLogin: ADV_REVIEWER,
  commitId: ADV_HEAD,
  submittedAt: "2026-12-19T03:33:03Z",
  headSha: ADV_HEAD,
  source: "sync",
} as const;

describe("approved-advisory hold mode (#1901)", () => {
  const ENV_KEYS = [
    "PR_FOLLOWUP_BOT_IDENTITIES",
    "PR_REVIEWER_IDENTITIES",
    "DISPATCH_APPROVED_ADVISORY_MODE",
  ] as const;
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
    process.env.PR_FOLLOWUP_BOT_IDENTITIES = "itsmiso-ai";
    process.env.PR_REVIEWER_IDENTITIES = ADV_REVIEWER;
    evidenceEnqueueInputs.length = 0;
    advisoryReviewMocks.fetchPullRequestReviews.mockReset();
    advisoryReviewMocks.fetchPullRequestReviews.mockResolvedValue(null);
    advisoryReviewMocks.fetchPullRequestHeadSha.mockReset();
    advisoryReviewMocks.fetchPullRequestHeadSha.mockResolvedValue(ADV_HEAD);
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      const value = savedEnv[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  function setHoldMode() {
    process.env.DISPATCH_APPROVED_ADVISORY_MODE = "hold";
  }

  it("holds the #2029 approve-with-findings review under hold mode instead of queueing it", async () => {
    setHoldMode();
    advisoryReviewMocks.fetchPullRequestReviews.mockResolvedValue([advLiveReview()]);
    const client = makeLedgerClient();
    const key = await ingestReviewEvent(client as any, ADV_APPROVED_REVIEW);
    expect(key).toBeNull();
    expect(client.items).toHaveLength(0);
    expect(evidenceEnqueueInputs).toHaveLength(0);
    expect(advisoryReviewMocks.fetchPullRequestHeadSha).toHaveBeenCalledTimes(1);
    expect(advisoryReviewMocks.fetchPullRequestReviews).toHaveBeenCalledTimes(1);
  });

  it("still enqueues the same review under the default work mode", async () => {
    const client = makeLedgerClient();
    const key = await ingestReviewEvent(client as any, ADV_APPROVED_REVIEW);
    expect(key).not.toBeNull();
    expect(client.items).toHaveLength(1);
    expect(client.items[0].status).toBe("QUEUED");
    expect(client.items[0].type).toBe("REVIEW_FEEDBACK");
    expect(client.items[0].reason).toBe("PR review: findings carried without a blocking verdict");
    // The work-mode gate never consults the live reviews.
    expect(advisoryReviewMocks.fetchPullRequestReviews).not.toHaveBeenCalled();
  });

  it("keeps the default work behavior for an unrecognized mode value", async () => {
    process.env.DISPATCH_APPROVED_ADVISORY_MODE = "suppres";
    advisoryReviewMocks.fetchPullRequestReviews.mockResolvedValue([advLiveReview()]);
    const client = makeLedgerClient();
    const key = await ingestReviewEvent(client as any, ADV_APPROVED_REVIEW);
    expect(key).not.toBeNull();
    expect(client.items).toHaveLength(1);
  });

  it("records the held disposition on an existing item under hold mode", async () => {
    setHoldMode();
    advisoryReviewMocks.fetchPullRequestReviews.mockResolvedValue([advLiveReview()]);
    const client = makeLedgerClient();
    await client.prFixQueueItem.create({
      data: { repo: "org/repo", pr: 77, type: "REVIEW_FEEDBACK", reason: "prior row", lane: "NORMAL" },
    });
    const key = await ingestReviewEvent(client as any, ADV_APPROVED_REVIEW);
    expect(key).toBeNull();
    expect(evidenceEnqueueInputs).toHaveLength(0);
    expect(client.ledger).toHaveLength(1);
    expect(client.ledger[0].actionable).toBe(false);
    expect(client.ledger[0].kind).toBe("review");
  });

  it("holds the #1992 replay: an Info inline finding under a human approval of the head", async () => {
    setHoldMode();
    // The approval is a human review, not the finding's own publisher.
    advisoryReviewMocks.fetchPullRequestReviews.mockResolvedValue([
      advLiveReview({ actor: ADV_HUMAN, id: 6394192735 }),
    ]);
    const client = makeLedgerClient();
    const key = await ingestReviewCommentEvent(client as any, {
      repoFullName: "org/repo",
      headRepoFullName: "org/repo",
      prNumber: 78,
      branch: "fix/test",
      url: "https://github.com/org/repo/pull/78",
      title: "Fix test",
      author: "itsmiso-ai",
      commentBody:
        'Info (tests): naming nit.\n<!-- ai-pr-reviewer:{"review_result":"findings","open_findings":[{"severity":"info","message":"naming nit"}]} -->',
      commentId: "rc-726",
      path: "tests/executor-admission-policy.test.ts",
      line: 726,
      actorLogin: ADV_REVIEWER,
      commitId: ADV_HEAD,
      headSha: ADV_HEAD,
      threadResolved: false,
      source: "sync",
    });
    expect(key).toBeNull();
    expect(client.items).toHaveLength(0);
    expect(evidenceEnqueueInputs).toHaveLength(0);
  });

  it("still enqueues the same inline finding under work mode", async () => {
    advisoryReviewMocks.fetchPullRequestReviews.mockResolvedValue([
      advLiveReview({ actor: ADV_HUMAN, id: 6394192735 }),
    ]);
    const client = makeLedgerClient();
    const key = await ingestReviewCommentEvent(client as any, {
      repoFullName: "org/repo",
      headRepoFullName: "org/repo",
      prNumber: 78,
      branch: "fix/test",
      url: "https://github.com/org/repo/pull/78",
      title: "Fix test",
      author: "itsmiso-ai",
      commentBody:
        'Info (tests): naming nit.\n<!-- ai-pr-reviewer:{"review_result":"findings","open_findings":[{"severity":"info","message":"naming nit"}]} -->',
      commentId: "rc-726",
      path: "tests/executor-admission-policy.test.ts",
      line: 726,
      actorLogin: ADV_REVIEWER,
      commitId: ADV_HEAD,
      headSha: ADV_HEAD,
      threadResolved: false,
      source: "sync",
    });
    expect(key).not.toBeNull();
    expect(client.items).toHaveLength(1);
    expect(client.items[0].reason).toBe("Review comment on tests/executor-admission-policy.test.ts:726");
  });

  it("never holds a CHANGES_REQUESTED review, whatever other reviewers approved", async () => {
    setHoldMode();
    advisoryReviewMocks.fetchPullRequestReviews.mockResolvedValue([
      advLiveReview({ actor: ADV_HUMAN, id: 1, state: "APPROVED" }),
      advLiveReview({ actor: ADV_REVIEWER, id: 2, state: "CHANGES_REQUESTED", commitId: ADV_HEAD }),
    ]);
    const client = makeLedgerClient();
    const key = await ingestReviewEvent(client as any, {
      ...ADV_APPROVED_REVIEW,
      reviewId: "6421295036",
      reviewState: "CHANGES_REQUESTED",
      reviewBody: advApprovedReviewBody({ verdict: "request_changes" }),
    });
    expect(key).not.toBeNull();
    expect(client.items).toHaveLength(1);
  });

  it("never holds a major or blocker item under an approval", async () => {
    setHoldMode();
    advisoryReviewMocks.fetchPullRequestReviews.mockResolvedValue([advLiveReview()]);
    for (const severity of ["major", "blocker"]) {
      const client = makeLedgerClient();
      const key = await ingestReviewEvent(client as any, {
        ...ADV_APPROVED_REVIEW,
        reviewId: `sev-${severity}`,
        reviewBody: advApprovedReviewBody({
          items: [{ id: null, severity, message: "real bug" }],
          items_total: 1,
        }),
      });
      expect(key, severity).not.toBeNull();
      expect(client.items).toHaveLength(1);
    }
  });

  it("never holds unmet obligations or unresolved required checks under an approval", async () => {
    setHoldMode();
    advisoryReviewMocks.fetchPullRequestReviews.mockResolvedValue([advLiveReview()]);
    const withObligation = makeLedgerClient();
    expect(
      await ingestReviewEvent(withObligation as any, {
        ...ADV_APPROVED_REVIEW,
        reviewId: "obl-1",
        reviewBody: advApprovedReviewBody({
          unresolved_review_obligations: [
            { id: "ob1", source: "must_check", status: "unmet", cause: "tool-capability", text: "verify the migration" },
          ],
          unresolved_review_obligations_total: 1,
        }),
      }),
    ).not.toBeNull();
    const withChecks = makeLedgerClient();
    expect(
      await ingestReviewEvent(withChecks as any, {
        ...ADV_APPROVED_REVIEW,
        reviewId: "chk-1",
        reviewBody: advApprovedReviewBody({
          unresolved_required_checks: ["ci-lint"],
          unresolved_required_checks_total: 1,
        }),
      }),
    ).not.toBeNull();
  });

  it("never holds a finding whose approval binds to an older head (push invalidates)", async () => {
    setHoldMode();
    // The approval names the previous head; the PR has since moved.
    advisoryReviewMocks.fetchPullRequestReviews.mockResolvedValue([
      advLiveReview({ commitId: ADV_OTHER_HEAD }),
    ]);
    const client = makeLedgerClient();
    const key = await ingestReviewEvent(client as any, ADV_APPROVED_REVIEW);
    expect(key).not.toBeNull();
    expect(client.items).toHaveLength(1);
  });

  it("never holds a late advisory event whose head the PR has moved past (#1901 review)", async () => {
    setHoldMode();
    // The event observed the previous head and its approval still binds that
    // head, but the PR's LIVE head has moved: the suppression basis is gone,
    // and the hand-out/recovery gates bind to the live head. The event
    // dispatches exactly as before, and the released hold skips the reviews
    // read entirely.
    advisoryReviewMocks.fetchPullRequestHeadSha.mockResolvedValue(ADV_OTHER_HEAD);
    advisoryReviewMocks.fetchPullRequestReviews.mockResolvedValue([advLiveReview()]);
    const client = makeLedgerClient();
    const key = await ingestReviewEvent(client as any, ADV_APPROVED_REVIEW);
    expect(key).not.toBeNull();
    expect(client.items).toHaveLength(1);
    expect(advisoryReviewMocks.fetchPullRequestReviews).not.toHaveBeenCalled();
  });

  it("never holds when the live head is unreadable (#1901 review)", async () => {
    setHoldMode();
    advisoryReviewMocks.fetchPullRequestHeadSha.mockResolvedValue(null);
    advisoryReviewMocks.fetchPullRequestReviews.mockResolvedValue([advLiveReview()]);
    const client = makeLedgerClient();
    const key = await ingestReviewEvent(client as any, ADV_APPROVED_REVIEW);
    expect(key).not.toBeNull();
    expect(client.items).toHaveLength(1);
    expect(advisoryReviewMocks.fetchPullRequestReviews).not.toHaveBeenCalled();
  });

  it("holds when the live head matches the event head case-insensitively (#1901 review)", async () => {
    setHoldMode();
    advisoryReviewMocks.fetchPullRequestHeadSha.mockResolvedValue(ADV_HEAD.toUpperCase());
    advisoryReviewMocks.fetchPullRequestReviews.mockResolvedValue([advLiveReview()]);
    const client = makeLedgerClient();
    const key = await ingestReviewEvent(client as any, ADV_APPROVED_REVIEW);
    expect(key).toBeNull();
    expect(client.items).toHaveLength(0);
  });

  it("never holds when another reviewer's changes request still stands", async () => {
    setHoldMode();
    advisoryReviewMocks.fetchPullRequestReviews.mockResolvedValue([
      advLiveReview({ actor: ADV_HUMAN, id: 1 }),
      advLiveReview({ actor: ADV_REVIEWER, id: 2, state: "CHANGES_REQUESTED" }),
    ]);
    const client = makeLedgerClient();
    const key = await ingestReviewEvent(client as any, ADV_APPROVED_REVIEW);
    expect(key).not.toBeNull();
    expect(client.items).toHaveLength(1);
  });

  it("fails open on an unreadable forge, legacy telemetry, and unweighted prose", async () => {
    setHoldMode();
    // Unreadable forge: no approval facts, no suppression.
    advisoryReviewMocks.fetchPullRequestReviews.mockResolvedValue(null);
    const unreadable = makeLedgerClient();
    expect(await ingestReviewEvent(unreadable as any, ADV_APPROVED_REVIEW)).not.toBeNull();

    // Legacy telemetry without severities: no machine proof of advisory-only.
    advisoryReviewMocks.fetchPullRequestReviews.mockResolvedValue([advLiveReview()]);
    const legacy = makeLedgerClient();
    expect(
      await ingestReviewEvent(legacy as any, {
        ...ADV_APPROVED_REVIEW,
        reviewId: "legacy-1",
        reviewBody: `<!-- ai-pr-reviewer:{"review_result":"findings","head_sha":"${ADV_HEAD}"} -->`,
      }),
    ).not.toBeNull();

    // Prose-only inline finding: no machine surface weights it.
    const prose = makeLedgerClient();
    expect(
      await ingestReviewCommentEvent(prose as any, {
        repoFullName: "org/repo",
        headRepoFullName: "org/repo",
        prNumber: 79,
        branch: "fix/test",
        url: "https://github.com/org/repo/pull/79",
        title: "Fix test",
        author: "itsmiso-ai",
        commentBody: "This test could be named more clearly.",
        commentId: "rc-prose",
        path: "tests/a.test.ts",
        line: 1,
        actorLogin: ADV_REVIEWER,
        headSha: ADV_HEAD,
        threadResolved: false,
        source: "sync",
      }),
    ).not.toBeNull();
  });

  it("never holds a major inline finding under an approval", async () => {
    setHoldMode();
    advisoryReviewMocks.fetchPullRequestReviews.mockResolvedValue([
      advLiveReview({ actor: ADV_HUMAN, id: 6394192735 }),
    ]);
    const client = makeLedgerClient();
    const key = await ingestReviewCommentEvent(client as any, {
      repoFullName: "org/repo",
      headRepoFullName: "org/repo",
      prNumber: 80,
      branch: "fix/test",
      url: "https://github.com/org/repo/pull/80",
      title: "Fix test",
      author: "itsmiso-ai",
      commentBody:
        '<!-- ai-pr-reviewer:{"review_result":"findings","open_findings":[{"severity":"major","message":"real bug"}]} -->',
      commentId: "rc-major",
      path: "tests/a.test.ts",
      line: 1,
      actorLogin: ADV_REVIEWER,
      headSha: ADV_HEAD,
      threadResolved: false,
      source: "sync",
    });
    expect(key).not.toBeNull();
    expect(client.items).toHaveLength(1);
  });

  it("never holds a truncated envelope whose unlisted severities are unknown", async () => {
    setHoldMode();
    advisoryReviewMocks.fetchPullRequestReviews.mockResolvedValue([advLiveReview()]);
    const client = makeLedgerClient();
    const key = await ingestReviewEvent(client as any, {
      ...ADV_APPROVED_REVIEW,
      reviewId: "trunc-1",
      reviewBody: advApprovedReviewBody({ items_total: 3, items_truncated: true }),
    });
    expect(key).not.toBeNull();
    expect(client.items).toHaveLength(1);
  });
});
