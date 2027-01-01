import { ActionAuthorizationPreflightDatabase } from '@app/core-runtime';
import type { ActionAuthorizationPreflightTransaction } from '@app/core-runtime';
import { sql } from 'drizzle-orm';
import { Context, Effect, Layer, Result } from 'effect';

import { CatalogPersistenceUnavailable } from '../persistence/errors.ts';

/**
 * Runs the items of a bulk Action one after another, each in its own savepoint of the Action's open transaction. An
 * item that fails is rolled back to where it began and answered; the items before and after it keep their writes.
 *
 * It hands out no database: the statements below are all it runs, and an item is written through the Action's own
 * executor. Asked outside an open transaction it would open one of its own, so only a governed Action handler uses it.
 */
export class CatalogItemSavepoints extends Context.Service<
  CatalogItemSavepoints,
  {
    readonly attemptEach: <Item, Value, Failure, Requirements>(
      items: readonly Item[],
      attempt: (item: Item) => Effect.Effect<Value, Failure, Requirements>,
      /** Runs before the items in a savepoint of its own; when it fails it is rolled back, and the items run without it. */
      ahead?: Effect.Effect<void, Error, Requirements>,
    ) => Effect.Effect<readonly Result.Result<Value, Failure>[], CatalogPersistenceUnavailable, Requirements>;
  }
>()('@app/catalog/services/catalog-item-savepoints.service/CatalogItemSavepoints') {}

const unavailable = (cause: unknown) =>
  Object.defineProperty(
    new CatalogPersistenceUnavailable({
      code: 'catalog_persistence_unavailable',
      reason: 'The items of a bulk Catalog command could not be kept apart',
    }),
    'cause',
    { configurable: true, value: cause },
  );

/**
 * The preflight database is the Action runtime's own Core database: inside the Action it joins the open transaction, and
 * Core's pool guard ends a call that would take a second connection instead.
 */
export const CatalogItemSavepointsLive = ActionAuthorizationPreflightDatabase.pipe(
  Effect.service,
  Effect.map((database) => ({
    attemptEach: Effect.fn('CatalogItemSavepoints.attemptEach')(function* attemptEach<
      Item,
      Value,
      Failure,
      Requirements,
    >(
      items: readonly Item[],
      attempt: (item: Item) => Effect.Effect<Value, Failure, Requirements>,
      ahead?: Effect.Effect<void, Error, Requirements>,
    ) {
      const outer = yield* Effect.context<Requirements>();
      // The transaction's own services stay in place; an item only gains what its handler requires.
      const withOuter = (inner: Context.Context<never>) => Context.merge(outer, inner);
      const attemptIn = Effect.fnUntraced(function* attemptIn<Done, Refusal>(
        transaction: ActionAuthorizationPreflightTransaction,
        attempted: Effect.Effect<Done, Refusal, Requirements>,
      ) {
        yield* transaction.execute(sql`savepoint catalog_bulk_item`, 'objects');
        const ended = yield* Effect.result(attempted).pipe(Effect.updateContext(withOuter));
        if (Result.isFailure(ended)) {
          yield* transaction.execute(sql`rollback to savepoint catalog_bulk_item`, 'objects');
        }
        return ended;
      });
      return yield* database
        .transaction(
          Effect.fnUntraced(function* attemptAll(transaction) {
            if (ahead !== undefined) {
              yield* attemptIn(transaction, ahead);
            }
            return yield* Effect.forEach(items, (item) => attemptIn(transaction, attempt(item)), { concurrency: 1 });
          }),
        )
        .pipe(Effect.mapError(unavailable));
    }),
  })),
  Layer.effect(CatalogItemSavepoints),
);
