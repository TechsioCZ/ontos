#!/usr/bin/env bash
# Rebuild and restart selected apps inside a demo started by mise run demo:up, without touching data or other servers.
#
#   scripts/demo/rebuild-one.sh merchandise            # build + restart one vertical
#   scripts/demo/rebuild-one.sh crm facility-operations        # new verticals are added to the served set
#   scripts/demo/rebuild-one.sh shell-super-app
#
# Builds are serialised through two lock slots so parallel agents do not saturate the machine. Each app has
# its own lock: a second caller for the SAME app waits until the first build and restart finish. The
# composition publisher is restarted whenever the served vertical set changes (or DEMO_RESTART_COMPOSITION=1).
set -euo pipefail

APP="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
# take_lock <dir> <label>: mkdir lock with the owner's pid inside. A lock whose owner died (or one without a pid
# older than a minute, left by a caller killed between mkdir and writing the pid) is taken over by renaming it
# first: rename is atomic, so of two waiters only one removes the stale lock and neither deletes a fresh one.
take_lock() {
  local lock="$1" label="$2" owner waited=0 stale
  until mkdir "$lock" 2>/dev/null; do
    owner="$(cat "$lock/pid" 2>/dev/null || true)"
    stale=0
    if [ -n "$owner" ] && ! kill -0 "$owner" 2>/dev/null; then stale=1; fi
    if [ -z "$owner" ] && [ -n "$(find "$lock" -maxdepth 0 -mmin +1 2>/dev/null)" ]; then stale=1; fi
    if [ "$stale" = 1 ]; then
      mv "$lock" "$lock.stale.$$" 2>/dev/null && rm -rf "$lock.stale.$$"
      continue
    fi
    [ "$waited" = 1 ] || printf '[rebuild] waiting for another %s (pid %s) to finish\n' "$label" "${owner:-?}"
    waited=1
    sleep 2
  done
  echo $$ >"$lock/pid"
}
# Rebuild this checkout by default. An explicit DEMO_RUNTIME_APP opts into a separate runtime
# that only builds pushed demo/sales-crm code, never half-edited files in this checkout.
RUNTIME_APP="$(cd "${DEMO_RUNTIME_APP:-$APP}" && pwd)"
if [ "$APP" != "$RUNTIME_APP" ]; then
  # Serialise the fast-forward so concurrent callers do not race on the runtime index.
  take_lock "$RUNTIME_APP/.scratch-ff.lock" "runtime fast-forward"
  trap 'rm -rf "$RUNTIME_APP/.scratch-ff.lock"' EXIT
  before="$(git -C "$RUNTIME_APP" rev-parse HEAD:app/pnpm-lock.yaml)"
  # Only pushed code: the runtime follows origin/demo/sales-crm. demo/runtime carries its own merge commits, so a
  # fast-forward is not always possible; it then merges, and a conflict aborts the merge and stops the rebuild.
  git -C "$RUNTIME_APP" fetch -q origin demo/sales-crm
  if ! git -C "$RUNTIME_APP" merge -q --ff-only origin/demo/sales-crm 2>/dev/null; then
    git -C "$RUNTIME_APP" merge -q --no-edit origin/demo/sales-crm || {
      git -C "$RUNTIME_APP" merge --abort 2>/dev/null || true
      echo "[rebuild] runtime merge of origin/demo/sales-crm conflicts; resolve it in the runtime worktree" >&2
      exit 1
    }
  fi
  if [ "$before" != "$(git -C "$RUNTIME_APP" rev-parse HEAD:app/pnpm-lock.yaml)" ]; then
    echo "[rebuild] lockfile changed; installing in runtime"
    (cd "$RUNTIME_APP" && mise exec -- pnpm install --frozen-lockfile >/dev/null)
  fi
  rm -rf "$RUNTIME_APP/.scratch-ff.lock"
  trap - EXIT
  echo "[rebuild] runtime at $(git -C "$RUNTIME_APP" log --oneline -1) (only committed code is built)"
  exec "$RUNTIME_APP/scripts/demo/rebuild-one.sh" "$@"
fi
if [ "$#" -eq 1 ] && [ "$1" = akros-storefront ]; then
  exec "$APP/akros-storefront/scripts/demo-restart.sh"
