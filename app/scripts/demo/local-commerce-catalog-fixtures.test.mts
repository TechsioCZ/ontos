import { NodeServices } from '@effect/platform-node';
import { Effect, Exit, Layer, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { expect, it } from 'effect-rstest';

import { CatalogVariantOnHandPageResponseSchema } from '../../verticals/inventory/shared/apis/catalog-variant-on-hand-page.ts';
import { demoTenantId } from './fixture-ids.mts';
import {
  localCommerceActionKey,
  localCommerceProducts,
  scopeLocalCatalogClient,
  seedLocalCommerceCatalog,
  verifiedLocalInventorySetup,
} from './local-commerce-catalog-fixtures.mts';
import { DemoSeedError } from './seed-client.mts';
import type { SeedClient } from './seed-client.mts';

it.effect('reuses the native key for exact retries but not for a different action or payload', () =>
  Effect.gen(function* exactRetries() {
    const route = '/inventory/actions/stock-receipt';
    const payload = '{"effectId":"first"}';
    const key = yield* localCommerceActionKey('inventory', route, payload);
    expect(yield* localCommerceActionKey('inventory', route, payload)).toBe(key);
    expect(yield* localCommerceActionKey('inventory', '/inventory/actions/stock-issue', payload)).not.toBe(key);
    expect(yield* localCommerceActionKey('inventory', route, '{"effectId":"second"}')).not.toBe(key);
  }),
);

it.effect('starts with the Catalog Unit under tenant scope and does not seed other owners on refusal', () =>
  Effect.gen(function* refusal() {
    const refused = new DemoSeedError({ reason: 'Owner denied the write' });
    const calls: { audience: string; key?: string; route: string }[] = [];
    const company: SeedClient = {
      apply: () => Effect.die('Unexpected command'),
      authorize: () => Effect.die('Unexpected authorization request'),
      call: () => Effect.die('Unexpected company call'),
      read: () => Effect.die('Unexpected read'),
      signOut: Effect.void,
    };
    const client = scopeLocalCatalogClient(
      company,
      (audience, route, _schema, _payload, _result, _compositionUrl, key) => {
        calls.push(key === undefined ? { audience, route } : { audience, key, route });
        return Effect.fail(refused);
      },
      new URL('http://127.0.0.1:3041/active'),
    );
    const outcome = yield* Effect.exit(seedLocalCommerceCatalog(client, '.unused'));
    expect(Exit.isFailure(outcome)).toBe(true);
    expect(calls.map(({ audience, route }) => ({ audience, route }))).toEqual([
      { audience: 'catalog', route: '/catalog/actions/create-product-unit' },
    ]);
    expect(calls[0]?.key).toBeDefined();
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer))),
);

it.effect('uses tenant scope for Assortment rule creation and company scope for binding and configuration', () =>
  Effect.gen(function* assortmentScope() {
    const calls: string[] = [];
    const company: SeedClient = {
      apply: () => Effect.die('Unexpected command'),
      authorize: () => Effect.die('Unexpected authorization request'),
      call: (_audience, route, _schema, _payload, response) => {
        calls.push(`company:${route}`);
        return Schema.decodeUnknownEffect(response)({});
      },
      read: () => Effect.die('Unexpected read'),
      signOut: Effect.void,
    };
    const client = scopeLocalCatalogClient(
      company,
      (_audience, route, _schema, _payload, response, _compositionUrl, key) => {
        expect(key).toBeDefined();
        calls.push(`tenant:${route}`);
        return Schema.decodeUnknownEffect(response)({});
      },
      new URL('http://127.0.0.1:3041/active'),
    );
    const empty = Schema.Struct({});
    const audience = 'assortment';
    yield* client.call(audience, '/assortment/actions/create-rule', empty, {}, empty, true);
    yield* client.call(audience, '/assortment/actions/create-applicability-binding', empty, {}, empty, true);
    yield* client.call(audience, '/reads/configuration', empty, {}, empty);
    expect(calls).toEqual([
      'tenant:/assortment/actions/create-rule',
      'company:/assortment/actions/create-applicability-binding',
      'company:/reads/configuration',
    ]);
  }).pipe(Effect.provide(FetchHttpClient.layer)),
);

it.effect('verifies the exact Inventory setup without treating unknown on-hand as quantity', () =>
  Effect.gen(function* stockReadback() {
    const variantId = '70000000-0000-4000-8000-000000000098';
    const ref = (moduleId: string, resourceType: string, resourceId = variantId) => ({
      moduleId,
      resourceId,
      resourceType,
      tenantId: demoTenantId,
    });
    const variantRef = ref('commerce.catalog', 'commerce.catalog.variant');
    const unitRef = ref('commerce.catalog', 'commerce.catalog.product-unit');
    const inventory = 'commerce.inventory';
    const stockItem = {
      bindingRef: ref(inventory, 'commerce.inventory.catalog-to-stock-binding'),
      exactSelectionMeaning: { id: `catalog-variant:${variantId}`, kind: 'PRODUCT_VARIANT' },
      stockItemRef: ref(inventory, 'commerce.inventory.stock-item'),
      unitRef,
    };
    const position = {
      positionRef: ref(inventory, 'commerce.inventory.stock-position'),
      stockLocation: {
        displayName: 'Local warehouse',
        ref: ref(inventory, 'commerce.inventory.stock-location'),
      },
    };
    const decode = Schema.decodeUnknownEffect(Schema.toEncoded(CatalogVariantOnHandPageResponseSchema));
    const page = {
      backend: { backendId: 'local', kind: 'ontos_wms' },
      customerConfigurationId: 'local',
      purpose: 'INFORMATIONAL_DISPLAY',
      sharingEligibility: 'NOT_EVALUATED',
    };
    const unknown = yield* decode({
      ...page,
      items: [
        {
          outcome: 'ON_HAND_UNKNOWN',
          positions: [{ ...position, onHand: { _tag: 'NOT_ESTABLISHED', state: 'UNKNOWN' } }],
          stockItem,
          variantRef,
        },
      ],
    });
    const expected = {
      bindingId: variantId,
      locationId: variantId,
      positionId: variantId,
      stockItemId: variantId,
      unitId: variantId,
      variantId,
    };
    expect(verifiedLocalInventorySetup(unknown, expected)).toBe('ON_HAND_UNKNOWN');
    expect(verifiedLocalInventorySetup(unknown, { ...expected, bindingId: 'wrong-binding' })).toBeNull();
    expect(verifiedLocalInventorySetup(unknown, { ...expected, locationId: 'wrong-location' })).toBeNull();
  }),
);

it('seeds at least six distinct products with varied prices', () => {
  expect(localCommerceProducts.length).toBeGreaterThanOrEqual(6);
  expect(new Set(localCommerceProducts.map(({ sku }) => sku)).size).toBe(localCommerceProducts.length);
  expect(new Set(localCommerceProducts.map(({ netCzk }) => netCzk)).size).toBeGreaterThan(3);
});
