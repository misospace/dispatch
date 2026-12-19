#!/usr/bin/env python3
"""Assert the migrate hook Job's imagePullSecrets rendering.

Operators pull the migrate image from a private registry by naming existing
pull Secrets in `migrations.imagePullSecrets`. Run against a `helm template`
render, this proves the override lands the Secret reference under the Job's
spec.template.spec.imagePullSecrets, and that a default render (no override)
omits the field entirely — an empty list must never render an empty or
null imagePullSecrets entry.

Two modes:
  rendered.yaml                default render: the migrate Job must omit the field
  rendered.yaml secret-name    override render: the field must list that Secret

Workloads are selected by their chart labels, not by counting every Job in
the render: an unrelated future chart addition (a second hook Job, say) must
not fail this gate, while a renamed or missing dispatch workload must fail
it loudly.
"""
import sys

import yaml


def fail(message):
    raise SystemExit(message)


if len(sys.argv) not in (2, 3):
    fail(f"usage: {sys.argv[0]} rendered.yaml [secret-name]")

secret_name = sys.argv[2] if len(sys.argv) == 3 else None

with open(sys.argv[1], encoding="utf-8") as rendered_file:
    documents = [doc for doc in yaml.safe_load_all(rendered_file) if isinstance(doc, dict)]

jobs = []
for doc in documents:
    if doc.get("kind") != "Job":
        continue
    labels = (doc.get("metadata") or {}).get("labels") or {}
    if labels.get("app.kubernetes.io/name") != "dispatch":
        continue
    if labels.get("app.kubernetes.io/component") != "migrations":
        continue
    jobs.append(doc)

if len(jobs) != 1:
    fail(
        "expected exactly 1 dispatch migrate Job "
        "(label app.kubernetes.io/name=dispatch, component=migrations), "
        f"found {len(jobs)}"
    )

pod_spec = jobs[0]["spec"]["template"]["spec"]

if secret_name is None:
    if "imagePullSecrets" in pod_spec:
        fail(
            "default render must omit imagePullSecrets on the migrate Job, "
            f"found {pod_spec['imagePullSecrets']!r}"
        )
    print("imagePullSecrets OK: default render omits the field on the migrate Job")
else:
    pull_secrets = pod_spec.get("imagePullSecrets") or []
    names = [
        entry.get("name") if isinstance(entry, dict) else entry
        for entry in pull_secrets
    ]
    if secret_name not in names:
        fail(
            f"migrate Job imagePullSecrets does not reference {secret_name}; "
            f"found {names}"
        )
    print(f"imagePullSecrets OK: migrate Job references {secret_name}")
