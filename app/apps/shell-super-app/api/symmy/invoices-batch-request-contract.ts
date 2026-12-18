import { PricingCurrencyCodeSchema } from '@app/pricing-contracts/domain/currency-support';
import { SYMMY_BATCH_MAX_PLAN_ITEMS } from '@app/shared-contracts/symmy';
import { DateTime, Option, Schema, SchemaGetter } from 'effect';

const boundedText = Schema.String.check(Schema.isTrimmed(), Schema.isMinLength(1), Schema.isMaxLength(300));

const decodedDate = Schema.String.check(
  Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/u),
  // The round trip refuses days such as 30 February, which parsing would roll over.
  Schema.makeFilter(
    (value) =>
      Option.exists(DateTime.make(value), (date) => DateTime.formatIsoDateUtc(date) === value) ||
      'Expected a calendar date',
  ),
).pipe(
  Schema.decodeTo(Schema.toType(Schema.DateTimeUtc), {
    decode: SchemaGetter.transform(DateTime.makeUnsafe),
    encode: SchemaGetter.transform(DateTime.formatIsoDateUtc),
  }),
);
/** A `YYYY-MM-DD` calendar date, kept exactly as written. */
const calendarDate = Schema.toEncoded(decodedDate);

/**
 * The invoice total as a plain decimal. A credit note is an invoice with a negative total, so the sign is allowed;
 * the digits follow the precision the price decimals use.
 */
const invoiceAmount = Schema.String.check(Schema.isPattern(/^-?(?:0|[1-9]\d{0,28})(?:\.\d{1,9})?$/u));

/** The length prefix keeps two different pairs from joining into the same text. */
export const symmyInvoiceRowKey = ({
  invoiceNumber,
  orderNumber,
}: {
  readonly invoiceNumber: string;
  readonly orderNumber: string;
}): string => `${orderNumber.length}:${orderNumber}${invoiceNumber}`;

/** One invoice issued in the ERP, keyed by the order number and the invoice number together. */
const SymmyPublicInvoiceRowSchema = Schema.Struct({
  amount: invoiceAmount,
  currencyCode: PricingCurrencyCodeSchema,
  invoiceNumber: boundedText,
  issuedAt: calendarDate,
  orderNumber: boundedText,
});

/** The public body of `PUT /invoices/batch`: a list of invoices, never a document. */
export const SymmyInvoicesBatchRequestSchema = Schema.Struct({
  invoices: Schema.NonEmptyArray(SymmyPublicInvoiceRowSchema).check(
    Schema.isMaxLength(SYMMY_BATCH_MAX_PLAN_ITEMS),
    Schema.makeFilter((rows) =>
      new Set(rows.map(symmyInvoiceRowKey)).size === rows.length ? undefined : 'Two items write the same invoice',
    ),
  ),
});
export type SymmyInvoicesBatchRequest = typeof SymmyInvoicesBatchRequestSchema.Type;
