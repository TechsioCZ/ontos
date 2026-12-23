#!/usr/bin/env bash
# Pushes the release commit and proven bundles to one Zerops service and waits for its
# build and deploy. Like `zcli push`, but the package uploads over HTTP/1.1 with curl: Zerops silently drops a zcli
# upload that runs longer than about 30 s.
#
#   ZEROPS_TOKEN=… push-service.sh <service-id> <setup> <version-name> [deployed-id-file]
#
# The `storefront`, `shop` and `n1` setups ship only the storefront the runner built
# (scripts/zerops/build-storefront.sh): app/.zerops-storefront.tar.gz and its manifest app/.zerops-storefront.json, run
# from the directory that build staged. Zerops unpacks it.
#
# Diagnostics of the upload (no secret reaches the log):
#   PUSH_PROJECT_HOSTS="<host> …"   the project's public hostnames; each attempt says whether the upload host resolves to
#                                   the same address, i.e. whether the upload enters through the project's own balancer.
#   ONTOS_PUSH_UPLOAD_LIMIT_RATE=8M an experiment, off unless set: curl --limit-rate for the upload, to test whether a
#                                   slower, steadier upload avoids the project-wide stall. A rate below package size / 25 s
#                                   (about 10M for the 230 MB app package) makes every attempt slower than the limit
#                                   below, so the upload goes three times and the push fails.
#   ONTOS_PUSH_UPLOAD_WARMUP=true   off unless set: the first upload of this service shares one curl invocation with a
#                                   credential-free HEAD to the upload host's origin, so the PUT that follows reuses
#                                   that connection instead of paying TCP slow start on a 105 MB body (job
#                                   133137182166: cold attempt total 27.73 s at speed_upload 3,961,637, the next
#                                   attempt 6 s at 18,208,644, which is what makes the 25 s rule below fire on a
#                                   healthy upload). The warm-up can never fail the push: any answer, curl error or
#                                   timeout (cap 15 s) is logged on its own fact line, only the upload's own status
#                                   decides the attempt, and the warm-up's measured seconds come off the duration the
#                                   25 s rule below judges.
#
# Keep the package small and push one service at a time: Zerops silently truncates an upload that runs longer
# than about 30 s, so a slower upload goes again (UPLOAD_LIMIT_SECONDS, default 25).
#
# The wait for the deploy (settings, each an environment variable; the stage delivery sets the first through its
# `deploying-limit-seconds` input, .github/actions/deliver-stage):
#   DEPLOYING_LIMIT_SECONDS=1200    how long the app version may stay DEPLOYING (its new container started, never ready)
#                                   before this waiter holds the release: it cancels the Zerops process and fails.
#   DEPLOY_LIMIT_SECONDS=3600       the whole wait; past it the waiter cancels the Zerops process the same way and fails.
#   CANCEL_CONFIRM_SECONDS=180      how long a cancellation may take to show on the process before the waiter reports
#                                   the process still running.
set -euo pipefail
# Include packaging and every upload in the end-to-end duration. The truncation budget is per attempt.
push_started=$SECONDS

service_id="${1:?service id is required}"
setup="${2:?zerops.yaml setup is required}"
version_name="${3:?version name is required}"
deployed_id_file="${4:-}"
: "${ZEROPS_TOKEN:?ZEROPS_TOKEN is required}"
api='https://api.app-prg1.zerops.io/api/rest/public'
auth=(-H "Authorization: Bearer $ZEROPS_TOKEN")
work="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/zerops-push.XXXXXX")"
trap 'rm -rf "$work"' EXIT

# Every step line carries a UTC timestamp with milliseconds and the service name, written as it happens, so four
# parallel pushes stay readable and a stage freeze can be placed against the step that coincides with it. Lines never
# carry the token or the upload URL.
service_name="${PUSH_SERVICE_NAME:-$setup}"
# EPOCHREALTIME and printf's %(…)T need bash 5 or later (GitHub's Ubuntu runners have it; macOS ships bash 3.2).
stamp() {
  local now="${EPOCHREALTIME/,/.}"
  local fraction="${now#*.}000"
  TZ=UTC printf '%(%Y-%m-%dT%H:%M:%S)T.%sZ' "${now%.*}" "${fraction:0:3}"
}
log() { printf '%s [%s] %s\n' "$(stamp)" "$service_name" "$*"; }
log_error() { log "$@" >&2; }

