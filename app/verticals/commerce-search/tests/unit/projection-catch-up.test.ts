import {
  GuestCoverageBuildIdSchema,
  GuestCoverageSealSchema,
  GuestCoverageSliceSchema,
} from '@app/assortment-contracts/guest-discovery-coverage';
import type { GuestCoverageBuildRequest, GuestCoverageSeal } from '@app/assortment-contracts/guest-discovery-coverage';
import {
  CatalogSearchBasisSchema,
  catalogSearchBasisStamp,
  sameCatalogSearchBasis,
} from '@app/catalog-selection-contracts/catalog-search-basis';
import type {
  CatalogSearchBasis,
  CatalogSearchProductRef,
} from '@app/catalog-selection-contracts/catalog-search-basis';
import { CatalogSearchCandidateSchema } from '@app/catalog-selection-contracts/catalog-search-facts';
import {
  CatalogSearchSourceResponseSchema,
  catalogSearchDocumentDigestInput,
} from '@app/catalog-selection-contracts/catalog-search-source-contract';
import {
  GuestStorefrontDiscoveryContextSchema,
  guestDiscoveryEvidenceType,
  guestDiscoveryOwner,
} from '@app/commerce-customer-context-contracts/guest-storefront-discovery-context';
import {
  CORE_SEARCH_EMPTY_GENERATION_DIGEST,
  CoreSearchApplyChangeSchema,
  CoreSearchGenerationCommandSchema,
  CoreSearchProjectionStore,
  CoreSearchResourceRefSchema,
  ScopedRoutineInvocationError,
  coreSearchStructuredProfileFingerprint,
  makeInMemoryCoreSearchProjectionStore,
  trustVerifiedGatewayPrincipalContext,
} from '@app/core-runtime';
import { STAFF_AUTHENTICATION_NAMESPACE_ID } from '@app/core-runtime/auth/staff-authentication-namespace';
import { LexicalScopeSchema } from '@app/core-runtime/search/lexical/contracts';
import { sha256Bytes } from '@app/core-runtime/crypto/sha256';
import { coreSearchStableDigest, coreSearchStableJson } from '@app/core-runtime/search/structured/contracts';
import { attestOutboxWorkerHandlerContext } from '@app/core-runtime/testing/outbox';
import { makeInMemoryCoreSearchCatchUp } from '@app/core-runtime/testing/search-catch-up-in-memory';
import { makeExecutionStandIn } from '@app/core-runtime/testing/sdk';
import { Layer, DateTime, Effect, Option, Predicate, Result, Schema } from 'effect';
import type { Scope } from 'effect';
import { Hex } from 'effect/encoding';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'effect-rstest';

import { DiscoveryReadStores } from '../../src/query/lane-store.ts';
import { CommerceSearchCapabilitiesLive } from '../../src/capabilities/registry.ts';
import type { sliceLanes } from '../../src/database/schema.ts';
import { BUSINESS_DEFAULTS_VERSION, discoveryDefaultsV1 } from '../../src/configuration/policy/defaults.ts';
import { resolveEffectivePolicy } from '../../src/configuration/policy/effective.ts';
import { discoveryStructuredProfile } from '../../src/configuration/policy/profile.ts';
import { DiscoveryDocumentInvalid } from '../../src/projection/document/build.ts';
import {
  advanceDiscoveryCatalogTraversal,
  encodeDiscoveryLaneCoverage,
} from '../../src/projection/run/activation-proof.ts';
import {
  catchUpDiscoveryLane,
  discoveryCoveredKeyLimit,
  fitsDiscoveryPatchBudget,
} from '../../src/projection/run/catch-up.ts';
import type { DiscoveryCatchUpPorts, DiscoveryStagingCatchUp } from '../../src/projection/run/catch-up.ts';
import {
  applyCoveredDiscoveryChange,
  discoveryCatchUpUnavailable,
  isDiscoveryRebuild,
  prepareDiscoveryPatch,
  readDiscoveryImpactSet,
} from '../../src/projection/run/covered-change.ts';
import type { DiscoveryServingChange, DiscoveryServingChangePorts } from '../../src/projection/run/covered-change.ts';
import {
  discoveryProjectionRegistration,
  discoveryProjectionUnit,
  discoveryProjectionWorker,
} from '../../src/projection/run/registration.ts';
import type { DiscoveryActivationRunEvidence } from '../../src/projection/run/registration.ts';
import { EffectiveConfigurationCacheLive } from '../../src/query/configuration.ts';
import { runDiscoveryQuery } from '../../src/query/discovery-pipeline.ts';
import { QueryUnavailable } from '../../src/query/outcome.ts';
import { decodeListing } from '../../src/query/request.ts';
import { discoveryQueryCalls } from '../../src/requirements/query-calls.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const uuid = (prefix: string, number: number) =>
  `${prefix}-${prefix.slice(0, 4)}-4${prefix.slice(0, 3)}-8${prefix.slice(0, 3)}-${String(number).padStart(12, '0')}`;
const tenantId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const storefrontApplicationId = '00000000-0000-4000-8000-000000000000';
const legalEntityId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
const basis = {
  incarnation: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  inventoryEpoch: '0',
  locale: 'en',
  schemaVersion: '1',
  sourceEpoch: '0',
  tenantId,
} as const;
const basisAt = (epoch: number): CatalogSearchBasis => ({ ...basis, sourceEpoch: String(epoch) });
const product = (number: number) =>
  ({
    moduleId: 'commerce.catalog',
    resourceId: uuid('00000000', number),
    resourceType: 'commerce.catalog.product',
    tenantId,
  }) as const;
const impact = (impactSeq: string, sourceEpoch: string, number: number) =>
  ({
    _tag: 'PRODUCT',
    impactSeq,
    productRef: product(number),
    sourceEpoch,
  }) as const;

describe('discovery impact traversal', () => {
  it.effect('pins the starting basis across moving pages and deduplicates both move parents', () =>
    Effect.gen(function* testTraversal() {
      const terminal = { ...basis, sourceEpoch: '5' };
      const set = yield* readDiscoveryImpactSet(basis, (request) => {
        expect(request).toMatchObject({ basis });
        const first = 'afterImpactSeq' in request && request.afterImpactSeq === '0';
        return Effect.succeed(
          first
            ? {
                _tag: 'IMPACTS',
                afterImpactSeq: '0',
                basis: { ...basis, sourceEpoch: '2' },
                impacts: [impact('2', '2', 2)],
                position: { _tag: 'MORE' },
                throughImpactSeq: '2',
              }
            : {
                _tag: 'IMPACTS',
                afterImpactSeq: '2',
                basis: terminal,
                impacts: [impact('4', '4', 2), impact('6', '5', 1)],
                position: { _tag: 'WATERMARK_REACHED' },
                throughImpactSeq: '6',
              },
        );
      });
      expect(set).toEqual({ fromBasis: basis, productRefs: [product(1), product(2)], toBasis: terminal });
    }),
  );

  it.effect('accepts an empty unchanged watermark', () =>
    Effect.gen(function* testTraversal() {
      const set = yield* readDiscoveryImpactSet(basis, () =>
        Effect.succeed({
          _tag: 'IMPACTS',
          afterImpactSeq: '0',
          basis,
          impacts: [],
          position: { _tag: 'WATERMARK_REACHED' },
          throughImpactSeq: '0',
        }),
      );
      expect(set).toEqual({ fromBasis: basis, productRefs: [], toBasis: basis });
    }),
  );
  it.effect('requires a rebuild when the ledger names an unbounded shared family', () =>
    Effect.gen(function* sharedFamily() {
      const set = yield* readDiscoveryImpactSet(basis, () =>
        Effect.succeed({
          _tag: 'IMPACTS',
          afterImpactSeq: '0',
          basis: { ...basis, sourceEpoch: '1' },
          impacts: [{ _tag: 'SHARED_FAMILY', impactSeq: '3', sourceEpoch: '1' }],
          position: { _tag: 'WATERMARK_REACHED' },
          throughImpactSeq: '3',
        }),
      );
      expect(isDiscoveryRebuild(set)).toBe(true);
    }),
  );
  it.effect('patches the Products a keyed shared entry names, joined with the Products named on their own', () =>
    Effect.gen(function* keyedShared() {
      const moved = basisAt(2);
      const set = yield* readDiscoveryImpactSet(basis, () =>
        Effect.succeed({
          _tag: 'IMPACTS',
          afterImpactSeq: '0',
          basis: moved,
          impacts: [
            { _tag: 'SHARED_KEYED', impactSeq: '3', productRefs: [product(1), product(3)], sourceEpoch: '1' },
            impact('4', '2', 2),
            { _tag: 'SHARED_KEYED', impactSeq: '5', productRefs: [product(3)], sourceEpoch: '2' },
          ],
          position: { _tag: 'WATERMARK_REACHED' },
          throughImpactSeq: '5',
        }),
      );
      expect(set).toEqual({ fromBasis: basis, productRefs: [product(1), product(2), product(3)], toBasis: moved });
    }),
  );
  it.effect('accepts a moved basis that only keyed entries naming no Product explain', () =>
    Effect.gen(function* emptyKeyed() {
      const moved = basisAt(1);
      const set = yield* readDiscoveryImpactSet(basis, () =>
        Effect.succeed({
          _tag: 'IMPACTS',
          afterImpactSeq: '0',
          basis: moved,
          impacts: [{ _tag: 'SHARED_KEYED', impactSeq: '3', productRefs: [], sourceEpoch: '1' }],
          position: { _tag: 'WATERMARK_REACHED' },
          throughImpactSeq: '3',
        }),
      );
      expect(set).toEqual({ fromBasis: basis, productRefs: [], toBasis: moved });
    }),
  );
  it.effect('requires a rebuild when a keyed entry arrives beside an unbounded shared family', () =>
    Effect.gen(function* keyedWithShared() {
      const set = yield* readDiscoveryImpactSet(basis, () =>
        Effect.succeed({
          _tag: 'IMPACTS',
          afterImpactSeq: '0',
          basis: basisAt(1),
          impacts: [
            { _tag: 'SHARED_KEYED', impactSeq: '3', productRefs: [product(1)], sourceEpoch: '1' },
            { _tag: 'SHARED_FAMILY', impactSeq: '4', sourceEpoch: '1' },
          ],
          position: { _tag: 'WATERMARK_REACHED' },
          throughImpactSeq: '4',
        }),
      );
      expect(isDiscoveryRebuild(set)).toBe(true);
    }),
  );
  it.effect('rejects a keyed entry that names a Product twice or out of order as an uncorrelated receipt', () =>
    Effect.gen(function* unorderedKeyed() {
      const failure = yield* Effect.flip(
        readDiscoveryImpactSet(basis, () =>
          Effect.succeed({
            _tag: 'IMPACTS',
            afterImpactSeq: '0',
            basis: basisAt(1),
            impacts: [
              { _tag: 'SHARED_KEYED', impactSeq: '3', productRefs: [product(2), product(1)], sourceEpoch: '1' },
            ],
            position: { _tag: 'WATERMARK_REACHED' },
            throughImpactSeq: '3',
          }),
        ),
      );
      expect(failure).toMatchObject({ reason: expect.any(String) });
    }),
  );
  it.effect('dispatches RESTART only after its shape and request correlation are proven', () =>
    Effect.gen(function* correlatedRestart() {
      const foreign = { ...basis, tenantId: legalEntityId };
      const restart = yield* readDiscoveryImpactSet(basis, () =>
        Effect.succeed({ _tag: 'RESTART', currentBasis: basis }),
      );
      expect(isDiscoveryRebuild(restart)).toBe(true);
      const wrongScope = yield* Effect.flip(
        readDiscoveryImpactSet(basis, () => Effect.succeed({ _tag: 'RESTART', currentBasis: foreign })),
      );
      expect(wrongScope).toMatchObject({ reason: expect.any(String) });
      const malformed = yield* Effect.flip(
        readDiscoveryImpactSet(basis, () =>
          Effect.succeed({
            _tag: 'IMPACTS',
            afterImpactSeq: '0',
            basis: basisAt(1),
            impacts: [],
            position: { _tag: 'MORE' },
            throughImpactSeq: '0',
          }),
        ),
      );
      expect(malformed).toMatchObject({ reason: expect.any(String) });
    }),
  );
});

