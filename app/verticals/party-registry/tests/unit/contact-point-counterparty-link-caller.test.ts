import { ReadHandlerUnavailable, ReadPermissionDenied, TrustedPrincipalContextSchema } from '@app/core-runtime';
import { trustVerifiedGatewayPrincipalContext } from '@app/core-runtime/auth/system-principal-context-provenance';
import { Effect, Schema } from 'effect';
import { expect, it } from 'effect-rstest';

import { getReadHandler } from '../../../../packages/core-runtime/src/reads/definition.ts';
import {
  admitContactPointCounterpartyLinkCaller,
  contactPointCounterpartyLinkRead,
} from '../../src/api/contact-point-counterparty-link.read.ts';
import { ContactPointCounterpartyLinkRequestSchema } from '../../shared/apis/contact-point-counterparty-link.ts';
import { PartyContactPointPersistenceUnavailable } from '../../shared/domain/contact-point-errors.ts';

const REVISION = 'a'.repeat(64);
const principal = Schema.decodeSync(TrustedPrincipalContextSchema)({
  authBindingId: '40000000-0000-4000-8000-000000000001',
  authContextRef: 'portal-session:fictional',
  authenticationNamespaceId: 'ontos.commerce.portal.better-auth.v1',
  authMethod: 'session',
  principalId: '40000000-0000-4000-8000-000000000002',
  tenantId: '40000000-0000-4000-8000-000000000003',
});
const actor = (appId: string) => ({
  appId,
  buildMarker: 'fictional-build',
  principalId: '40000000-0000-4000-8000-000000000004',
});

it.effect(
  'lets only Customer Context ask whether a Contact Point is a Counterparty’s, and refuses every other caller alike',
  () =>
    Effect.gen(function* barrier() {
      yield* admitContactPointCounterpartyLinkCaller(
        trustVerifiedGatewayPrincipalContext(principal, REVISION, undefined, actor('commerce-customer-context')),
      );
      const refusals = yield* Effect.forEach(
        [
          // a person holding the key who asks for themselves, and every other module, whatever they relay
          trustVerifiedGatewayPrincipalContext(principal, REVISION),
          trustVerifiedGatewayPrincipalContext(principal, REVISION, undefined, actor('catalog')),
          trustVerifiedGatewayPrincipalContext(principal, REVISION, undefined, actor('communications')),
        ],
        (scope) => admitContactPointCounterpartyLinkCaller(scope).pipe(Effect.flip),
      );
      for (const refusal of refusals) {
        expect(Schema.is(ReadPermissionDenied)(refusal)).toBe(true);
        expect(refusal).toStrictEqual(refusals[0]);
      }
    }),
);

const linkInput = Schema.decodeSync(ContactPointCounterpartyLinkRequestSchema)({
  contactPointRef: {
    moduleId: 'party.registry',
    resourceId: '40000000-0000-4000-8000-000000000005',
    resourceType: 'party.registry.party-contact-point',
    tenantId: '40000000-0000-4000-8000-000000000003',
  },
  counterpartyRef: {
    moduleId: 'party.registry',
    resourceId: '40000000-0000-4000-8000-000000000006',
    resourceType: 'party.registry.counterparty',
    tenantId: '40000000-0000-4000-8000-000000000003',
  },
});
const runLink = (appId: string, link: () => Effect.Effect<never, PartyContactPointPersistenceUnavailable>) =>
  getReadHandler(contactPointCounterpartyLinkRead)(linkInput, {
    readKey: contactPointCounterpartyLinkRead.descriptor.readKey,
    scope: trustVerifiedGatewayPrincipalContext(
      { ...principal, correlationId: 'contact-link-handler' },
      REVISION,
      undefined,
      actor(appId),
    ),
    services: { link },
  }).pipe(Effect.flip);

it.effect('answers a refused caller with the denial itself, not as an unavailable Party Registry (T3-33)', () =>
  Effect.gen(function* deniedThroughHandler() {
    const refusal = yield* runLink('catalog', () => Effect.die('a refused caller never reaches persistence'));
    expect(Schema.is(ReadPermissionDenied)(refusal)).toBe(true);
  }),
);

it.effect('still answers a persistence failure as unavailable', () =>
  Effect.gen(function* unavailableThroughHandler() {
    const failure = yield* runLink('commerce-customer-context', () =>
      Effect.fail(
        new PartyContactPointPersistenceUnavailable({
          code: 'party_contact_point_persistence_unavailable',
          reason: 'fictional outage',
        }),
      ),
    );
    expect(Schema.is(ReadHandlerUnavailable)(failure)).toBe(true);
  }),
);
