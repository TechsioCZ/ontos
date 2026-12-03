#!/usr/bin/env bash
# Hermetic behavioral smoke tests; no credentials, network or deployment.
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
work="$(mktemp -d)"
cleanup() { [[ -n "$work" && -d "$work" ]] && rm -rf -- "$work"; }
trap cleanup EXIT
mkdir "$work/bin"
export PATH="$work/bin:$PATH" FIXTURE="$work"
export GITHUB_RUN_ID=123 GITHUB_REPOSITORY=example/repo RUNNER_TEMP="$work"
export GITHUB_SHA=1111111111111111111111111111111111111111 ZEROPS_TOKEN=fake
export GITHUB_OUTPUT="$work/output"
printf '#!/usr/bin/env bash\nexit 0\n' >"$work/bin/sleep"
cat >"$work/bin/gh" <<'GH'
#!/usr/bin/env bash
if [[ "${FAIL_DOWNLOAD:-false}" == true ]]; then exit 1; fi
if [[ "$1" == run ]]; then
  [[ "$3" == 123 && "$5" == example/repo ]] || exit 9
  dest="${@: -1}"
  if [[ "$6" == --name && "$7" == integration-database ]]; then
    echo archive >"$dest/database.tar.zst"
    exit 0
  fi
  if [[ ! -e "$FIXTURE/attempt" ]]; then
    touch "$FIXTURE/attempt"
    echo partial >"$dest/partial"
    exit 1
  fi
  echo complete >"$dest/complete"
else
  case "$*" in *2222222222222222222222222222222222222222*) echo behind ;; *) echo "${RELATION:-ahead}" ;; esac
fi
GH
cat >"$work/bin/curl" <<'CURL'
#!/usr/bin/env bash
case "${@: -1}" in
  */old) echo '{"userData":[{"key":"appVersionName","content":"2222222222222222222222222222222222222222"}]}' ;;
  */new) echo '{"userData":[{"key":"appVersionName","content":"3333333333333333333333333333333333333333"}]}' ;;
  */unavailable) exit 22 ;;
  *) echo '{"userData":[]}' ;;
esac
CURL
chmod +x "$work/bin/gh" "$work/bin/curl" "$work/bin/sleep"
bash "$root/scripts/ci/download-run-artifacts.sh" 'node-units-*' "$work/download"
[[ -f "$work/download/complete" && ! -e "$work/download/partial" ]]
echo 'PASS: retry isolates partial downloads and pins run/repository'
bash "$root/scripts/ci/download-run-artifacts.sh" integration-database "$work/database" --name
[[ -f "$work/database/database.tar.zst" ]]
echo 'PASS: named database artifact retains flat extraction layout'
if FAIL_DOWNLOAD=true bash "$root/scripts/ci/download-run-artifacts.sh" 'node-units-*' "$work/failed-download"; then
  echo 'FAIL: exhausted download retries admitted'; exit 1
fi
[[ ! -e "$work/failed-download" ]]
echo 'PASS: exhausted retries never publish partial output'
export PLANNED='app:old:true n1:new:true'
bash "$root/scripts/zerops/check-delivery-versions.sh"
[[ "$(<"$GITHUB_OUTPUT")" == outcome=superseded ]]
echo 'PASS: newer second service prevents every write'
: >"$GITHUB_OUTPUT"
export RELATION=diverged
if bash "$root/scripts/zerops/check-delivery-versions.sh"; then echo 'FAIL: divergence admitted'; exit 1; fi
[[ ! -s "$GITHUB_OUTPUT" ]]
echo 'PASS: divergent service fails closed'
export PLANNED='app:old:true n1:unknown:true'
if bash "$root/scripts/zerops/check-delivery-versions.sh"; then echo 'FAIL: unknown version admitted'; exit 1; fi
[[ ! -s "$GITHUB_OUTPUT" ]]
echo 'PASS: unreadable service fails closed'
export PLANNED='app:old:true n1:unavailable:true'
if bash "$root/scripts/zerops/check-delivery-versions.sh"; then echo 'FAIL: unavailable service admitted'; exit 1; fi
[[ ! -s "$GITHUB_OUTPUT" ]]
echo 'PASS: failed version transport cannot authorize stage writes'
export PLANNED='app:old:true n1:new:false'
bash "$root/scripts/zerops/check-delivery-versions.sh"
[[ "$(<"$GITHUB_OUTPUT")" == current=true ]]
echo 'PASS: only selected services control admission'
