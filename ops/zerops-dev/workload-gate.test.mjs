import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const workflow = readFileSync(new URL('../../.github/workflows/zerops-dev.yml', import.meta.url), 'utf8');
const deploy = workflow.split('\n  deploy:\n')[1].split('\n  accounts:\n')[0];
const steps = deploy.split('      - name: ');
const gate = steps.findIndex(step => step.startsWith('Require zero DEV system actors'));

test('every DEV install gates immediately after VPN readiness and before login reconciliation', () => {
  assert.match(steps[gate - 1], /getent hosts db18/);
  assert.doesNotMatch(steps[gate], /^ +if:/m);
  assert.match(steps[gate + 1], /login-roles\.mjs/);
  assert.doesNotMatch(steps.slice(0, gate).join(''), /--apply|gha-bootstrap|login-roles/);
  assert.doesNotMatch(workflow, /inspect-system-workloads/);
});

test('only a successful read-only transaction returning one exact zero passes', () => {
  const script = steps[gate].split('        run: |\n')[1].split('\n      #')[0].replace(/^ {10}/gm, '');
  for (const [output, status] of [['0\n', 0], ['0\n', 1], ['1\n', 0], ['', 0], ['00\n', 0], ['0\n\n', 0], ['private\n', 0]]) {
    const result = spawnSync('bash', ['-c', `
      psql() {
        [[ "$PGOPTIONS" == '-c default_transaction_read_only=on' && "$*" == *'ON_ERROR_STOP=1'* ]] || return 2
        [[ "$(cat)" == "BEGIN READ ONLY;
SELECT count(*) FROM core.principals WHERE kind='system' AND system_workload_key IS NULL;
ROLLBACK;" ]] || return 2
        echo private >&2
        printf '%s' "$OUTPUT"
        return "$STATUS"
      }
      ${script}`], { encoding: 'utf8', env: { PATH: process.env.PATH, STABLE_BOOTSTRAP_JSON: '{"databaseAdminUrl":"private"}', OUTPUT: output, STATUS: String(status) } });
    assert.equal(result.status === 0, output === '0\n' && status === 0, JSON.stringify(output));
    assert.doesNotMatch(result.stdout + result.stderr, /private/);
  }
});
