import { VerifyGuestDiscoveryCoverageRequestSchema } from '@app/assortment-contracts/verify-guest-discovery-coverage';
import type { GuestCoverageVerifyResponse } from '@app/assortment-contracts/guest-discovery-coverage';
import {
  CatalogSearchBasisSchema,
  catalogSearchBasisStamp,
} from '@app/catalog-selection-contracts/catalog-search-basis';
import {
  GuestStorefrontDiscoveryContextSchema,
  guestDiscoveryEvidenceType,
  guestDiscoveryOwner,
} from '@app/commerce-customer-context-contracts/guest-storefront-discovery-context';
import { OntosModuleRequirementsSchema } from '@app/core-runtime';
import { makeExecutionStandIn } from '@app/core-runtime/testing/sdk';
import { DateTime, Deferred, Effect, Fiber, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'effect-rstest';
import {
  declaredCallsIssues,
  moduleDependencyDeclarationsIssue,
} from '../../../../packages/core-runtime/src/modules/module-dependency-contracts.ts';
import { verifyDiscoveryRelease } from '../../src/query/release.ts';
import type { DiscoveryReleaseContext, DiscoveryReleaseEvidence } from '../../src/query/release.ts';
import { discoveryQueryCalls, discoveryQueryRequirements } from '../../src/requirements/query-calls.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const entrypoints = [
  'commerce.search.api.storefront-product-search',
  'commerce.search.api.storefront-search',
  'commerce.search.api.storefront-search-suggestions',
] as const;
const calls = discoveryQueryCalls(entrypoints[1]);

const tenantId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const legalEntityId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const storefrontApplicationId = '00000000-0000-4000-8000-000000000000';
const trustedStorefrontId = 'kitchen-shop';
const scope = {
  authMethod: 'api_key' as const,
  correlationId: 'query-release',
  legalEntityId,
  principalId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
  tenantId,
  trustedStorefrontId,
};
const epoch = 1_800_000_000_000;
const readAt = DateTime.makeUnsafe(epoch);
const at = (offset: number) => DateTime.makeUnsafe(epoch + offset);
const tuple = {
  channel: 'B2C',
  languageTag: 'cs',
  marketId: 'online-cz',
  sellingLegalEntityId: legalEntityId,
  storefrontAppId: trustedStorefrontId,
  tenantId,
};
const basisKey = `v1:${'a'.repeat(64)}`;
const guest = Schema.decodeUnknownSync(GuestStorefrontDiscoveryContextSchema)({
  ...tuple,
  evaluatedAt: DateTime.formatIso(at(-100)),
  guestEvidence: {
    evidenceRef: {
      moduleId: guestDiscoveryOwner,
      resourceId: basisKey,
      resourceType: guestDiscoveryEvidenceType,
      tenantId,
    },
    ownerModuleId: guestDiscoveryOwner,
  },
  materialBasis: {
    basisKey,
    interval: { validUntil: DateTime.formatIso(at(2000)) },
    revisions: {
      marketAssociationId: legalEntityId,
      marketAssociationRevision: 1,
      marketDefinitionRevisionId: legalEntityId,
      registryOwnerRevision: '1',
    },
    storefrontApplicationId,
    tuple,
  },
  nextApplicabilityBoundary: DateTime.formatIso(at(2000)),
  subject: { kind: 'GUEST', subjectRef: basisKey },
});
const catalogBasis = Schema.decodeUnknownSync(CatalogSearchBasisSchema)({
  incarnation: legalEntityId,
  inventoryEpoch: '1',
  locale: tuple.languageTag,
  schemaVersion: '1',
  sourceEpoch: '2',
  tenantId,
});
const coverageRequest = Schema.decodeUnknownSync(VerifyGuestDiscoveryCoverageRequestSchema)({
  channel: guest.channel,
  languageTag: guest.languageTag,
  marketId: guest.marketId,
  productRefs: [],
  seal: {
    catalogBasis: catalogSearchBasisStamp(catalogBasis),
    classificationBasis: 'assignments:1;hierarchy:1',
    digest: `v1-${'a'.repeat(64)}`,
    policyEpoch: '1',
    setId: legalEntityId,
    sliceBasisKey: basisKey,
    validFrom: DateTime.formatIso(at(-200)),
    validUntil: DateTime.formatIso(at(2000)),
  },
});
const { productRefs, seal: otherSeal } = Schema.decodeUnknownSync(VerifyGuestDiscoveryCoverageRequestSchema)({
  ...coverageRequest,
  productRefs: [legalEntityId, scope.principalId].map((resourceId) => ({
    moduleId: 'commerce.catalog',
    resourceId,
    resourceType: 'commerce.catalog.product',
    tenantId,
  })),
  seal: {
    ...coverageRequest.seal,
    sliceBasisKey: `v1:${'b'.repeat(64)}`,
    validFrom: DateTime.formatIso(at(-200)),
    validUntil: DateTime.formatIso(at(2000)),
  },
});
const evidence: DiscoveryReleaseEvidence = {
  catalogBasis,
  facets: [],
  guest,
  identity: {
    analyzerIdentity: 'analyzer',
    catalogBasis,
    configurationGeneration: 1,
    coreActiveRevision: '1',
    coreInvalidationRevision: '2',
    laneId: 'serving',
    profileFingerprint: 'profile',
    releaseDeadline: at(2000),
    sealDigest: coverageRequest.seal.digest,
    sealRevision: '1',
    sliceBasisKey: basisKey,
  },
  laneValidUntil: at(2000),
  productRefs: [],
  readAt,
  seal: coverageRequest.seal,
};
const withDeadline = (deadline: DateTime.Utc | null): DiscoveryReleaseEvidence => ({
  ...evidence,
  identity: { ...evidence.identity, releaseDeadline: deadline },
  laneValidUntil: deadline,
});
const withCatalogBasis = (basis: DiscoveryReleaseEvidence['catalogBasis']): DiscoveryReleaseEvidence => ({
  ...evidence,
  catalogBasis: basis,
  identity: { ...evidence.identity, catalogBasis: basis },
  seal: { ...evidence.seal, catalogBasis: catalogSearchBasisStamp(basis) },
});
const currentCoverage = { status: 'CURRENT', validFrom: at(-50), validUntil: at(1000) } as const;

