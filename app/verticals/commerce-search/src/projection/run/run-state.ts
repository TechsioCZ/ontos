import { wantedOf } from '../groups/page-choice.ts';
import type { WantedGroupUnit } from '../groups/page-choice.ts';
import {
  GuestCoverageDigestSchema,
  GuestCoverageSetIdSchema,
  GuestCoverageSliceSchema,
} from '@app/assortment-contracts/guest-discovery-coverage';
import { CatalogSearchBasisSchema } from '@app/catalog-selection-contracts/catalog-search-basis';
import type { CatalogSearchBasis } from '@app/catalog-selection-contracts/catalog-search-basis';
import { CoreSearchProjectionUnavailable, defineScopedRoutine } from '@app/core-runtime';
import type { ScopedRoutineInvoker, ScopedRoutineParameter } from '@app/core-runtime';
import { Data, DateTime, Effect, Layer, Option, Schema } from 'effect';

import {
  PROJECTION_WORK_PARSE_OPTIONS,
  ProjectionWorkTupleSchema,
  RequestSearchProjectionWorkPayloadSchema,
  RequestSearchProjectionWorkResultSchema,
} from '../../../shared/actions/request-search-projection-work.ts';
import type { RequestSearchProjectionWorkPayload } from '../../../shared/actions/request-search-projection-work.ts';
import { SliceMetricLayoutSchema } from '../../configuration/lifecycle/lane-routines.ts';
import type { LaneReclamationFailure } from '../../database/lane-reclamation-failures.ts';
import type { RunStallCode, RunStallOwner } from '../../database/run-stall.ts';
import type { SliceMetricLayout } from '../../configuration/lifecycle/lane-routines.ts';
import { DiscoverySliceCounterpartyIdSchema, DiscoverySliceKeySchema } from '../slice/identity.ts';
import type { StoredSlice } from '../slice/planner.ts';
import { runRoutines } from './routines.sql.ts';
import { RunStateService } from './run-state-service.ts';

const define = <
  Row extends Schema.ConstraintDecoder<object>,
  const Parameters extends readonly ScopedRoutineParameter[],
>(
  definition: { readonly name: string; readonly parameters: Parameters; readonly routineKey: string },
  resultSchema: Row,
) =>
  defineScopedRoutine({
    name: definition.name,
    ownerModuleKey: 'commerce.search',
    parameters: definition.parameters,
    resultSchema,
    routineKey: definition.routineKey,
    schema: 'commerce_search',
  });

const applied = Schema.Struct({ applied: Schema.Literal(true) });
const postgresBigintUpperBound = Schema.makeFilter(
  (value: string) => value.length < 19 || value <= '9223372036854775807',
);
const recoveryReceipt = Schema.Struct({
  recovery_epoch: Schema.String.check(Schema.isPattern(/^[1-9]\d{0,18}$/u), postgresBigintUpperBound),
});
const isRequestId = Schema.is(RequestSearchProjectionWorkResultSchema.fields.requestId);
const isRecoveryReceipt = Schema.is(recoveryReceipt);

class RecoveryFenceRejected extends Data.TaggedError('RecoveryFenceRejected')<{
  readonly reason: 'invalid_receipt' | 'invalid_request_id' | 'unbound_runner';
}> {}

const unavailable = (reason: string, cause?: unknown) =>
  new CoreSearchProjectionUnavailable({ cause, code: 'core_search_projection_unavailable', reason });
const failedRoutine = (routineKey: string) => (cause: unknown) =>
  unavailable(`Projection routine ${routineKey} failed`, cause);
const rejectedRow = (routineKey: string) => (cause: unknown) =>
  unavailable(`Projection routine ${routineKey} returned a row outside its contract`, cause);

const requestIdSchema = RequestSearchProjectionWorkResultSchema.fields.requestId;
const sliceIdSchema = Schema.String.pipe(Schema.brand('DiscoverySliceId'));
/** A lane rebuild the runner queues itself names its exact slice; an Action request names only its tuple. */
const QueuedRequestSchema = Schema.Struct({
  request: RequestSearchProjectionWorkPayloadSchema,
  requestId: requestIdSchema,
  sliceId: Schema.optionalKey(sliceIdSchema),
});
const isRequestIdList = Schema.is(Schema.Array(requestIdSchema));
const pageRow = Schema.Struct({
  cursorAfter: Schema.Unknown,
  documentCount: Schema.Number,
  pageFingerprint: Schema.String,
  pageIndex: Schema.Number,
});
export const DiscoverySliceBasisKeySchema = Schema.String.pipe(Schema.brand('DiscoverySliceBasisKey'));
export const DiscoveryLaneIdSchema = Schema.String.check(Schema.isUUID()).pipe(Schema.brand('DiscoveryLaneId'));
/** The serving evidence of a lane: any reseal, Core revision or generation change replaces it. */
export const DiscoveryLaneEvidenceKeySchema = Schema.String.pipe(Schema.brand('DiscoveryLaneEvidenceKey'));
const ClaimStatusSchema = Schema.Literals(['ABANDONED', 'ACTIVATED', 'RUNNING']);
// Due times are exact epoch milliseconds rendered as text by the routines.
const EpochMillisSchema = Schema.String.check(Schema.isPattern(/^-?\d{1,16}$/u));

