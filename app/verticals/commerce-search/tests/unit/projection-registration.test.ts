import {
  GuestCoverageBuildIdSchema,
  GuestCoverageProductRefSchema,
  GuestCoverageSealSchema,
  GuestCoverageSetIdSchema,
  GuestCoverageSliceSchema,
} from '@app/assortment-contracts/guest-discovery-coverage';
import { catalogSearchBasisStamp } from '@app/catalog-selection-contracts/catalog-search-basis';
import {
  CORE_SEARCH_EMPTY_GENERATION_DIGEST,
  CoreSearchGenerationCommandSchema,
  CoreSearchProjectionDocumentSchema,
  CoreSearchProjectionStore,
  CoreSearchProjectionUnavailable,
  coreSearchStructuredProfileFingerprint,
  makeInMemoryCoreSearchProjectionStore,
  scopedRoutineInvokerFromTransaction,
} from '@app/core-runtime';
import type { CoreSearchProjectionRegistration, CoreSearchProjectionUnit } from '@app/core-runtime';
import {
  CoreSearchCoveredActivationSchema,
  CoreSearchCoveredChangeSchema,
  CoreSearchStagingPatchSchema,
} from '@app/core-runtime/search/catch-up/contracts';
import { LexicalScopeSchema } from '@app/core-runtime/search/lexical/contracts';
import { coreSearchStableJson, CoreSearchStructuredProfileSchema } from '@app/core-runtime/search/structured/contracts';
import { attestOutboxWorkerHandlerContext } from '@app/core-runtime/testing/outbox';
import { makeInMemoryCoreSearchCatchUp } from '@app/core-runtime/testing/search-catch-up-in-memory';
import { describe, expect, it } from 'effect-rstest';
import { DateTime, Effect, Option, Schema } from 'effect';
import { TestClock } from 'effect/testing';

import {
  advanceDiscoveryCatalogTraversal,
  DiscoveryChangeCoverageSchema,
  discoveryCoverageParseOptions,
  DiscoveryRevisionSchema,
  encodeDiscoveryChangeCoverage,
  encodeDiscoveryCoveredLaneCoverage,
  encodeDiscoveryLaneCoverage,
  encodeDiscoveryRetirementCoverage,
} from '../../src/projection/run/activation-proof.ts';
import {
  applyDiscoveryCoveredChange,
  discoveryProjectionRegistration,
  discoveryProjectionUnit,
  discoveryProjectionWorker,
} from '../../src/projection/run/registration.ts';
import type {
  DiscoveryActivationEvidence,
  DiscoveryActivationRunEvidence,
  DiscoveryPatchEvidence,
  DiscoveryPreparedChangeEvidence,
} from '../../src/projection/run/registration.ts';
import {
  allocateDiscoveryProjectionVersion,
  DiscoveryProjectionVersionSchema,
} from '../../src/projection/run/versions.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const tenantId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const laneId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const generationKey = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const productId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const digest = CORE_SEARCH_EMPTY_GENERATION_DIGEST;
const unexpectedRead = () => Effect.die('Retirement must not read build evidence');
const sliceId = '12345678-1234-4234-8234-123456789abc';
const otherId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const sellingLegalEntityId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
const invalidReceipt = 'Invalid discovery lane coverage';
const receiptMismatch = 'Discovery receipt does not match the acknowledged run traversal';
const stageMismatch = 'Discovery staged progress does not match the acknowledged positive pages';
const sealMismatch = 'Discovery seal does not match the run build';
const outsideInterval = 'Discovery seal is outside its activation interval';
const allocatorError = 'Slice did not allocate one projection version';
const nextBoundary = '2026-12-20T10:15:30.123456Z';
const unboundedBasis = {
  incarnation: generationKey,
  inventoryEpoch: '0',
  locale: 'en',
  schemaVersion: '1',
  sourceEpoch: '0',
  tenantId,
} as const;
const basis = { ...unboundedBasis, nextBoundary } as const;
const stageRefused = 'Discovery coverage does not match the sealed staged generation';
const terminal = { basis, interval: { _tag: 'ROOT' }, position: { _tag: 'SUFFIX_EXHAUSTED' } } as const;
const makeProfile = (language: string) =>
  Schema.decodeUnknownSync(
    CoreSearchStructuredProfileSchema,
    discoveryCoverageParseOptions,
  )({
    analyzer: { kind: 'none' },
    exactTitle: true,
    formatVersion: 2,
    language,
    metrics: [],
    roles: [{ key: 'title', typo: true, weightClass: 'A' }],
  });
const makeScope = (language: string, storefrontId: string) =>
  Schema.decodeUnknownSync(
    LexicalScopeSchema,
    discoveryCoverageParseOptions,
  )({
    actualLanguage: language,
    consumer: 'commerce-search',
    storefrontId,
    tenantId,
  });
const rawContext = {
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
} as const;
const context = attestOutboxWorkerHandlerContext(rawContext);
const firstPage = (pageBasis = basis) =>
  advanceDiscoveryCatalogTraversal(undefined, {
    basis: pageBasis,
    interval: { _tag: 'ROOT', throughProductId: productId },
    position: { _tag: 'MORE', cursor: { afterProductId: productId, basis: pageBasis } },
  });
const terminalAfter = { ...terminal, interval: { _tag: 'AFTER', afterProductId: productId } } as const;

const defaultIssuedSeal = {
  buildId: otherId,
  setId: generationKey,
  storefrontAppId: 'tools',
};

