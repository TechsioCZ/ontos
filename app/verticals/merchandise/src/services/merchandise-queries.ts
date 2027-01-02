// Bounded reads over the normalized merchandise tables. Every list is paged and filtered in PostgreSQL; the
// largest unit a read ever materializes is one page of products (with variants only for detail reads).
import { forEachInTurns, makeFairTurn } from '@app/core-runtime/runtime/fair-turn';
import {
  and,
  asc,
  count as countRows,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  like,
  lt,
  mapColumnsInSQLToAlias,
  min,
  ne,
  notExists,
  or,
  sql,
} from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { alias, QueryBuilder } from 'drizzle-orm/pg-core';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { DateTime, Effect, Match, Option, Schema } from 'effect';
import { flow } from 'effect/Function';
import { MAX_STOREFRONT_CART_LINES } from '@app/merchandise-storefront-contracts/order-quantity';
import { foldSearchText, readSearchQuery } from '@app/merchandise-storefront-contracts/search-text';
import type { SearchQuery } from '@app/merchandise-storefront-contracts/search-text';
import { MOVEMENT_PAGE_LIMIT, PriceListTargetSchema, StoredOrderSchema } from '../../shared/apis/records.ts';
import { notificationPayment, staffOrderOf } from './comgate-attempts.ts';
import type {
  CategoryTrail,
  LedgerMovement,
  OrderTotals,
  ProductTotals,
  RecordsResponse,
  RecordsTotal,
  RecordsView,
} from '../../shared/apis/records.ts';
import type { DemoOrderExportRequest } from '../../shared/apis/demo-order-export.ts';
import type {
  StorefrontCatalogQuery,
  StorefrontCatalogQuerySchema,
  StorefrontOrderStatus,
  StorefrontPaymentOrder,
  StorefrontPaymentOrderLookup,
} from '@app/merchandise-storefront-contracts/storefront-records';
import {
  CATEGORY_RESULT_LIMIT,
  categoryQueryWords,
  normalizeCategoryName,
  rankCategories,
} from '../../shared/domain/category-search.ts';
import {
  AvailabilitySchema,
  CatalogCategoryIdSchema,
  ProductIdReferenceSchema,
  CategoryNodeSchema,
  CatalogParameterSchema,
  ProductVariantSchema,
  StorefrontVariantPreviewSchema,
  VariantIdSchema,
  isRealVariant,
  ProductRecordSchema,
  VariantSummarySchema,
  mainSourceProductsOnlyFor,
  StorefrontCatalogSettingsSchema,
} from '@app/merchandise-storefront-contracts/merchandise-model';
import type {
  OrderPayment,
  OrderStatus,
  ProductRecord,
  SearchMatch,
} from '@app/merchandise-storefront-contracts/merchandise-model';
import {
  catalogHeads,
  categories,
  orders,
  priceTiers,
  productVariants,
  products,
  stockMovements,
} from '../database/schema.ts';
import {
  decodeMovementRow,
  decodeOrderDocument,
  EMPTY_CATALOG_HEAD,
  hydrateProducts,
  MerchandiseStoreFailure,
  skuKeyOf,
  storedDocumentUndecodable,
  query,
  whereScope,
} from './merchandise-store.ts';
import type { MerchandiseDb, StoreScope, StoredDocument } from './merchandise-store.ts';
import { CompanyTaxRatesSchema, heldRateOf, heldRatesOf, sellableRatesOf } from './tax-rates.ts';
import type { CompanyTaxRates, HeldProductRates, SellableVatRates } from './tax-rates.ts';
import { productRateOf, toProductRecord, toVariantRecord } from './stock-levels.ts';
import { czkBoundsForMarket } from '@app/merchandise-storefront-contracts/market-offers';
import {
  FormerSlugsSchema,
  formerSlugsOf,
  LocalizedNamesSchema,
  LocalizedVariantNamesSchema,
  slugsOf,
} from '@app/merchandise-storefront-contracts/localized-names';
import { marketOfferPredicate, NO_CATALOG_MARKET } from './market-store.ts';
import { categoryForestIssue } from '../../shared/domain/category-forest.ts';
import { paymentAllowsErpExportSql } from './erp-export-payment.ts';
import { ERP_IMPORT_OVERDUE_AFTER } from '../../shared/domain/erp-import-overdue.ts';
import type { CatalogMarketScope, StoredMarket } from './market-store.ts';
import { storefrontKindOf } from './product-storefront.ts';
import { productInMarketCurrency, searchVariantOffer } from './market-pricing.ts';
import {
  attributeStorefrontSearch,
  DEFAULT_STOREFRONT_PAGE_SIZE,
  storefrontStatusOf,
  toStorefrontProduct,
} from './storefront-catalog.ts';

const noCategoryTrails: readonly CategoryTrail[] = [];

const STORED_ROWS_REASON = 'Stored rows do not decode';
const SEARCH_ROWS: StoredDocument = 'products (search row)';
const ORDER_DOCUMENTS: StoredDocument = 'orders.document';
const storedRowsFailure = (cause: MerchandiseStoreFailure['cause']) =>
  new MerchandiseStoreFailure({ cause, reason: STORED_ROWS_REASON });

export const DEFAULT_PRODUCT_LIMIT = 50;

export const DEFAULT_ORDER_LIMIT = 100;

/** Order statuses that count as open order value. DELIVERED and CANCELLED are closed. */
const OPEN_ORDER_STATUSES: readonly OrderStatus[] = ['NEW', 'CONFIRMED', 'PACKING', 'SHIPPED'];

const likeEscape = (value: string) => value.replaceAll(/[\\%_]/gu, (match) => `\\${match}`);
const wordsOf = (text: string | undefined) =>
  foldSearchText(text ?? '')
    .split(/\s+/u)
    .filter((word) => word !== '');
export const containsAll = (column: SQL | AnyPgColumn, words: readonly string[]) =>
  words.map((word) => like(column, `%${likeEscape(word)}%`));
const textArray = (values: readonly string[]) =>
  values.length === 0
    ? sql`'{}'::text[]`
    : sql`array[${sql.join(
        values.map((value) => sql`${value}`),
        sql`, `,
      )}]::text[]`;
const idsFilter = (column: AnyPgColumn, ids: readonly string[]) =>
  ids.length === 0 ? sql`false` : inArray(column, [...ids]);

/**
 * Homepage featured products, in order: the products' own featured positions (`featured_position`, set by
 * UpdateProduct), limited to what the storefront shows. The one source of the homepage order; no separate list.
 */
const featuredProductIdsOf = (
  scope: StoreScope,
) => sql`(select coalesce(array_agg(f.id order by f.featured_position asc, f.ordinal asc), '{}'::text[])
  from ${products} f
  where f.tenant_id = ${scope.tenantId}::uuid and f.legal_entity_id = ${scope.legalEntityId}::uuid
    and f.featured_position is not null and f.archived = false and f.active = true and f.published = true)`;

// ------------------------------------------------------------------------------------------------ products

const productSelection = {
  availability: products.availability,
  document: products.document,
  grossPriceMinor: products.grossPriceMinor,
  id: products.id,
  lowStock: products.lowStock,
  stockOnHand: products.stockOnHand,
  stockValueMinor: products.stockValueMinor,
};

const outerProductId = sql.raw('"products"."id"');

/** The product document of a page that shows no history: up to 50 changes and every past photo stay in PostgreSQL. */
const withoutHistories = sql<unknown>`(${products.document} - '{contentHistory,photoLibrary}'::text[])
  || '{"priceHistory": []}'::jsonb`;

type VariantSummaryEncoded = typeof VariantSummarySchema.Encoded;

/**
 * Active sellable variants of the row's product in aggregate, computed inside the page query (no N+1). The scope
 * is bound as parameters: an unqualified outer column would resolve to the variant row itself. `stockOnHand` is the
 * stock they hold; whether any of it can be bought is the product's `availability` (every variant against its own first
 * order, `availabilityOf`, so partial packages of two variants never add up to one). `firstOrderableQuantity` is the
 * smallest first order among them, which the storefront names below one package („Skladem 6 ks, prodej po 10 ks“).
 */
// Keep the decimal calculation identical to firstOrderableQuantity, including independent ERP steps.
const variantMinimumSql = sql`coalesce((v.document->>'minimumQuantity')::numeric, 1)`;
const variantStepSql = sql`case when (v.document->>'sourceOrderMultiple')::numeric > 0
  then (v.document->>'sourceOrderMultiple')::numeric
  when v.document->>'orderQuantityMode' = 'MINIMUM_MULTIPLE' then ${variantMinimumSql}
  else (v.document->>'packageQuantity')::numeric end`;
const variantFirstOrderSql = sql`case when (${variantStepSql}) > 0
  then ceil(${variantMinimumSql} / (${variantStepSql})) * (${variantStepSql}) else ${variantMinimumSql} end`;
// The net the variant's first orderable quantity is charged (`netForQuantity`): the highest break it reaches, else its net.
const variantFirstOrderNetSql = sql`coalesce((select t.price_excluding_vat_minor from ${priceTiers} t
    where t.tenant_id = v.tenant_id and t.legal_entity_id = v.legal_entity_id and t.product_id = v.product_id
      and t.variant_position = v.position and t.minimum_quantity <= ${variantFirstOrderSql}
    order by t.minimum_quantity desc limit 1), v.price_minor)`;
// AKROS advertises the cheapest in-stock first order. Keep the actual offer for a wholly backordered
// group (its card shows only the availability, but its detail and checkout still need the price).
const variantSummarySql = (scope: StoreScope, preferStock: boolean) => {
  const lowest = (amount: SQL) =>
    preferStock
      ? sql`coalesce(min(${amount}) filter (where v.stock_on_hand >= ${variantFirstOrderSql} and v.gross_price_minor > 0), min(${amount}))`
      : sql`min(${amount})`;
  return sql<VariantSummaryEncoded>`(select json_build_object(
    'count', count(*)::int,
    'firstOrderableQuantity', min(${variantFirstOrderSql}),
    'minGrossPriceMinor', ${lowest(sql`v.gross_price_minor`)},
    'minNetPriceMinor', ${lowest(sql`case when v.gross_price_minor > 0 then ${variantFirstOrderNetSql} end`)},
    'stockOnHand', coalesce(sum(v.stock_on_hand::text::numeric), 0),
    'units', coalesce(array_agg(distinct v.unit order by v.unit), '{}'::text[]))
  from ${productVariants} v
  where v.tenant_id = ${scope.tenantId}::uuid and v.legal_entity_id = ${scope.legalEntityId}::uuid
    and v.product_id = ${outerProductId} and v.variant_id is not null and v.price_minor is not null
    and v.active)`;
};

const StorefrontHeadSchema = Schema.Struct({
  homepageFeaturedProductIds: Schema.Array(ProductIdReferenceSchema),
  revision: Schema.Int,
  storefrontCatalogSettings: Schema.optionalKey(StorefrontCatalogSettingsSchema),
});
type StorefrontHead = typeof StorefrontHeadSchema.Type;
type StorefrontHeadEncoded = typeof StorefrontHeadSchema.Encoded;

interface ProductPage {
  readonly head: StorefrontHead | null;
  /** Products still selling at their stored rate while the migrated state is unconfirmed (same statement). */
  readonly held: HeldProductRates;
  readonly products: readonly ProductRecord[];
  /** The rates the company sells at now, from its last sync with Tax read in the same statement as the page. */
  readonly rates: SellableVatRates;
  /** What `input.searchRows` selected for each product, in page order. */
  readonly searchRows: readonly unknown[];
  readonly total: number;
}

/**
 * Only products whose classification the company can sell now, from the book of its last sync with Tax (same
 * snapshot as the page; no call to Tax): a non-payer sells everything without VAT; a payer sells a classification with
 * exactly one integer rate in force; an undeclared regime or no sync sells nothing.
 */
export const sellableClassificationFilter = (scope: StoreScope) =>
  sql`${products.taxClassificationCode} in (select classification.code
    from ${catalogHeads} as h
    cross join (values ('cz.vat.standard'), ('cz.vat.reduced')) as classification (code)
    where h.tenant_id = ${scope.tenantId}::uuid and h.legal_entity_id = ${scope.legalEntityId}::uuid
      and (h.tax_rates -> 'book' ->> 'regime' = 'NON_PAYER'
        or (h.tax_rates -> 'book' ->> 'regime' = 'VAT_PAYER'
          and (select count(*) from jsonb_array_elements(h.tax_rates -> 'book' -> 'periods') as period (value)
            where period.value ->> 'code' = classification.code
              and (period.value ->> 'effectiveFrom')::timestamptz <= statement_timestamp()
              and (period.value ->> 'effectiveTo' is null
                or statement_timestamp() < (period.value ->> 'effectiveTo')::timestamptz)) = 1
          and (select bool_and(period.value ->> 'ratePercent' ~ '^(100|[1-9][0-9]?)(\\.0+)?$')
            from jsonb_array_elements(h.tax_rates -> 'book' -> 'periods') as period (value)
            where period.value ->> 'code' = classification.code
              and (period.value ->> 'effectiveFrom')::timestamptz <= statement_timestamp()
              and (period.value ->> 'effectiveTo' is null
                or statement_timestamp() < (period.value ->> 'effectiveTo')::timestamptz)))))`;

