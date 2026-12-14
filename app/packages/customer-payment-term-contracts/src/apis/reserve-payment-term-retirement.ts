// Customer-owned public Action contract for staging Payment Term retirement.
import { PaymentTermMillisecondInstantSchema } from '@app/payment-term-catalog-contracts/payment-term';
import { PaymentTermRefSchema } from '@app/payment-term-catalog-contracts/resources/payment-term';
import { makeProblemDetailsSchema, makeRetryableProblemDetailsSchema } from '@app/shared-contracts/problem-details';
import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

const ReservationIdSchema = Schema.String.check(Schema.isUUID()).pipe(
  Schema.brand('PaymentTermRetirementReservationId'),
  Schema.decodeTo(Schema.String),
);
const PaymentTermResourceIdSchema = PaymentTermRefSchema.fields.resourceId;
const BoundedReasonSchema = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500), Schema.isTrimmed());

export const PaymentTermRetirementReservationOperationSchema = Schema.Literals([
  'RESERVE',
  'COMMIT',
  'RELEASE',
  'LOOKUP',
]);
/** On RESERVE the key the caller reserves under; on LOOKUP it selects that invocation's live reservation. */
const CreationKeySchema = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200), Schema.isTrimmed()).pipe(
  Schema.brand('PaymentTermRetirementCreationKey'),
  Schema.decodeTo(Schema.String),
);
export type PaymentTermRetirementReservationOperation = typeof PaymentTermRetirementReservationOperationSchema.Type;

export const ReservePaymentTermRetirementPayloadSchema = Schema.Struct({
  creationKey: Schema.optionalKey(CreationKeySchema),
  effectiveAt: PaymentTermMillisecondInstantSchema,
  equivalentPaymentTermRefs: Schema.Array(PaymentTermRefSchema).check(Schema.isMaxLength(199)),
  operation: PaymentTermRetirementReservationOperationSchema,
  paymentTermRef: PaymentTermRefSchema,
  reason: BoundedReasonSchema,
  reservationRef: Schema.optionalKey(ReservationIdSchema),
});
export type ReservePaymentTermRetirementPayload = typeof ReservePaymentTermRetirementPayloadSchema.Type;

export const ReservePaymentTermRetirementResultSchema = Schema.Struct({
  creationKey: Schema.optionalKey(CreationKeySchema),
  effectiveAt: PaymentTermMillisecondInstantSchema,
  lifecycle: Schema.Literals(['RESERVED', 'COMMITTED', 'RELEASED']),
  paymentTermResourceIds: Schema.Array(PaymentTermResourceIdSchema).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(200),
  ),
  reservationRef: ReservationIdSchema,
});
export type ReservePaymentTermRetirementResult = typeof ReservePaymentTermRetirementResultSchema.Type;

/** The tags are the ones the owner Action server answers with, so a refusal reaches the caller with its status. */
export const ReservePaymentTermRetirementAuthenticationProblemSchema = makeProblemDetailsSchema(
  'ReservePaymentTermRetirementActionAuthenticationProblem',
  401,
);
export const ReservePaymentTermRetirementInvalidProblemSchema = makeProblemDetailsSchema(
  'ReservePaymentTermRetirementActionInvalidProblem',
  400,
);
export const ReservePaymentTermRetirementForbiddenProblemSchema = makeProblemDetailsSchema(
  'ReservePaymentTermRetirementActionForbiddenProblem',
  403,
);
export const ReservePaymentTermRetirementNotFoundProblemSchema = makeProblemDetailsSchema(
  'ReservePaymentTermRetirementActionNotFoundProblem',
  404,
);
export const ReservePaymentTermRetirementConflictProblemSchema = makeProblemDetailsSchema(
  'ReservePaymentTermRetirementActionConflictProblem',
  409,
);
export const ReservePaymentTermRetirementPolicyProblemSchema = makeProblemDetailsSchema(
  'ReservePaymentTermRetirementActionIneligibleProblem',
  422,
);
export const ReservePaymentTermRetirementUnavailableProblemSchema = makeRetryableProblemDetailsSchema(
  'ReservePaymentTermRetirementActionUnavailableProblem',
  503,
);
export const ReservePaymentTermRetirementInternalProblemSchema = makeProblemDetailsSchema(
  'ReservePaymentTermRetirementActionInternalProblem',
  500,
);
export const ReservePaymentTermRetirementApi = HttpApi.make('ReservePaymentTermRetirementApi').add(
  HttpApiGroup.make('reservePaymentTermRetirement').add(
    HttpApiEndpoint.post('execute', '/commerce-customer-context/actions/reserve-payment-term-retirement', {
      error: [
        ReservePaymentTermRetirementInvalidProblemSchema,
        ReservePaymentTermRetirementAuthenticationProblemSchema,
        ReservePaymentTermRetirementForbiddenProblemSchema,
        ReservePaymentTermRetirementNotFoundProblemSchema,
        ReservePaymentTermRetirementConflictProblemSchema,
        ReservePaymentTermRetirementPolicyProblemSchema,
        ReservePaymentTermRetirementUnavailableProblemSchema,
        ReservePaymentTermRetirementInternalProblemSchema,
      ],
      payload: ReservePaymentTermRetirementPayloadSchema,
      success: ReservePaymentTermRetirementResultSchema,
    }),
  ),
);
