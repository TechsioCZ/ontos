import type { ActionAuthorizationPreflightInput } from '@app/core-runtime';
import {
  ActionAuthorizationPreflight,
  ActionAuthorizationPreflightDatabase,
  makeActionAuthorizationPreflightPermit,
  requireModuleOperation,
} from '@app/core-runtime';
import { Effect, Layer, Option, Schema } from 'effect';

import { RetirePaymentTermPayloadSchema } from '../../shared/actions/retire-payment-term.ts';
import type { RetirePaymentTermPayload } from '../../shared/actions/retire-payment-term.ts';
import {
  PaymentTermAffectedUseAssessmentUnavailable,
  PaymentTermLifecycleConflict,
  PaymentTermNotFound,
  PaymentTermRevisionConflict,
  PaymentTermRetirementReservationUnavailable,
} from '../../shared/domain/payment-term-errors.ts';
import { retirePaymentTermAction } from '../actions/retire-payment-term.action.ts';
import { customerPaymentTermAffectedUseAuthorityFromEnvironment } from '../integrations/customer-payment-term-affected-use.ts';
import { customerPaymentTermRetirementAuthorityFromEnvironment } from '../integrations/customer-payment-term-retirement.ts';
import {
  PaymentTermCatalogPersistenceUnavailable,
  paymentTermCatalogPersistenceForScope,
} from '../persistence/payment-term-catalog-persistence.ts';
import {
  PaymentTermRetirementPreparations,
  planPaymentTermRetirement,
  preparePaymentTermRetirement,
} from './payment-term-retirement-preparation.ts';

const retireActionKey = retirePaymentTermAction.descriptor.actionKey;
const isRetirePayload = Schema.is(RetirePaymentTermPayloadSchema);
const isProposalTransport = Schema.is(Schema.Struct({ intent: Schema.Literal('propose') }));
const isPlanFailure = Schema.is(
  Schema.Union([
    PaymentTermAffectedUseAssessmentUnavailable,
    PaymentTermCatalogPersistenceUnavailable,
    PaymentTermLifecycleConflict,
    PaymentTermNotFound,
    PaymentTermRevisionConflict,
  ]),
);

const readUnavailable = (cause: unknown) =>
  Object.defineProperty(
    new PaymentTermCatalogPersistenceUnavailable({
      code: 'payment_term_catalog_persistence_unavailable',
      reason: 'The Payment Term could not be read before its retirement was reserved',
    }),
    'cause',
    { enumerable: false, value: cause },
  );

const withCause = <Failure extends object>(failure: Failure, cause: unknown): Failure =>
  Object.defineProperty(failure, 'cause', { enumerable: false, value: cause });

/** Both Customer Context calls run only while Core's execution lease admits their declared requirement. */
const requireOperation = <Failure extends object>(requirementKey: string, unavailable: () => Failure) =>
  requireModuleOperation(requirementKey).pipe(Effect.mapError((cause) => withCause(unavailable(), cause)));

/** A read failure that is not a validation outcome means the owner state could not be read. */
const asPlanFailure = <Failure extends { readonly _tag: string }>(failure: Failure) =>
  isPlanFailure(failure) ? failure : readUnavailable(failure);

/**
 * Runs the Customer Context half of a retirement after Core admitted the request and before the
 * Payment Term write transaction opens. It grants nothing: the permit only carries the preparation.
 * A request without a preparation slot (a parked proposal) reserves nothing.
 */
export const PaymentTermRetirementPreflightLive = Layer.effect(
  ActionAuthorizationPreflight,
  Effect.gen(function* paymentTermRetirementPreflight() {
    const database = yield* ActionAuthorizationPreflightDatabase;
    const prepareRetirement = Effect.fn('PaymentTermRetirementPreflight.prepareRetirement')(function* prepareRetirement(
      source: ActionAuthorizationPreflightInput,
      payload: RetirePaymentTermPayload,
    ) {
      const slot = yield* Effect.serviceOption(PaymentTermRetirementPreparations);
      if (Option.isNone(slot)) {
        return;
      }
      const plan = database
        .read(source.scope, paymentTermCatalogPersistenceForScope, (persistence) =>
          planPaymentTermRetirement(payload, source.scope.tenantId, persistence),
        )
        .pipe(Effect.mapError(asPlanFailure));
      const [affectedUse, retirement] = yield* Effect.all(
        [
          customerPaymentTermAffectedUseAuthorityFromEnvironment(source.scope),
          customerPaymentTermRetirementAuthorityFromEnvironment(source.scope),
        ],
        { concurrency: 2 },
      );
      const preparation = yield* preparePaymentTermRetirement({
        actionInvocationId: source.actionInvocationId,
        affectedUse: {
          verifyRetirementGovernance: (input) =>
            requireOperation(
              'payment.term-catalog.requirement.retirement-affected-use',
              () =>
                new PaymentTermAffectedUseAssessmentUnavailable({
                  code: 'payment_term_affected_use_assessment_unavailable',
                  reason: 'The Payment Term affected-use assessment requirement is unavailable',
                }),
            ).pipe(Effect.andThen(affectedUse.verifyRetirementGovernance(input))),
        },
        payload,
        plan,
        retirement: {
          ...retirement,
          reserveRetirement: (input) =>
            requireOperation(
              'payment.term-catalog.requirement.retirement-reservation',
              () =>
                new PaymentTermRetirementReservationUnavailable({
                  code: 'payment_term_retirement_reservation_unavailable',
                  reason: 'The Payment Term retirement reservation requirement is unavailable',
                }),
            ).pipe(Effect.andThen(retirement.reserveRetirement(input))),
        },
      });
      yield* slot.value.set(preparation);
    });
    const prepare = Effect.fn('PaymentTermRetirementPreflight.prepare')(function* prepare(
      source: ActionAuthorizationPreflightInput,
    ) {
      const slot = yield* Effect.serviceOption(PaymentTermRetirementPreparations);
      if (source.actionKey !== retireActionKey || Option.isNone(slot) || !isRetirePayload(source.payload)) {
        return { outcome: 'not_applicable' as const };
      }
      const permit = makeActionAuthorizationPreflightPermit({
        actionInvocationId: source.actionInvocationId,
        actionKey: source.actionKey,
        principalId: source.scope.principalId,
      });
      const consume = permit.consume.pipe(Effect.andThen(prepareRetirement(source, source.payload)));
      return { outcome: 'allowed' as const, permit: { ...permit, consume } };
    });
    return { prepare };
  }),
);

/** Whether this Action request executes a retirement, and so needs its own preparation slot. */
export const executesPaymentTermRetirement = (input: {
  readonly registration: { readonly descriptor: { readonly actionKey: string } };
  readonly transport: unknown;
}) => input.registration.descriptor.actionKey === retireActionKey && !isProposalTransport(input.transport);
