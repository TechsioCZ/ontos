import { normalizeQuantity } from '@app/merchandise-storefront-contracts/order-quantity';
import { foldSearchText } from '@app/merchandise-storefront-contracts/search-text';
import { categoryForestIssue } from '../../shared/domain/category-forest.ts';
import type { AgentHistoryRequest } from '@app/shared-contracts/agent-proposals';
// Row mapping between the merchandise domain values and the normalized tables (src/database/schema.ts), plus the
// three write paths: replace a company snapshot (seeds, demo reset), load a command's working set, and persist
// only the rows a command changed. Bounded reads live in merchandise-queries.ts.
import { agentHistoryPageSql } from '@app/core-runtime';
import type { ReadServiceFactory } from '@app/core-runtime';
import { and, asc, eq, exists, getColumns, inArray, isNotNull, isNull, notInArray, or, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { Clock, Data, DateTime, Effect, Equal, Option, Predicate, Ref, Result, Schema, SchemaIssue } from 'effect';
import { MerchandiseLifecycleConflict } from '../../shared/actions/apply-command.ts';
import { StoredOrderSchema } from '../../shared/apis/records.ts';
import type { MerchandiseState, StoredOrder } from '../../shared/apis/records.ts';
import type { MerchandiseAiSlice } from '../../shared/domain/merchandise-ai.ts';
import { MerchandiseAiSliceSchema } from '../../shared/domain/merchandise-ai.ts';
import {
  CatalogCategorySchema,
  CatalogChangeSchema,
  OrderSchema,
  ProductSchema,
  ProductIdReferenceSchema,
  ProductVariantSchema,
  StockMovementSchema,
  grossUnitPriceMinor,
  StorefrontCatalogSettingsSchema,
} from '@app/merchandise-storefront-contracts/merchandise-model';
import type {
  CatalogCategory,
  Order,
  Product,
  StockMovement,
  StorefrontCatalogSettings,
} from '@app/merchandise-storefront-contracts/merchandise-model';
import {
  abandonedSubmissions,
  catalogHeads,
  categories,
  orders,
  priceTiers,
  productVariants,
  products,
  stockMovements,
} from '../database/schema.ts';
import { shownGrossOf } from '../../shared/domain/unit-price.ts';
import {
  foldStockMovements,
  isOfferedVariant,
  productRateOf,
  realVariantsOf,
  toProductRecord,
} from './stock-levels.ts';
import type { StockLevels } from './stock-levels.ts';
import { CompanyTaxRatesSchema, heldRatesOf, sellableRatesOf } from './tax-rates.ts';
import type { CompanyTaxRates, HeldProductRates, SellableVatRates } from './tax-rates.ts';
import { TRANSLATED_LOCALES } from '@app/merchandise-storefront-contracts/localized-names';
import type { LocalizedNames, LocalizedVariantNames } from '@app/merchandise-storefront-contracts/localized-names';
import {
  CZ_VAT_REDUCED,
  CZ_VAT_STANDARD,
  czVatClassificationCodes,
} from '@app/shared-contracts/cz-vat-classifications';
import type { CzVatClassificationCode } from '@app/shared-contracts/cz-vat-classifications';

export class MerchandiseStoreFailure extends Data.TaggedError('MerchandiseStoreFailure')<{
  readonly cause?: unknown;
  readonly reason: string;
}> {}

/** A stored document Merchandise decodes on a read, named as an operator finds it. */
export const StoredDocumentSchema = Schema.Literals([
  'catalog_heads.homepage_featured_product_ids',
  'catalog_heads.tax_rates',
  'catalog_heads (storefront head)',
  'categories.document',
  'market_product_offers',
  'market_settings',
  'orders.document',
  'product_variants.document',
  'products (list row)',
  'products (search row)',
  'products.document',
  'stock_movements',
]);
export type StoredDocument = typeof StoredDocumentSchema.Type;

const STORED_DECODE_WARNING_INTERVAL_MS = 60_000;
/** When each (company, document) last warned, and how many failures it has not reported since. */
const storedDecodeWarnings = Ref.makeUnsafe(new Map<string, { readonly at: number; readonly unreported: number }>());
/**
 * The field path and the KIND of each failure (`InvalidType`, `MissingKey`, `UnexpectedKey`, a rule not met), never a
 * value: a stored document may hold prices, e-mails or whole parties. Every message is built from the issue's kind and
 * a fixed text; a message the formatter composes itself (a union's, which can quote its input) becomes "invalid".
 */
const STORED_RULE_NOT_MET = 'rule not met';
const STORED_ISSUE_KIND = /^[A-Z][A-Za-z]+$/u;
const formatStoredIssues = SchemaIssue.makeFormatterStandardSchemaV1({
  checkHook: () => STORED_RULE_NOT_MET,
  leafHook: (issue) => issue._tag,
});
const pathSegment = (segment: PropertyKey | { readonly key: PropertyKey }) =>
  String(Predicate.hasProperty(segment, 'key') ? segment.key : segment);
/** What a stored-document WARN says about each failure: where it is and what kind it is. Exported for its test. */
export const storedIssuesOf = (cause: unknown) =>
  Schema.isSchemaError(cause)
    ? formatStoredIssues(cause.issue).issues.map((issue) => ({
        path: (issue.path ?? []).map(pathSegment).join('.'),
        reason:
          issue.message === STORED_RULE_NOT_MET || STORED_ISSUE_KIND.test(issue.message) ? issue.message : 'invalid',
      }))
    : [{ path: '', reason: 'not a schema failure' }];

/**
 * Writes the WARN for a stored document that does not decode on a read: the module, tenant, company, document, field
 * path and reason, at most once a minute per company and document, with how many failures that line stands for. No
 * value of the document is logged. The read itself stays unavailable: the decoder is never relaxed, no row skipped.
 */
export const warnStoredDocumentUndecodable = Effect.fn('MerchandiseStore.warnStoredDocumentUndecodable')(
  function* warnStoredDocumentUndecodable(scope: StoreScope, document: StoredDocument, cause: unknown) {
    const now = yield* Clock.currentTimeMillis;
    const key = `${scope.tenantId}|${scope.legalEntityId}|${document}`;
    const failures = yield* Ref.modify(storedDecodeWarnings, (warnings) => {
      const last = warnings.get(key);
      const quiet = last !== undefined && now - last.at < STORED_DECODE_WARNING_INTERVAL_MS;
      const next = new Map([
        ...warnings,
        [key, quiet ? { at: last.at, unreported: last.unreported + 1 } : { at: now, unreported: 0 }] as const,
      ]);
      return [quiet ? 0 : 1 + (last?.unreported ?? 0), next] as const;
    });
    if (failures > 0) {
      yield* Effect.logWarning('A stored Merchandise document does not decode; the read answers unavailable').pipe(
        Effect.annotateLogs({
          company: scope.legalEntityId,
          document,
          failures,
          issues: storedIssuesOf(cause),
          module: 'demo.merchandise',
          tenant: scope.tenantId,
        }),
      );
    }
  },
);

/** Logs (rate-limited) and keeps the failure: `Effect.tapError(storedDocumentUndecodable(scope, document))`. */
export const storedDocumentUndecodable = (scope: StoreScope, document: StoredDocument) => (cause: unknown) =>
  warnStoredDocumentUndecodable(scope, document, cause);

type ScopedTransaction = Parameters<ReadServiceFactory<Readonly<Record<string, never>>>>[0];
export type MerchandiseDb = Pick<ScopedTransaction, 'delete' | 'insert' | 'select' | 'update'>;
/** What only reads: a preparation before the company lock has nothing else. */
export type MerchandiseReader = Pick<MerchandiseDb, 'select'>;

export interface StoreScope {
  readonly legalEntityId: string;
  readonly tenantId: string;
}

/** Every statement's failure becomes one store failure; persistence reports it as temporarily unavailable. */
export const query = <A, E, R>(effect: Effect.Effect<A, E, R>, reason = 'Merchandise query failed') =>
  effect.pipe(Effect.mapError((cause) => new MerchandiseStoreFailure({ cause, reason })));

const attempt = <A>(reason: string, run: () => A) =>
  Effect.try({ catch: (cause) => new MerchandiseStoreFailure({ cause, reason }), try: run });

const encodeProduct = Schema.encodeEffect(ProductSchema);
const decodeProduct = Schema.decodeUnknownEffect(ProductSchema);
const encodeOrder = Schema.encodeEffect(StoredOrderSchema);
const decodeOrder = Schema.decodeUnknownEffect(StoredOrderSchema);
const decodeMovement = Schema.decodeUnknownEffect(StockMovementSchema);
const encodeCategoryHistory = Schema.encodeEffect(Schema.Array(CatalogChangeSchema));
const decodeCategory = Schema.decodeUnknownEffect(CatalogCategorySchema);
const encodeSlice = Schema.encodeEffect(MerchandiseAiSliceSchema);
const decodeSlice = Schema.decodeUnknownEffect(
  Schema.OptionFromNullishOr(MerchandiseAiSliceSchema, { onNoneEncoding: null }),
);
const {
  priceTiers: productTiersSchema,
  variants: productVariantsSchema,
  ...storedProductFields
} = ProductSchema.fields;
const productDocumentSchema = Schema.toEncoded(Schema.Struct(storedProductFields));
const productDocumentWithTiersSchema = Schema.toEncoded(
  Schema.Struct({ ...storedProductFields, priceTiers: productTiersSchema }),
);
const productDocumentWithVariantsSchema = Schema.toEncoded(
  Schema.Struct({ ...storedProductFields, variants: productVariantsSchema }),
);
const { priceTiers: _variantTiersSchema, ...storedVariantFields } = ProductVariantSchema.fields;
const variantDocumentSchema = Schema.toEncoded(Schema.Struct(storedVariantFields));
const fullProductDocumentSchema = Schema.toEncoded(ProductSchema);
const fullVariantDocumentSchema = Schema.toEncoded(ProductVariantSchema);

export const whereScope = (
  table: { readonly legalEntityId: AnyPgColumn; readonly tenantId: AnyPgColumn },
  scope: StoreScope,
) => and(eq(table.tenantId, scope.tenantId), eq(table.legalEntityId, scope.legalEntityId));

const inBatches = <T>(items: readonly T[], size: number): readonly (readonly T[])[] => {
  const batches: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    batches.push(items.slice(index, index + size));
  }
  return batches;
};

const date = (value: DateTime.Utc) => DateTime.toDateUtc(value);
export const skuKeyOf = (sku: string) => sku.trim().toLowerCase();

const parameterText = (parameters: Product['parameters']) =>
  (parameters ?? []).map(({ label, unit, value }) => `${label} ${value} ${unit}`);

const otherLanguageNames = (localized: LocalizedNames | LocalizedVariantNames | undefined) =>
  TRANSLATED_LOCALES.flatMap((locale) => localized?.[locale]?.name ?? []);

/**
 * Folded product text and active variant text; unset activity means active, just like the stored variant rows. The
 * names in every shop language are part of it, so a shopper finds a product by the name their language shows.
 */
export const productSearchText = (
  product: Pick<Product, 'localized' | 'name' | 'parameters' | 'priceHold' | 'shortDescription' | 'sku' | 'variants'>,
) =>
  foldSearchText(
    [
      product.name,
      ...otherLanguageNames(product.localized),
      product.sku,
      product.shortDescription ?? '',
      ...parameterText(product.parameters),
      ...(product.variants ?? []).flatMap((variant) =>
        isOfferedVariant(product.priceHold, variant)
          ? [
              variant.name,
              ...otherLanguageNames(variant.localized),
              variant.sku ?? '',
              variant.attributes,
              ...parameterText(variant.parameters),
            ]
          : [],
      ),
    ].join(' '),
  );

const hasPhoto = (product: Product) => {
  const image = product.images?.[0] ?? product.imageSrc;
  return image !== undefined && image !== '' && !image.includes('image-unavailable.svg');
};

/** Products kept at the rate they were migrated with, by product id (`heldProductRates`). */
type HeldRates = HeldProductRates;
type ProductRow = typeof products.$inferInsert;
type VariantRow = typeof productVariants.$inferInsert;
type TierRow = typeof priceTiers.$inferInsert;

/** Derived projection columns of one product at the given stock. */
const derivedColumns = (product: Product, stock: StockLevels, rates: SellableVatRates, held: HeldRates) => {
  const record = toProductRecord(product, stock, rates, held);
  return {
    availability: record.availability ?? 'UNKNOWN',
    grossPriceMinor: record.grossPriceMinor ?? null,
    lowStock: record.lowStock,
    stockOnHand: record.stockOnHand,
    stockValueMinor: record.stockValueMinor,
  };
};

const tierRowsOf = (
  scope: StoreScope,
  productId: string,
  variantPosition: number,
  tiers: Product['priceTiers'],
): TierRow[] =>
  (tiers ?? []).map((tier, position) => ({
    ...scope,
    minimumQuantity: tier.minimumQuantity,
    position,
    priceExcludingVatMinor: tier.priceExcludingVatMinor,
    priceMinor: tier.priceMinor,
    productId,
    variantPosition,
  }));

/** The rates the release before classifications may read for a classification, lowest first: the migration's mapping. */
const ROLLBACK_RATES = { [CZ_VAT_REDUCED]: [10, 12], [CZ_VAT_STANDARD]: [21] } as const;

/**
 * Every price the release before classifications computes from the document's `vatRate`, with what this release
 * charges for it now below the first quantity break: each real variant, or the product itself when it has none. That
 * release prices a line staff add to a VAT-inclusive order from net + `vatRate`, ignoring tiers; this release charges
 * the gross its record shows there (`shownGrossOf`), so a tiered price counts too, compared with that base. A unit without a
 * base gross is sold by this release only at its breaks and adds no comparison.
 */
const recomputedPricesOf = (product: Product, rate: number | undefined) => {
  const variants = realVariantsOf(product);
  const entries =
    variants.length > 0
      ? variants.map((variant) => ({ net: variant.priceMinor, priced: variant }))
      : [{ net: product.currentPriceMinor, priced: product }];
  return entries.flatMap(({ net, priced }) => {
    const charged = shownGrossOf(priced, net, rate);
    return charged === undefined ? [] : [{ charged, net }];
  });
};

/**
 * The rate the release before classifications reads in a product document, until the contract step strips it: that
 * release requires a `vatRate` and computes prices from it. This release never reads it, and the expand step's triggers
 * never read it from this release's writes (they act only on documents without `taxClassificationCode`, which only the
 * old release writes). So it is chosen for one purpose, money after a rollback: of the rates the product's current
 * classification admits (reduced: 10 or 12 %, standard: 21 %), the highest at which every price the old release would
 * compute is at most what this release charges now, so nobody pays more after a rollback; when there is none, the
 * lowest. A held product sells at 10 %, so it writes 10 and a rollback keeps it held there.
 */
export const rollbackVatRateOf = (product: Product, rates: SellableVatRates, held: HeldRates): number => {
  const candidates: readonly number[] = ROLLBACK_RATES[product.taxClassificationCode];
  const prices = recomputedPricesOf(product, productRateOf(product, rates, held));
  const neverHigher = (rate: number) => prices.every(({ charged, net }) => grossUnitPriceMinor(net, rate) <= charged);
  return candidates.toReversed().find(neverHigher) ?? Math.min(...candidates);
};

