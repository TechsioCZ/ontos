// Write paths of the normalized merchandise storage (merchandise-store.ts) against PostgreSQL: snapshot
// round-trip, and command writes that must touch only the rows the command changed.
import { randomUUID } from 'node:crypto';

import { loadDatabaseConnectionPair } from '@app/core-runtime';
import { PrincipalRefSchema } from '@app/core-runtime/permissions/principal-ref';
import { PgClient } from '@effect/sql-pg';
import { and, asc, eq, sql } from 'drizzle-orm';
import { Array as Arr, DateTime, Effect, Exit, Match, Order, Predicate, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { makeTestPgClient } from '../../../../packages/core-runtime/tests/support/database.ts';
import { raiseOrderNumberFloor } from '../../../../scripts/zerops/order-number-floor.mts';
import {
  MerchandiseCommandSchema,
  MerchandiseLifecycleConflict,
  MerchandiseNotFound,
} from '../../shared/actions/apply-command.ts';
import type { MerchandiseState } from '../../shared/apis/records.ts';
import { RecordsViewSchema } from '../../shared/apis/records.ts';
import { StorefrontCatalogQuerySchema } from '@app/merchandise-storefront-contracts/storefront-records';
import {
  CatalogChangeSchema,
  OrderSchema,
  ProductIdSchema,
  ProductSchema,
  ProductVariantSchema,
} from '@app/merchandise-storefront-contracts/merchandise-model';
import {
  catalogHeads,
  categories,
  orders,
  priceTiers,
  productVariants,
  products,
  stockMovements,
} from '../../src/database/schema.ts';
import {
  categoryTree,
  orderPage,
  productMovements,
  staffProducts,
  storefrontProducts,
} from '../../src/services/merchandise-queries.ts';
import {
  decodeOrderDocument,
  loadHead,
  loadWorkingSet,
  persistChange,
  productRowsOf,
  readSnapshot,
  replaceSnapshot,
  whereScope,
} from '../../src/services/merchandise-store.ts';
import { evolveMerchandiseState, workingSetRequestOf } from '../../src/services/persistence.service.ts';
import type { MerchandiseFixture } from './support/merchandise-database.ts';
import {
  at,
  catalogInput,
  catalogState,
  withStoredGross,
  decodeState,
  encodeState,
  withMerchandise,
} from './support/merchandise-database.ts';
import { TEST_RATES, TEST_TAX } from '../support/tax-fixtures.ts';

const encodeOrder = Schema.encodeSync(OrderSchema);
const now = DateTime.makeUnsafe('2026-10-22T10:00:00.000Z');
const nowIso = '2026-10-22T10:00:00.000Z';
const actor = Schema.decodeUnknownSync(PrincipalRefSchema)({ principalId: randomUUID(), tenantId: randomUUID() });
const archivedActor = Schema.decodeUnknownSync(PrincipalRefSchema)(catalogInput.orders[1]?.demoCleanup?.actor);
const decodeProductDocument = Schema.decodeUnknownSync(Schema.toEncoded(ProductSchema));
const decodeVariantDocument = Schema.decodeUnknownSync(Schema.toEncoded(ProductVariantSchema));
const decodeCategoryHistory = Schema.decodeUnknownSync(Schema.Array(CatalogChangeSchema));
const requiredFixtureValue = <Value>(value: Value | undefined) =>
  value === undefined ? Effect.die('Required merchandise fixture value is missing') : Effect.succeed(value);

/** Every stored row of the scope, in key order (ordinal columns included, so a re-insert shows up). */
const rowsOf = ({ db, scope }: MerchandiseFixture) =>
  Effect.gen(function* readScopedRows() {
    return {
      categories: yield* db.select().from(categories).where(whereScope(categories, scope)).orderBy(asc(categories.id)),
      head: (yield* db.select().from(catalogHeads).where(whereScope(catalogHeads, scope)))[0],
      movements: yield* db
        .select()
        .from(stockMovements)
        .where(whereScope(stockMovements, scope))
        .orderBy(asc(stockMovements.ordinal)),
      orders: yield* db.select().from(orders).where(whereScope(orders, scope)).orderBy(asc(orders.ordinal)),
      products: yield* db.select().from(products).where(whereScope(products, scope)).orderBy(asc(products.id)),
      tiers: yield* db
        .select()
        .from(priceTiers)
        .where(whereScope(priceTiers, scope))
        .orderBy(asc(priceTiers.productId), asc(priceTiers.variantPosition), asc(priceTiers.position)),
      variants: yield* db
        .select()
        .from(productVariants)
        .where(whereScope(productVariants, scope))
        .orderBy(asc(productVariants.productId), asc(productVariants.position)),
    };
  });

type Rows = Effect.Success<ReturnType<typeof rowsOf>>;
const productRow = (rows: Rows, id: string) => rows.products.find((row) => row.id === id);
const untouched = (rows: Rows) => rows.products.filter((row) => !['p1', 'p5'].includes(row.id));
const othersOf = <Row extends { readonly productId: string }>(rows: readonly Row[], ids: readonly string[]) => {
  const excluded = new Set(ids);
  return rows.filter((row) => !excluded.has(row.productId));
};

/** One command the way persistence runs it: locked head, working set, pure evolve, delta write. */
const decodeWorkingCommand = (input: typeof MerchandiseCommandSchema.Encoded) =>
  Schema.decodeEffect(MerchandiseCommandSchema)(input).pipe(
    Effect.flatMap((command) =>
      Match.value(command).pipe(
        Match.tag(
          'AiDecideChanges',
          'AiProposeChanges',
          'AiRevertBatch',
          'ConfigureMarket',
          'ImportNativeRows',
          'RemoveMarket',
          'ResetDemoData',
          'SetMarketProductOffers',
          'SetProductMarketOffer',
          'UpsertSourceProducts',
          () => Effect.die('This fixture only runs working-set commands'),
        ),
        Match.orElse((supported) => Effect.succeed(supported)),
      ),
    ),
  );
const runCommand = (
  fixture: MerchandiseFixture,
  input: typeof MerchandiseCommandSchema.Encoded,
  resourceId: string = randomUUID(),
  appliedAt = now,
) =>
  Effect.gen(function* applyFixtureCommand() {
    const command = yield* decodeWorkingCommand(input);
    return yield* fixture.db.transaction((transaction) =>
      Effect.gen(function* persistFixtureCommand() {
        const head = yield* loadHead(transaction, fixture.scope, { lock: true });
        if (head === undefined) {
          return yield* Effect.die('missing head');
        }
        const working = yield* loadWorkingSet(
          transaction,
          fixture.scope,
          head,
          workingSetRequestOf(command, resourceId),
        );
        const change = yield* evolveMerchandiseState(working.state, command, {
          actor,
          now: appliedAt,
          resourceId,
          tax: TEST_TAX,
        });
        const revision =
          change.state === working.state
            ? working.revision
            : yield* persistChange(transaction, fixture.scope, working, change.state, appliedAt, TEST_RATES, {});
        return { change, revision, working };
      }),
    );
  });

const headRevision = ({ db, scope }: MerchandiseFixture) =>
  db
    .select({ revision: catalogHeads.revision })
    .from(catalogHeads)
    .where(whereScope(catalogHeads, scope))
    .pipe(Effect.map((rows) => rows[0]?.revision));

// ------------------------------------------------------------------------------------------------ snapshot

const richInput = {
  ...catalogInput,
  aiChanges: { batches: [], changes: [], log: [] },
  categories: catalogInput.categories.map((category) =>
    category.id === 'c' ? { ...category, published: false } : category,
  ),
  movements: [
    ...catalogInput.movements,
    { at, delta: 4, id: 'receipt-p3', note: 'Naskladnění', productId: 'p3', reason: 'RECEIPT', reference: 'DL-1' },
    { at, delta: -1, id: 'issue-p3', productId: 'p3', reason: 'ISSUE' },
  ],
  products: catalogInput.products.map((product) =>
    Match.value(product.id).pipe(
      Match.when('p1', () => ({
        ...product,
        priceTiers: [
          { minimumQuantity: 1, priceExcludingVatMinor: 100, priceMinor: 121 },
          { minimumQuantity: 50, priceExcludingVatMinor: 90, priceMinor: 109 },
        ],
        variants: [
          {
            attributes: 'zinek',
            id: 'v1',
            name: 'M8 × 20',
            parameters: [{ label: 'Délka', unit: 'mm', value: '20' }],
            priceMinor: 100,
            priceTiers: [{ minimumQuantity: 10, priceExcludingVatMinor: 95, priceMinor: 115 }],
            sku: 'P1-M8',
            unit: 'bal',
          },
          { attributes: 'pouze informace', name: 'Informační' },
          { active: false, attributes: '', id: 'v2', name: 'M10', priceMinor: 150, sku: 'P1-M10' },
        ],
      })),
      Match.when('p3', () => ({ ...product, featuredPosition: 2, isNew: true, slug: 'matice', stockTracked: false })),
      Match.when('p4', () => ({
        ...product,
        active: false,
        demoArchive: { actor: archivedActor, at, reason: 'Konec ukázky' },
      })),
      Match.orElse(() => product),
    ),
  ),
};

it.live('PostgreSQL movement pages and columns retain every six-place prefix at different magnitudes', () => {
  const state = withStoredGross(
    decodeState({
      ...richInput,
      movements: [
        { at, delta: 536_870_912, id: 'large-opening', productId: 'p3', reason: 'ADJUSTMENT' },
        { at, delta: 4_294_967_295.00001, id: 'v2-opening', productId: 'p1', reason: 'ADJUSTMENT', variantId: 'v2' },
        { at, delta: 1, id: 'v1-opening', productId: 'p1', reason: 'ADJUSTMENT', variantId: 'v1' },
      ],
    }),
  );
  return withMerchandise(state, (fixture) =>
    Effect.gen(function* preciseMovementPages() {
      for (let index = 1; index <= 32; index += 1) {
        yield* runCommand(
          fixture,
          { _tag: 'RecordStockMovement', delta: 0.000001, productId: 'p3', reason: 'RECEIPT' },
          `receipt-${index}`,
        );
      }
      const newest = yield* productMovements(fixture.db, fixture.scope, 'p3', { limit: 12 });
      const first = yield* requiredFixtureValue(newest.movements[0]);
      const older = yield* productMovements(fixture.db, fixture.scope, 'p3', { before: first.id, limit: 32 });
      const balances = [...older.movements, ...newest.movements].map((movement) => movement.balanceAfter);
      expect(newest.hasOlder).toBe(true);
      expect(older.hasOlder).toBe(false);
      expect(balances).toEqual(
        Array.from({ length: 33 }, (_, index) => Number(`536870912.${String(index).padStart(6, '0')}`)),
      );

      yield* runCommand(
        fixture,
        { _tag: 'RecordStockMovement', delta: 0.00001, productId: 'p1', reason: 'RECEIPT', variantId: 'v1' },
        'variant-micro-receipt',
      );
      const variantLedger = yield* productMovements(fixture.db, fixture.scope, 'p1');
      expect(variantLedger.movements.map(({ balanceAfter, variantId }) => [variantId, balanceAfter])).toEqual([
        ['v2', 4_294_967_295.00001],
        ['v1', 1],
        ['v1', 1.00001],
      ]);
      const rows = yield* rowsOf(fixture);
      expect(productRow(rows, 'p3')?.stockOnHand).toBe(balances.at(-1));
      expect(productRow(rows, 'p1')?.stockOnHand).toBe(4_294_967_296.00002);
      expect(rows.variants.find((row) => row.productId === 'p1' && row.variantId === 'v1')?.stockOnHand).toBe(1.00001);
    }),
  );
});

it.live('PostgreSQL stock updates fold a batch in order without narrowing its combined delta', () => {
  const state = withStoredGross(
    decodeState({
      ...catalogInput,
      movements: [
        { at, delta: 4_294_967_296.003, id: 'first-batch-opening', productId: 'p2', reason: 'ADJUSTMENT' },
        { at, delta: 17_179_869_184, id: 'second-batch-opening', productId: 'p4', reason: 'ADJUSTMENT' },
      ],
    }),
  );
  return withMerchandise(state, (fixture) =>
    Effect.gen(function* orderedStockBatches() {
      for (const [productId, quantities, expected] of [
        ['p2', [0.001, 0.001, 4_294_967_296], 0.001],
        ['p4', [0.000002, 17_179_869_183, 0.999997], 0.000001],
      ] as const) {
        yield* runCommand(
          fixture,
          {
            _tag: 'CreateOrder',
            id: `order-${productId}`,
            lines: quantities.map((quantity) => ({ productId, quantity })),
            partyId: 'party-1',
          },
          `order-${productId}`,
        );
        const ledger = yield* productMovements(fixture.db, fixture.scope, productId);
        expect(ledger.movements.at(-1)?.balanceAfter).toBe(expected);
        expect(productRow(yield* rowsOf(fixture), productId)?.stockOnHand).toBe(expected);
        if (productId === 'p4') {
          yield* runCommand(
            fixture,
            { _tag: 'RecordStockMovement', delta: 1, productId, reason: 'RECEIPT' },
            'receipt-p4',
          );
          yield* runCommand(fixture, { _tag: 'ChangeOrderStatus', id: 'order-p4', status: 'CANCELLED' }, 'cancel-p4');
          const restored = yield* productMovements(fixture.db, fixture.scope, productId);
          expect(restored.movements.slice(-3).map(({ balanceAfter, delta }) => [delta, balanceAfter])).toEqual([
            [1, 1.000001],
            [0.999999, 2],
            [17_179_869_183, 17_179_869_185],
          ]);
          expect(productRow(yield* rowsOf(fixture), productId)?.stockOnHand).toBe(17_179_869_185);
        } else {
          yield* runCommand(fixture, { _tag: 'RecordStockMovement', delta: -expected, productId, reason: 'ISSUE' });
          expect(productRow(yield* rowsOf(fixture), productId)?.stockOnHand).toBe(0);
        }
      }
    }),
  );
});

it.live('PostgreSQL persists interleaved partial credits for single-line variant debits', () => {
  const productId = 'p1';
  const state = withStoredGross(
    decodeState({
      ...richInput,
      movements: [
        { at, delta: 0.000003, id: 'opening-a', productId, reason: 'ADJUSTMENT', variantId: 'a' },
        { at, delta: 0.000003, id: 'opening-b', productId, reason: 'ADJUSTMENT', variantId: 'b' },
        { at, delta: 8_589_934_591, id: 'opening-c', productId, reason: 'ADJUSTMENT', variantId: 'c' },
      ],
      products: richInput.products.map((product) =>
        product.id === productId
          ? { ...product, variants: ['a', 'b', 'c'].map((id) => ({ attributes: '', id, name: id, priceMinor: 100 })) }
          : product,
      ),
    }),
  );
  return withMerchandise(state, (fixture) =>
    Effect.gen(function* persistPartialVariantCredits() {
      const orderId = 'split-refund-order';
      yield* runCommand(fixture, {
        _tag: 'CreateOrder',
        id: orderId,
        lines: ['a', 'b'].map((variantId) => ({ productId, quantity: 0.000003, variantId })),
        partyId: 'party-1',
      });
      yield* runCommand(fixture, {
        _tag: 'RecordStockMovement',
        delta: 1.000015,
        productId,
        reason: 'RECEIPT',
        variantId: 'c',
      });
      const before = yield* rowsOf(fixture);
      expect(productRow(before, productId)?.stockOnHand).toBe(8_589_934_592.000015);
      yield* runCommand(fixture, { _tag: 'ChangeOrderStatus', id: orderId, status: 'CANCELLED' }, 'cancel-variants');
      const ledger = yield* productMovements(fixture.db, fixture.scope, productId);
      expect(
        ledger.movements
          .slice(-3)
          .map(({ balanceAfter, delta, id, variantId }) => [id, variantId, delta, balanceAfter]),
      ).toEqual([
        ['cancel-variants:0', 'b', 0.000002, 0.000002],
        ['cancel-variants:1', 'a', 0.000003, 0.000003],
        ['cancel-variants:2', 'b', 0.000001, 0.000003],
      ]);
      const rows = yield* rowsOf(fixture);
      expect(productRow(rows, productId)?.stockOnHand).toBe(8_589_934_592.000021);
      expect(
        rows.variants
          .filter((row) => row.productId === productId)
          .map(({ stockOnHand, variantId }) => [variantId, stockOnHand]),
      ).toEqual([
        ['a', 0.000003],
        ['b', 0.000003],
        ['c', 8_589_934_592.000015],
      ]);
      expect(rows.variants.find((row) => row.variantId === 'c')).toEqual(
        before.variants.find((row) => row.variantId === 'c'),
      );
    }),
  );
});

it.live('PostgreSQL persists interleaved partial debits and restores them after an order edit', () => {
  const productId = 'p1';
  const opening = 68_719_476_736;
  const state = withStoredGross(
    decodeState({
      ...richInput,
      movements: [
        { at, delta: 1.00001, id: 'opening-a', productId, reason: 'ADJUSTMENT', variantId: 'a' },
        { at, delta: 1.00004, id: 'opening-b', productId, reason: 'ADJUSTMENT', variantId: 'b' },
        { at, delta: opening + 1, id: 'opening-c', productId, reason: 'ADJUSTMENT', variantId: 'c' },
      ],
      products: richInput.products.map((product) =>
        product.id === productId
          ? { ...product, variants: ['a', 'b', 'c'].map((id) => ({ attributes: '', id, name: id, priceMinor: 100 })) }
          : product,
      ),
    }),
  );
  return withMerchandise(state, (fixture) =>
    Effect.gen(function* persistPartialVariantDebits() {
      const id = 'split-debit-order';
      const { change } = yield* runCommand(fixture, {
        _tag: 'CreateOrder',
        id,
        lines: ['c', 'a', 'b'].map((variantId) => ({ productId, quantity: 1, variantId })),
        partyId: 'party-1',
      });
      const order = yield* requiredFixtureValue(change.state.orders.find((entry) => entry.id === id));
      expect(productRow(yield* rowsOf(fixture), productId)?.stockOnHand).toBe(68_719_476_736.00005);
      // Increasing existing lines keeps every requested quantity above the edit minimum.
      yield* runCommand(
        fixture,
        {
          _tag: 'EditOrder',
          expectedUpdatedAt: DateTime.formatIso(order.updatedAt),
          id,
          lines: [
            { productId, quantity: 1, variantId: 'c' },
            { productId, quantity: 1.00001, variantId: 'a' },
            { productId, quantity: 1.00004, variantId: 'b' },
          ],
        },
        'edit-variants',
      );
      const ledger = yield* productMovements(fixture.db, fixture.scope, productId);
      expect(
        ledger.movements
          .slice(-3)
          .map(({ balanceAfter, delta, id: moveId, variantId }) => [moveId, variantId, delta, balanceAfter]),
      ).toEqual([
        ['edit-variants:0', 'b', -0.00002, 0.00002],
        ['edit-variants:1', 'a', -0.00001, 0],
        ['edit-variants:2', 'b', -0.00002, 0],
      ]);
      const edited = yield* rowsOf(fixture);
      expect(productRow(edited, productId)?.stockOnHand).toBe(opening);
      expect(
        edited.variants.filter((row) => row.productId === productId).map(({ stockOnHand }) => stockOnHand),
      ).toEqual([0, 0, opening]);
      yield* runCommand(fixture, { _tag: 'ChangeOrderStatus', id, status: 'CANCELLED' }, 'cancel-edit');
      const cancelled = yield* rowsOf(fixture);
      expect(productRow(cancelled, productId)?.stockOnHand).toBe(68_719_476_739.00005);
      expect(
        cancelled.variants.filter((row) => row.productId === productId).map(({ stockOnHand }) => stockOnHand),
      ).toEqual([1.00001, 1.00004, opening + 1]);
    }),
  );
});

it.live('readSnapshot returns exactly what replaceSnapshot wrote', () => {
  const state = withStoredGross(decodeState(richInput));
  return withMerchandise(state, (fixture) =>
    Effect.gen(function* snapshotRoundTrip() {
      expect(fixture.revision).toBe(0);
      const snapshot = yield* requiredFixtureValue(yield* readSnapshot(fixture.db, fixture.scope));
      expect(snapshot?.revision).toBe(0);
      expect(encodeState(snapshot.state)).toEqual(encodeState(state));
      const rows = yield* rowsOf(fixture);
      expect(
        rows.variants.map((row) => [row.productId, row.position, row.variantId, row.stockOnHand, row.unit]),
      ).toEqual([
        ['p1', 0, 'v1', 5, 'bal'],
        ['p1', 1, null, 0, 'ks'],
        ['p1', 2, 'v2', 0, 'ks'],
      ]);
      expect(rows.tiers.map((row) => [row.productId, row.variantPosition, row.position, row.priceMinor])).toEqual([
        ['p1', -1, 0, 121],
        ['p1', -1, 1, 109],
        ['p1', 0, 0, 115],
      ]);
      // Documents never repeat what lives in their own rows.
      const storedProduct = yield* requiredFixtureValue(productRow(rows, 'p1'));
      const storedVariant = yield* requiredFixtureValue(rows.variants[0]);
      expect('variants' in decodeProductDocument(storedProduct.document)).toBe(false);
      expect('priceTiers' in decodeProductDocument(storedProduct.document)).toBe(false);
      expect('priceTiers' in decodeVariantDocument(storedVariant.document)).toBe(false);
      expect(productRow(rows, 'p3')?.stockOnHand).toBe(3);
      expect(productRow(rows, 'p4')?.archived).toBe(true);
    }),
  );
});

const storedCatalog = withStoredGross(catalogState);

it.live('replaceSnapshot replaces the whole company and advances the revision', () =>
  withMerchandise(withStoredGross(decodeState(richInput)), (fixture) =>
    Effect.gen(function* replaceCompanySnapshot() {
      const smaller: MerchandiseState = {
        ...storedCatalog,
        movements: [],
        orders: [],
        products: storedCatalog.products.slice(1, 2),
      };
      const revision = yield* fixture.db.transaction((transaction) =>
        replaceSnapshot(transaction, fixture.scope, smaller),
      );
      expect(revision).toBe(1);
      const snapshot = yield* requiredFixtureValue(yield* readSnapshot(fixture.db, fixture.scope));
      expect(snapshot?.revision).toBe(1);
      expect(encodeState(snapshot.state)).toEqual(encodeState(smaller));
      const rows = yield* rowsOf(fixture);
      expect(rows.variants).toEqual([]);
      expect(rows.tiers).toEqual([]);
      expect(rows.head?.aiChanges).toBeNull();
    }),
  ),
);

// ------------------------------------------------------------------------------------------------ commands

const checkout = (clientRequestId: string, quantity: number) =>
  ({
    _tag: 'PlaceStorefrontOrder',
    clientRequestId,
    contact: { email: 'buyer@example.invalid', name: 'Buyer' },
    deliveryAddress: { city: 'Brno', postalCode: '60200', street: 'Test 1' },
    lines: [{ expectedUnitPriceMinor: 100, productId: 'p1', quantity, variantId: 'v1' }],
    shippingMethod: 'OSOBNI_ODBER',
  }) satisfies typeof MerchandiseCommandSchema.Encoded;

const stockReport = (sku: string, erpCode: string) => ({
  _tag: 'UpsertSourceProduct' as const,
  catalogProductId: `catalog-${erpCode}`,
  erpCode,
  lifecycle: 'ACTIVE' as const,
  name: erpCode,
  sourceRecordId: `product:erpId:${erpCode}`,
  variants: [
    {
      catalogVariantId: `stock-${sku}`,
      sku,
      stockObservations: { main: '2026-10-21T01:00:00Z' },
      stockOnHand: 3,
    },
  ],
});

const sameNamedSource = (code: string) => ({
  ...stockReport(`${code}-SKU`, code),
  localized: { en: { name: 'Same bolt' } },
  name: 'Stejný šroub',
  variants: [{ catalogVariantId: `variant-${code}`, priceNetMinor: 1000, sku: `${code}-SKU`, stockOnHand: 3 }],
});

it.live('source products of one name get their own slugs, and an import of a stored one keeps its slug', () =>
  withMerchandise(catalogState, (fixture) =>
    Effect.gen(function* sourceSlugs() {
      yield* runCommand(fixture, sameNamedSource('S1'));
      const second = yield* runCommand(fixture, sameNamedSource('S2'));
      expect(second.change.sourceUpsert?.outcome).toBe('CREATED');
      const again = yield* runCommand(fixture, sameNamedSource('S1'));
      expect(again.change.sourceUpsert?.outcome).toBe('UNCHANGED');
      // The other product of the same name is not read for a row that mints no slug.
      expect(again.working.state.products.map(({ id }) => id)).toEqual(['symmy-catalog-S1']);
      const snapshot = yield* requiredFixtureValue(yield* readSnapshot(fixture.db, fixture.scope));
      const slugs = snapshot.state.products
        .filter(({ id }) => id.startsWith('symmy-'))
        .map(({ localized, slug }) => [slug, localized?.en?.slug]);
      expect(slugs).toEqual([
        ['stejny-sroub', 'same-bolt'],
        ['stejny-sroub-2', 'same-bolt-2'],
      ]);
    }),
  ),
);

const mixedCart = (account: string, quantity: number) => ({
  ...checkout(`request-${account}`, quantity),
  billingCompany: { ico: account },
  customerAccountId: account,
  lines: [
    { expectedUnitPriceMinor: 100, productId: 'p1', quantity, variantId: 'v1' },
    { expectedUnitPriceMinor: 50, productId: 'p2', quantity: 3 - quantity },
  ],
});

it.live('parallel multi-item buyers and repeated Inventory imports settle once per buyer and per SKU', () =>
  withMerchandise(catalogState, (fixture) =>
    Effect.gen(function* mixedCheckout() {
      const bolt = stockReport('P1-M8', 'P1');
      const washer = stockReport('P2', 'P2');
      yield* runCommand(fixture, bolt);
      yield* runCommand(fixture, washer);
      const first = mixedCart('00000001', 1);
      const second = mixedCart('00000002', 2);
      const results = yield* Effect.forEach(
        [first, bolt, second, washer, second, first],
        (command) => runCommand(fixture, command).pipe(Effect.map(({ change }) => change.storefrontOrder?.outcome)),
        { concurrency: 6 },
      );
      expect(results.filter((outcome) => outcome === 'PLACED')).toHaveLength(2);
      expect(results.filter((outcome) => outcome === 'REPLAYED')).toHaveLength(2);
      yield* runCommand(fixture, bolt);
      yield* runCommand(fixture, washer);
      const rows = yield* rowsOf(fixture);
      expect(productRow(rows, 'p1')?.stockOnHand).toBe(0);
      expect(productRow(rows, 'p2')?.stockOnHand).toBe(0);
      const snapshot = yield* requiredFixtureValue(yield* readSnapshot(fixture.db, fixture.scope));
      for (const buyer of [first, second]) {
        const matching = snapshot.state.orders.filter((order) => order.customerAccountId === buyer.customerAccountId);
        expect(matching).toHaveLength(1);
        expect(matching[0]?.billingCompany).toEqual(buyer.billingCompany);
        expect(matching[0]?.lines.map((line) => line.quantity)).toEqual(buyer.lines.map((line) => line.quantity));
      }
    }),
  ),
);

it.live('concurrent checkout replays one debit and competing carts cannot oversell the remaining units', () =>
  withMerchandise(catalogState, (fixture) =>
    Effect.gen(function* concurrentCheckout() {
      const submit = (id: string) =>
        runCommand(fixture, checkout(id, 2)).pipe(Effect.map(({ change }) => change.storefrontOrder));
      const retries = yield* Effect.all(
        Array.from({ length: 12 }, () => submit('same-submission')),
        { concurrency: 12 },
      );
      expect(retries.filter((order) => order?.outcome === 'PLACED')).toHaveLength(1);
      expect(retries.filter((order) => order?.outcome === 'REPLAYED')).toHaveLength(11);
      expect(new Set(retries.map((order) => order?.orderId)).size).toBe(1);

      const buyers = yield* Effect.all(
        Array.from({ length: 12 }, (_, i) => submit(`another-buyer-${i}`)),
        { concurrency: 12 },
      );
      expect(buyers.filter((order) => order?.outcome === 'PLACED')).toHaveLength(1);
      expect(buyers.filter((order) => order?.issues[0]?.code === 'INSUFFICIENT_STOCK')).toHaveLength(11);
      const rows = yield* rowsOf(fixture);
      expect(rows.head?.revision).toBe(fixture.revision + 2);
      expect(rows.orders).toHaveLength(catalogState.orders.length + 2);
      expect(rows.movements.map((movement) => movement.delta)).toEqual([5, -2, -2]);
      expect(productRow(rows, 'p1')?.stockOnHand).toBe(1);
      expect(rows.variants.find((row) => row.variantId === 'v1')?.stockOnHand).toBe(1);
    }),
  ),
);

it.live('concurrent checkout with one submission id and two quantities admits only the winning cart', () =>
  withMerchandise(catalogState, (fixture) =>
    Effect.gen(function* conflictingCheckout() {
      const submit = (quantity: number) =>
        runCommand(fixture, checkout('same-submission', quantity)).pipe(
          Effect.map(({ change }) => change.storefrontOrder?.outcome),
          Effect.catchTag('MerchandiseLifecycleConflict', () => Effect.succeed('CONFLICT')),
        );
      const outcomes = yield* Effect.all([submit(2), submit(3)], { concurrency: 2 });
      expect(outcomes).toContain('CONFLICT');
      expect(outcomes).toContain('PLACED');
      const rows = yield* rowsOf(fixture);
      const quantity = outcomes[0] === 'PLACED' ? 2 : 3;
      expect(rows.head?.revision).toBe(fixture.revision + 1);
      expect(rows.movements.map((movement) => movement.delta)).toEqual([5, -quantity]);
      expect(productRow(rows, 'p1')?.stockOnHand).toBe(5 - quantity);
      expect(rows.variants.find((row) => row.variantId === 'v1')?.stockOnHand).toBe(5 - quantity);
    }),
  ),
);

it.live('only the original checkout replays after staff change lines, shipping, address and contact', () =>
  withMerchandise(catalogState, (fixture) =>
    Effect.gen(function* retryAfterEdit() {
      const command = checkout('original-cart', 2);
      yield* runCommand(fixture, command, 'placed-order');
      const deliveryAddress = { ...command.deliveryAddress, street: 'Test 2' };
      const contact = { ...command.contact, email: 'changed@example.invalid' };
      yield* runCommand(fixture, {
        _tag: 'EditOrder',
        id: 'placed-order',
        lines: [{ productId: 'p1', quantity: 3, variantId: 'v1' }],
      });
      yield* runCommand(fixture, {
        _tag: 'EditOrder',
        contact,
        deliveryAddress,
        id: 'placed-order',
        shipping: { method: 'ZASILKOVNA', priceMinor: 7900 },
      });
      const before = yield* rowsOf(fixture);
      const replay = yield* runCommand(fixture, command);
      expect(replay.change.storefrontOrder).toMatchObject({ orderId: 'placed-order', outcome: 'REPLAYED' });
      for (const changed of [{ ...command, deliveryAddress }, { ...command, contact }, checkout('original-cart', 3)]) {
        const failure = yield* runCommand(fixture, changed).pipe(Effect.flip);
        expect(Schema.is(MerchandiseLifecycleConflict)(failure)).toBe(true);
      }
      expect(yield* rowsOf(fixture)).toEqual(before);
    }),
  ),
);

it.live('a settled submission is stored as a fence that refuses its late send, and a placed one is answered', () =>
  withMerchandise(catalogState, (fixture) =>
    Effect.gen(function* settledSubmission() {
      const settle = { _tag: 'AbandonStorefrontSubmission', clientRequestId: 'lost-answer' } as const;
      const revision = yield* headRevision(fixture);
      const settled = yield* runCommand(fixture, settle);
      expect(settled.change.storefrontOrder).toMatchObject({ outcome: 'ABANDONED' });
      // A fence is no catalog change: every answer cached on the catalog revision stays valid.
      expect(settled.revision).toBe(revision);
      expect(yield* headRevision(fixture)).toBe(revision);
      const before = yield* rowsOf(fixture);
      const late = yield* runCommand(fixture, checkout('lost-answer', 1), 'late-order').pipe(Effect.flip);
      expect(Schema.is(MerchandiseLifecycleConflict)(late)).toBe(true);
      expect(yield* rowsOf(fixture)).toEqual(before);
      // A submission that was placed is answered with its order and fences nothing.
      const placed = yield* runCommand(fixture, { ...settle, clientRequestId: 'secret-request-1' });
      expect(placed.change.storefrontOrder).toMatchObject({ orderId: 'o1', outcome: 'REPLAYED' });
    }),
  ),
);

it.live('a concurrent settle and placement of one submission end in exactly one of: its order, or its fence', () =>
  withMerchandise(catalogState, (fixture) =>
    Effect.gen(function* settleRacesPlacement() {
      for (const settleFirst of [true, false]) {
        const clientRequestId = `race-${String(settleFirst)}`;
        const settle = runCommand(fixture, { _tag: 'AbandonStorefrontSubmission', clientRequestId });
        const place = runCommand(fixture, checkout(clientRequestId, 1), `race-order-${String(settleFirst)}`);
        // Two transactions on two connections: the later one waits on the company head-row lock of the earlier.
        const [first, second] = settleFirst ? [settle, place] : [place, settle];
        const [firstExit, secondExit] = yield* Effect.all(
          [Effect.exit(first), Effect.exit(Effect.yieldNow.pipe(Effect.andThen(second)))],
          { concurrency: 2 },
        );
        const [settleExit, placeExit] = settleFirst ? [firstExit, secondExit] : [secondExit, firstExit];
        expect(Exit.isSuccess(settleExit)).toBe(true);
        const settled = Exit.isSuccess(settleExit) ? settleExit.value.change.storefrontOrder?.outcome : undefined;
        // Asked again afterwards, OntOS states what the race left: exactly one order, or exactly one fence.
        const after = yield* runCommand(fixture, { _tag: 'AbandonStorefrontSubmission', clientRequestId });
        if (Exit.isSuccess(placeExit)) {
          expect(placeExit.value.change.storefrontOrder?.outcome).toBe('PLACED');
          expect(settled).toBe('REPLAYED');
          expect(after.change.storefrontOrder?.outcome).toBe('REPLAYED');
        } else {
          expect(settled).toBe('ABANDONED');
          expect(after.change.storefrontOrder?.outcome).toBe('ABANDONED');
          const retry = yield* runCommand(fixture, checkout(clientRequestId, 1)).pipe(Effect.flip);
          expect(Schema.is(MerchandiseLifecycleConflict)(retry)).toBe(true);
        }
      }
    }),
  ),
);

it.live('a stored checkout without a fingerprint remains replayable without rewriting the order or stock', () =>
  withMerchandise(catalogState, (fixture) =>
    Effect.gen(function* priorCheckout() {
      const before = yield* rowsOf(fixture);
      const command = {
        ...checkout('secret-request-1', 1),
        lines: [{ expectedUnitPriceMinor: 100, productId: 'p1', quantity: 1 }],
      };
      const replay = yield* runCommand(fixture, command);
      expect(replay.change.storefrontOrder).toMatchObject({ orderId: 'o1', outcome: 'REPLAYED' });
      const failure = yield* runCommand(fixture, { ...command, customerAccountId: 'different-account' }).pipe(
        Effect.flip,
      );
      expect(Schema.is(MerchandiseLifecycleConflict)(failure)).toBe(true);
      expect(yield* rowsOf(fixture)).toEqual(before);
    }),
  ),
);

it.live('switching variants with colliding delimited ids transfers the debit to the right product', () => {
  const first = { productId: 'p|1', variantId: 'v' };
  const second = { productId: 'p', variantId: '1|v' };
  const targets = [first, second];
  const initial = decodeState({
    movements: targets.map((target, i) => ({ ...target, at, delta: 5, id: `receipt-${i}`, reason: 'RECEIPT' })),
    orders: [],
    products: targets.map(({ productId, variantId }, i) => ({
      ...Arr.getUnsafe(catalogInput.products, 0),
      id: productId,
      sku: `SKU-${i}`,
      variants: [{ attributes: '', id: variantId, name: 'Test', priceMinor: 100, sku: `VAR-${i}` }],
    })),
  });
  return withMerchandise(initial, (fixture) =>
    Effect.gen(function* transferStock() {
      yield* runCommand(
        fixture,
        { ...checkout('cart-switch', 2), lines: [{ ...first, expectedUnitPriceMinor: 100, quantity: 2 }] },
        'placed-order',
      );
      yield* runCommand(fixture, {
        _tag: 'EditOrder',
        id: 'placed-order',
        lines: [{ ...second, offeredUnitPriceMinor: 100, quantity: 2 }],
      });
      const rows = yield* rowsOf(fixture);
      expect(targets.map(({ productId }) => productRow(rows, productId)?.stockOnHand)).toEqual([5, 3]);
      expect(
        targets.map(({ variantId }) => rows.variants.find((row) => row.variantId === variantId)?.stockOnHand),
      ).toEqual([5, 3]);
    }),
  );
});

it.live('PlaceStorefrontOrder writes one order, its ORDER movements and stock columns, nothing else', () =>
  withMerchandise(catalogState, (fixture) =>
    Effect.gen(function* storefrontOrderPersistence() {
      const before = yield* rowsOf(fixture);
      const orderId = `order-${randomUUID()}`;
      const command = {
        _tag: 'PlaceStorefrontOrder',
        billingAddress: { city: 'Praha', country: 'CZ', postalCode: '11000', street: 'Fakturační 2' },
        clientRequestId: `client-${randomUUID()}`,
        contact: { email: 'jana@example.cz', name: 'Jana Nováková', phone: '+420777123456' },
        deliveryAddress: { city: 'Brno', postalCode: '60200', street: 'Hlavní 1' },
        deliveryRecipient: { firstName: 'Petr', lastName: 'Novák', phone: '+420777987654' },
        lines: [{ expectedUnitPriceMinor: 100, productId: 'p1', quantity: 2, variantId: 'v1' }],
        partyId: 'test-customer-party',
        shippingMethod: 'PPL',
      } satisfies typeof MerchandiseCommandSchema.Encoded;
      const { change, revision } = yield* runCommand(fixture, command, orderId);
      expect(change.storefrontOrder?.outcome).toBe('PLACED');
      expect(revision).toBe(fixture.revision + 1);
      expect(yield* headRevision(fixture)).toBe(fixture.revision + 1);

      const after = yield* rowsOf(fixture);
      // Orders: the existing ones untouched, exactly one new row.
      expect(after.orders.slice(0, 2)).toEqual(before.orders);
      expect(after.orders.length).toBe(3);
      const placed = yield* requiredFixtureValue(after.orders[2]);
      expect(placed.id).toBe(orderId);
      expect(placed.number).toBe('OBJ-2026-0003');
      expect(placed.channel).toBe('STOREFRONT');
      expect(placed.clientRequestId).toBe(command.clientRequestId);
      expect(placed.status).toBe('NEW');
      expect(placed.removed).toBe(false);
      expect(placed.document).toMatchObject({
        billingAddress: command.billingAddress,
        deliveryRecipient: command.deliveryRecipient,
      });
      const stored = yield* decodeOrderDocument(placed.document);
      expect(stored).not.toHaveProperty('checkoutFingerprint');
      expect(placed.document).toEqual({
        ...encodeOrder(stored),
        checkoutFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/u),
      });
      expect(stored.billingAddress).toEqual(command.billingAddress);
      expect(stored.deliveryRecipient).toEqual(command.deliveryRecipient);
      expect(stored.contact).toEqual(command.contact);
      const snapshot = yield* requiredFixtureValue(yield* readSnapshot(fixture.db, fixture.scope));
      expect(snapshot?.state.orders.find((order) => order.id === orderId)?.billingAddress).toEqual(
        command.billingAddress,
      );
      expect(snapshot?.state.orders.find((order) => order.id === orderId)?.deliveryRecipient).toEqual(
        command.deliveryRecipient,
      );
      const created = yield* requiredFixtureValue(change.state.orders.find((order) => order.id === orderId));
      expect(encodeOrder(stored)).toEqual(encodeOrder(created));
      expect(placed.totalMinor).toBe(created.totalMinor);

      // Ledger: the old receipt untouched, one ORDER movement per line.
      expect(after.movements.slice(0, 1)).toEqual(before.movements);
      expect(
        after.movements
          .slice(1)
          .map((row) => [row.id, row.productId, row.variantId, row.delta, row.reason, row.reference]),
      ).toEqual([[`${orderId}:0`, 'p1', 'v1', -2, 'ORDER', 'OBJ-2026-0003']]);

      // Stock columns of the ordered product and variant follow the ledger; its document stays as it was.
      const p1Before = yield* requiredFixtureValue(productRow(before, 'p1'));
      const p1After = yield* requiredFixtureValue(productRow(after, 'p1'));
      expect(p1After.stockOnHand).toBe(3);
      expect(after.variants.find((row) => row.variantId === 'v1')?.stockOnHand).toBe(3);
      expect({ ...p1After, stockOnHand: p1Before.stockOnHand, stockValueMinor: p1Before.stockValueMinor }).toEqual(
        p1Before,
      );
      expect(after.variants.map((row) => ({ ...row, stockOnHand: 0 }))).toEqual(
        before.variants.map((row) => ({ ...row, stockOnHand: 0 })),
      );
      // Everything else is byte-for-byte unchanged.
      expect(after.products.filter((row) => row.id !== 'p1')).toEqual(before.products.filter((row) => row.id !== 'p1'));
      expect(after.tiers).toEqual(before.tiers);
      expect(after.categories).toEqual(before.categories);

      // Reads see the new stock without loading the ledger.
      const card = yield* storefrontProducts(fixture.db, fixture.scope, {
        query: { fields: 'card', productIds: [yield* Schema.decodeUnknownEffect(ProductIdSchema)('p1')] },
      });
      expect(card.products[0]?.stockOnHand).toBe(3);
      expect(card.products[0]?.variantSummary?.stockOnHand).toBe(3);

      // A repeated submission replays the stored order and writes nothing.
      const replay = yield* runCommand(fixture, command);
      expect(replay.change.storefrontOrder?.outcome).toBe('REPLAYED');
      expect(replay.change.state).toBe(replay.working.state);
      expect(yield* rowsOf(fixture)).toEqual(after);
    }),
  ),
);

