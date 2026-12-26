import type { OperationalScope } from '@app/core-runtime';
import { COMMERCE_PORTAL_AUTHENTICATION_NAMESPACE_ID } from '@app/commerce-customer-context-contracts/portal-session';
import type {
  PurchasePurposeContextRequest,
  PurchasePurposeScope,
} from '@app/commerce-customer-context-contracts/domain/purchase-purpose-context';
import { Effect } from 'effect';
import type { IssuePurchaseEligibilityRequest } from '@app/assortment-contracts/issue-purchase-eligibility';

import { admitPurchaseCandidate } from '../../src/services/purchase-admission.service.ts';
import { issuePurchaseEligibility } from '../../src/services/purchase-evidence-issuance.service.ts';
import type { PurchaseEvidencePorts } from '../../src/services/purchase-evidence-issuance.service.ts';

/**
 * A scope as the signed-in customer's own Commerce Portal session reaches the admission Read on its first hop (E29 Q2):
 * the customer's own Principal, never the workload's, and no verified gateway actor (no module acts for the customer).
 */
export const asPortalCustomer = <Scope extends OperationalScope>(scope: Scope, principalId: string): Scope => ({
  ...scope,
  authBindingId: '44444444-4444-4444-8444-444444444444',
  authContextRef: 'portal-session:fictional',
  authenticationNamespaceId: COMMERCE_PORTAL_AUTHENTICATION_NAMESPACE_ID,
  authMethod: 'session' as const,
  principalId,
});

interface AdmissionPorts {
  readonly inTransaction: PurchaseEvidencePorts['inTransaction'];
  readonly scope: OperationalScope;
}

/** The customer's own admission of this claim's candidate and context, when the holder is a signed-in Principal. */
export const admitHolder = (ports: AdmissionPorts, claim: PurchasePurposeContextRequest, contextRef: string) => {
  const { holder }: PurchasePurposeScope = claim.scope;
  return holder.kind === 'GUEST'
    ? Effect.void
    : ports.inTransaction(({ transaction }) =>
        admitPurchaseCandidate(
          { candidateDigest: claim.candidateDigest, contextRef },
          { scope: asPortalCustomer(ports.scope, holder.principalId), transaction },
        ),
      );
};

/** The first hop as the edge runs it: the signed-in customer's own admission first, then the workload's decision. */
export const issueAfterAdmission = (input: IssuePurchaseEligibilityRequest, ports: PurchaseEvidencePorts) =>
  Effect.andThen(admitHolder(ports, input.claim, input.contextRef), issuePurchaseEligibility(input, ports));
