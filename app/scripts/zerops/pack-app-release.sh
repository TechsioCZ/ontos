#!/bin/sh
# Packs the app container's runtime tree into the release archives at the end of the Zerops `app` build, from the
# repository root (/build/source). The pnpm store and Bun go to the reusable runtime image (addToRunPrepare),
# never into the per-release upload. The app archive carries the exact store identity it requires.
#
#   sh app/scripts/zerops/pack-app-release.sh [--stage-only] [<command that builds the Outbox Worker host> …]
#
# With a command, the host builds while the rest of the runtime tree packs, and its runtime is packed on its own
# once it is done (zerops.yaml runs `build-app.sh --outbox-host` here). Without one, the host must already be built.
#
#   .zerops-release/store/                           dependency archive, digest and image preparation command
#   .zerops-release/app.tar.zst                       the paths of scripts/zerops/app-runtime-paths.txt, as built,
#                                                     without Bun, the store, the Outbox Worker host runtime and the
#                                                     installed packages of app-runtime-excluded-packages.txt (proven
#                                                     complete without them by scripts/zerops/prove-app-runtime.mts)
#   .zerops-release/outbox-worker-host.tar.zst        app/.zerops/runtime/outbox-worker-host
#   .zerops-release/<archive>.sha256                  each archive's SHA-256, checked before anything is unpacked
#   .zerops-release/unpack.sh                         the unpack step
set -eu

list='app/scripts/zerops/app-runtime-paths.txt'
excluded='app/scripts/zerops/app-runtime-excluded-packages.txt'
host='app/.zerops/runtime/outbox-worker-host'
release='.zerops-release'
# Staged in the git-ignored app/.zerops and renamed in at the end: the host build beside this pack names its release
# identity from a clean Git tree, and a pack that fails leaves no .zerops-release at all, so the build fails on
# deployFiles even if a caller ignored this script's status.
staging='app/.zerops/release.next'
host_pid=''
destination="$release"
# When proving beside the pack, only the proof may promote the staged archives to deployFiles.
if [ "${1:-}" = --stage-only ]; then
  destination="$staging"
  shift
fi

fail() {
  if [ -n "$host_pid" ]; then kill "$host_pid" 2>/dev/null || true; fi
  rm -rf "$staging"
  echo "$1" >&2
  exit 1
}

# A reused unit keeps its own source revision. The enclosing app release must name the
# clean checkout being packed, independently of any unit or cached build metadata.
release_head() {
  root="$(git rev-parse --show-toplevel)" && [ "$root" = "$(pwd -P)" ] || return 1
  dirty="$(git status --porcelain --untracked-files=all)" && [ -z "$dirty" ] || return 1
  revision="$(git rev-parse --verify 'HEAD^{commit}')" || return 1
  case "$revision" in *[!0-9a-f]*) return 1 ;; esac
  [ "${#revision}" -eq 40 ] || return 1
  printf '%s\n' "$revision"
}

paths="$(grep -v -e '^#' -e '^$' "$list")"
for path in $paths; do
  # The host runtime is built beside the pack when a command builds it.
  if [ ! -e "$path" ] && { [ "$#" -eq 0 ] || [ "$path" != "$host" ]; }; then
    echo "app runtime path $path is missing from the build" >&2
    exit 1
  fi
done
if [ ! -f "$excluded" ]; then
  echo "the list of left-out packages $excluded is missing" >&2
  exit 1
fi

started="$(date +%s)"
rm -rf "$release"
if [ -L app ] || [ -L app/.zerops ]; then
  echo 'the app release staging directory is invalid' >&2
  exit 1
fi
rm -rf "$staging"
mkdir -p "$staging"
deployment_sha="$(release_head)" || fail 'the app release requires a clean Git checkout'
state='app/.zerops/state'
[ -d "$state" ] && [ ! -L "$state" ] || fail 'the app release state directory is invalid'
for stamp in "$state/deployment-sha" "$state/store-sha"; do
  if [ -L "$stamp" ] || { [ -e "$stamp" ] && [ ! -f "$stamp" ]; }; then
    fail 'the app deployment stamp destination is invalid'
  fi
done
printf '%s\n' "$deployment_sha" >"$staging/deployment-sha"
mv -f "$staging/deployment-sha" "$state/deployment-sha"
if [ "$#" -gt 0 ]; then
  "$@" &
  host_pid=$!
fi

# One archive: <name>.tar.zst of the given tar arguments, and its SHA-256 record. /bin/sh has no pipefail, so tar's
# status is checked explicitly.
pack() {
  name="$1"
  shift
  status="$staging/$name.tar-status"
  level=-3
  if [ "$name" = app ]; then level=-9; fi
  # The same 128 MiB window as pack-prebuilt-units finds duplicated bundles across units. Plain zstd -dc decodes it.
  # GNU tar (build prepareCommands): long pnpm paths and relative symlinks stay as they are.
  if ! { tar --create --file - "$@"; echo "$?" >"$status"; } | zstd -q -T0 "$level" --long=27 -o "$staging/$name.tar.zst" ||
    [ "$(cat "$status" 2>/dev/null || true)" != 0 ]; then
    fail "the app runtime tree could not be packed into $name.tar.zst (tar status $(cat "$status" 2>/dev/null || echo none))"
  fi
  rm -f "$status"
  if ! digest="$(sha256sum "$staging/$name.tar.zst")"; then
    fail "the app release digest could not be computed ($name.tar.zst)"
  fi
  digest="${digest%% *}"
  case "$digest" in
    *[!0-9a-f]* | '') fail "the app release digest '$digest' is not a SHA-256 ($name.tar.zst)" ;;
  esac
  [ "${#digest}" -eq 64 ] || fail "the app release digest '$digest' is not a SHA-256 ($name.tar.zst)"
  printf '%s\n' "$digest" >"$staging/$name.tar.zst.sha256"
}

