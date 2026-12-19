import { CURRENT_AVAILABILITY_SET_MAXIMUM } from '@app/availability-contracts/current-availability-set';
import type { AvailabilitySetItem } from '@app/availability-contracts/current-availability-values';
import type { StorefrontStockRoster } from '@app/commerce-search-contracts/domain/storefront-search';
import { storefrontProductStockState } from '@app/commerce-storefront-api-contracts/search';
import type {
  StorefrontProductSearchResults,
  StorefrontSearchProduct,
  StorefrontSearchResults,
  StorefrontSearchStock,
  StorefrontSearchStockFilter,
} from '@app/commerce-storefront-api-contracts/search';
import { BigDecimal, Option } from 'effect';

type NamedRoster = Extract<StorefrontStockRoster, { readonly state: 'named' }>['products'];
type VariantStock = StorefrontSearchStock['variants'][number];

const answerKey = (variantId: string, unitId: string) => `${variantId} ${unitId}`;

/**
 * Each listed Product's stock: its roster Variants in roster order, each with Availability's state and, when proven,
 * the amount in that Variant's own Unit. Amounts are never summed across Variants. `undefined` when the roster does
 * not name exactly these Products in this order, or Availability did not answer one of its Variants.
 */
export const attachListingStock = <Item extends StorefrontSearchProduct>(
  items: readonly Item[],
  roster: NamedRoster,
  answered: readonly AvailabilitySetItem[],
): readonly (Item & { readonly stock: StorefrontSearchStock })[] | undefined => {
  if (roster.length !== items.length) {
    return undefined;
  }
  const byVariant = new Map(
    answered.map((item) => [answerKey(item.selection.variantRef.resourceId, item.unitRef.resourceId), item]),
  );
  const attached: (Item & { readonly stock: StorefrontSearchStock })[] = [];
  for (const [index, item] of items.entries()) {
    const entry = roster[index];
    if (entry?.productRef.resourceId !== item.productId) {
      return undefined;
    }
    const variants: VariantStock[] = [];
    for (const { unitRef, variantRef } of entry.variants) {
      const answer = byVariant.get(answerKey(variantRef.resourceId, unitRef.resourceId));
      if (answer === undefined) {
        return undefined;
      }
      const variant: VariantStock = { state: answer.state, variantId: variantRef.resourceId };
      variants.push(
        answer.available === undefined
          ? variant
          : { ...variant, available: { amount: answer.available.amount, unitId: unitRef.resourceId } },
      );
    }
    attached.push({
      ...item,
      stock: { state: storefrontProductStockState(variants), variants },
    });
  }
  return attached;
};

const atLeast = (amount: string, minimum: string) => {
  const left = BigDecimal.fromString(amount);
  const right = BigDecimal.fromString(minimum);
  return Option.isSome(left) && Option.isSome(right) && BigDecimal.isGreaterThanOrEqualTo(left.value, right.value);
};

/** UNKNOWN never matches; a minimum compares the own amount of an IN_STOCK Variant exactly, never a sum. */
export const matchesStockFilter = (
  { state, variants }: StorefrontSearchStock,
  { inStock, minimum }: StorefrontSearchStockFilter,
): boolean =>
  (inStock === undefined || state === 'IN_STOCK') &&
  (minimum === undefined ||
    variants.some(
      (variant) =>
        variant.state === 'IN_STOCK' && variant.available !== undefined && atLeast(variant.available.amount, minimum),
    ));

interface StockPage<Item> {
  readonly items: readonly Item[];
  readonly nextCursor?: string | undefined;
  readonly total?: number | undefined;
}
export interface ListingStockInput {
  readonly answered: Option.Option<readonly AvailabilitySetItem[]>;
  readonly filter: StorefrontSearchStockFilter | undefined;
  readonly roster: StorefrontStockRoster;
}
interface StockRefusal {
  readonly code: 'PRODUCT_DATA_UNAVAILABLE' | 'REQUEST_TOO_LARGE';
  readonly kind: 'refuse';
}

/** The whole answer is on this page: no further page and, when Search counted it, no more than the page holds. */
const complete = (page: StockPage<unknown>) =>
  page.nextCursor === undefined && (page.total === undefined || page.total === page.items.length);

