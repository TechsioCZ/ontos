import type { ReadServiceFactory, ScopedTransactionExecutor } from '@app/core-runtime';
import { and, asc, desc, eq, lte, sql } from 'drizzle-orm';
import { DateTime, Effect, Option, Schema } from 'effect';

import { CONFIGURATION_READ_PARSE_OPTIONS, ProjectionStatusSchema } from '../../../shared/configuration-contracts.ts';
import type { ProjectionStatus } from '../../../shared/configuration-contracts.ts';
import { discoverySlices, projectionRunners, sliceLanes, sliceRuns } from '../../database/schema.ts';
import { ConfigurationPersistenceUnavailable } from './errors.ts';
import { utcInstantText, withoutNulls } from './reads.ts';

/** The runner's reconciliation interval (design 3.6 default); the one definition reconciliation uses. */
export const PROJECTION_RECONCILIATION_INTERVAL_MS = 900_000;
/** The latest runs reported per slice. */
const RUNS_PER_SLICE = 10;
const RUNNING = 'RUNNING';

const unavailable = (cause: unknown) => new ConfigurationPersistenceUnavailable({ cause });
const decodeStatus = Schema.decodeUnknownEffect(ProjectionStatusSchema, CONFIGURATION_READ_PARSE_OPTIONS);
const LaneValiditySchema = Schema.Struct({
  validFrom: Schema.OptionFromNullOr(Schema.DateTimeUtcFromString),
  validUntil: Schema.OptionFromNullOr(Schema.DateTimeUtcFromString),
});
const decodeValidity = Schema.decodeUnknownOption(LaneValiditySchema);

/**
 * READY while the serving lane's validity has not ended at the read instant, STALE once it has, and
 * UNVERIFIED without a serving lane; the serving lane's validity start is the last verification.
 */
const freshnessOf = (serving: typeof LaneValiditySchema.Encoded | undefined, readAt: DateTime.Utc) => {
  if (serving === undefined) {
    return { freshness: 'UNVERIFIED', lastVerifiedAt: null };
  }
  const current = Option.exists(
    decodeValidity({ validFrom: serving.validFrom, validUntil: serving.validUntil }),
    ({ validUntil }) =>
      Option.match(validUntil, { onNone: () => true, onSome: (end) => DateTime.isGreaterThan(end, readAt) }),
  );
  return { freshness: current ? 'READY' : 'STALE', lastVerifiedAt: serving.validFrom };
};

