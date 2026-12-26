import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { trustVerifiedGatewayPrincipalContext } from '@app/core-runtime/auth/system-principal-context-provenance';
import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  isPurchaseEvidenceVerifier,
  requirePurchaseEvidenceVerifier,
} from '../../src/services/purchase-evidence-verifier.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const principal = (authMethod: 'api_key' | 'session') =>
  Schema.decodeSync(TrustedPrincipalContextSchema)({
    authBindingId: '10000000-0000-4000-8000-000000000001',
    authContextRef: 'api-key:storefront-client',
    authenticationNamespaceId: 'ontos.staff.better-auth.v1',
    authMethod,
    legalEntityId: '44444444-4444-4444-8444-444444444444',
    principalId: '22222222-2222-4222-8222-222222222222',
    tenantId,
  });
const relayedBy = (appId: string, authMethod: 'api_key' | 'session' = 'api_key'): OperationalScope =>
  trustVerifiedGatewayPrincipalContext(
    { ...principal(authMethod), correlationId: 'verifier-mode' },
    'c'.repeat(64),
    undefined,
    { appId, buildMarker: 'test-build', principalId: '33333333-3333-4333-8333-333333333333' },
  );

it('treats only the Cart and Availability, acting for the storefront client, as verifiers', () => {
  expect(isPurchaseEvidenceVerifier(relayedBy('commerce-cart'))).toBe(true);
  expect(isPurchaseEvidenceVerifier(relayedBy('availability'))).toBe(true);
  for (const appId of ['pricing', 'tax', 'commerce-storefront-api', 'assortment', 'symmy-integration']) {
    expect(isPurchaseEvidenceVerifier(relayedBy(appId))).toBe(false);
  }
});

it('never treats a relayed customer session or a caller without a verified acting module as a verifier', () => {
  expect(isPurchaseEvidenceVerifier(relayedBy('commerce-cart', 'session'))).toBe(false);
  expect(isPurchaseEvidenceVerifier(relayedBy('availability', 'session'))).toBe(false);
  expect(isPurchaseEvidenceVerifier({ ...principal('api_key'), correlationId: 'plain' })).toBe(false);
});

it.effect('refuses a non-verifier before any read', () =>
  Effect.gen(function* refusal() {
    const refused = yield* requirePurchaseEvidenceVerifier(relayedBy('pricing')).pipe(Effect.flip);
    expect(refused.code).toBe('read_permission_denied');
    yield* requirePurchaseEvidenceVerifier(relayedBy('commerce-cart'));
  }),
);
