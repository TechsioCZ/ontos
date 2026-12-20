import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createRequire } from 'node:module';
const { Effect, Schema, Redacted } = createRequire(new URL('../../app/package.json', import.meta.url))('effect');
import { provisionReferenceSite } from '../../app/scripts/demo/reference-site.mts';

import { publishReference, referenceCheckpoint, referenceCall } from '../../app/scripts/demo/reference-publication.mts';
import { demoId, DEMO_TENANT_ID, setupReferenceSite, STOREFRONT_LAUNCHER } from './demo-storefront.mjs';

function fixture() {
  const tenantId = DEMO_TENANT_ID;
  const input = {
    tenantId,
    legalEntityId: '6c182746-49ca-4074-93f5-3bdfa4d6139b',
    storefrontAppId: 'ontos-demo-reference',
    marketId: demoId(tenantId, 'market:ONTOSDEMO-CZ'),
    associationId: demoId(tenantId, 'association:ONTOSDEMO-CZ:ontos-demo-reference'),
    marketCode: 'ONTOSDEMO-CZ',
  };
  const ref = (moduleId, type, resourceId) => ({ moduleId, resourceId, resourceType: `${moduleId}.${type}`, tenantId });
  const market = {
    lifecycle: 'ACTIVE',
    channels: ['B2C'],
    supportedLocales: ['cs'],
    marketCode: input.marketCode,
    effectivePeriod: { startsAt: '2026-01-01T00:00:00.000Z' },
    marketRef: ref('commerce.market-catalog', 'market', input.marketId),
    sellingLegalEntityRef: ref('core.identity', 'legal-entity', input.legalEntityId),
    definitionRevisionRef: ref('commerce.market-catalog', 'market-definition-revision', randomUUID()),
  };
  const view = { observedAt: '2026-12-19T00:00:00.000Z', markets: [market], associations: [] };
  const registry = { applications: [{ storefrontAppId: 'ontos-demo-search', allowedOrigins: [] }] };
  const writes = [];
  const client = {
    call: (_, path, schema, body) =>
      Effect.sync(() => {
        Schema.decodeUnknownSync(schema)(body);
        writes.push(body);
        if (path.endsWith('/register-storefront-application'))
          registry.applications.push({
            ...body,
            revision: 1,
            storefrontApplicationRef: ref('commerce.storefront-registry', 'storefront-application', randomUUID()),
          });
        if (path.endsWith('/change-storefront-language')) registry.applications[1].revision++;
        if (path.endsWith('/associate-storefront'))
          view.associations.push({ ...body, associationRef: ref('commerce.market-catalog', 'association', body.associationId), marketDefinitionRevisionRef: body.expectedMarketDefinitionRevisionRef });
      }),
  };
  return {
    client, input, view,
    registry,
    writes,
    run: () =>
      Effect.runPromise(
        provisionReferenceSite(
          input,
          client,
          () => Effect.succeed(registry),
          () => Effect.succeed(view),
        ),
      ),
  };
}

test('isolated Czech shop leaves the search app intact and reuses the current market', async () => {
  const { run, registry, writes, view } = fixture();
  await run();
  assert.deepEqual(registry.applications[0], { storefrontAppId: 'ontos-demo-search', allowedOrigins: [] });
  assert.deepEqual(writes[0].allowedOrigins, ['https://ontos-shop.web-revolution.cz']);
  assert.equal(writes[1].host, 'ontos-shop.web-revolution.cz');
  assert.equal(writes[2].operation, 'CREATE');
  assert.equal(writes[3].operation, 'ENABLE');
  assert.equal(writes[3].languages[0].urlSegment, 'cs');
  assert.equal(writes[4].path, '/cs');
  assert.equal(writes[4].target.kind, 'HOMEPAGE');
  assert.equal(writes[4].disposition, 'CANONICAL');
  assert.equal(writes[5].expectedMarketDefinitionRevisionRef, view.markets[0].definitionRevisionRef);
  await run();
  assert.deepEqual(writes.slice(6), [writes[1], writes[4]]);
  registry.applications[1].allowedOrigins = ['https://other.example'];
  await assert.rejects(run());
  assert.equal(writes.length, 8);
});

test('no writes without an authorized current market or with a conflicting association', async () => {
  for (const change of [
    (v) => v.markets.pop(),
    (v) => (v.markets[0].channels = ['B2B']),
    (v) => (v.markets[0].effectivePeriod.endsAt = v.observedAt),
    (v) =>
      v.associations.push({
        ...v.markets[0],
        channel: 'B2C',
        storefrontRef: { appId: 'ontos-demo-reference', tenantId: v.markets[0].marketRef.tenantId },
      }),
  ]) {
    const { view, writes, run } = fixture();
    change(view);
    await assert.rejects(run());
    assert.deepEqual(writes, []);
  }
});

