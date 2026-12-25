import { and, eq, inArray, sql } from 'drizzle-orm';
import { DateTime, Duration, Effect, Option, Schedule, Schema } from 'effect';

import { findPostgresFailure } from '../database/postgres-failure.ts';
import {
  applicationCompositionAuthority,
  applicationCompositionDurableWork,
  outboxDeliveries,
  outboxMessages,
} from '../db/schema.ts';
import {
  installGovernedOperationalScope,
  requireConnectedDatabaseRole,
  withScopeAdmission,
} from '../db/scoped-transaction.ts';
import type {
  ConnectedRoleRow,
  OperationalScopeRawTransaction,
  ScopedTransactionExecutor,
  TransactionLevelKey,
} from '../db/scoped-transaction.ts';
import type { CoreTransaction } from '../db/types.ts';
import type { OperationalScope } from '../operations/context.ts';
import { OperationContextUnavailable } from '../operations/errors.ts';
import { TrustedOperationTimeSchema, trustedStatementTimeColumn } from '../operations/transaction-time.ts';
import { validateOutboxWorkerSubscriptions } from '../outbox/definition.ts';
import type { OutboxWorkerSubscription } from '../outbox/definition.ts';
import type { ActiveApplicationCompositionSnapshot } from './active-application-composition.ts';
import { buildApplicationCompositionCatalog } from './application-composition-catalog.ts';
import { OntosOutboxSubscriptionContractSchema } from './manifest.ts';

export class ApplicationCompositionAuthorityError extends Schema.TaggedError<ApplicationCompositionAuthorityError>()(
  'ApplicationCompositionAuthorityError',
  {
    cause: Schema.optionalKey(Schema.Defect()),
    code: Schema.Literal('application_composition_authority_unavailable'),
    reason: Schema.String,
  },
) {}

const unavailable = (reason: string, cause?: unknown) =>
  new ApplicationCompositionAuthorityError({ cause, code: 'application_composition_authority_unavailable', reason });

const READ_COMMITTED = 'read committed';

/** The isolation a statement reported: only READ COMMITTED takes a fresh snapshot for every statement. */
const requireReadCommittedIsolation = (isolation: string | undefined) =>
  isolation === READ_COMMITTED
    ? Effect.void
    : Effect.fail(unavailable('Application Composition admission requires READ COMMITTED transaction isolation'));

const requireReadCommitted = Effect.fn('ApplicationCompositionAuthority.requireReadCommitted')(
  function* requireReadCommittedEffect(transaction: CoreTransaction) {
    const [isolation] = yield* transaction.execute<{ readonly isolation: string }>(
      sql`select current_setting('transaction_isolation') as isolation`,
      'objects',
    );
    return yield* requireReadCommittedIsolation(isolation?.isolation);
  },
);

/** The one advisory key publication takes exclusively and every admitted transaction takes shared. */
const compositionFenceKey = sql`hashtextextended('ontos.application-composition-authority', 0)`;

/**
 * The operations a composition fence admits. `read` and `write` need the active phase; `worker` and
 * `match` keep old-release work live while the release drains. Only `match` reads the Outbox
 * subscription authority.
 */
export const CompositionFenceOperationSchema = Schema.Literals(['match', 'read', 'worker', 'write']);
export type CompositionFenceOperation = typeof CompositionFenceOperationSchema.Type;

/** The governed transaction kinds: every fenced operation except Outbox matching. */
export const GovernedTransactionKindSchema = Schema.Literals(['read', 'worker', 'write']);
export type GovernedTransactionKind = typeof GovernedTransactionKindSchema.Type;

const CompositionPhaseSchema = Schema.Literals(['active', 'draining', 'sealed', 'migrated']);

/** The authority row as one statement observed it, after the fence lock was granted. */
interface CompositionAuthoritySnapshot {
  readonly phase: typeof CompositionPhaseSchema.Type;
  readonly revision: string;
  readonly unexpired: boolean;
}

