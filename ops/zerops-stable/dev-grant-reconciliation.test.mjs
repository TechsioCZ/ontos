import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { accessReleaseScript } from './gha-bootstrap.mjs';

const review = JSON.stringify({
  approvedRevision: 'revision', predecessorDigest: 'prior', successorDigest: 'next', missingFromBuild: ['removed'],
});
const start = '[erp-editor-grants] dry run: nothing is written';
const done = '[erp-editor-grants] done';

function run(evidence, output, status = 0) {
  const script = accessReleaseScript(true, evidence).replace('cd /var/www/app', ':');
  return spawnSync('sh', [], {
    encoding: 'utf8',
    env: { PATH: '/usr/bin:/bin', OUTPUT: output, STATUS: String(status) },
    input: `node() {
      echo "$*" >&2
      if [ "$1" = scripts/demo/erp-editor-grants.mts ]; then
        printf '%s\\n' "$OUTPUT"
        return "$STATUS"
      fi
    }
    ${script}`,
  });
}

test('default DEV reconciles grants after protected publication', () => {
  const result = run(undefined, '', 17);
  assert.equal(result.status, 17);
  assert.equal(result.stderr, 'scripts/authorization-catalog-publish.mts --keep-superseded --application-live\nscripts/demo/erp-editor-grants.mts\n');
});

test('reviewed DEV requires a completed, successful dry run with no grant changes', () => {
  const clean = `${start}\n${done}`;
  for (const [output, status, expected] of [
    [clean, 0, 0], [clean, 17, 17], ['', 0, 1], [start, 0, 1], [done, 0, 1],
    [`${start}\n[erp-editor-grants] would assign a role\n${done}`, 0, 1],
  ]) {
    const result = run(review, output, status);
    assert.equal(result.status, expected, result.stderr);
    assert.deepEqual(result.stderr.split('\n').slice(0, 2), [
      `scripts/authorization-catalog-publish.mts --application-live --reviewed-transition ${review}`,
      'scripts/demo/erp-editor-grants.mts --dry-run',
    ]);
  }
});
