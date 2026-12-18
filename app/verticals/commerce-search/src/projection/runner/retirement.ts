import { CORE_SEARCH_EMPTY_GENERATION_DIGEST } from '@app/core-runtime';
import type { CoreSearchProjectionStoreService, OutboxWorkerHandlerContext } from '@app/core-runtime';
import type {
  CoreSearchStructuredRetireInput,
  CoreSearchStructuredStoreService,
} from '@app/core-runtime/search/structured/contracts';
import { Clock, Effect } from 'effect';

import type { LaneReclamationFailure } from '../../database/lane-reclamation-failures.ts';
import { encodeDiscoveryRetirementCoverage } from '../run/activation-proof.ts';
import { discoveryProjectionUnit } from '../run/registration.ts';

const retirementBatchRows = 10_000;
type Unit = CoreSearchStructuredRetireInput['unit'];
type Core = Pick<CoreSearchStructuredStoreService, 'retireGenerations'> &
  Pick<CoreSearchProjectionStoreService, 'readGenerationForWorker' | 'rebuildGeneration'>;
type Failure = Effect.Error<ReturnType<Core['retireGenerations']>>;
type ActivationFailure = Failure | Effect.Error<ReturnType<typeof encodeDiscoveryRetirementCoverage>>;

export interface DiscoveryRetirementLane {
  readonly laneId: string;
  readonly sliceId: string;
  readonly state: 'RETIRED' | 'EMPTY_ACTIVE' | 'SUPERSEDED';
}

interface EmptyGenerationIntent {
  readonly expectedActiveRevision: string;
  readonly expectedInvalidationRevision: string;
  readonly generationKey: string;
  readonly rebuildVersion: string;
}

export interface DiscoveryRetirementPorts {
  /** CAS the durable pending job to EMPTY_ACTIVE for this exact intent. */
  readonly confirmEmpty: (
    lane: DiscoveryRetirementLane,
    intent: EmptyGenerationIntent,
  ) => Effect.Effect<boolean, Failure>;
  readonly core: Core;
  /** Acknowledge only the observed cleanup job; must not acknowledge a newer activation's job. */
  readonly finish: (lane: DiscoveryRetirementLane) => Effect.Effect<void, Failure>;
  /** Reserve or replay one empty-generation identity with its Core pre-fences. */
  readonly prepareEmpty: (lane: DiscoveryRetirementLane, unit: Unit) => Effect.Effect<EmptyGenerationIntent, Failure>;
  readonly readLanes: () => Effect.Effect<readonly DiscoveryRetirementLane[], Failure>;
  /**
   * Run only for this exact reserved intent and authoritative RETIRED slice in the verified scope.
   * Serialize with re-enrollment and intent replacement through the callback; a stale job returns false.
   */
  readonly withRetirementIntent: (
    context: OutboxWorkerHandlerContext,
    unit: Unit,
    lane: DiscoveryRetirementLane,
    intent: EmptyGenerationIntent,
    work: Effect.Effect<boolean, ActivationFailure>,
  ) => Effect.Effect<boolean, ActivationFailure>;
}

const prioritizeRetirement = (rows: readonly DiscoveryRetirementLane[]) => {
  const priority = { EMPTY_ACTIVE: 1, RETIRED: 2, SUPERSEDED: 0 } as const;
  const lanes = new Map<string, DiscoveryRetirementLane>();
  for (const lane of rows) {
    const previous = lanes.get(lane.laneId);
    if (previous === undefined || priority[lane.state] > priority[previous.state]) {
      lanes.set(lane.laneId, lane);
    }
  }
  return lanes;
};

