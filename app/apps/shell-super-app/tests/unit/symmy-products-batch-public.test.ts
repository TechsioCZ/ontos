import { AdmitSymmyJobPayloadSchema } from '@app/symmy-integration/api/admit-symmy-job-action';
import { Effect, Result, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { mapSymmyProductsBatchRequest } from '../../api/symmy/products-batch-public-contract.ts';
import { SymmyProductsBatchRequestSchema } from '../../api/symmy/products-batch-request-contract.ts';
import { priceGroupRef, productRef, unitRef, variantRef } from './symmy-price-requests.fixtures.ts';
import type { Json } from './symmy-price-requests.fixtures.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const catalogRef = (type: string, suffix: string) => ({
  moduleId: 'commerce.catalog',
  resourceId: `66666666-6666-4666-8666-${suffix.padStart(12, '0')}`,
  resourceType: `commerce.catalog.${type}`,
  tenantId,
});
type Fields = Readonly<Record<string, Json>>;
type ProductFixture = Fields & { readonly variants: readonly Fields[] };
/** Names every product and variant that names no identifier of its own by its position, as the body must. */
const identified = (body: ProductFixture, index: number): ProductFixture => ({
  identifier: { type: 'erpId', value: `P-${index}` },
  ...body,
  variants: body.variants.map((variant, position) => ({
    identifier: { type: 'variantId', value: `P-${index}-V-${position}` },
    ...variant,
  })),
});
const map = (products: readonly ProductFixture[]) =>
  mapSymmyProductsBatchRequest(
    Schema.decodeUnknownSync(SymmyProductsBatchRequestSchema)({
      products: products.map((body, index) => identified(body, index)),
    }),
  );
const product = (extra: Fields = {}, variants: readonly Fields[] = [{}]): ProductFixture => ({
  name: 'Chair',
  ...extra,
  variants,
});

/** A request of one product whose one variant states `packaging`. */
const packagedBody = (packaging: Json) => ({ products: [identified(product({}, [{ packaging }]), 0)] });

