import { and, eq, inArray, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { DateTime, Effect, Result, Schema } from 'effect';

import {
  applicationCompositionAuthority,
  applicationCompositionDrainAbandonments,
  applicationCompositionDurableWork,
  outboxDeliveries,
  outboxMessages,
} from '../db/schema.ts';
import type { DrainAbandonmentInitiator } from '../db/schema.ts';
import type { CoreTransaction } from '../db/types.ts';
import type { DatabaseIdentityEnrollment } from '../db/database-identity-manifest.ts';
import {
  installGovernedOperationalScope,
  installOperationalScopeAt,
  requireConnectedDatabaseRole,
} from '../db/scoped-transaction.ts';
import type {
  ConnectedRoleRow,
  OperationalScopeRawTransaction,
  ScopedTransactionExecutor,
} from '../db/scoped-transaction.ts';
import type { OperationalScope } from '../operations/context.ts';
import { OperationContextUnavailable } from '../operations/errors.ts';
import { TrustedOperationTimeSchema, trustedStatementTimeColumn } from '../operations/transaction-time.ts';
import { isCoreSystemOutboxSubscription, validateOutboxWorkerSubscriptions } from '../outbox/definition.ts';
import type { OutboxWorkerSubscription } from '../outbox/definition.ts';
import { CORE_SYSTEM_OUTBOX_SUBSCRIPTIONS } from '../outbox/core-system-subscriptions.ts';
import {
  carriedOverCompletionDebt,
  carriesOverToNextRelease,
  isVersionedOutboxTopic,
  PRE_TERMS_DELIVERY_PROOFS,
} from '../outbox/carry-over.ts';
import type { CompletionSubscription, ReleaseCarryOverKeys } from '../outbox/carry-over.ts';
import type { OutboxConsumerKey } from '../outbox/consumer-eligibility.ts';
import type { ActiveApplicationCompositionSnapshot } from './active-application-composition.ts';
import { buildApplicationCompositionCatalog } from './application-composition-catalog.ts';
import { OutboxSubscriptionAuthoritySchema, StoredOutboxSubscriptionSchema } from './manifest.ts';
import type { OutboxDeliveryTerms } from './manifest.ts';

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

const READ_COMMITTED_ISOLATION = 'read committed';

/** The CASE prevents acquiring either publication lock under an unsupported snapshot. */
const lockReadCommitted = Effect.fn('ApplicationCompositionAuthority.lockReadCommitted')(
  function* lockReadCommittedEffect(transaction: Pick<CoreTransaction, 'execute'>, acquire: SQL) {
    const [isolation] = yield* transaction.execute<{ readonly isolation: string }>(
      sql`select current_setting('transaction_isolation') as isolation, case when current_setting('transaction_isolation') = ${READ_COMMITTED_ISOLATION} then ${acquire} end as publication_lock`,
      'objects',
    );
    if (isolation?.isolation !== READ_COMMITTED_ISOLATION) {
      return yield* unavailable('Application Composition admission requires READ COMMITTED transaction isolation');
    }
    return yield* Effect.void;
  },
);

/**
 * The operations a composition fence admits. `read` and `write` need the active phase; `worker` and
 * `match` keep old-release work live while the release drains. Only `match` reads the Outbox
 * subscription authority.
 */
export const CompositionFenceOperationSchema = Schema.Literals(['match', 'read', 'worker', 'write']);
export type CompositionFenceOperation = typeof CompositionFenceOperationSchema.Type;

const authorityFields = (operation: CompositionFenceOperation) => ({
  phase: applicationCompositionAuthority.phase,
  revision: applicationCompositionAuthority.revision,
  subscriptionsJson: operation === 'match' ? applicationCompositionAuthority.subscriptionsJson : sql<unknown>`null`,
  unexpired: sql<boolean>`${applicationCompositionAuthority.validUntil} > clock_timestamp()`,
});

/** Applies the admission rules of one operation to the active authority row it read. */
const admitRow = Effect.fnUntraced(function* admitRow<
  Row extends { readonly phase: string; readonly revision: string; readonly unexpired: boolean },
>(authority: Row | undefined, expectedRevision: string, operation: CompositionFenceOperation) {
  if (authority === undefined || !authority.unexpired || authority.revision !== expectedRevision) {
    return yield* unavailable('The requested Application Composition is missing, expired, or no longer active');
  }
  if (authority.phase === 'sealed' || authority.phase === 'migrated') {
    return yield* unavailable('Application Composition is sealed for schema migration and replacement');
  }
  if ((operation === 'write' || operation === 'read') && authority.phase !== 'active') {
    return yield* unavailable('Application Composition promotion is draining outstanding work');
  }
  return authority;
});

/** Reads the active authority row and applies the admission rules of one operation. */
const admitAuthority = Effect.fn('ApplicationCompositionAuthority.admit')(function* admitAuthorityEffect(
  executor: Pick<CoreTransaction, 'select'>,
  expectedRevision: string,
  operation: CompositionFenceOperation,
) {
  // Only matching consumes the approved subscriptions. Every other admission reads the fence columns alone,
  // so no request decodes and validates the subscription set while its transaction holds a pooled connection.
  const [authority] = yield* executor
    .select(authorityFields(operation))
    .from(applicationCompositionAuthority)
    .where(eq(applicationCompositionAuthority.authorityKey, 'active'));
  const { subscriptionsJson } = yield* admitRow(authority, expectedRevision, operation);
  return subscriptionsJson;
});

/**
 * Rejects a stale, draining, or sealed revision with one statement and no transaction, before a
 * Read spends network round trips on authorization or runs owner callbacks. It is not the fence:
 * owner work still runs under {@link lockApplicationCompositionAuthority} in its own transaction.
 * Answers the database's own instant of that statement, so its caller asks for no other.
 */
export const precheckApplicationCompositionAdmission = (
  executor: Pick<CoreTransaction, 'select'>,
  expectedRevision: string,
  operation: 'read' | 'write',
) =>
  executor
    .select({
      ...authorityFields(operation),
      witnessedAt: sql<Date>`clock_timestamp()`.mapWith(applicationCompositionAuthority.validUntil),
    })
    .from(applicationCompositionAuthority)
    .where(eq(applicationCompositionAuthority.authorityKey, 'active'))
    .pipe(
      Effect.flatMap(([authority]) => admitRow(authority, expectedRevision, operation)),
      Effect.map(({ witnessedAt }) => witnessedAt),
    );

const subscriptionAuthorityEquivalence = Schema.toEquivalence(OutboxSubscriptionAuthoritySchema);
const decodeStoredSubscriptionEntries = Schema.decodeUnknownEffect(Schema.Array(StoredOutboxSubscriptionSchema), {
  onExcessProperty: 'error',
});

type StoredSubscription = typeof OutboxSubscriptionAuthoritySchema.Type;

/**
 * One entry of an authority's `subscriptions_json`: the approved subscription and, for a tenant-module worker of a
 * release that publishes them, its delivery terms (payload schema fingerprint and attempt budget). Authorities
 * written before delivery terms existed carry none.
 */
export type StoredOutboxSubscription = OutboxWorkerSubscription & { readonly delivery?: OutboxDeliveryTerms };

/** A stored entry decoded: the subscription exactly as matching reads it, and its delivery terms if any. */
export interface ApprovedOutboxSubscription {
  readonly delivery: OutboxDeliveryTerms | null;
  readonly subscription: StoredSubscription;
}

/** Splits decoded stored entries into the subscription matching reads and the terms carry-over compares. */
const approvedEntries = (
  entries: readonly (typeof StoredOutboxSubscriptionSchema.Type)[],
): readonly ApprovedOutboxSubscription[] =>
  entries.map(({ delivery, ...subscription }) => ({ delivery: delivery ?? null, subscription }));

/** Decodes `subscriptions_json` (or a release's own list) with the strict stored schema. */
const decodeStoredSubscriptions = (stored: readonly StoredOutboxSubscription[]) =>
  decodeStoredSubscriptionEntries(stored).pipe(Effect.map(approvedEntries));

/**
 * The same transaction-scoped PostgreSQL lock fences publication, matching, and owner writes.
 * Runtimes cannot modify the authority row: its RLS policy permits reads only.
 */
export const lockApplicationCompositionAuthority = Effect.fn('ApplicationCompositionAuthority.lock')(
  function* lockApplicationCompositionAuthorityEffect(
    transaction: Pick<CoreTransaction, 'execute' | 'select'>,
    expectedRevision: string,
    operation: CompositionFenceOperation,
  ) {
    yield* lockReadCommitted(
      transaction,
      sql`pg_advisory_xact_lock_shared(hashtextextended('ontos.application-composition-authority', 0))`,
    );
    // This MUST remain a later statement: its READ COMMITTED snapshot is acquired after the lock wait,
    // so a publisher that committed while we waited cannot leave us admitting its superseded revision.
    const subscriptionsJson = yield* admitAuthority(transaction, expectedRevision, operation);
    if (operation !== 'match') {
      return Object.freeze([]);
    }
    // Matching reads the subscriptions alone; the delivery terms stored beside them only decide carry-over.
    const decodedSubscriptions = yield* decodeStoredSubscriptionEntries(subscriptionsJson).pipe(
      Effect.map((entries) => approvedEntries(entries).map(({ subscription }) => subscription)),
      Effect.mapError((cause) => unavailable('The approved Outbox subscription authority is invalid', cause)),
    );
    return yield* Effect.try({
      catch: (cause) => unavailable('The approved Outbox subscription authority is invalid', cause),
      try: () =>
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

/** The isolation a statement reported: only READ COMMITTED takes a fresh snapshot for every statement. */
const requireReadCommittedIsolation = (isolation: string | undefined) =>
  isolation === READ_COMMITTED_ISOLATION
    ? Effect.void
    : Effect.fail(unavailable('Application Composition admission requires READ COMMITTED transaction isolation'));

/** The one advisory key publication takes exclusively and every admitted transaction takes shared. */
const compositionFenceKey = sql`hashtextextended('ontos.application-composition-authority', 0)`;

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

/** The fence of one governed transaction; absent for an execution that carries no admitted revision. */
export interface GovernedTransactionFence {
  readonly expectedRevision: string;
  readonly kind: GovernedTransactionKind;
}

/** What the governed opener established, in this order: fence, post-lock authority, scope and trusted time. */
export interface GovernedTransactionOpening {
  /** The scoped executor whose tenant and legal entity the database read back. */
  readonly executor: ScopedTransactionExecutor;
  /** `statement_timestamp()` of the scope read-back, a statement after the fence wait. */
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
  enrollment: DatabaseIdentityEnrollment,
): Effect.Effect<GovernedTransactionOpening, OperationContextUnavailable> =>
  installGovernedOperationalScope(transaction, scope, role, trustedTimeReadBack, enrollment).pipe(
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
 */
export const enterGovernedTransaction = Effect.fn('ApplicationCompositionAuthority.enterGovernedTransaction')(
  function* enterGovernedTransactionEffect<A, E, R>(
    transaction: OperationalScopeRawTransaction,
    fence: GovernedTransactionFence,
    enrollment: DatabaseIdentityEnrollment,
    use: (entry: GovernedTransactionEntry) => Effect.Effect<A, E, R>,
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
    const entry: GovernedTransactionEntry = Object.freeze({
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
          return openWithConnectedRole(transaction, scope, role, enrollment);
        }),
    });
    return yield* Effect.suspend(() => use(entry)).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          ended = true;
        }),
      ),
    );
  },
);

