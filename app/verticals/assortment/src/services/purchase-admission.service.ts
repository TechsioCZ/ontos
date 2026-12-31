import {
  ReadPermissionDenied,
  readVerifiedGatewayActor,
  trustedNowAtLatest,
  trustedNowAtEarliest,
} from '@app/core-runtime';
import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { COMMERCE_PORTAL_AUTHENTICATION_NAMESPACE_ID } from '@app/commerce-customer-context-contracts/portal-session';
import type { AdmitPurchaseCandidateRequest } from '@app/assortment-contracts/admit-purchase-candidate';
import { DateTime, Effect } from 'effect';

import { assortmentMeaningFingerprint } from './policy-administration.service.ts';
import { hasLivePurchaseAdmission, upsertPurchaseAdmission } from './purchase-admission.repository.ts';

/** How long one admission stands: the Cart composition it belongs to is one request, never a session. */
export const PURCHASE_ADMISSION_SECONDS = 300;

/** The one transaction of an admission: its executor and trusted scope. */
export interface PurchaseAdmissionTransaction {
  readonly scope: OperationalScope;
  readonly transaction: ScopedTransactionExecutor;
}

/** The hash an admission keeps of the context reference, which it never keeps itself. */
export const purchaseContextRefHash = (contextRef: string): string => assortmentMeaningFingerprint({ contextRef });

const denied = (reason: string) => new ReadPermissionDenied({ code: 'read_permission_denied', reason });

/** The Tenant, company and Storefront an admission is for. All three come from the authenticated operation. */
type AdmissionScope = OperationalScope & { readonly legalEntityId: string; readonly trustedStorefrontId: string };

/**
 * Refuses before anything is read or written unless the caller is a Commerce Portal customer session of its own, for a
 * trusted company and Storefront. The customer's first hop (relayed by the Storefront API edge) states no verified
 * gateway actor, so the Read's own access declaration is the customer's granted capability. A workload, a staff session
 * and every module acting for a customer are refused.
 */
export const requirePortalCustomerAdmission = (
  scope: OperationalScope,
): Effect.Effect<AdmissionScope, ReadPermissionDenied> => {
  const { legalEntityId, trustedStorefrontId } = scope;
  return readVerifiedGatewayActor(scope) === undefined &&
    scope.authMethod === 'session' &&
    scope.authenticationNamespaceId === COMMERCE_PORTAL_AUTHENTICATION_NAMESPACE_ID &&
    legalEntityId !== undefined &&
    trustedStorefrontId !== undefined
    ? Effect.succeed({ ...scope, legalEntityId, trustedStorefrontId })
    : Effect.fail(denied('Only the signed-in customer, in its own session, admits a purchase candidate'));
};

/** Records that the authenticated customer, and no one else, asks for this candidate and context. */
export const admitPurchaseCandidate = Effect.fn('AssortmentPurchaseAdmission.admit')(function* admit(
  input: AdmitPurchaseCandidateRequest,
  { scope, transaction }: PurchaseAdmissionTransaction,
) {
  const admitted = yield* requirePortalCustomerAdmission(scope);
  const now = yield* trustedNowAtEarliest;
  const validUntil = DateTime.add(now, { seconds: PURCHASE_ADMISSION_SECONDS });
  yield* upsertPurchaseAdmission(
    transaction,
    admitted,
    {
      candidateDigest: input.candidateDigest,
      contextRefHash: purchaseContextRefHash(input.contextRef),
      principalId: admitted.principalId,
      storefrontId: admitted.trustedStorefrontId,
    },
    validUntil,
  );
  return { status: 'ADMITTED' as const, validUntil };
});

/**
 * Whether this verified holder's own admission of exactly this candidate and context is still current, for the Tenant,
 * company and Storefront of the operation itself.
 */
export const isPurchaseAdmitted = Effect.fn('AssortmentPurchaseAdmission.check')(function* check(
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  admitted: { readonly candidateDigest: string; readonly contextRef: string; readonly principalId: string },
) {
  const { legalEntityId, trustedStorefrontId } = scope;
  if (legalEntityId === undefined || trustedStorefrontId === undefined) {
    return false;
  }
  return yield* hasLivePurchaseAdmission(
    transaction,
    { ...scope, legalEntityId },
    {
      candidateDigest: admitted.candidateDigest,
      contextRefHash: purchaseContextRefHash(admitted.contextRef),
      principalId: admitted.principalId,
      storefrontId: trustedStorefrontId,
    },
    yield* trustedNowAtLatest,
  );
});
