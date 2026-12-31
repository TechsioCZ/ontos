import { filterReleasedPage } from '../../src/query/discovery-pipeline.ts';
import { queryUnavailable } from '../../src/query/slice-directory.ts';
import {
  GuestCoverageBuildIdSchema,
  GuestCoverageBuildResponseSchema,
} from '@app/assortment-contracts/guest-discovery-coverage';
import { LexicalScopeSchema } from '@app/core-runtime/search/lexical/contracts';
import { catalogSearchRefKey } from '@app/catalog-selection-contracts/catalog-search-member';
import {
  CoreSearchStructuredProfileSchema,
  coreSearchStableDigest,
  coreSearchStableJson,
  coreSearchStructuredCursorAfter,
  coreSearchStructuredProfileFingerprint,
} from '@app/core-runtime/search/structured/contracts';
import { ProductRefSchema } from '@app/catalog-selection-contracts/resources/product';
import { OwnerRelationshipSchema } from '@app/core-runtime/search/relations/contract';
import {
  RetrievalMergedHitSchema,
  RetrievalRequestSchema,
  RetrievalEvidenceSchema,
  RetrievalSourceBasisSchema,
  RetrievalGroupSchema,
  RetrievalHardPredicateSchema,
} from '@app/core-runtime/search/retrieval/contracts';
import type { CoreSearchStructuredHit } from '@app/core-runtime/search/structured/contracts';
import type { StructuredSourceWitness } from '../../src/query/j-consumer/evidence.ts';
import { structuredMatchEvidence } from '../../src/query/j-consumer/evidence.ts';
import type { SealedClassificationIndex } from '../../src/query/j-consumer/relations.ts';
import { commerceCompleteSetRead } from '../../src/query/j-consumer/complete-read.ts';
import type { CommerceCompleteReader, SealedCompleteListing } from '../../src/query/j-consumer/complete-read.ts';
import {
  commerceClassificationRelation,
  commerceRelationshipAccess,
  traverseCommerceClassification,
} from '../../src/query/j-consumer/relations.ts';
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
import { Clock, DateTime, Effect, Option, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';
import { verifyDiscoveryRelease } from '../../src/query/release.ts';
import { QueryUnavailable } from '../../src/query/outcome.ts';
import type { DiscoveryReleaseEvidence } from '../../src/query/release.ts';
import { buildDiscoveryDocument } from '../../src/projection/document/build.ts';
import { withPreviousClassificationLayout } from '../support/classification-layouts.ts';
import { discoveryQueryCalls } from '../../src/requirements/query-calls.ts';
import { discoveryCodeTarget } from '../../src/projection/document/evidence.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const entrypoints = [
  'commerce.search.api.storefront-product-search',
  'commerce.search.api.storefront-search',
  'commerce.search.api.storefront-search-suggestions',
] as const;
const calls = discoveryQueryCalls(entrypoints[1]);

const tenantId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const legalEntityId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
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
type GuestTuple = typeof tuple;
const makeGuest = (guestTuple: GuestTuple, guestBasisKey: string) =>
  Schema.decodeUnknownSync(GuestStorefrontDiscoveryContextSchema)({
    ...guestTuple,
    evaluatedAt: DateTime.formatIso(at(-100)),
    guestEvidence: {
      evidenceRef: {
        moduleId: guestDiscoveryOwner,
        resourceId: guestBasisKey,
        resourceType: guestDiscoveryEvidenceType,
        tenantId: guestTuple.tenantId,
      },
      ownerModuleId: guestDiscoveryOwner,
    },
    materialBasis: {
      basisKey: guestBasisKey,
      interval: { validUntil: DateTime.formatIso(at(2000)) },
      revisions: {
        marketAssociationId: legalEntityId,
        marketAssociationRevision: 1,
        marketDefinitionRevisionId: legalEntityId,
        registryOwnerRevision: '1',
      },
      storefrontApplicationId: legalEntityId,
      tuple: guestTuple,
    },
    nextApplicabilityBoundary: DateTime.formatIso(at(2000)),
    subject: { kind: 'GUEST', subjectRef: guestBasisKey },
  });
const guest = makeGuest(tuple, basisKey);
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
const evidence: DiscoveryReleaseEvidence = {
  catalogBasis,
  facets: [],
  guest,
  identity: {
    analyzerIdentity: 'none',
    catalogBasis,
    configurationGeneration: 1,
    coreActiveRevision: '1',
    coreInvalidationRevision: '1',
    laneId: 'first-lane',
    profileFingerprint: 'profile-a',
    releaseDeadline: null,
    sealDigest: coverageRequest.seal.digest,
    sealRevision: '1',
    sliceBasisKey: basisKey,
  },
  laneValidUntil: null,
  productRefs: [],
  readAt,
  seal: coverageRequest.seal,
};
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

const request = Schema.decodeUnknownSync(RetrievalRequestSchema)({
  consumer: 'commerce-search.discovery',
  groups: ['PRODUCTS'],
  hardPredicates: [],
  mode: 'RANK_ONLY',
  paths: ['lexical'],
  requestBinding: 'fixture-binding',
  requiredTextSlots: ['slot-0'],
  tenantId,
});
const input = { group: request.groups[0], ownerSort: { kind: 'none' }, request } as const;
const basis = { activeRevision: '1', fingerprint: 'a'.repeat(64), invalidationRevision: '1', scopeId: '1' };
type CompleteInput = Parameters<CommerceCompleteReader['read']>[1];
type ListingFixture = Omit<SealedCompleteListing, 'coreScopeId' | 'observation' | 'scope'> & {
  readonly page: Omit<SealedCompleteListing['observation']['page'], 'counts'>;
  readonly publication: {
    readonly coreScopeId: SealedCompleteListing['coreScopeId'];
    readonly release: DiscoveryReleaseEvidence;
  };
  readonly root: boolean;
};

const listing: ListingFixture = {
  authority: {
    consumer: request.consumer,
    reads: [],
    requestBinding: request.requestBinding,
    tenantId: request.tenantId,
  },
  members: [],
  page: { basis, hits: [], total: 0 },
  publication: {
    coreScopeId: '1',
    release: evidence,
  },
  root: true,
  witnesses: [],
};