/**
 * The opener of a governed transaction. With a composition fence it is the fence and the post-lock authority
 * (`enterGovernedTransaction`), then one statement that installs the scope for the role the fence statement
 * reported, reads it back under that role's own authority and answers `statement_timestamp()`. It starts after
 * the lock wait, so `operationAt` is a trusted post-wait instant. A gateway-grant role establishes its scope from
 * its assertion in a statement of its own before it.
 *
 * The authority is not read after the install: admission decides first, so a replaced, expired, sealed or
 * draining composition is refused as a composition change even when the install itself would fail (an
 * expired gateway grant), and no scope is installed for a composition that is not admitted.
 *
 * Without a fence (an execution without an admitted revision) the opener is the role and then the same scope
 * statement. A scope or clock that cannot be established, or
 * an opener statement the database refuses, fails `OperationContextUnavailable`. No Outbox subscription
 * authority is read. The caller decides the owner rule on the returned executor at `operationAt`, in this
 * transaction.
 */
export const openGovernedTransaction = Effect.fn('ApplicationCompositionAuthority.openGovernedTransaction')(
  function* openGovernedTransactionEffect(
    transaction: OperationalScopeRawTransaction,
    scope: OperationalScope,
    enrollment: DatabaseIdentityEnrollment,
    fence?: GovernedTransactionFence,
  ): Effect.fn.Return<GovernedTransactionOpening, ApplicationCompositionAuthorityError | OperationContextUnavailable> {
    if (fence !== undefined) {
      return yield* enterGovernedTransaction(transaction, fence, enrollment, (entry) => entry.open(scope));
    }
    const entry = yield* transaction
      .execute<ConnectedRoleRow>(sql`select current_user::text as role`, 'objects')
      .pipe(Effect.mapError(openerUnavailable));
    return yield* openWithConnectedRole(transaction, scope, yield* requireConnectedDatabaseRole(entry), enrollment);
  },
);

