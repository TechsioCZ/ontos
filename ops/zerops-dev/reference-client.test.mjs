import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { install } from './reference-deploy.mjs';
import { existsSync, statSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { demoId, DEMO_ADDRESS_READER_NAME, DEMO_MARKET_CODE, REFERENCE_STOREFRONT_APP_ID } from './demo-storefront.mjs';
import { DEV_PROJECT_ID } from './lifecycle.mjs';
import { provision } from './reference-client.mjs';

const tenantId = '3f3bacd0-8dc8-4228-820a-5b245f15c8c0';
const id = (n) => `0198c000-0000-7000-8000-00000000000${n}`;
const legalEntityId = '6c182746-49ca-4074-93f5-3bdfa4d6139b';
const shop = 'kWAsjGyoTHClG0pL4S1GJA';
const host = 'ontos-shop.web-revolution.cz';
const marketId = demoId(tenantId, `market:${DEMO_MARKET_CODE}`);
const shell = 'https://ontos.web-revolution.cz';
const receipt = { productId: id(8), query: 'Červená židle' };
const fixture = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'reference-client-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const config = JSON.parse(readFileSync(new URL('../zerops-stable/example.config.json', import.meta.url)));
  config.projectId = DEV_PROJECT_ID;
  for (const key of ['shop', 'n1']) {
    delete config.services[key];
    delete config.variables[key];
  }
  config.origins = {
    shell,
    storefront: 'https://ontos-akros.web-revolution.cz',
    shop: `https://${host}`,
    n1: 'https://ontos-n1.web-revolution.cz',
  };
  const demo = {
    tenantId,
    legalEntityId,
    owner: { principalId: id(2), email: 'demo-owner@ontos.web-revolution.cz', password: 'fixture' },
  };
  const app = {
    storefrontAppId: REFERENCE_STOREFRONT_APP_ID,
    storefrontApplicationRef: { tenantId, resourceId: id(3) },
    lifecycle: 'ACTIVE',
    effectiveInterval: { effectiveFrom: '2026-01-01T00:00:00Z' },
    allowedChannels: ['B2C'],
    allowedOrigins: [config.origins.shop],
  };
  const common = {
    marketRef: { tenantId, resourceId: marketId },
    sellingLegalEntityRef: { tenantId, resourceId: legalEntityId },
    effectivePeriod: { startsAt: '2026-01-01T00:00:00Z' },
  };
  const market = {
    ...common,
    definitionRevisionRef: { tenantId, resourceId: id(4) },
    lifecycle: 'ACTIVE',
    marketCode: DEMO_MARKET_CODE,
    channels: ['B2C'],
    supportedLocales: ['cs'],
  };
  const association = {
    ...common,
    storefrontRef: { appId: app.storefrontAppId, tenantId },
    channel: 'B2C',
    marketDefinitionRevisionRef: market.definitionRevisionRef,
  };
  const target = {
    activeAppVersion: null,
    subdomainAccess: false,
    name: 'shop',
    id: shop,
    projectId: DEV_PROJECT_ID,
    status: 'STOPPED',
  };
  const entries = [],
    managed = [],
    events = [];
  const reader = {
    displayName: DEMO_ADDRESS_READER_NAME,
    principalId: id(9),
    kind: 'service',
    principalStatus: 'active',
    key: { name: DEMO_ADDRESS_READER_NAME, bindingStatus: 'active', enabled: true },
  };
  const deps = {
    client: {
      shop: async () => target,
      project: async () => ({ id: DEV_PROJECT_ID }),
      service: async (serviceId) => ({
        id: serviceId,
        name: Object.keys(config.services).find((key) => config.services[key] === serviceId),
        projectId: DEV_PROJECT_ID,
        status: 'ACTIVE',
      }),
    },
    setupReferenceSite: (input) => {
      assert.deepEqual(input, { demo, shell, shop: config.origins.shop, readerPrincipalId: reader.principalId });
      return {
        expectation: receipt,
        registry: { applications: [app] },
        catalog: { markets: [market], associations: [association] },
      };
    },
    store: {
      list: async (service) => {
        assert.equal(service, shop);
        return entries;
      },
      create: async (service, key, content) => {
        assert.equal(service, shop);
        assert.ok(!entries.some((entry) => entry.key === key));
        entries.push({ key, content });
      },
    },
    shell: {
      signIn: async () => 'cookie',
      listManaged: async () => [reader, ...managed],
      createServicePrincipal: async (_, displayName) => {
        events.push('create');
        managed.push({ displayName, principalId: id(5), kind: 'service', principalStatus: 'active', key: null });
        return id(5);
      },
      issueManagedKey: async (_, principalId, name) => {
        assert.equal(name, REFERENCE_STOREFRONT_APP_ID);
        assert.equal(principalId, id(5));
        events.push('issue');
        managed[0].key = { authBindingId: id(6), bindingStatus: 'active', enabled: true, name };
        return 'fixture-key';
      },
    },
    post: async (_, route) => {
      events.push(route);
      return { authBindingId: id(7), secret: 'operator-fixture' };
    },
    remote: (script, options) => {
      assert.equal(options.withhold, true);
      assert.ok(!script.includes('operator-fixture'));
      if (script.includes('storefront-client.mts'))
        assert.ok(script.includes(`--storefront-app-id '${REFERENCE_STOREFRONT_APP_ID}'`));
      events.push('remote');
      return { status: 0 };
    },
    request: async (url, options) => {
      assert.equal(options.redirect, 'error');
      assert.ok(!url.includes('fixture'));
      if (url === `${shell}/shell-super-app-api/auth/oauth2/token`)
        return Response.json({ access_token: 'fixture-token' });
      assert.equal(new URL(url).searchParams.get('host'), host);
      assert.equal(new URL(url).searchParams.get('path'), '/cs');
      assert.equal(new URL(url).searchParams.get('marketId'), marketId);
      assert.equal(options.headers['ontos-channel'], 'B2C');
      assert.equal(options.headers.authorization, 'Bearer fixture-token');
      return Response.json({
        _tag: 'FOUND',
        host,
        path: '/cs',
        disposition: 'CANONICAL',
        language: 'cs',
        catalogLocale: 'cs',
        hostRevision: 1,
        context: { channel: 'B2C', status: 'RESOLVED', market: { marketId, sellingLegalEntityId: legalEntityId } },
      });
    },
  };
  const input = { config, demo, apply: true, expectation: join(dir, 'product.json') };
  return {
    input,
    deps,
    reader,
    events,
    target,
    app,
    market,
    association,
    entries,
    managed,
    run: () => provision(input, deps),
  };
};

