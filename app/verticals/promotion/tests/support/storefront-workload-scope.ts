import type { OperationalScope } from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { trustVerifiedGatewayPrincipalContext } from '@app/core-runtime/auth/system-principal-context-provenance';

/**
 * A scope as the Commerce Storefront API's workload reaches Promotion's Voucher Code resolution (E29 D2): the managed storefront
 * client's API key relayed by `commerce-storefront-api`, for a Guest and for a signed-in customer alike. The Principal it
 * keeps is the workload's own, never the holder of the context.
 */
export const asStorefrontWorkload = <Scope extends OperationalScope>(scope: Scope): Scope =>
  trustVerifiedGatewayPrincipalContext(
    {
      ...scope,
      authBindingId: '33333333-3333-4333-8333-333333333333',
      authContextRef: 'api-key:storefront-client',
      authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
      authMethod: 'api_key' as const,
    },
    'c'.repeat(64),
    undefined,
    { appId: 'commerce-storefront-api', buildMarker: 'test-build', principalId: scope.principalId },
  );