/** Product row, its variant rows and its price-tier rows. Documents never repeat variants or tiers. */
export const productRowsOf = Effect.fn('MerchandiseStore.productRowsOf')(function* encodeProductRows(
  scope: StoreScope,
  product: Product,
  stock: StockLevels,
  rates: SellableVatRates,
  held: HeldRates,
) {
  const rate = productRateOf(product, rates, held);
  const encoded = yield* encodeProduct(product);
  const { priceTiers: _tiers, variants: encodedVariants, ...document } = encoded;
  const vatRate = rollbackVatRateOf(product, rates, held);
  const row: ProductRow = {
    ...scope,
    ...derivedColumns(product, stock, rates, held),
    active: product.active,
    archived: product.demoArchive !== undefined,
    category: product.category,
    categoryId: product.categoryId ?? null,
    categoryPathIds: [...(product.categoryPathIds ?? [])],
    createdAt: date(product.createdAt),
    currentPriceMinor: product.currentPriceMinor,
    document: { ...document, vatRate },
    featuredPosition: product.featuredPosition === undefined ? null : Option.getOrNull(product.featuredPosition),
    hasPhoto: hasPhoto(product),
    id: product.id,
    isAction: product.isAction === true,
    isNew: product.isNew === true,
    isRecommended: product.isRecommended === true,
    isSale: product.isSale === true,
    name: product.name,
    nameKey: foldSearchText(product.name),
    published: product.published !== false,
    searchText: productSearchText(product),
    sku: product.sku,
    skuKey: skuKeyOf(product.sku),
    slug: product.slug ?? null,
    sourceGroupId: product.sourceGroupId ?? null,
    taxClassificationCode: product.taxClassificationCode,
    updatedAt: date(product.updatedAt),
  };
  const variants: VariantRow[] = (product.variants ?? []).map((variant, position) => {
    const { priceTiers: _variantTiers, ...variantDocument } = encodedVariants?.[position] ?? {};
    return {
      ...scope,
      active: isOfferedVariant(product.priceHold, variant),
      document: variantDocument,
      grossPriceMinor:
        variant.priceMinor === undefined ? null : (shownGrossOf(variant, variant.priceMinor, rate) ?? null),
      name: variant.name,
      position,
      priceMinor: variant.priceMinor ?? null,
      productId: product.id,
      sku: variant.sku ?? null,
      stockOnHand: variant.id === undefined ? 0 : normalizeQuantity(stock.variants.get(variant.id) ?? 0),
      unit: variant.unit ?? variant.sourceUnit ?? product.unit,
      variantId: variant.id ?? null,
    };
  });
  const tiers = [
    ...tierRowsOf(scope, product.id, -1, product.priceTiers),
    ...(product.variants ?? []).flatMap((variant, position) =>
      tierRowsOf(scope, product.id, position, variant.priceTiers),
    ),
  ];
  /** What of the document a new source stock changes. */
  const stockDocument = { symmyStock: document.symmyStock, updatedAt: document.updatedAt, vatRate };
  return { row, stockDocument, tiers, variants };
});

const encodeRestocked = Schema.encodeEffect(
  Schema.Struct({ symmyStock: ProductSchema.fields.symmyStock, updatedAt: ProductSchema.fields.updatedAt }),
);
/** What {@link productRowsOf} writes of a product an import only restocked; the rest of it stays as it is stored. */
const restockedRowsOf = Effect.fn('MerchandiseStore.restockedRowsOf')(function* encodeRestockedRows(
  product: Product,
  stock: StockLevels,
  rates: SellableVatRates,
  held: HeldRates,
) {
  return {
    row: { ...derivedColumns(product, stock, rates, held), id: product.id, updatedAt: date(product.updatedAt) },
    stockDocument: { ...(yield* encodeRestocked(product)), vatRate: rollbackVatRateOf(product, rates, held) },
  };
});

type StoredProduct = Pick<typeof products.$inferSelect, 'document' | 'grossPriceMinor' | 'id' | 'stockOnHand'>;
type StoredVariant = Pick<
  typeof productVariants.$inferSelect,
  'document' | 'grossPriceMinor' | 'position' | 'productId' | 'stockOnHand' | 'variantId'
> &
  /** What a variant row repeats of its document and its product; read only to tell a row that may stay. */
  Partial<Pick<typeof productVariants.$inferSelect, 'active' | 'name' | 'priceMinor' | 'sku' | 'unit'>>;
type StoredTier = Pick<
  typeof priceTiers.$inferSelect,
  'minimumQuantity' | 'position' | 'priceExcludingVatMinor' | 'priceMinor' | 'productId' | 'variantPosition'
>;

const tierValue = (tier: StoredTier) => ({
  minimumQuantity: tier.minimumQuantity,
  priceExcludingVatMinor: tier.priceExcludingVatMinor,
  priceMinor: tier.priceMinor,
});

/** The variant and price-tier rows of one product as they were read. */
export interface StoredProductRows {
  readonly tiers: readonly StoredTier[];
  readonly variants: readonly StoredVariant[];
}

export interface HydratedProduct {
  readonly product: Product;
  readonly rows: StoredProductRows;
  readonly stock: StockLevels;
}

const tiersFor = (tiers: ReadonlyMap<string, readonly StoredTier[]>, productId: string, position: number) =>
  (tiers.get(`${productId}|${position}`) ?? []).toSorted((a, b) => a.position - b.position).map(tierValue);

// Relational rows replace only the document fields they own. Without replacement rows, legacy inline arrays remain.
// A tiered price's gross column projects the gross its record shows (`shownGrossOf`), never one entered with
// its net price, so only an untiered document may take its base gross from the column.
const hasTiers = (document: { readonly priceTiers?: readonly unknown[] | undefined }) =>
  (document.priceTiers?.length ?? 0) > 0;
const decodeStoredProduct = Effect.fn('MerchandiseStore.decodeStoredProduct')(function* decodeStoredProduct(
  row: StoredProduct,
  keepVariants: boolean,
  keepTiers: boolean,
) {
  if (!keepTiers) {
    const document = keepVariants
      ? yield* Schema.decodeUnknownEffect(productDocumentWithVariantsSchema)(row.document)
      : yield* Schema.decodeUnknownEffect(productDocumentSchema)(row.document);
    return { document, tiered: true };
  }
  const document = keepVariants
    ? yield* Schema.decodeUnknownEffect(fullProductDocumentSchema)(row.document)
    : yield* Schema.decodeUnknownEffect(productDocumentWithTiersSchema)(row.document);
  return { document, tiered: hasTiers(document) };
});
const hydrateStoredVariant = Effect.fn('MerchandiseStore.hydrateVariant')(function* hydrateVariant(
  variant: StoredVariant,
  tiers: ReadonlyMap<string, readonly StoredTier[]>,
) {
  const variantTiers = tiersFor(tiers, variant.productId, variant.position);
  if (variantTiers.length > 0) {
    const decoded = yield* Schema.decodeUnknownEffect(variantDocumentSchema)(variant.document);
    return { ...decoded, priceTiers: variantTiers };
  }
  const decoded = yield* Schema.decodeUnknownEffect(fullVariantDocumentSchema)(variant.document);
  // The stored gross column is the variant's price as it was entered; documents written before stored gross carry it
  // only there.
  return decoded.grossPriceMinor === undefined && variant.grossPriceMinor !== null && !hasTiers(decoded)
    ? { ...decoded, grossPriceMinor: variant.grossPriceMinor }
    : decoded;
});
const hydrateStoredProduct = Effect.fn('MerchandiseStore.hydrateProduct')(function* hydrateProduct(
  row: StoredProduct,
  variantRows: ReadonlyMap<string, readonly StoredVariant[]>,
  tiers: ReadonlyMap<string, readonly StoredTier[]>,
  tierRows: readonly StoredTier[],
  turn: Effect.Effect<void>,
) {
  const variants = (variantRows.get(row.id) ?? []).toSorted((a, b) => a.position - b.position);
  const productTiers = tiersFor(tiers, row.id, -1);
  const { document: decoded, tiered } = yield* decodeStoredProduct(
    row,
    variants.length === 0,
    productTiers.length === 0,
  );
  // A product without real variants: its stored gross column is its price as entered (with real variants the column
  // is their lowest price, never the product's own).
  const stored =
    decoded.grossPriceMinor === undefined &&
    row.grossPriceMinor !== null &&
    !tiered &&
    !variants.some((variant) => variant.variantId !== null)
      ? { ...decoded, grossPriceMinor: row.grossPriceMinor }
      : decoded;
  const document = productTiers.length === 0 ? stored : { ...stored, priceTiers: productTiers };
  const variantDocuments =
    variants.length === 0
      ? document
      : {
          ...document,
          variants: yield* Effect.forEach(
            variants,
            (variant) => Effect.andThen(turn, hydrateStoredVariant(variant, tiers)),
            { concurrency: 1 },
          ),
        };
  const product = yield* decodeProduct(variantDocuments);
  const levels = new Map<string, number>();
  for (const variant of variants) {
    if (variant.variantId !== null) {
      levels.set(variant.variantId, normalizeQuantity(variant.stockOnHand));
    }
  }
  return {
    product,
    rows: { tiers: tierRows, variants },
    stock: { total: normalizeQuantity(row.stockOnHand), variants: levels },
  };
});

/**
 * Products from their rows (variants/tiers grouped by product). Rows of other products are ignored. A read of a whole
 * page passes the `turn` it gives other requests; a command, which holds the company lock meanwhile, gives none.
 */
export const hydrateProducts = Effect.fn('MerchandiseStore.hydrateProducts')(function* hydrateProductRows(
  rows: readonly StoredProduct[],
  variantRows: readonly StoredVariant[],
  tierRows: readonly StoredTier[],
  turn: Effect.Effect<void> = Effect.void,
): Effect.fn.Return<readonly HydratedProduct[], Schema.SchemaError> {
  const variantsOf = new Map<string, StoredVariant[]>();
  for (const variant of variantRows) {
    const bucket = variantsOf.get(variant.productId) ?? [];
    bucket.push(variant);
    variantsOf.set(variant.productId, bucket);
  }
  const tiersOf = new Map<string, StoredTier[]>();
  const tiersOfProduct = Map.groupBy(tierRows, ({ productId }) => productId);
  for (const tier of tierRows) {
    const key = `${tier.productId}|${tier.variantPosition}`;
    const bucket = tiersOf.get(key) ?? [];
    bucket.push(tier);
    tiersOf.set(key, bucket);
  }
  return yield* Effect.forEach(
    rows,
    (row) =>
      Effect.andThen(turn, hydrateStoredProduct(row, variantsOf, tiersOf, tiersOfProduct.get(row.id) ?? [], turn)),
    { concurrency: 1 },
  );
});

type OrderRow = typeof orders.$inferInsert;

const orderSearchText = (order: Order) =>
  foldSearchText(
    [order.number, order.contact?.name ?? '', order.contact?.email ?? '', order.contact?.phone ?? ''].join(' '),
  );

export const orderRowOf = Effect.fn('MerchandiseStore.orderRowOf')(function* encodeOrderRow(
  scope: StoreScope,
  order: StoredOrder,
) {
  return {
    ...scope,
    channel: order.channel ?? null,
    clientRequestId: order.clientRequestId ?? null,
    createdAt: date(order.createdAt),
    document: yield* encodeOrder(order),
    id: order.id,
    number: order.number,
    opportunityId: order.opportunityId ?? null,
    partyId: order.partyId,
    removed: order.demoCleanup !== undefined,
    searchText: orderSearchText(order),
    status: order.status,
    totalMinor: order.totalMinor,
    updatedAt: date(order.updatedAt),
  } satisfies OrderRow;
});

export const decodeOrderDocument = Schema.decodeUnknownEffect(OrderSchema);

type CategoryRow = typeof categories.$inferInsert;

export const categoryRowOf = Effect.fn('MerchandiseStore.categoryRowOf')(function* encodeCategoryRow(
  scope: StoreScope,
  category: CatalogCategory,
) {
  return {
    ...scope,
    description: category.description,
    formerSlugs: category.formerSlugs ?? null,
    hasChildren: category.hasChildren,
    heading: category.heading,
    history: category.history === undefined ? null : yield* encodeCategoryHistory(category.history),
    id: category.id,
    imageAlt: category.imageAlt,
    imageSrc: category.imageSrc,
    localized: category.localized ?? null,
    longDescription: category.longDescription,
    name: category.name,
    parentId: Option.getOrNull(category.parentId),
    position: category.position,
    published: category.published ?? null,
    seoDescription: category.seoDescription ?? null,
    seoTitle: category.seoTitle ?? null,
    slug: category.slug,
  } satisfies CategoryRow;
});

export const decodeCategoryRow = (row: typeof categories.$inferSelect) => {
  const document = {
    description: row.description,
    hasChildren: row.hasChildren,
    heading: row.heading,
    id: row.id,
    imageAlt: row.imageAlt,
    imageSrc: row.imageSrc,
    longDescription: row.longDescription,
    name: row.name,
    parentId: row.parentId,
    position: row.position,
    slug: row.slug,
  };
  const published = row.published === null ? document : { ...document, published: row.published };
  const named = row.localized === null ? published : { ...published, localized: row.localized };
  const former = row.formerSlugs === null ? named : { ...named, formerSlugs: row.formerSlugs };
  const titled = row.seoTitle === null ? former : { ...former, seoTitle: row.seoTitle };
  const described = row.seoDescription === null ? titled : { ...titled, seoDescription: row.seoDescription };
  return decodeCategory(row.history === null ? described : { ...described, history: row.history });
};

type MovementRow = typeof stockMovements.$inferInsert;

export const movementRowOf = (scope: StoreScope, movement: StockMovement): MovementRow => ({
  ...scope,
  at: date(movement.at),
  delta: movement.delta,
  id: movement.id,
  note: movement.note ?? null,
  productId: movement.productId,
  reason: movement.reason,
  reference: movement.reference ?? null,
  variantId: movement.variantId ?? null,
  wholeBarCount: movement.wholeBarCount ?? null,
  wholeBarLengthMm: movement.wholeBarLengthMm ?? null,
});

export const decodeMovementRow = (
  row: Omit<typeof stockMovements.$inferSelect, 'legalEntityId' | 'ordinal' | 'tenantId'>,
) => {
  const document = {
    at: row.at.toISOString(),
    delta: row.delta,
    id: row.id,
    productId: row.productId,
    reason: row.reason,
  };
  const note = row.note === null ? document : { ...document, note: row.note };
  const reference = row.reference === null ? note : { ...note, reference: row.reference };
  const variant = row.variantId === null ? reference : { ...reference, variantId: row.variantId };
  const counted = row.wholeBarCount === null ? variant : { ...variant, wholeBarCount: row.wholeBarCount };
  return decodeMovement(
    row.wholeBarLengthMm === null ? counted : { ...counted, wholeBarLengthMm: row.wholeBarLengthMm },
  );
};

