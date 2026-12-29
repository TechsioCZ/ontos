#!/usr/bin/env bash
# A lane owns its cluster and its engine; a task owns its database and its relations. Never carry a
# previous package's durable work or composition authority into the next package.
set -euo pipefail
worker="${1:?worker slot}"
[[ "$worker" =~ ^[1-4]$ ]]
: "${POSTGRES_USER:?}"
: "${POSTGRES_DB:?}"
[[ "$POSTGRES_DB" =~ ^[a-z_][a-z0-9_]*$ ]]

# The engine keeps its relations in memory only, so a restart empties it back to its bootstrap file. Without it
# every task pays for the relations of all the tasks before it: a case that takes 13 s on an empty engine took
# 44 s on one that two hours of suites had grown to 5 GB. It holds nothing worth a graceful stop.
# Send one signal only. "-t 0" sends SIGTERM and then SIGKILL at once; when SIGKILL finds the process already gone,
# Docker 28 (killWithSignal) starts a 10 s + 2 s cleanup that can mark the restarted, live engine as exited.
engine="ontos-ci-spicedb-$worker"
docker restart --signal KILL "$engine" >/dev/null &
restart_pid=$!

# Rebuild the database while Docker replaces the engine. A failed reset must still reap the restart.
status=0
container="ontos-ci-db-$worker"
docker exec -i "$container" psql -U "$POSTGRES_USER" -d postgres -v ON_ERROR_STOP=1 \
  -v target="$POSTGRES_DB" -v baseline="${POSTGRES_DB}_baseline" <<'SQL' || status=$?
DROP DATABASE IF EXISTS :"target" WITH (FORCE);
CREATE DATABASE :"target" TEMPLATE :"baseline";
-- CREATE DATABASE copies contents, but not database-level ACLs.
REVOKE ALL ON DATABASE :"target" FROM PUBLIC;
SELECT format('GRANT %s ON DATABASE %I TO %s%s',
  acl.privilege_type,
  :'target',
  CASE WHEN acl.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(role.rolname) END,
  CASE WHEN acl.is_grantable THEN ' WITH GRANT OPTION' ELSE '' END)
FROM pg_database d
CROSS JOIN LATERAL aclexplode(coalesce(d.datacl, acldefault('d', d.datdba))) acl
LEFT JOIN pg_roles role ON role.oid = acl.grantee
WHERE d.datname = :'baseline'
\gexec
SQL
wait "$restart_pid" || status=$?
if ((status != 0)); then exit "$status"; fi

for ((attempt = 0; attempt < 60; attempt++)); do
  if docker exec "$engine" /usr/local/bin/grpc_health_probe -addr=localhost:50051 \
    -tls -tls-ca-cert=/tls/cert.pem >/dev/null 2>&1; then
    exit 0
  fi
  sleep 0.5
done
echo "::error::The SpiceDB datastore of integration worker $worker did not come back empty."
exit 1
