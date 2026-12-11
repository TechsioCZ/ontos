import type { ActionPostAttemptOutcome, ActionPostAttemptResult } from '@app/core-runtime';
import { Context, Effect, Exit, Match, Option, Ref, Schema } from 'effect';

import type { RetirePaymentTermPayload, RetirePaymentTermResult } from '../../shared/actions/retire-payment-term.ts';
import type {
  PaymentTermAffectedUseAssessment,
  PaymentTermAffectedUseDisposition,
} from '../../shared/domain/payment-term.ts';
import type {
  PaymentTermAffectedUseAssessmentRejected,
  PaymentTermRetirementReservationRejected,
} from '../../shared/domain/payment-term-errors.ts';
import {
  PaymentTermAffectedUseAssessmentUnavailable,
  PaymentTermLifecycleConflict,
  PaymentTermNotFound,
  PaymentTermRevisionConflict,
  PaymentTermRetirementReservationUnavailable,
} from '../../shared/domain/payment-term-errors.ts';
import type { PaymentTermRef } from '../../shared/resources/payment-term.ts';
import type {
  PaymentTermCatalogPersistence,
  PaymentTermCatalogPersistenceUnavailable,
} from '../persistence/payment-term-catalog-persistence.ts';

/** Customer Context's governed affected-use verdict for one retirement request. */
export interface PaymentTermAffectedUseAuthority {
  readonly verifyRetirementGovernance: (input: {
    readonly claimedAssessment: PaymentTermAffectedUseAssessment;
    readonly claimedDisposition: PaymentTermAffectedUseDisposition;
    readonly effectiveAt: RetirePaymentTermPayload['effectiveAt'];
    readonly equivalentPaymentTermRefs: readonly PaymentTermRef[];
    readonly paymentTermRef: PaymentTermRef;
  }) => Effect.Effect<
    {
      readonly assessment: PaymentTermAffectedUseAssessment;
      readonly disposition: PaymentTermAffectedUseDisposition;
    },
    PaymentTermAffectedUseAssessmentRejected | PaymentTermAffectedUseAssessmentUnavailable
  >;
}

interface RetirementReservationRequest {
  readonly actionInvocationId: string;
  readonly effectiveAt: RetirePaymentTermPayload['effectiveAt'];
  readonly equivalentPaymentTermRefs: readonly PaymentTermRef[];
  readonly paymentTermRef: PaymentTermRef;
  readonly reason: string;
}
type RetirementReservationEffect = Effect.Effect<
  { readonly reservationRef: string },
  PaymentTermRetirementReservationRejected | PaymentTermRetirementReservationUnavailable
>;

/** Customer Context's retirement barrier: RESERVE before the Payment Term write, COMMIT or RELEASE after it. */
export interface PaymentTermRetirementAuthority {
  readonly commitRetirement: (
    input: RetirementReservationRequest & { readonly reservationRef: string },
  ) => RetirementReservationEffect;
  readonly releaseRetirement: (
    input: RetirementReservationRequest & { readonly reservationRef: string },
  ) => RetirementReservationEffect;
  readonly reserveRetirement: (input: RetirementReservationRequest) => RetirementReservationEffect;
}

type RetirementPlanFailure =
  | PaymentTermAffectedUseAssessmentUnavailable
  | PaymentTermCatalogPersistenceUnavailable
  | PaymentTermLifecycleConflict
  | PaymentTermNotFound
  | PaymentTermRevisionConflict;

export type PaymentTermRetirementPreparationFailure =
  | RetirementPlanFailure
  | PaymentTermAffectedUseAssessmentRejected
  | PaymentTermRetirementReservationRejected
  | PaymentTermRetirementReservationUnavailable;

/** The Customer Context verdict the Payment Term write transaction decides with. */
export interface PreparedPaymentTermRetirement {
  readonly assessment: PaymentTermAffectedUseAssessment;
  readonly disposition: PaymentTermAffectedUseDisposition;
}

/**
 * Everything one retire attempt agreed with Customer Context before its write transaction opened.
 * `reservation` is present once Customer Context holds the reservation; it commits or releases that
 * exact reservation after the Payment Term transaction has settled.
 */
export interface PaymentTermRetirementPreparation {
  readonly actionInvocationId: string;
  readonly outcome: Exit.Exit<PreparedPaymentTermRetirement, PaymentTermRetirementPreparationFailure>;
  readonly reservation: Option.Option<{
    readonly commit: RetirementReservationEffect;
    readonly release: RetirementReservationEffect;
  }>;
}

interface PaymentTermRetirementPreparationSlot {
  readonly get: Effect.Effect<Option.Option<PaymentTermRetirementPreparation>>;
  readonly set: (preparation: PaymentTermRetirementPreparation) => Effect.Effect<void>;
}

