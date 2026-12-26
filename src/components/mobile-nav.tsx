"use client";

import { useState, useEffect, type ReactNode } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { getClientVersionLabel } from "@/lib/version-client";
import { Button } from "@/components/ui/button";
import { ThemeToggle } from "./theme-toggle";
import { GitHubLink } from "./github-link";

const navLinks = [
  { href: "/", label: "Overview" },
  { href: "/board", label: "Board" },
  { href: "/projects", label: "Projects" },
  { href: "/agents", label: "Agents" },
  { href: "/attention", label: "Attention" },
  { href: "/automation", label: "Automation" },
  { href: "/groomer", label: "Groomer" },
  { href: "/delivery", label: "Delivery" },
  { href: "/contributions", label: "Contributions" },
];

function isActive(pathname: string, href: string): boolean {
  if (href === "/") return pathname === "/";
  return pathname === href || pathname.startsWith(`${href}/`);
}

export function MobileNav({ authControls }: { authControls: ReactNode }) {
  const [open, setOpen] = useState(false);
  const pathname = usePathname();

  useEffect(() => {
    if (!open) return;
    function onHashChange() {
      setOpen(false);
    }
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, [open]);

  function close() {
    setOpen(false);
  }

  return (
    <div className="xl:hidden">
      <Button
        type="button"
        variant="ghost"
        size="icon"
        aria-label="Toggle navigation menu"
        aria-expanded={open}
        aria-controls="mobile-nav-menu"
        onClick={() => setOpen((value) => !value)}
        className="text-muted-foreground hover:text-foreground shrink-0"
      >
        <svg
          xmlns="http://www.w3.org/2000/svg"
          width="20"
          height="20"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <line x1="4" x2="20" y1="12" y2="12" />
          <line x1="4" x2="20" y1="6" y2="6" />
          <line x1="4" x2="20" y1="18" y2="18" />
        </svg>
      </Button>
      {open && (
        <nav
          id="mobile-nav-menu"
          className="absolute left-0 right-0 top-full z-50 border-t py-3 px-4 flex flex-col gap-2 text-sm bg-card shadow-md"
        >
          {navLinks.map((link) => {
            const active = isActive(pathname, link.href);
            return (
              <Link
                key={link.href}
                href={link.href}
                onClick={close}
                aria-current={active ? "page" : undefined}
                className={
                  active
                    ? "bg-accent text-accent-foreground font-medium rounded-md px-2 py-1"
                    : "text-muted-foreground hover:text-foreground hover:bg-accent rounded-md px-2 py-1"
                }
              >
                {link.label}
              </Link>
            );
          })}
          <div className="pt-2 flex items-center justify-between border-t mt-1">
            <span className="text-xs text-muted-foreground/60">{getClientVersionLabel()}</span>
            <div className="flex items-center gap-2">
              <GitHubLink />
              {authControls}
              <ThemeToggle />
            </div>
          </div>
        </nav>
      )}
    </div>
  );
}