fi
cd "$APP"
SCRATCH="$APP/.scratch"
LOG_DIR="$SCRATCH/demo-logs"
PID_DIR="$SCRATCH/demo-pids"
STAMP_DIR="$SCRATCH/demo-build"
STUB_DIR="$SCRATCH/demo-bin"
LOCK_ROOT="$SCRATCH/demo-build-locks"
VERTICALS_FILE="$SCRATCH/demo-verticals"
COMPOSITION_PORT="${DEMO_COMPOSITION_PORT:-3041}"
say() { printf '\033[1m[rebuild]\033[0m %s\n' "$*"; }
die() {
  printf '\033[31m[rebuild] %s\033[0m\n' "$*" >&2
  exit 1
}
[ $# -gt 0 ] || die "usage: rebuild-one.sh <vertical-id|shell-super-app>... | --composition-only"
COMPOSITION_ONLY=0
if [ "$1" = --composition-only ]; then
  COMPOSITION_ONLY=1
  shift
fi

# Use the served set recorded by demo:up. Startup defaults cannot describe a running demo.
SERVED=()
if [ -f "$VERTICALS_FILE" ]; then
  read -r -a SERVED <"$VERTICALS_FILE" || true
fi
[ "${#SERVED[@]}" -gt 0 ] || die "missing or empty $VERTICALS_FILE; start the demo from app/ with mise run demo:up first"

mkdir -p "$LOG_DIR" "$PID_DIR" "$STAMP_DIR" "$STUB_DIR" "$LOCK_ROOT"
# The composition publisher retains native legacy completion evidence for every authority transition.
export ONTOS_LEGACY_COMPLETION_EVIDENCE_DIRECTORY="$SCRATCH/legacy-completion-evidence"
install -d -m 700 "$ONTOS_LEGACY_COMPLETION_EVIDENCE_DIRECTORY"
export pnpm_config_verify_deps_before_run=false

load_env() {
  local line key value
  while IFS= read -r line || [ -n "$line" ]; do
    [[ "$line" =~ ^([A-Z][A-Z0-9_]*)=(.*)$ ]] || continue
    key="${BASH_REMATCH[1]}"
    value="${BASH_REMATCH[2]}"
    [ -z "${!key+set}" ] || continue
    if [[ "$value" =~ ^\"(.*)\"$ ]]; then
      value="${BASH_REMATCH[1]}"
      value="${value//\\n/$'\n'}"
      value="${value//\\\"/\"}"
    elif [[ "$value" =~ ^\'(.*)\'$ ]]; then
      value="${BASH_REMATCH[1]}"
    fi
    export "$key=$value"
  done <"$APP/.env"
  export MISE_ARGV0=
}
load_env
WITH_ENV=(mise exec --)
printf '#!/bin/sh\nexit 1\n' >"$STUB_DIR/git"
chmod +x "$STUB_DIR/git"
NO_GIT=(env "PATH=$STUB_DIR:$PATH")

port_of() {
  # API-only owners still belong in the composition; they have no frontend federation manifest.
  "${WITH_ENV[@]}" node -e '
    const t = require(process.argv[1]);
    const v = t.verticals.find((x) => x.id === process.argv[2]);
    if (!v) process.exit(3);
    console.log(new URL(v.backendFederation.executionSurfaces.node.manifestUrl).port);
  ' \
    "$APP/topology/reference-topology.json" "$1"
}
dir_of() { [ "$1" = shell-super-app ] && echo apps/shell-super-app || echo "verticals/$1"; }
build_script() {
  "${WITH_ENV[@]}" node -e 'const s=require(process.argv[1]).scripts.build;const c=s.replace(/ && (?:modern|ultramodern) deploy --skip-build --deploy-target node(?: && .*)?$/u,"");if(c===s){process.exit(3)}console.log(c)' \
    "$APP/$(dir_of "$1")/package.json"
}
wait_http() {
  local url="$1" deadline=$((SECONDS + $2))
  until curl -fs -o /dev/null --max-time 3 "$url"; do
    [ $SECONDS -lt "$deadline" ] || die "$3 did not answer $url in $2s (see $LOG_DIR/$3.log)"
    sleep 2
  done
}
stop_pid() {
  local file="$PID_DIR/$1.pid" pid
  [ -f "$file" ] || return 0
  pid="$(cat "$file")"
  if kill -0 "$pid" 2>/dev/null; then
    kill -TERM -- "-$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null || true
    for _ in $(seq 1 20); do
      kill -0 "$pid" 2>/dev/null || break
      sleep 0.5
    done
    kill -KILL -- "-$pid" 2>/dev/null || true
  fi
  rm -f "$file"
}

# Per-app locks (STATUS 2026-10-21: two concurrent shell-super-app builds overwrote each other's dist/ and took
# :3020 down). Locks are held until this script exits, so build AND restart of one app never interleave.
HELD_LOCKS=()
slot=""
release_locks() {
  local lock
  for lock in ${HELD_LOCKS[@]+"${HELD_LOCKS[@]}"}; do rm -rf "$lock"; done
  HELD_LOCKS=()
  if [ -n "$slot" ]; then rm -rf "$slot"; fi
  slot=""
}
trap release_locks EXIT
acquire_app_lock() { # acquire_app_lock <app-id>
  take_lock "$LOCK_ROOT/app-$1" "rebuild of $1"
  HELD_LOCKS+=("$LOCK_ROOT/app-$1")
}

changed_set=0
for id in "$@"; do
  [ "$id" = shell-super-app ] && continue
  port_of "$id" >/dev/null || die "unknown vertical $id (add it to topology/reference-topology.json first)"
  if [[ " ${SERVED[*]} " != *" $id "* ]]; then
    SERVED+=("$id")
    changed_set=1
  fi
done

if [ "$COMPOSITION_ONLY" = 1 ]; then set -- ; fi
SHARED_SOURCE_DIGEST="$("${WITH_ENV[@]}" node "$APP/scripts/demo/shared-build-source-digest.mts")"
# Shared source changes invalidate every served consumer, not just the requested owner.
for id in shell-super-app "${SERVED[@]}"; do
  if [ "$(cat "$(dir_of "$id")/dist/.ontos-shared-source-digest" 2>/dev/null || true)" != "$SHARED_SOURCE_DIGEST" ]; then
    case " $* " in
      *" $id "*) ;;
      *) set -- "$@" "$id" ;;
    esac
  fi
done
# One lock per requested app, taken in sorted order so two callers never deadlock.
for id in $(printf '%s\n' "$@" | sort -u); do acquire_app_lock "$id"; done
# Acquire one of two build slots.
until [ -n "$slot" ]; do
  for s in 1 2; do
    if mkdir "$LOCK_ROOT/slot-$s" 2>/dev/null; then
      echo $$ >"$LOCK_ROOT/slot-$s/pid"
      slot="$LOCK_ROOT/slot-$s"
      break
    fi
    owner="$(cat "$LOCK_ROOT/slot-$s/pid" 2>/dev/null || true)"
    if [ -n "$owner" ] && ! kill -0 "$owner" 2>/dev/null; then
      mv "$LOCK_ROOT/slot-$s" "$LOCK_ROOT/slot-$s.stale.$$" 2>/dev/null && rm -rf "$LOCK_ROOT/slot-$s.stale.$$"
    fi
  done
  [ -n "$slot" ] || sleep 5
done

for id in "$@"; do
  script="$(build_script "$id")" || die "unexpected build script shape for $id"
  say "building $id (log: $LOG_DIR/build-$id.log)"
  dist="$(dir_of "$id")/dist"
  rm -rf "$dist.prev"
  [ -d "$dist" ] && cp -cR "$dist" "$dist.prev" 2>/dev/null || cp -R "$dist" "$dist.prev" 2>/dev/null || true
  if ! "${NO_GIT[@]}" "${WITH_ENV[@]}" pnpm --dir "$(dir_of "$id")" exec sh -c "$script" >"$LOG_DIR/build-$id.log" 2>&1; then
    grep -E "error|Error" "$LOG_DIR/build-$id.log" | grep -v '^\s*at ' | head -30 >&2
    if [ -d "$dist.prev" ]; then rm -rf "$dist" && mv "$dist.prev" "$dist"; fi
    die "build failed: $id (previous build kept running; full log $LOG_DIR/build-$id.log)"
  fi
  [ "$("${WITH_ENV[@]}" node "$APP/scripts/demo/shared-build-source-digest.mts")" = "$SHARED_SOURCE_DIGEST" ] ||
    die "shared sources changed during $id build; refusing to stamp or restart mixed artifacts"
  printf '%s\n' "$SHARED_SOURCE_DIGEST" >"$dist/.ontos-shared-source-digest"
  rm -rf "$dist.prev"
  touch "$STAMP_DIR/$id.stamp"
done
rm -rf "$slot"
slot=""

printf '%s\n' "${SERVED[*]}" >"$VERTICALS_FILE"
CSV="$(IFS=,; echo "${SERVED[*]}")"
set -m
start() {
  local name="$1"
  shift
  ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL="http://127.0.0.1:$COMPOSITION_PORT/active" \
    ONTOS_DEMO_VERTICALS="$CSV" \
    nohup "$@" >"$LOG_DIR/$name.log" 2>&1 </dev/null &
  echo $! >"$PID_DIR/$name.pid"
}
# Restarts and the composition republish run under one shared lock (builds above still run in parallel): a
# publisher started while another caller restarts a different app cannot fetch that app's manifest and never
# answers (STATUS 2026-10-21 15:58, tagging + workforce rebuilt at once).
acquire_app_lock composition
start_unit() {
  local id="$1"
  if [ "$id" = shell-super-app ]; then
    start shell-super-app env ONTOS_SHELL_RENDER_API_URL=http://127.0.0.1:3020 "${WITH_ENV[@]}" pnpm --dir apps/shell-super-app exec modern serve
    wait_http "http://127.0.0.1:3020/.well-known/ontos-shell-runtime.json" 180 shell-super-app
  else
    start "$id" "${WITH_ENV[@]}" pnpm --dir "verticals/$id" exec modern serve
    wait_http "http://127.0.0.1:$(port_of "$id")/.well-known/ontos-module-manifest.json" 180 "$id"
  fi
  say "started $id"
}
# Existing processes keep serving the freshly built static artifacts while the publisher observes them.
# Do not let a replacement process pin the previous contract under the same local build marker.
RUNNING_UNITS=()
for id in "$@"; do
  pid="$(cat "$PID_DIR/$id.pid" 2>/dev/null || true)"
  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
    RUNNING_UNITS+=("$id")
  else
    # A genuinely new unit has no old admitted contract to pin. Its artifact endpoint must exist
    # before publication; admission stays unavailable until the new composition approves it.
    start_unit "$id"
  fi
done

# Publish and await the rebuilt artifacts before replacing any already-running process.
stop_pid composition
# Demo only: after downtime the previous composition lease has expired and the publisher refuses to drain it.
docker exec ontos-demo-db psql -q -U "${POSTGRES_USER:-ontos_admin}" -d "${POSTGRES_DB:-siampark_demo}" \
  -c "update core.application_composition_authority set valid_until = now() + interval '30 minutes' where valid_until < now() + interval '2 minutes'" \
  >/dev/null 2>&1 || true
# Demo only: party search projections that no worker claimed would block the drain forever (STATUS 02:37, 14:51).
docker exec ontos-demo-db psql -q -U "${POSTGRES_USER:-ontos_admin}" -d "${POSTGRES_DB:-siampark_demo}" \
  -c "update core.outbox_deliveries set status = 'done', updated_at = now() where status = 'pending' and attempts_count = 0 and worker_key like 'party.registry.project-%-to-search' and created_at < now() - interval '2 minutes'" \
  >/dev/null 2>&1 || true
start composition "${NO_GIT[@]}" "${WITH_ENV[@]}" node scripts/siampark/development-composition.mts \
  --environment development --port "$COMPOSITION_PORT"
wait_http "http://127.0.0.1:$COMPOSITION_PORT/ready" 180 composition
for id in ${RUNNING_UNITS[@]+"${RUNNING_UNITS[@]}"}; do
  stop_pid "$id"
  start_unit "$id"
done
[ "$changed_set" = 1 ] && say "served verticals now: ${SERVED[*]}"
# Keep the outbox worker host alive so deliveries are processed instead of piling up before the next drain.
if ! kill -0 "$(cat "$PID_DIR/outbox-worker-host.pid" 2>/dev/null)" 2>/dev/null; then
  start outbox-worker-host "${WITH_ENV[@]}" node --experimental-strip-types ./scripts/outbox-worker-host.generated.mts
  say "started the outbox worker host"
fi
say "done: ${*:-composition}"
