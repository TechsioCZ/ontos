import { coreSearchStableJson } from '@app/core-runtime/search/structured/contracts';
import { CoreSearchProjectionUnavailable } from '@app/core-runtime';
import { Clock, Effect, Option, Result, Schema } from 'effect';

import type { resumeDiscoveryRun } from '../run/rebuild.ts';
import type { RunnerRequest, RunnerStepResult, RunnerSteps } from '../runner/run.ts';
import type { LaneDescriptor, LaneWork, LaneWorkLane, LaneWorkRun, LaneWorkSlice } from './descriptor.ts';

export const laneUnavailable = (reason: string, cause?: unknown) =>
  new CoreSearchProjectionUnavailable({ cause, code: 'core_search_projection_unavailable', reason });

/** One slice the runner must bring to a serving lane; `rebuild` asks for new bytes even when one serves. */
export interface LaneTarget {
  readonly rebuild: boolean;
  readonly sliceId: string;
}

/** What the stored lanes of a slice require for the active descriptor. */
export type LaneChoice =
  | { readonly kind: 'CLAIM'; readonly lane: LaneWorkLane }
  | { readonly kind: 'CURRENT' }
  | { readonly kind: 'PROMOTE'; readonly lane: LaneWorkLane }
  | { readonly kind: 'REQUEST' };

const sameTuple = (slice: LaneWorkSlice, request: RunnerRequest['request']) =>
  slice.languageTag === request.languageTag &&
  slice.marketId === request.marketId &&
  slice.storefrontAppId === request.storefrontAppId;

/**
 * A REBUILD the runner queued for one lane names its slice and rebuilds only that slice, so a company's stale seal
 * never rebuilds the Guest slice or another company. An Action REBUILD names a tuple and covers all of its slices.
 */
const namesSlice = (slice: LaneWorkSlice, { request, sliceId }: Pick<RunnerRequest, 'request' | 'sliceId'>) =>
  sliceId === undefined ? sameTuple(slice, request) : sliceId === slice.sliceId;

const needsBuild = (slice: LaneWorkSlice) =>
  Option.isNone(slice.servingLaneId) || slice.lanes.some(({ run }) => Option.isSome(run));

/**
 * A sealed lane that does not serve: the successor of a serving slice that waits for its group units, or a lane a
 * configuration candidate asked for. The idle check claims such a slice, so a waiting successor is promoted (or, once
 * its seal passed, rebuilt) at a later wake; a candidate's lane leaves the slice CURRENT.
 */
const holdsSealedLane = (slice: LaneWorkSlice) => slice.lanes.some(({ state }) => state === 'VERIFIED');

/**
 * The slices this turn works on: every live slice a REBUILD names, then every live slice without a serving
 * lane or with an open run. Check idle serving slices last: an old document layout needs a rebuild even
 * without an owner change, but must not jump the queue ahead of an explicit request or unfinished work.
 */
export const laneTargets = (work: LaneWork, requests: readonly RunnerRequest[]): readonly LaneTarget[] => {
  const rebuilds = requests.filter(({ request }) => request.kind === 'REBUILD');
  const rebuilt = (slice: LaneWorkSlice) => rebuilds.some((entry) => namesSlice(slice, entry));
  return [
    ...work.slices.flatMap((slice) => (rebuilt(slice) ? [{ rebuild: true, sliceId: slice.sliceId }] : [])),
    ...work.slices.flatMap((slice) =>
      !rebuilt(slice) && needsBuild(slice) ? [{ rebuild: false, sliceId: slice.sliceId }] : [],
    ),
    ...work.slices.flatMap((slice) =>
      !rebuilt(slice) && !needsBuild(slice) ? [{ rebuild: false, sliceId: slice.sliceId }] : [],
    ),
  ];
};

/**
 * The lane of the slice that indexes exactly this descriptor decides: none yet is requested, a sealed but
 * unpromoted lane is promoted, the serving lane is current unless a rebuild was asked for or a run of it is
 * still open, and anything else is claimed and built.
 *
 * The seal of a sealed lane is judged by the claim, not here: the work has no release deadline and no database
 * clock. The claim asks `request_lane` first whenever this answers PROMOTE, which retires a sealed lane whose seal or
 * release deadline has passed at the database clock; the claim then chooses again and builds a fresh lane. So a claim
 * never answers PROMOTE for an expired lane, however long the lane waited for its group units.
 */
