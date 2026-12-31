import {
  GuestCoverageBuildIdSchema,
  GuestCoverageBuildResponseSchema,
  GuestCoverageSliceSchema,
} from '@app/assortment-contracts/guest-discovery-coverage';
import { CounterpartyCoverageSliceSchema } from '@app/assortment-contracts/counterparty-discovery-coverage';
import type { CounterpartyCoverageBuildRequest } from '@app/assortment-contracts/counterparty-discovery-coverage';
import { catalogSearchBasisStamp } from '@app/catalog-selection-contracts/catalog-search-basis';
import { CatalogSearchCandidateSchema } from '@app/catalog-selection-contracts/catalog-search-facts';
import { catalogSearchDocumentDigestInput } from '@app/catalog-selection-contracts/catalog-search-source-contract';
import { CatalogSearchSourceResponseSchema } from '@app/catalog-selection-contracts/catalog-search-source';
import {
  CORE_SEARCH_EMPTY_GENERATION_DIGEST,
  CoreSearchGenerationCommandSchema,
  CoreSearchProjectionInvalid,
  CoreSearchProjectionStore,
  CoreSearchProjectionUnavailable,
  ScopedRoutineInvocationError,
  TrustedPrincipalContextSchema,
  makeInMemoryCoreSearchProjectionStore,
} from '@app/core-runtime';
import { sha256Bytes } from '@app/core-runtime/crypto/sha256';
import { LexicalScopeSchema } from '@app/core-runtime/search/lexical/contracts';
import {
  CoreSearchStructuredProfileSchema,
  coreSearchStableJson,
  coreSearchStructuredProfileFingerprint,
} from '@app/core-runtime/search/structured/contracts';
import { makeInMemoryCoreSearchCatchUp } from '@app/core-runtime/testing/search-catch-up-in-memory';
import { attestOutboxWorkerHandlerContext } from '@app/core-runtime/testing/outbox';
import { DateTime, Effect, Option, Predicate, Ref, Result, Schema } from 'effect';
import { Hex } from 'effect/encoding';
import { TestClock } from 'effect/testing';
import { expect, it } from 'effect-rstest';

import type { DiscoveryCatchUpPorts, DiscoveryStagingCatchUp } from '../../src/projection/run/catch-up.ts';
import { applyCoveredDiscoveryChange } from '../../src/projection/run/covered-change.ts';
import type { DiscoveryServingChangePorts } from '../../src/projection/run/covered-change.ts';
import { readDiscoveryCheckpoint } from '../../src/projection/run/checkpoint.ts';
import type { DiscoveryPageReceipt } from '../../src/projection/run/checkpoint.ts';
import { resumeDiscoveryRun } from '../../src/projection/run/rebuild.ts';
import type { ClaimedDiscoveryRun, DiscoveryRebuildPorts } from '../../src/projection/run/rebuild.ts';
import {
  discoveryProjectionRegistration,
  discoveryProjectionUnit,
  discoveryProjectionWorker,
} from '../../src/projection/run/registration.ts';
import type { DiscoveryActivationRunEvidence } from '../../src/projection/run/registration.ts';
import { audienceCoverage } from '../../src/projection/slice/coverage.ts';
import type { DiscoveryCoverageSlice } from '../../src/projection/slice/coverage.ts';
import { withStandInDatabaseClock } from '../support/trusted-clock.ts';

const tenantId = 'ab111111-1111-4111-8111-111111111111';
const ref = <const Kind extends string>(kind: Kind, digit: string) => ({
  moduleId: 'commerce.catalog' as const,
  resourceId: `${digit.repeat(8)}-${digit.repeat(4)}-4${digit.repeat(3)}-8${digit.repeat(3)}-${digit.repeat(12)}`,
  resourceType: `commerce.catalog.${kind}` as const,
  tenantId,
});
const productRef = ref('product', '2');
const variantRef = ref('variant', '3');
const definitionRef = ref('attribute-definition', '7');
const historicalAndCurrentSku = {
  comparisonKey: 'AB-0012',
  sourceRevision: 4,
  target: { kind: 'VARIANT', variantRef },
  uses: ['LOOKUP'],
};
const member = {
  axes: [
    {
      definitionRef,
      definitionRevision: 1,
      values: [
        { uses: ['FACET'], value: { kind: 'TEXT', language: { kind: 'NONLINGUISTIC' }, text: 'red' } },
        { uses: ['MATCH'], value: { kind: 'TEXT', language: { kind: 'NONLINGUISTIC' }, text: 'blue' } },
      ],
    },
  ],
  codes: [
    { ...historicalAndCurrentSku, _tag: 'CURRENT_SKU' },
    { ...historicalAndCurrentSku, _tag: 'HISTORICAL_SKU', comparisonKey: 'OLD-0012' },
  ],
  effectiveValues: [],
  identityUses: ['DISPLAY'],
  lifecycle: 'ACTIVE',
  packages: [],
  productRef,
  revision: 1,
  variantRef,
};
const family = { digest: 'a'.repeat(64), state: 'PRESENT' };
const empty = { ...family, state: 'ESTABLISHED_EMPTY' };
const candidate = {
  _tag: 'CANDIDATE',
  brand: { kind: 'UNKNOWN' },
  categories: { ancestors: [], direct: [] },
  docDigest: 'b'.repeat(64),
  lifecycle: 'ACTIVE',
  locale: 'cs-CZ',
  productRef,
  productValues: [],
  title: { locale: 'cs-CZ', revision: 1, text: 'Nářadí', uses: ['DISPLAY', 'MATCH'] },
  validUntil: { kind: 'UNBOUNDED' },
  variants: [member],
  vector: {
    attributes: family,
    brand: empty,
    classification: empty,
    codes: family,
    localized: { revision: 1, state: 'PRESENT' },
    measurementUnits: empty,
    members: family,
    packages: empty,
    product: 1,
    publicFields: family,
  },
};
const makeProfile = (keys: readonly string[], language = 'cs') =>
  Schema.decodeUnknownSync(CoreSearchStructuredProfileSchema, { onExcessProperty: 'error' })({
    analyzer: { kind: 'none' },
    exactTitle: true,
    formatVersion: 2,
    language,
    metrics: ['price'],
    roles: keys.map((key) => ({ key, typo: false, weightClass: 'A' })),
  });
const storefrontId = 'storefront-a';
const lexicalScope = Schema.decodeUnknownSync(LexicalScopeSchema, { onExcessProperty: 'error' })({
  actualLanguage: 'cs',
  consumer: 'commerce-search',
  storefrontId,
  tenantId,
});
const profile = makeProfile(['t', 'v']);
const bindingFor = (selectedProfile = profile, scope = lexicalScope) => ({
  fingerprint: coreSearchStructuredProfileFingerprint(selectedProfile),
  lexicalScope: scope,
  profile: selectedProfile,
  slicePin: coreSearchStableJson(scope),
});
const previousKey = ref('product', '5').resourceId;
const generationKey = ref('product', '4').resourceId;
const laneId = ref('product', '6').resourceId;
const runId = ref('product', '8').resourceId;
const seller = ref('product', '9').resourceId;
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
const basis = {
  incarnation: laneId,
  inventoryEpoch: '1',
  locale: candidate.locale,
  schemaVersion: '1',
  sourceEpoch: '1',
  tenantId,
} as const;
const parse = { onExcessProperty: 'error' } as const;
const decodeCatalog = Schema.decodeUnknownSync(CatalogSearchSourceResponseSchema, parse);
const decodeOwner = Schema.decodeUnknownSync(GuestCoverageBuildResponseSchema, parse);
const terminal = { _tag: 'SUFFIX_EXHAUSTED' } as const;
const pageTag = 'PAGE';
const root = 'ROOT';
const stage = 'stage';
const active = 'ACTIVATED';
const crash = new CoreSearchProjectionUnavailable({
  code: 'core_search_projection_unavailable',
  reason: 'Injected stage failure',
});
const beginStep = 'BEGIN';
const sealStep = 'SEAL';
const statusStep = 'STATUS';
const rejected = 'REJECTED';
const abandoned = 'ABANDONED';
const running = 'RUNNING';
const promote = 'activate';
const beginCommand = 'begin';
const seal = {
  catalogBasis: catalogSearchBasisStamp(basis),
  classificationBasis: 'classification-1',
  digest: `v1-${'a'.repeat(64)}`,
  policyEpoch: 'policy-1',
  setId: runId,
  sliceBasisKey: 'slice-1',
  validFrom: '1970-01-01T00:00:00.000Z',
  validUntil: '2099-01-01T00:00:00.000Z',
};
const basisB2 = { ...basis, sourceEpoch: '2' };
const otherProduct = ref('product', '1');
const untitled = {
  _tag: 'NOT_CANDIDATE',
  lifecycle: candidate.lifecycle,
  productRef: otherProduct,
  reason: 'TITLE_ABSENT',
  vector: { localized: candidate.vector.localized, product: candidate.vector.product },
};
const oversize = { _tag: 'OVERSIZE', productRef: otherProduct };
const freshGeneration = ref('product', 'a').resourceId;
const freshRun = ref('product', 'b').resourceId;
const newClaim = (run: ClaimedDiscoveryRun) => ({
  ...run,
  generationKey: freshGeneration,
  rebuildVersion: '3',
  runId: freshRun,
});
const InventorySchema = Schema.Literals(['empty', 'hidden', 'paged', 'positive', 'restart', 'untitled', 'oversize']);
type Inventory = typeof InventorySchema.Type;
const mixedRows = { oversize: [oversize, candidate], untitled: [untitled, candidate] };
const isProjectionInvalid = Schema.is(CoreSearchProjectionInvalid);
const isProjectionUnavailable = Schema.is(CoreSearchProjectionUnavailable);
type LaneSeal = Parameters<DiscoveryRebuildPorts['state']['sealLane']>[0];
interface LaneEntry {
  readonly revision: string;
  readonly seal: LaneSeal;
}
interface LaneRow {
  readonly history: readonly LaneEntry[];
  readonly laneId: string;
  /** The runner holding the live lane lease; only it may compare-and-set the seal. */
  readonly lease: string;
  readonly revision: bigint;
}
/** The publication a lane row carries; the lease holder is not part of it. */
const publicationOf = ({ releaseDeadline, runnerId: _leaseHolder, ...publication }: LaneSeal) =>
  coreSearchStableJson({
    ...publication,
    releaseDeadline: releaseDeadline === null ? null : DateTime.formatIso(releaseDeadline),
  });
/** A committed serving receipt names the exact publication it wrote and the predecessor/successor it moved. */
interface ServingReceipt {
  readonly predecessor: string;
  readonly publication: string;
  readonly successor: string;
}
const isAuthenticatedReseal = (receipts: readonly ServingReceipt[], { revision, seal: reseal }: LaneEntry) =>
  receipts.some(
    (receipt) =>
      receipt.successor === revision &&
      receipt.predecessor === reseal.expectedSealRevision &&
      receipt.publication === publicationOf(reseal),
  );
/** The last reseal since the claim when every one of them is authenticated; null for an unproved lineage. */
const provedPredecessor = (row: LaneRow, receipts: readonly ServingReceipt[], claimed: string) => {
  const reseals = row.history.filter(({ revision }) => BigInt(revision) > BigInt(claimed));
  return reseals.every((entry) => isAuthenticatedReseal(receipts, entry))
    ? (reseals.at(-1)?.revision ?? claimed)
    : null;
};

