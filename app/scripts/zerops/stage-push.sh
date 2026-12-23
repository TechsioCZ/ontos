#!/usr/bin/env bash
# The stage delivery's pushes (zerops-stage.yml), one service at a time, from the repository root. The app goes live
# first: a storefront push starts only after the app push of this job has finished and the app service is ACTIVE on
# this commit, so a new storefront never talks to an old app (STABLE, twice: the storefronts switched within a minute,
# the app stayed UPGRADING for 21 minutes on a refused composition publication, then failed, and checkout broke until
# the storefronts were rolled back by hand). The storefront uploads still go one after another, so each keeps the
# runner's bandwidth and the 25 s truncation rule of push-service.sh stays meaningful.
#
#   stage-push.sh start <service>       starts the push in the background and returns once its upload is done (the
#                                       Zerops process exists) or the push has ended; a push that ended failed fails.
#                                       A storefront refuses to start while this job's app push is not live.
#   stage-push.sh wait <service>...     waits for those pushes to end and prints each one's log; fails if any failed,
#                                       naming it in the job summary
#   stage-push.sh live-app              after `wait app`: waits until the app service is ACTIVE on this commit (Zerops
#                                       switches traffic only after the app setup's readinessCheck, /_host/ready,
#                                       answers) and only then lets the storefront pushes start
#   stage-push.sh refusal <runtime log> after a failed app deploy: the app's own refusal lines into the job summary
#   stage-push.sh wait-started          the same for every push this job started (after a failed step)
#
# Every push delivers the release commit (RELEASE_SHA), even after a newer push to the trunk; the release job skips
# only when stage already runs a newer commit, so stage never goes back.
#
# <service> is app, storefront, shop or n1. The app pushes the proven Alpine release download. A storefront
# service pushes only app/zerops.yaml and the archive its setup built on this runner, staged by the storefront build
# under $RUNNER_TEMP/storefront-push/<setup>/app/.
set -euo pipefail
: "${RUNNER_TEMP:?RUNNER_TEMP is required}"
: "${RELEASE_SHA:?RELEASE_SHA is required}"
script_dir="$(cd "$(dirname "$0")" && pwd)"
state="$RUNNER_TEMP/stage-push"
mkdir -p "$state"

target() {
  case "$1" in
    app) printf '%s app' "${ZEROPS_APP_SERVICE_ID:?app service id is required}" ;;
    storefront) printf '%s storefront' "${ZEROPS_STOREFRONT_SERVICE_ID:?storefront service id is required}" ;;
    shop) printf '%s storefront' "${ZEROPS_SHOP_STOREFRONT_SERVICE_ID:?shop service id is required}" ;;
    n1) printf '%s n1' "${ZEROPS_N1_STOREFRONT_SERVICE_ID:?n1 service id is required}" ;;
    *) echo "unknown delivery service: $1" >&2; return 1 ;;
  esac
}

# The project's public hostnames (the workflow's STAGE_*_URL), so each upload says whether it enters through them.
project_hosts() {
  local url host hosts=''
  for url in "${STAGE_SHELL_URL:-}" "${STAGE_STOREFRONT_URL:-}" "${STAGE_SHOP_URL:-}" "${STAGE_N1_URL:-}"; do
    host="${url#*://}"
    if [ -n "$url" ]; then hosts+="${host%%[/:?#]*} "; fi
  done
  printf '%s' "$hosts"
}

