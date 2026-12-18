import { Effect, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import {
  CUSTOMER_PRODUCT_AXIS_VALUE_ITEM_MAXIMUM,
  CUSTOMER_PRODUCT_VARIANT_AXIS_MAXIMUM,
  CUSTOMER_PRODUCT_VARIANT_MAXIMUM,
  CustomerProductDetailRequestSchema,
  CustomerProductDetailResponseSchema,
} from '../../src/apis/customer-product-detail.ts';
import {
  CustomerProductPageRequestSchema,
  CustomerProductPageResponseSchema,
} from '../../src/apis/customer-product-page.ts';

const productId = '11111111-1111-4111-8111-111111111111';
const variantId = '22222222-2222-4222-8222-222222222222';
const strict = { onExcessProperty: 'error' } as const;

const translated = {
  description: 'Solid oak',
  locale: 'cs',
  name: 'Stůl',
  productId,
  translationStatus: 'PRESENT',
} as const;
const untranslated = { locale: 'de', productId, translationStatus: 'MISSING_TRANSLATION' } as const;

const accepts =
  <A, I>(schema: Schema.Codec<A, I>) =>
  (input: Schema.Json) =>
    Schema.decodeUnknownEffect(schema)(input, strict).pipe(
      Effect.match({ onFailure: () => false, onSuccess: () => true }),
    );
const acceptsPageRequest = accepts(CustomerProductPageRequestSchema);
const acceptsPage = accepts(CustomerProductPageResponseSchema);
const acceptsDetailRequest = accepts(CustomerProductDetailRequestSchema);
const acceptsDetail = accepts(CustomerProductDetailResponseSchema);
const acceptsPageItem = (item: Schema.Json) =>
  acceptsPage({ examinedThrough: productId, items: [item], view: 'SUMMARIES' });

const otherId = '33333333-3333-4333-8333-333333333333';
const idOf = (index: number) => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
const acceptsQuestion = (request: Schema.Json) => acceptsPageRequest({ request });
const acceptsSummariesOf = (productIds: Schema.Json) =>
  acceptsQuestion({ locale: 'cs', productIds, view: 'SUMMARIES' });

describe('customer Product contracts', () => {
  it.effect('bounds a candidate page and takes only a limit and a keyset cursor', () =>
    Effect.gen(function* boundedCandidates() {
      expect(yield* acceptsQuestion({ limit: 1, view: 'CANDIDATES' })).toBe(true);
      expect(yield* acceptsQuestion({ cursor: productId, limit: 50, view: 'CANDIDATES' })).toBe(true);
      expect(yield* acceptsQuestion({ limit: 0, view: 'CANDIDATES' })).toBe(false);
      expect(yield* acceptsQuestion({ limit: 51, view: 'CANDIDATES' })).toBe(false);
      expect(yield* acceptsQuestion({ cursor: 'page-2', limit: 10, view: 'CANDIDATES' })).toBe(false);
      expect(yield* acceptsQuestion({ limit: 10, offset: 10, view: 'CANDIDATES' })).toBe(false);
      expect(yield* acceptsQuestion({ limit: 10, search: 'oak', view: 'CANDIDATES' })).toBe(false);
      expect(yield* acceptsQuestion({ limit: 10 })).toBe(false);
    }),
  );

  it.effect('summarizes only named, distinct Products, at most a page of them, in one locale', () =>
    Effect.gen(function* boundedSummaries() {
      expect(yield* acceptsSummariesOf([productId, otherId])).toBe(true);
      expect(yield* acceptsSummariesOf(Array.from({ length: 50 }, (_, index) => idOf(index)))).toBe(true);
      expect(yield* acceptsSummariesOf(Array.from({ length: 51 }, (_, index) => idOf(index)))).toBe(false);
      expect(yield* acceptsSummariesOf([])).toBe(false);
      expect(yield* acceptsSummariesOf([productId, productId])).toBe(false);
      expect(yield* acceptsSummariesOf(['oak-table'])).toBe(false);
      expect(yield* acceptsPageRequest({ request: { productIds: [productId], view: 'SUMMARIES' } })).toBe(false);
    }),
  );

  it.effect('states whether more candidates remain, with a cursor exactly when they do, and no total', () =>
    Effect.gen(function* truthfulCompleteness() {
      const more = { completeness: 'MORE_CANDIDATES', productIds: [productId], view: 'CANDIDATES' } as const;
      const exhausted = { completeness: 'CANDIDATES_EXHAUSTED', productIds: [], view: 'CANDIDATES' } as const;
      expect(yield* acceptsPage({ ...more, nextCursor: productId })).toBe(true);
      expect(yield* acceptsPage(exhausted)).toBe(true);
      expect(yield* acceptsPage(more)).toBe(false);
      expect(yield* acceptsPage({ ...exhausted, nextCursor: productId })).toBe(false);
      expect(yield* acceptsPage({ ...exhausted, count: 0 })).toBe(false);
      expect(
        yield* acceptsPage({ examinedThrough: productId, items: [translated, untranslated], view: 'SUMMARIES' }),
      ).toBe(true);
      expect(yield* acceptsPage({ items: [], view: 'SUMMARIES' })).toBe(false);
      expect(
        yield* acceptsPage({
          examinedThrough: productId,
          items: Array.from({ length: 51 }, () => translated),
          view: 'SUMMARIES',
        }),
      ).toBe(false);
    }),
  );

  it.effect('keeps a missing translation explicit and refuses every field outside the allowlist', () =>
    Effect.gen(function* allowlistedFields() {
      expect(yield* acceptsPageItem({ ...untranslated, name: 'Stůl' })).toBe(false);
      expect(yield* acceptsPageItem({ locale: 'cs', productId, translationStatus: 'PRESENT' })).toBe(false);
      for (const internal of [
        { catalogReady: true },
        { lifecycle: 'ACTIVE' },
        { revision: 3 },
        { updatedAt: '2026-11-27T10:00:00.000Z' },
        { productRef: { resourceId: productId } },
        { source: { issuerId: 'ebs' } },
        { provenance: {} },
        { media: [] },
      ]) {
        expect(yield* acceptsPageItem({ ...translated, ...internal })).toBe(false);
      }
    }),
  );

  it.effect('identifies a Product detail by its public id and lists at least one Variant by id alone', () =>
    Effect.gen(function* publicDetailAllowlist() {
      expect(yield* acceptsDetailRequest({ locale: 'cs', productId })).toBe(true);
      expect(yield* acceptsDetailRequest({ locale: 'cs', productId: 'oak-table' })).toBe(false);
      expect(yield* acceptsDetailRequest({ locale: 'cs', productId, tenantId: productId })).toBe(false);

      expect(yield* acceptsDetail({ ...translated, variants: [{ variantId }] })).toBe(true);
      expect(yield* acceptsDetail({ ...untranslated, variants: [{ variantId }] })).toBe(true);
      // A Product whose recorded combinations Catalog verifies as none is a defined answer, not an outage.
      expect(yield* acceptsDetail({ ...translated, variants: [] })).toBe(true);
      expect(
        yield* acceptsDetail({
          ...translated,
          variants: [{ name: 'Velká', unitId: variantId, unitLabel: 'ks', variantId }],
        }),
      ).toBe(true);
      expect(yield* acceptsDetail({ ...translated, variants: [{ name: '', variantId }] })).toBe(false);
      expect(yield* acceptsDetail({ ...translated, variants: [{ sku: 'SKU-1', variantId }] })).toBe(false);
      const listed = (count: number) => Array.from({ length: count }, () => ({ variantId }));
      expect(yield* acceptsDetail({ ...translated, variants: listed(CUSTOMER_PRODUCT_VARIANT_MAXIMUM) })).toBe(true);
      expect(yield* acceptsDetail({ ...translated, variants: listed(CUSTOMER_PRODUCT_VARIANT_MAXIMUM + 1) })).toBe(
        false,
      );
      expect(yield* acceptsDetail({ ...translated, variants: [{ lifecycle: 'ACTIVE', variantId }] })).toBe(false);
      expect(yield* acceptsDetail({ ...translated, variants: [{ combinationKey: 'a'.repeat(64), variantId }] })).toBe(
        false,
      );
    }),
  );

  it.effect('carries Variant Axes that describe exactly the listed Variants and nothing beyond them', () =>
    Effect.gen(function* axesOfListedVariants() {
      const axisId = '44444444-4444-4444-8444-444444444444';
      const valueId = '55555555-5555-4555-8555-555555555555';
      const unitId = '66666666-6666-4666-8666-666666666666';
      const small = 'a'.repeat(64);
      const large = 'b'.repeat(64);
      const hidden = 'c'.repeat(64);
      const value = (key: string, items: Schema.Json = [{ kind: 'CONTROLLED', label: 'S', valueId }]) => ({
        items,
        key,
      });
      const described = (values: Schema.Json, variants: Schema.Json) =>
        acceptsDetail({ ...translated, variantAxes: [{ axisId, label: 'Velikost', values }], variants });
      const carrying = (key: string, id = variantId) => ({ axisValues: [{ axisId, key }], variantId: id });
      const both = [carrying(small), carrying(large, otherId)];
      expect(
        yield* described(
          [value(small), value(large, [{ amount: '42.5', kind: 'MEASUREMENT', unitId, unitLabel: 'mm' }])],
          both,
        ),
      ).toBe(true);
      expect(
        yield* described(
          [
            value(small, [{ amount: '42.5', kind: 'MEASUREMENT', unitId }]),
            value(large, [{ kind: 'SPECIAL', state: 'NOT_APPLICABLE' }]),
          ],
          both,
        ),
      ).toBe(true);
      // A value no listed Variant carries would tell of a hidden one; so would a count or a gap.
      expect(yield* described([value(small), value(large), value(hidden)], both)).toBe(false);
      // A Variant must state its value on every axis, and only a value the axis names.
      expect(yield* described([value(small), value(large)], [...both, { variantId: idOf(9) }])).toBe(false);
      expect(yield* described([value(small), value(large)], [carrying(small), carrying(hidden, otherId)])).toBe(false);
      expect(yield* described([value(small), value(small)], both)).toBe(false);
      expect(yield* described([value(small), value(large)], [])).toBe(false);
      // An axis on which every listed Variant has the same value tells nothing apart, so none is stated.
      expect(yield* described([value(small)], [carrying(small), carrying(small, otherId)])).toBe(false);
      // Axis values without axes, a text in any form, a raw unit symbol, a borrowed label and a raw value set are refused.
      expect(yield* acceptsDetail({ ...translated, variants: [carrying(small)] })).toBe(false);
      expect(yield* described([value(small, [{ kind: 'TEXT' }]), value(large)], both)).toBe(false);
      expect(yield* described([value(small, [{ kind: 'TEXT', text: 'matte' }]), value(large)], both)).toBe(false);
      expect(
        yield* described([value(small, [{ amount: '42.5', kind: 'MEASUREMENT', unit: 'mm' }]), value(large)], both),
      ).toBe(false);
      expect(
        yield* described(
          [value(small, [{ kind: 'CONTROLLED', label: 'S', locale: 'en', valueId }]), value(large)],
          both,
        ),
      ).toBe(false);
      expect(yield* described([value(small, []), value(large)], both)).toBe(false);
      expect(
        yield* described([value('not-a-key'), value(large)], [carrying('not-a-key'), carrying(large, otherId)]),
      ).toBe(false);
      expect(
        yield* described([value(small, [{ amount: '1e3', kind: 'MEASUREMENT', unitId }]), value(large)], both),
      ).toBe(false);
      expect(yield* acceptsDetail({ ...translated, variantAxes: [], variants: [{ variantId }] })).toBe(false);
    }),
  );

  it.effect('holds as many axes as Catalog lets a Product declare and as many items as an axis allows values', () =>
    Effect.gen(function* boundedAxes() {
      const keys = ['a'.repeat(64), 'b'.repeat(64)] as const;
      const special = { kind: 'SPECIAL', state: 'NONE' } as const;
      const twoVariants = (axisIds: readonly string[]) =>
        [variantId, otherId].map((id, position) => ({
          axisValues: axisIds.map((axisId) => ({ axisId, key: keys[position] ?? '' })),
          variantId: id,
        }));
      const axes = (count: number) => {
        const axisIds = Array.from({ length: count }, (_, index) => idOf(index));
        return acceptsDetail({
          ...translated,
          variantAxes: axisIds.map((axisId) => ({ axisId, values: keys.map((key) => ({ items: [special], key })) })),
          variants: twoVariants(axisIds),
        });
      };
      expect(yield* axes(CUSTOMER_PRODUCT_VARIANT_AXIS_MAXIMUM)).toBe(true);
      expect(yield* axes(CUSTOMER_PRODUCT_VARIANT_AXIS_MAXIMUM + 1)).toBe(false);
      const axisId = idOf(0);
      const items = (count: number) =>
        acceptsDetail({
          ...translated,
          variantAxes: [
            {
              axisId,
              values: keys.map((key) => ({ items: Array.from({ length: count }, () => special), key })),
            },
          ],
          variants: twoVariants([axisId]),
        });
      expect(yield* items(CUSTOMER_PRODUCT_AXIS_VALUE_ITEM_MAXIMUM)).toBe(true);
      expect(yield* items(CUSTOMER_PRODUCT_AXIS_VALUE_ITEM_MAXIMUM + 1)).toBe(false);
    }),
  );
});
