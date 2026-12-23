// Public contract adapted from the generated commerce.order Action.
import { Schema } from 'effect';
import { CommitOrderInputSchema, OrderCommitmentStateSchema } from '../domain/order-commitment.ts';
import { CommitDirectSchema, DirectReceiptSchema } from '../domain/direct-order.ts';

export const CommitOrderPayloadSchema = Schema.Union([CommitOrderInputSchema, CommitDirectSchema]);
export const CommitOrderResultSchema = Schema.Union([OrderCommitmentStateSchema, DirectReceiptSchema]);
export type CommitOrderPayload = typeof CommitOrderPayloadSchema.Type;
