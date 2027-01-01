// The catalogue of the section resolver from Merchandise's own products: one row per concrete variant, with the texts,
// the order minimum and the market price the storefront itself shows.
import type {
  HomepageSectionFilters,
  HomepageSectionFlag,
} from '@app/merchandise-storefront-contracts/homepage-sections/configuration';
import type { HomepageSectionContext } from '@app/merchandise-storefront-contracts/homepage-sections/resolution';
import { convertGrossMinor, czkBoundsForMarket } from '@app/merchandise-storefront-contracts/market-offers';
import type { MarketPriceBounds, MarketPricing } from '@app/merchandise-storefront-contracts/market-offers';
import { VariantIdSchema } from '@app/merchandise-storefront-contracts/merchandise-model';
import type { ProductRecord, VariantId, VariantRecord } from '@app/merchandise-storefront-contracts/merchandise-model';
import { firstOrderableQuantity } from '@app/merchandise-storefront-contracts/order-quantity';
import { and, asc, eq, inArray, or, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { Effect, Option, Struct } from 'effect';
import type { Types } from 'effect';

import { productVariants, products } from '../../../database/schema.ts';
import { searchVariantOffer } from '../../market-pricing.ts';
import { catalogMarketScope, listMarkets, loadMarket } from '../../market-store.ts';
import {
  nextCatalogOffset,
  productPage,
  storefrontListedProducts,
  storefrontProductOf,
} from '../../merchandise-queries.ts';
import type { MerchandiseDb, StoreScope } from '../../merchandise-store.ts';
import type {
  HomepageCardPrice,
  HomepageSectionPriceRange,
  HomepageVariant,
  HomepageVariantCatalogueReader,
} from './ports.ts';

/** Products read at once; the AKROS catalogue has about 15 variants a product. */
const PAGE_PRODUCTS = 100;

const flagColumns = {
  action: products.isAction,
  new: products.isNew,
  recommended: products.isRecommended,
  sale: products.isSale,
} satisfies Record<HomepageSectionFlag, AnyPgColumn>;
const flagFields = { action: 'isAction', new: 'isNew', recommended: 'isRecommended', sale: 'isSale' } as const;
const FLAGS = ['action', 'new', 'recommended', 'sale'] as const;

const textArray = (values: readonly string[]) =>
  sql`array[${sql.join(
    values.map((value) => sql`${value}`),
    sql`, `,
  )}]::text[]`;

/** Products that can hold a matching variant; the resolver still checks each variant. */
const narrowed = (scope: StoreScope, { brands, categoryIds, flags }: HomepageSectionFilters): (SQL | undefined)[] => [
  brands === undefined ? undefined : sql`${products.document}->>'brand' = any(${textArray(brands)})`,
  categoryIds === undefined
    ? undefined
    : or(inArray(products.categoryId, [...categoryIds]), sql`${products.categoryPathIds} && ${textArray(categoryIds)}`),
  flags === undefined
    ? undefined
    : or(
        ...flags.flatMap((flag) => [
          eq(flagColumns[flag], true),
          sql`exists (select 1 from ${productVariants} v
            where v.tenant_id = ${scope.tenantId}::uuid and v.legal_entity_id = ${scope.legalEntityId}::uuid
              and v.product_id = ${sql.raw('"products"."id"')} and v.document->>${flagFields[flag]} = 'true')`,
        ]),
      ),
];

/** A product sold without variants is its own only variant. */
const ownLeafOf = (product: ProductRecord): VariantRecord => {
  const leaf = {
    ...Struct.pick(product, [
      'active',
      'catalogVariantId',
      'imageSrc',
      'minimumQuantity',
      'orderQuantityMode',
      'originalPriceMinor',
      'packageQuantity',
      'parameters',
      'priceTiers',
      'sku',
      'sourceOrderMultiple',
      'sourceUnit',
      'stockOnHand',
      'unit',
    ]),
    attributes: '',
    availability: product.availability ?? 'UNKNOWN',
    id: VariantIdSchema.make(product.id),
    name: product.name,
    priceHistory: [],
    priceMinor: product.currentPriceMinor,
  };
  return product.grossPriceMinor === undefined ? leaf : { ...leaf, grossPriceMinor: product.grossPriceMinor };
};

type MarketPricingOption = Parameters<typeof searchVariantOffer>[1];

/** The gross the storefront shows for the smallest order, its net and a higher struck-through price. */
const shopPriceOf = (
  leaf: VariantRecord,
  unit: string,
  pricing: MarketPricingOption,
  vatRate: number | undefined,
): HomepageCardPrice | undefined => {
  const { grossPriceMinor } = leaf;
  if (vatRate === undefined || grossPriceMinor === undefined || grossPriceMinor <= 0) {
    return undefined;
  }
  const offer = searchVariantOffer({ ...leaf, grossPriceMinor }, pricing, vatRate);
  const price = {
    currency: offer.currency,
    grossMinor: offer.grossPriceMinor,
    netMinor: offer.displayPriceExcludingVatMinor ?? offer.priceMinor,
    unit,
  };
  return offer.originalPriceMinor === undefined || offer.originalPriceMinor <= price.grossMinor
    ? price
    : { ...price, originalGrossMinor: offer.originalPriceMinor };
};

const nonEmpty = (text: string | undefined) => (text === undefined || text.trim() === '' ? undefined : text);

/** The concrete variants of one stored product; `listed` says whether this domain and market offer the product. */
const variantsOf = (
  product: ProductRecord,
  listed: boolean,
  pricing: MarketPricingOption,
): readonly HomepageVariant[] => {
  const own = product.variantRecords === undefined || product.variantRecords.length === 0;
  const leaves = own ? [ownLeafOf(product)] : (product.variantRecords ?? []);
  const productParameters = product.parameters ?? [];
  return leaves.map((leaf) => {
    const parameters = leaf.parameters ?? [];
    const unit = leaf.sourceUnit ?? leaf.unit ?? product.unit;
    const variant: Types.Mutable<HomepageVariant> = {
      ...Struct.pick(product, ['catalogProductId']),
      ...Struct.pick(leaf, ['catalogVariantId']),
      categoryIds: [
        ...(product.categoryPathIds ?? []),
        ...(product.categoryId === undefined ? [] : [product.categoryId]),
      ],
      createdAt: product.createdAt,
      flags: FLAGS.filter((flag) => (leaf[flagFields[flag]] ?? product[flagFields[flag]]) === true),
      inheritedParameters: productParameters.filter(({ label }) =>
        parameters.every((stated) => stated.label !== label),
      ),
      minimumOrderableQuantity: firstOrderableQuantity(leaf),
      parameters,
      productName: product.name,
      unit,
      variant: { productId: product.id, variantId: leaf.id },
      variantCode: leaf.sku,
    };
    const brand = nonEmpty(product.brand);
    if (brand !== undefined) {
      variant.brand = brand;
    }
    const imageAlt = nonEmpty(product.imageAlt);
    if (imageAlt !== undefined) {
      variant.imageAlt = imageAlt;
    }
    const imageSrc = nonEmpty(leaf.imageSrc) ?? nonEmpty(product.gallery?.[0]);
    if (imageSrc !== undefined) {
      variant.imageSrc = imageSrc;
    }
    if (product.localized !== undefined) {
      variant.localizedProductName = product.localized;
    }
    if (!own) {
      variant.variantName = leaf.name;
      if (leaf.localized !== undefined) {
        variant.localizedVariantName = leaf.localized;
      }
    }
    if (listed && leaf.active && product.slug !== undefined) {
      variant.productSlug = product.slug;
    }
    const shopPrice = shopPriceOf(leaf, unit, pricing, product.vatRate);
    if (shopPrice !== undefined) {
      variant.shopPrice = shopPrice;
    }
    return variant;
  });
};

const inCzk: MarketPricing = { currency: 'CZK', exchangeRate: '1', roundingMinor: 1 };

/** The catalogue of one context. An unknown market offers nothing. */
export const merchandiseCatalogue = Effect.fn('HomepageSections.merchandiseCatalogue')(function* merchandiseCatalogue(
  db: MerchandiseDb,
  scope: StoreScope,
  { domain, marketId }: HomepageSectionContext,
) {
  const market = catalogMarketScope(scope, yield* loadMarket(db, scope, marketId));
  const listed = storefrontListedProducts(scope, { storefrontAppId: domain }, market);
  const read = Effect.fn('HomepageSections.readProducts')(function* readProducts(
    filters: readonly (SQL | undefined)[],
    limit: number,
    offset: number,
  ) {
    const page = yield* productPage(db, scope, {
      filters: [eq(products.archived, false), ...filters],
      limit,
      offset,
      orderBy: [asc(products.ordinal)],
      searchRows: sql`to_json(coalesce(${and(listed)}, false))`,
      variants: true,
    });
    return {
      nextOffset: nextCatalogOffset(offset, page.products.length, page.total),
      variants: page.products.flatMap((record, index) =>
        variantsOf(
          storefrontProductOf(record, page, 'full', Option.none()),
          page.searchRows[index] === true,
          market.pricing,
        ),
      ),
    };
  });
  return {
    byIds: (variantIds) => {
      if (variantIds.length === 0) {
        return Effect.succeed([]);
      }
      const asked = new Set<VariantId>(variantIds);
      const ids = textArray(variantIds);
      return read(
        [
          sql`(${products.id} = any(${ids}) or ${products.id} in (select v.product_id from ${productVariants} v
            where v.tenant_id = ${scope.tenantId}::uuid and v.legal_entity_id = ${scope.legalEntityId}::uuid
              and v.variant_id = any(${ids})))`,
        ],
        variantIds.length,
        0,
      ).pipe(Effect.map(({ variants }) => variants.filter(({ variant }) => asked.has(variant.variantId))));
    },
    candidates: (filters, offset) =>
      read([listed, ...narrowed(scope, filters)], PAGE_PRODUCTS, offset).pipe(
        Effect.map(({ nextOffset, variants }) => ({
          nextOffset,
          variants: variants.filter(({ productSlug }) => productSlug !== undefined),
        })),
      ),
    priceRange: Effect.fn('HomepageSections.priceRange')(function* priceRange(range: HomepageSectionPriceRange) {
      if (Option.isNone(market.pricing)) {
        return Option.none();
      }
      const target = market.pricing.value;
      if (range.currency === target.currency) {
        return Option.some(range);
      }
      const source =
        range.currency === 'CZK'
          ? inCzk
          : (yield* listMarkets(db, scope)).find(({ currency }) => currency === range.currency);
      if (source === undefined) {
        return Option.none();
      }
      const asked: Types.Mutable<MarketPriceBounds> = {};
      if (range.maximumGrossMinor !== undefined) {
        asked.maxMinor = range.maximumGrossMinor;
      }
      if (range.minimumGrossMinor !== undefined) {
        asked.minMinor = range.minimumGrossMinor;
      }
      const { maxMinor, minMinor } = czkBoundsForMarket(asked, source);
      const converted: Types.Mutable<HomepageSectionPriceRange> = { currency: target.currency };
      if (maxMinor !== undefined) {
        converted.maximumGrossMinor = convertGrossMinor(maxMinor, target);
      }
      if (minMinor !== undefined) {
        converted.minimumGrossMinor = convertGrossMinor(minMinor, target);
      }
      return Option.some<HomepageSectionPriceRange>(converted);
    }),
  } satisfies HomepageVariantCatalogueReader;
});
