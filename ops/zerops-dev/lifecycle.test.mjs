import { operationalError } from '../rejection-test-helper.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { assertDevConfig, DEV_PROJECT_ID, powerDev, retireDevStorefronts } from './lifecycle.mjs';

const fixture = () => {
  const config = JSON.parse(readFileSync(new URL('../zerops-stable/example.config.json', import.meta.url), 'utf8'));
  config.projectId = DEV_PROJECT_ID;
  delete config.services.shop; delete config.services.n1;
  delete config.variables.shop; delete config.variables.n1;
  config.origins = {
    shell: 'https://ontos.web-revolution.cz', storefront: 'https://ontos-akros.web-revolution.cz',
    shop: 'https://ontos-shop.web-revolution.cz', n1: 'https://ontos-n1.web-revolution.cz',
  };
  return config;
};
const mock = (config, status = 'ACTIVE') => {
  const writes = [], reads = [];
  const rows = new Map(Object.entries(config.services).map(([name, id]) => [id, { id, name, projectId: DEV_PROJECT_ID, status, subdomainAccess: false }]));
  for (const [name, id] of Object.entries({ shop: 'kWAsjGyoTHClG0pL4S1GJA', n1: 'DOm5nrfsTfeetHBZ0cOdPg' })) rows.set(id, { id, name, projectId: DEV_PROJECT_ID, status, subdomainAccess: false });
  const transition = async (id, action, next) => { const before = rows.get(id); writes.push(`${action}:${before.name}`); const after = { ...before, status: next }; rows.set(id, after); return after; };
  return { rows, reads, writes, client: {
    project: async (id) => { reads.push('project'); return { id }; },
    service: async (id) => { const row = rows.get(id); assert.ok(row, `unexpected service ${id}`); reads.push(row.name); return { ...row }; },
    startService: (id) => transition(id, 'start', 'ACTIVE'),
    stopService: (id) => transition(id, 'stop', 'STOPPED'),
  } };
};

test('only the exact DEV identity and reduced topology are accepted', () => {
  assert.equal(assertDevConfig(fixture()).projectId, DEV_PROJECT_ID);
  for (const projectId of ['t1ljmn3DRDafgi8AuPvhdQ', 'another-project-id00000']) assert.throws(() => assertDevConfig({ ...fixture(), projectId }), operationalError);
  const full = fixture(); full.services.shop = 'retiredShopService000001';
  assert.throws(() => assertDevConfig(full), operationalError);
  const foreign = fixture(); foreign.origins.storefront = 'https://ontos-stage-akros.web-revolution.cz';
  assert.throws(() => assertDevConfig(foreign), operationalError);
});

test('ordinary stop preserves datastores, configuration and all data', async () => {
  const config = fixture(), state = mock(config);
  const result = await powerDev({ config, action: 'stop', client: state.client });
  assert.deepEqual(state.writes, ['stop:storefront', 'stop:app']);
  assert.equal(result.services.db18, 'ACTIVE'); assert.equal(result.services.spicedb, 'ACTIVE');
  assert.ok(state.reads.indexOf('db18') >= 0); assert.ok(state.reads.indexOf('spicedb') >= 0);
});

test('explicit datastore stop follows dependency order; start always wakes dependencies first', async () => {
  const config = fixture(), state = mock(config);
  await powerDev({ config, action: 'stop', includeDatastores: true, client: state.client });
  assert.deepEqual(state.writes, ['stop:storefront', 'stop:app', 'stop:spicedb', 'stop:db18']);
  state.writes.length = 0;
  await powerDev({ config, action: 'start', client: state.client });
  assert.deepEqual(state.writes, ['start:db18', 'start:spicedb', 'start:app', 'start:storefront']);
  state.writes.length = 0;
  await powerDev({ config, action: 'start', client: state.client });
  assert.deepEqual(state.writes, []);
});

test('ownership and transitions are preflighted for every target before the first write', async () => {
  for (const field of ['projectId', 'name', 'status']) {
    const config = fixture(), state = mock(config);
    state.rows.get(config.services.db18)[field] = field === 'projectId' ? 't1ljmn3DRDafgi8AuPvhdQ' : field === 'name' ? 'foreign' : 'STOPPING';
    await assert.rejects(powerDev({ config, action: 'stop', includeDatastores: true, client: state.client }), operationalError);
    assert.deepEqual(state.writes, []);
  }
  const config = fixture(), state = mock(config);
  await assert.rejects(powerDev({ config: { ...config, projectId: 't1ljmn3DRDafgi8AuPvhdQ' }, action: 'stop', client: state.client }), operationalError);
  assert.deepEqual(state.reads, []); assert.deepEqual(state.writes, []);
});

test('never-deployed services are not implicitly bootstrapped and failed starts do not start dependents', async () => {
  const config = fixture(), state = mock(config, 'STOPPED');
  state.rows.get(config.services.storefront).status = 'READY_TO_DEPLOY';
  await assert.rejects(powerDev({ config, action: 'start', client: state.client }), operationalError);
  assert.deepEqual(state.writes, []);
  state.rows.get(config.services.storefront).status = 'STOPPED';
  state.client.startService = async () => { throw new Error('native start failed'); };
  await assert.rejects(powerDev({ config, action: 'start', client: state.client }), operationalError);
  assert.deepEqual(state.writes, []);
});

test('deployment wake starts installed services without implicitly bootstrapping missing artifacts', async () => {
  const config = fixture(), state = mock(config, 'STOPPED');
  state.rows.get(config.services.storefront).status = 'READY_TO_DEPLOY';
  const result = await powerDev({ config, action: 'start', deployedOnly: true, client: state.client });
  assert.deepEqual(state.writes, ['start:db18', 'start:spicedb', 'start:app']);
  assert.equal(result.services.storefront, 'READY_TO_DEPLOY');
});

test('retirement stops exactly the two redundant DEV runtimes and is idempotent', async () => {
  const config = fixture(), state = mock(config);
  await retireDevStorefronts({ config, client: state.client });
  assert.deepEqual(state.writes, ['stop:shop', 'stop:n1']);
  state.writes.length = 0;
  await retireDevStorefronts({ config, client: state.client });
  assert.deepEqual(state.writes, []);
});

test('retirement validates all retired identities and retained availability before stopping either one', async () => {
  for (const bad of ['retired-owner', 'retained-offline']) {
    const config = fixture(), state = mock(config);
    if (bad === 'retired-owner') state.rows.get('DOm5nrfsTfeetHBZ0cOdPg').projectId = 't1ljmn3DRDafgi8AuPvhdQ';
    else state.rows.get(config.services.storefront).status = 'STOPPED';
    await assert.rejects(retireDevStorefronts({ config, client: state.client }), operationalError);
    assert.deepEqual(state.writes, []);
  }
});
