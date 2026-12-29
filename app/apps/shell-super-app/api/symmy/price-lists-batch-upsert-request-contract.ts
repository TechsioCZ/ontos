import {
  PriceGroupDescriptionSchema,
  PriceGroupCodeSchema,
  PriceGroupInstantSchema,
  PriceGroupNameSchema,
  PriceGroupPurposeSchema,
} from '@app/price-group-catalog-contracts/price-group';
import { SymmyPriceListCodeSchema } from '@app/symmy-integration/symmy-internal-contracts';
import { Schema } from 'effect';

import {
  SymmyPriceCommercialScopeSchema,
  SymmyPriceUnitBasisSchema,
  symmyPriceFields,
} from './price-request-fields.ts';

/**
 * A price in the price list of its item. The price identity needs an exact commercial scope and unit basis, and
 * the route context carries neither a channel, a market nor a unit, so a price without them is refused (400)
 * instead of being given a default.
 */
const SymmyNewPriceSchema = Schema.Struct({
  ...symmyPriceFields,
  commercialScope: SymmyPriceCommercialScopeSchema,
  unitBasis: SymmyPriceUnitBasisSchema,
});

/**
 * A price list is a native Price Group and is only ever created here. There is no end date, type, status,
 * customer group or metadata: the owner has no field for them.
 */
const SymmyPriceListSchema = Schema.Struct({
  businessCode: PriceGroupCodeSchema,
  code: SymmyPriceListCodeSchema,
  description: PriceGroupDescriptionSchema,
  effectiveFrom: PriceGroupInstantSchema,
  name: PriceGroupNameSchema,
  prices: SymmyNewPriceSchema.pipe(Schema.Array, Schema.optionalKey),
  purpose: PriceGroupPurposeSchema,
});

/** The public body of `POST /price-lists/batch-upsert`: any number of price lists, each with any number of prices. */
export const SymmyPriceListsBatchRequestSchema = Schema.Struct({
  priceLists: Schema.NonEmptyArray(SymmyPriceListSchema),
});
export type SymmyPriceListsBatchRequest = typeof SymmyPriceListsBatchRequestSchema.Type;