const toBasis = { ...basis, nextBoundary: '2026-12-15T00:00:00.123456Z', sourceEpoch: '31' } as const;
const pagedImpacts =
  (count: number): DiscoveryServingChangePorts['owners']['catalog'] =>
  (request) => {
    if (!Predicate.isTagged(request, 'IMPACT_SINCE')) {
      return Effect.fail(discoveryCatchUpUnavailable('Expected impact traversal'));
    }
    const after = Number(request.afterImpactSeq);
    const through = Math.min(after + 30, count);
    return Effect.succeed({
      _tag: 'IMPACTS',
      afterImpactSeq: request.afterImpactSeq,
      basis: through === 31 ? toBasis : { ...basis, sourceEpoch: String(through) },
      impacts: Array.from({ length: through - after }, (_, index) => {
        const ordinal = after + index + 1;
        return impact(String(ordinal), String(ordinal), ordinal);
      }),
      position: { _tag: through < count ? 'MORE' : 'WATERMARK_REACHED' },
      throughImpactSeq: String(through),
    });
  };

it.effect('bounds distinct Products across pages and honors lost history', () =>
  Effect.gen(function* bounds() {
    const atLimit = yield* readDiscoveryImpactSet(basis, pagedImpacts(1000));
    expect(isDiscoveryRebuild(atLimit) ? 0 : atLimit.productRefs.length).toBe(1000);
    expect(isDiscoveryRebuild(yield* readDiscoveryImpactSet(basis, pagedImpacts(1001)))).toBe(true);
  }),
);

const laneId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const generationKey = CoreSearchGenerationCommandSchema.members[0].fields.generationKey.make(
  'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
);
const stagedKey = CoreSearchGenerationCommandSchema.members[0].fields.generationKey.make(laneId);
const activeDigest = CORE_SEARCH_EMPTY_GENERATION_DIGEST;
const storefrontId = 'tools';
const sliceId = uuid('33333333', 1);
const sliceBasisKey = `v1:${'a'.repeat(64)}`;
const sealStart = '2026-12-01T00:00:00Z';
const sealEnd = '2026-12-31T00:00:00Z';
const patchStep = 'PATCH';
const servingSeals = '77777777';
const stagingSeals = '88888888';
const servingPatches = '66666666';
const stagingPatches = '55555555';

const sealOf = (setId: string, catalogBasis: string): GuestCoverageSeal =>
  Schema.decodeUnknownSync(GuestCoverageSealSchema)({
    catalogBasis,
    classificationBasis: 'classifications-1',
    digest: `v1-${coreSearchStableDigest(setId)}`,
    policyEpoch: 'policy-1',
    setId,
    sliceBasisKey,
    validFrom: sealStart,
    validUntil: sealEnd,
  });

type Catalog = DiscoveryServingChangePorts['owners']['catalog'];
type Coverage = DiscoveryServingChangePorts['owners']['coverage'];
type CatalogRequest = Parameters<Catalog>[0];

/** A Catalog owner with one impact ledger (sequence = source epoch) and a current basis. */
interface CatalogOwner {
  current: CatalogSearchBasis;
  failImpact: boolean;
  readonly ledger: { readonly epoch: number; readonly product: number }[];
  onByRefs: Effect.Effect<void>;
  onImpact: Effect.Effect<void>;
  readonly requests: CatalogRequest[];
  row: (productRef: CatalogSearchProductRef, number: number) => object;
}

const decodeResponse = (response: typeof Schema.Unknown.Type) =>
  Schema.decodeUnknownEffect(CatalogSearchSourceResponseSchema)(response).pipe(Effect.orDie);
const numberOf = ({ resourceId }: { readonly resourceId: string }) => Number(resourceId.slice(-12));

const answerCatalog = (owner: CatalogOwner, request: CatalogRequest) => {
  if (Predicate.isTagged(request, 'IMPACT_SINCE')) {
    if (owner.failImpact) {
      owner.failImpact = false;
      return decodeResponse({ _tag: 'UNAVAILABLE' });
    }
    const from = Math.max(Number(request.basis.sourceEpoch), Number(request.afterImpactSeq));
    const pending = owner.ledger.filter(({ epoch }) => epoch > from);
    const page = pending.slice(0, request.limit);
    return decodeResponse({
      _tag: 'IMPACTS',
      afterImpactSeq: request.afterImpactSeq,
      basis: owner.current,
      impacts: page.map(({ epoch, product: number }) => impact(String(epoch), String(epoch), number)),
      position: { _tag: pending.length > page.length ? 'MORE' : 'WATERMARK_REACHED' },
      throughImpactSeq: String(page.at(-1)?.epoch ?? request.afterImpactSeq),
    });
  }
  if (Predicate.isTagged(request, 'BY_REFS')) {
    return decodeResponse({
      _tag: 'REFS',
      basis: owner.current,
      rows: request.productRefs.map((ref) => owner.row(ref, numberOf(ref))),
    });
  }
  return Effect.die('Unexpected Catalog request');
};

const catalogPort =
  (owner: CatalogOwner): Catalog =>
  (request) =>
    Effect.suspend(() => {
      owner.requests.push(request);
      const hook = Predicate.isTagged(request, 'IMPACT_SINCE') ? owner.onImpact : owner.onByRefs;
      return hook.pipe(Effect.andThen(Effect.suspend(() => answerCatalog(owner, request))));
    });

const emptyFamily = { digest: 'a'.repeat(64), state: 'ESTABLISHED_EMPTY' } as const;
const candidate = (productRef: CatalogSearchProductRef, title = 'Lamp') =>
  ({
    _tag: 'CANDIDATE',
    brand: { kind: 'UNKNOWN' },
    categories: { ancestors: [], direct: [] },
    docDigest: 'b'.repeat(64),
    lifecycle: 'ACTIVE',
    locale: basis.locale,
    productRef,
    productValues: [],
    title: { locale: basis.locale, revision: 1, text: title, uses: ['DISPLAY', 'MATCH'] },
    validUntil: { kind: 'UNBOUNDED' },
    variants: [],
    vector: {
      attributes: emptyFamily,
      brand: emptyFamily,
      classification: emptyFamily,
      codes: emptyFamily,
      localized: { revision: 1, state: 'PRESENT' },
      measurementUnits: emptyFamily,
      members: emptyFamily,
      packages: emptyFamily,
      product: 1,
      publicFields: emptyFamily,
    },
  }) as const;
const notCandidate = (productRef: CatalogSearchProductRef) =>
  ({
    _tag: 'NOT_CANDIDATE',
    lifecycle: 'ACTIVE',
    productRef,
    reason: 'TITLE_ABSENT',
    vector: { localized: { revision: 1, state: 'PRESENT' }, product: 1 },
  }) as const;
const notFound = (productRef: CatalogSearchProductRef) => ({ _tag: 'NOT_FOUND', productRef }) as const;

const gatewayScope = trustVerifiedGatewayPrincipalContext(
  {
    authBindingId: uuid('eeeeeeee', 1),
    authContextRef: 'unit:shop',
    authenticationNamespaceId: STAFF_AUTHENTICATION_NAMESPACE_ID,
    authMethod: 'api_key',
    correlationId: uuid('eeeeeeee', 2),
    legalEntityId,
    principalId: uuid('eeeeeeee', 3),
    tenantId,
    trustedStorefrontId: storefrontId,
  },
  'a'.repeat(64),
  undefined,
  { appId: 'commerce-storefront-api', buildMarker: 'catch-up-test', principalId: uuid('eeeeeeee', 3) },
);