const setup = Effect.fnUntraced(function* setup(initialMode: Inventory) {
  const inventory = yield* Ref.make(initialMode);
  const catalogBasis = yield* Ref.make<typeof basis | typeof basisB2>(basis);
  const ownerStatus = yield* Ref.make<'CURRENT' | 'STALE' | 'UNVERIFIABLE' | 'offline'>('CURRENT');
  const ownerSeal = yield* Ref.make(seal);
  const readStatus = (request: { readonly seal: { readonly digest: string; readonly setId: string } }) =>
    Effect.gen(function* read() {
      const attested = yield* Ref.get(ownerSeal);
      expect(request.seal).toEqual({ digest: attested.digest, setId: attested.setId });
      const outcome = yield* Ref.get(ownerStatus);
      if (outcome === 'offline') {
        return yield* crash;
      }
      return decodeOwner(
        outcome === 'CURRENT' ? { outcome, seal: attested, step: statusStep } : { outcome, step: statusStep },
      );
    });
  const evidence = yield* Ref.make(Option.none<DiscoveryActivationRunEvidence>());
  const registration = discoveryProjectionRegistration(
    { lexicalScope: () => lexicalScope, profile: () => profile },
    {
      readBuildStatus: (_scope, request) => readStatus(request),
      readCatalogBasis: () => Ref.get(catalogBasis).pipe(Effect.map(Option.some)),
      readLaneSlice: (unit, worker) =>
        Effect.succeed(
          unit.projection.sliceKey === laneId && worker === context
            ? Option.some({ laneId, sliceId: laneId, state: 'ACTIVE' })
            : Option.none(),
        ),
      readRun: () => Ref.get(evidence),
    },
  );
  const registrations = [registration];
  const { catchUpStore, projectionStore, structuredStore } = yield* makeInMemoryCoreSearchCatchUp(registrations).pipe(
    Effect.provideService(CoreSearchProjectionStore, makeInMemoryCoreSearchProjectionStore(registrations)),
  );
  const run = {
    analyzerIdentity: 'none',
    attributeRoleBindings: {},
    context,
    document: {
      binding: bindingFor(),
      facetOptions: { attributes: [], axes: [], brand: true, categories: true, variantAxes: true },
      lexicalAttributeRefs: [],
    },
    generationKey,
    laneId,
    rebuildVersion: '2',
    runId,
    runnerId: 'runner',
    sealRevision: '0',
    sellingLegalEntityId: seller,
    shouldDefer: Effect.succeed(false),
    slice: yield* Schema.decodeUnknownEffect(
      GuestCoverageSliceSchema,
      parse,
    )({ channel: 'B2C', languageTag: basis.locale, marketId: 'market-eu', storefrontAppId: storefrontId }),
  } satisfies ClaimedDiscoveryRun;
  const unit = yield* discoveryProjectionUnit({ laneId, tenantId });
  const bases = yield* Ref.make(new Map<string, DiscoveryActivationRunEvidence>());
  type Publication = Parameters<DiscoveryRebuildPorts['pinPublication']>[1];
  const publicationPins = yield* Ref.make(new Map<string, Publication>());
  const pages = yield* Ref.make<readonly DiscoveryPageReceipt[]>([]);
  const offered = yield* Ref.make<readonly string[]>([]);
  const publications = yield* Ref.make(0);
  const lane = yield* Ref.make<LaneRow>({ history: [], laneId, lease: run.runnerId, revision: 0n });
  /** Hand the live lane lease to another runner, as a new claim of the lane does. */
  const claimLease = (holder: string) => Ref.update(lane, (row) => ({ ...row, lease: holder }));
  /** One lease-scoped lane row: a compare-and-set by the live lease holder at the exact predecessor seal revision. */
  const sealLane = (input: LaneSeal) =>
    Ref.modify(lane, (row): readonly [readonly { readonly applied: true }[], LaneRow] => {
      if (
        input.laneId !== row.laneId ||
        input.runnerId !== row.lease ||
        row.revision.toString() !== input.expectedSealRevision
      ) {
        return [[], row];
      }
      const revision = row.revision + 1n;
      return [
        [{ applied: true }],
        { ...row, history: [...row.history, { revision: revision.toString(), seal: input }], revision },
      ];
    }).pipe(Effect.tap((rows) => (rows.length === 1 ? Ref.update(publications, (n) => n + 1) : Effect.void)));
  type StagedSuccessor = Parameters<DiscoveryRebuildPorts['state']['stageLaneSuccessor']>[0];
  const successors = yield* Ref.make<readonly StagedSuccessor[]>([]);
  /** The staged successor of the lane, behind the same lease and seal-revision fence as the seal. */
  const stageLaneSuccessor = (input: StagedSuccessor) =>
    Ref.get(lane).pipe(
      Effect.flatMap((row) =>
        input.laneId !== row.laneId ||
        input.runnerId !== row.lease ||
        row.revision.toString() !== input.expectedSealRevision
          ? Effect.succeed([])
          : Ref.update(successors, (staged) => [...staged, input]).pipe(Effect.as([{ applied: true } as const])),
      ),
    );
  /** Exactly this publication at the successor of its predecessor; any other row state is not success. */
  const isLaneSealed = (input: LaneSeal) =>
    Ref.get(lane).pipe(
      Effect.map((row) => {
        const last = row.history.at(-1);
        return (
          last !== undefined &&
          row.revision === BigInt(input.expectedSealRevision) + 1n &&
          publicationOf(last.seal) === publicationOf(input)
        );
      }),
    );
  const promotions = yield* Ref.make<readonly { readonly digest: string; readonly documentCount: number }[]>([]);
  const commands = yield* Ref.make<readonly string[]>([]);
  const lostReply = yield* Ref.make<typeof promote | typeof beginCommand | null>(null);
  const attempts = yield* Ref.make(0);
  const seals = yield* Ref.make(0);
  const fault = yield* Ref.make<'after' | 'before' | 'none'>('none');
  const injectStageFault = (
    write: ReturnType<typeof projectionStore.rebuildGeneration>,
    when: 'after' | 'before' | 'none',
  ) => {
    if (when === 'before') {
      return Effect.fail(crash);
    }
    return when === 'after' ? write.pipe(Effect.andThen(Effect.fail(crash))) : write;
  };
  const handleCoreWrite = (
    kind: typeof CoreSearchGenerationCommandSchema.Type.kind,
    write: ReturnType<typeof projectionStore.rebuildGeneration>,
  ) => {
    const execute =
      kind === stage
        ? Ref.update(attempts, (n) => n + 1).pipe(
            Effect.andThen(Ref.get(fault)),
            Effect.flatMap((when) => injectStageFault(write, when)),
          )
        : write.pipe(
            Effect.tap((progress) =>
              kind === promote ? Ref.update(promotions, (rows) => [...rows, progress]) : Effect.void,
            ),
            Effect.tap(() =>
              Ref.get(lostReply).pipe(
                Effect.flatMap((lost) =>
                  lost === kind ? Ref.set(lostReply, null).pipe(Effect.andThen(Effect.fail(crash))) : Effect.void,
                ),
              ),
            ),
          );
    return Ref.update(commands, (rows) => [...rows, kind]).pipe(Effect.andThen(execute));
  };
  const ports: DiscoveryRebuildPorts = {
    core: {
      readGenerationForWorker: projectionStore.readGenerationForWorker,
      rebuildGeneration: (input, worker) =>
        Schema.decodeUnknownEffect(CoreSearchGenerationCommandSchema)(input).pipe(
          Effect.mapError(() => crash),
          Effect.flatMap((command) => handleCoreWrite(command.kind, projectionStore.rebuildGeneration(input, worker))),
        ),
    },
    isLaneSealed,
    owners: {
      catalog: (request) =>
        Effect.all([Ref.get(inventory), Ref.get(catalogBasis)]).pipe(
          Effect.map(([mode, currentBasis]) => {
            expect('limit' in request && request.limit).toBe(30);
            if (mode === 'restart' && 'afterProductId' in request) {
              return decodeCatalog({ _tag: 'RESTART', currentBasis });
            }
            if ('afterProductId' in request) {
              return decodeCatalog({
                _tag: pageTag,
                basis: currentBasis,
                interval: { _tag: 'AFTER', afterProductId: productRef.resourceId },
                position: terminal,
                rows: [],
              });
            }
            if (mode === 'empty') {
              return decodeCatalog({
                _tag: pageTag,
                basis: currentBasis,
                interval: { _tag: root },
                position: terminal,
                rows: [],
              });
            }
            const position =
              mode === 'positive' || mode === 'untitled' || mode === 'oversize'
                ? terminal
                : { _tag: 'MORE', cursor: { afterProductId: productRef.resourceId, basis: currentBasis } };
            return decodeCatalog({
              _tag: pageTag,
              basis: currentBasis,
              interval: { _tag: root, throughProductId: productRef.resourceId },
              position,
              rows: mode === 'untitled' || mode === 'oversize' ? mixedRows[mode] : [candidate],
            });
          }),
        ),
      coverage: (request) => {
        if (request.step === beginStep) {
          return Effect.succeed(
            decodeOwner({
              buildId: request.buildId,
              outcome: 'STARTED',
              sliceBasisKey: seal.sliceBasisKey,
              step: request.step,
            }),
          );
        }
        if (request.step === pageTag) {
          return Ref.set(
            offered,
            request.productRefs.map(({ resourceId }) => resourceId),
          ).pipe(
            Effect.andThen(Ref.get(inventory)),
            Effect.map((mode) =>
              decodeOwner({
                buildId: request.buildId,
                includedProductRefs: mode === 'hidden' || mode === 'restart' ? [] : request.productRefs,
                outcome: 'STAGED',
                pageOrdinal: request.pageOrdinal,
                step: pageTag,
              }),
            ),
          );
        }
        if (request.step === sealStep) {
          const attested = { ...seal, catalogBasis: request.catalogBasis, setId: request.buildId };
          return Ref.update(seals, (n) => n + 1).pipe(
            Effect.andThen(Ref.set(ownerSeal, attested)),
            Effect.as(decodeOwner({ outcome: 'SEALED', seal: attested, step: sealStep })),
          );
        }
        return request.step === statusStep ? readStatus(request) : Effect.fail(crash);
      },
    },
    pinBase: (claim, value) => Ref.update(bases, (saved) => new Map(saved).set(claim.runId, value)),
    pinPublication: (claim, value) =>
      Ref.update(publicationPins, (saved) => {
        expect(saved.has(claim.runId)).toBe(false);
        return new Map(saved).set(claim.runId, { ...value, payload: structuredClone(value.payload) });
      }),
    readBase: (claim) => Ref.get(bases).pipe(Effect.map((saved) => Option.fromNullishOr(saved.get(claim.runId)))),
    readCatchUp: () => Effect.succeed(Option.none()),
    readClaimStatus: () => Effect.succeed(running),
    readPages: () => Ref.get(pages),
    readPublication: (claim) =>
      Ref.get(publicationPins).pipe(Effect.map((saved) => Option.fromNullishOr(saved.get(claim.runId)))),
    readReleaseHorizons: () => Effect.succeed([]),
    recordStall: () => Effect.void,
    state: {
      finishRun: () => Effect.succeed([{ applied: true }]),
      recordRunPage: ({ cursorAfter, documentCount, fingerprint, pageIndex }) =>
        Ref.update(pages, (rows) => [...rows, { cursorAfter, documentCount, fingerprint, pageIndex }]).pipe(
          Effect.as([{ applied: true }]),
        ),
      sealLane,
      stageLaneSuccessor,
    },
    withActivationEvidence: (_identity, runEvidence, activate) =>
      Ref.set(evidence, Option.some(runEvidence)).pipe(
        Effect.andThen(activate),
        Effect.ensuring(Ref.set(evidence, Option.none())),
      ),
  };
  const installPrevious = Effect.fnUntraced(function* installPrevious() {
    yield* Ref.set(inventory, 'positive');
    expect(
      yield* resumeDiscoveryRun({ ...run, generationKey: previousKey, rebuildVersion: '1', runId: previousKey }, ports),
    ).toBe(active);
    yield* Effect.all([Ref.set(inventory, initialMode), Ref.set(pages, []), Ref.set(attempts, 0), Ref.set(seals, 0)], {
      concurrency: 1,
    });
    return { ...run, sealRevision: (yield* Ref.get(lane)).revision.toString() };
  });
  const browse = () =>
    structuredStore
      .queryPage(
        {
          binding: 'configuration-1',
          counts: [],
          filters: [],
          include: { matchedMembers: 5, total: true },
          order: { kind: 'name' },
          pageSize: 20,
          profileFingerprint: bindingFor().fingerprint,
          unit,
        },
        {
          ...Schema.decodeUnknownSync(
            TrustedPrincipalContextSchema,
            parse,
          )({
            authBindingId: generationKey,
            authContextRef: 'better-auth-session:discovery-test',
            authMethod: 'session',
            legalEntityId: seller,
            principalId: runId,
            tenantId,
            trustedStorefrontId: storefrontId,
          }),
          correlationId: 'discovery-test',
        },
      )
      .pipe(Effect.map(({ hits }) => hits.map(({ document }) => document.ref.resourceId)));
  return {
    attempts,
    browse,
    casLane: sealLane,
    catalogBasis,
    catchUpStore,
    claimLease,
    commands,
    fault,
    installPrevious,
    inventory,
    lane,
    lostReply,
    offered,
    ownerSeal,
    ownerStatus,
    pages,
    ports,
    projectionStore,
    promotions,
    publications,
    run,
    seals,
    successors,
    unit,
  };
});

it.effect('resumes a positive page without activating when the Core write is omitted', () =>
  Effect.gen(function* verify() {
    const { attempts, fault, installPrevious, pages, ports, projectionStore, seals, unit } = yield* setup('positive');
    const run = yield* installPrevious();
    yield* Ref.set(fault, 'before');
    expect(yield* Effect.flip(resumeDiscoveryRun(run, ports))).toEqual(crash);
    expect(yield* Effect.flip(resumeDiscoveryRun(run, ports))).toEqual(crash);
    expect((yield* projectionStore.readGenerationForWorker(unit, context)).activeGenerationKey).toBe(previousKey);
    expect(yield* Ref.get(seals)).toBe(0);
    yield* Ref.set(fault, 'none');
    expect(yield* resumeDiscoveryRun(run, ports)).toBe(active);
    expect(yield* Ref.get(attempts)).toBe(3);
    expect(yield* Ref.get(pages)).toHaveLength(1);
  }).pipe(withStandInDatabaseClock),
);