export const decodeAiSlice = (value: (typeof catalogHeads.$inferSelect)['aiChanges']) =>
  decodeSlice(value).pipe(Effect.map(Option.getOrUndefined));

// ------------------------------------------------------------------------------------------------ writes

const emptyStock: StockLevels = { total: 0, variants: new Map() };
type ProductRows = Effect.Success<ReturnType<typeof productRowsOf>>;
const writeBatches = <A, B, E, R>(
  rows: readonly A[],
  size: number,
  write: (batch: readonly A[]) => Effect.Effect<B, E, R>,
) => Effect.forEach(inBatches(rows, size), write, { concurrency: 1, discard: true });
const insertProductRows = Effect.fn('MerchandiseStore.insertProductRows')(function* writeProductRows(
  db: MerchandiseDb,
  rows: readonly ProductRows[],
) {
  yield* writeBatches(
    rows.map((entry) => entry.row),
    400,
    (batch) => query(db.insert(products).values([...batch]), 'Products could not be written'),
  );
  yield* writeBatches(
    rows.flatMap((entry) => entry.variants),
    1500,
    (batch) => query(db.insert(productVariants).values([...batch]), 'Variants could not be written'),
  );
  yield* writeBatches(
    rows.flatMap((entry) => entry.tiers),
    2500,
    (batch) => query(db.insert(priceTiers).values([...batch]), 'Price tiers could not be written'),
  );
});

/** Deletes every merchandise row of the company except its head row (seeds, demo reset). */
export const deleteScope = Effect.fn('MerchandiseStore.deleteScope')(function* deleteCompanyRows(
  db: MerchandiseDb,
  scope: StoreScope,
) {
  yield* query(db.delete(priceTiers).where(whereScope(priceTiers, scope)));
  yield* query(db.delete(productVariants).where(whereScope(productVariants, scope)));
  yield* query(db.delete(products).where(whereScope(products, scope)));
  yield* query(db.delete(stockMovements).where(whereScope(stockMovements, scope)));
  yield* query(db.delete(orders).where(whereScope(orders, scope)));
  yield* query(db.delete(categories).where(whereScope(categories, scope)));
});

/**
 * A held product this write reclassified away from reduced loses its hold in the same write: holds apply only to
 * reduced products, and this release owns its company's holds (the expand step's triggers pass its writes through).
 */
const dropReclassifiedHolds = Effect.fn('MerchandiseStore.dropReclassifiedHolds')(function* dropReclassifiedHolds(
  db: MerchandiseDb,
  scope: StoreScope,
  changedProducts: readonly Product[],
  held: HeldRates,
) {
  const dropped = changedProducts.flatMap((product) =>
    held[product.id] !== undefined && product.taxClassificationCode !== CZ_VAT_REDUCED ? [product.id] : [],
  );
  if (dropped.length === 0) {
    return;
  }
  const droppedIds = sql`array[${sql.join(
    dropped.map((id) => sql`${id}`),
    sql`, `,
  )}]::text[]`;
  yield* query(
    db
      .update(catalogHeads)
      .set({
        // The last hold dropped leaves the key absent, as Merchandise decodes it: never an empty map, never null.
        taxRates: sql`case
          when (${catalogHeads.taxRates} -> 'heldProductRates') - ${droppedIds} = '{}'::jsonb
            then ${catalogHeads.taxRates} - 'heldProductRates'
          else jsonb_set(${catalogHeads.taxRates}, '{heldProductRates}',
            (${catalogHeads.taxRates} -> 'heldProductRates') - ${droppedIds})
        end`,
      })
      .where(
        and(
          whereScope(catalogHeads, scope),
          sql`jsonb_typeof(${catalogHeads.taxRates} -> 'heldProductRates') = 'object'`,
        ),
      ),
    'The dropped holds could not be written',
  );
});

/**
 * Inserts `part` in batched statements: its categories, products (stock derived from the part's movements, so a
 * part must carry every movement of its products), movements and orders. Rows insert in the part's order.
 */
export const insertSnapshotPart = Effect.fn('MerchandiseStore.insertSnapshotPart')(function* insertSnapshotPart(
  db: MerchandiseDb,
  scope: StoreScope,
  part: MerchandiseState,
  rates: SellableVatRates,
  held: HeldRates,
) {
  const stock = foldStockMovements(part.movements, () => emptyStock);
  if (Result.isFailure(stock)) {
    return yield* new MerchandiseStoreFailure({ reason: stock.failure });
  }
  const rows = yield* query(
    Effect.gen(function* encodeSnapshotRows() {
      const categoryRows = yield* Effect.forEach(part.categories ?? [], (category) => categoryRowOf(scope, category), {
        concurrency: 1,
      });
      const movementRows = part.movements.map((movement) => movementRowOf(scope, movement));
      const orderRows = yield* Effect.forEach(part.orders, (order) => orderRowOf(scope, order), { concurrency: 1 });
      const productRows = yield* Effect.forEach(
        part.products,
        (product) => productRowsOf(scope, product, stock.success.get(product.id) ?? emptyStock, rates, held),
        { concurrency: 1 },
      );
      return { categories: categoryRows, movements: movementRows, orders: orderRows, products: productRows };
    }),
    'Snapshot does not encode',
  );
  yield* writeBatches(rows.categories, 800, (batch) =>
    query(db.insert(categories).values([...batch]), 'Categories could not be written'),
  );
  yield* insertProductRows(db, rows.products);
  yield* writeBatches(rows.movements, 2500, (batch) =>
    query(db.insert(stockMovements).values([...batch]), 'Stock movements could not be written'),
  );
  yield* writeBatches(rows.orders, 400, (batch) =>
    query(db.insert(orders).values([...batch]), 'Orders could not be written'),
  );
  // A held product written here as no longer reduced (a reset, a seed, an import) loses its stale hold as well.
  return yield* dropReclassifiedHolds(db, scope, part.products, held);
});

/**
 * Writes the company's head row after a replace: homepage selection and AI slice. The head row keeps existing and
 * its revision advances, so open editors see a conflict, never stale data. Returns the new revision.
 */
export const writeSnapshotHead = Effect.fn('MerchandiseStore.writeSnapshotHead')(function* writeSnapshotHead(
  db: MerchandiseDb,
  scope: StoreScope,
  head: Pick<MerchandiseState, 'aiChanges' | 'homepageFeaturedProductIds'>,
) {
  const slice =
    head.aiChanges === undefined ? null : yield* query(encodeSlice(head.aiChanges), 'Snapshot does not encode');
  const now = DateTime.toDateUtc(yield* DateTime.now);
  const featured = [...(head.homepageFeaturedProductIds ?? [])];
  const heads = yield* query(
    db
      .insert(catalogHeads)
      .values({ ...scope, aiChanges: slice, homepageFeaturedProductIds: featured, revision: 0, updatedAt: now })
      .onConflictDoUpdate({
        set: {
          aiChanges: slice,
          homepageFeaturedProductIds: featured,
          revision: sql`${catalogHeads.revision} + 1`,
          updatedAt: now,
        },
        target: [catalogHeads.tenantId, catalogHeads.legalEntityId],
      })
      .returning({ revision: catalogHeads.revision }),
  );
  return heads[0]?.revision ?? 0;
});

/** The stored `tax_rates` document, decoded; null before the company's first sync. */
const decodeTaxRates = (scope: StoreScope, value: (typeof catalogHeads.$inferSelect)['taxRates']) =>
  value === null
    ? Option.none<CompanyTaxRates>().pipe(Option.getOrUndefined, Effect.succeed)
    : Schema.decodeUnknownEffect(CompanyTaxRatesSchema)(value).pipe(
        Effect.tapError(storedDocumentUndecodable(scope, 'catalog_heads.tax_rates')),
        Effect.mapError((cause) => new MerchandiseStoreFailure({ cause, reason: 'Company tax rates do not decode' })),
      );

/** The rates prices are entered at: each classification's rate now, and the products held at their own rate. */
export interface StorePricing {
  readonly held: HeldRates;
  readonly rates: SellableVatRates;
}

/** The rates the company sells at now, from its last sync with Tax (none before the first sync), and its holds. */
export const currentPricingOf = Effect.fn('MerchandiseStore.currentPricingOf')(function* currentPricingOf(
  db: MerchandiseDb,
  scope: StoreScope,
) {
  const rows = yield* query(
    db.select({ taxRates: catalogHeads.taxRates }).from(catalogHeads).where(whereScope(catalogHeads, scope)).limit(1),
    'Company tax rates could not be read',
  );
  const stored = yield* decodeTaxRates(scope, rows[0]?.taxRates ?? null);
  return {
    held: heldRatesOf(stored),
    rates: sellableRatesOf(stored, yield* DateTime.now),
  } satisfies StorePricing;
});

/** Replaces the whole company's merchandise with `state` in batched inserts (seeds); returns the new revision. */
export const replaceSnapshot = Effect.fn('MerchandiseStore.replaceSnapshot')(function* replaceSnapshot(
  db: MerchandiseDb,
  scope: StoreScope,
  state: MerchandiseState,
  /** The rates new prices without a stored gross are derived at; by default the company's current rates. */
  pricingNow?: StorePricing,
) {
  const issue = categoryForestIssue(
    (state.categories ?? []).map((category) => ({ id: category.id, parentId: Option.getOrNull(category.parentId) })),
    'complete',
  );
  if (issue !== undefined) {
    return yield* new MerchandiseStoreFailure({ reason: `Invalid category forest: ${issue.kind}` });
  }
  const { held, rates } = pricingNow ?? (yield* currentPricingOf(db, scope));
  yield* deleteScope(db, scope);
  yield* insertSnapshotPart(db, scope, state, rates, held);
  return yield* writeSnapshotHead(db, scope, state);
});

// ------------------------------------------------------------------------------------------------ loading

export const productColumns = {
  document: products.document,
  grossPriceMinor: products.grossPriceMinor,
  id: products.id,
  stockOnHand: products.stockOnHand,
};
export const variantColumns = {
  document: productVariants.document,
  grossPriceMinor: productVariants.grossPriceMinor,
  position: productVariants.position,
  productId: productVariants.productId,
  stockOnHand: productVariants.stockOnHand,
  variantId: productVariants.variantId,
};
/** Every column a write of a variant gives its row. */
const wholeVariantColumns = {
  ...variantColumns,
  active: productVariants.active,
  name: productVariants.name,
  priceMinor: productVariants.priceMinor,
  sku: productVariants.sku,
  unit: productVariants.unit,
};
export const tierColumns = {
  minimumQuantity: priceTiers.minimumQuantity,
  position: priceTiers.position,
  priceExcludingVatMinor: priceTiers.priceExcludingVatMinor,
  priceMinor: priceTiers.priceMinor,
  productId: priceTiers.productId,
  variantPosition: priceTiers.variantPosition,
};

/** The products of loaded rows; a stored document that does not decode fails the read. */
export const hydrateLoadedProducts = (
  scope: StoreScope,
  rows: readonly StoredProduct[],
  variantRows: readonly StoredVariant[],
  tierRows: readonly StoredTier[],
) =>
  hydrateProducts(rows, variantRows, tierRows).pipe(
    Effect.tapError(storedDocumentUndecodable(scope, 'products.document')),
    Effect.mapError((cause) => new MerchandiseStoreFailure({ cause, reason: 'Stored product does not decode' })),
  );

/** Products matching `where` with their variants and tiers (at most `limit`), in catalog order. */
export const loadProducts = Effect.fn('MerchandiseStore.loadProducts')(function* loadProducts(
  db: MerchandiseReader,
  scope: StoreScope,
  where?: SQL,
  options: {
    readonly limit?: number;
    readonly offset?: number;
    readonly orderBy?: readonly SQL[];
    readonly variants?: boolean;
    /** Read every column of the variant rows, to tell later which of them a rewritten product may keep. */
    readonly wholeVariants?: boolean;
  } = {},
) {
  const base = db
    .select(productColumns)
    .from(products)
    .where(and(whereScope(products, scope), where))
    .orderBy(...(options.orderBy ?? [asc(products.ordinal)]));
  const rows = yield* query(
    options.limit === undefined ? base : base.limit(options.limit).offset(options.offset ?? 0),
    'Products could not be read',
  );
  if (rows.length === 0) {
    return [];
  }
  const ids = rows.map((row) => row.id);
  const variantRows =
    options.variants === false
      ? []
      : yield* query(
          db
            .select(options.wholeVariants === true ? wholeVariantColumns : variantColumns)
            .from(productVariants)
            .where(and(whereScope(productVariants, scope), inArray(productVariants.productId, ids))),
          'Variants could not be read',
        );
  const tierRows = yield* query(
    db
      .select(tierColumns)
      .from(priceTiers)
      .where(
        and(
          whereScope(priceTiers, scope),
          inArray(priceTiers.productId, ids),
          ...(options.variants === false ? [eq(priceTiers.variantPosition, -1)] : []),
        ),
      ),
    'Price tiers could not be read',
  );
  return yield* hydrateLoadedProducts(scope, rows, variantRows, tierRows);
});

export interface CatalogHead {
  readonly aiChanges: MerchandiseAiSlice | undefined;
  readonly homepageFeaturedProductIds: readonly (typeof ProductIdReferenceSchema.Type)[];
  readonly revision: number;
  readonly storefrontCatalogSettings: StorefrontCatalogSettings;
  /** The company's VAT rates as last synced from Tax; absent before the first sync. */
  readonly taxRates: CompanyTaxRates | undefined;
}

/**
 * A company whose head row was never written: no products, orders or AI changes yet. Reads answer it at revision 0;
 * the company's first write creates the row ({@link lockHeadForWrite}).
 */
export const EMPTY_CATALOG_HEAD: CatalogHead = Object.freeze({
  aiChanges: Option.getOrUndefined(Option.none<MerchandiseAiSlice>()),
  homepageFeaturedProductIds: [],
  revision: 0,
  storefrontCatalogSettings: {},
  taxRates: Option.getOrUndefined(Option.none<CompanyTaxRates>()),
});

const encodeTaxRates = Schema.encodeEffect(CompanyTaxRatesSchema);

/** Records a sync with Tax on the company's (locked) head row; the command's own write advances the revision. */
export const writeTaxRates = Effect.fn('MerchandiseStore.writeTaxRates')(function* writeTaxRates(
  db: MerchandiseDb,
  scope: StoreScope,
  value: CompanyTaxRates,
) {
  const encoded = yield* query(encodeTaxRates(value), 'Company tax rates do not encode');
  yield* query(
    db.update(catalogHeads).set({ taxRates: encoded }).where(whereScope(catalogHeads, scope)),
    'Company tax rates could not be written',
  );
});

/** The lowest stored gross of a product's real variants matching `which`, for an update of that product row. */
const lowestVariantGross = (which: SQL) =>
  sql`(select min(${productVariants.grossPriceMinor}) from ${productVariants}
    where ${productVariants.tenantId} = ${products.tenantId}
      and ${productVariants.legalEntityId} = ${products.legalEntityId}
      and ${productVariants.productId} = ${products.id}
      and ${productVariants.variantId} is not null
      and ${which})`;
const activeVariant = sql`${productVariants.active}`;
const anyVariant = sql`true`;

