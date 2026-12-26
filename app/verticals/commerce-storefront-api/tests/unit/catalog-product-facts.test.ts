import { Effect } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import { makeCommerceStorefrontApiApiRuntime } from '../../api/index.ts';
import { STOREFRONT_ORIGIN, client, decodeJson, json, makeWire, unroutedStorefront } from './storefront-wire-edge.ts';
import type { Sent } from './storefront-wire-edge.ts';

const productId = '11111111-1111-4111-8111-111111111111';
const hidden = '22222222-2222-4222-8222-222222222222';
const variantId = '33333333-3333-4333-8333-333333333333';
const marketId = '44444444-4444-4444-8444-444444444444';
const categoryId = '55555555-5555-4555-8555-555555555555';
const assetId = '66666666-6666-4666-8666-666666666666';
const locale = 'cs-CZ';
const ask: Sent = {
  body: { locale, marketId, productIds: [hidden, productId] },
  channel: 'B2C',
  headers: { origin: STOREFRONT_ORIGIN },
  method: 'POST',
  path: '/catalog-reads/product-facts',
};
const listing = { channel: 'B2C', disclosableProductIds: [productId], marketId, outcome: 'EVALUATED' };
const ref = (resourceId: string) => ({ resourceId, tenantId: client.tenantId });
const localized = { kind: 'PRESENT', locale, name: 'Kladivo' };
const category = { categoryId, name: 'Nářadí' };
const item = {
  catalogReady: true,
  categories: [{ categoryRef: ref(categoryId), name: 'Staff' }],
  lifecycle: 'ACTIVE',
  localized,
  media: [
    {
      assignment: {
        resourceRef: { ...ref(assetId), moduleId: 'core.media', resourceType: 'core.media.asset' },
        target: { ...ref(productId), resourceType: 'commerce.catalog.product' },
      },
    },
  ],
  productRef: ref(productId),
  variants: [
    { displaySku: 'K-500', lifecycle: 'ACTIVE', localized, sku: 'PRIVATE', variantRef: ref(variantId) },
    { lifecycle: 'WORK_IN_PROGRESS', localized, variantRef: ref(hidden) },
  ],
};
const page = { branches: [category, { ...category, categoryId: hidden }], count: 1, items: [item] };
const harness = (answer = page, visibility = listing) =>
  makeWire(makeCommerceStorefrontApiApiRuntime, ({ pathname }) => {
    if (pathname.endsWith('/reads/storefront-product-listing')) {
      return json(200, visibility);
    }
    if (pathname.endsWith('/reads/product-page')) {
      return json(200, answer);
    }
    return pathname.endsWith('/reads/storefront-application-hosts') ? unroutedStorefront() : undefined;
  });

describe('Public Product facts', () => {
  it.live(
    'RD-02 only the disclosed ids reach Catalog; only approved facts, active variants and their branch leave it',
    () =>
      Effect.gen(function* facts() {
        const wire = yield* harness();
        const answer = yield* wire.send(ask);
        expect(answer.status).toBe(200);
        expect(wire.calls[1]?.body).toStrictEqual({
          lifecycles: ['ACTIVE'],
          limit: 1,
          locale,
          offset: 0,
          productIds: [productId],
        });
        expect(decodeJson(answer.text)).toStrictEqual({
          categories: [category],
          items: [
            {
              categoryIds: [categoryId],
              imageAssetIds: [assetId],
              name: localized.name,
              productId,
              variants: [{ name: localized.name, sku: 'K-500', variantId }],
            },
          ],
          locale,
          marketId,
        });
      }),
  );
  it.live('RD-08 no request to Catalog on withheld ids or a different Market, and no incomplete product branch', () =>
    Effect.gen(function* withheld() {
      const empty = yield* harness(page, { ...listing, disclosableProductIds: [] });
      expect(decodeJson((yield* empty.send(ask)).text)).toEqual({ categories: [], items: [], locale, marketId });
      expect(empty.calls).toHaveLength(1);
      const changed = yield* harness(page, { ...listing, marketId: hidden });
      expect(decodeJson((yield* changed.send(ask)).text)).toMatchObject({
        code: 'ASSORTMENT_VERIFICATION_UNAVAILABLE',
      });
      expect(changed.calls).toHaveLength(1);
      const notReady = yield* harness({ ...page, items: [{ ...item, catalogReady: false }] });
      expect(decodeJson((yield* notReady.send(ask)).text)).toEqual({ categories: [], items: [], locale, marketId });
    }),
  );
  it.live('RD-08 rejects drafts, foreign rows and products outside the requested visibility set', () =>
    Effect.gen(function* invalid() {
      for (const change of [
        { lifecycle: 'DRAFT' },
        { productRef: ref(hidden) },
        { productRef: { resourceId: productId, tenantId: hidden } },
      ]) {
        const wire = yield* harness({ ...page, items: [{ ...item, ...change }] });
        expect(decodeJson((yield* wire.send(ask)).text)).toMatchObject({ code: 'PRODUCT_DATA_UNAVAILABLE' });
      }
    }),
  );
  it.live('ID-03 rejects missing credentials and B2B, duplicate ids and staff selectors before asking owners', () =>
    Effect.gen(function* invalidQuestion() {
      const wire = yield* harness();
      expect((yield* wire.send({ ...ask, headers: { authorization: null } })).status).toBe(401);
      expect((yield* wire.send({ ...ask, channel: 'B2B' })).status).toBe(403);
      for (const body of [
        { locale, marketId, productIds: [productId, productId] },
        { includeCategories: true, locale, marketId, productIds: [productId] },
      ]) {
        expect((yield* wire.send({ ...ask, body })).status).toBe(400);
      }
      expect(wire.calls).toEqual([]);
    }),
  );
});
