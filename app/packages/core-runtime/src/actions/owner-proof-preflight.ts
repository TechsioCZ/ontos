// oxlint-disable-next-line max-classes-per-file -- The two Context.Service tags define one proof-gated Core boundary and its read-only transaction capability; expires: 2027-09-10.
import { Context, Effect, Exit, Layer } from 'effect';
import { sql } from 'drizzle-orm';
import type { EffectDrizzleQueryError } from 'drizzle-orm/effect-core';
import type { TrustedPrincipalContext } from './context.ts';
import { ActionPermissionCheckError, ActionTransactionError } from './errors.ts';
import { CoreDatabase } from '../db/client.ts';
import { DatabaseIdentityEnrollmentContext } from '../db/database-identities.ts';
import type { DatabaseIdentityEnrollment } from '../db/database-identities.ts';
import { installOperationalScope } from '../db/scoped-transaction.ts';
import type { CoreTransaction } from '../db/types.ts';
import type { OperationalScope } from '../operations/context.ts';
import type { OperationContextUnavailable } from '../operations/errors.ts';
import { withTrustedClock } from '../operations/transaction-time.ts';
import type { ReadServiceFactory } from '../reads/definition.ts';

/**
 * A proof-gated authorization result is deliberately separate from the normal SpiceDB
 * executor decision.  A preflight may only authorize the invocation for which it was
 * established; it is not an Action executor relationship and cannot be reused by another
 * invocation, principal, or Action key.
 */
export type ActionAuthorizationPreflightDecision =
  | Readonly<{ readonly outcome: 'not_applicable' }>
  | Readonly<{ readonly outcome: 'denied' }>
  | Readonly<{
      readonly outcome: 'allowed';
      readonly permit: ActionAuthorizationPreflightPermit;
    }>;

export interface ActionAuthorizationPreflightInput {
  readonly actionInvocationId: string;
  readonly actionKey: string;
  // oxlint-disable-next-line effect-native/no-threaded-correlation-parameter -- This is the request correlation identifier carried across the Core-to-owner preflight boundary, not ambient context threading; expires: 2027-09-10.
  readonly correlationId: string;
  readonly payload: unknown;
  readonly principal: TrustedPrincipalContext;
  readonly scope: OperationalScope;
}

export interface ActionAuthorizationPreflightPermit {
  readonly actionInvocationId: string;
  readonly actionKey: string;
  /** Consumes the process-local permit exactly once after all Core permission gates pass. */
  readonly consume: Effect.Effect<void, ActionPermissionCheckError>;
  readonly principalId: string;
}

export interface ActionAuthorizationPreflightService {
  readonly prepare: (
    input: ActionAuthorizationPreflightInput,
  ) => Effect.Effect<ActionAuthorizationPreflightDecision, ActionPermissionCheckError>;
}

/**
 * Core-owned, read-only transaction capability for owner proof preflights.  The owner receives
 * only SQL execution; insert/update/delete and the raw database client remain private to Core.
 */
export interface ActionAuthorizationPreflightTransaction {
  readonly execute: CoreTransaction['execute'];
}

export interface ActionAuthorizationPreflightDatabaseService {
  /** Core installs trusted scope before constructing services; the reader receives only owner-local services. */
  readonly read: <Services, Value, Failure, Requirements = never>(
    scope: OperationalScope,
    serviceFactory: ReadServiceFactory<Services, Requirements>,
    read: (services: Services) => Effect.Effect<Value, Failure, Requirements>,
    compositionRevision?: string,
  ) => Effect.Effect<
    Value,
    Failure | OperationContextUnavailable | ActionTransactionError | EffectDrizzleQueryError,
    Requirements
  >;
  readonly transaction: <Value, Failure>(
    body: (transaction: ActionAuthorizationPreflightTransaction) => Effect.Effect<Value, Failure>,
  ) => Effect.Effect<Value, Failure | ActionTransactionError | EffectDrizzleQueryError>;
}

export class ActionAuthorizationPreflight extends Context.Service<
  ActionAuthorizationPreflight,
  ActionAuthorizationPreflightService
