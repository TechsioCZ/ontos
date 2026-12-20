import { SymmyItemOutcomeSchema } from '@app/shared-contracts/symmy';
import { Schema } from 'effect';

/**
 * The public body of `PUT /invoices/batch`: one result per submitted row, in request order. `orderNumber` and
 * `invoiceNumber` repeat the submitted row. A row naming an order number no order has is not accepted: nothing of it
 * is stored.
 */
export const SymmyInvoicesBatchResponseSchema = Schema.Struct({
  items: Schema.NonEmptyArray(
    Schema.Struct({
      ...SymmyItemOutcomeSchema.fields,
      invoiceNumber: Schema.String,
      orderNumber: Schema.String,
      outcome: Schema.Literals(['accepted', 'partial', 'not_accepted', 'indeterminate']),
    }),
  ),
});
