#!/usr/bin/env bash
# From app/: mise exec -- bash scripts/tests/worktree-node-cache.sh
set -euo pipefail

app=$(cd "$(dirname "$0")/../.." && pwd -P)
fixture=$(mktemp -d "$app/.worktree-node-cache.XXXXXX")
trap 'rm -rf "$fixture"' EXIT
launcher="$app/scripts/worktree-node-cache.sh"
first="$fixture/one/app"
second="$fixture/a longer path/two/app"
mkdir -p "$first/scripts" "$second/scripts"
ln -s "$second" "$fixture/alias"

run() {
  env -i PATH="$PATH" PWD="$PWD" XDG_CACHE_HOME="$fixture/store" "$@"
}

# The child changes directory and resolves the module under its physical root.
probe() (
  cd "$1"
  run NODE_DEBUG_NATIVE=COMPILE_CACHE bash "$launcher" bash -c \
    'cd scripts && exec node probe.mts "$@"' -- 'two words' '' '*' 2>"$fixture/log"
)

cat > "$first/scripts/probe.mts" <<'JS'
const value: string = 'one';
console.log(import.meta.dirname, value, JSON.stringify(process.argv.slice(2)));
JS
cp "$first/scripts/probe.mts" "$second/scripts/"
args='["two words","","*"]'
[[ $(probe "$first") == "$first/scripts one $args" ]]
[[ $(probe "$fixture/alias") == "$second/scripts one $args" ]]
# A directory or an unchanged file count alone does not demonstrate a V8 hit.
grep -q 'V8 code cache for ESM .*probe.mts was accepted' "$fixture/log"
grep -q 'retrieving transpile cache for StrippedTypeScript .*probe.mts.*success' "$fixture/log"

sed 's/one/two/' "$first/scripts/probe.mts" > "$second/scripts/probe.mts"
[[ $(probe "$second") == "$second/scripts two $args" ]]

cd "$fixture"
uncached='[[ -z ${NODE_COMPILE_CACHE-} && -z ${NODE_COMPILE_CACHE_PORTABLE-} ]]'
for setting in CI=true GITHUB_ACTIONS=true NODE_V8_COVERAGE=coverage NODE_DISABLE_COMPILE_CACHE=1 \
  NODE_OPTIONS=--experimental-test-coverage; do
  run "$setting" bash "$launcher" bash -c "$uncached"
done
for flag in --coverage --coverage.enabled --experimental-test-coverage; do
  run bash "$launcher" bash -c "$uncached" -- "$flag"
done
[[ ! -e .cache ]]
mkdir -p .cache/node-compile
run bash "$launcher" bash -c "$uncached"
[[ ! -L .cache/node-compile ]]
cd "$first"
status=0
run bash "$launcher" bash -c 'exit 37' || status=$?
[[ $status == 37 ]]
echo 'Portable Node compile cache checks passed'