/*
 * Routine rows are validated by the scoped invoker against their wire form (Schema.toEncoded): SQL NULL
 * is a wire value there. Every reader then decodes the wire rows into the domain row, where absence is an
 * Option. Validating an Option-shaped domain row against raw database values would refuse every NULL.
 */
const SliceRowSchema = Schema.Struct({
  // A slice planned before any owner basis was recorded has none.
  basisKey: Schema.OptionFromNullOr(DiscoverySliceBasisKeySchema),
  key: DiscoverySliceKeySchema,
  retired: Schema.Boolean,
  sliceId: sliceIdSchema,
});
const SliceWireRowSchema = Schema.toEncoded(SliceRowSchema.mapFields((fields) => ({ ...fields, key: Schema.Json })));
const DueRowSchema = Schema.Struct({ dueAtMs: Schema.OptionFromNullOr(EpochMillisSchema) });
/** A bigint counter crosses the routine boundary as canonical decimal text. */
const NoticeGenerationSchema = Schema.String.check(
  Schema.isPattern(/^(?:0|[1-9]\d{0,18})$/u),
  postgresBigintUpperBound,
);
const ScheduleRowSchema = Schema.Struct({
  dueAtMs: Schema.OptionFromNullOr(EpochMillisSchema),
  noticeGeneration: NoticeGenerationSchema,
  // Absent before the first pass of the seller.
  pass: Schema.OptionFromNullOr(Schema.Json),
});
const PassRowSchema = Schema.Struct({
  dueAtMs: Schema.OptionFromNullOr(EpochMillisSchema),
  noticeGeneration: NoticeGenerationSchema,
});
const ReleaseRowSchema = Schema.Struct({
  dueAtMs: Schema.OptionFromNullOr(EpochMillisSchema),
  pending: Schema.Boolean,
});
const RunRecordSectionSchema = Schema.Literals([
  'base',
  'patches',
  'promotion',
  'publication',
  'retirement',
  'serving',
]);
export type RunRecordSection = typeof RunRecordSectionSchema.Type;
const ReconcileLaneRowSchema = Schema.Struct({
  catalogBasis: CatalogSearchBasisSchema,
  // The one company a B2B lane serves; absent for the Guest lane.
  counterpartyId: Schema.OptionFromNullOr(DiscoverySliceCounterpartyIdSchema),
  coverageDigest: GuestCoverageDigestSchema,
  coverageSetId: GuestCoverageSetIdSchema,
  evidenceKey: DiscoveryLaneEvidenceKeySchema,
  laneId: DiscoveryLaneIdSchema,
  languageTag: GuestCoverageSliceSchema.fields.languageTag,
  marketId: GuestCoverageSliceSchema.fields.marketId,
  // The lane's own local release horizon, separate from the seal interval; absent when none applies.
  releaseDeadlineMs: Schema.OptionFromNullOr(EpochMillisSchema),
  sliceBasisKey: DiscoverySliceBasisKeySchema,
  storefrontAppId: GuestCoverageSliceSchema.fields.storefrontAppId,
  validUntilMs: EpochMillisSchema,
});
export type ReconcileLaneRow = typeof ReconcileLaneRowSchema.Type;
const ReconcileLaneWireRowSchema = Schema.toEncoded(
  ReconcileLaneRowSchema.mapFields((fields) => ({ ...fields, catalogBasis: Schema.Json })),
);
const RunRecordRowSchema = Schema.Struct({
  current: Schema.Boolean,
  laneId: DiscoveryLaneIdSchema,
  records: Schema.Unknown,
  recoveryEpoch: Schema.String,
  status: ClaimStatusSchema,
});

/** A retired lane of a retired slice whose reclamation is not finished, with its failed attempts and backoff. */
const RetiredLaneRowSchema = Schema.Struct({
  // True when the backoff of a failing lane has ended, or it never failed.
  due: Schema.Boolean,
  failedAttempts: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  laneId: DiscoveryLaneIdSchema,
  // Decoded by the reclamation itself, so one malformed record fails only its own lane.
  reclamation: Schema.Unknown,
  retryAtMs: Schema.OptionFromNullOr(EpochMillisSchema),
  sliceId: sliceIdSchema,
});
export type RetiredLaneRow = typeof RetiredLaneRowSchema.Type;
// The failed attempts of a run's current stall; none while the run is not stalled.
const StallRowSchema = Schema.Struct({
  failedAttempts: Schema.OptionFromNullOr(Schema.Int.check(Schema.isGreaterThan(0))),
});
// The retry instant a recorded failure set; none when the record cleared the lane's failures.
const RetryRowSchema = Schema.Struct({ retryAtMs: Schema.OptionFromNullOr(EpochMillisSchema) });

const decodeRows = {
  due: Schema.decodeUnknownEffect(Schema.Array(DueRowSchema), PROJECTION_WORK_PARSE_OPTIONS),
  pass: Schema.decodeUnknownEffect(Schema.Array(PassRowSchema), PROJECTION_WORK_PARSE_OPTIONS),
  reconcileLanes: Schema.decodeUnknownEffect(Schema.Array(ReconcileLaneRowSchema), PROJECTION_WORK_PARSE_OPTIONS),
  release: Schema.decodeUnknownEffect(Schema.Array(ReleaseRowSchema), PROJECTION_WORK_PARSE_OPTIONS),
  retiredLanes: Schema.decodeUnknownEffect(Schema.Array(RetiredLaneRowSchema), PROJECTION_WORK_PARSE_OPTIONS),
  retry: Schema.decodeUnknownEffect(Schema.Array(RetryRowSchema), PROJECTION_WORK_PARSE_OPTIONS),
  schedule: Schema.decodeUnknownEffect(Schema.Array(ScheduleRowSchema), PROJECTION_WORK_PARSE_OPTIONS),
  slices: Schema.decodeUnknownEffect(Schema.Array(SliceRowSchema), PROJECTION_WORK_PARSE_OPTIONS),
  stall: Schema.decodeUnknownEffect(Schema.Array(StallRowSchema), PROJECTION_WORK_PARSE_OPTIONS),
};

