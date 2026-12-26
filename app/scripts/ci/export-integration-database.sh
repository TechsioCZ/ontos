#!/usr/bin/env bash
# Publish only this run's fresh, migrated CI baseline, before any browser test starts.
set -euo pipefail
umask 077
: "${RUNNER_TEMP:?}"
: "${GITHUB_SHA:?}"
: "${POSTGRES_USER:?}"
: "${POSTGRES_DB:?}"
[[ "$POSTGRES_USER" =~ ^[a-z_][a-z0-9_]*$ ]]
[[ "$POSTGRES_DB" =~ ^[a-z_][a-z0-9_]*$ ]]
directory="$RUNNER_TEMP/integration-database"
mkdir -p "$directory"
# Never print this archive: roles and technical state are development-only but private inputs.
docker exec ontos-db pg_dumpall --username "$POSTGRES_USER" --roles-only \
  | sed "/^CREATE ROLE $POSTGRES_USER;$/d" >"$directory/roles.sql"
docker exec ontos-db pg_dump --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
  --format=custom >"$directory/database.dump"
docker exec -i ontos-db psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -At \
  <scripts/ci/integration-database-acl.sql >"$directory/database.acl"
# Save the immutable images, never the running containers or their writable layers. Docker save/load
# does not preserve RepoDigests across image stores, so bind each Compose pin to its local image ID.
services="$(docker compose config --format json | jq -ec '.services | map_values(.image)')"
image_id() {
  local ref id
  ref="$(jq -er --arg service "$1" '.[$service]' <<<"$services")"
  [[ "$ref" =~ @sha256:[0-9a-f]{64}$ ]] || return 1
  id="$(docker image inspect --format '{{.Id}}' "$ref")"
  [[ "$id" =~ ^sha256:[0-9a-f]{64}$ && "$id" == "$(docker container inspect --format '{{.Image}}' "$1")" ]] || return 1
  echo "$id"
}
postgres="$(image_id ontos-db)"
spicedb="$(image_id ontos-spicedb)"
docker image save "$postgres" "$spicedb" | zstd -1 -q >"$directory/images.tar.zst"
jq -n --arg revision "$GITHUB_SHA" --arg database "$POSTGRES_DB" --arg user "$POSTGRES_USER" \
  --argjson services "$services" --arg postgres "$postgres" --arg spicedb "$spicedb" \
  '{revision: $revision, database: $database, user: $user, services: $services, postgres: $postgres, spicedb: $spicedb}' >"$directory/manifest.json"
(
  cd "$directory"
  sha256sum roles.sql database.dump database.acl manifest.json images.tar.zst >checksums.sha256
)
