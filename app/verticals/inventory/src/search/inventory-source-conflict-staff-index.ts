import type { OperationalScope, ReadServiceFactory } from '@app/core-runtime';
import { CoreSearchStaffWriters } from '@app/core-runtime/search/foundation/contracts';
import type { CoreSearchStaffEntryWriteInput } from '@app/core-runtime/search/foundation/contracts';
import { CoreSearchStaffWriter } from '@app/core-runtime/search/foundation/staff-writer';
import type { CoreSearchStaffWriterService } from '@app/core-runtime/search/foundation/staff-writer';
import {
  compareCoreSearchText,
  CoreSearchStructuredDocumentSchema,
  isCoreSearchPostgresText,
} from '@app/core-runtime/search/structured/contracts';
import { Context, Effect, Schema } from 'effect';

import {
  CorrelationConflictEvidenceSchema,
  ExternalCorrelationConflictScopeSchema,
  InventorySourceConflictUnavailable,
  OpenBackendConfigurationInventorySourceConflictSchema,
} from '../../shared/domain/inventory-source-conflict.ts';
import type {
  InventorySourceConflict,
  InventorySourceConflictOpen,
} from '../../shared/domain/inventory-source-conflict.ts';
import { InventorySourceAssertionProposalSchema } from '../../shared/domain/inventory-source-assertion.ts';
import {
  inventorySourceConflictPersistenceForScope,
  inventorySourceConflictStaffSourceForScope,
} from '../persistence/inventory-source-conflict-repository.ts';
import type { InventorySourceConflictStaffSource } from '../persistence/inventory-source-conflict-repository.ts';
import type { InventorySourceConflictPersistence } from '../services/inventory-source-conflict.service.ts';

type ScopedTransaction = Parameters<ReadServiceFactory<Readonly<Record<string, never>>>>[0];

/*
 * The Inventory Source Conflict unit of the OntOS Search staff corpus (F-3, F-8). A conflict is a
 * record of the Tenant as a whole: it names no legal entity, its governed staff read
 * (`inventory-source-conflict-detail`, access `commerce.inventory.source-conflict.read`) is
 * `legalEntityScope: 'forbidden'` with no row selector and no field read gate. Its complete staff
 * visibility is therefore the tenant-wide LIST decision of that read and the record key: the unit
 * is tenant-scoped (`forbidden`) and every entry is written without a legal entity, with every
 * value shown and matched for each caller who may read the conflict.
 *
 * The entry is derived from the conflict's current revision: the conflict type (title text), its
 * status (secondary text) and, as exact identifiers, the external key values, the backend ids and
 * the Customer Configuration it concerns. Its version is the conflict revision (1 open, 2 resolved),
 * so the open and the resolved conflict are two versions of one entry and a replay of either is
 * the same content. A conflict is never deleted and never changes its visibility: resolving it
 * replaces the open entry in the commit of the resolution, and it stays findable as resolved.
 *
 * Every conflict revision is appended through `InventorySourceConflictPersistence`; the staff
 * persistence below writes the entry right after each append, on the writer of the same business
 * transaction, so the conflict and its entry commit or roll back together.
 */

/** The staff search unit `commerce.inventory.inventory-source-conflict`; only `commerce.inventory` writes it. */
export const inventorySourceConflictStaffIndexUnit = {
  moduleId: 'commerce.inventory',
  resourceType: 'commerce.inventory.inventory-source-conflict',
  writerModuleKey: 'commerce.inventory',
} as const;

/** Conflicts one rebuild page reads and backfills in one short Tenant transaction. */
export const INVENTORY_SOURCE_CONFLICT_STAFF_INDEX_PAGE_SIZE = 200;

