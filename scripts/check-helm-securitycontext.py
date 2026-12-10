#!/usr/bin/env python3
"""Assert the chart renders pod- and container-level securityContext everywhere.

Run against a `helm template` render of charts/dispatch. With no override file
the chart defaults must carry the hardened floor (runAsNonRoot, RuntimeDefault
seccomp, dropped capabilities). With an override file, every rendered context
must equal the chart defaults deep-merged with that file, which proves values
flow through to both the Deployment and the migrate hook Job and that nothing
is silently dropped or merged stale.
"""
import copy
import sys
from pathlib import Path

import yaml


def fail(message):
    raise SystemExit(message)


USAGE = f"usage: {sys.argv[0]} rendered.yaml [override-values.yaml]"
CHART_VALUES = Path(__file__).resolve().parent.parent / "charts" / "dispatch" / "values.yaml"

if len(sys.argv) not in (2, 3):
    fail(USAGE)

with open(sys.argv[1], encoding="utf-8") as rendered_file:
    documents = [doc for doc in yaml.safe_load_all(rendered_file) if isinstance(doc, dict)]

overrides = {}
if len(sys.argv) == 3:
    with open(sys.argv[2], encoding="utf-8") as override_file:
        overrides = yaml.safe_load(override_file) or {}


def deep_merge(base, extra):
    merged = copy.deepcopy(base)
    for key, value in extra.items():
        if isinstance(value, dict) and isinstance(merged.get(key), dict):
            merged[key] = deep_merge(merged[key], value)
        else:
            merged[key] = copy.deepcopy(value)
    return merged


values = deep_merge(yaml.safe_load(CHART_VALUES.read_text(encoding="utf-8")) or {}, overrides)
expected = {
    "deployment pod": values["controllers"]["main"]["pod"]["securityContext"],
    "main container": values["controllers"]["main"]["containers"]["main"]["securityContext"],
    "job pod": values["migrations"]["podSecurityContext"],
    "migrate container": values["migrations"]["securityContext"],
}


deployment = next(
    (
        item
        for item in documents
        if item.get("kind") == "Deployment"
        and item.get("metadata", {}).get("labels", {}).get("app.kubernetes.io/controller") == "main"
    ),
    None,
)
if deployment is None:
    fail("rendered YAML does not contain the main Deployment")
job = next((item for item in documents if item.get("kind") == "Job"), None)
if job is None:
    fail("rendered YAML does not contain the migrate hook Job (migrations.enabled?)")


def container(doc, name):
    found = next(
        (item for item in doc["spec"]["template"]["spec"]["containers"] if item.get("name") == name),
        None,
    )
    if found is None:
        fail(f"{doc['metadata']['name']} has no {name} container")
    return found


targets = {
    "deployment pod": deployment["spec"]["template"]["spec"],
    "main container": container(deployment, "main"),
    "job pod": job["spec"]["template"]["spec"],
    "migrate container": container(job, "migrate"),
}

for label, spec in targets.items():
    rendered = spec.get("securityContext") or {}
    want = expected[label] or {}
    if rendered != want:
        fail(f"{label} securityContext mismatch\n  expected: {want}\n  rendered: {rendered}")

if not overrides:
    for label in ("deployment pod", "job pod"):
        context = expected[label]
        if context.get("runAsNonRoot") is not True:
            fail(f"{label} must set runAsNonRoot: true")
        if context.get("seccompProfile", {}).get("type") != "RuntimeDefault":
            fail(f"{label} must set seccompProfile.type: RuntimeDefault")
    for label in ("main container", "migrate container"):
        context = expected[label]
        if context.get("allowPrivilegeEscalation") is not False:
            fail(f"{label} must set allowPrivilegeEscalation: false")
        if "ALL" not in (context.get("capabilities", {}) or {}).get("drop", []):
            fail(f"{label} must drop ALL capabilities")

print("Helm securityContext defaults and override flow-through passed")
