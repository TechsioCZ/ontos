import { PriceGroupInstantSchema } from '@app/price-group-catalog-contracts/price-group';
import { SymmyPriceRowSchema } from '@app/symmy-integration/symmy-internal-contracts';
import { Schema } from 'effect';

const scaled = (decimal: string): bigint => {
  const [whole = '0', fraction = ''] = decimal.split('.');
  return BigInt(`${whole}${fraction.padEnd(9, '0')}`);
};
/** The same rule the vertical's price row states; the Shell may import its fields but not its functions. */
export const amountWithVatNotLower = Schema.makeFilter(
  ({ amount, amountWithVat }: { readonly amount: string; readonly amountWithVat?: string }) =>
    amountWithVat === undefined || scaled(amountWithVat) >= scaled(amount)
      ? undefined
      : 'amountWithVat cannot be lower than amount',
);

/**
 * One price as both price routes take it: the stock card code and the money, no OntOS id and no OntOS state. `amount`
 * is without VAT and is the price Pricing stores; `amountWithVat`, when the ERP has it, is kept with the price as what
 * the source asserted and is never lower than `amount`. The selling legal entity, channel, market and unit basis come
 * from the route. A date may come with or without milliseconds and is passed on in the owner's canonical form: a date
 * ahead schedules the amount, a date that has passed or no date changes the price at once.
 */
export const SymmyPublicPriceRowSchema = Schema.Struct({
  ...SymmyPriceRowSchema.fields,
  effectiveFrom: Schema.optionalKey(PriceGroupInstantSchema),
}).check(amountWithVatNotLower);

/** A price list holds one price per variant and currency at the route's scope, so two rows for one would race. */
export const oneRowPerPrice = Schema.makeFilter(
  (rows: readonly { readonly currencyCode: string; readonly sku: string }[]) =>
    new Set(rows.map(({ currencyCode, sku }) => `${currencyCode}\u0000${sku}`)).size === rows.length
      ? undefined
      : 'Two items write the same price',
);