const readProjectionStatus = Effect.fn('CommerceSearch.readProjectionStatus')(function* readProjectionStatus(
  transaction: ScopedTransactionExecutor,
) {
  const { legalEntityId, tenantId } = transaction.scope;
  if (legalEntityId === undefined) {
    return yield* unavailable('Projection status is read for one selling legal entity');
  }
  const sellerSlices = and(
    eq(discoverySlices.tenantId, tenantId),
    eq(discoverySlices.sellingLegalEntityId, legalEntityId),
  );
  const sliceOfLane = and(
    eq(discoverySlices.tenantId, sliceLanes.tenantId),
    eq(discoverySlices.sliceId, sliceLanes.sliceId),
  );
  const ranked = transaction
    .select({
      laneId: sliceRuns.laneId,
      position:
        sql<number>`row_number() over (partition by ${sliceLanes.sliceId} order by ${sliceRuns.startedAt} desc, ${sliceRuns.runId} desc)`.as(
          'position',
        ),
      runId: sliceRuns.runId,
      sliceId: sliceLanes.sliceId,
      startedAt: utcInstantText(sliceRuns.startedAt).as('started_at_text'),
      status: sliceRuns.status,
      updatedAt: utcInstantText(sliceRuns.updatedAt).as('updated_at_text'),
    })
    .from(sliceRuns)
    .innerJoin(sliceLanes, and(eq(sliceLanes.tenantId, sliceRuns.tenantId), eq(sliceLanes.laneId, sliceRuns.laneId)))
    .innerJoin(discoverySlices, sliceOfLane)
    .where(sellerSlices)
    .as('ranked_runs');
  const [slices, lanes, runs, runners] = yield* Effect.all(
    [
      transaction
        .select({
          languageTag: discoverySlices.languageTag,
          marketId: discoverySlices.marketId,
          servingLaneId: discoverySlices.servingLaneId,
          sliceId: discoverySlices.sliceId,
          state: discoverySlices.state,
          storefrontAppId: discoverySlices.storefrontAppId,
        })
        .from(discoverySlices)
        .where(sellerSlices)
        .orderBy(asc(discoverySlices.sliceId)),
      transaction
        .select({
          laneId: sliceLanes.laneId,
          profileFingerprint: sliceLanes.profileFingerprint,
          sliceId: sliceLanes.sliceId,
          state: sliceLanes.state,
          validFrom: utcInstantText(sliceLanes.validFrom),
          validUntil: utcInstantText(sliceLanes.validUntil),
        })
        .from(sliceLanes)
        .innerJoin(discoverySlices, sliceOfLane)
        .where(sellerSlices)
        .orderBy(asc(sliceLanes.sliceId), asc(sliceLanes.laneId)),
      transaction
        .select({
          laneId: ranked.laneId,
          runId: ranked.runId,
          sliceId: ranked.sliceId,
          startedAt: ranked.startedAt,
          status: ranked.status,
          updatedAt: ranked.updatedAt,
        })
        .from(ranked)
        .where(lte(ranked.position, RUNS_PER_SLICE))
        .orderBy(asc(ranked.sliceId), desc(ranked.startedAt), desc(ranked.runId)),
      transaction
        .select({
          heartbeatAt: utcInstantText(projectionRunners.heartbeatAt),
          nextReconcileAt: utcInstantText(projectionRunners.nextReconcileAt),
        })
        .from(projectionRunners)
        .where(
          and(eq(projectionRunners.tenantId, tenantId), eq(projectionRunners.sellingLegalEntityId, legalEntityId)),
        ),
    ],
    { concurrency: 1 },
  ).pipe(Effect.mapError(unavailable));
  const readAt = yield* DateTime.now;
  const [runner] = runners;
  return yield* decodeStatus(
    withoutNulls({
      nextReconciliationAt: runner?.nextReconcileAt ?? null,
      reconciliationIntervalMs: PROJECTION_RECONCILIATION_INTERVAL_MS,
      runnerHeartbeatAt: runner?.heartbeatAt ?? null,
      slices: slices.map(({ servingLaneId, sliceId, ...slice }) => {
        const sliceLanesOf = lanes.filter((lane) => lane.sliceId === sliceId);
        return withoutNulls({
          ...slice,
          ...freshnessOf(
            sliceLanesOf.find(({ laneId }) => laneId === servingLaneId),
            readAt,
          ),
          lanes: sliceLanesOf.map(({ laneId, profileFingerprint, state }) => ({ laneId, profileFingerprint, state })),
          runs: runs.flatMap(({ laneId, runId, sliceId: runSliceId, startedAt, status, updatedAt }) =>
            runSliceId === sliceId
              ? [withoutNulls({ finishedAt: status === RUNNING ? null : updatedAt, laneId, runId, startedAt, status })]
              : [],
          ),
          servingLaneId,
          sliceId,
        });
      }),
    }),
  ).pipe(Effect.mapError(unavailable));
});

/** The projection status of one selling legal entity; it reads the projection tables only. */
export interface ProjectionStatusReads {
  readonly readProjectionStatus: () => Effect.Effect<ProjectionStatus, ConfigurationPersistenceUnavailable>;
}

export const makeProjectionStatusReads: ReadServiceFactory<ProjectionStatusReads> = (transaction) =>
  Effect.succeed({ readProjectionStatus: () => readProjectionStatus(transaction) });
