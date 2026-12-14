#!/usr/bin/env bash
# Where OntOS storefront search spends its time on DEV (zerops-dev-diagnose.yml, request line `storefront`), read-only.
# The storefront load comes from outside: the operator drives sequential storefront Search requests with the DEV
# Storefront Client while this runs. It waits until Assortment's coverage routine is being called, then observes one
# window: PostgreSQL statements per login, the backends each login used (a new backend per request is a cold
# connection), the SQL the Shell sends per request, a CPU profile of the Shell and of the busiest other app process,
# and the plan of Assortment's coverage read as its owner function runs it. Workflow logs are public: timings,
# statement shapes, counts and code locations only.
# Env: DB_URL (admin URL), OUT (private output directory). WINDOW seconds per observation (default 60).
set -euo pipefail
umask 077
: "${DB_URL:?}" "${OUT:?}"
WINDOW="${WINDOW:-60}"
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
cpu_stat() { printf '%s\n' 'cat /sys/fs/cgroup/cpu.stat 2>/dev/null | tr "\n" " "; echo' | remote app 2>/dev/null | tail -n 1 || true; }

psql "$DB_URL" --no-psqlrc --set ON_ERROR_STOP=1 -q -c 'create extension if not exists pg_stat_statements'
# What one trusted-scope check costs: the gateway-grant RLS predicates call trust.current_tenant_id() and
# trust.current_legal_entity_id(), each verifying the sealed scope. Measured as the admin login in a transaction that
# seals a scope the way trust.establish_gateway_scope does, then rolls back (nothing is written).
echo '### Trusted scope check cost (1000 calls each, then statements under the Assortment request role)'
read -r s_tenant s_entity s_principal < <(psqlq -c "select p.tenant_id, l.legal_entity_id, p.principal_id
  from core.principals p join core.legal_entities l on l.tenant_id = p.tenant_id
  join core.tenants t on t.tenant_id = p.tenant_id where t.slug = 'ontos-demo' and p.kind = 'service' limit 1" | tr '\t' ' ') || true
scope_regex="$(psqlq -c "select substring(prosrc from 'regexp_match\(v_sealed, ''([^'']+)''\)') from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'trust' and p.proname = 'verified_scope'")"
if [[ -n "${s_tenant:-}" ]]; then
  psql "$DB_URL" --no-psqlrc -At -v t="$s_tenant" -v e="$s_entity" -v pr="$s_principal" -v rx="$scope_regex" <<'SQL' 2>&1 |
begin;
select 'sealed ' || (set_config('ontos_trust.scope', x.p || '|' || trust.scope_mac(x.p), true) <> '')
  from (select trust.scope_payload(pg_current_xact_id(), clock_timestamp() + interval '10 minutes', :'t'::uuid, :'e'::uuid) as p) x;
select 'current_tenant_id ok ' || (trust.current_tenant_id() = :'t'::uuid);
\echo -- trust.current_tenant_id() x1000
explain (analyze, timing off, summary, costs off) select trust.current_tenant_id() from generate_series(1, 1000);
\echo -- trust.verified_scope() x1000
explain (analyze, timing off, summary, costs off) select trust.verified_scope() from generate_series(1, 1000);
\echo -- trust.scope_mac() x1000
explain (analyze, timing off, summary, costs off) select trust.scope_mac('v2|1|2|r|t|e') from generate_series(1, 1000);
\echo -- the seal regexp x1000
explain (analyze, timing off, summary, costs off) select pg_catalog.regexp_match(current_setting('ontos_trust.scope'), :'rx') from generate_series(1, 1000);
\echo -- sha256 x1000
explain (analyze, timing off, summary, costs off) select pg_catalog.sha256(pg_catalog.convert_to(g::text, 'UTF8')) from generate_series(1, 1000) g;
set local role assortment_runtime;
\echo -- as assortment_runtime: principal kind (RLS)
explain (analyze, buffers, summary, costs off) select kind from core.principals where tenant_id = :'t'::uuid and principal_id = :'pr'::uuid limit 1;
\echo -- as assortment_runtime: legal entities (RLS)
explain (analyze, buffers, summary, costs off) select legal_entity_id from core.legal_entities where tenant_id = :'t'::uuid;
\echo -- as assortment_runtime: scope read-back
explain (analyze, summary, costs off) select current_user::text as role, coalesce(trust.current_tenant_id()::text, '') as tenant_id, coalesce(trust.current_legal_entity_id()::text, '') as legal_entity_id;
rollback;
SQL
  grep -v '^\s*$' | sed 's/^/  /'
fi

# What the storefront fast path's one fence statement costs, part by part, on the Tenant with the most Products: each
# owner function 50 times, then the plans of Catalog's next source boundary (twelve "next edge" reads) and of its Guest
# search fence for 24 of the Tenant's Products. Admin rights, read-only, in a transaction that is rolled back.
echo '### Storefront fence statement parts (Tenant with the most Products; 50 calls each)'
fence_tenant="$(psqlq -c "select tenant_id from catalog.products group by 1 order by count(*) desc limit 1")" || true
if [[ "$fence_tenant" =~ ^[0-9a-f-]{36}$ ]]; then
  PGOPTIONS='-c default_transaction_read_only=on' psql "$DB_URL" --no-psqlrc -At -v t="$fence_tenant" <<'SQL' 2>&1 |
begin;
-- The runtime roles run with jit off (Per-role settings below); so do these measures, which compiled each call otherwise.
set local jit = off;
select 'scope ' || (set_config('ontos.tenant_id', :'t', true) <> '');
select 'products ' || count(*) from catalog.products where tenant_id = :'t'::uuid;
select 'source epoch ' || (select epoch from catalog.search_source_basis());
\echo -- catalog.search_source_next_boundary x50
explain (analyze, timing off, summary, costs off) select catalog.search_source_next_boundary(:'t'::uuid, clock_timestamp()) from generate_series(1, 50);
\echo -- catalog.guest_search_fence (24 Products, 5 epochs back) x50
explain (analyze, timing off, summary, costs off) select catalog.guest_search_fence((select epoch - 5 from catalog.search_source_basis()), (select array_agg(product_id) from (select product_id from catalog.products where tenant_id = :'t'::uuid order by product_id limit 24) p)) from generate_series(1, 50);
\echo -- catalog.search_source_basis x50
explain (analyze, timing off, summary, costs off) select catalog.search_source_basis() from generate_series(1, 50);
\echo -- assortment.decision_set_generation x50
explain (analyze, timing off, summary, costs off) select assortment.decision_set_generation() from generate_series(1, 50);
\echo -- commerce_customer_context.guest_admission_generation x50
explain (analyze, timing off, summary, costs off) select commerce_customer_context.guest_admission_generation() from generate_series(1, 50);
\echo -- commerce_market_catalog.completeness_generation x50
explain (analyze, timing off, summary, costs off) select commerce_market_catalog.completeness_generation() from generate_series(1, 50);
\echo -- storefront_registry.registry_generation x50
explain (analyze, timing off, summary, costs off) select storefront_registry.registry_generation() from generate_series(1, 50);
\echo -- the next source boundary as its function reads it
explain (analyze, buffers, summary, costs off)
select min(edges.edge) from (
  select min(effective_at) as edge from catalog.attribute_definition_revisions where tenant_id = :'t'::uuid and effective_at > clock_timestamp()
  union all select min(effective_at) from catalog.commercial_gtin_assignment_revisions where tenant_id = :'t'::uuid and effective_at > clock_timestamp()
  union all select min(effective_at) from catalog.commercial_sku_assignment_revisions where tenant_id = :'t'::uuid and effective_at > clock_timestamp()
  union all select min(effective_from) from catalog.configuration_unit_revisions where tenant_id = :'t'::uuid and effective_from > clock_timestamp()
  union all select min(effective_to) from catalog.configuration_unit_revisions where tenant_id = :'t'::uuid and effective_to > clock_timestamp()
  union all select min(effective_at) from catalog.controlled_attribute_value_revisions where tenant_id = :'t'::uuid and effective_at > clock_timestamp()
  union all select min(effective_from) from catalog.discovery_field_grant_revisions where tenant_id = :'t'::uuid and effective_from > clock_timestamp()
  union all select min(effective_to) from catalog.discovery_field_grant_revisions where tenant_id = :'t'::uuid and effective_to > clock_timestamp()
  union all select min(effective_at) from catalog.package_content_revisions where tenant_id = :'t'::uuid and effective_at > clock_timestamp()
  union all select min(effective_at) from catalog.package_option_role_revisions where tenant_id = :'t'::uuid and effective_at > clock_timestamp()
  union all select min(effective_at) from catalog.product_type_revisions where tenant_id = :'t'::uuid and effective_at > clock_timestamp()
  union all select min(retired_effective_at) from catalog.products where tenant_id = :'t'::uuid and retired_effective_at > clock_timestamp()
) edges;
\echo -- catalog.guest_search_fence at the current source epoch and 1 epoch back x50
explain (analyze, timing off, summary, costs off) select catalog.guest_search_fence((select epoch from catalog.search_source_basis()), (select array_agg(product_id) from (select product_id from catalog.products where tenant_id = :'t'::uuid order by product_id limit 24) p)) from generate_series(1, 50);
explain (analyze, timing off, summary, costs off) select catalog.guest_search_fence((select epoch - 1 from catalog.search_source_basis()), (select array_agg(product_id) from (select product_id from catalog.products where tenant_id = :'t'::uuid order by product_id limit 24) p)) from generate_series(1, 50);
\echo -- the Guest search fence's impact suffix as its function reads it (5 epochs back)
select (select epoch - 5 from catalog.search_source_basis()) as e \gset
explain (analyze, buffers, summary, costs off)
WITH RECURSIVE i AS (
  SELECT impact."epoch", impact."product_id", impact."shared_kind", impact."shared_id", impact."recorded_at"
  FROM "catalog"."search_source_impacts" AS impact
  WHERE impact."tenant_id" = :'t'::uuid AND impact."epoch" > :e
  ORDER BY impact."epoch", impact."impact_seq" LIMIT 1001
), subtree("category_id") AS (
  SELECT i."shared_id" FROM i WHERE i."shared_kind" = 'CATEGORY'
  UNION
  SELECT category."category_id" FROM "catalog"."product_categories" AS category
  JOIN subtree ON category."tenant_id" = :'t'::uuid AND category."parent_category_id" = subtree."category_id"
), presented("product_id") AS (
  SELECT DISTINCT unnest((select array_agg(product_id) from (select product_id from catalog.products where tenant_id = :'t'::uuid order by product_id limit 24) p))
)
SELECT count(*), count(DISTINCT i."epoch"), bool_and(i."product_id" IS NOT NULL OR i."shared_kind" IS NOT NULL),
  (SELECT coalesce(jsonb_agg(p."product_id"), '[]'::jsonb) FROM presented AS p
   WHERE EXISTS (SELECT 1 FROM i WHERE i."product_id" = p."product_id")
     OR EXISTS (SELECT 1 FROM "catalog"."product_category_assignments" AS a WHERE a."tenant_id" = :'t'::uuid AND a."product_id" = p."product_id" AND a."category_id" IN (SELECT subtree."category_id" FROM subtree))
     OR EXISTS (SELECT 1 FROM "catalog"."product_brand_assignments" AS b WHERE b."tenant_id" = :'t'::uuid AND b."product_id" = p."product_id" AND b."brand_id" IN (SELECT i."shared_id" FROM i WHERE i."shared_kind" = 'BRAND'))
     OR EXISTS (SELECT 1 FROM "catalog"."attribute_value_sets" AS v WHERE v."tenant_id" = :'t'::uuid AND v."product_id" = p."product_id" AND v."attribute_definition_id" IN (SELECT i."shared_id" FROM i WHERE i."shared_kind" = 'ATTRIBUTE')))
FROM i;
\echo -- the fence statement's spread on DEV so far (pg_stat_statements: calls, mean, max ms)
select 'fence ' || calls || ' calls, mean ' || round(mean_exec_time::numeric, 2) || ' ms, max ' || round(max_exec_time::numeric, 1) || ' ms, stddev ' || round(stddev_exec_time::numeric, 1)
  from pg_stat_statements where query like '%guest_search_fence%' and query like '%fence_instant%' order by calls desc limit 3;
\echo -- rows per Tenant of the next-boundary tables
select 'rows ' || string_agg(t || '=' || n, ' ') from (
  select 'attribute_definition_revisions' t, count(*) n from catalog.attribute_definition_revisions where tenant_id = :'t'::uuid
  union all select 'commercial_gtin_assignment_revisions', count(*) from catalog.commercial_gtin_assignment_revisions where tenant_id = :'t'::uuid
  union all select 'commercial_sku_assignment_revisions', count(*) from catalog.commercial_sku_assignment_revisions where tenant_id = :'t'::uuid
  union all select 'configuration_unit_revisions', count(*) from catalog.configuration_unit_revisions where tenant_id = :'t'::uuid
  union all select 'controlled_attribute_value_revisions', count(*) from catalog.controlled_attribute_value_revisions where tenant_id = :'t'::uuid
  union all select 'discovery_field_grant_revisions', count(*) from catalog.discovery_field_grant_revisions where tenant_id = :'t'::uuid
  union all select 'package_content_revisions', count(*) from catalog.package_content_revisions where tenant_id = :'t'::uuid
  union all select 'package_option_role_revisions', count(*) from catalog.package_option_role_revisions where tenant_id = :'t'::uuid
  union all select 'product_type_revisions', count(*) from catalog.product_type_revisions where tenant_id = :'t'::uuid
  union all select 'search_source_impacts', count(*) from catalog.search_source_impacts where tenant_id = :'t'::uuid
) c;
rollback;
SQL
    grep -v '^\s*$' | sed 's/^/  /'
fi

# Whether a serving lane lags Catalog: its sealed source epoch against the Tenant's current one (0 = current). A lane
# behind serves only through the fence's catch-up drop list, for 5 minutes after the oldest unapplied change.
echo '### Serving lanes against the Catalog source epoch (Tenant, lane, sealed epoch, current epoch, lag)'
psqlq -c "select l.tenant_id, l.lane_id, l.catalog_basis->>'sourceEpoch', coalesce(e.epoch, 0),
    coalesce(e.epoch, 0) - (l.catalog_basis->>'sourceEpoch')::bigint
  from commerce_search.slice_lanes l
  join commerce_search.discovery_slices s on s.tenant_id = l.tenant_id and s.serving_lane_id = l.lane_id
  left join catalog.search_source_epochs e on e.tenant_id = l.tenant_id
  where l.state = 'SERVING' order by 1, 2" 2>&1 | sed 's/^/  /'
# What the app container may use: its cores and memory as the cgroup and the kernel state them.
echo '### App container cores and memory (nproc, cpu.max, cpuset, memory.max, memory.current)'
printf '%s\n' 'nproc; cat /sys/fs/cgroup/cpu.max /sys/fs/cgroup/cpuset.cpus.effective /sys/fs/cgroup/memory.max /sys/fs/cgroup/memory.current 2>/dev/null' |
  remote app 2>/dev/null | tail -n 5 | sed 's/^/  /' || true

echo '### Module credential enrolment read (every delegated mint reads it)'
psqlq <<'SQL' 2>&1 | sed 's/^/  /'
select b.status, (b.revoked_at is null) as unrevoked, count(*) from core.principal_auth_bindings b
  where b.tenant_id = '00000000-0000-4000-8000-000000000000'::uuid or b.tenant_id = (select tenant_id from core.tenants where slug = 'ontos-platform')
  group by 1, 2 order by 1, 2;
explain (analyze, buffers, summary, costs off)
select b.principal_auth_binding_id, b.created_at::text, p.display_name, p.principal_id, b.provider_subject_id
  from core.principal_auth_bindings b
  join core.principals p on p.tenant_id = b.tenant_id and p.principal_id = b.principal_id
  join core.tenants t on t.tenant_id = p.tenant_id
  where b.tenant_id = (select tenant_id from core.tenants where slug = 'ontos-platform')
    and b.authentication_namespace_id = (select authentication_namespace_id from core.principal_auth_bindings where subject_type = 'api_key' limit 1)
    and b.provider = 'better_auth' and b.subject_type = 'api_key' and b.status = 'active' and b.revoked_at is null
    and p.kind = 'service' and p.status = 'active' and p.display_name like 'module:%' and t.status = 'active';
SQL

# The storefront fast path calls Catalog's guest search fence in its fence statement instead of Assortment's coverage
# routine; either rising shows the operator's storefront load.
coverage_calls() {
  psqlq -c "select coalesce(sum(calls), 0) from pg_stat_statements
    where query like '%read_guest_coverage_verification%' or query like '%guest_search_fence%'"
}
echo '### Waiting for storefront load (Assortment coverage or Catalog guest search fence calls rising)'
first="$(coverage_calls)"
seen=0
for _ in $(seq 200); do
  sleep 3
  now="$(coverage_calls)"
  if (( now > first )); then seen=$((seen + 1)); first="$now"; fi
  (( seen >= 2 )) && break
done
(( seen >= 2 )) || { echo 'no storefront load arrived' >&2; exit 1; }
echo "storefront load observed"

snapshot() {
  psqlq -c "select s.queryid, r.rolname, s.calls, s.total_exec_time, s.rows, s.shared_blks_hit, s.shared_blks_read,
    regexp_replace(left(s.query, 300), '\s+', ' ', 'g') from pg_stat_statements s join pg_roles r on r.oid = s.userid
    where s.dbid = (select oid from pg_database where datname = current_database())" >"$OUT/statements-$1.tsv"
}
# JIT work per statement (pg_stat_statements 1.10+): calls, functions compiled and milliseconds spent compiling.
jit_snapshot() {
  psqlq -c "select s.queryid || '/' || s.userid, s.calls, s.jit_functions,
    s.jit_generation_time + s.jit_inlining_time + s.jit_optimization_time + s.jit_emission_time,
    regexp_replace(left(s.query, 120), '\s+', ' ', 'g') from pg_stat_statements s
    where s.dbid = (select oid from pg_database where datname = current_database())" >"$OUT/jit-$1.tsv" 2>/dev/null || true
}
# Busy connections per login about every 300 ms, and every backend each login used (pid and start) in the window.
while :; do
  psqlq -c "select extract(epoch from now()), usename, coalesce(state, '-'),
    coalesce(wait_event_type, '-'), coalesce(wait_event, '-'), count(*) from pg_stat_activity
    where backend_type = 'client backend' and pid <> pg_backend_pid() group by 1, 2, 3, 4, 5" >>"$OUT/activity.tsv" 2>/dev/null || true
  psqlq -c "select usename, pid, extract(epoch from backend_start) from pg_stat_activity
    where backend_type = 'client backend' and pid <> pg_backend_pid()" >>"$OUT/backends.tsv" 2>/dev/null || true
  sleep 0.3
done &
sampler=$!

phases="$OUT/phases.tsv"
: >"$phases"
sessions_before="$(psqlq -c "select sessions from pg_stat_database where datname = current_database()")"
window_start="$(date +%s.%N)"
cpu_before="$(cpu_stat)"
snapshot start
jit_snapshot start

# The host serves the Shell and the owners from several processes each (app/scripts/zerops/http-processes.mts); the
# traces and profiles below follow the first Shell process and the busiest other one, the CPU per role counts them all.
shell_pid="$(printf '%s\n' "ps -o pid,args | awk '/serve-units[.]mts shell-super-app\$/ {print \"SHELL_PID=\" \$1}'" |
  remote | sed -n 's/^SHELL_PID=//p' | head -n 1)"
