import type { CoreSearchProjectionUnit, OutboxWorkerHandlerContext } from '@app/core-runtime';
import { Clock, Context, Effect, Option, Result, Schema } from 'effect';
import { SecureRandom } from 'effect/crypto';

import type { LaneReclamationFailure } from '../../database/lane-reclamation-failures.ts';
import { DiscoveryRetirementCoverageSchema } from '../run/activation-proof.ts';
import { discoveryRetirementRegistration } from '../run/registration.ts';
import type { RetiredLaneRow, RunState } from '../run/run-state.ts';
import type { RunStateService } from '../run/run-state-service.ts';
import { allocateDiscoveryProjectionVersion } from '../run/versions.ts';
import { retireDiscoveryLanes } from '../runner/retirement.ts';
import type {
  DiscoveryRetirementLane,
  DiscoveryRetirementOutcome,
  DiscoveryRetirementPorts,
} from '../runner/retirement.ts';
import type { RunnerSteps } from '../runner/run.ts';

import { laneUnavailable } from './build.ts';
import type { DiscoveryLaneStores } from './core-store.ts';

type StepInput = Parameters<RunnerSteps<never>['retire']>[0];
type LeaseScope = Parameters<Parameters<StepInput['withLease']>[0]>[0];
type Intent = Parameters<DiscoveryRetirementPorts['confirmEmpty']>[1];
/** One leased step of the seller's runner; any failure of it is unavailable. */
type Lease = <A, E>(
  reason: string,
  work: (state: RunState, scope: LeaseScope) => Effect.Effect<A, E>,
) => Effect.Effect<A, ReturnType<typeof laneUnavailable>>;

const crypto = SecureRandom.make((size) => globalThis.crypto.getRandomValues(new Uint8Array(size)));
/** The retired lanes one pass reads at most: a batch full of lanes due now may have more behind it. */
export const RECLAMATION_BATCH = 64;
/** How soon a reclamation that is still deleting continues: storage work, never on a shopper's path. */
const RECLAIM_FOLLOW_UP_MS = 30_000;
const FIRST_RETRY_MS = 30_000;
const LAST_RETRY_MS = 3_600_000;
/** The backoff of a lane after its failed attempts so far: 30 s, doubling with every failure in a row, up to an hour. */
export const reclamationRetryMs = (failedAttempts: number) =>
  Math.min(FIRST_RETRY_MS * 2 ** Math.min(failedAttempts, 7), LAST_RETRY_MS);

const { expectedActiveRevision, expectedInvalidationRevision, generationKey, rebuildVersion } =
  DiscoveryRetirementCoverageSchema.fields;
/**
 * A retired lane's reclamation as `slice_lanes.reclamation` stores it: the reserved empty generation with the Core
 * fences it begins under, `EMPTY_ACTIVE` once Core serves it (only then may the unit's other generations be deleted),
 * `RECLAIMED` once no other generation holds a row.
 */
const ReclamationSchema = Schema.Struct({
  expectedActiveRevision,
  expectedInvalidationRevision,
  generationKey,
  rebuildVersion,
  state: Schema.Literals(['RESERVED', 'EMPTY_ACTIVE', 'RECLAIMED']),
});
type Reclamation = typeof ReclamationSchema.Encoded;
const decodeReclamation = Schema.decodeUnknownResult(Schema.OptionFromNullOr(ReclamationSchema), {
  onExcessProperty: 'error',
});

/** The owning slice one empty activation names: bound only around that Core call, after the leased check. */
const CurrentRetirement = Context.Reference<Option.Option<{ readonly laneId: string; readonly sliceId: string }>>(
  'CommerceSearch.CurrentRetirement',
  { defaultValue: () => Option.none() },
);

const bindRetirement = (lane: DiscoveryRetirementLane) => (current: Context.Context<never>) =>
  Context.add(current, CurrentRetirement, Option.some({ laneId: lane.laneId, sliceId: lane.sliceId }));

