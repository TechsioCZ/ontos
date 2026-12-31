import { ActionAuthorizationPreflightDatabase } from '@app/core-runtime';
import type { ActionAuthorizationPreflightTransaction } from '@app/core-runtime';
import { sql } from 'drizzle-orm';
import { Context, Effect, Layer, Option, Result } from 'effect';

import { PricePersistenceUnavailable } from './price-persistence.service.ts';

/**
 * Runs the Prices of a bulk Action one after another in the Action's open transaction. A Price that fails is rolled back
 * to where it began and answered; the Prices before and after it keep their writes.
 *
 * Nearly every call writes all its Prices, so they first run together in one savepoint. The first failure that may have
 * left a write behind rolls all of them back, and they run once more, each in a savepoint of its own.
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
      /** Whether a failure ended its item before it ran any statement, so that nothing of it is to be rolled back. */
      ranNothing: (failure: Failure) => boolean,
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
      ranNothing: (failure: Failure) => boolean,
    ) {
      const outer = yield* Effect.context<Requirements>();
      // The transaction's own services stay in place; an item only gains what its handler requires.
      const withOuter = (inner: Context.Context<never>) => Context.merge(outer, inner);
      const attemptItem = (item: Item) => Effect.result(attempt(item)).pipe(Effect.updateContext(withOuter));
      const attemptIn = Effect.fnUntraced(function* attemptIn(
        transaction: ActionAuthorizationPreflightTransaction,
        item: Item,
      ) {
        yield* transaction.execute(sql`savepoint price_bulk_item`, 'objects');
        const ended = yield* attemptItem(item);
        if (Result.isFailure(ended)) {
          yield* transaction.execute(sql`rollback to savepoint price_bulk_item`, 'objects');
        }
        return ended;
      });
      /** Every Price in the open savepoint, or none once one failed that may have written: PostgreSQL may refuse the rest. */
      const attemptTogether = Effect.forEach(
        items,
        (item) =>
          attemptItem(item).pipe(
            Effect.filterOrFail(
              (ended) => Result.isSuccess(ended) || ranNothing(ended.failure),
              () => 'NEEDED_APART' as const,
            ),
          ),
        { concurrency: 1 },
      ).pipe(Effect.option);
      const attemptAll = Effect.fnUntraced(function* attemptAll(transaction: ActionAuthorizationPreflightTransaction) {
        yield* transaction.execute(sql`savepoint price_bulk`, 'objects');
        const together = yield* attemptTogether;
        if (Option.isSome(together)) {
          return together.value;
        }
        yield* transaction.execute(sql`rollback to savepoint price_bulk`, 'objects');
        return yield* Effect.forEach(items, (item) => attemptIn(transaction, item), { concurrency: 1 });
      });
      return yield* database.transaction(attemptAll).pipe(Effect.mapError(unavailable));
    }),
  })),
  Layer.effect(PriceItemSavepoints),
);