test('only the dedicated shop receives the governed client, runtime profile and portal; repeat is read-only', async (t) => {
  const f = fixture(t);
  assert.equal(await f.run(), undefined);
  assert.deepEqual(f.events, [
    'create',
    '/identity/api-keys/self',
    'remote',
    '/identity/api-keys/self/status',
    'remote',
    'issue',
    '/sign-out',
  ]);
  const values = Object.fromEntries(f.entries.map(({ key, content }) => [key, content]));
  assert.equal(values.ONTOS_STOREFRONT_CLIENT_ID, id(5));
  const profile = JSON.parse(values.ONTOS_STOREFRONT_DEPLOYMENT_PROFILE);
  assert.deepEqual(profile.application, {
    tenantId,
    storefrontAppId: REFERENCE_STOREFRONT_APP_ID,
    storefrontApplicationId: id(3),
  });
  assert.deepEqual(profile.d24, {
    channel: 'B2C',
    marketId,
    sellingLegalEntityId: legalEntityId,
    apiBaseUrl: `${shell}/commerce-storefront-api-api`,
    tokenUrl: `${shell}/shell-super-app-api/auth/oauth2/token`,
  });
  assert.equal(profile.languages[0].preferredHost, host);
  assert.equal(Object.hasOwn(values, 'ONTOS_STOREFRONT_PORTAL_AUTH_URL'), false);
  assert.equal(values.ONTOS_STOREFRONT_PORTAL_ORIGIN, `https://${host}`);
  rmSync(f.input.expectation);
  f.target.status = 'ACTIVE';
  f.target.activeAppVersion = {
    id: 'installed',
    status: 'ACTIVE',
    projectId: DEV_PROJECT_ID,
    serviceStackId: shop,
    userDataList: [],
  };
  f.target.userData = [{ key: 'appVersionName', content: 'installed' }];
  f.events.length = 0;
  await f.run();
  assert.deepEqual(f.events, ['/sign-out']);
});