/** The admission rule of every transaction fenced to `expectedRevision`, decided on a post-lock snapshot. */
const admitCompositionAuthority = <Authority extends CompositionAuthoritySnapshot>(
  authority: Authority | undefined,
  expectedRevision: string,
  operation: CompositionFenceOperation,
): Effect.Effect<Authority, ApplicationCompositionAuthorityError> => {
  if (authority === undefined || !authority.unexpired || authority.revision !== expectedRevision) {
    return Effect.fail(unavailable('The requested Application Composition is missing, expired, or no longer active'));
  }
  if (authority.phase === 'sealed' || authority.phase === 'migrated') {
    return Effect.fail(unavailable('Application Composition is sealed for schema migration and replacement'));
  }
  if ((operation === 'write' || operation === 'read') && authority.phase !== 'active') {
    return Effect.fail(unavailable('Application Composition promotion is draining outstanding work'));
  }
  return Effect.succeed(authority);
};

interface AuthorityRow extends CompositionAuthoritySnapshot, Record<string, unknown> {}

const decodeSubscriptionAuthority = Effect.fn('ApplicationCompositionAuthority.decodeSubscriptions')(
  function* decodeSubscriptionAuthorityEffect(subscriptionsJson: readonly OutboxWorkerSubscription[]) {
    const decodedSubscriptions = yield* Schema.decodeUnknownEffect(
      Schema.Array(OntosOutboxSubscriptionContractSchema),
      { onExcessProperty: 'error' },
    )(subscriptionsJson).pipe(
      Effect.mapError((cause) => unavailable('The approved Outbox subscription authority is invalid', cause)),
    );
    return yield* Effect.try({
      catch: (cause) => unavailable('The approved Outbox subscription authority is invalid', cause),
      try: (): readonly OutboxWorkerSubscription[] =>
        validateOutboxWorkerSubscriptions(
          decodedSubscriptions.map((subscription) =>
            Object.freeze({
              ...subscription,
              entrypoint: Object.freeze({
                ...subscription.entrypoint,
                authorization: Object.freeze(subscription.entrypoint.authorization),
              }),
            }),
          ),
        ),
    });
  },
);

const noSubscriptions: readonly OutboxWorkerSubscription[] = Object.freeze([]);

const takeSharedCompositionFence = Effect.fn('ApplicationCompositionAuthority.takeSharedFence')(
  function* takeSharedCompositionFenceEffect(transaction: CoreTransaction) {
    yield* requireReadCommitted(transaction);
    yield* transaction.execute(sql`select pg_advisory_xact_lock_shared(${compositionFenceKey})`, 'objects');
  },
);

/**
 * Phase, revision and expiry of the active authority row, read by one statement of its own. Issued after
 * the composition fence was granted, its READ COMMITTED snapshot is a post-lock one. A missing (or
 * RLS-hidden) row reads as `undefined` and is refused by `admitCompositionAuthority`.
 */
const readActiveCompositionAuthority = (transaction: Pick<CoreTransaction, 'execute'>) =>
  transaction
    .execute<AuthorityRow>(
      sql`select ${applicationCompositionAuthority.phase} as phase, ${applicationCompositionAuthority.revision} as revision, ${applicationCompositionAuthority.validUntil} > clock_timestamp() as unexpired from ${applicationCompositionAuthority} where ${applicationCompositionAuthority.authorityKey} = 'active'`,
      'objects',
    )
    .pipe(Effect.map(([authority]) => authority));

/** The Outbox matcher's post-lock authority, with the approved subscription authority it matches against. */
const lockForMatching = Effect.fn('ApplicationCompositionAuthority.lockForMatching')(function* lockForMatching(
  transaction: CoreTransaction,
  expectedRevision: string,
) {
  yield* takeSharedCompositionFence(transaction);
  const [authority] = yield* transaction
    .select({
      phase: applicationCompositionAuthority.phase,
      revision: applicationCompositionAuthority.revision,
      subscriptionsJson: applicationCompositionAuthority.subscriptionsJson,
      unexpired: sql<boolean>`${applicationCompositionAuthority.validUntil} > clock_timestamp()`,
    })
    .from(applicationCompositionAuthority)
    .where(eq(applicationCompositionAuthority.authorityKey, 'active'));
  const admitted = yield* admitCompositionAuthority(authority, expectedRevision, 'match');
  return yield* decodeSubscriptionAuthority(admitted.subscriptionsJson);
});