it.effect('reconciles an acknowledged positive page after a lost stage reply', () =>
  Effect.gen(function* verify() {
    const { attempts, fault, pages, ports, run } = yield* setup('positive');
    yield* Ref.set(fault, 'after');
    expect(yield* Effect.flip(resumeDiscoveryRun(run, ports))).toEqual(crash);
    expect(yield* resumeDiscoveryRun(run, ports)).toBe(active);
    expect(yield* Ref.get(attempts)).toBe(1);
    expect(yield* Ref.get(pages)).toHaveLength(1);
  }).pipe(withStandInDatabaseClock),
);

it.effect('resumes a pending legacy Guest page without claiming an indexed subset in its stored receipt', () =>
  Effect.gen(function* verify() {
    const { browse, fault, pages, ports, run } = yield* setup('untitled');
    yield* Ref.set(fault, 'before');
    expect(yield* Effect.flip(resumeDiscoveryRun(run, ports))).toEqual(crash);
    const legacy = yield* Ref.updateAndGet(pages, (rows) =>
      rows.map(({ cursorAfter: { indexedResourceIds: _ids, ...cursorAfter }, ...receipt }) => ({
        ...receipt,
        cursorAfter,
      })),
    );
    yield* Ref.set(fault, 'none');
    expect(yield* resumeDiscoveryRun(run, ports)).toBe(active);
    expect(yield* browse()).toEqual([productRef.resourceId]);
    expect(yield* Ref.get(pages)).toEqual(legacy);
  }).pipe(withStandInDatabaseClock),
);

it.effect('does not replay a pending receipt with a different same-count subset of the observed Products', () =>
  Effect.gen(function* verify() {
    const { attempts, fault, pages, ports, run } = yield* setup('untitled');
    yield* Ref.set(fault, 'before');
    expect(yield* Effect.flip(resumeDiscoveryRun(run, ports))).toEqual(crash);
    yield* Ref.update(pages, (rows) =>
      rows.map((receipt) => ({
        ...receipt,
        cursorAfter: { ...receipt.cursorAfter, indexedResourceIds: [otherProduct.resourceId] },
      })),
    );
    yield* Ref.set(fault, 'none');
    expect(yield* resumeDiscoveryRun(run, ports)).toBe(abandoned);
    expect(yield* Ref.get(attempts)).toBe(1);
  }),
);

const verifyEmpty = (mode: 'empty' | 'hidden') =>
  Effect.gen(function* verify() {
    const { attempts, browse, installPrevious, pages, ports, projectionStore, promotions, unit } = yield* setup(mode);
    const run = yield* installPrevious();
    expect(yield* browse()).toEqual([productRef.resourceId]);
    expect(yield* resumeDiscoveryRun(run, ports)).toBe(active);
    expect((yield* projectionStore.readGenerationForWorker(unit, context)).activeGenerationKey).toBe(generationKey);
    expect(yield* browse()).toEqual([]);
    expect((yield* Ref.get(promotions)).at(-1)).toMatchObject({
      digest: CORE_SEARCH_EMPTY_GENERATION_DIGEST,
      documentCount: 0,
    });
    expect(yield* Ref.get(attempts)).toBe(0);
    expect((yield* Ref.get(pages)).map(({ cursorAfter }) => cursorAfter.indexedResourceIds)).toEqual(
      mode === 'hidden' ? [[], []] : [[]],
    );
  });
it.effect('activates empty inventory without Core pages', () => verifyEmpty('empty').pipe(withStandInDatabaseClock));
it.effect('advances past hidden Products without Core pages', () =>
  verifyEmpty('hidden').pipe(withStandInDatabaseClock),
);

it.effect('abandons when Catalog asks for RESTART', () =>
  Effect.gen(function* verify() {
    const { attempts, installPrevious, pages, ports, projectionStore, run, seals, unit } = yield* setup('restart');
    yield* installPrevious();
    expect(yield* resumeDiscoveryRun(run, ports)).toBe(abandoned);
    expect((yield* projectionStore.readGenerationForWorker(unit, context)).activeGenerationKey).toBe(previousKey);
    expect(yield* Ref.get(attempts)).toBe(0);
    expect(yield* Ref.get(pages)).toHaveLength(1);
    expect(yield* Ref.get(seals)).toBe(0);
  }).pipe(withStandInDatabaseClock),
);

it.effect('rejects foreign Catalog restarts without discarding the traversal', () =>
  Effect.gen(function* verify() {
    const { pages, ports, publications, run } = yield* setup('paged');
    const finishes = yield* Ref.make(0);
    const ownerPages = yield* Ref.make(0);
    const foreignTenant = { ...basis, tenantId: otherProduct.resourceId };
    const withRestart = (
      currentBasis: typeof basis | { readonly locale: string },
      after: boolean,
    ): DiscoveryRebuildPorts => ({
      ...ports,
      owners: {
        ...ports.owners,
        catalog: (request) =>
          'afterProductId' in request === after
            ? Effect.succeed(decodeCatalog({ _tag: 'RESTART', currentBasis }))
            : ports.owners.catalog(request),
        coverage: (request) =>
          request.step === pageTag
            ? Ref.update(ownerPages, (n) => n + 1).pipe(Effect.andThen(ports.owners.coverage(request)))
            : ports.owners.coverage(request),
      },
      state: {
        ...ports.state,
        finishRun: (input) => Ref.update(finishes, (n) => n + 1).pipe(Effect.andThen(ports.state.finishRun(input))),
      },
    });
    expect(
      isProjectionUnavailable(yield* Effect.flip(resumeDiscoveryRun(run, withRestart(foreignTenant, false)))),
    ).toBe(true);
    expect(yield* Ref.get(pages)).toEqual([]);
    expect(isProjectionUnavailable(yield* Effect.flip(resumeDiscoveryRun(run, withRestart(foreignTenant, true))))).toBe(
      true,
    );
    const first = yield* Ref.get(pages);
    expect(first).toHaveLength(1);
    const foreignLocale = { ...basis, locale: 'en-US' };
    expect(isProjectionUnavailable(yield* Effect.flip(resumeDiscoveryRun(run, withRestart(foreignLocale, true))))).toBe(
      true,
    );
    expect(yield* Ref.get(pages)).toEqual(first);
    expect(yield* Ref.get(ownerPages)).toBe(1);
    expect(yield* Ref.get(finishes)).toBe(0);
    expect(yield* Ref.get(publications)).toBe(0);
    expect(yield* resumeDiscoveryRun(run, ports)).toBe(active);
    expect(yield* Ref.get(pages)).toHaveLength(2);
  }).pipe(withStandInDatabaseClock),
);

it.effect('keeps the previous generation active until the owner seals the build', () =>
  Effect.gen(function* verify() {
    const { attempts, installPrevious, ports, projectionStore, unit } = yield* setup('positive');
    const run = yield* installPrevious();
    const stalled = {
      ...ports,
      owners: {
        ...ports.owners,
        coverage: (request: Parameters<typeof ports.owners.coverage>[0]) =>
          request.step === sealStep ? Effect.fail(crash) : ports.owners.coverage(request),
      },
    };
    expect(yield* Effect.flip(resumeDiscoveryRun(run, stalled))).toEqual(crash);
    expect((yield* projectionStore.readGenerationForWorker(unit, context)).activeGenerationKey).toBe(previousKey);
    expect(yield* Ref.get(attempts)).toBe(1);
    expect(yield* resumeDiscoveryRun(run, ports)).toBe(active);
  }).pipe(withStandInDatabaseClock),
);

it.effect('an unavailable second Catalog page preserves the serving index until the same rebuild resumes', () =>
  Effect.gen(function* verify() {
    const { browse, installPrevious, pages, ports, projectionStore, seals, unit } = yield* setup('paged');
    const run = yield* installPrevious();
    const outage = new CoreSearchProjectionUnavailable({
      code: 'core_search_projection_unavailable',
      reason: 'Catalog inventory unavailable',
    });
    const offline = yield* Ref.make(true);
    const staged = yield* Ref.make(0);
    const finishes = yield* Ref.make(0);
    const observed: DiscoveryRebuildPorts = {
      ...ports,
      owners: {
        ...ports.owners,
        catalog: (request) =>
          Ref.get(offline).pipe(
            Effect.flatMap((down) =>
              down && 'afterProductId' in request ? Effect.fail(outage) : ports.owners.catalog(request),
            ),
          ),
        coverage: (request) =>
          (request.step === pageTag ? Ref.update(staged, (n) => n + 1) : Effect.void).pipe(
            Effect.andThen(ports.owners.coverage(request)),
          ),
      },
      state: {
        ...ports.state,
        finishRun: (input) => Ref.update(finishes, (n) => n + 1).pipe(Effect.andThen(ports.state.finishRun(input))),
      },
    };
    const resume = resumeDiscoveryRun(run, observed);
    // The typed owner failure is the unfinished run's reason; nothing is sealed, finished or switched live.
    expect(yield* Effect.flip(resume)).toEqual(outage);
    expect(yield* Ref.get(seals)).toBe(0);
    expect(yield* Ref.get(finishes)).toBe(0);
    expect(yield* Ref.get(pages)).toHaveLength(1);
    expect(yield* Ref.get(staged)).toBe(1);
    expect((yield* projectionStore.readGenerationForWorker(unit, context)).activeGenerationKey).toBe(previousKey);
    expect(yield* browse()).toEqual([productRef.resourceId]);
    yield* Ref.set(offline, false);
    // The same run continues after its staged first page instead of starting the traversal again.
    expect(yield* resume).toBe(active);
    expect(yield* Ref.get(staged)).toBe(2);
    expect(yield* Ref.get(pages)).toHaveLength(2);
    expect((yield* projectionStore.readGenerationForWorker(unit, context)).activeGenerationKey).toBe(generationKey);
    expect(yield* browse()).toEqual([productRef.resourceId]);
  }).pipe(withStandInDatabaseClock),
);

const verifyMultipartRebuild = (mode: 'valid' | 'restart' | 'foreign-basis' | 'altered-text') =>
  Effect.gen(function* verify() {
    const { browse, commands, offered, pages, ports, promotions, publications, run } = yield* setup('positive');
    const decoded = yield* Schema.decodeUnknownEffect(CatalogSearchCandidateSchema, parse)(candidate);
    const input = Result.getOrThrow(catalogSearchDocumentDigestInput(decoded));
    const docDigest = Hex.encode(yield* sha256Bytes(globalThis.crypto, new TextEncoder().encode(input), '5 seconds'));
    const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.toCodecJson(CatalogSearchCandidateSchema)));
    const text = yield* encode({ ...decoded, docDigest });
    const titleStart = text.indexOf(candidate.title.text);
    expect(titleStart).toBeGreaterThan(1);
    const split = Math.floor(titleStart / 2);
    const chunks = [text.slice(0, split), text.slice(split, titleStart), text.slice(titleStart)];
    const parts = chunks.map((chunk, part) => ({
      _tag: 'CANDIDATE_PART',
      docDigest,
      part,
      parts: chunks.length,
      productRef,
      text: mode === 'altered-text' && part === 2 ? chunk.replace(candidate.title.text, 'Jiné') : chunk,
    }));
    const requests = yield* Ref.make<readonly Parameters<DiscoveryRebuildPorts['owners']['catalog']>[0][]>([]);
    const multipart: DiscoveryRebuildPorts = {
      ...ports,
      owners: {
        ...ports.owners,
        catalog: (request) =>
          Ref.update(requests, (seen) => [...seen, request]).pipe(
            Effect.map(() => {
              if ('fromPart' in request) {
                if (mode === 'restart' && request.fromPart === 2) {
                  return decodeCatalog({ _tag: 'RESTART', currentBasis: basisB2 });
                }
                return decodeCatalog({
                  _tag: 'PARTS',
                  basis: mode === 'foreign-basis' && request.fromPart === 2 ? basisB2 : basis,
                  parts: [parts[request.fromPart]],
                });
              }
              return decodeCatalog({
                _tag: pageTag,
                basis,
                interval: { _tag: root, throughProductId: productRef.resourceId },
                position: terminal,
                rows: [parts[0]],
              });
            }),
          ),
      },
    };
    const result = resumeDiscoveryRun(run, multipart);
    if (mode === 'valid') {
      expect(yield* result).toBe(active);
      expect(yield* browse()).toEqual([productRef.resourceId]);
      expect(yield* Ref.get(commands)).toEqual([beginCommand, stage, promote]);
    } else {
      if (mode === 'restart') {
        expect(yield* result).toBe(abandoned);
      } else {
        yield* Effect.flip(result);
      }
      expect(yield* Ref.get(commands)).not.toContain(stage);
      expect(yield* Ref.get(pages)).toEqual([]);
      expect(yield* Ref.get(promotions)).toEqual([]);
      expect(yield* Ref.get(publications)).toBe(0);
    }
    expect(yield* Ref.get(offered)).toEqual(mode === 'valid' ? [productRef.resourceId] : []);
    const first = { _tag: root, limit: 30, locale: candidate.locale };
    expect(yield* Ref.get(requests)).toEqual([
      first,
      { _tag: 'PARTS_FROM', basis, fromPart: 1, productRef },
      { _tag: 'PARTS_FROM', basis, fromPart: 2, productRef },
      ...(mode === 'valid' ? [first] : []),
    ]);
  });

