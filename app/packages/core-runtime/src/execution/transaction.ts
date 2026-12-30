/**
 * The transaction capability's engine: one owner transaction per use, opened in the execution's
 * `transactionMode`, fenced to the admitted composition revision, scoped, sealed, owner rule decided, services
 * built by the operation's own factory, body run with its forks joined, the handle revoked, then
 * commit or rollback. Kind-neutral: it never sees a read type (see `kernel-transactions.ts`).
 */
import { Cause, Context, Deferred, Effect, Exit, Fiber, Layer, Option, Schema, Stream } from 'effect';
import { PgClient } from '@effect/sql-pg';
import { makeWithDefaults } from 'drizzle-orm/effect-postgres';
import { Reactivity } from 'effect/reactivity';
import { SqlClient } from 'effect/sql';
import type { Connection } from 'effect/sql/SqlConnection';
import { isSqlError } from 'effect/sql/SqlError';
import type { SqlError } from 'effect/sql/SqlError';

import { CoreDatabase } from '../db/client.ts';
import { DatabaseIdentityEnrollmentContext } from '../db/database-identities.ts';
import type { DatabaseIdentityEnrollment } from '../db/database-identity-manifest.ts';
import { coreRelations } from '../db/schema.ts';
import type { CoreDatabaseExecutor, CoreTransaction } from '../db/types.ts';
import {
  ApplicationCompositionAuthorityError,
  openGovernedTransaction,
} from '../modules/application-composition-authority.ts';
import type { GovernedTransactionFence } from '../modules/application-composition-authority.ts';
import { OperationContextUnavailable } from '../operations/errors.ts';
import { withTrustedClock } from '../operations/transaction-time.ts';
import { TransactionAborted } from '../sdk/index.ts';
import type { TransactionFacts } from '../sdk/index.ts';
import { ExecutionRuleViolation } from './contract.ts';
import type { OwnerBinding, OwnerTransactionOpening, TransactionRequest } from './contract.ts';
import { KernelTransactions } from './kernel-transactions.ts';

/** The Core database the transactions open on; the caller owns the pool and its deadlines. */
interface KernelDatabase {
  /** The database-identity enrollment every scope install verifies against. */
  readonly databaseIdentities: DatabaseIdentityEnrollment;
  readonly executor: CoreDatabaseExecutor;
}

/** A `TransactionAborted` that keeps what caused it for logs. */
const abortedBy =
  (reason: TransactionAborted['reason']) =>
  (cause: unknown): TransactionAborted =>
    Object.defineProperty(new TransactionAborted({ reason }), 'cause', { configurable: true, value: cause });

/** Ends the driver transaction without committing: the opening owner check, or a body that failed. */
class RollbackRequested extends Schema.TaggedError<RollbackRequested>()('RollbackRequested', {}) {}

/** The lifetime of one transaction's handle: usable until `revoke`, then every use is refused. */
interface Lifetime {
  readonly assertLive: () => void;
  readonly revoke: () => void;
}

const makeLifetime = (sequence: number): Lifetime => {
  let ended = false;
  return {
    assertLive: () => {
      if (ended) {
        throw new ExecutionRuleViolation({
          detail: `A service or handle of transaction ${String(sequence)} was used after its body ended`,
          rule: 'transaction_ended',
        });
      }
    },
    revoke: () => {
      ended = true;
    },
  };
};

/** The transaction's own connection, refused once the lifetime ended: no statement reaches it then. */
const lifetimeBoundConnection = (connection: Connection, lifetime: Lifetime): Connection => {
  const live = <A>(statement: () => Effect.Effect<A, SqlError>): Effect.Effect<A, SqlError> =>
    Effect.suspend(() => {
      lifetime.assertLive();
      return statement();
    });
  return {
    execute: (sql, params, transformRows) => live(() => connection.execute(sql, params, transformRows)),
    executeRaw: (sql, params) => live(() => connection.executeRaw(sql, params)),
    executeStream: (sql, params, transformRows) =>
      Stream.suspend(() => {
        lifetime.assertLive();
        return connection.executeStream(sql, params, transformRows);
      }),
    executeUnprepared: (sql, params, transformRows) =>
      live(() => connection.executeUnprepared(sql, params, transformRows)),
    executeValues: (sql, params) => live(() => connection.executeValues(sql, params)),
    executeValuesUnprepared: (sql, params) => live(() => connection.executeValuesUnprepared(sql, params)),
  };
};

