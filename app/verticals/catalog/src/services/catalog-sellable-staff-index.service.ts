import type { OperationalScope, ReadServiceFactory } from '@app/core-runtime';
import type { CoreSearchStaffWriters } from '@app/core-runtime/search/foundation/contracts';
import { staffOwnerFirstBuildSweep, withStaffWriterOf } from '@app/core-runtime/search/foundation/staff-first-build';
import { Effect, Layer, Option } from 'effect';

import {
  packageDefinitionStaffRecords,
  raiseSellableStaffEntryRevisions,
  variantStaffRecords,
} from '../persistence/catalog-sellable-staff-rows.ts';
import type { CatalogSellableStaffRow } from '../persistence/catalog-sellable-staff-rows.ts';
import {
  backfillPackageDefinitionStaffIndexEntry,
  packageDefinitionStaffIndexUnit,
  tombstonePackageDefinitionStaffIndexEntry,
  upsertPackageDefinitionStaffIndexEntry,
} from '../search/package-definition.staff-index.ts';
import type { PackageDefinitionStaffIndexEntry } from '../search/package-definition.staff-index.ts';
import {
  backfillVariantStaffIndexEntry,
  tombstoneVariantStaffIndexEntry,
  upsertVariantStaffIndexEntry,
  variantStaffIndexUnit,
} from '../search/variant.staff-index.ts';
import type { VariantStaffIndexEntry } from '../search/variant.staff-index.ts';

type ScopedTransaction = Parameters<ReadServiceFactory<Readonly<Record<string, never>>>>[0];

/*
 * The sellable Catalog records of the OntOS Search staff corpus: Variants (`commerce.catalog.variant`) and Package
 * Definitions (`commerce.catalog.package-definition`), each decided under its own tenant detail read
 * (`commerce.catalog.variant.read`, `commerce.catalog.package-definition.read`). An entry carries only the record id as
 * its record key and no legal entity, and shows what the read opens.
 *
 * A Variant is found by its current localized names (title text, one occurrence per locale) and by the codes that
 * currently name exactly it: its CURRENT SKU and CONFIRMED GTINs, as text (so a typed prefix finds them) and as exact
 * codes. A Package Definition is found by its own SKU and GTINs, its content amount as body text. A record with no name
 * and no code has nothing to be found by, and a retired one leaves the corpus.
 *
 * Writes, each in the transaction of its business change: retiring and reactivating a Variant, setting and removing
 * its localized facts, every SKU and GTIN change (for the record the code named before and the one it names after),
 * and creating, revising, activating, promoting and retiring a Package Definition. Creating a Product or a Variant,
 * correcting a Variant, confirming its combination and governing axes or package options change none of these facts.
 * Every write raises the record's `staff_entry_revision` under its row lock, so the version grows with every change.
 */

/** Every indexed fact is shown by the record's detail read to every caller it admits. */
const SHOWN = { display: true, match: true } as const;
const shown = (value: string) => ({ grants: SHOWN, value });

/** The preferred locale of a Variant's hit title, else its first localized name in locale order. */
const TITLE_LOCALE = 'cs';
const SKU = 'sku';
const GTIN = 'gtin';
const RETIRED = 'RETIRED';

const codeTexts = ({ record }: CatalogSellableStaffRow) => [
  ...record.skus.map((value) => ({ grants: SHOWN, locus: SKU, value })),
  ...record.gtins.map((value) => ({ grants: SHOWN, locus: GTIN, value })),
];

/** The staff entry of one Variant, absent while it is retired or has neither a name nor a code. */
export const variantStaffIndexEntry = (row: CatalogSellableStaffRow): Option.Option<VariantStaffIndexEntry> => {
  const { gtins, lifecycleState, names, revision, skus } = row.record;
  const title = names.find(({ locale }) => locale === TITLE_LOCALE)?.name ?? names[0]?.name ?? skus[0] ?? gtins[0];
  if (title === undefined || lifecycleState === RETIRED) {
    return Option.none();
  }
  return Option.some({
    fields: {
      code: codeTexts(row),
      gtin: gtins.map(shown),
      name: names.map(({ locale, name }) => ({ grants: SHOWN, locus: locale, value: name })),
      sku: skus.map(shown),
    },
    listAccess: { recordKey: row.id },
    resourceId: row.id,
    title,
    version: revision,
  });
};

/** The staff entry of one Package Definition, absent while it is retired or no code names it. */
export const packageDefinitionStaffIndexEntry = (
  row: CatalogSellableStaffRow,
): Option.Option<PackageDefinitionStaffIndexEntry> => {
  const { content, gtins, lifecycleState, revision, skus } = row.record;
  const title = skus[0] ?? gtins[0];
  if (title === undefined || lifecycleState === RETIRED) {
    return Option.none();
  }
  return Option.some({
    fields: {
      code: codeTexts(row),
      content: content === undefined ? undefined : shown(content.amount),
      gtin: gtins.map(shown),
      sku: skus.map(shown),
    },
    listAccess: { recordKey: row.id },
    resourceId: row.id,
    title,
    version: revision,
  });
};

const writeVariant = (scope: OperationalScope) => (row: CatalogSellableStaffRow) =>
  Option.match(variantStaffIndexEntry(row), {
    onNone: () => tombstoneVariantStaffIndexEntry(row.id, row.record.revision, scope),
    onSome: (entry) => upsertVariantStaffIndexEntry(entry, scope),
  });