/** Net plus VAT in SQL, rounded exactly as `grossUnitPriceMinor` rounds it. */
const grossOfNet = (net: AnyPgColumn, rate: number) => sql<number>`${net} + (${net} * ${rate}::integer + 50) / 100`;

/**
 * Stores the first gross price of what was priced while its classification had no rate (nothing was stored then):
 * net plus VAT at the rate the classification has now. A stored gross is never touched; a product with real variants
 * takes the lowest gross of its active variants (of all of them when none is active), as its projection does.
 */
/** A product held at its stored rate until Tax first prices its company, by product id (BOOK-IT, 10 %). */

/**
 * The groups a missing gross is entered in, each with the rate it is entered at: a held product at its held rate, any
 * other product at the rate its classification sells at now (one with no usable rate is in no group). `priced` is a
 * condition on the product's own row.
 */
const pricedGroups = (rates: SellableVatRates, held: HeldRates) => {
  const heldIds = Object.keys(held);
  // A hold applies only to a reduced product (`heldRateOf`).
  const notHeldIn = (code: CzVatClassificationCode) =>
    heldIds.length === 0 || code !== CZ_VAT_REDUCED ? sql`true` : notInArray(products.id, heldIds);
  const byClassification = czVatClassificationCodes.flatMap((code) => {
    const rate = rates[code];
    return rate === undefined ? [] : [{ priced: and(eq(products.taxClassificationCode, code), notHeldIn(code)), rate }];
  });
  const byHeldRate = [...new Set(Object.values(held))].map((rate) => ({
    priced: and(
      eq(products.taxClassificationCode, CZ_VAT_REDUCED),
      inArray(
        products.id,
        heldIds.filter((id) => held[id] === rate),
      ),
    ),
    rate,
  }));
  return [...byClassification, ...byHeldRate];
};
/**
 * Whether `rows` finds a row for the candidate in hand, as a value and not as EXISTS: PostgreSQL may answer an EXISTS
 * by reading and hashing its whole table once, all variants of the company. A single value is always looked up for the
 * one candidate, by its key.
 */
const foundFor = (rows: SQL) => sql`coalesce((select true ${rows} limit 1), false)`;
/** Whether a variant's own product matches `which`. */
const productOfVariant = (which: SQL | undefined) =>
  foundFor(sql`from ${products}
    where ${products.tenantId} = ${productVariants.tenantId}
      and ${products.legalEntityId} = ${productVariants.legalEntityId}
      and ${products.id} = ${productVariants.productId}
      and ${which}`);

/** Whether `document` still carries an inline tier array (an older document); never NULL, so `not` stays exact. */
const inlineTiersIn = (document: AnyPgColumn) =>
  sql`(case when jsonb_typeof(${document} -> 'priceTiers') = 'array'
    then jsonb_array_length(${document} -> 'priceTiers') > 0 else false end)`;
const productTierRows = sql`from ${priceTiers}
    where ${priceTiers.tenantId} = ${products.tenantId}
      and ${priceTiers.legalEntityId} = ${products.legalEntityId}
      and ${priceTiers.productId} = ${products.id}
      and ${priceTiers.variantPosition} = -1`;
/**
 * Whether a price has quantity tiers (rows, or the inline array of an older document). Its missing gross is what its
 * record shows (`shownGrossOf` through {@link productRowsOf}), not its net plus VAT ({@link tieredGrossFills}).
 */
const productTiered = sql`(${foundFor(productTierRows)}
  or ${inlineTiersIn(products.document)})`;
const variantTierRows = sql`from ${priceTiers}
    where ${priceTiers.tenantId} = ${productVariants.tenantId}
      and ${priceTiers.legalEntityId} = ${productVariants.legalEntityId}
      and ${priceTiers.productId} = ${productVariants.productId}
      and ${priceTiers.variantPosition} = ${productVariants.position}`;
const variantTiered = sql`(${foundFor(variantTierRows)}
  or ${inlineTiersIn(productVariants.document)})`;

/** No gross stored for this price: neither in its column nor in its document (older documents carry it only there). */
const productGrossMissing = and(isNull(products.grossPriceMinor), sql`not (${products.document} ? 'grossPriceMinor')`);
/** A variant price stored without its gross: neither in its column nor in its document. */
const variantGrossUnstored = and(
  isNull(productVariants.grossPriceMinor),
  sql`not (${productVariants.document} ? 'grossPriceMinor')`,
  isNotNull(productVariants.priceMinor),
);
/** An untiered variant price stored without its gross: its gross is its net plus VAT. */
const variantGrossMissing = and(variantGrossUnstored, sql`not ${variantTiered}`);
/** Whether the product has real variants. */
const hasRealVariant = foundFor(sql`from ${productVariants}
    where ${productVariants.tenantId} = ${products.tenantId}
      and ${productVariants.legalEntityId} = ${products.legalEntityId}
      and ${productVariants.productId} = ${products.id}
      and ${productVariants.variantId} is not null`);
/** A product without real variants stored without its gross. */
const productWithoutVariantsGrossMissing = and(productGrossMissing, sql`not ${hasRealVariant}`);
/** An untiered product without real variants, stored without its gross: its gross is its net plus VAT. */
const plainProductGrossMissing = and(productWithoutVariantsGrossMissing, sql`not ${productTiered}`);
/** A product with real variants stored without its gross while one of its variants has one. */
const variantProductGrossMissing = and(
  productGrossMissing,
  hasRealVariant,
  sql`${lowestVariantGross(anyVariant)} is not null`,
);

/** The tiered prices stored without a gross: products without real variants, and variants. */
const tieredProductGrossMissing = (scope: StoreScope) =>
  and(whereScope(products, scope), productWithoutVariantsGrossMissing, productTiered);
const tieredVariantGrossMissing = (scope: StoreScope) =>
  and(whereScope(productVariants, scope), variantGrossUnstored, variantTiered);

interface TieredGrossFill {
  readonly gross: number;
  /** The variant's position, or none for the product's own price. */
  readonly position?: number;
  readonly productId: string;
}

/**
 * The gross every tiered price stored without one gets: exactly what its record shows, computed by the row writer every
 * write uses ({@link productRowsOf}: `shownGrossOf` at the rate the price sells at, a held one included). A price the
 * shared function leaves without one (no base below the first break) gets none and is no fill.
 */
/** The fills one product's freshly computed rows give its empty columns (its own and the listed variant slots). */
const fillsOfRows = (
  rows: { readonly row: ProductRow; readonly variants: readonly VariantRow[] },
  productId: string,
  ownMissing: boolean,
  slots: readonly { readonly position: number; readonly productId: string }[],
): TieredGrossFill[] => {
  const own = rows.row.grossPriceMinor;
  const ownFill = ownMissing && own !== null && own !== undefined ? [{ gross: own, productId }] : [];
  const variantFills = slots.flatMap((slot) => {
    const gross =
      slot.productId === productId
        ? rows.variants.find((variant) => variant.position === slot.position)?.grossPriceMinor
        : undefined;
    return gross === null || gross === undefined ? [] : [{ gross, position: slot.position, productId }];
  });
  return [...ownFill, ...variantFills];
};

const PRODUCT_GROSS_NOT_STORED = 'Product gross prices could not be stored';
const VARIANT_GROSS_NOT_STORED = 'Variant gross prices could not be stored';

const tieredGrossFills = Effect.fn('MerchandiseStore.tieredGrossFills')(function* tieredGrossFills(
  db: MerchandiseReader,
  scope: StoreScope,
  rates: SellableVatRates,
  held: HeldRates,
) {
  const [productIds, variantSlots] = yield* Effect.all(
    [
      query(
        db.select({ id: products.id }).from(products).where(tieredProductGrossMissing(scope)),
        'Tiered prices without a gross could not be read',
      ),
      query(
        db
          .select({ position: productVariants.position, productId: productVariants.productId })
          .from(productVariants)
          .where(tieredVariantGrossMissing(scope)),
        'Tiered prices without a gross could not be read',
      ),
    ],
    { concurrency: 1 },
  );
  const ids = [...new Set([...productIds.map(({ id }) => id), ...variantSlots.map(({ productId }) => productId)])];
  if (ids.length === 0) {
    return [];
  }
  const ownMissing = new Set(productIds.map(({ id }) => id));
  const loaded = yield* loadProducts(db, scope, inArray(products.id, ids), { variants: true });
  const perProduct = yield* Effect.forEach(
    loaded,
    ({ product, stock }) =>
      productRowsOf(scope, product, stock, rates, held).pipe(
        Effect.map((rows) => fillsOfRows(rows, product.id, ownMissing.has(product.id), variantSlots)),
      ),
    { concurrency: 1 },
  );
  return perProduct.flat();
});

/** Stores the tiered fills: each column gets its own gross, and only while it is still empty. */
const storeTieredGrossFills = (db: MerchandiseDb, scope: StoreScope, fills: readonly TieredGrossFill[]) =>
  Effect.forEach(
    fills,
    (fill) =>
      fill.position === undefined
        ? query(
            db
              .update(products)
              .set({ grossPriceMinor: fill.gross })
              .where(
                and(whereScope(products, scope), eq(products.id, fill.productId), isNull(products.grossPriceMinor)),
              )
              .returning({ id: products.id }),
            PRODUCT_GROSS_NOT_STORED,
          )
        : query(
            db
              .update(productVariants)
              .set({ grossPriceMinor: fill.gross })
              .where(
                and(
                  whereScope(productVariants, scope),
                  eq(productVariants.productId, fill.productId),
                  eq(productVariants.position, fill.position),
                  isNull(productVariants.grossPriceMinor),
                ),
              )
              .returning({ id: productVariants.productId }),
            VARIANT_GROSS_NOT_STORED,
          ),
    { concurrency: 1 },
  ).pipe(Effect.map((rows) => rows.reduce((total, changed) => total + changed.length, 0)));

/**
 * Whether any price that can be priced now is stored without its gross, so callers run {@link storeMissingGrossPrices}
 * only when there is something to fill. One statement answers it: every write and staff read asks, and almost always
 * nothing is missing. A tiered price needs its record to tell, so only a stored candidate loads its product.
 */
export const missingGrossPricesExist = Effect.fn('MerchandiseStore.missingGrossPricesExist')(
  function* missingGrossPricesExist(
    db: MerchandiseReader,
    scope: StoreScope,
    rates: SellableVatRates,
    held: HeldRates = {},
  ) {
    const groups = pricedGroups(rates, held).map(({ priced }) => priced);
    // No classification has a rate and nothing is held: no untiered price can be entered now.
    const priced = or(sql`false`, ...groups);
    const untiered = [
      exists(
        db
          .select({ id: products.id })
          .from(products)
          .where(
            and(
              whereScope(products, scope),
              productGrossMissing,
              priced,
              or(plainProductGrossMissing, variantProductGrossMissing),
            ),
          ),
      ),
      exists(
        db
          .select({ id: productVariants.productId })
          .from(productVariants)
          .where(and(whereScope(productVariants, scope), variantGrossMissing, productOfVariant(priced))),
      ),
    ];
    const tiered = [
      exists(db.select({ id: products.id }).from(products).where(tieredProductGrossMissing(scope))),
      exists(
        db.select({ id: productVariants.productId }).from(productVariants).where(tieredVariantGrossMissing(scope)),
      ),
    ];
    const anyTiered = or(...tiered);
    const anyUntiered = or(...untiered);
    const [found] = yield* query(
      db
        .select({
          tiered: sql<boolean>`${anyTiered}`,
          untiered: sql<boolean>`${anyUntiered}`,
        })
        .from(sql`(values (1)) as missing_gross_probe(value)`),
      'Missing gross prices could not be read',
    );
    return (
      found?.untiered === true ||
      (found?.tiered === true && (yield* tieredGrossFills(db, scope, rates, held)).length > 0)
    );
  },
);

/**
 * Stores the first gross of every price stored without one, the gross its record shows: a tiered price through
 * {@link tieredGrossFills} (none when the shared function gives it no price), an untiered one, with no gross in its
 * column nor in its document, as its net plus VAT at the rate its group enters it at (a held product at its held rate, any other at the rate
 * its classification sells at now), and a product with variants whose own gross is missing takes its variants' lowest.
 * Never touches a price that has a stored gross, however unrelated to its net. Idempotent; returns how many rows it
 * filled.
 */
export const storeMissingGrossPrices = Effect.fn('MerchandiseStore.storeMissingGrossPrices')(
  function* storeMissingGrossPrices(
    db: MerchandiseDb,
    scope: StoreScope,
    rates: SellableVatRates,
    held: HeldRates = {},
  ) {
    // Tiered prices first, so a product with variants below can take its variants' lowest gross from them.
    const tiered = yield* storeTieredGrossFills(db, scope, yield* tieredGrossFills(db, scope, rates, held));
    const filled = yield* Effect.forEach(
      pricedGroups(rates, held),
      ({ priced, rate }) =>
        Effect.all(
          [
            query(
              db
                .update(productVariants)
                .set({ grossPriceMinor: grossOfNet(productVariants.priceMinor, rate) })
                .where(and(whereScope(productVariants, scope), productOfVariant(priced), variantGrossMissing))
                .returning({ id: productVariants.productId }),
              VARIANT_GROSS_NOT_STORED,
            ),
            query(
              db
                .update(products)
                .set({ grossPriceMinor: grossOfNet(products.currentPriceMinor, rate) })
                .where(and(whereScope(products, scope), priced, plainProductGrossMissing))
                .returning({ id: products.id }),
              PRODUCT_GROSS_NOT_STORED,
            ),
            query(
              db
                .update(products)
                .set({
                  grossPriceMinor: sql`coalesce(${lowestVariantGross(activeVariant)}, ${lowestVariantGross(anyVariant)})`,
                })
                .where(and(whereScope(products, scope), priced, variantProductGrossMissing))
                .returning({ id: products.id }),
              PRODUCT_GROSS_NOT_STORED,
            ),
          ],
          { concurrency: 1 },
        ).pipe(Effect.map((rows) => rows.reduce((total, changed) => total + changed.length, 0))),
      { concurrency: 1 },
    );
    return tiered + filled.reduce((total, count) => total + count, 0);
  },
);

const HEAD_NOT_WRITTEN = 'Merchandise head could not be written';
/** Advances the (locked) head revision of a write that saves no catalog rows (synced rates, a market); returns it. */
export const advanceHeadRevision = Effect.fn('MerchandiseStore.advanceHeadRevision')(function* advanceHeadRevision(
  db: MerchandiseDb,
  scope: StoreScope,
  revision: number,
  now: DateTime.Utc,
) {
  const heads = yield* query(
    db
      .update(catalogHeads)
      .set({ revision: revision + 1, updatedAt: date(now) })
      .where(and(whereScope(catalogHeads, scope), eq(catalogHeads.revision, revision)))
      .returning({ revision: catalogHeads.revision }),
    HEAD_NOT_WRITTEN,
  );
  return heads.length === 1 ? revision + 1 : undefined;
});

/**
 * Gives the locked head row a new version and keeps its revision: something a planned import read changed, but nothing
 * any catalog answer shows.
 */
