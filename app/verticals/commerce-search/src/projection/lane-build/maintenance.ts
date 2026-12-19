import type { CoreSearchProjectionInvalid, ScopedRoutineInvoker } from '@app/core-runtime';
import { CatalogSearchDocDigestSchema } from '@app/catalog-selection-contracts/catalog-search-facts';
import {
  CatalogSearchProductRefSchema,
  sameCatalogSearchBasis,
} from '@app/catalog-selection-contracts/catalog-search-basis';
import { Clock, Effect, Option, Predicate, Result, Schema } from 'effect';

import { RequestSearchProjectionWorkResultSchema } from '../../../shared/actions/request-search-projection-work.ts';
import type { RequestSearchProjectionWorkPayload } from '../../../shared/actions/request-search-projection-work.ts';
import { DiscoveryRevisionSchema } from '../run/activation-proof.ts';
import { discoveryGenerationReadRegistration, discoveryProjectionUnit } from '../run/registration.ts';
import type { GuestDiscoverySources as Owners } from '../owner-sources/clients.ts';
import {
  DiscoveryLaneEvidenceKeySchema,
  DiscoveryLaneIdSchema,
  readReconcileLanes,
  readReconcileSchedule,
  requestLaneRebuild,
  writeReconcilePass,
} from '../run/run-state.ts';
import type { ReconcileLaneRow, RunState } from '../run/run-state.ts';
import type { RunStateService } from '../run/run-state-service.ts';
import { coverageSliceOf, statusRequest } from '../slice/coverage.ts';
import type { DiscoveryCoverageSlice } from '../slice/coverage.ts';
import { reconcileDiscoveryLanes } from '../runner/reconcile.ts';
import type {
  DiscoveryReconciliationLane,
  DiscoveryReconciliationPorts,
  ReconciliationPass,
} from '../runner/reconcile.ts';
import type { RunnerSteps } from '../runner/run.ts';

import { laneUnavailable } from './build.ts';
import type { DeliveryLanes } from './live.ts';

type Unavailable = ReturnType<typeof laneUnavailable>;
type StepInput = Parameters<RunnerSteps<never>['reconcile']>[0];
type WithLease = StepInput['withLease'];

const strict = { onExcessProperty: 'error' } as const;
/** Every failure of a durable step is a retryable unavailable for the runner; the cause keeps the detail. */
const asUnavailable =
  (reason: string) =>
  (cause: unknown): Unavailable =>
    laneUnavailable(reason, cause);

