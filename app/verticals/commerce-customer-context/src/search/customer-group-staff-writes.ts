import type { OperationalScope } from '@app/core-runtime/operations/context';
import { CoreSearchStaffWriters } from '@app/core-runtime/search/foundation/contracts';
import type { CoreSearchStaffWriterTransaction } from '@app/core-runtime/search/foundation/contracts';
import { CoreSearchStaffWriter } from '@app/core-runtime/search/foundation/staff-writer';
import type { CoreSearchStaffWriterService } from '@app/core-runtime/search/foundation/staff-writer';
import { Context, Effect, Match } from 'effect';
import type { CommerceCustomerGroup } from '../../shared/domain/group-contract.ts';
import { CustomerGroupPersistenceUnavailable } from '../../shared/domain/group-errors.ts';
import type { CustomerGroupPersistenceUnavailableError } from '../../shared/domain/group-errors.ts';
import type { CustomerGroupPersistence } from '../../shared/domain/group-service.ts';
import { customerGroupStaffIndexSourceForTransaction } from '../persistence/group-persistence.ts';
import type { CustomerGroupStaffIndexSourceRow } from '../persistence/group-persistence.ts';
import {
  backfillCustomerGroupStaffIndexEntry,
  beginCustomerGroupStaffIndexRebuild,
  flipCustomerGroupStaffIndexRebuild,
  tombstoneCustomerGroupStaffIndexEntry,
  upsertCustomerGroupStaffIndexEntry,
} from './customer-group.staff-index.ts';
import type { CustomerGroupStaffIndexEntry, CustomerGroupStaffIndexValue } from './customer-group.staff-index.ts';

/*
 * The Customer Group unit of the OntOS Search staff corpus. A Customer Group is visible to every
 * staff caller who may read Customer Groups of its Legal Entity: no row restriction and no field
 * grant varies by caller, so its complete visibility is the legal entity and the record key, and
 * every indexed value carries MATCH and DISPLAY. Every change of a Group writes its entry in the
 * business transaction of the change. An archived Group is no longer a live business segment and
 * leaves the corpus in the commit that archives it; reactivation writes it again. Its history stays
 * reachable through the governed Group reads.
 */

/** Core's bound of a hit title in UTF-16 code units. */
const HIT_TITLE_UNITS = 300;
/** The Groups one rebuild page reads and backfills in one seller transaction. */
export const CUSTOMER_GROUP_STAFF_INDEX_PAGE_SIZE = 200;
const PERSISTENCE_UNAVAILABLE = 'customer_group_persistence_unavailable';

const persistenceUnavailable = (reason: string): CustomerGroupPersistenceUnavailableError =>
  new CustomerGroupPersistenceUnavailable({ code: PERSISTENCE_UNAVAILABLE, reason });

/** Every Customer Group value is shown and matched for every caller who sees the Group. */
const granted = (value: string): CustomerGroupStaffIndexValue => ({ grants: { display: true, match: true }, value });

/** The largest code point of the Basic Multilingual Plane; a larger one takes a surrogate pair. */
const LAST_SINGLE_UNIT_CODE_POINT = 0xff_ff;

/**
 * The hit title of a Group: its name when it fits Core's hit title, otherwise the name's longest
 * prefix that fits and does not end inside a surrogate pair. The full name stays the title text.
 */
export const customerGroupStaffIndexTitle = (name: string): string => {
  if (name.length <= HIT_TITLE_UNITS) {
    return name;
  }
  const straddling = (name.codePointAt(HIT_TITLE_UNITS - 1) ?? 0) > LAST_SINGLE_UNIT_CODE_POINT;
  const cut = straddling ? HIT_TITLE_UNITS - 1 : HIT_TITLE_UNITS;
  return name.slice(0, cut);
};

/** The staff entry of one Group: its current definition and its business code, at the Group revision. */
export const customerGroupStaffIndexEntry = (
  group: CommerceCustomerGroup,
  legalEntityId: string,
): CustomerGroupStaffIndexEntry => {
  const definition = group.currentDefinition;
  return {
    fields: {
      businessCode: [granted(group.businessCode)],
      description: granted(definition.description),
      membershipCriteria: granted(definition.membershipCriteria),
      name: granted(definition.name),
      purpose: granted(definition.purpose),
    },
    legalEntityId,
    listAccess: { recordKey: group.groupRef.resourceId },
    resourceId: group.groupRef.resourceId,
    title: customerGroupStaffIndexTitle(definition.name),
    version: String(group.revision),
  };
};

/** A staff write that failed fails the owner's change, so facts and corpus never diverge. */
const staffWriteUnavailable = (failure: { readonly _tag: string }): CustomerGroupPersistenceUnavailableError =>
  persistenceUnavailable(`The Customer Group staff search entry was not written (${failure._tag})`);

type StaffWrite = Effect.Effect<unknown, { readonly _tag: string }, CoreSearchStaffWriter>;

