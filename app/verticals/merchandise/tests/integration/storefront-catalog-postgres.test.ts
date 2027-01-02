// Storefront reads (merchandise-queries.ts) against PostgreSQL: the catalog is written with `replaceSnapshot` into
// a fresh company scope, then the bounded SQL reads are asserted.
import { randomUUID } from 'node:crypto';

import { findPostgresFailure, loadDatabaseConnectionPair } from '@app/core-runtime';
import { and, eq, sql } from 'drizzle-orm';
import { Array as EffectArray, ConfigProvider, DateTime, Effect, Option, Predicate, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  makeTestDatabase,
  makeTestDatabaseFromClient,
  makeTestPgClient,
} from '../../../../packages/core-runtime/tests/support/database.ts';

import {
  ManageCatalogPayloadSchema,
  MerchandiseCommandSchema,
  MerchandiseNotFound,
  MerchandiseRevisionConflict,
  merchandiseMarketCommandSchemas,
} from '../../shared/actions/apply-command.ts';
import { PlaceStorefrontOrderPayloadSchema } from '@app/merchandise-storefront-contracts/storefront-order';
import type { MerchandiseState } from '../../shared/apis/records.ts';
import { RecordsViewSchema } from '../../shared/apis/records.ts';
import { StorefrontCatalogQuerySchema } from '@app/merchandise-storefront-contracts/storefront-records';
import { MarketIdSchema, marketGrossMinor, marketNetMinor } from '@app/merchandise-storefront-contracts/market-offers';

import {
  categoryTree,
  companyOrderTotals,
  companyProductTotals,
  orderPage,
  ordersByClientRequest,
  productCategoryCounts,
  productMovements,
  staffProducts,
  storefrontOrderStatus,
  storefrontCustomerOrders,
  storefrontListedProducts,
  storefrontProducts,
} from '../../src/services/merchandise-queries.ts';
import {
  catalogHeads,
  categories as categoryTable,
  marketSettings,
  merchandiseRelations,
  priceTiers,
  productVariants,
  products,
} from '../../src/database/schema.ts';
import { resetToAkrosBaseline } from '../../src/services/akros-demo-reset.ts';
import { buildAkrosEncoded } from '../../scripts/akros-catalog.mts';
import { applyMarketCommand } from '../../src/services/market-commands.ts';
import {
  NO_CATALOG_MARKET,
  catalogMarketScope,
  listMarkets,
  loadMarket,
  loadOrderMarketContext,
  marketExceptionPage,
  productMarketRows,
  writeMarketSettings,
} from '../../src/services/market-store.ts';
import {
  loadHead,
  loadOrderLines,
  loadWorkingSet,
  persistChange,
  replaceSnapshot,
  whereScope,
} from '../../src/services/merchandise-store.ts';
import type { MerchandiseDb, StoreScope } from '../../src/services/merchandise-store.ts';
import { evolveMerchandiseState, workingSetRequestOf } from '../../src/services/persistence.service.ts';
import type { MerchandiseFixture } from './support/merchandise-database.ts';
import {
  catalogInput,
  catalogState,
  decodeState,
  encodeState,
  withMerchandise,
} from './support/merchandise-database.ts';
import { TEST_PRICING, TEST_RATES, TEST_TAX } from '../support/tax-fixtures.ts';

type RecordsViewInput = typeof RecordsViewSchema.Encoded;
type StorefrontCatalogQueryInput = typeof StorefrontCatalogQuerySchema.Encoded;

type StaffProductPage = Effect.Success<ReturnType<typeof staffProducts>>;
type OrderPage = Effect.Success<ReturnType<typeof orderPage>>;
type StorefrontProductPage = Effect.Success<ReturnType<typeof storefrontProducts>>;
const staffProductIds = (page: Pick<StaffProductPage, 'products'>) => page.products.map((product) => product.id);
const staffProductPageSummary = (page: Pick<StaffProductPage, 'products' | 'total'>) => [
  page.total,
  staffProductIds(page),
];
const orderPageSummary = (page: OrderPage) => [page.total, page.orders.map((order) => order.id)];
const orderIdsFor = (fixture: Pick<MerchandiseFixture, 'db' | 'scope'>) => (view: RecordsViewInput) =>
  orderPage(fixture.db, fixture.scope, Schema.decodeSync(RecordsViewSchema)(view)).pipe(Effect.map(orderPageSummary));
const firstVariantSummary = (page: StorefrontProductPage) => page.products[0]?.variantSummary;

const catalogPage = ({ db, scope }: MerchandiseFixture, query: StorefrontCatalogQueryInput) =>
  storefrontProducts(db, scope, { query: Schema.decodeSync(StorefrontCatalogQuerySchema)(query) });

const catalogVariantSummary = (target: MerchandiseFixture) =>
  catalogPage(target, { fields: 'card', productIds: ['p1'] }).pipe(Effect.map(firstVariantSummary));

/** Listing ids (cards: a full page holds at most the requested size). */
const idsOf = (fixture: MerchandiseFixture, query: StorefrontCatalogQueryInput) =>
  catalogPage(fixture, { fields: 'card', ...query }).pipe(Effect.map(staffProductIds));

const onCatalog = <A, E>(run: (fixture: MerchandiseFixture) => Effect.Effect<A, E>) =>
  withMerchandise(catalogState, run);

/** Exercise the same head lock, state evolution and revisioned write as ManageCatalog. */
const configureListing = (fixture: MerchandiseFixture, storefrontAppId: string, mainSourceProductsOnly: boolean) =>
  fixture.db.transaction((transaction) =>
    Effect.gen(function* configureStorefrontListing() {
      const { command } = yield* Schema.decodeUnknownEffect(ManageCatalogPayloadSchema)({
        command: {
          _tag: 'ConfigureStorefrontCatalog',
          mainSourceProductsOnly,
          storefrontAppId,
        },
        expectedRevision: fixture.revision,
      });
      const head = yield* loadHead(transaction, fixture.scope, { lock: true });
      if (head === undefined) {
        return yield* Effect.die('The listing fixture must have a catalog head');
      }
      const working = yield* loadWorkingSet(transaction, fixture.scope, head, workingSetRequestOf(command, 'settings'));
      const change = yield* evolveMerchandiseState(working.state, command, {
        actor: { principalId: '20000000-0000-4000-8000-000000000002', tenantId: fixture.scope.tenantId },
        now: DateTime.makeUnsafe(EffectArray.getUnsafe(catalogInput.products, 0).updatedAt),
        resourceId: 'settings',
        tax: TEST_TAX,
      });
      return yield* persistChange(
        transaction,
        fixture.scope,
        working,
        change.state,
        DateTime.makeUnsafe(EffectArray.getUnsafe(catalogInput.products, 0).updatedAt),
        TEST_RATES,
        {},
      );
    }),
  );

const profile = {
  cuttingNetMinorPerCut: 3000,
  enabled: true,
  freeCutsPerBar: 1,
  kerfMm: 0,
  minimumLengthMm: 1000,
  productionLengthMm: 6000,
  stepMm: 1000,
} as const;

const placeProfileOrder = ({ db, scope }: MerchandiseFixture, now: DateTime.Utc, requestId: string, pilot: boolean) =>
  db.transaction((transaction) =>
    Effect.gen(function* placePilotOrderTransaction() {
      const line = {
        cut: { cutLengthMm: 2000, pieceCount: 3 },
        expectedCutGrossMinor: 3630,
        expectedUnitPriceMinor: pilot ? 10_000 : 3888,
        productId: 'p1',
        quantity: 6,
        variantId: 'v1',
      };
      const command = yield* Schema.decodeUnknownEffect(PlaceStorefrontOrderPayloadSchema.fields.command)({
        _tag: 'PlaceStorefrontOrder',
        clientRequestId: requestId,
        contact: { email: 'preview@example.invalid', name: 'Preview Buyer' },
        deliveryAddress: { city: 'Brno', postalCode: '60200', street: 'Test 1' },
        lines: [pilot ? line : { ...line, expectedCutMaterialNetMinor: 23_328, expectedCutProfile: profile }],
        shippingMethod: 'OSOBNI_ODBER',
      });
      const head = yield* Effect.fromNullishOr(yield* loadHead(transaction, scope, { lock: true }));
      const working = yield* loadWorkingSet(transaction, scope, head, workingSetRequestOf(command, requestId));
      const change = yield* evolveMerchandiseState(working.state, command, {
        actor: { principalId: '20000000-0000-4000-8000-000000000002', tenantId: scope.tenantId },
        cutPilotEnabled: pilot,
        cutToLengthEnabled: !pilot,
        now,
        resourceId: requestId,
        tax: TEST_TAX,
      });
      if (change.state !== working.state) {
        yield* persistChange(transaction, scope, working, change.state, now, TEST_RATES, {});
      }
      return change.storefrontOrder;
    }),
  );

it.live.each([true, false])('writes one cut order and one whole-bar debit under contention (pilot: %s)', (pilot) => {
  const base = EffectArray.getUnsafe(catalogInput.products, 0);
  const at = base.updatedAt;
  const variant = {
    active: true,
    attributes: '',
    id: 'v1',
    minimumQuantity: 1,
    name: 'Test 6 m',
    orderQuantityMode: 'MINIMUM_MULTIPLE',
    packageQuantity: 6,
    priceMinor: pilot ? 10_000 : 3888,
    sku: pilot ? 'AKROS-CUT-PILOT-6M' : '3trks021000006010',
    sourceUnit: 'm',
  };
  const initial = decodeState({
    ...catalogInput,
    homepageFeaturedProductIds: [],
    movements: [
      {
        at,
        delta: pilot ? 6 : 12,
        id: 'receipt',
        productId: 'p1',
        reason: 'RECEIPT',
        variantId: 'v1',
      },
      ...(pilot
        ? []
        : [
            {
              at,
              delta: 0,
              id: 'counted-one-bar',
              productId: 'p1',
              reason: 'ADJUSTMENT',
              variantId: 'v1',
              wholeBarCount: 1,
              wholeBarLengthMm: 6000,
            },
          ]),
    ],
    orders: [],
    products: [
      {
        ...base,
        currentPriceMinor: pilot ? 10_000 : 3888,
        unit: 'm',
        variants: [pilot ? variant : { ...variant, cutting: profile }],
      },
    ],
  });
  return withMerchandise(initial, (fixture) =>
    Effect.gen(function* verifyPilotOrder() {
      const { db, scope } = fixture;
      const place = (requestId: string) => placeProfileOrder(fixture, DateTime.makeUnsafe(at), requestId, pilot);
      const results = yield* Effect.all([place('cut-test-first'), place('cut-test-second')], { concurrency: 2 });
      expect(results.map((order) => order?.outcome)).toEqual(expect.arrayContaining(['PLACED', 'REJECTED']));
      const order = yield* Effect.fromNullishOr(results.find((result) => result?.outcome === 'PLACED'));
      const orderId = yield* Effect.fromNullishOr(order.orderId);
      expect(order.totalMinor).toBe(pilot ? 76_230 : 31_857);
      expect(yield* loadOrderLines(db, scope, orderId)).toMatchObject([
        {
          cut: { bars: 1, billableCutCount: 1, cutCount: 2, cutLengthMm: 2000, cuttingGrossMinor: 3630, pieceCount: 3 },
          quantity: 6,
        },
      ]);
      const replay = yield* place(orderId);
      expect(replay).toMatchObject({ orderId, outcome: 'REPLAYED' });
      const ledger = yield* productMovements(db, scope, 'p1');
      expect(ledger.movements).toHaveLength(pilot ? 2 : 3);
      const debit = { balanceAfter: pilot ? 0 : 6, delta: -6 };
      expect(ledger.movements).toEqual(
        expect.arrayContaining([
          expect.objectContaining(pilot ? debit : { ...debit, wholeBarCount: 0 }),
          expect.objectContaining({ balanceAfter: pilot ? 6 : 12, delta: pilot ? 6 : 12 }),
        ]),
      );
    }),
  );
});

it.live('lists only main source products where the storefront policy says so and keeps direct reads', () => {
  const [base] = catalogInput.products;
  const state = decodeState({
    ...catalogInput,
    movements: [],
    orders: [],
    products: [
      {
        ...base,
        id: 'orphan',
        name: 'A orphan',
        sku: 'ORPHAN',
        slug: 'orphan',
        sourceBaseProduct: false,
        variants: [],
      },
      { ...base, id: 'main', name: 'B main', sku: 'MAIN', slug: 'main', sourceBaseProduct: true, variants: [] },
      { ...base, id: 'legacy', name: 'C legacy', sku: 'LEGACY', slug: 'legacy', variants: [] },
    ],
  });
  const akros = { sort: 'name' as const, storefrontAppId: 'akros-storefront' };
  const sroubshop = { sort: 'name' as const, storefrontAppId: 'sroubshop-storefront' };
  const n1 = { sort: 'name' as const, storefrontAppId: 'n1-storefront' };
  return withMerchandise(state, (fixture) =>
    Effect.gen(function* listingSourceIdentity() {
      const unfiltered = yield* catalogPage(fixture, { fields: 'card', page: 1, pageSize: 1, sort: 'name' });
      expect([unfiltered.total, staffProductIds(unfiltered)]).toEqual([3, ['orphan']]);
      // The filter applies before count and pagination.
      const first = yield* catalogPage(fixture, { ...akros, fields: 'card', page: 1, pageSize: 1 });
      const second = yield* catalogPage(fixture, { ...akros, fields: 'card', page: 2, pageSize: 1 });
      expect([first.total, staffProductIds(first), second.total, staffProductIds(second)]).toEqual([
        2,
        ['main'],
        2,
        ['legacy'],
      ]);
      expect(yield* idsOf(fixture, { ...akros, categorySlug: 'srouby' })).toEqual(['main', 'legacy']);
      expect(yield* idsOf(fixture, { ...akros, q: 'orphan' })).toEqual([]);
      expect(yield* idsOf(fixture, { ...akros, slug: 'orphan' })).toEqual(['orphan']);
      const detail = yield* catalogPage(fixture, { ...akros, pageSize: 1, slug: 'orphan' });
      expect(detail.products).toEqual(
        (yield* catalogPage(fixture, { ...akros, pageSize: 2, slug: 'orphan' })).products,
      );
      expect(yield* idsOf(fixture, { ...akros, productIds: ['orphan'] })).toEqual(['orphan']);
      expect(yield* idsOf(fixture, sroubshop)).toEqual(['main', 'legacy']);
      expect(yield* idsOf(fixture, n1)).toHaveLength(3);
      const staff = yield* staffProducts(
        fixture.db,
        fixture.scope,
        yield* Schema.decodeEffect(RecordsViewSchema)({}),
        false,
      );
      expect(staff.total).toBe(3);
      // Saved choices are isolated per shop.
      yield* configureListing(fixture, 'akros-storefront', false);
      const all = yield* catalogPage(fixture, { ...akros, fields: 'card', page: 3, pageSize: 1 });
      expect([all.total, staffProductIds(all)]).toEqual([3, ['legacy']]);
      yield* configureListing(fixture, 'n1-storefront', true);
      expect(yield* idsOf(fixture, n1)).toEqual(['main', 'legacy']);
      expect(yield* idsOf(fixture, sroubshop)).toEqual(['main', 'legacy']);
      // A fresh import keeps staff choices.
      yield* fixture.db.transaction((transaction) => replaceSnapshot(transaction, fixture.scope, state, TEST_PRICING));
      expect((yield* loadHead(fixture.db, fixture.scope))?.storefrontCatalogSettings).toEqual({
        'akros-storefront': { mainSourceProductsOnly: false },
        'n1-storefront': { mainSourceProductsOnly: true },
      });
      expect(yield* idsOf(fixture, akros)).toHaveLength(3);
      yield* configureListing(fixture, 'akros-storefront', true);
      expect(yield* idsOf(fixture, akros)).toEqual(['main', 'legacy']);
      // Another company keeps the defaults.
      yield* withMerchandise(state, (other) =>
        Effect.gen(function* otherCompanyListing() {
          expect(yield* idsOf(other, akros)).toEqual(['main', 'legacy']);
          expect(yield* idsOf(other, n1)).toHaveLength(3);
        }),
      );
    }),
  );
});

const inCategory = (id: string) => ({ categoryId: id, categoryPathIds: [id] });

