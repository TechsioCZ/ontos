import {
  GuestCoverageBuildIdSchema,
  GuestCoverageBuildResponseSchema,
  GuestCoverageSealSchema,
} from '@app/assortment-contracts/guest-discovery-coverage';
import {
  CatalogSearchBasisSchema,
  CatalogSearchPageCoverageSchema,
  sameCatalogSearchBasis,
} from '@app/catalog-selection-contracts/catalog-search-basis';
import {
  CoreSearchGenerationProgressSchema,
  CoreSearchProjectionUnitSchema,
  resolveCoreSearchStructuredProfile,
} from '@app/core-runtime';
import type { OutboxWorkerHandlerContext } from '@app/core-runtime';
import { Clock, Context, DateTime, Effect, Option, Predicate, Result, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';

import type { CommerceSearchCapabilities } from '../../capabilities/registry.ts';
import type { GuestDiscoverySources as Owners } from '../owner-sources/clients.ts';
import { desiredGroupUnits, groupUnitKey, groupUnitState } from '../groups/units.ts';
import type { GroupUnitRow } from '../groups/units.ts';
import type { CounterpartyDiscoverySources } from '../owner-sources/counterparty.ts';
import { DiscoveryCoverageSliceSchema, audienceCoverage } from '../slice/coverage.ts';
import type { DiscoveryCoverageSlice } from '../slice/coverage.ts';
import { resumeDiscoveryRun } from '../run/rebuild.ts';
import type { ClaimedDiscoveryRun, DiscoveryPublication, DiscoveryRebuildPorts, RunStall } from '../run/rebuild.ts';
import {
  discoveryGenerationReadRegistration,
  discoveryProjectionRegistration,
  discoveryProjectionUnit,
} from '../run/registration.ts';
import type { DiscoveryActivationEvidence, DiscoveryActivationRunEvidence } from '../run/registration.ts';
import type { RunState } from '../run/run-state.ts';
import type { RunStateService } from '../run/run-state-service.ts';
import { allocateDiscoveryProjectionVersion } from '../run/versions.ts';
import type { RunnerSteps } from '../runner/run.ts';

import { chooseLane, laneUnavailable } from './build.ts';
import type { ClaimedLane, LaneBuildPorts, LaneClaim, LanePromotion, LaneTarget } from './build.ts';
import type { DiscoveryLaneStores } from './core-store.ts';
import { decodeLaneWork, laneFacetBinding, laneMerchandisingHorizons, resolveLaneDescriptor } from './descriptor.ts';
import type { LaneDescriptor, LaneWork, LaneWorkLane } from './descriptor.ts';

type Unavailable = ReturnType<typeof laneUnavailable>;
type StepInput = Parameters<RunnerSteps<never>['buildRequestedLanes']>[0];
type LeaseScope = Parameters<Parameters<StepInput['withLease']>[0]>[0];
type LaneSeal = Parameters<DiscoveryRebuildPorts['isLaneSealed']>[0];

const crypto = SecureRandom.make((size) => globalThis.crypto.getRandomValues(new Uint8Array(size)));
/** Every failure of a durable step is a retryable unavailable for the runner; the cause keeps the detail. */
const asUnavailable =
  (reason: string) =>
  (cause: unknown): Unavailable =>
    laneUnavailable(reason, cause);

/** The one activation whose evidence the lane registration may read: bound only around that Core call. */
const CurrentLaneActivation = Context.Reference<
  Option.Option<{
    readonly evidence: DiscoveryActivationRunEvidence;
    readonly identity: { readonly generationKey: string; readonly laneId: string; readonly rebuildVersion: string };
  }>
>('CommerceSearch.CurrentLaneActivation', { defaultValue: () => Option.none() });

/** The acknowledged base of a run, pinned once from its actual SEAL. */
const BaseRecordSchema = Schema.Struct({
  build: Schema.Struct({ buildId: GuestCoverageBuildIdSchema, result: GuestCoverageBuildResponseSchema }),
  catalogTraversal: Schema.Struct({ ...CatalogSearchPageCoverageSchema.fields, pageCount: Schema.Int }),
  scope: Schema.Struct({
    sellingLegalEntityId: Schema.String.pipe(Schema.brand('DiscoverySellingLegalEntityId')),
    tenantId: CoreSearchProjectionUnitSchema.fields.tenantId,
  }),
  slice: DiscoveryCoverageSliceSchema,
  stage: Schema.Struct({
    acknowledgedFingerprint: Schema.String,
    expectedDocumentCount: Schema.Int,
    expectedFingerprint: Schema.String,
    expectedPageCount: Schema.Int,
    progress: CoreSearchGenerationProgressSchema,
  }),
});

/**
 * The publication of a run: the owner seal, the committed Core pair, the Catalog basis, the seal predecessor
 * and the release deadline. The rest of the lane payload is the run's own descriptor and the seal's fields.
 */
const PublicationRecordSchema = Schema.Struct({
  catalogBasis: CatalogSearchBasisSchema,
  coreActiveRevision: Schema.String,
  coreInvalidationRevision: Schema.String,
  expectedSealRevision: Schema.String,
  proof: GuestCoverageSealSchema,
  releaseDeadline: Schema.OptionFromNullOr(Schema.DateTimeUtcFromString),
});

/** The sections this runner reads back; the other sections of the run stay untouched. */
const RunRecordsSchema = Schema.Struct({
  base: Schema.optionalKey(BaseRecordSchema),
  publication: Schema.optionalKey(PublicationRecordSchema),
});
const encodeBase = Schema.encodeUnknownEffect(BaseRecordSchema);
const encodePublication = Schema.encodeEffect(PublicationRecordSchema);

/** One leased seller transaction over the run state of this delivery's runner; every failure is unavailable. */
const leased =
  (withLease: StepInput['withLease'], runState: RunStateService['Service'], runnerId: string) =>
  <A, E>(work: (state: RunState) => Effect.Effect<A, E>): Effect.Effect<A, Unavailable> =>
    withLease((scope) => work(runState.forScope(scope.routineInvoker, { runnerId }))).pipe(
      Effect.mapError(asUnavailable('Discovery run state is unavailable')),
    );

type Lease = ReturnType<typeof leased>;

const readWork = (lease: Lease) => lease((state) => state.readLaneWork().pipe(Effect.flatMap(decodeLaneWork)));

const findLane = (work: LaneWork, laneId: string) =>
  work.slices.flatMap(({ lanes }) => lanes).find((lane) => lane.laneId === laneId);

const sameInstant = (stored: Option.Option<string>, iso: string) =>
  Option.isSome(stored) &&
  Option.contains(DateTime.make(iso).pipe(Option.map(DateTime.toEpochMillis)), Number(stored.value));

/** The exact publication is on the lane: the next seal revision with every sealed field of the payload. */
const sealMatches = (lane: LaneWorkLane | undefined, seal: LaneSeal) =>
  lane !== undefined &&
  (lane.state === 'VERIFIED' || lane.state === 'SERVING') &&
  lane.sealRevision === (BigInt(seal.expectedSealRevision) + 1n).toString() &&
  Option.contains(lane.coverageDigest, seal.coverageDigest) &&
  Option.exists(lane.coverageSetId, (setId) => setId === seal.coverageSetId) &&
  Option.exists(lane.sliceBasisKey, (key) => key === seal.sliceBasisKey) &&
  Option.contains(lane.coreActiveRevision, seal.coreActiveRevision) &&
  Option.contains(lane.coreInvalidationRevision, seal.coreInvalidationRevision) &&
  Option.exists(lane.catalogBasis, (basis) => sameCatalogSearchBasis(basis, seal.catalogBasis)) &&
  sameInstant(lane.validFromMs, seal.validFrom) &&
  sameInstant(lane.validUntilMs, seal.validUntil);

/** Pin one write-ahead section of the claimed run; an identical replay is accepted, a different value refused. */
const pinRecord =
  (lease: Lease, runId: string, section: 'base' | 'publication') =>
  (value: typeof BaseRecordSchema.Encoded | typeof PublicationRecordSchema.Encoded): Effect.Effect<void, Unavailable> =>
    lease((state) => state.writeRunRecord({ expected: null, runId, section, value })).pipe(
      Effect.flatMap((written) =>
        written ? Effect.void : Effect.fail(laneUnavailable(`Discovery run ${section} record could not be pinned`)),
      ),
    );

const readRecords = (lease: Lease, runId: string) =>
  lease((state) => state.readRunRecord({ runId })).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.fail(laneUnavailable('The claimed discovery run is missing')),
        onSome: ({ records }) =>
          Schema.decodeUnknownEffect(RunRecordsSchema)(records).pipe(
            Effect.mapError((cause) => laneUnavailable('Discovery run records are malformed', cause)),
          ),
      }),
    ),
  );

