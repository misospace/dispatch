import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

vi.mock("@/lib/client-auth", () => ({
  authedFetch: vi.fn(),
}));

import { NeedsAttentionClient } from "./needs-attention-client";
import { authedFetch } from "@/lib/client-auth";
import type { NeedsAttentionSnapshot } from "@/lib/needs-attention";

const snapshot = (items: NeedsAttentionSnapshot["items"]) =>
  ({
    ok: true,
    json: async () => ({ now: "2026-11-04T12:00:00.000Z", items }),
  }) as unknown as Response;

const humanDecisionItem = {
  id: "human_decision:pfix1",
  category: "human_decision" as const,
  title: "Fix the thing",
  repo: "org/repo",
  issueNumber: 42,
  prNumber: 7,
  url: "https://github.com/org/repo/pull/7",
  reason: "worker escalated a decision an operator must make",
  decision: { question: "Keep or revert?", options: ["keep", "revert"], evidence: "ci log" },
  ageStartedAt: "2026-11-04T10:00:00.000Z",
  urgency: 1,
};

const reviewReadyItem = {
  id: "review_ready:exec1",
  category: "review_ready" as const,
  title: "alpha finished work awaiting review",
  repo: "org/repo",
  issueNumber: null,
  prNumber: 9,
  url: "https://github.com/org/repo/pull/9",
  reason: "agent work is complete and awaiting operator review",
  decision: null,
  ageStartedAt: "2026-11-04T09:00:00.000Z",
  urgency: 3,
};

const unownedEscalationItem = {
  id: "unowned_escalation:prfix9",
  category: "unowned_escalation" as const,
  title: "Escalated work held by an unowned PR-fix row",
  repo: "org/repo",
  issueNumber: 42,
  prNumber: null,
  url: "https://github.com/org/repo/issues/42",
  reason: "escalation demotion deferred: the PR-fix row for org/repo#7 has no claimant",
  decision: null,
  ageStartedAt: "2026-11-04T11:00:00.000Z",
  urgency: 2,
  unownedEscalation: {
    repo: "org/repo",
    pr: 7,
    ownershipRepair: [
      "Give the linked issue a dispatchable owner: label it with exactly one agent/<worker> label that names a declared PR-fix worker, or let a live lease on the issue name its holder.",
      "Stamping or transferring a claimant makes the row dispatchable, but it does not demote the issue: #1713 refuses to move a row with an operator-owned claimant.",
    ],
    laneDemotion: [
      "The issue stays escalation-classified until the demotion lands.",
      "The demotion lands on the next settled PR follow-up, once the row's claimant resolves to a dispatchable worker. The item then disappears.",
    ],
  },
};

beforeEach(() => {
  vi.mocked(authedFetch).mockReset();
});

describe("NeedsAttentionClient", () => {
  it("renders nothing-needs-attention empty state", async () => {
    vi.mocked(authedFetch).mockResolvedValue(snapshot([]));
    render(<NeedsAttentionClient />);
    await waitFor(() => expect(screen.getByText("Nothing needs attention.")).toBeTruthy());
    expect(
      screen.getByText(/Healthy, queued, and transient retry work is intentionally not listed/i),
    ).toBeTruthy();
  });

  it("renders urgency-ordered groups with identity, reason, decision payload and links", async () => {
    vi.mocked(authedFetch).mockResolvedValue(snapshot([reviewReadyItem, humanDecisionItem]));
    render(<NeedsAttentionClient />);

    await waitFor(() => expect(screen.getByText("Human decision")).toBeTruthy());
    const headings = screen.getAllByRole("heading").map((h) => h.textContent ?? "");
    const humanIdx = headings.findIndex((t) => t.startsWith("Human decision"));
    const reviewIdx = headings.findIndex((t) => t.startsWith("Review ready"));
    expect(humanIdx).toBeGreaterThanOrEqual(0);
    expect(reviewIdx).toBeGreaterThan(humanIdx);

    expect(screen.getByText("Fix the thing")).toBeTruthy();
    expect(screen.getByText("org/repo#7")).toBeTruthy();
    expect(screen.getByText(/worker escalated a decision/)).toBeTruthy();
    expect(screen.getByText(/Keep or revert\?/)).toBeTruthy();
    expect(screen.getByText("keep")).toBeTruthy();
    expect(screen.getByText("revert")).toBeTruthy();
    expect(screen.getByText("Evidence: ci log")).toBeTruthy();

    const links = screen.getAllByRole("link", { name: /open org\/repo/i });
    expect(links).toHaveLength(2);
    expect(links[0].getAttribute("href")).toBe("https://github.com/org/repo/pull/7");
  });

  it("refreshes via authedFetch on button click", async () => {
    vi.mocked(authedFetch).mockResolvedValueOnce(snapshot([])).mockResolvedValueOnce(
      snapshot([humanDecisionItem]),
    );
    render(<NeedsAttentionClient />);
    await waitFor(() => expect(screen.getByText("Nothing needs attention.")).toBeTruthy());
    await userEvent.click(screen.getByRole("button", { name: /refresh/i }));
    await waitFor(() => expect(screen.getByText("Human decision")).toBeTruthy());
    expect(vi.mocked(authedFetch)).toHaveBeenCalledTimes(2);
  });

  it("shows an error message when the fetch fails", async () => {
    vi.mocked(authedFetch).mockRejectedValue(new Error("unauthorized"));
    render(<NeedsAttentionClient />);
    await waitFor(() => expect(screen.getByText("unauthorized")).toBeTruthy());
  });

  it("renders the unowned escalation group with its read-only guidance", async () => {
    vi.mocked(authedFetch).mockResolvedValue(snapshot([unownedEscalationItem]));
    render(<NeedsAttentionClient />);
    await waitFor(() => expect(screen.getByText("Unowned escalation")).toBeTruthy());
    expect(screen.getByText("Blocking PR-fix row: org/repo#7")).toBeTruthy();
    expect(screen.getByText("To repair the row's ownership:")).toBeTruthy();
    expect(screen.getByText("To end the hold on the issue's lane:")).toBeTruthy();
    expect(
      screen.getByText(
        "Give the linked issue a dispatchable owner: label it with exactly one agent/<worker> label that names a declared PR-fix worker, or let a live lease on the issue name its holder.",
      ),
    ).toBeTruthy();
    expect(screen.getByText("The issue stays escalation-classified until the demotion lands.")).toBeTruthy();
  });

  it("offers no claimant control and writes nothing (#1797 read-only view)", async () => {
    vi.mocked(authedFetch).mockResolvedValue(snapshot([unownedEscalationItem]));
    render(<NeedsAttentionClient />);
    await waitFor(() => expect(screen.getByText("Unowned escalation")).toBeTruthy());
    expect(screen.queryByRole("button", { name: /stamp claimant|transfer claimant/i })).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
    // The only request the page makes is the snapshot load: no write path at all.
    expect(vi.mocked(authedFetch)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(authedFetch)).toHaveBeenCalledWith("/api/needs-attention");
  });

  it("renders no escalation guidance for an item without it", async () => {
    vi.mocked(authedFetch).mockResolvedValue(snapshot([humanDecisionItem]));
    render(<NeedsAttentionClient />);
    await waitFor(() => expect(screen.getByText("Human decision")).toBeTruthy());
    expect(screen.queryByText(/Blocking PR-fix row/)).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
  });
});