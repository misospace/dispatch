"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { isActive, navLinkClassName, navLinks } from "./nav-config";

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
            className={navLinkClassName(active)}
          >
            {link.label}
          </Link>
        );
      })}
    </nav>
  );
}