const activateReservedEmpty = Effect.fn('CommerceSearch.activateReservedEmpty')(function* activate(
  lane: DiscoveryRetirementLane,
  unit: Unit,
  context: OutboxWorkerHandlerContext,
  ports: DiscoveryRetirementPorts,
  intent: EmptyGenerationIntent,
) {
  const { expectedActiveRevision, expectedInvalidationRevision, generationKey, rebuildVersion } = intent;
  const coverage = yield* encodeDiscoveryRetirementCoverage({
    _tag: 'commerce_search_discovery_retirement_v1',
    expectedActiveRevision,
    expectedInvalidationRevision,
    generationKey,
    laneId: lane.laneId,
    rebuildVersion,
    sliceId: lane.sliceId,
  });
  const command = {
    ...unit,
    expectedActiveRevision,
    expectedDocumentCount: 0,
    expectedInvalidationRevision,
    generationKey,
  };
  const read = () => ports.core.readGenerationForWorker(unit, context);
  const current = yield* read();
  const activeRevision = (BigInt(expectedActiveRevision) + 1n).toString();
  let expectedDigest = CORE_SEARCH_EMPTY_GENERATION_DIGEST;
  if (current.activeGenerationKey !== generationKey) {
    const stage = yield* ports.core.rebuildGeneration({ ...command, kind: 'begin', rebuildVersion }, context);
    if (
      stage.documentCount !== 0 ||
      stage.generationKey !== generationKey ||
      stage.digest !== CORE_SEARCH_EMPTY_GENERATION_DIGEST
    ) {
      return false;
    }
    expectedDigest = stage.digest;
  } else if (current.activeRevision !== activeRevision || current.rebuildVersion !== rebuildVersion) {
    return false;
  }
  // Core accepts an already-active replay only if its committed manifest and original fences match.
  const activation = yield* ports.core.rebuildGeneration(
    { ...command, coverage, expectedDigest, kind: 'activate' },
    context,
  );
  if (
    activation.status !== 'active' ||
    activation.documentCount !== 0 ||
    activation.generationKey !== generationKey ||
    activation.digest !== CORE_SEARCH_EMPTY_GENERATION_DIGEST ||
    activation.activeRevision !== activeRevision
  ) {
    return false;
  }
  const active = yield* read();
  return (
    active.activeGenerationKey === generationKey &&
    active.rebuildVersion === rebuildVersion &&
    active.activeRevision === activeRevision &&
    active.coverageVerified &&
    active.coveredInvalidationRevision === expectedInvalidationRevision &&
    active.invalidationRevision === expectedInvalidationRevision &&
    (yield* ports.confirmEmpty(lane, intent))
  );
});

/**
 * What one pass did to one lane: `RECLAIMED` (no row of another generation is left), `CONTINUES` (a batch was deleted
 * and more remain), `DEFERRED` (the pass deadline came first), `REFUSED` (the empty generation was not confirmed: the
 * lane, its reservation or Core's fences moved) or `FAILED`: a stored record or identity that does not encode, Core
 * refusing, or a store unavailable, with the static reason of the failure.
 */
export type DiscoveryRetirementOutcome =
  | { readonly laneId: string; readonly outcome: 'CONTINUES' | 'DEFERRED' | 'RECLAIMED' | 'REFUSED' }
  | {
      readonly failure: LaneReclamationFailure;
      readonly laneId: string;
      readonly outcome: 'FAILED';
      readonly reason: string;
    };

const failed =
  (laneId: string, failure: LaneReclamationFailure) =>
  (reason: string): DiscoveryRetirementOutcome => ({ failure, laneId, outcome: 'FAILED', reason });

/** Each lane's step runs on its own: a lane that fails or is refused never stops the lanes after it. */
export const retireDiscoveryLanes = Effect.fn('CommerceSearch.retireDiscoveryLanes')(function* retire(
  input: { readonly context: OutboxWorkerHandlerContext; readonly deadlineMs: number },
  ports: DiscoveryRetirementPorts,
) {
  const { context, deadlineMs } = input;
  const lanes = prioritizeRetirement(yield* ports.readLanes());
  const reclaim = Effect.fn('CommerceSearch.reclaimDiscoveryUnit')(function* reclaim(lane: DiscoveryRetirementLane) {
    if ((yield* Clock.currentTimeMillis) >= deadlineMs) {
      return 'DEFERRED' as const;
    }
    const unit = yield* discoveryProjectionUnit({ laneId: lane.laneId, tenantId: context.tenantId });
    if (lane.state === 'RETIRED') {
      const intent = yield* ports.prepareEmpty(lane, unit);
      const confirmed = yield* ports.withRetirementIntent(
        context,
        unit,
        lane,
        intent,
        activateReservedEmpty(lane, unit, context, ports, intent),
      );
      if (!confirmed) {
        return 'REFUSED' as const;
      }
    }
    const result = yield* ports.core.retireGenerations({ maxRows: retirementBatchRows, unit }, context);
    if (!result.done) {
      return 'CONTINUES' as const;
    }
    yield* ports.finish(lane);
    return 'RECLAIMED' as const;
  });
  const outcomes = yield* Effect.forEach(
    lanes.values(),
    (lane) =>
      reclaim(lane).pipe(
        Effect.map((outcome): DiscoveryRetirementOutcome => ({ laneId: lane.laneId, outcome })),
        Effect.catchTags({
          CoreSearchProjectionInvalid: ({ reason }) => Effect.succeed(failed(lane.laneId, 'CORE_REFUSED')(reason)),
          CoreSearchProjectionUnavailable: ({ reason }) => Effect.succeed(failed(lane.laneId, 'UNAVAILABLE')(reason)),
          SchemaError: () =>
            Effect.succeed(
              failed(lane.laneId, 'MALFORMED_RECORD')('The lane identity or its reservation does not encode'),
            ),
        }),
      ),
    { concurrency: 1 },
  );
  return { lanes: outcomes, pending: outcomes.some(({ outcome }) => outcome !== 'RECLAIMED') };
});
