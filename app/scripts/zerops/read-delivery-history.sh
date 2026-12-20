#!/usr/bin/env bash
# Reads from GitHub what the stage delivery plan starts from (scripts/zerops/delivery-plan-cli.mts plan), as one JSON
# document on stdout. Run history, not Actions caches: a cache entry can be evicted at any time, a run cannot.
#
#   read-delivery-history.sh comparison >comparison.json
#   read-delivery-history.sh complete comparison.json >history.json
# Both use GH_TOKEN, GITHUB_REPOSITORY, GITHUB_RUN_NUMBER and RELEASE_SHA. The first snapshots the verified base
# and compare list. Lint selection and planning snapshot independently, so planning never waits for lint.
# Only the planner needs the later mutation lookups (74 s in run
# 45228629460), so those still overlap its root-importer install.
#
#   runs         this workflow's latest push and dispatch runs on the stage branch in this repository, its operator mode's
#                runs left out (null when the list cannot be read)
#   mutations    for every earlier run after the newest successful one: whether any attempt reached the step that
#                precedes every stage mutation (`mutated`, null when the outcome is unknown), and the services its
#                own plan artifact selected (`services`, null when unknown or not needed)
#   comparison   the commits from that successful run's head to this one, from the compare API: whether the base is
#                an ancestor, every changed path (renames as both names), and whether the list may be cut short
#                (null when the comparison cannot be read)
#
# Unreadable GitHub state is null and selects every service/file. A missing or invalid shared snapshot fails closed.
set -uo pipefail
: "${GITHUB_REPOSITORY:?GITHUB_REPOSITORY is required}"
: "${GITHUB_RUN_NUMBER:?GITHUB_RUN_NUMBER is required}"
: "${RELEASE_SHA:?RELEASE_SHA is required}"

workflow='.github/workflows/zerops-stage.yml'
branch='demo/sales-crm'
# delivery-plan.mts MUTATION_MARKER: the step right before the first secret sync or push of a run.
marker='Mark the actual deployment attempt'
# The run-name of the workflow's operator mode, which delivers nothing: such a run is never a base and changes no service.
operator_run='STABLE operator mode outbox-dead-delivery (delivers nothing)'
repository="repos/$GITHUB_REPOSITORY"
work="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/delivery-history.XXXXXX")" || exit 1
trap 'rm -rf "$work"' EXIT

empty() { jq -n '{runs: null, mutations: [], comparison: null}'; }

# The services of the run's own plan artifact (zerops-delivery-plan, uploaded before its first mutation).
planned_services() {
  local artifact
  artifact="$(gh api "$repository/actions/runs/$1/artifacts?name=zerops-delivery-plan" --jq '.artifacts[0].id // empty')" &&
    [ -n "$artifact" ] &&
    gh api "$repository/actions/artifacts/$artifact/zip" >"$work/plan-$1.zip" &&
    unzip -p "$work/plan-$1.zip" plan.json | jq -cse '
      if length == 1 and (.[0].services |
        type == "array" and length > 0 and all(.[]; IN("app", "storefront", "shop", "n1")))
      then .[0].services else error("no valid services after mutation") end'
}