/** Real Core memory stores, the real discovery registration and controllable owners. */
const makeWorld = Effect.gen(function* buildWorld() {
  const unit = yield* discoveryProjectionUnit({ laneId, tenantId });
  const scope = { sellingLegalEntityId: legalEntityId, tenantId };
  const context = attestOutboxWorkerHandlerContext({
    ...discoveryProjectionWorker,
    attemptNumber: 1,
    claimId: laneId,
    compositionRevision: 'a'.repeat(64),
    consumerModuleKey: 'commerce.search',
    deliveryId: laneId,
    domainEventId: generationKey,
    legalEntityScope: 'required',
    messageId: generationKey,
    tenantId,
    tenantSequenceNo: 44n,
  });
  // The lane profile the storefront derives from the effective (default) configuration.
  const policy = yield* resolveEffectivePolicy({
    businessDefaults: discoveryDefaultsV1,
    revisionId: BUSINESS_DEFAULTS_VERSION,
    scope: { languageTag: basis.locale, storefrontAppId: storefrontId, tenantId },
    section: { layers: [], schemaVersion: 1 },
  });
  const profile = yield* discoveryStructuredProfile({
    analyzer: { kind: 'none' },
    group: 'PRODUCTS',
    language: basis.locale,
    metrics: [],
    options: policy.options,
  });
  const lexicalScope = yield* Schema.decodeUnknownEffect(LexicalScopeSchema)({
    actualLanguage: basis.locale,
    consumer: 'commerce-search',
    storefrontId,
    tenantId,
  });
  const profileFingerprint = coreSearchStructuredProfileFingerprint(profile);
  const slice = yield* Schema.decodeUnknownEffect(GuestCoverageSliceSchema)({
    channel: 'B2C',
    languageTag: basis.locale,
    marketId: 'market',
    storefrontAppId: storefrontId,
  });
  const baseSeal = sealOf(generationKey, catalogSearchBasisStamp(basis));
  const seals = new Map<string, GuestCoverageSeal>([[baseSeal.setId, baseSeal]]);
  const catalogTraversal = yield* advanceDiscoveryCatalogTraversal(undefined, {
    basis,
    interval: { _tag: 'ROOT' },
    position: { _tag: 'SUFFIX_EXHAUSTED' },
  });
  const buildId = GuestCoverageBuildIdSchema.make(uuid('44444444', 1));
  const owner: CatalogOwner = {
    current: basis,
    failImpact: false,
    ledger: [],
    onByRefs: Effect.void,
    onImpact: Effect.void,
    requests: [],
    row: notFound,
  };
  const run: DiscoveryActivationRunEvidence = {
    build: { buildId, result: { outcome: 'SEALED', seal: baseSeal, step: 'SEAL' } },
    catalogTraversal,
    scope,
    slice,
    stage: {
      acknowledgedFingerprint: 'empty',
      expectedDocumentCount: 0,
      expectedFingerprint: 'empty',
      expectedPageCount: 0,
      progress: {
        activeRevision: '0',
        digest: activeDigest,
        documentCount: 0,
        generationKey,
        nextPage: 0,
        status: 'staging',
      },
    },
  };
  let evidence = run;
  const validation = { observe: Effect.void, stale: 0 };
  const checkpoints: number[] = [];
  const registered = discoveryProjectionRegistration(
    { lexicalScope: () => lexicalScope, profile: () => profile },
    {
      readBuildStatus: (_, request) => {
        const seal = seals.get(request.seal.setId);
        return seal === undefined
          ? Effect.die('Unknown Assortment seal')
          : Effect.succeed({ outcome: 'CURRENT', seal, step: 'STATUS' });
      },
      readCatalogBasis: () =>
        Effect.sync(() => {
          if (validation.stale > 0) {
            validation.stale -= 1;
            return Option.some(basis);
          }
          return Option.some(owner.current);
        }),
      readLaneSlice: (target, worker) =>
        Effect.succeed(
          worker === context && coreSearchStableDigest(target) === coreSearchStableDigest(unit)
            ? Option.some({ laneId, sliceId, state: 'ACTIVE' as const })
            : Option.none(),
        ),
      readRun: () => Effect.sync(() => Option.some(evidence)),
    },
  );
  const registrations = [
    {
      ...registered,
      validateCoverage: (input: Parameters<typeof registered.validateCoverage>[0], worker: typeof context) =>
        Effect.suspend(() => {
          if (input.kind !== 'checkpoint') {
            return registered.validateCoverage(input, worker);
          }
          checkpoints.push(input.documentCount);
          return Effect.andThen(validation.observe, registered.validateCoverage(input, worker));
        }),
    },
  ];
  const stores = yield* makeInMemoryCoreSearchCatchUp(registrations).pipe(
    Effect.provideService(CoreSearchProjectionStore, makeInMemoryCoreSearchProjectionStore(registrations)),
  );
  yield* TestClock.setTime(baseSeal.validFrom.epochMilliseconds);
  const begin = { ...unit, expectedActiveRevision: '0', expectedInvalidationRevision: '0', generationKey };
  yield* stores.projectionStore.rebuildGeneration({ ...begin, kind: 'begin', rebuildVersion: '1' }, context);
  const coverage = yield* encodeDiscoveryLaneCoverage({
    _tag: 'commerce_search_discovery_lane_v1',
    catalogReceipt: { ...catalogTraversal, position: { _tag: 'SUFFIX_EXHAUSTED' } },
    coveredInvalidationRevision: '0',
    digest: activeDigest,
    documentCount: 0,
    generationKey,
    laneId,
    profileFingerprint,
    rebuildVersion: '1',
    seal: baseSeal,
  });
  yield* stores.projectionStore.rebuildGeneration(
    { ...begin, coverage, expectedDigest: activeDigest, expectedDocumentCount: 0, kind: 'activate' },
    context,
  );
  const patches: GuestCoverageBuildRequest[] = [];
  /** Assortment PATCH: a stable seal per (chain, build version), registered for STATUS. */
  const assortment =
    (
      chain: string,
      includes: (ref: CatalogSearchProductRef) => boolean,
    ): DiscoveryServingChangePorts['owners']['coverage'] =>
    (request) =>
      Effect.suspend((): ReturnType<Coverage> => {
        if (request.step !== patchStep) {
          return Effect.die('Expected Assortment PATCH');
        }
        patches.push(request);
        const includedProductRefs = request.productRefs.filter(includes);
        if (!request.terminal) {
          return Effect.succeed({
            includedProductRefs,
            outcome: 'STAGED',
            partOrdinal: request.partOrdinal,
            patchId: request.patchId,
            step: patchStep,
          });
        }
        const seal = sealOf(uuid(chain, request.buildVersion), request.catalogBasis);
        seals.set(seal.setId, seal);
        return Effect.succeed({ includedProductRefs, outcome: 'SEALED', seal, step: patchStep });
      });
  const visible = stores.structuredStore
    .queryPage(
      {
        binding: 'visibility',
        counts: [],
        filters: [],
        include: { matchedMembers: 0, total: true },
        order: { kind: 'name' },
        pageSize: 200,
        profileFingerprint,
        unit,
      },
      gatewayScope,
    )
    .pipe(
      Effect.map(({ hits }) =>
        hits.map(({ document }) => numberOf(document.ref)).toSorted((left, right) => left - right),
      ),
      Effect.orDie,
    );
  const generation = stores.projectionStore.readGenerationForWorker(unit, context).pipe(Effect.orDie);
  return {
    assortment,
    baseSeal,
    catalog: catalogPort(owner),
    checkpoints,
    context,
    generation,
    lexicalScope,
    owner,
    patches,
    profile,
    profileFingerprint,
    run,
    scope,
    slice,
    stores,
    unit,
    useEvidence: (next: DiscoveryActivationRunEvidence) => {
      evidence = next;
    },
    validation,
    visible,
  };
});
type World = Effect.Success<typeof makeWorld>;

const servingInput = (
  world: World,
  change: {
    readonly fences: readonly [string, string];
    readonly fromBasis: CatalogSearchBasis;
    readonly previousBuildVersion: string;
    readonly previousSeal: GuestCoverageSeal;
    readonly sealRevision: string;
  },
): DiscoveryServingChange => ({
  activeDigest,
  context: world.context,
  document: {
    binding: {
      fingerprint: world.profileFingerprint,
      lexicalScope: world.lexicalScope,
      profile: world.profile,
      slicePin: storefrontId,
    },
    facetOptions: { attributes: [], axes: [], brand: false, categories: false, variantAxes: false },
    lexicalAttributeRefs: [],
  },
  expectedActiveRevision: change.fences[0],
  expectedInvalidationRevision: change.fences[1],
  fromBasis: change.fromBasis,
  generationKey,
  laneId,
  previousBuildVersion: change.previousBuildVersion,
  previousSeal: change.previousSeal,
  profileFingerprint: world.profileFingerprint,
  rebuildVersion: '1',
  releaseHorizons: [DateTime.makeUnsafe('2026-12-28T00:00:00Z'), DateTime.makeUnsafe('2026-12-23T00:00:00Z')],
  scope: world.scope,
  seal: {
    analyzerIdentity: 'none',
    attributeRoleBindings: {},
    expectedSealRevision: change.sealRevision,
    runnerId: laneId,
  },
  slice: world.slice,
  unit: world.unit,
});

type LaneRow = typeof sliceLanes.$inferSelect;
type LaneSeal = Parameters<DiscoveryServingChangePorts['sealLane']>[0];
type Reservation = Option.Option.Value<Effect.Success<ReturnType<DiscoveryServingChangePorts['readPending']>>>;
type PreImage = Effect.Success<ReturnType<DiscoveryServingChangePorts['readPrevious']>>;

const instantOf = (value: Date | null) => (value === null ? null : DateTime.makeUnsafe(value).epochMilliseconds);

/** The exact publication at the successor of the expected predecessor, including both Core revisions. */
const publishedAs = (row: LaneRow, seal: LaneSeal) =>
  row.sealRevision === BigInt(seal.expectedSealRevision) + 1n &&
  row.laneId === seal.laneId &&
  row.analyzerIdentity === seal.analyzerIdentity &&
  coreSearchStableJson(row.attributeRoleBindings) === coreSearchStableJson(seal.attributeRoleBindings) &&
  Schema.is(CatalogSearchBasisSchema)(row.catalogBasis) &&
  sameCatalogSearchBasis(row.catalogBasis, seal.catalogBasis) &&
  row.classificationBasis === seal.classificationBasis &&
  row.coreActiveRevision === BigInt(seal.coreActiveRevision) &&
  row.coreInvalidationRevision === BigInt(seal.coreInvalidationRevision) &&
  row.coverageDigest === seal.coverageDigest &&
  row.coverageSetId === seal.coverageSetId &&
  row.policyEpoch === seal.policyEpoch &&
  row.sliceBasisKey === seal.sliceBasisKey &&
  instantOf(row.validFrom) === DateTime.makeUnsafe(seal.validFrom).epochMilliseconds &&
  instantOf(row.validUntil) === DateTime.makeUnsafe(seal.validUntil).epochMilliseconds &&
  instantOf(row.releaseDeadline) === (seal.releaseDeadline?.epochMilliseconds ?? null);

const applied = [{ applied: true }] as const;
const lostCasReply = new ScopedRoutineInvocationError({
  code: 'scoped_routine_invocation_failed',
  constraint: Option.none(),
  ownerModuleKey: 'commerce.search',
  postgresCode: Option.none(),
  reason: 'Lost compare-and-set reply',
  routineKey: 'seal_lane',
});

/** Durable worker receipts, keyed by the original serving fences, and one in-memory lane row with a real CAS. */
/** The mutable serving lane row of one test. */
interface LaneHolder {
  row: LaneRow;
}

const makeServing = (world: World) => {
  const lane: LaneHolder = {
    row: {
      analyzerIdentity: 'none',
      attributeRoleBindings: {},
      catalogBasis: basis,
      classificationBasis: world.baseSeal.classificationBasis,
      coreActiveRevision: 1n,
      coreInvalidationRevision: 0n,
      coverageDigest: world.baseSeal.digest,
      coverageSetId: world.baseSeal.setId,
      laneId,
      policyEpoch: world.baseSeal.policyEpoch,
      profileFingerprint: world.profileFingerprint,
      reclaimFailedAttempts: 0,
      reclaimFailure: null,
      reclaimRetryAt: null,
      reclamation: null,
      releaseDeadline: null,
      sealRevision: 0n,
      sliceBasisKey,
      sliceId,
      state: 'SERVING',
      successor: null,
      tenantId,
      validFrom: DateTime.toDateUtc(world.baseSeal.validFrom),
      validUntil: DateTime.toDateUtc(world.baseSeal.validUntil),
    },
  };
  const pending = new Map<string, Reservation>();
  const preImages = new Map<string, PreImage>([
    ['0', { documentCount: 0, live: new Set(), observations: new Map(), versions: new Map() }],
  ]);
  const reserved: Reservation['set'][] = [];
  const previousReads: number[] = [];
  const seals: LaneSeal[] = [];
  const cas = (seal: LaneSeal) =>
    Effect.sync(() => {
      seals.push(seal);
      if (String(lane.row.sealRevision) !== seal.expectedSealRevision) {
        return [] as const;
      }
      lane.row = {
        ...lane.row,
        analyzerIdentity: seal.analyzerIdentity,
        attributeRoleBindings: seal.attributeRoleBindings,
        catalogBasis: seal.catalogBasis,
        classificationBasis: seal.classificationBasis,
        coreActiveRevision: BigInt(seal.coreActiveRevision),
        coreInvalidationRevision: BigInt(seal.coreInvalidationRevision),
        coverageDigest: seal.coverageDigest,
        coverageSetId: seal.coverageSetId,
        policyEpoch: seal.policyEpoch,
        releaseDeadline: seal.releaseDeadline === null ? null : DateTime.toDateUtc(seal.releaseDeadline),
        sealRevision: lane.row.sealRevision + 1n,
        sliceBasisKey: seal.sliceBasisKey,
        validFrom: DateTime.toDateUtc(DateTime.makeUnsafe(seal.validFrom)),
        validUntil: DateTime.toDateUtc(DateTime.makeUnsafe(seal.validUntil)),
      };
      return applied;
    });
  const ports: DiscoveryServingChangePorts = {
    // No post-success signal exists: a lost reply is recovered only by exact idempotent replay.
    confirmsCommit: () => Effect.succeed(false),
    core: {
      applyCoveredChange: world.stores.catchUpStore.applyCoveredChange,
      readGenerationForWorker: world.stores.projectionStore.readGenerationForWorker,
    },
    isLaneSealed: (seal) => Effect.sync(() => publishedAs(lane.row, seal)),
    owners: { catalog: world.catalog, coverage: world.assortment(servingSeals, () => false) },
    pin: (input, intent) =>
      Effect.sync(() => {
        const reservation = pending.get(input.expectedInvalidationRevision);
        if (reservation !== undefined) {
          pending.set(input.expectedInvalidationRevision, { ...reservation, intent });
        }
      }),
    readPending: (input) => Effect.sync(() => Option.fromNullishOr(pending.get(input.expectedInvalidationRevision))),
    readPrevious: (input) => {
      const preImage = preImages.get(input.expectedInvalidationRevision);
      if (preImage === undefined) {
        return Effect.die('No committed pre-image at these fences');
      }
      previousReads.push(preImage.documentCount);
      return Effect.succeed(preImage);
    },
    reserve: (input, set) =>
      Effect.sync(() => {
        const version = String(Number(input.previousBuildVersion) + 1);
        const identity = { patchId: GuestCoverageBuildIdSchema.make(uuid(servingPatches, Number(version))), version };
        reserved.push(set);
        pending.set(input.expectedInvalidationRevision, { identity, set });
        return identity;
      }),
    sealLane: cas,
  };
  /** Derive the next committed pre-image from the confirmed receipt of a published change only. */
  const confirm = (input: DiscoveryServingChange) => {
    const intent = pending.get(input.expectedInvalidationRevision)?.intent;
    const prior = preImages.get(input.expectedInvalidationRevision);
    if (intent === undefined || prior === undefined) {
      return Effect.die('Expected a confirmed serving receipt');
    }
    const ids = new Set<string>(intent.affected.map(({ observation }) => observation.ref.resourceId));
    const entries = intent.affected.map((target) => [target.observation.ref.resourceId, target] as const);
    preImages.set(String(BigInt(input.expectedInvalidationRevision) + 1n), {
      documentCount: intent.documentCount,
      live: new Set([
        ...[...prior.live].filter((id) => !ids.has(id)),
        ...entries.flatMap(([id, target]) => (target.live ? [id] : [])),
      ]),
      observations: new Map([
        ...prior.observations,
        ...entries.map(([id, target]) => [id, target.observation] as const),
      ]),
      versions: new Map([...prior.versions, ...entries.map(([id, target]) => [id, target.projectionVersion] as const)]),
    });
    return Effect.succeed(intent);
  };
  return { cas, confirm, lane, pending, ports, preImages, previousReads, reserved, seals };
};

