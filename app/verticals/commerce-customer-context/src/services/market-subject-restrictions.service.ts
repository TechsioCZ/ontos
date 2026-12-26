/**
 * What the Current Purchasing Subject restrictions of this owner say about one Market (#346, E29 D2). The same rule
 * decides the display context of a signed-in customer and the Market eligibility of a purchase-purpose context.
 */
import type { MarketSubjectRestrictionsCurrentResponse } from '@app/customer-market-retirement-contracts/market-subject-restrictions-current';

/**
 * Whether this owner's Current Purchasing Subject restrictions positively admit the Market, Channel and company. An
 * answer that cannot be established admits nothing. `decision` is `ALLOWED` only for an `ACTIVE` profile, which is also
 * what the Market owner requires before it resolves under a subject.
 */
export const restrictionsAdmitMarket = (
  restrictions: MarketSubjectRestrictionsCurrentResponse,
  asked: { readonly channel: 'B2B' | 'B2C'; readonly legalEntityId: string; readonly marketId: string },
): boolean => {
  if (restrictions.outcome !== 'SUBJECT_RESTRICTIONS_CURRENT' || restrictions.decision !== 'ALLOWED') {
    return false;
  }
  const { channelConstraint, marketConstraint, sellerConstraint } = restrictions;
  const sellers = sellerConstraint.kind === 'FIXED_SELLER' ? [sellerConstraint.sellerRef] : sellerConstraint.sellerRefs;
  return (
    channelConstraint.allowedChannels.includes(asked.channel) &&
    sellers.some(({ resourceId }) => resourceId === asked.legalEntityId) &&
    (marketConstraint.kind === 'ANY_MARKET' ||
      marketConstraint.marketRefs.some(({ resourceId }) => resourceId === asked.marketId))
  );
};
