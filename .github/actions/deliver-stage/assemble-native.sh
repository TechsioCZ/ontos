#!/bin/sh
# Build container only. Consume the read grant once and verify the complete zip before extracting anything.
set -eu
trap 'rm -f download.conf native.part? native.zip native.tar' EXIT
started="$(date +%s)"
curl -q --parallel --parallel-max 8 --parallel-immediate --fail-early --config download.conf 2>/dev/null || {
  echo 'Could not download the proven native release' >&2
  exit 1
}
rm -f download.conf
cat native.part? >native.zip
rm -f native.part?
sha256sum -c native.sha256
echo "Verified the native download in $(($(date +%s) - started))s"
unzip -q native.zip native.tar
tar -xf native.tar revision digests.tsv
cmp -s expected-revision revision || { echo 'Native release revision mismatch' >&2; exit 1; }
test -s expected-units
cmp -s expected-units digests.tsv || { echo 'Native release unit identity mismatch' >&2; exit 1; }
tar -xf native.tar .zerops-release
echo 'Assembled the proven Alpine release'