/**
 * The executor a transaction's services are built on: its own client over the driver transaction's
 * connection, which checks the lifetime where each statement executes, not where a query, a builder or
 * an Effect is made. A statement prepared inside the body and evaluated after it ended (outside any
 * transaction or inside a later one) dies `transaction_ended` and issues no SQL. The scoped routine path
 * runs on it as well.
 */
const lifetimeBoundExecutor = Effect.fn('KernelTransactions.lifetimeBoundExecutor')(function* lifetimeBoundExecutor(
  database: KernelDatabase,
  lifetime: Lifetime,
) {
  const driverClient = database.executor.$client;
  const open = yield* Effect.serviceOption(driverClient.transactionService);
  if (Option.isNone(open)) {
    return yield* Effect.die('A kernel transaction executor was built outside its driver transaction');
  }
  const [connection] = open.value;
  const reactivity = yield* Reactivity.make;
  const client = yield* SqlClient.make({
    acquirer: Effect.succeed(lifetimeBoundConnection(connection, lifetime)),
    compiler: PgClient.makeCompiler(),
    driver: 'pg',
    spanAttributes: [['db.system.name', 'postgresql']],
  }).pipe(
    Effect.updateContext((context: Context.Context<never>) => Context.add(context, Reactivity.Reactivity, reactivity)),
  );
  const pgClient = PgClient.PgClient.of(
    Object.assign(client, {
      config: driverClient.config,
      json: driverClient.json,
      listen: driverClient.listen,
      notify: driverClient.notify,
      [PgClient.TypeId]: PgClient.TypeId,
      poolStats: driverClient.poolStats,
      queryTextValues: (sql: string, params?: readonly unknown[]) =>
        Effect.suspend(() => {
          lifetime.assertLive();
          return driverClient
            .queryTextValues(sql, params)
            .pipe(
              Effect.updateContext((context: Context.Context<never>) =>
                Context.add(context, driverClient.transactionService, open.value),
              ),
            );
        }),
    }),
  );
  return yield* makeWithDefaults({ relations: coreRelations }).pipe(
    Effect.updateContext((context: Context.Context<never>) => Context.add(context, PgClient.PgClient, pgClient)),
  );
});

/** What one transaction keeps while it runs; changed only by the transaction's own fiber. */
interface TransactionFrame<A, E> {
  bodyExit: Exit.Exit<A, E> | null;
  closeSeal: (() => void) | null;
  readonly lifetime: Lifetime;
}

const makeFrame = <A, E>(sequence: number): TransactionFrame<A, E> => ({
  bodyExit: null,
  closeSeal: null,
  lifetime: makeLifetime(sequence),
});

/** Revokes the handle and closes the seal, once. */
const endFrame = <A, E>(frame: TransactionFrame<A, E>) =>
  Effect.sync(() => {
    frame.lifetime.revoke();
    const close = frame.closeSeal;
    frame.closeSeal = null;
    close?.();
  });

/** The admitted revision every transaction of the execution is fenced to; none for an unadmitted one. */
const governedFence = (request: TransactionRequest): GovernedTransactionFence | undefined => {
  const revision = request.execution.facts.compositionRevision;
  return revision === undefined
    ? undefined
    : { expectedRevision: revision, kind: request.execution.transactionMode === 'read_write' ? 'write' : 'read' };
};

/**
 * The opener's answer for a transaction that never reached the body, or whose COMMIT failed: its own
 * `TransactionAborted`; an SQL failure of BEGIN, the mode, the fence, the scope, the clock or COMMIT as
 * `database_unavailable`. Interruption and foreign defects stay as they are.
 */
