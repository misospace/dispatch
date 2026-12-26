import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import React from "react";
import { describe, expect, it, vi, beforeEach } from "vitest";
import { IssueCard } from "./issue-card";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock("@dnd-kit/sortable", () => ({
  useSortable: () => ({
    attributes: {},
    listeners: {},
    setNodeRef: vi.fn(),
    transform: null,
    transition: null,
    isDragging: false,
  }),
}));

vi.mock("@dnd-kit/utilities", () => ({
  CSS: { Transform: { toString: () => "" } },
}));

const authedFetchMock = vi.fn();
vi.mock("@/lib/client-auth", () => ({
  authedFetch: (...args: unknown[]) => authedFetchMock(...args),
}));

const makeIssue = (overrides = {}) => ({
  id: "test-issue-1",
  number: 42,
  title: "Test issue",
  body: null,
  state: "open",
  url: "https://github.com/test/repo/issues/42",
  labels: ["status/ready"],
  assignees: [],
  commentsCount: 0,
  createdAt: new Date(),
  updatedAt: new Date(),
  closedAt: null,
  repository: { fullName: "test/repo" },
  ...overrides,
});

describe("IssueCard lane badge", () => {
  it("renders lane badge with configured title and color (hex with #)", () => {
    const lanes = [
      { id: "normal", title: "Normal", claimable: true, color: "#3b82f6" },
      { id: "escalated", title: "Escalated", claimable: true, color: "#f97316" },
    ];
    const issue = makeIssue({ currentLane: "normal" });

    render(React.createElement(IssueCard, { issue, lanes }));

    expect(screen.getByText("Normal")).toBeInTheDocument();
    const badge = screen.getByText("Normal").closest("span");
    expect(badge).toHaveAttribute("title", "Lane: Normal");
  });

  it("renders lane badge with color that lacks # prefix", () => {
    const lanes = [
      { id: "normal", title: "Normal", claimable: true, color: "3b82f6" },
    ];
    const issue = makeIssue({ currentLane: "normal" });

    render(React.createElement(IssueCard, { issue, lanes }));

    expect(screen.getByText("Normal")).toBeInTheDocument();
    const badge = screen.getByText("Normal").closest("span");
    // jsdom normalizes hex colors to rgb/rgba; verify a color was applied
    expect(badge?.style.backgroundColor).toMatch(/rgba?\(/);
    expect(badge?.style.color).toMatch(/rgba?\(/);
  });

  it("renders non-claimable lane with reduced opacity", () => {
    const lanes = [
      { id: "backlog", title: "Backlog", claimable: false, color: "#6b7280" },
    ];
    const issue = makeIssue({ currentLane: "backlog" });

    render(React.createElement(IssueCard, { issue, lanes }));

    expect(screen.getByText("Backlog")).toBeInTheDocument();
    const badge = screen.getByText("Backlog").closest("span");
    expect(badge).toHaveAttribute("title", "Lane: Backlog (non-claimable)");
    expect(badge?.style.opacity).toBe("0.6");
  });

  it("does not render lane badge when lanes prop is omitted", () => {
    const issue = makeIssue({ currentLane: "normal" });

    render(React.createElement(IssueCard, { issue }));

    expect(screen.queryByText("Normal")).not.toBeInTheDocument();
  });

  it("does not render lane badge when currentLane is null", () => {
    const lanes = [
      { id: "normal", title: "Normal", claimable: true, color: "#3b82f6" },
    ];
    const issue = makeIssue({ currentLane: null });

    render(React.createElement(IssueCard, { issue, lanes }));

    expect(screen.queryByText("Normal")).not.toBeInTheDocument();
  });

  it("renders unknown lane badge when lane id is not in config", () => {
    const lanes = [
      { id: "normal", title: "Normal", claimable: true, color: "#3b82f6" },
    ];
    const issue = makeIssue({ currentLane: "unknown-lane" });

    render(React.createElement(IssueCard, { issue, lanes }));

    expect(screen.queryByText("Normal")).not.toBeInTheDocument();
    expect(screen.getByText("Unknown: unknown-lane")).toBeInTheDocument();
    const badge = screen.getByText("Unknown: unknown-lane").closest("span");
    expect(badge).toHaveAttribute("title", "Unknown lane: unknown-lane (not configured)");
  });

  it("uses default gray color when lane has no color", () => {
    const lanes = [
      { id: "custom", title: "Custom", claimable: true },
    ];
    const issue = makeIssue({ currentLane: "custom" });

    render(React.createElement(IssueCard, { issue, lanes }));

    expect(screen.getByText("Custom")).toBeInTheDocument();
    const badge = screen.getByText("Custom").closest("span");
    // jsdom normalizes hex colors to rgb/rgba; verify a color was applied
    expect(badge?.style.backgroundColor).toMatch(/rgba?\(/);
    expect(badge?.style.color).toMatch(/rgba?\(/);
  });
});

// #1820: status/priority badge colors resolve to the shared --ms-* theme
// tokens; no hex value may cross from JS into the badge style again.
describe("IssueCard status/priority badge tokens (dispatch#1820)", () => {
  const tintOf = (container: HTMLElement, index = 0) =>
    container.querySelectorAll<HTMLSpanElement>(".label-tint")[index];

  it("tints the status badge with the shared status token", () => {
    const { container } = render(React.createElement(IssueCard, { issue: makeIssue({ labels: ["status/ready"] }) }));
    const badge = tintOf(container);
    expect(badge).toBeTruthy();
    expect(badge.style.getPropertyValue("--label-color")).toBe("var(--ms-status-ready)");
    expect(badge.textContent).toBe("ready");
  });

  it("tints the priority badge with the shared priority token", () => {
    const { container } = render(
      React.createElement(IssueCard, { issue: makeIssue({ labels: ["status/in-progress", "priority/p1"] }) }),
    );
    const badges = container.querySelectorAll<HTMLSpanElement>(".label-tint");
    expect(badges.length).toBe(2);
    expect(badges[0].style.getPropertyValue("--label-color")).toBe("var(--ms-status-in-progress)");
    expect(badges[1].style.getPropertyValue("--label-color")).toBe("var(--ms-priority-p1)");
  });

  it("falls back to the neutral token for an unrecognized status label", () => {
    const { container } = render(
      React.createElement(IssueCard, { issue: makeIssue({ labels: ["status/weird"] as string[] }) }),
    );
    expect(tintOf(container).style.getPropertyValue("--label-color")).toBe("var(--ms-status-backlog)");
  });

  it("renders no badge style that hardcodes a hex color", () => {
    const { container } = render(
      React.createElement(IssueCard, { issue: makeIssue({ labels: ["status/done", "priority/p0"] }) }),
    );
    for (const badge of container.querySelectorAll(".label-tint")) {
      expect(badge.getAttribute("style")).not.toMatch(/#[0-9a-fA-F]{3,8}/);
      expect(badge.getAttribute("style")).toContain("var(--ms-");
    }
  });
});

describe("IssueCard unclaim button (issue #564)", () => {
  beforeEach(() => {
    authedFetchMock.mockReset();
  });

  it("renders the Unclaim button when the issue has an agent/* label", () => {
    const issue = makeIssue({ labels: ["status/in-progress", "agent/claude"] });
    render(React.createElement(IssueCard, { issue, onIssueUpdate: vi.fn() }));

    const btn = screen.getByTestId("unclaim-button");
    expect(btn).toBeInTheDocument();
    expect(btn).toHaveAttribute("aria-label", "Unclaim from claude");
  });

  it("does not render the Unclaim button when no agent/* label is present", () => {
    const issue = makeIssue({ labels: ["status/ready"] });
    render(React.createElement(IssueCard, { issue, onIssueUpdate: vi.fn() }));

    expect(screen.queryByTestId("unclaim-button")).not.toBeInTheDocument();
  });

  it("opens the confirm dialog when Unclaim is clicked", () => {
    const issue = makeIssue({ labels: ["status/in-progress", "agent/claude"] });
    render(React.createElement(IssueCard, { issue, onIssueUpdate: vi.fn() }));

    fireEvent.click(screen.getByTestId("unclaim-button"));

    expect(screen.getByTestId("unclaim-dialog")).toBeInTheDocument();
    expect(screen.getByText(/Unclaim from/)).toBeInTheDocument();
    expect(screen.getByText(/agent\/claude/)).toBeInTheDocument();
  });

  it("clicking Confirm calls POST /api/issues/unclaim with the expected payload and triggers a board refresh", async () => {
    authedFetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (String(url).endsWith("/api/sync")) {
        return Promise.resolve(new Response(JSON.stringify({ ok: true }), { status: 200 }));
      }
      if (String(url).endsWith("/api/issues/unclaim")) {
        return Promise.resolve(new Response(JSON.stringify({ success: true, labels: ["status/ready"] }), { status: 200 }));
      }
      return Promise.resolve(new Response("{}", { status: 200 }));
    });

    const onIssueUpdate = vi.fn();
    const issue = makeIssue({ labels: ["status/in-progress", "agent/claude"] });
    render(React.createElement(IssueCard, { issue, onIssueUpdate }));

    fireEvent.click(screen.getByTestId("unclaim-button"));
    fireEvent.click(screen.getByTestId("unclaim-confirm"));

    await waitFor(() => {
      expect(authedFetchMock).toHaveBeenCalledWith(
        "/api/issues/unclaim",
        expect.objectContaining({
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            issueId: issue.id,
            repoFullName: issue.repository.fullName,
            issueNumber: issue.number,
            agentName: "claude",
          }),
        }),
      );
    });

    // Board refresh path: repo-scoped sync + onIssueUpdate are triggered on success.
    await waitFor(() => {
      expect(authedFetchMock).toHaveBeenCalledWith("/api/sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ repoFullName: issue.repository.fullName }),
      });
      expect(onIssueUpdate).toHaveBeenCalled();
    });
  });

  it("surfaces the error string in the dialog when the API responds non-2xx", async () => {
    authedFetchMock.mockImplementation((url: string) => {
      if (String(url).endsWith("/api/issues/unclaim")) {
        return Promise.resolve(new Response(JSON.stringify({ error: "Refusing: closed" }), { status: 400 }));
      }
      return Promise.resolve(new Response("{}", { status: 200 }));
    });

    const issue = makeIssue({ labels: ["status/in-progress", "agent/claude"] });
    render(React.createElement(IssueCard, { issue, onIssueUpdate: vi.fn() }));

    fireEvent.click(screen.getByTestId("unclaim-button"));
    fireEvent.click(screen.getByTestId("unclaim-confirm"));

    const err = await screen.findByTestId("unclaim-error");
    expect(err).toHaveTextContent("Refusing: closed");
  });
});
describe("IssueCard dependency block reason", () => {
  it("renders the server-derived dependencyBlockReason", () => {
    const issue = makeIssue({ dependencyBlockReason: "Blocked by open bar/repo#20" });

    render(React.createElement(IssueCard, { issue }));

    expect(screen.getByText("Blocked by open bar/repo#20")).toBeInTheDocument();
  });

  it("renders nothing when dependencyBlockReason is null", () => {
    const issue = makeIssue({ dependencyBlockReason: null });

    render(React.createElement(IssueCard, { issue }));

    expect(screen.queryByText(/Blocked by open/)).not.toBeInTheDocument();
  });
});

