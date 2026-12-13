import { describe, expect, it, vi, beforeEach } from "vitest";
import { render, screen, waitFor, fireEvent, act } from "@testing-library/react";
import PrFixQueuePage from "./page";

const { mockAuthedFetch } = vi.hoisted(() => ({
  mockAuthedFetch: vi.fn(),
}));

vi.mock("@/lib/client-auth", () => ({
  authedFetch: mockAuthedFetch,
}));

// #1849: the API's refusal for releasing a handed-out generation without
// `confirmWriterDead`, verbatim from `requeuePrFixItem` (#1840 branch), plus
// the structured hand-out snapshot fingerprint the refusal names (#1849 review).
const WRITER_DEATH_REFUSAL =
  "Cannot requeue: generation 7 was handed out held by agent/alpha; releasing a handed-out generation requires explicit confirmation that its writer is dead — send confirmWriterDead: true";
const REFUSAL_SNAPSHOT = "0123456789abcdef".repeat(4);
const ROTATED_SNAPSHOT = "fedcba9876543210".repeat(4);
const STALE_SNAPSHOT_REFUSAL =
  "Cannot requeue: the item's hand-out changed since the confirmation prompt named it; confirm the current holders again to release generation 7";

describe("PR Fix Queue page", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("shows blocked and queued sections with data", async () => {
    mockAuthedFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => [
        { id: "1", repo: "org/repo", pr: 42, status: "BLOCKED", lane: "NEEDS_HUMAN", reason: "merge conflict", title: "Fix auth", url: "https://github.com/org/repo/pull/42", queuedAt: "2026-01-01T00:00:00Z" },
        { id: "2", repo: "org/repo", pr: 43, status: "QUEUED", lane: "NORMAL", reason: "ci failure", title: null, url: null, queuedAt: "2026-01-02T00:00:00Z" },
      ],
    });

    render(<PrFixQueuePage />);

    await waitFor(() => {
      expect(screen.getByText(/Blocked — needs human/i)).toBeInTheDocument();
    });

    expect(screen.getByText("Fix auth")).toBeInTheDocument();
    expect(screen.getByText("merge conflict")).toBeInTheDocument();
    expect(screen.getByText(/org\/repo#43/)).toBeInTheDocument();
    expect(screen.getByText(/ci failure/)).toBeInTheDocument();
  });

  it("shows external waits as read-only with their note and retry deadline", async () => {
    const retryAt = "2026-01-03T12:00:00Z";
    mockAuthedFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => [
        { id: "wait-1", repo: "org/repo", pr: 44, status: "WAITING_EXTERNAL", lane: "NORMAL", reason: "CI prerequisite", latestNote: "missing prerequisite: X", retryAt, title: "Wait for CI", url: null, queuedAt: "2026-01-02T00:00:00Z" },
      ],
    });
    render(<PrFixQueuePage />);
    await waitFor(() => expect(screen.getByText(/Waiting on external prerequisite/i)).toBeInTheDocument());
    expect(screen.getByText("missing prerequisite: X")).toBeInTheDocument();
    expect(screen.getByText(new Date(retryAt).toLocaleString())).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /requeue/i })).not.toBeInTheDocument();
  });

  it("shows a queued row with an ambiguous claimant as blocked-with-reason (#1623)", async () => {
    mockAuthedFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => [
        { id: "1", repo: "org/repo", pr: 50, status: "QUEUED", lane: "NORMAL", reason: "ci failure", title: null, url: null, queuedAt: "2026-01-01T00:00:00Z", claimant: null, claimantAmbiguous: true },
        { id: "2", repo: "org/repo", pr: 51, status: "QUEUED", lane: "NORMAL", reason: "review feedback", title: null, url: null, queuedAt: "2026-01-02T00:00:00Z", claimantAmbiguous: false },
      ],
    });

    render(<PrFixQueuePage />);

    await waitFor(() => {
      expect(screen.getByText("claimant ambiguous")).toBeInTheDocument();
    });
    // Only the ambiguous row is flagged; an ordinary queued row is not.
    expect(screen.getAllByText("claimant ambiguous")).toHaveLength(1);
  });

  it("shows empty state when no items", async () => {
    mockAuthedFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => [],
    });

    render(<PrFixQueuePage />);

    await waitFor(() => {
      expect(screen.getByText(/No blocked items/i)).toBeInTheDocument();
    });
    expect(screen.getByText(/No queued items/i)).toBeInTheDocument();
  });

  it("shows error on failed fetch", async () => {
    mockAuthedFetch.mockResolvedValueOnce({
      ok: false,
      json: async () => ({ error: "Unauthorized" }),
    });

    render(<PrFixQueuePage />);

    await waitFor(() => {
      expect(screen.getByText("Unauthorized")).toBeInTheDocument();
    });
  });

  it("uses fallback title when title is null", async () => {
    mockAuthedFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => [
        { id: "1", repo: "org/repo", pr: 99, status: "BLOCKED", lane: "NEEDS_HUMAN", reason: "test", title: null, url: null, queuedAt: "2026-01-01T00:00:00Z" },
      ],
    });

    render(<PrFixQueuePage />);

    await waitFor(() => {
      expect(screen.getByText(/org\/repo#99/)).toBeInTheDocument();
    });
  });

  describe("confirmWriterDead two-step requeue (#1849)", () => {
    const item = {
      id: "1", repo: "org/repo", pr: 42, status: "BLOCKED", lane: "NEEDS_HUMAN",
      reason: "merge conflict", title: "Fix auth", url: null, queuedAt: "2026-01-01T00:00:00Z",
    };

    function mockFlow(requeueResponses: Array<{ ok: boolean; error?: string; confirmSnapshot?: string }>) {
      const requeueBodies: Array<Record<string, unknown>> = [];
      mockAuthedFetch.mockImplementation(async (url: string, init?: { body?: string }) => {
        if (url.startsWith("/api/pr-fix-queue/queued")) return { ok: true, json: async () => [item] };
        if (url.startsWith("/api/github/prs/")) return { ok: true, json: async () => ({ state: "open" }) };
        requeueBodies.push(JSON.parse(init?.body ?? "{}"));
        const response = requeueResponses[requeueBodies.length - 1] ?? { ok: true };
        return {
          ok: response.ok,
          json: async () => (response.error ? { error: response.error, ...(response.confirmSnapshot ? { confirmSnapshot: response.confirmSnapshot } : {}) } : { item }),
        };
      });
      return requeueBodies;
    }

    it("prompts with the verbatim refusal and retries once with confirmWriterDead and the echoed snapshot on confirm", async () => {
      const requeueBodies = mockFlow([
        { ok: false, error: WRITER_DEATH_REFUSAL, confirmSnapshot: REFUSAL_SNAPSHOT },
        { ok: true },
      ]);

      render(<PrFixQueuePage />);
      await waitFor(() => expect(screen.getByText("Fix auth")).toBeInTheDocument());

      fireEvent.click(screen.getByRole("button", { name: "Requeue" }));

      await waitFor(() => expect(screen.getByText(WRITER_DEATH_REFUSAL)).toBeInTheDocument());
      expect(screen.getByText(/Requeue needs confirmation/i)).toBeInTheDocument();
      // The page waits for the operator; no retry fires on its own.
      expect(requeueBodies).toHaveLength(1);
      expect(requeueBodies[0]).not.toHaveProperty("confirmWriterDead");

      fireEvent.click(screen.getByRole("button", { name: /confirm writer is dead/i }));

      await waitFor(() => expect(requeueBodies).toHaveLength(2));
      expect(requeueBodies[1].confirmWriterDead).toBe(true);
      // #1849 review: the confirm retry echoes the refusal's snapshot fingerprint
      // so the server can prove the hand-out did not rotate under the prompt.
      expect(requeueBodies[1].snapshotToken).toBe(REFUSAL_SNAPSHOT);
      expect(requeueBodies[1].repo).toBe("org/repo");
      expect(requeueBodies[1].pr).toBe(42);
      // #1849 review: the distinct note separates the confirmed release in the queue history.
      expect(requeueBodies[0].note).toBe("requeue from queue page");
      expect(requeueBodies[1].note).toBe("writer-death confirmed release from queue page");
      await waitFor(() => expect(screen.queryByText(WRITER_DEATH_REFUSAL)).not.toBeInTheDocument());
    });

    it("re-prompts with the fresh snapshot when the confirmed retry reports a stale-snapshot mismatch", async () => {
      // #1849 review: the hand-out rotated between the refusal and the confirm
      // click. The server refuses the stale token and names a fresh snapshot;
      // the page must re-park the prompt (never release on the old one) and the
      // next confirm must echo the FRESH token.
      const requeueBodies = mockFlow([
        { ok: false, error: WRITER_DEATH_REFUSAL, confirmSnapshot: REFUSAL_SNAPSHOT },
        { ok: false, error: STALE_SNAPSHOT_REFUSAL, confirmSnapshot: ROTATED_SNAPSHOT },
        { ok: true },
      ]);

      render(<PrFixQueuePage />);
      await waitFor(() => expect(screen.getByText("Fix auth")).toBeInTheDocument());

      fireEvent.click(screen.getByRole("button", { name: "Requeue" }));
      await waitFor(() => expect(screen.getByText(WRITER_DEATH_REFUSAL)).toBeInTheDocument());

      fireEvent.click(screen.getByRole("button", { name: /confirm writer is dead/i }));

      // The mismatch refusal re-parks the prompt with its own message and the
      // fresh snapshot — no release happened on the stale token.
      await waitFor(() => expect(screen.getByText(STALE_SNAPSHOT_REFUSAL)).toBeInTheDocument());
      expect(requeueBodies).toHaveLength(2);
      expect(requeueBodies[1].snapshotToken).toBe(REFUSAL_SNAPSHOT);

      fireEvent.click(screen.getByRole("button", { name: /confirm writer is dead/i }));

      await waitFor(() => expect(requeueBodies).toHaveLength(3));
      expect(requeueBodies[2].confirmWriterDead).toBe(true);
      expect(requeueBodies[2].snapshotToken).toBe(ROTATED_SNAPSHOT);
    });

    it("drops a second confirm activation while the confirmed release is in flight", async () => {
      const requeueBodies: Array<Record<string, unknown>> = [];
      let releaseRetry: () => void = () => {};
      const retryInFlight = new Promise<void>((resolve) => { releaseRetry = resolve; });
      mockAuthedFetch.mockImplementation(async (url: string, init?: { body?: string }) => {
        if (url.startsWith("/api/pr-fix-queue/queued")) return { ok: true, json: async () => [item] };
        if (url.startsWith("/api/github/prs/")) return { ok: true, json: async () => ({ state: "open" }) };
        requeueBodies.push(JSON.parse(init?.body ?? "{}"));
        if (requeueBodies.length === 1) {
          return { ok: false, json: async () => ({ error: WRITER_DEATH_REFUSAL, confirmSnapshot: REFUSAL_SNAPSHOT }) };
        }
        await retryInFlight;
        return { ok: true, json: async () => ({ item }) };
      });

      render(<PrFixQueuePage />);
      await waitFor(() => expect(screen.getByText("Fix auth")).toBeInTheDocument());

      fireEvent.click(screen.getByRole("button", { name: "Requeue" }));
      await waitFor(() => expect(screen.getByText(WRITER_DEATH_REFUSAL)).toBeInTheDocument());

      // Both activations land in the same tick, before React can unmount the
      // prompt: the synchronous in-flight guard must drop the second call.
      const confirmButton = screen.getByRole("button", { name: /confirm writer is dead/i });
      act(() => {
        fireEvent.click(confirmButton);
        fireEvent.click(confirmButton);
      });

      await waitFor(() => expect(requeueBodies).toHaveLength(2));
      expect(requeueBodies.filter((body) => body.confirmWriterDead === true)).toHaveLength(1);

      releaseRetry();
      const requeueButton = await waitFor(() => {
        const button = screen.getByRole("button", { name: "Requeue" });
        expect(button).toBeEnabled();
        return button;
      });
      // The guard releases the key once the retry settles: a later requeue still works.
      fireEvent.click(requeueButton);
      await waitFor(() => expect(requeueBodies).toHaveLength(3));
      expect(requeueBodies[2]).not.toHaveProperty("confirmWriterDead");
    });

    it("cancel dismisses the prompt without a second attempt", async () => {
      const requeueBodies = mockFlow([{ ok: false, error: WRITER_DEATH_REFUSAL, confirmSnapshot: REFUSAL_SNAPSHOT }]);

      render(<PrFixQueuePage />);
      await waitFor(() => expect(screen.getByText("Fix auth")).toBeInTheDocument());

      fireEvent.click(screen.getByRole("button", { name: "Requeue" }));
      await waitFor(() => expect(screen.getByText(WRITER_DEATH_REFUSAL)).toBeInTheDocument());

      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

      await waitFor(() => expect(screen.queryByText(WRITER_DEATH_REFUSAL)).not.toBeInTheDocument());
      expect(requeueBodies).toHaveLength(1);
    });

    it("shows the error banner, not a second prompt, when the confirmed retry is refused again", async () => {
      const liveWriterRefusal =
        "Cannot requeue: generation 7 has a live writer (run 42); releasing now would fence that worker's report out as a stale generation";
      const requeueBodies = mockFlow([
        { ok: false, error: WRITER_DEATH_REFUSAL, confirmSnapshot: REFUSAL_SNAPSHOT },
        { ok: false, error: liveWriterRefusal },
      ]);

      render(<PrFixQueuePage />);
      await waitFor(() => expect(screen.getByText("Fix auth")).toBeInTheDocument());

      fireEvent.click(screen.getByRole("button", { name: "Requeue" }));
      await waitFor(() => expect(screen.getByText(WRITER_DEATH_REFUSAL)).toBeInTheDocument());
      fireEvent.click(screen.getByRole("button", { name: /confirm writer is dead/i }));

      await waitFor(() =>
        expect(screen.getByText(/Requeue failed: Cannot requeue: generation 7 has a live writer/)).toBeInTheDocument(),
      );
      expect(screen.queryByText(/Requeue needs confirmation/i)).not.toBeInTheDocument();
      expect(requeueBodies).toHaveLength(2);
    });

    it("keeps ordinary requeue refusals as a plain error banner with no prompt", async () => {
      const requeueBodies = mockFlow([{ ok: false, error: "Cannot requeue: upstream PR is merged or closed" }]);

      render(<PrFixQueuePage />);
      await waitFor(() => expect(screen.getByText("Fix auth")).toBeInTheDocument());

      fireEvent.click(screen.getByRole("button", { name: "Requeue" }));

      await waitFor(() =>
        expect(screen.getByText(/Requeue failed: Cannot requeue: upstream PR is merged or closed/)).toBeInTheDocument(),
      );
      expect(screen.queryByText(/Requeue needs confirmation/i)).not.toBeInTheDocument();
      expect(requeueBodies).toHaveLength(1);
    });

    it("keys the prompt on the structured confirmSnapshot field, not the refusal prose", async () => {
      // #1849 review: the prompt triggers on the API's structured
      // `confirmSnapshot` field, so any reword of the refusal sentence keeps
      // the flow intact. A refusal that names `confirmWriterDead` in prose but
      // carries no structured snapshot degrades to the plain error banner —
      // the client never releases without the server's snapshot contract.
      const rewordedRefusal =
        "Cannot requeue: generation 7 is held by agent/alpha; send confirmWriterDead=true to release it";
      const requeueBodies = mockFlow([{ ok: false, error: rewordedRefusal, confirmSnapshot: REFUSAL_SNAPSHOT }, { ok: true }]);

      render(<PrFixQueuePage />);
      await waitFor(() => expect(screen.getByText("Fix auth")).toBeInTheDocument());

      fireEvent.click(screen.getByRole("button", { name: "Requeue" }));

      await waitFor(() => expect(screen.getByText(rewordedRefusal)).toBeInTheDocument());
      expect(screen.getByText(/Requeue needs confirmation/i)).toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: /confirm writer is dead/i }));
      await waitFor(() => expect(requeueBodies).toHaveLength(2));
      expect(requeueBodies[1].confirmWriterDead).toBe(true);
      expect(requeueBodies[1].snapshotToken).toBe(REFUSAL_SNAPSHOT);
    });

    it("degrades to the plain error banner when the refusal carries no structured snapshot", async () => {
      // #1849 review: without the `confirmSnapshot` field there is no snapshot
      // to echo, so the flow must not offer a confirm path — the verbatim
      // refusal stays visible as a banner and the operator can act via the API.
      const proseOnlyRefusal =
        "Cannot requeue: generation 7 is held by agent/alpha; send confirmWriterDead=true to release it";
      const requeueBodies = mockFlow([{ ok: false, error: proseOnlyRefusal }]);

      render(<PrFixQueuePage />);
      await waitFor(() => expect(screen.getByText("Fix auth")).toBeInTheDocument());

      fireEvent.click(screen.getByRole("button", { name: "Requeue" }));

      await waitFor(() =>
        expect(screen.getByText(/Requeue failed: Cannot requeue: generation 7 is held by agent\/alpha/)).toBeInTheDocument(),
      );
      expect(screen.queryByText(/Requeue needs confirmation/i)).not.toBeInTheDocument();
      expect(requeueBodies).toHaveLength(1);
    });
  });

  describe("QUEUED handed-out row Requeue affordance (#1849 review)", () => {
    const handedOutQueued = {
      id: "q1", repo: "org/repo", pr: 60, status: "QUEUED", lane: "NORMAL",
      reason: "ci failure", title: "Queued fix", url: null, queuedAt: "2026-01-01T00:00:00Z",
      generation: 7, dispatchedGeneration: 7,
    };
    const neverHandedOutQueued = { ...handedOutQueued, id: "q2", pr: 61, title: "Fresh queue", dispatchedGeneration: null };
    const staleStampQueued = { ...handedOutQueued, id: "q3", pr: 62, title: "Stale stamp", generation: 8, dispatchedGeneration: 7 };

    it("offers Requeue only on QUEUED rows stamped at the current generation", async () => {
      mockAuthedFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => [handedOutQueued, neverHandedOutQueued, staleStampQueued],
      });

      render(<PrFixQueuePage />);
      await waitFor(() => expect(screen.getByText("Queued fix")).toBeInTheDocument());

      expect(screen.getAllByRole("button", { name: "Requeue" })).toHaveLength(1);
    });

    it("reaches the writer-death prompt from the QUEUED row and retries with a distinct note", async () => {
      const requeueBodies: Array<Record<string, unknown>> = [];
      mockAuthedFetch.mockImplementation(async (url: string, init?: { body?: string }) => {
        if (url.startsWith("/api/pr-fix-queue/queued")) return { ok: true, json: async () => [handedOutQueued] };
        if (url.startsWith("/api/github/prs/")) return { ok: true, json: async () => ({ state: "open" }) };
        requeueBodies.push(JSON.parse(init?.body ?? "{}"));
        return requeueBodies.length === 1
          ? { ok: false, json: async () => ({ error: WRITER_DEATH_REFUSAL, confirmSnapshot: REFUSAL_SNAPSHOT }) }
          : { ok: true, json: async () => ({ item: handedOutQueued }) };
      });

      render(<PrFixQueuePage />);
      await waitFor(() => expect(screen.getByText("Queued fix")).toBeInTheDocument());

      fireEvent.click(screen.getByRole("button", { name: "Requeue" }));
      await waitFor(() => expect(screen.getByText(WRITER_DEATH_REFUSAL)).toBeInTheDocument());

      fireEvent.click(screen.getByRole("button", { name: /confirm writer is dead/i }));

      await waitFor(() => expect(requeueBodies).toHaveLength(2));
      expect(requeueBodies[1].confirmWriterDead).toBe(true);
      expect(requeueBodies[1].snapshotToken).toBe(REFUSAL_SNAPSHOT);
      expect(requeueBodies[1].note).toBe("writer-death confirmed release from queue page");
    });
  });

  describe("per-key in-flight requeue state (#1849 review)", () => {
    const rowA = {
      id: "a", repo: "org/repo", pr: 70, status: "BLOCKED", lane: "NEEDS_HUMAN",
      reason: "conflict a", title: "Fix A", url: null, queuedAt: "2026-01-01T00:00:00Z",
    };
    const rowB = { ...rowA, id: "b", pr: 71, reason: "conflict b", title: "Fix B" };

    it("keeps each row's Requeueing state while a different row's requeue is in flight", async () => {
      let releaseA: () => void = () => {};
      let releaseB: () => void = () => {};
      const gateA = new Promise<void>((resolve) => { releaseA = resolve; });
      const gateB = new Promise<void>((resolve) => { releaseB = resolve; });
      mockAuthedFetch.mockImplementation(async (url: string, init?: { body?: string }) => {
        if (url.startsWith("/api/pr-fix-queue/queued")) return { ok: true, json: async () => [rowA, rowB] };
        if (url.startsWith("/api/github/prs/")) return { ok: true, json: async () => ({ state: "open" }) };
        const body = JSON.parse(init?.body ?? "{}");
        if (body.pr === 70) await gateA;
        if (body.pr === 71) await gateB;
        return { ok: true, json: async () => ({}) };
      });

      render(<PrFixQueuePage />);
      await waitFor(() => expect(screen.getByText("Fix A")).toBeInTheDocument());

      const buttons = screen.getAllByRole("button", { name: "Requeue" });
      fireEvent.click(buttons[0]);
      fireEvent.click(buttons[1]);

      // Both rows show their own in-flight state; neither completion can clear
      // the other because the state is keyed per row.
      expect(await screen.findAllByText("Requeueing…")).toHaveLength(2);
      expect(buttons[0]).toBeDisabled();
      expect(buttons[1]).toBeDisabled();

      releaseA();
      await waitFor(() => {
        expect(screen.getAllByText("Requeueing…")).toHaveLength(1);
        const [aButton, bButton] = screen.getAllByRole("button", { name: /requeue/i });
        expect(aButton).toBeEnabled();
        expect(bButton).toBeDisabled();
      });

      releaseB();
      await waitFor(() => expect(screen.queryByText("Requeueing…")).not.toBeInTheDocument());
    });
  });

  describe("per-row writer-death confirmation state (#1849 review)", () => {
    const rowA = {
      id: "a", repo: "org/repo", pr: 70, status: "BLOCKED", lane: "NEEDS_HUMAN",
      reason: "conflict a", title: "Fix A", url: null, queuedAt: "2026-01-01T00:00:00Z",
    };
    const rowB = { ...rowA, id: "b", pr: 71, reason: "conflict b", title: "Fix B" };

    it("keeps one row's pending confirmation while another row's requeue runs", async () => {
      const requeueBodies: Array<Record<string, unknown>> = [];
      mockAuthedFetch.mockImplementation(async (url: string, init?: { body?: string }) => {
        if (url.startsWith("/api/pr-fix-queue/queued")) return { ok: true, json: async () => [rowA, rowB] };
        if (url.startsWith("/api/github/prs/")) return { ok: true, json: async () => ({ state: "open" }) };
        const body = JSON.parse(init?.body ?? "{}");
        requeueBodies.push(body);
        if (body.pr === 70 && requeueBodies.length === 1) {
          return { ok: false, json: async () => ({ error: WRITER_DEATH_REFUSAL, confirmSnapshot: REFUSAL_SNAPSHOT }) };
        }
        if (body.pr === 71) {
          return { ok: false, json: async () => ({ error: "Cannot requeue: upstream PR is merged or closed" }) };
        }
        return { ok: true, json: async () => ({ item: rowA }) };
      });

      render(<PrFixQueuePage />);
      await waitFor(() => expect(screen.getByText("Fix A")).toBeInTheDocument());

      // Row A hits the writer-death refusal and parks a pending confirmation.
      fireEvent.click(screen.getAllByRole("button", { name: "Requeue" })[0]);
      await waitFor(() => expect(screen.getByText(/Requeue needs confirmation/i)).toBeInTheDocument());

      // Row B requeues concurrently and fails with an ordinary refusal.
      fireEvent.click(screen.getAllByRole("button", { name: "Requeue" })[1]);
      await waitFor(() =>
        expect(screen.getByText(/Requeue failed: Cannot requeue: upstream PR is merged or closed/)).toBeInTheDocument(),
      );

      // Row A's pending confirmation survived row B's requeue.
      expect(screen.getByText(/Requeue needs confirmation/i)).toBeInTheDocument();
      expect(screen.getByText(/org\/repo#70/)).toBeInTheDocument();
      expect(requeueBodies).toHaveLength(2);
      expect(requeueBodies[1]).not.toHaveProperty("confirmWriterDead");

      // Confirming row A still releases only row A, with row A's own snapshot.
      fireEvent.click(screen.getByRole("button", { name: /confirm writer is dead/i }));
      await waitFor(() => expect(requeueBodies).toHaveLength(3));
      expect(requeueBodies[2].confirmWriterDead).toBe(true);
      expect(requeueBodies[2].snapshotToken).toBe(REFUSAL_SNAPSHOT);
      expect(requeueBodies[2].pr).toBe(70);
    });
  });

  describe("per-row requeue error banners (#1849 review)", () => {
    const rowA = {
      id: "a", repo: "org/repo", pr: 80, status: "BLOCKED", lane: "NEEDS_HUMAN",
      reason: "conflict a", title: "Fix A", url: null, queuedAt: "2026-01-01T00:00:00Z",
    };
    const rowB = { ...rowA, id: "b", pr: 81, reason: "conflict b", title: "Fix B" };

    it("keeps each row's refusal banner separate and clears only the retried row's", async () => {
      const requeueCalls: number[] = [];
      mockAuthedFetch.mockImplementation(async (url: string, init?: { body?: string }) => {
        if (url.startsWith("/api/pr-fix-queue/queued")) return { ok: true, json: async () => [rowA, rowB] };
        if (url.startsWith("/api/github/prs/")) return { ok: true, json: async () => ({ state: "open" }) };
        const body = JSON.parse(init?.body ?? "{}");
        requeueCalls.push(body.pr);
        if (body.pr === 80) {
          return { ok: false, json: async () => ({ error: "Cannot requeue: generation 8 has a live writer (run 42)" }) };
        }
        return requeueCalls.filter((pr) => pr === 81).length === 1
          ? { ok: false, json: async () => ({ error: "Cannot requeue: upstream PR is merged or closed" }) }
          : { ok: true, json: async () => ({ item: rowB }) };
      });

      render(<PrFixQueuePage />);
      await waitFor(() => expect(screen.getByText("Fix A")).toBeInTheDocument());

      // Row A's refusal banner names its own row.
      fireEvent.click(screen.getAllByRole("button", { name: "Requeue" })[0]);
      await waitFor(() =>
        expect(screen.getByText(/Requeue failed: Cannot requeue: generation 8 has a live writer/)).toBeInTheDocument(),
      );
      expect(screen.getByText("org/repo#80")).toBeInTheDocument();

      // Row B's refusal adds its own banner without overwriting row A's message.
      fireEvent.click(screen.getAllByRole("button", { name: "Requeue" })[1]);
      await waitFor(() =>
        expect(screen.getByText(/Requeue failed: Cannot requeue: upstream PR is merged or closed/)).toBeInTheDocument(),
      );
      expect(screen.getByText(/Requeue failed: Cannot requeue: generation 8 has a live writer/)).toBeInTheDocument();
      expect(screen.getByText("org/repo#81")).toBeInTheDocument();

      // Retrying row B (now accepted) clears only row B's banner.
      fireEvent.click(screen.getAllByRole("button", { name: "Requeue" })[1]);
      await waitFor(() =>
        expect(screen.queryByText(/Requeue failed: Cannot requeue: upstream PR is merged or closed/)).not.toBeInTheDocument(),
      );
      expect(screen.getByText(/Requeue failed: Cannot requeue: generation 8 has a live writer/)).toBeInTheDocument();
      expect(screen.getByText("org/repo#80")).toBeInTheDocument();

      // Dismiss drops exactly the banner it belongs to.
      fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
      await waitFor(() =>
        expect(screen.queryByText(/Requeue failed: Cannot requeue: generation 8 has a live writer/)).not.toBeInTheDocument(),
      );
      expect(requeueCalls).toEqual([80, 81, 81]);
    });
  });
});