/** The order row with this id. */
const orderById = <Row extends { readonly id: string }>(rows: readonly Row[], id: string) =>
  rows.find((row) => row.id === id);

/** What VAT an order holds as stored: each line's price, rate and classification, and the totals. */
const orderVatOf = (row: { readonly document: unknown; readonly totalMinor: number } | undefined) =>
  Effect.map(decodeOrderDocument(row?.document), (order) => ({
    lines: order.lines.map(({ productId, taxClassificationCode, unitPriceMinor, vatRate }) => ({
      productId,
      taxClassificationCode,
      unitPriceMinor,
      vatRate,
    })),
    totalMinor: row?.totalMinor,
    totalVatMinor: order.totalVatMinor,
  }));

it.live('removing a cancelled order keeps its VAT as stored; an order not cancelled is still refused', () =>
  withMerchandise(catalogState, (fixture) =>
    Effect.gen(function* removeCancelledOrder() {
      const orderRow = (id: string) => rowsOf(fixture).pipe(Effect.map(({ orders: stored }) => orderById(stored, id)));
      const before = yield* orderVatOf(yield* orderRow('o1'));
      const companyRates = rowsOf(fixture).pipe(Effect.map((rows) => rows.head?.taxRates));
      const ratesBefore = yield* companyRates;
      // Not cancelled (and no DEMO storefront order): refused, nothing written.
      const refused = yield* runCommand(fixture, {
        _tag: 'RemoveDemoOrder',
        id: 'o1',
        reason: 'Úklid objednávky',
      }).pipe(Effect.flip);
      expect(Predicate.isTagged(refused, 'MerchandiseLifecycleConflict')).toBe(true);
      expect(yield* orderVatOf(yield* orderRow('o1'))).toEqual(before);
      // Cancelled, then removed: soft removal; every line keeps its rate, its classification and its amounts.
      yield* runCommand(fixture, { _tag: 'ChangeOrderStatus', id: 'o1', status: 'CANCELLED' });
      yield* runCommand(fixture, { _tag: 'RemoveDemoOrder', id: 'o1', reason: 'Úklid stornované objednávky' });
      const removed = yield* orderRow('o1');
      expect(removed?.removed).toBe(true);
      expect(yield* orderVatOf(removed)).toEqual(before);
      expect(before.lines.every((line) => line.taxClassificationCode !== undefined)).toBe(true);
      // The company's rates and holds, the only VAT state not on the order, do not move.
      expect(yield* companyRates).toEqual(ratesBefore);
    }),
  ),
);

