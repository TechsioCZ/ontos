import { coreSearchStableJson } from '@app/core-runtime/search/structured/contracts';
import { CoreSearchProjectionUnavailable } from '@app/core-runtime';
import { Clock, Effect, Option, Result } from 'effect';

import type { resumeDiscoveryRun } from '../run/rebuild.ts';
import type { RunnerRequest, RunnerStepResult } from '../runner/run.ts';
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

const needsBuild = (slice: LaneWorkSlice) =>
  Option.isNone(slice.servingLaneId) || slice.lanes.some(({ run }) => Option.isSome(run));

/**
 * The slices this turn works on: every live slice a REBUILD names, then every live slice without a serving
 * lane or with an open run. Check idle serving slices last: an old document layout needs a rebuild even
 * without an owner change, but must not jump the queue ahead of an explicit request or unfinished work.
 */
export const laneTargets = (work: LaneWork, requests: readonly RunnerRequest[]): readonly LaneTarget[] => {
  const rebuilds = requests.flatMap(({ request }) => (request.kind === 'REBUILD' ? [request] : []));
  const rebuilt = (slice: LaneWorkSlice) => rebuilds.some((request) => sameTuple(slice, request));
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

/** The seller-scoped work behind one lane-building turn; every member opens its own bounded transaction. */
export interface LaneBuildPorts<E> {
  readonly build: (claim: ClaimedLane, descriptor: LaneDescriptor) => Effect.Effect<BuildOutcome, E>;
  readonly claim: (target: LaneTarget, descriptor: LaneDescriptor) => Effect.Effect<LaneClaim, E>;
  readonly describe: (work: LaneWork, slice: LaneWorkSlice) => Effect.Effect<LaneDescriptor, E>;
  readonly needsDocumentRebuild: (work: LaneWork, slice: LaneWorkSlice) => Effect.Effect<boolean, E>;
  /** True once the lane is the slice's serving lane. */
  readonly promote: (lane: LaneWorkLane, descriptor: LaneDescriptor) => Effect.Effect<boolean, E>;
  readonly readWork: Effect.Effect<LaneWork, E>;
}

const done = 'DONE';
const pendingOutcome = 'PENDING';
/** Tried and not served: the slice stays a target, but the next attempt waits for the idle wake. */
const retryLater = 'RETRY';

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
    return (yield* ports.promote(claim.lane, descriptor)) ? done : pendingOutcome;
  }
  const outcome = yield* ports.build(claim, descriptor);
  if (outcome === 'DEFERRED') {
    return pendingOutcome;
  }
  if (outcome === 'ABANDONED') {
    return retryLater;
  }
  // An in-place rebuild of the serving lane is resealed in place; a new lane serves only once promoted.
  return claim.lane.state === 'SERVING' || (yield* ports.promote(claim.lane, descriptor)) ? done : pendingOutcome;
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
  if (idle && !(yield* ports.needsDocumentRebuild(work, slice))) {
    return done;
  }
  const descriptor = yield* ports.describe(work, slice);
  const claim = yield* ports.claim(idle ? { ...target, rebuild: true } : target, descriptor);
  return yield* buildClaimed(ports, { claim, descriptor });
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
    yield* Effect.logWarning(
      'Discovery lane build failed; the slice is retried at the next idle wake',
      outcome.failure,
    );
    return retryLater;
  }
  return outcome.success;
});

/**
 * Build every targeted slice to a sealed, serving lane, one slice at a time until the turn deadline. A target
 * that defers or finds its run held elsewhere keeps the turn pending (a short wake, its REBUILD unacknowledged).
 * An abandoned or failed build is retried at the next idle wake instead of in a tight loop: an unserved slice
 * stays a target by itself, and catch-up and reconciliation request a serving lane's rebuild again while its
 * owner stamps still differ. The remaining targets always get their turn.
 */
export const buildRequestedLanes = Effect.fn('CommerceSearch.buildRequestedLanes')(function* buildRequestedLanes<E>(
  ports: LaneBuildPorts<E>,
  input: { readonly deadlineMs: number; readonly requests: readonly RunnerRequest[] },
) {
  const work = yield* ports.readWork;
  const outcomes = yield* Effect.forEach(
    laneTargets(work, input.requests),
    (target) => visitTarget(ports, { deadlineMs: input.deadlineMs, target, work }),
    { concurrency: 1 },
  );
  return { pending: outcomes.includes(pendingOutcome) } satisfies RunnerStepResult;
});
