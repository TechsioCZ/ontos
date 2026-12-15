import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import {
  migrationEnv,
  nativeResult,
  probePostgres,
  revokeKey,
  savePublicKey,
  services,
  validateCommand,
  ZeropsHttpError,
} from './zerops-main-vpn.mjs';

const projectId = 'UaSxKjiwQJAAjdugIQq5ZQ';
const env = {
  GITHUB_REPOSITORY: 'TechsioCZ/ontos',
  GITHUB_REF: 'refs/heads/main',
  GITHUB_EVENT_NAME: 'schedule',
  GITHUB_SHA: 'a'.repeat(40),
  MAIN_ZEROPS_PROJECT_ID: projectId,
};
const refresh = ['exec', '--', 'node', '../.github/scripts/zerops-main-publish.mjs', 'refresh'];

test('only the exact main lease refresh can execute on a schedule', () => {
  for (const args of [['up'], refresh, ['down']]) validateCommand(env, args);
  const publish = [...refresh.slice(0, -1), 'publish'];
  validateCommand({ ...env, GITHUB_EVENT_NAME: 'push' }, publish);
  for (const args of [publish, [...refresh, '--extra'], ['exec', '--', 'sh'], ['up', 'extra'], ['down', 'extra']]) {
    assert.throws(() => validateCommand(env, args));
  }
  for (const change of [
    { GITHUB_REF: 'refs/heads/other' },
    { GITHUB_REPOSITORY: 'fork/ontos' },
    { GITHUB_EVENT_NAME: 'pull_request' },
    { MAIN_ZEROPS_PROJECT_ID: 'other' },
    { ZEROPS_PROJECT_ID: 'other' },
  ])
    assert.throws(() => validateCommand({ ...env, ...change }, refresh));
});

function nativeChild(report, code = 7) {
  const script = `
    console.log('private stdout');
    console.error('private stderr');
    if (process.argv[1]) require('node:fs').writeSync(3, process.argv[1]);
    process.exitCode = ${code};
  `;
  return spawn(process.execPath, ['-e', script, report ?? ''], {
    env: {},
    stdio: report === undefined ? 'ignore' : ['ignore', 'ignore', 'ignore', 'pipe'],
  });
}

test('only fixed release stage messages cross fd 3 on failure, preserving the exit code', async (t) => {
  const messages = [];
  t.mock.method(console, 'error', (message) => messages.push(message));
  for (const [report, stage] of [
    ['INSTALL_OWNERS', 'migrating and verifying database owners'],
    ['ASSETS_BUILD', 'preparing the asset build'],
    ['ASSETS_NODE_ASSETS\n', 'retaining or verifying immutable assets (node-assets)'],
    ['ASSETS_UPLOAD', 'uploading assets'],
    ['ASSETS_READBACK', 'reading back published assets'],
    ['ASSETS_VERSION', 'checking the asset version'],
    ['ASSETS_LOOKUP', 'looking up assets'],
    ['ASSETS_ROUTING', 'checking asset routing'],
    ['ASSETS_HEADERS', 'verifying asset response headers'],
    ['ASSETS_BYTES', 'verifying asset bytes'],
    ['ASSETS_TIMEOUT', 'waiting for assets (timed out)'],
  ]) {
    assert.equal(await nativeResult(nativeChild(report)), 7);
    assert.deepEqual(messages.splice(0), [
      `::error::MAIN native command failed while ${stage} (exit 7); output withheld.`,
    ]);
  }
  assert.equal(await nativeResult(nativeChild('ASSETS_UPLOAD', 0)), 0);
  assert.deepEqual(messages, []);
});

test('missing, unknown, multiple and oversized reports never become diagnostics', async (t) => {
  const messages = [];
  t.mock.method(console, 'error', (message) => messages.push(message));
  for (const report of [
    undefined,
    '',
    'constructor',
    'ASSETS_BYTES\n::error::private',
    'ASSETS_BUILD\nASSETS_UPLOAD',
    'x'.repeat(8192),
  ]) {
    assert.equal(await nativeResult(nativeChild(report)), 7);
    assert.deepEqual(messages.splice(0), ['::error::MAIN native command failed (exit 7); output withheld.']);
  }
});

