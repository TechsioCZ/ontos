// CI-only native PostgreSQL proof. No database is started by this fixture.
import { PgClient } from '@effect/sql-pg';
import { and, eq } from 'drizzle-orm';
import { EffectLogger } from 'drizzle-orm/effect-core';
import { EffectCache } from 'drizzle-orm/cache/core/cache-effect';
import { make } from 'drizzle-orm/effect-postgres';
import { DateTime, Deferred, Effect, Fiber, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { RecordsViewSchema } from '../../shared/apis/records.ts';
import { DemoOrderExportRequestSchema } from '../../shared/apis/demo-order-export.ts';
import type { OrderStatus } from '@app/merchandise-storefront-contracts/merchandise-model';
import { merchandiseRelations, orders } from '../../src/database/schema.ts';
import {
  orderExportPage,
  orderPage,
  storefrontCustomerOrders,
  storefrontPaymentOrder,
  storefrontProducts,
} from '../../src/services/merchandise-queries.ts';
import { lockHeadForWrite, replaceSnapshot, whereScope } from '../../src/services/merchandise-store.ts';
import type { MerchandiseFixture } from './support/merchandise-database.ts';
import { at, catalogInput, catalogState, decodeState, withMerchandise } from './support/merchandise-database.ts';

const document = (id: string, number: string, status: OrderStatus = 'NEW') => ({
  channel: 'STOREFRONT',
  createdAt: at,
  id,
  lines: [
    {
      productId: 'snapshot-product',
      productName: 'Snapshot product',
      quantity: 2,
      sku: 'PUBLIC-SNAPSHOT-SKU',
      taxClassificationCode: 'cz.vat.standard',
      unitPriceMinor: 1210,
      vatRate: 21,
    },
  ],
  number,
  partyId: 'storefront-guest',
  pricesIncludeVat: true,
  status,
  totalMinor: 2420,
  totalVatMinor: 420,
  updatedAt: at,
});
const baseline = decodeState({
  movements: [],
  orders: [
    document('older', 'OBJ-2026-0001'),
    { ...document('newer', 'OBJ-2026-0002', 'CANCELLED'), channel: 'STAFF' },
    {
      ...document('removed', 'OBJ-2026-0003'),
      demoCleanup: {
        actor: {
          principalId: '20000000-0000-4000-8000-000000000002',
          tenantId: '20000000-0000-4000-8000-000000000001',
        },
        at,
        reason: 'Removed fixture order',
      },
    },
  ],
  products: [],
});
const view = (input: typeof RecordsViewSchema.Encoded = {}) => Schema.decodeUnknownSync(RecordsViewSchema)(input);
const summary = (page: Effect.Success<ReturnType<typeof orderPage>>) => ({
  ids: page.orders.map(({ id }) => id),
  total: page.total,
});

/** Observe real Drizzle statements without replacing the query executor or synthesizing PostgreSQL responses. */
const observedDatabase = (
  fixture: MerchandiseFixture,
  logQuery: (statement: string, params: unknown[]) => Effect.Effect<void>,
) =>
  make({ relations: merchandiseRelations }).pipe(
    Effect.provideService(PgClient.PgClient, fixture.db.$client),
    Effect.provideService(EffectLogger, { logQuery }),
    Effect.provideServiceEffect(EffectCache, EffectCache.make),
  );

it.live('a committed import cannot split a search page from its matched leaf and prices', () =>
  withMerchandise(catalogState, (fixture) =>
    Effect.gen(function* concurrentSearch() {
      const imported = decodeState({
        ...catalogInput,
        products: catalogInput.products.map((product) =>
          product.id === 'p1'
            ? {
                ...product,
                variants: [
                  {
                    attributes: '',
                    id: 'v1',
                    name: 'New leaf',
                    priceMinor: 200,
                    priceTiers: [{ minimumQuantity: 1, priceExcludingVatMinor: 200, priceMinor: 242 }],
                    sku: 'P1-M8',
                  },
                ],
              }
            : product,
        ),
      });
      const ready = yield* Deferred.make<boolean>();
      const commit = yield* Deferred.make<boolean>();
      const writer = yield* fixture.db
        .transaction((tx) =>
          Effect.gen(function* importSnapshot() {
            yield* lockHeadForWrite(tx, fixture.scope);
            const revision = yield* replaceSnapshot(tx, fixture.scope, imported);
            yield* Deferred.succeed(ready, true);
            yield* Deferred.await(commit);
            return revision;
          }),
        )
        .pipe(Effect.ensuring(Deferred.succeed(ready, true)), Effect.forkChild);
      yield* Deferred.await(ready);
      const statements: string[] = [];
      const db = yield* observedDatabase(fixture, (statement) =>
        Effect.gen(function* observeSearch() {
          statements.push(statement);
          // Force the commit at the former page/leaf split if a second statement ever comes back.
          if (statements.length === 2) {
            yield* Deferred.succeed(commit, true);
            yield* Fiber.await(writer);
          }
        }),
      );
      const query = { fields: 'card', q: 'P1-M8' } as const;
      const page = yield* db
        .transaction((tx) =>
          Effect.gen(function* search() {
            // The import holds the head and has replaced the leaf. The search must not wait for it,
            // and the import must in turn commit before this reader releases its connection.
            const before = yield* storefrontProducts(tx, fixture.scope, { query });
            yield* Deferred.succeed(commit, true);
            expect(yield* Fiber.join(writer)).toBe(fixture.revision + 1);
            return before;
          }),
        )
        .pipe(Effect.ensuring(Deferred.succeed(commit, true)));
      expect(statements).toHaveLength(1);
      expect(page.head.revision).toBe(fixture.revision);
      expect(page.products[0]?.searchMatch).toMatchObject({
        kind: 'single',
        variant: { name: 'M8 × 20', priceMinor: 100 },
      });
      const after = yield* storefrontProducts(fixture.db, fixture.scope, { query });
      expect(after.head.revision).toBe(fixture.revision + 1);
      expect(after.products[0]?.searchMatch).toMatchObject({
        kind: 'single',
        variant: { grossPriceMinor: 242, name: 'New leaf', priceMinor: 200 },
      });
    }),
  ),
);

it.live('one statement retains the filtered count for zero-sized, empty and out-of-range order pages', () =>
  withMerchandise(baseline, (fixture) =>
    Effect.gen(function* orderPageEdges() {
      const statements: string[] = [];
      const db = yield* observedDatabase(fixture, (statement) =>
        Effect.sync(() => {
          statements.push(statement);
        }),
      );
      const read = (input: typeof RecordsViewSchema.Encoded = {}) =>
        Effect.gen(function* oneStatementPage() {
          const before = statements.length;
          const page = yield* orderPage(db, fixture.scope, view(input));
          expect(statements.length - before).toBe(1);
          return summary(page);
        });
      // Equal creation timestamps still have a stable ordinal tie-breaker; removal remains excluded.
      expect(yield* read({ ordersLimit: 1 })).toEqual({ ids: ['newer'], total: 2 });
      expect(yield* read({ ordersLimit: 1, ordersOffset: 1 })).toEqual({ ids: ['older'], total: 2 });
      expect(yield* read({ ordersLimit: 1, ordersOffset: 2 })).toEqual({ ids: [], total: 2 });
      expect(yield* read({ ordersLimit: 1, ordersOffset: 100 })).toEqual({ ids: [], total: 2 });
      expect(yield* read({ ordersLimit: 0 })).toEqual({ ids: [], total: 2 });
      expect(yield* read({ orderId: 'absent' })).toEqual({ ids: [], total: 0 });
      expect(yield* read({ orderId: 'removed' })).toEqual({ ids: [], total: 0 });
      expect(yield* read({ orderId: 'older' })).toEqual({ ids: ['older'], total: 1 });
      expect(yield* read({ orderStatus: 'CANCELLED' })).toEqual({ ids: ['newer'], total: 1 });
      expect(yield* read({ taggedOrderIds: ['older'] })).toEqual({ ids: ['older'], total: 1 });
      expect(yield* read({ taggedOrderIds: [] })).toEqual({ ids: [], total: 0 });
      expect(yield* read({ orderSearch: '0001' })).toEqual({ ids: ['older'], total: 1 });
    }),
  ),
);

it.live('an actually empty order collection returns its zero count in one statement', () =>
  withMerchandise({ movements: [], orders: [], products: [] }, (fixture) =>
    Effect.gen(function* emptyOrders() {
      const statements: string[] = [];
      const db = yield* observedDatabase(fixture, (statement) =>
        Effect.sync(() => {
          statements.push(statement);
        }),
      );
      expect(summary(yield* orderPage(db, fixture.scope, view({ ordersOffset: 100 })))).toEqual({
        ids: [],
        total: 0,
      });
      expect(statements).toHaveLength(1);
    }),
  ),
);

const assertConcurrentOrderSnapshot = (fixture: MerchandiseFixture, change: 'insert' | 'remove') =>
  Effect.gen(function* concurrentOrderSnapshot() {
    const writerReady = yield* Deferred.make<boolean>();
    const releaseWriter = yield* Deferred.make<boolean>();
    const writerCommitted = yield* Deferred.make<boolean>();
    const writer = yield* Effect.forkChild(
      fixture.db
        .transaction((transaction) =>
          Effect.gen(function* heldOrderWrite() {
            if (change === 'insert') {
              const added = document('inserted', 'OBJ-2026-0004');
              yield* transaction.insert(orders).values({
                ...fixture.scope,
                channel: added.channel,
                createdAt: new Date(at),
                document: added,
                id: added.id,
                number: added.number,
                partyId: added.partyId,
                removed: false,
                searchText: added.number.toLowerCase(),
                status: added.status,
                totalMinor: added.totalMinor,
                updatedAt: new Date(at),
              });
            } else {
              yield* transaction.delete(orders).where(and(whereScope(orders, fixture.scope), eq(orders.id, 'newer')));
            }
            yield* Deferred.succeed(writerReady, true);
            yield* Deferred.await(releaseWriter);
          }),
        )
        .pipe(
          Effect.ensuring(Deferred.succeed(writerReady, true)),
          Effect.ensuring(Deferred.succeed(writerCommitted, true)),
        ),
    );
    yield* Deferred.await(writerReady);
    const statements: string[] = [];
    const db = yield* observedDatabase(fixture, (statement) =>
      Effect.gen(function* observeOrderRead() {
        statements.push(statement);
        // The old two-query implementation counts before the writer commits, then enters this second query.
        // Commit the real concurrent transaction at precisely that split: its page would disagree with its count.
        // The one-statement implementation never enters here; its snapshot sees the original two visible orders.
        if (statements.length === 2) {
          yield* Deferred.succeed(releaseWriter, true);
          yield* Deferred.await(writerCommitted);
        }
      }),
    );
    const page = yield* orderPage(db, fixture.scope, view()).pipe(
      Effect.ensuring(Deferred.succeed(releaseWriter, true)),
    );
    yield* Fiber.join(writer);
    expect(statements).toHaveLength(1);
    expect(summary(page)).toEqual({ ids: ['newer', 'older'], total: 2 });
    // This is a committed change, not a stub or a writer that was rolled back after the assertion.
    const afterCommit = yield* orderPage(fixture.db, fixture.scope, view());
    expect(summary(afterCommit)).toEqual(
      change === 'insert' ? { ids: ['inserted', 'newer', 'older'], total: 3 } : { ids: ['older'], total: 1 },
    );
  });

const concurrentOrderChange = (change: 'insert' | 'remove') =>
  withMerchandise(baseline, (fixture) => assertConcurrentOrderSnapshot(fixture, change));

it.live('a concurrent committed insertion cannot split the order count from its page snapshot', () =>
  concurrentOrderChange('insert'),
);
it.live('a concurrent committed removal cannot split the order count from its page snapshot', () =>
  concurrentOrderChange('remove'),
);

interface ExportOrderFields {
  erpImport?: unknown;
  status?: OrderStatus;
  updatedAt?: DateTime.Utc;
}
const exportDocument = (
  id: string,
  number: string,
  createdAt: string,
  { updatedAt, ...fields }: ExportOrderFields = {},
) => ({
  ...document(id, number),
  ...fields,
  createdAt,
  updatedAt: updatedAt === undefined ? createdAt : DateTime.formatIso(updatedAt),
});
const exportBaseline = decodeState({
  movements: [],
  orders: [
    exportDocument('a-pending', 'OBJ-2026-0101', '2026-10-18T08:00:00.000Z'),
    exportDocument('b-rejected', 'OBJ-2026-0102', '2026-10-18T09:00:00.000Z', {
      erpImport: { _tag: 'Rejected', reason: 'Chybí IČO', rejectedSince: at },
    }),
    exportDocument('c-imported', 'OBJ-2026-0103', '2026-10-18T10:00:00.000Z', {
      erpImport: { _tag: 'Imported', documentNumber: 'OPP-1/2026', reportedAt: at },
      status: 'SHIPPED',
    }),
    exportDocument('d-cancelled', 'OBJ-2026-0104', '2026-10-18T11:00:00.000Z', { status: 'CANCELLED' }),
    exportDocument('e-changed', 'OBJ-2026-0105', '2026-10-18T12:00:00.000Z', {
      status: 'CONFIRMED',
      updatedAt: DateTime.makeUnsafe('2026-10-20T08:00:00.000Z'),
    }),
  ],
  products: [],
});
const exportSummary = (
  db: Parameters<typeof orderExportPage>[0],
  scope: MerchandiseFixture['scope'],
  input: Partial<typeof DemoOrderExportRequestSchema.Encoded>,
) =>
  orderExportPage(
    db,
    scope,
    Schema.decodeUnknownSync(DemoOrderExportRequestSchema)({ limit: 100, offset: 0, ...input }),
  ).pipe(Effect.map((page) => ({ ids: page.orders.map(({ id }) => id), total: page.total })));
const insertExportOrder = (fixture: MerchandiseFixture, added: ReturnType<typeof exportDocument>) =>
  Effect.gen(function* insertLaterOrder() {
    yield* fixture.db.insert(orders).values({
      ...fixture.scope,
      channel: added.channel,
      createdAt: new Date(added.createdAt),
      document: added,
      id: added.id,
      number: added.number,
      partyId: added.partyId,
      removed: false,
      searchText: added.number.toLowerCase(),
      status: added.status,
      totalMinor: added.totalMinor,
      updatedAt: new Date(added.updatedAt),
    });
  });

it.live('a verified notification reads only its registered transaction on the same order', () => {
  const orderNumber = 'OBJ-2026-0255';
  const payment = {
    label: 'Kartou',
    method: 'ONLINE_GATEWAY',
    priceMinor: 0,
    provider: 'COMGATE',
    providerRef: 'CG-2',
    status: 'PENDING',
  };
  const attempts = [
    { currency: 'CZK', providerRef: 'CG-1', status: 'FAILED', totalMinor: 2420 },
    { currency: 'CZK', providerRef: 'CG-2', status: 'PENDING', totalMinor: 2420 },
    { currency: 'EUR', providerRef: 'CG-other', status: 'FAILED', totalMinor: 2420 },
  ];
  const state = decodeState({
    movements: [],
    orders: [{ ...document('gateway-retry', orderNumber), comgateAttempts: attempts, payment }],
    products: [],
  });
  return withMerchandise(state, ({ db, scope }) =>
    Effect.gen(function* transactionLookup() {
      const original = yield* storefrontPaymentOrder(db, scope, { orderNumber, providerRef: 'CG-1' });
      expect(original).toEqual({
        currency: 'CZK',
        id: 'gateway-retry',
        number: orderNumber,
        payment: { provider: 'COMGATE', providerRef: 'CG-1', status: 'FAILED' },
        totalMinor: 2420,
      });
      expect(yield* storefrontPaymentOrder(db, scope, { orderNumber })).toMatchObject({
        payment: { providerRef: 'CG-2' },
      });
      for (const providerRef of ['CG-other', 'CG-missing']) {
        expect(yield* storefrontPaymentOrder(db, scope, { orderNumber, providerRef })).toBeNull();
      }
    }),
  );
});

it.live('unconfirmed gateway payments and freight stay visible to staff but out of ERP exports and wait lists', () => {
  const card = { label: 'Kartou', method: 'ONLINE_GATEWAY', priceMinor: 0, provider: 'COMGATE', providerRef: 'CG-42' };
  const paid = { ...card, status: 'PAID', updatedAt: '2026-10-19T09:00:00.000Z' };
  const payments = [
    { ...card, status: 'PENDING' },
    { ...card, status: 'FAILED' },
    { ...card, status: 'CANCELLED' },
    { ...paid, provider: 'MOCK_HOSTED' },
    { ...paid, providerRef: 'invalid id' },
    { label: 'Kartou', method: 'ONLINE_GATEWAY', priceMinor: 0, status: 'PAID' },
    paid,
  ];
  const state = decodeState({
    movements: [],
    orders: [
      {
        ...document('awaiting-freight', 'OBJ-2026-0199'),
        payment: { label: 'Dobírka', method: 'CASH_ON_DELIVERY', priceMinor: 0, status: 'UNPAID' },
        shipping: {
          fromMinor: 24_000,
          label: 'TOPTRANS',
          method: 'TOPTRANS',
          priceMinor: 0,
          requiresReview: true,
          vatRate: 21,
        },
      },
      ...payments.map((payment, index) => ({ ...document(`card-${index}`, `OBJ-2026-020${index}`), payment })),
      {
        ...document('transfer', 'OBJ-2026-0207'),
        payment: { label: 'Převod', method: 'BANK_TRANSFER_ADVANCE', priceMinor: 0, status: 'UNPAID' },
      },
      {
        ...document('history', 'OBJ-2026-0208'),
        erpImport: { _tag: 'Imported', documentNumber: 'OPP-19/2026', reportedAt: at },
        payment: payments[0],
      },
    ],
    products: [],
  });
  return withMerchandise(state, ({ db, scope }) =>
    Effect.gen(function* gatewayExport() {
      expect(yield* exportSummary(db, scope, {})).toEqual({ ids: ['card-6', 'history', 'transfer'], total: 3 });
      expect(yield* exportSummary(db, scope, { erpImport: 'pending', limit: 1 })).toEqual({
        ids: ['card-6'],
        total: 2,
      });
      expect(yield* exportSummary(db, scope, { erpImport: 'pending', limit: 1, offset: 1 })).toEqual({
        ids: ['transfer'],
        total: 2,
      });
      expect(yield* exportSummary(db, scope, { erpImport: 'none' })).toEqual({ ids: ['card-6', 'transfer'], total: 2 });
      expect(yield* exportSummary(db, scope, { erpImport: 'imported' })).toEqual({ ids: ['history'], total: 1 });
      expect(yield* exportSummary(db, scope, { orderId: 'awaiting-freight' })).toEqual({ ids: [], total: 0 });
      expect(yield* exportSummary(db, scope, { orderId: 'card-0' })).toEqual({ ids: [], total: 0 });
      expect(yield* exportSummary(db, scope, { orderId: 'card-6' })).toEqual({ ids: ['card-6'], total: 1 });
      expect(summary(yield* orderPage(db, scope, view({ orderErpImport: 'WAITING' })))).toEqual({
        ids: ['transfer', 'card-6'],
        total: 2,
      });
      const staff = summary(yield* orderPage(db, scope, view()));
      expect(staff.total).toBe(state.orders.length);
      expect(staff.ids.toSorted()).toEqual(state.orders.map(({ id }) => id).toSorted());
    }),
  );
});

it.live('the integrator export filters by ERP report, status and change time, alone and combined', () =>
  withMerchandise(exportBaseline, (fixture) =>
    Effect.gen(function* exportFilters() {
      const all = ['a-pending', 'b-rejected', 'c-imported', 'd-cancelled', 'e-changed'];
      expect(yield* exportSummary(fixture.db, fixture.scope, {})).toEqual({ ids: all, total: 5 });
      expect(yield* exportSummary(fixture.db, fixture.scope, { erpImport: 'pending' })).toEqual({
        ids: ['a-pending', 'b-rejected', 'e-changed'],
        total: 3,
      });
      expect(yield* exportSummary(fixture.db, fixture.scope, { erpImport: 'rejected' })).toEqual({
        ids: ['b-rejected'],
        total: 1,
      });
      expect(yield* exportSummary(fixture.db, fixture.scope, { erpImport: 'imported' })).toEqual({
        ids: ['c-imported'],
        total: 1,
      });
      expect(yield* exportSummary(fixture.db, fixture.scope, { erpImport: 'none' })).toEqual({
        ids: ['a-pending', 'd-cancelled', 'e-changed'],
        total: 3,
      });
      expect(yield* exportSummary(fixture.db, fixture.scope, { excludeStatus: 'CANCELLED' })).toEqual({
        ids: ['a-pending', 'b-rejected', 'c-imported', 'e-changed'],
        total: 4,
      });
      expect(yield* exportSummary(fixture.db, fixture.scope, { status: ['SHIPPED'] })).toEqual({
        ids: ['c-imported'],
        total: 1,
      });
      expect(
        yield* exportSummary(fixture.db, fixture.scope, { excludeStatus: 'CANCELLED', status: ['CANCELLED'] }),
      ).toEqual({ ids: [], total: 0 });
      expect(yield* exportSummary(fixture.db, fixture.scope, { updatedSince: '2026-10-19T00:00:00.000Z' })).toEqual({
        ids: ['e-changed'],
        total: 1,
      });
      expect(
        yield* exportSummary(fixture.db, fixture.scope, {
          erpImport: 'pending',
          excludeStatus: 'CANCELLED',
          status: ['NEW', 'CONFIRMED'],
        }),
      ).toEqual({
        ids: ['a-pending', 'b-rejected', 'e-changed'],
        total: 3,
      });
      expect(
        yield* exportSummary(fixture.db, fixture.scope, {
          erpImport: 'pending',
          updatedSince: '2026-10-19T00:00:00.000Z',
        }),
      ).toEqual({
        ids: ['e-changed'],
        total: 1,
      });
    }),
  ),
);

it.live('an export page read while an order is added neither skips nor repeats an order', () =>
  withMerchandise(exportBaseline, (fixture) =>
    Effect.gen(function* stableExportPages() {
      const first = yield* exportSummary(fixture.db, fixture.scope, { limit: 2, offset: 0 });
      expect(first).toEqual({ ids: ['a-pending', 'b-rejected'], total: 5 });
      yield* insertExportOrder(
        fixture,
        exportDocument('f-added', 'OBJ-2026-0106', '2026-10-19T09:00:00.000Z', { status: 'NEW' }),
      );
      const second = yield* exportSummary(fixture.db, fixture.scope, { limit: 2, offset: 2 });
      expect(second).toEqual({ ids: ['c-imported', 'd-cancelled'], total: 6 });
      const third = yield* exportSummary(fixture.db, fixture.scope, { limit: 2, offset: 4 });
      expect(third).toEqual({ ids: ['e-changed', 'f-added'], total: 6 });
    }),
  ),
);

it.live('only staff see the accounting handoff; cancelled late payments never appear in a new export', () => {
  const state = decodeState({
    movements: [],
    orders: [
      {
        ...document('gateway-cancelled', 'OBJ-2026-0256', 'CANCELLED'),
        comgateAttempts: [
          { currency: 'CZK', paidAfterCancellationAt: at, providerRef: 'CG-1', status: 'PAID', totalMinor: 2420 },
          { currency: 'CZK', providerRef: 'CG-2', status: 'PENDING', totalMinor: 2420 },
        ],
        customerAccountId: 'customer-1',
        payment: {
          label: 'Kartou',
          method: 'ONLINE_GATEWAY',
          priceMinor: 0,
          provider: 'COMGATE',
          providerRef: 'CG-2',
          status: 'PENDING',
        },
      },
    ],
    products: [],
  });
  return withMerchandise(state, ({ db, scope }) =>
    Effect.gen(function* cancelledPayment() {
      const staff = yield* orderPage(db, scope, view({ orderStatus: 'CANCELLED' }));
      expect(staff.orders).toHaveLength(1);
      expect(staff.orders[0]?.paymentsAfterCancellation).toEqual([
        { currency: 'CZK', paidAt: DateTime.makeUnsafe(at), providerRef: 'CG-1', totalMinor: 2420 },
      ]);
      expect(staff.orders[0]).not.toHaveProperty('comgateAttempts');
      const customer = yield* storefrontCustomerOrders(db, scope, { customerAccountId: 'customer-1' });
      expect(customer.orders).toHaveLength(1);
      expect(customer.orders[0]).not.toHaveProperty('paymentsAfterCancellation');
      expect(customer.orders[0]).not.toHaveProperty('comgateAttempts');
      expect(yield* exportSummary(db, scope, { orderId: 'gateway-cancelled' })).toEqual({ ids: [], total: 0 });
    }),
  );
});
