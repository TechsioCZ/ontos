import type { ReadServiceFactory, ScopedTransactionExecutor } from '@app/core-runtime';
import { and, asc, eq, gt, isNotNull, isNull, lte, ne, or, sql } from 'drizzle-orm';
import { Effect, Schema } from 'effect';

import { CONFIGURATION_READ_PARSE_OPTIONS, ProjectionStatusSchema } from '../../../shared/configuration-contracts.ts';
import type { ProjectionStatus } from '../../../shared/configuration-contracts.ts';
import {
  discoveryGroupUnits,
  discoverySlices,
  projectionRunners,
  sliceLanes,
  sliceRunPages,
  sliceRuns,
} from '../../database/schema.ts';
import { ConfigurationPersistenceUnavailable } from './errors.ts';
import { collectRows, jsonObject, readAnchor, utcInstantText, withoutNulls } from './reads.ts';

/** The runner's reconciliation interval (design 3.6 default); the one definition reconciliation uses. */
export const PROJECTION_RECONCILIATION_INTERVAL_MS = 900_000;
/** The latest runs reported per slice. */
const RUNS_PER_SLICE = 10;
const RUNNING = 'RUNNING';
const RETIRED = 'RETIRED';
// Compare all seal edges at the same database instant, without rounding to JavaScript milliseconds.
const readAt = sql`read_instant.read_at`;
const currentSeal = and(
  lte(sliceLanes.validFrom, readAt),
  gt(sliceLanes.validUntil, readAt),
  or(isNull(sliceLanes.releaseDeadline), gt(sliceLanes.releaseDeadline, readAt)),
);

const unavailable = (cause: unknown) => new ConfigurationPersistenceUnavailable({ cause });
const decodeStatus = Schema.decodeUnknownEffect(ProjectionStatusSchema, CONFIGURATION_READ_PARSE_OPTIONS);
type SqlInstant = typeof Schema.DateTimeUtcFromString.Encoded;
interface LaneStatusRow {
  readonly current: boolean | null;
  readonly failedAttempts: number;
  readonly failure: string | null;
  readonly laneId: string;
  readonly profileFingerprint: string;
  readonly reclaimed: boolean;
  readonly retryAt: SqlInstant | null;
  readonly sliceId: string;
  readonly state: string;
  readonly validFrom: SqlInstant | null;
}
interface SliceStatusRow {
  readonly categoryUnitId: string | null;
  readonly contentUnitId: string | null;
  readonly languageTag: string;
  readonly marketId: string;
  readonly servingLaneId: string | null;
  readonly sliceId: string;
  readonly state: string;
  readonly storefrontAppId: string;
}
interface RunStatusRow {
  readonly laneId: string;
  /** The durable pages of a stalled run; null when it is not stalled. */
  readonly pagesStaged: number | null;
  readonly runId: string;
  readonly sliceId: string;
  readonly stallAttempts: number | null;
  readonly stallCode: string | null;
  readonly stalledAt: SqlInstant | null;
  readonly stallOwner: string | null;
  readonly startedAt: SqlInstant;
  readonly status: string;
  readonly updatedAt: SqlInstant;
}
/** A run reports its current stall as stored; a run that staged a page since, or ended, has none stored. */
const runStatusOf = (run: RunStatusRow) => {
  const { laneId, pagesStaged, runId, stallAttempts, stallCode, stalledAt, stallOwner, startedAt, status } = run;
  return withoutNulls({
    failure:
      stallAttempts === null
        ? null
        : withoutNulls({
            code: stallCode,
            failedAttempts: stallAttempts,
            lastAttemptAt: stalledAt,
            owner: stallOwner,
            pagesStaged,
          }),
    finishedAt: status === RUNNING ? null : run.updatedAt,
    laneId,
    runId,
    startedAt,
    status,
  });
};
interface GroupUnitStatusRow {
  readonly coveredAt: SqlInstant | null;
  readonly groupKind: string;
  readonly languageTag: string;
  readonly profileFingerprint: string;
  readonly rebuilding: boolean;
  readonly skippedCount: number;
  readonly state: string;
  readonly storefrontAppId: string;
  readonly unitId: string;
}
interface RunnerStatusRow {
  readonly heartbeatAt: SqlInstant | null;
  readonly nextReconcileAt: SqlInstant | null;
}

