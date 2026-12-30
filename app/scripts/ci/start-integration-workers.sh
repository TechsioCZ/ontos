#!/usr/bin/env bash
# Load the producer's images and start PostgreSQL during dependency installation. Only the SpiceDB
# containers need the workspace's TLS pair. Each phase starts and joins every lane before returning.
set -euo pipefail
umask 077

: "${RUNNER_TEMP:?}"
: "${POSTGRES_USER:?}"
: "${POSTGRES_PASSWORD:?}"
phase="${1:?expected postgres or spicedb}"
[[ "$phase" == postgres || "$phase" == spicedb ]]
: "${ONTOS_CI_ISOLATED_WORKERS:?}"
[[ "$ONTOS_CI_ISOLATED_WORKERS" =~ ^[124]$ ]]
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
if [[ "$phase" == postgres ]]; then
  zstd -dc "$INTEGRATION_DATABASE_ARCHIVE/images.tar.zst" | docker image load --quiet
else
  : "${SPICEDB_PRESHARED_KEY:?}"
fi
for id in "$postgres_image" "$spicedb_image"; do
  [[ "$(docker image inspect --format '{{.Id}}' "$id")" == "$id" ]]
done

start_worker() {
  local worker="$1" database="ontos-ci-db-$1" spice="ontos-ci-spicedb-$1"
  local -a probe
  if [[ "$phase" == postgres ]]; then
    # These allocations are discarded after the job; keep native WAL/fsync/commit
    # semantics, without paying the hosted runner disk latency for disposable pages.
    docker run --pull=never --detach --name "$database" --label ontos-ci-worker \
      --tmpfs /var/lib/postgresql:rw,size=2g \
      --env POSTGRES_USER --env POSTGRES_PASSWORD --env POSTGRES_DB=postgres \
      --publish "127.0.0.1:$((5540 + worker)):5432" "$postgres_image" >/dev/null
    # initdb's temporary server accepts Unix sockets. Only the final postmaster accepts TCP.
    probe=("$database" pg_isready --host 127.0.0.1 --username "$POSTGRES_USER" --dbname postgres)
  else
    # The engine restarts before every task and must bind its ports again, so they stay below 32768: from there up
    # Linux hands ports to outgoing connections, and one of those can hold the port when the engine comes back.
    docker run --pull=never --detach --name "$spice" --label ontos-ci-worker \
      --env "SPICEDB_GRPC_PRESHARED_KEY=$SPICEDB_PRESHARED_KEY" \
      --publish "127.0.0.1:$((15050 + worker)):50051" \
      --publish "127.0.0.1:$((18440 + worker)):8443" \
      --volume "$PWD/packages/core-runtime/spicedb/bootstrap.yaml:/bootstrap/bootstrap.yaml:ro" \
      --volume "$PWD/.spicedb-tls:/tls:ro" \
      "$spicedb_image" serve --datastore-engine=memory \
      --datastore-bootstrap-files=/bootstrap/bootstrap.yaml --http-enabled=true \
      --grpc-tls-cert-path=/tls/cert.pem --grpc-tls-key-path=/tls/key.pem \
      --http-tls-cert-path=/tls/cert.pem --http-tls-key-path=/tls/key.pem >/dev/null
    probe=("$spice" /usr/local/bin/grpc_health_probe -addr=localhost:50051 -tls -tls-ca-cert=/tls/cert.pem)
  fi
  for ((attempt = 0; attempt < 60; attempt++)); do
    if docker exec "${probe[@]}" >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  echo "::error::Integration worker $worker ($phase) did not become ready."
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
echo "$ONTOS_CI_ISOLATED_WORKERS isolated $phase workers accept connections."
