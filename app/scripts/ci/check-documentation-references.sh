#!/usr/bin/env bash
# A change to repository-root documentation selects no gate (plan-ci-changes.sh), so ci-plan itself proves the links
# and documented commands of every tracked markdown file, and the scripts/ paths deployment descriptors, shell scripts,
# workflows and hooks name, before any dependency is installed: Git, plain Node with native type stripping and the pure
# checker the scripts project also tests.
set -euo pipefail
cd "$(dirname "$0")/../.."
node --input-type=module - <<'JS'
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import {
  documentationReferenceFailures, isCheckedFile, workspaceManifestFiles,
} from './scripts/documentation-references.mts';

const read = (file) => readFileSync(`../${file}`, 'utf8');
const trackedFiles = execFileSync('git', ['-C', '..', 'ls-files', '-z'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  .split('\0')
  .filter(Boolean);
const workspace = workspaceManifestFiles(trackedFiles, read('app/pnpm-workspace.yaml'));
if ('unreadable' in workspace) {
  throw new Error(workspace.unreadable);
}
const failures = documentationReferenceFailures({
  documents: trackedFiles.filter(isCheckedFile).map((file) => ({ file, source: read(file) })),
  manifests: workspace.manifests.map((manifest) => JSON.parse(read(manifest))),
  trackedFiles,
});
for (const failure of failures) {
  console.log(`::error title=Documentation reference::${failure}`);
}
if (failures.length > 0) {
  process.exit(1);
}
console.log('Every markdown link resolves to a tracked path and every documented command and script path exists.');
JS
