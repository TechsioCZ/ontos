import {
  lineGrossMinor,
  netOfGrossMinor,
  orderAmountsOf,
  orderLineNetMinor,
} from '@app/merchandise/domain/order-totals';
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
      /** The line's gross (net + its own VAT; information only, the order's VAT is `vatRates`). */
      totalMinor: amount,
      /** The line's net: quantity × net unit price, rounded once. */
      totalNetMinor: amount,
      totalVatMinor: amount,
    }),
  ),
  /** `false`: `unitPriceMinor` is the net unit price. `true`: an order stored with gross unit prices. */
  pricesIncludeVat: Schema.Boolean,
  totalNetMinor: amount,
  updatedAt: orderFields.updatedAt,
  /**
   * Net-first orders (`pricesIncludeVat: false` stored by the owner): per VAT rate the net of its lines and charges and
   * the VAT computed once on it. Their sum is `totalNetMinor` and `totalVatMinor`. Absent on orders stored by an
   * earlier rule, whose stored totals are the only amounts.
   */
  vatRates: Schema.optionalKey(
    Schema.Array(Schema.Struct({ netMinor: amount, vatMinor: amount, vatRate: line.fields.vatRate })),
  ),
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

type ExportLine = DemoOrderExportResponse['orders'][number]['lines'][number];

/** A line's amounts: net first; a line stored with a gross unit price is that gross and the net contained in it. */
const exportLineAmounts = (item: ExportLine, pricesIncludeVat: boolean) => {
  const totalMinor = lineGrossMinor(item, pricesIncludeVat);
  const totalNetMinor = pricesIncludeVat ? netOfGrossMinor(totalMinor, item.vatRate) : orderLineNetMinor(item);
  return { totalMinor, totalNetMinor, totalVatMinor: totalMinor - totalNetMinor };
};

/**
 * IDs and monetary snapshots come from the persisted order, never from the current product price or Tax. An
 * integrator rebuilds a net-first document from the lines' net `unitPriceMinor`, `vatRate` and `quantity` and the
 * shipping; `vatRates` is the VAT recap it must match. Shipping belongs only to the order.
 */
export const mapSymmyDemoOrder = (
  order: DemoOrderExportResponse['orders'][number],
): typeof SymmyDemoOrderSchema.Type => {
  const { createdAt, lines, pricesIncludeVat, updatedAt, ...stored } = order;
  const exported = {
    ...stored,
    createdAt,
    currencyCode: order.market?.currency ?? 'CZK',
    customerId: order.partyId,
    lines: lines.map((item) => ({ ...item, ...exportLineAmounts(item, pricesIncludeVat === true) })),
    pricesIncludeVat: pricesIncludeVat === true,
    totalNetMinor: order.totalMinor - order.totalVatMinor,
    updatedAt,
  };
  return pricesIncludeVat === false ? { ...exported, vatRates: orderAmountsOf(order).vatRates } : exported;
};
