#!/usr/bin/env bash
set -euo pipefail

if (( $# == 0 )); then
  echo 'Usage: bash scripts/worktree-node-cache.sh <command> [args...]' >&2
  exit 2
fi

if [[ -n ${CI:-} || -n ${GITHUB_ACTIONS:-} || -n ${NODE_V8_COVERAGE:-} ||
      ${NODE_DISABLE_COMPILE_CACHE:-} == 1 || ${NODE_OPTIONS:-} == *--experimental-test-coverage* ]]; then
  exec -- "$@"
fi
for arg in "$@"; do
  case "$arg" in
    --experimental-test-coverage|--coverage|--coverage=*|--coverage.*) exec -- "$@" ;;
  esac
done

# Node keys portable entries relative to the cache path. Keep that path inside
# each physical app root, pointing at the same private store across worktrees.
cache_home=${XDG_CACHE_HOME:-${HOME:+$HOME/.cache}}
[[ $cache_home == /* ]] || exec -- "$@"
shared="$cache_home/ontos/node-compile"
local_dir="$(pwd -P)/.cache"
link="$local_dir/node-compile"

# A collision or unavailable cache must never prevent the command from running.
[[ ! -L $local_dir ]] || exec -- "$@"
if [[ ! -d $shared ]]; then
  (umask 077 && mkdir -p "$shared") || exec -- "$@"
fi
if [[ ! -e $link && ! -L $link ]]; then
  mkdir -p "$local_dir" || exec -- "$@"
  ln -s "$shared" "$local_dir/" 2>/dev/null || : # Another launcher may have won the race.
fi
if [[ -L $link && $link -ef $shared ]]; then
  export NODE_COMPILE_CACHE="$link"
  export NODE_COMPILE_CACHE_PORTABLE=1
fi

exec -- "$@"
