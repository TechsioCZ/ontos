import { isDeepStrictEqual } from 'node:util';

import type { StorefrontProductSearchResults as Listing } from '../../../packages/commerce-storefront-api-contracts/src/search.ts';
import type { PricedVariant } from '../../../apps/shell-super-app/tests/support/commerce-storefront-price.ts';

// Pricing evaluates each request anew. Everything else, including links, facets and hit order, must stay identical.
const stable = (page: Listing) => ({
  ...page,
  items: page.items.map((item) => ({
    ...item,
    prices: item.prices?.map((price) => ({ ...price, evaluatedAt: null })),
  })),
});
const decimal = (amount: string) => {
  const point = amount.indexOf('.');
  if (point === -1) {
    return amount;
  }
  let end = amount.length;
  while (amount[end - 1] === '0') {
    end -= 1;
  }
  return amount.slice(0, end === point + 1 ? point : end);
};
export const hasPrice = (page: Listing, variant: PricedVariant, currencyCode: string) =>
  page.sort === 'PRICE_ASC' &&
  page.total === page.items.length &&
  page.nextCursor === undefined &&
  page.items.some(
    (item) =>
      item.productId === variant.productId &&
      item.prices?.filter(
        (price) =>
          price.variantId === variant.variantId &&
          price.packageId === undefined &&
          price.unitId === variant.unitId &&
          price.currencyCode === currencyCode &&
          price.quantity === '1' &&
          price.packageOptionId === undefined &&
          decimal(price.amount) === variant.amount,
      ).length === 1,
  );
export const checkPrivatePrice = (
  before: Listing,
  after: Listing,
  variant: PricedVariant,
  currencyCode: string,
  privateAmount: string,
) =>
  hasPrice(before, variant, currencyCode) &&
  before.items.length >= 2 &&
  !before.items.some((item) => item.prices?.some((price) => decimal(price.amount) === privateAmount) === true) &&
  isDeepStrictEqual(stable(before), stable(after));

const withoutPrices = ({ prices: _prices, ...item }: Listing['items'][number]) => item;

// The two policies may change the price domain, but never the visible Products or their public text.
export const checkWithheld = (control: Listing, browsing: Listing, order: readonly (string | undefined)[]) =>
  browsing.sort === 'TITLE_ASC' &&
  browsing.pricing?.state === 'unavailable' &&
  control.items.length === order.length &&
  isDeepStrictEqual(
    browsing.items.map(({ productId }) => productId),
    order,
  ) &&
  browsing.items.every((item) => {
    const original = control.items.find(({ productId }) => productId === item.productId);
    return original !== undefined && item.prices === undefined && isDeepStrictEqual(item, withoutPrices(original));
  });