test('homepage and canonical product replay their own stable address keys', async () => {
  const { input, run, writes } = fixture();
  await run();
  const { storefrontAppId, tenantId } = input;
  const keys = {
    storefrontAppId,
    homepageKey: demoId(tenantId, `homepage:${storefrontAppId}:/cs`),
    productKey: demoId(tenantId, `product:${storefrontAppId}:/cs/cs-product/reference`),
  };
  const key = (address) => Effect.runPromise(referenceCheckpoint({ ...input, ...keys }, demoId)('storefront-registry',
    '/storefront-registry/actions/change-storefront-address', JSON.stringify(address)));
  const homepage = writes[4];
  const product = { ...homepage, path: '/cs/cs-product/reference', target: { kind: 'PRODUCT', productRef: { moduleId: 'commerce.catalog', resourceId: randomUUID(), resourceType: 'commerce.catalog.product', tenantId } } };
  assert.notEqual(keys.homepageKey, keys.productKey);
  for (let replay = 0; replay < 2; replay++) {
    assert.equal(await key(homepage), keys.homepageKey);
    assert.equal(await key(product), keys.productKey);
  }
  await assert.rejects(key({ ...product, path: '/cs' }));
});

test('missing opening count access stops publication before even registering the shop', async () => {
  const { client, input, writes } = fixture();
  const questions = [];
  await assert.rejects(Effect.runPromise(publishReference({ ...input, customerConfigurationId: randomUUID() },
    client, assert.fail, assert.fail, question => {
      questions.push(question);
      const blocked = question.capabilityKey === 'commerce.inventory.stock-position.record-opening-count';
      return Effect.succeed({ authority: [], authorityMetadata: 'withheld', grantableBy: [],
        outcome: blocked ? 'DENIED' : 'ALLOWED', reasonCodes: [blocked ? 'deny.declaration_missing' : 'allow.granted'] });
    })));
  assert.equal(questions.length, 3);
  assert.deepEqual(writes, []);
});

test('publication validates the returned association before product and search, returning only site and expectation', async () => {
  const { client, input, view, registry } = fixture();
  const expectation = { productId: randomUUID(), query: 'Židle' };
  const readerPrincipalId = randomUUID();
  const customerConfigurationId = randomUUID();
  const runs = new Set();
  const steps = [];
  const publish = () => Effect.runPromise(publishReference({ ...input, readerPrincipalId, customerConfigurationId,
    password: Redacted.make('fake-password'),
    shellUrl: 'https://ontos.web-revolution.cz' }, client, () => Effect.succeed(registry), () => Effect.succeed(view),
    () => Effect.succeed({ authority: [], authorityMetadata: 'withheld', grantableBy: [], outcome: 'ALLOWED', reasonCodes: ['allow.granted'] }),
    (target) => Effect.sync(() => {
      assert.equal(target.marketId, input.marketId);
      assert.equal(target.customerConfigurationId, customerConfigurationId);
      assert.equal(target.password, undefined);
      steps.push('product');
      return expectation;
    }),
    (scope) => Effect.sync(() => {
      assert.equal(scope.storefrontApplicationId, registry.applications[1].storefrontApplicationRef.resourceId);
      assert.equal(scope.readerPrincipalId, readerPrincipalId);
      assert.equal('projectionApiKey' in scope, false);
      assert.equal(Redacted.value(scope.password), 'fake-password');
      runs.add(scope.runId);
      steps.push('search');
    })));
  assert.deepEqual(await publish(), { registry, catalog: view, expectation });
  await publish();
  assert.equal(runs.size, 2);
  view.associations[0].associationRef.resourceId = randomUUID();
  await assert.rejects(publish());
  assert.deepEqual(steps, ['product', 'search', 'product', 'search']);
});

test('reference setup launches only the approved owner and address reader, without a projection key', () => {
  const { input } = fixture();
  const owner = { principalId: randomUUID(), email: 'demo-owner@ontos.web-revolution.cz', password: 'fixture' };
  const options = { demo: { ...input, owner }, shell: 'https://ontos.web-revolution.cz', shop: 'https://ontos-shop.web-revolution.cz', readerPrincipalId: randomUUID(),
    get projectionApiKey() { return assert.fail('preexisting projection key accessed'); } };
  const result = setupReferenceSite(options, value => value);
  assert.equal(result.referenceSite, true);
  assert.equal(result.ownerPrincipalId, owner.principalId);
  assert.ok(Schema.is(Schema.String.check(Schema.isUUID()))(result.customerConfigurationId));
  assert.equal(result.readerPrincipalId, options.readerPrincipalId);
  assert.equal(result.password, owner.password);
  assert.equal('projectionApiKey' in result, false);
  assert.equal(result.marketId, input.marketId);
  for (const change of [{ readerPrincipalId: 'invalid' }, { readerPrincipalId: owner.principalId },
    { demo: { ...options.demo, owner: { ...owner, principalId: undefined } } }, { shell: 'https://other.invalid' }, { demo: { ...options.demo, legalEntityId: randomUUID() } }]) {
    assert.throws(() => setupReferenceSite(Object.assign(Object.create(options), change), assert.fail), /Expected the DEV Demo|Expected the Demo selling company/u);
  }
});

