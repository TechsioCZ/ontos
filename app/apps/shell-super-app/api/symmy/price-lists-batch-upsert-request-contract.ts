import {
  PriceGroupDescriptionSchema,
  PriceGroupCodeSchema,
  PriceGroupInstantSchema,
  PriceGroupNameSchema,
  PriceGroupPurposeSchema,
} from '@app/price-group-catalog-contracts/price-group';
import { SymmyPriceListCodeSchema } from '@app/symmy-integration/symmy-internal-contracts';
import { SYMMY_BATCH_MAX_PLAN_ITEMS } from '@app/shared-contracts/symmy';
import { Schema } from 'effect';

import { oneRowPerPrice, SymmyPublicPriceRowSchema } from './price-row-request-fields.ts';

/**
 * A price list is a native Price Group. There is no end date, type, status, customer group or metadata: the owner
 * has no field for them. A list sent again is restated as sent: name, description, purpose, business code and start.
 * `effectiveFrom` is sent as the ERP states it; a start that has passed takes effect when the change is made, so it
 * changes nothing on a list that already started. A retired list is not edited.
 */
const SymmyPriceListSchema = Schema.Struct({
  businessCode: PriceGroupCodeSchema,
  code: SymmyPriceListCodeSchema,
  description: PriceGroupDescriptionSchema,
  effectiveFrom: PriceGroupInstantSchema,
  name: PriceGroupNameSchema,
  prices: Schema.optionalKey(Schema.Array(SymmyPublicPriceRowSchema).check(oneRowPerPrice)),
  purpose: PriceGroupPurposeSchema,
});

/**
 * The public body of `POST /price-lists/batch-upsert`. Each price list and each price is one plan item, so the
 * lists and their prices together are limited to `SYMMY_BATCH_MAX_PLAN_ITEMS`.
 */
export const SymmyPriceListsBatchRequestSchema = Schema.Struct({
  priceLists: Schema.NonEmptyArray(SymmyPriceListSchema),
}).check(
  Schema.makeFilter(({ priceLists }) =>
    priceLists.length + priceLists.reduce((total, { prices }) => total + (prices?.length ?? 0), 0) <=
    SYMMY_BATCH_MAX_PLAN_ITEMS
      ? undefined
      : `A request holds at most ${SYMMY_BATCH_MAX_PLAN_ITEMS} price lists and prices together`,
  ),
  Schema.makeFilter(({ priceLists }) =>
    new Set(priceLists.map(({ code }) => code)).size === priceLists.length ? undefined : 'Two items name the same list',
  ),
);
export type SymmyPriceListsBatchRequest = typeof SymmyPriceListsBatchRequestSchema.Type;
