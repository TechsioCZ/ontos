import type { OperationalScope } from '@app/core-runtime';
import { CoreSearchStaffWriters } from '@app/core-runtime/search/foundation/contracts';
import type {
  CoreSearchStaffEpochState,
  CoreSearchStaffWriteFailure,
  CoreSearchStaffWriterTransaction,
} from '@app/core-runtime/search/foundation/contracts';
import { CoreSearchStaffWriter } from '@app/core-runtime/search/foundation/staff-writer';
import { Context, Effect, Schema } from 'effect';

import {
  backfillProductCategoryStaffIndexEntry,
  beginProductCategoryStaffIndexRebuild,
  flipProductCategoryStaffIndexRebuild,
  tombstoneProductCategoryStaffIndexEntry,
  upsertProductCategoryStaffIndexEntry,
} from '../search/product-category.staff-index.ts';
import type { ProductCategoryStaffIndexEntry } from '../search/product-category.staff-index.ts';
import {
  backfillProductStaffIndexEntry,
  beginProductStaffIndexRebuild,
  flipProductStaffIndexRebuild,
  tombstoneProductStaffIndexEntry,
  upsertProductStaffIndexEntry,
} from '../search/product.staff-index.ts';
import type { ProductStaffIndexEntry } from '../search/product.staff-index.ts';

/*
 * The Catalog units of the OntOS Search staff corpus (F-3, F-8). A Catalog record belongs to its
 * Tenant and to no legal entity: the staff reads of Products and Product Categories forbid a
 * company scope, so both units are tenant-scoped (`legalEntityScope: 'forbidden'`) and every entry
 * is written without a legal entity. Every staff caller the read admits tenant-wide sees every
 * record of the unit: no row restriction and no field grant varies by caller, so the visibility
 * columns are the record key alone and every indexed value carries MATCH and DISPLAY.
 *
 * Each change of an indexed record writes its entry through the staff writer of the business
 * transaction that changes it, so the corpus changes in the same commit; a retired record (or a
 * Product without a name) has no entry. A rebuild backfills a new unit epoch from the owner and
 * serves it by compare-and-set. The entry types and the Core writer operations of the two units
 * are generated (`src/search/product.staff-index.ts`, `src/search/product-category.staff-index.ts`);
 * this file holds what only Catalog knows: how a record becomes an entry and how a rebuild reads it.
 */

/** Every indexed Catalog value is matched and shown for every caller who sees the record. */
const GRANTED = { display: true, match: true } as const;

/**
 * One Catalog record as its staff entry is written: the record's revision (`version`, growing
 * with every change), its name (the title text and the hit title), its description (body text) and
 * whether it is live; an absent name or description is null. A record without a name or a
 * retired one has no entry.
 */
export interface CatalogStaffIndexRecord {
  readonly body: string | null;
  readonly live: boolean;
  readonly resourceId: string;
  readonly title: string | null;
  readonly version: number;
}

/** A live record with a name: the only record that has an entry. */
interface CatalogStaffIndexNamedRecord extends CatalogStaffIndexRecord {
  readonly title: string;
}

/** The record when it has an entry (live and named), otherwise nothing. */
const namedRecord = (record: CatalogStaffIndexRecord): CatalogStaffIndexNamedRecord | undefined =>
  record.live && record.title !== null && record.title !== '' ? { ...record, title: record.title } : undefined;

/** One generated Core staff writer operation; it runs on the writer bound to the owner transaction. */
type CatalogStaffWrite = Effect.Effect<void, CoreSearchStaffWriteFailure, CoreSearchStaffWriter>;
type CatalogStaffEpoch = Effect.Effect<CoreSearchStaffEpochState, CoreSearchStaffWriteFailure, CoreSearchStaffWriter>;

/** The generated operations of one Catalog unit, over Catalog records. */
export interface CatalogStaffIndexUnit {
  /** Writes the entry of a live named record into a rebuild epoch; a record without an entry writes nothing. */
  readonly backfill: (
    record: CatalogStaffIndexRecord,
    rebuildEpoch: string,
    scope: OperationalScope,
  ) => CatalogStaffWrite;
  readonly begin: (scope: OperationalScope) => CatalogStaffEpoch;
  readonly flip: (expectedEpoch: string, nextEpoch: string, scope: OperationalScope) => CatalogStaffEpoch;
  /**
   * The live write of one changed record: the upsert of its entry, or the tombstone of a record
   * that has none (retired, or a Product without a name), at the record's revision.
   */
  readonly write: (record: CatalogStaffIndexRecord, scope: OperationalScope) => CatalogStaffWrite;
}

