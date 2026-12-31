import { GuestCoverageBuildIdSchema } from '@app/assortment-contracts/guest-discovery-coverage';
import type { GuestCoverageBuildResponse, GuestCoverageSeal } from '@app/assortment-contracts/guest-discovery-coverage';
import {
  CATALOG_SEARCH_REF_LIMIT,
  catalogSearchBasisStamp,
  sameCatalogSearchBasis,
} from '@app/catalog-selection-contracts/catalog-search-basis';
import { catalogSearchSourceResponseMatchesRequest } from '@app/catalog-selection-contracts/catalog-search-source-contract';
import { CoreSearchProjectionUnavailable, coreSearchGenerationPageFingerprint, trustedNow } from '@app/core-runtime';
import type {
  CoreSearchGenerationProgress,
  CoreSearchProjectionInvalid,
  CoreSearchProjectionStoreService,
  OutboxWorkerHandlerContext,
} from '@app/core-runtime';
import { coreSearchStableJson } from '@app/core-runtime/search/structured/contracts';
import { DateTime, Effect, Option, Predicate, Result, Schema } from 'effect';

import { buildDiscoveryDocument } from '../document/build.ts';
import type { DiscoveryDocumentInput } from '../document/build.ts';
import { completeCatalogRows } from '../owner-sources/catalog-rows.ts';
import type { RunStallCode, RunStallOwner } from '../../database/run-stall.ts';
import { DiscoveryOwnerUnavailable } from '../owner-sources/discovery-owner-unavailable.ts';
import type { makeDiscoveryBuildSources } from '../owner-sources/clients.ts';
import { beginRequest, statusRequest } from '../slice/coverage.ts';
import type { DiscoveryCoverageBuildRequest, DiscoveryCoverageSlice } from '../slice/coverage.ts';
import { encodeDiscoveryLaneCoverage } from './activation-proof.ts';
import { catchUpDiscoveryLane, invalidatedSince } from './catch-up.ts';
import type { DiscoveryCatchUpPorts, DiscoveryStagingCatchUp } from './catch-up.ts';
import {
  advanceDiscoveryCheckpoint,
  discoveryPageObservations,
  invalidDiscoveryRun,
  matchesDiscoveryStage,
  readDiscoveryCheckpoint,
} from './checkpoint.ts';
import type { DiscoveryCheckpoint, DiscoveryPageReceipt, DiscoveryRunFence } from './checkpoint.ts';
import { discoveryProjectionUnit } from './registration.ts';
import type { DiscoveryActivationRunEvidence } from './registration.ts';
import type { RunState } from './run-state.ts';

const begin = 'BEGIN';
const page = 'PAGE';
const seal = 'SEAL';
const restart = 'RESTART';
const root = 'ROOT';
const statusStep = 'STATUS';
const activated = 'ACTIVATED';
const abandoned = 'ABANDONED';
const running = 'RUNNING';
const deferred = 'DEFERRED';
const terminal = 'SUFFIX_EXHAUSTED';
const unavailable = (reason: string) =>
  new CoreSearchProjectionUnavailable({ code: 'core_search_projection_unavailable', reason });

/** Assortment and Catalog stamped their evidence on the database clock, so its interval is judged there. */
const activationNow = trustedNow.pipe(
  Effect.mapBoth({
    onFailure: (cause) =>
      Object.assign(unavailable('The discovery activation time could not be established'), { cause }),
    onSuccess: DateTime.toEpochMillis,
  }),
);

type LaneSeal = Parameters<RunState['sealLane']>[0];
export interface DiscoveryPublication {
  readonly payload: Omit<LaneSeal, 'runnerId' | 'releaseDeadline'> & { readonly releaseDeadline: string | null };
  readonly proof: GuestCoverageSeal;
}

/** A run-state write of the claimed run; a lease transaction around it may also be unavailable. */
type RunStateWrite<K extends 'finishRun' | 'recordRunPage' | 'sealLane' | 'stageLaneSuccessor'> = Effect.Effect<
  Effect.Success<ReturnType<RunState[K]>>,
  Effect.Error<ReturnType<RunState[K]>> | ReturnType<typeof unavailable>
>;

type CoreStore = Pick<CoreSearchProjectionStoreService, 'readGenerationForWorker' | 'rebuildGeneration'>;
type Activation = ReturnType<CoreStore['rebuildGeneration']>;
/** Catalog, and the coverage build of exactly the run's own audience (the Guest slice or one company's). */
interface OwnerSources {
  readonly catalog: ReturnType<typeof makeDiscoveryBuildSources>['catalog'];
  readonly coverage: (
    request: DiscoveryCoverageBuildRequest,
  ) => Effect.Effect<GuestCoverageBuildResponse, ReturnType<typeof unavailable>>;
}

