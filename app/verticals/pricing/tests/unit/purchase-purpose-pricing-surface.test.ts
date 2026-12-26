import type { OperationalScope } from '@app/core-runtime';
import { AuthenticationNamespaceIdSchema } from '@app/core-runtime/auth/external-identity-contracts';

import { trustVerifiedGatewayPrincipalContext } from '@app/core-runtime/auth/system-principal-context-provenance';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  getVerticalRuntimeActions,
  getVerticalRuntimeReads,
} from '../../../../packages/core-runtime/src/modules/runtime-registration.ts';
import { pricingManifest } from '../../vertical.manifest.ts';
import { pricingRegistration } from '../../vertical.registration.ts';
import { isStorefrontWorkloadVerification } from '../../src/services/purchase-purpose-verification-actor.ts';
import { purchasePurposeContextVerifyRequirements } from '../../src/integrations/purchase-purpose-context-verifier.ts';

/*
 * Two private-data admissions of the purchase-purpose price (E29 #898, ADR-0041): the Storefront API edge asks for the
 * whole-candidate price in one request, and the Cart verifies the terms it was given. Each states the amounts of a
 * customer's purchase. A change to this list changes who can learn them and needs its owner's security review (G1).
 */
const decodeActorOperation = Schema.decodeUnknownOption(
  Schema.Struct({
    accessActor: Schema.Struct({
      callers: Schema.Array(Schema.String),
      subject: Schema.String,
      subjectWorkloads: Schema.Array(Schema.String).pipe(Schema.optionalKey),
    }),
    entrypoint: Schema.Struct({ entrypointKey: Schema.String.pipe(Schema.brand('EntrypointKey')) }),
  }),
);

const admitted = () =>
  [...getVerticalRuntimeActions(pricingRegistration), ...getVerticalRuntimeReads(pricingRegistration)].flatMap(
    ({ descriptor }) =>
      Option.match(decodeActorOperation(descriptor), {
        onNone: () => [],
        onSome: ({ accessActor, entrypoint }) =>
          entrypoint.entrypointKey.includes('purchase-purpose-pricing')
            ? [{ ...accessActor, entrypointKey: entrypoint.entrypointKey }]
            : [],
      }),
  );

it('admits only the Storefront API edge to the whole-candidate price and only the Cart and TAX, acting for the Storefront workload, to its verification', () => {
  expect(admitted().toSorted((left, right) => left.entrypointKey.localeCompare(right.entrypointKey))).toStrictEqual([
    {
      callers: ['commerce-storefront-api'],
      entrypointKey: 'commerce.pricing.api.purchase-purpose-pricing',
      subject: 'identity',
      subjectWorkloads: ['commerce.storefront-client'],
    },
    {
      callers: ['commerce-cart', 'tax'],
      entrypointKey: 'commerce.pricing.api.purchase-purpose-pricing-verification',
      subject: 'identity',
      subjectWorkloads: ['commerce.storefront-client'],
    },
  ]);
});

it('declares the one question each Read asks Customer Context in the manifest, so an undeclared call cannot be made', () => {
  const operations = pricingManifest.requirements?.operations ?? [];
  for (const key of Object.values(purchasePurposeContextVerifyRequirements)) {
    const declared = operations.filter((operation) => 'key' in operation && operation.key === key);
    expect(declared).toHaveLength(1);
    expect(declared[0]?.provider.entrypointKey).toBe('commerce.customer-context.api.verify-purchase-purpose-context');
  }
});

const commerceNamespace = Schema.decodeSync(AuthenticationNamespaceIdSchema)('ontos.commerce.portal.better-auth.v1');
const storefrontClient: OperationalScope = {
  authBindingId: '33333333-3333-4333-8333-333333333333',
  authContextRef: 'api-key:storefront-client',
  authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
  authMethod: 'api_key',
  correlationId: 'pricing-verification-surface',
  legalEntityId: '44444444-4444-4444-8444-444444444444',
  principalId: '22222222-2222-4222-8222-222222222222',
  tenantId: '11111111-1111-4111-8111-111111111111',
};
const relayedBy = (appId: string, subject: OperationalScope = storefrontClient) =>
  trustVerifiedGatewayPrincipalContext({ ...subject }, 'c'.repeat(64), undefined, {
    appId,
    buildMarker: 'test-build',
    principalId: subject.principalId,
  });

it('lets only the Cart and TAX acting for the managed storefront client verify terms, and refuses every other caller and subject', () => {
  expect(isStorefrontWorkloadVerification(relayedBy('commerce-cart'))).toBe(true);
  expect(isStorefrontWorkloadVerification(relayedBy('tax'))).toBe(true);
  expect(isStorefrontWorkloadVerification(relayedBy('commerce-storefront-api'))).toBe(false);
  expect(isStorefrontWorkloadVerification(relayedBy('pricing'))).toBe(false);
  expect(isStorefrontWorkloadVerification(storefrontClient)).toBe(false);
  // a signed-in customer's session relayed by the Cart or TAX is not the storefront client
  const customerSession = {
    ...storefrontClient,
    authenticationNamespaceId: commerceNamespace,
    authMethod: 'session' as const,
  };
  expect(isStorefrontWorkloadVerification(relayedBy('commerce-cart', customerSession))).toBe(false);
  expect(isStorefrontWorkloadVerification(relayedBy('tax', customerSession))).toBe(false);
});