it.effect('activates a positive Product after two ordered Catalog continuations', () =>
  verifyMultipartRebuild('valid').pipe(withStandInDatabaseClock),
);
it.effect('abandons the unobserved page if Catalog restarts during a continuation', () =>
  verifyMultipartRebuild('restart'),
);
it.effect('rejects a final continuation from another Catalog basis before staging', () =>
  verifyMultipartRebuild('foreign-basis'),
);
it.effect('rejects altered candidate text despite matching part digests before staging', () =>
  verifyMultipartRebuild('altered-text'),
);

it.effect('covers a positive untitled Product but serves only the positive candidate', () =>
  Effect.gen(function* verify() {
    const { browse, offered, pages, ports, run } = yield* setup('untitled');
    expect(yield* resumeDiscoveryRun(run, ports)).toBe(active);
    expect(yield* Ref.get(offered)).toEqual([otherProduct.resourceId, productRef.resourceId]);
    expect(yield* Ref.get(pages)).toMatchObject([
      {
        cursorAfter: {
          indexedResourceIds: [productRef.resourceId],
          observations: [{ ref: otherProduct }, { ref: productRef }],
        },
        documentCount: 1,
      },
    ]);
    expect(yield* browse()).toEqual([productRef.resourceId]);
  }).pipe(withStandInDatabaseClock),
);

it.effect('does not activate a page with a positive oversize Product', () =>
  Effect.gen(function* verify() {
    const { offered, pages, ports, promotions, publications, run } = yield* setup('oversize');
    expect(isProjectionInvalid(yield* Effect.flip(resumeDiscoveryRun(run, ports)))).toBe(true);
    expect(yield* Ref.get(offered)).toEqual([otherProduct.resourceId, productRef.resourceId]);
    expect(yield* Ref.get(pages)).toEqual([]);
    expect(yield* Ref.get(promotions)).toEqual([]);
    expect(yield* Ref.get(publications)).toBe(0);
  }),
);

it.effect('abandons a terminal B1 receipt after a Catalog edit and starts B2 from ROOT', () =>
  Effect.gen(function* verify() {
    const { catalogBasis, pages, ports, promotions, publications, run } = yield* setup('positive');
    const changed: DiscoveryRebuildPorts = {
      ...ports,
      withActivationEvidence: (identity, evidence, activate) =>
        Ref.set(catalogBasis, basisB2).pipe(Effect.andThen(ports.withActivationEvidence(identity, evidence, activate))),
    };
    expect(yield* resumeDiscoveryRun(run, changed)).toBe(abandoned);
    expect(yield* Ref.get(pages)).toHaveLength(1);
    expect(yield* Ref.get(promotions)).toEqual([]);
    expect(yield* Ref.get(publications)).toBe(0);
    yield* Ref.set(pages, []);
    expect(yield* resumeDiscoveryRun(newClaim(run), ports)).toBe(active);
    expect(yield* Ref.get(pages)).toMatchObject([
      { cursorAfter: { coverage: { basis: basisB2, interval: { _tag: root } } } },
    ]);
  }).pipe(withStandInDatabaseClock),
);

const verifyPublicationBasis = (mode: 'normal' | 'lost' | 'different-generation' | 'different-revisions') =>
  Effect.gen(function* verify() {
    const { commands, lostReply, ports, projectionStore, promotions, publications, run, unit } =
      yield* setup('positive');
    const committedRead = yield* Ref.make(false);
    const sealAttempts = yield* Ref.make(0);
    yield* projectionStore.invalidate({ ...unit, changeKey: 'prior-edit' }, context);
    yield* projectionStore.invalidate({ ...unit, changeKey: 'later-edit' }, context);
    const observed: DiscoveryRebuildPorts = {
      ...ports,
      core: {
        ...ports.core,
        readGenerationForWorker: Effect.fnUntraced(function* read(input, worker) {
          const state = yield* ports.core.readGenerationForWorker(input, worker);
          if (state.activeGenerationKey === generationKey) {
            expect(yield* Ref.get(promotions)).toHaveLength(1);
            yield* Ref.set(committedRead, true);
            if (mode === 'different-generation') {
              return { ...state, activeGenerationKey: previousKey };
            }
          }
          return state;
        }),
      },
      isLaneSealed: (input) =>
        projectionStore.readGenerationForWorker(unit, context).pipe(
          Effect.orDie,
          Effect.map((stored) => {
            expect(input.coreActiveRevision).toBe(stored.activeRevision);
            expect(input.coreInvalidationRevision).toBe(stored.invalidationRevision);
            return input.coreInvalidationRevision === '0';
          }),
        ),
      state: {
        ...ports.state,
        sealLane: (input) =>
          Effect.gen(function* publish() {
            expect(yield* Ref.get(committedRead)).toBe(true);
            const committed = yield* projectionStore.readGenerationForWorker(unit, context).pipe(Effect.orDie);
            expect(committed.activeRevision).not.toBe(committed.invalidationRevision);
            expect(input.coreActiveRevision).toBe(committed.activeRevision);
            expect(input.coreInvalidationRevision).toBe(committed.invalidationRevision);
            const attempts = yield* Ref.get(sealAttempts);
            yield* Ref.set(sealAttempts, attempts + 1);
            return mode === 'different-revisions' ? [] : yield* ports.state.sealLane(input);
          }),
      },
    };
    if (mode === 'lost' || mode === 'different-revisions') {
      yield* Ref.set(lostReply, promote);
      expect(yield* Effect.flip(resumeDiscoveryRun(run, observed))).toEqual(crash);
      expect(yield* Ref.get(committedRead)).toBe(false);
      expect(yield* Ref.get(sealAttempts)).toBe(0);
    }
    const success = mode === 'normal' || mode === 'lost';
    const result = resumeDiscoveryRun(run, observed);
    if (success) {
      expect(yield* result).toBe(active);
    } else {
      expect(yield* Effect.flip(result)).toBeDefined();
    }
    expect(yield* Ref.get(sealAttempts)).toBe(mode === 'different-generation' ? 0 : 1);
    expect(yield* Ref.get(publications)).toBe(success ? 1 : 0);
    expect((yield* Ref.get(commands)).filter((kind) => kind === promote)).toHaveLength(1);
  });

it.effect('publishes the revision pair read after Core commits', () =>
  verifyPublicationBasis('normal').pipe(withStandInDatabaseClock),
);
it.effect('recovers the committed revision pair after losing the activation reply', () =>
  verifyPublicationBasis('lost').pipe(withStandInDatabaseClock),
);
it.effect('rejects a post-activation read of another generation', () => verifyPublicationBasis('different-generation'));
it.effect('does not accept an existing seal with different Core revisions', () =>
  verifyPublicationBasis('different-revisions').pipe(withStandInDatabaseClock),
);

it.effect('stages the exact seal it publishes on the lane before Core activates the generation', () =>
  Effect.gen(function* verify() {
    const { installPrevious, lane, ports, projectionStore, successors, unit } = yield* setup('positive');
    const run = yield* installPrevious();
    const activeAtStaging = yield* Ref.make<readonly string[]>([]);
    const observed: DiscoveryRebuildPorts = {
      ...ports,
      state: {
        ...ports.state,
        stageLaneSuccessor: (input) =>
          projectionStore.readGenerationForWorker(unit, context).pipe(
            Effect.orDie,
            Effect.tap((state) => Ref.update(activeAtStaging, (keys) => [...keys, state.activeGenerationKey])),
            Effect.andThen(ports.state.stageLaneSuccessor(input)),
          ),
      },
    };
    yield* Ref.set(successors, []);
    expect(yield* resumeDiscoveryRun(run, observed)).toBe(active);
    // Staged while the previous generation still served, at the revisions the seal then names.
    expect(yield* Ref.get(activeAtStaging)).toEqual([previousKey]);
    const [staged] = yield* Ref.get(successors);
    const published = (yield* Ref.get(lane)).history.at(-1)?.seal;
    expect(staged).toEqual({ ...published, generationKey: run.generationKey });
  }).pipe(withStandInDatabaseClock),
);

const verifyLostActivation = (change: 'catalog' | 'expiry' | 'none' | 'offline' | 'stale' | 'unverifiable') =>
  Effect.gen(function* verify() {
    const { catalogBasis, commands, lostReply, ownerStatus, ports, promotions, publications, run } =
      yield* setup('positive');
    yield* Ref.set(lostReply, promote);
    expect(yield* Effect.flip(resumeDiscoveryRun(run, ports))).toEqual(crash);
    expect(yield* Ref.get(publications)).toBe(0);
    if (change === 'catalog') {
      yield* Ref.set(catalogBasis, basisB2);
    } else if (change === 'expiry') {
      yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe(seal.validUntil)));
    } else if (change === 'stale') {
      yield* Ref.set(ownerStatus, 'STALE');
    } else if (change === 'offline' || change === 'unverifiable') {
      yield* Ref.set(ownerStatus, change === 'offline' ? change : 'UNVERIFIABLE');
      expect(isProjectionUnavailable(yield* Effect.flip(resumeDiscoveryRun(run, ports)))).toBe(true);
      expect(yield* Ref.get(publications)).toBe(0);
      yield* Ref.set(ownerStatus, 'CURRENT');
    }
    const publish = change === 'none' || change === 'offline' || change === 'unverifiable';
    expect(yield* resumeDiscoveryRun(run, ports)).toBe(publish ? active : abandoned);
    expect(yield* Ref.get(publications)).toBe(publish ? 1 : 0);
    expect(yield* Ref.get(promotions)).toHaveLength(1);
    expect((yield* Ref.get(commands)).filter((kind) => kind === promote)).toHaveLength(1);
  });

it.effect('publishes the seal after a lost promotion reply without promoting twice', () =>
  verifyLostActivation('none').pipe(withStandInDatabaseClock),
);
it.effect('does not publish a recovered promotion after a Catalog edit', () =>
  verifyLostActivation('catalog').pipe(withStandInDatabaseClock),
);
it.effect('does not publish a recovered promotion after an Assortment stale status', () =>
  verifyLostActivation('stale').pipe(withStandInDatabaseClock),
);
it.effect('does not publish a recovered promotion at the exclusive seal end', () =>
  verifyLostActivation('expiry').pipe(withStandInDatabaseClock),
);
it.effect('keeps a recovered promotion resumable when the owner is unavailable', () =>
  verifyLostActivation('offline').pipe(withStandInDatabaseClock),
);
it.effect('keeps a recovered promotion resumable when the seal is unverifiable', () =>
  verifyLostActivation('unverifiable').pipe(withStandInDatabaseClock),
);

it.effect('abandons when a committed Assortment BEGIN is replayed with a different Catalog basis', () =>
  Effect.gen(function* verify() {
    const { catalogBasis, pages, ports, publications, run, seals } = yield* setup('positive');
    const committed = yield* Ref.make<string | null>(null);
    const replay: DiscoveryRebuildPorts = {
      ...ports,
      owners: {
        ...ports.owners,
        coverage: (request) =>
          request.step === beginStep
            ? Ref.get(committed).pipe(
                Effect.flatMap((first) => {
                  if (first === null) {
                    return Ref.set(committed, request.catalogBasis).pipe(Effect.andThen(Effect.fail(crash)));
                  }
                  expect(request.catalogBasis).not.toBe(first);
                  return Effect.succeed(
                    decodeOwner({ outcome: rejected, reason: 'BUILD_INCONSISTENT', step: beginStep }),
                  );
                }),
              )
            : ports.owners.coverage(request),
      },
    };
    expect(yield* Effect.flip(resumeDiscoveryRun(run, replay))).toEqual(crash);
    yield* Ref.set(catalogBasis, basisB2);
    expect(yield* resumeDiscoveryRun(run, replay)).toBe(abandoned);
    expect(yield* Ref.get(pages)).toEqual([]);
    expect(yield* Ref.get(seals)).toBe(0);
    expect(yield* Ref.get(publications)).toBe(0);
  }),
);

const verifyRejectedStep = (
  step: typeof pageTag | typeof sealStep,
  reason: 'PAGE_OUT_OF_ORDER' | 'NO_COMMON_INTERVAL' | 'POLICY_UNAVAILABLE',
) =>
  Effect.gen(function* verify() {
    const { pages, ports, publications, run } = yield* setup('positive');
    const refusing: DiscoveryRebuildPorts = {
      ...ports,
      owners: {
        ...ports.owners,
        coverage: (request) =>
          request.step === step
            ? Effect.succeed(decodeOwner({ outcome: rejected, reason, step }))
            : ports.owners.coverage(request),
      },
    };
    if (reason === 'POLICY_UNAVAILABLE') {
      expect(isProjectionUnavailable(yield* Effect.flip(resumeDiscoveryRun(run, refusing)))).toBe(true);
      expect(yield* Ref.get(publications)).toBe(0);
      expect(yield* resumeDiscoveryRun(run, ports)).toBe(active);
      expect(yield* Ref.get(pages)).toHaveLength(1);
    } else {
      expect(yield* resumeDiscoveryRun(run, refusing)).toBe(abandoned);
      expect(yield* Ref.get(publications)).toBe(0);
      expect(yield* Ref.get(pages)).toHaveLength(step === pageTag ? 0 : 1);
    }
  });

