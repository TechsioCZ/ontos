import type { ActionPostAttemptHook, ActionPostAttemptResult } from '@app/core-runtime';
import { Context, Effect, Layer, Match, Option, Ref } from 'effect';

import type { RetirePaymentTermDomainError } from '../actions/retire-payment-term.action.ts';
import type { RetirePaymentTermPayload, RetirePaymentTermResult } from '../../shared/actions/retire-payment-term.ts';
import type { PaymentTermRef } from '../../shared/resources/payment-term.ts';
import { customerPaymentTermRetirementAuthorityFromEnvironment } from './customer-payment-term-retirement.ts';

/**
 * Customer Context settlement of one Payment Term retirement attempt, after the Catalog transaction outcome is
 * known. RESERVE stays inside the Action (it is the fence and a reversible state); COMMIT is irreversible, so it
 * follows the local commit and never precedes it. RELEASE follows every rollback Core reports as definite.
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

/**
 * Customer Context deduplicates by idempotency key and answers a retry with the saved reply, so the key of an
 * operation names the reservation it acts on: a release or commit of one reservation never replays another's.
 */
const operationIdentity = (attempt: Attempt, reservationRef: string) =>
  `${attempt.actionInvocationId}:${reservationRef}`;

const commitReservation = Effect.fn('PaymentTermRetirement.commitReservation')(function* commitReservation(
  attempt: Attempt,
  record: PaymentTermRetirementSettlementRecord,
) {
  const authority = yield* customerPaymentTermRetirementAuthorityFromEnvironment(attempt.scope);
  const request = {
    effectiveAt: record.effectiveAt,
    equivalentPaymentTermRefs: record.equivalentPaymentTermRefs,
    paymentTermRef: record.paymentTermRef,
    reason: record.reason,
  };
  yield* authority
    .commitRetirement({
      ...request,
      actionInvocationId: operationIdentity(attempt, record.reservationRef),
      reservationRef: record.reservationRef,
    })
    .pipe(
      // The recorded reservation can no longer be committed (a release of this identity outran it). The Catalog
      // already retired the term, so fence it again under a recovery identity before the commit.
      Effect.catchTag('PaymentTermRetirementReservationRejected', () => {
        const recovery = { ...request, actionInvocationId: `${attempt.actionInvocationId}:recovery` };
        return authority
          .reserveRetirement(recovery)
          .pipe(Effect.flatMap(({ reservationRef }) => authority.commitRetirement({ ...recovery, reservationRef })));
      }),
    );
});

/**
 * No entry: a restart, a rolling deploy or a retry on another replica. The owner still holds the reservation the
 * first attempt took under this invocation's own key, so ask for it again (an idempotent replay) and commit it.
 * An owner that cannot answer, or a term with aliases the payload does not name, fails with the typed pending
 * error: a committed retirement is never reported settled without the owner having committed.
 */
const rederiveRecord = Effect.fn('PaymentTermRetirement.rederiveRecord')(function* rederiveRecord(attempt: Attempt) {
  const authority = yield* customerPaymentTermRetirementAuthorityFromEnvironment(attempt.scope);
  const { effectiveAt, paymentTermRef, reason } = attempt.payload;
  const { reservationRef } = yield* authority.reserveRetirement({
    actionInvocationId: attempt.actionInvocationId,
    effectiveAt,
    equivalentPaymentTermRefs: [paymentTermRef],
    paymentTermRef,
    reason,
  });
  return {
    effectiveAt,
    equivalentPaymentTermRefs: [paymentTermRef],
    paymentTermRef,
    reason,
    reservationRef,
    settled: false,
  };
});

const settleCommitted = Effect.fn('PaymentTermRetirement.settleCommitted')(function* settleCommitted(
  attempt: Attempt,
  ledger: PaymentTermRetirementSettlementLedger,
  key: string,
  entry: Option.Option<PaymentTermRetirementSettlementRecord>,
) {
  if (Option.isSome(entry) && entry.value.settled) {
    return settled;
  }
  const record = Option.isSome(entry) ? entry.value : yield* rederiveRecord(attempt);
  if (Option.isNone(entry)) {
    yield* ledger.record(key, record);
  }
  yield* commitReservation(attempt, record);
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
  // that durable state, not this answer, is the truth, and the same identity settles it on retry.
  yield* authority
    .releaseRetirement({
      actionInvocationId: operationIdentity(attempt, record.reservationRef),
      effectiveAt: record.effectiveAt,
      equivalentPaymentTermRefs: record.equivalentPaymentTermRefs,
      paymentTermRef: record.paymentTermRef,
      reason: record.reason,
      reservationRef: record.reservationRef,
    })
    .pipe(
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
 * settlement the first run could not finish is finished by the replay from the owner, not from this process.
 * `Indeterminate` and `Interrupted` do nothing: Core answers its own indeterminate failure and the same identity's
 * replay resolves the outcome.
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
      Option.isSome(entry) ? releaseAborted(attempt, ledger.value, key, entry.value) : Effect.succeed(settled),
    ),
    Match.orElse(() => Effect.succeed(settled)),
  );
});
