#!/usr/bin/env bash
# Run from app/. The Core Media proof: the Shell end-to-end suites (#1446), the
# core-runtime S3 provider suites and the real Catalog-to-Core chain against a real S3-compatible emulator
# (MinIO, NOT Cloudflare R2), with D20_E2E_REQUIRED=1 so a case this run cannot execute fails instead of
# skipping. Needs the lane's PostgreSQL and SpiceDB, the emulator of start-core-media-object-store.sh, the
# gateway keys of the environment and this commit's built Catalog, Market Catalog and Shell artifacts.
# It ends by writing the evidence record from the reports of this very run, also when a suite failed.
set -euo pipefail

: "${ONTOS_CI_MINIO_ROOT_USER:?}"
: "${ONTOS_CI_MINIO_ROOT_PASSWORD:?}"
: "${ONTOS_CI_MINIO_BUCKET:?}"
: "${ONTOS_CI_MINIO_PORT:?}"
: "${ONTOS_CI_CORE_MEDIA_S3_RELAY_PORT:?}"
: "${ONTOS_CI_CORE_MEDIA_ENGINE_RELAY_PORT:?}"
: "${ONTOS_CI_CORE_MEDIA_COMPOSITION_PORT:?}"
: "${CORE_MEDIA_EVIDENCE_DIR:?}"
: "${ONTOS_GATEWAY_ISSUER:?}"
: "${ONTOS_GATEWAY_PRIVATE_JWK:?}"
: "${ONTOS_GATEWAY_PUBLIC_JWKS:?}"
: "${SPICEDB_ENDPOINT:?}"

shell_package=apps/shell-super-app
core_package=packages/core-runtime
digest_guard=tests/integration/core-media-e2e-digest-step-guard.test.ts

export D20_E2E_REQUIRED=1
export CORE_MEDIA_S3_ACCESS_KEY_ID="$ONTOS_CI_MINIO_ROOT_USER"
export CORE_MEDIA_S3_SECRET_ACCESS_KEY="$ONTOS_CI_MINIO_ROOT_PASSWORD"
export CORE_MEDIA_S3_BUCKET="$ONTOS_CI_MINIO_BUCKET"
export CORE_MEDIA_S3_REGION=us-east-1
export CORE_MEDIA_S3_ADDRESSING_STYLE=path
export CORE_MEDIA_S3_CONDITIONAL_CREATE=supported
# The emulator bucket is unversioned, so its MD5 ETags are the only evidence of an object's identity.
export CORE_MEDIA_S3_ETAG_IDENTITY=content-md5
unset CORE_MEDIA_DIGEST_STEP_TIMEOUT_MS CORE_MEDIA_RESTORE_HOLD CORE_MEDIA_S3_ALLOW_REMOTE CORE_MEDIA_S3_PART_SIZE_BYTES CORE_MEDIA_S3_REQUEST_TIMEOUT_MS

emulator="http://127.0.0.1:$ONTOS_CI_MINIO_PORT"
# The record names the emulator image that actually answered, not the one a file pins.
ONTOS_CI_MINIO_IMAGE="$(docker inspect --format '{{.Config.Image}}' "${ONTOS_CI_MINIO_CONTAINER:-ontos-ci-minio}")"
export ONTOS_CI_MINIO_IMAGE

# These five Shell files took about as long as all the other suites combined in the full CI runs.
# Keep the complement open so new Shell files join the proof automatically.
first_shell_files=(
  tests/integration/core-media-e2e-disposal.test.ts
  tests/integration/core-media-e2e-acceptance-4-5.test.ts
  tests/integration/core-media-e2e-recovery-faults.test.ts
  tests/integration/core-media-e2e-http-routes.test.ts
  tests/integration/core-media-e2e-acceptance-1-3.test.ts
)
second_shell_files=()
for file in "$shell_package"/tests/integration/core-media-e2e-*.test.ts; do
  file="${file#"$shell_package"/}"
  if [[ "$file" != "$digest_guard" && " ${first_shell_files[*]} " != *" $file "* ]]; then
    second_shell_files+=("$file")
  fi
