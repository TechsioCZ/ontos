// Bounded reads over the normalized merchandise tables. Every list is paged and filtered in PostgreSQL; the
// largest unit a read ever materializes is one page of products (with variants only for detail reads).
import { and, asc, desc, eq, gte, inArray, like, lt, mapColumnsInSQLToAlias, ne, or, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { DateTime, Effect, Match, Option, Schema } from 'effect';
import { flow } from 'effect/Function';
import { MOVEMENT_PAGE_LIMIT } from '../../shared/apis/records.ts';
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
  loadHead,
  MerchandiseStoreFailure,
  storedDocumentUndecodable,
  query,
  whereScope,
} from './merchandise-store.ts';
import type { MerchandiseDb, StoreScope, StoredDocument } from './merchandise-store.ts';
import { CompanyTaxRatesSchema, heldRateOf, heldRatesOf, sellableRatesOf } from './tax-rates.ts';
import type { SellableVariantRecord } from './market-pricing.ts';
import type { CompanyTaxRates, HeldProductRates, SellableVatRates } from './tax-rates.ts';
import { toProductRecord } from './stock-levels.ts';
import { czkBoundsForMarket } from '@app/merchandise-storefront-contracts/market-offers';
import {
  FormerSlugsSchema,
  formerSlugsOf,
  LocalizedNamesSchema,
  slugsOf,
} from '@app/merchandise-storefront-contracts/localized-names';
import { marketOfferPredicate, NO_CATALOG_MARKET } from './market-store.ts';
import { categoryForestIssue } from '../../shared/domain/category-forest.ts';
import { ERP_IMPORT_OVERDUE_AFTER } from '../../shared/domain/erp-import-overdue.ts';
import type { CatalogMarketScope, StoredMarket } from './market-store.ts';
import { productInMarketCurrency, searchVariantOffer } from './market-pricing.ts';
import {
  DEFAULT_STOREFRONT_PAGE_SIZE,
  normalizeSearchText,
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
const CART_PAGE_LIMIT = 50;
export const DEFAULT_ORDER_LIMIT = 100;

/** Order statuses that count as open order value. DELIVERED and CANCELLED are closed. */
const OPEN_ORDER_STATUSES: readonly OrderStatus[] = ['NEW', 'CONFIRMED', 'PACKING', 'SHIPPED'];

const likeEscape = (value: string) => value.replaceAll(/[\\%_]/gu, (match) => `\\${match}`);
const wordsOf = (text: string | undefined) =>
  normalizeSearchText(text ?? '')
    .split(/\s+/u)
    .filter((word) => word !== '');
const containsAll = (column: SQL | AnyPgColumn, words: readonly string[]) =>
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

type VariantSummaryEncoded = typeof VariantSummarySchema.Encoded;

/**
 * Active sellable variants of the row's product in aggregate, computed inside the page query (no N+1). The scope
 * is bound as parameters: an unqualified outer column would resolve to the variant row itself. `stockOnHand` is the
 * stock they hold; whether any of it can be bought is the product's `availability` (every variant against its own first
 * order, `availabilityOf`, so partial packages of two variants never add up to one). `firstOrderableQuantity` is the
 * smallest first order among them, which the storefront names below one package („Skladem 6 ks, prodej po 10 ks“).
 */
// firstOrderableQuantity in SQL: the variant's own minimum (1 when not stated) rounded up to its own package, as
// checkout reads them (never the product's).
const variantMinimumSql = sql`coalesce((v.document->>'minimumQuantity')::numeric, 1)`;
const variantPackageSql = sql`(v.document->>'packageQuantity')::numeric`;
const variantFirstOrderSql = sql`case when v.document->>'orderQuantityMode' = 'MINIMUM_MULTIPLE' then ${variantMinimumSql}
  when ${variantPackageSql} > 0
  then ceil(${variantMinimumSql} / ${variantPackageSql} - 0.000001) * ${variantPackageSql}
  else ${variantMinimumSql} end`;
// The net the variant's first orderable quantity is charged (`netForQuantity`): the highest break it reaches, else its net.
const variantFirstOrderNetSql = sql`coalesce((select t.price_excluding_vat_minor from ${priceTiers} t
    where t.tenant_id = v.tenant_id and t.legal_entity_id = v.legal_entity_id and t.product_id = v.product_id
      and t.variant_position = v.position and t.minimum_quantity <= ${variantFirstOrderSql}
    order by t.minimum_quantity desc limit 1), v.price_minor)`;
const variantSummarySql = (scope: StoreScope) => sql<VariantSummaryEncoded>`(select json_build_object(
    'count', count(*)::int,
    'firstOrderableQuantity', min(${variantFirstOrderSql}),
    'minGrossPriceMinor', min(v.gross_price_minor),
    'minNetPriceMinor', min(case when v.gross_price_minor > 0 then ${variantFirstOrderNetSql} end),
    'stockOnHand', coalesce(sum(v.stock_on_hand::text::numeric), 0),
    'units', coalesce(array_agg(distinct v.unit order by v.unit), '{}'::text[]))
  from ${productVariants} v
  where v.tenant_id = ${scope.tenantId}::uuid and v.legal_entity_id = ${scope.legalEntityId}::uuid
    and v.product_id = ${outerProductId} and v.variant_id is not null and v.price_minor is not null
    and v.active)`;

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
    ? Effect.succeed(Option.getOrUndefined(Option.none<CompanyTaxRates>()))
    : Schema.decodeUnknownEffect(CompanyTaxRatesSchema)(stored).pipe(
        Effect.tapError(storedDocumentUndecodable(scope, 'catalog_heads.tax_rates')),
        Effect.mapError(storedRowsFailure),
      );

const productPage = Effect.fn('MerchandiseQueries.productPage')(function* productPage(
  db: MerchandiseDb,
  scope: StoreScope,
  input: {
    readonly catalogHead?: boolean;
    readonly filters: readonly (SQL | undefined)[];
    readonly limit: number;
    readonly offset: number;
    readonly orderBy: readonly SQL[];
    readonly variantCount?: boolean;
    readonly variantPreview?: boolean;
    readonly variants: boolean;
    readonly variantSummary?: boolean;
  },
) {
  const where = and(whereScope(products, scope), ...input.filters);
  // Count and page share one statement/snapshot, including an empty or out-of-range page. Each
  // relation is aggregated independently, avoiding a variants × tiers join and tunnel round trips.
  const counted = db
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
      taxRates: sql<unknown>`(select ${catalogHeads.taxRates} from ${catalogHeads}
        where ${whereScope(catalogHeads, scope)})`.as('tax_rates'),
      total: sql<number>`count(*)::int`.as('total'),
    })
    .from(products)
    .where(where)
    .as('product_total');
  const tierVariantFilter = input.variants ? sql.empty() : sql`and t.variant_position = -1`;
  const selected = db
    .select({
      ...productSelection,
      // Outer paging order must survive the join, without a window that hydrates skipped rows.
      hasPhoto: products.hasPhoto,
      nameKey: products.nameKey,
      ordinal: products.ordinal,
      skuKey: products.skuKey,
      tierRows: sql<Parameters<typeof hydrateProducts>[2]>`(select coalesce(json_agg(json_build_object(
          'minimumQuantity', t.minimum_quantity, 'position', t.position,
          'priceExcludingVatMinor', t.price_excluding_vat_minor, 'priceMinor', t.price_minor,
          'productId', t.product_id, 'variantPosition', t.variant_position)), '[]'::json)
        from ${priceTiers} t
        where t.tenant_id = ${scope.tenantId}::uuid and t.legal_entity_id = ${scope.legalEntityId}::uuid
          and t.product_id = ${outerProductId}
          ${tierVariantFilter})`.as('tier_rows'),
      updatedAt: products.updatedAt,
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
            'document', v.document, 'grossPriceMinor', v.gross_price_minor, 'position', v.position,
            'productId', v.product_id,
            'stockOnHand', v.stock_on_hand, 'variantId', v.variant_id)), '[]'::json)
          from ${productVariants} v
          where v.tenant_id = ${scope.tenantId}::uuid and v.legal_entity_id = ${scope.legalEntityId}::uuid
            and v.product_id = ${outerProductId})`.as('variant_rows')
        : sql<Parameters<typeof hydrateProducts>[1]>`'[]'::json`.as('variant_rows'),
      variantSummary:
        input.variantSummary === true
          ? variantSummarySql(scope).as('variant_summary')
          : sql<VariantSummaryEncoded | null>`null::json`.as('variant_summary'),
    })
    .from(products)
    .where(where)
    .orderBy(...input.orderBy)
    .limit(input.limit)
    .offset(input.offset)
    .as('product_page');
  const result = yield* query(
    db
      .select({
        head: counted.head,
        product: {
          availability: selected.availability,
          document: selected.document,
          grossPriceMinor: selected.grossPriceMinor,
          id: selected.id,
          lowStock: selected.lowStock,
          stockOnHand: selected.stockOnHand,
          stockValueMinor: selected.stockValueMinor,
          tierRows: selected.tierRows,
          variantCount: selected.variantCount,
          variantPreview: selected.variantPreview,
          variantRows: selected.variantRows,
          variantSummary: selected.variantSummary,
        },
        taxRates: counted.taxRates,
        total: counted.total,
      })
      .from(counted)
      .leftJoin(selected, sql`true`)
      .orderBy(...input.orderBy.map((order) => mapColumnsInSQLToAlias(order, 'product_page'))),
    'Products could not be read',
  );
  const total = result[0]?.total ?? 0;
  const taxRates = yield* decodePageTaxRates(scope, result[0]?.taxRates ?? null);
  const pricedRates = sellableRatesOf(taxRates, yield* DateTime.now);
  const held = heldRatesOf(taxRates);
  const rows = result.flatMap(({ product }) => (product === null ? [] : [product]));
  const variantRows = rows.flatMap((row) => row.variantRows);
  const tierRows = rows.flatMap((row) => row.tierRows);
  const hydrated = yield* hydrateProducts(rows, variantRows, tierRows).pipe(
    Effect.tapError(storedDocumentUndecodable(scope, 'products.document')),
    Effect.mapError(storedRowsFailure),
  );
  const records = yield* Effect.forEach(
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
        const { symmyStock: _stock, variants: _variants, ...rest } = product;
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
    { concurrency: 1 },
  );
  const rawHead = result[0]?.head;
  const head =
    rawHead === undefined || rawHead === null
      ? null
      : yield* Schema.decodeEffect(StorefrontHeadSchema)(rawHead).pipe(
          Effect.tapError(storedDocumentUndecodable(scope, 'catalog_heads (storefront head)')),
          Effect.mapError(storedRowsFailure),
        );
  return { head, held, products: records, rates: pricedRates, total } satisfies ProductPage;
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
  const listed = yield* productPage(db, scope, {
    filters,
    limit: requested,
    offset,
    orderBy,
    variantCount: true,
    variants: false,
    variantSummary: summary,
  });
  const count = summary ? listed.products.length : rowsWithinVariantBudget(listed.products, requested);
  const page =
    summary || count === 0
      ? listed
      : yield* productPage(db, scope, {
          filters,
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

/** `localized` (a `LocalizedNamesSchema` object, or null) holds `slug` in one of its languages. */
const holdsLocalizedSlug = (localized: SQL | AnyPgColumn, slug: string) =>
  sql`exists (select 1 from jsonb_each(case when jsonb_typeof(${localized}) = 'object' then ${localized}
    else '{}'::jsonb end) localized_name where localized_name.value->>'slug' = ${slug})`;

/** `former` (a `FormerSlugsSchema` object, or null) holds `slug` in one of its languages. */
const holdsFormerSlug = (former: SQL | AnyPgColumn, slug: string) =>
  sql`exists (select 1 from jsonb_each(case when jsonb_typeof(${former}) = 'object' then ${former}
      else '{}'::jsonb end) former_language,
    jsonb_array_elements_text(case when jsonb_typeof(former_language.value) = 'array' then former_language.value
      else '[]'::jsonb end) former_slug
    where former_slug = ${slug})`;

/**
 * The product answering to `slug` in any shop language: its Czech slug, one of its other-language slugs, or one it had
 * before (the page then moves to the slug it shows now).
 */
const productSlugIs = (slug: string) =>
  or(
    eq(products.slug, slug),
    holdsLocalizedSlug(sql`${products.document}->'localized'`, slug),
    holdsFormerSlug(sql`${products.document}->'formerSlugs'`, slug),
  );

/**
 * Scoped scalar subquery: resolve a slug (Czech or another language) in the consuming statement, not a separate round
 * trip.
 */
const categoryIdBySlug = (db: MerchandiseDb, scope: StoreScope, slug: string) =>
  db
    .select({ id: categories.id })
    .from(categories)
    .where(
      and(
        whereScope(categories, scope),
        or(
          eq(categories.slug, slug),
          holdsLocalizedSlug(categories.localized, slug),
          holdsFormerSlug(categories.formerSlugs, slug),
        ),
      ),
    )
    .limit(1);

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
 * snapshot as the filtered count and page. Exact reads still resolve them for saved links and carts.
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
      or coalesce((${products.document}->>'sourceBaseProduct')::boolean, true))`;