/**
 * The preparation of the one retire request being run. The Payment Term action runtime installs a
 * fresh slot per retire request; the preflight fills it, the handler reads it inside the transaction
 * and the post-attempt hook settles it. Without a slot (a parked proposal) nothing is reserved.
 */
export class PaymentTermRetirementPreparations extends Context.Service<
  PaymentTermRetirementPreparations,
  PaymentTermRetirementPreparationSlot
>()('@app/payment-term-catalog/services/payment-term-retirement-preparation/PaymentTermRetirementPreparations') {}

/** A fresh, empty preparation slot; each executed retire request is given its own. */
export const emptyPaymentTermRetirementPreparations: Effect.Effect<PaymentTermRetirementPreparationSlot> = Ref.make(
  Option.none<PaymentTermRetirementPreparation>(),
).pipe(
  Effect.map((slot) => ({
    get: Ref.get(slot),
    set: (preparation: PaymentTermRetirementPreparation) => Ref.set(slot, Option.some(preparation)),
  })),
);

const isPersistenceId = Schema.is(Schema.String.check(Schema.isUUID()));

const notFound = (paymentTermRef: PaymentTermRef) =>
  new PaymentTermNotFound({
    code: 'payment_term_not_found',
    reason: `Payment Term ${paymentTermRef.resourceId} does not exist in the trusted scope`,
  });

/**
 * Validates a retirement against the owner's current state and inventories the canonical term with
 * every reconciled alias. Runs read-only before the transaction and again inside it.
 */
export const planPaymentTermRetirement = Effect.fn('PaymentTermRetirement.plan')(function* planRetirement(
  payload: RetirePaymentTermPayload,
  trustedTenantId: string,
  persistence: Pick<PaymentTermCatalogPersistence, 'getCurrent' | 'getHistory'>,
) {
  if (payload.paymentTermRef.tenantId !== trustedTenantId || !isPersistenceId(payload.paymentTermRef.resourceId)) {
    return yield* notFound(payload.paymentTermRef);
  }
  const currentOption = yield* persistence.getCurrent(payload.paymentTermRef.resourceId);
  if (Option.isNone(currentOption)) {
    return yield* notFound(payload.paymentTermRef);
  }
  const current = currentOption.value;
  if (payload.effectiveAt < current.lifecycle.effectiveFrom) {
    return yield* new PaymentTermLifecycleConflict({
      code: 'payment_term_lifecycle_conflict',
      reason: 'Retirement cannot become effective before the Payment Term activation',
    });
  }
  if (current.metadataRevision !== payload.expectedMetadataRevision) {
    return yield* new PaymentTermRevisionConflict({
      actualRevision: current.metadataRevision,
      code: 'payment_term_revision_conflict',
      expectedRevision: payload.expectedMetadataRevision,
      reason: 'The Payment Term changed after the retirement was prepared',
    });
  }
  const historyOption = yield* persistence.getHistory(payload.paymentTermRef.resourceId);
  if (Option.isNone(historyOption)) {
    return yield* new PaymentTermAffectedUseAssessmentUnavailable({
      code: 'payment_term_affected_use_assessment_unavailable',
      reason: 'Payment Term alias inventory is unavailable',
    });
  }
  const history = historyOption.value;
  if (history.aliases.some(({ aliasRef }) => aliasRef.resourceId === payload.paymentTermRef.resourceId)) {
    return yield* new PaymentTermLifecycleConflict({
      code: 'payment_term_lifecycle_conflict',
      reason: 'A reconciled alias cannot be retired independently of its canonical Payment Term',
    });
  }
  const equivalentPaymentTermRefs = [
    ...new Map(
      [
        payload.paymentTermRef,
        ...history.aliases.flatMap(({ aliasRef, canonicalRef }) =>
          canonicalRef.resourceId === payload.paymentTermRef.resourceId ? [aliasRef] : [],
        ),
      ].map(
        (reference) =>
          [
            `${reference.tenantId}:${reference.moduleId}:${reference.resourceType}:${reference.resourceId}`,
            reference,
          ] as const,
      ),
    ).values(),
  ];
  if (equivalentPaymentTermRefs.length > 200) {
    return yield* new PaymentTermAffectedUseAssessmentUnavailable({
      code: 'payment_term_affected_use_assessment_unavailable',
      reason: 'The Payment Term alias inventory exceeds the safe atomic retirement batch size',
    });
  }
  return { equivalentPaymentTermRefs, history };
});

/**
 * Reserves the retirement in Customer Context and verifies its affected-use governance, both before
 * the Payment Term write transaction opens: a write call to another owner from inside an open write
 * transaction waits on the tenant row that transaction holds. Never fails; the outcome is replayed by
 * the handler and the reservation is settled after the transaction.
 */
