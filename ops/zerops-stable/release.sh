#!/usr/bin/env bash
# Release one CI-proven commit to STABLE (.github/workflows/zerops-stage.yml) from the operator's machine.
#
#   ops/zerops-stable/release.sh [--resume] <candidate/branch | 40-hex SHA on demo/sales-crm>
#   ops/zerops-stable/release.sh --resume --reviewed-transition FILE <40-hex SHA on demo/sales-crm>
#
# 1. The commit is the candidate branch's head, or a SHA already on demo/sales-crm.
# 2. The trunk lands before proof: a commit already on it stays as it is; a commit ahead fast-forwards it. If the trunk
#    moved and the candidate branch is checked out and clean, the driver rebases the branch on the trunk and lands the
#    result. Once the commit is on the trunk, later trunk pushes do not invalidate it (the stage workflow accepts an
#    ancestor through `sha`).
# 3. Its proof is the newest workspace-gates candidate dispatch of exactly that landed commit. With none (or only a
#    failed or cancelled one) and a branch given, it dispatches one (force-ci-full, keep, base-ref demo/sales-crm). It
#    waits for the verdict; a red run gets one rerun of its failed jobs (hangs and stalled downloads), then a red
#    verdict stops.
# 4. It enables the stage workflow, dispatches it for the proven SHA, waits for the run, prints its failed jobs and
#    steps and its run view (jobs, annotations), and restores a disabled workflow only when idle.
# 5. After a green release it prints the active version of the four STABLE services (needs a Zerops token: ZEROPS_TOKEN
#    or the file ZEROPS_PAT_FILE, default ~/.config/ontos-zerops/pat).
#
# The stage workflow itself refuses an unproven or off-trunk commit (commit-proof.sh require-full, the compare check);
# this script never dispatches for a commit whose proof is not green.
# Needs gh (authenticated, repo admin for enable/disable), git and jq. Run from any clone of the repository.
set -euo pipefail