it.effect('abandons on PAGE_OUT_OF_ORDER', () => verifyRejectedStep(pageTag, 'PAGE_OUT_OF_ORDER'));
it.effect('abandons on NO_COMMON_INTERVAL', () => verifyRejectedStep(sealStep, 'NO_COMMON_INTERVAL'));
it.effect('retries a temporary Assortment rejection in the same run', () =>
  verifyRejectedStep(pageTag, 'POLICY_UNAVAILABLE').pipe(withStandInDatabaseClock),
);

const verifyLostBegin = (invalidate: boolean) =>
  Effect.gen(function* verify() {
    const { commands, lostReply, pages, ports, projectionStore, publications, run, unit } = yield* setup('positive');
    yield* Ref.set(lostReply, beginCommand);
    expect(yield* Effect.flip(resumeDiscoveryRun(run, ports))).toEqual(crash);
    expect(yield* Ref.get(pages)).toEqual([]);
    expect((yield* projectionStore.readGenerationForWorker(unit, context)).stage?.generationKey).toBe(generationKey);
    if (invalidate) {
      yield* projectionStore.invalidate({ ...unit, changeKey: 'catalog-edit' }, context);
      expect(yield* resumeDiscoveryRun(run, ports)).toBe(abandoned);
      expect(yield* Ref.get(pages)).toEqual([]);
      expect(yield* Ref.get(publications)).toBe(0);
      expect(yield* Ref.get(commands)).toEqual([beginCommand, beginCommand]);
      expect(yield* resumeDiscoveryRun(newClaim(run), ports)).toBe(active);
    } else {
      expect(yield* resumeDiscoveryRun(run, ports)).toBe(active);
      expect(yield* Ref.get(commands)).toEqual([beginCommand, beginCommand, stage, promote]);
    }
    expect((yield* projectionStore.readGenerationForWorker(unit, context)).activeGenerationKey).toBe(
      invalidate ? freshGeneration : generationKey,
    );
  });

it.effect('replays a compatible Core BEGIN after its reply is lost', () =>
  verifyLostBegin(false).pipe(withStandInDatabaseClock),
);
it.effect('abandons a receiptless Core stage whose original fence changed', () =>
  verifyLostBegin(true).pipe(withStandInDatabaseClock),
);
it.effect('does not open a Core stage with an exhausted delivery budget', () =>
  Effect.gen(function* verify() {
    const { commands, ports, run } = yield* setup('positive');
    expect(yield* resumeDiscoveryRun({ ...run, shouldDefer: Effect.succeed(true) }, ports)).toBe('DEFERRED');
    expect(yield* Ref.get(commands)).toEqual([]);
  }),
);

type CatalogProductRef = typeof productRef;
const newVariantRef = ref('variant', 'c');
/** An eligible candidate first present at B2: it has no row, observation or document in the base. */
const newCandidate = {
  ...candidate,
  productRef: otherProduct,
  variants: [
    {
      ...member,
      codes: member.codes.map((code) => ({ ...code, target: { kind: 'VARIANT', variantRef: newVariantRef } })),
      productRef: otherProduct,
      variantRef: newVariantRef,
    },
  ],
};
const coveredOwners = (
  patchId: string,
  impacted: readonly CatalogProductRef[] = [productRef],
  present: readonly (typeof newCandidate)[] = [],
): DiscoveryServingChangePorts['owners'] => ({
  catalog: (request) => {
    if (Predicate.isTagged(request, 'BY_REFS')) {
      return Effect.succeed(
        decodeCatalog({
          _tag: 'REFS',
          basis: basisB2,
          rows: request.productRefs.map(
            (target) =>
              present.find((row) => row.productRef.resourceId === target.resourceId) ?? {
                _tag: 'NOT_FOUND',
                productRef: target,
              },
          ),
        }),
      );
    }
    if (!Predicate.isTagged(request, 'IMPACT_SINCE')) {
      return Effect.fail(crash);
    }
    const changed = request.basis.sourceEpoch === basis.sourceEpoch;
    return Effect.succeed(
      decodeCatalog({
        _tag: 'IMPACTS',
        afterImpactSeq: request.afterImpactSeq,
        basis: basisB2,
        impacts: changed
          ? impacted.map((target, index) => ({
              _tag: 'PRODUCT',
              impactSeq: String(index + 1),
              productRef: target,
              sourceEpoch: basisB2.sourceEpoch,
            }))
          : [],
        position: { _tag: 'WATERMARK_REACHED' },
        throughImpactSeq: changed ? String(impacted.length) : '0',
      }),
    );
  },
  coverage: (request) =>
    request.step === 'PATCH'
      ? Effect.succeed(
          decodeOwner({
            includedProductRefs: request.productRefs.filter((target) =>
              present.some((row) => row.productRef.resourceId === target.resourceId),
            ),
            outcome: 'SEALED',
            seal: { ...seal, catalogBasis: catalogSearchBasisStamp(basisB2), setId: patchId },
            step: request.step,
          }),
        )
      : Effect.fail(crash),
});

/** Commit one serving change through the shared lane row; impacted refs are in canonical Product-ID order. */
const commitServingChange = Effect.fnUntraced(function* commitServingChange(
  fixture: Effect.Success<ReturnType<typeof setup>>,
  impacted: readonly CatalogProductRef[],
  present: readonly (typeof newCandidate)[],
) {
  const { catalogBasis, catchUpStore, lane, ownerSeal, ports, projectionStore, run, unit } = fixture;
  const previous = yield* ports.readBase({ ...run, runId: previousKey });
  if (Option.isNone(previous)) {
    return yield* crash;
  }
  const { build, stage: baseStage } = previous.value;
  const predecessor = (yield* Ref.get(lane)).revision.toString();
  /** The exact serving publication this change wrote by compare-and-set; its receipt names nothing else. */
  const written = yield* Ref.make(Option.none<LaneSeal>());
  yield* Ref.set(catalogBasis, basisB2);
  yield* Ref.set(ownerSeal, {
    ...seal,
    catalogBasis: catalogSearchBasisStamp(basisB2),
    setId: otherProduct.resourceId,
  });
  const result = yield* applyCoveredDiscoveryChange(
    {
      activeDigest: baseStage.progress.digest,
      context,
      document: run.document,
      expectedActiveRevision: '1',
      expectedInvalidationRevision: '0',
      fromBasis: basis,
      generationKey: previousKey,
      laneId,
      previousBuildVersion: '1',
      previousSeal: build.result.seal,
      profileFingerprint: run.document.binding.fingerprint,
      rebuildVersion: '1',
      releaseHorizons: [],
      scope: { sellingLegalEntityId: run.sellingLegalEntityId, tenantId },
      seal: {
        analyzerIdentity: run.analyzerIdentity,
        attributeRoleBindings: run.attributeRoleBindings,
        expectedSealRevision: predecessor,
        runnerId: run.runnerId,
      },
      slice: run.slice,
      unit,
    },
    {
      confirmsCommit: () => Effect.succeed(false),
      core: {
        applyCoveredChange: catchUpStore.applyCoveredChange,
        readGenerationForWorker: projectionStore.readGenerationForWorker,
      },
      isLaneSealed: ports.isLaneSealed,
      owners: coveredOwners(otherProduct.resourceId, impacted, present),
      pin: () => Effect.void,
      readPending: () => Effect.succeed(Option.none()),
      readPrevious: () =>
        Effect.succeed({
          documentCount: 1,
          live: new Set([productRef.resourceId]),
          observations: new Map(),
          versions: new Map(),
        }),
      reserve: () =>
        Effect.succeed({ patchId: GuestCoverageBuildIdSchema.make(otherProduct.resourceId), version: '3' }),
      sealLane: (input) =>
        ports.state
          .sealLane(input)
          .pipe(Effect.tap((rows) => (rows.length === 1 ? Ref.set(written, Option.some(input)) : Effect.void))),
    },
  );
  const publication = yield* Ref.get(written);
  if (!Predicate.isTagged(result, 'APPLIED') || Option.isNone(publication)) {
    return yield* crash;
  }
  const { seal: servingSeal } = result.evidence.response;
  expect(publication.value).toMatchObject({
    coreInvalidationRevision: result.revision,
    coverageDigest: servingSeal.digest,
    coverageSetId: servingSeal.setId,
    expectedSealRevision: predecessor,
  });
  return {
    receipt: {
      predecessor,
      publication: publicationOf(publication.value),
      successor: (BigInt(predecessor) + 1n).toString(),
    } satisfies ServingReceipt,
    set: {
      changeKey: result.changeKey,
      fromBasis: basis,
      productRefs: impacted,
      revision: result.revision,
      toBasis: basisB2,
    },
  };
});

const lostSealReply = new ScopedRoutineInvocationError({
  code: 'scoped_routine_invocation_failed',
  constraint: Option.none(),
  ownerModuleKey: 'commerce.search',
  postgresCode: Option.none(),
  reason: 'Lost seal CAS reply',
  routineKey: 'seal_lane',
});

/** The same page receipt, acknowledging a different fact for each Product at the serving revision. */
const conflictingBaseFacts = (receipt: DiscoveryPageReceipt): DiscoveryPageReceipt => ({
  ...receipt,
  cursorAfter: {
    ...receipt.cursorAfter,
    observations: receipt.cursorAfter.observations.map((fact) => ({
      ...fact,
      meaningFingerprint: 'f'.repeat(64),
      revision: `${basisB2.incarnation}:${basisB2.sourceEpoch}`,
    })),
  },
});

type PatchReceipt = Effect.Success<ReturnType<DiscoveryCatchUpPorts['readPatchReceipts']>>[number];
const patchChangeKey = ({ entry }: PatchReceipt) => entry.changeKey;
const patchScope = (input: DiscoveryStagingCatchUp) =>
  coreSearchStableJson({
    base: input.evidence.stage,
    build: input.evidence.build.buildId,
    expectedActiveRevision: input.expectedActiveRevision,
    expectedInvalidationRevision: input.expectedInvalidationRevision,
    generationKey: input.generationKey,
    rebuildVersion: input.rebuildVersion,
    runId: input.runId,
    runnerId: input.runnerId,
    scope: input.evidence.scope,
    sealRevision: input.sealRevision,
    tenantId: input.context.tenantId,
    unit: input.unit,
  });

