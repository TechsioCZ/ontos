// What the homepage section resolver (#2466) asks its owners. An owner that cannot answer says so; nothing here guesses,
// so an unanswered question never shows a card.
import type {
  HomepageSection,
  HomepageSectionFilters,
  HomepageSectionFlag,
  HomepageSectionPriceRangeSchema,
} from '@app/merchandise-storefront-contracts/homepage-sections/configuration';
import type {
  HomepageSectionCard,
  HomepageSectionContext,
} from '@app/merchandise-storefront-contracts/homepage-sections/resolution';
import type { VariantSalesRankingReader } from '@app/merchandise-storefront-contracts/homepage-sections/variant-sales-ranking';
import type { Product, VariantId } from '@app/merchandise-storefront-contracts/merchandise-model';
import { Effect, Schema } from 'effect';
import type { DateTime, Option } from 'effect';

import type { MerchandiseDb, MerchandiseStoreFailure, StoreScope } from '../../merchandise-store.ts';

export type HomepageSectionPriceRange = typeof HomepageSectionPriceRangeSchema.Type;
export type HomepageCardPrice = NonNullable<HomepageSectionCard['price']>;

/** One concrete variant of the catalogue, of one market. */
export interface HomepageVariant extends Omit<HomepageSectionCard, 'detailPath' | 'price'> {
  readonly brand?: string;
  readonly catalogProductId?: NonNullable<Product['catalogProductId']>;
  /** Every category the product is in, with all their parents. */
  readonly categoryIds: readonly string[];
  readonly createdAt: DateTime.Utc;
  readonly flags: readonly HomepageSectionFlag[];
  /** The product's parameters the variant does not state itself; they only take part in the filters. */
  readonly inheritedParameters: HomepageSectionCard['parameters'];
  /** The smallest quantity the variant can be ordered in, in `unit`. */
  readonly minimumOrderableQuantity: number;
  /** Absent when the shop of this domain and market does not offer the variant. */
  readonly productSlug?: string;
  /** What the shop asks a guest in this market. */
  readonly shopPrice?: HomepageCardPrice;
  readonly unit: string;
}

/** In their configured order, inactive and expired ones included. */
export interface StoredHomepageSectionsReader {
  readonly list: Effect.Effect<readonly HomepageSection[], MerchandiseStoreFailure>;
}

export interface HomepageVariantPage {
  readonly nextOffset?: number | undefined;
  readonly variants: readonly HomepageVariant[];
}

/** The catalogue as one domain and market see it. */
export interface HomepageVariantCatalogueReader {
  /** The variants still in the catalogue, in any order, also those the shop does not offer. */
  readonly byIds: (
    variantIds: readonly VariantId[],
  ) => Effect.Effect<readonly HomepageVariant[], MerchandiseStoreFailure>;
  /** Offered variants, page by page. The filters may narrow the answer; the resolver checks every variant itself. */
  readonly candidates: (
    filters: HomepageSectionFilters,
    offset: number,
  ) => Effect.Effect<HomepageVariantPage, MerchandiseStoreFailure>;
  /** The range in the currency of this market; none when it cannot be converted. */
  readonly priceRange: (
    range: HomepageSectionPriceRange,
  ) => Effect.Effect<Option.Option<HomepageSectionPriceRange>, MerchandiseStoreFailure>;
}

/** Whether this customer may both see and buy the variant on this domain. An absent variant is `unverifiable`. */
const HomepageVariantAccessSchema = Schema.Literals(['allowed', 'refused', 'unverifiable']);
export type HomepageVariantAccess = typeof HomepageVariantAccessSchema.Type;
export interface HomepageVariantAccessReader {
  readonly decide: (
    context: HomepageSectionContext,
    variants: readonly HomepageVariant[],
  ) => Effect.Effect<ReadonlyMap<VariantId, HomepageVariantAccess>>;
}

/** Confirmed current stock of exactly this variant. An absent variant is `unverifiable`. */
const HomepageStockCoverageSchema = Schema.Literals([
  'covered',
  'insufficient',
  'on-demand-only',
  'sold-out',
  'unverifiable',
]);
export type HomepageStockCoverage = typeof HomepageStockCoverageSchema.Type;
export interface HomepageStockCoverageReader {
  readonly cover: (
    context: HomepageSectionContext,
    questions: readonly { readonly requiredQuantity: number; readonly variant: HomepageVariant }[],
  ) => Effect.Effect<ReadonlyMap<VariantId, HomepageStockCoverage>>;
}

/**
 * The prices of this customer. Where prices are shown, a variant without one cannot be bought. `not-shown` leaves the
 * cards without a price, and then no rule about a price selects anything.
 */
export type HomepageVariantPrices =
  | { readonly prices: ReadonlyMap<VariantId, HomepageCardPrice>; readonly status: 'shown' }
  | { readonly status: 'not-shown' };
export interface HomepageVariantPricesReader {
  readonly read: (
    context: HomepageSectionContext,
    variants: readonly HomepageVariant[],
  ) => Effect.Effect<HomepageVariantPrices>;
}

export interface HomepageSectionResolverPorts {
  readonly access: HomepageVariantAccessReader;
  readonly catalogue: HomepageVariantCatalogueReader;
  readonly prices: HomepageVariantPricesReader;
  readonly sales: VariantSalesRankingReader;
  readonly sections: StoredHomepageSectionsReader;
  readonly stock: HomepageStockCoverageReader;
}

/** Until Assortment admits Merchandise: nothing is proven visible, so no card is shown. */
export const unwiredAccess: HomepageVariantAccessReader = { decide: () => Effect.succeed(new Map()) };
/** Until Availability admits Merchandise: no stock is confirmed, so no card is shown. */
export const unwiredStock: HomepageStockCoverageReader = { cover: () => Effect.succeed(new Map()) };
export const unwiredSales: VariantSalesRankingReader = { rank: () => Effect.succeed({ status: 'unavailable' }) };

/** A guest pays the shop's own market price. A customer's own price is Pricing's, which does not admit Merchandise. */
export const shopPrices: HomepageVariantPricesReader = {
  read: ({ customer }, variants) =>
    Effect.succeed(
      customer.kind === 'guest'
        ? {
            prices: new Map(
              variants.flatMap(({ shopPrice, variant }) =>
                shopPrice === undefined ? [] : [[variant.variantId, shopPrice] as const],
              ),
            ),
            status: 'shown',
          }
        : { status: 'not-shown' },
    ),
};

/** What a handler gives the resolver: its own transaction and the stored sections; the owner reads once they exist. */
export interface HomepageSectionResolverOwner
  extends
    Partial<Pick<HomepageSectionResolverPorts, 'access' | 'prices' | 'sales' | 'stock'>>,
    Pick<HomepageSectionResolverPorts, 'sections'> {
  readonly db: MerchandiseDb;
  readonly scope: StoreScope;
}
