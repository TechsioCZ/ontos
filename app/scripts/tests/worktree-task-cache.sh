#!/bin/sh
# From app/: mise exec -- sh scripts/tests/worktree-task-cache.sh
set -eu

app=$(cd "$(dirname "$0")/../.." && pwd)
fixture=$(mktemp -d)
trap 'rm -rf "$fixture"' EXIT
first="$fixture/first"
second="$fixture/second"

# Keep inherited Git worktree settings and user configuration out of the fixture.
fixture_git() {
  env -i PATH="$PATH" HOME="$fixture" GIT_CONFIG_NOSYSTEM=1 git -C "$fixture/repo" "$@"
}

mkdir -p "$fixture/repo/app"
cd "$fixture/repo/app"
mkdir -p packages/consumer/src packages/middle packages/leaf/src
node --input-type=module - "$app" > turbo.json <<'JS'
import { pathToFileURL } from 'node:url';
const {worktreeConfig} = await import(pathToFileURL(process.argv[2] + '/scripts/worktree-unit.mts'));
console.log(JSON.stringify(worktreeConfig([
  {name: 'consumer', directory: 'packages/consumer', dependencies: ['middle']},
  {name: 'middle', directory: 'packages/middle', dependencies: ['leaf']},
  {name: 'leaf', directory: 'packages/leaf', dependencies: ['middle']},
])));
JS
printf '.turbo/\nnode_modules/\n' > .gitignore
package_manager=$(node -p 'require(process.argv[1]).packageManager' "$app/package.json")
printf '{"name":"fixture","private":true,"packageManager":"%s"}\n' "$package_manager" > package.json
printf 'packages: ["packages/*"]\nverifyDepsBeforeRun: false\noffline: true\npmOnFail: ignore\n' > pnpm-workspace.yaml
cat > pnpm-lock.yaml <<'YAML'
lockfileVersion: '9.0'
importers:
  .: {}
  packages/consumer:
    dependencies:
      middle: {specifier: 'workspace:*', version: 'link:../middle'}
  packages/middle:
    dependencies:
      leaf: {specifier: 'workspace:*', version: 'link:../leaf'}
  packages/leaf:
    dependencies:
      middle: {specifier: 'workspace:*', version: 'link:../middle'}
YAML

# Neither package in the cycle has a test task. Changes must still reach the consumer.
cat > packages/consumer/package.json <<'JSON'
{"name":"consumer","dependencies":{"middle":"workspace:*"},"scripts":{"test:unit":"sh test.sh"}}
JSON
echo '{"name":"middle","dependencies":{"leaf":"workspace:*"}}' > packages/middle/package.json
echo '{"name":"leaf","dependencies":{"middle":"workspace:*"}}' > packages/leaf/package.json
echo source > packages/consumer/src/value.ts
echo config > rstest.config.ts
echo leaf > packages/leaf/src/value.ts
cat > packages/consumer/test.sh <<'SH'
set -eu
# Turbo can replay the result, but only a real execution creates this marker.
touch ../../../executed
echo "result: $(cat src/value.ts) $(cat ../../rstest.config.ts) $(cat ../leaf/src/value.ts)"
SH

fixture_git init -q
fixture_git add app
fixture_git -c user.name=Fixture -c user.email=fixture@example.invalid commit -qm fixture
# Both sandboxes are linked worktrees. Use their common Git directory for shared results.
fixture_git worktree add -q --detach "$first" HEAD
fixture_git worktree add -q --detach "$second" HEAD

check_unit() (
  cd "$1/app"
  rm -f ../executed
  env -i PATH="$PATH" HOME="$fixture" CI=1 TURBO_TELEMETRY_DISABLED=1 \
    "$app/node_modules/.bin/turbo" run test:unit --filter=consumer --cache=local:rw --cache-dir="$fixture/repo/.git/ontos-turbo" \
    --skip-infer --no-update-notifier --output-logs=full > "$fixture/log" 2>&1 || {
      cat "$fixture/log" >&2
      exit 1
    }
  actual=hit
  if [ -f ../executed ]; then actual=miss; fi
  if [ "$actual" != "$2" ] || ! grep -Fq "result: $3" "$fixture/log"; then
    cat "$fixture/log" >&2
    echo "Expected $2 with result '$3' in $1, got $actual" >&2
    exit 1
  fi
  echo "$actual — $3"
)

check_unit "$first" miss 'source config leaf'
check_unit "$second" hit 'source config leaf'
cd "$second/app"
echo edited > packages/consumer/src/value.ts
check_unit "$second" miss 'edited config leaf'
echo changed > rstest.config.ts
check_unit "$second" miss 'edited changed leaf'
echo updated > packages/leaf/src/value.ts
check_unit "$second" miss 'edited changed updated'
check_unit "$first" hit 'source config leaf'