test('only the public receipt survives successful sign-out, never a stale or failed run', async (t) => {
  const f = fixture(t);
  const path = f.input.expectation;
  const setup = f.deps.setupReferenceSite;
  f.deps.setupReferenceSite = (input) => ({ ...setup(input), expectation: { ...receipt, secret: 'private' } });
  await f.run();
  assert.deepEqual(JSON.parse(readFileSync(path)), receipt);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  f.events.length = 0;
  await assert.rejects(f.run(), { code: 'EEXIST' });
  assert.deepEqual(f.events, []);
  assert.deepEqual(JSON.parse(readFileSync(path)), receipt);
  rmSync(path);
  for (const expectation of [undefined, { ...receipt, query: ' ' }, { ...receipt, productId: 'bad' }]) {
    f.deps.setupReferenceSite = (input) => ({ ...setup(input), expectation });
    await assert.rejects(f.run(), /Invalid reference product expectation/u);
    assert.equal(existsSync(path), false);
  }
  f.deps.setupReferenceSite = setup;
  f.deps.post = async () => {
    throw new Error('sign-out failed');
  };
  await assert.rejects(f.run(), /sign-out failed/u);
  assert.equal(existsSync(path), false);
});

test('identity, lifecycle, market and existing credential conflicts fail before issuance', async (t) => {
  for (const alter of [
    (f) => (f.deps.shell.listManaged = async () => []),
    (f) => (f.input.apply = false),
    (f) => (f.input.config.projectId = 't1ljmn3DRDafgi8AuPvhdQ'),
    (f) => (f.input.config.origins.shop = shell),
    (f) => (f.input.demo.tenantId = id(8)),
    (f) => (f.target.id = 'other'),
    (f) => (f.target.projectId = 'other'),
    (f) => (f.target.status = 'ACTIVE'),
    (f) => (f.target.activeAppVersion = { id: 'unknown' }),
    (f) => f.entries.push({ key: 'PORT', content: '3000' }),
    (f) => (f.app.storefrontAppId = 'ontos-demo-search'),
    (f) => (f.association.storefrontRef.appId = 'ontos-demo-search'),
    (f) => (f.app.allowedOrigins = []),
    (f) => (f.app.effectiveInterval.effectiveTo = '2026-01-02T00:00:00Z'),
    (f) => f.app.allowedChannels.push('B2B'),
    (f) => (f.market.lifecycle = 'SUSPENDED'),
    (f) => (f.association.channel = 'B2B'),
    (f) => (f.association.marketDefinitionRevisionRef = {}),
    (f) => f.entries.push({ key: 'ONTOS_STOREFRONT_CLIENT_ID', content: id(9) }),
    (f) =>
      f.managed.push({
        displayName: 'ontos-demo-reference-shop-client',
        kind: 'service',
        principalStatus: 'active',
        principalId: id(9),
        key: {},
      }),
  ]) {
    const f = fixture(t);
    alter(f);
    await assert.rejects(f.run());
    assert.ok(!f.events.includes('create') && !f.events.includes('issue'));
  }
});

