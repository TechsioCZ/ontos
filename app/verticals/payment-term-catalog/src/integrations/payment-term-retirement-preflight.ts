import {
  ActionAuthorizationPreflight,
  ActionAuthorizationPreflightDatabase,
  makeActionAuthorizationPreflightPermit,
  requireModuleOperation,
  scopedRoutineInvokerFromTransaction,
} from '@app/core-runtime';
import type { ActionAuthorizationPreflightService, OperationalScope } from '@app/core-runtime';
import { sql } from 'drizzle-orm';
import { Effect, Layer, Option, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';

import { RetirePaymentTermPayloadSchema } from '../../shared/actions/retire-payment-term.ts';
import type {
  PaymentTermRetirementReservationRejected,
  PaymentTermRetirementReservationUnavailable,
} from '../../shared/domain/payment-term-errors.ts';
import { retirePaymentTermAction } from '../actions/retire-payment-term.action.ts';
import { paymentTermRetirementBasis } from '../domain/payment-term-retirement-basis.ts';
import { paymentTermCatalogPersistenceForScope } from '../persistence/payment-term-catalog-persistence.ts';
import type { PaymentTermCatalogPersistence } from '../persistence/payment-term-catalog-persistence.ts';
import {
  PaymentTermRetirementAttempts,
  pendingBecause,
  reserveFencedRetirement,
} from './customer-payment-term-retirement-settlement.ts';
import { customerPaymentTermRetirementAuthorityFromEnvironment } from './customer-payment-term-retirement.ts';

type PreflightInput = Parameters<ActionAuthorizationPreflightService['prepare']>[0];
type ReservationFailure = PaymentTermRetirementReservationRejected | PaymentTermRetirementReservationUnavailable;

/**
 * Takes a retirement's reservation before its transaction: Core runs this after its permission checks and before it
 * locks the Tenant row, which the owner's Action needs. It claims the term in the Catalog first, so a retirement in
 * progress finishes before this attempt looks at the term. It never decides the retirement: the handler repeats the
 * Catalog checks and retires only with the reservation recorded here and the claim still held.
 */
const makeRetirementPreflight = Effect.gen(function* makeRetirementPreflightService() {
  const database = yield* ActionAuthorizationPreflightDatabase;
  const attempts = yield* PaymentTermRetirementAttempts;
  const random = yield* SecureRandom.SecureRandom;
  const environment = yield* Effect.context();

  /** One short Catalog transaction under the attempt's scope, committed before the owner is called. */
  const inCatalog = <Value, Failure>(
    scope: OperationalScope,
    use: (catalog: PaymentTermCatalogPersistence) => Effect.Effect<Value, Failure>,
  ) =>
    database.transaction((transaction) =>
      transaction
        .execute(
          sql`select set_config('ontos.tenant_id', ${scope.tenantId}, true), set_config('ontos.legal_entity_id', ${scope.legalEntityId ?? ''}, true)`,
          'objects',
        )
        .pipe(
          Effect.andThen(
            paymentTermCatalogPersistenceForScope(
              scopedRoutineInvokerFromTransaction((statement) => transaction.execute(statement, 'objects'), scope),
              scope,
            ),
          ),
          Effect.flatMap(use),
        ),
    );

  const recordFailure = (scope: OperationalScope, failure: ReservationFailure) =>
    attempts.get(scope).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.void,
          onSome: (attempt) => attempts.put(scope, { ...attempt, failure: Option.some(failure) }),
        }),
      ),
    );

  const reserve = Effect.fn('PaymentTermRetirement.reserveBeforeTransaction')(function* reserveBeforeTransaction(
    source: PreflightInput,
  ) {
    const { actionInvocationId, scope } = source;
    const payload = yield* Schema.decodeUnknownEffect(Schema.toType(RetirePaymentTermPayloadSchema))(source.payload);
    const basis = inCatalog(scope, (catalog) => paymentTermRetirementBasis(payload, catalog, scope.tenantId));
    const claimed = yield* basis;
    const claimKey = `${actionInvocationId}:attempt:${yield* random.uuidV4()}`;
    yield* inCatalog(scope, (catalog) =>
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
    const claimHeld = inCatalog(scope, (catalog) => catalog.lockForRetirement(payload.paymentTermRef.resourceId)).pipe(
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
            // No transaction follows an interrupted preflight, so no hook would forget this attempt.
            Effect.onInterrupt(() => attempts.remove(source.scope)),
          ),
        ),
      );
      return Effect.succeed({ outcome: 'allowed' as const, permit: { ...permit, consume } });
    },
  } satisfies ActionAuthorizationPreflightService;
});

export const PaymentTermRetirementPreflightLive = Layer.effect(ActionAuthorizationPreflight, makeRetirementPreflight);
