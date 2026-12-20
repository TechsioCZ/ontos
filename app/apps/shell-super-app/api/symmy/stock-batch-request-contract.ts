import { InventorySourceAssertionProposalSchema } from '@app/inventory/source-assertion';
import { SymmyStockRowSchema } from '@app/symmy-integration/symmy-internal-contracts';
import { SYMMY_BATCH_MAX_PLAN_ITEMS } from '@app/shared-contracts/symmy';
import { Schema } from 'effect';

const row = SymmyStockRowSchema.fields;

/**
 * One absolute on-hand figure for one ERP stock card (`sku`) at one ERP warehouse (`locationKey`).
 * The unit, the identifier kinds and the whole route scope come from the route enrollment, never from the caller.
 * No field is nullable and a reserved quantity does not exist. A row without `businessObservedAt` whose quantity
 * Inventory already holds from this source changes nothing.
 *
 * The ordering evidence is optional. What is not sent is derived from the first admission of the request, so a
 * replay of one Idempotency-Key is the same request: `businessObservedAt` is that instant, `revision` is the
 * observed instant in epoch milliseconds, and `sourceReference` names the row keys and the revision. A sent
 * `revision` must be a decimal that increases with every newer figure, and a sent `sourceReference` must name
 * this one figure, not the stock card. Either one needs `businessObservedAt`: without it a re-sent figure would
 * carry a new observation time and contradict itself. Mixing sent and derived revisions for one position is the
 * caller's choice.
 */
const SymmyPublicStockRowSchema = Schema.Struct({
  businessObservedAt: Schema.optionalKey(Schema.DateTimeUtcFromString),
  locationKey: row.locationKey,
  quantity: InventorySourceAssertionProposalSchema.fields.quantity.fields.amount,
  revision: row.revision,
  sku: row.itemKey,
  sourceReference: row.sourceReference,
}).check(
  Schema.makeFilter(
    ({ businessObservedAt, revision, sourceReference }) =>
      businessObservedAt !== undefined ||
      (revision === undefined && sourceReference === undefined) ||
      'A sent revision or source reference needs its businessObservedAt',
  ),
);

/** The public body of `PUT /inventory/stock/batch`: one or more rows within one plan, one row for a card and warehouse. */
export const SymmyStockBatchRequestSchema = Schema.Struct({
  stock: Schema.NonEmptyArray(SymmyPublicStockRowSchema).check(
    Schema.isMaxLength(SYMMY_BATCH_MAX_PLAN_ITEMS),
    Schema.makeFilter(
      (rows) =>
        new Set(rows.map(({ locationKey, sku }) => `${sku.length}:${sku}${locationKey}`)).size === rows.length ||
        'Two rows state the same stock card and warehouse',
    ),
  ),
});
export type SymmyStockBatchRequest = typeof SymmyStockBatchRequestSchema.Type;
