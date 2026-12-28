import { ActionAuthorizationPreflightDatabase } from '@app/core-runtime';
import { sql } from 'drizzle-orm';
import { Context, Effect, Layer, Result } from 'effect';

import { ProfilePersistenceDependencyFailure } from '../persistence/profile-persistence.ts';

/** A register of a client source: the writers of its records take turns. */
export interface SourceProfileRegister {
  readonly issuer: string;
  readonly namespace: string;
  readonly recordType: string;
}

/**
 * Runs the items of a bulk source Profile Action one after another, each in its own savepoint of the Action's open
 * transaction. An item that fails is rolled back to where it began and answered; the others keep their writes.
 *
 * `ensure_source_customer_profile` takes the register's write lock for every record. Here each register is locked once,
 * before the first savepoint, so a rolled-back item cannot give the lock back while its call goes on, and the routine's
 * own request for a lock this transaction already holds never waits.
 *
 * It hands out no database: the statements below are all it runs, and an item writes through the Action's own executor.
 * Asked outside an open transaction it would open one of its own, so only a governed Action handler uses it.
 */
export class SourceProfileItemSavepoints extends Context.Service<
  SourceProfileItemSavepoints,
  {
    readonly attemptEach: <Item, Value, Failure, Requirements>(
      tenantId: string,
      registers: readonly SourceProfileRegister[],
      items: readonly Item[],
      attempt: (item: Item) => Effect.Effect<Value, Failure, Requirements>,
    ) => Effect.Effect<readonly Result.Result<Value, Failure>[], ProfilePersistenceDependencyFailure, Requirements>;
  }
>()('@app/commerce-customer-context/services/source-profile-item-savepoints.service/SourceProfileItemSavepoints') {}

const unavailable = (cause: unknown) =>
  Object.defineProperty(
    new ProfilePersistenceDependencyFailure({ reason: 'The items of a bulk Profile command could not be kept apart' }),
    'cause',
    { configurable: true, value: cause },
  );

/** The key `ensure_source_customer_profile` locks; calls that lock several registers all lock them in this order. */
const registerLockKeys = (tenantId: string, registers: readonly SourceProfileRegister[]) =>
  [
    ...new Set(
      registers.map(
        ({ issuer, namespace, recordType }) => `ccc.profile-source:${tenantId}:${issuer}:${namespace}:${recordType}`,
      ),
    ),
  ].toSorted();

type OpenTransaction = Pick<
  Parameters<Parameters<ActionAuthorizationPreflightDatabase['Service']['transaction']>[0]>[0],
  'execute'
>;
const lockRegisters = (transaction: OpenTransaction, keys: readonly string[]) =>
  Effect.forEach(
    keys,
    (key) => transaction.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}::text, 0))`, 'objects'),
    { concurrency: 1, discard: true },
  );
/** One item in its own savepoint: what it wrote stays only when it succeeded. */
const attemptInSavepoint = <Value, Failure, Requirements>(
  transaction: OpenTransaction,
  attempt: Effect.Effect<Value, Failure, Requirements>,
) =>
  transaction.execute(sql`savepoint source_profile_item`, 'objects').pipe(
    Effect.andThen(Effect.result(attempt)),
    Effect.tap((ended) =>
      Result.isFailure(ended)
        ? transaction.execute(sql`rollback to savepoint source_profile_item`, 'objects')
        : Effect.void,
    ),
  );

/**
 * The preflight database is the Action runtime's own Core database: inside the Action it joins the open transaction, and
 * Core's pool guard ends a call that would take a second connection instead.
 */
export const sourceProfileItemSavepointsLive = ActionAuthorizationPreflightDatabase.pipe(
  Effect.service,
  Effect.map((database) => ({
    attemptEach: Effect.fn('SourceProfileItemSavepoints.attemptEach')(function* attemptEach<
      Item,
      Value,
      Failure,
      Requirements,
    >(
      tenantId: string,
      registers: readonly SourceProfileRegister[],
      items: readonly Item[],
      attempt: (item: Item) => Effect.Effect<Value, Failure, Requirements>,
    ) {
      const outer = yield* Effect.context<Requirements>();
      return yield* database
        .transaction((transaction) =>
          lockRegisters(transaction, registerLockKeys(tenantId, registers)).pipe(
            Effect.andThen(
              Effect.forEach(items, (item) => attemptInSavepoint(transaction, attempt(item)), { concurrency: 1 }),
            ),
            // The transaction's own services stay in place; the items only gain what their handler requires.
            Effect.updateContext((inner: Context.Context<never>) => Context.merge(outer, inner)),
          ),
        )
        .pipe(Effect.mapError(unavailable));
    }),
  })),
  Layer.effect(SourceProfileItemSavepoints),
);
