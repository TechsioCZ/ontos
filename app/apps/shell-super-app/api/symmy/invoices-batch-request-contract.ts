import { PricingCurrencyCodeSchema } from '@app/pricing-contracts/domain/currency-support';
import { SYMMY_BATCH_MAX_PLAN_ITEMS } from '@app/shared-contracts/symmy';
import { SymmyInvoiceRowSchema } from '@app/symmy-integration/symmy-internal-contracts';
import { Schema } from 'effect';

const { amount, invoiceNumber, issuedAt, orderNumber } = SymmyInvoiceRowSchema.fields;

/** The length prefix keeps two different pairs from joining into the same text. */
const invoiceKey = (row: { readonly invoiceNumber: string; readonly orderNumber: string }): string =>
  `${row.orderNumber.length}:${row.orderNumber}${row.invoiceNumber}`;

/** One invoice issued in the ERP, keyed by the order number and the invoice number together. */
const SymmyPublicInvoiceRowSchema = Schema.Struct({
  /** The invoice total as a plain decimal; a credit note has a negative total. */
  amount,
  currencyCode: PricingCurrencyCodeSchema,
  invoiceNumber: invoiceNumber.check(Schema.isTrimmed()),
  /** A `YYYY-MM-DD` calendar date, kept exactly as written. */
  issuedAt,
  orderNumber: orderNumber.check(Schema.isTrimmed()),
});

/** The public body of `PUT /invoices/batch`: a list of invoices, never a document. */
export const SymmyInvoicesBatchRequestSchema = Schema.Struct({
  invoices: Schema.NonEmptyArray(SymmyPublicInvoiceRowSchema).check(
    Schema.isMaxLength(SYMMY_BATCH_MAX_PLAN_ITEMS),
    Schema.makeFilter((rows) =>
      new Set(rows.map(invoiceKey)).size === rows.length ? undefined : 'Two items write the same invoice',
    ),
  ),
});
export type SymmyInvoicesBatchRequest = typeof SymmyInvoicesBatchRequestSchema.Type;
