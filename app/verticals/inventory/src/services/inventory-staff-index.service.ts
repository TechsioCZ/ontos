import type { OperationalScope, ScopedTransactionExecutor } from '@app/core-runtime';
import { CoreSearchStaffWriters } from '@app/core-runtime/search/foundation/contracts';
import type {
  CoreSearchStaffWriteFailure,
  CoreSearchStaffWriterTransaction,
} from '@app/core-runtime/search/foundation/contracts';
import {
  staffFirstBuildScope,
  staffOwnerFirstBuildSweep,
  withStaffWriterOf,
} from '@app/core-runtime/search/foundation/staff-first-build';
import type { OutboxWorkerLegalEntityScope } from '@app/core-runtime/outbox/worker';
import { and, asc, eq, gt, sql } from 'drizzle-orm';
import { Context, Effect, Layer, Schema } from 'effect';

import {
  ExternalCorrelationConflictScopeSchema,
  InventorySourceConflictSchema,
} from '../../shared/domain/inventory-source-conflict.ts';
import type { InventorySourceConflict } from '../../shared/domain/inventory-source-conflict.ts';
import type { StockLocation } from '../../shared/domain/stock-location.ts';
import { StockLocationPersistenceUnavailable } from '../../shared/domain/stock-location-persistence-unavailable.ts';
import { inventoryObligations } from '../persistence/inventory-obligation-table.ts';
import { inventorySourceConflictRevisions } from '../persistence/inventory-source-conflict-table.ts';
import { listStockLocationPage } from '../persistence/stock-location-repository.ts';
import type { StockLocationPersistence } from '../persistence/stock-location-repository.ts';
import type { InventoryObligationPersistence } from '../persistence/inventory-obligation-repository.ts';
import type {
  ProvisionalInventoryReservation,
  RuntimeCommittedInventoryObligation,
} from '../../shared/domain/inventory-obligation.ts';
import {
  backfillInventoryReservationStaffIndexEntry,
  inventoryReservationStaffIndexUnit,
  upsertInventoryReservationStaffIndexEntry,
} from '../search/inventory-reservation.staff-index.ts';
import type { InventoryReservationStaffIndexEntry } from '../search/inventory-reservation.staff-index.ts';
import {
  backfillInventorySourceConflictStaffIndexEntry,
  inventorySourceConflictStaffIndexUnit,
  upsertInventorySourceConflictStaffIndexEntry,
} from '../search/inventory-source-conflict.staff-index.ts';
import type { InventorySourceConflictStaffIndexEntry } from '../search/inventory-source-conflict.staff-index.ts';
import {
  backfillStockLocationStaffIndexEntry,
  stockLocationStaffIndexUnit,
  upsertStockLocationStaffIndexEntry,
} from '../search/stock-location.staff-index.ts';
import type { StockLocationStaffIndexEntry } from '../search/stock-location.staff-index.ts';
import type { InventorySourceConflictPersistence } from './inventory-source-conflict.service.ts';

/*
 * The Inventory units of the OntOS Search staff corpus. Each is decided under Inventory's own governed staff
 * read of one record, which every Inventory record of the Tenant passes when the caller holds its grant, so an
 * entry carries only the record id as its record key and no company:
 *
 * - Stock Location (`commerce.inventory.stock-location`, read `commerce.inventory.stock-location.read`): its display
 *   name (title and hit title) and its physical site keys (exact codes). Creating a Stock Location writes its entry
 *   in the same transaction.
 * - Inventory Source Conflict (`commerce.inventory.inventory-source-conflict`, read
 *   `commerce.inventory.source-conflict.read`): its conflict type (title), status (secondary) and the backend,
 *   customer configuration and external value it concerns (exact codes). Registering and resolving a conflict write
 *   its entry in the same transaction.
 * - Inventory Reservation (`commerce.inventory.inventory-reservation`, read
 *   `commerce.inventory.inventory-reservation.read`, decided in the selected company although a reservation records
 *   none): its accepted order (title; the commitment attempt or source order before an order is accepted) and its
 *   source order and obligation (exact codes). The reservation create worker writes the entry in the transaction that
 *   establishes the reservation, and the effect recovery Action in the transaction that recovers one.
 *
 * Every unit is built for the first time from Inventory's own tables, Tenant by Tenant.
 */