/**
 * A product as the storefront sees it: the rate its prices include instead of its classification (a product held at
 * its stored rate shows that rate until Tax confirms the company).
 */
export const withStorefrontVat = (
  record: ProductRecord,
  rates: SellableVatRates,
  held: HeldProductRates,
): ProductRecord => {
  const { taxClassificationCode, ...rest } = record;
  const vatRate =
    taxClassificationCode === undefined
      ? undefined
      : (heldRateOf(held, { id: record.id, taxClassificationCode }) ?? rates[taxClassificationCode]);
  return vatRate === undefined ? rest : { ...rest, vatRate };
};

/**
 * A product as staff see it: its classification AND the rate that prices it today (`vatRate`), the same rate the
 * storefront shows. A product held at its stored rate is priced at that rate while its classification names another.
 */
export const withStaffVat = (record: ProductRecord, rates: SellableVatRates, held: HeldProductRates): ProductRecord => {
  const { vatRate } = withStorefrontVat(record, rates, held);
  return vatRate === undefined ? record : { ...record, vatRate };
};

/**
 * One page of product records. `variants: false` (list rows) leaves variants out and takes the derived stock
 * fields from their stored columns; detail pages hydrate variants and derive records exactly like a write does.
 */
const decodePageTaxRates = (scope: StoreScope, stored: (typeof catalogHeads.$inferSelect)['taxRates']) =>
  stored === null
    ? Option.none<CompanyTaxRates>().pipe(Option.getOrUndefined, Effect.succeed)
    : Schema.decodeUnknownEffect(CompanyTaxRatesSchema)(stored).pipe(
        Effect.tapError(storedDocumentUndecodable(scope, 'catalog_heads.tax_rates')),
        Effect.mapError(storedRowsFailure),
      );

/** `technicalSearchText` in PostgreSQL, over one document's search fields. */
const storefrontSearchTextSql = (doc: SQL, sku: SQL, extra: SQL) =>
  sql`"demo_merchandise"."storefront_search_text"(${doc}, ${sku}, ${extra})`;

/** The SKU a product lends its variant that has none. */
const lentSku = (variantId: SQL) => sql`${products.sku} || '-' || ${variantId}`;

const lentSkuTextSql = storefrontSearchTextSql(sql`'{}'::jsonb`, lentSku(sql`v.variant_id`), sql`null`);
/** The folded text of variant row `v`: the stored one, plus the SKU its product lends it when it has none. */
const variantTextSql = sql`(v.storefront_text || case when v.sku is null
  then ' ' || ${lentSkuTextSql}
  else '' end)`;

const inlineSku = lentSku(sql`(legacy.value->>'id')`);
/** The folded text of `legacy`, a historical inline leaf without a variant row. */
const inlineTextSql = storefrontSearchTextSql(
  sql`legacy.value`,
  sql`coalesce(legacy.value->>'sku', ${inlineSku})`,
  sql`legacy.value->>'attributes'`,
);

// ProductMetadataSchema's canonical maximum; overflow fails closed, never truncates evidence.
const MAX_PRODUCT_VARIANTS = 1000;
const VARIANT_SET_OVERFLOW_REASON = 'Stored variant set exceeds the catalog bound';
const LEAF_NOT_SELLABLE_REASON = 'A selected search variant is no longer sellable';

/**
 * The page, its active leaf evidence and the leaf prices must share a statement snapshot. An import can replace
 * every position as soon as the statement ends. Keep the existing Czech attribution in the owner, but project only
 * its searchable fields and compact offer inputs (never histories or whole variant documents) for this page.
 * A product with *any* normalized rows no longer uses the old inline leaves, even when none is active.
 * With `texts` each leaf carries the folded text the search filter compares instead of the fields it is folded from.
 */
export const searchRowsSql = (scope: StoreScope, texts = false) => sql<unknown>`case when exists (
  select 1 from ${productVariants} existing where existing.tenant_id = ${scope.tenantId}::uuid
    and existing.legal_entity_id = ${scope.legalEntityId}::uuid and existing.product_id = ${outerProductId}
) then (
  select coalesce(json_agg(json_build_object(
    'id', v.variant_id, 'name', v.name, 'sku', v.sku, 'stockOnHand', v.stock_on_hand,
    ${
      texts
        ? sql`'text', ${variantTextSql}`
        : sql`'attributes', coalesce(v.document->>'attributes', ''),
    'description', coalesce(v.document->>'description', ''),
    'parameters', coalesce(v.document->'parameters', '[]'::jsonb)`
    },
    'localized', coalesce(v.document->'localized', '{}'::jsonb),
    'offer', jsonb_strip_nulls(jsonb_build_object(
      'priceMinor', v.price_minor, 'unit', v.document->'unit', 'sourceUnit', v.document->'sourceUnit',
      'imageSrc', v.document->'imageSrc', 'minimumQuantity', v.document->'minimumQuantity',
      'orderQuantityMode', v.document->'orderQuantityMode', 'originalPriceMinor', v.document->'originalPriceMinor',
      'packageQuantity', v.document->'packageQuantity', 'sourceOrderMultiple', v.document->'sourceOrderMultiple',
      'priceTiers', (select json_agg(json_build_object(
        'minimumQuantity', t.minimum_quantity, 'priceExcludingVatMinor', t.price_excluding_vat_minor,
        'priceMinor', t.price_minor) order by t.position) from ${priceTiers} t
        where t.tenant_id = v.tenant_id and t.legal_entity_id = v.legal_entity_id
          and t.product_id = v.product_id and t.variant_position = v.position)
    ))) order by v.position), '[]'::json)
  from (select position, tenant_id, legal_entity_id, product_id, variant_id, name, sku,
      stock_on_hand, price_minor, storefront_text, document from ${productVariants}
    where tenant_id = ${scope.tenantId}::uuid and legal_entity_id = ${scope.legalEntityId}::uuid
      and product_id = ${outerProductId} and active and variant_id is not null and price_minor is not null
    order by position limit ${MAX_PRODUCT_VARIANTS + 1}) v
) else (
  select coalesce(json_agg(json_build_object(
    'id', legacy.value->'id', 'name', legacy.value->'name', 'sku', legacy.value->'sku', 'stockOnHand', null,
    ${
      texts
        ? sql`'text', ${inlineTextSql}`
        : sql`'attributes', coalesce(legacy.value->>'attributes', ''),
    'description', coalesce(legacy.value->>'description', ''),
    'parameters', case when jsonb_typeof(legacy.value->'parameters') = 'array'
      then legacy.value->'parameters' else '[]'::jsonb end`
    },
    'localized', coalesce(legacy.value->'localized', '{}'::jsonb),
    'offer', jsonb_strip_nulls(jsonb_build_object(
      'grossPriceMinor', legacy.value->'grossPriceMinor', 'imageSrc', legacy.value->'imageSrc',
      'minimumQuantity', legacy.value->'minimumQuantity', 'orderQuantityMode', legacy.value->'orderQuantityMode',
      'originalPriceMinor', legacy.value->'originalPriceMinor', 'packageQuantity', legacy.value->'packageQuantity',
      'sourceOrderMultiple', legacy.value->'sourceOrderMultiple',
      'priceMinor', legacy.value->'priceMinor', 'sourceUnit', legacy.value->'sourceUnit', 'unit', legacy.value->'unit',
      'priceTiers', case when jsonb_typeof(legacy.value->'priceTiers') = 'array' then (
        select coalesce(jsonb_agg(jsonb_build_object('minimumQuantity', tier.value->'minimumQuantity',
          'priceExcludingVatMinor', tier.value->'priceExcludingVatMinor',
          'priceMinor', tier.value->'priceMinor') order by tier.position), '[]'::jsonb)
        from jsonb_array_elements(legacy.value->'priceTiers') with ordinality tier(value, position)
      ) end
    ))) order by legacy.position), '[]'::json)
  from jsonb_array_elements(coalesce(${products.document}->'variants', '[]'::jsonb)) with ordinality legacy(value, position)
  where legacy.position <= ${MAX_PRODUCT_VARIANTS + 1} and jsonb_typeof(legacy.value->'id') = 'string'
    and jsonb_typeof(legacy.value->'priceMinor') = 'number' and coalesce((legacy.value->>'active')::boolean, true)
) end`;

