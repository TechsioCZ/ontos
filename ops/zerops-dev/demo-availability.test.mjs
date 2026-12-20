import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { validateStableConfig } from '../zerops-stable/config.mjs';
import { materializeStableZerops } from '../zerops-stable/materialize.mjs';
import demo from './demo-availability.json' with { type: 'json' };
import { availabilityKey as key } from './demo-availability.mjs';

const { parse } = createRequire(new URL('../../app/package.json', import.meta.url))('yaml');
const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');
const canonical = read('../../app/zerops.yaml');
const example = () => JSON.parse(read('../zerops-stable/example.config.json'));
const other = { tenantId: '00000000-0000-4000-8000-000000000001', customerConfigurationId: 'akros' };
function dev() {
  const config = example();
  config.projectId = 'TMULOfPyTFWAKabzFcvANQ';
  config.services.app = 'Bn6WnbJxQBScSTxNrnW3aA';
  for (const name of ['shop', 'n1']) { delete config.services[name]; delete config.variables[name]; }
  config.origins = {
    shell: 'https://ontos.web-revolution.cz', storefront: 'https://ontos-akros.web-revolution.cz',
    shop: 'https://ontos-shop.web-revolution.cz', n1: 'https://ontos-n1.web-revolution.cz',
  };
  return config;
}
function configure(t, config, success = true) {
  const dir = mkdtempSync(join(tmpdir(), 'demo-availability-'));
  t.after(() => rmSync(dir, { recursive: true }));
  const path = join(dir, 'config.json');
  writeFileSync(path, JSON.stringify(config));
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('./configure-availability.mjs', import.meta.url)), path]);
  assert.equal(result.status === 0, success, result.stderr.toString());
  const output = JSON.parse(readFileSync(path, 'utf8'));
  if (!success) assert.deepEqual(output, config);
  return output;
}

test('bootstrap and normal release materialize exactly one Demo mapping on app run only', t => {
  for (const existing of [[], [other], [other, demo]]) {
    const config = dev();
    if (existing.length) config.variables.app[key] = JSON.stringify(existing);
    const output = configure(t, config);
    assert.deepEqual(configure(t, output), output);
    const expected = structuredClone(config);
    expected.variables.app[key] = JSON.stringify(existing.length ? [other, demo] : [demo]);
    assert.deepEqual(output, expected);
    const { setups } = materializeStableZerops(canonical, output);
    for (const { setup, file } of setups) {
      const [service] = parse(file).zerops;
      assert.equal(service.build?.envVariables?.[key], undefined);
      assert.equal(service.run.envVariables[key], setup === 'app' ? expected.variables.app[key] : undefined);
    }
  }
});

test('reject conflicts, malformed entries, duplicate tenants and unrelated overrides', () => {
  for (const value of [null, 'bad', '{}', [other, other], [demo, demo], [{ ...demo, customerConfigurationId: 'different' }],
    [{ ...other, customerConfigurationId: demo.customerConfigurationId }], [{ ...other, tenantId: 'bad' }],
    [{ ...other, customerConfigurationId: '' }], [{ ...other, customerConfigurationId: 'x'.repeat(301) }], [{ ...other, extra: true }]]) {
    const config = dev();
    config.variables.app[key] = Array.isArray(value) ? JSON.stringify(value) : value;
    assert.throws(() => validateStableConfig(config), /ONTOS_AVAILABILITY/);
  }
  const config = dev();
  config.variables.app.UNRELATED = 'true';
  assert.throws(() => validateStableConfig(config), /unknown keys/);
});

test('STABLE remains unchanged; neither it nor another app accepts the key', t => {
  for (const setup of parse(materializeStableZerops(canonical, example()).combined).zerops) {
    assert.equal(setup.run.envVariables[key], undefined);
  }
  const wrong = dev();
  wrong.services.app = example().services.app;
  for (const config of [example(), wrong]) {
    configure(t, config, false);
    config.variables.app[key] = JSON.stringify([demo]);
    assert.throws(() => validateStableConfig(config), /unknown keys/);
  }
});