const firstChange = (world: World) =>
  servingInput(world, {
    fences: ['1', '0'],
    fromBasis: basis,
    previousBuildVersion: '1',
    previousSeal: world.baseSeal,
    sealRevision: '0',
  });

/** Ledger entries 1..count, each Product changed at its own source epoch. */
const seedLedger = (owner: CatalogOwner, count: number) => {
  owner.ledger.push(...Array.from({ length: count }, (_, index) => ({ epoch: index + 1, product: index + 1 })));
  owner.current = basisAt(count);
};

const moveCatalog = (owner: CatalogOwner) =>
  Effect.sync(() => {
    const epoch = Number(owner.current.sourceEpoch) + 1;
    owner.ledger.push({ epoch, product: epoch });
    owner.current = basisAt(epoch);
  });

const impactStarts = (owner: CatalogOwner) =>
  owner.requests.flatMap((request) =>
    Predicate.isTagged(request, 'IMPACT_SINCE') && request.afterImpactSeq === '0' ? [request.basis] : [],
  );

const ownerCalls = (calls: readonly { readonly kind: string; readonly name?: string }[]) =>
  calls.flatMap((step) => (step.kind === 'call' && step.name !== undefined ? [step.name] : []));

const unexpectedRead = () => Effect.die('Unexpected configuration read');

/** The real storefront pipeline over the in-memory lane row and Core: W7-2 comparison and V-26 release. */
const makeStorefront = (world: World, lane: LaneHolder) =>
  Effect.gen(function* buildStorefront() {
    const now = yield* DateTime.now;
    const until = DateTime.makeUnsafe(sealEnd);
    const tuple = {
      channel: 'B2C',
      languageTag: basis.locale,
      marketId: 'market',
      sellingLegalEntityId: legalEntityId,
      storefrontAppId: storefrontId,
      tenantId,
    } as const;
    const guest = yield* Schema.decodeUnknownEffect(GuestStorefrontDiscoveryContextSchema)({
      ...tuple,
      evaluatedAt: DateTime.formatIso(now),
      guestEvidence: {
        evidenceRef: {
          moduleId: guestDiscoveryOwner,
          resourceId: sliceBasisKey,
          resourceType: guestDiscoveryEvidenceType,
          tenantId,
        },
        ownerModuleId: guestDiscoveryOwner,
      },
      materialBasis: {
        basisKey: sliceBasisKey,
        interval: { validUntil: DateTime.formatIso(until) },
        revisions: {
          marketAssociationId: laneId,
          marketAssociationRevision: 1,
          marketDefinitionRevisionId: laneId,
          registryOwnerRevision: '1',
        },
        storefrontApplicationId,
        tuple,
      },
      nextApplicabilityBoundary: DateTime.formatIso(until),
      subject: { kind: 'GUEST', subjectRef: sliceBasisKey },
    });
    const intent = yield* decodeListing({
      facets: 'include',
      languageTag: basis.locale,
      pageSize: 1,
      query: 'unmatched',
      sort: 'TITLE_ASC',
    }).pipe(Effect.orDie);
    const directory = {
      lookup: () =>
        Effect.sync(() =>
          Option.some({ configurationGeneration: 0, lane: lane.row, marketId: 'market', sliceState: 'ACTIVE' }),
        ),
    };
    const standIn = makeExecutionStandIn(discoveryQueryCalls('commerce.search.api.storefront-product-search'), {
      answers: {
        coverage: (request) =>
          Effect.sync(() => {
            expect(request.productRefs).toEqual([]);
            return { _tag: 'Ok', value: { status: 'CURRENT', validFrom: now, validUntil: until } } as const;
          }),
        guest: () => Effect.succeed({ _tag: 'Ok', value: { context: guest, outcome: 'ADMITTED' } } as const),
      },
      operationAt: now,
      services: () => ({
        configuration: {
          loadActive: unexpectedRead,
          loadHead: () => Effect.succeed({ activeGeneration: 0, initialDefaultsVersion: BUSINESS_DEFAULTS_VERSION }),
          loadRetirements: unexpectedRead,
          loadRevision: unexpectedRead,
          loadSections: unexpectedRead,
        },
        directory,
      }),
    });
    const searchCapabilities = yield* Layer.build(CommerceSearchCapabilitiesLive);
    const query = Effect.scopedWith(
      Effect.fnUntraced(function* readWithFreshCache(cacheScope: Scope.Scope) {
        return yield* runDiscoveryQuery(
          {
            group: 'PRODUCTS',
            include: { matchedMembers: 0, total: true },
            intent,
            pageSize: 24,
            resolveTerms: () =>
              Effect.succeed({
                analyzer: { capability: { kind: 'not_installed' } },
                facetValues: [],
                listingTerms: { counts: [], filters: [], metricFilters: [] },
                metrics: {},
                protectedIdentityTerms: [],
              } as const),
          },
          { call: standIn.call, scope: gatewayScope, transaction: standIn.transaction },
        ).pipe(
          Effect.provideService(CoreSearchProjectionStore, world.stores.projectionStore),
          Effect.provideService(
            DiscoveryReadStores,
            DiscoveryReadStores.of({ forLane: () => Effect.succeed(world.stores.structuredStore) }),
          ),
          Effect.provideContext(searchCapabilities),
          Effect.provideContext(yield* Layer.buildWithScope(EffectiveConfigurationCacheLive, cacheScope)),
        );
      }),
    );
    const callsSince = (offset: number) => ownerCalls(standIn.steps.slice(offset));
    return { calls: () => standIn.steps.length, callsSince, query };
  });

const expectWithheld = (failure: typeof Schema.Unknown.Type) => {
  expect(Schema.is(QueryUnavailable)(failure)).toBe(true);
  expect(failure).toMatchObject({ code: 'commerce_search_unavailable', retryable: true });
  expect(failure).not.toHaveProperty('hits');
  expect(failure).not.toHaveProperty('total');
  expect(failure).not.toHaveProperty('counts');
  expect(failure).not.toHaveProperty('facets');
  expect(failure).not.toHaveProperty('next');
  expect(failure).not.toHaveProperty('cursor');
};

type ServingOutcome = Effect.Success<ReturnType<typeof applyCoveredDiscoveryChange>>;
const appliedOutcome = (outcome: ServingOutcome) =>
  Predicate.isTagged(outcome, 'APPLIED') ? Effect.succeed(outcome) : Effect.die('Expected an applied serving change');
const required = <A>(value: A | undefined) =>
  value === undefined ? Effect.die('Expected a recorded value') : Effect.succeed(value);

const mutationKinds = (mutations: readonly { readonly kind: string }[]) => mutations.map(({ kind }) => kind);
const partOrdinals = (requests: readonly GuestCoverageBuildRequest[]) =>
  requests.flatMap((request) => (request.step === patchStep ? [request.partOrdinal] : []));