export const preparePaymentTermRetirement = Effect.fn('PaymentTermRetirement.prepare')(function* prepareRetirement(
  input: Readonly<{
    actionInvocationId: string;
    affectedUse: PaymentTermAffectedUseAuthority;
    payload: RetirePaymentTermPayload;
    plan: Effect.Effect<
      { readonly equivalentPaymentTermRefs: readonly PaymentTermRef[] },
      PaymentTermRetirementPreparationFailure
    >;
    retirement: PaymentTermRetirementAuthority;
  }>,
) {
  const { actionInvocationId, payload } = input;
  const planned = yield* Effect.exit(input.plan);
  if (Exit.isFailure(planned)) {
    const preparation: PaymentTermRetirementPreparation = {
      actionInvocationId,
      outcome: Exit.failCause(planned.cause),
      reservation: Option.none(),
    };
    return preparation;
  }
  const { equivalentPaymentTermRefs } = planned.value;
  const request: RetirementReservationRequest = {
    actionInvocationId,
    effectiveAt: payload.effectiveAt,
    equivalentPaymentTermRefs,
    paymentTermRef: payload.paymentTermRef,
    reason: payload.reason,
  };
  const reserved = yield* Effect.exit(input.retirement.reserveRetirement(request));
  if (Exit.isFailure(reserved)) {
    const preparation: PaymentTermRetirementPreparation = {
      actionInvocationId,
      outcome: Exit.failCause(reserved.cause),
      reservation: Option.none(),
    };
    return preparation;
  }
  const reservation = { ...request, reservationRef: reserved.value.reservationRef };
  const verified = yield* Effect.exit(
    input.affectedUse.verifyRetirementGovernance({
      claimedAssessment: payload.affectedUseAssessment,
      claimedDisposition: payload.affectedUseDisposition,
      effectiveAt: payload.effectiveAt,
      equivalentPaymentTermRefs,
      paymentTermRef: payload.paymentTermRef,
    }),
  );
  const preparation: PaymentTermRetirementPreparation = {
    actionInvocationId,
    outcome: verified,
    reservation: Option.some({
      commit: input.retirement.commitRetirement(reservation),
      release: input.retirement.releaseRetirement(reservation),
    }),
  };
  return preparation;
});

const notPrepared = () =>
  new PaymentTermRetirementReservationUnavailable({
    code: 'payment_term_retirement_reservation_unavailable',
    reason: 'The Payment Term retirement was not reserved before its write transaction',
  });

/** The preparation of this exact invocation, as the handler replays it inside the write transaction. */
export const readPreparedPaymentTermRetirement = (
  slot: Option.Option<PaymentTermRetirementPreparationSlot>,
  actionInvocationId: string,
): Effect.Effect<PreparedPaymentTermRetirement, PaymentTermRetirementPreparationFailure> =>
  Option.match(slot, {
    onNone: () => Effect.fail(notPrepared()),
    onSome: ({ get }) =>
      get.pipe(
        Effect.flatMap((preparation) =>
          Option.isSome(preparation) && preparation.value.actionInvocationId === actionInvocationId
            ? preparation.value.outcome
            : Effect.fail(notPrepared()),
        ),
      ),
  });

const settled: ActionPostAttemptResult<RetirePaymentTermResult> = { _tag: 'Settled' };

const logUnsettled = (
  failure: PaymentTermRetirementReservationRejected | PaymentTermRetirementReservationUnavailable,
) => Effect.logWarning('The Customer Context Payment Term retirement reservation could not be settled', failure);

/**
 * Finalizes the Customer Context reservation once the Payment Term transaction has settled: COMMIT
 * after a commit, RELEASE when nothing was committed. An unknown outcome keeps the reservation, so
 * the Customer Context barrier stays in place until the owner reconciles it.
 */
export const settlePaymentTermRetirementAttempt = Effect.fn('PaymentTermRetirement.settle')(function* settleRetirement<
  DomainError extends { readonly _tag: string },
>(
  attempt: Readonly<{
    actionInvocationId: string;
    outcome: ActionPostAttemptOutcome<RetirePaymentTermResult, DomainError>;
  }>,
) {
  const slot = yield* Effect.serviceOption(PaymentTermRetirementPreparations);
  const preparation = Option.isSome(slot) ? yield* slot.value.get : Option.none();
  if (Option.isNone(preparation) || preparation.value.actionInvocationId !== attempt.actionInvocationId) {
    return settled;
  }
  const { reservation } = preparation.value;
  if (Option.isNone(reservation)) {
    return settled;
  }
  const { commit, release } = reservation.value;
  yield* Match.value(attempt.outcome).pipe(
    Match.tagsExhaustive({
      AlreadyCommitted: () => Effect.void,
      Committed: () => commit,
      CommittedRejection: () => release,
      DefinitelyUncommitted: () => release,
      Indeterminate: () => Effect.void,
      Interrupted: () => Effect.void,
    }),
    Effect.tapError(logUnsettled),
    Effect.ignore,
  );
  return settled;
});