start() {
  local service="$1" id setup source log status resolved
  resolved="$(target "$service")"
  read -r id setup <<<"$resolved"
  source="$PWD"
  if [ "$service" != app ]; then source="$RUNNER_TEMP/storefront-push/$setup"; fi
  log="$state/$service.log"
  status="$state/$service.status"
  # Providers precede consumers: while this job's app push is not live on this commit, no storefront is touched.
  if [ "$service" != app ] && [ -e "$state/app.log" ] && [ ! -e "$state/app.live" ]; then
    echo "::error::the $service push starts only after the app is live on $RELEASE_SHA (stage-push.sh live-app)"
    return 1
  fi
  if [ -e "$status" ] || [ -e "$log" ]; then
    echo "the $service push already started in this job" >&2
    return 1
  fi
  : >"$log"
  # Detached from this step's output, so the step ends while the push goes on; its status lands in a file.
  (
    cd "$source"
    if [ "$service" = app ]; then export ZEROPS_NATIVE_RELEASE="$RUNNER_TEMP/zerops-native"; fi
    code=0
    PUSH_PROJECT_HOSTS="${PUSH_PROJECT_HOSTS:-$(project_hosts)}" PUSH_SERVICE_NAME="$service" \
      bash "$script_dir/push-service.sh" "$id" "$setup" "$RELEASE_SHA" "$state/$service.version" || code=$?
    echo "$code" >"$status.next"
    mv "$status.next" "$status"
  ) </dev/null >>"$log" 2>&1 &
  until grep -q 'deploy process' "$log" || [ -e "$status" ]; do sleep 1; done
  cat "$log"
  # Once Zerops accepted the deployment, the push's end is the wait's to report.
  if ! grep -q 'deploy process' "$log" && [ "$(cat "$status")" != 0 ]; then
    echo "::error::the $service push failed before Zerops accepted the deployment"
    return 1
  fi
}

wait_for() {
  local service failed=0 started
  started="$(date +%s)"
  for service in "$@"; do
    if [ ! -e "$state/$service.log" ]; then
      echo "::error::no $service push was started in this job"
      failed=1
      continue
    fi
    until [ -e "$state/$service.status" ]; do sleep 2; done
  done
  for service in "$@"; do
    [ -e "$state/$service.status" ] || continue
    echo "::group::push $service"
    cat "$state/$service.log"
    echo '::endgroup::'
    if [ "$(cat "$state/$service.status")" != 0 ]; then
      echo "::error::the $service push failed"
      summary "**The $service push of $RELEASE_SHA failed.** Its log is in the step that waited for it."
      failed=1
    fi
  done
  echo "waited $(($(date +%s) - started))s for the Zerops builds and deploys of: $*" | tee -a "${GITHUB_STEP_SUMMARY:-/dev/null}"
  return "$failed"
}

summary() { printf '%s\n\n' "$@" >>"${GITHUB_STEP_SUMMARY:-/dev/null}"; }

api='https://api.app-prg1.zerops.io/api/rest/public'

# The app push of this job has finished (its Zerops process FINISHED, which Zerops reaches only after the new container
# answered the readinessCheck) and the service reads ACTIVE on this commit. Zerops can report the service a moment
# after the process, so it is read again until APP_LIVE_SECONDS (default 120) pass.
live_app() {
  local service_id deadline stack status expected active response
  service_id="${ZEROPS_APP_SERVICE_ID:?app service id is required}"
  : "${ZEROPS_TOKEN:?ZEROPS_TOKEN is required}"
  : "${STAGE_SHELL_URL:?stage shell URL is required}"
  if [ ! -e "$state/app.status" ] || [ "$(cat "$state/app.status")" != 0 ]; then
    echo "::error::the app push of this job did not finish; no storefront push may start"
    return 1
  fi
  if ! read -r expected <"$state/app.version" || [ -z "$expected" ]; then
    echo "::error::the app push did not identify its Zerops version; no storefront push may start"
    return 1
  fi
  deadline=$((SECONDS + ${APP_LIVE_SECONDS:-120}))
  while true; do
    stack="$(curl -fsS --retry 3 -H "Authorization: Bearer $ZEROPS_TOKEN" "$api/service-stack/$service_id" || true)"
    status="$(jq -r '.status // empty' <<<"$stack" 2>/dev/null || true)"
    # appVersionName can change even when Zerops rolls back. Require both the version we submitted
    # and the SHA stamped into the archive that actually serves the public readiness request.
    active="$(jq -r '.activeAppVersion | select(.status == "ACTIVE") | .id // empty' <<<"$stack" 2>/dev/null || true)"
    if [ "$status" = ACTIVE ] && [ "$active" = "$expected" ]; then
      response="$(curl -q -sS --max-time 10 --max-filesize 256 -H 'Cache-Control: no-cache' \
        -w '%{response_code}:%header{x-ontos-deployment-sha}' "${STAGE_SHELL_URL%/}/_host/ready")" || response=''
      if [ "$response" = $'ready\n200:'"$RELEASE_SHA" ]; then
        touch "$state/app.live"
        echo "the app service is ACTIVE on $RELEASE_SHA (version $active); the storefront pushes may start"
        return 0
      fi
    fi
    if ((SECONDS >= deadline)); then
      echo "::error::the app service is ${status:-unreadable}, active version ${active:-unknown}, not ACTIVE on $RELEASE_SHA ($expected) at public readiness; no storefront push starts"
      summary "**The app did not go live on $RELEASE_SHA** (expected $expected, active ${active:-unknown}). No storefront was deployed."
      return 1
    fi
    sleep "${APP_LIVE_POLL_SECONDS:-5}"
  done
}