it.live('both order creation paths advance past the highest numeric sequence after 9999', () =>
  withMerchandise(
    decodeState({
      ...catalogInput,
      orders: catalogInput.orders.map((order, index) => ({
        ...order,
        number: index === 0 ? 'OBJ-2026-9999' : 'OBJ-2026-10000',
      })),
    }),
    (fixture) =>
      Effect.gen(function* numericOrderSequence() {
        const staffOrderId = randomUUID();
        const staff = yield* runCommand(fixture, {
          _tag: 'CreateOrder',
          id: staffOrderId,
          lines: [{ productId: 'p1', quantity: 1, variantId: 'v1' }],
          partyId: 'test-customer-party',
        });
        expect(staff.working.state.lastOrderNumbers).toEqual(['OBJ-2026-10000']);
        expect(staff.change.state.orders.find((order) => order.id === staffOrderId)?.number).toBe('OBJ-2026-10001');

        const storefront = yield* runCommand(fixture, {
          _tag: 'PlaceStorefrontOrder',
          clientRequestId: randomUUID(),
          contact: { email: 'customer@example.test', name: 'Customer' },
          deliveryAddress: { city: 'Brno', postalCode: '60200', street: 'Hlavní 1' },
          lines: [{ expectedUnitPriceMinor: 100, productId: 'p1', quantity: 1, variantId: 'v1' }],
          partyId: 'test-customer-party',
          shippingMethod: 'OSOBNI_ODBER',
        });
        expect(storefront.working.state.lastOrderNumbers).toEqual(['OBJ-2026-10001']);
        expect(storefront.change.storefrontOrder?.orderNumber).toBe('OBJ-2026-10002');
        const stored = yield* rowsOf(fixture);
        expect(stored.orders.map((order) => order.number)).toEqual([
          'OBJ-2026-9999',
          'OBJ-2026-10000',
          'OBJ-2026-10001',
          'OBJ-2026-10002',
        ]);
      }),
  ),
);