export const chooseLane = (slice: LaneWorkSlice, descriptor: LaneDescriptor, rebuild: boolean): LaneChoice => {
  const bindings = coreSearchStableJson(descriptor.attributeRoleBindings);
  const lane = slice.lanes.find(
    (candidate) =>
      candidate.profileFingerprint === descriptor.profileFingerprint &&
      coreSearchStableJson(candidate.attributeRoleBindings) === bindings,
  );
  if (lane === undefined) {
    return { kind: 'REQUEST' };
  }
  if (lane.state === 'VERIFIED') {
    return { kind: 'PROMOTE', lane };
  }
  const serving = lane.state === 'SERVING' && Option.contains(slice.servingLaneId, lane.laneId);
  return serving && !rebuild && Option.isNone(lane.run) ? { kind: 'CURRENT' } : { kind: 'CLAIM', lane };
};

/** A lane claimed for this delivery: the run to resume or start, at the lane's current seal revision. */
export interface ClaimedLane {
  readonly kind: 'BUILD';
  readonly lane: LaneWorkLane;
  readonly run: { readonly [K in keyof LaneWorkRun]: string };
  readonly sliceId: string;
  readonly sliceState: LaneWorkSlice['state'];
}

export type LaneClaim =
  | ClaimedLane
  | { readonly kind: 'BUSY' }
  | { readonly kind: 'CURRENT' }
  | Extract<LaneChoice, { kind: 'PROMOTE' }>;

type BuildOutcome = Effect.Success<ReturnType<typeof resumeDiscoveryRun>>;

/**
 * How a promotion ended: the lane serves; it waits because a group unit the active configuration asks of its slice
 * does not serve yet (D26 section 4); or it was refused for another reason (generation, profile or seal moved).
 */
export const LanePromotionSchema = Schema.Literals(['REFUSED', 'SERVING', 'WAITING']);
export type LanePromotion = typeof LanePromotionSchema.Type;

/** The seller-scoped work behind one lane-building turn; every member opens its own bounded transaction. */
export interface LaneBuildPorts<E> {
  readonly build: (claim: ClaimedLane, descriptor: LaneDescriptor) => Effect.Effect<BuildOutcome, E>;
  readonly claim: (target: LaneTarget, descriptor: LaneDescriptor) => Effect.Effect<LaneClaim, E>;
  readonly describe: (work: LaneWork, slice: LaneWorkSlice) => Effect.Effect<LaneDescriptor, E>;
  readonly needsDocumentRebuild: (work: LaneWork, slice: LaneWorkSlice) => Effect.Effect<boolean, E>;
  readonly promote: (lane: LaneWorkLane, descriptor: LaneDescriptor) => Effect.Effect<LanePromotion, E>;
  readonly readWork: Effect.Effect<LaneWork, E>;
}

const done = 'DONE';
const pendingOutcome = 'PENDING';
/** Tried and not served: the slice stays a target, but the next attempt waits for the idle wake. */
const retryLater = 'RETRY';
/**
 * Sealed, and its promotion waits for a group unit. The group build retries at the seller's ordinary wakes, so this
 * asks for no short wake, holds no REBUILD (the rebuilt lane is sealed) and keeps no other slice or seller waiting; the
 * sealed lane keeps its slice a target, and a later wake promotes it once the unit serves.
 */
const waitsForGroups = 'WAITING';

const promotionOutcomes = { REFUSED: pendingOutcome, SERVING: done, WAITING: waitsForGroups } as const;
const promotionOutcome = (promotion: LanePromotion) => promotionOutcomes[promotion];

const buildClaimed = Effect.fn('CommerceSearch.buildClaimedDiscoveryLane')(function* buildClaimed<E>(
  ports: LaneBuildPorts<E>,
  claimed: { readonly claim: LaneClaim; readonly descriptor: LaneDescriptor },
) {
  const { claim, descriptor } = claimed;
  if (claim.kind === 'CURRENT') {
    return done;
  }
  if (claim.kind === 'BUSY') {
    return pendingOutcome;
  }
  if (claim.kind === 'PROMOTE') {
    return promotionOutcome(yield* ports.promote(claim.lane, descriptor));
  }
  const outcome = yield* ports.build(claim, descriptor);
  if (outcome === 'DEFERRED') {
    return pendingOutcome;
  }
  if (outcome === 'ABANDONED') {
    return retryLater;
  }
  // An in-place rebuild of the serving lane is resealed in place; a new lane serves only once promoted.
  return claim.lane.state === 'SERVING' ? done : promotionOutcome(yield* ports.promote(claim.lane, descriptor));
});