const fixture = (locale = 'en', language = 'en', positive = false, twoPages = false, issued = defaultIssuedSeal) =>
  Effect.gen(function* makeFixture() {
    const pageBasis = { ...basis, locale };
    const root = {
      ...terminal,
      basis: pageBasis,
      interval: positive ? { ...terminal.interval, throughProductId: productId } : terminal.interval,
    };
    const catalogReceipt = twoPages
      ? yield* advanceDiscoveryCatalogTraversal(yield* firstPage(), terminalAfter)
      : yield* advanceDiscoveryCatalogTraversal(undefined, root);
    const profile = makeProfile(language);
    const stageDigest = positive ? 'a'.repeat(64) : digest;
    const seal = yield* Schema.decodeUnknownEffect(
      GuestCoverageSealSchema,
      discoveryCoverageParseOptions,
    )({
      catalogBasis: catalogSearchBasisStamp(pageBasis),
      classificationBasis: 'classifications-1',
      digest: `v1-${digest}`,
      policyEpoch: 'policy-1',
      setId: issued.setId,
      sliceBasisKey: `material-${issued.storefrontAppId}`,
      validFrom: '2026-12-01T00:00:00Z',
      validUntil: '2026-12-31T00:00:00Z',
    });
    const coverage = yield* encodeDiscoveryLaneCoverage({
      _tag: 'commerce_search_discovery_lane_v1',
      catalogReceipt: { ...catalogReceipt, position: { _tag: 'SUFFIX_EXHAUSTED' } },
      coveredInvalidationRevision: '0',
      digest: stageDigest,
      documentCount: Number(positive),
      generationKey,
      laneId,
      profileFingerprint: coreSearchStructuredProfileFingerprint(profile),
      rebuildVersion: '1',
      seal,
    });
    expect(Schema.is(Schema.String)(coverage.seal.validFrom)).toBe(true);
    expect(Schema.is(Schema.String)(coverage.seal.validUntil)).toBe(true);
    const unit = yield* discoveryProjectionUnit({ laneId, tenantId });
    const command = yield* Schema.decodeUnknownEffect(
      CoreSearchGenerationCommandSchema,
      discoveryCoverageParseOptions,
    )({
      ...unit,
      coverage: structuredClone(coverage),
      expectedActiveRevision: '0',
      expectedDigest: stageDigest,
      expectedDocumentCount: coverage.documentCount,
      expectedInvalidationRevision: coverage.coveredInvalidationRevision,
      generationKey,
      kind: 'activate',
    });
    if (command.kind !== 'activate') {
      return yield* Effect.die('Expected activation command');
    }
    const fingerprint = positive ? 'ordered-page-1' : 'no-pages';
    const buildId = yield* Schema.decodeEffect(GuestCoverageBuildIdSchema)(issued.buildId);
    const slice = yield* Schema.decodeUnknownEffect(
      GuestCoverageSliceSchema,
      discoveryCoverageParseOptions,
    )({
      channel: 'B2C',
      languageTag: locale,
      marketId: 'market',
      storefrontAppId: issued.storefrontAppId,
    });
    const run: DiscoveryActivationRunEvidence = {
      build: { buildId, result: { outcome: 'SEALED', seal, step: 'SEAL' } },
      catalogTraversal: catalogReceipt,
      scope: { sellingLegalEntityId, tenantId },
      slice,
      stage: {
        acknowledgedFingerprint: fingerprint,
        expectedDocumentCount: coverage.documentCount,
        expectedFingerprint: fingerprint,
        expectedPageCount: Number(positive),
        progress: {
          activeRevision: command.expectedActiveRevision,
          digest: stageDigest,
          documentCount: coverage.documentCount,
          generationKey: command.generationKey,
          nextPage: Number(positive),
          status: 'staging',
        },
      },
    };
    const readRun =
      (record: DiscoveryActivationRunEvidence, generation = generationKey): DiscoveryActivationEvidence['readRun'] =>
      (key, worker) =>
        Effect.succeed(
          key.generationKey === generation &&
            key.rebuildVersion === coverage.rebuildVersion &&
            key.unit.projection.sliceKey === laneId &&
            key.unit.tenantId === tenantId &&
            worker === context
            ? Option.some(record)
            : Option.none(),
        );
    const readCatalogBasis: DiscoveryActivationEvidence['readCatalogBasis'] = (scope, worker) =>
      Effect.succeed(
        scope.tenantId === tenantId &&
          scope.sellingLegalEntityId === sellingLegalEntityId &&
          scope.locale === locale &&
          worker === context
          ? Option.some(pageBasis)
          : Option.none(),
      );
    const readBuildStatus: DiscoveryActivationEvidence['readBuildStatus'] = (scope, status, worker) =>
      Effect.succeed(
        scope === run.scope &&
          status.slice === slice &&
          status.seal.setId === seal.setId &&
          status.seal.digest === seal.digest &&
          worker === context
          ? { outcome: 'CURRENT', seal, step: 'STATUS' }
          : { outcome: 'STALE', step: 'STATUS' },
      );
    const readLaneSlice: DiscoveryActivationEvidence['readLaneSlice'] = (requested, worker) =>
      Effect.succeed(
        requested.projection.sliceKey === laneId && requested.tenantId === tenantId && worker === context
          ? Option.some({ laneId, sliceId, state: 'ACTIVE' })
          : Option.none(),
      );
    const registration = (
      overrides: Partial<DiscoveryActivationEvidence> = {},
      storefrontId = issued.storefrontAppId,
    ) => {
      const lexicalScope = makeScope(language, storefrontId);
      return discoveryProjectionRegistration(
        { lexicalScope: () => lexicalScope, profile: () => profile },
        { readBuildStatus, readCatalogBasis, readLaneSlice, readRun: readRun(run), ...overrides },
      );
    };
    yield* TestClock.setTime(seal.validFrom.epochMilliseconds);
    return {
      coverage,
      input: { ...command, documentCount: coverage.documentCount, rebuildVersion: coverage.rebuildVersion },
      pageBasis,
      readRun,
      registration,
      run,
      seal,
    };
  });

const failureReason = Effect.fnUntraced(function* failureReason(
  validation: ReturnType<ReturnType<typeof discoveryProjectionRegistration>['validateCoverage']>,
) {
  const error = yield* Effect.flip(validation);
  return error.reason;
});

const allocate = (rows: readonly { readonly version: string }[]) =>
  allocateDiscoveryProjectionVersion(
    scopedRoutineInvokerFromTransaction(() => Effect.succeed(rows), {
      legalEntityId: sellingLegalEntityId,
      tenantId,
    }),
    { sliceId: laneId },
  );

const key = Schema.decodeSync(CoreSearchCoveredChangeSchema.fields.changeKey);
const firstKey = key('catalog:impact-one');
const decodeSetId = Schema.decodeSync(GuestCoverageSetIdSchema);
const decodeBuildId = Schema.decodeSync(GuestCoverageBuildIdSchema);
const secondKey = key('catalog:impact-two');
const preparedMismatch = 'Discovery checkpoint does not match the prepared covered change';
const missingInvocation = 'Discovery checkpoint requires its covered change invocation';

type ProductRef = DiscoveryPatchEvidence['request']['productRefs'][number];
const productRef = (unit: CoreSearchProjectionUnit, resourceId: string): ProductRef =>
  Schema.decodeUnknownSync(GuestCoverageProductRefSchema)({
    moduleId: unit.moduleId,
    resourceId,
    resourceType: unit.resourceType,
    tenantId,
  });

const lampDocument = (ref: ProductRef) =>
  Schema.decodeUnknownSync(CoreSearchProjectionDocumentSchema)({
    archived: false,
    facets: [],
    metadata: [],
    projectionVersion: '2',
    ref,
    searchableText: [],
    sourceRevision: '2',
    structured: { codes: [], facets: [], fields: [{ role: 'title', text: 'Lamp' }], members: [], metrics: [] },
    title: 'Lamp',
  });

const inMemoryStores = (registrations: readonly CoreSearchProjectionRegistration[]) =>
  makeInMemoryCoreSearchCatchUp(registrations).pipe(
    Effect.provideService(CoreSearchProjectionStore, makeInMemoryCoreSearchProjectionStore(registrations)),
  );

/** Covered changes patch only a Guest lane; a company lane is rebuilt against a fresh seal instead. */
const guestSliceOf = ({ slice }: DiscoveryActivationRunEvidence) =>
  Schema.decodeUnknownSync(GuestCoverageSliceSchema)(slice);

/** One terminal owner PATCH with its own identity and nonempty affected set. */
const patch = (
  run: DiscoveryActivationRunEvidence,
  part: {
    readonly fromBasis: DiscoveryPatchEvidence['fromBasis'];
    readonly included?: readonly ProductRef[];
    readonly inventoryEpoch: string;
    readonly patchId: DiscoveryPatchEvidence['request']['patchId'];
    readonly previousSeal: DiscoveryPatchEvidence['previousSeal'];
    readonly productRefs: readonly [ProductRef, ...ProductRef[]];
    readonly setId: DiscoveryPatchEvidence['previousSeal']['setId'];
  },
): DiscoveryPatchEvidence => {
  const { fromBasis, inventoryEpoch, previousSeal, productRefs } = part;
  const toBasis = { ...fromBasis, inventoryEpoch };
  const catalogBasis = catalogSearchBasisStamp(toBasis);
  return {
    fromBasis,
    previousSeal,
    request: {
      buildVersion: Number(inventoryEpoch) + 1,
      catalogBasis,
      partOrdinal: 0,
      patchId: part.patchId,
      previous: { digest: previousSeal.digest, setId: previousSeal.setId },
      productRefs,
      slice: guestSliceOf(run),
      step: 'PATCH',
      terminal: true,
    },
    response: {
      includedProductRefs: part.included ?? productRefs,
      outcome: 'SEALED',
      seal: { ...previousSeal, catalogBasis, setId: part.setId },
      step: 'PATCH',
    },
    toBasis,
  };
};

const sameScope = (left: DiscoveryActivationRunEvidence['scope'], right: DiscoveryActivationRunEvidence['scope']) =>
  left.sellingLegalEntityId === right.sellingLegalEntityId && left.tenantId === right.tenantId;

