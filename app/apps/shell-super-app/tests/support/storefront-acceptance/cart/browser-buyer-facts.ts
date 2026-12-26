import { Schema } from 'effect';

/*
 * What the Counterparty Buyer's browser journeys (E29 #1906, #1998) hand between their two halves: the Playwright specs of
 * `tests/cart-browser/cart-journeys-buyer.spec.ts`, which only watch the B2B pages of the reference Storefront, and the Effect
 * side (`browser-journeys-buyer.ts`), which owns the world and judges. The file holds the Buyers' session values, so it is
 * never evidence. The Buyers are named by the right each holds in the world.
 */

export const BuyerNameSchema = Schema.Literals([
  'first',
  'second',
  'third',
  'readOnly',
  'prepareOnly',
  'neither',
  'otherFirm',
  'retail',
  'revokeAdd',
  'revokeChange',
  'revokeRead',
]);
export type BuyerName = typeof BuyerNameSchema.Type;

export const BuyerInputSchema = Schema.Struct({
  /** The Product of the B2B page (`/b2b/product/<id>`) and the Variant that is priced for the B2B Market. */
  product: Schema.Struct({ name: Schema.String, product: Schema.String, variant: Schema.String }),
  /** The session value of each Buyer (and of the Retail customer), as the backend keeps it. */
  sessions: Schema.Record(BuyerNameSchema, Schema.String),
});
export const BuyerInputJson = Schema.fromJsonString(BuyerInputSchema);