const observePublication = ({ identity }: DiscoveryReleaseEvidence) =>
  Effect.sync(() => ({ ...identity, catalogBasis: { ...identity.catalogBasis } }));

const verifyFixture = (
  { page, publication: { coreScopeId, release }, root, ...value }: ListingFixture,
  coverage: GuestCoverageVerifyResponse,
  options: {
    readonly afterVerification?: SealedCompleteListing['observation']['rereadIdentity'] | undefined;
    readonly completeInput: CompleteInput | undefined;
    readonly onOwner?: ((name: string) => void) | undefined;
    readonly proofScope?: typeof scope;
  },
) => {
  const { afterVerification, completeInput, onOwner, proofScope = scope } = options;
  const { call } = withAnswers(coverage);
  let samples = 0;
  const rereadIdentity = () =>
    Effect.suspend(() => {
      samples += 1;
      return samples === 1 || afterVerification === undefined ? observePublication(release) : afterVerification();
    });
  return verifyDiscoveryRelease(
    release,
    {
      call: (name, ...args) => call(name, ...args).pipe(Effect.tap(() => Effect.sync(() => onOwner?.(name)))),
      scope: proofScope,
    },
    rereadIdentity,
  ).pipe(
    Effect.map((proof): SealedCompleteListing => {
      const observation = {
        continuation: !root,
        evidence: release,
        identity: release.identity,
        isAdmittedScope: (candidate: Parameters<CommerceCompleteReader['read']>[0]) => candidate === proofScope,
        page: { ...page, counts: [] },
        proof,
        rereadIdentity,
      };
      return {
        ...value,
        coreScopeId,
        observation: completeInput === undefined ? observation : { ...observation, completeInput },
        scope,
      };
    }),
  );
};

const read = Effect.fn('Test.readCompleteListing')(function* read(
  value: ListingFixture,
  options: {
    readonly bound?: CompleteInput | null;
    readonly core?: SealedCompleteListing['observation']['rereadIdentity'];
    readonly coverage?: GuestCoverageVerifyResponse | undefined;
    readonly forbidListing?: boolean;
    readonly forbidReread?: boolean;
    readonly onOwner?: (name: string) => void;
    readonly query?: CompleteInput;
  } = {},
) {
  const service = yield* commerceCompleteSetRead(
    {
      read: () =>
        options.forbidListing === true
          ? Effect.die('Unexpected listing read')
          : verifyFixture(value, options.coverage ?? currentCoverage, {
              afterVerification:
                options.forbidReread === true ? () => Effect.die('Unexpected local reread') : options.core,
              completeInput: options.bound === null ? undefined : (options.bound ?? options.query ?? input),
              onOwner: options.onOwner,
            }).pipe(Effect.mapError(() => ({ kind: 'unavailable' as const }))),
    },
    scope,
  );
  return yield* service.read(scope, options.query ?? input);
});

it.effect('certifies genuine zero only when the page belongs to the same publication', () =>
  Effect.gen(function* certifyZero() {
    yield* TestClock.setTime(epoch);
    expect(yield* read(listing)).toMatchObject({ evidence: { distinctCount: 0 }, kind: 'ready' });
    const otherCatalog = yield* Schema.decodeUnknownEffect(CatalogSearchBasisSchema)({
      ...catalogBasis,
      sourceEpoch: '3',
    });
    const otherRelease = {
      ...evidence,
      catalogBasis: otherCatalog,
      identity: { ...evidence.identity, catalogBasis: otherCatalog, coreActiveRevision: '2', laneId: 'other-lane' },
      seal: { ...evidence.seal, catalogBasis: catalogSearchBasisStamp(otherCatalog) },
    };
    const otherBasis = { ...basis, activeRevision: '2' };
    const other = {
      ...listing,
      publication: {
        ...listing.publication,
        release: otherRelease,
      },
    };
    expect(yield* read(other, { forbidReread: true })).toEqual({ kind: 'unavailable' });
    expect(yield* read({ ...other, page: { ...other.page, basis: otherBasis } })).toMatchObject({
      evidence: { distinctCount: 0 },
      kind: 'ready',
    });
    expect(
      yield* read(
        { ...listing, page: { ...listing.page, basis: { ...basis, invalidationRevision: '2' } } },
        { forbidReread: true },
      ),
    ).toEqual({ kind: 'unavailable' });
    expect(yield* read({ ...listing, page: { basis, hits: [] } })).toEqual({ kind: 'unavailable' });
    expect(
      yield* read(listing, { core: () => Effect.succeed({ ...evidence.identity, analyzerIdentity: 'changed' }) }),
    ).toEqual({ kind: 'unavailable' });
  }).pipe(withStandInDatabaseClock),
);

const rejectForeignListing = Effect.fn('Test.readForeignGuest')(function* rejectForeignListing(
  foreign: SealedCompleteListing,
  associateWithReader: boolean,
) {
  const reader = yield* commerceCompleteSetRead(
    {
      read: () =>
        Effect.succeed({
          ...foreign,
          observation: {
            ...foreign.observation,
            isAdmittedScope: associateWithReader
              ? (candidate) => candidate === scope
              : foreign.observation.isAdmittedScope,
            rereadIdentity: () => Effect.die('Unexpected local reread'),
          },
        }),
    },
    scope,
  );
  const result = yield* reader.read(scope, input);
  expect(result).toEqual({ kind: 'unavailable' });
  expect(yield* reader.verifiedListingFor(result)).toEqual(Option.none());
});

