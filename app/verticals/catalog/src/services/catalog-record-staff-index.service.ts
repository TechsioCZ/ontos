import type { OperationalScope, ReadServiceFactory } from '@app/core-runtime';
import type { CoreSearchStaffWriters } from '@app/core-runtime/search/foundation/contracts';
import { staffOwnerFirstBuildSweep, withStaffWriterOf } from '@app/core-runtime/search/foundation/staff-first-build';
import type { CoreSearchStaffWriter } from '@app/core-runtime/search/foundation/staff-writer';
import { Effect, Layer } from 'effect';

import {
  attributeDefinitionStaffRecords,
  brandStaffRecords,
  controlledAttributeValueStaffRecords,
  productTypeStaffRecords,
  productUnitStaffRecords,
} from '../persistence/catalog-record-staff-rows.ts';
import type { CatalogStaffRecordRow } from '../persistence/catalog-record-staff-rows.ts';
import {
  attributeDefinitionStaffIndexUnit,
  backfillAttributeDefinitionStaffIndexEntry,
  tombstoneAttributeDefinitionStaffIndexEntry,
  upsertAttributeDefinitionStaffIndexEntry,
} from '../search/attribute-definition.staff-index.ts';
import type { AttributeDefinitionStaffIndexEntry } from '../search/attribute-definition.staff-index.ts';
import {
  backfillBrandStaffIndexEntry,
  brandStaffIndexUnit,
  tombstoneBrandStaffIndexEntry,
  upsertBrandStaffIndexEntry,
} from '../search/brand.staff-index.ts';
import type { BrandStaffIndexEntry } from '../search/brand.staff-index.ts';
import {
  backfillControlledAttributeValueStaffIndexEntry,
  controlledAttributeValueStaffIndexUnit,
  tombstoneControlledAttributeValueStaffIndexEntry,
  upsertControlledAttributeValueStaffIndexEntry,
} from '../search/controlled-attribute-value.staff-index.ts';
import type { ControlledAttributeValueStaffIndexEntry } from '../search/controlled-attribute-value.staff-index.ts';
import {
  backfillProductTypeStaffIndexEntry,
  productTypeStaffIndexUnit,
  tombstoneProductTypeStaffIndexEntry,
  upsertProductTypeStaffIndexEntry,
} from '../search/product-type.staff-index.ts';
import type { ProductTypeStaffIndexEntry } from '../search/product-type.staff-index.ts';
import {
  backfillProductUnitStaffIndexEntry,
  productUnitStaffIndexUnit,
  tombstoneProductUnitStaffIndexEntry,
  upsertProductUnitStaffIndexEntry,
} from '../search/product-unit.staff-index.ts';
import type { ProductUnitStaffIndexEntry } from '../search/product-unit.staff-index.ts';

type ScopedTransaction = Parameters<ReadServiceFactory<Readonly<Record<string, never>>>>[0];

/*
 * The Catalog tenant records found through OntOS Search one record at a time: Brands (decided under the Brand read
 * `commerce.catalog.brand-current.read` in the selected company, although a Brand names none), Product Units,
 * Attribute Definitions, Controlled Attribute Values and Product Types (each decided under its own tenant detail read
 * `commerce.catalog.<record>.read`). An entry carries only the record id as its record key and no legal entity; it
 * shows what the record's read opens. The Actions that create or change a record write its entry in their own
 * transaction; a retired record leaves the corpus, as retired Products and Categories do.
 */

/** Every indexed fact is shown by the record's detail read to every caller it admits. */
const SHOWN = { display: true, match: true } as const;
const shown = (value: string) => ({ grants: SHOWN, value });

/** A retired record is not searched: its entry is removed, and the first build skips it. */
const RETIRED = 'RETIRED';
const isRetired = ({ record }: CatalogStaffRecordRow) => record.lifecycleState === RETIRED;

const base = ({ id, record }: CatalogStaffRecordRow) => ({
  listAccess: { recordKey: id },
  resourceId: id,
  title: record.name,
  version: String(record.revision),
});

export const brandStaffIndexEntry = (row: CatalogStaffRecordRow): BrandStaffIndexEntry => ({
  ...base(row),
  fields: {
    lifecycleState: row.record.lifecycleState === undefined ? undefined : shown(row.record.lifecycleState),
    name: shown(row.record.name),
  },
});

