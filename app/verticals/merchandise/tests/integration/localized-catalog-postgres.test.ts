// Names and slugs in the other shop languages, stored and read back through PostgreSQL: the storefront finds a product
// or category by its slug in any language and a product by its name in any language.
import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { StorefrontCatalogQuerySchema } from '@app/merchandise-storefront-contracts/storefront-records';
import { categoryTree, storefrontProducts } from '../../src/services/merchandise-queries.ts';
import { loadWorkingSet, loadHead } from '../../src/services/merchandise-store.ts';
import { workingSetRequestOf } from '../../src/services/persistence.service.ts';
import { ApplyCreateCategoryCommandSchema } from '../../shared/actions/apply-command.ts';
import type { MerchandiseFixture } from './support/merchandise-database.ts';
import { catalogInput, decodeState, withMerchandise } from './support/merchandise-database.ts';

const [screws, metric] = catalogInput.categories;
const [screw, ...otherProducts] = catalogInput.products;
const localizedState = decodeState({
  ...catalogInput,
  categories: [
    { ...screws, localized: { en: { name: 'Screws', slug: 'screws' }, sk: { name: 'Skrutky', slug: 'skrutky' } } },
    metric,
  ],
  products: [
    {
      ...screw,
      localized: { en: { name: 'Zinc plated screw', slug: 'zinc-plated-screw' } },
      slug: 'sroub-zinkovany',
      variants: [
        {
          attributes: '',
          id: 'v1',
          localized: { en: { name: 'M8 x 20 (EN)' } },
          name: 'M8 × 20',
          priceMinor: 100,
          sku: 'P1-M8',
        },
      ],
    },
    ...otherProducts,
  ],
});

const page = ({ db, scope }: MerchandiseFixture, query: typeof StorefrontCatalogQuerySchema.Encoded) =>
  storefrontProducts(db, scope, { query: Schema.decodeSync(StorefrontCatalogQuerySchema)(query) });
const ids = (fixture: MerchandiseFixture, query: typeof StorefrontCatalogQuerySchema.Encoded) =>
  page(fixture, { fields: 'card', ...query }).pipe(Effect.map(({ products }) => products.map(({ id }) => id)));

it.live('finds a product by its slug in any language and returns its names per language', () =>
  withMerchandise(localizedState, (fixture) =>
    Effect.gen(function* productSlugs() {
      expect(yield* ids(fixture, { slug: 'zinc-plated-screw' })).toEqual(['p1']);
      expect(yield* ids(fixture, { slug: 'sroub-zinkovany' })).toEqual(['p1']);
      expect(yield* ids(fixture, { slug: 'skrutka' })).toEqual([]);
      const full = yield* page(fixture, { fields: 'full', slug: 'zinc-plated-screw' });
      const [product] = full.products;
      expect(product?.localized).toEqual({ en: { name: 'Zinc plated screw', slug: 'zinc-plated-screw' } });
      expect(product?.variantRecords?.map((variant) => variant.localized)).toEqual([{ en: { name: 'M8 x 20 (EN)' } }]);
      const card = yield* page(fixture, { fields: 'card', productIds: ['p1'] });
      expect(card.products[0]?.storefrontVariantPreview?.variants).toEqual([
        { id: 'v1', localized: { en: { name: 'M8 x 20 (EN)' } }, name: 'M8 × 20' },
      ]);
    }),
  ),
);

it.live('searches the names of every language', () =>
  withMerchandise(localizedState, (fixture) =>
    Effect.gen(function* localizedSearch() {
      expect(yield* ids(fixture, { q: 'zinc plated' })).toEqual(['p1']);
      expect(yield* ids(fixture, { q: 'sroub zinkovany' })).toEqual(['p1']);
    }),
  ),
);

it.live('lists and opens a category by its slug in any language', () =>
  withMerchandise(localizedState, (fixture) =>
    Effect.gen(function* categorySlugs() {
      expect(yield* ids(fixture, { categorySlug: 'screws' })).toEqual(['p1', 'p3']);
      expect(yield* ids(fixture, { categorySlug: 'skrutky' })).toEqual(['p1', 'p3']);
      expect(yield* ids(fixture, { categorySlug: 'srouby' })).toEqual(['p1', 'p3']);
      const tree = yield* categoryTree(fixture.db, fixture.scope, {
        activeSlug: 'screws',
        contentOnly: true,
        storefront: true,
      });
      const active = tree.find(({ id }) => id === 'r');
      expect(active?.localized?.en).toEqual({ name: 'Screws', slug: 'screws' });
      expect(active?.longDescription).toBe('Dlouhý popis kořene');
    }),
  ),
);

it.live('a new category loads every category answering to its slug in any language before it is created', () =>
  withMerchandise(localizedState, (fixture) =>
    Effect.gen(function* categoryCollision() {
      const command = Schema.decodeUnknownSync(ApplyCreateCategoryCommandSchema)({
        _tag: 'CreateCategory',
        id: 'n',
        localized: { en: { name: 'Screws' } },
        name: 'Matice',
        parentId: null,
        slug: 'skrutky',
      });
      const head = yield* loadHead(fixture.db, fixture.scope);
      expect(head).toBeDefined();
      if (head !== undefined) {
        const working = yield* loadWorkingSet(fixture.db, fixture.scope, head, workingSetRequestOf(command, 'n'));
        expect(working.state.categories?.map(({ id }) => id)).toContain('r');
      }
    }),
  ),
);