/**
 * The same transaction-scoped PostgreSQL lock fences publication, matching, and owner writes.
 * Runtimes cannot modify the authority row: its RLS policy permits reads only. The authority row is
 * read in a statement that starts after the lock was granted. Only `match` reads, decodes and returns the
 * approved Outbox subscription authority; every other operation reads phase, revision and expiry alone
 * and answers no subscriptions.
 */
export const lockApplicationCompositionAuthority = Effect.fn('ApplicationCompositionAuthority.lock')(
  function* lockApplicationCompositionAuthorityEffect(
    transaction: CoreTransaction,
    expectedRevision: string,
    operation: CompositionFenceOperation,
  ) {
    if (operation === 'match') {
      return yield* lockForMatching(transaction, expectedRevision);
    }
    yield* takeSharedCompositionFence(transaction);
    yield* admitCompositionAuthority(yield* readActiveCompositionAuthority(transaction), expectedRevision, operation);
    return noSubscriptions;
  },
);

/** The fence of one governed transaction; absent for an execution that carries no admitted revision. */
export interface GovernedTransactionFence {
  readonly expectedRevision: string;
  readonly kind: GovernedTransactionKind;
}

/** What the governed opener established, in this order: fence, post-lock authority, scope and trusted time. */
export interface GovernedTransactionOpening {
  /** The scoped executor whose tenant and legal entity the database read back. */
  readonly executor: ScopedTransactionExecutor;
  /** `statement_timestamp()` of the scope read-back, a statement after the fence wait and the scope install. */
  readonly operationAt: DateTime.Utc;
}

/** The scope read-back of every governed opener also carries the trusted statement time, and nothing else. */
const trustedTimeReadBack = {
  columns: sql`, ${trustedStatementTimeColumn}`,
  schema: Schema.Struct({ operation_at: TrustedOperationTimeSchema }),
};

interface FenceEntryRow extends ConnectedRoleRow {
  readonly isolation?: string;
}

/** A governed opening that cannot be established. */
const openerFailure = (reason: string) =>
  new OperationContextUnavailable({ code: 'operation_context_unavailable', reason });

/** An opener statement the database refused; the driver failure stays the `cause`. */
const openerUnavailable = (cause: unknown) => {
  const failure = openerFailure('The governed transaction could not be opened');
  Object.defineProperty(failure, 'cause', { configurable: true, value: cause });
  return failure;
};

/** The scope install and read-back with the trusted time, for the role the opener's first statement reported. */
const openWithConnectedRole = (
  transaction: OperationalScopeRawTransaction,
  scope: OperationalScope,
  role: string,
): Effect.Effect<GovernedTransactionOpening, OperationContextUnavailable> =>
  installGovernedOperationalScope(transaction, scope, role, trustedTimeReadBack).pipe(
    Effect.map((opened) => Object.freeze({ executor: opened.executor, operationAt: opened.observed.operation_at })),
  );

/**
 * The admitted fence of one governed transaction, live only while the `use` of `enterGovernedTransaction`
 * that received it runs. `open` completes that transaction's opening with the scope resolved after
 * admission: the install through the role the fence statement reported, and the read-back with the trusted
 * time. It opens once; a second `open` fails `OperationContextUnavailable` without a statement. An `open`
 * after `use` ended (an entry that escaped its transaction, opened outside any transaction or in a later
 * one) fails the same way, without a statement: the fence it carries ended with its transaction.
 */
export interface GovernedTransactionEntry {
  readonly open: (scope: OperationalScope) => Effect.Effect<GovernedTransactionOpening, OperationContextUnavailable>;
}