export const productUnitStaffIndexEntry = (row: CatalogStaffRecordRow): ProductUnitStaffIndexEntry => ({
  ...base(row),
  fields: {
    label: shown(row.record.name),
    unitCode: row.record.code === undefined ? [] : [shown(row.record.code)],
  },
});

export const attributeDefinitionStaffIndexEntry = (row: CatalogStaffRecordRow): AttributeDefinitionStaffIndexEntry => ({
  ...base(row),
  fields: {
    meaning: row.record.meaning === undefined ? undefined : shown(row.record.meaning),
    name: shown(row.record.name),
  },
});

/** A Controlled Attribute Value is indexed like an Attribute Definition: its name and meaning. */
export const controlledAttributeValueStaffIndexEntry: (
  row: CatalogStaffRecordRow,
) => ControlledAttributeValueStaffIndexEntry = attributeDefinitionStaffIndexEntry;

export const productTypeStaffIndexEntry = (row: CatalogStaffRecordRow): ProductTypeStaffIndexEntry => ({
  ...base(row),
  fields: { name: shown(row.record.name) },
});

/** How one record kind is read and written into the staff corpus. */
interface CatalogRecordStaffUnit<Failure extends { readonly _tag: string }> {
  readonly backfill: (
    row: CatalogStaffRecordRow,
    rebuildEpoch: string,
    scope: OperationalScope,
  ) => Effect.Effect<unknown, Failure, CoreSearchStaffWriter>;
  readonly source: typeof brandStaffRecords;
  readonly tombstone: (
    row: CatalogStaffRecordRow,
    scope: OperationalScope,
  ) => Effect.Effect<unknown, Failure, CoreSearchStaffWriter>;
  readonly unit:
    | typeof brandStaffIndexUnit
    | typeof productUnitStaffIndexUnit
    | typeof attributeDefinitionStaffIndexUnit
    | typeof controlledAttributeValueStaffIndexUnit
    | typeof productTypeStaffIndexUnit;
  readonly upsert: (
    row: CatalogStaffRecordRow,
    scope: OperationalScope,
  ) => Effect.Effect<unknown, Failure, CoreSearchStaffWriter>;
}

const version = ({ record }: CatalogStaffRecordRow) => String(record.revision);

export const brandStaffUnit = {
  backfill: (row: CatalogStaffRecordRow, epoch: string, scope: OperationalScope) =>
    backfillBrandStaffIndexEntry(brandStaffIndexEntry(row), epoch, scope),
  source: brandStaffRecords,
  tombstone: (row: CatalogStaffRecordRow, scope: OperationalScope) =>
    tombstoneBrandStaffIndexEntry(row.id, version(row), scope),
  unit: brandStaffIndexUnit,
  upsert: (row: CatalogStaffRecordRow, scope: OperationalScope) =>
    upsertBrandStaffIndexEntry(brandStaffIndexEntry(row), scope),
} satisfies CatalogRecordStaffUnit<{ readonly _tag: string }>;

export const productUnitStaffUnit = {
  backfill: (row: CatalogStaffRecordRow, epoch: string, scope: OperationalScope) =>
    backfillProductUnitStaffIndexEntry(productUnitStaffIndexEntry(row), epoch, scope),
  source: productUnitStaffRecords,
  tombstone: (row: CatalogStaffRecordRow, scope: OperationalScope) =>
    tombstoneProductUnitStaffIndexEntry(row.id, version(row), scope),
  unit: productUnitStaffIndexUnit,
  upsert: (row: CatalogStaffRecordRow, scope: OperationalScope) =>
    upsertProductUnitStaffIndexEntry(productUnitStaffIndexEntry(row), scope),
} satisfies CatalogRecordStaffUnit<{ readonly _tag: string }>;

export const attributeDefinitionStaffUnit = {
  backfill: (row: CatalogStaffRecordRow, epoch: string, scope: OperationalScope) =>
    backfillAttributeDefinitionStaffIndexEntry(attributeDefinitionStaffIndexEntry(row), epoch, scope),
  source: attributeDefinitionStaffRecords,
  tombstone: (row: CatalogStaffRecordRow, scope: OperationalScope) =>
    tombstoneAttributeDefinitionStaffIndexEntry(row.id, version(row), scope),
  unit: attributeDefinitionStaffIndexUnit,
  upsert: (row: CatalogStaffRecordRow, scope: OperationalScope) =>
    upsertAttributeDefinitionStaffIndexEntry(attributeDefinitionStaffIndexEntry(row), scope),
} satisfies CatalogRecordStaffUnit<{ readonly _tag: string }>;

