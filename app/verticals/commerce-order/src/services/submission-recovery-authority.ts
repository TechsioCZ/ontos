import type { DirectSubmissionRequest } from '@app/commerce-cart-finalization-contracts/direct-submission';
import {
  COMMERCE_AUTHENTICATION_NAMESPACE_ID,
  CommerceSessionReferenceSchema,
} from '@app/commerce-customer-context/portal-auth/contracts';
import { isVerifiedGatewayPrincipalContext, readVerifiedGatewayActor } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { Schema } from 'effect';

export const storefrontCaller = 'commerce-storefront-api';
export const isPortalSession = (scope: OperationalScope) =>
  scope.authMethod === 'session' && scope.authenticationNamespaceId === COMMERCE_AUTHENTICATION_NAMESPACE_ID;

// A signed-in buyer presents a first-hop Shell assertion. Guests arrive through the Storefront actor.
// The current Cart receipt and stored buyer are checked separately before any number can be returned.
export const canRecoverSubmission = (scope: OperationalScope, cart: DirectSubmissionRequest['scope']) => {
  const { holder } = cart;
  if (
    !isVerifiedGatewayPrincipalContext(scope) ||
    scope.tenantId !== cart.tenantId ||
    scope.legalEntityId !== cart.sellingLegalEntityId ||
    scope.trustedStorefrontId !== cart.storefrontId ||
    (holder.kind === 'PRINCIPAL' && holder.principalId !== scope.principalId)
  ) {
    return false;
  }
  const actor = readVerifiedGatewayActor(scope);
  if (actor === undefined) {
    return (
      holder.kind === 'PRINCIPAL' &&
      isPortalSession(scope) &&
      Schema.is(CommerceSessionReferenceSchema)(scope.authContextRef)
    );
  }
  return (
    (actor.appId === 'commerce-order' || actor.appId === storefrontCaller) && actor.principalId !== scope.principalId
  );
};
