import type { OperationalScope, ReadServiceFactory } from '@app/core-runtime';
import type { CoreSearchStaffWriters } from '@app/core-runtime/search/foundation/contracts';
import { staffOwnerFirstBuildSweep, withStaffWriterOf } from '@app/core-runtime/search/foundation/staff-first-build';
import { Effect, Layer, Option } from 'effect';

import {
  findProductStaffRow,
  listProductCategoryStaffRows,
  listProductStaffRows,
} from '../persistence/catalog-staff-rows.ts';
import type { ProductCategoryStaffRow, ProductStaffRow } from '../persistence/catalog-staff-rows.ts';
import {
  backfillProductCategoryStaffIndexEntry,
  productCategoryStaffIndexUnit,
  tombstoneProductCategoryStaffIndexEntry,
  upsertProductCategoryStaffIndexEntry,
} from '../search/product-category.staff-index.ts';
import type { ProductCategoryStaffIndexEntry } from '../search/product-category.staff-index.ts';
import {
  backfillProductStaffIndexEntry,
  productStaffIndexUnit,
  tombstoneProductStaffIndexEntry,
  upsertProductStaffIndexEntry,
} from '../search/product.staff-index.ts';
import type { ProductStaffIndexEntry, ProductStaffIndexOccurrence } from '../search/product.staff-index.ts';

type ScopedTransaction = Parameters<ReadServiceFactory<Readonly<Record<string, never>>>>[0];

/*
 * The Catalog units of the OntOS Search staff corpus: the Product (`commerce.catalog.product`) and the Product
 * Category (`commerce.catalog.product-category`). Both are Tenant records listed under their staff LIST reads
 * (`commerce.catalog.product.list`, `commerce.catalog.product-category.list`), which list every record of the Tenant
 * to a caller allowed to list them, so an entry carries no legal entity and only the record id as its record key. It
 * shows what that list shows. A Product entry holds the Product's own name and description and every current
 * localized one, each its own occurrence with its locale; its hit title is the Product's own name, else its first
 * localized one. A Category entry holds its name. The Actions that change them write the entry in their own
 * transaction; no Product or Category is ever deleted, so a Product only leaves the corpus when it has no name left.
 */

/** Every indexed fact is shown in the Catalog lists to every caller who may list the record. */
const SHOWN = { display: true, match: true } as const;

/** The occurrence of the Product's own name or description: it has no locale. */
const OWN_LOCUS = 'product';

const occurrences = (
  own: string | null,
  localized: readonly { readonly locale: string; readonly value: string | null }[],
): readonly ProductStaffIndexOccurrence[] => [
  ...(own === null ? [] : [{ grants: SHOWN, locus: OWN_LOCUS, value: own }]),
  ...localized.flatMap(({ locale, value }) => (value === null ? [] : [{ grants: SHOWN, locus: locale, value }])),
];

/**
 * The Product's version: its own revision and the revisions of its localized facts together, so it grows with every
 * change of any of them.
 */
const productVersion = (product: ProductStaffRow): string =>
  String(product.localized.reduce((version, { revision }) => version + revision, product.revision));

/** The staff entry of one listed Product, absent while it has no name to be found or shown by. */
export const productStaffIndexEntry = (product: ProductStaffRow): Option.Option<ProductStaffIndexEntry> => {
  const names = occurrences(
    product.name,
    product.localized.map(({ locale, name }) => ({ locale, value: name })),
  );
  const [title] = names;
  if (title === undefined) {
    return Option.none();
  }
  return Option.some({
    fields: {
      description: occurrences(
        product.description,
        product.localized.map(({ description, locale }) => ({ locale, value: description })),
      ),
      name: names,
    },
    listAccess: { recordKey: product.productId },
    resourceId: product.productId,
    title: title.value,
    version: productVersion(product),
  });
};

/** The staff entry of one listed Product Category, versioned by the Category's revision. */
export const productCategoryStaffIndexEntry = (category: ProductCategoryStaffRow): ProductCategoryStaffIndexEntry => ({
  fields: { name: { grants: SHOWN, value: category.name } },
  listAccess: { recordKey: category.categoryId },
  resourceId: category.categoryId,
  title: category.name,
  version: String(category.revision),
});

/** Logs why Core refused a Catalog staff search write; the change then fails and rolls back with its entry. */
const logRefusal = (refusal: { readonly _tag: string }) =>
  Effect.logWarning('A Catalog staff search write failed').pipe(
    Effect.annotateLogs({ staffSearchFailure: refusal._tag }),
  );

/** A retired Product or Category is not searched: its entry is removed, and the first build skips it. */
const RETIRED = 'RETIRED';