# POSIX (pax) headers like zcli's Go archive/tar; Zerops rejects the GNU format.
# Member names carry no './' prefix, as zcli writes them; Zerops cannot identify an archive of './…' members.
# Stage a service-specific package, never mutate the runner's shared Git index.
mkdir -p "$work/source"
setup_file=app/zerops.yaml
package="$setup"
if [ "$setup" = app ] && [ -n "${ZEROPS_NATIVE_RELEASE:-}" ]; then package=native; fi
case "$package" in
  native)
    operation=build-and-deploy
    # CI proved the native package on this commit. No repository token, source or pnpm cache is sent.
    native="${ZEROPS_NATIVE_RELEASE:?}"
    if [ "$setup" != app ] || [ "$(git rev-parse --verify 'HEAD^{commit}')" != "$version_name" ] ||
      [ "$(cat "$native/expected-revision")" != "$version_name" ]; then
      log_error 'the proven native app differs from the requested release'
      exit 1
    fi
    for file in expected-revision expected-units native.sha256 dependencies.sha256 assemble.sh download.conf dependencies.conf zerops.yaml; do
      test -s "$native/$file"
      cp "$native/$file" "$work/source/"
    done
    setup_file="$work/source/zerops.yaml"
    ;;
  storefront | shop | n1)
    # The deploy-only endpoint takes the setup in the request, not in the web root. No build container
    # or second packaging step between the verified Next archive and the container that will run it.
    operation=deploy
    for file in app/zerops.yaml app/.zerops-storefront.tar.gz app/.zerops-storefront.json; do
      if [ ! -f "$file" ]; then
        log_error "the $setup push needs $file (staged by scripts/zerops/build-storefront.sh)"
        exit 1
      fi
    done
    mkdir -p "$work/source/app"
    cp app/.zerops-storefront.tar.gz app/.zerops-storefront.json "$work/source/app/"
    ;;
  app)
    operation=build-and-deploy
    # The runner-built units (scripts/zerops/pack-prebuilt-units.sh). Without them the Zerops build would rebuild all
    # served units in its slow build container, so an app push without them fails here, before any Zerops call.
    if [ ! -s app/.zerops-prebuilt.tar.zst ]; then
      log_error "the app push needs app/.zerops-prebuilt.tar.zst (the packed unit builds)"
      exit 1
    fi
    # Send the selected snapshot once. The build already needs its Git objects to resolve build inputs, so
    # re-create the work files there instead of also uploading a second, gzip-compressed copy. A fresh index
    # carries no credentials, hooks, local changes, untracked files, other branches or history from the runner.
    revision="$(git rev-parse --verify 'HEAD^{commit}')"
    if [ "$revision" != "$version_name" ]; then
      log_error 'the app source commit differs from the requested release'
      exit 1
    fi
    source_dir="$work/snapshot"
    git init --quiet --template= --object-format=sha1 "$source_dir"
    {
      git rev-parse "$revision" "$revision^{tree}"
      git ls-tree -rt --full-tree --format='%(objectname)' "$revision"
    } | git pack-objects --quiet --window=0 --compression=0 --no-reuse-object "$source_dir/.git/objects/pack/pack" >/dev/null
    printf '%s\n' "$revision" >"$source_dir/.git/HEAD"
    printf '%s\n' "$revision" >"$source_dir/.git/shallow"
    git -C "$source_dir" read-tree "$revision"
    # The materialized setup and build.prepareCommands' installer must already be present before checkout-index.
    # Keep the canonical catalog inputs the Merchandise operator reads, not the storefront or the test trees.
    git -C "$source_dir" ls-files -z -- app/zerops.yaml app/scripts/install-zerops-bun.sh \
      ':(glob)**/node_modules/**' ':(glob)**/.output/**' '*.map' ':(glob)**/tests/**' docs app/docs \
      ':(glob)**/.codex/**' ':(glob)**/.next/**' ':(glob)**/.cache/**' \
      app/akros-storefront/src app/akros-storefront/public app/n1-storefront/src app/n1-storefront/public \
      ':(exclude)app/akros-storefront/src/catalog-import' | git -C "$source_dir" update-index --skip-worktree -z --stdin
    # Compress across the whole snapshot, rather than resetting deflate for each of the 25k+ source files.
    # The long window decodes with stock zstd. The outer pax package is the format required by Zerops.
    mkdir -p "$work/source/app/scripts"
    tar -C "$source_dir" -cf - .git | zstd -q --long=27 -8 -T2 -o "$work/source/app/.zerops-source.tar.zst"
    git show "$revision:app/scripts/install-zerops-bun.sh" >"$work/source/app/scripts/install-zerops-bun.sh"
    cp app/zerops.yaml app/.zerops-prebuilt.tar.zst "$work/source/app/"
    ;;
  *)
    log_error "unknown zerops.yaml setup: $setup"
    exit 1
    ;;
