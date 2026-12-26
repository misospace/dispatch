import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import React from "react";
import { describe, expect, it, vi } from "vitest";
import { MobileNav } from "./mobile-nav";

vi.mock("@/lib/version-client", () => ({
  getClientVersionLabel: () => "v0.0.0-test",
}));

vi.mock("next/navigation", () => ({
  usePathname: () => "/",
}));

vi.mock("./theme-toggle", () => ({
  ThemeToggle: () => <div data-testid="theme-toggle" />,
}));

// The menu renders the server-provided auth controls slot (#1961: the
// client bundle cannot resolve the server-only auth mode itself).
function renderMobileNav() {
  return render(<MobileNav authControls={<div data-testid="auth-controls" />} />);
}

describe("MobileNav", () => {
  it("keeps the menu closed initially", async () => {
    renderMobileNav();

    expect(await screen.findByLabelText("Toggle navigation menu")).toBeInTheDocument();
    expect(screen.queryByRole("navigation")).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Overview" })).not.toBeInTheDocument();
  });

  it("opens the menu with the keyboard (Tab to the toggle, then Enter)", async () => {
    const user = userEvent.setup();
    renderMobileNav();

    await user.tab();
    expect(await screen.findByLabelText("Toggle navigation menu")).toHaveFocus();
    await user.keyboard("{Enter}");

    expect(await screen.findByRole("navigation")).toBeInTheDocument();
    expect(screen.getByLabelText("Toggle navigation menu")).toHaveAttribute(
      "aria-expanded",
      "true",
    );
  });

  it("opens the menu and renders all nav links with their hrefs", async () => {
    const user = userEvent.setup();
    renderMobileNav();

    await user.click(await screen.findByLabelText("Toggle navigation menu"));

    expect(await screen.findByRole("navigation")).toBeInTheDocument();
    const expected: Array<[string, string]> = [
      ["Overview", "/"],
      ["Board", "/board"],
      ["Projects", "/projects"],
      ["Agents", "/agents"],
      ["Attention", "/attention"],
      ["Automation", "/automation"],
      ["Groomer", "/groomer"],
      ["Delivery", "/delivery"],
      ["Contributions", "/contributions"],
    ];
    for (const [label, href] of expected) {
      expect(screen.getByRole("link", { name: label })).toHaveAttribute("href", href);
    }
    expect(screen.getByText("v0.0.0-test")).toBeInTheDocument();
    expect(screen.getByTestId("auth-controls")).toBeInTheDocument();
    expect(screen.getByTestId("theme-toggle")).toBeInTheDocument();
  });

  it("carries the GitHub link in the open menu for narrow viewports", async () => {
    // Below sm the header hides its control cluster, so the menu is the only
    // place the GitHub link can live on narrow viewports (#1961 round-4).
    const user = userEvent.setup();
    renderMobileNav();

    await user.click(await screen.findByLabelText("Toggle navigation menu"));

    const link = await screen.findByRole("link", { name: "Dispatch on GitHub" });
    expect(link).toHaveAttribute("href", "https://github.com/misospace/dispatch");
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
  });

  it("marks the current route with aria-current in the open menu", async () => {
    const user = userEvent.setup();
    renderMobileNav();

    await user.click(await screen.findByLabelText("Toggle navigation menu"));

    const currentLinks = screen.getAllByRole("link", { current: "page" });
    expect(currentLinks).toHaveLength(1);
    expect(currentLinks[0]).toHaveAttribute("href", "/");
  });

  it("closes the menu when the toggle is clicked again", async () => {
    const user = userEvent.setup();
    renderMobileNav();

    const toggle = await screen.findByLabelText("Toggle navigation menu");
    await user.click(toggle);
    expect(await screen.findByRole("navigation")).toBeInTheDocument();

    await user.click(toggle);
    expect(screen.queryByRole("navigation")).not.toBeInTheDocument();
  });

  it("closes the menu when a nav link is clicked", async () => {
    const user = userEvent.setup();
    renderMobileNav();

    await user.click(await screen.findByLabelText("Toggle navigation menu"));
    await user.click(await screen.findByRole("link", { name: "Board" }));

    expect(screen.queryByRole("navigation")).not.toBeInTheDocument();
  });
});
