#!/usr/bin/env bash
# Sales demo: idempotent local cold start. LOCAL ONLY, never deploys.
#
#   scripts/demo/up.sh                 # containers, migrate, init, demo reset, authz, build, serve
#   DEMO_VERTICALS="party-registry work-tasks" scripts/demo/up.sh
#   DEMO_REBUILD=1 scripts/demo/up.sh  # force native rebuild of every selected app
#   DEMO_RESET=0 scripts/demo/up.sh    # keep database data (SpiceDB grants are still re-written)
# Real e-mail: Mailpit (SMTP 127.0.0.1:1025, UI http://localhost:8025) + scripts/demo/email-dispatcher (receipts :3096).
# MCP for Claude/ChatGPT: the Shell route http://localhost:3020/mcp (tools come from the composed verticals).
#
# Re-running stops the previous demo processes first. Logs: app/.scratch/demo-logs/*.log.
set -euo pipefail
export pnpm_config_verify_deps_before_run=false

APP="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$APP"

DEFAULT_VERTICALS="party-registry privacy property-portfolio property-leasing legal-agreements work-tasks finance-billing commerce-customer-context workforce tagging sales-pipeline merchandise sales-insights crm facility-operations"
read -r -a VERTICALS <<<"$(printf '%s' "${DEMO_VERTICALS:-$DEFAULT_VERTICALS}" | tr ',' ' ')"
SCRATCH="$APP/.scratch"
LOG_DIR="$SCRATCH/demo-logs"
PID_DIR="$SCRATCH/demo-pids"
STAMP_DIR="$SCRATCH/demo-build"
STUB_DIR="$SCRATCH/demo-bin"
COMPOSITION_PORT="${DEMO_COMPOSITION_PORT:-3041}"
export ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL="http://127.0.0.1:$COMPOSITION_PORT/active"
SHELL_PORT=3020
BUILD_JOBS="${DEMO_BUILD_JOBS:-2}"
[[ "$BUILD_JOBS" =~ ^[1-9][0-9]*$ ]] || { echo "DEMO_BUILD_JOBS must be a positive integer" >&2; exit 1; }
# Docker selects its current context (or the caller's DOCKER_CONTEXT / DOCKER_HOST).
COMPOSE=(docker compose -f docker-compose.yml -f scripts/demo/compose.demo.yml)
mkdir -p "$LOG_DIR" "$PID_DIR" "$STAMP_DIR" "$STUB_DIR"
# The composition publisher retains native legacy completion evidence for every authority transition.
export ONTOS_LEGACY_COMPLETION_EVIDENCE_DIRECTORY="$SCRATCH/legacy-completion-evidence"
install -d -m 700 "$ONTOS_LEGACY_COMPLETION_EVIDENCE_DIRECTORY"

say() { printf '\033[1m[demo]\033[0m %s\n' "$*"; }
die() {
  printf '\033[31m[demo] %s\033[0m\n' "$*" >&2
  exit 1
}
# step <log-name> <command...>: run quietly into a log, show its tail on failure.
step() {
  local name="$1"
  shift
  say "$name"
  if ! "$@" >"$LOG_DIR/$name.log" 2>&1; then
    tail -25 "$LOG_DIR/$name.log" >&2
    die "$name failed; full log: $LOG_DIR/$name.log"
  fi
}
pnpm_() { mise exec -- pnpm "$@"; }
WITH_ENV=(mise exec --)
# Exports app/.env into this shell (existing environment wins) so every server sees the same values.
# Parsed here because `source .env` would strip the quotes inside the unquoted JSON (JWK) values.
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
# Only generated, explicitly owned configuration may replace an already exported value.
# Missing file values stay unset rather than retaining a stale credential/reference.
reload_env_keys() {
  local key
  for key in "$@"; do unset "$key"; done
  load_env
}

