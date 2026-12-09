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
release. `Publish Source` reads the image and chart digests back out of the registry,
so the provenance file records digests that were observed, not digests that were
assumed. It waits for all three, and if one never appears it publishes nothing and
fails with the missing name. Re-run it for that tag once the workflow that publishes
the missing artifact succeeds.

The source archive is built with `git archive` from the exact commit the tag points
at. Ownership is normalized to uid 0 and gid 0 with no user or group names, every
entry carries the commit time, and the gzip header holds no build timestamp. Two runs
on the same commit produce the same bytes, so a published digest stays checkable. The
archive carries the tracked source with `LICENSE` and `NOTICE` inside it.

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

Check that the archive is the tagged revision:

```bash
tar -xzf "dispatch-source-${VERSION}.tar.gz"
node -p "require(\"./dispatch-${VERSION}/package.json\").version"   # prints <version>
git ls-remote "https://github.com/${REPO}" "refs/tags/${TAG}"       # first field is the commit
jq -r .commit "dispatch-provenance-${VERSION}.json"                 # must match
```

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
jq -r '.image.digest, .mcpImage.digest, .chart.digest' "dispatch-provenance-${VERSION}.json"
```

`docker buildx imagetools inspect` prints the same digest for the images. For a
running cluster, compare the image digest the node actually pulled
(`kubectl get pod -o jsonpath='{.status.containerStatuses[*].imageID}'`) with the
provenance value.

## Accepting an upstream release

Accepting a release is an operator decision, and the checks above are its evidence.
After they pass:

1. Deploy by digest, not by a moving tag. Pin the image digest in your values and the
   chart digest in whatever records your installations.
2. Keep the archive and the provenance file with the deployment record. Together they
   state which source revision that installation runs, which is what an AGPL section
   13 source offer has to point at. See [licensing.md](licensing.md).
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
safe: either it predates this contract or `Publish Source` failed. Run
`Publish Source` for that tag, and treat the artifacts as accepted only once the
checks above pass.
