#!/usr/bin/env bash
# Hosted Ubuntu 24.04 supplies Node with native type stripping. Planning needs only authored JSON, the
# packages: globs of pnpm-workspace.yaml read as plain text, and the pure impact algorithm, never
# node_modules, code generation, mise or an installed compiler.
set -euo pipefail

# Workspace discovery skips directories without a manifest. Git's index includes even the files
# omitted by sparse checkout, so a missing consumer must fail before we select any gates.
git ls-files -z -- ':(glob)**/package.json' | while IFS= read -r -d '' manifest; do
  if [[ ! -f "$manifest" ]]; then
    printf 'Missing tracked manifest: %s\n' "$manifest" >&2
    exit 1
  fi
done

node --input-type=module - "$@" <<'JS'
import { readFileSync, readdirSync, existsSync, appendFileSync, statSync } from 'node:fs';
import {
  ciPlanOutputs, ciWorkspacePackages, lintSweeps, planCiChecks, workspacePackageDirectories,
} from './scripts/ci-impact.mts';

const read = (file) => JSON.parse(readFileSync(file, 'utf8'));
const lintSweep = process.env.LINT_SWEEP;
if (!lintSweeps.includes(lintSweep)) {
  throw new Error(`LINT_SWEEP must be one of ${lintSweeps.join(', ')}`);
}
// A misspelt mode must never turn the full backstop into an affected run.
const bootstrapMode = process.env.BOOTSTRAP_MODE;
if (bootstrapMode !== 'affected' && bootstrapMode !== 'full') {
  throw new Error('BOOTSTRAP_MODE must be affected or full');
}
// A glob segment that lists a missing directory or a file matches nothing, as in the shell.
const workspace = workspacePackageDirectories(
  readFileSync('pnpm-workspace.yaml', 'utf8'),
  directory => existsSync(directory) && statSync(directory).isDirectory() ? readdirSync(directory) : [],
  directory => existsSync(`${directory}/package.json`),
);
if ('unreadable' in workspace) {
  throw new Error(workspace.unreadable);
}
const directories = ['.', ...[...workspace.directories].sort()];
const plan = planCiChecks({
  changedPaths: readFileSync(process.argv[2], 'utf8').split('\0').filter(Boolean),
  forceFull: bootstrapMode === 'full',
  packages: ciWorkspacePackages({
    manifests: directories.map(directory => ({directory, manifest: read(`${directory}/package.json`)})),
    ownership: read('topology/ownership.json'),
    topology: read('topology/reference-topology.json'),
  }),
  templates: read('scripts/ci-matrices.json'),
});
appendFileSync(process.env.GITHUB_OUTPUT, [
  `mode=${plan.mode}\n`,
  ...Object.entries(ciPlanOutputs(plan, lintSweep)).map(([key, value]) => `${key}=${JSON.stringify(value)}\n`),
].join(''));
appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## CI selection\n\n${plan.reason}\n\nAffected packages: ${plan.affectedPackages.join(', ')}\n`);
JS