/** The Product entry of a live named record: its name as the title text, its description as body text. */
const productEntry = ({ body, resourceId, title, version }: CatalogStaffIndexNamedRecord): ProductStaffIndexEntry => ({
  fields: {
    description: body === null ? undefined : { grants: GRANTED, value: body },
    name: { grants: GRANTED, value: title },
  },
  listAccess: { recordKey: resourceId },
  resourceId,
  title,
  version: String(version),
});

/** The Product Category entry of a live named record: its name as the title text. */
const categoryEntry = ({
  resourceId,
  title,
  version,
}: CatalogStaffIndexNamedRecord): ProductCategoryStaffIndexEntry => ({
  fields: { name: { grants: GRANTED, value: title } },
  listAccess: { recordKey: resourceId },
  resourceId,
  title,
  version: String(version),
});

/** The Product unit: the name is the title text, the description the body text. */
export const catalogProductStaffIndex: CatalogStaffIndexUnit = {
  backfill: (record, rebuildEpoch, scope) => {
    const named = namedRecord(record);
    return named === undefined
      ? Effect.void
      : Effect.asVoid(backfillProductStaffIndexEntry(productEntry(named), rebuildEpoch, scope));
  },
  begin: beginProductStaffIndexRebuild,
  flip: flipProductStaffIndexRebuild,
  write: (record, scope) => {
    const named = namedRecord(record);
    return Effect.asVoid(
      named === undefined
        ? tombstoneProductStaffIndexEntry(record.resourceId, String(record.version), scope)
        : upsertProductStaffIndexEntry(productEntry(named), scope),
    );
  },
};

/** The Product Category unit: the name is the title text; a Category has no body. */
export const catalogProductCategoryStaffIndex: CatalogStaffIndexUnit = {
  backfill: (record, rebuildEpoch, scope) => {
    const named = namedRecord(record);
    return named === undefined
      ? Effect.void
      : Effect.asVoid(backfillProductCategoryStaffIndexEntry(categoryEntry(named), rebuildEpoch, scope));
  },
  begin: beginProductCategoryStaffIndexRebuild,
  flip: flipProductCategoryStaffIndexRebuild,
  write: (record, scope) => {
    const named = namedRecord(record);
    return Effect.asVoid(
      named === undefined
        ? tombstoneProductCategoryStaffIndexEntry(record.resourceId, String(record.version), scope)
        : upsertProductCategoryStaffIndexEntry(categoryEntry(named), scope),
    );
  },
};

/** The staff writer Core composes for one owner business transaction. */
export const catalogStaffWriter = Effect.fn('CatalogStaffIndex.writer')(function* catalogStaffWriter(
  transaction: CoreSearchStaffWriterTransaction,
) {
  const writers = yield* CoreSearchStaffWriters;
  return yield* writers.forTransaction(transaction);
});

/** Runs a generated unit operation on the staff writer Core composes for `transaction`. */
export const onCatalogStaffWriter = Effect.fn('CatalogStaffIndex.onWriter')(function* onCatalogStaffWriter<Value>(
  transaction: CoreSearchStaffWriterTransaction,
  operation: Effect.Effect<Value, CoreSearchStaffWriteFailure, CoreSearchStaffWriter>,
) {
  const writer = yield* catalogStaffWriter(transaction);
  return yield* operation.pipe(Effect.provideContext(Context.make(CoreSearchStaffWriter, writer)));
});

/** The records of one rebuild page: at most `limit`, identifiers strictly ascending after `after`. */
export type CatalogStaffIndexSource<Failure, Transaction> = (
  transaction: Transaction,
  after: string | null,
  limit: number,
) => Effect.Effect<readonly CatalogStaffIndexRecord[], Failure>;

/**
 * Opens one owner transaction under `scope` (Core's scope opener over the Catalog database), runs
 * `work` on its scoped executor and commits only when `work` succeeds.
 */
export type CatalogStaffIndexTransact<OpenError, Transaction> = <Value, Failure, Requirements>(
  scope: OperationalScope,
  work: (transaction: Transaction) => Effect.Effect<Value, Failure, Requirements>,
) => Effect.Effect<Value, Failure | OpenError, Requirements>;

/**
 * What the host mounting a rebuild supplies: the owner transaction opener and the page source over
 * the transactions it opens (the scoped owner transaction in production).
 */
export interface CatalogStaffIndexRebuildInput<
  SourceFailure,
  OpenError,
  Transaction extends CoreSearchStaffWriterTransaction,
> {
  /** The records of one page, read in the page transaction. */
  readonly page: CatalogStaffIndexSource<SourceFailure, Transaction>;
  readonly pageSize?: number | undefined;
  /** The tenant-wide scope of the rebuild; a tenant-scoped unit is rebuilt in the tenant context. */
  readonly scope: OperationalScope;
  readonly transact: CatalogStaffIndexTransact<OpenError, Transaction>;
  /** The Catalog unit being rebuilt. */
  readonly unit: CatalogStaffIndexUnit;
}

