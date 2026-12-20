import { randomUUID } from 'node:crypto';
import { Effect, Exit, Schema } from 'effect';
import { FetchHttpClient } from 'effect/http';
import { expect, it } from 'effect-rstest';
import { DefinePricePayloadSchema } from '../../verticals/pricing/shared/actions/define-price.ts';
import { CreateProductPayloadSchema } from '../../verticals/catalog/shared/actions/create-product.ts';
import { seedReferenceOffer } from './reference-offer.mts';
import type { SeedClient } from './seed-client.mts';

const marketId = '567de350-9c42-8454-a484-8a8a609e30e3';
const legalEntityId = '6c182746-49ca-4074-93f5-3bdfa4d6139b';
const fixture = (currency: string) => {
  const productRef = {
    moduleId: 'commerce.catalog',
    resourceId: randomUUID(),
    resourceType: 'commerce.catalog.product',
    tenantId: '3f3bacd0-8dc8-4228-820a-5b245f15c8c0',
  };
  const writes: unknown[] = [];
  let product: typeof CreateProductPayloadSchema.Encoded | undefined;
  let price: typeof DefinePricePayloadSchema.Encoded | undefined;
  const call: SeedClient['call'] = (audience, path, _schema, payload, _result, write) =>
    Effect.gen(function* owner() {
      if (write === true) {
        writes.push({ audience, path, payload });
      }
      if (path === '/catalog/actions/create-product') {
        product = yield* Schema.decodeUnknownEffect(Schema.toEncoded(CreateProductPayloadSchema))(payload);
        return { product: { productRef, revision: 1 }, variantId: product.variantId };
      }
      if (path === '/pricing/actions/define-price') {
        price = yield* Schema.decodeUnknownEffect(Schema.toEncoded(DefinePricePayloadSchema))(payload);
        return { outcome: 'PRICE_SOURCE_ASSERTION_CANONICAL_ACCEPTED' };
      }
      const responses = {
        '/catalog/actions/confirm-variant-combination': { variantRevision: 2 },
        '/catalog/actions/govern-variant-axes': { axisRevision: 1 },
        '/catalog/actions/update-product': { product: { revision: 2 } },
        '/reads/current-supported-currencies': {
          outcome: 'SUPPORTED_CURRENCIES_CURRENT',
          supportedCurrencies: [currency],
        },
        '/reads/price-schedule': {
          outcome: 'PRICE_SCHEDULE_CURRENT',
          schedule: {
            current: {
              definition: {
                identityKey: price?.identityKey,
                priceRef: price?.priceRef,
                revision: { monetaryAmount: price?.monetaryAmount },
              },
            },
          },
        },
        '/reads/product-detail': {
          localized: { description: product?.description, kind: 'PRESENT', locale: 'cs', name: product?.name },
          product: {
            catalogReady: true,
            lifecycle: 'ACTIVE',
            productRef,
            variants: [{ lifecycle: 'ACTIVE', variantId: product?.variantId }],
          },
        },
        '/reads/sku-lookup': {
          _tag: 'found',
          state: 'CURRENT',
          target: { kind: 'VARIANT', variantId: product?.variantId },
        },
      };
      if (!(path in responses) && write !== true) {
        return yield* Effect.die(`Unexpected read ${path}`);
      }
      return Object.entries(responses).find(([route]) => route === path)?.[1] ?? {};
    });
  return {
    price: () => price,
    productRef,
    run: seedReferenceOffer({ call }, marketId, legalEntityId).pipe(Effect.provide(FetchHttpClient.layer)),
    writes,
  };
};
it.effect('bootstraps without storefront records and replays the same dedicated B2C CZK offer', () =>
  Effect.gen(function* replay() {
    const f = fixture('CZK');
    const first = yield* f.run;
    const writes = [...f.writes];
    expect(first.productRef).toEqual(f.productRef);
    expect(f.price()?.identityKey).toEqual({
      catalogSelection: { productRef: first.productRef, variantRef: first.variantRef },
      commercialScope: { channelId: 'B2C', marketId, sellingLegalEntityId: legalEntityId },
      currencyCode: 'CZK',
      priceGroupSelector: { kind: 'NO_GROUP' },
      unitBasis: { quantity: '1', unitRef: first.unitRef },
    });
    expect(yield* f.run).toEqual(first);
    expect(f.writes).toEqual([...writes, ...writes]);
  }),
);
it.effect('does not replace existing currencies to admit the reference price', () =>
  Effect.gen(function* refuse() {
    const f = fixture('EUR');
    expect(Exit.isFailure(yield* Effect.exit(f.run))).toBe(true);
    expect(f.writes).not.toContainEqual(expect.objectContaining({ audience: 'pricing' }));
  }),
);
