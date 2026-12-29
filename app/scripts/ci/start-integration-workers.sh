#!/usr/bin/env bash
# Run from app/. Starts each integration worker's own empty PostgreSQL cluster and SpiceDB datastore and
# waits until both accept connections; restore-integration-workers.sh then loads this run's migrated
# and verified database archive into every cluster. Both images come from that same archive.
# Separate clusters, not merely separate databases: bootstrap proofs and role-boundary
# tests issue ALTER ROLE, which is cluster-global. SpiceDB has a separate datastore too.
set -euo pipefail
umask 077

: "${RUNNER_TEMP:?}"
: "${POSTGRES_USER:?}"
: "${POSTGRES_PASSWORD:?}"
: "${SPICEDB_PRESHARED_KEY:?}"
: "${ONTOS_CI_ISOLATED_WORKERS:?}"
[[ "$ONTOS_CI_ISOLATED_WORKERS" == 2 || "$ONTOS_CI_ISOLATED_WORKERS" == 4 ]]
[[ "$POSTGRES_USER" =~ ^[a-z_][a-z0-9_]*$ ]]

manifest="${INTEGRATION_DATABASE_ARCHIVE:?}/manifest.json"
services="$(docker compose config --format json | jq -ec '.services | map_values(.image)')"
jq -e --argjson services "$services" '.services == $services' "$manifest" >/dev/null || {
  echo '::error::Service images differ from the Compose pins used to migrate the database.'
  exit 1
}
postgres_image="$(jq -er '.postgres' "$manifest")"
spicedb_image="$(jq -er '.spicedb' "$manifest")"
[[ "$postgres_image" =~ ^sha256:[0-9a-f]{64}$ && "$spicedb_image" =~ ^sha256:[0-9a-f]{64}$ ]]
zstd -dc "$INTEGRATION_DATABASE_ARCHIVE/images.tar.zst" | docker image load --quiet
for id in "$postgres_image" "$spicedb_image"; do
  [[ "$(docker image inspect --format '{{.Id}}' "$id")" == "$id" ]]
done

start_worker() {
  local worker="$1" database="ontos-ci-db-$1" spice="ontos-ci-spicedb-$1"
  local postgres_pid status=0
  # Launch both containers together, then require both starts before checking readiness.
  # These allocations are discarded after the job; keep native WAL/fsync/commit
  # semantics, without paying the hosted runner disk latency for disposable pages.
  docker run --pull=never --detach --name "$database" --label ontos-ci-worker \
    --tmpfs /var/lib/postgresql:rw,size=2g \
    --env POSTGRES_USER --env POSTGRES_PASSWORD --env POSTGRES_DB=postgres \
    --publish "127.0.0.1:$((5540 + worker)):5432" "$postgres_image" >/dev/null &
  postgres_pid=$!
  docker run --pull=never --detach --name "$spice" --label ontos-ci-worker \
    --env "SPICEDB_GRPC_PRESHARED_KEY=$SPICEDB_PRESHARED_KEY" \
    --publish "127.0.0.1:$((55050 + worker)):50051" \
    --publish "127.0.0.1:$((58440 + worker)):8443" \
    --volume "$PWD/packages/core-runtime/spicedb/bootstrap.yaml:/bootstrap/bootstrap.yaml:ro" \
    --volume "$PWD/.spicedb-tls:/tls:ro" \
    "$spicedb_image" serve --datastore-engine=memory \
    --datastore-bootstrap-files=/bootstrap/bootstrap.yaml --http-enabled=true \
    --grpc-tls-cert-path=/tls/cert.pem --grpc-tls-key-path=/tls/key.pem \
    --http-tls-cert-path=/tls/cert.pem --http-tls-key-path=/tls/key.pem >/dev/null || status=$?
  wait "$postgres_pid" || status=$?
  if ((status != 0)); then return "$status"; fi

  for ((attempt = 0; attempt < 60; attempt++)); do
    # initdb's temporary server accepts Unix sockets before shutting down. Only
    # the final postmaster accepts TCP; restoring into the temporary one races its restart.
    if docker exec "$database" pg_isready --host 127.0.0.1 --username "$POSTGRES_USER" --dbname postgres >/dev/null 2>&1 \
      && docker exec "$spice" /usr/local/bin/grpc_health_probe -addr=localhost:50051 \
        -tls -tls-ca-cert=/tls/cert.pem >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  echo "::error::Integration worker $worker did not become ready."
  return 1
}

pids=()
for ((worker = 1; worker <= ONTOS_CI_ISOLATED_WORKERS; worker++)); do
  start_worker "$worker" &
  pids+=("$!")
done
failed=0
for pid in "${pids[@]}"; do
  wait "$pid" || failed=1
done
[[ "$failed" == 0 ]]
echo "$ONTOS_CI_ISOLATED_WORKERS empty PostgreSQL clusters and SpiceDB datastores accept connections."