# Native release identity hashes the clean Git HEAD into every build marker, so a commit made while the
# demo runs would make the composition publisher reject the running builds. Builds and the publisher see
# this failing `git` stub instead, which pins every demo build to the unpromotable "workspace" identity.
printf '#!/bin/sh\nexit 1\n' >"$STUB_DIR/git"
chmod +x "$STUB_DIR/git"
NO_GIT=(env "PATH=$STUB_DIR:$PATH")

port_of() { # topology manifest port for a vertical id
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
contract_of() {
  [ "$1" = shell-super-app ] && echo "apps/shell-super-app/dist/public/.well-known/ontos-shell-runtime.json" ||
    echo "verticals/$1/dist/public/.well-known/ontos-module-manifest.json"
}
wait_http() { # wait_http <url> <seconds> <label>
  local url="$1" deadline=$((SECONDS + $2))
  until curl -fs -o /dev/null --max-time 3 "$url"; do
    [ $SECONDS -lt "$deadline" ] || die "$3 did not answer $url in $2s (see $LOG_DIR)"
    sleep 2
  done
}

for id in "${VERTICALS[@]}"; do
  port_of "$id" >/dev/null || die "Unknown vertical in DEMO_VERTICALS: $id"
done
APPS=(shell-super-app "${VERTICALS[@]}")
printf '%s\n' "${VERTICALS[*]}" >"$SCRATCH/demo-verticals"

# 0. Stop processes from a previous run (containers stay up).
"$APP/scripts/demo/down.sh" >/dev/null 2>&1 || true

# 1. Local environment file. Demo data lives in the isolated siampark_demo database.
if [ ! -f .env ]; then
  say "creating app/.env from .env.example (siampark_demo database, random auth secret)"
  sed -e "s#^BETTER_AUTH_SECRET=.*#BETTER_AUTH_SECRET=$(openssl rand -hex 24)#" \
    -e 's#^POSTGRES_DB=.*#POSTGRES_DB=siampark_demo#' \
    -e 's#@localhost:5433/ontos$#@localhost:5433/siampark_demo#' \
    -e "s#^COMMERCE_PORTAL_AUTH_URL=.*#COMMERCE_PORTAL_AUTH_URL=http://localhost:3070#" \
    -e "s#^COMMERCE_PORTAL_AUTH_SECRET=.*#COMMERCE_PORTAL_AUTH_SECRET=$(openssl rand -hex 32)#" \
    -e 's#^COMMERCE_PORTAL_AUTH_TRUSTED_ORIGINS=.*#COMMERCE_PORTAL_AUTH_TRUSTED_ORIGINS=http://localhost:3020,http://127.0.0.1:3070#' \
    -e '/^COMMERCE_CORE_IDENTITY_/d' .env.example >.env
  chmod 600 .env
fi
step env-local-ensure pnpm_ env:local:ensure
load_env
step demo-reset-validate pnpm_ demo:reset --validate-only

# 2. Containers. Isolated project/volume: ontos-demo-db + ontos-demo-spicedb on 5433/50051/8443, ontos-demo-mailpit on 1025/8025, ontos-demo-mailpit-test (test/QA recipients) on 1026/8026.
step containers "${COMPOSE[@]}" up -d --wait

# 3. Schema, base context, Nájempark baseline, authorization. SpiceDB is in-memory: grants are re-written
#    on every run (demo:reset writes the Nájempark account grants).
DATABASE_LOGIN_ROLE_POLICY=initialize-local step db-migrate pnpm_ db:migrate
step local-initialize pnpm_ local:initialize
if [ "${DEMO_RESET:-1}" != 0 ]; then
  step demo-reset pnpm_ demo:reset
fi
# 4. Native development builds, only when missing, stale, or forced.
SHARED_SOURCE_DIGEST="$("${WITH_ENV[@]}" node "$APP/scripts/demo/shared-build-source-digest.mts")"
needs_build() {
  local id="$1" dir stamp
  dir="$(dir_of "$id")"
  stamp="$STAMP_DIR/$id.stamp"
  [ -f "$(contract_of "$id")" ] || return 0
  # Never reuse a dist compiled against another Core/contract schema, even with DEMO_SKIP_BUILD.
  [ "$(cat "$dir/dist/.ontos-shared-source-digest" 2>/dev/null || true)" = "$SHARED_SOURCE_DIGEST" ] || return 0
  [ "${DEMO_REBUILD:-0}" = 1 ] && return 0
  [ "${DEMO_SKIP_BUILD:-0}" = 1 ] && return 1
  [ -f "$stamp" ] || return 0
  [ -n "$(find "$dir" packages pnpm-lock.yaml scripts/generate-ontos-module-contract.mts scripts/generate-ontos-shell-runtime-contract.mts scripts/ontos-shell-runtime-contract.ts -newer "$stamp" -type f \
    -not -path '*/node_modules/*' -not -path '*/dist/*' -not -path '*/.dev-public/*' \
    -not -path '*/cloudflare-dist/*' -not -path '*/.output/*' -not -path '*/.modern/*' \
    -not -path '*/.modern-js/*' -not -path '*/src/modern-tanstack/*' -not -name '.tsgo.*.resolved.json' \
    -not -path '*/tsconfig.tsbuildinfo' -print -quit 2>/dev/null)" ]
}
# Use the package build up to deployment. The local server needs dist/, not the release envelope or packaging.
build_script() {
  "${WITH_ENV[@]}" node -e 'const s=require(process.argv[1]).scripts.build;const c=s.replace(/ && (?:modern|ultramodern) deploy --skip-build --deploy-target node(?: && .*)?$/u,"");if(c===s){process.exit(3)}console.log(c)' \
    "$APP/$(dir_of "$1")/package.json"
}
build_pids=()
build_ids=()
for id in "${APPS[@]}"; do
  if needs_build "$id"; then
    script="$(build_script "$id")" || die "unexpected build script shape for $id"
    # Keep native builds bounded: an all-at-once cold start exhausts the shared demo machine.
    while [ "$(jobs -pr | wc -l | tr -d ' ')" -ge "$BUILD_JOBS" ]; do sleep 1; done
    say "building $id (log: $LOG_DIR/build-$id.log)"
    touch "$STAMP_DIR/$id.building"
    ("${NO_GIT[@]}" "${WITH_ENV[@]}" pnpm --dir "$(dir_of "$id")" exec sh -c "$script" >"$LOG_DIR/build-$id.log" 2>&1 &&
      [ "$("${WITH_ENV[@]}" node "$APP/scripts/demo/shared-build-source-digest.mts")" = "$SHARED_SOURCE_DIGEST" ] &&
      printf '%s\n' "$SHARED_SOURCE_DIGEST" >"$(dir_of "$id")/dist/.ontos-shared-source-digest" &&
      mv "$STAMP_DIR/$id.building" "$STAMP_DIR/$id.stamp") &
    build_pids+=($!)
    build_ids+=("$id")
  fi
done
failed=()
for i in "${!build_pids[@]}"; do
  wait "${build_pids[$i]}" || failed+=("${build_ids[$i]}")
done
for i in "${!failed[@]}"; do
  tail -15 "$LOG_DIR/build-${failed[$i]}.log" >&2
done
[ ${#failed[@]} -eq 0 ] || die "build failed: ${failed[*]} (logs: $LOG_DIR/build-<id>.log)"

# 4b. Module credentials. The platform issues every calling module its own key on each start, with the same program
#     the stage app host runs on each boot, once the local composition is published (step 5): each key is attested
#     for that module's build and the composition revision. The keys stay in this shell's memory (never exported) and
#     reach each process only on its private channel, file descriptor 3: a private FIFO for a calling module's server,
#     a pipe for the Outbox host. No key is ever in an environment variable, an argument or a file.
MODULE_CALLERS=" $("${WITH_ENV[@]}" node -e 'import("./scripts/zerops/module-credentials.mts").then((m) => console.log(m.MODULE_CREDENTIAL_CALLERS.join(" ")))') "
# shellcheck source=module-credential-channels.sh
. "$APP/scripts/demo/module-credential-channels.sh"
is_caller() { case "$MODULE_CALLERS" in *" $1 "*) return 0 ;; *) return 1 ;; esac; }
hand_over_credential() { # hand_over_credential <app-id>: that module's handover line from this shell's memory
  local line
  line="$(printf '%s' "$MODULE_CREDENTIALS" | "${WITH_ENV[@]}" node scripts/zerops/module-credential-handover.mts handover "$1")" ||
    { say "WARN no module credential issued for $1"; return 1; }
  hand_over "$1" "$line"
}

# 5. Servers. Each runs in its own process group so down.sh can stop the whole tree.
set -m
start() { # start <name> <command...>
  local name="$1"
  shift
  ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL="http://127.0.0.1:$COMPOSITION_PORT/active" \
    ONTOS_DEMO_VERTICALS="$(IFS=,; echo "${VERTICALS[*]}")" \
    nohup "$@" >"$LOG_DIR/$name.log" 2>&1 </dev/null &
  echo $! >"$PID_DIR/$name.pid"
}
start_module() { # start_module <app-id> <directory>: a module's own server; a calling module holds only its own key
  if is_caller "$1"; then
    # Its API bundle carries its own credential store copy; expose that copy's claim for serve-module (idempotent).
    "${WITH_ENV[@]}" node scripts/zerops/hosted-credential-claim-cli.mts expose "$2" >/dev/null || die "credential claim of $1 not exposable"
    # The server keeps its channel open (read-write, so it never sees an end); hand_over fills it later.
    channel_open "$1"
    ONTOS_MODULE_CREDENTIAL_HANDOVER=fd3 start "$1" "${WITH_ENV[@]}" node scripts/demo/serve-module.mts "$1" "$2" \
      3<>"$CHANNEL_DIR/$1"
  else
    start "$1" "${WITH_ENV[@]}" pnpm --dir "$2" exec modern serve
  fi
}
assert_free() {
  if lsof -nP -iTCP:"$1" -sTCP:LISTEN >/dev/null 2>&1; then
    die "port $1 ($2) is already in use by another process: $(lsof -nP -iTCP:"$1" -sTCP:LISTEN | tail -1)"
  fi
}
assert_free "$SHELL_PORT" shell-super-app
assert_free "$COMPOSITION_PORT" composition
assert_free "${EMAIL_DISPATCHER_PORT:-3096}" email-dispatcher
for id in "${VERTICALS[@]}"; do assert_free "$(port_of "$id")" "$id"; done

say "starting shell-super-app on :$SHELL_PORT and ${#VERTICALS[@]} verticals"
start shell-super-app "${WITH_ENV[@]}" pnpm --dir apps/shell-super-app exec modern serve
for id in "${VERTICALS[@]}"; do
  start_module "$id" "verticals/$id"
done
wait_http "http://127.0.0.1:$SHELL_PORT/.well-known/ontos-shell-runtime.json" 180 shell-super-app
for id in "${VERTICALS[@]}"; do
  wait_http "http://127.0.0.1:$(port_of "$id")/.well-known/ontos-module-manifest.json" 180 "$id"
done

say "publishing the development composition on :$COMPOSITION_PORT"
start composition "${NO_GIT[@]}" "${WITH_ENV[@]}" node scripts/siampark/development-composition.mts \
  --environment development --port "$COMPOSITION_PORT"
wait_http "http://127.0.0.1:$COMPOSITION_PORT/active" 180 composition

say "provisioning module credentials for the published composition"
# The pass writes its output to file descriptor 3, captured here into memory; its logs go to the terminal.
MODULE_CREDENTIALS="$(ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL="http://127.0.0.1:$COMPOSITION_PORT/active" \
  "${WITH_ENV[@]}" node scripts/zerops/provision-module-credentials.mts issue-installed \
  --operation="$(uuidgen | tr '[:upper:]' '[:lower:]')" --host="local-demo:$(hostname -s)" \
  --boot="$(uuidgen | tr '[:upper:]' '[:lower:]')" 3>&1 1>&2)" ||
  die "module credential provisioning failed"