const sealedBase = (base: typeof BaseRecordSchema.Type): Effect.Effect<DiscoveryActivationRunEvidence, Unavailable> => {
  const { buildId, result } = base.build;
  return result.step === 'SEAL' && result.outcome === 'SEALED'
    ? Effect.succeed<DiscoveryActivationRunEvidence>({ ...base, build: { buildId, result } })
    : Effect.fail(laneUnavailable('Pinned discovery base is not a sealed build'));
};

const publicationRecord = Effect.fn('CommerceSearch.encodeDiscoveryPublication')(
  function* publicationRecord({ payload, proof }: DiscoveryPublication) {
    const releaseDeadline =
      payload.releaseDeadline === null
        ? Option.none()
        : Option.some(yield* Schema.decodeUnknownEffect(Schema.DateTimeUtcFromString)(payload.releaseDeadline));
    return yield* encodePublication({
      catalogBasis: payload.catalogBasis,
      coreActiveRevision: payload.coreActiveRevision,
      coreInvalidationRevision: payload.coreInvalidationRevision,
      expectedSealRevision: payload.expectedSealRevision,
      proof,
      releaseDeadline,
    });
  },
  Effect.mapError((cause) => laneUnavailable('Discovery publication cannot be encoded', cause)),
);

/** The lane payload of a pinned publication, completed from the run's own descriptor and its owner seal. */
const publicationOf = (
  run: ClaimedDiscoveryRun,
  record: typeof PublicationRecordSchema.Type,
): DiscoveryPublication => ({
  payload: {
    analyzerIdentity: run.analyzerIdentity,
    attributeRoleBindings: run.attributeRoleBindings,
    catalogBasis: record.catalogBasis,
    classificationBasis: record.proof.classificationBasis,
    coreActiveRevision: record.coreActiveRevision,
    coreInvalidationRevision: record.coreInvalidationRevision,
    coverageDigest: record.proof.digest,
    coverageSetId: record.proof.setId,
    expectedSealRevision: record.expectedSealRevision,
    laneId: run.laneId,
    policyEpoch: record.proof.policyEpoch,
    releaseDeadline: record.releaseDeadline.pipe(Option.map(DateTime.formatIso), Option.getOrNull),
    sliceBasisKey: record.proof.sliceBasisKey,
    validFrom: DateTime.formatIso(record.proof.validFrom),
    validUntil: DateTime.formatIso(record.proof.validUntil),
  },
  proof: record.proof,
});

