#!/usr/bin/env bash
# Restore all exact-run Node build shards. Retrying one shard must never discard completed siblings.
set -euo pipefail

output="${1:?output directory required}"
: "${GITHUB_RUN_ID:?GitHub Actions run ID required}"
: "${GITHUB_REPOSITORY:?GitHub repository required}"
if [[ ! "$GITHUB_RUN_ID" =~ ^[0-9]+$ || ! "$GITHUB_REPOSITORY" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]]; then
  echo 'An exact numeric GitHub run ID and repository are required.' >&2
  exit 1
fi
if [[ -e "$output" || -L "$output" ]]; then
  echo "Refusing pre-existing Node artifacts destination: $output" >&2
  exit 1
fi

stage="$(mktemp -d -- "$(dirname -- "$output")/.node-units.XXXXXXXX")"
trap 'rm -rf -- "$stage"' EXIT
export stage GITHUB_RUN_ID GITHUB_REPOSITORY

restore_shard() {
  set -euo pipefail
  local name="node-units-$1" attempt work archive status
  local -a files
  shopt -s nullglob dotglob
  for attempt in 1 2 3; do
    work="$(mktemp -d -- "$stage/.attempt-$1.XXXXXXXX")"
    archive="$work/units.tar.zst"
    status=0
    timeout --kill-after=5s 120s gh run download "$GITHUB_RUN_ID" --repo "$GITHUB_REPOSITORY" \
      --name "$name" --dir "$work" || status=$?
    if [[ "$status" == 0 ]]; then
      files=("$work"/*)
      if [[ ${#files[@]} == 1 && -f "$archive" && ! -L "$archive" && -s "$archive" ]] && zstd -qt -- "$archive"; then
        mv -T -- "$work" "$stage/$name"
        printf 'Restored exact-run %s.\n' "$name"
        return 0
      fi
      status=1
    fi
    rm -rf -- "$work"
    printf '::warning::Exact-run %s download attempt %s failed (status %s).\n' "$name" "$attempt" "$status" >&2
    if [[ "$attempt" == 3 ]]; then return 1; fi
    sleep "$((attempt * 2))"
  done
}
export -f restore_shard

# Match the producer's six node-artifact-build matrix shards. Three independently bounded lanes;
# no wildcard fallback, cross-run cache, partial success or changes to the topology checks after unpack.
# Start the largest uploads first (run 52603479842: 308 MB for shard 5, 115 MB for shard 1).
printf '%s\n' 5 2 4 3 6 1 | xargs -P 3 -n 1 bash -c 'restore_shard "$1"' _
mv -T -- "$stage" "$output"