export const productPage = Effect.fn('MerchandiseQueries.productPage')(function* productPage(
  db: MerchandiseDb,
  scope: StoreScope,
  input: {
    readonly catalogHead?: boolean;
    readonly filters: readonly (SQL | undefined)[];
    /** Staff detail: the content, photo and price histories, which every other page leaves out. */
    readonly history?: boolean;
    readonly limit: number;
    readonly offset: number;
    readonly orderBy: readonly SQL[];
    readonly preferStock?: boolean;
    /** The search evidence each product of the page carries ({@link searchRowsSql}). */
    readonly searchRows?: SQL | undefined;
    /** The pace a longer read keeps over all its steps; a page read alone has its own. */
    readonly turn?: Effect.Effect<void>;
    readonly variantCount?: boolean;
    readonly variantPreview?: boolean;
    readonly variants: boolean;
    readonly variantSummary?: boolean;
  },
) {
  // The filters run once: the count and the page both read their matches, in one statement/snapshot, including an empty
  // or out-of-range page. A match carries only its id and the columns a page can be ordered by. The scoped executor has
  // no `with`, so a plain builder writes the subquery.
  const builder = new QueryBuilder();
  const matching = builder.$with('matching').as(
    builder
      .select({
        grossPriceMinor: products.grossPriceMinor,
        hasPhoto: products.hasPhoto,
        id: products.id,
        nameKey: products.nameKey,
        ordinal: products.ordinal,
        skuKey: products.skuKey,
        stockOnHand: products.stockOnHand,
        updatedAt: products.updatedAt,
      })
      .from(products)
      .where(and(whereScope(products, scope), ...input.filters)),
  );
  const orderedIn = (relation: string) => input.orderBy.map((order) => mapColumnsInSQLToAlias(order, relation));
  const counted = builder
    .select({ total: sql<number>`count(*)::int`.as('total') })
    .from(matching)
    .as('product_total');
  const selected = builder
    .select()
    .from(matching)
    .orderBy(...orderedIn('matching'))
    .limit(input.limit)
    .offset(input.offset)
    .as('product_match');
  const page = builder
    .with(matching)
    .select({
      grossPriceMinor: selected.grossPriceMinor,
      hasPhoto: selected.hasPhoto,
      id: selected.id,
      nameKey: selected.nameKey,
      ordinal: selected.ordinal,
      skuKey: selected.skuKey,
      stockOnHand: selected.stockOnHand,
      total: counted.total,
      updatedAt: selected.updatedAt,
    })
    .from(counted)
    .leftJoin(selected, sql`true`)
    .as('product_page');
  const tierVariantFilter = input.variants ? sql.empty() : sql`and t.variant_position = -1`;
  // Only the page's own rows are hydrated, never the ones its offset skips. Each relation is aggregated independently,
  // avoiding a variants × tiers join and tunnel round trips.
  const result = yield* query(
    db
      .select({
        // A company without a head row is an empty catalog at revision 0; only an unverified import answers null.
        head:
          input.catalogHead === true
            ? sql<StorefrontHeadEncoded | null>`coalesce((select json_build_object(
            'storefrontCatalogSettings', ${catalogHeads.storefrontCatalogSettings},
            'revision', ${catalogHeads.revision}, 'homepageFeaturedProductIds', ${featuredProductIdsOf(scope)})
          from ${catalogHeads} where ${whereScope(catalogHeads, scope)}
            and (${catalogHeads.bootstrapCheckpoint} is null
              or ${catalogHeads.bootstrapCheckpoint}->>'status' = 'VERIFIED')),
            case when not exists (select 1 from ${catalogHeads} where ${whereScope(catalogHeads, scope)})
              then json_build_object('revision', ${EMPTY_CATALOG_HEAD.revision}::int,
                'homepageFeaturedProductIds', ${featuredProductIdsOf(scope)}) end)`.as('head')
            : sql<StorefrontHeadEncoded | null>`null::json`.as('head'),
        matchedId: page.id,
        product: {
          ...productSelection,
          document: input.history === true ? products.document : withoutHistories.as('document'),
          searchRows: (input.searchRows ?? sql`null::json`).as('search_rows'),
          tierRows: sql<Parameters<typeof hydrateProducts>[2]>`(select coalesce(json_agg(json_build_object(
          'minimumQuantity', t.minimum_quantity, 'position', t.position,
          'priceExcludingVatMinor', t.price_excluding_vat_minor, 'priceMinor', t.price_minor,
          'productId', t.product_id, 'variantPosition', t.variant_position)), '[]'::json)
        from ${priceTiers} t
        where t.tenant_id = ${scope.tenantId}::uuid and t.legal_entity_id = ${scope.legalEntityId}::uuid
          and t.product_id = ${outerProductId}
          ${tierVariantFilter})`.as('tier_rows'),
          variantCount:
            input.variantCount === true
              ? sql<number>`(select count(*)::int from ${productVariants} v
            where v.tenant_id = ${scope.tenantId}::uuid and v.legal_entity_id = ${scope.legalEntityId}::uuid
              and v.product_id = ${outerProductId} and v.variant_id is not null
              and v.price_minor is not null)`.as('variant_count')
              : sql<number | null>`null::int`.as('variant_count'),
          variantPreview:
            input.variantPreview === true
              ? sql<typeof StorefrontVariantPreviewSchema.Encoded.variants>`(select coalesce(
              json_agg(json_strip_nulls(json_build_object('id', v.variant_id, 'localized', v.document->'localized',
                'name', v.name)) order by v.position), '[]'::json)
            from (select v.variant_id, v.name, v.document, v.position from ${productVariants} v
              where v.tenant_id = ${scope.tenantId}::uuid and v.legal_entity_id = ${scope.legalEntityId}::uuid
                and v.product_id = ${outerProductId} and v.variant_id is not null and v.price_minor is not null
                and v.active
              order by v.position limit 3) v)`.as('variant_preview')
              : sql<typeof StorefrontVariantPreviewSchema.Encoded.variants | null>`null::json`.as('variant_preview'),
          variantRows: input.variants
            ? sql<Parameters<typeof hydrateProducts>[1]>`(select coalesce(json_agg(json_build_object(
            'document', ${input.history === true ? sql`v.document` : sql`v.document - 'priceHistory'`},
            'grossPriceMinor', v.gross_price_minor, 'position', v.position,
            'productId', v.product_id,
            'stockOnHand', v.stock_on_hand, 'variantId', v.variant_id)), '[]'::json)
          from ${productVariants} v
          where v.tenant_id = ${scope.tenantId}::uuid and v.legal_entity_id = ${scope.legalEntityId}::uuid
            and v.product_id = ${outerProductId})`.as('variant_rows')
            : sql<Parameters<typeof hydrateProducts>[1]>`'[]'::json`.as('variant_rows'),
          variantSummary:
            input.variantSummary === true
              ? variantSummarySql(scope, input.preferStock === true).as('variant_summary')
              : sql<VariantSummaryEncoded | null>`null::json`.as('variant_summary'),
        },
        taxRates: sql<unknown>`(select ${catalogHeads.taxRates} from ${catalogHeads}
        where ${whereScope(catalogHeads, scope)})`.as('tax_rates'),
        total: page.total,
      })
      .from(page)
      .leftJoin(products, and(whereScope(products, scope), eq(products.id, page.id)))
      .orderBy(...orderedIn('product_page')),
    'Products could not be read',
  );
  const total = result[0]?.total ?? 0;
  const taxRates = yield* decodePageTaxRates(scope, result[0]?.taxRates ?? null);
  const pricedRates = sellableRatesOf(taxRates, yield* DateTime.now);
  const held = heldRatesOf(taxRates);
  // An empty page still answers one row, for its total and head. Its product is no match, though its relation arrays are
  // empty rather than null, so only the matched id tells.
  const rows = result.flatMap(({ matchedId, product }) => (matchedId === null || product === null ? [] : [product]));
  const variantRows = rows.flatMap((row) => row.variantRows);
  const tierRows = rows.flatMap((row) => row.tierRows);
  const turn = input.turn ?? makeFairTurn();
  const hydrated = yield* hydrateProducts(rows, variantRows, tierRows, turn).pipe(
    Effect.tapError(storedDocumentUndecodable(scope, 'products.document')),
    Effect.mapError(storedRowsFailure),
  );
  const records = yield* forEachInTurns(
    hydrated,
    Effect.fn('MerchandiseQueries.productRecord')(function* productRecord(
      { product, stock }: (typeof hydrated)[number],
      index: number,
    ) {
      const row = rows[index];
      if (row === undefined) {
        return yield* new MerchandiseStoreFailure({ reason: STORED_ROWS_REASON });
      }
      const [variantSummary, availability] = yield* Effect.all(
        [
          row.variantSummary === null ? Effect.void : Schema.decodeEffect(VariantSummarySchema)(row.variantSummary),
          input.variants ? Effect.void : Schema.decodeUnknownEffect(AvailabilitySchema)(row.availability),
        ],
        { concurrency: 1 },
      ).pipe(
        Effect.tapError(storedDocumentUndecodable(scope, 'products (list row)')),
        Effect.mapError(storedRowsFailure),
      );
      let record: ProductRecord;
      if (input.variants) {
        record = toProductRecord(product, stock, pricedRates, held);
      } else {
        const { offSaleBy: _by, priceHold: _hold, symmyStock: _stock, variants: _variants, ...rest } = product;
        record = {
          ...rest,
          lowStock: row.lowStock,
          stockOnHand: row.stockOnHand,
          stockValueMinor: row.stockValueMinor,
        };
        if (availability !== undefined) {
          record = { ...record, availability };
        }
        if (row.grossPriceMinor !== null) {
          record = { ...record, grossPriceMinor: row.grossPriceMinor };
        }
      }
      if (variantSummary !== undefined) {
        record = { ...record, variantSummary };
        if (row.variantPreview !== null) {
          const storefrontVariantPreview = yield* Schema.decodeEffect(StorefrontVariantPreviewSchema)({
            total: variantSummary.count,
            variants: row.variantPreview,
          }).pipe(
            Effect.tapError(storedDocumentUndecodable(scope, 'product_variants.document')),
            Effect.mapError(storedRowsFailure),
          );
          record = { ...record, storefrontVariantPreview };
        }
      }
      if (row.variantCount !== null) {
        record = { ...record, variantCount: row.variantCount };
      }
      return record;
    }),
    turn,
  );
  const rawHead = result[0]?.head;
  const head =
    rawHead === undefined || rawHead === null
      ? null
      : yield* Schema.decodeEffect(StorefrontHeadSchema)(rawHead).pipe(
          Effect.tapError(storedDocumentUndecodable(scope, 'catalog_heads (storefront head)')),
          Effect.mapError(storedRowsFailure),
        );
  return {
    head,
    held,
    products: records,
    rates: pricedRates,
    searchRows: rows.map((row) => row.searchRows),
    total,
  } satisfies ProductPage;
});

/** Archived products: only in a staff list that asks for them, and in the staff detail of one product. */
const archivedFilter = (view: RecordsView, storefront: boolean): SQL | undefined => {
  if (storefront) {
    return eq(products.archived, false);
  }
  if (view.archived === true) {
    return eq(products.archived, true);
  }
  return view.productId === undefined ? eq(products.archived, false) : undefined;
};

/** Use the company SKU indexes, then require the saved Catalog identity. A grouped shop product can
 * span Catalog parents, so only a standalone product must also match the Catalog parent. The JSON
 * references and the indexed lower(trim(sku)) expression have no Drizzle column equivalents. */
export const priceListTargets = Effect.fn('MerchandiseQueries.priceListTargets')(function* targets(
  db: MerchandiseDb,
  scope: StoreScope,
  items: NonNullable<RecordsView['priceListItems']>,
) {
  if (items.length === 0) {
    return [];
  }
  const staffProduct = and(
    whereScope(products, scope),
    eq(products.archived, false),
    sql`${products.document}->>'importedVia' = 'symmy'`,
    isNotNull(sql`${products.document}->>'catalogProductId'`),
  );
  const standalone = sql<string>`${products.document}->>'catalogVariantId'`;
  const grouped = sql<string>`${productVariants.document}->>'catalogVariantId'`;
  // The product document can retain the first leaf's reference. Once there are rows only a leaf can win.
  const leaves = db
    .select({ id: productVariants.productId })
    .from(productVariants)
    .where(and(whereScope(productVariants, scope), eq(productVariants.productId, outerProductId)));
  const singles = db
    .select({
      catalogVariantId: standalone.as('catalog_variant_id'),
      productId: products.id,
      variantId: sql<string | null>`null::text`.as('variant_id'),
    })
    .from(products)
    .where(
      and(
        staffProduct,
        notExists(leaves),
        or(
          ...items.map(({ catalogProductId, catalogVariantId, skus }) =>
            and(
              inArray(products.skuKey, skus.map(skuKeyOf)),
              eq(sql`${products.document}->>'catalogProductId'`, catalogProductId),
              eq(standalone, catalogVariantId),
            ),
          ),
        ),
      ),
    );
  // The product editor selects by local id, not position. A duplicate id cannot name one row.
  const sibling = alias(productVariants, 'sibling');
  const duplicate = db
    .select({ position: sibling.position })
    .from(sibling)
    .where(
      and(
        whereScope(sibling, scope),
        eq(sibling.productId, productVariants.productId),
        eq(sibling.variantId, productVariants.variantId),
        ne(sibling.position, productVariants.position),
      ),
    );
  const variants = db
    .select({
      catalogVariantId: grouped.as('catalog_variant_id'),
      productId: products.id,
      variantId: productVariants.variantId,
    })
    .from(productVariants)
    .innerJoin(products, and(staffProduct, eq(products.id, productVariants.productId)))
    .where(
      and(
        whereScope(productVariants, scope),
        isNotNull(productVariants.variantId),
        eq(productVariants.active, true),
        notExists(duplicate),
        or(
          ...items.map(({ catalogVariantId, skus }) =>
            and(inArray(sql`lower(trim(${productVariants.sku}))`, skus.map(skuKeyOf)), eq(grouped, catalogVariantId)),
          ),
        ),
      ),
    );
  // Count across both kinds before emitting an address. Never pick the first of several links.
  const matches = singles.unionAll(variants).as('matches');
  const rows = yield* query(
    db
      .select({
        catalogVariantId: matches.catalogVariantId,
        productId: min(matches.productId),
        variantId: min(matches.variantId),
      })
      .from(matches)
      .groupBy(matches.catalogVariantId)
      .having(eq(countRows(), 1)),
  );
  return yield* query(
    Schema.decodeUnknownEffect(Schema.Array(PriceListTargetSchema))(
      rows.map(({ catalogVariantId, productId, variantId }) =>
        variantId === null ? { catalogVariantId, productId } : { catalogVariantId, productId, variantId },
      ),
    ),
  );
});

const staffProductFilters = (view: RecordsView, storefront: boolean, scope: StoreScope): (SQL | undefined)[] => [
  archivedFilter(view, storefront),
  ...(storefront ? [eq(products.active, true), eq(products.published, true), sellableClassificationFilter(scope)] : []),
  view.productId === undefined ? undefined : eq(products.id, view.productId),
  view.productIds === undefined ? undefined : idsFilter(products.id, view.productIds),
  view.taggedProductIds === undefined ? undefined : idsFilter(products.id, view.taggedProductIds),
  view.importedVia === undefined ? undefined : sql`${products.document}->>'importedVia' = 'symmy'`,
  view.slug === undefined ? undefined : eq(products.slug, view.slug),
  view.categoryId === undefined
    ? undefined
    : or(eq(products.categoryId, view.categoryId), sql`${products.categoryPathIds} @> ${textArray([view.categoryId])}`),
  ...containsAll(products.searchText, wordsOf(view.search)),
  view.active === undefined ? undefined : eq(products.active, view.active),
  view.category === undefined ? undefined : eq(products.category, view.category),
  view.lowStockOnly === true ? eq(products.lowStock, true) : undefined,
];

const staffProductOrder = (sort: RecordsView['productSort']): SQL[] =>
  Match.value(sort).pipe(
    Match.when('name', () => [asc(products.nameKey), asc(products.ordinal)]),
    Match.when('sku', () => [asc(products.skuKey)]),
    Match.when('price-asc', () => [sql`${products.grossPriceMinor} asc nulls last`, asc(products.ordinal)]),
    Match.when('price-desc', () => [sql`${products.grossPriceMinor} desc nulls last`, asc(products.ordinal)]),
    Match.when('stock-asc', () => [asc(products.stockOnHand), asc(products.ordinal)]),
    Match.when('stock-desc', () => [desc(products.stockOnHand), asc(products.ordinal)]),
    Match.when('updated-desc', () => [desc(products.updatedAt), asc(products.ordinal)]),
    Match.orElse(() => [asc(products.ordinal)]),
  );

/** Variants one staff detail page may carry in total (one product can hold ~400, ~400 kB): see `RecordsView`. */
export const DETAIL_VARIANT_BUDGET = 200;

/**
 * Variants one page of a whole-catalogue walk (a storefront `full` read from an `offset`) may carry: about 2 MB of the
 * AKROS catalogue. Longer texts end the page sooner, at {@link WALK_PAGE_BYTES}.
 */
export const WALK_VARIANT_BUDGET = 2 * MAX_PRODUCT_VARIANTS;
/** Bytes of products one walk page may carry; the Storefront API edge reads at most 4 MiB of the whole answer. */
export const WALK_PAGE_BYTES = 3 * 1024 * 1024;

/** How many leading products of these sizes fit `budget`; the first one always, so a walk advances. */
export const countWithinBytes = (sizes: readonly number[], budget: number): number => {
  let bytes = 0;
  const end = sizes.findIndex((size, index) => {
    bytes += size;
    return index > 0 && bytes > budget;
  });
  return end === -1 ? sizes.length : end;
};

/** A whole-catalogue walk reads detail pages by offset. */
const isWalk = (catalog: StorefrontCatalogQuery, detail: boolean) => detail && catalog.offset !== undefined;

