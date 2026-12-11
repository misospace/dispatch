"use client";

import { useEffect, useState } from "react";
import { Moon, Sun } from "lucide-react";
import { Button } from "@/components/ui/button";
import { getMsTheme, type MsResolvedTheme } from "@/lib/ms-theme";

export function ThemeToggle() {
  const [theme, setTheme] = useState<MsResolvedTheme>("light");

  useEffect(() => {
    const ms = getMsTheme();
    if (ms) setTheme(ms.resolve());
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
