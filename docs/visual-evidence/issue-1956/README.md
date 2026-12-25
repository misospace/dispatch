# Visual verification — issue #1956 / PR #1961

Rendered-layout verification for the full-window shell, active-route navigation
highlighting, and the responsive projects grid. This directory is the visual
evidence the linked issue requires ("test light and dark at 390, 768, 1440,
1920, 2560, 3440, and 5120 CSS pixels, including visual evidence").

## Environment

- Code head: `46b2e8fe451046685f84638a6f78c55f29bf2664` (branch
  `courier/misospace/dispatch/issue-1956`).
- Build: production build (`npm run build`, Next.js 16) served with
  `node .next/standalone/server.js`.
- Database: PostgreSQL (embedded, local), schema pushed from
  `prisma/schema.prisma`, seeded with one repository and 15 open sample issues
  spread across the six status columns so the shell renders with real content.
- Browser: headless Chromium (`@sparticuz/chromium` + `puppeteer-core`),
  viewport height 1000px.
- Theme control: `localStorage["misospace-ui-theme"]` set to `light` or `dark`
  before reload; the vendored Misospace theme controller applies the `ms-dark`
  class pre-paint (same mechanism the header theme toggle uses).

## Method

For each route (`/` and `/projects`), width (390, 768, 1440, 1920, 2560, 3440,
5120), and theme (light, dark):

1. Set the viewport to the target width.
2. Set the theme preference and reload so the controller applies it before paint.
3. Measure `document.documentElement.scrollWidth` vs `clientWidth`.
   `scrollWidth > clientWidth` means horizontal page overflow.
4. Record which navigation is visible (desktop `xl:flex` vs mobile menu) and the
   single `aria-current="page"` link.
5. Capture a viewport screenshot.

These are rendered-width measurements from a real layout engine, not class-name
assertions. The repository's unit tests in `src/app/layout.test.tsx` pin the
responsive class contract (no `max-w-screen-2xl` cap, responsive gutters); jsdom
has no layout engine, so rendered widths are verified here in a real browser.

## Results — route `/` (overview shell)

| width | theme | scrollWidth | clientWidth | overflow | nav | active route |
|---|---|---|---|---|---|---|
| 390 | light | 390 | 390 | 0px | mobile | `/` (1) |
| 390 | dark | 390 | 390 | 0px | mobile | `/` (1) |
| 768 | light | 768 | 768 | 0px | mobile | `/` (1) |
| 768 | dark | 768 | 768 | 0px | mobile | `/` (1) |
| 1440 | light | 1440 | 1440 | 0px | desktop | `/` (1) |
| 1440 | dark | 1440 | 1440 | 0px | desktop | `/` (1) |
| 1920 | light | 1920 | 1920 | 0px | desktop | `/` (1) |
| 1920 | dark | 1920 | 1920 | 0px | desktop | `/` (1) |
| 2560 | light | 2560 | 2560 | 0px | desktop | `/` (1) |
| 2560 | dark | 2560 | 2560 | 0px | desktop | `/` (1) |
| 3440 | light | 3440 | 3440 | 0px | desktop | `/` (1) |
| 3440 | dark | 3440 | 3440 | 0px | desktop | `/` (1) |
| 5120 | light | 5120 | 5120 | 0px | desktop | `/` (1) |
| 5120 | dark | 5120 | 5120 | 0px | desktop | `/` (1) |

## Results — route `/projects` (responsive grid)

| width | theme | scrollWidth | clientWidth | overflow | nav | active route |
|---|---|---|---|---|---|---|
| 390 | light | 390 | 390 | 0px | mobile | `/projects` (1) |
| 390 | dark | 390 | 390 | 0px | mobile | `/projects` (1) |
| 768 | light | 768 | 768 | 0px | mobile | `/projects` (1) |
| 768 | dark | 768 | 768 | 0px | mobile | `/projects` (1) |
| 1440 | light | 1440 | 1440 | 0px | desktop | `/projects` (1) |
| 1440 | dark | 1440 | 1440 | 0px | desktop | `/projects` (1) |
| 1920 | light | 1920 | 1920 | 0px | desktop | `/projects` (1) |
| 1920 | dark | 1920 | 1920 | 0px | desktop | `/projects` (1) |
| 2560 | light | 2560 | 2560 | 0px | desktop | `/projects` (1) |
| 2560 | dark | 2560 | 2560 | 0px | desktop | `/projects` (1) |
| 3440 | light | 3440 | 3440 | 0px | desktop | `/projects` (1) |
| 3440 | dark | 3440 | 3440 | 0px | desktop | `/projects` (1) |
| 5120 | light | 5120 | 5120 | 0px | desktop | `/projects` (1) |
| 5120 | dark | 5120 | 5120 | 0px | desktop | `/projects` (1) |

## Findings

- **No horizontal page overflow** at any of the 7 widths in either theme, on
  either route: `scrollWidth == clientWidth` in all 28 captures. The board route
  (`/board`) was also measured and showed 0px overflow.
- **Navigation breakpoint** switches correctly at `xl` (1280px): mobile menu at
  390/768, desktop nav at 1440+.
- **Dark theme** applies correctly: `ms-dark` class present and dark background
  in dark captures; absent with light background in light captures.
- **Active-route highlighting**: exactly one `aria-current="page"` link per page,
  pointing at the current route (`/` on overview, `/projects` on projects).
- **Full-width content**: at 5120px the header and main span the full viewport
  width (gutters are internal padding), with no width cap.

## Files

- `home-<width>-<theme>.png`, `projects-<width>-<theme>.png` — 28 screenshots.
- `metrics.json` — machine-readable measurements for all captures.