/** The verified delivery and the services one lane-building turn works with. */
export interface DeliveryLanes {
  readonly capabilities: CommerceSearchCapabilities['Service'];
  /** The company owner reads; a company lane builds and verifies only through its own Counterparty coverage. */
  readonly companies: CounterpartyDiscoverySources;
  readonly context: OutboxWorkerHandlerContext;
  readonly leaseDurationMs: number;
  readonly owners: Owners;
  readonly runState: RunStateService['Service'];
  readonly seller: { readonly legalEntityId: string; readonly tenantId: string };
  readonly stores: DiscoveryLaneStores['Service'];
}

interface Turn {
  readonly deadlineMs: number;
  readonly lease: Lease;
  readonly runnerId: string;
}

const newRun = (scope: LeaseScope, sliceId: string) =>
  Effect.all(
    {
      generationKey: crypto.uuidV4(),
      rebuildVersion: allocateDiscoveryProjectionVersion(scope.routineInvoker, { sliceId }),
      runId: crypto.uuidV4(),
    },
    { concurrency: 1 },
  );

const sliceOf = (work: LaneWork, sliceId: string) => work.slices.find((slice) => slice.sliceId === sliceId);
type WorkSlice = LaneWork['slices'][number];

/** Claim the run of a chosen lane: resume its open run at this epoch, otherwise start a fresh one. */
const claimRun = Effect.fn('CommerceSearch.claimDiscoveryLaneRun')(function* claimRun(
  delivery: DeliveryLanes,
  claim: {
    readonly lane: LaneWorkLane;
    readonly runnerId: string;
    readonly scope: LeaseScope;
    readonly slice: WorkSlice;
  },
) {
  const { lane, runnerId, scope, slice } = claim;
  const state = delivery.runState.forScope(scope.routineInvoker, { runnerId });
  const proposed = Option.isSome(lane.run) ? lane.run.value : yield* newRun(scope, slice.sliceId);
  const claimed = yield* state.claimSliceRun({
    generationKey: proposed.generationKey,
    laneId: lane.laneId,
    leaseDurationMs: delivery.leaseDurationMs,
    rebuildVersion: proposed.rebuildVersion,
    runId: proposed.runId,
    runnerId,
  });
  const [row] = claimed;
  if (claimed.length !== 1 || row === undefined) {
    return { kind: 'BUSY' } satisfies LaneClaim;
  }
  // A conflicting claim keeps the stored run with its own generation and version, never the losing proposal.
  const current =
    row.runId === proposed.runId ? undefined : yield* state.readLaneWork().pipe(Effect.flatMap(decodeLaneWork));
  const stored =
    current === undefined
      ? Option.some(proposed)
      : Option.flatMap(Option.fromUndefinedOr(findLane(current, lane.laneId)), ({ run }) => run);
  if (Option.isNone(stored) || stored.value.runId !== row.runId) {
    return { kind: 'BUSY' } satisfies LaneClaim;
  }
  return {
    kind: 'BUILD',
    lane,
    run: stored.value,
    sliceId: slice.sliceId,
    sliceState: slice.state,
  } satisfies ClaimedLane;
});

