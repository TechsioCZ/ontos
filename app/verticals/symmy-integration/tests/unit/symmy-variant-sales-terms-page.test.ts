import { Effect, Result, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { ProductVariantIdSchema } from '@app/catalog/domain/product';
import {
  SymmyVariantSalesTermsExchangeSchema,
  SymmyVariantSalesTermsItemSchema,
} from '../../shared/apis/symmy-variant-sales-terms.ts';
import { symmyVariantSalesTermsPage } from '../../src/services/symmy-variant-sales-terms-page.ts';

const variantIdOf = (index: number) => `44444444-0000-4000-8000-00000000000${String(index)}`;
const TERMS = { minimumQuantity: '5', unit: 'm' };
const kept = <Terms>(index: number, salesTerms: Terms) => ({
  salesTerms,
  statedAt: '2026-11-20T10:00:00.000Z',
  variantId: variantIdOf(index),
});

it.effect('answers a page of valid kept terms as they are, and an empty one as empty', () =>
  Effect.gen(function* validPage() {
    const { items } = yield* symmyVariantSalesTermsPage([kept(0, TERMS), kept(1, {})]);
    expect(items).toMatchObject([
      { salesTerms: TERMS, variantId: variantIdOf(0) },
      { salesTerms: {}, variantId: variantIdOf(1) },
    ]);
    expect((yield* symmyVariantSalesTermsPage([])).items).toEqual([]);
  }),
);

it.effect('names the one variant whose kept terms are not valid, without them, and answers the others', () =>
  Effect.gen(function* invalidRows() {
    for (const broken of [
      { unit: 'not-a-unit' },
      { minimumQuantity: '-5', unit: 'm' },
      { priceTiers: [{ minimumQuantity: '10', priceNetMinor: 0.5 }] },
      { discountsExcluded: 'yes' },
    ]) {
      const { items } = yield* symmyVariantSalesTermsPage([
        kept(0, TERMS),
        kept(1, broken),
        kept(2, TERMS),
        kept(3, TERMS),
      ]);
      expect(items.map(({ variantId }) => variantId)).toEqual([0, 1, 2, 3].map(variantIdOf));
      expect(items[1]).toEqual({ unreadable: true, variantId: variantIdOf(1) });
      expect(items.filter((item) => 'unreadable' in item)).toHaveLength(1);
    }
  }),
);

it('a reader that knows terms alone refuses the mark instead of taking the variant for one without terms', () => {
  const mark = { unreadable: true, variantId: variantIdOf(1) };
  expect(Result.isFailure(Schema.decodeUnknownResult(SymmyVariantSalesTermsItemSchema)(mark))).toBe(true);
});

it.effect('fails the page when a row does not surely say whose it is, whatever terms it holds', () =>
  Effect.gen(function* unattributable() {
    const broken = { unit: 'not-a-unit' };
    const { variantId: _variantId, ...anonymous } = kept(1, broken);
    const { salesTerms: _salesTerms, ...withoutTerms } = kept(1, broken);
    for (const row of [
      anonymous,
      { ...kept(1, broken), variantId: 'P-0001' },
      { ...kept(1, broken), variantId: null },
      { ...kept(1, TERMS), variantId: 'P-0001' },
      { ...kept(1, broken), statedAt: 'yesterday' },
      withoutTerms,
      null,
      // The same variant twice: readable and not, not twice, and readable twice.
      kept(0, broken),
      kept(0, TERMS),
    ]) {
      expect(Result.isFailure(yield* Effect.result(symmyVariantSalesTermsPage([kept(0, TERMS), row])))).toBe(true);
    }
    expect(Result.isFailure(yield* Effect.result(symmyVariantSalesTermsPage([kept(0, broken), kept(0, broken)])))).toBe(
      true,
    );
  }),
);

it.effect('an answer with a variant nobody asked for is none, marked or not', () =>
  Effect.gen(function* foreignVariant() {
    const request = { variantIds: [0, 1].map((index) => ProductVariantIdSchema.make(variantIdOf(index))) };
    const isExchange = Schema.is(SymmyVariantSalesTermsExchangeSchema);
    const own = yield* symmyVariantSalesTermsPage([kept(1, { unit: 'not-a-unit' })]);
    expect(isExchange({ request, response: own })).toBe(true);
    for (const terms of [TERMS, { unit: 'not-a-unit' }]) {
      const foreign = yield* symmyVariantSalesTermsPage([kept(0, TERMS), kept(7, terms)]);
      expect(isExchange({ request, response: foreign })).toBe(false);
    }
  }),
);
