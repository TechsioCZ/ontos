#!/usr/bin/env bash
# Where the app's Zerops runtime phase goes: the boot stages the new app container logged ([boot-timing], from
# scripts/zerops/boot-stage-timing.mts), its release unpack and its first traffic, then the handover of the container
# it replaces (superseded, drained, signalled, port closed), read from the service's runtime log while the app push runs
# (.github/actions/deliver-stage). Zerops activates the new version 25-35 s after the new container serves (runs
# 44165917689, 44169843297); the handover lines say how much of that the old container's stop takes. Measurement only:
# it never fails the delivery. Only `verify` does, on a boot stage the release must not leave failed.
#
#   app-boot-stages.sh start    from the app push on, reads the log every 10 s in the background until a container
#                               that started serving after the push has logged its whole boot and the container it
#                               replaced has closed its public port, and returns at once
#   app-boot-stages.sh report   prints what was read and adds it to the step summary; it never waits
#   app-boot-stages.sh verify   fails when the new container's boot logged a failed Symmy demo bootstrap stage: app-host
#                               publishes the release anyway (scripts/zerops/app-host.mts), so the Symmy routes, grants
#                               and policies it reapplies would otherwise stay broken without anyone seeing it
#
# zcli returns only the newest 1000 runtime lines, and the app logs a few hundred a minute while two containers run,
# so the boot is collected as it happens: read once after FINISHED, the unpack and the first boot stages were gone
# (run 44155794576). The container whose boot ended last is the new one; its lines are told apart by their host name.
set -uo pipefail
: "${RUNNER_TEMP:?RUNNER_TEMP is required}"
out="$RUNNER_TEMP/app-boot-stages"
POLL_SECONDS=10
# The app deploy's own limit (scripts/zerops/push-service.sh): a boot that has not ended by then never will here.
POLL_LIMIT_SECONDS=2700
# How long the handover is followed once the new container serves: the old host's drain lasts at most 45 s
# (scripts/zerops/supersede-drain.mts), and Zerops stops it once traffic moved.
HANDOVER_LIMIT_SECONDS=240

# The newest completed boot among <log>'s lines: the host of its last start-to-serving line, or nothing.
newest_boot() { grep -a 'stage=host.start-to-serving' "$1" | tail -n 1 | awk '{print $3}'; }

# The lines of <node>'s boot in <log>, as `<time>  <message>`, in the log's order.
boot_lines() {
  grep -aF " $2 " "$1" |
    grep -aE '\[boot-timing\]|unpacked app release|app release .* is already unpacked|accepting application traffic|\[app-host\] stage Symmy|\[symmy-demo-[a-z-]+\]' |
    awk '{ time = $2; sub(/^[^ ]+ [^ ]+ [^ ]+ [^ ]+ [^ ]+ [^ ]+ [^ ]+ /, ""); print time "  " $0 }'
}

# The handover of every container other than <node> in <log> since <time> (the new container's first line), as
# `<time>  <host>  <message>`, in the log's order.
HANDOVER='superseded by composition|drain (started|ended)|received; stopping gracefully|\[app-host\] stopping:|public port closed|\[app-host\] stopped'
handover_lines() {
  grep -aE "$HANDOVER" "$1" |
    awk -v node="$2" -v since="$3" '$3 != node && $2 >= since { time = $2; host = $3; sub(/^[^ ]+ [^ ]+ [^ ]+ [^ ]+ [^ ]+ [^ ]+ [^ ]+ /, ""); print time "  " host "  " $0 }'
}

# Everything read so far about <node>: its boot, then the handover of the container it replaced.
write_stages() {
  local boot
  boot="$(LC_ALL=C sort -u "$out/log" | boot_lines /dev/stdin "$1")"
  {
    echo "app container $1:"
    printf '%s\n' "$boot"
    echo 'handover of the container it replaced:'
    LC_ALL=C sort -u "$out/log" | handover_lines /dev/stdin "$1" "${boot%%  *}"
  } >"$out/stages.next"
  mv "$out/stages.next" "$out/stages"
}

