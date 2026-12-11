/**
 * Shared window handle for the vendored Misospace theme controller
 * (vendor/misospace-ui/design/theme.js, #1820).
 *
 * The controller is the single writer of the `ms-dark` class and the single
 * owner of the `misospace-ui-theme` preference; UI code drives it only through
 * these methods. It loads synchronously in <head>, so it exists before any
 * client component hydrates — but the accessor stays defensive (SSR, or a
 * failed script load) and callers no-op when it answers null.
 */
export type MsThemePreference = "light" | "dark" | "system";
export type MsResolvedTheme = "light" | "dark";

export interface MsThemeController {
  getPreference(): MsThemePreference;
  resolve(): MsResolvedTheme;
  set(preference: MsThemePreference): void;
  toggle(): MsResolvedTheme;
}

declare global {
  interface Window {
    msTheme?: MsThemeController;
  }
}

export function getMsTheme(): MsThemeController | null {
  if (typeof window === "undefined") return null;
  return window.msTheme ?? null;
}
