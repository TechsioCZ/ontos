import { DateTime, Option, Schema, SchemaGetter } from 'effect';

/** The order number Commerce Order assigns at commitment: a zero-padded decimal that never changes. */
export const OrderNumberSchema = Schema.String.check(Schema.isPattern(/^\d{10}$/u));

/** Printable text without control characters, so that every admitted value can be stored. */
const identifier = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(200),
  Schema.isPattern(/^[^\p{Cc}]+$/u),
);
export const OrderInvoiceNumberSchema = identifier;
export const OrderInvoiceIdentifierSchema = identifier;

const decodedDate = Schema.String.check(
  Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/u),
  Schema.makeFilter(
    (value) =>
      Option.exists(DateTime.make(value), (date) => DateTime.formatIsoDateUtc(date) === value) ||
      'must be a calendar date',
  ),
).pipe(
  Schema.decodeTo(Schema.toType(Schema.DateTimeUtc), {
    decode: SchemaGetter.transform(DateTime.makeUnsafe),
    encode: SchemaGetter.transform(DateTime.formatIsoDateUtc),
  }),
);

/** A calendar date as the ERP states it, without a time or zone, kept exactly as written. */
export const OrderInvoiceDateSchema = Schema.toEncoded(decodedDate);

/** An exact decimal; negative for a credit note. */
export const OrderInvoiceAmountSchema = Schema.String.check(Schema.isPattern(/^-?(?:0|[1-9]\d{0,17})(?:\.\d{1,6})?$/u));
export const OrderInvoiceCurrencyCodeSchema = Schema.String.check(Schema.isPattern(/^[A-Z]{3}$/u));