collect() {
  local started read_log before node='' booted=''
  started="$(date +%s)"
  : >"$out/log"
  if ! npm install --global @zerops/zcli@1.1.3 >/dev/null 2>&1 || ! zcli login "${ZEROPS_TOKEN:?}" >/dev/null 2>&1; then
    echo 'the app runtime log could not be read' >"$out/stages"
    return 0
  fi
  read_log="$(mktemp)"
  # The container that served before this push: its boot is already in the log and is not the one measured.
  zcli service log --project-id "${ZEROPS_PROJECT_ID:?}" --service-id "${ZEROPS_APP_SERVICE_ID:?}" \
    --limit 1000 --format FULL >"$read_log" 2>/dev/null || true
  before="$(newest_boot "$read_log")"
  while [ $(($(date +%s) - started)) -lt "$POLL_LIMIT_SECONDS" ]; do
    if zcli service log --project-id "$ZEROPS_PROJECT_ID" --service-id "$ZEROPS_APP_SERVICE_ID" \
      --limit 1000 --format FULL >"$read_log" 2>/dev/null; then
      # Retain boot evidence even for a host that never logs start-to-serving. Do not accumulate
      # thousands of unrelated request lines from the serving container on every read.
      grep -aE "$HANDOVER|\\[boot-timing\\]|unpacked app release|app release .* is already unpacked|accepting application traffic|\\[app-host\\] (stage Symmy|starting deployment)|\\[symmy-demo-[a-z-]+\\]|\\[release-blocker\\]" "$read_log" >>"$out/log" || true
      if [ -z "$booted" ]; then
        node="$(newest_boot "$read_log")"
        if [ -n "$node" ] && [ "$node" != "$before" ]; then booted="$(date +%s)"; fi
      fi
      if [ -n "$booted" ]; then
        write_stages "$node"
        if grep -q 'public port closed' "$out/stages" || [ $(($(date +%s) - booted)) -ge "$HANDOVER_LIMIT_SECONDS" ]; then
          return 0
        fi
      fi
    fi
    sleep "$POLL_SECONDS"
  done
  [ -n "$booted" ] || echo "no app container finished its boot within ${POLL_LIMIT_SECONDS}s of the push" >"$out/stages"
}

case "${1:-}" in
  start)
    rm -rf "$out"
    mkdir -p "$out"
    ( collect; touch "$out/done" ) </dev/null >/dev/null 2>&1 &
    ;;
  report)
    if [ ! -e "$out/stages" ]; then
      {
        echo 'the new app container had not finished its boot when the delivery ended'
        # A failed candidate can be gone from the live tail long before the failure step runs.
        # Bind evidence to its stamped SHA and node, never an old serving host or a request body.
        if [[ ${RELEASE_SHA:-} =~ ^[0-9a-f]{40}$ && -f "$out/log" ]]; then
          LC_ALL=C sort -u -k2,2 -k3,3 -k8 "$out/log" | awk -v sha="$RELEASE_SHA" '
            $8 == "[app-host]" && $9 == "starting" && $10 == "deployment" {
              candidate[$3] = ($11 == sha); next
            }
            !candidate[$3] { next }
            $8 == "[boot-timing]" && $9 ~ /^stage=(host|migrator)\.[a-z.-]+$/ &&
              $10 ~ /^ms=[0-9]+$/ && $11 ~ /^outcome=(ok|failed|interrupted)$/ {
              stage = $2 " " $9 " " $10 " " $11
            }
            match($0, /\[release-blocker\] (durable|delivery|unmatched) owner=[a-z0-9._-]+ count=[0-9]+$/) {
              message = substr($0, RSTART, RLENGTH)
              if (!seen[message]++) print $2, message
            }
            END { if (stage) print "Last observed boot stage:", stage }
          ' | tail -n 16
        fi
      } | tee -a "${GITHUB_STEP_SUMMARY:-/dev/null}"
      exit 0
    fi
    # Read while the handover goes on: the boot is complete, the handover so far is what the log held.
    [ -e "$out/done" ] || echo '(the handover was still being read when the delivery ended)' >>"$out/stages"
    cat "$out/stages"
    { echo '### App container boot stages'; echo '```'; cat "$out/stages"; echo '```'; } >>"${GITHUB_STEP_SUMMARY:-/dev/null}"
    ;;
  verify)
    if [ ! -e "$out/stages" ]; then
      echo '::warning::the new app container boot was not read; the Symmy demo bootstrap stages are unverified'
      exit 0
    fi
    # Enrollment cannot authorize a tenant-wide VAT handover. The operator must review it separately.
    if grep -aEq '\[app-host\] stage Symmy AKROS buyer VAT source=(manual|source_mismatch)$' "$out/stages"; then
      echo '::warning::AKROS buyer VAT imports are not authorized by the configured source. Review the TAX handover before sending vatPayer.'
    elif grep -aEq '\[app-host\] stage Symmy AKROS buyer VAT source=unavailable$' "$out/stages"; then
      echo '::warning::AKROS buyer VAT source configuration could not be decoded. TAX cannot accept buyer VAT imports.'
    fi
    failed="$(grep -aE '\[boot-timing\] stage=host\.symmy-demo[^ ]* .*outcome=(failed|interrupted)' "$out/stages")"
    if [ -n "$failed" ]; then
      printf '%s\n' "$failed"
      grep -aE '\[app-host\] stage Symmy|\[symmy-demo-[a-z-]+\] failed' "$out/stages"
      echo '::error::the Symmy demo bootstrap failed during the boot; the release left its routes, grants or policies unapplied'
      exit 1
    fi
    ;;
  *) echo 'usage: app-boot-stages.sh start|report|verify' >&2; exit 2 ;;
esac
exit 0