const storefrontFilters = (
  catalog: StorefrontCatalogQuery,
  featuredIds: SQL,
  categoryId: ReturnType<typeof categoryIdBySlug> | undefined,
) => [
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

const SearchVariantRowSchema = Schema.Struct({
  id: VariantIdSchema,
  /** Historical inline leaf row; its presentation scalars live in the product document, not in variant rows. */
  inline: Schema.Boolean,
  name: Schema.String,
  parameters: Schema.Array(CatalogParameterSchema),
  position: Schema.Int,
  productId: ProductIdReferenceSchema,
  sku: Schema.OptionFromNullOr(Schema.String),
});
type SearchVariantRow = typeof SearchVariantRowSchema.Type;

const parametersText = (parameters: ProductRecord['parameters']) =>
  (parameters ?? []).map(({ label, unit, value }) => `${label} ${value} ${unit}`).join(' ');

/** Preserve existing storefront substring attribution, independently of catalog all-word inclusion. */
const searchPlanOf = (product: ProductRecord, rows: readonly SearchVariantRow[], needle: string) => {
  const exact: SearchVariantRow[] = [];
  const matching: SearchVariantRow[] = [];
  for (const row of rows) {
    const sku = Option.getOrElse(row.sku, () => `${product.sku}-${row.id}`);
    if (normalizeSearchText(sku) === needle) {
      exact.push(row);
    }
    if (normalizeSearchText(`${sku} ${row.name} ${parametersText(row.parameters)}`).includes(needle)) {
      matching.push(row);
    }
  }
  const description = (product.description ?? '')
    .split(/\n\s*\n/u)
    .find((paragraph) => paragraph.trim() !== '')
    ?.trim();
  const productMatches = normalizeSearchText(
    `${product.name} ${product.sku} ${description ?? product.shortDescription ?? ''} ${parametersText(product.parameters)}`,
  ).includes(needle);
  let attributed = matching;
  if (exact.length > 0) {
    attributed = exact;
  } else if (productMatches) {
    attributed = [];
  }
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

// ProductMetadataSchema's canonical maximum; overflow fails closed, never truncates evidence.
const MAX_PRODUCT_VARIANTS = 1000;
const VARIANT_SET_OVERFLOW_REASON = 'Stored variant set exceeds the catalog bound';

/** Only searchable scalars, not variant documents, stock, prices, histories or tiers of whole groups. */
const searchVariantRows = Effect.fn('MerchandiseQueries.searchVariantRows')(function* searchVariantRows(
  db: MerchandiseDb,
  scope: StoreScope,
  page: readonly ProductRecord[],
) {
  const rows = yield* query(
    db
      .select({
        id: productVariants.variantId,
        inline: sql<boolean>`false`.as('inline'),
        name: productVariants.name,
        parameters: sql<unknown>`coalesce(${productVariants.document}->'parameters', '[]'::jsonb)`,
        position: productVariants.position,
        productId: productVariants.productId,
        sku: productVariants.sku,
      })
      .from(productVariants)
      .where(
        and(
          whereScope(productVariants, scope),
          idsFilter(
            productVariants.productId,
            page.map((product) => product.id),
          ),
          eq(productVariants.active, true),
          sql`${productVariants.variantId} is not null`,
          sql`${productVariants.priceMinor} is not null`,
        ),
      )
      .orderBy(asc(productVariants.position))
      .limit(page.length * MAX_PRODUCT_VARIANTS + 1),
  );
  const decoded = yield* Schema.decodeUnknownEffect(Schema.Array(SearchVariantRowSchema))(rows).pipe(
    Effect.tapError(storedDocumentUndecodable(scope, SEARCH_ROWS)),
    Effect.mapError(storedRowsFailure),
  );
  const grouped = new Map<string, SearchVariantRow[]>();
  for (const row of decoded) {
    const group = grouped.get(row.productId) ?? [];
    group.push(row);
    grouped.set(row.productId, group);
  }
  if ([...grouped.values()].some((group) => group.length > MAX_PRODUCT_VARIANTS)) {
    return yield* new MerchandiseStoreFailure({ reason: VARIANT_SET_OVERFLOW_REASON });
  }
  // A product without any normalized variant rows still exposes its historical inline leaf set; the owner hydrator
  // keeps those inline variants only under the same zero-row condition. Project searchable/leaf scalars only.
  const legacyRows = yield* query(
    db
      .select({
        productId: products.id,
        variants: sql<unknown>`case when exists(select 1 from ${productVariants} existing
      where existing.tenant_id = ${scope.tenantId}::uuid and existing.legal_entity_id = ${scope.legalEntityId}::uuid
        and existing.product_id = ${outerProductId}) then '[]'::jsonb else (
      select coalesce(jsonb_agg(jsonb_build_object(
        'id', legacy.value->'id', 'inline', true, 'name', legacy.value->'name',
        'parameters', case when jsonb_typeof(legacy.value->'parameters') = 'array'
          then legacy.value->'parameters' else '[]'::jsonb end,
        'position', (legacy.position - 1)::int, 'productId', ${outerProductId}, 'sku', legacy.value->'sku')
        order by legacy.position), '[]'::jsonb)
      from jsonb_array_elements(coalesce(${products.document}->'variants', '[]'::jsonb))
        with ordinality legacy(value, position)
      where legacy.position <= ${MAX_PRODUCT_VARIANTS + 1}
        and jsonb_typeof(legacy.value->'id') = 'string'
        and jsonb_typeof(legacy.value->'priceMinor') = 'number'
        and coalesce((legacy.value->>'active')::boolean, true)) end`,
      })
      .from(products)
      .where(
        and(
          whereScope(products, scope),
          idsFilter(
            products.id,
            page.map((product) => product.id),
          ),
        ),
      ),
  );
  const legacy = yield* Schema.decodeUnknownEffect(
    Schema.Array(
      Schema.Struct({
        productId: ProductIdReferenceSchema,
        variants: Schema.Array(SearchVariantRowSchema),
      }),
    ),
  )(legacyRows).pipe(
    Effect.tapError(storedDocumentUndecodable(scope, SEARCH_ROWS)),
    Effect.mapError(storedRowsFailure),
  );
  for (const candidate of legacy) {
    if (candidate.variants.length > MAX_PRODUCT_VARIANTS) {
      return yield* new MerchandiseStoreFailure({ reason: VARIANT_SET_OVERFLOW_REASON });
    }
    if (candidate.variants.length > 0 && !grouped.has(candidate.productId)) {
      grouped.set(candidate.productId, [...candidate.variants]);
    }
  }
  return grouped;
});

const selectedSearchRows = Effect.fn('MerchandiseQueries.selectedSearchRows')(function* selectedSearchRows(
  db: MerchandiseDb,
  scope: StoreScope,
  plans: readonly SearchPlan[],
) {
  const pairs = plans.flatMap((plan) => (plan.selected === undefined ? [] : [plan.selected]));
  if (pairs.length === 0) {
    return { inlineVariants: [], tiers: [], variants: [] };
  }
  const normalizedPairs = pairs.filter((pair) => !pair.inline);
  const inlinePairs = pairs.filter((pair) => pair.inline);
  // A variant id is NOT globally unique. Every predicate is a product+position pair, not two independent IN lists.
  const variants: { readonly document: unknown; readonly productId: string; readonly stockOnHand: number }[] =
    normalizedPairs.length === 0
      ? []
      : yield* query(
          db
            .select({
              document: sql<unknown>`jsonb_strip_nulls(jsonb_build_object(
      'active', ${productVariants.active}, 'attributes', '', 'id', ${productVariants.variantId},
      'name', ${productVariants.name}, 'priceMinor', ${productVariants.priceMinor}, 'sku', ${productVariants.sku},
      'unit', ${productVariants.document}->'unit', 'sourceUnit', ${productVariants.document}->'sourceUnit',
      'imageSrc', ${productVariants.document}->'imageSrc',
      'minimumQuantity', ${productVariants.document}->'minimumQuantity',
      'orderQuantityMode', ${productVariants.document}->'orderQuantityMode',
      'originalPriceMinor', ${productVariants.document}->'originalPriceMinor',
      'packageQuantity', ${productVariants.document}->'packageQuantity'))`,
              productId: productVariants.productId,
              stockOnHand: productVariants.stockOnHand,
            })
            .from(productVariants)
            .where(
              and(
                whereScope(productVariants, scope),
                eq(productVariants.active, true),
                sql`${productVariants.variantId} is not null`,
                sql`${productVariants.priceMinor} is not null`,
                or(
                  ...normalizedPairs.map((pair) =>
                    and(eq(productVariants.productId, pair.productId), eq(productVariants.position, pair.position)),
                  ),
                ),
              ),
            )
            .limit(normalizedPairs.length + 1),
        );
  if (variants.length !== normalizedPairs.length) {
    return yield* new MerchandiseStoreFailure({ reason: 'The selected search variants changed during the read' });
  }
  const tiers =
    normalizedPairs.length === 0
      ? []
      : yield* query(
          db
            .select({
              minimumQuantity: priceTiers.minimumQuantity,
              position: priceTiers.position,
              priceExcludingVatMinor: priceTiers.priceExcludingVatMinor,
              priceMinor: priceTiers.priceMinor,
              productId: priceTiers.productId,
            })
            .from(priceTiers)
            .where(
              and(
                whereScope(priceTiers, scope),
                or(
                  ...normalizedPairs.map((pair) =>
                    and(eq(priceTiers.productId, pair.productId), eq(priceTiers.variantPosition, pair.position)),
                  ),
                ),
              ),
            )
            .orderBy(asc(priceTiers.position)),
        );
  // Historical inline leaves are selected by the same product+document-position pair. Only the selected variant's
  // approved owner scalars and its own tiers are projected; histories, informational siblings and other groups stay out.
  const encodedPairs =
    inlinePairs.length === 0
      ? undefined
      : yield* Schema.encodeEffect(
          Schema.fromJsonString(
            Schema.Array(Schema.Struct({ position: Schema.Int, product_id: ProductIdReferenceSchema })),
          ),
        )(inlinePairs.map((pair) => ({ position: pair.position, product_id: pair.productId }))).pipe(
          Effect.mapError(storedRowsFailure),
        );
  const inlineVariants =
    encodedPairs === undefined
      ? []
      : yield* query(
          db
            .select({
              document: sql<unknown>`jsonb_strip_nulls(jsonb_build_object(
      'active', true, 'attributes', '',
      'grossPriceMinor', legacy.value->'grossPriceMinor', 'id', legacy.value->'id',
      'imageSrc', legacy.value->'imageSrc',
      'minimumQuantity', legacy.value->'minimumQuantity',
      'orderQuantityMode', legacy.value->'orderQuantityMode',
      'name', legacy.value->'name',
      'originalPriceMinor', legacy.value->'originalPriceMinor',
      'packageQuantity', legacy.value->'packageQuantity',
      'priceMinor', legacy.value->'priceMinor',
      'priceTiers', case when jsonb_typeof(legacy.value->'priceTiers') = 'array' then (
        select coalesce(jsonb_agg(jsonb_build_object(
          'minimumQuantity', tier.value->'minimumQuantity',
          'priceExcludingVatMinor', tier.value->'priceExcludingVatMinor',
          'priceMinor', tier.value->'priceMinor') order by tier.position), '[]'::jsonb)
        from jsonb_array_elements(legacy.value->'priceTiers') with ordinality tier(value, position)
      ) end,
      'sku', legacy.value->'sku',
      'sourceUnit', legacy.value->'sourceUnit',
      'unit', legacy.value->'unit'))`,
              productId: products.id,
            })
            .from(sql`jsonb_to_recordset(${encodedPairs}::jsonb) as pair(product_id text, position int)`)
            .innerJoin(products, sql`${products.id} = pair.product_id`)
            .crossJoin(
              sql`jsonb_array_elements(coalesce(${products.document}->'variants', '[]'::jsonb))
                with ordinality as legacy(value, position)`,
            )
            .where(and(whereScope(products, scope), sql`(legacy.position - 1)::int = pair.position`))
            .limit(inlinePairs.length + 1),
        );
  if (inlineVariants.length !== inlinePairs.length) {
    return yield* new MerchandiseStoreFailure({ reason: 'The selected search variants changed during the read' });
  }
  return { inlineVariants, tiers, variants };
});

/** The selected leaf of a single-variant search record when it is still active and priced, else nothing. */
const sellableLeafOf = (record: ProductRecord, id: string): SellableVariantRecord | undefined => {
  const leaf = record.variantRecords?.[0];
  return leaf?.id === id && leaf.active && leaf.grossPriceMinor !== undefined
    ? { ...leaf, grossPriceMinor: leaf.grossPriceMinor }
    : undefined;
};

const searchMatchOf = Effect.fn('MerchandiseQueries.searchMatchOf')(function* searchMatchOf(
  scope: StoreScope,
  plan: SearchPlan,
  selected: Effect.Success<ReturnType<typeof selectedSearchRows>>,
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
  const normalized = plan.selected.inline
    ? undefined
    : selected.variants.find((variant) => variant.productId === plan.product.id);
  const inline = plan.selected.inline
    ? selected.inlineVariants.find((variant) => variant.productId === plan.product.id)
    : undefined;
  const document = normalized?.document ?? inline?.document;
  if (document === undefined) {
    return yield* new MerchandiseStoreFailure({ reason: 'A selected search variant is missing' });
  }
  const decoded = yield* Schema.decodeUnknownEffect(ProductVariantSchema)(document).pipe(
    Effect.tapError(storedDocumentUndecodable(scope, 'product_variants.document')),
    Effect.mapError(storedRowsFailure),
  );
  const tiers = plan.selected.inline
    ? []
    : selected.tiers.flatMap((tier) =>
        tier.productId === plan.product.id
          ? [
              {
                minimumQuantity: tier.minimumQuantity,
                priceExcludingVatMinor: tier.priceExcludingVatMinor,
                priceMinor: tier.priceMinor,
              },
            ]
          : [],
      );
  const variant = tiers.length === 0 ? decoded : { ...decoded, priceTiers: tiers };
  const { taxClassificationCode } = plan.product;
  if (taxClassificationCode === undefined) {
    return yield* new MerchandiseStoreFailure({ reason: 'A selected search product has no VAT classification' });
  }
  const record = toProductRecord(
    { ...plan.product, taxClassificationCode, variants: [variant] },
    {
      total: plan.product.stockOnHand,
      // No normalized variant row exists for a historical inline leaf, so the owner hydrator has no stock entry for
      // it either; let `toProductRecord` derive the same value instead of fabricating a number here.
      variants:
        normalized === undefined ? new Map<string, number>() : new Map([[plan.selected.id, normalized.stockOnHand]]),
    },
    rates,
    held,
  );
  const leaf = sellableLeafOf(record, plan.selected.id);
  const { vatRate } = withStorefrontVat(record, rates, held);
  if (leaf === undefined || vatRate === undefined) {
    return yield* new MerchandiseStoreFailure({ reason: 'A selected search variant is no longer sellable' });
  }
  const offer = searchVariantOffer(leaf, pricing, vatRate);
  return plan.kind === 'single'
    ? { kind: 'single', variant: offer }
    : { kind: plan.kind === 'product' ? 'product' : 'unattributed', onlyVariant: offer };
});

const currentSearchMatches = Effect.fn('MerchandiseQueries.currentSearchMatches')(function* currentSearchMatches(
  db: MerchandiseDb,
  scope: StoreScope,
  page: readonly ProductRecord[],
  needle: string,
  pricing: Option.Option<StoredMarket>,
  rates: SellableVatRates,
  held: HeldProductRates,
) {
  if (needle === '' || page.length === 0) {
    return new Map<string, SearchMatch>();
  }
  const grouped = yield* searchVariantRows(db, scope, page);
  const plans = page.map((product) => searchPlanOf(product, grouped.get(product.id) ?? [], needle));
  const selected = yield* selectedSearchRows(db, scope, plans);
  const matches = yield* Effect.forEach(
    plans,
    (plan) =>
      searchMatchOf(scope, plan, selected, pricing, rates, held).pipe(
        Effect.map((match) => [plan.product.id, match] as const),
      ),
    { concurrency: 1 },
  );
  return new Map(matches);
});

const verifySearchRevision = Effect.fn('MerchandiseQueries.verifySearchRevision')(function* verifySearchRevision(
  db: MerchandiseDb,
  scope: StoreScope,
  head: StorefrontHead,
  needle: string,
  productCount: number,
) {
  if (needle === '' || productCount === 0) {
    return yield* Effect.void;
  }
  // Additional bounded reads must not release evidence mixed across canonical writer revisions.
  const currentHead = (yield* loadHead(db, scope)) ?? EMPTY_CATALOG_HEAD;
  if (currentHead.revision !== head.revision) {
    return yield* new MerchandiseStoreFailure({ reason: 'The catalog changed during the search read' });
  }
  return yield* Effect.void;
});

/**
 * Storefront catalog page: visible products (active, published, not archived), filters AND-ed, relevance or price
 * order, one page. Listing cards (`fields: 'card'`) never hydrate variants; they carry only a three-name preview
 * and `variantSummary` from the same SQL snapshot.
 * With `market` (the catalog's resolved `marketId`) only that market's offer is listed and every price is in its
 * currency.
 */
/** The offset of the next catalogue page when products remain after this one, else nothing. */
const nextCatalogOffset = (offset: number, shown: number, total: number): number | undefined =>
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
  },
) {
  const listed = yield* productPage(db, scope, {
    catalogHead: true,
    filters: input.filters,
    limit: input.pageSize,
    offset: input.offset,
    orderBy: input.orderBy,
    variantCount: input.detail,
    variantPreview: input.fields === 'card',
    variants: input.fields === 'full' && !input.detail,
    variantSummary: true,
  });
  const count = input.detail ? rowsWithinVariantBudget(listed.products, input.pageSize) : listed.products.length;
  if (!input.detail || count === 0) {
    return listed;
  }
  return yield* productPage(db, scope, {
    catalogHead: true,
    filters: input.filters,
    limit: count,
    offset: input.offset,
    orderBy: input.orderBy,
    variants: true,
    variantSummary: true,
  });
});

