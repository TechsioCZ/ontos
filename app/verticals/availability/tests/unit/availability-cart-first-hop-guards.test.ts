import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime';
import { trustVerifiedGatewayPrincipalContext } from '@app/core-runtime/auth/system-principal-context-provenance';
import { Effect, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { AvailabilityPurchaseContextSchema } from '@app/availability-contracts/current-availability-values';
import { VerifyPurchasePurposeContextResponseSchema } from '@app/commerce-customer-context-contracts/verify-purchase-purpose-context';
import type { VerifyPurchasePurposeContextResponse } from '@app/commerce-customer-context-contracts/verify-purchase-purpose-context';
import { prepareCartAvailability } from '../../src/services/availability-cart-preparation.service.ts';
import type { CartPreparationPorts } from '../../src/services/availability-cart-preparation.service.ts';
import {
  claimMatchesOperation,
  isCartEvidenceVerifier,
  requireCartEvidenceVerifier,
} from '../../src/services/availability-cart-verifier.ts';
import { makeCurrentnessInput } from '../support/availability-currentness.ts';
import { cartInputOf, preparationRequest, purchaseContext, seller } from '../support/availability-cart-preparation.ts';

/*
 * The first hop and the verification of a Cart availability reference decide only for the Tenant, company and Storefront
 * of the operation itself; only the Cart acting for the storefront client verifies; a context another owner refused is
 * a refusal, never an outage (E29 #1954).
 */
const asked = Schema.decodeUnknownSync(AvailabilityPurchaseContextSchema)(purchaseContext);
const { claim } = asked;
const principal = (authMethod: 'api_key' | 'session') =>
  Schema.decodeSync(TrustedPrincipalContextSchema)({
    authBindingId: '10000000-0000-4000-8000-000000000001',
    authContextRef: 'api-key:storefront-client',
    authenticationNamespaceId: 'ontos.staff.better-auth.v1',
    authMethod,
    legalEntityId: seller,
    principalId: '22222222-2222-4222-8222-222222222222',
    tenantId: claim.scope.tenantId,
  });
const principalOf = (authMethod: 'api_key' | 'session', trustedStorefrontId: string) => ({
  ...principal(authMethod),
  correlationId: 'cart-verifier',
  trustedStorefrontId,
});
const relayedBy = (
  appId: string,
  authMethod: 'api_key' | 'session' = 'api_key',
  trustedStorefrontId: string = claim.scope.storefrontId,
): OperationalScope =>
  trustVerifiedGatewayPrincipalContext(principalOf(authMethod, trustedStorefrontId), 'c'.repeat(64), undefined, {
    appId,
    buildMarker: 'test-build',
    principalId: '33333333-3333-4333-8333-333333333333',
  });
const relayedWithoutStorefront = (appId: string): OperationalScope =>
  trustVerifiedGatewayPrincipalContext(
    { ...principal('api_key'), correlationId: 'cart-verifier' },
    'c'.repeat(64),
    undefined,
    {
      appId,
      buildMarker: 'test-build',
      principalId: '33333333-3333-4333-8333-333333333333',
    },
  );

it('treats only the Cart, acting for the storefront client, as the verifier', () => {
  expect(isCartEvidenceVerifier(relayedBy('commerce-cart'))).toBe(true);
  for (const appId of ['availability', 'assortment', 'pricing', 'commerce-storefront-api']) {
    expect(isCartEvidenceVerifier(relayedBy(appId))).toBe(false);
  }
  expect(isCartEvidenceVerifier(relayedBy('commerce-cart', 'session'))).toBe(false);
  expect(isCartEvidenceVerifier({ ...principal('api_key'), correlationId: 'plain' })).toBe(false);
});

it.effect('refuses a caller that is not the Cart before any read', () =>
  Effect.gen(function* refusal() {
    const refused = yield* requireCartEvidenceVerifier(relayedBy('pricing')).pipe(Effect.flip);
    expect(refused.code).toBe('read_permission_denied');
    yield* requireCartEvidenceVerifier(relayedBy('commerce-cart'));
  }),
);

it('refuses a claim that names another Tenant, company or Storefront than the operation carries', () => {
  const scope = relayedBy('commerce-cart');
  expect(claimMatchesOperation(claim.scope, scope)).toBe(true);
  expect(claimMatchesOperation({ ...claim.scope, storefrontId: '44444444-4444-4444-8444-444444444445' }, scope)).toBe(
    false,
  );
  expect(
    claimMatchesOperation({ ...claim.scope, sellingLegalEntityId: '66666666-6666-4666-8666-666666666666' }, scope),
  ).toBe(false);
  expect(claimMatchesOperation({ ...claim.scope, tenantId: '77777777-7777-4777-8777-777777777777' }, scope)).toBe(
    false,
  );
  expect(claimMatchesOperation(claim.scope, relayedWithoutStorefront('commerce-cart'))).toBe(false);
});

const refusedByOwner = (outcome: typeof VerifyPurchasePurposeContextResponseSchema.Encoded) =>
  Schema.decodeUnknownSync(VerifyPurchasePurposeContextResponseSchema)(outcome);

const preparation = (verifyOutcome: Option.Option<VerifyPurchasePurposeContextResponse>, scope: OperationalScope) => {
  const ports: CartPreparationPorts = {
    decide: () => Effect.die('nothing is decided for a refused claim'),
    inTransaction: () => Effect.die('nothing is stored for a refused claim'),
    scope,
    verifyContext: () => Effect.succeed(verifyOutcome),
  };
  const input = cartInputOf(makeCurrentnessInput(['5'], '6'));
  return prepareCartAvailability({ ...preparationRequest(input, ['6']), purchaseContext: asked }, ports).pipe(
    Effect.flip,
  );
};

it.effect('refuses, before any owner is asked, a first-hop claim of another Storefront than the trusted one', () =>
  Effect.gen(function* otherStorefront() {
    const refused = yield* preparation(
      Option.none(),
      relayedBy('commerce-storefront-api', 'api_key', '44444444-4444-4444-8444-444444444445'),
    );
    expect(refused.code).toBe('read_permission_denied');
  }),
);

it.effect('carries a context the owner refused as a refusal, never as an outage', () =>
  Effect.gen(function* refusals() {
    const outcomes: readonly (typeof VerifyPurchasePurposeContextResponseSchema.Encoded)[] = [
      { _tag: 'PURCHASE_CONTEXT_MISMATCH', reason: 'CANDIDATE_MISMATCH' },
      { _tag: 'PURCHASE_CONTEXT_NOT_AUTHORIZED', reason: 'PERMISSION_NOT_HELD' },
    ];
    for (const outcome of outcomes) {
      const refused = yield* preparation(Option.some(refusedByOwner(outcome)), relayedBy('commerce-storefront-api'));
      expect(refused.code).toBe('read_permission_denied');
    }
  }),
);