const definitions = {
  acknowledgeRequests: define(runRoutines.acknowledgeRequests, applied),
  claimRunnerLease: define(runRoutines.claimRunnerLease, applied),
  claimSliceRun: define(
    runRoutines.claimSliceRun,
    Schema.Struct({ runId: Schema.String.pipe(Schema.brand('ProjectionRunId')) }),
  ),
  enqueueRequest: define(runRoutines.enqueueRequest, Schema.Struct({ queued: Schema.Boolean })),
  finishRun: define(runRoutines.finishRun, applied),
  nextSliceVersion: define(runRoutines.nextSliceVersion, Schema.Struct({ version: Schema.String })),
  noteRunnerWake: define(runRoutines.noteRunnerWake, Schema.toEncoded(DueRowSchema)),
  promoteLane: define(runRoutines.promoteLane, applied),
  readClaimStatus: define(runRoutines.readClaimStatus, Schema.Struct({ claimStatus: ClaimStatusSchema })),
  // An enrolled tuple is exactly the tuple an ENROLL named, under the same published contract.
  readDiscoveryTuples: define(runRoutines.readDiscoveryTuples, ProjectionWorkTupleSchema),
  readLaneSlice: define(
    runRoutines.readLaneSlice,
    Schema.Struct({
      sliceId: sliceIdSchema,
      sliceState: Schema.Literals(['ACTIVE', 'BUILDING', 'PLANNED', 'RETIRED']),
    }),
  ),
  readLaneWork: define(runRoutines.readLaneWork, Schema.Struct({ work: Schema.Json })),
  readPendingSlices: define(runRoutines.readPendingSlices, Schema.Struct({ sliceId: sliceIdSchema })),
  readReconcileLanes: define(runRoutines.readReconcileLanes, ReconcileLaneWireRowSchema),
  readReconcileSchedule: define(runRoutines.readReconcileSchedule, Schema.toEncoded(ScheduleRowSchema)),
  readRequests: define(runRoutines.readRequests, Schema.Struct({ requested: Schema.Unknown })),
  readRetiredLanes: define(runRoutines.readRetiredLanes, Schema.toEncoded(RetiredLaneRowSchema)),
  readRunPages: define(runRoutines.readRunPages, pageRow),
  readRunRecord: define(runRoutines.readRunRecord, RunRecordRowSchema),
  readRunStall: define(runRoutines.readRunStall, Schema.toEncoded(StallRowSchema)),
  readSlices: define(runRoutines.readSlices, SliceWireRowSchema),
  recordDiscoveryTuple: define(runRoutines.recordDiscoveryTuple, applied),
  recordLaneReclamationAttempt: define(runRoutines.recordLaneReclamationAttempt, Schema.toEncoded(RetryRowSchema)),
  recordRunPage: define(runRoutines.recordRunPage, applied),
  recordRunStall: define(runRoutines.recordRunStall, applied),
  recoverSeller: define(runRoutines.recoverSeller, recoveryReceipt),
  releaseRunnerLease: define(runRoutines.releaseRunnerLease, Schema.toEncoded(ReleaseRowSchema)),
  requestLane: define(runRoutines.requestLane, applied),
  requestLaneRebuild: define(runRoutines.requestLaneRebuild, Schema.Struct({ requested: Schema.Boolean })),
  retireSlice: define(runRoutines.retireSlice, applied),
  rotateRequests: define(runRoutines.rotateRequests, applied),
  sealLane: define(runRoutines.sealLane, applied),
  stageLaneSuccessor: define(runRoutines.stageLaneSuccessor, applied),
  upsertSlicePlan: define(
    runRoutines.upsertSlicePlan,
    Schema.Struct({ sliceId: Schema.String.pipe(Schema.brand('DiscoverySliceId')) }),
  ),
  writeLaneReclamation: define(runRoutines.writeLaneReclamation, applied),
  writeReconcilePass: define(runRoutines.writeReconcilePass, Schema.toEncoded(PassRowSchema)),
  writeRunRecord: define(runRoutines.writeRunRecord, applied),
};

const atMostOne = <A>(rows: readonly A[], routineKey: string) => {
  const [row] = rows;
  return rows.length > 1
    ? Effect.fail(rejectedRow(routineKey)(rows.length))
    : Effect.succeed(Option.fromUndefinedOr(row));
};

