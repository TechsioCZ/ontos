// CI-only native PostgreSQL proof. No database is started by this fixture.
import { PgClient } from '@effect/sql-pg';
import { and, eq } from 'drizzle-orm';
import { EffectLogger } from 'drizzle-orm/effect-core';
import { DefaultServices, make } from 'drizzle-orm/effect-postgres';
import { Deferred, Effect, Fiber, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { RecordsViewSchema } from '../../shared/apis/records.ts';
import type { OrderStatus } from '@app/merchandise-storefront-contracts/merchandise-model';
import { merchandiseRelations, orders } from '../../src/database/schema.ts';
import { orderPage } from '../../src/services/merchandise-queries.ts';
import { whereScope } from '../../src/services/merchandise-store.ts';
import type { MerchandiseFixture } from './support/merchandise-database.ts';
import { at, decodeState, withMerchandise } from './support/merchandise-database.ts';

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
    Effect.provide(DefaultServices),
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
