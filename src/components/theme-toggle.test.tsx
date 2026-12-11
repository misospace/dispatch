import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, render, screen, fireEvent } from "@testing-library/react";
import React from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ThemeToggle } from "./theme-toggle";

function loadController() {
  (0, eval)(readFileSync(resolve(process.cwd(), "public/vendor/misospace-ui/theme.js"), "utf8"));
}

const originalMatchMedia = window.matchMedia;

// The vendored controller only registers its OS listener when matchMedia can
// report changes, so the stub hands the test the callback jsdom never fires.
function stubMatchMedia(initial: boolean) {
  const state = {
    matches: initial,
    listeners: [] as ((event: { matches: boolean }) => void)[],
    change(matches: boolean) {
      this.matches = matches;
      for (const cb of this.listeners) cb({ matches });
    },
  };
  window.matchMedia = (() => ({
    get matches() {
      return state.matches;
    },
    addEventListener: (_type: string, cb: (event: { matches: boolean }) => void) => {
      state.listeners.push(cb);
    },
  })) as unknown as typeof window.matchMedia;
  return state;
}

describe("ThemeToggle", () => {
  beforeEach(() => {
    localStorage.clear();
    document.documentElement.classList.remove("ms-dark", "dark");
    delete (window as { msTheme?: unknown }).msTheme;
  });

  afterEach(() => {
    localStorage.clear();
    document.documentElement.classList.remove("ms-dark", "dark");
    delete (window as { msTheme?: unknown }).msTheme;
    window.matchMedia = originalMatchMedia;
  });

  it("toggles the shared preference and class through the vendored controller", () => {
    loadController();
    render(React.createElement(ThemeToggle));

    const button = screen.getByRole("button", { name: "Switch to dark mode" });
    fireEvent.click(button);

    expect(localStorage.getItem("misospace-ui-theme")).toBe("dark");
    expect(document.documentElement.classList.contains("ms-dark")).toBe(true);
    expect(localStorage.getItem("dispatch-theme")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Switch to light mode" }));
    expect(localStorage.getItem("misospace-ui-theme")).toBe("light");
    expect(document.documentElement.classList.contains("ms-dark")).toBe(false);
  });

  it("reflects a stored dark preference on mount", () => {
    localStorage.setItem("misospace-ui-theme", "dark");
    loadController();
    render(React.createElement(ThemeToggle));

    expect(screen.getByRole("button", { name: "Switch to light mode" })).toBeInTheDocument();
  });

  it("follows an OS theme change while the system preference is active", async () => {
    // No stored preference → `system`: the controller keeps tracking the OS,
    // so the icon must follow every class re-application, not just mount.
    const os = stubMatchMedia(false);
    loadController();
    render(React.createElement(ThemeToggle));
    expect(screen.getByRole("button", { name: "Switch to dark mode" })).toBeInTheDocument();

    await act(async () => {
      os.change(true);
      await new Promise((r) => setTimeout(r, 0)); // flush the class MutationObserver
    });
    expect(document.documentElement.classList.contains("ms-dark")).toBe(true);
    expect(screen.getByRole("button", { name: "Switch to light mode" })).toBeInTheDocument();

    await act(async () => {
      os.change(false);
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(screen.getByRole("button", { name: "Switch to dark mode" })).toBeInTheDocument();
  });

  it("never writes the legacy key or a second theme class", () => {
    loadController();
    render(React.createElement(ThemeToggle));
    fireEvent.click(screen.getByRole("button", { name: "Switch to dark mode" }));

    expect(document.documentElement.classList.contains("dark")).toBe(false);
    expect(localStorage.getItem("dispatch-theme")).toBeNull();
  });

  it("stays inert when the controller script is unavailable", () => {
    render(React.createElement(ThemeToggle));
    const button = screen.getByRole("button", { name: "Switch to dark mode" });
    expect(() => fireEvent.click(button)).not.toThrow();
    expect(localStorage.getItem("misospace-ui-theme")).toBeNull();
    expect(document.documentElement.classList.contains("ms-dark")).toBe(false);
  });
});