for id in "${VERTICALS[@]}"; do
  if is_caller "$id"; then hand_over_credential "$id" || true; fi
done

# Sales reset discovers native Action ownership from the published composition, including its
# permissions step after Workforce. Cold starts must publish first; no cached or guessed Action set.
if [ "${DEMO_RESET:-1}" != 0 ]; then
  step demo-reset-sales pnpm_ demo:reset:sales
  step demo-seed-eshop pnpm_ demo:seed:eshop
  step demo-seed-akros pnpm_ demo:seed:akros
  step demo-seed-siampark-crm "${WITH_ENV[@]}" node scripts/demo/seed-siampark-crm.mts
fi
# Verify after all selected owner seeds, not before the composition-dependent sales reset.
if [ "${DEMO_STRICT_VERIFY:-0}" = 1 ]; then
  step db-verify pnpm_ db:verify
else
  say db-verify
  pnpm_ db:verify >"$LOG_DIR/db-verify.log" 2>&1 ||
    say "WARN db:verify failed (placeholder seeds?): $(grep -E "failed|must" "$LOG_DIR/db-verify.log" | tail -2 | tr "\n" " ")"
fi

# Real e-mail: after-commit dispatcher (ŠroubShop order e-mails, Nájempark payment reminders) over SMTP (Mailpit by default).
say "starting the e-mail dispatcher (SMTP ${SMTP_HOST:-127.0.0.1}:${SMTP_PORT:-1025})"
start email-dispatcher "${WITH_ENV[@]}" node scripts/demo/email-dispatcher/main.mts
wait_http "http://127.0.0.1:${EMAIL_DISPATCHER_PORT:-3096}/healthz" 60 email-dispatcher