const openerCause = (cause: Cause.Cause<unknown>): Cause.Cause<TransactionAborted> => {
  const reasons: Cause.Reason<TransactionAborted>[] = [];
  // The first failure that was not Core's own abort, kept as the `cause` of the abort that replaces it.
  let unavailable: { readonly failure: unknown } | undefined;
  for (const reason of cause.reasons) {
    if (Cause.isFailReason(reason)) {
      if (Schema.is(TransactionAborted)(reason.error)) {
        reasons.push(Cause.makeFailReason(reason.error));
      } else {
        unavailable ??= { failure: reason.error };
      }
    } else if (Cause.isDieReason(reason) && isSqlError(reason.defect)) {
      unavailable ??= { failure: reason.defect };
    } else {
      reasons.push(reason);
    }
  }
  if (unavailable !== undefined && !reasons.some((reason) => Cause.isFailReason(reason))) {
    reasons.push(Cause.makeFailReason(abortedBy('database_unavailable')(unavailable.failure)));
  }
  return Cause.fromReasons(reasons);
};

/** No config for `session_default`: the driver then issues BEGIN and nothing else. */
const driverConfig = (request: TransactionRequest) => {
  const mode = request.execution.transactionMode;
  return mode === 'session_default'
    ? undefined
    : ({ accessMode: mode === 'read_only' ? 'read only' : 'read write', isolationLevel: 'read committed' } as const);
};

/**
 * The contract's steps 2 to 5 inside the driver transaction (step 1, the mode, is the driver config):
 * the governed opener (fence, post-lock authority snapshot, scope install and read-back, trusted post-wait
 * time), then the seal and the owner rule, decided in this transaction at that time. Returns the sealed
 * executor and the facts.
 */
const openOwnerScope = Effect.fn('KernelTransactions.openOwnerScope')(function* openOwnerScope<A, E>(
  database: KernelDatabase,
  request: TransactionRequest,
  owner: Pick<OwnerBinding<unknown, never>, 'decide' | 'seal'>,
  frame: TransactionFrame<A, E>,
) {
  const bound = yield* lifetimeBoundExecutor(database, frame.lifetime);
  const opened = yield* openGovernedTransaction(
    bound,
    request.execution.scope,
    database.databaseIdentities,
    governedFence(request),
  ).pipe(
    Effect.catchIf(Schema.is(ApplicationCompositionAuthorityError), (failure) =>
      failure.pipe(abortedBy('composition_changed'), Effect.fail),
    ),
    Effect.catchIf(Schema.is(OperationContextUnavailable), (failure) =>
      failure.pipe(abortedBy('database_unavailable'), Effect.fail),
    ),
  );
  const sealed = owner.seal(opened.executor);
  frame.closeSeal = sealed.close;
  const decision = yield* owner.decide(sealed.transaction, opened.operationAt);
  if (decision === 'denied') {
    return yield* new TransactionAborted({ reason: 'owner_denied' });
  }
  if (decision === 'unavailable') {
    return yield* new TransactionAborted({ reason: 'owner_unavailable' });
  }
  const facts: TransactionFacts = Object.freeze({ operationAt: opened.operationAt, sequence: request.sequence });
  return { facts, transaction: sealed.transaction };
});

/**
 * Runs the body on its own fiber and joins it. A body that succeeds counts as ended once every child it
 * forked finished (`awaitAllChildren`). A body that fails ends at once: its failure is reported the
 * moment it happens, and the body fiber is interrupted, which interrupts and awaits every child still
 * running. Interrupting the caller interrupts and awaits the body fiber the same way. So no statement
 * of the body is in flight when the transaction commits or rolls back, and a failure never waits for
 * a child's work.
 */
const runJoined = Effect.fn('KernelTransactions.runJoined')(function* runJoined<A, E, R>(
  body: Effect.Effect<A, E, R>,
): Effect.fn.Return<A, E, R> {
  const failed = yield* Deferred.make<never, E>();
  const fiber = yield* body.pipe(
    Effect.onError((cause) => Deferred.failCause(failed, cause)),
    Effect.awaitAllChildren,
    Effect.scoped,
    Effect.forkChild,
  );
  return yield* Effect.raceFirst(Fiber.join(fiber), Deferred.await(failed)).pipe(
    Effect.onExit(() => Fiber.interrupt(fiber)),
  );
});