export interface DiscoveryRebuildPorts {
  readonly catchUp?: DiscoveryCatchUpPorts;
  readonly core: CoreStore;
  /** True only for an in-service lane with this exact seal at the next seal revision. */
  readonly isLaneSealed: (input: LaneSeal) => Effect.Effect<boolean, ReturnType<typeof unavailable>>;
  readonly owners: OwnerSources;
  /** Pin the actual build seal and acknowledged base under the claim lease; exact replays only. */
  readonly pinBase: (
    run: ClaimedDiscoveryRun,
    evidence: DiscoveryActivationRunEvidence,
  ) => Effect.Effect<void, ReturnType<typeof unavailable>>;
  /** Save the exact publication under the claim lease before attempting the CAS. */
  readonly pinPublication: (
    run: ClaimedDiscoveryRun,
    publication: DiscoveryPublication,
  ) => Effect.Effect<void, ReturnType<typeof unavailable>>;
  readonly readBase: (
    run: ClaimedDiscoveryRun,
  ) => Effect.Effect<Option.Option<DiscoveryActivationRunEvidence>, ReturnType<typeof unavailable>>;
  /** Read acknowledged patch evidence, separate from the base Catalog page receipts. */
  readonly readCatchUp: (
    run: ClaimedDiscoveryRun,
  ) => Effect.Effect<Option.Option<NonNullable<DiscoveryStagingCatchUp['resume']>>, ReturnType<typeof unavailable>>;
  /** Read durable status for this exact claim under the verified seller scope, including terminal claims. */
  readonly readClaimStatus: (
    run: ClaimedDiscoveryRun,
  ) => Effect.Effect<typeof abandoned | typeof activated | typeof running, ReturnType<typeof unavailable>>;
  /** Read the claimed run's stored receipts in owner page order, scoped to the verified seller; decoded on read. */
  readonly readPages: (runId: string) => Effect.Effect<readonly unknown[], ReturnType<typeof unavailable>>;
  readonly readPublication: (
    run: ClaimedDiscoveryRun,
  ) => Effect.Effect<Option.Option<DiscoveryPublication>, ReturnType<typeof unavailable>>;
  /** Owner-acknowledged, non-Catalog time edges governing this exact indexed relation. */
  readonly readReleaseHorizons: (
    run: ClaimedDiscoveryRun,
    basis: CatalogPage['basis'],
    proof: GuestCoverageSeal,
  ) => Effect.Effect<readonly DateTime.Utc[], ReturnType<typeof unavailable>>;
  /** Count one more failed attempt of the run's current stall: staff evidence that never fails the run. */
  readonly recordStall: (runId: string, stall: RunStall) => Effect.Effect<void>;
  readonly state: {
    readonly finishRun: (input: Parameters<RunState['finishRun']>[0]) => RunStateWrite<'finishRun'>;
    readonly recordRunPage: (
      input: DiscoveryPageReceipt & { readonly runId: string; readonly runnerId: string },
    ) => RunStateWrite<'recordRunPage'>;
    readonly sealLane: (input: LaneSeal) => RunStateWrite<'sealLane'>;
    readonly stageLaneSuccessor: (
      input: Parameters<RunState['stageLaneSuccessor']>[0],
    ) => RunStateWrite<'stageLaneSuccessor'>;
  };
  /** Expose evidence only to the scoped registration lookup during this activation call. */
  readonly withActivationEvidence: (
    identity: { readonly generationKey: string; readonly laneId: string; readonly rebuildVersion: string },
    evidence: DiscoveryActivationRunEvidence,
    activate: Activation,
  ) => Activation;
}

export interface ClaimedDiscoveryRun {
  readonly analyzerIdentity: string;
  readonly attributeRoleBindings: Readonly<Record<string, string>>;
  readonly context: OutboxWorkerHandlerContext;
  readonly document: Omit<DiscoveryDocumentInput, 'coverage' | 'languageTag' | 'projectionVersion' | 'row'>;
  readonly generationKey: string;
  readonly laneId: string;
  readonly rebuildVersion: string;
  readonly runId: string;
  readonly runnerId: string;
  readonly sealRevision: string;
  readonly sellingLegalEntityId: string;
  /** The delivery controls deferral before starting the next whole page. */
  readonly shouldDefer: Effect.Effect<boolean>;
  readonly slice: DiscoveryCoverageSlice;
}

const rejectsBuild = (response: GuestCoverageBuildResponse, step: typeof begin | typeof page | typeof seal) =>
  response.step === step &&
  response.outcome === 'REJECTED' &&
  response.reason !== 'POLICY_UNAVAILABLE' &&
  response.reason !== 'CLASSIFICATION_UNAVAILABLE';

const startBuild = Effect.fn('CommerceSearch.startDiscoveryBuild')(function* startBuild(
  { rebuildVersion, slice }: ClaimedDiscoveryRun,
  owners: OwnerSources,
  buildId: typeof GuestCoverageBuildIdSchema.Type,
  catalogBasis: string,
) {
  const buildVersion = Number(rebuildVersion);
  if (!Number.isSafeInteger(buildVersion) || buildVersion < 1 || String(buildVersion) !== rebuildVersion) {
    return yield* invalidDiscoveryRun('Invalid Assortment build version');
  }
  {
    const started = yield* owners.coverage(beginRequest(slice, { buildId, buildVersion, catalogBasis }));
    if (rejectsBuild(started, begin)) {
      return restart;
    }
    if (started.step !== begin || started.outcome !== 'STARTED' || started.buildId !== buildId) {
      return yield* unavailable('Assortment did not start the discovery build');
    }
  }
  return begin;
});

type CatalogPage = Extract<Effect.Success<ReturnType<OwnerSources['catalog']>>, { _tag: 'PAGE' }>;
type StagedPage = Extract<Effect.Success<ReturnType<OwnerSources['coverage']>>, { outcome: 'STAGED'; step: 'PAGE' }>;
const prepareDocuments = Effect.fn('CommerceSearch.prepareDiscoveryDocuments')(function* prepareDocuments(
  { context, document: options, rebuildVersion, slice }: ClaimedDiscoveryRun,
  rows: CatalogPage['rows'],
  response: StagedPage,
) {
  const { buildId, pageOrdinal } = response;
  const refs = new Set(rows.map(({ productRef }) => productRef.resourceId));
  const positives = new Set(response.includedProductRefs.map(({ resourceId }) => resourceId));
  if (
    positives.size !== response.includedProductRefs.length ||
    response.includedProductRefs.some((ref) => ref.tenantId !== context.tenantId || !refs.has(ref.resourceId))
  ) {
    return yield* invalidDiscoveryRun('Assortment positives do not match the Catalog page');
  }
  return yield* Effect.forEach(
    rows.filter((row) => !Predicate.isTagged(row, 'NOT_CANDIDATE') && positives.has(row.productRef.resourceId)),
    (row) =>
      Predicate.isTagged(row, 'OVERSIZE')
        ? Effect.fail(invalidDiscoveryRun('A positive Product exceeds Catalog representation limits'))
        : buildDiscoveryDocument({
            ...options,
            coverage: { buildId, pageOrdinal, receipt: response, step: page },
            languageTag: slice.languageTag,
            projectionVersion: rebuildVersion,
            row,
          }).pipe(
            Effect.flatMap((document) =>
              document === null
                ? Effect.fail(invalidDiscoveryRun('A positive Product has no discovery document'))
                : Effect.succeed(document),
            ),
          ),
    { concurrency: 1 },
  );
});

