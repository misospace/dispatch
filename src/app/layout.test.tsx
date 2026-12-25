import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, within } from "@testing-library/react";
import { renderToString } from "react-dom/server";
import React from "react";

const versionLabel = "v0.2.1";

vi.mock("next/font/google", () => {
  function Inter() {
    // eslint-disable-next-line react/display-name
    return (props: { className?: string }) =>
      React.createElement("span", { className: props.className }, null);
  }
  return { Inter };
});

vi.mock("@/lib/version", () => ({
  getVersionLabel: () => versionLabel,
}));

vi.mock("@/lib/version-client", () => ({
  getClientVersionLabel: () => versionLabel,
}));

vi.mock("@/components/theme-toggle", () => ({
  ThemeToggle: function ThemeToggle() {
    return React.createElement("button", { "aria-label": "Switch to dark mode" }, "theme-toggle");
  },
}));

vi.mock("@/components/auth-controls", () => ({
  AuthControls: function AuthControls() {
    // Observable stub: the shell hands a server-rendered instance to both the
    // header cluster and the mobile menu, so tests can prove each slot got it.
    return React.createElement("div", { "data-testid": "auth-controls" });
  },
}));

vi.mock("next/link", () => ({
  default: function NavLink({
    href,
    children,
    ...rest
  }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { href: string; children: React.ReactNode }) {
    return React.createElement("a", { href, "data-nav": "true", ...rest }, children);
  },
}));

vi.mock("next/navigation", () => ({
  usePathname: () => "/",
}));

import RootLayout from "./layout";
import { resetCaches } from "@/lib/dispatch-env";