const verifyCoveredPromotion = (
  mode:
    | 'normal'
    | 'base-conflict'
    | 'cold-stage-loss'
    | 'expires-at-publication'
    | 'new-product'
    | 'patch-loss'
    | 'promotion-loss'
    | 'publication-loss'
    | 'stale'
    | 'unrelated-reseal'
    | 'wrong-revision'
    | 'nonconvergent'
    | 'history-loss',
) =>
  Effect.gen(function* test() {
    const fixture = yield* setup('positive');
    const {
      browse,
      casLane,
      catalogBasis,
      catchUpStore,
      claimLease,
      installPrevious,
      lane,
      ownerSeal,
      ownerStatus,
      ports,
      projectionStore,
      run,
      unit,
    } = fixture;
    const claim = yield* installPrevious();
    const impacted = mode === 'new-product' ? [otherProduct, productRef] : [productRef];
    // The genuinely new Product is an eligible B2 candidate; the base Product is gone at B2.
    const present = mode === 'new-product' ? [newCandidate] : [];
    type Serving = Effect.Success<ReturnType<typeof commitServingChange>>;
    const committedSet = yield* Ref.make(Option.none<Serving['set']>());
    const servingReceipts = yield* Ref.make<readonly Serving['receipt'][]>([]);
    const servingRevision = yield* Ref.make(Option.none<string>());
    const promotionCalls = yield* Ref.make(0);
    const patchCalls = yield* Ref.make(0);
    const rounds = yield* Ref.make(0);
    const statuses = yield* Ref.make<readonly string[]>([]);
    type Patched = Parameters<DiscoveryCatchUpPorts['acknowledgePatch']>[1];
    type Pending = Option.Option.Value<Effect.Success<ReturnType<DiscoveryCatchUpPorts['readPromotion']>>>;
    const patched = yield* Ref.make(Option.none<Patched>());
    const pending = yield* Ref.make(Option.none<Pending>());
    const horizonReads = yield* Ref.make(0);
    const releaseEdge = yield* Ref.make(DateTime.makeUnsafe('2070-01-01T00:00:00.000Z'));
    const publicationPinned = yield* Ref.make(false);
    const pinnedPatches = yield* Ref.make(new Map<string, readonly PatchReceipt[]>());
    const laneSets = Ref.get(lane).pipe(Effect.map(({ history }) => history.map((entry) => entry.seal.coverageSetId)));
    const patchId = freshRun;
    const servedSets = [previousKey, otherProduct.resourceId];
    const pinStagePatch: DiscoveryCatchUpPorts['pinPatch'] = (input, pin) =>
      Ref.update(pinnedPatches, (pins) => {
        const scope = patchScope(input);
        const receipts = pins.get(scope) ?? [];
        expect(receipts.map(patchChangeKey)).not.toContain(pin.entry.changeKey);
        return new Map(pins).set(scope, [...receipts, pin]);
      });
    /** The predecessor is the last reseal since the claim, each one authenticated by a serving receipt. */
    const pinPromotion: DiscoveryCatchUpPorts['pinPromotion'] = (input, command, progress) =>
      Effect.gen(function* pin() {
        expect(command).toMatchObject({
          coverage: { catalogReceipt: { basis }, toBasis: basisB2 },
          coveredInvalidationRevision: '1',
          expectedActiveRevision: '1',
          expectedDigest: progress.patchedProgress.digest,
          expectedDocumentCount: present.length,
          expectedInvalidationRevision: '0',
        });
        const [row, receipts] = yield* Effect.all([Ref.get(lane), Ref.get(servingReceipts)]);
        const predecessor = provedPredecessor(row, receipts, input.sealRevision);
        const last = row.history.at(-1);
        if (predecessor === null || last === undefined) {
          return yield* crash;
        }
        // A reseal repeating the set, digest and invalidation revision under another Core pair is not proved.
        const forged = {
          revision: (row.revision + 1n).toString(),
          seal: { ...last.seal, coreActiveRevision: '99', expectedSealRevision: last.revision },
        };
        expect(provedPredecessor({ ...row, history: [...row.history, forged] }, receipts, input.sealRevision)).toBe(
          null,
        );
        yield* Ref.set(pending, Option.some({ command, expectedSealRevision: predecessor, progress }));
        return predecessor;
      });
    const commit = commitServingChange(fixture, impacted, present).pipe(Effect.mapError(() => crash));
    const catchUp: DiscoveryCatchUpPorts = {
      acknowledgePatch: (input, progress, commandDigest) =>
        Ref.update(pinnedPatches, (pins) => {
          const scope = patchScope(input);
          const receipts = pins.get(scope) ?? [];
          const pin = receipts.at(-1);
          expect(pin?.entry.changeKey).toBe(progress.coveredChangeKeys.at(-1));
          expect(pin?.resultDigest).toBe(progress.patchedProgress.digest);
          if (pin === undefined) {
            return pins;
          }
          const { observations, patchedProgress } = progress;
          return new Map(pins).set(scope, [
            ...receipts.slice(0, -1),
            { ...pin, acknowledgment: { commandDigest, observations, patchedProgress } },
          ]);
        }).pipe(Effect.andThen(Ref.set(patched, Option.some(progress)))),
      core: {
        activateCovered: Effect.fnUntraced(function* activate(input, worker) {
          const count = yield* Ref.updateAndGet(promotionCalls, (n) => n + 1);
          const promoted = yield* catchUpStore.activateCovered(input, worker);
          if (mode === 'stale') {
            yield* Ref.set(ownerStatus, 'STALE');
          }
          return mode === 'promotion-loss' && count < 3 ? yield* crash : promoted;
        }),
        patchStaging: Effect.fnUntraced(function* patch(input, worker) {
          const count = yield* Ref.updateAndGet(patchCalls, (n) => n + 1);
          const progress = yield* catchUpStore.patchStaging(input, worker);
          return mode === 'patch-loss' && count === 1 ? yield* crash : progress;
        }),
        readGenerationForWorker: projectionStore.readGenerationForWorker,
      },
      owners: {
        catalog: Effect.fnUntraced(function* catalog(request) {
          if (Predicate.isTagged(request, 'IMPACT_SINCE')) {
            const round = yield* Ref.updateAndGet(rounds, (n) => n + 1);
            if (mode === 'history-loss') {
              return decodeCatalog({ _tag: 'RESTART', currentBasis: basisB2 });
            }
            if (mode === 'nonconvergent' && round <= 5) {
              const sourceEpoch = '3';
              return decodeCatalog({
                _tag: 'IMPACTS',
                afterImpactSeq: request.afterImpactSeq,
                basis: { ...basisB2, sourceEpoch },
                impacts: [{ _tag: 'PRODUCT', impactSeq: '1', productRef, sourceEpoch }],
                position: { _tag: 'WATERMARK_REACHED' },
                throughImpactSeq: '1',
              });
            }
          }
          return yield* coveredOwners(patchId, impacted, present).catalog(request);
        }),
        coverage: (request) =>
          coveredOwners(patchId, impacted, present)
            .coverage(request)
            .pipe(
              Effect.tap((reply) =>
                reply.step === 'PATCH' && reply.outcome === 'SEALED'
                  ? Ref.set(ownerSeal, { ...seal, catalogBasis: reply.seal.catalogBasis, setId: reply.seal.setId })
                  : Effect.void,
              ),
            ),
      },
      pinPatch: pinStagePatch,
      pinPromotion,
      readInterval: (_, after, through) =>
        Ref.get(committedSet).pipe(
          Effect.map((entry) =>
            Option.isSome(entry) && entry.value.revision > after && entry.value.revision <= through
              ? [entry.value]
              : [],
          ),
        ),
      readPatchReceipts: (input) =>
        Ref.get(pinnedPatches).pipe(Effect.map((pins) => pins.get(patchScope(input)) ?? [])),
      readPromotion: () => Ref.get(pending),
      reservePatch: () => Effect.succeed({ patchId: GuestCoverageBuildIdSchema.make(patchId), version: '4' }),
      withActivationEvidence: (_, evidence, activation) => ports.withActivationEvidence(run, evidence, activation),
    };
    const advanceServingFences = Effect.gen(function* advance() {
      const before = yield* Ref.get(lane);
      const committed = yield* commit;
      const after = yield* Ref.get(lane);
      const written = after.history.at(-1);
      if (written === undefined) {
        return yield* crash;
      }
      // The serving CAS incremented the shared row once, and its receipt names exactly that publication.
      expect(after.revision).toBe(before.revision + 1n);
      expect(committed.receipt).toEqual({
        predecessor: before.revision.toString(),
        publication: publicationOf(written.seal),
        successor: written.revision,
      });
      yield* Ref.set(servingRevision, Option.some(after.revision.toString()));
      yield* Ref.update(servingReceipts, (receipts) => [...receipts, committed.receipt]);
      yield* Ref.set(committedSet, Option.some(committed.set));
      yield* Ref.set(catalogBasis, basisB2);
      const current = yield* projectionStore.readGenerationForWorker(unit, context);
      expect(current).toMatchObject({
        activeGenerationKey: previousKey,
        activeRevision: '2',
        invalidationRevision: '1',
      });
      return written.revision;
    });
    /** Another runner reseals the lane under its own claim of the lease, which then returns to this run's runner. */
    const unrelatedReseal = Effect.fnUntraced(function* unrelatedReseal(
      publication: Parameters<DiscoveryRebuildPorts['pinPublication']>[1],
    ) {
      const other = 'other-runner';
      const at = (yield* Ref.get(lane)).revision.toString();
      const reseal = {
        ...publication.payload,
        coverageSetId: previousKey,
        expectedSealRevision: at,
        releaseDeadline: DateTime.makeUnsafe('2060-01-01T00:00:00.000Z'),
        runnerId: other,
      };
      expect(yield* casLane(reseal)).toEqual([]);
      expect(yield* casLane({ ...reseal, laneId: freshRun, runnerId: run.runnerId })).toEqual([]);
      yield* claimLease(other);
      expect(yield* casLane(reseal)).toEqual([{ applied: true }]);
      yield* claimLease(run.runnerId);
    });
    const observed: DiscoveryRebuildPorts = {
      ...ports,
      catchUp,
      core: {
        ...ports.core,
        readGenerationForWorker: Effect.fnUntraced(function* read(input, worker) {
          const state = yield* ports.core.readGenerationForWorker(input, worker);
          if (mode === 'expires-at-publication' && (yield* Ref.get(publicationPinned))) {
            yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.makeUnsafe(seal.validUntil)));
          }
          return mode === 'wrong-revision' && state.activeGenerationKey === run.generationKey
            ? { ...state, activeRevision: '99' }
            : state;
        }),
      },
      pinPublication: (pinnedClaim, publication) =>
        ports
          .pinPublication(pinnedClaim, publication)
          .pipe(
            Effect.andThen(Ref.set(publicationPinned, true)),
            Effect.andThen(mode === 'unrelated-reseal' ? unrelatedReseal(publication) : Effect.void),
          ),
      readCatchUp: () => Ref.get(patched),
      readReleaseHorizons: () =>
        Ref.update(horizonReads, (n) => n + 1).pipe(
          Effect.andThen(Ref.get(releaseEdge)),
          Effect.map((edge) =>
            mode === 'expires-at-publication' ? [] : [DateTime.makeUnsafe('2080-01-01T00:00:00.000Z'), edge],
          ),
        ),
      state: {
        ...ports.state,
        finishRun: (input) =>
          Ref.update(statuses, (values) => [...values, input.status]).pipe(
            Effect.andThen(ports.state.finishRun(input)),
          ),
        sealLane: Effect.fnUntraced(function* publish(input) {
          expect(input).toMatchObject({
            catalogBasis: basisB2,
            coreActiveRevision: '3',
            coreInvalidationRevision: '1',
            coverageSetId: patchId,
          });
          expect(Option.some(input.expectedSealRevision)).toEqual(yield* Ref.get(servingRevision));
          expect(input.releaseDeadline === null ? null : DateTime.formatIso(input.releaseDeadline)).toBe(
            '2070-01-01T00:00:00.000Z',
          );
          const rows = yield* ports.state.sealLane(input);
          return mode === 'publication-loss' ? yield* lostSealReply : rows;
        }),
      },
      withActivationEvidence: (identity, evidence, activation) =>
        advanceServingFences.pipe(Effect.andThen(ports.withActivationEvidence(identity, evidence, activation))),
    };
    const resume = resumeDiscoveryRun(claim, observed);
    if (mode === 'cold-stage-loss' || mode === 'base-conflict') {
      yield* Ref.set(fixture.fault, 'after');
      expect(yield* Effect.flip(resume)).toEqual(crash);
      expect(yield* ports.readBase(claim)).toEqual(Option.none());
      expect(yield* Ref.get(fixture.pages)).toMatchObject([
        { cursorAfter: { coverage: { position: { _tag: 'SUFFIX_EXHAUSTED' } } } },
      ]);
      yield* Ref.set(fixture.fault, 'none');
      if (mode === 'base-conflict') {
        // The base page acknowledged a different fact for this Product at the serving revision.
        yield* Ref.update(fixture.pages, (receipts) => receipts.map(conflictingBaseFacts));
      }
      yield* advanceServingFences;
      expect((yield* projectionStore.readGenerationForWorker(unit, context)).stage).toMatchObject({
        activeRevision: '2',
        generationKey: run.generationKey,
        nextPage: 1,
      });
    }
    if (mode === 'base-conflict') {
      expect(isProjectionUnavailable(yield* Effect.flip(resume))).toBe(true);
      expect(yield* Ref.get(patchCalls)).toBe(0);
      expect(yield* Ref.get(promotionCalls)).toBe(0);
      expect(yield* Ref.get(statuses)).toEqual([]);
      expect(yield* laneSets).toEqual(servedSets);
      return;
    }
    if (mode === 'patch-loss' || mode === 'promotion-loss' || mode === 'wrong-revision') {
      expect(yield* Effect.flip(resume)).toBeDefined();
      expect(yield* laneSets).toEqual(servedSets);
      expect(yield* Ref.get(statuses)).toEqual([]);
    }
    if (mode === 'publication-loss') {
      expect(yield* Effect.flip(resume)).toEqual(lostSealReply);
      expect(yield* Ref.get(statuses)).toEqual([]);
      expect(yield* laneSets).toEqual([...servedSets, patchId]);
      yield* Ref.set(releaseEdge, DateTime.makeUnsafe('2060-01-01T00:00:00.000Z'));
    }
    if (mode === 'wrong-revision') {
      return;
    }
    if (mode === 'unrelated-reseal') {
      // The CAS at the proved predecessor finds an unrelated successor: neither overwritten nor blessed.
      expect(isProjectionUnavailable(yield* Effect.flip(resume))).toBe(true);
      expect(isProjectionUnavailable(yield* Effect.flip(resume))).toBe(true);
      expect(yield* laneSets).toEqual([...servedSets, previousKey]);
      expect(yield* Ref.get(statuses)).toEqual([]);
      return;
    }
    if (mode === 'nonconvergent') {
      expect(yield* resume).toBe('DEFERRED');
      expect(yield* Ref.get(rounds)).toBe(5);
      expect(yield* Ref.get(statuses)).toEqual([]);
      expect(yield* laneSets).toEqual(servedSets);
      expect((yield* projectionStore.readGenerationForWorker(unit, context)).activeGenerationKey).toBe(previousKey);
    }
    if (mode === 'stale' || mode === 'history-loss' || mode === 'expires-at-publication') {
      expect(yield* resume).toBe(abandoned);
      expect(yield* laneSets).toEqual(servedSets);
      expect(yield* Ref.get(statuses)).toEqual([abandoned]);
      if (mode === 'history-loss') {
        yield* Ref.set(fixture.pages, []);
        const sealRevision = (yield* Ref.get(lane)).revision.toString();
        expect(yield* resumeDiscoveryRun({ ...newClaim(run), rebuildVersion: '5', sealRevision }, ports)).toBe(active);
        expect(yield* Ref.get(fixture.pages)).toMatchObject([
          { cursorAfter: { coverage: { basis: basisB2, interval: { _tag: root } } } },
        ]);
      }
      return;
    }
    expect(yield* resume).toBe(active);
    expect(yield* Ref.get(patchCalls)).toBe(mode === 'patch-loss' ? 2 : 1);
    expect(yield* Ref.get(promotionCalls)).toBe(mode === 'promotion-loss' ? 3 : 1);
    // Once for the ordinary successor staged before a refused activation (a cold resume finds Core moved and stages
    // none), once for the covered publication.
    expect(yield* Ref.get(horizonReads)).toBe(1 + Number(mode !== 'cold-stage-loss'));
    // The rebuild succeeds against precisely the successor of the authenticated serving reseal.
    const { history } = yield* Ref.get(lane);
    expect(
      history.map(({ revision, seal: entry }) => [entry.expectedSealRevision, revision, entry.coverageSetId]),
    ).toEqual([
      ['0', '1', previousKey],
      ['1', '2', otherProduct.resourceId],
      ['2', '3', patchId],
    ]);
    expect(yield* Ref.get(statuses)).toEqual([active]);
    // The promoted generation serves the Product first present at B2 and no longer the deleted base Product.
    expect(yield* browse()).toEqual(present.map(({ productRef: served }) => served.resourceId));
  });