/** Owner ports compare the authenticated scope and slice by value, never by caller object identity. */
const terminalOwnerReads = (
  run: DiscoveryActivationRunEvidence,
  { response: { seal }, toBasis }: DiscoveryPatchEvidence,
): Partial<DiscoveryActivationEvidence> => ({
  readBuildStatus: (scope, request, worker) =>
    Effect.succeed(
      sameScope(scope, run.scope) &&
        coreSearchStableJson(request.slice) === coreSearchStableJson(run.slice) &&
        worker === context &&
        request.seal.setId === seal.setId &&
        request.seal.digest === seal.digest
        ? { outcome: 'CURRENT', seal, step: 'STATUS' }
        : { outcome: 'STALE', step: 'STATUS' },
    ),
  readCatalogBasis: (scope, worker) =>
    Effect.succeed(
      scope.sellingLegalEntityId === sellingLegalEntityId && scope.locale === toBasis.locale && worker === context
        ? Option.some(toBasis)
        : Option.none(),
    ),
});

/** Runs inside Core's validation callback; tests replace it to edit caller data after admission. */
interface CallbackBarrier {
  current: Effect.Effect<void>;
}

/** The run record the registered readRun port serves; filled once Core acknowledged the patches. */
interface RecordedRun {
  current: DiscoveryActivationRunEvidence;
}

type ChangeProof = typeof DiscoveryChangeCoverageSchema.Encoded;

/**
 * An active empty base and one prepared serving change {upsert productId, delete otherId}. The barrier runs
 * inside Core's validation callback, after Core admitted the command and before the registered validator.
 */
const coveredChangeSetup = Effect.fnUntraced(function* coveredChangeSetup() {
  const { coverage, pageBasis, registration, run, seal } = yield* fixture();
  const unit = yield* discoveryProjectionUnit({ laneId, tenantId });
  const ref = productRef(unit, productId);
  const deletedRef = productRef(unit, otherId);
  const terminalPatch = patch(run, {
    fromBasis: pageBasis,
    included: [ref],
    inventoryEpoch: '1',
    patchId: decodeBuildId(otherId),
    previousSeal: seal,
    productRefs: [ref, deletedRef],
    setId: decodeSetId(otherId),
  });
  const barrier: CallbackBarrier = { current: Effect.void };
  const baselineReads = registration();
  const registered = registration(terminalOwnerReads(run, terminalPatch));
  const validateCoverage: CoreSearchProjectionRegistration['validateCoverage'] = (candidate, worker) =>
    candidate.kind === 'activate'
      ? baselineReads.validateCoverage(candidate, worker)
      : Effect.suspend(() => barrier.current).pipe(
          Effect.andThen(Effect.suspend(() => registered.validateCoverage(candidate, worker))),
        );
  const stores = yield* inMemoryStores([{ ...registered, validateCoverage }]);
  yield* stores.projectionStore.rebuildGeneration(
    {
      ...unit,
      expectedActiveRevision: '0',
      expectedInvalidationRevision: '0',
      generationKey,
      kind: 'begin',
      rebuildVersion: '1',
    },
    context,
  );
  yield* stores.projectionStore.rebuildGeneration(
    {
      ...unit,
      coverage,
      expectedActiveRevision: '0',
      expectedDigest: digest,
      expectedDocumentCount: 0,
      expectedInvalidationRevision: '0',
      generationKey,
      kind: 'activate',
    },
    context,
  );
  const prepared: DiscoveryPreparedChangeEvidence = {
    ...terminalPatch,
    activeDigest: digest,
    advanced: true,
    changeKey: firstKey,
    documentCount: 1,
    generationKey,
    mutationKeys: [productId, otherId],
    rebuildVersion: '1',
    scope: run.scope,
    slice: guestSliceOf(run),
    unit,
  };
  const changeProof = (changeKey: typeof firstKey, mutationKeys: readonly string[]) =>
    Schema.decodeUnknownEffect(DiscoveryChangeCoverageSchema)({
      _tag: 'commerce_search_discovery_change_v1',
      changeKey,
      fromBasis: pageBasis,
      generationKey,
      laneId,
      mutationKeys,
      previous: terminalPatch.request.previous,
      profileFingerprint: coverage.profileFingerprint,
      rebuildVersion: '1',
      seal: {
        ...coverage.seal,
        catalogBasis: terminalPatch.response.seal.catalogBasis,
        setId: terminalPatch.response.seal.setId,
      },
      toBasis: terminalPatch.toBasis,
    }).pipe(Effect.flatMap(encodeDiscoveryChangeCoverage));
  const coveredChange = (changeKey: typeof firstKey, proof: ChangeProof, deleted: ProductRef) =>
    Schema.decodeUnknownEffect(CoreSearchCoveredChangeSchema)({
      changeKey,
      coverage: proof,
      expectedActiveRevision: '1',
      expectedInvalidationRevision: '0',
      mutations: [
        { document: lampDocument(ref), kind: 'upsert', projection: unit.projection },
        { kind: 'delete', projection: unit.projection, projectionVersion: '2', ref: deleted },
      ],
    });
  const proof = yield* changeProof(firstKey, [productId, otherId]);
  const command = yield* coveredChange(firstKey, proof, deletedRef);
  const checkpoint = {
    ...unit,
    coverage: proof,
    documentCount: 1,
    expectedActiveRevision: '2',
    expectedDigest: digest,
    expectedInvalidationRevision: '1',
    generationKey,
    kind: 'checkpoint',
    rebuildVersion: '1',
  } as const;
  const ordinaryCheckpoint = stores.projectionStore.checkpoint(
    {
      ...unit,
      coverage: proof,
      expectedActiveRevision: checkpoint.expectedActiveRevision,
      expectedInvalidationRevision: checkpoint.expectedInvalidationRevision,
    },
    context,
  );
  return {
    barrier,
    changeProof,
    checkpoint,
    command,
    coverage,
    coveredChange,
    deletedRef,
    ordinaryCheckpoint,
    pageBasis,
    prepared,
    proof,
    readState: stores.projectionStore.readGenerationForWorker(unit, context),
    registered,
    run,
    stores,
    terminalPatch,
    unit,
  };
});

