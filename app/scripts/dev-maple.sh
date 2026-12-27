#!/bin/sh
# A private loopback collector for the lifetime of pnpm dev. No project key enters Maple Local.
set -eu
umask 077

cd "$(dirname "$0")/.."
destination=$(node --input-type=module -e '
  import { Effect } from "effect";
  import { developmentCollectorMode } from "@app/core-runtime/observability/telemetry";
  process.stdout.write(await Effect.runPromise(developmentCollectorMode));
')
case "$destination" in
  configured) exit 0 ;;
  reuse)
    echo 'Using the existing OTLP receiver on 127.0.0.1:4318.'
    exit 0 ;;
esac
if curl -q --noproxy '*' -s --max-time 2 http://127.0.0.1:4318/health >/dev/null 2>&1; then
  echo 'Port 4318 is occupied by a service that failed the OTLP checks. Free the port to start Maple Local.' >&2
  exit 1
fi

version=v0.7.1
case "$(uname -s)-$(uname -m)" in
  Linux-x86_64)
    platform=x86_64-unknown-linux-gnu
    digest=cb896f3bf18633dfb760a4e1aa869e1b861229df9ce84fb6985a678f8fccb870 ;;
  Linux-aarch64|Linux-arm64)
    platform=aarch64-unknown-linux-gnu
    digest=814df6501aeb01a937e57667df0f14da49a4be2bc51b515baaf72cf62eeff3f5 ;;
  Darwin-x86_64)
    platform=x86_64-apple-darwin
    digest=e3227aed5373ef2907313192465dd4cf28b9e13917f553fe2676ac936d801466 ;;
  Darwin-arm64)
    platform=aarch64-apple-darwin
    digest=409a97b5ff7c63ac471d8b4a46f33e563e4deb6a52b8a80d35164ac0cbed9ad2 ;;
  *)
    echo 'Maple Local is unavailable on this platform. OntOS will still export to loopback.' >&2
    exit 0 ;;
esac

name=maple-$version-$platform
cache=${XDG_CACHE_HOME:-"$HOME/.cache"}/ontos
mkdir -p "$cache"
if [ ! -x "$cache/$name/maple" ]; then
  tmp=$(mktemp -d "$cache/.maple.XXXXXXXX")
  trap 'rm -rf "$tmp"' EXIT
  echo "Preparing Maple Local $version for $platform."
  curl -q --proto '=https' --proto-redir '=https' -fsSL --retry 2 --max-time 180 \
    "https://github.com/MapleTechLabs/maple/releases/download/$version/$name.tar.gz" -o "$tmp/release.tar.gz"
  if command -v sha256sum >/dev/null; then
    printf '%s  %s\n' "$digest" "$tmp/release.tar.gz" | sha256sum -c -
  else
    printf '%s  %s\n' "$digest" "$tmp/release.tar.gz" | shasum -a 256 -c -
  fi
  tar -xzf "$tmp/release.tar.gz" -C "$tmp"
  chmod +x "$tmp/$name/maple"
  mv "$tmp/$name" "$cache/"
  rm -rf "$tmp"
  trap - EXIT
fi
exec env -i PATH="$PATH" HOME="$cache" DO_NOT_TRACK=1 MAPLE_TELEMETRY=off \
  "$cache/$name/maple" start --offline --host 127.0.0.1 --port 4318 --data-dir "$cache/maple-data"