/** Installs verified RLS scope while acquiring the fence, then admits from a fresh post-lock snapshot. */
export const lockApplicationCompositionReadScope = Effect.fn('ApplicationCompositionAuthority.lockReadScope')(
  function* lockApplicationCompositionReadScopeEffect(
    transaction: CoreTransaction,
    expectedRevision: string,
    scope: OperationalScope,
    enrollment: DatabaseIdentityEnrollment,
  ) {
    const installed = yield* installOperationalScopeAt(transaction, scope, enrollment, {
      acquire: sql`pg_advisory_xact_lock_shared(hashtextextended('ontos.application-composition-authority', 0))`,
      isolation: READ_COMMITTED_ISOLATION,
    }).pipe(
      Effect.mapError((cause) => unavailable('Application Composition read scope could not be installed', cause)),
    );
    // Never move this admission into the lock statement, including a CTE: its snapshot would predate a lock wait.
    yield* admitAuthority(transaction, expectedRevision, 'read');
    return installed;
  },
);

export const lockApplicationCompositionPublication = Effect.fn('ApplicationCompositionAuthority.lockPublication')(
  function* lockApplicationCompositionPublicationEffect(transaction: CoreTransaction) {
    return yield* lockReadCommitted(
      transaction,
      sql`pg_advisory_xact_lock(hashtextextended('ontos.application-composition-authority', 0))`,
    ).pipe(
      Effect.mapError((cause) =>
        Schema.is(ApplicationCompositionAuthorityError)(cause)
          ? cause
          : unavailable('Application Composition publication is unavailable', cause),
      ),
    );
  },
);

/**
 * The Outbox subscriptions a release publishes as its authority's `subscriptions_json`: its composition's tenant
 * module subscriptions, each with the delivery terms its module contract declares, and Core's own. The publication
 * writes exactly this, and the drain of the release it replaces proves carry-over against exactly this.
 */
export const releaseOutboxSubscriptions = Effect.fn('ApplicationCompositionAuthority.releaseOutboxSubscriptions')(
  function* releaseOutboxSubscriptionsEffect(snapshot: ActiveApplicationCompositionSnapshot) {
    const catalog = yield* buildApplicationCompositionCatalog(snapshot.composition).pipe(
      Effect.mapError((cause) => unavailable('The complete Application Composition is invalid', cause)),
    );
    const terms = new Map(
      catalog.contracts.flatMap(({ runtime }) =>
        (runtime.outboxDeliveryContracts ?? []).map(
          ({ workerKey, ...delivery }) => [workerKey, Object.freeze(delivery)] as const,
        ),
      ),
    );
    const validated = yield* Effect.try({
      catch: (cause) => unavailable('The Application Composition Outbox subscriptions are invalid', cause),
      try: () =>
        validateOutboxWorkerSubscriptions([...catalog.outboxSubscriptions, ...CORE_SYSTEM_OUTBOX_SUBSCRIPTIONS]),
    });
    return validated.map((subscription): StoredOutboxSubscription => {
      const delivery = terms.get(subscription.workerKey);
      return delivery === undefined ? subscription : Object.freeze({ ...subscription, delivery });
    });
  },
);

/**
 * The delivery terms the retiring authority approved for a key: its stored terms, or, for an authority written
 * before releases published them, a proven entry of {@link PRE_TERMS_DELIVERY_PROOFS} for exactly this key and topic.
 * Nothing else stands in for missing terms.
 */
const retiringDeliveryTerms = ({ delivery, subscription }: ApprovedOutboxSubscription) =>
  delivery ??
  PRE_TERMS_DELIVERY_PROOFS.find(
    (proof) => proof.workerKey === subscription.workerKey && proof.topic === subscription.topic,
  );