it.effect('patches across parts, commits once, withholds the publication window and recovers exact lost replies', () =>
  Effect.gen(function* servingLifecycle() {
    const world = yield* makeWorld;
    const { owner } = world;
    const serving = makeServing(world);
    const storefront = yield* makeStorefront(world, serving.lane);
    seedLedger(owner, 31);
    owner.row = (ref, number) => (number <= 2 ? candidate(ref) : notFound(ref));
    // Products 1 and 2 are inserted by the nonterminal part; the terminal part carries deletes only.
    const first = firstChange(world);
    const firstResult = yield* applyCoveredDiscoveryChange(first, {
      ...serving.ports,
      owners: { ...serving.ports.owners, coverage: world.assortment(servingSeals, (ref) => numberOf(ref) <= 2) },
    }).pipe(Effect.flatMap(appliedOutcome));
    expect(partOrdinals(world.patches)).toEqual([0, 1]);
    expect(yield* world.visible).toEqual([1, 2]);
    expect(world.checkpoints).toEqual([2]);
    const firstIntent = yield* serving.confirm(first);
    expect(firstIntent.documentCount).toBe(2);
    const refs = yield* decodeResponse({ _tag: 'REFS', basis: basisAt(31), rows: [candidate(product(1))] });
    const [row] = Predicate.isTagged(refs, 'REFS') ? refs.rows : [];
    const [inserted] = firstIntent.affected;
    expect(inserted).toEqual({
      live: true,
      observation: {
        meaningFingerprint: row === undefined ? '' : coreSearchStableDigest(row),
        ref: product(1),
        revision: `${basis.incarnation}:31`,
      },
      projectionVersion: '2',
    });
    expect(firstIntent.affected).toHaveLength(31);
    expect(firstIntent.releaseDeadline).toBe('2026-12-23T00:00:00.000Z');
    expect(serving.lane.row).toMatchObject({
      coreActiveRevision: 2n,
      coreInvalidationRevision: 1n,
      sealRevision: 1n,
      validUntil: DateTime.toDateUtc(DateTime.makeUnsafe(sealEnd)),
    });
    // Second change: Assortment includes Product 1 but Catalog says it is authoritatively NOT_CANDIDATE;
    // candidate Product 2 loses Assortment eligibility; absent Product 40 is upserted.
    owner.ledger.push({ epoch: 38, product: 1 }, { epoch: 39, product: 2 }, { epoch: 40, product: 40 });
    owner.current = basisAt(40);
    owner.row = (ref, number) => (number === 1 ? notCandidate(ref) : candidate(ref));
    const second = servingInput(world, {
      fences: ['2', '1'],
      fromBasis: basisAt(31),
      previousBuildVersion: firstResult.version,
      previousSeal: firstResult.evidence.response.seal,
      sealRevision: '1',
    });
    const observed: number[][] = [];
    world.validation.observe = world.visible.pipe(
      Effect.flatMap((ids) =>
        Effect.sync(() => {
          observed.push(ids);
        }),
      ),
    );
    const commands: Parameters<DiscoveryServingChangePorts['core']['applyCoveredChange']>[0][] = [];
    let window = 0;
    const ports: DiscoveryServingChangePorts = {
      ...serving.ports,
      core: {
        ...serving.ports.core,
        applyCoveredChange: (command, worker) =>
          Effect.gen(function* loseCommitReply() {
            commands.push(command);
            const committed = yield* world.stores.catchUpStore.applyCoveredChange(command, worker);
            if (commands.length !== 2) {
              return committed;
            }
            expect(yield* world.stores.catchUpStore.applyCoveredChange(command, worker)).toEqual(committed);
            const changedProof = yield* Effect.result(
              world.stores.catchUpStore.applyCoveredChange({ ...command, coverage: {} }, worker),
            );
            const [only] = command.mutations;
            const changedTargets = yield* Effect.result(
              world.stores.catchUpStore.applyCoveredChange({ ...command, mutations: [only] }, worker),
            );
            expect([Result.isFailure(changedProof), Result.isFailure(changedTargets)]).toEqual([true, true]);
            return yield* discoveryCatchUpUnavailable('Lost Core reply');
          }),
      },
      owners: { ...serving.ports.owners, coverage: world.assortment(servingSeals, (ref) => numberOf(ref) !== 2) },
      sealLane: (seal) =>
        Effect.gen(function* holdWriter() {
          window += 1;
          if (window === 1) {
            // Core committed; the lane still names the old publication. The real pipeline withholds.
            const offset = storefront.calls();
            expectWithheld(yield* Effect.flip(storefront.query).pipe(Effect.orDie));
            expect(storefront.callsSince(offset)).toEqual(['guest']);
          }
          yield* serving.cas(seal);
          return yield* lostCasReply;
        }),
    };
    world.validation.stale = 1;
    const rejected = yield* Effect.flip(applyCoveredDiscoveryChange(second, ports));
    expect(Predicate.isTagged(rejected, 'CoreSearchProjectionInvalid')).toBe(true);
    expect(yield* world.generation).toMatchObject({ activeRevision: '2', invalidationRevision: '1' });
    expect(yield* world.visible).toEqual([1, 2]);
    expect(serving.seals).toHaveLength(1);
    expect(serving.preImages.has('2')).toBe(false);
    expect(yield* Effect.flip(applyCoveredDiscoveryChange(second, ports))).toMatchObject({
      reason: expect.any(String),
    });
    expect(observed).toEqual([
      [1, 2],
      [1, 2],
    ]);
    expect(yield* world.visible).toEqual([40]);
    expect(serving.seals).toHaveLength(1);
    const recovered = yield* applyCoveredDiscoveryChange({ ...second, releaseHorizons: [] }, ports).pipe(
      Effect.flatMap(appliedOutcome),
    );
    expect(serving.seals.at(-1)?.releaseDeadline).toEqual(DateTime.makeUnsafe('2026-12-23T00:00:00Z'));
    expect(recovered).toMatchObject({ revision: '2', version: '3' });
    expect(window).toBe(1);
    expect(world.checkpoints).toEqual([2, 1, 1]);
    expect(serving.reserved).toHaveLength(2);
    expect(serving.previousReads).toEqual([0, 2, 2, 2]);
    expect(mutationKinds(commands[0]?.mutations ?? [])).toEqual(['delete', 'delete', 'upsert']);
    expect(commands.map((command) => coreSearchStableDigest(command))).toEqual(
      Array.from({ length: 3 }, () => serving.pending.get('1')?.intent?.fingerprint),
    );
    expect(yield* world.generation).toMatchObject({ activeRevision: '3', invalidationRevision: '2' });
    expect(yield* world.visible).toEqual([40]);
    const secondIntent = yield* serving.confirm(second);
    expect(secondIntent.documentCount).toBe(1);
    // Both live deletes are independent: Product 1 was included yet NOT_CANDIDATE, Product 2 was excluded.
    expect(secondIntent.evidence.response.includedProductRefs).toEqual([product(1), product(40)]);
    expect(secondIntent.affected.map(({ live }) => live)).toEqual([false, false, true]);
    expect(serving.preImages.get('2')).toMatchObject({ documentCount: 1, live: new Set([product(40).resourceId]) });
    const page = yield* storefront.query;
    expect(page).toMatchObject({ kind: 'page', page: { facets: { groups: [], state: 'ready' }, total: 0 } });
    // The identical completed publication is recognized without publishing again.
    const published = { ...serving.lane.row };
    const sealed = serving.seals.length;
    const again = yield* applyCoveredDiscoveryChange(second, { ...ports, sealLane: serving.cas }).pipe(
      Effect.flatMap(appliedOutcome),
    );
    expect(again).toMatchObject({ revision: '2', version: '3' });
    expect([serving.seals.length, serving.lane.row]).toEqual([sealed, published]);
    // A changed Core revision, predecessor or deadline is not the identical completed publication.
    const controls = [
      { ...published, coreActiveRevision: (published.coreActiveRevision ?? 0n) + 5n },
      { ...published, sealRevision: published.sealRevision + 1n },
      { ...published, releaseDeadline: null },
    ];
    const refusals = yield* Effect.forEach(
      controls,
      (foreign) =>
        Effect.gen(function* refuseForeign() {
          serving.lane.row = { ...foreign };
          const refused = yield* Effect.flip(applyCoveredDiscoveryChange(second, { ...ports, sealLane: serving.cas }));
          return { after: serving.lane.row, refused };
        }),
      { concurrency: 1 },
    );
    expect(refusals.map(({ refused }) => refused)).toMatchObject(controls.map(() => ({ reason: expect.any(String) })));
    expect(refusals.map(({ after }) => after)).toEqual(controls);
  }).pipe(withStandInDatabaseClock),
);

it.effect('refuses a retry whose terminal owner exchange differs from the pinned one and keeps the pin', () =>
  Effect.gen(function* changedExchange() {
    const world = yield* makeWorld;
    const serving = makeServing(world);
    seedLedger(world.owner, 1);
    world.owner.row = (ref) => notCandidate(ref);
    const input = firstChange(world);
    const lost = yield* Effect.flip(
      applyCoveredDiscoveryChange(input, {
        ...serving.ports,
        core: {
          ...serving.ports.core,
          applyCoveredChange: () => Effect.fail(discoveryCatchUpUnavailable('Core never answered')),
        },
      }),
    );
    expect(lost).toMatchObject({ reason: expect.any(String) });
    const reservation = yield* required(serving.pending.get('0'));
    const pinned = yield* required(reservation.intent);
    const malformed = { ...pinned, releaseDeadline: '2026-12-23' };
    const missing = { ...malformed };
    Reflect.deleteProperty(missing, 'releaseDeadline');
    const before = yield* world.generation;
    yield* Effect.forEach([malformed, missing], (intent) =>
      Effect.gen(function* invalidReceipt() {
        expect(
          yield* Effect.flip(
            applyCoveredDiscoveryChange(input, {
              ...serving.ports,
              readPending: () => Effect.succeed(Option.some({ ...reservation, intent })),
            }),
          ),
        ).toMatchObject({ reason: expect.any(String) });
        expect(yield* world.generation).toEqual(before);
      }),
    );
    expect(pinned.evidence.response.includedProductRefs).toEqual([]);
    // Same delete, observation, count, seal and command fingerprint; only the owner's positives differ.
    const differing = yield* Effect.flip(
      applyCoveredDiscoveryChange(input, {
        ...serving.ports,
        core: { ...serving.ports.core, applyCoveredChange: () => Effect.die('A differing retry reached Core') },
        owners: { ...serving.ports.owners, coverage: world.assortment(servingSeals, () => true) },
      }),
    );
    expect(differing).toMatchObject({ reason: expect.any(String) });
    expect(serving.pending.get('0')?.intent).toBe(pinned);
    expect(yield* world.generation).toMatchObject({ activeRevision: '1', invalidationRevision: '0' });
    expect(serving.seals).toHaveLength(0);
  }).pipe(withStandInDatabaseClock),
);

it.effect('replans a drifted pre-write read from the original basis and patches only the converged set', () =>
  Effect.gen(function* driftReplan() {
    const world = yield* makeWorld;
    const { owner } = world;
    const serving = makeServing(world);
    seedLedger(owner, 31);
    let reads = 0;
    let patchedBeforeDrift = -1;
    owner.onByRefs = Effect.suspend(() => {
      reads += 1;
      if (reads !== 2) {
        return Effect.void;
      }
      patchedBeforeDrift = world.patches.length;
      return moveCatalog(owner);
    });
    const applies: string[] = [];
    const result = yield* applyCoveredDiscoveryChange(firstChange(world), {
      ...serving.ports,
      core: {
        ...serving.ports.core,
        applyCoveredChange: (command, worker) => {
          applies.push(command.changeKey);
          return world.stores.catchUpStore.applyCoveredChange(command, worker);
        },
      },
    });
    expect(Predicate.isTagged(result, 'APPLIED')).toBe(true);
    expect(patchedBeforeDrift).toBe(0);
    expect(impactStarts(owner)).toEqual([basis, basis]);
    expect(serving.reserved).toEqual([
      {
        fromBasis: basis,
        productRefs: Array.from({ length: 32 }, (_, index) => product(index + 1)),
        toBasis: basisAt(32),
      },
    ]);
    expect(
      world.patches.flatMap((request) => (request.step === patchStep ? [request.productRefs.length] : [])),
    ).toEqual([30, 2]);
    expect(applies).toHaveLength(1);
    expect(serving.seals).toHaveLength(1);
    expect(serving.lane.row).toMatchObject({ catalogBasis: basisAt(32), sealRevision: 1n });
  }).pipe(withStandInDatabaseClock),
);

it.effect('defers after five drifting rounds without any owner or Core write, then converges in a later wake', () =>
  Effect.gen(function* driftBudget() {
    const world = yield* makeWorld;
    const { owner } = world;
    const serving = makeServing(world);
    seedLedger(owner, 31);
    owner.onByRefs = moveCatalog(owner);
    const input = firstChange(world);
    const deferred = yield* applyCoveredDiscoveryChange(input, serving.ports);
    expect(Predicate.isTagged(deferred, 'DEFERRED')).toBe(true);
    expect(impactStarts(owner)).toEqual(Array.from({ length: 5 }, () => basis));
    expect([serving.reserved.length, world.patches.length, world.checkpoints.length, serving.seals.length]).toEqual([
      0, 0, 0, 0,
    ]);
    expect(yield* world.generation).toMatchObject({ activeRevision: '1', invalidationRevision: '0' });
    owner.onByRefs = Effect.void;
    const converged = yield* applyCoveredDiscoveryChange(input, serving.ports).pipe(Effect.flatMap(appliedOutcome));
    expect(converged).toMatchObject({ revision: '1' });
    expect(impactStarts(owner)).toEqual(Array.from({ length: 6 }, () => basis));
    expect(serving.reserved.map(({ toBasis: target }) => target)).toEqual([basisAt(36)]);
  }).pipe(withStandInDatabaseClock),
);

