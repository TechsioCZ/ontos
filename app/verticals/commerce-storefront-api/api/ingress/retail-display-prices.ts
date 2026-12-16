import { STOREFRONT_DISPLAY_PRICE_REQUEST } from '@app/commerce-storefront-api-contracts/price';
import type {
  StorefrontProductSearchResults,
  StorefrontSearchDisplayPrice,
} from '@app/commerce-storefront-api-contracts/search';
import type { Effect } from 'effect';

import type { readRetailPricingAlternatives } from './retail-pricing-alternatives.ts';

export const attachRetailPrices = (
  results: StorefrontProductSearchResults,
  pairs: Effect.Success<ReturnType<typeof readRetailPricingAlternatives>>['pairs'],
): StorefrontProductSearchResults | undefined => {
  const groups = new Map<string, StorefrontSearchDisplayPrice[]>();
  for (const { productId } of results.items) {
    if (groups.has(productId)) {
      return undefined;
    }
    groups.set(productId, []);
  }
  const { authority, monetaryBoundary, pricingBasisQuantity } = STOREFRONT_DISPLAY_PRICE_REQUEST;
  for (const { price, purchase } of pairs) {
    const { lines } = purchase.decision;
    const [line] = lines;
    if (
      lines.length !== 1 ||
      line === undefined ||
      line.occurrenceId !== price.occurrenceId ||
      line.pricingBasis.quantity !== pricingBasisQuantity
    ) {
      return undefined;
    }
    const { quantity, selection, unitRef } = line.catalog;
    if (
      quantity.changed ||
      quantity.requested !== pricingBasisQuantity ||
      quantity.resulting !== pricingBasisQuantity
    ) {
      return undefined;
    }
    const prices = groups.get(selection.productRef.resourceId);
    const variantId = selection.variantRef.resourceId;
    const packageId = selection.packageOption?.optionRef.resourceId;
    if (
      prices === undefined ||
      prices.some((target) => target.variantId === variantId && target.packageId === packageId)
    ) {
      return undefined;
    }
    prices.push({
      amount: price.amount,
      authority,
      currencyCode: price.currencyCode,
      evaluatedAt: price.observedAt,
      outcome: 'PRICED',
      ...(packageId === undefined ? undefined : { packageId }),
      quantity: pricingBasisQuantity,
      taxBasis: monetaryBoundary,
      unitId: unitRef.resourceId,
      variantId,
    });
  }
  const items = [];
  for (const item of results.items) {
    const prices = groups.get(item.productId);
    if (prices === undefined) {
      return undefined;
    }
    const { exactTarget } = item;
    if (exactTarget === undefined) {
      items.push({ ...item, prices });
      continue;
    }
    const packageId = exactTarget.kind === 'package' ? exactTarget.packageId : undefined;
    const exact = prices.find((price) => price.variantId === exactTarget.variantId && price.packageId === packageId);
    if (exact === undefined) {
      return undefined;
    }
    items.push({ ...item, prices: [exact] });
  }
  return { ...results, items };
};