it.effect('catches a serving change racing ordinary promotion and publishes only the terminal seal', () =>
  verifyCoveredPromotion('normal').pipe(withStandInDatabaseClock),
);
it.effect('reconciles a terminal base-stage receipt after both serving fences move before cold resume', () =>
  verifyCoveredPromotion('cold-stage-loss').pipe(withStandInDatabaseClock),
);
it.effect('refuses catch-up when an acknowledged base page conflicts with the patched Product fact', () =>
  verifyCoveredPromotion('base-conflict').pipe(withStandInDatabaseClock),
);
it.effect('patches a genuinely new Product beside a base Product with the acknowledged base facts', () =>
  verifyCoveredPromotion('new-product').pipe(withStandInDatabaseClock),
);
it.effect('does not publish when the terminal Assortment seal expires during the final Core read', () =>
  verifyCoveredPromotion('expires-at-publication').pipe(withStandInDatabaseClock),
);
it.effect('resumes an acknowledged Core patch whose reply was lost', () =>
  verifyCoveredPromotion('patch-loss').pipe(withStandInDatabaseClock),
);
it.effect('reconciles an exact covered promotion after losing its replies', () =>
  verifyCoveredPromotion('promotion-loss').pipe(withStandInDatabaseClock),
);
it.effect('does not publish a stale terminal seal after covered promotion', () =>
  verifyCoveredPromotion('stale').pipe(withStandInDatabaseClock),
);
it.effect('does not publish against an unrelated Core active revision', () =>
  verifyCoveredPromotion('wrong-revision').pipe(withStandInDatabaseClock),
);
it.effect('defers five moving rounds and resumes without replaying the acknowledged patch', () =>
  verifyCoveredPromotion('nonconvergent').pipe(withStandInDatabaseClock),
);
it.effect('abandons on lost impact history and starts the next Catalog walk at ROOT', () =>
  verifyCoveredPromotion('history-loss').pipe(withStandInDatabaseClock),
);

it.effect('recognizes the exact completed lane CAS after losing its reply', () =>
  verifyCoveredPromotion('publication-loss').pipe(withStandInDatabaseClock),
);
it.effect('neither overwrites nor adopts an unrelated reseal after the predecessor was pinned', () =>
  verifyCoveredPromotion('unrelated-reseal').pipe(withStandInDatabaseClock),
);

const verifyCommittedOwnerRace = (change: 'catalog' | 'stale') =>
  Effect.gen(function* verify() {
    const { catalogBasis, commands, lane, ownerStatus, ports, promotions, run } = yield* setup('positive');
    const statusReads = yield* Ref.make(0);
    const statuses = yield* Ref.make<readonly string[]>([]);
    const race = change === 'catalog' ? Ref.set(catalogBasis, basisB2) : Ref.set(ownerStatus, 'STALE');
    const racing: DiscoveryRebuildPorts = {
      ...ports,
      core: {
        ...ports.core,
        rebuildGeneration: (input, worker) =>
          ports.core
            .rebuildGeneration(input, worker)
            .pipe(Effect.tap((progress) => (progress.status === 'active' ? race : Effect.void))),
      },
      owners: {
        ...ports.owners,
        coverage: (request) =>
          request.step === statusStep
            ? Ref.update(statusReads, (n) => n + 1).pipe(Effect.andThen(ports.owners.coverage(request)))
            : ports.owners.coverage(request),
      },
      state: {
        ...ports.state,
        finishRun: (input) =>
          Ref.update(statuses, (values) => [...values, input.status]).pipe(
            Effect.andThen(ports.state.finishRun(input)),
          ),
      },
    };
    expect(yield* resumeDiscoveryRun(run, racing)).toBe(abandoned);
    expect(yield* Ref.get(promotions)).toHaveLength(1);
    expect((yield* Ref.get(commands)).filter((kind) => kind === promote)).toHaveLength(1);
    expect(yield* Ref.get(statusReads)).toBe(change === 'stale' ? 1 : 0);
    expect(yield* Ref.get(lane)).toMatchObject({ history: [], revision: 0n });
    expect(yield* Ref.get(statuses)).toEqual([abandoned]);
  });

it.effect('does not publish a successful ordinary promotion after a Catalog edit before the CAS', () =>
  verifyCommittedOwnerRace('catalog').pipe(withStandInDatabaseClock),
);
it.effect('consults Assortment STATUS after a successful ordinary promotion and does not publish a stale seal', () =>
  verifyCommittedOwnerRace('stale').pipe(withStandInDatabaseClock),
);

it.effect('recognizes an exact ordinary lane CAS after losing its reply without resealing', () =>
  Effect.gen(function* verify() {
    const { commands, lane, ownerStatus, ports, run } = yield* setup('positive');
    const lossy: DiscoveryRebuildPorts = {
      ...ports,
      state: {
        ...ports.state,
        sealLane: (input) => ports.state.sealLane(input).pipe(Effect.andThen(Effect.fail(lostSealReply))),
      },
    };
    expect(yield* Effect.flip(resumeDiscoveryRun(run, lossy))).toEqual(lostSealReply);
    yield* Ref.set(ownerStatus, 'STALE');
    expect(yield* resumeDiscoveryRun(run, lossy)).toBe(active);
    expect((yield* Ref.get(lane)).history).toHaveLength(1);
    expect((yield* Ref.get(commands)).filter((kind) => kind === promote)).toHaveLength(1);
  }).pipe(withStandInDatabaseClock),
);

it.effect('acknowledges a committed finish after losing its reply without republishing', () =>
  Effect.gen(function* verify() {
    const { ports, publications, run } = yield* setup('positive');
    const disposition = yield* Ref.make<typeof active | typeof running>(running);
    const unreadable = yield* Ref.make(false);
    const lossy: DiscoveryRebuildPorts = {
      ...ports,
      readClaimStatus: (claim) =>
        claim.runId === run.runId
          ? Ref.getAndSet(unreadable, false).pipe(
              Effect.flatMap((lost) => (lost ? Effect.fail(crash) : Ref.get(disposition))),
            )
          : Effect.fail(crash),
      state: {
        ...ports.state,
        finishRun: () =>
          Ref.getAndSet(disposition, active).pipe(
            Effect.flatMap((status) =>
              status === active
                ? Effect.succeed([])
                : Ref.set(unreadable, true).pipe(Effect.andThen(Effect.fail(lostSealReply))),
            ),
          ),
      },
    };
    expect(yield* Effect.flip(resumeDiscoveryRun(run, lossy))).toEqual(crash);
    expect(yield* Ref.get(disposition)).toBe(active);
    expect(yield* resumeDiscoveryRun(run, lossy)).toBe(active);
    expect(yield* Ref.get(publications)).toBe(1);
  }).pipe(withStandInDatabaseClock),
);

it.effect('rejects an impossible pinned release date before checking or writing the lane', () =>
  Effect.gen(function* verify() {
    const { ports, run } = yield* setup('positive');
    const attempts = yield* Ref.make(0);
    const noSeal: DiscoveryRebuildPorts = {
      ...ports,
      state: { ...ports.state, sealLane: () => Effect.fail(lostSealReply) },
    };
    expect(yield* Effect.flip(resumeDiscoveryRun(run, noSeal))).toEqual(lostSealReply);
    const malformed: DiscoveryRebuildPorts = {
      ...ports,
      isLaneSealed: (input) => Ref.update(attempts, (n) => n + 1).pipe(Effect.andThen(ports.isLaneSealed(input))),
      readPublication: (claim) =>
        ports.readPublication(claim).pipe(
          Effect.map(
            Option.map((pin) => ({
              ...pin,
              payload: { ...pin.payload, releaseDeadline: '2070-02-31T12:00:00.000Z' },
            })),
          ),
        ),
      state: {
        ...ports.state,
        sealLane: (input) => Ref.update(attempts, (n) => n + 1).pipe(Effect.andThen(ports.state.sealLane(input))),
      },
    };
    expect(isProjectionUnavailable(yield* Effect.flip(resumeDiscoveryRun(run, malformed)))).toBe(true);
    expect(yield* Ref.get(attempts)).toBe(0);
  }).pipe(withStandInDatabaseClock),
);

const verifyPinnedDeadline = (edge: DateTime.Utc | null) =>
  Effect.gen(function* verify() {
    const { lane, ports, run } = yield* setup('positive');
    const horizons = yield* Ref.make(edge === null ? [] : [edge]);
    const attempts = yield* Ref.make<readonly LaneSeal[]>([]);
    const retry: DiscoveryRebuildPorts = {
      ...ports,
      readReleaseHorizons: () => Ref.get(horizons),
      state: {
        ...ports.state,
        sealLane: (input) =>
          Ref.updateAndGet(attempts, (observed) => [...observed, input]).pipe(
            Effect.flatMap((observed) =>
              observed.length === 1 ? Effect.fail(lostSealReply) : ports.state.sealLane(input),
            ),
          ),
      },
    };
    expect(yield* Effect.flip(resumeDiscoveryRun(run, retry))).toEqual(lostSealReply);
    const pinned = yield* ports.readPublication(run);
    expect(Option.getOrUndefined(pinned)?.payload.releaseDeadline).toEqual(
      edge === null ? null : DateTime.formatIso(edge),
    );
    const changed = DateTime.makeUnsafe('2060-01-01T00:00:00.000Z');
    yield* Ref.set(horizons, [changed]);
    expect(yield* resumeDiscoveryRun(run, retry)).toBe(active);
    const [first, second] = yield* Ref.get(attempts);
    expect(second).toEqual(first);
    expect(second).toMatchObject({ releaseDeadline: edge, validFrom: seal.validFrom, validUntil: seal.validUntil });
    const last = (yield* Ref.get(lane)).history.at(-1);
    if (last === undefined) {
      return yield* crash;
    }
    expect(yield* ports.isLaneSealed(last.seal)).toBe(true);
    expect(yield* ports.isLaneSealed({ ...last.seal, releaseDeadline: changed })).toBe(false);
    return yield* Effect.void;
  });

it.effect('replays the original typed release deadline from its durable ISO pin', () =>
  verifyPinnedDeadline(DateTime.makeUnsafe('2070-01-01T00:00:00.000Z')).pipe(withStandInDatabaseClock),
);
it.effect('replays a durable null deadline without substituting a later horizon', () =>
  verifyPinnedDeadline(null).pipe(withStandInDatabaseClock),
);