const ReconciliationPassSchema = Schema.Struct({
  enrolledExpiries: Schema.Array(
    Schema.Struct({
      edge: Schema.Literals(['RELEASE', 'SEAL']),
      endMs: Schema.Number,
      laneId: DiscoveryLaneIdSchema,
    }),
  ),
  nextPassMs: Schema.Number,
  noticeGeneration: Schema.String,
  remaining: Schema.Array(
    Schema.Struct({
      digestSplit: Schema.optionalKey(Schema.Struct({ endOffset: Schema.Number, limit: Schema.Number })),
      evidenceKey: Schema.optionalKey(DiscoveryLaneEvidenceKeySchema),
      laneId: DiscoveryLaneIdSchema,
      offset: Schema.Number,
      rebuildEvidenceKey: Schema.optionalKey(DiscoveryLaneEvidenceKeySchema),
      refreshStamps: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  requestIds: Schema.Array(RequestSearchProjectionWorkResultSchema.fields.requestId),
});
const encodePass = Schema.encodeUnknownEffect(ReconciliationPassSchema);
const decodePass = Schema.decodeUnknownEffect(ReconciliationPassSchema, strict);

/** One leased seller transaction; every failure of the work is unavailable. */
const leasedInvoker =
  (withLease: WithLease, reason: string) =>
  <A, E>(work: (invoker: ScopedRoutineInvoker) => Effect.Effect<A, E>): Effect.Effect<A, Unavailable> =>
    withLease((scope) => work(scope.routineInvoker)).pipe(Effect.mapError(asUnavailable(reason)));

const laneSlice = (row: ReconcileLaneRow) =>
  coverageSliceOf({ ...row, counterpartyId: Option.getOrNull(row.counterpartyId) }).pipe(
    Effect.mapError((cause) => laneUnavailable('The serving lane is not a coverage slice', cause)),
  );

const reconciliationLane = (row: ReconcileLaneRow) =>
  laneSlice(row).pipe(
    Effect.map((slice): DiscoveryReconciliationLane => {
      const lane = {
        catalogBasis: row.catalogBasis,
        coverage: statusRequest(slice, { digest: row.coverageDigest, setId: row.coverageSetId }),
        evidenceKey: row.evidenceKey,
        laneId: row.laneId,
        slice,
        sliceBasisKey: row.sliceBasisKey,
        validUntilMs: Number(row.validUntilMs),
      } as const;
      return Option.match(row.releaseDeadlineMs, {
        onNone: () => lane,
        onSome: (deadline) => ({ ...lane, releaseDeadlineMs: Number(deadline) }),
      });
    }),
  );

const firstPass = (noticeGeneration: string): ReconciliationPass => ({
  enrolledExpiries: [],
  nextPassMs: 0,
  noticeGeneration,
  remaining: [],
  requestIds: [],
});

/** The stored pass, the serving lanes and the notice generation, read in one leased transaction. */
const readSchedule = Effect.fn('CommerceSearch.readReconciliationSchedule')(function* readSchedule(
  withLease: WithLease,
  runnerId: string,
) {
  const { lanes, schedule } = yield* leasedInvoker(
    withLease,
    'The reconciliation schedule is unavailable',
  )((invoker) =>
    Effect.all(
      { lanes: readReconcileLanes(invoker), schedule: readReconcileSchedule(invoker, runnerId) },
      { concurrency: 1 },
    ),
  );
  const pass = yield* Option.match(schedule.pass, {
    onNone: () => Effect.succeed(firstPass(schedule.noticeGeneration)),
    onSome: (stored) =>
      decodePass(stored).pipe(
        Effect.mapError((cause) => laneUnavailable('The stored reconciliation pass is malformed', cause)),
      ),
  });
  return {
    lanes: yield* Effect.forEach(lanes, reconciliationLane, { concurrency: 1 }),
    noticeGeneration: schedule.noticeGeneration,
    pass,
  };
});

const writePass = Effect.fn('CommerceSearch.writeReconciliationPass')(function* writePass(
  withLease: WithLease,
  write: { readonly dueAtMs: number; readonly pass: ReconciliationPass; readonly runnerId: string },
) {
  const stored = yield* encodePass(write.pass).pipe(
    Effect.mapError((cause) => laneUnavailable('The reconciliation pass cannot be stored', cause)),
  );
  return yield* leasedInvoker(
    withLease,
    'The reconciliation pass could not be written',
  )((invoker) =>
    writeReconcilePass(invoker, {
      dueAtMs: write.dueAtMs,
      observedNoticeGeneration: write.pass.noticeGeneration,
      pass: stored,
      runnerId: write.runnerId,
    }),
  );
});

const requestRebuild = Effect.fn('CommerceSearch.requestReconciledLaneRebuild')(function* requestRebuild(
  withLease: WithLease,
  request: { readonly lane: DiscoveryReconciliationLane; readonly runnerId: string },
) {
  const { lane, runnerId } = request;
  const requested = yield* leasedInvoker(
    withLease,
    'The lane rebuild could not be queued',
  )((invoker) => requestLaneRebuild(invoker, { evidenceKey: lane.evidenceKey, laneId: lane.laneId, runnerId }));
  return requested ? yield* Effect.void : yield* laneUnavailable('The lane moved before its rebuild was queued');
});

type ReconciliationDelivery = Pick<DeliveryLanes, 'companies' | 'context' | 'owners' | 'seller' | 'stores'>;

/**
 * The owner stamps of a lane, each from its own audience's owner: the Guest lane asks the Guest slice basis and the
 * Guest coverage build, a company lane the B2B slice basis of its tuple and its own company's coverage build.
 */
const laneOwners = ({ companies, owners }: Pick<ReconciliationDelivery, 'companies' | 'owners'>) =>
  ({
    catalog: owners.catalog,
    coverage: (request) =>
      request.slice.channel === 'B2C'
        ? owners.coverage({ ...request, slice: request.slice })
        : companies.coverage({ ...request, slice: request.slice }),
    sliceBasis: (slice: DiscoveryCoverageSlice) =>
      slice.channel === 'B2C'
        ? owners.sliceBasis(slice)
        : companies.sliceBasis({
            channel: 'B2B',
            languageTag: slice.languageTag,
            marketId: slice.marketId,
            storefrontAppId: slice.storefrontAppId,
          }),
  }) satisfies DiscoveryReconciliationPorts['owners'];

const decodePin = Schema.decodeUnknownEffect(
  Schema.Tuple([DiscoveryRevisionSchema, DiscoveryRevisionSchema, DiscoveryRevisionSchema]),
  strict,
);
const decodeDocuments = Schema.decodeUnknownOption(
  Schema.Array(
    Schema.Struct({
      docDigest: CatalogSearchDocDigestSchema,
      ref: CatalogSearchProductRefSchema,
    }),
  ),
  strict,
);

/** The seal fences the rebuild request; Core pins each page to both generation revisions. */
const readDigests = Effect.fn('CommerceSearch.readServingDigests')(function* readDigests(
  delivery: ReconciliationDelivery,
  lane: DiscoveryReconciliationLane,
  offset: number,
  limit: number,
) {
  const { tenantId } = delivery.seller;
  if (lane.catalogBasis.tenantId !== tenantId) {
    return yield* laneUnavailable('The serving lane belongs to another tenant');
  }
  const {
    core,
    pin: [, expectedActiveRevision, expectedInvalidationRevision],
    unit,
  } = yield* Effect.all(
    {
      core: delivery.stores.forRegistration(discoveryGenerationReadRegistration),
      pin: decodePin(lane.evidenceKey.split(':')).pipe(Effect.mapError(asUnavailable('Invalid serving lane evidence'))),
      unit: discoveryProjectionUnit({ laneId: lane.laneId, tenantId }).pipe(
        Effect.mapError(asUnavailable('Invalid serving lane identity')),
      ),
    },
    { concurrency: 3 },
  );
  const page = yield* core
    .readRebuildPageForWorker(
      { expectedActiveRevision, expectedInvalidationRevision, limit, offset, unit },
      delivery.context,
    )
    .pipe(Effect.mapError(asUnavailable('Cannot read serving document digests')));
  if (page === 'drift') {
    return 'drift' as const;
  }
  const documents = decodeDocuments(
    page.map(({ resourceId, sourceRevision }) => ({
      docDigest: sourceRevision,
      ref: {
        moduleId: 'commerce.catalog',
        resourceId,
        resourceType: 'commerce.catalog.product',
        tenantId,
      },
    })),
  );
  return Option.getOrElse(documents, () => 'drift' as const);
});

/** Compare owner stamps, then verify every serving document against Catalog before completing the pass. */
export const reconcileStep =
  (
    delivery: ReconciliationDelivery,
    maintainCompanies: (input: Pick<StepInput, 'deadlineMs' | 'withLease'>) => Effect.Effect<void>,
  ) =>
  ({ deadlineMs, requests, runnerId, withLease }: StepInput) => {
    const ports: DiscoveryReconciliationPorts = {
      maintainCompanies: maintainCompanies({ deadlineMs, withLease }),
      owners: laneOwners(delivery),
      readDigests: (lane, offset, limit) => readDigests(delivery, lane, offset, limit),
      readSchedule: () => readSchedule(withLease, runnerId),
      requestRebuild: (lane) => requestRebuild(withLease, { lane, runnerId }),
      writePass: (pass, dueAtMs) => writePass(withLease, { dueAtMs, pass, runnerId }),
    };
    return reconcileDiscoveryLanes({ deadlineMs, requests }, ports);
  };

/** True only when Catalog proves the lane's basis moved; an unavailable or foreign answer proves nothing. */
const catalogMoved = Effect.fn('CommerceSearch.servingLaneCatalogMoved')(function* catalogMoved(
  owners: Owners,
  lane: ReconcileLaneRow,
) {
  const answer = yield* Effect.option(owners.catalog({ _tag: 'ROOT', limit: 1, locale: lane.catalogBasis.locale }));
  return Option.exists(
    answer,
    (page) =>
      Predicate.isTagged(page, 'PAGE') &&
      page.basis.tenantId === lane.catalogBasis.tenantId &&
      !sameCatalogSearchBasis(page.basis, lane.catalogBasis),
  );
});

const queueRebuild = (withLease: WithLease, request: { readonly lane: ReconcileLaneRow; readonly runnerId: string }) =>
  leasedInvoker(
    withLease,
    'The serving lane rebuild could not be queued',
  )((invoker) =>
    requestLaneRebuild(invoker, {
      evidenceKey: request.lane.evidenceKey,
      laneId: request.lane.laneId,
      runnerId: request.runnerId,
    }),
  );

/**
 * Serving catch-up on every wake: one Catalog basis read per serving lane. A moved basis queues a REBUILD of
 * that lane under its current evidence, so a Catalog change reaches the storefront at the next turn instead of
 * the next periodic pass. A lane that moved on meanwhile needs no request; an unavailable Catalog proves nothing.
 */
export const catchUpStep = (owners: Owners): RunnerSteps<Unavailable>['catchUp'] =>
  Effect.fn('CommerceSearch.catchUpServingLanes')(function* catchUp({ deadlineMs, runnerId, withLease }: StepInput) {
    const lanes = yield* leasedInvoker(withLease, 'The serving lanes are unavailable')(readReconcileLanes);
    const moved = yield* Effect.forEach(
      lanes,
      (lane) =>
        Clock.currentTimeMillis.pipe(
          Effect.flatMap((now) => (now < deadlineMs ? catalogMoved(owners, lane) : Effect.succeed(false))),
        ),
      { concurrency: 1 },
    );
    yield* Effect.forEach(
      lanes.filter((_lane, index) => moved[index] === true),
      (lane) => queueRebuild(withLease, { lane, runnerId }),
      { concurrency: 1, discard: true },
    );
    return { pending: false };
  });

const installFence =
  (withLease: WithLease, state: { readonly runnerId: string; readonly runState: RunStateService['Service'] }) =>
  (requestId: string) =>
    withLease((scope) =>
      state.runState.forScope(scope.routineInvoker, { runnerId: state.runnerId }).recoverSeller({ requestId }),
    ).pipe(Effect.mapError(asUnavailable('The recovery fence could not be installed')));

/**
 * A RECOVER fences the seller: one short transaction per request installs the next recovery epoch, which
 * closes every serving lane and abandons every open run. The lane build of the same turn then rebuilds every
 * slice left without a serving lane under the new epoch.
 */
export const recoverStep = (runState: RunStateService['Service']): RunnerSteps<Unavailable>['recover'] =>
  Effect.fn('CommerceSearch.recoverDiscoverySeller')(function* recover({ requests, runnerId, withLease }: StepInput) {
    const requestIds = new Set(
      requests.flatMap(({ request, requestId }) => (request.kind === 'RECOVER' ? [requestId] : [])),
    );
    if (requestIds.size === 0) {
      return { pending: false };
    }
    yield* Effect.forEach(requestIds, installFence(withLease, { runnerId, runState }), {
      concurrency: 1,
      discard: true,
    });
    return { pending: false, recoveryFenceCommitted: true };
  });

type StoredSlices = Effect.Success<ReturnType<RunState['readSlices']>>;

/** Customer Context decides one RETIRE: true while the owner cannot answer, so the request stays queued. */
const retireTuple = Effect.fn('CommerceSearch.retireDiscoveryTuple')(function* retireTuple(
  owners: Owners,
  retirement: {
    readonly lease: <A, E>(work: (state: RunState) => Effect.Effect<A, E>) => Effect.Effect<A, Unavailable>;
    readonly request: RequestSearchProjectionWorkPayload;
    readonly slices: StoredSlices;
  },
) {
  const { lease, request, slices } = retirement;
  const slice = slices.find(
    ({ key, retired }) =>
      !retired &&
      key.subjectClass === 'GUEST' &&
      key.languageTag === request.languageTag &&
      key.marketId === request.marketId &&
      key.storefrontAppId === request.storefrontAppId,
  );
  if (slice === undefined) {
    return false;
  }
  const basis = yield* Effect.result(
    owners.sliceBasis({
      channel: 'B2C',
      languageTag: request.languageTag,
      marketId: request.marketId,
      storefrontAppId: request.storefrontAppId,
    }),
  );
  if (Result.isFailure(basis) || basis.success.outcome === 'UNAVAILABLE') {
    return true;
  }
  if (basis.success.outcome === 'NOT_APPLICABLE') {
    // No row means the slice is no longer live: it was retired already.
    yield* lease((state) => state.retireSlice({ sliceId: slice.sliceId }));
  }
  return false;
});

/** How soon a reclamation pass that could not even read or record its lanes is tried again. */
const RECLAIM_RETRY_MS = 30_000;

/**
 * A RETIRE asks to check one tuple's Guest slice. Customer Context decides: NOT_APPLICABLE retires the live slice and
 * its lanes (queries stop serving it at once), an unavailable owner keeps the request, and an eligible tuple keeps
 * serving. A tuple without a live slice is already retired. The company slices of the tuple follow the B2B basis and
 * enrolment at every reconciliation pass.
 *
 * Every turn then reclaims the Core units of the seller's retired lanes, Guest and company alike, whichever step retired
 * them. It settles no request: it only asks for the wake its unfinished or backing-off lanes need. A pass that fails as
 * a whole (its lanes could not be read or recorded) is logged and tried again shortly.
 */
export const retireStep = (
  runState: RunStateService['Service'],
  owners: Owners,
  reclaim: (input: StepInput) => Effect.Effect<Option.Option<number>, Unavailable | CoreSearchProjectionInvalid>,
): RunnerSteps<Unavailable>['retire'] =>
  Effect.fn('CommerceSearch.retireDiscoveryTuples')(function* retire(input: StepInput) {
    const { requests, runnerId, withLease } = input;
    const retirements = requests.flatMap(({ request }) => (request.kind === 'RETIRE' ? [request] : []));
    const lease = <A, E>(work: (state: RunState) => Effect.Effect<A, E>) =>
      withLease((scope) => work(runState.forScope(scope.routineInvoker, { runnerId }))).pipe(
        Effect.mapError(asUnavailable('Retirement failed')),
      );
    let pending = false;
    if (retirements.length > 0) {
      const slices = yield* lease((state) => state.readSlices());
      const outcomes = yield* Effect.forEach(
        retirements,
        (request) => retireTuple(owners, { lease, request, slices }),
        { concurrency: 1 },
      );
      pending = outcomes.some(Boolean);
    }
    const wake = yield* reclaim(input).pipe(
      Effect.catch((error) =>
        Effect.logWarning('commerce-search.lane-reclamation-pass-failed').pipe(
          Effect.annotateLogs({ reason: error.reason }),
          Effect.andThen(Clock.currentTimeMillis),
          Effect.map((now) => Option.some(now + RECLAIM_RETRY_MS)),
        ),
      ),
    );
    return Option.match(wake, { onNone: () => ({ pending }), onSome: (wakeAtMs) => ({ pending, wakeAtMs }) });
  });
