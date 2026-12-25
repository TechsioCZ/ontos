// Public contract adapted from the generated commerce.order Action.
import { Schema } from 'effect';
import { PrepareOrderCommitmentInputSchema, OrderPreparationProgressSchema } from '../domain/order-commitment.ts';
import { PrepareDirectSchema, DirectOutcomeSchema } from '../domain/direct-order.ts';

export const PrepareOrderCommitmentPayloadSchema = Schema.Union([
  PrepareOrderCommitmentInputSchema,
  PrepareDirectSchema,
]);
export const PrepareOrderCommitmentResultSchema = Schema.Union([OrderPreparationProgressSchema, DirectOutcomeSchema]);
export type PrepareOrderCommitmentPayload = typeof PrepareOrderCommitmentPayloadSchema.Type;
