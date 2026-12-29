import { TrustedPrincipalContextSchema } from '@app/core-runtime';
import type { OperationalScope, OwnerAuthorizationInput } from '@app/core-runtime';
import {
  preserveSystemPrincipalContextTrust,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import { DateTime, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { cartOwnerAuthorityPlan, cartTargetOwnerFacts } from '../../src/policies/cart-draft-authority.policy.ts';

const tenantId = '10000000-0000-4000-8000-000000000001';
const legalEntityId = '30000000-0000-4000-8000-000000000001';
const principalId = '20000000-0000-4000-8000-000000000001';
const cartId = '90000000-0000-4000-8000-000000000001';
const operationAt = DateTime.makeUnsafe(new Date('2026-11-03T09:00:00.000Z'));
const scope = {
  authContextRef: 'cart-overlay-test',
  authMethod: 'session',
  correlationId: 'cart-overlay-test',
  legalEntityId,
  principalId,
  tenantId,
} satisfies OperationalScope;
const { legalEntityId: _legalEntityId, ...tenantScope } = scope;
const cartRef = { moduleId: 'commerce.cart', resourceId: cartId, resourceType: 'commerce.cart.cart' };
const ownedCart = {
  moduleId: 'commerce.cart',
  resourceId: cartId,
  resourceType: 'commerce.cart.cart',
};

const ownerInput = (
  operationKey: string,
  operation: 'action' | 'read',
  overrides: Partial<OwnerAuthorizationInput> = {},
): OwnerAuthorizationInput => ({
  capabilityKey: `${operationKey}.capability`,
  operation,
  operationAt,
  operationKey,
  owningModuleKey: 'commerce.cart',
  scope,
  targets: [],
  ...overrides,
});

it('plans the exact Cart record a draft command must prove before it runs', () => {
  for (const operationKey of [
    'commerce.cart.revise-cart-draft',
    'commerce.cart.close-cart-draft',
    'commerce.cart.finalize-cart-candidate',
  ]) {
    expect(
      cartOwnerAuthorityPlan(ownerInput(operationKey, 'action', { ownerFacts: cartTargetOwnerFacts(cartRef) })),
    ).toStrictEqual({ kind: 'cart_write', resource: ownedCart });
  }
});

it('refuses a draft command that names no owned Cart record', () => {
  // Without owner facts the rule cannot name the Cart it must prove: the command is refused before
  // any owner work instead of being treated as a scope-wide grant.
  expect(cartOwnerAuthorityPlan(ownerInput('commerce.cart.revise-cart-draft', 'action'))).toStrictEqual({
    kind: 'denied',
  });
});

it('keeps population initialisation and population commands in their own scopes', () => {
  expect(
    cartOwnerAuthorityPlan(
      ownerInput('commerce.cart.initialize-population-authority', 'action', { scope: tenantScope }),
    ),
  ).toStrictEqual({ kind: 'initialization' });
  // Initialisation forbids a selected Legal Entity, and a draft is created in exactly one of them.
  expect(cartOwnerAuthorityPlan(ownerInput('commerce.cart.initialize-population-authority', 'action'))).toStrictEqual({
    kind: 'denied',
  });
  expect(cartOwnerAuthorityPlan(ownerInput('commerce.cart.create-cart-draft', 'action'))).toStrictEqual({
    kind: 'population',
  });
  expect(
    cartOwnerAuthorityPlan(ownerInput('commerce.cart.create-cart-draft', 'action', { scope: tenantScope })),
  ).toStrictEqual({ kind: 'denied' });
});

it('keeps the population read tenant-wide and both candidate reads bound to a verified gateway principal', () => {
  expect(
    cartOwnerAuthorityPlan(ownerInput('commerce.cart.api.open-selection-population', 'read', { scope: tenantScope })),
  ).toStrictEqual({ kind: 'population' });
  expect(cartOwnerAuthorityPlan(ownerInput('commerce.cart.api.open-selection-population', 'read'))).toStrictEqual({
    kind: 'denied',
  });
  // The paged V2 population read is admitted exactly as V1 is: Tenant-wide only.
  expect(
    cartOwnerAuthorityPlan(
      ownerInput('commerce.cart.api.open-selection-population-v2', 'read', { scope: tenantScope }),
    ),
  ).toStrictEqual({ kind: 'population' });
  expect(cartOwnerAuthorityPlan(ownerInput('commerce.cart.api.open-selection-population-v2', 'read'))).toStrictEqual({
    kind: 'denied',
  });
  // A plain session context carries no redeemed gateway provenance, so a candidate read is refused
  // rather than served on a bare session.
  for (const readKey of ['commerce.cart.api.final-cart-candidate', 'commerce.cart.api.preapproval-cart-observation']) {
    expect(cartOwnerAuthorityPlan(ownerInput(readKey, 'read'))).toStrictEqual({ kind: 'denied' });
  }
  expect(cartOwnerAuthorityPlan(ownerInput('commerce.cart.api.unknown', 'read'))).toStrictEqual({ kind: 'denied' });
});

it('refuses the reads of the Storefront API edge on a plain session context, as the candidate reads', () => {
  // The admitting case needs a redeemed gateway workload scope: the composed Cart journey proves it end to end.
  for (const readKey of [
    'commerce.cart.api.checkout-entry',
    'commerce.cart.api.current-cart',
    'commerce.cart.api.restore-cart',
    'commerce.cart.api.verify-purchase-candidate',
  ]) {
    expect(cartOwnerAuthorityPlan(ownerInput(readKey, 'read'))).toStrictEqual({ kind: 'denied' });
  }
});

it('admits every read of the Storefront API edge for the selected company of a verified gateway principal', () => {
  const trusted = trustVerifiedGatewayPrincipalContext(
    Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
      ...scope,
      authBindingId: '55555555-5555-4555-8555-555555555555',
      authMethod: 'api_key',
    }),
    'c'.repeat(64),
    undefined,
    { appId: 'commerce-storefront-api', buildMarker: 'test-build', principalId },
  );
  const verified: OperationalScope = preserveSystemPrincipalContextTrust(trusted, {
    ...trusted,
    correlationId: scope.correlationId,
  });
  for (const readKey of [
    'commerce.cart.api.checkout-entry',
    'commerce.cart.api.current-cart',
    'commerce.cart.api.delivery-offer-source',
    'commerce.cart.api.final-candidate-output',
    'commerce.cart.api.order-commitment-context',
    'commerce.cart.api.restore-cart',
    'commerce.cart.api.verify-purchase-candidate',
  ]) {
    expect(cartOwnerAuthorityPlan(ownerInput(readKey, 'read', { scope: verified })), readKey).toStrictEqual({
      kind: 'allowed',
    });
    expect(cartOwnerAuthorityPlan(ownerInput(readKey, 'read')), `${readKey} on a plain session`).toStrictEqual({
      kind: 'denied',
    });
  }
});

