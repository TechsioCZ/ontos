// Public contract adapted from the generated commerce.order Action.
import { SYMMY_BATCH_MAX_PLAN_ITEMS } from '@app/shared-contracts/symmy';
import { Schema } from 'effect';

import {
  OrderInvoiceAmountSchema,
  OrderInvoiceCurrencyCodeSchema,
  OrderInvoiceDateSchema,
  OrderInvoiceIdentifierSchema,
  OrderInvoiceNumberSchema,
} from '../domain/order-invoice.ts';

/** The ERP record the invoice came from. */
export const OrderInvoiceSourceSchema = Schema.Struct({
  issuerId: OrderInvoiceIdentifierSchema,
  recordId: OrderInvoiceIdentifierSchema,
  recordNamespace: OrderInvoiceIdentifierSchema,
  routeScope: OrderInvoiceIdentifierSchema,
});

export const OrderInvoiceRowSchema = Schema.Struct({
  amount: OrderInvoiceAmountSchema,
  currencyCode: OrderInvoiceCurrencyCodeSchema,
  invoiceNumber: OrderInvoiceNumberSchema,
  issuedAt: OrderInvoiceDateSchema,
  // Any bounded text: a number no committed Order has is answered per row, not refused with the batch.
  orderNumber: OrderInvoiceIdentifierSchema,
  source: OrderInvoiceSourceSchema,
});
export type OrderInvoiceRow = typeof OrderInvoiceRowSchema.Type;

export const ImportOrderInvoicesPayloadSchema = Schema.Struct({
  invoices: Schema.Array(OrderInvoiceRowSchema).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(SYMMY_BATCH_MAX_PLAN_ITEMS),
  ),
});
export type ImportOrderInvoicesPayload = typeof ImportOrderInvoicesPayloadSchema.Type;

export const OrderInvoiceImportOutcomeSchema = Schema.Literals(['CREATED', 'UPDATED', 'UNCHANGED', 'ORDER_NOT_FOUND']);
export type OrderInvoiceImportOutcome = typeof OrderInvoiceImportOutcomeSchema.Type;

/** One entry per requested row, in request order. */
export const ImportOrderInvoicesResultSchema = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      invoiceNumber: OrderInvoiceNumberSchema,
      orderNumber: OrderInvoiceIdentifierSchema,
      outcome: OrderInvoiceImportOutcomeSchema,
    }),
  ),
});
export type ImportOrderInvoicesResult = typeof ImportOrderInvoicesResultSchema.Type;

export class OrderInvoiceImportRejected extends Schema.TaggedError<OrderInvoiceImportRejected>()(
  'OrderInvoiceImportRejected',
  {
    code: Schema.Literals(['order_invoice_permission_denied', 'order_invoice_unavailable']),
    reason: Schema.String,
  },
) {}
