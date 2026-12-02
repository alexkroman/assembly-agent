#!/usr/bin/env bash
# Supabase's security advisor (the dashboard's database linter) against the database in
# DATABASE_URL, from this machine. Run after a migration or an SDK upgrade: the runtime
# creates its own aai_* tables at boot, so only the live database shows what it made.
# Not a check.sh gate: the database is production, and its credentials stay out of CI.
#
#   npm run db:advisors              # warnings and errors fail
#   npm run db:advisors -- --level info
set -euo pipefail
cd "$(dirname "$0")/.."

# Pinned, rather than whichever `supabase` comes first: `npm run` searches every parent
# directory's node_modules/.bin before PATH, and an older CLI there has no --remote.
# Through npx, not a devDependency: its install downloads a binary that CI never runs.
SUPABASE=(npx --yes supabase@3.0.0)
if [ -z "${DATABASE_URL:-}" ] && [ -f .env ]; then
  DATABASE_URL=$(sed -n 's/^DATABASE_URL=//p' .env | tail -1)
fi
if [ -z "${DATABASE_URL:-}" ]; then
  echo "DATABASE_URL is not set (in the environment or .env)" >&2
  exit 1
fi

# The URL carries the password: never echoed, and masked in anything the CLI prints.
"${SUPABASE[@]}" db advisors --remote="$DATABASE_URL" --type security --fail-on warn "$@" 2>&1 \
  | sed -E 's#postgres(ql)?://[^ "]+#<DATABASE_URL>#g'