esac
mapfile -t entries < <(find "$work/source" -mindepth 1 -maxdepth 1 -printf '%P\n' | sort)
tar --format=pax -C "$work/source" -czf "$work/package.tar.gz" -- "${entries[@]}"
log "package: $(du -h "$work/package.tar.gz" | cut -f1) ($(wc -c <"$work/package.tar.gz" | tr -d ' ') bytes)"

# One Zerops API request: <method> <path under the API> [curl arguments...]. A 2xx answer's body goes to stdout. Any
# other answer fails the push with the status and the body Zerops sent, which carries its reason (a refused zerops.yaml
# names the field); the token travels only in the Authorization header and is never printed.
zerops_api() {
  local method="$1" path="$2" body code exit_code=0
  shift 2
  body="$(mktemp "$work/response.XXXXXX")"
  code="$(curl -sS -o "$body" -w '%{http_code}' -X "$method" "${auth[@]}" "$@" "$api$path")" || exit_code=$?
  if ((exit_code != 0)); then
    log_error "Zerops $method $path got no answer (curl exit $exit_code)"
    return 1
  fi
  if [[ "$code" != 2?? ]]; then
    log_error "Zerops $method $path answered HTTP $code: $(head -c 8192 "$body")"
    return 1
  fi
  cat "$body"
}

# The host of a URL, nothing else: no scheme, user info, port, path, query or fragment (the signed query is a secret).
url_host() {
  local rest="${1#*://}"
  rest="${rest%%[/?#]*}"
  rest="${rest##*@}"
  if [[ "$rest" == \[* ]]; then
    rest="${rest#\[}"
    rest="${rest%%]*}"
  elif [[ "$rest" =~ ^(.*):[0-9]+$ ]]; then
    rest="${BASH_REMATCH[1]}"
  fi
  printf '%s' "$rest"
}

# A host's addresses, one per line (none when it does not resolve). An address literal is its own address.
host_addresses() {
  if [[ "$1" =~ ^[0-9.]+$ || "$1" == *:* ]]; then
    printf '%s\n' "$1"
  elif command -v getent >/dev/null; then
    getent ahosts "$1" | awk '{ print $1 }' | sort -u
  else
    { dig +short A "$1"; dig +short AAAA "$1"; } | grep -E '^[0-9A-Fa-f:.]+$' | sort -u
  fi
}

# The scheme and authority of a URL and nothing else: no user info, path, query or fragment (the signed query is a
# secret). The warm-up request below goes here: the same host and port the real upload reaches, without a credential.
url_origin() {
  local scheme="${1%%://*}" authority="${1#*://}"
  authority="${authority%%[/?#]*}"
  authority="${authority##*@}"
  printf '%s://%s/' "$scheme" "$authority"
}

# "family IPv4+IPv6, same address as project entry: yes" for the upload host; never an address or a URL.
upload_route() {
  local addresses project='' family='' entry=unknown
  addresses="$(host_addresses "$1" || true)"
  grep -q '\.' <<<"$addresses" && family=IPv4
  grep -q ':' <<<"$addresses" && family="${family:+$family+}IPv6"
  if [ -n "${PUSH_PROJECT_HOSTS:-}" ] && [ -n "$addresses" ]; then
    for host in $PUSH_PROJECT_HOSTS; do project+="$(host_addresses "$host" || true)"$'\n'; done
    entry=no
    if [ -n "$(comm -12 <(sort -u <<<"$addresses") <(grep -v '^$' <<<"$project" | sort -u))" ]; then entry=yes; fi
  fi
  printf 'family %s, same address as project entry: %s' "${family:-unresolved}" "$entry"
}

# Off unless set; see the header.
rate_args=()
if [ -n "${ONTOS_PUSH_UPLOAD_LIMIT_RATE:-}" ]; then
  if ! [[ "$ONTOS_PUSH_UPLOAD_LIMIT_RATE" =~ ^[0-9]+[kKmMgG]?$ ]]; then
    log_error "ONTOS_PUSH_UPLOAD_LIMIT_RATE must be a curl rate such as 8M"
    exit 1
  fi
  rate_args=(--limit-rate "$ONTOS_PUSH_UPLOAD_LIMIT_RATE")
  log "upload rate limited to $ONTOS_PUSH_UPLOAD_LIMIT_RATE (experiment)"
fi

# Off unless set; see the header. Only the words below are accepted, so a typo can neither turn the experiment on by
# accident nor read as a warm-up that ran. The value is checked before any remote mutation.
warmup_enabled=''
case "${ONTOS_PUSH_UPLOAD_WARMUP:-}" in
  '') ;;
  true | TRUE | True | 1 | yes | YES | on | ON) warmup_enabled=1 ;;
  false | FALSE | False | 0 | no | NO | off | OFF) ;;
  *)
    log_error "ONTOS_PUSH_UPLOAD_WARMUP must be true or false"
    exit 1
    ;;
