#!/usr/bin/env bash
# Exercise real Bash/xargs/timeout/zstd, with only the network and retry waits replaced.
set -euo pipefail

subject="$(cd "$(dirname "$0")" && pwd)/restore-node-unit-artifacts.sh"
scratch="$(mktemp -d)"
trap 'rm -rf -- "$scratch"' EXIT
tools="$scratch/tools"
mkdir "$tools"
export GITHUB_RUN_ID=50848740516 GITHUB_REPOSITORY=TechsioCZ/ontos
export logs="$scratch/calls"
export PATH="$tools:$PATH"
mkdir "$logs"

cat >"$tools/gh" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
[[ "$#" == 9 && "$1 $2 $3 $4 $5 $6 $8" == 'run download 50848740516 --repo TechsioCZ/ontos --name --dir' ]]
name="$7"
[[ "$name" =~ ^node-units-[1-6]$ ]]
dest="$9"
[[ -d "$dest" && -z "$(ls -A -- "$dest")" ]]
echo "$dest" >>"$logs/$name"
calls="$(wc -l <"$logs/$name")"
if [[ "$name" == node-units-3 && "$calls" == 1 ]]; then
  printf 'partial\n' >"$dest/units.tar.zst"
  exit 124
fi
if [[ "$name" == node-units-5 && "$calls" == 1 ]]; then
  printf 'not zstd\n' >"$dest/units.tar.zst"
  exit 0
fi
if [[ "${MISSING_SHARD:-}" == "$name" ]]; then exit 0; fi
printf '%s\n' "$name" | zstd -qo "$dest/units.tar.zst"
STUB
printf '#!/bin/sh\nexit 0\n' >"$tools/sleep"
chmod +x "$tools/gh" "$tools/sleep"

bash "$subject" "$scratch/restored" >"$scratch/recovered.log" 2>&1
for shard in 1 2 3 4 5 6; do
  name="node-units-$shard"
  [[ "$(zstd -dc -- "$scratch/restored/$name/units.tar.zst")" == "$name" ]]
  case "$shard" in 3|5) count=2 ;; *) count=1 ;; esac
  [[ "$(wc -l <"$logs/$name")" == "$count" ]]
  [[ "$(sort -u "$logs/$name" | wc -l)" == "$count" ]]
done
grep -q 'node-units-3 download attempt 1 failed (status 124)' "$scratch/recovered.log"
grep -q 'node-units-5 download attempt 1 failed (status 1)' "$scratch/recovered.log"

# A provider can report success without a file. No incomplete set may be published or unpacked.
rm -f -- "$logs/"*
if MISSING_SHARD=node-units-4 bash "$subject" "$scratch/refused" >"$scratch/refused.log" 2>&1; then
  echo 'Missing a required shard must fail' >&2
  exit 1
fi
[[ ! -e "$scratch/refused" && "$(wc -l <"$logs/node-units-4")" == 3 ]]
if find "$scratch" -maxdepth 1 -name '.node-units.*' | grep -q .; then exit 1; fi

# A previous set is not a cache key; refuse it without any network calls.
rm -f -- "$logs/"*
if bash "$subject" "$scratch/restored" >"$scratch/stale.log" 2>&1; then
  echo 'A pre-existing destination must fail' >&2
  exit 1
fi
[[ -z "$(ls -A "$logs")" ]]
echo 'Exact-run shards: retries are isolated; incomplete and pre-existing sets fail closed.'
