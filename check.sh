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
ALL=(lint markdown yaml shell toml sql dockerfile html filetypes length hatches tenancy secrets types test coverage server build bundle caller)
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

# Run `cmd… files…` on every file matching a git pathspec: tracked, or new and not ignored,
# so .gitignore alone decides what is checked. Nothing matching passes. (bash 3.2: no
# mapfile, and an empty array is unbound under set -u.)
on_files() {
  local specs=() files=() f
  while [ "$1" != "--" ]; do
    specs+=("$1")
    shift
  done
  shift
  while IFS= read -r f; do [ -f "$f" ] && files+=("$f"); done \
    < <(git ls-files -co --exclude-standard --deduplicate -- "${specs[@]}")
  [ ${#files[@]} -eq 0 ] && return 0
  "$@" "${files[@]}"
}

# The file kinds Biome doesn't read. Each tool is pinned: npm devDependencies through npx,
# Python ones through pipx, so a laptop and CI run the same versions.
PROSE=('*.md')
YAML=('*.yml' '*.yaml')
SHELL_FILES=('*.sh' '*.gitignore' '*.dockerignore' '*.env.example')
DOCKERFILES=('*Dockerfile')
HTML=('*.html')
SQLFLUFF=(pipx run --spec sqlfluff==4.3.0 sqlfluff)
YAMLLINT=(pipx run --spec yamllint==1.37.1 yamllint --strict)

prettier() {
  if [ "$FIX" -eq 1 ]; then npx prettier --log-level warn --write "$@"; else npx prettier --check --log-level warn "$@"; fi
}

markdown_gate() {
  if [ "$FIX" -eq 1 ]; then on_files "${PROSE[@]}" -- npx markdownlint-cli2 --fix || true; fi
  on_files "${PROSE[@]}" -- prettier && on_files "${PROSE[@]}" -- npx markdownlint-cli2
}
yaml_gate() { on_files "${YAML[@]}" -- prettier && on_files "${YAML[@]}" -- "${YAMLLINT[@]}"; }
# SC2329 ("never invoked"): the gates are called by name, through gate(), which it can't see.
shell_gate() {
  on_files "${SHELL_FILES[@]}" -- prettier \
    && on_files '*.sh' -- npx shellcheck --exclude=SC2329
}
toml_gate() {
  local RUST_LOG=warn
  export RUST_LOG
  if [ "$FIX" -eq 1 ]; then on_files '*.toml' -- npx taplo fmt; fi
  on_files '*.toml' -- npx taplo fmt --check && on_files '*.toml' -- npx taplo lint
}
sql_gate() {
  if [ "$FIX" -eq 1 ]; then on_files '*.sql' -- "${SQLFLUFF[@]}" fix --quiet; fi
  on_files '*.sql' -- "${SQLFLUFF[@]}" lint
}

# hadolint, the native binary (no Docker): downloaded once per version into
# node_modules/.cache, and run only if it matches the checksum pinned here (from the
# release's checksums.sha256).
HADOLINT_VERSION=v2.15.1
hadolint_sha256() {
  case "$1" in
    linux-x86_64) echo c7187db94eeeeca956519a6af171adc31453941a1e777961f6e680f697c8c507 ;;
    linux-arm64) echo f6198ef8090f404dbb771abfee086eb8c48ac177f30da7fd3510aca35b344b5d ;;
    macos-x86_64) echo ffe9bb18b23d5ed1eae50237aecdbb523d016e96da0bd4e7aa432040acfc3fde ;;
    macos-arm64) echo 5c09f3213f8e40406abe048233d985eebef336d4a6a20021be47fadb6cf480a2 ;;
    *) return 1 ;;
  esac
}
hadolint() {
  local os arch platform want bin got
  case "$(uname -s)" in Darwin) os=macos ;; Linux) os=linux ;; *) os=unknown ;; esac
  case "$(uname -m)" in arm64 | aarch64) arch=arm64 ;; *) arch=x86_64 ;; esac
  platform="$os-$arch"
  if ! want=$(hadolint_sha256 "$platform"); then
    echo "hadolint: no pinned binary for $platform" >&2
    return 1
  fi
  bin="node_modules/.cache/hadolint-$HADOLINT_VERSION-$platform"
  if [ ! -x "$bin" ]; then
    mkdir -p node_modules/.cache
    curl -fsSL -o "$bin.part" \
      "https://github.com/hadolint/hadolint/releases/download/$HADOLINT_VERSION/hadolint-$platform"
    chmod +x "$bin.part"
    mv "$bin.part" "$bin"
  fi
  if command -v sha256sum > /dev/null; then
    got=$(sha256sum "$bin" | cut -d' ' -f1)
  else
    got=$(shasum -a 256 "$bin" | cut -d' ' -f1)
  fi
  if [ "$got" != "$want" ]; then
    rm -f "$bin"
    echo "hadolint: $bin doesn't match its pinned checksum; removed" >&2
    return 1
  fi
  "$bin" "$@"
}
dockerfile_gate() { on_files "${DOCKERFILES[@]}" -- prettier && on_files "${DOCKERFILES[@]}" -- hadolint; }

