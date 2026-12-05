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
  const api = { read: async (id) => rows.get(id), configure: async (id, settings) => { writes.push(rows.get(id).name); rows.get(id).currentAutoscaling = structuredClone(settings); return null; } };
  return { config, writes, rows, client, api };
};

test('measured policy keeps app memory headroom, one replica and datastore memory unchanged', () => {
  assert.equal(DEV_SCALING.app.verticalAutoscaling.minResource.memoryGBytes, 4);
  assert.equal(DEV_SCALING.app.verticalAutoscaling.startCpuCoreCount, 4);
  assert.equal(DEV_SCALING.storefront.verticalAutoscaling.maxResource.memoryGBytes, 1);
  assert.equal(DEV_SCALING.spicedb, undefined);
  assert.equal(DEV_SCALING.db18, undefined);
  for (const settings of Object.values(DEV_SCALING)) {
    assert.equal(settings.verticalAutoscaling.cpuMode, 'SHARED');
    assert.deepEqual(settings.horizontalAutoscaling, { minContainerCount: 1, maxContainerCount: 1 });
  }
});
test('planning is read-only and apply reads back every setting; matching policy is idempotent', async () => {
  const state = fixture();
  const plan = await sizeDev(state);
  assert.equal(plan.applied, false); assert.deepEqual(state.writes, []);
  assert.deepEqual(plan.services.map((x) => x.name), ['app', 'storefront']);
  await sizeDev({ ...state, apply: true });
  assert.deepEqual(state.writes, ['app', 'storefront']);
  state.writes.length = 0;
  await sizeDev({ ...state, apply: true });
  assert.deepEqual(state.writes, []);
});
test('a wrong project, wrong service owner, inactive target or native failure cannot be hidden', async () => {
  const state = fixture();
  await assert.rejects(sizeDev({ ...state, config: { ...state.config, projectId: 't1ljmn3DRDafgi8AuPvhdQ' }, apply: true }), /Only.*DEV/u);
  assert.deepEqual(state.writes, []);
  state.rows.get(state.config.services.spicedb).projectId = 't1ljmn3DRDafgi8AuPvhdQ';
  await assert.rejects(sizeDev({ ...state, apply: true })); assert.deepEqual(state.writes, []);
  state.rows.get(state.config.services.spicedb).projectId = DEV_PROJECT_ID;
  state.rows.get(state.config.services.storefront).status = 'STOPPED';
  await assert.rejects(sizeDev({ ...state, apply: true }), /ACTIVE/u); assert.deepEqual(state.writes, []);
  state.rows.get(state.config.services.storefront).status = 'ACTIVE';
  state.api.configure = async () => ({ id: 'failed-process', status: 'FAILED' });
  await assert.rejects(sizeDev({ ...state, apply: true }), /process failed/u);
});
test('a successful HTTP operation without actual resource changes fails readback', async () => {
  const state = fixture(); state.api.configure = async () => null;
  await assert.rejects(sizeDev({ ...state, apply: true }), /readback/u);
});
test('native autoscaling payload follows the official SDK JSON contract, credentials only in the header', async () => {
  const calls = [];
  const api = createResourceApi({ token: 'private-test-token', fetchImpl: async (url, init) => { calls.push({ url, init }); return Response.json(null); } });
  await api.configure('dev-service', DEV_SCALING.storefront);
  const call = calls[0], body = JSON.parse(call.init.body);
  assert.match(call.url, /service-stack\/dev-service\/autoscaling$/u);
  assert.deepEqual(body.customAutoscaling, DEV_SCALING.storefront);
  assert.equal(body.autoscalingProfileId, null);
  assert.equal(call.init.headers.authorization, 'Bearer private-test-token');
  assert.doesNotMatch(call.url + call.init.body, /private-test-token/u);
});
