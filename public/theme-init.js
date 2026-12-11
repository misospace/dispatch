/*
 * Preference migration shim, loaded render-blocking from <head> before the
 * vendored Misospace theme controller (see src/app/layout.tsx).
 *
 * It writes NO theme class. The single writer of the `ms-dark` class is the
 * vendored controller at /vendor/misospace-ui/theme.js (misospace/ui,
 * vendor/misospace-ui/PIN.json). This file only carries the pre-#1820 user
 * preference forward into the shared controller's storage:
 *
 *   - legacy key:    "dispatch-theme"   (values "light" | "dark")
 *   - shared key:    "misospace-ui-theme" (values "light" | "dark" | "system")
 *
 * Precedence: a valid value under the shared key is the user's newer choice
 * and always wins; the legacy value is copied only when the shared key is
 * absent or corrupt. The legacy key is then removed so exactly one setting
 * remains. Any localStorage failure (private browsing) is swallowed: the
 * controller then falls back to the OS setting.
 *
 * Lives in a static file served from 'self' rather than inline because the
 * CSP (#829) has no 'unsafe-inline' and an inline copy is blocked (#841).
 * Keep the <head> load order (shim, then controller): the controller
 * hydrates its preference the moment it loads.
 */
(function () {
  try {
    var legacy = localStorage.getItem("dispatch-theme");
    if (legacy === null) {
      return;
    }
    var current = localStorage.getItem("misospace-ui-theme");
    var currentIsValid =
      current === "light" || current === "dark" || current === "system";
    if (!currentIsValid && (legacy === "light" || legacy === "dark")) {
      localStorage.setItem("misospace-ui-theme", legacy);
    }
    localStorage.removeItem("dispatch-theme");
  } catch (err) {
    /* storage unavailable: the controller applies its own safe fallback */
  }
})();
