import { Schema } from 'effect';

/** The most Products one anonymous visibility request decides, matching one Catalog page. */
export const STOREFRONT_VISIBILITY_PRODUCT_MAXIMUM = 50;

/** Owner identities cross this boundary only as lower-case hyphenated UUIDs, as their owners define a UUID. */
const canonicalId = Schema.String.check(Schema.isUUID(), Schema.isLowercased());

export const StorefrontVisibilityProductIdSchema = canonicalId.pipe(Schema.brand('StorefrontVisibilityProductId'));
export type StorefrontVisibilityProductId = typeof StorefrontVisibilityProductIdSchema.Type;
export const StorefrontVisibilityMarketIdSchema = canonicalId.pipe(Schema.brand('StorefrontVisibilityMarketId'));
export type StorefrontVisibilityMarketId = typeof StorefrontVisibilityMarketIdSchema.Type;
export const StorefrontVisibilityVariantIdSchema = canonicalId.pipe(Schema.brand('StorefrontVisibilityVariantId'));
export const StorefrontVisibilityPackageOptionIdSchema = canonicalId.pipe(
  Schema.brand('StorefrontVisibilityPackageOptionId'),
);

/**
 * Anonymous browse is B2C. The Storefront, the Tenant, the Selling Legal Entity and the visitor come only from the
 * verified storefront credential, so a request names none of them; a Market id is a selector the Market owner checks.
 */
export const storefrontVisibilityContextFields = {
  channel: Schema.Literal('B2C'),
  marketId: StorefrontVisibilityMarketIdSchema,
} as const;

/** The Market could not be fixed. Neither answer says anything about a Product. */
export const storefrontVisibilityMarketOutcomes = [
  Schema.Struct({ outcome: Schema.Literal('MARKET_SELECTION_REQUIRED') }),
  Schema.Struct({ outcome: Schema.Literal('MARKET_UNAVAILABLE') }),
] as const;
