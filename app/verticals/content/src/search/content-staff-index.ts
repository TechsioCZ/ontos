import type { OperationalScope, ReadServiceFactory } from '@app/core-runtime';
import { CoreSearchStaffWriters } from '@app/core-runtime/search/foundation/contracts';
import type {
  CoreSearchStaffEntryWriteInput,
  CoreSearchStaffEpochCommandInput,
  CoreSearchStaffWriteFailure,
} from '@app/core-runtime/search/foundation/contracts';
import { and, asc, eq, gt } from 'drizzle-orm';
import { Effect } from 'effect';

import type { ContentUnavailable } from '../../shared/content-errors.ts';
import { contentPersistenceUnavailable, withContentPersistenceFailure } from '../database/persistence-failure.ts';
import { contents } from '../database/schema.ts';

type ScopedTransaction = Parameters<ReadServiceFactory<Readonly<Record<string, never>>>>[0];

/*
 * The Content unit (`commerce.content.content`) of the OntOS Search staff corpus (F-3, F-8). A
 * Content is a Tenant record: its staff LIST read (`commerce.content.content.list`) is
 * `legalEntityScope: 'forbidden'` and has no row selector, so a staff caller lists every Content of
 * the Tenant or none, decided tenant-wide on the permission alone. Its entries therefore carry no
 * legal entity and project only the record key, and they show exactly what that list shows: the
 * internal name (title), the kind (secondary) and the content id (exact code). Variant languages,
 * revision documents and editorial notes are not listed there, so they are never indexed here.
 *
 * Content writes the entry in the business transaction of every change of these facts: creating a
 * Content and renaming it. The kind and the id never change and no Content is ever deleted, so no
 * Action tombstones an entry. The rebuild backfills every Content of the Tenant into a new unit
 * epoch and serves it by compare-and-set.
 */

/** The staff search unit of a Content; only Content writes its entries. */
export const contentStaffIndexUnit = {
  moduleId: 'commerce.content',
  resourceType: 'commerce.content.content',
  writerModuleKey: 'commerce.content',
} as const;

/** The facts of one Content its staff entry is made of, read in the transaction that writes the entry. */
export interface ContentStaffState {
  readonly contentId: string;
  readonly internalName: string;
  readonly kind: string;
  /** The Content's own version: it grows with every rename. */
  readonly version: number;
}

type ContentStaffUpsert = Extract<CoreSearchStaffEntryWriteInput, { readonly kind: 'upsert' }>;

/** Every indexed fact is shown in the Content list to every caller who may list the Content. */
const SHOWN = { display: true, match: true } as const;

/**
 * The staff entry of one Content: the internal name as title and hit title, the kind as secondary
 * text and the content id as the exact `content-id` code, all shown, with no legal entity and the
 * Content id as its record key.
 */
export const contentStaffIndexUpsert = ({ contentId, internalName, kind, version }: ContentStaffState) => {
  const revision = String(version);
  const upsert: ContentStaffUpsert = {
    columns: { listAccess: { recordKey: contentId, teamIds: [] }, unit: contentStaffIndexUnit },
    kind: 'upsert',
    resourceId: contentId,
    structured: {
      codes: [
        {
          kind: 'content-id',
          source: { fact: 'content-id', grants: SHOWN, revision },
          state: 'current',
          target: contentId,
          value: contentId,
        },
      ],
      facets: [],
      fields: [
        { role: 'title', source: { fact: 'internal-name', grants: SHOWN, revision }, text: internalName },
        { role: 'secondary', source: { fact: 'kind', grants: SHOWN, revision }, text: kind },
      ],
      members: [],
      metrics: [],
    },
    title: internalName,
    version: revision,
  };
  return upsert;
};

/** What every Content staff search step fails with: Content is unavailable. */
type ContentStaffFailure = InstanceType<typeof ContentUnavailable>;

/** Logs the Core refusal code for the operator and fails the Content change as unavailable. */
const refused = (failure: CoreSearchStaffWriteFailure): Effect.Effect<never, ContentStaffFailure> =>
  Effect.logWarning('A Content staff search write failed').pipe(
    Effect.annotateLogs({ staffSearchCode: failure.code }),
    Effect.andThen(Effect.fail(contentPersistenceUnavailable())),
  );

/**
 * A refused or failed staff step fails the Content change: the Content and its entry commit or roll
 * back together. The Core refusal code goes to the server log for the operator (a Tenant whose
 * corpus Core has not provisioned is `core_search_staff_not_provisioned`); the caller learns only
 * that Content is unavailable.
 */
const asContentFailure = <Value, Requirements>(
  step: Effect.Effect<Value, CoreSearchStaffWriteFailure, Requirements>,
): Effect.Effect<Value, ContentStaffFailure, Requirements> =>
  step.pipe(
    Effect.catchTags({
      CoreSearchProjectionInvalid: refused,
      CoreSearchProjectionUnavailable: refused,
      CoreSearchStaffNotProvisioned: refused,
    }),
  );

/** The Core staff writer composition binds to `transaction`: its writes commit or roll back with the transaction. */
const staffWriterOf = Effect.fn('ContentStaffIndex.writer')(function* staffWriterOf(transaction: ScopedTransaction) {
  const writers = yield* CoreSearchStaffWriters;
  return yield* asContentFailure(writers.forTransaction(transaction));
});

