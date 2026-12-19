/**
 * Which owner supplied a value of a public answer (#1421: "který owner jej dodal"). A provenance member names, per
 * component of the answer, the owner capability whose answer the value is: a component no owner answered, such as a
 * price or availability that could not be verified, has no entry, so an entry is never a claim about an edge default.
 * Capabilities are the owner operations the route inventory lists for the same route.
 */
import { Schema } from 'effect';

export const STOREFRONT_OWNER_CAPABILITIES = {
  availability: 'commerce.availability.api.current-availability',
  price: 'commerce.pricing.api.current-pricing-decision',
  priceQuantity: 'commerce.catalog.api.quantity-preparation',
  product: 'commerce.catalog.api.customer-product-detail',
  visibility: 'commerce.assortment.api.storefront-product-visibility',
} as const;

/**
 * `price` is Pricing for an amount and for every outcome Pricing states, and Catalog's quantity preparation when
 * Catalog found the asked quantity unpriceable; it is absent when the price was not verified.
 */
const priceSupplier = Schema.Literals([
  STOREFRONT_OWNER_CAPABILITIES.price,
  STOREFRONT_OWNER_CAPABILITIES.priceQuantity,
]);
const visibility = Schema.Literal(STOREFRONT_OWNER_CAPABILITIES.visibility);

/** `product` holds the Product and Variant facts, `visibility` that the Product is shown publicly. */
export const StorefrontProductProvenanceSchema = Schema.Struct({
  product: Schema.Literal(STOREFRONT_OWNER_CAPABILITIES.product),
  visibility,
});
export type StorefrontProductProvenance = typeof StorefrontProductProvenanceSchema.Type;

export const StorefrontPriceProvenanceSchema = Schema.Struct({
  price: Schema.optionalKey(priceSupplier),
  visibility,
});
export type StorefrontPriceProvenance = typeof StorefrontPriceProvenanceSchema.Type;

/** `availability` is Availability's own conclusion; it is absent when the availability was not verified. */
export const StorefrontAvailabilityProvenanceSchema = Schema.Struct({
  availability: Schema.optionalKey(Schema.Literal(STOREFRONT_OWNER_CAPABILITIES.availability)),
  visibility,
});
export type StorefrontAvailabilityProvenance = typeof StorefrontAvailabilityProvenanceSchema.Type;

/**
 * The owners of the anonymous answers of a public B2B Channel (ADR-0038, proposed amendment): the price Pricing states
 * to anyone and the availability Availability states of the public offer. No buyer's decision takes part.
 */
export const STOREFRONT_PUBLIC_B2B_OWNER_CAPABILITIES = {
  availability: 'commerce.availability.api.publication-availability',
  price: 'commerce.pricing.api.public-offer-price',
} as const;

export const StorefrontPublicB2bPriceProvenanceSchema = Schema.Struct({
  price: Schema.optionalKey(
    Schema.Literals([STOREFRONT_PUBLIC_B2B_OWNER_CAPABILITIES.price, STOREFRONT_OWNER_CAPABILITIES.priceQuantity]),
  ),
  visibility,
});
export type StorefrontPublicB2bPriceProvenance = typeof StorefrontPublicB2bPriceProvenanceSchema.Type;

export const StorefrontPublicB2bAvailabilityProvenanceSchema = Schema.Struct({
  availability: Schema.optionalKey(Schema.Literal(STOREFRONT_PUBLIC_B2B_OWNER_CAPABILITIES.availability)),
  visibility,
});
