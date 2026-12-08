import { OperationContextUnavailable } from '@app/core-runtime';
import type { OperationalScope } from '@app/core-runtime/operations/context';
import { CoreSearchStaffWriters } from '@app/core-runtime/search/foundation/contracts';
import type {
  CoreSearchStaffEntryWriteInput,
  CoreSearchStaffWriteFailure,
  CoreSearchStaffWritersService,
  CoreSearchStaffWriterTransaction,
} from '@app/core-runtime/search/foundation/contracts';
import type { CoreSearchStaffWriterService } from '@app/core-runtime/search/foundation/staff-writer';
import { Effect, Match } from 'effect';
import type { PaymentTermDefinition } from '../../shared/domain/payment-term.ts';
import { paymentTermResourceDescriptor } from '../../shared/resources/payment-term.ts';
import { PaymentTermCatalogPersistenceUnavailable } from '../persistence/errors.ts';
import {
  paymentTermCatalogPersistenceForScope,
  paymentTermStaffIndexSourceForTransaction,
} from '../persistence/payment-term-catalog-persistence.ts';
import type {
  PaymentTermCatalogPersistence,
  PaymentTermStaffIndexSourceRow,
} from '../persistence/payment-term-catalog-persistence.ts';
import { paymentTermSourcePersistenceForScope } from '../persistence/payment-term-source-persistence.ts';
import type { PaymentTermSourcePersistence } from '../persistence/payment-term-source-persistence.ts';

/*
 * The Payment Term unit of the OntOS Search staff corpus (F-3, F-8). Every Payment Term read and
 * action is `legalEntityScope: 'required'` with no selector, no row condition and no field grant:
 * a staff caller who may read Payment Terms of a Legal Entity may read every Payment Term of it,
 * canonical or alias, scheduled, active or retired (`payment-term-history` reads any of them by
 * reference). Its complete visibility is the Legal Entity and the record key, so the unit is
 * indexed and each entry names its term's one Legal Entity. The effective period decides which
 * term is usable at an instant, not who may see it; it is not indexed and no entry changes when a
 * scheduled activation or retirement passes.
 *
 * The indexed fields are the term's name (title), business code (exact identifier) and description
 * (body), all at the term's metadata revision. They change only when a term is created (by the
 * create Action or by accepting a source statement that creates a canonical term) or corrected; a
 * retirement or an alias reconciliation changes neither an indexed field nor the visibility, and a
 * term's Legal Entity is immutable and a term is never deleted, so no write ever revokes or
 * reassigns an entry. Every write runs in the business transaction of the change.
 */

/** The staff search unit `payment.term-catalog.payment-term`; only the module itself writes its entries. */
export const paymentTermStaffIndexUnit = {
  moduleId: paymentTermResourceDescriptor.owningModuleId,
  resourceType: paymentTermResourceDescriptor.key,
  writerModuleKey: paymentTermResourceDescriptor.owningModuleId,
} as const;

/** The Payment Terms one rebuild page reads and backfills in one tenant-wide transaction. */
export const PAYMENT_TERM_STAFF_INDEX_PAGE_SIZE = 200;

type StaffIndexUpsert = Extract<CoreSearchStaffEntryWriteInput, { readonly kind: 'upsert' }>;
/** Why Core has no staff writer for a business transaction. */
type StaffWriterFailure = Effect.Error<ReturnType<CoreSearchStaffWritersService['forTransaction']>>;

/** Every indexed Payment Term value is matched and shown for every caller who sees the term. */
const GRANTED = { display: true, match: true } as const;

/**
 * The staff entry of one Payment Term in its Legal Entity: name as the title text and the hit
 * title, the business code as the exact `code` identifier, the description as body text. The
 * version is the term's metadata revision, which grows with every change of an indexed field.
 */
