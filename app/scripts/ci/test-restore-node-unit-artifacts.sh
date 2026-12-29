#!/usr/bin/env bash
# Exercise real Bash/xargs/timeout/zstd/tar, with only the network and retry waits replaced.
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
if [[ "$name" == node-units-3 && "$calls" -eq 1 ]]; then
  printf 'partial\n' >"$dest/units.tar.zst"
  exit 124
fi
if [[ "$name" == node-units-5 && "$calls" -eq 1 ]]; then
  printf 'not zstd\n' >"$dest/units.tar.zst"
  exit 0
fi
if [[ "${MISSING_SHARD:-}" == "$name" ]]; then exit 0; fi
if [[ "$name" == node-units-6 && "$calls" -eq 1 ]]; then touch "$dest/.unexpected"; fi
printf '%s\n' "$name" | zstd -qo "$dest/units.tar.zst"
STUB
printf '#!/bin/sh\nexit 0\n' >"$tools/sleep"
chmod +x "$tools/gh" "$tools/sleep"

bash "$subject" "$scratch/restored" >"$scratch/recovered.log" 2>&1
for shard in 1 2 3 4 5 6; do
  name="node-units-$shard"
  [[ "$(zstd -dc -- "$scratch/restored/$name/units.tar.zst")" == "$name" ]]
  case "$shard" in 3|5|6) count=2 ;; *) count=1 ;; esac
  [[ "$(wc -l <"$logs/$name")" -eq "$count" ]]
  [[ "$(sort -u "$logs/$name" | wc -l)" -eq "$count" ]]
done
grep -q 'node-units-3 download attempt 1 failed (status 124)' "$scratch/recovered.log"
grep -q 'node-units-5 download attempt 1 failed (status 1)' "$scratch/recovered.log"

# A provider can report success without a file. No incomplete set may be published or unpacked.
rm -f -- "${logs:?}/"*
if MISSING_SHARD=node-units-4 bash "$subject" "$scratch/refused" >"$scratch/refused.log" 2>&1; then
  echo 'Missing a required shard must fail' >&2
  exit 1
fi
[[ ! -e "$scratch/refused" && "$(wc -l <"$logs/node-units-4")" -eq 3 ]]
[[ -z "$(find "$scratch" -maxdepth 1 -name '.node-units.*')" ]]

# A previous set is not a cache key; refuse it without any network calls.
rm -f -- "${logs:?}/"*
if bash "$subject" "$scratch/restored" >"$scratch/stale.log" 2>&1; then
  echo 'A pre-existing destination must fail' >&2
  exit 1
fi
[[ -z "$(ls -A "$logs")" ]]
echo 'Exact-run shards: retries are isolated; incomplete and pre-existing sets fail closed.'

# Use an isolated app: no build, install or writes to the actual workspace. Every successful shard contains
# both output trees, including a real deploy-style package alias and a file with spaces in its name.
app="$scratch/test app"
mkdir -p "$app/scripts" "$app/topology"
unpack="$app/scripts/unpack-unit-build-outputs.sh"
cp "$(dirname "$subject")/../unpack-unit-build-outputs.sh" "$unpack"
cat >"$app/topology/reference-topology.json" <<'JSON'
{"shell":{"path":"apps/shell"},"verticals":[{"path":"verticals/a"},{"path":"verticals/b"},
{"path":"verticals/c"},{"path":"verticals/d"}],"storefrontApplications":[{"path":"apps/store"}]}
JSON
units=(apps/shell verticals/a verticals/b verticals/c verticals/d apps/store)
archives="$scratch/restored"
pack() {
  tar -cf - -C "$scratch/producer" "$@" | zstd -qfo "$archive"
}
for index in "${!units[@]}"; do
  unit="${units[$index]}"
  archive="$archives/node-units-$((index + 1))/units.tar.zst"
  mkdir -p "$app/$unit" "$scratch/producer/$unit/"{.output/node_modules,dist}
  echo "$unit" >"$scratch/producer/$unit/.output/node_modules/real entry"
  ln -s 'real entry' "$scratch/producer/$unit/.output/node_modules/alias"
  echo "$unit" >"$scratch/producer/$unit/dist/build"
  # A fresh module build also writes ignored reports. A kept unit has none, so only a rebuild exercises them.
  mkdir -p "$scratch/producer/$unit/.codex/reports"
  echo "$unit" >"$scratch/producer/$unit/.codex/reports/build"
  pack "$unit/.output" "$unit/dist" "$unit/.codex"
done
refuse() {
  if bash "$unpack" "$archives" .output "$@" >"$scratch/unpack.log" 2>&1; then
    echo 'Invalid archive set was published' >&2
    exit 1
  fi
  [[ -z "$(find "$app" \( -name dist -o -name .output -o -name .codex -o -name '.node-unpack.*' \))" ]]
}

# The last unit is a storefront: missing it, duplicating a sibling or failing late in decompression must
# not leave even the first unit in the app. A link escaping the staged output must not become live either.
archive="$archives/node-units-6/units.tar.zst"
mv "$archive" "$scratch/good"
refuse apps/shell
pack apps/store/dist
refuse
pack verticals/a/.output
refuse apps/shell
mkdir -p "$scratch/producer/apps/store/node_modules"
pack apps/store/.output apps/store/node_modules
refuse
[[ ! -e "$app/apps/store/node_modules" ]]
# A directory the checkout already has is never merged into, whatever its name.
mkdir -p "$scratch/producer/apps/store/shared" "$app/apps/store/shared"
echo source >"$app/apps/store/shared/kept"
pack apps/store/.output apps/store/shared
refuse
[[ "$(ls "$app/apps/store/shared")" == kept ]]
ln -s ../../dist/build "$scratch/producer/apps/store/.output/node_modules/outside"
pack apps/store/.output apps/store/dist
refuse
cp "$scratch/good" "$archive"
printf 'damaged frame' >>"$archive"
refuse
cp "$scratch/good" "$archive"
refuse verticals/typo
mkdir "$app/apps/store/.output"
echo stale >"$app/apps/store/.output/old"
if bash "$unpack" "$archives" .output >"$scratch/stale-unpack.log" 2>&1; then exit 1; fi
[[ ! -e "$app/apps/shell/dist" && "$(cat "$app/apps/store/.output/old")" == stale ]]
rm -rf -- "$app/apps/store/.output"

bash "$unpack" "$archives" .output
for unit in "${units[@]}"; do
  [[ "$(cat "$app/$unit/dist/build")" == "$unit" ]]
  [[ "$(cat "$app/$unit/.codex/reports/build")" == "$unit" ]]
  [[ -L "$app/$unit/.output/node_modules/alias" && "$(cat "$app/$unit/.output/node_modules/alias")" == "$unit" ]]
done
echo 'All six shards publish together; invalid, stale, overlapping and incomplete outputs fail closed.'
