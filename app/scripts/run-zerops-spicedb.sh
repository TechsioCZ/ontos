#!/bin/sh

set -eu

# SpiceDB never receives an externally supplied URL string: the datastore URI is built from the
# structured host, port and password this service is configured with.
SPICEDB_DATASTORE_CONN_URI="$(sh "$(dirname "$0")/spicedb-datastore-uri.sh")"
export SPICEDB_DATASTORE_CONN_URI

# Both listeners serve TLS. The certificates are this service's secrets, which an operator creates:
# gRPC uses a self-signed certificate the runtimes pin through SPICEDB_CA_CERT (the shape
# `generateGrpcMaterial` in scripts/ops/spicedb-tls.mts produces); the HTTP gateway has its own pair.
for name in SPICEDB_GRPC_TLS_CERT SPICEDB_GRPC_TLS_KEY SPICEDB_HTTP_TLS_CERT SPICEDB_HTTP_TLS_KEY; do
  eval "value=\${$name:-}"
  if [ -z "$value" ]; then
    echo "$name is required" >&2
    exit 1
  fi
done

# The SpiceDB image runs as an unprivileged user, so the files must be readable by it. The
# directory stays unlistable; the keys are already in this service's environment.
tls_dir=/var/www/spicedb-tls
mkdir -p "$tls_dir"
chmod 0711 "$tls_dir"
printf '%s\n' "$SPICEDB_GRPC_TLS_CERT" > "$tls_dir/grpc-cert.pem"
printf '%s\n' "$SPICEDB_GRPC_TLS_KEY" > "$tls_dir/grpc-key.pem"
printf '%s\n' "$SPICEDB_HTTP_TLS_CERT" > "$tls_dir/http-cert.pem"
printf '%s\n' "$SPICEDB_HTTP_TLS_KEY" > "$tls_dir/http-key.pem"
chmod 0644 "$tls_dir"/*.pem

# A registry refuses an anonymous pull now and then (HTTP 429). Pull both images before they are needed, once more
# after a pause, so a refused pull cannot fail the start of the service.
pull_image() {
  docker pull --quiet "$1" > /dev/null || {
    sleep 8
    docker pull --quiet "$1" > /dev/null
  }
}
pull_image ghcr.io/authzed/spicedb:v1.57.0@sha256:a170d372c9f6b921bb6849064df6ca3566dd5b174882c1a2c4300c2ae1d60efd
pull_image public.ecr.aws/docker/library/postgres:18.6-alpine@sha256:10a5c69a83035ab5239f5620d708520e8b28f5aa1f2b20143e6024532edadfb5

docker run --rm --network=host \
  -e SPICEDB_DATASTORE_ENGINE \
  -e SPICEDB_DATASTORE_CONN_URI \
  ghcr.io/authzed/spicedb:v1.57.0@sha256:a170d372c9f6b921bb6849064df6ca3566dd5b174882c1a2c4300c2ae1d60efd datastore migrate head

schema_count="$(
  docker run --rm --network=host \
    -e SPICEDB_DATASTORE_CONN_URI \
    public.ecr.aws/docker/library/postgres:18.6-alpine@sha256:10a5c69a83035ab5239f5620d708520e8b28f5aa1f2b20143e6024532edadfb5 sh -c \
    'psql "$SPICEDB_DATASTORE_CONN_URI" --no-psqlrc --tuples-only --no-align --command "select count(*) from namespace_config"'
)"

bootstrap_mount=''
bootstrap_flag=''
if [ "$schema_count" = '0' ]; then
  bootstrap_mount='/var/www/app/packages/core-runtime/spicedb/stage-bootstrap.yaml:/bootstrap/stage-bootstrap.yaml:ro'
  bootstrap_flag='--datastore-bootstrap-files=/bootstrap/stage-bootstrap.yaml'
fi

# The health checks run grpc_health_probe inside this named container.
docker rm --force spicedb > /dev/null 2>&1 || true

# The datastore pool stays small (12 connections at most) so db18 keeps headroom for Hyperdrive and the
# outbox host; SpiceDB checks are cheap index lookups and never needed the 20 read + 10 write defaults.
exec docker run --rm --name spicedb --network=host \
  -e SPICEDB_DATASTORE_ENGINE \
  -e SPICEDB_DATASTORE_CONN_URI \
  -e SPICEDB_GRPC_PRESHARED_KEY \
  -v "$tls_dir:/tls:ro" \
  ${bootstrap_mount:+-v "$bootstrap_mount"} \
  ghcr.io/authzed/spicedb:v1.57.0@sha256:a170d372c9f6b921bb6849064df6ca3566dd5b174882c1a2c4300c2ae1d60efd serve \
  ${bootstrap_flag:+"$bootstrap_flag"} \
  --grpc-tls-cert-path=/tls/grpc-cert.pem \
  --grpc-tls-key-path=/tls/grpc-key.pem \
  --http-enabled \
  --http-tls-cert-path=/tls/http-cert.pem \
  --http-tls-key-path=/tls/http-key.pem \
  --datastore-conn-pool-read-max-open=8 \
  --datastore-conn-pool-read-min-open=2 \
  --datastore-conn-pool-write-max-open=4 \
  --datastore-conn-pool-write-min-open=1
