import { render, screen } from "@testing-library/react";
import React from "react";
import { describe, expect, it, vi } from "vitest";

let mockPathname = "/";

vi.mock("next/navigation", () => ({
  usePathname: () => mockPathname,
}));

vi.mock("next/link", () => ({
  default: function NavLink({
    href,
    children,
    ...rest
  }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string; children: React.ReactNode }) {
    return React.createElement("a", { href, ...rest }, children);
  },
}));

import { NavLinks } from "./nav-links";

describe("NavLinks", () => {
  it("renders all nine nav links", () => {
    render(<NavLinks />);
    const links = screen.getAllByRole("link");
    expect(links).toHaveLength(9);
  });

  it("marks Overview active only at the root path", () => {
    mockPathname = "/";
    render(<NavLinks />);
    const current = screen.getAllByRole("link", { current: "page" });
    expect(current).toHaveLength(1);
    expect(current[0]).toHaveAttribute("href", "/");
  });

  it("marks Board active on nested board routes", () => {
    mockPathname = "/board/issue-123";
    render(<NavLinks />);
    const current = screen.getAllByRole("link", { current: "page" });
    expect(current).toHaveLength(1);
    expect(current[0]).toHaveAttribute("href", "/board");
  });

  it("marks Automation active on nested automation routes", () => {
    mockPathname = "/automation/pr-fix-queue";
    render(<NavLinks />);
    const current = screen.getAllByRole("link", { current: "page" });
    expect(current).toHaveLength(1);
    expect(current[0]).toHaveAttribute("href", "/automation");
  });

  it("marks Attention active on the attention route", () => {
    mockPathname = "/attention";
    render(<NavLinks />);
    const current = screen.getAllByRole("link", { current: "page" });
    expect(current).toHaveLength(1);
    expect(current[0]).toHaveAttribute("href", "/attention");
  });

  it("does not mark Overview active on non-root paths", () => {
    mockPathname = "/board";
    render(<NavLinks />);
    const overview = screen.getByRole("link", { name: "Overview" });
    expect(overview).not.toHaveAttribute("aria-current");
  });

  it("applies rounded accent styling to the active link", () => {
    mockPathname = "/projects";
    render(<NavLinks />);
    const current = screen.getAllByRole("link", { current: "page" });
    expect(current[0].className).toContain("bg-accent");
    expect(current[0].className).toContain("rounded-md");
    expect(current[0].className).toContain("font-medium");
  });
});
