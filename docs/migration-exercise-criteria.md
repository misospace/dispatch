# Migration exercise criteria (#1931)

## Problem

The `database-migrations` CI job exercises migrations against a copy of the
production schema: a database that already carries the production schema and
production-shaped rows, rewound to the pre-migration state, so each migration
runs the way a production instance would run it — against real rows, not an
empty database. The harness is `scripts/migration-copy-exercise.sh`; one
invocation exercises one migration.

Not every migration needs that exercise. This document states when a migration
may skip it, so a skip is a recorded decision rather than a cost-driven
omission.

## The criterion

A migration does **not** need a production-copy exercise when every statement
in its `migration.sql` is one of:

- creates a new table, type, or sequence — including that table's own indexes,
  constraints, and foreign keys: the table is new and empty, so nothing it
  declares validates a pre-existing row;
- adds a new enum value (`ALTER TYPE ... ADD VALUE`);
- adds a column that leaves every pre-existing row in its **unrecorded** state:
  nullable (implicitly `NULL`), or `NOT NULL` with a default that records the
  absence of history rather than a fact about it (empty array, `0`, `false`, an
  `UNKNOWN` sentinel);
- creates a new **non-unique** index that cannot fail while evaluating the
  rows it is built on: every indexed expression is a bare column reference
  (the `ASC`/`DESC`/`NULLS FIRST`/`NULLS LAST` modifiers and `INCLUDE` payload
  columns never evaluate a value), and any `WHERE` predicate is a bare value
  test on a column (`col > 5`, `col ~ '…'`, `col IS NOT NULL`), which
  evaluates to true, false, or unknown for every row without erroring. An
  index never rejects a row, but rejection is not the only way a build fails —
  the build evaluates its expressions and predicate against every existing
  row, so an expression with a function, operator, cast, or arithmetic can
  error on a row even in a non-unique index: `(1 / col)` fails on a row whose
  `col` is `0`, `(col::numeric)` on a row that is not numeric — succeeding on
  an empty table, failing on a populated one. Such an expression index, and a
  partial index whose predicate contains anything beyond a bare value test, do
  not qualify and need an exercise;
- adds a unique index, foreign key, or check constraint whose **only** subject
  is a column this same migration adds as **nullable**, in a form that
  demonstrably accepts `NULL` for every pre-existing row: an ordinary
  (`NULLS DISTINCT`) unique index, which counts `NULL` as distinct; a foreign
  key, which ignores `NULL`; or a check whose predicate is a bare value test on
  the column (`col ~ '…'`, `col > 5`), which evaluates to unknown — and so
  passes — for `NULL`. Forms that do **not** qualify even with a nullable
  subject: a `NULLS NOT DISTINCT` unique index, which treats the pre-existing
  `NULL`s as duplicates; and any check predicate that can evaluate to `FALSE`
  for `NULL` — a `NOT NULL` test, or a wrapper such as `COALESCE(col, 0) > 0`,
  rejects every pre-existing row.

and the migration never:

- drops, renames, retypes, or relaxes (`DROP NOT NULL` / `DROP DEFAULT`) an
  existing column, index, table, or constraint;
- rewrites existing rows (`UPDATE`, `DELETE`, or a back-fill of a meaningful
  value into rows that predate the migration).

Anything else does not qualify. The important case is the **data-dependent**
addition: a unique index, primary key, foreign key, check or exclusion
constraint, or `NOT NULL` that inspects pre-existing row values, or an index
whose expression or predicate evaluates a function, operator, cast, or
arithmetic against them. It does not qualify wherever it lands — on an
existing column; on a column this migration adds `NOT NULL` with a default,
because every pre-existing row then carries that one value; or, for
`NOT NULL`, without a default at all. The next section explains why an empty
database cannot prove these safe.

## Why the criterion is sufficient

The exercise proves four things about a migration running on real rows: the
migration's objects land, pre-existing rows survive with their values intact,
nothing is back-filled, and the table keeps every structure the migration does
not own. A row-independent migration rewrites no row, so "rows survive with
their values intact" and "nothing is back-filled" are vacuously true, and the
structure it owns is the structure it just added. What remains to prove is that
the migration's DDL is valid — and the empty-database deploy step at the top of
the same job proves exactly that, against every migration in the set.

That is also the boundary of what the empty-database deploy proves. An empty
database has no rows: it proves a migration's DDL is *valid* — the statements
parse, the types resolve, the objects can be created — but it proves nothing
about *compatibility with existing rows*. A unique index, primary key, foreign
key, check constraint, or `NOT NULL` inspects the rows it is applied to, and
an index build evaluates its expressions and predicate against them. The same
DDL succeeds on an empty table and fails on a production instance whose rows
carry duplicate values, orphan references, values that break the check,
`NULL`s the constraint forbids, or a zero that makes `(1 / col)` error —
passing CI and then blocking the production deploy. Only the production-copy
exercise runs a migration against rows that could violate it, which is why the
exemption stops at additions that cannot depend on a row's value.

The exercise earns its cost for migrations that **touch or validate existing
data**: those that drop or retype a column, relax a constraint, rewrite rows,
or add an object that validates pre-existing row values. Those are exactly the
migrations the criterion excludes, and they are the ones the harness exercises.

A `NOT NULL` column whose default stamps a value that is *not* an absence marker
(for example `CURRENT_TIMESTAMP`) is a gray area: it hands every legacy row a
value the migration chose. The criterion treats it as qualifying only when the
stamped value records absence. Migrations carrying a time-based default predate
this document and are recorded below rather than re-exercised.

## Applying the criterion to a new migration

