import { Schema } from 'effect';
import { StorefrontNoticesSchema } from './notices.ts';
import { StorefrontExactQuantitySchema as quantity, StorefrontPriceSchema } from './price.ts';
import {
  StorefrontAvailabilityProvenanceSchema,
  StorefrontPriceProvenanceSchema,
  StorefrontProductProvenanceSchema,
} from './provenance.ts';

/** The most Products one page lists, and how many it lists when the storefront states no `limit`. */
export const STOREFRONT_PRODUCT_PAGE_MAXIMUM = 50;
export const STOREFRONT_PRODUCT_PAGE_DEFAULT = 24;
/** The most Variants the detail of one Product lists; a Variant not among them is not known to be absent. */
export const STOREFRONT_PRODUCT_VARIANT_MAXIMUM = 200;

/**
 * A public identifier is a lower-case UUID selector the owners check; it grants nothing. Anything else, including a
 * UUID-shaped text with no UUID version and variant, identifies nothing and is an invalid request.
 */
const selector = Schema.String.check(Schema.isUUID(), Schema.isLowercased());
const marketSelector = Schema.toEncoded(selector.pipe(Schema.brand('MarketId')));
const productSelector = Schema.toEncoded(selector.pipe(Schema.brand('ProductId')));
const packageOptionSelector = Schema.toEncoded(selector.pipe(Schema.brand('PackageOptionId')));
export const STOREFRONT_PACKAGE_OPTION_MAXIMUM = 100;
const variantSelector = Schema.toEncoded(selector.pipe(Schema.brand('VariantId')));
/** Matched exactly against stored Product texts; no fallback language is substituted. */
const locale = Schema.String.check(Schema.isMinLength(2), Schema.isMaxLength(64), Schema.isTrimmed());
/** Opaque: sealed by this edge for the exact storefront, company, Channel, locale and Market selector it answered. */
const pageCursor = Schema.String.check(Schema.isMaxLength(512), Schema.isPattern(/^[\w-]+$/u));
const text = (maximum: number) => Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(maximum));
const unitSelector = Schema.toEncoded(selector.pipe(Schema.brand('ProductUnitId')));
const instant = Schema.toEncoded(Schema.DateTimeUtcFromString);
/** The selectors of an exact purchase, shared by the routes that ask about one. */
export const storefrontPurchaseSelectors = {
  locale,
  marketId: marketSelector,
  packageOptionId: packageOptionSelector,
  productId: productSelector,
  quantity,
  unitId: unitSelector,
  variantId: variantSelector,
} as const;

/** The accepted query selectors; an undeclared one is refused. */
export const StorefrontProductsListQuerySchema = Schema.Struct({
  cursor: Schema.optionalKey(pageCursor),
  limit: Schema.optionalKey(
    Schema.NumberFromString.check(
      Schema.isInt(),
      Schema.isBetween({ maximum: STOREFRONT_PRODUCT_PAGE_MAXIMUM, minimum: 1 }),
    ),
  ),
  locale,
  marketId: Schema.optionalKey(marketSelector),
});
export type StorefrontProductsListQuery = typeof StorefrontProductsListQuerySchema.Type;