# Every left-out package is its pnpm store directories, `@scope/name` stored as `@scope+name@<version…>`. GNU tar
# matches exclusions anywhere unless anchored; bsdtar (local tests) always anchors them at the member name.
store='app/node_modules/.pnpm'
bun='app/.zerops/bun'
[ -d "$store" ] && [ ! -L "$store" ] || fail 'the installed pnpm store is missing'
[ -f "$bun/bin/bun" ] && [ ! -L "$bun" ] && [ ! -L "$bun/bin" ] && [ ! -L "$bun/bin/bun" ] ||
  fail 'the installed Bun runtime is missing'
set --
# A fresh frozen install has fresh inode times. Only package contents, links and modes belong to the image.
if tar --version 2>/dev/null | grep -q 'GNU tar'; then
  set -- --anchored --sort=name --mtime=@0 --owner=0 --group=0 --numeric-owner
fi
# The app runs on Alpine. Keep the packages, native Linux compilers and every runtime entry, not the
# cross-platform toolchain's Windows/macOS executables or the installed dependencies' debug source maps.
payload='app/node_modules/.pnpm/@bleedingdev+modern-js-app-tools-extensions@*/node_modules/@bleedingdev/modern-js-app-tools-extensions/compiler/payload'
set -- "$@" "--exclude=$payload/darwin-*" "--exclude=$payload/win32-*" \
  '--exclude=app/node_modules/.pnpm/*.[cm]js.map' '--exclude=app/node_modules/.pnpm/*.js.map' \
  '--exclude=app/node_modules/.pnpm/*.ts.map'
# Names hold no spaces; `set -f` keeps their `*` from matching files here.
set -f
# shellcheck disable=SC2013 # one package name per line, no spaces.
for name in $(grep -v -e '^#' -e '^[[:space:]]*$' "$excluded"); do
  set -- "$@" "--exclude=app/node_modules/.pnpm/$(printf '%s' "$name" | sed 's#/#+#')@*"
done
set +f
# Only these files go to addToRunPrepare. In particular no revision, mutable state, app source or worker is cached.
mkdir "$staging/store"
pack store/dependencies "$@" "$store" "$bun"
cp app/scripts/zerops/unpack-app-release.sh "$staging/store/unpack.sh"
# Bind the dependency image to the verified app archive, not to the cache lookup or the service's environment.
cp "$staging/store/dependencies.tar.zst.sha256" "$staging/store-sha"
mv -f "$staging/store-sha" "$state/store-sha"
# Neighbouring copies of dist/api/index.js and other unit bundles share most of their bytes. Order by
# the suffix below app/verticals/<owner>/dist before compression. The backend federation entry is
# tooling-only (UNSERVED_ARTEFACTS); the served entry, browser remote and API bundle stay in the app.
# Keep directories, importer links and arbitrary filenames. Check both producers before opening tar.
main_paths="$(printf '%s\n' "$paths" | grep -vxF -e "$host" -e "$bun")"
# shellcheck disable=SC2086 # main_paths is a list of repository-relative paths without spaces.
find $main_paths \( -path "$store" -o -path app/node_modules/.zerops-left-out \
  -o -path app/node_modules/.cache -o -path 'app/*/node_modules/.cache' \
  -o -path 'app/verticals/*/dist/backendRemoteEntry.cjs' \) -prune -o -print0 >"$staging/members" ||
  fail 'the app runtime tree could not be enumerated'
LC_ALL=C sort -z -t/ -k5 "$staging/members" >"$staging/order" || fail 'could not order the app runtime tree'
pack app --no-recursion --null -T "$staging/order"
rm -f "$staging/members" "$staging/order"
main_seconds=$(($(date +%s) - started))

if [ -n "$host_pid" ]; then
  if ! wait "$host_pid"; then
    host_pid=''
    fail 'the Outbox Worker host build failed; nothing was released'
  fi
  host_pid=''
fi
[ -f "$host/worker.mjs" ] || fail "the Outbox Worker host build left no $host/worker.mjs"
pack outbox-worker-host "$host"

[ "$(release_head)" = "$deployment_sha" ] || fail 'the app checkout changed during the release pack'
cp app/scripts/zerops/unpack-app-release.sh "$staging/unpack.sh"
if [ "$destination" = "$release" ]; then mv "$staging" "$release"; fi
echo "packed the reusable native dependency image: $(du -h "$destination/store/dependencies.tar.zst" | cut -f 1), sha256 $(cat "$state/store-sha")"
echo "packed the app runtime tree into $destination/app.tar.zst: $(du -h "$destination/app.tar.zst" | cut -f 1), sha256 $(cat "$destination/app.tar.zst.sha256"), ${main_seconds}s"
echo "packed the Outbox Worker host into $destination/outbox-worker-host.tar.zst: $(du -h "$destination/outbox-worker-host.tar.zst" | cut -f 1), sha256 $(cat "$destination/outbox-worker-host.tar.zst.sha256"), $(($(date +%s) - started))s in all"
