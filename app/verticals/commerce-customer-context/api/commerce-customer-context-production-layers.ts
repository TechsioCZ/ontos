import { PrincipalEligibilityLive } from '@app/core-runtime';
import type { SecureRandom } from 'effect/crypto';
import { Layer } from 'effect';

import { counterpartyInvitationMessageFactsLive } from '../src/integrations/invitation-message-facts.ts';
import { counterpartyInvitationProofSealerLive } from '../src/integrations/invitation-proof-sealer.ts';
import {
  PurchaseCurrencyPurchasingContextPort,
  unavailablePurchaseCurrencyPurchasingContextPort,
} from '../shared/domain/purchase-currency-context-port.ts';
import { profileReactivationEligibilityEvaluatorFactoryLive } from '../src/integrations/profile-reactivation-eligibility.ts';
import { profileCounterpartyRoleEligibilityResolverFactoryLive } from '../src/profile-counterparty-role-eligibility.ts';
import { partyRegistryGuestResolverFactoryLive } from '../src/integrations/party-registry-guest-resolver.ts';
import { partyRegistryRetailPartyResolverFactoryLive } from '../src/integrations/party-registry-retail-party-resolver.ts';
import { retailPartyDetailExecutorLive } from '../src/integrations/retail-party-detail-executor.ts';
import { CustomerHistoryPortsService, unavailableCustomerHistoryPorts } from '../shared/domain/history-ports.ts';
import { verifiedRepeatCartOwnerLive } from '../src/integrations/repeat-cart-owner-verified.ts';
import { repeatCartPreparationLive } from '../src/integrations/repeat-cart-preparation.ts';
import { applicationCompositionMarketReferenceOwnerDeploymentStateAuthorityLive } from './application-composition-market-reference-owner-authority.ts';
import {
  pricingPurchaseContextOwnerAuthorityUnavailableLive,
  pricingPurchaseContextVerificationLive,
} from '../src/services/pricing-purchase-context-owner-authority.ts';

type CommerceCustomerContextOwnerRuntimeServices =
  | Layer.Success<typeof PrincipalEligibilityLive>
  | Layer.Success<typeof profileCounterpartyRoleEligibilityResolverFactoryLive>
  | Layer.Success<typeof profileReactivationEligibilityEvaluatorFactoryLive>
  | Layer.Success<typeof partyRegistryGuestResolverFactoryLive>
  | Layer.Success<typeof partyRegistryRetailPartyResolverFactoryLive>
  | Layer.Success<typeof retailPartyDetailExecutorLive>
  | Layer.Success<typeof pricingPurchaseContextVerificationLive>;

type CommerceCustomerContextOwnerRuntimeDependencies =
  | SecureRandom.SecureRandom
  | Layer.Services<typeof PrincipalEligibilityLive>
  | Layer.Services<typeof profileReactivationEligibilityEvaluatorFactoryLive>
  | Layer.Services<typeof pricingPurchaseContextVerificationLive>;

/** Owner services remain dependency-transparent; the API root supplies Core persistence. */
export const commerceCustomerContextOwnerRuntimeServicesLive: Layer.Layer<
  CommerceCustomerContextOwnerRuntimeServices,
  never,
  CommerceCustomerContextOwnerRuntimeDependencies
> = Layer.mergeAll(
  PrincipalEligibilityLive,
  profileCounterpartyRoleEligibilityResolverFactoryLive,
  profileReactivationEligibilityEvaluatorFactoryLive,
  partyRegistryGuestResolverFactoryLive,
  partyRegistryRetailPartyResolverFactoryLive,
  retailPartyDetailExecutorLive,
  pricingPurchaseContextVerificationLive,
);

const unavailablePurchaseCurrencyPurchasingContextPortLive = Layer.succeed(
  PurchaseCurrencyPurchasingContextPort,
  unavailablePurchaseCurrencyPurchasingContextPort(),
);
/**
 * The customer history ports in production: every owner of a record stays unavailable (Order history is another
 * owner's, #336), except the Cart preparation, which leaves each line to the Cart's own verification of the repeat.
 */
const customerHistoryPortsLive = Layer.succeed(CustomerHistoryPortsService, {
  ...unavailableCustomerHistoryPorts(),
  cart: repeatCartPreparationLive,
});

/**
 * The owner authority of Pricing's purchase-context verification in production: unavailable, because no owner-backed
 * Profile/Guest/Party reader exists (#895, #1419). The display-only context of ADR-0036 is routed around it for a
 * display price alone; it is not this authority.
 */
export const commerceCustomerContextProductionPricingAuthorityLive =
  pricingPurchaseContextOwnerAuthorityUnavailableLive;

/**
 * Production owner composition. External owner ports acquire their module-to-module context from the
 * shared delegated client, which fails closed when this deployment's module credential is not configured.
 */
export const commerceCustomerContextProductionExternalPortsLive = Layer.mergeAll(
  // The owner's own invitation proof seal; without its deployment secret no invitation is issued.
  counterpartyInvitationProofSealerLive,
  // The invitation message's original address, company display name and claim link (#1405); unsupplied releases nothing.
  counterpartyInvitationMessageFactsLive,
  unavailablePurchaseCurrencyPurchasingContextPortLive,
  verifiedRepeatCartOwnerLive,
  customerHistoryPortsLive,
  applicationCompositionMarketReferenceOwnerDeploymentStateAuthorityLive,
  commerceCustomerContextProductionPricingAuthorityLive,
);
