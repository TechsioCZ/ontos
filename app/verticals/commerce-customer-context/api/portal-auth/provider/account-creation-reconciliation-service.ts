import { Context } from 'effect';
import type { Effect, Option } from 'effect';

import type { CommercePortalAuthAccountCreationUnavailable } from './account-creation-unavailable.ts';

interface CommercePortalAuthAccountCreationReconciliationResult {
  readonly providerSubjectId: string;
  /** An unverified account is a settled fact waiting for its user, not an unknown effect. */
  readonly verified: boolean;
}

/**
 * Observes the account of one exact governed account-creation invocation, read-only (OD-4, #1616): the correlated
 * account and whether its address is verified. It never calls the provider and never sends a verification e-mail.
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
