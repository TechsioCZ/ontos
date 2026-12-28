#!/usr/bin/env bash
set -euo pipefail

# Oxlint runs JS plugins on one thread. Keep each vertical's files together so its
# sources are linted by only one worker. Include hidden entries in the partition.
shopt -s dotglob
even=()
odd=()
index=0
for path in verticals/*; do
  if (( index % 2 == 0 )); then
    even+=("$path")
  else
    odd+=("$path")
  fi
  index=$((index + 1))
done

# Non-interactive Bash starts background commands with SIGINT ignored.
stop_workers() {
  local pid
  for pid in $(jobs -pr); do
    kill "$pid" 2>/dev/null || true
  done
  wait
}
trap 'stop_workers; exit 130' INT
trap 'stop_workers; exit 143' TERM

"$@" apps packages scripts akros-storefront n1-storefront tools/oxlint/effect-native/tests/*.test.mts &
workers=("$!")
"$@" "${even[@]}" &
workers+=("$!")
if (( index > 1 )); then
  "$@" "${odd[@]}" &
  workers+=("$!")
fi

# Finish reporting every group even if an earlier worker found a violation.
status=0
for pid in "${workers[@]}"; do
  wait "$pid" || status=$?
done
exit "$status"
