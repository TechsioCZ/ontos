import { operationalError } from '../rejection-test-helper.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { DEV_PROJECT_ID } from './lifecycle.mjs';
import { createResourceApi, DEV_SCALING, sizeDev } from './resources.mjs';
const fixture = () => {
  const config = JSON.parse(readFileSync(new URL('../zerops-stable/example.config.json', import.meta.url), 'utf8'));
  config.projectId = DEV_PROJECT_ID;
  delete config.services.shop; delete config.services.n1; delete config.variables.shop; delete config.variables.n1;
  config.origins = { shell: 'https://ontos.web-revolution.cz', storefront: 'https://ontos-akros.web-revolution.cz', shop: 'https://ontos-shop.web-revolution.cz', n1: 'https://ontos-n1.web-revolution.cz' };
  const writes = [], rows = new Map(Object.entries(config.services).map(([name, id]) => [id, { id, name, projectId: DEV_PROJECT_ID, status: 'ACTIVE', currentAutoscaling: {} }]));
  const client = { project: async (id) => ({ id }), service: async (id) => rows.get(id), settledService: async (id) => rows.get(id) };
  const api = { read: async (id) => rows.get(id), configure: async (id, { profile = null, ...settings }) => { writes.push(rows.get(id).name); Object.assign(rows.get(id), { autoscalingProfileId: profile, currentAutoscaling: structuredClone(settings), customAutoscaling: structuredClone(settings) }); return null; } };
  return { config, writes, rows, client, api };
};

test('STABLE-equivalent policy: app 4..8 dedicated cores and GiB, storefront one shared core, db18 1..2 shared cores and 2..4 GiB', () => {
  assert.equal(DEV_SCALING.app.verticalAutoscaling.cpuMode, 'DEDICATED');
  assert.equal(DEV_SCALING.app.verticalAutoscaling.startCpuCoreCount, 4);
  assert.equal(DEV_SCALING.app.verticalAutoscaling.minResource.cpuCoreCount, 4);
  assert.equal(DEV_SCALING.app.verticalAutoscaling.maxResource.cpuCoreCount, 8);
  assert.equal(DEV_SCALING.app.verticalAutoscaling.minResource.memoryGBytes, 4);
  assert.equal(DEV_SCALING.app.verticalAutoscaling.maxResource.memoryGBytes, 8);
  assert.equal(DEV_SCALING.storefront.verticalAutoscaling.cpuMode, 'SHARED');
  assert.equal(DEV_SCALING.storefront.verticalAutoscaling.minResource.cpuCoreCount, 1);
  assert.equal(DEV_SCALING.storefront.verticalAutoscaling.maxResource.cpuCoreCount, 1);
  assert.equal(DEV_SCALING.storefront.verticalAutoscaling.maxResource.memoryGBytes, 1);
  assert.equal(DEV_SCALING.spicedb, undefined);
  for (const name of ['app', 'storefront']) {
    assert.deepEqual(DEV_SCALING[name].horizontalAutoscaling, { minContainerCount: 1, maxContainerCount: 1 });
  }
  // Zerops sets max_connections from the memory step and restarts PostgreSQL when autoscaling crosses one.
  const { cpuMode, minResource, maxResource } = DEV_SCALING.db18.verticalAutoscaling;
  assert.equal(DEV_SCALING.db18.profile, undefined);
  assert.equal(cpuMode, 'SHARED');
  assert.deepEqual(
    { cpu: [minResource.cpuCoreCount, maxResource.cpuCoreCount], memory: [minResource.memoryGBytes, maxResource.memoryGBytes] },
    { cpu: [1, 2], memory: [2, 4] },
  );
});
test('planning is read-only and apply reads back every setting; matching policy is idempotent', async () => {
  const state = fixture();
  const plan = await sizeDev(state);
  assert.equal(plan.applied, false); assert.deepEqual(state.writes, []);
  assert.deepEqual(plan.services.map((x) => x.name), ['app', 'storefront', 'db18']);
  await sizeDev({ ...state, apply: true });
  assert.deepEqual(state.writes, ['app', 'storefront', 'db18']);
  state.writes.length = 0;
  await sizeDev({ ...state, apply: true });
  assert.deepEqual(state.writes, []);
});
test('a wrong project, wrong service owner, inactive target or native failure cannot be hidden', async () => {
  const state = fixture();
  await assert.rejects(sizeDev({ ...state, config: { ...state.config, projectId: 't1ljmn3DRDafgi8AuPvhdQ' }, apply: true }), operationalError);
  assert.deepEqual(state.writes, []);
  state.rows.get(state.config.services.spicedb).projectId = 't1ljmn3DRDafgi8AuPvhdQ';
  await assert.rejects(sizeDev({ ...state, apply: true }), operationalError); assert.deepEqual(state.writes, []);
  state.rows.get(state.config.services.spicedb).projectId = DEV_PROJECT_ID;
  state.rows.get(state.config.services.storefront).status = 'STOPPED';
  await assert.rejects(sizeDev({ ...state, apply: true }), operationalError); assert.deepEqual(state.writes, []);
  state.rows.get(state.config.services.storefront).status = 'ACTIVE';
  state.api.configure = async () => ({ id: 'failed-process', status: 'FAILED' });
  await assert.rejects(sizeDev({ ...state, apply: true }), operationalError);
});
test('a successful HTTP operation without actual resource changes fails readback', async () => {
  const state = fixture(); state.api.configure = async () => null;
  await assert.rejects(sizeDev({ ...state, apply: true }), operationalError);
});
test('effective settings alone do not hide ignored or drifting custom configuration', async () => {
  const state = fixture();
  for (const [name, settings] of Object.entries(DEV_SCALING)) {
    const row = state.rows.get(state.config.services[name]);
    row.currentAutoscaling = structuredClone(settings);
    row.customAutoscaling = structuredClone(settings);
  }
  state.rows.get(state.config.services.db18).autoscalingProfileId = 'oltp-staging';
  state.rows.get(state.config.services.app).customAutoscaling.verticalAutoscaling.startCpuCoreCount = 2;
  const plan = await sizeDev(state);
  assert.deepEqual(plan.services.map(({ name, changed }) => ({ name, changed })), [{ name: 'app', changed: true }, { name: 'storefront', changed: false }, { name: 'db18', changed: true }]);
  await sizeDev({ ...state, apply: true });
  assert.deepEqual(state.writes, ['app', 'db18']);
});