/** Records one rebuild page reads and backfills in one transaction. */
export const CATALOG_STAFF_INDEX_PAGE_SIZE = 200;

/** A rebuild that cannot proceed as asked: a company scope, a bad page size, a page out of order or no epoch. */
export class CatalogStaffIndexRebuildRefused extends Schema.TaggedError<CatalogStaffIndexRebuildRefused>()(
  'CatalogStaffIndexRebuildRefused',
  { reason: Schema.String },
) {}

const refused = (reason: string) => Effect.fail(new CatalogStaffIndexRebuildRefused({ reason }));

/** Whether a page is bounded and its identifiers strictly ascend after `after`. */
const pageInOrder = (records: readonly CatalogStaffIndexRecord[], after: string | null, limit: number): boolean =>
  records.length <= limit &&
  records.every((record, index) => {
    const previous = index === 0 ? after : (records[index - 1]?.resourceId ?? null);
    return previous === null || previous < record.resourceId;
  });

/**
 * Reads one page after `after` in the page transaction and backfills its live named records at
 * their own revisions into the building epoch; answers the identifier the next page continues
 * after, or null after the last page.
 */
const backfillCatalogStaffPage = Effect.fn('CatalogStaffIndex.backfillPage')(function* backfillCatalogStaffPage<
  SourceFailure,
  OpenError,
  Transaction extends CoreSearchStaffWriterTransaction,
>(
  transaction: Transaction,
  input: CatalogStaffIndexRebuildInput<SourceFailure, OpenError, Transaction>,
  pageSize: number,
  buildingEpoch: string,
  after: string | null,
) {
  const records = yield* input.page(transaction, after, pageSize);
  if (!pageInOrder(records, after, pageSize)) {
    return yield* refused('The Catalog staff search source returned a page out of order');
  }
  yield* Effect.forEach(
    records,
    (record) => onCatalogStaffWriter(transaction, input.unit.backfill(record, buildingEpoch, input.scope)),
    { concurrency: 1, discard: true },
  );
  return records.length < pageSize ? null : (records.at(-1)?.resourceId ?? null);
});

/**
 * Rebuilds one Catalog unit into a new unit epoch. `begin` commits first in its own tenant-wide
 * transaction and answers the serving and the building epoch; only then the owner is read, page by
 * page, each page in its own transaction that backfills its live named records at their own
 * revisions into the building epoch. A change committed after `begin` reaches the building epoch
 * as a live write and Core never lets an older backfill replace it, so a later retirement stays a
 * tombstone. After the last page a tenant-wide transaction serves the building epoch by
 * compare-and-set on the serving one. Any failure, an out-of-order page or a lost compare-and-set
 * leaves the serving epoch as it was.
 */
export const rebuildCatalogStaffIndex = Effect.fn('CatalogStaffIndex.rebuild')(function* rebuildCatalogStaffIndex<
  SourceFailure,
  OpenError,
  Transaction extends CoreSearchStaffWriterTransaction,
>(input: CatalogStaffIndexRebuildInput<SourceFailure, OpenError, Transaction>) {
  const { scope, transact, unit } = input;
  const pageSize = input.pageSize ?? CATALOG_STAFF_INDEX_PAGE_SIZE;
  if (scope.legalEntityId !== undefined) {
    return yield* refused('A Catalog staff search rebuild runs in the tenant context');
  }
  if (!Number.isInteger(pageSize) || pageSize < 1) {
    return yield* refused('A Catalog staff search rebuild needs a positive page size');
  }
  const { buildingEpoch, servingEpoch } = yield* transact(scope, (transaction) =>
    onCatalogStaffWriter(transaction, unit.begin(scope)),
  );
  if (buildingEpoch === undefined) {
    return yield* refused('The Catalog staff search rebuild did not open an epoch');
  }
  const backfillPage = (after: string | null) =>
    transact(scope, (transaction) => backfillCatalogStaffPage(transaction, input, pageSize, buildingEpoch, after));
  /** Backfills every page, each after the last record of the one before. */
  const backfillFrom = (
    after: string | null,
  ): Effect.Effect<
    void,
    Effect.Error<ReturnType<typeof backfillPage>>,
    Effect.Services<ReturnType<typeof backfillPage>>
  > => backfillPage(after).pipe(Effect.flatMap((next) => (next === null ? Effect.void : backfillFrom(next))));
  yield* backfillFrom(null);
  return yield* transact(scope, (transaction) =>
    onCatalogStaffWriter(transaction, unit.flip(servingEpoch, buildingEpoch, scope)),
  );
});