export const paymentTermStaffIndexWrite = (
  definition: PaymentTermDefinition,
  legalEntityId: string,
): StaffIndexUpsert => {
  const { resourceId } = definition.paymentTermRef;
  const version = String(definition.metadataRevision);
  const source = (fact: string) => ({ fact, grants: GRANTED, revision: version });
  return {
    columns: {
      legalEntityId,
      listAccess: { recordKey: resourceId, teamIds: [] },
      unit: paymentTermStaffIndexUnit,
    },
    kind: 'upsert',
    resourceId,
    sourceRevision: definition.definitionRevisionId,
    structured: {
      codes: [{ kind: 'code', source: source('code'), state: 'current', target: resourceId, value: definition.code }],
      facets: [],
      fields: [
        { role: 'title', source: source('name'), text: definition.name },
        { role: 'body', source: source('description'), text: definition.description },
      ],
      members: [],
      metrics: [],
    },
    title: definition.name,
    version,
  };
};

/**
 * A staff write that failed fails the owner's change, so the term and its entry never diverge. The
 * Core refusal (for a tenant Core has not provisioned: `core_search_staff_not_provisioned`) is the
 * reason the operator sees and the cause the failure keeps.
 */
const staffWriteUnavailable = (failure: CoreSearchStaffWriteFailure): PaymentTermCatalogPersistenceUnavailable => {
  const error = new PaymentTermCatalogPersistenceUnavailable({
    code: 'payment_term_catalog_persistence_unavailable',
    reason: `The OntOS Search staff entry of the Payment Term was not written (${failure.code}: ${failure.reason})`,
  });
  Object.defineProperty(error, 'cause', { configurable: true, value: failure });
  return error;
};

const persistenceUnavailable = (reason: string) =>
  new PaymentTermCatalogPersistenceUnavailable({ code: 'payment_term_catalog_persistence_unavailable', reason });

const legalEntityUnavailable = () =>
  new OperationContextUnavailable({
    code: 'operation_context_unavailable',
    reason: 'Payment Term Catalog operations require a trusted legal entity',
  });

/** Writes the entry of one term on the staff writer of the business transaction. */
const writeTerm = (
  writer: Effect.Effect<CoreSearchStaffWriterService, StaffWriterFailure>,
  scope: OperationalScope,
  legalEntityId: string,
  definition: PaymentTermDefinition,
): Effect.Effect<void, PaymentTermCatalogPersistenceUnavailable> =>
  writer.pipe(
    Effect.flatMap((service) => service.write(paymentTermStaffIndexWrite(definition, legalEntityId), scope)),
    Effect.mapError(staffWriteUnavailable),
    Effect.asVoid,
  );

/**
 * The Payment Term persistence of one business transaction whose create and correct also write
 * the term's staff entry: a created or corrected term is upserted at its new metadata revision; a
 * refused outcome writes nothing.
 */
export const indexPaymentTermWrites = (
  persistence: PaymentTermCatalogPersistence,
  writer: Effect.Effect<CoreSearchStaffWriterService, StaffWriterFailure>,
  scope: OperationalScope,
  legalEntityId: string,
): PaymentTermCatalogPersistence => ({
  ...persistence,
  correct: (input) =>
    Effect.tap(persistence.correct(input), (outcome) =>
      Match.value(outcome).pipe(
        Match.tag('corrected', ({ definition }) => writeTerm(writer, scope, legalEntityId, definition)),
        Match.orElse(() => Effect.void),
      ),
    ),
  create: (input) =>
    Effect.tap(persistence.create(input), (outcome) =>
      Match.value(outcome).pipe(
        Match.tag('created', ({ definition }) => writeTerm(writer, scope, legalEntityId, definition)),
        Match.orElse(() => Effect.void),
      ),
    ),
});

/**
 * The source persistence of one business transaction whose acceptance writes the staff entry of
 * the canonical term it creates. An accepted mapping onto an existing term, a rejection and an
 * exact replay create no term and write nothing.
 */
export const indexPaymentTermSourceWrites = (
  persistence: PaymentTermSourcePersistence,
  writer: Effect.Effect<CoreSearchStaffWriterService, StaffWriterFailure>,
  scope: OperationalScope,
  legalEntityId: string,
): PaymentTermSourcePersistence => ({
  ...persistence,
  acceptSourceStatement: (input) =>
    Effect.tap(persistence.acceptSourceStatement(input), ({ canonicalCreated, result }) =>
      canonicalCreated
        ? Match.value(result).pipe(
            Match.tag('ACCEPTED', ({ definition }) => writeTerm(writer, scope, legalEntityId, definition)),
            Match.orElse(() => Effect.void),
          )
        : Effect.void,
    ),
});

