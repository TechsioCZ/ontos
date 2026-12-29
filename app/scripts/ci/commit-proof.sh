#!/usr/bin/env bash
# A push to a branch without a merge queue (the demo trunk) may land a commit that a candidate/* dispatch of this same
# workflow already proved. The record and its readers share one format:
#
#   record <file>  In a candidate/* dispatch's ci-plan job: what its plan compared with (HEAD_SHA, BASE_REF, BASE_SHA,
#                  PLAN_MODE) as JSON. The workflow publishes the file as this run's ci-comparison artifact.
#   find           In a push's queue-proof job: proven=true and run=<url> only when all of these hold, else proven=false.
#     1. A completed, successful workflow_dispatch run of this workflow file on a candidate/* branch has head_sha equal
#        to the pushed commit: the same tree and the same workflow definition. A cancelled run, a rerun whose final
#        conclusion is not success, a run of another workflow, event or branch never counts.
#     2. That run's own ci-comparison artifact says it planned against this branch (base-ref) and either ran a full
#        plan, or an affected or scoped plan that compared with exactly the commit the push starts from (BEFORE_SHA).
#        A full plan runs every gate whatever it compared with, so a forced-full run, which records no base, counts:
#        plan-ci-checks.mts gives it the whole matrices. A narrowed plan's base is git merge-base, an ancestor of the pushed
#        commit, so base == BEFORE_SHA also makes the push a fast-forward from it. Another base-ref, a narrowed plan
#        against an older merge base or none, a docs or a proven plan never counts.
#     3. The commit the push starts from is green: the newest push run of this workflow on this branch for it
#        succeeded (its own gates, or a proof by these same rules). Red, unfinished or no run at all: the gates run,
#        because the next planner would compare with the last green push and re-test the unfixed part.
#   Every failed lookup is no proof: the gates run, and this step never fails the job.
#   find-demo-full In a demo push only, reuse a completed full demo/candidate dispatch of this exact SHA with all STABLE shards.
#                  Wait only for an executing full plan; a missing/non-executing run gets bounded discovery grace.
#   require-full   Before stage delivery: require a successful demo trunk or candidate dispatch of the canonical workspace gates
#                  workflow on RELEASE_SHA and its full plan record. A full plan proves the whole commit regardless
#                  of the base, so no previous push is consulted. While the newest eligible run of the commit is
#                  still queued or running, wait for its verdict (PROOF_WAIT_SECONDS, default 2700, polling every
#                  PROOF_POLL_SECONDS, default 20), then judge by the same rules. Without proof, fail the delivery
#                  job. With proof, print run_id=<the proving run> to GITHUB_OUTPUT: the delivery takes that run's
#                  STABLE unit builds.
#
# Only jobs of a run can upload artifacts into it, and the run is found by workflow id, event, branch, commit and
# conclusion, so the record was written by the workflow file at this very commit.
set -euo pipefail

readonly RECORD_ARTIFACT=ci-comparison
readonly RECORD_FILE=comparison.json
readonly GATES_WORKFLOW=ultramodern-workspace-gates.yml
scratch=''

record() {
  local file="${1:?Pass the record file}"
  : "${HEAD_SHA:?The planned commit is required}"
  : "${PLAN_MODE:?The plan mode is required}"
  mkdir -p "$(dirname "$file")"
  jq -n --arg head "$HEAD_SHA" --arg baseRef "${BASE_REF:-}" --arg base "${BASE_SHA:-}" --arg mode "$PLAN_MODE" \
    '{head: $head, "base-ref": $baseRef, base: $base, mode: $mode}' >"$file"
  echo "Recorded the comparison of $HEAD_SHA: $(jq -c . "$file")"
}

unproven() {
  echo "$1 The gates run."
  printf 'proven=false\n' >>"$GITHUB_OUTPUT"
  exit 0
}

candidate_runs() {
  local repository="$1" workflow_id="$2" head="$3" selection="$4" dispatches
  dispatches="$(gh api --method GET "repos/$repository/actions/workflows/$workflow_id/runs" \
    -f event=workflow_dispatch -f "head_sha=$head" -f per_page=100)" || return 1
  jq -rs --arg sha "$head" --argjson workflow "$workflow_id" --arg selection "$selection" '
    def ordered_run:
      try ((.id | type == "number") and .id > 0 and .id <= 9007199254740991 and (.id | floor) == .id
        and (.created_at | type == "string")
        and (.created_at as $created | ($created | fromdateiso8601 | todateiso8601) == $created)) catch false;
    if length == 1 and (.[0].workflow_runs | type == "array") then .[0].workflow_runs
    else error("Invalid workflow runs response") end
    | map(select(.workflow_id == $workflow and .event == "workflow_dispatch" and .head_sha == $sha
      and ((.head_branch | strings | test("^candidate/.+"))
        or ($selection == "all" and .head_branch == "demo/sales-crm"))))
    | if $selection == "all" and any(.[]; ordered_run | not)
      then error("Invalid candidate run identity or chronology") else . end
    | sort_by([.created_at, .id]) | reverse | .[] | select((.id | type) == "number" and .id > 0 and (.id | floor) == .id)
    | select($selection == "all" or (.status == "completed" and .conclusion == "success"))
    | if $selection == "all" then [.id, .html_url, .status, .conclusion] else [.id, .html_url] end
    | @tsv' <<<"$dispatches"
}