esac

# Checked before any remote mutation: a typo must never turn into a wait without its bound.
for limit in DEPLOYING_LIMIT_SECONDS DEPLOY_LIMIT_SECONDS CANCEL_CONFIRM_SECONDS; do
  if ! [[ "${!limit:-0}" =~ ^[0-9]+$ ]]; then
    log_error "$limit must be a whole number of seconds"
    exit 1
  fi
done
deploying_limit_seconds="${DEPLOYING_LIMIT_SECONDS:-1200}"
deploy_limit_seconds="${DEPLOY_LIMIT_SECONDS:-3600}"
cancel_confirm_seconds="${CANCEL_CONFIRM_SECONDS:-180}"

timing_format='namelookup=%{time_namelookup} connect=%{time_connect} appconnect=%{time_appconnect} pretransfer=%{time_pretransfer} starttransfer=%{time_starttransfer} total=%{time_total} speed_upload=%{speed_upload} size_upload=%{size_upload} http_code=%{http_code}'

# One tiny throwaway request to the host the upload goes to, in the same curl invocation as that upload. A HEAD to the
# host root: the same address, TLS and proxy entry the upload reaches, but no path, no signed query, no user info and
# never the token, so it cannot consume the signed upload URL, cannot store anything and sends no credential anywhere
# new. `--next` keeps curl's connection pool between the two requests, so the PUT inherits the warmed connection and its
# grown congestion window; a separate curl process could not, which is why warming used to buy nothing. Any answer,
# curl error or timeout is logged on its own fact line and the push continues unchanged: only the upload's own status
# decides the attempt, and the warm-up's own seconds come off the attempt's duration, so a warm-up that hangs can
# neither fail the push nor eat the truncation budget below. The cap bounds what it can add to the push.
warmup_timeout_seconds=15