export const renewHeadVersion = (db: MerchandiseDb, scope: StoreScope) =>
  query(
    db
      .update(catalogHeads)
      .set({ revision: sql`${catalogHeads.revision}` })
      .where(whereScope(catalogHeads, scope)),
    HEAD_NOT_WRITTEN,
  );

const HEAD_NOT_READ = 'Merchandise head could not be read';

/**
 * A staff read's backfill of missing gross prices: runs {@link storeMissingGrossPrices} only when the head is still
 * at `revision` and no writer holds it (a read never waits; the next read retries), advancing the revision when it
 * filled anything. Returns the head's revision, or undefined when it did not run.
 */
export const storeMissingGrossPricesIfIdle = Effect.fn('MerchandiseStore.storeMissingGrossPricesIfIdle')(
  function* storeMissingGrossPricesIfIdle(
    db: MerchandiseDb,
    scope: StoreScope,
    revision: number,
    rates: SellableVatRates,
    held: HeldRates,
    now: DateTime.Utc,
  ) {
    const locked = yield* query(
      db
        .select({ revision: catalogHeads.revision })
        .from(catalogHeads)
        .where(and(whereScope(catalogHeads, scope), eq(catalogHeads.revision, revision)))
        .for('update', { skipLocked: true }),
      HEAD_NOT_READ,
    );
    if (locked.length !== 1) {
      return Option.getOrUndefined(Option.none<number>());
    }
    const filled = yield* storeMissingGrossPrices(db, scope, rates, held);
    if (filled === 0) {
      return revision;
    }
    return yield* advanceHeadRevision(db, scope, revision, now);
  },
);

/**
 * A read's materialisation of Tax's answer: records the rates (advancing the revision when they changed, not when Tax
 * only confirmed them again) in one statement, only when the head is still at `revision` and no writer holds it (a
 * read never waits for a writer; the next read retries). Returns the head's revision, or undefined when it did not run.
 */
export const materialiseTaxRatesIfIdle = Effect.fn('MerchandiseStore.materialiseTaxRatesIfIdle')(
  function* materialiseTaxRatesIfIdle(
    db: MerchandiseDb,
    scope: StoreScope,
    revision: number,
    value: CompanyTaxRates,
    now: DateTime.Utc,
    changed: boolean,
  ) {
    const next = changed ? revision + 1 : revision;
    // A sync that advances the revision stamps it, so a save based on the revision before it is not refused for it.
    const encoded = yield* query(
      encodeTaxRates(changed ? { ...value, revision: next } : value),
      'Company tax rates do not encode',
    );
    const idle = sql`exists (select 1 from ${catalogHeads} as idle
      where idle.tenant_id = ${scope.tenantId}::uuid and idle.legal_entity_id = ${scope.legalEntityId}::uuid
        and idle.revision = ${revision} for update skip locked)`;
    const heads = yield* query(
      db
        .update(catalogHeads)
        .set(changed ? { revision: next, taxRates: encoded, updatedAt: date(now) } : { taxRates: encoded })
        .where(and(whereScope(catalogHeads, scope), eq(catalogHeads.revision, revision), idle))
        .returning({ revision: catalogHeads.revision }),
      'Company tax rates could not be written',
    );
    return heads.length === 1 ? next : undefined;
  },
);

export const headColumns = {
  bootstrapCheckpoint: catalogHeads.bootstrapCheckpoint,
  homepageFeaturedProductIds: catalogHeads.homepageFeaturedProductIds,
  revision: catalogHeads.revision,
  storefrontCatalogSettings: catalogHeads.storefrontCatalogSettings,
  taxRates: catalogHeads.taxRates,
};
type HeadRow = Pick<
  Readonly<typeof catalogHeads.$inferSelect>,
  'aiChanges' | Exclude<keyof typeof headColumns, 'homepageFeaturedProductIds'>
> & { readonly homepageFeaturedProductIds: readonly string[] };

/** A stored head row as the domain reads it; a catalog whose initialization is not verified is no head to work on. */
export const decodeHeadRow = Effect.fn('MerchandiseStore.decodeHeadRow')(function* decodeHeadRow(
  scope: StoreScope,
  row: HeadRow,
) {
  if (
    row.bootstrapCheckpoint !== null &&
    !Schema.is(Schema.Struct({ status: Schema.Literal('VERIFIED') }))(row.bootstrapCheckpoint)
  ) {
    return yield* new MerchandiseStoreFailure({ reason: 'Catalog initialization has not been verified' });
  }
  const [aiChanges, homepageFeaturedProductIds, taxRates] = yield* Effect.all(
    [
      query(decodeAiSlice(row.aiChanges), 'AI changes do not decode'),
      query(
        Schema.decodeUnknownEffect(Schema.Array(ProductIdReferenceSchema))(row.homepageFeaturedProductIds).pipe(
          Effect.tapError(storedDocumentUndecodable(scope, 'catalog_heads.homepage_featured_product_ids')),
        ),
        'Homepage featured products do not decode',
      ),
      decodeTaxRates(scope, row.taxRates),
    ],
    { concurrency: 1 },
  );
  const storefrontCatalogSettings = yield* query(
    Schema.decodeUnknownEffect(StorefrontCatalogSettingsSchema)(row.storefrontCatalogSettings),
    'Storefront catalog settings do not decode',
  );
  return {
    aiChanges,
    homepageFeaturedProductIds,
    revision: row.revision,
    storefrontCatalogSettings,
    taxRates,
  } satisfies CatalogHead;
});

/** The company's head row; `lock` serializes writers of the company (SELECT … FOR UPDATE). */
export const loadHead = Effect.fn('MerchandiseStore.loadHead')(function* loadHead(
  db: MerchandiseReader,
  scope: StoreScope,
  options: { readonly aiChanges?: boolean; readonly history?: AgentHistoryRequest; readonly lock?: boolean } = {},
): Effect.fn.Return<CatalogHead | undefined, MerchandiseStoreFailure> {
  const history =
    options.history === undefined
      ? catalogHeads.aiChanges
      : agentHistoryPageSql(catalogHeads.aiChanges, 'merchandise', options.history);
  const base = db
    .select({
      aiChanges: options.aiChanges === true ? history : sql<null>`null`,
      ...headColumns,
    })
    .from(catalogHeads)
    .where(whereScope(catalogHeads, scope))
    .limit(1);
  const rows = yield* query(options.lock === true ? base.for('update') : base, HEAD_NOT_READ);
  const [row] = rows;
  if (row === undefined) {
    return yield* Option.none<CatalogHead>().pipe(Option.getOrUndefined, Effect.succeed);
  }
  return yield* decodeHeadRow(scope, row);
});

/** PostgreSQL's version of the company's head row: any write of the row gives it another one. */
const headRowVersion = sql<string>`${catalogHeads}.xmin::text`;

/** The head and its row version, read without a lock; absent before the company's first write. */
export const loadHeadVersion = Effect.fn('MerchandiseStore.loadHeadVersion')(function* loadHeadVersion(
  db: MerchandiseReader,
  scope: StoreScope,
) {
  const rows = yield* query(
    db
      .select({ aiChanges: sql<null>`null`, ...headColumns, rowVersion: headRowVersion })
      .from(catalogHeads)
      .where(whereScope(catalogHeads, scope))
      .limit(1),
    HEAD_NOT_READ,
  );
  const [row] = rows;
  return row === undefined
    ? Option.none()
    : Option.some({ head: yield* decodeHeadRow(scope, row), rowVersion: row.rowVersion });
});

/**
 * Locks the head until commit and tells whether it is still the row `rowVersion` names. Every write of a product, a
 * variant, a price tier, a category, a stock movement, an order or a taken source price holds this row and writes it, so
 * an unchanged head means that nothing read from them since then changed either.
 */
export const lockUnchangedHead = Effect.fn('MerchandiseStore.lockUnchangedHead')(function* lockUnchangedHead(
  db: MerchandiseDb,
  scope: StoreScope,
  rowVersion: string,
) {
  const rows = yield* query(
    db
      .select({ rowVersion: headRowVersion })
      .from(catalogHeads)
      .where(whereScope(catalogHeads, scope))
      .limit(1)
      .for('update'),
    HEAD_NOT_READ,
  );
  return rows[0]?.rowVersion === rowVersion;
});

/**
 * The head a write runs on, locked until commit. A company without a head row gets one at revision 0 inside the
 * caller's scoped transaction: under READ COMMITTED a concurrent first write blocks on the primary key, its insert
 * does nothing once the winner commits, and the re-read then locks the winner's committed row. So both writers
 * serialize on one row and the later one compares its expected revision against the winner's, never against 0.
 */
export const lockHeadForWrite = Effect.fn('MerchandiseStore.lockHeadForWrite')(function* lockHeadForWrite(
  db: MerchandiseDb,
  scope: StoreScope,
  options: { readonly aiChanges?: boolean } = {},
): Effect.fn.Return<CatalogHead, MerchandiseStoreFailure> {
  const locked = { ...options, lock: true };
  const existing = yield* loadHead(db, scope, locked);
  if (existing !== undefined) {
    return existing;
  }
  yield* query(
    db
      .insert(catalogHeads)
      .values({ ...scope, revision: EMPTY_CATALOG_HEAD.revision })
      .onConflictDoNothing({ target: [catalogHeads.tenantId, catalogHeads.legalEntityId] }),
    'Merchandise head could not be created',
  );
  const created = yield* loadHead(db, scope, locked);
  return created ?? (yield* new MerchandiseStoreFailure({ reason: 'Merchandise head could not be created' }));
});

/** What one command needs to see; everything else stays in the database. */
export interface WorkingSetRequest {
  readonly aiChanges?: boolean;
  /**
   * A category about to be deleted: also load, from the stored rows, one of its subcategories and one live (not
   * archived) product in it or below it, if any, so the command can refuse to delete a category that is not empty.
   */
  readonly categoryDependents?: string;
  /** Category rows by id, each with its ancestor chain (category path of a product move). */
  readonly categoryIds?: readonly string[];
  /** Bases of new other-language category slugs: every category holding a slug that starts with one. */
  readonly categorySlugPrefixes?: readonly string[];
  /** Load scoped category slug collisions before creation: every category answering to one of these in any language. */
  readonly categorySlugs?: readonly string[];
  readonly lastOrderNumbers?: boolean;
  /** Load every movement of the loaded products (stock checks and order ledgers). */
  readonly movements?: boolean;
  /** The orders of one storefront submission and whether it was abandoned. */
  readonly orderClientRequestId?: string;
  readonly orderIds?: readonly string[];
  /** Category edits also need the loaded product's current primary/additional ids under this locked head. */
  readonly productCategoryMemberships?: boolean;
  readonly productIds?: readonly string[];
  /** Products that could collide with a new SKU or storefront slug (case-insensitive). */
  readonly productKeys?: {
    /**
     * Bases of the slugs this write mints, told from the products stored under its ids and SKUs. No index finds a slug
     * in every language, so a write that mints none must not read every product of the company for one.
     */
    readonly mintedSlugPrefixes?: (stored: readonly Product[]) => readonly string[];
    readonly sku?: string;
    /** Every product whose own SKU or one of whose variant SKUs is one of these (case-insensitive). */
    readonly skus?: readonly string[];
    /** Bases of new slugs: every product holding a slug, in any language, that starts with one. */
    readonly slugPrefixes?: readonly string[];
    readonly slugs?: readonly string[];
  };
  /** An import that rewrites products: also read whole what it may leave of their variant and price-tier rows. */
  readonly productRows?: boolean;
  readonly sourceCatalog?: boolean;
}

export interface WorkingSet {
  readonly revision: number;
  /** The variant and tier rows of the products of an import as stored; a product without them is rewritten whole. */
  readonly rows?: ReadonlyMap<string, StoredProductRows>;
  readonly state: MerchandiseState;
  /** Stock levels of the loaded products as stored. */
  readonly stock: ReadonlyMap<string, StockLevels>;
}

const likeEscape = (value: string) => value.replaceAll(/[\\%_]/gu, (match) => `\\${match}`);

const orderLineProductIds = (order: Order) => order.lines.map((line) => line.productId);

interface AncestorState {
  readonly depth: number;
  readonly loaded: readonly CatalogCategory[];
  readonly pending: readonly string[];
  readonly seen: ReadonlySet<string>;
}
const nextAncestorState = (state: AncestorState, decoded: readonly CatalogCategory[]): AncestorState => {
  const seen = new Set([...state.seen, ...decoded.map((category) => category.id)]);
  const pending = [
    ...new Set(
      decoded.flatMap((category) =>
        Option.match(category.parentId, {
          onNone: () => [],
          onSome: (id) => (seen.has(id) ? [] : [id]),
        }),
      ),
    ),
  ];
  return { depth: state.depth + 1, loaded: [...state.loaded, ...decoded], pending, seen };
};
const loadCategoryLevel = Effect.fn('MerchandiseStore.loadCategoryLevel')(function* loadAncestorsAtDepth(
  db: MerchandiseReader,
  scope: StoreScope,
  state: AncestorState,
) {
  if (state.pending.length === 0) {
    return state;
  }
  const rows = yield* query(
    db
      .select()
      .from(categories)
      .where(and(whereScope(categories, scope), inArray(categories.id, state.pending))),
    'Categories could not be read',
  );
  const decoded = yield* query(
    Effect.forEach(rows, decodeCategoryRow, { concurrency: 1 }),
    'Stored category does not decode',
  );
  return nextAncestorState(state, decoded);
});
const loadAncestorCategories = Effect.fn('MerchandiseStore.loadAncestorCategories')(function* loadAncestors(
  db: MerchandiseReader,
  scope: StoreScope,
  ids: WorkingSetRequest['categoryIds'],
) {
  const initial: AncestorState = { depth: 0, loaded: [], pending: [...new Set(ids)], seen: new Set() };
  const result = yield* Effect.reduce(
    Array.from({ length: 32 }),
    () => initial,
    (state) => loadCategoryLevel(db, scope, state),
  );
  return result.loaded;
});

/** Former slugs (`FormerSlugsSchema`, or null) of which one is like `pattern` (a pattern or `any` of several). */
const formerSlugLike = (former: SQL | AnyPgColumn, pattern: SQL | string): SQL =>
  sql`exists (select 1 from jsonb_each(case when jsonb_typeof(${former}) = 'object' then ${former}
      else '{}'::jsonb end) former_language,
    jsonb_array_elements_text(case when jsonb_typeof(former_language.value) = 'array' then former_language.value
      else '[]'::jsonb end) former_slug
    where lower(former_slug) like ${pattern})`;

const productFormerSlugs = sql`${products.document}->'formerSlugs'`;

/**
 * A product whose slug in any language (Czech, one in `document.localized`, or a former one in
 * `document.formerSlugs`) is like one of `patterns` (lower case). Each product's document is read once, however many
 * patterns a many-row import names.
 */
const slugMatches = (patterns: readonly string[]): SQL => {
  const pattern = sql`any(array[${sql.join(
    patterns.map((text) => sql`${text}`),
    sql`, `,
  )}]::text[])`;
  return sql`(lower(${products.slug}) like ${pattern} or exists (select 1 from jsonb_each(
    case when jsonb_typeof(${products.document}->'localized') = 'object' then ${products.document}->'localized'
      else '{}'::jsonb end) localized_name
    where lower(localized_name.value->>'slug') like ${pattern})
    or ${formerSlugLike(productFormerSlugs, pattern)})`;
};

