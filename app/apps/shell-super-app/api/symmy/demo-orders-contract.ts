import { fullOrderTotals } from '@app/merchandise/domain/order-totals';
import { makeProblemDetailsSchema } from '@app/shared-contracts/problem-details';
import { MarketCurrencySchema } from '@app/merchandise-storefront-contracts/market-offers';
import {
  ErpDocumentNumberSchema,
  ErpImportRejectionReasonSchema,
} from '@app/merchandise-storefront-contracts/merchandise-model';
import { recordOrderErpImportActionErrors } from '@app/merchandise/apis/record-order-erp-import-action';
import { Schema, Struct } from 'effect';
import { symmyWriteOptions } from './contract.ts';

import type { DemoOrderExportResponseSchema } from '@app/merchandise/apis/demo-order-export';
import { DemoOrderExportOrderSchema } from '@app/merchandise/apis/demo-order-export';

type DemoOrderExportResponse = typeof DemoOrderExportResponseSchema.Type;

export const SymmyDemoOrdersQuerySchema = Schema.Struct({
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ maximum: 100, minimum: 1 }))),
  offset: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
});
export type SymmyDemoOrdersQuery = typeof SymmyDemoOrdersQuerySchema.Type;
/** HttpApi URL parameters decode strings; the dispatcher receives the numeric query above. */
export const SymmyDemoOrdersUrlQuerySchema = Schema.Struct({
  limit: Schema.optionalKey(
    Schema.NumberFromString.check(Schema.isInt(), Schema.isBetween({ maximum: 100, minimum: 1 })),
  ),
  offset: Schema.optionalKey(Schema.NumberFromString.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0))),
});
export const SymmyDemoOrderIdSchema = DemoOrderExportOrderSchema.fields.id;

const orderFields = DemoOrderExportOrderSchema.fields;
const amount = orderFields.totalMinor;
const line = orderFields.lines.value;

export const SymmyDemoOrderSchema = Schema.Struct({
  ...Struct.pick(orderFields, [
    'billingAddress',
    'billingCompany',
    'channel',
    'clientRequestId',
    'contact',
    'customerAccountId',
    'deliveryAddress',
    'deliveryRecipient',
    'demo',
    'id',
    'market',
    'note',
    'number',
    'partyId',
    'payment',
    'shipping',
    'status',
    'totalMinor',
    'totalVatMinor',
  ]),
  createdAt: orderFields.createdAt,
  currencyCode: MarketCurrencySchema,
  customerId: orderFields.partyId,
  lines: Schema.Array(
    Schema.Struct({
      ...line.fields,
      totalMinor: amount,
      totalVatMinor: amount,
    }),
  ),
  pricesIncludeVat: Schema.Boolean,
  totalNetMinor: amount,
  updatedAt: orderFields.updatedAt,
});
export const SymmyDemoOrdersResponseSchema = Schema.Struct({
  count: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  limit: Schema.Int.check(Schema.isBetween({ maximum: 100, minimum: 1 })),
  offset: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  orders: Schema.Array(SymmyDemoOrderSchema),
});
export const SymmyDemoOrderResponseSchema = Schema.Struct({ order: SymmyDemoOrderSchema });

/** What the ERP did with one exported order: its document number, or the ERP's own reason for refusing it. */
export const SymmyDemoOrderErpImportRequestSchema = Schema.Union([
  Schema.Struct({ documentNumber: ErpDocumentNumberSchema, outcome: Schema.Literal('imported') }),
  Schema.Struct({ outcome: Schema.Literal('rejected'), reason: ErpImportRejectionReasonSchema }),
]);
export type SymmyDemoOrderErpImportRequest = typeof SymmyDemoOrderErpImportRequestSchema.Type;
export const SymmyDemoOrderErpImportResponseSchema = Schema.Struct({
  orderId: SymmyDemoOrderIdSchema,
  outcome: Schema.Literals(['imported', 'rejected']),
  ownerModuleId: Schema.Literal('demo.merchandise'),
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
export const SymmyDemoOrderErpImportErrors = [...symmyWriteOptions.error, ...recordOrderErpImportActionErrors];

/** The owner command for one report; the order's ERP state is its own, so no catalog revision applies. */
export const symmyDemoOrderErpImportCommand = (orderId: string, request: SymmyDemoOrderErpImportRequest) => ({
  command: {
    _tag: 'RecordOrderErpImport' as const,
    orderId,
    result:
      request.outcome === 'imported'
        ? { _tag: 'Imported' as const, documentNumber: request.documentNumber }
        : { _tag: 'Rejected' as const, reason: request.reason },
  },
  expectedRevision: 0,
});
export const SymmyDemoOrderNotFoundProblemSchema = makeProblemDetailsSchema('SymmyDemoOrderNotFoundProblem', 404);
export const symmyDemoOrderNotFoundProblem = SymmyDemoOrderNotFoundProblemSchema.make({
  detail: 'The order was not found in the enrolled company.',
  status: SymmyDemoOrderNotFoundProblemSchema.fields.status.literal,
  title: 'Order not found',
  type: 'https://ontos.dev/problems/symmy-order-not-found',
});

/** Merchandise counts and selects from one snapshot. Only the last page can be short. */
export const symmyDemoOrdersResultMatches = (
  result: DemoOrderExportResponse,
  expected: {
    readonly legalEntityId: string;
    readonly limit: number;
    readonly offset: number;
    readonly orderId?: string;
    readonly tenantId: string;
  },
): boolean =>
  result.tenantId === expected.tenantId &&
  result.legalEntityId === expected.legalEntityId &&
  result.orders.length === Math.min(expected.limit, Math.max(0, result.count - expected.offset)) &&
  new Set(result.orders.map(({ id }) => id)).size === result.orders.length &&
  (expected.orderId === undefined || (result.count <= 1 && result.orders.every(({ id }) => id === expected.orderId)));

/** IDs and monetary snapshots come from the persisted order, never from the current product price or Tax. */
export const mapSymmyDemoOrder = (
  order: DemoOrderExportResponse['orders'][number],
): typeof SymmyDemoOrderSchema.Type => {
  const { createdAt, lines, pricesIncludeVat = false, updatedAt, ...stored } = order;
  return {
    ...stored,
    createdAt,
    currencyCode: order.market?.currency ?? 'CZK',
    customerId: order.partyId,
    // Use the owner's material and cutting VAT rounding per line. Shipping belongs only to the order.
    lines: lines.map((item) => ({ ...item, ...fullOrderTotals({ lines: [item], pricesIncludeVat }) })),
    pricesIncludeVat,
    totalNetMinor: order.totalMinor - order.totalVatMinor,
    updatedAt,
  };
};
