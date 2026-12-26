// @vitest-environment node
import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// #1931: the production-copy migration exercises were ten near-identical
// inline blocks in the database-migrations CI job. They now run through
// scripts/migration-copy-exercise.sh. These tests run the real script against
// a stubbed npx/npm so the command sequence, the DATABASE_URL swap, and the
// argument validation are checked without a database, and they pin the
// workflow wiring so a future edit cannot silently drop an exercise or put the
// copy-database creation back inline.

const SCRIPT_PATH = join(process.cwd(), "scripts", "migration-copy-exercise.sh");
const BASE_URL = "postgresql://test:test@localhost:5432/dispatch_ci";

const REVERT = "scripts/revert-blocked-reconciliation-migration.sql";
const SEED = "scripts/seed-production-copy-issues.sql";
const VERIFY = "scripts/verify-blocked-reconciliation-migration.sql";
const SNAPSHOT = "scripts/snapshot-pr-fix-queue-item-structure.sql";
const SEED_PRFIX = "scripts/seed-production-copy-pr-fix-queue.sql";
const REVERT_PRFIX = "scripts/revert-add-pr-fix-claimant-ownership-migration.sql";
const VERIFY_PRFIX = "scripts/verify-add-pr-fix-claimant-ownership-migration.sql";
const VERIFY_STRUCTURE = "scripts/verify-pr-fix-queue-item-structure.sql";
const MARKER = "20261106000000_add_pr_fix_claimant_ownership";
const MARKER_2 = "20261209000000_add_grooming_undo_snapshot_invalidated";

interface LogEntry {
  cmd: string;
  databaseUrl: string;
  stdin: string;
}

