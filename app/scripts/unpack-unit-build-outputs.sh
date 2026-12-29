#!/usr/bin/env bash
# Usage: bash scripts/unpack-unit-build-outputs.sh <downloaded-artifacts-directory> <output-directory-name> [unit-path ...]
# Always unpack the complete shard set. With no unit arguments require every reference-topology unit, including
# storefronts. Named consumers may require fewer, but a typo, an old output or a duplicate unit cannot satisfy them.
set -euo pipefail

artifacts_directory="${1:?the downloaded artifacts directory is required}"
output_name="${2:?the output directory name of a built unit (for example .output) is required}"
shift 2
cd -P "$(dirname "$0")/.."

# Also check actions/download-artifact's wildcard result, which doesn't pass through the exact-run downloader.
shopt -s nullglob dotglob
shards=("$artifacts_directory"/*)
if [[ ${#shards[@]} != 6 || -L "$artifacts_directory" ]]; then
  echo "Expected six Node build shards under $artifacts_directory." >&2
  exit 1
fi
for shard in "${shards[@]}"; do
  archive="$shard/units.tar.zst"
  files=("$shard"/*)
  if [[ ! "${shard##*/}" =~ ^node-units-[1-6]$ || -L "$shard" || ${#files[@]} != 1 ||
    ! -f "$archive" || -L "$archive" || ! -s "$archive" ]]; then
    echo "Invalid Node build shard: $shard" >&2
    exit 1
  fi
done

# Two independent writers, not six: install and database setup share the runner. Stage on the checkout's
# filesystem so publication moves whole output trees without copying their contents or merging stale files.
stage="$(mktemp -d "$PWD/.node-unpack.XXXXXXXX")"
trap 'rm -rf -- "$stage"' EXIT
export stage artifacts_directory
unpack_shard() {
  set -euo pipefail
  local tree="$stage/$1" archive="$artifacts_directory/node-units-$1/units.tar.zst"
  mkdir "$tree"
  echo "Unpacking $archive"
  # Drain the decoder through the checksum, even past tar's end marker. Do not silently accept tar rewriting
  # absolute paths. The producer uses plain GNU tar; it has no extended attributes that require warnings.
  if ! zstd -qdc -- "$archive" | tar --extract --file=- --directory "$tree" --ignore-zeros \
    --no-same-owner --keep-old-files 2>"$tree.stderr" || [[ -s "$tree.stderr" ]]; then
    cat "$tree.stderr" >&2
    echo "Could not safely unpack $archive." >&2
    exit 1
  fi
  # Modern deploy writes relative package aliases. Check only links/special entries, not every file's bytes.
  find "$tree" ! -type d ! -type f -print0 >"$tree.links"
}
export -f unpack_shard
# As in restore-node-unit-artifacts.sh, start the largest archives first.
printf '%s\n' 5 2 4 3 6 1 | xargs -P 2 -n 1 bash -c 'unpack_shard "$1"' _

node - "$stage" "$output_name" "$@" <<'NODE'
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const [stage, output, ...required] = process.argv.slice(2);
const topology = require('./topology/reference-topology.json');
const units = new Set([topology.shell, ...topology.verticals, ...(topology.storefrontApplications ?? [])].map(u => u.path));
const groups = new Set([...units].map(unit => unit.split('/')[0]));
const outputs = new Set([
  output, '.output', 'dist', '.modern-js', '.modernjs', '.mf', '@mf-types', '.cache', '.dev-public', 'build', 'test-results',
]);
const seen = new Set();
const moves = new Map();
const directory = name => assert(fs.lstatSync(name).isDirectory(), `Expected a directory: ${name}`);
assert(/^[.\w-]+$/.test(output) && !['.', '..', '.git', 'node_modules', 'src'].includes(output), `Invalid output name: ${output}`);
for (const unit of required) {
  assert(units.has(unit), `Required unit ${unit} is no delivery unit of topology/reference-topology.json.`);
}

for (let index = 1; index <= 6; index++) {
  const tree = `${stage}/${index}`;
  const before = seen.size;
  for (const group of fs.readdirSync(tree)) {
    assert(groups.has(group), `Unexpected output group: ${group}`);
    directory(`${tree}/${group}`);
    for (const name of fs.readdirSync(`${tree}/${group}`)) {
      const unit = `${group}/${name}`;
      assert(units.has(unit) && !seen.has(unit), `Unexpected or duplicate unit: ${unit}`);
      seen.add(unit);
      directory(`${tree}/${unit}`);
      directory(group);
      directory(unit);
      for (const entry of fs.readdirSync(`${tree}/${unit}`)) {
        // The producer packs ignored build companions too. Never merge into sources or the live install.
        let dest = `${unit}/${entry}`;
        directory(`${tree}/${dest}`);
        if (entry === 'src') {
          assert.deepEqual(fs.readdirSync(`${tree}/${dest}`), ['modern-tanstack']);
          directory(dest);
          dest += '/modern-tanstack';
          directory(`${tree}/${dest}`);
        } else {
          assert(outputs.has(entry), `Unexpected output: ${dest}`);
        }
        assert(!fs.lstatSync(dest, { throwIfNoEntry: false }), `Refusing pre-existing output: ${dest}`);
        moves.set(dest, `${tree}/${dest}`);
      }
    }
  }
  assert(seen.size > before, `Empty Node build shard: ${index}`);
  for (const link of fs.readFileSync(`${tree}.links`, 'utf8').split('\0').filter(Boolean)) {
    const [group, name, entry] = path.relative(tree, link).split('/');
    const root = moves.get(`${group}/${name}/${entry === 'src' ? 'src/modern-tanstack' : entry}`);
    const target = fs.readlinkSync(link); // Also rejects special files.
    assert(!path.isAbsolute(target) && path.resolve(path.dirname(link), target).startsWith(`${root}/`) &&
      fs.realpathSync.native(link).startsWith(`${root}/`), `Unsafe output link: ${link}`);
  }
}
for (const unit of required.length ? required : units) {
  assert(moves.has(`${unit}/${output}`), `Delivery unit ${unit} has no ${output}: no build shard built it.`);
}

const placed = [];
try {
  for (const [dest, source] of moves) {
    fs.renameSync(source, dest);
    placed.push(dest);
  }
} catch (error) {
  for (const dest of placed.reverse()) fs.renameSync(dest, moves.get(dest));
  throw error;
}
NODE
