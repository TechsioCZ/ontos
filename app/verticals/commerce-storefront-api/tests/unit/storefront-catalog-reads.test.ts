import { Effect } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { makeCommerceStorefrontApiApiRuntime } from '../../api/index.ts';
import { STOREFRONT_ORIGIN, client, decodeJson, json, makeWire } from './storefront-wire-edge.ts';
import type { Owners, Sent } from './storefront-wire-edge.ts';

/*
 * Demo divergence (demo/sales-crm only): the demo storefronts' Market Catalog and Catalog image reads through the
 * governed `storefront-catalog-reads` routes (contract `storefront-catalog-reads.ts`).
 */

const MARKET_PATH = '/commerce-market-catalog-api/reads/current-market-catalog';
const MEDIA_PATH = '/catalog-api/reads/catalog-media-content';
const INVENTORY_PATH = '/inventory-api/reads/catalog-variant-on-hand-page';
const productId = '11111111-1111-4111-8111-111111111111';
const assetId = '22222222-2222-4222-8222-222222222222';
const variantId = '33333333-3333-4333-8333-333333333333';
const variantRef = {
  moduleId: 'commerce.catalog',
  resourceId: variantId,
  resourceType: 'commerce.catalog.variant',
  tenantId: client.tenantId,
};
const location = (displayName: string, resourceId: string) => ({
  displayName,
  ref: {
    moduleId: 'commerce.inventory',
    resourceId,
    resourceType: 'commerce.inventory.stock-location',
    tenantId: client.tenantId,
  },
});
const unitRef = {
  moduleId: 'commerce.catalog',
  resourceId: '44444444-4444-4444-8444-444444444444',
  resourceType: 'commerce.catalog.product-unit',
  tenantId: client.tenantId,
};
const onHand = {
  backend: { backendId: 'backend-1', kind: 'ontos_wms' },
  customerConfigurationId: 'customer-config-1',
  items: [
    {
      outcome: 'ON_HAND',
      positions: [
        {
          onHand: {
            _tag: 'OWNER_RECORDED',
            observedAt: '2026-12-18T08:00:00.000Z',
            quantity: { amount: '3', unitRef },
          },
          positionRef: { resourceId: 'position-1' },
          stockLocation: location('Sklad Praha', 'location-1'),
        },
        {
          onHand: { _tag: 'SOURCE_REPORTED', quantity: { amount: '0', unitRef } },
          stockLocation: location('Sklad Brno', 'location-3'),
        },
        ...['0x10', '1e3'].map((amount) => ({
          onHand: { _tag: 'SOURCE_REPORTED', quantity: { amount, unitRef } },
          stockLocation: location('Invalid', amount),
        })),
        {
          onHand: { _tag: 'NOT_ESTABLISHED', state: 'UNKNOWN' },
          positionRef: { resourceId: 'position-2' },
          stockLocation: location('Sklad Ostrava', 'location-2'),
        },
      ],
      stockItem: {},
      total: { amount: '3', unitRef },
      variantRef,
    },
  ],
  purpose: 'INFORMATIONAL_DISPLAY',
  sharingEligibility: 'NOT_EVALUATED',
};

const period = { startsAt: '2026-01-01T00:00:00.000Z' };
const catalog = {
  associations: [
    {
      channel: 'B2C',
      effectivePeriod: period,
      marketRef: { resourceId: 'market-cz' },
      sellingLegalEntityRef: { resourceId: client.sellingLegalEntityId },
      storefrontRef: { appId: client.storefrontAppId, tenantId: client.tenantId },
    },
  ],
  markets: [
    {
      effectivePeriod: period,
      jurisdictions: [{ code: 'CZ', kind: 'COUNTRY' }],
      lifecycle: 'ACTIVE',
      marketCode: 'CZ',
      marketRef: { resourceId: 'market-cz' },
      sellingLegalEntityRef: { resourceId: client.sellingLegalEntityId },
      supportedLocales: ['cs-CZ'],
    },
  ],
};
const image = { contentBase64: 'aGk=', contentSha256: 'b'.repeat(64), mimeType: 'image/webp' };

const ask = (
  path: string,
  body: NonNullable<Sent['body']>,
  headers: Readonly<Record<string, string | null>> = {},
): Sent => ({
  body,
  channel: 'B2C',
  headers: { origin: STOREFRONT_ORIGIN, ...headers },
  method: 'POST',
  path,
});

const owners: Owners = ({ pathname }) => {
  if (pathname === MARKET_PATH) {
    return json(200, {
      ...catalog,
      associations: catalog.associations.map((association) => ({ ...association, provenance: { kind: 'MIGRATION' } })),
    });
  }
  if (pathname === INVENTORY_PATH) {
    return json(200, onHand);
  }
  return pathname === MEDIA_PATH ? json(200, image) : undefined;
};

/** The edge's answer to an on-hand read that Inventory answers with this status. */
const onHandAnswerTo = Effect.fnUntraced(function* onHandAnswerTo(ownerStatus: number) {
  const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, () =>
    json(ownerStatus, { _tag: 'CatalogVariantOnHandPageProblem', status: ownerStatus }),
  );
  const { status, text } = yield* wire.send(
    ask('/catalog-reads/inventory-on-hand', {
      customerConfigurationId: 'customer-config-1',
      variantIds: [variantId],
    }),
  );
  return { problem: decodeJson(text), status };
});

