import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inspect as render } from 'node:util';

import { ensureStageLogins, redactor, waitForDatabase } from './stage-logins.mjs';

const stable = 't1ljmn3DRDafgi8AuPvhdQ';
const dev = 'TMULOfPyTFWAKabzFcvANQ';
const legacy = ['party_registry_runtime', 'party_registry_worker', 'shell_gateway_issuer'];
const additions = ['assortment_runtime', 'assortment_worker'];
const keys = new Map([
  ['assortment_runtime', 'ASSORTMENT_DATABASE_PASSWORD'],
  ['party_registry_runtime', 'PARTY_REGISTRY_DATABASE_PASSWORD'],
  ['party_registry_worker', 'PARTY_REGISTRY_WORKER_DATABASE_PASSWORD'],
  ['assortment_worker', 'ASSORTMENT_WORKER_DATABASE_PASSWORD'],
  ['shell_gateway_issuer', 'SHELL_GATEWAY_ISSUER_DATABASE_PASSWORD'],
]);

// Keep the two authorities independent: publishing a secret does not make it a working login.
function fixture(inspection = {}) {
  const logins = new Map(legacy.map((role) => [role, `synthetic-${role}-password`]));
  const secrets = new Map([...logins].map(([role, password]) => [keys.get(role), password]));
  const writes = [];
  const verified = [];
  const input = {
    adminUrl: 'postgresql://db18:synthetic-admin-password@db18:5432/db',
    explicitRoles: [...keys.keys()],
    roleSecrets: new Map(keys),
    inspect: () => ({
      database: 'db', user: 'db18', marker: null, schemas: ['core'], roles: [...logins.keys()], ...inspection,
    }),
    store: {
      async list(serviceId) {
        return [...secrets].map(([key, content]) => ({ id: `${serviceId}-${key}`, key, content }));
      },
      async create(serviceId, key, value) {
        writes.push(['secret', key]);
        assert.ok(!secrets.has(key), 'must not replace a stored secret');
        assert.ok(typeof value === 'string' && value.trim().length > 0);
        secrets.set(key, value);
      },
    },
    async createMissing({ database, passwords }) {
      writes.push(['roles', Object.keys(passwords).sort()]);
      assert.equal(database, 'db');
      for (const [role, password] of Object.entries(passwords)) {
        assert.ok(!logins.has(role), 'must not alter an existing login');
        assert.ok(secrets.has(keys.get(role)) && secrets.get(keys.get(role)) === password,
          'a login must be recoverable from its stored secret before creation');
        logins.set(role, password);
      }
    },
    async verify({ database, passwords }) {
      assert.equal(database, 'db');
      for (const [role, password] of Object.entries(passwords)) {
        if (!logins.has(role) || logins.get(role) !== password) throw new Error(`login refused: ${password}`);
      }
      verified.push(Object.keys(passwords).sort());
    },
  };
  return { input, logins, secrets, writes, verified };
}

async function refusesWithoutWrites(state, expected) {
  await assert.rejects(ensureStageLogins(state.input), (error) => {
    const message = render(error, { depth: null });
    for (const value of ['synthetic-admin-password', ...state.secrets.values()]) {
      assert.ok(!message.includes(value), 'credential exposed in refusal');
    }
    assert.match(error.message, expected);
    return true;
  });
  assert.deepEqual(state.writes, []);
}

test('legacy STABLE without a marker creates only missing logins and authenticates the complete manifest', async (t) => {
  const { input, writes, verified, secrets } = fixture();
  const output = [];
  for (const stream of [process.stdout, process.stderr]) {
    t.mock.method(stream, 'write', (chunk) => {
      output.push(String(chunk));
      return true;
    });
  }
  const result = await ensureStageLogins(input);
  t.mock.restoreAll();
  assert.deepEqual(writes.filter(([kind]) => kind === 'roles'), [['roles', additions]]);
  assert.deepEqual(writes.filter(([kind]) => kind === 'secret').map(([, key]) => key).sort(),
    additions.map((role) => keys.get(role)).sort());
  assert.deepEqual(verified.at(-1), [...keys.keys()].sort());
  const visible = output.join('') + render(result, { depth: null });
  for (const value of ['synthetic-admin-password', ...secrets.values()]) {
    assert.ok(!visible.includes(value), 'credential exposed in output or result');
  }
});

test('a secret published before an interruption is reused, not replaced', async () => {
  const { input, secrets, logins } = fixture();
  secrets.set(keys.get('assortment_runtime'), 'synthetic-published-password');
  await ensureStageLogins(input);
  assert.ok(logins.get('assortment_runtime') === 'synthetic-published-password');
});

test('a partial apply reuses published secrets, creates only the remaining role and then becomes read-only', async () => {
  const { input, logins, secrets, writes, verified } = fixture({ marker: `ontos-stable:${stable}` });
  const create = input.createMissing;
  input.createMissing = async ({ database, passwords }) => {
    const [first] = Object.entries(passwords);
    await create({ database, passwords: Object.fromEntries([first]) });
    throw new Error('connection interrupted');
  };
  await assert.rejects(ensureStageLogins(input), { message: 'Unable to create missing STABLE logins: connection interrupted' });
  assert.equal(logins.size, legacy.length + 1);
  const remaining = additions.filter((role) => !logins.has(role));
  const published = new Map(secrets);
  input.createMissing = create;
  writes.length = 0;
  await ensureStageLogins(input);
  assert.deepEqual(writes, [['roles', remaining]]);
  assert.deepEqual(secrets, published);
  assert.deepEqual(verified.at(-1), [...keys.keys()].sort());
  writes.length = 0;
  verified.length = 0;
  await ensureStageLogins(input);
  assert.deepEqual(writes, []);
  assert.deepEqual(verified.at(-1), [...keys.keys()].sort());
});