describe('Symmy products batch public mapping', () => {
  it.effect('hands each product to the owner admission with its variants in request order and nothing else', () =>
    Effect.gen(function* ownerRows() {
      const rows = yield* map([
        product({ description: 'A chair', identifier: { type: 'sku', value: 'CHAIR' }, lifecycle: 'ACTIVE' }, [
          { identifier: { type: 'sku', value: 'CHAIR-RED' } },
          { identifier: { type: 'ean', value: '8590000000011' } },
        ]),
      ]);
      expect(rows).toStrictEqual([
        {
          description: 'A chair',
          identifier: { type: 'sku', value: 'CHAIR' },
          lifecycle: 'ACTIVE',
          name: 'Chair',
          unsupported: [],
          variants: [
            { identifier: { type: 'sku', value: 'CHAIR-RED' }, localized: [], prices: [] },
            { identifier: { type: 'ean', value: '8590000000011' }, localized: [], prices: [] },
          ],
        },
      ]);
    }),
  );

  it.effect('is deterministic and keeps the product order', () =>
    Effect.gen(function* orderedRows() {
      const body = [product({ name: 'B' }), product({ name: 'A' })];
      const rows = yield* map(body);
      expect(rows).toStrictEqual(yield* map(body));
      expect(rows.map(({ name }) => name)).toEqual(['B', 'A']);
    }),
  );

  it.effect('maps a price to the owner facts and leaves out what the body does not name', () =>
    Effect.gen(function* priceRows() {
      const [row] = yield* map([
        product({}, [
          {
            prices: [
              { amount: '10.5', currencyCode: 'CZK' },
              {
                amount: '9',
                commercialScope: {
                  channelRef: { ...productRef, resourceId: 'B2B' },
                  commerceMarketRef: {
                    moduleId: 'commerce.market-catalog',
                    resourceId: 'cz-market',
                    resourceType: 'commerce.market-catalog.market',
                    tenantId,
                  },
                  sellingLegalEntityRef: {
                    moduleId: 'core.identity',
                    resourceId: '88888888-8888-4888-8888-888888888888',
                    resourceType: 'core.identity.legal-entity',
                    tenantId,
                  },
                },
                currencyCode: 'EUR',
                effectiveFrom: '2026-01-01T12:00:00+02:00',
                priceGroupCode: 'cz-wholesale',
                unitBasis: { quantity: '2', unitRef },
              },
            ],
          },
        ]),
      ]);
      expect(row?.variants[0]?.prices).toStrictEqual([
        { amount: '10.5', currencyCode: 'CZK' },
        {
          amount: '9',
          commercialScope: {
            channelId: 'B2B',
            marketId: 'cz-market',
            sellingLegalEntityId: '88888888-8888-4888-8888-888888888888',
          },
          currencyCode: 'EUR',
          effectiveFrom: '2026-01-01T10:00:00.000Z',
          priceGroupCode: 'cz-wholesale',
          unitBasis: { quantity: '2', unitRef },
        },
      ]);
    }),
  );

  it.effect('carries each quantity tier of a variant with its minimum quantity and leaves the base price unnamed', () =>
    Effect.gen(function* tiers() {
      const [row] = yield* map([
        product({}, [
          {
            prices: [
              { amount: '3.90', currencyCode: 'CZK' },
              { amount: '3.60', currencyCode: 'CZK', minimumQuantity: '100' },
              { amount: '3.46', currencyCode: 'CZK', minimumQuantity: '1000' },
            ],
          },
        ]),
      ]);
      expect(row?.variants[0]?.prices).toStrictEqual([
        { amount: '3.90', currencyCode: 'CZK' },
        { amount: '3.60', currencyCode: 'CZK', minimumQuantity: '100' },
        { amount: '3.46', currencyCode: 'CZK', minimumQuantity: '1000' },
      ]);
    }),
  );

  it.effect('reports every supplied field no intent writes, by group, and nothing else', () =>
    Effect.gen(function* unsupportedFields() {
      const cases: readonly (readonly [string, Fields, readonly string[]])[] = [
        [
          'attributes',
          { attributes: [{ attributeDefinitionRef: catalogRef('attribute-definition', '2') }] },
          ['AttributeHint'],
        ],
        [
          'media',
          { media: [{ order: 1, purpose: 'GALLERY', resourceKind: 'MEDIA', resourceRef: productRef }] },
          ['MediaHint'],
        ],
        ['text-less localized', { localized: [{ locale: 'cs-CZ' }] }, ['DescriptiveHint']],
        ['sku', { sku: 'CHAIR' }, ['DescriptiveHint']],
        ['gtin', { gtin: { code: '8590000000011', effectiveAt: '2026-01-01T00:00:00Z' } }, ['DescriptiveHint']],
        ['productType', { productType: catalogRef('product-type', '3') }, ['ClassificationHint']],
        ['brand', { brand: { kind: 'unknown' } }, ['ClassificationHint']],
        [
          'manufacturer',
          {
            manufacturer: {
              target: {
                kind: 'PARTY',
                partyRef: {
                  moduleId: 'party.registry',
                  resourceId: '77777777-7777-4777-8777-777777777777',
                  resourceType: 'party.registry.party',
                  tenantId,
                },
              },
            },
          },
          ['ClassificationHint'],
        ],
        ['relationships', { relationships: [{ target: variantRef, type: 'SUCCESSOR' }] }, ['ClassificationHint']],
        ['sizes', { sizes: [productRef] }, ['ClassificationHint']],
      ];
      for (const [field, extra, kinds] of cases) {
        expect((yield* map([product(extra)]))[0]?.unsupported, field).toEqual(kinds);
      }
      expect(
        (yield* map([product({ categories: [], localized: [], relationships: [], sizes: [] })]))[0]?.unsupported,
      ).toEqual([]);
    }),
  );

  it.effect('carries only the exact source-supplied Category references, without inventing a default', () =>
    Effect.gen(function* categoryRows() {
      const categories = [catalogRef('product-category', '1'), catalogRef('product-category', '2')];
      expect((yield* map([product({ categories })]))[0]).toMatchObject({ categories, unsupported: [] });
      expect((yield* map([product()]))[0]).not.toHaveProperty('categories');
      expect((yield* map([product({ categories: [] })]))[0]).toMatchObject({ categories: [], unsupported: [] });
    }),
  );

  it.effect('reports the variant fields no intent writes, and drops a localized text that has no text', () =>
    Effect.gen(function* variantRows() {
      const cases: readonly (readonly [string, Fields, readonly string[]])[] = [
        [
          'attributes',
          { attributes: [{ attributeDefinitionRef: catalogRef('attribute-definition', '2') }] },
          ['AttributeHint'],
        ],
        ['lifecycle ACTIVE', { lifecycle: 'ACTIVE' }, ['VariantUpdateHint']],
        ['lifecycle RETIRED', { lifecycle: 'RETIRED' }, ['VariantUpdateHint']],
        ['lifecycle WORK_IN_PROGRESS', { lifecycle: 'WORK_IN_PROGRESS' }, []],
        ['text-less locale', { localized: [{ locale: 'cs' }] }, ['DescriptiveHint']],
      ];
      for (const [field, extra, kinds] of cases) {
        expect((yield* map([product({}, [extra])]))[0]?.unsupported, field).toEqual(kinds);
      }
      const [row] = yield* map([product({}, [{ localized: [{ locale: 'cs' }, { locale: 'en', name: 'Chair' }] }])]);
      expect(row?.variants[0]?.localized).toEqual([{ locale: 'en', name: 'Chair' }]);
    }),
  );

  it.effect(
    "hands a variant's SKU to the owner admission as a supported meaning, and still reports a product SKU",
    () =>
      Effect.gen(function* skuRows() {
        const [row] = yield* map([product({}, [{ sku: 'DIN933-M8x40-ZN' }])]);
        expect(row?.unsupported).toEqual([]);
        expect(row?.variants[0]?.sku).toBe('DIN933-M8x40-ZN');
        expect((yield* map([product({}, [{}])]))[0]?.variants[0]).not.toHaveProperty('sku');
        expect((yield* map([product({ sku: 'CHAIR' })]))[0]?.unsupported).toEqual(['DescriptiveHint']);
      }),
  );

  it.effect('preserves a variant GTIN and SKU together without an unsupported hint', () =>
    Effect.gen(function* gtinRows() {
      const [row] = yield* map([
        product({}, [{ gtin: { code: '4006381333931', effectiveAt: '2026-01-01T00:00:00Z' }, sku: 'CHAIR-RED' }]),
      ]);
      expect(row?.unsupported).toEqual([]);
      expect(row?.variants[0]).toMatchObject({
        gtin: { candidateJson: '"4006381333931"', effectiveAt: '2026-01-01T00:00:00.000Z' },
        sku: 'CHAIR-RED',
      });
    }),
  );

  it.effect('carries bounded invalid GTIN candidates from the public body through owner admission unchanged', () =>
    Effect.gen(function* invalidGtinRows() {
      for (const code of [
        '1234567',
        'not-a-gtin',
        ' 4006381333931 ',
        '1'.repeat(64),
        '4006381333932',
        '\u0000',
        '\uD800',
      ]) {
        const rows = yield* map([product({}, [{ gtin: { code, effectiveAt: '2026-01-01T00:00:00Z' } }])]);
        const admitted = yield* Schema.decodeUnknownEffect(AdmitSymmyJobPayloadSchema)({
          idempotencyKey: 'bounded-gtin-candidate',
          priceGroupFacts: [],
          products: rows,
          routeKey: 'productsBatch',
        });
        const roundtrip = yield* Schema.decodeUnknownEffect(AdmitSymmyJobPayloadSchema)(
          yield* Schema.encodeEffect(AdmitSymmyJobPayloadSchema)(admitted),
        );
        expect(roundtrip.products?.[0]?.unsupported).toEqual([]);
        expect(roundtrip.products?.[0]?.variants[0]?.gtin).toEqual({
          candidateJson: JSON.stringify(code),
          effectiveAt: '2026-01-01T00:00:00.000Z',
        });
        const retained = roundtrip.products?.[0]?.variants[0]?.gtin?.candidateJson;
        expect(yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.String))(retained)).toBe(code);
      }
    }),
  );

  it.effect('carries the ERP order multiple of each variant to the admission as its sales terms', () =>
    Effect.gen(function* salesTerms() {
      const rows = yield* map([
        product({}, [
          { packaging: { minimumQuantity: '30', orderMultiple: '10', packageQuantity: '100' } },
          { packaging: { minimumQuantity: null, orderMultiple: null, packageQuantity: null } },
          {},
        ]),
      ]);
      const admitted = yield* Schema.decodeUnknownEffect(AdmitSymmyJobPayloadSchema)({
        idempotencyKey: 'order-multiple',
        priceGroupFacts: [],
        products: rows,
        routeKey: 'productsBatch',
      });
      const roundtrip = yield* Schema.decodeUnknownEffect(AdmitSymmyJobPayloadSchema)(
        yield* Schema.encodeEffect(AdmitSymmyJobPayloadSchema)(admitted),
      );
      expect(roundtrip.products?.[0]?.variants.map((variant) => variant.salesTerms)).toEqual([
        { minimumQuantity: '30', orderMultiple: '10', packageQuantity: '100' },
        { minimumQuantity: null, orderMultiple: null, packageQuantity: null },
        undefined,
      ]);
      expect(roundtrip.products?.[0]?.unsupported).toEqual([]);
    }),
  );

  it.effect('carries the SEO texts of a product to the admission, null included, and none it was not sent', () =>
    Effect.gen(function* seoTexts() {
      const rows = yield* map([
        product({ seoDescription: null, seoTitle: 'Nerezové šrouby' }, [{}]),
        product({}, [{}]),
      ]);
      expect(rows[0]).toMatchObject({ seoDescription: null, seoTitle: 'Nerezové šrouby', unsupported: [] });
      expect(rows[1]).not.toHaveProperty('seoTitle');
      expect(rows[1]).not.toHaveProperty('seoDescription');
    }),
  );

  it('refuses an order multiple that is not a positive decimal text of at most six places', () => {
    const decode = Schema.decodeUnknownResult(SymmyProductsBatchRequestSchema, { onExcessProperty: 'error' });
    for (const orderMultiple of ['10', '0.5', '2.000001', '1000000', null]) {
      expect(Result.isSuccess(decode(packagedBody({ orderMultiple })))).toBe(true);
    }
    for (const orderMultiple of ['0', '-10', '1.0000001', '1000001', '1e3', ' 10', 10]) {
      expect(Result.isFailure(decode(packagedBody({ orderMultiple })))).toBe(true);
      expect(Result.isFailure(decode(packagedBody({ minimumQuantity: orderMultiple })))).toBe(true);
    }
    for (const measurement of ['7.07', '1330', '0.5', null]) {
      expect(Result.isSuccess(decode(packagedBody({ lengthMm: measurement, weightGrams: measurement })))).toBe(true);
    }
    for (const measurement of ['0', '-1', 'NULL', '', 7.07]) {
      expect(Result.isFailure(decode(packagedBody({ lengthMm: measurement })))).toBe(true);
      expect(Result.isFailure(decode(packagedBody({ weightGrams: measurement })))).toBe(true);
    }
    expect(Result.isFailure(decode(packagedBody({ orderMultiple: '10', unknown: 1 })))).toBe(true);
  });

  it.effect('carries the ERP unit code of each variant to the admission, and no sales term for it', () =>
    Effect.gen(function* unitCodes() {
      const rows = yield* map([product({}, [{ unitCode: 'St.' }, { packaging: { orderMultiple: '2.5' } }, {}])]);
      const admitted = yield* Schema.decodeUnknownEffect(AdmitSymmyJobPayloadSchema)({
        idempotencyKey: 'unit-code',
        priceGroupFacts: [],
        products: rows,
        routeKey: 'productsBatch',
      });
      const roundtrip = yield* Schema.decodeUnknownEffect(AdmitSymmyJobPayloadSchema)(
        yield* Schema.encodeEffect(AdmitSymmyJobPayloadSchema)(admitted),
      );
      expect(roundtrip.products?.[0]?.variants.map((variant) => variant.unitCode)).toEqual([
        'St.',
        undefined,
        undefined,
      ]);
      expect(roundtrip.products?.[0]?.variants.map((variant) => variant.salesTerms)).toEqual([
        undefined,
        { orderMultiple: '2.5' },
        undefined,
      ]);
    }),
  );

  it.effect('never carries a price list ref, a contract version or a reason', () =>
    Effect.gen(function* noOwnerFacts() {
      const [row] = yield* map([product({}, [{ prices: [{ amount: '1', currencyCode: 'CZK' }] }])]);
      expect(JSON.stringify(row)).not.toMatch(/contractVersion|INTERNAL_C14|reason|evidence/u);
      expect(JSON.stringify(row)).not.toContain(priceGroupRef.resourceId);
    }),
  );
});