curl -fsS -o /dev/null --max-time 10 "http://localhost:$SHELL_PORT/" || say "WARN shell root did not answer 2xx"

# 6. Sales-demo accounts, role grants and the agent-bot API key (needs the running shell; idempotent).
step demo-permissions "${WITH_ENV[@]}" node scripts/demo/reset-permissions.mts
# The platform registers every module's own declared internal workload (CRM's Party intake) per tenant and company, as
# the app host does at release, and then issues their keys and hands them to the running callers beside fresh module
# keys. Nobody registers or keys an internal workload by hand.
step internal-workloads "${WITH_ENV[@]}" node scripts/demo/release-internal-workloads.mts
say "provisioning module and internal workload credentials after the registrations"
MODULE_CREDENTIALS="$(ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL="http://127.0.0.1:$COMPOSITION_PORT/active" \
  "${WITH_ENV[@]}" node scripts/zerops/provision-module-credentials.mts issue-installed \
  --operation="$(uuidgen | tr '[:upper:]' '[:lower:]')" --host="local-demo:$(hostname -s)" \
  --boot="$(uuidgen | tr '[:upper:]' '[:lower:]')" 3>&1 1>&2)" ||
  die "module credential provisioning failed"
for id in "${VERTICALS[@]}"; do
  if is_caller "$id"; then hand_over_credential "$id" || true; fi