const slugPrefixPattern = (prefix: string) => `${likeEscape(prefix.toLowerCase())}%`;

const productKeyFilters = (db: MerchandiseReader, scope: StoreScope, keys: WorkingSetRequest['productKeys']): SQL[] => {
  const filters: SQL[] = [];
  if (keys?.sku !== undefined) {
    filters.push(eq(products.skuKey, skuKeyOf(keys.sku)));
  }
  if (keys?.skus !== undefined && keys.skus.length > 0) {
    const skuKeys = [...new Set(keys.skus.map(skuKeyOf))];
    filters.push(inArray(products.skuKey, skuKeys));
    const normalizedSku = sql`lower(trim(${productVariants.sku}))`;
    // Resolve matching parent IDs once into an array, so PostgreSQL can combine this with the id and SKU indexes instead
    // of reading every product. Keep both sides company scoped.
    const holders = db
      .select({ productId: productVariants.productId })
      .from(productVariants)
      .where(and(whereScope(productVariants, scope), inArray(normalizedSku, skuKeys)));
    filters.push(sql`${products.id} = any(array${holders})`);
  }
  const slugPatterns = new Set([
    ...(keys?.slugs ?? []).map((slug) => likeEscape(slug.trim().toLowerCase())),
    ...(keys?.slugPrefixes ?? []).map(slugPrefixPattern),
  ]);
  if (slugPatterns.size > 0) {
    filters.push(slugMatches([...slugPatterns]));
  }
  return filters;
};

/** A second holder is enough to report an ambiguous SKU; never choose one silently. */
export const loadNativeProductMatches = (
  db: MerchandiseReader,
  scope: StoreScope,
  lookup: { readonly productId?: string; readonly sku?: string },
) => {
  if (lookup.productId !== undefined) {
    return loadProducts(db, scope, eq(products.id, lookup.productId), { limit: 1 });
  }
  if (lookup.sku === undefined) {
    return Effect.succeed([]);
  }
  return loadProducts(db, scope, or(...productKeyFilters(db, scope, { skus: [lookup.sku] })), { limit: 2 });
};

const categoryIdsForWorkingSet = (request: WorkingSetRequest, loadedProducts: readonly Product[]) => {
  if (request.productCategoryMemberships !== true) {
    return request.categoryIds;
  }
  return [
    ...(request.categoryIds ?? []),
    ...loadedProducts.flatMap((product) => [
      ...(product.categoryId === undefined ? [] : [product.categoryId]),
      ...(product.additionalCategoryIds ?? []),
    ]),
  ];
};

const localizedCategoryNames = sql`jsonb_each(case when jsonb_typeof(${categories.localized}) = 'object'
  then ${categories.localized} else '{}'::jsonb end) localized_name`;
/** A category whose slug in any language (Czech, one in `localized`, or a former one) is `slug`. */
const categorySlugIs = (slug: string): SQL =>
  sql`(${categories.slug} = ${slug} or exists (select 1 from ${localizedCategoryNames}
    where localized_name.value->>'slug' = ${slug})
    or ${formerSlugLike(categories.formerSlugs, likeEscape(slug.toLowerCase()))})`;
/** A category whose slug in any language (former ones included) starts with `prefix`. */
const categorySlugStartsWith = (prefix: string): SQL => {
  const pattern = `${likeEscape(prefix.toLowerCase())}%`;
  return sql`(${categories.slug} like ${pattern} or exists (select 1 from ${localizedCategoryNames}
    where localized_name.value->>'slug' like ${pattern}) or ${formerSlugLike(categories.formerSlugs, pattern)})`;
};

/** The categories a working set loads: those `request` names plus any scoped holder of the slug being created. */
const workingSetCategoryIds = Effect.fn('MerchandiseStore.workingSetCategoryIds')(function* workingSetCategoryIds(
  db: MerchandiseReader,
  scope: StoreScope,
  request: WorkingSetRequest,
  loadedProducts: readonly Product[],
) {
  const named = categoryIdsForWorkingSet(request, loadedProducts);
  const matches = [
    ...(request.categorySlugs ?? []).map(categorySlugIs),
    ...(request.categorySlugPrefixes ?? []).map(categorySlugStartsWith),
  ];
  if (matches.length === 0) {
    return named;
  }
  const holders = yield* query(
    db
      .select({ id: categories.id })
      .from(categories)
      .where(and(whereScope(categories, scope), or(...matches))),
    'Category slug collisions could not be read',
  );
  return [...(named ?? []), ...holders.map((category) => category.id)];
});

const NO_DEPENDENTS = { categoryIds: [], productIds: [] } as const;

/** One stored subcategory and one live product of the category, the ones that keep it from being deleted. */
const categoryDependentsOf = Effect.fn('MerchandiseStore.categoryDependentsOf')(function* categoryDependentsOf(
  db: MerchandiseReader,
  scope: StoreScope,
  categoryId: string | undefined,
) {
  if (categoryId === undefined) {
    return NO_DEPENDENTS;
  }
  // One transaction connection: the two reads run one after the other.
  const [children, members] = yield* Effect.all(
    [
      query(
        db
          .select({ id: categories.id })
          .from(categories)
          .where(and(whereScope(categories, scope), eq(categories.parentId, categoryId)))
          .limit(1),
        'Category children could not be read',
      ),
      query(
        db
          .select({ id: products.id })
          .from(products)
          .where(
            and(
              whereScope(products, scope),
              eq(products.archived, false),
              // The stored path names the primary and every additional category with their ancestors.
              or(eq(products.categoryId, categoryId), sql`${products.categoryPathIds} @> array[${categoryId}]::text[]`),
            ),
          )
          .limit(1),
        'Category products could not be read',
      ),
    ],
    { concurrency: 1 },
  );
  return { categoryIds: children.map((row) => row.id), productIds: members.map((row) => row.id) };
});

/** The categories a working set loads, with those that keep a category from being deleted. */
const withDependentCategories = (named: readonly string[] | undefined, dependents: readonly string[]) =>
  dependents.length === 0 ? named : [...(named ?? []), ...dependents];

/** Loads the rows `request` names under the locked head row. */
/** The lines of one order as stored; none when the company has no such order. */
export const loadOrderLines = Effect.fn('MerchandiseStore.loadOrderLines')(function* loadOrderLines(
  db: MerchandiseReader,
  scope: StoreScope,
  orderId: string,
) {
  const rows = yield* query(
    db
      .select({ document: orders.document })
      .from(orders)
      .where(and(whereScope(orders, scope), eq(orders.id, orderId)))
      .limit(1),
    'Order could not be read',
  );
  const loaded = yield* query(
    Effect.forEach(rows, (row) => decodeOrder(row.document), { concurrency: 1 }),
    'Stored order does not decode',
  );
  return loaded.flatMap((order) => order.lines);
});

/** For a command naming a submission: whether the storefront settled it without an order. */
const loadAbandonedSubmission = Effect.fn('MerchandiseStore.loadAbandonedSubmission')(function* loadAbandonedSubmission(
  db: MerchandiseReader,
  scope: StoreScope,
  clientRequestId: string | undefined,
): Effect.fn.Return<Pick<MerchandiseState, 'abandonedSubmissions'>, MerchandiseStoreFailure> {
  if (clientRequestId === undefined) {
    return {};
  }
  const rows = yield* query(
    db
      .select({ clientRequestId: abandonedSubmissions.clientRequestId })
      .from(abandonedSubmissions)
      .where(and(whereScope(abandonedSubmissions, scope), eq(abandonedSubmissions.clientRequestId, clientRequestId))),
    'Abandoned submissions could not be read',
  );
  return { abandonedSubmissions: rows.map((row) => row.clientRequestId) };
});

/** The other products holding a slug this write could mint; nothing is read when it mints none. */
const loadSlugNeighbours = Effect.fn('MerchandiseStore.loadSlugNeighbours')(function* loadSlugNeighbours(
  db: MerchandiseReader,
  scope: StoreScope,
  keys: WorkingSetRequest['productKeys'],
  named: readonly HydratedProduct[],
) {
  const prefixes = keys?.mintedSlugPrefixes?.(named.map(({ product }) => product)) ?? [];
  if (prefixes.length === 0) {
    return [];
  }
  const unnamed =
    named.length === 0
      ? undefined
      : notInArray(
          products.id,
          named.map(({ product }) => product.id),
        );
  return yield* loadProducts(db, scope, and(slugMatches([...new Set(prefixes.map(slugPrefixPattern))]), unnamed));
});

const withProductRows = (
  working: WorkingSet,
  { productRows }: WorkingSetRequest,
  loaded: readonly HydratedProduct[],
): WorkingSet =>
  productRows === true
    ? { ...working, rows: new Map(loaded.map(({ product, rows }) => [product.id, rows] as const)) }
    : working;

const decodeOrderNumberFloors = Schema.decodeUnknownEffect(Schema.Record(Schema.String, Schema.Int));

/** The highest number of every year's order series this company used: stored here, or recorded as a floor. */
const highestOrderNumbers = Effect.fn('MerchandiseStore.highestOrderNumbers')(function* highestOrderNumbers(
  db: MerchandiseReader,
  scope: StoreScope,
) {
  const series = sql`substring(${orders.number} from '^OBJ-[0-9]{4}-')`.mapWith(orders.number);
  const highest = sql`max(substring(${orders.number} from '[0-9]+$')::numeric)`.mapWith(orders.number);
  const [stored, [head]] = yield* Effect.all(
    [
      query(
        db
          .select({ highest, series })
          .from(orders)
          .where(and(whereScope(orders, scope), sql`${orders.number} ~ '^OBJ-[0-9]{4}-[0-9]+$'`))
          .groupBy(series),
      ),
      query(
        db.select({ floors: catalogHeads.orderNumberFloors }).from(catalogHeads).where(whereScope(catalogHeads, scope)),
      ),
    ],
    { concurrency: 1 },
  );
  const floors = yield* query(decodeOrderNumberFloors(head?.floors ?? {}), 'Order number floors do not decode');
  return [
    ...stored.map((row) => `${row.series}${row.highest}`),
    ...Object.entries(floors).map(([prefix, floor]) => `${prefix}${String(floor)}`),
  ];
});

export const loadWorkingSet = Effect.fn('MerchandiseStore.loadWorkingSet')(function* loadWorkingSet(
  db: MerchandiseReader,
  scope: StoreScope,
  head: CatalogHead,
  request: WorkingSetRequest,
) {
  const orderFilters = [
    ...(request.orderIds !== undefined && request.orderIds.length > 0
      ? [inArray(orders.id, [...request.orderIds])]
      : []),
    ...(request.orderClientRequestId === undefined ? [] : [eq(orders.clientRequestId, request.orderClientRequestId)]),
  ];
  const orderRows =
    orderFilters.length === 0
      ? []
      : yield* query(
          db
            .select({ document: orders.document })
            .from(orders)
            .where(and(whereScope(orders, scope), or(...orderFilters)))
            .orderBy(asc(orders.ordinal)),
          'Orders could not be read',
        );
  const loadedOrders = yield* query(
    Effect.forEach(orderRows, (row) => decodeOrder(row.document), { concurrency: 1 }),
    'Stored order does not decode',
  );
  // Movements an order wrote may name products its current lines no longer list.
  const referencedProductIds =
    request.movements === true && loadedOrders.length > 0
      ? (yield* query(
          db
            .select({ productId: stockMovements.productId })
            .from(stockMovements)
            .where(
              and(
                whereScope(stockMovements, scope),
                inArray(
                  stockMovements.reference,
                  loadedOrders.map((order) => order.number),
                ),
              ),
            )
            .groupBy(stockMovements.productId),
        )).map((row) => row.productId)
      : [];
  const dependents = yield* categoryDependentsOf(db, scope, request.categoryDependents);
  const productIds = [
    ...new Set([
      ...(request.productIds ?? []),
      ...loadedOrders.flatMap(orderLineProductIds),
      ...referencedProductIds,
      ...dependents.productIds,
    ]),
  ];
  const keyFilters = productKeyFilters(db, scope, request.productKeys);
  const productFilters = [...(productIds.length === 0 ? [] : [inArray(products.id, productIds)]), ...keyFilters];
  const named =
    productFilters.length === 0
      ? []
      : yield* loadProducts(db, scope, or(...productFilters), { wholeVariants: request.productRows === true });
  const loaded = [...named, ...(yield* loadSlugNeighbours(db, scope, request.productKeys, named))];
  const movementRows =
    request.movements === true && loaded.length > 0
      ? yield* query(
          db
            .select()
            .from(stockMovements)
            .where(
              and(
                whereScope(stockMovements, scope),
                inArray(
                  stockMovements.productId,
                  loaded.map((entry) => entry.product.id),
                ),
              ),
            )
            .orderBy(asc(stockMovements.ordinal)),
          'Stock movements could not be read',
        )
      : [];
  const namedCategoryIds = yield* workingSetCategoryIds(
    db,
    scope,
    request,
    loaded.map(({ product }) => product),
  );
  const categoryIds = withDependentCategories(namedCategoryIds, dependents.categoryIds);
  const [movements, loadedCategories] = yield* Effect.all(
    [
      query(Effect.forEach(movementRows, decodeMovementRow, { concurrency: 1 }), 'Stored movement does not decode'),
      loadAncestorCategories(db, scope, categoryIds),
    ],
    { concurrency: 1 },
  );
  const lastOrderNumbers = request.lastOrderNumbers === true ? yield* highestOrderNumbers(db, scope) : undefined;
  const sourceCatalog =
    request.sourceCatalog === true
      ? (yield* query(
          db
            .select({ id: products.id })
            .from(products)
            .where(and(whereScope(products, scope), sql`${products.sourceGroupId} is not null`))
            .limit(1),
        )).length > 0
      : undefined;
  let state: MerchandiseState = {
    movements,
    orders: loadedOrders,
    products: loaded.map((entry) => entry.product),
    storefrontCatalogSettings: head.storefrontCatalogSettings,
  };
  if (categoryIds !== undefined) {
    state = { ...state, categories: loadedCategories };
  }
  if (request.aiChanges === true && head.aiChanges !== undefined) {
    state = { ...state, aiChanges: head.aiChanges };
  }
  if (lastOrderNumbers !== undefined) {
    state = { ...state, lastOrderNumbers };
  }
  if (sourceCatalog !== undefined) {
    state = { ...state, sourceCatalog };
  }
  state = { ...state, ...(yield* loadAbandonedSubmission(db, scope, request.orderClientRequestId)) };
  const working: WorkingSet = {
    revision: head.revision,
    state,
    stock: new Map(loaded.map((entry) => [entry.product.id, entry.stock] as const)),
  };
  return withProductRows(working, request, loaded);
});

// ------------------------------------------------------------------------------------------------ persisting

const changedEntities = <T extends { readonly id: string }>(before: readonly T[], after: readonly T[]) => {
  const previous = new Map(before.map((entity) => [entity.id, entity] as const));
  return after.filter((entity) => previous.get(entity.id) !== entity);
};

