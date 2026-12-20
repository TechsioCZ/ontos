import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const { parse } = createRequire(new URL('../../app/package.json', import.meta.url))('yaml');
const workflow = parse(readFileSync(new URL('../../.github/workflows/zerops-dev.yml', import.meta.url), 'utf8'));

test('inspect receives only its project, VPN and bootstrap credentials', () => {
  const secrets = [...JSON.stringify(workflow.jobs.inspect.steps).matchAll(/secrets\.([A-Z0-9_]+)/gu)].map(([, name]) => name);
  assert.deepEqual([...new Set(secrets)].sort(), ['STABLE_BOOTSTRAP_JSON', 'STABLE_CONFIG_JSON', 'ZEROPS_TOKEN']);
});

test('inspection enforces a read-only session and propagates database failures', () => {
  const step = workflow.jobs.inspect.steps.find(({ env }) => env?.STABLE_BOOTSTRAP_JSON);
  assert.deepEqual(Object.keys(step.env), ['STABLE_BOOTSTRAP_JSON']);
  const result = spawnSync('/bin/bash', ['-c', `
    jq() { printf '%s' fixture; }
    psql() {
      [[ $PGOPTIONS == '-c default_transaction_read_only=on' ]] || return 2
      [[ $1 == fixture && $2 == --no-psqlrc && $3 == --set && $4 == ON_ERROR_STOP=1 ]] || return 3
      [[ $5 == --file && $6 == ops/zerops-dev/inspect.sql ]] || return 4
      return 42
    }
    ${step.run}
  `], { env: { PATH: '/nonexistent', STABLE_BOOTSTRAP_JSON: '{}' } });
  assert.equal(result.status, 42);
});
