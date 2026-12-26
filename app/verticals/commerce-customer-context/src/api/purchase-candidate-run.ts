/**
 * The verification of a purchase candidate for a Read that runs on the Core SDK (#1960, #1930): the Market owner is
 * asked first with no transaction open, then one owner transaction verifies the purchase-purpose context again from the
 * owner facts for exactly this candidate. No call runs while the transaction is open.
 */
import type { OperationalScope } from '@app/core-runtime';
import type { TransactionCapability } from '@app/core-runtime/sdk';
import { Effect } from 'effect';

import type {
  PurchasePurposeMarketCall,
  CounterpartyPurchasingProfileLookup,
  PurchasePurposeSubjectRestrictionsLookup,
} from '../services/purchase-purpose-market.ts';
import { candidateHolderOf } from '../services/purchase-candidate-binding.ts';
import {
  counterpartyProfileInTransaction,
  purchasePurposeMarketEligibility,
  subjectRestrictionsInTransaction,
} from '../services/purchase-purpose-market.ts';
import type { PurchasePurposeMarketEligibility } from '../services/purchase-purpose-context.service.ts';
import type { PurchaseCandidatePort } from '../services/purchase-candidate-binding.ts';

export const verifyPurchaseCandidate = Effect.fn('PurchaseCandidateRun.verify')(function* verifyPurchaseCandidate<
  Services,
>(request: {
  readonly callMarket: PurchasePurposeMarketCall;
  readonly candidatesWith: (services: Services, market: PurchasePurposeMarketEligibility) => PurchaseCandidatePort;
  /** The Purchasing Profile of a Counterparty the holder holds, read in an owner transaction (#346). */
  readonly counterpartyProfileWith?: (services: Services) => CounterpartyPurchasingProfileLookup;
  /** The Principal whose rights are verified when it is not the request's own (the Storefront workload's holder). */
  readonly holderPrincipalId?: string | undefined;
  readonly input: Parameters<PurchaseCandidatePort['verify']>[0];
  readonly scope: OperationalScope;
  /** The holder's own Current Purchasing Subject restrictions, read in an owner transaction (E29 D2). */
  readonly subjectRestrictionsWith?: (services: Services) => PurchasePurposeSubjectRestrictionsLookup;
  readonly transaction: TransactionCapability<Services>;
}) {
  const {
    callMarket,
    candidatesWith,
    counterpartyProfileWith,
    holderPrincipalId,
    input,
    scope,
    subjectRestrictionsWith,
    transaction,
  } = request;
  const { legalEntityId, tenantId, trustedStorefrontId } = scope;
  const channelId = input.channelId === 'B2C' || input.channelId === 'B2B' ? input.channelId : undefined;
  // A claim that names no trusted company or Storefront, or an unknown Channel, is never put to the Market owner.
  const holder = candidateHolderOf(input, holderPrincipalId ?? scope.principalId);
  const market =
    legalEntityId === undefined || trustedStorefrontId === undefined || channelId === undefined || holder === undefined
      ? undefined
      : yield* purchasePurposeMarketEligibility(
          callMarket,
          { legalEntityId, storefrontId: trustedStorefrontId, tenantId },
          {
            channelId,
            holder,
            marketId: input.marketId,
            sellingLegalEntityId: input.sellingLegalEntityId,
            storefrontId: input.storefrontId,
            tenantId: input.tenantId,
          },
          counterpartyProfileWith === undefined
            ? undefined
            : counterpartyProfileInTransaction((lookup) =>
                transaction((services) => counterpartyProfileWith(services)(lookup)),
              ),
          subjectRestrictionsWith === undefined
            ? undefined
            : subjectRestrictionsInTransaction((subject) =>
                transaction((services) => subjectRestrictionsWith(services)(subject)),
              ),
        );
  return yield* transaction((services) =>
    candidatesWith(services, market ?? { verify: () => Effect.succeed('NOT_ELIGIBLE') }).verify(input),
  );
});
