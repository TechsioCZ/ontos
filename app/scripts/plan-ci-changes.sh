#!/usr/bin/env bash
# This preflight uses only Git and jq. Documentation must not install the app to discover it needs no app checks.
# A manual dispatch is a complete run, except a candidate/* dispatch whose workflow resolved a comparison point
# (CANDIDATE_DISPATCH=true with BASE_SHA set): it is classified like a pull request against that point.
set -euo pipefail

paths_file="${1:?Pass the changed-paths output file}"
: "${GITHUB_OUTPUT:?Actions output file is required}"
: >"$paths_file"

mode=full
reason='This event requires the complete suite.'
# The commit the diff was taken against, when there is one: the build shards start from the unit outputs of the run
# that proved it (scripts/ci/seed-units.sh).
compared=''
push_before="${BASE_SHA:-}"
if [[ "${QUEUE_PROVEN:-false}" == true && "${FORCE_FULL:-false}" != true ]]; then
  mode=proven
  reason="Run ${PROOF_RUN:-} already proved this exact commit."
elif [[ "${FORCE_FULL:-false}" != true &&
  ("${GITHUB_EVENT_NAME:-}" =~ ^(pull_request|merge_group|push)$ ||
  ("${GITHUB_EVENT_NAME:-}" == workflow_dispatch && "${CANDIDATE_DISPATCH:-false}" == true)) ]]; then
  # GitHub tests a pull request as its merge into the current base, the merge commit's first parent.
  # The event's base.sha is the fork point instead: it would count every change the base gained since then
  # as a change of this pull request.
  if [[ "${GITHUB_EVENT_NAME:-}" == pull_request ]]; then
    BASE_SHA=
    if git rev-parse --verify --quiet 'HEAD^2^{commit}' >/dev/null; then
      BASE_SHA="$(git rev-parse 'HEAD^1')"
    fi
  fi
  # A push with NEWEST_GREEN_BASE=true is on a branch without a merge queue. GitHub keeps
  # one pending run per concurrency group there, so the commit before the push may never have had a run, or a red
  # or cancelled one. Such a push compares with the newest commit whose push run of this workflow on this branch
  # succeeded: every green run compared with an earlier green commit, so the diff covers every commit not yet
  # proven. No such ancestor among the 100 newest push runs, or any failed lookup, leaves no base: every gate runs.
  # The list is read unfiltered by status: with `status=success` it omitted a run that had ended green 24 s before,
  # and a queued push run starts exactly when the one before it ends.
  if [[ "${GITHUB_EVENT_NAME:-}" == push && "${NEWEST_GREEN_BASE:-false}" == true ]]; then
    BASE_SHA=
    workflow_id="$(gh api "repos/${GITHUB_REPOSITORY:-}/actions/runs/${GITHUB_RUN_ID:-}" --jq '.workflow_id')" || workflow_id=''
    proven=''
    if [[ "$workflow_id" =~ ^[0-9]+$ ]] &&
      runs="$(gh api --method GET "repos/${GITHUB_REPOSITORY:-}/actions/workflows/$workflow_id/runs" \
        -f "branch=${GITHUB_REF_NAME:-}" -f event=push -f per_page=100)"; then
      proven="$(jq -r --arg branch "${GITHUB_REF_NAME:-}" --argjson workflow "$workflow_id" '.workflow_runs
        | sort_by(.created_at) | reverse | .[]
        | select(.workflow_id == $workflow and .event == "push" and .head_branch == $branch
          and .status == "completed" and .conclusion == "success")
        | .head_sha' <<<"$runs")" || proven=''
    fi
    while IFS= read -r sha; do
      if [[ "$sha" =~ ^[0-9a-f]{40}$ && "$sha" != "${HEAD_SHA:-}" ]] && git merge-base --is-ancestor "$sha" HEAD 2>/dev/null; then
        BASE_SHA="$sha"
        echo "Comparing with $sha, the newest commit of this branch whose push run of this workflow succeeded."
        break
      fi
    done <<<"$proven"
    if [[ -z "$BASE_SHA" ]]; then
      echo "::warning title=Complete suite::No green push run of this workflow is on an ancestor of this commit; every gate runs."
    fi
  fi
  if [[ "${BASE_SHA:-}" =~ ^[0-9a-f]{40}$ && "${HEAD_SHA:-}" =~ ^[0-9a-f]{40}$ ]] &&
    git cat-file -e "$BASE_SHA^{commit}" &&
    git cat-file -e "$HEAD_SHA^{commit}" &&
    [[ "$(git rev-parse HEAD)" == "$HEAD_SHA" ]] &&
    git merge-base --is-ancestor "$BASE_SHA" "$HEAD_SHA" &&
    git diff --name-only --no-renames -z "$BASE_SHA" "$HEAD_SHA" >"$paths_file"; then
    compared="$BASE_SHA"
    count=0
    documentation=true
    while IFS= read -r -d '' path; do
      count=$((count + 1))
      case "$path" in
        docs/* | CONTEXT-MAP.md | README.md | AGENTS.md) ;;
        *) documentation=false ;;
      esac
    done <"$paths_file"
    if [[ "$count" -gt 0 && "$documentation" == true ]]; then
      mode=docs
      reason='Every changed path is approved repository-root documentation.'
    elif [[ "$count" -gt 0 ]]; then
      mode=affected
      reason='Application impact must be resolved from the complete changed-path list.'
    else
      reason='An empty diff does not establish documentation-only impact.'
    fi
  else
    reason='The exact comparison is unavailable; the complete suite is required.'
  fi
fi

# Force changes the selected jobs, not which added lines the typecheck must cover. A candidate
# compares with its landed merge base even after fix commits. An absent comparison must not
# silently turn the required check into a global-only run or change the unit seed selection.
typecheck_base="$compared"
case "${GITHUB_EVENT_NAME:-}" in
  push)
    # A missing green run still requires every job and supplies no unit seed. Only the
    # added-line check may use the verified start of the entire push. For a new branch
    # or rewritten history use the oldest first-parent commit, never just HEAD^1.
    if [[ -z "$typecheck_base" && "$mode" == full && "${HEAD_SHA:-}" =~ ^[0-9a-f]{40}$ ]] &&
      [[ "$(git rev-parse HEAD)" == "$HEAD_SHA" && "$(git rev-parse --is-shallow-repository)" == false ]]; then
      if [[ "$push_before" =~ ^[0-9a-f]{40}$ && "$push_before" != "$HEAD_SHA" ]] &&
        git merge-base --is-ancestor "$push_before" "$HEAD_SHA" 2>/dev/null; then
        typecheck_base="$push_before"
      else
        root="$(git rev-list --first-parent --max-parents=0 "$HEAD_SHA")"
        if [[ "$root" =~ ^[0-9a-f]{40}$ && "$root" != "$HEAD_SHA" ]]; then
          typecheck_base="$root"
        fi
      fi
    fi
    ;;
  schedule | workflow_dispatch)
    if [[ "${CANDIDATE_DISPATCH:-false}" == true ]]; then
      if [[ "${BASE_SHA:-}" =~ ^[0-9a-f]{40}$ ]] && git merge-base --is-ancestor "$BASE_SHA" HEAD 2>/dev/null; then
        typecheck_base="$BASE_SHA"
      fi
    else
      typecheck_base="$(git rev-parse --verify --quiet 'HEAD^1^{commit}')" || typecheck_base=''
    fi
    ;;
esac
printf 'typecheck-base=%s\n' "$typecheck_base" >>"$GITHUB_OUTPUT"
printf 'mode=%s\n' "$mode" >>"$GITHUB_OUTPUT"
printf 'reason=%s\n' "$reason" >>"$GITHUB_OUTPUT"
printf 'base=%s\n' "$compared" >>"$GITHUB_OUTPUT"
if [[ "$mode" == docs || "$mode" == proven ]]; then
  jq -cn '{
    "workspace-gate":"skipped", "workspace-unit":"skipped", "workspace-unit-artifacts":"skipped",
    "static-contracts":"skipped", "format-and-lint":"skipped", "service-integration":"skipped",
    "node-artifact-build":"skipped"
  }' | sed 's/^/expected=/' >>"$GITHUB_OUTPUT"
  printf '%s=[]\n' source unit unit-artifacts integration integrationBrowser integrationOwners integrationTopology >>"$GITHUB_OUTPUT"
fi
printf '%s\n' "$reason"