const matchesCatalogScope = ({ basis, rows }: CatalogPage, { context, slice }: ClaimedDiscoveryRun) =>
  basis.tenantId === context.tenantId && basis.locale === slice.languageTag && rows.length <= CATALOG_SEARCH_REF_LIMIT;

const matchesCatalogPage = (
  request: Parameters<OwnerSources['catalog']>[0],
  answer: CatalogPage,
  run: ClaimedDiscoveryRun,
) => matchesCatalogScope(answer, run) && catalogSearchSourceResponseMatchesRequest(request, answer);

const matchesOwnerPage = (response: StagedPage, buildId: string, pageOrdinal: number) =>
  response.buildId === buildId && response.pageOrdinal === pageOrdinal;

const stagingFailure = (response: GuestCoverageBuildResponse) => {
  const outcome = response.outcome === 'REJECTED' ? `REJECTED:${response.reason}` : response.outcome;
  return unavailable(`Assortment did not stage the discovery owner page (${response.step}/${outcome})`);
};

type CatalogRestart = Extract<Effect.Success<ReturnType<OwnerSources['catalog']>>, { _tag: typeof restart }>;
const matchesCatalogRestart = (
  request: Parameters<OwnerSources['catalog']>[0],
  answer: CatalogRestart,
  run: ClaimedDiscoveryRun,
) =>
  catalogSearchSourceResponseMatchesRequest(request, answer) &&
  answer.currentBasis.tenantId === run.context.tenantId &&
  answer.currentBasis.locale === run.slice.languageTag;

const preparePage = Effect.fn('CommerceSearch.prepareDiscoveryRebuildPage')(function* preparePage(
  run: ClaimedDiscoveryRun,
  owners: OwnerSources,
  previous: DiscoveryCheckpoint,
  fence: DiscoveryRunFence,
) {
  const { slice } = run;
  const prior = previous.traversal?.position;
  if (prior !== undefined && !('cursor' in prior)) {
    return yield* invalidDiscoveryRun('Cannot advance an exhausted discovery run');
  }
  const request =
    prior === undefined
      ? ({ _tag: root, limit: CATALOG_SEARCH_REF_LIMIT, locale: slice.languageTag } as const)
      : ({ _tag: 'AFTER', ...prior.cursor, limit: CATALOG_SEARCH_REF_LIMIT } as const);
  const answer = yield* owners.catalog(request);
  if (Predicate.isTagged(answer, restart)) {
    if (!matchesCatalogRestart(request, answer, run)) {
      return yield* unavailable('Catalog restart does not match the discovery traversal');
    }
    return { outcome: restart } as const;
  }
  if (!Predicate.isTagged(answer, page)) {
    return yield* unavailable('Catalog did not return a discovery page');
  }
  const { basis, interval, position } = answer;
  if (!matchesCatalogPage(request, answer, run)) {
    return yield* invalidDiscoveryRun('Discovery Catalog page does not match the claimed slice');
  }
  const rows = yield* completeCatalogRows(owners.catalog, answer);
  if (rows === null) {
    return { outcome: restart } as const;
  }
  const buildId = yield* Schema.decodeEffect(GuestCoverageBuildIdSchema)(run.runId);
  const catalogBasis = catalogSearchBasisStamp(basis);
  if (prior === undefined && (yield* startBuild(run, owners, buildId, catalogBasis)) === restart) {
    return { outcome: restart } as const;
  }
  const pageOrdinal = previous.traversal?.pageCount ?? 0;
  const productRefs = rows.map(({ productRef }) => productRef);
  const exhausted = Predicate.isTagged(position, terminal);
  const end =
    interval.throughProductId === undefined
      ? { terminal: exhausted }
      : { terminal: exhausted, throughProductId: interval.throughProductId };
  const response = yield* owners.coverage({
    buildId,
    catalogBasis,
    interval:
      'afterProductId' in interval
        ? { ...end, afterProductId: interval.afterProductId, kind: 'after' }
        : { ...end, kind: 'root' },
    pageOrdinal,
    productRefs,
    step: page,
  });
  if (rejectsBuild(response, page)) {
    return { outcome: restart } as const;
  }
  if (response.step !== page || response.outcome !== 'STAGED' || !matchesOwnerPage(response, buildId, pageOrdinal)) {
    return yield* stagingFailure(response);
  }
  const documents = yield* prepareDocuments(run, rows, response);
  const receipt = {
    cursorAfter: {
      coverage: { basis, interval, position },
      fence,
      indexedResourceIds: documents.map(({ ref }) => ref.resourceId),
      observations: discoveryPageObservations(basis, rows),
    },
    documentCount: documents.length,
    fingerprint: coreSearchGenerationPageFingerprint(documents),
    pageIndex: pageOrdinal,
  } satisfies DiscoveryPageReceipt;
  return { documents, outcome: page, receipt } as const;
});

type GenerationRead = Effect.Success<ReturnType<CoreStore['readGenerationForWorker']>>;
const moved = (current: GenerationRead, fence: DiscoveryRunFence) =>
  current.activeRevision !== fence.activeRevision || current.invalidationRevision !== fence.invalidationRevision;