/** Every descriptor field a stored subscription carries, by its path, as compared between two releases. */
const DESCRIPTOR_FIELDS: readonly (readonly [string, (subscription: StoredSubscription) => string])[] = [
  ['consumerModuleKey', (subscription) => subscription.consumerModuleKey],
  ['entrypoint.access', (subscription) => subscription.entrypoint.access],
  ['entrypoint.authorization.kind', (subscription) => subscription.entrypoint.authorization.kind],
  ['entrypoint.entrypointKey', (subscription) => subscription.entrypoint.entrypointKey],
  ['entrypoint.moduleKey', (subscription) => subscription.entrypoint.moduleKey],
  ['entrypoint.role', (subscription) => subscription.entrypoint.role],
  ['entrypoint.scope', (subscription) => subscription.entrypoint.scope],
  ['producerModuleKey', (subscription) => subscription.producerModuleKey],
  ['topic', (subscription) => subscription.topic],
];

/** The descriptor fields two subscriptions of one worker key disagree on, each with both values. */
const descriptorDifferences = (left: StoredSubscription, right: StoredSubscription): readonly string[] =>
  DESCRIPTOR_FIELDS.flatMap(([path, read]) =>
    read(left) === read(right) ? [] : [`${path} ${read(left)} vs ${read(right)}`],
  );

/**
 * Why a key the retiring authority approved cannot carry its tried work over, or `undefined` when it can: the first
 * failing condition of {@link releaseCarryOverKeys}, in the order it asks them.
 */
const idleCarryOverDenial = (
  retiring: ApprovedOutboxSubscription,
  own: ApprovedOutboxSubscription | undefined,
): string | undefined => {
  if (own === undefined) {
    return 'the next release has no subscription for this worker key';
  }
  if (!subscriptionAuthorityEquivalence(retiring.subscription, own.subscription)) {
    return `descriptor differs: ${descriptorDifferences(retiring.subscription, own.subscription).join(', ')}`;
  }
  if (!isVersionedOutboxTopic(retiring.subscription.topic)) {
    return `topic ${retiring.subscription.topic} carries no .v<N> version`;
  }
  if (own.delivery === null) {
    return 'the next release publishes no delivery terms for this key';
  }
  const approvedTerms = retiringDeliveryTerms(retiring);
  if (approvedTerms === undefined) {
    return 'the retiring authority approved no delivery terms for this key and no pre-terms proof covers it';
  }
  if (approvedTerms.payloadSchemaSha256 !== own.delivery.payloadSchemaSha256) {
    return `payload schema hash differs: ${approvedTerms.payloadSchemaSha256} vs ${own.delivery.payloadSchemaSha256}`;
  }
  if (approvedTerms.maxAttempts !== own.delivery.maxAttempts) {
    return `attempt budget differs: ${String(approvedTerms.maxAttempts)} vs ${String(own.delivery.maxAttempts)}`;
  }
  return undefined;
};

/** Module keys and topics never contain a space, so it separates the three unambiguously. */
const completionSubscriptionKey = ({ consumerModuleKey, producerModuleKey, topic }: CompletionSubscription) =>
  `${producerModuleKey} ${topic} ${consumerModuleKey}`;

/** The worker keys each (producer, topic, consumer) subscription runs, in one release. */
const workerKeysBySubscription = (entries: readonly ApprovedOutboxSubscription[]) => {
  const grouped = new Map<
    string,
    { readonly subscription: CompletionSubscription; readonly workerKeys: Set<string> }
  >();
  for (const { subscription } of entries) {
    const key = completionSubscriptionKey(subscription);
    const group = grouped.get(key) ?? {
      subscription: {
        consumerModuleKey: subscription.consumerModuleKey,
        producerModuleKey: subscription.producerModuleKey,
        topic: subscription.topic,
      },
      workerKeys: new Set<string>(),
    };
    group.workerKeys.add(subscription.workerKey);
    grouped.set(key, group);
  }
  return grouped;
};

/**
 * Which worker keys carry their work over to the next release, and why each other key does not. Pure, so the rule
 * is unit-tested on its own.
 *
 * - `carriedOverWorkerKeys`: core-system keys whose descriptor is identical (their untouched work crosses).
 * - `idleCarriedOverWorkerKeys`: keys whose descriptor is identical, whose topic is versioned, and whose delivery
 *   terms the next release publishes and the retiring authority approved (or a pre-terms proof covers) identically;
 *   see {@link releaseCarryOverInvariant}. A changed payload schema or attempt budget keeps blocking.
 * - `completionCarryingSubscriptions`: the subscriptions whose completion debt crosses with their deliveries: the
 *   same worker keys in both releases, every one of them idle-carried-over.
 * - `workerKeyDenial`: the one condition that keeps a key's tried work from crossing. With `retiringUndecodable`
 *   (the retiring authority's `subscriptions_json` did not decode) every key names that, never an empty "no".
 *
 * A key whose descriptor or terms changed between releases keeps blocking and is drained by the release that
 * approved it.
 */
