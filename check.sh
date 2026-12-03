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
# `test` isn't here: `coverage` runs every spec too, and fails on a failing one.
ALL=(lint format markdown yaml actions shell toml sql dockerfile html filetypes length hatches tenancy secrets types coverage server build bundle caller)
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

# Every kind of file, once. The gate for each kind reads its list, and `filetypes` fails on
# any file that none of them matches. Each tool is pinned: npm devDependencies through
# npx, Python ones through pipx, hadolint by checksum, so a laptop and CI agree.
BIOME=('*.ts' '*.tsx' '*.mjs' '*.js' '*.json' '*.jsonc' '*.css')
PROSE=('*.md')
YAML=('*.yml' '*.yaml')
SHELL_FILES=('*.sh')
DOTFILES=('*.gitignore' '*.dockerignore' '*.env.example') # formatted; no linter reads them
DOCKERFILES=('*Dockerfile')
HTML=('*.html')
TOML=('*.toml')
SQL=('*.sql')
BINARY=('*.mp3' '*.png' '*.jpg' '*.ico' '*.woff' '*.woff2')
PRETTIER=("${PROSE[@]}" "${YAML[@]}" "${SHELL_FILES[@]}" "${DOTFILES[@]}" "${DOCKERFILES[@]}" "${HTML[@]}")
SQLFLUFF=(pipx run --spec sqlfluff==4.3.0 sqlfluff)
YAMLLINT=(pipx run --spec yamllint==1.37.1 yamllint --strict)
WORKFLOWS=('.github/workflows/*.yml' '.github/workflows/*.yaml')
# actionlint: expressions, contexts, action inputs, and ShellCheck on every `run:` block.
# zizmor: the security audit (injection, credentials left on disk, unpinned actions…);
# --offline so it needs no GitHub token.
ACTIONLINT=(pipx run --spec actionlint-py==1.7.12.25 actionlint -shellcheck=node_modules/shellcheck/bin/shellcheck)
ZIZMOR=(pipx run --spec zizmor==1.33.1 zizmor --offline)

format_gate() {
  local mode=--check
  [ "$FIX" -eq 1 ] && mode=--write
  on_files "${PRETTIER[@]}" -- npx prettier --log-level warn "$mode"
}
markdown_gate() {
  if [ "$FIX" -eq 1 ]; then on_files "${PROSE[@]}" -- npx markdownlint-cli2 --fix || true; fi
  on_files "${PROSE[@]}" -- npx markdownlint-cli2
}
toml_gate() {
  local RUST_LOG=warn
  export RUST_LOG
  if [ "$FIX" -eq 1 ]; then on_files "${TOML[@]}" -- npx taplo fmt; fi
  on_files "${TOML[@]}" -- npx taplo fmt --check && on_files "${TOML[@]}" -- npx taplo lint
}
actions_gate() {
  # actionlint runs ShellCheck itself and parses its JSON, so it gets the real binary, not
  # the npm wrapper, which logs to stdout while it fetches that binary on first use.
  npx shellcheck --version > /dev/null || return 1
  on_files "${WORKFLOWS[@]}" -- "${ACTIONLINT[@]}" && on_files "${WORKFLOWS[@]}" -- "${ZIZMOR[@]}"
}
sql_gate() {
  if [ "$FIX" -eq 1 ]; then on_files "${SQL[@]}" -- "${SQLFLUFF[@]}" fix --quiet; fi
  on_files "${SQL[@]}" -- "${SQLFLUFF[@]}" lint
}
filetypes_gate() {
  local spec left excludes=(':!.claude/')
  for spec in "${BIOME[@]}" "${PRETTIER[@]}" "${TOML[@]}" "${SQL[@]}" "${BINARY[@]}"; do
    excludes+=(":!$spec")
  done
  left=$(git ls-files -co --exclude-standard -- . "${excludes[@]}")
  [ -z "$left" ] && return 0
  printf 'no gate reads these; add their kind to a list above:\n%s\n' "$left" >&2
  return 1
}

