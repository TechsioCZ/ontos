import { addPricingExactDecimals } from '@app/pricing-contracts/domain/exact-decimal';
import { priceDecimalValuesEqual } from '@app/pricing-contracts/domain/price-definition';
import type { ScheduledQuantityTierRevision } from '@app/pricing-contracts/domain/quantity-tier';
import type { PublicOfferPriceRequest } from '@app/pricing-contracts/public-offer-price';
import { Effect, Result } from 'effect';

import { resolveHighestReachedQuantityTier } from './quantity-tier-selection.service.ts';

/* The arithmetic one public offer price is made of, the same for the price of now and for one charged earlier. */

export interface PublicPriceFee {
  readonly definition: {
    readonly identityKey: { readonly calculationBasis: { readonly kind: 'FIXED_PER_LINE' | 'FIXED_PER_UNIT' } };
    readonly revision: {
      readonly configuredAmount: { readonly amount: string; readonly currencyCode: string };
    };
  };
}

const isZero = (amount: string) => priceDecimalValuesEqual(amount, '0');

/** Stored amounts keep the scale of their column; exact arithmetic reads the shortest spelling only. */
export const exact = (amount: string): string =>
  amount.includes('.') ? amount.replace(/(?:\.|(?<!0))0+$/u, '') : amount;

/** The unit price of the whole quantity: the highest reached Quantity Tier, otherwise the exact Price. */
export const tierUnitPrice = (
  input: PublicOfferPriceRequest,
  basePrice: string,
  tiers: readonly ScheduledQuantityTierRevision[],
) => {
  const reached = resolveHighestReachedQuantityTier(input.quantity, tiers);
  if (reached.outcome === 'NO_THRESHOLD_REACHED') {
    return Result.succeed(basePrice);
  }
  if (reached.outcome !== 'HIGHEST_REACHED_THRESHOLD') {
    return Result.fail('QUANTITY_TIER_CONFLICT' as const);
  }
  const { identityKey, revision } = reached.winningTier.definition;
  const { catalogQuantityBasis, priceUnitBasis } = identityKey.quantityBasis;
  // A threshold counted under another Unit or another revision of its rule says nothing about this quantity.
  return priceUnitBasis.unitRef.resourceId === input.unitId &&
    priceDecimalValuesEqual(priceUnitBasis.quantity, '1') &&
    catalogQuantityBasis.targetRef.resourceId === (input.packageOption?.packageDefinitionId ?? input.variantId) &&
    catalogQuantityBasis.unitRuleRevision === input.unitRuleRevision &&
    revision.resultingUnitPrice.currencyCode === input.currencyCode
    ? Result.succeed(revision.resultingUnitPrice.amount)
    : Result.fail('QUANTITY_TIER_UNVERIFIED' as const);
};

/** Adds every fee per line once. A nonzero fee per unit has no public meaning yet, so it prices nothing. */
export const withLineFees = (amount: string, currencyCode: string, fees: readonly PublicPriceFee[]) => {
  const charged = fees.filter(({ definition }) => !isZero(definition.revision.configuredAmount.amount));
  if (charged.some(({ definition }) => definition.revision.configuredAmount.currencyCode !== currencyCode)) {
    return Effect.succeed(Result.fail('COMMERCIAL_FEE_UNVERIFIED' as const));
  }
  if (charged.some(({ definition }) => definition.identityKey.calculationBasis.kind !== 'FIXED_PER_LINE')) {
    return Effect.succeed(Result.fail('UNSUPPORTED_FEE_BASIS' as const));
  }
  return Effect.reduce(
    charged,
    () => amount,
    (total, { definition }) => addPricingExactDecimals(total, exact(definition.revision.configuredAmount.amount)),
  ).pipe(Effect.map((total) => Result.succeed(total)));
};