describe("IssueCard superseded grooming reasons (#1453)", () => {
  it("renders the needs-info question while the current verdict is mark_needs_info", () => {
    const issue = makeIssue({ nextGroomingAction: "mark_needs_info", needsInfoReason: "which tenant?" });

    render(React.createElement(IssueCard, { issue }));

    expect(screen.getByTestId("needs-info-reason")).toHaveTextContent("which tenant?");
  });

  it("hides a legacy needs-info question once a promote_to_ready verdict supersedes it", () => {
    const issue = makeIssue({ nextGroomingAction: "promote_to_ready", needsInfoReason: "which tenant?" });

    render(React.createElement(IssueCard, { issue }));

    expect(screen.queryByTestId("needs-info-reason")).not.toBeInTheDocument();
  });

  it("hides a legacy needs-info question when the current verdict is blocked", () => {
    const issue = makeIssue({
      nextGroomingAction: "mark_blocked",
      needsInfoReason: "old question",
      blockedReason: "waiting on the vendor API",
    });

    render(React.createElement(IssueCard, { issue }));

    expect(screen.queryByTestId("needs-info-reason")).not.toBeInTheDocument();
    expect(screen.getByTestId("blocked-reason")).toHaveTextContent("waiting on the vendor API");
  });

  it("hides a legacy blocked reason when the current verdict is needs_info", () => {
    const issue = makeIssue({
      nextGroomingAction: "mark_needs_info",
      blockedReason: "old block",
      needsInfoReason: "which environment reproduces it?",
    });

    render(React.createElement(IssueCard, { issue }));

    expect(screen.queryByTestId("blocked-reason")).not.toBeInTheDocument();
    expect(screen.getByTestId("needs-info-reason")).toHaveTextContent("which environment reproduces it?");
  });

  it("renders the not-ready reason while the current verdict is mark_not_ready", () => {
    const issue = makeIssue({ nextGroomingAction: "mark_not_ready", notReadyReason: "no acceptance criteria yet" });

    render(React.createElement(IssueCard, { issue }));

    expect(screen.getByTestId("not-ready-reason")).toHaveTextContent("no acceptance criteria yet");
  });

  it("keeps a stored reason visible when no hosted verdict action is recorded", () => {
    const issue = makeIssue({ needsInfoReason: "which tenant?" });

    render(React.createElement(IssueCard, { issue }));

    expect(screen.getByTestId("needs-info-reason")).toHaveTextContent("which tenant?");
  });

  it("keeps reasons visible under the manual groom route's operator-authored actions", () => {
    const issue = makeIssue({
      nextGroomingAction: "Request missing information from the issue author or assignee",
      needsInfoReason: "Need reproduction steps",
    });

    render(React.createElement(IssueCard, { issue }));

    expect(screen.getByTestId("needs-info-reason")).toHaveTextContent("Need reproduction steps");
  });

  it("renders a machine-prefixed needs-info reason verbatim", () => {
    // The groomer stores the gap class as a machine prefix (dispatch#1452).
    // The card is a display-only consumer: it must show the stored text as
    // given, prefix included, and never drop or mangle it.
    const issue = makeIssue({
      nextGroomingAction: "mark_needs_info",
      needsInfoReason: "human_question(product_decision): which tenant?",
    });

    render(React.createElement(IssueCard, { issue }));

    expect(screen.getByTestId("needs-info-reason")).toHaveTextContent(
      "human_question(product_decision): which tenant?",
    );
  });

  it("renders an investigation-incomplete needs-info reason verbatim", () => {
    const issue = makeIssue({
      nextGroomingAction: "mark_needs_info",
      needsInfoReason: "investigation_incomplete: the search timed out",
    });

    render(React.createElement(IssueCard, { issue }));

    expect(screen.getByTestId("needs-info-reason")).toHaveTextContent(
      "investigation_incomplete: the search timed out",
    );
  });

  it("still renders the dependency annotation when the verdict supersedes groomer reasons", () => {
    const issue = makeIssue({
      nextGroomingAction: "promote_to_ready",
      needsInfoReason: "old question",
      dependencyBlockReason: "Blocked by open bar/repo#20",
    });

    render(React.createElement(IssueCard, { issue }));

    expect(screen.queryByTestId("needs-info-reason")).not.toBeInTheDocument();
    expect(screen.getByText("Blocked by open bar/repo#20")).toBeInTheDocument();
  });
});

