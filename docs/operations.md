# Release artifacts and acceptance

Each Dispatch release publishes a fixed set of artifacts. Download them, check the
digests, then deploy. Do not deploy an artifact whose digest does not match the
release's provenance file.

## What a release publishes

| Artifact | Name | Published by |
| --- | --- | --- |
| Source archive | `dispatch-source-<version>.tar.gz` (release asset) | `.github/workflows/publish-source.yml` |
| Provenance file | `dispatch-provenance-<version>.json` (release asset) | `.github/workflows/publish-source.yml` |
| Runner image | `ghcr.io/misospace/dispatch:<version>` | `.github/workflows/image.yaml` |
| MCP image | `ghcr.io/misospace/dispatch-mcp:<version>` | `.github/workflows/image.yaml` |
| Helm chart | `oci://ghcr.io/misospace/charts/dispatch:<version>` | `.github/workflows/publish-chart.yaml` |

A release tag is cut when the standing release pull request merges. The image build
starts from the tag, and the chart and the source assets start from the published
release. `Publish Source` attaches the source archive as soon as it is packaged,
before it resolves any digest, so the corresponding source is conveyed even if a
sibling artifact never publishes. The provenance file is the part that needs every
digest: it reads the image and chart digests back out of the registry and waits for
all three. If one never appears, the run fails with the missing name, the release
keeps the source archive, and no provenance claim is made. Re-run it for that tag
once the workflow that publishes the missing artifact succeeds.

Source availability and provenance completeness are therefore separate: a release can
carry its source archive and still lack a provenance file when a digest never
resolves. An asset that is already on the release is never blindly replaced — the
source archive is verified byte-for-byte against what the run would publish, and an
existing provenance record is checked for a conflicting binding before anything is
overwritten.

The source archive is built with `git archive` from the exact commit the tag points
at. Ownership is normalized to uid 0 and gid 0 with no user or group names, every
entry carries the commit time, and the gzip header holds no build timestamp. Two runs
on the same commit produce the same bytes, so a published digest stays checkable. The
archive carries the tracked source with `LICENSE` and `NOTICE` inside it.

The provenance file is a timestamped observation, not a verified build provenance. It
records the source archive and the commit it was built from — a real binding, because
the archive is `git archive` of that exact commit — and the image, MCP-image, and
chart digests as they resolved from the registry's *mutable* version tags at
`generatedAt`. A version tag can be repointed to a different artifact, so the file does
not claim those digests were built from that commit; the record says exactly this in
`registryObservations.note`. Read the digests as "what the version tags pointed to when
observed", and deploy by digest.

## Checking a downloaded release

`gh`, `jq`, `curl` and `sha256sum` are enough. Set the version once:

```bash
VERSION=0.5.77
TAG="v${VERSION}"
REPO=misospace/dispatch
```

Download both assets and check the archive against the provenance file:

```bash
gh release download "$TAG" --repo "$REPO" --pattern 'dispatch-*' --clobber
jq -r '"\(.source.sha256)  \(.source.name)"' "dispatch-provenance-${VERSION}.json" | sha256sum --check
```

Check the archive's version stamp and that the provenance file names the same commit
the tag points at:

```bash
tar -xzf "dispatch-source-${VERSION}.tar.gz"
node -p "require(\"./dispatch-${VERSION}/package.json\").version"   # prints <version>
git ls-remote "https://github.com/${REPO}" "refs/tags/${TAG}"       # first field is the commit
jq -r .source.commit "dispatch-provenance-${VERSION}.json"          # must match
```

This check proves two things: the archive is stamped with the release version, and the
provenance file names the same commit the tag points at. It does not re-derive the
archive from Git or compare every file inside it. The `Publish Source` packaging step
already verified the archive carries every tracked file plus `LICENSE` and `NOTICE`,
and that `git archive` reproduces it byte-for-byte from the tagged commit.

Dispatch release tags are lightweight, so that first field is the commit itself. Ask
for `refs/tags/${TAG}^{}` instead if a tag is ever annotated, since the plain name then
names the tag object.

