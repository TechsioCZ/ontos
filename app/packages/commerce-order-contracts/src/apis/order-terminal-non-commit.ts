import { OrderNumberSchema } from '../domain/order-invoice.ts';
import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

export const orderRecoveryRequest = <CartRequest extends Schema.Top>(recovery: CartRequest) =>
  Schema.Struct({ recovery });

export const SubmissionOutcomeSchema = Schema.Union([
  Schema.Struct({ status: Schema.Literals(['SUBMITTED', 'PROCESSING', 'UNKNOWN']) }),
  Schema.Struct({ orderNumber: OrderNumberSchema, status: Schema.Literal('ACCEPTED') }),
]);

const terminalRef = Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(1), Schema.isMaxLength(200));

/**
 * #2188: one exact direct Attempt of one confirmed purchase. `purchaseCorrelationId` is the Order
 * submission the Attempt belongs to; a different purchase never learns whether the Attempt exists.
 */
export const OrderTerminalNonCommitQuerySchema = Schema.Struct({
  attemptId: terminalRef.pipe(Schema.brand('AttemptId')),
  purchaseCorrelationId: terminalRef.pipe(Schema.brand('OrderSubmissionRef')),
});
export type OrderTerminalNonCommitQuery = typeof OrderTerminalNonCommitQuerySchema.Type;
export const OrderTerminalNonCommitRequestSchema = Schema.Struct({
  terminalNonCommit: OrderTerminalNonCommitQuerySchema,
});

/** Why Order does not establish terminal non-commit; none of them authorizes compensation. */
export const ORDER_TERMINAL_NON_COMMIT_OPEN_REASONS = [
  'ORDER_COMMITTED',
  'ATTEMPT_OPEN',
  'OUTCOME_UNKNOWN',
  'NOT_CLOSED_AGAINST_LATE_COMMIT',
  'ATTEMPT_NOT_FOUND',
] as const;

/**
 * Order's own answer: CLOSED only when the exact Attempt is CANCELLED without an Order, no other
 * Attempt of the purchase is open or committed, and the closing history entry exists. The evidence
 * reference is derived from that durable closing record, so the same closure always yields it.
 */
export const OrderTerminalNonCommitSchema = Schema.Union([
  Schema.TaggedStruct('ORDER_NOT_COMMITTED_CLOSED', {
    attemptId: OrderTerminalNonCommitQuerySchema.fields.attemptId,
    closedRevision: Schema.Int.check(Schema.isGreaterThan(0)),
    terminalNonCommitEvidenceRef: Schema.String.check(Schema.isPattern(/^order-closure:[a-f0-9]{64}$/u)),
  }),
  Schema.TaggedStruct('ORDER_TERMINAL_NON_COMMIT_NOT_ESTABLISHED', {
    attemptId: OrderTerminalNonCommitQuerySchema.fields.attemptId,
    reason: Schema.Literals(ORDER_TERMINAL_NON_COMMIT_OPEN_REASONS),
  }),
]);
export type OrderTerminalNonCommit = typeof OrderTerminalNonCommitSchema.Type;

export type OrderTerminalNonCommitRequest = typeof OrderTerminalNonCommitRequestSchema.Type;

/** Narrow client view of the existing Order read. Any non-success response leaves evidence unavailable. */
export const OrderTerminalNonCommitApi = HttpApi.make('OrderCommitmentStateApi').add(
  HttpApiGroup.make('orderCommitmentState').add(
    HttpApiEndpoint.post('execute', '/reads/order-commitment-state', {
      payload: OrderTerminalNonCommitRequestSchema,
      success: OrderTerminalNonCommitSchema,
    }),
  ),
);