it.live('lists an orphan source variant, and its category in the menu, where no main product is sold', () => {
  const [base] = catalogInput.products;
  const [root] = catalogInput.categories;
  const product = { ...base, variants: [] };
  const state = decodeState({
    ...catalogInput,
    categories: [
      root,
      ...['alone', 'mixed', 'withdrawn'].map((id, index) => ({
        ...root,
        hasChildren: false,
        id,
        name: id,
        parentId: null,
        position: index + 10,
        slug: id,
      })),
    ],
    homepageFeaturedProductIds: [],
    movements: [],
    orders: [],
    products: [
      ...['alone', 'mixed', 'withdrawn'].map((id) => ({
        ...product,
        ...inCategory(id),
        id: `orphan-${id}`,
        name: `orphan ${id}`,
        sku: `ORPHAN-${id}`,
        slug: `orphan-${id}`,
        sourceBaseProduct: false,
      })),
      { ...product, ...inCategory('mixed'), id: 'main', name: 'main', sku: 'MAIN', slug: 'main' },
      {
        ...product,
        ...inCategory('withdrawn'),
        id: 'hidden-main',
        name: 'hidden main',
        published: false,
        sku: 'HIDDEN-MAIN',
        slug: 'hidden-main',
      },
    ],
  });
  const akros = { sort: 'name' as const, storefrontAppId: 'akros-storefront' };
  return withMerchandise(state, (fixture) =>
    Effect.gen(function* orphansWithoutMain() {
      expect(yield* idsOf(fixture, { ...akros, categorySlug: 'alone' })).toEqual(['orphan-alone']);
      expect(yield* idsOf(fixture, { ...akros, categorySlug: 'mixed' })).toEqual(['main']);
      expect(yield* idsOf(fixture, { ...akros, categorySlug: 'withdrawn' })).toEqual(['orphan-withdrawn']);
      const listing = yield* Schema.decodeEffect(StorefrontCatalogQuerySchema)(akros);
      const menu = yield* categoryTree(fixture.db, fixture.scope, {
        listed: storefrontListedProducts(fixture.scope, listing, NO_CATALOG_MARKET),
        storefront: true,
      });
      expect(menu.map(({ id }) => id).toSorted()).toEqual(['alone', 'mixed', 'withdrawn']);
    }),
  );
});

it.live('filters the real Akros Matice import while retaining standalone main products and unfiltered reads', () =>
  Effect.gen(function* importedAkrosListings() {
    const state = decodeState(yield* buildAkrosEncoded());
    expect(state.products).toHaveLength(1289);
    expect(state.products.filter((product) => product.sourceBaseProduct === true)).toHaveLength(1057);
    const visible = state.products.filter((product) => product.active && product.published !== false);
    const main = visible.filter((product) => product.sourceBaseProduct !== false);
    const matice = state.categories?.find((category) => category.slug === 'matice');
    expect(matice).toBeDefined();
    // The orphans no main product of their own category leads to; the other 157 stay out of the listings.
    const mainCategories = new Set(main.map((product) => product.categoryId));
    const alone = visible.filter(
      (product) => product.sourceBaseProduct === false && !mainCategories.has(product.categoryId),
    );
    expect(alone).toHaveLength(75);
    const listable = [...main, ...alone];
    const listableNuts = listable.filter(
      (product) => product.categoryPathIds?.some((id) => id === matice?.id) === true,
    );
    const single = main.find((product) => (product.variants?.length ?? 0) === 0);
    if (single === undefined) {
      return yield* Effect.die('The AKROS import must contain a product without variants');
    }
    const akros = { storefrontAppId: 'akros-storefront' };
    return yield* withMerchandise(state, (fixture) =>
      Effect.gen(function* realAkrosPostgresQueries() {
        const unfiltered = yield* catalogPage(fixture, { fields: 'card', pageSize: 1 });
        const filtered = yield* catalogPage(fixture, { ...akros, fields: 'card', pageSize: 1 });
        expect(unfiltered.total).toBe(visible.length);
        expect(filtered.total).toBe(listable.length);
        const originalNuts = yield* idsOf(fixture, { categorySlug: 'matice', pageSize: 250 });
        const listedNuts = yield* catalogPage(fixture, {
          ...akros,
          categorySlug: 'matice',
          fields: 'card',
          pageSize: 250,
        });
        expect(originalNuts).toContain('product-31935');
        expect(originalNuts).toHaveLength(101);
        expect(staffProductIds(listedNuts)).not.toContain('product-31935');
        // 84 main products and the one nut of AN 1021, which has no main product.
        expect(listedNuts.total).toBe(85);
        expect(new Set(staffProductIds(listedNuts))).toEqual(new Set(listableNuts.map((product) => product.id)));
        expect(yield* idsOf(fixture, { ...akros, productIds: ['product-31935'] })).toEqual(['product-31935']);
        expect(yield* idsOf(fixture, { ...akros, q: single.sku })).toContain(single.id);
      }),
    );
  }),
);

it.live('shows a variant that waits for its price in no listing, search, product read or feed walk', () => {
  const [base] = catalogInput.products;
  const unpriced = '30000000-0000-4000-8000-000000000001';
  const variants = [
    { attributes: '', catalogVariantId: unpriced, id: 'waits', name: 'Bezcenný', priceMinor: 100, sku: 'WAITS' },
    { attributes: '', id: 'sells', name: 'Prodejný', priceMinor: 200, sku: 'SELLS' },
  ];
  const priceHold = { catalogVariantIds: [unpriced], publish: true };
  const row = { ...base, priceHold, slug: 'partly', variants };
  const state = decodeState({
    ...catalogInput,
    movements: [],
    orders: [],
    products: [
      row,
      // None of its variants has a price: the import took the whole product off sale.
      { ...row, id: 'none', published: false, sku: 'NONE', slug: 'none', variants: [] },
    ],
  });
  return withMerchandise(state, (fixture) =>
    Effect.gen(function* unpricedHidden() {
      const cards = yield* catalogPage(fixture, { fields: 'card' });
      expect(staffProductIds(cards)).toEqual(['p1']);
      expect(firstVariantSummary(cards)).toMatchObject({ count: 1, minNetPriceMinor: Option.some(200) });
      expect(cards.products[0]?.storefrontVariantPreview?.variants.map(({ id }) => id)).toEqual(['sells']);
      expect(yield* idsOf(fixture, { categorySlug: 'metricke' })).toEqual(['p1']);
      expect(yield* idsOf(fixture, { q: 'WAITS' })).toEqual([]);
      expect(yield* idsOf(fixture, { q: 'SELLS' })).toEqual(['p1']);
      const detail = yield* catalogPage(fixture, { fields: 'full', slug: 'partly' });
      expect(detail.products[0]?.variantRecords?.flatMap(({ active, id }) => (active ? [id] : []))).toEqual(['sells']);
      expect((yield* catalogPage(fixture, { fields: 'full', slug: 'none' })).total).toBe(0);
    }),
  );
});

it.live('previews only the first three active sellable variant names without hydrating card variants', () => {
  const variants = [
    { active: false, attributes: '', id: 'hidden-size', name: 'Hidden size', priceMinor: 100 },
    { attributes: '', id: 'first', name: '8,5 - ML', priceMinor: 100 },
    { attributes: '', id: 'second', name: '6,5 - XS', priceMinor: 100 },
    { attributes: '', id: 'third', name: '7 - S', priceMinor: 100 },
    { attributes: '', id: 'fourth', name: '9 - L', priceMinor: 100 },
    { attributes: '', name: 'Descriptive option without a sellable identity' },
  ];
  const state = decodeState({
    ...catalogInput,
    movements: [],
    orders: [],
    products: [{ ...catalogInput.products[0], variants }],
  });
  return withMerchandise(state, (fixture) =>
    Effect.gen(function* cardVariantPreview() {
      const page = yield* catalogPage(fixture, { fields: 'card' });
      expect(page.products[0]?.storefrontVariantPreview).toEqual({
        total: 4,
        variants: [
          { id: 'first', name: '8,5 - ML' },
          { id: 'second', name: '6,5 - XS' },
          { id: 'third', name: '7 - S' },
        ],
      });
      expect(page.products[0]?.variantSummary?.count).toBe(4);
      expect(page.products[0]).not.toHaveProperty('variantRecords');
      expect(page.products[0]).not.toHaveProperty('variants');
      expect(page.products[0]).not.toHaveProperty('description');
      expect(page.products[0]?.availability).toBe('OUT_OF_STOCK');
      const staff = yield* staffProducts(
        fixture.db,
        fixture.scope,
        yield* Schema.decodeEffect(RecordsViewSchema)({ productId: 'p1', summary: true }),
        false,
      );
      expect(staff.products[0]).not.toHaveProperty('storefrontVariantPreview');
    }),
  );
});

it.live('reads a walk in pages of a larger variant budget than one product detail list', () => {
  const product = EffectArray.getUnsafe(catalogInput.products, 0);
  const state = decodeState({
    ...catalogInput,
    movements: [],
    orders: [],
    products: Array.from({ length: 3 }, (_, index) => ({
      ...product,
      id: `walk-${index}`,
      sku: `walk-${index}`,
      slug: `walk-${index}`,
      variants: Array.from({ length: 150 }, (_entry, position) => ({
        attributes: '',
        id: `walk-${index}-${position}`,
        name: `M8 × ${position}`,
        priceMinor: 100,
        sku: `walk-${index}-${position}`,
      })),
    })),
  });
  return withMerchandise(state, (fixture) =>
    Effect.gen(function* walkPaging() {
      const list = yield* catalogPage(fixture, { fields: 'full', pageSize: 250 });
      expect(list.products.map(({ id }) => id)).toEqual(['walk-0']);
      const walk = yield* catalogPage(fixture, { fields: 'full', offset: 0, pageSize: 250 });
      expect(walk.products.map(({ id }) => id)).toEqual(['walk-0', 'walk-1', 'walk-2']);
      expect(walk.products.flatMap(({ variantRecords }) => variantRecords ?? [])).toHaveLength(450);
      expect(walk.nextOffset).toBeUndefined();
    }),
  );
});

it.live('ends a walk page of long texts by its size and reads on from there', () => {
  const product = EffectArray.getUnsafe(catalogInput.products, 0);
  const state = decodeState({
    ...catalogInput,
    movements: [],
    orders: [],
    products: Array.from({ length: 4 }, (_, index) => ({
      ...product,
      id: `long-${index}`,
      sku: `long-${index}`,
      slug: `long-${index}`,
      variants: Array.from({ length: 200 }, (_entry, position) => ({
        attributes: 'ř'.repeat(1000),
        description: 'ž'.repeat(2000),
        id: `long-${index}-${position}`,
        name: `M8 × ${position}`,
        priceMinor: 100,
        sku: `long-${index}-${position}`,
      })),
    })),
  });
  return withMerchandise(state, (fixture) =>
    Effect.gen(function* longTextPaging() {
      const first = yield* catalogPage(fixture, { fields: 'full', offset: 0, pageSize: 250 });
      expect(first.products.map(({ id }) => id)).toEqual(['long-0', 'long-1']);
      expect(first.nextOffset).toBe(2);
      const rest = yield* catalogPage(fixture, { fields: 'full', offset: 2, pageSize: 250 });
      expect(rest.products.map(({ id }) => id)).toEqual(['long-2', 'long-3']);
      expect(rest.nextOffset).toBeUndefined();
    }),
  );
});

it.live('retains card24 pagination and the variant-budget full page while projecting empty variant previews', () => {
  const state = decodeState({
    ...catalogInput,
    movements: [],
    orders: [],
    products: Array.from({ length: 25 }, (_, index) => ({
      ...catalogInput.products[0],
      id: `preview-${index}`,
      sku: `preview-${index}`,
      slug: `preview-${index}`,
      variants: [],
    })),
  });
  return withMerchandise(state, (fixture) =>
    Effect.gen(function* cardPreviewPaging() {
      const first = yield* catalogPage(fixture, { fields: 'card', pageSize: 24 });
      const second = yield* catalogPage(fixture, { fields: 'card', page: 2, pageSize: 24 });
      const full = yield* catalogPage(fixture, { fields: 'full', pageSize: 24 });
      expect(first.total).toBe(25);
      expect(first.pageSize).toBe(24);
      expect(first.products).toHaveLength(24);
      expect(second.products).toHaveLength(1);
      expect(new Set([...first.products, ...second.products].map((product) => product.id)).size).toBe(25);
      expect(first.products.every((product) => product.storefrontVariantPreview?.total === 0)).toBe(true);
      expect(first.products[0]?.storefrontVariantPreview?.variants).toEqual([]);
      expect(full.pageSize).toBe(24);
      expect(full.products).toHaveLength(24);
      expect(full.nextOffset).toBe(24);
      const rest = yield* catalogPage(fixture, { fields: 'full', offset: 24, pageSize: 24 });
      expect(rest.products).toHaveLength(1);
      expect(rest.nextOffset).toBeUndefined();
      // A later page hydrates its own rows only, and a page past the end still answers the total and the head.
      expect(rest.products).toEqual(
        (yield* catalogPage(fixture, { fields: 'full', productIds: ['preview-24'] })).products,
      );
      const past = yield* catalogPage(fixture, { fields: 'card', page: 3, pageSize: 24, sort: 'price-desc' });
      expect([past.total, past.products, past.head.revision]).toEqual([25, [], first.head.revision]);
    }),
  );
});

it.live('hides unpublished products and returns the storefront category tree without history', () =>
  onCatalog((fixture) =>
    Effect.gen(function* catalogReadCase1() {
      const page = yield* catalogPage(fixture, { fields: 'card' });
      expect(page.total).toBe(3);
      expect(page.products.map((product) => product.id)).toEqual(['p1', 'p2', 'p3']);
      const tree = yield* categoryTree(fixture.db, fixture.scope, { storefront: true });
      expect(tree.map((category) => category.id)).toEqual(['r', 'c']);
      expect(tree.every((category) => !('history' in category))).toBe(true);
    }),
  ),
);

it.live('filters by category slug including descendants through categoryPathIds', () =>
  onCatalog((fixture) =>
    Effect.gen(function* catalogReadCase2() {
      expect(yield* idsOf(fixture, { categorySlug: 'srouby' })).toEqual(['p1', 'p3']);
      expect(yield* idsOf(fixture, { categorySlug: 'metricke' })).toEqual(['p1']);
      expect((yield* catalogPage(fixture, { categorySlug: 'neexistuje' })).total).toBe(0);
    }),
  ),
);

it.live('resolves a storefront category slug within the product statement without a lookup round trip', () =>
  Effect.gen(function* categoryProductRoundTrips() {
    const statements: { readonly parameters: readonly unknown[] }[] = [];
    const db = yield* makeTestDatabase((_text, parameters) =>
      Effect.sync(() => {
        statements.push({ parameters });
        return [];
      }),
    );
    const scope = {
      legalEntityId: '00000000-0000-4000-8000-000000000001',
      tenantId: '00000000-0000-4000-8000-000000000002',
    };
    const failure = yield* storefrontProducts(db, scope, {
      query: { categorySlug: 'missing-category', fields: 'card' },
    }).pipe(Effect.flip);
    expect(failure.reason).toBeTruthy();
    expect(statements).toHaveLength(1);
    expect(statements[0]?.parameters).toContain('missing-category');
    expect(statements[0]?.parameters).toContain(scope.tenantId);
    expect(statements[0]?.parameters).toContain(scope.legalEntityId);
  }),
);

it.live('resolves the active category slug within the tree statement without a lookup round trip', () =>
  Effect.gen(function* categoryTreeRoundTrips() {
    const statements: { readonly parameters: readonly unknown[] }[] = [];
    const db = yield* makeTestDatabase((_text, parameters) =>
      Effect.sync(() => {
        statements.push({ parameters });
        return [];
      }),
    );
    const scope = {
      legalEntityId: '00000000-0000-4000-8000-000000000001',
      tenantId: '00000000-0000-4000-8000-000000000002',
    };
    expect(yield* categoryTree(db, scope, { activeSlug: 'missing-category', storefront: true })).toEqual([]);
    expect(statements).toHaveLength(1);
    expect(statements[0]?.parameters).toContain('missing-category');
    expect(statements[0]?.parameters).toContain(scope.tenantId);
    expect(statements[0]?.parameters).toContain(scope.legalEntityId);
  }),
);

const categoryContentRow = (id: string, parentId: string | null, published = true) => [
  `Description ${id}`,
  null,
  true,
  `Heading ${id}`,
  null,
  id,
  `Image ${id}`,
  `/images/${id}.jpg`,
  null,
  `Long ${id}`,
  id,
  parentId,
  0,
  published,
  `SEO description ${id}`,
  `SEO title ${id}`,
  id,
];

