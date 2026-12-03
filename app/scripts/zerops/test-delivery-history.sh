#!/usr/bin/env bash
set -euo pipefail
script="$(cd "$(dirname "$0")" && pwd)/read-delivery-history.sh"
work="$(mktemp -d)"
cleanup() { [[ -n "$work" && -d "$work" ]] && rm -rf -- "$work"; }
trap cleanup EXIT
mkdir "$work/bin"
export PATH="$work/bin:$PATH" GITHUB_REPOSITORY=example/repo GITHUB_RUN_NUMBER=10
export GITHUB_SHA=1111111111111111111111111111111111111111 RUNNER_TEMP="$work"
cat >"$work/bin/gh" <<'GH'
#!/usr/bin/env bash
case "$*" in
  *'workflows/zerops-stage.yml/runs'*)
    jq -n '{total_count:2,workflow_runs:([9,8] | map({id:.,run_number:.,run_attempt:1,event:"push",head_branch:"demo/sales-crm",head_sha:(if . == 9 then "9999999999999999999999999999999999999999" else "8888888888888888888888888888888888888888" end),path:".github/workflows/zerops-stage.yml",status:"completed",conclusion:"success",repository:{id:1},head_repository:{id:1}}))}' ;;
  *'/runs/9/attempts/'*) echo '{"jobs":[{"steps":[]}]}' ;;
  *'/runs/8/attempts/'*) echo '{"jobs":[{"steps":[{"name":"Record verified stage services","status":"completed","conclusion":"success"}]}]}' ;;
  *'/compare/'*) echo '{"base":"8888888888888888888888888888888888888888","ancestor":true,"changedPaths":[],"truncated":false}' ;;
  *) echo "Unexpected gh: $*" >&2; exit 1 ;;
esac
GH
chmod +x "$work/bin/gh"
bash "$script" comparison >"$work/history.json"
jq -e '.comparison.base == "8888888888888888888888888888888888888888" and
  (.runs[] | select(.id == 9) | .verified == false) and
  (.runs[] | select(.id == 8) | .verified == true)' "$work/history.json" >/dev/null
echo 'PASS: warning-only success does not replace affirmatively verified base'
