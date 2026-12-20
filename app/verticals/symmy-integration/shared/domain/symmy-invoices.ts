import {
  ImportOrderInvoicesPayloadSchema,
  OrderInvoiceRowSchema,
} from '@app/commerce-order-contracts/import-order-invoices';
import { SYMMY_BATCH_MAX_PLAN_ITEMS } from '@app/shared-contracts/symmy';
import { Schema } from 'effect';

const { amount, currencyCode, invoiceNumber, issuedAt, orderNumber } = OrderInvoiceRowSchema.fields;

/** One invoice issued in the ERP. The route enrollment, not the caller, supplies the record it came from. */
export const SymmyInvoiceRowSchema = Schema.Struct({ amount, currencyCode, invoiceNumber, issuedAt, orderNumber });
export type SymmyInvoiceRow = typeof SymmyInvoiceRowSchema.Type;

/** The length prefix keeps two different pairs from joining into the same text. */
export const symmyInvoiceRowKey = (row: { readonly invoiceNumber: string; readonly orderNumber: string }): string =>
  `${row.orderNumber.length}:${row.orderNumber}${row.invoiceNumber}`;

export const SymmyInvoiceRowsSchema = Schema.NonEmptyArray(SymmyInvoiceRowSchema).check(
  Schema.isMaxLength(SYMMY_BATCH_MAX_PLAN_ITEMS),
  Schema.makeFilter(
    (rows) => new Set(rows.map(symmyInvoiceRowKey)).size === rows.length || 'Two rows state the same invoice',
  ),
);
export type SymmyInvoiceRows = typeof SymmyInvoiceRowsSchema.Type;

/** The Order invoice import of one row, so that one row's outcome never depends on another's. */
export const SymmyOrderInvoiceImportIntentSchema = Schema.TaggedStruct('OrderInvoiceImport', {
  payload: ImportOrderInvoicesPayloadSchema,
});
export type SymmyOrderInvoiceImportIntent = typeof SymmyOrderInvoiceImportIntentSchema.Type;