/** Every indexed fact is shown by the governed staff read of the record to every caller it admits. */
const SHOWN = { display: true, match: true } as const;

/** The system principal the Inventory first builds run as; it names no person. */
const FIRST_BUILD_PRINCIPAL = '7c000000-0000-4000-8000-00000000c002';
const FIRST_BUILD_PAGE_SIZE = 200;

const shown = (value: string) => ({ grants: SHOWN, value });
const codes = (values: readonly (string | null | undefined)[]) =>
  values.flatMap((value) => (value === null || value === undefined || value === '' ? [] : [shown(value)]));

/** The staff entry of one Stock Location. */
export const stockLocationStaffIndexEntry = (location: StockLocation): StockLocationStaffIndexEntry => ({
  fields: {
    displayName: shown(location.displayName),
    physicalSiteKey: codes(location.operationalScope.physicalSiteKeys),
  },
  listAccess: { recordKey: location.ref.resourceId },
  resourceId: location.ref.resourceId,
  title: location.displayName,
  version: String(location.revision),
});

/** The staff entry of one Inventory Source Conflict, open or resolved. */
export const inventorySourceConflictStaffIndexEntry = (
  conflict: InventorySourceConflict,
): InventorySourceConflictStaffIndexEntry => ({
  fields: {
    backendId: codes([conflict.authorityConfiguration.selection.backendId]),
    conflictType: shown(conflict.conflictType),
    customerConfigurationId: codes([conflict.scope.customerConfigurationId]),
    externalValue: codes(
      Schema.is(ExternalCorrelationConflictScopeSchema)(conflict.scope)
        ? [conflict.scope.ambiguousExternalKey.externalValue]
        : [],
    ),
    status: shown(conflict.status),
  },
  listAccess: { recordKey: conflict.conflictRef.resourceId },
  resourceId: conflict.conflictRef.resourceId,
  title: conflict.conflictType,
  version: String(conflict.revision),
});

type ObligationRow = Pick<
  typeof inventoryObligations.$inferSelect,
  'acceptedOrderId' | 'attemptId' | 'lifecycleMeaning' | 'obligationId' | 'sourceObligationId' | 'sourceOrderId'
>;

/**
 * The staff entry of one Inventory Reservation: its accepted order, or before an order is accepted its commitment
 * attempt, as title. A reservation is established once and committed once, so its version is its lifecycle step.
 */
export const inventoryReservationStaffIndexEntry = (row: ObligationRow): InventoryReservationStaffIndexEntry => {
  const title = row.acceptedOrderId ?? row.sourceOrderId ?? row.attemptId ?? row.obligationId;
  return {
    fields: {
      acceptedOrderId: shown(title),
      sourceObligationId: codes([row.sourceObligationId]),
      sourceOrderId: codes([row.sourceOrderId]),
    },
    listAccess: { recordKey: row.obligationId },
    resourceId: row.obligationId,
    title,
    version: row.lifecycleMeaning === 'COMMITTED_OBLIGATION' ? '2' : '1',
  };
};

/** The staff entry of a reservation Inventory established or committed for an order commitment attempt. */
export const runtimeReservationStaffIndexEntry = (
  reservation: ProvisionalInventoryReservation | RuntimeCommittedInventoryObligation,
): InventoryReservationStaffIndexEntry =>
  inventoryReservationStaffIndexEntry({
    acceptedOrderId:
      reservation.lifecycleMeaning === 'COMMITTED_OBLIGATION' ? reservation.orderProof.acceptedOrderId : null,
    attemptId: reservation.origin.attemptId,
    lifecycleMeaning: reservation.lifecycleMeaning,
    obligationId: reservation.ref.resourceId,
    sourceObligationId: null,
    sourceOrderId: null,
  });

