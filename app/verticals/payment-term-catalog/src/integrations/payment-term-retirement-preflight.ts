import {
  ActionAuthorizationPreflight,
  makeActionAuthorizationPreflightPermit,
  requireModuleOperation,
} from '@app/core-runtime';
import type { ActionAuthorizationPreflightService, OperationalScope } from '@app/core-runtime';
import { Effect, Layer, Option, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';

import { RetirePaymentTermPayloadSchema } from '../../shared/actions/retire-payment-term.ts';
import { PaymentTermAffectedUseAssessmentUnavailable } from '../../shared/domain/payment-term-errors.ts';
import type {
  PaymentTermRetirementReservationRejected,
  PaymentTermRetirementReservationUnavailable,
} from '../../shared/domain/payment-term-errors.ts';
import { retirePaymentTermAction } from '../actions/retire-payment-term.action.ts';
import { paymentTermRetirementBasis } from '../domain/payment-term-retirement-basis.ts';
import type { PaymentTermRetirementBasis } from '../domain/payment-term-retirement-basis.ts';
import {
  PaymentTermRetirementAttempts,
  pendingBecause,
  releaseInterruptedPreflight,
  reserveFencedRetirement,
} from './customer-payment-term-retirement-settlement.ts';
import { customerPaymentTermAffectedUseAuthorityFromEnvironment } from './customer-payment-term-affected-use.ts';
import { customerPaymentTermRetirementAuthorityFromEnvironment } from './customer-payment-term-retirement.ts';

type PreflightInput = Parameters<ActionAuthorizationPreflightService['prepare']>[0];
type ReservationFailure = PaymentTermRetirementReservationRejected | PaymentTermRetirementReservationUnavailable;

/**
 * Takes a retirement's reservation and its affected-use verdict before its transaction: Core runs this after its
 * permission checks and before it locks the Tenant row, which the owner's calls need. It claims the term in the Catalog
 * first, so a retirement in progress finishes before this attempt looks at the term. It never decides the retirement:
 * the handler repeats the Catalog checks and retires only with what is recorded here and the claim still held.
 */
const makeRetirementPreflight = Effect.gen(function* makeRetirementPreflightService() {
  const attempts = yield* PaymentTermRetirementAttempts;
  const random = yield* SecureRandom.SecureRandom;
  const environment = yield* Effect.context();

  const recordFailure = (scope: OperationalScope, failure: ReservationFailure) =>
    attempts.get(scope).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.void,
          onSome: (attempt) => attempts.put(scope, { ...attempt, failure: Option.some(failure) }),
        }),
      ),
    );

  /** Asked under the reservation, so no new use of the term can appear behind the verdict. */
  const recordGovernance = Effect.fn('PaymentTermRetirement.recordGovernance')(function* recordGovernance(
    source: PreflightInput,
    payload: typeof RetirePaymentTermPayloadSchema.Type,
    equivalentPaymentTermRefs: PaymentTermRetirementBasis['equivalentPaymentTermRefs'],
  ) {
    const attempt = yield* attempts.get(source.scope);
    if (Option.isNone(attempt) || Option.isNone(attempt.value.reservation)) {
      return;
    }
    const governance = yield* requireModuleOperation('payment.term-catalog.requirement.retirement-affected-use').pipe(
      Effect.mapError((cause) =>
        Object.defineProperty(
          new PaymentTermAffectedUseAssessmentUnavailable({
            code: 'payment_term_affected_use_assessment_unavailable',
            reason: 'The Payment Term affected-use assessment requirement is unavailable',
          }),
          'cause',
          { enumerable: false, value: cause },
        ),
      ),
      Effect.andThen(customerPaymentTermAffectedUseAuthorityFromEnvironment(source.scope)),
      Effect.flatMap((authority) =>
        authority.verifyRetirementGovernance({
          claimedAssessment: payload.affectedUseAssessment,
          claimedDisposition: payload.affectedUseDisposition,
          effectiveAt: payload.effectiveAt,
          equivalentPaymentTermRefs,
          paymentTermRef: payload.paymentTermRef,
        }),
      ),
      Effect.exit,
    );
    yield* attempts.put(source.scope, { ...attempt.value, governance: Option.some(governance) });
  });

  const reserve = Effect.fn('PaymentTermRetirement.reserveBeforeTransaction')(function* reserveBeforeTransaction(
    source: PreflightInput,
  ) {
    const { actionInvocationId, scope } = source;
    const payload = yield* Schema.decodeUnknownEffect(Schema.toType(RetirePaymentTermPayloadSchema))(source.payload);
    const basis = attempts.inCatalog(scope, (catalog) => paymentTermRetirementBasis(payload, catalog, scope.tenantId));
    const claimed = yield* basis;
    const claimKey = `${actionInvocationId}:attempt:${yield* random.uuidV4()}`;
    yield* attempts.inCatalog(scope, (catalog) =>
      catalog.claimForRetirement(
        claimed.equivalentPaymentTermRefs.map(({ resourceId }) => resourceId),
        claimKey,
      ),
    );
    // Read again: a retirement the claim waited for has finished by now.
    const { current, equivalentPaymentTermRefs } = yield* basis;
    const request = {
      actionInvocationId,
      effectiveAt: payload.effectiveAt,
      equivalentPaymentTermRefs,
      paymentTermRef: payload.paymentTermRef,
      reason: payload.reason,
    };
    const claimHeld = attempts
      .inCatalog(scope, (catalog) => catalog.lockForRetirement(payload.paymentTermRef.resourceId))
      .pipe(
        Effect.mapError(pendingBecause('The Payment Term claim cannot be read')),
        Effect.map((claim) => Option.contains(claim, claimKey)),
      );
    yield* requireModuleOperation('payment.term-catalog.requirement.retirement-reservation').pipe(
      Effect.mapError(pendingBecause('The Payment Term retirement reservation requirement is unavailable')),
      Effect.andThen(customerPaymentTermRetirementAuthorityFromEnvironment(scope)),
      Effect.flatMap((authority) =>
        reserveFencedRetirement({
          attempts,
          authority,
          claimHeld,
          claimKey,
          nonce: random.uuidV4().pipe(Effect.orDie),
          request,
          scope,
          termRetired: current.lifecycle.state === 'RETIRED',
        }),
      ),
      Effect.andThen(recordGovernance(source, payload, equivalentPaymentTermRefs)),
      // The handler answers with the owner's refusal or outage; the rollback releases what may have been taken.
      Effect.catchTags({
        PaymentTermRetirementReservationRejected: (failure) => recordFailure(scope, failure),
        PaymentTermRetirementReservationUnavailable: (failure) => recordFailure(scope, failure),
      }),
    );
  });

  return {
    prepare: (source) => {
      if (source.actionKey !== retirePaymentTermAction.descriptor.actionKey || source.proposeIntent === true) {
        return Effect.succeed({ outcome: 'not_applicable' as const });
      }
      const permit = makeActionAuthorizationPreflightPermit({
        actionInvocationId: source.actionInvocationId,
        actionKey: source.actionKey,
        principalId: source.principal.principalId,
      });
      const consume = permit.consume.pipe(
        Effect.andThen(
          reserve(source).pipe(
            // The owner credential issuer is deployment-optional and travels with the layer's context.
            Effect.provideContext(environment),
            // The handler reports the same condition itself, or refuses for want of a reservation.
            Effect.ignore({
              log: 'Warn',
              message: 'A Payment Term retirement was not reserved before its transaction',
            }),
            // No transaction follows an interrupted preflight, so no hook would settle this attempt: it releases what the
            // preflight took and forgets it.
            Effect.onInterrupt(() =>
              releaseInterruptedPreflight(attempts, source.scope).pipe(
                Effect.provideContext(environment),
                Effect.ignore({
                  log: 'Warn',
                  message: 'An interrupted Payment Term retirement was not fully released',
                }),
              ),
            ),
          ),
        ),
      );
      return Effect.succeed({ outcome: 'allowed' as const, permit: { ...permit, consume } });
    },
  } satisfies ActionAuthorizationPreflightService;
});

export const PaymentTermRetirementPreflightLive = Layer.effect(ActionAuthorizationPreflight, makeRetirementPreflight);
