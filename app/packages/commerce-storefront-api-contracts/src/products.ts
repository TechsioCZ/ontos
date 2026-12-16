import { Schema } from 'effect';
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from 'effect/http-api';

import { storefrontEndpoints } from './annotations.ts';
import {
  STOREFRONT_APPLICATION_HOSTS,
  anonymousProductCodes,
  anonymousVisitor,
  apiContextTest,
  CATALOG_PRODUCT_DETAIL,
  CATALOG_PRODUCT_PAGE,
  composed,
  CURRENT_AVAILABILITY,
  PRICING_DECISION,
  PRODUCT_LISTING,
  PRODUCT_VISIBILITY,
  publicRead,
  QUANTITY_PREPARATION,
  STOREFRONT_PURCHASING_CONTEXT,
  waitingProductComponents,
} from './endpoint-facts.ts';
import { StorefrontChannelBoundary } from './channel-boundary.ts';
import { StorefrontNoticesSchema } from './notices.ts';
import { StorefrontExactQuantitySchema as quantity, StorefrontPriceSchema } from './price.ts';
import {
  StorefrontAvailabilityProvenanceSchema,
  StorefrontPriceProvenanceSchema,
  StorefrontProductProvenanceSchema,
} from './provenance.ts';
import { storefrontProblemSchemas } from './problems.ts';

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

const StorefrontProductsDetailParamsSchema = Schema.Struct({
  productId: productSelector,
});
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
      unitId: Schema.optionalKey(unitSelector),
      unitLabel: Schema.optionalKey(text(240)),
      variantId: variantSelector,
    }),
  ).check(Schema.isMaxLength(STOREFRONT_PRODUCT_VARIANT_MAXIMUM)),
  visibilityContext: Schema.Literal('PUBLIC'),
});
export type StorefrontProductsDetailResponse = typeof StorefrontProductsDetailResponseSchema.Type;

const StorefrontProductVariantParamsSchema = Schema.Struct({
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
  outcome: Schema.Literals(['AVAILABLE', 'UNAVAILABLE', 'INDETERMINATE']),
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

const productsEndpoints = [
  HttpApiEndpoint.get('list', '/storefront/v1/products', {
    error: storefrontProblemSchemas,
    query: StorefrontProductsListQuerySchema,
    success: StorefrontProductsListResponseSchema,
  }),
  HttpApiEndpoint.get('detail', '/storefront/v1/products/:productId', {
    error: storefrontProblemSchemas,
    params: StorefrontProductsDetailParamsSchema,
    query: StorefrontProductsDetailQuerySchema,
    success: StorefrontProductsDetailResponseSchema,
  }),
  HttpApiEndpoint.get('price', '/storefront/v1/products/:productId/variants/:variantId/price', {
    error: storefrontProblemSchemas,
    params: StorefrontProductVariantParamsSchema,
    query: StorefrontProductVariantPurchaseQuerySchema,
    success: StorefrontProductVariantPriceResponseSchema,
  }),
  HttpApiEndpoint.get('availability', '/storefront/v1/products/:productId/variants/:variantId/availability', {
    error: storefrontProblemSchemas,
    params: StorefrontProductVariantParamsSchema,
    query: StorefrontProductVariantPurchaseQuerySchema,
    success: StorefrontProductVariantAvailabilityResponseSchema,
  }),
] as const;

export const ProductsChannelApi = HttpApi.make('ProductsChannelApi').add(
  HttpApiGroup.make('products')
    .add(...productsEndpoints)
    .middleware(StorefrontChannelBoundary)
    .annotateMerge(
      storefrontEndpoints(productsEndpoints, {
        availability: publicRead({
          audience: anonymousVisitor,
          errorCodes: [...anonymousProductCodes, 'PRODUCT_NOT_FOUND_OR_VISIBLE'],
          ownerOperations: [
            PRODUCT_VISIBILITY,
            CATALOG_PRODUCT_DETAIL,
            STOREFRONT_PURCHASING_CONTEXT,
            CURRENT_AVAILABILITY,
          ],
          positive: [composed('availability', 'RD-05')],
          purpose:
            'The informational availability of one exact purchase of a Variant of a Product an anonymous visitor may see. It reserves nothing; an availability no owner could verify is INDETERMINATE with a notice, never a negative. A Variant the Product does not list is an invalid request.',
          waitingComponents: [waitingProductComponents.availability],
        }),
        detail: publicRead({
          audience: anonymousVisitor,
          errorCodes: [...anonymousProductCodes, 'PRODUCT_NOT_FOUND_OR_VISIBLE'],
          ownerOperations: [PRODUCT_VISIBILITY, CATALOG_PRODUCT_DETAIL],
          positive: [apiContextTest('ID-05', 'RD-01', 'RD-02')],
          purpose:
            'One Product an anonymous visitor of the storefront may see, with its recorded Variants. A hidden and an absent Product answer the same refusal.',
        }),
        list: publicRead({
          audience: anonymousVisitor,
          errorCodes: anonymousProductCodes,
          ownerOperations: [CATALOG_PRODUCT_PAGE, PRODUCT_LISTING, STOREFRONT_APPLICATION_HOSTS],
          positive: [apiContextTest('ID-05', 'RD-01', 'RD-02'), composed('identity', 'ID-02')],
          purpose:
            'The Products of one page that an anonymous visitor of the storefront may see. Never a complete or counted set. A page is full or the last one; when the bounded candidate scan of a request ends before either is proven, the whole request is the declared retryable error PRODUCT_DATA_UNAVAILABLE, without Products or a cursor.',
        }),
        price: publicRead({
          audience: anonymousVisitor,
          errorCodes: [...anonymousProductCodes, 'PRODUCT_NOT_FOUND_OR_VISIBLE'],
          ownerOperations: [
            PRODUCT_VISIBILITY,
            CATALOG_PRODUCT_DETAIL,
            STOREFRONT_PURCHASING_CONTEXT,
            QUANTITY_PREPARATION,
            PRICING_DECISION,
          ],
          positive: [composed('price', 'ID-06', 'RD-04')],
          purpose:
            'The display price of one exact purchase of a Variant of a Product an anonymous visitor may see. A price no owner could verify has no amount and answers a notice; a Variant the Product does not list is an invalid request.',
          waitingComponents: [waitingProductComponents.price],
        }),
      }),
    ),
);