test('operator is revoked on remote failure; an unready route can retry without reissuing the key', async (t) => {
  const f = fixture(t);
  const { request, remote } = f.deps;
  f.deps.remote = () => ({ status: 1 });
  await assert.rejects(f.run(), /registration failed/u);
  assert.deepEqual(f.events.slice(-2), ['/identity/api-keys/self/status', '/sign-out']);
  f.deps.remote = remote;
  f.deps.request = (url, options) =>
    url.includes('/contents') ? new Response(null, { status: 503 }) : request(url, options);
  await assert.rejects(f.run(), /not ready/u);
  assert.equal(f.entries.length, 2);
  f.managed[0].key.name = 'ontos-demo-reference-shop-client';
  await assert.rejects(f.run(), /refusing adoption/u);
  f.managed[0].key.name = REFERENCE_STOREFRONT_APP_ID;
  f.deps.request = request;
  await f.run();
  assert.equal(f.events.filter((event) => event === 'issue').length, 1);
  rmSync(f.input.expectation);
  f.entries.splice(1, 1);
  await assert.rejects(f.run(), /refusing adoption/u);
});

test('installer consumes only the confidential shop entries created by provisioning', async (t) => {
  const { input, deps, reader, target, entries } = fixture(t);
  const { config } = input;
  const token = 'provider-fixture';
  const sha = 'a'.repeat(40);
  const artifacts = mkdtempSync(join(tmpdir(), 'reference-handoff-'));
  t.after(() => rmSync(artifacts, { recursive: true, force: true }));
  writeFileSync(join(artifacts, 'reference.tar.gz'), 'fixture');
  const archiveSha256 = createHash('sha256').update('fixture').digest('hex');
  writeFileSync(
    join(artifacts, 'reference.json'),
    JSON.stringify({
      setup: 'dev-reference',
      package: '@app/storefront-reference',
      sourceRevision: sha,
      entrypoint: 'node index.js',
      archiveSha256,
      nativeAddons: 0,
    }),
  );
  const fetchImpl = async (url, options) => {
    const path = new URL(url).pathname;
    assert.equal(options.headers.authorization, `Bearer ${token}`);
    assert.equal(options.redirect, 'error');
    if (path === `/api/rest/public/service-stack/${shop}/user-data`) {
      if (options.method === 'GET') return Response.json({ list: entries, total: entries.length });
      assert.equal(options.method, 'POST');
      const entry = JSON.parse(options.body);
      assert.equal(entry.sensitive, true);
      entries.push({ ...entry, id: entry.key });
      return Response.json({ id: 'write', status: 'FINISHED' });
    }
    assert.equal(options.method ?? 'GET', 'GET');
    if (path === '/api/rest/public/process/deploy')
      return Response.json({
        id: 'deploy',
        status: 'FINISHED',
        projectId: DEV_PROJECT_ID,
        serviceStackId: shop,
        appVersion: { id: 'new', name: `reference-${sha}-${archiveSha256}` },
      });
    if (path === `/api/rest/public/project/${DEV_PROJECT_ID}`) return Response.json({ id: DEV_PROJECT_ID });
    if (path === `/api/rest/public/service-stack/${shop}`) return Response.json(target);
    const serviceId = path.split('/').at(-1);
    assert.ok(Object.values(config.services).includes(serviceId));
    return Response.json({ ...(await deps.client.service(serviceId)), subdomainAccess: false });
  };
  const view = deps.setupReferenceSite({
    demo: input.demo,
    shell,
    shop: config.origins.shop,
    readerPrincipalId: id(9),
  });
  const launch = t.mock.method(childProcess, 'spawnSync', (command, args, options) => {
    assert.equal(command, process.execPath);
    assert.equal(args[0], '--input-type=module');
    assert.deepEqual(options.stdio, ['pipe', 'pipe', 'pipe']);
    assert.deepEqual(options.env, { PATH: process.env.PATH });
    assert.ok(!args.join(' ').includes(input.demo.owner.password));
    assert.deepEqual(JSON.parse(options.input), {
      ownerPrincipalId: id(2),
      readerPrincipalId: id(9),
      customerConfigurationId: '8c395df0-44d8-45fe-9d65-fdbeb9a3e614',
      referenceSite: true,
      shellUrl: shell,
      tenantId,
      legalEntityId,
      email: input.demo.owner.email,
      password: input.demo.owner.password,
      storefrontAppId: REFERENCE_STOREFRONT_APP_ID,
      marketCode: DEMO_MARKET_CODE,
      marketId,
      associationId: demoId(tenantId, `association:${DEMO_MARKET_CODE}:${REFERENCE_STOREFRONT_APP_ID}`),
      productKey: demoId(tenantId, `product:${REFERENCE_STOREFRONT_APP_ID}:/cs/cs-product/reference`),
      homepageKey: demoId(tenantId, `homepage:${REFERENCE_STOREFRONT_APP_ID}:/cs`),
    });
    return { status: 0, stdout: JSON.stringify(view) };
  });
  syncBuiltinESMExports();
  t.after(() => {
    launch.mock.restore();
    syncBuiltinESMExports();
  });
  const run = () =>
    provision(input, { ...deps, setupReferenceSite: undefined, client: undefined, store: undefined, token, fetchImpl });
  input.apply = false;
  await assert.rejects(run(), /--apply/u);
  assert.equal(launch.mock.callCount(), 0);
  assert.equal(existsSync(input.expectation), false);
  input.apply = true;
  const owner = input.demo.owner;
  input.demo.owner = { ...owner, email: 'other@example.com' };
  await assert.rejects(run(), /authorized Demo owner/u);
  input.demo.owner = owner;
  input.demo.legalEntityId = id(1);
  await assert.rejects(run(), /Demo selling company/u);
  input.demo.legalEntityId = legalEntityId;
  reader.principalId = owner.principalId;
  await assert.rejects(run(), /approved address reader/u);
  reader.principalId = id(9);
  assert.equal(launch.mock.callCount(), 0);
  assert.equal(entries.length, 0);
  assert.equal(existsSync(input.expectation), false);
  await run();
  assert.equal(statSync(input.expectation).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(input.expectation)), receipt);
  rmSync(input.expectation);
  assert.equal(entries.find((entry) => entry.key === 'ONTOS_STOREFRONT_CLIENT_SECRET').content, 'fixture-key');
  const deploy = () =>
    install(
      { config, sha, artifacts, apply: true },
      {
        token,
        fetchImpl,
        run: (_, args, options) => {
          assert.deepEqual(args.slice(1), [shop, 'shop', `reference-${sha}-${archiveSha256}`]);
          assert.deepEqual(options.env, { PATH: process.env.PATH, ZEROPS_TOKEN: token });
          assert.deepEqual(options.stdio, ['ignore', 'pipe', 'ignore']);
          Object.assign(target, {
            status: 'ACTIVE',
            activeAppVersion: {
              id: 'new',
              status: 'ACTIVE',
              projectId: DEV_PROJECT_ID,
              serviceStackId: shop,
              userDataList: [{ key: 'ONTOS_REFERENCE_RELEASE', content: args.at(-1) }],
            },
          });
          return {
            status: 0,
            stdout:
              'time [shop] app version create ended (attempt 1): version new\ntime [shop] build and deploy process deploy for app version new',
          };
        },
      },
    );
  assert.deepEqual(await deploy(), { sha, pushed: true });
  await run();
  assert.deepEqual(JSON.parse(readFileSync(input.expectation)), receipt);
  rmSync(input.expectation);
  assert.deepEqual(await deploy(), { sha, pushed: false });
  assert.equal(launch.mock.callCount(), 2);
  const stored = entries.find((entry) => entry.key === 'ONTOS_STOREFRONT_DEPLOYMENT_PROFILE');
  stored.content = stored.content.replace(REFERENCE_STOREFRONT_APP_ID, 'ontos-demo-search');
  await assert.rejects(run(), /Conflicting shop application/u);
  assert.equal(launch.mock.callCount(), 2);
});