const publicKey = 'A'.repeat(43) + '=';

function keyPath(t) {
  const dir = mkdtempSync(`${tmpdir()}/vpn-test-`);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return `${dir}/public-key`;
}

test('a short write aborts setup without publishing a partial key', async (t) => {
  const file = keyPath(t);
  const shortWrite = (path, value, options) => {
    writeFileSync(path, value.slice(0, 10), options);
    assert.equal(existsSync(file), false);
    throw new Error('disk full');
  };
  assert.throws(() => savePublicKey(file, publicKey, shortWrite), /disk full/);
  assert.equal(existsSync(file), false);
  const send = async () => {
    assert.equal(readFileSync(file, 'utf8'), publicKey);
    return { success: true };
  };
  await revokeKey(file, () => publicKey, send);
});

test('failed persistence still allows one teardown to retry DELETE from memory', async (t) => {
  const file = `${keyPath(t)}/public-key`;
  const delays = [];
  let attempts = 0;
  let derivations = 0;
  await revokeKey(
    file,
    () => {
      derivations++;
      return publicKey;
    },
    async (path, options) => {
      assert.equal(path, `/project/${projectId}/vpn`);
      assert.deepEqual(options, { method: 'DELETE', body: JSON.stringify({ publicKey }) });
      attempts++;
      if (attempts === 1) throw new TypeError('fetch failed');
      if (attempts === 2) throw new ZeropsHttpError(503);
      return { success: true };
    },
    (ms) => delays.push(ms),
  );
  assert.equal(derivations, 1);
  assert.equal(attempts, 3);
  assert.deepEqual(delays, [1000, 2000]);
  assert.equal(existsSync(file), false);
});

test('transient failures stop after three attempts and retain the saved key', async (t) => {
  const file = keyPath(t);
  savePublicKey(file, publicKey);
  let attempts = 0;
  const send = async () => {
    attempts++;
    assert.ok(attempts <= 3);
    throw new ZeropsHttpError(429);
  };
  await assert.rejects(
    revokeKey(
      file,
      () => assert.fail('config already removed'),
      send,
      () => {},
    ),
    /revocation was not confirmed after 3 attempts/,
  );
  assert.equal(attempts, 3);
  assert.equal(readFileSync(file, 'utf8'), publicKey);
});

test('permanent denial is reported immediately and a truncated key is replaced before DELETE', async (t) => {
  const file = keyPath(t);
  writeFileSync(file, publicKey.slice(0, 10));
  let attempts = 0;
  const send = async (_, options) => {
    assert.deepEqual(JSON.parse(options.body), { publicKey });
    attempts++;
    throw new ZeropsHttpError(403);
  };
  await assert.rejects(
    revokeKey(
      file,
      () => publicKey,
      send,
      () => assert.fail('permanent failure must not retry'),
    ),
    /Zerops HTTP 403/,
  );
  assert.equal(attempts, 1);
  assert.equal(readFileSync(file, 'utf8'), publicKey);
});

test('interrupted setup saves only the public key before DELETE and retries without the config', async (t) => {
  const file = keyPath(t);
  let attempts = 0;
  const send = async (path, options) => {
    assert.equal(path, `/project/${projectId}/vpn`);
    assert.deepEqual(options, { method: 'DELETE', body: JSON.stringify({ publicKey }) });
    assert.equal(readFileSync(file, 'utf8'), publicKey);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    attempts++;
    return { success: attempts === 2 };
  };
  await assert.rejects(
    revokeKey(file, () => publicKey, send),
    /revocation was not confirmed/,
  );
  assert.equal(readFileSync(file, 'utf8'), publicKey);
  await revokeKey(file, () => assert.fail('config already removed'), send);
  assert.equal(attempts, 2);
  assert.equal(existsSync(file), false);
});

