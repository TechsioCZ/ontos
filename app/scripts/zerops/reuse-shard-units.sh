#!/usr/bin/env bash
# STABLE unit packing and reuse, run from app/: the gates workflow's stage-units job packs, the release
# (zerops-stage.yml) takes.
#
#   reuse-shard-units.sh pack <archive> <unit>...
#   reuse-shard-units.sh take-units <identities-dir> <archives-dir> <dists-dir> <missing-file>
#
# `take-units` takes the proven run's builds unit by unit. Every unit of this commit's identity table
# (<identities-dir>/digests.tsv, `build-app.sh --digests-only`) that the archives under <archives-dir> (at any depth)
# hold exactly once, with its entry and the recorded identity this commit gives it (.zerops-build-digest, written when
# it was built), is laid out under <dists-dir> as <unit dir>/dist. Every other unit is written to <missing-file>, one
# per line: the Zerops build builds it. No archive, or an unreadable one, takes nothing. The Zerops build proves every
# kept unit again before it keeps it.
#
# `pack` is the one packing step: the units' dist/ without source maps, type bundles or precompressed copies, which
# never serve at runtime.
set -euo pipefail

unit_dir() {
  if [ "$1" = shell-super-app ]; then printf 'apps/shell-super-app'; else printf 'verticals/%s' "$1"; fi
}

pack() {
  local archive="$1" unit
  shift
  local dirs=()
  for unit in "$@"; do dirs+=("$(unit_dir "$unit")/dist"); done
  tar --create --zstd --file "$archive" --exclude='*.map' --exclude='@mf-types*' --exclude='*.br' --exclude='*.gz' \
    "${dirs[@]}"
}

take_units() {
  local identities="$1" archives="$2" dists="$3" missing="$4" scratch archive index=0 unit expected dir copies source
  local taken=0 total=0
  local -a found=()
  : >"$missing"
  mkdir -p "$dists"
  if [ -d "$archives" ]; then
    mapfile -t found < <(find "$archives" -type f -name units.tar.zst | LC_ALL=C sort)
  fi
  scratch="$(mktemp -d)"
  # shellcheck disable=SC2064 # the scratch path is fixed now.
  trap "rm -rf '$scratch'" RETURN
  # Each archive is decompressed once, whole: extracting unit by unit decompressed it again for every unit (28 passes
  # over the 30 MB pushed archive took 17 s of the delivery's critical path, run 44144418654).
  for archive in "${found[@]}"; do
    mkdir -p "$scratch/$index"
    # An unreadable archive is a doubt like any other.
    if ! tar --extract --zstd --file "$archive" -C "$scratch/$index" 2>/dev/null; then
      echo "unit archive $archive is unreadable; no unit is taken from it or any other"
      found=()
      rm -rf "${scratch:?}"/*
      break
    fi
    index=$((index + 1))
  done
  while IFS=$'\t' read -r unit expected _; do
    [ -n "$unit" ] || continue
    total=$((total + 1))
    dir="$(unit_dir "$unit")"
    copies="$(compgen -G "$scratch/*/$dir/dist/.zerops-build-digest" | grep -c . || true)"
    if [ "$copies" -ne 1 ]; then
      echo "$unit: in $copies unit archives, not one; it must build"
      echo "$unit" >>"$missing"
      continue
    fi
    source="$(compgen -G "$scratch/*/$dir/dist/.zerops-build-digest")"
    source="${source#"$scratch"/}"
    source="${source%%/*}"
    if [ "$(cat "$scratch/$source/$dir/dist/.zerops-build-digest")" != "$expected" ] ||
      [ ! -f "$scratch/$source/$dir/dist/zerops-entry.mjs" ]; then
      echo "$unit: its build is for other inputs; it must build"
      echo "$unit" >>"$missing"
      continue
    fi
    rm -rf "${dists:?}/$dir/dist"
    mkdir -p "$dists/$dir"
    mv "$scratch/$source/$dir/dist" "$dists/$dir/dist"
    taken=$((taken + 1))
  done <"$identities/digests.tsv"
  echo "took $taken of $total units by identity; $((total - taken)) must build: $(tr '\n' ' ' <"$missing")"
}

case "${1:-}" in
  take-units)
    [ "$#" -eq 5 ] || { echo 'usage: reuse-shard-units.sh take-units <identities-dir> <archives-dir> <dists-dir> <missing-file>' >&2; exit 2; }
    take_units "$2" "$3" "$4" "$5"
    ;;
  pack)
    [ "$#" -ge 3 ] || { echo 'usage: reuse-shard-units.sh pack <archive> <unit>...' >&2; exit 2; }
    shift
    pack "$@"
    ;;
  *)
    echo 'usage: reuse-shard-units.sh pack|take-units …' >&2
    exit 2
    ;;
esac
