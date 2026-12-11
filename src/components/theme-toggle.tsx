"use client";

import { useEffect, useState } from "react";
import { Moon, Sun } from "lucide-react";
import { Button } from "@/components/ui/button";
import { getMsTheme, type MsResolvedTheme } from "@/lib/ms-theme";

export function ThemeToggle() {
  const [theme, setTheme] = useState<MsResolvedTheme>("light");

  useEffect(() => {
    // The vendored controller owns the `ms-dark` class and re-applies it when
    // the OS theme changes under the `system` preference, so the class — not a
    // one-shot resolve() — is what the icon must follow.
    const root = document.documentElement;
    const sync = () => setTheme(root.classList.contains("ms-dark") ? "dark" : "light");
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(root, { attributes: true, attributeFilter: ["class"] });
    return () => observer.disconnect();
  }, []);

  function toggle() {
    const ms = getMsTheme();
    if (!ms) return;
    setTheme(ms.toggle());
  }

  return (
    <Button
      variant="ghost"
      size="icon"
      onClick={toggle}
      className="shrink-0"
      aria-label={theme === "dark" ? "Switch to light mode" : "Switch to dark mode"}
    >
      {theme === "dark" ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
    </Button>
  );
}
