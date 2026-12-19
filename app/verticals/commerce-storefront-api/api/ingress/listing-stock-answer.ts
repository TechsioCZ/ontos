import type { AvailabilitySetItem } from '@app/availability-contracts/current-availability-values';
import type { StorefrontStockRoster } from '@app/commerce-search-contracts/domain/storefront-search';
import { storefrontProductStockState } from '@app/commerce-storefront-api-contracts/search';
import type {
  StorefrontSearchProduct,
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
