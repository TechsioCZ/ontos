import { ActionAuthorizationPreflightDatabase } from '@app/core-runtime';
import { sql } from 'drizzle-orm';
import { Context, Effect, Layer, Result } from 'effect';

import { PartyPersistenceUnavailable } from '../../shared/domain/identity-contracts.ts';
import type { PartyPersistenceUnavailableError } from '../../shared/domain/identity-contracts.ts';

/**
 * Runs the items of a bulk Action one after another, each in its own savepoint of the Action's open transaction. An item
 * that fails is rolled back to where it began and answered; the items before and after it keep their writes.
 *
 * It hands out no database: the three statements below are all it runs, and an item writes through the Action's own
 * executor. Asked outside an open transaction it would open one of its own, so only a governed Action handler uses it.
 */
export class PartyItemSavepoints extends Context.Service<
  PartyItemSavepoints,
  {
    readonly attemptEach: <Item, Value, Failure, Requirements>(
      items: readonly Item[],
      attempt: (item: Item) => Effect.Effect<Value, Failure, Requirements>,
    ) => Effect.Effect<readonly Result.Result<Value, Failure>[], PartyPersistenceUnavailableError, Requirements>;
  }
>()('@app/party-registry/services/party-item-savepoints.service/PartyItemSavepoints') {}

const unavailable = (cause: unknown) =>
  Object.assign(
    new PartyPersistenceUnavailable({
      code: 'party_persistence_unavailable',
      reason: 'The items of a bulk Party command could not be kept apart',
    }),
    { cause },
  );

/**
 * The preflight database is the Action runtime's own Core database: inside the Action it joins the open transaction, and
 * Core's pool guard ends a call that would take a second connection instead.
 */
export const PartyItemSavepointsLive = ActionAuthorizationPreflightDatabase.pipe(
  Effect.service,
  Effect.map((database) => ({
    attemptEach: Effect.fn('PartyItemSavepoints.attemptEach')(function* attemptEach<Item, Value, Failure, Requirements>(
      items: readonly Item[],
      attempt: (item: Item) => Effect.Effect<Value, Failure, Requirements>,
    ) {
      const outer = yield* Effect.context<Requirements>();
      return yield* database
        .transaction((transaction) =>
          Effect.forEach(
            items,
            (item) =>
              transaction.execute(sql`savepoint party_bulk_item`, 'objects').pipe(
                Effect.andThen(
                  Effect.result(attempt(item)).pipe(
                    // The transaction's own services stay in place; the item only gains what its handler requires.
                    Effect.updateContext((inner: Context.Context<never>) => Context.merge(outer, inner)),
                  ),
                ),
                Effect.tap((ended) =>
                  Result.isFailure(ended)
                    ? transaction.execute(sql`rollback to savepoint party_bulk_item`, 'objects')
                    : Effect.void,
                ),
              ),
            { concurrency: 1 },
          ),
        )
        .pipe(Effect.mapError(unavailable));
    }),
  })),
  Layer.effect(PartyItemSavepoints),
);
