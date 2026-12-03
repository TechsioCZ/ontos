#!/usr/bin/env bash
# Same-run transfers only. Each attempt gets a fresh directory, so a failed
# download can never supply half an archive to the unpacker or a later retry.
set -euo pipefail
: "${GITHUB_RUN_ID:?GITHUB_RUN_ID is required}"
: "${GITHUB_REPOSITORY:?GITHUB_REPOSITORY is required}"
: "${RUNNER_TEMP:?RUNNER_TEMP is required}"
pattern="${1:?artifact pattern is required}"
destination="${2:?destination is required}"
selection="${3:---pattern}"
case "$selection" in --pattern|--name) ;; *) echo 'Expected --pattern or --name' >&2; exit 2 ;; esac
[[ ! -e "$destination" ]] || { echo "Artifact destination already exists: $destination" >&2; exit 1; }
parent="$(dirname "$destination")"
mkdir -p "$parent"
work="$(mktemp -d "$parent/artifact-transfer.XXXXXX")"
cleanup() {
  # Only this invocation's mktemp directory is disposable.
  [[ "$work" == "$parent"/artifact-transfer.* && -d "$work" ]] || return
  rm -rf -- "$work"
}
trap cleanup EXIT
for attempt in 1 2 3; do
  mkdir "$work/attempt-$attempt"
  if gh run download "$GITHUB_RUN_ID" --repo "$GITHUB_REPOSITORY" "$selection" "$pattern" --dir "$work/attempt-$attempt"; then
    mv "$work/attempt-$attempt" "$destination"
    exit 0
  fi
  echo "::warning::Artifact transfer $attempt/3 failed for run $GITHUB_RUN_ID ($pattern). No partial outputs will be consumed."
  if [[ "$attempt" != 3 ]]; then sleep "$((attempt * 10))"; fi
done
echo '::error::Same-run artifact transfer exhausted retries. Check GitHub artifact availability and account egress limits; no test verdict was produced.' >&2
exit 1