done
# Bundle only the served owners and pin each worker to that owner's compiled Node marker.
WORKER_DIR="$SCRATCH/demo-worker"
step outbox-worker-build "${NO_GIT[@]}" "${WITH_ENV[@]}" node --input-type=module -e '
  import { materializeOutboxWorker } from "./scripts/materialize-outbox-worker.mjs";
  const [runtimeDir, ...servedUnits] = process.argv.slice(1);
  await materializeOutboxWorker({ appId: "outbox-worker-host", nodeWorkspaceBuilds: true, packageDir: ".",
    packageName: "app", runtimeDir, servedUnits, workspaceRoot: process.cwd() });
' "$WORKER_DIR" "${APPS[@]}"
say "starting the outbox worker host"
ONTOS_ACTIVE_APPLICATION_COMPOSITION_URL="http://127.0.0.1:$COMPOSITION_PORT/active" \
  ONTOS_DEMO_VERTICALS="$(IFS=,; echo "${VERTICALS[*]}")" ONTOS_MODULE_CREDENTIAL_HANDOVER=fd3 \
  nohup "${WITH_ENV[@]}" node "$WORKER_DIR/worker.mjs" \
  >"$LOG_DIR/outbox-worker-host.log" 2>&1 </dev/null \
  3< <(printf '%s' "$MODULE_CREDENTIALS" | "${WITH_ENV[@]}" node scripts/zerops/module-credential-handover.mts handover) &