export const storefrontProducts = Effect.fn('MerchandiseQueries.storefrontProducts')(function* storefrontProducts(
  db: MerchandiseDb,
  scope: StoreScope,
  input: { readonly market?: CatalogMarketScope; readonly query: StorefrontCatalogQuery },
) {
  const { offer, pricing } = input.market ?? NO_CATALOG_MARKET;
  const catalog = catalogInCzk(input.query, pricing);
  const featuredIds = sql`${featuredProductIdsOf(scope)}::text[]`;
  const categoryId = catalog.categorySlug === undefined ? undefined : categoryIdBySlug(db, scope, catalog.categorySlug);
  const words = wordsOf(catalog.q);
  const needle = normalizeSearchText(catalog.q ?? '');
  const baseFilters = [
    ...storefrontFilters(catalog, featuredIds, categoryId),
    mainSourceListingFilter(scope, catalog),
    sellableClassificationFilter(scope),
    Option.getOrUndefined(offer),
  ];
  const filters = [...baseFilters, ...containsAll(products.searchText, words)];
  const nameSku = sql`${products.nameKey} || ' ' || ${products.skuKey}`;
  const relevance =
    words.length === 0
      ? []
      : [
          sql`case
            when ${products.nameKey} = ${needle} or ${products.skuKey} = ${needle} then 0
            when ${products.nameKey} like ${`%${likeEscape(needle)}%`} or ${products.skuKey} like ${`%${likeEscape(needle)}%`} then 1
            when ${and(...containsAll(nameSku, words))} then 2
            else 3 end`,
          desc(products.hasPhoto),
        ];
  const base = storefrontBaseOrder(catalog, featuredIds);
  const named = catalog.sort === 'name' || (catalog.sort === undefined && words.length > 0);
  const ranked = named ? [...relevance, asc(products.nameKey), asc(products.ordinal)] : base;
  const orderBy = storefrontPriceOrder(catalog.sort, ranked);
  const fields = catalog.fields ?? 'full';
  const requested = catalog.pageSize ?? DEFAULT_STOREFRONT_PAGE_SIZE;
  const pageSize =
    fields === 'full' && catalog.variantIds !== undefined ? Math.min(requested, CART_PAGE_LIMIT) : requested;
  const page = catalog.page ?? 1;
  const offset = catalog.offset ?? (page - 1) * pageSize;
  const variantIds = catalog.variantIds === undefined ? undefined : new Set(catalog.variantIds);
  // A detail page (no `variantIds`) holds `pageSize` products while their variants fit the budget, as staffProducts
  // does: the rows are chosen by their variant counts first, and only the chosen products are read with their variants.
  const detail = fields === 'full' && catalog.variantIds === undefined;
  const readPage = (address?: SQL) =>
    storefrontPage(db, scope, { detail, fields, filters: [...filters, address], offset, orderBy, pageSize });
  const { slug } = catalog;
  // The Czech slug has an index; the other languages and former slugs live in the documents, so `productSlugIs` reads
  // every product. It runs only when no product the filters allow holds the slug as its Czech one.
  const direct = yield* readPage(slug === undefined ? undefined : eq(products.slug, slug));
  const result = slug === undefined || direct.total > 0 ? direct : yield* readPage(productSlugIs(slug));
  if (result.head === null) {
    return yield* new MerchandiseStoreFailure({ reason: 'The storefront catalog is not initialized' });
  }
  const matches = yield* currentSearchMatches(db, scope, result.products, needle, pricing, result.rates, result.held);
  yield* verifySearchRevision(db, scope, result.head, needle, result.products.length);
  return {
    head: result.head,
    nextOffset: nextCatalogOffset(offset, result.products.length, result.total),
    page,
    pageSize,
    products: result.products.map((record) => {
      const product = toStorefrontProduct(
        withStorefrontVat(
          variantIds === undefined || record.variantRecords === undefined
            ? record
            : { ...record, variantRecords: record.variantRecords.filter((variant) => variantIds.has(variant.id)) },
          result.rates,
          result.held,
        ),
        fields,
      );
      const converted = Option.match(pricing, {
        onNone: () => product,
        onSome: (market) => productInMarketCurrency(product, market),
      });
      const match = matches.get(record.id);
      // The singleton was converted separately from its canonical source exactly once; attach AFTER product conversion.
      return match === undefined ? converted : { ...converted, searchMatch: match };
    }),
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
    input.activeId ?? (input.activeSlug === undefined ? undefined : categoryIdBySlug(db, scope, input.activeSlug));
  const active = activeId === undefined ? sql`false` : eq(categories.id, activeId);
  // Storefront tiles and the sidebar show images of roots and of the active category's children; the desktop mega
  // menu shows the roots' children with their images on every page.
  const shown = input.storefront
    ? or(
        sql`${categories.parentId} is null`,
        sql`${categories.parentId} in (select root.id from ${categories} root
          where root.parent_id is null and root.tenant_id = ${scope.tenantId}::uuid
            and root.legal_entity_id = ${scope.legalEntityId}::uuid)`,
        active,
        activeId === undefined ? sql`false` : eq(categories.parentId, activeId),
      )
    : active;
  // A content read needs only the active branch and its ancestors for the publication check below.
  // UNION terminates even a cyclic stored path; every recursive step stays in this company scope.
  const contentBranch =
    input.contentOnly === true
      ? inArray(
          categories.id,
          sql`(with recursive content_branch(id, parent_id) as (
            select ${categories.id}, ${categories.parentId} from ${categories}
            where ${and(
              whereScope(categories, scope),
              or(active, activeId === undefined ? sql`false` : eq(categories.parentId, activeId)),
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
        slug: categories.slug,
      })
      .from(categories)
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
  const selectedRows = rows.filter(
    (row) =>
      (!input.storefront || visible(row.id)) &&
      (listed === undefined || stocked.has(row.id)) &&
      (input.contentOnly !== true || row.id === contentId || row.parentId === contentId),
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

/** Nothing reported by the ERP integrator and not cancelled: the order waits (same rule as the staff badge). */
const waitingForErp = () => and(sql`${orders.document}->'erpImport' is null`, ne(orders.status, 'CANCELLED'));

const orderErpImportFilter = (view: RecordsView, now: DateTime.Utc): SQL | undefined =>
  view.orderErpImport === undefined
    ? undefined
    : Match.value(view.orderErpImport).pipe(
        Match.when('WAITING', waitingForErp),
        Match.when('OVERDUE', () =>
          and(
            waitingForErp(),
            lt(orders.createdAt, DateTime.toDate(DateTime.subtractDuration(now, ERP_IMPORT_OVERDUE_AFTER))),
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
  const direction = view.orderErpImport === 'WAITING' || view.orderErpImport === 'OVERDUE' ? asc : desc;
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
    .select({ createdAt: orders.createdAt, document: orders.document, id: orders.id, ordinal: orders.ordinal })
    .from(orders)
    .where(where)
    .orderBy(direction(orders.createdAt), direction(orders.ordinal))
    .limit(limit)
    .offset(view.ordersOffset ?? 0)
    .as('order_page');
  const result = yield* query(
    db
      .select({ order: { document: selected.document, id: selected.id }, total: counted.total })
      .from(counted)
      .leftJoin(selected, sql`true`)
      .orderBy(direction(selected.createdAt), direction(selected.ordinal)),
    'Orders could not be read',
  );
  const total = asked ? (result[0]?.total ?? 0) : undefined;
  const rows = result.flatMap(({ order }) => (order === null ? [] : [order]));
  const decoded = yield* Effect.forEach(rows, (row) => decodeOrderDocument(row.document), {
    concurrency: 1,
  }).pipe(Effect.tapError(storedDocumentUndecodable(scope, ORDER_DOCUMENTS)), Effect.mapError(storedRowsFailure));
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
  function* storefrontPaymentOrder(db: MerchandiseDb, scope: StoreScope, lookup: { readonly orderNumber: string }) {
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
    const order = yield* decodeOrderDocument(row.document).pipe(
      Effect.tapError(storedDocumentUndecodable(scope, ORDER_DOCUMENTS)),
      Effect.mapError(storedRowsFailure),
    );
    const paymentAttempt = order.payment;
    if (paymentAttempt?.method !== 'ONLINE_GATEWAY') {
      return null;
    }
    return {
      currency: order.market?.currency ?? 'CZK',
      id: order.id,
      number: order.number,
      payment: storefrontPaymentOrderPayment(paymentAttempt),
      totalMinor: order.totalMinor,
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
        symmyProductCount: sql<number>`count(*) filter (where ${products.document}->>'importedVia' = 'symmy')::int`,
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
