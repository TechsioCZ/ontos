#!/usr/bin/env bash
# Developer entry point; never deploys, unlocks a branch, or changes stable.
# Run from a clean, committed merge checkout. Preparation/conflict resolution
# remains governed by MERGING.md. `prove` starts checks; `ready` verifies them.
set -euo pipefail
mode="${1:-}"
branch="${2:-}"
[[ "$branch" =~ ^candidate/[A-Za-z0-9._/-]+$ && "$branch" != *..* ]] && git check-ref-format "refs/heads/$branch" || {
  echo 'Usage: candidate.sh prove|ready|promote candidate/<name>' >&2; exit 2;
}
case "$mode" in prove|ready|promote) ;; *) echo 'Expected prove, ready or promote' >&2; exit 2 ;; esac
root="$(git rev-parse --show-toplevel)"
[[ -z "$(git status --porcelain)" ]] || { echo 'Commit or stash local changes first' >&2; exit 1; }
git fetch origin main demo/sales-crm
head="$(git rev-parse HEAD)"
base="$(git rev-parse origin/demo/sales-crm)"
if [[ "$base" == "$head" && "$mode" != prove ]]; then
  echo "Already promoted: demo/sales-crm equals $head. Delivery and activation remain separate."
  exit 0
fi
main="$(git rev-parse origin/main)"
git merge-base --is-ancestor "$base" "$head" || { echo 'Demo moved: merge its pinned tip and prove the NEW candidate again' >&2; exit 1; }
# Main may advance while a selected batch is being proved. Record the included
# main ancestor rather than requiring the moving main tip at promotion time.
main="$(git merge-base "$main" "$head")"
repository="$(gh repo view --json nameWithOwner --jq .nameWithOwner)"
if [[ "$mode" == prove ]]; then
  git push origin "HEAD:refs/heads/$branch"
  # Candidate pushes already trigger adaptation. Reuse an existing exact-head
  # push/dispatch rather than cancelling it by dispatching again. A stale base
  # is caught by ready; use a new candidate SHA after integrating a moved demo.
  adaptations="$(gh api --method GET "repos/$repository/actions/workflows/merge-adaptation-check.yml/runs" -f "head_sha=$head" -f "branch=$branch" -f per_page=100)"
  if ! jq -e --arg head "$head" --arg branch "$branch" '[.workflow_runs[] | select(.head_sha == $head and .head_branch == $branch and (.event == "push" or .event == "workflow_dispatch"))] | sort_by([.created_at, .id]) | last | . != null and (.status != "completed" or .conclusion == "success")' <<<"$adaptations" >/dev/null; then
    gh workflow run merge-adaptation-check.yml --ref "$branch" -f "ref=$head" -f "base=$base"
  fi
  # Reuse an existing full proof; otherwise do not duplicate an active dispatch.
  if ! GITHUB_REPOSITORY="$repository" GITHUB_SHA="$head" bash "$root/app/scripts/ci/commit-proof.sh" require-full; then
    active="$(gh api --method GET "repos/$repository/actions/workflows/ultramodern-workspace-gates.yml/runs" -f event=workflow_dispatch -f "head_sha=$head" -f "branch=$branch" -f per_page=100)"
    if ! jq -e --arg head "$head" --arg branch "$branch" 'any(.workflow_runs[]; .head_sha == $head and .head_branch == $branch and .status != "completed")' <<<"$active" >/dev/null; then
      gh workflow run ultramodern-workspace-gates.yml --ref "$branch" -f base-ref=demo/sales-crm -f force-ci-full=true -f keep=true
    else
      echo 'Candidate CI is already active. When it finishes, ready will require its full-plan proof.'
    fi
  fi
  printf 'Checks requested for main=%s demo=%s candidate=%s\nNext: bash app/scripts/merge/candidate.sh ready %s\n' "$main" "$base" "$head" "$branch"
  exit 0
fi
remote_head="$(git ls-remote --exit-code origin "refs/heads/$branch" | cut -f1)"
[[ "$remote_head" == "$head" ]] || { echo 'Remote candidate changed; refusing stale proof' >&2; exit 1; }
GITHUB_REPOSITORY="$repository" GITHUB_SHA="$head" bash "$root/app/scripts/ci/commit-proof.sh" require-full
# The newest exact-head adaptation run must succeed and its report must name
# this demo base. Do not silently fall back to an older successful run.
runs="$(gh api --method GET "repos/$repository/actions/workflows/merge-adaptation-check.yml/runs" -f "head_sha=$head" -f "branch=$branch" -f per_page=100)"
run="$(jq -er --arg head "$head" --arg branch "$branch" '[.workflow_runs[] |
  select(.head_sha == $head and .head_branch == $branch and (.event == "push" or .event == "workflow_dispatch"))] |
  sort_by([.created_at, .id]) | last | select(.status == "completed" and .conclusion == "success") | .id | select(type == "number" and . > 0 and floor == .)' <<<"$runs")" || {
  echo 'Adaptation is absent, pending, failed or cancelled for this exact candidate. Inspect Merge Adaptation Check, then rerun prove after repair.' >&2
  exit 1
}
work="$(mktemp -d)"
cleanup() { [[ -n "$work" && -d "$work" ]] && rm -rf -- "$work"; }
trap cleanup EXIT
gh run download "$run" --repo "$repository" --name merge-adaptation --dir "$work"
jq -se --arg head "$head" --arg base "$base" 'length == 1 and (.[0] | .schema == "ontos-merge-adaptation/1" and .head == $head and .base == $base and .clean == true and (.findings | type == "array" and length == 0))' "$work/adaptation.json" >/dev/null || {
  echo 'Adaptation report is malformed or names another candidate/demo base. Dispatch adaptation against the printed pins or merge the new demo base and prove again.' >&2
  printf 'candidate=%s demo=%s\n' "$head" "$base" >&2
  exit 1
}
printf 'Proven: main=%s demo=%s candidate=%s\nAdaptation: https://github.com/%s/actions/runs/%s\n' "$main" "$base" "$head" "$repository" "$run"
# Read effective rules, not a hard-coded ruleset id. Unknown control state is
# not activation authority. Never change rules or workflow enabled state.
rules="$(gh api "repos/$repository/rules/branches/demo%2Fsales-crm")"
jq -se 'length == 1 and (.[0] | type == "array" and all(.[]; .type | type == "string"))' <<<"$rules" >/dev/null
state="$(gh api "repos/$repository/actions/workflows/zerops-stage.yml" --jq .state)"
[[ -n "$state" && "$state" != null ]] || { echo 'Stage workflow state is unknown' >&2; exit 1; }
if jq -e 'any(.[]; .type == "update")' <<<"$rules" >/dev/null; then
  echo "Proven, promotion blocked by demo update restriction. Stage workflow: $state."
  [[ "$mode" == ready ]] && exit 0
  exit 1
fi
if [[ "$mode" == ready ]]; then
  echo "Ready to promote subject to branch protection. Stage workflow: $state. No deployment requested."
  exit 0
fi
# Ancestry above forbids history rewriting; this exact expected-old-SHA lease
# adds atomic base identity, including a concurrent move to an ancestor of head.
# It does not bypass server branch protection or the update freeze.
git push --force-with-lease="refs/heads/demo/sales-crm:$base" origin "$head:refs/heads/demo/sales-crm"
echo 'Promoted candidate. Delivery status is separate; this command does not enable a disabled workflow.'
