import type { OperationalScope } from '@app/core-runtime';
import { ReadPermissionDenied, readVerifiedGatewayActor } from '@app/core-runtime';
import { Effect } from 'effect';

import type { ResolveCommerceMarketRequest } from '../../shared/apis/resolve-commerce-market.ts';

export const guestDiscoveryWorkload = 'commerce.storefront.guest-discovery';

export const validateGuestDiscoveryScope = (input: ResolveCommerceMarketRequest, scope: OperationalScope) => {
  if (scope.authMethod !== 'oauth_client') {
    return Effect.void;
  }
  const seller = input.sellingLegalEntityRestriction;
  if (
    readVerifiedGatewayActor(scope)?.appId !== 'commerce-customer-context' ||
    input.subject?.kind !== 'GUEST' ||
    input.channel !== 'B2C' ||
    scope.trustedStorefrontChannel !== 'B2C' ||
    input.storefrontRef.tenantId !== scope.tenantId ||
    input.storefrontRef.appId !== scope.trustedStorefrontId ||
    seller === undefined ||
    seller.tenantId !== scope.tenantId ||
    seller.resourceId !== scope.legalEntityId ||
    (input.explicitSelection !== undefined &&
      (input.explicitSelection.sellingLegalEntityRef.tenantId !== scope.tenantId ||
        input.explicitSelection.sellingLegalEntityRef.resourceId !== seller.resourceId)) ||
    (input.bootstrapDefault !== undefined &&
      (input.bootstrapDefault.sellingLegalEntityRef.tenantId !== scope.tenantId ||
        input.bootstrapDefault.sellingLegalEntityRef.resourceId !== seller.resourceId))
  ) {
    return Effect.fail(
      new ReadPermissionDenied({
        code: 'read_permission_denied',
        reason: 'Guest discovery must match the signed B2C Storefront and seller scope',
      }),
    );
  }
  return Effect.void;
};
