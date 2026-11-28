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
const acceptsPageItem = (item: Schema.Json) => acceptsPage({ completeness: 'CANDIDATES_EXHAUSTED', items: [item] });

describe('customer Product contracts', () => {
  it.effect('bounds the page size and takes only a locale, a limit and a keyset cursor', () =>
    Effect.gen(function* boundedPageRequest() {
      expect(yield* acceptsPageRequest({ limit: 1, locale: 'cs' })).toBe(true);
      expect(yield* acceptsPageRequest({ cursor: productId, limit: 50, locale: 'cs' })).toBe(true);
      expect(yield* acceptsPageRequest({ limit: 0, locale: 'cs' })).toBe(false);
      expect(yield* acceptsPageRequest({ limit: 51, locale: 'cs' })).toBe(false);
      expect(yield* acceptsPageRequest({ limit: 10 })).toBe(false);
      expect(yield* acceptsPageRequest({ cursor: 'page-2', limit: 10, locale: 'cs' })).toBe(false);
      expect(yield* acceptsPageRequest({ limit: 10, locale: 'cs', offset: 10 })).toBe(false);
      expect(yield* acceptsPageRequest({ limit: 10, locale: 'cs', search: 'oak' })).toBe(false);
    }),
  );

  it.effect('states whether more candidates remain, with a cursor exactly when they do, and no total', () =>
    Effect.gen(function* truthfulCompleteness() {
      expect(yield* acceptsPage({ completeness: 'MORE_CANDIDATES', items: [], nextCursor: productId })).toBe(true);
      expect(yield* acceptsPage({ completeness: 'CANDIDATES_EXHAUSTED', items: [translated, untranslated] })).toBe(
        true,
      );
      expect(yield* acceptsPage({ completeness: 'MORE_CANDIDATES', items: [translated] })).toBe(false);
      expect(yield* acceptsPage({ completeness: 'CANDIDATES_EXHAUSTED', items: [], nextCursor: productId })).toBe(
        false,
      );
      expect(yield* acceptsPage({ completeness: 'CANDIDATES_EXHAUSTED', count: 0, items: [] })).toBe(false);
      expect(
        yield* acceptsPage({
          completeness: 'CANDIDATES_EXHAUSTED',
          items: Array.from({ length: 51 }, () => translated),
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
      expect(yield* acceptsDetail({ ...translated, variants: [] })).toBe(false);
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
