import { CoreSearchResourceRefSchema } from '@app/core-runtime';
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
import { makeExecutionStandIn } from '@app/core-runtime/testing/sdk';
import { DateTime, Effect, Option, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'effect-rstest';
import { verifyDiscoveryRelease } from '../../src/query/release.ts';
import type { DiscoveryReleaseEvidence } from '../../src/query/release.ts';
import { discoveryQueryCalls } from '../../src/requirements/query-calls.ts';
import { coreSearchStructuredCursorAfter } from '@app/core-runtime/search/structured/contracts';
import type { CoreSearchStructuredHit } from '@app/core-runtime/search/structured/contracts';
import { filterReleasedPage } from '../../src/query/discovery-pipeline.ts';
import { QueryUnavailable } from '../../src/query/outcome.ts';
import { queryUnavailable } from '../../src/query/slice-directory.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const calls = discoveryQueryCalls('commerce.search.api.storefront-search');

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
  productRefs: [legalEntityId, scope.principalId].map((resourceId) => ({
    moduleId: 'commerce.catalog',
    resourceId,
    resourceType: 'commerce.catalog.product',
    tenantId,
  })),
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
  productRefs: coverageRequest.productRefs,
  readAt,
  seal: coverageRequest.seal,
};
const basis = { activeRevision: '1', fingerprint: 'a'.repeat(64), invalidationRevision: '2', scopeId: '1' };
const hits = evidence.productRefs.map((ref): CoreSearchStructuredHit => ({
  codeMatches: [],
  document: {
    archived: false,
    facets: [],
    metadata: [],
    ref: Schema.decodeUnknownSync(CoreSearchResourceRefSchema)(ref),
    sourceRevision: 'b'.repeat(64),
    title: 'Vrtačka',
  },
  key: { rowId: ref.resourceId },
  matchedMembers: [],
  pinned: false,
  protected: false,
  slots: [{ mechanism: 'direct', roles: ['t'] }],
  tier: 'exact_title',
}));
const page = {
  basis,
  counts: [],
  hits,
  next: coreSearchStructuredCursorAfter(basis, { rowId: scope.principalId }),
  total: 3,
};
const release = (coverage: GuestCoverageVerifyResponse) =>
  Effect.gen(function* releasePage() {
    const { call } = makeExecutionStandIn(calls, {
      answers: { coverage: () => Effect.succeed({ _tag: 'Ok', value: coverage }) },
      operationAt: readAt,
      services: () => ({}),
    });
    const proof = yield* verifyDiscoveryRelease(evidence, { call, scope }, () => Effect.succeed(evidence.identity));
    return yield* filterReleasedPage(page, proof, Option.none(), { matchedMembers: 0, total: true }, false, [], () =>
      queryUnavailable(scope, 'QueryProjectionUnavailable'),
    );
  });

describe('discovery uncertainty', () => {
  it.effect('H4-04 omits only uncertain scope without classifying the Product as ineligible', () =>
    Effect.gen(function* omitUntilCurrent() {
      yield* TestClock.setTime(epoch);
      const interval = { validFrom: at(-50), validUntil: at(1000) };
      const catchingUp = yield* release({
        ...interval,
        rejectedProductRefs: evidence.productRefs.slice(0, 1),
        status: 'CATCHING_UP',
      });
      expect(catchingUp).toEqual({
        facets: { state: 'unavailable' },
        page: { basis, counts: [], hits: hits.slice(1) },
        total: null,
      });
      const current = yield* release({ ...interval, status: 'CURRENT' });
      expect(current.page).toEqual(page);
      expect(current.total).toBe(3);
    }).pipe(withStandInDatabaseClock),
  );
  it.effect(
    'H4-04 keeps all-uncertain Product candidates a safe empty group without completeness or Partial metadata',
    () =>
      Effect.gen(function* omitEveryCandidate() {
        yield* TestClock.setTime(epoch);
        const interval = { validFrom: at(-50), validUntil: at(1000) };
        const catchingUp = yield* release({
          ...interval,
          rejectedProductRefs: evidence.productRefs,
          status: 'CATCHING_UP',
        });
        // Every candidate is uncertain, yet the public product group is a valid empty page: no count, total,
        // continuation or Partial metadata leaks, and it is not reported as an outage.
        expect(catchingUp).toEqual({
          facets: { state: 'unavailable' },
          page: { basis, counts: [], hits: [] },
          total: null,
        });
      }).pipe(withStandInDatabaseClock),
  );
  it.effect('H5-R09 requires owner proof even for an empty page', () =>
    Effect.gen(function* missingOwnerProof() {
      yield* TestClock.setTime(epoch);
      const ownerUnavailable = { _tag: 'Unavailable', reason: 'Owner unavailable', retryable: true } as const;
      const { call } = makeExecutionStandIn(calls, {
        answers: { coverage: () => Effect.succeed(ownerUnavailable) },
        operationAt: readAt,
        services: () => ({}),
      });
      const failure = yield* Effect.flip(
        verifyDiscoveryRelease({ ...evidence, productRefs: [] }, { call, scope }, () =>
          Effect.die('Cannot recheck an unproven page'),
        ),
      );
      expect(failure).toBeInstanceOf(QueryUnavailable);
      expect(failure).toMatchObject({ code: 'commerce_search_unavailable', retryable: true });
    }),
  );
});