/**
 * The Group persistence of one business transaction whose changes also write the Group's staff
 * entry through the writer of that transaction: a create or a change upserts it, an archive
 * tombstones it. A replayed or unchanged outcome writes nothing; a refused change writes nothing.
 */
export const indexCustomerGroupWrites = (
  persistence: CustomerGroupPersistence,
  writer: Effect.Effect<CoreSearchStaffWriterService, { readonly _tag: string }>,
  scope: OperationalScope,
  legalEntityId: string,
): CustomerGroupPersistence => {
  /** One staff write on the writer of this transaction; its failure fails the owner's change. */
  const run = (write: StaffWrite) =>
    writer.pipe(
      Effect.flatMap((service) => write.pipe(Effect.provideContext(Context.make(CoreSearchStaffWriter, service)))),
      Effect.mapError(staffWriteUnavailable),
      Effect.asVoid,
    );
  const upsert = (group: CommerceCustomerGroup) =>
    run(upsertCustomerGroupStaffIndexEntry(customerGroupStaffIndexEntry(group, legalEntityId), scope));
  const tombstone = (group: CommerceCustomerGroup) =>
    run(tombstoneCustomerGroupStaffIndexEntry(group.groupRef.resourceId, String(group.revision), scope));
  return {
    ...persistence,
    archive: (command) =>
      Effect.tap(persistence.archive(command), (outcome) =>
        Match.value(outcome).pipe(
          Match.tag('archived', ({ changed, group }) => (changed ? tombstone(group) : Effect.void)),
          Match.orElse(() => Effect.void),
        ),
      ),
    create: (command) =>
      Effect.tap(persistence.create(command), (outcome) =>
        Match.value(outcome).pipe(
          Match.tag('created', ({ group }) => upsert(group)),
          Match.orElse(() => Effect.void),
        ),
      ),
    reactivate: (command) =>
      Effect.tap(persistence.reactivate(command), (outcome) =>
        Match.value(outcome).pipe(
          Match.tag('reactivated', ({ changed, group }) => (changed ? upsert(group) : Effect.void)),
          Match.orElse(() => Effect.void),
        ),
      ),
    update: (command) =>
      Effect.tap(persistence.update(command), (outcome) =>
        Match.value(outcome).pipe(
          Match.tag('updated', ({ changed, group }) => (changed ? upsert(group) : Effect.void)),
          Match.orElse(() => Effect.void),
        ),
      ),
  };
};

/**
 * Opens one owner transaction under `scope` (Core's scope opener over the owner database), runs
 * `work` on its scoped executor and commits only when `work` succeeds.
 */
export type CustomerGroupStaffIndexTransact<OpenError> = <Value, Failure, Requirements>(
  scope: OperationalScope,
  work: (transaction: CoreSearchStaffWriterTransaction) => Effect.Effect<Value, Failure, Requirements>,
) => Effect.Effect<Value, Failure | OpenError, Requirements>;

/** What the host mounting the rebuild supplies: the tenant-wide scope and its transaction opener. */
export interface CustomerGroupStaffIndexRebuildInput<OpenError> {
  readonly pageSize?: number | undefined;
  /** The tenant-wide scope of the rebuild; each seller page runs under this scope with its Legal Entity. */
  readonly scope: OperationalScope;
  readonly transact: CustomerGroupStaffIndexTransact<OpenError>;
}

/** Runs one staff write effect on the writer Core composes for the given owner transaction. */
const onWriterOf = Effect.fn('CustomerGroupStaffIndex.onWriterOf')(function* onWriterOf<Value, Failure>(
  transaction: CoreSearchStaffWriterTransaction,
  write: Effect.Effect<Value, Failure, CoreSearchStaffWriter>,
) {
  const writers = yield* CoreSearchStaffWriters;
  const writer = yield* writers.forTransaction(transaction);
  return yield* write.pipe(Effect.provideContext(Context.make(CoreSearchStaffWriter, writer)));
});

/**
 * The rows of one page bound to the page transaction: every row belongs to the transaction's
 * Tenant and seller, its Group to the Tenant, and the Group ids strictly ascend after `after`. A row
 * of anything else refuses the whole page before any row is filtered or written.
 */
const bindPage = (
  transaction: CoreSearchStaffWriterTransaction,
  rows: readonly CustomerGroupStaffIndexSourceRow[],
  after: string | null,
  pageSize: number,
): Effect.Effect<readonly CustomerGroupStaffIndexSourceRow[], CustomerGroupPersistenceUnavailableError> => {
  const { legalEntityId, tenantId } = transaction.scope;
  const bound = rows.every((row, index) => {
    const previous = index === 0 ? after : (rows[index - 1]?.group.groupRef.resourceId ?? null);
    const id = row.group.groupRef.resourceId;
    return (
      row.tenantId === tenantId &&
      row.group.groupRef.tenantId === tenantId &&
      legalEntityId !== undefined &&
      row.legalEntityId === legalEntityId &&
      (previous === null || previous < id)
    );
  });
  return bound && rows.length <= pageSize
    ? Effect.succeed(rows)
    : Effect.fail(persistenceUnavailable('The Customer Group staff search source returned a row outside its page'));
};