const encodeProduct = Schema.encodeEffect(Schema.fromJsonString(ProductRecordSchema));
/** The products of a detail page as they travel; a walk page also ends by its size. */
const withinPageBytes = Effect.fnUntraced(function* withinPageBytes(
  records: readonly ProductRecord[],
  walk: boolean,
  turn: Effect.Effect<void>,
): Effect.fn.Return<readonly ProductRecord[], MerchandiseStoreFailure> {
  if (!walk) {
    return records;
  }
  const sizes = yield* forEachInTurns(
    records,
    (record) => encodeProduct(record).pipe(Effect.map((json) => Buffer.byteLength(json) + 1)),
    turn,
  ).pipe(Effect.mapError(storedRowsFailure));
  return records.slice(0, countWithinBytes(sizes, WALK_PAGE_BYTES));
});

/**
 * How many leading rows of a page a detail read takes: up to `limit`, and while their variants stay within `budget`.
 * The first row is always taken, so paging advances even past one product with more variants than the budget.
 */
export const rowsWithinVariantBudget = (
  rows: readonly { readonly variantCount?: number }[],
  limit: number,
  budget = DETAIL_VARIANT_BUDGET,
): number => {
  let count = 0;
  let variants = 0;
  for (const row of rows) {
    const rowVariants = row.variantCount ?? 0;
    if (count === limit || (count > 0 && variants + rowVariants > budget)) {
      break;
    }
    count += 1;
    variants += rowVariants;
  }
  return count;
};

/** A staff page of products; `total` only when the read asked for it. */
interface StaffProductPage {
  readonly nextOffset?: number | undefined;
  readonly products: readonly ProductRecord[];
  readonly total?: number | undefined;
  readonly truncatedByBudget: boolean;
}

/** A staff page of orders; `total` only when the read asked for it. */
interface StaffOrderPage {
  readonly orders: RecordsResponse['orders'];
  readonly total?: number | undefined;
}

/** Whether the staff read's answer carries `total`; a read that does not say gets every total. */
export const asksTotal = (view: RecordsView, total: RecordsTotal): boolean => view.totals?.includes(total) ?? true;

/**
 * Staff (and plain storefront) product page; customers never see price, content or photo history. A summary page
 * holds `limit` rows. A detail page holds `limit` products while their variants fit the budget: the rows are chosen by
 * their variant counts first, and only the chosen products are read with their variants. `nextOffset` is the offset of
 * the following page when products remain; `truncatedByBudget` says the budget, not `limit`, ended the page.
 */
export const staffProducts = Effect.fn('MerchandiseQueries.staffProducts')(function* staffProducts(
  db: MerchandiseDb,
  scope: StoreScope,
  view: RecordsView,
  storefront: boolean,
) {
  const requested = view.limit ?? DEFAULT_PRODUCT_LIMIT;
  // No rows and no asked count: counting would read every product of the company for nothing.
  if (requested === 0 && !storefront && !asksTotal(view, 'matchingProducts')) {
    const noRows: StaffProductPage = { products: [], truncatedByBudget: false };
    return noRows;
  }
  const summary = view.summary === true;
  const offset = view.offset ?? 0;
  const filters = staffProductFilters(view, storefront, scope);
  const orderBy = staffProductOrder(view.productSort);
  // The budget always admits the first product, so a detail of at most one needs no counting pass.
  const single = !summary && (requested === 1 || view.productId !== undefined);
  const listed = yield* productPage(db, scope, {
    filters,
    history: single && !storefront,
    limit: requested,
    offset,
    orderBy,
    variantCount: !single,
    variants: single,
    variantSummary: summary,
  });
  const count = summary ? listed.products.length : rowsWithinVariantBudget(listed.products, requested);
  const page =
    summary || single || count === 0
      ? listed
      : yield* productPage(db, scope, {
          filters,
          history: !storefront,
          limit: count,
          offset,
          orderBy,
          variantCount: false,
          variants: true,
          variantSummary: false,
        });
  const rows = page.products.map((record): ProductRecord => {
    if (summary) {
      const { contentHistory: _history, photoLibrary: _library, ...row } = record;
      const withoutHistory = { ...row, priceHistory: [] };
      return storefront
        ? withStorefrontVat(withoutHistory, page.rates, page.held)
        : withStaffVat(withoutHistory, page.rates, page.held);
    }
    if (!storefront) {
      return withStaffVat(record, page.rates, page.held);
    }
    const {
      contentHistory: _content,
      formerSlugs: _former,
      photoLibrary: _library,
      sourceLocales: _owned,
      variants: _raw,
      ...publicProduct
    } = record;
    const projected = withStorefrontVat({ ...publicProduct, priceHistory: [] }, page.rates, page.held);
    return record.variantRecords === undefined
      ? projected
      : {
          ...projected,
          variantRecords: record.variantRecords.map((variant) => ({ ...variant, priceHistory: [] })),
        };
  });
  const shown = rows.length;
  const answer: StaffProductPage = {
    nextOffset: shown > 0 && offset + shown < page.total ? offset + shown : undefined,
    products: rows,
    total: storefront || asksTotal(view, 'matchingProducts') ? page.total : undefined,
    truncatedByBudget: count < listed.products.length,
  };
  return answer;
});

/** At most this many distinct product category labels; free-text categories of one company stay far below it. */
const PRODUCT_CATEGORY_LIMIT = 500;

/**
 * The distinct `category` labels of the company's (non-archived) products with their product counts, in Czech
 * alphabetical order: the staff category filter of companies without a storefront category tree.
 */
export const productCategoryCounts = Effect.fn('MerchandiseQueries.productCategoryCounts')(
  function* productCategoryCounts(db: MerchandiseDb, scope: StoreScope) {
    const rows = yield* query(
      db
        .select({ name: products.category, productCount: sql<number>`count(*)::int` })
        .from(products)
        .where(and(whereScope(products, scope), eq(products.archived, false)))
        .groupBy(products.category)
        .orderBy(asc(products.category))
        .limit(PRODUCT_CATEGORY_LIMIT),
      'Product categories could not be read',
    );
    return rows.toSorted((left, right) => left.name.localeCompare(right.name, 'cs'));
  },
);

/**
 * The product answering to `slug` in any shop language: its Czech slug, one of its other-language slugs, or one it had
 * before (the page then moves to the slug it shows now). One path reads both, so each document is opened once.
 */
const productSlugIs = (slug: string) =>
  or(
    eq(products.slug, slug),
    sql`jsonb_path_exists(${products.document},
      '$ ? (@.localized.*.slug == $slug || @.formerSlugs.*[*] == $slug)', jsonb_build_object('slug', ${slug}::text))`,
  );

/** `localized` (a `LocalizedNamesSchema` object, or null) holds `slug` in one of its languages. */
const holdsLocalizedSlug = (localized: AnyPgColumn, slug: string) =>
  sql`exists (select 1 from jsonb_each(case when jsonb_typeof(${localized}) = 'object' then ${localized}
    else '{}'::jsonb end) localized_name where localized_name.value->>'slug' = ${slug})`;

/** `former` (a `FormerSlugsSchema` object, or null) holds `slug` in one of its languages. */
const holdsFormerSlug = (former: AnyPgColumn, slug: string) =>
  sql`exists (select 1 from jsonb_each(case when jsonb_typeof(${former}) = 'object' then ${former}
      else '{}'::jsonb end) former_language,
    jsonb_array_elements_text(case when jsonb_typeof(former_language.value) = 'array' then former_language.value
      else '[]'::jsonb end) former_slug
    where former_slug = ${slug})`;

/**
 * Scoped scalar subquery: resolve a slug (Czech or another language) in the consuming statement, not a separate round
 * trip. The Czech slug has an index; the names of every category are read only when no category holds it.
 */
const categoryIdBySlug = (db: MerchandiseDb, scope: StoreScope, slug: string) => {
  const idWhere = (condition: SQL | undefined) =>
    db
      .select({ id: categories.id })
      .from(categories)
      .where(and(whereScope(categories, scope), condition))
      .limit(1);
  return sql<string | null>`coalesce(${idWhere(eq(categories.slug, slug))}, ${idWhere(
    or(holdsLocalizedSlug(categories.localized, slug), holdsFormerSlug(categories.formerSlugs, slug)),
  )})`;
};

const labelFilter = (label: NonNullable<StorefrontCatalogQuery['label']>) => {
  if (label === 'action') {
    return eq(products.isAction, true);
  }
  if (label === 'recommended') {
    return eq(products.isRecommended, true);
  }
  if (label === 'sale') {
    return eq(products.isSale, true);
  }
  return eq(products.isNew, true);
};
const storefrontBaseOrder = (catalog: StorefrontCatalogQuery, featuredIds: SQL): SQL[] => {
  if (catalog.productIds !== undefined) {
    return [sql`array_position(${textArray(catalog.productIds)}, ${products.id})`];
  }
  if (catalog.featured === true) {
    return [sql`array_position(${featuredIds}, ${products.id}) asc nulls last`, asc(products.ordinal)];
  }
  return [asc(products.ordinal)];
};
const storefrontPriceOrder = (sort: StorefrontCatalogQuery['sort'], ranked: SQL[]): SQL[] => {
  if (sort === 'price-asc') {
    return [sql`${products.grossPriceMinor} asc nulls last`, ...ranked];
  }
  if (sort === 'price-desc') {
    return [sql`${products.grossPriceMinor} desc nulls last`, ...ranked];
  }
  return ranked;
};

const categoryReadFailure = 'Categories could not be read';

const IN_STOCK = ['IN_STOCK', 'LOW_STOCK'];

/**
 * Hides orphan source variants from the storefront's listings when its saved policy says so, read in the same
 * snapshot as the filtered count and page. An orphan whose category sells no main product stays listed: nothing else
 * there leads to it, and hiding it would empty the category. Exact reads still resolve hidden ones for saved links and
 * carts. The few orphans come from their partial index, so a listing opens no product's document. `is true` and `not in`
 * keep both lists hashed and read once; as joins PostgreSQL may repeat them for every orphan (seconds, not milliseconds).
 */
const mainSourceListingFilter = (
  scope: StoreScope,
  catalog: Pick<typeof StorefrontCatalogQuerySchema.Encoded, 'storefrontAppId' | 'slug' | 'productIds'>,
): SQL | undefined =>
  catalog.storefrontAppId === undefined || catalog.slug !== undefined || catalog.productIds !== undefined
    ? undefined
    : sql`(not coalesce((select (${catalogHeads.storefrontCatalogSettings}->${catalog.storefrontAppId}->>'mainSourceProductsOnly')::boolean
        from ${catalogHeads} where ${whereScope(catalogHeads, scope)}),
        ${mainSourceProductsOnlyFor({}, catalog.storefrontAppId)})
      or not exists (select 1 from ${products} orphan
        where orphan.tenant_id = ${scope.tenantId}::uuid and orphan.legal_entity_id = ${scope.legalEntityId}::uuid
          and orphan.id = ${outerProductId} and orphan.document->>'sourceBaseProduct' = 'false'
          and (orphan.category_id in (select main.category_id from ${products} main
            where main.tenant_id = ${scope.tenantId}::uuid and main.legal_entity_id = ${scope.legalEntityId}::uuid
              and main.active and main.published and not main.archived
              and main.id not in (select mark.id from ${products} mark
                where mark.tenant_id = ${scope.tenantId}::uuid and mark.legal_entity_id = ${scope.legalEntityId}::uuid
                  and mark.document->>'sourceBaseProduct' = 'false'))) is true))`;

const storefrontFilters = (catalog: StorefrontCatalogQuery, featuredIds: SQL, categoryId: SQL | undefined) => [
  eq(products.archived, false),
  eq(products.active, true),
  eq(products.published, true),
  catalog.featured === true
    ? or(sql`${products.id} = any(${featuredIds})`, eq(products.isRecommended, true))
    : undefined,
  catalog.productIds === undefined ? undefined : idsFilter(products.id, catalog.productIds),
  categoryId === undefined
    ? undefined
    : or(eq(products.categoryId, categoryId), sql`${products.categoryPathIds} @> array[${categoryId}]::text[]`),
  catalog.label === undefined ? undefined : labelFilter(catalog.label),
  // A product without a price (an empty column) matches no price bound, never one as if it cost 0.
  catalog.minMinor === undefined ? undefined : sql`${products.grossPriceMinor} >= ${catalog.minMinor}`,
  catalog.maxMinor === undefined ? undefined : sql`${products.grossPriceMinor} <= ${catalog.maxMinor}`,
  catalog.availability === 'in-stock' ? inArray(products.availability, IN_STOCK) : undefined,
  catalog.availability === 'out-of-stock' ? sql`${products.availability} not in ('IN_STOCK', 'LOW_STOCK')` : undefined,
];

/** Market-currency price bounds as the equivalent CZK bounds of the stored gross prices. */
const catalogInCzk = (catalog: StorefrontCatalogQuery, pricing: Option.Option<StoredMarket>): StorefrontCatalogQuery =>
  Option.match(pricing, {
    onNone: () => catalog,
    onSome: (market) => ({ ...catalog, ...czkBoundsForMarket(catalog, market) }),
  });

/**
 * The stored texts carry the search, so a query folds no document. Only a variant without a SKU of its own (it answers
 * to its product's) and a historical inline leaf (no variant row) are folded here.
 */
