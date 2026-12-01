/**
 * The public price of one exact Variant, quantity and Unit, for display only (ADR-0035): no Quotation, reservation,
 * Tax or Order commitment. Without a Current Pricing decision there is no amount, never a zero or an estimate.
 */
import { Schema } from 'effect';

const selector = Schema.String.check(Schema.isUUID(), Schema.isLowercased());
const unitSelector = Schema.toEncoded(selector.pipe(Schema.brand('ProductUnitId')));
const variantSelector = Schema.toEncoded(selector.pipe(Schema.brand('VariantId')));
/** A positive exact decimal in the stated Unit; it is never rounded or converted. */
export const StorefrontExactQuantitySchema = Schema.String.check(
  Schema.isMaxLength(40),
  Schema.isPattern(/^(?=.*[1-9])(?:0|[1-9]\d{0,17})(?:\.\d{1,9})?$/u),
);
export const StorefrontCurrencyCodeSchema = Schema.String.check(Schema.isPattern(/^[A-Z]{3}$/u));
const amount = Schema.String.check(Schema.isMaxLength(80), Schema.isPattern(/^(?:0|[1-9]\d*)(?:\.\d+)?$/u));
const instant = Schema.toEncoded(Schema.DateTimeUtcFromString);

const asked = {
  authority: Schema.Literal('DISPLAY_ONLY'),
  quantity: StorefrontExactQuantitySchema,
  unitId: unitSelector,
  variantId: variantSelector,
} as const;

/** `NO_PRICE`: Pricing holds none for this purchase. `INDETERMINATE`: it cannot be verified now. */
export const StorefrontPriceSchema = Schema.Union([
  Schema.Struct({
    ...asked,
    /** The total of the asked quantity, before Tax. */
    amount,
    currencyCode: StorefrontCurrencyCodeSchema,
    evaluatedAt: instant,
    outcome: Schema.Literal('PRICED'),
    taxBasis: Schema.Literal('PRE_TAX'),
  }),
  Schema.Struct({ ...asked, outcome: Schema.Literals(['NO_PRICE', 'INDETERMINATE']) }),
]);
export type StorefrontPrice = typeof StorefrontPriceSchema.Type;