const readBoundSlice = Effect.fn('CommerceSearch.readRetiredLaneSlice')(function* readBoundSlice(
  unit: CoreSearchProjectionUnit,
  context: OutboxWorkerHandlerContext,
  delivery: OutboxWorkerHandlerContext,
) {
  const bound = yield* CurrentRetirement;
  return bound.pipe(
    Option.filter(({ laneId }) => context === delivery && laneId === unit.projection.sliceKey),
    Option.map(({ laneId, sliceId }) => ({ laneId, sliceId, state: 'RETIRED' as const })),
  );
});

/** The retire slot of one runner turn: its deadline and the seller lease of the delivery's runner. */
export interface ReclamationTurn {
  readonly deadlineMs: number;
  readonly runnerId: string;
  readonly withLease: StepInput['withLease'];
}

export interface ReclamationDelivery {
  readonly context: OutboxWorkerHandlerContext;
  readonly runState: RunStateService['Service'];
  readonly stores: DiscoveryLaneStores['Service'];
}

const reserved = (intent: Intent): Reclamation => ({ ...intent, state: 'RESERVED' });
const intentOf = (reclamation: Reclamation): Intent => ({
  expectedActiveRevision: reclamation.expectedActiveRevision,
  expectedInvalidationRevision: reclamation.expectedInvalidationRevision,
  generationKey: reclamation.generationKey,
  rebuildVersion: reclamation.rebuildVersion,
});

/** The failure a lane's step is recorded under: a refused empty generation is Core refusing it. */
const failureOf = (outcome: DiscoveryRetirementOutcome): LaneReclamationFailure | undefined => {
  if (outcome.outcome === 'REFUSED') {
    return 'CORE_REFUSED';
  }
  return outcome.outcome === 'FAILED' ? outcome.failure : undefined;
};

/** The static reason of a failed step; never a stored value, a Product or the company. */
const reasonOf = (outcome: DiscoveryRetirementOutcome) =>
  outcome.outcome === 'FAILED' ? outcome.reason : 'The empty generation was not confirmed';

const failedLane = (laneId: string, failure: LaneReclamationFailure, reason: string): DiscoveryRetirementOutcome => ({
  failure,
  laneId,
  outcome: 'FAILED',
  reason,
});

/**
 * Record one lane's step: a failure counts one more failed attempt with its backoff and is logged by lane id and code;
 * a step that worked after failures clears them. Answers the recorded retry instant of a failure.
 */
const recordAttempt = Effect.fn('CommerceSearch.recordLaneReclamationAttempt')(function* recordAttempt(
  lease: Lease,
  row: RetiredLaneRow | undefined,
  outcome: DiscoveryRetirementOutcome,
) {
  const failure = failureOf(outcome);
  if (row === undefined || outcome.outcome === 'DEFERRED' || (failure === undefined && row.failedAttempts === 0)) {
    return [];
  }
  const retryInMs = reclamationRetryMs(row.failedAttempts);
  const retryAt = yield* lease('The reclamation attempt could not be recorded', (state) =>
    state.recordLaneReclamationAttempt({
      failure: failure === undefined ? Option.none() : Option.some({ code: failure, retryInMs }),
      laneId: outcome.laneId,
    }),
  );
  // No record means the lane is no longer a retired lane of a retired slice (its company enrolled again): no failure.
  if (failure === undefined || Option.isNone(retryAt)) {
    return [];
  }
  yield* Effect.logWarning('commerce-search.lane-reclamation-failed').pipe(
    Effect.annotateLogs({
      failedAttempts: row.failedAttempts + 1,
      failure,
      laneId: outcome.laneId,
      reason: reasonOf(outcome),
      retryInMs,
    }),
  );
  return [retryAt.value];
});

