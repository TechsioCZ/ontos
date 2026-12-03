#!/usr/bin/env bash
# Runs inside the serial stage delivery job, before any mutation. Check ALL
# selected services: the first may be old while a second already runs newer code.
set -euo pipefail
: "${PLANNED:?PLANNED is required}"
: "${GITHUB_SHA:?GITHUB_SHA is required}"
: "${GITHUB_REPOSITORY:?GITHUB_REPOSITORY is required}"
: "${GITHUB_OUTPUT:?GITHUB_OUTPUT is required}"
: "${ZEROPS_TOKEN:?ZEROPS_TOKEN is required}"
newer=false
selected=false
for entry in $PLANNED; do
  IFS=: read -r name id planned <<<"$entry"
  [[ "$planned" == true ]] || continue
  selected=true
  [[ -n "$id" ]] || { echo "::error::$name has no service id" >&2; exit 1; }
  response="$(curl -fsS --max-time 30 -H "Authorization: Bearer $ZEROPS_TOKEN" \
    "https://api.app-prg1.zerops.io/api/rest/public/service-stack/$id")" || {
    echo "::error::Cannot read $name version; refusing all stage writes" >&2; exit 1;
  }
  deployed="$(jq -er '[.userData[] | select(.key == "appVersionName") | .content] |
    select(length == 1) | .[0] | select(type == "string" and test("^[0-9a-f]{40}$"))' <<<"$response")" || {
    echo "::error::Invalid $name version; refusing all stage writes" >&2; exit 1;
  }
  [[ "$deployed" != "$GITHUB_SHA" ]] || continue
  relation="$(gh api "repos/$GITHUB_REPOSITORY/compare/$GITHUB_SHA...$deployed" --jq .status)" || {
    echo "::error::Cannot compare $name version; refusing all stage writes" >&2; exit 1;
  }
  case "$relation" in
    ahead) newer=true; echo "::notice::$name already runs newer commit $deployed" ;;
    behind) ;;
    *) echo "::error::$name version is $relation, not an ordered release; refusing all stage writes" >&2; exit 1 ;;
  esac
done
[[ "$selected" == true ]] || { echo '::error::No selected service' >&2; exit 1; }
if [[ "$newer" == true ]]; then
  echo 'outcome=superseded' >>"$GITHUB_OUTPUT"
else
  echo 'current=true' >>"$GITHUB_OUTPUT"
fi