/**
 * Reconcile a rejected positive stage against its write-ahead receipt and fresh Core state. Acceptance is the
 * post-page manifest; an unaccepted page whose begin fences moved can never be staged, so the run restarts.
 */
const reconcileRejectedStage = Effect.fn('CommerceSearch.reconcileRejectedDiscoveryStage')(function* reconcile(
  { context, generationKey }: ClaimedDiscoveryRun,
  core: CoreStore,
  unit: Effect.Success<ReturnType<typeof discoveryProjectionUnit>>,
  fence: DiscoveryRunFence,
  pages: { readonly after: DiscoveryCheckpoint; readonly before: DiscoveryCheckpoint },
  error: CoreSearchProjectionInvalid,
) {
  const fresh = yield* core.readGenerationForWorker(unit, context);
  const { stage: current } = fresh;
  if (current !== undefined && matchesDiscoveryStage(current, pages.after, generationKey)) {
    return current;
  }
  const unaccepted =
    current === undefined ||
    current.generationKey !== generationKey ||
    matchesDiscoveryStage(current, pages.before, generationKey);
  if (unaccepted && moved(fresh, fence)) {
    return restart;
  }
  return yield* error;
});

interface StageCursor {
  readonly checkpoint: DiscoveryCheckpoint;
  readonly pending: DiscoveryPageReceipt | null;
  readonly progress: CoreSearchGenerationProgress;
}

/** A pending legacy page must still reproduce its entire receipt, including the exact document fingerprint. */
const matchesPendingPage = (pending: DiscoveryPageReceipt, receipt: DiscoveryPageReceipt) => {
  const { indexedResourceIds: _ids, ...legacyCursor } = receipt.cursorAfter;
  const expected =
    pending.cursorAfter.indexedResourceIds === undefined ? { ...receipt, cursorAfter: legacyCursor } : receipt;
  return coreSearchStableJson(pending) === coreSearchStableJson(expected);
};

const stagePages = Effect.fn('CommerceSearch.stageDiscoveryPages')(function* stagePages(
  run: ClaimedDiscoveryRun,
  ports: DiscoveryRebuildPorts,
  fence: DiscoveryRunFence,
  initial: StageCursor,
) {
  const { context, generationKey, laneId, runId, runnerId } = run;
  const unit = yield* discoveryProjectionUnit({ laneId, tenantId: context.tenantId });
  type LoopState = StageCursor & { readonly outcome: typeof page | typeof restart | typeof deferred };
  let cursor: LoopState = { ...initial, outcome: page };
  const step = Effect.fn('CommerceSearch.stageDiscoveryPage')(function* stagePage(state: LoopState) {
    const { checkpoint, pending, progress } = state;
    if (yield* run.shouldDefer) {
      return { ...state, outcome: deferred } as const;
    }
    const prepared = yield* preparePage(run, ports.owners, checkpoint, fence);
    if (prepared.outcome === restart) {
      return { ...state, outcome: restart } as const;
    }
    const { documents, receipt } = prepared;
    const next = yield* advanceDiscoveryCheckpoint(checkpoint, receipt);
    if (pending === null) {
      const recorded = yield* ports.state.recordRunPage({ ...receipt, runId, runnerId });
      if (recorded.length !== 1) {
        return yield* unavailable('Discovery page receipt was not written under the run lease');
      }
    } else if (!matchesPendingPage(pending, receipt)) {
      return { ...state, outcome: restart } as const;
    }
    const written =
      documents.length === 0
        ? progress
        : yield* ports.core
            .rebuildGeneration({ ...unit, documents, generationKey, kind: 'stage', page: checkpoint.nextPage }, context)
            .pipe(
              Effect.catchTag('CoreSearchProjectionInvalid', (error) =>
                reconcileRejectedStage(run, ports.core, unit, fence, { after: next, before: checkpoint }, error),
              ),
            );
    if (written === restart) {
      return { ...state, outcome: restart } as const;
    }
    if (!matchesDiscoveryStage(written, next, generationKey)) {
      return yield* invalidDiscoveryRun('Core did not acknowledge the expected discovery page');
    }
    return { checkpoint: next, outcome: page, pending: null, progress: written } as const;
  });
  yield* Effect.whileLoop({
    body: () => step(cursor),
    step: (next) => {
      cursor = next;
    },
    while: () => cursor.outcome === page && !Predicate.isTagged(cursor.checkpoint.traversal?.position, terminal),
  });
  return cursor;
});
const checkOwnerCurrentness = Effect.fn('CommerceSearch.checkDiscoveryOwnerCurrentness')(function* check(
  run: ClaimedDiscoveryRun,
  owners: OwnerSources,
  terminalBasis: CatalogPage['basis'],
  proof: GuestCoverageSeal,
) {
  const now = yield* activationNow;
  if (now >= proof.validUntil.epochMilliseconds) {
    return false;
  }
  const fresh = yield* owners.catalog({ _tag: root, limit: CATALOG_SEARCH_REF_LIMIT, locale: run.slice.languageTag });
  if (!Predicate.isTagged(fresh, page) || 'afterProductId' in fresh.interval || !matchesCatalogScope(fresh, run)) {
    return yield* unavailable('Cannot verify the current Catalog basis for discovery activation');
  }
  if (!sameCatalogSearchBasis(fresh.basis, terminalBasis)) {
    return false;
  }
  const answer = yield* owners.coverage(statusRequest(run.slice, { digest: proof.digest, setId: proof.setId }));
  if (answer.step === statusStep && answer.outcome === 'STALE') {
    return false;
  }
  if (
    answer.step !== statusStep ||
    answer.outcome !== 'CURRENT' ||
    coreSearchStableJson(answer.seal) !== coreSearchStableJson(proof)
  ) {
    return yield* unavailable('Cannot verify the exact Assortment seal for discovery activation');
  }
  const checkedAt = yield* activationNow;
  if (checkedAt < proof.validFrom.epochMilliseconds) {
    return yield* unavailable('The discovery seal activation interval has not started');
  }
  return checkedAt < proof.validUntil.epochMilliseconds;
});

