/**
 * The `src/components/ui/` wrappers are the app's only `ms-*` consumer
 * (dispatch#1825). Two things are pinned here: each wrapper renders the
 * primitive classes instead of the old hand-rolled Tailwind strings, and every
 * class it renders actually exists in the vendored stylesheet and is actually
 * imported — so a typo, an upstream rename on the next pin bump, or a dropped
 * import fails a test instead of shipping unstyled components.
 */
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Badge } from "./badge";
import { Button } from "./button";
import { Card, CardContent, CardHeader, CardTitle } from "./card";
import { Input } from "./input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "./table";

const UI_DIR = "src/components/ui";
const PRIMITIVES_FILE = "vendor/misospace-ui/design/primitives.css";
const GLOBALS_FILE = "src/app/globals.css";

function repoFile(rel: string): string {
  return readFileSync(path.resolve(process.cwd(), rel), "utf8");
}

function classesIn(source: string): string[] {
  return [...source.matchAll(/\bms-[a-z0-9]+(?:-[a-z0-9]+)*/g)].map((m) => m[0]);
}

function classesDefinedIn(css: string): string[] {
  // Comments quote class names too; only selectors count as definitions.
  const selectors = css.replace(/\/\*[\s\S]*?\*\//g, "");
  return [...selectors.matchAll(/\.(ms-[a-z0-9]+(?:-[a-z0-9]+)*)/g)].map((m) => m[1]);
}

describe("ui wrappers render the vendored primitives", () => {
  it("composes ms-btn with the variant and size classes upstream documents", () => {
    expect(render(<Button>Save</Button>).getByText("Save").className).toBe("ms-btn");
    expect(render(<Button variant="outline" size="sm">Back</Button>).getByText("Back").className.split(" ")).toEqual(
      expect.arrayContaining(["ms-btn", "ms-btn-outline", "ms-btn-sm"]),
    );
    expect(render(<Button variant="destructive">Delete</Button>).getByText("Delete").className).toContain(
      "ms-btn-destructive",
    );
    expect(render(<Button variant="secondary">Copy</Button>).getByText("Copy").className).toContain("ms-btn-secondary");
    expect(render(<Button variant="ghost">Cancel</Button>).getByText("Cancel").className).toContain("ms-btn-ghost");
    expect(render(<Button variant="link">Docs</Button>).getByText("Docs").className).toContain("ms-btn-link");
    expect(render(<Button size="lg">Publish</Button>).getByText("Publish").className).toContain("ms-btn-lg");
    expect(render(<Button size="icon" aria-label="Close">x</Button>).getByLabelText("Close").className).toContain(
      "ms-btn-icon",
    );
  });

  it("keeps the asChild hand-off working, so a link carries the primitive", () => {
    const { getByText } = render(
      <Button variant="outline" asChild>
        <a href="https://example.test">GitHub</a>
      </Button>,
    );
    const link = getByText("GitHub");
    expect(link.tagName).toBe("A");
    expect(link.className).toContain("ms-btn");
    expect(link.className).toContain("ms-btn-outline");
  });

  it("keeps a call-site className alongside the primitive", () => {
    const className = render(<Badge className="bg-green-100 text-green-700">ok</Badge>).getByText("ok").className;
    expect(className).toContain("ms-badge");
    expect(className).toContain("bg-green-100");
    expect(render(<Button className="text-xs">Sync</Button>).getByText("Sync").className).toContain("text-xs");
  });

  it("composes ms-badge with its variants", () => {
    expect(render(<Badge>default</Badge>).getByText("default").className).toBe("ms-badge");
    for (const variant of ["secondary", "destructive", "outline"] as const) {
      expect(render(<Badge variant={variant}>{variant}</Badge>).getByText(variant).className).toContain(
        `ms-badge-${variant}`,
      );
    }
  });

  it("composes the card primitives", () => {
    const { container } = render(
      <Card>
        <CardHeader>
          <CardTitle>Title</CardTitle>
        </CardHeader>
        <CardContent>Body</CardContent>
      </Card>,
    );
    expect(container.querySelector(".ms-card")).not.toBeNull();
    expect(container.querySelector(".ms-card-header")).not.toBeNull();
    expect(container.querySelector(".ms-card-title")).not.toBeNull();
    expect(container.querySelector(".ms-card-content")).not.toBeNull();
  });

  it("composes ms-input", () => {
    expect(render(<Input aria-label="Filter" />).getByLabelText("Filter").className).toBe("ms-input");
  });

  it("composes ms-table and its scroll container", () => {
    const { container } = render(
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Name</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          <TableRow>
            <TableCell>Row</TableCell>
          </TableRow>
        </TableBody>
      </Table>,
    );
    const scroll = container.querySelector(".ms-table-scroll");
    expect(scroll).not.toBeNull();
    expect(scroll?.querySelector("table.ms-table")).not.toBeNull();
    // Head, cell, and row styling hangs off `.ms-table`, so those elements carry
    // no class of their own and pass a caller's className straight through.
    expect(container.querySelector("th")?.className).toBe("");
    expect(container.querySelector("td")?.className).toBe("");
  });
});

describe("ms-* usage is closed against the vendored stylesheet", () => {
  const wrapperFiles = readdirSync(path.resolve(process.cwd(), UI_DIR))
    .filter((name) => /\.tsx$/.test(name) && !/\.test\.tsx$/.test(name))
    .map((name) => `${UI_DIR}/${name}`);

  it("uses a class the vendored primitives actually define", () => {
    const defined = new Set(classesDefinedIn(repoFile(PRIMITIVES_FILE)));
    const used = new Set(wrapperFiles.flatMap((rel) => classesIn(repoFile(rel))));
    // A non-empty set is itself the assertion that the migration landed.
    expect(used.size).toBeGreaterThan(0);
    expect([...used].filter((cls) => !defined.has(cls))).toEqual([]);
  });

  it("imports the stylesheet that defines them, after the tokens", () => {
    const css = repoFile(GLOBALS_FILE);
    const tokensAt = css.indexOf('@import "../../vendor/misospace-ui/design/tokens.css"');
    const primitivesAt = css.indexOf('@import "../../vendor/misospace-ui/design/primitives.css"');
    expect(primitivesAt).toBeGreaterThan(tokensAt);
    // The wrappers own the classes; globals.css must not re-declare them.
    for (const used of new Set(wrapperFiles.flatMap((rel) => classesIn(repoFile(rel))))) {
      expect(classesDefinedIn(css)).not.toContain(used);
    }
  });
});