it.live('projects compact category content identically to the full tree and hides unpublished ancestors', () =>
  Effect.gen(function* compactCategoryContent() {
    const db = yield* makeTestDatabase(() =>
      Effect.succeed([
        categoryContentRow('root', null),
        categoryContentRow('active', 'root'),
        categoryContentRow('child', 'active'),
        categoryContentRow('other', 'root'),
        categoryContentRow('hidden', 'root', false),
        categoryContentRow('hidden-child', 'hidden'),
      ]),
    );
    const scope = {
      legalEntityId: '00000000-0000-4000-8000-000000000001',
      tenantId: '00000000-0000-4000-8000-000000000002',
    };
    const full = yield* categoryTree(db, scope, { activeSlug: 'active', storefront: true });
    const compact = yield* categoryTree(db, scope, { activeSlug: 'active', contentOnly: true, storefront: true });
    // The ancestors come along: the navigation has none of a branch without a listed product.
    expect(compact).toEqual(full.filter((node) => node.id !== 'other'));
    expect(compact.map((node) => node.id)).toEqual(['root', 'active', 'child']);
    expect(compact[1]).toMatchObject({
      description: 'Description active',
      heading: 'Heading active',
      longDescription: 'Long active',
      seoDescription: 'SEO description active',
      seoTitle: 'SEO title active',
    });
    expect(compact[2]).toMatchObject({ imageAlt: 'Image child', imageSrc: '/images/child.jpg' });
    expect(yield* categoryTree(db, scope, { activeSlug: 'hidden', contentOnly: true, storefront: true })).toEqual([]);
    expect(yield* categoryTree(db, scope, { activeSlug: 'missing', contentOnly: true, storefront: true })).toEqual([]);
  }),
);

const node = (id: string, parentId: string | null, published = true) => ({
  ...catalogInput.categories[0],
  id,
  parentId,
  published,
  slug: id,
});

it.live('rejects malformed complete graphs before replacing any published catalog rows', () =>
  withMerchandise(catalogState, (fixture) =>
    Effect.gen(function* rejectMalformedSnapshot() {
      const before = yield* fixture.db.select().from(categoryTable).where(whereScope(categoryTable, fixture.scope));
      for (const links of [
        [node('cycle-a', 'cycle-b'), node('cycle-b', 'cycle-a')],
        [node('orphan', 'missing-parent')],
        [node('duplicate', null), node('duplicate', null)],
      ]) {
        const invalid = decodeState({ ...catalogInput, categories: links });
        const failure = yield* fixture.db
          .transaction((transaction) => replaceSnapshot(transaction, fixture.scope, invalid, TEST_PRICING))
          .pipe(Effect.flip);
        expect(failure.reason).toBeTruthy();
        expect(yield* fixture.db.select().from(categoryTable).where(whereScope(categoryTable, fixture.scope))).toEqual(
          before,
        );
        expect((yield* loadHead(fixture.db, fixture.scope))?.revision).toBe(fixture.revision);
      }
    }),
  ),
);

it.live('refuses a corrupted stored cycle on both full and compact storefront reads', () => {
  const state = decodeState({
    ...catalogInput,
    categories: [...catalogInput.categories, node('cycle-a', null), node('cycle-b', null)],
  });
  return withMerchandise(state, (fixture) =>
    Effect.gen(function* corruptStoredGraph() {
      // Simulate pre-existing corruption below the publication boundary, never through a bypass in production.
      yield* fixture.db
        .update(categoryTable)
        .set({ parentId: 'cycle-b' })
        .where(and(whereScope(categoryTable, fixture.scope), eq(categoryTable.id, 'cycle-a')));
      yield* fixture.db
        .update(categoryTable)
        .set({ parentId: 'cycle-a' })
        .where(and(whereScope(categoryTable, fixture.scope), eq(categoryTable.id, 'cycle-b')));
      for (const contentOnly of [false, true]) {
        const failure = yield* categoryTree(fixture.db, fixture.scope, {
          activeId: 'cycle-a',
          contentOnly,
          storefront: true,
        }).pipe(Effect.flip);
        expect(failure.reason).toBeTruthy();
      }
    }),
  );
});

it.live('reads compact content with the full tree visibility rules across ancestors and company scopes', () => {
  const state = decodeState({
    ...catalogInput,
    categories: [
      node('root', null),
      { ...node('active', 'root'), seoDescription: 'Stored description', seoTitle: 'Stored title' },
      node('child', 'active'),
      node('grandchild', 'child'),
      node('hidden', 'root', false),
      node('hidden-active', 'hidden'),
      node('hidden-child', 'hidden-active'),
      ...Array.from({ length: 100 }, (_, index) => node(`unrelated-${index}`, 'root')),
    ],
  });
  return withMerchandise(state, (fixture) =>
    // Matching ids in another company must not hide or enrich this company's branch.
    withMerchandise(
      decodeState({ ...catalogInput, categories: [node('root', null, false), node('active', 'root', false)] }),
      () =>
        Effect.gen(function* compactStoredBranches() {
          for (const activeId of ['active', 'hidden-active', 'missing']) {
            const full = yield* categoryTree(fixture.db, fixture.scope, { activeId, storefront: true });
            if (activeId === 'active') {
              expect(full.find(({ id }) => id === activeId)).toMatchObject({
                seoDescription: 'Stored description',
                seoTitle: 'Stored title',
              });
            }
            const expected = full.filter(
              ({ id, parentId }) =>
                activeId === 'active' && (id === 'root' || id === activeId || Option.getOrNull(parentId) === activeId),
            );
            for (const selector of [{ activeId }, { activeSlug: activeId }]) {
              expect(
                yield* categoryTree(fixture.db, fixture.scope, {
                  ...selector,
                  contentOnly: true,
                  storefront: true,
                }),
              ).toEqual(expected);
            }
          }
          expect(
            (yield* categoryTree(fixture.db, fixture.scope, {
              activeSlug: 'active',
              contentOnly: true,
              storefront: true,
            })).map((category) => category.id),
          ).toEqual(['root', 'active', 'child']);
          expect(
            yield* categoryTree(fixture.db, fixture.scope, {
              activeSlug: 'hidden-active',
              contentOnly: true,
              storefront: true,
            }),
          ).toEqual([]);
        }),
    ),
  );
});

it.live('lists featured products in homepage order followed by recommended ones', () =>
  onCatalog((fixture) =>
    Effect.gen(function* catalogReadCase3() {
      expect(yield* idsOf(fixture, { featured: true })).toEqual(['p3', 'p1']);
    }),
  ),
);

it.live('takes the homepage order from the products featured positions, not from a stored list', () =>
  withMerchandise(decodeState({ ...catalogInput, homepageFeaturedProductIds: ['p1'] }), (fixture) =>
    Effect.gen(function* featuredFromPositions() {
      // The stored list names p1 only, but p3 holds the first featured position; the homepage follows the positions.
      expect(yield* idsOf(fixture, { featured: true })).toEqual(['p3', 'p1']);
      const result = yield* catalogPage(fixture, { featured: true, fields: 'card' });
      // The head lists only products with a featured position; recommended ones follow in the listing, not in the list.
      expect(result.head).toEqual({
        homepageFeaturedProductIds: ['p3'],
        revision: fixture.revision,
        storefrontCatalogSettings: {},
      });
    }),
  ),
);

it.live('filters by label', () =>
  onCatalog((fixture) =>
    Effect.gen(function* catalogReadCase4() {
      expect(yield* idsOf(fixture, { label: 'sale' })).toEqual(['p2']);
      expect(yield* idsOf(fixture, { label: 'recommended' })).toEqual(['p1']);
      expect(yield* idsOf(fixture, { label: 'new' })).toEqual([]);
    }),
  ),
);

it.live('searches name, sku and variant text case-insensitively', () =>
  onCatalog((fixture) =>
    Effect.gen(function* catalogReadCase5() {
      expect(yield* idsOf(fixture, { q: 'm8' })).toEqual(['p1']);
      expect(yield* idsOf(fixture, { q: 'p1-m8' })).toEqual(['p1']);
      expect(yield* idsOf(fixture, { q: 'p2' })).toEqual(['p2']);
    }),
  ),
);

it.live('ignores diacritics and word order and searches parameters', () =>
  onCatalog((fixture) =>
    Effect.gen(function* catalogReadCase6() {
      expect(yield* idsOf(fixture, { q: 'sroub' })).toEqual(['p1']);
      expect(yield* idsOf(fixture, { q: 'ŠROUB' })).toEqual(['p1']);
      expect(yield* idsOf(fixture, { q: 'zinkovany sroub' })).toEqual(['p1']);
      expect(yield* idsOf(fixture, { q: 'nerez a2' })).toEqual(['p1']);
      expect(yield* idsOf(fixture, { q: 'sroub neexistuje' })).toEqual([]);
      // LIKE wildcards in the query are literal text, not patterns.
      expect(yield* idsOf(fixture, { q: '%' })).toEqual([]);
      expect(yield* idsOf(fixture, { q: '_' })).toEqual([]);
    }),
  ),
);

const searchVariant = (key: string, activity: Option.Option<boolean> = Option.none()) => {
  const variant = {
    attributes: `attribute-${key}`,
    id: `variant-${key}`,
    name: `name-${key}`,
    parameters: [{ label: `label-${key}`, unit: `unit-${key}`, value: `value-${key}` }],
    priceMinor: 100,
    sku: `SKU-${key}`,
  };
  return Option.match(activity, { onNone: () => variant, onSome: (active) => ({ ...variant, active }) });
};

const variantSearchState = decodeState({
  ...catalogInput,
  products: [
    {
      ...catalogInput.products[0],
      variants: [
        searchVariant('enabled', Option.some(true)),
        searchVariant('legacy'),
        searchVariant('disabled', Option.some(false)),
        // Informational text alone cannot identify a priced variant.
        { attributes: 'informational-legacy', name: 'Informational' },
      ],
    },
  ],
});

it.live('search excludes inactive-only variant SKU, name, attributes and parameter text in card and full reads', () =>
  withMerchandise(variantSearchState, (fixture) =>
    Effect.gen(function* inactiveVariantSearch() {
      for (const q of [
        'SKU-disabled',
        'name-disabled',
        'attribute-disabled',
        'label-disabled',
        'value-disabled',
        'unit-disabled',
      ]) {
        for (const fields of ['card', 'full'] as const) {
          const page = yield* catalogPage(fixture, { fields, q });
          expect([page.total, staffProductIds(page)]).toEqual([0, []]);
        }
        const staff = yield* staffProducts(fixture.db, fixture.scope, { search: q, summary: true }, false);
        expect(staffProductPageSummary(staff)).toEqual([0, []]);
      }
      // A product-level word cannot rescue an inactive-only word in an AND search.
      expect(yield* idsOf(fixture, { q: 'ŠROUB SKU-disabled' })).toEqual([]);
      // Inactive variants still exist for owner detail/history; search must not delete them.
      const detail = yield* catalogPage(fixture, { productIds: ['p1'] });
      expect(detail.products[0]?.variantRecords?.map((variant) => [variant.id, variant.active])).toEqual([
        ['variant-enabled', true],
        ['variant-legacy', true],
        ['variant-disabled', false],
      ]);
    }),
  ),
);

it.live(
  'search treats explicit active and unset variants alike while excluding informational leaves and retaining product matches',
  () =>
    withMerchandise(variantSearchState, (fixture) =>
      Effect.gen(function* activeAndUnsetVariantSearch() {
        for (const key of ['enabled', 'legacy']) {
          for (const q of [
            `SKU-${key}`,
            `name-${key}`,
            `attribute-${key}`,
            `label-${key}`,
            `value-${key}`,
            `unit-${key}`,
            `value-${key} ŠROUB`,
          ]) {
            for (const fields of ['card', 'full'] as const) {
              const page = yield* catalogPage(fixture, { fields, q });
              expect([page.total, staffProductIds(page)]).toEqual([1, ['p1']]);
            }
          }
        }
        expect(yield* idsOf(fixture, { q: 'informational-legacy' })).toEqual([]);
        expect(yield* idsOf(fixture, { q: 'nerez a2' })).toEqual(['p1']);
        expect(yield* idsOf(fixture, { q: 'p1' })).toEqual(['p1']);
        const page = yield* catalogPage(fixture, { fields: 'card', q: 'SKU-legacy' });
        expect(page.products[0]?.variantRecords).toBeUndefined();
        expect(page.products[0]?.variantSummary?.count).toBe(2);
      }),
    ),
);

const searchStateWithActivity = (state: MerchandiseState, activity: Option.Option<boolean>): MerchandiseState => ({
  ...state,
  products: state.products.map((product) => ({
    ...product,
    variants: (product.variants ?? []).map((variant) => {
      if (variant.id !== 'variant-legacy') {
        return variant;
      }
      const { active: _active, ...rest } = variant;
      return Option.match(activity, { onNone: () => rest, onSome: (active) => ({ ...rest, active }) });
    }),
  })),
});

const changeSearchVariantActivity = (fixture: MerchandiseFixture, activity: Option.Option<boolean>) =>
  fixture.db.transaction((transaction) =>
    Effect.gen(function* changeVariantActivity() {
      const head = yield* loadHead(transaction, fixture.scope, { lock: true });
      if (head === undefined) {
        return yield* Effect.die('The search fixture must have a catalog head');
      }
      const working = yield* loadWorkingSet(transaction, fixture.scope, head, { productIds: ['p1'] });
      const changed = searchStateWithActivity(working.state, activity);
      const revision = yield* persistChange(
        transaction,
        fixture.scope,
        working,
        changed,
        DateTime.makeUnsafe(EffectArray.getUnsafe(catalogInput.products, 0).updatedAt),
        TEST_RATES,
        {},
      );
      expect(revision).toBe(head.revision + 1);
      return revision;
    }),
  );

it.live('rewrites variant search text on activity changes through the owner persistence path', () =>
  withMerchandise(variantSearchState, (fixture) =>
    Effect.gen(function* variantSearchActivityChanges() {
      for (const activity of [Option.some(false), Option.some(true), Option.none<boolean>()]) {
        yield* changeSearchVariantActivity(fixture, activity);
        for (const q of ['SKU-legacy', 'value-legacy']) {
          expect(yield* idsOf(fixture, { q })).toEqual(Option.contains(activity, false) ? [] : ['p1']);
        }
        expect(yield* idsOf(fixture, { q: 'SKU-disabled' })).toEqual([]);
      }
    }),
  ),
);

it.live('answers from the texts as last written, and to its product for a variant without a SKU of its own', () =>
  withMerchandise(
    decodeState({
      ...catalogInput,
      products: [
        {
          ...catalogInput.products[0],
          sku: 'VRUT 5 × 10',
          variants: [{ attributes: '', id: 'bez-kodu', name: 'DIN  7997', priceMinor: 100 }],
        },
      ],
    }),
    (fixture) =>
      Effect.gen(function* writtenSearchTexts() {
        for (const q of ['din7997', 'DIN 7997 5x10', 'vrut 5x10-bez-kodu']) {
          expect([q, yield* idsOf(fixture, { q })]).toEqual([q, ['p1']]);
        }
        yield* fixture.db
          .update(products)
          .set({ document: sql`${products.document} || '{"name":"Závitová tyč"}'::jsonb` })
          .where(whereScope(products, fixture.scope));
        yield* fixture.db
          .update(productVariants)
          .set({ document: sql`${productVariants.document} || '{"name":"DIN 976"}'::jsonb` })
          .where(whereScope(productVariants, fixture.scope));
        expect(yield* idsOf(fixture, { q: 'zavitova tyc din976' })).toEqual(['p1']);
        expect(yield* idsOf(fixture, { q: 'din 7997' })).toEqual([]);
      }),
  ),
);

/** Test-only runtime transaction: exercise the existing session-setting RLS policy, not the admin fixture. */
const scopedSearchRead = <A, E>(
  db: MerchandiseFixture['db'],
  scope: StoreScope,
  run: (transaction: MerchandiseDb) => Effect.Effect<A, E>,
) =>
  db.transaction((transaction) =>
    Effect.gen(function* scopedVariantSearch() {
      yield* transaction.execute(
        sql`select set_config('ontos.tenant_id', ${scope.tenantId}, true),
          set_config('ontos.legal_entity_id', ${scope.legalEntityId}, true)`,
        'objects',
      );
      return yield* run(transaction);
    }),
  );

const runtimeSearch = (db: MerchandiseDb, scope: StoreScope, q: string) =>
  storefrontProducts(db, scope, { query: { fields: 'card', q } });

