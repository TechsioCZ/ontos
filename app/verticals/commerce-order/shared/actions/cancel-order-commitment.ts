// Public contract adapted from the generated commerce.order Action.
import { Schema } from 'effect';
import { OrderAttemptMutationSchema, OrderCommitmentStateSchema } from '../domain/order-commitment.ts';
import { MutateDirectSchema, DirectOutcomeSchema } from '../domain/direct-order.ts';

export const CancelOrderCommitmentPayloadSchema = Schema.Union([OrderAttemptMutationSchema, MutateDirectSchema]);
export const CancelOrderCommitmentResultSchema = Schema.Union([OrderCommitmentStateSchema, DirectOutcomeSchema]);
export type CancelOrderCommitmentPayload = typeof CancelOrderCommitmentPayloadSchema.Type;