# GitHub lists newest runs first. Read only through the first page containing our newest earlier
# success. A moving page boundary, missing page, or missing origin must never hide a later mutation.
read_runs() {
  local candidate id services
  local page=1 suffix='' total='' expected count offset=0
  local route="$repository/actions/workflows/zerops-stage.yml/runs?per_page=50"
  : >"$work/runs.jsonl" || exit 1
  while :; do
    gh api "$route$suffix" >"$work/page.json" || return 1
    jq -e '(.total_count | type == "number" and . >= 0 and floor == .) and
      (.workflow_runs | type == "array") and all(.workflow_runs[];
        (.id | type == "number") and (.event | type == "string") and
        (.run_number | type == "number") and (.head_branch | type == "string") and
        (.path | type == "string") and (.status | type == "string") and has("conclusion") and
        (if (.event == "push" or .event == "workflow_dispatch") then
          (.repository.id | type == "number") and (.head_repository.id | type == "number") and
          (.head_sha | type == "string" and test("^[a-f0-9]{40}\\z"))
        else true end))' "$work/page.json" >/dev/null || return 1
    expected="$(jq '.total_count' "$work/page.json")" || exit 1
    if [[ -z "$total" ]]; then total="$expected"; fi
    [[ "$expected" == "$total" ]] || return 1
    count="$(jq '.workflow_runs | length' "$work/page.json")" || exit 1
    ((count <= 50 && offset + count <= total && (count == 50 || offset + count == total))) || return 1
    jq -c --arg operator "$operator_run" '.workflow_runs[] | select((.event == "push" or .event == "workflow_dispatch") and
      .head_repository.id == .repository.id and .display_title != $operator) |
      {conclusion, event, head_branch, head_sha, id, path, run_attempt, run_number, status}' \
      "$work/page.json" >>"$work/runs.jsonl" || exit 1
    offset=$((offset + count))
    # A dispatch can verify only a subset. Inspect each candidate's persisted plan before
    # stopping pagination. Unknown artifacts cannot establish a global baseline.
    while :; do
      candidate="$(jq -sc --arg branch "$branch" --arg workflow "$workflow" --argjson n "$GITHUB_RUN_NUMBER" '
        map(select((.head_branch == $branch or (.head_branch | startswith("candidate/"))) and .path == $workflow and
          .run_number < $n and .status == "completed" and .conclusion == "success" and (.scoped != true))) |
        max_by(.run_number)' "$work/runs.jsonl")" || return 1
      [[ "$candidate" != null ]] || break
      [[ "$(jq -r '.event' <<<"$candidate")" == workflow_dispatch ]] || break 2
      id="$(jq -r '.id' <<<"$candidate")" || return 1
      services="$(planned_services "$id")" || return 1
      case "$services" in
        '["app","storefront","shop","n1"]') break 2 ;;
        '["app","storefront"]')
          jq -c --argjson id "$id" 'if .id == $id then .scoped = true else . end' "$work/runs.jsonl" >"$work/marked" &&
            mv "$work/marked" "$work/runs.jsonl" || return 1
          ;;
        *) return 1 ;;
      esac
    done
    if ((offset == total)); then break; fi
    page=$((page + 1))
    suffix="&page=$page"
  done
  jq -se 'map(.id) | length == (unique | length)' "$work/runs.jsonl" >/dev/null
}

mode="${1:?comparison or complete is required}"
case "$mode" in
  comparison)
    # Push and dispatch runs in this repository only: a pull request from a fork can name its branch demo/sales-crm and
    # run its own copy of this workflow, and both push and dispatch need write access here.
    if ! read_runs; then
      echo 'the run history could not be read; every service deploys' >&2
      empty
      exit $?
    fi
    jq -sc '.' "$work/runs.jsonl" >"$work/runs.json" || exit 1
    ;;
  complete)
    snapshot="${2:?the shared comparison snapshot is required}"
    jq -se 'length == 1 and (.[0] |
      has("runs") and has("comparison") and (.runs == null or (.runs | type == "array")))' "$snapshot" >/dev/null || exit 1
    no_runs="$(jq -c '.runs == null' "$snapshot")" || exit 1
    if [[ "$no_runs" == true ]]; then empty; exit $?; fi
    jq -c '.runs' "$snapshot" >"$work/runs.json" || exit 1
    jq -c '.comparison' "$snapshot" >"$work/comparison.json" || exit 1
    ;;
  *) echo "Unknown history operation: $mode" >&2; exit 1 ;;
esac

# This workflow's earlier runs on the branch, newest first, and the newest one that succeeded.
jq -c --arg branch "$branch" --arg workflow "$workflow" --argjson number "$GITHUB_RUN_NUMBER" \
  '[.[] | select((.head_branch == $branch or (.head_branch | startswith("candidate/"))) and .path == $workflow and .run_number < $number)] | sort_by(-.run_number)' \
  "$work/runs.json" >"$work/earlier.json" || exit 1
base="$(jq -c 'first(.[] | select(.scoped != true and .status == "completed" and .conclusion == "success")) // null' "$work/earlier.json")" || exit 1
if [ "$base" = null ]; then
  jq -n --slurpfile runs "$work/runs.json" '{runs: $runs[0], mutations: [], comparison: null}'
  exit $?
fi
base_number="$(jq -r '.run_number' <<<"$base")" || exit 1
base_sha="$(jq -r '.head_sha' <<<"$base")" || exit 1

