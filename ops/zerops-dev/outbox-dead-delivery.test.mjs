import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  ACTIONS,
  DeadDeliveryInputError,
  MAX_REASON_LENGTH,
  deadDeliveryRequest,
  deadDeliveryScript,
  resolveDeadDelivery,
} from './outbox-dead-delivery.mjs';

const delivery = {
  action: 'release',
  messageId: '510a39db-7124-4bda-8e18-b26fb8c1c982',
  operator: 'github:release-team via zerops-dev outbox-dead-delivery',
  reason: "Search continuation killed by the install's migrations; the new release re-requests it",
  tenantId: '3f3bacd0-8dc8-4228-820a-5b245f15c8c0',
  workerKey: 'commerce.search.run-search-projection-work',
};

test('offers exactly the tool’s two resolving actions', () => {
  assert.deepEqual(ACTIONS, ['redrive', 'release']);
  for (const action of ACTIONS) assert.equal(deadDeliveryRequest({ ...delivery, action }).action, action);
  assert.throws(() => deadDeliveryRequest({ ...delivery, action: 'list' }), DeadDeliveryInputError);
});

test('refuses ids, worker keys and texts the tool would refuse, before anything connects', () => {
  const refused = [
    { tenantId: '3F3BACD0-8DC8-4228-820A-5B245F15C8C0' },
    { tenantId: 'not-a-uuid' },
    { messageId: "510a39db-7124-4bda-8e18-b26fb8c1c982' ; rm -rf /" },
    { workerKey: 'Commerce.Search' },
    { workerKey: 'commerce search' },
    { reason: '' },
    { reason: 'two\nlines' },
    { reason: 'tab\there' },
    { reason: 'x'.repeat(MAX_REASON_LENGTH + 1) },
    { operator: '' },
  ];
  for (const change of refused) {
    assert.throws(() => deadDeliveryRequest({ ...delivery, ...change }), DeadDeliveryInputError, JSON.stringify(change));
  }
});

test('runs only the audited tool for the one delivery, every value quoted for the remote shell', () => {
  const script = deadDeliveryScript(deadDeliveryRequest(delivery));
  const lines = script.split('\n');
  assert.equal(lines[0], 'set -eu');
  assert.ok(lines.includes('cd /var/www/app'));
  const calls = lines.filter((line) => line.startsWith('node '));
  assert.deepEqual(calls, [
    "node scripts/outbox-dead-delivery.mts release --tenant-id '3f3bacd0-8dc8-4228-820a-5b245f15c8c0' --message-id '510a39db-7124-4bda-8e18-b26fb8c1c982' --worker-key 'commerce.search.run-search-projection-work' --operator 'github:release-team via zerops-dev outbox-dead-delivery' --reason 'Search continuation killed by the install'\\''s migrations; the new release re-requests it'",
  ]);
});

test('resolves on the app container only while the app is active, and logs ids and the action only', async () => {
  const logged = [];
  const scripts = [];
  const request = deadDeliveryRequest(delivery);
  await resolveDeadDelivery({
    config: {},
    deps: { assertServices: async () => ({ app: { status: 'ACTIVE' } }), remote: (script) => scripts.push(script) },
    log: (line) => logged.push(line),
    request,
  });
  assert.equal(scripts.length, 1);
  assert.deepEqual(logged, [
    'outbox dead delivery: release --tenant-id 3f3bacd0-8dc8-4228-820a-5b245f15c8c0 --message-id 510a39db-7124-4bda-8e18-b26fb8c1c982 --worker-key commerce.search.run-search-projection-work',
  ]);
  await assert.rejects(
    resolveDeadDelivery({
      config: {},
      deps: { assertServices: async () => ({ app: { status: 'STOPPED' } }), remote: () => assert.fail('ran') },
      log: () => {},
      request,
    }),
    DeadDeliveryInputError,
  );
});