/**
 * The first two statements of a fenced governed transaction, in this order, then `use` with the entry:
 *
 * 1. Fence: the shared composition lock, the isolation and the connected role in one statement. The
 *    isolation must be READ COMMITTED, so every later statement takes its snapshot after the lock was
 *    granted (any publisher that held the key has committed by then).
 * 2. Authority: phase, revision and expiry of the active authority row, admitted for `fence.kind`. A
 *    composition this post-lock snapshot does not admit fails `ApplicationCompositionAuthorityError`, and
 *    `use` never runs then, so no scope statement can follow.
 *
 * The authority is not read in the fence statement: that statement's snapshot is taken before the lock
 * wait, so it would admit a release a queued publisher replaced. A caller that resolves its scope only after
 * admission (a classic read admits in the enclosing transaction first) completes the opening inside `use`
 * with the entry: no second role, isolation or time statement.
 *
 * The entry is bound to this transaction's lifetime, not to the driver transaction object: Drizzle's Effect
 * transaction runs each statement on whatever transaction the executing fiber's context holds, so a value
 * that outlived its transaction would install scope in another one under this one's admission. `use` runs
 * inside the transaction that took the fence, and the entry is revoked when `use` ends, before that
 * transaction can commit; it cannot be opened later.
 *
 * With `admissionLevelKey`, the statements of `use` before the entry opens are this transaction's admission
 * phase (`withScopeAdmission`): they reuse the role of the fence and never install one scope twice. The
 * phase ends when the entry opens, before the body runs.
 */
export const enterGovernedTransaction = Effect.fn('ApplicationCompositionAuthority.enterGovernedTransaction')(
  function* enterGovernedTransactionEffect<A, E, R>(
    transaction: OperationalScopeRawTransaction,
    fence: GovernedTransactionFence,
    use: (entry: GovernedTransactionEntry) => Effect.Effect<A, E, R>,
    admissionLevelKey?: TransactionLevelKey,
  ): Effect.fn.Return<A, E | ApplicationCompositionAuthorityError | OperationContextUnavailable, R> {
    const entered = yield* transaction
      .execute<FenceEntryRow>(
        sql`select current_setting('transaction_isolation') as isolation, current_user::text as role from pg_advisory_xact_lock_shared(${compositionFenceKey}) as composition_fence`,
        'objects',
      )
      .pipe(Effect.mapError(openerUnavailable));
    yield* requireReadCommittedIsolation(entered[0]?.isolation);
    const role = yield* requireConnectedDatabaseRole(entered);
    const authority = yield* readActiveCompositionAuthority(transaction).pipe(Effect.mapError(openerUnavailable));
    yield* admitCompositionAuthority(authority, fence.expectedRevision, fence.kind);
    // Set once `use` ended (the entry outlived its transaction), and once the entry opened.
    let ended = false;
    let opened = false;
    const entryOf = (endAdmission: Effect.Effect<void>): GovernedTransactionEntry =>
      Object.freeze({
        open: (scope: OperationalScope) =>
          Effect.suspend(() => {
            if (ended) {
              return Effect.fail(
                openerFailure('A governed transaction entry opens only inside the transaction it entered'),
              );
            }
            if (opened) {
              return Effect.fail(openerFailure('A governed transaction entry opens one scope, once'));
            }
            opened = true;
            return openWithConnectedRole(transaction, scope, role).pipe(Effect.ensuring(endAdmission));
          }),
      });
    return yield* Effect.suspend(() =>
      admissionLevelKey === undefined
        ? use(entryOf(Effect.void))
        : withScopeAdmission(transaction, role, admissionLevelKey, (endAdmission) => use(entryOf(endAdmission))),
    ).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          ended = true;
        }),
      ),
    );
  },
);

