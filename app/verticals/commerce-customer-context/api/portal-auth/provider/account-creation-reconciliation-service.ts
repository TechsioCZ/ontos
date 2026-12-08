import { Context } from 'effect';
import type { Effect, Option } from 'effect';

import type { CommercePortalAuthAccountCreationUnavailable } from './account-creation-unavailable.ts';

interface CommercePortalAuthAccountCreationReconciliationResult {
  readonly providerSubjectId: string;
}

/**
 * Reconciles one exact governed account-creation invocation with the provider. A correlated account is returned once its
 * address is verified, or once this call sent its verification email because no earlier one had ever left. It never sends
 * a second one: while an earlier message may exist the reconciliation stays unavailable (#1616).
 */
export interface CommercePortalAuthAccountCreationReconciliation {
  readonly settleCreatedAccount: (input: {
    readonly ownerInvocationId: string;
  }) => Effect.Effect<
    Option.Option<CommercePortalAuthAccountCreationReconciliationResult>,
    CommercePortalAuthAccountCreationUnavailable
  >;
}

export class CommercePortalAuthAccountCreationReconciliationService extends Context.Service<
  CommercePortalAuthAccountCreationReconciliationService,
  CommercePortalAuthAccountCreationReconciliation
>()(
  '@app/commerce-customer-context/api/portal-auth/provider/account-creation-reconciliation-service/CommercePortalAuthAccountCreationReconciliationService',
) {}