[[ "$shell_pid" =~ ^[0-9]+$ ]] || { echo "no Shell process: $shell_pid" >&2; exit 1; }
# CPU ticks (USER_HZ, 100 a second) of every app process by role: role, processes, ticks.
role_ticks() {
  cat <<'SH' | remote
for p in /proc/[0-9]*; do
  cmd="$(tr '\0' ' ' <"$p/cmdline" 2>/dev/null)" || continue
  case "$cmd" in
    *serve-units.mts\ shell-super-app\ ) role=shell ;;
    *serve-units.mts*commerce-search*) role=search ;;
    *serve-units.mts*) role=owners ;;
    *app-host.mts*) role=host ;;
    *worker.mjs*) role=outbox ;;
    *) continue ;;
  esac
  set -- $(cut -d' ' -f14,15 "$p/stat" 2>/dev/null)
  echo "$role $(( ${1:-0} + ${2:-0} )) ${p#/proc/}"
done | sort
SH
}
# Per role (role, processes, ticks) and per process (pid role ticks) from one reading of role_ticks.
per_role() { awk '{n[$1]++; t[$1] += $2} END {for (r in n) print r, n[r], t[r]}' | sort; }
per_process() { awk '{print $3, $1, $2}' | sort; }
ticks_before="$(role_ticks)"
roles_before="$(printf '%s\n' "$ticks_before" | per_role)"
roles_before_at="$(date +%s.%N)"
# Node processes of the app container by cumulative CPU ticks: pid, ticks, RSS MB, the program's own name only.
procs() {
  cat <<'SH' | remote
for p in /proc/[0-9]*; do
  cmd="$(tr '\0' ' ' <"$p/cmdline" 2>/dev/null)" || continue
  case "$cmd" in *node*) ;; *) continue ;; esac
  set -- $(cut -d' ' -f14,15 "$p/stat" 2>/dev/null)
  name="${cmd% }"; name="${name##*/}"; case "$name" in *[!A-Za-z0-9._-]*) name='?' ;; esac
  case "$cmd" in *serve-units.mts*commerce-search*) name=search ;; esac
  echo "${p#/proc/} $(( ${1:-0} + ${2:-0} )) $(awk '/VmRSS/ {print int($2 / 1024)}' "$p/status") $name"