const canCatchUp = (current: GenerationRead, fence: DiscoveryRunFence, generationKey: string, basePageCount: number) =>
  invalidatedSince(current, fence.invalidationRevision) &&
  (current.activeGenerationKey === generationKey ||
    (current.stage?.generationKey === generationKey && current.stage.nextPage === basePageCount));

const readCommittedDiscoveryGeneration = Effect.fn('CommerceSearch.readCommittedDiscoveryGeneration')(
  function* readCommitted(
    run: ClaimedDiscoveryRun,
    core: CoreStore,
    activeRevision: string,
    invalidationRevision: string,
  ) {
    const { context, generationKey, laneId, rebuildVersion } = run;
    const unit = yield* discoveryProjectionUnit({ laneId, tenantId: context.tenantId });
    const committed = yield* core.readGenerationForWorker(unit, context);
    // The publication is immutable. A newer invalidation can never be covered by retrying this seal.
    if (invalidatedSince(committed, invalidationRevision)) {
      return abandoned;
    }
    if (
      committed.activeGenerationKey !== generationKey ||
      committed.rebuildVersion !== rebuildVersion ||
      committed.activeRevision !== activeRevision ||
      committed.invalidationRevision !== invalidationRevision ||
      committed.coveredInvalidationRevision !== invalidationRevision ||
      !committed.coverageVerified
    ) {
      return yield* invalidDiscoveryRun('Committed Core state no longer matches the discovery run');
    }
    return committed;
  },
);

interface Promotion {
  readonly activeRevision: string;
  readonly catalogBasis: CatalogPage['basis'];
  readonly expectedSealRevision: string;
  readonly invalidationRevision: string;
  readonly proof: GuestCoverageSeal;
}

const earliestHorizon = (horizons: readonly DateTime.Utc[]) => {
  let earliest: DateTime.Utc | null = null;
  for (const edge of horizons) {
    if (earliest === null || edge.epochMilliseconds < earliest.epochMilliseconds) {
      earliest = edge;
    }
  }
  return earliest;
};

const applyDiscoveryPublication = Effect.fn('CommerceSearch.applyDiscoveryPublication')(function* apply(
  run: ClaimedDiscoveryRun,
  ports: DiscoveryRebuildPorts,
  { payload, proof }: DiscoveryPublication,
) {
  const claimStatus = yield* ports.readClaimStatus(run);
  if (claimStatus === abandoned) {
    return abandoned;
  }
  const releaseDeadline =
    payload.releaseDeadline === null
      ? null
      : yield* Schema.decodeUnknownEffect(Schema.DateTimeUtcFromString)(payload.releaseDeadline).pipe(
          Effect.mapError((error) => unavailable(`Invalid pinned discovery release deadline: ${String(error)}`)),
        );
  // The pin is emitted by formatIso; reject dates the decoder silently normalizes.
  if (releaseDeadline !== null && DateTime.formatIso(releaseDeadline) !== payload.releaseDeadline) {
    return yield* unavailable('Noncanonical pinned discovery release deadline');
  }
  const laneSeal: LaneSeal = { ...payload, releaseDeadline, runnerId: run.runnerId };
  const published = yield* ports.isLaneSealed(laneSeal);
  if (!published && claimStatus === activated) {
    return yield* unavailable('Activated discovery claim has no matching lane publication');
  }
  // Every unpublished CAS rechecks the exact terminal owner state, even right after a successful Core commit.
  if (!published && !(yield* checkOwnerCurrentness(run, ports.owners, payload.catalogBasis, proof))) {
    return abandoned;
  }
  const committed = yield* readCommittedDiscoveryGeneration(
    run,
    ports.core,
    payload.coreActiveRevision,
    payload.coreInvalidationRevision,
  );
  if (committed === abandoned) {
    return abandoned;
  }
  if (published) {
    return activated;
  }
  const now = yield* activationNow;
  if (
    now < proof.validFrom.epochMilliseconds ||
    now >= proof.validUntil.epochMilliseconds ||
    (releaseDeadline !== null && now >= releaseDeadline.epochMilliseconds)
  ) {
    return abandoned;
  }
  const sealed = yield* Effect.result(ports.state.sealLane(laneSeal));
  if (Result.isSuccess(sealed) && sealed.success.length === 1) {
    return activated;
  }
  if ((yield* ports.readClaimStatus(run)) === abandoned) {
    return abandoned;
  }
  if (Result.isFailure(sealed)) {
    return yield* sealed.failure;
  }
  if (!(yield* ports.isLaneSealed(laneSeal))) {
    return yield* unavailable('Discovery lane seal lost its compare-and-set fence');
  }
  return activated;
});

/**
 * Stage the seal an activation publishes on the lane before Core activates it: a read that finds the new generation
 * active before the seal serves this successor instead of the lane's previous seal.
 */
const stageDiscoverySuccessor = Effect.fn('CommerceSearch.stageDiscoverySuccessor')(function* stage(
  run: ClaimedDiscoveryRun,
  ports: DiscoveryRebuildPorts,
  { activeRevision, catalogBasis, expectedSealRevision, invalidationRevision, proof }: Promotion,
) {
  const deadline = earliestHorizon(yield* ports.readReleaseHorizons(run, catalogBasis, proof));
  const staged = yield* ports.state.stageLaneSuccessor({
    analyzerIdentity: run.analyzerIdentity,
    attributeRoleBindings: run.attributeRoleBindings,
    catalogBasis,
    classificationBasis: proof.classificationBasis,
    coreActiveRevision: activeRevision,
    coreInvalidationRevision: invalidationRevision,
    coverageDigest: proof.digest,
    coverageSetId: proof.setId,
    expectedSealRevision,
    generationKey: run.generationKey,
    laneId: run.laneId,
    policyEpoch: proof.policyEpoch,
    releaseDeadline: deadline,
    runnerId: run.runnerId,
    sliceBasisKey: proof.sliceBasisKey,
    validFrom: DateTime.formatIso(proof.validFrom),
    validUntil: DateTime.formatIso(proof.validUntil),
  });
  if (staged.length !== 1) {
    return yield* unavailable('Discovery lane successor lost its compare-and-set fence');
  }
  return staged;
});

