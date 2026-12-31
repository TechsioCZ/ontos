import { ActionAuthorizationPreflightDatabase } from '@app/core-runtime';
import type { ActionAuthorizationPreflightTransaction } from '@app/core-runtime';
import { sql } from 'drizzle-orm';
import { Context, Effect, Layer, Result } from 'effect';

import type { SourceProvisioningUnavailable } from '../../shared/domain/source-provisioning-unavailable.ts';
import { sourceProvisioningUnavailable } from '../persistence/source-provisioning-repository.ts';

/**
 * Runs the ERP items of a bulk Action one after another, each in its own savepoint of the Action's open transaction. An
 * item that fails is rolled back to where it began and answered; the items before and after it keep their writes.
 *
 * It hands out no database: the statements below are all it runs, and an item is written through the Action's own
 * executor. Asked outside an open transaction it would open one of its own, so only a governed Action handler uses it.
 */
export class StockItemSavepoints extends Context.Service<
  StockItemSavepoints,
  {
    readonly attemptEach: <Item, Value, Failure, Requirements>(
      items: readonly Item[],
      attempt: (item: Item) => Effect.Effect<Value, Failure, Requirements>,
    ) => Effect.Effect<readonly Result.Result<Value, Failure>[], SourceProvisioningUnavailable, Requirements>;
  }
>()('@app/inventory/services/stock-item-savepoints.service/StockItemSavepoints') {}

/**
 * The preflight database is the Action runtime's own Core database: inside the Action it joins the open transaction, and
 * Core's pool guard ends a call that would take a second connection instead.
 */
export const StockItemSavepointsLive = ActionAuthorizationPreflightDatabase.pipe(
  Effect.service,
  Effect.map((database) => ({
    attemptEach: Effect.fn('StockItemSavepoints.attemptEach')(function* attemptEach<Item, Value, Failure, Requirements>(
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
        yield* transaction.execute(sql`savepoint stock_bulk_item`, 'objects');
        const ended = yield* Effect.result(attempt(item)).pipe(Effect.updateContext(withOuter));
        if (Result.isFailure(ended)) {
          yield* transaction.execute(sql`rollback to savepoint stock_bulk_item`, 'objects');
        }
        return ended;
      });
      return yield* database
        .transaction((transaction) => Effect.forEach(items, (item) => attemptIn(transaction, item), { concurrency: 1 }))
        .pipe(Effect.mapError(sourceProvisioningUnavailable));
    }),
  })),
  Layer.effect(StockItemSavepoints),
);