done
core_files=(
  tests/integration/core-media-s3-storage.test.ts
  tests/integration/core-media-recovery-s3.test.ts
  tests/integration/core-media-upload-edge.test.ts
  tests/integration/core-media-restore-verification-s3.test.ts
  tests/integration/core-media-s3-erase.test.ts
)
chain_file=scripts/integration/core-media-catalog-handoff.test.mts

rm -rf "$CORE_MEDIA_EVIDENCE_DIR/runs" "$CORE_MEDIA_EVIDENCE_DIR/core-media-evidence.json"
mkdir -p "$CORE_MEDIA_EVIDENCE_DIR/runs"
runs="$(cd "$CORE_MEDIA_EVIDENCE_DIR/runs" && pwd)"

# Every run is declared before any of them starts: a run that never reports stays NOT VERIFIED in the record.
# A package of `.` is app/ itself, whose files are already named from there.
declare_run() {
  local name="$1" package="$2" prefix="$2/"
  shift 2
  if [[ "$package" == . ]]; then prefix=''; fi
  printf '%s\n' "$@" | sed "s|^|$prefix|" >"$runs/$name.files"
}
declare_run shell-e2e-1 "$shell_package" "${first_shell_files[@]}"
declare_run shell-e2e-2 "$shell_package" "${second_shell_files[@]}"
declare_run shell-digest-step-guard "$shell_package" "$digest_guard"
declare_run core-runtime-s3-providers "$core_package" "${core_files[@]}"
declare_run catalog-chain . "$chain_file"

# What a run was configured with, without any credential: only these names reach the evidence record.
# shellcheck disable=SC2016 # $ENV is jq's, not the shell's.
recorded_settings='["CORE_MEDIA_S3_ENDPOINT","CORE_MEDIA_S3_BUCKET","CORE_MEDIA_S3_REGION",
  "CORE_MEDIA_S3_ADDRESSING_STYLE","CORE_MEDIA_S3_CONDITIONAL_CREATE","CORE_MEDIA_S3_ETAG_IDENTITY",
  "CORE_MEDIA_DIGEST_STEP_TIMEOUT_MS",
  "D20_E2E_REQUIRED","D20_E2E_S3_UPSTREAM","ONTOS_CI_MINIO_IMAGE"]
  | map({ key: ., value: $ENV[.] }) | map(select(.value != null)) | from_entries'

# One case builds a whole world (a cloned database, two installed tenants, real grants), which passed the packages'
# 30 s default on a loaded host. This is the deadline of the root integration project; no case is retried.
test_timeout_ms=120000
# Arguments: run name, package, then NAME=value settings, `--`, and the test files.
run_suites() {
  local name="$1" package="$2"
  shift 2
  local settings=()
  while [[ "$1" != -- ]]; do
    settings+=("$1")
    shift
  done
  shift
  echo "Core Media run: $name"
  env "${settings[@]}" jq --null-input "$recorded_settings" >"$runs/$name.settings.json" || return 1
  local launcher=(pnpm --filter "./$package" run test:integration)
  if [[ "$package" == . ]]; then
    launcher=(pnpm exec rstest --project integration)
  fi
  env "${settings[@]}" "ONTOS_RSTEST_JSON_REPORT=$runs/$name.report.json" \
    mise exec -- "${launcher[@]}" "$@" --pool.maxWorkers 1 --testTimeout "$test_timeout_ms"
}

