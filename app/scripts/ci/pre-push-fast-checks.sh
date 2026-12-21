#!/usr/bin/env bash
# One fast gate for installed hooks and trusted GitHub CI; keep the full workspace proof separate.
set -euo pipefail
export LC_ALL=C
cd "$(git rev-parse --show-toplevel)"
mode="${1:-}"
fail() { printf 'Fast checks: %s\n' "$*" >&2; exit 1; }
scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT
files="$scratch/paths"
: >"$files"
run_shell=false
case "$mode" in
  staged)
    git diff --cached --name-only --no-renames -z -- >"$files"
    ;;
  push)
    head="$(git rev-parse HEAD)"
    default_base=''
    while read -r local_ref local_sha remote_ref remote_sha; do
      [[ "$remote_ref" == refs/heads/* && ! "$local_sha" =~ ^0+$ ]] || continue
      [[ "$local_ref" == refs/heads/* && "$local_sha" == "$head" ]] ||
        fail 'Check out the exact proposed branch head before pushing.'
      if [[ "$remote_sha" =~ ^0+$ ]]; then
        if [[ -z "$default_base" ]]; then
          default_base="$(git merge-base "$head" refs/remotes/origin/demo/sales-crm)" ||
            fail 'Fetch origin/demo/sales-crm before pushing a new branch.'
        fi
        remote_sha="$default_base"
      fi
      git diff --name-only --no-renames -z "$remote_sha" "$head" -- >>"$files" ||
        fail 'Fetch the remote head before retrying.'
    done
    [[ -s "$files" ]] || exit 0
    git diff --quiet "$head" -- app .github lefthook.yml ||
      fail 'Push with tracked gate inputs matching HEAD.'
    ;;
  ci)
    [[ "${GITHUB_ACTIONS:-}" == true ]] || fail 'The CI mode requires GitHub Actions.'
    git diff --quiet HEAD -- || fail 'CI inputs differ from the checked-out commit.'
    # The canonical workflow formats/lints all input shards; run the fast tests once independently.
    run_shell=true
    ;;
  *) fail 'Expected staged, push or ci.' ;;
esac
while IFS= read -r -d '' path; do
  case "$path" in
    app/apps/shell-super-app/*|app/packages/*|app/verticals/*|app/package.json|app/pnpm-lock.yaml|app/pnpm-workspace.yaml|app/tsconfig*|app/scripts/ci/*|.github/actions/lint-app/*|.github/workflows/ultramodern-workspace-gates.yml|lefthook.yml)
      run_shell=true ;;
  esac
  case "$path" in
    app/*)
      if [[ "$mode" == staged ]]; then
        if git cat-file -e ":$path" 2>/dev/null; then
          git diff --quiet -- "$path" || fail "Stage or stash unstaged changes in $path before running the gate."
        else
          continue # staged deletion is not a formatter input
        fi
      fi
      if [[ -f "$path" && ! -L "$path" ]]; then printf '%s\0' "./${path#app/}"; fi
      ;;
  esac
done <"$files" >"$scratch/format"
if [[ -s "$scratch/format" ]]; then
  (cd app && xargs -0 pnpm exec oxfmt --check --threads="${ONTOS_HOOK_THREADS:-4}" --no-error-on-unmatched-pattern <"$scratch/format")
fi
if [[ "$run_shell" == true ]]; then
  if [[ "$mode" == staged ]]; then
    git diff --quiet -- app || fail 'Stage or stash the unstaged application changes before running Shell checks.'
  fi
  cd app/apps/shell-super-app
  required=(
    tests/unit/routes/modules/loader.test.ts
    tests/unit/routes/modules/canonical-loader.test.ts
    tests/unit/routes/modules/page.test.tsx
    tests/unit/routes/modules/loader-server-render.test.ts
    tests/unit/routes/modules/ordering.test.ts
    tests/unit/routes/modules/target-batch.test.ts
    tests/unit/routes/resources/loader.test.ts
    tests/unit/routes/resources/page.test.tsx
    tests/unit/layout.test.tsx
  )
  for path in "${required[@]}"; do
    [[ -f "$path" && ! -L "$path" ]] || fail "missing or symlinked required Shell fixture: $path"
  done
  pnpm test:unit "${required[@]}"
fi
