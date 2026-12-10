import { Context } from 'effect';
import type { Effect, Option } from 'effect';

import type { CommercePortalAuthAccountCreationUnavailable } from './account-creation-unavailable.ts';

interface CommercePortalAuthAccountCreationReconciliationResult {
  readonly providerSubjectId: string;
}

/**
 * Observes the account of one exact governed account-creation invocation, read-only (OD-4, #1616). A correlated account is
 * returned once its address is verified; until then the reconciliation is unavailable. It never calls the provider and
 * never sends a verification e-mail.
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
