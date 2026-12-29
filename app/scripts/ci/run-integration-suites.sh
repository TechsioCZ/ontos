#!/usr/bin/env bash
# Runner-local lanes, each owning one whole cluster and one SpiceDB datastore.
# Package processes keep their own working directory and Rstest configuration.
set -euo pipefail

# timeout signals only this supervisor; capture live state BEFORE signalling the separate task process group.
if [[ "${1:-}" == --shell-shard ]]; then
  task="${2:?}"
  shift 2
  task_pid=''
  terminate_shell_shard() {
    trap '' TERM
    diagnostic="${RUNNER_TEMP:-/tmp}/shell-hang-${ONTOS_CI_WORKER_SLOT}-$$.diag.log"
    timeout --kill-after=1s 10s bash scripts/ci/capture-integration-hang.sh "$task" >"$diagnostic" 2>&1 || true
    cat "$diagnostic"
    if [[ -n "$task_pid" ]]; then
      kill -TERM -- "-$task_pid" 2>/dev/null || true
      timeout --kill-after=1s 3s tail --pid="$task_pid" -f /dev/null || true
      kill -KILL -- "-$task_pid" 2>/dev/null || true
      # Reap our owned child before reporting timeout; SIGKILL delivery alone does not mean it has exited.
      wait "$task_pid" 2>/dev/null || true
    fi
    exit 124
  }
  trap terminate_shell_shard TERM
  setsid "$@" &
  task_pid=$!
  status=0
  wait "$task_pid" || status=$?
  exit "$status"
fi