it.live('the first order of 2027 starts its own series, above a floor recorded from ABRA that never sinks', () =>
  withMerchandise(
    decodeState({
      ...catalogInput,
      orders: catalogInput.orders.map((order, index) => ({
        ...order,
        number: index === 0 ? 'OBJ-2026-0124' : 'OBJ-2026-0125',
      })),
    }),
    (fixture) =>
      Effect.gen(function* yearlyOrderNumbers() {
        const place = (placedAt: string) =>
          runCommand(
            fixture,
            {
              _tag: 'CreateOrder',
              id: randomUUID(),
              lines: [{ productId: 'p1', quantity: 1, variantId: 'v1' }],
              partyId: 'test-customer-party',
            },
            randomUUID(),
            DateTime.makeUnsafe(placedAt),
          );
        const numbers = rowsOf(fixture).pipe(Effect.map((rows) => rows.orders.map((order) => order.number)));
        yield* place('2026-12-31T23:00:00.000Z');
        yield* place('2027-01-02T10:00:00.000Z');
        yield* place('2026-12-31T22:59:59.999Z');
        const placed = ['OBJ-2026-0124', 'OBJ-2026-0125', 'OBJ-2027-0001', 'OBJ-2027-0002', 'OBJ-2026-0126'];
        expect(yield* numbers).toEqual(placed);

        const connections = yield* loadDatabaseConnectionPair();
        const admin = yield* makeTestPgClient(connections.admin.connectionString, { maxConnections: 1 });
        const raise = (abraHighest: number, apply: boolean) =>
          raiseOrderNumberFloor({
            abraHighest,
            apply,
            legalEntityId: fixture.scope.legalEntityId,
            series: 'OBJ-2027-',
          }).pipe(Effect.provideService(PgClient.PgClient, admin));
        expect(yield* raise(57, false)).toEqual({ floor: 57, next: 58, previousFloor: 0 });
        expect(yield* raise(57, true)).toEqual({ floor: 57, next: 58, previousFloor: 0 });
        expect(yield* raise(3, true)).toEqual({ floor: 57, next: 58, previousFloor: 57 });
        const sunk = yield* fixture.db
          .update(catalogHeads)
          .set({ orderNumberFloors: {} })
          .where(whereScope(catalogHeads, fixture.scope))
          .pipe(Effect.exit);
        expect(Exit.isFailure(sunk)).toBe(true);
        yield* place('2027-01-02T10:00:00.000Z');
        expect(yield* numbers).toEqual([...placed, 'OBJ-2027-0058']);
      }).pipe(Effect.scoped),
  ),
);