/**
 * In one leased transaction, let request_lane arbitrate a missing or previously verified descriptor. The
 * database keeps a current seal for promotion, but replaces a stale one with a fresh, claimable lane. A seal
 * that expires between this read and promotion takes the same path on the next turn.
 */
const claimInScope = Effect.fn('CommerceSearch.claimDiscoveryLane')(function* claimInScope(
  delivery: DeliveryLanes,
  request: {
    readonly descriptor: LaneDescriptor;
    readonly runnerId: string;
    readonly scope: LeaseScope;
    readonly target: LaneTarget;
  },
) {
  const { descriptor, runnerId, scope, target } = request;
  const state = delivery.runState.forScope(scope.routineInvoker, { runnerId });
  const reread = state.readLaneWork().pipe(Effect.flatMap(decodeLaneWork));
  const before = sliceOf(yield* reread, target.sliceId);
  const initial = before === undefined ? undefined : chooseLane(before, descriptor, target.rebuild).kind;
  const requested = initial === 'REQUEST' || initial === 'PROMOTE';
  if (requested) {
    yield* state.requestLane({
      attributeRoleBindings: descriptor.attributeRoleBindings,
      laneId: yield* crypto.uuidV4(),
      profileFingerprint: descriptor.profileFingerprint,
      sliceId: target.sliceId,
    });
  }
  const slice = requested ? sliceOf(yield* reread, target.sliceId) : before;
  if (slice === undefined) {
    return { kind: 'CURRENT' } satisfies LaneClaim;
  }
  const choice = chooseLane(slice, descriptor, target.rebuild);
  if (choice.kind === 'REQUEST') {
    return yield* laneUnavailable('Discovery lane could not be requested');
  }
  if (choice.kind !== 'CLAIM') {
    return choice;
  }
  return yield* claimRun(delivery, { lane: choice.lane, runnerId, scope, slice });
});

const readBase = (lease: Lease, run: ClaimedDiscoveryRun) =>
  readRecords(lease, run.runId).pipe(
    Effect.flatMap(({ base }) =>
      base === undefined
        ? Effect.succeed(Option.none<DiscoveryActivationRunEvidence>())
        : sealedBase(base).pipe(Effect.map((evidence) => Option.some(evidence))),
    ),
  );

const readPublication = (lease: Lease, run: ClaimedDiscoveryRun) =>
  readRecords(lease, run.runId).pipe(
    Effect.map(({ publication }) =>
      Option.map(Option.fromUndefinedOr(publication), (record) => publicationOf(run, record)),
    ),
  );

const readClaimStatus = (lease: Lease, run: Pick<ClaimedDiscoveryRun, 'laneId' | 'runId'>) =>
  lease((state) => state.readClaimStatus({ laneId: run.laneId, runId: run.runId })).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.fail(laneUnavailable('The claimed discovery run is missing')),
        onSome: Effect.succeed,
      }),
    ),
  );

