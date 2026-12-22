#!/usr/bin/env bash
# A build shard of the gates starts from the unit outputs of the run that proved the commit this run compares with, so
# it builds only the units whose inputs changed since then. Two subcommands:
#
#   find           In ci-plan, with BASE_SHA the commit the plan compares with (or, when FORCE_FULL is true, the
#                  dispatch ref's landed base): run=<id> and immutable artifact IDs, or nothing.
#   unpack <file>  In a build shard, with SHARD_UNITS: moves the dist/ and .output/ of each of the shard's units out of
#                  the seed archive (node-units-<shard> of the seed run) into the checkout, both or neither.
#                  scripts/ci/unit-output-cache.mts plan then keeps a unit only when its receipt matches this checkout,
#                  and build-units.sh builds the rest.
#
# Trust. The receipts plan checks travel inside the archive, written by whatever built it, so a seed is exactly as
# trustworthy as the code of the run that built it. find accepts a run only when it
#   1. is a run of this workflow file (the workflow id of this very run) in this repository (repository and head
#      repository), so its node-units-* artifacts were uploaded by this workflow's own jobs: only the jobs of a run can
#      upload into it;
#   2. ran on one exact commit in the comparison base's history (head_sha, matching the run and every artifact), so the
#      workflow definition and the tree it built are that commit's;
#   3. is a push to the demo trunk or a workflow_dispatch on a candidate/* ref, completed with conclusion success;
#   4. ran on a commit of the demo trunk's history (an ancestor of origin/demo/sales-crm and of the comparison base),
#      so what it built is code that landed on the trunk, never an unlanded fix round whose later commits could hide
#      what an earlier one planted;
#   5. still holds unexpired node-units-* artifacts of its own (their workflow_run id and head_sha).
# Nothing comes from user input: BASE_SHA is computed by git in ci-plan (the merge base with the dispatch's base ref, or
# the trunk's newest green push), the trunk name is fixed here, and the workflow id is read from this run.
# Lookup reads the latest successful runs of this workflow (latest 100 overall and latest 100 successful trunk pushes),
# keeps only commits that are landed ancestors of the comparison base, and tries them nearest first. At most SEED_RUNS
# runs have their artifact list read; a run that built nothing leaves the outputs of an earlier successful run.
# Every failed lookup is no seed: every unit of the shard builds. Neither subcommand fails a job over a seed.
set -euo pipefail

readonly TRUNK=demo/sales-crm
readonly SEED_RUNS=20
staging=''

no_seed() {
  echo "$1 Every unit of the build shards builds."
  exit 0
}