const tieredInput = {
  ...catalogInput,
  products: catalogInput.products.map((product) =>
    product.id === 'p2'
      ? {
          ...product,
          priceTiers: [
            { minimumQuantity: 1, priceExcludingVatMinor: 50, priceMinor: 61 },
            { minimumQuantity: 10, priceExcludingVatMinor: 45, priceMinor: 55 },
          ],
        }
      : product,
  ),
};

/** An ERP product of two tiered variants: the stock of the first one and its price. */
const restockable = (stockOnHand: number, observedAt: string, priceNetMinor = 1000) => ({
  ...stockReport('R', 'R'),
  variants: ['A', 'B'].map((code) => ({
    catalogVariantId: `variant-${code}`,
    priceNetMinor: code === 'A' ? priceNetMinor : 1000,
    priceTiers: [{ minimumQuantity: 10, priceNetMinor: 900 }],
    sku: `R-${code}`,
    stockObservations: { main: observedAt },
    stockOnHand: code === 'A' ? stockOnHand : 3,
  })),
});

it.live(
  'an import of nothing but stock keeps every other column, variant row and tier; one with a price does not',
  () =>
    withMerchandise(decodeState(richInput), (fixture) =>
      Effect.gen(function* restockedRows() {
        const { db, scope } = fixture;
        const id = 'symmy-catalog-R';
        const created = yield* runCommand(fixture, restockable(3, '2026-10-21T01:00:00Z'));
        expect(created.change.sourceUpsert).toMatchObject({ outcome: 'CREATED', productId: id });
        /** The transactions that wrote the product's variants and tiers last. */
        const writers = Effect.gen(function* rowWriters() {
          const variants = yield* db
            .select({ writer: sql<string>`xmin::text` })
            .from(productVariants)
            .where(and(whereScope(productVariants, scope), eq(productVariants.productId, id)))
            .orderBy(asc(productVariants.position));
          const tiers = yield* db
            .select({ writer: sql<string>`xmin::text` })
            .from(priceTiers)
            .where(and(whereScope(priceTiers, scope), eq(priceTiers.productId, id)))
            .orderBy(asc(priceTiers.variantPosition), asc(priceTiers.position));
          return { tiers, variants };
        });
        const before = yield* rowsOf(fixture);
        const writtenBefore = yield* writers;
        const restocked = yield* runCommand(fixture, restockable(5, '2026-10-21T02:00:00Z'), 'restocked');
        const after = yield* rowsOf(fixture);
        const writtenAfter = yield* writers;

        expect(writtenBefore.tiers.length).toBeGreaterThanOrEqual(2);
        expect(after.tiers).toEqual(before.tiers);
        expect(writtenAfter.tiers).toEqual(writtenBefore.tiers);
        expect(after.variants).toEqual(
          before.variants.map((row) => (row.variantId === 'symmy-variant-A' ? { ...row, stockOnHand: 5 } : row)),
        );
        expect(writtenAfter.variants[0]).not.toEqual(writtenBefore.variants[0]);
        expect(writtenAfter.variants[1]).toEqual(writtenBefore.variants[1]);
        expect(after.movements.slice(before.movements.length)).toMatchObject([
          { delta: 2, id: 'restocked:0', productId: id, variantId: 'symmy-variant-A' },
        ]);
        // The row is the one a whole rewrite would have written, with its place in the catalog.
        const product = yield* requiredFixtureValue(restocked.change.state.products.find((each) => each.id === id));
        const levels = new Map([
          ['symmy-variant-A', 5],
          ['symmy-variant-B', 3],
        ]);
        const { row } = yield* productRowsOf(scope, product, { total: 8, variants: levels }, TEST_RATES, {});
        expect(productRow(after, id)).toMatchObject({ ...row, ordinal: productRow(before, id)?.ordinal });
        expect(after.products.filter((each) => each.id !== id)).toEqual(
          before.products.filter((each) => each.id !== id),
        );

        // The same report again, and one read earlier, write nothing.
        yield* runCommand(fixture, restockable(5, '2026-10-21T02:00:00Z'));
        yield* runCommand(fixture, restockable(9, '2026-10-21T01:30:00Z'));
        expect(yield* rowsOf(fixture)).toEqual(after);

        yield* runCommand(fixture, restockable(6, '2026-10-21T03:00:00Z', 2000));
        const repriced = yield* rowsOf(fixture);
        expect(repriced.variants.find(({ variantId }) => variantId === 'symmy-variant-A')).toMatchObject({
          priceMinor: 2000,
          stockOnHand: 6,
        });
        expect(repriced.variants.find(({ variantId }) => variantId === 'symmy-variant-B')).toEqual(
          after.variants.find(({ variantId }) => variantId === 'symmy-variant-B'),
        );
        expect((yield* writers).variants[1]).not.toEqual(writtenAfter.variants[1]);
        expect(productRow(repriced, id)?.stockOnHand).toBe(9);
      }),
    ),
);

