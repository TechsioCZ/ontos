import type { OperationalScope } from '@app/core-runtime';
import { AuthenticationNamespaceIdSchema } from '@app/core-runtime/auth/external-identity-contracts';
import { trustVerifiedGatewayPrincipalContext } from '@app/core-runtime/auth/system-principal-context-provenance';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { getVerticalRuntimeReads } from '../../../../packages/core-runtime/src/modules/runtime-registration.ts';
import {
  isAssortmentPurchaseCaller,
  purchaseCustomerGroupMembershipSetRead,
} from '../../src/api/purchase-customer-group-membership-set.read.ts';
import { commerceCustomerContextRegistration } from '../../vertical.registration.ts';

/*
 * Assortment reads the effective Customer Group memberships of a Customer Profile for its PURCHASE decision, acting for
 * the storefront client (E29 #1952). That is a private-data admission: no other caller, no relayed customer and no
 * staff session may reach it, and no other Customer Context read is admitted to Assortment for it.
 */
const decodeActorOperation = Schema.decodeUnknownOption(
  Schema.Struct({
    accessActor: Schema.Struct({
      callers: Schema.Array(Schema.String),
      subject: Schema.String,
      subjectWorkloads: Schema.optionalKey(Schema.Array(Schema.String)),
    }),
    entrypoint: Schema.Struct({ entrypointKey: Schema.String.pipe(Schema.brand('EntrypointKey')) }),
  }),
);

it('admits exactly Assortment, acting for the storefront client, to the membership read', () => {
  const admitted = getVerticalRuntimeReads(commerceCustomerContextRegistration).flatMap(({ descriptor }) =>
    Option.match(decodeActorOperation(descriptor), {
      onNone: () => [],
      onSome: ({ accessActor, entrypoint }) =>
        accessActor.callers.includes('assortment') ? [`${entrypoint.entrypointKey} ${accessActor.subject}`] : [],
    }),
  );
  // The guest discovery context is Assortment's older, unrelated admission; the others are for a PURCHASE decision.
  expect(admitted.toSorted()).toStrictEqual([
    'commerce.customer-context.api.assortment-retail-profile-current rights',
    'commerce.customer-context.api.guest-storefront-discovery-context identity',
    'commerce.customer-context.api.purchase-customer-group-membership-set identity',
    'commerce.customer-context.api.signed-in-storefront-discovery-context identity',
    'commerce.customer-context.api.verify-purchase-purpose-context identity',
  ]);
  expect(purchaseCustomerGroupMembershipSetRead.descriptor.accessActor).toMatchObject({
    callers: ['assortment'],
    subjectWorkloads: ['commerce.storefront-client'],
  });
});

const tenantId = '11111111-1111-4111-8111-111111111111';
const principalId = '22222222-2222-4222-8222-222222222222';
const storefrontClient: OperationalScope = {
  authBindingId: '33333333-3333-4333-8333-333333333333',
  authContextRef: 'api-key:storefront-client',
  authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
  authMethod: 'api_key',
  correlationId: 'membership-read',
  legalEntityId: '44444444-4444-4444-8444-444444444444',
  principalId,
  tenantId,
};
const relayedBy = (appId: string, subject: OperationalScope = storefrontClient) =>
  trustVerifiedGatewayPrincipalContext({ ...subject }, 'c'.repeat(64), undefined, {
    appId,
    buildMarker: 'test-build',
    principalId,
  });

it('answers only Assortment acting for the managed storefront client', () => {
  expect(isAssortmentPurchaseCaller(relayedBy('assortment'))).toBe(true);
  for (const appId of ['commerce-cart', 'pricing', 'availability', 'tax', 'commerce-storefront-api']) {
    expect(isAssortmentPurchaseCaller(relayedBy(appId))).toBe(false);
  }
  expect(isAssortmentPurchaseCaller(storefrontClient)).toBe(false);
  expect(
    isAssortmentPurchaseCaller(
      relayedBy('assortment', {
        ...storefrontClient,
        authenticationNamespaceId: Schema.decodeSync(AuthenticationNamespaceIdSchema)(
          'ontos.commerce.portal.better-auth.v1',
        ),
        authMethod: 'session',
      }),
    ),
  ).toBe(false);
});
