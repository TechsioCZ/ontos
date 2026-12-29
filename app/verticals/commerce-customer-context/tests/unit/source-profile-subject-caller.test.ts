import { trustVerifiedGatewayPrincipalContext } from '@app/core-runtime/auth/system-principal-context-provenance';
import type { TrustedPrincipalContext } from '@app/core-runtime/actions/principal-context';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { makeReadTestHarness } from '@app/core-runtime/testing/reads';
import { NodeCrypto } from '@effect/platform-node';
import { Layer, DateTime, Effect, Predicate } from 'effect';
import { expect, it } from 'effect-rstest';

import { CommerceAuthenticationNamespaceRegistryLive } from '../../api/portal-auth/authentication-namespace-registry.ts';
import { COMMERCE_AUTHENTICATION_NAMESPACE_ID } from '../../shared/portal-auth-contracts.ts';
import { sourceProfileSubjectRead } from '../../src/api/source-profile-subject.read.ts';
import { commerceCustomerContextRegistration } from '../../vertical.registration.ts';

/*
 * The source profile subject Read admits Privacy on identity alone: no Permission of the requester is asked, and the
 * owner routine takes no requester. Shell can relay a signed-in shop customer from Privacy to this module, so the Read
 * itself must refuse that customer, whatever profile is named.
 */

const tenantId = '11111111-1111-4111-8111-111111111111';
const legalEntityId = '22222222-2222-4222-8222-222222222222';
const profileId = '33333333-3333-4333-8333-333333333333';
const partyId = '44444444-4444-4444-8444-444444444444';
const principalId = '66666666-6666-4666-8666-666666666666';
const compositionRevision = 'a'.repeat(64);
const session = {
  authBindingId: '55555555-5555-4555-8555-555555555555',
  authContextRef: 'better-auth-session:source-profile-subject',
  authMethod: 'session' as const,
  legalEntityId,
  principalId,
  tenantId,
};
const profileRef = {
  kind: 'RETAIL' as const,
  moduleId: 'commerce.customer-context' as const,
  resourceId: profileId,
  resourceType: 'commerce.customer-context.retail-customer-profile' as const,
  tenantId,
};
const proof = {
  legalEntityId,
  partyRef: {
    moduleId: 'party.registry',
    resourceId: partyId,
    resourceType: 'party.registry.party',
    tenantId,
  },
  profileRef,
  sourceReference: {
    occurrenceId: 'occurrence-1',
    recordId: 'person-1',
    source: { issuer: 'source', namespace: 'people', recordType: 'person', routeRef: 'route' },
  },
};
const privacy = { appId: 'privacy', buildMarker: 'privacy-build', principalId: '77777777-7777-4777-8777-777777777777' };

/** Exactly what the receiver builds from a delegated assertion: the verified requester and its calling module. */
const relayedByPrivacy = (principal: TrustedPrincipalContext) =>
  trustVerifiedGatewayPrincipalContext(principal, compositionRevision, undefined, privacy);

const read = Effect.fn('SourceProfileSubjectCaller.read')(function* read(principal: TrustedPrincipalContext) {
  const harness = yield* makeReadTestHarness({
    access: 'allowed',
    compositionRevision,
    executeOwnerQuery: () => Effect.succeed([{ proof }]),
    onOwnerAuthorization: () => 'allowed' as const,
    operationTime: DateTime.toDateUtc(DateTime.makeUnsafe('2026-11-30T10:00:00.000Z')),
    ownerRegistration: commerceCustomerContextRegistration,
    scope: { ...principal, correlationId: 'source-profile-subject' },
  });
  const outcome = yield* harness.runtime
    .runRead({
      input: { profileRef },
      principal,
      registration: sourceProfileSubjectRead,
      transport: { audience: 'commerce-customer-context', correlationId: 'source-profile-subject' },
    })
    .pipe(Effect.result);
  return { outcome, ownerQueries: harness.snapshot().ownerQueries };
});

it.layer(Layer.merge(NodeCrypto.layer, CommerceAuthenticationNamespaceRegistryLive))(
  'source profile subject callers',
  (suite) => {
    suite.effect('refuses a signed-in shop customer relayed by Privacy before any profile is read', () =>
      Effect.gen(function* relayedCustomerRefused() {
        const { outcome, ownerQueries } = yield* read(
          relayedByPrivacy({ ...session, authenticationNamespaceId: COMMERCE_AUTHENTICATION_NAMESPACE_ID }),
        );

        expect(
          Predicate.isTagged(outcome, 'Failure') && Predicate.isTagged(outcome.failure, 'ReadPermissionDenied'),
        ).toBe(true);
        expect(ownerQueries).toEqual([]);
      }),
    );

    const admitted = {
      'a direct staff call': trustVerifiedGatewayPrincipalContext(
        { ...session, authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID },
        compositionRevision,
      ),
      'a relayed staff API key': relayedByPrivacy({
        ...session,
        authContextRef: 'better-auth-api-key:source-profile-subject',
        authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
        authMethod: 'api_key',
      }),
      'a relayed staff session': relayedByPrivacy({
        ...session,
        authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
      }),
    } as const;

    for (const [caller, principal] of Object.entries(admitted)) {
      suite.effect(`answers ${caller} as before`, () =>
        Effect.gen(function* knownCallerAnswered() {
          const { outcome, ownerQueries } = yield* read(principal);

          expect(Predicate.isTagged(outcome, 'Success')).toBe(true);
          expect(ownerQueries).toHaveLength(1);
        }),
      );
    }
  },
);