describe('Storefront catalog reads (demo)', () => {
  it.live('RD-01 answers the current market catalog with only the fields a storefront chooses its market by', () =>
    Effect.gen(function* marketCatalog() {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, owners);
      const answer = yield* wire.send(ask('/catalog-reads/market-catalog', { at: '2026-12-13T10:00:00.000Z' }));
      expect(answer.status).toBe(200);
      expect(decodeJson(answer.text)).toStrictEqual(catalog);
    }),
  );

  it.live('RD-02 reads an image of a Product of the storefront’s own Tenant and hides one Catalog does not serve', () =>
    Effect.gen(function* catalogImage() {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, owners);
      const question = { assetId, productId, rendition: 'full' };
      const answer = yield* wire.send(ask('/catalog-reads/media', question));
      expect(answer.status).toBe(200);
      expect(decodeJson(answer.text)).toStrictEqual(image);
      expect(wire.calls[0]?.body).toStrictEqual({
        assetId,
        productRef: {
          moduleId: 'commerce.catalog',
          resourceId: productId,
          resourceType: 'commerce.catalog.product',
          tenantId: client.tenantId,
        },
        rendition: 'full',
      });

      const hiding = yield* makeWire(makeCommerceStorefrontApiApiRuntime, () =>
        json(404, { _tag: 'CatalogMediaContentNotFoundProblem', status: 404 }),
      );
      const hidden = yield* hiding.send(ask('/catalog-reads/media', question));
      expect(hidden.status).toBe(404);
      expect(decodeJson(hidden.text)).toMatchObject({ code: 'PRODUCT_NOT_FOUND_OR_VISIBLE' });
    }),
  );

  it.live(
    'RD-03 answers the warehouses of the storefront Tenant’s Catalog Variants without disclosing amounts or listing unknown or zero stock',
    () =>
      Effect.gen(function* inventoryOnHand() {
        const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, owners);
        const answer = yield* wire.send(
          ask('/catalog-reads/inventory-on-hand', {
            customerConfigurationId: 'customer-config-1',
            variantIds: [variantId],
          }),
        );
        expect(answer.status).toBe(200);
        expect(decodeJson(answer.text)).toStrictEqual({
          items: [
            {
              positions: [{ locationName: 'Sklad Praha' }],
              variantId,
            },
          ],
        });
        expect(wire.calls[0]?.body).toStrictEqual({
          customerConfigurationId: 'customer-config-1',
          variantRefs: [variantRef],
        });
      }),
  );

  for (const warehouseDisplay of ['availability', 'quantity', 'hidden']) {
    it.live(`RD-03 limits the public warehouse answer for ${warehouseDisplay}`, () =>
      Effect.gen(function* warehouseAnswer() {
        const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, owners);
        const answer = yield* wire.send(
          ask('/catalog-reads/inventory-on-hand', {
            customerConfigurationId: 'customer-config-1',
            display: warehouseDisplay,
            variantIds: [variantId],
          }),
        );
        expect(answer.status).toBe(200);
        const position =
          warehouseDisplay === 'quantity'
            ? { locationName: 'Sklad Praha', quantity: '3' }
            : { locationName: 'Sklad Praha' };
        expect(decodeJson(answer.text)).toStrictEqual({
          items: warehouseDisplay === 'hidden' ? [] : [{ positions: [position], variantId }],
        });
        if (warehouseDisplay === 'hidden') {
          expect(wire.calls).toHaveLength(0);
        }
      }),
    );
  }

  it.live(
    'RD-03 answers an on-hand read Inventory refuses as not permitted, which a storefront never reads again',
    () =>
      Effect.gen(function* refusedInventoryOnHand() {
        const refused = { problem: { code: 'STOREFRONT_NOT_PERMITTED' }, status: 403 };
        expect(yield* onHandAnswerTo(403)).toMatchObject(refused);
        expect(yield* onHandAnswerTo(404)).toMatchObject(refused);
      }),
  );

  it.live('RD-03 answers an on-hand read during an Inventory outage as retryable', () =>
    Effect.gen(function* unavailableInventoryOnHand() {
      expect(yield* onHandAnswerTo(503)).toMatchObject({
        problem: { code: 'PRODUCT_DATA_UNAVAILABLE', retryable: true },
        status: 503,
      });
    }),
  );

  it.live('ID-03 RD-08 refuses a read without a token or from an unlisted origin', () =>
    Effect.gen(function* refusedRead() {
      const wire = yield* makeWire(makeCommerceStorefrontApiApiRuntime, owners);
      const at = { at: '2026-12-13T10:00:00.000Z' };
      const missing = yield* wire.send(ask('/catalog-reads/market-catalog', at, { authorization: null }));
      const foreign = yield* wire.send(ask('/catalog-reads/market-catalog', at, { origin: 'https://evil.example' }));
      expect([missing.status, foreign.status]).toStrictEqual([401, 403]);
      expect(wire.calls).toStrictEqual([]);
    }),
  );
});
