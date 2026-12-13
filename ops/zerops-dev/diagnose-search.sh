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

# `staff search autoexplain on|off`: the plans of the Shell's slow statements, logged by auto_explain in the db18 log
# (`zcli service log` of db18, which stays inside the project), for the ontos_runtime sessions opened after it is on
# (the next deploy's). Statements of 40 ms or more, with buffers and row counts; `off` removes the role settings.
read -r -a explain_words <<<"$(tail -n 1 "$(cd "$(dirname "$0")" && pwd)/diagnose-search.request")"
# `staff search typogin`: the typo dictionary of OntOS Demo's staff corpus and the plan of its delete-key lookup, before
# and after its GIN index's pending list is merged (gin_clean_pending_list, ordinary index maintenance).
if [[ "${explain_words[2]:-}" == typogin ]]; then
  psqlq -c "select n_live_tup, n_dead_tup, n_tup_ins, n_tup_upd, n_tup_hot_upd, n_tup_del, last_autovacuum, last_vacuum,
      pg_size_pretty(pg_relation_size('core.search_structured_typo_terms')) as heap,
      pg_size_pretty(pg_relation_size('core.core_search_structured_typo_terms_gin')) as gin
    from pg_stat_user_tables where schemaname = 'core' and relname = 'search_structured_typo_terms'"
  typo_plan() {
    psql "$DB_URL" --no-psqlrc -X -q -c "explain (analyze, buffers) select t.term from core.search_structured_typo_terms t,
        (select tenant_id, scope_id, delete_keys as probe from core.search_structured_typo_terms
          where tenant_id = (select tenant_id from core.tenants where slug = 'ontos-demo') and term like 'alfa%' limit 1) p
        where t.tenant_id = p.tenant_id and t.scope_id = p.scope_id and t.doc_frequency > 0 and t.delete_keys && p.probe" |
      sed -E 's/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/<id>/g; s/\{[-0-9,]{40,}\}/{…}/g' | cut -c1-200
  }
  echo '### typo lookup plan (as is)'; typo_plan; typo_plan | tail -n 3
  echo '### merged pending list pages'
  psql "$DB_URL" --no-psqlrc -X -At -c "select gin_clean_pending_list('core.core_search_structured_typo_terms_gin'::regclass)"
  echo '### typo lookup plan (pending list merged)'; typo_plan; typo_plan | tail -n 3
  exit 0
fi
if [[ "${explain_words[2]:-}" == autoexplain ]]; then
  case "${explain_words[3]:-}" in
    on) psql "$DB_URL" --no-psqlrc --set ON_ERROR_STOP=1 -q \
        -c "alter role ontos_runtime set session_preload_libraries = 'auto_explain'" \
        -c "alter role ontos_runtime set auto_explain.log_min_duration = '40ms'" \
        -c "alter role ontos_runtime set auto_explain.log_analyze = on" \
        -c "alter role ontos_runtime set auto_explain.log_timing = off" \
        -c "alter role ontos_runtime set auto_explain.log_buffers = on"
      # Role settings reach only sessions opened after them, and every deploy's role bootstrap resets them: the idle
      # ontos_runtime sessions are ended so the pools reopen them with auto_explain loaded (DEV only; busy ones stay).
      psqlq -c "select count(pg_terminate_backend(pid)) from pg_stat_activity
        where usename = 'ontos_runtime' and backend_type = 'client backend' and state = 'idle'" ;;
    off) psql "$DB_URL" --no-psqlrc --set ON_ERROR_STOP=1 -q \
        -c "alter role ontos_runtime reset session_preload_libraries" \
        -c "alter role ontos_runtime reset auto_explain.log_min_duration" \
        -c "alter role ontos_runtime reset auto_explain.log_analyze" \
        -c "alter role ontos_runtime reset auto_explain.log_timing" \
        -c "alter role ontos_runtime reset auto_explain.log_buffers" ;;
    *) echo 'autoexplain takes on or off' >&2; exit 1 ;;
  esac
  psqlq -c "select setconfig from pg_db_role_setting s join pg_roles r on r.oid = s.setrole where r.rolname = 'ontos_runtime'"
  exit 0
