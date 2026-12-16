#!/usr/bin/env bash
# CI owns the batches: Lefthook 2.1's executor returns on the first failing command of a split job.
# CI checks the same hook inputs without rewriting files imported by a concurrent batch.
set -euo pipefail
export LC_ALL=C
cd "$(git rev-parse --show-toplevel)"
hook="$PWD/app/node_modules/.bin/lefthook"
work="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/lint-files.XXXXXX")"
trap 'rm -rf "$work"' EXIT
cat >"$work/files"
"$hook" dump --format json >"$work/config.json"
# Reject a hook shape or substitution we cannot exhaust rather than silently omitting a job.
# buildCommand (Lefthook 2.1.15, internal/run/controller/command/build_command.go) joins run AND args.
jq -e '."pre-commit" | (.jobs | length > 0) and
  all(.jobs[]; (.name | type == "string" and test("^[a-zA-Z0-9_-]+$")) and (.run | type == "string") and
    ((.args // "") | type == "string") and (has("jobs") | not)) and
  ([.jobs[].name] | length == (unique | length)) and
  (has("commands") | not) and (has("scripts") | not)' "$work/config.json" >/dev/null
if ! jq -e '[."pre-commit".jobs[] | .run + " " + (.args // "") |
  scan("\\{[a-zA-Z0-9_]+\\}") | select(. != "{staged_files}")] | length == 0' "$work/config.json" >/dev/null; then
  echo '::error::CI hook batching encountered an unsupported file template; only {staged_files} is bounded.'
  exit 1
fi
jq -r '."pre-commit".jobs[] | .run + " " + (.args // "") |
  [utf8bytelength, ([scan("\\{staged_files\\}")] | length)] | @tsv' "$work/config.json" >"$work/jobs"
# A named --job with no matching files is an error, but --force makes a no-template job
# run even when its root/glob sees nothing. Execute each global job separately so one failure
# cannot skip another; no sentinel path or synthetic file argument can leak into the file jobs.
jq -r '."pre-commit".jobs[] | select((.run + " " + (.args // "") | contains("{staged_files}")) | not) | .name' \
  "$work/config.json" >"$work/global-jobs"
globals="$(paste -sd, "$work/global-jobs")"
# Lefthook v2.1.15 internal/run/controller/job.go skipReason matches exact accumulated tags AND
# PrintableName (internal/config/job.go); scope.go extend accumulates job/group tags. The shape
# check above disallows groups and requires unique explicit names, so PrintableName is .name.
# https://github.com/evilmartians/lefthook/blob/v2.1.15/internal/run/controller/job.go#L190-L203
# https://github.com/evilmartians/lefthook/blob/v2.1.15/internal/config/job.go#L40-L52
# Reject even a global's own colliding tag: exclusions must have one meaning before any job runs.
if ! jq -e --rawfile globals "$work/global-jobs" '
  ($globals | split("\n") | map(select(length > 0))) as $names |
  [."pre-commit".jobs[] | (.tags // [])[] | select(. as $tag | $names | index($tag))] |
  length == 0' "$work/config.json" >/dev/null; then
  echo '::error::CI global-job names intersect job tags; LEFTHOOK_EXCLUDE would silently skip jobs.'
  exit 1
fi
failed=0
# A fixer could undo a dirty checkout and make the final diff empty. Run every job, but never
# certify tracked input that did not match the commit when the first hook started.
if ! git diff --quiet HEAD; then
  echo '::error::Tracked lint inputs differ from HEAD before the hook.'
  failed=1
fi
while IFS= read -r job; do
  echo "::group::pre-commit / global $job"
  LEFTHOOK_EXCLUDE='' "$hook" run pre-commit --files-from-stdin --no-auto-install --no-stage-fixed \
    --job "$job" --force </dev/null || failed=1
  echo '::endgroup::'
done <"$work/global-jobs"
batch=1
# Lefthook 2.1.15 internal/system/limits.go, MaxCmdLen: command-string limits, not ARG_MAX.
case "$(uname -s)" in
  Darwin) limit=260000 ;;
  Linux) limit=130000 ;;
  *) echo '::error::CI hook batching supports Linux and macOS only.'; exit 1 ;;
esac
# One shared batch must fit the tightest file-consuming job, including repeated substitutions.
# Reserve 2048 bytes for command expansion; cap at 120 kB to keep each type-program set bounded.
budget=120000
while IFS=$'\t' read -r command_length templates; do
  available=$((limit - command_length - 2048))
  if ((available <= 0)); then
    echo '::error::The hook command leaves no safe command-line space.'
    exit 1
  fi
  if ((templates > 0)); then
    available=$((available / templates))
    if ((available < budget)); then budget=$available; fi
  fi
done <"$work/jobs"
: >"$work/batch.$batch"
bytes=0
previous_workspace=''
while IFS= read -r -d '' file; do
  quotes="${file//[^\']/}"
  # Replacer.escapeFiles (internal/run/controller/command/replacer/replacer.go) uses
  # al.essio.dev/pkg/shellescape v1.6.0 shellescape.go Quote: each apostrophe becomes 5 bytes (+4), plus 2 outer quotes
  # and a separating space. Count UTF-8 bytes via LC_ALL=C; root trimming can only shorten it.
  cost=$((${#file} + ${#quotes} * 4 + 3))
  if ((cost > budget)); then
    echo "::error::The hook command leaves no safe command-line space for $file."
    failed=1
    continue
  fi
  # Once 90% full, prefer a workspace boundary to loading the next type
  # program twice for a handful of files. This is only a packing hint:
  # every path still reaches Lefthook in order, under the same hard cap.
  workspace=''
  if [[ "$file" =~ ^app/((apps|packages|verticals)/)?[^/]+ ]]; then
    workspace="${BASH_REMATCH[0]}"
  fi
  if ((bytes + cost > budget)) || { ((bytes * 10 >= budget * 9)) && [[ "$workspace" != "$previous_workspace" ]]; }; then
    batch=$((batch + 1))
    : >"$work/batch.$batch"
    bytes=0
  fi
  printf '%s\0' "$file" >>"$work/batch.$batch"
  previous_workspace="$workspace"
  bytes=$((bytes + cost))
done <"$work/files"
if [[ -n "$file" ]]; then
  echo '::error::Lint paths must be NUL-terminated.'
  failed=1
fi
# Empty, all-deletion and proof inputs have no file work; globals already ran exactly once.
if [[ -s "$work/batch.$batch" ]]; then
  # JS plugins are serial within one Oxlint process. Run two read-only batches on
  # the four-core runner. Queue the tail first so the scripts batch starts early.
  export ONTOS_FORMAT_MODE=--check ONTOS_LINT_MODE=--deny-warnings ONTOS_HOOK_THREADS=4
  # xargs schedules only numeric batch ids. Keep NUL-delimited paths on stdin and
  # normalize every failure to 1 (exit 255 would stop xargs before the next batch).
  for ((i = batch; i > 0; i--)); do printf '%s\n' "$i"; done |
    LEFTHOOK_EXCLUDE="$globals" xargs -n 1 -P 2 bash -c '
      "$1" run pre-commit --files-from-stdin --no-auto-install --no-stage-fixed \
        <"$2/batch.$3" >"$2/log.$3" 2>&1 || exit 1
    ' lint-batch "$hook" "$work" || failed=1
  for ((i = 1; i <= batch; i++)); do
    echo "::group::pre-commit / batch $i"
    cat "$work/log.$i" || failed=1
    echo '::endgroup::'
  done
fi
# Print unexpected tracked changes even when another batch or job failed.
git diff --exit-code HEAD || failed=1
exit "$failed"
