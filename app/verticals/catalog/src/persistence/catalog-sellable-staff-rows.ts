import type { ReadServiceFactory } from '@app/core-runtime';
import { and, asc, eq, gt, inArray, isNull, sql } from 'drizzle-orm';
import type { Column, SQL } from 'drizzle-orm';
import { Effect } from 'effect';

import type { CatalogSellableStaffRecord } from '../../shared/domain/catalog-sellable-staff-record.ts';
import {
  commercialGtinAssignments,
  commercialSkuReservations,
  packageContentRevisions,
  packageDefinitions,
  productVariants,
  sellableStaffEntryRevisions,
  variantLocalizedFacts,
} from '../database/schema.ts';

type ScopedTransaction = Parameters<ReadServiceFactory<Readonly<Record<string, never>>>>[0];

/*
 * The sellable Catalog records found through OntOS Search: Variants and Package Definitions. One set of statements
 * serves both the governed staff detail read of a record and its staff search entry, so an entry shows exactly what the
 * read opens. A Variant shows its current localized names, a Package Definition its current content; each shows the
 * commercial codes that currently name exactly it: its CURRENT SKU and its CONFIRMED GTINs (a code of a Package
 * Definition names that Package Definition, never its Variant). Every statement is bounded by the records asked for:
 * one record of a write, or one first-build page.
 *
 * The revision of a record's staff entry is its row in `sellable_staff_entry_revisions`, raised by one under that row's
 * lock by every write of the entry, so it grows with every change of any fact the entry is built from, including a
 * code that moves to another record, which leaves both records with a new revision.
 */

/** One Variant or Package Definition with its id. */
export interface CatalogSellableStaffRow {
  readonly id: string;
  readonly record: CatalogSellableStaffRecord;
}

const CURRENT = 'CURRENT';
const VARIANT = 'VARIANT';
const PACKAGE_DEFINITION = 'PACKAGE_DEFINITION';

/** The staff entry revision of the record `id` of kind `kind`: 1 until its first staff write. */
const staffEntryRevisionOf = (kind: typeof VARIANT | typeof PACKAGE_DEFINITION, id: Column) =>
  and(eq(sellableStaffEntryRevisions.resourceKind, kind), eq(sellableStaffEntryRevisions.resourceId, id));
const ENTRY_REVISION = sql<string>`coalesce(${sellableStaffEntryRevisions.revision}, 1)::text`;
const CONFIRMED = 'CONFIRMED';
const SET = 'SET';

/** Codes grouped by the record they name, each group in ordinal text order. */
const groupCodes = (rows: readonly { readonly code: string; readonly id: string | null }[]) => {
  const groups = new Map<string, string[]>();
  for (const { code, id } of rows) {
    if (id !== null) {
      groups.set(id, [...(groups.get(id) ?? []), code]);
    }
  }
  return new Map([...groups].map(([id, codes]) => [id, codes.toSorted()]));
};

/** The CURRENT SKUs of the Variants `ids` that name no Package Definition. */
const variantSkus = (transaction: ScopedTransaction, tenantId: string, ids: readonly string[]) =>
  transaction
    .select({ code: commercialSkuReservations.displayCode, id: commercialSkuReservations.variantId })
    .from(commercialSkuReservations)
    .where(
      and(
        eq(commercialSkuReservations.tenantId, tenantId),
        eq(commercialSkuReservations.state, CURRENT),
        inArray(commercialSkuReservations.variantId, [...ids]),
        isNull(commercialSkuReservations.packageDefinitionId),
      ),
    );

/** The CONFIRMED GTINs of the Variants `ids` that name no Package Definition. */
const variantGtins = (transaction: ScopedTransaction, tenantId: string, ids: readonly string[]) =>
  transaction
    .select({ code: commercialGtinAssignments.gtin, id: commercialGtinAssignments.variantId })
    .from(commercialGtinAssignments)
    .where(
      and(
        eq(commercialGtinAssignments.tenantId, tenantId),
        eq(commercialGtinAssignments.state, CONFIRMED),
        inArray(commercialGtinAssignments.variantId, [...ids]),
        isNull(commercialGtinAssignments.packageDefinitionId),
      ),
    );

