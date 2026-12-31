import { B2bDiscoverySliceBasisRequestSchema } from '@app/commerce-customer-context-contracts/b2b-discovery-slice-basis';
import type { OperationalScope } from '@app/core-runtime';
import { ReadPermissionDenied } from '@app/core-runtime';
import {
  RegisteredGatewayWorkloadSchema,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import { B2bProjectionMarketTupleOutcomeSchema } from '@app/commerce-market-catalog/api/b2b-projection-market-tuple';
import { CurrentStorefrontApplicationResponseSchema } from '@app/storefront-registry-contracts/current-storefront-application';
import { DateTime, Effect, Option, Schema } from 'effect';
import { expect, it } from 'effect-rstest';
import { b2bDiscoverySliceBasisRead, runB2bDiscoverySliceBasis } from '../../src/api/b2b-discovery-slice-basis.read.ts';
import { readB2bProjectionOwnerFacts } from '../../src/integrations/b2b-projection-owner-calls.ts';
import { GuestProjectionSourceRefused } from '../../src/integrations/guest-projection-owner-calls.ts';
import type { B2bProjectionOwnerPorts } from '../../src/integrations/b2b-projection-owner-calls.ts';
import {
  b2bProjectionBasisEntrypoint,
  b2bProjectionOperationRequirements,
  b2bProjectionWorkloadCalls,
  guestProjectionJobKey,
  guestProjectionOperationRequirements,
  guestProjectionWorkloadCalls,
} from '../../src/integrations/guest-projection-requirements.ts';
import {
  assessB2bDiscoveryBasis,
  assessGuestProjectionBasis,
  guestMaterialBasisKey,
} from '../../src/services/guest-projection-basis.ts';
import type { GuestProjectionBasisFacts } from '../../src/services/guest-projection-basis.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const search = 'commerce.search.discovery-projection';
const assortment = 'commerce.assortment.discovery-build-facts';
const tenantId = '11111111-1111-4111-8111-111111111111';
const principalId = '22222222-2222-4222-8222-222222222222';
const seller = '44444444-4444-4444-8444-444444444444';
const runReference = '55555555-5555-4555-8555-555555555555';
const storefrontApplicationId = '99999999-aaaa-4bbb-8ccc-dddddddddddd';
const compositionRevision = 'c'.repeat(64);
const request = {
  channel: 'B2B',
  languageTag: 'cs-CZ',
  marketId: '30000000-0000-4000-8000-000000000001',
  storefrontAppId: 'b2b-shop',
} as const;
const tuple = { ...request, sellingLegalEntityId: seller, tenantId } as const;
const scope: OperationalScope = {
  authContextRef: `job:${guestProjectionJobKey}:run:${runReference}`,
  authMethod: 'system',
  correlationId: 'test-b2b-discovery-slice',
  legalEntityId: seller,
  principalId,
  tenantId,
};

const verified = (overrides: { readonly declarationKey?: string; readonly entrypointKey?: string } = {}) =>
  trustVerifiedGatewayPrincipalContext(
    scope,
    compositionRevision,
    undefined,
    undefined,
    Schema.decodeUnknownSync(RegisteredGatewayWorkloadSchema)({
      admissionInvocationId: '33333333-3333-4333-8333-333333333333',
      bindingIncarnation: seller,
      declarationKey: overrides.declarationKey ?? 'commerce.customer-context.b2b-discovery-slice-basis.read',
      entrypointKey: overrides.entrypointKey ?? b2bProjectionBasisEntrypoint,
      jobKey: guestProjectionJobKey,
      legalEntityId: seller,
      legalEntityScope: 'required',
      originalOwnerBindingIncarnation: '66666666-6666-4666-8666-666666666666',
      originalPrincipalId: principalId,
      originalWorkloadBindingIncarnation: '77777777-7777-4777-8777-777777777777',
      originalWorkloadKey: search,
      runReference,
      schemaVersion: '1',
      sourceAppId: 'commerce-search',
      sourceBuildMarker: 'test-build',
      sourceMode: 'worker',
      workerKey: guestProjectionJobKey,
      workloadKey: search,
    }),
  );

const at = DateTime.makeUnsafe('2099-01-01T00:00:00.000Z');
const eligibleFacts = (channel: 'B2B' | 'B2C', marketChannel = channel): GuestProjectionBasisFacts => ({
  evaluatedAt: at,
  market: {
    associationId: 'association-b2b',
    associationRevision: 4,
    channel: marketChannel,
    effectiveAt: at,
    kind: 'ELIGIBLE',
    marketDefinitionRevisionId: 'definition-revision-2',
    marketId: request.marketId,
    sellingLegalEntityId: seller,
    storefrontAppId: request.storefrontAppId,
    supportedLocales: ['cs-CZ'],
    tenantId,
    unchangedUntil: DateTime.makeUnsafe('2099-02-01T00:00:00.000Z'),
  },
  registry: {
    channel,
    effectiveAt: at,
    kind: 'CURRENT',
    ownerRevision: 'registry-revision-9',
    storefrontAppId: request.storefrontAppId,
    storefrontApplicationId,
    tenantId,
  },
  tuple: { ...tuple, channel },
});

it.effect('issues a B2B basis only for owner facts of the exact B2B tuple, keyed apart from the Guest slice', () =>
  Effect.gen(function* evaluator() {
    const eligible = yield* assessB2bDiscoveryBasis(eligibleFacts('B2B'));
    expect(eligible).toMatchObject({
      basis: {
        interval: { validUntil: DateTime.makeUnsafe('2099-02-01T00:00:00.000Z') },
        storefrontApplicationId,
        tuple,
      },
      outcome: 'ELIGIBLE_PROJECTION_BASIS',
    });
    const guest = yield* assessGuestProjectionBasis(eligibleFacts('B2C'));
    expect(guest.outcome).toBe('ELIGIBLE_PROJECTION_BASIS');
    if (eligible.outcome === 'ELIGIBLE_PROJECTION_BASIS' && guest.outcome === 'ELIGIBLE_PROJECTION_BASIS') {
      expect(eligible.basis.basisKey).toBe(yield* guestMaterialBasisKey(eligible.basis));
      expect(eligible.basis.basisKey).not.toBe(guest.basis.basisKey);
    }
    // A B2C tuple is never a B2B slice, and a B2C Market or Registry answer never attests a B2B one.
    expect(yield* assessB2bDiscoveryBasis(eligibleFacts('B2C'))).toEqual({ outcome: 'NOT_APPLICABLE' });
    expect(yield* assessB2bDiscoveryBasis(eligibleFacts('B2B', 'B2C'))).toEqual({ outcome: 'NOT_APPLICABLE' });
    expect(yield* assessGuestProjectionBasis(eligibleFacts('B2B'))).toEqual({ outcome: 'NOT_APPLICABLE' });
    const facts = eligibleFacts('B2B');
    expect(yield* assessB2bDiscoveryBasis({ ...facts, registry: { kind: 'NOT_APPLICABLE' } })).toEqual({
      outcome: 'NOT_APPLICABLE',
    });
    expect(yield* assessB2bDiscoveryBasis({ ...facts, market: { kind: 'UNAVAILABLE' } })).toEqual({
      outcome: 'UNAVAILABLE',
      retryable: true,
    });
    expect(yield* assessB2bDiscoveryBasis({ ...facts, registry: { kind: 'UNAVAILABLE' } })).toEqual({
      outcome: 'UNAVAILABLE',
      retryable: true,
    });
  }),
);

const RegistryOutcomeSchema = Schema.Literals([
  'CHANNEL_NOT_ALLOWED',
  'CURRENT',
  'ENDED',
  'NOT_FOUND',
  'NOT_YET_VALID',
  'UNAVAILABLE',
]);
type RegistryOutcome = typeof RegistryOutcomeSchema.Type;
const MarketAnswerSchema = Schema.Literals([
  'CURRENT',
  'NOT_ELIGIBLE',
  'OTHER_STOREFRONT',
  'OTHER_TENANT',
  'UNAVAILABLE',
]);
type MarketAnswer = typeof MarketAnswerSchema.Type;

const otherTenantId = '88888888-8888-4888-8888-888888888888';
const marketBoundary = '2099-02-01T00:00:00.000Z';
const marketInstantAfterRegistry = { milliseconds: 3 };

/** Market Catalog's B2B projection answer, decoded as the client decodes it, for the exact request or a foreign one. */
const marketAnswer = (
  answer: MarketAnswer,
  marketRequest: Parameters<B2bProjectionOwnerPorts['b2bMarket']>[0],
  instant: string,
) => {
  const tenant = answer === 'OTHER_TENANT' ? otherTenantId : marketRequest.storefrontRef.tenantId;
  const appId = answer === 'OTHER_STOREFRONT' ? 'other-b2b-shop' : marketRequest.storefrontRef.appId;
  const inTenant = <A extends { readonly tenantId: string }>(ref: A) => ({ ...ref, tenantId: tenant });
  // A foreign answer is internally consistent: its tuple is the one its own predicate names.
  const answered = {
    ...marketRequest,
    marketRef: inTenant(marketRequest.marketRef),
    sellingLegalEntityRef: inTenant(marketRequest.sellingLegalEntityRef),
    storefrontRef: { appId, tenantId: tenant },
  };
  const stamp = {
    completenessEvidence: {
      nextApplicabilityBoundary: marketBoundary,
      observedAt: instant,
      ownerRevision: 'market-snapshot-3',
      scope: {
        kind: 'EXACT_PREDICATE',
        predicateRef: `market-eligibility:v1:${tenant}:${appId}:B2B:${instant}:${marketRequest.sellingLegalEntityRef.resourceId}:guest-or-unrestricted:none:none`,
      },
    },
    effectiveAt: instant,
    evaluatedAt: instant,
    nextApplicabilityBoundary: marketBoundary,
  };
  const answers = {
    CURRENT: {
      ...stamp,
      outcome: 'B2B_PROJECTION_MARKET_TUPLE_CURRENT',
      tuple: {
        ...answered,
        associationRef: {
          moduleId: 'commerce.market-catalog',
          resourceId: '10000000-0000-4000-8000-000000000001',
          resourceType: 'commerce.market-catalog.storefront-association',
          tenantId: tenant,
        },
        associationRevision: 4,
        channel: 'B2B',
        marketDefinitionRevisionRef: {
          moduleId: 'commerce.market-catalog',
          resourceId: '20000000-0000-4000-8000-000000000002',
          resourceType: 'commerce.market-catalog.market-definition-revision',
          tenantId: tenant,
        },
      },
    },
    NOT_ELIGIBLE: {
      ...stamp,
      cause: 'ASSOCIATION_MISSING',
      outcome: 'B2B_PROJECTION_MARKET_TUPLE_NOT_ELIGIBLE',
      selection: { languageTag: marketRequest.languageTag, marketRef: marketRequest.marketRef },
    },
    UNAVAILABLE: {
      outcome: 'B2B_PROJECTION_MARKET_TUPLE_UNAVAILABLE',
      reason: 'SNAPSHOT_NOT_FOR_REQUEST',
      retryable: true,
    },
  };
  return Schema.decodeUnknownSync(B2bProjectionMarketTupleOutcomeSchema)(
    answer === 'OTHER_STOREFRONT' || answer === 'OTHER_TENANT' ? answers.CURRENT : answers[answer],
  );
};

const ownerHarness = (outcome: RegistryOutcome, market: MarketAnswer = 'CURRENT') => {
  const requests: unknown[] = [];
  const marketRequests: unknown[] = [];
  const assertions: unknown[] = [];
  let firstRegistryInstant = '';
  const ports: B2bProjectionOwnerPorts = {
    acquire: (assertion) =>
      Effect.sync(() => {
        assertions.push(assertion);
        return {
          apiBaseUrl: `https://${assertion.audience}.example`,
          authorization: 'Bearer assertion-1' as const,
          compositionRevision,
          expiresAt: 4_102_444_800,
        };
      }),
    b2bMarket: (payload) =>
      Effect.sync(() => {
        marketRequests.push(payload);
        const instant = DateTime.formatIso(
          DateTime.add(DateTime.makeUnsafe(firstRegistryInstant), marketInstantAfterRegistry),
        );
        return marketAnswer(market, payload, instant);
      }),
    registry: (payload) =>
      Effect.gen(function* registry() {
        requests.push(payload);
        if (firstRegistryInstant === '') {
          firstRegistryInstant = payload.effectiveAt;
        }
        const common = { ...payload, ownerRevision: 'registry-revision-9' };
        const answers = {
          CHANNEL_NOT_ALLOWED: {
            ...common,
            allowedChannels: ['B2C'],
            outcome: 'CHANNEL_NOT_ALLOWED',
            reason: 'Storefront does not allow the requested channel',
          },
          CURRENT: {
            ...common,
            allowedChannels: ['B2B'],
            allowedOrigins: [],
            effectiveInterval: { effectiveFrom: '1970-01-01T00:00:00.000Z' },
            lifecycle: 'ACTIVE',
            observedAt: payload.effectiveAt,
            outcome: 'CURRENT',
            storefrontApplicationId,
          },
          // Registry states both the same way: no revision applies at the instant.
          ENDED: {
            ...payload,
            outcome: 'UNVERIFIABLE',
            reason: 'No registration revision is applicable at the requested instant',
          },
          NOT_FOUND: { ...payload, outcome: 'NOT_FOUND', reason: 'Storefront is not registered' },
          NOT_YET_VALID: {
            ...payload,
            outcome: 'UNVERIFIABLE',
            reason: 'No registration revision is applicable at the requested instant',
          },
          UNAVAILABLE: { ...payload, outcome: 'UNAVAILABLE', reason: 'Registry is down', retryable: true },
        } as const;
        return yield* Schema.decodeUnknownEffect(CurrentStorefrontApplicationResponseSchema)(answers[outcome]).pipe(
          Effect.orDie,
        );
      }),
  };
  return { assertions, marketRequests, ports, requests };
};

const underRequirement = (operationRequirementKey: string) =>
  expect.objectContaining({ subject: expect.objectContaining({ operationRequirementKey }) });

const runWith = (outcome: RegistryOutcome, market: MarketAnswer = 'CURRENT') => {
  const harness = ownerHarness(outcome, market);
  return runB2bDiscoverySliceBasis(request, { scope: verified() }, (caller, requested) =>
    readB2bProjectionOwnerFacts(caller, requested, harness.ports),
  ).pipe(Effect.map(({ result }) => ({ ...harness, result })));
};

it.effect('refuses the basis for a storefront the Registry does not enrol for B2B, or not at this instant', () =>
  Effect.gen(function* notEnrolled() {
    for (const outcome of ['CHANNEL_NOT_ALLOWED', 'NOT_FOUND', 'NOT_YET_VALID', 'ENDED'] as const) {
      const { marketRequests, requests, result } = yield* runWith(outcome);
      expect(result).toEqual({ outcome: 'NOT_APPLICABLE' });
      expect(requests).toEqual([
        expect.objectContaining({ requestedChannel: 'B2B', storefrontAppId: request.storefrontAppId, tenantId }),
      ]);
      // A storefront without a B2B slice never asks Market about one.
      expect(marketRequests).toEqual([]);
    }
  }).pipe(withStandInDatabaseClock),
);

it.effect('B2B-registered storefront -> basis', () =>
  Effect.gen(function* enrolled() {
    const { assertions, marketRequests, requests, result } = yield* runWith('CURRENT');
    expect(result).toEqual({
      basis: {
        basisKey: expect.stringMatching(/^v1:[0-9a-f]{64}$/u),
        interval: { validUntil: DateTime.makeUnsafe(marketBoundary) },
        revisions: {
          marketAssociationId: '10000000-0000-4000-8000-000000000001',
          marketAssociationRevision: 4,
          marketDefinitionRevisionId: '20000000-0000-4000-8000-000000000002',
          registryOwnerRevision: 'registry-revision-9',
        },
        storefrontApplicationId,
        tuple,
      },
      outcome: 'ELIGIBLE_PROJECTION_BASIS',
    });
    if (result.outcome === 'ELIGIBLE_PROJECTION_BASIS') {
      expect(result.basis.basisKey).toBe(yield* guestMaterialBasisKey(result.basis));
    }
    // The Registry is read for B2B before and after Market, and Market is asked for the exact B2B tuple of the
    // verified Tenant and seller under the B2B basis requirements only.
    expect(requests).toEqual([
      expect.objectContaining({ requestedChannel: 'B2B' }),
      expect.objectContaining({ requestedChannel: 'B2B' }),
    ]);
    expect(marketRequests).toEqual([
      {
        languageTag: 'cs-CZ',
        marketRef: {
          moduleId: 'commerce.market-catalog',
          resourceId: request.marketId,
          resourceType: 'commerce.market-catalog.market',
          tenantId,
        },
        sellingLegalEntityRef: {
          moduleId: 'core.identity',
          resourceId: seller,
          resourceType: 'core.identity.legal-entity',
          tenantId,
        },
        storefrontRef: { appId: request.storefrontAppId, tenantId },
      },
    ]);
    expect(assertions).toEqual([
      underRequirement('commerce.customer-context.requirement.b2b-projection-storefront'),
      underRequirement('commerce.customer-context.requirement.b2b-projection-market-tuple'),
      underRequirement('commerce.customer-context.requirement.b2b-projection-storefront'),
    ]);
  }).pipe(withStandInDatabaseClock),
);

it.effect('answers not applicable when Market records no B2B association, and unavailable when unverifiable', () =>
  Effect.gen(function* unverifiable() {
    expect((yield* runWith('CURRENT', 'NOT_ELIGIBLE')).result).toEqual({ outcome: 'NOT_APPLICABLE' });
    // Market unsure, Market evidence for another Storefront or Tenant, or a Registry outage: never a basis.
    for (const [registry, market] of [
      ['CURRENT', 'UNAVAILABLE'],
      ['CURRENT', 'OTHER_STOREFRONT'],
      ['CURRENT', 'OTHER_TENANT'],
      ['UNAVAILABLE', 'CURRENT'],
    ] as const) {
      expect((yield* runWith(registry, market)).result).toEqual({ outcome: 'UNAVAILABLE', retryable: true });
    }
  }).pipe(withStandInDatabaseClock),
);

const declarations = (requirements: readonly { readonly callers: readonly { readonly declarationKey: string }[] }[]) =>
  requirements.flatMap(({ callers }) => callers.map(({ declarationKey }) => declarationKey));

const neverRead = () => Effect.die('The owner facts must not be read');

it.effect('answers only a seller-scoped discovery build worker admitted for the B2B basis', () =>
  Effect.gen(function* callers() {
    expect(b2bDiscoverySliceBasisRead.descriptor.accessWorkload?.workloads).toEqual([search, assortment]);
    for (const caller of [
      scope,
      verified({ declarationKey: 'commerce.customer-context.guest-discovery-slice-basis.read' }),
    ]) {
      const failure = yield* Effect.flip(runB2bDiscoverySliceBasis(request, { scope: caller }, neverRead));
      expect(Schema.is(ReadPermissionDenied)(failure)).toBe(true);
    }
    // The B2B owner calls check the source again: a Guest basis caller never reaches the Registry.
    const guestCaller = verified({
      declarationKey: 'commerce.customer-context.guest-discovery-slice-basis.read',
      entrypointKey: 'commerce.customer-context.api.guest-discovery-slice-basis',
    });
    const harness = ownerHarness('CURRENT');
    const refused = yield* Effect.flip(readB2bProjectionOwnerFacts(guestCaller, tuple, harness.ports));
    expect(Schema.is(GuestProjectionSourceRefused)(refused)).toBe(true);
    expect(harness.requests).toEqual([]);
    expect(harness.marketRequests).toEqual([]);
    // Another Tenant's or seller's tuple is refused before any owner is asked.
    for (const foreign of [
      { ...tuple, tenantId: otherTenantId },
      { ...tuple, sellingLegalEntityId: otherTenantId },
    ]) {
      const other = ownerHarness('CURRENT');
      const failure = yield* Effect.flip(readB2bProjectionOwnerFacts(verified(), foreign, other.ports));
      expect(Schema.is(GuestProjectionSourceRefused)(failure)).toBe(true);
      expect([...other.requests, ...other.marketRequests]).toEqual([]);
    }
  }),
);

it('takes only the B2B storefront tuple on the wire and declares the Registry and B2B Market requirements', () => {
  const decode = Schema.decodeUnknownOption(B2bDiscoverySliceBasisRequestSchema, { onExcessProperty: 'error' });
  expect(Option.getOrUndefined(decode(request))).toEqual(request);
  for (const invalid of [
    { ...request, channel: 'B2C' },
    { ...request, tenantId },
    { ...request, sellingLegalEntityId: seller },
    { ...request, counterpartyId: principalId },
    { ...request, marketId: null },
  ]) {
    expect(Option.isNone(decode(invalid))).toBe(true);
  }
  expect(
    b2bProjectionOperationRequirements.map(({ entrypointKey, key, provider }) => [
      entrypointKey,
      key,
      provider.moduleId,
    ]),
  ).toEqual([
    [
      'commerce.customer-context.api.b2b-discovery-slice-basis',
      'commerce.customer-context.requirement.b2b-projection-storefront',
      'commerce.storefront-registry',
    ],
    [
      'commerce.customer-context.api.b2b-discovery-slice-basis',
      'commerce.customer-context.requirement.b2b-projection-market-tuple',
      'commerce.market-catalog',
    ],
  ]);
  // A Guest B2C basis caller holds no B2B Market requirement or call, and the B2B basis no Guest Market one.
  const b2bMarketDeclaration = 'commerce.market-catalog.b2b-projection-market-tuple.read';
  expect(declarations(guestProjectionOperationRequirements)).not.toContain(b2bMarketDeclaration);
  expect(guestProjectionWorkloadCalls.map(({ declarationKey }) => declarationKey)).not.toContain(b2bMarketDeclaration);
  expect(declarations(b2bProjectionOperationRequirements)).not.toContain(
    'commerce.market-catalog.guest-projection-market-tuple.read',
  );
  expect(
    b2bProjectionWorkloadCalls.map(({ declarationKey, sourceWorkloadKey }) => [declarationKey, sourceWorkloadKey]),
  ).toEqual([
    [b2bMarketDeclaration, assortment],
    [b2bMarketDeclaration, search],
  ]);
});

it.effect(
  'keeps a Registry outage unavailable and makes a storefront a B2B slice on the first pass after it becomes valid',
  () =>
    Effect.gen(function* laterValid() {
      expect((yield* runWith('UNAVAILABLE')).result).toEqual({ outcome: 'UNAVAILABLE', retryable: true });
      expect((yield* runWith('NOT_YET_VALID')).result).toEqual({ outcome: 'NOT_APPLICABLE' });
      expect((yield* runWith('CURRENT')).result).toMatchObject({ outcome: 'ELIGIBLE_PROJECTION_BASIS' });
    }).pipe(withStandInDatabaseClock),
);
