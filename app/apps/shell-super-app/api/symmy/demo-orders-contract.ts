import {
  AmountRuleSchema,
  amountRuleOf,
  lineGrossMinor,
  netOfGrossMinor,
  orderAmountsOf,
  orderLineNetMinor,
  orderRowsOf,
  shippingNetMinor,
} from '@app/shared-contracts/order-line-amounts';
import type { AmountRule } from '@app/shared-contracts/order-line-amounts';
import { makeProblemDetailsSchema } from '@app/shared-contracts/problem-details';
import { PricingCurrencyCodeSchema } from '@app/pricing-contracts/domain/currency-support';
import {
  ErpDocumentNumberSchema,
  ErpImportRejectedLinesSchema,
  ErpImportRejectionReasonSchema,
  OrderStatusSchema,
} from '@app/merchandise-storefront-contracts/merchandise-model';
import { recordOrderErpImportActionErrors } from '@app/merchandise/apis/record-order-erp-import-action';
import { Effect, Schema, Struct } from 'effect';
import { symmyWriteOptions } from './contract.ts';

import type { DemoOrderExportResponseSchema } from '@app/merchandise/apis/demo-order-export';
import {
  DemoOrderExportErpImportFilterSchema,
  DemoOrderExportOrderSchema,
} from '@app/merchandise/apis/demo-order-export';

type DemoOrderExportResponse = typeof DemoOrderExportResponseSchema.Type;

/** Filter values arrive as text and are checked by `decodeSymmyDemoOrderFilters`, which names the allowed values. */
const symmyDemoOrderFilterFields = {
  erpImport: Schema.optionalKey(Schema.String),
  excludeStatus: Schema.optionalKey(Schema.String),
  status: Schema.optionalKey(Schema.String),
  updatedSince: Schema.optionalKey(Schema.String),
};
export const SymmyDemoOrdersQuerySchema = Schema.Struct({
  ...symmyDemoOrderFilterFields,
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ maximum: 100, minimum: 1 }))),
  offset: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
});
export type SymmyDemoOrdersQuery = typeof SymmyDemoOrdersQuerySchema.Type;
/** HttpApi URL parameters decode strings; the dispatcher receives the numeric query above. */
export const SymmyDemoOrdersUrlQuerySchema = Schema.Struct({
  ...symmyDemoOrderFilterFields,
  limit: Schema.optionalKey(
    Schema.NumberFromString.check(Schema.isInt(), Schema.isBetween({ maximum: 100, minimum: 1 })),
  ),
  offset: Schema.optionalKey(Schema.NumberFromString.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0))),
});

export const SymmyDemoOrdersFilterProblemSchema = makeProblemDetailsSchema('SymmyDemoOrdersFilterProblem', 400);
const orderFilterProblem = (detail: string) =>
  SymmyDemoOrdersFilterProblemSchema.make({
    detail,
    status: SymmyDemoOrdersFilterProblemSchema.fields.status.literal,
    title: 'Invalid order filter',
    type: 'https://ontos.dev/problems/symmy-order-filter',
  });

const erpImportValues = DemoOrderExportErpImportFilterSchema.literals;
const statusValues = OrderStatusSchema.literals;
const UtcInstantSchema = Schema.String.check(Schema.isPattern(/Z$/u));

/** The owner's request filters, as the integrator's text has been checked: `updatedSince` stays the same text. */
export interface SymmyDemoOrderFilters {
  erpImport?: typeof DemoOrderExportErpImportFilterSchema.Type;
  excludeStatus?: 'CANCELLED';
  status?: readonly (typeof OrderStatusSchema.Type)[];
  updatedSince?: string;
}

/**
 * Decodes the list filters. `status` is comma separated. An unknown value fails with the allowed values named. Only the
 * keys present in the query are returned, so the owner request has no `undefined` filter.
 */
