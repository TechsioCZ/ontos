import { EdgeError } from './edge.mjs';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { test } from 'node:test';

import { createFakeGate, fixtureConfig } from './maintenance-fixture.mjs';
import {
  MaintenanceError,
  assertEdgeClosed,
  assertInMaintenance,
  assertProjectServices,
  createZeropsClient,
  enterMaintenance,
  leaveMaintenance,
  main,
  maintenanceStatus,
  startGated,
} from './maintenance.mjs';

const accepted = async () => {};
const zeropsWrites = (fake) => fake.zerops.state.calls.filter((call) => !call.startsWith('GET '));
const cloudflareWrites = (fake) => fake.edgeApi.state.calls.filter((call) => !call.startsWith('GET '));

test('project checks do not reuse an old socket across the remote release step', async (t) => {
  const sockets = new Set();
  const server = createServer((request, response) => {
    sockets.add(request.socket);
    response.end(JSON.stringify({
      id: request.url.split('/').at(-1), projectId: 'preserved', name: 'app', status: 'ACTIVE', subdomainAccess: false,
    }));
  });
  server.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const client = createZeropsClient({ apiUrl: `http://127.0.0.1:${server.address().port}`, token: 'test' });
  const config = { projectId: 'preserved', services: { app: 'application' } };
  await assertProjectServices(config, { client });
  const before = new Set(sockets);
  sockets.clear();
  await assertProjectServices(config, { client });
  assert.equal([...sockets].some((socket) => before.has(socket)), false);
});

/** @typedef {(signal: AbortSignal) => Response | Promise<Response>} Reply */
/** @typedef {{ repeatServiceRead?: boolean }} RepeatOptions */

/**
 * A socket error as fetch reports it.
 * @param {string} code
 */
const socketError = (code) => new TypeError('fetch failed', { cause: Object.assign(new Error(code), { code }) });
const connectTimeout = () => socketError('ETIMEDOUT');
const app = { id: 'application', projectId: 'preserved', name: 'app', status: 'ACTIVE', subdomainAccess: false };
/**
 * A client whose transport gives the replies in order, the last one for every further call.
 * @param {Reply[]} replies
 * @param {RepeatOptions} [options]
 */
const scriptedClient = (replies, options = { repeatServiceRead: true }) => {
  /** @type {{ method: string | undefined; route: string; signal: AbortSignal }[]} */
  const calls = [];
  /** @type {typeof fetch} */
  const fetchImpl = async (url, init) => {
    assert.ok(typeof url === 'string' && init?.signal);
    const { method, signal } = init;
    calls.push({ method, route: new URL(url).pathname, signal });
    const reply = replies[Math.min(calls.length, replies.length) - 1];
    assert.ok(reply);
    return reply(signal);
  };
  return { calls, client: createZeropsClient({ apiUrl: 'https://zerops.test', fetchImpl, token: 'test', ...options }) };
};
/** @param {Error} error */
const failing = (error) => () => Promise.reject(error);
/**
 * @param {unknown} body
 * @param {ResponseInit} [init]
 */
const answering = (body, init) => () => Response.json(body, init);

test('a service read whose connection timed out is sent once more under the same deadline', async () => {
  const { calls, client } = scriptedClient([failing(connectTimeout()), answering(app)]);
  assert.deepEqual(await client.service('application'), app);
  assert.deepEqual(calls.map(({ method, route }) => `${method} ${route}`), Array(2).fill('GET /service-stack/application'));
  assert.equal(new Set(calls.map(({ signal }) => signal)).size, 1);
});

test('a service read whose connection keeps timing out fails after two attempts', async () => {
  const { calls, client } = scriptedClient([failing(connectTimeout())]);
  await assert.rejects(client.service('application'), { message: 'Zerops service read failed: TypeError (ETIMEDOUT)' });
  assert.equal(calls.length, 2);
});

test('the deadline of a service read ends its second attempt and allows none once it passed', async (t) => {
  const expired = new DOMException('deadline', 'TimeoutError');
  /**
   * @param {AbortSignal} signal
   * @returns {Promise<Response>}
   */
  const waiting = (signal) => new Promise((_, reject) => { signal.addEventListener('abort', () => reject(signal.reason)); });
  /** @type {{ attempts: number; message: RegExp; replies: (deadline: AbortController) => Reply[] }[]} */
  const cases = [
    {
      attempts: 1,
      message: /TypeError \(ETIMEDOUT\)$/u,
      replies: (deadline) => [async () => { deadline.abort(expired); throw connectTimeout(); }, answering(app)],
    },
    {
      attempts: 2,
      message: /TimeoutError$/u,
      replies: (deadline) => [
        failing(connectTimeout()),
        (signal) => { setImmediate(() => deadline.abort(expired)); return waiting(signal); },
      ],
    },
  ];
  for (const { attempts, message, replies } of cases) {
    const deadline = new AbortController();
    const mocked = t.mock.method(AbortSignal, 'timeout', () => deadline.signal);
    const { calls, client } = scriptedClient(replies(deadline));
    await assert.rejects(client.service('application'), { message });
    assert.equal(calls.length, attempts);
    assert.equal(mocked.mock.callCount(), 1);
    mocked.mock.restore();
  }
});