const ownerTransaction = Effect.fn('KernelTransactions.ownerTransaction')(function* ownerTransaction<
  Services,
  FactoryRequirements,
  A,
  E,
  R,
>(
  database: KernelDatabase,
  driverTransaction: CoreTransaction,
  request: TransactionRequest,
  owner: OwnerBinding<Services, FactoryRequirements>,
  body: (services: Services, facts: TransactionFacts) => Effect.Effect<A, E, R>,
  frame: TransactionFrame<A, E>,
) {
  const opened = yield* openOwnerScope(database, request, owner, frame);
  const opening: OwnerTransactionOpening = Object.freeze({
    operationAt: opened.facts.operationAt,
    transaction: driverTransaction,
    whileOpen: <Value, Failure, Requirements>(effect: Effect.Effect<Value, Failure, Requirements>) =>
      Effect.suspend(() => {
        frame.lifetime.assertLive();
        return effect;
      }),
  });
  const services = yield* owner
    .build(opened.transaction, request.execution.scope, request.execution.facts.compositionRevision, opening)
    .pipe(Effect.mapError(abortedBy('database_unavailable')));
  const exit = yield* Effect.suspend(() => body(services, opened.facts)).pipe(
    runJoined,
    Effect.ensuring(endFrame(frame)),
    Effect.exit,
  );
  // Kept apart from the driver's exit: a body failure is passed on unchanged, never mistaken for (or
  // replaced by) a failure of the opener or of the rollback.
  frame.bodyExit = exit;
  if (Exit.isFailure(exit)) {
    return yield* new RollbackRequested();
  }
  return exit.value;
});

const openTransaction = Effect.fn('KernelTransactions.open')(function* openTransaction<
  Services,
  FactoryRequirements,
  A,
  E,
  R,
>(
  database: KernelDatabase,
  request: TransactionRequest,
  owner: OwnerBinding<Services, FactoryRequirements>,
  body: (services: Services, facts: TransactionFacts) => Effect.Effect<A, E, R>,
): Effect.fn.Return<A, E | TransactionAborted, FactoryRequirements | R> {
  const { executor } = database;
  const frame = makeFrame<A, E>(request.sequence);
  const driverExit = yield* Effect.exit(
    executor.transaction(
      (driverTransaction) =>
        ownerTransaction(database, driverTransaction, request, owner, body, frame).pipe(
          withTrustedClock(driverTransaction),
          Effect.ensuring(endFrame(frame)),
        ),
      driverConfig(request),
    ),
  );
  const { bodyExit } = frame;
  if (bodyExit !== null && Exit.isFailure(bodyExit)) {
    return yield* Effect.failCause(bodyExit.cause);
  }
  if (Exit.isSuccess(driverExit)) {
    return driverExit.value;
  }
  return yield* driverExit.cause.pipe(openerCause, Effect.failCause);
});

const onlyRollbackRequested = (cause: Cause.Cause<unknown>) =>
  cause.reasons.every((reason) => Cause.isFailReason(reason) && Schema.is(RollbackRequested)(reason.error));

const checkOwnerTransaction = Effect.fn('KernelTransactions.checkOwner')(function* checkOwnerTransaction(
  database: KernelDatabase,
  request: TransactionRequest,
  owner: Pick<OwnerBinding<unknown, never>, 'decide' | 'seal'>,
) {
  const { executor } = database;
  const frame = makeFrame<never, never>(request.sequence);
  const exit = yield* Effect.exit(
    executor.transaction(
      () =>
        openOwnerScope(database, request, owner, frame).pipe(
          // Decided: nothing else runs and nothing commits.
          Effect.andThen(Effect.fail(new RollbackRequested())),
          Effect.ensuring(endFrame(frame)),
        ),
      driverConfig(request),
    ),
  );
  // Success is impossible (the check always ends in RollbackRequested); anything else is the answer.
  return yield* Exit.isFailure(exit) && !onlyRollbackRequested(exit.cause)
    ? exit.cause.pipe(openerCause, Effect.failCause)
    : Effect.void;
});

export const KernelTransactionsLive: Layer.Layer<
  KernelTransactions,
  never,
  CoreDatabase | DatabaseIdentityEnrollmentContext
> = Layer.effect(
  KernelTransactions,
  Effect.gen(function* makeKernelTransactions() {
    const database: KernelDatabase = {
      databaseIdentities: yield* DatabaseIdentityEnrollmentContext,
      executor: (yield* CoreDatabase).executor,
    };
    return KernelTransactions.of({
      checkOwner: (request, owner) => checkOwnerTransaction(database, request, owner),
      open: (request, owner, body) => openTransaction(database, request, owner, body),
    });
  }),
);
