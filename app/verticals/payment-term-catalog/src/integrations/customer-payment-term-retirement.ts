import type { OperationalScope } from '@app/core-runtime';
import { executeReservePaymentTermRetirementWithAuthorization } from '@app/customer-payment-term-contracts/reserve-payment-term-retirement/client';
import type {
  ReservePaymentTermRetirementPayload,
  ReservePaymentTermRetirementResult,
} from '@app/customer-payment-term-contracts/reserve-payment-term-retirement';
import { Effect, Option, Redacted, Schema } from 'effect';

import type { PaymentTermAffectedUseAssessmentUnavailable } from '../../shared/domain/payment-term-errors.ts';
import {
  PaymentTermRetirementReservationRejected,
  PaymentTermRetirementReservationUnavailable,
} from '../../shared/domain/payment-term-errors.ts';
import { CustomerContextGatewayCredentialService } from '../../shared/domain/customer-context-gateway-credential.ts';
import type { PaymentTermRef } from '../../shared/resources/payment-term.ts';
import type { PaymentTermRetirementAuthority } from '../actions/retire-payment-term.action.ts';

type ReservationFailure = PaymentTermRetirementReservationRejected | PaymentTermRetirementReservationUnavailable;
const unavailableCode = 'payment_term_retirement_reservation_unavailable' as const;
const unavailableCredentialIssuerReason = 'No server-owned Commerce Customer Context credential issuer is configured';

type ReservationClientError =
  ReturnType<typeof executeReservePaymentTermRetirementWithAuthorization> extends Effect.Effect<
    unknown,
    infer Failure,
    unknown
  >
    ? Failure
    : never;
type ReservationExecutor = (
  payload: ReservePaymentTermRetirementPayload,
  requestCorrelation: string,
  idempotencyKey: string,
) => Effect.Effect<
  ReservePaymentTermRetirementResult,
  ReservationClientError | PaymentTermAffectedUseAssessmentUnavailable
>;

const GatewayFailureSchema = Schema.Struct({
  code: Schema.optionalKey(Schema.String),
  message: Schema.optionalKey(Schema.String),
  reason: Schema.optionalKey(Schema.String),
  status: Schema.optionalKey(Schema.Number),
});

const errorText = (cause: unknown): string => {
  if (Schema.is(GatewayFailureSchema)(cause)) {
    if (cause.reason !== undefined && cause.reason.length > 0) {
      return cause.reason;
    }
    if (cause.message !== undefined && cause.message.length > 0) {
      return cause.message;
    }
  }
  return 'The Customer Context Payment Term retirement reservation gateway is unavailable';
};

const failureCode = (cause: unknown): string | undefined =>
  Schema.is(GatewayFailureSchema)(cause) ? cause.code : undefined;

const mapGatewayFailure = (cause: unknown): ReservationFailure => {
  const code = failureCode(cause);
  // The public conflict Problem carries its status, not the owner's code: a 409 is the owner refusing the state.
  if (
    (Schema.is(GatewayFailureSchema)(cause) && cause.status === 409) ||
    code === 'RETIREMENT_RESERVATION_CONFLICT' ||
    code === 'RESERVATION_STATE_CONFLICT' ||
    code === 'action_request_hash_conflict'
  ) {
    return new PaymentTermRetirementReservationRejected({
      code: 'payment_term_retirement_reservation_rejected',
      reason: errorText(cause),
    });
  }
  return new PaymentTermRetirementReservationUnavailable({
    code: 'payment_term_retirement_reservation_unavailable',
    reason: errorText(cause),
  });
};

