import { PriceGroupInstantSchema } from '@app/price-group-catalog-contracts/price-group';
import { SymmyPriceRowSchema } from '@app/symmy-integration/symmy-internal-contracts';
import { Schema } from 'effect';

/**
 * One price as both price routes take it: the stock card code and the money, no OntOS id and no OntOS state. The
 * selling legal entity, channel, market and unit basis come from the route. A date may come with or without
 * milliseconds and is passed on in the owner's canonical form.
 */
export const SymmyPublicPriceRowSchema = Schema.Struct({
  ...SymmyPriceRowSchema.fields,
  effectiveFrom: Schema.optionalKey(PriceGroupInstantSchema),
});

/** A price list holds one price per variant and currency at the route's scope, so two rows for one would race. */
export const oneRowPerPrice = Schema.makeFilter(
  (rows: readonly { readonly currencyCode: string; readonly sku: string }[]) =>
    new Set(rows.map(({ currencyCode, sku }) => `${currencyCode}\u0000${sku}`)).size === rows.length
      ? undefined
      : 'Two items write the same price',
);