# Why the app did not go live, in the job summary, so the operator reads it without opening Zerops: the app push's own
# failure lines and the app host's refusal lines from <runtime log> (the composition publication refusal names its
# reasons and what to do). Nothing when the app went live or no app push started in this job.
refusal() {
  local runtime="$1" pushed='' reasons
  [ -e "$state/app.log" ] && [ ! -e "$state/app.live" ] || return 0
  pushed="$(grep -E 'DEPLOY_FAILED|BUILD_FAILED|PREPARING_RUNTIME_FAILED|BUILD_VALIDATION_FAILED|CANCELLED|build and deploy (FAILED|CANCELED)|upload refused|answered HTTP|still [A-Z_]+ after|HELD: |IS STILL RUNNING|CANCELLATION CAME TOO LATE' "$state/app.log" || true)"
  reasons="$(grep -E 'composition publication (failed|died)|What to do|\[app-host\] (stopped|BOOT REFUSED)' "$runtime" 2>/dev/null |
    sed -E 's/^.*(\[app-host\])/\1/' | awk '!seen[$0]++' | tail -n 40 || true)"
  {
    echo "## The app did not go live on $RELEASE_SHA"
    echo
    echo 'No storefront was deployed: every storefront still runs its previous version, matching the app that serves.'
    echo
    if [ -n "$pushed" ]; then
      echo 'The app push says:'
      echo
      printf '```text\n%s\n```\n\n' "$pushed"
    fi
    if [ -n "$reasons" ]; then
      echo 'The app says why it refused:'
      echo
      printf '```text\n%s\n```\n' "$reasons"
    else
      echo 'The app runtime log carries no refusal line; its last lines:'
      echo
      printf '```text\n%s\n```\n' "$(tail -n 40 "$runtime" 2>/dev/null || true)"
    fi
  } | tee -a "${GITHUB_STEP_SUMMARY:-/dev/null}"
}

case "${1:-}" in
  start) [ "$#" -eq 2 ] || { echo 'usage: stage-push.sh start <service>' >&2; exit 2; }; start "$2" ;;
  wait) [ "$#" -ge 2 ] || { echo 'usage: stage-push.sh wait <service>...' >&2; exit 2; }; shift; wait_for "$@" ;;
  live-app) [ "$#" -eq 1 ] || { echo 'usage: stage-push.sh live-app' >&2; exit 2; }; live_app ;;
  refusal) [ "$#" -eq 2 ] || { echo 'usage: stage-push.sh refusal <runtime log>' >&2; exit 2; }; refusal "$2" ;;
  wait-started)
    mapfile -t started < <(find "$state" -maxdepth 1 -name '*.log' -exec basename {} .log \; | LC_ALL=C sort)
    if [ "${#started[@]}" -eq 0 ]; then echo 'no push was started in this job'; exit 0; fi
    wait_for "${started[@]}"
    ;;
  *) echo 'usage: stage-push.sh start|wait|live-app|refusal|wait-started …' >&2; exit 2 ;;
esac