export const releaseCarryOverKeys = (
  approved: readonly ApprovedOutboxSubscription[],
  successor: readonly ApprovedOutboxSubscription[],
  retiringUndecodable?: string,
): Omit<ReleaseCarryOverKeys, 'liveCoreSystemConsumers' | 'retiringRevision'> => {
  const next = new Map(successor.map((entry) => [entry.subscription.workerKey, entry] as const));
  const identical = approved.flatMap((entry) => {
    const own = next.get(entry.subscription.workerKey);
    return own !== undefined && subscriptionAuthorityEquivalence(entry.subscription, own.subscription)
      ? [{ next: own, retiring: entry }]
      : [];
  });
  const denials = new Map(
    approved.map(
      (entry) =>
        [entry.subscription.workerKey, idleCarryOverDenial(entry, next.get(entry.subscription.workerKey))] as const,
    ),
  );
  const idleCarriedOverWorkerKeys = identical.flatMap(({ retiring }) =>
    denials.get(retiring.subscription.workerKey) === undefined ? [retiring.subscription.workerKey] : [],
  );
  const nextBySubscription = workerKeysBySubscription(successor);
  // Quarantine transfers no execution rights. Keep the same set of workers responsible for settlement.
  const quarantineSubscriptions = [...workerKeysBySubscription(approved).entries()].flatMap(
    ([key, { subscription, workerKeys }]) => {
      const own = nextBySubscription.get(key)?.workerKeys;
      return own !== undefined &&
        own.size === workerKeys.size &&
        [...workerKeys].every((workerKey) => own.has(workerKey))
        ? [subscription]
        : [];
    },
  );
  const completionCarryingSubscriptions = [...workerKeysBySubscription(approved).entries()].flatMap(
    ([key, { subscription, workerKeys }]) => {
      const own = nextBySubscription.get(key)?.workerKeys;
      return own !== undefined &&
        own.size === workerKeys.size &&
        [...workerKeys].every((workerKey) => own.has(workerKey) && idleCarriedOverWorkerKeys.includes(workerKey))
        ? [subscription]
        : [];
    },
  );
  return {
    carriedOverWorkerKeys: identical.flatMap(({ retiring }) =>
      isCoreSystemOutboxSubscription(retiring.subscription) ? [retiring.subscription.workerKey] : [],
    ),
    completionCarryingSubscriptions,
    idleCarriedOverWorkerKeys,
    quarantineSubscriptions,
    workerKeyDenial: (workerKey) => {
      if (retiringUndecodable !== undefined) {
        return `retiring authority subscriptions do not decode: ${retiringUndecodable}`;
      }
      return denials.has(workerKey)
        ? denials.get(workerKey)
        : 'the retiring authority approved no subscription for this worker key';
    },
  };
};

/**
 * The worker keys whose outstanding work may cross the release boundary instead of blocking the drain, against
 * the retiring authority as it stands and the `successor` subscriptions of the release that replaces it
 * ({@link releaseOutboxSubscriptions}). Identity is proven here, never assumed. A retiring authority whose
 * subscriptions do not decode approves nothing, and every refusal names that as its reason.
 *
 * Everything else still blocks exactly as before: a claimed or processing delivery, a delivery an operator redrove
 * on the retiring release, a dead row, an unmatched message, completion debt that cannot cross, a delivery without a
 * live consumer, and any delivery under a key whose descriptor or delivery terms changed. An unclaimed delivery
 * under a qualifying key carries over whether or not it is due, and whether or not it was tried.
 */
export const releaseCarryOverSets = Effect.fn('ApplicationCompositionAuthority.releaseCarryOverSets')(
  function* releaseCarryOverSetsEffect(
    transaction: Pick<CoreTransaction, 'select'>,
    successor: readonly StoredOutboxSubscription[],
  ) {
    const [authority] = yield* transaction
      .select({
        revision: applicationCompositionAuthority.revision,
        subscriptionsJson: applicationCompositionAuthority.subscriptionsJson,
      })
      .from(applicationCompositionAuthority)
      .where(eq(applicationCompositionAuthority.authorityKey, 'active'));
    const [decoded, next] = yield* Effect.all(
      [
        authority === undefined
          ? Effect.succeed(Result.succeed<readonly ApprovedOutboxSubscription[]>([]))
          : decodeStoredSubscriptions(authority.subscriptionsJson).pipe(Effect.result),
        decodeStoredSubscriptions(successor).pipe(
          Effect.mapError((cause) => unavailable('The next release Outbox subscriptions do not decode', cause)),
        ),
      ],
      { concurrency: 1 },
    );
    const retiring = Result.isSuccess(decoded) ? decoded.success : [];
    const keys = releaseCarryOverKeys(retiring, next, Result.isFailure(decoded) ? decoded.failure.message : undefined);
    const approved = retiring.map(({ subscription }) => subscription);
    // Every core-system key the retiring authority approved, identical or not.
    const coreSystemConsumers: readonly OutboxConsumerKey[] = approved.flatMap((subscription) =>
      isCoreSystemOutboxSubscription(subscription)
        ? [{ consumerModuleKey: subscription.consumerModuleKey, workerKey: subscription.workerKey }]
        : [],
    );
    const approvedCoreSystemWorkerKeys = coreSystemConsumers.map(({ workerKey }) => workerKey);
    return {
      approvedCoreSystemWorkerKeys,
      /** Every worker key the retiring authority approved: a delivery under any other key has no consumer at all. */
      approvedWorkerKeys: approved.map(({ workerKey }) => workerKey),
      ...keys,
      coreSystemConsumers,
      /**
       * The core-system subscriptions this release may count on a live consumer for, in the retiring release or
       * the next. Only the carried-over keys qualify. An approved core key is not evidence that the retiring
       * release can claim its work: a release without the claim-eligibility fix (any release before
       * `3327256a0`) never claims core-system work at all, and nothing in the authority row says which release
       * carries the fix. So a pending core-system row that does not carry over is treated as having no live
       * consumer and refuses the drain instead of stalling it. On a retiring release that does carry the fix this
       * is a transient false refusal: its host finishes the row and the next attempt proceeds, which is the
       * price of never waiting on a consumer that may not exist.
       */
      liveCoreSystemConsumers: coreSystemConsumers.filter(({ workerKey }) =>
        keys.carriedOverWorkerKeys.includes(workerKey),
      ),
      retiringRevision: authority?.revision ?? null,
    };
  },
);

/**
 * The deliveries that block a drain, as a row condition: every unfinished delivery except those that carry over
 * to the next release ({@link carriesOverToNextRelease}). The drain poll, every promote and seal, and the operator
 * command's verdict for a migrated authority all ask exactly this.
 */