const withAnswers = (coverage: GuestCoverageVerifyResponse) =>
  makeExecutionStandIn(calls, {
    answers: {
      coverage: () => Effect.succeed({ _tag: 'Ok', value: coverage }),
      guest: () => Effect.die('Release must not replay Guest admission'),
    },
    operationAt: readAt,
    services: () => ({}),
  });

const verifyPage = (page: DiscoveryReleaseEvidence, context: DiscoveryReleaseContext) =>
  verifyDiscoveryRelease(page, context, () =>
    Effect.sync(() => ({ ...page.identity, catalogBasis: { ...page.identity.catalogBasis } })),
  );

const expectUnavailable = (page: DiscoveryReleaseEvidence, coverage: GuestCoverageVerifyResponse) => {
  const { call } = withAnswers(coverage);
  return verifyPage(page, { call, scope }).pipe(
    Effect.flip,
    Effect.tap((failure) =>
      Effect.sync(() => expect(failure).toMatchObject({ code: 'commerce_search_unavailable', retryable: true })),
    ),
  );
};

const rejectChange = (initial: DateTime.Utc | null, fresh: DateTime.Utc | null) =>
  Effect.gen(function* recheckDeadline() {
    const { call, steps } = withAnswers(currentCoverage);
    const page = withDeadline(initial);
    const failure = yield* verifyDiscoveryRelease(page, { call, scope }, () =>
      Effect.succeed({ ...page.identity, releaseDeadline: fresh }),
    ).pipe(Effect.flip);
    expect(failure).toMatchObject({ code: 'commerce_search_unavailable', retryable: true });
    expect(steps).toHaveLength(1);
  });

