import { AdmitSymmyJobPayloadSchema } from '@app/symmy-integration/api/admit-symmy-job-action';
import { Effect, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { mapSymmyProductsBatchRequest } from '../../api/symmy/products-batch-public-contract.ts';
import { SymmyProductsBatchRequestSchema } from '../../api/symmy/products-batch-request-contract.ts';
import { priceGroupRef, productId, unitId, unitRef, variantId } from './symmy-price-requests.fixtures.ts';
import type { Json } from './symmy-price-requests.fixtures.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const uuid = (suffix: string) => `66666666-6666-4666-8666-${suffix.padStart(12, '0')}`;
const categoryRef = (suffix: string) => ({
  moduleId: 'commerce.catalog',
  resourceId: uuid(suffix),
  resourceType: 'commerce.catalog.product-category',
  tenantId,
});
type Fields = Readonly<Record<string, Json>>;
const map = (products: readonly Json[]) =>
  mapSymmyProductsBatchRequest(Schema.decodeUnknownSync(SymmyProductsBatchRequestSchema)({ products }), tenantId);
const product = (extra: Fields = {}, variants: readonly Json[] = [{}]) => ({ name: 'Chair', variants, ...extra });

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
                  channelId: 'B2B',
                  marketId: '99999999-9999-4999-8999-999999999999',
                  sellingLegalEntityId: '88888888-8888-4888-8888-888888888888',
                },
                currencyCode: 'EUR',
                effectiveFrom: '2026-01-01T12:00:00+02:00',
                priceGroupCode: 'cz-wholesale',
                unitBasis: { quantity: '2', unitId },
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
            marketId: '99999999-9999-4999-8999-999999999999',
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

  it.effect('reports every supplied field no intent writes, by group, and nothing else', () =>
    Effect.gen(function* unsupportedFields() {
      const cases: readonly (readonly [string, Fields, readonly string[]])[] = [
        ['attributes', { attributes: [{ attributeDefinitionId: uuid('2') }] }, ['AttributeHint']],
        [
          'media',
          { media: [{ order: 1, purpose: 'GALLERY', resourceId: 'asset-1', resourceKind: 'MEDIA' }] },
          ['MediaHint'],
        ],
        ['localized', { localized: [{ locale: 'cs', name: 'Zidle' }] }, ['DescriptiveHint']],
        ['sku', { sku: 'CHAIR' }, ['DescriptiveHint']],
        ['gtin', { gtin: { code: '8590000000011', effectiveAt: '2026-01-01T00:00:00Z' } }, ['DescriptiveHint']],
        ['productTypeId', { productTypeId: uuid('3') }, ['ClassificationHint']],
        ['brand', { brand: { kind: 'unknown' } }, ['ClassificationHint']],
        [
          'manufacturer',
          { manufacturer: { target: { kind: 'PARTY', partyId: '77777777-7777-4777-8777-777777777777' } } },
          ['ClassificationHint'],
        ],
        ['relationships', { relationships: [{ target: { variantId }, type: 'SUCCESSOR' }] }, ['ClassificationHint']],
        ['sizeIds', { sizeIds: [productId] }, ['ClassificationHint']],
      ];
      for (const [field, extra, kinds] of cases) {
        expect((yield* map([product(extra)]))[0]?.unsupported, field).toEqual(kinds);
      }
      expect(
        (yield* map([product({ categoryIds: [], localized: [], relationships: [], sizeIds: [] })]))[0]?.unsupported,
      ).toEqual([]);
    }),
  );

  it.effect('carries only the exact source-supplied Category references, without inventing a default', () =>
    Effect.gen(function* categoryRows() {
      const categoryIds = [uuid('1'), uuid('2')];
      expect((yield* map([product({ categoryIds })]))[0]).toMatchObject({
        categories: [categoryRef('1'), categoryRef('2')],
        unsupported: [],
      });
      expect((yield* map([product()]))[0]).not.toHaveProperty('categories');
      expect((yield* map([product({ categoryIds: [] })]))[0]).toMatchObject({ categories: [], unsupported: [] });
    }),
  );

  it.effect('preserves a variant GTIN for its Catalog owner without an unsupported hint', () =>
    Effect.gen(function* gtinRows() {
      const [row] = yield* map([
        product({}, [{ gtin: { code: '4006381333931', effectiveAt: '2026-01-01T00:00:00Z' } }]),
      ]);
      expect(row?.unsupported).toEqual([]);
      expect(row?.variants[0]).toMatchObject({
        gtin: { candidateJson: '"4006381333931"', effectiveAt: '2026-01-01T00:00:00.000Z' },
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

  it.effect('reports the variant fields no intent writes, and drops a localized text that has no text', () =>
    Effect.gen(function* variantRows() {
      const cases: readonly (readonly [string, Fields, readonly string[]])[] = [
        ['sku', { sku: 'CHAIR-RED' }, ['DescriptiveHint']],
        ['attributes', { attributes: [{ attributeDefinitionId: uuid('2') }] }, ['AttributeHint']],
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

  it.effect('never carries a price list ref, a contract version or a reason', () =>
    Effect.gen(function* noOwnerFacts() {
      const [row] = yield* map([product({}, [{ prices: [{ amount: '1', currencyCode: 'CZK' }] }])]);
      expect(JSON.stringify(row)).not.toMatch(/contractVersion|INTERNAL_C14|reason|evidence/u);
      expect(JSON.stringify(row)).not.toContain(priceGroupRef.resourceId);
    }),
  );
});