const blockingDelivery = (keys: ReleaseCarryOverKeys) => {
  // Due, running or dead work blocks a promotion, and so does pending work this release already attempted, unless it
  // carries over. An untouched future-scheduled wake does not (D-1): nothing has run it, so the next release's worker
  // claims it when it falls due.
  const unfinished = sql`(${outboxDeliveries.status} in ('processing', 'dead') or (${outboxDeliveries.status} = 'pending' and ${outboxDeliveries.availableAt} <= clock_timestamp()) or (${outboxDeliveries.status} = 'pending' and ${outboxDeliveries.attemptsCount} > 0))`;
  const carriesOver = carriesOverToNextRelease(keys);
  return carriesOver === undefined ? unfinished : sql`${unfinished} and not ${carriesOver}`;
};

const blockingOutboxWork = (keys: ReleaseCarryOverKeys) =>
  sql`exists (select 1 from ${outboxDeliveries} where ${blockingDelivery(keys)})`;

/** Durable work that blocks a drain: every row except completion debt that crosses with its deliveries. */
const blockingDurableWork = (keys: ReleaseCarryOverKeys) => {
  const carried = carriedOverCompletionDebt(keys);
  return carried === undefined ? sql`true` : sql`not ${carried}`;
};

const pendingDurableWork = (keys: ReleaseCarryOverKeys) =>
  sql`exists (select 1 from ${applicationCompositionDurableWork} where ${blockingDurableWork(keys)})`;

/** Explain a slow handover without taking the publication fence or logging business identifiers.
 * The oldest pending jobs can all be transferable; report only work this successor would wait for. */
export const readDrainBlockerGroups = Effect.fn('ApplicationCompositionAuthority.readDrainBlockerGroups')(
  function* readDrainBlockerGroupsEffect(
    executor: Pick<CoreTransaction, 'execute' | 'select'>,
    successor: readonly StoredOutboxSubscription[],
  ) {
    const keys = yield* releaseCarryOverSets(executor, successor);
    return yield* executor.execute<{
      readonly blocked: number;
      readonly kind: 'durable' | 'unmatched' | 'delivery';
      readonly owner: string;
    }>(
      sql`select 'durable' as kind, owner_module_key as owner, count(*)::int as blocked
          from ${applicationCompositionDurableWork} where ${blockingDurableWork(keys)}
          group by owner_module_key
        union all
        select 'unmatched', producer_module_key, count(*)::int
          from ${outboxMessages} where ${outboxMessages.matchedAt} is null
          group by producer_module_key
        union all
        select 'delivery', worker_key, count(*)::int
          from ${outboxDeliveries} where ${blockingDelivery(keys)}
          group by worker_key
        order by kind, owner`,
      'objects',
    );
  },
);

/**
 * What a promote or seal of the retiring revision would block on right now, counted with the very predicates
 * `requireDrainedWork` asks: durable owner workflows, unmatched messages, and deliveries that do not carry over.
 * Read-only and lock-free, for the operator command's verdict; the transitions themselves re-ask under the lock.
 */
export const countDrainBlockers = Effect.fn('ApplicationCompositionAuthority.countDrainBlockers')(
  function* countDrainBlockersEffect(transaction: CoreTransaction, successor: readonly StoredOutboxSubscription[]) {
    const keys = yield* releaseCarryOverSets(transaction, successor);
    const [counts] = yield* transaction.execute<{
      readonly deliveries: number;
      readonly durable: number;
      readonly unmatched: number;
    }>(
      sql`select
        (select count(*)::int from ${applicationCompositionDurableWork} where ${blockingDurableWork(keys)}) as durable,
        (select count(*)::int from ${outboxMessages} where ${outboxMessages.matchedAt} is null) as unmatched,
        (select count(*)::int from ${outboxDeliveries} where ${blockingDelivery(keys)}) as deliveries`,
      'objects',
    );
    if (counts === undefined) {
      return yield* unavailable('Application Composition drain blockers are unavailable');
    }
    return counts;
  },
);

export const OUTSTANDING_DURABLE_WORK =
  'Outstanding durable owner workflows must finish before Application Composition can drain';