/** The neutral staff profile roles: title text A, secondary text B. */
const TITLE_ROLE = 'title';
const SECONDARY_ROLE = 'secondary';
/** Fact keys of the indexed values, as the manifest registration names them. */
const CONFLICT_TYPE_FACT = 'conflict-type';
const STATUS_FACT = 'status';
const BACKEND_ID_KIND = 'backend-id';
const CUSTOMER_CONFIGURATION_KIND = 'customer-configuration-id';
const EXTERNAL_VALUE_KIND = 'external-value';
/** Every value of a conflict is shown and matched for every caller who may read the conflict. */
const SHOWN = { display: true, match: true } as const;
/** Core's bound of a hit title in UTF-16 code units. */
const HIT_TITLE_UNITS = 300;
const LAST_SINGLE_UNIT_CODE_POINT = 0xff_ff;

type StaffUpsert = Extract<CoreSearchStaffEntryWriteInput, { readonly kind: 'upsert' }>;
type StaffCodes = StaffUpsert['structured']['codes'];

/** Whether Core can hold a value as an exact code: 1 to 240 representable characters. */
const isCodeValue = Schema.is(CoreSearchStructuredDocumentSchema.fields.codes.value.fields.value);
const isCorrelationEvidence = Schema.is(CorrelationConflictEvidenceSchema);
const isProposalEvidence = Schema.is(Schema.Array(InventorySourceAssertionProposalSchema));
const isBackendEvidence = Schema.is(OpenBackendConfigurationInventorySourceConflictSchema.fields.evidence);
const isCorrelationScope = Schema.is(ExternalCorrelationConflictScopeSchema);

const unavailable = (reason: string, cause?: unknown): InventorySourceConflictUnavailable => {
  const failure = new InventorySourceConflictUnavailable({
    code: 'inventory_source_conflict_unavailable',
    reason,
    retryable: true,
  });
  if (cause !== undefined) {
    Object.defineProperty(failure, 'cause', { configurable: true, value: cause });
  }
  return failure;
};

/** The source evidence of a conflict: its open evidence, or the original evidence of a resolved one. */
const sourceEvidence = (conflict: InventorySourceConflict): InventorySourceConflictOpen['evidence'] =>
  conflict.status === 'OPEN' ? conflict.evidence : conflict.originalEvidence;

/** The external key values a conflict concerns, in its own order. */
const externalValuesOf = (conflict: InventorySourceConflict): readonly string[] => {
  const evidence = sourceEvidence(conflict);
  const scoped = isCorrelationScope(conflict.scope) ? [conflict.scope.ambiguousExternalKey.externalValue] : [];
  if (isCorrelationEvidence(evidence)) {
    return [
      ...scoped,
      evidence.proposal.itemExternalKey.externalValue,
      evidence.proposal.locationExternalKey.externalValue,
    ];
  }
  if (isProposalEvidence(evidence)) {
    return [
      ...scoped,
      ...evidence.flatMap(({ itemExternalKey, locationExternalKey }) => [
        itemExternalKey.externalValue,
        locationExternalKey.externalValue,
      ]),
    ];
  }
  return scoped;
};

/** The backend ids a conflict concerns: the authority backend and, for a backend conflict, both selections. */
const backendIdsOf = (conflict: InventorySourceConflict): readonly string[] => {
  const evidence = sourceEvidence(conflict);
  return [
    conflict.authorityConfiguration.selection.backendId,
    ...(isBackendEvidence(evidence)
      ? [evidence.attemptedSelection.backendId, evidence.selectedConfiguration.selection.backendId]
      : []),
  ];
};

/** Distinct values in their first order. */
const distinct = (values: readonly string[]): readonly string[] => [...new Set(values)];

/**
 * Exact codes of one kind targeting the conflict: distinct, in ordinal text order. A value Core
 * cannot hold as an exact code is not indexed; the other values and the owner's facts are
 * unaffected.
 */
const codesOf = (kind: string, values: readonly string[], target: string, revision: string): StaffCodes =>
  distinct(values)
    .filter(isCodeValue)
    .toSorted(compareCoreSearchText)
    .map((value) => ({ kind, source: { fact: kind, grants: SHOWN, revision }, state: 'current', target, value }));