const operationPayload = (input: {
  /** Selects, on LOOKUP, the live reservation made under this key. */
  readonly creationKey?: string;
  readonly effectiveAt: string;
  readonly equivalentPaymentTermRefs: readonly PaymentTermRef[];
  readonly operation: ReservePaymentTermRetirementPayload['operation'];
  readonly paymentTermRef: PaymentTermRef;
  readonly reason: string;
  readonly reservationRef?: string;
}): ReservePaymentTermRetirementPayload => {
  const payload = {
    effectiveAt: input.effectiveAt,
    equivalentPaymentTermRefs: [...input.equivalentPaymentTermRefs].slice(1),
    operation: input.operation,
    paymentTermRef: input.paymentTermRef,
    reason: input.reason,
  } satisfies ReservePaymentTermRetirementPayload;
  const keyed = input.creationKey === undefined ? payload : { ...payload, creationKey: input.creationKey };
  return input.reservationRef === undefined ? keyed : { ...keyed, reservationRef: input.reservationRef };
};

/** The owner's "no live reservation" is its 404; anything else a lookup fails with stays a failure. */
const isAbsentReservation = (cause: unknown) => Schema.is(GatewayFailureSchema)(cause) && cause.status === 404;

const customerPaymentTermRetirementAuthority = (
  requestCorrelation: string,
  execute: ReservationExecutor,
): PaymentTermRetirementAuthority => ({
  commitRetirement: (input) =>
    execute(
      operationPayload({ ...input, operation: 'COMMIT', reservationRef: input.reservationRef }),
      requestCorrelation,
      `${input.actionInvocationId}:commit`,
    ).pipe(Effect.mapError(mapGatewayFailure)),
  lookupRetirement: (input) =>
    execute(
      operationPayload({ ...input, operation: 'LOOKUP' }),
      requestCorrelation,
      `${input.actionInvocationId}:lookup`,
    ).pipe(
      Effect.asSome,
      Effect.catchIf(isAbsentReservation, () => Effect.succeed(Option.none<ReservePaymentTermRetirementResult>())),
      Effect.mapError(mapGatewayFailure),
    ),
  releaseRetirement: (input) =>
    execute(
      operationPayload({ ...input, operation: 'RELEASE', reservationRef: input.reservationRef }),
      requestCorrelation,
      `${input.actionInvocationId}:release`,
    ).pipe(Effect.mapError(mapGatewayFailure)),
  reserveRetirement: (input) =>
    execute(
      { ...operationPayload({ ...input, operation: 'RESERVE' }), creationKey: input.actionInvocationId },
      requestCorrelation,
      `${input.actionInvocationId}:reserve`,
    ).pipe(Effect.mapError(mapGatewayFailure)),
});

const noCredentialIssuer = () =>
  Effect.fail(
    new PaymentTermRetirementReservationUnavailable({
      code: unavailableCode,
      reason: unavailableCredentialIssuerReason,
    }),
  );

const unavailableAuthority: PaymentTermRetirementAuthority = {
  commitRetirement: noCredentialIssuer,
  lookupRetirement: noCredentialIssuer,
  releaseRetirement: noCredentialIssuer,
  reserveRetirement: noCredentialIssuer,
};

export const customerPaymentTermRetirementAuthorityFromEnvironment = (
  scope: OperationalScope,
  execute?: ReservationExecutor,
): Effect.Effect<PaymentTermRetirementAuthority> =>
  Effect.serviceOption(CustomerContextGatewayCredentialService).pipe(
    Effect.map((issuerOption) => {
      if (Option.isNone(issuerOption)) {
        return unavailableAuthority;
      }
      const runner: ReservationExecutor =
        execute ??
        ((payload, correlation, idempotencyKey) =>
          issuerOption.value
            .issue({ audience: 'commerce-customer-context', requestCorrelation: correlation, scope })
            .pipe(
              Effect.flatMap(({ baseUrl, compositionRevision, credential }) =>
                executeReservePaymentTermRetirementWithAuthorization(payload, Redacted.value(credential), correlation, {
                  baseUrl,
                  compositionRevision,
                  idempotencyKey,
                }),
              ),
            ));
      return customerPaymentTermRetirementAuthority(scope.correlationId, runner);
    }),
  );