describe("IssueCard lane availability routing display (#1955)", () => {
  it("shows the configured lane, effective destination, reason, affected count and last evidence", () => {
    const lanes = [
      { id: "local", title: "Local", claimable: true, color: "#3b82f6" },
      { id: "frontier", title: "Frontier", claimable: true, color: "#f97316" },
    ];
    const issue = makeIssue({
      currentLane: "frontier",
      laneRouting: {
        configuredLane: "frontier",
        effectiveLane: "local",
        state: "disabled",
        policy: "fallback",
        reason: 'Lane "frontier" is disabled by configuration; fallback routes to "local"',
        held: false,
        fallbackAuthorized: true,
        escalationOnlyFallbackAuthorized: true,
        affectedCount: 3,
        lastEvidence: { source: "config", state: "disabled", detail: "availability=disabled" },
      },
    });

    render(React.createElement(IssueCard, { issue, lanes }));

    expect(screen.getByText("Frontier")).toBeInTheDocument();
    const badge = screen.getByTestId("lane-routing-badge");
    expect(badge).toHaveTextContent("frontier → local");
    expect(badge).toHaveAttribute("title", expect.stringContaining("affected 3"));
    expect(badge).toHaveAttribute("title", expect.stringContaining("last evidence config"));
    const reason = screen.getByTestId("lane-routing-reason");
    expect(reason).toHaveTextContent("frontier → local");
    expect(reason).toHaveTextContent("affected 3");
    expect(reason).toHaveTextContent("last evidence config");
    expect(reason).toHaveTextContent("disabled by configuration");
  });

  it("shows a held badge and reason for wait-held work", () => {
    const lanes = [{ id: "frontier", title: "Frontier", claimable: true, color: "#f97316" }];
    const issue = makeIssue({
      currentLane: "frontier",
      laneRouting: {
        configuredLane: "frontier",
        effectiveLane: "frontier",
        state: "disabled",
        policy: "wait",
        reason: 'Lane "frontier" is disabled by configuration; policy "wait" preserves the assignment',
        held: true,
        fallbackAuthorized: false,
        escalationOnlyFallbackAuthorized: false,
        affectedCount: 1,
        lastEvidence: { source: "config", state: "disabled", detail: "availability=disabled" },
      },
    });

    render(React.createElement(IssueCard, { issue, lanes }));

    expect(screen.getByTestId("lane-routing-badge")).toHaveTextContent("Held: frontier");
    expect(screen.getByTestId("lane-routing-reason")).toHaveTextContent("policy wait");
  });
});

