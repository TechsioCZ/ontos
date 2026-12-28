import type { OperationalScope } from '@app/core-runtime';
import { trustVerifiedGatewayPrincipalContext } from '@app/core-runtime/auth/system-principal-context-provenance';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { AuthenticationNamespaceIdSchema } from '@app/core-runtime/auth/external-identity-contracts';
import { Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import {
  getVerticalRuntimeActions,
  getVerticalRuntimeReads,
} from '../../../../packages/core-runtime/src/modules/runtime-registration.ts';
import { isPromotionStorefrontWorkloadVerification } from '../../src/services/purchase-purpose-verification-actor.ts';
import { taxRegistration } from '../../vertical.registration.ts';

/*
 * Two private-data admissions of the GROSS basis (PO decision H4, #1957, #894, #1808): the Storefront API edge asks TAX
 * for the basis of a candidate and Promotion, acting for the Storefront workload, verifies the evidence TAX stated. A
 * change to this list changes who can learn a customer's GROSS value and needs its owner's security review.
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
          entrypoint.entrypointKey.includes('purchase-purpose-gross-basis')
            ? [{ ...accessActor, entrypointKey: entrypoint.entrypointKey }]
            : [],
      }),
  );

it('admits only the Storefront API edge to the GROSS basis and only Promotion, for the Storefront workload, to its verification', () => {
  expect(admitted().toSorted((left, right) => left.entrypointKey.localeCompare(right.entrypointKey))).toStrictEqual([
    {
      callers: ['commerce-storefront-api'],
      entrypointKey: 'commerce.tax.api.purchase-purpose-gross-basis',
      subject: 'identity',
      subjectWorkloads: ['commerce.storefront-client'],
    },
    {
      callers: ['promotion'],
      entrypointKey: 'commerce.tax.api.purchase-purpose-gross-basis-verification',
      subject: 'identity',
      subjectWorkloads: ['commerce.storefront-client'],
    },
  ]);
});

const commerceNamespace = Schema.decodeSync(AuthenticationNamespaceIdSchema)('ontos.commerce.portal.better-auth.v1');
const storefrontClient: OperationalScope = {
  authBindingId: '33333333-3333-4333-8333-333333333333',
  authContextRef: 'api-key:storefront-client',
  authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
  authMethod: 'api_key',
  correlationId: 'tax-gross-basis-surface',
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

it('lets only Promotion acting for the managed storefront client verify, and refuses every other caller and subject', () => {
  expect(isPromotionStorefrontWorkloadVerification(relayedBy('promotion'))).toBe(true);
  // Pricing (which must never reach TAX), the Cart, the Storefront edge, TAX itself and no verified actor
  for (const appId of ['pricing', 'commerce-cart', 'commerce-storefront-api', 'tax']) {
    expect(isPromotionStorefrontWorkloadVerification(relayedBy(appId))).toBe(false);
  }
  expect(isPromotionStorefrontWorkloadVerification(storefrontClient)).toBe(false);
  // a signed-in customer's session relayed by Promotion is not the storefront client
  expect(
    isPromotionStorefrontWorkloadVerification(
      relayedBy('promotion', {
        ...storefrontClient,
        authenticationNamespaceId: commerceNamespace,
        authMethod: 'session',
      }),
    ),
  ).toBe(false);
});