const assertOwnSearchScope = (db: MerchandiseFixture['db'], scope: StoreScope, otherScope: StoreScope) =>
  scopedSearchRead(db, scope, (transaction) =>
    Effect.gen(function* ownSearchScope() {
      expect(yield* transaction.select({ id: products.id }).from(products)).toEqual([{ id: 'p1' }]);
      expect(staffProductIds(yield* runtimeSearch(transaction, scope, 'SKU-legacy'))).toEqual(['p1']);
      expect((yield* runtimeSearch(transaction, scope, 'SKU-disabled')).total).toBe(0);
      // Row security hides the other company's head and products alike: its catalog reads as empty, never as data.
      const foreign = yield* runtimeSearch(transaction, otherScope, 'SKU-legacy');
      expect({ products: foreign.products, total: foreign.total }).toEqual({ products: [], total: 0 });
    }),
  );

const runtimeSearchChecks = (fixture: MerchandiseFixture, otherScope: StoreScope) =>
  Effect.scoped(
    Effect.gen(function* runtimeVariantSearch() {
      const connections = yield* loadDatabaseConnectionPair();
      const client = yield* makeTestPgClient(connections.runtime.connectionString);
      const runtime = yield* makeTestDatabaseFromClient(client, merchandiseRelations);
      // No scope sees no rows, even without an application WHERE predicate.
      expect(yield* runtime.select({ id: products.id }).from(products)).toEqual([]);
      yield* assertOwnSearchScope(runtime, fixture.scope, otherScope);
      for (const scope of [
        { ...fixture.scope, tenantId: randomUUID() },
        { ...fixture.scope, legalEntityId: randomUUID() },
      ]) {
        expect(
          yield* scopedSearchRead(runtime, scope, (transaction) =>
            transaction.select({ id: products.id }).from(products),
          ),
        ).toEqual([]);
      }
      yield* fixture.db
        .update(catalogHeads)
        .set({ bootstrapCheckpoint: { status: 'RUNNING' } })
        .where(whereScope(catalogHeads, fixture.scope));
      const unverified = yield* scopedSearchRead(runtime, fixture.scope, (transaction) =>
        runtimeSearch(transaction, fixture.scope, 'SKU-legacy'),
      ).pipe(Effect.flip);
      expect(unverified).toMatchObject({ reason: 'The storefront catalog is not initialized' });
    }),
  );

it.live('keeps variant search scoped under the runtime role and fails closed on an unverified catalog', () =>
  withMerchandise(variantSearchState, (fixture) =>
    withMerchandise(variantSearchState, (other) => runtimeSearchChecks(fixture, other.scope)),
  ),
);

it.live('applies publication, activity, archive and pagination gates to active variant search matches', () => {
  const state = decodeState({
    ...catalogInput,
    products: [
      { id: 'visible-a', published: true },
      { id: 'visible-b' },
      { active: false, id: 'inactive' },
      { id: 'unpublished', published: false },
      {
        demoArchive: {
          actor: {
            principalId: '20000000-0000-4000-8000-000000000002',
            tenantId: '20000000-0000-4000-8000-000000000001',
          },
          at: EffectArray.getUnsafe(catalogInput.products, 0).updatedAt,
          reason: 'Archived test product',
        },
        id: 'archived',
      },
    ].map((product) => ({
      ...catalogInput.products[0],
      ...product,
      name: product.id,
      sku: product.id,
      variants: [searchVariant('visible')],
    })),
  });
  return withMerchandise(state, (fixture) =>
    Effect.gen(function* visibleVariantSearchPages() {
      for (const [page, ids] of [
        [1, ['visible-a']],
        [2, ['visible-b']],
        [3, []],
      ] as const) {
        const result = yield* catalogPage(fixture, { fields: 'card', page, pageSize: 1, q: 'SKU-visible' });
        expect([result.total, result.page, result.pageSize, staffProductIds(result)]).toEqual([2, page, 1, ids]);
      }
      const full = yield* catalogPage(fixture, { pageSize: 24, q: 'SKU-visible' });
      expect([full.total, full.pageSize, staffProductIds(full)]).toEqual([2, 24, ['visible-a', 'visible-b']]);
    }),
  );
});

it.live('sends heading and long description only for the requested category', () =>
  onCatalog((fixture) =>
    Effect.gen(function* catalogReadCase7() {
      const tree = yield* categoryTree(fixture.db, fixture.scope, { activeSlug: 'metricke', storefront: true });
      const active = tree.find((category) => category.id === 'c');
      const root = tree.find((category) => category.id === 'r');
      expect(active?.longDescription).toBe('Dlouhý popis');
      expect(active?.heading).toBe('Metrické');
      expect(root?.longDescription).toBeUndefined();
      expect(root?.heading).toBeUndefined();
      // Roots always carry their tile content.
      expect(root?.description).toBe('Krátký popis');
      expect(root?.imageAlt).toBe('Šrouby');
    }),
  ),
);

it.live('pages results while keeping the total', () =>
  onCatalog((fixture) =>
    Effect.gen(function* catalogReadCase8() {
      const result = yield* catalogPage(fixture, { page: 2, pageSize: 2 });
      expect(result.products.map((product) => product.id)).toEqual(['p3']);
      expect(result.total).toBe(3);
      expect(result.page).toBe(2);
      expect(result.pageSize).toBe(2);
      expect(result.head).toEqual({
        homepageFeaturedProductIds: ['p3'],
        revision: fixture.revision,
        storefrontCatalogSettings: {},
      });
      // A full page holds up to the requested size while the products' variants fit the budget.
      expect((yield* catalogPage(fixture, { pageSize: 10 })).products).toHaveLength(3);
      expect((yield* catalogPage(fixture, { fields: 'card', pageSize: 10 })).products).toHaveLength(3);
      const beyondEnd = yield* catalogPage(fixture, { page: 10, pageSize: 2 });
      expect(beyondEnd.products).toEqual([]);
      expect(beyondEnd.total).toBe(3);
      const missing = yield* catalogPage(fixture, { slug: 'not-a-product' });
      expect(missing.products).toEqual([]);
      expect(missing.total).toBe(0);
      const summary = yield* staffProducts(fixture.db, fixture.scope, { limit: 0, summary: true }, false);
      expect(summary.products).toEqual([]);
      expect(summary.total).toBe(4);
    }),
  ),
);

it.live('answers an empty catalog at revision 0 when the company has no catalog head', () =>
  onCatalog(({ db, scope }) =>
    Effect.gen(function* assertMissingHead() {
      const page = yield* storefrontProducts(
        db,
        { ...scope, legalEntityId: '00000000-0000-4000-8000-000000000001' },
        { query: { fields: 'card' } },
      );
      expect({ head: page.head, products: page.products, total: page.total }).toEqual({
        head: { homepageFeaturedProductIds: [], revision: 0 },
        products: [],
        total: 0,
      });
      const searched = yield* storefrontProducts(
        db,
        { ...scope, legalEntityId: '00000000-0000-4000-8000-000000000001' },
        { query: { fields: 'card', q: 'sroub' } },
      );
      expect(searched.total).toBe(0);
    }),
  ),
);

it.live('returns the full product shape with derived paragraphs, gallery and variant records', () =>
  onCatalog((fixture) =>
    Effect.gen(function* catalogReadCase9() {
      const [product] = (yield* catalogPage(fixture, { categorySlug: 'metricke' })).products;
      expect(product?.descriptionParagraphs).toEqual(['První odstavec', 'Druhý odstavec']);
      expect(product?.gallery).toEqual(['/a.jpg', '/b.jpg']);
      expect('variants' in (product ?? {})).toBe(false);
      expect('contentHistory' in (product ?? {})).toBe(false);
      expect(product?.priceHistory).toEqual([]);
      expect(
        product?.variantRecords?.map((variant) => [variant.id, variant.stockOnHand, variant.grossPriceMinor]),
      ).toEqual([['v1', 5, 121]]);
      expect(product?.variantRecords?.[0]?.priceHistory).toEqual([]);
      expect(product?.stockOnHand).toBe(5);
      expect(product?.availability).toBe('IN_STOCK');
    }),
  ),
);

it.live('loads ordered tiers and variant stock without multiplying independent child rows', () => {
  const tiers = [
    { minimumQuantity: 1, priceExcludingVatMinor: 100, priceMinor: 121 },
    { minimumQuantity: 10, priceExcludingVatMinor: 90, priceMinor: 109 },
  ];
  const state = decodeState({
    ...catalogInput,
    products: catalogInput.products.map((product) => {
      const priced = { ...product, priceTiers: tiers };
      if (product.id !== 'p1') {
        return priced;
      }
      return {
        ...priced,
        variants: [
          { attributes: '', id: 'v1', name: 'M8', priceMinor: 100, priceTiers: tiers },
          { attributes: '', id: 'v2', name: 'M10', priceMinor: 200, priceTiers: tiers.slice(0, 1) },
          { attributes: 'informational', name: 'Not sellable' },
        ],
      };
    }),
  });
  return withMerchandise(state, (fixture) =>
    Effect.gen(function* assertIndependentChildren() {
      const page = yield* catalogPage(fixture, { productIds: ['p2', 'p1'] });
      expect(page.products.map((product) => product.id)).toEqual(['p2', 'p1']);
      expect(page.products.map((product) => product.priceTiers)).toEqual([tiers, tiers]);
      const variants = page.products[1]?.variantRecords;
      expect(variants?.map((variant) => [variant.id, variant.stockOnHand])).toEqual([
        ['v1', 5],
        ['v2', 0],
      ]);
      expect(variants?.map((variant) => variant.priceTiers)).toEqual([tiers, tiers.slice(0, 1)]);
      expect(page.products[0]?.variantRecords).toBeUndefined();
    }),
  );
});

it.live('card shape omits variants, description and parameters', () =>
  onCatalog((fixture) =>
    Effect.gen(function* catalogReadCase10() {
      const [card] = (yield* catalogPage(fixture, { categorySlug: 'metricke', fields: 'card' })).products;
      expect(card?.variantRecords).toBeUndefined();
      expect(card?.description).toBeUndefined();
      expect(card?.parameters).toBeUndefined();
      expect('variants' in (card ?? {})).toBe(false);
      expect('contentHistory' in (card ?? {})).toBe(false);
      expect(card?.grossPriceMinor).toBe(121);
      expect(card?.availability).toBe('IN_STOCK');
    }),
  ),
);

it.live('narrows variant records to the requested cart variants', () =>
  onCatalog((fixture) =>
    Effect.gen(function* catalogReadCase11() {
      const cart = yield* catalogPage(fixture, { productIds: ['p3', 'p1'], variantIds: ['v1'] });
      expect(cart.products.map((product) => product.id)).toEqual(['p3', 'p1']);
      expect(cart.products[1]?.variantRecords?.map((variant) => variant.id)).toEqual(['v1']);
      const none = yield* catalogPage(fixture, { productIds: ['p1'], variantIds: ['nope'] });
      expect(none.products[0]?.variantRecords).toEqual([]);
    }),
  ),
);

it.live('summarizes active sellable variants on every storefront product', () => {
  const state = decodeState({
    ...catalogInput,
    movements: [
      ...catalogInput.movements,
      {
        at: EffectArray.getUnsafe(catalogInput.movements, 0).at,
        delta: 3,
        id: 'receipt-v2',
        productId: 'p1',
        reason: 'RECEIPT',
        variantId: 'v2',
      },
      {
        at: EffectArray.getUnsafe(catalogInput.movements, 0).at,
        delta: 7,
        id: 'receipt-v3',
        productId: 'p1',
        reason: 'RECEIPT',
        variantId: 'v3',
      },
    ],
    products: catalogInput.products.map((product) =>
      product.id === 'p1'
        ? {
            ...product,
            variants: [
              { attributes: '', id: 'v1', name: 'M8 × 20', priceMinor: 100, sku: 'P1-M8' },
              { attributes: '', id: 'v2', name: 'M10 × 30', priceMinor: 300, sku: 'P1-M10', unit: 'bal' },
              { active: false, attributes: '', id: 'v3', name: 'M6 × 10', priceMinor: 10, sku: 'P1-M6' },
              { attributes: 'pouze informace', name: 'Informační' },
              { attributes: '', id: 'v5', name: 'Bez ceny', sku: 'P1-X', unit: 'm' },
            ],
          }
        : product,
    ),
  });
  return withMerchandise(state, (fixture) =>
    Effect.gen(function* catalogReadCase12() {
      for (const fields of ['card', 'full'] as const) {
        const page = yield* catalogPage(fixture, { fields, productIds: ['p1', 'p2'] });
        const summaries = Object.fromEntries(page.products.map((product) => [product.id, product.variantSummary]));
        expect(summaries).toEqual({
          p1: {
            count: 2,
            firstOrderableQuantity: Option.some(1),
            minGrossPriceMinor: Option.some(121),
            minNetPriceMinor: Option.some(100),
            stockOnHand: 8,
            units: ['bal', 'ks'],
          },
          p2: {
            count: 0,
            firstOrderableQuantity: Option.none(),
            minGrossPriceMinor: Option.none(),
            minNetPriceMinor: Option.none(),
            stockOnHand: 0,
            units: [],
          },
        });
      }
    }),
  );
});

it.live('projects order status only for matching storefront id and clientRequestId', () =>
  onCatalog(({ db, scope }) =>
    Effect.gen(function* catalogReadCase13() {
      expect(yield* storefrontOrderStatus(db, scope, { clientRequestId: 'secret-request-1', orderId: 'o1' })).toEqual({
        id: 'o1',
        number: 'OBJ-2026-0001',
        status: 'NEW',
        statusLabel: 'Nová',
        updatedAt: DateTime.makeUnsafe(EffectArray.getUnsafe(catalogInput.orders, 0).updatedAt),
      });
      expect(
        yield* storefrontOrderStatus(db, scope, { clientRequestId: 'wrong-request-id', orderId: 'o1' }),
      ).toBeNull();
      // Removed DEMO orders are never shown, even with the right secret.
      expect(
        yield* storefrontOrderStatus(db, scope, { clientRequestId: 'secret-request-2', orderId: 'o2' }),
      ).toBeNull();
    }),
  ),
);

it.live('answers "was this submission placed" by the secret clientRequestId alone, never another one', () =>
  onCatalog(({ db, scope }) =>
    Effect.gen(function* placedSubmission() {
      // The storefront's verification of an unconfirmed order: the request id is the only key it may still hold.
      const placed = yield* ordersByClientRequest(db, scope, 'secret-request-1');
      expect(placed.map((order) => [order.id, order.number, order.clientRequestId])).toEqual([
        ['o1', 'OBJ-2026-0001', 'secret-request-1'],
      ]);
      expect(yield* ordersByClientRequest(db, scope, 'never-sent-request')).toEqual([]);
      // A removed order is not placed for the shopper, even with the right secret.
      expect(yield* ordersByClientRequest(db, scope, 'secret-request-2')).toEqual([]);
    }),
  ),
);

it.live('ranks exact/name/SKU matches before descriptions and variant-only matches', () => {
  const state: MerchandiseState = {
    ...catalogState,
    products: catalogState.products.slice(0, 3).map((product, index) => ({
      ...product,
      name: EffectArray.getUnsafe(['BITY', 'Šroub DIN 933/A2', 'DIN 933'], index),
      shortDescription: 'DIN 933',
      sku: EffectArray.getUnsafe(['BITY', 'SROUB', 'DIN933'], index),
    })),
  };
  return withMerchandise(state, (fixture) =>
    Effect.gen(function* catalogReadCase14() {
      const byName = yield* catalogPage(fixture, { fields: 'card', q: 'din 933', sort: 'name' });
      expect(byName.products.map((product) => product.name)).toEqual(['DIN 933', 'Šroub DIN 933/A2', 'BITY']);
      const byPrice = yield* catalogPage(fixture, { q: 'din 933', sort: 'price-asc' });
      expect(byPrice.products[0]?.name).toBe('DIN 933');
    }),
  );
});