/** The title text of a conflict type: its words in lower case (`BACKEND_CONFIGURATION` is `backend configuration`). */
const conflictTypeText = (conflict: InventorySourceConflict): string =>
  conflict.conflictType.toLowerCase().replaceAll('_', ' ');

/**
 * The hit title: the conflict type and what it concerns (its external key values, or the backends
 * of a backend conflict), cut to Core's bound without ending inside a surrogate pair.
 */
export const inventorySourceConflictStaffTitle = (conflict: InventorySourceConflict): string => {
  const subjects = distinct(externalValuesOf(conflict)).filter(isCoreSearchPostgresText);
  const concerned = subjects.length > 0 ? subjects : distinct(backendIdsOf(conflict)).filter(isCoreSearchPostgresText);
  const title = [conflictTypeText(conflict), ...concerned].join(' ');
  if (title.length <= HIT_TITLE_UNITS) {
    return title;
  }
  const straddling = (title.codePointAt(HIT_TITLE_UNITS - 1) ?? 0) > LAST_SINGLE_UNIT_CODE_POINT;
  return title.slice(0, straddling ? HIT_TITLE_UNITS - 1 : HIT_TITLE_UNITS);
};

/**
 * The staff entry of one conflict revision, without a legal entity: the unit is tenant-scoped. A
 * `rebuildEpoch` writes it into that rebuild epoch only (a backfill).
 */
export const inventorySourceConflictStaffEntry = (
  conflict: InventorySourceConflict,
  rebuildEpoch?: string,
): StaffUpsert => {
  const { resourceId } = conflict.conflictRef;
  const version = String(conflict.revision);
  const text = (role: string, fact: string, value: string) => ({
    role,
    source: { fact, grants: SHOWN, revision: version },
    text: value,
  });
  const entry: StaffUpsert = {
    columns: { listAccess: { recordKey: resourceId, teamIds: [] }, unit: inventorySourceConflictStaffIndexUnit },
    kind: 'upsert',
    resourceId,
    structured: {
      codes: [
        ...codesOf(BACKEND_ID_KIND, backendIdsOf(conflict), resourceId, version),
        ...codesOf(CUSTOMER_CONFIGURATION_KIND, [conflict.scope.customerConfigurationId], resourceId, version),
        ...codesOf(EXTERNAL_VALUE_KIND, externalValuesOf(conflict), resourceId, version),
      ],
      facets: [],
      fields: [
        text(TITLE_ROLE, CONFLICT_TYPE_FACT, conflictTypeText(conflict)),
        text(SECONDARY_ROLE, STATUS_FACT, conflict.status.toLowerCase()),
      ],
      members: [],
      metrics: [],
    },
    title: inventorySourceConflictStaffTitle(conflict),
    version,
  };
  return rebuildEpoch === undefined ? entry : { ...entry, rebuildEpoch };
};

/** A staff write that failed fails the owner's change, so the conflict and its entry never diverge. */
const staffWriteUnavailable = (failure: { readonly _tag: string }): InventorySourceConflictUnavailable =>
  unavailable(`The Inventory Source Conflict staff search entry was not written (${failure._tag})`, failure);

/** Writes one conflict revision's entry on the writer of the business transaction. */
const writeEntry = (
  writer: Effect.Effect<CoreSearchStaffWriterService, { readonly _tag: string }>,
  conflict: InventorySourceConflict,
  scope: OperationalScope,
) =>
  writer.pipe(
    Effect.flatMap((service) => service.write(inventorySourceConflictStaffEntry(conflict), scope)),
    Effect.mapError(staffWriteUnavailable),
    Effect.asVoid,
  );