/** A retired lane of a retired slice carries its reclamation: what the operator reads of the stored index removal. */
const laneStatusOf = (lane: LaneStatusRow, sliceRetired: boolean) => {
  const { failedAttempts, failure, laneId, profileFingerprint, reclaimed, retryAt, state } = lane;
  return sliceRetired && state === RETIRED
    ? {
        laneId,
        profileFingerprint,
        reclamation: withoutNulls({ failedAttempts, failure, retryAt, state: reclaimed ? 'RECLAIMED' : 'PENDING' }),
        state,
      }
    : { laneId, profileFingerprint, state };
};

const freshnessOf = (serving: LaneStatusRow | undefined) =>
  serving?.state !== 'SERVING' || serving.validFrom === null
    ? { freshness: 'UNVERIFIED', lastVerifiedAt: null }
    : { freshness: serving.current === true ? 'READY' : 'STALE', lastVerifiedAt: serving.validFrom };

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
      stallAttempts: sliceRuns.stallAttempts,
      stallCode: sliceRuns.stallCode,
      stalledAt: utcInstantText(sliceRuns.stalledAt).as('stalled_at_text'),
      stallOwner: sliceRuns.stallOwner,
      startedAt: utcInstantText(sliceRuns.startedAt).as('started_at_text'),
      status: sliceRuns.status,
      tenantId: sliceRuns.tenantId,
      updatedAt: utcInstantText(sliceRuns.updatedAt).as('updated_at_text'),
    })
    .from(sliceRuns)
    .innerJoin(sliceLanes, and(eq(sliceLanes.tenantId, sliceRuns.tenantId), eq(sliceLanes.laneId, sliceRuns.laneId)))
    .innerJoin(discoverySlices, sliceOfLane)
    .where(sellerSlices)
    .as('ranked_runs');
  const slicesBranch = transaction
    .select({
      entry: jsonObject({
        categoryUnitId: discoverySlices.categoryUnitId,
        contentUnitId: discoverySlices.contentUnitId,
        languageTag: discoverySlices.languageTag,
        marketId: discoverySlices.marketId,
        servingLaneId: discoverySlices.servingLaneId,
        sliceId: discoverySlices.sliceId,
        state: discoverySlices.state,
        storefrontAppId: discoverySlices.storefrontAppId,
      }).as('entry'),
    })
    .from(discoverySlices)
    .where(sellerSlices)
    .orderBy(asc(discoverySlices.sliceId));
  const lanesBranch = transaction
    .select({
      entry: jsonObject({
        current: sql`${currentSeal}`,
        failedAttempts: sliceLanes.reclaimFailedAttempts,
        failure: sliceLanes.reclaimFailure,
        laneId: sliceLanes.laneId,
        profileFingerprint: sliceLanes.profileFingerprint,
        reclaimed: sql`coalesce((${sliceLanes.reclamation} ->> 'state') = 'RECLAIMED', false)`,
        retryAt: utcInstantText(sliceLanes.reclaimRetryAt),
        sliceId: sliceLanes.sliceId,
        state: sliceLanes.state,
        validFrom: utcInstantText(sliceLanes.validFrom),
      }).as('entry'),
    })
    .from(sliceLanes)
    .innerJoin(discoverySlices, sliceOfLane)
    .where(sellerSlices)
    .orderBy(asc(sliceLanes.sliceId), asc(sliceLanes.laneId));
  const runsBranch = transaction
    .select({
      entry: jsonObject({
        laneId: ranked.laneId,
        pagesStaged: sql`case when ${ranked.stallAttempts} is not null then (select count(*) from ${sliceRunPages} where ${sliceRunPages.tenantId} = ${ranked.tenantId} and ${sliceRunPages.runId} = ${ranked.runId}) end`,
        runId: ranked.runId,
        sliceId: ranked.sliceId,
        stallAttempts: ranked.stallAttempts,
        stallCode: ranked.stallCode,
        stalledAt: ranked.stalledAt,
        stallOwner: ranked.stallOwner,
        startedAt: ranked.startedAt,
        status: ranked.status,
        updatedAt: ranked.updatedAt,
      }).as('entry'),
    })
    .from(ranked)
    .where(lte(ranked.position, RUNS_PER_SLICE))
    .orderBy(asc(ranked.sliceId), asc(ranked.position));
  const groupUnitsBranch = transaction
    .select({
      entry: jsonObject({
        coveredAt: utcInstantText(discoveryGroupUnits.coveredAt),
        groupKind: discoveryGroupUnits.groupKind,
        languageTag: discoveryGroupUnits.languageTag,
        profileFingerprint: discoveryGroupUnits.profileFingerprint,
        rebuilding: isNotNull(discoveryGroupUnits.build),
        skippedCount: discoveryGroupUnits.skippedCount,
        state: discoveryGroupUnits.state,
        storefrontAppId: discoveryGroupUnits.storefrontAppId,
        unitId: discoveryGroupUnits.unitId,
      }).as('entry'),
    })
    .from(discoveryGroupUnits)
    .where(
      and(
        eq(discoveryGroupUnits.tenantId, tenantId),
        eq(discoveryGroupUnits.sellingLegalEntityId, legalEntityId),
        ne(discoveryGroupUnits.state, RETIRED),
      ),
    )
    .orderBy(
      asc(discoveryGroupUnits.storefrontAppId),
      asc(discoveryGroupUnits.languageTag),
      asc(discoveryGroupUnits.groupKind),
      asc(discoveryGroupUnits.unitId),
    );
  const runnersBranch = transaction
    .select({
      entry: jsonObject({
        heartbeatAt: utcInstantText(projectionRunners.heartbeatAt),
        nextReconcileAt: utcInstantText(projectionRunners.nextReconcileAt),
      }).as('entry'),
    })
    .from(projectionRunners)
    .where(and(eq(projectionRunners.tenantId, tenantId), eq(projectionRunners.sellingLegalEntityId, legalEntityId)));
  const [cut] = yield* transaction
    .select({
      groupUnits: collectRows<GroupUnitStatusRow>(groupUnitsBranch.getSQL()),
      lanes: collectRows<LaneStatusRow>(lanesBranch.getSQL()),
      runners: collectRows<RunnerStatusRow>(runnersBranch.getSQL()),
      runs: collectRows<RunStatusRow>(runsBranch.getSQL()),
      slices: collectRows<SliceStatusRow>(slicesBranch.getSQL()),
    })
    .from(readAnchor)
    .pipe(Effect.mapError(unavailable));
  if (cut === undefined) {
    return yield* unavailable('Missing projection status cut');
  }
  const { groupUnits, lanes, runners, runs, slices } = cut;
  const [runner] = runners;
  return yield* decodeStatus(
    withoutNulls({
      groupUnits: groupUnits.map((unit) => withoutNulls({ ...unit })),
      nextReconciliationAt: runner?.nextReconcileAt ?? null,
      reconciliationIntervalMs: PROJECTION_RECONCILIATION_INTERVAL_MS,
      runnerHeartbeatAt: runner?.heartbeatAt ?? null,
      slices: slices.map(({ servingLaneId, sliceId, ...slice }) => {
        const sliceLanesOf = lanes.filter((lane) => lane.sliceId === sliceId);
        return withoutNulls({
          ...slice,
          ...freshnessOf(sliceLanesOf.find(({ laneId }) => laneId === servingLaneId)),
          lanes: sliceLanesOf.map((lane) => laneStatusOf(lane, slice.state === RETIRED)),
          runs: runs.flatMap((row) => (row.sliceId === sliceId ? [runStatusOf(row)] : [])),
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