describe('discovery projection registration', () => {
  it.effect('activates the cloned wire proof for an empty inventory at validFrom', () =>
    Effect.gen(function* acceptEmpty() {
      const { coverage, input, registration } = yield* fixture();
      const validate = registration().validateCoverage;
      expect(yield* validate(input, context)).toBeUndefined();
      const cases = [
        null,
        yield* firstPage(),
        { ...coverage.catalogReceipt, pageCount: 2 },
        { ...coverage.catalogReceipt, interval: terminalAfter.interval },
      ];
      yield* Effect.forEach([...cases], (catalogReceipt) =>
        Effect.gen(function* rejectReceipt() {
          expect(yield* failureReason(validate({ ...input, coverage: { ...coverage, catalogReceipt } }, context))).toBe(
            invalidReceipt,
          );
        }),
      );
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('activates only an exact empty retirement stage without reading owners or a build run', () =>
    Effect.gen(function* retireEmpty() {
      const { coverage, input, pageBasis, registration, run, seal } = yield* fixture();
      const unit = yield* discoveryProjectionUnit({ laneId, tenantId });
      const baseline = registration();
      const retired = { laneId, sliceId, state: 'RETIRED' } as const;
      const retirement = registration({
        readBuildStatus: unexpectedRead,
        readCatalogBasis: unexpectedRead,
        readLaneSlice: (_, worker) =>
          Effect.succeed(worker.tenantId === tenantId ? Option.some(retired) : Option.none()),
        readRun: unexpectedRead,
      });
      const stores = yield* inMemoryStores([
        {
          ...retirement,
          validateCoverage: (candidate, worker) =>
            candidate.generationKey === generationKey
              ? baseline.validateCoverage(candidate, worker)
              : retirement.validateCoverage(candidate, worker),
        },
      ]);
      const { projectionStore } = stores;
      yield* projectionStore.rebuildGeneration(
        {
          ...unit,
          expectedActiveRevision: input.expectedActiveRevision,
          expectedInvalidationRevision: input.expectedInvalidationRevision,
          generationKey,
          kind: 'begin',
          rebuildVersion: '1',
        },
        context,
      );
      yield* projectionStore.rebuildGeneration(
        {
          ...unit,
          coverage,
          expectedActiveRevision: input.expectedActiveRevision,
          expectedDigest: input.expectedDigest,
          expectedDocumentCount: input.expectedDocumentCount,
          expectedInvalidationRevision: input.expectedInvalidationRevision,
          generationKey,
          kind: 'activate',
        },
        context,
      );
      const fences = { expectedActiveRevision: '1', expectedInvalidationRevision: '0' };
      const stage = yield* projectionStore.rebuildGeneration(
        {
          ...unit,
          ...fences,
          expectedDocumentCount: 0,
          generationKey: otherId,
          kind: 'begin',
          rebuildVersion: '2',
        },
        context,
      );
      const proof = yield* encodeDiscoveryRetirementCoverage({
        ...fences,
        _tag: 'commerce_search_discovery_retirement_v1',
        generationKey: otherId,
        laneId,
        rebuildVersion: '2',
        sliceId,
      });
      const activate = yield* Schema.decodeUnknownEffect(CoreSearchGenerationCommandSchema.members[2])({
        ...unit,
        ...fences,
        coverage: proof,
        expectedDigest: stage.digest,
        expectedDocumentCount: 0,
        generationKey: otherId,
        kind: 'activate',
      });
      const candidate = { ...activate, documentCount: 0, rebuildVersion: '2' };
      const foreignUnit = yield* discoveryProjectionUnit({ laneId: productId, tenantId });
      const readState = projectionStore.readGenerationForWorker(unit, context);
      const before = yield* readState;
      expect(before.activeGenerationKey).toBe(generationKey);
      const covered = { coveredChangeKeys: [], coveredInvalidationRevision: '0' };
      const ordinaryProof = { ...coverage, generationKey: otherId, rebuildVersion: '2' };
      const coveredProof = yield* encodeDiscoveryCoveredLaneCoverage({
        ...ordinaryProof,
        ...covered,
        ...fences,
        _tag: 'commerce_search_discovery_covered_lane_v1',
        catalogReceipt: { ...run.catalogTraversal, position: { _tag: 'SUFFIX_EXHAUSTED' } },
        seal,
        toBasis: pageBasis,
      });
      const overflowingRevision = '9223372036854775808';
      yield* Effect.forEach(
        [
          { ...candidate, documentCount: 1 },
          { ...candidate, expectedDocumentCount: 1 },
          { ...candidate, projection: foreignUnit.projection },
          { ...candidate, ...covered },
          { ...candidate, kind: 'checkpoint' as const },
          { ...candidate, coverage: ordinaryProof },
          { ...candidate, ...covered, coverage: coveredProof },
          ...[
            { expectedActiveRevision: overflowingRevision },
            { expectedInvalidationRevision: overflowingRevision },
          ].map((overflow) => ({ ...candidate, ...overflow, coverage: { ...proof, ...overflow } })),
          ...[
            { expectedActiveRevision: '0' },
            { expectedInvalidationRevision: '1' },
            { generationKey },
            { laneId: productId },
            { rebuildVersion: '1' },
            { seal: coverage.seal },
            { documentCount: 0 },
            { sliceId: productId },
          ].map((alteration) => ({ ...candidate, coverage: { ...proof, ...alteration } })),
        ],
        (attempt) => Effect.flip(retirement.validateCoverage(attempt, context)),
        { discard: true },
      );
      yield* Effect.flip(retirement.validateCoverage(candidate, rawContext));
      const wrongWorker = attestOutboxWorkerHandlerContext({
        ...rawContext,
        workerKey: 'commerce.search.other-worker',
      });
      yield* Effect.flip(retirement.validateCoverage(candidate, wrongWorker));
      yield* Effect.flip(
        retirement.validateCoverage(
          candidate,
          attestOutboxWorkerHandlerContext({ ...rawContext, tenantId: productId }),
        ),
      );
      yield* Effect.forEach(
        [
          Option.none(),
          Option.some({ ...retired, laneId: productId }),
          Option.some({ ...retired, state: 'PLANNED' as const }),
        ],
        (row) =>
          Effect.flip(registration({ readLaneSlice: () => Effect.succeed(row) }).validateCoverage(candidate, context)),
        { discard: true },
      );
      const unavailable = registration({
        readLaneSlice: () =>
          Effect.fail(
            new CoreSearchProjectionUnavailable({
              code: 'core_search_projection_unavailable',
              reason: 'Lane slice join unavailable',
            }),
          ),
      });
      yield* Effect.flip(unavailable.validateCoverage(candidate, context));
      yield* Effect.flip(
        projectionStore.rebuildGeneration({ ...activate, coverage: { ...proof, sliceId: productId } }, context),
      );
      yield* Effect.flip(projectionStore.rebuildGeneration({ ...activate, coverage: ordinaryProof }, context));
      expect(yield* readState).toStrictEqual(before);
      const activated = yield* projectionStore.rebuildGeneration(activate, context);
      expect([activated.documentCount, activated.digest, activated.activeRevision]).toStrictEqual([0, digest, '2']);
      expect((yield* readState).activeGenerationKey).toBe(otherId);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('rejects other writers, unattested delivery, different count, digest or profile, and unsealed sets', () =>
    Effect.gen(function* rejectInvalid() {
      const { coverage, input, registration } = yield* fixture();
      const validate = registration().validateCoverage;
      const cases = [
        { ...input, projection: { ...input.projection, writerModuleKey: input.moduleId } },
        { ...input, expectedDocumentCount: 1 },
        { ...input, expectedDigest: 'a'.repeat(64) },
        { ...input, coverage: { ...coverage, profileFingerprint: 'a'.repeat(64) } },
        { ...input, coverage: { ...coverage, seal: { outcome: 'STAGED' } } },
        { ...input, coverage: { ...coverage, seal: { ...coverage.seal, catalogBasis: 'other-basis' } } },
      ];
      yield* Effect.forEach([...cases], (candidate) =>
        Effect.gen(function* rejectCandidate() {
          expect((yield* Effect.flip(validate(candidate, context))).code).toBe('core_search_projection_invalid');
        }),
      );
      expect(yield* Effect.flip(validate(input, rawContext))).toBeDefined();
    }),
  );

  it.effect('rechecks the current full Catalog basis under build authority', () =>
    Effect.gen(function* currentBasis() {
      const { input, pageBasis, registration } = yield* fixture();
      expect(yield* registration().validateCoverage(input, context)).toBeUndefined();
      const changed = registration({
        readCatalogBasis: () => Effect.succeed(Option.some({ ...pageBasis, sourceEpoch: '1' })),
      });
      expect(yield* failureReason(changed.validateCoverage(input, context))).toBe(
        'Discovery Catalog basis is not current',
      );
      const unbounded = registration({
        readCatalogBasis: () => Effect.succeed(Option.some({ ...unboundedBasis, locale: pageBasis.locale })),
      });
      expect(yield* failureReason(unbounded.validateCoverage(input, context))).toBe(
        'Discovery Catalog basis is not current',
      );
      const unavailable = registration({
        readCatalogBasis: () =>
          Effect.fail(
            new CoreSearchProjectionUnavailable({
              code: 'core_search_projection_unavailable',
              reason: 'Owner unavailable',
            }),
          ),
      });
      expect(yield* failureReason(unavailable.validateCoverage(input, context))).toBe(
        'Discovery Catalog basis is unavailable',
      );
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('compares the seal catalogBasis with the Catalog stamp of the receipt basis, boundary included', () =>
    Effect.gen(function* stampedBasis() {
      const { coverage, input, registration, seal } = yield* fixture();
      expect(seal.catalogBasis).toBe(`v1|${tenantId}|${generationKey}|0|0|${nextBoundary}|en`);
      const validate = registration().validateCoverage;
      expect(yield* validate(input, context)).toBeUndefined();
      const otherBoundary = { ...basis, nextBoundary: '2026-12-20T10:15:30.123457Z' };
      const refusedSeals = [catalogSearchBasisStamp(unboundedBasis), catalogSearchBasisStamp(otherBoundary)];
      yield* Effect.forEach([...refusedSeals], (catalogBasis) =>
        Effect.gen(function* refuseSeal() {
          const candidate = { ...input, coverage: { ...coverage, seal: { ...coverage.seal, catalogBasis } } };
          expect(yield* failureReason(validate(candidate, context))).toBe(stageRefused);
        }),
      );
      const unboundedReceipt = { ...coverage.catalogReceipt, basis: unboundedBasis };
      expect(
        yield* failureReason(
          validate({ ...input, coverage: { ...coverage, catalogReceipt: unboundedReceipt } }, context),
        ),
      ).toBe(stageRefused);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('requires the current full seal of this build and enforces the half-open interval', () =>
    Effect.gen(function* currentSeal() {
      const { coverage, input, registration, seal } = yield* fixture();
      const validate = registration().validateCoverage;
      expect(yield* validate(input, context)).toBeUndefined();
      const storefront = yield* fixture('en', 'en', false, false, {
        buildId: productId,
        setId: otherId,
        storefrontAppId: 'another-storefront',
      });
      const sameLane = yield* fixture('en', 'en', false, false, {
        buildId: laneId,
        setId: laneId,
        storefrontAppId: 'tools',
      });
      expect(yield* storefront.registration().validateCoverage(storefront.input, context)).toBeUndefined();
      const originalStorefront = storefront.registration({}, defaultIssuedSeal.storefrontAppId);
      expect(yield* failureReason(originalStorefront.validateCoverage(storefront.input, context))).toBe(
        'Discovery run does not match the configured storefront',
      );
      expect(yield* sameLane.registration().validateCoverage(sameLane.input, context)).toBeUndefined();
      const foreign = [storefront.coverage.seal, sameLane.coverage.seal, { ...coverage.seal, setId: productId }];
      yield* Effect.forEach([...foreign], (candidate) =>
        Effect.gen(function* rejectSeal() {
          expect(
            yield* failureReason(validate({ ...input, coverage: { ...coverage, seal: candidate } }, context)),
          ).toBe(sealMismatch);
        }),
      );
      const changed = registration({
        readBuildStatus: () =>
          Effect.succeed({ outcome: 'CURRENT', seal: { ...seal, policyEpoch: 'policy-2' }, step: 'STATUS' }),
      });
      expect(yield* failureReason(changed.validateCoverage(input, context))).toBe(
        'Discovery build seal is not current',
      );
      yield* TestClock.setTime(seal.validFrom.epochMilliseconds - 1);
      expect(yield* failureReason(validate(input, context))).toBe(outsideInterval);
      yield* TestClock.setTime(seal.validUntil.epochMilliseconds);
      expect(yield* failureReason(validate(input, context))).toBe(outsideInterval);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('accepts a terminal AFTER only for the run that acknowledged the two-page fold', () =>
    Effect.gen(function* acknowledgedTraversal() {
      const { input, readRun, registration, run } = yield* fixture('en', 'en', false, true);
      const missing = registration({ readRun: () => Effect.succeed(Option.none()) });
      expect(yield* failureReason(missing.validateCoverage(input, context))).toBe(receiptMismatch);
      const rootOnly = { ...run, catalogTraversal: yield* firstPage() };
      const incomplete = registration({ readRun: readRun(rootOnly) });
      expect(yield* failureReason(incomplete.validateCoverage(input, context))).toBe(receiptMismatch);
      const otherGeneration = registration({ readRun: readRun(run, otherId) });
      expect(yield* failureReason(otherGeneration.validateCoverage(input, context))).toBe(receiptMismatch);
      expect(yield* registration().validateCoverage(input, context)).toBeUndefined();
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('requires the recorded positive count, page acknowledgments and Core progress', () =>
    Effect.gen(function* acknowledgedProgress() {
      const { coverage, input, readRun, registration, run } = yield* fixture('en', 'en', true);
      expect(yield* registration().validateCoverage(input, context)).toBeUndefined();
      const empty = {
        ...run.stage,
        acknowledgedFingerprint: 'no-pages',
        progress: { ...run.stage.progress, digest, documentCount: 0, nextPage: 0 },
      };
      expect(
        yield* failureReason(
          registration({ readRun: readRun({ ...run, stage: empty }) }).validateCoverage(
            {
              ...input,
              coverage: { ...coverage, digest, documentCount: 0 },
              documentCount: 0,
              expectedDigest: digest,
              expectedDocumentCount: 0,
            },
            context,
          ),
        ),
      ).toBe(stageMismatch);
      const wrongCount = registration({
        readRun: readRun({ ...run, stage: { ...run.stage, expectedDocumentCount: 0 } }),
      });
      expect(yield* failureReason(wrongCount.validateCoverage(input, context))).toBe(stageMismatch);
      const wrongDigest = registration({
        readRun: readRun({ ...run, stage: { ...run.stage, progress: { ...run.stage.progress, digest } } }),
      });
      expect(yield* failureReason(wrongDigest.validateCoverage(input, context))).toBe(stageMismatch);
      const unacknowledged = registration({
        readRun: readRun({ ...run, stage: { ...run.stage, acknowledgedFingerprint: 'no-pages' } }),
      });
      expect(yield* failureReason(unacknowledged.validateCoverage(input, context))).toBe(stageMismatch);
      const different = registration({
        readRun: readRun({ ...run, stage: { ...run.stage, acknowledgedFingerprint: 'other-page' } }),
      });
      expect(yield* failureReason(different.validateCoverage(input, context))).toBe(stageMismatch);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('uses the primary subtag for the analyzer but the exact locale for owner evidence', () =>
    Effect.gen(function* exactLocale() {
      const { input, readRun, registration, run } = yield* fixture('cs-CZ', 'cs');
      expect(yield* registration().validateCoverage(input, context)).toBeUndefined();
      const english = yield* fixture('en-GB', 'cs');
      expect(yield* failureReason(english.registration().validateCoverage(english.input, context))).toBe(
        'Discovery coverage does not match the configured lane profile',
      );
      const otherLocale = registration({ readRun: readRun({ ...run, slice: { ...run.slice, languageTag: 'cs-SK' } }) });
      expect(yield* failureReason(otherLocale.validateCoverage(input, context))).toBe(receiptMismatch);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('requires a covered invocation for a mixed serving checkpoint', () =>
    Effect.gen(function* mixedCheckpoint() {
      const setup = yield* coveredChangeSetup();
      const { checkpoint, command, coverage, pageBasis, prepared, proof, readState, run, stores, terminalPatch } =
        setup;
      const apply = applyDiscoveryCoveredChange;
      const validate = setup.registered.validateCoverage;
      expect(yield* failureReason(validate(checkpoint, context))).toBe(missingInvocation);
      const invalidProofs = [
        { ...proof, mutationKeys: [otherId, productId] },
        { ...proof, mutationKeys: [productId, laneId] },
        { ...proof, changeKey: secondKey },
        { ...proof, fromBasis: terminalPatch.toBasis },
        { ...proof, toBasis: pageBasis },
        { ...proof, seal: coverage.seal },
        { ...proof, seal: { outcome: 'STAGED' } },
        { ...proof, generationKey: otherId },
        { ...proof, extra: true },
      ];
      yield* Effect.forEach([...invalidProofs], (candidate) =>
        Effect.flip(apply(stores.catchUpStore, { ...command, coverage: candidate }, context, prepared)),
      );
      yield* Effect.flip(
        apply(stores.catchUpStore, command, context, {
          ...prepared,
          scope: { ...run.scope, sellingLegalEntityId: laneId },
        }),
      );
      yield* Effect.flip(apply(stores.catchUpStore, command, rawContext, prepared));
      const before = yield* readState;
      // The command and its proof agree with each other, but not with the unchanged prepared owner work.
      const refused = [
        yield* setup.coveredChange(
          secondKey,
          yield* setup.changeProof(secondKey, [productId, otherId]),
          setup.deletedRef,
        ),
        yield* setup.coveredChange(
          firstKey,
          yield* setup.changeProof(firstKey, [productId, laneId]),
          productRef(setup.unit, laneId),
        ),
      ];
      yield* Effect.forEach([...refused], (candidate) =>
        Effect.gen(function* refuseUnprepared() {
          const error = yield* Effect.flip(apply(stores.catchUpStore, candidate, context, prepared));
          expect(error.reason).toBe(preparedMismatch);
          expect(yield* readState).toStrictEqual(before);
        }),
      );
      const applied = yield* apply(stores.catchUpStore, command, context, prepared);
      expect(applied.invalidationRevision).toBe('1');
      const ordinary = yield* Effect.flip(setup.ordinaryCheckpoint);
      expect(ordinary.reason).toBe(missingInvocation);
      expect(yield* failureReason(validate(checkpoint, context))).toBe(missingInvocation);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('validates a private snapshot of the admitted command and prepared evidence', () =>
    Effect.gen(function* privateSnapshot() {
      const setup = yield* coveredChangeSetup();
      const { barrier, command, prepared, readState, stores } = setup;
      const apply = applyDiscoveryCoveredChange;
      const before = yield* readState;
      // Core admits outer key A; the proof and the prepared work name key B; the caller then relabels to B.
      const relabeled = yield* setup.coveredChange(
        firstKey,
        yield* setup.changeProof(secondKey, [productId, otherId]),
        setup.deletedRef,
      );
      barrier.current = Effect.sync(() => {
        expect(Reflect.set(relabeled, 'changeKey', secondKey)).toBe(true);
      });
      const refused = yield* Effect.flip(
        apply(stores.catchUpStore, relabeled, context, { ...prepared, changeKey: secondKey }),
      );
      barrier.current = Effect.void;
      expect(refused.reason).toBe(preparedMismatch);
      expect(relabeled.changeKey).toBe(secondKey);
      expect(yield* readState).toStrictEqual(before);
      expect(yield* failureReason(setup.registered.validateCoverage(setup.checkpoint, context))).toBe(
        missingInvocation,
      );
      const mutationKeys = [productId, laneId];
      expect(Reflect.set(mutationKeys, Symbol.iterator, () => prepared.mutationKeys[Symbol.iterator]())).toBe(true);
      const refusedTargets = yield* Effect.flip(
        apply(stores.catchUpStore, command, context, { ...prepared, mutationKeys }),
      );
      expect(refusedTargets.reason).toBe(preparedMismatch);
      expect(yield* readState).toStrictEqual(before);
      // Edits of an originally valid caller command and prepared targets after admission change nothing.
      const callerProof = structuredClone(setup.proof);
      const caller = yield* setup.coveredChange(firstKey, callerProof, { ...setup.deletedRef });
      const callerPrepared = { ...prepared, mutationKeys: [...prepared.mutationKeys] };
      expect(caller.coverage).toBe(callerProof);
      barrier.current = Effect.sync(() => {
        const deleted = caller.mutations.find((mutation) => mutation.kind === 'delete');
        expect([
          deleted?.kind === 'delete' && Reflect.set(deleted.ref, 'resourceId', laneId),
          Reflect.set(callerProof.mutationKeys, 1, laneId),
          Reflect.set(callerPrepared.mutationKeys, 1, laneId),
        ]).toStrictEqual([true, true, true]);
      });
      const applied = yield* apply(stores.catchUpStore, caller, context, callerPrepared);
      barrier.current = Effect.void;
      expect(applied.invalidationRevision).toBe('1');
      expect(callerProof.mutationKeys).toStrictEqual([productId, laneId]);
      expect(callerPrepared.mutationKeys).toStrictEqual([productId, laneId]);
      // Core committed the approved operation: the edited caller is another payload, the original replays.
      const edited = yield* Effect.flip(apply(stores.catchUpStore, caller, context, callerPrepared));
      expect(edited.reason).toEqual(expect.any(String));
      expect(yield* apply(stores.catchUpStore, command, context, prepared)).toStrictEqual(applied);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('snapshots PATCH membership by index without freezing or calling caller array methods', () =>
    Effect.forEach(
      ['includedProductRefs', 'productRefs'] as const,
      (field) =>
        Effect.gen(function* patchMembership() {
          const { barrier, command, prepared, readState, stores, unit } = yield* coveredChangeSetup();
          const before = yield* readState;
          const patchRefs = (invalid: boolean) => {
            const included = { ...productRef(unit, invalid && field === 'includedProductRefs' ? laneId : productId) };
            const requested = { ...productRef(unit, invalid && field === 'productRefs' ? laneId : productId) };
            const includedProductRefs = [included];
            const productRefs = [requested, { ...productRef(unit, otherId) }] satisfies [ProductRef, ...ProductRef[]];
            const refs = field === 'includedProductRefs' ? includedProductRefs : productRefs;
            expect(Reflect.set(refs, 'map', () => refs)).toBe(true);
            barrier.current = Effect.sync(() => {
              expect([included, requested, includedProductRefs, productRefs].some(Object.isFrozen)).toBe(false);
              expect(
                Reflect.set(
                  field === 'includedProductRefs' ? included : requested,
                  'resourceId',
                  invalid ? productId : laneId,
                ),
              ).toBe(true);
            });
            return {
              ...prepared,
              request: { ...prepared.request, productRefs },
              response: { ...prepared.response, includedProductRefs },
            };
          };
          yield* Effect.flip(applyDiscoveryCoveredChange(stores.catchUpStore, command, context, patchRefs(true)));
          expect(yield* readState).toStrictEqual(before);
          const applied = yield* applyDiscoveryCoveredChange(stores.catchUpStore, command, context, patchRefs(false));
          expect(applied.invalidationRevision).toBe('1');
        }),
      { discard: true },
    ).pipe(withStandInDatabaseClock),
  );

  it.effect('compares nested PATCH membership metadata as it was at admission', () =>
    Effect.forEach(
      ['includedProductRefs', 'productRefs'] as const,
      (field) =>
        Effect.gen(function* nestedMembership() {
          const { barrier, command, prepared, readState, stores, unit } = yield* coveredChangeSetup();
          const before = yield* readState;
          const patchRefs = (mismatched: boolean) => {
            const included = { ...productRef(unit, productId), metadata: [{ revision: '1' }] as const };
            const requested = { ...productRef(unit, productId), metadata: [{ revision: '1' }] as const };
            const metadata = field === 'includedProductRefs' ? included.metadata : requested.metadata;
            if (mismatched) {
              expect(Reflect.set(metadata[0], 'revision', '2')).toBe(true);
            }
            barrier.current = Effect.sync(() => {
              expect(Object.isFrozen(metadata)).toBe(false);
              expect(Reflect.set(metadata[0], 'revision', mismatched ? '1' : '2')).toBe(true);
            });
            return {
              ...prepared,
              request: { ...prepared.request, productRefs: [requested, productRef(unit, otherId)] as const },
              response: { ...prepared.response, includedProductRefs: [included] },
            };
          };
          yield* Effect.flip(applyDiscoveryCoveredChange(stores.catchUpStore, command, context, patchRefs(true)));
          expect(yield* readState).toStrictEqual(before);
          const applied = yield* applyDiscoveryCoveredChange(stores.catchUpStore, command, context, patchRefs(false));
          expect(applied.invalidationRevision).toBe('1');
        }),
      { discard: true },
    ).pipe(withStandInDatabaseClock),
  );

  it.effect('preserves own-field presence and nested undefined array entries in PATCH membership', () =>
    Effect.gen(function* exactMembership() {
      const { command, prepared, readState, stores, unit } = yield* coveredChangeSetup();
      const before = yield* readState;
      type Metadata = { readonly revision?: undefined } | readonly (readonly (undefined | null)[])[];
      const applyWithMetadata = (requested: Metadata, included: Metadata) => {
        const requestedRef = { ...productRef(unit, productId), metadata: requested };
        const includedRef = { ...productRef(unit, productId), metadata: included };
        return applyDiscoveryCoveredChange(stores.catchUpStore, command, context, {
          ...prepared,
          request: { ...prepared.request, productRefs: [requestedRef, productRef(unit, otherId)] },
          response: { ...prepared.response, includedProductRefs: [includedRef] },
        });
      };
      const withRevision = {};
      Reflect.set(withRevision, 'revision', undefined);
      yield* Effect.flip(applyWithMetadata(withRevision, {}));
      expect(yield* readState).toStrictEqual(before);
      yield* Effect.flip(applyWithMetadata([[undefined]], [[null]]));
      expect(yield* readState).toStrictEqual(before);
      const applied = yield* applyWithMetadata([[undefined]], [[undefined]]);
      expect(applied.invalidationRevision).toBe('1');
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('refuses non-plain, cyclic and accessor evidence before invoking Core', () =>
    Effect.gen(function* refusedEvidence() {
      const { command, prepared, readState, stores, unit } = yield* coveredChangeSetup();
      const before = yield* readState;
      const cycle = {};
      Reflect.set(cycle, 'self', cycle);
      let accessed = false;
      const accessor = {
        get revision() {
          accessed = true;
          return '1';
        },
      };
      let invoked = false;
      const store: Pick<typeof stores.catchUpStore, 'applyCoveredChange'> = {
        applyCoveredChange: (candidate, worker) => {
          invoked = true;
          return stores.catchUpStore.applyCoveredChange(candidate, worker);
        },
      };
      yield* Effect.forEach([DateTime.makeUnsafe(0), cycle, accessor], (metadata) =>
        Effect.gen(function* refuseMetadata() {
          const ref = { ...productRef(unit, productId), metadata };
          const refusal = yield* Effect.flip(
            applyDiscoveryCoveredChange(store, command, context, {
              ...prepared,
              request: { ...prepared.request, productRefs: [ref, productRef(unit, otherId)] },
              response: { ...prepared.response, includedProductRefs: [ref] },
            }),
          );
          expect(refusal.reason).toEqual(expect.any(String));
        }),
      );
      expect(accessed).toBe(false);
      expect(invoked).toBe(false);
      expect(yield* readState).toStrictEqual(before);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('copies caller-owned seal validity instants at admission', () =>
    Effect.gen(function* sealSnapshot() {
      const { barrier, command, prepared, stores } = yield* coveredChangeSetup();
      const { seal } = prepared.response;
      const validFrom = DateTime.makeUnsafe(seal.validFrom.epochMilliseconds);
      const validUntil = DateTime.makeUnsafe(seal.validUntil.epochMilliseconds);
      barrier.current = Effect.sync(() => {
        expect(Reflect.set(validFrom, 'epochMilliseconds', seal.validUntil.epochMilliseconds)).toBe(true);
        expect(Reflect.set(validUntil, 'epochMilliseconds', seal.validFrom.epochMilliseconds)).toBe(true);
      });
      const applied = yield* applyDiscoveryCoveredChange(stores.catchUpStore, command, context, {
        ...prepared,
        response: { ...prepared.response, seal: { ...seal, validFrom, validUntil } },
      });
      expect(applied.invalidationRevision).toBe('1');
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('snapshots each array member at its own index whatever the key enumeration order', () =>
    Effect.gen(function* indexedSnapshot() {
      const { command, prepared, stores } = yield* coveredChangeSetup();
      // A dense array that still holds [upsert, delete] but enumerates index 1 before index 0.
      const mutations = new Proxy(command.mutations, {
        ownKeys: (target) => Reflect.ownKeys(target).toReversed(),
      });
      expect(Reflect.ownKeys(mutations).slice(0, 2)).toStrictEqual(['length', '1']);
      const applied = yield* applyDiscoveryCoveredChange(
        stores.catchUpStore,
        { ...command, mutations },
        context,
        prepared,
      );
      expect(applied.invalidationRevision).toBe('1');
      expect(yield* applyDiscoveryCoveredChange(stores.catchUpStore, command, context, prepared)).toStrictEqual(
        applied,
      );
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('activates an actual two-key interval through the registered covered activation', () =>
    Effect.gen(function* coveredInterval() {
      const { coverage, pageBasis, readRun, registration, run, seal } = yield* fixture();
      const unit = yield* discoveryProjectionUnit({ laneId, tenantId });
      const firstRef = productRef(unit, productId);
      const secondRef = productRef(unit, otherId);
      const first = patch(run, {
        fromBasis: pageBasis,
        inventoryEpoch: '1',
        patchId: decodeBuildId(productId),
        previousSeal: seal,
        productRefs: [firstRef],
        setId: decodeSetId(otherId),
      });
      const last = patch(run, {
        fromBasis: first.toBasis,
        inventoryEpoch: '2',
        patchId: decodeBuildId(laneId),
        previousSeal: first.response.seal,
        productRefs: [secondRef],
        setId: decodeSetId(laneId),
      });
      expect(last.request.buildVersion).toBeGreaterThan(first.request.buildVersion);
      const recorded: RecordedRun = { current: run };
      const registered = registration({
        ...terminalOwnerReads(run, last),
        readRun: (identity, worker) => Effect.suspend(() => readRun(recorded.current)(identity, worker)),
      });
      const stores = yield* inMemoryStores([registered]);
      const invalidate = (changeKey: typeof firstKey) =>
        stores.projectionStore.invalidate({ ...unit, changeKey }, context);
      yield* Effect.forEach(
        ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10'].map((ordinal) => key(`catalog:prior-${ordinal}`)),
        invalidate,
        { discard: true },
      );
      const base = yield* stores.projectionStore.rebuildGeneration(
        {
          ...unit,
          expectedActiveRevision: '0',
          expectedInvalidationRevision: '10',
          generationKey,
          kind: 'begin',
          rebuildVersion: '1',
        },
        context,
      );
      const ledger = yield* Effect.forEach([firstKey, secondKey], invalidate);
      expect(ledger.map(({ invalidationRevision }) => invalidationRevision)).toStrictEqual(['11', '12']);
      const patchStaging = (changeKey: typeof firstKey, ref: ProductRef) =>
        Schema.decodeUnknownEffect(CoreSearchStagingPatchSchema)({
          ...unit,
          changeKey,
          deletes: [],
          documents: [lampDocument(ref)],
          generationKey,
          kind: 'patch',
        }).pipe(Effect.flatMap((command) => stores.catchUpStore.patchStaging(command, context)));
      yield* patchStaging(firstKey, firstRef);
      const patched = yield* patchStaging(secondKey, secondRef);
      expect(patched.nextPage).toBe(base.nextPage);
      const covered = {
        expectedActiveRevision: base.activeRevision,
        expectedInvalidationRevision: '10',
        interval: [
          { ...first, changeKey: firstKey, revision: '11' },
          { ...last, changeKey: secondKey, revision: '12' },
        ],
        patchedProgress: patched,
      };
      recorded.current = { ...run, covered, stage: { ...run.stage, progress: base } };
      const proof = yield* encodeDiscoveryCoveredLaneCoverage({
        ...coverage,
        _tag: 'commerce_search_discovery_covered_lane_v1',
        catalogReceipt: { ...run.catalogTraversal, position: { _tag: 'SUFFIX_EXHAUSTED' } },
        coveredChangeKeys: [firstKey, secondKey],
        coveredInvalidationRevision: '12',
        digest: patched.digest,
        documentCount: patched.documentCount,
        expectedActiveRevision: covered.expectedActiveRevision,
        expectedInvalidationRevision: covered.expectedInvalidationRevision,
        seal: last.response.seal,
        toBasis: last.toBasis,
      });
      const activation = yield* Schema.decodeUnknownEffect(CoreSearchCoveredActivationSchema)({
        ...unit,
        coverage: proof,
        coveredChangeKeys: [firstKey, secondKey],
        coveredInvalidationRevision: proof.coveredInvalidationRevision,
        expectedActiveRevision: proof.expectedActiveRevision,
        expectedDigest: patched.digest,
        expectedDocumentCount: patched.documentCount,
        expectedInvalidationRevision: proof.expectedInvalidationRevision,
        generationKey,
        kind: 'activate',
      });
      // What Core hands the registered validator for this activation.
      const candidate = { ...activation, documentCount: patched.documentCount, rebuildVersion: '1' };
      const swappedKey = key('catalog:unrelated');
      const cases = [
        { ...candidate, coverage: { ...proof, expectedInvalidationRevision: '9' }, expectedInvalidationRevision: '9' },
        { ...candidate, coverage: { ...proof, expectedActiveRevision: '1' }, expectedActiveRevision: '1' },
        { ...candidate, coverage: { ...proof, coveredInvalidationRevision: '13' }, coveredInvalidationRevision: '13' },
        {
          ...candidate,
          coverage: { ...proof, coveredChangeKeys: [firstKey, swappedKey] },
          coveredChangeKeys: [firstKey, swappedKey],
        },
        {
          ...candidate,
          coverage: { ...proof, coveredChangeKeys: [firstKey, firstKey] },
          coveredChangeKeys: [firstKey, firstKey],
        },
        { ...candidate, coverage: { ...proof, seal: coverage.seal, toBasis: pageBasis } },
        {
          ...candidate,
          coverage: { ...proof, digest: base.digest, documentCount: base.documentCount },
          documentCount: base.documentCount,
          expectedDigest: base.digest,
          expectedDocumentCount: base.documentCount,
        },
        { ...candidate, coverage: { ...proof, extra: true } },
      ];
      yield* Effect.forEach([...cases], (item) =>
        Effect.gen(function* refuseInterval() {
          expect((yield* Effect.flip(registered.validateCoverage(item, context))).code).toBe(
            'core_search_projection_invalid',
          );
        }),
      );
      const promoted = yield* stores.catchUpStore.activateCovered(activation, context);
      expect(promoted.status).toBe('active');
      const state = yield* stores.projectionStore.readGenerationForWorker(unit, context);
      expect([state.activeGenerationKey, state.coveredInvalidationRevision]).toStrictEqual([generationKey, '12']);
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('keeps the acknowledged base manifest when no changes are covered', () =>
    Effect.gen(function* emptyInterval() {
      const { coverage, input, pageBasis, readRun, registration, run, seal } = yield* fixture();
      const covered = {
        expectedActiveRevision: input.expectedActiveRevision,
        expectedInvalidationRevision: input.expectedInvalidationRevision,
        interval: [],
        patchedProgress: run.stage.progress,
      };
      const proof = yield* encodeDiscoveryCoveredLaneCoverage({
        ...coverage,
        _tag: 'commerce_search_discovery_covered_lane_v1',
        catalogReceipt: { ...run.catalogTraversal, position: { _tag: 'SUFFIX_EXHAUSTED' } },
        coveredChangeKeys: [],
        expectedActiveRevision: covered.expectedActiveRevision,
        expectedInvalidationRevision: covered.expectedInvalidationRevision,
        seal,
        toBasis: pageBasis,
      });
      const candidate = { ...input, coverage: proof, coveredChangeKeys: [], coveredInvalidationRevision: '0' };
      yield* registration({ readRun: readRun({ ...run, covered }) }).validateCoverage(candidate, context);
      yield* Effect.forEach(
        [
          { digest: 'a'.repeat(64), documentCount: 0 },
          { digest, documentCount: 2 },
        ],
        (manifest) =>
          Effect.gen(function* rejectUnpatchedManifest() {
            const validate = registration({
              readRun: readRun({
                ...run,
                covered: { ...covered, patchedProgress: { ...covered.patchedProgress, ...manifest } },
              }),
            }).validateCoverage;
            yield* Effect.flip(
              validate(
                {
                  ...candidate,
                  coverage: { ...proof, ...manifest },
                  documentCount: manifest.documentCount,
                  expectedDigest: manifest.digest,
                  expectedDocumentCount: manifest.documentCount,
                },
                context,
              ),
            );
          }),
      );
    }).pipe(withStandInDatabaseClock),
  );

  it.effect('decodes revisions only within the PostgreSQL bigint range', () =>
    Effect.gen(function* revisionRange() {
      const decode = Schema.decodeUnknownEffect(DiscoveryRevisionSchema);
      const maximum = '9223372036854775807';
      expect(yield* decode(maximum)).toBe(maximum);
      yield* Effect.flip(decode('9223372036854775808'));
    }),
  );

  it.effect('shares the Core version ceiling and requires a single valid allocator row', () =>
    Effect.gen(function* allocateVersion() {
      const maximum = '9223372036854775807';
      const isVersion = Schema.is(DiscoveryProjectionVersionSchema);
      expect(isVersion(maximum)).toBe(true);
      expect(isVersion('9223372036854775808')).toBe(false);
      expect(isVersion('0')).toBe(false);
      expect(yield* allocate([{ version: maximum }])).toBe(maximum);
      yield* Effect.forEach([[], [{ version: '1' }, { version: '2' }], [{ version: '0' }]], (rows) =>
        Effect.gen(function* rejectRows() {
          const error = yield* Effect.flip(allocate(rows));
          expect(error.reason).toBe(allocatorError);
        }),
      );
    }),
  );

  it.effect('folds contiguous pages on one basis and rejects gaps or basis changes', () =>
    Effect.gen(function* foldPages() {
      const first = yield* advanceDiscoveryCatalogTraversal(undefined, {
        basis,
        interval: { _tag: 'ROOT', throughProductId: productId },
        position: { _tag: 'MORE', cursor: { afterProductId: productId, basis } },
      });
      const last = { ...terminal, interval: { _tag: 'AFTER', afterProductId: productId } } as const;
      const receipt = yield* advanceDiscoveryCatalogTraversal(first, last);
      expect(receipt.pageCount).toBe(2);
      expect(yield* Effect.flip(advanceDiscoveryCatalogTraversal(undefined, last))).toBeDefined();
      expect(
        yield* Effect.flip(advanceDiscoveryCatalogTraversal(first, { ...last, basis: { ...basis, sourceEpoch: '1' } })),
      ).toBeDefined();
      expect(
        yield* Effect.flip(
          advanceDiscoveryCatalogTraversal(first, {
            ...last,
            interval: { ...last.interval, afterProductId: generationKey },
          }),
        ),
      ).toBeDefined();
    }),
  );
});