/**
 * The opener of a governed transaction. With a composition fence it is four statements after BEGIN, in
 * this order: the fence and the post-lock authority (`enterGovernedTransaction`), then:
 *
 * 3. Scope install for the role the fence statement reported (session settings, or the gateway grant of
 *    the role's audience).
 * 4. Read-back: the installed scope under the role's own authority and `statement_timestamp()`. It starts
 *    after the lock wait and after the install, so `operationAt` is a trusted post-wait instant.
 *
 * The authority is not read after the install: admission decides first, so a replaced, expired, sealed or
 * draining composition is refused as a composition change even when the install itself would fail (an
 * expired gateway grant), and no scope is installed for a composition that is not admitted. Install and
 * read-back stay two statements: combining them needs a real-role proof per scope authority.
 *
 * Without a fence (an execution without an admitted revision) the opener is the role, the install and the
 * same read-back with the trusted time: three statements. A scope or clock that cannot be established, or
 * an opener statement the database refuses, fails `OperationContextUnavailable`. No Outbox subscription
 * authority is read. The caller decides the owner rule on the returned executor at `operationAt`, in this
 * transaction.
 */
export const openGovernedTransaction = Effect.fn('ApplicationCompositionAuthority.openGovernedTransaction')(
  function* openGovernedTransactionEffect(
    transaction: OperationalScopeRawTransaction,
    scope: OperationalScope,
    fence?: GovernedTransactionFence,
  ): Effect.fn.Return<GovernedTransactionOpening, ApplicationCompositionAuthorityError | OperationContextUnavailable> {
    if (fence !== undefined) {
      return yield* enterGovernedTransaction(transaction, fence, (entry) => entry.open(scope));
    }
    const entry = yield* transaction
      .execute<ConnectedRoleRow>(sql`select current_user::text as role`, 'objects')
      .pipe(Effect.mapError(openerUnavailable));
    return yield* openWithConnectedRole(transaction, scope, yield* requireConnectedDatabaseRole(entry));
  },
);

const PUBLICATION_LOCK_ATTEMPTS = 10;
const PUBLICATION_LOCK_PAUSE = Duration.seconds(1);
const lockNotAvailableSqlState = ['55', 'P03'].join('');

const isLockNotAvailable = <Failure>(failure: Failure) =>
  Option.isSome(findPostgresFailure(failure, ({ code }) => code === lockNotAvailableSqlState));

/**
 * While publication queues for the fence, every later shared request queues behind it, so an admitted transaction
 * that waits on another one, such as an owner call made inside it, could not finish, and PostgreSQL cannot see that
 * cycle. Each attempt therefore queues only briefly, in a savepoint, and then gives up to let those requests through.
 */
export const lockApplicationCompositionPublication = Effect.fn('ApplicationCompositionAuthority.lockPublication')(
  function* lockApplicationCompositionPublicationEffect(transaction: CoreTransaction) {
    yield* requireReadCommitted(transaction);
    return yield* transaction
      .transaction(
        Effect.fn(function* attemptPublicationLock(attempt: CoreTransaction) {
          yield* attempt.execute(sql`set local lock_timeout = '2s'`, 'objects');
          yield* attempt.execute(sql`select pg_advisory_xact_lock(${compositionFenceKey})`, 'objects');
          yield* attempt.execute(sql`set local lock_timeout to default`, 'objects');
        }),
      )
      .pipe(
        Effect.retry({
          schedule: Schedule.spaced(PUBLICATION_LOCK_PAUSE),
          times: PUBLICATION_LOCK_ATTEMPTS - 1,
          while: isLockNotAvailable,
        }),
        Effect.mapError((cause) => unavailable('Application Composition publication is unavailable', cause)),
      );
  },
);

const requireNoPendingDurableWork = Effect.fn('ApplicationCompositionAuthority.requireNoPendingDurableWork')(
  function* requireNoPendingDurableWorkEffect(transaction: CoreTransaction) {
    const [work] = yield* transaction.execute<{ readonly blocked: boolean }>(
      sql`select exists(select 1 from ${applicationCompositionDurableWork}) as blocked`,
      'objects',
    );
    if (work?.blocked !== false) {
      return yield* unavailable(
        'Outstanding durable owner workflows must finish before Application Composition can drain',
      );
    }
    return yield* Effect.void;
  },
);

