import { GuestProjectionMarketTupleOutcomeSchema } from '@app/commerce-market-catalog/api/guest-projection-market-tuple';
import type { OperationalScope } from '@app/core-runtime';
import {
  RegisteredGatewayWorkloadSchema,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime/auth/system-principal-context-provenance';
import { CurrentStorefrontApplicationResponseSchema } from '@app/storefront-registry-contracts/current-storefront-application';
import { DateTime, Effect, Result, Schema } from 'effect';
import { HttpClientError, HttpClientRequest } from 'effect/http';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';
import {
  GuestProjectionInvalidTuple,
  GuestProjectionOwnerFactsUnavailable,
  GuestProjectionSourceRefused,
  readGuestProjectionOwnerFacts,
} from '../../src/integrations/guest-projection-owner-calls.ts';
import {
  guestProjectionBasisEntrypoint,
  guestProjectionJobKey,
  guestProjectionOperationRequirements,
  guestProjectionMarketCall,
  guestProjectionRegistryCall,
  guestProjectionWorkloadCalls,
} from '../../src/integrations/guest-projection-requirements.ts';

import { assessGuestProjectionBasis } from '../../src/services/guest-projection-basis.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const searchWorkload = 'commerce.search.discovery-projection';
const assortmentWorkload = 'commerce.assortment.discovery-build-facts';
const targetWorkload = 'commerce.customer-context.discovery-build-facts';
const sourceApp = { assortment: 'assortment', 'commerce-search': 'commerce-search' } as const;
type SourceApp = keyof typeof sourceApp;
const compositionRevision = 'c'.repeat(64);
const sellingLegalEntityId = '44444444-4444-4444-8444-444444444444';
const tenantId = '11111111-1111-4111-8111-111111111111';
const principalId = '22222222-2222-4222-8222-222222222222';
const runReference = '55555555-5555-4555-8555-555555555555';
const tuple = {
  channel: 'B2C',
  languageTag: 'cs-CZ',
  marketId: '30000000-0000-4000-8000-000000000001',
  sellingLegalEntityId,
  storefrontAppId: 'shop-cz',
  tenantId,
} as const;
const scope: OperationalScope = {
  authContextRef: `job:${guestProjectionJobKey}:run:${runReference}`,
  authMethod: 'system',
  correlationId: 'test-guest-projection',
  legalEntityId: sellingLegalEntityId,
  principalId,
  tenantId,
};

const verified = (sourceAppId: SourceApp, workloadKey: string) =>
  trustVerifiedGatewayPrincipalContext(
    { ...scope },
    compositionRevision,
    undefined,
    undefined,
    Schema.decodeUnknownSync(RegisteredGatewayWorkloadSchema)({
      admissionInvocationId: '33333333-3333-4333-8333-333333333333',
      bindingIncarnation: sellingLegalEntityId,
      declarationKey: 'commerce.customer-context.guest-discovery-slice-basis.read',
      entrypointKey: guestProjectionBasisEntrypoint,
      jobKey: guestProjectionJobKey,
      legalEntityId: sellingLegalEntityId,
      legalEntityScope: 'required',
      originalOwnerBindingIncarnation: '66666666-6666-4666-8666-666666666666',
      originalPrincipalId: principalId,
      originalWorkloadBindingIncarnation: '77777777-7777-4777-8777-777777777777',
      originalWorkloadKey: workloadKey,
      runReference,
      schemaVersion: '1',
      sourceAppId,
      sourceBuildMarker: 'test-build',
      sourceMode: 'worker',
      workloadKey,
    }),
  );

type Ports = NonNullable<Parameters<typeof readGuestProjectionOwnerFacts>[2]>;
const boundary = '2099-01-02T00:00:00.000Z';
const storefrontApplicationId = '99999999-aaaa-4bbb-8ccc-dddddddddddd';
const otherStorefrontApplicationId = '99999999-aaaa-4bbb-8ccc-eeeeeeeeeeee';
const laterBoundary = '2099-01-03T00:00:00.000Z';
const initialClock = DateTime.makeUnsafe('2099-01-01T00:00:00.000Z');

const otherTenantId = '12121212-1212-4121-8121-121212121212';
/** Market's Guest predicate as it appears on the wire, written out independently of Market's formatter. */
const wirePredicate = (at: string, seller: string, appId: string, tenant: string) =>
  `market-eligibility:v1:${tenant}:${appId}:B2C:${at}:${seller}:guest-or-unrestricted:none:none`;

const harness = ({
  answerAt,
  changedRegistryEnd,
  changesRevision = false,
  evidenceEnd,
  marketEnd = boundary,
  marketOffset = 1,
  mismatchedMarketId = false,
  negative = false,
  negativeSelection,
  observationShift = 0,
  registryAnswer,
  registryApplication = 'stable',
  registryBoundary = boundary,
  registryChannelDenied = false,
  registryEnd = boundary,
  safelyBroaderScope = false,
  wrongPredicate,
}: {
  answerAt?: DateTime.Utc;
  changedRegistryEnd?: string;
  changesRevision?: boolean;
  evidenceEnd?: string | null;
  marketEnd?: string | null;
  marketOffset?: number;
  mismatchedMarketId?: boolean;
  negative?: boolean;
  negativeSelection?: 'language' | 'market' | 'tenant';
  observationShift?: number;
  /** A Registry that answers every read without a current application: settled out of interval, or down. */
  registryAnswer?: 'ENDED' | 'NOT_YET_VALID' | 'UNAVAILABLE';
  registryApplication?: 'absent' | 'changed' | 'stable';
  registryBoundary?: string | null;
  registryChannelDenied?: boolean;
  registryEnd?: string;
  safelyBroaderScope?: boolean;
  wrongPredicate?: 'instant' | 'seller' | 'storefront' | 'tenant';
} = {}) => {
  const calls: string[] = [];
  const requests: Parameters<Ports['acquire']>[0][] = [];
  let registryReads = 0;
  let firstRegistryInstant = '';
  let marketInstant = '';
  const ports: Ports = {
    acquire: (request) =>
      Effect.sync(() => {
        calls.push(`issue:${request.audience}`);
        requests.push(request);
        return {
          apiBaseUrl: `https://${request.audience}.example`,
          authorization: `Bearer assertion-${requests.length}` as const,
          compositionRevision,
          expiresAt: 4_102_444_800,
        };
      }),
    // The wire answer is decoded as the client decodes it: an answer the published schema rejects is a failure.
    market: (request, credential, correlation, options) =>
      Effect.suspend(() => {
        calls.push(`market:${credential}`);
        expect(correlation).toBe(scope.correlationId);
        expect(options).toEqual({ baseUrl: 'https://commerce-market-catalog.example', compositionRevision });
        expect(Object.keys(request)).toEqual(['languageTag', 'marketRef', 'sellingLegalEntityRef', 'storefrontRef']);
        const effectiveAt = DateTime.add(DateTime.makeUnsafe(firstRegistryInstant), { milliseconds: marketOffset });
        marketInstant = DateTime.formatIso(effectiveAt);
        const evidenceBoundary = evidenceEnd === undefined ? marketEnd : evidenceEnd;
        const predicateRef = wirePredicate(
          wrongPredicate === 'instant'
            ? DateTime.formatIso(DateTime.add(effectiveAt, { milliseconds: 1 }))
            : marketInstant,
          wrongPredicate === 'seller' ? principalId : request.sellingLegalEntityRef.resourceId,
          wrongPredicate === 'storefront' ? 'other-shop' : request.storefrontRef.appId,
          wrongPredicate === 'tenant' ? otherTenantId : request.storefrontRef.tenantId,
        );
        const selectedMarkets = {
          language: request.marketRef,
          market: { ...request.marketRef, resourceId: principalId },
          tenant: { ...request.marketRef, tenantId: otherTenantId },
        };
        const selection = {
          languageTag: negativeSelection === 'language' ? 'de-DE' : request.languageTag,
          marketRef: negativeSelection === undefined ? request.marketRef : selectedMarkets[negativeSelection],
        };
        const completenessEvidence = {
          observedAt: DateTime.formatIso(DateTime.add(effectiveAt, { milliseconds: observationShift })),
          ownerRevision: 'market-snapshot-7',
          scope: safelyBroaderScope
            ? { declaredScopeRef: 'market:all-current-storefronts', kind: 'SAFELY_BROADER_SCOPE', predicateRef }
            : { kind: 'EXACT_PREDICATE', predicateRef },
        };
        const stamp = {
          completenessEvidence: Object.assign(
            completenessEvidence,
            evidenceBoundary === null ? undefined : { nextApplicabilityBoundary: evidenceBoundary },
          ),
          effectiveAt: marketInstant,
          evaluatedAt: marketInstant,
        };
        if (marketEnd !== null) {
          Object.assign(stamp, { nextApplicabilityBoundary: marketEnd });
        }
        return Schema.decodeUnknownEffect(GuestProjectionMarketTupleOutcomeSchema)(
          negative
            ? {
                ...stamp,
                cause: 'ASSOCIATION_MISSING',
                outcome: 'GUEST_PROJECTION_MARKET_TUPLE_NOT_ELIGIBLE',
                selection,
              }
            : {
                ...stamp,
                outcome: 'GUEST_PROJECTION_MARKET_TUPLE_CURRENT',
                tuple: {
                  ...request,
                  associationRef: {
                    moduleId: 'commerce.market-catalog',
                    resourceId: '10000000-0000-4000-8000-000000000001',
                    resourceType: 'commerce.market-catalog.storefront-association',
                    tenantId,
                  },
                  associationRevision: 7,
                  channel: tuple.channel,
                  marketDefinitionRevisionRef: {
                    moduleId: 'commerce.market-catalog',
                    resourceId: '20000000-0000-4000-8000-000000000001',
                    resourceType: 'commerce.market-catalog.market-definition-revision',
                    tenantId,
                  },
                  marketRef: mismatchedMarketId ? { ...request.marketRef, resourceId: principalId } : request.marketRef,
                },
              },
        );
      }),
    registry: (request, credential, correlation, options) =>
      Effect.gen(function* readRegistry() {
        calls.push(`registry:${credential}`);
        expect(correlation).toBe(scope.correlationId);
        expect(options).toEqual({ baseUrl: 'https://storefront-registry.example', compositionRevision });
        registryReads += 1;
        if (registryReads === 1) {
          firstRegistryInstant = request.effectiveAt;
        } else {
          expect(request.effectiveAt).toBe(marketInstant);
          if (answerAt !== undefined) {
            yield* TestClock.setTime(DateTime.toEpochMillis(answerAt));
          }
        }
        const ownerRevision = changesRevision && registryReads > 1 ? 'storefront-r2' : 'storefront-r1';
        if (registryAnswer === 'UNAVAILABLE') {
          return yield* Schema.decodeUnknownEffect(CurrentStorefrontApplicationResponseSchema)({
            ...request,
            outcome: 'UNAVAILABLE',
            reason: 'Current Storefront application authority is temporarily unavailable',
            retryable: true,
          });
        }
        if (registryAnswer !== undefined) {
          // Registry states both the same way: no revision applies at the instant.
          return yield* Schema.decodeUnknownEffect(CurrentStorefrontApplicationResponseSchema)({
            ...request,
            outcome: 'UNVERIFIABLE',
            reason: 'No registration revision is applicable at the requested instant',
          });
        }
        if (registryChannelDenied) {
          return yield* Schema.decodeUnknownEffect(CurrentStorefrontApplicationResponseSchema)({
            ...request,
            allowedChannels: ['B2B'],
            outcome: 'CHANNEL_NOT_ALLOWED',
            ownerRevision,
            reason: 'Storefront does not allow the requested channel',
          });
        }
        const response = {
          ...request,
          allowedChannels: [tuple.channel],
          allowedOrigins: [],
          effectiveInterval: {
            effectiveFrom: '1970-01-01T00:00:00.000Z',
            effectiveTo: registryReads > 1 ? (changedRegistryEnd ?? registryEnd) : registryEnd,
          },
          lifecycle: 'ACTIVE',
          observedAt: request.effectiveAt,
          outcome: 'CURRENT',
          ownerRevision,
        };
        if (registryBoundary !== null) {
          Object.assign(response, { nextApplicabilityBoundary: registryBoundary });
        }
        if (registryApplication !== 'absent') {
          Object.assign(response, {
            storefrontApplicationId:
              registryApplication === 'changed' && registryReads > 1
                ? otherStorefrontApplicationId
                : storefrontApplicationId,
          });
        }
        return yield* Schema.decodeUnknownEffect(CurrentStorefrontApplicationResponseSchema)(response);
      }),
  };
  return { calls, ports, requests };
};

const testPermittedSource = (app: SourceApp, workload: string) =>
  Effect.gen(function* testSource() {
    const source = verified(app, workload);
    const { calls, ports, requests } = harness();
    const facts = yield* readGuestProjectionOwnerFacts(source, tuple, ports);
    expect(calls).toEqual([
      'issue:storefront-registry',
      'registry:Bearer assertion-1',
      'issue:commerce-market-catalog',
      'market:Bearer assertion-2',
      'issue:storefront-registry',
      'registry:Bearer assertion-3',
    ]);
    expect(facts.market).toMatchObject({
      effectiveAt: facts.evaluatedAt,
      kind: 'ELIGIBLE',
      unchangedUntil: DateTime.makeUnsafe(boundary),
    });
    expect(facts.registry).toMatchObject({
      effectiveAt: facts.evaluatedAt,
      ownerRevision: 'storefront-r1',
      storefrontApplicationId,
    });
    expect(facts.market).not.toHaveProperty('effectiveFrom');
    expect(facts.registry).not.toHaveProperty('effectiveFrom');
    for (const request of requests) {
      const rule = guestProjectionWorkloadCalls.find(
        (call) => call.audience === request.audience && call.sourceWorkloadKey === workload,
      );
      const requirement = guestProjectionOperationRequirements.find((item) =>
        item.callers.some((caller) => caller.declarationKey === rule?.declarationKey),
      );
      expect(rule).toBeDefined();
      expect(requirement).toBeDefined();
      expect(request).toEqual({
        audience: request.audience,
        callingAppId: 'commerce-customer-context',
        legalEntityScope: 'subject',
        requestCorrelation: scope.correlationId,
        subject: {
          _tag: 'RegisteredAssertion',
          declarationKey: rule?.declarationKey,
          operationRequirementKey: requirement?.key,
          scope: source,
        },
      });
    }
  });

it.effect('binds a fresh assertion to each owner request from Search', () =>
  testPermittedSource('commerce-search', searchWorkload).pipe(withStandInDatabaseClock),
);
it.effect('binds a fresh assertion to each owner request from Assortment', () =>
  testPermittedSource('assortment', assortmentWorkload).pipe(withStandInDatabaseClock),
);

it.effect('fails the read if the Registry revision changes around Market', () =>
  Effect.gen(function* testChange() {
    const { calls, ports } = harness({ changesRevision: true });
    const source = verified('commerce-search', searchWorkload);
    const result = yield* Effect.result(readGuestProjectionOwnerFacts(source, tuple, ports));
    expect(Result.isFailure(result)).toBe(true);
    expect(result).toMatchObject({ failure: { reason: expect.any(String) } });
    expect(calls.at(-1)).toBe('registry:Bearer assertion-3');
  }).pipe(withStandInDatabaseClock),
);

it.effect('fails the read unless Registry returns one Storefront application identity around Market', () =>
  Effect.gen(function* testApplicationIdentity() {
    const cases = [{ registryApplication: 'absent' }, { registryApplication: 'changed' }] as const;
    yield* Effect.forEach([...cases], (settings) =>
      Effect.gen(function* rejectApplicationIdentity() {
        const { calls, ports } = harness(settings);
        const source = verified('commerce-search', searchWorkload);
        const failure = yield* Effect.flip(readGuestProjectionOwnerFacts(source, tuple, ports));
        expect(Schema.is(GuestProjectionOwnerFactsUnavailable)(failure)).toBe(true);
        expect(failure).toMatchObject({ reason: expect.any(String) });
        expect(calls.at(-1)).toBe('registry:Bearer assertion-3');
      }),
    );
  }).pipe(withStandInDatabaseClock),
);

it.effect('refuses interactive people and a workload presented by the wrong source', () =>
  Effect.gen(function* testRefusal() {
    const { calls, ports } = harness();
    const person = trustVerifiedGatewayPrincipalContext({ ...scope, authMethod: 'session' }, compositionRevision);
    const wrongSource = verified('commerce-search', assortmentWorkload);
    const results = yield* Effect.all([
      Effect.result(readGuestProjectionOwnerFacts(person, tuple, ports)),
      Effect.result(readGuestProjectionOwnerFacts(wrongSource, tuple, ports)),
    ]);
    expect(results.every(Result.isFailure)).toBe(true);
    expect(calls).toEqual([]);
  }),
);

it('pins only the two source workloads for each seller-bound owner read', () => {
  expect(guestProjectionWorkloadCalls).toHaveLength(4);
  expect(guestProjectionOperationRequirements.map(({ callers, key }) => ({ callers, key }))).toEqual(
    [guestProjectionRegistryCall, guestProjectionMarketCall].map((call) => ({
      callers: [
        { declarationKey: call.declarationKey, kind: 'registered', legalEntityScope: 'subject', pinPrincipal: false },
      ],
      key: call.operationRequirementKey,
    })),
  );
  expect(
    guestProjectionWorkloadCalls.map(({ audience, legalEntityScope, sourceWorkloadKey, workloadKey }) => [
      audience,
      legalEntityScope,
      sourceWorkloadKey,
      workloadKey,
    ]),
  ).toEqual([
    ['storefront-registry', 'optional', assortmentWorkload, targetWorkload],
    ['storefront-registry', 'optional', searchWorkload, targetWorkload],
    ['commerce-market-catalog', 'required', assortmentWorkload, targetWorkload],
    ['commerce-market-catalog', 'required', searchWorkload, targetWorkload],
  ]);
  expect(guestProjectionWorkloadCalls.every((call) => !('workerKey' in call))).toBe(true);
});

const searchSource = () => verified('commerce-search', searchWorkload);
const atBoundary = DateTime.makeUnsafe(boundary);

it.effect('checks both exclusive ends at completion without moving the owner instant', () =>
  Effect.forEach([true, false], (registryFirst) =>
    Effect.gen(function* checkExpiry() {
      const ends = registryFirst
        ? { marketEnd: laterBoundary, registryEnd: boundary }
        : { marketEnd: boundary, registryEnd: laterBoundary };
      const expiry = registryFirst ? 'Registry' : 'Market';
      const registryBoundary = ends.registryEnd;
      const justBefore = DateTime.subtract(atBoundary, { milliseconds: 1 });
      yield* TestClock.setTime(DateTime.toEpochMillis(initialClock));
      const timely = harness({ ...ends, answerAt: justBefore, registryBoundary });
      const facts = yield* readGuestProjectionOwnerFacts(searchSource(), tuple, timely.ports);
      expect(facts.evaluatedAt).toEqual(DateTime.add(initialClock, { milliseconds: 1 }));
      yield* TestClock.setTime(DateTime.toEpochMillis(initialClock));
      const expired = harness({ ...ends, answerAt: atBoundary, registryBoundary });
      const failure = yield* Effect.flip(readGuestProjectionOwnerFacts(searchSource(), tuple, expired.ports));
      expect(failure).toMatchObject({
        reason: `${expiry} projection facts expired before the answer`,
      });
    }),
  ).pipe(withStandInDatabaseClock),
);

it.effect(
  'keeps the Registry interval end in the fact and basis even without a boundary or with a later boundary',
  () =>
    Effect.forEach([null, laterBoundary], (registryBoundary) =>
      Effect.gen(function* checkHorizon() {
        const { ports } = harness({ marketEnd: null, registryBoundary });
        const facts = yield* readGuestProjectionOwnerFacts(searchSource(), tuple, ports);
        expect(facts.registry).toMatchObject({ kind: 'CURRENT', unchangedUntil: atBoundary });
        expect(facts.market).not.toHaveProperty('unchangedUntil');
        const basis = yield* assessGuestProjectionBasis(facts);
        expect(basis).toMatchObject({
          basis: { interval: { validUntil: atBoundary } },
          outcome: 'ELIGIBLE_PROJECTION_BASIS',
        });
      }),
    ).pipe(withStandInDatabaseClock),
);

it.effect('keys the slice on the application end, not on an earlier Registry recheck boundary', () =>
  Effect.gen(function* checkRecheckBoundary() {
    // The Registry may be relied on only until its recheck boundary, which precedes both the application end and the
    // Market end. The build read is fenced by it, but the material basis is the one the live admission states for the
    // same answer: the application end, so a live admission and a build of one unchanged slice share one key.
    const { ports } = harness({ marketEnd: laterBoundary, registryBoundary: boundary, registryEnd: laterBoundary });
    const facts = yield* readGuestProjectionOwnerFacts(searchSource(), tuple, ports);
    expect(facts.registry).toMatchObject({ kind: 'CURRENT', unchangedUntil: DateTime.makeUnsafe(laterBoundary) });
    const basis = yield* assessGuestProjectionBasis(facts);
    expect(basis).toMatchObject({
      basis: { interval: { validUntil: DateTime.makeUnsafe(laterBoundary) } },
      outcome: 'ELIGIBLE_PROJECTION_BASIS',
    });
  }).pipe(withStandInDatabaseClock),
);

it.effect('accepts an earlier atomic Market instant but still fences Registry revision and horizon', () =>
  Effect.gen(function* checkEarlierInstant() {
    yield* TestClock.setTime(DateTime.toEpochMillis(initialClock));
    const settings = { marketEnd: null, marketOffset: -1, registryBoundary: laterBoundary } as const;
    const earlier = harness(settings);
    const facts = yield* readGuestProjectionOwnerFacts(searchSource(), tuple, earlier.ports);
    const marketAt = DateTime.subtract(initialClock, { milliseconds: 1 });
    expect(facts).toMatchObject({
      evaluatedAt: marketAt,
      market: { effectiveAt: marketAt },
      registry: { effectiveAt: marketAt },
    });
    const revision = harness({ ...settings, changesRevision: true });
    const horizon = harness({ ...settings, changedRegistryEnd: laterBoundary });
    const outcomes = yield* Effect.all([
      Effect.flip(readGuestProjectionOwnerFacts(searchSource(), tuple, revision.ports)),
      Effect.flip(readGuestProjectionOwnerFacts(searchSource(), tuple, horizon.ports)),
    ]);
    expect(outcomes).toMatchObject([{ reason: expect.any(String) }, { reason: expect.any(String) }]);
  }).pipe(withStandInDatabaseClock),
);

it.effect('requires exact Market scope even when broader evidence names the correct predicate', () =>
  Effect.gen(function* checkMarketScope() {
    yield* TestClock.setTime(DateTime.toEpochMillis(initialClock));
    const broader = harness({ safelyBroaderScope: true });
    const failure = yield* Effect.flip(readGuestProjectionOwnerFacts(searchSource(), tuple, broader.ports));
    expect(Schema.is(GuestProjectionOwnerFactsUnavailable)(failure)).toBe(true);

    const exact = harness();
    const facts = yield* readGuestProjectionOwnerFacts(searchSource(), tuple, exact.ports);
    expect(facts.market).toMatchObject({ kind: 'ELIGIBLE', unchangedUntil: atBoundary });
  }).pipe(withStandInDatabaseClock),
);

it.effect('rejects wrong Market predicates and contradictory optional boundaries', () =>
  Effect.gen(function* checkEvidence() {
    const cases = [
      { wrongPredicate: 'instant' },
      { wrongPredicate: 'seller' },
      { negative: true, wrongPredicate: 'storefront' },
      { evidenceEnd: laterBoundary },
      { evidenceEnd: boundary, marketEnd: null },
      { evidenceEnd: null },
    ] as const;
    yield* Effect.forEach([...cases], (settings) =>
      Effect.gen(function* rejectEvidence() {
        const { ports } = harness(settings);
        const failure = yield* Effect.flip(readGuestProjectionOwnerFacts(searchSource(), tuple, ports));
        expect(Schema.is(GuestProjectionOwnerFactsUnavailable)(failure)).toBe(true);
      }),
    );
    const matching = harness({ negative: true });
    const facts = yield* readGuestProjectionOwnerFacts(searchSource(), tuple, matching.ports);
    expect(facts.market).toEqual({ kind: 'NOT_APPLICABLE' });
  }).pipe(withStandInDatabaseClock),
);

it.effect('treats a negative swapped in any bound coordinate as unavailable, never as absence', () =>
  Effect.gen(function* checkNegativeBinding() {
    yield* TestClock.setTime(DateTime.toEpochMillis(initialClock));
    const swaps = [
      { negativeSelection: 'language' },
      { negativeSelection: 'market' },
      { negativeSelection: 'tenant' },
      { wrongPredicate: 'tenant' },
      { wrongPredicate: 'seller' },
      { wrongPredicate: 'storefront' },
      { wrongPredicate: 'instant' },
      { observationShift: 1 },
      { evidenceEnd: laterBoundary },
    ] as const;
    yield* Effect.forEach([...swaps], (swap) =>
      Effect.gen(function* rejectSwap() {
        const { ports } = harness({ ...swap, negative: true });
        const failure = yield* Effect.flip(readGuestProjectionOwnerFacts(searchSource(), tuple, ports));
        expect({ failure: Schema.is(GuestProjectionOwnerFactsUnavailable)(failure), swap }).toEqual({
          failure: true,
          swap,
        });
      }),
    );
    const positiveSwaps = [
      { wrongPredicate: 'tenant' },
      { observationShift: 1 },
      { mismatchedMarketId: true },
    ] as const;
    yield* Effect.forEach([...positiveSwaps], (swap) =>
      Effect.gen(function* rejectPositiveSwap() {
        const { ports } = harness(swap);
        const failure = yield* Effect.flip(readGuestProjectionOwnerFacts(searchSource(), tuple, ports));
        expect(Schema.is(GuestProjectionOwnerFactsUnavailable)(failure)).toBe(true);
      }),
    );
    const negative = yield* readGuestProjectionOwnerFacts(searchSource(), tuple, harness({ negative: true }).ports);
    expect(negative.market).toEqual({ kind: 'NOT_APPLICABLE' });
    const positive = yield* readGuestProjectionOwnerFacts(searchSource(), tuple, harness().ports);
    expect(positive.market).toMatchObject({ kind: 'ELIGIBLE', marketId: tuple.marketId });
  }).pipe(withStandInDatabaseClock),
);

it.effect('classifies seller refusal and noncanonical input distinctly before acquiring credentials', () =>
  Effect.gen(function* checkClassifications() {
    const { calls, ports } = harness();
    const refused = yield* Effect.flip(
      readGuestProjectionOwnerFacts(searchSource(), { ...tuple, sellingLegalEntityId: principalId }, ports),
    );
    const invalid = yield* Effect.flip(
      readGuestProjectionOwnerFacts(searchSource(), { ...tuple, languageTag: 'cs-cz' }, ports),
    );
    expect(Schema.is(GuestProjectionSourceRefused)(refused)).toBe(true);
    expect(refused).toMatchObject({ retryable: false });
    expect(Schema.is(GuestProjectionInvalidTuple)(invalid)).toBe(true);
    expect(invalid).toMatchObject({ retryable: false });
    expect(calls).toEqual([]);
  }),
);

it.effect('preserves the Market fact when Registry denies the channel and rejects a different Market ID', () =>
  Effect.gen(function* checkDeniedChannel() {
    const matching = harness({ registryChannelDenied: true });
    const facts = yield* readGuestProjectionOwnerFacts(searchSource(), tuple, matching.ports);
    expect(facts.market).toMatchObject({ effectiveAt: facts.evaluatedAt, kind: 'ELIGIBLE', marketId: tuple.marketId });
    expect(facts.registry).toEqual({ kind: 'NOT_APPLICABLE' });
    const basis = yield* assessGuestProjectionBasis(facts);
    expect(basis).toEqual({ outcome: 'NOT_APPLICABLE' });

    const mismatched = harness({ mismatchedMarketId: true, registryChannelDenied: true });
    const failure = yield* Effect.flip(readGuestProjectionOwnerFacts(searchSource(), tuple, mismatched.ports));
    expect(Schema.is(GuestProjectionOwnerFactsUnavailable)(failure)).toBe(true);
    expect(failure).toMatchObject({ reason: expect.any(String) });
    expect(mismatched.calls.at(-1)).toBe('market:Bearer assertion-2');
  }).pipe(withStandInDatabaseClock),
);

it.effect('classifies Market transport failures as owner facts unavailable', () =>
  Effect.gen(function* checkTransportFailure() {
    const { ports } = harness();
    const transportFailure = new HttpClientError.HttpClientError({
      reason: new HttpClientError.TransportError({
        description: 'Market connection failed',
        request: HttpClientRequest.post('https://commerce-market-catalog.invalid'),
      }),
    });
    const failure = yield* Effect.flip(
      readGuestProjectionOwnerFacts(searchSource(), tuple, { ...ports, market: () => Effect.fail(transportFailure) }),
    );
    expect(Schema.is(GuestProjectionOwnerFactsUnavailable)(failure)).toBe(true);
    expect(failure).toMatchObject({ cause: transportFailure });
  }).pipe(withStandInDatabaseClock),
);

it.effect('settles a storefront not yet valid or ended as no Guest slice, and keeps an outage unavailable', () =>
  Effect.gen(function* checkInterval() {
    for (const registryAnswer of ['NOT_YET_VALID', 'ENDED'] as const) {
      const facts = yield* readGuestProjectionOwnerFacts(searchSource(), tuple, harness({ registryAnswer }).ports);
      expect(facts.registry).toEqual({ kind: 'NOT_APPLICABLE' });
      expect(yield* assessGuestProjectionBasis(facts)).toEqual({ outcome: 'NOT_APPLICABLE' });
    }
    const outage = yield* Effect.flip(
      readGuestProjectionOwnerFacts(searchSource(), tuple, harness({ registryAnswer: 'UNAVAILABLE' }).ports),
    );
    expect(Schema.is(GuestProjectionOwnerFactsUnavailable)(outage)).toBe(true);
  }).pipe(withStandInDatabaseClock),
);

it.effect('makes a storefront a Guest slice on the first pass after it becomes valid', () =>
  Effect.gen(function* checkLaterValid() {
    const early = harness({ registryAnswer: 'NOT_YET_VALID' });
    const before = yield* readGuestProjectionOwnerFacts(searchSource(), tuple, early.ports);
    expect(yield* assessGuestProjectionBasis(before)).toEqual({ outcome: 'NOT_APPLICABLE' });
    const later = yield* readGuestProjectionOwnerFacts(searchSource(), tuple, harness().ports);
    expect(yield* assessGuestProjectionBasis(later)).toMatchObject({ outcome: 'ELIGIBLE_PROJECTION_BASIS' });
  }).pipe(withStandInDatabaseClock),
);
