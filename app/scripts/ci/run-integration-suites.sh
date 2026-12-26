#!/usr/bin/env bash
# Runner-local lanes, each owning one whole cluster and one SpiceDB datastore.
# Package processes keep their own working directory and Rstest configuration.
set -euo pipefail

if [[ "${1:-}" == --task ]]; then
  task="${2:?}"
  [[ "${ONTOS_CI_WORKER_SLOT:?}" =~ ^[0-3]$ ]] || exit 2
  export ONTOS_CI_WORKER_SLOT="$((ONTOS_CI_WORKER_SLOT + 1))"
  if [[ -n "${ONTOS_CI_ISOLATED_WORKERS:-}" ]]; then
    bash scripts/ci/reset-integration-database.sh "$ONTOS_CI_WORKER_SLOT"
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

if [[ "${1:-}" == --execute ]]; then
  task="${2:?}"
  case "$task" in
    whole:party-worker)
      exec mise exec -- pnpm --filter ./verticals/party-registry run test:integration:worker-cycle --pool.maxWorkers 1 ;;
    whole:migrations)
      exec mise exec -- pnpm exec rstest --project integration \
        scripts/integration/scoped-owner-migrations.test.mts --pool.maxWorkers 1 ;;
    whole:organization)
      exec mise exec -- pnpm exec rstest --project integration \
        scripts/integration/organization-source-customer-owner-conformance.test.mts --pool.maxWorkers 1 ;;
    whole:organization-identity)
      exec mise exec -- pnpm exec rstest --project integration \
        scripts/integration/organization-source-customer-identity-conformance.test.mts --pool.maxWorkers 1 ;;
    whole:customer-readback)
      exec mise exec -- pnpm exec rstest --project integration \
        scripts/integration/symmy-c14-customer-owner-conformance.test.mts --pool.maxWorkers 1 ;;
    whole:customer-roundtrip)
      exec mise exec -- pnpm exec rstest --project integration \
        scripts/integration/symmy-c14-customer-roundtrip-conformance.test.mts --pool.maxWorkers 1 ;;
    whole:storefront-acceptance)
      exec mise exec -- pnpm --filter ./apps/shell-super-app run test:integration \
        tests/integration/storefront-e0-acceptance.test.ts --pool.maxWorkers 1 ;;
    whole:storefront-sitemap)
      exec mise exec -- pnpm --filter ./apps/shell-super-app run test:integration \
        tests/integration/channel-publication-sitemap.test.ts --pool.maxWorkers 1 ;;
    whole:storefront-price-markets|whole:storefront-price-availability|whole:storefront-price-outcomes)
      # Nine independent worlds took 16 minutes in a single file. Partition by suite, not by
      # individual case names; the last partition also runs any future ungrouped cases.
      case "$task" in
        whole:storefront-price-markets) pattern='^[^>]+ > Market selection > ' ;;
        whole:storefront-price-availability) pattern='^[^>]+ > Guest and unavailable prices > ' ;;
        whole:storefront-price-outcomes) pattern='^(?![^>]+ > (Market selection|Guest and unavailable prices) > )' ;;
      esac
      exec mise exec -- pnpm --filter ./apps/shell-super-app run test:integration \
        tests/integration/commerce-storefront-price.test.ts --pool.maxWorkers 1 -t "$pattern" ;;
    whole:core-media)
      exec bash scripts/ci/run-core-media-proof.sh ;;
    whole:content-acceptance)
      exec bash scripts/ci/run-content-acceptance.sh ;;
    whole:pricing-routes)
      exec mise exec -- pnpm exec rstest --project integration \
        scripts/integration/symmy-c14-pricing-routes-conformance.test.mts --pool.maxWorkers 1 ;;
    whole:privacy)
      exec mise exec -- pnpm --filter ./verticals/privacy run test:integration \
        tests/integration/privacy-composition-drain.test.ts --pool.maxWorkers 1 \
        -t '^(?!Privacy message-bound completion recovery)' ;;
    whole:privacy-recovery)
      exec mise exec -- pnpm --filter ./verticals/privacy run test:integration \
        tests/integration/privacy-composition-drain.test.ts --pool.maxWorkers 1 \
        -t '^Privacy message-bound completion recovery' ;;
    whole:pricing)
      exec mise exec -- pnpm --filter ./verticals/pricing run test:integration \
        tests/integration/market-revision-whole-current-pricing-postgres.test.ts --pool.maxWorkers 1 ;;
    whole:preproposal-basis)
      exec timeout --kill-after=3s 20m mise exec -- pnpm --filter @app/commerce-customer-context run test:integration:native-preproposal -t 'produces an exact preproposal basis' ;;
    whole:preproposal-approval)
      exec timeout --kill-after=3s 20m mise exec -- pnpm --filter @app/commerce-customer-context run test:integration:native-preproposal -t 'submits and approves' ;;
  esac
  if [[ "$task" =~ ^root:scripts/integration/([a-zA-Z0-9_.-]+/)*[a-zA-Z0-9_.-]+\.test\.mts$ ]]; then
    exec mise exec -- pnpm exec rstest --project integration --pool.maxWorkers 1 --include "${task#root:}"
  fi
  if [[ "$task" == ./verticals/party-registry#* ]]; then
    exec mise exec -- pnpm --filter ./verticals/party-registry run test:integration:shared --pool.maxWorkers 1 --shard "${task##*#}"
  fi
  if [[ "$task" == *#* ]]; then
    # whole:core-media runs these against a real object store; a shard without one would only skip them.
    if [[ "${task%#*}" == ./apps/shell-super-app ]]; then
      exec mise exec -- pnpm --filter ./apps/shell-super-app run test:integration --pool.maxWorkers 1 \
        --shard "${task##*#}" --exclude 'tests/integration/core-media-e2e-*.test.ts' \
        --exclude tests/integration/storefront-e0-acceptance.test.ts \
        --exclude tests/integration/commerce-storefront-price.test.ts \
        --exclude tests/integration/channel-publication-sitemap.test.ts
    fi
    if [[ "${task%#*}" == ./packages/core-runtime ]]; then
      exec mise exec -- pnpm --filter ./packages/core-runtime run test:integration --pool.maxWorkers 1 \
        --shard "${task##*#}" --exclude tests/integration/core-media-s3-storage.test.ts \
        --exclude tests/integration/core-media-recovery-s3.test.ts \
        --exclude tests/integration/core-media-upload-edge.test.ts \
        --exclude tests/integration/core-media-restore-verification-s3.test.ts \
        --exclude tests/integration/core-media-s3-erase.test.ts
    fi
    if [[ "${task%#*}" == ./verticals/privacy ]]; then
      exec mise exec -- pnpm --filter ./verticals/privacy run test:integration --pool.maxWorkers 1 \
        --shard "${task##*#}" --exclude tests/integration/privacy-composition-drain.test.ts
    fi
    if [[ "${task%#*}" == ./verticals/pricing ]]; then
      exec mise exec -- pnpm --filter ./verticals/pricing run test:integration --pool.maxWorkers 1 \
        --shard "${task##*#}" --exclude tests/integration/market-revision-whole-current-pricing-postgres.test.ts
    fi
    exec mise exec -- pnpm --filter "${task%#*}" run test:integration --pool.maxWorkers 1 --shard "${task##*#}"
  fi
  if [[ "$task" == ./verticals/pricing ]]; then
    exec mise exec -- pnpm --filter "$task" run test:integration --pool.maxWorkers 1 \
      --exclude tests/integration/market-revision-whole-current-pricing-postgres.test.ts
  fi
  exec mise exec -- pnpm --filter "$task" run test:integration --pool.maxWorkers 1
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
# /proc/stat includes PostgreSQL, SpiceDB and all native child processes, unlike time(1).
# Idle core-seconds distinguishes blocked lanes from CPU saturation in the next CI run.
read -ra cpu_before < /proc/stat
lanes="${INTEGRATION_LANES:-4}"
# One lane is for the rows of the Shell's shards: a composed Cart world holds about 6 GB, and two of them side by
# side left a 16 GB runner 1 GB, where SpiceDB calls timed out, pages never hydrated and one runner died.
[[ "$lanes" == 1 || "$lanes" == 2 || "$lanes" == 4 ]] || exit 2
started=$SECONDS
status=0
# These tasks hold tests that start several native owners inside their unchanged 30 s Rstest deadline and
# need most of it even beside a light lane: whole Current Pricing 14-22 s, the eight Market Actions 15-25 s,
# and the governed Party source lifecycle of reviewed-match-reuse 12-23 s, which took 27.6 s and then timed
# out at 30.1 s beside the Privacy whole proof. Give them the runner before admitting independent lanes, so
# no packing can pair them with a heavy proof. D25 runs for minutes, but each real storefront page
# still has an 8 s read budget. Keep it off the parallel lanes regardless of Shell's file sharding.
exclusive_tasks=(whole:storefront-acceptance whole:pricing ./verticals/commerce-market-catalog#1/4 ./verticals/party-registry#4/4)
parallel_tasks=()
for task in "${tasks[@]}"; do
  if [[ " ${exclusive_tasks[*]} " == *" $task "* ]]; then
    ONTOS_CI_WORKER_SLOT=0 bash scripts/ci/run-integration-suites.sh --task "$task" || status=$?
  else
    parallel_tasks+=("$task")
  fi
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