test('a service read is sent once when it answers or fails in any other way', async () => {
  /** @type {[reply: Reply, message?: RegExp][]} */
  const cases = [
    [answering(app)],
    [failing(new DOMException('aborted', 'AbortError')), /AbortError$/u],
    [failing(new DOMException('deadline', 'TimeoutError')), /TimeoutError$/u],
    [failing(socketError('ECONNREFUSED')), /\(ECONNREFUSED\)$/u],
    [failing(socketError('UND_ERR_HEADERS_TIMEOUT')), /\(UND_ERR_HEADERS_TIMEOUT\)$/u],
    [answering({}, { status: 503 }), /HTTP 503$/u],
    [() => new Response('not json'), /returned no id$/u],
  ];
  for (const [reply, message] of cases) {
    const { calls, client } = scriptedClient([reply]);
    await (message ? assert.rejects(client.service('application'), { message }) : client.service('application'));
    assert.equal(calls.length, 1);
  }
});

test('no other request and no other client repeats a timed-out connection', async () => {
  /** @type {[options: RepeatOptions | undefined, call: (client: ReturnType<typeof createZeropsClient>) => Promise<unknown>][]} */
  const cases = [
    [{}, (client) => client.service('application')],
    [undefined, (client) => client.project('preserved')],
    [undefined, (client) => client.listBackups('application')],
    [undefined, (client) => client.stopService('application')],
    [undefined, (client) => client.backupService('application')],
  ];
  for (const [options, call] of cases) {
    const { calls, client } = scriptedClient([failing(connectTimeout())], options);
    await assert.rejects(call(client), { message: /\(ETIMEDOUT\)$/u });
    assert.equal(calls.length, 1);
  }
});

test('an open project reads open', async () => {
  const fake = createFakeGate();
  const status = await maintenanceStatus(fake.config, fake.gate);
  assert.equal(status.state, 'open');
  assert.equal(status.gate.rule, 'missing');
});

test('ownership: a service of another project or under another name is refused before any change', async () => {
  const fake = createFakeGate();
  fake.zerops.byName('shop').projectId = fake.config.demoProjectId;
  await assert.rejects(enterMaintenance(fake.config, fake.gate), MaintenanceError);
  assert.deepEqual([...zeropsWrites(fake), ...cloudflareWrites(fake)], []);

  const renamed = createFakeGate();
  renamed.zerops.byName('n1').name = 'storefront';
  await assert.rejects(assertProjectServices(renamed.config, { client: renamed.zerops.client }), MaintenanceError);
  const demo = { ...fixtureConfig(), projectId: 'DEMOproject00000000000' };
  await assert.rejects(assertProjectServices(demo, { client: renamed.zerops.client }), MaintenanceError);
});

test('enter closes the gate, then stops the workloads; datastores stay up; a rerun writes nothing', async () => {
  const fake = createFakeGate();
  const status = await enterMaintenance(fake.config, fake.gate);
  assert.equal(status.state, 'maintenance');
  assert.equal(status.gate.closed, true);
  assert.equal(fake.edgeApi.ourRule(fake.config).enabled, true);
  for (const name of ['app', 'storefront', 'shop', 'n1']) assert.equal(fake.zerops.byName(name).status, 'STOPPED', name);
  for (const name of ['app', 'storefront', 'shop', 'n1']) assert.equal(fake.zerops.byName(name).subdomainAccess, false, name);
  assert.equal(fake.zerops.byName('spicedb').status, 'ACTIVE');
  assert.equal(fake.zerops.byName('db18').status, 'ACTIVE');
  const writes = zeropsWrites(fake);
  assert.ok(writes.findIndex((call) => call.endsWith('/disable-subdomain-access')) < writes.findIndex((call) => call.endsWith('/stop')));
  assert.equal(writes.at(-1), `PUT /service-stack/${fake.config.services.app}/stop`);
  await assertInMaintenance(fake.config, fake.gate);

  fake.zerops.state.calls.length = 0;
  fake.edgeApi.state.calls.length = 0;
  await enterMaintenance(fake.config, fake.gate);
  assert.deepEqual([...zeropsWrites(fake), ...cloudflareWrites(fake)], []);
});

test('reduced service topology gates, stops, starts and reopens only app/storefront', async () => {
  const config = fixtureConfig();
  delete config.services.shop;
  delete config.services.n1;
  const fake = createFakeGate(config);
  assert.deepEqual(Object.keys(await assertProjectServices(config, { client: fake.zerops.client })), ['app', 'storefront', 'spicedb', 'db18']);
  const entered = await enterMaintenance(config, fake.gate);
  assert.equal(entered.state, 'maintenance');
  assert.deepEqual(Object.keys(entered.workloads), ['storefront', 'app']);
  assert.deepEqual(Object.keys(entered.datastores), ['spicedb', 'db18']);
  fake.zerops.state.calls.length = 0;
  const started = await startGated(config, fake.gate);
  assert.equal(started.state, 'gated');
  assert.deepEqual(zeropsWrites(fake), [
    `PUT /service-stack/${config.services.app}/start`,
    `PUT /service-stack/${config.services.storefront}/start`,
  ]);
  assert.equal((await leaveMaintenance(config, { ...fake.gate, evidence: {}, assertReopenEvidence: accepted })).state, 'open');
});