# An upload that took longer than the limit is assumed truncated and goes again to a fresh app version. Zerops
# answered 2xx to a curl that sent every byte and still kept a truncated package (2026-10-30), and the API reports no
# stored size or checksum, so neither the status nor the byte count can replace this rule.
# On 2026-11-15, run 43686287361 accepted a 33 s upload with HTTP 200 and the full byte count, then Zerops
# reported "failed to identify artifact file format". The limit must stay below Zerops's ~30 s boundary and must not
# scale with package size.
upload_limit_seconds="${UPLOAD_LIMIT_SECONDS:-25}"
package_bytes="$(wc -c <"$work/package.tar.gz" | tr -d ' ')"
for attempt in 1 2 3; do
  log "app version create started (attempt $attempt)"
  created="$(jq -n --arg name "$version_name" '{name: $name}' |
    zerops_api POST "/service-stack/$service_id/app-version" -H 'content-type: application/json' -d @-)"
  version_id="$(jq -er '.id' <<<"$created")"
  upload_url="$(jq -er '.uploadUrl' <<<"$created")"
  log "app version create ended (attempt $attempt): version $version_id"
  upload_host="$(url_host "$upload_url")"
  log "upload started (attempt $attempt, $package_bytes bytes): host $upload_host, $(upload_route "$upload_host")"
  # One curl invocation, so one connection: the warm-up HEAD described above (before the first upload of this service
  # only) and then the upload itself, `--next` between them. Each request writes its own fact line, labelled so that
  # neither can be read as the other, and the upload's line stays exactly the timing format the facts have always used.
  requests=()
  warmup_started=''
  if ((attempt == 1)) && [ -n "$warmup_enabled" ]; then
    warmup_started="$(stamp)"
    requests+=(-sS --http1.1 -I --max-time "$warmup_timeout_seconds" -o /dev/null
      -w "request=warmup $timing_format curl_exit=%{exitcode}\n" "$(url_origin "$upload_url")" --next)
  fi
  # The signed upload URL is a secret: a refused upload names its status and Zerops's answer, never the URL.
  requests+=(-sS --http1.1 --retry 2 "${rate_args[@]}" -X PUT -T "$work/package.tar.gz" -o "$work/upload-response"
    -w "request=upload $timing_format\n" "$upload_url")
  started="$(date +%s)"
  curl_exit=0
  written="$(curl "${requests[@]}")" || curl_exit=$?
  # The warm-up's own seconds belong to the warm-up: they come off the attempt's duration below, so a slow warm-up
  # cannot turn a healthy upload into a redone one. Truncated to whole seconds, which charges the upload at most one
  # second too much, and zero when the warm-up wrote no duration, which never shortens the upload's measured time.
  warmup_charge=0
  if [ -n "$warmup_started" ]; then
    warmup_fact="$(grep '^request=warmup ' <<<"$written" || true)"
    warmup_fact="${warmup_fact#request=warmup }"
    warmup_fact="${warmup_fact:-curl_exit=$curl_exit}"
    note=''
    [[ "${warmup_fact##*curl_exit=}" == 0 ]] || note=' (the warm-up failed; the push continues)'
    log "upload warm-up (attempt $attempt, 0 bytes): host $upload_host, started $warmup_started, $warmup_fact$note"
    warmup_seconds="${warmup_fact##*total=}"
    warmup_seconds="${warmup_seconds%% *}"
    warmup_charge="${warmup_seconds%%[.,]*}"
    [[ "$warmup_charge" =~ ^[0-9]+$ ]] || warmup_charge=0
  fi
  timing="$(grep '^request=upload ' <<<"$written" || true)"
  if [ -z "$timing" ]; then
    log_error "upload (attempt $attempt) wrote no timing (curl exit $curl_exit); the limit below cannot be applied"
    exit 1
  fi
  timing="${timing#request=upload }"
  upload_code="${timing##*http_code=}"
  # A reset during PUT can leave curl reporting only 100 Continue and no response body.
  # Never build a possibly partial upload or reuse its signed URL. A final HTTP refusal
  # still stops the push immediately; transport retries share the slow-upload budget.
  if ((curl_exit != 0)); then
    log_error "upload interrupted (attempt $attempt): HTTP $upload_code (curl exit $curl_exit)"
    case "$curl_exit" in
      18 | 28 | 52 | 55 | 56)
        if ((attempt < 3)) && [[ "$upload_code" == [012]?? ]]; then
          continue
        fi
        ;;
    esac
    exit 1
  fi
  if [[ "$upload_code" != 2?? ]]; then
    log_error "upload refused (attempt $attempt): HTTP $upload_code (curl exit $curl_exit): $(head -c 8192 "$work/upload-response")"
    exit 1
  fi
  took=$(($(date +%s) - started - warmup_charge))
  log "upload timing (attempt $attempt): $timing"
  log "upload ended (attempt $attempt, $package_bytes bytes): uploaded in ${took}s (attempt $attempt)"
  ((took <= upload_limit_seconds)) && break
  if ((attempt == 3)); then
    log_error "every upload took longer than ${upload_limit_seconds}s; Zerops would build a truncated package"
    exit 1
  fi
