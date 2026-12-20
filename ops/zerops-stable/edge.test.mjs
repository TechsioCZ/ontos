import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { EdgeError, closeEdge, edgeStatus, loadEdgeSettings, maintenanceRule, openEdge, validateEdgeSettings } from './edge.mjs';
import { createFakeCloudflare, fixtureConfig, fixtureEdge } from './maintenance-fixture.mjs';

const config = fixtureConfig();
const edge = fixtureEdge(config);
const writes = (calls) => calls.filter((call) => !call.startsWith('GET '));

test('edge settings: exact project, a zone id and literal verifier addresses only', async () => {
  assert.deepEqual(validateEdgeSettings(edge, config), edge);
  const cases = [
    { ...edge, projectId: config.demoProjectId },
    { ...edge, zoneId: 'example.com' },
    { ...edge, verifierIps: [] },
    { ...edge, verifierIps: ['203.0.113.0/24'] },
    { ...edge, verifierIps: ['verifier.example.com'] },
    { ...edge, verifierIps: ['2001:DB8::7', '2001:db8::7'] },
    { ...edge, token: 'x' },
    { ...edge, schemaVersion: 2 },
  ];
  for (const value of cases) assert.throws(() => validateEdgeSettings(value, config), EdgeError);

  const directory = await mkdtemp(path.join(tmpdir(), 'ontos-edge-'));
  const file = path.join(directory, 'edge.json');
  await writeFile(file, JSON.stringify(edge), { mode: 0o644 });
  await assert.rejects(loadEdgeSettings(file, config), EdgeError);
});

test('the maintenance gate covers every stable origin', async () => {
  const fake = createFakeCloudflare();
  const status = await closeEdge(config, edge, { cloudflare: fake.cloudflare });
  assert.deepEqual(status.hosts.map(({ host }) => host).sort(), ['akros.example.com', 'n1.example.com', 'ontos.example.com', 'shop.example.com']);
  assert.equal(fake.ourRule(config).action, 'block');
});

test('close adds one rule to the existing entry point, leaves other rules alone, and is idempotent', async () => {
  const fake = createFakeCloudflare();
  const status = await closeEdge(config, edge, { cloudflare: fake.cloudflare });
  assert.equal(status.closed, true);
  assert.deepEqual(writes(fake.state.calls), [`POST /zones/${edge.zoneId}/rulesets/ruleset-1/rules`]);
  assert.deepEqual(fake.state.ruleset.rules[0], { id: 'other-rule', ref: 'someone-else', description: 'other', expression: 'ip.src eq 198.51.100.1', action: 'block', enabled: true });
  assert.equal(fake.state.ruleset.rules.length, 2);
  fake.state.calls.length = 0;
  await closeEdge(config, edge, { cloudflare: fake.cloudflare });
  assert.deepEqual(writes(fake.state.calls), []);
});

test('close creates the entry point when the zone has none', async () => {
  const fake = createFakeCloudflare({ entrypoint: false });
  await closeEdge(config, edge, { cloudflare: fake.cloudflare });
  assert.deepEqual(writes(fake.state.calls), [`POST /zones/${edge.zoneId}/rulesets`]);
  assert.equal(fake.ourRule(config).enabled, true);
});

test('close refuses unproxied or foreign hosts before writing anything', async () => {
  const fake = createFakeCloudflare();
  fake.state.records.get('shop.example.com')[1].proxied = false;
  await assert.rejects(closeEdge(config, edge, { cloudflare: fake.cloudflare }), EdgeError);
  fake.state.records.delete('n1.example.com');
  await assert.rejects(closeEdge(config, edge, { cloudflare: fake.cloudflare }), EdgeError);
  const foreign = { ...config, origins: { ...config.origins, n1: 'https://n1.other.test' } };
  await assert.rejects(closeEdge(foreign, edge, { cloudflare: fake.cloudflare }), EdgeError);
  assert.deepEqual(writes(fake.state.calls), []);
});

test('open disables only the project rule; a changed verifier list redefines it on close', async () => {
  const fake = createFakeCloudflare();
  assert.equal((await openEdge(config, edge, { cloudflare: fake.cloudflare })).rule.state, 'missing');
  assert.deepEqual(writes(fake.state.calls), []);
  await closeEdge(config, edge, { cloudflare: fake.cloudflare });
  const ruleId = fake.ourRule(config).id;
  fake.state.calls.length = 0;
  const opened = await openEdge(config, edge, { cloudflare: fake.cloudflare });
  assert.equal(opened.rule.state, 'disabled');
  assert.equal(opened.closed, false);
  assert.deepEqual(writes(fake.state.calls), [`PATCH /zones/${edge.zoneId}/rulesets/ruleset-1/rules/${ruleId}`]);
  assert.equal(fake.state.ruleset.rules[0].enabled, true, 'the other rule stays enabled');

  const moved = { ...edge, verifierIps: ['198.51.100.9'] };
  assert.equal((await edgeStatus(config, moved, { cloudflare: fake.cloudflare })).rule.state, 'drifted');
  await closeEdge(config, moved, { cloudflare: fake.cloudflare });
  assert.equal(fake.ourRule(config).id, ruleId);
  assert.equal((await edgeStatus(config, moved, { cloudflare: fake.cloudflare })).closed, true);
  assert.equal((await edgeStatus(config, edge, { cloudflare: fake.cloudflare })).rule.state, 'drifted');
});

test('duplicate project rules and missing zones fail closed', async () => {
  const fake = createFakeCloudflare();
  fake.state.ruleset.rules.push({ ...maintenanceRule(config, edge, true), id: 'a' }, { ...maintenanceRule(config, edge, true), id: 'b' });
  await assert.rejects(closeEdge(config, edge, { cloudflare: fake.cloudflare }), EdgeError);
  const { cloudflare } = createFakeCloudflare();
  await assert.rejects(cloudflare.zone('b'.repeat(32)), EdgeError);
});