const checkForeignGuest = Effect.fn('Test.checkForeignGuest')(function* checkForeignGuest(proofScope: typeof scope) {
  const foreignKey = `v1:${'b'.repeat(64)}`;
  const foreignGuest = makeGuest(
    {
      ...tuple,
      sellingLegalEntityId: proofScope.legalEntityId,
      storefrontAppId: proofScope.trustedStorefrontId,
      tenantId: proofScope.tenantId,
    },
    foreignKey,
  );
  const foreignCatalog = yield* Schema.decodeUnknownEffect(CatalogSearchBasisSchema)({
    ...catalogBasis,
    tenantId: proofScope.tenantId,
  });
  const seal = yield* Schema.decodeUnknownEffect(VerifyGuestDiscoveryCoverageRequestSchema.fields.seal)({
    ...evidence.seal,
    catalogBasis: catalogSearchBasisStamp(foreignCatalog),
    digest: `v1-${'b'.repeat(64)}`,
    sliceBasisKey: foreignKey,
    validFrom: DateTime.formatIso(evidence.seal.validFrom),
    validUntil: DateTime.formatIso(evidence.seal.validUntil),
  });
  const release = {
    ...evidence,
    catalogBasis: foreignCatalog,
    guest: foreignGuest,
    identity: {
      ...evidence.identity,
      catalogBasis: foreignCatalog,
      sealDigest: seal.digest,
      sliceBasisKey: foreignKey,
    },
    seal,
  };
  const owners: string[] = [];
  const foreign = yield* verifyFixture(
    { ...listing, publication: { ...listing.publication, release } },
    currentCoverage,
    {
      completeInput: input,
      onOwner: (name) => {
        owners.push(name);
      },
      proofScope,
    },
  );
  if (proofScope.tenantId === tenantId && proofScope.legalEntityId === legalEntityId) {
    const control = yield* commerceCompleteSetRead(
      { read: () => Effect.succeed({ ...foreign, scope: proofScope }) },
      proofScope,
    );
    expect(yield* control.read(proofScope, input)).toMatchObject({ kind: 'ready', members: [] });
  }
  yield* rejectForeignListing(foreign, false);
  // Check the actual Guest independently, even if a wrapper reports the correct scope association.
  yield* rejectForeignListing(foreign, true);
  expect(owners).toEqual(['coverage']);
});

