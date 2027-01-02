// The storefront's header-search memory: every product a listing shows, with its active priced variants, in one
// statement per page. Visibility, tax, prices, stock and texts are those of the storefront search itself.
import { forEachInTurns, makeFairTurn } from '@app/core-runtime/runtime/fair-turn';
import { asc, sql } from 'drizzle-orm';
import { Array as EffectArray, Effect, Option, Schema, Struct } from 'effect';
import type {
  StorefrontCatalogQuery,
  StorefrontSuggestion,
  StorefrontSuggestionVariant,
} from '@app/merchandise-storefront-contracts/storefront-records';
import {
  akrosSearchRulesOf,
  MinorAmountSchema,
  ProductVariantSchema,
  VariantIdSchema,
} from '@app/merchandise-storefront-contracts/merchandise-model';
import type { ProductRecord, VariantRecord } from '@app/merchandise-storefront-contracts/merchandise-model';
import { LocalizedVariantNamesSchema } from '@app/merchandise-storefront-contracts/localized-names';
import { searchAliasesOf, withSearchAliases } from '@app/merchandise-storefront-contracts/search-rules';

import { products } from '../database/schema.ts';
import { searchVariantOffer } from './market-pricing.ts';
import { NO_CATALOG_MARKET } from './market-store.ts';
import type { CatalogMarketScope } from './market-store.ts';
import {
  CATALOG_NOT_INITIALIZED_REASON,
  decodeSearchRows,
  nextCatalogOffset,
  pricedLeavesOf,
  productPage,
  rowsWithinVariantBudget,
  searchRowsSql,
  storefrontListedProducts,
  storefrontProductOf,
  withinVariantBound,
} from './merchandise-queries.ts';
import { MerchandiseStoreFailure } from './merchandise-store.ts';
import type { MerchandiseDb, StoreScope } from './merchandise-store.ts';
import { storefrontKindOf } from './product-storefront.ts';

/**
 * The Storefront API edge reads at most 4 MiB of one owner answer and the AKROS catalogue (1,289 products, 19,025
 * variants) takes about 5 MB, so a page ends at 500 products or 8,000 variants, about 2.5 MB.
 */
const PAGE_PRODUCTS = 500;
const PAGE_VARIANTS = 8000;

/** A leaf as `searchRowsSql` answers it with its text: its offer is a variant's own, so it is decoded once, as one. */
const SuggestionVariantRowSchema = Schema.Struct({
  id: VariantIdSchema,
  localized: LocalizedVariantNamesSchema,
  name: ProductVariantSchema.fields.name,
  offer: Schema.Struct({
    ...Struct.pick(ProductVariantSchema.fields, [
      'grossPriceMinor',
      'imageSrc',
      'minimumQuantity',
      'orderQuantityMode',
      'originalPriceMinor',
      'packageQuantity',
      'priceTiers',
      'sourceOrderMultiple',
      'sourceUnit',
      'unit',
    ]),
    priceMinor: MinorAmountSchema,
  }),
  sku: Schema.OptionFromNullOr(ProductVariantSchema.fields.sku.schema),
  /** Historical inline leaves have no normalized stock row. */
  stockOnHand: Schema.OptionFromNullOr(Schema.Number),
  text: Schema.String,
});

const SuggestionRowsSchema = Schema.Struct({
  hasPhoto: Schema.Boolean,
  // oxlint-disable-next-line effect-native/no-unbranded-identifier-schema -- A folded search text, not an identifier.
  nameKey: Schema.String,
  // oxlint-disable-next-line effect-native/no-unbranded-identifier-schema -- A folded search text, not an identifier.
  skuKey: Schema.String,
  text: Schema.String,
  variants: Schema.Array(SuggestionVariantRowSchema),
});
type SuggestionVariantRow = typeof SuggestionVariantRowSchema.Type;

const suggestionRowsSql = (scope: StoreScope) => sql<unknown>`json_build_object(
  'hasPhoto', ${products.hasPhoto}, 'nameKey', ${products.nameKey}, 'skuKey', ${products.skuKey},
  'text', ${products.storefrontText}, 'variants', ${searchRowsSql(scope, true)})`;

/** The card without what a suggestion never shows; a group is priced by its variants, never by tiers of its own. */
const suggestionProductOf = (card: ProductRecord): StorefrontSuggestion['product'] => {
  const product = Struct.pick(card, [
    'catalogProductId',
    'catalogVariantId',
    'availability',
    'currentPriceMinor',
    'discountsExcluded',
    'gallery',
    'grossPriceMinor',
    'id',
    'localized',
    'minimumQuantity',
    'name',
    'orderQuantityMode',
    'originalPriceMinor',
    'packageQuantity',
    'priceTiers',
    'sku',
    'slug',
    'sourceOrderMultiple',
    'sourceUnit',
    'stockOnHand',
    'stockTracked',
    'unit',
    'variantSummary',
    'vatRate',
  ]);
  const shown = { ...product, gallery: (card.gallery ?? []).slice(0, 1) };
  return (card.variantSummary?.count ?? 0) > 0 ? Struct.omit(shown, ['priceTiers']) : shown;
};