done | sort -k2 -nr | head -n 15
SH
}
echo '### App node processes (pid, CPU ticks so far, RSS MB, program)'
procs | tee "$OUT/procs.txt"

profile() { # profile PID NAME
  { printf "cat >/tmp/ontos-shell-profile.mjs <<'JS'\n"; cat "$here/shell-profile.mjs"; printf 'JS\n'
    printf 'rm -f /tmp/ontos-profile-stop\n(sleep %s; touch /tmp/ontos-profile-stop) &\nnode /tmp/ontos-shell-profile.mjs %s /tmp/ontos-profile-stop /tmp/ontos-%s.cpuprofile\n' "$WINDOW" "$1" "$2"
  } | remote >"$OUT/profile-$2.txt" 2>&1 || true
  echo "cat /tmp/ontos-$2.cpuprofile && rm -f /tmp/ontos-$2.cpuprofile /tmp/ontos-shell-profile.mjs /tmp/ontos-profile-stop" |
    remote >"$OUT/$2.cpuprofile" 2>/dev/null || true
  echo "### CPU profile of $2 (pid $1, ${WINDOW} s)"
  # The summary is cut at 75 lines; the source of the busiest frames follows it in full.
  sed -n '/^profile /,/^--- source of the busiest/p' "$OUT/profile-$2.txt" | head -n 75 || true
  sed -n '/^--- source of the busiest/,$p' "$OUT/profile-$2.txt" || true
}
# A storefront search process when the host runs that set (http-processes.mts), else the largest other one.
other_pid="$(awk '$4 == "search"' "$OUT/procs.txt" | sort -k2 -nr | awk 'NR == 1 {print $1}')"
[[ -n "$other_pid" ]] || other_pid="$(awk -v shell="$shell_pid" '$1 != shell && $4 != "worker.mjs" && $4 != "app-host.mts"' "$OUT/procs.txt" | sort -k3 -nr | awk 'NR == 1 {print $1}')"
relay_pid="$(awk '$4 == "app-host.mts" {print $1}' "$OUT/procs.txt" | head -n 1)"
# `storefront hops`: time every governed hop (inbound and outbound HTTP, PostgreSQL round trips) of the relay, the
# Shell and the owner host, then profile the owner host and the Shell; the Shell SQL trace is skipped.
if tail -n 1 "$here/diagnose-search.request" | grep -q '^storefront hops'; then
  echo "### Governed hops of each storefront request (${WINDOW} s; relay $relay_pid, shell $shell_pid, host $other_pid)"
  { printf "cat >/tmp/ontos-hop-trace.mjs <<'JS'\n"; cat "$here/hop-trace.mjs"; printf 'JS\n'
    printf 'node /tmp/ontos-hop-trace.mjs %s /tmp/ontos-hops.json %s %s %s >&2\ncat /tmp/ontos-hops.json\nrm -f /tmp/ontos-hop-trace.mjs /tmp/ontos-hops.json\n' \
      "$WINDOW" "$relay_pid" "$shell_pid" "$other_pid"
  } | remote >"$OUT/times-hops.txt" 2>"$OUT/hops.log" || true
  grep -E '^(hops|records|tracing)' "$OUT/hops.log" || tail -n 5 "$OUT/hops.log"
  node "$here/hop-report.mjs" "$OUT/times-hops.txt" "$relay_pid" relay "$shell_pid" shell "$other_pid" host || true
  if [[ "$other_pid" =~ ^[0-9]+$ ]]; then profile "$other_pid" host; fi
  profile "$shell_pid" shell