const storefrontSearchFilter = (scope: StoreScope, words: readonly string[]) => {
  if (words.length === 0) {
    return sql`true`;
  }
  const patterns = textArray(words.map((word) => `%${likeEscape(word)}%`));
  const parent = products.storefrontText;
  const owned = sql`v.tenant_id = ${scope.tenantId}::uuid and v.legal_entity_id = ${scope.legalEntityId}::uuid
    and v.product_id = ${outerProductId}`;
  return sql`(${parent} like all (${patterns}) or exists (
      select 1 from ${productVariants} v
      where ${owned} and v.active and v.variant_id is not null and v.price_minor is not null
        and (${parent} || ' ' || ${variantTextSql}) like all (${patterns})
    ) or (not exists (select 1 from ${productVariants} v where ${owned}) and exists (
      select 1 from jsonb_array_elements(${products.document}->'variants') legacy
      where jsonb_typeof(legacy.value->'id') = 'string' and jsonb_typeof(legacy.value->'priceMinor') = 'number'
        and coalesce((legacy.value->>'active')::boolean, true)
        and (${parent} || ' ' || ${inlineTextSql}) like all (${patterns})
    )))`;
};

const technicalTextSql = (folded: AnyPgColumn) => sql`"demo_merchandise"."storefront_technical_text"(${folded})`;

/** `searchRankOf` in PostgreSQL. `offset 0` keeps the two folds to one each per matching product. */
const searchRankSql = ({ needle, standards, words }: SearchQuery) => {
  const part = `%${likeEscape(needle)}%`;
  const named = standards.map((pattern) => sql`(keys.name || ' ' || keys.sku) ~ ${pattern}`);
  return sql`(select case
      when keys.name = ${needle} or keys.sku = ${needle} then 0
      else case when ${and(...named) ?? sql`true`} then 0 else 3 end
        + case when keys.name like ${part} or keys.sku like ${part} then 1
          when ${and(...containsAll(sql`(keys.name || ' ' || keys.sku)`, words))} then 2 else 3 end
      end
    from (select ${technicalTextSql(products.nameKey)} as name, ${technicalTextSql(products.skuKey)} as sku offset 0) keys)`;
};

const SearchVariantRowSchema = Schema.Struct({
  attributes: Schema.String,
  description: Schema.String,
  id: VariantIdSchema,
  localized: LocalizedVariantNamesSchema,
  name: Schema.String,
  offer: Schema.Record(Schema.String, Schema.Unknown),
  parameters: Schema.Array(CatalogParameterSchema),
  sku: Schema.OptionFromNullOr(Schema.String),
  /** Historical inline leaves have no normalized stock row. */
  stockOnHand: Schema.OptionFromNullOr(Schema.Number),
});
type SearchVariantRow = typeof SearchVariantRowSchema.Type;

const searchPlanOf = (product: ProductRecord, rows: readonly SearchVariantRow[], search: SearchQuery) => {
  const { attributed, productMatches } = attributeStorefrontSearch(product, rows, search);
  let kind: SearchMatch['kind'] = 'unattributed';
  let selected: SearchVariantRow | undefined;
  if (attributed.length === 1) {
    kind = 'single';
    [selected] = attributed;
  } else if (attributed.length > 1) {
    kind = 'multiple';
  } else {
    if (productMatches) {
      kind = 'product';
    }
    selected = rows.length === 1 ? rows[0] : undefined;
  }
  return { count: attributed.length, kind, product, selected };
};
type SearchPlan = ReturnType<typeof searchPlanOf>;

type SellableVariant = Parameters<typeof toVariantRecord>[1];

/**
 * Active leaves of one product as the owner prices and stocks them, in the given order, with the VAT rate their prices
 * include. The product is resolved once for all of them: a page of suggestions holds thousands of leaves.
 */
export const pricedLeavesOf = Effect.fnUntraced(function* pricedLeavesOf(
  product: ProductRecord,
  leaves: readonly { readonly stockOnHand: Option.Option<number>; readonly variant: SellableVariant }[],
  rates: SellableVatRates,
  held: HeldProductRates,
) {
  const { taxClassificationCode } = product;
  if (taxClassificationCode === undefined) {
    return yield* new MerchandiseStoreFailure({ reason: 'A selected search product has no VAT classification' });
  }
  const owner = { ...product, taxClassificationCode };
  const vatRate = productRateOf(owner, rates, held);
  if (vatRate === undefined) {
    return yield* new MerchandiseStoreFailure({ reason: LEAF_NOT_SELLABLE_REASON });
  }
  // A historical inline leaf has no normalized variant row, so no stock of its own: it counts as none.
  const records = leaves.map(({ stockOnHand, variant }) =>
    toVariantRecord(
      owner,
      variant,
      Option.getOrElse(stockOnHand, () => 0),
      vatRate,
    ),
  );
  return { records, vatRate };
});

const searchMatchOf = Effect.fn('MerchandiseQueries.searchMatchOf')(function* searchMatchOf(
  scope: StoreScope,
  plan: SearchPlan,
  pricing: Option.Option<StoredMarket>,
  rates: SellableVatRates,
  held: HeldProductRates,
): Effect.fn.Return<SearchMatch, MerchandiseStoreFailure> {
  if (plan.kind === 'multiple') {
    return { count: plan.count, kind: 'multiple' };
  }
  if (plan.selected === undefined) {
    return { kind: plan.kind === 'product' ? 'product' : 'unattributed' };
  }
  const { id, name, offer: stored, sku, stockOnHand } = plan.selected;
  const leafInput = { ...stored, active: true, attributes: '', id, name };
  const variant = yield* Schema.decodeUnknownEffect(ProductVariantSchema)(
    Option.isSome(sku) ? { ...leafInput, sku: sku.value } : leafInput,
  ).pipe(Effect.tapError(storedDocumentUndecodable(scope, SEARCH_ROWS)), Effect.mapError(storedRowsFailure));
  if (!isRealVariant(variant)) {
    return yield* new MerchandiseStoreFailure({ reason: LEAF_NOT_SELLABLE_REASON });
  }
  const { records, vatRate } = yield* pricedLeavesOf(plan.product, [{ stockOnHand, variant }], rates, held);
  const [leaf] = records;
  const grossPriceMinor = leaf?.grossPriceMinor;
  if (leaf === undefined || grossPriceMinor === undefined) {
    return yield* new MerchandiseStoreFailure({ reason: LEAF_NOT_SELLABLE_REASON });
  }
  const offer = searchVariantOffer({ ...leaf, grossPriceMinor }, pricing, vatRate);
  return plan.kind === 'single'
    ? { kind: 'single', variant: offer }
    : { kind: plan.kind === 'product' ? 'product' : 'unattributed', onlyVariant: offer };
});

/** The evidence one product of a search page carries, in the shape its statement selected. */
export const decodeSearchRows = <A, I>(
  scope: StoreScope,
  schema: Schema.Codec<A, I>,
  page: Pick<ProductPage, 'searchRows'>,
  index: number,
) =>
  Schema.decodeUnknownEffect(schema)(page.searchRows[index]).pipe(
    Effect.tapError(storedDocumentUndecodable(scope, SEARCH_ROWS)),
    Effect.mapError(storedRowsFailure),
  );

export const withinVariantBound = <Row>(rows: readonly Row[]) =>
  rows.length > MAX_PRODUCT_VARIANTS
    ? Effect.fail(new MerchandiseStoreFailure({ reason: VARIANT_SET_OVERFLOW_REASON }))
    : Effect.succeed(rows);

const currentSearchMatches = Effect.fn('MerchandiseQueries.currentSearchMatches')(function* currentSearchMatches(
  scope: StoreScope,
  page: ProductPage,
  search: SearchQuery,
  pricing: Option.Option<StoredMarket>,
) {
  if (search.words.length === 0) {
    return new Map<string, SearchMatch>();
  }
  const matches = yield* Effect.forEach(
    page.products,
    Effect.fn('MerchandiseQueries.matchProduct')(function* matchProduct(product: ProductRecord, index: number) {
      const rows = yield* decodeSearchRows(scope, Schema.Array(SearchVariantRowSchema), page, index).pipe(
        Effect.flatMap(withinVariantBound),
      );
      const plan = searchPlanOf(product, rows, search);
      const match = yield* searchMatchOf(scope, plan, pricing, page.rates, page.held);
      return [product.id, match] as const;
    }),
    { concurrency: 1 },
  );
  return new Map(matches);
});

/**
 * Storefront catalog page: visible products (active, published, not archived), filters AND-ed, relevance or price
 * order, one page. Listing cards (`fields: 'card'`) never hydrate variants; they carry only a three-name preview
 * and `variantSummary` from the same SQL snapshot.
 * With `market` (the catalog's resolved `marketId`) only that market's offer is listed and every price is in its
 * currency.
 */
/** The offset of the next catalogue page when products remain after this one, else nothing. */
export const nextCatalogOffset = (offset: number, shown: number, total: number): number | undefined =>
  shown > 0 && offset + shown < total ? offset + shown : undefined;

/**
 * One storefront catalogue page: a card or narrowed-variant page reads its rows in one statement; a detail page
 * (no `variantIds`) holds `pageSize` products while their variants fit the budget, as staffProducts does — the rows
 * are chosen by their variant counts first, and only the chosen products are read with their variants.
 */
const storefrontPage = Effect.fn('MerchandiseQueries.storefrontPage')(function* storefrontPage(
  db: MerchandiseDb,
  scope: StoreScope,
  input: {
    readonly detail: boolean;
    readonly fields: 'full' | 'card';
    readonly filters: readonly (SQL | undefined)[];
    readonly offset: number;
    readonly orderBy: readonly SQL[];
    readonly pageSize: number;
    readonly search: boolean;
    readonly turn: Effect.Effect<void>;
    readonly variantBudget: number;
  },
) {
  const preferStock = (yield* storefrontKindOf(scope.legalEntityId)) === 'akros';
  const listed = yield* productPage(db, scope, {
    catalogHead: true,
    filters: input.filters,
    limit: input.pageSize,
    offset: input.offset,
    orderBy: input.orderBy,
    preferStock,
    searchRows: input.search && !input.detail ? searchRowsSql(scope) : undefined,
    turn: input.turn,
    variantCount: input.detail,
    variantPreview: input.fields === 'card',
    variants: input.fields === 'full' && !input.detail,
    variantSummary: true,
  });
  const count = input.detail
    ? rowsWithinVariantBudget(listed.products, input.pageSize, input.variantBudget)
    : listed.products.length;
  if (!input.detail || count === 0) {
    return listed;
  }
  return yield* productPage(db, scope, {
    catalogHead: true,
    filters: input.filters,
    limit: count,
    offset: input.offset,
    orderBy: input.orderBy,
    preferStock,
    searchRows: input.search ? searchRowsSql(scope) : undefined,
    turn: input.turn,
    variants: true,
    variantSummary: true,
  });
});

const storefrontPageSize = (catalog: StorefrontCatalogQuery) => {
  const requested = catalog.pageSize ?? DEFAULT_STOREFRONT_PAGE_SIZE;
  if ((catalog.fields ?? 'full') !== 'full' || catalog.variantIds === undefined) {
    return requested;
  }
  // Only an explicit cart selects both dimensions. Keep unscoped full pages bounded separately.
  return Math.min(requested, catalog.productIds === undefined ? DEFAULT_PRODUCT_LIMIT : MAX_STOREFRONT_CART_LINES);
};

/** A stored product as its storefront shows it: its VAT rate, the public shape and every price in the market currency. */
export const storefrontProductOf = (
  record: ProductRecord,
  page: Pick<ProductPage, 'held' | 'rates'>,
  fields: 'card' | 'full',
  pricing: Option.Option<StoredMarket>,
): ProductRecord => {
  const product = toStorefrontProduct(withStorefrontVat(record, page.rates, page.held), fields);
  return Option.match(pricing, {
    onNone: () => product,
    onSome: (market) => productInMarketCurrency(product, market),
  });
};

export const CATALOG_NOT_INITIALIZED_REASON = 'The storefront catalog is not initialized';