function run(args: string[], opts: { databaseUrl?: string; stubs?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "dispatch-migration-copy-"));
  const logPath = join(dir, "stub.log");
  const stubDir = join(dir, "bin");
  const env: NodeJS.ProcessEnv = {
    NODE_ENV: "test",
    PATH: process.env.PATH,
    HOME: process.env.HOME,
  };
  if (opts.databaseUrl !== undefined) env.DATABASE_URL = opts.databaseUrl;
  if (opts.stubs !== false) {
    mkdirSync(stubDir, { recursive: true });
    writeFileSync(
      join(stubDir, "npx"),
      [
        "#!/usr/bin/env bash",
        "{",
        '  printf "CMD: npx %s\\n" "$*"',
        '  printf "DATABASE_URL: %s\\n" "$DATABASE_URL"',
        '  if [[ " $* " == *" --stdin "* ]]; then',
        '    printf "STDIN: %s\\n" "$(cat)"',
        "  fi",
        '} >> "$STUB_LOG"',
        "exit 0",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    writeFileSync(
      join(stubDir, "npm"),
      [
        "#!/usr/bin/env bash",
        "{",
        '  printf "CMD: npm %s\\n" "$*"',
        '  printf "DATABASE_URL: %s\\n" "$DATABASE_URL"',
        '} >> "$STUB_LOG"',
        "exit 0",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    env.PATH = `${stubDir}:${process.env.PATH}`;
    env.STUB_LOG = logPath;
  }
  try {
    const result = spawnSync("bash", [SCRIPT_PATH, ...args], {
      encoding: "utf8",
      env,
      cwd: process.cwd(),
    });
    const log = opts.stubs !== false && existsSync(logPath) ? readFileSync(logPath, "utf8") : "";
    return {
      status: result.status,
      output: `${result.stdout ?? ""}${result.stderr ?? ""}`,
      log,
      entries: parseLog(log),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function parseLog(log: string): LogEntry[] {
  const entries: LogEntry[] = [];
  let cur: LogEntry | null = null;
  for (const line of log.split("\n")) {
    if (line.startsWith("CMD: ")) {
      if (cur) entries.push(cur);
      cur = { cmd: line.slice("CMD: ".length), databaseUrl: "", stdin: "" };
    } else if (line.startsWith("DATABASE_URL: ") && cur) {
      cur.databaseUrl = line.slice("DATABASE_URL: ".length);
    } else if (line.startsWith("STDIN: ") && cur) {
      cur.stdin = line.slice("STDIN: ".length);
    }
  }
  if (cur) entries.push(cur);
  return entries;
}

describe("migration-copy-exercise.sh command sequence", () => {
  it("runs the full rewind sequence on the derived copy URL", () => {
    const copy = "postgresql://test:test@localhost:5432/test_copy";
    const result = run(
      [
        "--database", "test_copy",
        "--resolve-marker", MARKER,
        "--seed", SEED_PRFIX,
        "--snapshot", SNAPSHOT,
        "--revert", REVERT_PRFIX,
        "--verify", VERIFY_PRFIX,
        "--verify", VERIFY_STRUCTURE,
      ],
      { databaseUrl: BASE_URL },
    );
    expect(result.status).toBe(0);
    expect(result.entries).toEqual([
      { cmd: "npx prisma db execute --stdin", databaseUrl: BASE_URL, stdin: "CREATE DATABASE test_copy;" },
      { cmd: `npx prisma migrate resolve --applied ${MARKER}`, databaseUrl: copy, stdin: "" },
      { cmd: "npm run db:deploy", databaseUrl: copy, stdin: "" },
      { cmd: `npx prisma db execute --file ${SEED_PRFIX}`, databaseUrl: copy, stdin: "" },
      { cmd: `npx prisma db execute --file ${SNAPSHOT}`, databaseUrl: copy, stdin: "" },
      { cmd: `npx prisma db execute --file ${REVERT_PRFIX}`, databaseUrl: copy, stdin: "" },
      { cmd: "npm run db:deploy", databaseUrl: copy, stdin: "" },
      { cmd: `npx prisma db execute --file ${VERIFY_PRFIX}`, databaseUrl: copy, stdin: "" },
      { cmd: `npx prisma db execute --file ${VERIFY_STRUCTURE}`, databaseUrl: copy, stdin: "" },
    ]);
  });

  it("omits resolve and snapshot when neither is given", () => {
    const copy = "postgresql://test:test@localhost:5432/test_copy";
    const result = run(
      ["--database", "test_copy", "--seed", SEED, "--revert", REVERT, "--verify", VERIFY],
      { databaseUrl: BASE_URL },
    );
    expect(result.status).toBe(0);
    expect(result.entries.map((e) => e.cmd)).toEqual([
      "npx prisma db execute --stdin",
      "npm run db:deploy",
      `npx prisma db execute --file ${SEED}`,
      `npx prisma db execute --file ${REVERT}`,
      "npm run db:deploy",
      `npx prisma db execute --file ${VERIFY}`,
    ]);
    expect(result.entries.every((e) => e.databaseUrl === copy || e.cmd.startsWith("npx prisma db execute --stdin"))).toBe(true);
  });

  it("marks two migrations applied before the first deploy", () => {
    const result = run(
      [
        "--database", "test_copy",
        "--resolve-marker", "20261204000000_add_grooming_undo_snapshot",
        "--resolve-marker", MARKER_2,
        "--seed", SEED,
        "--revert", REVERT,
        "--verify", VERIFY,
      ],
      { databaseUrl: BASE_URL },
    );
    expect(result.status).toBe(0);
    const cmds = result.entries.map((e) => e.cmd);
    expect(cmds[1]).toBe("npx prisma migrate resolve --applied 20261204000000_add_grooming_undo_snapshot");
    expect(cmds[2]).toBe(`npx prisma migrate resolve --applied ${MARKER_2}`);
    expect(cmds[3]).toBe("npm run db:deploy");
  });

  it("preserves a query string on the derived copy URL", () => {
    const base = "postgresql://u:p@localhost:5432/dispatch_ci?sslmode=disable";
    const result = run(
      ["--database", "test_copy", "--seed", SEED, "--revert", REVERT, "--verify", VERIFY],
      { databaseUrl: base },
    );
    expect(result.status).toBe(0);
    const afterCreate = result.entries.filter((e) => e.cmd !== "npx prisma db execute --stdin");
    expect(afterCreate.length).toBeGreaterThan(0);
    expect(afterCreate.every((e) => e.databaseUrl === "postgresql://u:p@localhost:5432/test_copy?sslmode=disable")).toBe(true);
  });
});

describe("migration-copy-exercise.sh argument validation", () => {
  const fullArgs = ["--database", "test_copy", "--revert", REVERT, "--verify", VERIFY];

  it("rejects a database name carrying SQL metacharacters", () => {
    const result = run(["--database", "bad;name", "--revert", REVERT, "--verify", VERIFY], {
      databaseUrl: BASE_URL,
      stubs: false,
    });
    expect(result.status).not.toBe(0);
    expect(result.output).toContain("invalid database name");
  });

  it("rejects a missing --revert", () => {
    const result = run(["--database", "test_copy", "--verify", VERIFY], {
      databaseUrl: BASE_URL,
      stubs: false,
    });
    expect(result.status).not.toBe(0);
    expect(result.output).toContain("--revert is required");
  });

  it("rejects zero --verify", () => {
    const result = run(["--database", "test_copy", "--revert", REVERT], {
      databaseUrl: BASE_URL,
      stubs: false,
    });
    expect(result.status).not.toBe(0);
    expect(result.output).toContain("at least one --verify is required");
  });

  it("rejects a missing --database", () => {
    const result = run(["--revert", REVERT, "--verify", VERIFY], {
      databaseUrl: BASE_URL,
      stubs: false,
    });
    expect(result.status).not.toBe(0);
    expect(result.output).toContain("--database is required");
  });

  it("rejects an input file that does not exist", () => {
    const result = run(["--database", "test_copy", "--revert", "scripts/nope.sql", "--verify", VERIFY], {
      databaseUrl: BASE_URL,
      stubs: false,
    });
    expect(result.status).not.toBe(0);
    expect(result.output).toContain("input file not found");
  });

  it("rejects an absolute input path", () => {
    const result = run(["--database", "test_copy", "--revert", "/etc/hosts", "--verify", VERIFY], {
      databaseUrl: BASE_URL,
      stubs: false,
    });
    expect(result.status).not.toBe(0);
    expect(result.output).toContain("relative to the repository root");
  });

  it("rejects --snapshot given more than once", () => {
    const result = run(
      ["--database", "test_copy", "--snapshot", SNAPSHOT, "--snapshot", SNAPSHOT, "--revert", REVERT, "--verify", VERIFY],
      { databaseUrl: BASE_URL, stubs: false },
    );
    expect(result.status).not.toBe(0);
    expect(result.output).toContain("--snapshot given more than once");
  });

  it("rejects an unknown argument", () => {
    const result = run([...fullArgs, "--bogus", "x"], { databaseUrl: BASE_URL, stubs: false });
    expect(result.status).not.toBe(0);
    expect(result.output).toContain("unknown argument");
  });

  it("rejects a missing DATABASE_URL", () => {
    const result = run(fullArgs, { stubs: false });
    expect(result.status).not.toBe(0);
    expect(result.output).toContain("DATABASE_URL is not set");
  });

  it("rejects a DATABASE_URL that names no database", () => {
    const result = run(fullArgs, {
      databaseUrl: "postgresql://test:test@localhost:5432",
      stubs: false,
    });
    expect(result.status).not.toBe(0);
    expect(result.output).toContain("names no database");
  });

  it("rejects a --resolve-marker with no matching migration directory before creating anything", () => {
    const result = run(
      ["--database", "test_copy", "--resolve-marker", "29990101000000_does_not_exist", "--revert", REVERT, "--verify", VERIFY],
      { databaseUrl: BASE_URL },
    );
    expect(result.status).not.toBe(0);
    expect(result.output).toContain("migration not found in prisma/migrations");
    // The failure happens before CREATE DATABASE, so no database is left behind.
    expect(result.entries).toEqual([]);
  });
});

describe("database-migrations job wiring", () => {
  const workflow = readFileSync(join(process.cwd(), ".github", "workflows", "ci.yaml"), "utf8");
  const lines = workflow.split("\n");
  const jobLines = lines.slice(
    lines.findIndex((l) => l === "  database-migrations:"),
    lines.findIndex((l) => l === "  database-integration:"),
  );
  const jobText = jobLines.join("\n");

  // Canonical per-invocation argument strings, in job order. These pin the
  // refactor contract: every exercise's database name, resolve-marker, and
  // seed/snapshot/revert/verify paths exactly as the original inline blocks
  // had them, so a typo in ci.yaml fails here instead of in CI.
  const EXPECTED_EXERCISES = [
    "--database dispatch_production_copy --seed scripts/seed-production-copy-issues.sql --revert scripts/revert-blocked-reconciliation-migration.sql --verify scripts/verify-blocked-reconciliation-migration.sql",
    "--database dispatch_production_copy_groomer --seed scripts/seed-production-copy-grooming-runs.sql --revert scripts/revert-add-groomer-observe-mode-migration.sql --verify scripts/verify-add-groomer-observe-mode-migration.sql",
    "--database dispatch_production_copy_prfix --resolve-marker 20261106000000_add_pr_fix_claimant_ownership --seed scripts/seed-production-copy-pr-fix-queue.sql --snapshot scripts/snapshot-pr-fix-queue-item-structure.sql --revert scripts/revert-add-pr-fix-claimant-ownership-migration.sql --verify scripts/verify-add-pr-fix-claimant-ownership-migration.sql --verify scripts/verify-pr-fix-queue-item-structure.sql",
    "--database dispatch_production_copy_prfix_stamp --resolve-marker 20261116000000_add_pr_fix_presence_probe_stamp --seed scripts/seed-production-copy-pr-fix-queue.sql --snapshot scripts/snapshot-pr-fix-queue-item-structure-presence-stamp.sql --revert scripts/revert-add-pr-fix-presence-stamp-migration.sql --verify scripts/verify-add-pr-fix-presence-stamp-migration.sql --verify scripts/verify-pr-fix-queue-item-structure-presence-stamp.sql",
    "--database dispatch_production_copy_prfix_conflict --resolve-marker 20261129000000_add_pr_fix_review_conflict_flag --seed scripts/seed-production-copy-pr-fix-queue.sql --snapshot scripts/snapshot-pr-fix-queue-item-structure-review-conflict.sql --revert scripts/revert-add-pr-fix-review-conflict-flag-migration.sql --verify scripts/verify-add-pr-fix-review-conflict-flag-migration.sql --verify scripts/verify-pr-fix-queue-item-structure-review-conflict.sql",
    "--database dispatch_production_copy_prfix_semantic --resolve-marker 20261128000000_add_pr_fix_semantic_conflict --seed scripts/seed-production-copy-pr-fix-queue.sql --snapshot scripts/snapshot-pr-fix-queue-item-structure-semantic-conflict.sql --revert scripts/revert-add-pr-fix-semantic-conflict-migration.sql --verify scripts/verify-add-pr-fix-semantic-conflict-migration.sql --verify scripts/verify-pr-fix-queue-item-structure-semantic-conflict.sql",
    "--database dispatch_production_copy_prfix_demotion --resolve-marker 20261212000000_add_pr_fix_demotion_deferral --seed scripts/seed-production-copy-pr-fix-queue.sql --snapshot scripts/snapshot-pr-fix-queue-item-structure-demotion-deferral.sql --revert scripts/revert-add-pr-fix-demotion-deferral-migration.sql --verify scripts/verify-add-pr-fix-demotion-deferral-migration.sql --verify scripts/verify-pr-fix-queue-item-structure-demotion-deferral.sql",
    "--database dispatch_production_copy_prfix_deferred_head --resolve-marker 20261213210000_add_pr_fix_deferred_head_sha --seed scripts/seed-production-copy-pr-fix-queue.sql --snapshot scripts/snapshot-pr-fix-queue-item-structure-deferred-head-sha.sql --revert scripts/revert-add-pr-fix-deferred-head-sha-migration.sql --verify scripts/verify-add-pr-fix-deferred-head-sha-migration.sql --verify scripts/verify-pr-fix-queue-item-structure-deferred-head-sha.sql",
    "--database dispatch_production_copy_prfix_review_wait --resolve-marker 20261216000000_add_pr_fix_review_wait_head_sha --seed scripts/seed-production-copy-pr-fix-queue.sql --snapshot scripts/snapshot-pr-fix-queue-item-structure-review-wait-head-sha.sql --revert scripts/revert-add-pr-fix-review-wait-head-sha-migration.sql --verify scripts/verify-add-pr-fix-review-wait-head-sha-migration.sql --verify scripts/verify-pr-fix-queue-item-structure-review-wait-head-sha.sql",
    "--database dispatch_production_copy_undo --resolve-marker 20261204000000_add_grooming_undo_snapshot --resolve-marker 20261209000000_add_grooming_undo_snapshot_invalidated --seed scripts/seed-production-copy-issues.sql --revert scripts/revert-add-grooming-undo-snapshot-migration.sql --verify scripts/verify-add-grooming-undo-snapshot-migration.sql",
    "--database dispatch_production_copy_indexes --resolve-marker 20261213120000_reconcile_agent_run_lease_indexes --seed scripts/seed-production-copy-agent-run-lease.sql --revert scripts/revert-reconcile-agent-run-lease-indexes-migration.sql --verify scripts/verify-reconcile-agent-run-lease-indexes-migration.sql",
  ];

  function parseInvocations(text: string): string[] {
    return text
      .split("bash scripts/migration-copy-exercise.sh")
      .slice(1)
      .map((part) => {
        // Argument lines sit at 12-space indent; the next exercise's comment
        // (6-space `#`) or step (6-space `- name:`) ends the block.
        const argText = part.split("\n      #")[0].split("\n      - name:")[0];
        const flags: string[] = [];
        const re = /(--[a-z-]+) (\S+)/g;
        let m: RegExpExecArray | null;
        while ((m = re.exec(argText)) !== null) flags.push(`${m[1]} ${m[2]}`);
        return flags.join(" ");
      });
  }

  it("routes every production-copy exercise through the harness with the original arguments", () => {
    expect(parseInvocations(jobText)).toEqual(EXPECTED_EXERCISES);
  });

  it("does not create the copy databases inline any more", () => {
    expect(workflow).not.toContain("CREATE DATABASE dispatch_production_copy");
  });

  it("keeps the production-compatibility database step", () => {
    expect(workflow).toContain("CREATE DATABASE dispatch_production;");
  });

  it("points at the exercise-criteria document", () => {
    expect(workflow).toContain("docs/migration-exercise-criteria.md");
  });
});