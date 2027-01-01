// The catalogue of the section resolver from Merchandise's own products: one row per concrete variant, with the texts,
// the order minimum and the market price the storefront itself shows.
import type {
  HomepageSectionFilters,
  HomepageSectionFlag,
} from '@app/merchandise-storefront-contracts/homepage-sections/configuration';
import type { HomepageSectionContext } from '@app/merchandise-storefront-contracts/homepage-sections/resolution';
import { convertGrossMinor, czkBoundsForMarket } from '@app/merchandise-storefront-contracts/market-offers';
import type { MarketPriceBounds, MarketPricing } from '@app/merchandise-storefront-contracts/market-offers';
import { dealerDiscountAllowed, VariantIdSchema } from '@app/merchandise-storefront-contracts/merchandise-model';
import type { ProductRecord, VariantId, VariantRecord } from '@app/merchandise-storefront-contracts/merchandise-model';
import { firstOrderableQuantity } from '@app/merchandise-storefront-contracts/order-quantity';
import { and, asc, desc, eq, inArray, or, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { Effect, Match, Option, Struct } from 'effect';
import type { Types } from 'effect';

import { productVariants, products } from '../../../database/schema.ts';
import { searchVariantOffer } from '../../market-pricing.ts';
import { catalogMarketScope, listMarkets, loadMarket } from '../../market-store.ts';
import { productPage, storefrontListedProducts, storefrontProductOf } from '../../merchandise-queries.ts';
import { query, whereScope } from '../../merchandise-store.ts';
import type { MerchandiseDb, StoreScope } from '../../merchandise-store.ts';
import type {
  HomepageCandidateOrder,
  HomepageCardPrice,
  HomepageSectionPriceRange,
  HomepageVariant,
  HomepageVariantCatalogueReader,
} from './ports.ts';

/** Products read at once; the AKROS catalogue has about 15 variants a product. */
const PAGE_PRODUCTS = 100;

const AKROS_STOREFRONT = 'akros-storefront';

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

/** The active variants of the product a statement is at. */
const ownVariants = (scope: StoreScope) => sql`${productVariants} v
  where v.tenant_id = ${scope.tenantId}::uuid and v.legal_entity_id = ${scope.legalEntityId}::uuid
    and v.product_id = ${sql.raw('"products"."id"')} and v.active and v.variant_id is not null`;

/** Market-currency bounds as the CZK bounds of the stored gross prices. */
const grossWithin = ({ maximumGrossMinor, minimumGrossMinor }: HomepageSectionPriceRange, pricing: MarketPricing) => {
  const asked: Types.Mutable<MarketPriceBounds> = {};
  if (maximumGrossMinor !== undefined) {
    asked.maxMinor = maximumGrossMinor;
  }
  if (minimumGrossMinor !== undefined) {
    asked.minMinor = minimumGrossMinor;
  }
  const { maxMinor, minMinor } = czkBoundsForMarket(asked, pricing);
  return (gross: SQL) =>
    and(
      sql`${gross} is not null`,
      minMinor === undefined ? undefined : sql`${gross} >= ${minMinor}`,
      maxMinor === undefined ? undefined : sql`${gross} <= ${maxMinor}`,
    );
};

/** Products that can hold a matching variant; the resolver still checks each variant. */
const narrowed = (
  scope: StoreScope,
  { brands, categoryIds, flags, onSale, parameters = [], priceRange }: HomepageSectionFilters,
  pricing: Option.Option<MarketPricing>,
): (SQL | undefined)[] => {
  const anyVariant = (holds: SQL | undefined) => sql`exists (select 1 from ${ownVariants(scope)} and ${holds})`;
  /** The product itself or one of its variants; each row has a `document`. */
  const anyRow = (holds: (document: SQL) => SQL | undefined) =>
    or(holds(sql`${products.document}`), anyVariant(holds(sql`v.document`)));
  const inRange =
    priceRange === undefined || Option.isNone(pricing) ? undefined : grossWithin(priceRange, pricing.value);
  return [
    brands === undefined ? undefined : sql`${products.document}->>'brand' = any(${textArray(brands)})`,
    categoryIds === undefined
      ? undefined
      : or(
          inArray(products.categoryId, [...categoryIds]),
          sql`${products.categoryPathIds} && ${textArray(categoryIds)}`,
        ),
    flags === undefined
      ? undefined
      : or(
          ...flags.flatMap((flag) => [
            eq(flagColumns[flag], true),
            anyVariant(sql`v.document->>${flagFields[flag]} = 'true'`),
          ]),
        ),
    onSale === undefined ? undefined : anyRow((document) => sql`(${document}->>'originalPriceMinor') is not null`),
    ...parameters.map(({ label, unit, values }) =>
      anyRow((document) =>
        or(
          ...values.map(
            (value) => sql`${document}->'parameters' @> jsonb_build_array(jsonb_build_object(
              'label', ${label}::text, 'unit', ${unit}::text, 'value', ${value}::text))`,
          ),
        ),
      ),
    ),
    inRange === undefined
      ? undefined
      : or(inRange(sql`${products.grossPriceMinor}`), anyVariant(inRange(sql`v.gross_price_minor`))),
  ];
};

/** The products whose variants come first in the order, by the stored CZK prices every market's price follows. */
const productOrder = (scope: StoreScope, order: Exclude<HomepageCandidateOrder, { by: 'bestselling' }>): SQL[] =>
  Match.value(order).pipe(
    Match.withReturnType<SQL[]>(),
    Match.when({ by: 'discount-desc' }, () => [
      sql`coalesce((select min(v.gross_price_minor / nullif((v.document->>'originalPriceMinor')::numeric, 0))
          from ${ownVariants(scope)}),
        ${products.grossPriceMinor} / nullif((${products.document}->>'originalPriceMinor')::numeric, 0)) asc nulls last`,
    ]),
    Match.when({ by: 'newest' }, () => [desc(products.createdAt)]),
    Match.when({ by: 'price-asc' }, () => [
      sql`coalesce((select min(v.gross_price_minor) from ${ownVariants(scope)}), ${products.grossPriceMinor}) asc nulls last`,
    ]),
    Match.when({ by: 'price-desc' }, () => [
      sql`coalesce((select max(v.gross_price_minor) from ${ownVariants(scope)}), ${products.grossPriceMinor}) desc nulls last`,
    ]),
    Match.when({ by: 'random' }, () => [sql`random()`]),
    Match.exhaustive,
  );

/** A product sold without variants is its own only variant. */
const ownLeafOf = (product: ProductRecord): VariantRecord => {
  const leaf = {
    ...Struct.pick(product, [
      'active',
      'catalogVariantId',
      'discountsExcluded',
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
  akros: boolean,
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
      discountable: dealerDiscountAllowed(leaf, akros),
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
    if (product.vatRate !== undefined) {
      variant.vatRate = product.vatRate;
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
  /** The products of these variants in the order the variants are given; a variant nobody stores is its own product. */
  const productsOf = Effect.fn('HomepageSections.productsOf')(function* productsOf(variantIds: readonly VariantId[]) {
    const rows = yield* query(
      db
        .select({ productId: productVariants.productId, variantId: productVariants.variantId })
        .from(productVariants)
        .where(
          and(whereScope(productVariants, scope), sql`${productVariants.variantId} = any(${textArray(variantIds)})`),
        ),
      'The products of homepage section variants could not be read',
    );
    const owners = Map.groupBy(rows, ({ variantId }) => variantId);
    return [...new Set(variantIds.flatMap((id) => owners.get(id)?.map(({ productId }) => productId) ?? [String(id)]))];
  });
  /** The variants of these products, product by product in the given order. */
  const read = Effect.fn('HomepageSections.readProducts')(function* readProducts(productIds: readonly string[]) {
    if (productIds.length === 0) {
      return [];
    }
    const ids = textArray(productIds);
    const page = yield* productPage(db, scope, {
      filters: [eq(products.archived, false), sql`${products.id} = any(${ids})`],
      limit: productIds.length,
      offset: 0,
      orderBy: [sql`array_position(${ids}, ${products.id})`],
      searchRows: sql`to_json(coalesce(${and(listed)}, false))`,
      variants: true,
    });
    return page.products.flatMap((record, index) =>
      variantsOf(
        storefrontProductOf(record, page, 'full', Option.none()),
        page.searchRows[index] === true,
        market.pricing,
        domain === AKROS_STOREFRONT,
      ),
    );
  });
  return {
    byIds: Effect.fn('HomepageSections.variantsByIds')(function* variantsByIds(variantIds) {
      if (variantIds.length === 0) {
        return [];
      }
      const asked = new Set<VariantId>(variantIds);
      return (yield* read(yield* productsOf(variantIds))).filter(({ variant }) => asked.has(variant.variantId));
    }),
    candidates: Effect.fn('HomepageSections.candidateProducts')(function* candidateProducts(filters, offset, order) {
      const sold = order.by === 'bestselling' ? textArray(yield* productsOf(order.variantIds)) : undefined;
      const sorted =
        order.by === 'bestselling' ? [sql`array_position(${sold}, ${products.id})`] : productOrder(scope, order);
      // The order is decided on ids alone; only the chosen products are read with their variants.
      const chosen = yield* query(
        db
          .select({ id: products.id })
          .from(products)
          .where(
            and(
              whereScope(products, scope),
              listed,
              ...narrowed(scope, filters, market.pricing),
              sold === undefined ? undefined : sql`${products.id} = any(${sold})`,
            ),
          )
          .orderBy(...sorted, asc(products.ordinal))
          .limit(PAGE_PRODUCTS)
          .offset(offset),
        'The candidates of a homepage section could not be read',
      );
      const variants = yield* read(chosen.map(({ id }) => id));
      return {
        nextOffset: chosen.length < PAGE_PRODUCTS ? undefined : offset + PAGE_PRODUCTS,
        variants: variants.filter(({ productSlug }) => productSlug !== undefined),
      };
    }),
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