it.live(
  'prefers photography only within the same search relevance tier, not over exact matches or price sorting',
  () => {
    const [template] = catalogInput.products;
    const state = decodeState({
      ...catalogInput,
      homepageFeaturedProductIds: [],
      movements: [],
      orders: [],
      products: [
        { id: 'exact', imageSrc: '/akros/products/image-unavailable.svg', name: 'DIN 933' },
        { id: 'missing', imageSrc: '/akros/products/image-unavailable.svg', name: 'DIN 933 A' },
        { id: 'photo', imageSrc: '/akros/products/sroub.jpg', name: 'Šroub DIN 933' },
        { id: 'gallery', images: ['/akros/products/sroub-b.jpg'], name: 'Šroub DIN 933 B' },
        { id: 'loose', imageSrc: '/akros/products/bity.jpg', name: 'BITY', shortDescription: 'DIN 933' },
      ].map((product, index) => ({
        ...template,
        images: [],
        ...product,
        currentPriceMinor: index + 1,
        sku: product.id,
      })),
    });
    return withMerchandise(state, (fixture) => {
      const ids = (query: StorefrontCatalogQueryInput) => idsOf(fixture, query);
      return Effect.gen(function* catalogReadCase15() {
        expect(yield* ids({ q: 'DIN 933' })).toEqual(['exact', 'photo', 'gallery', 'missing', 'loose']);
        expect(yield* ids({ q: 'DIN 933', sort: 'name' })).toEqual(['exact', 'photo', 'gallery', 'missing', 'loose']);
        expect(yield* ids({ sort: 'name' })).toEqual(['loose', 'exact', 'missing', 'photo', 'gallery']);
        // Every product's price comes from the same variant, so price order falls back to catalog order.
        expect(yield* ids({ q: 'DIN 933', sort: 'price-asc' })).toEqual([
          'exact',
          'missing',
          'photo',
          'gallery',
          'loose',
        ]);
      });
    });
  },
);

it.live('sorts and filters by gross price and availability', () => {
  const state: MerchandiseState = {
    ...catalogState,
    products: catalogState.products.filter((product) => product.id !== 'p1'),
  };
  return withMerchandise(state, (fixture) =>
    Effect.gen(function* catalogReadCase16() {
      expect(yield* idsOf(fixture, { sort: 'price-asc' })).toEqual(['p3', 'p2']);
      expect(yield* idsOf(fixture, { sort: 'price-desc' })).toEqual(['p2', 'p3']);
      expect(yield* idsOf(fixture, { minMinor: 40 })).toEqual(['p2']);
      expect(yield* idsOf(fixture, { maxMinor: 40 })).toEqual(['p3']);
      expect(yield* idsOf(fixture, { availability: 'in-stock' })).toEqual([]);
      expect(yield* idsOf(fixture, { availability: 'out-of-stock' })).toEqual(['p2', 'p3']);
    }),
  );
});

it.live('hides an unpublished category and its descendants from the public navigation only', () => {
  const state: MerchandiseState = {
    ...catalogState,
    categories: Option.getOrThrow(Option.fromUndefinedOr(catalogState.categories)).map((category) =>
      category.id === 'r' ? { ...category, published: false } : category,
    ),
  };
  return withMerchandise(state, (fixture) =>
    Effect.gen(function* catalogReadCase17() {
      expect(yield* categoryTree(fixture.db, fixture.scope, { storefront: true })).toEqual([]);
      const staff = yield* categoryTree(fixture.db, fixture.scope, { storefront: false });
      expect(staff.map((category) => [category.id, category.published])).toEqual([
        ['r', false],
        ['c', undefined],
      ]);
      expect((yield* catalogPage(fixture, {})).products.length).toBeGreaterThan(0);
    }),
  );
});

it.live('never reads another company’s rows', () =>
  onCatalog((fixture) =>
    withMerchandise(
      {
        ...catalogState,
        movements: [{ ...EffectArray.getUnsafe(catalogState.movements, 0), delta: 2 }],
        orders: [],
        products: catalogState.products.slice(0, 2).map((product) =>
          product.id === 'p1'
            ? {
                ...product,
                variants: (product.variants ?? []).map((variant) => ({
                  ...variant,
                  minimumQuantity: 3,
                  packageQuantity: 2,
                })),
              }
            : product,
        ),
      },
      (other) =>
        Effect.gen(function* catalogReadCase18() {
          expect(yield* idsOf(fixture, {})).toEqual(['p1', 'p2', 'p3']);
          expect(yield* idsOf(other, {})).toEqual(['p1', 'p2']);
          expect(
            yield* storefrontOrderStatus(other.db, other.scope, { clientRequestId: 'secret-request-1', orderId: 'o1' }),
          ).toBeNull();
          // Another company's storefront never learns of this company's submission.
          expect(yield* ordersByClientRequest(other.db, other.scope, 'secret-request-1')).toEqual([]);
          // Same product and variant ids in both companies: each summary aggregates only its own variant rows.
          expect(yield* catalogVariantSummary(fixture)).toEqual({
            count: 1,
            firstOrderableQuantity: Option.some(1),
            minGrossPriceMinor: Option.some(121),
            minNetPriceMinor: Option.some(100),
            stockOnHand: 5,
            units: ['ks'],
          });
          expect(yield* catalogVariantSummary(other)).toEqual({
            count: 1,
            firstOrderableQuantity: Option.some(4),
            minGrossPriceMinor: Option.some(121),
            minNetPriceMinor: Option.some(100),
            stockOnHand: 2,
            units: ['ks'],
          });
        }),
    ),
  ),
);

it.live('staff reads page, filter and sort in SQL and company totals cover the whole company', () =>
  onCatalog(({ db, scope }) =>
    Effect.gen(function* catalogReadCase19() {
      const staffIds = (view: RecordsViewInput, storefront = false) =>
        staffProducts(db, scope, Schema.decodeSync(RecordsViewSchema)(view), storefront).pipe(
          Effect.map(staffProductIds),
        );
      expect(yield* staffIds({ summary: true })).toEqual(['p1', 'p2', 'p3', 'p4']);
      expect(yield* staffIds({ summary: true }, true)).toEqual(['p1', 'p2', 'p3']);
      expect(yield* staffIds({ search: 'sroub', summary: true })).toEqual(['p1']);
      expect(yield* staffIds({ categoryId: 'r', summary: true })).toEqual(['p1', 'p3']);
      expect(yield* staffIds({ lowStockOnly: true, summary: true })).toEqual(['p2', 'p3', 'p4']);
      expect(yield* staffIds({ productSort: 'price-desc', summary: true })).toEqual(['p1', 'p2', 'p3', 'p4']);
      expect(yield* staffIds({ productSort: 'price-asc', summary: true })).toEqual(['p4', 'p3', 'p2', 'p1']);
      expect(yield* staffIds({ limit: 2, offset: 1, summary: true })).toEqual(['p2', 'p3']);
      const summary = yield* staffProducts(db, scope, { limit: 1, summary: true }, false);
      expect(summary.total).toBe(4);
      expect(summary.products[0]?.variants).toBeUndefined();
      expect(summary.products[0]?.stockOnHand).toBe(5);
      const detail = yield* staffProducts(db, scope, {}, false);
      // A detail page holds up to `limit` products while their variants fit the budget (all four small products).
      expect(detail.products).toHaveLength(4);
      expect(detail.truncatedByBudget).toBe(false);
      expect(detail.nextOffset).toBeUndefined();
      expect(detail.products[0]?.variantRecords?.map((variant) => variant.stockOnHand)).toEqual([5]);

      const orderIds = orderIdsFor({ db, scope });
      expect(yield* orderIds({})).toEqual([1, ['o1']]);
      expect(yield* orderIds({ orderSearch: 'OBJ-2026-0001' })).toEqual([1, ['o1']]);
      expect(yield* orderIds({ orderSearch: 'OBJ-2026-0002' })).toEqual([0, []]);
      expect(yield* orderIds({ orderStatus: 'CONFIRMED' })).toEqual([0, []]);

      const ledger = yield* productMovements(db, scope, 'p1');
      expect(ledger.movements.map((movement) => [movement.id, movement.balanceAfter])).toEqual([['receipt', 5]]);
      expect(ledger.hasOlder).toBe(false);
      expect(yield* productMovements(db, scope, 'p1', { before: 'receipt' })).toEqual({
        hasOlder: false,
        movements: [],
      });
      expect(yield* productMovements(db, scope, 'p2')).toEqual({ hasOlder: false, movements: [] });

      expect(yield* companyOrderTotals(db, scope)).toEqual({
        erpReportedOrderCount: 0,
        indicators: { openOrderValueMinor: 100, orderCount: 1 },
      });
      expect(yield* companyProductTotals(db, scope)).toEqual({
        indicators: { lowStockCount: 3, productCount: 4, stockValueMinor: 500 },
        symmyProductCount: 0,
      });
    }),
  ),
);

it.live('company order totals count the orders whose ERP import the integrator reported', () =>
  withMerchandise(
    decodeState({
      ...catalogInput,
      orders: catalogInput.orders.map((order) =>
        order.id === 'o1'
          ? { ...order, erpImport: { _tag: 'Imported', documentNumber: 'OPP-1/2026', reportedAt: order.createdAt } }
          : order,
      ),
    }),
    ({ db, scope }) =>
      Effect.gen(function* erpReportedOrders() {
        expect((yield* companyOrderTotals(db, scope)).erpReportedOrderCount).toBe(1);
      }),
  ),
);

it.live('staff list filters by tagged ids and product category label across pages, with grouped variant counts', () =>
  onCatalog(({ db, scope }) =>
    Effect.gen(function* staffTagAndCategoryFilters() {
      const page = (view: RecordsViewInput) =>
        staffProducts(db, scope, Schema.decodeSync(RecordsViewSchema)({ summary: true, ...view }), false).pipe(
          Effect.map(staffProductPageSummary),
        );
      expect(yield* page({ taggedProductIds: ['p2', 'p4', 'unknown'] })).toEqual([2, ['p2', 'p4']]);
      expect(yield* page({ limit: 1, offset: 1, taggedProductIds: ['p2', 'p4'] })).toEqual([2, ['p4']]);
      expect(yield* page({ taggedProductIds: [] })).toEqual([0, []]);
      expect(yield* page({ category: 'Šrouby', taggedProductIds: ['p1', 'p2'] })).toEqual([1, ['p1']]);
      expect(yield* productCategoryCounts(db, scope)).toEqual([
        { name: 'Matice', productCount: 1 },
        { name: 'Podložky', productCount: 1 },
        { name: 'Šrouby', productCount: 2 },
      ]);
      const rows = yield* staffProducts(db, scope, { summary: true }, false);
      expect(rows.products.map((product) => [product.id, product.variantCount])).toEqual([
        ['p1', 1],
        ['p2', 0],
        ['p3', 0],
        ['p4', 0],
      ]);
    }),
  ),
);

it.live('order search matches customers resolved from the register and the tag filter narrows the total', () =>
  onCatalog(({ db, scope }) =>
    Effect.gen(function* orderCustomerSearch() {
      const orderIds = orderIdsFor({ db, scope });
      expect(yield* orderIds({ orderSearch: 'novák' })).toEqual([0, []]);
      expect(yield* orderIds({ orderCustomerPartyIds: ['storefront-guest'], orderSearch: 'novák' })).toEqual([
        1,
        ['o1'],
      ]);
      expect(yield* orderIds({ orderCustomerPartyIds: ['someone-else'], orderSearch: 'novák' })).toEqual([0, []]);
      expect(yield* orderIds({ orderCustomerPartyIds: ['someone-else'], orderSearch: '0001' })).toEqual([1, ['o1']]);
      expect(yield* orderIds({ taggedOrderIds: ['o1'] })).toEqual([1, ['o1']]);
      expect(yield* orderIds({ taggedOrderIds: ['o2'] })).toEqual([0, []]);
    }),
  ),
);

it.live('in-app AKROS reset writes the bundled baseline part by part and advances the revision', () =>
  onCatalog(({ db, revision, scope }) =>
    Effect.gen(function* akrosReset() {
      const next = yield* db.transaction((transaction) => resetToAkrosBaseline(transaction, scope));
      expect(next).toBe(revision + 1);
      expect((yield* companyProductTotals(db, scope)).indicators.productCount).toBe(1289);
      expect((yield* companyOrderTotals(db, scope)).indicators.orderCount).toBe(6);
      const head = yield* loadHead(db, scope);
      expect(head?.homepageFeaturedProductIds.length).toBeGreaterThan(0);
      expect(
        (yield* staffProducts(
          db,
          scope,
          yield* Schema.decodeEffect(RecordsViewSchema)({ productIds: ['p1'], summary: true }),
          false,
        )).total,
      ).toBe(0);
    }),
  ),
);

it.live(
  'customer orders filter by verified subject in SQL, isolate detail and paginate without exposing guests or removed orders',
  () => {
    const original = EffectArray.getUnsafe(catalogInput.orders, 0);
    const state = decodeState({
      ...catalogInput,
      orders: [
        ...Array.from({ length: 51 }, (_, index) => ({
          ...original,
          clientRequestId: `customer-submission-${index}`,
          customerAccountId: 'customer-one',
          id: `customer-order-${index}`,
          number: `OBJ-TEST-${index}`,
        })),
        {
          ...original,
          clientRequestId: 'other-submission',
          customerAccountId: 'customer-two',
          id: 'other-customer',
          number: 'OTHER-CUSTOMER',
        },
        { ...original, clientRequestId: 'guest-submission', id: 'guest-order', number: 'GUEST-ORDER' },
        {
          ...original,
          channel: 'STAFF',
          clientRequestId: 'staff-submission',
          customerAccountId: 'customer-one',
          id: 'staff-order',
          number: 'STAFF-ORDER',
        },
        { ...catalogInput.orders[1], customerAccountId: 'customer-one', id: 'removed-order' },
      ],
    });
    return withMerchandise(state, ({ db, scope }) =>
      Effect.gen(function* catalogReadCase20() {
        const first = yield* storefrontCustomerOrders(db, scope, { customerAccountId: 'customer-one' });
        expect(first.total).toBe(51);
        expect(first.orders).toHaveLength(50);
        expect(first.orders.every((order) => order.customerAccountId === 'customer-one')).toBe(true);
        const second = yield* storefrontCustomerOrders(db, scope, { customerAccountId: 'customer-one', offset: 50 });
        expect(second.orders).toHaveLength(1);
        expect(first.orders.some((order) => order.id === EffectArray.getUnsafe(second.orders, 0).id)).toBe(false);
        expect(
          (yield* storefrontCustomerOrders(db, scope, {
            customerAccountId: 'customer-one',
            orderId: 'customer-order-0',
          })).orders[0]?.lines,
        ).toEqual(original.lines);
        for (const orderId of ['other-customer', 'guest-order', 'staff-order', 'removed-order']) {
          expect(
            (yield* storefrontCustomerOrders(db, scope, { customerAccountId: 'customer-one', orderId })).orders,
          ).toEqual([]);
        }
        expect(
          (yield* storefrontCustomerOrders(
            db,
            { ...scope, tenantId: 'ffffffff-ffff-4fff-8fff-ffffffffffff' },
            { customerAccountId: 'customer-one' },
          )).orders,
        ).toEqual([]);
      }),
    );
  },
);

const packageStockVariant = (id: string, constraints: { minimumQuantity?: number; packageQuantity?: number } = {}) => ({
  attributes: '',
  id,
  name: id,
  priceMinor: 100,
  sku: id,
  ...constraints,
});

it.live('quotes the cheapest stocked first order for AKROS without dropping backordered variants from detail', () => {
  const state = decodeState({
    ...catalogInput,
    movements: [
      {
        at: EffectArray.getUnsafe(catalogInput.movements, 0).at,
        delta: 40,
        id: 'akros-receipt',
        productId: 'p1',
        reason: 'RECEIPT',
        variantId: 'available',
      },
    ],
    products: [
      {
        ...catalogInput.products[0],
        variants: [
          {
            ...packageStockVariant('available'),
            grossPriceMinor: 104,
            minimumQuantity: 30,
            orderQuantityMode: 'MINIMUM_MULTIPLE',
            priceMinor: 86,
            priceTiers: [{ minimumQuantity: 500, priceExcludingVatMinor: 60, priceMinor: 73 }],
            sourceOrderMultiple: 20,
          },
          { ...packageStockVariant('backorder'), grossPriceMinor: 77, priceMinor: 64 },
        ],
      },
    ],
  });
  return withMerchandise(state, (fixture) =>
    Effect.gen(function* stockedFromPrice() {
      const env = ConfigProvider.fromUnknown({
        ONTOS_AKROS_STOREFRONT_LEGAL_ENTITY_ID: fixture.scope.legalEntityId,
        ONTOS_SHOP_STOREFRONT_LEGAL_ENTITY_ID: randomUUID(),
      });
      for (const fields of ['card', 'full'] as const) {
        const page = yield* catalogPage(fixture, { fields, productIds: ['p1'] }).pipe(
          Effect.provideService(ConfigProvider.ConfigProvider, env),
        );
        expect(page.products[0]?.variantSummary).toMatchObject({
          count: 2,
          minGrossPriceMinor: Option.some(104),
          minNetPriceMinor: Option.some(86),
          stockOnHand: 40,
        });
        if (fields === 'full') {
          expect(page.products[0]?.variantRecords?.map((row) => row.grossPriceMinor)).toEqual([104, 77]);
        }
      }
    }),
  );
});

