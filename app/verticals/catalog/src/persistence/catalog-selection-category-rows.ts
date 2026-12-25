import type { ReadServiceFactory } from '@app/core-runtime';
import { and, asc, eq, inArray } from 'drizzle-orm';
import { Effect } from 'effect';

import {
  productCategories,
  productCategoryAssignments,
  productCategoryHierarchyRevisions,
} from '../database/schema.ts';

type ScopedTransaction = Parameters<ReadServiceFactory<Readonly<Record<string, never>>>>[0];

/**
 * The rows the Category classification of some Products is derived from, or `null` when the Tenant has no hierarchy.
 * The hierarchy revision row is locked first: every Category write locks it before it writes, so the statement after it
 * reads the hierarchy and the assignments that revision names. An assignment always names an existing Category (foreign
 * key), so reading the Categories with their assignments loses none.
 */
export const readCategoryRows = Effect.fn('CatalogSelectionRows.readCategories')(function* readCategories(
  transaction: ScopedTransaction,
  tenantId: string,
  productIds: readonly string[],
) {
  const [hierarchy] = yield* transaction
    .select()
    .from(productCategoryHierarchyRevisions)
    .where(eq(productCategoryHierarchyRevisions.tenantId, tenantId))
    .for('share')
    .limit(1);
  if (hierarchy === undefined) {
    return null;
  }
  const rows = yield* transaction
    .select({
      category: {
        categoryId: productCategories.categoryId,
        currentRevision: productCategories.currentRevision,
        lifecycleState: productCategories.lifecycleState,
        parentCategoryId: productCategories.parentCategoryId,
      },
      productId: productCategoryAssignments.productId,
    })
    .from(productCategories)
    .leftJoin(
      productCategoryAssignments,
      and(
        eq(productCategoryAssignments.tenantId, productCategories.tenantId),
        eq(productCategoryAssignments.categoryId, productCategories.categoryId),
        inArray(productCategoryAssignments.productId, [...productIds]),
      ),
    )
    .where(eq(productCategories.tenantId, tenantId))
    .orderBy(asc(productCategories.categoryId));
  return {
    assignments: rows.flatMap(({ category, productId }) =>
      productId === null ? [] : [{ categoryId: category.categoryId, productId }],
    ),
    // One row for each assigned Product: every Category must still appear only once.
    categories: [...new Map(rows.map(({ category }) => [category.categoryId, category] as const)).values()],
    hierarchy,
  };
});
