"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";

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

export function NavLinks() {
  const pathname = usePathname();
  return (
    <nav className="hidden xl:flex gap-0 text-sm" aria-label="Main navigation">
      {navLinks.map((link) => {
        const active = isActive(pathname, link.href);
        return (
          <Link
            key={link.href}
            href={link.href}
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
    </nav>
  );
}