candidate_record() {
  local repository="$1" head="$2" run_id="$3" url="$4" artifacts artifact
  artifacts="$(gh api --method GET "repos/$repository/actions/runs/$run_id/artifacts" -f "name=$RECORD_ARTIFACT")" || {
    echo "The artifacts of $url are unreadable; it does not count." >&2
    return 1
  }
  artifact="$(jq -rs --arg name "$RECORD_ARTIFACT" --arg sha "$head" --argjson run "$run_id" '
    select(length == 1 and (.[0].artifacts | type == "array"))
    | [.[0].artifacts[] | select(.name == $name and .expired == false and .workflow_run.id == $run
      and .workflow_run.head_sha == $sha and (.id | type) == "number")]
    | first | .id // empty' <<<"$artifacts")" || artifact=''
  if [[ ! "$artifact" =~ ^[1-9][0-9]*$ ]]; then
    echo "$url left no $RECORD_ARTIFACT record of what it compared with; it does not count." >&2
    return 1
  fi
  if ! gh api "repos/$repository/actions/artifacts/$artifact/zip" >"$scratch/record.zip" ||
    ! unzip -p "$scratch/record.zip" "$RECORD_FILE"; then
    echo "The $RECORD_ARTIFACT record of $url is unreadable; it does not count." >&2
    return 1
  fi
}

find_proof() {
  : "${GITHUB_OUTPUT:?Actions output file is required}"
  local repository="${GITHUB_REPOSITORY:-}" branch="${GITHUB_REF_NAME:-}" head="${GITHUB_SHA:-}" before="${BEFORE_SHA:-}"
  if [[ ! "$head" =~ ^[0-9a-f]{40}$ || ! "$before" =~ ^[0-9a-f]{40}$ || "$before" == "$(printf '0%.0s' {1..40})" ]]; then
    unproven "This push names no earlier commit of $branch to start from."
  fi
  local workflow_id
  workflow_id="$(gh api "repos/$repository/actions/runs/${GITHUB_RUN_ID:-}" --jq '.workflow_id')" || workflow_id=''
  [[ "$workflow_id" =~ ^[0-9]+$ ]] || unproven 'The workflow of this run is unreadable.'

  # Rule 3: the newest push run of the previous head on this branch, by creation time, must have succeeded.
  local previous verdict
  previous="$(gh api --method GET "repos/$repository/actions/workflows/$workflow_id/runs" \
    -f "branch=$branch" -f event=push -f "head_sha=$before" -f per_page=100)" ||
    unproven "The push runs of $before are unreadable."
  verdict="$(jq -r --arg branch "$branch" --arg sha "$before" --argjson workflow "$workflow_id" '[.workflow_runs[]
    | select(.workflow_id == $workflow and .event == "push" and .head_branch == $branch and .head_sha == $sha)]
    | sort_by(.created_at) | last // {} | "\(.status // "none")/\(.conclusion // "none")"' <<<"$previous")" ||
    unproven "The push runs of $before are unreadable."
  [[ "$verdict" == completed/success ]] ||
    unproven "The push starts from $before, whose newest push run on $branch is $verdict, not green."

  # Rule 1: successful candidate dispatches of this workflow on this exact commit, newest first.
  local candidates
  candidates="$(candidate_runs "$repository" "$workflow_id" "$head" successful)" ||
    unproven "The candidate runs of $head are unreadable."
  [[ -n "$candidates" ]] || unproven "No successful candidate/* dispatch of this workflow ran on $head."

  # Rule 2: the candidate's own record of what it compared with.
  local run_id url record
  scratch="$(mktemp -d)"
  trap 'rm -rf "$scratch"' EXIT
  while IFS=$'\t' read -r run_id url; do
    record="$(candidate_record "$repository" "$head" "$run_id" "$url")" || continue
    if jq -e --arg sha "$head" --arg branch "$branch" --arg before "$before" '.head == $sha and ."base-ref" == $branch
      and (.mode == "full" or (.base == $before and (.mode == "affected" or .mode == "scoped")))' <<<"$record" >/dev/null 2>&1; then
      local plan message
      plan="$(jq -r 'if .mode == "full" then "full plan ran every gate" else "\(.mode) plan compared with \(."base-ref") at \(.base)" end' <<<"$record")"
      message="Run $url already proved $head: a successful candidate dispatch of this workflow on this exact commit, whose $plan; $before, the commit this push starts from, is green. The gates are skipped."
      echo "$message"
      printf '## Proven commit\n\n%s\n' "$message" >>"${GITHUB_STEP_SUMMARY:-/dev/null}"
      printf 'proven=true\nrun=%s\n' "$url" >>"$GITHUB_OUTPUT"
      return 0
    fi
    echo "$url recorded $(jq -c . <<<"$record" 2>/dev/null || echo 'an unreadable comparison'), not $branch at $before; it does not count."
  done <<<"$candidates"
  unproven "No candidate run of $head compared with $branch at $before."
}

