import { recordOrderErpImportActionErrors } from '@app/merchandise/apis/record-order-erp-import-action';
import { OrderErpStateOutcomeSchema, OrderErpStateReportSchema } from '@app/merchandise/contracts/apply-command';
import { Schema, Struct } from 'effect';
import { symmyWriteOptions } from './contract.ts';
import { SymmyDemoOrderIdSchema } from './demo-orders-contract.ts';

/**
 * What ABRA holds for an order the integrator already reported as imported, read at `observedAt`: the owner's
 * `StateReported` report without its tag, so the public body and the owner command cannot drift apart.
 */
export const SymmyDemoOrderErpStateRequestSchema = Schema.Struct(
  Struct.omit(OrderErpStateReportSchema.fields, ['_tag']),
);
export type SymmyDemoOrderErpStateRequest = typeof SymmyDemoOrderErpStateRequestSchema.Type;

/** What the report did (`applied`, `unchanged` or `stale`) and the order's status and payment status after it. */
export const SymmyDemoOrderErpStateResponseSchema = Schema.Struct({
  orderId: SymmyDemoOrderIdSchema,
  outcome: OrderErpStateOutcomeSchema.fields.outcome,
  ownerModuleId: Schema.Literal('demo.merchandise'),
  /** Absent for an order without a payment. */
  paymentStatus: OrderErpStateOutcomeSchema.fields.paymentStatus,
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  status: OrderErpStateOutcomeSchema.fields.status,
});
export type SymmyDemoOrderErpStateResponse = typeof SymmyDemoOrderErpStateResponseSchema.Type;

export const SymmyDemoOrderErpStateErrors = [...symmyWriteOptions.error, ...recordOrderErpImportActionErrors];

/** The owner command for one state report; the order's ERP state is its own, so no catalog revision applies. */
export const symmyDemoOrderErpStateCommand = (orderId: string, request: SymmyDemoOrderErpStateRequest) => ({
  command: {
    _tag: 'RecordOrderErpImport' as const,
    orderId,
    result: { _tag: 'StateReported' as const, ...request },
  },
  expectedRevision: 0,
});
