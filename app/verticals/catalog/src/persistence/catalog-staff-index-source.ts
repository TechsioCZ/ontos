import type { ReadServiceFactory } from '@app/core-runtime';
import { and, asc, eq, gt } from 'drizzle-orm';
import { Effect } from 'effect';

import type { CatalogStaffIndexRecord, CatalogStaffIndexSource } from '../search/catalog-staff-index.ts';
import { productCategories, products } from '../database/schema.ts';
import { CatalogPersistenceUnavailable } from './errors.ts';

/*
 * The owner source a rebuild of a Catalog staff search unit reads: the Tenant's records of the unit
 * in ascending identifier order, one bounded page after another, each in the page transaction it
 * backfills in. Every record carries exactly what its live entry is written from.
 */

type ScopedTransaction = Parameters<ReadServiceFactory<Readonly<Record<string, never>>>>[0];

/** One page of the records of a unit after `after` (exclusive), at most `limit` of them. */
type CatalogStaffIndexPage = CatalogStaffIndexSource<CatalogPersistenceUnavailable, ScopedTransaction>;

const unavailable = (cause: Error): CatalogPersistenceUnavailable => {
  const failure = new CatalogPersistenceUnavailable({
    code: 'catalog_persistence_unavailable',
    reason: 'The Catalog staff search source is temporarily unavailable',
  });
  Object.defineProperty(failure, 'cause', { configurable: true, value: cause });
  return failure;
};

/** The Tenant's Products, with their name, description, lifecycle and revision. */
export const productStaffIndexPage: CatalogStaffIndexPage = (transaction, after, limit) =>
  transaction
    .select({
      description: products.description,
      lifecycleState: products.lifecycleState,
      name: products.name,
      productId: products.productId,
      revision: products.currentRevision,
    })
    .from(products)
    .where(
      and(
        eq(products.tenantId, transaction.scope.tenantId),
        after === null ? undefined : gt(products.productId, after),
      ),
    )
    .orderBy(asc(products.productId))
    .limit(limit)
    .pipe(
      Effect.mapError(unavailable),
      Effect.map((rows) =>
        rows.map((row): CatalogStaffIndexRecord => ({
          body: row.description,
          live: row.lifecycleState !== 'RETIRED',
          resourceId: row.productId,
          title: row.name,
          version: row.revision,
        })),
      ),
    );

/** The Tenant's Product Categories, with their name, lifecycle and revision. */
export const productCategoryStaffIndexPage: CatalogStaffIndexPage = (transaction, after, limit) =>
  transaction
    .select({
      categoryId: productCategories.categoryId,
      lifecycleState: productCategories.lifecycleState,
      name: productCategories.name,
      revision: productCategories.currentRevision,
    })
    .from(productCategories)
    .where(
      and(
        eq(productCategories.tenantId, transaction.scope.tenantId),
        after === null ? undefined : gt(productCategories.categoryId, after),
      ),
    )
    .orderBy(asc(productCategories.categoryId))
    .limit(limit)
    .pipe(
      Effect.mapError(unavailable),
      Effect.map((rows) =>
        rows.map((row): CatalogStaffIndexRecord => ({
          body: null,
          live: row.lifecycleState !== 'RETIRED',
          resourceId: row.categoryId,
          title: row.name,
          version: row.revision,
        })),
      ),
    );