it.effect('binds even an empty complete read to the original scope and actual Guest tuple', () =>
  Effect.gen(function* verifyGuestScope() {
    yield* TestClock.setTime(epoch);
    const copy = yield* verifyFixture(listing, currentCoverage, {
      completeInput: input,
      proofScope: { ...scope },
    });
    yield* rejectForeignListing(copy, false);
    yield* checkForeignGuest({ ...scope, trustedStorefrontId: 'other-shop' });
    yield* checkForeignGuest({ ...scope, legalEntityId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee' });
    yield* checkForeignGuest({ ...scope, tenantId: 'ffffffff-ffff-4fff-8fff-ffffffffffff' });
  }).pipe(withStandInDatabaseClock),
);

it.effect('requires the complete plan bound before the page read', () =>
  Effect.gen(function* verifyInputBinding() {
    yield* TestClock.setTime(epoch);
    const bound = { ...input, request: { ...request, requiredTextSlots: ['another-slot'] } };
    expect(yield* read(listing, { bound: null, forbidReread: true })).toEqual({ kind: 'unavailable' });
    expect(yield* read(listing, { bound, forbidReread: true })).toEqual({ kind: 'unavailable' });
    const query = { ...input, request: { ...request } };
    const owners: string[] = [];
    let rereads = 0;
    const result = yield* read(listing, {
      bound: input,
      core: () =>
        Effect.sync(() => {
          rereads += 1;
          query.request.requestBinding = 'changed-binding';
        }).pipe(Effect.andThen(observePublication(evidence))),
      onOwner: (name) => {
        owners.push(name);
      },
      query,
    });
    const { seal } = evidence;
    const authorityRevision = coreSearchStableDigest([
      seal.catalogBasis,
      seal.classificationBasis,
      seal.digest,
      seal.policyEpoch,
    ]);
    expect(result).toMatchObject({
      evidence: {
        group: input.group,
        matchingMode: request.mode,
        requestBinding: request.requestBinding,
        setRevision: coreSearchStableDigest([authorityRevision, basis, request.requestBinding]),
      },
      kind: 'ready',
    });
    expect(rereads).toBe(1);
    expect(owners).toEqual(['coverage']);
  }).pipe(withStandInDatabaseClock),
);

it.effect('rejects a matching Core revision pair from a different Core scope', () =>
  Effect.gen(function* rejectWrongScope() {
    yield* TestClock.setTime(epoch);
    expect(
      yield* read({ ...listing, publication: { ...listing.publication, coreScopeId: '2' } }, { forbidReread: true }),
    ).toEqual({ kind: 'unavailable' });
  }).pipe(withStandInDatabaseClock),
);

it.effect('checks the bound identity locally without replaying owners', () =>
  Effect.gen(function* recheckLane() {
    yield* TestClock.setTime(epoch);
    expect(
      yield* read(listing, {
        core: () => Effect.die('Core must not run after owner rejection'),
        coverage: { status: 'STALE' },
      }),
    ).toEqual({ kind: 'unavailable' });
    const owners: string[] = [];
    let changedSamples = 0;
    expect(
      yield* read(listing, {
        core: () =>
          Effect.sync(() => {
            changedSamples += 1;
            return { ...evidence.identity, laneId: 'other-lane' };
          }),
        onOwner: (name) => {
          owners.push(name);
        },
      }),
    ).toEqual({ kind: 'unavailable' });
    expect(owners).toEqual(['coverage']);
    expect(changedSamples).toBe(1);
    expect(
      yield* read(listing, { core: () => Effect.succeed({ ...evidence.identity, releaseDeadline: at(250) }) }),
    ).toEqual({ kind: 'unavailable' });
    expect(
      yield* read(listing, {
        core: () => Effect.fail(new QueryUnavailable({ code: 'commerce_search_unavailable', retryable: true })),
      }),
    ).toEqual({ kind: 'unavailable' });
  }).pipe(withStandInDatabaseClock),
);

const checkSample = (
  value: ListingFixture,
  coverage: GuestCoverageVerifyResponse | undefined,
  offset: number,
  owners: string[],
) =>
  read(value, {
    core: () => TestClock.setTime(epoch + offset).pipe(Effect.andThen(observePublication(value.publication.release))),
    coverage,
    onOwner: (name) => {
      owners.push(name);
    },
  });

it.effect('samples all exclusive validity ends after the final Core wait', () =>
  Effect.gen(function* releaseAtBoundary() {
    const end = at(500);
    const boundedCatalog = { ...catalogBasis, nextBoundary: DateTime.formatIso(end).replace('Z', '500Z') };
    const cases = [
      { release: { ...evidence, identity: { ...evidence.identity, releaseDeadline: end }, laneValidUntil: end } },
      // Assortment's fresh admission ends CURRENT at the Guest's applicability boundary and material end.
      { coverage: { ...currentCoverage, validUntil: end }, release: evidence },
      { release: { ...evidence, seal: { ...evidence.seal, validUntil: end } } },
      {
        release: {
          ...evidence,
          catalogBasis: boundedCatalog,
          identity: { ...evidence.identity, catalogBasis: boundedCatalog },
          seal: { ...evidence.seal, catalogBasis: catalogSearchBasisStamp(boundedCatalog) },
        },
      },
    ];
    yield* Effect.all(
      cases.map(({ coverage, release }) =>
        Effect.gen(function* boundary() {
          const value = { ...listing, publication: { ...listing.publication, release } };
          yield* TestClock.setTime(epoch);
          const owners: string[] = [];
          expect(yield* checkSample(value, coverage, 499, owners)).toMatchObject({ kind: 'ready' });
          expect(owners.splice(0)).toEqual(['coverage']);
          yield* TestClock.setTime(epoch);
          expect(yield* checkSample(value, coverage, 500, owners)).toEqual({ kind: 'unavailable' });
          expect(owners.splice(0)).toEqual(['coverage']);
          yield* TestClock.setTime(epoch);
          expect(yield* checkSample(value, coverage, 501, owners)).toEqual({ kind: 'unavailable' });
          expect(owners).toEqual(['coverage']);
        }),
      ),
    );
  }).pipe(withStandInDatabaseClock),
);

const edge = Schema.decodeUnknownSync(OwnerRelationshipSchema)({
  fields: [],
  ownerModuleId: 'commerce.catalog',
  relation: commerceClassificationRelation,
  relationId: 'assignment:1',
  revision: '1',
  source: {
    moduleId: 'commerce.catalog',
    resourceId: legalEntityId,
    resourceType: 'commerce.catalog.product',
    tenantId,
  },
  sourceBasis: evidence.seal.classificationBasis,
  target: {
    moduleId: 'commerce.catalog',
    resourceId: scope.principalId,
    resourceType: 'commerce.catalog.product-category',
    tenantId,
  },
  validFrom: DateTime.formatIso(at(-1)),
});
const budget = { depth: 4, durationMs: 100, fanout: 10, nodes: 5, reads: 2 };
const productRefs = [edge.source, { ...edge.source, resourceId: edge.target.resourceId }] as const;
const [firstRef, secondRef] = productRefs;
const predicate = Schema.decodeUnknownSync(RetrievalHardPredicateSchema)({
  id: 'public',
  kind: 'availability',
  ownerModuleId: firstRef.moduleId,
  required: true,
});
const nonemptyInput = { ...input, request: { ...request, hardPredicates: [predicate] } };
const makeRow = (ref: typeof firstRef) => {
  const revision = 'b'.repeat(64);
  const hit: CoreSearchStructuredHit = {
    codeMatches: [],
    document: { archived: false, facets: [], metadata: [], ref, sourceRevision: revision, title: 'Vrtačka' },
    key: { rowId: ref.resourceId },
    matchedMembers: [],
    pinned: false,
    protected: false,
    slots: [{ mechanism: 'direct', roles: ['t'] }],
    tier: 'exact_title',
  };
  const witness: StructuredSourceWitness = {
    basis: {
      ...Schema.decodeUnknownSync(RetrievalSourceBasisSchema)({
        field: 'PRODUCT_TITLE',
        locale: 'cs',
        origin: 'owner-source',
        ref,
        representationId: 'title',
        representationRevision: '1',
        revision,
        use: 'MATCH',
      }),
      origin: 'owner-source',
    },
    coherentSubject: ref,
    documentRevision: revision,
    match: { kind: 'lexical', role: 't', slot: 0 },
    productRef: ref,
  };
  const matchEvidence = [structuredMatchEvidence(hit, witness, request.requiredTextSlots)];
  const member = Schema.decodeUnknownSync(RetrievalMergedHitSchema)({
    evidence: matchEvidence,
    membership: 'lexical',
    paths: [{ coherentSubject: ref, evidence: matchEvidence, membership: 'lexical', satisfiedPredicates: [predicate] }],
    ref,
    revision,
  });
  return { hit, member, witness };
};
const first = makeRow(firstRef);
const second = makeRow(secondRef);

it.effect('withholds an unpublished Product and aggregate evidence during catch-up', () =>
  Effect.gen(function* releaseUnaffectedHits() {
    const proof = {
      allowsReleaseAt: () => true,
      rejectedProductRefs: [yield* Schema.decodeUnknownEffect(ProductRefSchema)(firstRef)],
      releasedAt: at(0),
      validUntil: at(100),
    };
    const released = yield* filterReleasedPage(
      { ...listing.page, counts: [], hits: [first.hit, second.hit], total: 2 },
      proof,
      Option.none(),
      { matchedMembers: 0, total: true },
      false,
      [],
      () => queryUnavailable(scope, 'QueryProjectionUnavailable'),
    );
    expect(released.page.hits).toEqual([second.hit]);
    expect(released.facets.state).not.toBe('ready');
    expect(released.total).toBeNull();
  }),
);

const rows = [first, second];
const nonempty: ListingFixture = {
  authority: {
    ...listing.authority,
    reads: rows.map(({ member }) => ({
      coherentSubject: member.ref,
      evidenceGrants: member.evidence.map((match) => ({ evidence: match })),
      group: input.group,
      predicateResults: [{ coherentSubject: member.ref, predicate, status: 'satisfied' }],
      ref: member.ref,
      revision: member.revision,
    })),
  },
  members: rows.map(({ member }) => member),
  page: { basis, hits: rows.map(({ hit }) => hit), total: 2 },
  publication: {
    ...listing.publication,
    release: { ...evidence, productRefs: Schema.decodeUnknownSync(Schema.Array(ProductRefSchema))(productRefs) },
  },
  root: true,
  witnesses: rows.map(({ witness }) => [witness]),
};

it.effect('certifies only the checked members when the provider appends during the local reread', () =>
  Effect.gen(function* verifyMemberSnapshot() {
    yield* TestClock.setTime(epoch);
    const members: (typeof RetrievalMergedHitSchema.Type)[] = [];
    const result = yield* read(
      { ...listing, members },
      {
        core: () =>
          Effect.sync(() => {
            members.push(first.member);
            return evidence.identity;
          }),
      },
    );
    expect(members).toEqual([first.member]);
    expect(result).toMatchObject({ evidence: { distinctCount: 0 }, kind: 'ready', members: [] });
  }).pipe(withStandInDatabaseClock),
);

it.effect('certifies two ordered distinct Products and fails closed on each local or owner disagreement', () =>
  Effect.gen(function* verifyMembers() {
    yield* TestClock.setTime(epoch);
    const query = nonemptyInput;
    expect(yield* read(nonempty, { query })).toMatchObject({
      evidence: { distinctCount: 2 },
      kind: 'ready',
      members: [{ ref: firstRef }, { ref: secondRef }],
    });
    const refSchema = RetrievalMergedHitSchema.fields.ref;
    const third = yield* Schema.decodeUnknownEffect(refSchema)({ ...secondRef, resourceId: tenantId });
    const withFirstMember = (member: typeof first.member) => ({ ...nonempty, members: [member, second.member] });
    const withFirstHit = (document: CoreSearchStructuredHit['document']) => ({
      ...nonempty,
      page: { ...nonempty.page, hits: [{ ...first.hit, document }, second.hit] },
    });
    const foreign = yield* Schema.decodeUnknownEffect(refSchema)({ ...firstRef, tenantId: legalEntityId });
    const changedEvidence = yield* Schema.decodeUnknownEffect(RetrievalEvidenceSchema)({
      ...first.member.evidence[0],
      basis: { ...first.member.evidence[0].basis, ref: foreign },
    });
    const firstRead = Option.getOrThrow(Option.fromUndefinedOr(nonempty.authority.reads[0]));
    const remainingReads = nonempty.authority.reads.slice(1);
    const conflicting = {
      ...nonempty,
      authority: {
        ...nonempty.authority,
        reads: [
          {
            ...firstRead,
            predicateResults: [
              ...firstRead.predicateResults,
              { coherentSubject: firstRef, predicate, status: 'not-satisfied' as const },
            ],
          },
          ...remainingReads,
        ],
      },
    };
    const badListings = [
      conflicting,
      withFirstMember(second.member),
      withFirstMember({ ...first.member, ref: third }),
      withFirstMember({
        ...first.member,
        revision: yield* Schema.decodeUnknownEffect(RetrievalMergedHitSchema.fields.revision)('other'),
      }),
      withFirstHit({ ...first.hit.document, archived: true }),
      withFirstHit({ ...first.hit.document, ref: foreign }),
      {
        ...nonempty,
        publication: {
          ...nonempty.publication,
          release: {
            ...evidence,
            productRefs: yield* Schema.decodeUnknownEffect(Schema.Array(ProductRefSchema))([third, secondRef]),
          },
        },
      },
      { ...nonempty, page: { ...nonempty.page, next: coreSearchStructuredCursorAfter(basis, second.hit.key) } },
      { ...nonempty, members: [first.member] },
      withFirstMember({
        ...first.member,
        evidence: [changedEvidence],
        paths: [{ ...first.member.paths[0], evidence: [changedEvidence] }],
      }),
      withFirstMember({
        ...first.member,
        paths: [
          {
            ...first.member.paths[0],
            satisfiedPredicates: [
              yield* Schema.decodeUnknownEffect(RetrievalHardPredicateSchema)({ ...predicate, required: false }),
            ],
          },
        ],
      }),
    ];
    yield* Effect.all(
      badListings.map((value) =>
        read(value, { forbidReread: true, query }).pipe(
          Effect.tap((outcome) => Effect.sync(() => expect(outcome).toEqual({ kind: 'unavailable' }))),
        ),
      ),
    );
    expect(yield* read(nonempty, { coverage: { status: 'STALE' }, query })).toEqual({ kind: 'unavailable' });
    expect(yield* read(nonempty, { coverage: { status: 'UNVERIFIABLE' }, query })).toEqual({ kind: 'unavailable' });
  }).pipe(withStandInDatabaseClock),
);

it.effect('requires the full evidence union and strongest membership from the verified paths', () =>
  Effect.gen(function* verifyAggregates() {
    yield* TestClock.setTime(epoch);
    const requiredTextSlots = ['slot-0', 'slot-1'];
    const query = { ...nonemptyInput, request: { ...nonemptyInput.request, requiredTextSlots } };
    const variantRef = yield* Schema.decodeUnknownEffect(RetrievalMergedHitSchema.fields.ref)({
      ...firstRef,
      resourceType: 'commerce.catalog.variant',
    });
    const code = {
      kind: 'sku',
      member: `display/${catalogSearchRefKey(variantRef)}`,
      state: 'current' as const,
      target: discoveryCodeTarget(true, { kind: 'VARIANT', variantRef }),
    };
    const certifiedRows = rows.map(({ hit, member, witness }, index) => {
      const slot = { mechanism: 'direct', roles: ['t'] } as const;
      const updatedHit = { ...hit, codeMatches: index === 0 ? [code] : [], slots: [slot, slot] };
      const secondWitness = { ...witness, match: { kind: 'lexical', role: 't', slot: 1 } } as const;
      const codeWitness = {
        ...witness,
        coherentSubject: variantRef,
        match: { attributedRef: variantRef, code, kind: 'code' },
      } as const;
      const lexicalEvidence = [witness, secondWitness].map((source) =>
        structuredMatchEvidence(updatedHit, source, requiredTextSlots),
      );
      const exactEvidence = index === 0 ? [structuredMatchEvidence(updatedHit, codeWitness, requiredTextSlots)] : [];
      const paths = [
        { ...member.paths[0], evidence: lexicalEvidence },
        ...(index === 0
          ? [
              {
                ...member.paths[0],
                coherentSubject: variantRef,
                evidence: exactEvidence,
                membership: 'current-exact-code',
              },
            ]
          : []),
      ];
      return {
        hit: updatedHit,
        member: Schema.decodeUnknownSync(RetrievalMergedHitSchema)({
          ...member,
          evidence: [...lexicalEvidence, ...exactEvidence],
          membership: index === 0 ? 'current-exact-code' : 'lexical',
          paths,
        }),
        witnesses: index === 0 ? [witness, secondWitness, codeWitness] : [witness, secondWitness],
      };
    });
    const value: ListingFixture = {
      ...nonempty,
      authority: {
        ...nonempty.authority,
        reads: certifiedRows.flatMap(({ member }) =>
          member.paths.map((path) => ({
            coherentSubject: path.coherentSubject,
            evidenceGrants: path.evidence.map((match) => ({ evidence: match })),
            group: input.group,
            predicateResults: [{ coherentSubject: path.coherentSubject, predicate, status: 'satisfied' as const }],
            ref: member.ref,
            revision: member.revision,
          })),
        ),
      },
      members: certifiedRows.map(({ member }) => member),
      page: { ...nonempty.page, hits: certifiedRows.map(({ hit }) => hit) },
      witnesses: certifiedRows.map(({ witnesses }) => witnesses),
    };
    expect(yield* read(value, { query })).toMatchObject({ kind: 'ready' });
    const member = Option.getOrThrow(Option.fromUndefinedOr(value.members[0]));
    const others = value.members.slice(1);
    const [, firstRemaining, secondRemaining] = member.evidence;
    const missingWitness = yield* Schema.decodeUnknownEffect(RetrievalMergedHitSchema)({
      ...member,
      evidence: [firstRemaining, secondRemaining],
    });
    const weakenedMembership = { ...member, membership: 'lexical' as const };
    yield* Effect.forEach([missingWitness, weakenedMembership], (changed) =>
      read({ ...value, members: [changed, ...others] }, { forbidReread: true, query }).pipe(
        Effect.tap((outcome) => Effect.sync(() => expect(outcome).toEqual({ kind: 'unavailable' }))),
      ),
    );
  }).pipe(withStandInDatabaseClock),
);

it.effect('rejects unsupported request shapes without reading the listing', () => {
  const categories = Schema.decodeUnknownSync(RetrievalGroupSchema)('CATEGORIES');
  const requests = [
    { ...input, ownerSort: { direction: 'asc', kind: 'owner-metric', metric: 'fixture' } as const },
    { ...input, request: { ...request, mode: 'EXPAND' as const } },
    { ...input, group: categories, request: { ...request, groups: [categories] as const } },
    { ...input, request: { ...request, consumer: 'foreign-consumer' } },
    { ...input, request: { ...request, paths: ['semantic'] as const } },
  ];
  return Effect.all(
    requests.map((query) =>
      read(listing, { forbidListing: true, query }).pipe(
        Effect.tap((outcome) => Effect.sync(() => expect(outcome).toEqual({ kind: 'unsupported' }))),
      ),
    ),
  );
});

it.effect('preflights all applicable current reads before proving either Product', () =>
  Effect.gen(function* rejectConflicts() {
    yield* TestClock.setTime(epoch);
    const { reads } = nonempty.authority;
    const original = Option.getOrThrow(Option.fromUndefinedOr(reads[0]));
    const opposed = {
      ...original,
      predicateResults: original.predicateResults.map((result) => ({ ...result, status: 'not-satisfied' as const })),
    };
    const run = (snapshot: typeof reads, forbidReread = false) =>
      read(
        { ...nonempty, authority: { ...nonempty.authority, reads: snapshot } },
        { forbidReread, query: nonemptyInput },
      );
    expect(yield* run([...reads, opposed], true)).toEqual({ kind: 'unavailable' });
    expect(yield* run([opposed, ...reads], true)).toEqual({ kind: 'unavailable' });
    expect(
      yield* run(
        [
          ...reads,
          {
            ...original,
            revision: yield* Schema.decodeUnknownEffect(RetrievalMergedHitSchema.fields.revision)('another-revision'),
          },
        ],
        true,
      ),
    ).toEqual({
      kind: 'unavailable',
    });
    expect(yield* run([...reads, { ...original }])).toMatchObject({ kind: 'ready' });
    expect(yield* run([...reads, { ...opposed, coherentSubject: secondRef }])).toMatchObject({ kind: 'ready' });
    expect(yield* read({ ...nonempty, root: false }, { forbidReread: true, query: nonemptyInput })).toEqual({
      kind: 'unavailable',
    });
  }).pipe(withStandInDatabaseClock),
);

const category = (id: string) => ({ ...edge.target, resourceId: id });
const hidden = category(tenantId);
const ancestor = category(legalEntityId);
const facetOnly = category('99999999-9999-4999-8999-999999999999');
const classificationCoverage = { ...currentCoverage, validUntil: at(50) };
const makeClassificationDocument = Effect.fn('Test.buildClassificationDocument')(function* makeClassificationDocument(
  ref: typeof firstRef,
) {
  const locale = guest.languageTag;
  const lexicalScope = yield* Schema.decodeUnknownEffect(LexicalScopeSchema)({
    actualLanguage: locale,
    consumer: 'commerce-search',
    storefrontId: trustedStorefrontId,
    tenantId,
  });
  const profile = yield* Schema.decodeUnknownEffect(CoreSearchStructuredProfileSchema)({
    analyzer: { kind: 'none' },
    exactTitle: true,
    formatVersion: 2,
    language: locale,
    metrics: ['price'],
    roles: [{ key: 't', typo: false, weightClass: 'A' }],
  });
  const buildId = yield* Schema.decodeUnknownEffect(GuestCoverageBuildIdSchema)(evidence.seal.setId);
  const receipt = yield* Schema.decodeUnknownEffect(GuestCoverageBuildResponseSchema)({
    buildId,
    includedProductRefs: [ref],
    outcome: 'STAGED',
    pageOrdinal: 0,
    step: 'PAGE',
  });
  const family = { digest: 'a'.repeat(64), state: 'ESTABLISHED_EMPTY' };
  const label = { locale, revision: 1, text: 'Category', uses: ['DISPLAY'] };
  return yield* Effect.fromNullishOr(
    yield* buildDiscoveryDocument({
      binding: {
        fingerprint: coreSearchStructuredProfileFingerprint(profile),
        lexicalScope,
        profile,
        slicePin: coreSearchStableJson(lexicalScope),
      },
      coverage: { buildId, pageOrdinal: 0, receipt, step: 'PAGE' },
      facetOptions: { attributes: [], axes: [], brand: true, categories: true, variantAxes: true },
      languageTag: locale,
      lexicalAttributeRefs: [],
      projectionVersion: '1',
      row: {
        _tag: 'CANDIDATE',
        brand: { kind: 'UNKNOWN' },
        categories: {
          ancestors: [{ ancestorRef: ancestor, label, uses: ['DISPLAY'], viaDirectCategories: [edge.target] }],
          direct: [
            { categoryRef: edge.target, label, uses: ['DISPLAY'] },
            { categoryRef: hidden, label, uses: ['DISPLAY'] },
            { categoryRef: facetOnly, label: { ...label, uses: ['FACET'] }, uses: ['FACET'] },
          ],
        },
        docDigest: first.member.revision,
        lifecycle: 'ACTIVE',
        locale,
        productRef: ref,
        productValues: [],
        title: { locale, revision: 1, text: 'Vrtačka', uses: ['DISPLAY', 'MATCH'] },
        validUntil: { kind: 'UNBOUNDED' },
        variants: [],
        vector: {
          attributes: family,
          brand: family,
          classification: { ...family, state: 'PRESENT' },
          codes: family,
          localized: { revision: 1, state: 'PRESENT' },
          measurementUnits: family,
          members: family,
          packages: family,
          product: 1,
          publicFields: { ...family, state: 'PRESENT' },
        },
      },
    }),
  );
});

const sealedClassification = Effect.fn('Test.sealClassification')(function* sealClassification() {
  const firstDocument = yield* makeClassificationDocument(firstRef);
  const secondDocument = yield* makeClassificationDocument(secondRef);
  return {
    ...nonempty,
    page: {
      ...nonempty.page,
      hits: [
        { ...first.hit, document: firstDocument },
        { ...second.hit, document: secondDocument },
      ] as const,
    },
  };
});

const classificationReader = (value: ListingFixture, onOwner: (name: string) => void) =>
  commerceCompleteSetRead(
    {
      read: () =>
        verifyFixture(value, classificationCoverage, { completeInput: nonemptyInput, onOwner }).pipe(
          Effect.mapError(() => ({ kind: 'unavailable' as const })),
        ),
    },
    scope,
  );

const bindClassification = Effect.fn('Test.bindClassification')(function* bindClassification(
  value: ListingFixture,
  onOwner: (name: string) => void = () => {},
) {
  const reader = yield* classificationReader(value, onOwner);
  const result = yield* reader.read(scope, nonemptyInput);
  expect(result).toMatchObject({ kind: 'ready', members: value.members });
  expect(Object.keys(result).toSorted()).toEqual(['evidence', 'kind', 'members']);
  const index = {
    allowsCategory: (ref) => ref.resourceId !== hidden.resourceId,
    result,
  } satisfies SealedClassificationIndex;
  return { classificationRequest: { reader, scope, sliceBinding: basisKey }, index };
});

it.effect('traverses a real local registration with only independently disclosed direct DISPLAY edges', () =>
  Effect.gen(function* verifyLocalEdges() {
    yield* TestClock.setTime(epoch);
    const value = yield* sealedClassification();
    const owners: string[] = [];
    const { classificationRequest, index } = yield* bindClassification(value, (name) => {
      owners.push(name);
    });
    const access = Option.getOrThrow(yield* commerceRelationshipAccess(classificationRequest, index, budget.fanout));
    expect(access.context.call).toBeUndefined();
    expect(access.registrations).toHaveLength(1);
    expect(access.registrations[0]).toMatchObject({ kind: 'local', ownerModuleId: edge.ownerModuleId });
    expect(access.registrations[0]).not.toHaveProperty('declaration');
    expect(yield* traverseCommerceClassification(classificationRequest, index, productRefs, budget)).toEqual({
      categories: [edge.target],
      kind: 'available',
    });
    expect(owners).toEqual(['coverage']);
  }).pipe(withStandInDatabaseClock),
);

it.effect('rejects copied and foreign-reader complete results without consulting disclosure or owners', () =>
  Effect.gen(function* verifyHandleIdentity() {
    yield* TestClock.setTime(epoch);
    const value = yield* sealedClassification();
    const owners: string[] = [];
    const onOwner = (name: string) => {
      owners.push(name);
    };
    const { classificationRequest, index } = yield* bindClassification(value, onOwner);
    const otherReader = yield* classificationReader(value, onOwner);
    let disclosures = 0;
    const observedIndex = {
      ...index,
      allowsCategory: () => {
        disclosures += 1;
        return true;
      },
    };
    const copiedResult = { ...index.result, members: nonempty.members.slice(1), page: nonempty.page };
    expect(
      yield* traverseCommerceClassification(
        classificationRequest,
        { ...observedIndex, result: copiedResult },
        productRefs,
        budget,
      ),
    ).toEqual({ kind: 'unavailable' });
    expect(
      yield* traverseCommerceClassification(
        { ...classificationRequest, reader: otherReader },
        observedIndex,
        productRefs,
        budget,
      ),
    ).toEqual({ kind: 'unavailable' });
    expect(disclosures).toBe(0);
    expect(owners).toEqual(['coverage']);
  }).pipe(withStandInDatabaseClock),
);

it.effect('withholds all categories when the final disclosure crosses the duration or owner release end', () =>
  Effect.gen(function* finalDisclosureDeadline() {
    yield* TestClock.setTime(epoch);
    const value = yield* sealedClassification();
    const owners: string[] = [];
    const { classificationRequest, index } = yield* bindClassification(value, (name) => {
      owners.push(name);
    });
    let checks = 0;
    const countCategory = (ref: Parameters<SealedClassificationIndex['allowsCategory']>[0]) => {
      if (ref.resourceId !== edge.target.resourceId) {
        return false;
      }
      checks += 1;
      return true;
    };
    const roots = [firstRef];
    expect(
      yield* traverseCommerceClassification(
        classificationRequest,
        { ...index, allowsCategory: countCategory },
        roots,
        budget,
      ),
    ).toEqual({ categories: [edge.target], kind: 'available' });
    // Reproduce a synchronous overrun at the final disclosure check, after the edge was admitted.
    const finalCheck = checks;
    expect(finalCheck).toBeGreaterThan(1);
    const base = yield* Clock.Clock;
    yield* Effect.forEach(
      [
        { durationMs: 10, offset: 10, releaseStillValid: true },
        { durationMs: 100, offset: 50, releaseStillValid: false },
      ],
      ({ durationMs, offset, releaseStillValid }) =>
        Effect.gen(function* crossFinalBoundary() {
          let now = epoch;
          checks = 0;
          const clock: Clock.Clock = {
            currentTimeMillis: Effect.sync(() => now),
            currentTimeMillisUnsafe: () => now,
            currentTimeNanos: base.currentTimeNanos,
            currentTimeNanosUnsafe: () => base.currentTimeNanosUnsafe(),
            monotonicTimeNanos: base.monotonicTimeNanos,
            monotonicTimeNanosUnsafe: () => base.monotonicTimeNanosUnsafe(),
            sleep: (duration) => base.sleep(duration),
          };
          const snapshot: SealedClassificationIndex = {
            ...index,
            allowsCategory: (ref) => {
              const allowed = countCategory(ref);
              if (checks === finalCheck) {
                now += offset;
              }
              return allowed;
            },
          };
          expect(
            yield* traverseCommerceClassification(classificationRequest, snapshot, roots, {
              ...budget,
              durationMs,
            }).pipe(Effect.provideService(Clock.Clock, clock)),
          ).toEqual({ kind: 'unavailable' });
          expect(checks).toBe(finalCheck);
          const after = yield* traverseCommerceClassification(classificationRequest, index, roots, budget).pipe(
            Effect.provideService(Clock.Clock, clock),
          );
          expect(after).toEqual(
            releaseStillValid ? { categories: [edge.target], kind: 'available' } : { kind: 'unavailable' },
          );
        }),
    );
    expect(owners).toEqual(['coverage']);
  }).pipe(withStandInDatabaseClock),
);

it.effect('withholds enrichment for stale evidence, foreign scope, expiry or exhausted budgets', () =>
  Effect.gen(function* verifyTraversalLimits() {
    yield* TestClock.setTime(epoch);
    const value = yield* sealedClassification();
    const { classificationRequest, index } = yield* bindClassification(value);
    const run = (limits = budget, snapshot = index, admitted = classificationRequest) =>
      traverseCommerceClassification(admitted, snapshot, productRefs, limits);
    expect(yield* run({ ...budget, depth: 1 })).toEqual({ kind: 'unavailable' });
    expect(yield* run({ ...budget, nodes: 2 })).toEqual({ kind: 'unavailable' });
    expect(yield* run({ ...budget, reads: 1 })).toEqual({ kind: 'unavailable' });
    const twoTargets = { ...index, allowsCategory: () => true };
    expect(yield* run(budget, twoTargets)).toEqual({ categories: [edge.target, hidden], kind: 'available' });
    expect(yield* run({ ...budget, fanout: 1 }, twoTargets)).toEqual({ kind: 'unavailable' });
    expect(yield* run(budget, index, { ...classificationRequest, scope: { ...scope } })).toEqual({
      kind: 'unavailable',
    });
    expect(yield* run(budget, index, { ...classificationRequest, sliceBinding: 'other-slice' })).toEqual({
      kind: 'unavailable',
    });
    const stale = yield* bindClassification({
      ...value,
      page: { ...value.page, hits: [value.page.hits[0], second.hit] },
    });
    expect(yield* run(budget, stale.index, stale.classificationRequest)).toEqual({ kind: 'unavailable' });
    // A generation mixing both layouts: a document of the previous layout, stamped with the tenant counters
    // instead of its own classification digest, states no basis the relation can hold an edge under. The
    // relation answers unavailable rather than reading it.
    const [previous, current] = value.page.hits;
    const oldLayout = yield* bindClassification({
      ...value,
      page: {
        ...value.page,
        hits: [{ ...previous, document: withPreviousClassificationLayout(previous.document) }, current],
      },
    });
    expect(yield* run(budget, oldLayout.index, oldLayout.classificationRequest)).toEqual({ kind: 'unavailable' });
    // An edge holds under the digest of its source Product's own classification, read from the sealed
    // document on every authorization: an edge stated under any other basis, the lane's tenant counter
    // included, is never authorized.
    const access = Option.getOrThrow(yield* commerceRelationshipAccess(classificationRequest, index, budget.fanout));
    const [{ document }] = value.page.hits;
    const edgeUnder = (sourceBasis: string) =>
      Schema.decodeUnknownSync(OwnerRelationshipSchema)({
        fields: [],
        ownerModuleId: 'commerce.catalog',
        relation: commerceClassificationRelation,
        relationId: edge.target.resourceId,
        revision: document.sourceRevision,
        source: document.ref,
        sourceBasis,
        target: edge.target,
        validFrom: DateTime.formatIso(at(-1)),
      });
    const authorized = (sourceBasis: string) =>
      Effect.all(
        (['edge', 'owner-basis'] as const).map((kind) =>
          access.policy.authorizeCurrent({ edge: edgeUnder(sourceBasis), kind }, access.context),
        ),
      );
    expect(yield* authorized(`PRESENT:${'a'.repeat(64)}`)).toEqual(['allowed', 'allowed']);
    for (const other of [
      evidence.seal.classificationBasis,
      `PRESENT:${'b'.repeat(64)}`,
      `ESTABLISHED_EMPTY:${'a'.repeat(64)}`,
    ]) {
      expect(yield* authorized(other)).toEqual(['denied', 'denied']);
    }
    // The tenant counters on the lane seal are not part of any edge: a seal under moved counters still
    // states every edge under the Products' own digests, and the seal alone decides currentness.
    const movedCounter = yield* bindClassification({
      ...value,
      publication: {
        ...value.publication,
        release: {
          ...nonempty.publication.release,
          seal: { ...evidence.seal, classificationBasis: 'assignments:2;hierarchy:1' },
        },
      },
    });
    expect(yield* run(budget, movedCounter.index, movedCounter.classificationRequest)).toEqual({
      categories: [edge.target],
      kind: 'available',
    });
    const { publication } = value;
    const deadline = at(25);
    const bounded = yield* bindClassification({
      ...value,
      publication: {
        ...publication,
        release: {
          ...publication.release,
          identity: { ...publication.release.identity, releaseDeadline: deadline },
          laneValidUntil: deadline,
        },
      },
    });
    yield* TestClock.setTime(epoch + 25);
    expect(yield* run(budget, bounded.index, bounded.classificationRequest)).toEqual({ kind: 'unavailable' });
    yield* TestClock.setTime(epoch + 50);
    expect(yield* run()).toEqual({ kind: 'unavailable' });
  }).pipe(withStandInDatabaseClock),
);
