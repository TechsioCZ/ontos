import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import type {
  CoreSearchStaffWriteFailure,
  CoreSearchStaffWriters,
} from '@app/core-runtime/search/foundation/contracts';
import { staffOwnerFirstBuildSweep, withStaffWriterOf } from '@app/core-runtime/search/foundation/staff-first-build';
import { and, eq } from 'drizzle-orm';
import { Effect, Match, Schema } from 'effect';

import { SalesInsightsStateSchema } from '../../shared/apis/records.ts';
import type { Metric, SalesInsightsState } from '../../shared/apis/records.ts';
import { SalesInsightsPersistenceUnavailable } from '../../shared/errors/sales-insights-persistence-unavailable.ts';
import { salesInsightsStates } from '../database/schema.ts';
import {
  backfillMetricStaffIndexEntry,
  metricStaffIndexUnit,
  tombstoneMetricStaffIndexEntry,
  upsertMetricStaffIndexEntry,
} from '../search/metric.staff-index.ts';
import type { MetricStaffIndexEntry } from '../search/metric.staff-index.ts';

/*
 * The Metric unit (`demo.sales-insights.metric`) of the OntOS Search staff corpus. A Metric lives in its company's
 * Sales Insights document and is listed under `demo.sales-insights.metric.list` in that company: every Metric to a
 * caller with the `all` reach, the Metrics the caller owns to one with the `assigned` reach (the owner Principal is
 * the entry's `assigned` holder, exactly the projection the Sales Insights records read decides on). It shows what
 * the statistics page shows: the title (title), its state (secondary) and description (body). Every command writes
 * the entries the command changed in its own transaction, versioned by the document revision it commits; a first
 * build fills every company's Metrics.
 */

/** Every indexed fact is shown to every caller who may list the Metric. */
const SHOWN = { display: true, match: true } as const;

const STATE_TEXT = {
  CANCELLED: 'Zrušeno',
  DONE: 'Hotovo',
  IN_PROGRESS: 'Rozpracováno',
  NEW: 'Nové',
  WAITING: 'Čeká',
} as const;

/** The staff entry of one Metric of company `legalEntityId` at document revision `revision`. */
export const metricStaffIndexEntry = (
  metric: Metric,
  legalEntityId: string,
  revision: number,
): MetricStaffIndexEntry => {
  const recordKey = metric.ref.resourceId;
  const owner = metric.ownerPrincipalRef;
  const entry: MetricStaffIndexEntry = {
    fields: {
      description: metric.description === undefined ? undefined : { grants: SHOWN, value: metric.description },
      state: { grants: SHOWN, value: STATE_TEXT[metric.state] },
      title: { grants: SHOWN, value: metric.title },
    },
    legalEntityId,
    listAccess:
      owner?.tenantId === metric.ref.tenantId
        ? { assigned: { _tag: 'Principal', principalId: owner.principalId }, recordKey }
        : { recordKey },
    resourceId: recordKey,
    title: metric.title,
    version: String(revision),
  };
  return entry;
};

type StaffHolder = NonNullable<MetricStaffIndexEntry['listAccess']['assigned']>;

/** The identity of an entry's holder, to compare two entries' holders. */
const holderKey = (holder: StaffHolder | undefined) =>
  holder === undefined
    ? undefined
    : Match.value(holder).pipe(
        Match.tagsExhaustive({
          Agent: ({ agentId }) => `agent:${agentId}`,
          Principal: ({ principalId }) => `principal:${principalId}`,
        }),
      );

/** Whether two entries of one Metric index the same content, whatever their versions: then nothing is written. */
const sameContent = (left: MetricStaffIndexEntry, right: MetricStaffIndexEntry) =>
  left.title === right.title &&
  left.fields.title.value === right.fields.title.value &&
  left.fields.state?.value === right.fields.state?.value &&
  left.fields.description?.value === right.fields.description?.value &&
  holderKey(left.listAccess.assigned) === holderKey(right.listAccess.assigned);

const entriesOf = (state: SalesInsightsState, legalEntityId: string, revision: number) =>
  new Map<string, MetricStaffIndexEntry>(
    state.metrics.map((metric) => [metric.ref.resourceId, metricStaffIndexEntry(metric, legalEntityId, revision)]),
  );

