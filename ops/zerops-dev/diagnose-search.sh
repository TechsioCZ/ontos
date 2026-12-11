#!/usr/bin/env bash
# Where OntOS staff search spends its time on DEV (zerops-dev.yml mode=diagnose-search), read-only:
# a fixed search load as demo-owner and superadmin, timed per phase; PostgreSQL statement and connection
# activity of each phase; a CPU profile of the Shell process during the sequential full searches.
# Needs the project VPN. Workflow logs are public: timings, statement shapes, counts and code locations only.
# Env: DB_URL (admin URL), ACCOUNTS_JSON (DEV_EXTRA_ACCOUNTS_JSON), OUT (private output directory).
set -euo pipefail
umask 077
: "${DB_URL:?}" "${ACCOUNTS_JSON:?}" "${OUT:?}"
API=https://ontos.web-revolution.cz/shell-super-app-api
here="$(cd "$(dirname "$0")" && pwd)"
mkdir -p "$OUT"

psqlq() { PGOPTIONS='-c default_transaction_read_only=on' psql "$DB_URL" --no-psqlrc --set ON_ERROR_STOP=1 -At -F $'\t' "$@"; }

ssh_key="$OUT/ssh/id_ed25519"
mkdir -p "$OUT/ssh"
ssh-keygen -q -t ed25519 -N '' -C ontos-dev-diagnose -f "$ssh_key"
remote() {
  ssh -o BatchMode=yes -o IdentitiesOnly=yes -i "$ssh_key" -o StrictHostKeyChecking=accept-new \
    -o UserKnownHostsFile="$OUT/ssh/known_hosts" -o ConnectTimeout=30 -o ServerAliveInterval=30 "${1:-app}" 'sh -l -s'
}
host_stats() {
  for host in app db18; do
    echo "## $host $1"
    printf '%s\n' 'nproc; cat /proc/loadavg; cat /sys/fs/cgroup/cpu.max /sys/fs/cgroup/cpu.stat 2>/dev/null | tr "\n" " "; echo' |
      remote "$host" 2>&1 | tail -n 4 || true
  done
}

echo '### PostgreSQL settings'
psqlq -c "select name, setting, coalesce(unit, '') from pg_settings where name in ('max_connections',
  'shared_buffers', 'work_mem', 'jit', 'effective_cache_size', 'random_page_cost', 'shared_preload_libraries',
  'max_parallel_workers_per_gather', 'track_io_timing', 'ssl') order by name"
# The library is preloaded; the bootstrap already revokes PUBLIC SELECT on its views (bootstrap-runtime-role).
psql "$DB_URL" --no-psqlrc --set ON_ERROR_STOP=1 -q -c 'create extension if not exists pg_stat_statements'
statements="$(psqlq -c "select count(*) from pg_extension where extname = 'pg_stat_statements'")"
echo "pg_stat_statements installed: $statements"
echo '### Client connections by login and state (before)'
psqlq -c "select usename, coalesce(state, '-'), count(*) from pg_stat_activity
  where backend_type = 'client backend' group by 1, 2 order by 1, 2"

snapshot() {
  if [[ "$statements" == 1 ]]; then
    psqlq -c "select s.queryid, r.rolname, s.calls, s.total_exec_time, s.rows, s.shared_blks_hit, s.shared_blks_read,
      regexp_replace(left(s.query, 300), '\s+', ' ', 'g') from pg_stat_statements s join pg_roles r on r.oid = s.userid
      where s.dbid = (select oid from pg_database where datname = current_database())" >"$OUT/statements-$1.tsv"
  else
    : >"$OUT/statements-$1.tsv"
  fi
}

# Connection activity about every 300 ms for the whole load.
while :; do
  psqlq -c "select extract(epoch from now()), usename, coalesce(state, '-'),
    coalesce(wait_event_type, '-'), coalesce(wait_event, '-'), count(*) from pg_stat_activity
    where backend_type = 'client backend' and pid <> pg_backend_pid() group by 1, 2, 3, 4, 5" 2>/dev/null || true
  sleep 0.3
done >"$OUT/activity.tsv" &
sampler=$!

sign_in() {
  jq -ce --arg e "$1" '[.tenants[].accounts[] | select(.email == $e) | {email, password}][0]' <<<"$ACCOUNTS_JSON" |
    curl -sS -c "$OUT/$2.jar" -H 'content-type: application/json' --data-binary @- -o /dev/null -w '%{http_code}' \
      "$API/auth/sign-in" | grep -qx 200
  curl -sS -b "$OUT/$2.jar" "$API/shell/composition" | jq -er '.compositionRevision' >"$OUT/$2.revision"
}
sign_in demo-owner@ontos.web-revolution.cz owner
sign_in superadmin@ontos.web-revolution.cz admin