done

# Where Zerops spent the process: every timestamp the finished process and its app version report, by field path,
# oldest first. Only field names and times reach the log. A diagnostic: a failed read is logged and changes nothing.
zerops_timeline() {
  local version stamps
  version="$(zerops_api GET "/app-version/$version_id" 2>/dev/null)" || version='{}'
  stamps="$(jq -rn --argjson process "$1" --argjson version "$version" '
    [{process: $process, version: $version} | paths(type == "string") as $path
      | {path: ($path | map(tostring) | join(".")), value: getpath($path)}
      | select(.value | test("^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9:.]+"))]
    | sort_by(.value) | .[] | "\(.value) \(.path)"' 2>/dev/null)" || stamps=''
  if [ -z "$stamps" ]; then
    log 'zerops timeline: no timestamps readable'
    return 0
  fi
  while IFS= read -r line; do log "zerops timeline: $line"; done <<<"$stamps"
}

# The waiter gives up on a deploy that has not ended in time (the limits in the header). Leaving the Zerops process
# running would let it put the new release live by itself later, after this pipeline failed and skipped every step
# that must follow go-live. Zerops did not end a DEV deploy whose app host never became ready at the readinessCheck's
# 15 m failureTimeout (2026-12-20: DEPLOYING for the whole hour), so this waiter ends it: it cancels the process it
# polls through the public API's process cancel (`PUT /process/<id>/cancel`, PutProcessCancel of Zerops's Go SDK) and
# reads the process until Zerops reports it CANCELED or FAILED with this app version not ACTIVE, i.e. the previous
# release still serves. A cancellation it cannot confirm is reported in capitals: the process is still running and an
# operator must cancel it before anything else.
cancel_and_fail() {
  local why="$1" cancel_deadline state status version_status
  log_error "$why"
  log_error "cancelling Zerops process $process_id so app version $version_id cannot go live after this waiter has failed"
  if zerops_api PUT "/process/$process_id/cancel" >/dev/null; then
    cancel_deadline=$((SECONDS + cancel_confirm_seconds))
    while true; do
      state="$(zerops_api GET "/process/$process_id" --retry 6 --retry-max-time 60)" || state='{}'
      status="$(jq -r '.status // "unreadable"' <<<"$state" 2>/dev/null)" || status=unreadable
      version_status="$(jq -r --arg id "$version_id" '.appVersion | select(.id == $id) | .status // empty' <<<"$state" 2>/dev/null)" ||
        version_status=''
      if [ "$status" = FINISHED ] || [ "$version_status" = ACTIVE ]; then
        log_error "THE CANCELLATION CAME TOO LATE: Zerops process $process_id is $status and app version $version_id ${version_status:-has an unknown state}; the new release may be live with nothing that must follow go-live run. Check the service before anything else"
        zerops_timeline "$state"
        exit 1
      fi
      if [ "$status" = CANCELED ] || [ "$status" = FAILED ]; then
        log_error "HELD: Zerops process $process_id is $status and app version $version_id ${version_status:-is not active}; the new release was not installed and the previous release keeps serving"
        zerops_timeline "$state"
        exit 1
      fi
      if ((SECONDS >= cancel_deadline)); then
        log_error "the cancellation of Zerops process $process_id did not show within ${cancel_confirm_seconds}s (process ${status}, app version ${version_status:-unknown})"
        break
      fi
      sleep "${DEPLOY_POLL_SECONDS:-5}"
    done
  fi
  log_error "ZEROPS PROCESS $process_id IS STILL RUNNING: this waiter could not cancel it, and it can still put app version $version_id live by itself. AN OPERATOR MUST CANCEL IT (Zerops GUI: the service's running process, or PUT /process/$process_id/cancel) BEFORE ANYTHING ELSE"
  exit 1
}

