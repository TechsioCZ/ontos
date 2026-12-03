import { Effect, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import {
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
});
