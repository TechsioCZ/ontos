import type { OperationalScope, ReadServiceFactory } from '@app/core-runtime';
import { and, eq } from 'drizzle-orm';
import { Effect } from 'effect';

import type { AssortmentCategoryExistenceV1Request } from '../../shared/apis/assortment-category-existence-v1.ts';
import { productCategories } from '../database/schema.ts';
import { CategoryPersistenceUnavailable } from './category-persistence.ts';

type ScopedTransaction = Parameters<ReadServiceFactory<Readonly<Record<string, never>>>>[0];

export interface AssortmentCategoryExistenceV1Source {
  /** Whether the scope's Tenant has this Category, retired or not. */
  readonly exists: (
    categoryId: AssortmentCategoryExistenceV1Request['categoryId'],
  ) => Effect.Effect<boolean, CategoryPersistenceUnavailable>;
}

const unavailable = (cause: unknown): CategoryPersistenceUnavailable => {
  const error = new CategoryPersistenceUnavailable({
    code: 'category_persistence_unavailable',
    reason: 'Category existence read failed',
  });
  Object.defineProperty(error, 'cause', { configurable: true, value: cause });
  return error;
};

export const assortmentCategoryExistenceV1SourceForScope = (
  transaction: ScopedTransaction,
  { tenantId }: OperationalScope,
): AssortmentCategoryExistenceV1Source => ({
  exists: Effect.fn('AssortmentCategoryExistenceV1Source.exists')(function* exists(categoryId) {
    const rows = yield* transaction
      .select({ categoryId: productCategories.categoryId })
      .from(productCategories)
      .where(and(eq(productCategories.tenantId, tenantId), eq(productCategories.categoryId, categoryId)))
      .limit(1)
      .pipe(Effect.mapError(unavailable));
    return rows.length > 0;
  }),
});