/** One page of the seller's persisted Groups after `after`, bound to the page transaction. */
const readBoundPage = (transaction: CoreSearchStaffWriterTransaction, after: string | null, pageSize: number) =>
  customerGroupStaffIndexSourceForTransaction(transaction)
    .page(after, pageSize)
    .pipe(Effect.flatMap((rows) => bindPage(transaction, rows, after, pageSize)));

/** Backfills the active Groups of a bound page at their own revisions into the building epoch. */
const backfillActiveGroups = (
  rows: readonly CustomerGroupStaffIndexSourceRow[],
  buildingEpoch: string,
  sellerScope: OperationalScope,
) =>
  Effect.forEach(
    rows.filter(({ group }) => group.currentState === 'ACTIVE'),
    ({ group, legalEntityId }) =>
      backfillCustomerGroupStaffIndexEntry(
        customerGroupStaffIndexEntry(group, legalEntityId),
        buildingEpoch,
        sellerScope,
      ),
    { concurrency: 1, discard: true },
  );

/** The Group id the next page continues after, or null after a short page. */
const nextAfter = (rows: readonly CustomerGroupStaffIndexSourceRow[], pageSize: number): string | null =>
  rows.length < pageSize ? null : (rows.at(-1)?.group.groupRef.resourceId ?? null);

/**
 * Rebuilds the Customer Group unit into a new unit epoch (the owner rebuild entry point a host
 * mounts). It commits `begin` in its own tenant-wide transaction first and keeps the serving and
 * the building epoch it answers; only then it reads the owner. It enumerates the Tenant's sellers
 * of persisted Groups, and for each seller reads its persisted Groups page by page, each page in
 * its own seller-scoped transaction that binds every row to that Tenant and seller before
 * backfilling the active Groups at their own revisions into the building epoch. A Group change
 * committed after `begin` reaches the building epoch as a live write and Core never lets an older
 * backfill replace it, so a later archive stays a tombstone. After every seller was read to its
 * end, a tenant-wide transaction serves the building epoch by compare-and-set on the serving one.
 * Any failure, a row outside its page or a lost compare-and-set leaves the serving epoch as it was.
 */
export const rebuildCustomerGroupStaffIndex = Effect.fn('CustomerGroupStaffIndex.rebuild')(
  function* rebuildCustomerGroupStaffIndex<OpenError>(input: CustomerGroupStaffIndexRebuildInput<OpenError>) {
    const { scope, transact } = input;
    const pageSize = input.pageSize ?? CUSTOMER_GROUP_STAFF_INDEX_PAGE_SIZE;
    if (scope.legalEntityId !== undefined) {
      return yield* persistenceUnavailable('The Customer Group staff search rebuild needs a tenant-wide scope');
    }
    if (!Number.isInteger(pageSize) || pageSize < 1) {
      return yield* persistenceUnavailable('The Customer Group staff search rebuild needs a positive page size');
    }
    const { buildingEpoch, servingEpoch } = yield* transact(scope, (transaction) =>
      onWriterOf(transaction, beginCustomerGroupStaffIndexRebuild(scope)),
    );
    if (buildingEpoch === undefined) {
      return yield* persistenceUnavailable('The Customer Group staff search rebuild did not open an epoch');
    }
    const sellers = yield* transact(
      scope,
      (transaction) => customerGroupStaffIndexSourceForTransaction(transaction).sellers,
    );
    if (new Set(sellers).size !== sellers.length) {
      return yield* persistenceUnavailable('The Customer Group staff search source repeated a seller');
    }

    /** Backfills one page of one seller; answers the Group id to continue after. */
    const backfillPage = (sellerScope: OperationalScope, after: string | null) =>
      transact(sellerScope, (transaction) =>
        readBoundPage(transaction, after, pageSize).pipe(
          Effect.flatMap((rows) =>
            onWriterOf(transaction, backfillActiveGroups(rows, buildingEpoch, sellerScope)).pipe(
              Effect.as(nextAfter(rows, pageSize)),
            ),
          ),
        ),
      );
    /** Backfills every page of one seller, each after the last Group of the one before. */
    const backfillFrom = (
      sellerScope: OperationalScope,
      after: string | null,
    ): Effect.Effect<
      void,
      Effect.Error<ReturnType<typeof backfillPage>>,
      Effect.Services<ReturnType<typeof backfillPage>>
    > =>
      backfillPage(sellerScope, after).pipe(
        Effect.flatMap((next) => (next === null ? Effect.void : backfillFrom(sellerScope, next))),
      );

    yield* Effect.forEach(sellers, (legalEntityId) => backfillFrom({ ...scope, legalEntityId }, null), {
      concurrency: 1,
      discard: true,
    });
    return yield* transact(scope, (transaction) =>
      onWriterOf(transaction, flipCustomerGroupStaffIndexRebuild(servingEpoch, buildingEpoch, scope)),
    );
  },
);
