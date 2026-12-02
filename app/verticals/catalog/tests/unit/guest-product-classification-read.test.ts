import { GuestProductClassificationRequestSchema } from '@app/catalog-selection-contracts/guest-product-classification';
import { ReadPermissionDenied, TrustedPrincipalContextSchema } from '@app/core-runtime';
import { makeAccessDecisionService } from '@app/core-runtime/access/enforcement';
import { STOREFRONT_OAUTH_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { trustVerifiedGatewayPrincipalContext } from '@app/core-runtime/auth/system-principal-context-provenance';
import { Effect, Option, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import {
  guestProductClassificationRead,
  readGuestProductClassification,
} from '../../src/api/guest-product-classification.read.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const principalId = '22222222-2222-4222-8222-222222222222';
const workload = 'commerce.storefront.guest-discovery';
const request = Schema.decodeUnknownSync(GuestProductClassificationRequestSchema)({
  channel: 'B2C',
  request: {
    effectiveAt: '2026-12-02T18:00:00.000Z',
    operation: 'OBSERVE',
    productRef: {
      moduleId: 'commerce.catalog',
      resourceId: '33333333-3333-4333-8333-333333333333',
      resourceType: 'commerce.catalog.product',
      tenantId,
    },
  },
  storefrontAppId: 'test-storefront',
});

const scopeFor = (appId?: string) =>
  trustVerifiedGatewayPrincipalContext(
    {
      ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)({
        authBindingId: '44444444-4444-4444-8444-444444444444',
        authContextRef: 'better-auth-oauth-client:test-client',
        authenticationNamespaceId: STOREFRONT_OAUTH_AUTHENTICATION_NAMESPACE_ID,
        authMethod: 'oauth_client',
        legalEntityId: '55555555-5555-4555-8555-555555555555',
        principalId,
        tenantId,
        trustedStorefrontChannel: request.channel,
        trustedStorefrontId: request.storefrontAppId,
      }),
      correlationId: 'guest-classification-test',
    },
    'c'.repeat(64),
    undefined,
    appId === undefined
      ? undefined
      : {
          appId,
          buildMarker: 'caller-build',
          principalId: '66666666-6666-4666-8666-666666666666',
        },
  );

const decide = (appId: string | undefined, keys: readonly string[]) =>
  makeAccessDecisionService({
    authorityFor: () => ({
      readCells: () => Effect.succeed([]),
      readConnection: () => Effect.succeedNone,
      readScope: () => Effect.succeedNone,
      readTeamIds: () => Effect.succeed([]),
    }),
    check: { checkBulk: () => Effect.die('OAuth subjects must not request human grants') },
    decisionLog: { record: () => Effect.void },
    legalEntities: { listCandidateIds: () => Effect.succeed([]) },
    principalKinds: { readKind: () => Effect.succeed(Option.some('service' as const)) },
    workloadBindings: {
      readActiveWorkloadKeys: (query) =>
        Effect.succeed(new Set(query.principalId === principalId && query.tenantId === tenantId ? keys : [])),
    },
  }).decide({
    carrier: guestProductClassificationRead.descriptor,
    legalEntityScope: guestProductClassificationRead.descriptor.legalEntityScope,
    now: new Date('2026-12-02T18:00:00.000Z'),
    scope: scopeFor(appId),
  });

const facts = { ancestors: [], directCategories: [], revision: { assignments: 43, hierarchy: 17 } };

describe('Guest Product classification', () => {
  it.effect('admits only the persisted Guest workload as Assortment’s delegated subject', () =>
    Effect.gen(function* guestWorkloadAdmission() {
      expect((yield* decide('assortment', [workload])).outcome).toBe('ALLOWED');
      expect((yield* decide('assortment', [])).outcome).toBe('DENIED');
      expect((yield* decide('assortment', ['commerce.assortment.symmy-fixture-currentness'])).outcome).toBe('DENIED');
      expect((yield* decide('commerce-search', [workload])).outcome).toBe('DENIED');
      expect((yield* decide(undefined, [workload])).outcome).toBe('DENIED');
    }),
  );

  it.effect('observes Catalog facts and verifies Current only while the same owner fence holds', () =>
    Effect.gen(function* currentClassification() {
      const scope = scopeFor('assortment');
      const observed = yield* readGuestProductClassification(request, scope, {
        read: () => Effect.succeed(Option.some(facts)),
      });
      expect(observed).toMatchObject({ observation: { facts }, operation: 'OBSERVE' });
      if (observed.operation !== 'OBSERVE') {
        yield* Effect.die('Expected an observation');
        return;
      }
      const verify = {
        ...request,
        request: {
          effectiveAt: observed.observation.effectiveAt,
          observation: observed.observation,
          operation: 'VERIFY_CURRENT' as const,
        },
      };
      expect(
        yield* readGuestProductClassification(verify, scope, { read: () => Effect.succeed(Option.some(facts)) }),
      ).toMatchObject({ operation: 'VERIFY_CURRENT', status: 'CURRENT' });
      expect(
        yield* readGuestProductClassification(verify, scope, {
          read: () => Effect.succeed(Option.some({ ...facts, revision: { assignments: 44, hierarchy: 17 } })),
        }),
      ).toMatchObject({ operation: 'VERIFY_CURRENT', status: 'STALE' });
      expect(yield* readGuestProductClassification(verify, scope, { read: () => Effect.succeedNone })).toMatchObject({
        operation: 'VERIFY_CURRENT',
        status: 'UNAVAILABLE',
      });
    }),
  );

  it.effect('rejects unsealed actor, app, and channel mismatches before accessing Catalog facts', () =>
    Effect.gen(function* rejectsUnsealedScope() {
      const source = { read: () => Effect.die('must not read classification outside the sealed scope') };
      for (const [input, scope] of [
        [request, scopeFor()],
        [request, scopeFor('commerce-search')],
        [{ ...request, storefrontAppId: 'another-storefront' }, scopeFor('assortment')],
        [{ ...request, channel: 'B2B' as const }, scopeFor('assortment')],
      ] as const) {
        const failure = yield* Effect.flip(readGuestProductClassification(input, scope, source));
        expect(Schema.is(ReadPermissionDenied)(failure)).toBe(true);
      }
    }),
  );
});
