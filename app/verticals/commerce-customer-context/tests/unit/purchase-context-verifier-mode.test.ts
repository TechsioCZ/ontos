import type { OperationalScope } from '@app/core-runtime';
import { AuthenticationNamespaceIdSchema } from '@app/core-runtime/auth/external-identity-contracts';
import { trustVerifiedGatewayPrincipalContext } from '@app/core-runtime/auth/system-principal-context-provenance';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { isPurchaseContextVerifier } from '../../src/services/purchase-purpose-context-production.ts';

const sellingLegalEntityId = '44444444-4444-4444-8444-444444444444';
const tenantId = '11111111-1111-4111-8111-111111111111';
const principalId = '22222222-2222-4222-8222-222222222222';
const commerceNamespace = Schema.decodeSync(AuthenticationNamespaceIdSchema)('ontos.commerce.portal.better-auth.v1');
const storefrontClient: OperationalScope = {
  authBindingId: '33333333-3333-4333-8333-333333333333',
  authContextRef: 'api-key:storefront-client',
  authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
  authMethod: 'api_key',
  correlationId: 'verifier-mode',
  legalEntityId: sellingLegalEntityId,
  principalId,
  tenantId,
};
const relayedBy = (appId: string, subject: OperationalScope = storefrontClient) =>
  trustVerifiedGatewayPrincipalContext({ ...subject }, 'c'.repeat(64), undefined, {
    appId,
    buildMarker: 'test-build',
    principalId,
  });

it('treats only a verifying owner acting for the managed storefront client as a verifier', () => {
  for (const appId of ['commerce-cart', 'pricing', 'assortment', 'availability', 'tax', 'promotion']) {
    expect(isPurchaseContextVerifier(relayedBy(appId))).toBe(true);
  }
  expect(isPurchaseContextVerifier(relayedBy('symmy-integration'))).toBe(false);
  expect(isPurchaseContextVerifier(relayedBy('commerce-storefront-api'))).toBe(false);
});

it('never treats a relayed customer session or a call without a verified actor as a verifier', () => {
  expect(isPurchaseContextVerifier(storefrontClient)).toBe(false);
  expect(
    isPurchaseContextVerifier(
      relayedBy('commerce-cart', {
        ...storefrontClient,
        authenticationNamespaceId: commerceNamespace,
        authMethod: 'session',
      }),
    ),
  ).toBe(false);
});