echo $! >"$PID_DIR/outbox-worker-host.pid"
sleep 3
kill -0 "$(cat "$PID_DIR/outbox-worker-host.pid")" 2>/dev/null ||
  say "WARN outbox worker host exited; see $LOG_DIR/outbox-worker-host.log"

if [ "${DEMO_RESET:-1}" = 0 ]; then
  # The reset command activates this release before seeding. On a restart, activate it here instead.
  step access-release "${WITH_ENV[@]}" node scripts/activate-access-catalog-release.mts
fi
# People administration (Lidé a role): company administrators may run core.identity.manage-demo-account.
step accounts-admin-grants "${WITH_ENV[@]}" node scripts/demo/accounts-admin-grants.mts
step demo-seed-work-people "${WITH_ENV[@]}" node scripts/demo/seed-work-people.mts
# Per-company navigation (core.legal_entity_navigation_exclusions): pages a demo company does not offer.
step navigation-exclusions "${WITH_ENV[@]}" node scripts/demo/navigation-exclusions.mts
# What each demo company says about itself on Home (core.legal_entities.welcome).
step company-welcome "${WITH_ENV[@]}" node scripts/demo/company-welcome.mts
# Native agent identity/profile metadata only. Profile modules and writePolicy do not grant MCP authority.
step ai-profiles env ONTOS_AGENT_SETUP_EMAIL=obchod@demo.ontos \
  "ONTOS_AGENT_SETUP_PASSWORD=${ONTOS_DEMO_PASSWORD:-password1234}" \
  "${WITH_ENV[@]}" node scripts/demo/ai-profiles.mts --mode apply
# Agentní entity: one presentable agent per company through the shell's admin endpoint (idempotent by name).
step seed-agent-entities env "ONTOS_DEMO_SEED_URL=http://localhost:$SHELL_PORT" "${WITH_ENV[@]}" node scripts/demo/seed-agent-entities.mts
# Native human-oversight intent only. Roles and current connection consent are separate prerequisites for MCP.
step agent-operators env ONTOS_AGENT_SETUP_EMAIL=obchod@demo.ontos \
  "ONTOS_AGENT_SETUP_PASSWORD=${ONTOS_DEMO_PASSWORD:-password1234}" \
  "${WITH_ENV[@]}" node scripts/demo/setup-agent-operators.mts --mode apply
# ŠroubShop customer accounts: publish the two workload identities/keys and Shell provider configuration first.
step commerce-portal pnpm_ demo:commerce-portal
reload_env_keys COMMERCE_CORE_IDENTITY_BASE_URL COMMERCE_TENANT_CREDENTIALS ONTOS_COMMERCE_EXTERNAL_IDENTITY_DEPLOYMENT \
  COMMERCE_PORTAL_AUTH_VERIFICATION_WORKLOAD_GRANTS ONTOS_PRIVACY_GATEWAY_API_KEY COMMERCE_MARKETING_ACTOR_PRINCIPAL_ID
restart_server() { # restart_server <name> <directory>
  local pid
  pid="$(cat "$PID_DIR/$1.pid" 2>/dev/null || true)"
  if [ -n "$pid" ]; then
    kill -TERM -- "-$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null || true
    for _ in $(seq 1 30); do kill -0 "$pid" 2>/dev/null || break; sleep .3; done
  fi
  start_module "$1" "$2"
  if is_caller "$1"; then hand_over_credential "$1" || true; fi
}
restart_server shell-super-app apps/shell-super-app
wait_http "http://127.0.0.1:$SHELL_PORT/.well-known/ontos-shell-runtime.json" 180 shell-super-app
if printf '%s\n' "${VERTICALS[@]}" | grep -qx commerce-customer-context; then
  # The demo newsletter is saved by Commerce; no Privacy catalog or callback setup is needed.
  restart_server commerce-customer-context verticals/commerce-customer-context
  wait_http "http://127.0.0.1:$(port_of commerce-customer-context)/.well-known/ontos-module-manifest.json" 180 commerce-customer-context
