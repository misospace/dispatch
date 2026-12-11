/*
 * Misospace UI — theme
 *
 * Dependency-free light/dark/system theme handling for the shared design
 * system. Mirrors the conventions Dispatch uses (class on <html>, persisted
 * user choice, prefers-color-scheme fallback) under namespaced identifiers:
 *
 *   - dark palette class: `ms-dark` (from design/tokens.css)
 *   - storage key:        `misospace-ui-theme`
 *   - stored values:      "light" | "dark" | "system" (canonical)
 *
 * Preference vs resolution:
 *   - The *preference* is what the user chose: "light", "dark", or "system".
 *     "system" is the canonical representation of "no override": it follows
 *     the OS, including changes made while the page is open.
 *   - The *resolution* is the effective light/dark: the preference when it is
 *     explicit, otherwise the OS setting. Explicit preferences ignore OS
 *     changes.
 *
 * Load this script synchronously in <head>, before first paint, so the dark
 * class is applied before the page renders and there is no flash of the wrong
 * theme. It runs immediately when loaded from <head> (document.documentElement
 * already exists); if loaded deferred it initializes on DOMContentLoaded.
 *
 * Storage rules:
 *   - A stored value outside the three canonical ones is treated as absent
 *     (system), so corrupt storage never breaks theming.
 *   - localStorage access is wrapped: private-browsing modes that throw are
 *     treated as "no stored preference" for reads and as "apply for this page
 *     view only" for writes.
 *   - The media-query change listener is registered at most once per page.
 *
 * API (window.msTheme):
 *   init()               apply the resolved theme to <html>
 *   getPreference()      "light" | "dark" | "system" — the selected preference
 *   resolve()            "light" | "dark" — the effective theme
 *   set(pref)            persist and apply a preference ("light"|"dark"|"system")
 *   toggle()             flip the resolved theme, persist it as an explicit
 *                        preference, apply; returns the new resolved theme
 *   STORAGE_KEY, DARK_CLASS, PREFERENCES
 *
 * Part of misospace/ui — AGPL-3.0-only. See LICENSE and docs/integration.md.
 */
(function () {
  "use strict";

  var STORAGE_KEY = "misospace-ui-theme";
  var DARK_CLASS = "ms-dark";
  var PREFERENCES = ["light", "dark", "system"];

  var preference = null; // in-memory selected preference, hydrated from storage
  var mediaQuery = null; // shared matchMedia object for OS changes
  var listening = false; // guards against duplicate media-query listeners

  function readStored() {
    try {
      var value = window.localStorage.getItem(STORAGE_KEY);
      return PREFERENCES.indexOf(value) !== -1 ? value : null;
    } catch (err) {
      return null;
    }
  }

  function writeStored(value) {
    try {
      window.localStorage.setItem(STORAGE_KEY, value);
    } catch (err) {
      /* storage unavailable: apply for this page view only */
    }
  }

  function systemPrefersDark() {
    return Boolean(mediaQuery && mediaQuery.matches);
  }

  function applyResolved() {
    document.documentElement.classList.toggle(DARK_CLASS, resolve() === "dark");
  }

  function onSystemChange() {
    // Explicit preferences are unaffected by OS changes; resolve() already
    // ignores the OS for them, so re-applying is a no-op in that case.
    applyResolved();
  }

  function ensureListener() {
    if (listening || !mediaQuery) {
      return;
    }
    listening = true;
    if (typeof mediaQuery.addEventListener === "function") {
      mediaQuery.addEventListener("change", onSystemChange);
    } else if (typeof mediaQuery.addListener === "function") {
      /* deprecated fallback for older engines */
      mediaQuery.addListener(onSystemChange);
    }
  }

  function getPreference() {
    if (preference) {
      return preference;
    }
    var stored = readStored();
    if (stored) {
      preference = stored;
      return stored;
    }
    return "system";
  }

  function resolve() {
    var pref = getPreference();
    if (pref === "light") {
      return "light";
    }
    if (pref === "dark") {
      return "dark";
    }
    return systemPrefersDark() ? "dark" : "light";
  }

  function init() {
    mediaQuery =
      typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-color-scheme: dark)")
        : null;
    getPreference();
    ensureListener();
    applyResolved();
  }

  function set(pref) {
    if (PREFERENCES.indexOf(pref) === -1) {
      throw new Error("msTheme.set: preference must be 'light', 'dark', or 'system'");
    }
    preference = pref;
    writeStored(pref);
    ensureListener();
    applyResolved();
  }

  function toggle() {
    var next = resolve() === "dark" ? "light" : "dark";
    set(next);
    return next;
  }

  window.msTheme = {
    init: init,
    getPreference: getPreference,
    resolve: resolve,
    set: set,
    toggle: toggle,
    STORAGE_KEY: STORAGE_KEY,
    DARK_CLASS: DARK_CLASS,
    PREFERENCES: PREFERENCES,
  };

  if (document.documentElement) {
    init();
  } else {
    document.addEventListener("DOMContentLoaded", init);
  }
})();
