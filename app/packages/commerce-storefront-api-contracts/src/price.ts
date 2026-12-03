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

/**
 * How the storefront asks Pricing for one display price (ADR-0035): the authority of the answer, the Tax boundary it is
 * stated in, the one line it occupies and the quantity its Unit basis counts, which is one Unit. The contract owns
 * them, so the edge states nothing about the price of its own.
 */
export const STOREFRONT_DISPLAY_PRICE_REQUEST = {
  authority: 'DISPLAY_ONLY',
  monetaryBoundary: 'PRE_TAX',
  occurrenceId: 'storefront-display',
  pricingBasisQuantity: '1',
} as const;

const asked = {
  authority: Schema.Literal(STOREFRONT_DISPLAY_PRICE_REQUEST.authority),
  quantity: StorefrontExactQuantitySchema,
  unitId: unitSelector,
  variantId: variantSelector,
} as const;

/**
 * Pricing's own outcome, kept apart: `NO_PRICE` Pricing holds none for this purchase, `INDETERMINATE` it cannot be
 * verified now, `STALE` the price it held is no longer Current, `CONFIGURATION_ERROR` Pricing is not configured to
 * price it, `CONFLICT` its Current state contradicts itself. None of them carries an amount.
 */
export const StorefrontPriceSchema = Schema.Union([
  Schema.Struct({
    ...asked,
    /** The total of the asked quantity, before Tax. */
    amount,
    currencyCode: StorefrontCurrencyCodeSchema,
    /** The instant Pricing states it decided; for an owner that states none, the operation time Pricing was asked to decide at. */
    evaluatedAt: instant,
    outcome: Schema.Literal('PRICED'),
    taxBasis: Schema.Literal(STOREFRONT_DISPLAY_PRICE_REQUEST.monetaryBoundary),
  }),
  Schema.Struct({
    ...asked,
    outcome: Schema.Literals(['NO_PRICE', 'INDETERMINATE', 'STALE', 'CONFIGURATION_ERROR', 'CONFLICT']),
  }),
]);
export type StorefrontPrice = typeof StorefrontPriceSchema.Type;