/** One pass over the decoded lanes due now, through the Core stores of the retirement registration. */
const reclaimLanes = Effect.fn('CommerceSearch.reclaimDecodedLanes')(function* reclaimLanes(input: {
  readonly context: OutboxWorkerHandlerContext;
  readonly deadlineMs: number;
  readonly held: Map<string, Reclamation | null>;
  readonly lanes: readonly DiscoveryRetirementLane[];
  readonly lease: Lease;
  readonly stores: DiscoveryLaneStores['Service'];
}) {
  const { context, deadlineMs, held, lanes, lease, stores } = input;
  const core = yield* stores.forRetirement(
    discoveryRetirementRegistration({ readLaneSlice: (unit, worker) => readBoundSlice(unit, worker, context) }),
  );
  /** One compare-and-set of the lane's reclamation from what it holds; the map follows only an applied write. */
  const write = Effect.fn('CommerceSearch.writeLaneReclamation')(function* write(
    laneId: string,
    value: Reclamation,
    reason: string,
    expected: Reclamation | null = held.get(laneId) ?? null,
  ) {
    const applied = yield* lease(reason, (state) => state.writeLaneReclamation({ expected, laneId, value }));
    if (applied) {
      held.set(laneId, value);
    }
    return applied;
  });
  const ports: DiscoveryRetirementPorts = {
    confirmEmpty: (lane, intent) =>
      write(
        lane.laneId,
        { ...intent, state: 'EMPTY_ACTIVE' },
        'The empty generation could not be confirmed',
        reserved(intent),
      ),
    core: {
      readGenerationForWorker: core.projection.readGenerationForWorker,
      rebuildGeneration: core.projection.rebuildGeneration,
      retireGenerations: core.structured.retireGenerations,
    },
    finish: Effect.fn('CommerceSearch.finishLaneReclamation')(function* finish(lane: DiscoveryRetirementLane) {
      const current = held.get(lane.laneId);
      const done =
        current?.state === 'EMPTY_ACTIVE' &&
        (yield* write(lane.laneId, { ...current, state: 'RECLAIMED' }, 'The reclamation could not be finished'));
      return done ? yield* Effect.void : yield* laneUnavailable('The retired lane moved before its reclamation ended');
    }),
    prepareEmpty: Effect.fn('CommerceSearch.reserveEmptyGeneration')(function* prepareEmpty(
      lane: DiscoveryRetirementLane,
      unit: CoreSearchProjectionUnit,
    ) {
      const current = yield* core.projection.readGenerationForWorker(unit, context);
      const stored = held.get(lane.laneId);
      // Replay the reserved generation while Core still accepts it: begun or active under its own fences.
      if (
        stored?.state === 'RESERVED' &&
        (current.activeGenerationKey === stored.generationKey ||
          (current.activeRevision === stored.expectedActiveRevision &&
            current.invalidationRevision === stored.expectedInvalidationRevision))
      ) {
        return intentOf(stored);
      }
      // Otherwise reserve a new one at Core's current fences, above every version the slice ever allocated (so above
      // every run of the lane) and every version Core activated for the unit.
      const allocated = yield* lease('The empty generation could not be reserved', (_state, scope) =>
        allocateDiscoveryProjectionVersion(scope.routineInvoker, { sliceId: lane.sliceId }),
      );
      const above = BigInt(current.latestProjectionVersion) + 1n;
      const next: Reclamation = {
        expectedActiveRevision: current.activeRevision,
        expectedInvalidationRevision: current.invalidationRevision,
        generationKey: yield* crypto.uuidV4(),
        rebuildVersion: BigInt(allocated) > above ? allocated : above.toString(),
        state: 'RESERVED',
      };
      const applied = yield* write(lane.laneId, next, 'The empty generation could not be reserved');
      return applied
        ? intentOf(next)
        : yield* laneUnavailable('The retired lane moved before its reclamation was reserved');
    }),
    readLanes: () => Effect.succeed(lanes),
    // The replayed write proves, under the lease, that this exact reservation is still the lane's and its slice is
    // still retired; Core then reads that slice from the bound evidence only.
    withRetirementIntent: (worker, unit, lane, intent, work) =>
      write(lane.laneId, reserved(intent), 'The reclamation could not be checked', reserved(intent)).pipe(
        Effect.flatMap((current) =>
          current && worker === context && unit.projection.sliceKey === lane.laneId
            ? work.pipe(Effect.updateContext(bindRetirement(lane)))
            : Effect.succeed(false),
        ),
      ),
  };
  return (yield* retireDiscoveryLanes({ context, deadlineMs }, ports)).lanes;
});