const restartPatch = () => Effect.die('A RESTART reached PATCH');
const restartAt =
  (currentBasis: CatalogSearchBasis): Catalog =>
  () =>
    Effect.succeed({ _tag: 'RESTART', currentBasis });

it.effect('turns only a correlated reference RESTART into a rebuild, before any PATCH', () =>
  Effect.gen(function* referenceRestart() {
    const world = yield* makeWorld;
    const set = { fromBasis: basis, productRefs: [product(1)], toBasis: basisAt(1) };
    const identity = { patchId: GuestCoverageBuildIdSchema.make(uuid(servingPatches, 2)), version: '2' };
    const input = firstChange(world);
    const correlated = yield* prepareDiscoveryPatch(
      input,
      { catalog: restartAt(basis), coverage: restartPatch },
      set,
      identity,
      new Map(),
    );
    expect(isDiscoveryRebuild(correlated)).toBe(true);
    const foreign = yield* Effect.flip(
      prepareDiscoveryPatch(
        input,
        { catalog: restartAt({ ...basis, locale: 'cs' }), coverage: restartPatch },
        set,
        identity,
        new Map(),
      ),
    );
    expect(foreign).toMatchObject({ reason: expect.any(String) });
    const duplicated = yield* Effect.flip(
      prepareDiscoveryPatch(
        input,
        {
          catalog: () =>
            Effect.succeed({ _tag: 'REFS', basis: basisAt(1), rows: [notFound(product(1)), notFound(product(1))] }),
          coverage: restartPatch,
        },
        set,
        identity,
        new Map(),
      ),
    );
    expect(duplicated).toMatchObject({ reason: expect.any(String) });
  }).pipe(withStandInDatabaseClock),
);

const ownerNever = () => Effect.die('An invalid build version reached an owner');

it.effect('issues no PATCH or Core write for an unsafe, equal or older build version', () =>
  Effect.gen(function* versionControls() {
    const world = yield* makeWorld;
    const set = { fromBasis: basis, productRefs: [product(1)], toBasis: basisAt(1) };
    const attempts = [
      ['9007199254740993', '1'],
      ['1', '1'],
      ['3', '5'],
    ] as const;
    const failures = yield* Effect.all(
      attempts.map(([version, previousBuildVersion]) =>
        Effect.flip(
          prepareDiscoveryPatch(
            { ...firstChange(world), previousBuildVersion },
            { catalog: ownerNever, coverage: ownerNever },
            set,
            { patchId: GuestCoverageBuildIdSchema.make(uuid(servingPatches, 9)), version },
            new Map(),
          ),
        ),
      ),
    );
    expect(failures).toMatchObject(Array.from({ length: 3 }, () => ({ reason: expect.any(String) })));
    const serving = makeServing(world);
    seedLedger(world.owner, 1);
    const unsafe = yield* Effect.flip(
      applyCoveredDiscoveryChange(firstChange(world), {
        ...serving.ports,
        core: { ...serving.ports.core, applyCoveredChange: ownerNever },
        reserve: () =>
          Effect.succeed({
            patchId: GuestCoverageBuildIdSchema.make(uuid(servingPatches, 9)),
            version: '9007199254740993',
          }),
      }),
    );
    expect(unsafe).toMatchObject({ reason: expect.any(String) });
    expect([world.patches.length, serving.seals.length]).toEqual([0, 0]);
  }).pipe(withStandInDatabaseClock),
);

it.effect('withholds the whole command for an included OVERSIZE or unrepresentable positive', () =>
  Effect.gen(function* withholdPositives() {
    const rows = [
      (ref: CatalogSearchProductRef) => ({ _tag: 'OVERSIZE', productRef: ref }) as const,
      (ref: CatalogSearchProductRef) => candidate(ref, 'Lamp\uD800'),
    ];
    const outcomes = yield* Effect.all(
      rows.map((row) =>
        Effect.gen(function* attempt() {
          const world = yield* makeWorld;
          const serving = makeServing(world);
          seedLedger(world.owner, 2);
          world.owner.row = (ref, number) => (number === 1 ? row(ref) : candidate(ref));
          const failure = yield* Effect.flip(
            applyCoveredDiscoveryChange(firstChange(world), {
              ...serving.ports,
              core: { ...serving.ports.core, applyCoveredChange: () => Effect.die('A withheld change reached Core') },
              owners: { ...serving.ports.owners, coverage: world.assortment(servingSeals, () => true) },
            }),
          );
          return { failure, seals: serving.seals.length, visible: yield* world.visible };
        }),
      ),
    );
    expect(outcomes.map(({ failure }) => Schema.is(DiscoveryDocumentInvalid)(failure))).toEqual([true, true]);
    expect(outcomes.map(({ failure }) => failure)).toMatchObject([
      { reason: 'OVERSIZE' },
      { reason: 'UNREPRESENTABLE' },
    ]);
    expect(outcomes.map(({ seals, visible }) => [seals, visible])).toEqual([
      [0, []],
      [0, []],
    ]);
    const world = yield* makeWorld;
    const serving = makeServing(world);
    seedLedger(world.owner, 2);
    world.owner.row = (ref) => candidate(ref);
    const representable = yield* applyCoveredDiscoveryChange(firstChange(world), {
      ...serving.ports,
      owners: { ...serving.ports.owners, coverage: world.assortment(servingSeals, () => true) },
    }).pipe(Effect.flatMap(appliedOutcome));
    expect(representable).toMatchObject({ revision: '1' });
    expect(yield* world.visible).toEqual([1, 2]);
  }).pipe(withStandInDatabaseClock),
);

const unexpectedWrite = () => Effect.fail(discoveryCatchUpUnavailable('Empty watermark attempted a write'));

it.effect('does not let an empty owner traversal cover an outstanding Core invalidation', () =>
  Effect.gen(function* emptyTraversal() {
    const world = yield* makeWorld;
    const input = firstChange(world);
    const ports: DiscoveryServingChangePorts = {
      confirmsCommit: unexpectedWrite,
      core: {
        applyCoveredChange: unexpectedWrite,
        readGenerationForWorker: world.stores.projectionStore.readGenerationForWorker,
      },
      isLaneSealed: unexpectedWrite,
      owners: { catalog: pagedImpacts(0), coverage: unexpectedWrite },
      pin: unexpectedWrite,
      readPending: () => Effect.succeed(Option.none()),
      readPrevious: unexpectedWrite,
      reserve: unexpectedWrite,
      sealLane: () => Effect.die('Empty watermark attempted to seal'),
    };
    expect(Predicate.isTagged(yield* applyCoveredDiscoveryChange(input, ports), 'UNCHANGED')).toBe(true);
    const fence = yield* world.stores.projectionStore.invalidate(
      { ...input.unit, changeKey: 'outstanding' },
      input.context,
    );
    expect(
      isDiscoveryRebuild(
        yield* applyCoveredDiscoveryChange(
          { ...input, expectedInvalidationRevision: fence.invalidationRevision },
          ports,
        ),
      ),
    ).toBe(true);
  }).pipe(withStandInDatabaseClock),
);

const coverageNever = () => Effect.die('Unvalidated Catalog facts reached PATCH');
const refsAt =
  (snapshot: CatalogSearchBasis): Catalog =>
  (request) => {
    if (!Predicate.isTagged(request, 'BY_REFS')) {
      return Effect.die('Expected exact reference read');
    }
    return Effect.succeed({ _tag: 'REFS', basis: snapshot, rows: request.productRefs.map((ref) => notFound(ref)) });
  };

it.effect('patches a BY_REFS candidate only when its assembled content matches the advertised digest', () =>
  Effect.gen(function* verifyCandidateParts() {
    const world = yield* makeWorld;
    const productRef = product(1);
    const decoded = yield* Schema.decodeUnknownEffect(CatalogSearchCandidateSchema)(candidate(productRef));
    const digestInput = Result.getOrThrow(catalogSearchDocumentDigestInput(decoded));
    const bytes = yield* sha256Bytes(globalThis.crypto, new TextEncoder().encode(digestInput), '1 second');
    const docDigest = Hex.encode(bytes);
    const part = { _tag: 'CANDIDATE_PART', docDigest, parts: 2, productRef } as const;
    const text = JSON.stringify({ ...candidate(productRef), docDigest });
    const split = text.indexOf('Lamp');
    const requests: CatalogRequest[] = [];
    const prepare = (tail: string, coverage: Coverage) => {
      const catalog: Catalog = (request) => {
        requests.push(request);
        if (Predicate.isTagged(request, 'PARTS_FROM')) {
          return decodeResponse({ _tag: 'PARTS', basis: toBasis, parts: [{ ...part, part: 1, text: tail }] });
        }
        if (!Predicate.isTagged(request, 'BY_REFS')) {
          return Effect.die('Expected exact reference read');
        }
        return decodeResponse({
          _tag: 'REFS',
          basis: toBasis,
          rows: [{ ...part, part: 0, text: text.slice(0, split) }],
        });
      };
      return prepareDiscoveryPatch(
        firstChange(world),
        { catalog, coverage },
        { fromBasis: basis, productRefs: [productRef], toBasis },
        { patchId: GuestCoverageBuildIdSchema.make(uuid(servingPatches, 2)), version: '2' },
        new Map(),
      );
    };
    const tail = text.slice(split);
    yield* Effect.flip(prepare(tail.replace('Lamp', 'Desk'), coverageNever));
    expect(world.patches).toHaveLength(0);
    const patch = yield* prepare(
      tail,
      world.assortment(servingSeals, () => true),
    );
    expect(patch).toMatchObject({ affected: [{ live: true }], sourceParts: [{ rows: [{ ...decoded, docDigest }] }] });
    expect(world.patches).toHaveLength(1);
    const reads = [
      { _tag: 'BY_REFS', productRefs: [productRef] },
      { _tag: 'PARTS_FROM', basis: toBasis, fromPart: 1, productRef },
    ];
    expect(requests).toMatchObject([...reads, ...reads]);
  }).pipe(withStandInDatabaseClock),
);