Check the registry digests the same way for the image, the MCP image and the chart.
The digest is the manifest's own identity, so this needs no pull and no login:

```bash
registry_digest() { # registry_digest <path> <reference>
  token=$(curl -fsS "https://ghcr.io/token?service=ghcr.io&scope=repository:$1:pull" | jq -r .token)
  curl -fsSIL -H "Authorization: Bearer ${token}" \
    -H 'Accept: application/vnd.oci.image.index.v1+json, application/vnd.oci.artifact.manifest.v1+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.docker.distribution.manifest.v2+json' \
    "https://ghcr.io/v2/$1/manifests/$2" | tr -d '\r' | grep -i '^docker-content-digest:'
}
registry_digest misospace/dispatch "$VERSION"
registry_digest misospace/dispatch-mcp "$VERSION"
registry_digest misospace/charts/dispatch "$VERSION"
jq -r '.registryObservations.image.digest, .registryObservations.mcpImage.digest, .registryObservations.chart.digest' "dispatch-provenance-${VERSION}.json"
```

`docker buildx imagetools inspect` prints the same digest for the images. For a
running cluster, compare the image digest the node actually pulled
(`kubectl get pod -o jsonpath='{.status.containerStatuses[*].imageID}'`) with the
provenance value. These digests are what the version tags resolved to when the
provenance file was written; because the tags are mutable, re-read them if you need to
confirm what they point to now.

## Migration lock windows during deploy

`prisma migrate deploy` runs each migration in one transaction. A migration that takes a table lock blocks writes to that table while it builds. Reads are not blocked. An ordinary `CREATE INDEX` takes such a lock. Prisma Migrate cannot run `CREATE INDEX CONCURRENTLY`, because that command is forbidden inside a transaction block.

The window lands differently on each deploy path:

- Docker entrypoint: migrations run before the server process starts. No application traffic waits on the lock.
- Helm chart: the `pre-install`/`pre-upgrade` migrate Job (`charts/dispatch/templates/migrate-job.yaml`) runs before the new replicas replace the old ones. The old replicas keep serving, so writes to a locked table pause for the duration of the build.

dispatch#1857 is one example. It adds `(issueId, action, createdAt DESC)` to `AuditLog` with an ordinary `CREATE INDEX`. On a Helm upgrade, `AuditLog` writes pause while that index builds. Before you upgrade to a release whose migrations touch a large table, read the migration SQL under `prisma/migrations/` for a table lock, and plan the upgrade around the pause.

## Accepting an upstream release

Accepting a release is an operator decision, and the checks above are its evidence.
After they pass:

1. Deploy by digest, not by a moving tag. Pin the image digest in your values and the
   chart digest in whatever records your installations.
2. Keep the archive and the provenance file with the deployment record. They record the
   source revision the tag named, and the digests the version tags pointed to at
   `generatedAt`. They do not prove that a running installation executes that source.
   A version tag can be repointed, and every check above can still pass. To know what
   an installation runs, compare the digest you pinned in step 1 with the image digest
   the node pulled (the `imageID` read above). An AGPL section 13 source offer has to
   point at the source of the build you distribute. Store the archive, the pinned
   digest, and that comparison together. See [licensing.md](licensing.md).
3. Read `LICENSE` and `NOTICE` inside the archive. Both images also carry them under
   `/usr/share/doc/dispatch`.
4. Re-check the third-party terms that moved in this release. The chart's `common`
   dependency and the Prisma CLI inside the images are the ones this repository
   tracks; [licensing.md](licensing.md) records the current facts and how they are
   verified.
5. Record the accepted digests and the date you accepted them. A release you run
   without a recorded digest is a release you cannot prove you audited.

If any check fails, do not deploy that artifact. Open an issue in
[misospace/dispatch](https://github.com/misospace/dispatch) with the release tag and
the digest you saw.

A release with no `dispatch-provenance-<version>.json` asset is unverified rather than
safe: either it predates this contract or `Publish Source` failed to observe every
digest. The source archive may still be present, since it is attached before the
digests are resolved. Run `Publish Source` for that tag to complete the provenance, and
treat the artifacts as accepted only once the checks above pass.
