import type { OperationalScope, ReadServiceFactory } from '@app/core-runtime';
import { CoreSearchStaffWriters } from '@app/core-runtime/search/foundation/contracts';
import type { CoreSearchStaffWriteFailure } from '@app/core-runtime/search/foundation/contracts';
import { CoreSearchStaffWriter } from '@app/core-runtime/search/foundation/staff-writer';
import { and, asc, eq, gt } from 'drizzle-orm';
import { Context, Effect } from 'effect';

import type { ContentUnavailable } from '../../shared/content-errors.ts';
import { contentPersistenceUnavailable, withContentPersistenceFailure } from '../database/persistence-failure.ts';
import { contents } from '../database/schema.ts';
import {
  backfillContentStaffIndexEntry,
  beginContentStaffIndexRebuild,
  contentStaffIndexUnit,
  flipContentStaffIndexRebuild,
  upsertContentStaffIndexEntry,
} from '../search/content.staff-index.ts';
import type { ContentStaffIndexContradictoryGrants, ContentStaffIndexEntry } from '../search/content.staff-index.ts';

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
 * epoch and serves it by compare-and-set. The entry type and the Core writer operations are
 * generated (`src/search/content.staff-index.ts`); this file holds what only Content knows: how a
 * Content row becomes an entry, which transaction writes it and how the rebuild reads the owner.
 */

/** The facts of one Content its staff entry is made of, read in the transaction that writes the entry. */
export interface ContentStaffState {
  readonly contentId: string;
  readonly internalName: string;
  readonly kind: string;
  /** The Content's own version: it grows with every rename. */
  readonly version: number;
}

/** Every indexed fact is shown in the Content list to every caller who may list the Content. */
const SHOWN = { display: true, match: true } as const;

/**
 * The staff entry of one Content: the internal name as title and hit title, the kind as secondary
 * text and the content id as the exact `content-id` code, all shown, with no legal entity and the
 * Content id as its record key.
 */
export const contentStaffIndexEntry = ({
  contentId,
  internalName,
  kind,
  version,
}: ContentStaffState): ContentStaffIndexEntry => ({
  fields: {
    contentId: [{ grants: SHOWN, value: contentId }],
    internalName: { grants: SHOWN, value: internalName },
    kind: { grants: SHOWN, value: kind },
  },
  listAccess: { recordKey: contentId },
  resourceId: contentId,
  title: internalName,
  version: String(version),
});

/** What every Content staff search step fails with: Content is unavailable. */
type ContentStaffFailure = InstanceType<typeof ContentUnavailable>;

/** Logs the Core refusal code for the operator and fails the Content change as unavailable. */
const refused = (failure: CoreSearchStaffWriteFailure): Effect.Effect<never, ContentStaffFailure> =>
  Effect.logWarning('A Content staff search write failed').pipe(
    Effect.annotateLogs({ staffSearchCode: failure.code }),
    Effect.andThen(Effect.fail(contentPersistenceUnavailable())),
  );

/** A Content lists its one code once, so contradictory grants are a defect of the entry, never a caller's input. */
const contradictory = (failure: ContentStaffIndexContradictoryGrants): Effect.Effect<never, ContentStaffFailure> =>
  Effect.logWarning('A Content staff search entry listed contradictory grants').pipe(
    Effect.annotateLogs({ staffSearchKind: failure.kind }),
    Effect.andThen(Effect.fail(contentPersistenceUnavailable())),
  );

/**
 * A refused or failed staff step fails the Content change: the Content and its entry commit or roll
 * back together. The Core refusal code goes to the server log for the operator (a Tenant whose
 * corpus Core has not provisioned is `core_search_staff_not_provisioned`); the caller learns only
 * that Content is unavailable.
 */
const asContentFailure = <Value, Requirements>(
  step: Effect.Effect<Value, CoreSearchStaffWriteFailure | ContentStaffIndexContradictoryGrants, Requirements>,
): Effect.Effect<Value, ContentStaffFailure, Requirements> =>
  step.pipe(
    Effect.catchTags({
      ContentStaffIndexContradictoryGrants: contradictory,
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

/** Runs a generated Content staff operation on the writer composition binds to `transaction`. */
const onTransaction = Effect.fn('ContentStaffIndex.onTransaction')(function* onTransaction<Value>(
  transaction: ScopedTransaction,
  operation: Effect.Effect<
    Value,
    CoreSearchStaffWriteFailure | ContentStaffIndexContradictoryGrants,
    CoreSearchStaffWriter
  >,
) {
  const writer = yield* staffWriterOf(transaction);
  return yield* asContentFailure(operation.pipe(Effect.provideContext(Context.make(CoreSearchStaffWriter, writer))));
});

/** Writes the entry of one Content in the business transaction that changed it. */
export const writeContentStaffEntry = Effect.fn('ContentStaffIndex.write')(function* writeContentStaffEntry(
  transaction: ScopedTransaction,
  state: ContentStaffState,
  scope: OperationalScope,
) {
  yield* onTransaction(transaction, upsertContentStaffIndexEntry(contentStaffIndexEntry(state), scope));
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
  const states = yield* readContentStaffPage(transaction, afterContentId, CONTENT_STAFF_REBUILD_PAGE_SIZE);
  yield* Effect.forEach(
    states,
    (state) =>
      onTransaction(transaction, backfillContentStaffIndexEntry(contentStaffIndexEntry(state), rebuildEpoch, scope)),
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
  const { buildingEpoch, servingEpoch } = yield* transactions((transaction) =>
    onTransaction(transaction, beginContentStaffIndexRebuild(scope)),
  );
  // `begin` always answers the epoch it opened; without one there is nothing to rebuild into.
  if (buildingEpoch === undefined) {
    return yield* contentPersistenceUnavailable();
  }
  yield* backfill(transactions, { rebuildEpoch: buildingEpoch, scope });
  return yield* transactions((transaction) =>
    onTransaction(transaction, flipContentStaffIndexRebuild(servingEpoch, buildingEpoch, scope)),
  );
});

/**
 * The first build of the Content unit Core provisioned for the Tenant: exactly a rebuild, but it
 * opens its epoch only while the unit has never served and builds nothing (`begin-first`). A unit
 * already served or being built is left alone and answers its state unchanged.
 */
export const firstBuildContentStaffIndex = Effect.fn('ContentStaffIndex.firstBuild')(
  function* firstBuildContentStaffIndex(transactions: ContentStaffRebuildTransactions, scope: OperationalScope) {
    if (scope.legalEntityId !== undefined) {
      return yield* contentPersistenceUnavailable();
    }
    const opened = yield* transactions((transaction) =>
      onTransaction(
        transaction,
        CoreSearchStaffWriter.pipe(
          Effect.flatMap((writer) => writer.changeEpoch({ kind: 'begin-first', unit: contentStaffIndexUnit }, scope)),
        ),
      ),
    );
    const { buildingEpoch, servingEpoch } = opened;
    if (buildingEpoch === undefined) {
      return opened;
    }
    yield* backfill(transactions, { rebuildEpoch: buildingEpoch, scope });
    return yield* transactions((transaction) =>
      onTransaction(transaction, flipContentStaffIndexRebuild(servingEpoch, buildingEpoch, scope)),
    );
  },
);