# Demo dispatches receive a separate concurrency group only when forced full. Never
# wait the long interval for a queued dispatch (it may share our own group), or for
# an executing dispatch until its own exact full comparison record shows real progress.
find_demo_full() {
  : "${GITHUB_OUTPUT:?Actions output file is required}"
  local repository="${GITHUB_REPOSITORY:-}" head="${GITHUB_SHA:-}" before="${BEFORE_SHA:-}"
  [[ "${GITHUB_EVENT_NAME:-}" == push && "${GITHUB_REF_NAME:-}" == demo/sales-crm ]] ||
    unproven 'Full demo dispatch reuse is only for pushes to demo/sales-crm.'
  [[ "${STABLE_BUILD_SHARDS:-}" =~ ^[1-9][0-9]?$ ]] || unproven 'The STABLE shard count is missing or invalid.'
  # Unlike a narrowed candidate proof, a complete same-SHA full run covers
  # all changes since the last green push even if the immediate parent is red.
  [[ "$head" =~ ^[0-9a-f]{40}$ && "$before" =~ ^[0-9a-f]{40}$ &&
      "$before" != "$(printf '0%.0s' {1..40})" ]] ||
    unproven 'The demo push has no earlier commit to start from.'
  local workflow_id
  workflow_id="$(gh api "repos/$repository/actions/runs/${GITHUB_RUN_ID:-}" --jq '.workflow_id')" ||
    unproven 'The workflow of this run is unreadable.'
  [[ "$workflow_id" =~ ^[0-9]+$ ]] || unproven 'The workflow of this run is unreadable.'
  local grace="${DEMO_PROOF_GRACE_SECONDS:-120}" wait="${DEMO_PROOF_WAIT_SECONDS:-1920}" poll="${DEMO_PROOF_POLL_SECONDS:-20}"
  [[ "$grace" =~ ^[0-9]+$ && "$wait" =~ ^[0-9]+$ && "$poll" =~ ^[1-9][0-9]*$ ]] ||
    unproven 'The demo proof polling settings are invalid.'
  local discovery_deadline=$((SECONDS + grace)) finish_deadline=$((SECONDS + wait))
  local proven_plan='' runs run_id url status conclusion artifacts record
  scratch="$(mktemp -d)"
  trap 'rm -rf "$scratch"' EXIT
  while :; do
    runs="$(candidate_runs "$repository" "$workflow_id" "$head" all)" ||
      unproven "The demo dispatches of $head are unreadable."
    IFS=$'\t' read -r run_id url status conclusion <<<"${runs%%$'\n'*}"
    if [[ "$status" == completed && "$conclusion" != success ]]; then
      unproven "The newest release dispatch of $head ended in $conclusion."
    fi
    if [[ "$status" == completed || "$status" == in_progress ]]; then
      if [[ "$proven_plan" != "$run_id" || "$status" == completed ]]; then
        proven_plan=''
        if record="$(candidate_record "$repository" "$head" "$run_id" "$url")" &&
          jq -es --arg sha "$head" 'length == 1 and (.[0] | .head == $sha
            and ."base-ref" == "demo/sales-crm" and .base == "" and .mode == "full")' <<<"$record" >/dev/null 2>&1; then
          proven_plan="$run_id"
        fi
      fi
      if [[ "$status" == completed ]]; then
        [[ "$proven_plan" == "$run_id" ]] || unproven "$url has no valid full demo plan."
        artifacts="$(gh api --method GET "repos/$repository/actions/runs/$run_id/artifacts" -f per_page=100)" ||
          unproven "The build artifacts of $url are unreadable."
        jq -es --arg sha "$head" --argjson run "$run_id" --argjson shards "$STABLE_BUILD_SHARDS" 'length == 1 and (.[0].artifacts
          | map(select(.expired == false and .workflow_run.id == $run and .workflow_run.head_sha == $sha))
          | map(.name) as $names | all(range(0; $shards); ("zerops-units-" + tostring) as $name
            | ($names | map(select(. == $name)) | length) == 1))' <<<"$artifacts" >/dev/null 2>&1 ||
          unproven "$url does not have all $STABLE_BUILD_SHARDS current STABLE shards."
        echo "$url passed full workspace gates and produced all STABLE shards for $head."
        printf 'proven=true\nrun=%s\n' "$url" >>"$GITHUB_OUTPUT"
        return 0
      fi
    else
      proven_plan=''
    fi
    (( SECONDS < finish_deadline )) || unproven 'The full demo dispatch did not finish in time.'
    if [[ -z "$proven_plan" ]] && (( SECONDS >= discovery_deadline )); then
      unproven 'No independently executing full demo plan was found.'
    fi
    echo "Waiting for full demo proof on $head (run ${run_id:-not yet visible})."
    sleep "$poll"
  done
}