/** Writes the entry of one Content in the business transaction that changed it. */
export const writeContentStaffEntry = Effect.fn('ContentStaffIndex.write')(function* writeContentStaffEntry(
  transaction: ScopedTransaction,
  state: ContentStaffState,
  scope: OperationalScope,
) {
  const writer = yield* staffWriterOf(transaction);
  yield* asContentFailure(writer.write(contentStaffIndexUpsert(state), scope));
});

/** Content backfilled per short Tenant transaction; bounds every rebuild statement and transaction. */
export const CONTENT_STAFF_REBUILD_PAGE_SIZE = 200;

/** The Content of the transaction's Tenant after `afterContentId` in id order, at most `limit`. */
export const readContentStaffPage = Effect.fn('ContentStaffIndex.page')(function* readContentStaffPage(
  transaction: ScopedTransaction,
  afterContentId: string | undefined,
  limit: number,
) {
  const rows: readonly ContentStaffState[] = yield* transaction
    .select({
      contentId: contents.id,
      internalName: contents.internalName,
      kind: contents.kind,
      version: contents.version,
    })
    .from(contents)
    .where(
      and(
        eq(contents.tenantId, transaction.scope.tenantId),
        afterContentId === undefined ? undefined : gt(contents.id, afterContentId),
      ),
    )
    .orderBy(asc(contents.id))
    .limit(limit);
  return rows;
}, withContentPersistenceFailure);

/**
 * Opens one short owner transaction in the rebuild's Tenant scope, runs `body` in it and commits
 * when it succeeds.
 */
export type ContentStaffRebuildTransactions = <Value>(
  body: (transaction: ScopedTransaction) => Effect.Effect<Value, ContentStaffFailure, CoreSearchStaffWriters>,
) => Effect.Effect<Value, ContentStaffFailure, CoreSearchStaffWriters>;

/** One rebuild page: where it starts, the epoch it fills and the tenant-wide scope it writes under. */
interface BackfillPage {
  /** The last Content of the previous page; absent for the first page. */
  readonly afterContentId?: string;
  readonly rebuildEpoch: string;
  readonly scope: OperationalScope;
}

/** Reads one page of Content and writes it into the rebuild epoch in the same transaction. */
const backfillPage = Effect.fn('ContentStaffIndex.backfillPage')(function* backfillPage(
  transaction: ScopedTransaction,
  { afterContentId, rebuildEpoch, scope }: BackfillPage,
) {
  const [writer, states] = yield* Effect.all(
    [staffWriterOf(transaction), readContentStaffPage(transaction, afterContentId, CONTENT_STAFF_REBUILD_PAGE_SIZE)],
    { concurrency: 1 },
  );
  yield* Effect.forEach(
    states,
    (state) => asContentFailure(writer.write({ ...contentStaffIndexUpsert(state), rebuildEpoch }, scope)),
    { concurrency: 1, discard: true },
  );
  return states;
});

/** Backfills every Content of the Tenant from `page` on into the rebuild epoch, one page per short transaction. */
const backfill = Effect.fn('ContentStaffIndex.backfill')(function* backfill(
  transactions: ContentStaffRebuildTransactions,
  page: BackfillPage,
): Effect.fn.Return<void, ContentStaffFailure, CoreSearchStaffWriters> {
  const states = yield* transactions((transaction) => backfillPage(transaction, page));
  const last = states.at(-1);
  if (states.length === CONTENT_STAFF_REBUILD_PAGE_SIZE && last !== undefined) {
    yield* backfill(transactions, { ...page, afterContentId: last.contentId });
  }
});

/** Runs one epoch command of the Content unit in its own short owner transaction. */
const changeEpoch = (
  transactions: ContentStaffRebuildTransactions,
  command: CoreSearchStaffEpochCommandInput,
  scope: OperationalScope,
) =>
  transactions((transaction) =>
    staffWriterOf(transaction).pipe(Effect.flatMap((writer) => asContentFailure(writer.changeEpoch(command, scope)))),
  );

/**
 * Rebuilds the Content unit from fresh owner reads. It commits a new unit epoch first, so every
 * create and rename from then on reaches both epochs; it then backfills every Content of the
 * Tenant into that epoch in short transactions and finally serves it by compare-and-set on the
 * serving and the rebuilt epoch. A failed page or a lost compare-and-set fails the rebuild before
 * the flip, and the serving epoch stays served. Content is a Tenant record: the rebuild runs only
 * in a scope without a legal entity.
 */
export const rebuildContentStaffIndex = Effect.fn('ContentStaffIndex.rebuild')(function* rebuildContentStaffIndex(
  transactions: ContentStaffRebuildTransactions,
  scope: OperationalScope,
) {
  if (scope.legalEntityId !== undefined) {
    return yield* contentPersistenceUnavailable();
  }
  const { buildingEpoch, servingEpoch } = yield* changeEpoch(
    transactions,
    { kind: 'begin', unit: contentStaffIndexUnit },
    scope,
  );
  // `begin` always answers the epoch it opened; without one there is nothing to rebuild into.
  if (buildingEpoch === undefined) {
    return yield* contentPersistenceUnavailable();
  }
  yield* backfill(transactions, { rebuildEpoch: buildingEpoch, scope });
  return yield* changeEpoch(
    transactions,
    { expectedEpoch: servingEpoch, kind: 'flip', nextEpoch: buildingEpoch, unit: contentStaffIndexUnit },
    scope,
  );
});
