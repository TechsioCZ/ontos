import { remoteCalls } from '../remote-test-helper.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  ACTIONS,
  DeadDeliveryInputError,
  DeadDeliveryToolError,
  LIST_LIMIT,
  STABLE_TARGET,
  main,
  operatorRequest,
  operatorScript,
  publicList,
  runOperatorRequest,
} from './outbox-dead-delivery.mjs';

const TENANT = '3f3bacd0-8dc8-4228-820a-5b245f15c8c0';
const MESSAGE = '510a39db-7124-4bda-8e18-b26fb8c1c982';
const DELIVERY = '9d0e3c1a-6b2f-4a8e-9c7d-1e2f3a4b5c6d';
const WORKER = 'commerce.search.run-search-projection-work';
const OPERATOR = 'github:release-manager (Zerops STABLE Release outbox-dead-delivery)';
const release = {
  action: 'release',
  messageId: MESSAGE,
  operator: OPERATOR,
  reason: 'Search work of the old release; it can\'t run it. $(id) `id` "quoted"',
  tenantId: TENANT,
  workerKey: WORKER,
};
const list = { action: 'list', messageId: '', operator: OPERATOR, reason: '', tenantId: '', workerKey: '' };
/** What an outsider must never read in the public log. */
const ROLE = 'ontos_admin_operator';
test('offers list and release only: no redrive, no bulk action', () => {
  assert.deepEqual(ACTIONS, ['list', 'release']);
  for (const action of ['redrive', 'release-all', '', undefined]) {
    assert.throws(() => operatorRequest({ ...release, action }), DeadDeliveryInputError, String(action));
  }
});

test('list passes no ids and no reason; release needs all four, each as the tool would take it', () => {
  assert.deepEqual(operatorRequest(list), { action: 'list', operator: OPERATOR });
  for (const name of ['tenantId', 'messageId', 'workerKey', 'reason']) {
    assert.throws(() => operatorRequest({ ...list, [name]: release[name] }), DeadDeliveryInputError, name);
    assert.throws(() => operatorRequest({ ...release, [name]: '' }), DeadDeliveryInputError, name);
  }
  for (const change of [
    { tenantId: TENANT.toUpperCase() },
    { messageId: `${MESSAGE}; rm -rf /` },
    { workerKey: 'Commerce.Search' },
    { workerKey: '$(id)' },
    { reason: 'two\nlines' },
    { reason: '   ' },
    { reason: 'x'.repeat(501) },
  ]) {
    assert.throws(() => operatorRequest({ ...release, ...change }), DeadDeliveryInputError, JSON.stringify(change));
  }
});

test('the app container runs only the tool: list with no ids, release of the one delivery with every value quoted', () => {
  assert.deepEqual(remoteCalls(operatorScript(operatorRequest(list))), [
    ['scripts/outbox-dead-delivery.mts', 'list', '--limit', String(LIST_LIMIT)],
  ]);
  assert.deepEqual(remoteCalls(operatorScript(operatorRequest(release))), [[
    'scripts/outbox-dead-delivery.mts', 'release', '--tenant-id', TENANT, '--message-id', MESSAGE,
    '--worker-key', WORKER, '--operator', OPERATOR, '--reason', release.reason,
  ]]);
});

test('a list with no recognizable deliveries fails closed', () => {
  assert.throws(() => publicList(`error: role ${ROLE}`), DeadDeliveryInputError);
});

test('runs on STABLE only while its app is active', async () => {
  const scripts = [];
  const services = (status) => async (target) => {
    assert.equal(target, STABLE_TARGET);
    return { app: { status } };
  };
  await runOperatorRequest({
    deps: {
      assertServices: services('ACTIVE'),
      remote: (script) => {
        scripts.push(script);
        return {
          status: 0,
          stderr: `role ${ROLE}`,
          stdout: `Released delivery ${DELIVERY}: --tenant-id ${TENANT} --message-id ${MESSAGE} --worker-key ${WORKER}\n`,
        };
      },
    },
    log: () => {},
    request: operatorRequest(release),
  });
  assert.equal(scripts.length, 1);
  await assert.rejects(
    runOperatorRequest({
      deps: { assertServices: services('STOPPED'), remote: () => assert.fail('ran') },
      log: () => {},
      request: operatorRequest(list),
    }),
    DeadDeliveryInputError,
  );
  await assert.rejects(
    runOperatorRequest({
      deps: { assertServices: services('ACTIVE'), remote: () => ({ status: 1, stderr: `role ${ROLE}`, stdout: '' }) },
      log: () => {},
      request: operatorRequest(list),
    }),
    DeadDeliveryToolError,
  );
});

test('refuses any project or app but STABLE before it connects, whatever the inputs', async () => {
  const argv = ['--action=list', `--operator=${OPERATOR}`];
  const stable = { ZEROPS_APP_SERVICE_ID: STABLE_TARGET.services.app, ZEROPS_PROJECT_ID: STABLE_TARGET.projectId };
  for (const env of [
    { ...stable, ZEROPS_PROJECT_ID: STABLE_TARGET.demoProjectId, ZEROPS_TOKEN: 't' },
    { ...stable, ZEROPS_APP_SERVICE_ID: 'other', ZEROPS_TOKEN: 't' },
    stable,
  ]) {
    await assert.rejects(main(argv, { env, log: () => {} }), DeadDeliveryInputError, JSON.stringify(env));
  }
  await assert.rejects(
    main(['--action=list', '--project-id=other'], { env: stable, log: () => {} }),
    { code: 'ERR_PARSE_ARGS_UNKNOWN_OPTION' },
  );
});