export const storefrontProducts = Effect.fn('MerchandiseQueries.storefrontProducts')(function* storefrontProducts(
  db: MerchandiseDb,
  scope: StoreScope,
  input: { readonly market?: CatalogMarketScope; readonly query: StorefrontCatalogQuery },
) {
  const { offer, pricing } = input.market ?? NO_CATALOG_MARKET;
  const catalog = catalogInCzk(input.query, pricing);
  const featuredIds = sql`${featuredProductIdsOf(scope)}::text[]`;
  const categoryId = catalog.categorySlug === undefined ? undefined : categoryIdBySlug(db, scope, catalog.categorySlug);
  const search = readSearchQuery(catalog.q ?? '');
  const { words } = search;
  const baseFilters = [
    ...storefrontFilters(catalog, featuredIds, categoryId),
    mainSourceListingFilter(scope, catalog),
    sellableClassificationFilter(scope),
    Option.getOrUndefined(offer),
  ];
  const filters = [...baseFilters, storefrontSearchFilter(scope, words)];
  const relevance = words.length === 0 ? [] : [searchRankSql(search), desc(products.hasPhoto)];
  const base = storefrontBaseOrder(catalog, featuredIds);
  const named = catalog.sort === 'name' || (catalog.sort === undefined && words.length > 0);
  const ranked = named ? [...relevance, asc(products.nameKey), asc(products.ordinal)] : base;
  const orderBy = storefrontPriceOrder(catalog.sort, ranked);
  const fields = catalog.fields ?? 'full';
  const pageSize = storefrontPageSize(catalog);
  const page = catalog.page ?? 1;
  const offset = catalog.offset ?? (page - 1) * pageSize;
  const variantIds = catalog.variantIds === undefined ? undefined : new Set(catalog.variantIds);
  // A detail page (no `variantIds`) holds `pageSize` products while their variants fit the budget, as staffProducts
  // does: the rows are chosen by their variant counts first, and only the chosen products are read with their variants.
  // The budget always admits the first product, so a one-product page needs no counting pass.
  const detail =
    fields === 'full' && catalog.variantIds === undefined && pageSize > 1 && catalog.productIds?.length !== 1;
  const walk = isWalk(catalog, detail);
  const turn = makeFairTurn();
  const readPage = (address?: SQL) =>
    storefrontPage(db, scope, {
      detail,
      fields,
      filters: [...filters, address],
      offset,
      orderBy,
      pageSize,
      search: words.length > 0,
      turn,
      variantBudget: walk ? WALK_VARIANT_BUDGET : DETAIL_VARIANT_BUDGET,
    });
  const { slug } = catalog;
  // The Czech slug has an index; the other languages and former slugs live in the documents, so `productSlugIs` reads
  // every product. It runs only when no product the filters allow holds the slug as its Czech one.
  const direct = yield* readPage(slug === undefined ? undefined : eq(products.slug, slug));
  const result = slug === undefined || direct.total > 0 ? direct : yield* readPage(productSlugIs(slug));
  if (result.head === null) {
    return yield* new MerchandiseStoreFailure({ reason: CATALOG_NOT_INITIALIZED_REASON });
  }
  const matches = yield* currentSearchMatches(scope, result, search, pricing);
  const converted = yield* forEachInTurns(
    result.products,
    (record) =>
      Effect.sync(() => {
        const product = storefrontProductOf(
          variantIds === undefined || record.variantRecords === undefined
            ? record
            : { ...record, variantRecords: record.variantRecords.filter((variant) => variantIds.has(variant.id)) },
          result,
          fields,
          pricing,
        );
        const match = matches.get(record.id);
        // The singleton was converted separately from its canonical source exactly once; attach AFTER product conversion.
        return match === undefined ? product : { ...product, searchMatch: match };
      }),
    turn,
  );
  const shown = yield* withinPageBytes(converted, walk, turn);
  return {
    head: result.head,
    nextOffset: nextCatalogOffset(offset, shown.length, result.total),
    page,
    pageSize,
    products: shown,
    total: result.total,
  };
});

// ------------------------------------------------------------------------------------------------ categories

// ------------------------------------------------------------------------------------------------ category search

/** Ancestors joined per category; the trail stops there (as the editor's own trail walk does). */
const TRAIL_DEPTH = 12;
/** Candidates PostgreSQL pre-ranks for one search; the server ranks them and returns the best `limit`. */
const CATEGORY_CANDIDATE_LIMIT = 200;
const ancestors = Array.from({ length: TRAIL_DEPTH }, (_, index) =>
  alias(categories, `category_ancestor_${index + 1}`),
);
/** Root-first path label built in PostgreSQL, so a search never ships the whole tree to the Worker. */
const trailExpression = sql<string>`concat_ws(' › ', ${sql.join(
  ancestors.toReversed().map((ancestor) => ancestor.name),
  sql`, `,
)}, ${categories.name})`;
// Lower case without diacritics, as `foldCategoryText` folds the query (PostgreSQL here has no unaccent).
const FOLD_FROM = 'áäčďéěëíĺľňóôöŕřšťúůüýžàâçèêîïùûÿåãõñ';
const FOLD_TO = 'aacdeeeillnooorrstuuuyzaaceeiiuuyaaon';
const folded = (value: SQL | AnyPgColumn) => sql<string>`translate(lower(${value}), ${FOLD_FROM}, ${FOLD_TO})`;

const depthExpression = sql<number>`${sql.join(
  ancestors.map((ancestor) => sql`(${ancestor.id} is not null)::int`),
  sql` + `,
)} + 1`;

/** Categories of the company matching `condition`, each with its path label, depth and the match count. */
const withAncestors = (db: MerchandiseDb, scope: StoreScope, condition?: SQL) => {
  let statement = db
    .select({
      depth: depthExpression,
      id: categories.id,
      name: categories.name,
      slug: categories.slug,
      total: sql<number>`(count(*) over ())::int`,
      trail: trailExpression,
    })
    .from(categories)
    .$dynamic();
  let child: {
    readonly id: AnyPgColumn;
    readonly legalEntityId: AnyPgColumn;
    readonly parentId: AnyPgColumn;
    readonly tenantId: AnyPgColumn;
  } = categories;
  for (const ancestor of ancestors) {
    statement = statement.leftJoin(
      ancestor,
      and(
        eq(ancestor.tenantId, child.tenantId),
        eq(ancestor.legalEntityId, child.legalEntityId),
        eq(ancestor.id, child.parentId),
      ),
    );
    child = ancestor;
  }
  return statement.where(and(whereScope(categories, scope), condition));
};

/**
 * Tree categories whose path or slug carries every word of `text` (case- and diacritics-insensitive), best first,
 * at most `limit`; blank text lists the top-level categories. PostgreSQL filters and pre-ranks (own name carries the
 * last word, then shallower paths), the Worker ranks those candidates like the editor's picker did.
 */
export const searchCategoryTrails = Effect.fn('MerchandiseQueries.searchCategoryTrails')(function* searchCategoryTrails(
  db: MerchandiseDb,
  scope: StoreScope,
  input: { readonly limit?: number | undefined; readonly text: string },
) {
  const limit = input.limit ?? CATEGORY_RESULT_LIMIT;
  const words = categoryQueryWords(input.text);
  if (words.length === 0) {
    const roots = yield* query(
      withAncestors(db, scope, sql`${categories.parentId} is null`)
        .orderBy(asc(categories.position), asc(categories.ordinal))
        .limit(limit),
      'Categories could not be searched',
    );
    return {
      matches: roots.map(({ id, trail }): CategoryTrail => ({ id: CatalogCategoryIdSchema.make(id), trail })),
      total: roots[0]?.total ?? 0,
    };
  }
  const haystack = folded(sql`${trailExpression} || ' ' || ${categories.slug}`);
  const lastWord = words.at(-1) ?? '';
  const rows = yield* query(
    withAncestors(db, scope, and(...words.map((word) => like(haystack, `%${likeEscape(word)}%`))))
      .orderBy(
        desc(sql`position(${lastWord} in ${folded(categories.name)}) > 0`),
        asc(depthExpression),
        asc(trailExpression),
      )
      .limit(CATEGORY_CANDIDATE_LIMIT),
    'Categories could not be searched',
  );
  const ranked = rankCategories(rows, input.text).slice(0, limit);
  return {
    matches: ranked.map(({ id, trail }): CategoryTrail => ({ id: CatalogCategoryIdSchema.make(id), trail })),
    total: rows[0]?.total ?? 0,
  };
});

/** Path labels of these tree categories (unknown ids are left out). */
export const categoryTrailsOf = Effect.fn('MerchandiseQueries.categoryTrailsOf')(function* categoryTrailsOf(
  db: MerchandiseDb,
  scope: StoreScope,
  ids: readonly string[],
) {
  const unique = [...new Set(ids)];
  if (unique.length === 0) {
    return noCategoryTrails;
  }
  const rows = yield* query(
    withAncestors(db, scope, inArray(categories.id, unique)),
    'Category paths could not be read',
  );
  return rows.map(({ id, trail }): CategoryTrail => ({ id: CatalogCategoryIdSchema.make(id), trail }));
});

/** Whether the company has a storefront category tree. */
export const hasCategoryTree = (db: MerchandiseDb, scope: StoreScope) =>
  query(
    db.select({ id: categories.id }).from(categories).where(whereScope(categories, scope)).limit(1),
    categoryReadFailure,
  ).pipe(Effect.map((rows) => rows.length > 0));

/**
 * The category tree in one query (navigation fields only). `detail` names categories that also carry their
 * content (storefront: roots, the active category and its children; staff: the selected one with its history).
 * The storefront tree hides every category below an unpublished one.
 */
interface CategoryDisplayLabels {
  heading?: string;
  imageAlt?: string;
}

const categoryDisplayLabels = (row: { readonly heading: string | null; readonly imageAlt: string | null }) => {
  const labels: CategoryDisplayLabels = {};
  if (row.heading !== null) {
    labels.heading = normalizeCategoryName(row.heading);
  }
  if (row.imageAlt !== null) {
    labels.imageAlt = normalizeCategoryName(row.imageAlt);
  }
  return labels;
};

interface CategoryTreeContent {
  description?: string;
  history?: typeof categories.$inferSelect.history;
  imageSrc?: string;
  localized?: unknown;
  longDescription?: string;
  published?: boolean;
  seoDescription?: string;
  seoTitle?: string;
}

/** A category row's `localized` column, read leniently to find the row by a slug (the node decodes it strictly). */
const decodeLocalizedNames = flow(Schema.decodeUnknownOption(LocalizedNamesSchema), Option.getOrUndefined);
const decodeFormerSlugs = flow(Schema.decodeUnknownOption(FormerSlugsSchema), Option.getOrUndefined);

/**
 * The products a storefront lists on its category pages (active, published, not archived, sellable, in the market's
 * offer). The storefront navigation offers only categories that hold one of them.
 */
export const storefrontListedProducts = (
  scope: StoreScope,
  catalog: StorefrontCatalogQuery,
  market: CatalogMarketScope,
): SQL | undefined =>
  and(
    eq(products.archived, false),
    eq(products.active, true),
    eq(products.published, true),
    mainSourceListingFilter(scope, catalog),
    sellableClassificationFilter(scope),
    Option.getOrUndefined(market.offer),
  );

