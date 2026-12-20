import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import {
  ADDRESS_CONSUMER_CREDENTIALS,
  ADDRESS_READER_WORKLOAD,
  DEMO_ADDRESS_READER_NAME,
  DEMO_STOREFRONT_APP_ID,
  addressReader,
  demoId,
  main,
  openSealed,
  sealFor,
  writeSealedProjectionKey,
} from './demo-storefront.mjs';

const demo = {
  legalEntityId: '00000000-0000-4000-8000-0000000000e1',
  owner: { email: 'demo-owner@example.test', password: 'owner-password', principalId: '00000000-0000-4000-8000-0000000000a1' },
  tenantId: '00000000-0000-4000-8000-0000000000f1',
};
const READER = '00000000-0000-4000-8000-0000000000b1';
const KEY = 'issued-reader-key-value';

/** A Demo tenant and secret store held in memory; every call is recorded. */
const fakes = ({ owners = {}, managed = [] } = {}) => {
  const calls = [];
  const lines = [];
  const deps = {
    grant: (input) => {
      calls.push(['grant', input]);
      return { changed: true, revision: 1, storefrontApplicationId: 'application' };
    },
    post: async (route, body) => {
      calls.push(['post', route, body]);
      return { authBindingId: 'binding', secret: KEY };
    },
    readOwnerSecrets: async () => owners,
    remote: (script) => calls.push(['remote', script]),
    shell: {
      createServicePrincipal: async (_cookie, name) => {
        calls.push(['create', name]);
        return READER;
      },
      listManaged: async () => managed,
      signIn: async () => 'cookie',
    },
    restartApp: async () => calls.push(['restart']),
    signOut: async () => calls.push(['sign-out']),
    storeOwnerSecrets: async (additions) => calls.push(['store', additions]),
    waitForShell: async () => calls.push(['wait-shell']),
  };
  return { calls, deps, lines, log: (line) => lines.push(line) };
};

test('a stored address reader key is kept, and a run without --apply only reads', async () => {
  const kept = fakes({ owners: { 'commerce-search': { [ADDRESS_CONSUMER_CREDENTIALS]: '[]' } } });
  assert.deepEqual(await addressReader({ apply: true, demo, deps: kept.deps, log: kept.log }), { added: false, applied: false });
  assert.deepEqual(kept.calls, []);
  const planned = fakes();
  assert.deepEqual(await addressReader({ apply: false, demo, deps: planned.deps, log: planned.log }), { added: false, applied: false });
  assert.deepEqual(planned.calls, []);
  assert.match(planned.lines.join('\n'), /missing, would create \(value withheld\)/u);
});

test('a missing key gets the reader Principal, its workload, the SEARCH grant and one stored key, never printed', async () => {
  const run = fakes({ owners: { 'commerce-search': { COMMERCE_SEARCH_PREVIEW_KEYS: 'kept' } } });
  assert.deepEqual(await addressReader({ apply: true, demo, deps: run.deps, log: run.log }), {
    added: true,
    applied: true,
    principalId: READER,
  });
  assert.deepEqual(run.calls.map(([kind]) => kind), ['create', 'remote', 'grant', 'post', 'sign-out', 'store', 'restart', 'wait-shell']);
  assert.equal(run.calls[0][1], DEMO_ADDRESS_READER_NAME);
  assert.ok(run.calls[1][1].includes('register-stage-workloads.mts'));
  const grant = run.calls[2][1];
  assert.equal(grant.readerPrincipalId, READER);
  assert.equal(grant.storefrontAppId, DEMO_STOREFRONT_APP_ID);
  assert.equal(grant.idempotencyKey, demoId(demo.tenantId, `address-reader-grant:SEARCH:${READER}`));
  assert.deepEqual(run.calls[3].slice(1), [
    '/identity/api-keys/managed',
    { name: DEMO_ADDRESS_READER_NAME, principalId: READER, scope: 'tenant-managed' },
  ]);
  const [, stored] = run.calls[5];
  assert.deepEqual(Object.keys(stored), ['commerce-search']);
  assert.deepEqual(JSON.parse(stored['commerce-search'][ADDRESS_CONSUMER_CREDENTIALS]), [
    { apiKey: KEY, principalId: READER, tenantId: demo.tenantId },
  ]);
  assert.ok(!run.lines.join('\n').includes(KEY), 'no key value is logged');
});

test('the workload registration names only the reader in the selling company', async () => {
  const run = fakes();
  await addressReader({ apply: true, demo, deps: run.deps, log: run.log });
  const script = run.calls.find(([kind]) => kind === 'remote')[1];
  const encoded = script.match(/printf %s '([A-Za-z0-9+/=]+)' \| base64 -d >"\$private\/workloads\.json"/u)[1];
  assert.deepEqual(JSON.parse(Buffer.from(encoded, 'base64').toString('utf8')), {
    schemaVersion: 1,
    tenants: [
      {
        ownerPrincipalId: demo.owner.principalId,
        tenantId: demo.tenantId,
        workloads: [{ legalEntityId: demo.legalEntityId, principalId: READER, workloadKey: ADDRESS_READER_WORKLOAD }],
      },
    ],
  });
});