run_partition() {
  local partition="$1" status=0
  local -x ONTOS_CI_WORKER_SLOT="$2"
  local offset=$((10 * (ONTOS_CI_WORKER_SLOT - 1)))
  local engine_port=$((ONTOS_CI_CORE_MEDIA_ENGINE_RELAY_PORT + offset))
  # Both lanes share the emulator bucket. The Shell harness starts its own fault relays and composition server.
  local shell_environment=(
    "CORE_MEDIA_S3_ENDPOINT=http://127.0.0.1:$((ONTOS_CI_CORE_MEDIA_S3_RELAY_PORT + offset))"
    "D20_E2E_S3_UPSTREAM=$emulator"
    "D20_E2E_ENGINE_UPSTREAM=$SPICEDB_ENDPOINT"
    "SPICEDB_ENDPOINT=localhost:$engine_port"
    # Rstest points the relay upstream at this slot's own engine.
    "ONTOS_CI_ENGINE_RELAY_PORT=$engine_port"
    "ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL=http://127.0.0.1:$((ONTOS_CI_CORE_MEDIA_COMPOSITION_PORT + offset))/composition"
    "D20_E2E_GATEWAY_PRIVATE_JWK=$ONTOS_GATEWAY_PRIVATE_JWK"
  )

  if [[ "$partition" == 1 ]]; then
    local file
    for file in "${first_shell_files[@]}"; do
      if [[ ! -f "$shell_package/$file" ]]; then
        echo "Missing Core Media suite: $shell_package/$file" >&2
        return 1
      fi
    done
    run_suites shell-e2e-1 "$shell_package" "${shell_environment[@]}" -- "${first_shell_files[@]}" || status=1
  else
    # The scheduler resets only slot 1 for this row's single task.
    if [[ "$ONTOS_CI_WORKER_SLOT" == 2 ]]; then
      bash scripts/ci/reset-integration-database.sh 2 || return 1
    fi
    run_suites shell-e2e-2 "$shell_package" "${shell_environment[@]}" -- "${second_shell_files[@]}" || status=1
    # The configured digest step guard must reach the Shell; the other suites keep the built-in 5 s.
    run_suites shell-digest-step-guard "$shell_package" "${shell_environment[@]}" \
      CORE_MEDIA_DIGEST_STEP_TIMEOUT_MS=50 -- "$digest_guard" || status=1
    run_suites core-runtime-s3-providers "$core_package" "CORE_MEDIA_S3_ENDPOINT=$emulator" -- "${core_files[@]}" || status=1
    run_suites catalog-chain . "CORE_MEDIA_S3_ENDPOINT=$emulator" -- "$chain_file" || status=1
  fi
  return "$status"
}

# Marks a lane's output in the step log while it runs. It outlives an interrupt to pass on the last lines.
lane_output() {
  trap '' INT TERM HUP
  exec sed -u "s/^/[lane $1] /"
}

status=0
if [[ "${ONTOS_CI_ISOLATED_WORKERS:-}" == 2 || "${ONTOS_CI_ISOLATED_WORKERS:-}" == 4 ]]; then
  # Each partition leads its own process group, so an interrupted proof can stop its test processes too.
  stop_partitions() {
    trap '' INT TERM HUP
    local group
    for group in $(jobs -p); do
      kill -TERM -- "-$group" 2>/dev/null || true
    done
    wait
    exit "$1"
  }
  trap 'stop_partitions 130' INT
  trap 'stop_partitions 143' TERM
  trap 'stop_partitions 129' HUP
  set -m
  { run_partition 1 1 2>&1 | lane_output 1; } </dev/null &
  first=$!
  { run_partition 2 2 2>&1 | lane_output 2; } </dev/null &
  second=$!
  set +m
  wait "$first" || status=1
  wait "$second" || status=1
  trap - INT TERM HUP
else
  run_partition 1 1 || status=1
  run_partition 2 1 || status=1
fi

# Fails on a failed, skipped or unreported case, whatever Rstest itself exited with.
mise exec -- node scripts/ci/core-media-evidence.mts \
  --runs "$runs" --output "$CORE_MEDIA_EVIDENCE_DIR/core-media-evidence.json" || status=1
exit "$status"