/**
 * The Payment Term persistence of the create and correct Actions: their changes also write the
 * term's OntOS Search staff entry through the staff writer of the same business transaction.
 */
export const paymentTermCatalogIndexedPersistenceForScope = (
  transaction: CoreSearchStaffWriterTransaction,
  scope: OperationalScope,
): Effect.Effect<PaymentTermCatalogPersistence, OperationContextUnavailable, CoreSearchStaffWriters> => {
  const { legalEntityId } = scope;
  if (legalEntityId === undefined) {
    return Effect.fail(legalEntityUnavailable());
  }
  return Effect.gen(function* paymentTermCatalogIndexedPersistence() {
    const persistence = yield* paymentTermCatalogPersistenceForScope(transaction, scope);
    const writers = yield* CoreSearchStaffWriters;
    return indexPaymentTermWrites(persistence, writers.forTransaction(transaction), scope, legalEntityId);
  });
};

/**
 * The source persistence of the accept-source-statement Action: a canonical term its acceptance
 * creates is written to the staff corpus in the same business transaction.
 */
export const paymentTermSourceIndexedPersistenceForScope = (
  transaction: CoreSearchStaffWriterTransaction,
  scope: OperationalScope,
): Effect.Effect<PaymentTermSourcePersistence, OperationContextUnavailable, CoreSearchStaffWriters> => {
  const { legalEntityId } = scope;
  if (legalEntityId === undefined) {
    return Effect.fail(legalEntityUnavailable());
  }
  return Effect.gen(function* paymentTermSourceIndexedPersistence() {
    const persistence = yield* paymentTermSourcePersistenceForScope(transaction, scope);
    const writers = yield* CoreSearchStaffWriters;
    return indexPaymentTermSourceWrites(persistence, writers.forTransaction(transaction), scope, legalEntityId);
  });
};

/**
 * Opens one owner transaction under `scope` (Core's scope opener over the owner database), runs
 * `work` on its scoped executor and commits only when `work` succeeds.
 */
export type PaymentTermStaffIndexTransact<OpenError> = <Value, Failure, Requirements>(
  scope: OperationalScope,
  work: (transaction: CoreSearchStaffWriterTransaction) => Effect.Effect<Value, Failure, Requirements>,
) => Effect.Effect<Value, Failure | OpenError, Requirements>;

/** What the host mounting the rebuild supplies: the tenant-wide scope and its transaction opener. */
export interface PaymentTermStaffIndexRebuildInput<OpenError> {
  readonly pageSize?: number | undefined;
  /** The tenant-wide scope of the rebuild; every page runs under it. */
  readonly scope: OperationalScope;
  readonly transact: PaymentTermStaffIndexTransact<OpenError>;
}

/** The staff writer Core composes for one owner transaction. */
const writerOf = Effect.fn('PaymentTermStaffIndex.writerOf')(function* writerOf(
  transaction: CoreSearchStaffWriterTransaction,
) {
  const writers = yield* CoreSearchStaffWriters;
  return yield* writers.forTransaction(transaction);
});

/**
 * The rows of one page bound to its request: every term belongs to the transaction's Tenant, the
 * ids strictly ascend after `after` and the page is no longer than asked. Anything else refuses
 * the whole page before any row is written.
 */
const bindPage = (
  tenantId: string,
  rows: readonly PaymentTermStaffIndexSourceRow[],
  after: string | null,
  pageSize: number,
): Effect.Effect<readonly PaymentTermStaffIndexSourceRow[], PaymentTermCatalogPersistenceUnavailable> => {
  const bound = rows.every(({ definition }, index) => {
    const previous = index === 0 ? after : (rows[index - 1]?.definition.paymentTermRef.resourceId ?? null);
    const id = definition.paymentTermRef.resourceId;
    return definition.paymentTermRef.tenantId === tenantId && (previous === null || previous < id);
  });
  return bound && rows.length <= pageSize
    ? Effect.succeed(rows)
    : Effect.fail(persistenceUnavailable('The Payment Term staff search source returned a row outside its page'));
};