test('a reader left with an unstored key by an unfinished run is rotated; a foreign Principal of that name is refused', async () => {
  const leftover = { displayName: DEMO_ADDRESS_READER_NAME, key: { authBindingId: 'old' }, kind: 'service', principalId: READER, principalStatus: 'active' };
  for (const apply of [false, true]) {
    const orphan = fakes({ managed: [leftover] });
    await assert.rejects(addressReader({ resume: true, apply, demo, deps: orphan.deps, log: orphan.log }), /cannot rotate/u);
    assert.deepEqual(orphan.calls, []);
  }
  const run = fakes({ managed: [leftover] });
  await addressReader({ apply: true, demo, deps: run.deps, log: run.log });
  assert.ok(!run.calls.some(([kind]) => kind === 'create'));
  const rotation = run.calls.find(([kind]) => kind === 'post');
  assert.equal(rotation[1], '/identity/api-keys/managed/rotate');
  assert.equal(rotation[2].oldAuthBindingId, 'old');
  const foreign = fakes({ managed: [{ ...leftover, kind: 'integration' }] });
  await assert.rejects(addressReader({ apply: true, demo, deps: foreign.deps, log: foreign.log }), /not an active service principal/u);
  assert.deepEqual(foreign.calls, []);
});

test('the app restarts only after the key is stored, and not when storing fails', async () => {
  const run = fakes();
  run.deps.storeOwnerSecrets = async () => {
    throw new Error('store failed');
  };
  await assert.rejects(addressReader({ apply: true, demo, deps: run.deps, log: run.log }), /store failed/u);
  assert.ok(!run.calls.some(([kind]) => kind === 'restart' || kind === 'wait-shell'), 'no restart before a stored key');
});

const keyPair = () =>
  generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { format: 'pem', type: 'pkcs8' },
    publicKeyEncoding: { format: 'pem', type: 'spki' },
  });

test('a sealed document opens only with its private key and untouched', () => {
  const { privateKey, publicKey } = keyPair();
  const doc = {
    clientId: READER,
    marketId: 'm',
    secret: 'client-secret-value',
    sellingLegalEntityId: demo.legalEntityId,
    storefrontAppId: 'ontos-demo-search',
    storefrontApplicationId: 'a',
  };
  const sealed = sealFor(publicKey, doc);
  assert.deepEqual(openSealed(privateKey, sealed), doc);

  assert.throws(() => openSealed(privateKey, { ...sealed, tag: `${sealed.tag[0] === 'A' ? 'B' : 'A'}${sealed.tag.slice(1)}` }));
  assert.throws(() => openSealed(keyPair().privateKey, sealed));
  assert.throws(() => openSealed(privateKey, { kind: 'other' }), /not a sealed DEV document/u);
});

test('open-sealed writes the client file once with mode 600, without config, and prints no secret', async () => {
  const { privateKey, publicKey } = keyPair();
  const doc = {
    clientId: READER,
    marketId: 'm',
    secret: 'client-secret-value',
    sellingLegalEntityId: demo.legalEntityId,
    storefrontAppId: 'ontos-demo-search',
    storefrontApplicationId: 'a',
  };
  const dir = mkdtempSync(path.join(tmpdir(), 'ontos-open-sealed-'));
  try {
    const key = path.join(dir, 'key.pem');
    const sealed = path.join(dir, 'sealed.json');
    const out = path.join(dir, 'client.json');
    writeFileSync(key, privateKey);
    writeFileSync(sealed, JSON.stringify(sealFor(publicKey, doc)));
    const lines = [];
    const result = await main(['open-sealed', '--key', key, '--input', sealed, '--output', out], { env: {}, log: (line) => lines.push(line) });
    assert.deepEqual(JSON.parse(readFileSync(out, 'utf8')), doc);
    assert.equal(statSync(out).mode & 0o777, 0o600);
    assert.ok(!`${JSON.stringify(result)}${lines.join('\n')}`.includes('client-secret-value'));
    const before = readFileSync(out, 'utf8');
    await assert.rejects(main(['open-sealed', '--key', key, '--input', sealed, '--output', out], { env: {} }), { code: 'EEXIST' });
    assert.equal(readFileSync(out, 'utf8'), before);
    await assert.rejects(main(['open-sealed', '--key', key], { env: {} }), /Usage/u);
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test('the Search projection key leaves only sealed, mode 600, and open-sealed gives the DEV proof its {apiKey} file', async () => {
  const { privateKey, publicKey } = keyPair();
  const dir = mkdtempSync(path.join(tmpdir(), 'ontos-projection-key-'));
  try {
    const sealed = path.join(dir, 'search-projection-key.sealed.json');
    const key = path.join(dir, 'key.pem');
    const out = path.join(dir, 'search-projection-key.json');
    writeSealedProjectionKey({ output: sealed, recipient: publicKey }, 'projection-key-value');
    assert.equal(statSync(sealed).mode & 0o777, 0o600);
    assert.ok(!readFileSync(sealed, 'utf8').includes('projection-key-value'));
    writeFileSync(key, privateKey);
    const lines = [];
    const result = await main(['open-sealed', '--key', key, '--input', sealed, '--output', out], { env: {}, log: (line) => lines.push(line) });
    assert.deepEqual(JSON.parse(readFileSync(out, 'utf8')), { apiKey: 'projection-key-value' });
    assert.equal(statSync(out).mode & 0o777, 0o600);
    assert.ok(!`${JSON.stringify(result)}${lines.join('\n')}`.includes('projection-key-value'));
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});