const unavailable = () =>
  new StockLocationPersistenceUnavailable({
    code: 'stock_location_persistence_unavailable',
    reason: 'Inventory search indexing is temporarily unavailable',
  });

/** A refused staff write fails the Inventory change: the record and its entry commit or roll back together. */
const refused = (failure: CoreSearchStaffWriteFailure | { readonly _tag: string }) =>
  Effect.logWarning('An Inventory staff search write failed').pipe(
    Effect.annotateLogs({ staffSearchFailure: failure._tag }),
    Effect.andThen(Effect.fail(unavailable())),
  );

const coreRefusals = {
  CoreSearchProjectionInvalid: refused,
  CoreSearchProjectionUnavailable: refused,
  CoreSearchStaffNotProvisioned: refused,
} as const;

/**
 * The Stock Location persistence of the Stock Location Actions: creating a Stock Location also writes its staff entry
 * in the same transaction, on the staff writers the Action runtime provides.
 */
export const stockLocationStaffSearchedPersistence = Effect.fn('InventoryStaffIndex.stockLocationPersistence')(
  function* stockLocationStaffSearchedPersistence(
    transaction: ScopedTransactionExecutor,
    scope: OperationalScope,
    persistence: StockLocationPersistence,
  ): Effect.fn.Return<StockLocationPersistence, never, CoreSearchStaffWriters> {
    const writers = yield* CoreSearchStaffWriters;
    const searched: StockLocationPersistence = {
      ...persistence,
      create: (location) =>
        persistence
          .create(location)
          .pipe(
            Effect.tap((created) =>
              withStaffWriterOf(
                transaction,
                upsertStockLocationStaffIndexEntry(stockLocationStaffIndexEntry(created), scope),
              ).pipe(
                Effect.catchTags({ ...coreRefusals, StockLocationStaffIndexContradictoryGrants: refused }),
                Effect.provideContext(Context.make(CoreSearchStaffWriters, writers)),
              ),
            ),
          ),
    };
    return Object.freeze(searched);
  },
);

/**
 * The Inventory Source Conflict persistence of the Actions and services that register or resolve conflicts: every
 * appended conflict revision also writes the conflict's staff entry in the same transaction.
 */
export const inventorySourceConflictStaffSearchedPersistence = Effect.fn(
  'InventoryStaffIndex.sourceConflictPersistence',
)(function* inventorySourceConflictStaffSearchedPersistence(
  transaction: ScopedTransactionExecutor,
  scope: OperationalScope,
  persistence: InventorySourceConflictPersistence,
): Effect.fn.Return<InventorySourceConflictPersistence, never, CoreSearchStaffWriters> {
  const writers = yield* CoreSearchStaffWriters;
  const writeEntry = (conflict: InventorySourceConflict) =>
    withStaffWriterOf(
      transaction,
      upsertInventorySourceConflictStaffIndexEntry(inventorySourceConflictStaffIndexEntry(conflict), scope),
    ).pipe(
      Effect.catchTags({ ...coreRefusals, InventorySourceConflictStaffIndexContradictoryGrants: refused }),
      Effect.orDie,
      Effect.provideContext(Context.make(CoreSearchStaffWriters, writers)),
    );
  const searched: InventorySourceConflictPersistence = {
    ...persistence,
    appendOpen: (conflict) => persistence.appendOpen(conflict).pipe(Effect.tap(writeEntry)),
    appendResolution: (expected, resolved) =>
      persistence.appendResolution(expected, resolved).pipe(Effect.tap(writeEntry)),
  };
  return Object.freeze(searched);
});