test('enter stops nothing when the gate cannot hold', async () => {
  const fake = createFakeGate();
  fake.edgeApi.state.records.get('akros.example.com')[0].proxied = false;
  await assert.rejects(enterMaintenance(fake.config, fake.gate), EdgeError);
  assert.deepEqual([...zeropsWrites(fake), ...cloudflareWrites(fake)], []);
  assert.equal(fake.zerops.byName('app').status, 'ACTIVE');
});

test('a deploy that starts a workload stays behind the gate, and enter stops it again', async () => {
  const fake = createFakeGate();
  await enterMaintenance(fake.config, fake.gate);
  fake.zerops.byName('app').status = 'ACTIVE';
  assert.equal((await assertEdgeClosed(fake.config, fake.gate)).state, 'gated');
  await assert.rejects(assertInMaintenance(fake.config, fake.gate), MaintenanceError);
  await enterMaintenance(fake.config, fake.gate);
  assert.equal(fake.zerops.byName('app').status, 'STOPPED');
});

test('a failed stop throws and starts or opens nothing', async () => {
  const fake = createFakeGate();
  fake.zerops.state.failProcess.add('stop:shop');
  await assert.rejects(enterMaintenance(fake.config, fake.gate), MaintenanceError);
  assert.ok(!zeropsWrites(fake).some((call) => call.endsWith('/start')));
  assert.equal(fake.edgeApi.ourRule(fake.config).enabled, true);
  assert.equal((await maintenanceStatus(fake.config, fake.gate)).state, 'gated');
});

test('start-gated starts the app first, then the fronts, and only behind the gate', async () => {
  const fake = createFakeGate();
  await assert.rejects(startGated(fake.config, fake.gate), MaintenanceError);
  await enterMaintenance(fake.config, fake.gate);
  fake.zerops.state.calls.length = 0;
  const status = await startGated(fake.config, fake.gate);
  assert.equal(status.state, 'gated');
  const starts = zeropsWrites(fake).map((call) => call.split('/')[2]);
  const { services } = fake.config;
  assert.deepEqual(starts, [services.app, services.n1, services.shop, services.storefront]);
});

test('leave opens only after the reopen evidence check accepts, disables only the project rule and starts nothing', async () => {
  const fake = createFakeGate();
  await enterMaintenance(fake.config, fake.gate);
  await assert.rejects(leaveMaintenance(fake.config, { ...fake.gate, evidence: {}, assertReopenEvidence: accepted }), MaintenanceError);
  await startGated(fake.config, fake.gate);
  const refusal = new Error();
  await assert.rejects(
    leaveMaintenance(fake.config, {
      ...fake.gate,
      evidence: { status: 'failed' },
      assertReopenEvidence: async () => {
        throw refusal;
      },
    }), (error) => error === refusal);
  assert.equal(fake.edgeApi.ourRule(fake.config).enabled, true);

  const seen = [];
  fake.zerops.state.calls.length = 0;
  const status = await leaveMaintenance(fake.config, {
    ...fake.gate,
    evidence: { status: 'passed' },
    configPath: '/stable/config.json',
    assertReopenEvidence: async (evidence, context) => {
      seen.push([evidence.status, context.config.projectId, context.configPath, context.status.state, typeof context.client.service]);
    },
  });
  assert.deepEqual(seen, [['passed', fake.config.projectId, '/stable/config.json', 'gated', 'function']]);
  assert.equal(status.state, 'open');
  assert.equal(fake.edgeApi.ourRule(fake.config).enabled, false);
  assert.equal(fake.edgeApi.state.ruleset.rules.find((rule) => rule.id === 'other-rule').enabled, true);
  assert.deepEqual(zeropsWrites(fake), []);
  assert.equal(fake.zerops.byName('app').subdomainAccess, false);
});

test('the CLI refuses leave without evidence and enter without the project id, before any API call', async () => {
  const fake = createFakeGate();
  const config = new URL('./example.config.json', import.meta.url).pathname;
  const io = { ...fake.gate, stdout: { write: () => true }, stderr: { write: () => true } };
  await assert.rejects(main(['leave', '--config', config, '--confirm-project', 'STABLEproject000000000'], io), MaintenanceError);
  await assert.rejects(main(['enter', '--config', config], io), MaintenanceError);
  await assert.rejects(main(['expose', '--config', config], io), MaintenanceError);
  assert.deepEqual([...fake.zerops.state.calls, ...fake.edgeApi.state.calls], []);
});