it.live('ChangePrice rewrites only the repriced product with its tiers, keeping its stock and catalog position', () =>
  withMerchandise(decodeState(tieredInput), (fixture) =>
    Effect.gen(function* changePricePersistence() {
      const before = yield* rowsOf(fixture);
      const { revision } = yield* runCommand(fixture, { _tag: 'ChangePrice', id: 'p2', priceMinor: 100 });
      expect(revision).toBe(fixture.revision + 1);
      const after = yield* rowsOf(fixture);

      const p2Before = yield* requiredFixtureValue(productRow(before, 'p2'));
      const p2After = yield* requiredFixtureValue(productRow(after, 'p2'));
      expect(p2After.currentPriceMinor).toBe(100);
      expect(p2After.grossPriceMinor).toBe(121);
      expect(p2After.ordinal).toBe(p2Before.ordinal);
      expect(p2After.createdAt).toEqual(p2Before.createdAt);
      expect(p2After.updatedAt.toISOString()).toBe(nowIso);
      const document = decodeProductDocument(p2After.document);
      expect(document.currentPriceMinor).toBe(100);
      expect(document.priceHistory.length).toBe(1);
      expect(document.updatedAt).toBe(nowIso);
      expect(
        after.tiers
          .filter((row) => row.productId === 'p2')
          .map((row) => [
            row.variantPosition,
            row.position,
            row.minimumQuantity,
            row.priceMinor,
            row.priceExcludingVatMinor,
          ]),
      ).toEqual([
        [-1, 0, 1, 121, 100],
        [-1, 1, 10, 109, 90],
      ]);

      expect(after.products.filter((row) => row.id !== 'p2')).toEqual(before.products.filter((row) => row.id !== 'p2'));
      expect(othersOf(after.tiers, ['p2'])).toEqual(othersOf(before.tiers, ['p2']));
      expect(after.variants).toEqual(before.variants);
      expect(after.movements).toEqual(before.movements);
      expect(after.orders).toEqual(before.orders);
      expect(after.categories).toEqual(before.categories);

      // A variant price change rewrites that product's variants but keeps their stock.
      yield* runCommand(fixture, { _tag: 'ChangePrice', id: 'p1', priceMinor: 200, variantId: 'v1' });
      const variantAfter = yield* rowsOf(fixture);
      const v1 = yield* requiredFixtureValue(variantAfter.variants.find((row) => row.variantId === 'v1'));
      expect(v1.priceMinor).toBe(200);
      expect(v1.grossPriceMinor).toBe(242);
      expect(v1.stockOnHand).toBe(5);
      expect(decodeVariantDocument(v1.document).priceHistory?.length).toBe(1);
      const p1 = yield* requiredFixtureValue(productRow(variantAfter, 'p1'));
      expect(p1.grossPriceMinor).toBe(242);
      expect(p1.stockOnHand).toBe(5);
      expect(p1.stockValueMinor).toBe(1000);
      expect(p1.ordinal).toBe((yield* requiredFixtureValue(productRow(before, 'p1'))).ordinal);
      expect(variantAfter.products.filter((row) => row.id !== 'p1')).toEqual(
        after.products.filter((row) => row.id !== 'p1'),
      );
      expect(yield* headRevision(fixture)).toBe(fixture.revision + 2);
    }),
  ),
);

it.live('persistChange against a stale revision reports a conflict instead of a revision', () =>
  withMerchandise(catalogState, (fixture) =>
    Effect.gen(function* staleRevisionConflict() {
      const before = yield* rowsOf(fixture);
      const command = yield* decodeWorkingCommand({ _tag: 'ChangePrice', id: 'p3', priceMinor: 70 });
      const outcome = yield* fixture.db
        .transaction((transaction) =>
          Effect.gen(function* staleRevisionTransaction() {
            const head = yield* requiredFixtureValue(yield* loadHead(transaction, fixture.scope, { lock: true }));
            const working = yield* loadWorkingSet(transaction, fixture.scope, head, workingSetRequestOf(command, 'x'));
            const change = yield* evolveMerchandiseState(working.state, command, {
              actor,
              now,
              resourceId: 'x',
              tax: TEST_TAX,
            });
            const stale = { ...working, revision: working.revision + 7 };
            const revision = yield* persistChange(transaction, fixture.scope, stale, change.state, now, TEST_RATES, {});
            // Persistence turns `undefined` into a revision conflict, which rolls the transaction back.
            return revision ?? (yield* Effect.fail('conflict'));
          }),
        )
        .pipe(Effect.flip);
      expect(outcome).toBe('conflict');
      expect(yield* rowsOf(fixture)).toEqual(before);
    }),
  ),
);

it.live('UpdateCategory rename renames every product of the category in column and document', () => {
  const input = {
    ...catalogInput,
    products: [
      ...catalogInput.products,
      {
        ...decodeProductDocument(catalogInput.products[1]),
        category: 'Šrouby',
        categoryId: 'c',
        categoryPathIds: ['c', 'r'],
        id: 'p5',
        isSale: false,
        name: 'Šroub nerezový',
        sku: 'P5',
      },
    ],
  };
  return withMerchandise(decodeState(input), (fixture) =>
    Effect.gen(function* renameCategoryPersistence() {
      const before = yield* rowsOf(fixture);
      const { revision } = yield* runCommand(fixture, {
        _tag: 'UpdateCategory',
        id: 'c',
        patch: { name: 'Metrické šrouby' },
      });
      expect(revision).toBe(fixture.revision + 1);
      const after = yield* rowsOf(fixture);

      const category = yield* requiredFixtureValue(after.categories.find((row) => row.id === 'c'));
      expect(category.name).toBe('Metrické šrouby');
      expect(decodeCategoryHistory(category.history).length).toBe(1);
      expect(category.ordinal).toBe(
        (yield* requiredFixtureValue(before.categories.find((row) => row.id === 'c'))).ordinal,
      );
      expect(after.categories.find((row) => row.id === 'r')).toEqual(before.categories.find((row) => row.id === 'r'));

      for (const id of ['p1', 'p5']) {
        const old = yield* requiredFixtureValue(productRow(before, id));
        const renamed = yield* requiredFixtureValue(productRow(after, id));
        expect(renamed.category).toBe('Metrické šrouby');
        expect(renamed.updatedAt.toISOString()).toBe(nowIso);
        // The rename edits the stored document in place, so it keeps the rate a rollback reads (`rollbackVatRateOf`).
        expect(renamed.document).toEqual({
          ...decodeProductDocument(old.document),
          category: 'Metrické šrouby',
          updatedAt: nowIso,
          vatRate: (yield* Schema.decodeUnknownEffect(Schema.Struct({ vatRate: Schema.Number }))(old.document)).vatRate,
        });
        expect({ ...renamed, category: old.category, document: old.document, updatedAt: old.updatedAt }).toEqual(old);
      }
      expect(untouched(after)).toEqual(untouched(before));
      expect(after.variants).toEqual(before.variants);
      expect(after.tiers).toEqual(before.tiers);
      expect(after.movements).toEqual(before.movements);
      expect(after.orders).toEqual(before.orders);

      // The renamed documents still decode.
      const snapshot = yield* requiredFixtureValue(yield* readSnapshot(fixture.db, fixture.scope));
      expect(
        snapshot?.state.products.filter((product) => product.categoryId === 'c').map((product) => product.category),
      ).toEqual(['Metrické šrouby', 'Metrické šrouby']);
    }),
  );
});

it.live('CreateCategory grows the tree after products exist; a product moved into it is listed under its slug', () =>
  withMerchandise(decodeState(catalogInput), (fixture) =>
    Effect.gen(function* createCategoryPersistence() {
      const before = yield* rowsOf(fixture);
      const { revision } = yield* runCommand(fixture, {
        _tag: 'CreateCategory',
        id: 'nove',
        name: 'Nové šrouby',
        parentId: 'r',
        slug: 'nove-srouby',
      });
      expect(revision).toBe(fixture.revision + 1);
      const after = yield* rowsOf(fixture);
      const created = yield* requiredFixtureValue(after.categories.find((row) => row.id === 'nove'));
      expect(created.parentId).toBe('r');
      expect(created.published).toBe(true);
      expect(after.categories.length).toBe(before.categories.length + 1);
      expect(after.categories.find((row) => row.id === 'r')?.hasChildren).toBe(true);

      yield* runCommand(fixture, { _tag: 'UpdateProduct', id: 'p1', patch: { categoryId: 'nove' } });
      const moved = yield* requiredFixtureValue(productRow(yield* rowsOf(fixture), 'p1'));
      expect(moved.categoryId).toBe('nove');
      expect(moved.category).toBe('Nové šrouby');

      const listed = yield* storefrontProducts(fixture.db, fixture.scope, {
        query: yield* Schema.decodeEffect(StorefrontCatalogQuerySchema)({
          categorySlug: 'nove-srouby',
          fields: 'card',
        }),
      });
      expect(listed.products.map((product) => product.id)).toEqual(['p1']);
      // The storefront navigation shows the roots and the children of the active category.
      const nodes = yield* categoryTree(fixture.db, fixture.scope, { activeId: 'r', storefront: true });
      expect(nodes.map((node) => node.id)).toContain('nove');
    }),
  ),
);

