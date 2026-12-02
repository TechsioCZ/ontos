import type { ActionPostAttemptHook, ActionPostAttemptResult, OperationalScope } from '@app/core-runtime';
import { Context, Effect, Layer, Match, Option, Predicate, Ref } from 'effect';
import { SecureRandom } from 'effect/crypto';

import type {
  RetirePaymentTermDomainError,
  PaymentTermRetirementAuthority,
} from '../actions/retire-payment-term.action.ts';
import type { RetirePaymentTermPayload, RetirePaymentTermResult } from '../../shared/actions/retire-payment-term.ts';
import type { PaymentTermRef } from '../../shared/resources/payment-term.ts';
import { PaymentTermRetirementReservationUnavailable } from '../../shared/domain/payment-term-errors.ts';
import type { PaymentTermRetirementReservationRejected } from '../../shared/domain/payment-term-errors.ts';
import { customerPaymentTermRetirementAuthorityFromEnvironment } from './customer-payment-term-retirement.ts';

/**
 * Customer Context settlement of one Payment Term retirement attempt, after the Catalog transaction outcome is
 * known. RESERVE stays inside the Action (it is the fence and a reversible state) under a key unique to the attempt,
 * so the reservation it returns is new and live, never a saved reply of an earlier release; COMMIT is irreversible,
 * so it follows the local commit and never precedes it. RELEASE follows every rollback Core reports as definite.
 * Without an owner lookup of a reservation's state this process cannot prove a reservation it did not just create
 * is its own, so it refuses instead of carrying on unfenced.
 */
export interface PaymentTermRetirementSettlementRecord {
  /** The attempt rolled back and its release did not complete: any later attempt on the term clears it first. */
  readonly aborted: boolean;
  /** The owner key of this attempt's RESERVE, recorded before the call so a lost reply can be found again. */
  readonly attemptId: string;
  /** The scope Core resolved for this attempt: only the hook of the same attempt may settle the entry. */
  readonly attemptScope: OperationalScope;
  readonly effectiveAt: RetirePaymentTermPayload['effectiveAt'];
  readonly equivalentPaymentTermRefs: readonly PaymentTermRef[];
  readonly invocationId: string;
  readonly paymentTermRef: PaymentTermRef;
  readonly reason: RetirePaymentTermPayload['reason'];
  /** None until the owner's reply is known. */
  readonly reservationRef: Option.Option<string>;
  /** The owner committed this reservation: a replay of the invocation needs no further owner call. */
  readonly settled: boolean;
}

export interface PaymentTermRetirementSettlementLedger {
  /** Marks the entry the caller recorded as aborted but not released; a newer entry is left alone. */
  readonly abort: (key: string, record: PaymentTermRetirementSettlementRecord) => Effect.Effect<void>;
  /**
   * Makes room for a new reservation: only settled entries (a cache of finished work) are ever evicted. It fails
   * closed (`false`) when every entry is unsettled, so a reservation is refused before it is taken and nothing is
   * dropped.
   */
  readonly admit: (key: string) => Effect.Effect<boolean>;
  /** Deletes only the entry the caller itself recorded: a same-key retry that re-recorded keeps its own. */
  readonly forget: (key: string, record: PaymentTermRetirementSettlementRecord) => Effect.Effect<void>;
  readonly recall: (key: string) => Effect.Effect<Option.Option<PaymentTermRetirementSettlementRecord>>;
  readonly record: (key: string, record: PaymentTermRetirementSettlementRecord) => Effect.Effect<void>;
  /**
   * What an attempt on these terms must clear before it reserves: the unsettled entry of its own invocation and
   * every entry of the tenant that aborted without releasing.
   */
  readonly releasable: (
    tenantId: string,
    ownKey: string,
    resourceIds: readonly string[],
  ) => Effect.Effect<readonly (readonly [string, PaymentTermRetirementSettlementRecord])[]>;
  /** Marks the entry the caller recorded as settled; a newer entry of a retry is left alone. */
  readonly settle: (key: string, record: PaymentTermRetirementSettlementRecord) => Effect.Effect<void>;
}

/**
 * The reservation each attempt of this process took and has not settled. It caches what the owner holds and is
 * never the authority: the reservation is the durable fact. An entry leaves only when its settlement completes;
 * the bound refuses new retirements instead of evicting an unsettled one. A settled entry is a cache of finished
 * work and is evicted at the bound: a replay of an old completed retirement then answers as pending.
 */
export class PaymentTermRetirementSettlements extends Context.Service<
  PaymentTermRetirementSettlements,
  PaymentTermRetirementSettlementLedger
>()(
  '@app/payment-term-catalog/integrations/customer-payment-term-retirement-settlement/PaymentTermRetirementSettlements',
) {}