describe("RootLayout app shell", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
  });

  it("renders Dispatch logo link", () => {
    render(
      <RootLayout>
        <span />
      </RootLayout>,
    );
    expect(screen.getByText("Dispatch")).toBeInTheDocument();
  });

  it("renders desktop nav links on larger layouts", () => {
    const { container } = render(
      <RootLayout>
        <span />
      </RootLayout>,
    );
    const desktopNav = container.querySelector('nav[class*="xl:flex"]');
    expect(desktopNav).toBeTruthy();
    expect(desktopNav?.querySelectorAll("a").length).toBe(9);
  });

  it("marks the current route with aria-current on desktop nav", () => {
    const { container } = render(
      <RootLayout>
        <span />
      </RootLayout>,
    );
    const desktopNav = container.querySelector('nav[class*="xl:flex"]');
    const currentLinks = desktopNav?.querySelectorAll('a[aria-current="page"]');
    expect(currentLinks?.length).toBe(1);
    expect(currentLinks?.[0]?.getAttribute("href")).toBe("/");
  });

  it("renders children in the main content area", () => {
    render(
      <RootLayout>
        <div data-testid="page-content">Page content</div>
      </RootLayout>,
    );
    expect(screen.getByText("Page content")).toBeInTheDocument();
  });

  it("applies responsive padding classes to header container without width cap", () => {
    const { container } = render(
      <RootLayout>
        <span />
      </RootLayout>,
    );
    const headerDiv = container.querySelector("header > div");
    expect(headerDiv).toBeTruthy();
    expect(headerDiv?.className).not.toContain("max-w-screen-2xl");
    expect(headerDiv?.className).toContain("px-4");
    expect(headerDiv?.className).toContain("sm:px-6");
    expect(headerDiv?.className).toContain("lg:px-8");
  });

  it("applies responsive padding classes to main content without width cap", () => {
    const { container } = render(
      <RootLayout>
        <span />
      </RootLayout>,
    );
    const mainEl = container.querySelector("main");
    expect(mainEl).toBeTruthy();
    expect(mainEl?.className).not.toContain("max-w-screen-2xl");
    expect(mainEl?.className).toContain("px-4");
    expect(mainEl?.className).toContain("sm:px-6");
    expect(mainEl?.className).toContain("lg:px-8");
  });

  it("renders mobile nav toggle button", () => {
    const { container } = render(
      <RootLayout>
        <span />
      </RootLayout>,
    );
    const mobileToggle = container.querySelector('button[aria-label="Toggle navigation menu"]');
    expect(mobileToggle).toBeTruthy();
  });

  it("mobile nav toggle is inside a xl:hidden container", () => {
    const { container } = render(
      <RootLayout>
        <span />
      </RootLayout>,
    );
    const mobileContainer = container.querySelector('div[class*="xl:hidden"]');
    expect(mobileContainer).toBeTruthy();
  });

  it("mobile nav contains all primary nav links when open", () => {
    const { container } = render(
      <RootLayout>
        <span />
      </RootLayout>,
    );
    const toggle = container.querySelector('button[aria-label="Toggle navigation menu"]')!;
    fireEvent.click(toggle);
    const mobileNav = container.querySelector<HTMLElement>("nav.border-t")!;
    expect(mobileNav).toBeTruthy();
    for (const label of ["Overview", "Board", "Projects", "Agents", "Attention", "Automation", "Contributions"]) {
      expect(within(mobileNav).getByText(label)).toBeInTheDocument();
    }
  });

  it("mobile nav contains theme toggle and version label when open", () => {
    const { container } = render(
      <RootLayout>
        <span />
      </RootLayout>,
    );
    const toggle = container.querySelector('button[aria-label="Toggle navigation menu"]')!;
    fireEvent.click(toggle);
    const mobileNav = container.querySelector("nav.border-t");
    expect(mobileNav?.querySelector("button[aria-label='Switch to dark mode']")).toBeTruthy();
    expect(mobileNav?.querySelector("span")).toBeTruthy();
  });

  it("mobile menu renders the auth controls the shell hands it", () => {
    // The menu is a client component: the browser bundle cannot resolve the
    // server-only auth mode, so the shell must pass the server-rendered
    // AuthControls instance in as a prop (#1961 round-5 review).
    const { container } = render(
      <RootLayout>
        <span />
      </RootLayout>,
    );
    const toggle = container.querySelector('button[aria-label="Toggle navigation menu"]')!;
    fireEvent.click(toggle);
    const mobileNav = container.querySelector<HTMLElement>("nav.border-t")!;
    expect(within(mobileNav).getByTestId("auth-controls")).toBeInTheDocument();
  });

  it("renders theme toggle in desktop header", () => {
    const { container } = render(
      <RootLayout>
        <span />
      </RootLayout>,
    );
    const desktopToggle = container.querySelector(".ml-auto button[aria-label='Switch to dark mode']");
    expect(desktopToggle).toBeTruthy();
  });

  it("renders a GitHub link in the desktop header cluster", () => {
    const { container } = render(
      <RootLayout>
        <span />
      </RootLayout>,
    );
    const cluster = container.querySelector(".ml-auto");
    expect(cluster).toBeTruthy();
    const link = cluster?.querySelector("a[aria-label='Dispatch on GitHub']");
    expect(link).toBeTruthy();
    expect(link?.getAttribute("href")).toBe("https://github.com/misospace/dispatch");
    expect(link?.getAttribute("target")).toBe("_blank");
    expect(link?.getAttribute("rel")).toBe("noopener noreferrer");
    // The button (rendered as the anchor via Radix `asChild`) should
    // also carry the aria-label so SR users hear "Dispatch on GitHub"
    // regardless of which element receives focus.
    const labeled = cluster?.querySelector("a[aria-label='Dispatch on GitHub']");
    expect(labeled).toBeTruthy();
    expect(labeled?.getAttribute("title")).toBe("Dispatch on GitHub");
  });

  it("renders version label", () => {
    render(
      <RootLayout>
        <span />
      </RootLayout>,
    );
    expect(screen.getByText(versionLabel)).toBeInTheDocument();
  });

  it("hides version label and control cluster below sm so the header row fits narrow viewports", () => {
    // The mobile menu footer duplicates the version label, AuthControls, and
    // ThemeToggle; below sm the no-wrap header row must drop them or the row's
    // min-content width exceeds a 390px viewport (#1961 round-4 review).
    const { container } = render(
      <RootLayout>
        <span />
      </RootLayout>,
    );
    const version = container.querySelector("header > div > span");
    expect(version?.className).toContain("hidden");
    expect(version?.className).toContain("sm:inline");
    const cluster = container.querySelector(".ml-auto");
    expect(cluster?.className).toContain("hidden");
    expect(cluster?.className).toContain("sm:flex");
  });
});