test('native sizing decodes the documented optional process wrapper, never the start/stop response shape', async () => {
  const process = { id: 'resource-process', status: 'PENDING' };
  for (const body of [{ process }, { process: null }, {}]) {
    const api = createResourceApi({ token: 'private-test-token', fetchImpl: async () => Response.json(body) });
    assert.deepEqual(await api.configure('dev-service', DEV_SCALING.app), body.process ?? null);
  }
  const api = createResourceApi({ token: 'private-test-token', fetchImpl: async () => Response.json(null) });
  await assert.rejects(api.configure('dev-service', DEV_SCALING.app), operationalError);
});
test('custom numeric settings honor the native three-decimal validation contract', () => {
  const check = (value) => {
    if (typeof value === 'number') assert.ok(Math.abs(value * 1000 - Math.round(value * 1000)) < 0.00001, `unsupported precision: ${value}`);
    else if (value !== null && typeof value === 'object') for (const item of Object.values(value)) check(item);
  };
  check(DEV_SCALING);
  assert.ok(DEV_SCALING.storefront.verticalAutoscaling.minFreeResource.memoryGBytes >= 0.0625);
});
test('a rejected autoscaling request fails', async () => {
  const api = createResourceApi({ token: 'private-test-token', fetchImpl: async () => Response.json({ error: {
    code: 'invalidCustomAutoscalingValue', meta: [{ metadata: { 'minFreeResource.memoryGBytes': ['Value must have no more than 3 decimal places'] } }],
  } }, { status: 400 }) });
  await assert.rejects(api.configure('dev-service', DEV_SCALING.storefront), operationalError);
});

test('native asynchronous sizing is waited out before actual settings are accepted', async () => {
  const state = fixture(), polled = [];
  const configure = state.api.configure;
  state.api.configure = async (id, settings) => { await configure(id, settings); return { id, status: 'RUNNING' }; };
  state.api.process = async (id) => { polled.push(id); return { id, status: 'FINISHED' }; };
  await sizeDev({ ...state, apply: true, pause: async () => {} });
  assert.deepEqual(polled, [state.config.services.app, state.config.services.storefront, state.config.services.db18]);
});

test('native autoscaling payload follows the official SDK JSON contract, credentials only in the header', async () => {
  const calls = [];
  const api = createResourceApi({ token: 'private-test-token', fetchImpl: async (url, init) => { calls.push({ url, init }); return Response.json({ process: null }); } });
  assert.equal(await api.configure('dev-service', DEV_SCALING.storefront), null);
  const call = calls[0], body = JSON.parse(call.init.body);
  assert.match(call.url, /service-stack\/dev-service\/autoscaling$/u);
  assert.deepEqual(body.customAutoscaling, DEV_SCALING.storefront);
  assert.equal(body.autoscalingProfileId, null);
  assert.equal(call.init.headers.authorization, 'Bearer private-test-token');
  await api.configure('dev-db', DEV_SCALING.db18);
  const database = JSON.parse(calls[1].init.body);
  assert.equal(database.autoscalingProfileId, null);
  assert.deepEqual(database.customAutoscaling, { verticalAutoscaling: DEV_SCALING.db18.verticalAutoscaling });
  assert.doesNotMatch(call.url + call.init.body, /private-test-token/u);
});
