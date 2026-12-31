import type { OperationalScope } from '@app/core-runtime';
import { Effect } from 'effect';

import { readCurrentMarketSubjectRestrictionsFromServices } from '../api/market-subject-restrictions-current.read.ts';
import { marketUnverifiableBecause } from '../services/purchase-purpose-market.ts';
import type { PurchasePurposeSubjectRestrictionsLookup } from '../services/purchase-purpose-market.ts';
import { profilePersistenceServicesForTransaction } from './profile-persistence.ts';

/**
 * The Current Purchasing Subject restrictions of a holder's profile, read in process from this owner's own records in
 * the company of the operation. This is the answer the Market owner would otherwise read back from this owner; reading
 * it here applies it to the holder of a purchase-purpose context without that call. A failed read is an unverifiable
 * Market, never an admitted one.
 */
export const purchasePurposeSubjectRestrictionsForTransaction = (
  transaction: Parameters<typeof profilePersistenceServicesForTransaction>[0],
  scope: OperationalScope,
): PurchasePurposeSubjectRestrictionsLookup => {
  const { legalEntityId, principalId, tenantId } = scope;
  return (subject) =>
    legalEntityId === undefined
      ? Effect.fail(marketUnverifiableBecause('A subject restriction needs a trusted Legal Entity scope'))
      : readCurrentMarketSubjectRestrictionsFromServices(
          { subject },
          { tenantId },
          profilePersistenceServicesForTransaction(transaction, { legalEntityId, principalId, tenantId })
            .marketSubjectRestrictionsCurrent,
        ).pipe(Effect.mapError(marketUnverifiableBecause));
};