/** The first build of the Stock Location unit in every Tenant Core provisioned it in. */
export const StockLocationStaffFirstBuildLive = staffOwnerFirstBuildSweep({
  backfill: (location: StockLocation, rebuildEpoch, scope) =>
    backfillStockLocationStaffIndexEntry(stockLocationStaffIndexEntry(location), rebuildEpoch, scope),
  pageSize: FIRST_BUILD_PAGE_SIZE,
  principalId: FIRST_BUILD_PRINCIPAL,
  readPage: listStockLocationPage,
  resourceId: (location) => location.ref.resourceId,
  unit: stockLocationStaffIndexUnit,
});

const decodeConflict = Schema.decodeUnknownEffect(InventorySourceConflictSchema);

/** At most `limit` latest Source Conflict revisions of the installed Tenant after a conflict id, in conflict id order. */
const listSourceConflictPage = (
  transaction: ScopedTransactionExecutor,
  afterConflictId: string | undefined,
  limit: number,
) =>
  transaction
    .select({ conflictJson: inventorySourceConflictRevisions.conflictJson })
    .from(inventorySourceConflictRevisions)
    .where(
      and(
        afterConflictId === undefined ? undefined : gt(inventorySourceConflictRevisions.conflictId, afterConflictId),
        // Only the latest revision of each conflict.
        sql`not exists (select 1 from ${inventorySourceConflictRevisions} as newer where newer.tenant_id = ${inventorySourceConflictRevisions.tenantId} and newer.conflict_id = ${inventorySourceConflictRevisions.conflictId} and newer.revision > ${inventorySourceConflictRevisions.revision})`,
      ),
    )
    .orderBy(asc(inventorySourceConflictRevisions.conflictId))
    .limit(limit)
    .pipe(
      Effect.flatMap((rows) => Effect.forEach(rows, (row) => decodeConflict(row.conflictJson), { concurrency: 1 })),
    );

/** The first build of the Inventory Source Conflict unit in every Tenant Core provisioned it in. */
export const InventorySourceConflictStaffFirstBuildLive = staffOwnerFirstBuildSweep({
  backfill: (conflict: InventorySourceConflict, rebuildEpoch, scope) =>
    backfillInventorySourceConflictStaffIndexEntry(
      inventorySourceConflictStaffIndexEntry(conflict),
      rebuildEpoch,
      scope,
    ),
  pageSize: FIRST_BUILD_PAGE_SIZE,
  principalId: FIRST_BUILD_PRINCIPAL,
  readPage: listSourceConflictPage,
  resourceId: (conflict) => conflict.conflictRef.resourceId,
  unit: inventorySourceConflictStaffIndexUnit,
});

/** At most `limit` reservations of the installed Tenant after an obligation id, in obligation id order. */
const listReservationPage = (
  transaction: ScopedTransactionExecutor,
  afterObligationId: string | undefined,
  limit: number,
) =>
  transaction
    .select({
      acceptedOrderId: inventoryObligations.acceptedOrderId,
      attemptId: inventoryObligations.attemptId,
      lifecycleMeaning: inventoryObligations.lifecycleMeaning,
      obligationId: inventoryObligations.obligationId,
      sourceObligationId: inventoryObligations.sourceObligationId,
      sourceOrderId: inventoryObligations.sourceOrderId,
    })
    .from(inventoryObligations)
    .where(
      and(
        afterObligationId === undefined ? undefined : gt(inventoryObligations.obligationId, afterObligationId),
        eq(inventoryObligations.originKind, 'ORDER_COMMITMENT_ATTEMPT'),
      ),
    )
    .orderBy(asc(inventoryObligations.obligationId))
    .limit(limit);

/** The first build of the Inventory Reservation unit in every Tenant Core provisioned it in. */
export const InventoryReservationStaffFirstBuildLive = staffOwnerFirstBuildSweep({
  backfill: (row: ObligationRow, rebuildEpoch, scope) =>
    backfillInventoryReservationStaffIndexEntry(inventoryReservationStaffIndexEntry(row), rebuildEpoch, scope),
  pageSize: FIRST_BUILD_PAGE_SIZE,
  principalId: FIRST_BUILD_PRINCIPAL,
  readPage: listReservationPage,
  resourceId: (row) => row.obligationId,
  unit: inventoryReservationStaffIndexUnit,
});