const writePackageDefinition = (scope: OperationalScope) => (row: CatalogSellableStaffRow) =>
  Option.match(packageDefinitionStaffIndexEntry(row), {
    onNone: () => tombstonePackageDefinitionStaffIndexEntry(row.id, row.record.revision, scope),
    onSome: (entry) => upsertPackageDefinitionStaffIndexEntry(entry, scope),
  });

/** The Variants and Package Definitions one business change touched. */
export interface CatalogSellableStaffTargets {
  readonly packageDefinitionIds?: readonly (string | null | undefined)[];
  readonly variantIds?: readonly (string | null | undefined)[];
}

const distinct = (ids: readonly (string | null | undefined)[] | undefined): readonly string[] => [
  ...new Set((ids ?? []).flatMap((id) => (id === null || id === undefined ? [] : [id]))),
];

/**
 * Writes the staff entries of the Variants and Package Definitions `targets` from the facts the business transaction
 * `transaction` just stored: each record's staff entry revision is raised first, then its entry is upserted, or
 * tombstoned when it is retired or has nothing to be found by. A refused write fails the change with the owner's
 * `unavailable` failure, so the records and their entries commit or roll back together.
 */
export const writeSellableStaffEntries = <Failure>(
  transaction: ScopedTransaction,
  scope: OperationalScope,
  targets: CatalogSellableStaffTargets,
  unavailable: (cause: { readonly _tag: string }) => Failure,
): Effect.Effect<void, Failure, CoreSearchStaffWriters> => {
  const variantIds = distinct(targets.variantIds);
  const packageDefinitionIds = distinct(targets.packageDefinitionIds);
  if (variantIds.length === 0 && packageDefinitionIds.length === 0) {
    return Effect.void;
  }
  const { tenantId } = scope;
  return Effect.gen(function* writeEntries() {
    yield* raiseSellableStaffEntryRevisions(transaction, tenantId, { packageDefinitionIds, variantIds });
    const variants = yield* Effect.forEach(variantIds, (id) => variantStaffRecords.byId(transaction, tenantId, id), {
      concurrency: 1,
    });
    const definitions = yield* Effect.forEach(
      packageDefinitionIds,
      (id) => packageDefinitionStaffRecords.byId(transaction, tenantId, id),
      { concurrency: 1 },
    );
    yield* withStaffWriterOf(
      transaction,
      Effect.all(
        [
          Effect.forEach(variants.flat(), writeVariant(scope), { concurrency: 1, discard: true }),
          Effect.forEach(definitions.flat(), writePackageDefinition(scope), { concurrency: 1, discard: true }),
        ],
        { concurrency: 1, discard: true },
      ),
    );
  }).pipe(
    Effect.tapError((refusal: { readonly _tag: string }) =>
      Effect.logWarning('A Catalog staff search write failed').pipe(
        Effect.annotateLogs({ staffSearchFailure: refusal._tag }),
      ),
    ),
    Effect.mapError(unavailable),
  );
};

/** Records backfilled per short Tenant transaction of a first build: a page and the codes of its records. */
const PAGE_SIZE = 200;

/** The first builds of the Variant and Package Definition units in every Tenant Core provisioned them in. */
export const CatalogSellableStaffFirstBuildLive = Layer.mergeAll(
  staffOwnerFirstBuildSweep({
    backfill: (row: CatalogSellableStaffRow, rebuildEpoch, scope) =>
      Option.match(variantStaffIndexEntry(row), {
        onNone: () => Effect.void,
        onSome: (entry) => backfillVariantStaffIndexEntry(entry, rebuildEpoch, scope),
      }),
    pageSize: PAGE_SIZE,
    principalId: '7c000000-0000-4000-8000-00000000c010',
    readPage: (transaction, afterId, limit) =>
      variantStaffRecords.page(transaction, transaction.scope.tenantId, afterId, limit),
    resourceId: (row) => row.id,
    unit: variantStaffIndexUnit,
  }),
  staffOwnerFirstBuildSweep({
    backfill: (row: CatalogSellableStaffRow, rebuildEpoch, scope) =>
      Option.match(packageDefinitionStaffIndexEntry(row), {
        onNone: () => Effect.void,
        onSome: (entry) => backfillPackageDefinitionStaffIndexEntry(entry, rebuildEpoch, scope),
      }),
    pageSize: PAGE_SIZE,
    principalId: '7c000000-0000-4000-8000-00000000c011',
    readPage: (transaction, afterId, limit) =>
      packageDefinitionStaffRecords.page(transaction, transaction.scope.tenantId, afterId, limit),
    resourceId: (row) => row.id,
    unit: packageDefinitionStaffIndexUnit,
  }),
);

/** One record a commercial code names: a Package Definition when it has one, else its Variant. */
interface CodeHolder {
  readonly packageDefinitionId: string | null;
  readonly variantId: string;
}

/**
 * The records whose entries a commercial code change touches: the holder the code named before and the one it names
 * after (a moved code changes both).
 */
export const codeHolderTargets = (holders: readonly (CodeHolder | undefined)[]): CatalogSellableStaffTargets => ({
  packageDefinitionIds: holders.map((holder) => holder?.packageDefinitionId),
  variantIds: holders.map((holder) =>
    holder === undefined || holder.packageDefinitionId !== null ? undefined : holder.variantId,
  ),
});
