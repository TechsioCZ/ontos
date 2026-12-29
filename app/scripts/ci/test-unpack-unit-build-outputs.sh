#!/usr/bin/env bash
# Exercise the real zstd, tar and publication of a downloaded Node build set.
set -euo pipefail

subject="$(cd "$(dirname "$0")/.." && pwd)/unpack-unit-build-outputs.sh"
scratch="$(mktemp -d)"
trap 'rm -rf -- "$scratch"' EXIT

# Use an isolated app: no build, install or writes to the actual workspace. Every successful shard contains
# both output trees, including a real deploy-style package alias and a file with spaces in its name.
app="$scratch/test app"
mkdir -p "$app/scripts" "$app/topology"
unpack="$app/scripts/unpack-unit-build-outputs.sh"
cp "$subject" "$unpack"
cat >"$app/topology/reference-topology.json" <<'JSON'
{"shell":{"path":"apps/shell"},"verticals":[{"path":"verticals/a"},{"path":"verticals/b"},
{"path":"verticals/c"},{"path":"verticals/d"}],"storefrontApplications":[{"path":"apps/store"}]}
JSON
units=(apps/shell verticals/a verticals/b verticals/c verticals/d apps/store)
archives="$scratch/restored"
mkdir -p "$archives"/node-units-{1..6}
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
mv "$archives/node-units-6" "$scratch/absent"
refuse apps/shell
mv "$scratch/absent" "$archives/node-units-6"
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