const bindActivation =
  (
    identity: { readonly generationKey: string; readonly laneId: string; readonly rebuildVersion: string },
    evidence: DiscoveryActivationRunEvidence,
  ) =>
  (current: Context.Context<never>) =>
    Context.add(current, CurrentLaneActivation, Option.some({ evidence, identity }));

/** The Catalog read and the coverage build of exactly one lane's audience. */
const laneOwners = (delivery: Pick<DeliveryLanes, 'companies' | 'owners'>, slice: DiscoveryCoverageSlice) => ({
  catalog: delivery.owners.catalog,
  coverage: audienceCoverage({ counterparty: delivery.companies.coverage, guest: delivery.owners.coverage }, slice),
});

/**
 * Count one more failed attempt of the run's current stall in its own columns, over the attempts read in the same
 * leased transaction. Staff evidence only: a refused or failed write is logged and never fails or replaces the run's
 * own failure.
 */
const recordStall = (lease: Lease, runId: string, stall: RunStall) => {
  const notRecorded = (code: 'run_stall_refused' | 'run_stall_unavailable', ...cause: readonly unknown[]) =>
    Effect.logWarning('commerce-search.run-stall-not-recorded', ...cause).pipe(
      Effect.annotateLogs({ code, runId, stall: stall.code }),
    );
  return lease((state) =>
    state
      .readRunStall({ runId })
      .pipe(Effect.flatMap((expected) => state.recordRunStall({ ...stall, expected, runId }))),
  ).pipe(
    Effect.matchEffect({
      onFailure: (cause) => notRecorded('run_stall_unavailable', cause),
      onSuccess: (recorded) => (recorded ? Effect.void : notRecorded('run_stall_refused')),
    }),
  );
};

/** The rebuild ports of one claimed lane, every durable step in its own leased transaction. */
const rebuildPorts = (
  delivery: DeliveryLanes,
  lease: Lease,
  core: DiscoveryRebuildPorts['core'],
  descriptor: LaneDescriptor,
): DiscoveryRebuildPorts => ({
  core,
  isLaneSealed: (seal) => readWork(lease).pipe(Effect.map((work) => sealMatches(findLane(work, seal.laneId), seal))),
  owners: laneOwners(delivery, descriptor.slice),
  pinBase: (run, evidence) =>
    encodeBase(evidence).pipe(
      Effect.mapError((cause) => laneUnavailable('Discovery base cannot be encoded', cause)),
      Effect.flatMap(pinRecord(lease, run.runId, 'base')),
    ),
  pinPublication: (run, publication) =>
    publicationRecord(publication).pipe(Effect.flatMap(pinRecord(lease, run.runId, 'publication'))),
  readBase: (run) => readBase(lease, run),
  // Serving changes are not patched into a staging base yet: a stage that Core moved past is rebuilt.
  readCatchUp: () => Effect.succeed(Option.none()),
  readClaimStatus: (run) => readClaimStatus(lease, run),
  readPages: (runId) => lease((state) => state.readRunPages({ runId })),
  readPublication: (run) => readPublication(lease, run),
  readReleaseHorizons: Effect.fn('CommerceSearch.readLaneReleaseHorizons')(function* readLaneReleaseHorizons(run) {
    const now = yield* Clock.currentTimeMillis;
    const work = yield* readWork(lease);
    if (work.activeGeneration !== descriptor.configurationGeneration) {
      return yield* laneUnavailable('The active configuration moved during the lane build');
    }
    return yield* laneMerchandisingHorizons({
      now,
      slice: run.slice,
      tenantId: delivery.seller.tenantId,
      work,
    });
  }),
  recordStall: (runId, stall) => recordStall(lease, runId, stall),
  state: {
    finishRun: (input) => lease((state) => state.finishRun(input)),
    recordRunPage: (input) => lease((state) => state.recordRunPage(input)),
    sealLane: (input) => lease((state) => state.sealLane(input)),
    stageLaneSuccessor: (input) => lease((state) => state.stageLaneSuccessor(input)),
  },
  withActivationEvidence: (identity, evidence, activate) =>
    activate.pipe(Effect.updateContext(bindActivation(identity, evidence))),
});

const readActivation = Effect.fn('CommerceSearch.readLaneActivation')(function* readActivation() {
  return yield* CurrentLaneActivation;
});