/**
 * The conflict persistence of one business transaction whose every appended revision also writes
 * the conflict's staff entry through the writer of that transaction: a registered conflict (or the
 * exact replay of one) upserts its open entry, a resolution its resolved entry. A refused append
 * writes nothing.
 */
export const indexInventorySourceConflictWrites = (
  persistence: InventorySourceConflictPersistence,
  writer: Effect.Effect<CoreSearchStaffWriterService, { readonly _tag: string }>,
  scope: OperationalScope,
): InventorySourceConflictPersistence => ({
  ...persistence,
  appendOpen: (conflict) => Effect.tap(persistence.appendOpen(conflict), (stored) => writeEntry(writer, stored, scope)),
  appendResolution: (expected, resolved) =>
    Effect.tap(persistence.appendResolution(expected, resolved), (stored) => writeEntry(writer, stored, scope)),
});

/**
 * The conflict persistence of a business transaction that may append conflict revisions: the
 * owner persistence of the transaction with the staff writer Core composes for the same
 * transaction (`CoreSearchStaffWriters`).
 */
export const inventorySourceConflictWritePersistenceForScope = (
  transaction: ScopedTransaction,
  scope: OperationalScope,
): Effect.Effect<InventorySourceConflictPersistence, never, CoreSearchStaffWriters> =>
  CoreSearchStaffWriters.pipe(
    Effect.map((writers) =>
      indexInventorySourceConflictWrites(
        inventorySourceConflictPersistenceForScope(transaction, scope),
        writers.forTransaction(transaction),
        scope,
      ),
    ),
  );

/**
 * Runs `work` in an open owner transaction with the conflict staff source of that transaction and
 * the Core staff writer bound to it (`CoreSearchStaffWriter`).
 */
export const inInventorySourceConflictStaffTransaction = Effect.fn('InventorySourceConflictStaffIndex.inTransaction')(
  function* inInventorySourceConflictStaffTransaction<Value, Failure>(
    transaction: ScopedTransaction,
    scope: OperationalScope,
    work: (source: InventorySourceConflictStaffSource) => Effect.Effect<Value, Failure, CoreSearchStaffWriter>,
  ) {
    const writers = yield* CoreSearchStaffWriters;
    const writer = yield* writers.forTransaction(transaction).pipe(Effect.mapError(staffWriteUnavailable));
    return yield* work(inventorySourceConflictStaffSourceForScope(transaction, scope)).pipe(
      Effect.provideContext(Context.make(CoreSearchStaffWriter, writer)),
    );
  },
);

/**
 * Opens one short owner transaction in `scope`, runs `work` with the conflict staff source of that
 * transaction and the Core staff writer bound to it, and commits only when `work` succeeds.
 */
export type InventorySourceConflictStaffTransact<OpenError> = <Value, Failure>(
  scope: OperationalScope,
  work: (source: InventorySourceConflictStaffSource) => Effect.Effect<Value, Failure, CoreSearchStaffWriter>,
) => Effect.Effect<Value, Failure | OpenError>;

/** What the host mounting the rebuild supplies: the tenant-wide scope and its transaction opener. */
export interface InventorySourceConflictStaffIndexRebuildInput<OpenError> {
  readonly pageSize?: number | undefined;
  /** The tenant-wide scope of the rebuild and of every page. */
  readonly scope: OperationalScope;
  readonly transact: InventorySourceConflictStaffTransact<OpenError>;
}

/** Opens a rebuild of the unit on the writer of the transaction. */
const beginRebuild = Effect.fn('InventorySourceConflictStaffIndex.beginRebuild')(function* beginRebuild(
  scope: OperationalScope,
) {
  const writer = yield* CoreSearchStaffWriter;
  return yield* writer
    .changeEpoch({ kind: 'begin', unit: inventorySourceConflictStaffIndexUnit }, scope)
    .pipe(Effect.mapError(staffWriteUnavailable));
});