/** The CURRENT SKUs of the Package Definitions `ids`. */
const packageSkus = (transaction: ScopedTransaction, tenantId: string, ids: readonly string[]) =>
  transaction
    .select({ code: commercialSkuReservations.displayCode, id: commercialSkuReservations.packageDefinitionId })
    .from(commercialSkuReservations)
    .where(
      and(
        eq(commercialSkuReservations.tenantId, tenantId),
        eq(commercialSkuReservations.state, CURRENT),
        inArray(commercialSkuReservations.packageDefinitionId, [...ids]),
      ),
    );

/** The CONFIRMED GTINs of the Package Definitions `ids`. */
const packageGtins = (transaction: ScopedTransaction, tenantId: string, ids: readonly string[]) =>
  transaction
    .select({ code: commercialGtinAssignments.gtin, id: commercialGtinAssignments.packageDefinitionId })
    .from(commercialGtinAssignments)
    .where(
      and(
        eq(commercialGtinAssignments.tenantId, tenantId),
        eq(commercialGtinAssignments.state, CONFIRMED),
        inArray(commercialGtinAssignments.packageDefinitionId, [...ids]),
      ),
    );

const readVariantRows = Effect.fn('CatalogSellableStaffRows.variants')(function* readVariantRows(
  transaction: ScopedTransaction,
  tenantId: string,
  where: SQL | undefined,
  limit: number,
) {
  const variants = yield* transaction
    .select({
      id: productVariants.variantId,
      lifecycleState: productVariants.lifecycleState,
      productId: productVariants.productId,
      staffEntryRevision: ENTRY_REVISION,
    })
    .from(productVariants)
    .leftJoin(
      sellableStaffEntryRevisions,
      and(
        eq(sellableStaffEntryRevisions.tenantId, productVariants.tenantId),
        staffEntryRevisionOf(VARIANT, productVariants.variantId),
      ),
    )
    .where(and(eq(productVariants.tenantId, tenantId), where))
    .orderBy(asc(productVariants.variantId))
    .limit(limit);
  if (variants.length === 0) {
    return [];
  }
  const ids = variants.map(({ id }) => id);
  // One transaction connection: the reads run in order.
  const [names, skus, gtins] = yield* Effect.all(
    [
      transaction
        .select({
          id: variantLocalizedFacts.variantId,
          locale: variantLocalizedFacts.locale,
          name: variantLocalizedFacts.name,
        })
        .from(variantLocalizedFacts)
        .where(
          and(
            eq(variantLocalizedFacts.tenantId, tenantId),
            // The primary key leads with the Product.
            inArray(variantLocalizedFacts.productId, [...new Set(variants.map(({ productId }) => productId))]),
            inArray(variantLocalizedFacts.variantId, ids),
            eq(variantLocalizedFacts.state, SET),
          ),
        )
        .orderBy(asc(variantLocalizedFacts.variantId), asc(variantLocalizedFacts.locale)),
      variantSkus(transaction, tenantId, ids),
      variantGtins(transaction, tenantId, ids),
    ],
    { concurrency: 1 },
  );
  const skusOf = groupCodes(skus);
  const gtinsOf = groupCodes(gtins);
  return variants.map(({ id, lifecycleState, productId, staffEntryRevision }): CatalogSellableStaffRow => ({
    id,
    record: {
      gtins: gtinsOf.get(id) ?? [],
      lifecycleState,
      names: names.flatMap((row) =>
        row.id === id && row.name !== null ? [{ locale: row.locale, name: row.name }] : [],
      ),
      productId,
      revision: staffEntryRevision,
      skus: skusOf.get(id) ?? [],
      variantId: id,
    },
  }));
});