/** Backfills the terms of one bound page at their own metadata revisions into the building epoch. */
const backfillRows = Effect.fn('PaymentTermStaffIndex.backfillRows')(function* backfillRows(
  transaction: CoreSearchStaffWriterTransaction,
  rows: readonly PaymentTermStaffIndexSourceRow[],
  buildingEpoch: string,
  scope: OperationalScope,
) {
  const writer = yield* writerOf(transaction);
  yield* Effect.forEach(
    rows,
    ({ definition, legalEntityId }) =>
      writer.write({ ...paymentTermStaffIndexWrite(definition, legalEntityId), rebuildEpoch: buildingEpoch }, scope),
    { concurrency: 1, discard: true },
  );
});

/** The Payment Term id the next page continues after, or null after a short page. */
const nextAfter = (rows: readonly PaymentTermStaffIndexSourceRow[], pageSize: number): string | null =>
  rows.length < pageSize ? null : (rows.at(-1)?.definition.paymentTermRef.resourceId ?? null);

/**
 * Rebuilds the Payment Term unit into a new unit epoch. It commits `begin` in its own tenant-wide
 * transaction first and keeps the serving and the building epoch it answers; only then it reads
 * the owner. It reads every Payment Term of the Tenant page by page in Payment Term id order, each
 * page in its own tenant-wide transaction that binds the page to the Tenant before backfilling
 * each term at its own metadata revision into the building epoch. A term created or corrected
 * after `begin` reaches the building epoch as a live write and Core never lets an older backfill
 * replace it. After the last page a tenant-wide transaction serves the building epoch by
 * compare-and-set on the serving one; any failure or a lost compare-and-set leaves the serving
 * epoch as it was.
 */
export const rebuildPaymentTermStaffIndex = Effect.fn('PaymentTermStaffIndex.rebuild')(
  function* rebuildPaymentTermStaffIndex<OpenError>(input: PaymentTermStaffIndexRebuildInput<OpenError>) {
    const { scope, transact } = input;
    const pageSize = input.pageSize ?? PAYMENT_TERM_STAFF_INDEX_PAGE_SIZE;
    if (scope.legalEntityId !== undefined) {
      return yield* persistenceUnavailable('The Payment Term staff search rebuild needs a tenant-wide scope');
    }
    if (!Number.isInteger(pageSize) || pageSize < 1) {
      return yield* persistenceUnavailable('The Payment Term staff search rebuild needs a positive page size');
    }
    const { buildingEpoch, servingEpoch } = yield* transact(scope, (transaction) =>
      Effect.flatMap(writerOf(transaction), (writer) =>
        writer.changeEpoch({ kind: 'begin', unit: paymentTermStaffIndexUnit }, scope),
      ),
    );
    if (buildingEpoch === undefined) {
      return yield* persistenceUnavailable('The Payment Term staff search rebuild did not open an epoch');
    }

    /** Backfills one page; answers the Payment Term id the next page continues after, or null after the last. */
    const backfillPage = (after: string | null) =>
      transact(scope, (transaction) =>
        paymentTermStaffIndexSourceForTransaction(transaction)
          .page(after, pageSize)
          .pipe(
            Effect.flatMap((rows) => bindPage(scope.tenantId, rows, after, pageSize)),
            Effect.tap((rows) => backfillRows(transaction, rows, buildingEpoch, scope)),
            Effect.map((rows) => nextAfter(rows, pageSize)),
          ),
      );
    /** Backfills every page, each after the last term of the one before. */
    const backfillFrom = (
      after: string | null,
    ): Effect.Effect<
      void,
      Effect.Error<ReturnType<typeof backfillPage>>,
      Effect.Services<ReturnType<typeof backfillPage>>
    > => backfillPage(after).pipe(Effect.flatMap((next) => (next === null ? Effect.void : backfillFrom(next))));

    yield* backfillFrom(null);
    return yield* transact(scope, (transaction) =>
      Effect.flatMap(writerOf(transaction), (writer) =>
        writer.changeEpoch(
          { expectedEpoch: servingEpoch, kind: 'flip', nextEpoch: buildingEpoch, unit: paymentTermStaffIndexUnit },
          scope,
        ),
      ),
    );
  },
);