fi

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
# The request line (ops/zerops-dev/diagnose-search.request) may name the query and the callers: `staff search alfa demo`
# searches `alfa` as demo-admin (the "owner" phases) and demo-warehouse (the "admin" phases).
read -r -a request_words <<<"$(tail -n 1 "$here/diagnose-search.request")"
query="${request_words[2]:-alfazkfmieldejnaca}"
typed="${request_words[2]:-alfazkfmieldejnac}"
if [[ "${request_words[3]:-}" == demo ]]; then
  sign_in demo-admin@ontos.web-revolution.cz owner
  sign_in demo-warehouse@ontos.web-revolution.cz admin
else
  sign_in demo-owner@ontos.web-revolution.cz owner
  sign_in superadmin@ontos.web-revolution.cz admin
fi

phases="$OUT/phases.tsv"
: >"$phases"
# phase NAME JAR PATH BODY COUNT PARALLEL
# CPU ticks of every app process (utime + stime, /proc/<pid>/stat), with its command line.
proc_cpu() {
  printf '%s\n' 'head -n 1 /proc/stat; for d in /proc/[0-9]*; do t=$(sed "s/^.*) //" "$d/stat" 2>/dev/null | cut -d" " -f12,13) || continue; [ -n "$t" ] && printf "%s %s %s\n" "${d#/proc/}" "$t" "$(tr "\0" " " <"$d/cmdline" | cut -c1-120)"; done' |
    remote 2>/dev/null >"$OUT/cpu-$1.txt" || true
}
phase() {
  local name=$1 jar=$2 path=$3 body=$4 count=$5 parallel=$6 start
  local post=()
  [[ -z "$body" ]] || post=(-H 'content-type: application/json' --data "$body")
  proc_cpu "$name-before"
  start="$(date +%s.%N)"
  seq "$count" | xargs -P "$parallel" -I{} curl -sS -b "$OUT/$jar.jar" -o /dev/null \
    -w '%{http_code} %{time_total}\n' "${post[@]}" "$API$path" >"$OUT/times-$name.txt" || true
  printf '%s\t%s\t%s\t%s\n' "$name" "$start" "$(date +%s.%N)" "$count" >>"$phases"
  proc_cpu "$name-after"
  # App CPU per request of this phase, by process (ticks of 10 ms; the busiest first).
  # The container's view of the host's CPU (user nice system idle iowait irq softirq steal): busy and stolen shares.
  awk 'FNR == NR && $1 == "cpu" {for (i = 2; i <= 9; i++) b[i] = $i; next} $1 == "cpu" {for (i = 2; i <= 9; i++) {d[i] = $i - b[i]; t += d[i]}
      if (t > 0) printf "    host cpu: busy %.0f%%, steal %.0f%%, iowait %.0f%%\n", 100 * (t - d[5] - d[6]) / t, 100 * d[9] / t, 100 * d[6] / t}' \
    "$OUT/cpu-$name-before.txt" "$OUT/cpu-$name-after.txt"
  awk -v n="$count" '$1 == "cpu" {next} FNR == NR {b[$1] = $2 + $3; next} {d = $2 + $3 - b[$1]; if (d > 0) {total += d;
      $2 = ""; $3 = ""; printf "    %7.1f ms/request  %s\n", d * 10 / n, $0}} END {printf "    %7.1f ms/request  app total\n", total * 10 / n}' \
    "$OUT/cpu-$name-before.txt" "$OUT/cpu-$name-after.txt" | sort -rn | head -n 12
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

# Writes to the access tables and every tenant's access intent generation: a staff search is answered warm only while
# its tenant's generation and scope fences stay where its kept admission saw them.
access_writes() {
  psqlq -c "select relname, n_tup_ins + n_tup_upd + n_tup_del from pg_stat_user_tables
    where schemaname = 'core' and (relname like 'access%' or relname in ('tenant_module_states', 'legal_entities',
      'principals', 'principal_auth_bindings')) order by relname" >"$OUT/access-writes-$1.tsv"
  psqlq -c "select tenant_id, generation from core.access_intent_generations order by tenant_id" >"$OUT/generations-$1.tsv"
  psqlq -c "select tenant_id || ':' || scope_id, revision || ':' || state from core.access_scope_fences
    order by 1" >"$OUT/fences-$1.tsv"
}
access_writes start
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
    --data "$(full "$owner_rev" $query)" "$API/shell/search" >>"$OUT/times-owner-full-traced.txt"
  sleep 1
