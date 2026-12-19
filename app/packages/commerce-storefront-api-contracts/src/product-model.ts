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

/** The most Variant Axes one Product has, and the most items one value of one axis holds. */
export const STOREFRONT_PRODUCT_VARIANT_AXIS_MAXIMUM = 32;
export const STOREFRONT_PRODUCT_AXIS_VALUE_ITEM_MAXIMUM = 1000;

const variantAxisSelector = Schema.toEncoded(selector.pipe(Schema.brand('VariantAxisId')));
const attributeValueSelector = Schema.toEncoded(selector.pipe(Schema.brand('AttributeValueId')));
const measurementUnitSelector = Schema.toEncoded(selector.pipe(Schema.brand('MeasurementUnitId')));
/**
 * The key of one value of one axis of this Product: two keys are equal exactly when the values are. It is opaque and
 * keyed by the edge, the same for the same value on every request and in every locale; it tells nothing of the value,
 * of its order or of any other Product, and changes when the deployment key is rotated.
 */
const variantAxisValueKey = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u));

/**
 * One item of an axis value, disclosed only where Catalog grants the display of the Variant's value on the axis. A
 * `controlled` value has a `label` only where Catalog approved and granted one for display in exactly the requested
 * locale. A `measurement` is its exact `amount` in the Unit `unitId` its discovery unit binding publishes, the same
 * Unit Search answers it in, with that Unit's `unitLabel` under the same rule. A `special` value is a state Catalog
 * recorded explicitly. A value of text is never stated: Catalog holds no label it could approve for it.
 */
export const StorefrontVariantAxisValueItemSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal('controlled'),
    label: Schema.optionalKey(text(4000)),
    valueId: attributeValueSelector,
  }),
  Schema.Struct({
    amount: Schema.String.check(Schema.isMaxLength(128), Schema.isPattern(/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/u)),
    kind: Schema.Literal('measurement'),
    unitId: measurementUnitSelector,
    unitLabel: Schema.optionalKey(text(4000)),
  }),
  Schema.Struct({ kind: Schema.Literal('special'), state: Schema.Literals(['NONE', 'NOT_APPLICABLE', 'UNKNOWN']) }),
]);
export type StorefrontVariantAxisValueItem = typeof StorefrontVariantAxisValueItemSchema.Type;

/**
 * One Variant Axis of the Product on which the listed Variants differ, in Catalog's axis order: the Attribute it is,
 * its `label` where Catalog approved and granted one for display in exactly the requested locale, and exactly the
 * values the listed Variants carry on it, each once and at least two, in Catalog's value order (measurements by
 * amount, then Controlled values, then the special states). No other value of the axis is stated.
 */
export const StorefrontVariantAxisSchema = Schema.Struct({
  axisId: variantAxisSelector,
  label: Schema.optionalKey(text(4000)),
  values: Schema.Array(
    Schema.Struct({
      items: Schema.Array(StorefrontVariantAxisValueItemSchema).check(
        Schema.isMinLength(1),
        Schema.isMaxLength(STOREFRONT_PRODUCT_AXIS_VALUE_ITEM_MAXIMUM),
      ),
      key: variantAxisValueKey,
    }),
  ).check(Schema.isMinLength(2), Schema.isMaxLength(STOREFRONT_PRODUCT_VARIANT_MAXIMUM)),
});
export type StorefrontVariantAxis = typeof StorefrontVariantAxisSchema.Type;

interface AxesOfVariants {
  readonly variantAxes?:
    | readonly { readonly axisId: string; readonly values: readonly { readonly key: string }[] }[]
    | undefined;
  readonly variants: readonly {
    readonly axisValues?: readonly { readonly axisId: string; readonly key: string }[] | undefined;
  }[];
}

/**
 * The axes describe exactly the listed Variants: each one has a value on every axis, in axis order, among those the axis
 * names, and each value an axis names is carried by at least one of them.
 */
export const storefrontVariantAxesDescribeVariants = ({ variantAxes, variants }: AxesOfVariants): boolean => {
  if (variantAxes === undefined) {
    return variants.every(({ axisValues }) => axisValues === undefined);
  }
  const axisIds = variantAxes.map(({ axisId }) => axisId);
  if (variants.length === 0 || new Set(axisIds).size !== axisIds.length) {
    return false;
  }
  const carried = variantAxes.map(() => new Set<string>());
  const describedVariants = variants.every(
    ({ axisValues }) =>
      axisValues?.length === variantAxes.length &&
      axisValues.every(({ axisId, key }, index) => {
        const axis = variantAxes[index];
        if (axis?.axisId !== axisId || !axis.values.some((value) => value.key === key)) {
          return false;
        }
        carried[index]?.add(key);
        return true;
      }),
  );
  return (
    describedVariants &&
    variantAxes.every(
      ({ values }, index) =>
        new Set(values.map(({ key }) => key)).size === values.length && carried[index]?.size === values.length,
    )
  );
};

/** Holds every answer that lists Variants to `storefrontVariantAxesDescribeVariants`. */
export const storefrontVariantAxesCheck = Schema.makeFilter(
  (detail: AxesOfVariants) =>
    storefrontVariantAxesDescribeVariants(detail) || 'Variant Axes must describe the listed Variants',
);

/** The public answer: allowlisted fields only. A listed Variant is not thereby purchasable or available. */
export const StorefrontProductsDetailResponseSchema = Schema.Struct({
  channel: Schema.Literal('B2C'),
  ...productFields,
  /** The owner capability each component of this answer comes from. */
  provenance: StorefrontProductProvenanceSchema,
  /**
   * The Variant Axes on which the listed Variants differ, for choosing one option at a time; absent when there is none,
   * as for a Product with one listed Variant. Only valid combinations exist: those of the listed Variants.
   */
  variantAxes: Schema.optionalKey(
    Schema.Array(StorefrontVariantAxisSchema).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(STOREFRONT_PRODUCT_VARIANT_AXIS_MAXIMUM),
    ),
  ),
  /**
   * The recorded active Variants, none when Catalog verifies that none is recorded. `unitId` is what the price and the
   * availability of the Variant are asked with; without one, neither can be asked. `unitLabel` is that Unit's own label
   * and `name` the Variant's name in exactly the requested locale: both are absent where Catalog holds none, and a name
   * is never another language's. `axisValues` is the Variant's value on each of `variantAxes`, in their order, present
   * exactly when they are.
   */
  variants: Schema.Array(
    Schema.Struct({
      axisValues: Schema.optionalKey(
        Schema.Array(Schema.Struct({ axisId: variantAxisSelector, key: variantAxisValueKey })).check(
          Schema.isMinLength(1),
          Schema.isMaxLength(STOREFRONT_PRODUCT_VARIANT_AXIS_MAXIMUM),
        ),
      ),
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
}).check(storefrontVariantAxesCheck);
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
