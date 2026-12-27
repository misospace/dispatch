/**
 * The navigation link policy shared by the desktop nav (NavLinks) and the
 * mobile menu (MobileNav): which links exist, in what order, and how a link
 * is marked active. One definition so the two renderers cannot drift.
 */

export const navLinks = [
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

export function isActive(pathname: string, href: string): boolean {
  if (href === "/") return pathname === "/";
  return pathname === href || pathname.startsWith(`${href}/`);
}

export function navLinkClassName(active: boolean): string {
  return active
    ? "bg-accent text-accent-foreground font-medium rounded-md px-2 py-1"
    : "text-muted-foreground hover:text-foreground hover:bg-accent rounded-md px-2 py-1";
}