export const categoryTree = Effect.fn('MerchandiseQueries.categoryTree')(function* categoryTree(
  db: MerchandiseDb,
  scope: StoreScope,
  input: {
    readonly activeId?: string | undefined;
    readonly activeSlug?: string | undefined;
    readonly contentOnly?: boolean;
    /** Storefront navigation: only categories holding one of these products (with their ancestors). */
    readonly listed?: SQL | undefined;
    readonly storefront: boolean;
  },
) {
  const activeId =
    input.activeId ?? (input.activeSlug === undefined ? null : categoryIdBySlug(db, scope, input.activeSlug));
  // One row holding the active category (null: none), so a statement resolves its slug once for all its columns.
  const activeRow = (name: string) =>
    db
      .select({ id: sql<string | null>`${activeId}::text`.as('id') })
      .from(sql`(values (1)) as single_row(value)`)
      .limit(1)
      .as(name);
  const activeCategory = activeRow('active_category');
  const active = eq(categories.id, activeCategory.id);
  // Storefront tiles and the sidebar show images of roots and of the active category's children; the desktop mega
  // menu shows the roots' children with their images on every page.
  const shown = input.storefront
    ? or(
        sql`${categories.parentId} is null`,
        sql`${categories.parentId} in (select root.id from ${categories} root
          where root.parent_id is null and root.tenant_id = ${scope.tenantId}::uuid
            and root.legal_entity_id = ${scope.legalEntityId}::uuid)`,
        active,
        eq(categories.parentId, activeCategory.id),
      )
    : active;
  // A content read needs only the active branch and its ancestors for the publication check below.
  // UNION terminates even a cyclic stored path; every recursive step stays in this company scope.
  const branchCategory = activeRow('branch_category');
  const contentBranch =
    input.contentOnly === true
      ? inArray(
          categories.id,
          sql`(with recursive content_branch(id, parent_id) as (
            select ${categories.id}, ${categories.parentId} from ${categories} cross join ${branchCategory}
            where ${and(
              whereScope(categories, scope),
              or(eq(categories.id, branchCategory.id), eq(categories.parentId, branchCategory.id)),
            )}
            union
            select parent.id, parent.parent_id from ${categories} parent
            inner join content_branch child on parent.id = child.parent_id
            where parent.tenant_id = ${scope.tenantId}::uuid
              and parent.legal_entity_id = ${scope.legalEntityId}::uuid
          ) select id from content_branch)`,
        )
      : undefined;
  const rows = yield* query(
    db
      .select({
        description: sql<string | null>`case when ${shown} then ${categories.description} end`,
        formerSlugs: categories.formerSlugs,
        hasChildren: categories.hasChildren,
        heading: sql<string | null>`case when ${active} then ${categories.heading} end`,
        history: input.storefront
          ? sql<unknown>`null`
          : sql<unknown>`case when ${active} then ${categories.history} end`,
        id: categories.id,
        imageAlt: sql<string | null>`case when ${shown} then ${categories.imageAlt} end`,
        imageSrc: sql<string | null>`case when ${shown} then ${categories.imageSrc} end`,
        localized: categories.localized,
        longDescription: sql<string | null>`case when ${active} then ${categories.longDescription} end`,
        name: categories.name,
        parentId: categories.parentId,
        position: categories.position,
        published: categories.published,
        seoDescription: categories.seoDescription,
        seoTitle: categories.seoTitle,
        slug: categories.slug,
      })
      .from(categories)
      .crossJoin(activeCategory)
      .where(and(whereScope(categories, scope), contentBranch))
      .orderBy(asc(categories.ordinal)),
    categoryReadFailure,
  );
  const issue = categoryForestIssue(rows, 'projection');
  if (issue !== undefined) {
    return yield* new MerchandiseStoreFailure({ reason: `Invalid stored category forest: ${issue.kind}` });
  }
  const byId = new Map(rows.map((row) => [row.id, row] as const));
  const { activeSlug } = input;
  const contentId =
    input.activeId ??
    (activeSlug === undefined
      ? undefined
      : rows.find((row) => {
          const answers = new Set([
            ...slugsOf({ localized: decodeLocalizedNames(row.localized), slug: row.slug }),
            ...formerSlugsOf(decodeFormerSlugs(row.formerSlugs)),
          ]);
          return answers.has(activeSlug);
        })?.id);
  const visible = (id: string) => {
    const seen = new Set<string>();
    let current = byId.get(id);
    while (current !== undefined && !seen.has(current.id)) {
      if (current.published === false) {
        return false;
      }
      seen.add(current.id);
      current = current.parentId === null ? undefined : byId.get(current.parentId);
    }
    return true;
  };
  const listed = input.storefront && input.contentOnly !== true ? input.listed : undefined;
  const stocked = new Set<string>();
  if (listed !== undefined) {
    const held = yield* query(
      db
        .select({ categoryId: products.categoryId, path: products.categoryPathIds })
        .from(products)
        .where(and(whereScope(products, scope), listed))
        .groupBy(products.categoryId, products.categoryPathIds),
      categoryReadFailure,
    );
    // The active category and every ancestor of a kept category stay, so the tree remains a forest.
    const keep = (id: string | null | undefined) => {
      let current = id === null || id === undefined ? undefined : byId.get(id);
      while (current !== undefined && !stocked.has(current.id)) {
        stocked.add(current.id);
        current = current.parentId === null ? undefined : byId.get(current.parentId);
      }
    };
    for (const row of held) {
      keep(row.categoryId);
      for (const id of row.path ?? []) {
        keep(id);
      }
    }
    keep(contentId);
  }
  // A content read names the category's ancestors too: the navigation leaves out a branch without a listed product.
  const onBranch = new Set<string>();
  let branch = contentId === undefined || !visible(contentId) ? undefined : byId.get(contentId);
  while (branch !== undefined) {
    onBranch.add(branch.id);
    branch = branch.parentId === null ? undefined : byId.get(branch.parentId);
  }
  const selectedRows = rows.filter(
    (row) =>
      (!input.storefront || visible(row.id)) &&
      (listed === undefined || stocked.has(row.id)) &&
      (input.contentOnly !== true || onBranch.has(row.id) || row.parentId === contentId),
  );
  return yield* Effect.forEach(
    selectedRows,
    (row) => {
      const document = {
        hasChildren: row.hasChildren,
        id: row.id,
        name: normalizeCategoryName(row.name),
        parentId: row.parentId,
        position: row.position,
        slug: row.slug,
        ...categoryDisplayLabels(row),
      };
      const content: CategoryTreeContent = {};
      if (row.localized !== null) {
        content.localized = row.localized;
      }
      if (row.published !== null) {
        content.published = row.published;
      }
      if (row.description !== null) {
        content.description = row.description;
      }
      if (row.longDescription !== null) {
        content.longDescription = row.longDescription;
      }
      if (row.imageSrc !== null) {
        content.imageSrc = row.imageSrc;
      }
      if (row.seoDescription !== null) {
        content.seoDescription = row.seoDescription;
      }
      if (row.seoTitle !== null) {
        content.seoTitle = row.seoTitle;
      }
      if (row.history !== null && row.history !== undefined) {
        content.history = row.history;
      }
      return Schema.decodeUnknownEffect(CategoryNodeSchema)({ ...document, ...content }).pipe(
        Effect.tapError(storedDocumentUndecodable(scope, 'categories.document')),
        Effect.mapError(storedRowsFailure),
      );
    },
    { concurrency: 1 },
  );
});

// ------------------------------------------------------------------------------------------------ orders, movements

/**
 * Every search word occurs in the order's own text (number, guest contact), or the order belongs to a customer
 * whose register name the caller matched (`orderCustomerPartyIds`): staff orders name a party, not a contact.
 */
const orderSearchFilter = (view: RecordsView): SQL | undefined => {
  const words = wordsOf(view.orderSearch);
  if (words.length === 0) {
    return undefined;
  }
  const ownText = and(...containsAll(orders.searchText, words));
  const partyIds = view.orderCustomerPartyIds ?? [];
  return partyIds.length === 0 ? ownText : or(ownText, inArray(orders.partyId, [...partyIds]));
};

// Only confirmed charges can leave Merchandise. Filter the count and the page, not just returned rows.
const readyForExport = and(
  paymentAllowsErpExportSql(sql`${orders.document}`),
  sql`${orders.document} #>> '{shipping,fromMinor}' is null`,
);
const erpReadyAt = sql<Date>`case when ${orders.document} #>> '{payment,method}' = 'ONLINE_GATEWAY'
  then coalesce((${orders.document} #>> '{payment,updatedAt}')::timestamptz, ${orders.createdAt})
  else ${orders.createdAt} end`;

/** Pending card payments and freight estimates are not waiting on the ERP. */
const waitingForErp = () =>
  and(sql`${orders.document}->'erpImport' is null`, ne(orders.status, 'CANCELLED'), readyForExport);

const orderErpImportFilter = (view: RecordsView, now: DateTime.Utc): SQL | undefined =>
  view.orderErpImport === undefined
    ? undefined
    : Match.value(view.orderErpImport).pipe(
        Match.when('WAITING', waitingForErp),
        Match.when('OVERDUE', () =>
          and(
            waitingForErp(),
            lt(
              erpReadyAt,
              sql`${now.pipe(DateTime.subtractDuration(ERP_IMPORT_OVERDUE_AFTER), DateTime.formatIso)}::timestamptz`,
            ),
          ),
        ),
        Match.when('REJECTED', () => sql`${orders.document}->'erpImport'->>'_tag' = 'Rejected'`),
        Match.when('IMPORTED', () => sql`${orders.document}->'erpImport'->>'_tag' = 'Imported'`),
        Match.exhaustive,
      );

export const orderPage = Effect.fn('MerchandiseQueries.orderPage')(function* orderPage(
  db: MerchandiseDb,
  scope: StoreScope,
  view: RecordsView,
) {
  // Orders waiting on the ERP list the longest-waiting first; every other list, the newest first.
  const byWait = view.orderErpImport === 'WAITING' || view.orderErpImport === 'OVERDUE';
  const direction = byWait ? asc : desc;
  const sortTime = byWait ? erpReadyAt : sql<Date>`${orders.createdAt}`;
  const where = and(
    whereScope(orders, scope),
    eq(orders.removed, false),
    view.orderStatus === undefined ? undefined : eq(orders.status, view.orderStatus),
    view.orderId === undefined ? undefined : eq(orders.id, view.orderId),
    view.orderIds === undefined ? undefined : idsFilter(orders.id, view.orderIds),
    view.orderOpportunityId === undefined ? undefined : eq(orders.opportunityId, view.orderOpportunityId),
    view.taggedOrderIds === undefined ? undefined : idsFilter(orders.id, view.taggedOrderIds),
    orderSearchFilter(view),
    orderErpImportFilter(view, yield* DateTime.now),
  );
  const limit = view.ordersLimit ?? DEFAULT_ORDER_LIMIT;
  const asked = asksTotal(view, 'matchingOrders');
  if (limit === 0 && !asked) {
    const noRows: StaffOrderPage = { orders: [] };
    return noRows;
  }
  // The count's single row survives an empty/out-of-range page. Both relations use the same statement snapshot,
  // so concurrent order changes cannot pair an old total with a new page under READ COMMITTED.
  const counted = db
    .select({ total: sql<number>`count(*)::int`.as('total') })
    .from(orders)
    .where(where)
    .as('order_total');
  const selected = db
    .select({ document: orders.document, id: orders.id, ordinal: orders.ordinal, sortTime: sortTime.as('sort_time') })
    .from(orders)
    .where(where)
    .orderBy(direction(sortTime), direction(orders.ordinal))
    .limit(limit)
    .offset(view.ordersOffset ?? 0)
    .as('order_page');
  const result = yield* query(
    db
      .select({ order: { document: selected.document, id: selected.id }, total: counted.total })
      .from(counted)
      .leftJoin(selected, sql`true`)
      .orderBy(direction(selected.sortTime), direction(selected.ordinal)),
    'Orders could not be read',
  );
  const total = asked ? (result[0]?.total ?? 0) : undefined;
  const rows = result.flatMap(({ order }) => (order === null ? [] : [order]));
  const decoded = yield* Effect.forEach(
    rows,
    (row) => Schema.decodeUnknownEffect(StoredOrderSchema)(row.document).pipe(Effect.map(staffOrderOf)),
    {
      concurrency: 1,
    },
  ).pipe(Effect.tapError(storedDocumentUndecodable(scope, ORDER_DOCUMENTS)), Effect.mapError(storedRowsFailure));
  const answer: StaffOrderPage = { orders: decoded, total };
  return answer;
});

/** The ERP's report state as the integrator's export filter sees it (see `DemoOrderExportErpImportFilterSchema`). */
const erpImportExportFilter = (state: DemoOrderExportRequest['erpImport']): SQL | undefined =>
  state === undefined
    ? undefined
    : Match.value(state).pipe(
        Match.when('pending', () =>
          and(
            ne(orders.status, 'CANCELLED'),
            sql`coalesce(${orders.document}->'erpImport'->>'_tag', '') <> 'Imported'`,
          ),
        ),
        Match.when('rejected', () => sql`${orders.document}->'erpImport'->>'_tag' = 'Rejected'`),
        Match.when('imported', () => sql`${orders.document}->'erpImport'->>'_tag' = 'Imported'`),
        Match.when('none', () => sql`${orders.document}->'erpImport' is null`),
        Match.exhaustive,
      );

/**
 * The integrator's export page: one statement counts the filtered set and selects its page. Oldest first, then id, so
 * a page read while orders arrive neither skips nor repeats an order.
 */
export const orderExportPage = Effect.fn('MerchandiseQueries.orderExportPage')(function* orderExportPage(
  db: MerchandiseDb,
  scope: StoreScope,
  input: DemoOrderExportRequest,
) {
  const where = and(
    whereScope(orders, scope),
    eq(orders.removed, false),
    // Already-imported history remains readable for reconciliation, never for a new handoff.
    or(readyForExport, sql`${orders.document}->'erpImport'->>'_tag' = 'Imported'`),
    input.orderId === undefined ? undefined : eq(orders.id, input.orderId),
    input.status === undefined ? undefined : inArray(orders.status, [...input.status]),
    input.excludeStatus === undefined ? undefined : ne(orders.status, input.excludeStatus),
    input.updatedSince === undefined ? undefined : gte(orders.updatedAt, DateTime.toDate(input.updatedSince)),
    erpImportExportFilter(input.erpImport),
  );
  const counted = db
    .select({ total: sql<number>`count(*)::int`.as('total') })
    .from(orders)
    .where(where)
    .as('order_total');
  const selected = db
    .select({ createdAt: orders.createdAt, document: orders.document, id: orders.id })
    .from(orders)
    .where(where)
    .orderBy(asc(orders.createdAt), asc(orders.id))
    .limit(input.limit)
    .offset(input.offset)
    .as('order_page');
  const result = yield* query(
    db
      .select({ order: { document: selected.document, id: selected.id }, total: counted.total })
      .from(counted)
      .leftJoin(selected, sql`true`)
      .orderBy(asc(selected.createdAt), asc(selected.id)),
    'Orders could not be read',
  );
  const total = result[0]?.total ?? 0;
  const rows = result.flatMap(({ order }) => (order === null ? [] : [order]));
  const decoded = yield* Effect.forEach(rows, (row) => decodeOrderDocument(row.document), {
    concurrency: 1,
  }).pipe(Effect.tapError(storedDocumentUndecodable(scope, ORDER_DOCUMENTS)), Effect.mapError(storedRowsFailure));
  return { orders: decoded, total };
});

/** Guest orders of one storefront submission (replay lookup); never removed ones. */
export const ordersByClientRequest = Effect.fn('MerchandiseQueries.ordersByClientRequest')(
  function* ordersByClientRequest(db: MerchandiseDb, scope: StoreScope, clientRequestId: string) {
    const rows = yield* query(
      db
        .select({ document: orders.document })
        .from(orders)
        .where(and(whereScope(orders, scope), eq(orders.clientRequestId, clientRequestId), eq(orders.removed, false)))
        .limit(5),
    );
    return yield* Effect.forEach(rows, (row) => decodeOrderDocument(row.document), {
      concurrency: 1,
    }).pipe(Effect.tapError(storedDocumentUndecodable(scope, ORDER_DOCUMENTS)), Effect.mapError(storedRowsFailure));
  },
);

