# Licensing and corresponding source

Dispatch is licensed under [AGPL-3.0-only](../LICENSE). Commercial and private use are permitted under its terms. Independent third-party components retain their respective licenses.

Distributors must convey required notices and complete corresponding source under the applicable licenses. Operators of modified versions supporting remote network interaction must prominently offer the actual deployed version's corresponding source to remote users at no charge under AGPL section 13. Provide the exact deployed modifications, required build and installation scripts and other required corresponding source; linking upstream main is not sufficient for a modified deployment. No secrets or unrelated repositories need to be published.

Canonical source: https://github.com/misospace/dispatch. Match releases to their exact source revision. Image license metadata describes Dispatch, not the independent OS packages or tools packaged with it.

The Prisma CLI ships inside the published images because the runner container starts with `prisma migrate deploy`. Its Studio feature pulled in elkjs 0.11.1 (EPL-2.0) through @prisma/studio-core 0.33.0, and a filesystem audit confirmed elkjs was present in both the runner and the MCP image before the fix. No Dispatch source code imports elkjs or @prisma/studio-core, and Studio has no role in either image.

No stable Prisma release omits that dependency: 7.10.1 is the newest 7.x, every @prisma/studio-core release up to 0.37.0 pins elkjs 0.11.1, and Prisma 8 exists only as release candidates. The shipped images therefore exclude Studio (dispatch#1723). Both Docker dependency stages replace @prisma/studio-core with an empty stub and delete elkjs. The stub is needed because the Prisma CLI loads Studio's data modules at startup, so simply deleting the package would break migrations at container boot. Running `prisma studio` inside a published image now fails with a module-not-found error; local development keeps Studio through `npm run db:studio`. The image build workflow asserts elkjs is absent from both image filesystems, and a repository test keeps the removal layer and the dependency chain pinned. When a stable Prisma release no longer depends on elkjs, the removal layer becomes inert and can be deleted; the workflow asserts stay as regression guards.

A dependency-tree relationship alone does not establish a combined work or complete redistribution compliance.

The app's visual language is vendored from the Misospace design system ([misospace/ui](https://github.com/misospace/ui)), an AGPL-3.0-only repository (dispatch#1820). The checked-in copies live under `vendor/misospace-ui/` with the upstream manifest and a pinned release digest, and `NOTICE` names the component, the version, and its license. Build and CI verify the vendored bytes against that pin; see [design-system.md](design-system.md).

## What CI verifies about the shipped artifacts

CI reads the artifacts back instead of trusting the build recipe (dispatch#1722). `scripts/license-verify.mjs` checks that:

- Both published images carry the full AGPL-3.0 text and the notice under `/usr/share/doc/dispatch`, and both declare the `org.opencontainers.image.licenses` label. The image copies are compared byte-for-byte with the tracked `LICENSE` and `NOTICE`, so a truncated or drifted copy fails.
- The Dockerfile stages copy the license files and set that label, so a build that drops them fails even before the image runs.
- The Helm chart declares `license: AGPL-3.0-only`, its `artifacthub.io/license` annotation says the same, and the bundled `common` dependency is pinned to an exact version that `charts/dispatch/Chart.lock` agrees with.

The image checks run in `.github/workflows/image.yaml`; the chart check runs there too, on every build. Run `node scripts/license-verify.mjs` to check everything a plain checkout can prove.

The build workflow pins the label value to `AGPL-3.0-only` in both metadata steps. `docker/metadata-action` otherwise copies GitHub's detected license id (`AGPL-3.0`) into `org.opencontainers.image.licenses`, and the build's `--label` flags override the Dockerfile `LABEL`, so the built image would carry the wrong id.

The chart gate proves declaration and pinning, not the dependency's own terms. It checks that `Chart.yaml` declares `license: AGPL-3.0-only`, that the `artifacthub.io/license` annotation agrees, that the `common` dependency is declared against the reviewed repository at an exact version, and that `Chart.lock` matches the declaration. Helm's lock digest hashes the dependency request, not the artifact bytes, so lock parity says nothing about what the upstream repository serves today. The dependency's terms are therefore a reviewed fact about the pinned version, re-checked on every bump: `common` 5.3.0's own `Chart.yaml` declares no license field, its package carries the upstream Apache-2.0 `LICENSE`, and bjw-s-labs/helm-charts is Apache-2.0 by its repository license (verified 2026-12-09 against the served `library/common-5.3.0.tgz`).

## What a release conveys

Every release publishes its own corresponding source: `dispatch-source-<version>.tar.gz`, built with `git archive` from the exact commit the tag points at and carrying `LICENSE` and `NOTICE`. That archive is bound to the commit — it *is* that revision's source. The release also carries `dispatch-provenance-<version>.json`, which names that commit, records the digest of the archive, and records the digests of both published images and the Helm chart as timestamped observations of the registry's mutable version tags (dispatch#1724). The image and chart digests are not a verified binding to that commit — a version tag can be repointed — so the provenance file says so in `registryObservations.note` rather than claiming more than it observed. `.github/workflows/publish-source.yml` writes both, and [operations.md](operations.md) is the check list for an operator who downloads them.

This closes the version-matching gap that a plain "canonical source" link leaves open: the archive for a release is that release's source, not whatever main happens to hold. It does not speak for a modified deployment, which owes its own corresponding source and its own section 13 offer.

Automating the section 13 offer for a modified deployment stays follow-up work. The gates check the license text and the license metadata, and the release assets convey the upstream source; none of them shows that a modified deployment has offered its source to remote users.
