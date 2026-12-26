import { StorefrontSelectorSchema } from '@app/commerce-storefront-api-contracts/retail-address';
import { Schema } from 'effect';

/** A public id: a UUID the owners issued, and nothing the page makes up. */
const id = StorefrontSelectorSchema;

/**
 * What the backend tells the B2B product page of one Product. The price is the PUBLIC price of the offer (Pricing states
 * it to anybody; no Price Group, contract or buyer price): `taxInclusive` is the same quantity with Tax as the owners state
 * it, present only when they stated it. An outcome that carries no amount is `NO_AMOUNT`, never a zero.
 */
export const B2bPriceWireSchema = Schema.Union([
  Schema.Struct({
    amount: Schema.String,
    currencyCode: Schema.String,
    kind: Schema.Literal('PRICED'),
    taxInclusive: Schema.optionalKey(Schema.Struct({ amount: Schema.String, currencyCode: Schema.String })),
  }),
  Schema.Struct({ kind: Schema.Literal('NO_AMOUNT') }),
]);

export const B2bProductWireSchema = Schema.Struct({
  product: Schema.Struct({
    description: Schema.optionalKey(Schema.String),
    name: Schema.optionalKey(Schema.String),
    productId: id,
    variants: Schema.Array(
      Schema.Struct({
        id,
        label: Schema.optionalKey(Schema.String),
        unitId: Schema.optionalKey(id),
        unitLabel: Schema.optionalKey(Schema.String),
      }),
    ),
  }),
  selected: Schema.optionalKey(
    Schema.Struct({
      availability: Schema.optionalKey(Schema.Literals(['AVAILABLE', 'INDETERMINATE', 'UNAVAILABLE'])),
      price: Schema.optionalKey(B2bPriceWireSchema),
      quantity: Schema.String,
      unitId: id,
      variantId: id,
    }),
  ),
});
export type B2bProductWire = typeof B2bProductWireSchema.Type;
export type B2bPriceWire = typeof B2bPriceWireSchema.Type;
