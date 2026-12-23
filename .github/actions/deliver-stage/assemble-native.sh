#!/bin/sh
# Build container only. No grant, unverified download, revision or source goes into the persistent cache.
set -eu
work=''
trap 'rm -f download.conf dependencies.conf native.part? native.zip native.tar; if [ -n "$work" ]; then rm -rf "$work"; fi' EXIT
started="$(date +%s)"
work="$(mktemp -d .assembly.XXXXXXXX)"
fetch_layer() {
  curl -q --parallel --parallel-max 8 --parallel-immediate --fail-early --config "$1" 2>/dev/null || {
    echo 'Could not download the proven native release' >&2
    exit 1
  }
  rm -f "$1"
  cat native.part? >native.zip
  rm -f native.part?
  sha256sum -c "$2"
}
fetch_layer download.conf native.sha256
unzip -q native.zip native.tar
rm -f native.zip
tar -xf native.tar -C "$work" revision digests.tsv .zerops-release
cmp -s expected-revision "$work/revision" || { echo 'Native release revision mismatch' >&2; exit 1; }
test -s expected-units
cmp -s expected-units "$work/digests.tsv" || { echo 'Native release unit identity mismatch' >&2; exit 1; }

# Zerops restores only the compressed store, by rename. The new, verified release names the
# required bytes. Rehash on every hit: neither a cache entry nor a second artifact grants trust.
store="$work/.zerops-release/store/dependencies.tar.zst"
cache=.native-dependencies.tar.zst
digest="$(cat "$store.sha256")"
case "$digest" in *[!0-9a-f]*) exit 1 ;; esac
test "${#digest}" = 64
matches_store() {
  [ ! -L "$1" ] && [ -f "$1" ] && printf '%s  %s\n' "$digest" "$1" | sha256sum -c - >/dev/null 2>&1
}
if matches_store "$cache"; then
  echo 'Reused the verified native dependency store'
else
  # Never follow a cache symlink or move the verified archive into an unexpected directory.
  rm -f "$cache"
  fetch_layer dependencies.conf dependencies.sha256
  unzip -p native.zip dependencies.tar.zst >"$work/dependencies.next"
  matches_store "$work/dependencies.next" || { echo 'Native dependency store mismatch' >&2; exit 1; }
  mv "$work/dependencies.next" "$cache"
  echo 'Installed the verified native dependency store'
fi
cp "$cache" "$store"
test ! -e .zerops-release && test ! -L .zerops-release || exit 1
mv "$work/.zerops-release" .zerops-release
echo "Assembled the proven Alpine release in $(($(date +%s) - started))s"
