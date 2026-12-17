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

it('English and Slovak names that are equal share one slug: the record never collides with itself', () => {
  expect(
    withLocalizedSlugs({ en: { name: 'Hexagon nuts' }, sk: { name: 'Hexagon nuts' } }, undefined, new Set(), 'matice'),
  ).toEqual({ en: { name: 'Hexagon nuts', slug: 'hexagon-nuts' }, sk: { name: 'Hexagon nuts', slug: 'hexagon-nuts' } });
});

it.effect('a changed or dropped language slug stays a former slug: it leads here and no other record gets it', () =>
  Effect.gen(function* slugHistory() {
    const created = yield* apply(empty, nut, 'nut');
    const renamed = yield* apply(
      created.state,
      {
        _tag: 'UpdateProduct',
        id: nutId,
        patch: {
          localized: {
            en: { name: 'Hexagon nuts DIN 934 A2', slug: 'hexagon-nuts-din-934-a2' },
            sk: { name: 'Matice', slug: 'matice-sk' },
          },
        },
      },
      'sk',
    );
    const moved = yield* apply(
      renamed.state,
      {
        _tag: 'UpdateProduct',
        id: nutId,
        patch: {
          localized: {
            en: { name: 'Hexagon nuts DIN 934 A2', slug: 'hexagon-nuts-din-934-a2' },
            sk: { name: 'Matice', slug: 'sesthranne-matice' },
          },
        },
      },
      'sk-moved',
    );
    expect(moved.state.products[0]?.formerSlugs).toEqual({ sk: ['matice-sk'] });
    const dropped = yield* apply(
      moved.state,
      {
        _tag: 'UpdateProduct',
        id: nutId,
        patch: { localized: { en: { name: 'Hexagon nuts DIN 934 A2', slug: 'hexagon-nuts-din-934-a2' } } },
      },
      'sk-dropped',
    );
    expect(dropped.state.products[0]?.formerSlugs).toEqual({ sk: ['matice-sk', 'sesthranne-matice'] });
    // Another product named like the freed slug gets the next free one, and naming it outright is refused.
    const other = yield* apply(
      dropped.state,
      {
        _tag: 'CreateProduct',
        active: true,
        category: 'Matice',
        localized: { sk: { name: 'Šesťhranné matice' } },
        lowStockThreshold: 0,
        name: 'Jiné matice',
        priceMinor: 100,
        sku: 'OTHER',
        taxClassificationCode: 'cz.vat.standard',
        unit: 'ks',
      },
      'other',
    );
    expect(other.state.products.find(({ id }) => id === 'other')?.localized?.sk?.slug).toBe('sesthranne-matice-2');
    const taken = yield* Effect.result(
      apply(other.state, { _tag: 'UpdateProduct', id: 'other', patch: { slug: 'matice-sk' } }, 'other-cs'),
    );
    expect(Result.isFailure(taken)).toBe(true);
    // The product showing its old slug again takes it back out of its history.
    const back = yield* apply(
      dropped.state,
      {
        _tag: 'UpdateProduct',
        id: nutId,
        patch: {
          localized: {
            en: { name: 'Hexagon nuts DIN 934 A2', slug: 'hexagon-nuts-din-934-a2' },
            sk: { name: 'Matice', slug: 'matice-sk' },
          },
        },
      },
      'sk-back',
    );
    expect(back.state.products[0]?.formerSlugs).toEqual({ sk: ['sesthranne-matice'] });
  }),
);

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
    expect(product?.sourceLocales).toEqual(['en']);
    // The ERP renames the languages it sends; the URL a language was published under stays.
    const renamed = {
      ...nut,
      localized: { en: { name: 'Hex nuts DIN 934 A2' } },
      variants: [{ ...nut.variants[0], localized: { en: { name: 'M6 hex' } } }, nut.variants[1]],
    };
    const updated = yield* apply(created.state, renamed, 'nut-renamed', later);
    expect(updated.sourceUpsert?.outcome).toBe('UPDATED');
    const [after] = updated.state.products;
    expect(after?.localized).toEqual({ en: { name: 'Hex nuts DIN 934 A2', slug: 'hexagon-nuts-din-934-a2' } });
    // A variant language the source leaves out (sk) keeps its stored label.
    expect(after?.variants?.[0]?.localized).toEqual({ en: { name: 'M6 hex' }, sk: { name: 'M6 (SK)' } });
  }),
);