find_seed() {
  : "${GITHUB_OUTPUT:?Actions output file is required}"
  local repository="${GITHUB_REPOSITORY:-}" base="${BASE_SHA:-}"
  local push_only=false
  if [[ "${FORCE_FULL:-false}" == true ]]; then
    # Full selection may skip affected-test narrowing, but never reuses an unlanded or cross-environment build.
    case "${GITHUB_REF:-}" in
      refs/heads/candidate/*) base="$(git merge-base HEAD "refs/remotes/origin/$TRUNK")" || no_seed 'No landed base.' ;;
      "refs/heads/$TRUNK")
        push_only=true
        base="$(git rev-parse --verify HEAD^1)" || no_seed 'No trunk parent.'
        ;;
      *) no_seed 'No trusted full-build base.' ;;
    esac
  fi
  [[ "$base" =~ ^[0-9a-f]{40}$ ]] || no_seed 'This run compares with no commit.'
  local workflow_id
  workflow_id="$(gh api "repos/$repository/actions/runs/${GITHUB_RUN_ID:-}" --jq '.workflow_id')" || workflow_id=''
  [[ "$workflow_id" =~ ^[0-9]+$ ]] || no_seed 'The workflow of this run is unreadable.'
  git cat-file -e "$base^{commit}" 2>/dev/null || no_seed "The comparison commit $base is unreadable."
  git merge-base --is-ancestor "$base" HEAD 2>/dev/null ||
    no_seed "The comparison commit $base is not an ancestor of this checkout."

  local global_runs trunk_runs
  global_runs="$(gh api --method GET "repos/$repository/actions/workflows/$workflow_id/runs" \
    -f status=success -f per_page=100 </dev/null)" || no_seed 'The successful workflow runs are unreadable.'
  trunk_runs="$(gh api --method GET "repos/$repository/actions/workflows/$workflow_id/runs" \
    -f branch="$TRUNK" -f event=push -f status=success -f per_page=100 </dev/null)" ||
    no_seed "The successful runs of $TRUNK are unreadable."
  local candidates
  candidates="$(jq -rs --arg repository "$repository" --arg trunk "$TRUNK" \
    --argjson workflow "$workflow_id" --argjson pushOnly "$push_only" '
      map(.workflow_runs // [])
      | add
      | map(select(
          .workflow_id == $workflow
          and .repository.full_name == $repository
          and .head_repository.full_name == $repository
          and .status == "completed"
          and .conclusion == "success"
          and ((.event == "push" and .head_branch == $trunk)
            or ($pushOnly == false and .event == "workflow_dispatch" and (.head_branch | startswith("candidate/"))))
          and (.id | type == "number")
          and (.head_sha | type == "string")
        ))
      | sort_by(.created_at) | reverse
      | .[]
      | [.created_at, (.id | tostring), .head_sha, .html_url]
      | @tsv
    ' <(printf '%s' "$global_runs") <(printf '%s' "$trunk_runs"))" ||
    no_seed 'The successful workflow runs are unparsable.'

  # Prefer the newest landed commit, then the newest run on it. A candidate dispatch on an older landed commit must not
  # hide a newer successful trunk push whose outputs keep more units.
  local created run_id sha url commit_ts ranked=''
  while IFS=$'\t' read -r created run_id sha url; do
    [[ -n "$run_id" && -n "$sha" ]] || continue
    [[ "$sha" =~ ^[0-9a-f]{40}$ ]] || continue
    git cat-file -e "$sha^{commit}" 2>/dev/null || continue
    if ! git merge-base --is-ancestor "$sha" "$base" 2>/dev/null; then
      echo "$sha is not an ancestor of $base; its runs do not count."
      continue
    fi
    if ! git merge-base --is-ancestor "$sha" "refs/remotes/origin/$TRUNK" 2>/dev/null; then
      echo "$sha is not in the history of $TRUNK; its runs do not count."
      continue
    fi
    commit_ts="$(git show -s --format=%ct "$sha" 2>/dev/null)" || continue
    [[ "$commit_ts" =~ ^[0-9]+$ ]] || continue
    ranked="$ranked$commit_ts"$'\t'"$created"$'\t'"$run_id"$'\t'"$sha"$'\t'"$url"$'\n'
  done <<<"$candidates"
  if [[ -n "$ranked" ]]; then
    ranked="$(printf '%s' "$ranked" | LC_ALL=C sort -t $'\t' -k1,1nr -k2,2r -k3,3nr |
      awk -F'\t' -v OFS='\t' 'NF == 5 && !seen[$3]++')"
  fi

  local inspected=0 artifacts ids
  while IFS=$'\t' read -r commit_ts created run_id sha url; do
    [[ -n "$run_id" ]] || continue
    if ((inspected >= SEED_RUNS)); then
      echo "Inspected $inspected successful runs without finding unit outputs."
      break
    fi
    inspected=$((inspected + 1))
    artifacts="$(gh api --method GET "repos/$repository/actions/runs/$run_id/artifacts" \
      -f per_page=100 </dev/null)" || {
      echo "The artifacts of $url are unreadable; it does not count."
      continue
    }
    # Pin each download at discovery. An overwrite creates a new ID; a missing or ambiguous shard builds cold.
    ids="$(jq -c --arg sha "$sha" --argjson run "$run_id" '[.artifacts[]
      | select((.name | test("^node-units-[1-9][0-9]*$")) and .expired == false
        and .workflow_run.id == $run and .workflow_run.head_sha == $sha
        and (.id | type == "number" and . > 0 and . == floor)
        and (.digest | strings | test("^sha256:[0-9a-f]{64}$")))]
      | group_by(.name) | map(select(length == 1) | .[0] | {key: .name, value: (.id | tostring)})
      | from_entries' <<<"$artifacts")" || ids='{}'
    if [[ -n "$ids" && "$ids" != '{}' ]]; then
      echo "The build shards start from the unit outputs of $url, a successful run of this workflow on $sha."
      printf 'run=%s\nartifacts=%s\n' "$run_id" "$ids" >>"$GITHUB_OUTPUT"
      return 0
    fi
    echo "$url holds no unexpired unit outputs; it does not count."
  done <<<"$ranked"
  no_seed "No successful run of this workflow on $base or its landed ancestors holds unit outputs."
}

unpack_seed() {
  local archive="${1:?Pass the seed archive}"
  : "${SHARD_UNITS:?The units of the shard are required}"
  staging="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/seed-units.XXXXXX")"
  trap 'rm -rf "$staging"' EXIT
  # Unpacked aside first: an archive that does not unpack whole leaves nothing in the checkout.
  # Modern.js writes ./@mf-types.zip mode 0666; GNU tar's default non-root extraction applies the runner umask and
  # would turn every such unit into a false output-receipt mismatch.
  if ! tar --extract --zstd --preserve-permissions --file "$archive" --directory "$staging"; then
    echo "::warning title=No seed::The seed archive does not unpack; every unit of this shard builds."
    return 0
  fi
  local unit placed=0 total=0
  for unit in $SHARD_UNITS; do
    total=$((total + 1))
    if [[ -e "$unit/dist" || -e "$unit/.output" ]]; then
      echo "$unit already has outputs in this checkout; the seed's are not used."
      continue
    fi
    if [[ ! -d "$staging/$unit/dist" || -L "$staging/$unit/dist" ||
      ! -d "$staging/$unit/.output" || -L "$staging/$unit/.output" ]]; then
      echo "The seed holds no whole outputs of $unit; it builds."
      continue
    fi
    if mv "$staging/$unit/dist" "$unit/dist" && mv "$staging/$unit/.output" "$unit/.output"; then
      placed=$((placed + 1))
    else
      rm -rf -- "$unit/dist" "$unit/.output"
      echo "::warning title=Seed unit skipped::Moving the seed outputs of $unit failed; it builds."
    fi
  done
  echo "Placed the seed outputs of $placed of $total units; the plan keeps those whose receipts match this checkout."
}

case "${1:-}" in
  find) find_seed ;;
  unpack) unpack_seed "${2:-}" ;;
  *)
    echo 'Usage: seed-units.sh find | unpack <archive>' >&2
    exit 2
    ;;
esac