label="${operation//-/ }"
log "$label request started"
process="$(jq -n --rawfile yaml "$setup_file" --arg setup "$setup" '{zeropsYaml: $yaml, zeropsYamlSetup: $setup}' |
  zerops_api PUT "/app-version/$version_id/$operation" -H 'content-type: application/json' -d @-)"
process_id="$(jq -er '.id' <<<"$process")"
log "$label request ended"
log "$label process $process_id for app version $version_id"
# Polling only reads, so a transient answer (408, 429, 5xx, a timeout) is asked again with back-off. The deadline bounds
# the whole wait (deploy_limit_seconds). A 5 s period lets the job end within seconds of the deploy (15 s added up to
# 12 s per push, runs of 2026-11-15); it changes no upload rule.
wait_started=$SECONDS
deadline=$((wait_started + deploy_limit_seconds))
# An app host that refuses its boot holds there, up and never ready (scripts/zerops/boot-refusal.mts), and Zerops kept
# such an app version DEPLOYING past the readinessCheck's 15 m failureTimeout (app/zerops.yaml; DEV 2026-12-20, the
# whole hour). deploying_limit_seconds (default 20 min: that 15 m and a margin) holds the release then. The time a
# healthy deploy takes is this script's own `<setup> deployed in <n>s` line; this file records no DEV figure for it.
deploying_since=''
previous_status=''
previous_version_status=''
while true; do
  state="$(zerops_api GET "/process/$process_id" --retry 6 --retry-max-time 180)"
  status="$(jq -r '.status' <<<"$state")"
  if [ "$status" != "$previous_status" ]; then
    log "process state: $status"
    previous_status="$status"
  fi
  # The native process can lag its app version's terminal result. Inspect only our exact submitted version, never
  # the service's currently active release. No log substring (or a different container's failed boot) is authority
  # for this decision. These terminal states are defined by Zerops's public AppVersionStatusEnum.
  version_status="$(jq -r --arg id "$version_id" '.appVersion | select(.id == $id) | .status // empty' <<<"$state")"
  if [ -n "$version_status" ] && [ "$version_status" != "$previous_version_status" ]; then
    log "app version state: $version_status (wait elapsed $((SECONDS - wait_started))s)"
    previous_version_status="$version_status"
  fi
  if [ "$previous_version_status" = DEPLOYING ]; then
    deploying_since="${deploying_since:-$SECONDS}"
    if ((SECONDS - deploying_since >= deploying_limit_seconds)); then
      cancel_and_fail "$setup app version $version_id still DEPLOYING after $((SECONDS - deploying_since))s (DEPLOYING_LIMIT_SECONDS=${deploying_limit_seconds}): the new container never became ready, so this waiter holds the new release. Why: the newest '[app-host] BOOT REFUSED (<reason>)' line of the app's runtime log (zcli service log; the stage delivery quotes it in its job summary)"
    fi
  fi
  case "$version_status" in
    DEPLOY_FAILED | BUILD_FAILED | PREPARING_RUNTIME_FAILED | BUILD_VALIDATION_FAILED | CANCELLED)
      log_error "$setup app version $version_id $version_status; native process status: $status"
      log_error "Native process $process_id was not canceled; exiting this CI waiter does not stop or supersede it"
      zerops_timeline "$state"
      exit 1
      ;;
  esac
  case "$status" in
    FINISHED)
      # Only the version submitted for deployment, never an abandoned upload or a mutable service label.
      if [ -n "$deployed_id_file" ]; then printf '%s\n' "$version_id" >"$deployed_id_file"; fi
      log "$setup deployed in $((SECONDS - push_started))s"
      zerops_timeline "$state"
      exit 0
      ;;
    FAILED | CANCELED)
      log_error "$setup $label $status"
      # The Actions log is public: print the failure fields and key names only, never the user who started it.
      jq -c '{keys: keys, actionName, finished, failReason, error, publicMeta}' <<<"$state" >&2 || true
      exit 1
      ;;
  esac
  if ((SECONDS >= deadline)); then
    cancel_and_fail "service $service_id ($setup): $label process $process_id still $status after ${deploy_limit_seconds}s (DEPLOY_LIMIT_SECONDS)"
  fi
  sleep "${DEPLOY_POLL_SECONDS:-5}"
done
