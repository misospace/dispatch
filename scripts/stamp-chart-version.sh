#!/usr/bin/env bash
# Line-scoped stamp of the chart's top-level version for the manual release
# path. sed touches only the two column-0 version lines, so a YAML
# re-serializer (yq -i, js-yaml dump) cannot normalize the folded description
# scalar, and the anchors cannot match the indented dependency version. The
# caller validates the version format first (manual-release.yml), so the
# value carries no sed metachars. CI coverage: chart-stamp.test.ts.
set -euo pipefail

VERSION="${1:?usage: stamp-chart-version.sh <version> [chart.yaml path]}"
CHART="${2:-charts/dispatch/Chart.yaml}"

sed -i -E "s/^version: .*/version: ${VERSION}/; s/^appVersion: .*/appVersion: ${VERSION}/" "$CHART"
if ! grep -qx "version: ${VERSION}" "$CHART" || ! grep -qx "appVersion: ${VERSION}" "$CHART"; then
  echo "Chart.yaml stamp did not apply version ${VERSION} at the top level" >&2
  exit 1
fi