it.effect('a source re-send without a language keeps its name and slug; only an explicit null clears it', () =>
  Effect.gen(function* sourceAbsentIsNotEmpty() {
    const created = yield* apply(empty, nut, 'nut');
    // Staff fill the Slovak name the ERP does not provide.
    const staffSlovak = yield* apply(
      created.state,
      {
        _tag: 'UpdateProduct',
        id: nutId,
        patch: {
          localized: {
            en: { name: 'Hexagon nuts DIN 934 A2', slug: 'hexagon-nuts-din-934-a2' },
            sk: { name: 'Šesťhranné matice' },
          },
        },
      },
      'staff-sk',
    );
    const named = {
      en: { name: 'Hexagon nuts DIN 934 A2', slug: 'hexagon-nuts-din-934-a2' },
      sk: { name: 'Šesťhranné matice', slug: 'sesthranne-matice' },
    };
    expect(staffSlovak.state.products[0]?.localized).toEqual(named);
    // Every payload Symmy sends today: no `localized` at all. Nothing is provided, so nothing changes.
    const { localized: _names, ...czechOnly } = nut;
    const resent = yield* apply(staffSlovak.state, czechOnly, 'nut-czech-only', later);
    expect(resent.sourceUpsert?.outcome).toBe('UNCHANGED');
    expect(resent.state.products[0]?.localized).toEqual(named);
    expect(resent.state.products[0]?.variants?.[0]?.localized).toEqual({ en: { name: 'M6' }, sk: { name: 'M6 (SK)' } });
    // An empty set of languages provides none either.
    const emptyNames = yield* apply(staffSlovak.state, { ...nut, localized: {} }, 'nut-empty', later);
    expect(emptyNames.state.products[0]?.localized).toEqual(named);
    // Sending only the Slovak name: the ERP now owns Slovak too, English stays.
    const slovakOnly = yield* apply(
      staffSlovak.state,
      { ...nut, localized: { sk: { name: 'Matice šesťhranné' } } },
      'nut-sk',
      later,
    );
    const [slovak] = slovakOnly.state.products;
    expect(slovak?.localized).toEqual({
      en: { name: 'Hexagon nuts DIN 934 A2', slug: 'hexagon-nuts-din-934-a2' },
      sk: { name: 'Matice šesťhranné', slug: 'sesthranne-matice' },
    });
    expect(slovak?.sourceLocales).toEqual(['en', 'sk']);
    // An explicit null clears the language; its old slug still leads to the product (former slugs).
    const cleared = yield* apply(slovakOnly.state, { ...nut, localized: { en: null } }, 'nut-clear-en', later);
    const [clearedProduct] = cleared.state.products;
    expect(clearedProduct?.localized).toEqual({ sk: { name: 'Matice šesťhranné', slug: 'sesthranne-matice' } });
    expect(clearedProduct?.sourceLocales).toEqual(['sk']);
    expect(clearedProduct?.formerSlugs).toEqual({ en: ['hexagon-nuts-din-934-a2'] });
  }),
);

it.effect('the editor refuses a staff change of a name the ERP owns and accepts the other languages', () =>
  Effect.gen(function* sourceOwnedEditor() {
    const created = yield* apply(empty, nut, 'nut');
    const english = yield* Effect.result(
      apply(
        created.state,
        { _tag: 'UpdateProduct', id: nutId, patch: { localized: { en: { name: 'Nuts' } } } },
        'staff-en',
      ),
    );
    expect(Result.isFailure(english)).toBe(true);
    // Dropping the ERP's language is a change of it too.
    const dropped = yield* Effect.result(
      apply(
        created.state,
        { _tag: 'UpdateProduct', id: nutId, patch: { localized: { sk: { name: 'Matice' } } } },
        'staff-drop-en',
      ),
    );
    expect(Result.isFailure(dropped)).toBe(true);
    const slovak = yield* apply(
      created.state,
      {
        _tag: 'UpdateProduct',
        id: nutId,
        patch: { localized: { en: { name: 'Hexagon nuts DIN 934 A2' }, sk: { name: 'Matice' } } },
      },
      'staff-sk',
    );
    expect(slovak.state.products[0]?.localized?.sk).toEqual({ name: 'Matice', slug: 'matice' });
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
