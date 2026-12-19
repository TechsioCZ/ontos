import { SymmyPriceListCodeSchema } from '@app/symmy-integration/symmy-internal-contracts';
import { SYMMY_BATCH_MAX_PLAN_ITEMS } from '@app/shared-contracts/symmy';
import { Schema } from 'effect';

import { oneRowPerPrice, SymmyPublicPriceRowSchema } from './price-row-request-fields.ts';

/** The public body of `POST /price-lists/prices/batch`: one price list per request, at least one price. */
export const SymmyPriceListPricesBatchRequestSchema = Schema.Struct({
  priceListCode: SymmyPriceListCodeSchema,
  prices: Schema.NonEmptyArray(SymmyPublicPriceRowSchema).check(
    Schema.isMaxLength(SYMMY_BATCH_MAX_PLAN_ITEMS),
    oneRowPerPrice,
  ),
});
export type SymmyPriceListPricesBatchRequest = typeof SymmyPriceListPricesBatchRequestSchema.Type;