it.live('UpdateCategory without a rename leaves every product row alone', () =>
  withMerchandise(catalogState, (fixture) =>
    Effect.gen(function* updateCategoryWithoutRename() {
      const before = yield* rowsOf(fixture);
      yield* runCommand(fixture, { _tag: 'UpdateCategory', id: 'c', patch: { heading: 'Metrické šrouby DIN' } });
      const after = yield* rowsOf(fixture);
      expect(after.categories.find((row) => row.id === 'c')?.heading).toBe('Metrické šrouby DIN');
      expect(after.products).toEqual(before.products);
    }),
  ),
);

it.live('secondary membership persists through locked working sets and filters without duplicate products', () =>
  withMerchandise(withStoredGross(decodeState(richInput)), (fixture) =>
    Effect.gen(function* categoryMembershipPersistence() {
      yield* runCommand(fixture, {
        _tag: 'CreateCategory',
        id: 'secondary',
        name: 'Sport',
        parentId: null,
        slug: 'sport',
      });
      const before = yield* rowsOf(fixture);
      yield* runCommand(fixture, {
        _tag: 'UpdateProduct',
        id: 'p1',
        patch: { additionalCategoryIds: ['secondary'] },
      });
      const stored = yield* rowsOf(fixture);
      const row = yield* requiredFixtureValue(productRow(stored, 'p1'));
      expect(row.categoryId).toBe('c');
      expect(row.categoryPathIds).toEqual(['c', 'r', 'secondary']);
      expect(decodeProductDocument(row.document).additionalCategoryIds).toEqual(['secondary']);
      const snapshot = yield* requiredFixtureValue(yield* readSnapshot(fixture.db, fixture.scope));
      expect(snapshot.state.products.find((product) => product.id === 'p1')?.additionalCategoryIds).toEqual([
        'secondary',
      ]);
      const page = yield* storefrontProducts(fixture.db, fixture.scope, {
        query: yield* Schema.decodeEffect(StorefrontCatalogQuerySchema)({ categorySlug: 'sport', fields: 'card' }),
      });
      expect(page.total).toBe(1);
      expect(page.products.map((product) => product.id)).toEqual(['p1']);
      // A move with no new additional field must load and retain the stored secondary category.
      yield* runCommand(fixture, { _tag: 'UpdateProduct', id: 'p1', patch: { categoryId: 'r' } });
      const moved = yield* rowsOf(fixture);
      expect((yield* requiredFixtureValue(productRow(moved, 'p1'))).categoryPathIds).toEqual(['r', 'secondary']);
      expect(moved.variants).toEqual(before.variants);
      expect(moved.tiers).toEqual(before.tiers);
      expect(moved.movements).toEqual(before.movements);
      expect(moved.orders).toEqual(before.orders);
      yield* runCommand(fixture, { _tag: 'UpdateProduct', id: 'p1', patch: { additionalCategoryIds: [] } });
      const removed = yield* storefrontProducts(fixture.db, fixture.scope, {
        query: yield* Schema.decodeEffect(StorefrontCatalogQuerySchema)({ categorySlug: 'sport', fields: 'card' }),
      });
      expect(removed.total).toBe(0);
    }),
  ),
);

it.live('Bulk native memberships commit one scoped delta and roll back entirely on a later invalid primary', () =>
  withMerchandise(withStoredGross(decodeState(richInput)), (fixture) =>
    Effect.gen(function* bulkCategoryMembershipPersistence() {
      yield* runCommand(fixture, {
        _tag: 'CreateCategory',
        id: 'secondary',
        name: 'Sport',
        parentId: null,
        slug: 'sport',
      });
      const before = yield* rowsOf(fixture);
      // p1 has a valid primary; p2's legacy primary x is absent from the category table.
      const failure = yield* runCommand(fixture, {
        _tag: 'BulkUpdateProducts',
        ids: ['p1', 'p2'],
        patch: { additionalCategoryIds: ['secondary'] },
      }).pipe(Effect.flip);
      expect(Schema.is(MerchandiseLifecycleConflict)(failure)).toBe(true);
      expect(yield* rowsOf(fixture)).toEqual(before);
      const missingProduct = yield* runCommand(fixture, {
        _tag: 'BulkUpdateProducts',
        ids: ['p1', 'missing'],
        patch: { additionalCategoryIds: ['secondary'] },
      }).pipe(Effect.flip);
      expect(Schema.is(MerchandiseNotFound)(missingProduct)).toBe(true);
      expect(yield* rowsOf(fixture)).toEqual(before);
      const missingCategory = yield* runCommand(fixture, {
        _tag: 'BulkUpdateProducts',
        ids: ['p1', 'p3'],
        patch: { additionalCategoryIds: ['missing'] },
      }).pipe(Effect.flip);
      expect(Schema.is(MerchandiseLifecycleConflict)(missingCategory)).toBe(true);
      expect(yield* rowsOf(fixture)).toEqual(before);
      const result = yield* runCommand(fixture, {
        _tag: 'BulkUpdateProducts',
        ids: ['p1', 'p1', 'p3'],
        patch: { additionalCategoryIds: ['secondary'], categoryId: 'r' },
      });
      expect(result.revision).toBe((before.head?.revision ?? -1) + 1);
      expect(result.change.entityIds).toEqual(['p1', 'p3']);
      const after = yield* rowsOf(fixture);
      for (const id of ['p1', 'p3']) {
        const row = yield* requiredFixtureValue(productRow(after, id));
        const document = decodeProductDocument(row.document);
        expect(row.categoryId).toBe('r');
        expect(row.categoryPathIds).toEqual(['r', 'secondary']);
        expect(document.additionalCategoryIds).toEqual(['secondary']);
        expect(document.contentHistory?.at(-1)?.fields).toContain('Další kategorie');
        expect(row.currentPriceMinor).toBe((yield* requiredFixtureValue(productRow(before, id))).currentPriceMinor);
      }
      expect(after.products.filter((row) => !['p1', 'p3'].includes(row.id))).toEqual(
        before.products.filter((row) => !['p1', 'p3'].includes(row.id)),
      );
      expect(after.variants).toEqual(before.variants);
      expect(after.tiers).toEqual(before.tiers);
      expect(after.movements).toEqual(before.movements);
      expect(after.orders).toEqual(before.orders);
      const page = yield* storefrontProducts(fixture.db, fixture.scope, {
        query: yield* Schema.decodeEffect(StorefrontCatalogQuerySchema)({ categorySlug: 'sport', fields: 'card' }),
      });
      expect(page.total).toBe(2);
      expect(new Set(page.products.map((product) => product.id))).toEqual(new Set(['p1', 'p3']));
      yield* runCommand(fixture, {
        _tag: 'BulkUpdateProducts',
        ids: ['p1', 'p3'],
        patch: { categoryId: 'c' },
      });
      const moved = yield* rowsOf(fixture);
      for (const id of ['p1', 'p3']) {
        expect((yield* requiredFixtureValue(productRow(moved, id))).categoryPathIds).toEqual(['c', 'r', 'secondary']);
      }
      yield* runCommand(fixture, {
        _tag: 'BulkUpdateProducts',
        ids: ['p1', 'p3'],
        patch: { additionalCategoryIds: [] },
      });
      const removed = yield* storefrontProducts(fixture.db, fixture.scope, {
        query: yield* Schema.decodeEffect(StorefrontCatalogQuerySchema)({ categorySlug: 'sport', fields: 'card' }),
      });
      expect(removed.total).toBe(0);
    }),
  ),
);

// ------------------------------------------------------------------------------------------------ archive and delete

const decodeView = Schema.decodeSync(RecordsViewSchema);
/** The product ids a staff (or storefront) records read lists for `view`, sorted. */
const listedIds = (fixture: MerchandiseFixture, view: typeof RecordsViewSchema.Encoded, storefront = false) =>
  staffProducts(fixture.db, fixture.scope, decodeView(view), storefront).pipe(
    Effect.map((page) =>
      Arr.sort(
        page.products.map((product) => String(product.id)),
        Order.String,
      ),
    ),
  );
const storefrontCard = (fixture: MerchandiseFixture, id: string) =>
  storefrontProducts(fixture.db, fixture.scope, {
    query: { fields: 'card', productIds: [Schema.decodeUnknownSync(ProductIdSchema)(id)] },
  }).pipe(Effect.map((page) => page.products.map((product) => String(product.id))));

it.live(
  'ArchiveProduct hides a live product from lists and storefront in one write; RestoreProduct brings it back',
  () =>
    withMerchandise(withStoredGross(decodeState(richInput)), (fixture) =>
      Effect.gen(function* archiveAndRestore() {
        const before = yield* rowsOf(fixture);
        const p1Before = yield* requiredFixtureValue(productRow(before, 'p1'));
        expect([p1Before.active, p1Before.published, p1Before.archived]).toEqual([true, true, false]);
        expect(yield* listedIds(fixture, {})).toContain('p1');
        expect(yield* storefrontCard(fixture, 'p1')).toEqual(['p1']);

        // An active, published product is archived in one command: one revision, no prior hide step.
        const archived = yield* runCommand(fixture, {
          _tag: 'ArchiveProduct',
          id: 'p1',
          reason: 'Úklid testovacích dat',
        });
        expect(archived.revision).toBe(fixture.revision + 1);
        const after = yield* rowsOf(fixture);
        const p1 = yield* requiredFixtureValue(productRow(after, 'p1'));
        expect([p1.active, p1.published, p1.archived]).toEqual([false, false, true]);
        const document = decodeProductDocument(p1.document);
        expect(document.demoArchive?.reason).toBe('Úklid testovacích dat');
        // Variants, tiers, stock ledger and stock columns, orders and media stay as they were.
        expect(document.images).toEqual(decodeProductDocument(p1Before.document).images);
        expect(p1.stockOnHand).toBe(p1Before.stockOnHand);
        expect(after.variants).toEqual(before.variants);
        expect(after.tiers).toEqual(before.tiers);
        expect(after.movements).toEqual(before.movements);
        expect(after.orders).toEqual(before.orders);
        expect(after.categories).toEqual(before.categories);
        expect(after.products.filter((row) => row.id !== 'p1')).toEqual(
          before.products.filter((row) => row.id !== 'p1'),
        );

        // Default list without it, the archived list with it (and the earlier archived p4), the detail finds it.
        expect(yield* listedIds(fixture, {})).not.toContain('p1');
        expect(yield* listedIds(fixture, { archived: true })).toEqual(['p1', 'p4']);
        expect(yield* listedIds(fixture, { productId: 'p1' })).toEqual(['p1']);
        // The archive flag is staff-only: the storefront still lists its other visible products.
        expect(yield* storefrontCard(fixture, 'p1')).toEqual([]);
        expect(yield* listedIds(fixture, { archived: true }, true)).toEqual(['p2', 'p3']);
        expect(yield* listedIds(fixture, { productId: 'p1' }, true)).toEqual([]);

        // A retried archive writes nothing.
        const retry = yield* runCommand(fixture, { _tag: 'ArchiveProduct', id: 'p1', reason: 'Úklid testovacích dat' });
        expect(retry.change.state).toBe(retry.working.state);
        expect(retry.revision).toBe(archived.revision);
        expect(yield* rowsOf(fixture)).toEqual(after);

        // Restore: back on the lists, still inactive and hidden, its category kept.
        const restored = yield* runCommand(fixture, { _tag: 'RestoreProduct', id: 'p1' });
        expect(restored.revision).toBe(fixture.revision + 2);
        const back = yield* requiredFixtureValue(productRow(yield* rowsOf(fixture), 'p1'));
        expect([back.active, back.published, back.archived]).toEqual([false, false, false]);
        expect(back.categoryId).toBe('c');
        expect(decodeProductDocument(back.document).demoArchive).toBeUndefined();
        expect(yield* listedIds(fixture, {})).toContain('p1');
        expect(yield* listedIds(fixture, { archived: true })).toEqual(['p4']);
        expect(yield* storefrontCard(fixture, 'p1')).toEqual([]);
        const restoreRetry = yield* runCommand(fixture, { _tag: 'RestoreProduct', id: 'p1' });
        expect(restoreRetry.change.state).toBe(restoreRetry.working.state);
        expect(yield* headRevision(fixture)).toBe(restored.revision);
        const stored = yield* rowsOf(fixture);
        expect(stored.variants).toEqual(before.variants);
        expect(stored.movements).toEqual(before.movements);
        expect(stored.orders).toEqual(before.orders);
      }),
    ),
);

