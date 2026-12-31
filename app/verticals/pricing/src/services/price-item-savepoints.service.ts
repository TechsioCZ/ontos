import { ActionAuthorizationPreflightDatabase } from '@app/core-runtime';
import type { ActionAuthorizationPreflightTransaction } from '@app/core-runtime';
import { sql } from 'drizzle-orm';
import { Context, Effect, Layer, Result } from 'effect';

import { PricePersistenceUnavailable } from './price-persistence.service.ts';

/**
 * Runs the Prices of a bulk Action one after another, each in its own savepoint of the Action's open transaction. A
 * Price that fails is rolled back to where it began and answered; the Prices before and after it keep their writes.
 *
 * It hands out no database: the statements below are all it runs, and a Price is written through the Action's own
 * executor. Asked outside an open transaction it would open one of its own, so only a governed Action handler uses it.
 */
export class PriceItemSavepoints extends Context.Service<
  PriceItemSavepoints,
  {
    readonly attemptEach: <Item, Value, Failure, Requirements>(
      items: readonly Item[],
      attempt: (item: Item) => Effect.Effect<Value, Failure, Requirements>,
    ) => Effect.Effect<readonly Result.Result<Value, Failure>[], PricePersistenceUnavailable, Requirements>;
  }
>()('@app/pricing/services/price-item-savepoints.service/PriceItemSavepoints') {}

const unavailable = (cause: unknown) =>
  Object.defineProperty(
    new PricePersistenceUnavailable({ reason: 'The Prices of a bulk command could not be kept apart' }),
    'cause',
    { configurable: true, value: cause },
  );

/**
 * The preflight database is the Action runtime's own Core database: inside the Action it joins the open transaction, and
 * Core's pool guard ends a call that would take a second connection instead.
 */
export const PriceItemSavepointsLive = ActionAuthorizationPreflightDatabase.pipe(
  Effect.service,
  Effect.map((database) => ({
    attemptEach: Effect.fn('PriceItemSavepoints.attemptEach')(function* attemptEach<Item, Value, Failure, Requirements>(
      items: readonly Item[],
      attempt: (item: Item) => Effect.Effect<Value, Failure, Requirements>,
    ) {
      const outer = yield* Effect.context<Requirements>();
      // The transaction's own services stay in place; an item only gains what its handler requires.
      const withOuter = (inner: Context.Context<never>) => Context.merge(outer, inner);
      const attemptIn = Effect.fnUntraced(function* attemptIn(
        transaction: ActionAuthorizationPreflightTransaction,
        item: Item,
      ) {
        yield* transaction.execute(sql`savepoint price_bulk_item`, 'objects');
        const ended = yield* Effect.result(attempt(item)).pipe(Effect.updateContext(withOuter));
        if (Result.isFailure(ended)) {
          yield* transaction.execute(sql`rollback to savepoint price_bulk_item`, 'objects');
        }
        return ended;
      });
      return yield* database
        .transaction((transaction) => Effect.forEach(items, (item) => attemptIn(transaction, item), { concurrency: 1 }))
        .pipe(Effect.mapError(unavailable));
    }),
  })),
  Layer.effect(PriceItemSavepoints),
);