it.live("sums the stock held and judges every variant against its own first order, never the product's", () => {
  const balances = [
    ['partial-one', 15],
    ['partial-two', 40],
    ['rounded-below', 75],
    ['rounded-ready', 100],
    ['fallback', 49],
  ] as const;
  const state = decodeState({
    ...catalogInput,
    movements: balances.map(([variantId, delta]) => ({
      at: EffectArray.getUnsafe(catalogInput.movements, 0).at,
      delta,
      id: `receipt-${variantId}`,
      productId: 'p1',
      reason: 'RECEIPT',
      variantId,
    })),
    products: [
      {
        ...catalogInput.products[0],
        minimumQuantity: 50,
        packageQuantity: 50,
        variants: [
          packageStockVariant('partial-one', { minimumQuantity: 50, packageQuantity: 50 }),
          packageStockVariant('partial-two', { minimumQuantity: 50, packageQuantity: 50 }),
          packageStockVariant('rounded-below', { minimumQuantity: 75, packageQuantity: 50 }),
          packageStockVariant('rounded-ready', { minimumQuantity: 75, packageQuantity: 50 }),
          packageStockVariant('fallback'),
        ],
      },
    ],
  });
  return withMerchandise(state, (fixture) =>
    Effect.gen(function* packageStockSummary() {
      for (const fields of ['card', 'full'] as const) {
        const page = yield* catalogPage(fixture, { fields, productIds: ['p1'] });
        expect(page.products[0]?.variantSummary).toEqual({
          count: 5,
          // `fallback` states no minimum or package of its own, so it sells from 1 piece as checkout does.
          firstOrderableQuantity: Option.some(1),
          minGrossPriceMinor: Option.some(121),
          minNetPriceMinor: Option.some(100),
          stockOnHand: 279,
          units: ['ks'],
        });
        expect(page.products[0]?.availability).toBe('IN_STOCK');
        if (fields === 'full') {
          expect(page.products[0]?.variantRecords?.map((row) => row.stockOnHand)).toEqual([15, 40, 75, 100, 49]);
          // Below one package of 50, or below the minimum 75 rounded up to 100: not orderable, whatever is on hand.
          expect(page.products[0]?.variantRecords?.map((row) => row.availability)).toEqual([
            'OUT_OF_STOCK',
            'OUT_OF_STOCK',
            'OUT_OF_STOCK',
            'IN_STOCK',
            'IN_STOCK',
          ]);
        }
      }
    }),
  );
});

it.live('preserves held stock while applying minimum multiples only to opted-in variants', () => {
  const state = decodeState({
    ...catalogInput,
    movements: ['pieces', 'legacy'].map((variantId) => ({
      at: EffectArray.getUnsafe(catalogInput.movements, 0).at,
      delta: 200,
      id: `receipt-${variantId}`,
      productId: 'p1',
      reason: 'RECEIPT',
      variantId,
    })),
    products: [
      {
        ...catalogInput.products[0],
        variants: [
          {
            ...packageStockVariant('pieces', { minimumQuantity: 50, packageQuantity: 500 }),
            orderQuantityMode: 'MINIMUM_MULTIPLE',
          },
          packageStockVariant('legacy', { minimumQuantity: 50, packageQuantity: 500 }),
        ],
      },
    ],
  });
  return withMerchandise(state, (fixture) =>
    Effect.gen(function* minimumMultipleStockSummary() {
      for (const fields of ['card', 'full'] as const) {
        const page = yield* catalogPage(fixture, { fields, productIds: ['p1'] });
        // Held stock includes both variants; orderability is evaluated separately for each.
        expect(page.products[0]?.variantSummary).toMatchObject({
          count: 2,
          firstOrderableQuantity: Option.some(50),
          stockOnHand: 400,
        });
        expect(page.products[0]?.availability).toBe('IN_STOCK');
        if (fields === 'full') {
          expect(page.products[0]?.variantRecords).toMatchObject([
            {
              availability: 'IN_STOCK',
              id: 'pieces',
              minimumQuantity: 50,
              orderQuantityMode: 'MINIMUM_MULTIPLE',
              packageQuantity: 500,
              stockOnHand: 200,
            },
            {
              availability: 'OUT_OF_STOCK',
              id: 'legacy',
              minimumQuantity: 50,
              packageQuantity: 500,
              stockOnHand: 200,
            },
          ]);
        }
      }
      const searched = yield* catalogPage(fixture, { fields: 'card', q: 'pieces' });
      expect(searched.products[0]?.searchMatch).toMatchObject({
        kind: 'single',
        variant: {
          availability: 'IN_STOCK',
          minimumQuantity: 50,
          orderQuantityMode: 'MINIMUM_MULTIPLE',
          packageQuantity: 500,
          stockOnHand: 200,
        },
      });
      const legacy = yield* catalogPage(fixture, { fields: 'card', q: 'legacy' });
      expect(legacy.products[0]?.searchMatch).toMatchObject({
        kind: 'single',
        variant: {
          availability: 'OUT_OF_STOCK',
          minimumQuantity: 50,
          packageQuantity: 500,
          stockOnHand: 200,
        },
      });
    }),
  );
});

// ------------------------------------------------------------------------------------------------ markets

const MARKET_ID = Schema.decodeUnknownSync(MarketIdSchema)(randomUUID());
const UNKNOWN_MARKET_ID = Schema.decodeUnknownSync(MarketIdSchema)(randomUUID());
const marketNow = DateTime.makeUnsafe('2026-11-01T10:00:00.000Z');
const decodeMarketCommand = Schema.decodeUnknownSync(Schema.Union(merchandiseMarketCommandSchemas));
type MarketCommandInput = (typeof merchandiseMarketCommandSchemas)[number]['Encoded'];
/** EUR at half the CZK gross, rounded to whole cents: every converted price is easy to check by hand. */
const halfPriceMarket = {
  _tag: 'ConfigureMarket',
  currency: 'EUR',
  exchangeRate: '0.5',
  marketCode: 'TEST-EU',
  marketId: MARKET_ID,
  offerMode: 'WHOLE_CATALOGUE',
  roundingMinor: 1,
} satisfies MarketCommandInput;

const runMarketCommand = ({ db, scope }: MerchandiseFixture, input: MarketCommandInput) =>
  db.transaction((transaction) => applyMarketCommand(transaction, scope, decodeMarketCommand(input), marketNow));

/** Storefront card listing restricted to the market (`marketId` resolved the way persistence resolves it). */
const marketPage = (fixture: MerchandiseFixture, marketId: string, query: StorefrontCatalogQueryInput = {}) =>
  Effect.gen(function* marketCatalogPage() {
    const market = yield* loadMarket(fixture.db, fixture.scope, marketId);
    return yield* storefrontProducts(fixture.db, fixture.scope, {
      market: catalogMarketScope(fixture.scope, market),
      query: yield* Schema.decodeEffect(StorefrontCatalogQuerySchema)({ fields: 'card', ...query }),
    });
  });
const marketIds = (fixture: MerchandiseFixture, marketId: string, query: StorefrontCatalogQueryInput = {}) =>
  marketPage(fixture, marketId, query).pipe(Effect.map(staffProductIds));

it.live('a card, a search offer and the product page show one „from“ price at the first orderable quantity', () => {
  // Variant `bulk` sells from 100 pieces, where its 100-piece break applies (80 Kč net); `loose` sells by the piece at
  // 90 Kč net. The cheapest price anyone can pay per piece is the break's: 96,80 Kč with VAT, not bulk's base 121 Kč.
  const bulkTiers = [
    { minimumQuantity: 1, priceExcludingVatMinor: 10_000, priceMinor: 12_100 },
    { minimumQuantity: 100, priceExcludingVatMinor: 8000, priceMinor: 9680 },
  ];
  const state = decodeState({
    ...catalogInput,
    products: catalogInput.products.map((product) =>
      product.id === 'p1'
        ? {
            ...product,
            variants: [
              {
                attributes: '',
                id: 'bulk',
                minimumQuantity: 100,
                name: 'Balení 100 ks',
                priceMinor: 10_000,
                priceTiers: bulkTiers,
                sku: 'P1-BULK',
              },
              { attributes: '', id: 'loose', name: 'Po kusech', priceMinor: 9000, sku: 'P1-LOOSE' },
            ],
          }
        : product,
    ),
  });
  const sroubShopEur = { ...halfPriceMarket, exchangeRate: '0.04', marketCode: 'SROUB-SK', roundingMinor: 10 };
  return withMerchandise(state, (fixture) =>
    Effect.gen(function* fromPriceAtFirstOrder() {
      yield* runMarketCommand(fixture, { ...sroubShopEur, expectedRevision: 0 });
      // CZK: the card's „from“ is the lowest price at a first orderable quantity, the price bulk's page shows.
      const {
        products: [czkCard],
      } = yield* catalogPage(fixture, { fields: 'card', productIds: ['p1'] });
      const {
        products: [czkFull],
      } = yield* catalogPage(fixture, { fields: 'full', productIds: ['p1'] });
      expect(czkCard?.variantSummary?.minGrossPriceMinor).toEqual(Option.some(9680));
      expect(czkCard?.variantSummary?.minNetPriceMinor).toEqual(Option.some(8000));
      expect(czkCard?.grossPriceMinor).toBe(9680);
      expect(czkFull?.variantRecords?.map((variant) => variant.grossPriceMinor)).toEqual([9680, 10_890]);
      // ŠroubShop EUR (0.04, 0,10 € step): 80 Kč net × 0.04 × 1.21 = 3,872 € → 3,90 €, charged as the net 3,22 €; the
      // card, the summary and bulk's page show the same 3,90 €; loose: 90 Kč → 4,356 € → 4,40 €.
      const {
        products: [eurCard],
      } = yield* marketPage(fixture, MARKET_ID, { fields: 'card', productIds: ['p1'] });
      const {
        products: [eurFull],
      } = yield* marketPage(fixture, MARKET_ID, { fields: 'full', productIds: ['p1'] });
      expect(eurCard?.variantSummary?.minGrossPriceMinor).toEqual(Option.some(390));
      expect(eurCard?.grossPriceMinor).toBe(390);
      expect(eurFull?.variantRecords?.map((variant) => [variant.priceMinor, variant.grossPriceMinor])).toEqual([
        [marketNetMinor(10_000, sroubShopEur, 21), 390],
        [marketNetMinor(9000, sroubShopEur, 21), 440],
      ]);
      expect(marketNetMinor(8000, sroubShopEur, 21)).toBe(322);
    }),
  );
});

it.live('round-trips USD and rejects malformed market currency codes in storage', () =>
  onCatalog((fixture) =>
    Effect.gen(function* marketCurrency() {
      yield* runMarketCommand(fixture, { ...halfPriceMarket, currency: 'USD', expectedRevision: 0 });
      const stored = yield* loadMarket(fixture.db, fixture.scope, MARKET_ID);
      expect(Option.getOrThrow(stored).currency).toBe('USD');
      expect(() => decodeMarketCommand({ ...halfPriceMarket, currency: 'ZZZ' })).toThrow();
      const rejected = yield* writeMarketSettings(
        fixture.db,
        fixture.scope,
        { ...halfPriceMarket, currency: 'ZZZ', revision: 2 },
        marketNow,
      ).pipe(Effect.flip);
      expect(rejected.reason).toBeTruthy();
      const failure = yield* fixture.db
        .update(marketSettings)
        .set({ currency: 'usd' })
        .where(whereScope(marketSettings, fixture.scope))
        .pipe(Effect.flip);
      expect(findPostgresFailure(failure, ({ code }) => code === '23514')).toEqual(
        Option.some({ code: '23514', constraint: 'demo_merchandise_market_currency' }),
      );
      expect(Option.getOrThrow(yield* loadMarket(fixture.db, fixture.scope, MARKET_ID)).currency).toBe('USD');
    }),
  ),
);

it.live('lists only the products a market offers, with every price in the market currency', () =>
  onCatalog((fixture) =>
    Effect.gen(function* marketCatalog() {
      const configured = yield* runMarketCommand(fixture, { ...halfPriceMarket, expectedRevision: 0 });
      expect(configured.marketRevision).toBe(1);
      yield* runMarketCommand(fixture, {
        _tag: 'SetProductMarketOffer',
        marketId: MARKET_ID,
        offered: false,
        productId: 'p2',
      });
      // WHOLE_CATALOGUE: everything published except the withdrawn product, in every storefront mode.
      expect(yield* marketIds(fixture, MARKET_ID)).toEqual(['p1', 'p3']);
      expect(yield* marketIds(fixture, MARKET_ID, { label: 'sale' })).toEqual([]);
      expect(yield* marketIds(fixture, MARKET_ID, { productIds: ['p2', 'p3'] })).toEqual(['p3']);
      expect(yield* marketIds(fixture, MARKET_ID, { featured: true })).toEqual(['p3', 'p1']);
      expect(yield* marketIds(fixture, MARKET_ID, { categorySlug: 'srouby' })).toEqual(['p1', 'p3']);
      // Prices: the market net of the CZK net (× 0.5, its gross on the 1-cent step); full pages convert variants too.
      const czkPage = yield* catalogPage(fixture, { fields: 'full', productIds: ['p1'] });
      const eurPage = yield* marketPage(fixture, MARKET_ID, { fields: 'full', productIds: ['p1'] });
      const [czkProduct] = czkPage.products;
      const [eurProduct] = eurPage.products;
      expect(eurProduct?.currentPriceMinor).toBe(
        marketNetMinor(czkProduct?.currentPriceMinor ?? -1, halfPriceMarket, 21),
      );
      expect(eurProduct?.variantRecords?.map((variant) => variant.grossPriceMinor)).toEqual(
        czkProduct?.variantRecords?.map((variant) => marketGrossMinor(variant.priceMinor, halfPriceMarket, 21)),
      );
      expect(eurProduct?.variantSummary?.minGrossPriceMinor).toEqual(Option.some(61));
      // Price bounds are market-currency amounts: 61 (p1) passes, 18 (p3: 36 Kč) does not.
      expect(yield* marketIds(fixture, MARKET_ID, { minMinor: 50 })).toEqual(['p1']);
      expect(yield* marketIds(fixture, MARKET_ID, { maxMinor: 60 })).toEqual(['p3']);
      // A market without settings offers nothing.
      expect((yield* marketPage(fixture, UNKNOWN_MARKET_ID)).total).toBe(0);
      // The staff views: exception counts, the exception page, the product's markets.
      const [market] = yield* listMarkets(fixture.db, fixture.scope);
      expect(market).toMatchObject({
        exceptionCounts: { notOffered: 1, offered: 0 },
        exchangeRate: '0.5',
        marketCode: 'TEST-EU',
        revision: 1,
      });
      expect(yield* marketExceptionPage(fixture.db, fixture.scope, { marketId: MARKET_ID })).toEqual({
        items: [{ name: 'Podložka', offered: false, productId: 'p2', sku: 'P2' }],
        marketId: MARKET_ID,
        total: 1,
      });
      const [p2Market] = yield* productMarketRows(fixture.db, fixture.scope, 'p2');
      expect(p2Market?.exception).toEqual(Option.some(false));
    }),
  ),
);

it.live('keeps variant search behind the existing market offer and currency price gates', () =>
  withMerchandise(variantSearchState, (fixture) =>
    Effect.gen(function* marketVariantSearch() {
      yield* runMarketCommand(fixture, halfPriceMarket);
      for (const q of ['SKU-enabled', 'SKU-legacy']) {
        expect(yield* marketIds(fixture, MARKET_ID, { maxMinor: 61, minMinor: 61, q })).toEqual(['p1']);
        expect(yield* marketIds(fixture, MARKET_ID, { minMinor: 62, q })).toEqual([]);
        expect(yield* marketIds(fixture, MARKET_ID, { maxMinor: 60, q })).toEqual([]);
        expect(yield* marketIds(fixture, UNKNOWN_MARKET_ID, { q })).toEqual([]);
      }
      expect(yield* marketIds(fixture, MARKET_ID, { q: 'SKU-disabled' })).toEqual([]);
      yield* runMarketCommand(fixture, {
        _tag: 'SetProductMarketOffer',
        marketId: MARKET_ID,
        offered: false,
        productId: 'p1',
      });
      expect(yield* marketIds(fixture, MARKET_ID, { q: 'SKU-enabled' })).toEqual([]);
    }),
  ),
);

