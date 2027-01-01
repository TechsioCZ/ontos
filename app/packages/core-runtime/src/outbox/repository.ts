import { attestNativeOutboxClaim, prepareNativeOutboxClaimAdmission } from './worker-runtime-binding.ts';
import { and, asc, desc, eq, inArray, isNotNull, isNull, lte, or, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { Context, DateTime, Effect, Layer, Option, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';
import { isSqlError } from 'effect/sql/SqlError';

import { CoreDatabase } from '../db/client.ts';
import {
  actionInvocations,
  domainEvents,
  outboxAttempts,
  outboxDeliveries,
  outboxMessages,
  tenantModuleStates,
} from '../db/schema.ts';
import type { CoreTransaction, CoreDbExecutor } from '../db/types.ts';
import { activeMessageTenant, backgroundEligibleConsumer, consumerRunsForSomeTenant } from './consumer-eligibility.ts';
import type { OutboxConsumerKey } from './consumer-eligibility.ts';
import {
  ApplicationCompositionAuthorityError,
  lockApplicationCompositionAuthority,
} from '../modules/application-composition-authority.ts';
import type { AnyOutboxWorkerRegistration, OutboxWorkerRetryPolicy, OutboxWorkerSubscription } from './definition.ts';
import { OutboxDueBoard } from './due-board.ts';
import type { WatchedOutboxWorker } from './due-board.ts';
import { OutboxWake } from './wake.ts';
import type { OutboxWakeService } from './wake.ts';
import { isCoreSystemOutboxSubscription, retryBackoffMs } from './definition.ts';
import { PersistenceFailure } from '../database/persistence-failure.ts';
import { liveChangeNotification } from '../live/change-notification.ts';
import { OutboxClaimLostError, sanitizeOutboxErrorMessage } from './errors.ts';

const withOptionalProperty = <Base extends object, Key extends PropertyKey, Value, Trailing extends object>(
  base: Base,
  condition: boolean,
  key: Key,
  value: Value,
  trailing: Trailing,
) => (condition ? { ...base, [key]: value, ...trailing } : { ...base, ...trailing });
interface OutboxMatchResult {
  readonly deliveriesCreated: number;
  readonly messagesMatched: number;
}
export interface OutboxClaim {
  readonly actorPrincipalId?: string;
  /** The worker's own declaration; see `OutboxWorkerDescriptor.announcesLiveChange`. */
  readonly announcesLiveChange?: true | undefined;
  readonly attemptId: string;
  readonly attemptNumber: number;
  readonly claimId: string;
  readonly consumerModuleKey: string;
  readonly correlationId?: string;
  readonly deliveryId: string;
  readonly domainEventId: string;
  readonly messageCreatedAt?: Date;
  readonly messageId: string;
  readonly originatorInvocationId?: string;
  /** The company (Legal Entity) the event's action invocation acted in; absent for a tenant-level event. */
  readonly originatorLegalEntityId?: string;
  readonly payloadJson: unknown;
  readonly producerModuleKey: string;
  readonly retryPolicy: OutboxWorkerRetryPolicy;
  readonly tenantId: string;
  readonly tenantSequenceNo: bigint;
  readonly topic: string;
  readonly workerKey: string;
}
const LOST_CLAIM = 'Outbox Worker lease expired before completion';
const LOST_CLAIM_LIMIT = 5;
/** Bounds one delivery insert, and so its JSON parameter, under wide fan-out. */
const DELIVERY_INSERT_BATCH_SIZE = 1000;

interface PendingOutboxDelivery {
  readonly consumerModuleKey: string;
  readonly outboxMessageId: string;
  readonly workerKey: string;
}

const pendingOutboxDeliveries = (
  subscriptions: readonly OutboxWorkerSubscription[],
  messages: readonly {
    readonly messageId: string;
    readonly producerModuleKey: string;
    readonly topic: string;
  }[],
): PendingOutboxDelivery[] => {
  const deliveries: PendingOutboxDelivery[] = [];
  for (const message of messages) {
    for (const subscription of subscriptions) {
      if (subscription.producerModuleKey === message.producerModuleKey && subscription.topic === message.topic) {
        deliveries.push({
          consumerModuleKey: subscription.consumerModuleKey,
          outboxMessageId: message.messageId,
          workerKey: subscription.workerKey,
        });
      }
    }
  }
  return deliveries;
};

const outboxDeliveryInsertBatches = (deliveries: readonly PendingOutboxDelivery[]): PendingOutboxDelivery[][] => {
  const batches: PendingOutboxDelivery[][] = [];
  for (let offset = 0; offset < deliveries.length; offset += DELIVERY_INSERT_BATCH_SIZE) {
    batches.push(deliveries.slice(offset, offset + DELIVERY_INSERT_BATCH_SIZE));
  }
  return batches;
};

const encodeDeliveryBatch = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
/** The batch is one JSON parameter: a VALUES list would build a fragment for every column of every delivery. */
const insertOutboxDeliveryBatch = (transaction: CoreTransaction, batch: readonly PendingOutboxDelivery[]) =>
  encodeDeliveryBatch(batch).pipe(
    Effect.flatMap((batchJson) =>
      transaction.execute(
        sql`insert into ${outboxDeliveries} (outbox_message_id, worker_key, consumer_module_key) select delivery."outboxMessageId", delivery."workerKey", delivery."consumerModuleKey" from jsonb_to_recordset(${batchJson}::jsonb) as delivery("outboxMessageId" uuid, "workerKey" text, "consumerModuleKey" text) on conflict do nothing returning 1 as inserted`,
        'objects',
      ),
    ),
    Effect.map((inserted) => inserted.length),
  );

const sumCounts = (counts: readonly number[]): number => counts.reduce((total, count) => total + count, 0);

const OutboxFailureStatusSchema = Schema.Literals(['dead', 'pending']);
export type OutboxFailureStatus = typeof OutboxFailureStatusSchema.Type;
export interface OutboxRepositoryService {
  readonly checkClaim: (claim: OutboxClaim) => Effect.Effect<void, OutboxClaimLostError | PersistenceFailure>;
  readonly claimNext: (
    registrations: readonly AnyOutboxWorkerRegistration[],
    claimOwner: string,
    now: Date,
    compositionRevision: string,
  ) => Effect.Effect<Option.Option<OutboxClaim>, ApplicationCompositionAuthorityError | PersistenceFailure>;
  readonly complete: (claim: OutboxClaim, now: Date) => Effect.Effect<void, OutboxClaimLostError | PersistenceFailure>;
  readonly fail: (
    claim: OutboxClaim,
    safeErrorMessage: string,
    now: Date,
    wakeAt?: Date,
  ) => Effect.Effect<OutboxFailureStatus, OutboxClaimLostError | PersistenceFailure>;
  readonly matchUnmatched: (
    compositionRevision: string,
    now: Date,
  ) => Effect.Effect<OutboxMatchResult, ApplicationCompositionAuthorityError | PersistenceFailure>;
  /** Extends the lease to `now + leaseDurationMs`, only while the delivery is still processing under this claim. */
  readonly renew: (
    claim: OutboxClaim,
    leaseDurationMs: number,
    now: Date,
  ) => Effect.Effect<void, OutboxClaimLostError | PersistenceFailure>;
}
export class OutboxRepository extends Context.Service<OutboxRepository, OutboxRepositoryService>()(
  '@app/core-runtime/outbox/repository/OutboxRepository',
) {}
const outboxPersistenceFailure = <FailureCause>(cause: FailureCause): PersistenceFailure =>
  new PersistenceFailure({ cause, reason: 'The Outbox Worker persistence operation failed' });
const claimLostOrPersistenceError = <Failure>(error: Failure) =>
  Schema.is(OutboxClaimLostError)(error) ? error : outboxPersistenceFailure(error);
const compositionAuthorityOrPersistenceError = <Failure>(error: Failure) =>
  Schema.is(ApplicationCompositionAuthorityError)(error) ? error : outboxPersistenceFailure(error);
const OutboxRepositoryInvariantError = Schema.TaggedError<unknown>()('OutboxRepositoryInvariantError', {
  reason: Schema.String,
});
const claimLost = (): OutboxClaimLostError =>
  new OutboxClaimLostError({
    code: 'outbox_claim_lost',
    reason: 'The Outbox delivery claim is no longer owned by this runtime',
  });
const addMilliseconds = (date: Date, milliseconds: number): Date =>
  DateTime.makeUnsafe(date).pipe(DateTime.addDuration(milliseconds), DateTime.toDateUtc);
const loadClaimInvocationEvidence = Effect.fnUntraced(function* loadClaimInvocationEvidence(
  transaction: CoreTransaction,
  actionInvocationId: string | null,
  tenantId: string,
) {
  if (actionInvocationId === null) {
    return {} as const;
  }
  const [invocation] = yield* transaction
    .select({
      actorPrincipalId: actionInvocations.principalId,
      correlationId: actionInvocations.correlationId,
    })
    .from(actionInvocations)
    .where(and(eq(actionInvocations.actionInvocationId, actionInvocationId), eq(actionInvocations.tenantId, tenantId)));
  // The event's own action invocation is the originator of asynchronous work: a call it makes acts for that requester (D7).
  const originated = { originatorInvocationId: actionInvocationId };
  if (invocation === undefined) {
    return originated;
  }
  return withOptionalProperty(
    withOptionalProperty(
      originated,
      invocation.actorPrincipalId !== null,
      'actorPrincipalId',
      invocation.actorPrincipalId ?? '',
      {},
    ),
    invocation.correlationId !== null,
    'correlationId',
    invocation.correlationId ?? '',
    {},
  );
});

/** The core-system subscriptions of these registrations, each as its worker key and consumer module. */
const coreSystemConsumersOf = (registrations: readonly AnyOutboxWorkerRegistration[]): readonly OutboxConsumerKey[] =>
  registrations.flatMap(({ descriptor }) =>
    isCoreSystemOutboxSubscription(descriptor)
      ? [{ consumerModuleKey: descriptor.consumerModuleKey, workerKey: descriptor.workerKey }]
      : [],
  );
/** One due time that pending deliveries, or claims whose lease expired, share. */
interface DueInstant {
  readonly expired: boolean;
  /** `available_at` as PostgreSQL text: a JS Date would cut its microseconds and then match no row. */
  readonly instant: string;
}
/** A literal, not a parameter, so that a cached generic plan can use the partial index too. */
const pendingStatus = sql`${outboxDeliveries.status} = 'pending'`;
const expiredLease = (now: Date) =>
  and(eq(outboxDeliveries.status, 'processing'), lte(outboxDeliveries.claimExpiresAt, now));

/**
 * Each worker's intrinsic providers are active for the message's tenant. The claim and its idle probe share this, so a
 * delivery held back by an inactive provider is not work: it neither makes every poll take the fence nor is claimed.
 */
const intrinsicProvidersActive = (
  { descriptor }: AnyOutboxWorkerRegistration,
  intrinsic: ReadonlyMap<string, readonly string[]>,
) =>
  and(
    eq(outboxDeliveries.workerKey, descriptor.workerKey),
    ...(intrinsic.get(descriptor.consumerModuleKey) ?? []).map(
      (provider) =>
        sql`exists (select 1 from ${tenantModuleStates} where ${tenantModuleStates.tenantId} = ${outboxMessages.tenantId} and ${tenantModuleStates.moduleKey} = ${provider} and ${tenantModuleStates.state} = 'active')`,
    ),
  );

const probeFailure = <Value, Failure, Requirements>(effect: Effect.Effect<Value, Failure, Requirements>) =>
  effect.pipe(
    Effect.catchDefect((defect) => (isSqlError(defect) ? Effect.fail(defect) : Effect.die(defect))),
    Effect.mapError(outboxPersistenceFailure),
  );

/** What "a delivery one of these workers could claim now" means, for every statement that asks it. */
const claimableNow = (
  claimable: SQL | undefined,
  workerKeys: readonly string[],
  coreSystemConsumers: readonly OutboxConsumerKey[],
  now: Date,
) => {
  // A scalar subquery, not a join: PostgreSQL would reorder a join and, on statistics older than a burst, read and
  // sort the whole queue to find its first row.
  const eligible = sql`(select ${and(backgroundEligibleConsumer(coreSystemConsumers), claimable, activeMessageTenant)} from ${outboxMessages} where ${outboxMessages.outboxMessageId} = ${outboxDeliveries.outboxMessageId})`;
  return {
    expired: and(inArray(outboxDeliveries.workerKey, [...workerKeys]), expiredLease(now), eligible),
    /** Of the one `worker` row this is laterally joined to. */
    pending: and(
      sql`${outboxDeliveries.workerKey} = worker.worker_key`,
      pendingStatus,
      lte(outboxDeliveries.availableAt, now),
      consumerRunsForSomeTenant(coreSystemConsumers),
      eligible,
    ),
    workers: sql`unnest(array[${sql.join(
      workerKeys.map((key) => sql`${key}`),
      sql`, `,
    )}]::text[]) as worker(worker_key)`,
  };
};

/**
 * The workers of a whole host that have a delivery to claim, in one statement: each worker's pending work is one step
 * into its own end of `core_outbox_deliveries_worker_due_idx`. It takes no fence and no lock; a worker named here still
 * probes and claims for itself.
 */
const dueWorkerKeys = Effect.fnUntraced(
  function* dueWorkerKeys(executor: CoreDbExecutor, workers: readonly WatchedOutboxWorker[], now: Date) {
    const registrations = workers.map(({ registration }) => registration);
    const question = claimableNow(
      or(...workers.map(({ claimable }) => claimable)),
      registrations.map(({ descriptor }) => descriptor.workerKey),
      coreSystemConsumersOf(registrations),
      now,
    );
    const pending = executor
      .select({ instant: sql`${outboxDeliveries.availableAt}`.as('instant') })
      .from(outboxDeliveries)
      .where(question.pending)
      .orderBy(asc(outboxDeliveries.availableAt))
      .limit(1)
      .as('pending');
    const rows = yield* executor
      .select({ workerKey: sql<string>`worker.worker_key`.as('worker_key') })
      .from(question.workers)
      .crossJoinLateral(pending)
      .unionAll(
        executor
          .select({ workerKey: sql<string>`${outboxDeliveries.workerKey}`.as('worker_key') })
          .from(outboxDeliveries)
          .where(question.expired),
      );
    return new Set(rows.map(({ workerKey }) => workerKey));
  },
  (effect) => effect.pipe(probeFailure),
);

/**
 * The earliest instant at which any of these admitted workers has a delivery it could claim now. At one instant an
 * expired lease comes before pending work.
 *
 * `probe` reads committed rows without the composition fence, so an idle poll costs this one statement instead of a
 * fenced transaction. It asks exactly the claim's question without its row lock: a delivery the claim would refuse (an
 * inactive tenant, consumer or intrinsic provider) must not keep every poll on the fenced path. Every claim still takes
 * the fence, admits the revision and re-checks every predicate under its row lock. A delivery that becomes due after the
 * probe is claimed by the next poll.
 *
 * `reserve` runs inside the claim, after other claimers took everything at the probe's instant. It steps over every row
 * they hold in this one statement and keeps a lock on the delivery it stops at, so that instant still has work to claim.
 * It also locks the first free delivery of each other worker key it was asked for, until the claim commits.
 *
 * Each worker's pending work is walked in due order from its own end of `core_outbox_deliveries_worker_due_idx`, so the
 * cost does not grow with the queue. An index cannot be walked in due order over several worker keys at once, hence the
 * lateral.
 */
const nextDueInstant = Effect.fnUntraced(
  function* nextDueInstant(
    executor: CoreDbExecutor,
    claimable: SQL | undefined,
    workerKeys: readonly string[],
    coreSystemConsumers: readonly OutboxConsumerKey[],
    now: Date,
    mode: 'probe' | 'reserve',
  ) {
    const question = claimableNow(claimable, workerKeys, coreSystemConsumers, now);
    const earliest = (due: SQL | undefined) => {
      const first = executor
        .select({ instant: sql`${outboxDeliveries.availableAt}`.as('instant') })
        .from(outboxDeliveries)
        .where(due)
        .orderBy(asc(outboxDeliveries.availableAt))
        .limit(1);
      return mode === 'reserve' ? first.for('update', { skipLocked: true }) : first;
    };
    const expired = earliest(question.expired).as('expired');
    const pending = earliest(question.pending).as('pending');
    const instants = executor
      .select({ expired: sql<boolean>`true`.as('expired'), instant: expired.instant })
      .from(expired)
      .unionAll(
        executor
          .select({ expired: sql<boolean>`false`.as('expired'), instant: pending.instant })
          .from(question.workers)
          .crossJoinLateral(pending),
      )
      .as('due');
    const [due] = yield* executor
      .select({ expired: instants.expired, instant: sql<string>`${instants.instant}::text` })
      .from(instants)
      .orderBy(asc(instants.instant), desc(instants.expired))
      .limit(1);
    return Option.fromNullishOr(due);
  },
  (effect) => effect.pipe(probeFailure),
);

/** Whether any message awaits matching; read without the fence, which only the match transaction itself takes. */
const hasUnmatchedMessage = Effect.fnUntraced(
  function* hasUnmatchedMessage(executor: CoreDbExecutor) {
    const rows = yield* executor
      .select({ messageId: outboxMessages.outboxMessageId })
      .from(outboxMessages)
      .where(isNull(outboxMessages.matchedAt))
      .limit(1);
    return rows.length > 0;
  },
  (effect) => effect.pipe(probeFailure),
);
const NO_MATCH: OutboxMatchResult = Object.freeze({ deliveriesCreated: 0, messagesMatched: 0 });

export const makeOutboxRepository = (
  executor: CoreDbExecutor,
  crypto: SecureRandom.SecureRandom['Service'],
): OutboxRepositoryService => {
  const matchUnmatchedMessages = (compositionRevision: string, now: Date) =>
    executor
      .transaction(
        Effect.fn('matchUnmatchedEffect')(function* matchUnmatchedEffect(transaction: CoreTransaction) {
          const subscriptions = yield* lockApplicationCompositionAuthority(transaction, compositionRevision, 'match');
          const messages = yield* transaction
            .select({
              messageId: outboxMessages.outboxMessageId,
              producerModuleKey: outboxMessages.producerModuleKey,
              topic: outboxMessages.topic,
            })
            .from(outboxMessages)
            .where(isNull(outboxMessages.matchedAt))
            .orderBy(asc(outboxMessages.createdAt), asc(outboxMessages.outboxMessageId))
            .limit(100)
            .for('update', { skipLocked: true });
          const insertBatches = outboxDeliveryInsertBatches(pendingOutboxDeliveries(subscriptions, messages));
          const insertedCounts = yield* Effect.forEach(
            insertBatches,
            (batch) => insertOutboxDeliveryBatch(transaction, batch),
            { concurrency: 1 },
          );
          const deliveriesCreated = sumCounts(insertedCounts);
          if (messages.length > 0) {
            const messageIds = `{${messages.map(({ messageId }) => messageId).join(',')}}`;
            yield* transaction
              .update(outboxMessages)
              .set({ matchedAt: now })
              .where(
                and(
                  sql`${outboxMessages.outboxMessageId} = any(${messageIds}::uuid[])`,
                  isNull(outboxMessages.matchedAt),
                ),
              );
          }
          return { deliveriesCreated, messagesMatched: messages.length };
        }),
      )
      .pipe(
        Effect.catchDefect((defect) => (isSqlError(defect) ? Effect.fail(defect) : Effect.die(defect))),
        Effect.mapError(compositionAuthorityOrPersistenceError),
      );
  return {
    checkClaim: (claim) =>
      executor
        .select({ id: outboxDeliveries.outboxDeliveryId })
        .from(outboxDeliveries)
        .where(
          and(
            eq(outboxDeliveries.outboxDeliveryId, claim.deliveryId),
            eq(outboxDeliveries.claimedBy, claim.claimId),
            eq(outboxDeliveries.status, 'processing'),
          ),
        )
        .pipe(
          Effect.mapError(outboxPersistenceFailure),
          Effect.flatMap((rows) => (rows.length === 1 ? Effect.void : Effect.fail(claimLost()))),
        ),
    claimNext: (registrations, claimOwner, now, compositionRevision) => {
      if (registrations.length === 0) {
        return Effect.succeedNone;
      }
      const byWorkerKey = new Map(
        registrations.map((registration) => [registration.descriptor.workerKey, registration]),
      );
      const coreSystemConsumers = coreSystemConsumersOf(registrations);
      return Effect.gen(function* nativeClaimAdmission() {
        // Admission precedes every statement, the idle probe included: an unadmitted worker issues no SQL at all.
        const admission = yield* prepareNativeOutboxClaimAdmission(registrations, compositionRevision).pipe(
          Effect.mapError(
            (cause) =>
              new ApplicationCompositionAuthorityError({
                cause,
                code: 'application_composition_authority_unavailable',
                reason: 'The worker claim intrinsic admission could not be verified',
              }),
          ),
        );
        const watched = registrations.map((registration) => ({
          claimable: intrinsicProvidersActive(registration, admission.intrinsic),
          registration,
        }));
        const board = yield* OutboxDueBoard;
        if (
          Option.isSome(board) &&
          !(yield* board.value.anyDue(watched, (workers, at) => dueWorkerKeys(executor, workers, at)))
        ) {
          return Option.none<OutboxClaim>();
        }
        const claimable = or(...watched.map((worker) => worker.claimable));
        const nextInstant = (reader: CoreDbExecutor, mode: 'probe' | 'reserve') =>
          nextDueInstant(reader, claimable, [...byWorkerKey.keys()], coreSystemConsumers, now, mode);
        const due = yield* nextInstant(executor, 'probe');
        if (Option.isNone(due)) {
          return Option.none<OutboxClaim>();
        }
        return yield* executor
          .transaction(
            Effect.fn('claimNextEffect')(function* claimNextEffect(transaction: CoreTransaction) {
              yield* lockApplicationCompositionAuthority(transaction, compositionRevision, 'worker');
              const lockFirstAt = ({ expired, instant }: DueInstant) =>
                transaction
                  .select({
                    actionInvocationId: domainEvents.actionInvocationId,
                    attemptsCount: outboxDeliveries.attemptsCount,
                    consumerModuleKey: outboxDeliveries.consumerModuleKey,
                    deliveryId: outboxDeliveries.outboxDeliveryId,
                    domainEventId: domainEvents.domainEventId,
                    legalEntityId: domainEvents.legalEntityId,
                    messageCreatedAt: outboxMessages.createdAt,
                    messageId: outboxMessages.outboxMessageId,
                    payloadJson: outboxMessages.payloadJson,
                    producerModuleKey: outboxMessages.producerModuleKey,
                    status: outboxDeliveries.status,
                    tenantId: outboxMessages.tenantId,
                    tenantSequenceNo: domainEvents.tenantSequenceNo,
                    topic: outboxMessages.topic,
                    workerKey: outboxDeliveries.workerKey,
                  })
                  .from(outboxDeliveries)
                  .innerJoin(outboxMessages, eq(outboxMessages.outboxMessageId, outboxDeliveries.outboxMessageId))
                  .innerJoin(domainEvents, eq(domainEvents.domainEventId, outboxMessages.domainEventId))
                  .where(
                    and(
                      inArray(outboxDeliveries.workerKey, [...byWorkerKey.keys()]),
                      sql`${outboxDeliveries.availableAt} = ${instant}::timestamptz`,
                      expired ? expiredLease(now) : pendingStatus,
                      backgroundEligibleConsumer(coreSystemConsumers),
                      claimable,
                      activeMessageTenant,
                    ),
                  )
                  .orderBy(asc(domainEvents.tenantSequenceNo), asc(outboxDeliveries.outboxDeliveryId))
                  .limit(1)
                  // A message and its domain event are shared by every delivery fanned out from them. Locking those
                  // joined rows would make SKIP LOCKED silently skip a peer delivery of the same message.
                  .for('update', { of: outboxDeliveries, skipLocked: true });
              let [candidate] = yield* lockFirstAt(due.value);
              if (candidate === undefined) {
                const free = yield* nextInstant(transaction, 'reserve');
                [candidate] = Option.isSome(free) ? yield* lockFirstAt(free.value) : [];
              }
              if (candidate === undefined) {
                // The probe saw due work the locked claim did not get: another claimer holds it, or the two
                // questions drifted apart. Either way this poll paid for the fence; name the workers.
                yield* Effect.annotateLogs(Effect.logWarning('Outbox claim found no delivery the probe saw due'), {
                  workerKeys: [...byWorkerKey.keys()].join(','),
                });
                return Option.none();
              }
              const registration = byWorkerKey.get(candidate.workerKey);
              if (registration === undefined) {
                return Option.none();
              }
              // A lost lease has no handler outcome. Keep each claim in the audit, but charge only
              // one retry slot until a handler actually settles it, even on the last allowed try.
              const reclaim = candidate.status === 'processing';
              let invalidAttempt = false;
              let crashLoop = false;
              if (reclaim) {
                // Only inspect the bounded audit tail on expiry. Any settled attempt breaks the streak.
                const prior = yield* transaction
                  .select({ reason: outboxAttempts.errorMessage })
                  .from(outboxAttempts)
                  .where(
                    and(
                      eq(outboxAttempts.outboxDeliveryId, candidate.deliveryId),
                      isNotNull(outboxAttempts.finishedAt),
                    ),
                  )
                  .orderBy(desc(outboxAttempts.startedAt), desc(outboxAttempts.finishedAt))
                  .limit(LOST_CLAIM_LIMIT - 1);
                crashLoop = prior.length === LOST_CLAIM_LIMIT - 1 && prior.every(({ reason }) => reason === LOST_CLAIM);
                const lostReason = crashLoop
                  ? 'Five consecutive lost claims; check outcome before redrive'
                  : LOST_CLAIM;
                const abandoned = yield* transaction
                  .update(outboxAttempts)
                  .set({
                    errorMessage: lostReason,
                    finishedAt: now,
                  })
                  .where(
                    and(eq(outboxAttempts.outboxDeliveryId, candidate.deliveryId), isNull(outboxAttempts.finishedAt)),
                  )
                  .returning({ id: outboxAttempts.outboxAttemptId });
                invalidAttempt = abandoned.length !== 1 || candidate.attemptsCount < 1;
                if (invalidAttempt) {
                  yield* Effect.annotateLogs(Effect.logError('Invalid expired Outbox attempt; delivery set aside'), {
                    deliveryId: candidate.deliveryId,
                    openAttempts: abandoned.length,
                  });
                }
              }
              const attemptNumber = reclaim ? candidate.attemptsCount : candidate.attemptsCount + 1;
              if (invalidAttempt || crashLoop || attemptNumber > registration.descriptor.retryPolicy.maxAttempts) {
                yield* transaction
                  .update(outboxDeliveries)
                  .set({
                    claimedAt: null,
                    claimedBy: null,
                    claimExpiresAt: null,
                    status: 'dead',
                    updatedAt: now,
                  })
                  .where(eq(outboxDeliveries.outboxDeliveryId, candidate.deliveryId));
                return Option.none();
              }
              const claimId = `${claimOwner}:${yield* crypto.uuidV4()}`;
              const claimExpiresAt = addMilliseconds(now, registration.descriptor.leaseDurationMs);
              const [claimed] = yield* transaction
                .update(outboxDeliveries)
                .set({
                  attemptsCount: attemptNumber,
                  claimedAt: now,
                  claimedBy: claimId,
                  claimExpiresAt,
                  status: 'processing',
                  updatedAt: now,
                })
                .where(eq(outboxDeliveries.outboxDeliveryId, candidate.deliveryId))
                .returning({ attemptsCount: outboxDeliveries.attemptsCount });
              if (claimed === undefined) {
                return yield* new OutboxRepositoryInvariantError({
                  reason: 'Claim update returned no delivery',
                });
              }
              const [attempt] = yield* transaction
                .insert(outboxAttempts)
                .values({ outboxDeliveryId: candidate.deliveryId, startedAt: now })
                .returning({ attemptId: outboxAttempts.outboxAttemptId });
              if (attempt === undefined) {
                return yield* new OutboxRepositoryInvariantError({
                  reason: 'Attempt insert returned no row',
                });
              }
              const invocationEvidence = yield* loadClaimInvocationEvidence(
                transaction,
                candidate.actionInvocationId,
                candidate.tenantId,
              );
              // The company the event's invocation acted in, so a consumer can keep its work in that company.
              const eventEvidence =
                candidate.legalEntityId === null
                  ? invocationEvidence
                  : { ...invocationEvidence, originatorLegalEntityId: candidate.legalEntityId };
              return Option.some(
                attestNativeOutboxClaim(
                  Object.freeze({
                    announcesLiveChange: registration.descriptor.announcesLiveChange,
                    attemptId: attempt.attemptId,
                    attemptNumber: claimed.attemptsCount,
                    claimId,
                    consumerModuleKey: candidate.consumerModuleKey,
                    deliveryId: candidate.deliveryId,
                    domainEventId: candidate.domainEventId,
                    ...eventEvidence,
                    messageCreatedAt: candidate.messageCreatedAt,
                    messageId: candidate.messageId,
                    payloadJson: candidate.payloadJson,
                    producerModuleKey: candidate.producerModuleKey,
                    retryPolicy: registration.descriptor.retryPolicy,
                    tenantId: candidate.tenantId,
                    tenantSequenceNo: candidate.tenantSequenceNo,
                    topic: candidate.topic,
                    workerKey: candidate.workerKey,
                  } satisfies OutboxClaim),
                  registration,
                  admission,
                ),
              );
            }),
          )
          .pipe(
            Effect.catchDefect((defect) => (isSqlError(defect) ? Effect.fail(defect) : Effect.die(defect))),
            Effect.mapError(compositionAuthorityOrPersistenceError),
          );
      });
    },
    complete: (claim, now) =>
      executor
        .transaction(
          Effect.fn('completeEffect')(function* completeEffect(transaction: CoreTransaction) {
            const [owned] = yield* transaction
              .select({ deliveryId: outboxDeliveries.outboxDeliveryId })
              .from(outboxDeliveries)
              .where(
                and(
                  eq(outboxDeliveries.outboxDeliveryId, claim.deliveryId),
                  eq(outboxDeliveries.status, 'processing'),
                  eq(outboxDeliveries.claimedBy, claim.claimId),
                ),
              )
              .for('update');
            if (owned === undefined) {
              return yield* claimLost();
            }
            const finishedAttempts = yield* transaction
              .update(outboxAttempts)
              .set({ finishedAt: now })
              .where(and(eq(outboxAttempts.outboxAttemptId, claim.attemptId), isNull(outboxAttempts.finishedAt)))
              .returning({ attemptId: outboxAttempts.outboxAttemptId });
            if (finishedAttempts.length !== 1) {
              return yield* claimLost();
            }
            const completed = yield* transaction
              .update(outboxDeliveries)
              .set({
                claimedAt: null,
                claimedBy: null,
                claimExpiresAt: null,
                status: 'done',
                updatedAt: now,
              })
              .where(
                and(
                  eq(outboxDeliveries.outboxDeliveryId, claim.deliveryId),
                  eq(outboxDeliveries.status, 'processing'),
                  eq(outboxDeliveries.claimedBy, claim.claimId),
                ),
              )
              .returning({
                deliveryId: outboxDeliveries.outboxDeliveryId,
                // Tenant-wide: one delivery may have written in several companies.
                notified:
                  claim.announcesLiveChange === true
                    ? liveChangeNotification({
                        legalEntityId: null,
                        moduleKeys: [claim.consumerModuleKey],
                        tenantId: claim.tenantId,
                      })
                    : sql`null`,
              });
            if (completed.length !== 1) {
              return yield* claimLost();
            }
            return yield* Effect.void;
          }),
        )
        .pipe(
          Effect.catchDefect((defect) => (isSqlError(defect) ? Effect.fail(defect) : Effect.die(defect))),
          Effect.mapError(claimLostOrPersistenceError),
        ),
    fail: (claim, safeErrorMessage, now, wakeAt) =>
      executor
        .transaction(
          Effect.fn('failEffect')(function* failEffect(transaction: CoreTransaction) {
            const [owned] = yield* transaction
              .select({ deliveryId: outboxDeliveries.outboxDeliveryId })
              .from(outboxDeliveries)
              .where(
                and(
                  eq(outboxDeliveries.outboxDeliveryId, claim.deliveryId),
                  eq(outboxDeliveries.status, 'processing'),
                  eq(outboxDeliveries.claimedBy, claim.claimId),
                ),
              )
              .for('update');
            if (owned === undefined) {
              return yield* claimLost();
            }
            const finishedAttempts = yield* transaction
              .update(outboxAttempts)
              .set({
                errorMessage: sanitizeOutboxErrorMessage(safeErrorMessage),
                finishedAt: now,
              })
              .where(and(eq(outboxAttempts.outboxAttemptId, claim.attemptId), isNull(outboxAttempts.finishedAt)))
              .returning({ attemptId: outboxAttempts.outboxAttemptId });
            if (finishedAttempts.length !== 1) {
              return yield* claimLost();
            }
            const status: OutboxFailureStatus =
              wakeAt === undefined && claim.attemptNumber >= claim.retryPolicy.maxAttempts ? 'dead' : 'pending';
            const availableAt =
              wakeAt ??
              (status === 'dead' ? now : addMilliseconds(now, retryBackoffMs(claim.retryPolicy, claim.attemptNumber)));
            // A wake requested during the claim (see OutboxWake) leaves the due time after the claim instant; the
            // deferral keeps whichever is earlier so a notice that landed after the owner's last read still wins.
            const dueAt =
              wakeAt === undefined
                ? availableAt
                : sql`case when ${outboxDeliveries.availableAt} > ${outboxDeliveries.claimedAt} then least(${outboxDeliveries.availableAt}, ${availableAt.toISOString()}::timestamptz) else ${availableAt.toISOString()}::timestamptz end`;
            const settlement = {
              availableAt: dueAt,
              claimedAt: null,
              claimedBy: null,
              claimExpiresAt: null,
              status,
              updatedAt: now,
            };
            const updated = yield* (
              transaction
                .update(outboxDeliveries)
                // The completed wake stays in outbox_attempts without charging the ordinary retry budget.
                .set(wakeAt === undefined ? settlement : { ...settlement, attemptsCount: claim.attemptNumber - 1 })
                .where(
                  and(
                    eq(outboxDeliveries.outboxDeliveryId, claim.deliveryId),
                    eq(outboxDeliveries.status, 'processing'),
                    eq(outboxDeliveries.claimedBy, claim.claimId),
                  ),
                )
                .returning({ deliveryId: outboxDeliveries.outboxDeliveryId })
            );
            if (updated.length !== 1) {
              return yield* claimLost();
            }
            return status;
          }),
        )
        .pipe(
          Effect.catchDefect((defect) => (isSqlError(defect) ? Effect.fail(defect) : Effect.die(defect))),
          Effect.mapError(claimLostOrPersistenceError),
        ),
    matchUnmatched: (compositionRevision, now) =>
      hasUnmatchedMessage(executor).pipe(
        probeFailure,
        Effect.flatMap((pending) =>
          pending ? matchUnmatchedMessages(compositionRevision, now) : Effect.succeed(NO_MATCH),
        ),
      ),
    // One statement on the claim's own row: a reclaim holds that row's lock, so the later of the two sees the other's
    // claim. It takes no composition fence, because a claimed delivery finishes on its release while that one drains.
    renew: (claim, leaseDurationMs, now) =>
      executor
        .update(outboxDeliveries)
        .set({ claimExpiresAt: addMilliseconds(now, leaseDurationMs), updatedAt: now })
        .where(
          and(
            eq(outboxDeliveries.outboxDeliveryId, claim.deliveryId),
            eq(outboxDeliveries.status, 'processing'),
            eq(outboxDeliveries.claimedBy, claim.claimId),
          ),
        )
        .returning({ deliveryId: outboxDeliveries.outboxDeliveryId })
        .pipe(
          Effect.flatMap((renewed) => (renewed.length === 1 ? Effect.void : Effect.fail(claimLost()))),
          Effect.catchDefect((defect) => (isSqlError(defect) ? Effect.fail(defect) : Effect.die(defect))),
          Effect.mapError(claimLostOrPersistenceError),
        ),
  };
};
/** A claimed delivery's due time is later than its claim instant only when a wake was requested during the claim. */
const afterClaim = sql`${outboxDeliveries.claimedAt} + interval '1 millisecond'`;

export const makeOutboxWake = (executor: CoreDbExecutor): OutboxWakeService => ({
  advance: ({ consumerModuleKey, payloadEquals, producerModuleKey, tenantId, topic, wakeAt, workerKey }) =>
    executor
      .transaction(
        Effect.fn('OutboxWake.advance')(function* advanceEffect(transaction: CoreTransaction) {
          const wake = wakeAt.toISOString();
          // The payload is the owner's contract; Core only compares named top-level text members.
          const payloadMatch = sql.join(
            Object.entries(payloadEquals).map(
              ([member, value]) => sql`${outboxMessages.payloadJson} ->> ${member} = ${value}`,
            ),
            sql` and `,
          );
          const updated = yield* transaction
            .update(outboxDeliveries)
            .set({
              availableAt: sql`case
                when ${outboxDeliveries.status} = 'pending' then least(${outboxDeliveries.availableAt}, ${wake}::timestamptz)
                when ${outboxDeliveries.availableAt} > ${outboxDeliveries.claimedAt}
                  then least(${outboxDeliveries.availableAt}, greatest(${wake}::timestamptz, ${afterClaim}))
                else greatest(${wake}::timestamptz, ${afterClaim})
              end`,
            })
            .where(
              and(
                eq(outboxDeliveries.workerKey, workerKey),
                eq(outboxDeliveries.consumerModuleKey, consumerModuleKey),
                inArray(outboxDeliveries.status, ['pending', 'processing']),
                sql`${outboxDeliveries.outboxMessageId} in (
                  select ${outboxMessages.outboxMessageId} from ${outboxMessages}
                  where ${outboxMessages.tenantId} = ${tenantId}
                    and ${outboxMessages.producerModuleKey} = ${producerModuleKey}
                    and ${outboxMessages.topic} = ${topic}
                    and ${payloadMatch}
                )`,
                sql`case
                  when ${outboxDeliveries.status} = 'pending' then ${outboxDeliveries.availableAt} > ${wake}::timestamptz
                  when ${outboxDeliveries.availableAt} > ${outboxDeliveries.claimedAt}
                    then ${outboxDeliveries.availableAt} > greatest(${wake}::timestamptz, ${afterClaim})
                  else true
                end`,
              ),
            )
            .returning({ deliveryId: outboxDeliveries.outboxDeliveryId });
          return updated.length;
        }),
      )
      .pipe(
        Effect.catchDefect((defect) => (isSqlError(defect) ? Effect.fail(defect) : Effect.die(defect))),
        Effect.mapError((cause) => new PersistenceFailure({ cause, reason: 'The Outbox wake could not be recorded' })),
      ),
});

export const OutboxRepositoryLive = Layer.effect(
  OutboxRepository,
  Effect.gen(function* makeOutboxRepositoryService() {
    const database = yield* CoreDatabase;
    const crypto = yield* SecureRandom.SecureRandom;
    return makeOutboxRepository(database.executor, crypto);
  }),
);

export const OutboxWakeLive = Layer.effect(
  OutboxWake,
  Effect.gen(function* makeOutboxWakeService() {
    const database = yield* CoreDatabase;
    return makeOutboxWake(database.executor);
  }),
);