fi
# Explicit operator conversion of seeded guest contacts through Party matching and CUSTOMER owners.
# Real visitor orders are never converted by bootstrap; staff confirm those in the order detail.
if printf '%s\n' "${VERTICALS[@]}" | grep -qx merchandise &&
  printf '%s\n' "${VERTICALS[@]}" | grep -qx party-registry; then
  step demo-seed-order-customers env "ONTOS_DEMO_SEED_URL=http://localhost:$SHELL_PORT" \
    "ONTOS_DEMO_SEED_PASSWORD=${ONTOS_DEMO_PASSWORD:-password1234}" \
    "${WITH_ENV[@]}" node scripts/demo/seed-order-customers.mts --apply
fi
# Rental data uses public reads/Actions, so it must run AFTER composition, company setup and grants.
if [ "${DEMO_RESET:-1}" != 0 ]; then
  step demo-seed-rental env \
    "ONTOS_DEMO_SEED_URL=http://localhost:$SHELL_PORT" \
    ONTOS_DEMO_SEED_TENANT_ID=70000000-0000-4000-8000-000000000020 \
    ONTOS_DEMO_SEED_LEGAL_ENTITY_ID=71000000-0000-4000-8000-000000000021 \
    ONTOS_DEMO_SEED_EMAIL=management@najempark.demo \
    "ONTOS_DEMO_SEED_PASSWORD=${ONTOS_DEMO_PASSWORD:-password1234}" \
    mise exec -- pnpm demo:seed:rental --apply
  # S00: Nájempark business cases; the three owned by „Externí obchodník“ are entrusted to external@najempark.demo.
  step demo-seed-siampark-cases env "ONTOS_DEMO_SEED_URL=http://localhost:$SHELL_PORT" \
    ONTOS_DEMO_SEED_EMAIL=management@najempark.demo \
    "ONTOS_DEMO_SEED_PASSWORD=${ONTOS_DEMO_PASSWORD:-password1234}" \
    "${WITH_ENV[@]}" node scripts/demo/seed-siampark-cases.mts --apply
  # Štítky and Úkoly of Nájempark and Velkoobchod Hanák through the public Actions (adds missing names/titles only).
  step demo-seed-company-content env "ONTOS_DEMO_SEED_URL=http://localhost:$SHELL_PORT" \
    "${WITH_ENV[@]}" node scripts/demo/seed-company-content.mts --apply
fi
# ŠroubShop remains an independent Next.js app. Its helper owns :3070 and registers the PID for down.sh.
step akros-storefront "$APP/akros-storefront/scripts/demo-restart.sh"
cat <<EOF

[demo] ŠroubShop: http://localhost:3070 (OntOS-backed standalone Next.js storefront)
[demo] E-maily (Mailpit): http://localhost:8025   SMTP 127.0.0.1:1025   testovací adresy: http://localhost:8026   dispatcher: http://127.0.0.1:${EMAIL_DISPATCHER_PORT:-3096}/healthz
[demo] UP. Shell: http://localhost:$SHELL_PORT/cs   (composition :$COMPOSITION_PORT)
[demo] Verticals: ${VERTICALS[*]}
[demo] Login: management@najempark.demo / password1234  (also operations@, provoz@, finance@, external@)
[demo] Sales demo: obchod@ / obchodnik@ / ucetni@ / sklad@demo.ontos, password1234; bot key in app/.env.demo.local
[demo] MCP (Claude/ChatGPT): http://localhost:$SHELL_PORT/mcp
[demo] Logs: $LOG_DIR   Stop: scripts/demo/down.sh [--containers]
EOF