it.live('switches a market to selected products, guards its revision and removes it with its exceptions', () =>
  onCatalog((fixture) =>
    Effect.gen(function* marketLifecycle() {
      yield* runMarketCommand(fixture, halfPriceMarket);
      yield* runMarketCommand(fixture, {
        _tag: 'SetMarketProductOffers',
        marketId: MARKET_ID,
        offered: false,
        productIds: ['p2'],
      });
      // The new default (not offered) makes the p2 exception redundant: it is dropped.
      const switched = yield* runMarketCommand(fixture, {
        ...halfPriceMarket,
        expectedRevision: 1,
        offerMode: 'SELECTED_PRODUCTS',
      });
      expect(switched.marketRevision).toBe(2);
      expect((yield* marketExceptionPage(fixture.db, fixture.scope, { marketId: MARKET_ID })).total).toBe(0);
      expect(yield* marketIds(fixture, MARKET_ID)).toEqual([]);
      yield* runMarketCommand(fixture, {
        _tag: 'SetMarketProductOffers',
        marketId: MARKET_ID,
        offered: true,
        productIds: ['p3'],
      });
      expect(yield* marketIds(fixture, MARKET_ID)).toEqual(['p3']);
      // Offering the default again stores nothing.
      yield* runMarketCommand(fixture, {
        _tag: 'SetProductMarketOffer',
        marketId: MARKET_ID,
        offered: false,
        productId: 'p1',
      });
      expect((yield* listMarkets(fixture.db, fixture.scope))[0]?.exceptionCounts).toEqual({
        notOffered: 0,
        offered: 1,
      });
      const stale = yield* runMarketCommand(fixture, { ...halfPriceMarket, expectedRevision: 1 }).pipe(Effect.flip);
      expect(Schema.is(MerchandiseRevisionConflict)(stale)).toBe(true);
      const missingProduct = yield* runMarketCommand(fixture, {
        _tag: 'SetProductMarketOffer',
        marketId: MARKET_ID,
        offered: true,
        productId: 'nope',
      }).pipe(Effect.flip);
      expect(Schema.is(MerchandiseNotFound)(missingProduct)).toBe(true);
      yield* runMarketCommand(fixture, { _tag: 'RemoveMarket', marketId: MARKET_ID });
      expect(yield* listMarkets(fixture.db, fixture.scope)).toEqual([]);
      expect((yield* marketExceptionPage(fixture.db, fixture.scope, { marketId: MARKET_ID })).total).toBe(0);
      const removedAgain = yield* runMarketCommand(fixture, { _tag: 'RemoveMarket', marketId: MARKET_ID }).pipe(
        Effect.flip,
      );
      expect(Schema.is(MerchandiseNotFound)(removedAgain)).toBe(true);
    }),
  ),
);

it.live('refuses a product offer saved over a newer offer change, and keeps calls without the read offer working', () =>
  onCatalog((fixture) =>
    Effect.gen(function* staleOffer() {
      yield* runMarketCommand(fixture, halfPriceMarket);
      const offer = { _tag: 'SetProductMarketOffer', marketId: MARKET_ID, productId: 'p2' } as const;
      // Read as offered (whole catalogue), withdrawn against that read: accepted.
      yield* runMarketCommand(fixture, { ...offer, expectedOffered: true, offered: false });
      expect(yield* marketIds(fixture, MARKET_ID)).toEqual(['p1', 'p3']);
      // A second editor still holds the old read (offered) and saves over the withdrawal: refused, nothing written.
      const stale = yield* runMarketCommand(fixture, { ...offer, expectedOffered: true, offered: true }).pipe(
        Effect.flip,
      );
      expect(Schema.is(MerchandiseRevisionConflict)(stale)).toBe(true);
      expect(yield* marketIds(fixture, MARKET_ID)).toEqual(['p1', 'p3']);
      // Without the read offer (agents, seed scripts) the command sets the offer as before.
      yield* runMarketCommand(fixture, { ...offer, offered: true });
      expect(yield* marketIds(fixture, MARKET_ID)).toContain('p2');
    }),
  ),
);

const marketActor = {
  principalId: '20000000-0000-4000-8000-000000000002',
  tenantId: '20000000-0000-4000-8000-000000000001',
};
const decodeOrderCommand = Schema.decodeUnknownSync(MerchandiseCommandSchema);

/** PlaceStorefrontOrder the way persistence runs it, with the market context read from the market tables. */
const placeMarketOrder = (
  fixture: MerchandiseFixture,
  overrides: { readonly expectedUnitPriceMinor: number; readonly marketId: string },
) =>
  fixture.db.transaction((transaction) =>
    Effect.gen(function* placeOrderInMarket() {
      const command = decodeOrderCommand({
        _tag: 'PlaceStorefrontOrder',
        clientRequestId: `client-${randomUUID()}`,
        contact: { email: 'jana@example.cz', name: 'Jana Nováková' },
        deliveryAddress: { city: 'Bratislava', postalCode: '81101', street: 'Hlavná 1' },
        expectedShippingPriceMinor: 6450,
        lines: [
          { expectedUnitPriceMinor: overrides.expectedUnitPriceMinor, productId: 'p1', quantity: 2, variantId: 'v1' },
        ],
        marketId: overrides.marketId,
        partyId: 'test-customer-party',
        shippingMethod: 'PPL',
      });
      if (!Predicate.isTagged(command, 'PlaceStorefrontOrder') || command.marketId === undefined) {
        return yield* Effect.die('The fixture command must be a market storefront order');
      }
      const head = yield* loadHead(transaction, fixture.scope, { lock: true });
      if (head === undefined) {
        return yield* Effect.die('missing head');
      }
      const resourceId = `order-${randomUUID()}`;
      const working = yield* loadWorkingSet(transaction, fixture.scope, head, workingSetRequestOf(command, resourceId));
      const market = yield* loadOrderMarketContext(
        transaction,
        fixture.scope,
        command.marketId,
        command.lines.map((line) => line.productId),
      );
      const change = yield* evolveMerchandiseState(working.state, command, {
        actor: marketActor,
        market,
        now: marketNow,
        resourceId,
        tax: TEST_TAX,
      });
      if (change.state !== working.state) {
        yield* persistChange(transaction, fixture.scope, working, change.state, marketNow, TEST_RATES, {});
      }
      return { resourceId, result: change.storefrontOrder };
    }),
  );

it.live('PlaceStorefrontOrder in a market reprices, rejects what the market does not offer and stores the market', () =>
  onCatalog((fixture) =>
    Effect.gen(function* marketOrder() {
      yield* runMarketCommand(fixture, halfPriceMarket);
      // Net first: a CZK net expectation (100) is a changed price in the EUR market (net 50).
      const stale = yield* placeMarketOrder(fixture, { expectedUnitPriceMinor: 100, marketId: MARKET_ID });
      expect(stale.result?.outcome).toBe('REJECTED');
      expect(stale.result?.issues[0]).toMatchObject({ code: 'PRICE_CHANGED', currentUnitPriceMinor: 50 });
      const unknown = yield* placeMarketOrder(fixture, { expectedUnitPriceMinor: 50, marketId: UNKNOWN_MARKET_ID });
      expect(unknown.result?.issues[0]?.code).toBe('MARKET_UNAVAILABLE');
      const placed = yield* placeMarketOrder(fixture, { expectedUnitPriceMinor: 50, marketId: MARKET_ID });
      expect(placed.result?.outcome).toBe('PLACED');
      expect(placed.result?.shippingPriceMinor).toBe(6450);
      // One VAT at 21 % over every net: goods 2 × 0,50 € = 1,00 € plus the net in the 64,50 € tariff (53,31 €) is
      // 54,31 €; VAT 11,41 € (11,4051 rounded half-up); total 65,72 €, 0,02 € above goods gross + tariff.
      expect(placed.result?.totalMinor).toBe(6572);
      expect(placed.result?.market).toEqual({
        configured: true,
        currency: 'EUR',
        marketCode: 'TEST-EU',
        marketId: MARKET_ID,
      });
      // The order read decodes the stored document: the market snapshot survives the round trip.
      const page = yield* orderPage(
        fixture.db,
        fixture.scope,
        yield* Schema.decodeEffect(RecordsViewSchema)({ ordersLimit: 10 }),
      );
      const stored = page.orders.find((order) => order.id === placed.resourceId);
      expect(stored?.market).toEqual({
        currency: 'EUR',
        exchangeRate: '0.5',
        marketCode: 'TEST-EU',
        marketId: MARKET_ID,
        roundingMinor: 1,
      });
      expect(stored?.lines[0]?.unitPriceMinor).toBe(50);
      // Withdrawn from the market: nothing is saved.
      yield* runMarketCommand(fixture, {
        _tag: 'SetProductMarketOffer',
        marketId: MARKET_ID,
        offered: false,
        productId: 'p1',
      });
      const withdrawn = yield* placeMarketOrder(fixture, { expectedUnitPriceMinor: 50, marketId: MARKET_ID });
      expect(withdrawn.result?.issues).toEqual([
        expect.objectContaining({ code: 'NOT_OFFERED_IN_MARKET', productId: 'p1', variantId: 'v1' }),
      ]);
      expect(
        (yield* orderPage(
          fixture.db,
          fixture.scope,
          yield* Schema.decodeEffect(RecordsViewSchema)({ ordersLimit: 10 }),
        )).orders,
      ).toHaveLength(page.orders.length);
    }),
  ),
);

// ------------------------------------------------------------------------------------------------ current search inclusion and compact leaf evidence

it.live('counts only families with a single eligible leaf covering all remaining technical words before paging', () => {
  const state = decodeState({
    ...catalogInput,
    products: ['split', 'together'].map((id) => ({
      ...catalogInput.products[0],
      description: 'DIN 7997',
      id,
      localized: { en: { name: 'Screw' } },
      name: id,
      // The base fixture says 'nerez A2'. Only leaves may supply the alloy in this test.
      parameters: [{ label: 'Materiál', unit: '', value: 'nerez' }],
      sku: id,
      variants: [
        {
          ...searchVariant(`${id}-size`),
          attributes: id === 'split' ? 'A4' : 'A2',
          description: 'ISO 123',
          localized: { sk: { name: 'Skrutka' } },
          name: '5 × 10',
          parameters: [{ label: 'Norma', unit: '', value: 'ČSN 456' }],
        },
        { ...searchVariant(`${id}-other`), attributes: 'A2', name: '5 × 20' },
      ],
    })),
  });
  return withMerchandise(state, (fixture) =>
    Effect.gen(function* technicalSearchPage() {
      // Both families match the shared parent material, but the split family has A2 only on 5 × 20.
      expect(yield* idsOf(fixture, { q: 'screw nerez 5x10' })).toEqual(['split', 'together']);
      expect(yield* idsOf(fixture, { q: '5x10 A4' })).toEqual(['split']);
      for (const size of ['5x10', '5 × 10', '5 x 10', '5×10']) {
        const q = `screw DIN7997 ${size} A2 skrutka iso123 csn456`;
        const page = yield* catalogPage(fixture, { fields: 'card', pageSize: 1, q });
        expect([page.total, staffProductIds(page)]).toEqual([1, ['together']]);
        expect(page.products[0]?.searchMatch).toMatchObject({
          kind: 'single',
          variant: { id: 'variant-together-size' },
        });
      }
    }),
  );
});

const attributionState = decodeState({
  ...catalogInput,
  products: [
    {
      ...catalogInput.products[0],
      name: 'Family',
      parameters: [],
      sku: 'BASE',
      variants: [
        { ...searchVariant('exact'), name: 'Steel needle', sku: 'EXACT' },
        {
          ...searchVariant('long'),
          name: 'Long needle',
          parameters: [{ label: 'Size', unit: '', value: 'M8' }],
          sku: 'EXACT-LONG',
        },
        { ...searchVariant('dup-a'), sku: 'DUP' },
        { ...searchVariant('dup-b'), sku: 'DUP' },
        { ...searchVariant('zero'), priceMinor: 0, sku: 'FREE' },
        { ...searchVariant('inactive', Option.some(false)), sku: 'EXACT' },
        { attributes: 'info-only', name: 'Informational' },
      ],
    },
  ],
});

it.live('attributes all words to one leaf while preserving exact SKU priority and duplicate SKU multiplicity', () =>
  withMerchandise(attributionState, (fixture) =>
    Effect.gen(function* compactAttribution() {
      const exact = yield* catalogPage(fixture, { fields: 'card', q: 'EXACT' });
      expect(exact.products[0]?.searchMatch).toMatchObject({
        kind: 'single',
        variant: { id: 'variant-exact', sku: 'EXACT' },
      });
      const duplicate = yield* catalogPage(fixture, { fields: 'card', q: 'DUP' });
      expect(duplicate.products[0]?.searchMatch).toEqual({ count: 2, kind: 'multiple' });
      const multiple = yield* catalogPage(fixture, { fields: 'card', q: 'needle' });
      expect(multiple.products[0]?.searchMatch).toEqual({ count: 2, kind: 'multiple' });
      expect((yield* catalogPage(fixture, { fields: 'card', q: 'Family' })).products[0]?.searchMatch).toEqual({
        kind: 'product',
      });
      for (const q of ['Family EXACT', 'needle M8']) {
        const page = yield* catalogPage(fixture, { fields: 'card', q });
        expect(page.total).toBe(1);
        expect(page.products[0]?.searchMatch).toMatchObject(
          q === 'Family EXACT' ? { count: 2, kind: 'multiple' } : { kind: 'single', variant: { id: 'variant-long' } },
        );
      }
      expect(yield* idsOf(fixture, { q: 'info-only' })).toEqual([]);
      expect((yield* catalogPage(fixture, { fields: 'card', q: 'FREE' })).products[0]?.searchMatch).toMatchObject({
        kind: 'single',
        variant: { grossPriceMinor: 0, id: 'variant-zero', priceMinor: 0 },
      });
      expect((yield* catalogPage(fixture, { fields: 'card', q: '  ' })).products[0]?.searchMatch).toBeUndefined();
    }),
  ),
);

it.live('returns onlyVariant only for the whole active sellable singleton set and never fabricates attribution', () => {
  const state = decodeState({
    ...catalogInput,
    products: [
      {
        ...catalogInput.products[0],
        name: 'Family',
        variants: [
          searchVariant('only'),
          searchVariant('inactive', Option.some(false)),
          { attributes: 'info-only', name: 'Informational' },
          { attributes: '', id: 'no-price', name: 'No price' },
        ],
      },
    ],
  });
  return withMerchandise(state, (fixture) =>
    Effect.gen(function* onlyVariantEvidence() {
      expect((yield* catalogPage(fixture, { fields: 'card', q: 'Family' })).products[0]?.searchMatch).toMatchObject({
        kind: 'product',
        onlyVariant: { id: 'variant-only' },
      });
      expect(yield* idsOf(fixture, { q: 'info-only' })).toEqual([]);
    }),
  );
});

it.live('produces exact evidence for every page group beyond eight without reading any group history blobs', () => {
  const state = decodeState({
    ...catalogInput,
    products: Array.from({ length: 10 }, (_, index) => ({
      ...catalogInput.products[0],
      id: `group-${index}`,
      name: `Group ${index}`,
      sku: `GROUP-${index}`,
      variants: [{ ...searchVariant(`chosen-${index}`), sku: 'NEEDLE' }, searchVariant(`other-${index}`)],
    })),
  });
  return withMerchandise(state, (fixture) =>
    Effect.gen(function* allPageGroupsCompact() {
      // Public leaf presentation must not hydrate either selected or unselected private history arrays.
      yield* fixture.db
        .update(productVariants)
        .set({
          document: sql`jsonb_set(${productVariants.document}, '{priceHistory}', '"must not hydrate private history"'::jsonb)`,
        })
        .where(whereScope(productVariants, fixture.scope));
      const page = yield* catalogPage(fixture, { fields: 'card', pageSize: 10, q: 'NEEDLE' });
      expect([page.total, page.products.length]).toEqual([10, 10]);
      for (const product of page.products) {
        expect(product.searchMatch).toMatchObject({ kind: 'single', variant: { sku: 'NEEDLE' } });
        expect(product.variantRecords).toBeUndefined();
        const wire = JSON.stringify(product.searchMatch);
        for (const key of ['priceHistory', 'priceTiers', 'parameters', 'attributes', 'variants']) {
          expect(wire.includes(`"${key}"`)).toBe(false);
        }
      }
    }),
  );
});