const buildTarget = Effect.fn('CommerceSearch.buildDiscoveryLaneTarget')(function* buildTarget<E>(
  ports: LaneBuildPorts<E>,
  { target, work }: { readonly target: LaneTarget; readonly work: LaneWork },
) {
  const slice = work.slices.find(({ sliceId }) => sliceId === target.sliceId);
  if (slice === undefined) {
    return done;
  }
  const idle = !target.rebuild && !needsBuild(slice);
  const relayout = idle && (yield* ports.needsDocumentRebuild(work, slice));
  if (idle && !relayout && !holdsSealedLane(slice)) {
    return done;
  }
  const descriptor = yield* ports.describe(work, slice);
  const claim = yield* ports.claim(relayout ? { ...target, rebuild: true } : target, descriptor);
  const outcome = yield* buildClaimed(ports, { claim, descriptor });
  if (outcome === waitsForGroups) {
    // Staff read the same in the projection status: a sealed lane beside units that still build or are requested.
    yield* Effect.logInfo('commerce-search.lane-waits-for-group-units').pipe(
      Effect.annotateLogs({ sliceId: slice.sliceId }),
    );
  }
  return outcome;
});

/** One target within the turn: nothing after the deadline, and a failure is retried at the idle wake. */
const visitTarget = Effect.fn('CommerceSearch.visitDiscoveryLaneTarget')(function* visitTarget<E>(
  ports: LaneBuildPorts<E>,
  turn: { readonly deadlineMs: number; readonly target: LaneTarget; readonly work: LaneWork },
) {
  if ((yield* Clock.currentTimeMillis) >= turn.deadlineMs) {
    return pendingOutcome;
  }
  const outcome = yield* Effect.result(buildTarget(ports, turn));
  if (Result.isFailure(outcome)) {
    yield* Effect.logWarning('Discovery lane build failed; the slice will be retried', outcome.failure);
    return retryLater;
  }
  return outcome.success;
});

type BuildRequestedLanesInput = Pick<
  Parameters<RunnerSteps<never>['buildRequestedLanes']>[0],
  'completeRebuild' | 'deadlineMs' | 'requests'
>;

/**
 * Build every targeted slice to a sealed, serving lane, one slice at a time until the turn deadline. A target
 * that defers or finds its run held elsewhere keeps the turn pending (a short wake, its REBUILD unacknowledged).
 * A requested rebuild that fails or is abandoned must stay queued: a damaged serving lane can still have
 * current owner stamps. Acknowledge successful siblings independently so a retry never rebuilds them too.
 * Unrequested failures stay eligible for the idle wake. A lane sealed but waiting for its group units finishes its
 * REBUILD and keeps nothing pending: its promotion is retried at the ordinary wakes.
 */
export const buildRequestedLanes = Effect.fn('CommerceSearch.buildRequestedLanes')(function* buildRequestedLanes<E>(
  ports: LaneBuildPorts<E>,
  input: BuildRequestedLanesInput,
) {
  const work = yield* ports.readWork;
  const finished = new Set<string>();
  const visit = Effect.fnUntraced(function* visit(target: LaneTarget) {
    const outcome = yield* visitTarget(ports, { deadlineMs: input.deadlineMs, target, work });
    const sealed = outcome === done || outcome === waitsForGroups;
    if (!sealed || !target.rebuild) {
      return outcome === pendingOutcome || (target.rebuild && !sealed);
    }
    finished.add(target.sliceId);
    const slice = work.slices.find(({ sliceId }) => sliceId === target.sliceId);
    if (slice === undefined) {
      return true;
    }
    const ids = input.requests.flatMap((entry) =>
      entry.request.kind === 'REBUILD' &&
      namesSlice(slice, entry) &&
      work.slices.every((other) => !namesSlice(other, entry) || finished.has(other.sliceId))
        ? [entry.requestId]
        : [],
    );
    if (ids.length > 0) {
      yield* input.completeRebuild(ids);
    }
    return false;
  });
  const waiting = yield* Effect.forEach(laneTargets(work, input.requests), visit, { concurrency: 1 });
  return { pending: waiting.includes(true) } satisfies RunnerStepResult;
});
