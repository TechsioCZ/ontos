// Public contract adapted from the generated commerce.order Action.
import { Schema } from 'effect';
import { RecordPrecommitFailureInputSchema, OrderCommitmentStateSchema } from '../domain/order-commitment.ts';
import { MutateDirectSchema, DirectOutcomeSchema } from '../domain/direct-order.ts';

export const RecordPrecommitFailurePayloadSchema = Schema.Union([
  RecordPrecommitFailureInputSchema,
  MutateDirectSchema,
]);
export const RecordPrecommitFailureResultSchema = Schema.Union([OrderCommitmentStateSchema, DirectOutcomeSchema]);
export type RecordPrecommitFailurePayload = typeof RecordPrecommitFailurePayloadSchema.Type;