/** Stops new durable workflows while existing work retains its original active-release authority. */
export const closeApplicationCompositionDurableAdmission = Effect.fn(
  'ApplicationCompositionAuthority.closeDurableAdmission',
)(function* closeApplicationCompositionDurableAdmissionEffect(transaction: CoreTransaction, expectedRevision: string) {
  yield* lockApplicationCompositionPublication(transaction);
  const changed = yield* transaction
    .update(applicationCompositionAuthority)
    .set({ durableWorkAdmission: 'closed', updatedAt: sql`clock_timestamp()` })
    .where(
      and(
        eq(applicationCompositionAuthority.authorityKey, 'active'),
        eq(applicationCompositionAuthority.revision, expectedRevision),
        eq(applicationCompositionAuthority.phase, 'active'),
      ),
    )
    .returning({ revision: applicationCompositionAuthority.revision });
  if (changed.length !== 1) {
    return yield* unavailable('Only the exact active Application Composition can close durable admission');
  }
  return yield* Effect.void;
});

/** Explicit operator recovery is permitted only before the active release has begun draining. */
export const resumeApplicationCompositionDurableAdmission = Effect.fn(
  'ApplicationCompositionAuthority.resumeDurableAdmission',
)(function* resumeApplicationCompositionDurableAdmissionEffect(transaction: CoreTransaction, expectedRevision: string) {
  yield* lockApplicationCompositionPublication(transaction);
  const changed = yield* transaction
    .update(applicationCompositionAuthority)
    .set({ durableWorkAdmission: 'open', updatedAt: sql`clock_timestamp()` })
    .where(
      and(
        eq(applicationCompositionAuthority.authorityKey, 'active'),
        eq(applicationCompositionAuthority.revision, expectedRevision),
        eq(applicationCompositionAuthority.phase, 'active'),
        sql`${applicationCompositionAuthority.validUntil} > clock_timestamp()`,
      ),
    )
    .returning({ revision: applicationCompositionAuthority.revision });
  if (changed.length !== 1) {
    return yield* unavailable('Only the exact unexpired active Application Composition can resume durable admission');
  }
  return yield* Effect.void;
});

/** Polls existing durable jobs after new durable admission has been closed. */
export const isApplicationCompositionDurableWorkDrained = Effect.fn(
  'ApplicationCompositionAuthority.isDurableWorkDrained',
)(function* isApplicationCompositionDurableWorkDrainedEffect(transaction: CoreTransaction, expectedRevision: string) {
  yield* lockApplicationCompositionPublication(transaction);
  const [authority] = yield* transaction
    .select({
      durableWorkAdmission: applicationCompositionAuthority.durableWorkAdmission,
      phase: applicationCompositionAuthority.phase,
      revision: applicationCompositionAuthority.revision,
    })
    .from(applicationCompositionAuthority)
    .where(eq(applicationCompositionAuthority.authorityKey, 'active'));
  if (
    authority?.revision !== expectedRevision ||
    authority.phase !== 'active' ||
    authority.durableWorkAdmission !== 'closed'
  ) {
    return yield* unavailable(
      'Only the exact active Application Composition with closed durable admission can report durable drain progress',
    );
  }
  const [work] = yield* transaction.execute<{ readonly blocked: boolean }>(
    sql`select exists(select 1 from ${applicationCompositionDurableWork}) as blocked`,
    'objects',
  );
  if (work === undefined) {
    return yield* unavailable('Application Composition durable drain progress is unavailable');
  }
  return !work.blocked;
});

/** Stops new owner writes only after all previously admitted owner transactions have committed. */
export const drainApplicationCompositionAuthority = Effect.fn('ApplicationCompositionAuthority.drain')(
  function* drainApplicationCompositionAuthorityEffect(transaction: CoreTransaction, expectedRevision: string) {
    yield* lockApplicationCompositionPublication(transaction);
    yield* requireNoPendingDurableWork(transaction);
    const changed = yield* transaction
      .update(applicationCompositionAuthority)
      .set({ phase: 'draining', updatedAt: sql`clock_timestamp()` })
      .where(
        and(
          eq(applicationCompositionAuthority.authorityKey, 'active'),
          eq(applicationCompositionAuthority.revision, expectedRevision),
          inArray(applicationCompositionAuthority.phase, ['active', 'draining']),
        ),
      )
      .returning({ revision: applicationCompositionAuthority.revision })
      .pipe(Effect.mapError((cause) => unavailable('Application Composition publication is unavailable', cause)));
    if (changed.length !== 1) {
      return yield* unavailable('The requested Application Composition cannot enter draining');
    }
    return yield* Effect.void;
  },
);