const coversAny = (entry: PaymentTermRetirementSettlementRecord, resourceIds: ReadonlySet<string>) =>
  entry.equivalentPaymentTermRefs.some(({ resourceId }) => resourceIds.has(resourceId));

const MAX_PENDING_SETTLEMENTS = 1024;

export const makePaymentTermRetirementSettlementLedger = Effect.fn('PaymentTermRetirement.makeSettlementLedger')(
  function* makeSettlementLedger(limit: number) {
    const pending = yield* Ref.make<ReadonlyMap<string, PaymentTermRetirementSettlementRecord>>(new Map());
    const replaceIfCurrent = (
      key: string,
      record: PaymentTermRetirementSettlementRecord,
      next: PaymentTermRetirementSettlementRecord,
    ) => Ref.update(pending, (current) => (current.get(key) === record ? new Map(current).set(key, next) : current));
    return {
      abort: (key, record) => replaceIfCurrent(key, record, { ...record, aborted: true }),
      admit: (key) =>
        Ref.modify(pending, (current) => {
          if (current.size < limit || current.has(key)) {
            return [true, current] as const;
          }
          const next = new Map(current);
          for (const [candidate, entry] of current) {
            if (entry.settled && next.size >= limit) {
              next.delete(candidate);
            }
          }
          return [next.size < limit, next] as const;
        }),
      forget: (key, record) =>
        Ref.update(pending, (current) => {
          if (current.get(key) !== record) {
            return current;
          }
          const next = new Map(current);
          next.delete(key);
          return next;
        }),
      recall: (key) => Ref.get(pending).pipe(Effect.map((current) => Option.fromUndefinedOr(current.get(key)))),
      record: (key, record) => Ref.update(pending, (current) => new Map(current).set(key, record)),
      releasable: (tenantId, ownKey, resourceIds) => {
        const wanted = new Set(resourceIds);
        return Ref.get(pending).pipe(
          Effect.map((current) =>
            [...current].filter(
              ([key, entry]) =>
                key.startsWith(`${tenantId}:`) &&
                !entry.settled &&
                (key === ownKey || entry.aborted) &&
                coversAny(entry, wanted),
            ),
          ),
        );
      },
      settle: (key, record) => replaceIfCurrent(key, record, { ...record, settled: true }),
    } satisfies PaymentTermRetirementSettlementLedger;
  },
);

export const PaymentTermRetirementSettlementsLive = Layer.effect(
  PaymentTermRetirementSettlements,
  makePaymentTermRetirementSettlementLedger(MAX_PENDING_SETTLEMENTS),
);

export const paymentTermRetirementSettlementKey = (tenantId: string, actionInvocationId: string) =>
  `${tenantId}:${actionInvocationId}`;

const settled = { _tag: 'Settled' } as const satisfies ActionPostAttemptResult<RetirePaymentTermResult>;

type Attempt = Parameters<
  ActionPostAttemptHook<RetirePaymentTermPayload, RetirePaymentTermResult, RetirePaymentTermDomainError>
>[0];

const pending = (reason: string) =>
  new PaymentTermRetirementReservationUnavailable({
    code: 'payment_term_retirement_reservation_unavailable',
    reason,
  });

/**
 * Customer Context deduplicates by idempotency key and answers a retry with the saved reply, so the key of an
 * operation names the reservation it acts on: a release or commit of one reservation never replays another's.
 */
const operationIdentity = (invocationId: string, reservationRef: string) => `${invocationId}:${reservationRef}`;

/** A bounded retry for a transient owner failure: an operation here is idempotent under its key. */
const retryTransient = <Value>(
  operation: Effect.Effect<
    Value,
    PaymentTermRetirementReservationRejected | PaymentTermRetirementReservationUnavailable
  >,
) =>
  operation.pipe(
    Effect.retry({
      times: 2,
      while: (error) => Predicate.isTagged(error, 'PaymentTermRetirementReservationUnavailable'),
    }),
  );

/**
 * The reservation an entry holds. An entry recorded before the owner's reply has no reference yet: asking again
 * under the attempt's own key replays the reservation the owner created, or creates it now (which is then released).
 * A refusal means the owner never created one.
 */
const heldReference = Effect.fn('PaymentTermRetirement.heldReference')(function* heldReference(
  authority: PaymentTermRetirementAuthority,
  record: PaymentTermRetirementSettlementRecord,
) {
  if (Option.isSome(record.reservationRef)) {
    return record.reservationRef;
  }
  return yield* authority
    .reserveRetirement({
      actionInvocationId: record.attemptId,
      effectiveAt: record.effectiveAt,
      equivalentPaymentTermRefs: record.equivalentPaymentTermRefs,
      paymentTermRef: record.paymentTermRef,
      reason: record.reason,
    })
    .pipe(
      retryTransient,
      Effect.map(({ reservationRef }) => Option.some(reservationRef)),
      Effect.catchTag('PaymentTermRetirementReservationRejected', () => Effect.succeed(Option.none<string>())),
    );
});