else
echo "### SQL the Shell sent per storefront request (${WINDOW} s)"
{ printf "cat >/tmp/ontos-shell-sql-trace.mjs <<'JS'\n"; cat "$here/shell-sql-trace.mjs"; printf 'JS\n'
  printf 'rm -f /tmp/ontos-trace-stop\n(sleep %s; touch /tmp/ontos-trace-stop) &\nnode /tmp/ontos-shell-sql-trace.mjs %s /tmp/ontos-trace-stop\nrm -f /tmp/ontos-shell-sql-trace.mjs /tmp/ontos-trace-stop\n' "$WINDOW" "$shell_pid"
} | remote >"$OUT/trace.txt" 2>&1 || true
sed -n '/^statements /,$p' "$OUT/trace.txt" | head -n 120 || true

  profile "$shell_pid" shell
  if [[ "$other_pid" =~ ^[0-9]+$ ]]; then profile "$other_pid" host; fi
fi

window_end="$(date +%s.%N)"
ticks_after="$(role_ticks)"
roles_after="$(printf '%s\n' "$ticks_after" | per_role)"
roles_after_at="$(date +%s.%N)"
echo "### CPU per role in the window (epoch $roles_before_at to $roles_after_at; divide by the requests driven then)"
join <(printf '%s\n' "$roles_before" | sort) <(printf '%s\n' "$roles_after" | sort) |
  awk '{printf "  %-7s %d processes  %8.1f s CPU\n", $1, $4, ($5 - $3) / 100}'