const publishDiscoveryRun = Effect.fn('CommerceSearch.publishDiscoveryRun')(function* publish(
  run: ClaimedDiscoveryRun,
  ports: DiscoveryRebuildPorts,
  { activeRevision, catalogBasis, expectedSealRevision, invalidationRevision, proof }: Promotion,
) {
  // Horizons first, then the committed pair: both are read before the publication is pinned.
  const [horizons, committed] = yield* Effect.all(
    [
      ports.readReleaseHorizons(run, catalogBasis, proof),
      readCommittedDiscoveryGeneration(run, ports.core, activeRevision, invalidationRevision),
    ],
    { concurrency: 1 },
  );
  if (committed === abandoned) {
    return abandoned;
  }
  const deadline = earliestHorizon(horizons);
  const publication = {
    payload: {
      analyzerIdentity: run.analyzerIdentity,
      attributeRoleBindings: run.attributeRoleBindings,
      catalogBasis,
      classificationBasis: proof.classificationBasis,
      coreActiveRevision: committed.activeRevision,
      coreInvalidationRevision: committed.invalidationRevision,
      coverageDigest: proof.digest,
      coverageSetId: proof.setId,
      expectedSealRevision,
      laneId: run.laneId,
      policyEpoch: proof.policyEpoch,
      releaseDeadline: deadline === null ? null : DateTime.formatIso(deadline),
      sliceBasisKey: proof.sliceBasisKey,
      validFrom: DateTime.formatIso(proof.validFrom),
      validUntil: DateTime.formatIso(proof.validUntil),
    },
    proof,
  } satisfies DiscoveryPublication;
  yield* ports.pinPublication(run, publication);
  return yield* applyDiscoveryPublication(run, ports, publication);
});

const sealDiscoveryBase = Effect.fn('CommerceSearch.sealDiscoveryBase')(function* sealDiscoveryBase(
  run: ClaimedDiscoveryRun,
  ports: DiscoveryRebuildPorts,
  checkpoint: DiscoveryCheckpoint,
  progress: CoreSearchGenerationProgress | undefined,
  base?: DiscoveryActivationRunEvidence,
) {
  const { context, generationKey, runId, slice } = run;
  const { traversal } = checkpoint;
  if (traversal === undefined || !Predicate.isTagged(traversal.position, terminal)) {
    return yield* invalidDiscoveryRun('Discovery run is missing its terminal traversal');
  }
  const buildId = yield* Schema.decodeEffect(GuestCoverageBuildIdSchema)(runId);
  const catalogBasis = catalogSearchBasisStamp(traversal.basis);
  let evidence = base;
  if (evidence === undefined) {
    if (progress === undefined || !matchesDiscoveryStage(progress, checkpoint, generationKey)) {
      return yield* invalidDiscoveryRun('Discovery activation has unacknowledged positive pages');
    }
    const sealRequest = { buildId, catalogBasis, pageCount: traversal.pageCount, step: seal } as const;
    const { throughProductId } = traversal.interval;
    const result = yield* ports.owners.coverage(
      throughProductId === undefined ? sealRequest : { ...sealRequest, throughProductId },
    );
    if (rejectsBuild(result, seal)) {
      return abandoned;
    }
    if (result.step !== seal || result.outcome !== 'SEALED' || result.seal.catalogBasis !== catalogBasis) {
      return yield* unavailable('Assortment did not seal the completed discovery run');
    }
    evidence = {
      build: { buildId, result },
      catalogTraversal: traversal,
      scope: { sellingLegalEntityId: run.sellingLegalEntityId, tenantId: context.tenantId },
      slice,
      stage: {
        acknowledgedFingerprint: progress.digest,
        expectedDocumentCount: checkpoint.documentCount,
        expectedFingerprint: checkpoint.digest,
        expectedPageCount: checkpoint.nextPage,
        progress,
      },
    };
    yield* ports.pinBase(run, evidence);
  }
  if (
    evidence.build.buildId !== buildId ||
    evidence.build.result.seal.catalogBasis !== catalogBasis ||
    coreSearchStableJson(evidence.catalogTraversal) !== coreSearchStableJson(traversal) ||
    !matchesDiscoveryStage(evidence.stage.progress, checkpoint, generationKey)
  ) {
    return yield* invalidDiscoveryRun('Saved discovery build does not match the acknowledged base');
  }
  return { evidence, traversal: { ...traversal, position: traversal.position } };
});

