import { CatalogSearchBasisSchema } from '@app/catalog-selection-contracts/catalog-search-basis';
import { GuestProductClassificationRequestSchema } from '@app/catalog-selection-contracts/guest-product-classification';
import type { GuestProductClassificationRequest } from '@app/catalog-selection-contracts/guest-product-classification';
import { ReadPermissionDenied, TrustedPrincipalContextSchema } from '@app/core-runtime';
import { makeAccessDecisionService } from '@app/core-runtime/access/enforcement';
import { LegalEntityIdSchema } from '@app/core-runtime/access/ids';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { trustVerifiedGatewayPrincipalContext } from '@app/core-runtime/auth/system-principal-context-provenance';
import { DateTime, Effect, Option, Schema } from 'effect';
import { describe, expect, it } from 'effect-rstest';
import {
  guestProductClassificationRead,
  runGuestProductClassification,
} from '../../src/api/guest-product-classification.read.ts';
import { DiscoveryClassificationUnavailable } from '../../src/persistence/catalog-search-classifications.ts';
import type { GuestProductClassificationBinding } from '../../src/persistence/guest-product-classification.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const tenantId = '11111111-1111-4111-8111-111111111111';
const principalId = '22222222-2222-4222-8222-222222222222';
const workload = 'commerce.storefront-client';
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

const signedClient = {
  authBindingId: '44444444-4444-4444-8444-444444444444',
  authContextRef: 'better-auth-api-key:test-storefront-client',
  authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
  authMethod: 'api_key',
  legalEntityId: '55555555-5555-4555-8555-555555555555',
  principalId,
  tenantId,
  trustedStorefrontId: request.storefrontAppId,
};
const scopeFor = (appId?: string, unsigned: ReadonlySet<string> = new Set()) =>
  trustVerifiedGatewayPrincipalContext(
    {
      ...Schema.decodeUnknownSync(TrustedPrincipalContextSchema)(
        Object.fromEntries(Object.entries(signedClient).filter(([key]) => !unsigned.has(key))),
      ),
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
      readCellsMany: (queries) => Effect.succeed(queries.map(() => [])),
      readCompanyOwnership: () => Effect.succeed(true),
      readConnection: () => Effect.succeedNone,
      readScope: () => Effect.succeedNone,
      readTeamIds: () => Effect.succeed([]),
    }),
    check: { checkBulk: () => Effect.die('Storefront client subjects must not request human grants') },
    decisionLog: { record: () => Effect.void, recordAll: () => Effect.void },
    legalEntities: { listCandidateIds: () => Effect.succeed({ legalEntityIds: [] }) },
    principalKinds: { readKind: () => Effect.succeed(Option.some('service' as const)) },
    workloadBindings: {
      readWorkloadAuthority: (query) => {
        const registered = query.principalId === principalId && query.tenantId === tenantId;
        const company = query.scope.legalEntityId;
        return Effect.succeed({
          activeCompanyIds: new Set(registered && company !== undefined ? [LegalEntityIdSchema.make(company)] : []),
          workloadKeys: new Set(registered ? keys : []),
        });
      },
    },
  }).decide({
    carrier: guestProductClassificationRead.descriptor,
    legalEntityScope: guestProductClassificationRead.descriptor.legalEntityScope,
    now: new Date('2026-12-02T18:00:00.000Z'),
    scope: scopeFor(appId),
  });

const facts = { ancestors: [], directCategories: [], revision: { assignments: 43, hierarchy: 17 } };
const foreignTenantId = '77777777-7777-4777-8777-777777777777';
const expectedBasis = Schema.decodeUnknownSync(CatalogSearchBasisSchema)({
  incarnation: '88888888-8888-4888-8888-888888888888',
  inventoryEpoch: '2',
  locale: 'cs',
  schemaVersion: '1',
  sourceEpoch: '5',
  tenantId,
});
const fenceRequest = Schema.decodeUnknownSync(GuestProductClassificationRequestSchema)({
  channel: 'B2C',
  request: { expectedBasis, operation: 'OBSERVE_FENCE' },
  storefrontAppId: request.storefrontAppId,
});

type Services = GuestProductClassificationBinding;
const untouched: Services = {
  fence: () => Effect.die('must not observe the fence outside the sealed scope'),
  product: { read: () => Effect.die('must not read classification outside the sealed scope') },
};
const product = (answer: Option.Option<typeof facts>): Services => ({
  ...untouched,
  product: { read: () => Effect.succeed(answer) },
});
/** The registered run over a transaction stand-in; a refused request must never open it. */
const run = (
  input: GuestProductClassificationRequest,
  scope: ReturnType<typeof scopeFor>,
  services: Services,
  refused = false,
) =>
  runGuestProductClassification(input, {
    scope,
    transaction: (body) =>
      refused
        ? Effect.die('a refused request must not open the owner transaction')
        : body(services, { operationAt: DateTime.makeUnsafe('2026-12-02T18:00:00.000Z'), sequence: 1 }),
  }).pipe(Effect.map(({ result }) => result));

