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
import { isCartStorefrontWorkloadVerification } from '../../src/services/purchase-purpose-verification-actor.ts';
import { taxManifest } from '../../vertical.manifest.ts';
import { taxRegistration } from '../../vertical.registration.ts';

/*
 * Two private-data admissions of the purchase-purpose Tax (E29 #892, ADR-0041, AD-1 step 3): the Storefront API edge asks
 * the merchandise Tax of a candidate, and the Cart, acting for the Storefront workload, verifies the Tax it was given.
 * A change to this list changes who can learn a customer's Tax and needs its owner's security review.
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
  [...getVerticalRuntimeActions(taxRegistration), ...getVerticalRuntimeReads(taxRegistration)].flatMap(
    ({ descriptor }) =>
      Option.match(decodeActorOperation(descriptor), {
        onNone: () => [],
        onSome: ({ accessActor, entrypoint }) =>
          entrypoint.entrypointKey.includes('purchase-purpose-tax')
            ? [{ ...accessActor, entrypointKey: entrypoint.entrypointKey }]
            : [],
      }),
  );

it('admits only the Storefront API edge to the merchandise Tax and only the Cart, for the Storefront workload, to its verification', () => {
  expect(admitted().toSorted((left, right) => left.entrypointKey.localeCompare(right.entrypointKey))).toStrictEqual([
    {
      callers: ['commerce-storefront-api'],
      entrypointKey: 'commerce.tax.api.purchase-purpose-tax',
      subject: 'identity',
      subjectWorkloads: ['commerce.storefront-client'],
    },
    {
      callers: ['commerce-cart'],
      entrypointKey: 'commerce.tax.api.purchase-purpose-tax-verification',
      subject: 'identity',
      subjectWorkloads: ['commerce.storefront-client'],
    },
  ]);
});

it('declares each question to an owner as a declared operation of the manifest: Pricing, Catalog and Core, and nothing else', () => {
  const operations = taxManifest.requirements?.operations ?? [];
  const byKey = new Map(operations.map((operation) => [operation.key, operation.provider.entrypointKey] as const));
  expect([...byKey].toSorted(([left], [right]) => left.localeCompare(right))).toStrictEqual([
    [
      'commerce.tax.requirement.purchase-purpose-gross-basis-catalog-category',
      'commerce.catalog.api.catalog-tax-category',
    ],
    [
      'commerce.tax.requirement.purchase-purpose-gross-basis-pricing-verify',
      'commerce.pricing.api.purchase-purpose-pricing-verification',
    ],
    [
      'commerce.tax.requirement.purchase-purpose-gross-basis-seller-place',
      'core.identity.api.legal-entity-registration-country',
    ],
    ['commerce.tax.requirement.purchase-purpose-tax-catalog-category', 'commerce.catalog.api.catalog-tax-category'],
    [
      'commerce.tax.requirement.purchase-purpose-tax-pricing-verify',
      'commerce.pricing.api.purchase-purpose-pricing-verification',
    ],
    [
      'commerce.tax.requirement.purchase-purpose-tax-seller-place',
      'core.identity.api.legal-entity-registration-country',
    ],
    [
      'commerce.tax.requirement.purchase-purpose-tax-verification-catalog-category',
      'commerce.catalog.api.catalog-tax-category',
    ],
    [
      'commerce.tax.requirement.purchase-purpose-tax-verification-pricing-verify',
      'commerce.pricing.api.purchase-purpose-pricing-verification',
    ],
    [
      'commerce.tax.requirement.purchase-purpose-tax-verification-seller-place',
      'core.identity.api.legal-entity-registration-country',
    ],
  ]);
  expect(taxManifest.registeredWorkloadCalls ?? []).toHaveLength(0);
  // Catalog's category is the Tenant's: TAX relays the storefront client without a company; Core's runs in-process.
  for (const operation of operations) {
    const callers = 'callers' in operation ? operation.callers : undefined;
    if (operation.provider.moduleId === 'commerce.catalog') {
      expect(callers).toStrictEqual([{ kind: 'person', legalEntityScope: 'tenant' }]);
    }
    if (operation.provider.moduleId === 'core.identity') {
      expect(callers).toBeUndefined();
    }
  }
});

const commerceNamespace = Schema.decodeSync(AuthenticationNamespaceIdSchema)('ontos.commerce.portal.better-auth.v1');
const storefrontClient: OperationalScope = {
  authBindingId: '33333333-3333-4333-8333-333333333333',
  authContextRef: 'api-key:storefront-client',
  authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
  authMethod: 'api_key',
  correlationId: 'tax-verification-surface',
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

it('lets only the Cart acting for the managed storefront client verify, and refuses every other caller and subject', () => {
  expect(isCartStorefrontWorkloadVerification(relayedBy('commerce-cart'))).toBe(true);
  // another module, the Storefront edge itself, TAX's own Pricing question's source, and no verified actor
  expect(isCartStorefrontWorkloadVerification(relayedBy('tax'))).toBe(false);
  expect(isCartStorefrontWorkloadVerification(relayedBy('commerce-storefront-api'))).toBe(false);
  expect(isCartStorefrontWorkloadVerification(storefrontClient)).toBe(false);
  // a signed-in customer's session relayed by the Cart is not the storefront client
  expect(
    isCartStorefrontWorkloadVerification(
      relayedBy('commerce-cart', {
        ...storefrontClient,
        authenticationNamespaceId: commerceNamespace,
        authMethod: 'session',
      }),
    ),
  ).toBe(false);
});
