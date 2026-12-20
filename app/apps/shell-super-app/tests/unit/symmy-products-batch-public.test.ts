import { AdmitSymmyJobPayloadSchema } from '@app/symmy-integration/api/admit-symmy-job-action';
import { Effect, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { mapSymmyProductsBatchRequest } from '../../api/symmy/products-batch-public-contract.ts';
import { SymmyProductsBatchRequestSchema } from '../../api/symmy/products-batch-request-contract.ts';
import { priceGroupRef } from './symmy-price-requests.fixtures.ts';
import type { Json } from './symmy-price-requests.fixtures.ts';

type Fields = Readonly<Record<string, Json>>;
const map = (products: readonly Json[]) =>
  mapSymmyProductsBatchRequest(Schema.decodeUnknownSync(SymmyProductsBatchRequestSchema)({ products }));
const product = (extra: Fields = {}, variants: readonly Json[] = [{}]) => ({
  name: 'Chair',
  sku: 'CHAIR',
  variants: variants.map((variant, index) => ({
    sku: `CHAIR-${index}`,
    ...Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json))(variant),
  })),
  ...extra,
});

describe('Symmy products batch public mapping', () => {
  it.effect('names each product and variant by its SKU, in request order, and adds nothing else', () =>
    Effect.gen(function* ownerRows() {
      const rows = yield* map([
        product({ description: 'A chair', lifecycle: 'ACTIVE' }, [{ sku: 'CHAIR-RED' }, { sku: 'CHAIR-BLUE' }]),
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
            { identifier: { type: 'sku', value: 'CHAIR-BLUE' }, localized: [], prices: [] },
          ],
        },
      ]);
    }),
  );

  it.effect('carries the e-shop list, also an empty one, and none when the body names none', () =>
    Effect.gen(function* eshopRows() {
      const [listed] = yield* map([product({ visibleIn: [' shop.cz '] })]);
      const [hidden] = yield* map([product({ visibleIn: [] })]);
      const [untouched] = yield* map([product()]);
      expect([listed.visibleIn, hidden.visibleIn, untouched.visibleIn]).toEqual([['shop.cz'], [], undefined]);
    }),
  );

  it.effect('is deterministic and keeps the product order', () =>
    Effect.gen(function* orderedRows() {
      const body = [
        product({ name: 'B', sku: 'B' }, [{ sku: 'B-1' }]),
        product({ name: 'A', sku: 'A' }, [{ sku: 'A-1' }]),
      ];
      const rows = yield* map(body);
      expect(rows).toStrictEqual(yield* map(body));
      expect(rows.map(({ name }) => name)).toEqual(['B', 'A']);
    }),
  );

  it.effect('maps a price to what the ERP states and nothing the route enrollment owns', () =>
    Effect.gen(function* priceRows() {
      const [row] = yield* map([
        product({}, [
          {
            prices: [
              { amount: '10.5', currencyCode: 'CZK' },
              {
                amount: '9',
                currencyCode: 'EUR',
                effectiveFrom: '2026-01-01T12:00:00+02:00',
                priceGroupCode: 'cz-wholesale',
              },
            ],
          },
        ]),
      ]);
      expect(row?.variants[0]?.prices).toStrictEqual([
        { amount: '10.5', currencyCode: 'CZK' },
        { amount: '9', currencyCode: 'EUR', effectiveFrom: '2026-01-01T10:00:00.000Z', priceGroupCode: 'cz-wholesale' },
      ]);
    }),
  );

  it.effect('reports a product text no intent writes, and drops a variant text that has no text', () =>
    Effect.gen(function* unsupportedFields() {
      expect((yield* map([product({ localized: [{ locale: 'cs', name: 'Zidle' }] })]))[0]?.unsupported).toEqual([
        'DescriptiveHint',
      ]);
      expect((yield* map([product({ localized: [] })]))[0]?.unsupported).toEqual([]);
      const [row] = yield* map([product({}, [{ localized: [{ locale: 'cs' }, { locale: 'en', name: 'Chair' }] }])]);
      expect(row?.unsupported).toEqual(['DescriptiveHint']);
      expect(row?.variants[0]?.localized).toEqual([{ locale: 'en', name: 'Chair' }]);
    }),
  );

  it.effect('carries a variant lifecycle, which the owner compares with what Catalog holds', () =>
    Effect.gen(function* lifecycleRows() {
      const [row] = yield* map([product({}, [{ lifecycle: 'ACTIVE' }])]);
      expect(row?.variants[0]?.lifecycle).toBe('ACTIVE');
      expect(row?.unsupported).toEqual([]);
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

  it.effect('never carries a price list ref, a contract version or a reason', () =>
    Effect.gen(function* noOwnerFacts() {
      const [row] = yield* map([product({}, [{ prices: [{ amount: '1', currencyCode: 'CZK' }] }])]);
      expect(JSON.stringify(row)).not.toMatch(/contractVersion|INTERNAL_C14|reason|evidence/u);
      expect(JSON.stringify(row)).not.toContain(priceGroupRef.resourceId);
    }),
  );
});

const images = ['https://www.akros.cz/data/a.jpg', 'https://www.akros.cz/data/b.png'];
const acceptsImages = (value: Json) =>
  Schema.is(SymmyProductsBatchRequestSchema)({ products: [product({ images: value })] });

describe('Symmy product images', () => {
  it.effect('carries the images of a product in order, an empty list included, and nothing when absent', () =>
    Effect.gen(function* imageRows() {
      expect((yield* map([product({ images })]))[0]?.images).toEqual(images);
      expect((yield* map([product({ images: [] })]))[0]?.images).toEqual([]);
      expect((yield* map([product()]))[0]).not.toHaveProperty('images');
    }),
  );

  it('refuses more than twenty images, a repeated one, a long one and one that is not https', () => {
    const [first = ''] = images;
    const numbered = Array.from({ length: 21 }, (_, index) => `https://www.akros.cz/data/${String(index)}.jpg`);
    expect(acceptsImages(numbered.slice(0, 20))).toBe(true);
    expect(acceptsImages(numbered)).toBe(false);
    expect(acceptsImages([first, first])).toBe(false);
    expect(acceptsImages([`https://www.akros.cz/data/${'a'.repeat(500)}`])).toBe(false);
    expect(acceptsImages([first.replace('https:', 'http:')])).toBe(false);
    expect(acceptsImages(['data/a.jpg'])).toBe(false);
  });
});
