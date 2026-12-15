#!/usr/bin/env bash
# NUL paths throughout: each tracked name is literal and never split on whitespace.
set -euo pipefail
export LC_ALL=C GIT_LITERAL_PATHSPECS=1
cd "$(git rev-parse --show-toplevel)"
shard="${1:?lint shard (docs, proof, 1, 2, 3) is required}"
# An explicit proof row still checks global jobs through lint-files.sh.
if [[ "$shard" == proof ]]; then exit 0; fi
if [[ "$shard" == docs ]]; then
  [[ -s "${2:?the NUL-separated changed-path list is required}" ]] || { echo 'Docs paths must be non-empty.' >&2; exit 1; }
  while IFS= read -r -d '' file; do [[ "$file" == *.md ]] || { echo 'Docs paths must end in .md.' >&2; exit 1; }; done <"$2"
  [[ -z "$file" ]] || { echo 'Docs paths must be NUL-terminated.' >&2; exit 1; }
  while IFS= read -r -d '' file; do
    if [[ -f "$file" ]] && git ls-files --error-unmatch -- "$file" >/dev/null 2>&1; then
      printf '%s\0' "$file"
    fi
  done <"$2"
  exit 0
fi
case "$shard" in 1 | 2 | 3) ;; *) echo "Invalid lint shard: $shard" >&2; exit 1 ;; esac
# The three slices, in git ls-files byte order. Shared by stage and gates.
# Fill the packages tail with scripts through demo; keep finance-billing whole
# on shard 3 instead of starting another type-aware batch at the end of shard 2.
starts=(app/scripts/e app/verticals/finance-billing/)
current=1
git ls-files -z | while IFS= read -r -d '' file; do
  while ((current < 3)) && [[ ! "$file" < "${starts[current - 1]}" ]]; do
    current=$((current + 1))
  done
  if ((current == shard)); then printf '%s\0' "$file"; fi
done