it.effect('recognizes a recovery-abandoned claim after Core activation without replaying its seal', () =>
  Effect.gen(function* verify() {
    const { claimLease, pages, ports, projectionStore, publications, run, unit } = yield* setup('positive');
    const recovered = yield* Ref.make(false);
    const sealCalls = yield* Ref.make(0);
    const finishCalls = yield* Ref.make(0);
    const fresh = newClaim(run);
    const racing: DiscoveryRebuildPorts = {
      ...ports,
      readClaimStatus: (claim) =>
        Ref.get(recovered).pipe(Effect.map((fenced) => (fenced && claim.runId === run.runId ? abandoned : running))),
      readPages: (claimId) => (claimId === fresh.runId ? Effect.succeed([]) : ports.readPages(claimId)),
      state: {
        ...ports.state,
        finishRun: (input) =>
          Ref.update(finishCalls, (n) => n + 1).pipe(
            Effect.andThen(Ref.get(recovered)),
            Effect.flatMap((fenced) =>
              fenced && input.runId === run.runId ? Effect.succeed([]) : ports.state.finishRun(input),
            ),
          ),
        sealLane: (input) =>
          Ref.updateAndGet(sealCalls, (n) => n + 1).pipe(
            Effect.flatMap((call) =>
              call === 1 ? Ref.set(recovered, true).pipe(Effect.andThen(claimLease('recovery'))) : Effect.void,
            ),
            Effect.andThen(ports.state.sealLane(input)),
          ),
      },
    };
    expect(yield* resumeDiscoveryRun(run, racing)).toBe(abandoned);
    expect((yield* projectionStore.readGenerationForWorker(unit, context)).activeGenerationKey).toBe(run.generationKey);
    expect(Option.isSome(yield* ports.readPublication(run))).toBe(true);
    expect(yield* resumeDiscoveryRun(run, racing)).toBe(abandoned);
    expect(yield* Ref.get(sealCalls)).toBe(1);
    expect(yield* Ref.get(finishCalls)).toBe(0);
    expect(yield* Ref.get(publications)).toBe(0);
    yield* claimLease(fresh.runnerId);
    expect(yield* resumeDiscoveryRun(fresh, racing)).toBe(active);
    expect((yield* Ref.get(pages)).at(-1)).toMatchObject({ cursorAfter: { coverage: { interval: { _tag: root } } } });
    expect((yield* projectionStore.readGenerationForWorker(unit, context)).activeGenerationKey).toBe(
      fresh.generationKey,
    );
  }).pipe(withStandInDatabaseClock),
);

it.effect('checks the durable claim after a zero-row finish instead of assuming recovery', () =>
  Effect.gen(function* verify() {
    const { ports, publications, run } = yield* setup('positive');
    const disposition = yield* Ref.make(false);
    const finishCalls = yield* Ref.make(0);
    const racing: DiscoveryRebuildPorts = {
      ...ports,
      readClaimStatus: (claim) =>
        Ref.get(disposition).pipe(Effect.map((fenced) => (fenced && claim.runId === run.runId ? abandoned : running))),
      state: {
        ...ports.state,
        finishRun: () =>
          Ref.updateAndGet(finishCalls, (n) => n + 1).pipe(
            Effect.flatMap((calls) => (calls === 2 ? Ref.set(disposition, true) : Effect.void)),
            Effect.as([]),
          ),
      },
    };
    expect(isProjectionUnavailable(yield* Effect.flip(resumeDiscoveryRun(run, racing)))).toBe(true);
    expect(yield* resumeDiscoveryRun(run, racing)).toBe(abandoned);
    expect(yield* resumeDiscoveryRun(run, racing)).toBe(abandoned);
    expect(yield* Ref.get(finishCalls)).toBe(2);
    expect(yield* Ref.get(publications)).toBe(1);
  }).pipe(withStandInDatabaseClock),
);

const verifyRejectedStage = (change: 'moved' | 'moved-nonterminal' | 'unchanged') =>
  Effect.gen(function* verify() {
    const { commands, pages, ports, projectionStore, promotions, publications, run, unit } = yield* setup(
      change === 'moved-nonterminal' ? 'paged' : 'positive',
    );
    const armed = yield* Ref.make(false);
    const statuses = yield* Ref.make<readonly string[]>([]);
    const rejection = new CoreSearchProjectionInvalid({
      code: 'core_search_projection_invalid',
      reason: 'Injected stage rejection',
    });
    const afterReceipt =
      change === 'unchanged'
        ? Ref.set(armed, true)
        : projectionStore.invalidate({ ...unit, changeKey: 'serving-edit' }, context).pipe(Effect.orDie, Effect.asVoid);
    const racing: DiscoveryRebuildPorts = {
      ...ports,
      core: {
        ...ports.core,
        rebuildGeneration: (input, worker) =>
          Ref.getAndSet(armed, false).pipe(
            Effect.flatMap((reject) => (reject ? Effect.fail(rejection) : ports.core.rebuildGeneration(input, worker))),
          ),
      },
      state: {
        ...ports.state,
        finishRun: (input) =>
          Ref.update(statuses, (values) => [...values, input.status]).pipe(
            Effect.andThen(ports.state.finishRun(input)),
          ),
        recordRunPage: (input) => ports.state.recordRunPage(input).pipe(Effect.tap(() => afterReceipt)),
      },
    };
    if (change === 'unchanged') {
      expect(yield* Effect.flip(resumeDiscoveryRun(run, racing))).toEqual(rejection);
      expect(yield* Ref.get(statuses)).toEqual([]);
      expect(yield* resumeDiscoveryRun(run, ports)).toBe(active);
      expect(yield* Ref.get(publications)).toBe(1);
      return;
    }
    expect(yield* resumeDiscoveryRun(run, racing)).toBe(abandoned);
    expect(yield* Ref.get(statuses)).toEqual([abandoned]);
    expect(yield* Ref.get(commands)).toEqual([beginCommand, stage]);
    expect(yield* Ref.get(promotions)).toEqual([]);
    expect(yield* Ref.get(publications)).toBe(0);
    yield* Ref.set(pages, []);
    expect(yield* resumeDiscoveryRun(newClaim(run), ports)).toBe(active);
    expect((yield* Ref.get(pages))[0]).toMatchObject({ cursorAfter: { coverage: { interval: { _tag: root } } } });
  });

it.effect('abandons in the same delivery when the serving fence moves after the page receipt', () =>
  verifyRejectedStage('moved').pipe(withStandInDatabaseClock),
);
it.effect('does not promote an incomplete nonterminal base after the serving fence moves', () =>
  verifyRejectedStage('moved-nonterminal').pipe(withStandInDatabaseClock),
);
it.effect('keeps a rejected stage with unchanged fences retryable', () =>
  verifyRejectedStage('unchanged').pipe(withStandInDatabaseClock),
);

const verifySupersededRun = (lost: 'stage' | 'publication') =>
  Effect.gen(function* verify() {
    const { browse, catalogBasis, fault, inventory, lane, pages, ports, projectionStore, run, unit } =
      yield* setup('positive');
    const statuses = yield* Ref.make<readonly string[]>([]);
    const observed: DiscoveryRebuildPorts = {
      ...ports,
      state: {
        ...ports.state,
        finishRun: (input) =>
          Ref.update(statuses, (values) => [...values, input.status]).pipe(
            Effect.andThen(ports.state.finishRun(input)),
          ),
      },
    };
    if (lost === 'stage') {
      yield* Ref.set(fault, 'after');
      expect(yield* Effect.flip(resumeDiscoveryRun(run, observed))).toEqual(crash);
      yield* Ref.set(fault, 'none');
    } else {
      const state = { ...observed.state, sealLane: () => Effect.fail(lostSealReply) };
      expect(yield* Effect.flip(resumeDiscoveryRun(run, { ...observed, state }))).toEqual(lostSealReply);
      expect(Option.isSome(yield* ports.readPublication(run))).toBe(true);
    }
    const { invalidationRevision } = yield* projectionStore.invalidate({ ...unit, changeKey: 'late-edit' }, context);
    expect(yield* resumeDiscoveryRun(run, observed)).toBe(abandoned);
    expect(yield* Ref.get(statuses)).toEqual([abandoned]);
    expect((yield* Ref.get(lane)).history).toEqual([]);
    expect((yield* projectionStore.readGenerationForWorker(unit, context)).coveredInvalidationRevision).toBe('0');

    yield* Ref.set(catalogBasis, basisB2);
    yield* Ref.set(inventory, 'empty');
    yield* Ref.set(pages, []);
    expect(yield* resumeDiscoveryRun(newClaim(run), observed)).toBe(active);
    expect(yield* browse()).toEqual([]);
    expect((yield* Ref.get(pages))[0]?.cursorAfter.coverage).toMatchObject({
      basis: basisB2,
      interval: { _tag: root },
    });
    expect((yield* Ref.get(lane)).history).toMatchObject([
      { seal: { catalogBasis: basisB2, coreInvalidationRevision: invalidationRevision } },
    ]);
  });

it.effect('abandons an invalidated terminal stage without a catch-up adapter and rebuilds from ROOT', () =>
  verifySupersededRun('stage').pipe(withStandInDatabaseClock),
);
it.effect('abandons an invalidated publication pin instead of retrying the old seal forever', () =>
  verifySupersededRun('publication').pipe(withStandInDatabaseClock),
);

it.effect('rejects a superseded replay without rewriting an already activated claim', () =>
  Effect.gen(function* verify() {
    const { ports, projectionStore, run, unit } = yield* setup('positive');
    expect(yield* resumeDiscoveryRun(run, ports)).toBe(active);
    yield* projectionStore.invalidate({ ...unit, changeKey: 'after-finish' }, context);
    const replay: DiscoveryRebuildPorts = {
      ...ports,
      readClaimStatus: () => Effect.succeed(active),
      state: { ...ports.state, finishRun: () => Effect.die('Rewrote a terminal claim') },
    };
    expect(isProjectionInvalid(yield* Effect.flip(resumeDiscoveryRun(run, replay)))).toBe(true);
  }).pipe(withStandInDatabaseClock),
);

it.effect('admits only SQL bigint fences when resuming page receipts', () =>
  Effect.gen(function* verify() {
    const { commands, fault, pages, ports, publications, run } = yield* setup('positive');
    yield* Ref.set(fault, 'before');
    expect(yield* Effect.flip(resumeDiscoveryRun(run, ports))).toEqual(crash);
    const [receipt] = yield* Ref.get(pages);
    if (receipt === undefined) {
      return yield* crash;
    }
    const fencedAt = (value: string) => [
      {
        ...receipt,
        cursorAfter: {
          ...receipt.cursorAfter,
          fence: { activeRevision: value, invalidationRevision: value, sealRevision: value },
        },
      },
    ];
    const maximum = '9223372036854775807';
    const beyond = '9223372036854775808';
    expect((yield* readDiscoveryCheckpoint(fencedAt(maximum))).fence).toEqual({
      activeRevision: maximum,
      invalidationRevision: maximum,
      sealRevision: maximum,
    });
    expect(isProjectionInvalid(yield* Effect.flip(readDiscoveryCheckpoint(fencedAt(beyond))))).toBe(true);
    const written = yield* Ref.get(commands);
    yield* Ref.set(pages, fencedAt(beyond));
    yield* Ref.set(fault, 'none');
    expect(isProjectionInvalid(yield* Effect.flip(resumeDiscoveryRun(run, ports)))).toBe(true);
    expect(yield* Ref.get(commands)).toEqual(written);
    expect(yield* Ref.get(publications)).toBe(0);
    return yield* Effect.void;
  }),
);

const companyA = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const companyB = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const companySlice = (counterpartyId: string) =>
  Schema.decodeUnknownSync(
    CounterpartyCoverageSliceSchema,
    parse,
  )({
    channel: 'B2B',
    counterpartyId,
    languageTag: basis.locale,
    marketId: 'market-eu',
    storefrontAppId: storefrontId,
  });

/** The run builds through its own company's coverage; the Guest build is never reachable from a company lane. */
const companyPorts = (
  ports: DiscoveryRebuildPorts,
  slice: DiscoveryCoverageSlice,
  seen: { readonly asked: string[]; readonly offered: string[] },
): DiscoveryRebuildPorts => {
  const counterparty = (request: CounterpartyCoverageBuildRequest) =>
    Effect.suspend(() => {
      seen.asked.push(`company:${'slice' in request ? request.slice.counterpartyId : 'continued'}`);
      if (request.step === pageTag) {
        seen.offered.push(...request.productRefs.map(({ resourceId }) => resourceId));
      }
      return ports.owners.coverage(request);
    });
  const guest = () => Effect.sync(() => seen.asked.push('guest')).pipe(Effect.andThen(Effect.fail(crash)));
  return { ...ports, owners: { ...ports.owners, coverage: audienceCoverage({ counterparty, guest }, slice) } };
};

it.effect('a company index holds exactly the Products Assortment sealed for that company, and no other audience', () =>
  Effect.gen(function* verify() {
    const asked: string[] = [];
    const offered: string[] = [];
    // Assortment seals the offered Product for company A.
    const a = yield* setup('positive');
    expect(
      yield* resumeDiscoveryRun(
        { ...a.run, slice: companySlice(companyA) },
        companyPorts(a.ports, companySlice(companyA), { asked, offered }),
      ),
    ).toBe(active);
    expect(yield* a.browse()).toEqual([productRef.resourceId]);
    // Catalog offers company B the same Product, but B's sealed set excludes it: B's index stays without it.
    const b = yield* setup('hidden');
    expect(
      yield* resumeDiscoveryRun(
        { ...b.run, slice: companySlice(companyB) },
        companyPorts(b.ports, companySlice(companyB), { asked, offered }),
      ),
    ).toBe(active);
    expect(offered).toEqual([productRef.resourceId, productRef.resourceId]);
    expect(yield* b.browse()).toEqual([]);
    expect(asked).not.toContain('guest');
    expect(asked).toEqual(expect.arrayContaining([`company:${companyA}`, `company:${companyB}`, 'company:continued']));
  }).pipe(withStandInDatabaseClock),
);