function fixture() {
  const project = { id: projectId, name: 'OntOS - PROD', status: 'ACTIVE' };
  const list = ['db18', 'migrator', 'spicedb'].map((name, i) => ({
    id: String(i).repeat(22),
    name,
    projectId,
    subdomainAccess: false,
    isSystem: false,
    status: ['ACTIVE', 'STOPPED', 'READY_TO_DEPLOY'][i],
  }));
  const pg = {
    hostname: 'db18',
    port: '5432',
    dbName: 'db/test',
    superUser: 'admin',
    superUserPassword: 'a@:/%#?=',
    password: 'rt',
  };
  const vault = {
    [list[1].id]: {
      ASSORTMENT_DB_PASSWORD: 'a',
      ASSORTMENT_WORKER_DB_PASSWORD: 'worker@/',
      PARTY_REGISTRY_DB_PASSWORD: 'b',
      PARTY_REGISTRY_WORKER_DB_PASSWORD: 'c',
      SHELL_GATEWAY_ISSUER_DB_PASSWORD: 'd',
    },
    [list[2].id]: {
      SPICEDB_DATABASE_PASSWORD: 'e',
      SPICEDB_GRPC_PRESHARED_KEY: 'f',
      SPICEDB_GRPC_TLS_CERT: 'multi\nline',
      SPICEDB_GRPC_TLS_KEY: 'not-for-child',
    },
  };
  const calls = [];
  const get = async (path) => {
    calls.push(path);
    if (path === `/project/${projectId}`) return project;
    if (path === `/project/${projectId}/service-stack?isSystem=false&limit=100`) return { list, total: list.length };
    if (path === `/project/${projectId}/env-file?name=db18&overrideEnvIsolation=service&userOnly=false&reveal=true`) {
      return {
        envFile: Object.entries(pg)
          .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
          .join('\r\n'),
      };
    }
    const [, id, offset, filter] = /^\/service-stack\/(\w+)\/user-data\?limit=100&offset=(\d+)&keyContains=(\w+)$/.exec(
      path,
    );
    const entries = Object.entries(vault[id]).filter(([key]) => key.includes(filter));
    const entry = entries[offset];
    return {
      list: entry ? [{ key: entry[0], content: entry[1], serviceStackId: id, projectId }] : [],
      total: entries.length,
    };
  };
  return { get, list, project, pg, vault, calls };
}

test('the read-only probe checks both responses and closes the pinned connection', async () => {
  const { pg } = fixture();
  const queries = [];
  let config;
  let ended = false;
  class Client extends EventEmitter {
    constructor(options) {
      super();
      config = options;
    }
    async connect() {}
    async query(sql) {
      queries.push(sql);
      return { rows: [{ payload: 'x'.repeat(queries.length === 1 ? 1 : 65536) }] };
    }
    async end() {
      ended = true;
    }
  }
  await probePostgres('10.0.0.2', (key) => pg[key], Client);
  assert.equal(config.host, '10.0.0.2');
  assert.equal(config.port, 5432);
  assert.equal(config.options, '-c default_transaction_read_only=on');
  assert.deepEqual(queries, ["SELECT 'x' AS payload", "SELECT repeat('x', 65536) AS payload"]);
  assert.ok(ended && config.stream.destroyed);
});

test('a disconnect that resolves only when the deadline destroys the socket fails the probe', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { pg } = fixture();
  let stream;
  class Client extends EventEmitter {
    constructor(options) {
      super();
      stream = options.stream;
      stream.on('error', (error) => this.emit('error', error));
    }
    async connect() {}
    async query(sql) {
      return { rows: [{ payload: 'x'.repeat(sql.includes('repeat') ? 65536 : 1) }] };
    }
    async end() {
      const closed = new Promise((resolve) => stream.once('close', resolve));
      t.mock.timers.tick(10000);
      await closed;
    }
  }
  await assert.rejects(probePostgres('10.0.0.2', (key) => pg[key], Client), {
    message: 'PostgreSQL probe failed; output withheld',
  });
  assert.ok(stream.destroyed);
});