/** The governed action's durable admission of one request; call it in the action transaction. */
export const enqueueProjectionRequest = Effect.fn('RunState.enqueueProjectionRequest')(function* enqueue(
  invoker: ScopedRoutineInvoker,
  input: { readonly request: RequestSearchProjectionWorkPayload; readonly requestId: string },
) {
  const { routineKey } = runRoutines.enqueueRequest;
  const entry = yield* Schema.encodeUnknownEffect(
    QueuedRequestSchema,
    PROJECTION_WORK_PARSE_OPTIONS,
  )(input).pipe(Effect.mapError((cause) => unavailable('Projection request is outside its published contract', cause)));
  const rows = yield* invoker
    .invoke(definitions.enqueueRequest, [entry.requestId, entry.request])
    .pipe(Effect.mapError(failedRoutine(routineKey)));
  const row = yield* atMostOne(rows, routineKey);
  if (Option.isNone(row)) {
    return yield* unavailable('Projection request could not be enqueued');
  }
  return row.value.queued;
});

const unboundRunner = () => unavailable('Projection queue access needs the runner of the executing delivery');
const leaseNotHeld = () => unavailable('Projection runner does not hold a live lease');
const leasedRow = <A>(rows: readonly A[]) => {
  const [row] = rows;
  return rows.length === 1 && row !== undefined ? Effect.succeed(row) : Effect.fail(leaseNotHeld());
};

/** The pending requests in queue order under the runner's live lease; recovery receipts are never returned. */
export const readProjectionRequests = (invoker: ScopedRoutineInvoker, runnerId: string) => {
  const { routineKey } = runRoutines.readRequests;
  return runnerId.length === 0
    ? Effect.fail(unboundRunner())
    : invoker.invoke(definitions.readRequests, [runnerId]).pipe(
        Effect.mapError(failedRoutine(routineKey)),
        Effect.flatMap(leasedRow),
        Effect.flatMap(({ requested }) =>
          Schema.decodeUnknownEffect(
            Schema.Array(QueuedRequestSchema),
            PROJECTION_WORK_PARSE_OPTIONS,
          )(requested).pipe(Effect.mapError(rejectedRow(routineKey))),
        ),
      );
};

const rewriteRequests = (
  invoker: ScopedRoutineInvoker,
  operation: 'acknowledge' | 'rotate',
  input: { readonly requestIds: readonly string[]; readonly runnerId: string },
) => {
  if (input.runnerId.length === 0) {
    return Effect.fail(unboundRunner());
  }
  if (!isRequestIdList(input.requestIds)) {
    return Effect.fail(unavailable('Projection queue access names a request outside its published contract'));
  }
  const routine = operation === 'acknowledge' ? definitions.acknowledgeRequests : definitions.rotateRequests;
  return invoker
    .invoke(routine, [input.runnerId, input.requestIds])
    .pipe(Effect.mapError(failedRoutine(routine.routineKey)), Effect.flatMap(leasedRow), Effect.asVoid);
};

/** Remove exactly these pending requests under the runner's live lease. */
export const acknowledgeProjectionRequests = (
  invoker: ScopedRoutineInvoker,
  input: { readonly requestIds: readonly string[]; readonly runnerId: string },
) => rewriteRequests(invoker, 'acknowledge', input);

/** Move these pending requests to the queue tail, in relative order, under the runner's live lease. */
export const rotateProjectionRequests = (
  invoker: ScopedRoutineInvoker,
  input: { readonly requestIds: readonly string[]; readonly runnerId: string },
) => rewriteRequests(invoker, 'rotate', input);

const millis = (text: Option.Option<string>) => text.pipe(Option.map(Number), Option.getOrNull);
const invalidDue = () => unavailable('Projection due time is not an exact epoch millisecond');

/** Seller-fenced release at the end of a delivery; none when another delivery has taken the lease over. */
export const releaseRunnerLease = (invoker: ScopedRoutineInvoker, runnerId: string) => {
  const { routineKey } = runRoutines.releaseRunnerLease;
  return runnerId.length === 0
    ? Effect.fail(unboundRunner())
    : invoker.invoke(definitions.releaseRunnerLease, [runnerId]).pipe(
        Effect.mapError(failedRoutine(routineKey)),
        Effect.flatMap((rows) => decodeRows.release(rows).pipe(Effect.mapError(rejectedRow(routineKey)))),
        Effect.flatMap((rows) => atMostOne(rows, routineKey)),
        Effect.map(Option.map(({ dueAtMs, pending }) => ({ dueAtMs: millis(dueAtMs), pending }))),
      );
};

/**
 * Notice intake: count one more notice generation and latch the seller's reconciliation due time at now; none
 * when the seller has no runner.
 */
export const noteRunnerWake = (invoker: ScopedRoutineInvoker) => {
  const { routineKey } = runRoutines.noteRunnerWake;
  return invoker.invoke(definitions.noteRunnerWake, []).pipe(
    Effect.mapError(failedRoutine(routineKey)),
    Effect.flatMap((rows) => decodeRows.due(rows).pipe(Effect.mapError(rejectedRow(routineKey)))),
    Effect.flatMap((rows) => atMostOne(rows, routineKey)),
    Effect.map(Option.map(({ dueAtMs }) => millis(dueAtMs))),
  );
};

/**
 * The seller's stored reconciliation pass (null before the first), its due time and the current notice
 * generation the pass must observe before its checks, under the live lease.
 */