describe("IssueCard un-routable lane display (#1590)", () => {
  it("renders the un-routable lane badge for an annotated unknown lane id", () => {
    const issue = makeIssue({ currentLane: "normal", unroutableLane: { rawId: "normal" } });

    render(React.createElement(IssueCard, { issue }));

    const badge = screen.getByTestId("unroutable-lane-badge");
    expect(badge).toHaveTextContent("Un-routable: normal");
    expect(badge).toHaveAttribute("title", "Un-routable lane: normal (not in the configured lane set)");
  });

  it("shows un-routable instead of blocked for an un-routable issue", () => {
    const issue = makeIssue({
      labels: ["status/blocked"],
      currentLane: "normal",
      unroutableLane: { rawId: "normal" },
    });

    render(React.createElement(IssueCard, { issue }));

    expect(screen.getByTestId("unroutable-status")).toHaveTextContent("un-routable");
    expect(screen.queryByText("blocked")).not.toBeInTheDocument();
  });

  it("keeps showing blocked for a dependency-blocked issue on a configured lane", () => {
    const lanes = [{ id: "local", title: "Local", claimable: true, color: "#3b82f6" }];
    const issue = makeIssue({ labels: ["status/blocked"], currentLane: "local" });

    render(React.createElement(IssueCard, { issue, lanes }));

    expect(screen.queryByTestId("unroutable-status")).not.toBeInTheDocument();
    expect(screen.queryByTestId("unroutable-lane-badge")).not.toBeInTheDocument();
    expect(screen.getByText("blocked")).toBeInTheDocument();
    expect(screen.getByText("Local")).toBeInTheDocument();
  });
});