it.live('ArchiveProduct against a stale revision rolls back and leaves the product live', () =>
  withMerchandise(catalogState, (fixture) =>
    Effect.gen(function* staleArchive() {
      const before = yield* rowsOf(fixture);
      const command = yield* decodeWorkingCommand({
        _tag: 'ArchiveProduct',
        id: 'p1',
        reason: 'Úklid testovacích dat',
      });
      const outcome = yield* fixture.db
        .transaction((transaction) =>
          Effect.gen(function* staleArchiveTransaction() {
            const head = yield* requiredFixtureValue(yield* loadHead(transaction, fixture.scope, { lock: true }));
            const working = yield* loadWorkingSet(transaction, fixture.scope, head, workingSetRequestOf(command, 'x'));
            const change = yield* evolveMerchandiseState(working.state, command, {
              actor,
              now,
              resourceId: 'x',
              tax: TEST_TAX,
            });
            const stale = { ...working, revision: working.revision + 3 };
            const revision = yield* persistChange(transaction, fixture.scope, stale, change.state, now, TEST_RATES, {});
            return revision ?? (yield* Effect.fail('conflict'));
          }),
        )
        .pipe(Effect.flip);
      expect(outcome).toBe('conflict');
      expect(yield* rowsOf(fixture)).toEqual(before);
      expect(yield* listedIds(fixture, {})).toContain('p1');
    }),
  ),
);

it.live('DeleteCategory removes an empty category for good and refuses one a subcategory or live product holds', () =>
  withMerchandise(storedCatalog, (fixture) =>
    Effect.gen(function* deleteCategoryPersistence() {
      const refused = (id: string) =>
        runCommand(fixture, { _tag: 'DeleteCategory', id }).pipe(
          Effect.flip,
          Effect.map((failure) => Schema.is(MerchandiseLifecycleConflict)(failure)),
        );
      const initial = yield* rowsOf(fixture);
      // r: its subcategory c is not part of the working set the command names; the store loads it.
      expect(yield* refused('r')).toBe(true);
      // c: p1's primary category.
      expect(yield* refused('c')).toBe(true);
      expect(yield* rowsOf(fixture)).toEqual(initial);
      const missing = yield* runCommand(fixture, { _tag: 'DeleteCategory', id: 'missing' }).pipe(Effect.flip);
      expect(Schema.is(MerchandiseNotFound)(missing)).toBe(true);

      // An additional category of a live product is held too.
      yield* runCommand(fixture, { _tag: 'CreateCategory', id: 'extra', name: 'Extra', parentId: 'r', slug: 'extra' });
      yield* runCommand(fixture, { _tag: 'UpdateProduct', id: 'p3', patch: { additionalCategoryIds: ['extra'] } });
      const held = yield* rowsOf(fixture);
      expect(yield* refused('extra')).toBe(true);
      expect(yield* rowsOf(fixture)).toEqual(held);

      // Once its only products are archived, the category goes; an archived product no longer holds it.
      yield* runCommand(fixture, { _tag: 'ArchiveProduct', id: 'p3', reason: 'Úklid testovacích dat' });
      const beforeDelete = yield* rowsOf(fixture);
      const deleted = yield* runCommand(fixture, { _tag: 'DeleteCategory', id: 'extra' });
      expect(deleted.revision).toBe((beforeDelete.head?.revision ?? -1) + 1);
      yield* runCommand(fixture, { _tag: 'ArchiveProduct', id: 'p1', reason: 'Úklid testovacích dat' });
      yield* runCommand(fixture, { _tag: 'DeleteCategory', id: 'c' });

      // Gone after a reload: no row, not in the snapshot, the parent has no children left.
      const after = yield* rowsOf(fixture);
      expect(after.categories.map((row) => row.id)).toEqual(['r']);
      expect(after.categories[0]?.hasChildren).toBe(false);
      const snapshot = yield* requiredFixtureValue(yield* readSnapshot(fixture.db, fixture.scope));
      expect((snapshot.state.categories ?? []).map((category) => category.id)).toEqual(['r']);
      expect(after.variants).toEqual(beforeDelete.variants);
      expect(after.movements).toEqual(beforeDelete.movements);
      expect(after.orders).toEqual(beforeDelete.orders);
      const retry = yield* runCommand(fixture, { _tag: 'DeleteCategory', id: 'c' }).pipe(Effect.flip);
      expect(Schema.is(MerchandiseNotFound)(retry)).toBe(true);

      // Restoring drops memberships of the deleted categories: p3 keeps r without extra, p1 keeps none.
      yield* runCommand(fixture, { _tag: 'RestoreProduct', id: 'p3' });
      yield* runCommand(fixture, { _tag: 'RestoreProduct', id: 'p1' });
      const restored = yield* rowsOf(fixture);
      const p3 = yield* requiredFixtureValue(productRow(restored, 'p3'));
      expect(p3.categoryId).toBe('r');
      expect(p3.categoryPathIds).toEqual(['r']);
      expect(decodeProductDocument(p3.document).additionalCategoryIds ?? []).toEqual([]);
      const p1 = yield* requiredFixtureValue(productRow(restored, 'p1'));
      expect(p1.categoryId).toBeNull();
      expect(decodeProductDocument(p1.document).categoryId).toBeUndefined();
    }),
  ),
);

it.live('archive and category delete stay inside their own company', () =>
  withMerchandise(catalogState, (other) =>
    withMerchandise(catalogState, (fixture) =>
      Effect.gen(function* companyIsolation() {
        const otherBefore = yield* rowsOf(other);
        yield* runCommand(fixture, { _tag: 'ArchiveProduct', id: 'p1', reason: 'Úklid testovacích dat' });
        yield* runCommand(fixture, { _tag: 'DeleteCategory', id: 'c' });
        expect((yield* rowsOf(fixture)).categories.map((row) => row.id)).toEqual(['r']);
        // The other company's same ids are untouched and its lists still show the product.
        expect(yield* rowsOf(other)).toEqual(otherBefore);
        expect(yield* listedIds(other, {})).toContain('p1');
        expect(yield* listedIds(other, { archived: true })).toEqual([]);
        // Its c still holds p1, so its own delete is refused.
        const refused = yield* runCommand(other, { _tag: 'DeleteCategory', id: 'c' }).pipe(Effect.flip);
        expect(Schema.is(MerchandiseLifecycleConflict)(refused)).toBe(true);
      }),
    ),
  ),
);

// ------------------------------------------------------------------------------------------------ ERP import filter

type ErpImportFilter = NonNullable<typeof RecordsViewSchema.Type.orderErpImport>;

/** The ids (in list order) and total of the staff order list filtered by the ERP import state. */
const erpFilteredOrders = (fixture: MerchandiseFixture, orderErpImport: ErpImportFilter) =>
  orderPage(fixture.db, fixture.scope, decodeView({ orderErpImport })).pipe(
    Effect.map(({ orders: page, total }) => ({ ids: page.map((entry) => entry.id), total })),
  );

const [baseOrder] = catalogInput.orders;
const erpFilterOrder = (
  id: string,
  number: string,
  createdAt: string,
  fields: Partial<typeof OrderSchema.Encoded> = {},
) => ({ ...baseOrder, clientRequestId: `erp-filter-${id}`, createdAt, id, number, ...fields });

it.live('the staff order list filters by what the ERP integrator reported, the longest waiting first', () => {
  const state = decodeState({
    ...catalogInput,
    orders: [
      erpFilterOrder('w-old', 'OBJ-2026-0101', '2026-10-19T08:00:00.000Z'),
      erpFilterOrder('w-older', 'OBJ-2026-0102', '2026-10-18T08:00:00.000Z'),
      // Placed after any clock this test runs at: waiting, never overdue.
      erpFilterOrder('w-new', 'OBJ-2026-0103', '2999-01-01T00:00:00.000Z'),
      erpFilterOrder('cancelled', 'OBJ-2026-0104', '2026-10-17T08:00:00.000Z', { status: 'CANCELLED' }),
      erpFilterOrder('imported', 'OBJ-2026-0105', '2026-10-19T09:00:00.000Z', {
        erpImport: { _tag: 'Imported', documentNumber: 'OPP-47/2025', reportedAt: at },
      }),
      erpFilterOrder('rejected', 'OBJ-2026-0106', '2026-10-19T09:30:00.000Z', {
        erpImport: { _tag: 'Rejected', reason: 'Chybí IČO', rejectedSince: at },
      }),
    ],
  });
  return withMerchandise(withStoredGross(state), (fixture) =>
    Effect.gen(function* erpImportFilter() {
      expect(yield* erpFilteredOrders(fixture, 'WAITING')).toEqual({ ids: ['w-older', 'w-old', 'w-new'], total: 3 });
      expect(yield* erpFilteredOrders(fixture, 'OVERDUE')).toEqual({ ids: ['w-older', 'w-old'], total: 2 });
      expect(yield* erpFilteredOrders(fixture, 'REJECTED')).toEqual({ ids: ['rejected'], total: 1 });
      expect(yield* erpFilteredOrders(fixture, 'IMPORTED')).toEqual({ ids: ['imported'], total: 1 });
    }),
  );
});