test('a truncated or stalled large response fails closed without exposing driver errors', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { pg } = fixture();
  for (const stall of [false, true]) {
    let stream;
    let calls = 0;
    class Client extends EventEmitter {
      constructor(options) {
        super();
        stream = options.stream;
      }
      async connect() {}
      async query() {
        if (++calls === 1) return { rows: [{ payload: 'x' }] };
        if (!stall) return { rows: [{ payload: 'x'.repeat(65535) }] };
        const closed = once(stream, 'close');
        t.mock.timers.tick(10000);
        await closed.catch(() => {});
        throw new Error(pg.superUserPassword);
      }
      async end() {}
    }
    await assert.rejects(probePostgres('10.0.0.2', (key) => pg[key], Client), {
      message: 'PostgreSQL probe failed; output withheld',
    });
    assert.equal(calls, 2);
    assert.ok(stream.destroyed);
  }
});

test('vault filters keys before pagination and reports no matches for a wrong filter', async () => {
  const { get, list } = fixture();
  const path = `/service-stack/${list[2].id}/user-data?limit=100&offset=`;
  assert.deepEqual(await get(`${path}0&keyContains=WRONG_`), { list: [], total: 0 });
  const page = await get(`${path}1&keyContains=TLS_`);
  assert.equal(page.total, 2);
  assert.equal(page.list[0].key, 'SPICEDB_GRPC_TLS_KEY');
});

test('refresh reads generated db18 credentials only; migration adds the exact runtime identities and SpiceDB', async () => {
  const { get, calls } = fixture();
  const stacks = await services(get);
  const pair = await migrationEnv(stacks, '10.0.0.2', true, get);
  assert.equal(calls.length, 3);
  assert.equal(pair.DATABASE_ADMIN_URL, 'postgresql://admin:a%40%3A%2F%25%23%3F%3D@10.0.0.2:5432/db%2Ftest');
  assert.equal(pair.DATABASE_URL, 'postgresql://ontos_runtime:rt@10.0.0.2:5432/db%2Ftest');
  assert.equal(pair.SPICEDB_DATABASE_PASSWORD, undefined);
  const settings = await migrationEnv(stacks, '10.0.0.2', false, get);
  assert.deepEqual(settings, {
    ...pair,
    ASSORTMENT_DATABASE_URL: 'postgresql://assortment_runtime:a@10.0.0.2:5432/db%2Ftest',
    ASSORTMENT_WORKER_DATABASE_URL: 'postgresql://assortment_worker:worker%40%2F@10.0.0.2:5432/db%2Ftest',
    PARTY_REGISTRY_DATABASE_URL: 'postgresql://party_registry_runtime:b@10.0.0.2:5432/db%2Ftest',
    PARTY_REGISTRY_WORKER_DATABASE_URL: 'postgresql://party_registry_worker:c@10.0.0.2:5432/db%2Ftest',
    SHELL_GATEWAY_ISSUER_DATABASE_URL: 'postgresql://shell_gateway_issuer:d@10.0.0.2:5432/db%2Ftest',
    SPICEDB_DATABASE_PASSWORD: 'e',
    SPICEDB_PRESHARED_KEY: 'f',
    SPICEDB_CA_CERT: 'multi\nline',
    SPICEDB_ENDPOINT: 'spicedb:50051',
  });
});

test('foreign, public, ambiguous, pooled or masked inputs cannot reach the child', async () => {
  for (const change of [
    (f) => {
      f.project.name = 'ontos-main';
    },
    (f) => {
      f.list[0].projectId = 'other';
    },
    (f) => {
      f.list[0].subdomainAccess = true;
    },
    (f) => {
      f.list[1].name = 'db18';
    },
    (f) => {
      f.pg.hostname = 'other';
    },
    (f) => {
      f.pg.port = '6432';
    },
    (f) => {
      f.pg.superUserPassword = 'REDACTED';
    },
    (f) => {
      delete f.pg.password;
    },
    (f) => {
      delete f.vault[f.list[1].id].ASSORTMENT_WORKER_DB_PASSWORD;
    },
    (f) => {
      f.vault[f.list[2].id].SPICEDB_DATABASE_PASSWORD = '*****';
    },
  ]) {
    const f = fixture();
    change(f);
    await assert.rejects(async () => migrationEnv(await services(f.get), '10.0.0.2', false, f.get));
  }
});
