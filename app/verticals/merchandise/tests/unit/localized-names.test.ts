import { DateTime, Effect, Result, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { MerchandiseCommandSchema } from '../../shared/actions/apply-command.ts';
import type { MerchandiseState } from '../../shared/apis/records.ts';
import { firstFreeSlug, withLocalizedSlugs } from '../../src/services/localized-slugs.ts';
import { productSearchText } from '../../src/services/merchandise-store.ts';
import { evolveMerchandiseState } from '../../src/services/persistence.service.ts';
import { TEST_TAX } from '../support/tax-fixtures.ts';

const actor = {
  principalId: '20000000-0000-4000-8000-000000000002',
  tenantId: '20000000-0000-4000-8000-000000000001',
};
const now = DateTime.makeUnsafe('2026-12-17T10:00:00Z');
const later = DateTime.makeUnsafe('2026-12-18T10:00:00Z');
const empty: MerchandiseState = { categories: [], movements: [], orders: [], products: [] };
const apply = (
  state: MerchandiseState,
  command: typeof MerchandiseCommandSchema.Encoded,
  resourceId: string,
  at = now,
) =>
  evolveMerchandiseState(state, Schema.decodeUnknownSync(MerchandiseCommandSchema)(command), {
    actor,
    now: at,
    resourceId,
    tax: TEST_TAX,
  });

const nut = {
  _tag: 'UpsertSourceProduct',
  catalogProductId: 'catalog-nut',
  erpCode: 'NUT-934',
  lifecycle: 'ACTIVE',
  localized: { en: { name: 'Hexagon nuts DIN 934 A2' } },
  name: 'Matice šestihranné DIN 934 A2',
  sourceRecordId: 'product:erpId:NUT-934',
  sourceUpdatedAt: '2026-12-17T10:00:00Z',
  variants: [
    {
      catalogVariantId: 'catalog-nut-m6',
      localized: { en: { name: 'M6' }, sk: { name: 'M6 (SK)' } },
      name: 'M6',
      priceNetMinor: 100,
      sku: 'NUT-934-M6',
      stockOnHand: 10,
    },
    { catalogVariantId: 'catalog-nut-m8', name: 'M8', priceNetMinor: 200, sku: 'NUT-934-M8', stockOnHand: 10 },
  ],
} as const;
const nutId = 'symmy-catalog-nut';

it('derives a slug from the name, keeps a stored one, and suffixes a slug another record holds', () => {
  expect(firstFreeSlug('hexagon-nuts', new Set())).toBe('hexagon-nuts');
  expect(firstFreeSlug('hexagon-nuts', new Set(['hexagon-nuts', 'hexagon-nuts-2']))).toBe('hexagon-nuts-3');
  const taken = new Set(['hexagon-nuts-din-934-a2']);
  expect(
    withLocalizedSlugs(
      { en: { name: 'Hexagon nuts DIN 934 A2' }, sk: { name: 'Šesťhranné matice' } },
      undefined,
      taken,
      'matice',
    ),
  ).toEqual({
    en: { name: 'Hexagon nuts DIN 934 A2', slug: 'hexagon-nuts-din-934-a2-2' },
    sk: { name: 'Šesťhranné matice', slug: 'sesthranne-matice' },
  });
  // A renamed language keeps the slug it was published under; a name of no letters falls back to the Czech slug.
  expect(
    withLocalizedSlugs(
      { en: { name: 'Hex nuts' }, sk: { name: '–' } },
      { en: { name: 'Hexagon nuts', slug: 'hexagon-nuts' } },
      new Set(),
      'matice',
    ),
  ).toEqual({ en: { name: 'Hex nuts', slug: 'hexagon-nuts' }, sk: { name: '–', slug: 'matice' } });
});

it.effect('stores the source names per language with derived slugs and replays unchanged', () =>
  Effect.gen(function* sourceNames() {
    const created = yield* apply(empty, nut, 'nut');
    const [product] = created.state.products;
    expect(product?.name).toBe('Matice šestihranné DIN 934 A2');
    expect(product?.slug).toBe('matice-sestihranne-din-934-a2');
    expect(product?.localized).toEqual({
      en: { name: 'Hexagon nuts DIN 934 A2', slug: 'hexagon-nuts-din-934-a2' },
    });
    expect(product?.variants?.map((variant) => variant.localized)).toEqual([
      { en: { name: 'M6' }, sk: { name: 'M6 (SK)' } },
      undefined,
    ]);
    const replay = yield* apply(created.state, nut, 'nut-replay', later);
    expect(replay.sourceUpsert?.outcome).toBe('UNCHANGED');
    expect(replay.state).toBe(created.state);
    // The source owns the names: a language it no longer names is dropped, the URL of the one it keeps stays.
    const renamed = {
      ...nut,
      localized: { en: { name: 'Hex nuts DIN 934 A2' } },
      variants: [{ ...nut.variants[0], localized: { en: { name: 'M6' } } }, nut.variants[1]],
    };
    const updated = yield* apply(created.state, renamed, 'nut-renamed', later);
    expect(updated.sourceUpsert?.outcome).toBe('UPDATED');
    const [after] = updated.state.products;
    expect(after?.localized).toEqual({ en: { name: 'Hex nuts DIN 934 A2', slug: 'hexagon-nuts-din-934-a2' } });
    expect(after?.variants?.[0]?.localized).toEqual({ en: { name: 'M6' } });
    const { localized: _names, ...czechOnly } = nut;
    const dropped = yield* apply(updated.state, czechOnly, 'nut-czech-only', later);
    expect(dropped.state.products[0]?.localized).toBeUndefined();
  }),
);

it.effect('never gives a language a slug another product answers to, in any language', () =>
  Effect.gen(function* slugCollisions() {
    const czech = yield* apply(
      empty,
      {
        _tag: 'CreateProduct',
        active: true,
        category: 'Matice',
        lowStockThreshold: 0,
        name: 'Hexagon nuts DIN 934 A2',
        priceMinor: 100,
        sku: 'OTHER',
        taxClassificationCode: 'cz.vat.standard',
        unit: 'ks',
      },
      'other',
    );
    const created = yield* apply(czech.state, nut, 'nut');
    const product = created.state.products.find(({ id }) => id === nutId);
    expect(product?.localized?.en?.slug).toBe('hexagon-nuts-din-934-a2-2');
    // A slug staff name for a language is refused when another product answers to it.
    const refused = yield* Effect.result(
      apply(
        created.state,
        {
          _tag: 'UpdateProduct',
          id: 'other',
          patch: { localized: { sk: { name: 'Matice', slug: 'hexagon-nuts-din-934-a2-2' } } },
        },
        'other-sk',
      ),
    );
    expect(Result.isFailure(refused)).toBe(true);
    // A new Czech slug may not take another product's English one either.
    const czechTaken = yield* Effect.result(
      apply(created.state, { _tag: 'UpdateProduct', id: 'other', patch: { slug: 'hexagon-nuts-din-934-a2-2' } }, 'cs'),
    );
    expect(Result.isFailure(czechTaken)).toBe(true);
  }),
);

it.effect('finds a product by its name in every language', () =>
  Effect.gen(function* searchText() {
    const created = yield* apply(empty, nut, 'nut');
    const [product] = created.state.products;
    expect(product).toBeDefined();
    const text = product === undefined ? '' : productSearchText(product);
    expect(text).toContain('hexagon nuts din 934 a2');
    expect(text).toContain('matice sestihranne');
    expect(text).toContain('m6 (sk)');
  }),
);

/** A storefront order of both nut variants at their net unit prices (net first), placed in `locale`. */
const nutOrder = (locale: string, clientRequestId: string) => ({
  _tag: 'PlaceStorefrontOrder' as const,
  clientRequestId,
  contact: { email: 'orders@example.test', name: 'Example contact' },
  deliveryAddress: { city: 'Praha', postalCode: '11000', street: 'Example 1' },
  lines: [
    { expectedUnitPriceMinor: 100, productId: nutId, quantity: 1, variantId: 'symmy-catalog-nut-m6' },
    { expectedUnitPriceMinor: 200, productId: nutId, quantity: 1, variantId: 'symmy-catalog-nut-m8' },
  ],
  locale,
  shippingMethod: 'PPL' as const,
});

it.effect('an order line keeps the names the shopper saw in their language, Czech where there is none', () =>
  Effect.gen(function* orderNames() {
    const created = yield* apply(empty, nut, 'nut');
    const english = yield* apply(created.state, nutOrder('en', 'english-order-1'), 'english-order');
    expect(english.storefrontOrder?.outcome).toBe('PLACED');
    expect(english.state.orders[0]?.lines.map(({ productName, variantName }) => [productName, variantName])).toEqual([
      ['Hexagon nuts DIN 934 A2', 'M6'],
      ['Hexagon nuts DIN 934 A2', 'M8'],
    ]);
    const slovak = yield* apply(english.state, nutOrder('sk', 'slovak-order-1'), 'slovak-order');
    expect(slovak.state.orders[1]?.lines.map(({ productName, variantName }) => [productName, variantName])).toEqual([
      ['Matice šestihranné DIN 934 A2', 'M6 (SK)'],
      ['Matice šestihranné DIN 934 A2', 'M8'],
    ]);
  }),
);

it.effect('a category carries its names per language with slugs unique across every language', () =>
  Effect.gen(function* categoryNames() {
    const screws = yield* apply(
      empty,
      {
        _tag: 'CreateCategory',
        id: 'screws',
        localized: { en: { name: 'Screws' }, sk: { name: 'Skrutky' } },
        name: 'Šrouby',
        parentId: null,
        slug: 'srouby',
      },
      'screws',
    );
    expect(screws.state.categories?.[0]?.localized).toEqual({
      en: { name: 'Screws', slug: 'screws' },
      sk: { name: 'Skrutky', slug: 'skrutky' },
    });
    const taken = yield* Effect.result(
      apply(
        screws.state,
        { _tag: 'CreateCategory', id: 'nuts', name: 'Matice', parentId: null, slug: 'screws' },
        'nuts-taken',
      ),
    );
    expect(Result.isFailure(taken)).toBe(true);
    const nuts = yield* apply(
      screws.state,
      {
        _tag: 'CreateCategory',
        id: 'nuts',
        localized: { en: { name: 'Screws' } },
        name: 'Matice',
        parentId: null,
        slug: 'matice',
      },
      'nuts',
    );
    expect(nuts.state.categories?.find(({ id }) => id === 'nuts')?.localized?.en?.slug).toBe('screws-2');
    const renamed = yield* apply(
      nuts.state,
      { _tag: 'UpdateCategory', id: 'nuts', patch: { localized: { en: { name: 'Nuts', slug: 'nuts' } } } },
      'nuts-renamed',
    );
    const category = renamed.state.categories?.find(({ id }) => id === 'nuts');
    expect(category?.localized).toEqual({ en: { name: 'Nuts', slug: 'nuts' } });
    expect(category?.history?.at(-1)?.fields).toEqual(['Název v dalších jazycích']);
  }),
);
