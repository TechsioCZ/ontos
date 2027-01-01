#!/usr/bin/env bash
# Build and prove a storefront in CI, or take that run's exact output for STABLE. Run from app/.
#
#   build-storefront.sh <package> <setup> [--take]     akros-storefront storefront | n1-storefront n1
#
# tsrs typecheck, then `next build` with the build-time environment the setup declares in zerops.yaml. The Zerops
# `storefront` and `n1` setups only check and unpack this archive (app/zerops.yaml); they never install or build.
# `storefront` and `shop` deploy the same AKROS archive: brand, key and app id are runtime service variables.
# Staged as $RUNNER_TEMP/storefront-push/<setup>/app/{zerops.yaml,.zerops-storefront.tar.gz,.zerops-storefront.json},
# which is all a storefront push carries (scripts/zerops/push-service.sh).
set -euo pipefail
: "${RUNNER_TEMP:?RUNNER_TEMP is required}"
: "${RELEASE_SHA:?RELEASE_SHA is required}"
package="${1:?package is required}"
setup="${2:?setup is required}"
case "$package:$setup" in
  akros-storefront:storefront | n1-storefront:n1) ;;
  *) echo "unknown storefront $package with setup $setup" >&2; exit 2 ;;
esac
push="$RUNNER_TEMP/storefront-push/$setup/app"
inputs=("$package" apps packages verticals tsconfig.json tsconfig.base.json)
inputs+=(package.json pnpm-lock.yaml pnpm-workspace.yaml patches .mise.toml)
input_digest="$(git ls-files -s -- "${inputs[@]}" | sha256sum | cut -d' ' -f1)"
if [[ $# == 3 && $3 == --take ]]; then
  # Only the run that proved RELEASE_SHA can supply these files. Never execute a downloaded
  # script or take deployment configuration from the archive.
  artifact="$RUNNER_TEMP/proven-storefronts/zerops-storefront-$setup"
  manifest="$artifact/.zerops-storefront.json"
  archive="$artifact/.zerops-storefront.tar.gz"
  [[ -s "$manifest" && -s "$archive" && ! -L "$manifest" && ! -L "$archive" ]] ||
    { echo "::error::Missing proven $package; refusing release" >&2; exit 1; }
  digest="$(sha256sum "$archive" | cut -d' ' -f1)"
  node_version="$(node -p 'process.versions.node')"
  jq -se --arg setup "$setup" --arg package "$package" --arg revision "$RELEASE_SHA" \
    --arg inputs "$input_digest" --arg digest "$digest" --arg node "$node_version" '
      length == 1 and (.[0] | .setup == $setup and .package == $package and
      .sourceRevision == $revision and .inputDigest == $inputs and .archiveSha256 == $digest and
      .node == $node and .platform == "linux" and .arch == "x64" and .nativeAddons == 0)' "$manifest" >/dev/null ||
    { echo "::error::The proven $package does not match this release" >&2; exit 1; }
  server_size="$(tar -xOzf "$archive" "$package/$package/server.js" | wc -c)"
  ((server_size > 0)) || { echo "::error::Empty $package server" >&2; exit 1; }
  if [[ "$setup" == n1 ]]; then
    build_id="$(tar -xOzf "$archive" "$package/$package/.next/BUILD_ID")"
    [[ "$build_id" =~ ^[a-zA-Z0-9_-]+$ ]] || { echo 'Invalid N1 build id' >&2; exit 1; }
    printf 'STAGE_N1_BUILD_ID=%s\n' "$build_id" >>"${GITHUB_ENV:?GITHUB_ENV is required}"
  fi
  mkdir -p "$push"
  cp "$archive" "$manifest" zerops.yaml "$push/"
  echo "Took the proven $package for $RELEASE_SHA"
  exit 0
fi
[[ $# == 2 ]] || { echo 'Expected a package and setup, optionally followed by --take' >&2; exit 2; }
started="$(date +%s)"
export NEXT_TELEMETRY_DISABLED=1
# The release commit the storefronts are built from, not the dispatch's trunk head: the artifact proof and the
# deployed telemetry must name it.
export ONTOS_SOURCE_REVISION="$RELEASE_SHA"

# Both clients consume the same resource policy and native instrumentation. Test its real streams and controller
# parsing before packaging it; a source-only import test cannot prove the relocated server contains the hook.
mise exec -- pnpm --filter @ontos/storefront-runtime test
mise exec -- pnpm exec rstest --project scripts scripts/zerops/storefront-instrumentation.test.mts \
  scripts/zerops/prove-storefront-runtime.test.mts --pool.maxWorkers 1
node --test scripts/zerops/prove-storefront-artifact.test.mjs

# `next typegen`, then tsrs over Next's tsconfig.json with the generated route types. The build still runs Next's own
# type step too, until the storefronts emit declarations cleanly under the workspace typecheck.
mise exec -- pnpm --filter "$package" run typecheck
# AKROS reads STOREFRONT_IMAGE_HOSTS (the value its setup declares in zerops.yaml) in next.config.ts; N1 reads nothing at build. No secret is present.
# Next's type check holds the owner API types the storefronts import: a cold N1 build peaks near 3.3 GiB, past Node's
# default heap (about 2 GiB), so the build gets 4 GiB of the runner's 16 GB. AKROS gets the same.
if [ "$package" = akros-storefront ]; then export STOREFRONT_IMAGE_HOSTS='cdn.ontos-stage.web-revolution.cz'; fi
NODE_OPTIONS=--max-old-space-size=4096 mise exec -- pnpm --filter "$package" run build
# Identity of the exact Next output packaged below, not the workflow commit or a separate build.
if [ "$setup" = n1 ]; then
  build_id="$(cat "$package/.next/BUILD_ID")"
  test -n "$build_id"
  printf 'STAGE_N1_BUILD_ID=%s\n' "$build_id" >>"${GITHUB_ENV:?GITHUB_ENV is required}"
fi

# The archive unpacks to app/.zerops/runtime/<package> on Zerops, where `start` runs <package>/server.js. Zerops runs
# Alpine (musl) and this runner is glibc: a native addon would load on neither side safely, so any `.node` file fails
# here. Symlinks must stay relative so they resolve after the move.
out="$RUNNER_TEMP/storefront-runtime/$setup"
rm -rf "$out" "$push"
mkdir -p "$out" "$push"
mv "$package/.next/standalone" "$out/$package"
cp -a "$package/.next/static" "$out/$package/$package/.next/static"
cp -a "$package/public" "$out/$package/$package/public"
test -f "$out/$package/$package/server.js"
node scripts/zerops/prove-storefront-artifact.mts "$out/$package" "$package" "$RELEASE_SHA"
native="$(find "$out" -name '*.node' -print)"
if [ -n "$native" ]; then echo "::error::native addons in the standalone server:"; echo "$native"; exit 1; fi
absolute="$(find "$out" -type l -lname '/*' -print)"
if [ -n "$absolute" ]; then echo "::error::absolute symlinks in the standalone server:"; echo "$absolute"; exit 1; fi
tar --create --gzip --sort=name --owner=0 --group=0 --numeric-owner \
  --file "$push/.zerops-storefront.tar.gz" -C "$out" "$package"
jq -n --arg setup "$setup" --arg package "$package" --arg sourceRevision "$RELEASE_SHA" \
  --arg inputDigest "$input_digest" \
  --arg archiveSha256 "$(sha256sum "$push/.zerops-storefront.tar.gz" | cut -d' ' -f1)" \
  --arg node "$(mise exec -- node -p process.versions.node)" \
  --arg arch "$(mise exec -- node -p process.arch)" \
  '{setup: $setup, package: $package, sourceRevision: $sourceRevision, inputDigest: $inputDigest,
    archiveSha256: $archiveSha256, node: $node, arch: $arch, platform: "linux", builtLibc: "glibc",
    nativeAddons: 0}' >"$push/.zerops-storefront.json"
cp zerops.yaml "$push/zerops.yaml"
ls -lh "$push" "$push"/.zerops-storefront.*
cat "$push/.zerops-storefront.json"
echo "built and staged $package for the $setup setup in $(($(date +%s) - started))s"