test('reference calls use tenant setup and company sales scope, including the SKU exception', () => {
  const call = referenceCall(
    (...args) => ['company', ...args], (...args) => ['tenant', ...args],
  );
  for (const [scope, audience, route] of [
    ['tenant', 'catalog', '/reads/product'],
    ['tenant', 'catalog', '/catalog/actions/create-product'],
    ['company', 'catalog', '/reads/sku-lookup'],
    ['tenant', 'pricing', '/pricing/actions/set-supported-currencies'],
    ['company', 'pricing', '/pricing/actions/define-price'],
    ['company', 'assortment', '/assortment/actions/create-rule'],
    ['company', 'inventory', '/inventory/actions/receive-stock'],
    ['company', 'inventory', '/reads/catalog-variant-on-hand-page'],
    ['company', 'inventory', '/reads/current-stock-evidence-for-availability'],
    ...['record-opening-count', 'create-stock-location', 'register-stock-item', 'establish-stock-position',
      'establish-catalog-to-stock-binding', 'select-inventory-backend'].map(
      (slug) => ['tenant', 'inventory', `/inventory/actions/${slug}`]),
  ]) {
    const args = [audience, route, Schema.String, 'body', Schema.String, !route.startsWith('/reads/'), ['catalog']];
    assert.deepEqual(call(...args), [scope, ...args]);
  }
});

test('reference action retries replay only the same scope, operation and subject', async () => {
  const { input } = fixture();
  const key = (scope, audience, slug, body) => Effect.runPromise(
    referenceCheckpoint(scope, demoId)(
      audience, `/${audience}/actions/${slug}`, JSON.stringify(body),
    ),
  );
  const unique = new Set();
  for (const [audience, slug] of [['catalog', 'update-product'], ['pricing', 'define-price'],
    ['inventory', 'register-stock-item'], ['inventory', 'record-opening-count'], ['assortment', 'create-rule']]) {
    const body = { subject: 'a', operation: 'CREATE' };
    const first = await key(input, audience, slug, body);
    assert.equal(await key({ ...input }, audience, slug, { ...body }), first);
    const scope = audience === 'catalog' || audience === 'inventory' ? 'tenant' : input.legalEntityId;
    assert.equal(first, demoId(input.tenantId, JSON.stringify([
      'reference', input.storefrontAppId, scope, audience, `/${audience}/actions/${slug}`, JSON.stringify(body),
    ])));
    unique.add(first);
    unique.add(await key(input, audience, slug, { ...body, subject: 'b' }));
    unique.add(await key(input, audience, slug, { ...body, operation: 'ENABLE' }));
    unique.add(await key({ ...input, tenantId: randomUUID() }, audience, slug, body));
    const otherCompany = await key({ ...input, legalEntityId: randomUUID() }, audience, slug, body);
    assert.equal(first === otherCompany, audience === 'catalog' || audience === 'inventory');
  }
  assert.equal(unique.size, 20);
});

test('assembled launcher stops at denied tenant count access before owner API calls', () => {
  const { input } = fixture();
  const owner = { principalId: randomUUID(), email: 'demo-owner@ontos.web-revolution.cz', password: 'fixture' };
  const launch = setupReferenceSite({ demo: { ...input, owner }, shell: 'https://ontos.web-revolution.cz',
    shop: 'https://ontos-shop.web-revolution.cz', readerPrincipalId: randomUUID() }, value => value);
  const offline = `
    let tenantContext = false;
    globalThis.fetch = async (url, init) => {
      const path = new URL(url).pathname;
      if (path.endsWith('/auth/context/tenant')) tenantContext = true;
      if (path.endsWith('/auth/session')) return Response.json({
        state: tenantContext ? 'tenant_authenticated' : 'authenticated',
        identity: { tenantId: input.tenantId, legalEntityId: input.legalEntityId, email: input.email, principalId: input.ownerPrincipalId },
      });
      if (path.endsWith('/shell/composition')) return Response.json({ state: 'available', compositionRevision: 'fixture' });
      if (path === '/shell-super-app-api/shell/access/explain' && tenantContext && init.method === 'POST') {
        const question = await new Response(init.body).json();
        const denied = question.capabilityKey === 'commerce.inventory.stock-position.record-opening-count' && question.scope.kind === 'tenant';
        return Response.json({ authority: [], authorityMetadata: 'withheld', grantableBy: [],
          outcome: denied ? 'DENIED' : 'ALLOWED', reasonCodes: [denied ? 'deny.declaration_missing' : 'allow.granted'] });
      }
      if (!['sign-in', 'sign-out', 'switch', 'tenant'].includes(path.split('/').at(-1))) process.exit(2);
      return Response.json({});
    };
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', offline + STOREFRONT_LAUNCHER], {
    cwd: new URL('../../app/', import.meta.url), input: JSON.stringify(launch), encoding: 'utf8', env: { PATH: process.env.PATH }, timeout: 15000,
  });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /Reference run access not established: commerce.inventory.stock-position.record-opening-count/u);
  assert.equal(result.stdout, '');
});
