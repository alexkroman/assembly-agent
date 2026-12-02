#!/usr/bin/env bash
# Every gate this project must pass before a commit, fastest first, stopping at the first
# that fails. `./check.sh` runs them all; `./check.sh lint types` runs just those;
# `./check.sh --fix` formats and lint-fixes first. Evals are separate (`npm run eval`):
# they drive a live model and spend money.
set -euo pipefail
cd "$(dirname "$0")"

FIX=0
GATES=()
for arg in "$@"; do
  case "$arg" in
    --fix) FIX=1 ;;
    *) GATES+=("$arg") ;;
  esac
done
ALL=(lint length hatches tenancy secrets types test server build bundle caller)
[ ${#GATES[@]} -eq 0 ] && GATES=("${ALL[@]}")

bold=$'\033[1m' red=$'\033[31m' green=$'\033[32m' dim=$'\033[2m' off=$'\033[0m'

gate() {
  local name=$1 what=$2
  shift 2
  local start=$SECONDS
  printf '%s▸ %-8s%s %s%s%s\n' "$bold" "$name" "$off" "$dim" "$what" "$off"
  if ! "$@"; then
    printf '%s✗ %s failed%s\n' "$red" "$name" "$off"
    exit 1
  fi
  printf '  %s✓ %ss%s\n' "$green" "$((SECONDS - start))" "$off"
}

caller_gate() {
  (cd caller && npx tsc --noEmit && npx aai test && npx aai build --skip-tests >/dev/null)
}

run() {
  case "$1" in
    lint)
      if [ $FIX -eq 1 ]; then npx biome check --write . >/dev/null || true; fi
      gate lint "Biome: format and lint" npx biome check --error-on-warnings .
      ;;
    length) gate length "no file over 500 code lines" node scripts/guards.mjs length ;;
    hatches) gate hatches "no as any / ts-ignore / biome-ignore" node scripts/guards.mjs hatches ;;
    tenancy) gate tenancy "every per-user query scoped by client_id" node scripts/guards.mjs tenancy ;;
    secrets) gate secrets "no keys or .env in tracked files" node scripts/guards.mjs secrets ;;
    types) gate types "TypeScript, no emit" npx tsc --noEmit ;;
    test) gate test "agent specs (vitest)" npx aai test ;;
    server) gate server "sign-in and tenancy specs (node:test)" node --test server.nodetest.mjs ;;
    build) gate build "bundle the agent and client" npx aai build --skip-tests ;;
    bundle) gate bundle "no server secret in the browser bundle" node scripts/guards.mjs bundle ;;
    # The calling agent is its own project (caller/): its types, its specs and its build.
    # Its evals, like these, drive a live model: `npm run eval` in caller/.
    caller) gate caller "the calling agent: types, specs, build" caller_gate ;;
    *)
      echo "unknown gate: $1 (gates: ${ALL[*]})" >&2
      exit 2
      ;;
  esac
}

for g in "${GATES[@]}"; do run "$g"; done
printf '%s✓ all green%s\n' "$green$bold" "$off"
