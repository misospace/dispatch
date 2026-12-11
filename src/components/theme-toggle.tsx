"use client";

import { useEffect, useState } from "react";
import { Monitor, Moon, Sun } from "lucide-react";
import { Button } from "@/components/ui/button";
import { getMsTheme, type MsResolvedTheme, type MsThemePreference } from "@/lib/ms-theme";

// Cycled light → dark → system so every stored preference is reachable;
// `system` is never a dead end (#1820: light/dark/system selection).
const NEXT_PREFERENCE: Record<MsThemePreference, MsThemePreference> = {
  light: "dark",
  dark: "system",
  system: "light",
};

// A sibling toggle (header + mobile nav) changes the preference without
// touching the class when the resolved theme stays the same; this event is
// how the other instance learns about it. The vendored controller owns the
// preference, so this is only a "re-read" nudge, never a second source.
const PREF_CHANGE_EVENT = "ms-theme-preference-change";

export function ThemeToggle() {
  const [preference, setPreference] = useState<MsThemePreference>("system");
  const [resolved, setResolved] = useState<MsResolvedTheme>("light");

  useEffect(() => {
    // The vendored controller owns the `ms-dark` class and re-applies it when
    // the OS theme changes under `system`, so the class and the controller's
    // preference — not one-shot reads — are what the icon must follow.
    const root = document.documentElement;
    const sync = () => {
      setResolved(root.classList.contains("ms-dark") ? "dark" : "light");
      setPreference(getMsTheme()?.getPreference() ?? "system");
    };
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(root, { attributes: true, attributeFilter: ["class"] });
    window.addEventListener(PREF_CHANGE_EVENT, sync);
    return () => {
      observer.disconnect();
      window.removeEventListener(PREF_CHANGE_EVENT, sync);
    };
  }, []);

  function cycle() {
    const ms = getMsTheme();
    if (!ms) return;
    ms.set(NEXT_PREFERENCE[preference]);
    window.dispatchEvent(new Event(PREF_CHANGE_EVENT));
  }

  const label =
    preference === "system"
      ? `Theme: system, currently ${resolved}. Switch to light theme`
      : `Theme: ${preference}. Switch to ${NEXT_PREFERENCE[preference]} theme`;

  return (
    <Button
      variant="ghost"
      size="icon"
      onClick={cycle}
      className="shrink-0"
      aria-label={label}
      title={label}
    >
      {preference === "light" ? (
        <Sun className="h-4 w-4" />
      ) : preference === "dark" ? (
        <Moon className="h-4 w-4" />
      ) : (
        <Monitor className="h-4 w-4" />
      )}
    </Button>
  );
}
