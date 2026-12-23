import { Schema } from 'effect';
import { RecordOrderProofSetInputSchema, OrderProofProgressSchema } from '../domain/order-commitment.ts';
import { DirectProofsSchema } from '../domain/direct-order.ts';

export const RecordOrderProofSetPayloadSchema = Schema.Union([
  ...RecordOrderProofSetInputSchema.members,
  DirectProofsSchema,
]);
export const RecordOrderProofSetResultSchema = Schema.Union([
  OrderProofProgressSchema,
  Schema.Struct({
    proofSetId: DirectProofsSchema.fields.proofSetId,
    requestId: DirectProofsSchema.fields.requestId,
    status: DirectProofsSchema.fields.status,
  }),
]);
export type RecordOrderProofSetPayload = typeof RecordOrderProofSetPayloadSchema.Type;