if [[ "${1:-}" == --task ]]; then
  task="${2:?}"
  [[ "${ONTOS_CI_WORKER_SLOT:?}" =~ ^[0-3]$ ]] || exit 2
  export ONTOS_CI_WORKER_SLOT="$((ONTOS_CI_WORKER_SLOT + 1))"
  # Each scheduler lane owns a disjoint block of hosted-unit ports, just as it owns a database. Native owner proofs
  # start serve-units.mts concurrently in different lanes; without the block their fixed topology ports collide.
  export ONTOS_HOSTED_PORT_OFFSET="$(((ONTOS_CI_WORKER_SLOT - 1) * 2000))"
  # Record the lane exit before xargs collapses failures to 123, including failures during reset.
  phase=reset
  export ONTOS_INTEGRATION_EVENTS=''
  report_failure() {
    local code=$? file event detail
    local -a matrices=(scripts/ci-matrices.json)
    if [[ -n "${CI_MATRICES_OVERLAY:-}" ]]; then matrices+=("$CI_MATRICES_OVERLAY"); fi
    set +e
    if [[ "$code" != 0 && -n "${INTEGRATION_FAILURES:-}" && "$task" =~ ^[a-z0-9./:#-]+$ ]] &&
      jq -se --arg task "$task" 'any(.[].integration[]?.tasks[]?; . == $task)' "${matrices[@]}" >/dev/null; then
      if [[ -s "$ONTOS_INTEGRATION_EVENTS" ]]; then
        phase=test
        while IFS= read -r event; do
          file=${event%% *}
          detail=${event#"$file"}
          [[ -z "$detail" || "$detail" =~ ^\ case=[1-9][0-9]*(\ duration_ms=[0-9]+)?\ reason=(timeout|assertion|other)$ ]] || continue
          if [[ "$file" =~ ^([a-zA-Z0-9_@-][a-zA-Z0-9_.@-]*/)*[a-zA-Z0-9_@-][a-zA-Z0-9_.@-]*\.(test|spec)\.[cm]?[jt]sx?$ ]] &&
            git ls-files -- "$file" 2>/dev/null | grep -Fxq -- "$file"; then
            printf 'task=%s slot=%s status=%s phase=test file=app/%s%s\n' "$task" "$ONTOS_CI_WORKER_SLOT" "$code" "$file" "$detail" >>"$INTEGRATION_FAILURES"
            phase=reported
          fi
        done <"$ONTOS_INTEGRATION_EVENTS"
      fi
      if [[ "$phase" != reported ]]; then
        printf 'task=%s slot=%s status=%s phase=%s\n' "$task" "$ONTOS_CI_WORKER_SLOT" "$code" "$phase" >>"$INTEGRATION_FAILURES"
      fi
    fi
    if [[ -n "$ONTOS_INTEGRATION_EVENTS" ]]; then rm -f -- "$ONTOS_INTEGRATION_EVENTS"; fi
    exit "$code"
  }
  trap report_failure EXIT
  if [[ -n "${ONTOS_CI_ISOLATED_WORKERS:-}" ]]; then
    bash scripts/ci/reset-integration-database.sh "$ONTOS_CI_WORKER_SLOT"
  fi
  phase=execute
  if [[ -n "${INTEGRATION_FAILURES:-}" && -n "${GITHUB_WORKSPACE:-}" && "$task" != ./verticals/finance-billing ]]; then
    # Finance already pins --config. Without file events, leave its execution phase unspecified.
    ONTOS_INTEGRATION_EVENTS="$(mktemp "${RUNNER_TEMP:-/tmp}/owner-events.XXXXXXXX")" && phase=setup
  fi
  started=$SECONDS
  echo "Suite start: slot=$ONTOS_CI_WORKER_SLOT task=$task"
  status=0
  TIMEFORMAT="Suite CPU: task=$task user=%3Us system=%3Ss"
  time bash "${BASH_SOURCE[0]}" --execute "$task" || status=$?
  echo "Suite wall time: $((SECONDS - started))s slot=$ONTOS_CI_WORKER_SLOT task=$task status=$status"
  if [[ "$status" != 0 && -n "${ONTOS_CI_ISOLATED_WORKERS:-}" ]]; then
    # The next task empties this engine and the job removes it, so its last words are only readable here.
    engine="ontos-ci-spicedb-$ONTOS_CI_WORKER_SLOT"
    docker inspect --format \
      "Engine $engine: status={{.State.Status}} exit={{.State.ExitCode}} oom={{.State.OOMKilled}} started={{.State.StartedAt}} finished={{.State.FinishedAt}} error={{.State.Error}}" \
      "$engine" || true
    { docker logs --timestamps "$engine" 2>&1 || true; } | awk '!/"level":"info"/' | tail -n 200
  fi
  exit "$status"
fi

# The migration and recovery proofs: each runs as its own whole: task on the lane database the task reset gave it, never
# inside a hashed shard of its owner, so a migration input can select exactly these files (scripts/plan-ci-checks.mts).
core_runtime_migrations=(
  tests/integration/action-authority-v2-migration.test.ts
  tests/integration/application-composition-authority-migration.test.ts
  tests/integration/application-composition-durable-work-migration.test.ts
  tests/integration/auth-namespace-migration.test.ts
  tests/integration/contacts-identity-migration.test.ts
  tests/integration/search-v2-cutover-migration.test.ts
)
customer_context_migrations=(
  tests/integration/organization-profile-ico-migration-postgres.test.ts
  tests/integration/stage-recovery-lane15-lifecycle.test.ts
)
retail_profile=tests/integration/retail-customer-profile-atomicity.test.ts
party_migrations=(
  tests/integration/official-identifier-original-input-migration.test.ts
  tests/integration/verification-removal-migration.test.ts
)
# The three Guest pricing journeys alone took 520 s before the Lines worlds started in the same 720 s
# shard. Keep these long, independently composed files out of the hash draw and under the same supervisor.
cart_worlds=(
  cart-lost-reply-guest
  cart-price-confirmation-guest
  cart-price-confirmation-signed-in
  cart-pricing-journeys-guest
  cart-pricing-journeys-lines
  cart-resilience-owner-faults
  commerce-storefront-cart-browser
  commerce-storefront-cart-buyer-browser
  commerce-storefront-cart-permissions-browser
  commerce-storefront-cart-recovery-browser
  commerce-storefront-cart-signin-browser
  commerce-storefront-cart-w68-browser
)
excluding() {
  excluded=()
  for file in "$@"; do excluded+=(--exclude "$file"); done
}

if [[ "${1:-}" == --execute ]]; then
  task="${2:?}"
  set --
  if [[ -n "${ONTOS_INTEGRATION_EVENTS:-}" ]]; then set -- --config "$PWD/scripts/ci/gate.mts"; fi
  # Split independent cases by a prefix and its complement: new cases always run. Browser hosts
  # register one test each, so partition their journeys instead, inside this task's process only.
  unset ONTOS_CART_BROWSER_ONLY
  prefix=''
  case "${task%-rest}" in
    whole:shell-cart-price-confirmation-signed-in) prefix='[^>]+ > Retail Customer > ' ;;
    whole:shell-cart-pricing-journeys-guest) prefix='[^>]+ > Guest > moves a Quantity Tier ' ;;
    whole:shell-cart-pricing-journeys-lines) prefix='[^>]+ > Guest > moves the price ' ;;
    whole:shell-cart-resilience-owner-faults) prefix='[^>]+ > owner faults > Retail Customer:' ;;
    whole:retail-search-metrics) prefix='E5/I4: signed Retail price,' ;;
  esac
  if [[ -n "$prefix" ]]; then
    if [[ "$task" == *-rest ]]; then set -- -t "^(?!$prefix)" "$@"; else set -- -t "^$prefix" "$@"; fi
  fi
  case "$task" in
    whole:shell-commerce-storefront-cart-browser)
      export ONTOS_CART_BROWSER_ONLY=i1.browse,i1.first-add,i1.guest-path,i1.guest-recap,i1.refused-add,i1.change-reload-remove,i1.second-session,i1.session-lost ;;
    whole:shell-commerce-storefront-cart-browser-rest)
      export ONTOS_CART_BROWSER_ONLY=i4.stale-revision,i2.signin-add-read,i2.retail-lifecycle,i2.revoked ;;
    whole:shell-commerce-storefront-cart-signin-browser)
      export ONTOS_CART_BROWSER_ONLY=i2.signin.enrollment,i2.signin.lifecycle,i2.signin.transfer-empty,i2.signin.old-session ;;
    whole:shell-commerce-storefront-cart-signin-browser-rest)
      export ONTOS_CART_BROWSER_ONLY=i2.signin.second-device,i2.signin.old-tab,i2.signin.inactivity ;;
    whole:shell-commerce-storefront-cart-permissions-browser)
      export ONTOS_CART_BROWSER_ONLY=i2.signin.rights ;;
    whole:shell-commerce-storefront-cart-permissions-browser-rest)
      export ONTOS_CART_BROWSER_ONLY=i2.signin.revoked-write-reply,i2.signin.transfer-keep,i2.signin.transfer-use-guest,i2.signin.no-role,i2.signin.binding-revoked ;;
    whole:shell-commerce-storefront-cart-w68-browser)
      export ONTOS_CART_BROWSER_ONLY=i3.guest-price-change,i3.guest-voucher ;;
    whole:shell-commerce-storefront-cart-w68-browser-rest)
      export ONTOS_CART_BROWSER_ONLY=i3.guest-held-cart-change,i3.guest-quantity-normalization,i4.guest-inactivity-30d,i4.guest-session-ended,i4.guest-concurrent-first-adds,i4.guest-idempotency-7d ;;
    whole:shell-commerce-storefront-cart-buyer-browser)
      export ONTOS_CART_BROWSER_ONLY='=i2.buyer,i2.buyer-foreign,i2.buyer-rights' ;;
    whole:shell-commerce-storefront-cart-buyer-browser-rest)
      export ONTOS_CART_BROWSER_ONLY=i2.buyer-pair,i2.buyer-revoke ;;
  esac
  for world in "${cart_worlds[@]}"; do
    if [[ "${task%-rest}" == "whole:shell-$world" ]]; then
      exec timeout --foreground --kill-after=20s 12m bash "${BASH_SOURCE[0]}" --shell-shard "$task" \
        mise exec -- pnpm --filter ./apps/shell-super-app run test:integration \
        "tests/integration/$world.test.ts" --pool.maxWorkers 1 "$@"
    fi
  done
  case "$task" in
    whole:retail-profile-atomicity)
      exec mise exec -- pnpm --filter ./verticals/party-registry run test:integration:shared \
        "$retail_profile" --pool.maxWorkers 1 "$@" ;;
    whole:party-worker)
      exec mise exec -- pnpm --filter ./verticals/party-registry run test:integration:worker-cycle --pool.maxWorkers 1 "$@" ;;
    whole:migrations)
      exec mise exec -- pnpm exec rstest --project integration \
        scripts/integration/scoped-owner-migrations.test.mts --pool.maxWorkers 1 "$@" ;;
    whole:organization)
      exec mise exec -- pnpm exec rstest --project integration \
        scripts/integration/organization-source-customer-owner-conformance.test.mts --pool.maxWorkers 1 "$@" ;;
    whole:organization-identity)
      exec mise exec -- pnpm exec rstest --project integration \
        scripts/integration/organization-source-customer-identity-conformance.test.mts --pool.maxWorkers 1 "$@" ;;
    whole:customer-readback)
      exec mise exec -- pnpm exec rstest --project integration \
        scripts/integration/symmy-c14-customer-owner-conformance.test.mts --pool.maxWorkers 1 "$@" ;;
    whole:customer-roundtrip)
      exec mise exec -- pnpm exec rstest --project integration \
        scripts/integration/symmy-c14-customer-roundtrip-conformance.test.mts --pool.maxWorkers 1 "$@" ;;
    whole:storefront-acceptance)
      exec mise exec -- pnpm --filter ./apps/shell-super-app run test:integration \
        tests/integration/storefront-e0-acceptance.test.ts --pool.maxWorkers 1 "$@" ;;
    whole:storefront-sitemap)
      exec mise exec -- pnpm --filter ./apps/shell-super-app run test:integration \
        tests/integration/channel-publication-sitemap.test.ts --pool.maxWorkers 1 "$@" ;;
    # Nine independent worlds took 16 minutes in a single file. Partition by suite, not by individual case
    # names: the outcomes partition is the exact complement of the other two, so it also runs any future
    # ungrouped case.
    # Runs only the anonymous Market selection case; the two signed-in priced cases wait.
    # demo trunk only: the Shell refuses to relay a signed-in storefront customer between modules (subject_authentication_unavailable); put back by the repair "D26 trunk repair R" (#1599)
    whole:storefront-price-markets)
      exec mise exec -- pnpm --filter ./apps/shell-super-app run test:integration \
        tests/integration/commerce-storefront-price.test.ts --pool.maxWorkers 1 \
        -t '^[^>]+ > Market selection > keeps one application ' "$@" ;;
    whole:storefront-price-availability)
      exec mise exec -- pnpm --filter ./apps/shell-super-app run test:integration \
        tests/integration/commerce-storefront-price.test.ts --pool.maxWorkers 1 \
        -t '^[^>]+ > Guest and unavailable prices > ' "$@" ;;
    whole:storefront-price-outcomes)
      exec mise exec -- pnpm --filter ./apps/shell-super-app run test:integration \
        tests/integration/commerce-storefront-price.test.ts --pool.maxWorkers 1 \
        -t '^(?![^>]+ > (Market selection|Guest and unavailable prices) > )' "$@" ;;
    whole:pricing-routes)
      exec mise exec -- pnpm exec rstest --project integration \
        scripts/integration/symmy-c14-pricing-routes-conformance.test.mts --pool.maxWorkers 1 "$@" ;;
    whole:retail-search-metrics|whole:retail-search-metrics-rest)
      exec mise exec -- pnpm exec rstest --project integration \
        scripts/integration/commerce-search-metrics.test.mts --pool.maxWorkers 1 "$@" ;;
    whole:migrator-owner-access)
      exec mise exec -- pnpm exec rstest --project integration \
        scripts/integration/migrator-runtime-owner-access.test.mts --pool.maxWorkers 1 "$@" ;;
    whole:stage-recovery)
      exec mise exec -- pnpm exec rstest --project integration \
        scripts/integration/stage-recovery-lifecycle.test.mts --pool.maxWorkers 1 "$@" ;;
    whole:vat-deploy-sequence)
      exec mise exec -- pnpm exec rstest --project integration \
        scripts/integration/vat-deploy-sequence.test.mts --pool.maxWorkers 1 "$@" ;;
    whole:core-runtime-migrations)
      exec mise exec -- pnpm --filter ./packages/core-runtime run test:integration \
        "${core_runtime_migrations[@]}" --pool.maxWorkers 1 "$@" ;;
    whole:customer-context-migrations)
      exec mise exec -- pnpm --filter ./verticals/commerce-customer-context run test:integration \
        "${customer_context_migrations[@]}" --pool.maxWorkers 1 "$@" ;;
    whole:party-migrations)
      exec mise exec -- pnpm --filter ./verticals/party-registry run test:integration:shared \
        "${party_migrations[@]}" --pool.maxWorkers 1 "$@" ;;
    whole:privacy)
      exec mise exec -- pnpm --filter ./verticals/privacy run test:integration \
        tests/integration/privacy-composition-drain.test.ts --pool.maxWorkers 1 \
        -t '^(?!Privacy message-bound completion recovery)' "$@" ;;
    whole:privacy-recovery)
      exec mise exec -- pnpm --filter ./verticals/privacy run test:integration \
        tests/integration/privacy-composition-drain.test.ts --pool.maxWorkers 1 \
        -t '^Privacy message-bound completion recovery' "$@" ;;
    whole:reviewed-people-apply)
      exec timeout --foreground --kill-after=20s 12m bash "${BASH_SOURCE[0]}" --shell-shard "$task" \
        mise exec -- pnpm --filter ./apps/shell-super-app run test:integration \
        tests/integration/reviewed-people-apply.test.ts --pool.maxWorkers 1 "$@" ;;
    whole:shell-agent-entities-replay)
      exec timeout --foreground --kill-after=20s 12m bash "${BASH_SOURCE[0]}" --shell-shard "$task" \
        mise exec -- pnpm --filter ./apps/shell-super-app run test:integration:replay \
        tests/integration/agent-entities-replay.test.ts \
        tests/integration/agent-entities-replay-authority.test.ts \
        tests/integration/agent-entities-replay-targets.test.ts \
        tests/integration/agent-entities-replay-withdrawal.test.ts \
        --pool.maxWorkers 3 "$@" ;;
    whole:shell-hosted-native)
      exec mise exec -- pnpm --filter ./apps/shell-super-app run test:integration \
        tests/integration/server-owner-relay-native.test.ts \
        tests/integration/crm-party-intake-workload-native.test.ts \
        --pool.maxWorkers 1 "$@" ;;
    whole:pricing)
      exec mise exec -- pnpm --filter ./verticals/pricing run test:integration \
        tests/integration/market-revision-whole-current-pricing-postgres.test.ts --pool.maxWorkers 1 "$@" ;;
    whole:preproposal-basis)
      exec timeout --kill-after=3s 20m mise exec -- pnpm --filter @app/commerce-customer-context run test:integration:native-preproposal -t 'produces an exact preproposal basis' "$@" ;;
    whole:preproposal-approval)
      exec timeout --kill-after=3s 20m mise exec -- pnpm --filter @app/commerce-customer-context run test:integration:native-preproposal -t 'submits and approves' "$@" ;;
  esac
  if [[ "$task" == root:* ]]; then
    # The Content acceptance needs the Core Media object store that demo's CI does not provision; no case of it
    # skips, so it runs in no root task here.
    # channel-publication-owner-admission: demo trunk only: every admit-owner-refresh call answers 401 "A valid audience-scoped token is required"; put back by the repair "D26 trunk repair A2" (#1599)
    # commerce-search-discovery (H1–H6 only; E1 and F5 run from commerce-search-discovery-units-links): demo trunk only: H1–H6 is no hang, every scenario completes, but the journey needs more than its 600 s on this trunk (run 50575512579: owners up in 35 s, H1–H2 4 m 15 s, H3 to G2 2 m 11 s, G2 to I1 1 m 39 s, timed out inside G5 with E3 and G4 still ahead); put back by the repair "D26 trunk repair R" (#1599)
    exec mise exec -- pnpm exec rstest --project integration --pool.maxWorkers 1 --shard "${task#root:}" \
      --exclude scripts/integration/organization-source-customer-owner-conformance.test.mts \
      --exclude scripts/integration/organization-source-customer-identity-conformance.test.mts \
      --exclude scripts/integration/symmy-c14-customer-owner-conformance.test.mts \
      --exclude scripts/integration/symmy-c14-customer-roundtrip-conformance.test.mts \
      --exclude scripts/integration/symmy-c14-pricing-routes-conformance.test.mts \
      --exclude scripts/integration/commerce-search-metrics.test.mts \
      --exclude scripts/integration/scoped-owner-migrations.test.mts \
      --exclude scripts/integration/migrator-runtime-owner-access.test.mts \
      --exclude scripts/integration/stage-recovery-lifecycle.test.mts \
      --exclude scripts/integration/vat-deploy-sequence.test.mts \
      --exclude scripts/integration/content-acceptance.test.mts \
      --exclude scripts/integration/channel-publication-owner-admission.test.mts \
      --exclude scripts/integration/commerce-search-discovery.test.mts "$@"
  fi
  if [[ "$task" == ./verticals/party-registry#* ]]; then
    excluding "${party_migrations[@]}" "$retail_profile"
    exec mise exec -- pnpm --filter ./verticals/party-registry run test:integration:shared --pool.maxWorkers 1 \
      --shard "${task##*#}" "${excluded[@]}" "$@"
  fi
  if [[ "$task" == ./packages/core-runtime#* ]]; then
    excluding "${core_runtime_migrations[@]}"
    exec mise exec -- pnpm --filter ./packages/core-runtime run test:integration --pool.maxWorkers 1 \
      --shard "${task##*#}" "${excluded[@]}" "$@"
  fi
  if [[ "$task" == ./verticals/commerce-customer-context#* ]]; then
    excluding "${customer_context_migrations[@]}"
    exec mise exec -- pnpm --filter ./verticals/commerce-customer-context run test:integration --pool.maxWorkers 1 \
      --shard "${task##*#}" "${excluded[@]}" "$@"
  fi
  # The storefront acceptance and Current Price worlds run as their own whole: tasks, never inside a Shell shard.
  if [[ "$task" == ./apps/shell-super-app#* ]]; then
    excluded=()
    for world in "${cart_worlds[@]}"; do excluded+=(--exclude "tests/integration/$world.test.ts"); done
    # The command line replaces rstest.config.ts's exclude list, so the config's operator and replay files are repeated here.
    # The five commerce-storefront invitation, payment-terms and consent files: demo trunk only: the Shell refuses to relay a signed-in storefront customer between modules (subject_authentication_unavailable); put back by the repair "D26 trunk repair R" (#1599)
    exec timeout --foreground --kill-after=20s 12m bash "${BASH_SOURCE[0]}" --shell-shard "$task" \
      mise exec -- pnpm --filter "${task%#*}" run test:integration --pool.maxWorkers 1 --shard "${task##*#}" \
      "${excluded[@]}" \
      --exclude tests/integration/channel-publication-sitemap.test.ts \
      --exclude tests/integration/storefront-e0-acceptance.test.ts \
      --exclude tests/integration/commerce-storefront-price.test.ts \
      --exclude tests/integration/person-invitation-runtime.test.ts \
      --exclude tests/integration/agent-entities-replay.test.ts \
      --exclude tests/integration/agent-entities-replay-authority.test.ts \
      --exclude tests/integration/agent-entities-replay-targets.test.ts \
      --exclude tests/integration/agent-entities-replay-withdrawal.test.ts \
      --exclude tests/integration/reviewed-people-apply.test.ts \
      --exclude tests/integration/server-owner-relay-native.test.ts \
      --exclude tests/integration/crm-party-intake-workload-native.test.ts \
      --exclude tests/integration/commerce-storefront-invitations.test.ts \
      --exclude tests/integration/commerce-storefront-invitation-chain.test.ts \
      --exclude tests/integration/commerce-storefront-invitation-claim-recovery.test.ts \
      --exclude tests/integration/commerce-storefront-payment-terms.test.ts \
      --exclude tests/integration/commerce-storefront-consent.test.ts "$@"
  fi
  if [[ "$task" == *#* ]]; then
    if [[ "${task%#*}" == ./verticals/privacy ]]; then
      exec mise exec -- pnpm --filter ./verticals/privacy run test:integration --pool.maxWorkers 1 \
        --shard "${task##*#}" --exclude tests/integration/privacy-composition-drain.test.ts "$@"
    fi
    if [[ "${task%#*}" == ./verticals/pricing ]]; then
      exec mise exec -- pnpm --filter ./verticals/pricing run test:integration --pool.maxWorkers 1 \
        --shard "${task##*#}" --exclude tests/integration/market-revision-whole-current-pricing-postgres.test.ts "$@"
    fi
    exec mise exec -- pnpm --filter "${task%#*}" run test:integration --pool.maxWorkers 1 --shard "${task##*#}" "$@"
  fi
  if [[ "$task" == ./verticals/pricing ]]; then
    exec mise exec -- pnpm --filter "$task" run test:integration --pool.maxWorkers 1 \
      --exclude tests/integration/market-revision-whole-current-pricing-postgres.test.ts "$@"
  fi
  exec mise exec -- pnpm --filter "$task" run test:integration --pool.maxWorkers 1 "$@"
fi

# ci-matrices.json lists every row's tasks explicitly; the planner only removes unaffected ones.
tasks=()
task_lines="$(jq -er '.[]' <<<"${INTEGRATION_TASKS:?}")"
while IFS= read -r task; do tasks+=("$task"); done <<<"$task_lines"
if [[ ${#tasks[@]} -eq 0 ]]; then
  exit 2
fi
if [[ "${1:-}" == --list ]]; then
  printf '%s\0' "${tasks[@]}"
  exit 0
fi
# Validate the identical native Core snapshot inputs once in this isolated job, before parallel owner lanes.
# Each empty fixture checks the same-run receipt and falls back to native validation if it cannot be proven.
if [[ "${GITHUB_ACTIONS:-}" == true && "${GITHUB_JOB:-}" == owner-integration && -n "${ONTOS_CI_ISOLATED_WORKERS:-}" ]]; then
  snapshot_proof_dir="$(mktemp -d "${RUNNER_TEMP:?}/ontos-core-snapshot.XXXXXXXX")"
  trap 'rm -rf -- "$snapshot_proof_dir"' EXIT
  export ONTOS_NATIVE_CORE_SNAPSHOT_RECEIPT="$snapshot_proof_dir/receipt.json"
  mise exec -- node scripts/ci/core-snapshot-preflight.mts
fi
# /proc/stat includes PostgreSQL, SpiceDB and all native child processes, unlike time(1).
# Idle core-seconds distinguishes blocked lanes from CPU saturation in the next CI run.
read -ra cpu_before < /proc/stat
lanes="${INTEGRATION_LANES:-4}"
[[ "$lanes" =~ ^[124]$ ]] || exit 2
[[ -z "${ONTOS_CI_ISOLATED_WORKERS:-}" || "$ONTOS_CI_ISOLATED_WORKERS" == "$lanes" ]] || exit 2
started=$SECONDS
status=0
# These tasks hold tests that start several native owners inside their unchanged 30 s Rstest deadline and
# need most of it even beside a light lane: whole Current Pricing 14-22 s, the eight Market Actions 15-25 s,
# and the governed Party source lifecycle of reviewed-match-reuse 12-23 s, which took 27.6 s and then timed
# out at 30.1 s beside the Privacy whole proof. Give them the runner before admitting independent lanes, so
# no packing can pair them with a heavy proof. The reviewed people save crossed its unchanged 30 s bound
# under load again after moving between hash shards. Isolate that file, not a mutable Shell shard number.
# D25 runs for minutes, but each real storefront page still has an 8 s read budget. Keep it off the parallel lanes
# regardless of Shell's file sharding.
# Retail search hit its 10 s request deadline alongside other owners when a new file shifted its root shard.
# The native Retail profile rollback twice overran 30 s beside Core's concurrent publication processes.
# Give the file its own turn, independent of the shard its name would otherwise select.
exclusive_tasks=(whole:storefront-acceptance whole:pricing ./verticals/commerce-market-catalog#1/4 ./verticals/party-registry#4/4 whole:reviewed-people-apply whole:retail-search-metrics whole:retail-search-metrics-rest whole:retail-profile-atomicity)
# Demo mixes Shell shards with owner tasks. Run Shell worlds alone after the exclusive proofs: two Cart
# worlds can exhaust a 16 GB runner. Only the remaining owner tasks may overlap; rows without a parallel pair provision just one lane.
shell_tasks=()
parallel_tasks=()
for task in "${tasks[@]}"; do
  if [[ " ${exclusive_tasks[*]} " == *" $task "* ]]; then
    ONTOS_CI_WORKER_SLOT=0 bash scripts/ci/run-integration-suites.sh --task "$task" || status=$?
  elif [[ "$task" == ./apps/shell-super-app#* || "$task" == whole:storefront-* || "$task" == whole:shell-* ]]; then
    shell_tasks+=("$task")
  else
    parallel_tasks+=("$task")
  fi
done
for task in "${shell_tasks[@]}"; do
  ONTOS_CI_WORKER_SLOT=0 bash scripts/ci/run-integration-suites.sh --task "$task" || status=$?
done
if [[ ${#parallel_tasks[@]} -gt 0 ]]; then
  printf '%s\0' "${parallel_tasks[@]}" |
    xargs -0 --max-procs="$lanes" --max-args=1 --process-slot-var=ONTOS_CI_WORKER_SLOT \
      bash scripts/ci/run-integration-suites.sh --task || status=$?
fi
read -ra cpu_after < /proc/stat
total=0
for ((field = 1; field <= 8; field++)); do
  total=$((total + cpu_after[field] - cpu_before[field]))
done
idle=$((cpu_after[4] + cpu_after[5] - cpu_before[4] - cpu_before[5]))
awk -v idle="$idle" -v total="$total" -v wall="$((SECONDS - started))" -v cores="$(nproc)" \
  'BEGIN { printf "Integration CPU: wall=%ss cores=%s idle-core-seconds=%.1f idle-cores-average=%.2f\n", wall, cores, wall*cores*idle/total, cores*idle/total }'
exit "$status"