repo="${RELEASE_REPO:-TechsioCZ/ontos}"
trunk=demo/sales-crm
gates=ultramodern-workspace-gates.yml
stage=zerops-stage.yml
resume=false
if [[ ${1:-} == --resume ]]; then resume=true; shift; fi
review=''
if [[ ${1:-} == --reviewed-transition ]]; then
  # Never rebase, land, or re-prove a different build under an operator's review.
  if ! $resume || [[ $# != 3 || ! $3 =~ ^[0-9a-f]{40}$ ]]; then
    echo 'A reviewed transition requires --resume --reviewed-transition FILE <exact released SHA>' >&2
    exit 1
  fi
  review="$(jq -ces '
    def digest: type == "string" and test("^[0-9a-f]{64}$");
    select(length == 1) | .[0] |
    select(keys == ["approvedRevision","missingFromBuild","predecessorDigest","successorDigest"] and
      (.approvedRevision | digest) and (.predecessorDigest | digest) and (.successorDigest | digest) and
      (.missingFromBuild | type == "array" and length > 0 and all(.[]; type == "string" and length > 0)))' <"$2")" ||
    { echo 'Invalid reviewed transition' >&2; exit 1; }
  shift 2
fi
target="${1:?usage: release.sh [--resume] <candidate/branch | SHA on demo/sales-crm>}"
trunk_attempts="${RELEASE_TRUNK_ATTEMPTS:-20}"

say() { printf '%s %s\n' "$(date -u +%H:%M:%S)" "$*"; }
stop() { say "STOP: $*" >&2; exit 1; }
[[ "$trunk_attempts" =~ ^[1-9][0-9]*$ ]] || stop "RELEASE_TRUNK_ATTEMPTS must be a positive integer"
# compare <base> <head>: identical, ahead (head contains base), behind (base contains head) or diverged.
compare() { gh api "repos/$repo/compare/$1...$2" --jq .status; }
conclusion() { gh api "repos/$repo/actions/runs/$1" --jq '.status + "/" + (.conclusion // "-")'; }
failures() {
  gh api --paginate "repos/$repo/actions/runs/$1/jobs?per_page=100" --jq '.jobs[]
    | select(.conclusion == "failure" or .conclusion == "cancelled" or .conclusion == "timed_out")
    | "  job: \(.name) (\(.conclusion))", (.steps[]? | select(.conclusion == "failure") | "    step: \(.name)")'
}
# Waits on the run's real state: `gh run watch` returns at once for a run that is still queued, so poll the API.
wait_run() {
  until [ "$(gh api "repos/$repo/actions/runs/$1" --jq .status 2>/dev/null)" = completed ]; do sleep 15; done
  conclusion "$1"
}
# The run id of a `gh workflow run`: from the URL it prints, else the one dispatch of that workflow since `since`.
dispatched_run() {
  local printed="$1" workflow="$2" since="$3" ids
  if [[ "$printed" =~ /actions/runs/([0-9]+) ]]; then
    echo "${BASH_REMATCH[1]}"
    return
  fi
  for _ in $(seq 1 24); do
    ids="$(gh api "repos/$repo/actions/workflows/$workflow/runs?event=workflow_dispatch&per_page=10" \
      --jq "[.workflow_runs[] | select(.created_at >= \"$since\") | .id] | map(tostring) | join(\" \")")"
    if [ -n "$ids" ]; then
      [[ "$ids" != *' '* ]] || stop "several $workflow dispatches since $since ($ids); cannot tell which is this one"
      echo "$ids"
      return
    fi
    sleep 5
  done
  stop "the $workflow dispatch since $since did not appear"
}

# 1. The commit.
branch=''
if [[ "$target" =~ ^[0-9a-f]{40}$ ]]; then
  sha="$target"
else
  branch="$target"
  [[ "$branch" == candidate/* ]] || stop "the branch must be a candidate/* branch, not $branch"
  sha="$(gh api "repos/$repo/branches/$branch" --jq .commit.sha)"
fi
say "release commit $sha${branch:+ ($branch)}"

# 2. Land the commit on the trunk before its proof. Later trunk pushes then leave it as an ancestor that the stage
#    workflow can still release. A concurrent push before landing is resolved by rebasing the candidate and trying
#    again; once the commit is on the trunk, no further proof invalidation is possible.
integrate() {
  local attempt=1 head position current new_sha push_source
  while (( attempt <= trunk_attempts )); do
    head="$(gh api "repos/$repo/branches/$trunk" --jq .commit.sha)"
    position="$(compare "$head" "$sha")"
    case "$position" in
      identical | behind)
        say "$sha is on $trunk (head $head)"
        return 0
        ;;
      ahead)
        git fetch -q origin "$sha"
        # Use a real local branch as the push source when it points at the commit, so the repository's pre-push
        # gate can verify the exact head being sent instead of rejecting a raw-SHA push.
        push_source="$sha"
        current="$(git symbolic-ref --quiet --short HEAD || true)"
        if [ -n "$current" ] && [ "$(git rev-parse --verify --quiet "refs/heads/$current")" = "$sha" ]; then
          push_source="refs/heads/$current"
        fi
        if ! git push origin "$push_source:refs/heads/$trunk"; then
          say "push rejected; checking whether another push included $sha"
        fi
        head="$(git ls-remote origin "refs/heads/$trunk" | cut -f1)"
        position="$(compare "$head" "$sha")"
        if [ "$position" = identical ] || [ "$position" = behind ]; then
          say "$trunk contains $sha (head $head)"
          return 0
        fi
        [ "$position" = ahead ] ||
          say "trunk moved to $head during the push; retrying the rebase"
        if [ "$position" = ahead ]; then
          stop "pushing $sha to $trunk was rejected while the trunk still lacks it"
        fi
        ;;
    esac

    [ -n "$requested_branch" ] || stop "$sha is $position against $trunk ($head), and no candidate branch was named for rebase"
    current="$(git symbolic-ref --quiet --short HEAD || true)"
    [ "$current" = "$branch" ] ||
      stop "cannot rebase $branch automatically: check out $branch in a clean worktree"
    [ "$(git rev-parse HEAD)" = "$sha" ] ||
      stop "cannot rebase $branch automatically: local head is not $sha"
    [ -z "$(git status --porcelain=v1 --untracked-files=no)" ] ||
      stop "cannot rebase $branch automatically: working tree has local changes"
    git fetch -q origin "$trunk"
    if ! git rebase "origin/$trunk"; then
      git rebase --abort >/dev/null 2>&1 || true
      stop "rebasing $branch onto $trunk failed; resolve the conflicts and rerun"
    fi
    new_sha="$(git rev-parse HEAD)"
    [ "$new_sha" != "$sha" ] || stop "rebasing $branch onto $trunk produced no new commit"
    git push --force-with-lease="refs/heads/$branch:$sha" origin "refs/heads/$branch:refs/heads/$branch" ||
      stop "pushing rebased $branch ($new_sha) was rejected"
    sha="$new_sha"
    say "rebased $branch onto $trunk as $sha"
    attempt=$((attempt + 1))
  done
  stop "could not land $sha on $trunk after $trunk_attempts attempts; trunk kept changing"
}

# 3. The proof.
newest_proof() {
  gh api "repos/$repo/actions/workflows/$gates/runs?event=workflow_dispatch&head_sha=$sha&per_page=20" \
    --jq '[.workflow_runs[] | select(.head_branch | startswith("candidate/"))] | sort_by(.created_at) | last | .id // empty'
}
require_full() {
  GITHUB_REPOSITORY="$repo" RELEASE_SHA="$sha" PROOF_WAIT_SECONDS=0 GITHUB_OUTPUT='' \
    bash "$(dirname "$0")/../../app/scripts/ci/commit-proof.sh" require-full
}
prove() {
  local run since printed verdict
  run="$(newest_proof)"
  if [ -n "$run" ] && [[ "$(conclusion "$run")" =~ ^completed/(failure|cancelled|timed_out)$ ]]; then
    say "proof run $run is $(conclusion "$run"); not reused"
    run=''
  fi
  if [ -z "$run" ]; then
    [ -n "$requested_branch" ] || stop "no candidate proof of $sha, and only a candidate branch can be proven: push one there"
    since="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    printed="$(gh workflow run "$gates" -R "$repo" --ref "$branch" \
      -f force-ci-full=true -f keep=true -f base-ref="$trunk" 2>&1)" || stop "candidate CI dispatch failed: $printed"
    run="$(dispatched_run "$printed" "$gates" "$since")"
    say "dispatched candidate CI run $run"
  fi
  say "waiting for candidate CI run $run (https://github.com/$repo/actions/runs/$run)"
  verdict="$(wait_run "$run")"
  if [ "$verdict" != completed/success ]; then
    say "candidate CI $verdict:"
    failures "$run"
    say "rerunning its failed jobs once"
    gh run rerun "$run" -R "$repo" --failed >/dev/null
    for _ in $(seq 1 60); do
      [ "$(gh api "repos/$repo/actions/runs/$run" --jq .status)" = completed ] || break
      sleep 5
    done
    verdict="$(wait_run "$run")"
    [ "$verdict" = completed/success ] || { failures "$run"; stop "candidate CI is $verdict after one rerun"; }
  fi
  [ "$(gh api "repos/$repo/actions/runs/$run" --jq .head_sha)" = "$sha" ] || stop "run $run is not on $sha"
  require_full || stop "no full candidate proof of $sha"
  say "proven by run $run"
}

# A SHA dispatch uses the proof's branch, not the trunk. Keep SHA-only integration read-only.
requested_branch="$branch"
if [ -z "$branch" ]; then
  branch="$(gh api "repos/$repo/actions/runs/$(newest_proof)" --jq .head_branch)"
  [[ "$branch" == candidate/* ]] || stop "no candidate ref for $sha"
fi
policies="$(gh api --paginate "repos/$repo/environments/stage-edge/deployment-branch-policies?per_page=100")" ||
  stop "cannot read stage-edge branch policies for $branch"
jq -es --arg branch "$branch" 'any(.[].branch_policies[]; .type == "branch" and .name == $branch)' <<<"$policies" >/dev/null ||
  stop "$branch is not explicitly allowed to deploy to stage-edge; check deployment branch policies"

if [ -z "$review" ]; then integrate; fi
if $resume && require_full; then
  say "resuming with full proof of $sha"
elif [ -n "$review" ]; then
  stop "no full candidate proof of reviewed commit $sha"
else
  prove
fi

# The commit is on the trunk and its full proof is green. A trunk push during proof moved only its head; the proven
# commit is still an ancestor and remains releasable.
head="$(gh api "repos/$repo/branches/$trunk" --jq .commit.sha)"
position="$(compare "$head" "$sha")"
case "$position" in
  identical | behind) say "$sha is on $trunk (head $head)" ;;
  *) stop "$sha is $position against $trunk ($head) after proof; refusing release" ;;
esac

[ "$(gh api "repos/$repo/branches/$branch" --jq .commit.sha)" = "$sha" ] || stop "$branch no longer points at $sha"

# 4. The release.
# Inspect all pages: a permanent jobless queue is not evidence that the lane is busy.
active_delivery() {
  local rows id stale jobs
  rows="$(gh api --paginate "repos/$repo/actions/workflows/$stage/runs?per_page=100" |
    jq -r '.workflow_runs[] | select(.status != "completed") |
      [.id, ((.status == "queued" or .status == "pending") and
        (.created_at | fromdateiso8601) < (now - 900))] | @tsv')" || return 1
  while read -r id stale; do
    [ -n "$id" ] || continue
    if [ "$stale" = true ]; then
      jobs="$(gh api "repos/$repo/actions/runs/$id/jobs?per_page=1" --jq .total_count)" || return 1
      [ "$jobs" != 0 ] || continue
    fi
    echo "https://github.com/$repo/actions/runs/$id"
    return 0
  done <<<"$rows"
}
require_idle() {
  local active
  active="$(active_delivery)" || stop "cannot verify stage delivery queue"
  [ -z "$active" ] || stop "another stage delivery is active: $active"
}
disable() {
  local active
  if ! active="$(active_delivery)"; then
    say "WARNING: cannot verify stage queue; leaving workflow enabled"
  elif [ -n "$active" ]; then
    say "leaving workflow enabled for $active"
  elif gh workflow disable "$stage" -R "$repo"; then
    say "stage workflow disabled"
  else
    say "WARNING: could not disable $stage"
  fi
}
require_idle
state="$(gh api "repos/$repo/actions/workflows/$stage" --jq .state)"
case "$state" in
  disabled_manually)
    gh workflow enable "$stage" -R "$repo"
    trap disable EXIT
    require_idle
    ;;
  active) ;;
  *) stop "cannot dispatch $stage in state $state" ;;
esac
since="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
dispatch=(-f sha="$sha")
if [ -n "$review" ]; then dispatch+=(-f "reviewed_transition=$review"); fi
printed="$(gh workflow run "$stage" -R "$repo" --ref "$branch" "${dispatch[@]}" 2>&1)" || stop "stage dispatch failed: $printed"
release="$(dispatched_run "$printed" "$stage" "$since")"
say "waiting for stage run $release (https://github.com/$repo/actions/runs/$release)"
verdict="$(wait_run "$release")"
gh run view "$release" -R "$repo" || true
if [ "$verdict" != completed/success ]; then
  failures "$release"
  case "$verdict" in
    completed/cancelled) stop "stage run $release was cancelled or replaced by a newer delivery" ;;
    *) stop "stage run $release was refused or failed ($verdict); check stage-edge and run annotations" ;;
  esac
fi
[ "$(gh api "repos/$repo/actions/runs/$release" --jq .head_sha)" = "$sha" ] || stop "stage run $release is not on $sha"
[ "$(gh api "repos/$repo/actions/runs/$release/jobs" --jq '[.jobs[] | select(.conclusion == "success")] | length')" -gt 0 ] ||
  stop "stage run $release ran no successful jobs; check candidate dispatch support"
say "stage run $release released $sha"

# 5. What STABLE runs now.
token="${ZEROPS_TOKEN:-}"
pat="${ZEROPS_PAT_FILE:-$HOME/.config/ontos-zerops/pat}"
if [ -z "$token" ] && [ -r "$pat" ]; then token="$(cat "$pat")"; fi
[ -n "$token" ] || { say "no Zerops token: active versions not read"; exit 0; }
for service in app:AcUzxMdtSoSjmtPOShXrjg storefront:pY0EenoKTJC58aFi4gHjhg shop:tfB8wJ12QEaW2fCzuIBd2A n1:2WQe4BcQTMeAHtWsqZpCXQ; do
  curl -fsS -m 20 -H "Authorization: Bearer $token" \
    "https://api.app-prg1.zerops.io/api/rest/public/service-stack/${service#*:}" |
    jq -r --arg name "${service%%:*}" '"\($name) \(.status) active: \(.activeAppVersion.id // "-") \(.activeAppVersion.activationDate // "-")"'
done
