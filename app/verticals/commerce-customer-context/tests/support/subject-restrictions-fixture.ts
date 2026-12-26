import { readCurrentMarketSubjectRestrictionsFromServices } from '../../src/api/market-subject-restrictions-current.read.ts';
import type { MarketSubjectRestrictionProfileObservation } from '../../src/api/market-subject-restrictions-current.read.ts';
import type { PurchasePurposeSubjectRestrictionsLookup } from '../../src/services/purchase-purpose-market.ts';
import { Effect } from 'effect';

/**
 * The Current Purchasing Subject restrictions of a holder's profile, answered by the owner's own restrictions Read over
 * a profile of the given state in the given seller's company (E29 D2). Nothing here decides: the owner's Read does.
 */
export const subjectRestrictionsFixture =
  (
    owner: { readonly sellerId: string; readonly tenantId: string },
    state: MarketSubjectRestrictionProfileObservation['state'],
  ): PurchasePurposeSubjectRestrictionsLookup =>
  (subject) => {
    const sellerRef = {
      moduleId: 'core.identity' as const,
      resourceId: owner.sellerId,
      resourceType: 'core.identity.legal-entity' as const,
      tenantId: owner.tenantId,
    };
    const observation: MarketSubjectRestrictionProfileObservation =
      subject.kind === 'COUNTERPARTY'
        ? {
            counterpartyResourceId: subject.counterpartyRef.resourceId,
            profileRef: subject.profileRef,
            revision: 1,
            sellerRef,
            state,
          }
        : { profileRef: subject.profileRef, revision: 1, sellerRef, state };
    return readCurrentMarketSubjectRestrictionsFromServices(
      { subject },
      { tenantId: owner.tenantId },
      {
        readRestrictionProfile: () => Effect.succeed({ observation, outcome: 'PROFILE_AVAILABLE' as const }),
      },
    ).pipe(Effect.orDie);
  };