export const decodeSymmyDemoOrderFilters = Effect.fn('SymmyDemoOrders.filters')(function* decodeFilters(
  query: SymmyDemoOrdersQuery,
) {
  const filters: SymmyDemoOrderFilters = {};
  if (query.erpImport !== undefined) {
    filters.erpImport = yield* Schema.decodeUnknownEffect(DemoOrderExportErpImportFilterSchema)(query.erpImport).pipe(
      Effect.catchTag('SchemaError', () =>
        Effect.fail(orderFilterProblem(`erpImport must be one of: ${erpImportValues.join(', ')}.`)),
      ),
    );
  }
  if (query.excludeStatus !== undefined) {
    filters.excludeStatus = yield* Schema.decodeUnknownEffect(Schema.Literal('CANCELLED'))(query.excludeStatus).pipe(
      Effect.catchTag('SchemaError', () => Effect.fail(orderFilterProblem('excludeStatus must be: CANCELLED.'))),
    );
  }
  if (query.status !== undefined) {
    filters.status = yield* Schema.decodeUnknownEffect(Schema.Array(OrderStatusSchema).check(Schema.isMinLength(1)))(
      query.status.split(','),
    ).pipe(
      Effect.catchTag('SchemaError', () =>
        Effect.fail(orderFilterProblem(`status must be a comma separated list of: ${statusValues.join(', ')}.`)),
      ),
    );
  }
  if (query.updatedSince !== undefined) {
    const { updatedSince } = query;
    yield* Schema.decodeUnknownEffect(UtcInstantSchema)(updatedSince).pipe(
      Effect.flatMap(() => Schema.decodeUnknownEffect(Schema.DateTimeUtcFromString)(updatedSince)),
      Effect.catchTag('SchemaError', () =>
        Effect.fail(orderFilterProblem('updatedSince must be a UTC ISO timestamp ending in Z.')),
      ),
    );
    filters.updatedSince = updatedSince;
  }
  return filters;
});
export const SymmyDemoOrderIdSchema = DemoOrderExportOrderSchema.fields.id;

const orderFields = DemoOrderExportOrderSchema.fields;
const amount = orderFields.totalMinor;
const line = orderFields.lines.value;

/**
 * The rule that produced the order's amounts. `NET_FIRST`: net unit prices; the shipping enters as the net in its
 * tariff, a fee as a net at 0 %; VAT once per rate over all the nets (`vatSummary`). `GROSS_FIRST_STORED`: gross unit prices, stored before 2026-12-17.
 * `NET_PER_LINE_STORED`: a staff order stored before then with net unit prices and VAT rounded per line.
 */
export const SymmyAmountRuleSchema = AmountRuleSchema;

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
    'shipTogether',
    'status',
    'totalMinor',
    'totalVatMinor',
  ]),
  amountRule: SymmyAmountRuleSchema,
  createdAt: orderFields.createdAt,
  currencyCode: PricingCurrencyCodeSchema,
  customerId: orderFields.partyId,
  lines: Schema.Array(
    Schema.Struct({
      ...line.fields,
      dealerDiscount: Schema.optionalKey(
        line.fields.dealerDiscount.schema.annotate({
          description:
            'Already applied to the selected unit net (baseNetMinor). bps = hundredths of one percent. Never reapply in ABRA.',
        }),
      ),
      quantity: line.fields.quantity.annotate({
        description:
          'Quantity in `unit`, the sales unit at order time (ks, m; a decimal for m). Packs are converted before the ' +
          'order exists: 2 packs of 1 000 + 3 ks are one line of 2 003 ks. No pack count is exported.',
      }),
      sku: line.fields.sku.annotate({
        description: 'The shop variant code: the ERP item number (for AKROS the Abra store card code).',
      }),
      unit: Schema.optionalKey(
        line.fields.unit.schema.annotate({
          description: 'The sales unit `quantity` is in, at order time. Absent on lines older than unit snapshots.',
        }),
      ),
      unitPriceMinor: line.fields.unitPriceMinor.annotate({
        description:
          'NET_FIRST: net after all discounts, rounded for display. For a discounted row use totalNetMinor, not this rounded unit times quantity.',
      }),
      variantId: Schema.optionalKey(
        line.fields.variantId.schema.annotate({ description: 'The OntOS variant id, kept only for the link back.' }),
      ),
      /** The line's gross: its net plus its `totalVatMinor`. */
      totalMinor: amount,
      totalNetMinor: amount.annotate({
        description: 'Final row net after all discounts, rounded once over the quantity; includes cutting if present.',
      }),
      /**
       * `NET_FIRST`: the line's share of its rate's `vatSummary` VAT. The lines, the shipping row (`shipping.vatMinor`)
       * and the fee row add up to `totalMinor` exactly. It can differ by 0,01 from the half-up VAT of the line's own net.
       */
      totalVatMinor: amount,
    }),
  ),
  /** `false`: `unitPriceMinor` is the net unit price. `true`: an order stored with gross unit prices. */
  pricesIncludeVat: Schema.Boolean,
  shipping: Schema.optionalKey(
    Schema.Struct({
      ...orderFields.shipping.schema.fields,
      /** The net in the gross tariff: `priceMinor / (1 + vatRate / 100)`, rounded half-up. The ERP shipping row's net. */
      netMinor: amount,
      /**
       * `NET_FIRST` orders only: the VAT of the shipping row. The row keeps its tariff, so `netMinor` + `vatMinor` =
       * `priceMinor`, except when no goods line at its rate can take a rounding unit of the rate's VAT.
       */
      vatMinor: Schema.optionalKey(amount),
    }),
  ),
  totalNetMinor: amount,
  updatedAt: orderFields.updatedAt,
  /**
   * `NET_FIRST` orders only: one row per VAT rate, ascending, over every net of the order (goods lines, the shipping's
   * `netMinor`, a payment fee at 0 %). `vatMinor` = `netMinor × vatRate / 100` rounded half-up once per rate, as ABRA
   * Gen computes a document with net prices. Σ net = `totalNetMinor`, Σ VAT = `totalVatMinor`,
   * Σ (net + VAT) = `totalMinor`.
   */
  vatSummary: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        netMinor: amount,
        vatMinor: amount,
        vatRate: line.fields.vatRate,
      }),
    ),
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
  Schema.Struct({
    lines: Schema.optionalKey(ErpImportRejectedLinesSchema),
    outcome: Schema.Literal('rejected'),
    reason: ErpImportRejectionReasonSchema,
  }),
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
/** A refusal as the owner command takes it: its lines only when the report names them. */
const refusedResult = (
  request: Extract<SymmyDemoOrderErpImportRequest, { readonly outcome: 'rejected' }>,
): { readonly _tag: 'Rejected'; readonly lines?: NonNullable<typeof request.lines>; readonly reason: string } => {
  const result = { _tag: 'Rejected' as const, reason: request.reason };
  return request.lines === undefined ? result : { ...result, lines: request.lines };
};

