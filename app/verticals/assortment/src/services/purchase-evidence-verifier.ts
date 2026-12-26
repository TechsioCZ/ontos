/**
 * The consumers that verify a PURCHASE evidence this owner issued (E29 #1953, ADR-0041): the Cart and Availability,
 * each acting for the managed storefront client (an API-key subject). They are person callers of this Read, not
 * registered workloads: a relayed customer, a Commerce Portal session and every other module are never a verifier.
 */
import { ReadPermissionDenied } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { readVerifiedGatewayActor } from '@app/core-runtime/auth/system-principal-context-provenance';
import { Effect } from 'effect';

export const PURCHASE_EVIDENCE_VERIFIER_APPS = ['commerce-cart', 'availability'] as const;

export const isPurchaseEvidenceVerifier = (scope: OperationalScope): boolean => {
  const appId = readVerifiedGatewayActor(scope)?.appId;
  return scope.authMethod === 'api_key' && PURCHASE_EVIDENCE_VERIFIER_APPS.some((verifier) => verifier === appId);
};

/** Refuses before any read when the acting module is not a verifier or the subject is not the storefront client. */
export const requirePurchaseEvidenceVerifier = (scope: OperationalScope): Effect.Effect<void, ReadPermissionDenied> =>
  isPurchaseEvidenceVerifier(scope)
    ? Effect.void
    : Effect.fail(
        new ReadPermissionDenied({
          code: 'read_permission_denied',
          reason: 'Only the Cart and Availability, acting for the storefront client, verify a purchase evidence',
        }),
      );
