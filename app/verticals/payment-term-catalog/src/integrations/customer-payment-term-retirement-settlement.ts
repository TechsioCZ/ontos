import type { ActionPostAttemptHook, ActionPostAttemptResult } from '@app/core-runtime';
import { Context, Effect, Layer, Match, Option, Predicate, Ref } from 'effect';

import type { RetirePaymentTermDomainError } from '../actions/retire-payment-term.action.ts';
import type { RetirePaymentTermPayload, RetirePaymentTermResult } from '../../shared/actions/retire-payment-term.ts';
import type { PaymentTermRef } from '../../shared/resources/payment-term.ts';
import { customerPaymentTermRetirementAuthorityFromEnvironment } from './customer-payment-term-retirement.ts';

/**
 * Customer Context settlement of one Payment Term retirement attempt, after the Catalog transaction outcome is
 * known. RESERVE stays inside the Action (it is the fence and a reversible state); COMMIT is irreversible, so it
 * follows the local commit and never precedes it. RELEASE follows only a terminal business rejection: any other
 * failure leaves the reservation RESERVED, which keeps the fence and lets the same identity retry.
 */
export interface PaymentTermRetirementSettlementRecord {
  readonly effectiveAt: RetirePaymentTermPayload['effectiveAt'];
  readonly equivalentPaymentTermRefs: readonly PaymentTermRef[];
  readonly paymentTermRef: PaymentTermRef;
  readonly reason: RetirePaymentTermPayload['reason'];
  readonly reservationRef: string;
}

export interface PaymentTermRetirementSettlementLedger {
  readonly forget: (key: string) => Effect.Effect<void>;
  readonly recall: (key: string) => Effect.Effect<Option.Option<PaymentTermRetirementSettlementRecord>>;
  readonly record: (key: string, record: PaymentTermRetirementSettlementRecord) => Effect.Effect<void>;
}

/**
 * The reservation each attempt of this process took and has not settled. It caches what the owner holds and is
 * never the authority: the reservation is the durable fact, and a lost entry leaves it RESERVED.
 */
export class PaymentTermRetirementSettlements extends Context.Service<
  PaymentTermRetirementSettlements,
  PaymentTermRetirementSettlementLedger
>()(
  '@app/payment-term-catalog/integrations/customer-payment-term-retirement-settlement/PaymentTermRetirementSettlements',
) {}

const MAX_PENDING_SETTLEMENTS = 1024;

export const PaymentTermRetirementSettlementsLive = Layer.effect(
  PaymentTermRetirementSettlements,
  Effect.gen(function* makeSettlementLedger() {
    const pending = yield* Ref.make<ReadonlyMap<string, PaymentTermRetirementSettlementRecord>>(new Map());
    return {
      forget: (key) =>
        Ref.update(pending, (current) => {
          const next = new Map(current);
          next.delete(key);
          return next;
        }),
      recall: (key) => Ref.get(pending).pipe(Effect.map((current) => Option.fromUndefinedOr(current.get(key)))),
      record: (key, record) =>
        Ref.update(pending, (current) => {
          const next = new Map(current);
          next.delete(key);
          next.set(key, record);
          const [oldest] = next.keys();
          if (next.size > MAX_PENDING_SETTLEMENTS && oldest !== undefined) {
            next.delete(oldest);
          }
          return next;
        }),
    } satisfies PaymentTermRetirementSettlementLedger;
  }),
);

export const paymentTermRetirementSettlementKey = (tenantId: string, actionInvocationId: string) =>
  `${tenantId}:${actionInvocationId}`;

const settled = { _tag: 'Settled' } as const satisfies ActionPostAttemptResult<RetirePaymentTermResult>;

const isTerminalRejection = (rejection: RetirePaymentTermDomainError | undefined): boolean =>
  rejection !== undefined &&
  (Predicate.isTagged(rejection, 'PaymentTermInUse') ||
    Predicate.isTagged(rejection, 'PaymentTermLifecycleConflict') ||
    Predicate.isTagged(rejection, 'PaymentTermNotFound') ||
    Predicate.isTagged(rejection, 'PaymentTermRevisionConflict') ||
    Predicate.isTagged(rejection, 'PaymentTermAffectedUseAssessmentRejected'));

type Attempt = Parameters<
  ActionPostAttemptHook<RetirePaymentTermPayload, RetirePaymentTermResult, RetirePaymentTermDomainError>
>[0];

const settleCommitted = Effect.fn('PaymentTermRetirement.settleCommitted')(function* settleCommitted(
  attempt: Attempt,
  ledger: PaymentTermRetirementSettlementLedger,
  key: string,
  record: PaymentTermRetirementSettlementRecord,
) {
  const authority = yield* customerPaymentTermRetirementAuthorityFromEnvironment(attempt.scope);
  const request = {
    actionInvocationId: attempt.actionInvocationId,
    effectiveAt: record.effectiveAt,
    equivalentPaymentTermRefs: record.equivalentPaymentTermRefs,
    paymentTermRef: record.paymentTermRef,
    reason: record.reason,
  };
  yield* authority.commitRetirement({ ...request, reservationRef: record.reservationRef }).pipe(
    // The recorded reservation can no longer be committed: an earlier terminal abort of this identity released it
    // before the identity passed. The Catalog already retired the term, so fence it again under a recovery identity.
    Effect.catchTag('PaymentTermRetirementReservationRejected', () => {
      const recovery = { ...request, actionInvocationId: `${attempt.actionInvocationId}:recovery` };
      return authority
        .reserveRetirement(recovery)
        .pipe(Effect.flatMap(({ reservationRef }) => authority.commitRetirement({ ...recovery, reservationRef })));
    }),
  );
  yield* ledger.forget(key);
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
      actionInvocationId: attempt.actionInvocationId,
      effectiveAt: record.effectiveAt,
      equivalentPaymentTermRefs: record.equivalentPaymentTermRefs,
      paymentTermRef: record.paymentTermRef,
      reason: record.reason,
      reservationRef: record.reservationRef,
    })
    .pipe(
      Effect.andThen(ledger.forget(key)),
      Effect.catchTags({
        PaymentTermRetirementReservationRejected: () => Effect.void,
        PaymentTermRetirementReservationUnavailable: () => Effect.void,
      }),
    );
  return settled;
});

/** Core supplies the attempt; the hook only reads the reservation this process recorded for its invocation. */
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
  const record = yield* ledger.value.recall(key);
  if (Option.isNone(record)) {
    return settled;
  }
  return yield* Match.value(attempt.outcome).pipe(
    Match.tag('Committed', 'AlreadyCommitted', () => settleCommitted(attempt, ledger.value, key, record.value)),
    Match.tag('DefinitelyUncommitted', ({ rejection }) =>
      isTerminalRejection(rejection)
        ? releaseAborted(attempt, ledger.value, key, record.value)
        : Effect.succeed(settled),
    ),
    Match.orElse(() => Effect.succeed(settled)),
  );
});