/** Releases what an entry holds. Fails closed with the typed error when the owner cannot confirm the release. */
const releaseEntry = Effect.fn('PaymentTermRetirement.releaseEntry')(function* releaseEntry(
  authority: PaymentTermRetirementAuthority,
  record: PaymentTermRetirementSettlementRecord,
) {
  const reservationRef = yield* heldReference(authority, record);
  if (Option.isNone(reservationRef)) {
    return;
  }
  yield* authority
    .releaseRetirement({
      actionInvocationId: operationIdentity(record.invocationId, reservationRef.value),
      effectiveAt: record.effectiveAt,
      equivalentPaymentTermRefs: record.equivalentPaymentTermRefs,
      paymentTermRef: record.paymentTermRef,
      reason: record.reason,
      reservationRef: reservationRef.value,
    })
    .pipe(
      retryTransient,
      Effect.catchTag('PaymentTermRetirementReservationRejected', () =>
        Effect.fail(pending('The owner refused to release an earlier reservation of this retirement')),
      ),
    );
});

/**
 * RESERVE for one attempt. The key is generated here, never taken from the caller, and used once, so the owner
 * creates a new reservation or refuses: a refusal means a live reservation exists that this process cannot prove is
 * its own, and the attempt stops before any assessment. Before reserving it clears what its own ledger knows it left
 * on these terms: its own invocation's unsettled entry and every aborted-but-unreleased entry of the tenant. The
 * entry is recorded before the call, holding the key, so a reply that is lost or an interruption after the owner
 * answered still leaves a way to find and release the reservation. A lost reply is retried once under the same key.
 */
export const reserveFencedRetirement = Effect.fn('PaymentTermRetirement.reserveFenced')(function* reserveFenced(
  scope: OperationalScope,
  authority: PaymentTermRetirementAuthority,
  input: Parameters<PaymentTermRetirementAuthority['reserveRetirement']>[0],
) {
  const ledger = yield* Effect.serviceOption(PaymentTermRetirementSettlements);
  const random = yield* Effect.serviceOption(SecureRandom.SecureRandom);
  if (Option.isNone(ledger) || Option.isNone(random)) {
    return yield* pending('The Payment Term retirement settlement is unavailable');
  }
  const key = paymentTermRetirementSettlementKey(scope.tenantId, input.actionInvocationId);
  if (!(yield* ledger.value.admit(key))) {
    return yield* pending('The Payment Term retirement settlement is unavailable');
  }
  const resourceIds = input.equivalentPaymentTermRefs.map(({ resourceId }) => resourceId);
  yield* Effect.forEach(
    yield* ledger.value.releasable(scope.tenantId, key, resourceIds),
    // The owner holds a reservation under the scope that made it: another company's attempt cannot release it.
    ([earlierKey, earlier]) =>
      (earlier.attemptScope === scope
        ? Effect.succeed(authority)
        : customerPaymentTermRetirementAuthorityFromEnvironment(earlier.attemptScope)
      ).pipe(
        Effect.flatMap((owner) => releaseEntry(owner, earlier)),
        Effect.andThen(ledger.value.forget(earlierKey, earlier)),
      ),
    { concurrency: 1, discard: true },
  ).pipe(
    Effect.catchTag('PaymentTermRetirementReservationUnavailable', () =>
      Effect.fail(pending('An earlier reservation on this Payment Term could not be released')),
    ),
  );
  const attemptId = `${input.actionInvocationId}:attempt:${yield* random.value.uuidV4()}`;
  const intent: PaymentTermRetirementSettlementRecord = {
    aborted: false,
    attemptId,
    attemptScope: scope,
    effectiveAt: input.effectiveAt,
    equivalentPaymentTermRefs: input.equivalentPaymentTermRefs,
    invocationId: input.actionInvocationId,
    paymentTermRef: input.paymentTermRef,
    reason: input.reason,
    reservationRef: Option.none(),
    settled: false,
  };
  yield* ledger.value.record(key, intent);
  const reserved = yield* authority.reserveRetirement({ ...input, actionInvocationId: attemptId }).pipe(
    retryTransient,
    Effect.catchTag('PaymentTermRetirementReservationRejected', () =>
      // The owner refused, so it created nothing: there is nothing to find again.
      ledger.value
        .forget(key, intent)
        .pipe(
          Effect.andThen(
            Effect.fail(pending('The Payment Term is reserved by another retirement or an earlier attempt')),
          ),
        ),
    ),
  );
  yield* ledger.value.record(key, { ...intent, reservationRef: Option.some(reserved.reservationRef) });
  return reserved;
});