if [[ "$mode" == comparison ]]; then
  # The changed files are listed on the first page for the whole comparison; per_page=1 keeps the commit list short.
  # GitHub lists at most 300 files, so a list of 300 or more may be cut short.
  # File status enum: GitHub REST OpenAPI components.schemas.diff-entry (also used by compare).
  # https://github.com/github/rest-api-description/blob/main/descriptions/api.github.com/api.github.com.json
  # previous_filename identifies renames; preserve copy origins too when supplied by GitHub.
  gh api "$repository/compare/$base_sha...$RELEASE_SHA?per_page=1" \
    --jq 'if (.files | type == "array") and
      all(.files[]; type == "object" and (.filename | type == "string" and length > 0) and
        (.status | IN("added", "removed", "modified", "renamed", "copied", "changed", "unchanged")) and
        (if .status == "renamed" then (.previous_filename | type == "string" and length > 0) else true end) and
        (if has("previous_filename") then (.previous_filename | type == "string" and length > 0) else true end))
      then . else error("unreadable comparison files") end'" | {base: \"$base_sha\", ancestor: (.status == \"ahead\" or .status == \"identical\"),
           changedPaths: ([.files[]? | .filename, (.previous_filename // empty)] | unique),
           truncated: ((.files | length) >= 300)}" >"$work/comparison.json" 2>/dev/null || printf 'null\n' >"$work/comparison.json" || exit 1
  jq -se 'length == 1 and (.[0] | type == "object" or . == null)' "$work/comparison.json" >/dev/null 2>&1 ||
    printf 'null\n' >"$work/comparison.json" || exit 1
  jq -n --slurpfile runs "$work/runs.json" --slurpfile comparison "$work/comparison.json" \
    '{runs: $runs[0], mutations: [], comparison: $comparison[0]}'
  exit $?
fi

# Did any attempt of the run reach the mutation marker? The jobs of every attempt, not only the latest one.
mutated() {
  local page=1 total='' response count expected suffix='' collected="$work/jobs-$1.jsonl"
  : >"$collected" || return 1
  while :; do
    response="$(gh api "$repository/actions/runs/$1/jobs?filter=all&per_page=100$suffix")" || return 1
    # Missing counts, jobs or step lists are not evidence that the marker was absent.
    jq -e '(.total_count | type == "number" and . >= 0 and floor == .) and
      (.jobs | type == "array" and length <= 100) and
      all(.jobs[]; (.id | type == "number") and (.steps | type == "array") and
        all(.steps[]; (.name | type == "string") and (.status | type == "string") and
          (.conclusion == null or (.conclusion | type == "string"))))' <<<"$response" >/dev/null || return 1
    expected="$(jq -r '.total_count' <<<"$response")" || return 1
    if [[ -z "$total" ]]; then total="$expected"; fi
    [[ "$total" == "$expected" ]] || return 1
    jq -c '.jobs[]' <<<"$response" >>"$collected" || return 1
    count="$(wc -l <"$collected" | tr -d ' ')" || return 1
    ((count <= total)) || return 1
    if ((count == total)); then break; fi
    # A short/missing page before total_count, or repeated IDs, cannot prove a negative.
    [[ "$(jq '.jobs | length' <<<"$response")" == 100 ]] || return 1
    page=$((page + 1))
    suffix="&page=$page"
  done
  jq -se --argjson total "$total" '([.[].id] | unique | length) == $total' "$collected" >/dev/null || return 1
  jq -s --arg marker "$marker" '[.[].steps[] |
    select(.name == $marker)] |
    if any(.[]; .conclusion == "success" or .status == "in_progress") then true
    elif all(.[]; has("conclusion") and (
      (.status == "queued" and .conclusion == null) or
      (.status == "completed" and (.conclusion | IN("action_required", "cancelled", "failure", "neutral", "skipped", "stale", "timed_out")))))
      then false
    else null end' "$collected"
}
# Keep the unbounded run and mutation lists in files, not in argv (which also has a per-argument limit on Linux).
: >"$work/mutations.jsonl" || exit 1
jq -r --argjson base "$base_number" '.[] | select(.run_number > $base) | .id' \
  "$work/earlier.json" >"$work/mutation-ids" || exit 1
while read -r id; do
  state="$(mutated "$id" 2>/dev/null)" || state=null
  case "$state" in true | false) ;; *) state=null ;; esac
  if [[ "$state" != true ]] || ! planned_services "$id" >"$work/services.json" 2>/dev/null; then
    printf 'null\n' >"$work/services.json" || exit 1
  fi
  jq -nc --argjson id "$id" --argjson mutated "$state" --slurpfile services "$work/services.json" \
    '{runId: $id, mutated: $mutated, services: $services[0]}' >>"$work/mutations.jsonl" || exit 1
done <"$work/mutation-ids"

jq -n --slurpfile runs "$work/runs.json" --slurpfile mutations "$work/mutations.jsonl" \
  --slurpfile comparison "$work/comparison.json" \
  '{runs: $runs[0], mutations: $mutations, comparison: $comparison[0]}'
