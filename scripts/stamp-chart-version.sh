#!/usr/bin/env bash
# Line-scoped stamp of the chart's top-level version for the manual release
# path. sed touches only the two column-0 version lines, so a YAML
# re-serializer (yq -i, js-yaml dump) cannot normalize the folded description
# scalar, and the anchors cannot match the indented dependency version. The
# version is validated here, not only by the caller, so it can never carry a
# sed or grep metacharacter. CI coverage: chart-stamp.test.ts.
set -euo pipefail

VERSION="${1:?usage: stamp-chart-version.sh <version> [chart.yaml path]}"
CHART="${2:-charts/dispatch/Chart.yaml}"

# Same shape the release workflows accept: digits, dots, and the semver
# pre-release suffix. A rejected version never reaches sed or grep.
if [[ ! "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+([-.][0-9A-Za-z.-]+)?$ ]]; then
  echo "Invalid version: ${VERSION}" >&2
  exit 1
fi

# The in-place flag is not portable (GNU and BSD sed disagree on its form), so
# write to a sibling temp file and copy it back over the chart. Copying keeps
# the chart's own permissions and inode instead of the temp file's. The
# expressions need no extended regex, so plain sed runs the same on both.
TMP="$(mktemp "${CHART}.XXXXXX")"
trap 'rm -f "$TMP"' EXIT
sed "s|^version: .*|version: ${VERSION}|; s|^appVersion: .*|appVersion: ${VERSION}|" "$CHART" > "$TMP"
cat "$TMP" > "$CHART"

if ! grep -Fqx "version: ${VERSION}" "$CHART" || ! grep -Fqx "appVersion: ${VERSION}" "$CHART"; then
  echo "Chart.yaml stamp did not apply version ${VERSION} at the top level" >&2
  exit 1
fi