/**
 * Outbox work the old release still owes: unmatched messages and deliveries that are in progress, dead, or due.
 * A pending delivery scheduled for later, such as a periodic reconcile wake, is not owed yet; it stays pending
 * and the next release's worker claims it when it falls due.
 */
const outstandingOutboxWork = sql`exists(select 1 from ${outboxMessages} where ${outboxMessages.matchedAt} is null) or exists(select 1 from ${outboxDeliveries} where ${outboxDeliveries.status} in ('processing', 'dead') or (${outboxDeliveries.status} = 'pending' and ${outboxDeliveries.availableAt} <= clock_timestamp()))`;

const requireDrainedWork = Effect.fn('ApplicationCompositionAuthority.requireDrainedWork')(
  function* requireDrainedWorkEffect(transaction: CoreTransaction) {
    yield* requireNoPendingDurableWork(transaction);
    const [work] = yield* transaction.execute<{ readonly blocked: boolean }>(
      sql`select ${outstandingOutboxWork} as blocked`,
      'objects',
    );
    if (work?.blocked !== false) {
      return yield* unavailable('Outstanding Outbox work must finish or be explicitly reconciled before promotion');
    }
    return yield* Effect.void;
  },
);

/** Polls committed drain progress without admitting any operation on the retired release. */
export const isApplicationCompositionWorkDrained = Effect.fn('ApplicationCompositionAuthority.isWorkDrained')(
  function* isApplicationCompositionWorkDrainedEffect(transaction: CoreTransaction, expectedRevision: string) {
    yield* lockApplicationCompositionPublication(transaction);
    const [authority] = yield* transaction
      .select({ phase: applicationCompositionAuthority.phase, revision: applicationCompositionAuthority.revision })
      .from(applicationCompositionAuthority)
      .where(eq(applicationCompositionAuthority.authorityKey, 'active'));
    if (authority?.revision !== expectedRevision || (authority.phase !== 'draining' && authority.phase !== 'sealed')) {
      return yield* unavailable('Only the exact draining or sealed Application Composition can report drain progress');
    }
    const [work] = yield* transaction.execute<{ readonly blocked: boolean }>(
      sql`select exists(select 1 from ${applicationCompositionDurableWork}) or ${outstandingOutboxWork} as blocked`,
      'objects',
    );
    if (work === undefined) {
      return yield* unavailable('Application Composition drain progress is unavailable');
    }
    return !work.blocked;
  },
);

/** Retires every old-release admission before schema migration, after old work has fully finished. */
export const sealApplicationCompositionAuthority = Effect.fn('ApplicationCompositionAuthority.seal')(
  function* sealApplicationCompositionAuthorityEffect(transaction: CoreTransaction, expectedRevision: string) {
    yield* lockApplicationCompositionPublication(transaction);
    yield* requireDrainedWork(transaction);
    const changed = yield* transaction
      .update(applicationCompositionAuthority)
      .set({ phase: 'sealed', updatedAt: sql`clock_timestamp()` })
      .where(
        and(
          eq(applicationCompositionAuthority.authorityKey, 'active'),
          eq(applicationCompositionAuthority.revision, expectedRevision),
          eq(applicationCompositionAuthority.phase, 'draining'),
        ),
      )
      .returning({ revision: applicationCompositionAuthority.revision })
      .pipe(Effect.mapError((cause) => unavailable('Application Composition sealing is unavailable', cause)));
    if (changed.length !== 1) {
      return yield* unavailable('Only the exact draining Application Composition can be sealed');
    }
    return yield* Effect.void;
  },
);

