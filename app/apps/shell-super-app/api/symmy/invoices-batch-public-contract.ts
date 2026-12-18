import { stableUuid } from '@app/core-runtime/access/catalog';
import { summarizeSymmyItemOutcome, SymmyItemOutcomeSchema } from '@app/shared-contracts/symmy';
import { Array as EffectArray, Result, Schema } from 'effect';

import { symmyInvoiceRowKey } from './invoices-batch-request-contract.ts';
import type { SymmyInvoicesBatchRequest } from './invoices-batch-request-contract.ts';

/**
 * The public body of `PUT /invoices/batch`: one result per submitted row, in request order.
 * `orderNumber` and `invoiceNumber` repeat the submitted row.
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

/**
 * No owner stores invoices yet, so no row is ever accepted. An invoice belongs to an order, so the order module is
 * named as the owner that has not activated the capability.
 */
const answerRow = (row: SymmyInvoicesBatchRequest['invoices'][number]) => {
  const item = Result.getOrThrow(
    Schema.decodeUnknownResult(SymmyItemOutcomeSchema)({
      effects: [{ owner: 'commerce.order', reason: 'owner_not_activated', status: 'unsupported' }],
      itemId: stableUuid(`ontos.shell.symmy.invoice:${symmyInvoiceRowKey(row)}`),
    }),
  );
  const { invoiceNumber, orderNumber } = row;
  return { ...item, invoiceNumber, orderNumber, outcome: summarizeSymmyItemOutcome(item) };
};

export const answerSymmyInvoicesBatch = ({
  invoices,
}: SymmyInvoicesBatchRequest): typeof SymmyInvoicesBatchResponseSchema.Type => ({
  items: EffectArray.map<SymmyInvoicesBatchRequest['invoices'], ReturnType<typeof answerRow>>(answerRow)(invoices),
});