/** The customer-safe fields of a Product. `name` is absent exactly when the notice states a missing translation. */
const productFields = {
  description: Schema.optionalKey(text(4000)),
  locale,
  name: Schema.optionalKey(text(240)),
  notices: StorefrontNoticesSchema,
  productId: productSelector,
};
export const ProductDestinationSchema = Schema.Struct({
  productId: productSelector,
  url: Schema.String.check(Schema.isMaxLength(2400), Schema.isPattern(/^https?:\/\//u)),
});
const product = Schema.Struct({ ...productFields, url: Schema.optionalKey(ProductDestinationSchema.fields.url) });
export type StorefrontProduct = typeof product.Type;

/**
 * The public list answer: allowlisted fields only, no price and no availability. The list is never a complete or counted
 * set of the visible Products. A page lists up to `limit` of them and carries `nextCursor` only when the edge found a
 * further one. One request examines a bounded number of candidates: when that budget ends before the page is full or
 * the end of the visible Products is proven, the whole request is a declared error, never a short page or a cursor.
 */
export const StorefrontProductsListResponseSchema = Schema.Struct({
  channel: Schema.Literal('B2C'),
  items: Schema.Array(product).check(Schema.isMaxLength(STOREFRONT_PRODUCT_PAGE_MAXIMUM)),
  listing: Schema.Literal('NOT_EXHAUSTIVE'),
  nextCursor: Schema.optionalKey(pageCursor),
  visibilityContext: Schema.Literal('PUBLIC'),
});
export type StorefrontProductsListResponse = typeof StorefrontProductsListResponseSchema.Type;

/** The accepted query selectors; an undeclared one is refused. */
export const StorefrontProductsDetailQuerySchema = Schema.Struct({
  locale,
  marketId: Schema.optionalKey(marketSelector),
});
export type StorefrontProductsDetailQuery = typeof StorefrontProductsDetailQuerySchema.Type;

/** The public answer: allowlisted fields only. A listed Variant is not thereby purchasable or available. */
export const StorefrontProductsDetailResponseSchema = Schema.Struct({
  channel: Schema.Literal('B2C'),
  ...productFields,
  /** The owner capability each component of this answer comes from. */
  provenance: StorefrontProductProvenanceSchema,
  /**
   * The recorded active Variants, none when Catalog verifies that none is recorded. `unitId` is what the price and the
   * availability of the Variant are asked with; without one, neither can be asked. `unitLabel` is that Unit's own label
   * and `name` the Variant's name in exactly the requested locale: both are absent where Catalog holds none, and a name
   * is never another language's.
   */
  variants: Schema.Array(
    Schema.Struct({
      name: Schema.optionalKey(text(240)),
      packageOptions: Schema.optionalKey(
        Schema.Array(
          Schema.Struct({
            name: Schema.optionalKey(text(240)),
            packageOptionId: packageOptionSelector,
            unitId: Schema.optionalKey(unitSelector),
            unitLabel: Schema.optionalKey(text(240)),
          }),
        ).check(Schema.isMaxLength(STOREFRONT_PACKAGE_OPTION_MAXIMUM)),
      ),
      unitId: Schema.optionalKey(unitSelector),
      unitLabel: Schema.optionalKey(text(240)),
      variantId: variantSelector,
    }),
  ).check(Schema.isMaxLength(STOREFRONT_PRODUCT_VARIANT_MAXIMUM)),
  visibilityContext: Schema.Literal('PUBLIC'),
});
export type StorefrontProductsDetailResponse = typeof StorefrontProductsDetailResponseSchema.Type;

export const StorefrontProductVariantParamsSchema = Schema.Struct({
  productId: productSelector,
  variantId: variantSelector,
});
/**
 * The exact purchase asked about: the quantity in the Unit the Variant names. `locale` is the language the Product is
 * read in to confirm that it lists the Variant; an undeclared selector is refused.
 */
export const StorefrontProductVariantPurchaseQuerySchema = Schema.Struct({
  locale,
  marketId: Schema.optionalKey(marketSelector),
  packageOptionId: Schema.optionalKey(packageOptionSelector),
  quantity,
  unitId: unitSelector,
});
export type StorefrontProductVariantPurchaseQuery = typeof StorefrontProductVariantPurchaseQuerySchema.Type;

/**
 * The availability asked for one exact Variant, quantity and Unit, informational only: it reserves nothing and promises
 * no delivery. `INDETERMINATE` means it cannot be verified now, never that the Product is out of stock.
 */
const availability = Schema.Struct({
  authority: Schema.Literal('INFORMATIONAL_ONLY'),
  evaluatedAt: Schema.optionalKey(instant),
  informationalOutcome: Schema.optionalKey(Schema.Literal('UNAVAILABLE')),
  outcome: Schema.Literals(['AVAILABLE', 'UNAVAILABLE', 'INDETERMINATE']),
  packageOptionId: Schema.optionalKey(packageOptionSelector),
  quantity,
  reservationProof: Schema.Literal('NOT_PROVIDED'),
  unitId: unitSelector,
  variantId: variantSelector,
});
export type StorefrontProductAvailability = typeof availability.Type;

/** The public answer: the availability of the exact purchase, with a notice where it is not a conclusion. */
export const StorefrontProductVariantAvailabilityResponseSchema = Schema.Struct({
  availability,
  channel: Schema.Literal('B2C'),
  notices: StorefrontNoticesSchema,
  productId: productSelector,
  /** The owner capability each component of this answer comes from; none is named for an unverified availability. */
  provenance: StorefrontAvailabilityProvenanceSchema,
  visibilityContext: Schema.Literal('PUBLIC'),
});
export type StorefrontProductVariantAvailabilityResponse =
  typeof StorefrontProductVariantAvailabilityResponseSchema.Type;

/**
 * The public answer: the display price of the exact purchase (ADR-0036). Without a Current Pricing decision there is no
 * amount, and a notice says why.
 */
export const StorefrontProductVariantPriceResponseSchema = Schema.Struct({
  channel: Schema.Literal('B2C'),
  notices: StorefrontNoticesSchema,
  price: StorefrontPriceSchema,
  productId: productSelector,
  /** The owner capability each component of this answer comes from; none is named for a price no owner stated. */
  provenance: StorefrontPriceProvenanceSchema,
  visibilityContext: Schema.Literal('PUBLIC'),
});
export type StorefrontProductVariantPriceResponse = typeof StorefrontProductVariantPriceResponseSchema.Type;