/** Records verified native migration completion; the publisher holds its session lock throughout migration. */
export const markApplicationCompositionMigrationComplete = Effect.fn('ApplicationCompositionAuthority.markMigrated')(
  function* markApplicationCompositionMigrationCompleteEffect(transaction: CoreTransaction, expectedRevision: string) {
    yield* lockApplicationCompositionPublication(transaction);
    yield* requireDrainedWork(transaction);
    const changed = yield* transaction
      .update(applicationCompositionAuthority)
      .set({ phase: 'migrated', updatedAt: sql`clock_timestamp()` })
      .where(
        and(
          eq(applicationCompositionAuthority.authorityKey, 'active'),
          eq(applicationCompositionAuthority.revision, expectedRevision),
          eq(applicationCompositionAuthority.phase, 'sealed'),
        ),
      )
      .returning({ revision: applicationCompositionAuthority.revision })
      .pipe(
        Effect.mapError((cause) => unavailable('Application Composition migration completion is unavailable', cause)),
      );
    if (changed.length !== 1) {
      return yield* unavailable('Only the exact sealed Application Composition can finish migration');
    }
    return yield* Effect.void;
  },
);

/**
 * Call in an admin-owned transaction. Renewal preserves release identity and admission phase.
 * A different release can become active only after the old release is fully drained.
 * Database migrations additionally require a final seal before any schema changes.
 */
export const publishApplicationCompositionAuthority = Effect.fn('ApplicationCompositionAuthority.publish')(
  function* publishApplicationCompositionAuthorityEffect(
    transaction: CoreTransaction,
    snapshot: ActiveApplicationCompositionSnapshot,
  ) {
    const catalog = yield* buildApplicationCompositionCatalog(snapshot.composition).pipe(
      Effect.mapError((cause) => unavailable('The complete Application Composition is invalid', cause)),
    );
    yield* lockApplicationCompositionPublication(transaction);
    const [validity] = yield* transaction.execute<{ readonly unexpired: boolean }>(
      sql`select ${DateTime.toDateUtc(snapshot.validUntil)}::timestamptz > clock_timestamp() as unexpired`,
      'objects',
    );
    if (validity?.unexpired !== true) {
      return yield* unavailable('Expired Application Composition authority cannot be published');
    }
    const [current] = yield* transaction
      .select()
      .from(applicationCompositionAuthority)
      .where(eq(applicationCompositionAuthority.authorityKey, 'active'));
    if (current === undefined) {
      yield* requireDrainedWork(transaction);
    }
    if (current !== undefined && current.revision !== snapshot.composition.revision) {
      if (current.phase !== 'draining' && current.phase !== 'migrated') {
        return yield* unavailable(
          'The old Application Composition must be drained or successfully migrated before replacement',
        );
      }
      yield* requireDrainedWork(transaction);
    }
    if (current !== undefined && DateTime.toEpochMillis(snapshot.validUntil) < current.validUntil.getTime()) {
      return yield* unavailable('Application Composition freshness cannot regress');
    }
    const subscriptionsJson: readonly OutboxWorkerSubscription[] = catalog.outboxSubscriptions;
    yield* transaction
      .insert(applicationCompositionAuthority)
      .values({
        authorityKey: 'active',
        durableWorkAdmission:
          current?.revision === snapshot.composition.revision ? current.durableWorkAdmission : 'open',
        phase: current?.revision === snapshot.composition.revision ? current.phase : 'active',
        revision: snapshot.composition.revision,
        subscriptionsJson,
        validUntil: DateTime.toDateUtc(snapshot.validUntil),
      })
      .onConflictDoUpdate({
        set: {
          durableWorkAdmission:
            current?.revision === snapshot.composition.revision ? current.durableWorkAdmission : 'open',
          phase: current?.revision === snapshot.composition.revision ? current.phase : 'active',
          revision: snapshot.composition.revision,
          subscriptionsJson,
          updatedAt: sql`clock_timestamp()`,
          validUntil: DateTime.toDateUtc(snapshot.validUntil),
        },
        target: applicationCompositionAuthority.authorityKey,
      });
    return yield* Effect.void;
  },
);