type Pricing = CatalogMarketScope['pricing'];

const sellableVariantOf = ({ id, name, offer, sku }: SuggestionVariantRow) => {
  const variant = { ...offer, active: true, attributes: '', id, name };
  return Option.isSome(sku) ? { ...variant, sku: sku.value } : variant;
};

const suggestionVariantOf = (
  row: SuggestionVariantRow,
  leaf: VariantRecord,
  vatRate: number,
  pricing: Pricing,
  productImage: string | undefined,
): StorefrontSuggestionVariant => {
  // A variant whose tiers give its first order no price is listed without one; it must not hide the catalogue.
  const offer = searchVariantOffer({ ...leaf, grossPriceMinor: leaf.grossPriceMinor ?? 0 }, pricing, vatRate);
  const { imageSrc } = offer;
  return [
    offer.id,
    offer.name,
    offer.sku,
    row.text,
    offer.availability,
    offer.stockOnHand,
    offer.grossPriceMinor,
    offer.priceMinor,
    offer.displayPriceExcludingVatMinor ?? null,
    offer.sourceUnit ?? offer.unit,
    offer.minimumQuantity ?? null,
    offer.packageQuantity ?? null,
    offer.orderQuantityMode ?? null,
    imageSrc === undefined || imageSrc === productImage ? null : imageSrc,
    Object.keys(row.localized).length === 0 ? null : row.localized,
  ];
};

/**
 * One page of the suggestions of `query.storefrontAppId` in its market, in name order from `query.offset`: exactly the
 * products `storefrontProducts` lists without a filter. Every other field of the query is ignored.
 */
export const storefrontSuggestions = Effect.fn('MerchandiseQueries.storefrontSuggestions')(
  function* storefrontSuggestions(
    db: MerchandiseDb,
    scope: StoreScope,
    input: { readonly market?: CatalogMarketScope; readonly query: StorefrontCatalogQuery },
  ) {
    const market = input.market ?? NO_CATALOG_MARKET;
    const listing = Struct.pick(input.query, ['storefrontAppId']);
    const offset = input.query.offset ?? 0;
    const turn = makeFairTurn();
    const page = yield* productPage(db, scope, {
      catalogHead: true,
      filters: [storefrontListedProducts(scope, listing, market)],
      limit: PAGE_PRODUCTS,
      offset,
      orderBy: [asc(products.nameKey), asc(products.ordinal)],
      preferStock: (yield* storefrontKindOf(scope.legalEntityId)) === 'akros',
      searchRows: suggestionRowsSql(scope),
      turn,
      variants: false,
      variantSummary: true,
    });
    if (page.head === null) {
      return yield* new MerchandiseStoreFailure({ reason: CATALOG_NOT_INITIALIZED_REASON });
    }
    const aliases = searchAliasesOf(akrosSearchRulesOf(page.head.storefrontCatalogSettings ?? {}));
    const evidence = yield* forEachInTurns(
      page.searchRows,
      (_rows, index) =>
        decodeSearchRows(scope, SuggestionRowsSchema, page, index).pipe(
          Effect.tap(({ variants }) => withinVariantBound(variants)),
          Effect.map((rows) => (aliases.length === 0 ? rows : withSearchAliases(rows, aliases))),
        ),
      turn,
    );
    const shown = rowsWithinVariantBudget(
      evidence.map(({ variants }) => ({ variantCount: variants.length })),
      PAGE_PRODUCTS,
      PAGE_VARIANTS,
    );
    const suggestions = yield* forEachInTurns(
      evidence.slice(0, shown),
      Effect.fnUntraced(function* suggestionOf(rows, index) {
        const record = page.products[index];
        if (record === undefined) {
          return yield* new MerchandiseStoreFailure({ reason: 'Stored rows do not decode' });
        }
        const product = suggestionProductOf(storefrontProductOf(record, page, 'card', market.pricing));
        if (rows.variants.length === 0) {
          return { ...rows, product, variants: [] } satisfies StorefrontSuggestion;
        }
        const { records, vatRate } = yield* pricedLeavesOf(
          record,
          rows.variants.map((row) => ({ stockOnHand: row.stockOnHand, variant: sellableVariantOf(row) })),
          page.rates,
          page.held,
        );
        const variants = EffectArray.zipWith(rows.variants, records, (row, leaf) =>
          suggestionVariantOf(row, leaf, vatRate, market.pricing, product.gallery?.[0]),
        );
        const suggestion: StorefrontSuggestion = { ...rows, product, variants };
        return suggestion;
      }),
      turn,
    );
    return {
      head: page.head,
      nextOffset: nextCatalogOffset(offset, suggestions.length, page.total),
      suggestions,
      total: page.total,
    };
  },
);
