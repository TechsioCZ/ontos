import { SymmyItemOutcomeSchema } from '@app/shared-contracts/symmy';
import { SymmyStockRowSchema, SymmyStockRowsSchema } from '@app/symmy-integration/symmy-internal-contracts';
import type { SymmyStockRows } from '@app/symmy-integration/symmy-internal-contracts';
import { DateTime, Result, Schema } from 'effect';

import type { SymmyStockBatchRequest } from './stock-batch-request-contract.ts';

/**
 * The public body of `PUT /inventory/stock/batch`: one result per submitted row, in request order.
 * `sku` and `locationKey` repeat the submitted row, so a result matches by key as well as by position.
 */
export const SymmyStockBatchResponseSchema = Schema.Struct({
  items: Schema.NonEmptyArray(
    Schema.Struct({
      ...SymmyItemOutcomeSchema.fields,
      locationKey: SymmyStockRowSchema.fields.locationKey,
      outcome: Schema.Literals(['accepted', 'partial', 'not_accepted', 'indeterminate']),
      sku: SymmyStockRowSchema.fields.itemKey,
    }),
  ),
});

/**
 * The public rows as the owner admission receives them: exactly what the caller sent, so the owner compares the
 * same intent on a replay. It derives the unit, the missing ordering evidence and every scope fact itself.
 */
export const mapSymmyStockBatchRequest = ({ stock }: SymmyStockBatchRequest): SymmyStockRows =>
  Result.getOrThrow(
    Schema.decodeUnknownResult(SymmyStockRowsSchema)(
      stock.map(({ businessObservedAt, sku, ...row }) => {
        const ownerRow = { ...row, itemKey: sku };
        if (businessObservedAt !== undefined) {
          Object.assign(ownerRow, { businessObservedAt: DateTime.formatIso(businessObservedAt) });
        }
        return ownerRow;
      }),
    ),
  );
