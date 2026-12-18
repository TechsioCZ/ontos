import { PriceGroupRefSchema } from '@app/price-group-catalog-contracts/resources/price-group';
import { PriceRevisionIdSchema, PriceRevisionNumberSchema } from '@app/pricing-contracts/domain/price-definition';
import { PriceRefSchema } from '@app/pricing-contracts/resources/price';
import { SYMMY_BATCH_MAX_PLAN_ITEMS } from '@app/shared-contracts/symmy';
import { Schema } from 'effect';

import {
  SymmyPriceCommercialScopeSchema,
  SymmyPriceUnitBasisSchema,
  symmyPriceFields,
} from './price-request-fields.ts';

/** A new Price. `commercialScope` and `unitBasis` are required, and the price list is the request's. */
const DefinePriceSchema = Schema.Struct({
  amount: symmyPriceFields.amount,
  commercialScope: SymmyPriceCommercialScopeSchema,
  currencyCode: symmyPriceFields.currencyCode,
  effectiveFrom: symmyPriceFields.effectiveFrom,
  operation: Schema.Literal('DEFINE'),
  productId: symmyPriceFields.productId,
  unitBasis: SymmyPriceUnitBasisSchema,
  variantId: symmyPriceFields.variantId,
});

/** A value-only change of the current revision, fenced by the revision the caller last read. */
const RevisePriceSchema = Schema.Struct({
  amount: symmyPriceFields.amount,
  currencyCode: symmyPriceFields.currencyCode,
  expectedRevision: Schema.Struct({ revision: PriceRevisionNumberSchema, revisionId: PriceRevisionIdSchema }),
  operation: Schema.Literal('REVISE'),
  priceId: PriceRefSchema.fields.resourceId,
});

const trimTrailingZeros = (quantity: string) => {
  if (!quantity.includes('.')) {
    return quantity;
  }
  let end = quantity.length;
  while (quantity[end - 1] === '0') {
    end -= 1;
  }
  if (quantity[end - 1] === '.') {
    end -= 1;
  }
  return quantity.slice(0, end);
};

type PriceItem = typeof DefinePriceSchema.Type | typeof RevisePriceSchema.Type;
/** The identity a price is written under, so two items for one price are one error rather than a race. */
const identityOf = (item: PriceItem): string =>
  item.operation === 'REVISE'
    ? `REVISE:${item.priceId}`
    : [
        'DEFINE',
        item.variantId,
        item.currencyCode,
        item.commercialScope.channelId,
        item.commercialScope.marketId,
        trimTrailingZeros(item.unitBasis.quantity),
        item.unitBasis.unitId,
      ].join(':');

/** The public body of `POST /price-lists/prices/batch`: one price list per request, at least one item. */
export const SymmyPriceListPricesBatchRequestSchema = Schema.Struct({
  priceGroupId: PriceGroupRefSchema.fields.resourceId,
  prices: Schema.NonEmptyArray(Schema.Union([DefinePriceSchema, RevisePriceSchema])).check(
    Schema.isMaxLength(SYMMY_BATCH_MAX_PLAN_ITEMS),
    Schema.makeFilter((items) =>
      new Set(items.map(identityOf)).size === items.length ? undefined : 'Two items write the same price',
    ),
  ),
});
export type SymmyPriceListPricesBatchRequest = typeof SymmyPriceListPricesBatchRequestSchema.Type;