it('allows the transfer and the repeat Action only inside the selected Legal Entity', () => {
  for (const operationKey of ['commerce.cart.transfer-guest-cart', 'commerce.cart.repeat-order-into-cart']) {
    expect(cartOwnerAuthorityPlan(ownerInput(operationKey, 'action'))).toStrictEqual({ kind: 'allowed' });
    // the customer's authority is the purchasing context verified inside the handler, never a scope-wide grant
    expect(cartOwnerAuthorityPlan(ownerInput(operationKey, 'action', { scope: tenantScope }))).toStrictEqual({
      kind: 'denied',
    });
  }
});

it('requires a redeemed Order caller and selected seller for the personal submission read', () => {
  const key = 'commerce.cart.api.direct-submission';
  const plan = (appId: string, selected: OperationalScope, actorId = '55555555-5555-4555-8555-555555555556') => {
    const trusted = trustVerifiedGatewayPrincipalContext(
      Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
        ...selected,
        authBindingId: '55555555-5555-4555-8555-555555555555',
        authMethod: 'api_key',
      }),
      'c'.repeat(64),
      undefined,
      { appId, buildMarker: 'test-build', principalId: actorId },
    );
    const verified = preserveSystemPrincipalContextTrust(trusted, { ...trusted, correlationId: scope.correlationId });
    return cartOwnerAuthorityPlan(ownerInput(key, 'read', { scope: verified }));
  };
  expect(plan('commerce-order', scope)).toEqual({ kind: 'allowed' });
  expect(plan('commerce-order', scope, principalId)).toEqual({ kind: 'denied' });
  expect(plan('commerce-storefront-api', scope)).toEqual({ kind: 'denied' });
  expect(plan('commerce-order', tenantScope)).toEqual({ kind: 'denied' });
  expect(cartOwnerAuthorityPlan(ownerInput(key, 'read'))).toEqual({ kind: 'denied' });
});