/**
 * Whether an import changed nothing of a stored product but the stock its source states. Its other fields, variants and
 * price tiers then stay as they are stored. A variant without a stored row has none to keep its stock in: its product is
 * rewritten whole, which gives it one.
 */
const onlySourceStockChanged = (before: Product | undefined, after: Product, stored: StockLevels | undefined) => {
  if (before === undefined || stored === undefined || after.symmyStock === undefined) {
    return false;
  }
  const { symmyStock: stockBefore, updatedAt: _before, ...restBefore } = before;
  const { symmyStock: stockAfter, updatedAt: _after, ...restAfter } = after;
  return (
    stockBefore !== stockAfter &&
    Equal.equals(restBefore, restAfter) &&
    (after.variants ?? []).every(({ id }) => id === undefined || stored.variants.has(id))
  );
};

/** A rewritten product takes every column of its new row; its key, place and generated text stay the database's. */
const {
  id: _productId,
  legalEntityId: _productEntity,
  ordinal: _productOrdinal,
  storefrontText: _productText,
  tenantId: _productTenant,
  ...rewrittenProductColumns
} = getColumns(products);
const rewrittenProductSet = Object.fromEntries(
  Object.entries(rewrittenProductColumns).map(([field, column]) => [
    field,
    sql`excluded.${sql.identifier(column.name)}`,
  ]),
);

const upsertSet = <Row extends OrderRow | CategoryRow>(row: Row) => {
  const { id: _id, legalEntityId: _entity, ordinal: _ordinal, tenantId: _tenant, ...set } = row;
  return set;
};

const stockChangesOf = Effect.fn('MerchandiseStore.stockChangesOf')(function* stockChangesOf(
  working: WorkingSet,
  after: MerchandiseState,
  /** The change up to an earlier step of the same command: a product no later step touched is judged as it was there. */
  earlier?: { readonly changes: { readonly restocked: ReadonlySet<string> }; readonly state: MerchandiseState },
) {
  const before = working.state;
  const knownMovements = new Set(before.movements.map((movement) => movement.id));
  const newMovements = after.movements.filter((movement) => !knownMovements.has(movement.id));
  const folded = foldStockMovements(newMovements, (productId) => working.stock.get(productId));
  if (Result.isFailure(folded)) {
    return yield* new MerchandiseLifecycleConflict({ code: 'merchandise_lifecycle_conflict', reason: folded.failure });
  }
  const stock = folded.success;
  const unknownStock = [...stock.keys()].find(
    (productId) => !after.products.some((product) => product.id === productId),
  );
  if (unknownStock !== undefined) {
    return yield* new MerchandiseStoreFailure({ reason: `Stock movement for an unloaded product ${unknownStock}` });
  }
  const stockAfter = (productId: string): StockLevels =>
    stock.get(productId) ?? working.stock.get(productId) ?? emptyStock;
  const changedProducts = changedEntities(before.products, after.products);
  const changedIds = new Set(changedProducts.map((product) => product.id));
  const storedProducts = new Map(before.products.map((product) => [product.id, product] as const));
  const judged = new Map(earlier?.state.products.map((product) => [product.id, product] as const));
  /** The products an import only restocked: their stock is written into the rows they have. */
  const restocked = new Set<string>(
    changedProducts.flatMap((product) => {
      const only =
        earlier !== undefined && judged.get(product.id) === product
          ? earlier.changes.restocked.has(product.id)
          : onlySourceStockChanged(storedProducts.get(product.id), product, working.stock.get(product.id));
      return only ? [product.id] : [];
    }),
  );
  const stockOnly = after.products.filter((product) => !changedIds.has(product.id) && stock.has(product.id));
  return { changedProducts, newMovements, restocked, stock, stockAfter, stockOnly };
});
type StockChanges = Effect.Success<ReturnType<typeof stockChangesOf>>;
type RestockedRows = Effect.Success<ReturnType<typeof restockedRowsOf>>;
/** The rows of a product written anew, and which of them are stored like that already. */
type RewrittenRows = ProductRows & { readonly kept: Readonly<Record<'tiers' | 'variants', boolean>> };

const pricedByQuantity = (product: Product) =>
  hasTiers(product) || (product.variants ?? []).some((variant) => hasTiers(variant));

const sameTier = (stored: StoredTier, next: TierRow) =>
  stored.variantPosition === next.variantPosition &&
  stored.position === next.position &&
  Equal.equals(tierValue(stored), tierValue(next));

/** Whether a stored variant row has in every column what a write would give it; one not read whole never has. */
const sameVariant = (stored: StoredVariant, next: VariantRow) =>
  stored.active === next.active &&
  stored.grossPriceMinor === next.grossPriceMinor &&
  stored.name === next.name &&
  stored.position === next.position &&
  stored.priceMinor === next.priceMinor &&
  stored.sku === next.sku &&
  stored.stockOnHand === next.stockOnHand &&
  stored.unit === next.unit &&
  stored.variantId === next.variantId &&
  Equal.equals(stored.document, next.document);

/**
 * Which rows of a rewritten product already are what it would write, so that they stay: all its variants, all its price
 * tiers. The search text of a variant row is generated from that row's own document, so it is right while the row
 * stays. What a search reads of the product, its variants' names included, is in the product row, always written anew.
 */
const keptRowsOf = (stored: StoredProductRows | undefined, next: Pick<ProductRows, 'tiers' | 'variants'>) => {
  if (stored === undefined) {
    return { tiers: false, variants: false };
  }
  const variantAt = new Map(stored.variants.map((variant) => [variant.position, variant] as const));
  const tierAt = new Map(stored.tiers.map((tier) => [`${tier.variantPosition}|${tier.position}`, tier] as const));
  return {
    tiers:
      stored.tiers.length === next.tiers.length &&
      next.tiers.every((tier) => {
        const held = tierAt.get(`${tier.variantPosition}|${tier.position}`);
        return held !== undefined && sameTier(held, tier);
      }),
    variants:
      stored.variants.length === next.variants.length &&
      next.variants.every((variant) => {
        const held = variantAt.get(variant.position);
        return held !== undefined && sameVariant(held, variant);
      }),
  };
};

const persistRewrittenProducts = Effect.fn('MerchandiseStore.persistRewrittenProducts')(
  function* persistProductDocuments(
    db: MerchandiseDb,
    scope: StoreScope,
    rewritten: readonly RewrittenRows[],
    stored: readonly Product[],
  ) {
    if (rewritten.length === 0) {
      return yield* Effect.void;
    }
    // Only a stored product has rows to replace: tiers only when priced by quantity, variants only when it has some.
    const storedById = new Map<string, Product>(stored.map((product) => [product.id, product]));
    const replaced = rewritten.flatMap(({ kept, row, tiers }) => {
      const product = storedById.get(row.id);
      return product === undefined
        ? []
        : [
            {
              id: row.id,
              tiered: !kept.tiers && (tiers.length > 0 || pricedByQuantity(product)),
              varied: !kept.variants && (product.variants?.length ?? 0) > 0,
            },
          ];
    });
    const tieredIds = replaced.flatMap(({ id, tiered }) => (tiered ? [id] : []));
    if (tieredIds.length > 0) {
      yield* query(
        db.delete(priceTiers).where(and(whereScope(priceTiers, scope), inArray(priceTiers.productId, tieredIds))),
      );
    }
    const variedIds = replaced.flatMap(({ id, varied }) => (varied ? [id] : []));
    if (variedIds.length > 0) {
      yield* query(
        db
          .delete(productVariants)
          .where(and(whereScope(productVariants, scope), inArray(productVariants.productId, variedIds))),
      );
    }
    yield* writeBatches(
      rewritten.map((entry) => entry.row),
      400,
      (batch) =>
        query(
          db
            .insert(products)
            .values([...batch])
            .onConflictDoUpdate({
              set: rewrittenProductSet,
              target: [products.tenantId, products.legalEntityId, products.id],
            }),
          'Product could not be written',
        ),
    );
    yield* writeBatches(
      rewritten.flatMap((entry) => (entry.kept.variants ? [] : entry.variants)),
      1500,
      (batch) => query(db.insert(productVariants).values([...batch]), 'Variants could not be written'),
    );
    return yield* writeBatches(
      rewritten.flatMap((entry) => (entry.kept.tiers ? [] : entry.tiers)),
      2500,
      (batch) => query(db.insert(priceTiers).values([...batch]), 'Price tiers could not be written'),
    );
  },
);

/** The product rows of an import that only restocked them: their stock columns and the stock their document states. */
const persistRestockedProducts = Effect.fn('MerchandiseStore.persistRestockedProducts')(function* persistRestocked(
  db: MerchandiseDb,
  scope: StoreScope,
  restocked: readonly RestockedRows[],
) {
  yield* writeBatches(restocked, 1000, (batch) => {
    const rows = sql.join(
      batch.map(
        ({ row, stockDocument }) => sql`(${row.id}::text, ${row.availability}::text, ${row.grossPriceMinor}::bigint,
          ${row.lowStock}::boolean, ${row.stockOnHand}::double precision, ${row.stockValueMinor}::bigint,
          ${sql.param(row.updatedAt, products.updatedAt)}::timestamptz, ${sql.param(stockDocument, products.document)}::jsonb)`,
      ),
      sql`, `,
    );
    return query(
      db
        .update(products)
        .set({
          availability: sql`next.availability`,
          document: sql`${products.document} || next.document`,
          grossPriceMinor: sql`next.gross_price_minor`,
          lowStock: sql`next.low_stock`,
          stockOnHand: sql`next.stock_on_hand`,
          stockValueMinor: sql`next.stock_value_minor`,
          updatedAt: sql`next.updated_at`,
        })
        .from(
          sql`(values ${rows}) as next(id, availability, gross_price_minor, low_stock, stock_on_hand, stock_value_minor,
            updated_at, document)`,
        )
        .where(and(whereScope(products, scope), sql`${products.id} = next.id`)),
      'Product stock could not be written',
    );
  });
});

const persistStockUpdates = Effect.fn('MerchandiseStore.persistStockUpdates')(function* persistStockColumns(
  db: MerchandiseDb,
  scope: StoreScope,
  { restocked, stock: changes, stockAfter, stockOnly }: StockChanges,
  rates: SellableVatRates,
  held: HeldRates,
) {
  const productRows = yield* attempt('Stock projection failed', () =>
    stockOnly.map((product) => {
      const next = derivedColumns(product, stockAfter(product.id), rates, held);
      return sql`(${product.id}::text, ${next.availability}::text, ${next.grossPriceMinor}::bigint,
        ${next.lowStock}::boolean, ${next.stockOnHand}::double precision, ${next.stockValueMinor}::bigint)`;
    }),
  );
  const variantRows = [...stockOnly.map(({ id }): string => id), ...restocked].flatMap((productId) =>
    [...(changes.get(productId)?.touchedVariants ?? [])].map(
      (variantId) =>
        sql`(${productId}::text, ${variantId}::text,
          ${stockAfter(productId).variants.get(variantId) ?? 0}::double precision)`,
    ),
  );
  yield* writeBatches(productRows, 1000, (batch) => {
    const rows = sql.join([...batch], sql`, `);
    return query(
      db
        .update(products)
        .set({
          availability: sql`next.availability`,
          grossPriceMinor: sql`next.gross_price_minor`,
          lowStock: sql`next.low_stock`,
          stockOnHand: sql`next.stock_on_hand`,
          stockValueMinor: sql`next.stock_value_minor`,
        })
        .from(
          sql`(values ${rows})
            as next(id, availability, gross_price_minor, low_stock, stock_on_hand, stock_value_minor)`,
        )
        .where(and(whereScope(products, scope), sql`${products.id} = next.id`)),
      'Product stock could not be written',
    );
  });
  yield* writeBatches(variantRows, 1000, (batch) => {
    const rows = sql.join([...batch], sql`, `);
    return query(
      db
        .update(productVariants)
        .set({ stockOnHand: sql`next.stock_on_hand` })
        .from(sql`(values ${rows}) as next(product_id, variant_id, stock_on_hand)`)
        .where(
          and(
            whereScope(productVariants, scope),
            sql`${productVariants.productId} = next.product_id`,
            sql`${productVariants.variantId} = next.variant_id`,
          ),
        ),
      'Variant stock could not be written',
    );
  });
});

const CATEGORY_WRITE_FAILED = 'Category could not be written';
const CategoryIdListSchema = Schema.Array(Schema.String);
const decodeCategoryIdList = Schema.decodeUnknownOption(CategoryIdListSchema);

/** The parent's hasChildren follows the children it has left in the stored tree. */
const refreshHasChildren = Effect.fn('MerchandiseStore.refreshHasChildren')(function* refreshHasChildren(
  db: MerchandiseDb,
  scope: StoreScope,
  parentId: string,
) {
  const children = yield* query(
    db
      .select({ id: categories.id })
      .from(categories)
      .where(and(whereScope(categories, scope), eq(categories.parentId, parentId)))
      .limit(1),
    'Category children could not be read',
  );
  yield* query(
    db
      .update(categories)
      .set({ hasChildren: children.length > 0 })
      .where(and(whereScope(categories, scope), eq(categories.id, parentId))),
    CATEGORY_WRITE_FAILED,
  );
});

/**
 * After a category moved under another parent: the old parent's hasChildren follows its remaining children, and every
 * product whose stored category path names the moved category gets its path recomputed from the stored tree.
 */
const repathMovedCategory = Effect.fn('MerchandiseStore.repathMovedCategory')(function* repathMovedCategory(
  db: MerchandiseDb,
  scope: StoreScope,
  movedId: string,
  previousParentId: string | null,
) {
  if (previousParentId !== null) {
    yield* refreshHasChildren(db, scope, previousParentId);
  }
  const treeRows = yield* query(
    db
      .select({ id: categories.id, parentId: categories.parentId })
      .from(categories)
      .where(whereScope(categories, scope)),
    'Categories could not be read',
  );
  const parentOf = new Map(treeRows.map((row) => [row.id, row.parentId] as const));
  const affected = yield* query(
    db
      .select({
        additional: sql<unknown>`${products.document}->'additionalCategoryIds'`,
        categoryId: products.categoryId,
        id: products.id,
      })
      .from(products)
      .where(and(whereScope(products, scope), sql`${products.categoryPathIds} @> array[${movedId}]::text[]`)),
    'Category products could not be read',
  );
  const groups = new Map<string, { readonly ids: string[]; readonly path: readonly string[] }>();
  for (const row of affected) {
    if (row.categoryId === null) {
      continue;
    }
    const additional = Option.getOrElse(decodeCategoryIdList(row.additional), () => [])
      .filter((id) => id !== row.categoryId)
      .toSorted();
    const path: string[] = [];
    for (const start of [row.categoryId, ...new Set(additional)]) {
      let next: string | null | undefined = start;
      while (next !== null && next !== undefined && !path.includes(next)) {
        path.push(next);
        next = parentOf.get(next);
      }
    }
    const key = path.join('\u0000');
    const group = groups.get(key) ?? { ids: [], path };
    group.ids.push(row.id);
    groups.set(key, group);
  }
  yield* Effect.forEach(
    [...groups.values()],
    (group) =>
      query(
        db
          .update(products)
          .set({
            categoryPathIds: [...group.path],
            document: sql`jsonb_set(${products.document}, '{categoryPathIds}', to_jsonb(array[${sql.join(
              group.path.map((id) => sql`${id}`),
              sql`, `,
            )}]::text[]))`,
          })
          .where(and(whereScope(products, scope), inArray(products.id, group.ids))),
        'Category products could not be moved',
      ),
    { concurrency: 1, discard: true },
  );
});

