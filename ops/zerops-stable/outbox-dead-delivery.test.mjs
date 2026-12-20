import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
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
  publicFailure,
  publicList,
  publicOutcome,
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
const HOST = 'db18';
const listed = (lastError, delivery = ` delivery=${DELIVERY}`) =>
  `--tenant-id ${TENANT} --message-id ${MESSAGE} --worker-key ${WORKER} (attempts 5)${delivery} consumer=commerce.search ` +
  `trackedRevision=${'a'.repeat(64)} deadSince=2026-12-20T05:00:00.000Z lastError=${lastError}`;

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
  const listing = operatorScript(operatorRequest(list));
  assert.deepEqual(
    listing.split('\n').filter((line) => line.startsWith('node ')),
    [`node scripts/outbox-dead-delivery.mts list --limit ${String(LIST_LIMIT)}`],
  );
  const releasing = operatorScript(operatorRequest(release));
  const [call] = releasing.split('\n').filter((line) => line.startsWith('node '));
  assert.match(call, /^node scripts\/outbox-dead-delivery\.mts release --tenant-id '/u);
  assert.doesNotMatch(releasing, /redrive/u);
  // The reason is inert in the remote shell: sh reads it back as the one literal argument it was.
  const echoed = spawnSync(
    'sh',
    ['-c', call.replace(/^node scripts\/outbox-dead-delivery\.mts /u, 'printf "%s\\n" ')],
    {
      encoding: 'utf8',
    },
  );
  assert.equal(echoed.stdout.split('\n').at(-2), release.reason);
  for (const script of [listing, releasing]) assert.equal(spawnSync('sh', ['-n'], { input: script }).status, 0);
});

test('a list prints per delivery its ids, worker key, attempts and time, and the total; never its error', () => {
  const output = [
    'Welcome to the app container',
    listed(JSON.stringify(`password authentication failed for user "${ROLE}" at ${HOST}`)),
    listed('none', ''),
  ].join('\n');
  const printed = publicList(output);
  assert.deepEqual(printed, [
    `delivery ${DELIVERY} --tenant-id ${TENANT} --message-id ${MESSAGE} --worker-key ${WORKER} attempts 5 deadSince 2026-12-20T05:00:00.000Z`,
    `delivery (not printed by the serving release) --tenant-id ${TENANT} --message-id ${MESSAGE} --worker-key ${WORKER} attempts 5 deadSince 2026-12-20T05:00:00.000Z`,
    'total: 2 dead Outbox deliveries',
    "1 other line(s) of the tool's output withheld",
  ]);
  assert.doesNotMatch(printed.join('\n'), new RegExp(`${ROLE}|${HOST}|commerce\\.search |Welcome`, 'u'));
  assert.deepEqual(publicList('No dead Outbox deliveries match.\n'), ['total: 0 dead Outbox deliveries']);
  const full = Array.from({ length: LIST_LIMIT }, () => listed('none')).join('\n');
  assert.match(
    publicList(full).at(-1),
    /total: 500 dead Outbox deliveries \(the tool lists at most 500; more may be dead\)/u,
  );
  assert.throws(() => publicList(`error: role ${ROLE}`), /no list this mode can read/u);
});

test('a release prints only the ids of the tool outcome line, also from a release whose line names a role', () => {
  const request = operatorRequest(release);
  const expected = [
    `Released delivery ${DELIVERY}: --tenant-id ${TENANT} --message-id ${MESSAGE} --worker-key ${WORKER}`,
  ];
  assert.deepEqual(publicOutcome(`${expected[0]}\n`, request), expected);
  const old = `Released delivery ${DELIVERY} (--tenant-id ${TENANT} --message-id ${MESSAGE} --worker-key ${WORKER} (attempts 5)); now released, recorded by ${ROLE} at 2026-12-20T05:00:00.000Z`;
  assert.deepEqual(publicOutcome(old, request), expected);
  // Another delivery's line, or none at all, is withheld.
  const other = expected[0].replace(MESSAGE, DELIVERY);
  assert.match(publicOutcome(other, request)[0], /no outcome line this mode can read/u);
});

test('a failure prints the tool code and code-written reason, else its exit status: never its output', () => {
  const reason =
    'The release did not take effect (outbox_delivery_not_dead: Only a dead Outbox delivery can be redriven or released; this delivery is pending)';
  const failed = {
    status: 1,
    stderr: `[05:00:00.000] ERROR (#2): OutboxDeadDeliveryCommandError: ${reason}\n    at resolutionFailure (file:///var/www/app/scripts/outbox-dead-delivery.mts:111:3)`,
    stdout: '',
  };
  assert.equal(publicFailure(failed), `the tool refused: ${reason}`);
  for (const stderr of [
    '[05:00:00.000] ERROR (#2): OutboxDeadDeliveryCommandError: \n    at resolutionFailure',
    `DatabaseConnectionError: password authentication failed for user "${ROLE}" at ${HOST}`,
  ]) {
    const printed = publicFailure({ status: 1, stderr, stdout: '' });
    assert.equal(printed, 'the tool failed (exit 1) without a reason this mode can print; its output is withheld');
  }
  assert.match(
    publicFailure({ status: 255, stderr: `ssh: Could not resolve hostname app`, stdout: '' }),
    /ssh could not reach/u,
  );
});

test('runs on STABLE only while its app is active, and logs the operator and the ids, never the reason', async () => {
  const logged = [];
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
    log: (line) => logged.push(line),
    request: operatorRequest(release),
  });
  assert.equal(scripts.length, 1);
  assert.deepEqual(logged, [
    `outbox dead delivery on STABLE: release --tenant-id ${TENANT} --message-id ${MESSAGE} --worker-key ${WORKER}, by ${OPERATOR}`,
    `Released delivery ${DELIVERY}: --tenant-id ${TENANT} --message-id ${MESSAGE} --worker-key ${WORKER}`,
  ]);
  assert.doesNotMatch(logged.join('\n'), /old release|ontos_admin/u);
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
    (error) => error instanceof DeadDeliveryToolError && !error.message.includes(ROLE),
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
    /Unknown option/u,
  );
});