Classify the migration at review time by reading its `migration.sql`:

- **Qualifies** (row-independent): no exercise is needed. Say so in the PR so
  the skip is visible; nothing else is required.
- **Does not qualify** (touches or validates existing data): add an exercise.
  Write a seed script (production-shaped rows for the target table), a revert
  script (drop the migration's objects and its `_prisma_migrations` record),
  and a verification script (the migration's guarantees), then add one
  `migration-copy-exercise.sh` invocation to the `database-migrations` job.
  Where the migration must run for the first time only after the seeds and a
  structure snapshot are in place, mark it applied with `--resolve-marker`; the
  script header documents the ordering constraint that places on later
  migrations.

The empty-database deploy step keeps proving the DDL of every migration,
qualifying or not.

## Current state

### Exercised by the harness

| Migration | Issue | Exercise database |
|---|---|---|
| `20261028000000_blocked_reconciliation_rotation` | #1459 | `dispatch_production_copy` |
| `20261104120000_add_groomer_observe_mode` | #1542 | `dispatch_production_copy_groomer` |
| `20261106000000_add_pr_fix_claimant_ownership` | #1569 | `dispatch_production_copy_prfix` |
| `20261116000000_add_pr_fix_presence_probe_stamp` | #1641 | `dispatch_production_copy_prfix_stamp` |
| `20261128000000_add_pr_fix_semantic_conflict` | #1676 | `dispatch_production_copy_prfix_semantic` |
| `20261129000000_add_pr_fix_review_conflict_flag` | #1689 | `dispatch_production_copy_prfix_conflict` |
| `20261204000000_add_grooming_undo_snapshot` | #1736 | `dispatch_production_copy_undo` |
| `20261209000000_add_grooming_undo_snapshot_invalidated` | #1770 | `dispatch_production_copy_undo` |
| `20261212000000_add_pr_fix_demotion_deferral` | #1797 | `dispatch_production_copy_prfix_demotion` |
| `20261213120000_reconcile_agent_run_lease_indexes` | #1859 | `dispatch_production_copy_indexes` |
| `20261213210000_add_pr_fix_deferred_head_sha` | #1866 | `dispatch_production_copy_prfix_deferred_head` |
| `20261216000000_add_pr_fix_review_wait_head_sha` | #1871 | `dispatch_production_copy_prfix_review_wait` |

### Verified on the empty database

The job's first steps run each migration's DDL against an empty database and
assert its structural outcome:

- `20260824000000_repair_current_lane_indexes` — `verify-current-lane-indexes.sql`
  (two non-unique indexes; the companion `20260104090836_add_current_lane_index`
  marker and the production-compatibility step seed its applied record).
- `20261213000000_add_audit_undo_receipt_index` —
  `verify-audit-undo-receipt-index.sql` (a non-unique index, so row-independent
  under the criterion).
- `20261213000000_reconcile_lane_guard_defaults` —
  `verify-reconcile-lane-guard-defaults-migration.sql`. This migration is
  **not** additive (it drops four drifted defaults), but the drops are
  metadata-only and cannot fail on data shape, so the empty database is the
  right place to prove them.

### Row-independent, no exercise needed (recent)

These recent migrations qualify under the criterion and ship without an
exercise:

- `20261210000000_add_groomer_inference_usage` — one nullable `JSONB` column on
  `GroomingRun`.
- `20261219000000_add_pr_fix_feedback_publishers` — one `TEXT[]` column on
  `PrFixQueueItem` with an empty-array default (the unrecorded sentinel).
- `20261219120000_add_pr_fix_blocked_origin` — one nullable column on
  `PrFixQueueItem`.
- `20261221120000_add_escalation_handoff` — a new `EscalationHandoff` table
  (with its indexes and FK) plus one nullable `JSONB` column on
  `AgentReportDedupe`.
- `20261224020000_add_completed_review_candidate` — nullable columns on
  `PrFixQueueItem` and `PrFixEvidence`.

### Pre-pattern cohort

The migrations that are neither exercised by the harness, nor
empty-database-verified, nor among the recent row-independent skips above
split into two groups.

**Row-independent (the large majority).** Each creates new tables, types, or
enum values, adds columns, or adds non-unique indexes (every one a plain
column reference — no migration in the repository uses an expression or
partial index), and none drops, retypes, or rewrites an existing object or
row. The few that add a unique index or foreign key do so either inside a new
table's creation or on a column the same migration adds as nullable
(`20261014000000_capacity_handoff_recovery` on
`Lease.claimToken`, `20261024000000_agent_run_pr_fix_round_link` on
`AgentRun.prFixQueueItemId`), so none validates a pre-existing row value. They
qualify under the criterion. Most predate the per-migration exercise discipline;
the empty-database deploy step already proves their DDL, and for a
row-independent migration the exercise's row-survival guarantee is vacuous.

**Non-additive, no exercise (seven).** These migrations are **not** additive:
`20260516010000_reconcile_lane_classification` (drops columns and a table),
`20260908230000_drop_current_lane_default` (drops a default),
`20261001000000_add_pr_fix_attempt_count` and
`20261004000000_repair_pr_fix_item_urls` (back-fill rows),
`20261005000000_add_pr_fix_dispatch_tracking` (drops a column),
`20261008000000_lowercase_pr_fix_repo` (rewrites and deletes rows), and
`20261029000000_attempt_requeue_fencing` (relaxes a `NOT NULL`). They are
historical data repairs and schema reconciliations that ran against every
production instance months ago; the exercise discipline is forward-looking, so
they are recorded here rather than back-filled with exercises. Their behavioural
guarantees, where still live, are covered by the `database-integration` job.