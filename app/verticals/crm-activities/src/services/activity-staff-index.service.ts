import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import type {
  CoreSearchStaffWriteFailure,
  CoreSearchStaffWriters,
} from '@app/core-runtime/search/foundation/contracts';
import {
  staffOwnerFirstBuildSweep,
  staffVersionFromZeroBasedRevision,
  withStaffWriterOf,
} from '@app/core-runtime/search/foundation/staff-first-build';
import { and, eq } from 'drizzle-orm';
import { Effect, Match, Schema } from 'effect';

import { RelationshipsStateSchema } from '../../shared/apis/records.ts';
import type { Activity, RelationshipsState } from '../../shared/apis/records.ts';
import { ActivityPersistenceUnavailable } from '../../shared/errors/activity-persistence-unavailable.ts';
import { relationshipsStates } from '../database/schema.ts';
import {
  activityStaffIndexUnit,
  backfillActivityStaffIndexEntry,
  tombstoneActivityStaffIndexEntry,
  upsertActivityStaffIndexEntry,
} from '../search/activity.staff-index.ts';
import type { ActivityStaffIndexEntry } from '../search/activity.staff-index.ts';

/*
 * The Activity unit (`crm.activities.activity`) of the OntOS Search staff corpus. An Activity lives in its company's
 * Activities document and is listed under `crm.activities.activity.list` in that company: every Activity to a caller
 * with the `all` reach, the Activities the caller owns to one with the `assigned` reach (the owner Principal is the
 * entry's `assigned` holder, exactly the projection the Activities records read decides on). It shows what the
 * Activities page shows: the summary (title) and its kind (secondary). It is related to its Party (or Counterparty,
 * which Party Registry names as an alias of its Party), so staff who may see the Party find its Activities by its name.
 * Every command writes the entries the command changed in its own transaction, versioned by the document revision it
 * commits; a first build fills every company's Activities.
 */

/** Every indexed fact is shown on the Activities page to every caller who may list the Activity. */
const SHOWN = { display: true, match: true } as const;

const KIND_TEXT = { CALL: 'Hovor', EMAIL: 'E-mail', MEETING: 'Schůzka', NOTE: 'Poznámka' } as const;

/** The staff entry of one Activity of company `legalEntityId` at document revision `revision`. */
export const activityStaffIndexEntry = (
  activity: Activity,
  legalEntityId: string,
  revision: number,
): ActivityStaffIndexEntry => {
  const recordKey = activity.ref.resourceId;
  const entry: ActivityStaffIndexEntry = {
    fields: {
      kind: { grants: SHOWN, value: KIND_TEXT[activity.kind] },
      summary: { grants: SHOWN, value: activity.summary },
    },
    legalEntityId,
    listAccess:
      activity.ownerPrincipalRef.tenantId === activity.ref.tenantId
        ? { assigned: { _tag: 'Principal', principalId: activity.ownerPrincipalRef.principalId }, recordKey }
        : { recordKey },
    related: { party: activity.partyRef?.resourceId ?? activity.counterpartyRef?.resourceId },
    resourceId: recordKey,
    title: activity.summary,
    version: staffVersionFromZeroBasedRevision(revision),
  };
  return entry;
};

type StaffHolder = NonNullable<ActivityStaffIndexEntry['listAccess']['assigned']>;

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

/** Whether two entries of one Activity index the same content, whatever their versions: then nothing is written. */
const sameContent = (left: ActivityStaffIndexEntry, right: ActivityStaffIndexEntry) =>
  left.title === right.title &&
  left.fields.summary.value === right.fields.summary.value &&
  left.fields.kind?.value === right.fields.kind?.value &&
  holderKey(left.listAccess.assigned) === holderKey(right.listAccess.assigned) &&
  left.related?.party === right.related?.party;

const entriesOf = (state: RelationshipsState, legalEntityId: string, revision: number) =>
  new Map<string, ActivityStaffIndexEntry>(
    state.activities.map((activity) => [
      activity.ref.resourceId,
      activityStaffIndexEntry(activity, legalEntityId, revision),
    ]),
  );

const unavailable = (cause: unknown) =>
  Object.defineProperty(
    new ActivityPersistenceUnavailable({
      code: 'activity_persistence_unavailable',
      reason: 'Activities could not be written to staff search',
    }),
    'cause',
    { configurable: true, value: cause },
  );

/** A refused staff write fails the Activities change: the document and its entries commit or roll back together. */
const refused = (failure: CoreSearchStaffWriteFailure) =>
  Effect.logWarning('An Activity staff search write failed').pipe(
    Effect.annotateLogs({ staffSearchFailure: failure._tag }),
    Effect.andThen(failure.pipe(unavailable, Effect.fail)),
  );

/**
 * Writes, in the business transaction that commits revision `revision` of the company's Activities, the entry of every
 * Activity whose indexed content `next` changed against `previous`, and a tombstone for every Activity it removed.
 */
export const writeActivityStaffEntries = (
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  legalEntityId: string,
  previous: RelationshipsState,
  next: RelationshipsState,
  revision: number,
): Effect.Effect<void, ActivityPersistenceUnavailable, CoreSearchStaffWriters> => {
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
        Effect.forEach(changed, (entry) => upsertActivityStaffIndexEntry(entry, scope), {
          concurrency: 1,
          discard: true,
        }),
        Effect.forEach(
          removed,
          (resourceId) =>
            tombstoneActivityStaffIndexEntry(
              resourceId,
              staffVersionFromZeroBasedRevision(revision),
              legalEntityId,
              scope,
            ),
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
const readActivityEntryPage = Effect.fn('ActivityStaffIndex.readPage')(function* readPage(
  transaction: ScopedTransactionExecutor,
  afterId: string | undefined,
  limit: number,
) {
  const { legalEntityId, tenantId } = transaction.scope;
  if (legalEntityId === undefined) {
    return [];
  }
  const [row] = yield* transaction
    .select({ revision: relationshipsStates.revision, state: relationshipsStates.state })
    .from(relationshipsStates)
    .where(and(eq(relationshipsStates.tenantId, tenantId), eq(relationshipsStates.legalEntityId, legalEntityId)))
    .limit(1);
  if (row === undefined) {
    return [];
  }
  const state = yield* Schema.decodeUnknownEffect(RelationshipsStateSchema)(row.state);
  return [...entriesOf(state, legalEntityId, row.revision).values()]
    .filter(({ resourceId }) => afterId === undefined || resourceId > afterId)
    .toSorted((left, right) => (left.resourceId < right.resourceId ? -1 : 1))
    .slice(0, limit);
}, Effect.mapError(unavailable));

/** Activities backfilled per short company transaction of a first build. */
const PAGE_SIZE = 200;

/** The first build of the Activity staff unit: every company's Activities, read in that company's session. */
export const ActivityStaffFirstBuildLive = staffOwnerFirstBuildSweep({
  backfill: (entry: ActivityStaffIndexEntry, rebuildEpoch, scope) =>
    backfillActivityStaffIndexEntry(entry, rebuildEpoch, scope),
  companyScoped: true,
  pageSize: PAGE_SIZE,
  principalId: '7c000000-0000-4000-8000-00000000c002',
  readPage: readActivityEntryPage,
  resourceId: (entry) => entry.resourceId,
  unit: activityStaffIndexUnit,
});