const compactTier = (priceMinor: number) => [
  { minimumQuantity: 1, priceExcludingVatMinor: priceMinor - 10, priceMinor },
];

it.live('selects singleton documents and tiers by product-position pairs, never a cross-product variant id set', () => {
  const state = decodeState({
    ...catalogInput,
    movements: [],
    products: [
      {
        ...catalogInput.products[0],
        id: 'pair-a',
        name: 'Pair A',
        sku: 'PAIR-A',
        variants: [
          { ...searchVariant('a'), id: 'reused-id', priceTiers: compactTier(111), sku: 'NEEDLE' },
          { ...searchVariant('a-other'), priceTiers: compactTier(999) },
        ],
      },
      {
        ...catalogInput.products[0],
        id: 'pair-b',
        name: 'Pair B',
        sku: 'PAIR-B',
        variants: [
          { ...searchVariant('b-other'), priceTiers: compactTier(888) },
          { ...searchVariant('b'), id: 'reused-id', priceTiers: compactTier(222), sku: 'NEEDLE' },
        ],
      },
    ],
  });
  return withMerchandise(state, (fixture) =>
    Effect.gen(function* selectedSearchPairs() {
      const page = yield* catalogPage(fixture, { fields: 'card', q: 'NEEDLE' });
      expect(page.products.map((product) => product.searchMatch)).toMatchObject([
        { kind: 'single', variant: { displayPriceExcludingVatMinor: 101, grossPriceMinor: 111, id: 'reused-id' } },
        { kind: 'single', variant: { displayPriceExcludingVatMinor: 212, grossPriceMinor: 222, id: 'reused-id' } },
      ]);
    }),
  );
});

it.live(
  'keeps compact singleton offers in the resolved market with post-conversion display-net and fresh leaf fields',
  () => {
    const state = decodeState({
      ...catalogInput,
      movements: [{ ...catalogInput.movements[0], variantId: 'variant-leaf' }],
      products: [
        {
          ...catalogInput.products[0],
          variants: [
            {
              ...searchVariant('leaf'),
              imageSrc: 'media:leaf-image',
              minimumQuantity: 3,
              packageQuantity: 2,
              priceTiers: [
                { minimumQuantity: 1, priceExcludingVatMinor: 91, priceMinor: 121 },
                { minimumQuantity: 1, priceExcludingVatMinor: 70, priceMinor: 122 },
                { minimumQuantity: 2, priceExcludingVatMinor: 50, priceMinor: 124 },
              ],
              sku: 'LEAF',
              sourceUnit: 'm',
            },
            searchVariant('other'),
          ],
        },
      ],
    });
    return withMerchandise(state, (fixture) =>
      Effect.gen(function* compactMarketOffer() {
        yield* runMarketCommand(fixture, { ...halfPriceMarket, roundingMinor: 10 });
        const page = yield* marketPage(fixture, MARKET_ID, { q: 'LEAF' });
        // Net first: the first orderable quantity (4) reaches the minimum-2 tier, net 50 Kč -> 25 euro cents, plus 21 %
        // = 30,25 -> 30 on the 10-cent step, which the net 25 gives exactly; never the converted CZK gross (124 -> 60).
        expect(page.products[0]?.searchMatch).toMatchObject({
          kind: 'single',
          variant: {
            currency: 'EUR',
            displayPriceExcludingVatMinor: 25,
            grossPriceMinor: 30,
            id: 'variant-leaf',
            imageSrc: 'media:leaf-image',
            minimumQuantity: 3,
            packageQuantity: 2,
            priceMinor: 50,
            sourceUnit: 'm',
            stockOnHand: 5,
          },
        });
        const full = yield* marketPage(fixture, MARKET_ID, {
          fields: 'full',
          productIds: ['p1'],
          variantIds: ['variant-leaf'],
        });
        expect(full.products[0]?.variantRecords?.[0]).toMatchObject({
          grossPriceMinor: 30,
          priceMinor: 50,
          stockOnHand: 5,
        });
        expect((yield* marketPage(fixture, UNKNOWN_MARKET_ID, { q: 'LEAF' })).products).toEqual([]);
        yield* runMarketCommand(fixture, {
          _tag: 'SetProductMarketOffer',
          marketId: MARKET_ID,
          offered: false,
          productId: 'p1',
        });
        expect((yield* marketPage(fixture, MARKET_ID, { q: 'LEAF' })).products).toEqual([]);
      }),
    );
  },
);

// ------------------------------------------------------------------------------------------------ historical inline-only public offering parity

const historicalInlineState = decodeState({
  ...catalogInput,
  movements: [{ ...catalogInput.movements[0], delta: 9, variantId: 'legacy-exact' }],
  orders: [],
  products: [
    {
      ...catalogInput.products[0],
      name: 'Legacy family',
      sku: 'LEGACY-PARENT',
      variants: [
        {
          attributes: 'small',
          id: 'legacy-exact',
          imageSrc: 'media:legacy-image',
          minimumQuantity: 3,
          name: 'Needle small',
          packageQuantity: 2,
          priceMinor: 100,
          priceTiers: [
            { minimumQuantity: 1, priceExcludingVatMinor: 91, priceMinor: 121 },
            { minimumQuantity: 1, priceExcludingVatMinor: 70, priceMinor: 122 },
            { minimumQuantity: 2, priceExcludingVatMinor: 50, priceMinor: 124 },
          ],
          sku: 'INLINE',
          sourceUnit: 'm',
        },
        { attributes: 'large', id: 'legacy-long', name: 'Needle large', priceMinor: 200, sku: 'INLINE-LONG' },
        { attributes: '', id: 'legacy-dup-a', name: 'Duplicate A', priceMinor: 300, sku: 'DUP' },
        { attributes: '', id: 'legacy-dup-b', name: 'Duplicate B', priceMinor: 400, sku: 'DUP' },
        { attributes: '', id: 'legacy-zero', name: 'Zero leaf', priceMinor: 0, sku: 'FREEINLINE' },
        { active: false, attributes: '', id: 'legacy-inactive', name: 'Inactive leaf', priceMinor: 500, sku: 'INLINE' },
        { attributes: 'informational-only', name: 'No identity or price' },
        { attributes: '', id: 'legacy-no-price', name: 'No price', sku: 'UNPRICED' },
        { attributes: '', name: 'No identity', priceMinor: 600, sku: 'NOIDENTITY' },
      ],
    },
  ],
});

/** Seed the historical canonical representation in this disposable fixture, not a live migration/write path. */
const installInlineOnly = (fixture: MerchandiseFixture, state: MerchandiseState) =>
  Effect.gen(function* installHistoricalInlineFixture() {
    const encoded = encodeState(state);
    yield* Effect.forEach(
      encoded.products,
      (product) =>
        fixture.db
          .update(products)
          .set({ document: product })
          .where(and(whereScope(products, fixture.scope), eq(products.id, product.id))),
      { concurrency: 1, discard: true },
    );
    yield* fixture.db
      .delete(priceTiers)
      .where(and(whereScope(priceTiers, fixture.scope), sql`${priceTiers.variantPosition} >= 0`));
    yield* fixture.db.delete(productVariants).where(whereScope(productVariants, fixture.scope));
    expect(
      yield* fixture.db
        .select({ id: productVariants.variantId })
        .from(productVariants)
        .where(whereScope(productVariants, fixture.scope)),
    ).toEqual([]);
  });

const withInlineOnly = <A, E>(state: MerchandiseState, run: (fixture: MerchandiseFixture) => Effect.Effect<A, E>) =>
  withMerchandise(state, (fixture) => installInlineOnly(fixture, state).pipe(Effect.andThen(() => run(fixture))));

const approvedInlineLeaf = (page: StorefrontProductPage, id: string) => {
  const leaf = page.products[0]?.variantRecords?.find((variant) => variant.id === id);
  if (leaf === undefined) {
    expect.unreachable('The unchanged explicit full owner contract must expose this real fixture leaf');
  }
  return leaf;
};

it.live(
  'historical inline-only full and cart contracts expose actual identified priced leaves without normalized rows',
  () =>
    withInlineOnly(historicalInlineState, (fixture) =>
      Effect.gen(function* canonicalInlineFullOffer() {
        const full = yield* catalogPage(fixture, { fields: 'full', productIds: ['p1'] });
        const leaf = approvedInlineLeaf(full, 'legacy-exact');
        // Minimum 3 in packages of 2: the smallest order is 4, which reaches the break from 2 (net 50, 124), and that
        // is what checkout charges (`grossForQuantity`); the first stored tier (121, from 1) is a price nobody can pay.
        expect(leaf).toMatchObject({
          active: true,
          grossPriceMinor: 124,
          id: 'legacy-exact',
          imageSrc: 'media:legacy-image',
          minimumQuantity: 3,
          name: 'Needle small',
          packageQuantity: 2,
          priceMinor: 100,
          sku: 'INLINE',
          sourceUnit: 'm',
          unit: 'm',
        });
        // Observe the approved hydrator's actual source behavior, not a new compact stock fallback:
        // the product ledger has 9, but without normalized variant stock the full leaf is unavailable.
        expect(full.products[0]?.stockOnHand).toBe(9);
        expect([leaf.stockOnHand, leaf.availability]).toEqual([0, 'OUT_OF_STOCK']);
        expect(full.products[0]?.variantRecords?.filter((variant) => variant.active)).toHaveLength(5);
        const cart = yield* catalogPage(fixture, { fields: 'full', productIds: ['p1'], variantIds: ['legacy-exact'] });
        expect(cart.products[0]?.variantRecords).toEqual([leaf]);
      }),
    ),
);

it.live('historical inline-only compact exact leaf preserves the unchanged full public offer', () =>
  withInlineOnly(historicalInlineState, (fixture) =>
    Effect.gen(function* compactInlineExactOffer() {
      const full = yield* catalogPage(fixture, { fields: 'full', productIds: ['p1'] });
      const leaf = approvedInlineLeaf(full, 'legacy-exact');
      const compact = yield* catalogPage(fixture, { fields: 'card', q: 'INLINE' });
      expect(compact.total).toBe(1);
      expect(compact.products[0]?.variantRecords).toBeUndefined();
      expect(compact.products[0]?.searchMatch).toMatchObject({
        kind: 'single',
        variant: {
          availability: leaf.availability,
          currency: 'CZK',
          grossPriceMinor: leaf.grossPriceMinor,
          id: leaf.id,
          imageSrc: leaf.imageSrc,
          minimumQuantity: leaf.minimumQuantity,
          name: leaf.name,
          packageQuantity: leaf.packageQuantity,
          priceMinor: leaf.priceMinor,
          sku: leaf.sku,
          sourceUnit: leaf.sourceUnit,
          stockOnHand: leaf.stockOnHand,
          unit: leaf.unit,
        },
      });
      const wire = JSON.stringify(compact.products[0]?.searchMatch);
      for (const key of ['priceHistory', 'priceTiers', 'parameters', 'attributes', 'variants']) {
        expect(wire.includes(`"${key}"`)).toBe(false);
      }
    }),
  ),
);

it.live(
  'historical inline-only ambiguity, duplicate SKUs, zero price and whole-set fallback follow the full contract',
  () =>
    withInlineOnly(historicalInlineState, (fixture) =>
      Effect.gen(function* compactInlineMultiplicity() {
        const full = yield* catalogPage(fixture, { fields: 'full', productIds: ['p1'] });
        const duplicateCount = full.products[0]?.variantRecords?.filter(
          (variant) => variant.active && variant.sku === 'DUP',
        ).length;
        expect(duplicateCount).toBe(2);
        expect((yield* catalogPage(fixture, { fields: 'card', q: 'DUP' })).products[0]?.searchMatch).toEqual({
          count: duplicateCount,
          kind: 'multiple',
        });
        expect((yield* catalogPage(fixture, { fields: 'card', q: 'needle' })).products[0]?.searchMatch).toEqual({
          count: 2,
          kind: 'multiple',
        });
        expect((yield* catalogPage(fixture, { fields: 'card', q: 'Legacy family' })).products[0]?.searchMatch).toEqual({
          kind: 'product',
        });
        const zero = approvedInlineLeaf(full, 'legacy-zero');
        expect(
          (yield* catalogPage(fixture, { fields: 'card', q: 'FREEINLINE' })).products[0]?.searchMatch,
        ).toMatchObject({
          kind: 'single',
          variant: {
            grossPriceMinor: zero.grossPriceMinor,
            id: zero.id,
            priceMinor: zero.priceMinor,
            stockOnHand: zero.stockOnHand,
          },
        });
      }),
    ),
);

const historicalOnlyState: MerchandiseState = {
  ...historicalInlineState,
  products: historicalInlineState.products.map((product) => ({
    ...product,
    variants: (product.variants ?? []).filter(
      (variant) =>
        variant.id === 'legacy-exact' ||
        variant.active === false ||
        variant.id === undefined ||
        variant.priceMinor === undefined,
    ),
  })),
};

it.live('historical inline-only onlyVariant comes from the entire genuine active full-detail set', () =>
  withInlineOnly(historicalOnlyState, (fixture) =>
    Effect.gen(function* compactInlineOnlyFallback() {
      const full = yield* catalogPage(fixture, { fields: 'full', productIds: ['p1'] });
      const active = full.products[0]?.variantRecords?.filter((variant) => variant.active);
      expect(active).toHaveLength(1);
      const leaf = approvedInlineLeaf(full, 'legacy-exact');
      const page = yield* catalogPage(fixture, { fields: 'card', q: 'Legacy family' });
      expect(page.products[0]?.searchMatch).toMatchObject({
        kind: 'product',
        onlyVariant: {
          grossPriceMinor: leaf.grossPriceMinor,
          id: leaf.id,
          priceMinor: leaf.priceMinor,
          stockOnHand: leaf.stockOnHand,
        },
      });
      expect(yield* idsOf(fixture, { q: 'informational-only' })).toEqual([]);
    }),
  ),
);

const historicalUnavailableState: MerchandiseState = {
  ...historicalInlineState,
  products: historicalInlineState.products.map((product) => ({
    ...product,
    variants: (product.variants ?? []).filter(
      (variant) => variant.id === undefined || variant.priceMinor === undefined,
    ),
  })),
};

it.live('historical inline-only missing identity or price has exact full-detail unavailability parity', () =>
  withInlineOnly(historicalUnavailableState, (fixture) =>
    Effect.gen(function* unavailableInlineIdentityOrPrice() {
      const full = yield* catalogPage(fixture, { fields: 'full', productIds: ['p1'] });
      expect(full.products[0]?.variantRecords).toBeUndefined();
      for (const q of ['UNPRICED', 'NOIDENTITY', 'informational-only']) {
        const compact = yield* catalogPage(fixture, { fields: 'card', q });
        expect(compact.total).toBe(0);
        expect(compact.products).toEqual([]);
      }
    }),
  ),
);

it.live('historical inline-only compact market offer equals full/cart conversion with post-rounding display net', () =>
  withInlineOnly(historicalInlineState, (fixture) =>
    Effect.gen(function* compactInlineMarketOffer() {
      yield* runMarketCommand(fixture, { ...halfPriceMarket, roundingMinor: 10 });
      const full = yield* marketPage(fixture, MARKET_ID, {
        fields: 'full',
        productIds: ['p1'],
        variantIds: ['legacy-exact'],
      });
      const leaf = approvedInlineLeaf(full, 'legacy-exact');
      // Net first, as in the compact singleton market offer: the shown gross is the converted tier net plus VAT.
      expect([leaf.grossPriceMinor, leaf.priceMinor]).toEqual([30, 50]);
      expect((yield* marketPage(fixture, MARKET_ID, { q: 'INLINE' })).products[0]?.searchMatch).toMatchObject({
        kind: 'single',
        variant: {
          availability: leaf.availability,
          currency: 'EUR',
          displayPriceExcludingVatMinor: 25,
          grossPriceMinor: leaf.grossPriceMinor,
          id: leaf.id,
          priceMinor: leaf.priceMinor,
          stockOnHand: leaf.stockOnHand,
        },
      });
      expect((yield* marketPage(fixture, UNKNOWN_MARKET_ID, { q: 'INLINE' })).products).toEqual([]);
      yield* runMarketCommand(fixture, {
        _tag: 'SetProductMarketOffer',
        marketId: MARKET_ID,
        offered: false,
        productId: 'p1',
      });
      expect((yield* marketPage(fixture, MARKET_ID, { q: 'INLINE' })).products).toEqual([]);
    }),
  ),
);
