// What the homepage section resolver (#2466) asks its owners. An owner that cannot answer says so; nothing here guesses,
// so an unanswered question never shows a card.
import type {
  HomepageSection,
  HomepageSectionAutomaticRules,
  HomepageSectionFilters,
  HomepageSectionFlag,
  HomepageSectionPriceRangeSchema,
} from '@app/merchandise-storefront-contracts/homepage-sections/configuration';
import type {
  HomepageSectionCard,
  HomepageSectionContext,
} from '@app/merchandise-storefront-contracts/homepage-sections/resolution';
import type {
  VariantSalesRanking,
  VariantSalesRankingRequest,
} from '@app/merchandise-storefront-contracts/homepage-sections/variant-sales-ranking';
import type { Product, VariantId } from '@app/merchandise-storefront-contracts/merchandise-model';
import { Effect, Schema } from 'effect';
import type { DateTime, Option } from 'effect';
import type { TransactionAborted } from '@app/core-runtime/sdk';

import type { MerchandiseStoreFailure } from '../../merchandise-store.ts';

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

/** Which products are read first, so that a bounded read holds the first candidates of this order. */
export type HomepageCandidateOrder =
  | { readonly by: Exclude<HomepageSectionAutomaticRules['sort']['by'], 'bestselling'> }
  /** The sold variants, the best one first; products without any of them are left out. */
  | { readonly by: 'bestselling'; readonly variantIds: readonly VariantId[] };

/** The catalogue as one domain and market see it. */
export interface HomepageVariantCatalogueReader {
  /** The variants still in the catalogue, in any order, also those the shop does not offer. */
  readonly byIds: (
    variantIds: readonly VariantId[],
  ) => Effect.Effect<readonly HomepageVariant[], MerchandiseStoreFailure>;
  /**
   * Offered variants, page by page; a price range is in the currency of this market. The filters and the order only
   * narrow and sort the products: the resolver checks and sorts every variant itself.
   */
  readonly candidates: (
    filters: HomepageSectionFilters,
    offset: number,
    order: HomepageCandidateOrder,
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
  /** Nobody may buy the variant here, whatever its stock. */
  'not-offered',
  'on-demand-only',
  'sold-out',
  'unverifiable',
]);
export type HomepageStockCoverage = typeof HomepageStockCoverageSchema.Type;
export interface HomepageStockCoverageReader {
  /** How many variants one question to the owner holds. */
  readonly batchSize: number;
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

/** Missing sales are an answer; only an unreadable database fails. */
export interface StoredVariantSalesReader {
  readonly rank: (request: VariantSalesRankingRequest) => Effect.Effect<VariantSalesRanking, MerchandiseStoreFailure>;
}

/** What this company's own rows answer. */
export interface HomepageSectionStore {
  readonly catalogue: HomepageVariantCatalogueReader;
  readonly sales: StoredVariantSalesReader;
  readonly sections: StoredHomepageSectionsReader;
}

export interface HomepageSectionResolverPorts {
  readonly access: HomepageVariantAccessReader;
  /** Runs `read` in the resolver's only transaction. No other owner may be asked while it is open. */
  readonly inStore: <Answer>(
    context: HomepageSectionContext,
    read: (store: HomepageSectionStore) => Effect.Effect<Answer, MerchandiseStoreFailure>,
  ) => Effect.Effect<Answer, HomepageSectionStoreError>;
  readonly prices: HomepageVariantPricesReader;
  readonly stock: HomepageStockCoverageReader;
}
export type HomepageSectionStoreError = MerchandiseStoreFailure | TransactionAborted;

/** A guest pays the shop's own market price. A customer's own price is Pricing's, so a customer is shown none. */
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