const catalogBasisOf = (answer: Effect.Success<ReturnType<Owners['catalog']>>) =>
  Predicate.isTagged(answer, 'PAGE') ? Option.some(answer.basis) : Option.none();

type RunLookup = Parameters<DiscoveryActivationEvidence['readRun']>;

/** The pinned base of exactly the activation in progress for this delivery, never another call's. */
const activeRunEvidence = (context: OutboxWorkerHandlerContext, [identity, current]: RunLookup) =>
  readActivation().pipe(
    Effect.map(
      Option.filter(
        ({ identity: bound }) =>
          current === context &&
          bound.laneId === identity.unit.projection.sliceKey &&
          bound.generationKey === identity.generationKey &&
          bound.rebuildVersion === identity.rebuildVersion,
      ),
    ),
    Effect.map(Option.map(({ evidence }) => evidence)),
  );

/** The activation evidence of one claimed lane, read back only inside its own activation call. */
const activationEvidence = (
  delivery: DeliveryLanes,
  claim: ClaimedLane,
  slice: DiscoveryCoverageSlice,
): DiscoveryActivationEvidence => {
  const { context } = delivery;
  const owners = laneOwners(delivery, slice);
  const laneId: string = claim.lane.laneId;
  const owningSlice = Option.some({ laneId, sliceId: claim.sliceId, state: claim.sliceState });
  return {
    readBuildStatus: (_scope, request) => owners.coverage(request),
    readCatalogBasis: ({ locale }) =>
      owners.catalog({ _tag: 'ROOT', limit: 1, locale }).pipe(Effect.map(catalogBasisOf)),
    // The seller lease serializes this delivery with every retirement of the slice.
    readLaneSlice: (unit) => Effect.succeed(unit.projection.sliceKey === laneId ? owningSlice : Option.none()),
    readRun: (...lookup) => activeRunEvidence(context, lookup),
  };
};

/** Build one claimed lane: bind its registration and Core store, then resume or start its run. */
const buildLane = Effect.fn('CommerceSearch.buildDiscoveryLane')(function* buildLane(
  delivery: DeliveryLanes,
  build: { readonly claim: ClaimedLane; readonly descriptor: LaneDescriptor; readonly turn: Turn },
) {
  const { claim, descriptor, turn } = build;
  const { context, seller } = delivery;
  const { laneId } = claim.lane;
  const unit = yield* discoveryProjectionUnit({ laneId, tenantId: seller.tenantId }).pipe(
    Effect.mapError((cause) => laneUnavailable('Invalid discovery lane identity', cause)),
  );
  const structured = descriptor.structuredFor(laneId);
  const binding = resolveCoreSearchStructuredProfile({ structured }, unit);
  if (Result.isFailure(binding) || binding.success === undefined) {
    return yield* laneUnavailable('The discovery lane has no structured binding');
  }
  const core = yield* delivery.stores.forRegistration(
    discoveryProjectionRegistration(structured, activationEvidence(delivery, claim, descriptor.slice)),
  );
  const run: ClaimedDiscoveryRun = {
    analyzerIdentity: descriptor.analyzerIdentity,
    attributeRoleBindings: descriptor.attributeRoleBindings,
    context,
    document: { ...descriptor.document, binding: binding.success },
    generationKey: claim.run.generationKey,
    laneId,
    rebuildVersion: claim.run.rebuildVersion,
    runId: claim.run.runId,
    runnerId: turn.runnerId,
    sealRevision: claim.lane.sealRevision,
    sellingLegalEntityId: seller.legalEntityId,
    shouldDefer: Clock.currentTimeMillis.pipe(Effect.map((now) => now >= turn.deadlineMs)),
    slice: descriptor.slice,
  };
  return yield* resumeDiscoveryRun(run, rebuildPorts(delivery, turn.lease, core, descriptor)).pipe(
    Effect.mapError(asUnavailable('Discovery lane build failed')),
  );
});

/**
 * Promote a sealed lane under the active configuration generation, together with the slice's group pointers: the
 * lane serves only once every group unit the active configuration asks of its storefront and language serves (D26
 * section 4), so a first slice or a successor serves nothing until all its parts do. A lane that already serves is
 * done. A refused lane WAITS when one of those units does not serve yet; any other refusal is the caller's to retry.
 */