>()('@app/core-runtime/actions/owner-proof-preflight/ActionAuthorizationPreflight') {}

export class ActionAuthorizationPreflightDatabase extends Context.Service<
  ActionAuthorizationPreflightDatabase,
  ActionAuthorizationPreflightDatabaseService
>()('@app/core-runtime/actions/owner-proof-preflight/ActionAuthorizationPreflightDatabase') {}

const transactionFailure = (cause: unknown) =>
  Object.defineProperty(
    new ActionTransactionError({
      code: 'action_transaction_failed',
      reason: 'The proof-gated Action preflight transaction did not complete successfully',
    }),
    'cause',
    { configurable: false, enumerable: false, value: cause },
  );

const makeActionAuthorizationPreflightDatabase = (
  // oxlint-disable-next-line effect-native/no-dependency-parameters -- The Layer has already yielded the Core-owned database and closes this read-only capability over that service; expires: 2027-09-10.
  database: (typeof CoreDatabase)['Service'],
  enrollment: DatabaseIdentityEnrollment,
): ActionAuthorizationPreflightDatabaseService => ({
  read: (scope, serviceFactory, read, compositionRevision) => {
    const program = Effect.fn('ActionAuthorizationPreflightDatabase.read')(function* readScopedOwnerServices(
      transaction: CoreTransaction,
    ) {
      yield* transaction.execute(sql`set transaction read only`, 'objects');
      const scopedTransaction = yield* installOperationalScope(transaction, scope, enrollment);
      const services = yield* serviceFactory(scopedTransaction, scope, compositionRevision);
      return yield* read(services);
    });
    return database.executor
      .transaction((transaction) => program(transaction).pipe(withTrustedClock(transaction), Effect.exit))
      .pipe(
        Effect.mapError(transactionFailure),
        Effect.flatMap((exit) => (Exit.isSuccess(exit) ? Effect.succeed(exit.value) : Effect.failCause(exit.cause))),
      );
  },
  transaction: (body) =>
    database.executor
      .transaction((transaction) =>
        body({ execute: transaction.execute.bind(transaction) }).pipe(withTrustedClock(transaction), Effect.exit),
      )
      .pipe(
        Effect.mapError(transactionFailure),
        Effect.flatMap((exit) => (Exit.isSuccess(exit) ? Effect.succeed(exit.value) : Effect.failCause(exit.cause))),
      ),
});

export const ActionAuthorizationPreflightDatabaseLive = Layer.effect(
  ActionAuthorizationPreflightDatabase,
  Effect.gen(function* makeActionAuthorizationPreflightDatabaseLive() {
    return makeActionAuthorizationPreflightDatabase(yield* CoreDatabase, yield* DatabaseIdentityEnrollmentContext);
  }),
);

const permitUnavailable = () =>
  new ActionPermissionCheckError({
    code: 'action_permission_check_failed',
    reason: 'The proof-gated Action authorization permit could not be consumed safely',
  });

/**
 * Creates an invocation-bound permit without exposing proof material.  The closure is
 * intentionally one-shot: a retry must establish a fresh invitation preflight and cannot
 * replay an already accepted permit.
 */
export const makeActionAuthorizationPreflightPermit = (input: {
  readonly actionInvocationId: string;
  readonly actionKey: string;
  readonly principalId: string;
}): ActionAuthorizationPreflightPermit => {
  let consumed = false;
  return Object.freeze({
    actionInvocationId: input.actionInvocationId,
    actionKey: input.actionKey,
    consume: Effect.suspend(() => {
      if (consumed) {
        return Effect.fail(permitUnavailable());
      }
      consumed = true;
      return Effect.void;
    }),
    principalId: input.principalId,
  });
};

export const unavailableActionAuthorizationPreflight: ActionAuthorizationPreflightService = Object.freeze({
  prepare: () =>
    Effect.fail(
      new ActionPermissionCheckError({
        code: 'action_permission_check_failed',
        reason: 'The proof-gated Action authorization service is unavailable',
      }),
    ),
});