phases="$OUT/phases.tsv"
: >"$phases"
# phase NAME JAR PATH BODY COUNT PARALLEL
phase() {
  local name=$1 jar=$2 path=$3 body=$4 count=$5 parallel=$6 start
  local post=()
  [[ -z "$body" ]] || post=(-H 'content-type: application/json' --data "$body")
  start="$(date +%s.%N)"
  seq "$count" | xargs -P "$parallel" -I{} curl -sS -b "$OUT/$jar.jar" -o /dev/null \
    -w '%{http_code} %{time_total}\n' "${post[@]}" "$API$path" >"$OUT/times-$name.txt" || true
  printf '%s\t%s\t%s\t%s\n' "$name" "$start" "$(date +%s.%N)" "$count" >>"$phases"
  snapshot "$name"
  sort -k2 -n "$OUT/times-$name.txt" | awk -v name="$name" '{t[NR] = $2 * 1000; c[$1]++}
    END {codes = ""; for (k in c) codes = codes " " k "x" c[k];
      printf "%-22s n=%d p50=%.0f p95=%.0f max=%.0f ms  status:%s\n", name, NR, t[int((NR + 1) / 2)],
        t[int(NR * 0.95 + 0.999)], t[NR], codes}'
}
owner_rev="$(cat "$OUT/owner.revision")"
admin_rev="$(cat "$OUT/admin.revision")"
full() { printf '{"compositionRevision":"%s","query":"%s"}' "$1" "$2"; }
suggest() { printf '{"compositionRevision":"%s","purpose":"suggestions","query":"%s"}' "$1" "$2"; }

snapshot start
host_stats before
shell_pid="$(printf '%s\n' "ps -o pid,args | awk '/serve-units[.]mts shell-super-app\$/ {print \"SHELL_PID=\" \$1}'" |
  remote | sed -n 's/^SHELL_PID=//p' | head -n 1)"
# The host serves the Shell from several processes (app/scripts/zerops/http-processes.mts); the trace follows the first.
[[ "$shell_pid" =~ ^[0-9]+$ ]] || { echo "no Shell process: $shell_pid" >&2; exit 1; }
# The SQL the Shell itself sends for each of 15 spaced sequential full searches.
{ printf "cat >/tmp/ontos-shell-sql-trace.mjs <<'JS'\n"; cat "$here/shell-sql-trace.mjs"; printf 'JS\n'
  printf 'rm -f /tmp/ontos-trace-stop\nnode /tmp/ontos-shell-sql-trace.mjs %s /tmp/ontos-trace-stop\nrm -f /tmp/ontos-shell-sql-trace.mjs /tmp/ontos-trace-stop\n' "$shell_pid"
} | remote >"$OUT/trace.txt" 2>&1 &
tracer=$!
for _ in $(seq 100); do grep -q '^tracing' "$OUT/trace.txt" 2>/dev/null && break; sleep 0.3; done
grep -q '^tracing' "$OUT/trace.txt" || { cat "$OUT/trace.txt" >&2; exit 1; }
for _ in $(seq 15); do
  curl -sS -b "$OUT/owner.jar" -o /dev/null -w '%{http_code} %{time_total}\n' -H 'content-type: application/json' \
    --data "$(full "$owner_rev" alfazkfmieldejnaca)" "$API/shell/search" >>"$OUT/times-owner-full-traced.txt"
  sleep 1
done
echo 'touch /tmp/ontos-trace-stop' | remote
wait "$tracer" || true
echo '### SQL the Shell sent per traced full search'
sort -k2 -n "$OUT/times-owner-full-traced.txt" | awk '{t[NR] = $2 * 1000} END {printf "owner-full-traced n=%d p50=%.0f max=%.0f ms\n", NR, t[int((NR + 1) / 2)], t[NR]}'
sed -n '/^statements /,$p' "$OUT/trace.txt"
{ printf "cat >/tmp/ontos-shell-profile.mjs <<'JS'\n"; cat "$here/shell-profile.mjs"; printf 'JS\n'
  printf 'rm -f /tmp/ontos-profile-stop\nnode /tmp/ontos-shell-profile.mjs %s /tmp/ontos-profile-stop /tmp/ontos-shell.cpuprofile\n' "$shell_pid"
} | remote >"$OUT/profile.txt" 2>&1 &
profiler=$!
for _ in $(seq 100); do grep -q '^profiling' "$OUT/profile.txt" 2>/dev/null && break; sleep 0.3; done
grep -q '^profiling' "$OUT/profile.txt" || { cat "$OUT/profile.txt" >&2; exit 1; }

echo '### Latency by phase (client on the GitHub runner, through the public balancer)'
phase owner-full-seq owner /shell/search "$(full "$owner_rev" alfazkfmieldejnaca)" 30 1
echo 'touch /tmp/ontos-profile-stop' | remote
wait "$profiler" || true
phase owner-suggest-seq owner /shell/search-suggestions "$(suggest "$owner_rev" alfazkfmieldejnac)" 30 1
phase admin-full-seq admin /shell/search "$(full "$admin_rev" alfazkfmieldejnaca)" 20 1
phase owner-session-seq owner /auth/session '' 15 1
phase owner-composition-seq owner /shell/composition '' 15 1
phase owner-full-burst50 owner /shell/search "$(full "$owner_rev" alfazkfmieldejnaca)" 50 50
phase owner-suggest-burst50 owner /shell/search-suggestions "$(suggest "$owner_rev" alfazkfmieldejnac)" 50 50
kill "$sampler" 2>/dev/null || true
host_stats after
wait "$sampler" 2>/dev/null || true
echo 'cat /tmp/ontos-shell.cpuprofile && rm -f /tmp/ontos-shell.cpuprofile /tmp/ontos-shell-profile.mjs /tmp/ontos-profile-stop' |
  remote >"$OUT/shell.cpuprofile" || true
for jar in owner admin; do curl -sS -b "$OUT/$jar.jar" -X POST -H 'content-type: application/json' --data '{}' \
  "$API/auth/sign-out" -o /dev/null || true; done
rm -rf "$OUT"/*.jar "$OUT/ssh"

node "$here/diagnose-search-report.mjs" "$OUT"
echo '### Shell CPU profile during owner-full-seq'
sed -n '/^profile /,$p' "$OUT/profile.txt"
