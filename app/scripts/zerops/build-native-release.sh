#!/bin/sh
# Inside the pinned Linux x64 Alpine container. Only Git metadata (read-only, no credentials) and this
# run's unit archives enter the container. Never mix the runner's glibc installation with the musl tree.
set -eu
test "$(node -p 'process.platform + "/" + process.arch')" = linux/x64
test -f /etc/alpine-release
apk add --no-cache git bash curl tar unzip zstd
npm install --global pnpm@12.21.0
# UltraModern deliberately clears GIT_* before checking release identity. Give every child the
# same real index, without sharing the runner's index, hooks, config or credentials.
git init --quiet --template= --object-format=sha1 .
printf '%s\n' /git-objects >.git/objects/info/alternates
revision="$(git rev-parse --verify "${RELEASE_SHA:?}^{commit}")"
test "$revision" = "${RELEASE_SHA:?}"
printf '%s\n' "$revision" >.git/HEAD
printf '%s\n' "$revision" >.git/shallow
git read-tree "$revision"
git ls-files -z -- ':(glob)**/node_modules/**' ':(glob)**/.output/**' '*.map' ':(glob)**/tests/**' \
  docs app/docs ':(glob)**/.codex/**' ':(glob)**/.next/**' ':(glob)**/.cache/**' \
  app/akros-storefront/src app/akros-storefront/public app/n1-storefront/src app/n1-storefront/public \
  ':(exclude)app/akros-storefront/src/catalog-import' | git update-index --skip-worktree -z --stdin
git checkout-index --all
git diff --quiet HEAD --
sh app/scripts/install-zerops-bun.sh 1.4.4
cd app
export PNPM_CONFIG_STORE_DIR=/build/source/app/.zerops/pnpm-store PNPM_CONFIG_PACKAGE_IMPORT_METHOD=hardlink
pnpm install --frozen-lockfile
node scripts/verify-zerops-workspace-install.mts
sh scripts/zerops/build-app.sh --digests-only /tmp/digests.tsv
test -s /tmp/digests.tsv
bash scripts/zerops/reuse-shard-units.sh take-units /tmp /units . /tmp/missing
test ! -s /tmp/missing
mkdir -p .zerops/bun .zerops/state
cp -a "$HOME/.local/bun-1.4.4/bin" .zerops/bun/
printf '[]' >.zerops/state/module-credential-boots.json
ZEROPS_UNIT_DIGESTS=/tmp/digests.tsv node scripts/zerops/prove-app-runtime.mts --pack
cd ..
# Test the actual cold installation and its restart, not just imports from the build directory.
mkdir -p /tmp/runtime/.zerops-release /tmp/native-home /tmp/runtime/.github/workflows/support
cp -al .zerops-release/. /tmp/runtime/.zerops-release/
cp .github/workflows/support/sales-renderers.mjs /tmp/runtime/.github/workflows/support/
(
  cd /tmp/runtime
  sh .zerops-release/store/unpack.sh /tmp/native-home --prepare
  unset HOME
  sh .zerops-release/unpack.sh /tmp/native-home
  sh .zerops-release/unpack.sh /tmp/native-home
  test "$(cat app/.zerops/state/deployment-sha)" = "$revision"
  cd app
  HOME=/tmp/native-home NODE_ENV=production node ../.github/workflows/support/sales-renderers.mjs
)
printf '%s\n' "$revision" >/tmp/revision
# Ship the large, rarely changing store separately. Its digest and installer stay in the proven
# release, so a builder can use the bytes it already has only for this exact installation.
mv .zerops-release/store/dependencies.tar.zst /output/dependencies.tar.zst
tar -cf /output/native.tar -C /tmp revision digests.tsv -C /build/source .zerops-release
