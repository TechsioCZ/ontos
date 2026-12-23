#!/bin/sh
# Zerops prepares the stripped pnpm store and Bun once per image, then installs them into the exact
# locations the build used. The app and its worker are different for every release. No packages
# are installed at startup and nothing resolves through a build cache or an external node_modules symlink.
set -eu

release='.zerops-release'
store='app/node_modules/.pnpm'
bun='app/.zerops/bun'
# Zerops sets HOME during prepare but not during init. Both phases must name the same image root.
root="${1:?absolute native image root is required}"
case "$root" in /*) ;; *) exit 1 ;; esac
image="$root/.ontos-native-store"
stamp='app/.zerops-release-digest'
scratch='.zerops-release-unpack'
archives='app outbox-worker-host'

hex64() {
  case "$1" in *[!0-9a-f]*) return 1 ;; esac
  [ "${#1}" -eq 64 ]
}

check_archive() {
  archive="$1.tar.zst"
  recorded="$(cat "$archive.sha256")"
  if ! actual="$(sha256sum "$archive")"; then
    echo "app release archive ${archive##*/} digest could not be computed; refusing to unpack" >&2
    exit 1
  fi
  actual="${actual%% *}"
  if ! hex64 "$actual"; then
    echo "app release archive ${archive##*/} digest '$actual' is not a SHA-256; refusing to unpack" >&2
    exit 1
  fi
  if [ "$actual" != "$recorded" ]; then
    echo "app release archive ${archive##*/} digest $actual differs from $recorded; refusing to unpack" >&2
    exit 1
  fi
}

# /bin/sh has no pipefail. Never accept a tar reader's success after the decoder failed.
extract() {
  status="$scratch.zstd-status"
  rm -f "$status"
  if ! { zstd -q -dc "$1.tar.zst"; echo "$?" >"$status"; } | tar --extract --file - -C "$scratch" ||
    [ "$(cat "$status" 2>/dev/null || true)" != 0 ]; then
    zstd_status="$(cat "$status" 2>/dev/null || echo none)"
    rm -rf "$scratch" "$status"
    echo "app release $1.tar.zst could not be unpacked (zstd status $zstd_status); the archive stays for the next start" >&2
    exit 1
  fi
  rm -f "$status"
}

if [ "${2:-}" = --prepare ]; then
  # addToRunPrepare is unpacked before the runtime image is frozen, not on each deployment.
  source_dir="$(dirname "$0")"
  check_archive "$source_dir/dependencies"
  scratch="$(mktemp -d "$root/.ontos-store.XXXXXX")"
  extract "$source_dir/dependencies"
  [ -d "$scratch/$store" ] && [ ! -L "$scratch/$store" ] && [ -f "$scratch/$bun/bin/bun" ] &&
    [ ! -e "$image" ] && [ ! -L "$image" ] || exit 1
  printf '%s\n' "$actual" >"$scratch/.identity"
  mv "$scratch/.identity" "$scratch/$store/.ontos-image"
  mv "$scratch" "$image"
  rm -f "$source_dir/dependencies.tar.zst"
  echo "prepared native dependencies $actual"
  exit 0
fi

expected=''
for name in $archives; do
  digest="$(cat "$release/$name.tar.zst.sha256" 2>/dev/null || true)"
  if ! hex64 "$digest"; then
    echo "app release digest record '$digest' of $name.tar.zst is not a SHA-256; refusing to start" >&2
    exit 1
  fi
  expected="$expected$digest
"
done
remove_archives() {
  for name in $archives; do rm -f "$release/$name.tar.zst"; done
}

# The dependency identity is inside the verified app archive, not a mutable provider setting. A matching
# scratch tree is a complete install interrupted after claiming this container's image and before promotion.
complete_tree() {
  [ -f "$1/$stamp" ] && [ "$(cat "$1/$stamp")
" = "$expected" ] && [ -f "$1/app/scripts/zerops/app-host.mts" ] &&
    [ -f "$1/app/.zerops/runtime/outbox-worker-host/worker.mjs" ] &&
    [ -d "$1/$store" ] && [ ! -L "$1/$store" ] && [ -f "$1/$bun/bin/bun" ] &&
    cmp -s "$1/app/.zerops/state/store-sha" "$1/$store/.ontos-image"
}
promote() {
  rm -rf app.previous
  if [ -e app ]; then mv app app.previous; fi
  mv "$scratch/app" app
  rm -rf app.previous "$scratch"
  remove_archives
}
if complete_tree .; then
  rm -rf app.previous "$scratch"
  remove_archives
  echo "app release $(printf '%s' "$expected" | head -n 1) is already unpacked"
  exit 0
fi
if complete_tree "$scratch"; then
  promote
  exit 0
fi
for name in $archives; do
  if [ ! -f "$release/$name.tar.zst" ]; then
    echo "app release $(printf '%s' "$expected" | head -n 1): no $name.tar.zst and no complete tree to start from" >&2
    exit 1
  fi
done
started="$(date +%s)"
for name in $archives; do check_archive "$release/$name"; done
rm -rf "$scratch"
mkdir -p "$scratch"
for name in $archives; do extract "$release/$name"; done
test -f "$scratch/app/scripts/zerops/app-host.mts"
test -f "$scratch/app/.zerops/runtime/outbox-worker-host/worker.mjs"
if [ -e "$scratch/$store" ] || [ -L "$scratch/$store" ] || [ -e "$scratch/$bun" ] || [ -L "$scratch/$bun" ] ||
  [ -L "$image" ] || [ ! -d "$image/$store" ] || [ -L "$image/$store" ] || [ ! -f "$image/$bun/bin/bun" ] ||
  ! cmp -s "$scratch/app/.zerops/state/store-sha" "$image/$store/.ontos-image"; then
  echo 'app release does not match the prepared native dependencies; refusing to start' >&2
  exit 1
fi
# Do not consume any part of the image until the final store rename. An interrupted install can
# always start over, or promote a complete scratch tree if the rename already succeeded.
cp -a "$image/$bun" "$scratch/$bun"
printf '%s' "$expected" >"$scratch/$stamp"
# Usually a single directory rename. Across devices copy to a separate path before the atomic rename;
# an interrupted copy must never qualify as a complete store, even if its identity was copied first.
if [ "$(stat -c %d "$image" 2>/dev/null || stat -f %d "$image")" = "$(stat -c %d "$scratch" 2>/dev/null || stat -f %d "$scratch")" ]; then
  mv "$image/$store" "$scratch/$store"
else
  cp -a "$image/$store" "$scratch/store-copy"
  mv "$scratch/store-copy" "$scratch/$store"
fi
complete_tree "$scratch"
promote
echo "unpacked app release $(printf '%s' "$expected" | head -n 1) with its Outbox Worker host in $(($(date +%s) - started))s"