export const symmyDemoOrderErpImportCommand = (orderId: string, request: SymmyDemoOrderErpImportRequest) => ({
  command: {
    _tag: 'RecordOrderErpImport' as const,
    orderId,
    result:
      request.outcome === 'imported'
        ? { _tag: 'Imported' as const, documentNumber: request.documentNumber }
        : refusedResult(request),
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

/**
 * A line's amounts of an order stored by an earlier rule; a line stored with a gross unit price is that gross and the net
 * in it. Stored amounts are facts: they are shown, never recomputed.
 */
const storedLineAmounts = (item: ExportLine, rule: AmountRule) => {
  const totalMinor = lineGrossMinor(item, rule);
  const totalNetMinor =
    rule === 'GROSS_FIRST_STORED' ? netOfGrossMinor(totalMinor, item.vatRate) : orderLineNetMinor(item);
  return { totalMinor, totalNetMinor, totalVatMinor: totalMinor - totalNetMinor };
};

/**
 * IDs and monetary snapshots come from the persisted order, never from the current product price or Tax. An
 * integrator rebuilds a `NET_FIRST` document with net prices from the lines' net `unitPriceMinor`, `vatRate` and
 * `quantity` plus a shipping row at `shipping.netMinor` and `shipping.vatRate`; `vatSummary` is the per-rate VAT recap
 * the document's own VAT then equals. Shipping belongs only to the order.
 */
export const mapSymmyDemoOrder = (
  order: DemoOrderExportResponse['orders'][number],
): typeof SymmyDemoOrderSchema.Type => {
  const { createdAt, lines, pricesIncludeVat, shipping, updatedAt, ...stored } = order;
  const amountRule = amountRuleOf(order);
  const netFirst = amountRule === 'NET_FIRST';
  const rows = netFirst ? orderRowsOf(order) : undefined;
  const exported = {
    ...stored,
    amountRule,
    createdAt,
    currencyCode: order.market?.currency ?? 'CZK',
    customerId: order.partyId,
    lines: lines.map((item, index) => {
      const row = rows?.lines[index];
      return {
        ...item,
        ...(row === undefined
          ? storedLineAmounts(item, amountRule)
          : { totalMinor: row.totalMinor, totalNetMinor: row.netMinor, totalVatMinor: row.vatMinor }),
      };
    }),
    pricesIncludeVat: pricesIncludeVat === true,
    totalNetMinor: order.totalMinor - order.totalVatMinor,
    updatedAt,
  };
  const shippingRow = rows?.shipping;
  const shipped =
    shipping === undefined
      ? exported
      : {
          ...exported,
          shipping:
            shippingRow === undefined
              ? { ...shipping, netMinor: shippingNetMinor(shipping) }
              : { ...shipping, netMinor: shippingNetMinor(shipping), vatMinor: shippingRow.vatMinor },
        };
  return netFirst ? { ...shipped, vatSummary: orderAmountsOf(order).vatSummary } : shipped;
};