const requireNoPendingDurableWork = Effect.fn('ApplicationCompositionAuthority.requireNoPendingDurableWork')(
  function* requireNoPendingDurableWorkEffect(transaction: CoreTransaction, keys: ReleaseCarryOverKeys) {
    const [work] = yield* transaction.execute<{ readonly blocked: boolean }>(
      sql`select ${pendingDurableWork(keys)} as blocked`,
      'objects',
    );
    if (work?.blocked !== false) {
      return yield* unavailable(OUTSTANDING_DURABLE_WORK);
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

/**
 * Returns a `draining` revision to `active` with durable admission open, recording who, why and when in the drain
 * abandonment ledger; the ledger's triggers apply and enforce the same rule as a backstop. Call it in an
 * admin-owned transaction. It refuses unless the row is exactly `revision`, `draining` and unexpired:
 * - a different revision means another release took the authority, and its state is not this caller's to change;
 * - `sealed` and `migrated` come after a seal, which precedes every publisher-run schema migration, so a revision
 *   that reached them is never returned to `active`;
 * - an expired lease admits nothing at all, so it must be renewed first.
 * `draining` admits only workers, a strict subset of what `active` admits, so the release that held `active` retakes
 * exactly the reads and writes it had before its drain began.
 */
export const abandonApplicationCompositionDrain = Effect.fn('ApplicationCompositionAuthority.abandonDrain')(
  function* abandonApplicationCompositionDrainEffect(
    transaction: CoreTransaction,
    input: {
      readonly initiatedBy: DrainAbandonmentInitiator;
      readonly operatorName: string;
      readonly reason: string;
      readonly revision: string;
    },
  ) {
    yield* lockApplicationCompositionPublication(transaction);
    const [authority] = yield* transaction
      .select({
        phase: applicationCompositionAuthority.phase,
        revision: applicationCompositionAuthority.revision,
        unexpired: sql<boolean>`${applicationCompositionAuthority.validUntil} > clock_timestamp()`,
      })
      .from(applicationCompositionAuthority)
      .where(eq(applicationCompositionAuthority.authorityKey, 'active'))
      .for('update');
    if (authority === undefined || authority.revision !== input.revision) {
      return yield* unavailable(
        'Only the revision that holds the Application Composition authority can have its drain abandoned',
      );
    }
    if (authority.phase === 'active') {
      return yield* unavailable('The Application Composition is not draining, so there is no drain to abandon');
    }
    if (authority.phase !== 'draining') {
      return yield* unavailable(
        `A ${authority.phase} Application Composition is never returned to active: its seal precedes the schema migration`,
      );
    }
    if (!authority.unexpired) {
      return yield* unavailable(
        "The Application Composition lease has expired; renew it (restart the old release's container) before abandoning its drain",
      );
    }
    const [recorded] = yield* transaction
      .insert(applicationCompositionDrainAbandonments)
      .values({
        initiatedBy: input.initiatedBy,
        // Stamped by the ledger's trigger from the authority row it locks.
        leaseValidUntil: sql`clock_timestamp()`,
        operatorName: input.operatorName,
        reason: input.reason,
        revision: input.revision,
      })
      .returning({
        drainAbandonmentId: applicationCompositionDrainAbandonments.drainAbandonmentId,
        leaseValidUntil: applicationCompositionDrainAbandonments.leaseValidUntil,
        recordedAt: applicationCompositionDrainAbandonments.recordedAt,
        recordedBy: applicationCompositionDrainAbandonments.recordedBy,
      })
      .pipe(Effect.mapError((cause) => unavailable('The drain abandonment could not be recorded', cause)));
    if (recorded === undefined) {
      return yield* unavailable('The drain abandonment could not be recorded');
    }
    return recorded;
  },
);

/**
 * Polls existing durable jobs after new durable admission has been closed. Completion debt that crosses to the
 * `successor` release with its deliveries is not waited for; with no successor nothing crosses.
 */
export const isApplicationCompositionDurableWorkDrained = Effect.fn(
  'ApplicationCompositionAuthority.isDurableWorkDrained',
)(function* isApplicationCompositionDurableWorkDrainedEffect(
  transaction: CoreTransaction,
  expectedRevision: string,
  successor: readonly StoredOutboxSubscription[] = [],
) {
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
  const keys = yield* releaseCarryOverSets(transaction, successor);
  const [work] = yield* transaction.execute<{ readonly blocked: boolean }>(
    sql`select ${pendingDurableWork(keys)} as blocked`,
    'objects',
  );
  if (work === undefined) {
    return yield* unavailable('Application Composition durable drain progress is unavailable');
  }
  return !work.blocked;
});

/**
 * Stops new owner writes only after all previously admitted owner transactions have committed. Completion debt that
 * crosses to the `successor` release with its deliveries does not hold it back; with no successor nothing crosses.
 */
export const drainApplicationCompositionAuthority = Effect.fn('ApplicationCompositionAuthority.drain')(
  function* drainApplicationCompositionAuthorityEffect(
    transaction: CoreTransaction,
    expectedRevision: string,
    successor: readonly StoredOutboxSubscription[] = [],
  ) {
    yield* lockApplicationCompositionPublication(transaction);
    yield* requireNoPendingDurableWork(transaction, yield* releaseCarryOverSets(transaction, successor));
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

const requireDrainedWork = Effect.fn('ApplicationCompositionAuthority.requireDrainedWork')(
  function* requireDrainedWorkEffect(transaction: CoreTransaction, successor: readonly StoredOutboxSubscription[]) {
    const keys = yield* releaseCarryOverSets(transaction, successor);
    yield* requireNoPendingDurableWork(transaction, keys);
    const [work] = yield* transaction.execute<{ readonly blocked: boolean }>(
      sql`select exists(select 1 from ${outboxMessages} where ${outboxMessages.matchedAt} is null) or ${blockingOutboxWork(keys)} as blocked`,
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
  function* isApplicationCompositionWorkDrainedEffect(
    transaction: CoreTransaction,
    expectedRevision: string,
    successor: readonly StoredOutboxSubscription[],
  ) {
    yield* lockApplicationCompositionPublication(transaction);
    const [authority] = yield* transaction
      .select({ phase: applicationCompositionAuthority.phase, revision: applicationCompositionAuthority.revision })
      .from(applicationCompositionAuthority)
      .where(eq(applicationCompositionAuthority.authorityKey, 'active'));
    if (authority?.revision !== expectedRevision || (authority.phase !== 'draining' && authority.phase !== 'sealed')) {
      return yield* unavailable('Only the exact draining or sealed Application Composition can report drain progress');
    }
    const keys = yield* releaseCarryOverSets(transaction, successor);
    const [work] = yield* transaction.execute<{ readonly blocked: boolean }>(
      sql`select ${pendingDurableWork(keys)} or exists(select 1 from ${outboxMessages} where ${outboxMessages.matchedAt} is null) or ${blockingOutboxWork(keys)} as blocked`,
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
  function* sealApplicationCompositionAuthorityEffect(
    transaction: CoreTransaction,
    expectedRevision: string,
    successor: readonly StoredOutboxSubscription[],
  ) {
    yield* lockApplicationCompositionPublication(transaction);
    yield* requireDrainedWork(transaction, successor);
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

/** Starts another migration pass without reopening any admission on the retired release. */
export const resealMigratedApplicationCompositionAuthority = Effect.fn(
  'ApplicationCompositionAuthority.resealMigrated',
)(function* resealMigratedAuthority(
  transaction: CoreTransaction,
  expectedRevision: string,
  successor: readonly StoredOutboxSubscription[],
) {
  yield* lockApplicationCompositionPublication(transaction);
  yield* requireDrainedWork(transaction, successor);
  const changed = yield* transaction
    .update(applicationCompositionAuthority)
    .set({ phase: 'sealed', updatedAt: sql`clock_timestamp()` })
    .where(
      and(
        eq(applicationCompositionAuthority.authorityKey, 'active'),
        eq(applicationCompositionAuthority.revision, expectedRevision),
        eq(applicationCompositionAuthority.phase, 'migrated'),
        eq(applicationCompositionAuthority.durableWorkAdmission, 'closed'),
      ),
    )
    .returning({ revision: applicationCompositionAuthority.revision })
    .pipe(Effect.mapError((cause) => unavailable('Application Composition resealing is unavailable', cause)));
  if (changed.length !== 1) {
    return yield* unavailable('Only the exact migrated and closed Application Composition can be resealed');
  }
  return yield* Effect.void;
});

/** Records verified native migration completion; the publisher holds its session lock throughout migration. */
export const markApplicationCompositionMigrationComplete = Effect.fn('ApplicationCompositionAuthority.markMigrated')(
  function* markApplicationCompositionMigrationCompleteEffect(
    transaction: CoreTransaction,
    expectedRevision: string,
    successor: readonly StoredOutboxSubscription[],
  ) {
    yield* lockApplicationCompositionPublication(transaction);
    yield* requireDrainedWork(transaction, successor);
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
 * The moment the row's revision took the authority, exactly: integer microseconds since the epoch, as decimal text.
 * PostgreSQL keeps `revision_activated_at` in microseconds; a JS Date or an epoch double would not carry them all.
 * The writer returns it and the app host reads it with this one expression, so both compare the same text.
 */
export const revisionActivatedAtMicros = sql<string>`(extract(epoch from ${applicationCompositionAuthority.revisionActivatedAt}) * 1000000)::bigint::text`;

/** One hold of the authority by a revision, as the publication that committed it wrote it. */
export interface ApplicationCompositionHold {
  readonly activatedAtMicros: string;
  readonly revision: string;
}

/**
 * The row one publication writes: inserted when no authority exists, else the conflict update. A renewal (the row
 * already names this revision) keeps the admission phase and never writes `revision_activated_at`, so PostgreSQL keeps
 * the exact moment its revision took the row. Writing back the value read through the Date-valued schema would cut it
 * to milliseconds, and every host that recorded the hold it serves in would see a new one. A different revision takes
 * the row now, on the database clock.
 */
export const applicationCompositionAuthorityUpsert = (
  current:
    | Pick<typeof applicationCompositionAuthority.$inferSelect, 'durableWorkAdmission' | 'phase' | 'revision'>
    | undefined,
  snapshot: ActiveApplicationCompositionSnapshot,
  subscriptionsJson: readonly StoredOutboxSubscription[],
) => {
  const renewal = current?.revision === snapshot.composition.revision;
  const admission = renewal
    ? { durableWorkAdmission: current.durableWorkAdmission, phase: current.phase }
    : { durableWorkAdmission: 'open' as const, phase: 'active' as const };
  const row = {
    ...admission,
    revision: snapshot.composition.revision,
    subscriptionsJson,
    validUntil: DateTime.toDateUtc(snapshot.validUntil),
  };
  // The renewal's update names no activation column, so PostgreSQL leaves it exactly as it is.
  const renewed = { ...row, updatedAt: sql`clock_timestamp()` };
  const taken = { ...renewed, revisionActivatedAt: sql`clock_timestamp()` };
  return {
    set: renewal ? renewed : taken,
    values: { ...row, authorityKey: 'active', revisionActivatedAt: sql`clock_timestamp()` },
  };
};

/**
 * Call in an admin-owned transaction. Renewal preserves release identity and admission phase.
 * A different release can become active only after the old release is fully drained.
 * Database migrations additionally require a final seal before any schema changes.
 * Returns the hold the row names after the write; it is the caller's only once the transaction commits.
 */
export const publishApplicationCompositionAuthority = Effect.fn('ApplicationCompositionAuthority.publish')(
  function* publishApplicationCompositionAuthorityEffect(
    transaction: CoreTransaction,
    snapshot: ActiveApplicationCompositionSnapshot,
  ) {
    // Exactly what this publication writes is what the retiring release's carry-over is proven against.
    const subscriptionsJson = yield* releaseOutboxSubscriptions(snapshot);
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
      yield* requireDrainedWork(transaction, subscriptionsJson);
    }
    if (current !== undefined && current.revision !== snapshot.composition.revision) {
      if (current.phase !== 'draining' && current.phase !== 'migrated') {
        return yield* unavailable(
          'The old Application Composition must be drained or successfully migrated before replacement',
        );
      }
      yield* requireDrainedWork(transaction, subscriptionsJson);
    }
    if (current !== undefined && DateTime.toEpochMillis(snapshot.validUntil) < current.validUntil.getTime()) {
      return yield* unavailable('Application Composition freshness cannot regress');
    }
    const upsert = applicationCompositionAuthorityUpsert(current, snapshot, subscriptionsJson);
    const [written] = yield* transaction
      .insert(applicationCompositionAuthority)
      .values(upsert.values)
      .onConflictDoUpdate({ set: upsert.set, target: applicationCompositionAuthority.authorityKey })
      .returning({ activatedAtMicros: revisionActivatedAtMicros, revision: applicationCompositionAuthority.revision });
    if (written === undefined) {
      return yield* unavailable('The Application Composition authority write returned no row');
    }
    if (current !== undefined && current.revision !== snapshot.composition.revision) {
      // `requireDrainedWork` left only completion debt that crosses with its deliveries; it moves to this revision in
      // this same transaction, so no release ever holds debt it cannot settle.
      yield* transaction
        .execute(sql`select core.carry_over_outbox_completion_debt(${current.revision})`, 'objects')
        .pipe(Effect.mapError((cause) => unavailable('The carried-over completion debt could not be moved', cause)));
    }
    return written satisfies ApplicationCompositionHold;
  },
);