describe('discovery release', () => {
  it.effect('allows unaffected hits while the Catalog catches up and carries the rejected Product refs', () =>
    Effect.gen(function* verifyCatchUp() {
      yield* TestClock.setTime(epoch);
      const rejectedProductRefs = productRefs.slice(0, 1);
      const { call } = withAnswers({ ...currentCoverage, rejectedProductRefs, status: 'CATCHING_UP' });
      const proof = yield* verifyPage({ ...evidence, productRefs }, { call, scope });
      expect(proof.rejectedProductRefs).toEqual(rejectedProductRefs);
      expect(proof.allowsReleaseAt(at(1000))).toBe(false);
    }).pipe(withStandInDatabaseClock),
  );

  it('declares distinct requirements for all Guest calls, the signed-in calls and the listing-only Retail pricing', () => {
    const operations = entrypoints.flatMap(discoveryQueryRequirements);
    const requirements = Schema.decodeUnknownSync(OntosModuleRequirementsSchema)({
      coreCapabilities: [],
      intrinsic: [],
      operations,
      schemaVersion: '1',
    });
    expect(
      moduleDependencyDeclarationsIssue({
        api: [],
        moduleId: 'commerce.search',
        operationContracts: [],
        requirements,
      }),
    ).toBeUndefined();
    // Nine Guest, per storefront read the signed-in admission, the Retail disclosure and the company coverage, the
    // listing's Retail pricing, and the listing and Full Search stock roster.
    expect(new Set(operations.map(({ key }) => key)).size).toBe(21);
    for (const consumerEntrypointKey of entrypoints) {
      const declared = discoveryQueryCalls(consumerEntrypointKey);
      expect(
        declaredCallsIssues({
          calls: declared,
          consumerEntrypointKey,
          consumerKind: 'read',
          registeredWorkloadCalls: [],
          requirements,
        }),
      ).toEqual([]);
      const byKey = new Map(operations.map((requirement) => [requirement.key, requirement]));
      expect(
        Object.entries(declared).map(([name, { operation, requirementKey }]) => [
          name,
          operation.provider.entrypointKey,
          byKey.get(requirementKey)?.callers,
        ]),
      ).toEqual([
        [
          'coverage',
          'commerce.assortment.api.verify-guest-discovery-coverage',
          [{ kind: 'person', legalEntityScope: 'subject' }],
        ],
        [
          'decideNow',
          'commerce.assortment.api.decide-guest-discovery-now',
          [{ kind: 'person', legalEntityScope: 'subject' }],
        ],
        [
          'guest',
          'commerce.customer-context.api.guest-storefront-discovery-context',
          [{ kind: 'person', legalEntityScope: 'subject' }],
        ],
        [
          'companyCoverage',
          'commerce.assortment.api.verify-counterparty-discovery-coverage',
          [{ kind: 'person', legalEntityScope: 'subject' }],
        ],
        [
          'disclosure',
          'commerce.assortment.api.discovery-disclosure',
          [{ kind: 'person', legalEntityScope: 'subject' }],
        ],
        [
          'signedIn',
          'commerce.customer-context.api.signed-in-storefront-discovery-context',
          [{ kind: 'person', legalEntityScope: 'subject' }],
        ],
        ...(consumerEntrypointKey === entrypoints[0]
          ? [
              [
                'catalogPricing',
                'commerce.catalog.api.catalog-retail-search-pricing',
                [{ kind: 'person', legalEntityScope: 'subject' }],
              ],
            ]
          : []),
        ...(consumerEntrypointKey === entrypoints[0] || consumerEntrypointKey === entrypoints[1]
          ? [
              [
                'stockRoster',
                'commerce.catalog.api.catalog-retail-search-pricing',
                [{ kind: 'person', legalEntityScope: 'subject' }],
              ],
            ]
          : []),
      ]);
    }
  });

  it.effect('makes only the combined coverage call at top level and rechecks after it, even for zero hits', () =>
    Effect.gen(function* orderedRelease() {
      yield* TestClock.setTime(epoch);
      const finishCoverage = yield* Deferred.make<boolean>();
      const coverageStarted = yield* Deferred.make<boolean>();
      const order: string[] = [];
      const { call, steps } = makeExecutionStandIn(calls, {
        answers: {
          coverage: (request) =>
            Effect.gen(function* coverage() {
              expect(request).toEqual(coverageRequest);
              yield* Deferred.succeed(coverageStarted, true);
              yield* Deferred.await(finishCoverage);
              order.push('coverage');
              return { _tag: 'Ok', value: { ...currentCoverage, validFrom: at(2) } } as const;
            }),
          guest: () => Effect.die('Release must not replay Guest admission'),
        },
        operationAt: readAt,
        services: () => ({}),
      });
      const fiber = yield* verifyDiscoveryRelease(evidence, { call, scope }, () =>
        Effect.gen(function* recheck() {
          order.push('recheck');
          yield* TestClock.setTime(epoch + 4);
          return { ...evidence.identity, catalogBasis: { ...catalogBasis } };
        }),
      ).pipe(Effect.forkChild);
      yield* Deferred.await(coverageStarted);
      expect(order).toEqual([]);
      yield* Deferred.succeed(finishCoverage, true);
      const proof = yield* Fiber.join(fiber);
      expect(proof.releasedAt).toEqual(at(4));
      expect(proof.allowsReleaseAt(at(3))).toBe(false);
      expect(proof.allowsReleaseAt(at(4))).toBe(true);
      expect(order).toEqual(['coverage', 'recheck']);
      expect(proof.allowsReleaseAt(at(999))).toBe(true);
      expect(proof.allowsReleaseAt(at(1000))).toBe(false);
      expect(proof.allowsReleaseAt(at(999))).toBe(true);
      expect(order).toEqual(['coverage', 'recheck']);
      // Exactly one top-level owner call: Catalog's basis is observed inside Assortment's verifier.
      expect(steps).toHaveLength(1);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('passes through explicit market selection and rejects changed publication identity', () =>
    Effect.gen(function* explicitMarket() {
      yield* TestClock.setTime(epoch);
      const requestedMarketId = guest.marketId;
      const page = { ...evidence, requestedMarketId };
      const { call } = makeExecutionStandIn(calls, {
        answers: {
          coverage: (request) => {
            expect(request).toEqual({ ...coverageRequest, requestedMarketId });
            return Effect.succeed({ _tag: 'Ok', value: currentCoverage });
          },
        },
        operationAt: readAt,
        services: () => ({}),
      });
      expect((yield* verifyPage(page, { call, scope })).releasedAt).toEqual(readAt);
      yield* Effect.forEach(
        [{ coreInvalidationRevision: '3' }, { catalogBasis: { ...catalogBasis, inventoryEpoch: '3' } }],
        (change) =>
          verifyDiscoveryRelease(page, { call, scope }, () => Effect.succeed({ ...page.identity, ...change })).pipe(
            Effect.flip,
            Effect.tap((failure) =>
              Effect.sync(() =>
                expect(failure).toMatchObject({ code: 'commerce_search_unavailable', retryable: true }),
              ),
            ),
          ),
      );
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('rejects a first identity that does not match the evidence before calling owners', () =>
    Effect.gen(function* mismatchedIdentity() {
      yield* TestClock.setTime(epoch);
      const { call, steps } = withAnswers(currentCoverage);
      yield* Effect.forEach(
        [
          { releaseDeadline: null },
          { releaseDeadline: at(1999) },
          { sealDigest: `v1-${'b'.repeat(64)}` },
          { sliceBasisKey: otherSeal.sliceBasisKey },
          { catalogBasis: { ...catalogBasis, inventoryEpoch: '3' } },
        ],
        (change) =>
          verifyDiscoveryRelease({ ...evidence, identity: { ...evidence.identity, ...change } }, { call, scope }, () =>
            Effect.die('Must not recheck mismatched evidence'),
          ).pipe(
            Effect.flip,
            Effect.tap((failure) =>
              Effect.sync(() =>
                expect(failure).toMatchObject({ code: 'commerce_search_unavailable', retryable: true }),
              ),
            ),
          ),
      );
      expect(steps).toEqual([]);
    }),
  );

  it.effect('discards the whole response for every non-current combined verdict, including a zero-hit page', () =>
    Effect.gen(function* rejectedVerdicts() {
      yield* TestClock.setTime(epoch);
      yield* expectUnavailable(evidence, { status: 'STALE' });
      yield* expectUnavailable(evidence, { status: 'UNVERIFIABLE' });
      yield* expectUnavailable({ ...evidence, productRefs }, { status: 'STALE' });
    }),
  );

  it.effect('releases a local category facet but rejects the same facet for a foreign tenant', () =>
    Effect.gen(function* facetScope() {
      yield* TestClock.setTime(epoch);
      const page = (facetTenantId: string): DiscoveryReleaseEvidence => ({
        ...evidence,
        facets: [
          {
            key: { kind: 'category' },
            kind: 'values',
            values: [
              {
                count: 1,
                value: {
                  categoryRef: {
                    moduleId: 'commerce.catalog',
                    resourceId: legalEntityId,
                    resourceType: 'commerce.catalog.product-category',
                    tenantId: facetTenantId,
                  },
                  kind: 'category',
                },
              },
            ],
          },
        ],
      });
      const local = withAnswers(currentCoverage);
      expect((yield* verifyPage(page(tenantId), { call: local.call, scope })).releasedAt).toEqual(readAt);
      const foreign = withAnswers(currentCoverage);
      const failure = yield* verifyPage(page(legalEntityId), { call: foreign.call, scope }).pipe(Effect.flip);
      expect(failure).toMatchObject({ code: 'commerce_search_unavailable', retryable: true });
      expect(foreign.steps).toEqual([]);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('verifies exactly the Product refs on the page and discards it if coverage is stale', () =>
    Effect.gen(function* nonemptyPage() {
      yield* TestClock.setTime(epoch);
      const page = { ...evidence, productRefs };
      const verify = (coverage: GuestCoverageVerifyResponse) => {
        const { call } = makeExecutionStandIn(calls, {
          answers: {
            coverage: (request) => {
              expect(request.productRefs).toEqual(productRefs);
              return Effect.succeed({ _tag: 'Ok', value: coverage });
            },
          },
          operationAt: readAt,
          services: () => ({}),
        });
        return verifyPage(page, { call, scope });
      };
      expect((yield* verify(currentCoverage)).releasedAt).toEqual(readAt);
      const failure = yield* verify({ status: 'STALE' }).pipe(Effect.flip);
      expect(failure).toMatchObject({ code: 'commerce_search_unavailable', retryable: true });
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('discards the response when a verifier is unavailable at the call boundary', () =>
    Effect.gen(function* transportUnavailable() {
      yield* TestClock.setTime(epoch);
      const ownerUnavailable = { _tag: 'Unavailable', reason: 'Owner unavailable', retryable: true } as const;
      const coverageFailure = makeExecutionStandIn(calls, {
        answers: { coverage: () => Effect.succeed(ownerUnavailable) },
        operationAt: readAt,
        services: () => ({}),
      });
      yield* Effect.forEach([coverageFailure], ({ call }) =>
        verifyDiscoveryRelease(evidence, { call, scope }, () =>
          Effect.die('Must not recheck after owner failure'),
        ).pipe(
          Effect.flip,
          Effect.tap((failure) =>
            Effect.sync(() => expect(failure).toMatchObject({ code: 'commerce_search_unavailable', retryable: true })),
          ),
        ),
      );
    }),
  );

  it.effect('rejects a regressing sample and exclusive lane and coverage ends', () =>
    Effect.gen(function* checkIntervals() {
      yield* TestClock.setTime(epoch);
      yield* TestClock.setTime(epoch - 1);
      yield* expectUnavailable(evidence, currentCoverage);
      yield* TestClock.setTime(epoch);
      yield* expectUnavailable(withDeadline(readAt), currentCoverage);
      yield* TestClock.setTime(epoch + 1000);
      yield* expectUnavailable(evidence, currentCoverage);
    }).pipe(withStandInDatabaseClock),
  );
  it.effect('keeps the issued seal separate from the local deadline and expires the same proof without new calls', () =>
    Effect.gen(function* deadlineProof() {
      yield* TestClock.setTime(epoch);
      const { call, steps } = makeExecutionStandIn(calls, {
        answers: {
          coverage: (request) => {
            expect(request).toStrictEqual(coverageRequest);
            return Effect.succeed({ _tag: 'Ok', value: currentCoverage });
          },
        },
        operationAt: readAt,
        services: () => ({}),
      });
      const unbounded = yield* verifyPage(withDeadline(null), { call, scope });
      expect(unbounded.allowsReleaseAt(at(999))).toBe(true);
      const deadline = at(10);
      const page = withDeadline(deadline);
      const freshDeadline = at(10);
      expect(freshDeadline).not.toBe(deadline);
      const proof = yield* verifyDiscoveryRelease(page, { call, scope }, () =>
        Effect.succeed({ ...page.identity, releaseDeadline: freshDeadline }),
      );
      const shorterSeal = yield* verifyPage(
        { ...page, seal: { ...page.seal, validUntil: at(5) } },
        {
          call: withAnswers(currentCoverage).call,
          scope,
        },
      );
      expect(shorterSeal.allowsReleaseAt(at(4))).toBe(true);
      expect(shorterSeal.allowsReleaseAt(at(5))).toBe(false);
      yield* TestClock.setTime(epoch + 9);
      expect(proof.allowsReleaseAt(yield* DateTime.now)).toBe(true);
      yield* TestClock.setTime(epoch + 10);
      expect(proof.allowsReleaseAt(yield* DateTime.now)).toBe(false);
      yield* TestClock.setTime(epoch + 11);
      expect(proof.allowsReleaseAt(yield* DateTime.now)).toBe(false);
      expect(steps).toHaveLength(2);
      yield* expectUnavailable(page, currentCoverage);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('rejects each deadline change after the combined owner proof confirms currentness', () =>
    Effect.gen(function* changedDeadline() {
      yield* TestClock.setTime(epoch);
      yield* rejectChange(null, at(10));
      yield* rejectChange(at(10), null);
      yield* rejectChange(at(10), at(11));
    }),
  );

  it.effect('rejects any Catalog edge within the sampled millisecond, including its start', () =>
    Effect.gen(function* catalogEdge() {
      yield* TestClock.setTime(epoch);
      const bounded = (fraction: string) =>
        withCatalogBasis({
          ...catalogBasis,
          nextBoundary: DateTime.formatIso(readAt).replace(/\.000Z$/u, fraction),
        });
      yield* expectUnavailable(bounded('.000000Z'), currentCoverage);
      yield* expectUnavailable(bounded('.000500Z'), currentCoverage);
      const { call } = withAnswers(currentCoverage);
      const exact = yield* verifyPage(bounded('.002000Z'), { call, scope });
      const inside = yield* verifyPage(bounded('.001500Z'), { call, scope });
      expect(exact.releasedAt).toEqual(readAt);
      expect(exact.allowsReleaseAt(at(1))).toBe(true);
      expect(inside.allowsReleaseAt(at(1))).toBe(false);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('rejects an independently invalid seal, scope and exclusive validity edges', () =>
    Effect.gen(function* evidenceGuards() {
      yield* TestClock.setTime(epoch);
      const { call } = withAnswers(currentCoverage);
      const page = { ...evidence, productRefs };
      expect((yield* verifyPage(page, { call, scope })).releasedAt).toEqual(readAt);
      const [first, ...rest] = productRefs;
      if (first === undefined) {
        return yield* Effect.die('Expected a Product ref on the page');
      }
      const differentLocale = withCatalogBasis({ ...catalogBasis, locale: 'en' });
      const invalidPages: readonly DiscoveryReleaseEvidence[] = [
        { ...page, seal: { ...page.seal, sliceBasisKey: otherSeal.sliceBasisKey } },
        { ...page, seal: { ...page.seal, catalogBasis: catalogSearchBasisStamp(differentLocale.catalogBasis) } },
        { ...differentLocale, productRefs },
        { ...page, productRefs: [{ ...first, tenantId: legalEntityId }, ...rest] },
        { ...page, requestedMarketId: 'online-sk' },
        { ...page, seal: { ...page.seal, validFrom: at(1) } },
        { ...page, seal: { ...page.seal, validUntil: readAt } },
      ];
      return yield* Effect.forEach(invalidPages, (invalidPage) => expectUnavailable(invalidPage, currentCoverage), {
        discard: true,
      });
    }).pipe(withStandInDatabaseClock),
  );
});
