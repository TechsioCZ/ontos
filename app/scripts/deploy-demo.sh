#!/bin/sh
# From the repository root, with zcli authenticated to the isolated MAIN demo.
# Deploy only a committed tree. The working directory may contain unrelated changes or secrets.
set -eu
revision=$(git rev-parse --verify 'origin/main^{commit}')
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
umask 022
git archive --output="$stage/source.tar" "$revision" app
cd "$stage"
tar -xf source.tar
rm source.tar
printf '%s\n' "$revision" > .revision
printf '%s\n' 'https://app-1dcd-3000.prg1.zerops.app' > .origin
zcli push --no-git --setup app --zerops-yaml-path app/zerops-demo.yml \
  -P Ssz5Kz00QwuZuQBBAwVrOg -S mIAUDB9xSgOwCXM1mXV6gQ --version-name "demo-$revision"