export const readReconcileSchedule = (invoker: ScopedRoutineInvoker, runnerId: string) => {
  const { routineKey } = runRoutines.readReconcileSchedule;
  return runnerId.length === 0
    ? Effect.fail(unboundRunner())
    : invoker.invoke(definitions.readReconcileSchedule, [runnerId]).pipe(
        Effect.mapError(failedRoutine(routineKey)),
        Effect.flatMap((rows) => decodeRows.schedule(rows).pipe(Effect.mapError(rejectedRow(routineKey)))),
        Effect.flatMap(leasedRow),
        Effect.map(({ dueAtMs, noticeGeneration, pass }) => ({ dueAtMs: millis(dueAtMs), noticeGeneration, pass })),
      );
};

/** The serving lanes of the seller's live slices with their seal and evidence key, in lane order. */
export const readReconcileLanes = (invoker: ScopedRoutineInvoker) => {
  const { routineKey } = runRoutines.readReconcileLanes;
  return invoker.invoke(definitions.readReconcileLanes, []).pipe(
    Effect.mapError(failedRoutine(routineKey)),
    Effect.flatMap((rows) => decodeRows.reconcileLanes(rows).pipe(Effect.mapError(rejectedRow(routineKey)))),
  );
};

const isNoticeGeneration = Schema.is(NoticeGenerationSchema);

/**
 * Store the whole pass, stamped with the notice generation observed before its checks, and its due time. The
 * due time moves later only while that generation is still current; returns the stored due time and the
 * seller's current generation, which is newer when a notice arrived during the pass.
 */
export const writeReconcilePass = (
  invoker: ScopedRoutineInvoker,
  input: {
    readonly dueAtMs: number;
    readonly observedNoticeGeneration: string;
    readonly pass: object;
    readonly runnerId: string;
  },
) => {
  if (input.runnerId.length === 0) {
    return Effect.fail(unboundRunner());
  }
  if (!Number.isSafeInteger(input.dueAtMs)) {
    return Effect.fail(invalidDue());
  }
  if (!isNoticeGeneration(input.observedNoticeGeneration)) {
    return Effect.fail(unavailable('Projection notice generation is not a canonical counter'));
  }
  return invoker
    .invoke(definitions.writeReconcilePass, [
      input.runnerId,
      input.pass,
      String(input.dueAtMs),
      input.observedNoticeGeneration,
    ])
    .pipe(
      Effect.mapError(failedRoutine(runRoutines.writeReconcilePass.routineKey)),
      Effect.flatMap((rows) =>
        decodeRows.pass(rows).pipe(Effect.mapError(rejectedRow(runRoutines.writeReconcilePass.routineKey))),
      ),
      Effect.flatMap(leasedRow),
      Effect.map(({ dueAtMs, noticeGeneration }) => ({ dueAtMs: millis(dueAtMs), noticeGeneration })),
    );
};

/**
 * Queue a REBUILD of the lane's slice while the lane still serves with this evidence. True only when this call
 * appended the request or the identical request is already pending under the live lease; false when the lane
 * moved on or the lease lapsed before the append. A lease lost before the call is a failure.
 */
export const requestLaneRebuild = (
  invoker: ScopedRoutineInvoker,
  input: { readonly evidenceKey: string; readonly laneId: string; readonly runnerId: string },
) =>
  input.runnerId.length === 0
    ? Effect.fail(unboundRunner())
    : invoker.invoke(definitions.requestLaneRebuild, [input.runnerId, input.laneId, input.evidenceKey]).pipe(
        Effect.mapError(failedRoutine(runRoutines.requestLaneRebuild.routineKey)),
        Effect.flatMap(leasedRow),
        Effect.map(({ requested }) => requested),
      );

/** Stored slices for the planner; a slice planned before any owner basis has a null basis key. */
const readSlices = (invoker: ScopedRoutineInvoker) => {
  const { routineKey } = runRoutines.readSlices;
  return invoker.invoke(definitions.readSlices, []).pipe(
    Effect.mapError(failedRoutine(routineKey)),
    Effect.flatMap((rows) => decodeRows.slices(rows).pipe(Effect.mapError(rejectedRow(routineKey)))),
    Effect.map((rows) =>
      rows.map(({ basisKey, key, retired, sliceId }): StoredSlice => ({
        basisKey: Option.getOrNull(basisKey),
        key,
        retired,
        sliceId,
      })),
    ),
  );
};

export const claimRunnerLease = (invoker: ScopedRoutineInvoker, input: { leaseDurationMs: number; runnerId: string }) =>
  invoker.invoke(definitions.claimRunnerLease, [input.runnerId, input.leaseDurationMs]);

export const nextSliceVersion = (invoker: ScopedRoutineInvoker, input: { sliceId: string }) =>
  invoker.invoke(definitions.nextSliceVersion, [input.sliceId]);

export const recordRunPage = (
  invoker: ScopedRoutineInvoker,
  input: {
    cursorAfter: object | null;
    documentCount: number;
    fingerprint: string;
    pageIndex: number;
    runId: string;
    runnerId: string;
  },
) =>
  invoker.invoke(definitions.recordRunPage, [
    input.runId,
    input.pageIndex,
    input.cursorAfter,
    input.fingerprint,
    input.documentCount,
    input.runnerId,
  ]);

const isSealRevision = Schema.is(
  Schema.String.check(Schema.isPattern(/^(?:0|[1-9]\d{0,18})$/u), postgresBigintUpperBound),
);