/** Customer-safe status of one storefront order; null unless id AND clientRequestId match a visible order. */
export const storefrontOrderStatus = Effect.fn('MerchandiseQueries.storefrontOrderStatus')(
  function* storefrontOrderStatus(
    db: MerchandiseDb,
    scope: StoreScope,
    lookup: { readonly clientRequestId: string; readonly orderId: string },
  ) {
    const rows = yield* query(
      db
        .select({ document: orders.document })
        .from(orders)
        .where(
          and(
            whereScope(orders, scope),
            eq(orders.id, lookup.orderId),
            eq(orders.clientRequestId, lookup.clientRequestId),
            eq(orders.channel, 'STOREFRONT'),
            eq(orders.removed, false),
          ),
        )
        .limit(1),
    );
    const [row] = rows;
    if (row === undefined) {
      return null;
    }
    const order = yield* decodeOrderDocument(row.document).pipe(
      Effect.tapError(storedDocumentUndecodable(scope, ORDER_DOCUMENTS)),
      Effect.mapError(storedRowsFailure),
    );
    return storefrontStatusOf(order) satisfies StorefrontOrderStatus;
  },
);

const storefrontPaymentOrderPayment = (payment: OrderPayment): StorefrontPaymentOrder['payment'] => {
  const status = payment.status ?? 'UNPAID';
  if (payment.provider !== undefined && payment.providerRef !== undefined) {
    return { provider: payment.provider, providerRef: payment.providerRef, status };
  }
  if (payment.provider !== undefined) {
    return { provider: payment.provider, status };
  }
  if (payment.providerRef !== undefined) {
    return { providerRef: payment.providerRef, status };
  }
  return { status };
};

/**
 * The payment attempt of one storefront order by its order number, for the verified gateway notify: null unless the
 * order is a visible online-gateway storefront order. Carries only the amount, currency and provider reference; no
 * contact, address or lines.
 */
export const storefrontPaymentOrder = Effect.fn('MerchandiseQueries.storefrontPaymentOrder')(
  function* storefrontPaymentOrder(db: MerchandiseDb, scope: StoreScope, lookup: StorefrontPaymentOrderLookup) {
    const rows = yield* query(
      db
        .select({ document: orders.document })
        .from(orders)
        .where(
          and(
            whereScope(orders, scope),
            eq(orders.number, lookup.orderNumber),
            eq(orders.channel, 'STOREFRONT'),
            eq(orders.removed, false),
          ),
        )
        .limit(1),
    );
    const [row] = rows;
    if (row === undefined) {
      return null;
    }
    const order = yield* Schema.decodeUnknownEffect(StoredOrderSchema)(row.document).pipe(
      Effect.tapError(storedDocumentUndecodable(scope, ORDER_DOCUMENTS)),
      Effect.mapError(storedRowsFailure),
    );
    const paymentAttempt = notificationPayment(order, lookup.providerRef);
    if (paymentAttempt === null) {
      return null;
    }
    return {
      currency: order.market?.currency ?? 'CZK',
      id: order.id,
      number: order.number,
      payment: storefrontPaymentOrderPayment(paymentAttempt),
      totalMinor: paymentAttempt.totalMinor,
    } satisfies StorefrontPaymentOrder;
  },
);

/** Account reads are scoped in SQL before decoding: never materialize another customer's order. */
export const storefrontCustomerOrders = Effect.fn('MerchandiseQueries.storefrontCustomerOrders')(
  function* storefrontCustomerOrders(
    db: MerchandiseDb,
    scope: StoreScope,
    lookup: { readonly customerAccountId: string; readonly offset?: number; readonly orderId?: string },
  ) {
    const predicate = and(
      whereScope(orders, scope),
      eq(orders.channel, 'STOREFRONT'),
      eq(orders.removed, false),
      sql`${orders.document}->>'customerAccountId' = ${lookup.customerAccountId}`,
      ...(lookup.orderId === undefined ? [] : [eq(orders.id, lookup.orderId)]),
    );
    const [rows, counts] = yield* Effect.all(
      [
        query(
          db
            .select({ document: orders.document })
            .from(orders)
            .where(predicate)
            .orderBy(desc(orders.createdAt), desc(orders.id))
            .limit(50)
            .offset(lookup.offset ?? 0),
        ),
        query(
          db
            .select({ total: sql<number>`count(*)::int` })
            .from(orders)
            .where(predicate),
        ),
      ],
      { concurrency: 1 },
    );
    const result = yield* Effect.forEach(rows, (row) => decodeOrderDocument(row.document), {
      concurrency: 1,
    }).pipe(Effect.tapError(storedDocumentUndecodable(scope, ORDER_DOCUMENTS)), Effect.mapError(storedRowsFailure));
    return { orders: result, total: counts[0]?.total ?? 0 };
  },
);

/**
 * One page of a product's ledger (every variant), oldest first: its newest `limit` movements, or with `before` the
 * newest ones recorded before that movement; `hasOlder` says whether older ones exist. Ledger order is the ordinal,
 * the order movements were recorded in. Each row's `balanceAfter` sums its variant's whole ledger (the movements
 * without a variant form one ledger of their own) up to it, so every page carries the right balances by itself.
 */
export const productMovements = Effect.fn('MerchandiseQueries.productMovements')(function* productMovements(
  db: MerchandiseDb,
  scope: StoreScope,
  productId: string,
  page: { readonly before?: string | undefined; readonly limit?: number | undefined } = {},
): Effect.fn.Return<
  { readonly hasOlder: boolean; readonly movements: readonly LedgerMovement[] },
  MerchandiseStoreFailure
> {
  const limit = page.limit ?? MOVEMENT_PAGE_LIMIT;
  const ledger = db
    .select({
      at: stockMovements.at,
      // Parse the stored double's shortest decimal text (a direct numeric cast loses significant digits).
      // Round each term half toward positive infinity, just like adding it to a six-place native balance.
      balanceAfter: sql<number>`(sum(floor(${stockMovements.delta}::text::numeric * 1000000 + 0.5)) over (
        partition by ${stockMovements.variantId} order by ${stockMovements.ordinal}
        rows between unbounded preceding and current row)) * 0.000001`
        .mapWith(Number)
        .as('balance_after'),
      delta: stockMovements.delta,
      id: stockMovements.id,
      legalEntityId: stockMovements.legalEntityId,
      note: stockMovements.note,
      ordinal: stockMovements.ordinal,
      productId: stockMovements.productId,
      reason: stockMovements.reason,
      reference: stockMovements.reference,
      tenantId: stockMovements.tenantId,
      variantId: stockMovements.variantId,
      wholeBarCount: stockMovements.wholeBarCount,
      wholeBarLengthMm: stockMovements.wholeBarLengthMm,
    })
    .from(stockMovements)
    .where(and(whereScope(stockMovements, scope), eq(stockMovements.productId, productId)))
    .as('ledger');
  const rows = yield* query(
    db
      .select()
      .from(ledger)
      .where(
        page.before === undefined
          ? undefined
          : sql`${ledger.ordinal} < (select ${stockMovements.ordinal} from ${stockMovements}
            where ${whereScope(stockMovements, scope)} and ${stockMovements.productId} = ${productId}
              and ${stockMovements.id} = ${page.before})`,
      )
      .orderBy(desc(ledger.ordinal))
      .limit(limit + 1),
    'Stock movements could not be read',
  );
  const movements = yield* Effect.forEach(
    rows.slice(0, limit).toReversed(),
    (row) =>
      decodeMovementRow(row).pipe(
        Effect.map((movement): LedgerMovement => ({ ...movement, balanceAfter: row.balanceAfter })),
      ),
    { concurrency: 1 },
  ).pipe(Effect.tapError(storedDocumentUndecodable(scope, 'stock_movements')), Effect.mapError(storedRowsFailure));
  return { hasOlder: rows.length > limit, movements };
});

/** The company's product totals; reads every product of the company. The bigint sum arrives as a string. */
export const companyProductTotals = Effect.fn('MerchandiseQueries.companyProductTotals')(function* companyProductTotals(
  db: MerchandiseDb,
  scope: StoreScope,
) {
  const [catalog] = yield* query(
    db
      .select({
        lowStockCount: sql<number>`count(*) filter (where ${products.lowStock})::int`,
        productCount: sql<number>`count(*)::int`,
        stockValueMinor: sql`coalesce(sum(${products.stockValueMinor}), 0)::bigint`.mapWith(Number),
        // Its partial index answers this count without opening the document of every product.
        symmyProductCount: sql<number>`(select count(*)::int from ${products} symmy
          where symmy.tenant_id = ${scope.tenantId}::uuid and symmy.legal_entity_id = ${scope.legalEntityId}::uuid
            and symmy.archived = false and symmy.document->>'importedVia' = 'symmy')`,
      })
      .from(products)
      .where(and(whereScope(products, scope), eq(products.archived, false))),
  );
  return {
    indicators: {
      lowStockCount: catalog?.lowStockCount ?? 0,
      productCount: catalog?.productCount ?? 0,
      stockValueMinor: catalog?.stockValueMinor ?? 0,
    },
    symmyProductCount: catalog?.symmyProductCount ?? 0,
  } satisfies ProductTotals;
});

/**
 * The company's order totals; reads every order of the company. Open order value counts CZK orders only (no currency
 * mix). The bigint sum arrives as a string.
 */
export const companyOrderTotals = Effect.fn('MerchandiseQueries.companyOrderTotals')(function* companyOrderTotals(
  db: MerchandiseDb,
  scope: StoreScope,
) {
  const [sales] = yield* query(
    db
      .select({
        erpReportedOrderCount: sql<number>`count(*) filter (where ${orders.document}->'erpImport' is not null)::int`,
        openOrderValueMinor:
          sql`coalesce(sum(${orders.totalMinor}) filter (where ${inArray(orders.status, [...OPEN_ORDER_STATUSES])}
            and coalesce(${orders.document}->'market'->>'currency', 'CZK') = 'CZK'), 0)::bigint`.mapWith(Number),
        orderCount: sql<number>`count(*)::int`,
      })
      .from(orders)
      .where(and(whereScope(orders, scope), eq(orders.removed, false))),
  );
  return {
    erpReportedOrderCount: sales?.erpReportedOrderCount ?? 0,
    indicators: { openOrderValueMinor: sales?.openOrderValueMinor ?? 0, orderCount: sales?.orderCount ?? 0 },
  } satisfies OrderTotals;
});

const holds = (condition: SQL | undefined) =>
  condition === undefined ? sql<boolean>`true` : sql<boolean>`coalesce((${condition}), false)`;

/**
 * The storefront's own filters (storefrontFilters, sellableClassificationFilter, marketOfferPredicate per market,
 * mainSourceListingFilter) evaluated per product for staff rows: the same SQL the storefront read applies.
 */
export const storefrontVisibilityFacts = Effect.fn('MerchandiseQueries.storefrontVisibilityFacts')(
  function* storefrontVisibilityFacts(
    db: MerchandiseDb,
    scope: StoreScope,
    input: {
      readonly markets: readonly Pick<StoredMarket, 'marketCode' | 'marketId' | 'offerMode'>[];
      readonly productIds: readonly string[];
      readonly storefrontAppId: string;
    },
  ) {
    if (input.productIds.length === 0) {
      return [];
    }
    const markets =
      input.markets.length === 0
        ? sql<{ marketCode: string; offered: boolean }[]>`'[]'::json`
        : sql<{ marketCode: string; offered: boolean }[]>`json_build_array(${sql.join(
            input.markets.map(
              (market) =>
                sql`json_build_object('marketCode', ${market.marketCode}::text, 'offered', ${holds(
                  marketOfferPredicate(scope, Option.some(market)),
                )})`,
            ),
            sql`, `,
          )})`;
    const variantCount = (extra: SQL) =>
      sql<number>`(select count(*)::int from ${productVariants} v
        where v.tenant_id = ${scope.tenantId}::uuid and v.legal_entity_id = ${scope.legalEntityId}::uuid
          and v.product_id = ${outerProductId} and v.variant_id is not null ${extra})`;
    return yield* query(
      db
        .select({
          active: products.active,
          activeVariants: variantCount(sql`and v.active`),
          archived: products.archived,
          id: products.id,
          mainSource: holds(mainSourceListingFilter(scope, { storefrontAppId: input.storefrontAppId })),
          markets,
          priced: sql<boolean>`(${products.grossPriceMinor} is not null or exists (select 1 from ${productVariants} v
            where v.tenant_id = ${scope.tenantId}::uuid and v.legal_entity_id = ${scope.legalEntityId}::uuid
              and v.product_id = ${outerProductId} and v.variant_id is not null and v.active
              and v.gross_price_minor is not null))`,
          published: products.published,
          sellable: holds(sellableClassificationFilter(scope)),
          slug: products.slug,
          variants: variantCount(sql``),
        })
        .from(products)
        .where(and(whereScope(products, scope), inArray(products.id, [...new Set(input.productIds)]))),
      'Storefront visibility could not be read',
    );
  },
);