const activateDiscoveryRun = Effect.fn('CommerceSearch.activateDiscoveryRun')(function* activateDiscoveryRun(
  run: ClaimedDiscoveryRun,
  ports: DiscoveryRebuildPorts,
  fence: DiscoveryRunFence,
  checkpoint: DiscoveryCheckpoint,
  progress: CoreSearchGenerationProgress | undefined,
  base?: DiscoveryActivationRunEvidence,
) {
  const { context, generationKey, laneId, rebuildVersion, runId, runnerId, slice } = run;
  const identity = { generationKey, laneId, rebuildVersion };
  // A read-back stage carries the current serving revision, not the acknowledged begin fence.
  const acknowledged = progress === undefined ? undefined : { ...progress, activeRevision: fence.activeRevision };
  const sealed = yield* sealDiscoveryBase(run, ports, checkpoint, acknowledged, base);
  if (sealed === abandoned) {
    return abandoned;
  }
  const unit = yield* discoveryProjectionUnit({ laneId, tenantId: context.tenantId });
  const { evidence, traversal } = sealed;
  const proof = evidence.build.result.seal;
  const baseEvidence = evidence;
  const catchUp = Effect.fn('CommerceSearch.catchUpCompletedDiscoveryRun')(function* catchUp() {
    // A company lane is never patched forward: it is rebuilt against a fresh seal of its own company.
    if (ports.catchUp === undefined || slice.channel !== 'B2C') {
      return abandoned;
    }
    const resume = yield* ports.readCatchUp(run);
    const input = {
      context,
      document: run.document,
      evidence: baseEvidence,
      expectedActiveRevision: fence.activeRevision,
      expectedInvalidationRevision: fence.invalidationRevision,
      generationKey: baseEvidence.stage.progress.generationKey,
      laneId,
      observations: checkpoint.observations,
      profileFingerprint: run.document.binding.fingerprint,
      rebuildVersion,
      runId,
      runnerId,
      sealRevision: fence.sealRevision,
      slice,
      unit,
    };
    const outcome = yield* catchUpDiscoveryLane(
      Option.isSome(resume) ? { ...input, resume: resume.value } : input,
      ports.catchUp,
    );
    if (!('progress' in outcome)) {
      return Predicate.isTagged(outcome, deferred) ? deferred : abandoned;
    }
    if (
      outcome.progress.status !== 'active' ||
      outcome.progress.generationKey !== generationKey ||
      outcome.progress.nextPage !== checkpoint.nextPage ||
      outcome.seal.catalogBasis !== catalogSearchBasisStamp(outcome.catalogBasis)
    ) {
      return yield* invalidDiscoveryRun('Covered promotion did not match the sealed discovery run');
    }
    return yield* publishDiscoveryRun(run, ports, {
      activeRevision: outcome.progress.activeRevision,
      catalogBasis: outcome.catalogBasis,
      expectedSealRevision: outcome.expectedSealRevision,
      invalidationRevision: outcome.coveredInvalidationRevision,
      proof: outcome.seal,
    });
  });
  const ordinary = {
    activeRevision: (BigInt(fence.activeRevision) + 1n).toString(),
    catalogBasis: traversal.basis,
    expectedSealRevision: fence.sealRevision,
    invalidationRevision: fence.invalidationRevision,
    proof,
  } satisfies Promotion;
  const latest = yield* ports.core.readGenerationForWorker(unit, context);
  if (latest.activeGenerationKey === generationKey && latest.invalidationRevision === fence.invalidationRevision) {
    return yield* publishDiscoveryRun(run, ports, ordinary);
  }
  if (moved(latest, fence)) {
    if (!canCatchUp(latest, fence, generationKey, checkpoint.nextPage)) {
      return abandoned;
    }
    return yield* catchUp();
  }
  if (latest.stage === undefined || !matchesDiscoveryStage(latest.stage, checkpoint, generationKey)) {
    return abandoned;
  }
  const coverage = yield* encodeDiscoveryLaneCoverage({
    _tag: 'commerce_search_discovery_lane_v1',
    catalogReceipt: traversal,
    coveredInvalidationRevision: fence.invalidationRevision,
    digest: checkpoint.digest,
    documentCount: checkpoint.documentCount,
    generationKey,
    laneId,
    profileFingerprint: run.document.binding.fingerprint,
    rebuildVersion,
    seal: proof,
  });
  yield* stageDiscoverySuccessor(run, ports, ordinary);
  const promotion = yield* ports
    .withActivationEvidence(
      identity,
      evidence,
      ports.core.rebuildGeneration(
        {
          ...unit,
          coverage,
          expectedActiveRevision: fence.activeRevision,
          expectedDigest: checkpoint.digest,
          expectedDocumentCount: checkpoint.documentCount,
          expectedInvalidationRevision: fence.invalidationRevision,
          generationKey,
          kind: 'activate',
        },
        context,
      ),
    )
    .pipe(
      Effect.catchTag(
        'CoreSearchProjectionInvalid',
        Effect.fnUntraced(function* rejected(error) {
          const after = yield* ports.core.readGenerationForWorker(unit, context);
          if (moved(after, fence) && after.activeGenerationKey !== generationKey) {
            if (!canCatchUp(after, fence, generationKey, checkpoint.nextPage)) {
              return abandoned;
            }
            return yield* catchUp();
          }
          if (!(yield* checkOwnerCurrentness(run, ports.owners, traversal.basis, proof))) {
            return abandoned;
          }
          return yield* error;
        }),
      ),
    );
  if (promotion === abandoned || promotion === activated || promotion === deferred) {
    return promotion;
  }
  if (
    promotion.status !== 'active' ||
    promotion.generationKey !== generationKey ||
    promotion.nextPage !== checkpoint.nextPage ||
    promotion.digest !== checkpoint.digest ||
    promotion.documentCount !== checkpoint.documentCount ||
    promotion.activeRevision !== ordinary.activeRevision
  ) {
    return yield* invalidDiscoveryRun('Core did not activate the sealed discovery generation');
  }
  return yield* publishDiscoveryRun(run, ports, ordinary);
});

