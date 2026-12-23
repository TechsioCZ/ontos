import {
  RetailPriceCohortSchema,
  orderRetailListingByPrice,
  retailPriceBounds,
} from '@app/commerce-search-contracts/domain/retail-price-order';
import type { RetailPriceCohort } from '@app/commerce-search-contracts/domain/retail-price-order';
import { StorefrontSearchStockSchema } from '@app/commerce-storefront-api-contracts/search';
import { Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';

import { stockedDomain } from '../../api/ingress/listing-live-filters.ts';

/*
 * The one order of evaluation of a priced and stocked listing (#1767 §D.3, §D.4, §G; #1687 E5-F07): the stock filter
 * decides first which selections of a Product stay, the minimum is taken over what stays, and only then does a price
 * range or order compare it.
 */

const tenantId = 'ab111111-1111-4111-8111-111111111111';
const id = (digit: string) =>
  `${digit.repeat(8)}-${digit.repeat(4)}-4${digit.repeat(3)}-8${digit.repeat(3)}-${digit.repeat(12)}`;
const ref = (type: string, digit: string) => ({
  moduleId: 'commerce.catalog',
  resourceId: id(digit),
  resourceType: `commerce.catalog.${type}`,
  tenantId,
});
const piece = id('9');
const product = ref('product', '1');
const red = ref('variant', 'a');
const blue = ref('variant', 'b');
const box = ref('package-definition', 'c');
const redSelection = { productRef: product, variantRef: red };
const blueSelection = { productRef: product, variantRef: blue };
// A package of the red Variant: its stock is never stated, whatever the red Variant's.
const redBox = {
  packageOption: { contentRevision: { resourceRef: box, revision: 1 }, optionRef: box },
  productRef: product,
  variantRef: red,
};
const domainOf = (...selections: readonly unknown[]): RetailPriceCohort =>
  Schema.decodeUnknownSync(RetailPriceCohortSchema)({ productRef: product, selections });

const decodeStock = Schema.decodeUnknownSync(StorefrontSearchStockSchema);
const proven = (variant: typeof red, state: 'IN_STOCK' | 'OUT_OF_STOCK', amount: string) => ({
  available: { amount, unitId: piece },
  state,
  variantId: variant.resourceId,
});
/** Red has three in stock, blue none (#1767 §G). */
const stock = decodeStock({
  state: 'IN_STOCK',
  variants: [proven(red, 'IN_STOCK', '3'), proven(blue, 'OUT_OF_STOCK', '0')],
});
const inStock = { inStock: true } as const;

const priced = (amount: string, chosen: typeof redSelection | typeof redBox) => ({
  amount,
  currencyCode: 'CZK',
  packageId: 'packageOption' in chosen ? chosen.packageOption.optionRef.resourceId : undefined,
  productId: product.resourceId,
  unitId: piece,
  variantId: chosen.variantRef.resourceId,
});
/** Red costs 100 and blue 500, as in #1767 §G; the package of red is the cheapest, at 90. */
const prices = [priced('100', redSelection), priced('500', blueSelection), priced('90', redBox)];
/** Whether the Product with this domain matches a price range up to `max`, by its minimum over the domain. */
const matchesAtMost = (domain: RetailPriceCohort | undefined, max: string) => {
  if (domain === undefined) {
    return false;
  }
  const order = orderRetailListingByPrice({ cohorts: [domain], prices, range: { max } });
  return order.kind === 'ordered' && order.productIds.length === 1;
};

describe('Stock beside Retail pricing: one order of evaluation (#1767 §D.3, §D.4)', () => {
  it('answers §G "blue, in stock, at most 200 Kč" by the policy: absent when matching, present at Product level', () => {
    // Search names blue alone as the matching selection, and the whole Product at Product level.
    const matching = stockedDomain(domainOf(blueSelection), stock, inStock, 'MATCHING_SELECTIONS');
    expect(matching).toBeUndefined();
    const productLevel = stockedDomain(domainOf(redSelection, blueSelection), stock, inStock, 'PRODUCT_LEVEL');
    // Red is in stock and costs 100: the Product qualifies, and blue is never stated to be in stock or to cost 100.
    expect(productLevel?.selections).toStrictEqual(domainOf(redSelection, blueSelection).selections);
    expect(matchesAtMost(productLevel, '200')).toBe(true);
  });

  it('takes a matching minimum over the in-stock selections only, never over a cheaper one that is out of stock', () => {
    const cheapBlue = [priced('50', blueSelection), priced('100', redSelection)];
    const domain = domainOf(blueSelection, redSelection);
    const matching = stockedDomain(domain, stock, inStock, 'MATCHING_SELECTIONS');
    expect(matching?.selections).toStrictEqual(domainOf(redSelection).selections);
    expect(retailPriceBounds({ cohorts: matching === undefined ? [] : [matching], prices: cheapBlue })).toMatchObject({
      max: '100',
      min: '100',
    });
    // At Product level the out-of-stock blue still is the Product's minimum.
    const productLevel = stockedDomain(domain, stock, inStock, 'PRODUCT_LEVEL');
    expect(
      retailPriceBounds({ cohorts: productLevel === undefined ? [] : [productLevel], prices: cheapBlue }),
    ).toMatchObject({ max: '50', min: '50' });
  });

  it('never lets a package satisfy a stock filter, even of a Variant in stock', () => {
    expect(stockedDomain(domainOf(redBox), stock, inStock, 'MATCHING_SELECTIONS')).toBeUndefined();
    const kept = stockedDomain(domainOf(redSelection, redBox), stock, inStock, 'MATCHING_SELECTIONS');
    expect(kept?.selections).toStrictEqual(domainOf(redSelection).selections);
    // The package's lower price no longer makes the minimum: 100 does.
    expect(matchesAtMost(kept, '95')).toBe(false);
  });

  it('never passes an UNKNOWN stock and compares a minimum against one Variant, never a sum', () => {
    const unknown = decodeStock({ state: 'UNKNOWN', variants: [{ state: 'UNKNOWN', variantId: red.resourceId }] });
    for (const scope of ['MATCHING_SELECTIONS', 'PRODUCT_LEVEL'] as const) {
      expect(stockedDomain(domainOf(redSelection), unknown, inStock, scope)).toBeUndefined();
    }
    const twoEach = decodeStock({
      state: 'IN_STOCK',
      variants: [proven(red, 'IN_STOCK', '2'), proven(blue, 'IN_STOCK', '2')],
    });
    const both = domainOf(redSelection, blueSelection);
    for (const scope of ['MATCHING_SELECTIONS', 'PRODUCT_LEVEL'] as const) {
      expect(stockedDomain(both, twoEach, { minimum: '3' }, scope)).toBeUndefined();
      expect(stockedDomain(both, twoEach, { minimum: '2' }, scope)?.selections).toHaveLength(2);
    }
  });
});