it.effect('rejects changed BY_REFS snapshots, stale observations and unrelated PATCH receipts', () =>
  Effect.gen(function* rejectBadEvidence() {
    const world = yield* makeWorld;
    const input = firstChange(world);
    const productRefs = Array.from({ length: 31 }, (_, index) => product(index + 1));
    const set = { fromBasis: basis, productRefs, toBasis };
    const buildId = GuestCoverageBuildIdSchema.make(uuid(servingPatches, 2));
    const identity = { patchId: buildId, version: '2' };
    const patchSeal = sealOf(uuid(servingSeals, 2), catalogSearchBasisStamp(toBasis));
    const changed = yield* Effect.flip(
      prepareDiscoveryPatch(input, { catalog: refsAt(basis), coverage: coverageNever }, set, identity, new Map()),
    );
    expect(Predicate.isTagged(changed, 'DiscoveryReadStopped')).toBe(true);
    expect(changed).toMatchObject({ historyLost: false });
    const firstRef = yield* Schema.decodeUnknownEffect(CoreSearchResourceRefSchema)(product(1));
    const previous = new Map([
      [firstRef.resourceId, { meaningFingerprint: 'previous', ref: firstRef, revision: `${basis.incarnation}:32` }],
    ]);
    const stale = yield* Effect.flip(
      prepareDiscoveryPatch(input, { catalog: refsAt(toBasis), coverage: coverageNever }, set, identity, previous),
    );
    expect(stale).toMatchObject({ reason: expect.any(String) });
    const invalidReceipts: readonly DiscoveryServingChangePorts['owners']['coverage'][] = [
      () => Effect.succeed({ includedProductRefs: [], outcome: 'SEALED', seal: patchSeal, step: patchStep }),
      () =>
        Effect.succeed({
          includedProductRefs: [],
          outcome: 'STAGED',
          partOrdinal: 5,
          patchId: buildId,
          step: patchStep,
        }),
      () =>
        Effect.succeed({
          includedProductRefs: [product(31)],
          outcome: 'STAGED',
          partOrdinal: 0,
          patchId: buildId,
          step: patchStep,
        }),
    ];
    const failures = yield* Effect.all(
      invalidReceipts.map((coverage) =>
        Effect.flip(prepareDiscoveryPatch(input, { catalog: refsAt(toBasis), coverage }, set, identity, new Map())),
      ),
    );
    expect(failures).toMatchObject([
      { reason: expect.any(String) },
      { reason: expect.any(String) },
      { reason: expect.any(String) },
    ]);
  }).pipe(withStandInDatabaseClock),
);

type PendingPromotion = Option.Option.Value<Effect.Success<ReturnType<DiscoveryCatchUpPorts['readPromotion']>>>;
type StagingProgress = NonNullable<DiscoveryStagingCatchUp['resume']>;
type PatchReceipt = Effect.Success<ReturnType<DiscoveryCatchUpPorts['readPatchReceipts']>>[number];
type CommittedSet = Effect.Success<ReturnType<DiscoveryCatchUpPorts['readInterval']>>[number];

/** What the staging ports persisted and observed, plus one-shot hooks. */
interface StagingRecord {
  acknowledged?: StagingProgress;
  afterAcknowledge: Effect.Effect<void>;
  beforeActivate: Effect.Effect<void>;
  readonly corePatches: string[];
  readonly intervals: (readonly [string, string])[];
  loseActivationReplies: number;
  losePatchReplies: number;
  pinned?: PendingPromotion;
  promotions: number;
  readonly reserved: string[];
}

const keysBetween = (keys: readonly CommittedSet[], after: string, through: string) =>
  keys.filter(({ revision }) => BigInt(revision) > BigInt(after) && BigInt(revision) <= BigInt(through));

const claimOf = (claim: DiscoveryStagingCatchUp) =>
  coreSearchStableDigest({
    base: claim.evidence.stage,
    expectedActiveRevision: claim.expectedActiveRevision,
    expectedInvalidationRevision: claim.expectedInvalidationRevision,
    generationKey: claim.generationKey,
    laneId: claim.laneId,
    rebuildVersion: claim.rebuildVersion,
    runId: claim.runId,
    runnerId: claim.runnerId,
    scope: claim.evidence.scope,
    unit: claim.unit,
  });
const unscoped = () => discoveryCatchUpUnavailable('Staging receipt scope does not match the claim');

/** A staging generation begun at the serving fences, plus real intervening Core keys moving with the Catalog. */
const makeStaging = (world: World) =>
  Effect.gen(function* buildStaging() {
    const stage = yield* world.stores.projectionStore.rebuildGeneration(
      {
        ...world.unit,
        expectedActiveRevision: '1',
        expectedInvalidationRevision: '0',
        generationKey: stagedKey,
        kind: 'begin',
        rebuildVersion: '2',
      },
      world.context,
    );
    const keys: CommittedSet[] = [];
    const commitKey = Effect.gen(function* commitKey() {
      const number = keys.length + 1;
      const changeKey = CoreSearchApplyChangeSchema.fields.changeKey.make(
        `commerce:${coreSearchStableDigest(String(number))}`,
      );
      const fromBasis = world.owner.current;
      world.owner.ledger.push({ epoch: number, product: number });
      world.owner.current = basisAt(number);
      const fence = yield* world.stores.projectionStore.invalidate({ ...world.unit, changeKey }, world.context);
      expect(fence.invalidationRevision).toBe(String(number));
      keys.push({
        changeKey,
        fromBasis,
        productRefs: [product(number)],
        revision: String(number),
        toBasis: world.owner.current,
      });
    }).pipe(Effect.orDie);
    const input: DiscoveryStagingCatchUp = {
      ...firstChange(world),
      evidence: { ...world.run, stage: { ...world.run.stage, progress: stage } },
      generationKey: stagedKey,
      observations: new Map(),
      rebuildVersion: '2',
      runId: stagedKey,
      runnerId: laneId,
      sealRevision: '0',
    };
    const record: StagingRecord = {
      afterAcknowledge: Effect.void,
      beforeActivate: Effect.void,
      corePatches: [],
      intervals: [],
      loseActivationReplies: 0,
      losePatchReplies: 0,
      promotions: 0,
      reserved: [],
    };
    const receipts = new Map<string, PatchReceipt>();
    const claimDigest = claimOf(input);
    const sameClaim = (claim: DiscoveryStagingCatchUp) =>
      claim.context === input.context && claimOf(claim) === claimDigest;
    const ports: DiscoveryCatchUpPorts = {
      acknowledgePatch: (claim, progress, commandDigest) =>
        Effect.suspend(() => {
          const key = progress.coveredChangeKeys.at(-1);
          const prior = key === undefined ? undefined : receipts.get(key);
          if (
            !sameClaim(claim) ||
            prior?.commandDigest !== commandDigest ||
            progress.patchedProgress.digest !== prior.resultDigest
          ) {
            return unscoped();
          }
          receipts.set(prior.entry.changeKey, {
            ...prior,
            acknowledgment: {
              commandDigest,
              observations: new Map(progress.observations),
              patchedProgress: { ...progress.patchedProgress },
            },
          });
          record.acknowledged = progress;
          return record.afterAcknowledge;
        }),
      core: {
        activateCovered: (command, worker) =>
          Effect.gen(function* activate() {
            record.promotions += 1;
            const before = record.beforeActivate;
            record.beforeActivate = Effect.void;
            yield* before;
            const progress = yield* world.stores.catchUpStore.activateCovered(command, worker);
            if (record.loseActivationReplies > 0) {
              record.loseActivationReplies -= 1;
              return yield* discoveryCatchUpUnavailable('Lost promotion reply');
            }
            return progress;
          }),
        patchStaging: (command, worker) =>
          Effect.gen(function* patchStaging() {
            record.corePatches.push(command.changeKey);
            const pin = receipts.get(command.changeKey);
            if (worker !== input.context || pin?.commandDigest !== coreSearchStableDigest(command)) {
              return yield* unscoped();
            }
            const progress = yield* world.stores.catchUpStore.patchStaging(command, worker);
            if (record.losePatchReplies > 0) {
              record.losePatchReplies -= 1;
              return yield* discoveryCatchUpUnavailable('Lost staging patch reply');
            }
            return progress;
          }),
        readGenerationForWorker: world.stores.projectionStore.readGenerationForWorker,
      },
      owners: { catalog: world.catalog, coverage: world.assortment(stagingSeals, () => false) },
      pinPatch: (claim, pin) =>
        Effect.suspend(() => {
          if (!sameClaim(claim) || receipts.has(pin.entry.changeKey)) {
            return unscoped();
          }
          receipts.set(pin.entry.changeKey, pin);
          return Effect.void;
        }),
      pinPromotion: (_, command, progress) =>
        Effect.sync(() => {
          record.pinned = { command, expectedSealRevision: '1', progress };
          return '1';
        }),
      readInterval: (_, after, through) =>
        Effect.sync(() => {
          record.intervals.push([after, through]);
          return keysBetween(keys, after, through);
        }),
      readPatchReceipts: (claim) =>
        Effect.suspend(() => (sameClaim(claim) ? Effect.succeed([...receipts.values()]) : unscoped())),
      readPromotion: () => Effect.sync(() => Option.fromNullishOr(record.pinned)),
      reservePatch: (_, set) =>
        Effect.sync(() => {
          record.reserved.push(set.revision);
          return {
            patchId: GuestCoverageBuildIdSchema.make(uuid(stagingPatches, Number(set.revision))),
            version: String(Number(set.revision) + 2),
          };
        }),
      withActivationEvidence: (_, evidence, activation) =>
        Effect.suspend(() => {
          world.useEvidence(evidence);
          return activation;
        }).pipe(Effect.ensuring(Effect.sync(() => world.useEvidence(world.run)))),
    };
    return { commitKey, input, keys, ports, record, stage };
  });

const keysOf = (progress: StagingProgress | undefined) => progress?.coveredChangeKeys.length;

it.effect('converges against moving Core fences, defers after five rounds and resumes the acknowledged prefix', () =>
  Effect.gen(function* movingFences() {
    const world = yield* makeWorld;
    const staging = yield* makeStaging(world);
    const { input, ports, record } = staging;
    yield* staging.commitKey;
    expect(
      isDiscoveryRebuild(yield* catchUpDiscoveryLane(input, { ...ports, readInterval: () => Effect.succeed([]) })),
    ).toBe(true);
    // A Catalog-only move: key 1's history can no longer be read on its own basis.
    world.owner.current = basisAt(2);
    expect(isDiscoveryRebuild(yield* catchUpDiscoveryLane(input, ports))).toBe(true);
    expect(world.patches).toHaveLength(0);
    world.owner.current = basisAt(1);
    world.owner.onImpact = staging.commitKey;
    const waiting = yield* catchUpDiscoveryLane(input, ports);
    expect(Predicate.isTagged(waiting, 'DEFERRED')).toBe(true);
    expect([keysOf(record.acknowledged), staging.keys.length, record.promotions]).toEqual([5, 6, 0]);
    expect(record.pinned).toBeUndefined();
    expect(yield* world.generation).toMatchObject({ activeGenerationKey: generationKey, invalidationRevision: '6' });
    world.owner.onImpact = Effect.void;
    record.intervals.length = 0;
    record.reserved.length = 0;
    const promoted = yield* catchUpDiscoveryLane({ ...input, resume: yield* required(record.acknowledged) }, ports);
    expect(record.intervals).toEqual([['5', '6']]);
    expect(record.reserved).toEqual(['6']);
    expect(Predicate.isTagged(promoted, 'ACTIVATED')).toBe(true);
    expect(promoted).toMatchObject({
      catalogBasis: basisAt(6),
      coveredInvalidationRevision: '6',
      progress: { generationKey: stagedKey, status: 'active' },
    });
    expect(record.pinned?.command.coveredChangeKeys).toEqual(staging.keys.map(({ changeKey }) => changeKey));
  }).pipe(withStandInDatabaseClock),
);