const persistCategories = Effect.fn('MerchandiseStore.persistCategories')(function* persistCategoryDocuments(
  db: MerchandiseDb,
  scope: StoreScope,
  before: MerchandiseState,
  after: MerchandiseState,
  now: DateTime.Utc,
) {
  const previousCategories = new Map((before.categories ?? []).map((category) => [category.id, category] as const));
  yield* Effect.forEach(
    changedEntities(before.categories ?? [], after.categories ?? []),
    Effect.fn('MerchandiseStore.persistCategory')(function* persistCategory(category: CatalogCategory) {
      const row = yield* query(categoryRowOf(scope, category), 'Category does not encode');
      const previous = previousCategories.get(category.id);
      if (previous === undefined) {
        // A category the company just added (CreateCategory): the tree may grow after it has products.
        yield* query(db.insert(categories).values(row), CATEGORY_WRITE_FAILED);
        return;
      }
      yield* query(
        db
          .update(categories)
          .set(upsertSet(row))
          .where(and(whereScope(categories, scope), eq(categories.id, category.id))),
        CATEGORY_WRITE_FAILED,
      );
      const previousParentId = Option.getOrNull(previous.parentId);
      if (previousParentId !== Option.getOrNull(category.parentId)) {
        yield* repathMovedCategory(db, scope, category.id, previousParentId);
      }
      const renamed = previous.name !== category.name;
      if (renamed) {
        // Products of the category carry its name; one statement renames all of them, loaded or not.
        const name = category.name.slice(0, 120);
        const at = DateTime.formatIso(now);
        yield* query(
          db
            .update(products)
            .set({
              category: name,
              document: sql`jsonb_set(jsonb_set(${products.document}, '{category}', to_jsonb(${name}::text)), '{updatedAt}', to_jsonb(${at}::text))`,
              updatedAt: date(now),
            })
            .where(and(whereScope(products, scope), eq(products.categoryId, category.id))),
          'Category products could not be renamed',
        );
      }
    }),
    { concurrency: 1, discard: true },
  );
  // A category the command removed from its working set (DeleteCategory): its row goes, its parent's flag follows.
  const remaining = new Set((after.categories ?? []).map((category) => category.id));
  const removed =
    after.categories === undefined ? [] : [...previousCategories.values()].filter(({ id }) => !remaining.has(id));
  yield* Effect.forEach(
    removed,
    Effect.fn('MerchandiseStore.deleteCategory')(function* deleteCategoryRow(category: CatalogCategory) {
      yield* query(
        db.delete(categories).where(and(whereScope(categories, scope), eq(categories.id, category.id))),
        CATEGORY_WRITE_FAILED,
      );
      const parentId = Option.getOrNull(category.parentId);
      if (parentId !== null) {
        yield* refreshHasChildren(db, scope, parentId);
      }
    }),
    { concurrency: 1, discard: true },
  );
});

// True once this process saw the marker name its own release (a process serves one release).
const taxClassificationLiveSeen = Ref.makeUnsafe(false);

/**
 * Records that this release serves (`tax_classification_live`): its composition revision, on its first catalogue write.
 * Every write reaches here only inside a transaction the composition fence admitted, so the active composition the
 * database function reads is this release's own. The contract step of the VAT classification refuses to run unless the
 * recorded revision is the one serving then: the release being replaced must be one that no longer reads `vatRate`.
 */
const recordTaxClassificationLive = Effect.fn('MerchandiseStore.recordTaxClassificationLive')(
  function* recordTaxClassificationLive(db: MerchandiseDb, scope: StoreScope) {
    if (yield* Ref.get(taxClassificationLiveSeen)) {
      return;
    }
    // Once, on the company's head the write holds locked (the scoped executor runs no free-standing statement).
    const [recorded] = yield* query(
      db
        .select({ outcome: sql<string>`demo_merchandise.record_tax_classification_live()` })
        .from(catalogHeads)
        .where(whereScope(catalogHeads, scope))
        .limit(1),
      'The serving release could not be recorded',
    );
    if (recorded?.outcome === 'current') {
      yield* Ref.set(taxClassificationLiveSeen, true);
    } else if (recorded?.outcome === 'unrecorded') {
      yield* Effect.logWarning('The serving release could not be recorded; the next catalogue write tries again');
    }
  },
);

/**
 * Records the storefront submissions a command settled without an order. They are no catalog data: writing them alone
 * leaves the catalog revision (and every answer cached on it) as it is.
 */
export const persistAbandonedSubmissions = Effect.fn('MerchandiseStore.persistAbandonedSubmissions')(
  function* persistAbandonedSubmissions(
    db: MerchandiseDb,
    scope: StoreScope,
    before: MerchandiseState,
    after: MerchandiseState,
    now: DateTime.Utc,
  ) {
    const known = new Set(before.abandonedSubmissions);
    const abandoned = (after.abandonedSubmissions ?? []).filter((id) => !known.has(id));
    if (abandoned.length > 0) {
      yield* query(
        db
          .insert(abandonedSubmissions)
          .values(abandoned.map((clientRequestId) => ({ ...scope, abandonedAt: date(now), clientRequestId }))),
        'Abandoned submission could not be written',
      );
    }
  },
);

/** Whether a command changed nothing but the abandoned submissions (no catalog write, no new revision). */
export const onlyAbandonedChanged = (before: MerchandiseState, after: MerchandiseState): boolean => {
  if (before.abandonedSubmissions === after.abandonedSubmissions) {
    return false;
  }
  const { abandonedSubmissions: _before, ...restBefore } = before;
  const { abandonedSubmissions: _after, ...restAfter } = after;
  const previous = new Map(Object.entries(restBefore));
  const next = Object.entries(restAfter);
  return next.length === previous.size && next.every(([field, value]) => previous.get(field) === value);
};

/** The rows of the changed products a step touched: only the stock of a restocked one, every other one anew. */
const encodeProducts = Effect.fn('MerchandiseStore.encodeProducts')(function* encodeProducts(
  scope: StoreScope,
  working: WorkingSet,
  { changedProducts, restocked, stockAfter }: StockChanges,
  rates: SellableVatRates,
  held: HeldRates,
  touched?: ReadonlySet<string>,
) {
  const step = touched === undefined ? changedProducts : changedProducts.filter(({ id }) => touched.has(id));
  const rewrittenRows = Effect.fnUntraced(function* rewrittenRows(product: Product) {
    const rows = yield* productRowsOf(scope, product, stockAfter(product.id), rates, held);
    const kept = keptRowsOf(working.rows?.get(product.id), rows);
    return { ...rows, kept } satisfies RewrittenRows;
  });
  return yield* query(
    Effect.all(
      {
        restockedRows: Effect.forEach(
          step.filter(({ id }) => restocked.has(id)),
          (product) => restockedRowsOf(product, stockAfter(product.id), rates, held),
          { concurrency: 1 },
        ),
        rewritten: Effect.forEach(
          step.filter(({ id }) => !restocked.has(id)),
          rewrittenRows,
          { concurrency: 1 },
        ),
      },
      { concurrency: 1 },
    ),
    'Changed products do not encode',
  );
});

/** The rows of a command's change, encoded: everything `persistChange` can work out without the database. */
export const encodeChange = Effect.fn('MerchandiseStore.encodeChange')(function* encodeChange(
  scope: StoreScope,
  working: WorkingSet,
  after: MerchandiseState,
  rates: SellableVatRates,
  held: HeldRates,
) {
  const changes = yield* stockChangesOf(working, after);
  const encoded = yield* encodeProducts(scope, working, changes, rates, held);
  return { changes, movementRows: changes.newMovements.map((movement) => movementRowOf(scope, movement)), ...encoded };
});
export type EncodedChange = Effect.Success<ReturnType<typeof encodeChange>>;

/**
 * {@link encodeChange} for one more step of a change whose earlier steps are encoded: only the products this step
 * touched are encoded. Rows keep the order of the steps that touched them last, never that of the stored products: a
 * SKU is unique row by row, so the product that gave one up is written before the product that took it.
 */
export const encodeNextChange = Effect.fn('MerchandiseStore.encodeNextChange')(function* encodeNextChange(
  scope: StoreScope,
  working: WorkingSet,
  previous: { readonly encoded?: EncodedChange; readonly state: MerchandiseState },
  after: MerchandiseState,
  rates: SellableVatRates,
  held: HeldRates,
) {
  const known = previous.encoded;
  const changes = yield* stockChangesOf(
    working,
    after,
    known === undefined ? undefined : { changes: known.changes, state: previous.state },
  );
  const addedMovements = changes.newMovements.slice(known?.movementRows.length ?? 0);
  const touched = new Set<string>([
    ...changedEntities(previous.state.products, after.products).map(({ id }) => id),
    ...addedMovements.map(({ productId }) => productId),
  ]);
  const added = yield* encodeProducts(scope, working, changes, rates, held, touched);
  const untouched = ({ row }: RestockedRows | RewrittenRows) => !touched.has(row.id);
  return {
    changes,
    movementRows: [...(known?.movementRows ?? []), ...addedMovements.map((movement) => movementRowOf(scope, movement))],
    restockedRows: [...(known?.restockedRows ?? []).filter(untouched), ...added.restockedRows],
    rewritten: [...(known?.rewritten ?? []).filter(untouched), ...added.rewritten],
  } satisfies EncodedChange;
});

/**
 * Writes exactly what changed between the working set and the command's result: new movements, rewritten
 * products (row + variants + tiers) or only their stock columns, changed orders and categories, the AI slice, and
 * the head revision (by `advance`, the changed rows of an import, else by one). Reducers keep unchanged entities by
 * reference, so reference inequality marks a change.
 */
export const persistChange = Effect.fn('MerchandiseStore.persistChange')(function* persistChange(
  db: MerchandiseDb,
  scope: StoreScope,
  working: WorkingSet,
  after: MerchandiseState,
  now: DateTime.Utc,
  rates: SellableVatRates,
  held: HeldRates,
  advance?: number,
  /** The rows of this very change, when they were encoded before the company lock. */
  encoded?: EncodedChange,
) {
  const before = working.state;
  if (onlyAbandonedChanged(before, after)) {
    // Settled submissions are no catalog change: the head revision stays.
    yield* persistAbandonedSubmissions(db, scope, before, after, now);
    return working.revision;
  }
  const { changes, movementRows, restockedRows, rewritten } =
    encoded ?? (yield* encodeChange(scope, working, after, rates, held));
  const { changedProducts } = changes;
  yield* writeBatches(movementRows, 2500, (batch) =>
    query(db.insert(stockMovements).values([...batch]), 'Stock movements could not be written'),
  );
  yield* persistRewrittenProducts(db, scope, rewritten, before.products);
  yield* persistRestockedProducts(db, scope, restockedRows);
  yield* persistStockUpdates(db, scope, changes, rates, held);
  const changedOrders = yield* query(
    Effect.forEach(changedEntities(before.orders, after.orders), (order) => orderRowOf(scope, order), {
      concurrency: 1,
    }),
    'Changed orders do not encode',
  );
  yield* Effect.forEach(
    changedOrders,
    (row) =>
      query(
        db
          .insert(orders)
          .values(row)
          .onConflictDoUpdate({ set: upsertSet(row), target: [orders.tenantId, orders.legalEntityId, orders.id] }),
        'Order could not be written',
      ),
    { concurrency: 1, discard: true },
  );
  yield* persistAbandonedSubmissions(db, scope, before, after, now);
  yield* persistCategories(db, scope, before, after, now);
  const sliceChanged = after.aiChanges !== before.aiChanges;
  const slice =
    sliceChanged && after.aiChanges !== undefined
      ? yield* query(encodeSlice(after.aiChanges), 'AI changes do not encode')
      : undefined;
  yield* dropReclassifiedHolds(db, scope, changedProducts, held);
  yield* recordTaxClassificationLive(db, scope);
  const revision = working.revision + (advance ?? 1);
  const update = { revision, updatedAt: date(now) };
  const settings = after.storefrontCatalogSettings;
  const catalogUpdate =
    settings === undefined || settings === before.storefrontCatalogSettings
      ? update
      : { ...update, storefrontCatalogSettings: settings };
  const heads = yield* query(
    db
      .update(catalogHeads)
      .set(sliceChanged ? { ...catalogUpdate, aiChanges: slice ?? null } : catalogUpdate)
      .where(and(whereScope(catalogHeads, scope), eq(catalogHeads.revision, working.revision)))
      .returning({ revision: catalogHeads.revision }),
    HEAD_NOT_WRITTEN,
  );
  return heads.length === 1 ? revision : undefined;
});

/** Full company snapshot for admin scripts only (seed merge, presentation repair). Never used by requests. */
export const readSnapshot = Effect.fn('MerchandiseStore.readSnapshot')(function* readSnapshot(
  db: MerchandiseDb,
  scope: StoreScope,
): Effect.fn.Return<
  { readonly revision: number; readonly state: MerchandiseState } | undefined,
  MerchandiseStoreFailure
> {
  const head = yield* loadHead(db, scope, { aiChanges: true });
  if (head === undefined) {
    return Option.getOrUndefined(Option.none<Pick<WorkingSet, 'revision' | 'state'>>());
  }
  const [loaded, movementRows, orderRows, categoryRows] = yield* Effect.all(
    [
      loadProducts(db, scope),
      query(
        db.select().from(stockMovements).where(whereScope(stockMovements, scope)).orderBy(asc(stockMovements.ordinal)),
      ),
      query(
        db
          .select({ document: orders.document })
          .from(orders)
          .where(whereScope(orders, scope))
          .orderBy(asc(orders.ordinal)),
      ),
      query(db.select().from(categories).where(whereScope(categories, scope)).orderBy(asc(categories.ordinal))),
    ],
    { concurrency: 1 },
  );
  return yield* query(
    Effect.gen(function* decodeSnapshot() {
      const movements = yield* Effect.forEach(movementRows, decodeMovementRow, { concurrency: 1 });
      const decodedOrders = yield* Effect.forEach(orderRows, (row) => decodeOrder(row.document), { concurrency: 1 });
      let state: MerchandiseState = {
        movements,
        orders: decodedOrders,
        products: loaded.map((entry) => entry.product),
      };
      if (categoryRows.length > 0) {
        state = { ...state, categories: yield* Effect.forEach(categoryRows, decodeCategoryRow, { concurrency: 1 }) };
      }
      if (head.homepageFeaturedProductIds.length > 0) {
        state = { ...state, homepageFeaturedProductIds: [...head.homepageFeaturedProductIds] };
      }
      if (head.aiChanges !== undefined) {
        state = { ...state, aiChanges: head.aiChanges };
      }
      return { revision: head.revision, state };
    }),
    'Stored snapshot does not decode',
  );
});