/** Serves the rebuilt epoch by compare-and-set on the serving and the rebuilt epoch. */
const flipRebuild = Effect.fn('InventorySourceConflictStaffIndex.flipRebuild')(function* flipRebuild(
  expectedEpoch: string,
  nextEpoch: string,
  scope: OperationalScope,
) {
  const writer = yield* CoreSearchStaffWriter;
  return yield* writer
    .changeEpoch({ expectedEpoch, kind: 'flip', nextEpoch, unit: inventorySourceConflictStaffIndexUnit }, scope)
    .pipe(Effect.mapError(staffWriteUnavailable));
});

/** Backfills the current revision of each conflict into the rebuild epoch, one at a time. */
const backfillConflicts = Effect.fn('InventorySourceConflictStaffIndex.backfill')(function* backfillConflicts(
  conflicts: readonly InventorySourceConflict[],
  rebuildEpoch: string,
  scope: OperationalScope,
) {
  const writer = yield* CoreSearchStaffWriter;
  yield* Effect.forEach(
    conflicts,
    (conflict) =>
      writer
        .write(inventorySourceConflictStaffEntry(conflict, rebuildEpoch), scope)
        .pipe(Effect.mapError(staffWriteUnavailable)),
    { concurrency: 1, discard: true },
  );
});

/** The conflict id the next page continues after, or undefined after a short page. */
const nextAfter = (conflicts: readonly InventorySourceConflict[], pageSize: number): string | undefined =>
  conflicts.length < pageSize ? undefined : conflicts.at(-1)?.conflictRef.resourceId;

/**
 * Rebuilds the conflict unit into a new unit epoch. It commits `begin` in its own tenant-wide
 * transaction first, then reads the Tenant's conflicts page by page in conflict id order, each
 * page in its own short transaction that backfills the current revision of every conflict into
 * the building epoch, and finally serves that epoch by compare-and-set on the serving one in a
 * transaction of its own. A conflict appended or resolved after `begin` reaches the building epoch
 * as a live write, and Core never lets an older backfill replace it. A failed page or a lost
 * compare-and-set fails the rebuild before the flip: the serving epoch stays served.
 */
export const rebuildInventorySourceConflictStaffIndex = Effect.fn('InventorySourceConflictStaffIndex.rebuild')(
  function* rebuildInventorySourceConflictStaffIndex<OpenError>(
    input: InventorySourceConflictStaffIndexRebuildInput<OpenError>,
  ) {
    const { scope, transact } = input;
    const pageSize = input.pageSize ?? INVENTORY_SOURCE_CONFLICT_STAFF_INDEX_PAGE_SIZE;
    if (scope.legalEntityId !== undefined) {
      return yield* unavailable('The Inventory Source Conflict staff search rebuild needs a tenant-wide scope');
    }
    if (!Number.isInteger(pageSize) || pageSize < 1) {
      return yield* unavailable('The Inventory Source Conflict staff search rebuild needs a positive page size');
    }
    const { buildingEpoch, servingEpoch } = yield* transact(scope, () => beginRebuild(scope));
    if (buildingEpoch === undefined) {
      return yield* unavailable('The Inventory Source Conflict staff search rebuild did not open an epoch');
    }
    /** Backfills one page; answers the conflict id to continue after. */
    const backfillPage = (after?: string) =>
      transact(scope, (source) =>
        source.page(after, pageSize).pipe(
          Effect.tap((conflicts) => backfillConflicts(conflicts, buildingEpoch, scope)),
          Effect.map((conflicts) => nextAfter(conflicts, pageSize)),
        ),
      );
    const backfillFrom = (after?: string): Effect.Effect<void, Effect.Error<ReturnType<typeof backfillPage>>> =>
      backfillPage(after).pipe(Effect.flatMap((next) => (next === undefined ? Effect.void : backfillFrom(next))));
    yield* backfillFrom();
    return yield* transact(scope, () => flipRebuild(servingEpoch, buildingEpoch, scope));
  },
);
