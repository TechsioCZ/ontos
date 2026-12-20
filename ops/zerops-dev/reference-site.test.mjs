import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createRequire } from 'node:module';
const { Effect, Schema } = createRequire(new URL('../../app/package.json', import.meta.url))('effect');
import { provisionReferenceSite } from '../../app/scripts/demo/reference-site.mts';

function fixture() {
  const tenantId = randomUUID();
  const input = {
    tenantId,
    legalEntityId: randomUUID(),
    storefrontAppId: 'ontos-demo-reference',
    marketId: randomUUID(),
    associationId: randomUUID(),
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
          view.associations.push({ ...body, marketDefinitionRevisionRef: body.expectedMarketDefinitionRevisionRef });
      }),
  };
  return {
    view,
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