# hadolint, the native binary (no Docker): downloaded once per version into the user's
# cache (kept across `npm ci`), and run only if it matches the checksum pinned here (from
# the release's checksums.sha256).
HADOLINT_VERSION=v2.15.1
HADOLINT_CACHE="${XDG_CACHE_HOME:-$HOME/.cache}/hadolint"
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
  bin="$HADOLINT_CACHE/hadolint-$HADOLINT_VERSION-$platform"
  if [ ! -x "$bin" ]; then
    mkdir -p "$HADOLINT_CACHE"
    if ! curl -fsSL -o "$bin.part" \
      "https://github.com/hadolint/hadolint/releases/download/$HADOLINT_VERSION/hadolint-$platform"; then
      rm -f "$bin.part"
      echo "hadolint: download of $HADOLINT_VERSION for $platform failed" >&2
      return 1
    fi
    chmod +x "$bin.part" && mv "$bin.part" "$bin" || return 1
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

caller_gate() {
  (cd caller && npx tsc --noEmit && npx aai test && npx aai build --skip-tests > /dev/null)
}

run() {
  case "$1" in
    lint)
      if [ "$FIX" -eq 1 ]; then npx biome check --write . > /dev/null || true; fi
      gate lint "Biome: format and lint" npx biome check --error-on-warnings .
      ;;
    format) gate format "Prettier: Markdown, YAML, shell, dotfiles, Dockerfiles, HTML" format_gate ;;
    markdown) gate markdown "markdownlint" markdown_gate ;;
    yaml) gate yaml "yamllint" on_files "${YAML[@]}" -- "${YAMLLINT[@]}" ;;
    actions) gate actions "GitHub Actions: actionlint and zizmor" actions_gate ;;
    # SC2329 ("never invoked"): the gates are called by name, through gate(), which it can't see.
    shell) gate shell "ShellCheck" on_files "${SHELL_FILES[@]}" -- npx shellcheck --exclude=SC2329 ;;
    toml) gate toml "Taplo: format and lint" toml_gate ;;
    sql) gate sql "migrations: sqlfluff (Postgres)" sql_gate ;;
    dockerfile) gate dockerfile "hadolint (native binary)" on_files "${DOCKERFILES[@]}" -- hadolint ;;
    html) gate html "html-validate" on_files "${HTML[@]}" -- npx html-validate ;;
    filetypes) gate filetypes "every file is a kind some gate reads" filetypes_gate ;;
    length) gate length "no file over 500 code lines" node scripts/guards.mjs length ;;
    hatches) gate hatches "no as any / ts-ignore / biome-ignore" node scripts/guards.mjs hatches ;;
    tenancy) gate tenancy "every per-user query scoped by client_id" node scripts/guards.mjs tenancy ;;
    secrets) gate secrets "no keys or .env in tracked files" node scripts/guards.mjs secrets ;;
    types) gate types "TypeScript, no emit" npx tsc --noEmit ;;
    test) gate test "agent specs (vitest)" npx aai test ;;
    # Every spec, measured: floors for the whole and for every file (vitest.config.ts).
    # Evals are left out, as `aai test` leaves them out.
    coverage) gate coverage "coverage floors (vitest.config.ts)" npx vitest run --coverage --exclude '**/*.eval.test.ts' ;;
    # node:test's floors are for the two files together (it has no per-file floor).
    server)
      gate server "sign-in and tenancy specs (node:test), with coverage floors" \
        node --test --experimental-test-coverage \
        --test-coverage-include=server.mjs --test-coverage-include=auth.mjs \
        --test-coverage-lines=100 --test-coverage-functions=100 --test-coverage-branches=94 \
        server.nodetest.mjs server-routes.nodetest.mjs assemblyai-keys.nodetest.mjs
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