const promoteLane = Effect.fn('CommerceSearch.promoteDiscoveryLane')(function* promoteLane(
  delivery: DeliveryLanes,
  turn: Pick<Turn, 'lease'> & { readonly readUnits: Effect.Effect<readonly GroupUnitRow[], Unavailable> },
  promotion: { readonly descriptor: LaneDescriptor; readonly lane: LaneWorkLane },
) {
  const { lease } = turn;
  const { descriptor, lane } = promotion;
  const before = yield* readWork(lease);
  const slices = before.slices.filter(({ lanes }) => lanes.some(({ laneId }) => laneId === lane.laneId));
  const groupUnits = yield* desiredGroupUnits(delivery.capabilities, {
    tenantId: delivery.seller.tenantId,
    work: { ...before, slices },
  });
  const promoted = yield* lease((state) =>
    state.promoteLane({
      attributeRoleBindings: descriptor.attributeRoleBindings,
      expectedConfigurationGeneration: descriptor.configurationGeneration,
      expectedProfileFingerprint: descriptor.profileFingerprint,
      groupUnits,
      laneId: lane.laneId,
    }),
  );
  if (promoted.length === 1) {
    return 'SERVING' satisfies LanePromotion;
  }
  const work = yield* readWork(lease);
  if (work.slices.some(({ servingLaneId }) => Option.contains(servingLaneId, lane.laneId))) {
    return 'SERVING' satisfies LanePromotion;
  }
  const serving = new Set(
    (yield* turn.readUnits).flatMap((row) =>
      row.state === 'SERVING' ? [groupUnitKey({ ...row, group: row.groupKind })] : [],
    ),
  );
  return groupUnits.every((unit) => serving.has(groupUnitKey(unit)))
    ? ('REFUSED' satisfies LanePromotion)
    : ('WAITING' satisfies LanePromotion);
});

/** Compare the active generation, never a partially built replacement or the lexical profile alone. */
const needsDocumentRebuild = Effect.fn('CommerceSearch.needsDocumentRebuild')(function* needsDocumentRebuild(
  delivery: DeliveryLanes,
  work: LaneWork,
  slice: WorkSlice,
) {
  if (Option.isNone(slice.servingLaneId)) {
    return true;
  }
  const { tenantId } = delivery.seller;
  const [expected, unit, core] = yield* Effect.all(
    [
      laneFacetBinding(work, slice, tenantId),
      discoveryProjectionUnit({ laneId: slice.servingLaneId.value, tenantId }).pipe(
        Effect.mapError(asUnavailable('Invalid serving lane identity')),
      ),
      delivery.stores.forRegistration(discoveryGenerationReadRegistration),
    ],
    { concurrency: 1 },
  );
  const generation = yield* core
    .readGenerationForWorker(unit, delivery.context)
    .pipe(Effect.mapError(asUnavailable('Cannot read the serving document layout')));
  return generation.facetDictionaryBinding !== expected;
});

/** The lane-building ports of one verified delivery turn. */
export const deliveryLaneBuildPorts = (
  delivery: DeliveryLanes,
  input: Pick<StepInput, 'deadlineMs' | 'runnerId' | 'withLease'>,
): LaneBuildPorts<Unavailable> => {
  const { deadlineMs, runnerId, withLease } = input;
  const lease = leased(withLease, delivery.runState, runnerId);
  const turn: Turn = { deadlineMs, lease, runnerId };
  return {
    build: (claim, descriptor) => buildLane(delivery, { claim, descriptor, turn }),
    claim: (target, descriptor) =>
      withLease((scope) => claimInScope(delivery, { descriptor, runnerId, scope, target })).pipe(
        Effect.mapError(asUnavailable('Discovery lane claim failed')),
      ),
    describe: (work, slice) =>
      resolveLaneDescriptor(delivery.capabilities, { slice, tenantId: delivery.seller.tenantId, work }),
    needsDocumentRebuild: (work, slice) => needsDocumentRebuild(delivery, work, slice),
    promote: (lane, descriptor) =>
      promoteLane(
        delivery,
        {
          lease,
          readUnits: withLease((scope) => groupUnitState(scope.routineInvoker, runnerId).readUnits()).pipe(
            Effect.mapError(asUnavailable('The group units are unavailable')),
          ),
        },
        { descriptor, lane },
      ),
    readWork: readWork(lease),
  };
};
