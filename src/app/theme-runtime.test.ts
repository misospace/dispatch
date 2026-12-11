// Theme boot runtime (#1820): the migration shim (public/theme-init.js) and
// the vendored shared controller (public/vendor/misospace-ui/theme.js) are
// evaluated here in load order, exactly as the browser runs them in <head>.
// This is where "migration priority passes and theme behavior matches the
// documented contract" is pinned.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type ChangeCb = (event: { matches: boolean }) => void;

function loadFile(rel: string): string {
  return readFileSync(resolve(process.cwd(), rel), "utf8");
}

let matchMediaState: { matches: boolean; listeners: ChangeCb[] } = { matches: false, listeners: [] };

function stubMatchMedia(initial: boolean) {
  matchMediaState = { matches: initial, listeners: [] };
  window.matchMedia = vi.fn(() => ({
    get matches() {
      return matchMediaState.matches;
    },
    addEventListener: (_type: string, cb: ChangeCb) => {
      matchMediaState.listeners.push(cb);
    },
  })) as unknown as typeof window.matchMedia;
}

function changeOsTheme(matches: boolean) {
  matchMediaState.matches = matches;
  for (const cb of matchMediaState.listeners) cb({ matches });
}

function loadBoot() {
  // Same order as src/app/layout.tsx: shim first, then the controller.
  (0, eval)(loadFile("public/theme-init.js"));
  (0, eval)(loadFile("public/vendor/misospace-ui/theme.js"));
}

function html() {
  return document.documentElement;
}

afterEach(() => {
  localStorage.clear();
  html().classList.remove("ms-dark");
  delete (window as { msTheme?: unknown }).msTheme;
  vi.restoreAllMocks();
});

beforeEach(() => {
  localStorage.clear();
  html().classList.remove("ms-dark");
  delete (window as { msTheme?: unknown }).msTheme;
});

describe("legacy dispatch-theme migration (dispatch#1820)", () => {
  it("carries a stored dark preference into the shared key and applies it", () => {
    localStorage.setItem("dispatch-theme", "dark");
    stubMatchMedia(false); // OS says light; the stored user choice must win
    loadBoot();

    expect(localStorage.getItem("misospace-ui-theme")).toBe("dark");
    expect(localStorage.getItem("dispatch-theme")).toBeNull();
    expect(html().classList.contains("ms-dark")).toBe(true);
  });

  it("carries a stored light preference too", () => {
    localStorage.setItem("dispatch-theme", "light");
    stubMatchMedia(true); // OS dark must not override an explicit stored choice
    loadBoot();

    expect(localStorage.getItem("misospace-ui-theme")).toBe("light");
    expect(localStorage.getItem("dispatch-theme")).toBeNull();
    expect(html().classList.contains("ms-dark")).toBe(false);
  });

  it("a valid shared key wins over a conflicting legacy key, then the legacy key is removed", () => {
    localStorage.setItem("misospace-ui-theme", "light");
    localStorage.setItem("dispatch-theme", "dark");
    stubMatchMedia(false);
    loadBoot();

    expect(localStorage.getItem("misospace-ui-theme")).toBe("light");
    expect(localStorage.getItem("dispatch-theme")).toBeNull();
    expect(html().classList.contains("ms-dark")).toBe(false);
  });

  it("a corrupt shared value is repaired from a valid legacy value", () => {
    localStorage.setItem("misospace-ui-theme", "neon");
    localStorage.setItem("dispatch-theme", "dark");
    stubMatchMedia(false);
    loadBoot();

    expect(localStorage.getItem("misospace-ui-theme")).toBe("dark");
    expect(localStorage.getItem("dispatch-theme")).toBeNull();
  });

  it("leaves storage untouched when there is nothing to migrate", () => {
    stubMatchMedia(false);
    loadBoot();
    expect(localStorage.getItem("misospace-ui-theme")).toBeNull();
    expect(html().classList.contains("ms-dark")).toBe(false);
  });

  it("the shim writes no theme class of its own", () => {
    const shim = loadFile("public/theme-init.js");
    expect(shim).not.toMatch(/classList/);
    // With only the legacy key and no controller yet, no class may appear.
    localStorage.setItem("dispatch-theme", "dark");
    stubMatchMedia(false);
    (0, eval)(shim);
    expect(html().classList.contains("ms-dark")).toBe(false);
    expect(html().classList.contains("dark")).toBe(false);
  });
});

describe("vendored shared controller behavior (dispatch#1820)", () => {
  it("system is the default and follows OS changes while the page is open", () => {
    stubMatchMedia(true);
    loadBoot();
    const ms = window.msTheme!;
    expect(ms.getPreference()).toBe("system");
    expect(ms.resolve()).toBe("dark");
    expect(html().classList.contains("ms-dark")).toBe(true);

    changeOsTheme(false);
    expect(ms.resolve()).toBe("light");
    expect(html().classList.contains("ms-dark")).toBe(false);
  });

  it("an explicit preference wins and ignores later OS changes", () => {
    stubMatchMedia(false);
    loadBoot();
    const ms = window.msTheme!;
    ms.set("dark");
    expect(html().classList.contains("ms-dark")).toBe(true);
    expect(localStorage.getItem("misospace-ui-theme")).toBe("dark");

    changeOsTheme(true);
    expect(ms.resolve()).toBe("dark");

    ms.set("light");
    expect(html().classList.contains("ms-dark")).toBe(false);
    changeOsTheme(true);
    expect(ms.resolve()).toBe("light");
    expect(html().classList.contains("ms-dark")).toBe(false);

    // set("system") clears the override and follows the OS again.
    ms.set("system");
    expect(ms.resolve()).toBe("dark");
    expect(html().classList.contains("ms-dark")).toBe(true);
  });

  it("toggle flips the resolved theme and persists an explicit preference", () => {
    stubMatchMedia(true); // system + OS dark → resolved dark
    loadBoot();
    const ms = window.msTheme!;
    expect(ms.toggle()).toBe("light");
    expect(localStorage.getItem("misospace-ui-theme")).toBe("light");
    expect(ms.getPreference()).toBe("light");
    expect(html().classList.contains("ms-dark")).toBe(false);
  });

  it("corrupt storage falls back to system, never breaks theming", () => {
    localStorage.setItem("misospace-ui-theme", "neon");
    stubMatchMedia(true);
    loadBoot();
    const ms = window.msTheme!;
    expect(ms.getPreference()).toBe("system");
    expect(ms.resolve()).toBe("dark");
    expect(html().classList.contains("ms-dark")).toBe(true);
  });

  it("set rejects unknown preferences", () => {
    stubMatchMedia(false);
    loadBoot();
    const ms = window.msTheme!;
    expect(() => ms.set("neon" as "light")).toThrow();
  });

  it("is the single writer: the class only ever toggles ms-dark", () => {
    stubMatchMedia(false);
    loadBoot();
    const ms = window.msTheme!;
    ms.set("dark");
    expect(html().className).toBe("ms-dark");
    ms.set("system");
    expect(html().className).toBe("");
  });
});
