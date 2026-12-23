import { CURRENT_AVAILABILITY_SET_MAXIMUM } from '@app/availability-contracts/current-availability-set';
import type { AvailabilitySetItem } from '@app/availability-contracts/current-availability-values';
import type { StorefrontStockRoster } from '@app/commerce-search-contracts/domain/storefront-search';
import { storefrontProductStockState } from '@app/commerce-storefront-api-contracts/search';
import type {
  StorefrontProductSearchResults,
  StorefrontSearchFacets,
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

/**
 * Whether one Variant passes a stock filter: IN_STOCK, and with a minimum, its own proven amount at least that, compared
 * exactly. UNKNOWN never passes.
 */
export const variantMatchesStockFilter = (
  { available, state }: VariantStock,
  { minimum }: StorefrontSearchStockFilter,
): boolean =>
  state === 'IN_STOCK' && (minimum === undefined || (available !== undefined && atLeast(available.amount, minimum)));

/** A Product passes when one of its Variants does: amounts are never summed across Variants. */
export const matchesStockFilter = ({ variants }: StorefrontSearchStock, filter: StorefrontSearchStockFilter): boolean =>
  variants.some((variant) => variantMatchesStockFilter(variant, filter));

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
export interface StockRefusal {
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

/**
 * Each item of a page with its stock, never filtered; refused before Availability is asked when the question is too
 * large, and refused as unavailable under a stock filter when Availability did not answer.
 */
export const attachPageStock = <Item extends StorefrontSearchProduct>(
  page: StockPage<Item>,
  { answered, filter, roster }: ListingStockInput,
):
  | StockRefusal
  | { readonly kind: 'unavailable' }
  | { readonly items: readonly (Item & { readonly stock: StorefrontSearchStock })[]; readonly kind: 'stocked' } => {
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
  return { items: stocked, kind: 'stocked' };
};

const stockPage = <Item extends StorefrontSearchProduct>(page: StockPage<Item>, input: ListingStockInput) => {
  const stocked = attachPageStock(page, input);
  const { filter } = input;
  if (stocked.kind !== 'stocked') {
    return stocked;
  }
  const { items } = stocked;
  return filter === undefined
    ? { all: items, filtered: false, items, kind: stocked.kind }
    : {
        all: items,
        filtered: true,
        items: items.filter(({ stock }) => matchesStockFilter(stock, filter)),
        kind: stocked.kind,
      };
};

/** How many Products of an answer without prices are IN_STOCK: the answer with `inStock` added, as one passes it. */
const inStockOf = (items: StorefrontProductSearchResults['items']) =>
  items.filter(({ stock }) => stock?.state === 'IN_STOCK').length;

/**
 * A complete answer that counted its facets, with one in_stock group: the number of Products it would have with
 * `inStock` added, `count`. Any other answer, or an unknown count, is unchanged.
 */
export const withInStockCount = (
  results: StorefrontProductSearchResults,
  count: number | undefined,
): StorefrontProductSearchResults => {
  const { facets } = results;
  if (count === undefined || facets?.state !== 'ready' || results.stock !== undefined || !complete(results)) {
    return results;
  }
  return {
    ...results,
    facets: { ...facets, items: [...facets.items, { count, key: { kind: 'stock' }, kind: 'in_stock' }] },
  };
};

/** Every item of a complete stocked answer before its stock filter, and how many passed it. */
export type StockedCounting = (
  all: readonly (StorefrontProductSearchResults['items'][number] & { readonly stock: StorefrontSearchStock })[],
  total: number,
) => StorefrontSearchFacets;

/**
 * A stocked Product listing. Under a stock filter the complete answer keeps only matching Products, `total` counts
 * them, and its facet groups are counted under the filter (`count`, from every item before the filter). A complete
 * answer that asked facets adds the in_stock count. An outage states `stock: unavailable` and no item stock.
 */
export const stockedListing = (
  results: StorefrontProductSearchResults,
  input: ListingStockInput,
  count: StockedCounting,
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
      results:
        results.facets === undefined
          ? filtered
          : withInStockCount({ ...filtered, facets: count(page.all, page.items.length) }, inStockOf(page.items)),
    };
  }
  return { kind: 'answer', results: withInStockCount({ ...results, items: page.items }, inStockOf(page.items)) };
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
