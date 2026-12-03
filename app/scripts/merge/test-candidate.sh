#!/usr/bin/env bash
# Real bare-remote promotion tests with fixture GitHub proof responses.
set -euo pipefail
# Commit hooks may export Git plumbing variables; fixtures never inherit them.
for variable in $(git rev-parse --local-env-vars); do unset "$variable"; done
script="$(cd "$(dirname "$0")" && pwd)/candidate.sh"
work="$(mktemp -d)"
cleanup() { [[ -n "$work" && -d "$work" ]] && rm -rf -- "$work"; }
trap cleanup EXIT
git init --bare -q "$work/remote"
git init -q "$work/checkout"
cd "$work/checkout"
git config user.email fixture@example.test
git config user.name Fixture
mkdir -p app/scripts/ci "$work/bin"
printf '#!/usr/bin/env bash\nexit "${PROOF_EXIT:-0}"\n' >app/scripts/ci/commit-proof.sh
echo base >content
git add app content
git commit -qm base
git branch -M main
git remote add origin "$work/remote"
git push -q origin main main:demo/sales-crm
export BASE="$(git rev-parse HEAD)"
echo intermediate >>content
git commit -qam intermediate
export INTERMEDIATE="$(git rev-parse HEAD)"
echo batch >>content
git commit -qam 'multi-change batch'
export HEAD="$(git rev-parse HEAD)"
git push -q origin HEAD:candidate/test
cat >"$work/bin/gh" <<'GH'
#!/usr/bin/env bash
case "$*" in
  'repo view'*) echo example/repo ;;
  *'run download'*)
    dir="${@: -1}"
    jq -n --arg head "$HEAD" --arg base "${REPORT_BASE:-$BASE}" '{schema:"ontos-merge-adaptation/1",head:$head,base:$base,clean:true,findings:[]} | if env.MALFORMED == "true" then del(.findings) else . end' >"$dir/adaptation.json" ;;
  *'rules/branches/'*) echo "${RULES:-[]}" ;;
  *'workflow run'*) echo "$*" >>"$DISPATCHES" ;;
  *'zerops-stage.yml'*)
    if [[ "${RACE:-false}" == true ]]; then git --git-dir="$REMOTE" update-ref refs/heads/demo/sales-crm "$INTERMEDIATE" "$BASE"; fi
    echo disabled_manually ;;
  *'merge-adaptation-check.yml/runs'*)
    jq -n --arg head "$HEAD" --arg conclusion "${ADAPTATION:-success}" --arg status "${ADAPTATION_STATUS:-completed}" '{workflow_runs:[{head_sha:$head,head_branch:"candidate/test",event:"push",created_at:"2026-01-01T00:00:00Z",id:123,status:$status,conclusion:$conclusion}]}' ;;
  *) echo "Unexpected gh: $*" >&2; exit 9 ;;
esac
GH
chmod +x "$work/bin/gh"
export PATH="$work/bin:$PATH"
for scenario in proof adaptation base freeze malformed-report malformed-rules; do
  case "$scenario" in
    proof) export PROOF_EXIT=1 ;;
    adaptation) export ADAPTATION=failure ;;
    base) export REPORT_BASE=0000000000000000000000000000000000000000 ;;
    freeze) export RULES='[{"type":"update"}]' ;;
    malformed-report) export MALFORMED=true ;;
    malformed-rules) export RULES='{}' ;;
  esac
  if bash "$script" promote candidate/test; then echo "FAIL: $scenario admitted"; exit 1; fi
  [[ "$(git --git-dir="$work/remote" rev-parse demo/sales-crm)" == "$BASE" ]]
  unset PROOF_EXIT ADAPTATION REPORT_BASE RULES MALFORMED
  echo "PASS: $scenario blocks promotion without changing demo"
done
RULES='[{"type":"update"}]' bash "$script" ready candidate/test
[[ "$(git --git-dir="$work/remote" rev-parse demo/sales-crm)" == "$BASE" ]]
echo 'PASS: ready reports freeze without promoting'
if ADAPTATION_STATUS=in_progress bash "$script" ready candidate/test; then echo 'FAIL: pending adaptation ready'; exit 1; fi
export DISPATCHES="$work/dispatches"
: >"$DISPATCHES"
bash "$script" prove candidate/test
bash "$script" prove candidate/test
[[ ! -s "$DISPATCHES" ]]
echo 'PASS: repeated prove reuses successful exact-head checks without redispatch'
ADAPTATION_STATUS=in_progress bash "$script" prove candidate/test
ADAPTATION_STATUS=in_progress bash "$script" prove candidate/test
[[ ! -s "$DISPATCHES" ]]
echo 'PASS: repeated prove does not cancel active adaptation'
# The remote candidate must still name the checkout's proven head.
git --git-dir="$work/remote" update-ref refs/heads/candidate/test "$INTERMEDIATE" "$HEAD"
if bash "$script" ready candidate/test; then echo 'FAIL: changed remote candidate ready'; exit 1; fi
git --git-dir="$work/remote" update-ref refs/heads/candidate/test "$HEAD" "$INTERMEDIATE"
echo 'PASS: changed remote candidate invalidates readiness'
# Server protection remains authoritative even after valid local proofs.
cat >"$work/remote/hooks/pre-receive" <<'HOOK'
#!/usr/bin/env bash
exit 1
HOOK
chmod +x "$work/remote/hooks/pre-receive"
if bash "$script" promote candidate/test; then echo 'FAIL: server rejection ignored'; exit 1; fi
[[ "$(git --git-dir="$work/remote" rev-parse demo/sales-crm)" == "$BASE" ]]
printf '#!/usr/bin/env bash\nexit 0\n' >"$work/remote/hooks/pre-receive"
echo 'PASS: server protection rejection leaves demo unchanged'
export REMOTE="$work/remote"
if RACE=true bash "$script" promote candidate/test; then echo 'FAIL: concurrent ancestor update admitted'; exit 1; fi
[[ "$(git --git-dir="$work/remote" rev-parse demo/sales-crm)" == "$INTERMEDIATE" ]]
echo 'PASS: atomic lease rejects concurrent move even to a candidate ancestor'
# Restore only the disposable fixture remote, never a project branch.
git --git-dir="$work/remote" update-ref refs/heads/demo/sales-crm "$BASE" "$INTERMEDIATE"
bash "$script" promote candidate/test
[[ "$(git --git-dir="$work/remote" rev-parse demo/sales-crm)" == "$HEAD" ]]
echo 'PASS: exact-base lease promotes the proven batch with fast-forward ancestry'
bash "$script" promote candidate/test
bash "$script" ready candidate/test
echo 'PASS: dropped-connection retry reports already promoted'
# A concurrent developer creates a divergent demo tip after our candidate.
git checkout -q -b moved "$HEAD"
echo moved >other
git add other
git commit -qm moved
git push -q origin HEAD:demo/sales-crm
moved="$(git rev-parse HEAD)"
git checkout -q --detach "$HEAD"
if bash "$script" promote candidate/test; then echo 'FAIL: moved demo admitted'; exit 1; fi
[[ "$(git --git-dir="$work/remote" rev-parse demo/sales-crm)" == "$moved" ]]
echo 'PASS: divergent moved demo requires a new candidate and new proofs'