const continueDiscoveryStage = Effect.fn('CommerceSearch.continueDiscoveryStage')(function* continueDiscoveryStage(
  run: ClaimedDiscoveryRun,
  ports: DiscoveryRebuildPorts,
  fence: DiscoveryRunFence,
  current: GenerationRead,
  saved: Effect.Success<ReturnType<typeof readDiscoveryCheckpoint>>,
) {
  const { context, generationKey, laneId, rebuildVersion } = run;
  const unit = yield* discoveryProjectionUnit({ laneId, tenantId: context.tenantId });
  let { checkpoint } = saved;
  let progress = current.stage;
  if (saved.tail === undefined) {
    const sameStage = current.stage?.generationKey === generationKey;
    if (!sameStage && (yield* run.shouldDefer)) {
      return deferred;
    }
    const begun = yield* ports.core
      .rebuildGeneration(
        {
          ...unit,
          expectedActiveRevision: fence.activeRevision,
          expectedInvalidationRevision: fence.invalidationRevision,
          generationKey,
          kind: 'begin',
          rebuildVersion,
        },
        context,
      )
      .pipe(
        Effect.catchTag('CoreSearchProjectionInvalid', (error) =>
          sameStage ? Effect.succeed<typeof abandoned>(abandoned) : Effect.fail(error),
        ),
      );
    if (begun === abandoned) {
      return abandoned;
    }
    progress = begun;
  }
  if (progress === undefined) {
    return abandoned;
  }
  if (!matchesDiscoveryStage(progress, checkpoint, generationKey)) {
    if (saved.tail === undefined || !matchesDiscoveryStage(progress, saved.beforeTail, generationKey)) {
      return abandoned;
    }
    checkpoint = saved.beforeTail;
  }
  const staged = yield* stagePages(run, ports, fence, {
    checkpoint,
    pending: checkpoint === saved.checkpoint ? null : (saved.tail ?? null),
    progress,
  });
  if (staged.outcome === restart) {
    return abandoned;
  }
  if (staged.outcome === deferred) {
    return deferred;
  }
  return staged;
});

/** The class and owner of one failed attempt; a failure that is not an owner's declared one is UNKNOWN. */
export interface RunStall {
  readonly code: RunStallCode;
  readonly owner: Option.Option<RunStallOwner>;
}

// It shares the tag of every projection unavailability, so its own fields tell it apart.
const isOwnerFailure = Schema.is(Schema.Struct(DiscoveryOwnerUnavailable.fields));
const stallOf = (failure: Effect.Error<ReturnType<typeof advanceRun>>): RunStall =>
  isOwnerFailure(failure)
    ? { code: failure.failure, owner: Option.some(failure.owner) }
    : { code: 'UNKNOWN', owner: Option.none() };

/** Work on one already claimed lane; the delivery owns allocating versions, claiming and scheduling continuation. */
const advanceRun = Effect.fn('CommerceSearch.resumeDiscoveryRun')(function* resume(
  run: ClaimedDiscoveryRun,
  ports: DiscoveryRebuildPorts,
) {
  const { context, generationKey, laneId, runId, runnerId } = run;
  const unit = yield* discoveryProjectionUnit({ laneId, tenantId: context.tenantId });
  const finish = Effect.fnUntraced(function* finishRun(status: typeof abandoned | typeof activated) {
    const current = yield* ports.readClaimStatus(run);
    if (current === abandoned) {
      return abandoned;
    }
    if (current === activated && status === abandoned) {
      return yield* invalidDiscoveryRun('A superseded replay cannot abandon an activated discovery run');
    }
    const result = yield* Effect.result(ports.state.finishRun({ runId, runnerId, status }));
    if (Result.isSuccess(result) && result.success.length === 1 && result.success[0]?.applied === true) {
      return status;
    }
    const claimStatus = yield* ports.readClaimStatus(run);
    if (claimStatus === abandoned || (status === activated && claimStatus === activated)) {
      return claimStatus;
    }
    return yield* Result.isFailure(result) ? result.failure : unavailable('Discovery run lease was lost');
  });
  const claimStatus = yield* ports.readClaimStatus(run);
  if (claimStatus === abandoned) {
    return abandoned;
  }
  const publication = yield* ports.readPublication(run);
  if (Option.isSome(publication)) {
    return yield* finish(yield* applyDiscoveryPublication(run, ports, publication.value));
  }
  if (claimStatus === activated) {
    return yield* unavailable('Activated discovery claim has no pinned publication');
  }
  const [current, saved] = yield* Effect.all(
    [
      ports.core.readGenerationForWorker(unit, context),
      ports.readPages(runId).pipe(Effect.flatMap(readDiscoveryCheckpoint)),
    ],
    { concurrency: 2 },
  );
  const fence = saved.fence ?? {
    activeRevision: current.activeRevision,
    invalidationRevision: current.invalidationRevision,
    sealRevision: run.sealRevision,
  };
  const alreadyActive = current.activeGenerationKey === generationKey;
  const complete = Predicate.isTagged(saved.checkpoint.traversal?.position, terminal);
  const base = complete ? Option.getOrUndefined(yield* ports.readBase(run)) : undefined;
  if (alreadyActive || moved(current, fence) || base !== undefined) {
    if (
      !complete ||
      (base === undefined &&
        (current.stage === undefined || !matchesDiscoveryStage(current.stage, saved.checkpoint, generationKey)))
    ) {
      return yield* finish(abandoned);
    }
    const completed = yield* activateDiscoveryRun(run, ports, fence, saved.checkpoint, current.stage, base);
    return completed === deferred ? deferred : yield* finish(completed);
  }
  const staged = yield* continueDiscoveryStage(run, ports, fence, current, saved);
  if (staged === abandoned) {
    return yield* finish(abandoned);
  }
  if (staged === deferred) {
    return deferred;
  }
  const { checkpoint, progress } = staged;
  const completed = yield* activateDiscoveryRun(run, ports, fence, checkpoint, progress);
  return completed === deferred ? deferred : yield* finish(completed);
});

/** A failed attempt also records why the run stalls; that record never changes the attempt's own failure. */
export const resumeDiscoveryRun = (run: ClaimedDiscoveryRun, ports: DiscoveryRebuildPorts) =>
  advanceRun(run, ports).pipe(Effect.tapError((failure) => ports.recordStall(run.runId, stallOf(failure))));
