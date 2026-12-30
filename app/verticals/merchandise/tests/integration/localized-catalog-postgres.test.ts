// Names and slugs in the other shop languages, stored and read back through PostgreSQL: the storefront finds a product
// or category by its slug in any language and a product by its name in any language.
import { randomUUID } from 'node:crypto';

import { and, eq } from 'drizzle-orm';
import { Effect, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { StorefrontCatalogQuerySchema } from '@app/merchandise-storefront-contracts/storefront-records';
import { makeTestDatabase } from '../../../../packages/core-runtime/tests/support/database.ts';
import { products as productTable } from '../../src/database/schema.ts';
import { catalogMarketScope, NO_CATALOG_MARKET } from '../../src/services/market-store.ts';
import type { CatalogMarketScope } from '../../src/services/market-store.ts';
import { categoryTree, storefrontProducts } from '../../src/services/merchandise-queries.ts';
import { loadWorkingSet, loadHead, whereScope } from '../../src/services/merchandise-store.ts';
import { workingSetRequestOf } from '../../src/services/persistence.service.ts';
import { ApplyCreateCategoryCommandSchema } from '../../shared/actions/apply-command.ts';
import type { MerchandiseFixture } from './support/merchandise-database.ts';
import { catalogInput, decodeState, withMerchandise } from './support/merchandise-database.ts';

const [screws, metric] = catalogInput.categories;
const [screw, ...otherProducts] = catalogInput.products;
const localizedState = decodeState({
  ...catalogInput,
  categories: [
    {
      ...screws,
      formerSlugs: { en: ['bolts'] },
      localized: { en: { name: 'Screws', slug: 'screws' }, sk: { name: 'Skrutky', slug: 'skrutky' } },
    },
    metric,
  ],
  products: [
    {
      ...screw,
      formerSlugs: { en: ['galvanized-screw'], sk: ['skrutka-zinkovana'] },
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

it.live('looks a slug up as the indexed Czech one before it reads the documents of every product', () =>
  Effect.gen(function* slugStatements() {
    const statements: string[] = [];
    const db = yield* makeTestDatabase((text) =>
      Effect.sync(() => {
        statements.push(text);
        return [];
      }),
    );
    const scope = { legalEntityId: randomUUID(), tenantId: randomUUID() };
    yield* storefrontProducts(db, scope, { query: { slug: 'neznama-adresa' } }).pipe(Effect.flip);
    expect(statements.map((text) => text.includes('jsonb_path_exists'))).toEqual([false, true]);
  }),
);

const setProduct = ({ db, scope }: MerchandiseFixture, id: string, values: Partial<typeof productTable.$inferInsert>) =>
  db
    .update(productTable)
    .set(values)
    .where(and(whereScope(productTable, scope), eq(productTable.id, id)));

/** What the Czech, a translated and a former slug of p1 open. */
const screwBySlug = (fixture: MerchandiseFixture, market: CatalogMarketScope = NO_CATALOG_MARKET) =>
  Effect.forEach(
    ['sroub-zinkovany', 'zinc-plated-screw', 'galvanized-screw'],
    (slug) => storefrontProducts(fixture.db, fixture.scope, { market, query: { slug } }),
    { concurrency: 1 },
  ).pipe(Effect.map((pages) => pages.map((found) => found.products.map(({ id }) => id))));

it.live('a product the storefront hides answers to none of its Czech, translated and former slugs', () =>
  withMerchandise(localizedState, (fixture) =>
    Effect.gen(function* hiddenProduct() {
      const visible = { active: true, archived: false, published: true };
      expect(yield* screwBySlug(fixture)).toEqual([['p1'], ['p1'], ['p1']]);
      for (const hidden of [{ active: false }, { archived: true }, { published: false }]) {
        yield* setProduct(fixture, 'p1', { ...visible, ...hidden });
        expect(yield* screwBySlug(fixture)).toEqual([[], [], []]);
      }
      yield* setProduct(fixture, 'p1', visible);
      // A market the company does not have offers nothing.
      expect(yield* screwBySlug(fixture, catalogMarketScope(fixture.scope, Option.none()))).toEqual([[], [], []]);
      const otherCompany = { ...fixture, scope: { ...fixture.scope, legalEntityId: randomUUID() } };
      expect(yield* screwBySlug(otherCompany)).toEqual([[], [], []]);
      expect(yield* screwBySlug(fixture)).toEqual([['p1'], ['p1'], ['p1']]);
    }),
  ),
);

it.live('a slug two old products share opens the visible one holding it as its Czech slug', () => {
  // Writes refuse such a duplicate; p1 comes first in list order and had p3's slug in English before.
  const state = decodeState({
    ...catalogInput,
    products: catalogInput.products.map((product) => {
      if (product.id === 'p1') {
        return { ...product, formerSlugs: { en: ['matice'] } };
      }
      return product.id === 'p3' ? { ...product, slug: 'matice' } : product;
    }),
  });
  return withMerchandise(state, (fixture) =>
    Effect.gen(function* sharedSlug() {
      expect(yield* ids(fixture, { slug: 'matice' })).toEqual(['p3']);
      yield* setProduct(fixture, 'p3', { published: false });
      expect(yield* ids(fixture, { slug: 'matice' })).toEqual(['p1']);
    }),
  );
});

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
      const command = yield* Schema.decodeUnknownEffect(ApplyCreateCategoryCommandSchema)({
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

it.live('a former slug still finds its product or category, so its old URL moves to the current one', () =>
  withMerchandise(localizedState, (fixture) =>
    Effect.gen(function* formerSlugs() {
      // The storefront opens the page by the old slug and redirects (308) to the slug the language shows now.
      expect(yield* ids(fixture, { slug: 'galvanized-screw' })).toEqual(['p1']);
      expect(yield* ids(fixture, { slug: 'skrutka-zinkovana' })).toEqual(['p1']);
      const [product] = (yield* page(fixture, { fields: 'full', slug: 'galvanized-screw' })).products;
      expect(product?.localized?.en?.slug).toBe('zinc-plated-screw');
      // Storefront reads carry no former slugs; the owner resolves them.
      expect(product === undefined ? true : 'formerSlugs' in product).toBe(false);
      expect(yield* ids(fixture, { categorySlug: 'bolts' })).toEqual(['p1', 'p3']);
      const tree = yield* categoryTree(fixture.db, fixture.scope, {
        activeSlug: 'bolts',
        contentOnly: true,
        storefront: true,
      });
      expect(tree.find(({ id }) => id === 'r')?.longDescription).toBe('Dlouhý popis kořene');
      // A write naming a slug another record once had loads that record too, so the slug is not given away.
      const command = yield* Schema.decodeUnknownEffect(ApplyCreateCategoryCommandSchema)({
        _tag: 'CreateCategory',
        id: 'n',
        localized: { en: { name: 'Bolts' } },
        name: 'Svorníky',
        parentId: null,
        slug: 'svorniky',
      });
      const head = yield* loadHead(fixture.db, fixture.scope);
      expect(head).toBeDefined();
      if (head !== undefined) {
        const working = yield* loadWorkingSet(fixture.db, fixture.scope, head, workingSetRequestOf(command, 'n'));
        expect(working.state.categories?.find(({ id }) => id === 'r')?.formerSlugs).toEqual({ en: ['bolts'] });
      }
    }),
  ),
);
