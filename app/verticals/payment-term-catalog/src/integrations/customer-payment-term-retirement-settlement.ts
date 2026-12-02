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
  readonly effectiveAt: RetirePaymentTermPayload['effectiveAt'];
  readonly equivalentPaymentTermRefs: readonly PaymentTermRef[];
  readonly paymentTermRef: PaymentTermRef;
  readonly reason: RetirePaymentTermPayload['reason'];
  readonly reservationRef: string;
  /** The owner committed this reservation: a replay of the invocation needs no further owner call. */
  readonly settled: boolean;
}

export interface PaymentTermRetirementSettlementLedger {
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
  /** Marks the entry the caller recorded as settled; a newer entry of a retry is left alone. */
  readonly settle: (key: string, record: PaymentTermRetirementSettlementRecord) => Effect.Effect<void>;
}

/**
 * The reservation each attempt of this process took and has not settled. It caches what the owner holds and is
 * never the authority: the reservation is the durable fact. An entry leaves only when its settlement completes;
 * the bound refuses new retirements instead of evicting one, so an unsettled entry is never lost silently.
 */
export class PaymentTermRetirementSettlements extends Context.Service<
  PaymentTermRetirementSettlements,
  PaymentTermRetirementSettlementLedger
>()(
  '@app/payment-term-catalog/integrations/customer-payment-term-retirement-settlement/PaymentTermRetirementSettlements',
) {}

const MAX_PENDING_SETTLEMENTS = 1024;

export const makePaymentTermRetirementSettlementLedger = Effect.fn('PaymentTermRetirement.makeSettlementLedger')(
  function* makeSettlementLedger(limit: number) {
    const pending = yield* Ref.make<ReadonlyMap<string, PaymentTermRetirementSettlementRecord>>(new Map());
    return {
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
      settle: (key, record) =>
        Ref.update(pending, (current) =>
          current.get(key) === record ? new Map(current).set(key, { ...record, settled: true }) : current,
        ),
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
const isUnavailable = (error: { readonly _tag: string }) =>
  Predicate.isTagged(error, 'PaymentTermRetirementReservationUnavailable');

/**
 * Customer Context deduplicates by idempotency key and answers a retry with the saved reply, so the key of an
 * operation names the reservation it acts on: a release or commit of one reservation never replays another's.
 */
const operationIdentity = (invocationId: string, reservationRef: string) => `${invocationId}:${reservationRef}`;

const releaseRecord = Effect.fn('PaymentTermRetirement.releaseRecord')(function* releaseRecord(
  authority: PaymentTermRetirementAuthority,
  invocationId: string,
  record: PaymentTermRetirementSettlementRecord,
) {
  return yield* authority.releaseRetirement({
    actionInvocationId: operationIdentity(invocationId, record.reservationRef),
    effectiveAt: record.effectiveAt,
    equivalentPaymentTermRefs: record.equivalentPaymentTermRefs,
    paymentTermRef: record.paymentTermRef,
    reason: record.reason,
    reservationRef: record.reservationRef,
  });
});

/**
 * RESERVE for one attempt. The key is generated here, never taken from the caller, and used once, so the owner
 * creates a new reservation or refuses: a refusal means a live reservation exists that this process cannot prove is
 * its own, and the attempt stops before any assessment. The only live reservation this process may clear is the one
 * its own ledger recorded for this invocation, released first. A lost RESERVE reply is retried once under the same
 * key, which replays the reservation the owner created. The entry is recorded as soon as the owner answers.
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
  const earlier = yield* ledger.value.recall(key);
  if (Option.isSome(earlier) && !earlier.value.settled) {
    yield* releaseRecord(authority, input.actionInvocationId, earlier.value).pipe(
      Effect.catchTag('PaymentTermRetirementReservationRejected', () =>
        Effect.fail(pending('An earlier reservation of this retirement could not be released')),
      ),
    );
    yield* ledger.value.forget(key, earlier.value);
  }
  const attempt = yield* random.value.uuidV4();
  const reserved = yield* authority
    .reserveRetirement({ ...input, actionInvocationId: `${input.actionInvocationId}:attempt:${attempt}` })
    .pipe(
      Effect.retry({ times: 1, while: isUnavailable }),
      Effect.catchTag('PaymentTermRetirementReservationRejected', () =>
        Effect.fail(pending('The Payment Term is reserved by another retirement or an earlier attempt')),
      ),
    );
  yield* ledger.value.record(key, {
    effectiveAt: input.effectiveAt,
    equivalentPaymentTermRefs: input.equivalentPaymentTermRefs,
    paymentTermRef: input.paymentTermRef,
    reason: input.reason,
    reservationRef: reserved.reservationRef,
    settled: false,
  });
  return reserved;
});

const settleCommitted = Effect.fn('PaymentTermRetirement.settleCommitted')(function* settleCommitted(
  attempt: Attempt,
  ledger: PaymentTermRetirementSettlementLedger,
  key: string,
  entry: Option.Option<PaymentTermRetirementSettlementRecord>,
) {
  // Without an entry nothing says which reservation, if any, this committed retirement holds: a restart, a rolling
  // deploy or a retry on another replica. That is pending work, never settled and never a rejection of a commit.
  if (Option.isNone(entry)) {
    return yield* pending('The owner reservation of this committed retirement cannot be confirmed by this process');
  }
  const record = entry.value;
  if (record.settled) {
    return settled;
  }
  const authority = yield* customerPaymentTermRetirementAuthorityFromEnvironment(attempt.scope);
  yield* authority
    .commitRetirement({
      actionInvocationId: operationIdentity(attempt.actionInvocationId, record.reservationRef),
      effectiveAt: record.effectiveAt,
      equivalentPaymentTermRefs: record.equivalentPaymentTermRefs,
      paymentTermRef: record.paymentTermRef,
      reason: record.reason,
      reservationRef: record.reservationRef,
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
  // The caller keeps the Catalog's own rejection. A release that does not complete leaves the owner RESERVED:
  // that durable state, not this answer, is the truth, and the same identity clears it on its next attempt.
  yield* releaseRecord(authority, attempt.actionInvocationId, record).pipe(
    Effect.andThen(ledger.forget(key, record)),
    Effect.catchTags({
      PaymentTermRetirementReservationRejected: () => Effect.void,
      PaymentTermRetirementReservationUnavailable: () => Effect.void,
    }),
  );
  return settled;
});

/**
 * Core supplies the attempt and runs this once per attempt and once more on a same-key replay, never again, so a
 * settlement the first run could not finish is finished by the replay from this process's ledger. `Indeterminate`
 * and `Interrupted` do nothing: Core answers its own indeterminate failure and the same identity's replay resolves
 * the outcome.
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
    Match.tag('Committed', 'AlreadyCommitted', () => settleCommitted(attempt, ledger.value, key, entry)),
    // Core knows the transaction rolled back: nothing it reserved is needed, so release it whatever the reason.
    Match.tag('DefinitelyUncommitted', () =>
      Option.isSome(entry) && !entry.value.settled
        ? releaseAborted(attempt, ledger.value, key, entry.value)
        : Effect.succeed(settled),
    ),
    Match.orElse(() => Effect.succeed(settled)),
  );
});