export const sealLane = (
  invoker: ScopedRoutineInvoker,
  input: {
    analyzerIdentity: string;
    attributeRoleBindings: Readonly<Record<string, string>>;
    catalogBasis: CatalogSearchBasis;
    classificationBasis: string;
    coreActiveRevision: string;
    coreInvalidationRevision: string;
    coverageDigest: string;
    coverageSetId: string;
    expectedSealRevision: string;
    laneId: string;
    policyEpoch: string;
    releaseDeadline: DateTime.Utc | null;
    runnerId: string;
    sliceBasisKey: string;
    validFrom: string;
    validUntil: string;
  },
) =>
  isSealRevision(input.coreActiveRevision) &&
  isSealRevision(input.coreInvalidationRevision) &&
  isSealRevision(input.expectedSealRevision)
    ? invoker.invoke(definitions.sealLane, [
        input.laneId,
        input.catalogBasis,
        input.coverageSetId,
        input.coverageDigest,
        input.sliceBasisKey,
        input.policyEpoch,
        input.classificationBasis,
        input.validFrom,
        input.validUntil,
        input.analyzerIdentity,
        input.runnerId,
        input.expectedSealRevision,
        input.attributeRoleBindings,
        input.coreActiveRevision,
        input.coreInvalidationRevision,
        input.releaseDeadline === null ? null : DateTime.formatIso(input.releaseDeadline),
      ])
    : Effect.succeed([]);

/**
 * The publication `sealLane` will write, staged on the lane before the Core commit it names. It records the seal
 * revision the lane will reach, so a read applies it only between that Core commit and the seal.
 */
export const stageLaneSuccessor = (
  invoker: ScopedRoutineInvoker,
  input: Parameters<typeof sealLane>[1] & { readonly generationKey: string },
) =>
  isSealRevision(input.coreActiveRevision) &&
  isSealRevision(input.coreInvalidationRevision) &&
  isSealRevision(input.expectedSealRevision)
    ? invoker.invoke(definitions.stageLaneSuccessor, [
        input.laneId,
        {
          analyzerIdentity: input.analyzerIdentity,
          catalogBasis: input.catalogBasis,
          classificationBasis: input.classificationBasis,
          coreActiveRevision: input.coreActiveRevision,
          coreInvalidationRevision: input.coreInvalidationRevision,
          coverageDigest: input.coverageDigest,
          coverageSetId: input.coverageSetId,
          generationKey: input.generationKey,
          policyEpoch: input.policyEpoch,
          releaseDeadline: input.releaseDeadline === null ? null : DateTime.formatIso(input.releaseDeadline),
          sealRevision: (BigInt(input.expectedSealRevision) + 1n).toString(),
          sliceBasisKey: input.sliceBasisKey,
          validFrom: input.validFrom,
          validUntil: input.validUntil,
        },
        input.expectedSealRevision,
        input.runnerId,
      ])
    : Effect.succeed([]);

/**
 * Zero rows: the lane is not current and VERIFIED under this generation, or a group unit it needs does not serve yet.
 * The slice then points at exactly the named units and at none for a group not named.
 */
export const promoteLane = (
  invoker: ScopedRoutineInvoker,
  input: {
    attributeRoleBindings: Readonly<Record<string, string>>;
    expectedConfigurationGeneration: number;
    expectedProfileFingerprint: string;
    groupUnits: readonly WantedGroupUnit[];
    laneId: string;
  },
) =>
  invoker.invoke(definitions.promoteLane, [
    input.laneId,
    input.attributeRoleBindings,
    input.expectedConfigurationGeneration,
    input.expectedProfileFingerprint,
    wantedOf(input.groupUnits),
  ]);

const decodeSliceMetricLayout = Schema.decodeUnknownEffect(SliceMetricLayoutSchema, { onExcessProperty: 'error' });

const recoverSeller = Effect.fn('RunState.recoverSeller')(function* recoverSeller(
  invoker: ScopedRoutineInvoker,
  runnerId: string | undefined,
  requestId: string,
) {
  if (runnerId === undefined || runnerId.length === 0) {
    return yield* new RecoveryFenceRejected({ reason: 'unbound_runner' });
  }
  if (!isRequestId(requestId)) {
    return yield* new RecoveryFenceRejected({ reason: 'invalid_request_id' });
  }
  const rows = yield* invoker.invoke(definitions.recoverSeller, [runnerId, requestId]);
  const [receipt] = rows;
  if (rows.length !== 1 || !isRecoveryReceipt(receipt)) {
    return yield* new RecoveryFenceRejected({ reason: 'invalid_receipt' });
  }
  return receipt.recovery_epoch;
});

