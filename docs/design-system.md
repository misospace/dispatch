# Design system (vendored misospace/ui)

Dispatch borrows its visual language from the shared Misospace design
system ([misospace/ui](https://github.com/misospace/ui)). The design system
ships plain files only: two CSS files and one theme script. It is not a
package you install and not a service you call. Dispatch copies the released
files into this repository and serves them from there (dispatch#1820).

Vendored code means: files from another repository, checked in, unmodified,
with their origin recorded.

## What is vendored and where

| Path | Role |
| --- | --- |
| `vendor/misospace-ui/PIN.json` | The pin: exact version, release URL, and the SHA-256 digest of the release tarball. |
| `vendor/misospace-ui/manifest.json` | Upstream-generated list of shipped files with each file's SHA-256, SRI string, and byte size. Do not edit it. |
| `vendor/misospace-ui/design/tokens.css` | Every `--ms-*` custom property: colors for both themes, typography, spacing, radii, and status/priority badge colors. |
| `vendor/misospace-ui/design/primitives.css` | The `ms-*` classes: button, badge, card, input, table. The wrappers in `src/components/ui/` use them (dispatch#1825). |
| `vendor/misospace-ui/design/theme.js` | The shared theme controller. It is the single writer of the `ms-dark` class. |
| `public/vendor/misospace-ui/theme.js` | Byte-identical serving mirror of the controller. The CSP forbids inline scripts, so it must load as a same-origin file. |

`src/app/globals.css` imports both CSS files into the Tailwind build. The
`@theme inline` block maps each semantic Tailwind color (`background`, `card`,
`primary`, and the rest) and the radius scale onto `--ms-*` tokens. The old
local palette and the legacy `.dark` rules are gone. `dark:` utility variants
follow `.ms-dark` through `@custom-variant`. `tokens.css` loads first, because
the primitive classes resolve their colors from `--ms-*`.

`primitives.css` is imported into the `components` layer, and a component must
use an `ms-*` class in the same change that adds the import. The wrappers in
`src/components/ui/` are that user: `Button`, `Badge`, `Card`, `Input`, and
`Table` render the primitive classes instead of their own Tailwind strings.
Unused rules must not ship in the app bundle, so the pair is pinned twice.
`misospace-ui-vendor.test.ts` pins the import and its layer, and
`src/components/ui/ms-primitives.test.tsx` pins the classes and checks each
one against the vendored file.

The layer annotation is not decoration. Tailwind orders the cascade as theme,
base, components, utilities, and a rule with no layer beats every layer,
whatever its specificity. An unlayered import would let `.ms-badge` win over a
caller's `bg-green-100`, and `.ms-table th` over a caller's `w-8`. Inside the
components layer the primitives give the base look and a call-site utility
still wins, which is what these wrappers did when they were built from
utilities alone.

One visual change comes with the classes. `.ms-btn` spaces its children with a
gap, so an icon inside a button no longer needs a margin utility.

Attribution: `NOTICE` names the vendored component and its license
(AGPL-3.0-only). See [licensing.md](licensing.md).

## How integrity works

Two layers, and a mismatch always fails the operation:

1. The tarball. `PIN.json` pins the SHA-256 of the release tarball. You record
   that digest from the release's published `.sha256` asset at pin time. The
   update flow compares every download against this consumer-pinned value. It
   never falls back to the digest asset that travels with the download: an
   attacker who can replace the tarball can replace that file too.
2. The files inside. `manifest.json` maps each shipped file to its SHA-256 and
   size. The update flow checks every extracted file against it before writing
   anything. Path traversal in the archive or the manifest is rejected.

The gate runs in three places:

- `npm run build` runs it first (`prebuild` in `package.json`). A drifted or
  truncated vendored file fails the Next build.
- `npm run test` runs it (`misospace-ui-vendor.test.ts`), including a
  wrong-digest rejection test and a drift test on a copied tree.
- `node scripts/misospace-ui-vendor.mjs verify` runs it by hand. It is offline
  and uses Node builtins only.

`verify` proves internal agreement: the tree matches the checked-in manifest,
the manifest matches the pin, and nothing unverified rides along. A manifest
and payload edited together still pass it — offline, there is nothing else to
compare against. `node scripts/misospace-ui-vendor.mjs reanchor` closes that
gap when you spend the network: it downloads the pinned release, checks the
tarball against `PIN.json`, and requires the checked-in tree to be
byte-identical to the payload inside the tarball.

## How to update the pin

Never track a floating tag. Bump the version in a normal PR, and move the
version and the digest together in that same PR. Pin updates are a manual,
deliberate step: Renovate does not propose them because it cannot derive the
new digest, and a version-only PR would leave the pin and payload stale and
the verify gate red until step 3 runs. Keep it manual until the digest can
travel with the version automatically.

1. Open the new release on GitHub and read its notes. Treat anything marked
   BREAKING as a contract change, and read `docs/integration.md` upstream for
   the same version.
2. Download the digest asset and read the value:
   `https://github.com/misospace/ui/releases/download/v<X.Y.Z>/misospace-ui-<X.Y.Z>.tar.gz.sha256`
3. Run the update in this repository:

   ```bash
   node scripts/misospace-ui-vendor.mjs update --version <X.Y.Z> --digest <64-hex-digest>
   ```

   The command downloads the tarball, checks it against the digest you passed,
   checks every file against the manifest inside, and rewrites the vendored
   tree plus `PIN.json` and the public mirror. A digest mismatch stops it with
   a non-zero exit and writes nothing.
4. Review the diff. It must touch only `vendor/misospace-ui/`,
   `public/vendor/misospace-ui/theme.js`, and `PIN.json` fields. Then run
   `npm run check` and `npm run test`, and open the PR.

## Theme contract

- The vendored controller owns one storage key, `misospace-ui-theme`, with the
  values `light`, `dark`, and `system`. `system` means "no override": the page
  follows `prefers-color-scheme`, including changes made while it is open. An
  explicit choice ignores later OS changes. A stored value outside the three
  counts as absent.
- The controller toggles the `ms-dark` class on `<html>`. It is the only theme
  class writer. Nothing else may add or remove a theme class.
- `src/app/layout.tsx` loads two classic scripts synchronously in `<head>`, so
  the class lands before first paint (the dispatch#841 rule): first
  `/theme-init.js`, then `/vendor/misospace-ui/theme.js`.
- `/theme-init.js` is a migration shim, not a theme writer. It copies a legacy
  `dispatch-theme` value (`light`/`dark`, the pre-#1820 key) into
  `misospace-ui-theme` and removes the legacy key. A valid value under the
  shared key always wins over a conflicting legacy value, because it is the
  user's newer choice. A corrupt shared value is repaired from a valid legacy
  value. The shim writes no class.
- `src/components/theme-toggle.tsx` calls `window.msTheme.toggle()` and follows
  the `ms-dark` class, so its icon always matches the applied theme — including
  an OS change made while the page is open under `system`. It keeps no theme
  state of its own beyond the icon.
- `src/middleware.ts` serves both scripts without auth in OIDC mode, by exact
  path, so the login page themes correctly before sign-in. New vendored asset
  paths need an explicit entry there. Do not widen these entries to a prefix.

## Badge colors

Status and priority badge colors come from the shared per-theme tokens
(`--ms-status-*`, `--ms-priority-*`). `src/types/index.ts` keeps only the
label-to-token map (`LABEL_COLOR_TOKENS`); hardcoding a color value there is
the regression #1820 removes. `src/components/issue-card.tsx` sets one custom
property, `--label-color`, and the `.label-tint` class in `globals.css` paints
token-colored text on a 12% tint of the same color.

The upstream tokens pass WCAG AA contrast on that tint in both themes. Do not
retune the shared values locally. If a token fails in a new usage, report it
upstream. Always keep the text label with the color.

Lane badge colors are separate: they come from operator lane config, not from
the shared tokens.