# How evenly the owner processes shared the load: each process's CPU and its share of its role's window.
echo "### CPU per process in the window (pid, role, s CPU, % of one core)"
join <(printf '%s\n' "$ticks_before" | per_process) <(printf '%s\n' "$ticks_after" | per_process) |
  awk -v s="$(awk -v a="$roles_before_at" -v b="$roles_after_at" 'BEGIN {print b - a}')" \
    '$2 == $4 {printf "  %-6s %-7s %8.1f s CPU  %5.1f%%\n", $1, $2, ($5 - $3) / 100, ($5 - $3) / s}'
snapshot window
jit_snapshot window
echo "### JIT in the window (statements that compiled; jit=$(psqlq -c 'show jit'), jit_above_cost=$(psqlq -c 'show jit_above_cost'))"
join -t $'\t' <(sort "$OUT/jit-start.tsv") <(sort "$OUT/jit-window.tsv") |
  awk -F '\t' '{c = $6 - $2; f = $7 - $3; t = $8 - $4; if (f > 0) printf "  %6d calls %6d compiled %9.1f ms JIT  %s\n", c, f, t, $9; tc += c; tf += f; tt += t}
    END {printf "  all statements: %d calls, %d functions JIT-compiled, %.1f ms JIT\n", tc, tf, tt}' | sort -k5 -nr | head -n 12