export const makeRunState = (
  invoker: ScopedRoutineInvoker,
  { runnerId }: { readonly runnerId: string } | { readonly runnerId?: undefined } = {},
) => ({
  claimRunnerLease: (input: Parameters<typeof claimRunnerLease>[1]) => claimRunnerLease(invoker, input),
  claimSliceRun: (input: {
    generationKey: string;
    laneId: string;
    leaseDurationMs: number;
    rebuildVersion: string;
    runId: string;
    runnerId: string;
  }) =>
    invoker.invoke(definitions.claimSliceRun, [
      input.laneId,
      input.runId,
      input.generationKey,
      input.rebuildVersion,
      input.runnerId,
      input.leaseDurationMs,
    ]),
  finishRun: (input: { runId: string; runnerId: string; status: 'ABANDONED' | 'ACTIVATED' }) =>
    invoker.invoke(definitions.finishRun, [input.runId, input.runnerId, input.status]),
  nextSliceVersion: (input: Parameters<typeof nextSliceVersion>[1]) => nextSliceVersion(invoker, input),
  promoteLane: (input: Parameters<typeof promoteLane>[1]) => promoteLane(invoker, input),
  /** The status of this exact claim of this lane, terminal claims included. */
  readClaimStatus: (input: { readonly laneId: string; readonly runId: string }) =>
    invoker.invoke(definitions.readClaimStatus, [input.laneId, input.runId]).pipe(
      Effect.flatMap((rows) => atMostOne(rows, runRoutines.readClaimStatus.routineKey)),
      Effect.map(Option.map(({ claimStatus }) => claimStatus)),
    ),
  /** The lane joined to its owning slice of the verified seller. */
  readLaneSlice: (input: { readonly laneId: string }) =>
    invoker
      .invoke(definitions.readLaneSlice, [input.laneId])
      .pipe(Effect.flatMap((rows) => atMostOne(rows, runRoutines.readLaneSlice.routineKey))),
  /** The seller's lane work document under the held runner row: active configuration, live slices and lanes. */
  readLaneWork: () =>
    invoker.invoke(definitions.readLaneWork, []).pipe(
      Effect.mapError(failedRoutine(runRoutines.readLaneWork.routineKey)),
      Effect.flatMap((rows) => atMostOne(rows, runRoutines.readLaneWork.routineKey)),
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.fail(unavailable('Projection runner row is missing for the lane work read')),
          onSome: ({ work }) => Effect.succeed(work),
        }),
      ),
    ),
  /** Every tuple an acknowledged ENROLL of the seller named, whether or not any slice exists for it. */
  readDiscoveryTuples: () =>
    invoker
      .invoke(definitions.readDiscoveryTuples, [])
      .pipe(Effect.mapError(failedRoutine(runRoutines.readDiscoveryTuples.routineKey))),
  /** Enrolled slices of the seller that no lane serves, at the current committed recovery epoch. */
  readPendingSlices: () =>
    invoker.invoke(definitions.readPendingSlices, []).pipe(Effect.map((rows) => rows.map(({ sliceId }) => sliceId))),
  /** The claimed run's page receipts in owner page order; the checkpoint reader decodes the cursors. */
  readRunPages: (input: { readonly runId: string }) =>
    invoker.invoke(definitions.readRunPages, [input.runId]).pipe(
      Effect.map((rows) =>
        rows.map(({ cursorAfter, documentCount, pageFingerprint, pageIndex }) => ({
          cursorAfter,
          documentCount,
          fingerprint: pageFingerprint,
          pageIndex,
        })),
      ),
    ),
  /** One exact run of the seller with its write-ahead records; terminal runs and older epochs included. */
  readRunRecord: (input: { readonly runId: string }) =>
    invoker.invoke(definitions.readRunRecord, [input.runId]).pipe(
      Effect.mapError(failedRoutine(runRoutines.readRunRecord.routineKey)),
      Effect.flatMap((rows) => atMostOne(rows, runRoutines.readRunRecord.routineKey)),
    ),
  /** The failed attempts of one run's current stall: none when it is not stalled or not a run of the seller. */
  readRunStall: (input: { readonly runId: string }) =>
    invoker.invoke(definitions.readRunStall, [input.runId]).pipe(
      Effect.mapError(failedRoutine(runRoutines.readRunStall.routineKey)),
      Effect.flatMap((rows) =>
        decodeRows.stall(rows).pipe(Effect.mapError(rejectedRow(runRoutines.readRunStall.routineKey))),
      ),
      Effect.flatMap((rows) => atMostOne(rows, runRoutines.readRunStall.routineKey)),
      Effect.map(Option.flatMap(({ failedAttempts }) => failedAttempts)),
    ),
  /**
   * Retired lanes of the seller's retired slices whose Core unit is not reclaimed yet, at most `limit` under the lease:
   * the lanes due now first, then those still backing off.
   */
  readRetiredLanes: (limit: number) =>
    runnerId === undefined || runnerId.length === 0
      ? Effect.fail(unboundRunner())
      : invoker.invoke(definitions.readRetiredLanes, [runnerId, limit]).pipe(
          Effect.mapError(failedRoutine(runRoutines.readRetiredLanes.routineKey)),
          Effect.flatMap((rows) =>
            decodeRows.retiredLanes(rows).pipe(Effect.mapError(rejectedRow(runRoutines.readRetiredLanes.routineKey))),
          ),
        ),
  /**
   * Record one retired lane's reclamation step under the lease: a failure counts one more failed attempt and keeps the
   * lane out of the batch for `retryInMs`; `none` clears them. Answers the recorded retry instant: none after a clear, or
   * when the lane is no longer a retired lane of a retired slice.
   */
  recordLaneReclamationAttempt: (input: {
    readonly failure: Option.Option<{ readonly code: LaneReclamationFailure; readonly retryInMs: number }>;
    readonly laneId: string;
  }) =>
    runnerId === undefined || runnerId.length === 0
      ? Effect.fail(unboundRunner())
      : invoker
          .invoke(definitions.recordLaneReclamationAttempt, [
            runnerId,
            input.laneId,
            input.failure.pipe(
              Option.map(({ code }) => code),
              Option.getOrNull,
            ),
            input.failure.pipe(
              Option.map(({ retryInMs }) => retryInMs),
              Option.getOrNull,
            ),
          ])
          .pipe(
            Effect.mapError(failedRoutine(runRoutines.recordLaneReclamationAttempt.routineKey)),
            Effect.flatMap((rows) =>
              decodeRows
                .retry(rows)
                .pipe(Effect.mapError(rejectedRow(runRoutines.recordLaneReclamationAttempt.routineKey))),
            ),
            Effect.flatMap((rows) => atMostOne(rows, runRoutines.recordLaneReclamationAttempt.routineKey)),
            Effect.map((row) =>
              row.pipe(
                Option.flatMap(({ retryAtMs }) => retryAtMs),
                Option.map(Number),
              ),
            ),
          ),
  /** Stored slices of the verified seller for the planner, retired ones included. */
  readSlices: () => readSlices(invoker),
  /** Remember the tuple of an ENROLL in the transaction that acknowledges it; fails when the runner row is missing. */
  recordDiscoveryTuple: (input: {
    readonly languageTag: string;
    readonly marketId: string;
    readonly storefrontAppId: string;
  }) =>
    invoker.invoke(definitions.recordDiscoveryTuple, [input.storefrontAppId, input.marketId, input.languageTag]).pipe(
      Effect.mapError(failedRoutine(runRoutines.recordDiscoveryTuple.routineKey)),
      Effect.flatMap((rows) =>
        rows.length === 1 ? Effect.void : Effect.fail(unavailable('Projection enrolled tuple could not be recorded')),
      ),
    ),
  recordRunPage: (input: Parameters<typeof recordRunPage>[1]) => recordRunPage(invoker, input),
  /**
   * Count one more failed attempt of the RUNNING run under this delivery's live lease, over exactly the failed attempts
   * read before; false when the run is not this runner's, has ended or another write counted first.
   */
  recordRunStall: (input: {
    readonly code: RunStallCode;
    readonly expected: Option.Option<number>;
    readonly owner: Option.Option<RunStallOwner>;
    readonly runId: string;
  }) =>
    runnerId === undefined || runnerId.length === 0
      ? Effect.fail(unboundRunner())
      : invoker
          .invoke(definitions.recordRunStall, [
            runnerId,
            input.runId,
            Option.getOrNull(input.expected),
            input.code,
            Option.getOrNull(input.owner),
          ])
          .pipe(
            Effect.mapError(failedRoutine(runRoutines.recordRunStall.routineKey)),
            Effect.map((rows) => rows.length === 1),
          ),
  recoverSeller: (input: { requestId: string }) => recoverSeller(invoker, runnerId, input.requestId),
  requestLane: (input: {
    attributeRoleBindings: Readonly<Record<string, string>>;
    laneId: string;
    profileFingerprint: string;
    sliceId: string;
  }) =>
    invoker.invoke(definitions.requestLane, [
      input.sliceId,
      input.laneId,
      input.profileFingerprint,
      input.attributeRoleBindings,
    ]),
  retireSlice: (input: { sliceId: string }) => invoker.invoke(definitions.retireSlice, [input.sliceId]),
  sealLane: (input: Parameters<typeof sealLane>[1]) => sealLane(invoker, input),
  stageLaneSuccessor: (input: Parameters<typeof stageLaneSuccessor>[1]) => stageLaneSuccessor(invoker, input),
  upsertSlicePlan: (input: {
    /** The one company a B2B slice serves; null plans the B2C Guest slice. */
    counterpartyId: string | null;
    languageTag: string;
    marketId: string;
    plannedFrom: { readonly metricLayout: SliceMetricLayout; readonly [evidence: string]: Schema.Json };
    sliceId: string;
    storefrontAppId: string;
  }) =>
    decodeSliceMetricLayout(input.plannedFrom.metricLayout).pipe(
      Effect.flatMap((metricLayout) =>
        invoker.invoke(definitions.upsertSlicePlan, [
          input.sliceId,
          input.storefrontAppId,
          input.marketId,
          input.languageTag,
          { ...input.plannedFrom, metricLayout },
          input.counterpartyId,
        ]),
      ),
    ),
  /** Compare-and-set one retired lane's reclamation under this delivery's lease while its slice is retired. */
  writeLaneReclamation: (input: {
    readonly expected: object | null;
    readonly laneId: string;
    readonly value: object;
  }) =>
    runnerId === undefined || runnerId.length === 0
      ? Effect.fail(unboundRunner())
      : invoker.invoke(definitions.writeLaneReclamation, [runnerId, input.laneId, input.expected, input.value]).pipe(
          Effect.mapError(failedRoutine(runRoutines.writeLaneReclamation.routineKey)),
          Effect.map((rows) => rows.length === 1),
        ),
  /** Compare-and-set one section of the run's records under this delivery's lease; false when refused. */
  writeRunRecord: (input: {
    readonly expected: object | null;
    readonly runId: string;
    readonly section: RunRecordSection;
    readonly value: object;
  }) =>
    runnerId === undefined || runnerId.length === 0
      ? Effect.fail(unboundRunner())
      : invoker
          .invoke(definitions.writeRunRecord, [runnerId, input.runId, input.section, input.expected, input.value])
          .pipe(
            Effect.mapError(failedRoutine(runRoutines.writeRunRecord.routineKey)),
            Effect.map((rows) => rows.length === 1),
          ),
});

export type RunState = ReturnType<typeof makeRunState>;

export const RunStateLive = Layer.succeed(RunStateService, { forScope: makeRunState });