/** The entry of this very attempt: a later attempt of the same invocation replaces it, and then owns it. */
const ownEntry = (attempt: Attempt, entry: Option.Option<PaymentTermRetirementSettlementRecord>) =>
  entry.pipe(Option.filter((record) => record.attemptScope === attempt.scope));

const settleCommitted = Effect.fn('PaymentTermRetirement.settleCommitted')(function* settleCommitted(
  attempt: Attempt,
  ledger: PaymentTermRetirementSettlementLedger,
  key: string,
  entry: Option.Option<PaymentTermRetirementSettlementRecord>,
) {
  // Without an entry nothing says which reservation, if any, this committed retirement holds: a restart, a rolling
  // deploy, an eviction or a retry on another replica. That is pending work, never settled and never a rejection.
  if (Option.isNone(entry)) {
    return yield* pending('The owner reservation of this committed retirement cannot be confirmed by this process');
  }
  const record = entry.value;
  if (record.settled) {
    return settled;
  }
  const authority = yield* customerPaymentTermRetirementAuthorityFromEnvironment(attempt.scope);
  const reservationRef = yield* heldReference(authority, record);
  if (Option.isNone(reservationRef)) {
    return yield* pending('The owner reservation of this committed retirement cannot be confirmed by this process');
  }
  yield* authority
    .commitRetirement({
      actionInvocationId: operationIdentity(attempt.actionInvocationId, reservationRef.value),
      effectiveAt: record.effectiveAt,
      equivalentPaymentTermRefs: record.equivalentPaymentTermRefs,
      paymentTermRef: record.paymentTermRef,
      reason: record.reason,
      reservationRef: reservationRef.value,
    })
    .pipe(
      Effect.catchTag('PaymentTermRetirementReservationRejected', () =>
        Effect.fail(pending('The owner refused to commit the reservation of this committed retirement')),
      ),
    );
  yield* ledger.settle(key, record);
  return settled;
});

const releaseAborted = Effect.fn('PaymentTermRetirement.releaseAborted')(function* releaseAborted(
  attempt: Attempt,
  ledger: PaymentTermRetirementSettlementLedger,
  key: string,
  record: PaymentTermRetirementSettlementRecord,
) {
  const authority = yield* customerPaymentTermRetirementAuthorityFromEnvironment(attempt.scope);
  // The caller keeps the Catalog's own rejection. A release that outlasts its retries leaves the owner RESERVED and
  // the entry marked aborted: the next attempt on the term, whatever its key, releases it before it reserves.
  yield* releaseEntry(authority, record).pipe(
    Effect.andThen(ledger.forget(key, record)),
    Effect.catchTag('PaymentTermRetirementReservationUnavailable', () => ledger.abort(key, record)),
  );
  return settled;
});

/**
 * Core supplies the attempt and runs this once per attempt and once more on a same-key replay, never again, so a
 * settlement the first run could not finish is finished by the replay from this process's ledger. A rollback or a
 * commit is settled only through the entry of the same attempt, so a late hook never acts on a newer attempt's
 * reservation. `Indeterminate` and `Interrupted` do nothing, because the Catalog's outcome is not known: the same
 * invocation's next attempt clears the entry.
 */
export const settlePaymentTermRetirementAttempt: ActionPostAttemptHook<
  RetirePaymentTermPayload,
  RetirePaymentTermResult,
  RetirePaymentTermDomainError
> = Effect.fn('PaymentTermRetirement.settleAttempt')(function* settleAttempt(attempt) {
  const ledger = yield* Effect.serviceOption(PaymentTermRetirementSettlements);
  if (Option.isNone(ledger)) {
    return settled;
  }
  const key = paymentTermRetirementSettlementKey(attempt.scope.tenantId, attempt.actionInvocationId);
  const entry = yield* ledger.value.recall(key);
  return yield* Match.value(attempt.outcome).pipe(
    Match.tag('Committed', () => settleCommitted(attempt, ledger.value, key, ownEntry(attempt, entry))),
    // A replay settles the invocation's own committed attempt, whose scope is not this request's.
    Match.tag('AlreadyCommitted', () => settleCommitted(attempt, ledger.value, key, entry)),
    // Core knows the transaction rolled back: nothing it reserved is needed, so release it whatever the reason.
    Match.tag('DefinitelyUncommitted', () => {
      const own = ownEntry(attempt, entry);
      return Option.isSome(own) && !own.value.settled
        ? releaseAborted(attempt, ledger.value, key, own.value)
        : Effect.succeed(settled);
    }),
    Match.orElse(() => Effect.succeed(settled)),
  );
});