/**
 * Physically remove the Core rows of the seller's retired lanes (#1703): a retired company's or Guest slice's index
 * must not outlive it. Each lane's unit gets an empty generation under a retirement proof, which Core accepts only for
 * the lane's retired owning slice, then every other generation of the unit is deleted in bounded batches. The empty
 * generation stays: its Core fences refuse any late build of the lane (an older version, an older active revision).
 * Every step is a compare-and-set on the lane's reclamation under the seller lease, so a crash at any point is
 * finished by the next pass; the step that ends it also deletes the lane's runs and run pages.
 *
 * Each lane is reclaimed on its own: a lane whose stored record does not decode, or whose step Core refuses or fails,
 * is recorded on the lane (the projection status shows it) and logged by lane id, backs off for longer with every
 * failure in a row, and waits behind the lanes due now, so it never stops the others. Returns when the seller's
 * reclamation needs its next turn: none once no retired lane is left to reclaim.
 */
export const reclaimRetiredLanes = Effect.fn('CommerceSearch.reclaimRetiredLanes')(function* reclaimRetiredLanes(
  delivery: ReclamationDelivery,
  { deadlineMs, runnerId, withLease }: ReclamationTurn,
) {
  const { context, runState, stores } = delivery;
  const lease: Lease = (reason, work) =>
    withLease((scope) => work(runState.forScope(scope.routineInvoker, { runnerId }), scope)).pipe(
      Effect.mapError((cause) => laneUnavailable(reason, cause)),
    );
  const rows = yield* lease('The retired lanes are unavailable', (state) => state.readRetiredLanes(RECLAMATION_BATCH));
  const due = rows.filter((row) => row.due);
  // Each lane's stored record is decoded on its own: one that does not decode fails only its own lane.
  const decoded = due.map(({ laneId, reclamation, sliceId }) => ({
    laneId,
    sliceId,
    stored: decodeReclamation(reclamation),
  }));
  const malformed = decoded.flatMap(({ laneId, stored }) =>
    Result.isFailure(stored)
      ? [failedLane(laneId, 'MALFORMED_RECORD', 'The stored reclamation of the lane does not decode')]
      : [],
  );
  const held = new Map(
    decoded.flatMap(({ laneId, stored }) =>
      Result.isSuccess(stored) ? [[laneId, Option.getOrNull(stored.success)] as const] : [],
    ),
  );
  const lanes = decoded.flatMap(({ laneId, sliceId }): DiscoveryRetirementLane[] =>
    held.has(laneId)
      ? [{ laneId, sliceId, state: held.get(laneId)?.state === 'EMPTY_ACTIVE' ? 'EMPTY_ACTIVE' : 'RETIRED' }]
      : [],
  );
  const outcomes = [
    ...malformed,
    ...(lanes.length === 0 ? [] : yield* reclaimLanes({ context, deadlineMs, held, lanes, lease, stores })),
  ];
  const retries = yield* Effect.forEach(
    outcomes,
    (outcome) =>
      recordAttempt(
        lease,
        due.find(({ laneId }) => laneId === outcome.laneId),
        outcome,
      ),
    { concurrency: 1 },
  );
  // A lane still deleting or cut off by the deadline continues soon, and so does a batch full of lanes due now, which
  // may have more behind it; a lane still backing off waits for its own retry instant.
  const continues =
    due.length === RECLAMATION_BATCH ||
    outcomes.some(({ outcome }) => outcome === 'CONTINUES' || outcome === 'DEFERRED');
  const followUp = continues ? [(yield* Clock.currentTimeMillis) + RECLAIM_FOLLOW_UP_MS] : [];
  const waiting = rows.flatMap(({ due: isDue, retryAtMs }) => (isDue ? [] : Option.toArray(retryAtMs).map(Number)));
  const wakes = [...waiting, ...retries.flat(), ...followUp];
  return wakes.length === 0 ? Option.none() : Option.some(Math.min(...wakes));
});