const unavailable = (cause: unknown) =>
  Object.defineProperty(
    new SalesInsightsPersistenceUnavailable({
      code: 'sales_insights_persistence_unavailable',
      reason: 'Metrics could not be written to staff search',
    }),
    'cause',
    { configurable: true, value: cause },
  );

/** A refused staff write fails the Sales Insights change: the document and its entries commit or roll back together. */
const refused = (failure: CoreSearchStaffWriteFailure) =>
  Effect.logWarning('A Metric staff search write failed').pipe(
    Effect.annotateLogs({ staffSearchFailure: failure._tag }),
    Effect.andThen(failure.pipe(unavailable, Effect.fail)),
  );

/**
 * Writes, in the business transaction that commits revision `revision` of the company's Sales Insights document, the
 * entry of every Metric whose indexed content `next` changed against `previous`, and a tombstone for every Metric it
 * removed.
 */
export const writeMetricStaffEntries = (
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  legalEntityId: string,
  previous: SalesInsightsState,
  next: SalesInsightsState,
  revision: number,
): Effect.Effect<void, SalesInsightsPersistenceUnavailable, CoreSearchStaffWriters> => {
  const before = entriesOf(previous, legalEntityId, revision);
  const after = entriesOf(next, legalEntityId, revision);
  const changed = [...after.values()].filter((entry) => {
    const prior = before.get(entry.resourceId);
    return prior === undefined || !sameContent(prior, entry);
  });
  const removed = [...before.keys()].filter((resourceId) => !after.has(resourceId));
  if (changed.length === 0 && removed.length === 0) {
    return Effect.void;
  }
  return withStaffWriterOf(
    transaction,
    Effect.all(
      [
        Effect.forEach(changed, (entry) => upsertMetricStaffIndexEntry(entry, scope), {
          concurrency: 1,
          discard: true,
        }),
        Effect.forEach(
          removed,
          (resourceId) => tombstoneMetricStaffIndexEntry(resourceId, String(revision), legalEntityId, scope),
          { concurrency: 1, discard: true },
        ),
      ],
      { concurrency: 1, discard: true },
    ),
  ).pipe(
    Effect.catchTags({
      CoreSearchProjectionInvalid: refused,
      CoreSearchProjectionUnavailable: refused,
      CoreSearchStaffNotProvisioned: refused,
    }),
  );
};

/** The entries of the company the first-build `transaction` is scoped to, in resource id order after `afterId`. */
const readMetricEntryPage = Effect.fn('MetricStaffIndex.readPage')(function* readPage(
  transaction: ScopedTransactionExecutor,
  afterId: string | undefined,
  limit: number,
) {
  const { legalEntityId, tenantId } = transaction.scope;
  if (legalEntityId === undefined) {
    return [];
  }
  const [row] = yield* transaction
    .select({ revision: salesInsightsStates.revision, state: salesInsightsStates.state })
    .from(salesInsightsStates)
    .where(and(eq(salesInsightsStates.tenantId, tenantId), eq(salesInsightsStates.legalEntityId, legalEntityId)))
    .limit(1);
  if (row === undefined) {
    return [];
  }
  const state = yield* Schema.decodeUnknownEffect(SalesInsightsStateSchema)(row.state);
  return [...entriesOf(state, legalEntityId, row.revision).values()]
    .filter(({ resourceId }) => afterId === undefined || resourceId > afterId)
    .toSorted((left, right) => (left.resourceId < right.resourceId ? -1 : 1))
    .slice(0, limit);
}, Effect.mapError(unavailable));

/** Metrics backfilled per short company transaction of a first build. */
const PAGE_SIZE = 200;

/** The first build of the Metric staff unit: every company's Metrics, read in that company's session. */
export const MetricStaffFirstBuildLive = staffOwnerFirstBuildSweep({
  backfill: (entry: MetricStaffIndexEntry, rebuildEpoch, scope) =>
    backfillMetricStaffIndexEntry(entry, rebuildEpoch, scope),
  companyScoped: true,
  pageSize: PAGE_SIZE,
  principalId: '7c000000-0000-4000-8000-00000000c002',
  readPage: readMetricEntryPage,
  resourceId: (entry) => entry.resourceId,
  unit: metricStaffIndexUnit,
});
