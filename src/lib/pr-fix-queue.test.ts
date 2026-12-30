import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";
import { createLinkedPrFixItem, enqueuePrFixItem, hasInFlightRebaseHandout, withRebaseLaneAdmission, withHandoutLaneExclusivityFence, linkedIssueEscalationClassified, REBASE_LANE_ADVISORY_LOCK_KEY, normalizeQueueRepo, listQueuedPrFixItems, markPrFixItem, toAgentQueuePrFixItem, reconcileStalePrFixItems, requeuePrFixItem, buildPrFixBlockedContext, parseMarkPrFixInput, parseEnqueuePrFixInput, resolvePrFixFromAgentReport, ackPrFixHandout, parseAckPrFixHandoutInput, reclaimStalePrFixHandouts, prFixHandoutTimeoutMs, maxPrFixReclaims, prFixAckLivenessMs, DEFAULT_PR_FIX_ACK_LIVENESS_MS, agentAlreadyHanded, isRebaseLaneAgent, parseRebaseAgentPool, parseRebaseDualRoleAgentPool, enforcePrFixHandoutLaneExclusivity, DEFAULT_PR_FIX_HANDOUT_TIMEOUT_MS, DEFAULT_PR_FIX_MAX_RECLAIMS, PrFixQueueClient, type MarkPrFixResult } from "./pr-fix-queue";

function mutatedItem(result: MarkPrFixResult): any {
  if (!result.mutated) throw new Error(`expected mutation, got ${result.reason}`);
  return result.item;
}

const { surfacingMocks, githubPrsMocks } = vi.hoisted(() => ({
  surfacingMocks: {
    surfacePrFixBlocked: vi.fn().mockResolvedValue({ labelApplied: true, commentPosted: true, errors: [] }),
    surfacePrFixParked: vi.fn().mockResolvedValue({ commentPosted: true, commentUpdated: false, skippedTerminal: false, errors: [] }),
    surfacePrFixRequeued: vi.fn().mockResolvedValue({ labelRemoved: true, commentUpdated: true, errors: [] }),
    surfacePrFixUnblocked: vi.fn().mockResolvedValue({ labelRemoved: true, commentUpdated: true, errors: [] }),
    extractUrlsFromText: vi.fn((text: string) => {
      const passed = text.matchAll(/https:\/\/[^\s"'<>]+/g);
      return Array.from(passed).map((m) => m[0]);
    }),
  },
  githubPrsMocks: {
    fetchPullRequestMergeState: vi.fn(async (_repo: string, _pr: number): Promise<{ mergeableState: string | null; mergeable: boolean | null }> => ({ mergeableState: null, mergeable: null })),
    fetchPullRequestHeadSha: vi.fn(async (_repo: string, _pr: number): Promise<string | null> => null),
    fetchPullRequestState: vi.fn(async (_repo: string, _pr: number): Promise<{ state: string | null; mergedAt: string | null }> => ({ state: null, mergedAt: null })),
    // #1871: the authoritative review-wait read. Default null (unreadable)
    // keeps every pre-#1871 test on the legacy #1119 actionability. `reviews`
    // carries the live reviews the approval fact was derived from; the wait
    // proof consumes a recorded review entry only when its owner superseded it
    // at the candidate head, so an entry-consuming test must supply them.
    reviewWaitState: {
      current: null as null | {
        headSha: string;
        approvalAtHead: boolean | null;
        checkStatus: "green" | "failing" | "unknown";
        reviews?: Array<{
          id: number | null;
          user: string | null;
          state: string | null;
          submittedAt: string | null;
          commitId: string | null;
          body: string | null;
        }> | null;
      },
    },
    fetchPullRequestReviewWaitState: vi.fn(async (): Promise<any> => githubPrsMocks.reviewWaitState.current),
    fetchPullRequestReviews: vi.fn(async (_repo: string, _pr: number): Promise<any[] | null> => null),
  },
}));

vi.mock("./pr-fix-surfacing", () => ({
  surfacePrFixBlocked: surfacingMocks.surfacePrFixBlocked,
  surfacePrFixParked: surfacingMocks.surfacePrFixParked,
  surfacePrFixRequeued: surfacingMocks.surfacePrFixRequeued,
  surfacePrFixUnblocked: surfacingMocks.surfacePrFixUnblocked,
  extractUrlsFromText: surfacingMocks.extractUrlsFromText,
}));

vi.mock("./github-prs", () => ({
  fetchPullRequestMergeState: githubPrsMocks.fetchPullRequestMergeState,
  fetchPullRequestHeadSha: githubPrsMocks.fetchPullRequestHeadSha,
  fetchPullRequestState: githubPrsMocks.fetchPullRequestState,
  fetchPullRequestReviewWaitState: githubPrsMocks.fetchPullRequestReviewWaitState,
  fetchPullRequestReviews: githubPrsMocks.fetchPullRequestReviews,
}));

// Interpret the Prisma atomic operations the queue uses: `{ increment: n }`
// for counters and `{ push: [...] }` for scalar lists (append, dedupe —
// mirroring the real client's array append, with the queue's own dedupe).
function applyAtomicOps(current: any, patch: Record<string, any>): Record<string, any> {
  const next: Record<string, any> = { ...patch };
  for (const key of Object.keys(next)) {
    const value = next[key];
    if (value && typeof value === "object" && typeof value.increment === "number") {
      next[key] = (current[key] ?? 0) + value.increment;
    } else if (value && typeof value === "object" && Array.isArray(value.push)) {
      const existing: any[] = Array.isArray(current[key]) ? current[key] : [];
      const appended = [...existing];
      for (const entry of value.push) if (!appended.includes(entry)) appended.push(entry);
      next[key] = appended;
    }
  }
  return next;
}

function makeClient(): PrFixQueueClient & {
  items: any[];
  history: any[];
  handoffs: any[];
  agentRuns: any[];
  issueRows: Array<{ repo: string; number: number; currentLane: string | null }>;
  inTransaction: boolean;
  hooks: {
    beforeUpdateMany: (() => void) | null;
    beforeUpdateManyEvery: (() => void) | null;
  };
} {
  const items: any[] = [];
  const history: any[] = [];
  // #1256: capacity-scoped cooldown rows.
  const handoffs: any[] = [];
  // #1419: agent-run liveness ledger rows for the reclaimer's dead-owner
  // probes (agentName/createdAt and item/generation/finishedAt filters).
  const agentRuns: any[] = [];
  // #1503: issue rows for the escalation-lane lookups. Tests push
  // `{ repo, number, currentLane }` entries; the fake matches the helper's
  // `{ repository: { fullName: { equals, mode: "insensitive" } }, number }`
  // where-clause.
  const issueRows: Array<{ repo: string; number: number; currentLane: string | null }> = [];
  let seq = 0;
  const client: any = {
    items,
    history,
    handoffs,
    agentRuns,
    issueRows,
    issue: {
      findFirst: async ({ where }: any) =>
        issueRows.find(
          (r) =>
            (where?.number === undefined || r.number === where.number) &&
            (where?.repository?.fullName?.equals === undefined ||
              r.repo.toLowerCase() === String(where.repository.fullName.equals).toLowerCase()),
        ) ?? null,
      // #1503 review: the fence's locked parent read — mirrors `findFirst`
      // against the same rows (the production wrapper issues it as
      // SELECT ... FOR SHARE on the tx; the fake just shares the data).
      findFirstLocked: async (repo: string, issue: number) =>
        issueRows.find(
          (r) => r.number === issue && r.repo.toLowerCase() === repo.toLowerCase(),
        ) ?? null,
    },
    // #1419: agent liveness ledger read model for the reclaimer's probes.
    agentRun: {
      findFirst: async ({ where }: any) => {
        const w = where ?? {};
        return (
          agentRuns.find(
            (r) =>
              (w.agentName === undefined || r.agentName === w.agentName) &&
              (w.createdAt?.gt === undefined ||
                new Date(r.createdAt).getTime() > new Date(w.createdAt.gt).getTime()) &&
              (w.prFixQueueItemId === undefined || r.prFixQueueItemId === w.prFixQueueItemId) &&
              (w.prFixGeneration === undefined || r.prFixGeneration === w.prFixGeneration) &&
              (w.finishedAt === undefined ||
                (w.finishedAt === null ? r.finishedAt == null : r.finishedAt === w.finishedAt)),
          ) ?? null
        );
      },
    },
    capacityHandoff: {
      create: async ({ data }: any) => {
        const row = { id: `handoff-${handoffs.length + 1}`, createdAt: new Date(), ...data };
        handoffs.push(row);
        return row;
      },
      findMany: async ({ where }: any) =>
        handoffs.filter(
          (h) =>
            (where?.kind === undefined || h.kind === where.kind) &&
            (where?.repoFullName === undefined || String(h.repoFullName).toLowerCase() === String(where.repoFullName).toLowerCase()) &&
            (where?.prNumber === undefined || h.prNumber === where.prNumber) &&
            (where?.generation === undefined || h.generation === where.generation) &&
            (where?.agentName === undefined || h.agentName === where.agentName) &&
            (where?.note?.contains === undefined || h.note?.includes(where.note.contains)) &&
            (where?.cooldownUntil === undefined ||
              (where.cooldownUntil.gt != null && new Date(h.cooldownUntil).getTime() > new Date(where.cooldownUntil.gt).getTime())),
        ),
      deleteMany: async ({ where }: any) => {
        const before = handoffs.length;
        for (let i = handoffs.length - 1; i >= 0; i--) {
          const h = handoffs[i];
          if (
            where?.cooldownUntil?.lte != null &&
            new Date(h.cooldownUntil).getTime() <= new Date(where.cooldownUntil.lte).getTime()
          ) {
            handoffs.splice(i, 1);
          }
        }
        return { count: before - handoffs.length };
      },
    },
    // #1124: true while a $transaction callback is executing. Tests use it to
    // prove no network call (e.g. the post-dispatch head fetch) runs inside a
    // transaction.
    inTransaction: false,
    // One-shot gap hook (#1119): a test sets it to land a concurrent enqueue
    // right before a conditional updateMany — i.e. inside the read→write gap
    // the settlement guard is meant to catch. (A findUnique hook cannot hit
    // that window: the mark's pre-check read is repo_pr-form and its post-write
    // re-read is id-form, with no read between them.)
    hooks: { beforeUpdateMany: null, beforeUpdateManyEvery: null },
    $transaction: async (fn: any) => {
      client.inTransaction = true;
      try {
        return await fn(client);
      } finally {
        client.inTransaction = false;
      }
    },
    prFixQueueItem: {
      findUnique: async ({ where }: any) => {
        // Support both lookup shapes: composite repo_pr and primary id.
        if (where.id !== undefined) {
          return items.find((i) => i.id === where.id) ?? null;
        }
        return items.find((i) => i.repo === where.repo_pr.repo && i.pr === where.repo_pr.pr) ?? null;
      },
      create: async ({ data }: any) => {
        // Mirror the schema's @@unique([repo, pr]) — without it a duplicate
        // identity would silently "succeed" and tests could not tell a
        // convergence from a second row (#1145).
        if (items.some((i) => i.repo === data.repo && i.pr === data.pr)) {
          const err = new Error("Unique constraint failed on the fields: (`repo`,`pr`)");
          (err as any).code = "P2002";
          throw err;
        }
        const item = {
          id: `item-${++seq}`,
          generation: 1, // mirrors the column's @default(1)
          fixAttempts: 1, // mirrors the column's @default(1)
          stagnationCount: 0, // mirrors the column's @default(0) (#1543)
          // #1119 dispatch-tracking columns: default to their schema values so a
          // freshly created row reads back as "never dispatched, no post-dispatch
          // evidence".
          postDispatchEvidenceKeys: [], // mirrors the column's @default([])
          dispatchedGeneration: null, // Int? — no hand-out recorded yet
          dispatchedAt: null, // DateTime? — no hand-out recorded yet
          // #1211 hand-out ack/reclaim columns: default to their schema values
          // so a freshly created row reads back as "no ack, never reclaimed".
          handoutAcks: [], // mirrors the column's @default([])
          handoutAckTimes: [], // mirrors the column's @default([]) — parallel ack timestamps (#1419)
          agentHandouts: [], // mirrors the column's @default([])
          // #1256 review: per-hand-out receipts (bijection with agentHandouts).
          handoutReceipts: [], // mirrors the column's @default([])
          handoutReclaims: 0, // mirrors the column's @default(0)
          retryAt: null,
          // #1218 outcome classification columns: default to null so a freshly
          // created row reads back as "no outcome / no decision".
          outcome: null,
          decisionDetail: null,
          queuedAt: new Date(Date.UTC(2026, 0, 1, 0, seq)),
          updatedAt: new Date(Date.UTC(2026, 0, 1, 0, seq)),
          ...data,
        };
        items.push(item);
        return item;
      },
      update: async ({ where, data }: any) => {
        const idx = items.findIndex((i) => i.id === where.id);
        // mirror Prisma P2025 for a missing row (#1134 deleted-row coverage)
        if (idx === -1) {
          const err = new Error("An operation failed because it depends on one or more records that were required but not found. Record to update does not exist.");
          (err as any).code = "P2025";
          throw err;
        }
        // Interpret Prisma atomic operations ({ increment }, { push }) like the
        // real client.
        const patch = applyAtomicOps(items[idx], data);
        items[idx] = { ...items[idx], ...patch, updatedAt: new Date(Date.UTC(2026, 0, 1, 1, ++seq)) };
        return items[idx];
      },
      updateMany: async ({ where, data }: any) => {
        if (client.hooks.beforeUpdateMany) {
          const hook = client.hooks.beforeUpdateMany;
          client.hooks.beforeUpdateMany = null;
          hook();
        }
        // Persistent variant (#1124): fires before EVERY updateMany, so a test
        // can model evidence that keeps landing on each pinned write.
        client.hooks.beforeUpdateManyEvery?.();
        // Generation-conditional (and/or id-scoped) bulk write — mirrors the
        // real client's commit-time revalidation semantics for #1074, plus
        // the post-dispatch evidence guard ({ equals: [...] }) for #1119 and
        // the hand-out ack-list pin ({ equals: [...] }) for #1211.
        const matches = items.filter(
          (i) =>
            (where.id === undefined || i.id === where.id) &&
            (where.generation === undefined || i.generation === where.generation) &&
            (where.status === undefined
              ? true
              : typeof where.status === "string"
                ? i.status === where.status
                : where.status.in !== undefined && where.status.in.includes(i.status)) &&
            (where.dispatchedGeneration === undefined || i.dispatchedGeneration === where.dispatchedGeneration) &&
            (where.retryAt === undefined || (where.retryAt.lte && i.retryAt != null && new Date(i.retryAt).getTime() <= new Date(where.retryAt.lte).getTime()) || i.retryAt === where.retryAt) &&
            (where.postDispatchEvidenceKeys === undefined ||
              JSON.stringify(i.postDispatchEvidenceKeys ?? []) ===
                JSON.stringify(where.postDispatchEvidenceKeys.equals ?? [])) &&
            (where.handoutAcks === undefined ||
              JSON.stringify(i.handoutAcks ?? []) ===
                JSON.stringify(where.handoutAcks.equals ?? [])) &&
            // #1419: parallel ack-timestamp pin (same CAS as the ack list).
            (where.handoutAckTimes === undefined ||
              JSON.stringify(i.handoutAckTimes ?? []) ===
                JSON.stringify(where.handoutAckTimes.equals ?? [])) &&
            // #1256 review: receipt/hand-out list pins (exact-owner CAS).
            (where.handoutReceipts === undefined ||
              JSON.stringify(i.handoutReceipts ?? []) ===
                JSON.stringify(where.handoutReceipts.equals ?? [])) &&
            (where.agentHandouts === undefined ||
              JSON.stringify(i.agentHandouts ?? []) ===
                JSON.stringify(where.agentHandouts.equals ?? [])) &&
            // #1503: plain-equality lane pin (the escalation-lane correction
            // CAS must not fire on an already-ESCALATED row).
            (where.lane === undefined || i.lane === where.lane) &&
            // #1503: top-level OR over nullable-column arms, mirroring the
            // route test's semantics: `{ col: null }` matches NULL/absent,
            // `{ col: { not: x } }` does NOT match NULL. An unknown arm fails
            // closed.
            (where.OR === undefined ||
              (where.OR as any[]).some((cond: any) => {
                if ("dispatchedGeneration" in cond) {
                  if (cond.dispatchedGeneration === null) return i.dispatchedGeneration == null;
                  return (
                    i.dispatchedGeneration != null && i.dispatchedGeneration !== cond.dispatchedGeneration.not
                  );
                }
                return false;
              })),
        );
        for (const match of matches) {
          const idx = items.findIndex((i) => i.id === match.id);
          const patch = applyAtomicOps(match, data);
          items[idx] = { ...match, ...patch, updatedAt: new Date(Date.UTC(2026, 0, 1, 1, ++seq)) };
        }
        return { count: matches.length };
      },
      findMany: async ({ where, orderBy, take, cursor, skip }: any) => {
        let result = items.slice();
        if (where?.repo) result = result.filter((i) => i.repo === where.repo);
        if (where?.pr?.in) result = result.filter((i) => where.pr.in.includes(i.pr));
        if (where?.type) result = result.filter((i) => i.type === where.type);
        // Mirror a top-level `OR` of plain equality conditions (the #1327
        // rebase-lane gate query) so the SQL predicate is exercised, not
        // just the helper's JS post-filter.
        if (where?.OR) result = result.filter((i) => where.OR.some((cond: any) => Object.entries(cond).every(([key, value]) => i[key] === value)));
        if (where?.status) {
          result = Array.isArray(where.status.in)
            ? result.filter((i) => where.status.in.includes(i.status))
            : result.filter((i) => i.status === where.status);
        }
        if (where?.lane) result = result.filter((i) => i.lane === where.lane);
        if (where?.retryAt?.lte) {
          const cutoff = new Date(where.retryAt.lte).getTime();
          result = result.filter((i) => i.retryAt != null && new Date(i.retryAt).getTime() <= cutoff);
        }
        if (where?.dispatchedAt) {
          // Mirror Prisma's `dispatchedAt: { lt: dueBefore }` only — the
          // reclaimer query (#1211 review) is the only consumer today and
          // it uses `lt`. Add other operators if a new caller needs them.
          if (where.dispatchedAt.lt) {
            const cutoff = new Date(where.dispatchedAt.lt).getTime();
            result = result.filter((i) => i.dispatchedAt != null && new Date(i.dispatchedAt).getTime() < cutoff);
          }
        }
        if (where?.dispatchedGeneration?.not != null) {
          // Mirror Prisma's `dispatchedGeneration: { not: null }` (any value
          // truthy means "not equal to that literal value"; the reclaimer
          // passes `not: null` so a non-null column passes).
          const excluded = where.dispatchedGeneration.not;
          result = result.filter((i) => i.dispatchedGeneration !== excluded);
        }
        if (orderBy) {
          const orderKey = Object.keys(orderBy)[0] as keyof (typeof items)[number];
          const orderDir = (orderBy as Record<string, "asc" | "desc">)[orderKey as string];
          result.sort((a, b) => {
            const av = a[orderKey];
            const bv = b[orderKey];
            const aMs = av instanceof Date ? av.getTime() : (av ?? 0);
            const bMs = bv instanceof Date ? bv.getTime() : (bv ?? 0);
            if (aMs === bMs) {
              // Stable tie-breaker so paginated cursor reads advance
              // deterministically past the cursor row itself. The fixture's
              // ids are `item-<n>` — `localeCompare` is lexicographic, so
              // `item-10` would sort before `item-2` and break cursor
              // pagination. Parse the trailing integer for a natural-order
              // sort; fall back to string order for non-matching ids.
              const aId = a.id;
              const bId = b.id;
              const aMatch = /-(\d+)$/.exec(aId);
              const bMatch = /-(\d+)$/.exec(bId);
              if (aMatch && bMatch) {
                const aNum = Number(aMatch[1]);
                const bNum = Number(bMatch[1]);
                if (aNum !== bNum) return aNum - bNum;
              }
              return aId.localeCompare(bId);
            }
            return orderDir === "desc" ? bMs - aMs : aMs - bMs;
          });
        } else {
          result.sort((a, b) =>
            (a.queuedAt.getTime() - b.queuedAt.getTime()) ||
            a.repo.localeCompare(b.repo) ||
            a.pr - b.pr,
          );
        }
        // Cursor + skip: copy Prisma's "fetch the page that starts AFTER the
        // cursor row, not the cursor row itself" semantics for the reclaimer.
        if (cursor?.id != null) {
          const cursorIdx = result.findIndex((i) => i.id === cursor.id);
          if (cursorIdx === -1) return [];
          const start = cursorIdx + (typeof skip === "number" ? skip : 0);
          result = result.slice(start);
        }
        if (typeof take === "number") result = result.slice(0, take);
        return result;
      },
    },
    prFixHistory: {
      create: async ({ data }: any) => {
        const row = { id: `history-${history.length + 1}`, at: new Date(), ...data };
        history.push(row);
        return row;
      },
      findMany: async ({ where, orderBy }: any) => {
        let result = history.slice();
        if (where?.item?.repo) {
          const repo = where.item.repo;
          result = result.filter((h) => {
            const item = items.find((i) => i.id === h.itemId);
            return item?.repo === repo && (where.item.pr == null || item?.pr === where.item.pr);
          });
        }
        if (orderBy?.at) {
          result.sort((a, b) => (orderBy.at === "desc"
            ? new Date(b.at).getTime() - new Date(a.at).getTime()
            : new Date(a.at).getTime() - new Date(b.at).getTime()));
        }
        return result;
      },
    },
  };
  return client;
}

describe("PR review-fix queue", () => {
  let client: ReturnType<typeof makeClient>;

  beforeEach(() => {
    client = makeClient();
    surfacingMocks.surfacePrFixBlocked.mockReset();
    surfacingMocks.surfacePrFixBlocked.mockResolvedValue({ labelApplied: true, commentPosted: true, errors: [] });
    surfacingMocks.surfacePrFixParked.mockReset();
    surfacingMocks.surfacePrFixParked.mockResolvedValue({ commentPosted: true, commentUpdated: false, skippedTerminal: false, errors: [] });
    surfacingMocks.surfacePrFixRequeued.mockReset();
    surfacingMocks.surfacePrFixRequeued.mockResolvedValue({ labelRemoved: true, commentUpdated: true, errors: [] });
  });

  it("dedupes by repo and PR while preserving unique evidence keys and feedback", async () => {
    await enqueuePrFixItem(client, {
      repo: "org/repo",
      pr: 10,
      lane: "NORMAL",
      reason: "review requested",
      feedback: "first comment",
      evidenceKey: "review:1",
      branch: "fix/a",
      author: "itsmiso-ai",
    });

    const updated = await enqueuePrFixItem(client, {
      repo: "org/repo",
      pr: 10,
      lane: "NORMAL",
      reason: "checks failed",
      feedback: "failing test",
      evidenceKey: "check:2",
      branch: "fix/a",
    });

    await enqueuePrFixItem(client, {
      repo: "org/repo",
      pr: 10,
      lane: "NORMAL",
      reason: "duplicate evidence",
      feedback: "failing test",
      evidenceKey: "check:2",
    });

    expect(client.items).toHaveLength(1);
    expect(updated.evidenceKeys).toEqual(["review:1", "check:2"]);
    expect(client.items[0].feedback).toEqual(["first comment", "failing test"]);
    expect(client.history).toHaveLength(3);
  });

  it("records publisher provenance index-aligned with feedback (#1901)", async () => {
    await enqueuePrFixItem(client, {
      repo: "org/repo",
      pr: 11,
      lane: "NORMAL",
      reason: "review requested",
      feedback: "reviewer body",
      evidenceKey: "review:1",
      feedbackPublisher: "saffron[bot]",
    });
    expect(client.items[0].feedback).toEqual(["reviewer body"]);
    expect(client.items[0].feedbackPublishers).toEqual(["saffron[bot]"]);

    // A second observation from a different publisher appends to the pair.
    const updated = await enqueuePrFixItem(client, {
      repo: "org/repo",
      pr: 11,
      lane: "NORMAL",
      reason: "comment",
      feedback: "later body",
      evidenceKey: "comment:2",
      feedbackPublisher: "someone-else",
    });
    expect(updated.feedback).toEqual(["reviewer body", "later body"]);
    expect(updated.feedbackPublishers).toEqual(["saffron[bot]", "someone-else"]);

    // A deduped body is not re-published: the pair is untouched.
    const again = await enqueuePrFixItem(client, {
      repo: "org/repo",
      pr: 11,
      lane: "NORMAL",
      reason: "comment",
      feedback: "later body",
      evidenceKey: "comment:3",
      feedbackPublisher: "third-party",
    });
    expect(again.feedback).toEqual(["reviewer body", "later body"]);
    expect(again.feedbackPublishers).toEqual(["saffron[bot]", "someone-else"]);

    // An enqueue with no recorded publisher (operator API, dispatch paths)
    // appends an empty provenance entry — never machine authority.
    const unrecorded = await enqueuePrFixItem(client, {
      repo: "org/repo",
      pr: 11,
      lane: "NORMAL",
      reason: "comment",
      feedback: "operator note",
      evidenceKey: "comment:4",
    });
    expect(unrecorded.feedback).toEqual(["reviewer body", "later body", "operator note"]);
    expect(unrecorded.feedbackPublishers).toEqual(["saffron[bot]", "someone-else", ""]);
  });

  it("caps the feedback pair together, keeping index alignment (#1901)", async () => {
    for (let i = 0; i < 14; i++) {
      await enqueuePrFixItem(client, {
        repo: "org/repo",
        pr: 12,
        lane: "NORMAL",
        reason: "r",
        feedback: `body-${i}`,
        evidenceKey: `k${i}`,
        feedbackPublisher: `pub-${i}`,
      });
    }
    const row = client.items[0];
    expect(row.feedback).toHaveLength(12);
    expect(row.feedbackPublishers).toHaveLength(12);
    // The oldest pair entries were evicted together: every remaining body
    // still faces its own publisher.
    expect(row.feedback.every((body: string, index: number) => row.feedbackPublishers[index] === `pub-${body.slice("body-".length)}`)).toBe(true);
  });

  it("records the evidence-key binding index-aligned with feedback (#1922)", async () => {
    await enqueuePrFixItem(client, {
      repo: "org/repo",
      pr: 14,
      lane: "NORMAL",
      reason: "review requested",
      feedback: "reviewer body",
      evidenceKey: "review:1",
    });
    expect(client.items[0].feedback).toEqual(["reviewer body"]);
    expect(client.items[0].feedbackEvidenceKeys).toEqual(["review:1"]);

    // A second observation appends its own evidence key to the binding.
    const updated = await enqueuePrFixItem(client, {
      repo: "org/repo",
      pr: 14,
      lane: "NORMAL",
      reason: "review comment",
      feedback: "later body",
      evidenceKey: "review_comment:2",
    });
    expect(updated.feedback).toEqual(["reviewer body", "later body"]);
    expect(updated.feedbackEvidenceKeys).toEqual(["review:1", "review_comment:2"]);

    // A deduped body is not rebound: the first binding stands, so the arrays
    // stay aligned and the body keeps the identity that first produced it.
    const again = await enqueuePrFixItem(client, {
      repo: "org/repo",
      pr: 14,
      lane: "NORMAL",
      reason: "review comment",
      feedback: "later body",
      evidenceKey: "review_comment:3",
    });
    expect(again.feedback).toEqual(["reviewer body", "later body"]);
    expect(again.feedbackEvidenceKeys).toEqual(["review:1", "review_comment:2"]);
  });

  it("caps the evidence-key binding with feedback, keeping index alignment (#1922)", async () => {
    for (let i = 0; i < 14; i++) {
      await enqueuePrFixItem(client, {
        repo: "org/repo",
        pr: 15,
        lane: "NORMAL",
        reason: "r",
        feedback: `body-${i}`,
        evidenceKey: `review:${i}`,
      });
    }
    const row = client.items[0];
    expect(row.feedback).toHaveLength(12);
    expect(row.feedbackEvidenceKeys).toHaveLength(12);
    // The oldest pair entries were evicted together: every remaining body
    // still faces its own evidence key.
    expect(row.feedback.every((body: string, index: number) => row.feedbackEvidenceKeys[index] === `review:${body.slice("body-".length)}`)).toBe(true);
  });

  it("normalizes materialized publisher provenance to the feedback length", async () => {
    const first = await createLinkedPrFixItem(client, {
      repo: "org/repo",
      pr: 13,
      issue: 13,
      lane: "NORMAL",
      reason: "linked PR follow-up",
      feedback: ["body one", "body two"],
      feedbackPublishers: ["saffron[bot]", "extra", "also-extra"],
      evidenceKey: "linked:13",
    });
    expect(first.item.feedback).toEqual(["body one", "body two"]);
    // The extra provenance entries are truncated to the feedback's length.
    expect(first.item.feedbackPublishers).toEqual(["saffron[bot]", "extra"]);
    // #1922: materialized bodies are dispatch-generated, so they carry no
    // per-body evidence binding — unbound ("") and aligned to the feedback.
    expect(first.item.feedbackEvidenceKeys).toEqual(["", ""]);

    const second = await createLinkedPrFixItem(client, {
      repo: "org/repo",
      pr: 14,
      issue: 14,
      lane: "NORMAL",
      reason: "linked PR follow-up",
      feedback: ["body one", "body two", "body three"],
      evidenceKey: "linked:14",
    });
    expect(second.item.feedbackPublishers).toEqual(["", "", ""]);
  });

  it("orders queued items before issue work by queuedAt, repo, then PR", async () => {
    await enqueuePrFixItem(client, { repo: "z/repo", pr: 2, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "z" });
    await enqueuePrFixItem(client, { repo: "a/repo", pr: 1, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "a" });
    client.items[0].queuedAt = new Date("2026-01-02T00:00:00Z");
    client.items[1].queuedAt = new Date("2026-01-01T00:00:00Z");

    const queued = await listQueuedPrFixItems(client, { lane: "NORMAL" });
    expect(queued.map((i) => `${i.repo}#${i.pr}`)).toEqual(["a/repo#1", "z/repo#2"]);
    expect(toAgentQueuePrFixItem(queued[0]).type).toBe("pr-review-fix");
  });

  it("filters by lane and excludes needs-human blocked items unless requested", async () => {
    await enqueuePrFixItem(client, { repo: "org/one", pr: 1, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "1" });
    await enqueuePrFixItem(client, { repo: "org/two", pr: 2, lane: "ESCALATED", reason: "r", feedback: "f", evidenceKey: "2" });
    await enqueuePrFixItem(client, { repo: "org/three", pr: 3, lane: "needs-human", reason: "r", feedback: "f", evidenceKey: "3" });

    expect((await listQueuedPrFixItems(client, { lane: "NORMAL" })).map((i) => i.pr)).toEqual([1]);
    expect((await listQueuedPrFixItems(client, { lane: "ESCALATED" })).map((i) => i.pr)).toEqual([2]);
    expect(await listQueuedPrFixItems(client, { lane: "needs-human" })).toEqual([]);
    expect((await listQueuedPrFixItems(client, { lane: "needs-human", includeBlocked: true })).map((i) => i.pr)).toEqual([3]);
  });

  it("includes future external waits only when requested, with the latest note and deadline", async () => {
    const item = await enqueuePrFixItem(client, { repo: "org/repo", pr: 45, lane: "NORMAL", reason: "CI blocked", feedback: "wait", evidenceKey: "wait:1" });
    await markPrFixItem(client, { repo: item.repo, pr: item.pr, status: "WAITING_EXTERNAL", expectedGeneration: item.generation, note: "older note", externalWait: { kind: "upstream_pr", ref: "org/deps#7", evidence: "upstream PR open", trigger: { kind: "merged" } } });
    const deadline = new Date(Date.now() + 60 * 60_000);
    item.retryAt = deadline;
    client.history.push({ itemId: item.id, action: "mark", status: "WAITING_EXTERNAL", note: "latest note", at: new Date(Date.now() + 1) });

    const ordinary = await listQueuedPrFixItems(client);
    expect(ordinary).toEqual([]);
    const included = await listQueuedPrFixItems(client, { includeBlocked: true });
    expect(included).toHaveLength(1);
    expect(included[0]).toMatchObject({ status: "WAITING_EXTERNAL", latestNote: "latest note" });
    expect(included[0].retryAt).toBeTruthy();
    expect(client.items.find((candidate) => candidate.id === item.id)?.status).toBe("WAITING_EXTERNAL");
  });

  it("supports status transitions with history", async () => {
    await enqueuePrFixItem(client, { repo: "org/repo", pr: 5, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "e" });
    const fixed = await markPrFixItem(client, { repo: "org/repo", pr: 5, status: "fixed", note: "pushed fix + validation" });

    expect(fixed.mutated).toBe(true);
    expect(mutatedItem(fixed)?.status).toBe("FIXED");
    expect(await listQueuedPrFixItems(client, { lane: "NORMAL" })).toEqual([]);
    expect(client.history.at(-1)).toMatchObject({ action: "mark", status: "FIXED", note: "pushed fix + validation" });
  });

  it("does not resurrect a STALE item on new evidence (#1000)", async () => {
    await enqueuePrFixItem(client, { repo: "org/repo", pr: 7, lane: "NORMAL", reason: "review", feedback: "f1", evidenceKey: "review:1" });
    // PR merges → the per-sync reap stales it.
    await reconcileStalePrFixItems(
      client,
      new Map([["org/repo", new Set([7])]]),
      new Map([["org/repo", new Map<number, "merged" | "closed">([[7, "merged"]])]]),
    );
    expect(client.items[0].status).toBe("STALE");

    // A fresh automated review lands after the merge (a new evidence key).
    // Before #1000 this flipped the item back to QUEUED and the coder looped
    // forever on a merged PR. It must stay STALE.
    const after = await enqueuePrFixItem(client, { repo: "org/repo", pr: 7, lane: "NORMAL", reason: "review", feedback: "f2", evidenceKey: "review:2" });
    expect(after.status).toBe("STALE");
    expect(await listQueuedPrFixItems(client, { includeBlocked: true })).toEqual([]);
  });

  it("parks a REVIEW_FEEDBACK item after PR_FIX_MAX_STAGNATION stagnant attempts (#1001, #1218, #1543)", async () => {
    const prev = process.env.PR_FIX_MAX_STAGNATION;
    process.env.PR_FIX_MAX_STAGNATION = "3";
    try {
      // Every round re-dispatches the same head (no headSha is ever
      // observed), so no attempt proves progress and stagnation accrues.
      for (let i = 1; i <= 3; i++) {
        const item = await enqueuePrFixItem(client, { repo: "org/repo", pr: 9, lane: "NORMAL", reason: "review", feedback: `f${i}`, evidenceKey: `review:${i}` });
        expect(item.status).toBe("QUEUED");
        expect(item.fixAttempts).toBe(i);
        expect(item.stagnationCount).toBe(i - 1);
        const fixed = await markPrFixItem(client, { repo: "org/repo", pr: 9, status: "fixed" });
        expect(mutatedItem(fixed)?.status).toBe("FIXED");
      }
      // The 4th stagnant round exceeds the budget → bounded exhaustion PARKS
      // the item (#1218) instead of re-queuing or labeling it needs-human.
      const parked = await enqueuePrFixItem(client, { repo: "org/repo", pr: 9, lane: "NORMAL", reason: "review", feedback: "f4", evidenceKey: "review:4" });
      expect(parked.status).toBe("PARKED");
      expect(parked.lane).toBe("NORMAL");
      expect(parked.outcome).toBe("no_progress");
      expect(parked.stagnationCount).toBe(3);
      expect(surfacingMocks.surfacePrFixParked).toHaveBeenCalledTimes(1);
      expect(surfacingMocks.surfacePrFixBlocked).not.toHaveBeenCalled();
    } finally {
      if (prev === undefined) delete process.env.PR_FIX_MAX_STAGNATION;
      else process.env.PR_FIX_MAX_STAGNATION = prev;
    }
  });
});

describe("item URL is identity, write-once (#1098)", () => {
  let client: ReturnType<typeof makeClient>;

  beforeEach(() => {
    client = makeClient();
    surfacingMocks.surfacePrFixBlocked.mockReset();
    surfacingMocks.surfacePrFixBlocked.mockResolvedValue({ labelApplied: true, commentPosted: true, errors: [] });
    surfacingMocks.surfacePrFixParked.mockReset();
    surfacingMocks.surfacePrFixParked.mockResolvedValue({ commentPosted: true, commentUpdated: false, skippedTerminal: false, errors: [] });
  });

  it("keeps the PR URL when a CI-failure re-enqueue carries a job URL", async () => {
    await enqueuePrFixItem(client, {
      repo: "o/repo", pr: 7, lane: "NORMAL", type: "REVIEW_FEEDBACK",
      reason: "PR review: CHANGES_REQUESTED", feedback: "changes requested",
      evidenceKey: "rev-1",
      url: "https://api.github.com/repos/o/repo/pulls/7",
    });

    const after = await enqueuePrFixItem(client, {
      repo: "o/repo", pr: 7, lane: "NORMAL", type: "CI_FAILURE",
      reason: "checks failed", feedback: "build failed",
      evidenceKey: "cr-1",
      url: "https://github.com/o/repo/actions/runs/9/job/1",
    });

    // The item URL is identity: it must stay the PR URL, never flip to the
    // CI job URL, so next-task keeps handing out pullRequest.url.
    expect(after.url).toBe("https://api.github.com/repos/o/repo/pulls/7");
    expect(client.items[0].url).toBe("https://api.github.com/repos/o/repo/pulls/7");
    // Evidence is still appended even when the URL is not.
    expect(client.items[0].feedback).toEqual(["changes requested", "build failed"]);
    expect(client.items[0].evidenceKeys).toEqual(["rev-1", "cr-1"]);
  });

  it("repairs a stored CI job URL on the next enqueue that carries the PR URL (#1118)", async () => {
    await enqueuePrFixItem(client, {
      repo: "o/repo", pr: 9, lane: "NORMAL", type: "CI_FAILURE",
      reason: "r", feedback: "f1", evidenceKey: "cr-1",
    });
    // A row poisoned by the pre-#1098 ingestion.
    client.items[0].url = "https://github.com/o/repo/actions/runs/9/job/1";

    const after = await enqueuePrFixItem(client, {
      repo: "o/repo", pr: 9, lane: "NORMAL", type: "REVIEW_FEEDBACK",
      reason: "r", feedback: "f2", evidenceKey: "rev-1",
      url: "https://api.github.com/repos/o/repo/pulls/9",
    });

    expect(after.url).toBe("https://api.github.com/repos/o/repo/pulls/9");
  });

  it("leaves a legitimate stored URL alone even when a different one arrives", async () => {
    await enqueuePrFixItem(client, {
      repo: "o/repo", pr: 10, lane: "NORMAL", type: "REVIEW_FEEDBACK",
      reason: "r", feedback: "f1", evidenceKey: "rev-1",
      url: "https://github.com/o/repo/pull/10",
    });

    const after = await enqueuePrFixItem(client, {
      repo: "o/repo", pr: 10, lane: "NORMAL", type: "REVIEW_FEEDBACK",
      reason: "r", feedback: "f2", evidenceKey: "rev-2",
      url: "https://api.github.com/repos/o/repo/pulls/10",
    });

    expect(after.url).toBe("https://github.com/o/repo/pull/10");
  });

  it("never stores a CI job URL as the item URL, on create or on backfill (#1118)", async () => {
    const created = await enqueuePrFixItem(client, {
      repo: "o/repo", pr: 11, lane: "NORMAL", type: "CI_FAILURE",
      reason: "r", feedback: "f1", evidenceKey: "cr-1",
      url: "https://github.com/o/repo/actions/runs/9/job/1",
    });
    expect(created.url).toBeUndefined();

    const reenqueued = await enqueuePrFixItem(client, {
      repo: "o/repo", pr: 11, lane: "NORMAL", type: "CI_FAILURE",
      reason: "r", feedback: "f2", evidenceKey: "cr-2",
      url: "https://github.com/o/repo/actions/runs/10/job/2",
    });
    expect(reenqueued.url).toBeUndefined();
  });

  it("backfills the URL only when the item has none", async () => {
    await enqueuePrFixItem(client, {
      repo: "o/repo", pr: 8, lane: "NORMAL", type: "REVIEW_FEEDBACK",
      reason: "r", feedback: "f1", evidenceKey: "rev-1",
    });
    expect(client.items[0].url).toBeUndefined();

    const after = await enqueuePrFixItem(client, {
      repo: "o/repo", pr: 8, lane: "NORMAL", type: "CI_FAILURE",
      reason: "r", feedback: "f2", evidenceKey: "cr-1",
      url: "https://api.github.com/repos/o/repo/pulls/8",
    });

    expect(after.url).toBe("https://api.github.com/repos/o/repo/pulls/8");
    expect(client.items[0].url).toBe("https://api.github.com/repos/o/repo/pulls/8");
  });

  it("backfills the URL when the stored value is the empty string (String? column shape)", async () => {
    await enqueuePrFixItem(client, {
      repo: "o/repo", pr: 8, lane: "NORMAL", type: "CI_FAILURE",
      reason: "r", feedback: "f1", evidenceKey: "cr-1",
      url: "",
    });
    // The webhook enqueues with url: "" when the PR object has no url (#1098);
    // a String? column can carry the empty string, which the write-once guard
    // must treat as empty.
    client.items[0].url = "";

    const after = await enqueuePrFixItem(client, {
      repo: "o/repo", pr: 8, lane: "NORMAL", type: "CI_FAILURE",
      reason: "r", feedback: "f2", evidenceKey: "cr-2",
      url: "https://api.github.com/repos/o/repo/pulls/8",
    });

    expect(after.url).toBe("https://api.github.com/repos/o/repo/pulls/8");
    expect(client.items[0].url).toBe("https://api.github.com/repos/o/repo/pulls/8");
  });
});

describe("work generation identity (#1044)", () => {
  let client: ReturnType<typeof makeClient>;

  beforeEach(() => {
    client = makeClient();
    surfacingMocks.surfacePrFixBlocked.mockReset();
    surfacingMocks.surfacePrFixBlocked.mockResolvedValue({ labelApplied: true, commentPosted: true, errors: [] });
    surfacingMocks.surfacePrFixParked.mockReset();
    surfacingMocks.surfacePrFixParked.mockResolvedValue({ commentPosted: true, commentUpdated: false, skippedTerminal: false, errors: [] });
    surfacingMocks.surfacePrFixRequeued.mockReset();
    surfacingMocks.surfacePrFixRequeued.mockResolvedValue({ labelRemoved: true, commentUpdated: true, errors: [] });
    githubPrsMocks.fetchPullRequestHeadSha.mockReset();
    githubPrsMocks.fetchPullRequestHeadSha.mockResolvedValue(null);
    githubPrsMocks.reviewWaitState.current = null;
  });

  it("starts at generation 1 and stays stable across repeated reads of the same pending work", async () => {
    const item = await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 10, lane: "NORMAL", reason: "review requested",
      feedback: "first comment", evidenceKey: "review:1", headSha: "sha-1",
    });
    expect(item.generation).toBe(1);

    // Re-observing the same known evidence while already QUEUED is the same
    // pending unit of work — the identity must not move.
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 10, lane: "NORMAL", reason: "review requested",
      feedback: "first comment", evidenceKey: "review:1", headSha: "sha-1",
    });

    // Additional NEW evidence on already-QUEUED work enriches the same
    // attempt; it does not create a parallel dispatchable unit.
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 10, lane: "NORMAL", reason: "checks failed",
      feedback: "failing test", evidenceKey: "check:2", headSha: "sha-1",
    });

    for (let i = 0; i < 3; i += 1) {
      const queued = await listQueuedPrFixItems(client, { lane: "NORMAL" });
      expect(queued[0].generation).toBe(1);
    }
    expect(toAgentQueuePrFixItem(client.items[0]).generation).toBe(1);
  });

  it("exposes stuck-generation idle reasons on the agent queue listing (#1419)", async () => {
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 12, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "k12",
    });
    const row = client.items[0];
    row.status = "QUEUED";
    row.dispatchedGeneration = row.generation;
    row.dispatchedAt = new Date(Date.now() - 2 * 60 * 60 * 1000); // 2h ago — past the 30m hand-out timeout
    row.agentHandouts = ["courier@1"];
    // Freshly stamped, never acked: still inside the timeout → no reason.
    row.dispatchedAt = new Date(Date.now() - 5 * 60 * 1000);
    expect(toAgentQueuePrFixItem(row).idleReason).toBeNull();
    // Stale and unacked (past PR_FIX_HANDOUT_TIMEOUT_MS).
    row.dispatchedAt = new Date(Date.now() - 2 * 60 * 60 * 1000);
    expect(toAgentQueuePrFixItem(row).idleReason).toBe("stale-unacknowledged-handout");
    // Acked 2h ago on a 2h-old dispatch: a fresh ack is a healthy long run —
    // NOT stuck; the acknowledged reason keys on PR_FIX_ACK_LIVENESS_MS.
    row.handoutAcks = ["courier@1"];
    row.handoutAckTimes = [new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString()];
    expect(toAgentQueuePrFixItem(row).idleReason).toBeNull();
    // Acked 30h ago (legacy row: no timestamp → dispatch-stamp lower bound):
    // stuck acknowledged generation awaiting dead-owner recovery.
    row.handoutAckTimes = [];
    row.dispatchedAt = new Date(Date.now() - 30 * 60 * 60 * 1000);
    expect(toAgentQueuePrFixItem(row).idleReason).toBe("stale-acknowledged-handout");
    expect(toAgentQueuePrFixItem(row).handoutAcks).toEqual(["courier@1"]);
    expect(toAgentQueuePrFixItem(row).dispatchedGeneration).toBe(row.generation);
    // A fresh QUEUED item with no stamp has no idle reason.
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 13, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "k13",
    });
    expect(toAgentQueuePrFixItem(client.items[1]).idleReason).toBeNull();
  });

  it("bumps generation on explicit requeue from BLOCKED, and again from FIXED", async () => {
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 11, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "k1",
    });
    await markPrFixItem(client, { repo: "org/repo", pr: 11, status: "BLOCKED", note: "stuck" });
    expect(client.items[0].status).toBe("BLOCKED");
    expect(client.items[0].generation).toBe(1); // BLOCKED is not fresh work

    const requeued = await requeuePrFixItem(client, { repo: "org/repo", pr: 11, note: "try again" });
    expect(requeued?.status).toBe("QUEUED");
    expect(requeued?.generation).toBe(2);

    await markPrFixItem(client, { repo: "org/repo", pr: 11, status: "FIXED", note: "done" });
    const requeuedAgain = await requeuePrFixItem(client, { repo: "org/repo", pr: 11 });
    expect(requeuedAgain?.status).toBe("QUEUED");
    expect(requeuedAgain?.generation).toBe(3);
  });

  it("bumps generation when genuinely new evidence reopens a FIXED item", async () => {
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 12, lane: "NORMAL", reason: "r", feedback: "f1", evidenceKey: "review:1",
    });
    await markPrFixItem(client, { repo: "org/repo", pr: 12, status: "FIXED" });
    expect(client.items[0].generation).toBe(1);

    const reopened = await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 12, lane: "NORMAL", reason: "new review round", feedback: "f2", evidenceKey: "review:2",
    });
    expect(reopened.status).toBe("QUEUED");
    expect(reopened.generation).toBe(2);
  });

  it("keeps generation when known evidence is re-observed on a FIXED item whose head moved under a recorded wait", async () => {
    // A real fix landed AND the settlement positively established the
    // review-owned wait at the candidate head (the `reviewWaitHeadSha`
    // record names the observed head): the FIXED tombstone is trusted and
    // the #25 anti-churn rule keeps the item resolved. No fresh work exists
    // to identify, so the generation stays put.
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 13, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "review:1", headSha: "oldsha",
    });
    await markPrFixItem(client, { repo: "org/repo", pr: 13, status: "FIXED" });
    // The positively established wait names the observed head (#1871).
    client.items[0].reviewWaitHeadSha = "newsha";

    const again = await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 13, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "review:1", headSha: "newsha",
    });
    expect(again.status).toBe("FIXED");
    expect(again.generation).toBe(1);
  });

  it("bumps generation on #940 recovery from a no-progress FIXED tombstone", async () => {
    const input = {
      repo: "misospace/miso-gallery", pr: 467, lane: "NORMAL", type: "REVIEW_FEEDBACK",
      reason: "PR review: CHANGES_REQUESTED", feedback: "symlink guard",
      evidenceKey: "review:misospace/miso-gallery#467:r1", headSha: "efc36e3d",
    };
    await enqueuePrFixItem(client, input);
    await markPrFixItem(client, { repo: "misospace/miso-gallery", pr: 467, status: "FIXED", note: "foreman succeeded" });
    expect(client.items[0].generation).toBe(1);

    // Same evidence, head SHA unchanged — the tombstone is untrusted and the
    // item reopens as a fresh dispatchable attempt.
    const reopened = await enqueuePrFixItem(client, input);
    expect(reopened.status).toBe("QUEUED");
    expect(reopened.generation).toBe(2);
  });

  it("bumps generation when a BLOCKED item is marked back to QUEUED via markPrFixItem", async () => {
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 14, lane: "NEEDS_HUMAN", reason: "r", feedback: "f", evidenceKey: "k1",
    });
    expect(client.items[0].status).toBe("BLOCKED");

    const requeued = await markPrFixItem(client, { repo: "org/repo", pr: 14, status: "QUEUED", note: "operator unblock" });
    expect(requeued.mutated).toBe(true);
    expect(mutatedItem(requeued)?.status).toBe("QUEUED");
    expect(mutatedItem(requeued)?.generation).toBe(2);
  });

  it("does not bump generation when marking an already-QUEUED item QUEUED", async () => {
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 15, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "k1",
    });
    const again = await markPrFixItem(client, { repo: "org/repo", pr: 15, status: "QUEUED" });
    expect(again.mutated).toBe(true);
    expect(mutatedItem(again)?.status).toBe("QUEUED");
    expect(mutatedItem(again)?.generation).toBe(1);
  });

  it("bumps generation when the head-SHA guard refuses FIXED and returns work to QUEUED", async () => {
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 16, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "k1", headSha: "oldsha",
    });
    expect(client.items[0].generation).toBe(1);
    // One-shot override so the "head never moved" answer cannot leak into
    // later describes that rely on the shared default mock.
    githubPrsMocks.fetchPullRequestHeadSha.mockResolvedValueOnce("oldsha");

    const result = await markPrFixItem(client, { repo: "org/repo", pr: 16, status: "FIXED", note: "reported done" });

    expect(result.mutated).toBe(true);
    expect(mutatedItem(result)?.status).toBe("QUEUED");
    // The refused-FIXED rollback is a fresh worker attempt; an identity a
    // worker already consumed for generation 1 must not be silently reused.
    expect(mutatedItem(result)?.generation).toBe(2);
  });
});

describe("reconcileStalePrFixItems", () => {
  it("marks queued items stale when the upstream PR is merged/closed", async () => {
    const client = makeClient();
    await enqueuePrFixItem(client, {
      repo: "misospace/miso-chat",
      pr: 566,
      reason: "AI review failed",
      feedback: "feedback",
      evidenceKey: "k1",
    });
    await enqueuePrFixItem(client, {
      repo: "misospace/miso-chat",
      pr: 567,
      reason: "test 567",
      feedback: "f",
      evidenceKey: "k2",
    });
    await enqueuePrFixItem(client, {
      repo: "misospace/miso-chat",
      pr: 568,
      reason: "test 568",
      feedback: "f",
      evidenceKey: "k3",
    });

    const mergedOrClosed = new Map<string, Set<number>>([
      ["misospace/miso-chat", new Set([566, 568])],
    ]);
    const states = new Map<string, Map<number, "merged" | "closed">>([
      ["misospace/miso-chat", new Map([[566, "merged"], [568, "closed"]])],
    ]);

    const result = await reconcileStalePrFixItems(client, mergedOrClosed, states);
    expect(result.checked).toBe(2);
    expect(result.markedStale).toBe(2);
    expect(result.errored).toBe(0);

    // listQueuedPrFixItems filters by status (only QUEUED/[QUEUED,BLOCKED]),
    // so it would not return STALE rows after the reconcile. Inspect the
    // test client's items array directly to verify the state transition.
    const byId = new Map(client.items.map((i) => [i.pr, i]));
    expect(byId.get(566)?.status).toBe("STALE");
    expect(byId.get(567)?.status).toBe("QUEUED"); // not in merged/closed set
    expect(byId.get(568)?.status).toBe("STALE");
  });

  it("marks BLOCKED items stale when the upstream PR is merged/closed", async () => {
    const client = makeClient();
    await enqueuePrFixItem(client, {
      repo: "misospace/miso-chat",
      pr: 580,
      lane: "NEEDS_HUMAN",
      reason: "needs human",
      feedback: "f",
      evidenceKey: "k1",
    });
    await enqueuePrFixItem(client, {
      repo: "misospace/miso-chat",
      pr: 581,
      lane: "NEEDS_HUMAN",
      reason: "needs human",
      feedback: "f",
      evidenceKey: "k2",
    });

    const mergedOrClosed = new Map<string, Set<number>>([
      ["misospace/miso-chat", new Set([580])],
    ]);
    const states = new Map<string, Map<number, "merged" | "closed">>([
      ["misospace/miso-chat", new Map([[580, "merged"]])],
    ]);

    const result = await reconcileStalePrFixItems(client, mergedOrClosed, states);
    expect(result.checked).toBe(1);
    expect(result.markedStale).toBe(1);

    const byId = new Map(client.items.map((i) => [i.pr, i]));
    expect(byId.get(580)?.status).toBe("STALE");
    expect(byId.get(581)?.status).toBe("BLOCKED"); // not in merged/closed set
  });

  it("does not touch items already in terminal status", async () => {
    const client = makeClient();
    await enqueuePrFixItem(client, {
      repo: "misospace/miso-chat",
      pr: 570,
      reason: "x",
      feedback: "f",
      evidenceKey: "k1",
    });
    await markPrFixItem(client, { repo: "misospace/miso-chat", pr: 570, status: "FIXED" });
    const mergedOrClosed = new Map<string, Set<number>>([
      ["misospace/miso-chat", new Set([570])],
    ]);
    const states = new Map<string, Map<number, "merged" | "closed">>([
      ["misospace/miso-chat", new Map([[570, "merged"]])],
    ]);
    const result = await reconcileStalePrFixItems(client, mergedOrClosed, states);
    expect(result.checked).toBe(0);
    expect(result.markedStale).toBe(0);
  });

  it("returns zero counts for repos with no merged/closed PRs", async () => {
    const client = makeClient();
    const result = await reconcileStalePrFixItems(client, new Map(), new Map());
    expect(result.checked).toBe(0);
    expect(result.markedStale).toBe(0);
  });

  // #1372: callers pass each map key through a repo-map of cached repo casing
  // ("Org/Repo" from repository.fullName / repoFullNames), while the queue
  // folds repo to lowercase on every write (#1145). A findMany on the raw
  // casing matched no row and silently skipped the reap — the same bug class
  // #1370 fixed in the ownership reads and #1357 in the inspect read.
  it("reaps stale items for an uppercase-cased repo by querying the folded identity (#1372)", async () => {
    const client = makeClient();
    await enqueuePrFixItem(client, {
      repo: "misospace/miso-chat",
      pr: 590,
      reason: "AI review failed",
      feedback: "feedback",
      evidenceKey: "k1",
    });
    const UPPER = "Misospace/Miso-Chat";

    const queriedRepos: string[] = [];
    const baseFindMany = client.prFixQueueItem.findMany;
    client.prFixQueueItem.findMany = async (args: any) => {
      if (args?.where?.repo !== undefined) queriedRepos.push(args.where.repo);
      return baseFindMany(args);
    };

    const result = await reconcileStalePrFixItems(
      client,
      new Map([[UPPER, new Set([590])]]),
      new Map([[UPPER, new Map([[590, "merged" as const]])]]),
    );

    // The query must receive the folded value, never the raw cached casing.
    expect(queriedRepos.length).toBeGreaterThan(0);
    expect(queriedRepos).not.toContain(UPPER);
    expect(queriedRepos).toEqual(queriedRepos.map((r) => r.trim().toLowerCase()));

    // The folded read finds the row → it is reaped despite the casing mismatch.
    expect(result.checked).toBe(1);
    expect(result.markedStale).toBe(1);
    expect(result.errored).toBe(0);
    expect(client.items[0].status).toBe("STALE");
    // The state lookup stays keyed by the caller's raw key, so the history
    // note keeps the true upstream state rather than the "merged" fallback.
    // history[0] is the enqueue row; the mark row is last.
    expect(client.history[client.history.length - 1].note).toContain("state=merged");
  });

  it("keeps handoutAckTimes index-aligned with handoutAcks and clears both on settlement (#1419)", async () => {
    const client = makeClient();
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 225, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "k225",
    });
    const row = client.items[0];
    row.dispatchedGeneration = row.generation;
    row.dispatchedAt = new Date("2026-01-01T00:00:00Z");
    row.agentHandouts = ["courier@1", "beta@1"];
    const first = await ackPrFixHandout(client, { repo: "org/repo", pr: 225, generation: 1, agentName: "courier" });
    expect(first.acknowledged).toBe(true);
    const second = await ackPrFixHandout(client, { repo: "org/repo", pr: 225, generation: 1, agentName: "beta" });
    expect(second.acknowledged).toBe(true);
    const acked = client.items[0];
    expect(acked.handoutAcks).toEqual(["courier@1", "beta@1"]);
    expect(acked.handoutAckTimes).toHaveLength(2);
    for (const t of acked.handoutAckTimes) expect(Number.isNaN(Date.parse(t))).toBe(false);
    // The reclaimer's terminal paths clear BOTH parallel arrays together:
    // a dead-acked item on a merged/closed PR reaps to STALE with both wiped.
    // Age the acks past the liveness window (the acks above used the real clock).
    const aged = client.items[0];
    aged.handoutAckTimes = aged.handoutAckTimes.map((_t: string, i: number) =>
      new Date(Date.now() - 48 * 60 * 60 * 1000 - i * 1000).toISOString(),
    );
    await reclaimStalePrFixHandouts(client, {
      ackLivenessMs: 30 * 60 * 1000,
      isPrMergedOrClosed: async () => true,
    });
    expect(client.items[0].status).toBe("STALE");
    expect(client.items[0].handoutAcks).toEqual([]);
    expect(client.items[0].handoutAckTimes).toEqual([]);
  });
});

describe("pr-fix surfacing integration", () => {
  let client: ReturnType<typeof makeClient>;

  beforeEach(() => {
    client = makeClient();
    surfacingMocks.surfacePrFixBlocked.mockReset();
    surfacingMocks.surfacePrFixBlocked.mockResolvedValue({ labelApplied: true, commentPosted: true, errors: [] });
    surfacingMocks.surfacePrFixParked.mockReset();
    surfacingMocks.surfacePrFixParked.mockResolvedValue({ commentPosted: true, commentUpdated: false, skippedTerminal: false, errors: [] });
    surfacingMocks.surfacePrFixRequeued.mockReset();
    surfacingMocks.surfacePrFixRequeued.mockResolvedValue({ labelRemoved: true, commentUpdated: true, errors: [] });
  });

  it("enqueue with NEEDS_HUMAN lane (BLOCKED) calls surfacePrFixBlocked once", async () => {
    await enqueuePrFixItem(client, {
      repo: "org/repo",
      pr: 10,
      lane: "NEEDS_HUMAN",
      reason: "needs human review",
      feedback: "f",
      evidenceKey: "k1",
    });

    expect(surfacingMocks.surfacePrFixBlocked).toHaveBeenCalledTimes(1);
    expect(surfacingMocks.surfacePrFixBlocked).toHaveBeenCalledWith(
      expect.objectContaining({
        repo: "org/repo",
        pr: 10,
        reason: "needs human review",
        latestNote: null,
      }),
    );
  });

  it("enqueue with NORMAL lane (QUEUED) does not call surfacePrFixBlocked", async () => {
    await enqueuePrFixItem(client, {
      repo: "org/repo",
      pr: 10,
      lane: "NORMAL",
      reason: "ci failure",
      feedback: "f",
      evidenceKey: "k1",
    });

    expect(surfacingMocks.surfacePrFixBlocked).not.toHaveBeenCalled();
  });

  it("re-enqueue already BLOCKED item does not call surfacePrFixBlocked", async () => {
    await enqueuePrFixItem(client, {
      repo: "org/repo",
      pr: 10,
      lane: "NEEDS_HUMAN",
      reason: "first block",
      feedback: "f",
      evidenceKey: "k1",
    });
    surfacingMocks.surfacePrFixBlocked.mockClear();

    await enqueuePrFixItem(client, {
      repo: "org/repo",
      pr: 10,
      lane: "NEEDS_HUMAN",
      reason: "second block",
      feedback: "f2",
      evidenceKey: "k2",
    });

    expect(surfacingMocks.surfacePrFixBlocked).not.toHaveBeenCalled();
  });

  it("mark QUEUED -> BLOCKED calls surfacePrFixBlocked once", async () => {
    await enqueuePrFixItem(client, {
      repo: "org/repo",
      pr: 20,
      lane: "NORMAL",
      reason: "ci failure",
      feedback: "f",
      evidenceKey: "k1",
    });
    surfacingMocks.surfacePrFixBlocked.mockClear();

    await markPrFixItem(client, { repo: "org/repo", pr: 20, status: "BLOCKED", note: "operator reviewed" });

    expect(surfacingMocks.surfacePrFixBlocked).toHaveBeenCalledTimes(1);
    expect(surfacingMocks.surfacePrFixBlocked).toHaveBeenCalledWith(
      expect.objectContaining({
        repo: "org/repo",
        pr: 20,
        reason: "ci failure",
        latestNote: "operator reviewed",
      }),
    );
  });

  it("mark BLOCKED -> BLOCKED does not call surfacePrFixBlocked", async () => {
    await enqueuePrFixItem(client, {
      repo: "org/repo",
      pr: 30,
      lane: "NEEDS_HUMAN",
      reason: "needs human",
      feedback: "f",
      evidenceKey: "k1",
    });
    surfacingMocks.surfacePrFixBlocked.mockClear();

    await markPrFixItem(client, { repo: "org/repo", pr: 30, status: "BLOCKED" });

    expect(surfacingMocks.surfacePrFixBlocked).not.toHaveBeenCalled();
  });

  it("mark BLOCKED -> FIXED does not call surfacePrFixBlocked", async () => {
    await enqueuePrFixItem(client, {
      repo: "org/repo",
      pr: 40,
      lane: "NEEDS_HUMAN",
      reason: "needs human",
      feedback: "f",
      evidenceKey: "k1",
    });
    surfacingMocks.surfacePrFixBlocked.mockClear();

    await markPrFixItem(client, { repo: "org/repo", pr: 40, status: "FIXED" });

    expect(surfacingMocks.surfacePrFixBlocked).not.toHaveBeenCalled();
  });

  it("mark QUEUED -> FIXED does not call surfacePrFixBlocked", async () => {
    await enqueuePrFixItem(client, {
      repo: "org/repo",
      pr: 50,
      lane: "NORMAL",
      reason: "ci failure",
      feedback: "f",
      evidenceKey: "k1",
    });
    surfacingMocks.surfacePrFixBlocked.mockClear();

    await markPrFixItem(client, { repo: "org/repo", pr: 50, status: "FIXED" });

    expect(surfacingMocks.surfacePrFixBlocked).not.toHaveBeenCalled();
  });
});

describe("enqueuePrFixItem evidence dedupe", () => {
  it("does not move a resolved item back to QUEUED on evidence it already has", async () => {
    // The pinchflat#25 loop: an undismissed CHANGES_REQUESTED review is re-read
    // every sweep, so each resolution was undone 15 minutes later.
    const client = makeClient();
    const input = {
      repo: "misospace/pinchflat", pr: 25, lane: "NORMAL", type: "REVIEW_FEEDBACK",
      reason: "PR review: CHANGES_REQUESTED", feedback: "changes please",
      evidenceKey: "review:misospace/pinchflat#25:r1",
    };
    await enqueuePrFixItem(client, input);
    client.items[0].status = "FIXED";

    const again = await enqueuePrFixItem(client, input);

    expect(again.status).toBe("FIXED");
  });

  it("still records the repeat enqueue in history", async () => {
    // The status flip causes the churn, not the audit row — knowing the sync
    // re-observed the evidence stays visible.
    const client = makeClient();
    const input = {
      repo: "o/r", pr: 1, lane: "NORMAL", type: "REVIEW_FEEDBACK", reason: "r", feedback: "f",
      evidenceKey: "review:o/r#1:r1",
    };
    await enqueuePrFixItem(client, input);
    const afterFirst = client.history.length;
    await enqueuePrFixItem(client, input);
    expect(client.history.length).toBeGreaterThan(afterFirst);
  });

  it("new evidence re-queues a resolved item as before", async () => {
    const client = makeClient();
    const base = {
      repo: "o/r", pr: 2, lane: "NORMAL", type: "REVIEW_FEEDBACK", reason: "r", feedback: "f",
    };
    await enqueuePrFixItem(client, { ...base, evidenceKey: "review:o/r#2:r1" });
    client.items[0].status = "FIXED";
    const again = await enqueuePrFixItem(client, { ...base, evidenceKey: "review:o/r#2:r2" });
    expect(again.status).toBe("QUEUED");
  });

  it("reopens a FIXED item when same evidence re-detected with head SHA unchanged (#940)", async () => {
    // Worked example from the issue: misospace/miso-gallery#467. The sync
    // re-detects the CHANGES_REQUESTED evidence every 15 minutes and writes
    // a fresh `enqueue` history row against a FIXED tombstone whose PR head
    // never moved. The item must reopen to QUEUED so the loop dispatches a
    // fix again instead of stranding the PR.
    const client = makeClient();
    const input = {
      repo: "misospace/miso-gallery", pr: 467, lane: "NORMAL", type: "REVIEW_FEEDBACK",
      reason: "PR review: CHANGES_REQUESTED", feedback: "symlink guard",
      evidenceKey: "review:misospace/miso-gallery#467:r1",
      headSha: "efc36e3d",
    };
    await enqueuePrFixItem(client, input);
    await markPrFixItem(client, { repo: "misospace/miso-gallery", pr: 467, status: "FIXED", note: "foreman succeeded" });

    const before = client.history.length;
    const reopened = await enqueuePrFixItem(client, input);

    expect(reopened.status).toBe("QUEUED");
    expect(reopened.lane).toBe("NORMAL");
    expect(reopened.headSha).toBe("efc36e3d");
    // History records both the re-enqueue and a #940-tagged note explaining
    // why we reopened despite the FIXED tombstone.
    const last = client.history.at(-1);
    expect(last).toMatchObject({ action: "enqueue", evidenceKey: input.evidenceKey });
    expect(last.note ?? "").toContain("940");
    expect(client.history.length).toBeGreaterThan(before);
  });

  it("does NOT reopen a FIXED item whose head SHA has moved under a recorded wait (a real fix happened)", async () => {
    // The companion case: the workload pushed a commit AND the settlement
    // positively established the review-owned wait at the candidate head
    // (#1871 — a head move alone never makes the tombstone trusted). The
    // sync re-detecting the same evidence is the standard pinchflat#25 loop
    // and must NOT resurrect the item.
    const client = makeClient();
    const firstInput = {
      repo: "o/r", pr: 3, lane: "NORMAL", type: "REVIEW_FEEDBACK",
      reason: "r", feedback: "f", evidenceKey: "review:o/r#3:r1", headSha: "oldsha",
    };
    await enqueuePrFixItem(client, firstInput);
    await markPrFixItem(client, { repo: "o/r", pr: 3, status: "FIXED" });
    // The positively established wait names the observed head.
    client.items[0].reviewWaitHeadSha = "newsha";

    // Same evidence, but head SHA is now different — the workload pushed.
    const reopened = await enqueuePrFixItem(client, { ...firstInput, headSha: "newsha" });

    expect(reopened.status).toBe("FIXED");
    expect(reopened.headSha).toBe("newsha");
  });

  it("does NOT reopen a FIXED item on re-detected check evidence when the head moved and no wait is recorded (non-review #940 scope unchanged)", async () => {
    // The pre-#1871 scope: the #940 net reopens on re-detected KNOWN evidence
    // only at an unchanged row head. A check observation at a newer head is the
    // settlement-side check gate's job (recorded head vs current head), not the
    // enqueue net's — #1871 keeps that independent of reviewer approval.
    const client = makeClient();
    const input = {
      repo: "o/r", pr: 5, lane: "NORMAL", type: "CHECK_FAILURE",
      reason: "CI failure", feedback: "lint failed",
      evidenceKey: "check_run:o/r#5:7", headSha: "aaaa1111",
    };
    await enqueuePrFixItem(client, input);
    await markPrFixItem(client, { repo: "o/r", pr: 5, status: "FIXED", note: "pushed fix" });

    const again = await enqueuePrFixItem(client, { ...input, headSha: "bbbb2222" });

    expect(again.status).toBe("FIXED");
  });

  it("a recorded review-owned wait never suppresses non-review recovery: check evidence at an unchanged row head reopens", async () => {
    // The wait retires REVIEW evidence only. Coupling check recovery to a
    // recorded wait would make every FIXED item's CI recovery depend on
    // reviewer approval (#1871 review).
    const client = makeClient();
    const input = {
      repo: "o/r", pr: 6, lane: "NORMAL", type: "CHECK_FAILURE",
      reason: "CI failure", feedback: "lint failed",
      evidenceKey: "check_run:o/r#6:8", headSha: "aaaa1111",
    };
    await enqueuePrFixItem(client, input);
    await enqueuePrFixItem(client, { ...input, headSha: "bbbb2222" });
    await markPrFixItem(client, { repo: "o/r", pr: 6, status: "FIXED", note: "pushed fix" });
    client.items[0].reviewWaitHeadSha = "bbbb2222";

    const reopened = await enqueuePrFixItem(client, { ...input, headSha: "bbbb2222" });

    expect(reopened.status).toBe("QUEUED");
  });
});

describe("buildPrFixBlockedContext", () => {
  it("derives workerExecutions and lastAttemptSummary from the item/feedback", async () => {
    const client = makeClient();
    const item = { repo: "org/repo", pr: 7, feedback: ["first attempt", "final attempt"], fixAttempts: 4 };
    const context = await buildPrFixBlockedContext(client, item);
    expect(context.workerExecutions).toBe(4);
    expect(context.enqueueRows).toBe(0);
    expect(context.lastAttemptSummary).toBe("final attempt");
    // The enqueue/feedback row count is never emitted as totalAttempts (#1218).
    expect(context.totalAttempts).toBeUndefined();
  });

  it("records the BLOCKED mark note as the final failure signature and groups attempts by lane", async () => {
    const client = makeClient();
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 7, lane: "NORMAL", reason: "ci failure", feedback: "first", evidenceKey: "k1",
    });
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 7, lane: "ESCALATED", reason: "still failing", feedback: "second", evidenceKey: "k2",
    });
    await markPrFixItem(client, { repo: "org/repo", pr: 7, status: "BLOCKED", note: "tests failed after 3 attempts" });
    const item = client.items.find((i) => i.pr === 7);
    const context = await buildPrFixBlockedContext(client, item);
    expect(context.finalFailureSignature).toBe("tests failed after 3 attempts");
    expect(context.attemptsByLane).toEqual({ NORMAL: 1, ESCALATED: 1 });
    expect(context.enqueueRows).toBe(2);
    expect(context.workerExecutions).toBe(item.fixAttempts);
  });

  it("extracts and dedupes failing run links from feedback", async () => {
    const client = makeClient();
    const item = {
      repo: "org/repo",
      pr: 7,
      feedback: [
        "run: https://github.com/org/repo/actions/runs/1",
        "again https://github.com/org/repo/actions/runs/1",
      ],
    };
    const context = await buildPrFixBlockedContext(client, item);
    expect(context.failingRunLinks).toEqual(["https://github.com/org/repo/actions/runs/1"]);
  });

  it("uses the history enqueue count for enqueueRows, never totalAttempts", async () => {
    // Raise the stagnation cap out of the way — this test exercises history-based
    // enqueue counting, not the #1001-derived stagnation bound (which would otherwise park the
    // later attempts).
    const prev = process.env.PR_FIX_MAX_STAGNATION;
    process.env.PR_FIX_MAX_STAGNATION = "100";
    try {
      const client = makeClient();
      for (let i = 0; i < 13; i += 1) {
        await enqueuePrFixItem(client, {
          repo: "org/repo",
          pr: 8,
          lane: "NORMAL",
          reason: `failure ${i}`,
          feedback: `attempt ${i}`,
          evidenceKey: `k${i}`,
        });
      }

      const context = await buildPrFixBlockedContext(client, client.items.find((item) => item.pr === 8));
      expect(context.enqueueRows).toBe(13);
      expect(context.attemptsByLane).toEqual({ NORMAL: 13 });
      expect(context.totalAttempts).toBeUndefined();
    } finally {
      if (prev === undefined) delete process.env.PR_FIX_MAX_STAGNATION;
      else process.env.PR_FIX_MAX_STAGNATION = prev;
    }
  });

  it("returns no per-lane/signature data when absent (backwards compatible)", async () => {
    const client = makeClient();
    const context = await buildPrFixBlockedContext(client, { repo: "org/repo", pr: 1, feedback: [] });
    expect(context.workerExecutions).toBeNull();
    expect(context.finalFailureSignature).toBeUndefined();
    expect(context.lastAttemptSummary).toBeUndefined();
    expect(context.failingRunLinks).toBeUndefined();
  });
});

describe("requeuePrFixItem surface cleanup", () => {
  let client: ReturnType<typeof makeClient>;

  beforeEach(() => {
    client = makeClient();
    surfacingMocks.surfacePrFixRequeued.mockReset();
    surfacingMocks.surfacePrFixRequeued.mockResolvedValue({ labelRemoved: true, commentUpdated: true, errors: [] });
  });

  it("requeues a BLOCKED item and calls surfacePrFixRequeued cleanup", async () => {
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 70, lane: "NEEDS_HUMAN", reason: "blocked", feedback: "f", evidenceKey: "k1",
    });
    await markPrFixItem(client, { repo: "org/repo", pr: 70, status: "BLOCKED", note: "tombstone" });
    surfacingMocks.surfacePrFixRequeued.mockClear();

    const item = await requeuePrFixItem(client, { repo: "org/repo", pr: 70, note: "back to work" });

    expect(item?.status).toBe("QUEUED");
    expect(surfacingMocks.surfacePrFixRequeued).toHaveBeenCalledTimes(1);
    expect(surfacingMocks.surfacePrFixRequeued).toHaveBeenCalledWith("org/repo", 70, "back to work");
  });

  it("preserves the terminal guard and skips cleanup on a merged/closed PR", async () => {
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 71, lane: "NEEDS_HUMAN", reason: "blocked", feedback: "f", evidenceKey: "k1",
    });
    await markPrFixItem(client, { repo: "org/repo", pr: 71, status: "BLOCKED" });
    surfacingMocks.surfacePrFixRequeued.mockClear();

    await expect(requeuePrFixItem(client, { repo: "org/repo", pr: 71, isPrMergedOrClosed: true }))
      .rejects.toThrow("upstream PR is merged or closed");
    expect(surfacingMocks.surfacePrFixRequeued).not.toHaveBeenCalled();
  });

  it("preserves the wrong-status guard and skips cleanup for a STALE item", async () => {
    // FIXED items are now requeueable (#940); STALE remains terminal because
    // the upstream PR is gone (merged/closed).
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 72, lane: "NORMAL", reason: "queued", feedback: "f", evidenceKey: "k1",
    });
    await markPrFixItem(client, { repo: "org/repo", pr: 72, status: "STALE" });
    surfacingMocks.surfacePrFixRequeued.mockClear();

    await expect(requeuePrFixItem(client, { repo: "org/repo", pr: 72 }))
      .rejects.toThrow("not BLOCKED, PARKED, or FIXED");
    expect(surfacingMocks.surfacePrFixRequeued).not.toHaveBeenCalled();
  });

  it("requeues a FIXED item as a single-call recovery (#940)", async () => {
    // Recovery used to require two calls: mark BLOCKED, then requeue. The
    // BLOCKED step was a lie about the state and flipped the lane to
    // NEEDS_HUMAN. A FIXED item whose PR head hasn't moved should reopen
    // in one honest call.
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 80, lane: "NORMAL", reason: "review nit", feedback: "f", evidenceKey: "k1",
      headSha: "deadbeef",
    });
    await markPrFixItem(client, { repo: "org/repo", pr: 80, status: "FIXED", note: "foreman reported done" });
    surfacingMocks.surfacePrFixRequeued.mockClear();

    const item = await requeuePrFixItem(client, { repo: "org/repo", pr: 80, note: "no progress" });

    expect(item?.status).toBe("QUEUED");
    expect(item?.lane).toBe("NORMAL");
    expect(surfacingMocks.surfacePrFixRequeued).toHaveBeenCalledTimes(1);
    // History records both the source status and the #940 tag so an audit
    // can tell this came from a no-progress FIXED tombstone.
    const lastHistory = client.history.at(-1);
    expect(lastHistory).toMatchObject({
      action: "requeue",
      status: "QUEUED",
      lane: "NORMAL",
    });
    expect(lastHistory.note).toContain("FIXED");
    expect(lastHistory.note).toContain("940");
  });

  it("cleanup failure does not fail the requeue", async () => {
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 73, lane: "NEEDS_HUMAN", reason: "blocked", feedback: "f", evidenceKey: "k1",
    });
    await markPrFixItem(client, { repo: "org/repo", pr: 73, status: "BLOCKED" });
    surfacingMocks.surfacePrFixRequeued.mockRejectedValue(new Error("network down"));

    const item = await requeuePrFixItem(client, { repo: "org/repo", pr: 73 });

    expect(item?.status).toBe("QUEUED");
  });

  it("requeue clears the recorded post-dispatch evidence keys and bumps the generation (#1119)", async () => {
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 74, lane: "NORMAL", reason: "blocked", feedback: "f", evidenceKey: "k1",
    });
    await markPrFixItem(client, { repo: "org/repo", pr: 74, status: "BLOCKED" });
    // Post-dispatch evidence stamped on the row (a stale check that did not
    // actionably reopen the BLOCKED settlement) must not carry into the
    // fresh operator-requeued attempt.
    client.items[0].postDispatchEvidenceKeys = ["check_run:org/repo#74:5@aaaa1111"];

    const item = await requeuePrFixItem(client, { repo: "org/repo", pr: 74, note: "try again" });

    expect(item?.status).toBe("QUEUED");
    expect(item?.generation).toBe(2);
    expect(item?.postDispatchEvidenceKeys).toEqual([]);
  });
});

describe("markPrFixItem head SHA guard (#940)", () => {
  beforeEach(() => {
    surfacingMocks.surfacePrFixBlocked.mockClear();
    githubPrsMocks.fetchPullRequestHeadSha.mockReset();
    // Default to "head moved" so the rest of the test file is unaffected
    // unless an individual test overrides this.
    githubPrsMocks.fetchPullRequestHeadSha.mockResolvedValue("newsha");
  });

  it("marks FIXED normally when the recorded headSha matches a different current head", async () => {
    const client = makeClient();
    await enqueuePrFixItem(client, {
      repo: "misospace/miso-gallery", pr: 467, lane: "NORMAL", reason: "r", feedback: "f",
      evidenceKey: "k1", headSha: "efc36e3d",
    });
    githubPrsMocks.fetchPullRequestHeadSha.mockResolvedValue("newsha");

    const fixed = await markPrFixItem(client, {
      repo: "misospace/miso-gallery", pr: 467, status: "FIXED", note: "pushed",
    });

    expect(fixed.mutated).toBe(true);
    expect(mutatedItem(fixed)?.status).toBe("FIXED");
    expect(githubPrsMocks.fetchPullRequestHeadSha).toHaveBeenCalledWith(
      "misospace/miso-gallery", 467,
    );
  });

  it("refuses FIXED and rolls back to QUEUED when the PR head SHA has not moved", async () => {
    // Worked example from #940: workload reported success but pushed nothing.
    const client = makeClient();
    await enqueuePrFixItem(client, {
      repo: "misospace/miso-gallery", pr: 467, lane: "NORMAL", reason: "r", feedback: "f",
      evidenceKey: "k1", headSha: "efc36e3d",
    });
    githubPrsMocks.fetchPullRequestHeadSha.mockResolvedValue("efc36e3d");

    const result = await markPrFixItem(client, {
      repo: "misospace/miso-gallery", pr: 467, status: "FIXED", note: "foreman reported done",
    });

    expect(result.mutated).toBe(true);
    expect(mutatedItem(result)?.status).toBe("QUEUED");
    expect(mutatedItem(result)?.lane).toBe("NORMAL");
    // A refusal note is recorded in history for the audit log.
    const last = client.history.at(-1);
    expect(last).toMatchObject({ action: "mark", status: "QUEUED", lane: "NORMAL" });
    expect(last.note ?? "").toContain("Refused FIXED");
    expect(last.note ?? "").toContain("940");
  });

  it("accepts FIXED when the item has no recorded headSha (legacy rows)", async () => {
    // Pre-#940 rows were enqueued without headSha. The guard cannot run;
    // accept rather than strand the PR.
    const client = makeClient();
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 1, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "k1",
    });
    // No headSha was passed at enqueue.
    expect(client.items[0].headSha).toBeUndefined();

    const fixed = await markPrFixItem(client, { repo: "org/repo", pr: 1, status: "FIXED" });

    expect(fixed.mutated).toBe(true);
    expect(mutatedItem(fixed)?.status).toBe("FIXED");
    // Guard should not have run — no comparison possible without a record.
    expect(githubPrsMocks.fetchPullRequestHeadSha).not.toHaveBeenCalled();
  });

  it("accepts FIXED when the GitHub head SHA fetch fails (best-effort guard)", async () => {
    const client = makeClient();
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 1, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "k1",
      headSha: "oldsha",
    });
    githubPrsMocks.fetchPullRequestHeadSha.mockRejectedValue(new Error("network timeout"));

    const fixed = await markPrFixItem(client, { repo: "org/repo", pr: 1, status: "FIXED" });

    expect(fixed.mutated).toBe(true);
    expect(mutatedItem(fixed)?.status).toBe("FIXED");
  });

  it("accepts FIXED when GitHub returns null for head SHA", async () => {
    const client = makeClient();
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 1, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "k1",
      headSha: "oldsha",
    });
    githubPrsMocks.fetchPullRequestHeadSha.mockResolvedValue(null);

    const fixed = await markPrFixItem(client, { repo: "org/repo", pr: 1, status: "FIXED" });

    expect(fixed.mutated).toBe(true);
    expect(mutatedItem(fixed)?.status).toBe("FIXED");
  });

  it("does NOT run the head SHA guard for non-FIXED transitions", async () => {
    // BLOCKED, QUEUED, and STALE must not pay the GitHub round-trip.
    const client = makeClient();
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 1, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "k1",
      headSha: "oldsha",
    });

    await markPrFixItem(client, { repo: "org/repo", pr: 1, status: "BLOCKED" });
    await markPrFixItem(client, { repo: "org/repo", pr: 1, status: "QUEUED" });

    expect(githubPrsMocks.fetchPullRequestHeadSha).not.toHaveBeenCalled();
  });
});

describe("#1121 already_addressed settlement", () => {
  let client: ReturnType<typeof makeClient>;

  beforeEach(() => {
    client = makeClient();
    surfacingMocks.surfacePrFixBlocked.mockReset();
    surfacingMocks.surfacePrFixBlocked.mockResolvedValue({ labelApplied: true, commentPosted: true, errors: [] });
    surfacingMocks.surfacePrFixParked.mockReset();
    surfacingMocks.surfacePrFixParked.mockResolvedValue({ commentPosted: true, commentUpdated: false, skippedTerminal: false, errors: [] });
    surfacingMocks.surfacePrFixRequeued.mockReset();
    surfacingMocks.surfacePrFixRequeued.mockResolvedValue({ labelRemoved: true, commentUpdated: true, errors: [] });
    githubPrsMocks.fetchPullRequestHeadSha.mockReset();
    githubPrsMocks.fetchPullRequestHeadSha.mockResolvedValue(null);
  });

  it("settles to FIXED without the #940 head guard and records the evidence", async () => {
    await enqueuePrFixItem(client, {
      repo: "acme/widgets", pr: 1121, lane: "NORMAL", reason: "r", feedback: "f",
      evidenceKey: "k1", headSha: "abc1234",
    });
    githubPrsMocks.fetchPullRequestHeadSha.mockResolvedValue("abc1234");

    const result = await markPrFixItem(client, {
      repo: "acme/widgets", pr: 1121, status: "FIXED",
      alreadyAddressed: true, evidence: "addressed in commit abc1234",
    });

    expect(result.mutated).toBe(true);
    expect(mutatedItem(result)?.status).toBe("FIXED");
    const last = client.history.at(-1);
    expect(last).toMatchObject({ action: "mark" });
    expect(last.note ?? "").toContain("already_addressed");
    expect(last.note ?? "").toContain("1121");
    expect(last.note ?? "").toContain("addressed in commit abc1234");
  });

  it("a plain FIXED with an unmoved head is STILL refused by the #940 guard (invariant)", async () => {
    const fresh = makeClient();
    await enqueuePrFixItem(fresh, {
      repo: "acme/widgets", pr: 1121, lane: "NORMAL", reason: "r", feedback: "f",
      evidenceKey: "k1", headSha: "abc1234",
    });
    githubPrsMocks.fetchPullRequestHeadSha.mockResolvedValue("abc1234");

    const result = await markPrFixItem(fresh, {
      repo: "acme/widgets", pr: 1121, status: "FIXED",
    });

    expect(mutatedItem(result)?.status).toBe("QUEUED");
    const last = fresh.history.at(-1);
    expect(last.note ?? "").toContain("Refused FIXED");
    expect(last.note ?? "").toContain("940");
  });

  it("new evidence reopens an already_addressed item as a fresh attempt", async () => {
    await enqueuePrFixItem(client, {
      repo: "acme/widgets", pr: 1121, lane: "NORMAL", reason: "r", feedback: "f",
      evidenceKey: "k1", headSha: "abc1234",
    });
    githubPrsMocks.fetchPullRequestHeadSha.mockResolvedValue("abc1234");
    const fixed = await markPrFixItem(client, {
      repo: "acme/widgets", pr: 1121, status: "FIXED",
      alreadyAddressed: true, evidence: "done already",
    });
    expect(mutatedItem(fixed)?.status).toBe("FIXED");

    const reopened = await enqueuePrFixItem(client, {
      repo: "acme/widgets", pr: 1121, lane: "NORMAL", reason: "r", feedback: "new review",
      evidenceKey: "k2", headSha: "abc1234",
    });
    expect(reopened.status).toBe("QUEUED");
    expect(reopened.generation).toBe(2);
    expect(reopened.fixAttempts).toBe(2);
  });

  it("a repeated already_addressed disagreement with an unchanged head is bounded to PARKED at the cap (#1218)", async () => {
    const prevCap = process.env.PR_FIX_MAX_STAGNATION;
    process.env.PR_FIX_MAX_STAGNATION = "3";
    try {
      const fresh = makeClient();
      await enqueuePrFixItem(fresh, {
        repo: "acme/widgets", pr: 1121, lane: "NORMAL", reason: "r", feedback: "f",
        evidenceKey: "k1", headSha: "h",
      });
      githubPrsMocks.fetchPullRequestHeadSha.mockResolvedValue("h");

      let enq: any;
      for (let i = 0; i < 12; i += 1) {
        enq = await enqueuePrFixItem(fresh, {
          repo: "acme/widgets", pr: 1121, lane: "NORMAL", reason: "r", feedback: "f",
          evidenceKey: "k1", headSha: "h",
        });
        if (enq.status === "PARKED") break;
        await markPrFixItem(fresh, {
          repo: "acme/widgets", pr: 1121, status: "FIXED", alreadyAddressed: true,
        });
      }

      expect(enq.status).toBe("PARKED");
      const row = await fresh.prFixQueueItem.findUnique({ where: { repo_pr: { repo: "acme/widgets", pr: 1121 } } });
      expect(row.status).toBe("PARKED");
      expect(row.lane).toBe("NORMAL");
      expect(row.outcome).toBe("no_progress");
    } finally {
      if (prevCap === undefined) delete process.env.PR_FIX_MAX_STAGNATION;
      else process.env.PR_FIX_MAX_STAGNATION = prevCap;
    }
  });
});

describe("attempt baseline + generation-conditional writes (#1074)", () => {
  let client: ReturnType<typeof makeClient>;

  beforeEach(() => {
    client = makeClient();
    surfacingMocks.surfacePrFixBlocked.mockReset();
    surfacingMocks.surfacePrFixBlocked.mockResolvedValue({ labelApplied: true, commentPosted: true, errors: [] });
    surfacingMocks.surfacePrFixParked.mockReset();
    surfacingMocks.surfacePrFixParked.mockResolvedValue({ commentPosted: true, commentUpdated: false, skippedTerminal: false, errors: [] });
    githubPrsMocks.fetchPullRequestHeadSha.mockReset();
    // Default to "head moved" so the guard passes unless a test overrides.
    githubPrsMocks.fetchPullRequestHeadSha.mockResolvedValue("movedsha");
  });

  it("captures attemptHeadSha from headSha on a fresh enqueue", async () => {
    const item = await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 92, lane: "NORMAL", reason: "r", feedback: "f",
      evidenceKey: "k1", headSha: "abc123",
    });
    expect(item.attemptHeadSha).toBe("abc123");
    expect(item.headSha).toBe("abc123");
  });

  it("re-baselines attemptHeadSha when new evidence reopens a resolved item", async () => {
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 93, lane: "NORMAL", reason: "r", feedback: "f",
      evidenceKey: "k1", headSha: "oldsha",
    });
    expect(client.items[0].attemptHeadSha).toBe("oldsha");
    // Resolve the item (head moved, so the guard passes).
    githubPrsMocks.fetchPullRequestHeadSha.mockResolvedValue("newsha");
    await markPrFixItem(client, { repo: "org/repo", pr: 93, status: "FIXED" });

    // New evidence reopens it as a fresh attempt with a new head baseline.
    const reopened = await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 93, lane: "NORMAL", reason: "new round", feedback: "f2",
      evidenceKey: "k2", headSha: "newer",
    });
    expect(reopened.status).toBe("QUEUED");
    expect(reopened.attemptHeadSha).toBe("newer");
  });

  it("exposes attemptHeadSha on the agent-queue item", async () => {
    const item = await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 94, lane: "NORMAL", reason: "r", feedback: "f",
      evidenceKey: "k1", headSha: "base42",
    });
    const queued = toAgentQueuePrFixItem(item);
    expect(queued.attemptHeadSha).toBe("base42");
    expect(queued.headSha).toBe("base42");
  });

  it("refuses a generation-conditional FIXED via updateMany when the head is unchanged", async () => {
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 90, lane: "NORMAL", reason: "r", feedback: "f",
      evidenceKey: "k1", headSha: "base",
    });
    expect(client.items[0].generation).toBe(1);
    // Head has not moved since the attempt baseline.
    githubPrsMocks.fetchPullRequestHeadSha.mockResolvedValue("base");

    const result = await markPrFixItem(client, {
      repo: "org/repo", pr: 90, status: "FIXED", note: "reported done",
      expectedGeneration: 1,
    });

    // The refusal re-queues as a fresh attempt (generation bumped); the
    // conditional write matched the row, so the result is mutated.
    expect(result.mutated).toBe(true);
    expect(mutatedItem(result)?.status).toBe("QUEUED");
    expect(mutatedItem(result)?.generation).toBe(2);
  });

  it("skips a generation-conditional mark when the generation no longer matches", async () => {
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 91, lane: "NORMAL", reason: "r", feedback: "f",
      evidenceKey: "k1",
    });
    // Simulate a concurrent re-issue: the row is now at generation 2.
    client.items[0].generation = 2;

    // The worker's report carries the stale generation-1 token.
    const result = await markPrFixItem(client, {
      repo: "org/repo", pr: 91, status: "BLOCKED", note: "stale report",
      expectedGeneration: 1,
    });

    // No mutation: the conditional write matches nothing.
    expect(result).toEqual({ mutated: false, reason: "generation-mismatch" });
    expect(client.items[0].status).toBe("QUEUED");
    expect(client.items[0].generation).toBe(2);
  });

  it("returns not-found for a mark of an unknown item without mutating", async () => {
    const result = await markPrFixItem(client, {
      repo: "org/repo", pr: 999, status: "FIXED",
    });
    expect(result).toEqual({ mutated: false, reason: "not-found" });
    expect(client.items).toHaveLength(0);
  });
});

// The issue's Done-when areas that the existing suite did not cover:
// in-flight enrichment, no-progress re-baselining, late/duplicate reports,
// commit-time races, and the pre-#1074 baseline fallback.
describe("settlement races and baseline fallback (#1074)", () => {
  let client: ReturnType<typeof makeClient>;

  beforeEach(() => {
    client = makeClient();
    surfacingMocks.surfacePrFixBlocked.mockReset();
    surfacingMocks.surfacePrFixBlocked.mockResolvedValue({ labelApplied: true, commentPosted: true, errors: [] });
    surfacingMocks.surfacePrFixParked.mockReset();
    surfacingMocks.surfacePrFixParked.mockResolvedValue({ commentPosted: true, commentUpdated: false, skippedTerminal: false, errors: [] });
    githubPrsMocks.fetchPullRequestHeadSha.mockReset();
    githubPrsMocks.fetchPullRequestHeadSha.mockResolvedValue("movedsha");
    githubPrsMocks.fetchPullRequestMergeState.mockReset();
    githubPrsMocks.fetchPullRequestMergeState.mockResolvedValue({ mergeableState: null, mergeable: null });
  });

  it("keeps the attempt baseline stable when new evidence enriches an in-flight item, and settles without erasing the new feedback", async () => {
    // The worker picks the attempt up: QUEUED at generation 1, the
    // per-attempt baseline is the head the sync observed at dispatch.
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 95, lane: "NORMAL", reason: "r", feedback: "f1",
      evidenceKey: "k1", headSha: "H1",
    });
    expect(client.items[0].status).toBe("QUEUED");
    expect(client.items[0].generation).toBe(1);
    expect(client.items[0].attemptHeadSha).toBe("H1");

    // A fresh review lands while the worker is mid-work: new evidence, new
    // head. The item is already QUEUED, so this enriches the SAME attempt —
    // no generation bump, and the immutable baseline must stay H1.
    const enriched = await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 95, lane: "NORMAL", reason: "r2", feedback: "f2",
      evidenceKey: "k2", headSha: "H2",
    });
    expect(enriched.status).toBe("QUEUED");
    expect(enriched.generation).toBe(1);
    expect(enriched.headSha).toBe("H2");
    expect(enriched.attemptHeadSha).toBe("H1"); // baseline unchanged

    // The in-flight report settles against the ORIGINAL token. The head
    // moved H1 → H2, so the guard compares against the attempt baseline
    // (H1) and passes.
    githubPrsMocks.fetchPullRequestHeadSha.mockResolvedValue("H2");
    const result = await markPrFixItem(client, {
      repo: "org/repo", pr: 95, status: "FIXED", note: "pushed fix",
      expectedGeneration: 1,
    });

    expect(result.mutated).toBe(true);
    expect(mutatedItem(result)?.status).toBe("FIXED");
    // Settlement must not erase the newer feedback recorded mid-flight.
    expect(client.items[0].feedback).toEqual(["f1", "f2"]);
    expect(client.items[0].evidenceKeys).toEqual(["k1", "k2"]);
    expect(client.history.at(-1)).toMatchObject({ action: "mark", status: "FIXED" });
  });

  it("reopens a no-progress FIXED item with a new generation and a fresh attempt baseline", async () => {
    const input = {
      repo: "org/repo", pr: 96, lane: "NORMAL", reason: "r", feedback: "f",
      evidenceKey: "k1", headSha: "H1",
    };
    await enqueuePrFixItem(client, input);
    githubPrsMocks.fetchPullRequestHeadSha.mockResolvedValue("H-moved");
    await markPrFixItem(client, { repo: "org/repo", pr: 96, status: "FIXED" });
    expect(client.items[0].generation).toBe(1);

    // Same evidence, head never moved → untrusted tombstone: the item
    // reopens as a fresh dispatchable attempt with a re-baselined head.
    const reopened = await enqueuePrFixItem(client, input);
    expect(reopened.status).toBe("QUEUED");
    expect(reopened.generation).toBe(2);
    expect(reopened.attemptHeadSha).toBe("H1");
  });

  it("skips a late report carrying a superseded attempt token without any writes", async () => {
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 97, lane: "NORMAL", reason: "r", feedback: "f",
      evidenceKey: "k1", headSha: "H1",
    });
    githubPrsMocks.fetchPullRequestHeadSha.mockResolvedValue("H-moved");
    await markPrFixItem(client, { repo: "org/repo", pr: 97, status: "FIXED" });
    // No-progress re-issue: the row is now at generation 2.
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 97, lane: "NORMAL", reason: "r", feedback: "f",
      evidenceKey: "k1", headSha: "H1",
    });
    expect(client.items[0].generation).toBe(2);

    // The superseded worker's report finally lands, still carrying
    // generation 1.
    githubPrsMocks.fetchPullRequestHeadSha.mockClear();
    githubPrsMocks.fetchPullRequestMergeState.mockClear();
    const historyBefore = client.history.length;
    const lateReport = await resolvePrFixFromAgentReport({
      client: client as PrFixQueueClient,
      repoFullName: "org/repo",
      pullRequestNumber: 97,
      outcome: "pr_updated",
      attempt: { itemId: client.items[0].id, generation: 1 },
    });

    expect(lateReport.matched).toBe(true);
    expect(lateReport.action).toBe("skipped");
    expect(lateReport.reason).toContain("stale attempt generation");
    // Zero writes: no item mutation, no history row, no GitHub round-trips.
    expect(client.items[0].status).toBe("QUEUED");
    expect(client.items[0].generation).toBe(2);
    expect(client.history.length).toBe(historyBefore);
    expect(githubPrsMocks.fetchPullRequestHeadSha).not.toHaveBeenCalled();
    expect(githubPrsMocks.fetchPullRequestMergeState).not.toHaveBeenCalled();
  });

  it("skips settlement when a concurrent re-issue lands between the read and the conditional write", async () => {
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 98, lane: "NORMAL", reason: "r", feedback: "f",
      evidenceKey: "k1", headSha: "H1",
    });

    // Simulate the race: the resolver's read sees generation 1, but a
    // concurrent re-issue bumps the row just before the conditional
    // commit-time write, so the generation-qualified updateMany matches
    // nothing.
    const originalUpdateMany = client.prFixQueueItem.updateMany;
    let raced = false;
    client.prFixQueueItem.updateMany = async ({ where, data }: any) => {
      if (!raced && where.generation === 1) {
        raced = true;
        const idx = client.items.findIndex((i) => i.id === where.id);
        client.items[idx] = { ...client.items[idx], generation: 2 };
      }
      return originalUpdateMany({ where, data });
    };

    githubPrsMocks.fetchPullRequestMergeState.mockResolvedValueOnce({ mergeable: true, mergeableState: "CLEAN" });
    const historyBefore = client.history.length;
    const result = await resolvePrFixFromAgentReport({
      client: client as PrFixQueueClient,
      repoFullName: "org/repo",
      pullRequestNumber: 98,
      outcome: "pr_updated",
      attempt: { itemId: client.items[0].id, generation: 1 },
    });

    expect(raced).toBe(true);
    expect(result.matched).toBe(true);
    expect(result.action).toBe("skipped");
    expect(result.reason).toContain("generation-mismatch");
    // The conditional write matched nothing: no status flip, no history row.
    expect(client.items[0].status).toBe("QUEUED");
    expect(client.items[0].generation).toBe(2);
    expect(client.history.length).toBe(historyBefore);
    // Nothing runs after the skip: the merge check and the head check are
    // the only GitHub calls.
    expect(githubPrsMocks.fetchPullRequestMergeState).toHaveBeenCalledTimes(1);
    expect(githubPrsMocks.fetchPullRequestHeadSha).toHaveBeenCalledTimes(1);
  });

  it("uses the mutable headSha as the baseline for legacy rows: unchanged head → refused", async () => {
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 99, lane: "NORMAL", reason: "r", feedback: "f",
      evidenceKey: "k1", headSha: "H1",
    });
    // Pre-#1074 row: no per-attempt baseline column.
    client.items[0].attemptHeadSha = null;

    githubPrsMocks.fetchPullRequestHeadSha.mockResolvedValue("H1");
    const result = await markPrFixItem(client, { repo: "org/repo", pr: 99, status: "FIXED" });

    expect(result.mutated).toBe(true);
    expect(mutatedItem(result)?.status).toBe("QUEUED");
    expect(mutatedItem(result)?.generation).toBe(2);
    expect(client.history.at(-1).note ?? "").toContain("Refused FIXED");
    expect(client.history.at(-1).note ?? "").toContain("recorded=H1");
  });

  it("settles a legacy row via the headSha fallback when the head moved", async () => {
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 99, lane: "NORMAL", reason: "r", feedback: "f",
      evidenceKey: "k1", headSha: "H1",
    });
    client.items[0].attemptHeadSha = null;

    githubPrsMocks.fetchPullRequestHeadSha.mockResolvedValue("H2");
    const result = await markPrFixItem(client, {
      repo: "org/repo", pr: 99, status: "FIXED", note: "pushed the fix",
    });

    expect(result.mutated).toBe(true);
    expect(mutatedItem(result)?.status).toBe("FIXED");
    expect(client.history.at(-1).note ?? "").toContain("pushed");
  });

  it("accepts FIXED when the row has no baseline at all (no-record)", async () => {
    // Legacy row: neither headSha nor attemptHeadSha recorded.
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 100, lane: "NORMAL", reason: "r", feedback: "f",
      evidenceKey: "k1",
    });
    expect(client.items[0].attemptHeadSha).toBeNull();
    expect(client.items[0].headSha).toBeUndefined();

    const result = await markPrFixItem(client, { repo: "org/repo", pr: 100, status: "FIXED" });

    expect(result.mutated).toBe(true);
    expect(mutatedItem(result)?.status).toBe("FIXED");
    // With no record to compare against, the guard must not even hit GitHub.
    expect(githubPrsMocks.fetchPullRequestHeadSha).not.toHaveBeenCalled();
  });
});

describe("parseMarkPrFixInput generation (#1074)", () => {
  it("passes a valid integer generation through as expectedGeneration", () => {
    const input = parseMarkPrFixInput({ repo: "org/repo", pr: 1, status: "FIXED", generation: 3 });
    if ("error" in input) throw new Error(input.error);
    expect(input).toEqual({ repo: "org/repo", pr: 1, status: "FIXED", note: null, expectedGeneration: 3, attemptHeadSha: null });
  });

  it("passes attemptHeadSha through when provided", () => {
    const input = parseMarkPrFixInput({ repo: "org/repo", pr: 1, status: "QUEUED", generation: 2, attemptHeadSha: "abc1234" });
    if ("error" in input) throw new Error(input.error);
    expect(input.expectedGeneration).toBe(2);
    expect(input.attemptHeadSha).toBe("abc1234");
  });

  it("trims and accepts a valid attemptHeadSha", () => {
    const input = parseMarkPrFixInput({ repo: "org/repo", pr: 1, status: "FIXED", attemptHeadSha: "  abc123def456  " });
    if ("error" in input) throw new Error(input.error);
    expect(input.attemptHeadSha).toBe("abc123def456");
  });

  it("rejects an attemptHeadSha that is not a git SHA", () => {
    expect(parseMarkPrFixInput({ repo: "org/repo", pr: 1, status: "FIXED", attemptHeadSha: "not-a-sha" })).toEqual({ error: "Invalid attemptHeadSha" });
  });

  it("rejects a too-short attemptHeadSha", () => {
    expect(parseMarkPrFixInput({ repo: "org/repo", pr: 1, status: "FIXED", attemptHeadSha: "abc12" })).toEqual({ error: "Invalid attemptHeadSha" });
  });

  it("rejects a non-string attemptHeadSha", () => {
    expect(parseMarkPrFixInput({ repo: "org/repo", pr: 1, status: "FIXED", attemptHeadSha: 1234567 })).toEqual({ error: "Invalid attemptHeadSha" });
  });

  it("rejects a non-integer generation", () => {
    expect(parseMarkPrFixInput({ repo: "org/repo", pr: 1, status: "FIXED", generation: 1.5 })).toEqual({ error: "generation must be an integer >= 1" });
  });

  it("rejects a generation below 1", () => {
    expect(parseMarkPrFixInput({ repo: "org/repo", pr: 1, status: "FIXED", generation: 0 })).toEqual({ error: "generation must be an integer >= 1" });
  });

  it("leaves expectedGeneration undefined when generation is absent", () => {
    const input = parseMarkPrFixInput({ repo: "org/repo", pr: 1, status: "FIXED" });
    if ("error" in input) throw new Error(input.error);
    expect(input.expectedGeneration).toBeUndefined();
  });
});

describe("parseMarkPrFixInput #1121", () => {
  it("passes through alreadyAddressed and trims the evidence", () => {
    const input = parseMarkPrFixInput({ repo: "o/r", pr: 1, status: "FIXED", alreadyAddressed: true, evidence: "  sha123  " });
    if ("error" in input) throw new Error(input.error);
    expect(input.alreadyAddressed).toBe(true);
    expect(input.evidence).toBe("sha123");
  });

  it("rejects alreadyAddressed on a non-FIXED status", () => {
    expect(parseMarkPrFixInput({ repo: "o/r", pr: 1, status: "QUEUED", alreadyAddressed: true })).toEqual({ error: expect.stringContaining("FIXED") });
  });

  it("rejects a non-boolean alreadyAddressed", () => {
    expect(parseMarkPrFixInput({ repo: "o/r", pr: 1, status: "FIXED", alreadyAddressed: "yes" })).toEqual({ error: expect.any(String) });
  });

  it("rejects a non-string evidence", () => {
    expect(parseMarkPrFixInput({ repo: "o/r", pr: 1, status: "FIXED", evidence: 123 })).toEqual({ error: expect.any(String) });
  });

  it("rejects evidence longer than MAX_EVIDENCE_LENGTH", () => {
    const result = parseMarkPrFixInput({
      repo: "o/r", pr: 1, status: "FIXED", evidence: "a".repeat(2001),
    });
    expect(result).toEqual({ error: expect.stringContaining("2000") });
  });
});

describe("stagnation guard counts head-advancing progress, not evidence or rounds (#1543)", () => {
  let client: ReturnType<typeof makeClient>;
  let prev: string | undefined;

  beforeEach(() => {
    client = makeClient();
    prev = process.env.PR_FIX_MAX_STAGNATION;
    process.env.PR_FIX_MAX_STAGNATION = "2";
    surfacingMocks.surfacePrFixBlocked.mockReset();
    surfacingMocks.surfacePrFixBlocked.mockResolvedValue({ labelApplied: true, commentPosted: true, errors: [] });
    surfacingMocks.surfacePrFixParked.mockReset();
    surfacingMocks.surfacePrFixParked.mockResolvedValue({ commentPosted: true, commentUpdated: false, skippedTerminal: false, errors: [] });
    githubPrsMocks.fetchPullRequestHeadSha.mockReset();
    githubPrsMocks.fetchPullRequestHeadSha.mockResolvedValue("movedsha");
  });

  afterEach(() => {
    if (prev === undefined) delete process.env.PR_FIX_MAX_STAGNATION;
    else process.env.PR_FIX_MAX_STAGNATION = prev;
  });

  it("keeps a first-sighting review with many inline comments QUEUED", async () => {
    // One CHANGES_REQUESTED review: six inline comments plus the review
    // itself, all at the same head (misospace/dispatch#1095).
    const keys = [1, 2, 3, 4, 5, 6].map((n) => `review_comment:org/repo#1:${n}`).concat("review:org/repo#1:9");
    let item: any;
    for (const evidenceKey of keys) {
      item = await enqueuePrFixItem(client, {
        repo: "org/repo", pr: 1, lane: "NORMAL", type: "REVIEW_FEEDBACK",
        reason: "review", feedback: evidenceKey, evidenceKey, headSha: "H1",
      });
    }
    expect(item.status).toBe("QUEUED");
    expect(item.lane).toBe("NORMAL");
    expect(item.fixAttempts).toBe(1);
    expect(item.evidenceKeys).toHaveLength(7);
    expect(surfacingMocks.surfacePrFixBlocked).not.toHaveBeenCalled();
  });

  it("keeps a head-advancing loop dispatchable for arbitrarily many rounds (#1543)", async () => {
    // Each round advances authoritative state: the fix lands at a new head
    // and the next review lands on that head. No round count parks this —
    // the retired lifetime cap would have parked it at 2.
    for (let i = 1; i <= 7; i++) {
      const item = await enqueuePrFixItem(client, { repo: "org/repo", pr: 2, lane: "NORMAL", reason: "r", feedback: `f${i}`, evidenceKey: `review:${i}`, headSha: `H${i}` });
      expect(item.status).toBe("QUEUED");
      expect(item.fixAttempts).toBe(i);
      expect(item.stagnationCount).toBe(0);
      await markPrFixItem(client, { repo: "org/repo", pr: 2, status: "fixed" });
    }
    expect(surfacingMocks.surfacePrFixParked).not.toHaveBeenCalled();
  });

  it("operator requeue resets both the attempt count and the stagnation budget (#1543)", async () => {
    await enqueuePrFixItem(client, { repo: "org/repo", pr: 2, lane: "NORMAL", reason: "r", feedback: "f1", evidenceKey: "review:1", headSha: "H1" });
    await markPrFixItem(client, { repo: "org/repo", pr: 2, status: "fixed" });
    // Same evidence at the same head: the #940 reopen consumes stagnation.
    const reopened = await enqueuePrFixItem(client, { repo: "org/repo", pr: 2, lane: "NORMAL", reason: "r", feedback: "f1", evidenceKey: "review:1", headSha: "H1" });
    expect(reopened.status).toBe("QUEUED");
    expect(reopened.stagnationCount).toBe(1);

    await markPrFixItem(client, { repo: "org/repo", pr: 2, status: "blocked" });
    const requeued = await requeuePrFixItem(client, { repo: "org/repo", pr: 2 });
    expect(requeued.fixAttempts).toBe(1);
    expect(requeued.stagnationCount).toBe(0);
  });

  it("a proven progress event resets the stagnation budget mid-loop (#1543)", async () => {
    const prev = process.env.PR_FIX_MAX_STAGNATION;
    process.env.PR_FIX_MAX_STAGNATION = "3";
    try {
      await enqueuePrFixItem(client, { repo: "org/repo", pr: 6, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "review:1", headSha: "H1" });
      await markPrFixItem(client, { repo: "org/repo", pr: 6, status: "fixed" });
      // Two stagnant rounds (same evidence, same head) accrue stagnation…
      for (let expected = 1; expected <= 2; expected++) {
        const reopened = await enqueuePrFixItem(client, { repo: "org/repo", pr: 6, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "review:1", headSha: "H1" });
        expect(reopened.status).toBe("QUEUED");
        expect(reopened.stagnationCount).toBe(expected);
        await markPrFixItem(client, { repo: "org/repo", pr: 6, status: "fixed" });
      }
      // …then the worker pushes a real fix and the next review lands on the
      // newer head: proven progress resets the budget to 0.
      const progressed = await enqueuePrFixItem(client, { repo: "org/repo", pr: 6, lane: "NORMAL", reason: "r", feedback: "f2", evidenceKey: "review:2", headSha: "H2" });
      expect(progressed.status).toBe("QUEUED");
      expect(progressed.stagnationCount).toBe(0);
      // …and stagnation starts counting again from zero.
      await markPrFixItem(client, { repo: "org/repo", pr: 6, status: "fixed" });
      const stagnantAgain = await enqueuePrFixItem(client, { repo: "org/repo", pr: 6, lane: "NORMAL", reason: "r", feedback: "f2", evidenceKey: "review:2", headSha: "H2" });
      expect(stagnantAgain.status).toBe("QUEUED");
      expect(stagnantAgain.stagnationCount).toBe(1);
      expect(surfacingMocks.surfacePrFixParked).not.toHaveBeenCalled();
    } finally {
      if (prev === undefined) delete process.env.PR_FIX_MAX_STAGNATION;
      else process.env.PR_FIX_MAX_STAGNATION = prev;
    }
  });

  it("counts refused no-push runs and parks the PR past the stagnation cap (#1218, #1543)", async () => {
    await enqueuePrFixItem(client, { repo: "org/repo", pr: 3, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "review:1", headSha: "H1" });
    githubPrsMocks.fetchPullRequestHeadSha.mockResolvedValue("H1");

    const retried = await markPrFixItem(client, { repo: "org/repo", pr: 3, status: "FIXED", expectedGeneration: 1 });
    expect(mutatedItem(retried).status).toBe("QUEUED");
    expect(mutatedItem(retried).fixAttempts).toBe(2);
    expect(mutatedItem(retried).stagnationCount).toBe(1);

    const capped = await markPrFixItem(client, { repo: "org/repo", pr: 3, status: "FIXED", expectedGeneration: 2 });
    expect(mutatedItem(capped).status).toBe("PARKED");
    expect(mutatedItem(capped).lane).toBe("NORMAL");
    expect(mutatedItem(capped).outcome).toBe("no_progress");
    expect(mutatedItem(capped).generation).toBe(2);
    expect(mutatedItem(capped).stagnationCount).toBe(2);
    expect(client.history.at(-1)).toMatchObject({ status: "PARKED", lane: "NORMAL", outcome: "no_progress" });
    expect(client.history.at(-1).note).toContain("Refused FIXED");
    expect(client.history.at(-1).note).toContain("Stagnation budget exhausted at 2 consecutive attempts");
    expect(client.history.at(-1).note).toContain("PR_FIX_MAX_STAGNATION=2");
    expect(surfacingMocks.surfacePrFixParked).toHaveBeenCalledTimes(1);
    expect(surfacingMocks.surfacePrFixBlocked).not.toHaveBeenCalled();
  });

  it("counts a mark back to QUEUED as an attempt and resets the stagnation budget (#1543)", async () => {
    await enqueuePrFixItem(client, { repo: "org/repo", pr: 4, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "review:1", headSha: "H1" });
    await markPrFixItem(client, { repo: "org/repo", pr: 4, status: "blocked" });

    const queued = mutatedItem(await markPrFixItem(client, { repo: "org/repo", pr: 4, status: "queued" }));
    expect(queued.status).toBe("QUEUED");
    expect(queued.fixAttempts).toBe(2);
    expect(queued.stagnationCount).toBe(0);

    // The head keeps advancing, so the loop keeps iterating — the round
    // count alone never parks it (#1543).
    expect(mutatedItem(await markPrFixItem(client, { repo: "org/repo", pr: 4, status: "fixed" })).status).toBe("FIXED");
    const reopened = await enqueuePrFixItem(client, { repo: "org/repo", pr: 4, lane: "NORMAL", reason: "r", feedback: "f2", evidenceKey: "review:2", headSha: "H2" });
    expect(reopened.status).toBe("QUEUED");
    expect(reopened.fixAttempts).toBe(3);
    expect(reopened.stagnationCount).toBe(0);
  });

  it("parks the #940 no-progress tombstone reopen past the stagnation cap (#1218, #1543)", async () => {
    const input = { repo: "org/repo", pr: 5, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "review:1", headSha: "H1" };
    await enqueuePrFixItem(client, input);
    expect(mutatedItem(await markPrFixItem(client, { repo: "org/repo", pr: 5, status: "fixed" })).status).toBe("FIXED");

    // Same evidence, head unchanged: the FIXED tombstone reopens (attempt 2),
    // but the head did not advance — stagnation accrues.
    const reopened = await enqueuePrFixItem(client, input);
    expect(reopened.status).toBe("QUEUED");
    expect(reopened.fixAttempts).toBe(2);
    expect(reopened.stagnationCount).toBe(1);

    // Past the stagnation cap the reopen is parked instead.
    expect(mutatedItem(await markPrFixItem(client, { repo: "org/repo", pr: 5, status: "fixed" })).status).toBe("FIXED");
    const capped = await enqueuePrFixItem(client, input);
    expect(capped.status).toBe("PARKED");
    expect(capped.lane).toBe("NORMAL");
    expect(capped.stagnationCount).toBe(2);
  });
});

describe("fresh attempts always get a head baseline (#1104)", () => {
  let client: ReturnType<typeof makeClient>;

  beforeEach(() => {
    client = makeClient();
    surfacingMocks.surfacePrFixBlocked.mockReset();
    surfacingMocks.surfacePrFixBlocked.mockResolvedValue({ labelApplied: true, commentPosted: true, errors: [] });
    surfacingMocks.surfacePrFixParked.mockReset();
    surfacingMocks.surfacePrFixParked.mockResolvedValue({ commentPosted: true, commentUpdated: false, skippedTerminal: false, errors: [] });
    githubPrsMocks.fetchPullRequestHeadSha.mockReset();
  });

  // The worker pushes H2, then the sync re-observes the PR (known evidence,
  // new head) before the worker's report lands.
  async function workerPushesAndSyncObserves(pr: number) {
    await enqueuePrFixItem(client, { repo: "org/repo", pr, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "review:1", headSha: "H2" });
    expect(client.items[0].headSha).toBe("H2");
    githubPrsMocks.fetchPullRequestHeadSha.mockResolvedValue("H2");
  }

  it("requeue baselines from the last observed head, so a sync-observed push still settles FIXED", async () => {
    await enqueuePrFixItem(client, { repo: "org/repo", pr: 4, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "review:1", headSha: "H1" });
    await markPrFixItem(client, { repo: "org/repo", pr: 4, status: "blocked" });

    const requeued = await requeuePrFixItem(client, { repo: "org/repo", pr: 4 });
    expect(requeued.attemptHeadSha).toBe("H1");

    await workerPushesAndSyncObserves(4);
    const result = await markPrFixItem(client, { repo: "org/repo", pr: 4, status: "FIXED", expectedGeneration: requeued.generation });
    expect(mutatedItem(result).status).toBe("FIXED");
  });

  it("mark back to QUEUED baselines from the last observed head when the caller passes none", async () => {
    await enqueuePrFixItem(client, { repo: "org/repo", pr: 5, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "review:1", headSha: "H1" });
    await markPrFixItem(client, { repo: "org/repo", pr: 5, status: "blocked" });

    const queued = mutatedItem(await markPrFixItem(client, { repo: "org/repo", pr: 5, status: "queued" }));
    expect(queued.attemptHeadSha).toBe("H1");

    await workerPushesAndSyncObserves(5);
    const result = await markPrFixItem(client, { repo: "org/repo", pr: 5, status: "FIXED", expectedGeneration: queued.generation });
    expect(mutatedItem(result).status).toBe("FIXED");
  });

  it("a refused FIXED keeps its baseline, so the retry's sync-observed push settles FIXED", async () => {
    await enqueuePrFixItem(client, { repo: "org/repo", pr: 6, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "review:1", headSha: "H1" });
    githubPrsMocks.fetchPullRequestHeadSha.mockResolvedValue("H1");
    const refused = mutatedItem(await markPrFixItem(client, { repo: "org/repo", pr: 6, status: "FIXED", expectedGeneration: 1 }));
    expect(refused.status).toBe("QUEUED");
    expect(refused.attemptHeadSha).toBe("H1");

    await workerPushesAndSyncObserves(6);
    const result = await markPrFixItem(client, { repo: "org/repo", pr: 6, status: "FIXED", expectedGeneration: refused.generation });
    expect(mutatedItem(result).status).toBe("FIXED");
  });

  it("an enqueue reopen without a head observation keeps the last observed head", async () => {
    await enqueuePrFixItem(client, { repo: "org/repo", pr: 7, lane: "NORMAL", reason: "r", feedback: "f1", evidenceKey: "review:1", headSha: "H1" });
    // FIXED (not BLOCKED) so new evidence reopens: BLOCKED/PARKED are sticky
    // and would not reopen (#1218).
    await markPrFixItem(client, { repo: "org/repo", pr: 7, status: "fixed" });
    const reopened = await enqueuePrFixItem(client, { repo: "org/repo", pr: 7, lane: "NORMAL", reason: "r", feedback: "f2", evidenceKey: "review:2" });
    expect(reopened.status).toBe("QUEUED");
    expect(reopened.attemptHeadSha).toBe("H1");
  });

  it("leaves the baseline null only when no head was ever observed, and FIXED then settles as no-record", async () => {
    await enqueuePrFixItem(client, { repo: "org/repo", pr: 8, lane: "NORMAL", reason: "r", feedback: "f1", evidenceKey: "review:1" });
    await markPrFixItem(client, { repo: "org/repo", pr: 8, status: "blocked" });
    const requeued = await requeuePrFixItem(client, { repo: "org/repo", pr: 8 });
    expect(requeued.attemptHeadSha).toBeNull();

    // Nothing to compare against, and no mutable headSha for a sync to
    // overwrite, so the guard cannot misfire: it accepts without GitHub.
    const result = await markPrFixItem(client, { repo: "org/repo", pr: 8, status: "FIXED", expectedGeneration: requeued.generation });
    expect(mutatedItem(result).status).toBe("FIXED");
    expect(githubPrsMocks.fetchPullRequestHeadSha).not.toHaveBeenCalled();
  });
});

describe("needs-human cleanup on every exit from BLOCKED (#1105)", () => {
  let client: ReturnType<typeof makeClient>;

  beforeEach(async () => {
    client = makeClient();
    surfacingMocks.surfacePrFixBlocked.mockReset();
    surfacingMocks.surfacePrFixBlocked.mockResolvedValue({ labelApplied: true, commentPosted: true, errors: [] });
    surfacingMocks.surfacePrFixParked.mockReset();
    surfacingMocks.surfacePrFixParked.mockResolvedValue({ commentPosted: true, commentUpdated: false, skippedTerminal: false, errors: [] });
    surfacingMocks.surfacePrFixUnblocked.mockReset();
    surfacingMocks.surfacePrFixUnblocked.mockResolvedValue({ labelRemoved: true, commentUpdated: true, errors: [] });
    githubPrsMocks.fetchPullRequestHeadSha.mockReset();
    githubPrsMocks.fetchPullRequestHeadSha.mockResolvedValue("H2");
    await enqueuePrFixItem(client, { repo: "org/repo", pr: 1, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "review:1", headSha: "H1" });
    await markPrFixItem(client, { repo: "org/repo", pr: 1, status: "blocked", note: "stuck" });
    expect(client.items[0].status).toBe("BLOCKED");
  });

  it("folds to a resolved notice when a mark settles the item FIXED", async () => {
    await markPrFixItem(client, { repo: "org/repo", pr: 1, status: "fixed", note: "fixed by hand", actorTier: "maintainer" });
    expect(surfacingMocks.surfacePrFixUnblocked).toHaveBeenCalledWith("org/repo", 1, "resolved", "fixed by hand");
  });

  it("folds to a requeued notice when a mark returns the item to QUEUED", async () => {
    await markPrFixItem(client, { repo: "org/repo", pr: 1, status: "queued" });
    expect(surfacingMocks.surfacePrFixUnblocked).toHaveBeenCalledWith("org/repo", 1, "requeued", undefined);
  });

  it("does NOT reopen a BLOCKED item on new evidence (sticky, #1218) and does not retract", async () => {
    const after = await enqueuePrFixItem(client, { repo: "org/repo", pr: 1, lane: "NORMAL", reason: "r", feedback: "f2", evidenceKey: "review:2", headSha: "H2" });
    expect(after.status).toBe("BLOCKED");
    expect(after.lane).toBe("NEEDS_HUMAN");
    expect(surfacingMocks.surfacePrFixUnblocked).not.toHaveBeenCalled();
  });

  it("folds to a requeued notice when a FIXED mark is refused back to QUEUED", async () => {
    githubPrsMocks.fetchPullRequestHeadSha.mockResolvedValue("H1");
    const refused = mutatedItem(await markPrFixItem(client, { repo: "org/repo", pr: 1, status: "fixed", actorTier: "maintainer" }));
    expect(refused.status).toBe("QUEUED");
    expect(surfacingMocks.surfacePrFixUnblocked).toHaveBeenCalledWith("org/repo", 1, "requeued", undefined);
  });

  it("leaves the surfacing alone while the item stays BLOCKED or never was", async () => {
    await enqueuePrFixItem(client, { repo: "org/repo", pr: 1, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "review:1", headSha: "H1" });
    await markPrFixItem(client, { repo: "org/repo", pr: 1, status: "blocked" });
    await enqueuePrFixItem(client, { repo: "org/repo", pr: 2, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "review:1", headSha: "H1" });
    await markPrFixItem(client, { repo: "org/repo", pr: 2, status: "fixed" });
    expect(surfacingMocks.surfacePrFixUnblocked).not.toHaveBeenCalled();
  });

  it("never lets a cleanup failure break the transition", async () => {
    surfacingMocks.surfacePrFixUnblocked.mockRejectedValue(new Error("network down"));
    const result = await markPrFixItem(client, { repo: "org/repo", pr: 1, status: "fixed", actorTier: "maintainer" });
    expect(mutatedItem(result).status).toBe("FIXED");
  });
});

describe("post-dispatch evidence reopens the attempt (#1119)", () => {
  let client: ReturnType<typeof makeClient>;

  beforeEach(() => {
    client = makeClient();
    surfacingMocks.surfacePrFixBlocked.mockReset();
    surfacingMocks.surfacePrFixBlocked.mockResolvedValue({ labelApplied: true, commentPosted: true, errors: [] });
    surfacingMocks.surfacePrFixParked.mockReset();
    surfacingMocks.surfacePrFixParked.mockResolvedValue({ commentPosted: true, commentUpdated: false, skippedTerminal: false, errors: [] });
    surfacingMocks.surfacePrFixUnblocked.mockReset();
    surfacingMocks.surfacePrFixUnblocked.mockResolvedValue({ labelRemoved: true, commentUpdated: true, errors: [] });
    githubPrsMocks.fetchPullRequestHeadSha.mockReset();
    githubPrsMocks.fetchPullRequestHeadSha.mockResolvedValue(null);
    githubPrsMocks.reviewWaitState.current = null;
  });

  it("evidence arriving before hand-out stays the same attempt", async () => {
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 21, lane: "NORMAL", reason: "r", feedback: "f1",
      evidenceKey: "review:1", headSha: "H1",
    });
    // Never handed out: dispatchedGeneration stays null.
    expect(client.items[0].dispatchedGeneration).toBeNull();

    const after = await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 21, lane: "NORMAL", reason: "r", feedback: "f2",
      evidenceKey: "review:2", headSha: "H1",
    });

    // Pre-hand-out new evidence joins the same in-flight attempt: no
    // generation bump, and the post-dispatch key list stays empty.
    expect(after.status).toBe("QUEUED");
    expect(after.generation).toBe(1);
    expect(after.postDispatchEvidenceKeys).toEqual([]);
    expect(client.items[0].evidenceKeys).toEqual(["review:1", "review:2"]);
  });

  it("a BLOCKED settlement is sticky on fresh post-dispatch evidence (#1218)", async () => {
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 22, lane: "NORMAL", reason: "r", feedback: "f1",
      evidenceKey: "review:1", headSha: "H1",
    });
    // Simulate next-task handing the attempt out.
    client.items[0].dispatchedGeneration = client.items[0].generation;

    const after = await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 22, lane: "NORMAL", reason: "r", feedback: "f2",
      evidenceKey: "review:2", headSha: "H1",
    });
    // New evidence lands on a dispatched QUEUED item: recorded, same attempt.
    expect(after.status).toBe("QUEUED");
    expect(after.generation).toBe(1);
    expect(after.postDispatchEvidenceKeys).toEqual(["review:2@H1"]);

    const result = await markPrFixItem(client, {
      repo: "org/repo", pr: 22, status: "BLOCKED",
      decision: { question: "needs a human decision", evidence: "fresh feedback" },
      expectedGeneration: 1,
    });

    expect(result.mutated).toBe(true);
    const settled = mutatedItem(result);
    // BLOCKED is sticky (#1218): fresh post-dispatch evidence must not flip the
    // row back to QUEUED. The new evidence is absorbed by the BLOCKED
    // settlement and stays recorded on the row for operator visibility.
    expect(settled.status).toBe("BLOCKED");
    expect(settled.lane).toBe("NEEDS_HUMAN");
    expect(settled.outcome).toBe("human_decision");
    expect(settled.decisionDetail).toEqual({
      question: "needs a human decision",
      evidence: "fresh feedback",
    });
    expect(settled.generation).toBe(1);
    expect(settled.fixAttempts).toBe(1);
    // Only the keys-clear write touched the post-dispatch field; the keys are
    // absorbed by the BLOCKED settlement.
    expect(settled.postDispatchEvidenceKeys).toEqual([]);
  });

  it("evidence after hand-out turns a FIXED settlement into a fresh QUEUED attempt (regardless of head movement)", async () => {
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 23, lane: "NORMAL", reason: "r", feedback: "f1",
      evidenceKey: "review:1", headSha: "H1",
    });
    client.items[0].dispatchedGeneration = client.items[0].generation;

    const after = await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 23, lane: "NORMAL", reason: "r", feedback: "f2",
      evidenceKey: "review:2", headSha: "H1",
    });
    expect(after.postDispatchEvidenceKeys).toEqual(["review:2@H1"]);

    // Head has NOT moved — a plain FIXED would trip the #940 guard. The
    // #1119 redirect must fire first, before the guard even runs.
    githubPrsMocks.fetchPullRequestHeadSha.mockResolvedValue("H1");

    const result = await markPrFixItem(client, {
      repo: "org/repo", pr: 23, status: "FIXED",
      expectedGeneration: 1,
    });

    expect(result.mutated).toBe(true);
    const reopened = mutatedItem(result);
    expect(reopened.status).toBe("QUEUED");
    expect(reopened.generation).toBe(2);
    expect(reopened.fixAttempts).toBe(2);
    expect(reopened.postDispatchEvidenceKeys).toEqual([]);
    // The #1119 reopen note (not a #940 refusal) proves the redirect won.
    expect(client.history.at(-1).note).toContain("1119");
    // The #940 guard never ran: no GitHub head round-trip.
    expect(githubPrsMocks.fetchPullRequestHeadSha).not.toHaveBeenCalled();
  });

  it("no post-dispatch evidence settles BLOCKED as today", async () => {
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 24, lane: "NORMAL", reason: "r", feedback: "f1",
      evidenceKey: "review:1", headSha: "H1",
    });
    client.items[0].dispatchedGeneration = client.items[0].generation;

    // No new evidence: re-observing a known key leaves the key list empty.
    const after = await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 24, lane: "NORMAL", reason: "r", feedback: "f1",
      evidenceKey: "review:1", headSha: "H1",
    });
    expect(after.postDispatchEvidenceKeys).toEqual([]);

    const result = await markPrFixItem(client, {
      repo: "org/repo", pr: 24, status: "BLOCKED",
      expectedGeneration: 1,
    });

    expect(result.mutated).toBe(true);
    const marked = mutatedItem(result);
    expect(marked.status).toBe("BLOCKED");
    expect(marked.lane).toBe("NEEDS_HUMAN");
    expect(marked.postDispatchEvidenceKeys).toEqual([]);
    // No reopen: generation and attempt count are untouched.
    expect(marked.generation).toBe(1);
    expect(marked.fixAttempts).toBe(1);
  });

  it("no post-dispatch evidence settles FIXED as today", async () => {
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 25, lane: "NORMAL", reason: "r", feedback: "f1",
      evidenceKey: "review:1", headSha: "H1",
    });
    client.items[0].dispatchedGeneration = client.items[0].generation;

    // No new evidence: re-observing a known key leaves the key list empty.
    const after = await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 25, lane: "NORMAL", reason: "r", feedback: "f1",
      evidenceKey: "review:1", headSha: "H1",
    });
    expect(after.postDispatchEvidenceKeys).toEqual([]);

    // Head HAS moved relative to the baseline, so the #940 guard passes and
    // the FIXED is accepted (reusing the #940/#1074 "head moved" pattern).
    githubPrsMocks.fetchPullRequestHeadSha.mockResolvedValue("H-moved");

    const result = await markPrFixItem(client, {
      repo: "org/repo", pr: 25, status: "FIXED",
      expectedGeneration: 1,
    });

    expect(result.mutated).toBe(true);
    const marked = mutatedItem(result);
    expect(marked.status).toBe("FIXED");
    expect(marked.generation).toBe(1); // not reopened
    expect(marked.postDispatchEvidenceKeys).toEqual([]);
  });

  it("a BLOCKED settlement past the stagnation cap stays sticky and never reopens (#1218)", async () => {
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 26, lane: "NORMAL", reason: "r", feedback: "f1",
      evidenceKey: "review:1", headSha: "H1",
    });
    client.items[0].dispatchedGeneration = client.items[0].generation;

    const after = await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 26, lane: "NORMAL", reason: "r", feedback: "f2",
      evidenceKey: "review:2", headSha: "H1",
    });
    expect(after.postDispatchEvidenceKeys).toEqual(["review:2@H1"]);

    // Push the item to the attempt cap (maxPrFixAttempts defaults to 5).
    client.items[0].stagnationCount = 5;

    const result = await markPrFixItem(client, {
      repo: "org/repo", pr: 26, status: "BLOCKED",
      decision: { question: "needs a human decision" },
      expectedGeneration: 1,
    });

    expect(result.mutated).toBe(true);
    const settled = mutatedItem(result);
    // BLOCKED is sticky even past the cap (#1218): the cap is a fresh-attempt
    // guard, not a release-from-BLOCKED guard. Only an explicit operator
    // requeue or maintainer mark to QUEUED releases it.
    expect(settled.status).toBe("BLOCKED");
    expect(settled.lane).toBe("NEEDS_HUMAN");
    expect(settled.outcome).toBe("human_decision");
    expect(settled.postDispatchEvidenceKeys).toEqual([]);
    expect(settled.generation).toBe(1);
    expect(settled.stagnationCount).toBe(5);
  });

  it("a stale settlement token cannot reopen on post-dispatch evidence", async () => {
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 27, lane: "NORMAL", reason: "r", feedback: "f1",
      evidenceKey: "review:1", headSha: "H1",
    });
    client.items[0].dispatchedGeneration = client.items[0].generation;

    const after = await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 27, lane: "NORMAL", reason: "r", feedback: "f2",
      evidenceKey: "review:2", headSha: "H1",
    });
    expect(after.postDispatchEvidenceKeys).toEqual(["review:2@H1"]);
    expect(after.generation).toBe(1);

    // The report carries a stale generation token (G+1, G is 1).
    const result = await markPrFixItem(client, {
      repo: "org/repo", pr: 27, status: "FIXED",
      expectedGeneration: 2,
    });

    expect(result).toEqual({ mutated: false, reason: "generation-mismatch" });
    // The item is untouched: still QUEUED at generation 1, keys still set.
    expect(client.items[0].status).toBe("QUEUED");
    expect(client.items[0].generation).toBe(1);
    expect(client.items[0].postDispatchEvidenceKeys).toEqual(["review:2@H1"]);
  });

  it("a post-dispatch check on a SUPERSEDED head does NOT reopen: the FIXED settles and the keys are cleared", async () => {
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 28, lane: "NORMAL", reason: "r", feedback: "f1",
      evidenceKey: "review:1", headSha: "H1",
    });
    client.items[0].dispatchedGeneration = client.items[0].generation;

    // A failing check recorded at head aaaa1111 lands after the hand-out.
    // The head is git-shape: a non-git-shape head would sanitize to
    // "unknown" (always actionable) and could not demonstrate staleness.
    const after = await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 28, lane: "NORMAL", reason: "r", feedback: "f2",
      evidenceKey: "check_run:org/repo#28:42", headSha: "aaaa1111",
    });
    expect(after.postDispatchEvidenceKeys).toEqual(["check_run:org/repo#28:42@aaaa1111"]);

    // The PR head has moved past aaaa1111: the recorded check is stale (the
    // worker already pushed past it), so the settlement is not actionable.
    githubPrsMocks.fetchPullRequestHeadSha.mockResolvedValue("bbbb2222");

    const result = await markPrFixItem(client, {
      repo: "org/repo", pr: 28, status: "FIXED",
      expectedGeneration: 1,
    });

    expect(result.mutated).toBe(true);
    const marked = mutatedItem(result);
    expect(marked.status).toBe("FIXED");
    expect(marked.generation).toBe(1); // not reopened
    expect(marked.postDispatchEvidenceKeys).toEqual([]);
  });

  it("a post-dispatch check whose recorded head IS still the PR head reopens as a fresh attempt", async () => {
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 29, lane: "NORMAL", reason: "r", feedback: "f1",
      evidenceKey: "review:1", headSha: "H1",
    });
    client.items[0].dispatchedGeneration = client.items[0].generation;

    const after = await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 29, lane: "NORMAL", reason: "r", feedback: "f2",
      evidenceKey: "check_run:org/repo#29:43", headSha: "cccc3333",
    });
    expect(after.postDispatchEvidenceKeys).toEqual(["check_run:org/repo#29:43@cccc3333"]);

    // The PR head is STILL cccc3333: the failing check is current, so it is
    // actionable and the settlement reopens.
    githubPrsMocks.fetchPullRequestHeadSha.mockResolvedValue("cccc3333");

    const result = await markPrFixItem(client, {
      repo: "org/repo", pr: 29, status: "FIXED",
      expectedGeneration: 1,
    });

    expect(result.mutated).toBe(true);
    const reopened = mutatedItem(result);
    expect(reopened.status).toBe("QUEUED");
    expect(reopened.generation).toBe(2);
    expect(reopened.fixAttempts).toBe(2);
    expect(reopened.postDispatchEvidenceKeys).toEqual([]);
    // The #1119 reopen note proves the check entry drove the reopen.
    expect(client.history.at(-1).note).toContain("1119");
  });

  it("a post-dispatch check recorded without a head (unknown) reopens without any head fetch", async () => {
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 30, lane: "NORMAL", reason: "r", feedback: "f1",
      evidenceKey: "review:1", headSha: "H1",
    });
    client.items[0].dispatchedGeneration = client.items[0].generation;

    // Enqueued without a head observation: the entry records "unknown".
    const after = await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 30, lane: "NORMAL", reason: "r", feedback: "f2",
      evidenceKey: "check_run:org/repo#30:77",
    });
    expect(after.postDispatchEvidenceKeys).toEqual(["check_run:org/repo#30:77@unknown"]);

    const result = await markPrFixItem(client, {
      repo: "org/repo", pr: 30, status: "FIXED",
      expectedGeneration: 1,
    });

    expect(result.mutated).toBe(true);
    const reopened = mutatedItem(result);
    expect(reopened.status).toBe("QUEUED");
    expect(reopened.generation).toBe(2);
    expect(reopened.postDispatchEvidenceKeys).toEqual([]);
    // An "unknown" head is actionable as-is: no GitHub round-trip.
    expect(githubPrsMocks.fetchPullRequestHeadSha).not.toHaveBeenCalled();
  });

  it("mixed entries (stale check + review) reopen via the review without any head fetch", async () => {
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 31, lane: "NORMAL", reason: "r", feedback: "f1",
      evidenceKey: "review:1", headSha: "H1",
    });
    client.items[0].dispatchedGeneration = client.items[0].generation;

    // Two post-dispatch entries: a check (listed first) and a review.
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 31, lane: "NORMAL", reason: "r", feedback: "f2",
      evidenceKey: "check_run:org/repo#31:88", headSha: "H1",
    });
    const after = await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 31, lane: "NORMAL", reason: "r", feedback: "f3",
      evidenceKey: "review:2", headSha: "H1",
    });
    expect(after.postDispatchEvidenceKeys).toEqual([
      "check_run:org/repo#31:88@H1",
      "review:2@H1",
    ]);

    const result = await markPrFixItem(client, {
      repo: "org/repo", pr: 31, status: "FIXED",
      expectedGeneration: 1,
    });

    expect(result.mutated).toBe(true);
    const reopened = mutatedItem(result);
    expect(reopened.status).toBe("QUEUED");
    expect(reopened.generation).toBe(2);
    expect(reopened.postDispatchEvidenceKeys).toEqual([]);
    // The review entry short-circuits: the check's head is never fetched.
    expect(githubPrsMocks.fetchPullRequestHeadSha).not.toHaveBeenCalled();
  });

  it("evidence landing in the read→write gap reopens instead of being swallowed (#1119)", async () => {
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 32, lane: "NORMAL", reason: "r", feedback: "f1",
      evidenceKey: "review:1", headSha: "H1",
    });
    client.items[0].dispatchedGeneration = client.items[0].generation;

    // A review lands between markPrFixItem's pre-check read and its
    // conditional settlement write: the one-shot updateMany hook applies it
    // right before the write, so the guard's { equals: [] } predicate no-ops
    // the settlement and the gap logic re-decides on the fresh row.
    client.hooks.beforeUpdateMany = () => {
      client.items[0].postDispatchEvidenceKeys = ["review:2@H1"];
    };

    const result = await markPrFixItem(client, {
      repo: "org/repo", pr: 32, status: "FIXED",
      expectedGeneration: 1,
    });

    expect(result.mutated).toBe(true);
    const reopened = mutatedItem(result);
    expect(reopened.status).toBe("QUEUED");
    expect(reopened.generation).toBe(2);
    expect(reopened.fixAttempts).toBe(2);
    expect(reopened.postDispatchEvidenceKeys).toEqual([]);
    // The gap-reopen note says the evidence landed mid-settlement.
    expect(client.history.at(-1).note).toContain("in flight");
  });

  it("evidence landing in the settlement gap beats a held review-owned wait (#1871)", async () => {
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 36, lane: "NORMAL", reason: "r", feedback: "f1",
      evidenceKey: "review:1", headSha: "aaaa1111",
    });
    client.items[0].dispatchedGeneration = client.items[0].generation;
    // The attempt publishes a candidate: sync observes the same evidence at
    // the new head (known, sticky — the row's head moves, the generation does
    // not).
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 36, lane: "NORMAL", reason: "r", feedback: "f1",
      evidenceKey: "review:1", headSha: "bbbb2222",
    });
    expect(client.items[0].headSha).toBe("bbbb2222");
    // A post-dispatch review entry at the PRE-candidate head.
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 36, lane: "NORMAL", reason: "r", feedback: "f2",
      evidenceKey: "review:2", headSha: "aaaa1111",
    });
    expect(client.items[0].postDispatchEvidenceKeys).toEqual(["review:2@aaaa1111"]);
    // Sync re-observes the candidate head (known, sticky — no new entry), so
    // the row's observed head stands at the candidate while the recorded entry
    // still names the pre-candidate head.
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 36, lane: "NORMAL", reason: "r", feedback: "f1",
      evidenceKey: "review:1", headSha: "bbbb2222",
    });
    expect(client.items[0].headSha).toBe("bbbb2222");
    expect(client.items[0].postDispatchEvidenceKeys).toEqual(["review:2@aaaa1111"]);
    // The forge accepts the candidate: the review-owned wait proof is about to
    // hold (APPROVED + green at the candidate head), and the recorded entry's
    // review was superseded by its owner's own later review AT the candidate
    // head — the only consumption proof the wait accepts (#1871 review).
    githubPrsMocks.reviewWaitState.current = {
      headSha: "bbbb2222",
      approvalAtHead: true,
      checkStatus: "green",
      reviews: [
        { id: 2, user: "reviewer-b", state: "CHANGES_REQUESTED", submittedAt: "2026-10-10T10:00:00Z", commitId: "aaaa1111", body: null },
        { id: 21, user: "reviewer-b", state: "APPROVED", submittedAt: "2026-10-10T11:00:00Z", commitId: "bbbb2222", body: null },
      ],
    };
    githubPrsMocks.fetchPullRequestHeadSha.mockResolvedValue("bbbb2222");

    // Fresh feedback AT the candidate head lands in the read→write gap, right
    // before the guarded settlement write. The held wait must NOT absorb it:
    // the re-decision re-reads the fresh keys, the entry at the current head
    // defeats the proof, and the settlement reopens instead of retiring.
    client.hooks.beforeUpdateMany = () => {
      client.items[0].postDispatchEvidenceKeys = ["review:2@aaaa1111", "review:3@bbbb2222"];
    };

    const result = await markPrFixItem(client, {
      repo: "org/repo", pr: 36, status: "FIXED",
      expectedGeneration: 1,
    });

    expect(result.mutated).toBe(true);
    const reopened = mutatedItem(result);
    expect(reopened.status).toBe("QUEUED");
    expect(reopened.generation).toBe(2);
    expect(reopened.fixAttempts).toBe(2);
    expect(client.history.at(-1).note).toContain("in flight");
  });

  it("a post-dispatch check with an unavailable head (fetch resolves null) reopens instead of absorbing", async () => {
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 33, lane: "NORMAL", reason: "r", feedback: "f1",
      evidenceKey: "review:1", headSha: "H1",
    });
    client.items[0].dispatchedGeneration = client.items[0].generation;

    const after = await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 33, lane: "NORMAL", reason: "r", feedback: "f2",
      evidenceKey: "check_run:org/repo#33:55", headSha: "H1",
    });
    expect(after.postDispatchEvidenceKeys).toEqual(["check_run:org/repo#33:55@H1"]);

    // fetchPullRequestHeadSha swallows network errors and RESOLVES null —
    // the conservative rule must treat that as actionable, not absorb.
    githubPrsMocks.fetchPullRequestHeadSha.mockResolvedValue(null);

    const result = await markPrFixItem(client, {
      repo: "org/repo", pr: 33, status: "FIXED",
      expectedGeneration: 1,
    });

    expect(result.mutated).toBe(true);
    const reopened = mutatedItem(result);
    expect(reopened.status).toBe("QUEUED");
    expect(reopened.generation).toBe(2);
    expect(reopened.postDispatchEvidenceKeys).toEqual([]);
  });

  it("a post-dispatch check whose head fetch throws reopens instead of absorbing", async () => {
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 34, lane: "NORMAL", reason: "r", feedback: "f1",
      evidenceKey: "review:1", headSha: "H1",
    });
    client.items[0].dispatchedGeneration = client.items[0].generation;

    const after = await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 34, lane: "NORMAL", reason: "r", feedback: "f2",
      evidenceKey: "check_run:org/repo#34:66", headSha: "H1",
    });
    expect(after.postDispatchEvidenceKeys).toEqual(["check_run:org/repo#34:66@H1"]);

    githubPrsMocks.fetchPullRequestHeadSha.mockRejectedValue(new Error("unexpected throw"));

    const result = await markPrFixItem(client, {
      repo: "org/repo", pr: 34, status: "FIXED",
      expectedGeneration: 1,
    });

    expect(result.mutated).toBe(true);
    const reopened = mutatedItem(result);
    expect(reopened.status).toBe("QUEUED");
    expect(reopened.generation).toBe(2);
    expect(reopened.postDispatchEvidenceKeys).toEqual([]);
  });

  it("a STALE mark clears the recorded post-dispatch keys (terminal, moot)", async () => {
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 35, lane: "NORMAL", reason: "r", feedback: "f1",
      evidenceKey: "review:1", headSha: "H1",
    });
    client.items[0].dispatchedGeneration = client.items[0].generation;

    const after = await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 35, lane: "NORMAL", reason: "r", feedback: "f2",
      evidenceKey: "review:2", headSha: "H1",
    });
    expect(after.postDispatchEvidenceKeys).toEqual(["review:2@H1"]);

    const marked = mutatedItem(await markPrFixItem(client, { repo: "org/repo", pr: 35, status: "stale" }));
    expect(marked.status).toBe("STALE");
    expect(marked.postDispatchEvidenceKeys).toEqual([]);
  });

  it("the gap re-decision head fetch never runs inside a transaction (#1124)", async () => {
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 36, lane: "NORMAL", reason: "r", feedback: "f1",
      evidenceKey: "review:1", headSha: "H1",
    });
    client.items[0].dispatchedGeneration = client.items[0].generation;

    // A check_run lands in the read→write gap: the one-shot hook records it
    // right before the guarded settlement write, so the settlement no-ops and
    // the re-decision loop must classify the check — which REQUIRES a head
    // fetch. (review entries would short-circuit without any fetch.)
    client.hooks.beforeUpdateMany = () => {
      // Git-shape head: the check is NOT an "unknown" short-circuit, so the
      // re-decision genuinely has to fetch the head to classify it.
      client.items[0].postDispatchEvidenceKeys = ["check_run:org/repo#36:90@dddd4444"];
    };
    let headFetchInsideTx = false;
    githubPrsMocks.fetchPullRequestHeadSha.mockImplementation(async () => {
      if (client.inTransaction) {
        headFetchInsideTx = true;
        throw new Error("head fetch called inside a transaction");
      }
      return null;
    });

    const result = await markPrFixItem(client, {
      repo: "org/repo", pr: 36, status: "FIXED",
      expectedGeneration: 1,
    });

    expect(headFetchInsideTx).toBe(false);
    // The gap re-decision landed the reopen, outside any transaction.
    expect(result.mutated).toBe(true);
    const reopened = mutatedItem(result);
    expect(reopened.status).toBe("QUEUED");
    expect(reopened.generation).toBe(2);
    expect(reopened.postDispatchEvidenceKeys).toEqual([]);
  });

  it("a pinned-retry-loses-race settle mark never strands the item at the consumed generation (#1124)", async () => {
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 37, lane: "NORMAL", reason: "r", feedback: "f1",
      evidenceKey: "review:1", headSha: "H1",
    });
    client.items[0].dispatchedGeneration = client.items[0].generation;

    // Concurrent evidence keeps landing on EVERY pinned write — more times
    // than the bounded re-decision loop permits — so every keys-pinned
    // reopen/settle write no-ops. The mark must still mutate the row.
    let landCount = 0;
    client.hooks.beforeUpdateManyEvery = () => {
      landCount += 1;
      const row = client.items[0];
      row.postDispatchEvidenceKeys = [
        ...(row.postDispatchEvidenceKeys ?? []),
        `check_run:org/repo#37:${landCount}@unknown`,
      ];
    };

    const result = await markPrFixItem(client, {
      repo: "org/repo", pr: 37, status: "FIXED",
      expectedGeneration: 1,
    });

    expect(result.mutated).toBe(true);
    // Evidence landed on the fast path, every loop iteration, AND the forced
    // fallback write — strictly more than the 3-iteration loop allows.
    expect(landCount).toBeGreaterThan(3);
    const item = client.items[0];
    // Not stranded QUEUED at the generation the worker already consumed:
    // the forced fallback (pinned without the keys predicate) moved it.
    expect(item.status).toBe("QUEUED");
    expect(item.generation).toBe(2);
    expect(item.fixAttempts).toBe(2);
    expect(item.postDispatchEvidenceKeys).toEqual([]);
    // The forced-fallback history row explains the outcome.
    expect(client.history.at(-1).note).toContain("forced a fresh attempt");
  });

  it("a stale-clear settle that keeps losing the race never strands the item (#1124)", async () => {
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 48, lane: "NORMAL", reason: "r", feedback: "f1",
      evidenceKey: "review:1", headSha: "aaaa1111",
    });
    client.items[0].dispatchedGeneration = client.items[0].generation;
    // A post-dispatch check recorded at head aaaa1111 — now superseded. The
    // baseline (attemptHeadSha/headSha) is aaaa1111 from the enqueue, and the
    // PR head has moved to bbbb2222: the SAME mock feeds both the #940
    // head-moved guard (baseline aaaa1111 ≠ bbbb2222 → PASSES) and the
    // actionability check (recorded aaaa1111 ≠ bbbb2222 → superseded →
    // NON-actionable), so no reopen — only the clear-settle path.
    client.items[0].postDispatchEvidenceKeys = ["check_run:org/repo#48:70@aaaa1111"];
    githubPrsMocks.fetchPullRequestHeadSha.mockResolvedValue("bbbb2222");

    // A NON-actionable entry (merge_state) lands before EVERY updateMany, with
    // a unique suffix, so the keys-pinned clear-settle write misses on all 3
    // loop iterations.
    let landCount = 0;
    client.hooks.beforeUpdateManyEvery = () => {
      landCount += 1;
      const row = client.items[0];
      row.postDispatchEvidenceKeys = [
        ...(row.postDispatchEvidenceKeys ?? []),
        `merge_state:xyz${landCount}@unknown`,
      ];
    };

    const result = await markPrFixItem(client, {
      repo: "org/repo", pr: 48, status: "FIXED",
      expectedGeneration: 1,
    });

    expect(result.mutated).toBe(true);
    const item = client.items[0];
    // Not stranded QUEUED at the generation the worker already consumed:
    // the forced fallback (pinned without the keys predicate) moved it.
    expect(item.status).toBe("QUEUED");
    expect(item.generation).toBe(2);
    expect(item.fixAttempts).toBe(2);
    expect(item.postDispatchEvidenceKeys).toEqual([]);
    // The forced-fallback history row explains the outcome.
    expect(client.history.at(-1).note).toContain("forced a fresh attempt");
  });

  it("the forced fallback parks the item when it is at the cap (#1124, #1218)", async () => {
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 38, lane: "NORMAL", reason: "r", feedback: "f1",
      evidenceKey: "review:1", headSha: "H1",
    });
    client.items[0].dispatchedGeneration = client.items[0].generation;
    // At the stagnation cap (maxPrFixStagnation defaults to 5).
    client.items[0].stagnationCount = 5;

    let landCount = 0;
    client.hooks.beforeUpdateManyEvery = () => {
      landCount += 1;
      const row = client.items[0];
      row.postDispatchEvidenceKeys = [
        ...(row.postDispatchEvidenceKeys ?? []),
        `check_run:org/repo#38:${landCount}@unknown`,
      ];
    };

    const result = await markPrFixItem(client, {
      repo: "org/repo", pr: 38, status: "FIXED",
      expectedGeneration: 1,
    });

    expect(result.mutated).toBe(true);
    const item = client.items[0];
    // Capped: the forced fallback parks the item instead of a fresh run.
    expect(item.status).toBe("PARKED");
    expect(item.lane).toBe("NORMAL");
    expect(item.outcome).toBe("no_progress");
    expect(item.generation).toBe(1);
    expect(item.stagnationCount).toBe(6);
    expect(item.postDispatchEvidenceKeys).toEqual([]);
    expect(surfacingMocks.surfacePrFixParked).toHaveBeenCalled();
    expect(surfacingMocks.surfacePrFixBlocked).not.toHaveBeenCalled();
    // Evidence landed on the fast path, every loop iteration, AND the forced
    // fallback write — strictly more than the 3-iteration loop allows.
    expect(landCount).toBeGreaterThan(3);
    // The capped forced-fallback history row names the parked hand-off. The
    // note was retagged from #1119 to #1218 when the same fallback also
    // covers the sticky BLOCKED/PARKED settlements.
    expect(client.history.at(-1).note).toContain("parked (#1218, #1543)");
  });

  it("a post-dispatch check encoded from an `@`-bearing headSha degrades to an unknown head and still reopens", async () => {
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 40, lane: "NORMAL", reason: "r", feedback: "f1",
      evidenceKey: "review:1", headSha: "H1",
    });
    client.items[0].dispatchedGeneration = client.items[0].generation;

    // Unvalidated caller string with an "@" in it. Encoding is a plain trim,
    // so the raw entry is stored as-is; the FIRST-@ split must not read back
    // the bogus fragment "def" a LAST-@ split would produce.
    const after = await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 40, lane: "NORMAL", reason: "r", feedback: "f2",
      evidenceKey: "check_run:org/repo#40:71", headSha: "abc@def",
    });
    expect(after.postDispatchEvidenceKeys).toEqual(["check_run:org/repo#40:71@abc@def"]);

    // The fetch mock resolves the fragment the old parser would have
    // revalidated against — the sanitized "unknown" head must short-circuit
    // before any comparison, so no head fetch may happen.
    githubPrsMocks.fetchPullRequestHeadSha.mockResolvedValue("def");

    const result = await markPrFixItem(client, {
      repo: "org/repo", pr: 40, status: "FIXED",
      expectedGeneration: 1,
    });

    expect(result.mutated).toBe(true);
    const reopened = mutatedItem(result);
    expect(reopened.status).toBe("QUEUED");
    expect(reopened.generation).toBe(2);
    expect(reopened.postDispatchEvidenceKeys).toEqual([]);
    expect(githubPrsMocks.fetchPullRequestHeadSha).not.toHaveBeenCalled();
  });

  it("an `@`-bearing evidenceKey parses its event type from the pre-first-`@` half and stays actionable", async () => {
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 41, lane: "NORMAL", reason: "r", feedback: "f1",
      evidenceKey: "review:1", headSha: "H1",
    });
    client.items[0].dispatchedGeneration = client.items[0].generation;

    // The evidenceKey namespace is internal: "review@x:1" encodes to
    // "review@x:1@H1". The first-@ split yields keyPart "review" (no ":"),
    // so the event type is "review" — actionable by the review short-circuit
    // — and the head half "x:1@H1" is not git-shape, so it reads back as
    // "unknown". The documented contract: it acts as a review entry.
    const after = await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 41, lane: "NORMAL", reason: "r", feedback: "f2",
      evidenceKey: "review@x:1", headSha: "H1",
    });
    expect(after.postDispatchEvidenceKeys).toEqual(["review@x:1@H1"]);

    const result = await markPrFixItem(client, {
      repo: "org/repo", pr: 41, status: "FIXED",
      expectedGeneration: 1,
    });

    expect(result.mutated).toBe(true);
    const reopened = mutatedItem(result);
    expect(reopened.status).toBe("QUEUED");
    expect(reopened.generation).toBe(2);
    expect(reopened.postDispatchEvidenceKeys).toEqual([]);
    // The review entry short-circuits: no head fetch.
    expect(githubPrsMocks.fetchPullRequestHeadSha).not.toHaveBeenCalled();
  });

  it("a normal git-shape head still revalidates: exact match reopens, a moved head settles", async () => {
    // PR 42: recorded head == current head → the check is current.
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 42, lane: "NORMAL", reason: "r", feedback: "f1",
      evidenceKey: "review:1", headSha: "aaaa1111",
    });
    client.items[0].dispatchedGeneration = client.items[0].generation;
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 42, lane: "NORMAL", reason: "r", feedback: "f2",
      evidenceKey: "check_run:org/repo#42:10", headSha: "aaaa1111",
    });

    // PR 43: recorded head != current head → the check is superseded.
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 43, lane: "NORMAL", reason: "r", feedback: "f1",
      evidenceKey: "review:1", headSha: "bbbb2222",
    });
    client.items[1].dispatchedGeneration = client.items[1].generation;
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 43, lane: "NORMAL", reason: "r", feedback: "f2",
      evidenceKey: "check_run:org/repo#43:11", headSha: "bbbb2222",
    });

    githubPrsMocks.fetchPullRequestHeadSha.mockImplementation(async (_repo: string, pr: number) =>
      pr === 42 ? "aaaa1111" : "cccc3333");

    const reopened = mutatedItem(await markPrFixItem(client, {
      repo: "org/repo", pr: 42, status: "FIXED", expectedGeneration: 1,
    }));
    expect(reopened.status).toBe("QUEUED");
    expect(reopened.generation).toBe(2);
    expect(reopened.postDispatchEvidenceKeys).toEqual([]);

    const settled = mutatedItem(await markPrFixItem(client, {
      repo: "org/repo", pr: 43, status: "FIXED", expectedGeneration: 1,
    }));
    expect(settled.status).toBe("FIXED");
    expect(settled.generation).toBe(1); // not reopened
    expect(settled.postDispatchEvidenceKeys).toEqual([]);
  });

  it("a BLOCKED settlement with post-dispatch evidence stays sticky and never retracts (#1218)", async () => {
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 44, lane: "NORMAL", reason: "r", feedback: "f1",
      evidenceKey: "review:1", headSha: "H1",
    });
    client.items[0].dispatchedGeneration = client.items[0].generation;
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 44, lane: "NORMAL", reason: "r", feedback: "f2",
      evidenceKey: "review:2", headSha: "H1",
    });
    surfacingMocks.surfacePrFixUnblocked.mockClear();

    const result = await markPrFixItem(client, {
      repo: "org/repo", pr: 44, status: "BLOCKED",
      decision: { question: "needs a human decision", evidence: "fresh feedback" },
      expectedGeneration: 1,
    });

    // BLOCKED is sticky on fresh post-dispatch evidence (#1218): the row
    // stays BLOCKED with the operator-facing decision payload. Only an
    // explicit operator requeue releases it; surfacePrFixUnblocked must NOT
    // be called (no needs-human retraction happened).
    expect(mutatedItem(result).status).toBe("BLOCKED");
    expect(mutatedItem(result).lane).toBe("NEEDS_HUMAN");
    expect(surfacingMocks.surfacePrFixUnblocked).not.toHaveBeenCalled();
  });

  it("a gap-loop post-dispatch reopen retracts the needs-human marker too", async () => {
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 45, lane: "NORMAL", reason: "r", feedback: "f1",
      evidenceKey: "review:1", headSha: "H1",
    });
    client.items[0].dispatchedGeneration = client.items[0].generation;

    // Evidence lands in the read→write gap: the fast-path settle no-ops and
    // the re-decision loop takes the reopen.
    client.hooks.beforeUpdateMany = () => {
      client.items[0].postDispatchEvidenceKeys = ["review:2@H1"];
    };
    surfacingMocks.surfacePrFixUnblocked.mockClear();

    const result = await markPrFixItem(client, {
      repo: "org/repo", pr: 45, status: "FIXED",
      expectedGeneration: 1,
    });

    expect(mutatedItem(result).status).toBe("QUEUED");
    expect(surfacingMocks.surfacePrFixUnblocked).toHaveBeenCalledWith("org/repo", 45, "requeued", undefined);
  });

  it("a capped post-dispatch reopen surfaces the parked notice when the item was not already parked", async () => {
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 46, lane: "NORMAL", reason: "r", feedback: "f1",
      evidenceKey: "review:1", headSha: "H1",
    });
    client.items[0].dispatchedGeneration = client.items[0].generation;
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 46, lane: "NORMAL", reason: "r", feedback: "f2",
      evidenceKey: "review:2", headSha: "H1",
    });
    // At the stagnation cap (maxPrFixStagnation defaults to 5).
    client.items[0].stagnationCount = 5;
    surfacingMocks.surfacePrFixParked.mockClear();

    const result = await markPrFixItem(client, {
      repo: "org/repo", pr: 46, status: "FIXED",
      expectedGeneration: 1,
    });

    // The give-up parks the item; it was QUEUED (not parked), so the parked
    // notice must be surfaced — with no needs-human label.
    const capped = mutatedItem(result);
    expect(capped.status).toBe("PARKED");
    expect(capped.lane).toBe("NORMAL");
    expect(surfacingMocks.surfacePrFixParked).toHaveBeenCalledTimes(1);
    expect(surfacingMocks.surfacePrFixBlocked).not.toHaveBeenCalled();
  });

  it("a stale post-dispatch check settles with the 'no longer applies' history note", async () => {
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 47, lane: "NORMAL", reason: "r", feedback: "f1",
      evidenceKey: "review:1", headSha: "H1",
    });
    client.items[0].dispatchedGeneration = client.items[0].generation;
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 47, lane: "NORMAL", reason: "r", feedback: "f2",
      evidenceKey: "check_run:org/repo#47:60", headSha: "aaaa5555",
    });
    expect(client.items[0].postDispatchEvidenceKeys).toEqual(["check_run:org/repo#47:60@aaaa5555"]);

    // The head moved past the recorded one: the check is stale, so the
    // settle goes through the re-decision loop, which records WHY the
    // entries were cleared.
    githubPrsMocks.fetchPullRequestHeadSha.mockResolvedValue("bbbb6666");

    const result = await markPrFixItem(client, {
      repo: "org/repo", pr: 47, status: "FIXED",
      expectedGeneration: 1,
    });

    expect(mutatedItem(result).status).toBe("FIXED");
    expect(client.items[0].postDispatchEvidenceKeys).toEqual([]);
    expect(client.history.at(-1).note ?? "").toContain("no longer applies (intermediate head); cleared (#1119)");
  });

  it("evicts the oldest non-priority entry, never an actionable review (#1119)", async () => {
    const client = makeClient();
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 51, lane: "NORMAL", reason: "r", feedback: "f1",
      evidenceKey: "review:org/repo#51:r1", headSha: "H1",
    });
    const row = client.items[0];
    // Dispatched: new evidence now lands post-dispatch.
    row.dispatchedGeneration = row.generation;
    // 20 recorded entries: a leading actionable review plus 19 stale checks.
    row.postDispatchEvidenceKeys = [
      "review:org/repo#51:r1@H1",
      ...Array.from({ length: 19 }, (_, i) => `check_run:org/repo#51:${i + 1}@H1`),
    ];

    const after = await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 51, lane: "NORMAL", reason: "r", feedback: "f2",
      evidenceKey: "check_run:org/repo#51:20", headSha: "H1",
    });

    expect(after.postDispatchEvidenceKeys).toHaveLength(20);
    // The actionable review survived the eviction.
    expect(after.postDispatchEvidenceKeys[0]).toBe("review:org/repo#51:r1@H1");
    // The oldest NON-priority entry was evicted, not the review.
    expect(after.postDispatchEvidenceKeys).not.toContain("check_run:org/repo#51:1@H1");
    // The new entry is present.
    expect(after.postDispatchEvidenceKeys.at(-1)).toBe("check_run:org/repo#51:20@H1");
  });

  it("evicts the oldest priority entry when every entry is priority (#1119)", async () => {
    const client = makeClient();
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 52, lane: "NORMAL", reason: "r", feedback: "f1",
      evidenceKey: "review:org/repo#52:r1", headSha: "H1",
    });
    const row = client.items[0];
    row.dispatchedGeneration = row.generation;
    row.postDispatchEvidenceKeys = Array.from(
      { length: 20 },
      (_, i) => `review:org/repo#52:r${i + 1}@H1`,
    );

    const after = await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 52, lane: "NORMAL", reason: "r", feedback: "f2",
      evidenceKey: "review:org/repo#52:r21", headSha: "H1",
    });

    expect(after.postDispatchEvidenceKeys).toHaveLength(20);
    // Every entry is priority: the oldest review is evicted.
    expect(after.postDispatchEvidenceKeys).not.toContain("review:org/repo#52:r1@H1");
    expect(after.postDispatchEvidenceKeys[0]).toBe("review:org/repo#52:r2@H1");
    expect(after.postDispatchEvidenceKeys.at(-1)).toBe("review:org/repo#52:r21@H1");
  });

  it("an unqualified FIXED settle settles a stamped row with empty post-dispatch keys", async () => {
    const client = makeClient();
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 53, lane: "NORMAL", reason: "r", feedback: "f1",
      evidenceKey: "review:org/repo#53:r1", headSha: "aaaa1111",
    });
    const row = client.items[0];
    // Dispatched (stamped), with no post-dispatch evidence recorded.
    row.dispatchedGeneration = row.generation;
    row.postDispatchEvidenceKeys = [];

    // No expectedGeneration: the settleWhere is guarded only by the
    // { equals: [] } keys predicate, which matches the stamped row.
    const result = await markPrFixItem(client, {
      repo: "org/repo", pr: 53, status: "FIXED",
    });

    expect(result.mutated).toBe(true);
    const marked = mutatedItem(result);
    expect(marked.status).toBe("FIXED");
    expect(marked.generation).toBe(1);
    expect(marked.postDispatchEvidenceKeys).toEqual([]);
    // The settlement history row landed.
    expect(client.history.at(-1)).toMatchObject({ action: "mark", status: "FIXED" });
  });

  it("an unqualified settle whose keys guard no-ops on a gap review reopens at generation+1 (#1119)", async () => {
    const client = makeClient();
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 54, lane: "NORMAL", reason: "r", feedback: "f1",
      evidenceKey: "review:org/repo#54:r1", headSha: "H1",
    });
    const row = client.items[0];
    row.dispatchedGeneration = row.generation;
    row.postDispatchEvidenceKeys = [];

    // A review lands between the pre-check read and the guarded settlement
    // write: the one-shot hook applies it right before the write, so the
    // { equals: [] } keys guard no-ops the unqualified settle and the gap
    // re-decision reopens the attempt.
    client.hooks.beforeUpdateMany = () => {
      client.items[0].postDispatchEvidenceKeys = ["review:org/repo#54:r2@H1"];
    };

    const result = await markPrFixItem(client, {
      repo: "org/repo", pr: 54, status: "FIXED",
    });

    expect(result.mutated).toBe(true);
    const reopened = mutatedItem(result);
    expect(reopened.status).toBe("QUEUED");
    expect(reopened.generation).toBe(2);
    expect(reopened.postDispatchEvidenceKeys).toEqual([]);
  });
});

describe("enqueue post-dispatch append pinning (#1134)", () => {
  let client: ReturnType<typeof makeClient>;

  beforeEach(() => {
    client = makeClient();
    surfacingMocks.surfacePrFixBlocked.mockReset();
    surfacingMocks.surfacePrFixBlocked.mockResolvedValue({ labelApplied: true, commentPosted: true, errors: [] });
    surfacingMocks.surfacePrFixParked.mockReset();
    surfacingMocks.surfacePrFixParked.mockResolvedValue({ commentPosted: true, commentUpdated: false, skippedTerminal: false, errors: [] });
    surfacingMocks.surfacePrFixUnblocked.mockReset();
    surfacingMocks.surfacePrFixUnblocked.mockResolvedValue({ labelRemoved: true, commentUpdated: true, errors: [] });
    githubPrsMocks.fetchPullRequestHeadSha.mockReset();
    githubPrsMocks.fetchPullRequestHeadSha.mockResolvedValue(null);
  });

  it("a concurrent append landing in the enqueue read→write gap is re-decided, not lost (#1134)", async () => {
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 55, lane: "NORMAL", reason: "r", feedback: "f1",
      evidenceKey: "review:1", headSha: "H1",
    });
    // Simulate next-task handing the attempt out.
    client.items[0].dispatchedGeneration = client.items[0].generation;

    // A concurrent enqueue's entry commits right before the pinned write —
    // i.e. inside the read→write gap the keys pin is meant to catch — so the
    // { equals: [] } predicate no-ops and the re-decision loop must re-read.
    client.hooks.beforeUpdateMany = () => {
      const row = client.items[0];
      row.postDispatchEvidenceKeys = [
        ...(row.postDispatchEvidenceKeys ?? []),
        "review:2@CONCURRENT",
      ];
    };

    const after = await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 55, lane: "NORMAL", reason: "r", feedback: "f2",
      evidenceKey: "check_run:org/repo#1134:5", headSha: "aaaa1111",
    });

    // The pin missed exactly once: the in-transaction re-read re-decided from
    // the fresh row and the retry pinned the FRESH key list, so the
    // concurrent entry is kept (concurrent first, the new entry last) and
    // nothing was clobbered.
    expect(after.postDispatchEvidenceKeys).toEqual([
      "review:2@CONCURRENT",
      "check_run:org/repo#1134:5@aaaa1111",
    ]);
    // Same attempt: a post-dispatch append never opens a fresh attempt.
    expect(after.status).toBe("QUEUED");
    expect(after.generation).toBe(1);
    expect(after.evidenceKeys).toEqual(["review:1", "check_run:org/repo#1134:5"]);
  });

  it("sustained contention on the enqueue append still records the enqueue (#1134 fallback)", async () => {
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 56, lane: "NORMAL", reason: "r", feedback: "f1",
      evidenceKey: "review:1", headSha: "H1",
    });
    client.items[0].dispatchedGeneration = client.items[0].generation;

    // Concurrent evidence keeps landing on EVERY pinned write — more times
    // than the bounded re-decision loop permits — so every keys-pinned
    // append write no-ops. The enqueue must still mutate the row.
    let landCount = 0;
    client.hooks.beforeUpdateManyEvery = () => {
      landCount += 1;
      const row = client.items[0];
      row.postDispatchEvidenceKeys = [
        ...(row.postDispatchEvidenceKeys ?? []),
        `check_run:org/repo#56:${landCount}@unknown`,
      ];
    };

    const after = await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 56, lane: "NORMAL", reason: "r", feedback: "f2",
      evidenceKey: "check_run:org/repo#56:71", headSha: "H1",
    });

    // All 3 pinned attempts lost the race (one landing per attempt). The
    // unpinned fallback is a plain `update` — no updateMany hook — so its
    // exhaustion is exactly these 3 lands (unlike the mark flow, whose
    // forced fallback is itself a pinned updateMany and lands a 4th+).
    expect(landCount).toBe(3);
    // The enqueue is never dropped: the fallback write recorded it.
    const item = client.items[0];
    expect(after.status).toBe("QUEUED");
    expect(item.evidenceKeys).toContain("check_run:org/repo#56:71");
    // Every gap entry that landed AND the new one are all present.
    expect(item.postDispatchEvidenceKeys).toEqual([
      "check_run:org/repo#56:1@unknown",
      "check_run:org/repo#56:2@unknown",
      "check_run:org/repo#56:3@unknown",
      "check_run:org/repo#56:71@H1",
    ]);
  });

  it("non-append enqueue writes are unchanged by the pin (#1134 guard)", async () => {
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 57, lane: "NORMAL", reason: "r", feedback: "f1",
      evidenceKey: "review:1", headSha: "H1",
    });
    client.items[0].dispatchedGeneration = client.items[0].generation;

    // A known-evidence re-observation takes the plain-update path: no
    // updateMany may fire at all, and the post-dispatch key list is
    // untouched, exactly as before #1134.
    let updateManyFired = false;
    client.hooks.beforeUpdateMany = () => {
      updateManyFired = true;
    };

    const after = await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 57, lane: "NORMAL", reason: "r", feedback: "f1",
      evidenceKey: "review:1", headSha: "H1",
    });

    expect(updateManyFired).toBe(false);
    expect(after.postDispatchEvidenceKeys).toEqual([]);
    expect(after.status).toBe("QUEUED");
    expect(after.generation).toBe(1);
  });

  it("a row deleted mid-loop surfaces a P2025 from the fallback write (#1134)", async () => {
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 58, lane: "NORMAL", reason: "r", feedback: "f1",
      evidenceKey: "review:1", headSha: "H1",
    });
    // Simulate next-task handing the attempt out.
    client.items[0].dispatchedGeneration = client.items[0].generation;
    const historyRowsAfterSeed = client.history.length;

    // The row is deleted inside the read→write gap, right before the pinned
    // write: the pin no-ops, the in-transaction re-read finds nothing, the
    // loop breaks, and the exhausted-loop fallback plain `update` must
    // surface P2025 — exactly like the pre-#1134 path did for a deleted row.
    client.hooks.beforeUpdateMany = () => {
      client.items.length = 0;
    };

    await expect(enqueuePrFixItem(client, {
      repo: "org/repo", pr: 58, lane: "NORMAL", reason: "r", feedback: "f2",
      evidenceKey: "check_run:org/repo#1134:58", headSha: "aaaa1111",
    })).rejects.toMatchObject({ code: "P2025" });

    // The row is gone and the failed attempt wrote nothing: no new
    // `enqueue` history row beyond the seed's.
    expect(client.items).toHaveLength(0);
    expect(client.history).toHaveLength(historyRowsAfterSeed);
  });
});

describe("createLinkedPrFixItem materialization (#1145)", () => {
  it("creates a QUEUED row with history and the observed head baseline", async () => {
    const client = makeClient();
    const { item, created } = await createLinkedPrFixItem(client, {
      repo: "org/repo",
      pr: 15,
      issue: 42,
      lane: "NORMAL",
      reason: "changes_requested",
      feedback: ["changes_requested", "failing_checks"],
      evidenceKey: "linked-health:42:2026-01-01T00:00:00.000Z",
      url: "https://github.com/org/repo/pull/15",
      title: "Follow up linked PR for org/repo#42",
      headSha: "a".repeat(40),
    });

    expect(created).toBe(true);
    expect(item).toMatchObject({
      repo: "org/repo",
      pr: 15,
      issue: 42,
      lane: "NORMAL",
      status: "QUEUED",
      type: "OTHER",
      generation: 1,
      headSha: "a".repeat(40),
      attemptHeadSha: "a".repeat(40),
      feedback: ["changes_requested", "failing_checks"],
    });
    expect(client.history).toEqual([
      expect.objectContaining({
        itemId: item.id,
        action: "enqueue",
        lane: "NORMAL",
        evidenceKey: "linked-health:42:2026-01-01T00:00:00.000Z",
      }),
    ]);
  });

  it("persists the REBASE type when the caller asks for the rebase lane (#1327)", async () => {
    const client = makeClient();
    const { item, created } = await createLinkedPrFixItem(client, {
      repo: "org/repo",
      pr: 15,
      issue: 42,
      lane: "NORMAL",
      type: "REBASE",
      reason: "Mechanical rebase: PR dirty against base (#1327)",
      feedback: ["Mechanical rebase required: this PR is dirty against its base branch (#1327)."],
      evidenceKey: "linked-health:42:2026-01-01T00:00:00.000Z",
    });

    expect(created).toBe(true);
    expect(item.type).toBe("REBASE");
    expect(client.items[0].type).toBe("REBASE");
  });

  it("persists OTHER when the caller passes no type (#1327)", async () => {
    const client = makeClient();
    const { item } = await createLinkedPrFixItem(client, {
      repo: "org/repo",
      pr: 15,
      issue: 42,
      lane: "NORMAL",
      reason: "changes_requested",
      feedback: ["changes_requested"],
      evidenceKey: "linked-health:42:unknown",
    });

    expect(item.type).toBe("OTHER");
    expect(client.items[0].type).toBe("OTHER");
  });

  it("leaves the baseline null when GitHub could not be read", async () => {
    const client = makeClient();
    const { item } = await createLinkedPrFixItem(client, {
      repo: "org/repo",
      pr: 15,
      issue: 42,
      lane: "ESCALATED",
      reason: "failing_checks",
      feedback: ["failing_checks"],
      evidenceKey: "linked-health:42:unknown",
      headSha: null,
    });
    expect(item.headSha).toBeNull();
    expect(item.attemptHeadSha).toBeNull();
  });

  it("returns the concurrent winner untouched on a unique-constraint race", async () => {
    const client = makeClient();
    await enqueuePrFixItem(client, {
      repo: "org/repo",
      pr: 15,
      lane: "escalated",
      reason: "operator blocked",
      feedback: "wait for approval",
      evidenceKey: "operator:1",
    });
    const winner = client.items[0];
    const winnerSnapshot = { ...winner };
    const historyRowsBefore = client.history.length;

    // A concurrent enqueue won the (repo, pr) unique key between our create
    // attempt and its commit: Prisma raises P2002 on the losing insert.
    client.prFixQueueItem.create = async () => {
      const err = new Error("Unique constraint failed on the fields: (`repo`,`pr`)");
      (err as any).code = "P2002";
      throw err;
    };

    const result = await createLinkedPrFixItem(client, {
      repo: "org/repo",
      pr: 15,
      issue: 42,
      lane: "NORMAL",
      reason: "failing_checks",
      feedback: ["failing_checks"],
      evidenceKey: "linked-health:42:unknown",
    });

    expect(result.created).toBe(false);
    expect(result.item.id).toBe(winner.id);
    // No mutation of the winner, and no orphaned history row from the loser.
    expect(client.items).toHaveLength(1);
    expect(client.items[0]).toEqual(winnerSnapshot);
    expect(client.history).toHaveLength(historyRowsBefore);
  });

  it("rethrows a non-constraint failure", async () => {
    const client = makeClient();
    client.prFixQueueItem.create = async () => {
      throw Object.assign(new Error("connection reset"), { code: "P2024" });
    };
    await expect(
      createLinkedPrFixItem(client, {
        repo: "org/repo",
        pr: 15,
        issue: 42,
        lane: "NORMAL",
        reason: "failing_checks",
        feedback: ["failing_checks"],
        evidenceKey: "linked-health:42:unknown",
      }),
    ).rejects.toThrow("connection reset");
    expect(client.history).toHaveLength(0);
  });
});

describe("queue identity folds repo casing (#1145)", () => {
  it("enqueue with different casing resolves to the same row", async () => {
    const client = makeClient();
    await enqueuePrFixItem(client, {
      repo: "Org/Repo",
      pr: 15,
      lane: "normal",
      reason: "first",
      feedback: "f",
      evidenceKey: "e1",
    });
    expect(client.items[0].repo).toBe("org/repo");

    // A second enqueue for the same PR with different casing must land on the
    // same identity, not create a second row that could shadow it.
    await enqueuePrFixItem(client, {
      repo: "ORG/REPO",
      pr: 15,
      lane: "normal",
      reason: "second",
      feedback: "g",
      evidenceKey: "e2",
    });
    expect(client.items).toHaveLength(1);
    expect(client.history.filter((h: any) => h.action === "enqueue")).toHaveLength(2);
  });

  it("mark and requeue find a row written with different casing", async () => {
    const client = makeClient();
    await enqueuePrFixItem(client, {
      repo: "Org/Repo",
      pr: 15,
      lane: "needs-human",
      reason: "r",
      feedback: "f",
      evidenceKey: "e1",
    });
    expect(client.items[0].status).toBe("BLOCKED");
    const requeued = await requeuePrFixItem(client, { repo: "oRg/rEpO", pr: 15 });
    expect(requeued).not.toBeNull();
    expect(client.items).toHaveLength(1);
    expect(client.items[0].status).toBe("QUEUED");

    const marked = await markPrFixItem(client, { repo: "ORG/repo", pr: 15, status: "fixed", alreadyAddressed: true });
    expect(marked.mutated).toBe(true);
    expect(client.items[0].status).toBe("FIXED");
  });

  it("linked materialization with different casing finds the enqueued row instead of duplicating it", async () => {
    const client = makeClient();
    await enqueuePrFixItem(client, {
      repo: "org/repo",
      pr: 15,
      lane: "needs-human",
      reason: "operator blocked",
      feedback: "wait",
      evidenceKey: "op:1",
    });
    expect(client.items[0].status).toBe("BLOCKED");

    // The linked path derives its repo from the issue cache, which is not
    // casing-normalized against the queue row. It must converge on the
    // existing BLOCKED row rather than creating a fresh QUEUED one.
    const result = await createLinkedPrFixItem(client, {
      repo: "Org/Repo",
      pr: 15,
      issue: 42,
      lane: "NORMAL",
      reason: "failing_checks",
      feedback: ["failing_checks"],
      evidenceKey: "linked-health:42:unknown",
    });

    expect(result.created).toBe(false);
    expect(result.item.status).toBe("BLOCKED");
    expect(client.items).toHaveLength(1);
  });

  it("normalizeQueueRepo trims and lowercases", () => {
    expect(normalizeQueueRepo("  Org/Repo  ")).toBe("org/repo");
  });
});

describe("reclaim stale hand-outs (#1211)", () => {
  let client: ReturnType<typeof makeClient>;

  beforeEach(() => {
    client = makeClient();
    surfacingMocks.surfacePrFixBlocked.mockReset();
    surfacingMocks.surfacePrFixBlocked.mockResolvedValue({ labelApplied: true, commentPosted: true, errors: [] });
    surfacingMocks.surfacePrFixParked.mockReset();
    surfacingMocks.surfacePrFixParked.mockResolvedValue({ commentPosted: true, commentUpdated: false, skippedTerminal: false, errors: [] });
    surfacingMocks.surfacePrFixUnblocked.mockReset();
    surfacingMocks.surfacePrFixUnblocked.mockResolvedValue({ labelRemoved: true, commentUpdated: true, errors: [] });
    githubPrsMocks.fetchPullRequestState.mockReset();
    githubPrsMocks.fetchPullRequestState.mockResolvedValue({ state: null, mergedAt: null });
  });

  // Seed a QUEUED item whose current generation was stamped but never
  // acknowledged, past the hand-out timeout.
  async function seedStaleUnacked(pr: number) {
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr, lane: "NORMAL", reason: "r", feedback: "f",
      evidenceKey: `k${pr}`, headSha: "H1",
    });
    const row = client.items.find((i) => i.pr === pr)!;
    row.dispatchedGeneration = row.generation;
    row.dispatchedAt = new Date("2026-01-01T00:00:00Z");
    row.agentHandouts = [`courier@${row.generation}`];
    row.handoutAcks = [];
    row.handoutReclaims = 0;
    return row;
  }

  // 1h after the seeded dispatch — well past the 30m default timeout.
  const STALE_NOW = new Date("2026-01-01T01:00:00Z");

  it("reclaims a stamped-but-unacknowledged hand-out (Courier died before Create)", async () => {
    await seedStaleUnacked(201);
    const historyBefore = client.history.length;
    const report = await reclaimStalePrFixHandouts(client, {
      now: STALE_NOW,
      isPrMergedOrClosed: async () => false,
    });
    expect(report.examined).toBe(1);
    expect(report.reclaimed).toBe(1);
    expect(report.staled).toBe(0);
    expect(report.blocked).toBe(0);
    expect(report.skipped).toBe(0);
    expect(report.unknownState).toBe(0);
    expect(report.errors).toEqual([]);

    const after = client.items[0];
    expect(after.generation).toBe(2);
    expect(after.status).toBe("QUEUED");
    expect(after.agentHandouts).toEqual([]);
    expect(after.handoutAcks).toEqual([]);
    expect(after.dispatchedGeneration).toBeNull();
    expect(after.dispatchedAt).toBeNull();
    expect(after.handoutReclaims).toBe(1);
    expect(after.fixAttempts).toBe(1); // unchanged: no worker ever ran
    const last = client.history.at(-1);
    expect(last).toMatchObject({ action: "reclaim", status: "QUEUED", lane: "NORMAL" });
    expect(last.note).toContain("generation 2");
    expect(last.note).toContain("1211");
    expect(client.history.length).toBe(historyBefore + 1);
  });

  it("reclaims when all eligible agents were handed and none acknowledged", async () => {
    const row = await seedStaleUnacked(202);
    row.agentHandouts = ["alpha@1", "beta@1"];
    row.handoutAcks = [];
    const report = await reclaimStalePrFixHandouts(client, {
      now: STALE_NOW,
      isPrMergedOrClosed: async () => false,
    });
    expect(report.reclaimed).toBe(1);
    expect(client.items[0].generation).toBe(2);
    expect(client.items[0].agentHandouts).toEqual([]);
  });

  it("never reclaims a generation a live worker acknowledged (#1419)", async () => {
    // Acked 48h ago — past the default 24h ack-liveness window — but the
    // agent still shows recent AgentRun activity (heartbeat/report): live.
    const row = await seedStaleUnacked(203);
    row.handoutAcks = ["courier@1"];
    row.handoutAckTimes = ["2025-12-30T01:00:00Z"];
    client.agentRuns.push({
      agentName: "courier",
      createdAt: new Date("2026-01-01T00:45:00Z"), // 15m before STALE_NOW
      finishedAt: null,
    });
    const report = await reclaimStalePrFixHandouts(client, {
      now: STALE_NOW,
      isPrMergedOrClosed: async () => false,
    });
    expect(report.skipped).toBe(1);
    expect(report.reclaimed).toBe(0);
    expect(client.items[0].generation).toBe(1);
    expect(client.items[0].handoutAcks).toEqual(["courier@1"]);
  });

  it("never reclaims a generation with an open associated AgentRun (#1419)", async () => {
    // Acked past the liveness window with no recent agent-wide activity, but
    // an AgentRun row is durably associated with the attempt and still open —
    // live execution evidence protects the acked generation.
    const row = await seedStaleUnacked(216);
    row.handoutAcks = ["courier@1"];
    row.handoutAckTimes = ["2025-12-30T01:00:00Z"];
    client.agentRuns.push({
      agentName: "other-worker",
      createdAt: new Date("2025-12-31T00:00:00Z"), // old agent-wide activity
      prFixQueueItemId: row.id,
      prFixGeneration: row.generation,
      finishedAt: null,
    });
    const report = await reclaimStalePrFixHandouts(client, {
      now: STALE_NOW,
      isPrMergedOrClosed: async () => false,
    });
    expect(report.skipped).toBe(1);
    expect(report.reclaimed).toBe(0);
    expect(client.items[0].handoutAcks).toEqual(["courier@1"]);
  });

  it("never reclaims an acked generation whose ack timestamp is inside the liveness window (#1419)", async () => {
    const row = await seedStaleUnacked(219);
    row.handoutAcks = ["courier@1"];
    row.handoutAckTimes = [new Date(STALE_NOW.getTime() - 60 * 60 * 1000).toISOString()]; // 1h old < 24h window
    const report = await reclaimStalePrFixHandouts(client, {
      now: STALE_NOW,
      isPrMergedOrClosed: async () => false,
    });
    expect(report.skipped).toBe(1);
    expect(report.reclaimed).toBe(0);
    expect(client.items[0].generation).toBe(1);
  });

  it("dates a legacy ack without a timestamp by its dispatch stamp inside the window (fail-closed, #1419)", async () => {
    // Pre-#1419 rows carry acks with no parallel timestamp; the ack is dated
    // by the dispatch stamp, which here is only 1h old — inside the 24h
    // default window, so the generation stays protected.
    const row = await seedStaleUnacked(220);
    row.handoutAcks = ["courier@1"];
    row.handoutAckTimes = [];
    const report = await reclaimStalePrFixHandouts(client, {
      now: STALE_NOW,
      isPrMergedOrClosed: async () => false,
    });
    expect(report.skipped).toBe(1);
    expect(report.reclaimed).toBe(0);
  });

  it("recovers a legacy acked row once its dispatch-aged ack is past the window (#1419)", async () => {
    // The already-stranded population: acked before #1419 shipped (no
    // timestamp), dispatch far in the past, acking agent dead (no activity).
    const row = await seedStaleUnacked(226);
    row.dispatchedAt = new Date("2025-12-28T01:00:00Z"); // ~3 days before STALE_NOW
    row.handoutAcks = ["courier@1"];
    row.handoutAckTimes = [];
    const report = await reclaimStalePrFixHandouts(client, {
      now: STALE_NOW,
      isPrMergedOrClosed: async () => false,
    });
    expect(report.reclaimed).toBe(1);
    expect(client.items[0].generation).toBe(2);
    expect(client.items[0].handoutAcks).toEqual([]);
    expect(client.items[0].handoutAckTimes).toEqual([]);
  });

  it("never reclaims an acked generation when the client lacks the agentRun surface (fail-closed, #1419)", async () => {
    // Production-shaped regression guard (#1419 review): the sweep route
    // hands the reclaimer an asPrFixQueueClient client. A client without the
    // agentRun delegate must fail closed (live), never TypeError-reclaim.
    const row = await seedStaleUnacked(227);
    row.handoutAcks = ["courier@1"];
    row.handoutAckTimes = ["2025-12-30T01:00:00Z"]; // past the default 24h window
    const bare: any = { ...client };
    delete bare.agentRun;
    const report = await reclaimStalePrFixHandouts(bare, {
      now: STALE_NOW,
      isPrMergedOrClosed: async () => false,
    });
    expect(report.skipped).toBe(1);
    expect(report.reclaimed).toBe(0);
    expect(report.errors).toEqual([]);
  });

  it("never reclaims an acked generation when the liveness probe errors (fail-closed, #1419)", async () => {
    const row = await seedStaleUnacked(221);
    row.handoutAcks = ["courier@1"];
    row.handoutAckTimes = ["2025-12-30T01:00:00Z"]; // past the default 24h window
    const report = await reclaimStalePrFixHandouts(client, {
      now: STALE_NOW,
      isPrMergedOrClosed: async () => false,
      agentHasRecentActivity: async () => {
        throw new Error("ledger unavailable");
      },
    });
    // The probe error is live evidence at the call site, not a report error.
    expect(report.skipped).toBe(1);
    expect(report.reclaimed).toBe(0);
    expect(report.errors).toEqual([]);
  });

  it("recovers a single-agent ack+crash hand-out once all liveness evidence is dead (#1419)", async () => {
    const row = await seedStaleUnacked(222);
    row.handoutAcks = ["courier@1"];
    row.handoutAckTimes = ["2026-01-01T00:05:00Z"]; // 55m before STALE_NOW
    const historyBefore = client.history.length;
    const report = await reclaimStalePrFixHandouts(client, {
      now: STALE_NOW,
      ackLivenessMs: 30 * 60 * 1000, // 30m window: the ack is provably past it, no agent activity at all
      isPrMergedOrClosed: async () => false,
    });
    expect(report.reclaimed).toBe(1);
    expect(report.skipped).toBe(0);
    const after = client.items[0];
    expect(after.generation).toBe(2);
    expect(after.agentHandouts).toEqual([]);
    expect(after.handoutAcks).toEqual([]);
    expect(after.handoutAckTimes).toEqual([]);
    expect(after.handoutReceipts).toEqual([]);
    expect(after.handoutReclaims).toBe(1);
    expect(after.dispatchedGeneration).toBeNull();
    expect(after.fixAttempts).toBe(1);
    const last = client.history.at(-1);
    expect(last.action).toBe("reclaim");
    expect(last.note).toContain("#1419");
    expect(client.history.length).toBe(historyBefore + 1);
  });

  it("parks a dead-acknowledged item at the reclaim cap (no_progress, #1419)", async () => {
    const row = await seedStaleUnacked(223);
    row.handoutAcks = ["courier@1"];
    row.handoutAckTimes = ["2026-01-01T00:05:00Z"];
    row.handoutReclaims = 3;
    const prevMaxReclaims = process.env.PR_FIX_MAX_RECLAIMS;
    process.env.PR_FIX_MAX_RECLAIMS = "3";
    try {
      surfacingMocks.surfacePrFixParked.mockClear();
      const report = await reclaimStalePrFixHandouts(client, {
        now: STALE_NOW,
        ackLivenessMs: 30 * 60 * 1000,
        isPrMergedOrClosed: async () => false,
      });
      expect(report.parked).toBe(1);
      expect(report.blocked).toBe(1);
      expect(report.reclaimed).toBe(0);
      const after = client.items[0];
      expect(after.status).toBe("PARKED");
      expect(after.lane).toBe("NORMAL");
      expect(after.outcome).toBe("no_progress");
      expect(after.handoutAckTimes).toEqual([]);
      expect(surfacingMocks.surfacePrFixParked).toHaveBeenCalledTimes(1);
      const last = client.history.at(-1);
      expect(last.note).toContain("#1419");
    } finally {
      if (prevMaxReclaims === undefined) delete process.env.PR_FIX_MAX_RECLAIMS;
      else process.env.PR_FIX_MAX_RECLAIMS = prevMaxReclaims;
    }
  });

  it("does not reclaim while ANY acking agent of the generation is live (#1419)", async () => {
    const row = await seedStaleUnacked(224);
    row.agentHandouts = ["alpha@1", "beta@1"];
    row.handoutAcks = ["alpha@1", "beta@1"];
    row.handoutAckTimes = ["2026-01-01T00:05:00Z", "2026-01-01T00:05:00Z"];
    client.agentRuns.push({
      agentName: "beta", // beta is still alive
      createdAt: new Date("2026-01-01T00:45:00Z"),
      finishedAt: null,
    });
    const report = await reclaimStalePrFixHandouts(client, {
      now: STALE_NOW,
      ackLivenessMs: 30 * 60 * 1000,
      isPrMergedOrClosed: async () => false,
    });
    expect(report.skipped).toBe(1);
    expect(report.reclaimed).toBe(0);
    expect(client.items[0].generation).toBe(1);
  });

  it("a late ack for generation N cannot touch N+1 (generation-mismatch)", async () => {
    const row = await seedStaleUnacked(204);
    row.generation = 2;
    const historyBefore = client.history.length;
    const result = await ackPrFixHandout(client, {
      repo: "org/repo", pr: 204, generation: 1, agentName: "courier",
    });
    expect(result).toEqual({ acknowledged: false, reason: "generation-mismatch" });
    expect(client.items[0].generation).toBe(2);
    expect(client.items[0].handoutAcks).toEqual([]);
    expect(client.history.length).toBe(historyBefore);
  });

  it("parks (PARKED/NORMAL) once the reclaim cap is reached (#1218)", async () => {
    const prev = process.env.PR_FIX_MAX_RECLAIMS;
    process.env.PR_FIX_MAX_RECLAIMS = "3";
    try {
      const row = await seedStaleUnacked(205);
      row.handoutReclaims = 3;
      surfacingMocks.surfacePrFixParked.mockClear();
      const report = await reclaimStalePrFixHandouts(client, {
        now: STALE_NOW,
        isPrMergedOrClosed: async () => false,
      });
      // Both `parked` and `blocked` count the reclaim-cap transition (#1218):
      // `blocked` is the legacy alias for backwards-compatible dashboards,
      // `parked` is the truthful name going forward.
      expect(report.parked).toBe(1);
      expect(report.blocked).toBe(1);
      expect(report.reclaimed).toBe(0);
      const after = client.items[0];
      expect(after.status).toBe("PARKED");
      expect(after.lane).toBe("NORMAL");
      expect(after.outcome).toBe("no_progress");
      expect(after.generation).toBe(1); // terminal: no identity bump
      expect(after.agentHandouts).toEqual([]);
      expect(after.handoutAcks).toEqual([]);
      expect(after.dispatchedGeneration).toBeNull();
      expect(after.dispatchedAt).toBeNull();
      const last = client.history.at(-1);
      expect(last).toMatchObject({ action: "mark", status: "PARKED", lane: "NORMAL", outcome: "no_progress" });
      expect(last.note).toContain("PR_FIX_MAX_RECLAIMS=3");
      expect(last.note).toContain("1211");
      // The reclaim cap never applies the needs-human label/marker (#1218).
      expect(surfacingMocks.surfacePrFixBlocked).not.toHaveBeenCalled();
      // The reclaim cap posts the parked diagnostic (#1218), matching the
      // other cap paths so operators see every PARKED item in one place.
      expect(surfacingMocks.surfacePrFixParked).toHaveBeenCalledTimes(1);
      expect(surfacingMocks.surfacePrFixParked).toHaveBeenCalledWith(
        expect.objectContaining({
          repo: "org/repo",
          pr: 205,
          outcome: "no_progress",
          latestNote: expect.stringContaining("1211"),
        }),
      );
    } finally {
      if (prev === undefined) delete process.env.PR_FIX_MAX_RECLAIMS;
      else process.env.PR_FIX_MAX_RECLAIMS = prev;
    }
  });

  it("a concurrent re-issue no-ops the terminal PARKED write at the reclaim cap (#1218)", async () => {
    const row = await seedStaleUnacked(230);
    // At the reclaim cap: the sweep's terminal write would PARK this item.
    row.handoutReclaims = 3;
    const historyBefore = client.history.length;
    // A concurrent re-issue bumps the generation between the sweep's read and
    // its terminal write, so the generation pin must make the PARKED write a
    // no-op rather than parking a row a newer generation now owns.
    client.hooks.beforeUpdateMany = () => {
      client.items[0].generation = client.items[0].generation + 1;
    };
    const report = await reclaimStalePrFixHandouts(client, {
      now: STALE_NOW,
      maxReclaims: 3,
      isPrMergedOrClosed: async () => false,
    });

    expect(report.blocked).toBe(0);
    expect(report.staled).toBe(0);
    expect(report.reclaimed).toBe(0);
    expect(report.skipped).toBe(1);
    expect(client.items[0].status).toBe("QUEUED");
    expect(client.items[0].generation).toBe(2);
    expect(client.history.length).toBe(historyBefore);
    expect(client.history.some((h) => h.status === "PARKED")).toBe(false);
  });

  it("accumulates the reclaim bound across repeated sweeps until the cap parks the item", async () => {
    await seedStaleUnacked(215);
    // The sweep clears the stamp on each reclaim, so a further sweep only sees
    // a stale hand-out once the item is re-stamped stale — mirroring next-task
    // handing the fresh generation out again. Never set handoutReclaims directly.
    const restampStale = () => {
      const current = client.items[0];
      current.dispatchedGeneration = current.generation;
      current.dispatchedAt = new Date("2026-01-01T00:00:00Z");
      current.agentHandouts = [`courier@${current.generation}`];
    };

    const generations: number[] = [];
    for (let i = 1; i <= 3; i += 1) {
      restampStale();
      const report = await reclaimStalePrFixHandouts(client, {
        now: STALE_NOW,
        maxReclaims: 3,
        isPrMergedOrClosed: async () => false,
      });
      expect(report.reclaimed).toBe(1);
      expect(client.items[0].handoutReclaims).toBe(i);
      generations.push(client.items[0].generation);
    }
    expect(generations).toEqual([2, 3, 4]);

    // The 4th sweep is past the cap: PARKED / NORMAL, no further bump.
    restampStale();
    const finalReport = await reclaimStalePrFixHandouts(client, {
      now: STALE_NOW,
      maxReclaims: 3,
      isPrMergedOrClosed: async () => false,
    });
    expect(finalReport.blocked).toBe(1);
    expect(finalReport.reclaimed).toBe(0);
    expect(client.items[0].status).toBe("PARKED");
    expect(client.items[0].lane).toBe("NORMAL");
    expect(client.items[0].generation).toBe(4);
  });

  it("a reclaimed item is re-dispatchable: no per-agent suppression survives the identity change", async () => {
    const row = await seedStaleUnacked(216);
    row.agentHandouts = ["agent@1"];
    // The agent already held generation 1, so a re-hand was suppressed before.
    expect(agentAlreadyHanded({ agentHandouts: row.agentHandouts, generation: row.generation }, "agent")).toBe(true);

    const report = await reclaimStalePrFixHandouts(client, {
      now: STALE_NOW,
      isPrMergedOrClosed: async () => false,
    });
    expect(report.reclaimed).toBe(1);

    // Reclaimed to a new generation with a cleared hand-out list: the same
    // agent can be handed the fresh attempt again.
    const reclaimed = client.items[0];
    expect(agentAlreadyHanded(
      { agentHandouts: reclaimed.agentHandouts, generation: reclaimed.generation },
      "agent",
    )).toBe(false);
  });

  it("reaps a stale unacknowledged hand-out to STALE when the PR is merged or closed", async () => {
    await seedStaleUnacked(206);
    const report = await reclaimStalePrFixHandouts(client, {
      now: STALE_NOW,
      isPrMergedOrClosed: async () => true,
    });
    expect(report.staled).toBe(1);
    expect(report.reclaimed).toBe(0);
    const after = client.items[0];
    expect(after.status).toBe("STALE");
    expect(after.agentHandouts).toEqual([]);
    expect(after.handoutAcks).toEqual([]);
    expect(after.dispatchedGeneration).toBeNull();
    expect(after.dispatchedAt).toBeNull();
    const last = client.history.at(-1);
    expect(last).toMatchObject({ action: "mark", status: "STALE" });
    expect(last.note).toContain("1211");
  });

  it("defers (unknownState) when the PR state cannot be determined, without mutating", async () => {
    await seedStaleUnacked(207);
    const historyBefore = client.history.length;
    const report = await reclaimStalePrFixHandouts(client, {
      now: STALE_NOW,
      isPrMergedOrClosed: async () => null,
    });
    expect(report.unknownState).toBe(1);
    expect(report.reclaimed).toBe(0);
    expect(report.staled).toBe(0);
    expect(report.blocked).toBe(0);
    expect(report.skipped).toBe(0);
    expect(client.items[0].generation).toBe(1);
    expect(client.items[0].status).toBe("QUEUED");
    expect(client.items[0].dispatchedGeneration).toBe(1);
    expect(client.history.length).toBe(historyBefore);
  });

  it("a hand-out ack landing in the read→write gap no-ops the pinned reclaim", async () => {
    const row = await seedStaleUnacked(208);
    row.handoutAcks = [];
    // The ack lands right before the reclaim's conditional write, so the
    // handoutAcks pin misses and the live attempt is not clobbered.
    client.hooks.beforeUpdateMany = () => {
      client.items[0].handoutAcks = ["courier@1"];
    };
    const report = await reclaimStalePrFixHandouts(client, {
      now: STALE_NOW,
      isPrMergedOrClosed: async () => false,
    });
    expect(report.skipped).toBe(1);
    expect(report.reclaimed).toBe(0);
    expect(client.items[0].generation).toBe(1);
    expect(client.items[0].handoutAcks).toEqual(["courier@1"]);
  });

  it("uses the GitHub PR-state probe by default (open reclaims, merged_at stales)", async () => {
    await seedStaleUnacked(211);
    githubPrsMocks.fetchPullRequestState.mockResolvedValueOnce({ state: "open", mergedAt: null });
    const openReport = await reclaimStalePrFixHandouts(client, { now: STALE_NOW });
    expect(openReport.reclaimed).toBe(1);
    expect(githubPrsMocks.fetchPullRequestState).toHaveBeenCalledWith("org/repo", 211);

    await seedStaleUnacked(212);
    githubPrsMocks.fetchPullRequestState.mockResolvedValueOnce({ state: null, mergedAt: "2026-01-01T00:00:00Z" });
    const mergedReport = await reclaimStalePrFixHandouts(client, { now: STALE_NOW });
    expect(mergedReport.staled).toBe(1);
  });

  it("ackPrFixHandout appends the token with an ack history row, idempotently", async () => {
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 209, lane: "NORMAL", reason: "r", feedback: "f",
      evidenceKey: "k209", headSha: "H1",
    });
    const row = client.items[0];
    row.dispatchedGeneration = row.generation;
    row.dispatchedAt = new Date("2026-01-01T00:00:00Z");
    // The route only hands out to agents that appear in agentHandouts; mirror
    // the stamped hand-out here so the new not-handed check accepts the ack.
    row.agentHandouts = [`courier@${row.generation}`];
    const historyBefore = client.history.length;

    const first = await ackPrFixHandout(client, {
      repo: "org/repo", pr: 209, generation: 1, agentName: "courier",
    });
    expect(first.acknowledged).toBe(true);
    if (!first.acknowledged) throw new Error("expected ack");
    expect(first.item.handoutAcks).toEqual(["courier@1"]);
    // #1419: the ack records a parallel landing timestamp.
    expect(first.item.handoutAckTimes).toHaveLength(1);
    expect(Number.isNaN(Date.parse(first.item.handoutAckTimes[0]))).toBe(false);
    const ackHistory = client.history.at(-1);
    expect(ackHistory).toMatchObject({ action: "ack", status: "QUEUED" });
    expect(ackHistory.note).toContain("generation 1");

    // Duplicate ack: idempotent, no second history row.
    const second = await ackPrFixHandout(client, {
      repo: "org/repo", pr: 209, generation: 1, agentName: "courier",
    });
    expect(second).toEqual({ acknowledged: false, reason: "already-acknowledged" });
    expect(client.items[0].handoutAcks).toEqual(["courier@1"]);
    expect(client.history.length).toBe(historyBefore + 1);
  });

  it("ackPrFixHandout refuses an unstamped generation (not-stamped) without mutating", async () => {
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 213, lane: "NORMAL", reason: "r", feedback: "f",
      evidenceKey: "k213", headSha: "H1",
    });
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 214, lane: "NORMAL", reason: "r", feedback: "f",
      evidenceKey: "k214", headSha: "H1",
    });
    // 213: right generation but never handed out (both stamp columns null).
    // 214: generation stamped but no dispatchedAt — still not a live hand-out.
    const second = client.items.find((i) => i.pr === 214)!;
    second.dispatchedGeneration = second.generation;
    second.dispatchedAt = null;
    expect(client.items.find((i) => i.pr === 213)!.dispatchedGeneration).toBeNull();
    expect(client.items.find((i) => i.pr === 213)!.dispatchedAt).toBeNull();
    const historyBefore = client.history.length;

    const bothNull = await ackPrFixHandout(client, {
      repo: "org/repo", pr: 213, generation: 1, agentName: "courier",
    });
    const noDispatchedAt = await ackPrFixHandout(client, {
      repo: "org/repo", pr: 214, generation: 1, agentName: "courier",
    });

    expect(bothNull).toEqual({ acknowledged: false, reason: "not-stamped" });
    expect(noDispatchedAt).toEqual({ acknowledged: false, reason: "not-stamped" });
    expect(client.items.find((i) => i.pr === 213)!.handoutAcks).toEqual([]);
    expect(client.items.find((i) => i.pr === 214)!.handoutAcks).toEqual([]);
    expect(client.history.length).toBe(historyBefore);
  });

  it("ackPrFixHandout refuses a non-QUEUED item and a missing item", async () => {
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 210, lane: "NORMAL", reason: "r", feedback: "f",
      evidenceKey: "k210", headSha: "H1",
    });
    await markPrFixItem(client, { repo: "org/repo", pr: 210, status: "FIXED" });
    const notQueued = await ackPrFixHandout(client, {
      repo: "org/repo", pr: 210, generation: 1, agentName: "courier",
    });
    expect(notQueued).toEqual({ acknowledged: false, reason: "not-queued" });

    const notFound = await ackPrFixHandout(client, {
      repo: "org/repo", pr: 999, generation: 1, agentName: "courier",
    });
    expect(notFound).toEqual({ acknowledged: false, reason: "not-found" });
  });

  it("ackPrFixHandout refuses an agent that was not handed the item (not-handed) without mutating", async () => {
    // (#1211 review) The ack must come from an authenticated agent that
    // appears in the item's hand-out records at the stamped generation. A
    // bare-agentName ack from a token that never received the hand-out
    // cannot pin a future reclaim against the worker that actually has it.
    const row = await seedStaleUnacked(217);
    // Hand it out to a different agent than the one that will ack.
    row.agentHandouts = [`someone-else@${row.generation}`];
    const historyBefore = client.history.length;

    const result = await ackPrFixHandout(client, {
      repo: "org/repo", pr: 217, generation: 1, agentName: "courier",
    });

    expect(result).toEqual({ acknowledged: false, reason: "not-handed" });
    expect(row.handoutAcks).toEqual([]);
    expect(client.history.length).toBe(historyBefore);
  });

  it("an ack landing in the read→write gap no-ops the pinned STALE write (#1211 review)", async () => {
    // Race regression: a worker that acks the moment before the sweep's
    // STALE write must not be wiped to STALE. The fix pins the ack-list
    // snapshot on the terminal update so the pin misses and the live
    // attempt survives the sweep.
    const row = await seedStaleUnacked(218);
    row.handoutAcks = [];
    let hookFired = false;
    client.hooks.beforeUpdateMany = () => {
      if (hookFired) return;
      hookFired = true;
      client.items[0].handoutAcks = ["courier@1"];
    };
    const report = await reclaimStalePrFixHandouts(client, {
      now: STALE_NOW,
      isPrMergedOrClosed: async () => true, // would otherwise STALE
    });
    // The terminal write missed its pin; the live ack is preserved and the
    // row is left alone for the next sweep tick. The miss is counted as
    // `skipped` so the report still surfaces it.
    expect(report.staled).toBe(0);
    expect(report.skipped).toBe(1);
    expect(report.examined).toBe(1);
    expect(client.items[0].status).toBe("QUEUED");
    expect(client.items[0].handoutAcks).toEqual(["courier@1"]);
  });

  it("an ack landing in the read→write gap no-ops the pinned BLOCKED write at the cap (#1211 review)", async () => {
    // Same race regression at the max-reclaims boundary: a worker acking
    // the moment before the sweep's BLOCKED write must not be wiped to
    // NEEDS_HUMAN, where it would never be reclaimed again.
    const row = await seedStaleUnacked(219);
    row.handoutReclaims = 3;
    row.handoutAcks = [];
    let hookFired = false;
    client.hooks.beforeUpdateMany = () => {
      if (hookFired) return;
      hookFired = true;
      client.items[0].handoutAcks = ["courier@1"];
    };
    const report = await reclaimStalePrFixHandouts(client, {
      now: STALE_NOW,
      isPrMergedOrClosed: async () => false, // would otherwise BLOCK
      maxReclaims: 3,
    });
    expect(report.blocked).toBe(0);
    expect(report.skipped).toBe(1);
    expect(report.examined).toBe(1);
    expect(client.items[0].status).toBe("QUEUED");
    expect(client.items[0].lane).toBe("NORMAL");
    expect(client.items[0].handoutAcks).toEqual(["courier@1"]);
  });

  it("the reclaimer filters on dispatchedAt and paginates past ineligible rows (#1211 review)", async () => {
    // Regression: a non-stamped or freshly-stamped row must not occupy the
    // head of the reclaim window. The WHERE clause now excludes them, and
    // the sweep pages through eligible rows in dispatchedAt order until
    // the table is drained.
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 220, lane: "NORMAL", reason: "r", feedback: "f",
      evidenceKey: "k220", headSha: "H1",
    });
    // 220: never stamped at all (no dispatchedAt). Must not be reclaimed
    // nor counted as examined.
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 221, lane: "NORMAL", reason: "r", feedback: "f",
      evidenceKey: "k221", headSha: "H1",
    });
    const fresh = client.items.find((i) => i.pr === 221)!;
    fresh.dispatchedGeneration = fresh.generation;
    // Stamped 5 minutes ago — within the 30-minute default timeout, also
    // ineligible.
    fresh.dispatchedAt = new Date(STALE_NOW.getTime() - 5 * 60 * 1000);
    fresh.agentHandouts = [`courier@${fresh.generation}`];
    // 222: the only one that's actually stale.
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 222, lane: "NORMAL", reason: "r", feedback: "f",
      evidenceKey: "k222", headSha: "H1",
    });
    const stale = client.items.find((i) => i.pr === 222)!;
    stale.dispatchedGeneration = stale.generation;
    stale.dispatchedAt = new Date("2026-01-01T00:00:00Z");
    stale.agentHandouts = [`courier@${stale.generation}`];

    const report = await reclaimStalePrFixHandouts(client, {
      now: STALE_NOW,
      isPrMergedOrClosed: async () => false,
      batchSize: 50,
    });
    // 220 (unstamped) and 221 (within timeout) are filtered out of the
    // SQL — the sweep never even examined them — and only 222 reclaims.
    expect(report.examined).toBe(1);
    expect(report.reclaimed).toBe(1);
    expect(client.items.find((i) => i.pr === 220)!.status).toBe("QUEUED");
    expect(client.items.find((i) => i.pr === 221)!.status).toBe("QUEUED");
    expect(client.items.find((i) => i.pr === 222)!.status).toBe("QUEUED");
    expect(client.items.find((i) => i.pr === 222)!.generation).toBe(2);
  });

  it("the reclaimer paginates across multiple batches when eligible rows exceed batchSize (#1211 review)", async () => {
    // >50 mixed-queue liveness regression: a batch of stale rows larger
    // than the page size must not silently strand the tail. The sweep
    // pages through eligible rows in dispatchedAt order; each reclaim
    // nulls the row's dispatchedAt, so a second sweep with the same `now`
    // sees the still-stale remainder — the SQL filter is the natural
    // page boundary. Mirror the real sweep behavior: after each pass,
    // leave the still-stale items' state untouched and re-stamp them so
    // the next pass sees them.
    for (let pr = 300; pr < 360; pr += 1) {
      await enqueuePrFixItem(client, {
        repo: "org/repo", pr, lane: "NORMAL", reason: "r", feedback: "f",
        evidenceKey: `k${pr}`, headSha: "H1",
      });
      const r = client.items.find((i) => i.pr === pr)!;
      r.dispatchedGeneration = r.generation;
      r.dispatchedAt = new Date(STALE_NOW.getTime() - 60 * 60 * 1000);
      r.agentHandouts = [`courier@${r.generation}`];
    }
    // First pass: pages of 50, reclaims the first 50 and leaves the
    // rest still-stale. The first pass should not silently strand the
    // tail — it should examine up to batchSize and return.
    const firstPass = await reclaimStalePrFixHandouts(client, {
      now: STALE_NOW,
      isPrMergedOrClosed: async () => false,
      batchSize: 50,
    });
    expect(firstPass.examined).toBe(50);
    expect(firstPass.reclaimed).toBe(50);
    // First 50 moved to generation 2; the rest stayed at generation 1.
    // Re-find by pr — the fixture's updateMany replaces the row object.
    for (let pr = 300; pr < 350; pr += 1) {
      expect(client.items.find((i) => i.pr === pr)!.generation).toBe(2);
    }
    for (let pr = 350; pr < 360; pr += 1) {
      expect(client.items.find((i) => i.pr === pr)!.generation).toBe(1);
    }
    // A second pass with `now` advanced past the re-stamped items'
    // remaining age: the reclaimer re-stamps the tail items and reclaims
    // them, completing the sweep.
    for (let pr = 350; pr < 360; pr += 1) {
      const r = client.items.find((i) => i.pr === pr)!;
      r.dispatchedAt = new Date(STALE_NOW.getTime() - 60 * 60 * 1000);
      r.agentHandouts = [`courier@${r.generation}`];
    }
    const secondPass = await reclaimStalePrFixHandouts(client, {
      now: STALE_NOW,
      isPrMergedOrClosed: async () => false,
      batchSize: 50,
    });
    expect(secondPass.examined).toBe(10);
    expect(secondPass.reclaimed).toBe(10);
    for (let pr = 350; pr < 360; pr += 1) {
      expect(client.items.find((i) => i.pr === pr)!.generation).toBe(2);
    }
  });

  it("the reclaimer never silently strands a page of mixed eligibility when rows are re-stamped (#1211 review)", async () => {
    // Same-shape regression: a single sweep that pages 50 rows with a
    // mix of eligible (stale) and ineligible (not-stamped) items must
    // not silently strand later eligible items. Here the WHERE filter
    // already excludes the ineligible rows from the result set, so the
    // first page returns only eligible ones; the second pass catches
    // the rest. Verify the union covers everything eligible.
    const eligiblePrs: number[] = [];
    for (let pr = 400; pr < 470; pr += 1) {
      await enqueuePrFixItem(client, {
        repo: "org/repo", pr, lane: "NORMAL", reason: "r", feedback: "f",
        evidenceKey: `k${pr}`, headSha: "H1",
      });
      const r = client.items.find((i) => i.pr === pr)!;
      // Half the rows are never stamped — they must be excluded by the
      // WHERE clause, not silently absorbed into the page.
      if (pr % 2 === 0) {
        r.dispatchedGeneration = r.generation;
        r.dispatchedAt = new Date(STALE_NOW.getTime() - 60 * 60 * 1000);
        r.agentHandouts = [`courier@${r.generation}`];
        eligiblePrs.push(pr);
      }
    }
    expect(eligiblePrs.length).toBe(35);
    // One pass pages 50; the WHERE filter cuts the unstamped rows, so
    // only the 35 eligible are seen and reclaimed.
    const report = await reclaimStalePrFixHandouts(client, {
      now: STALE_NOW,
      isPrMergedOrClosed: async () => false,
      batchSize: 50,
    });
    expect(report.examined).toBe(35);
    expect(report.reclaimed).toBe(35);
    for (const pr of eligiblePrs) {
      // The fixture's updateMany replaces the row object; re-find by pr so
      // we observe the new generation rather than the pre-sweep snapshot.
      const r = client.items.find((i) => i.pr === pr)!;
      expect(r.generation).toBe(2);
    }
  });

  it("parseAckPrFixHandoutInput validates its input", () => {
    expect(parseAckPrFixHandoutInput(null)).toEqual({ error: "Invalid JSON body" });
    expect(parseAckPrFixHandoutInput("x")).toEqual({ error: "Invalid JSON body" });
    expect(parseAckPrFixHandoutInput({})).toEqual({ error: "Missing required field: repo" });
    expect(parseAckPrFixHandoutInput({ repo: "o/r" })).toEqual({ error: "Missing required field: pr" });
    expect(parseAckPrFixHandoutInput({ repo: "o/r", pr: 1 })).toEqual({ error: "generation must be an integer >= 1" });
    expect(parseAckPrFixHandoutInput({ repo: "o/r", pr: 1, generation: 0 })).toEqual({ error: "generation must be an integer >= 1" });
    expect(parseAckPrFixHandoutInput({ repo: "o/r", pr: 1, generation: 1.5 })).toEqual({ error: "generation must be an integer >= 1" });
    // agentName is now required (#1211 review): the route layer derives the
    // actor from the bearer token, but a missing body field surfaces as 400
    // before any DB read so a missing x-agent-name header gets a clear error.
    expect(parseAckPrFixHandoutInput({ repo: "o/r", pr: 1, generation: 1 })).toEqual({
      error: "Missing required field: agentName",
    });
    expect(parseAckPrFixHandoutInput({ repo: "o/r", pr: 1, generation: 1, agentName: 7 })).toEqual({
      error: "agentName must be a string",
    });
    expect(parseAckPrFixHandoutInput({ repo: "o/r", pr: 1, generation: 1, agentName: "  " })).toEqual({
      error: "Missing required field: agentName",
    });
    expect(parseAckPrFixHandoutInput({ repo: "  o/r  ", pr: 1, generation: 2, agentName: "  courier  " })).toEqual({
      repo: "o/r", pr: 1, generation: 2, agentName: "courier",
    });
  });

  it("exposes the env-bounded defaults and getters", () => {
    expect(DEFAULT_PR_FIX_HANDOUT_TIMEOUT_MS).toBe(30 * 60 * 1000);
    expect(DEFAULT_PR_FIX_MAX_RECLAIMS).toBe(3);
    expect(DEFAULT_PR_FIX_ACK_LIVENESS_MS).toBe(24 * 60 * 60 * 1000);
    const prevTimeout = process.env.PR_FIX_HANDOUT_TIMEOUT_MS;
    const prevReclaims = process.env.PR_FIX_MAX_RECLAIMS;
    const prevAckLiveness = process.env.PR_FIX_ACK_LIVENESS_MS;
    try {
      delete process.env.PR_FIX_HANDOUT_TIMEOUT_MS;
      delete process.env.PR_FIX_MAX_RECLAIMS;
      delete process.env.PR_FIX_ACK_LIVENESS_MS;
      expect(prFixHandoutTimeoutMs()).toBe(DEFAULT_PR_FIX_HANDOUT_TIMEOUT_MS);
      expect(maxPrFixReclaims()).toBe(DEFAULT_PR_FIX_MAX_RECLAIMS);
      expect(prFixAckLivenessMs()).toBe(DEFAULT_PR_FIX_ACK_LIVENESS_MS);
      process.env.PR_FIX_HANDOUT_TIMEOUT_MS = "1000";
      process.env.PR_FIX_MAX_RECLAIMS = "7";
      process.env.PR_FIX_ACK_LIVENESS_MS = String(48 * 60 * 60 * 1000);
      expect(prFixHandoutTimeoutMs()).toBe(1000);
      expect(maxPrFixReclaims()).toBe(7);
      expect(prFixAckLivenessMs()).toBe(48 * 60 * 60 * 1000);
      // #1419 review: the ack-liveness knob is clamped 1h–7d — a value below
      // the floor would make every acked generation near-immediately
      // reclaimable (and shrink the agent-activity horizon with it).
      process.env.PR_FIX_ACK_LIVENESS_MS = "1000";
      expect(prFixAckLivenessMs()).toBe(60 * 60 * 1000);
      process.env.PR_FIX_ACK_LIVENESS_MS = String(30 * 24 * 60 * 60 * 1000);
      expect(prFixAckLivenessMs()).toBe(7 * 24 * 60 * 60 * 1000);
      process.env.PR_FIX_HANDOUT_TIMEOUT_MS = "0";
      process.env.PR_FIX_MAX_RECLAIMS = "nope";
      process.env.PR_FIX_ACK_LIVENESS_MS = "nope";
      expect(prFixHandoutTimeoutMs()).toBe(DEFAULT_PR_FIX_HANDOUT_TIMEOUT_MS);
      expect(maxPrFixReclaims()).toBe(DEFAULT_PR_FIX_MAX_RECLAIMS);
      expect(prFixAckLivenessMs()).toBe(DEFAULT_PR_FIX_ACK_LIVENESS_MS);
    } finally {
      if (prevTimeout === undefined) delete process.env.PR_FIX_HANDOUT_TIMEOUT_MS;
      else process.env.PR_FIX_HANDOUT_TIMEOUT_MS = prevTimeout;
      if (prevReclaims === undefined) delete process.env.PR_FIX_MAX_RECLAIMS;
      else process.env.PR_FIX_MAX_RECLAIMS = prevReclaims;
    }
  });
});

// ─── Approved-advisory reclaim hold (#1901) ─────────────────────────────────
//
// Under DISPATCH_APPROVED_ADVISORY_MODE=hold the stale hand-out reclaimer
// does not re-dispatch a REVIEW_FEEDBACK row whose stored findings the
// machine surface proves advisory-only on a PR whose current head carries an
// authoritative approval with no standing change request. Every unproven arm
// fails open to the normal reclaim.

describe("approved-advisory reclaim hold (#1901)", () => {
  let client: ReturnType<typeof makeClient>;

  const ADV_HEAD_R = "76cb576500000000000000000000000000000000";
  const ADV_OTHER_HEAD_R = "5d8ad35800000000000000000000000000000000";
  const STALE_NOW_R = new Date("2026-01-01T01:00:00Z");
  const ADV_DISPATCHED_AT = new Date("2026-01-01T00:00:00Z");

  beforeEach(() => {
    client = makeClient();
    surfacingMocks.surfacePrFixBlocked.mockReset();
    surfacingMocks.surfacePrFixBlocked.mockResolvedValue({ labelApplied: true, commentPosted: true, errors: [] });
    surfacingMocks.surfacePrFixParked.mockReset();
    surfacingMocks.surfacePrFixParked.mockResolvedValue({ commentPosted: true, commentUpdated: false, skippedTerminal: false, errors: [] });
    surfacingMocks.surfacePrFixUnblocked.mockReset();
    surfacingMocks.surfacePrFixUnblocked.mockResolvedValue({ labelRemoved: true, commentUpdated: true, errors: [] });
    githubPrsMocks.fetchPullRequestState.mockReset();
    githubPrsMocks.fetchPullRequestState.mockResolvedValue({ state: null, mergedAt: null });
    githubPrsMocks.fetchPullRequestHeadSha.mockReset();
    githubPrsMocks.fetchPullRequestHeadSha.mockResolvedValue(ADV_HEAD_R);
    githubPrsMocks.fetchPullRequestReviews.mockReset();
    githubPrsMocks.fetchPullRequestReviews.mockResolvedValue(null);
    delete process.env.DISPATCH_APPROVED_ADVISORY_MODE;
    // #1901: the recovery gate only trusts a machine surface from a
    // configured reviewer publisher (#1833); the seeded rows record that
    // publisher on every body.
    process.env.PR_REVIEWER_IDENTITIES = "saffron[bot]";
  });

  afterEach(() => {
    delete process.env.DISPATCH_APPROVED_ADVISORY_MODE;
    delete process.env.PR_REVIEWER_IDENTITIES;
  });

  async function seedStaleReviewRow(pr: number, feedback: string[]) {
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr, lane: "NORMAL", type: "REVIEW_FEEDBACK",
      reason: "PR review: findings carried without a blocking verdict",
      feedback: feedback[0],
      evidenceKey: `k${pr}`, headSha: ADV_HEAD_R,
    });
    const row = client.items.find((i) => i.pr === pr)!;
    row.feedback = feedback;
    // #1901: every seeded body was published by the configured reviewer.
    row.feedbackPublishers = feedback.map(() => "saffron[bot]");
    row.dispatchedGeneration = row.generation;
    row.dispatchedAt = ADV_DISPATCHED_AT;
    row.agentHandouts = [`courier@${row.generation}`];
    row.handoutAcks = [];
    row.handoutReclaims = 0;
    return row;
  }

  const ADV_AI_INFO =
    '<!-- ai-pr-reviewer:{"review_result":"findings","open_findings":[{"severity":"info","message":"naming nit"}]} -->';
  const ADV_AI_MAJOR =
    '<!-- ai-pr-reviewer:{"review_result":"findings","open_findings":[{"severity":"major","message":"real bug"}]} -->';

  function advApprovalLive(commitId: string | null = ADV_HEAD_R, actor = "saffron[bot]") {
    return [{ id: 6421295035, user: actor, state: "APPROVED", submittedAt: "2026-12-19T03:33:03Z", commitId, body: null }];
  }

  function holdMode() {
    process.env.DISPATCH_APPROVED_ADVISORY_MODE = "hold";
  }

  it("defers the stale hand-out of an approved advisory row under hold mode", async () => {
    holdMode();
    githubPrsMocks.fetchPullRequestReviews.mockResolvedValue(advApprovalLive());
    const row = await seedStaleReviewRow(301, [ADV_AI_INFO]);
    const report = await reclaimStalePrFixHandouts(client, {
      now: STALE_NOW_R,
      isPrMergedOrClosed: async () => false,
    });
    expect(report.examined).toBe(1);
    expect(report.reclaimed).toBe(0);
    expect(report.approvedAdvisoryHeld).toBe(1);
    expect(report.errors).toEqual([]);
    // The row is untouched: same generation, same stale stamp, still QUEUED.
    expect(client.items[0].generation).toBe(1);
    expect(client.items[0].status).toBe("QUEUED");
    expect(client.items[0].dispatchedGeneration).toBe(1);
    expect(client.items[0].dispatchedAt).toEqual(ADV_DISPATCHED_AT);
    expect(row.handoutReclaims).toBe(0);
  });

  it("reclaims the same row under the default work mode", async () => {
    githubPrsMocks.fetchPullRequestReviews.mockResolvedValue(advApprovalLive());
    await seedStaleReviewRow(302, [ADV_AI_INFO]);
    const report = await reclaimStalePrFixHandouts(client, {
      now: STALE_NOW_R,
      isPrMergedOrClosed: async () => false,
    });
    expect(report.reclaimed).toBe(1);
    expect(report.approvedAdvisoryHeld).toBe(0);
    expect(client.items[0].generation).toBe(2);
  });

  it("reclaims under an unrecognized mode value (the documented default runs)", async () => {
    process.env.DISPATCH_APPROVED_ADVISORY_MODE = "suppres";
    githubPrsMocks.fetchPullRequestReviews.mockResolvedValue(advApprovalLive());
    await seedStaleReviewRow(303, [ADV_AI_INFO]);
    const report = await reclaimStalePrFixHandouts(client, {
      now: STALE_NOW_R,
      isPrMergedOrClosed: async () => false,
    });
    expect(report.reclaimed).toBe(1);
    expect(report.approvedAdvisoryHeld).toBe(0);
  });

  it("reclaims a row whose stored findings include a mandatory severity", async () => {
    holdMode();
    githubPrsMocks.fetchPullRequestReviews.mockResolvedValue(advApprovalLive());
    await seedStaleReviewRow(304, [ADV_AI_INFO, ADV_AI_MAJOR]);
    const report = await reclaimStalePrFixHandouts(client, {
      now: STALE_NOW_R,
      isPrMergedOrClosed: async () => false,
    });
    expect(report.reclaimed).toBe(1);
    expect(report.approvedAdvisoryHeld).toBe(0);
  });

  it("reclaims when no authoritative approval exists or the forge is unreadable", async () => {
    holdMode();
    // No approval on the PR at all.
    githubPrsMocks.fetchPullRequestReviews.mockResolvedValue([]);
    await seedStaleReviewRow(305, [ADV_AI_INFO]);
    expect(
      (await reclaimStalePrFixHandouts(client, { now: STALE_NOW_R, isPrMergedOrClosed: async () => false })).reclaimed,
    ).toBe(1);

    // Unreadable forge: fail open to the normal reclaim.
    client = makeClient();
    githubPrsMocks.fetchPullRequestReviews.mockResolvedValue(null);
    await seedStaleReviewRow(306, [ADV_AI_INFO]);
    expect(
      (await reclaimStalePrFixHandouts(client, { now: STALE_NOW_R, isPrMergedOrClosed: async () => false })).reclaimed,
    ).toBe(1);
  });

  it("reclaims when a standing changes request survives another reviewer's approval", async () => {
    holdMode();
    githubPrsMocks.fetchPullRequestReviews.mockResolvedValue([
      ...advApprovalLive(),
      { id: 6421295036, user: "joryirving", state: "CHANGES_REQUESTED", submittedAt: "2026-12-19T04:00:00Z", commitId: ADV_HEAD_R, body: null },
    ]);
    await seedStaleReviewRow(307, [ADV_AI_INFO]);
    const report = await reclaimStalePrFixHandouts(client, {
      now: STALE_NOW_R,
      isPrMergedOrClosed: async () => false,
    });
    expect(report.reclaimed).toBe(1);
    expect(report.approvedAdvisoryHeld).toBe(0);
  });

  it("reclaims rows whose evidence carries no machine surface or binds to another head", async () => {
    holdMode();
    githubPrsMocks.fetchPullRequestReviews.mockResolvedValue(advApprovalLive());
    // Unweighted prose: no machine proof of advisory-only.
    await seedStaleReviewRow(308, ["This test could be named more clearly."]);
    expect(
      (await reclaimStalePrFixHandouts(client, { now: STALE_NOW_R, isPrMergedOrClosed: async () => false })).reclaimed,
    ).toBe(1);

    // A handoff envelope naming another head proves nothing about this head.
    client = makeClient();
    const staleEnvelope = `<!-- ai-pr-reviewer-handoff:v1 -->\n\`\`\`json\n${JSON.stringify({
      schema: "review-handoff/v1",
      review_id: "stale-1",
      head_sha: ADV_OTHER_HEAD_R,
      verdict: "approve",
      review_result: "findings",
      required_checks: "complete",
      items: [{ id: null, severity: "info", message: "naming nit" }],
      items_total: 1,
      items_truncated: false,
    })}\n\`\`\``;
    await seedStaleReviewRow(309, [staleEnvelope]);
    expect(
      (await reclaimStalePrFixHandouts(client, { now: STALE_NOW_R, isPrMergedOrClosed: async () => false })).reclaimed,
    ).toBe(1);
  });

  it("skips every advisory-gate forge read for a row whose stored feedback carries no machine surface (#1901 review)", async () => {
    holdMode();
    // The approval is live and the head readable: were the gate to consult
    // them, the row would hold. The binding-agnostic floor proves the prose
    // set unprovable under ANY head binding, so neither read is paid and the
    // sweep reclaims exactly as before (#1901 review: per-sweep cost).
    githubPrsMocks.fetchPullRequestReviews.mockResolvedValue(advApprovalLive());
    await seedStaleReviewRow(314, ["This test could be named more clearly."]);
    const report = await reclaimStalePrFixHandouts(client, {
      now: STALE_NOW_R,
      isPrMergedOrClosed: async () => false,
    });
    expect(report.reclaimed).toBe(1);
    expect(report.approvedAdvisoryHeld).toBe(0);
    expect(githubPrsMocks.fetchPullRequestHeadSha).not.toHaveBeenCalled();
    expect(githubPrsMocks.fetchPullRequestReviews).not.toHaveBeenCalled();
  });

  it("never gates non-REVIEW_FEEDBACK rows", async () => {
    holdMode();
    githubPrsMocks.fetchPullRequestReviews.mockResolvedValue(advApprovalLive());
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 310, lane: "NORMAL", type: "CI_FAILURE",
      reason: "failing_checks", feedback: "ci failed", evidenceKey: "k310", headSha: ADV_HEAD_R,
    });
    const row = client.items[0];
    row.dispatchedGeneration = row.generation;
    row.dispatchedAt = ADV_DISPATCHED_AT;
    row.agentHandouts = [`courier@${row.generation}`];
    row.handoutAcks = [];
    const report = await reclaimStalePrFixHandouts(client, {
      now: STALE_NOW_R,
      isPrMergedOrClosed: async () => false,
    });
    expect(report.reclaimed).toBe(1);
    expect(report.approvedAdvisoryHeld).toBe(0);
    // The type gate skips the forge reads entirely.
    expect(githubPrsMocks.fetchPullRequestReviews).not.toHaveBeenCalled();
  });

  it("reaps a held advisory row to STALE when the PR is merged or closed", async () => {
    holdMode();
    githubPrsMocks.fetchPullRequestReviews.mockResolvedValue(advApprovalLive());
    await seedStaleReviewRow(311, [ADV_AI_INFO]);
    const report = await reclaimStalePrFixHandouts(client, {
      now: STALE_NOW_R,
      isPrMergedOrClosed: async () => true,
    });
    // The merged/closed probe runs BEFORE the advisory gate: a held row never
    // strands a dead PR, and the gate's forge reads are not paid for it.
    expect(report.staled).toBe(1);
    expect(report.approvedAdvisoryHeld).toBe(0);
    expect(githubPrsMocks.fetchPullRequestReviews).not.toHaveBeenCalled();
    expect(client.items[0].status).toBe("STALE");
  });

  it("reclaims a row whose machine surface carries no recorded publisher provenance", async () => {
    holdMode();
    githubPrsMocks.fetchPullRequestReviews.mockResolvedValue(advApprovalLive());
    await seedStaleReviewRow(312, [ADV_AI_INFO]);
    // A legacy row (or any row whose bodies predate the provenance column):
    // the machine surface proves nothing, so the sweep fails open (#1901).
    // The binding-agnostic floor proves the set unprovable before any forge
    // read (#1901 review).
    client.items[0].feedbackPublishers = [];
    const report = await reclaimStalePrFixHandouts(client, {
      now: STALE_NOW_R,
      isPrMergedOrClosed: async () => false,
    });
    expect(report.reclaimed).toBe(1);
    expect(report.approvedAdvisoryHeld).toBe(0);
    expect(githubPrsMocks.fetchPullRequestHeadSha).not.toHaveBeenCalled();
    expect(githubPrsMocks.fetchPullRequestReviews).not.toHaveBeenCalled();
  });

  it("reclaims a row whose machine surface was published by a foreign publisher", async () => {
    holdMode();
    githubPrsMocks.fetchPullRequestReviews.mockResolvedValue(advApprovalLive());
    await seedStaleReviewRow(313, [ADV_AI_INFO]);
    // The look-alike attack (#1901 review): an advisory machine surface that
    // was not published by a configured reviewer is no suppression authority
    // — the row reclaims exactly as before, without paying the forge reads
    // (#1901 review: the binding-agnostic floor skips them).
    client.items[0].feedbackPublishers = ["someone-else"];
    const report = await reclaimStalePrFixHandouts(client, {
      now: STALE_NOW_R,
      isPrMergedOrClosed: async () => false,
    });
    expect(report.reclaimed).toBe(1);
    expect(report.approvedAdvisoryHeld).toBe(0);
    expect(githubPrsMocks.fetchPullRequestHeadSha).not.toHaveBeenCalled();
    expect(githubPrsMocks.fetchPullRequestReviews).not.toHaveBeenCalled();
  });
});

// Issue #1218: genuine human decisions (BLOCKED + NEEDS_HUMAN) are separated
// from bounded retry/no-progress exhaustion and operational failures (PARKED).
describe("PR-fix outcome separation (#1218)", () => {
  let client: ReturnType<typeof makeClient>;

  beforeEach(() => {
    client = makeClient();
    surfacingMocks.surfacePrFixBlocked.mockReset();
    surfacingMocks.surfacePrFixBlocked.mockResolvedValue({ labelApplied: true, commentPosted: true, errors: [] });
    surfacingMocks.surfacePrFixParked.mockReset();
    surfacingMocks.surfacePrFixParked.mockResolvedValue({ commentPosted: true, commentUpdated: false, skippedTerminal: false, errors: [] });
    surfacingMocks.surfacePrFixUnblocked.mockReset();
    surfacingMocks.surfacePrFixUnblocked.mockResolvedValue({ labelRemoved: true, commentUpdated: true, errors: [] });
    githubPrsMocks.fetchPullRequestHeadSha.mockReset();
    githubPrsMocks.fetchPullRequestHeadSha.mockResolvedValue("movedsha");
    githubPrsMocks.fetchPullRequestMergeState.mockReset();
    githubPrsMocks.fetchPullRequestMergeState.mockResolvedValue({ mergeableState: null, mergeable: null });
  });

  // #1256 review: a valid hand-out is seeded as the live triple the route
  // produces — agentHandouts entry + handoutReceipts receipt + stamp.
  function seedHandout(row: any, agent: string, generation: number, token: string) {
    row.agentHandouts = [...(row.agentHandouts ?? []), `${agent}@${generation}`];
    row.handoutReceipts = [...(row.handoutReceipts ?? []), `${token}@${agent}@${generation}`];
    row.dispatchedGeneration = generation;
    row.dispatchedAt = new Date();
    return token;
  }

  it("capacity handoff releases only the issued generation without using retry budget or losing PR metadata (#1256)", async () => {
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 300, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "k300",
    });
    const row = client.items[0];
    row.branch = "work/300";
    row.url = "https://github.com/org/repo/pull/300";
    seedHandout(row, "worker-a", 1, "hnd_aaaaaaaaaaaaaaaa");
    row.postDispatchEvidenceKeys = ["review:o/r#7:r1@H1"];
    const result = await resolvePrFixFromAgentReport({
      client: client as PrFixQueueClient, repoFullName: "org/repo", pullRequestNumber: 300,
      outcome: "capacity-exhausted", capacity: "provider/model", agentName: "worker-a",
      attempt: { itemId: row.id, generation: 1, handoutToken: "hnd_aaaaaaaaaaaaaaaa" },
    });
    expect(result.action).toBe("deferred");
    const released = client.items[0];
    // The item STAYS QUEUED at the same generation: no global park, no retry
    // budget spent, PR/branch identity retained.
    expect(released.status).toBe("QUEUED");
    expect(released.retryAt).toBeNull();
    expect(released.fixAttempts).toBe(1);
    expect(released.generation).toBe(1);
    expect(released.branch).toBe("work/300");
    expect(released.url).toBe("https://github.com/org/repo/pull/300");
    // The consumed hand-out is cleared so any compatible worker can take it:
    // the last live receipt resets the stamps AND the post-dispatch list.
    expect(released.agentHandouts).toEqual([]);
    expect(released.handoutReceipts).toEqual([]);
    expect(released.dispatchedGeneration).toBeNull();
    expect(released.postDispatchEvidenceKeys).toEqual([]);
    expect(client.history.at(-1)).toMatchObject({ action: "capacity_handoff", status: "QUEUED", reason: "provider/model" });
    // The suppression is capacity-SCOPED, not a global wait.
    expect(client.handoffs).toHaveLength(1);
    expect(client.handoffs[0]).toMatchObject({
      kind: "pr_fix", capacity: "provider/model", repoFullName: "org/repo", prNumber: 300,
      agentName: "worker-a",
    });
    expect(client.handoffs[0].cooldownUntil).toBeInstanceOf(Date);
    expect(client.handoffs[0].cooldownUntil.getTime()).toBeGreaterThan(Date.now());
  });

  it("repeated capacity-exhausted report replays idempotently without minting a second cooldown (#1256)", async () => {
    await enqueuePrFixItem(client, { repo: "org/repo", pr: 301, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "k301" });
    const row = client.items[0];
    seedHandout(row, "worker-a", 1, "hnd_aaaaaaaaaaaaaaaa");
    const first = await resolvePrFixFromAgentReport({
      client: client as PrFixQueueClient, repoFullName: "org/repo", pullRequestNumber: 301,
      outcome: "capacity-exhausted", capacity: "provider/model", agentName: "worker-a",
      attempt: { itemId: row.id, generation: 1, handoutToken: "hnd_aaaaaaaaaaaaaaaa" },
    });
    expect(first.action).toBe("deferred");
    const repeat = await resolvePrFixFromAgentReport({
      client: client as PrFixQueueClient, repoFullName: "org/repo", pullRequestNumber: 301,
      outcome: "capacity-exhausted", capacity: "provider/model", agentName: "worker-a",
      attempt: { itemId: row.id, generation: 1, handoutToken: "hnd_aaaaaaaaaaaaaaaa" },
    });
    expect(repeat.action).toBe("deferred");
    expect(client.handoffs).toHaveLength(1);
    expect(client.history.filter((h: any) => h.action === "capacity_handoff")).toHaveLength(1);
  });

  it("settles two agents at the same capacity and generation independently; replaying A cannot consume a new receipt (#1256 review)", async () => {
    await enqueuePrFixItem(client, { repo: "org/repo", pr: 315, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "k315" });
    const row = client.items[0];
    seedHandout(row, "worker-a", 1, "hnd_aaaaaaaaaaaaaaaa");
    row.agentHandouts.push("worker-b@1");
    row.handoutReceipts.push("hnd_bbbbbbbbbbbbbbbb@worker-b@1");
    const report = (token: string, agentName = "worker-a") => resolvePrFixFromAgentReport({
      client: client as PrFixQueueClient, repoFullName: "org/repo", pullRequestNumber: 315,
      outcome: "capacity-exhausted", capacity: "same-capacity", agentName,
      attempt: { itemId: row.id, generation: 1, handoutToken: token },
    });
    expect((await report("hnd_aaaaaaaaaaaaaaaa")).action).toBe("deferred");
    expect(client.items[0].handoutReceipts).toEqual(["hnd_bbbbbbbbbbbbbbbb@worker-b@1"]);
    expect((await report("hnd_bbbbbbbbbbbbbbbb", "worker-b")).action).toBe("deferred");
    expect(client.items[0].handoutReceipts).toEqual([]);
    expect(client.items[0].agentHandouts).toEqual([]);
    expect(client.history.filter((h: any) => h.action === "capacity_handoff")).toHaveLength(2);
    expect((await report("hnd_aaaaaaaaaaaaaaaa")).action).toBe("deferred");
    expect(client.handoffs).toHaveLength(2);

    // A new receipt at the same generation is not consumed by A's replay.
    seedHandout(client.items[0], "worker-a", 1, "hnd_cccccccccccccccc");
    expect((await report("hnd_aaaaaaaaaaaaaaaa")).action).toBe("deferred");
    expect(client.items[0].handoutReceipts).toEqual(["hnd_cccccccccccccccc@worker-a@1"]);
    expect(client.items[0].dispatchedGeneration).toBe(1);
  });

  it("legacy receiptless hand-outs keep their dispatch stamps when a receipt owner settles", async () => {
    await enqueuePrFixItem(client, { repo: "org/repo", pr: 316, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "k316" });
    const row = client.items[0];
    seedHandout(row, "worker-a", 1, "hnd_aaaaaaaaaaaaaaaa");
    row.agentHandouts.push("worker-legacy@1");
    const result = await resolvePrFixFromAgentReport({
      client: client as PrFixQueueClient, repoFullName: "org/repo", pullRequestNumber: 316,
      outcome: "capacity-exhausted", capacity: "model-a", agentName: "worker-a",
      attempt: { itemId: row.id, generation: 1, handoutToken: "hnd_aaaaaaaaaaaaaaaa" },
    });
    expect(result.action).toBe("deferred");
    expect(client.items[0].agentHandouts).toEqual(["worker-legacy@1"]);
    expect(client.items[0].handoutReceipts).toEqual([]);
    expect(client.items[0].dispatchedGeneration).toBe(1);
    expect(client.items[0].dispatchedAt).toBeInstanceOf(Date);
  });

  it("a different capacity exhausting the same live generation records its own scoped cooldown (#1256)", async () => {
    await enqueuePrFixItem(client, { repo: "org/repo", pr: 305, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "k305" });
    const row = client.items[0];
    // Capacity A already handed this generation off (its receipt was consumed);
    // capacity B was then dispatched at the same generation with its own
    // receipt and exhausts too. Capacity is caller-declared trusted scoping:
    // settlement is authorized by the RECEIPT, never by agent identity matching.
    seedHandout(row, "worker-b", 1, "hnd_bbbbbbbbbbbbbbbb");
    client.handoffs.push({
      id: "handoff-a", kind: "pr_fix", capacity: "model-a", repoFullName: "org/repo",
      prNumber: 305, generation: 1, cooldownUntil: new Date(Date.now() + 600_000),
    });
    const result = await resolvePrFixFromAgentReport({
      client: client as PrFixQueueClient, repoFullName: "org/repo", pullRequestNumber: 305,
      outcome: "capacity-exhausted", capacity: "model-b", agentName: "worker-b",
      attempt: { itemId: row.id, generation: 1, handoutToken: "hnd_bbbbbbbbbbbbbbbb" },
    });
    expect(result.action).toBe("deferred");
    expect(client.handoffs).toHaveLength(2);
    expect(client.handoffs[1]).toMatchObject({ capacity: "model-b", generation: 1 });
  });

  it("a duplicate concurrent report loses the hand-out-stamp CAS (#1256)", async () => {
    await enqueuePrFixItem(client, { repo: "org/repo", pr: 306, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "k306" });
    const row = client.items[0];
    // The duplicate that loses arrives after the winner consumed the issued
    // hand-out stamp (dispatchedGeneration cleared) but before the winner's
    // cooldown row became visible: the stamp-pinned CAS is the second fence.
    seedHandout(row, "worker-a", 1, "hnd_aaaaaaaaaaaaaaaa");
    row.dispatchedGeneration = null;
    row.dispatchedAt = null;
    const result = await resolvePrFixFromAgentReport({
      client: client as PrFixQueueClient, repoFullName: "org/repo", pullRequestNumber: 306,
      outcome: "capacity-exhausted", capacity: "model-a", agentName: "worker-a",
      attempt: { itemId: row.id, generation: 1, handoutToken: "hnd_aaaaaaaaaaaaaaaa" },
    });
    expect(result.action).toBe("skipped");
    expect(client.handoffs).toHaveLength(0);
    expect(client.history.filter((h: any) => h.action === "capacity_handoff")).toHaveLength(0);
  });

  it("capacity handoff loses a generation race with zero mutation (#1256)", async () => {
    await enqueuePrFixItem(client, { repo: "org/repo", pr: 302, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "k302" });
    const row = client.items[0];
    seedHandout(row, "worker-a", 1, "hnd_aaaaaaaaaaaaaaaa");
    // The generation moves inside the read→write gap (fresh attempt re-issued
    // concurrently): the CAS must miss and write nothing.
    client.hooks.beforeUpdateMany = () => {
      const idx = client.items.findIndex((i: any) => i.id === row.id);
      client.items[idx] = { ...client.items[idx], generation: 2 };
    };
    const result = await resolvePrFixFromAgentReport({
      client: client as PrFixQueueClient, repoFullName: "org/repo", pullRequestNumber: 302,
      outcome: "capacity-exhausted", capacity: "provider/model", agentName: "worker-a",
      attempt: { itemId: row.id, generation: 1, handoutToken: "hnd_aaaaaaaaaaaaaaaa" },
    });
    expect(result.action).toBe("skipped");
    expect(client.handoffs).toHaveLength(0);
    expect(client.history.filter((h: any) => h.action === "capacity_handoff")).toHaveLength(0);
    // The newer generation's dispatch tracking is untouched.
    expect(client.items[0].agentHandouts).toEqual(["worker-a@1"]);
    expect(client.items[0].handoutReceipts).toEqual(["hnd_aaaaaaaaaaaaaaaa@worker-a@1"]);
    expect(client.items[0].dispatchedGeneration).toBe(1);
  });

  it("an unrelated agent cannot release the current hand-out even with the live (id, generation) (#1256 review)", async () => {
    await enqueuePrFixItem(client, { repo: "org/repo", pr: 310, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "k310" });
    const row = client.items[0];
    seedHandout(row, "worker-b", 1, "hnd_bbbbbbbbbbbbbbbb");
    row.handoutAcks = ["worker-b@1"];
    const before = { ...client.items[0] };
    // A snooping agent knows the (id, generation) token from the queue but
    // holds no receipt: the exact-owner CAS refuses with zero mutation.
    const result = await resolvePrFixFromAgentReport({
      client: client as PrFixQueueClient, repoFullName: "org/repo", pullRequestNumber: 310,
      outcome: "capacity-exhausted", capacity: "model-x", agentName: "worker-snoop",
      attempt: { itemId: row.id, generation: 1, handoutToken: "hnd_ffffffffffffffff" },
    });
    expect(result.action).toBe("skipped");
    expect(result.reason).toMatch(/no live hand-out receipt/);
    expect(client.items[0]).toEqual(before);
    expect(client.handoffs).toHaveLength(0);
    expect(client.history.filter((h: any) => h.action === "capacity_handoff")).toHaveLength(0);
  });

  it("a stale token from a PREVIOUS same-agent hand-out of the SAME generation cannot release the live one (#1256 review)", async () => {
    await enqueuePrFixItem(client, { repo: "org/repo", pr: 311, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "k311" });
    const row = client.items[0];
    // worker-a's first hand-out was released (its receipt consumed with it,
    // per the receipt↔hand-out bijection) and worker-a was re-handed the SAME
    // generation with a rotated receipt. The late report still carries the
    // old token.
    seedHandout(row, "worker-a", 1, "hnd_111111111111111a");
    const before = { ...client.items[0] };
    const result = await resolvePrFixFromAgentReport({
      client: client as PrFixQueueClient, repoFullName: "org/repo", pullRequestNumber: 311,
      outcome: "capacity-exhausted", capacity: "model-a", agentName: "worker-a",
      attempt: { itemId: row.id, generation: 1, handoutToken: "hnd_000000000000000a" },
    });
    expect(result.action).toBe("skipped");
    // The live rotated receipt and the dispatch stamps survive.
    expect(client.items[0]).toEqual(before);
    expect(client.handoffs).toHaveLength(0);
  });

  it("preserves other agents' live receipts, acks, and the dispatch stamps (#1256 review)", async () => {
    await enqueuePrFixItem(client, { repo: "org/repo", pr: 312, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "k312" });
    const row = client.items[0];
    seedHandout(row, "worker-a", 1, "hnd_aaaaaaaaaaaaaaaa");
    row.agentHandouts.push("worker-b@1");
    row.handoutReceipts.push("hnd_bbbbbbbbbbbbbbbb@worker-b@1");
    row.handoutAcks = ["worker-b@1"];
    row.postDispatchEvidenceKeys = ["review:o/r#7:r1@H1"];
    const result = await resolvePrFixFromAgentReport({
      client: client as PrFixQueueClient, repoFullName: "org/repo", pullRequestNumber: 312,
      outcome: "capacity-exhausted", capacity: "model-a", agentName: "worker-a",
      attempt: { itemId: row.id, generation: 1, handoutToken: "hnd_aaaaaaaaaaaaaaaa" },
    });
    expect(result.action).toBe("deferred");
    const after = client.items[0];
    // Only worker-a's receipt/hand-out/ack were removed; worker-b's live
    // attempt survives intact.
    expect(after.agentHandouts).toEqual(["worker-b@1"]);
    expect(after.handoutReceipts).toEqual(["hnd_bbbbbbbbbbbbbbbb@worker-b@1"]);
    expect(after.handoutAcks).toEqual(["worker-b@1"]);
    // Another hand-out is still live at this generation: the stamps and the
    // post-dispatch evidence list MUST survive (clearing them would
    // reclassify worker-b's mid-run evidence as pre-dispatch, #1119).
    expect(after.dispatchedGeneration).toBe(1);
    expect(after.postDispatchEvidenceKeys).toEqual(["review:o/r#7:r1@H1"]);
    expect(client.handoffs).toHaveLength(1);
  });

  it("a hand-out racing into the read→write gap pins the CAS to a no-op (#1256 review)", async () => {
    await enqueuePrFixItem(client, { repo: "org/repo", pr: 313, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "k313" });
    const row = client.items[0];
    seedHandout(row, "worker-a", 1, "hnd_aaaaaaaaaaaaaaaa");
    // A concurrent next-task hand-out to worker-c lands right before the
    // settlement write: the pinned receipt/hand-out lists miss.
    client.hooks.beforeUpdateMany = () => {
      const idx = client.items.findIndex((i: any) => i.id === row.id);
      client.items[idx] = {
        ...client.items[idx],
        agentHandouts: [...client.items[idx].agentHandouts, "worker-c@1"],
        handoutReceipts: [...client.items[idx].handoutReceipts, "hnd_cccccccccccccccc@worker-c@1"],
      };
    };
    const result = await resolvePrFixFromAgentReport({
      client: client as PrFixQueueClient, repoFullName: "org/repo", pullRequestNumber: 313,
      outcome: "capacity-exhausted", capacity: "model-a", agentName: "worker-a",
      attempt: { itemId: row.id, generation: 1, handoutToken: "hnd_aaaaaaaaaaaaaaaa" },
    });
    expect(result.action).toBe("skipped");
    const after = client.items[0];
    expect(after.agentHandouts).toEqual(["worker-a@1", "worker-c@1"]);
    expect(after.handoutReceipts).toEqual([
      "hnd_aaaaaaaaaaaaaaaa@worker-a@1",
      "hnd_cccccccccccccccc@worker-c@1",
    ]);
    expect(after.dispatchedGeneration).toBe(1);
    expect(client.handoffs).toHaveLength(0);
  });

  it("a pre-receipt (legacy) hand-out cannot settle capacity-exhausted (#1256 review)", async () => {
    await enqueuePrFixItem(client, { repo: "org/repo", pr: 314, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "k314" });
    const row = client.items[0];
    // A hand-out issued before receipts existed: record + stamp, no receipt.
    row.agentHandouts = ["worker-a@1"];
    row.dispatchedGeneration = 1;
    row.dispatchedAt = new Date();
    const result = await resolvePrFixFromAgentReport({
      client: client as PrFixQueueClient, repoFullName: "org/repo", pullRequestNumber: 314,
      outcome: "capacity-exhausted", capacity: "model-a", agentName: "worker-a",
      attempt: { itemId: row.id, generation: 1, handoutToken: "hnd_aaaaaaaaaaaaaaaa" },
    });
    expect(result.action).toBe("skipped");
    expect(client.items[0].agentHandouts).toEqual(["worker-a@1"]);
    expect(client.items[0].dispatchedGeneration).toBe(1);
    expect(client.handoffs).toHaveLength(0);
  });

  it("capacity handoff refuses a stale generation before any write (#1256)", async () => {
    await enqueuePrFixItem(client, { repo: "org/repo", pr: 303, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "k303" });
    const row = client.items[0];
    row.generation = 2; // a fresh attempt already exists
    const result = await resolvePrFixFromAgentReport({
      client: client as PrFixQueueClient, repoFullName: "org/repo", pullRequestNumber: 303,
      outcome: "capacity-exhausted", capacity: "provider/model",
      attempt: { itemId: row.id, generation: 1 },
    });
    expect(result.action).toBe("skipped");
    expect(client.handoffs).toHaveLength(0);
  });

  it("does not overwrite a human hold on capacity handoff (#1256)", async () => {
    await enqueuePrFixItem(client, { repo: "org/repo", pr: 299, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "k299" });
    const row = client.items[0];
    row.status = "BLOCKED";
    row.lane = "NEEDS_HUMAN";
    const result = await resolvePrFixFromAgentReport({
      client: client as PrFixQueueClient, repoFullName: "org/repo", pullRequestNumber: 299,
      outcome: "capacity-exhausted", capacity: "provider/model",
      attempt: { itemId: row.id, generation: 1 },
    });
    expect(result.action).toBe("skipped");
    expect(row.status).toBe("BLOCKED");
    expect(row.lane).toBe("NEEDS_HUMAN");
    expect(client.handoffs).toHaveLength(0);
    expect(client.history).toHaveLength(1);
  });

  it("capacity handoff requires an explicit capacity and an issued attempt token (#1256)", async () => {
    await enqueuePrFixItem(client, { repo: "org/repo", pr: 304, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "k304" });
    const row = client.items[0];
    const noCapacity = await resolvePrFixFromAgentReport({
      client: client as PrFixQueueClient, repoFullName: "org/repo", pullRequestNumber: 304,
      outcome: "capacity-exhausted", attempt: { itemId: row.id, generation: 1 },
    });
    expect(noCapacity.action).toBe("skipped");
    const legacy = await resolvePrFixFromAgentReport({
      client: client as PrFixQueueClient, repoFullName: "org/repo", pullRequestNumber: 304,
      outcome: "capacity-exhausted", capacity: "provider/model", attempt: null,
    });
    expect(legacy.action).toBe("skipped");
    // #1256 review: the receipt token itself is required — (id, generation)
    // alone identifies the item, not the exact hand-out.
    const noReceiptToken = await resolvePrFixFromAgentReport({
      client: client as PrFixQueueClient, repoFullName: "org/repo", pullRequestNumber: 304,
      outcome: "capacity-exhausted", capacity: "provider/model", agentName: "worker-a",
      attempt: { itemId: row.id, generation: 1 },
    });
    expect(noReceiptToken.action).toBe("skipped");
    expect(client.handoffs).toHaveLength(0);
    expect(client.items[0].status).toBe("QUEUED");
  });

  it("parks a failed report past the stagnation cap and never labels it human", async () => {
    const prev = process.env.PR_FIX_MAX_STAGNATION;
    process.env.PR_FIX_MAX_STAGNATION = "1";
    try {
      await enqueuePrFixItem(client, {
        repo: "org/repo", pr: 301, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "k301", headSha: "H1",
      });
      const result = await resolvePrFixFromAgentReport({
        client: client as PrFixQueueClient,
        repoFullName: "org/repo",
        pullRequestNumber: 301,
        outcome: "failed",
        summary: "worker failed",
        attempt: { itemId: client.items[0].id, generation: 1 },
      });

      expect(result.action).toBe("parked");
      const row = client.items[0];
      expect(row.status).toBe("PARKED");
      expect(row.lane).toBe("NORMAL");
      expect(row.outcome).toBe("no_progress");
      expect(surfacingMocks.surfacePrFixParked).toHaveBeenCalledTimes(1);
      expect(surfacingMocks.surfacePrFixBlocked).not.toHaveBeenCalled();
    } finally {
      if (prev === undefined) delete process.env.PR_FIX_MAX_STAGNATION;
      else process.env.PR_FIX_MAX_STAGNATION = prev;
    }
  });

  it("parks a failed REBASE report instead of reopening a retry (#1327)", async () => {
    // The generic cap must NOT be what parks it: with a generous cap, the
    // rebase lane still settles terminally — one attempt per DIRTY episode.
    const prev = process.env.PR_FIX_MAX_STAGNATION;
    process.env.PR_FIX_MAX_STAGNATION = "5";
    try {
      await enqueuePrFixItem(client, {
        repo: "org/repo", pr: 305, lane: "NORMAL", type: "REBASE", reason: "r", feedback: "f", evidenceKey: "k305", headSha: "H1",
      });
      const result = await resolvePrFixFromAgentReport({
        client: client as PrFixQueueClient,
        repoFullName: "org/repo",
        pullRequestNumber: 305,
        outcome: "failed",
        summary: "semantic conflict, not mechanical",
        attempt: { itemId: client.items[0].id, generation: 1 },
      });

      expect(result.action).toBe("parked");
      const row = client.items[0];
      expect(row.status).toBe("PARKED");
      expect(row.lane).toBe("NORMAL");
      expect(row.outcome).toBe("no_progress");
      // No fresh attempt: same generation, no attempt-budget spend.
      expect(row.generation).toBe(1);
      expect(row.fixAttempts).toBe(1);
      expect(surfacingMocks.surfacePrFixParked).toHaveBeenCalledTimes(1);
      expect(surfacingMocks.surfacePrFixBlocked).not.toHaveBeenCalled();
      const note = client.history.at(-1)?.note ?? "";
      expect(note).toContain("#1327");
      expect(note).not.toContain("PR_FIX_MAX_STAGNATION");
    } finally {
      if (prev === undefined) delete process.env.PR_FIX_MAX_STAGNATION;
      else process.env.PR_FIX_MAX_STAGNATION = prev;
    }
  });

  it("still reopens a failed legacy conflict report below the cap (#1327)", async () => {
    // Only REBASE is terminal per episode; the legacy MERGE_CONFLICT code-fix
    // lane keeps the generic PR_FIX_MAX_STAGNATION ladder.
    const prev = process.env.PR_FIX_MAX_STAGNATION;
    process.env.PR_FIX_MAX_STAGNATION = "5";
    try {
      await enqueuePrFixItem(client, {
        repo: "org/repo", pr: 306, lane: "NORMAL", type: "MERGE_CONFLICT", reason: "r", feedback: "f", evidenceKey: "k306", headSha: "H1",
      });
      const result = await resolvePrFixFromAgentReport({
        client: client as PrFixQueueClient,
        repoFullName: "org/repo",
        pullRequestNumber: 306,
        outcome: "failed",
        attempt: { itemId: client.items[0].id, generation: 1 },
      });

      expect(result.action).toBe("requeued");
      expect(client.items[0].status).toBe("QUEUED");
      expect(client.items[0].generation).toBe(2);
      expect(surfacingMocks.surfacePrFixParked).not.toHaveBeenCalled();
    } finally {
      if (prev === undefined) delete process.env.PR_FIX_MAX_STAGNATION;
      else process.env.PR_FIX_MAX_STAGNATION = prev;
    }
  });

  it("terminal-parks a failed REBASE attempt even when the row type flipped mid-attempt (#1327)", async () => {
    // The bound keys on the DISPATCHED lane (attemptType), not the row's
    // mutable type: mid-attempt evidence must not smuggle a failed rebase
    // back onto the reopen ladder for a second rebase on the same head.
    const prev = process.env.PR_FIX_MAX_STAGNATION;
    process.env.PR_FIX_MAX_STAGNATION = "5";
    try {
      await enqueuePrFixItem(client, {
        repo: "org/repo", pr: 307, lane: "NORMAL", type: "REBASE", reason: "r", feedback: "f", evidenceKey: "k307", headSha: "H1",
      });
      client.items[0].attemptType = "REBASE";
      client.items[0].type = "REVIEW_FEEDBACK";
      const result = await resolvePrFixFromAgentReport({
        client: client as PrFixQueueClient,
        repoFullName: "org/repo",
        pullRequestNumber: 307,
        outcome: "failed",
        attempt: { itemId: client.items[0].id, generation: 1 },
      });

      expect(result.action).toBe("parked");
      expect(client.items[0].status).toBe("PARKED");
      expect(client.items[0].generation).toBe(1);
    } finally {
      if (prev === undefined) delete process.env.PR_FIX_MAX_STAGNATION;
      else process.env.PR_FIX_MAX_STAGNATION = prev;
    }
  });

  it("does not terminal-park an ordinary attempt whose row flipped into the rebase lane mid-run (#1327)", async () => {
    // A code-fix attempt (attemptType CI_FAILURE) that observed the PR go
    // dirty mid-run keeps the generic ladder; the rebase bound attaches to
    // rebase DISPATCHES only.
    const prev = process.env.PR_FIX_MAX_STAGNATION;
    process.env.PR_FIX_MAX_STAGNATION = "5";
    try {
      await enqueuePrFixItem(client, {
        repo: "org/repo", pr: 308, lane: "NORMAL", type: "CI_FAILURE", reason: "r", feedback: "f", evidenceKey: "k308", headSha: "H1",
      });
      client.items[0].attemptType = "CI_FAILURE";
      client.items[0].type = "REBASE";
      const result = await resolvePrFixFromAgentReport({
        client: client as PrFixQueueClient,
        repoFullName: "org/repo",
        pullRequestNumber: 308,
        outcome: "failed",
        attempt: { itemId: client.items[0].id, generation: 1 },
      });

      expect(result.action).toBe("requeued");
      expect(client.items[0].status).toBe("QUEUED");
      expect(client.items[0].generation).toBe(2);
      // The consumed attempt's lane stamp does not leak into the fresh one.
      expect(client.items[0].attemptType).toBeNull();
    } finally {
      if (prev === undefined) delete process.env.PR_FIX_MAX_STAGNATION;
      else process.env.PR_FIX_MAX_STAGNATION = prev;
    }
  });

  it("marks BLOCKED + NEEDS_HUMAN and surfaces the decision on a human_decision blocked report", async () => {
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 302, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "k302",
    });
    const decision = {
      question: "Keep the legacy endpoint?",
      options: ["Keep it", "Remove it"],
      evidence: "Breaking change to the public API.",
    };

    const result = await resolvePrFixFromAgentReport({
      client: client as PrFixQueueClient,
      repoFullName: "org/repo",
      pullRequestNumber: 302,
      outcome: "blocked",
      summary: "needs a design call",
      blockReason: "human_decision",
      decision,
      attempt: { itemId: client.items[0].id, generation: 1 },
    });

    expect(result.action).toBe("blocked");
    const row = client.items[0];
    expect(row.status).toBe("BLOCKED");
    expect(row.lane).toBe("NEEDS_HUMAN");
    expect(row.outcome).toBe("human_decision");
    expect(row.decisionDetail).toEqual(decision);
    expect(surfacingMocks.surfacePrFixBlocked).toHaveBeenCalledTimes(1);
    const surfaceInput = surfacingMocks.surfacePrFixBlocked.mock.calls[0][0] as { decision?: unknown };
    expect(surfaceInput.decision).toEqual(decision);
    expect(surfacingMocks.surfacePrFixParked).not.toHaveBeenCalled();
  });

  it("parks a bare blocked report (a give-up is NOT a human decision)", async () => {
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 303, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "k303",
    });
    const result = await resolvePrFixFromAgentReport({
      client: client as PrFixQueueClient,
      repoFullName: "org/repo",
      pullRequestNumber: 303,
      outcome: "blocked",
      summary: "gave up",
      attempt: { itemId: client.items[0].id, generation: 1 },
    });

    expect(result.action).toBe("parked");
    const row = client.items[0];
    expect(row.status).toBe("PARKED");
    expect(row.lane).toBe("NORMAL");
    expect(row.outcome).toBe("no_progress");
    expect(surfacingMocks.surfacePrFixParked).toHaveBeenCalledTimes(1);
    expect(surfacingMocks.surfacePrFixBlocked).not.toHaveBeenCalled();
  });

  it("parks an explicit infra_failure blocked report without a needs-human label", async () => {
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 304, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "k304",
    });
    const result = await resolvePrFixFromAgentReport({
      client: client as PrFixQueueClient,
      repoFullName: "org/repo",
      pullRequestNumber: 304,
      outcome: "blocked",
      blockReason: "infra_failure",
      attempt: { itemId: client.items[0].id, generation: 1 },
    });

    expect(result.action).toBe("parked");
    expect(client.items[0].status).toBe("PARKED");
    expect(client.items[0].outcome).toBe("infra_failure");
    expect(surfacingMocks.surfacePrFixBlocked).not.toHaveBeenCalled();
  });

  it("reopens to QUEUED as a fresh attempt on fresh feedback after a productive FIXED push", async () => {
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 305, lane: "NORMAL", reason: "r", feedback: "f1", evidenceKey: "review:1", headSha: "H1",
    });
    githubPrsMocks.fetchPullRequestHeadSha.mockResolvedValue("H2");
    const fixed = await markPrFixItem(client, { repo: "org/repo", pr: 305, status: "FIXED", expectedGeneration: 1 });
    expect(mutatedItem(fixed).status).toBe("FIXED");
    const budgetBefore = client.items[0].fixAttempts;

    const reopened = await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 305, lane: "NORMAL", reason: "new review round", feedback: "f2", evidenceKey: "review:2", headSha: "H2",
    });
    expect(reopened.status).toBe("QUEUED");
    expect(reopened.generation).toBe(2);
    expect(reopened.fixAttempts).toBe(budgetBefore + 1);
    // The productive push advanced the head, so the stagnation budget reset (#1543).
    expect(reopened.stagnationCount).toBe(0);
  });

  it("consumes no budget and does not flip status on re-observed known feedback", async () => {
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 306, lane: "NORMAL", reason: "r", feedback: "f1", evidenceKey: "review:1", headSha: "H1",
    });
    const before = { status: client.items[0].status, fixAttempts: client.items[0].fixAttempts, generation: client.items[0].generation };

    const after = await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 306, lane: "NORMAL", reason: "r", feedback: "f1", evidenceKey: "review:1", headSha: "H1",
    });
    expect(after.status).toBe(before.status);
    expect(after.fixAttempts).toBe(before.fixAttempts);
    expect(after.generation).toBe(before.generation);
  });

  it("a late worker generation cannot overwrite a human-decision outcome", async () => {
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 307, lane: "NEEDS_HUMAN", reason: "needs decision", feedback: "f", evidenceKey: "k307",
    });
    expect(client.items[0].status).toBe("BLOCKED");
    expect(client.items[0].outcome).toBe("human_decision");
    // A concurrent re-issue bumps the row; the late worker still holds gen 1.
    client.items[0].generation = 2;

    const result = await markPrFixItem(client, {
      repo: "org/repo", pr: 307, status: "FIXED", expectedGeneration: 1,
    });

    expect(result).toEqual({ mutated: false, reason: "generation-mismatch" });
    expect(client.items[0].status).toBe("BLOCKED");
    expect(client.items[0].lane).toBe("NEEDS_HUMAN");
    expect(client.items[0].outcome).toBe("human_decision");
  });

  it("a late worker generation cannot overwrite a parked outcome", async () => {
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 308, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "k308",
    });
    const parked = await markPrFixItem(client, { repo: "org/repo", pr: 308, status: "PARKED", outcome: "no_progress", expectedGeneration: 1 });
    expect(mutatedItem(parked).status).toBe("PARKED");
    client.items[0].generation = 2;

    const result = await markPrFixItem(client, {
      repo: "org/repo", pr: 308, status: "FIXED", expectedGeneration: 1,
    });

    expect(result).toEqual({ mutated: false, reason: "generation-mismatch" });
    expect(client.items[0].status).toBe("PARKED");
    expect(client.items[0].lane).toBe("NORMAL");
    expect(client.items[0].outcome).toBe("no_progress");
  });

  it("keeps the stagnation cap and the reclaim cap independent: a reclaim does not consume the stagnation budget", async () => {
    const prevCap = process.env.PR_FIX_MAX_STAGNATION;
    process.env.PR_FIX_MAX_STAGNATION = "2";
    try {
      await enqueuePrFixItem(client, {
        repo: "org/repo", pr: 309, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "k309", headSha: "H1",
      });
      const row = client.items[0];
      // A spent stagnation budget, but zero reclaims — the reclaim brake is a
      // separate budget and must still fire.
      row.stagnationCount = 2;
      row.dispatchedGeneration = row.generation;
      row.dispatchedAt = new Date("2026-01-01T00:00:00Z");
      row.agentHandouts = [`courier@${row.generation}`];
      row.handoutAcks = [];
      row.handoutReclaims = 0;

      const report = await reclaimStalePrFixHandouts(client, {
        now: new Date("2026-01-01T01:00:00Z"),
        maxReclaims: 3,
        isPrMergedOrClosed: async () => false,
      });

      expect(report.reclaimed).toBe(1);
      expect(client.items[0].status).toBe("QUEUED");
      // The reclaim bumped the reclaim budget, never the stagnation budget.
      expect(client.items[0].handoutReclaims).toBe(1);
      expect(client.items[0].stagnationCount).toBe(2);
      expect(client.items[0].generation).toBe(2);
    } finally {
      if (prevCap === undefined) delete process.env.PR_FIX_MAX_STAGNATION;
      else process.env.PR_FIX_MAX_STAGNATION = prevCap;
    }
  });

  it("parses and validates outcome/decision on enqueue and mark inputs", () => {
    // Enqueue: valid outcome + decision round-trip.
    const enq = parseEnqueuePrFixInput({
      repo: "o/r", pr: 1, reason: "r", feedback: "f", evidenceKey: "e",
      outcome: "infra_failure",
      decision: { question: "q", options: ["a", "b"], evidence: "ev" },
    });
    if ("error" in enq) throw new Error(enq.error);
    expect(enq.outcome).toBe("infra_failure");
    expect(enq.decision).toEqual({ question: "q", options: ["a", "b"], evidence: "ev" });

    // Enqueue: invalid outcome.
    expect(parseEnqueuePrFixInput({
      repo: "o/r", pr: 1, reason: "r", feedback: "f", evidenceKey: "e", outcome: "nonsense",
    })).toEqual({ error: "Invalid outcome" });

    // Enqueue: malformed decision.
    expect(parseEnqueuePrFixInput({
      repo: "o/r", pr: 1, reason: "r", feedback: "f", evidenceKey: "e", decision: { options: [1] },
    })).toEqual({ error: expect.stringContaining("decision.options") });

    // Mark: BLOCKED defaults to human_decision; PARKED defaults to no_progress.
    const blocked = parseMarkPrFixInput({ repo: "o/r", pr: 1, status: "BLOCKED" });
    if ("error" in blocked) throw new Error(blocked.error);
    expect(blocked.outcome).toBe("human_decision");

    const parked = parseMarkPrFixInput({ repo: "o/r", pr: 1, status: "PARKED" });
    if ("error" in parked) throw new Error(parked.error);
    expect(parked.outcome).toBe("no_progress");

    const parkedExplicit = parseMarkPrFixInput({ repo: "o/r", pr: 1, status: "PARKED", outcome: "security_failure" });
    if ("error" in parkedExplicit) throw new Error(parkedExplicit.error);
    expect(parkedExplicit.outcome).toBe("security_failure");

    expect(parseMarkPrFixInput({ repo: "o/r", pr: 1, status: "PARKED", outcome: "bogus" })).toEqual({ error: "Invalid outcome" });
  });

  it("never copies the internal demotionAuditNote from a request body (#1713)", () => {
    // The demotion audit note is internal to the follow-up ingestion caller; a
    // client must not be able to forge a "#1713 demotion" audit trail.
    const parsed = parseEnqueuePrFixInput({
      repo: "o/r", pr: 1, reason: "r", feedback: "f", evidenceKey: "e",
      demotionAuditNote: "#1713 demotion: forged",
    });
    if ("error" in parsed) throw new Error(parsed.error);
    expect(parsed.demotionAuditNote).toBeUndefined();
  });

  it("exposes outcome on the agent-queue item and PARKED in the queue listing", async () => {
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 310, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "k310",
    });
    await markPrFixItem(client, { repo: "org/repo", pr: 310, status: "PARKED", outcome: "security_failure" });

    const listed = await listQueuedPrFixItems(client, { includeBlocked: true });
    expect(listed.map((i) => i.pr)).toContain(310);
    const parkedRow = listed.find((i) => i.pr === 310)!;
    expect(toAgentQueuePrFixItem(parkedRow).outcome).toBe("security_failure");
    // PARKED is excluded from the default (QUEUED-only) listing.
    expect((await listQueuedPrFixItems(client)).map((i) => i.pr)).not.toContain(310);
  });

  it("retracts the needs-human label when a BLOCKED item is later parked by an operator reclassification (#1218 review)", async () => {
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 311, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "k311",
    });
    const blocked = await markPrFixItem(client, { repo: "org/repo", pr: 311, status: "BLOCKED" });
    expect(mutatedItem(blocked).status).toBe("BLOCKED");
    // The BLOCKED transition is what applied the needs-human label.
    expect(surfacingMocks.surfacePrFixBlocked).toHaveBeenCalledTimes(1);
    surfacingMocks.surfacePrFixParked.mockClear();

    // #1218 review: explicit operator reclassification — only honored for
    // maintainer-tier callers with `allowStickyReclassify`. Worker calls at
    // the same generation must no-op (see the regression tests below).
    const parked = await markPrFixItem(client, {
      repo: "org/repo",
      pr: 311,
      status: "PARKED",
      outcome: "no_progress",
      actorTier: "maintainer",
      allowStickyReclassify: true,
    });

    expect(mutatedItem(parked).status).toBe("PARKED");
    expect(client.items[0].lane).toBe("NORMAL");
    expect(client.items[0].outcome).toBe("no_progress");
    expect(surfacingMocks.surfacePrFixParked).toHaveBeenCalledTimes(1);
    expect(surfacingMocks.surfacePrFixParked).toHaveBeenCalledWith(
      expect.objectContaining({ removeNeedsHumanLabel: true, outcome: "no_progress" }),
    );
    // The prior surface was the BLOCKED one that applied the label.
    expect(surfacingMocks.surfacePrFixBlocked).toHaveBeenCalledTimes(1);
  });

  it("does not retract the label when a QUEUED item parks directly", async () => {
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 315, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "k315",
    });
    const parked = await markPrFixItem(client, {
      repo: "org/repo", pr: 315, status: "PARKED", outcome: "no_progress",
    });
    expect(mutatedItem(parked).status).toBe("PARKED");
    expect(surfacingMocks.surfacePrFixParked).toHaveBeenCalledWith(
      expect.objectContaining({ removeNeedsHumanLabel: false }),
    );
  });

  it("surfaces infra_failure through the mark park path without a needs-human label", async () => {
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 312, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "k312",
    });
    const result = await markPrFixItem(client, {
      repo: "org/repo", pr: 312, status: "PARKED", outcome: "infra_failure",
    });

    expect(mutatedItem(result).status).toBe("PARKED");
    expect(client.items[0].lane).toBe("NORMAL");
    expect(client.items[0].outcome).toBe("infra_failure");
    expect(surfacingMocks.surfacePrFixParked).toHaveBeenCalledTimes(1);
    expect(surfacingMocks.surfacePrFixParked).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: "infra_failure" }),
    );
    expect(surfacingMocks.surfacePrFixBlocked).not.toHaveBeenCalled();
  });

  it("surfaces security_failure through the mark park path without a needs-human label", async () => {
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 313, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "k313",
    });
    const result = await markPrFixItem(client, {
      repo: "org/repo", pr: 313, status: "PARKED", outcome: "security_failure",
    });

    expect(mutatedItem(result).status).toBe("PARKED");
    expect(client.items[0].lane).toBe("NORMAL");
    expect(client.items[0].outcome).toBe("security_failure");
    expect(surfacingMocks.surfacePrFixParked).toHaveBeenCalledTimes(1);
    expect(surfacingMocks.surfacePrFixParked).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: "security_failure" }),
    );
    expect(surfacingMocks.surfacePrFixBlocked).not.toHaveBeenCalled();
  });

  it("does NOT reopen a PARKED item on new evidence (sticky, #1218)", async () => {
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 316, lane: "NORMAL", reason: "r", feedback: "f1",
      evidenceKey: "review:1", headSha: "H1",
    });
    const parked = await markPrFixItem(client, {
      repo: "org/repo", pr: 316, status: "PARKED", outcome: "no_progress",
    });
    expect(mutatedItem(parked).status).toBe("PARKED");
    surfacingMocks.surfacePrFixParked.mockClear();
    surfacingMocks.surfacePrFixBlocked.mockClear();
    surfacingMocks.surfacePrFixUnblocked.mockClear();

    // A fresh automated review lands after the park (a new evidence key).
    const after = await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 316, lane: "NORMAL", reason: "r", feedback: "f2",
      evidenceKey: "review:2", headSha: "H2",
    });

    expect(after.status).toBe("PARKED");
    expect(after.lane).toBe("NORMAL");
    expect(after.outcome).toBe("no_progress");
    expect(surfacingMocks.surfacePrFixUnblocked).not.toHaveBeenCalled();
    expect(surfacingMocks.surfacePrFixBlocked).not.toHaveBeenCalled();
  });

  it("a stale generation cannot reopen a PARKED item via post-dispatch evidence", async () => {
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 317, lane: "NORMAL", reason: "r", feedback: "f",
      evidenceKey: "review:1", headSha: "H1",
    });
    const parked = await markPrFixItem(client, {
      repo: "org/repo", pr: 317, status: "PARKED", outcome: "no_progress", expectedGeneration: 1,
    });
    expect(mutatedItem(parked).status).toBe("PARKED");
    // A current, actionable post-dispatch entry sits on the parked row (a
    // review entry is actionable with no GitHub call).
    client.items[0].postDispatchEvidenceKeys = ["review:2@H2"];
    // A concurrent re-issue bumps the row; the late worker still holds gen 1.
    client.items[0].generation = 2;
    const historyBefore = client.history.length;

    const result = await markPrFixItem(client, {
      repo: "org/repo", pr: 317, status: "FIXED", expectedGeneration: 1,
    });

    expect(result).toEqual({ mutated: false, reason: "generation-mismatch" });
    expect(client.items[0].status).toBe("PARKED");
    expect(client.items[0].generation).toBe(2);
    expect(client.items[0].postDispatchEvidenceKeys).toEqual(["review:2@H2"]);
    expect(client.history.length).toBe(historyBefore);
  });

  // #1218 review: same-generation second worker marks must not erase a
  // recorded human decision or parked classification. These cover both
  // sequential marks (separate calls, same expectedGeneration) and the
  // read→write gap (the row already records the prior settlement when the
  // mark is issued, so the live status pin catches it at commit time).
  describe("status pin prevents worker erase of a recorded decision (#1218 review)", () => {
    it("a sequential worker mark BLOCKED -> PARKED at unchanged generation no-ops", async () => {
      await enqueuePrFixItem(client, {
        repo: "org/repo", pr: 318, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "k318",
      });
      const decision = {
        question: "Which behavior?",
        options: ["A", "B"],
        evidence: "spec mismatch",
      };
      const blocked = await markPrFixItem(client, {
        repo: "org/repo", pr: 318, status: "BLOCKED", decision, expectedGeneration: 1,
      });
      expect(mutatedItem(blocked).status).toBe("BLOCKED");
      expect(client.items[0].lane).toBe("NEEDS_HUMAN");
      expect(client.items[0].outcome).toBe("human_decision");
      expect(client.items[0].decisionDetail).toEqual(decision);
      const historyAfterBlocked = client.history.length;
      surfacingMocks.surfacePrFixParked.mockClear();
      surfacingMocks.surfacePrFixBlocked.mockClear();

      // The same worker holds generation 1 and now reports PARKED — the prior
      // BLOCKED is sticky. The mark must no-op, not park it.
      const secondMark = await markPrFixItem(client, {
        repo: "org/repo", pr: 318, status: "PARKED", outcome: "no_progress", expectedGeneration: 1,
      });

      expect(secondMark).toEqual({ mutated: false, reason: "generation-mismatch" });
      // The original decision and label are intact.
      expect(client.items[0].status).toBe("BLOCKED");
      expect(client.items[0].lane).toBe("NEEDS_HUMAN");
      expect(client.items[0].outcome).toBe("human_decision");
      expect(client.items[0].decisionDetail).toEqual(decision);
      // No history row was appended (the mark was a no-op).
      expect(client.history.length).toBe(historyAfterBlocked);
      // The parked surface must not fire — there is no parked classification.
      expect(surfacingMocks.surfacePrFixParked).not.toHaveBeenCalled();
      // The blocked surface must not fire either — the decision was already
      // surfaced on the prior call.
      expect(surfacingMocks.surfacePrFixBlocked).not.toHaveBeenCalled();
    });

    // #1340: the one direction the sticky pin relaxes — a worker-tier BLOCKED
    // mark may escalate a same-generation PARKED row into a genuine human
    // decision (a run that parks for bounded no-progress and later ends
    // NeedsHuman reports `blocked`). A recorded BLOCKED stays sticky against
    // every other mark; only this one transition is allowed.
    it("a sequential worker mark PARKED -> BLOCKED at unchanged generation escalates (#1340)", async () => {
      await enqueuePrFixItem(client, {
        repo: "org/repo", pr: 319, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "k319",
      });
      const parked = await markPrFixItem(client, {
        repo: "org/repo", pr: 319, status: "PARKED", outcome: "no_progress", expectedGeneration: 1,
      });
      expect(mutatedItem(parked).status).toBe("PARKED");
      expect(client.items[0].lane).toBe("NORMAL");
      expect(client.items[0].outcome).toBe("no_progress");
      const historyAfterParked = client.history.length;
      surfacingMocks.surfacePrFixParked.mockClear();
      surfacingMocks.surfacePrFixBlocked.mockClear();

      // The same worker run later ends NeedsHuman and reports blocked at the
      // same generation. The escalation lands: the row becomes BLOCKED with
      // the decision payload, the needs-human surface fires, and the parked
      // surface does not fire again.
      const decision = { question: "Why is CI red?" };
      const escalation = await markPrFixItem(client, {
        repo: "org/repo", pr: 319, status: "BLOCKED", decision, expectedGeneration: 1,
      });

      expect(escalation.mutated).toBe(true);
      expect(client.items[0].status).toBe("BLOCKED");
      expect(client.items[0].lane).toBe("NEEDS_HUMAN");
      expect(client.items[0].outcome).toBe("human_decision");
      expect(client.items[0].decisionDetail).toEqual(decision);
      expect(client.history.length).toBe(historyAfterParked + 1);
      expect(surfacingMocks.surfacePrFixBlocked).toHaveBeenCalledTimes(1);
      expect(surfacingMocks.surfacePrFixParked).not.toHaveBeenCalled();
    });

    // #1340: a BLOCKED mark that carries no structured decision still records
    // a decision context — the needs-human surface and the operator need a
    // question and evidence to act on, so both are synthesized from the
    // mark's diagnostic.
    it("a worker BLOCKED mark without a decision on a PARKED row escalates with a synthesized decision context (#1340)", async () => {
      await enqueuePrFixItem(client, {
        repo: "org/repo", pr: 319, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "k319",
      });
      const parked = await markPrFixItem(client, {
        repo: "org/repo", pr: 319, status: "PARKED", outcome: "no_progress", expectedGeneration: 1,
      });
      expect(mutatedItem(parked).status).toBe("PARKED");

      const escalation = await markPrFixItem(client, {
        repo: "org/repo", pr: 319, status: "BLOCKED", note: "the spec is ambiguous about retry semantics", expectedGeneration: 1,
      });

      expect(escalation.mutated).toBe(true);
      expect(client.items[0].status).toBe("BLOCKED");
      expect(client.items[0].lane).toBe("NEEDS_HUMAN");
      expect(client.items[0].outcome).toBe("human_decision");
      const synthetic = client.items[0].decisionDetail;
      expect(typeof synthetic.question).toBe("string");
      expect(synthetic.question.trim().length).toBeGreaterThan(0);
      expect(synthetic.evidence).toBe("the spec is ambiguous about retry semantics");
    });

    // #1340 + #1253: the escalation also lands when the parked row carries
    // fresh post-dispatch evidence. The sticky PARKED row never re-arms on
    // new evidence (#1218), but the record sits on its post-dispatch cache;
    // the BLOCKED settlement must absorb it (keys-pinned write clears the
    // cache) instead of being blocked by it or reopening the row.
    it("a worker BLOCKED mark escalates a PARKED row with fresh post-dispatch evidence and clears it (#1340, #1253)", async () => {
      await enqueuePrFixItem(client, {
        repo: "org/repo", pr: 324, lane: "NORMAL", reason: "r", feedback: "f1",
        evidenceKey: "review:1", headSha: "H1",
      });
      const parked = await markPrFixItem(client, {
        repo: "org/repo", pr: 324, status: "PARKED", outcome: "no_progress", expectedGeneration: 1,
      });
      expect(mutatedItem(parked).status).toBe("PARKED");

      // A fresh automated review lands after the park (a new evidence key),
      // and sits on the row's post-dispatch cache (#1253 "fresh evidence
      // while parked").
      await enqueuePrFixItem(client, {
        repo: "org/repo", pr: 324, lane: "NORMAL", reason: "r", feedback: "f2",
        evidenceKey: "review:2", headSha: "H2",
      });
      client.items[0].postDispatchEvidenceKeys = ["review:2@H2"];
      expect(client.items[0].status).toBe("PARKED");
      expect(client.items[0].generation).toBe(1);
      surfacingMocks.surfacePrFixParked.mockClear();
      surfacingMocks.surfacePrFixBlocked.mockClear();
      surfacingMocks.surfacePrFixUnblocked.mockClear();

      const escalation = await markPrFixItem(client, {
        repo: "org/repo", pr: 324, status: "BLOCKED", note: "the spec is ambiguous about retry semantics", expectedGeneration: 1,
      });

      expect(escalation.mutated).toBe(true);
      expect(client.items[0].status).toBe("BLOCKED");
      expect(client.items[0].lane).toBe("NEEDS_HUMAN");
      expect(client.items[0].outcome).toBe("human_decision");
      // The settlement absorbed the fresh-evidence cache rather than
      // reopening the row or leaving the entries behind.
      expect(client.items[0].postDispatchEvidenceKeys).toEqual([]);
      expect(client.items[0].generation).toBe(1);
      expect(surfacingMocks.surfacePrFixBlocked).toHaveBeenCalledTimes(1);
      expect(surfacingMocks.surfacePrFixParked).not.toHaveBeenCalled();
      expect(surfacingMocks.surfacePrFixUnblocked).not.toHaveBeenCalled();
    });

    // #1340: the relaxation is BLOCKED-only — a recorded STALE settlement
    // (a closed PR is gone, no human decision pending) stays sticky against
    // worker BLOCKED marks exactly like a recorded BLOCKED.
    it("a sequential worker mark STALE -> BLOCKED at unchanged generation no-ops", async () => {
      await enqueuePrFixItem(client, {
        repo: "org/repo", pr: 319, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "k319",
      });
      const stale = await markPrFixItem(client, {
        repo: "org/repo", pr: 319, status: "STALE", note: "pr closed", expectedGeneration: 1,
      });
      expect(mutatedItem(stale).status).toBe("STALE");
      const historyAfterStale = client.history.length;
      surfacingMocks.surfacePrFixParked.mockClear();
      surfacingMocks.surfacePrFixBlocked.mockClear();

      const escalation = await markPrFixItem(client, {
        repo: "org/repo", pr: 319, status: "BLOCKED", decision: { question: "?" }, expectedGeneration: 1,
      });

      expect(escalation).toEqual({ mutated: false, reason: "generation-mismatch" });
      expect(client.items[0].status).toBe("STALE");
      expect(client.history.length).toBe(historyAfterStale);
      expect(surfacingMocks.surfacePrFixBlocked).not.toHaveBeenCalled();
    });

    // Commit-time revalidation: the row is already BLOCKED in the DB when the
    // worker's PARKED settlement runs its updateMany (whether because the
    // worker just read it as BLOCKED in pre-read, or because a concurrent
    // same-generation settle landed between read and write). The status pin
    // catches both at the commit boundary.
    it("a worker PARKED settle no-ops at commit time when the DB row is already BLOCKED at the same generation", async () => {
      await enqueuePrFixItem(client, {
        repo: "org/repo", pr: 320, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "k320",
      });
      const decision = { question: "Keep legacy?", options: ["Yes", "No"] };
      await markPrFixItem(client, {
        repo: "org/repo", pr: 320, status: "BLOCKED", decision, expectedGeneration: 1,
      });
      expect(client.items[0].status).toBe("BLOCKED");
      const historyAfterBlocked = client.history.length;
      surfacingMocks.surfacePrFixParked.mockClear();
      surfacingMocks.surfacePrFixBlocked.mockClear();

      // Worker holds generation 1 and reports PARKED. The status pin must
      // refuse because the row already records a human decision at the
      // same generation — both the worker's pre-read and the DB row see
      // BLOCKED, so the commit-time updateMany matches nothing.
      const secondMark = await markPrFixItem(client, {
        repo: "org/repo", pr: 320, status: "PARKED", outcome: "no_progress", expectedGeneration: 1,
      });
      expect(secondMark).toEqual({ mutated: false, reason: "generation-mismatch" });
      // Decision, label, and outcome remain intact.
      expect(client.items[0].status).toBe("BLOCKED");
      expect(client.items[0].lane).toBe("NEEDS_HUMAN");
      expect(client.items[0].outcome).toBe("human_decision");
      expect(client.items[0].decisionDetail).toEqual(decision);
      expect(client.history.length).toBe(historyAfterBlocked);
      expect(surfacingMocks.surfacePrFixParked).not.toHaveBeenCalled();
      expect(surfacingMocks.surfacePrFixBlocked).not.toHaveBeenCalled();
    });

    it.each([
      { name: "FIXED with head moved", body: { status: "FIXED", note: "pushed" }, headSha: "live-head" },
      { name: "FIXED via alreadyAddressed (guard bypassed)", body: { status: "FIXED", alreadyAddressed: true, note: "handled" }, headSha: null },
      { name: "STALE", body: { status: "STALE", note: "stale" }, headSha: null },
    ])("a sequential worker mark BLOCKED -> $name at unchanged generation no-ops", async ({ body, headSha }) => {
      const decision = { question: "Which behavior?", options: ["A", "B"], evidence: "conflict" };
      await enqueuePrFixItem(client, {
        repo: "org/repo", pr: 322, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "k322",
      });
      await markPrFixItem(client, {
        repo: "org/repo", pr: 322, status: "BLOCKED", decision, expectedGeneration: 1,
      });
      expect(client.items[0].status).toBe("BLOCKED");
      const historyAfterBlocked = client.history.length;
      surfacingMocks.surfacePrFixParked.mockClear();
      surfacingMocks.surfacePrFixBlocked.mockClear();
      surfacingMocks.surfacePrFixUnblocked.mockClear();
      githubPrsMocks.fetchPullRequestHeadSha.mockReset();
      githubPrsMocks.fetchPullRequestHeadSha.mockResolvedValue(headSha);

      const secondMark = await markPrFixItem(client, {
        repo: "org/repo", pr: 322, expectedGeneration: 1, ...body,
      });

      expect(secondMark).toEqual({ mutated: false, reason: "generation-mismatch" });
      expect(client.items[0]).toMatchObject({
        status: "BLOCKED", generation: 1, lane: "NEEDS_HUMAN", outcome: "human_decision", decisionDetail: decision,
      });
      expect(client.history).toHaveLength(historyAfterBlocked);
      expect(surfacingMocks.surfacePrFixParked).not.toHaveBeenCalled();
      expect(surfacingMocks.surfacePrFixBlocked).not.toHaveBeenCalled();
      expect(surfacingMocks.surfacePrFixUnblocked).not.toHaveBeenCalled();
    });

    it("a sequential worker mark BLOCKED -> FIXED with head unchanged no-ops instead of re-queuing", async () => {
      const decision = { question: "Which behavior?", options: ["A", "B"], evidence: "conflict" };
      await enqueuePrFixItem(client, {
        repo: "org/repo", pr: 323, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "k323", headSha: "baseline-sha",
      });
      await markPrFixItem(client, {
        repo: "org/repo", pr: 323, status: "BLOCKED", decision, expectedGeneration: 1,
      });
      const historyAfterBlocked = client.history.length;
      surfacingMocks.surfacePrFixParked.mockClear();
      surfacingMocks.surfacePrFixUnblocked.mockClear();
      githubPrsMocks.fetchPullRequestHeadSha.mockReset();
      githubPrsMocks.fetchPullRequestHeadSha.mockResolvedValue("baseline-sha");

      // Head unchanged: without the status pin the refusal fallback would
      // bump a fresh QUEUED attempt (or PARK at cap) and erase the decision.
      const secondMark = await markPrFixItem(client, {
        repo: "org/repo", pr: 323, status: "FIXED", note: "pushed nothing", expectedGeneration: 1,
      });

      expect(secondMark).toEqual({ mutated: false, reason: "generation-mismatch" });
      expect(client.items[0]).toMatchObject({
        status: "BLOCKED", generation: 1, lane: "NEEDS_HUMAN", outcome: "human_decision", decisionDetail: decision,
      });
      expect(client.history).toHaveLength(historyAfterBlocked);
      expect(surfacingMocks.surfacePrFixParked).not.toHaveBeenCalled();
      expect(surfacingMocks.surfacePrFixUnblocked).not.toHaveBeenCalled();
    });

    it.each(["FIXED", "STALE"])("a worker %s settle no-ops at commit time when the row flips to BLOCKED mid-gap", async (status) => {
      const decision = { question: "Which behavior?", options: ["A", "B"], evidence: "conflict" };
      await enqueuePrFixItem(client, {
        repo: "org/repo", pr: 324, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "k324",
      });
      const historyLength = client.history.length;
      client.hooks.beforeUpdateMany = () => {
        Object.assign(client.items[0], { status: "BLOCKED", lane: "NEEDS_HUMAN", outcome: "human_decision", decisionDetail: decision });
      };
      surfacingMocks.surfacePrFixParked.mockClear();
      surfacingMocks.surfacePrFixBlocked.mockClear();
      surfacingMocks.surfacePrFixUnblocked.mockClear();
      githubPrsMocks.fetchPullRequestHeadSha.mockReset();
      githubPrsMocks.fetchPullRequestHeadSha.mockResolvedValue(null);

      const raced = await markPrFixItem(client, {
        repo: "org/repo", pr: 324, status: status as any, note: "raced", expectedGeneration: 1,
      });

      expect(raced).toEqual({ mutated: false, reason: "generation-mismatch" });
      expect(client.items[0]).toMatchObject({
        status: "BLOCKED", generation: 1, decisionDetail: decision, lane: "NEEDS_HUMAN",
      });
      expect(client.history).toHaveLength(historyLength);
      expect(surfacingMocks.surfacePrFixParked).not.toHaveBeenCalled();
      expect(surfacingMocks.surfacePrFixBlocked).not.toHaveBeenCalled();
      expect(surfacingMocks.surfacePrFixUnblocked).not.toHaveBeenCalled();
    });

    it("a maintainer BLOCKED -> PARKED without allowStickyReclassify no-ops", async () => {
      const decision = { question: "Which?", options: ["A", "B"] };
      await enqueuePrFixItem(client, {
        repo: "org/repo", pr: 325, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "k325",
      });
      await markPrFixItem(client, {
        repo: "org/repo", pr: 325, status: "BLOCKED", decision, expectedGeneration: 1,
      });
      expect(client.items[0].status).toBe("BLOCKED");
      const historyAfterBlocked = client.history.length;
      surfacingMocks.surfacePrFixParked.mockClear();

      // Maintainer tier alone must not be enough: overwriting a recorded
      // human decision requires the explicit allowStickyReclassify opt-in.
      const downgrade = await markPrFixItem(client, {
        repo: "org/repo", pr: 325, status: "PARKED", outcome: "no_progress", expectedGeneration: 1,
        actorTier: "maintainer",
      });

      expect(downgrade).toEqual({ mutated: false, reason: "generation-mismatch" });
      expect(client.items[0]).toMatchObject({
        status: "BLOCKED", lane: "NEEDS_HUMAN", outcome: "human_decision", decisionDetail: decision,
      });
      expect(client.history).toHaveLength(historyAfterBlocked);
      expect(surfacingMocks.surfacePrFixParked).not.toHaveBeenCalled();
    });

    it("an operator reclassification can downgrade BLOCKED -> PARKED with allowStickyReclassify", async () => {
      await enqueuePrFixItem(client, {
        repo: "org/repo", pr: 321, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "k321",
      });
      const decision = { question: "Which?", options: ["A", "B"] };
      const blocked = await markPrFixItem(client, {
        repo: "org/repo", pr: 321, status: "BLOCKED", decision, expectedGeneration: 1,
      });
      expect(mutatedItem(blocked).status).toBe("BLOCKED");
      surfacingMocks.surfacePrFixParked.mockClear();

      // Operator explicitly opts in to reclassify — the status pin is
      // relaxed for this single call. The prior BLOCKED's outcome is
      // overwritten with `no_progress`; decisionDetail clears as a side
      // effect of the reclassify.
      const parked = await markPrFixItem(client, {
        repo: "org/repo",
        pr: 321,
        status: "PARKED",
        outcome: "no_progress",
        expectedGeneration: 1,
        actorTier: "maintainer",
        allowStickyReclassify: true,
      });

      expect(mutatedItem(parked).status).toBe("PARKED");
      expect(client.items[0].lane).toBe("NORMAL");
      expect(client.items[0].outcome).toBe("no_progress");
      expect(client.items[0].decisionDetail).toBeNull();
      expect(surfacingMocks.surfacePrFixParked).toHaveBeenCalledTimes(1);
      expect(surfacingMocks.surfacePrFixParked).toHaveBeenCalledWith(
        expect.objectContaining({ removeNeedsHumanLabel: true, outcome: "no_progress" }),
      );
    });

    it("a worker caller cannot bypass the pin by sending allowStickyReclassify=true (fail-closed)", async () => {
      await enqueuePrFixItem(client, {
        repo: "org/repo", pr: 322, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "k322",
      });
      const blocked = await markPrFixItem(client, {
        repo: "org/repo", pr: 322, status: "BLOCKED", expectedGeneration: 1,
      });
      expect(mutatedItem(blocked).status).toBe("BLOCKED");
      const historyBefore = client.history.length;

      // Worker sends allowStickyReclassify=true; without a maintainer tier
      // the pin is honored (fail-closed).
      const secondMark = await markPrFixItem(client, {
        repo: "org/repo",
        pr: 322,
        status: "PARKED",
        outcome: "no_progress",
        expectedGeneration: 1,
        allowStickyReclassify: true,
      });

      expect(secondMark).toEqual({ mutated: false, reason: "generation-mismatch" });
      expect(client.items[0].status).toBe("BLOCKED");
      expect(client.items[0].lane).toBe("NEEDS_HUMAN");
      expect(client.items[0].outcome).toBe("human_decision");
      expect(client.history.length).toBe(historyBefore);
    });
  });
});

describe("hasInFlightRebaseHandout (#1327)", () => {
  it("flags QUEUED REBASE rows with live hand-out records only", async () => {
    const client = makeClient();
    await enqueuePrFixItem(client, { repo: "org/repo", pr: 401, lane: "NORMAL", type: "REBASE", reason: "r", feedback: "f", evidenceKey: "k401" });
    expect(await hasInFlightRebaseHandout(client)).toBe(false);

    // A live hand-out (agent record, still QUEUED) gates the lane. Liveness
    // follows the queue's ownership semantics, not a clock: the record gates
    // until it is cleared by settlement or the reclaim sweep.
    client.items[0].agentHandouts = ["worker-a@1"];
    client.items[0].dispatchedAt = new Date();
    expect(await hasInFlightRebaseHandout(client)).toBe(true);

    // A live hand-out on a non-REBASE item must not gate the rebase lane.
    client.items[0].agentHandouts = [];
    await enqueuePrFixItem(client, { repo: "org/repo", pr: 402, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "k402" });
    client.items[1].agentHandouts = ["worker-b@1"];
    client.items[1].dispatchedAt = new Date();
    expect(await hasInFlightRebaseHandout(client)).toBe(false);

    // A settled REBASE (no longer QUEUED) does not gate, even with stale
    // records: settlement/reclaim clearing is what frees the lane.
    client.items[0].agentHandouts = ["worker-a@1"];
    client.items[0].status = "PARKED";
    expect(await hasInFlightRebaseHandout(client)).toBe(false);
  });

  it("an acknowledged hand-out gates the lane however stale it is (never reclaimed, #1211)", async () => {
    // An ACKNOWLEDGED hand-out is deliberately never reclaimed (#1211 — the
    // worker durably owns its generation), so it gates the lane until it
    // settles. The old gate time-boxed liveness on PR_FIX_HANDOUT_TIMEOUT_MS
    // and freed the lane under a still-live hand-out once the timeout
    // passed — a concurrency-2 window (two `--force-with-lease` pushes on
    // one branch) the queue's ownership model does not license. A stuck
    // acknowledged attempt holds the lane until the worker reports or an
    // operator requeues: visible and recoverable, never silently shared.
    const client = makeClient();
    await enqueuePrFixItem(client, { repo: "org/repo", pr: 403, lane: "NORMAL", type: "REBASE", reason: "r", feedback: "f", evidenceKey: "k403" });
    client.items[0].agentHandouts = ["worker-a@1"];
    client.items[0].handoutAcks = ["worker-a@1"];
    client.items[0].dispatchedAt = new Date(Date.now() - 2 * 60 * 60 * 1000);
    client.items[0].updatedAt = new Date(Date.now() - 2 * 60 * 60 * 1000);
    expect(await hasInFlightRebaseHandout(client)).toBe(true);

    // No stamped start at all (the anomalous throw-between-writes shape):
    // NOT counted live — the reclaim sweep can never clear such a row
    // either (`dispatchedAt: { lt }` never matches NULL), so gating on it
    // would block the lane with no recovery path at all.
    client.items[0].dispatchedAt = null;
    client.items[0].updatedAt = null;
    expect(await hasInFlightRebaseHandout(client)).toBe(false);
  });

  it("frees the lane only when the reclaim sweep clears the stale unacknowledged hand-out", async () => {
    // The hand-out timeout bounds the RECLAIM SWEEP's staleness population,
    // not the gate: a stale unacknowledged hand-out keeps gating PAST the
    // timeout, and the lane re-opens only through the sweep's committed
    // reclaim (the generation bump that clears the hand-out state).
    const client = makeClient();
    await enqueuePrFixItem(client, { repo: "org/repo", pr: 406, lane: "NORMAL", type: "REBASE", reason: "r", feedback: "f", evidenceKey: "k406" });
    client.items[0].agentHandouts = ["worker-a@1"];
    client.items[0].dispatchedGeneration = client.items[0].generation;
    client.items[0].dispatchedAt = new Date(Date.now() - 2 * 60 * 60 * 1000);
    expect(await hasInFlightRebaseHandout(client)).toBe(true);

    const report = await reclaimStalePrFixHandouts(client, {
      now: new Date(Date.now() + 60_000),
      isPrMergedOrClosed: async () => false,
    });
    expect(report.reclaimed).toBe(1);
    expect(client.items[0].agentHandouts).toEqual([]);
    expect(client.items[0].generation).toBe(2);
    expect(client.items[0].attemptType ?? null).toBeNull();
    expect(await hasInFlightRebaseHandout(client)).toBe(false);
  });

  it("keys the lane on the DISPATCHED type, not the mutable row type", async () => {
    const client = makeClient();
    // A REBASE attempt whose row flipped to another lane mid-attempt still
    // occupies the lane.
    await enqueuePrFixItem(client, { repo: "org/repo", pr: 404, lane: "NORMAL", type: "REBASE", reason: "r", feedback: "f", evidenceKey: "k404" });
    client.items[0].type = "REVIEW_FEEDBACK";
    client.items[0].attemptType = "REBASE";
    client.items[0].agentHandouts = ["worker-a@1"];
    client.items[0].dispatchedAt = new Date();
    expect(await hasInFlightRebaseHandout(client)).toBe(true);
    client.items[0].agentHandouts = [];

    // An ordinary fix attempt whose row flipped INTO REBASE mid-attempt is
    // not the rebase lane and must not block it.
    await enqueuePrFixItem(client, { repo: "org/repo", pr: 405, lane: "NORMAL", type: "CI_FAILURE", reason: "r", feedback: "f", evidenceKey: "k405" });
    client.items[1].attemptType = "CI_FAILURE";
    client.items[1].type = "REBASE";
    client.items[1].agentHandouts = ["worker-b@1"];
    client.items[1].dispatchedAt = new Date();
    expect(await hasInFlightRebaseHandout(client)).toBe(false);
  });
});

describe("withRebaseLaneAdmission (#1327 review)", () => {
  it("holds the advisory transaction lock across the admission run", async () => {
    const raw: { sql: string; values: string[] }[] = [];
    const client: any = {
      $transaction: async (fn: any) => fn(client),
      $executeRaw: async (query: any) => {
        raw.push({
          sql: String(query?.sql ?? query),
          values: (query?.values ?? []).map((value: unknown) => String(value)),
        });
        return 1;
      },
    };
    const result = await withRebaseLaneAdmission(client, async (tx) => {
      // The run executes with the lock statements already issued, inside
      // the same transaction client it receives.
      expect(tx).toBe(client);
      return "admitted";
    });
    expect(result).toBe("admitted");
    expect(raw).toHaveLength(2);
    expect(raw[0].sql).toContain("lock_timeout");
    expect(raw[1].sql).toContain("pg_advisory_xact_lock");
    expect(raw[1].values).toContain(String(REBASE_LANE_ADVISORY_LOCK_KEY));
  });

  it("refuses admission when the client has no raw surface (fail closed)", async () => {
    // Without $executeRaw the advisory lock cannot be taken, so the gate read
    // and the hand-out write would run UNSERIALIZED — the check-then-write
    // fan-out the lane forbids. The admission must refuse rather than admit
    // an unlocked hand-out; the caller defers and the next poll retries.
    const client: any = { $transaction: async (fn: any) => fn(client) };
    await expect(withRebaseLaneAdmission(client, async () => "admitted")).rejects.toThrow(
      /advisory lock/,
    );
  });

  it("propagates an admission failure so the caller can fail closed", async () => {
    const client: any = {
      $transaction: async () => {
        throw new Error("lock_timeout");
      },
    };
    await expect(withRebaseLaneAdmission(client, async () => "admitted")).rejects.toThrow("lock_timeout");
  });
});

describe("fresh attempts drop the previous attempt's dispatched lane (#1327 review)", () => {
  it("requeue clears attemptType with the generation bump", async () => {
    const client = makeClient();
    await enqueuePrFixItem(client, { repo: "org/repo", pr: 410, lane: "NORMAL", type: "REBASE", reason: "r", feedback: "f", evidenceKey: "k410" });
    // The REBASE attempt was handed out (lane stamped) and parked blocked.
    client.items[0].attemptType = "REBASE";
    client.items[0].agentHandouts = ["worker-a@1"];
    client.items[0].status = "BLOCKED";

    const requeued = await requeuePrFixItem(client, { repo: "org/repo", pr: 410, note: "fresh episode" });
    expect(requeued?.generation, "requeue is a fresh work identity").toBe(2);
    expect(requeued?.attemptType, "a fresh attempt carries no dispatched lane").toBeNull();
  });

  it("a reopen after a settled REBASE does not inherit the rebase lane", async () => {
    // The reviewed bypass: a REBASE episode settles, the PR later re-observes
    // as ordinary work, and the reopened row's STALE attemptType made
    // next-task treat the fresh attempt as the dead lane — skipping the
    // rebase serialization for what is a fresh REBASE by type, or gating
    // ordinary work behind the rebase lane. The lane resets with the
    // generation, so the row's lane is its queue type again.
    const client = makeClient();
    await enqueuePrFixItem(client, { repo: "org/repo", pr: 411, lane: "NORMAL", type: "REBASE", reason: "r", feedback: "f", evidenceKey: "merge_state:org/repo#411" });
    client.items[0].attemptType = "REBASE";
    await markPrFixItem(client, { repo: "org/repo", pr: 411, status: "FIXED", note: "rebased" });

    const reopened = await enqueuePrFixItem(client, { repo: "org/repo", pr: 411, lane: "NORMAL", type: "CI_FAILURE", reason: "r2", feedback: "f2", evidenceKey: "checks_failed:org/repo#411" });
    expect(reopened.status).toBe("QUEUED");
    expect(reopened.attemptType, "the reopen is a fresh attempt, not the old REBASE dispatch").toBeNull();

    // With a live hand-out, the gate reads the row by its current lane
    // (CI_FAILURE): the ordinary attempt must not occupy the rebase lane.
    reopened.agentHandouts = ["worker-a@2"];
    reopened.dispatchedAt = new Date();
    expect(await hasInFlightRebaseHandout(client)).toBe(false);
  });
});

describe("rebase worker pool eligibility (DISPATCH_REBASE_AGENTS, #1327)", () => {
  afterEach(() => {
    delete process.env.DISPATCH_REBASE_AGENTS;
    delete process.env.DISPATCH_REBASE_DUAL_ROLE_AGENTS;
  });

  it("unset is fail-closed: no agent is eligible", () => {
    // #1327 exists to keep rebases on free local capacity, so a missing
    // allowlist must not hand the lane to every polling agent.
    delete process.env.DISPATCH_REBASE_AGENTS;
    expect(parseRebaseAgentPool(undefined)).toEqual(new Set());
    expect(isRebaseLaneAgent("anyone")).toBe(false);
  });

  it("a bare * value is the explicit unrestricted opt-in", () => {
    process.env.DISPATCH_REBASE_AGENTS = "*";
    expect(parseRebaseAgentPool("*")).toBeNull();
    expect(isRebaseLaneAgent("anyone")).toBe(true);
  });

  it("a * mixed into a list is an agent name, not the opt-in", () => {
    process.env.DISPATCH_REBASE_AGENTS = "*, local-coder";
    expect(parseRebaseAgentPool("*, local-coder")).toEqual(new Set(["*", "local-coder"]));
    expect(isRebaseLaneAgent("local-coder")).toBe(true);
    expect(isRebaseLaneAgent("anyone")).toBe(false);
  });

  it("parses comma and whitespace separated names case-insensitively", () => {
    process.env.DISPATCH_REBASE_AGENTS = "Local-Coder, other-local\nthird";
    expect(parseRebaseAgentPool("Local-Coder, other-local\nthird")).toEqual(new Set(["local-coder", "other-local", "third"]));
    expect(isRebaseLaneAgent("  LOCAL-CODER ")).toBe(true);
    expect(isRebaseLaneAgent("someone-else")).toBe(false);
  });

  it("an explicitly empty value is fail-closed: the pool admits nobody", () => {
    process.env.DISPATCH_REBASE_AGENTS = "   ";
    expect(parseRebaseAgentPool("   ")).toEqual(new Set());
    expect(isRebaseLaneAgent("local-coder")).toBe(false);
  });

  it("#1701: the dual-role pool is a lane-eligibility source of its own", () => {
    // The companion grants REBASE lane eligibility to a named agent WITHOUT
    // the dedicated-executor claimant exclusion; the name need not be in
    // DISPATCH_REBASE_AGENTS at all.
    delete process.env.DISPATCH_REBASE_AGENTS;
    process.env.DISPATCH_REBASE_DUAL_ROLE_AGENTS = "Dual-Coder, other\nthird";
    expect(parseRebaseDualRoleAgentPool("Dual-Coder, other\nthird")).toEqual(
      new Set(["dual-coder", "other", "third"]),
    );
    expect(isRebaseLaneAgent("  DUAL-CODER ")).toBe(true);
    expect(isRebaseLaneAgent("local-coder")).toBe(false);
  });

  it("#1701: an unset or empty dual-role pool changes nothing", () => {
    process.env.DISPATCH_REBASE_AGENTS = "local-coder";
    process.env.DISPATCH_REBASE_DUAL_ROLE_AGENTS = "   ";
    expect(isRebaseLaneAgent("local-coder")).toBe(true);
    expect(isRebaseLaneAgent("anyone")).toBe(false);
    delete process.env.DISPATCH_REBASE_DUAL_ROLE_AGENTS;
    expect(isRebaseLaneAgent("local-coder")).toBe(true);
    expect(isRebaseLaneAgent("anyone")).toBe(false);
  });

  it("#1701: a bare * dual-role pool is the explicit unrestricted opt-in", () => {
    delete process.env.DISPATCH_REBASE_AGENTS;
    process.env.DISPATCH_REBASE_DUAL_ROLE_AGENTS = "*";
    expect(parseRebaseDualRoleAgentPool("*")).toBeNull();
    expect(isRebaseLaneAgent("anyone")).toBe(true);
  });
});

describe("mark hand-out binding for worker settlements (#1428)", () => {
  let client: ReturnType<typeof makeClient>;

  beforeEach(() => {
    client = makeClient();
  });

  it("lets a scoped agent holding the marker at the settled generation settle", async () => {
    await enqueuePrFixItem(client, { repo: "org/repo", pr: 500, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "k500" });
    client.items[0].agentHandouts = ["alpha@1"];

    const result = await markPrFixItem(client, { repo: "org/repo", pr: 500, status: "FIXED", expectedGeneration: 1, handoutScopedAgent: "alpha" });

    expect(mutatedItem(result).status).toBe("FIXED");
    expect(client.history.at(-1)).toMatchObject({ action: "mark", status: "FIXED" });
  });

  it("refuses a scoped agent with no hand-out record: not-handed, zero writes", async () => {
    await enqueuePrFixItem(client, { repo: "org/repo", pr: 501, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "k501" });

    const result = await markPrFixItem(client, { repo: "org/repo", pr: 501, status: "FIXED", expectedGeneration: 1, handoutScopedAgent: "alpha" });

    expect(result).toEqual({ mutated: false, reason: "not-handed" });
    expect(client.items[0].status).toBe("QUEUED");
    expect(client.history.filter((h) => h.action === "mark")).toHaveLength(0);
  });

  it("refuses a scoped agent whose marker belongs to another agent", async () => {
    await enqueuePrFixItem(client, { repo: "org/repo", pr: 502, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "k502" });
    client.items[0].agentHandouts = ["bravo@1"];

    const result = await markPrFixItem(client, { repo: "org/repo", pr: 502, status: "BLOCKED", expectedGeneration: 1, handoutScopedAgent: "alpha" });

    expect(result).toEqual({ mutated: false, reason: "not-handed" });
    expect(client.items[0].status).toBe("QUEUED");
    expect(client.history.filter((h) => h.action === "mark")).toHaveLength(0);
  });

  it("refuses a scoped agent whose marker belongs to another generation (fail-closed)", async () => {
    await enqueuePrFixItem(client, { repo: "org/repo", pr: 503, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "k503" });
    // A spent hand-out from a previous generation must not authorize the
    // current attempt's settlement.
    client.items[0].generation = 2;
    client.items[0].agentHandouts = ["alpha@1"];

    const result = await markPrFixItem(client, { repo: "org/repo", pr: 503, status: "FIXED", expectedGeneration: 2, handoutScopedAgent: "alpha" });

    expect(result).toEqual({ mutated: false, reason: "not-handed" });
    expect(client.items[0].status).toBe("QUEUED");
    expect(client.history.filter((h) => h.action === "mark")).toHaveLength(0);
  });

  it("treats malformed hand-out entries as inert (never authorizes)", async () => {
    await enqueuePrFixItem(client, { repo: "org/repo", pr: 504, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "k504" });
    client.items[0].agentHandouts = ["alpha", "alpha@0", "alpha@x"];

    const result = await markPrFixItem(client, { repo: "org/repo", pr: 504, status: "PARKED", expectedGeneration: 1, handoutScopedAgent: "alpha" });

    expect(result).toEqual({ mutated: false, reason: "not-handed" });
  });

  it("an agent name containing @ keeps its marker matching (last-@ split)", async () => {
    await enqueuePrFixItem(client, { repo: "org/repo", pr: 505, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "k505" });
    client.items[0].agentHandouts = ["bot@corp@1"];

    const result = await markPrFixItem(client, { repo: "org/repo", pr: 505, status: "STALE", expectedGeneration: 1, handoutScopedAgent: "bot@corp" });

    expect(mutatedItem(result).status).toBe("STALE");
  });

  it("an unscoped mark (maintainer/internal path) stays unconstrained", async () => {
    await enqueuePrFixItem(client, { repo: "org/repo", pr: 506, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "k506" });

    const result = await markPrFixItem(client, { repo: "org/repo", pr: 506, status: "FIXED", expectedGeneration: 1, actorTier: "maintainer" });

    expect(mutatedItem(result).status).toBe("FIXED");
  });

  it("refuses a scoped WAITING_EXTERNAL on a row without the agent's hand-out", async () => {
    await enqueuePrFixItem(client, { repo: "org/repo", pr: 507, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "k507" });

    const result = await markPrFixItem(client, {
      repo: "org/repo", pr: 507, status: "WAITING_EXTERNAL", expectedGeneration: 1, handoutScopedAgent: "alpha",
      externalWait: { kind: "upstream_pr", ref: "org/deps#7", evidence: "upstream PR open", trigger: { kind: "merged" } },
    });

    expect(result).toEqual({ mutated: false, reason: "not-handed" });
    expect(client.items[0].status).toBe("QUEUED");
    expect(client.history.filter((h) => h.action === "mark")).toHaveLength(0);
  });

  it("keeps the #1231 idempotent WAITING_EXTERNAL replay authorized after the wait cleared the hand-outs", async () => {
    await enqueuePrFixItem(client, { repo: "org/repo", pr: 508, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "k508" });
    const wait = { kind: "upstream_pr", ref: "org/deps#7", evidence: "upstream PR open", trigger: { kind: "merged" } };
    client.items[0].agentHandouts = ["alpha@1"];

    const first = await markPrFixItem(client, { repo: "org/repo", pr: 508, status: "WAITING_EXTERNAL", expectedGeneration: 1, handoutScopedAgent: "alpha", externalWait: wait });
    expect(mutatedItem(first).status).toBe("WAITING_EXTERNAL");
    expect(client.items[0].agentHandouts).toEqual([]);

    // A retry after a lost response: the wait consumed (and cleared) the
    // hand-out records, so the binding must not turn the idempotent replay
    // into a 403 — the duplicate answers before the binding runs.
    const retry = await markPrFixItem(client, { repo: "org/repo", pr: 508, status: "WAITING_EXTERNAL", expectedGeneration: 1, handoutScopedAgent: "alpha", externalWait: wait });
    expect(retry.mutated).toBe(true);
    expect(mutatedItem(retry).status).toBe("WAITING_EXTERNAL");
    expect(client.history.filter((h) => h.status === "WAITING_EXTERNAL")).toHaveLength(1);
  });

  it("only the agent holding the marker at the settled generation authorizes", async () => {
    await enqueuePrFixItem(client, { repo: "org/repo", pr: 509, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: "k509" });
    client.items[0].generation = 2;
    client.items[0].agentHandouts = ["alpha@1", "bravo@2"];

    const result = await markPrFixItem(client, { repo: "org/repo", pr: 509, status: "BLOCKED", expectedGeneration: 2, handoutScopedAgent: "alpha" });

    expect(result).toEqual({ mutated: false, reason: "not-handed" });
    // bravo holds the live hand-out and can still settle it.
    const other = await markPrFixItem(client, { repo: "org/repo", pr: 509, status: "BLOCKED", expectedGeneration: 2, handoutScopedAgent: "bravo" });
    expect(mutatedItem(other).status).toBe("BLOCKED");
  });
});

describe("hand-out-scoped external waits (#1430)", () => {
  let client: ReturnType<typeof makeClient>;

  const wait = {
    kind: "upstream_pr",
    ref: "org/deps#7",
    evidence: "upstream PR open",
    trigger: { kind: "merged" },
  } as const;

  beforeEach(() => {
    client = makeClient();
    surfacingMocks.surfacePrFixBlocked.mockReset();
    surfacingMocks.surfacePrFixBlocked.mockResolvedValue({ labelApplied: true, commentPosted: true, errors: [] });
    surfacingMocks.surfacePrFixParked.mockReset();
    surfacingMocks.surfacePrFixParked.mockResolvedValue({ commentPosted: true, commentUpdated: false, skippedTerminal: false, errors: [] });
  });

  async function seedQueued(pr: number) {
    const item = await enqueuePrFixItem(client, { repo: "org/repo", pr, lane: "NORMAL", reason: "r", feedback: "f", evidenceKey: `k${pr}` });
    // #1431 composes with #1430: a bound worker may start WAITING_EXTERNAL
    // only from a generation it was actually handed. Seed both live worker
    // markers so these tests exercise waiter-replay ownership, not the
    // earlier route-wide hand-out authorization gate.
    const row = client.items.find((i) => i.id === item.id)!;
    row.agentHandouts = [`alpha@${row.generation}`, `bravo@${row.generation}`];
    return item;
  }

  function rowOf(item: any) {
    return client.items.find((i) => i.id === item.id)!;
  }

  it("records the bound waiter when a scoped worker starts the wait", async () => {
    const item = await seedQueued(90);
    const result = await markPrFixItem(client, {
      repo: item.repo,
      pr: item.pr,
      status: "WAITING_EXTERNAL",
      expectedGeneration: item.generation,
      externalWait: wait,
      handoutScopedAgent: "alpha",
    });

    expect(result.mutated).toBe(true);
    const row = mutatedItem(result);
    expect(row.status).toBe("WAITING_EXTERNAL");
    expect(row.externalWaitBy).toBe("alpha");
    expect(client.history.at(-1)).toMatchObject({ action: "mark", status: "WAITING_EXTERNAL" });
  });

  it("records a null waiter when an unscoped caller starts the wait", async () => {
    const item = await seedQueued(91);
    const result = await markPrFixItem(client, {
      repo: item.repo,
      pr: item.pr,
      status: "WAITING_EXTERNAL",
      expectedGeneration: item.generation,
      externalWait: wait,
    });

    expect(result.mutated).toBe(true);
    expect(mutatedItem(result).externalWaitBy).toBe(null);
  });

  it("grants its own same-generation replay idempotently without extending the wait (#1231, #1430)", async () => {
    const item = await seedQueued(92);
    const first = await markPrFixItem(client, {
      repo: item.repo,
      pr: item.pr,
      status: "WAITING_EXTERNAL",
      expectedGeneration: item.generation,
      note: "original note",
      externalWait: wait,
      handoutScopedAgent: "alpha",
    });
    expect(first.mutated).toBe(true);

    const row = rowOf(item);
    const retryAtBefore = row.retryAt;
    const waitBefore = row.externalWait;
    const historyLengthBefore = client.history.length;

    const replay = await markPrFixItem(client, {
      repo: row.repo,
      pr: row.pr,
      status: "WAITING_EXTERNAL",
      expectedGeneration: row.generation,
      note: "replay note",
      externalWait: wait,
      handoutScopedAgent: "alpha",
    });

    expect(replay.mutated).toBe(true);
    expect(mutatedItem(replay)).toBe(row);
    // No new history row: the replay is the #1231 duplicate answer, not a new mark.
    expect(client.history).toHaveLength(historyLengthBefore);
    // The cooldown is never re-armed by the replay.
    expect(row.retryAt).toBe(retryAtBefore);
    expect(row.externalWait).toEqual(waitBefore);
    expect(row.externalWaitBy).toBe("alpha");
    expect(client.history.at(-1)).toMatchObject({ note: "original note" });
  });

  it("refuses a same-generation replay from a different bound worker (not-handed)", async () => {
    const item = await seedQueued(93);
    const first = await markPrFixItem(client, {
      repo: item.repo,
      pr: item.pr,
      status: "WAITING_EXTERNAL",
      expectedGeneration: item.generation,
      externalWait: wait,
      handoutScopedAgent: "alpha",
    });
    expect(first.mutated).toBe(true);

    const row = rowOf(item);
    const retryAtBefore = row.retryAt;
    const historyLengthBefore = client.history.length;

    const refused = await markPrFixItem(client, {
      repo: row.repo,
      pr: row.pr,
      status: "WAITING_EXTERNAL",
      expectedGeneration: row.generation,
      externalWait: wait,
      handoutScopedAgent: "bravo",
    });

    expect(refused).toEqual({ mutated: false, reason: "not-handed" });
    // The refusal is a caller-binding denial: no write, no history row.
    expect(row.status).toBe("WAITING_EXTERNAL");
    expect(row.externalWaitBy).toBe("alpha");
    expect(row.retryAt).toBe(retryAtBefore);
    expect(client.history).toHaveLength(historyLengthBefore);
  });

  it("refuses a scoped replay of a wait started by an unscoped caller (no recorded waiter)", async () => {
    const item = await seedQueued(94);
    const first = await markPrFixItem(client, {
      repo: item.repo,
      pr: item.pr,
      status: "WAITING_EXTERNAL",
      expectedGeneration: item.generation,
      externalWait: wait,
    });
    expect(first.mutated).toBe(true);
    const row = rowOf(item);
    expect(row.externalWaitBy).toBe(null);

    const refused = await markPrFixItem(client, {
      repo: row.repo,
      pr: row.pr,
      status: "WAITING_EXTERNAL",
      expectedGeneration: row.generation,
      externalWait: wait,
      handoutScopedAgent: "alpha",
    });

    expect(refused).toEqual({ mutated: false, reason: "not-handed" });
    expect(row.externalWaitBy).toBe(null);
  });

  it("keeps the unscoped same-generation replay unchanged for a scoped wait (#1231)", async () => {
    const item = await seedQueued(95);
    const first = await markPrFixItem(client, {
      repo: item.repo,
      pr: item.pr,
      status: "WAITING_EXTERNAL",
      expectedGeneration: item.generation,
      externalWait: wait,
      handoutScopedAgent: "alpha",
    });
    expect(first.mutated).toBe(true);

    const row = rowOf(item);
    const replay = await markPrFixItem(client, {
      repo: row.repo,
      pr: row.pr,
      status: "WAITING_EXTERNAL",
      expectedGeneration: row.generation,
      externalWait: wait,
    });

    expect(replay.mutated).toBe(true);
    expect(mutatedItem(replay)).toBe(row);
    expect(row.externalWaitBy).toBe("alpha");
  });

  it("resets the recorded waiter when the wait is released into a fresh attempt", async () => {
    const item = await seedQueued(96);
    const first = await markPrFixItem(client, {
      repo: item.repo,
      pr: item.pr,
      status: "WAITING_EXTERNAL",
      expectedGeneration: item.generation,
      externalWait: wait,
      handoutScopedAgent: "alpha",
    });
    expect(first.mutated).toBe(true);

    const row = rowOf(item);
    expect(row.externalWaitBy).toBe("alpha");
    const generationBefore = row.generation;

    // Operator release: a mark back to QUEUED is a fresh attempt and must not
    // inherit the dead attempt's recorded waiter or hand-out records.
    const released = await markPrFixItem(client, {
      repo: row.repo,
      pr: row.pr,
      status: "QUEUED",
      expectedGeneration: row.generation,
      actorTier: "maintainer",
      note: "operator release",
    });

    expect(released.mutated).toBe(true);
    const fresh = mutatedItem(released);
    expect(fresh.status).toBe("QUEUED");
    expect(fresh.generation).toBe(generationBefore + 1);
    expect(fresh.externalWaitBy).toBe(null);
    expect(fresh.agentHandouts).toEqual([]);
  });

  // Post-write conflict fallback race (#1430): the scoped caller reads the row
  // as QUEUED, a CONCURRENT mark at the same generation wins the
  // QUEUED→WAITING_EXTERNAL transition before the caller's generation-pinned
  // write runs (status where-pin misses, count 0), and the fallback re-read
  // must apply the same scoped-replay gate as the pre-read duplicate. Each of
  // the two fallback paths (normal wait write, fail-closed downgrade) runs
  // exactly one updateMany — the pinned write itself — so the one-shot
  // `beforeUpdateMany` hook lands the concurrent winner right before it.
  describe("concurrent same-generation wait races (post-write fallback)", () => {
    const ALPHA_RETRY_AT = new Date(Date.UTC(2026, 5, 15, 12, 30));
    const ALPHA_NOTE = "alpha is waiting on the upstream PR";

    function installConcurrentAlphaWait(item: { id: string }) {
      client.hooks.beforeUpdateMany = () => {
        const row = client.items.find((i) => i.id === item.id)!;
        // Alpha's winning wait write: distinct note (history) and retryAt
        // from anything the losing caller would have recorded; generation
        // unchanged (same-generation race).
        Object.assign(row, {
          status: "WAITING_EXTERNAL",
          retryAt: ALPHA_RETRY_AT,
          externalWait: wait,
          outcome: null,
          decisionDetail: null,
          postDispatchEvidenceKeys: [],
          disposedAt: new Date(Date.UTC(2026, 5, 16, 0, 0)),
          disposedEvidence: null,
          attemptEvidenceWatermark: null,
          dispatchedGeneration: null,
          dispatchedAt: null,
          agentHandouts: [],
          handoutReceipts: [],
          handoutAcks: [],
          externalWaitBy: "alpha",
          updatedAt: new Date(Date.UTC(2026, 5, 17, 0, 0)),
        });
        client.history.push({
          id: `history-${client.history.length + 1}`,
          at: new Date(),
          itemId: row.id,
          action: "mark",
          status: "WAITING_EXTERNAL",
          lane: row.lane,
          note: ALPHA_NOTE,
        });
      };
    }

    it("a scoped caller losing the QUEUED→WAITING_EXTERNAL write to a concurrent wait by another agent gets not-handed (post-write fallback, #1430)", async () => {
      const item = await seedQueued(97);
      installConcurrentAlphaWait(item);
      const historyLengthBefore = client.history.length;

      const lost = await markPrFixItem(client, {
        repo: item.repo,
        pr: item.pr,
        status: "WAITING_EXTERNAL",
        expectedGeneration: item.generation,
        note: "bravo wait note",
        externalWait: wait,
        handoutScopedAgent: "bravo",
      });

      expect(lost).toEqual({ mutated: false, reason: "not-handed" });
      const row = rowOf(item);
      // The row keeps the concurrent winner's wait, not bravo's: alpha is the
      // recorded waiter with alpha's cooldown, and bravo's attempt left no
      // history row (its pinned write missed before the history create).
      expect(row.status).toBe("WAITING_EXTERNAL");
      expect(row.externalWaitBy).toBe("alpha");
      expect(row.retryAt).toBe(ALPHA_RETRY_AT);
      expect(client.history).toHaveLength(historyLengthBefore + 1);
      expect(client.history.at(-1)).toMatchObject({ action: "mark", status: "WAITING_EXTERNAL", note: ALPHA_NOTE });
      expect(client.history.some((h) => h.note === "bravo wait note")).toBe(false);
    });

    it("a scoped caller losing the write to its own concurrent wait keeps the idempotent answer (post-write fallback double submit, #1430)", async () => {
      const item = await seedQueued(98);
      installConcurrentAlphaWait(item);
      const historyLengthBefore = client.history.length;

      const replay = await markPrFixItem(client, {
        repo: item.repo,
        pr: item.pr,
        status: "WAITING_EXTERNAL",
        expectedGeneration: item.generation,
        note: "alpha replay note",
        externalWait: wait,
        handoutScopedAgent: "alpha",
      });

      expect(replay.mutated).toBe(true);
      const row = rowOf(item);
      expect(mutatedItem(replay)).toBe(row);
      // The winner's recorded wait survives the caller's losing write:
      // alpha's cooldown and note, no second history row from the replay.
      expect(row.status).toBe("WAITING_EXTERNAL");
      expect(row.externalWaitBy).toBe("alpha");
      expect(row.retryAt).toBe(ALPHA_RETRY_AT);
      expect(client.history).toHaveLength(historyLengthBefore + 1);
      expect(client.history.at(-1)).toMatchObject({ note: ALPHA_NOTE });
      expect(client.history.some((h) => h.note === "alpha replay note")).toBe(false);
    });

    it("an unscoped caller losing the write to a concurrent scoped wait keeps the unchanged replay (post-write fallback, #1430)", async () => {
      const item = await seedQueued(99);
      installConcurrentAlphaWait(item);
      const historyLengthBefore = client.history.length;

      const replay = await markPrFixItem(client, {
        repo: item.repo,
        pr: item.pr,
        status: "WAITING_EXTERNAL",
        expectedGeneration: item.generation,
        note: "unscoped wait note",
        externalWait: wait,
      });

      expect(replay.mutated).toBe(true);
      const row = rowOf(item);
      expect(mutatedItem(replay)).toBe(row);
      // Unscoped callers are not bound to the recorded waiter: the row comes
      // back unchanged, still recording alpha as the starter.
      expect(row.status).toBe("WAITING_EXTERNAL");
      expect(row.externalWaitBy).toBe("alpha");
      expect(row.retryAt).toBe(ALPHA_RETRY_AT);
      expect(client.history).toHaveLength(historyLengthBefore + 1);
      expect(client.history.at(-1)).toMatchObject({ note: ALPHA_NOTE });
    });

    it("the fail-closed downgrade write's fallback applies the scoped gate too: not-handed, and the row is never parked (post-write fallback, #1430)", async () => {
      const item = await seedQueued(100);
      installConcurrentAlphaWait(item);
      const historyLengthBefore = client.history.length;

      // Invalid contract (no dependency) → the fail-closed PARKED/invalid_wait
      // downgrade write is attempted, but the hook flips the row to alpha's
      // WAITING_EXTERNAL first, so its QUEUED status pin misses.
      const lost = await markPrFixItem(client, {
        repo: item.repo,
        pr: item.pr,
        status: "WAITING_EXTERNAL",
        expectedGeneration: item.generation,
        note: "bravo invalid note",
        externalWait: {},
        handoutScopedAgent: "bravo",
      });

      expect(lost).toEqual({ mutated: false, reason: "not-handed" });
      const row = rowOf(item);
      // The row stays on alpha's wait: not parked, no invalid_wait
      // disposition, no PARKED history row, no park surfacing.
      expect(row.status).toBe("WAITING_EXTERNAL");
      expect(row.outcome).toBe(null);
      expect(row.lane).toBe("NORMAL");
      expect(row.externalWaitBy).toBe("alpha");
      expect(row.externalWait).toEqual(wait);
      expect(row.retryAt).toBe(ALPHA_RETRY_AT);
      expect(client.history).toHaveLength(historyLengthBefore + 1);
      expect(client.history.at(-1)).toMatchObject({ status: "WAITING_EXTERNAL", note: ALPHA_NOTE });
      expect(client.history.some((h) => h.status === "PARKED")).toBe(false);
      expect(surfacingMocks.surfacePrFixParked).not.toHaveBeenCalled();
    });
  });
});

// ─── #1503: escalation-lane (frontier) exclusivity ──────────────────────────
//
// The global test lane config (vitest.setup.ts) declares local (default),
// cloud (roleless), frontier (escalation), backlog. The linked issue's
// `currentLane` is the escalation provenance: PR-fix work linked to a
// frontier-classified issue must never live in — or be handed out from — the
// shared NORMAL queue.

describe("#1503 escalation-lane exclusivity", () => {
  let client: ReturnType<typeof makeClient>;
  beforeEach(() => {
    client = makeClient();
  });

  const frontierIssue = { repo: "Org/Repo", number: 737, currentLane: "frontier" };
  const localIssue = { repo: "org/repo", number: 100, currentLane: "local" };
  const aliasedIssue = { repo: "org/repo", number: 111, currentLane: "escalated" };

  it("enqueues NORMAL-classified work linked to a frontier issue as ESCALATED", async () => {
    client.issueRows.push(frontierIssue);
    const item = await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 901, lane: "NORMAL", type: "REVIEW_FEEDBACK",
      reason: "PR review: CHANGES_REQUESTED", feedback: "fix", evidenceKey: "review:901", issue: 737,
    });
    expect(item.lane).toBe("ESCALATED");
    expect(client.history.at(-1)).toMatchObject({ action: "enqueue", lane: "ESCALATED" });
  });

  it("keeps work linked to a non-escalation lane issue in NORMAL", async () => {
    client.issueRows.push(localIssue);
    const item = await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 902, lane: "NORMAL", type: "REVIEW_FEEDBACK",
      reason: "PR review: CHANGES_REQUESTED", feedback: "fix", evidenceKey: "review:902", issue: 100,
    });
    expect(item.lane).toBe("NORMAL");
  });

  it("resolves legacy lane aliases (escalated → frontier) for provenance", async () => {
    client.issueRows.push(aliasedIssue);
    const item = await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 903, lane: "NORMAL", type: "CI_FAILURE",
      reason: "r", feedback: "f", evidenceKey: "cr:903", issue: 111,
    });
    expect(item.lane).toBe("ESCALATED");
  });

  it("never overrides a NEEDS_HUMAN human hold with the escalation lane", async () => {
    client.issueRows.push(frontierIssue);
    const item = await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 904, lane: "NEEDS_HUMAN", type: "REVIEW_FEEDBACK",
      reason: "r", feedback: "", evidenceKey: "review:904", issue: 737,
    });
    expect(item.lane).toBe("NEEDS_HUMAN");
    expect(item.status).toBe("BLOCKED");
  });

  it("keeps mechanical REBASE work NORMAL on a frontier issue (#1327 exception)", async () => {
    client.issueRows.push(frontierIssue);
    const item = await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 905, lane: "NORMAL", type: "REBASE",
      reason: "Mechanical rebase: PR CONFLICTING against base (#1327)", feedback: "rebase", evidenceKey: "merge_state:org/repo#905", issue: 737,
    });
    expect(item.lane).toBe("NORMAL");
    expect(item.type).toBe("REBASE");
  });

  it("does not downgrade an ESCALATED row on new or repeated evidence", async () => {
    client.issueRows.push(frontierIssue);
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 906, lane: "NORMAL", type: "REVIEW_FEEDBACK",
      reason: "PR review: CHANGES_REQUESTED", feedback: "first", evidenceKey: "review:906a", issue: 737,
    });
    expect(client.items[0].lane).toBe("ESCALATED");
    // A plain NORMAL enqueue (external caller, generic path) must not demote.
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 906, lane: "NORMAL", type: "CI_FAILURE",
      reason: "r", feedback: "second", evidenceKey: "cr:906", issue: 737,
    });
    expect(client.items[0].lane).toBe("ESCALATED");
    // Escalation provenance is sticky even if the linked issue is gone: the
    // stored ESCALATED lane itself is exclusive.
    client.issueRows.length = 0;
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 906, lane: "NORMAL", type: "OTHER",
      reason: "r", feedback: "third", evidenceKey: "other:906", issue: 737,
    });
    expect(client.items[0].lane).toBe("ESCALATED");
  });

  it("operator requeue returns frontier work to ESCALATED, including from a NEEDS_HUMAN hold", async () => {
    client.issueRows.push(frontierIssue);
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 907, lane: "NORMAL", type: "REVIEW_FEEDBACK",
      reason: "r", feedback: "f", evidenceKey: "review:907", issue: 737,
    });
    await markPrFixItem(client, { repo: "org/repo", pr: 907, status: "BLOCKED", note: "human decision" });
    expect(client.items[0].status).toBe("BLOCKED");
    expect(client.items[0].lane).toBe("NEEDS_HUMAN");
    const requeued = await requeuePrFixItem(client, { repo: "org/repo", pr: 907, note: "try again" });
    expect(requeued?.status).toBe("QUEUED");
    expect(requeued?.lane).toBe("ESCALATED");
    expect(client.history.at(-1)).toMatchObject({ action: "requeue", lane: "ESCALATED" });
  });

  it("mark PARKED/QUEUED transitions never demote the ESCALATED lane", async () => {
    client.issueRows.push(frontierIssue);
    await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 908, lane: "NORMAL", type: "REVIEW_FEEDBACK",
      reason: "r", feedback: "f", evidenceKey: "review:908", issue: 737,
    });
    await markPrFixItem(client, { repo: "org/repo", pr: 908, status: "PARKED", outcome: "no_progress", expectedGeneration: 1 });
    expect(client.items[0].status).toBe("PARKED");
    expect(client.items[0].lane).toBe("ESCALATED");
    const released = await markPrFixItem(client, { repo: "org/repo", pr: 908, status: "QUEUED", expectedGeneration: 1 });
    expect(released?.mutated).toBe(true);
    expect(client.items[0].status).toBe("QUEUED");
    expect(client.items[0].lane).toBe("ESCALATED");
  });

  // #1503 review blocker: a BLOCKED mark replaces the lane column with
  // NEEDS_HUMAN, so a later mark back to QUEUED must re-derive the linked
  // issue's classification instead of collapsing the hold lane to NORMAL.
  describe("markPrFixItem release re-derives the linked issue (#1503 review)", () => {
    function breakIssueLookup() {
      client.issue.findFirst = async () => {
        throw new Error("db down");
      };
    }

    it("releases a NEEDS_HUMAN hold of frontier work back at ESCALATED, not NORMAL", async () => {
      client.issueRows.push(frontierIssue);
      await enqueuePrFixItem(client, {
        repo: "org/repo", pr: 909, lane: "NORMAL", type: "REVIEW_FEEDBACK",
        reason: "r", feedback: "f", evidenceKey: "review:909", issue: 737,
      });
      expect(client.items[0].lane).toBe("ESCALATED");
      await markPrFixItem(client, { repo: "org/repo", pr: 909, status: "BLOCKED", note: "human decision" });
      expect(client.items[0].status).toBe("BLOCKED");
      expect(client.items[0].lane).toBe("NEEDS_HUMAN");
      const released = await markPrFixItem(client, { repo: "org/repo", pr: 909, status: "QUEUED", expectedGeneration: 1 });
      expect(released?.mutated).toBe(true);
      expect(client.items[0].status).toBe("QUEUED");
      expect(client.items[0].lane).toBe("ESCALATED");
      expect(client.history.at(-1)).toMatchObject({ action: "mark", status: "QUEUED", lane: "ESCALATED" });
    });

    it("release from a hold keeps a normal-parent row NORMAL (no unverified raise)", async () => {
      client.issueRows.push(localIssue);
      await enqueuePrFixItem(client, {
        repo: "org/repo", pr: 910, lane: "NORMAL", type: "CI_FAILURE",
        reason: "r", feedback: "f", evidenceKey: "cr:910", issue: 100,
      });
      await markPrFixItem(client, { repo: "org/repo", pr: 910, status: "BLOCKED", note: "human decision" });
      const released = await markPrFixItem(client, { repo: "org/repo", pr: 910, status: "QUEUED", expectedGeneration: 1 });
      expect(released?.mutated).toBe(true);
      expect(client.items[0].status).toBe("QUEUED");
      expect(client.items[0].lane).toBe("NORMAL");
    });

    it("release on an unreadable parent keeps the held-row fallback (no unverified raise; the gate re-reads at issuance)", async () => {
      client.issueRows.push(frontierIssue);
      await enqueuePrFixItem(client, {
        repo: "org/repo", pr: 923, lane: "NORMAL", type: "REVIEW_FEEDBACK",
        reason: "r", feedback: "f", evidenceKey: "review:923", issue: 737,
      });
      await markPrFixItem(client, { repo: "org/repo", pr: 923, status: "BLOCKED", note: "human decision" });
      breakIssueLookup();
      const released = await markPrFixItem(client, { repo: "org/repo", pr: 923, status: "QUEUED", expectedGeneration: 1 });
      expect(released?.mutated).toBe(true);
      // Nothing was verified (UNKNOWN), so the hold's lane collapses exactly
      // like the sanctioned requeue fallback — and the hand-out gate refuses
      // a NORMAL consumer on UNKNOWN at issuance, so nothing unverified is
      // ever handed to the shared lane.
      expect(client.items[0].status).toBe("QUEUED");
      expect(client.items[0].lane).toBe("NORMAL");
    });

    it("release on an unreadable parent never demotes a stored ESCALATED lane", async () => {
      client.issueRows.push(frontierIssue);
      await enqueuePrFixItem(client, {
        repo: "org/repo", pr: 924, lane: "NORMAL", type: "REVIEW_FEEDBACK",
        reason: "r", feedback: "f", evidenceKey: "review:924", issue: 737,
      });
      expect(client.items[0].lane).toBe("ESCALATED");
      await markPrFixItem(client, { repo: "org/repo", pr: 924, status: "PARKED", outcome: "no_progress", expectedGeneration: 1 });
      expect(client.items[0].lane).toBe("ESCALATED");
      breakIssueLookup();
      const released = await markPrFixItem(client, { repo: "org/repo", pr: 924, status: "QUEUED", expectedGeneration: 1 });
      expect(released?.mutated).toBe(true);
      expect(client.items[0].status).toBe("QUEUED");
      expect(client.items[0].lane).toBe("ESCALATED");
    });

    it("a refused FIXED released from an operator reclassify re-derives the frontier parent", async () => {
      client.issueRows.push(frontierIssue);
      // Unmoved head → the #940 guard refuses the tombstone and releases a
      // fresh attempt (the same release path as the QUEUED mark).
      githubPrsMocks.fetchPullRequestHeadSha.mockResolvedValueOnce("H1");
      await enqueuePrFixItem(client, {
        repo: "org/repo", pr: 927, lane: "NORMAL", type: "REVIEW_FEEDBACK",
        reason: "r", feedback: "f", evidenceKey: "review:927", issue: 737, headSha: "H1",
      });
      expect(client.items[0].lane).toBe("ESCALATED");
      await markPrFixItem(client, { repo: "org/repo", pr: 927, status: "BLOCKED", note: "human decision" });
      expect(client.items[0].lane).toBe("NEEDS_HUMAN");
      const refused = await markPrFixItem(client, {
        repo: "org/repo", pr: 927, status: "FIXED",
        actorTier: "maintainer", allowStickyReclassify: true,
      });
      expect(mutatedItem(refused).status).toBe("QUEUED");
      expect(mutatedItem(refused).lane).toBe("ESCALATED");
      expect(client.items[0].lane).toBe("ESCALATED");
    });

    it("a fresh-evidence reopen of a reclassified hold re-derives the frontier parent", async () => {
      client.issueRows.push(frontierIssue);
      await enqueuePrFixItem(client, {
        repo: "org/repo", pr: 926, lane: "NORMAL", type: "REVIEW_FEEDBACK",
        reason: "r", feedback: "f", evidenceKey: "review:926", issue: 737,
      });
      expect(client.items[0].lane).toBe("ESCALATED");
      await markPrFixItem(client, { repo: "org/repo", pr: 926, status: "BLOCKED", note: "human decision" });
      expect(client.items[0].lane).toBe("NEEDS_HUMAN");
      // New review evidence lands on the held row after the hold (the
      // #1249 durable ledger aside, the cache path suffices here).
      client.items[0].postDispatchEvidenceKeys = ["review:926b"];
      const reopened = await markPrFixItem(client, {
        repo: "org/repo", pr: 926, status: "FIXED",
        actorTier: "maintainer", allowStickyReclassify: true,
      });
      expect(reopened.mutated).toBe(true);
      expect(client.items[0].status).toBe("QUEUED");
      expect(client.items[0].lane).toBe("ESCALATED");
    });
  });

  describe("enforcePrFixHandoutLaneExclusivity (hand-out gate)", () => {
    // A row misclassified BEFORE the fix: QUEUED, NORMAL lane, but the linked
    // issue is frontier. Create it without provenance, then attach the issue.
    async function makeMisclassifiedRow(pr: number) {
      await enqueuePrFixItem(client, {
        repo: "org/repo", pr, lane: "NORMAL", type: "REVIEW_FEEDBACK",
        reason: "r", feedback: "f", evidenceKey: `review:${pr}`,
      });
      client.items.at(-1)!.issue = 737;
      client.issueRows.push(frontierIssue);
      return client.items.at(-1)!;
    }

    function candidate(row: any) {
      return { id: row.id, repo: row.repo, pr: row.pr, issue: row.issue, generation: row.generation, lane: row.lane };
    }

    it("refuses a misclassified frontier row for the normal lane and corrects the queued row", async () => {
      const row = await makeMisclassifiedRow(911);
      const result = await enforcePrFixHandoutLaneExclusivity(client, candidate(row), "NORMAL");
      expect(result).toEqual({ decision: "refuse", correctedLane: true });
      // Safe correction: lane flips, everything else (generation, hand-out
      // state, evidence) is untouched.
      expect(client.items[0].lane).toBe("ESCALATED");
      expect(client.items[0].generation).toBe(1);
      expect(client.items[0].agentHandouts).toEqual([]);
      expect(client.items[0].handoutReceipts).toEqual([]);
      expect(client.history.at(-1)).toMatchObject({ action: "mark", lane: "ESCALATED", status: "QUEUED" });
      expect(String(client.history.at(-1).note)).toContain("#1503");
    });

    it("leaves a live hand-out exactly as issued (no stolen claim, no second publication authority)", async () => {
      const row = await makeMisclassifiedRow(912);
      row.agentHandouts = ["tok-abc@minimax@1"];
      const result = await enforcePrFixHandoutLaneExclusivity(client, candidate(row), "NORMAL");
      expect(result).toEqual({ decision: "refuse", correctedLane: false });
      expect(client.items[0].lane).toBe("NORMAL");
      expect(client.items[0].agentHandouts).toEqual(["tok-abc@minimax@1"]);
      expect(client.history.some((h) => String(h.note ?? "").includes("#1503"))).toBe(false);
    });

    it("does not disturb a generation already stamped for dispatch (hand-out append pending)", async () => {
      const row = await makeMisclassifiedRow(919);
      // A normal poller that passed the gate on the pre-reclassification read
      // stamps before appending: the stamp pin closes the correction on the
      // generation it is about to hand out.
      row.dispatchedGeneration = 1;
      const result = await enforcePrFixHandoutLaneExclusivity(client, candidate(row), "NORMAL");
      expect(result).toEqual({ decision: "refuse", correctedLane: false });
      expect(client.items.find((i) => i.pr === 919)?.lane).toBe("NORMAL");
    });

    it("the lane pin keeps a concurrently corrected row untouched", async () => {
      const row = await makeMisclassifiedRow(920);
      const staleCandidate = { ...candidate(row), lane: "NORMAL" };
      client.items.find((i) => i.pr === 920)!.lane = "ESCALATED"; // another consumer corrected it first
      const result = await enforcePrFixHandoutLaneExclusivity(client, staleCandidate, "NORMAL");
      expect(result).toEqual({ decision: "refuse", correctedLane: false });
      expect(client.history.some((h) => String(h.note ?? "").includes("Escalation-lane correction"))).toBe(false);
    });

    it("refuses an already-ESCALATED row for the normal lane without touching it", async () => {
      client.issueRows.push(frontierIssue);
      await enqueuePrFixItem(client, {
        repo: "org/repo", pr: 913, lane: "NORMAL", type: "REVIEW_FEEDBACK",
        reason: "r", feedback: "f", evidenceKey: "review:913", issue: 737,
      });
      const row = client.items[0];
      const historyLen = client.history.length;
      const result = await enforcePrFixHandoutLaneExclusivity(client, candidate(row), "NORMAL");
      expect(result).toEqual({ decision: "refuse", correctedLane: false });
      expect(client.history).toHaveLength(historyLen);
    });

    it("serves an ESCALATED row to the escalation lane", async () => {
      client.issueRows.push(frontierIssue);
      await enqueuePrFixItem(client, {
        repo: "org/repo", pr: 914, lane: "NORMAL", type: "REVIEW_FEEDBACK",
        reason: "r", feedback: "f", evidenceKey: "review:914", issue: 737,
      });
      const row = client.items[0];
      const result = await enforcePrFixHandoutLaneExclusivity(client, candidate(row), "ESCALATED");
      expect(result).toEqual({ decision: "eligible", correctedLane: false });
    });

    it("corrects a misclassified row opportunistically for escalation and unfiltered polls", async () => {
      const row = await makeMisclassifiedRow(915);
      const escalated = await enforcePrFixHandoutLaneExclusivity(client, candidate(row), "ESCALATED");
      expect(escalated).toEqual({ decision: "eligible", correctedLane: true });
      expect(client.items[0].lane).toBe("ESCALATED");

      const row2 = await makeMisclassifiedRow(916);
      const unfiltered = await enforcePrFixHandoutLaneExclusivity(client, candidate(row2), undefined);
      expect(unfiltered).toEqual({ decision: "eligible", correctedLane: true });
      // The fake client replaces the row object on update; read the live row.
      expect(client.items.find((i) => i.pr === 916)?.lane).toBe("ESCALATED");
    });

    it("serves ordinary shared work to the normal lane", async () => {
      client.issueRows.push(localIssue);
      await enqueuePrFixItem(client, {
        repo: "org/repo", pr: 917, lane: "NORMAL", type: "REVIEW_FEEDBACK",
        reason: "r", feedback: "f", evidenceKey: "review:917", issue: 100,
      });
      const row = client.items[0];
      const result = await enforcePrFixHandoutLaneExclusivity(client, candidate(row), "NORMAL");
      expect(result).toEqual({ decision: "eligible", correctedLane: false });
      expect(client.items[0].lane).toBe("NORMAL");
    });

    it("refuses the normal lane for a frontier issue discovered after the queue read (concurrent parent change)", async () => {
      // Row enqueued as plain NORMAL (issue row absent at the time), then the
      // issue is (re)classified frontier between the queue read and hand-out.
      await enqueuePrFixItem(client, {
        repo: "org/repo", pr: 918, lane: "NORMAL", type: "CI_FAILURE",
        reason: "r", feedback: "f", evidenceKey: "cr:918", issue: 737,
      });
      client.issueRows.push(frontierIssue);
      const row = client.items[0];
      expect(row.lane).toBe("NORMAL");
      const result = await enforcePrFixHandoutLaneExclusivity(client, candidate(row), "NORMAL");
      expect(result.decision).toBe("refuse");
      expect(client.items[0].lane).toBe("ESCALATED");
    });

    it("refuses the normal lane on an UNVERIFIABLE parent classification without correcting anything", async () => {
      // UNKNOWN (#1503 review): the lookup threw, so nothing was verified —
      // a declared-normal consumer must not be authorized, but there is also
      // nothing to correct (no CAS, no history row).
      const row = await makeMisclassifiedRow(921);
      client.issue.findFirst = async () => {
        throw new Error("db down");
      };
      const result = await enforcePrFixHandoutLaneExclusivity(client, candidate(row), "NORMAL");
      expect(result).toEqual({ decision: "refuse", correctedLane: false });
      expect(client.items[0].lane).toBe("NORMAL");
      expect(client.history.some((h: any) => String(h.note ?? "").includes("#1503"))).toBe(false);
    });

    it("refuses an unverifiable classification for BOTH declared lanes (#1569), unfiltered stays eligible", async () => {
      const row = await makeMisclassifiedRow(922);
      client.issue.findFirst = async () => {
        throw new Error("db down");
      };
      // #1569 widened the #1503 UNKNOWN arm to be symmetric: an unverifiable
      // classification authorizes NEITHER declared lane (neither the shared
      // queue nor the frontier tier). The #1046 unfiltered poll remains
      // unrestricted by contract. None gets a correction CAS.
      expect(await enforcePrFixHandoutLaneExclusivity(client, candidate(row), "ESCALATED"))
        .toEqual({ decision: "refuse", correctedLane: false });
      expect(await enforcePrFixHandoutLaneExclusivity(client, candidate(row), "NORMAL"))
        .toEqual({ decision: "refuse", correctedLane: false });
      expect(await enforcePrFixHandoutLaneExclusivity(client, candidate(row), undefined))
        .toEqual({ decision: "eligible", correctedLane: false });
      expect(client.items[0].lane).toBe("NORMAL");
      expect(client.history.some((h: any) => String(h.note ?? "").includes("#1503"))).toBe(false);
    });
  });

  describe("linkedIssueEscalationClassified (tri-state, #1503 review)", () => {
    it("resolves UNKNOWN when the lookup throws (fail closed, never authorizes the lower lane)", async () => {
      client.issueRows.push(frontierIssue);
      client.issue.findFirst = async () => {
        throw new Error("db down");
      };
      expect(await linkedIssueEscalationClassified(client, "org/repo", 737)).toBe("UNKNOWN");
    });

    it("resolves NOT_ESCALATED for a missing issue row (definitive, not UNKNOWN)", async () => {
      // A pruned/deleted issue row is a definitive read: classification
      // recreates rows via sync, and treating absence as UNKNOWN would strand
      // QUEUED items forever.
      expect(await linkedIssueEscalationClassified(client, "org/repo", 999)).toBe("NOT_ESCALATED");
    });

    it("resolves ESCALATED for a frontier-classified row and NOT_ESCALATED for a normal row", async () => {
      client.issueRows.push(frontierIssue);
      client.issueRows.push(localIssue);
      expect(await linkedIssueEscalationClassified(client, "org/repo", 737)).toBe("ESCALATED");
      expect(await linkedIssueEscalationClassified(client, "org/repo", 100)).toBe("NOT_ESCALATED");
    });

    it("resolves NOT_ESCALATED without a linked issue (definitive: no parent)", async () => {
      expect(await linkedIssueEscalationClassified(client, "org/repo", null)).toBe("NOT_ESCALATED");
      expect(await linkedIssueEscalationClassified(client, "org/repo", undefined)).toBe("NOT_ESCALATED");
      // Even a broken surface stays definitive when there is no parent.
      client.issue.findFirst = async () => {
        throw new Error("db down");
      };
      expect(await linkedIssueEscalationClassified(client, "org/repo", null)).toBe("NOT_ESCALATED");
    });
  });

  describe("enqueue/requeue on an UNKNOWN parent (#1503 review)", () => {
    function breakIssueLookup() {
      client.issue.findFirst = async () => {
        throw new Error("db down");
      };
    }

    it("enqueue keeps the supplied NORMAL lane on an unavailable lookup (no unverified raise)", async () => {
      breakIssueLookup();
      const item = await enqueuePrFixItem(client, {
        repo: "org/repo", pr: 930, lane: "NORMAL", type: "REVIEW_FEEDBACK",
        reason: "r", feedback: "f", evidenceKey: "review:930", issue: 737,
      });
      expect(item.lane).toBe("NORMAL");
      expect(client.history.at(-1)).toMatchObject({ action: "enqueue", lane: "NORMAL" });
    });

    it("enqueue never demotes an already-ESCALATED row on an unavailable lookup", async () => {
      client.issueRows.push(frontierIssue);
      await enqueuePrFixItem(client, {
        repo: "org/repo", pr: 931, lane: "NORMAL", type: "REVIEW_FEEDBACK",
        reason: "r", feedback: "f", evidenceKey: "review:931", issue: 737,
      });
      expect(client.items[0].lane).toBe("ESCALATED");
      breakIssueLookup();
      // The stored-ESCALATED arm still protects the raised row: UNKNOWN keeps
      // the supplied lane, but a NORMAL enqueue must not demote what the
      // earlier verified raise pinned.
      await enqueuePrFixItem(client, {
        repo: "org/repo", pr: 931, lane: "NORMAL", type: "CI_FAILURE",
        reason: "r", feedback: "f", evidenceKey: "cr:931", issue: 737,
      });
      expect(client.items[0].lane).toBe("ESCALATED");
    });

    it("requeue keeps a PARKED NORMAL row at NORMAL on an unreadable parent (no silent demotion, no unverified raise)", async () => {
      await enqueuePrFixItem(client, {
        repo: "org/repo", pr: 932, lane: "NORMAL", type: "REVIEW_FEEDBACK",
        reason: "r", feedback: "f", evidenceKey: "review:932", issue: 737,
      });
      await markPrFixItem(client, { repo: "org/repo", pr: 932, status: "PARKED", outcome: "no_progress", expectedGeneration: 1 });
      expect(client.items[0].status).toBe("PARKED");
      breakIssueLookup();
      const requeued = await requeuePrFixItem(client, { repo: "org/repo", pr: 932, note: "try again" });
      expect(requeued?.status).toBe("QUEUED");
      expect(requeued?.lane).toBe("NORMAL");
    });

    it("requeue keeps an ESCALATED row at ESCALATED on an unreadable parent (no silent demotion)", async () => {
      client.issueRows.push(frontierIssue);
      await enqueuePrFixItem(client, {
        repo: "org/repo", pr: 933, lane: "NORMAL", type: "REVIEW_FEEDBACK",
        reason: "r", feedback: "f", evidenceKey: "review:933", issue: 737,
      });
      // PARKED keeps the ESCALATED lane (only NEEDS_HUMAN replaces it, and a
      // NEEDS_HUMAN requeue deliberately resets to NORMAL unless the parent
      // verifies ESCALATED — pre-#1503 rule, untouched here).
      await markPrFixItem(client, { repo: "org/repo", pr: 933, status: "PARKED", outcome: "no_progress", expectedGeneration: 1 });
      expect(client.items[0].lane).toBe("ESCALATED");
      breakIssueLookup();
      const requeued = await requeuePrFixItem(client, { repo: "org/repo", pr: 933, note: "try again" });
      expect(requeued?.status).toBe("QUEUED");
      expect(requeued?.lane).toBe("ESCALATED");
    });
  });

  describe("withHandoutLaneExclusivityFence (atomic issuance, #1503 review)", () => {
    async function misclassifiedRow(pr: number) {
      await enqueuePrFixItem(client, {
        repo: "org/repo", pr, lane: "NORMAL", type: "REVIEW_FEEDBACK",
        reason: "r", feedback: "f", evidenceKey: `review:${pr}`,
      });
      client.items.at(-1)!.issue = 737;
      return client.items.at(-1)!;
    }

    function candidateOf(row: any) {
      return { id: row.id, repo: row.repo, pr: row.pr, issue: row.issue, generation: row.generation, lane: row.lane };
    }

    it("catches the parent flip between the gate read and the issuance write: no hand-out, correction CAS fired", async () => {
      // Inside ONE fence call there are TWO parent reads: the gate's plain
      // findFirst (still NOT_ESCALATED) and the fence's locked authority read
      // (SELECT ... FOR SHARE — sees the flip that landed in between). The
      // locked verdict refuses the issuance and applies the correction CAS.
      const row = await misclassifiedRow(940);
      const realFindFirst = client.issue.findFirst;
      let findFirstCalls = 0;
      client.issue.findFirst = async (args: any) => {
        findFirstCalls += 1;
        if (findFirstCalls <= 2) return null; // pre-gate + fence gate: parent still local
        return realFindFirst(args);
      };
      let lockedCalls = 0;
      client.issue.findFirstLocked = async () => {
        lockedCalls += 1;
        return { repo: "org/repo", number: 737, currentLane: "frontier" }; // the locked read sees the flip
      };
      const preGate = await enforcePrFixHandoutLaneExclusivity(client, candidateOf(row), "NORMAL");
      expect(preGate).toEqual({ decision: "eligible", correctedLane: false });
      let issued = false;
      const result = await withHandoutLaneExclusivityFence(client, candidateOf(row), "NORMAL", async () => {
        issued = true;
        return "task";
      });
      expect(result).toBeNull();
      expect(issued).toBe(false);
      // The locked authority read ran once, inside the fence transaction.
      expect(lockedCalls).toBe(1);
      expect(client.items[0].lane).toBe("ESCALATED");
      expect(client.history.at(-1)).toMatchObject({ action: "mark", lane: "ESCALATED" });
    });

    it("defers on an UNKNOWN classification inside the fence for a normal request", async () => {
      const row = await misclassifiedRow(941);
      client.issue.findFirst = async () => {
        throw new Error("db down");
      };
      let issued = false;
      const result = await withHandoutLaneExclusivityFence(client, candidateOf(row), "NORMAL", async () => {
        issued = true;
        return "task";
      });
      expect(result).toBeNull();
      expect(issued).toBe(false);
      expect(client.items[0].lane).toBe("NORMAL");
    });

    it("defers when the gate refuses inside the fence (stored ESCALATED vs normal request)", async () => {
      const row = await misclassifiedRow(942);
      row.lane = "ESCALATED";
      let issued = false;
      const result = await withHandoutLaneExclusivityFence(client, candidateOf(row), "NORMAL", async () => {
        issued = true;
        return "task";
      });
      expect(result).toBeNull();
      expect(issued).toBe(false);
    });

    it("defers when the transaction itself fails (serialization failure / aborted transaction)", async () => {
      const row = await misclassifiedRow(943);
      client.issueRows.push(frontierIssue);
      const originalTransaction = client.$transaction;
      client.$transaction = async () => {
        throw new Error("Transaction failed: Transaction was aborted due to a serialization failure");
      };
      let issued = false;
      const result = await withHandoutLaneExclusivityFence(client, candidateOf(row), "NORMAL", async () => {
        issued = true;
        return "task";
      });
      expect(result).toBeNull();
      expect(issued).toBe(false);
      // Nothing was corrected either — the transaction never ran.
      expect(client.items[0].lane).toBe("NORMAL");
      expect(client.history.some((h: any) => String(h.note ?? "").includes("#1503"))).toBe(false);
      client.$transaction = originalTransaction;
    });

    it("issues through the fence when eligible: the hand-out runs ONCE on the transaction client", async () => {
      const row = await misclassifiedRow(944);
      let seenTx: unknown = null;
      let calls = 0;
      const result = await withHandoutLaneExclusivityFence(client, candidateOf(row), "NORMAL", async (tx) => {
        calls += 1;
        seenTx = tx;
        return "task";
      });
      expect(result).toBe("task");
      expect(calls).toBe(1);
      // The callback received the SAME client the transaction handed it (the
      // fake's tx is the client itself; a real Prisma tx is a distinct
      // transaction-scoped surface the callback must write through).
      expect(seenTx).toBe(client);
    });
  });
});

// ─── #1713 review: escalation-lane materialization serialized against the demotion ──
//
// The demotion takes the linked Issue `FOR UPDATE` lock before enumerating and
// transferring the escalation rows. The enqueue and the linked-PR
// materialization must therefore take the SAME Issue row `FOR SHARE` lock and
// re-read the classification under it, so a sibling whose optimistic read still
// saw ESCALATED cannot materialize its ESCALATED row AFTER a concurrent demotion
// already enumerated the existing rows (this one absent) and committed the issue
// back to the default lane — the stranded-sibling state #1713 closes. The fake's
// transaction hands the callback the client itself, so overriding
// `issue.findFirst` (optimistic) vs `issue.findFirstLocked` (locked) models the
// demotion committing between the two reads.
describe("#1713 review: escalation-lane materialization serialized against the demotion", () => {
  let client: ReturnType<typeof makeClient>;
  beforeEach(() => {
    client = makeClient();
  });

  const frontier = { repo: "org/repo", number: 700, currentLane: "frontier" };

  function enqueueSibling(pr: number, over: Partial<Parameters<typeof enqueuePrFixItem>[1]> = {}) {
    return enqueuePrFixItem(client, {
      repo: "org/repo", pr, lane: "NORMAL", type: "REVIEW_FEEDBACK",
      reason: "PR review: CHANGES_REQUESTED", feedback: "fix", evidenceKey: `review:${pr}`, issue: 700,
      ...over,
    });
  }

  it("re-reads the escalation lane under the Issue lock when raising a linked non-REBASE row", async () => {
    client.issueRows.push(frontier);
    let lockedReads = 0;
    (client.issue as any).findFirstLocked = async (repo: string, issue: number) => {
      lockedReads += 1;
      return client.issueRows.find((r) => r.number === issue && r.repo.toLowerCase() === repo.toLowerCase()) ?? null;
    };
    const item = await enqueueSibling(901);
    expect(item.lane).toBe("ESCALATED");
    expect(lockedReads, "the escalation materialization must hold the Issue FOR SHARE lock").toBe(1);
  });

  it("lands a NEW sibling on the default lane when a concurrent demotion committed first (locked NOT_ESCALATED wins over the optimistic ESCALATED)", async () => {
    client.issueRows.push(frontier);
    // Optimistic (pre-transaction) read still sees the issue escalation-
    // classified; by the time the transaction takes the share lock the demotion
    // has committed the issue back to default. The locked read is authoritative.
    (client.issue as any).findFirst = async () => ({ id: "iss-700", labels: ["owner/default-owner"], currentLane: "frontier" });
    (client.issue as any).findFirstLocked = async () => ({ currentLane: "local" });
    const item = await enqueueSibling(902);
    expect(item.lane, "a sibling materialized after the demotion must not strand on the escalation lane").toBe("NORMAL");
  });

  it("keeps the raised lane when the locked read is UNVERIFIABLE (an errored read never launders frontier work to NORMAL)", async () => {
    client.issueRows.push(frontier);
    (client.issue as any).findFirst = async () => ({ id: "iss-700", labels: ["owner/default-owner"], currentLane: "frontier" });
    (client.issue as any).findFirstLocked = async () => {
      throw new Error("connection reset");
    };
    const item = await enqueueSibling(903);
    expect(item.lane).toBe("ESCALATED");
  });

  it("takes no lock for a non-escalation linked enqueue or a mechanical REBASE item", async () => {
    let lockedReads = 0;
    (client.issue as any).findFirstLocked = async () => {
      lockedReads += 1;
      return null;
    };
    client.issueRows.push({ repo: "org/repo", number: 710, currentLane: "local" });
    await enqueuePrFixItem(client, { repo: "org/repo", pr: 904, lane: "NORMAL", type: "REVIEW_FEEDBACK", reason: "r", feedback: "f", evidenceKey: "e:904", issue: 710 });
    client.issueRows.push(frontier);
    await enqueueSibling(905, { type: "REBASE", reason: "Mechanical rebase: PR CONFLICTING against base (#1327)", feedback: "rebase", evidenceKey: "merge_state:org/repo#905" });
    expect(lockedReads, "a NORMAL-materialized or REBASE enqueue must not touch the lock").toBe(0);
  });

  it("createLinkedPrFixItem lands a NEW ESCALATED sibling on the default lane once a concurrent demotion moved the issue (locked NOT_ESCALATED)", async () => {
    client.issueRows.push(frontier);
    (client.issue as any).findFirstLocked = async () => ({ currentLane: "local" });
    const { item } = await createLinkedPrFixItem(client, {
      repo: "org/repo", pr: 21, issue: 700, lane: "ESCALATED",
      reason: "failing_checks", feedback: ["failing_checks"], evidenceKey: "linked-health:700:x",
    });
    expect(item.lane).toBe("NORMAL");
  });

  it("createLinkedPrFixItem keeps the exclusive lane under the lock while the parent is still escalation-classified", async () => {
    client.issueRows.push(frontier);
    const { item } = await createLinkedPrFixItem(client, {
      repo: "org/repo", pr: 22, issue: 700, lane: "ESCALATED",
      reason: "failing_checks", feedback: ["failing_checks"], evidenceKey: "linked-health:700:y",
    });
    expect(item.lane).toBe("ESCALATED");
  });

  // #1713 review (recurrence caller): the scan-failure recurrence in
  // pr-followup-ingestion reads `issue.currentLane` OUTSIDE the queue
  // transaction and hard-supplies `lane = "ESCALATED"`, marked
  // `parentDerivedLane`. Those rows are parent-derived, so the enqueue must
  // take the Issue lock on the SUPPLIED lane (not only when the optimistic read
  // raised it) and let a definitive NOT_ESCALATED locked read lower them —
  // otherwise a demotion that commits between the caller's read and the enqueue
  // strands the sibling. A DELIBERATE (unmarked) ESCALATED — the public enqueue
  // API's shape — carries no parent derivation and is never lowered. The tests
  // below feed `enqueuePrFixItem` the recurrence caller's exact input shape
  // (linked, non-REBASE, `lane: "ESCALATED"` + marker), which the NORMAL-input
  // tests above never exercise.

  it("lowers a parent-derived recurrence ESCALATED when the demotion committed before the optimistic read", async () => {
    // The caller saw frontier and set lane=ESCALATED (marked parent-derived), but
    // the demotion already committed the issue back to default before enqueue's
    // optimistic read. The marker drives the Issue lock even though the optimistic
    // read is already NOT_ESCALATED, and the definitive locked read lowers it.
    // Pre-fix this took NO lock and stranded the supplied ESCALATED.
    (client.issue as any).findFirst = async () => ({ id: "iss-700", labels: ["owner/default-owner"], currentLane: "local" });
    (client.issue as any).findFirstLocked = async () => ({ currentLane: "local" });
    const item = await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 906, lane: "ESCALATED", parentDerivedLane: true, type: "CI_FAILURE",
      reason: "Failing check: scan", feedback: "Recurrence of scan failure filed as #700", evidenceKey: "check_run:906", issue: 700,
    });
    expect(item.lane, "a parent-derived recurrence ESCALATED must not strand after the demotion committed").toBe("NORMAL");
  });

  it("lowers a parent-derived recurrence ESCALATED when the demotion commits between the optimistic and locked reads", async () => {
    client.issueRows.push(frontier);
    // Optimistic read still sees frontier; by the time the transaction takes the
    // share lock the demotion has committed the issue back to default. The locked
    // read is authoritative and must lower the supplied ESCALATED.
    (client.issue as any).findFirst = async () => ({ id: "iss-700", labels: ["owner/default-owner"], currentLane: "frontier" });
    (client.issue as any).findFirstLocked = async () => ({ currentLane: "local" });
    const item = await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 907, lane: "ESCALATED", parentDerivedLane: true, type: "CI_FAILURE",
      reason: "Failing check: scan", feedback: "Recurrence of scan failure filed as #700", evidenceKey: "check_run:907", issue: 700,
    });
    expect(item.lane).toBe("NORMAL");
  });

  it("keeps a parent-derived recurrence ESCALATED while the parent is still escalation-classified", async () => {
    client.issueRows.push(frontier);
    const item = await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 908, lane: "ESCALATED", parentDerivedLane: true, type: "CI_FAILURE",
      reason: "Failing check: scan", feedback: "Recurrence of scan failure filed as #700", evidenceKey: "check_run:908", issue: 700,
    });
    expect(item.lane).toBe("ESCALATED");
  });

  it("keeps a parent-derived recurrence ESCALATED when the locked read is UNVERIFIABLE (UNKNOWN never launders)", async () => {
    client.issueRows.push(frontier);
    (client.issue as any).findFirst = async () => ({ id: "iss-700", labels: ["owner/default-owner"], currentLane: "frontier" });
    (client.issue as any).findFirstLocked = async () => {
      throw new Error("connection reset");
    };
    const item = await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 909, lane: "ESCALATED", parentDerivedLane: true, type: "CI_FAILURE",
      reason: "Failing check: scan", feedback: "Recurrence of scan failure filed as #700", evidenceKey: "check_run:909", issue: 700,
    });
    expect(item.lane).toBe("ESCALATED");
  });

  it("never lowers an UNLINKED deliberate ESCALATED (no parent classification to mirror)", async () => {
    const item = await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 910, lane: "ESCALATED", type: "CI_FAILURE",
      reason: "Failing check: scan", feedback: "f", evidenceKey: "check_run:910",
    });
    expect(item.lane).toBe("ESCALATED");
  });

  it("never lowers a LINKED deliberate (unmarked) ESCALATED even when the parent is default — the public API's shape", async () => {
    // The distinction the review asked for: the SAME linked+ESCALATED+default-parent
    // input that test 906 lowers BECAUSE it is marked parent-derived stays put when
    // unmarked. A deliberate operator/API escalation carries no parent derivation to
    // re-verify, so a local parent must not demote it.
    (client.issue as any).findFirst = async () => ({ id: "iss-700", labels: ["owner/default-owner"], currentLane: "local" });
    (client.issue as any).findFirstLocked = async () => ({ currentLane: "local" });
    const item = await enqueuePrFixItem(client, {
      repo: "org/repo", pr: 911, lane: "ESCALATED", type: "CI_FAILURE",
      reason: "Operator escalation", feedback: "deliberate", evidenceKey: "op:911", issue: 700,
    });
    expect(item.lane).toBe("ESCALATED");
  });
});