html_gate() { on_files "${HTML[@]}" -- prettier && on_files "${HTML[@]}" -- npx html-validate; }

caller_gate() {
  (cd caller && npx tsc --noEmit && npx aai test && npx aai build --skip-tests > /dev/null)
}

run() {
  case "$1" in
    lint)
      if [ "$FIX" -eq 1 ]; then npx biome check --write . > /dev/null || true; fi
      gate lint "Biome: format and lint" npx biome check --error-on-warnings .
      ;;
    markdown) gate markdown "Markdown: Prettier, markdownlint" markdown_gate ;;
    yaml) gate yaml "YAML: Prettier, yamllint" yaml_gate ;;
    shell) gate shell "shell and dotfiles: Prettier (shfmt), ShellCheck" shell_gate ;;
    dockerfile) gate dockerfile "Dockerfiles: Prettier, hadolint (native binary)" dockerfile_gate ;;
    html) gate html "HTML: Prettier, html-validate" html_gate ;;
    toml) gate toml "TOML: Taplo format and lint" toml_gate ;;
    sql) gate sql "migrations: sqlfluff (Postgres)" sql_gate ;;
    filetypes) gate filetypes "every file kind has a linter and a formatter" node scripts/guards.mjs filetypes ;;
    length) gate length "no file over 500 code lines" node scripts/guards.mjs length ;;
    hatches) gate hatches "no as any / ts-ignore / biome-ignore" node scripts/guards.mjs hatches ;;
    tenancy) gate tenancy "every per-user query scoped by client_id" node scripts/guards.mjs tenancy ;;
    secrets) gate secrets "no keys or .env in tracked files" node scripts/guards.mjs secrets ;;
    types) gate types "TypeScript, no emit" npx tsc --noEmit ;;
    test) gate test "agent specs (vitest)" npx aai test ;;
    # The specs again, measured: floors for the agent as a whole and for every file
    # (vitest.config.ts). Evals are left out, as `aai test` leaves them out.
    coverage) gate coverage "coverage floors (vitest.config.ts)" npx vitest run --coverage --exclude '**/*.eval.test.ts' ;;
    # node:test's floors are for the two files together (it has no per-file floor).
    server)
      gate server "sign-in and tenancy specs (node:test), with coverage floors" \
        node --test --experimental-test-coverage \
        --test-coverage-include=server.mjs --test-coverage-include=auth.mjs \
        --test-coverage-lines=100 --test-coverage-functions=100 --test-coverage-branches=94 \
        server.nodetest.mjs server-routes.nodetest.mjs
      ;;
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

main() {
  for g in "${GATES[@]}"; do run "$g"; done
  printf '%s✓ all green%s\n' "$green$bold" "$off"
}

# One line, read whole before main runs: `--fix` reformats this file mid-run, and bash
# would otherwise read on at the old offset. (`&&`, not `;`: shfmt keeps it one line.)
main && exit