/** The first builds of every Inventory staff unit; production runs them in the API host. */
export const InventoryStaffFirstBuildLive = Layer.mergeAll(
  StockLocationStaffFirstBuildLive,
  InventorySourceConflictStaffFirstBuildLive,
  InventoryReservationStaffFirstBuildLive,
);

/** The system principal Inventory's outbox workers write staff entries as; it names no person. */
const WORKER_PRINCIPAL = '7c000000-0000-4000-8000-00000000c003';

/**
 * Writes the staff entry of a reservation an Inventory outbox worker established, through the worker's own scoped
 * routines: the entry commits or rolls back with the worker transaction that established the reservation.
 */
export const writeReservationStaffEntryForWorker = Effect.fn('InventoryStaffIndex.reservationForWorker')(
  function* writeReservationStaffEntryForWorker(
    scope: Pick<OutboxWorkerLegalEntityScope, 'legalEntityId' | 'routineInvoker' | 'tenantId'>,
    reservation: ProvisionalInventoryReservation | RuntimeCommittedInventoryObligation,
  ) {
    const system = yield* staffFirstBuildScope(
      inventoryReservationStaffIndexUnit.moduleId,
      WORKER_PRINCIPAL,
      scope.tenantId,
    );
    const operational: OperationalScope = {
      ...system,
      correlationId: `${inventoryReservationStaffIndexUnit.moduleId}:reservation-staff-entry:${reservation.ref.resourceId}`,
      legalEntityId: scope.legalEntityId,
    };
    return yield* withStaffWriterOf(
      {
        invoke: scope.routineInvoker.invoke,
        scope: { legalEntityId: scope.legalEntityId, tenantId: scope.tenantId },
      },
      upsertInventoryReservationStaffIndexEntry(runtimeReservationStaffIndexEntry(reservation), operational),
    );
  },
);

/** Writes the staff entry of a reservation a business transaction established or committed, in that transaction. */
export const writeReservationStaffEntry = (
  transaction: CoreSearchStaffWriterTransaction,
  scope: OperationalScope,
  reservation: ProvisionalInventoryReservation | RuntimeCommittedInventoryObligation,
) =>
  withStaffWriterOf(
    transaction,
    upsertInventoryReservationStaffIndexEntry(runtimeReservationStaffIndexEntry(reservation), scope),
  );

/**
 * The obligation persistence of the effect recovery Action: a reservation it establishes also writes its staff entry
 * in the same transaction, on the staff writers the Action runtime provides.
 */
export const reservationStaffSearchedObligations = Effect.fn('InventoryStaffIndex.reservationObligations')(
  function* reservationStaffSearchedObligations(
    transaction: CoreSearchStaffWriterTransaction,
    scope: OperationalScope,
    persistence: InventoryObligationPersistence,
  ): Effect.fn.Return<InventoryObligationPersistence, never, CoreSearchStaffWriters> {
    const writers = yield* CoreSearchStaffWriters;
    const searched: InventoryObligationPersistence = {
      ...persistence,
      establishReservation: (obligation) =>
        persistence
          .establishReservation(obligation)
          .pipe(
            Effect.tap(({ obligation: established, outcome }) =>
              outcome === 'ESTABLISHED'
                ? writeReservationStaffEntry(transaction, scope, established).pipe(
                    Effect.catchTags({ ...coreRefusals, InventoryReservationStaffIndexContradictoryGrants: refused }),
                    Effect.orDie,
                    Effect.provideContext(Context.make(CoreSearchStaffWriters, writers)),
                  )
                : Effect.void,
            ),
          ),
    };
    return Object.freeze(searched);
  },
);