done
echo 'touch /tmp/ontos-trace-stop' | remote
wait "$tracer" || true
echo '### SQL the Shell sent per traced full search'
sort -k2 -n "$OUT/times-owner-full-traced.txt" | awk '{t[NR] = $2 * 1000} END {printf "owner-full-traced n=%d p50=%.0f max=%.0f ms\n", NR, t[int((NR + 1) / 2)], t[NR]}'
sed -n '/^statements /,$p' "$OUT/trace.txt"
# The plan of the last traced page statement, replayed in its own transaction as ontos_runtime and rolled back. The log
# shows plan shapes, row counts, buffers and timings; identifiers and literals are masked.
echo '### Plan of the traced staff search page statement'
if node "$here/explain-replay.mjs" "$OUT/trace.txt" >"$OUT/replay.sql" 2>"$OUT/replay.err"; then
  PGOPTIONS='-c default_transaction_read_only=on' psql "$DB_URL" --no-psqlrc -X -q -f "$OUT/replay.sql" 2>&1 |
    sed -E "s/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/<id>/g; s/'[^']*'/'…'/g" | cut -c1-220 | head -n 160 || true
else
  cat "$OUT/replay.err"
fi
{ printf "cat >/tmp/ontos-shell-profile.mjs <<'JS'\n"; cat "$here/shell-profile.mjs"; printf 'JS\n'
  printf 'rm -f /tmp/ontos-profile-stop\nnode /tmp/ontos-shell-profile.mjs %s /tmp/ontos-profile-stop /tmp/ontos-shell.cpuprofile\n' "$shell_pid"
} | remote >"$OUT/profile.txt" 2>&1 &
profiler=$!
for _ in $(seq 100); do grep -q '^profiling' "$OUT/profile.txt" 2>/dev/null && break; sleep 0.3; done
grep -q '^profiling' "$OUT/profile.txt" || { cat "$OUT/profile.txt" >&2; exit 1; }

echo '### Latency by phase (client on the GitHub runner, through the public balancer)'
phase owner-full-seq owner /shell/search "$(full "$owner_rev" $query)" 30 1
echo 'touch /tmp/ontos-profile-stop' | remote
wait "$profiler" || true
phase owner-suggest-seq owner /shell/search-suggestions "$(suggest "$owner_rev" $typed)" 30 1
phase admin-full-seq admin /shell/search "$(full "$admin_rev" $query)" 20 1
phase owner-session-seq owner /auth/session '' 15 1
phase owner-composition-seq owner /shell/composition '' 15 1
phase owner-full-burst50 owner /shell/search "$(full "$owner_rev" $query)" 50 50
phase owner-suggest-burst50 owner /shell/search-suggestions "$(suggest "$owner_rev" $typed)" 50 50
access_writes end
echo '### Access table writes during the load (all DEV traffic), and access intent generations that moved'
awk 'FNR == NR {b[$1] = $2; next} $2 > b[$1] {printf "  %-40s +%d\n", $1, $2 - b[$1]}' \
  "$OUT/access-writes-start.tsv" "$OUT/access-writes-end.tsv"
awk 'FNR == NR {b[$1] = $2; next} $2 != b[$1] {printf "  generation %s: %s -> %s\n", $1, b[$1], $2}' \
  "$OUT/generations-start.tsv" "$OUT/generations-end.tsv"
awk 'FNR == NR {b[$1] = $2; next} $2 != b[$1] || $2 !~ /:Ready$/ {printf "  scope fence %s: %s -> %s\n", $1, b[$1], $2}' \
  "$OUT/fences-start.tsv" "$OUT/fences-end.tsv"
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
