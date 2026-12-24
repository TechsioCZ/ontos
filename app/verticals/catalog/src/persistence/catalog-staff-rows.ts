import type { ReadServiceFactory } from '@app/core-runtime';
import { and, asc, eq, gt, inArray } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { Effect } from 'effect';

import { productCategories, productLocalizedFacts, products } from '../database/schema.ts';

type ScopedTransaction = Parameters<ReadServiceFactory<Readonly<Record<string, never>>>>[0];

/*
 * The facts Catalog lists Products and Product Categories by to staff (`list-products`, `list-product-categories`)
 * and indexes them by in the OntOS Search staff corpus: one statement set for both, so an entry shows exactly what
 * the list shows.
 */

/** One current localized name and description of a Product. */
export interface ProductStaffLocalized {
  readonly description: string | null;
  readonly locale: string;
  readonly name: string | null;
}

/** A Product as staff list it: its own name and description and its current localized ones. */
export interface ProductStaffRow {
  readonly description: string | null;
  readonly lifecycleState: string;
  readonly localized: readonly ProductStaffLocalized[];
  /** Includes removed locales, whose revisions still count toward the staff entry version. */
  readonly localizedRevision: number;
  readonly name: string | null;
  readonly productId: string;
  /** Grows with every change of the Product's own facts. */
  readonly revision: number;
}

/** A Product Category as staff list it. */
export interface ProductCategoryStaffRow {
  readonly categoryId: string;
  readonly lifecycleState: string;
  readonly name: string;
  readonly parentCategoryId: string | null;
  readonly revision: number;
}

/** The Product's own columns of a staff row. */
export const productStaffColumns = {
  description: products.description,
  lifecycleState: products.lifecycleState,
  name: products.name,
  productId: products.productId,
  revision: products.currentRevision,
} as const;

/** One stored localized fact row of a Product, a removed locale included. */
export interface ProductStaffLocaleRow extends ProductStaffLocalized {
  readonly revision: number;
  readonly state: string;
}

/** The staff row of a Product from its own columns and every localized fact row stored for it. */
export const productStaffRowOf = (
  row: Omit<ProductStaffRow, 'localized' | 'localizedRevision'>,
  facts: readonly ProductStaffLocaleRow[],
): ProductStaffRow => ({
  ...row,
  localized: facts
    .toSorted((left, right) => left.locale.localeCompare(right.locale))
    .flatMap(({ description, locale, name, state }) => (state === 'SET' ? [{ description, locale, name }] : [])),
  localizedRevision: facts.reduce((total, { revision }) => total + revision, 0),
});

/** The Products `rows` read with their current localized facts, each in locale order. */
const withLocalizedFacts = Effect.fn('CatalogStaffRows.localized')(function* withLocalizedFacts(
  transaction: ScopedTransaction,
  tenantId: string,
  rows: readonly Omit<ProductStaffRow, 'localized' | 'localizedRevision'>[],
) {
  const ids = rows.map(({ productId }) => productId);
  const localized =
    ids.length === 0
      ? []
      : yield* transaction
          .select({
            description: productLocalizedFacts.description,
            locale: productLocalizedFacts.locale,
            name: productLocalizedFacts.name,
            productId: productLocalizedFacts.productId,
            revision: productLocalizedFacts.currentRevision,
            state: productLocalizedFacts.state,
          })
          .from(productLocalizedFacts)
          .where(and(eq(productLocalizedFacts.tenantId, tenantId), inArray(productLocalizedFacts.productId, ids)));
  const factsByProduct = Map.groupBy(localized, ({ productId }) => productId);
  return rows.map((row) => productStaffRowOf(row, factsByProduct.get(row.productId) ?? []));
});

/** At most `limit` Products of the Tenant after `afterProductId` in Product id order. */
export const listProductStaffRows = Effect.fn('CatalogStaffRows.listProducts')(function* listProductStaffRows(
  transaction: ScopedTransaction,
  tenantId: string,
  afterProductId: string | undefined,
  limit: number,
) {
  const rows = yield* transaction
    .select(productStaffColumns)
    .from(products)
    .where(
      and(
        eq(products.tenantId, tenantId),
        afterProductId === undefined ? undefined : gt(products.productId, afterProductId),
      ),
    )
    .orderBy(asc(products.productId))
    .limit(limit);
  return yield* withLocalizedFacts(transaction, tenantId, rows);
});

/** The Product `productId` of the Tenant as staff list it, when it exists. */
export const findProductStaffRow = Effect.fn('CatalogStaffRows.findProduct')(function* findProductStaffRow(
  transaction: ScopedTransaction,
  tenantId: string,
  productId: string,
) {
  const rows = yield* transaction
    .select(productStaffColumns)
    .from(products)
    .where(and(eq(products.tenantId, tenantId), eq(products.productId, productId)))
    .limit(1);
  return yield* withLocalizedFacts(transaction, tenantId, rows);
});

const categoryRows = (transaction: ScopedTransaction, tenantId: string, condition: SQL | undefined, limit: number) =>
  transaction
    .select({
      categoryId: productCategories.categoryId,
      lifecycleState: productCategories.lifecycleState,
      name: productCategories.name,
      parentCategoryId: productCategories.parentCategoryId,
      revision: productCategories.currentRevision,
    })
    .from(productCategories)
    .where(and(eq(productCategories.tenantId, tenantId), condition))
    .orderBy(asc(productCategories.categoryId))
    .limit(limit);

/** At most `limit` Product Categories of the Tenant after `afterCategoryId` in Category id order. */
export const listProductCategoryStaffRows = (
  transaction: ScopedTransaction,
  tenantId: string,
  afterCategoryId: string | undefined,
  limit: number,
): Effect.Effect<readonly ProductCategoryStaffRow[], Effect.Error<ReturnType<typeof categoryRows>>> =>
  categoryRows(
    transaction,
    tenantId,
    afterCategoryId === undefined ? undefined : gt(productCategories.categoryId, afterCategoryId),
    limit,
  );