describe('Guest Product classification', () => {
  it.effect('admits only the storefront client workload as Assortment’s delegated subject', () =>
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
      const observed = yield* run(request, scope, product(Option.some(facts)));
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
      expect(yield* run(verify, scope, product(Option.some(facts)))).toMatchObject({
        operation: 'VERIFY_CURRENT',
        status: 'CURRENT',
      });
      expect(
        yield* run(verify, scope, product(Option.some({ ...facts, revision: { assignments: 44, hierarchy: 17 } }))),
      ).toMatchObject({ operation: 'VERIFY_CURRENT', status: 'STALE' });
      expect(yield* run(verify, scope, product(Option.none()))).toMatchObject({
        operation: 'VERIFY_CURRENT',
        status: 'UNAVAILABLE',
      });
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('answers the fence and the verdict on the exact presented basis, unavailable without a fence', () =>
    Effect.gen(function* observeFence() {
      const scope = scopeFor('assortment');
      const asked: unknown[] = [];
      const observing = (searchBasis: 'CURRENT' | 'STALE'): Services => ({
        ...untouched,
        fence: (expected) =>
          Effect.sync(() => asked.push(expected)).pipe(
            Effect.as({ classificationBasis: 'assignments:43;hierarchy:17', searchBasis }),
          ),
      });
      expect(yield* run(fenceRequest, scope, observing('CURRENT'))).toEqual({
        classificationBasis: 'assignments:43;hierarchy:17',
        operation: 'OBSERVE_FENCE',
        searchBasis: 'CURRENT',
        status: 'OBSERVED',
      });
      expect(yield* run(fenceRequest, scope, observing('STALE'))).toMatchObject({ searchBasis: 'STALE' });
      expect(asked).toEqual([expectedBasis, expectedBasis]);
      const absent: Services = {
        ...untouched,
        fence: () => Effect.fail(new DiscoveryClassificationUnavailable({ reason: 'MISSING_FENCE' })),
      };
      expect(yield* run(fenceRequest, scope, absent)).toEqual({ operation: 'OBSERVE_FENCE', status: 'UNAVAILABLE' });
    }),
  );

  it.effect('rejects unsealed actors, unsigned sellers or storefronts and foreign bases before any statement', () =>
    Effect.gen(function* rejectsUnsealedScope() {
      const foreignBasis = yield* Schema.decodeUnknownEffect(GuestProductClassificationRequestSchema)({
        channel: 'B2C',
        request: { expectedBasis: { ...expectedBasis, tenantId: foreignTenantId }, operation: 'OBSERVE_FENCE' },
        storefrontAppId: request.storefrontAppId,
      });
      const refused: readonly (readonly [GuestProductClassificationRequest, ReturnType<typeof scopeFor>])[] = [
        [request, scopeFor()],
        [request, scopeFor('commerce-search')],
        [{ ...request, storefrontAppId: 'another-storefront' }, scopeFor('assortment')],
        [fenceRequest, scopeFor()],
        [fenceRequest, scopeFor('commerce-search')],
        [{ ...fenceRequest, storefrontAppId: 'another-storefront' }, scopeFor('assortment')],
        [foreignBasis, scopeFor('assortment')],
        // A signed Storefront always carries its seller, so an unsigned seller is also an unsigned Storefront.
        [fenceRequest, scopeFor('assortment', new Set(['legalEntityId', 'trustedStorefrontId']))],
        [fenceRequest, scopeFor('assortment', new Set(['trustedStorefrontId']))],
        [request, scopeFor('assortment', new Set(['legalEntityId', 'trustedStorefrontId']))],
      ];
      for (const [input, scope] of refused) {
        const failure = yield* Effect.flip(run(input, scope, untouched, true));
        expect(Schema.is(ReadPermissionDenied)(failure)).toBe(true);
      }
    }),
  );

  it('admits only B2C on every Guest branch', () => {
    const encode = Schema.encodeSync(GuestProductClassificationRequestSchema);
    const decodeOption = Schema.decodeUnknownOption(GuestProductClassificationRequestSchema);
    expect(Option.isSome(decodeOption(encode(request)))).toBe(true);
    expect(Option.isSome(decodeOption({ ...encode(request), channel: 'B2B' }))).toBe(false);
    expect(Option.isSome(decodeOption({ ...encode(fenceRequest), channel: 'B2B' }))).toBe(false);
  });
});