export const controlledAttributeValueStaffUnit = {
  backfill: (row: CatalogStaffRecordRow, epoch: string, scope: OperationalScope) =>
    backfillControlledAttributeValueStaffIndexEntry(controlledAttributeValueStaffIndexEntry(row), epoch, scope),
  source: controlledAttributeValueStaffRecords,
  tombstone: (row: CatalogStaffRecordRow, scope: OperationalScope) =>
    tombstoneControlledAttributeValueStaffIndexEntry(row.id, version(row), scope),
  unit: controlledAttributeValueStaffIndexUnit,
  upsert: (row: CatalogStaffRecordRow, scope: OperationalScope) =>
    upsertControlledAttributeValueStaffIndexEntry(controlledAttributeValueStaffIndexEntry(row), scope),
} satisfies CatalogRecordStaffUnit<{ readonly _tag: string }>;

export const productTypeStaffUnit = {
  backfill: (row: CatalogStaffRecordRow, epoch: string, scope: OperationalScope) =>
    backfillProductTypeStaffIndexEntry(productTypeStaffIndexEntry(row), epoch, scope),
  source: productTypeStaffRecords,
  tombstone: (row: CatalogStaffRecordRow, scope: OperationalScope) =>
    tombstoneProductTypeStaffIndexEntry(row.id, version(row), scope),
  unit: productTypeStaffIndexUnit,
  upsert: (row: CatalogStaffRecordRow, scope: OperationalScope) =>
    upsertProductTypeStaffIndexEntry(productTypeStaffIndexEntry(row), scope),
} satisfies CatalogRecordStaffUnit<{ readonly _tag: string }>;

/**
 * Writes the staff entry of a record from the facts the business transaction `transaction` just stored: an upsert, or
 * a tombstone of a retired record. A refused write fails the change with the owner's `unavailable` failure, so the
 * record and its entry commit or roll back together.
 */
export const writeCatalogRecordStaffEntry = <UnitFailure extends { readonly _tag: string }, Failure>(
  staffUnit: CatalogRecordStaffUnit<UnitFailure>,
  transaction: ScopedTransaction,
  scope: OperationalScope,
  row: CatalogStaffRecordRow,
  unavailable: (cause: { readonly _tag: string }) => Failure,
): Effect.Effect<void, Failure, CoreSearchStaffWriters> =>
  withStaffWriterOf(transaction, isRetired(row) ? staffUnit.tombstone(row, scope) : staffUnit.upsert(row, scope)).pipe(
    Effect.tapError((refusal: { readonly _tag: string }) =>
      Effect.logWarning('A Catalog staff search write failed').pipe(
        Effect.annotateLogs({ staffSearchFailure: refusal._tag }),
      ),
    ),
    Effect.mapError(unavailable),
    Effect.asVoid,
  );

/** Records backfilled per short Tenant transaction of a first build. */
const PAGE_SIZE = 200;

const firstBuild = <UnitFailure extends { readonly _tag: string }>(
  staffUnit: CatalogRecordStaffUnit<UnitFailure>,
  principalId: string,
) =>
  staffOwnerFirstBuildSweep({
    backfill: (row: CatalogStaffRecordRow, rebuildEpoch, scope) =>
      isRetired(row) ? Effect.void : staffUnit.backfill(row, rebuildEpoch, scope),
    pageSize: PAGE_SIZE,
    principalId,
    readPage: (transaction, afterId, limit) =>
      staffUnit.source.page(transaction, transaction.scope.tenantId, afterId, limit),
    resourceId: (row) => row.id,
    unit: staffUnit.unit,
  });

/** The first builds of the Brand, Product Unit, Attribute Definition, Controlled Attribute Value and Product Type units. */
export const CatalogRecordStaffFirstBuildLive = Layer.mergeAll(
  firstBuild(brandStaffUnit, '7c000000-0000-4000-8000-00000000c005'),
  firstBuild(productUnitStaffUnit, '7c000000-0000-4000-8000-00000000c006'),
  firstBuild(attributeDefinitionStaffUnit, '7c000000-0000-4000-8000-00000000c007'),
  firstBuild(controlledAttributeValueStaffUnit, '7c000000-0000-4000-8000-00000000c008'),
  firstBuild(productTypeStaffUnit, '7c000000-0000-4000-8000-00000000c009'),
);
