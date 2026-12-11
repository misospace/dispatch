#!/usr/bin/env python3
"""Assert the documented DATABASE_URL Secret wiring renders in both workloads.

secret-contract.md tells operators to pass DATABASE_URL as a secretKeyRef
through `controllers.main.containers.main.env` and `migrations.env`. Run
against a `helm template` render built with that fixture, this proves the
server Deployment and the migrate hook Job each carry exactly one
DATABASE_URL env entry in total, and that entry's valueFrom.secretKeyRef
names the given Secret and key. Any extra DATABASE_URL entry fails even
when one entry matches: Kubernetes applies the last duplicate, so a
literal or other-Secret value would silently win over the documented
wiring. The match is exact and counted per workload: a substring count
would pass when both references land in a single workload, and a prefix
Secret name (e.g. `dispatch-db-2` for `dispatch-db`) would pass too.

Workloads are selected by their chart labels, not by counting every
Deployment/Job in the render: an unrelated future chart addition (a second
hook Job, say) must not fail this gate, while a renamed or missing dispatch
workload must fail it loudly.
"""
import sys

import yaml


def fail(message):
    raise SystemExit(message)


if len(sys.argv) != 4:
    fail(f"usage: {sys.argv[0]} rendered.yaml secret-name key")

secret_name, secret_key = sys.argv[2], sys.argv[3]

with open(sys.argv[1], encoding="utf-8") as rendered_file:
    documents = [doc for doc in yaml.safe_load_all(rendered_file) if isinstance(doc, dict)]


def dispatch_workloads(kind, component=None):
    found = []
    for doc in documents:
        if doc.get("kind") != kind:
            continue
        labels = (doc.get("metadata") or {}).get("labels") or {}
        if labels.get("app.kubernetes.io/name") != "dispatch":
            continue
        if labels.get("app.kubernetes.io/component") != component:
            continue
        found.append(doc)
    return found


deployments = dispatch_workloads("Deployment")
jobs = dispatch_workloads("Job", "migrations")

if len(deployments) != 1:
    fail(
        "expected exactly 1 dispatch server Deployment "
        f"(label app.kubernetes.io/name=dispatch), found {len(deployments)}"
    )
if len(jobs) != 1:
    fail(
        "expected exactly 1 dispatch migrate Job "
        f"(label app.kubernetes.io/name=dispatch, component=migrations), found {len(jobs)}"
    )


def database_url_entries(pod_spec):
    entries = []
    for container in pod_spec.get("containers") or []:
        for env in container.get("env") or []:
            if env.get("name") == "DATABASE_URL":
                entries.append(env)
    return entries


def references_secret(env):
    ref = (env.get("valueFrom") or {}).get("secretKeyRef") or {}
    return ref.get("name") == secret_name and ref.get("key") == secret_key


for label, document in (("Deployment", deployments[0]), ("Job", jobs[0])):
    pod_spec = document["spec"]["template"]["spec"]
    entries = database_url_entries(pod_spec)
    if len(entries) != 1:
        fail(
            f"{label} carries {len(entries)} DATABASE_URL env entries; expected "
            "exactly 1, because Kubernetes applies the last duplicate"
        )
    if not references_secret(entries[0]):
        fail(
            f"{label} DATABASE_URL entry does not reference "
            f"{secret_name}/{secret_key} through valueFrom.secretKeyRef"
        )

print(
    f"secret wiring OK: Deployment and Job each carry one "
    f"{secret_name}/{secret_key} DATABASE_URL secretKeyRef"
)