describe("AGPL §13 source-offer footer link (dispatch#1721)", () => {
  beforeEach(() => {
    delete process.env.DISPATCH_SOURCE_OFFER_URL;
    resetCaches();
  });
  afterEach(() => {
    delete process.env.DISPATCH_SOURCE_OFFER_URL;
    resetCaches();
  });

  it("renders a Source code footer link when DISPATCH_SOURCE_OFFER_URL is set", () => {
    process.env.DISPATCH_SOURCE_OFFER_URL =
      "https://code.example.com/dispatch-source/tree/abc1234";
    const { container } = render(
      <RootLayout>
        <span />
      </RootLayout>,
    );
    const link = container.querySelector("footer a");
    expect(link?.textContent).toBe("Source code");
    expect(link?.getAttribute("href")).toBe(
      "https://code.example.com/dispatch-source/tree/abc1234",
    );
    expect(link?.getAttribute("target")).toBe("_blank");
    expect(link?.getAttribute("rel")).toBe("noopener noreferrer");
  });

  it("omits the footer entirely when DISPATCH_SOURCE_OFFER_URL is unset", () => {
    const { container } = render(
      <RootLayout>
        <span />
      </RootLayout>,
    );
    expect(container.querySelector("footer")).toBeNull();
    expect(screen.queryByText("Source code")).toBeNull();
  });
});

describe("theme initialization under CSP (dispatch#841)", () => {
  // The served document, not the jsdom-mangled DOM: renderToString emits the
  // exact <html>/<head> markup the browser receives (jsdom hoists and drops
  // the nested <head> when rendered into the test document).
  function servedHtml(): string {
    return renderToString(
      <RootLayout>
        <span />
      </RootLayout>,
    );
  }

  it("loads the migration shim and vendored theme controller before first paint, in order", () => {
    const html = servedHtml();
    const bodyIdx = html.indexOf("<body");
    expect(bodyIdx).toBeGreaterThan(-1);
    const shimIdx = html.indexOf('src="/theme-init.js"');
    const controllerIdx = html.indexOf('src="/vendor/misospace-ui/theme.js"');
    // Both must exist and sit in <head> (before <body>): classic scripts there
    // are render-blocking, so the theme class is applied before first paint.
    // Order matters: the shim must migrate before the controller hydrates.
    expect(shimIdx).toBeGreaterThan(-1);
    expect(controllerIdx).toBeGreaterThan(-1);
    expect(shimIdx).toBeLessThan(controllerIdx);
    expect(controllerIdx).toBeLessThan(bodyIdx);
    for (const srcIdx of [shimIdx, controllerIdx]) {
      const scriptTag = html.slice(html.lastIndexOf("<script", srcIdx), html.indexOf(">", srcIdx) + 1);
      // Render-blocking: no async/defer/module, and served from 'self'.
      expect(scriptTag).not.toMatch(/\b(async|defer|module)\b/);
    }
  });

  it("renders no inline script that the script-src 'self' policy would block", () => {
    // The policy (script-src 'self', no 'unsafe-inline'/hash/nonce — pinned in
    // middleware.test.ts) blocks every inline script. Asserting the header
    // string is what let #841 ship; this asserts the document instead: any
    // inline script reintroduced here is caught by this test.
    const html = servedHtml();
    const inlineScripts = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)]
      .map((m) => m[1].trim())
      .filter(Boolean);
    expect(inlineScripts).toEqual([]);
  });

  it("the migration shim hands the legacy preference to the shared key and writes no class", () => {
    // Fails if the shim stops migrating `dispatch-theme`, starts writing a
    // theme class itself (the vendored controller is the single writer), or
    // is emptied/renamed (dispatch#841/#1820).
    const src = readFileSync(resolve(process.cwd(), "public/theme-init.js"), "utf8");
    expect(src).toContain("dispatch-theme");
    expect(src).toContain("misospace-ui-theme");
    expect(src).toContain('removeItem("dispatch-theme")');
    expect(src).not.toMatch(/classList/);
  });
});