test('rejects the service name as the database even when the session agrees', async () => {
  const state = fixture({ database: 'db18' });
  state.input.adminUrl = new URL('/db18', state.input.adminUrl).href;
  await refusesWithoutWrites(state, /must target STABLE db18:5432\/db\b/u);
});

const installed = /installed STABLE core schema and all legacy logins/u;
for (const [reason, inspection, expected] of [
  ['a DEV marker', { marker: `ontos-stable:${dev}` }, /Foreign database marker/u],
  ['an unrelated database comment', { marker: 'other environment' }, /Foreign database marker/u],
  ['a different database', { database: 'other' }, /Unexpected db18 administrative session/u],
  ['a different session user', { user: 'other' }, /Unexpected db18 administrative session/u],
  ['no core schema', { schemas: ['public'] }, installed],
  ...legacy.map((missing) => [`no ${missing} login`, { roles: legacy.filter((role) => role !== missing) }, installed]),
]) {
  test(`refuses ${reason} before provisioning`, () => refusesWithoutWrites(fixture(inspection), expected));
}

test('an existing login with no stored secret is never given a replacement', async () => {
  const state = fixture();
  state.secrets.delete(keys.get('shell_gateway_issuer'));
  await refusesWithoutWrites(state, /Existing login shell_gateway_issuer has no app password secret/u);
});

test('a partially provisioned assortment login also requires its original secret', async () => {
  const state = fixture();
  state.logins.set('assortment_runtime', 'synthetic-existing-password');
  await refusesWithoutWrites(state, /Existing login assortment_runtime has no app password secret/u);
});

test('a stale password for an existing role stops all writes, even when missing roles come first', async () => {
  const state = fixture();
  state.secrets.set(keys.get('shell_gateway_issuer'), 'synthetic-stale-password');
  await refusesWithoutWrites(state, /Existing STABLE login verification failed/u);
});

test('a newly created login that cannot authenticate fails provisioning', async () => {
  const { input, logins } = fixture();
  const create = input.createMissing;
  input.createMissing = async (request) => {
    await create(request);
    logins.set('assortment_worker', 'synthetic-wrong-password');
  };
  // The cause is kept, the password it carried is not.
  await assert.rejects(ensureStageLogins(input), { message: 'Full STABLE login verification failed: login refused: ***' });
  assert.ok(logins.has('assortment_worker'));
});

test('an unreachable db18 refuses with the launcher cause, every credential redacted', async () => {
  const state = fixture();
  state.input.adminUrl = 'postgresql://ontos_admin:synthetic-admin-password@db18:5432/db';
  state.input.inspect = () => {
    throw new Error(
      'database inspect failed: connect ECONNREFUSED postgresql://ontos_admin:synthetic-admin-password@db18:5432/db as ontos_admin',
    );
  };
  await refusesWithoutWrites(state, /^Unable to inspect STABLE db18: database inspect failed: connect ECONNREFUSED \*\*\* as \*\*\*$/u);
});

test('redaction replaces the URL, password, decoded password, a distinct user and named secrets', () => {
  const redact = redactor('postgresql://admin%2Bx:p%40ss@db18:5432/db', ['synthetic-token']);
  assert.equal(
    redact('postgresql://admin%2Bx:p%40ss@db18:5432/db p@ss p%40ss admin+x synthetic-token db18'),
    '*** *** *** *** *** db18',
  );
  // A user named like the host is no secret: the host is printed anyway.
  assert.equal(redactor('postgresql://db18:secret@db18:5432/db')('db18 refused secret'), 'db18 refused ***');
});

test('waits until db18 accepts a connection through the VPN, then goes on', async () => {
  let clock = 0;
  const attempts = [];
  await waitForDatabase(
    { host: 'db18', port: '5432' },
    {
      attempt: async ({ host, port }) => {
        attempts.push(`${host}:${port}`);
        if (attempts.length < 3) throw Object.assign(new Error('refused'), { code: attempts.length === 1 ? 'ENOTFOUND' : 'ECONNREFUSED' });
      },
      now: () => clock,
      pause: async (ms) => {
        clock += ms;
      },
    },
  );
  assert.deepEqual(attempts, ['db18:5432', 'db18:5432', 'db18:5432']);
  assert.equal(clock, 2000);
});

test('a database that never answers refuses at the deadline with the last error', async () => {
  let clock = 0;
  let attempts = 0;
  await assert.rejects(
    waitForDatabase(
      { host: 'db18', port: '5432' },
      {
        attempt: async () => {
          attempts += 1;
          throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' });
        },
        deadlineMs: 10_000,
        now: () => clock,
        pause: async (ms) => {
          clock += ms;
        },
      },
    ),
    { message: 'STABLE db18:5432 did not accept a connection through the VPN within 10 s (last error: ECONNREFUSED)' },
  );
  assert.equal(attempts, 11);
});

test('the real probe connects to a listening server', async () => {
  const { createServer } = await import('node:net');
  const server = createServer((socket) => socket.destroy());
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await waitForDatabase({ host: '127.0.0.1', port: String(server.address().port) }, { deadlineMs: 5000 });
  } finally {
    server.close();
  }
});
