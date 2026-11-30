#!/usr/bin/env bash
# Run from app/. The D23 Content acceptance (#1462) of one integration lane: the composed suite over the built
# Content and Privacy servers, the Shell's production runtime in its fixture process, PostgreSQL, SpiceDB and Core's
# Outbox worker entry. Needs the lane's PostgreSQL and SpiceDB and this commit's built Content, Privacy, Shell and
# Privacy-required owner artifacts.
# It ends by writing the evidence record from the report of this very run, also when a case failed.
set -euo pipefail

: "${CONTENT_ACCEPTANCE_EVIDENCE_DIR:?}"
: "${SPICEDB_ENDPOINT:?}"
: "${DATABASE_ADMIN_URL:?}"

rm -rf "$CONTENT_ACCEPTANCE_EVIDENCE_DIR/runs" "$CONTENT_ACCEPTANCE_EVIDENCE_DIR/exchanges" \
  "$CONTENT_ACCEPTANCE_EVIDENCE_DIR/content-acceptance-evidence.json"
mkdir -p "$CONTENT_ACCEPTANCE_EVIDENCE_DIR/runs"
CONTENT_ACCEPTANCE_EVIDENCE_DIR="$(cd "$CONTENT_ACCEPTANCE_EVIDENCE_DIR" && pwd)"
export CONTENT_ACCEPTANCE_EVIDENCE_DIR
runs="$CONTENT_ACCEPTANCE_EVIDENCE_DIR/runs"

# Reserving a Media Asset needs a configured object store. This one is never contacted: no case sends it a byte,
# and the Core Media proof, not this one, runs against an emulator.
export CORE_MEDIA_S3_ENDPOINT=http://127.0.0.1:9
export CORE_MEDIA_S3_BUCKET=d23-acceptance-unused
export CORE_MEDIA_S3_REGION=us-east-1
export CORE_MEDIA_S3_ADDRESSING_STYLE=path
export CORE_MEDIA_S3_CONDITIONAL_CREATE=supported
export CORE_MEDIA_S3_ACCESS_KEY_ID=unused
export CORE_MEDIA_S3_SECRET_ACCESS_KEY=unused

suite=scripts/integration/content-acceptance.test.mts
# The run is declared before it starts: a run that never reports stays NOT VERIFIED in the record.
printf '%s\n' "$suite" >"$runs/composed.files"
echo '{}' >"$runs/composed.settings.json"

status=0
ONTOS_RSTEST_JSON_REPORT="$runs/composed.report.json" \
  mise exec -- pnpm exec rstest --project integration "$suite" --pool.maxWorkers 1 || status=1

# Fails on a failed, skipped or unreported case, whatever Rstest itself exited with.
CONTENT_ACCEPTANCE_NODE_VERSION="$(mise exec -- node --version)" \
  mise exec -- node scripts/ci/content-acceptance-evidence.mts --commit "$(git rev-parse HEAD)" \
  --runs "$runs" --output "$CONTENT_ACCEPTANCE_EVIDENCE_DIR/content-acceptance-evidence.json" || status=1
exit "$status"