it.effect('resumes the newer acknowledgment over a stale promotion intent and refuses a divergent prefix', () =>
  Effect.gen(function* stalePromotion() {
    const world = yield* makeWorld;
    const staging = yield* makeStaging(world);
    const { input, ports, record } = staging;
    yield* staging.commitKey;
    // The fence moves between the pinned promotion and activateCovered.
    record.beforeActivate = staging.commitKey;
    record.afterAcknowledge = Effect.sync(() => {
      if (keysOf(record.acknowledged) === 2) {
        world.owner.failImpact = true;
      }
    });
    const crashed = yield* Effect.flip(catchUpDiscoveryLane(input, ports));
    expect(crashed).toMatchObject({ reason: expect.any(String) });
    expect(record.pinned?.progress.coveredChangeKeys).toHaveLength(1);
    expect(keysOf(record.acknowledged)).toBe(2);
    expect(yield* world.generation).toMatchObject({ activeGenerationKey: generationKey });
    record.afterAcknowledge = Effect.void;
    yield* staging.commitKey;
    const acknowledged = yield* required(record.acknowledged);
    record.intervals.length = 0;
    record.reserved.length = 0;
    const foreignPatch = GuestCoverageBuildIdSchema.make(uuid(stagingPatches, 99));
    type Entry = StagingProgress['interval'][number];
    // Each alleged prefix keeps key 1's key, revision, bases and seal, and alters one owner commitment.
    const alterations: readonly ((entry: Entry) => Entry)[] = [
      (entry) => ({ ...entry, request: { ...entry.request, patchId: foreignPatch } }),
      (entry) => ({ ...entry, request: { ...entry.request, productRefs: [product(99)] } }),
      (entry) => ({ ...entry, response: { ...entry.response, includedProductRefs: [product(1)] } }),
    ];
    const controls = [
      ...alterations.map((alter) => ({
        ...acknowledged,
        interval: acknowledged.interval.map((entry, index) => (index === 0 ? alter(entry) : entry)),
      })),
      { ...acknowledged, patchedProgress: { ...acknowledged.patchedProgress, documentCount: 1 } },
      {
        ...acknowledged,
        patchedProgress: { ...acknowledged.patchedProgress, digest: coreSearchStableDigest('foreign') },
      },
      {
        ...acknowledged,
        interval: acknowledged.interval.map((entry, index) =>
          index === 1 ? { ...entry, request: { ...entry.request, patchId: foreignPatch } } : entry,
        ),
      },
    ];
    const promotionsBefore = record.promotions;
    const divergent = yield* Effect.forEach(
      controls,
      (resume) => catchUpDiscoveryLane({ ...input, resume }, ports).pipe(Effect.map(isDiscoveryRebuild)),
      { concurrency: 1 },
    );
    expect(divergent).toEqual(controls.map(() => true));
    expect([record.intervals.length, record.reserved.length, world.patches.length, record.promotions]).toEqual([
      0,
      0,
      2,
      promotionsBefore,
    ]);
    const [wrongCount] = controls.slice(alterations.length);
    expect(
      yield* catchUpDiscoveryLane(
        { ...input, resume: yield* required(wrongCount) },
        {
          ...ports,
          readPromotion: () => Effect.succeed(Option.none()),
        },
      ).pipe(Effect.map(isDiscoveryRebuild)),
    ).toBe(true);
    expect(record.reserved).toEqual([]);
    const [firstReceipt, secondReceipt] = yield* ports.readPatchReceipts(input);
    const firstDigest = (yield* required(firstReceipt)).commandDigest;
    expect(firstDigest).not.toBe((yield* required(secondReceipt)).commandDigest);
    record.corePatches.length = 0;
    const wrongCommand = yield* catchUpDiscoveryLane(
      { ...input, resume: acknowledged },
      {
        ...ports,
        readPatchReceipts: (claim) =>
          ports
            .readPatchReceipts(claim)
            .pipe(
              Effect.map((receipts) =>
                receipts.map((receipt, index) => (index === 1 ? { ...receipt, commandDigest: firstDigest } : receipt)),
              ),
            ),
      },
    );
    expect(isDiscoveryRebuild(wrongCommand)).toBe(true);
    expect(record.reserved).toEqual([]);
    expect(world.patches).toHaveLength(2);
    expect(record.corePatches).toEqual([]);
    expect(record.promotions).toBe(promotionsBefore);
    expect(yield* world.generation).toMatchObject({ activeGenerationKey: generationKey });
    record.loseActivationReplies = 1;
    const promoted = yield* catchUpDiscoveryLane(
      { ...input, resume: acknowledged },
      {
        ...ports,
        core: {
          ...ports.core,
          readGenerationForWorker: (target, worker) =>
            ports.core
              .readGenerationForWorker(target, worker)
              .pipe(
                Effect.map((generation) =>
                  generation.stage === undefined
                    ? generation
                    : { ...generation, stage: { ...generation.stage, activeRevision: '2' } },
                ),
              ),
        },
      },
    );
    expect(record.intervals).toEqual([['2', '3']]);
    expect(record.reserved).toEqual(['3']);
    expect(world.patches).toHaveLength(3);
    expect(record.corePatches).toEqual(staging.keys.slice(2).map(({ changeKey }) => changeKey));
    expect(record.pinned?.command).toMatchObject({
      coveredChangeKeys: staging.keys.map(({ changeKey }) => changeKey),
      coveredInvalidationRevision: '3',
      expectedActiveRevision: '1',
      expectedDigest: record.acknowledged?.patchedProgress.digest,
      expectedDocumentCount: 0,
      expectedInvalidationRevision: '0',
    });
    expect(Predicate.isTagged(promoted, 'ACTIVATED')).toBe(true);
    expect(promoted).toMatchObject({
      catalogBasis: basisAt(3),
      coveredInvalidationRevision: '3',
      expectedSealRevision: '1',
      progress: { generationKey: stagedKey, nextPage: staging.stage.nextPage, status: 'active' },
      seal: { catalogBasis: catalogSearchBasisStamp(basisAt(3)) },
    });
    const { promotions } = record;
    const replayed = yield* catchUpDiscoveryLane(input, {
      ...ports,
      owners: { ...ports.owners, catalog: () => Effect.die('Pinned promotion must replay before Catalog') },
    });
    expect(replayed).toEqual(promoted);
    expect(record.promotions).toBe(promotions + 1);
  }).pipe(withStandInDatabaseClock),
);

it.effect('requires a new build when a later invalidation overtakes a lost covered activation reply', () =>
  Effect.gen(function* supersededPromotion() {
    const world = yield* makeWorld;
    const { commitKey, input, ports, record } = yield* makeStaging(world);
    yield* commitKey;
    record.loseActivationReplies = 2;
    expect(yield* Effect.flip(catchUpDiscoveryLane(input, ports))).toMatchObject({ reason: expect.any(String) });
    expect(yield* world.generation).toMatchObject({ activeGenerationKey: stagedKey, coveredInvalidationRevision: '1' });
    yield* commitKey;
    expect(isDiscoveryRebuild(yield* catchUpDiscoveryLane(input, ports))).toBe(true);
    expect(record.promotions).toBe(2);
    expect(yield* world.generation).toMatchObject({ coveredInvalidationRevision: '1', invalidationRevision: '2' });
  }).pipe(withStandInDatabaseClock),
);

it.effect('replays a committed staging patch with a lost reply before admitting a distinct key', () =>
  Effect.gen(function* lostPatch() {
    const world = yield* makeWorld;
    const { commitKey, input, ports, record } = yield* makeStaging(world);
    yield* commitKey;
    record.losePatchReplies = 1;
    expect(yield* Effect.flip(catchUpDiscoveryLane(input, ports))).toMatchObject({
      reason: expect.any(String),
    });
    expect(record.acknowledged).toBeUndefined();
    yield* commitKey;
    expect(yield* catchUpDiscoveryLane(input, ports)).toMatchObject({ coveredInvalidationRevision: '2' });
    expect(record.reserved).toEqual(['1', '2']);
    expect(world.owner.requests.filter((request) => Predicate.isTagged(request, 'BY_REFS'))).toHaveLength(2);
    expect(world.patches).toHaveLength(2);
    expect(record.intervals).toEqual([
      ['0', '1'],
      ['0', '1'],
      ['1', '2'],
    ]);
    expect(record.acknowledged?.coveredChangeKeys).toHaveLength(2);
  }).pipe(withStandInDatabaseClock),
);

it.effect('round-trips an absent serving deadline without adopting a new horizon', () =>
  Effect.gen(function* absentDeadline() {
    const world = yield* makeWorld;
    const serving = makeServing(world);
    seedLedger(world.owner, 1);
    const input = firstChange(world);
    yield* applyCoveredDiscoveryChange({ ...input, releaseHorizons: [] }, serving.ports);
    expect((yield* serving.ports.readPending(input)).pipe(Option.map(({ intent }) => intent?.releaseDeadline))).toEqual(
      Option.some(null),
    );
    yield* applyCoveredDiscoveryChange(input, serving.ports);
    expect(serving.seals.map(({ releaseDeadline }) => releaseDeadline)).toEqual([null]);
    const reservation = yield* required(serving.pending.get(input.expectedInvalidationRevision));
    const malformed = { ...(yield* required(reservation.intent)), releaseDeadline: '2026-12-23' };
    const missing = { ...malformed };
    Reflect.deleteProperty(missing, 'releaseDeadline');
    const errors = yield* Effect.forEach([malformed, missing], (intent) =>
      Effect.flip(
        applyCoveredDiscoveryChange(input, {
          ...serving.ports,
          confirmsCommit: () => Effect.succeed(true),
          readPending: () => Effect.succeed(Option.some({ ...reservation, intent })),
          sealLane: () => Effect.die('Invalid receipt attempted publication'),
        }),
      ),
    );
    expect(errors).toHaveLength(2);
  }).pipe(withStandInDatabaseClock),
);

const filled = (length: number) => Array.from({ length }, () => 0);
const budgetDocuments = (members: number, codes: number) => [
  { structured: { codes: filled(codes), members: filled(members) } },
];
const virtualDocuments = (count: number) => Array.from({ length: count }, () => ({}));
const generationAt = (through: number, stage: StagingProgress['patchedProgress']) =>
  Effect.succeed({
    activeGenerationKey: generationKey,
    activeRevision: '1',
    coverageVerified: false,
    coveredInvalidationRevision: '0',
    invalidationRevision: String(through),
    latestProjectionVersion: '1',
    rebuildVersion: '1',
    stage,
  });

it.effect('admits exactly the intervening-key and structured patch budgets and never splits over them', () =>
  Effect.gen(function* budgets() {
    const world = yield* makeWorld;
    const staging = yield* makeStaging(world);
    const outcomes = yield* Effect.all(
      [discoveryCoveredKeyLimit, discoveryCoveredKeyLimit + 1].map((through) => {
        const intervals: (readonly [string, string])[] = [];
        return catchUpDiscoveryLane(staging.input, {
          ...staging.ports,
          core: {
            ...staging.ports.core,
            readGenerationForWorker: () => generationAt(through, staging.stage),
          },
          readInterval: (_, after, last) =>
            Effect.sync(() => {
              intervals.push([after, last]);
              return [];
            }),
        }).pipe(Effect.map((outcome) => ({ intervals, rebuild: isDiscoveryRebuild(outcome) })));
      }),
    );
    expect(outcomes).toEqual([
      { intervals: [['0', '1000']], rebuild: true },
      { intervals: [], rebuild: true },
    ]);
    expect([
      fitsDiscoveryPatchBudget(budgetDocuments(20_000, 40_000)),
      fitsDiscoveryPatchBudget(budgetDocuments(20_001, 0)),
      fitsDiscoveryPatchBudget(budgetDocuments(0, 40_001)),
      fitsDiscoveryPatchBudget(virtualDocuments(20_000)),
      fitsDiscoveryPatchBudget(virtualDocuments(20_001)),
    ]).toEqual([true, false, false, true, false]);
  }).pipe(withStandInDatabaseClock),
);