const readPackageRows = Effect.fn('CatalogSellableStaffRows.packageDefinitions')(function* readPackageRows(
  transaction: ScopedTransaction,
  tenantId: string,
  where: SQL | undefined,
  limit: number,
) {
  const definitions = yield* transaction
    .select({
      amount: packageContentRevisions.amount,
      id: packageDefinitions.packageDefinitionId,
      lifecycleState: packageDefinitions.lifecycleState,
      productId: packageDefinitions.productId,
      staffEntryRevision: ENTRY_REVISION,
      unitId: packageContentRevisions.unitResourceId,
      variantId: packageDefinitions.variantId,
    })
    .from(packageDefinitions)
    .leftJoin(
      packageContentRevisions,
      and(
        eq(packageContentRevisions.tenantId, packageDefinitions.tenantId),
        eq(packageContentRevisions.packageDefinitionId, packageDefinitions.packageDefinitionId),
        eq(packageContentRevisions.revision, packageDefinitions.currentRevision),
      ),
    )
    .leftJoin(
      sellableStaffEntryRevisions,
      and(
        eq(sellableStaffEntryRevisions.tenantId, packageDefinitions.tenantId),
        staffEntryRevisionOf(PACKAGE_DEFINITION, packageDefinitions.packageDefinitionId),
      ),
    )
    .where(and(eq(packageDefinitions.tenantId, tenantId), where))
    .orderBy(asc(packageDefinitions.packageDefinitionId))
    .limit(limit);
  if (definitions.length === 0) {
    return [];
  }
  const ids = definitions.map(({ id }) => id);
  const [skus, gtins] = yield* Effect.all(
    [packageSkus(transaction, tenantId, ids), packageGtins(transaction, tenantId, ids)],
    {
      concurrency: 1,
    },
  );
  const skusOf = groupCodes(skus);
  const gtinsOf = groupCodes(gtins);
  return definitions.map(
    ({ amount, id, lifecycleState, productId, staffEntryRevision, unitId, variantId }): CatalogSellableStaffRow => {
      const record: CatalogSellableStaffRecord = {
        gtins: gtinsOf.get(id) ?? [],
        lifecycleState,
        names: [],
        productId,
        revision: staffEntryRevision,
        skus: skusOf.get(id) ?? [],
        variantId,
      };
      if (amount === null || unitId === null) {
        return { id, record };
      }
      return { id, record: { ...record, content: { amount, unitId } } };
    },
  );
});

/** Variants: the one of an id, or a page after an id in id order. */
export const variantStaffRecords = {
  byId: (transaction: ScopedTransaction, tenantId: string, id: string) =>
    readVariantRows(transaction, tenantId, eq(productVariants.variantId, id), 1),
  page: (transaction: ScopedTransaction, tenantId: string, afterId: string | undefined, limit: number) =>
    readVariantRows(
      transaction,
      tenantId,
      afterId === undefined ? undefined : gt(productVariants.variantId, afterId),
      limit,
    ),
};

/** Package Definitions: the one of an id, or a page after an id in id order. */
export const packageDefinitionStaffRecords = {
  byId: (transaction: ScopedTransaction, tenantId: string, id: string) =>
    readPackageRows(transaction, tenantId, eq(packageDefinitions.packageDefinitionId, id), 1),
  page: (transaction: ScopedTransaction, tenantId: string, afterId: string | undefined, limit: number) =>
    readPackageRows(
      transaction,
      tenantId,
      afterId === undefined ? undefined : gt(packageDefinitions.packageDefinitionId, afterId),
      limit,
    ),
};

/**
 * Raises the staff entry revision of the Variants `variantIds` and the Package Definitions `packageDefinitionIds` by
 * one, locking each revision row until the transaction ends, before their entries are written in that transaction.
 */
export const raiseSellableStaffEntryRevisions = (
  transaction: ScopedTransaction,
  tenantId: string,
  targets: { readonly packageDefinitionIds: readonly string[]; readonly variantIds: readonly string[] },
) => {
  const rows = [
    ...targets.variantIds.map((resourceId) => ({ resourceId, resourceKind: VARIANT, revision: 2n, tenantId })),
    ...targets.packageDefinitionIds.map((resourceId) => ({
      resourceId,
      resourceKind: PACKAGE_DEFINITION,
      revision: 2n,
      tenantId,
    })),
  ];
  return rows.length === 0
    ? Effect.void
    : transaction
        .insert(sellableStaffEntryRevisions)
        .values(rows)
        .onConflictDoUpdate({
          set: { revision: sql`${sellableStaffEntryRevisions.revision} + 1` },
          target: [
            sellableStaffEntryRevisions.tenantId,
            sellableStaffEntryRevisions.resourceKind,
            sellableStaffEntryRevisions.resourceId,
          ],
        })
        .pipe(Effect.asVoid);
};