full_proof_missing() {
  echo "::error title=Stage delivery blocked::$1 Require a successful full $GATES_WORKFLOW dispatch on demo/sales-crm or candidate/* for the exact delivery commit." >&2
  exit 1
}

require_full_proof() {
  local repository="${GITHUB_REPOSITORY:-}" head="${RELEASE_SHA:-}"
  local wait_seconds="${PROOF_WAIT_SECONDS:-2700}" poll_seconds="${PROOF_POLL_SECONDS:-20}"
  [[ -n "$repository" && "$head" =~ ^[0-9a-f]{40}$ && "$head" != "$(printf '0%.0s' {1..40})" ]] ||
    full_proof_missing 'The delivery repository or commit is missing or invalid.'
  [[ "$wait_seconds" =~ ^[0-9]+$ && "$poll_seconds" =~ ^[1-9][0-9]*$ ]] ||
    full_proof_missing 'PROOF_WAIT_SECONDS and PROOF_POLL_SECONDS must be whole seconds.'

  # Look up the non-delivery workflow by its canonical file, not this stage run's workflow or a display name.
  local workflow workflow_id candidates run_id url status conclusion record deadline
  workflow="$(gh api "repos/$repository/actions/workflows/$GATES_WORKFLOW")" ||
    full_proof_missing 'The workspace gates workflow is unreadable.'
  workflow_id="$(jq -ers --arg path ".github/workflows/$GATES_WORKFLOW" 'select(length == 1)
    | .[0] | select(.path == $path) | .id | select(type == "number" and . > 0 and floor == .)' <<<"$workflow")" ||
    full_proof_missing 'The workspace gates workflow is unrecognized.'
  # The newest eligible run still working gets its verdict before the rules below judge the list.
  deadline=$((SECONDS + wait_seconds))
  while :; do
    candidates="$(candidate_runs "$repository" "$workflow_id" "$head" all)" ||
      full_proof_missing "The candidate runs of $head are unreadable."
    [[ -n "$candidates" ]] || full_proof_missing "No successful workspace gates release dispatch ran on $head."
    IFS=$'\t' read -r run_id url status conclusion <<<"${candidates%%$'\n'*}"
    if [[ "$status" == completed ]] || ((SECONDS >= deadline)); then break; fi
    echo "Run $url is $status on $head; waiting for its verdict ($((deadline - SECONDS)) s left)."
    sleep "$poll_seconds"
  done

  # A full success supersedes earlier failures, but cannot hide a newer failed, cancelled or unfinished run.
  # A later narrowed success does not supersede an intervening failure either. The workspace-gates job verifies
  # every selected job; success and its own full record are both required to prove the complete suite.
  scratch="$(mktemp -d)"
  trap 'rm -rf "$scratch"' EXIT
  while IFS=$'\t' read -r run_id url status conclusion; do
    [[ "$status" == completed && "$conclusion" == success ]] ||
      full_proof_missing "Run $url is $status/${conclusion:-none}, newer than any available full success."
    record="$(candidate_record "$repository" "$head" "$run_id" "$url")" || continue
    if jq -es --arg sha "$head" 'length == 1 and (.[0] | .head == $sha and .mode == "full"
      and (."base-ref" | type == "string") and (.base | strings | . == "" or test("^[0-9a-f]{40}$")))' \
      <<<"$record" >/dev/null 2>&1; then
      echo "Run $url passed full workspace gates on $head."
      if [[ -n "${GITHUB_OUTPUT:-}" ]]; then printf 'run_id=%s\n' "$run_id" >>"$GITHUB_OUTPUT"; fi
      return 0
    fi
    echo "$url has no valid full plan record for $head; it does not count." >&2
  done <<<"$candidates"
  full_proof_missing "No successful release run proved all workspace gates on $head."
}

case "${1:-}" in
  record) record "${2:-}" ;;
  find) find_proof ;;
  find-demo-full) find_demo_full ;;
  require-full) require_full_proof ;;
  *)
    echo 'Usage: commit-proof.sh record <file> | find | find-demo-full | require-full' >&2
    exit 2
    ;;
esac
