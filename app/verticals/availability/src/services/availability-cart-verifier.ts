/**
 * The one consumer that verifies an issued Cart availability reference (E29 #1954, ADR-0041): the Cart, acting for the
 * managed storefront client (an API-key subject). A relayed customer, a Commerce Portal session and every other module
 * are never a verifier.
 */
import { ReadPermissionDenied } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { readVerifiedGatewayActor } from '@app/core-runtime/auth/system-principal-context-provenance';
import { Effect } from 'effect';

export const CART_VERIFIER_APP = 'commerce-cart' as const;

export const isCartEvidenceVerifier = (scope: OperationalScope): boolean =>
  readVerifiedGatewayActor(scope)?.appId === CART_VERIFIER_APP && scope.authMethod === 'api_key';

/** Refuses before any read when the acting module is not the Cart or the subject is not the storefront client. */
export const requireCartEvidenceVerifier = (scope: OperationalScope): Effect.Effect<void, ReadPermissionDenied> =>
  isCartEvidenceVerifier(scope)
    ? Effect.void
    : Effect.fail(
        new ReadPermissionDenied({
          code: 'read_permission_denied',
          reason: 'Only the Cart, acting for the storefront client, verifies Availability evidence',
        }),
      );

/** The Tenant, company and Storefront a purchase-purpose claim names, against the ones the operation itself carries. */
export const claimMatchesOperation = (
  claimScope: {
    readonly sellingLegalEntityId: string;
    readonly storefrontId: string;
    readonly tenantId: string;
  },
  scope: OperationalScope,
): boolean =>
  claimScope.tenantId === scope.tenantId &&
  claimScope.sellingLegalEntityId === scope.legalEntityId &&
  claimScope.storefrontId === scope.trustedStorefrontId;