/** Writes the staff entry of one Product from the Product as `transaction` left it, or removes a nameless or retired one. */
const writeProduct = (scope: OperationalScope, product: ProductStaffRow) =>
  Option.match(product.lifecycleState === RETIRED ? Option.none() : productStaffIndexEntry(product), {
    onNone: () => tombstoneProductStaffIndexEntry(product.productId, productVersion(product), scope),
    onSome: (entry) => upsertProductStaffIndexEntry(entry, scope),
  });

/**
 * Writes the staff entry of the Product `productId` in the business transaction `transaction`, so the entry changes
 * in the commit that changes the Product; a refused write fails the change with the owner's `unavailable` failure.
 */
export const writeProductStaffEntry = <Failure>(
  transaction: ScopedTransaction,
  scope: OperationalScope,
  productId: string,
  unavailable: (cause: unknown) => Failure,
): Effect.Effect<void, Failure, CoreSearchStaffWriters> =>
  findProductStaffRow(transaction, scope.tenantId, productId).pipe(
    Effect.flatMap(([product]) =>
      product === undefined ? Effect.void : withStaffWriterOf(transaction, writeProduct(scope, product)),
    ),
    Effect.tapError(logRefusal),
    Effect.mapError(unavailable),
    Effect.asVoid,
  );

/**
 * Writes the staff entry of a Product the business transaction `transaction` just created, from what it stored: a new
 * Product has no localized facts yet. A refused write fails the creation with the owner's `unavailable` failure.
 */
export const writeCreatedProductStaffEntry = <Failure>(
  transaction: ScopedTransaction,
  scope: OperationalScope,
  product: Omit<ProductStaffRow, 'localized'>,
  unavailable: (cause: unknown) => Failure,
): Effect.Effect<void, Failure, CoreSearchStaffWriters> =>
  withStaffWriterOf(transaction, writeProduct(scope, { ...product, localized: [] })).pipe(
    Effect.tapError(logRefusal),
    Effect.mapError(unavailable),
    Effect.asVoid,
  );

/**
 * Writes the staff entry of the Product Category the business transaction `transaction` just created or renamed, from
 * the row it stored; a refused write fails the change with the owner's `unavailable` failure.
 */
export const writeProductCategoryStaffEntry = <Failure>(
  transaction: ScopedTransaction,
  scope: OperationalScope,
  category: ProductCategoryStaffRow,
  unavailable: (cause: unknown) => Failure,
): Effect.Effect<void, Failure, CoreSearchStaffWriters> =>
  withStaffWriterOf(
    transaction,
    category.lifecycleState === RETIRED
      ? tombstoneProductCategoryStaffIndexEntry(category.categoryId, String(category.revision), scope)
      : upsertProductCategoryStaffIndexEntry(productCategoryStaffIndexEntry(category), scope),
  ).pipe(Effect.tapError(logRefusal), Effect.mapError(unavailable), Effect.asVoid);

/** Records backfilled per short Tenant transaction of a first build. */
const CATALOG_STAFF_BUILD_PAGE_SIZE = 200;

/** The first build of the Product and Product Category units in every Tenant Core provisioned them in. */
export const CatalogStaffFirstBuildLive = Layer.mergeAll(
  staffOwnerFirstBuildSweep({
    backfill: (product: ProductStaffRow, rebuildEpoch, scope) =>
      Option.match(product.lifecycleState === RETIRED ? Option.none() : productStaffIndexEntry(product), {
        onNone: () => Effect.void,
        onSome: (entry) => backfillProductStaffIndexEntry(entry, rebuildEpoch, scope),
      }),
    pageSize: CATALOG_STAFF_BUILD_PAGE_SIZE,
    principalId: '7c000000-0000-4000-8000-00000000c003',
    readPage: (transaction, afterProductId, limit) =>
      listProductStaffRows(transaction, transaction.scope.tenantId, afterProductId, limit),
    resourceId: (product) => product.productId,
    unit: productStaffIndexUnit,
  }),
  staffOwnerFirstBuildSweep({
    backfill: (category: ProductCategoryStaffRow, rebuildEpoch, scope) =>
      category.lifecycleState === RETIRED
        ? Effect.void
        : backfillProductCategoryStaffIndexEntry(productCategoryStaffIndexEntry(category), rebuildEpoch, scope),
    pageSize: CATALOG_STAFF_BUILD_PAGE_SIZE,
    principalId: '7c000000-0000-4000-8000-00000000c004',
    readPage: (transaction, afterCategoryId, limit) =>
      listProductCategoryStaffRows(transaction, transaction.scope.tenantId, afterCategoryId, limit),
    resourceId: (category) => category.categoryId,
    unit: productCategoryStaffIndexUnit,
  }),
);
