// Public contract adapted from the generated commerce.order Action.
import { Schema } from 'effect';
import { OrderAttemptMutationSchema, OrderCommitmentStateSchema } from '../domain/order-commitment.ts';
import { MutateDirectSchema, DirectOutcomeSchema } from '../domain/direct-order.ts';

import { ReceiveOrderSubmissionPayloadSchema, ReceiveOrderSubmissionResultSchema } from './receive-order-submission.ts';

export const CancelOrderCommitmentPayloadSchema = Schema.Union([
  OrderAttemptMutationSchema,
  MutateDirectSchema,
  ReceiveOrderSubmissionPayloadSchema,
]);
export const CancelOrderCommitmentResultSchema = Schema.Union([
  OrderCommitmentStateSchema,
  DirectOutcomeSchema,
  ReceiveOrderSubmissionResultSchema,
]);
export type CancelOrderCommitmentPayload = typeof CancelOrderCommitmentPayloadSchema.Type;