const rosterVariants = (roster: StorefrontStockRoster) =>
  roster.state === 'named' ? roster.products.reduce((sum, { variants }) => sum + variants.length, 0) : 0;

/**
 * Refused before Availability is asked: more Variants than one Availability set read holds, or a stock filter over an
 * answer that is not complete on this page.
 */
export const stockQuestionTooLarge = (
  page: StockPage<unknown>,
  roster: StorefrontStockRoster,
  filter: StorefrontSearchStockFilter | undefined,
): boolean =>
  roster.state === 'too_many' ||
  rosterVariants(roster) > CURRENT_AVAILABILITY_SET_MAXIMUM ||
  (filter !== undefined && !complete(page));

const stockPage = <Item extends StorefrontSearchProduct>(
  page: StockPage<Item>,
  { answered, filter, roster }: ListingStockInput,
):
  | StockRefusal
  | { readonly kind: 'unavailable' }
  | {
      readonly filtered: boolean;
      readonly items: readonly (Item & { readonly stock: StorefrontSearchStock })[];
      readonly kind: 'stocked';
    } => {
  if (stockQuestionTooLarge(page, roster, filter)) {
    return { code: 'REQUEST_TOO_LARGE', kind: 'refuse' };
  }
  const stocked =
    roster.state === 'named' && Option.isSome(answered)
      ? attachListingStock(page.items, roster.products, answered.value)
      : undefined;
  if (stocked === undefined) {
    return filter === undefined ? { kind: 'unavailable' } : { code: 'PRODUCT_DATA_UNAVAILABLE', kind: 'refuse' };
  }
  return filter === undefined
    ? { filtered: false, items: stocked, kind: 'stocked' }
    : { filtered: true, items: stocked.filter(({ stock }) => matchesStockFilter(stock, filter)), kind: 'stocked' };
};

/**
 * A stocked Product listing. Under a stock filter the complete answer keeps only matching Products, `total` counts
 * them, and facets are unavailable. Otherwise a complete answer that asked facets adds the in_stock count. An outage
 * states `stock: unavailable` and no item stock.
 */
export const stockedListing = (
  results: StorefrontProductSearchResults,
  input: ListingStockInput,
): StockRefusal | { readonly kind: 'answer'; readonly results: StorefrontProductSearchResults } => {
  const page = stockPage(results, input);
  if (page.kind === 'refuse') {
    return page;
  }
  if (page.kind === 'unavailable') {
    return { kind: 'answer', results: { ...results, stock: { state: 'unavailable' } } };
  }
  if (page.filtered) {
    const filtered: StorefrontProductSearchResults = { ...results, items: page.items, total: page.items.length };
    return {
      kind: 'answer',
      results: results.facets === undefined ? filtered : { ...filtered, facets: { state: 'unavailable' } },
    };
  }
  const stocked: StorefrontProductSearchResults = { ...results, items: page.items };
  if (results.facets?.state !== 'ready' || !complete(results)) {
    return { kind: 'answer', results: stocked };
  }
  return {
    kind: 'answer',
    results: {
      ...stocked,
      facets: {
        ...results.facets,
        items: [
          ...results.facets.items,
          {
            count: page.items.filter(({ stock }) => stock.state === 'IN_STOCK').length,
            key: { kind: 'stock' as const },
            kind: 'in_stock' as const,
          },
        ],
      },
    },
  };
};

/** A stocked Full Search: only the Products group carries stock; Categories and Content stay as Search answered them. */
export const stockedFullSearch = (
  results: StorefrontSearchResults,
  input: ListingStockInput,
): StockRefusal | { readonly kind: 'answer'; readonly results: StorefrontSearchResults } => {
  const page = stockPage(results.products, input);
  if (page.kind === 'refuse') {
    return page;
  }
  if (page.kind === 'unavailable') {
    return { kind: 'answer', results: { ...results, stock: { state: 'unavailable' } } };
  }
  return {
    kind: 'answer',
    results: {
      ...results,
      products: page.filtered
        ? { items: page.items, total: page.items.length }
        : { ...results.products, items: page.items },
    },
  };
};
