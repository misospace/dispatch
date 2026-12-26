#!/usr/bin/env bash
# Parameterized production-copy migration exercise (#1931).
#
# One invocation exercises one migration against a COPY OF THE PRODUCTION
# SCHEMA: a fresh database that carries the production schema and
# production-shaped rows, rewound to the pre-migration state, so the migration
# runs the way a production instance would run it — against real rows, not an
# empty database. The sequence is:
#
#   1. create the exercise database (against the ambient DATABASE_URL),
#   2. for each --resolve-marker: mark that migration applied WITHOUT running
#      it, so the first deploy applies every OTHER migration and leaves the
#      target in its true pre-migration shape,
#   3. deploy every migration,
#   4. run each --seed script: production-shaped rows for the target table,
#   5. run the optional --snapshot script: record the target table's structure
#      BEFORE the migration runs,
#   6. run the --revert script: remove the migration's objects and its record
#      so the next deploy runs the migration for the FIRST time,
#   7. deploy again: the migration now runs against the seeded rows,
#   8. run each --verify script: the migration's own guarantees (the columns
#      and indexes it adds landed, pre-existing rows survived with their values
#      intact, nothing was back-filled, and — with a snapshot — the table keeps
#      every structure the migration does not own).
#
# Exercises without --resolve-marker run the migration during the first deploy
# too; the rewind still makes the second deploy a first run against real rows.
# Exercises whose marked migration is NOT the last one touching its table only
# work when every later migration adds its own objects and never reads the
# skipped ones — a later migration that does would fail here, because the
# marker says the migration ran while its objects do not exist yet.
#
# The copy URL is derived from the ambient DATABASE_URL by replacing its
# database-name segment, so the caller needs no per-exercise environment.
# CREATE DATABASE fails when the database already exists: an exercise must run
# on a database it created, because a leftover database from a partial run
# could carry the migration's objects and make the verifications vacuous.
set -euo pipefail

usage() {
  cat >&2 <<'EOF'
usage: migration-copy-exercise.sh --database NAME [options]

  --database NAME          database to create and exercise against (required)
  --resolve-marker MIG     migration to mark applied without running it
                           (repeatable; omit to let the first deploy apply it)
  --seed FILE              production-shaped-row script, run after the first
                           deploy (repeatable)
  --snapshot FILE          pre-migration structure snapshot script, run after
                           the seeds and before the revert (at most once)
  --revert FILE            rewind script, run after the snapshot (required)
  --verify FILE            verification script, run after the second deploy
                           (repeatable; at least one required)

FILE paths are relative to the repository root. DATABASE_URL must name the
base database the exercise copy is created from.
EOF
}

die() {
  echo "migration-copy-exercise: $1" >&2
  exit 1
}

DATABASE_NAME=""
RESOLVE_MARKERS=()
SEEDS=()
SNAPSHOT=""
REVERT=""
VERIFIES=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    --database)
      [[ $# -ge 2 ]] || { usage; die "--database needs a value"; }
      DATABASE_NAME="$2"
      shift 2
      ;;
    --resolve-marker)
      [[ $# -ge 2 ]] || { usage; die "--resolve-marker needs a value"; }
      RESOLVE_MARKERS+=("$2")
      shift 2
      ;;
    --seed)
      [[ $# -ge 2 ]] || { usage; die "--seed needs a value"; }
      SEEDS+=("$2")
      shift 2
      ;;
    --snapshot)
      [[ $# -ge 2 ]] || { usage; die "--snapshot needs a value"; }
      [[ -z "$SNAPSHOT" ]] || { usage; die "--snapshot given more than once"; }
      SNAPSHOT="$2"
      shift 2
      ;;
    --revert)
      [[ $# -ge 2 ]] || { usage; die "--revert needs a value"; }
      REVERT="$2"
      shift 2
      ;;
    --verify)
      [[ $# -ge 2 ]] || { usage; die "--verify needs a value"; }
      VERIFIES+=("$2")
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      usage
      die "unknown argument: $1"
      ;;
  esac
done

[[ -n "$DATABASE_NAME" ]] || { usage; die "--database is required"; }
[[ -n "$REVERT" ]] || { usage; die "--revert is required"; }
[[ ${#VERIFIES[@]} -ge 1 ]] || { usage; die "at least one --verify is required"; }

# The name is interpolated into CREATE DATABASE, so it carries no quoting or
# metacharacter room: identifier shape only.
[[ "$DATABASE_NAME" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] ||
  die "invalid database name: $DATABASE_NAME"

BASE_DATABASE_URL="${DATABASE_URL:-}"
[[ -n "$BASE_DATABASE_URL" ]] || die "DATABASE_URL is not set"

# Run from the repository root so prisma resolves its config, schema, and
# migrations the same way the CI job does, whatever directory invoked us.
cd "$(dirname "${BASH_SOURCE[0]}")/.."

validate_input_file() {
  local file="$1"
  [[ "$file" != /* ]] || die "file paths must be relative to the repository root: $file"
  [[ -f "$file" ]] || die "input file not found: $file"
}

# Validate every input before creating anything: a bad invocation must not
# leave a half-built database behind.
validate_input_file "$REVERT"
[[ -z "$SNAPSHOT" ]] || validate_input_file "$SNAPSHOT"
for seed in ${SEEDS[@]+"${SEEDS[@]}"}; do
  validate_input_file "$seed"
done
for verify in "${VERIFIES[@]}"; do
  validate_input_file "$verify"
done
for marker in ${RESOLVE_MARKERS[@]+"${RESOLVE_MARKERS[@]}"}; do
  [[ -d "prisma/migrations/$marker" ]] ||
    die "migration not found in prisma/migrations: $marker"
done

# Derive the copy URL by replacing the base URL's database-name segment; the
# last '/' must come after the scheme, or the URL names no database.
base_without_query="${BASE_DATABASE_URL%%\?*}"
query_suffix=""
if [[ "$BASE_DATABASE_URL" == *"?"* ]]; then
  query_suffix="?${BASE_DATABASE_URL#*\?}"
fi
after_scheme="${base_without_query#*://}"
[[ "$after_scheme" == */* ]] || die "DATABASE_URL names no database to copy from: $BASE_DATABASE_URL"
COPY_DATABASE_URL="${base_without_query%/*}/${DATABASE_NAME}${query_suffix}"

run_step() {
  echo "+ $*"
  "$@"
}

echo "Creating exercise database ${DATABASE_NAME} from ${base_without_query}"
echo "CREATE DATABASE ${DATABASE_NAME};" | npx prisma db execute --stdin
export DATABASE_URL="$COPY_DATABASE_URL"

for marker in ${RESOLVE_MARKERS[@]+"${RESOLVE_MARKERS[@]}"}; do
  run_step npx prisma migrate resolve --applied "$marker"
done

run_step npm run db:deploy

for seed in ${SEEDS[@]+"${SEEDS[@]}"}; do
  run_step npx prisma db execute --file "$seed"
done

if [[ -n "$SNAPSHOT" ]]; then
  run_step npx prisma db execute --file "$SNAPSHOT"
fi

run_step npx prisma db execute --file "$REVERT"

run_step npm run db:deploy

for verify in "${VERIFIES[@]}"; do
  run_step npx prisma db execute --file "$verify"
done

echo "Exercise database ${DATABASE_NAME} passed"