cpu_after="$(cpu_stat)"
sessions_after="$(psqlq -c "select sessions from pg_stat_database where datname = current_database()")"
kill "$sampler" 2>/dev/null || true
wait "$sampler" 2>/dev/null || true
printf 'window\t%s\t%s\t%s\n' "$window_start" "$window_end" 1 >>"$phases"

echo "### Window $(awk -v a="$window_start" -v b="$window_end" 'BEGIN {printf "%.0f", b - a}') s"
echo "app cgroup cpu.stat before: $cpu_before"
echo "app cgroup cpu.stat after:  $cpu_after"
echo "new PostgreSQL sessions in the window: $((sessions_after - sessions_before))"
echo '### Backends each login used in the window (distinct pids, of them started in the window)'
awk -F '\t' -v start="$window_start" '{seen[$1 FS $2] = $3} END {
  for (key in seen) {split(key, k, FS); used[k[1]]++; if (seen[key] + 0 >= start + 0) fresh[k[1]]++}
  for (role in used) printf "  %-28s %4d used, %4d new\n", role, used[role], fresh[role] + 0}' "$OUT/backends.tsv" | sort

echo '### Assortment coverage read as its owner function plans it (generic plan, most recent seal)'
read -r tenant entity set_id digest products < <(psqlq -c "select s.tenant_id, s.legal_entity_id, s.set_id, s.digest,
  coalesce((select jsonb_agg(m.product_ref) from (select product_ref from assortment.guest_coverage_members m
    where m.build_id = s.build_id order by m.product_ref limit 24) m), '[]'::jsonb)
  from assortment.guest_coverage_seals s order by s.valid_from desc limit 1" | tr '\t' ' ') || true
if [[ -n "${tenant:-}" ]]; then
  payload="$(jq -cn --arg s "$set_id" --arg d "$digest" --argjson p "$products" '{setId: $s, digest: $d, productRefs: $p}')"
  for mode in force_custom_plan force_generic_plan; do
    echo "-- $mode"
    psqlq -v t="$tenant" -v e="$entity" -v p="$payload" <<SQL | sed 's/^/  /'
set search_path = pg_catalog, assortment, pg_temp;
set plan_cache_mode = $mode;
prepare coverage(uuid, uuid, jsonb) as
SELECT jsonb_build_object(
  'generation', (SELECT fence.generation::text FROM assortment.assortment_decision_set_fences AS fence WHERE fence.tenant_id = \$1),
  'sealed', (SELECT jsonb_build_object('members', coalesce((SELECT jsonb_agg(member.product_ref ORDER BY member.product_ref)
      FROM assortment.guest_coverage_members AS member
      WHERE member.tenant_id = seal.tenant_id AND member.legal_entity_id = seal.legal_entity_id AND member.build_id = seal.build_id
        AND member.product_ref = ANY (ARRAY(SELECT requested.value::uuid FROM jsonb_array_elements_text(\$3->'productRefs') AS requested))), '[]'::jsonb))
    FROM assortment.guest_coverage_seals AS seal
    JOIN assortment.guest_coverage_builds AS build ON build.tenant_id = seal.tenant_id AND build.legal_entity_id = seal.legal_entity_id AND build.build_id = seal.build_id
    WHERE seal.tenant_id = \$1 AND seal.legal_entity_id = \$2 AND seal.set_id = (\$3->>'setId')::uuid AND seal.digest = \$3->>'digest'));
explain (analyze, buffers, timing, summary) execute coverage(:'t', :'e', :'p');
SQL
  done
  echo '-- table sizes'
  psqlq -c "select relname, n_live_tup, n_dead_tup, coalesce(last_autoanalyze::text, last_analyze::text, 'never')
    from pg_stat_user_tables where schemaname = 'assortment' and relname like 'guest_coverage%' or relname = 'assortment_decision_set_fences' order by 1" | sed 's/^/  /'
fi
echo '### Per-role settings that differ from the defaults'
psqlq -c "select coalesce(r.rolname, '*'), array_to_string(s.setconfig, ' ') from pg_db_role_setting s
  left join pg_roles r on r.oid = s.setrole order by 1" | sed 's/^/  /'

rm -rf "$OUT/ssh"
node "$here/diagnose-search-report.mjs" "$OUT"
