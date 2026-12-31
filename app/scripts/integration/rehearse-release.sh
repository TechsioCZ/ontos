#!/usr/bin/env bash
# Run from app/ with mise exec -- bash scripts/integration/rehearse-release.sh
set -euo pipefail
umask 077
old=51854f999c6edfa9769bfc5289ea25f6e0021e3e
export REHEARSAL_ROOT=$(mktemp -d /tmp/ontos-release.XXXXXXXX)
export REHEARSAL_NEW=$PWD REHEARSAL_REVISION=$(git rev-parse HEAD) APP_ENV_PATH=/dev/null
export ONTOS_TEST_DB_CONTAINER=release-db-${REHEARSAL_ROOT##*.}
spice=release-spice-${REHEARSAL_ROOT##*.}
contract=apps/shell-super-app/dist/public/.well-known/ontos-shell-runtime.json
created_contract=false
cleanup() {
  docker rm -f "$ONTOS_TEST_DB_CONTAINER" "$spice" >/dev/null 2>&1 || true
  if [[ $created_contract == true ]] && cmp -s "$contract" "$REHEARSAL_ROOT/new-contract"; then rm -f "$contract"; fi
  rm -rf "$REHEARSAL_ROOT"
}
trap cleanup EXIT
export POSTGRES_DB=ontos_ci POSTGRES_USER=ontos_ci_admin POSTGRES_PASSWORD=$(openssl rand -hex 18)
export ONTOS_RUNTIME_DB_PASSWORD=$(openssl rand -hex 18) SPICEDB_PRESHARED_KEY=$(openssl rand -hex 18)
export BETTER_AUTH_SECRET=$(openssl rand -hex 32) BETTER_AUTH_URL=http://localhost:3020 ONTOS_GATEWAY_ISSUER=http://localhost:3020
export BETTER_AUTH_TRUSTED_ORIGINS=http://localhost:3020,http://127.0.0.1:3020
docker run -d --pull=never --name "$ONTOS_TEST_DB_CONTAINER" -e POSTGRES_DB -e POSTGRES_USER -e POSTGRES_PASSWORD -p 127.0.0.1::5432 postgres:18 >/dev/null
node scripts/local-spicedb-tls.mts
export SPICEDB_CA_CERT=$(cat .spicedb-tls/cert.pem)
SPICEDB_GRPC_PRESHARED_KEY=$SPICEDB_PRESHARED_KEY docker run -d --pull=never --name "$spice" -e SPICEDB_GRPC_PRESHARED_KEY -p 127.0.0.1::50051 \
  -v "$PWD/packages/core-runtime/spicedb/bootstrap.yaml:/bootstrap.yaml:ro" -v "$PWD/.spicedb-tls:/tls:ro" \
  authzed/spicedb:v1.57.0 serve --datastore-engine=memory --datastore-bootstrap-files=/bootstrap.yaml --grpc-tls-cert-path=/tls/cert.pem --grpc-tls-key-path=/tls/key.pem >/dev/null
export SPICEDB_ENDPOINT=localhost:$(docker port "$spice" 50051/tcp | cut -d: -f2)
export POSTGRES_PORT=$(docker port "$ONTOS_TEST_DB_CONTAINER" 5432/tcp | cut -d: -f2)
endpoint=localhost:$POSTGRES_PORT/$POSTGRES_DB
export DATABASE_ADMIN_URL=postgresql://$POSTGRES_USER:$POSTGRES_PASSWORD@$endpoint
export DATABASE_URL=postgresql://ontos_runtime:$ONTOS_RUNTIME_DB_PASSWORD@$endpoint
for role in assortment_runtime assortment_worker party_registry_runtime party_registry_worker shell_gateway_issuer; do
  name=$(echo "${role%_runtime}" | tr '[:lower:]' '[:upper:]')
  export "${name}_DATABASE_URL=postgresql://$role:$(openssl rand -hex 18)@$endpoint"
done
export ONTOS_LEGACY_COMPLETION_EVIDENCE_DIRECTORY=$REHEARSAL_ROOT/evidence
git archive "$old" -- . | tar -xf - -C "$REHEARSAL_ROOT"
export REHEARSAL_OLD=$REHEARSAL_ROOT
(
  cd "$REHEARSAL_OLD"
  export ULTRAMODERN_SOURCE_REVISION=$old
  git init -q
  pnpm install --frozen-lockfile
  node scripts/generate-ontos-shell-runtime-contract.mts --shell-directory apps/shell-super-app --target dist
  DATABASE_LOGIN_ROLE_POLICY=initialize-local pnpm db:bootstrap-runtime-role
  pnpm db:migrate
)
fixture=packages/core-runtime/src/testing/isolated-native-database.ts
cp "$fixture" "$REHEARSAL_OLD/$fixture"
cp scripts/integration/support/rehearsal-*.mts "$REHEARSAL_OLD/scripts/integration/support/"
export ULTRAMODERN_SOURCE_REVISION=$REHEARSAL_REVISION
if [[ ! -e $contract ]]; then
  node scripts/generate-ontos-shell-runtime-contract.mts --shell-directory apps/shell-super-app --target dist
  cp "$contract" "$REHEARSAL_ROOT/new-contract"
  created_contract=true
fi
cp verticals/payment/tests/support/psp-conformance-provider.fixture.ts "$REHEARSAL_OLD/verticals/payment/tests/support/"
python3 scripts/integration/rehearse-providers.py
pnpm exec rstest run --project benchmarks scripts/integration/release-rehearsal.spec.mts "$@"
