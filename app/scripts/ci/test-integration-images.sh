#!/usr/bin/env bash
# Real export, checksum and restore. Only the container daemon is simulated.
set -euo pipefail
cd "$(dirname "$0")/../.."
scratch="$(mktemp -d)"
trap 'rm -rf -- "$scratch"' EXIT
export RUNNER_TEMP="$scratch" INTEGRATION_DATABASE_ARCHIVE="$scratch/integration-database"
export PATH="$scratch:$PATH" POSTGRES_USER=ci_admin POSTGRES_DB=test_ci POSTGRES_PASSWORD=test
export SPICEDB_PRESHARED_KEY=test GITHUB_SHA=fixture ONTOS_CI_ISOLATED_WORKERS=2
export db MOCK_SPICE pin
db="sha256:$(printf '%064d' 1)" MOCK_SPICE="sha256:$(printf '%064d' 2)"
pin="sha256:$(printf '%064d' 3)"
cat >"$scratch/docker" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
case "$*" in
  'compose config --format json')
    printf '{"services":{"ontos-db":{"image":"db@%s"},"ontos-spicedb":{"image":"spice@%s"}}}\n' "$pin" "$pin" ;;
  "image inspect --format {{.Id}} db@$pin"|'container inspect --format {{.Image}} ontos-db') echo "$db" ;;
  "image inspect --format {{.Id}} spice@$pin"|'container inspect --format {{.Image}} ontos-spicedb') echo "$MOCK_SPICE" ;;
  "image save $db $MOCK_SPICE") echo images ;;
  'image load --quiet') [[ "$(cat)" == images ]]; touch "$RUNNER_TEMP/loaded" ;;
  "image inspect --format {{.Id}} $db"|"image inspect --format {{.Id}} $MOCK_SPICE")
    [[ -f "$RUNNER_TEMP/loaded" ]]; echo "${wrong:-$5}" ;;
  'run --pull=never --detach --name ontos-ci-db-'*" $db"|'run --pull=never --detach --name ontos-ci-spicedb-'*" $MOCK_SPICE serve "*)
    echo "$5" >>"$RUNNER_TEMP/started" ;;
  exec*fsync*) echo on:on:on ;;
  exec*PGDATA*) echo "${shared_data:-${2##*-}:7}" ;;
  exec*) echo fixture ;;
  *) echo "unexpected docker operation: $1" >&2; exit 1 ;;
esac
STUB
chmod +x "$scratch/docker"
bash scripts/ci/export-integration-database.sh
restore=scripts/ci/restore-integration-workers.sh
if pin="$db" bash "$restore"; then exit 1; fi
[[ ! -e "$scratch/loaded" ]]
if wrong="$MOCK_SPICE" bash "$restore"; then exit 1; fi
[[ ! -e "$scratch/started" ]]
bash "$restore"
[[ "$(sort "$scratch/started")" == "$(printf '%s\n' ontos-ci-db-{1,2})" ]]
# Two workers on one data directory are one cluster behind two ports.
if shared_data=1:7 bash "$restore"; then exit 1; fi
rm "$scratch/started"
bash "$restore"
if wrong="$db" bash scripts/ci/start-integration-workers.sh spicedb; then exit 1; fi
bash scripts/ci/start-integration-workers.sh spicedb
[[ "$(sort "$scratch/started")" == "$(printf '%s\n' ontos-ci-{db,spicedb}-{1,2})" ]]
# A serial row has no second consumer. Neither phase may start an unused cluster.
rm "$scratch/started"
ONTOS_CI_ISOLATED_WORKERS=1 bash "$restore"
ONTOS_CI_ISOLATED_WORKERS=1 bash scripts/ci/start-integration-workers.sh spicedb
[[ "$(sort "$scratch/started")" == "$(printf '%s\n' ontos-ci-{db,spicedb}-1)" ]]
rm "$scratch/loaded"
echo damaged >>"$INTEGRATION_DATABASE_ARCHIVE/images.tar.zst"
if bash "$restore"; then exit 1; fi
[[ ! -e "$scratch/loaded" ]]
