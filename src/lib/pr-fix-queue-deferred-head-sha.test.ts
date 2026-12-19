/**
 * Deferred-head-sha migration guard (#1866).
 *
 * `PrFixQueueItem.deferredHeadSha` persists the head observed at the LAST
 * deferred settlement: the moving baseline the deferred no-progress budget
 * measures against, and the marker the conflict-clearing sweep reads to
 * recognize a deferred REBASE park. The mocked suites assign values into
 * objects and cannot see the column's real shape, so this guard reads the
 * files:
 *   - the migration SQL adds exactly one nullable text column, additive only,
 *   - prisma/schema.prisma declares it as `deferredHeadSha String?`, and
 *   - the copy-of-production-schema verification scripts check the same
 *     facts the migration asserts (column present, nullable, text-typed,
 *     no default, nothing back-filled, migration record present).
 *
 * The real-database half runs in CI against a production-shaped copy via
 * scripts/{revert,snapshot,verify}-add-pr-fix-deferred-head-sha-migration.sql
 * and scripts/verify-pr-fix-queue-item-structure-deferred-head-sha.sql.
 */

import { describe, expect, it } from "vitest";
import { readFileSync } from "fs";
import { join } from "path";

const REPO_ROOT = join(__dirname, "..", "..");
const MIGRATION_NAME = "20261213210000_add_pr_fix_deferred_head_sha";

function readMigrationSql(): string {
  return readFileSync(join(REPO_ROOT, "prisma", "migrations", MIGRATION_NAME, "migration.sql"), "utf-8");
}

function readScript(name: string): string {
  return readFileSync(join(REPO_ROOT, "scripts", name), "utf-8");
}

function prFixQueueItemModel(): string {
  const schema = readFileSync(join(REPO_ROOT, "prisma", "schema.prisma"), "utf-8");
  const block = /\nmodel\s+PrFixQueueItem\s*\{([\s\S]*?)\n\}/.exec(schema);
  expect(block, "model PrFixQueueItem not found in prisma/schema.prisma").not.toBeNull();
  return block?.[1] ?? "";
}

describe("deferredHeadSha column parity across schema and migration (#1866)", () => {
  it("the Prisma schema declares deferredHeadSha as a nullable String field on PrFixQueueItem", () => {
    const model = prFixQueueItemModel();
    expect(
      /^\s*deferredHeadSha\s+String\?\s*$/m.test(model),
      "prisma/schema.prisma PrFixQueueItem must declare `deferredHeadSha String?`",
    ).toBe(true);
  });

  it("the migration adds exactly the deferredHeadSha column, nullable text, no default", () => {
    const sql = readMigrationSql();
    const added = [
      ...sql.matchAll(/ALTER TABLE\s+"PrFixQueueItem"\s+ADD COLUMN\s+(?:IF NOT EXISTS\s+)?"(\w+)"\s+([^;\n]+);/gi),
    ];
    expect(added.map((match) => match[1]), "the migration must add exactly one column").toEqual([
      "deferredHeadSha",
    ]);
    expect(added[0]?.[2].trim().toUpperCase(), "the column must be TEXT, matching the String? field").toBe("TEXT");
    expect(sql, "a NOT NULL column would fail on rows that predate the migration").not.toMatch(/NOT\s+NULL/i);
    expect(sql, "a default would stamp every pre-existing row with a deferral never observed").not.toMatch(/DEFAULT/i);
  });

  it("the migration is additive only: no drops, no type changes", () => {
    const sql = readMigrationSql();
    expect(sql).not.toMatch(/DROP\s+COLUMN|ALTER\s+COLUMN|RENAME/i);
  });
});

describe("copy-of-production-schema verification for deferredHeadSha (#1866)", () => {
  it("the verify script checks the same column facts the migration asserts", () => {
    const sql = readScript("verify-add-pr-fix-deferred-head-sha-migration.sql");
    expect(sql).toContain("column_name = 'deferredHeadSha'");
    expect(sql).toContain("is_nullable = 'YES'");
    expect(sql, "the verify script must pin the text type").toMatch(/data_type = 'text'/);
    expect(sql).toContain("column_default IS NULL");
    expect(sql, "a back-filled baseline would claim a deferral that was never observed").toMatch(
      /"deferredHeadSha" IS NOT NULL/,
    );
    expect(sql).toContain(`migration_name = '${MIGRATION_NAME}'`);
  });

  it("the structure snapshot proves the rewind rewound: no deferredHeadSha column leaks in", () => {
    const sql = readScript("snapshot-pr-fix-queue-item-structure-deferred-head-sha.sql");
    expect(sql).toContain("FROM information_schema.columns c");
    expect(sql).toContain("c.table_name = 'PrFixQueueItem'");
    expect(sql).toMatch(/"columnName" IN \('deferredHeadSha'\)/);
  });

  it("the structure verify owns exactly one column and compares everything else against the snapshot", () => {
    const sql = readScript("verify-pr-fix-queue-item-structure-deferred-head-sha.sql");
    expect(sql).toMatch(/c\.column_name NOT IN \('deferredHeadSha'\)/);
    expect(sql).toContain("_prfix_deferred_head_structure_columns");
    expect(sql).toContain("_prfix_deferred_head_structure_indexes");
    expect(sql).toContain("_prfix_deferred_head_structure_constraints");
    expect(sql, "prisma db execute cannot parse set operations inside PL/pgSQL").not.toMatch(/\bEXCEPT\s+SELECT\b/i);
  });

  it("the revert rewinds only the migration record, after guarding the object set", () => {
    const sql = readScript("revert-add-pr-fix-deferred-head-sha-migration.sql");
    expect(sql).toContain(`DELETE FROM "_prisma_migrations" WHERE migration_name = '${MIGRATION_NAME}'`);
    expect(sql).toContain("column_name IN ('deferredHeadSha')");
    expect(sql, "the rewind must refuse a copy where the migration already ran").toMatch(
      /so the migration has already run/,
    );
  });
});